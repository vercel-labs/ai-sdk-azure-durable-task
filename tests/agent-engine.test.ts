import { expect, it } from "vitest";
import { tool, generateText, stepCountIs, APICallError, type UIMessageChunk, type ModelMessage } from "ai";
import { z } from "zod";
import {
  DurableAgent, DurableTaskAgent, defineDurableTaskAgent, defineDurableAgent, FatalToolError, NonRetryableToolError,
  DurableModelRegistry, PolicyConflictError, InMemoryHistoryStore, Limits,
  durableGenerateText, toToolResultMessage, buildBoundedCustomStatus, InMemoryStreamBroker,
} from "../src/index.js";
import { removePendingExternalEventWaiter } from "../src/approvals.js";
import { calls, text, scriptedModel, createInMemoryHarness } from "../src/testing/index.js";
import { toolValues, userText } from "../examples/common.js";
import type { Task } from "@microsoft/durabletask-js";
import { MockLanguageModelV3 } from "../src/testing/index.js";
import * as sdkTesting from "ai/test";
import { simulateReadableStream } from "ai/test";
import type { LanguageModel } from "ai";
import { InMemoryDecisionStore } from "../src/index.js";
import { durableTool, ToolPolicy, RetryPolicy } from "../src/index.js";
import { coalesceChunks } from "../src/streaming.js";
import { sumUsage, appendStepMessages } from "../src/steps.js";

it.each([64, 128])("claim-check threshold counts serialized UTF-8 bytes; threshold=%s", async threshold => {
  const value = "é".repeat(40);
  const agent = new DurableTaskAgent({ name: `claim_utf8_${threshold}`, historyStore: new InMemoryHistoryStore(),
    toolOutputOffloadThresholdBytes: threshold,
    model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "work", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), execute: () => value }) } });
  await withAgents([agent], async h => {
    const result = await agent.client(h.client).run("go");
    const activity = h.worker.executedActivities.find(a => a.name.endsWith("__tool__work"))!;
    const completed = h.hub.getHistoryEvents(result.instanceId).map(e => e.getTaskcompleted()).find(e => e?.getTaskscheduledid() === activity.taskId)!;
    const outcome = JSON.parse(completed.getResult()!.getValue());
    if (threshold === 64) expect(outcome.value).toHaveProperty("__tool_output_ref__");
    else expect(outcome.value).toBe(value);
  });
});

it("parallel gates re-arm only the invalid-token waiter without losing other approvals", async () => {
  const agent = new DurableTaskAgent({ name: "batch_invalid_token",
    model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "first", input: {} }, { name: "work", id: "second", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "ok" }) } });
  await withAgents([agent], async h => {
    const handle = await agent.client(h.client).start("go"); await handle.waitForApprovalOrCompletion(5);
    const second = (await handle.customStatus())!.pendingApprovals.find(p => p.toolCallId === "second")!;
    await h.client.raiseOrchestrationEvent(handle.instanceId, `vercel_ai.approval.second.${second.approvalToken}`, { approved: true, approvalToken: "wrong" });
    await handle.approve("second", true);
    await expect.poll(async () => (await handle.customStatus())?.pendingApprovals.map(p => p.toolCallId)).toEqual(["first"]);
    await handle.approve("first", true);
    expect((await handle.waitForResult(5)).text).toBe("done");
    expect(h.hub.getHistoryEvents(handle.instanceId).filter(e => e.hasTimercreated())).toHaveLength(1);
  });
});

it("forwards native settings and invokes worker hooks once per model turn / final turn", async () => {
  const prepared: number[] = [], finished: number[] = [], finals: number[] = [];
  const model = scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "w", input: {} }));
  const agent = new DurableAgent({
    name: "native_hooks", model, instructions: "Native instruction alias",
    toolChoice: "auto", activeTools: ["work"], providerOptions: { test: { mode: "enabled" } },
    experimental_context: { traceId: "trace" },
    prepareStep: ({ stepNumber, experimental_context }) => {
      expect(experimental_context).toEqual({ traceId: "trace" });
      prepared.push(stepNumber); return {};
    },
    onStepFinish: event => { finished.push(event.stepNumber); },
    onFinish: event => { finals.push(event.stepNumber); },
    tools: { work: tool({ inputSchema: z.object({}), execute: () => "ok" }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("go")).text).toBe("done");
    expect(prepared).toEqual([0, 1]); expect(finished).toEqual([0, 1]); expect(finals).toEqual([1]);
    expect(model.doGenerateCalls[0]?.prompt[0]).toMatchObject({ role: "system", content: "Native instruction alias" });
    expect(model.doGenerateCalls[0]?.providerOptions).toEqual({ test: { mode: "enabled" } });
    expect(model.doGenerateCalls[0]?.tools?.map(t => t.name)).toEqual(["work"]);
  } finally { await h.close(); }
});

it("matches native undefined/null defaults and preserves custom native tool-output variants", async () => {
  const call = { toolCallId: "x", toolName: "work", input: {} };
  const native = await generateText({
    model: scriptedModel(() => calls({ name: "work", id: "x", input: {} })),
    prompt: "go", tools: { work: tool({ inputSchema: z.object({}), execute: () => undefined }) }, maxRetries: 0,
  });
  const nativeResult = native.response.messages.flatMap(message => typeof message.content === "string" ? [] : message.content.filter(part => part.type === "tool-result"))[0];
  expect(nativeResult?.output).toEqual({ type: "json", value: null });
  expect((await toToolResultMessage(call, {})).output).toEqual(nativeResult?.output);
  expect((await toToolResultMessage(call, { value: null })).output).toEqual({ type: "json", value: null });
  for (const output of [
    { type: "text" as const, value: "custom" },
    { type: "json" as const, value: { answer: 42 } },
    { type: "content" as const, value: [{ type: "text" as const, text: "content" }] },
    { type: "execution-denied" as const, reason: "denied" },
  ]) {
    const definition = tool({ inputSchema: z.object({}), toModelOutput: async () => output });
    expect((await toToolResultMessage(call, {}, definition)).output).toEqual(output);
  }
});

it.each([false, true])("preserves opaque reasoning/tool-call/result signatures into the next provider turn; streaming=%s", async streaming => {
  const signature = { test: { signature: "opaque-thinking-signature" } };
  const model = scriptedModel(p => {
    if (toolValues(p).length) return text("done");
    const reply = calls({ name: "work", id: "signed", input: {} });
    reply.content.unshift({ type: "reasoning", text: "reason", providerMetadata: signature });
    const call = reply.content.find(part => part.type === "tool-call");
    if (call) call.providerMetadata = signature;
    return reply;
  });
  const agent = new DurableAgent({ name: "metadata", model, streamPublisher: streaming ? new InMemoryStreamBroker() : undefined, tools: { work: tool({ inputSchema: z.object({}), execute: () => "ok" }) } });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("go");
    expect(JSON.stringify(result.messages)).toContain("opaque-thinking-signature");
    const nextPrompt = streaming ? model.doStreamCalls[1]?.prompt : model.doGenerateCalls[1]?.prompt;
    const assistant = nextPrompt?.find(m => m.role === "assistant");
    expect(assistant?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "reasoning", providerOptions: signature }),
      expect.objectContaining({ type: "tool-call", providerOptions: signature }),
    ]));
    expect(result.messages.find(message => message.role === "tool")?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool-result", providerOptions: signature }),
    ]));
    expect(result.toolCalls).toEqual([{ toolName: "work", toolCallId: "signed", input: {} }]);
  } finally { await h.close(); }
});

it("queues concurrent runSession submissions by turnId, retaining queued events across rollover", async () => {
  const agent = new DurableAgent({
    name: "session_queue", historyStore: new InMemoryHistoryStore(),
    limits: new Limits({ maxTurnsPerGeneration: 2 }),
    model: scriptedModel(p => text(userText(p).at(-1)!)),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const api = agent.client(h.client);
    const handles = await Promise.all(Array.from({ length: 7 }, (_, i) =>
      api.runSession(`message-${i}`, { threadId: "same", turnId: `turn-${i}` })));
    expect(new Set(handles.map(handle => handle.instanceId)).size).toBe(1);
    await Promise.all(handles.map(handle => handle.waitForTurn()));
    const status = await handles[0]!.customStatus();
    expect(status?.completedTurnIds).toEqual(expect.arrayContaining(Array.from({ length: 7 }, (_, i) => `turn-${i}`)));
    await handles[0]!.finish();
    const result = await handles[0]!.waitForResult();
    expect(result.messages.filter(message => message.role === "user").map(message => message.content).sort())
      .toEqual(Array.from({ length: 7 }, (_, i) => `message-${i}`));
    expect(result.generation).toBe(3);
  } finally { await h.close(); }
});

it("keeps global tool step/effect identity monotonic over generation rollover", async () => {
  const steps: number[] = [], keys: string[] = [];
  const agent = new DurableAgent({
    name: "monotonic", limits: new Limits({ stepsPerGeneration: 1 }),
    model: scriptedModel(p => toolValues(p).length === 3 ? text("done") : calls({ name: "work", id: "reused-across-steps", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), execute: (_input, options) => {
      if (!("durable" in options) || !options.durable || typeof options.durable !== "object") throw new Error("Missing durable context");
      const context = options.durable as { step: number; idempotencyKey: string };
      steps.push(context.step); keys.push(context.idempotencyKey); return "ok";
    } }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    await agent.client(h.client).run("go");
    expect(steps).toEqual([0, 1, 2]); expect(new Set(keys).size).toBe(3);
  } finally { await h.close(); }
});

it("composes durableGenerateText with the worker-bound HistoryStore, rejecting silent store substitution", async () => {
  const store = new InMemoryHistoryStore();
  const agent = new DurableAgent({ name: "functional_store", historyStore: store, model: scriptedModel(() => text("stored")) });
  const h = createInMemoryHarness(); agent.register(h.worker);
  h.worker.addNamedOrchestrator("owner", async function* (ctx) {
    return yield* durableGenerateText(ctx, { agent, prompt: "go", historyStore: store });
  });
  h.worker.addNamedOrchestrator("wrong_store", async function* (ctx) {
    return yield* durableGenerateText(ctx, { agent, prompt: "go", historyStore: new InMemoryHistoryStore() });
  });
  await h.worker.start();
  try {
    const id = await h.client.scheduleNewOrchestration("owner", {});
    const result = await h.client.waitForOrchestrationCompletion(id, true, 5); result!.raiseIfFailed();
    expect(JSON.parse(result!.serializedOutput!).history).toHaveProperty("__history_ref__");
    const wrong = await h.client.scheduleNewOrchestration("wrong_store", {});
    const failed = await h.client.waitForOrchestrationCompletion(wrong, true, 5);
    expect(() => failed!.raiseIfFailed()).toThrow("historyStore");
  } finally { await h.close(); }
});

it("guards conflicting model/orchestration registrations instead of overwriting handlers", async () => {
  const one = scriptedModel(() => text("one")), two = scriptedModel(() => text("two"));
  const registry = new DurableModelRegistry().register("model", one).register("model", one);
  expect(() => registry.register("model", two)).toThrow(PolicyConflictError);
  const h = createInMemoryHarness();
  const a = new DurableAgent({ name: "same_name", model: one }), b = new DurableAgent({ name: "same_name", model: two });
  a.register(h.worker); a.register(h.worker);
  expect(() => b.register(h.worker)).toThrow(PolicyConflictError);
  await h.close();
});

it.each(["map", "record"] as const)("removes only the exact pending waiter using %s storage", async kind => {
  const h = createInMemoryHarness();
  h.worker.addNamedOrchestrator(`waiter_${kind}`, async function* (ctx): AsyncGenerator<Task<unknown>, unknown, unknown> {
    const first = ctx.waitForExternalEvent("MixedCase"), second = ctx.waitForExternalEvent("MixedCase");
    const pending = kind === "map" ? new Map([["mixedcase", [first, second]]]) : { mixedcase: [first, second] };
    const adapter = { _pendingEvents: pending };
    removePendingExternalEventWaiter(adapter, "MIXEDCASE", first);
    const remaining = pending instanceof Map ? pending.get("mixedcase") : pending.mixedcase;
    if (remaining?.length !== 1 || remaining[0] !== second) throw new Error("Wrong waiter removed");
    removePendingExternalEventWaiter(adapter, "MixedCase", second);
    return pending instanceof Map ? pending.size : Object.keys(pending).length;
  });
  await h.worker.start();
  try {
    const id = await h.client.scheduleNewOrchestration(`waiter_${kind}`, {});
    const result = await h.client.waitForOrchestrationCompletion(id, true, 5); result!.raiseIfFailed();
    expect(JSON.parse(result!.serializedOutput!)).toBe(0);
  } finally { await h.close(); }
});

it.each(["cleanup", "asyncDispose", "dispose"] as const)("cleans worker deps on success and failure using %s", async mode => {
  let cleanups = 0;
  const depsFactory = () => ({
    [Symbol.asyncDispose]: mode === "asyncDispose" ? async () => { cleanups++; } : undefined,
    [Symbol.dispose]: mode === "dispose" ? () => { cleanups++; } : undefined,
  });
  const h = createInMemoryHarness();
  const make = (fail: boolean) => new DurableAgent({
    name: `dispose_${mode}_${fail}`, depsFactory, failRunOnToolError: fail,
    depsCleanup: mode === "cleanup" ? () => { cleanups++; } : undefined,
    model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "w", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), execute: () => { if (fail) throw new Error("tool failed"); return "ok"; } }) },
  });

  const good = make(false), bad = make(true); good.register(h.worker); bad.register(h.worker); await h.worker.start();
  try {
    await good.client(h.client).run("go");
    await expect(bad.client(h.client).run("go")).rejects.toThrow("tool failed");
    expect(cleanups).toBe(2);
  } finally { await h.close(); }
});

  async function withAgents(agents: DurableAgent<any, any, any, any>[], run: (h: ReturnType<typeof createInMemoryHarness>) => Promise<void>) {
    const h = createInMemoryHarness();
    agents.forEach(agent => agent.register(h.worker)); await h.worker.start();
    try { await run(h); } finally { await h.close(); }
  }
  async function chunks(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
    const result: UIMessageChunk[] = [];
    const reader = stream.getReader();
    while (true) { const { value, done } = await reader.read(); if (done) break; result.push(value); }
    return result;
  }
  it("exports DurableTaskAgent/factory as primary names with identity-preserving legacy aliases", () => {
    expect(DurableTaskAgent.name).toBe("DurableTaskAgent");
    expect(DurableAgent).toBe(DurableTaskAgent);
    expect(defineDurableTaskAgent).toBe(defineDurableAgent);
  });
  it("closes each session turn and parked approval UI stream without a reader timeout", async () => {
    const broker = new InMemoryStreamBroker();
    const agent = new DurableTaskAgent({ name: "review_a", model: scriptedModel(() => text("hello")),
      streamPublisher: broker, streamSubscriber: broker });
    await withAgents([agent], async h => {
      const api = agent.client(h.client);
      for (const prompt of ["first", "second"]) {
        const handle = await api.runSession(prompt, { threadId: "review_a" });
        await handle.waitForTurn(5);
        const events = await chunks(handle.toUIMessageStream({ pollIntervalMs: 5, readerTimeoutSeconds: 1 }));
        expect(events.filter(chunk => chunk.type === "start")).toHaveLength(1);
        expect(events.filter(chunk => chunk.type === "finish")).toHaveLength(1);
      }
    });
  });
  it.each([Error, NonRetryableToolError])("%s becomes model-visible tool-error and leaves a session usable", async ErrorType => {
    const agent = new DurableTaskAgent({ name: `review_b_${ErrorType.name}`,
      model: scriptedModel(p => toolValues(p).length ? text("recovered") : calls({ name: "lookup", id: "lookup", input: {} })),
      tools: { lookup: tool({ inputSchema: z.object({}), execute: (): string => { throw new ErrorType("City not found"); } }) } });
    await withAgents([agent], async h => {
      const api = agent.client(h.client);
      const first = await api.runSession("weather", { threadId: "review_b" });
      expect((await first.waitForTurn(5)).latestTextPreview).toBe("recovered");
      await (await api.runSession("again", { threadId: "review_b" })).waitForTurn(5);
      await first.finish();
      const result = await first.waitForResult(5);
      expect(result.stepHistory?.some(step => JSON.parse(step).content.some((part: { type: string }) => part.type === "tool-error"))).toBe(true);
    });
  });
  it.each([false, true])("supports explicit fatal tool failures; failRunOnToolError=%s", async option => {
    const agent = new DurableTaskAgent({ name: `review_fatal_${option}`, failRunOnToolError: option,
      model: scriptedModel(() => calls({ name: "lookup", id: "lookup", input: {} })),
      tools: { lookup: tool({ inputSchema: z.object({}), execute: (): string => { throw option ? new Error("fatal") : new FatalToolError("fatal"); } }) } });
    await withAgents([agent], async h => { await expect(agent.client(h.client).run("go")).rejects.toThrow("fatal"); });
  });
  it("retries a single retryable provider 529 by default", async () => {
    let attempts = 0;
    const agent = new DurableTaskAgent({ name: "review_c", model: scriptedModel(() => {
      if (!attempts++) throw new APICallError({ message: "Overloaded", url: "https://provider.invalid", requestBodyValues: {},
        statusCode: 529, isRetryable: true, responseHeaders: { "retry-after": "0" } });
      return text("ok");
    }) });
    await withAgents([agent], async h => { expect((await agent.client(h.client).run("go")).text).toBe("ok"); });
    expect(attempts).toBe(2);
  }, 10_000);
  it("prepareStep restarts stepNumber/steps per turn and exposes totalStepNumber", async () => {
    const seen: number[][] = [];
    const agent = new DurableTaskAgent({ name: "review_d", model: scriptedModel(() => text("ok")),
      prepareStep: ({ stepNumber, totalStepNumber, steps }) => { seen.push([stepNumber, totalStepNumber, steps.length]); return {}; } });
    await withAgents([agent], async h => {
      const api = agent.client(h.client);
      await (await api.runSession("first", { threadId: "review_d" })).waitForTurn(5);
      await (await api.runSession("second", { threadId: "review_d" })).waitForTurn(5);
    });
    expect(seen).toEqual([[0, 0, 0], [0, 1, 0]]);
  });
  it.each([false, true])("probeE: step budget stops gracefully unless throwOnMaxSteps=%s", async throwOnMaxSteps => {
    let n = 0;
    const broker = new InMemoryStreamBroker();
    const agent = new DurableTaskAgent({ name: `review_e_${throwOnMaxSteps}`, limits: new Limits({ maxSteps: 3, throwOnMaxSteps }),
      streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(() => calls({ name: "noop", id: `c${n++}`, input: {} })),
      tools: { noop: tool({ inputSchema: z.object({}), execute: () => "ok" }) } });
    await withAgents([agent], async h => {
      if (throwOnMaxSteps) await expect(agent.client(h.client).run("go")).rejects.toThrow("exceeded maxSteps");
      else {
        const handle = await agent.client(h.client).start("go");
        const result = await handle.waitForResult(5);
        expect(result.steps).toBe(3); expect(result.stepHistory).toHaveLength(3);
        expect((await chunks(handle.toUIMessageStream())).at(-1)).toEqual({ type: "data-durable-cursor", transient: true,
          data: { instanceId: handle.instanceId, cursor: broker.readPage(handle.instanceId, 0).lastCursor } });
        expect(broker.read(handle.instanceId, 0).find(event => event.chunk.type === "finish")?.chunk).toMatchObject({ finishReason: "tool-calls" });
      }
    });
  });
  it.each([true, false])("probeF: child approvals are visible and routable through the parent; approved=%s", async approved => {
    let effects = 0;
    const child = new DurableTaskAgent({ name: `review_child_${approved}`,
      model: scriptedModel(p => p.some(message => message.role === "tool") ? text("child done") : calls({ name: "danger", id: "danger", input: {} })),
      tools: { danger: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => ++effects }) } });
    const parent = new DurableTaskAgent({ name: `review_parent_${approved}`,
      model: scriptedModel(p => toolValues(p).length ? text("parent done") : calls({ name: "delegate", id: "delegate", input: { prompt: "danger" } })),
      tools: { delegate: child.asTool() } });
    await withAgents([parent], async h => {
      const handle = await parent.client(h.client).start("go");
      const gate = await handle.waitForApprovalOrCompletion(3);
      expect(gate).toMatchObject({ toolCallId: "danger", kind: "approval" });
      if (approved) await handle.approve("danger", true);
      else await handle.deny("danger", { reason: "denied" });
      expect((await handle.waitForResult(5)).text).toBe("parent done");
    });
    expect(effects).toBe(approved ? 1 : 0);
  });
  it.each([false, true])("probeG: request/response bodies are excluded unless explicitly included=%s", async includeRequestResponseBodies => {
    let n = 0;
    const model = new MockLanguageModelV3({ doGenerate: async options => ({
      content: n < 4 ? calls({ name: "noop", id: `c${n}`, input: {} }).content : text("done").content,
      finishReason: { unified: n++ < 4 ? "tool-calls" : "stop", raw: undefined },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } },
      warnings: [], request: { body: JSON.stringify(options.prompt) }, response: { body: "provider body" },
    }) });
    const agent = new DurableTaskAgent({ name: `review_g_${includeRequestResponseBodies}`, model, includeRequestResponseBodies,
      tools: { noop: tool({ inputSchema: z.object({}), execute: () => "ok".repeat(200) }) } });
    await withAgents([agent], async h => {
      const result = await agent.client(h.client).run("go");
      expect(result.stepHistory).toHaveLength(5);
      for (const encoded of result.stepHistory!) {
        const step = JSON.parse(encoded);
        expect(Boolean(step.request.body)).toBe(includeRequestResponseBodies);
        expect(Boolean(step.response.body)).toBe(includeRequestResponseBodies);
      }
    });
  });
  it("coalesces adjacent text/reasoning deltas without merging distinct parts or boundaries", () => {
    expect(coalesceChunks([
      { type: "text-delta", id: "a", delta: "one" }, { type: "text-delta", id: "a", delta: "two" },
      { type: "text-delta", id: "b", delta: "three" },
      { type: "reasoning-delta", id: "r", delta: "think" }, { type: "reasoning-delta", id: "r", delta: "more" },
    ])).toEqual([
      { type: "text-delta", id: "a", delta: "onetwo" }, { type: "text-delta", id: "b", delta: "three" },
      { type: "reasoning-delta", id: "r", delta: "thinkmore" },
    ]);
  });
  it.each([false, true])("trace HTTP headers are opt-in; propagateTraceHeaders=%s", async propagateTraceHeaders => {
    const model = scriptedModel(() => text("ok"));
    const agent = new DurableTaskAgent({ name: `review_trace_${propagateTraceHeaders}`, model, propagateTraceHeaders });
    const traceContext = { traceparent: "00-1234567890abcdef1234567890abcdef-1234567890abcdef-01" };
    await withAgents([agent], async h => { await agent.client(h.client).run("go", { traceContext }); });
    expect(model.doGenerateCalls[0]?.headers?.traceparent).toBe(propagateTraceHeaders ? traceContext.traceparent : undefined);
  });
  it("normalizes number/object token usage and cumulative/non-cumulative response messages", () => {
    const usage = sumUsage([
      { usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, reasoningTokens: 1 } },
      { usage: { inputTokens: { total: 20, noCache: 15, cacheRead: 5, cacheWrite: 0 },
        outputTokens: { total: 8, text: 6, reasoning: 2 } } },
    ]);
    expect(usage).toMatchObject({ inputTokens: 30, outputTokens: 13, totalTokens: 43,
      inputTokenDetails: { cacheReadTokens: 7 }, outputTokenDetails: { reasoningTokens: 3 } });
    const user: ModelMessage = { role: "user", content: "go" }, assistant: ModelMessage = { role: "assistant", content: "done" };
    expect(appendStepMessages([user], [assistant])).toEqual([user, assistant]);
    expect(appendStepMessages([user], [user, assistant])).toEqual([user, assistant]);
  });
  it("accepts v7 context/callback/telemetry/toolApproval aliases on either SDK", async () => {
    let toolContext: unknown, finished = 0, ended = 0;
    const broker = new InMemoryStreamBroker();
    const agent = new DurableTaskAgent({ name: "review_aliases", runtimeContext: { run: 1 }, toolsContext: { work: { scoped: 2 } },
      telemetry: { isEnabled: false }, streamPublisher: broker, streamSubscriber: broker,
      onStepEnd: () => { finished++; }, onEnd: () => { ended++; },
      toolApproval: true,
      model: scriptedModel(p => p.some(message => message.role === "tool") ? text("done") : calls({ name: "work", id: "original", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), execute: (_input, options) => {
        toolContext = Reflect.get(options, "runtimeContext"); return "ok";
      } }) },
      prepareStep: options => { expect(options.runtimeContext).toEqual({ run: 1 }); return {}; },
    });
    await withAgents([agent], async h => {
      const handle = await agent.client(h.client).start("go");
      await handle.waitForApprovalOrCompletion(5);
      const parked = await chunks(handle.toUIMessageStream({ pollIntervalMs: 5, readerTimeoutSeconds: 1 }));
      expect(parked).toContainEqual({ type: "tool-approval-request", approvalId: (await handle.pendingApproval())!.approvalToken, toolCallId: "original" });
      await handle.deny("original");
      await handle.waitForResult(5);
      expect(broker.read(handle.instanceId, 0).some(event => event.chunk.type === "tool-output-denied")).toBe(true);
    });
    expect(toolContext).toBeUndefined(); expect(finished).toBe(2); expect(ended).toBe(1);
  });
it("bounds turn correlation without losing the latest completed identity", () => {
  const status = buildBoundedCustomStatus({
    state: "idle", step: 100, generation: 10, cursor: 100, pendingApprovals: [], recentEvents: [],
    turnId: "last", completedTurnIds: Array.from({ length: 1000 }, (_, i) => `turn-${i}`), lastCompletedTurnId: "turn-999",
  });

  expect(status.completedTurnIds).toHaveLength(32);
  expect(status.lastCompletedTurnId).toBe("turn-999");
  expect(Buffer.byteLength(JSON.stringify(status))).toBeLessThanOrEqual(7500);
});

  it.skipIf(!Reflect.has(sdkTesting, "MockLanguageModelV4"))("runs native V4 scripted models on AI SDK 7", async () => {
    const model = scriptedModel(() => text("v4"), "v4");
    expect(model.specificationVersion).toBe("v4");
    const agent = new DurableTaskAgent({ name: "review_v4", model: model as unknown as LanguageModel });
    await withAgents([agent], async h => { expect((await agent.client(h.client).run("go")).text).toBe("v4"); });
  });
  it("publishes hundreds of token deltas as one compact broker delta and preserves sources", async () => {
    const broker = new InMemoryStreamBroker();
    const model = new MockLanguageModelV3({ doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start" as const, warnings: [] },
          { type: "source" as const, sourceType: "url" as const, id: "source", url: "https://example.com", title: "Citation" },
          { type: "text-start" as const, id: "text" },
          ...Array.from({ length: 500 }, () => ({ type: "text-delta" as const, id: "text", delta: "x" })),
          { type: "text-end" as const, id: "text" },
          { type: "finish" as const, finishReason: { unified: "length" as const, raw: "length" },
            usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 500, text: 500, reasoning: 0 } } },
        ], initialDelayInMs: null, chunkDelayInMs: null,
      }),
    }) });
    const agent = new DurableTaskAgent({ name: "review_coalescing", model, streamPublisher: broker, streamSubscriber: broker });
    await withAgents([agent], async h => {
      const handle = await agent.client(h.client).start("go"); await handle.waitForResult(5);
      const events = broker.read(handle.instanceId, 0);
      expect(events.filter(event => event.chunk.type === "text-delta")).toHaveLength(1);
      expect(events.find(event => event.chunk.type === "text-delta")?.chunk).toMatchObject({ delta: "x".repeat(500) });
      expect(events.some(event => event.chunk.type === "source-url")).toBe(true);
      expect(events.at(-1)?.chunk).toMatchObject({ type: "finish", finishReason: "length" });
      const cursor = events.at(-2)!.cursor;
      expect((await chunks(handle.toUIMessageStream({ cursor }))).filter(chunk => chunk.type !== "data-durable-cursor"))
        .toEqual([expect.objectContaining({ type: "start" }), { type: "finish", finishReason: "length" }]);
    });
  });
  it("routes atomic decisions and full child inputs through the parent's shared decision store", async () => {
    const decisions = new InMemoryDecisionStore(), broker = new InMemoryStreamBroker();
    const child = new DurableTaskAgent({ name: "review_atomic_child",
      model: scriptedModel(p => p.some(message => message.role === "tool") ? text("done") : calls({ name: "danger", id: "child-call", input: { n: 1 } })),
      tools: { danger: tool({ inputSchema: z.object({ n: z.number() }), needsApproval: true, execute: () => "ok" }) } });
    const parent = new DurableTaskAgent({ name: "review_atomic_parent", decisionStore: decisions,
      streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => p.some(message => message.role === "tool") ? text("parent") : calls({ name: "child", id: "parent-call", input: { prompt: "go" } })),
      tools: { child: child.asTool() } });
    await withAgents([parent], async h => {
      const handle = await parent.client(h.client).start("go");
      await handle.waitForApprovalOrCompletion(5);
      const pending = await handle.pendingDecision();
      expect(pending).toMatchObject({ toolCallId: "child-call", input: { n: 1 }, instanceId: handle.instanceId });
      expect(pending?.targetInstanceId).not.toBe(handle.instanceId);
      await handle.approvePending({ approvalToken: pending!.approvalToken, approved: true });
      expect((await handle.waitForResult(5)).text).toBe("parent");
    });
  });
  it("exposes all native gates at once and accepts decisions out of tool-call order", async () => {
    const agent = new DurableTaskAgent({ name: "review_parallel_gates", decisionStore: new InMemoryDecisionStore(),
      model: scriptedModel(p => p.some(message => message.role === "tool") ? text("done")
        : calls({ name: "danger", id: "first", input: {} }, { name: "danger", id: "second", input: {} })),
      tools: { danger: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "ok" }) } });
    await withAgents([agent], async h => {
      const handle = await agent.client(h.client).start("go"); await handle.waitForApprovalOrCompletion(5);
      expect((await handle.customStatus())?.pendingApprovals).toHaveLength(2);
      await handle.approve("second", true); await handle.approve("first", true);
      expect((await handle.waitForResult(5)).text).toBe("done");
    });
  });
  it("immediately projects second-gate resolution while the first gate is still waiting", async () => {
    const broker = new InMemoryStreamBroker();
    const executed: string[] = [];
    const agent = new DurableTaskAgent({ name: "review_realtime_gates", decisionStore: new InMemoryDecisionStore(),
      streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => toolValues(p).length ? text("done")
        : calls({ name: "first", id: "first", input: {} }, { name: "second", id: "second", input: {} })),
      tools: {
        first: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { executed.push("first"); return "one"; } }),
        second: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { executed.push("second"); return "two"; } }),
      } });
    await withAgents([agent], async h => {
      const handle = await agent.client(h.client).start("go");
      await handle.waitForApprovalOrCompletion(5);
      expect((await handle.customStatus())?.pendingApprovals).toHaveLength(2);
      await handle.approve("second", true);
      await expect.poll(async () => (await handle.customStatus())?.pendingApprovals.map(p => p.toolCallId)).toEqual(["first"]);
      expect((await handle.customStatus())?.state).toBe("waiting");
      await expect.poll(async () => (await broker.read(handle.instanceId, 0)).filter(e => e.chunk.type === "data-durable-approval-resolved").map(e => e.chunk))
        .toEqual([expect.objectContaining({ data: expect.objectContaining({ toolCallId: "second", decision: expect.objectContaining({ approved: true }) }) })]);
      expect(executed).toEqual([]);
      await handle.approve("first", true);
      expect((await handle.waitForResult(5)).text).toBe("done");
      expect(executed.sort()).toEqual(["first", "second"]);
      expect(h.hub.getHistoryEvents(handle.instanceId).filter(e => e.hasTimercreated())).toHaveLength(1);
    });
  });
  it("times out all remaining batch gates with one timer and publishes every denial", async () => {
    const broker = new InMemoryStreamBroker();
    const agent = new DurableTaskAgent({ name: "review_batch_timeout", approvalTimeoutMs: 50,
      streamPublisher: broker, model: scriptedModel(p => toolValues(p).length ? text("done")
        : calls({ name: "work", id: "first", input: {} }, { name: "work", id: "second", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: (): string => { throw new Error("Must not execute"); } }) } });
    await withAgents([agent], async h => {
      const result = await agent.client(h.client).run("go");
      const resolved = (await broker.read(result.instanceId, 0)).filter(e => e.chunk.type === "data-durable-approval-resolved");
      expect(resolved).toHaveLength(2);
      for (const event of resolved) expect(event.chunk).toMatchObject({ data: { decision: { approved: false, reason: "Approval timed out" } } });
      expect(h.hub.getHistoryEvents(result.instanceId).filter(e => e.hasTimercreated())).toHaveLength(1);
    });
  });

it("claim-checks a 5 MB tool outcome before scheduler serialization and hydrates the full result", async () => {
  const large = "x".repeat(5 * 1024 * 1024);
  let modelValue: unknown, mappedValue: unknown;
  const agent = new DurableTaskAgent({ name: "review_claim_check", historyStore: new InMemoryHistoryStore(),
    model: scriptedModel(p => {
      const values = toolValues(p);
      if (!values.length) return calls({ name: "large", id: "large", input: {} });
      modelValue = values[0]; return text("done");
    }),
    tools: { large: tool({ inputSchema: z.object({}), execute: () => large,
      toModelOutput: ({ output }) => { mappedValue = output; return { type: "text", value: output }; } }) } });
  await withAgents([agent], async h => {
    const result = await agent.client(h.client).run("go");
    const activity = h.worker.executedActivities.find(a => a.name.endsWith("__tool__large"))!;
    const completed = h.hub.getHistoryEvents(result.instanceId).map(e => e.getTaskcompleted()).find(e => e?.getTaskscheduledid() === activity.taskId)!;
    const serialized = completed.getResult()!.getValue();
    expect(Buffer.byteLength(serialized)).toBeLessThan(256);
    expect(JSON.parse(serialized)).toMatchObject({ value: { __tool_output_ref__: expect.any(String) } });
    expect(modelValue).toBe(large); expect(mappedValue).toBe(large);
    expect(result.messages.find(m => m.role === "tool")?.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ output: { type: "text", value: large } }),
    ]));
    for (const event of h.hub.getHistoryEvents(result.instanceId)) {
      expect(Buffer.byteLength(event.getTaskcompleted()?.getResult()?.getValue() ?? "")).toBeLessThan(32_768);
    }
  });
});

it.each([false, true])("automatically rolls over at the byte budget without stepsPerGeneration; store=%s", async stored => {
  const agent = new DurableTaskAgent({ name: `review_byte_rollover_${stored}`,
    historyStore: stored ? new InMemoryHistoryStore() : undefined,
    limits: new Limits({ maxGenerationBytes: 2_000 }),
    model: scriptedModel(p => toolValues(p).length === 3 ? text("done") : calls({ name: "work", id: `work-${toolValues(p).length}`, input: { padding: "x".repeat(600) } })),
    tools: { work: tool({ inputSchema: z.object({ padding: z.string() }), execute: () => "ok" }) } });
  await withAgents([agent], async h => {
    const result = await agent.client(h.client).run("go");
    expect(result.generation).toBeGreaterThan(0);
    expect(result.text).toBe("done");
    expect(result.messages.filter(m => m.role === "tool")).toHaveLength(3);
    expect(h.worker.executedActivities.filter(a => a.name.endsWith("__tool__work"))).toHaveLength(3);
  });
});

it("defaults and validates generation and claim-check byte limits", () => {
  expect(new Limits().maxGenerationBytes).toBe(512_000);
  for (const value of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => new Limits({ maxGenerationBytes: value })).toThrow("positive safe integers");
    expect(() => new DurableTaskAgent({ name: "invalid_offload", model: scriptedModel(() => text("done")), toolOutputOffloadThresholdBytes: value }))
      .toThrow("positive safe integer");
  }
});

it.each(["map", "function"] as const)("N1 falls back to a tool's own approval when the agent %s returns undefined", async mode => {
  let effects = 0;
  const agent = new DurableTaskAgent({ name: `n1_fallback_${mode}`, toolApproval: mode === "map" ? { unrelated: true } : () => undefined,
    model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "work", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { effects++; return "ok"; } }),
      unrelated: tool({ inputSchema: z.object({}), execute: () => "unused" }) } });
  await withAgents([agent], async h => {
    const handle = await agent.client(h.client).start("go"); await handle.waitForApprovalOrCompletion(5);
    expect((await handle.customStatus())?.pendingApprovals).toHaveLength(1); expect(effects).toBe(0);
    await handle.approve("work", true);
    expect((await handle.waitForResult(5)).text).toBe("done"); expect(effects).toBe(1);
  });
});

it("matches native final-event totals and aggregates calls, results and content", async () => {
  const model = () => scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "work", input: {} }));
  const tools = { work: tool({ inputSchema: z.object({}), execute: () => "ok" }) };
  const native = await generateText({ model: model(), tools, prompt: "go", stopWhen: stepCountIs(2), maxRetries: 0 });
  let event: Parameters<NonNullable<import("../src/types.js").AgentConfig<typeof tools>["onEnd"]>>[0] | undefined;
  const agent = new DurableTaskAgent({ name: "n7_end", model: model(), tools, onEnd: e => { event = e; } });
  await withAgents([agent], async h => { await agent.client(h.client).run("go"); });
  expect(JSON.parse(JSON.stringify(event!.totalUsage))).toEqual(JSON.parse(JSON.stringify(native.totalUsage)));
  expect(event!.usage).toEqual(event!.totalUsage);
  expect(event!.finalStep.usage.totalTokens).toBe(20);
  expect(event!.text).toBe(native.text); expect(event!.output).toBe("done"); expect(event!.finishReason).toBe(native.finishReason);
  expect(event!.steps).toHaveLength(native.steps.length);
  expect(event!.toolCalls).toHaveLength(native.steps.flatMap(step => step.toolCalls).length);
  expect(event!.toolResults).toHaveLength(native.steps.flatMap(step => step.toolResults).length);
  expect(event!.content).toHaveLength(native.steps.flatMap(step => step.content).length);
});

it("parses agent and tool context schemas before approval and execution", async () => {
  let runtime: unknown, scoped: unknown;
  const agent = new DurableTaskAgent({ name: "n7_context", runtimeContext: { tenant: "abc" },
    contextSchema: z.object({ tenant: z.string().transform(s => s.toUpperCase()) }),
    toolsContext: { work: { count: "2" } },
    model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "work", input: {} })),
    tools: { work: durableTool({ inputSchema: z.object({}), contextSchema: z.object({ count: z.coerce.number() }),
      execute: (_input, options) => { runtime = options.runtimeContext; scoped = options.context; return "ok"; } }) },
    prepareStep: options => { expect(options.runtimeContext).toEqual({ tenant: "ABC" }); return {}; } });
  await withAgents([agent], async h => {
    const api = agent.client(h.client);
    const first = await api.runSession("go", { threadId: "n7-context" }); await first.waitForTurn(5);
    const second = await api.runSession("again", { threadId: "n7-context" }); await second.waitForTurn(5);
    await second.finish(); await second.waitForResult(5);
  });
  expect(runtime).toEqual({ tenant: "ABC" }); expect(scoped).toEqual({ count: 2 });
});

it.each(["runtime", "tool"] as const)("rejects invalid %s context before any tool effect", async kind => {
  let effects = 0;
  const agent = new DurableTaskAgent({ name: `n7_invalid_${kind}`, runtimeContext: { tenant: 1 },
    contextSchema: kind === "runtime" ? z.object({ tenant: z.string() }) : undefined,
    toolsContext: { work: { count: "invalid" } },
    model: scriptedModel(() => calls({ name: "work", id: "work", input: {} })),
    tools: { work: durableTool({ inputSchema: z.object({}), contextSchema: z.object({ count: z.number() }),
      execute: () => { effects++; return "ok"; } }) } });
  await withAgents([agent], async h => { await expect(agent.client(h.client).run("go")).rejects.toThrow("Invalid"); });
  expect(effects).toBe(0);
});

it("retains initial messages and accumulated responses across prepareStep and rollover", async () => {
  const initial: ModelMessage[][] = [], responses: ModelMessage[][] = [], instructions: unknown[] = [];
  const first = scriptedModel(() => { throw new Error("Prepared model must replace the configured model"); });
  const prepared = scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "work", input: {} }));
  const agent = new DurableTaskAgent({ name: "n7_prepare", model: first, instructions: "initial instructions",
    limits: new Limits({ stepsPerGeneration: 1 }), tools: { work: tool({ inputSchema: z.object({}), execute: () => "ok" }) },
    prepareStep: options => {
      initial.push(options.initialMessages!); responses.push(options.responseMessages!); instructions.push(options.instructions);
      expect(options.model).toBe(first); expect(options.steps).toHaveLength(options.stepNumber);
      return { model: prepared, instructions: "prepared instructions", toolChoice: options.stepNumber === 0 ? "auto" : "none",
        activeTools: ["work"], messages: options.stepNumber === 0 ? [{ role: "user", content: "prepared prompt" }] : options.messages };
    } });
  await withAgents([agent], async h => {
    const result = await agent.client(h.client).run("original prompt");
    expect(result.text).toBe("done"); expect(result.generation).toBe(1);
  });
  expect(initial).toEqual([[{ role: "user", content: "original prompt" }], [{ role: "user", content: "original prompt" }]]);
  expect(responses[0]).toEqual([]); expect(responses[1]?.map(m => m.role)).toEqual(["assistant", "tool"]);
  expect(instructions).toEqual(["initial instructions", "prepared instructions"]);
  expect(prepared.doGenerateCalls[0]?.prompt).toEqual(expect.arrayContaining([{ role: "user", content: [{ type: "text", text: "prepared prompt" }] }]));
  expect(prepared.doGenerateCalls[0]?.prompt[0]).toMatchObject({ role: "system", content: "prepared instructions" });
});
  it("forwards attachment-only messages into each session turn without duplicating conversation history", async () => {
    const model = scriptedModel(() => text("done"));
    const agent = new DurableTaskAgent({ name: "review_attachments", model });
    await withAgents([agent], async h => {
      const api = agent.client(h.client);
      await (await api.runSession("", { threadId: "files", userContent: [{ type: "file", data: "data:text/plain;base64,aGVsbG8=", mediaType: "text/plain" }] })).waitForTurn(5);
      await (await api.runSession("next", { threadId: "files" })).waitForTurn(5);
      expect(model.doGenerateCalls[0]?.prompt.find(message => message.role === "user")?.content.some(part => part.type === "file")).toBe(true);
      expect(model.doGenerateCalls[1]?.prompt.filter(message => message.role === "user")).toHaveLength(2);
    });
  });

it("continues sibling retry chains while a child is parked on approval", async () => {
  let attempts = 0;
  const child = new DurableTaskAgent({ name: "review_observed_child",
    model: scriptedModel(p => p.some(message => message.role === "tool") ? text("child") : calls({ name: "danger", id: "danger", input: {} })),
    tools: { danger: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "ok" }) } });
  const parent = new DurableTaskAgent({ name: "review_observed_parent", onToolAttempt: () => {},
    model: scriptedModel(p => p.some(message => message.role === "tool") ? text("parent")
      : calls({ name: "delegate", id: "delegate", input: { prompt: "go" } }, { name: "work", id: "work", input: {} })),
    tools: { delegate: child.asTool(), work: durableTool({ inputSchema: z.object({}),
      policy: new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }) }),
      execute: (): string => { if (++attempts === 1) throw new Error("transient"); return "recovered"; } }) } });
  await withAgents([parent], async h => {
    const handle = await parent.client(h.client).start("go");
    await handle.waitForApprovalOrCompletion(3);
    for (let i = 0; i < 100 && attempts < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(attempts).toBe(2);
    await handle.approve("danger", true);
    expect((await handle.waitForResult(5)).text).toBe("parent");
  });
});
it("propagates explicit fatal errors from a child instead of silently recovering at the parent", async () => {
  const child = new DurableTaskAgent({ name: "review_fatal_child",
    model: scriptedModel(() => calls({ name: "danger", id: "danger", input: {} })),
    tools: { danger: tool({ inputSchema: z.object({}), execute: (): string => { throw new FatalToolError("child fatal"); } }) } });
  const parent = new DurableTaskAgent({ name: "review_fatal_parent", onToolAttempt: () => {},
    model: scriptedModel(p => p.some(message => message.role === "tool") ? text("unexpected recovery")
      : calls({ name: "delegate", id: "delegate", input: { prompt: "go" } })),
    tools: { delegate: child.asTool() } });
  await withAgents([parent], async h => { await expect(parent.client(h.client).run("go")).rejects.toThrow("child fatal"); });
});
