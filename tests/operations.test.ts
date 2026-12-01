import { expect, it, vi } from "vitest";
import { tool, generateText, streamText } from "ai";
import { z } from "zod";
import { DurableAgent, durableTool, ToolPolicy, RetryPolicy, NonRetryableToolError, InMemoryStreamBroker,
  createDurableClient, traceContextFromHeaders, type ToolAttemptEvent, type RunFailedEvent, Limits } from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";

vi.mock("ai", async original => {
  const actual = await original<typeof import("ai")>();
  return { ...actual, generateText: vi.fn(actual.generateText), streamText: vi.fn(actual.streamText) };
});
const traceContext = { traceparent: "00-1234567890abcdef1234567890abcdef-1234567890abcdef-01", tracestate: "vendor=value" };
it("reports all four real tool attempts, preserves sibling effects, and reports terminal run failure", async () => {
  const attempts: ToolAttemptEvent[] = [], failed: RunFailedEvent[] = [];
  let sibling = 0;
  const agent = new DurableAgent({
    name: "observed", model: scriptedModel(() => calls({ name: "work", id: "work", input: {} }, { name: "sibling", id: "sibling", input: {} })),
    failRunOnToolError: true, onToolAttempt: event => { attempts.push(event); }, onRunFailed: event => { failed.push(event); },
    tools: {
      work: durableTool({ inputSchema: z.object({}),
        policy: new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 4, firstRetryIntervalInMilliseconds: 1, backoffCoefficient: 2 }) }),
        execute: () => { throw new Error("Shipping service unavailable"); } }),
      sibling: tool({ inputSchema: z.object({}), execute: () => ++sibling }),
    },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("go", { traceContext });
    await expect(handle.waitForResult()).rejects.toThrow("Shipping service unavailable");
    const work = attempts.filter(event => event.toolName === "work");
    expect(work.map(event => event.attempt)).toEqual([1, 2, 3, 4]);
    expect(work.every(event => event.maxAttempts === 4 && event.classification === "infrastructure-failure")).toBe(true);
    expect(work.every(event => event.traceContext?.traceparent === traceContext.traceparent)).toBe(true);
    expect(sibling).toBe(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ instanceId: handle.instanceId, step: 0, traceContext });
  } finally { await h.close(); }
});
it("classifies business rejection without retrying or failing the run", async () => {
  const events: ToolAttemptEvent[] = [], failures: RunFailedEvent[] = [];
  const agent = new DurableAgent({
    name: "business", model: scriptedModel(p => toolValues(p).length ? text("rejected by policy") : calls({ name: "work", id: "work", input: {} })),
    onToolAttempt: event => { events.push(event); }, onRunFailed: event => { failures.push(event); },
    tools: { work: durableTool({ inputSchema: z.object({}), execute: () => { throw new NonRetryableToolError("Business limit"); } }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("go")).text).toBe("rejected by policy");
    expect(events.map(event => event.classification)).toEqual(["business-rejection"]);
    expect(failures).toEqual([]);
  } finally { await h.close(); }
});
it("drains independent observed retry chains even when a parallel sibling exhausts attempts", async () => {
  const events: ToolAttemptEvent[] = [];
  let recovered = 0;
  const policy = new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 10 }) });
  const agent = new DurableAgent({
    name: "parallel_observers", failRunOnToolError: true, onToolAttempt: event => { events.push(event); },
    model: scriptedModel(() => calls({ name: "broken", id: "broken", input: {} }, { name: "recover", id: "recover", input: {} })),
    tools: {
      broken: durableTool({ policy, inputSchema: z.object({}), execute: () => { throw new Error("terminal sibling"); } }),
      recover: durableTool({ policy, inputSchema: z.object({}), execute: () => { if (++recovered === 1) throw new Error("transient"); return "recovered"; } }),
    },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("go");
    await expect(handle.waitForResult()).rejects.toThrow("terminal sibling");
    expect(events.filter(event => event.toolName === "broken").map(event => event.attempt)).toEqual([1, 2]);
    expect(events.filter(event => event.toolName === "recover").map(event => event.classification)).toEqual(["infrastructure-failure", "succeeded"]);
    const timers = h.hub.getHistoryEvents(handle.instanceId).filter(event => event.hasTimercreated());
    expect(timers.length).toBe(2);
    for (const event of timers) {
      const fireAt = event.getTimercreated()!.getFireat()!.toDate().getTime();
      const scheduled = event.getTimestamp()!.toDate().getTime();
      expect(fireAt - scheduled).toBeLessThanOrEqual(10);
    }
  } finally { await h.close(); }
});
it.each([false, true])("forwards telemetry and W3C correlation through model and tool activities; streaming=%s", async streaming => {
  vi.mocked(generateText).mockClear(); vi.mocked(streamText).mockClear();
  const model = scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "work", input: {} }));
  const broker = new InMemoryStreamBroker();
  let received: unknown;
  const agent = new DurableAgent({
    name: `trace_${streaming}`, model, propagateTraceHeaders: true, limits: new Limits({ stepsPerGeneration: 1 }),
    experimental_telemetry: { isEnabled: true, functionId: "trace-test", recordInputs: false, metadata: { application: "test" } },
    streamPublisher: streaming ? broker : undefined,
    tools: { work: durableTool({ inputSchema: z.object({}), execute: (_input, options) => { received = options.durable.traceContext; return "ok"; } }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const client = createDurableClient(h.client, { name: agent.config.name });
    const handle = await client.start("go", { traceContext: traceContextFromHeaders(new Headers(traceContext)) });
    const result = await handle.waitForResult();
    expect(result.generation).toBe(1);
    expect(received).toEqual(traceContext);
    const options = streaming ? vi.mocked(streamText).mock.calls[0]![0] : vi.mocked(generateText).mock.calls[0]![0];
    expect(options.experimental_telemetry).toMatchObject({ isEnabled: true, functionId: "trace-test",
      metadata: { application: "test", durable_instance_id: handle.instanceId, traceparent: traceContext.traceparent } });
    const call = streaming ? model.doStreamCalls[0] : model.doGenerateCalls[0];
    expect(call?.headers).toMatchObject(traceContext);
  } finally { await h.close(); }
});
it("terminates without running a pending effect, then purges through the DTS facade", async () => {
  let effects = 0;
  const agent = new DurableAgent({ name: "terminate", model: scriptedModel(() => calls({ name: "work", id: "work", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => ++effects }) } });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const client = agent.client(h.client), handle = await client.start("go");
    await handle.waitForApprovalOrCompletion();
    await expect(client.purge(handle.instanceId)).rejects.toThrow("Only terminal");
    await client.terminate(handle.instanceId, "operator cancellation");
    await expect(handle.waitForResult()).rejects.toThrow();
    expect(effects).toBe(0);
    await client.purge(handle.instanceId);
    expect(await h.client.getOrchestrationState(handle.instanceId)).toBeUndefined();
  } finally { await h.close(); }
});
it.each(["bad", "00-" + "0".repeat(32) + "-1234567890abcdef-01"])("rejects malformed trace input %s", traceparent => {
  expect(() => traceContextFromHeaders(new Headers({ traceparent }))).toThrow("Invalid W3C");
});
