import { expect, it } from "vitest";
import { tool, Output, ToolLoopAgent, wrapLanguageModel, type ModelMessage } from "ai";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import {
  DurableAgent, ToolPolicy, ToolExecution, LocalToolMode, durableTool, RetryPolicy,
  NonRetryableToolError, InMemoryStreamBroker, MCPClientPool, attachDurability,
  Limits, InMemoryHistoryStore, extractToolLoopAgentSettings, type AgentConfig,
} from "../src/index.js";
import { calls, text, scriptedModel, createInMemoryHarness } from "../src/testing/index.js";
import { toolValues, userText } from "../examples/common.js";
import { approvalGate } from "../src/approvals.js";
import type { Task } from "@microsoft/durabletask-js";

it("self-corrects structured output in recorded model turns, with a finite budget", async () => {
  const model = scriptedModel(p => text(userText(p).length > 1 ? '{"answer":42}' : '{"answer":"wrong"}'));
  const agent = new DurableAgent({ name: "correction", model, output: Output.object({ schema: z.object({ answer: z.number() }) }) });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("answer")).output.answer).toBe(42);
    expect(model.doGenerateCalls).toHaveLength(2);
  } finally { await h.close(); }
});

it.each([false, true])("rejects or times out without invoking the protected effect: timeout=%s", async timeout => {
  let executed = 0;
  const agent = new DurableAgent({
    name: `rejected_${timeout}`, approvalTimeoutMs: timeout ? 5 : 1000,
    model: scriptedModel(p => toolValues(p).length ? text("declined") : calls({ name: "effect", id: "effect-1", input: {} })),
    tools: { effect: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => ++executed }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("act");
    if (!timeout) { await handle.waitForApprovalOrCompletion(); await handle.approve("effect-1", false); }
    expect((await handle.waitForResult()).text).toBe("declined");
    expect(executed).toBe(0);
    await expect(handle.approve("effect-1", true)).rejects.toThrow("No matching");
  } finally { await h.close(); }
});

it("prunes the exact losing SDK external-event waiter after timeout", async () => {
  const h = createInMemoryHarness();
  h.worker.addNamedOrchestrator("cleanup", async function* (ctx): AsyncGenerator<Task<unknown>, unknown, unknown> {
    const decision = yield* approvalGate(ctx, "expired", 1);
    const pending = "_pendingEvents" in ctx ? ctx._pendingEvents as Record<string, unknown> : {};
    return { decision, keys: Object.keys(pending) };
  });
  await h.worker.start();
  try {
    const id = await h.client.scheduleNewOrchestration("cleanup", {});
    const state = await h.client.waitForOrchestrationCompletion(id, true, 10);
    state?.raiseIfFailed();
    expect(JSON.parse(state!.serializedOutput!)).toEqual({ decision: { approved: false, reason: "Approval timed out" }, keys: [] });
  } finally { await h.close(); }
});

it("resolves execute-less native tools externally", async () => {
  const agent = new DurableAgent({
    name: "deferred", model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "external", id: "external-1", input: { request: "review" } })),
    tools: { external: tool({ inputSchema: z.object({ request: z.string() }) }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("ask");
    expect(await handle.waitForApprovalOrCompletion()).toMatchObject({ kind: "deferred" });
    await handle.resolveDeferredTool("external-1", "approved externally");
    expect((await handle.waitForResult()).text).toBe("approved externally");
  } finally { await h.close(); }
});

it("chunks fan-out, preserves order, and retries only the failed activity with a stable key", async () => {
  let active = 0, peak = 0;
  const attempts = new Map<number, string[]>();
  const agent = new DurableAgent({
    name: "concurrency", maxConcurrency: 2,
    model: scriptedModel(p => toolValues(p).length ? text(toolValues(p).join(",")) : calls(...[0, 1, 2, 3, 4].map(i => ({ name: "work", id: `c-${i}`, input: { i } })))),
    tools: { work: durableTool({
      inputSchema: z.object({ i: z.number() }),
      policy: new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }) }),
      execute: async ({ i }, { durable }) => {
        const keys = attempts.get(i) ?? []; keys.push(durable.idempotencyKey); attempts.set(i, keys);
        if (i === 1 && keys.length === 1) throw new Error("retry me");
        active++; peak = Math.max(peak, active); await delay(5 - i); active--; return i;
      },
    }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("work")).text).toBe("0,1,2,3,4");
    expect(peak).toBeLessThanOrEqual(2); expect(peak).toBe(2);
    expect(attempts.get(0)).toHaveLength(1);
    expect(attempts.get(1)).toHaveLength(2);
    expect(new Set(attempts.get(1)).size).toBe(1);
  } finally { await h.close(); }
});

it("turns domain errors into model-visible results and fails explicit tool timeouts", async () => {
  const h = createInMemoryHarness();
  const make = (name: string, hang: boolean) => new DurableAgent({
    name, failRunOnToolError: hang, model: scriptedModel(p => toolValues(p).length ? text("handled") : calls({ name: "work", id: "work", input: {} })),
    tools: { work: durableTool({ inputSchema: z.object({}), policy: new ToolPolicy({ timeoutMs: 5 }),
      execute: () => { if (hang) return new Promise<never>(() => {}); throw new NonRetryableToolError("Invalid business operation"); } }) },
  });
  const domain = make("domain", false), timeout = make("timeout", true);
  domain.register(h.worker); timeout.register(h.worker); await h.worker.start();
  try {
    expect((await domain.client(h.client).run("go")).text).toBe("handled");
    await expect(timeout.client(h.client).run("go")).rejects.toThrow("timed out");
  } finally { await h.close(); }
});

it("rejects replay-time live deps and asynchronous local tools", async () => {
  const h = createInMemoryHarness();
  const policy = new ToolPolicy({ execution: ToolExecution.LOCAL, localMode: LocalToolMode.ORCHESTRATOR_INLINE });
  const deps = new DurableAgent({
    name: "bad_deps", depsFactory: () => ({ db: "live" }),
    model: scriptedModel(() => calls({ name: "work", id: "work", input: {} })),
    tools: { work: durableTool<{}, string, { db: string }>({ inputSchema: z.object({}), policy, execute: (_input, { deps }) => deps.db }) },
  });
  const asynchronous = new DurableAgent({
    name: "bad_async", model: scriptedModel(() => calls({ name: "work", id: "work", input: {} })),
    tools: { work: durableTool({ inputSchema: z.object({}), policy, execute: async () => "not pure" }) },
  });
  deps.register(h.worker); asynchronous.register(h.worker); await h.worker.start();
  try {
    await expect(deps.client(h.client).run("go")).rejects.toThrow("Worker deps");
    await expect(asynchronous.client(h.client).run("go")).rejects.toThrow("synchronously");
  } finally { await h.close(); }
});

it("publishes native live UI chunks on the worker, keeps them after completion and reconnects", async () => {
  const broker = new InMemoryStreamBroker();
  let middlewareCalls = 0;
  const model = wrapLanguageModel({
    model: scriptedModel(() => text("hello live")),
    middleware: { specificationVersion: "v3", wrapStream: async ({ doStream }) => { middlewareCalls++; return doStream(); } },
  });
  const agent = new DurableAgent({ name: "live", model, streamPublisher: broker, streamSubscriber: broker });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("hello");
    const response = await (await handle.toUIMessageStreamResponse()).text();
    expect(response).toContain("hello live");
    expect(middlewareCalls).toBe(1);
    const events = broker.read(handle.instanceId, 0);
    expect(events.some(e => e.chunk.type === "text-delta")).toBe(true);
    expect(broker.read(handle.instanceId, events.at(-1)!.cursor)).toEqual([]);
  } finally { await h.close(); }
});

// The public getter shipped in ai@7.1.1 and was not backported to SDK 6.
const hasPublicSettingsGetter = typeof Object.getOwnPropertyDescriptor(ToolLoopAgent.prototype, "settings")?.get === "function";

it.skipIf(!hasPublicSettingsGetter)("inherits a native ToolLoopAgent's public settings; explicit options win", async () => {
  const events: string[] = [];
  const model = scriptedModel(() => text("attached"));
  // The cast keeps the SDK 6 lane type-checking, where `settings` is still TypeScript-private.
  const native = new ToolLoopAgent({ model, instructions: "Native instructions",
    onStepFinish: () => { events.push("step"); }, onFinish: () => { events.push("finish"); } }) as unknown as
    { tools: {}; readonly settings: Partial<AgentConfig<{}>> & Pick<AgentConfig<{}>, "model"> };
  const agent = attachDurability(native, { name: "attached" });
  expect(agent.config).toMatchObject({ model, instructions: "Native instructions" });
  const overridden = attachDurability(native, { name: "attached_override", system: "Override system",
    onFinish: () => { events.push("override"); } });
  expect(overridden.config.instructions).toBeUndefined();
  const h = createInMemoryHarness(); agent.register(h.worker); overridden.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("hi")).text).toBe("attached");
    expect(events).toEqual(["step", "finish"]);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("Native instructions");
    expect((await overridden.client(h.client).run("hi")).text).toBe("attached");
    expect(events).toEqual(["step", "finish", "step", "override"]);
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain("Override system");
  } finally { await h.close(); }
});

it("ignores the TypeScript-private settings field of a native ToolLoopAgent", () => {
  const model = scriptedModel(() => text("unused"));
  // AI SDK releases without the public getter compile `private readonly settings` to an own data property.
  const legacy: { tools: {} } = Object.defineProperty(new ToolLoopAgent({ model }), "settings",
    { value: { model, instructions: "Private instructions must not be copied" } });
  // @ts-expect-error An agent without public settings needs an explicit model.
  expect(() => attachDurability(legacy, { name: "opaque_without_model" })).toThrow("explicit name and model");
  expect(attachDurability(legacy, { name: "opaque", model }).config.instructions).toBeUndefined();
});

it.each([false, true])("inherits supported public settings without mutating their owner; getter=%s", async getter => {
  const events: string[] = [];
  const settings = Object.freeze({
    model: scriptedModel(() => text('{"answer":42}')),
    instructions: "Inherited instructions",
    output: Output.object({ schema: z.object({ answer: z.number() }) }),
    runtimeContext: { tenant: "public" }, toolsContext: { work: { source: "public" } },
    prepareStep: () => { events.push("prepare"); return undefined; },
    stopWhen: () => true,
    onStepFinish: () => { events.push("step"); }, onStepEnd: () => { events.push("stepEnd"); },
    onFinish: () => { events.push("finish"); }, onEnd: () => { events.push("end"); },
    telemetry: { isEnabled: false }, experimental_telemetry: { isEnabled: false },
    contextSchema: z.object({ tenant: z.string() }), toolApproval: false,
    temperature: 0,
  } satisfies Partial<AgentConfig<{}, { answer: number }>>);
  const source = getter ? { tools: {}, get settings() { return settings; } } : { tools: {}, settings };
  const agent = attachDurability(source, { name: `public_settings_${getter}` });
  expect(agent.config).toMatchObject(settings);
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("hi")).output).toEqual({ answer: 42 });
    expect(events).toEqual(["prepare", "step", "stepEnd", "finish", "end"]);
    expect(JSON.stringify(settings.model.doGenerateCalls[0]?.prompt)).toContain("Inherited instructions");
    const overrideModel = scriptedModel(() => text('{"answer":7}'));
    const overridden = extractToolLoopAgentSettings(source, {
      name: "overridden", model: overrideModel, system: "Override system", runtimeContext: { tenant: "override" },
      toolsContext: {}, temperature: 0.5,
    });
    expect(overridden).toMatchObject({ model: overrideModel, system: "Override system", temperature: 0.5, toolsContext: {} });
    expect(overridden.instructions).toBeUndefined();
    expect(settings.instructions).toBe("Inherited instructions");
    expect(settings.runtimeContext).toEqual({ tenant: "public" });
    expect(overridden.tools).toBe(source.tools);
  } finally { await h.close(); }
});

it.each(["prepareCall", "callOptionsSchema", "abortSignal", "timeout"])("does not silently inherit unsupported public %s", key => {
  const settings = { model: scriptedModel(() => text("unused")), [key]: true };
  expect(() => attachDurability({ tools: {}, settings }, { name: "unsupported_public" })).toThrow(`Unsupported native ${key}`);
});

it("records MCP discovery and call activities, pooling and closing connections", async () => {
  let connections = 0, closes = 0, executions = 0;
  const pool = new MCPClientPool(async () => {
    connections++;
    return { tools: async () => ({ quote: tool({ inputSchema: z.object({}), execute: () => { executions++; return "1.10"; } }) }), close: async () => { closes++; } };
  });
  const agent = new DurableAgent({
    name: "mcp", mcp: { rates: pool },
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "rates__quote", id: "mcp-1", input: {} })),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("quote");
    expect(result.text).toBe("1.10"); expect(connections).toBe(1); expect(executions).toBe(1);
    const names = h.worker.executedActivities.map(a => a.name);
    expect(names).toContain("agent__mcp__mcp__rates__list_tools");
    expect(names).toContain("agent__mcp__mcp__rates__call_tool");
  } finally { await h.close(); await pool.close(); }
  expect(closes).toBe(1);
});

it("preserves unread session events across continueAsNew beyond per-turn maxSteps", async () => {
  const agent = new DurableAgent({
    name: "bounded_session", limits: new Limits({ maxSteps: 1, maxTurnsPerGeneration: 2 }), historyStore: new InMemoryHistoryStore(),
    model: scriptedModel(p => text(String(userText(p).length))),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).runSession("1");
    for (let i = 2; i <= 7; i++) await handle.send(String(i));
    await handle.finish();
    const result = await handle.waitForResult();
    expect(result.text).toBe("7"); expect(result.messages).toHaveLength(14);
    expect(result.generation).toBe(3);
  } finally { await h.close(); }
});

it("deduplicates concurrent client starts using backend atomic create", async () => {
  const h = createInMemoryHarness();
  const agent = new DurableAgent({ name: "start_race", model: scriptedModel(() => text("once")) });
  agent.register(h.worker); await h.worker.start();
  try {
    const api = agent.client(h.client);
    const handles = await Promise.all(Array.from({ length: 10 }, () => api.start("go", { idempotencyKey: "same", reuseExisting: true })));
    expect(new Set(handles.map(handle => handle.instanceId)).size).toBe(1);
    await handles[0]!.waitForResult();
    expect(h.worker.executedActivities.filter(a => a.name.endsWith("__model_step"))).toHaveLength(1);
  } finally { await h.close(); }
});

it("records the final streamed tool output and applies native async toModelOutput", async () => {
  const agent = new DurableAgent({
    name: "streaming_tool",
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "progress", id: "progress-1", input: {} })),
    tools: { progress: tool({
      inputSchema: z.object({}),
      execute: async function* () { yield "partial"; yield "final"; },
      toModelOutput: async ({ output }) => ({ type: "text", value: `mapped:${output}` }),
    }) },
  });

  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("go");
    expect(result.text).toBe("mapped:final");
    expect(h.worker.executedActivities.filter(a => a.name.endsWith("__tool__progress"))).toHaveLength(1);
  } finally { await h.close(); }
});

it("does not poison immutable history when a model activity is redelivered after writing", async () => {
  class InterruptedStore extends InMemoryHistoryStore {
    interrupted = false;
    override put(key: string, messages: ModelMessage[], steps?: string[]): void {
      super.put(key, messages, steps);
      if (!this.interrupted && messages.some(message => message.role === "assistant")) {
        this.interrupted = true;
        throw new Error("Simulated failure after snapshot write, before activity completion");
      }
    }
  }
  let attempt = 0;
  const agent = new DurableAgent({
    name: "snapshot_redelivery", historyStore: new InterruptedStore(),
    modelRetryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }),
    model: scriptedModel(() => text(++attempt === 1 ? "uncommitted" : "committed")),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("go");
    expect(result.text).toBe("committed");
    expect(result.messages).toHaveLength(2);
    expect(attempt).toBe(2);
  } finally { await h.close(); }
});
