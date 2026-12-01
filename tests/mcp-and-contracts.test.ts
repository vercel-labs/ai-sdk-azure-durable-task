import { expect, it } from "vitest";
import { tool, stepCountIs, type ToolSet, type ModelMessage } from "ai";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import {
  DurableAgent, InMemoryHistoryStore, InMemoryStreamBroker, Limits,
  durableTool, ToolPolicy, ToolExecution, LocalToolMode, RetryPolicy, MCPClientPool, PolicyConflictError,
  type AgentConfig, type HistoryStore,
} from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text, InMemoryWorker } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";
import { approvalEventName } from "../src/approvals.js";

it.each([false, true])("does not repeat provider-executed, invalid, or unknown tool results; streaming=%s", async streaming => {
  const h = createInMemoryHarness();
  const publisher = streaming ? new InMemoryStreamBroker() : undefined;
  const provider = new DurableAgent({
    name: `provider_${streaming}`, streamPublisher: publisher,
    model: scriptedModel(() => ({
      finishReason: "stop",
      content: [
        { type: "tool-call", toolName: "search", toolCallId: "provider", input: "{}", providerExecuted: true },
        { type: "tool-result", toolName: "search", toolCallId: "provider", result: { found: true } },
        { type: "text", text: "provider done" },
      ],
    })),
    tools: { search: tool({ inputSchema: z.object({}) }) },
  });
  const invalid = new DurableAgent({
    name: `invalid_${streaming}`, streamPublisher: publisher,
    model: scriptedModel(p => toolValues(p).length ? text("corrected") : calls({ name: "work", id: "invalid", input: { n: "wrong" } })),
    tools: { work: tool({ inputSchema: z.object({ n: z.number() }), execute: (): string => { throw new Error("Invalid call executed"); } }) },
  });
  const unknown = new DurableAgent({
    name: `unknown_${streaming}`, streamPublisher: publisher,
    model: scriptedModel(p => toolValues(p).length ? text("corrected") : calls({ name: "missing", id: "unknown", input: {} })),
  });
  for (const agent of [provider, invalid, unknown]) agent.register(h.worker);
  await h.worker.start();
  try {
    for (const agent of [provider, invalid, unknown]) {
      const result = await agent.client(h.client).run("go");
      const results = result.messages.flatMap(message => typeof message.content === "string" ? [] : message.content.filter(part => part.type === "tool-result"));
      expect(results).toHaveLength(1);
      expect(result.text).toBe(agent === provider ? "provider done" : "corrected");
    }
  } finally { await h.close(); }
});

const modes = ["durable", "activity", "orchestrator"] as const;
it.each(modes)("executes transformed input exactly once in %s mode, including approval overrides", async mode => {
  const values: string[] = [];
  const policy = mode === "durable" ? new ToolPolicy() : new ToolPolicy({
    execution: ToolExecution.LOCAL, localMode: mode === "activity" ? LocalToolMode.ACTIVITY_INLINE : LocalToolMode.ORCHESTRATOR_INLINE,
  });
  const agent = new DurableAgent({
    name: `transform_${mode}`,
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "work", id: "w", input: { value: "model" } })),
    tools: { work: durableTool({
      inputSchema: z.object({ value: z.string().transform(value => `${value}!`) }), policy,
      needsApproval: true, execute: ({ value }) => { values.push(value); return value; },
    }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const first = await agent.client(h.client).start("go");
    await first.waitForApprovalOrCompletion(); await first.approve("w", true);
    expect((await first.waitForResult()).text).toBe("model!");
    const second = await agent.client(h.client).start("go");
    await second.waitForApprovalOrCompletion(); await second.approve("w", true, { overrideArgs: { value: "override" } });
    expect((await second.waitForResult()).text).toBe("override!");
    if (mode !== "orchestrator") expect(values).toEqual(["model!", "override!"]);
    else expect(new Set(values)).toEqual(new Set(["model!", "override!"]));
  } finally { await h.close(); }
});

it.each([false, true])("preserves complete native pre-turn execute and async approval messages; pointer=%s", async pointer => {
  const executed: ModelMessage[][] = [], approved: ModelMessage[][] = [];
  const agent = new DurableAgent({
    name: `pre_messages_${pointer}`, historyStore: pointer ? new InMemoryHistoryStore() : undefined,
    model: scriptedModel(p => toolValues(p).length < 2 ? calls({ name: "work", id: `w-${toolValues(p).length}`, input: {} }) : text("done")),
    tools: { work: durableTool({
      inputSchema: z.object({}),
      needsApproval: async (_input, options) => { approved.push(options.messages); return false; },
      execute: (_input, options) => { executed.push(options.messages); return "ok"; },
    }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("native context");
    expect(executed).toEqual([result.messages.slice(0, 1), result.messages.slice(0, 3)]);
    expect(approved).toEqual(executed);
  } finally { await h.close(); }
});

it("drains an old contract after worker replacement with different limits, stores, MCP and tool kind", async () => {
  const h = createInMemoryHarness();
  const oldStore = new InMemoryHistoryStore(), newStore = new InMemoryHistoryStore();
  let newDiscovery = 0, oldEffects = 0, active = 0, peak = 0;
  const pool = new MCPClientPool(async () => ({ tools: async () => { newDiscovery++; return {}; }, close: async () => {} }));
  const v1: AgentConfig<ToolSet> = {
    name: "contract_drain", version: "v1", historyStore: oldStore, limits: new Limits({ stepsPerGeneration: 10 }), maxConcurrency: 2,
    model: scriptedModel(p => toolValues(p).length ? text("old completed") : calls(...[0, 1, 2].map(i => ({ name: "work", id: `w-${i}`, input: {} })))),
    tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: async () => {
      active++; peak = Math.max(peak, active); await delay(5); active--; return ++oldEffects;
    } }) },
  };
  const before = new DurableAgent(v1); before.register(h.worker);
  const handle = await before.client(h.client).start("go");
  for (let i = 0; i < 40 && !await handle.pendingApproval(); i++) await h.worker.stepNext();
  expect(await handle.pendingApproval()).toBeDefined();
  const after = new DurableAgent<ToolSet>({
    name: "contract_drain", version: "v2", historyStore: newStore,
    limits: new Limits({ stepsPerGeneration: 1 }), maxConcurrency: 1, approvalTimeoutMs: 1,
    model: scriptedModel(() => text("new")), mcp: { only_v2: pool },
    tools: { work: tool({ inputSchema: z.object({}) }) }, previousVersions: { v1 },
  });
  const replacement = new InMemoryWorker(h.hub); after.register(replacement); await replacement.start();
  try {
    const reconnected = after.client(h.client).reconnect(handle.instanceId);
    for (const i of [0, 1, 2]) {
      const deadline = Date.now() + 5000;
      while ((await reconnected.pendingApproval())?.toolCallId !== `w-${i}` && Date.now() < deadline) await delay(1);
      await reconnected.waitForApprovalOrCompletion(); await reconnected.approve(`w-${i}`, true);
    }
    const result = await reconnected.waitForResult();
    expect(result.text).toBe("old completed"); expect(result.generation).toBe(0);
    expect(oldEffects).toBe(3); expect(peak).toBe(2); expect(newDiscovery).toBe(0);
  } finally { await replacement.stop(); await h.close(); await pool.close(); }
});

it.each(["approval", "deferred"])("never lets an old buffered %s authorize a migrated generation", async kind => {
  let effects = 0;
  const config = (version: string) => ({
    name: "fresh_gate", version,
    model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "same", input: {} })),
    tools: { work: kind === "deferred" && version === "v1" ? tool({ inputSchema: z.object({}) })
      : tool({ inputSchema: z.object({}), needsApproval: version === "v1", execute: () => ++effects }) },
  });
  const agent = new DurableAgent({ ...config("v2"), previousVersions: { v1: config("v1") }, migrations: { "v1->v2": ({ state }) => state } });
  const h = createInMemoryHarness(); agent.register(h.worker);
  const handle = await agent.client(h.client).start("go", { version: "v1" });
  for (let i = 0; i < 40 && !await handle.pendingApproval(); i++) await h.worker.stepNext();
  const old = (await handle.pendingApproval())!;
  await handle.upgrade("v2");
  await h.client.raiseOrchestrationEvent(handle.instanceId, approvalEventName("same", old.approvalToken), { approved: true, approvalToken: old.approvalToken });
  for (let i = 0; i < 80; i++) {
    const pending = await handle.pendingApproval();
    if (pending && pending.approvalToken !== old.approvalToken) break;
    await h.worker.stepNext();
  }
  const fresh = (await handle.pendingApproval())!;
  expect(fresh.approvalToken).not.toBe(old.approvalToken); expect(effects).toBe(0);
  await h.worker.start();
  try {
    await expect(handle.approve("same", true, { approvalToken: old.approvalToken })).rejects.toThrow("changed");
    await handle.approve("same", true, { approvalToken: fresh.approvalToken });
    expect((await handle.waitForResult()).text).toBe("done"); expect(effects).toBe(1);
  } finally { await h.close(); }
});

it.each(["history-reject", "history-hang", "factory-hang"] as const)("bounds tool setup and owns timeout rejection: %s", async kind => {
  class SetupStore extends InMemoryHistoryStore {
    reads = 0;
    override get(key: string): ModelMessage[] {
      if (++this.reads > 1) throw new Error("History read failed");
      return super.get(key);
    }
  }
  const base = new InMemoryHistoryStore();
  const store: HistoryStore = kind === "history-reject" ? new SetupStore() : base;
  if (kind === "history-hang") {
    let reads = 0;
    const read = InMemoryHistoryStore.prototype.get.bind(base);
    store.get = key => ++reads > 1 ? new Promise<ModelMessage[]>(() => {}) : read(key);
  }
  const agent = new DurableAgent({
    name: kind.replaceAll("-", "_"), historyStore: store, failRunOnToolError: true,
    depsFactory: kind === "factory-hang" ? () => new Promise<undefined>(() => {}) : undefined,
    model: scriptedModel(() => calls({ name: "work", id: "w", input: {} })),
    tools: { work: durableTool({ inputSchema: z.object({}), policy: new ToolPolicy({ timeoutMs: 5 }), execute: () => "ok" }) },
  });
  const unhandled: unknown[] = [], listener = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", listener);
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    await expect(agent.client(h.client).run("go")).rejects.toThrow(kind === "history-reject" ? "History read failed" : "timed out");
    await delay(20); expect(unhandled).toEqual([]);
  } finally { process.off("unhandledRejection", listener); await h.close(); }
});

it("scopes sequential composable effects independently while retaining each retry key", async () => {
  const keys: string[] = [], counts = new Map<string, number>();
  const agent = new DurableAgent({
    name: "composable_keys",
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "work", id: "work-1", input: {} })),
    tools: { work: durableTool({
      inputSchema: z.object({}), policy: new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }) }),
      execute: (_input, { durable }) => {
        const key = durable.idempotencyKey; keys.push(key); counts.set(key, (counts.get(key) ?? 0) + 1);
        if (counts.get(key) === 1) throw new Error("first attempt");
        return `mutation-${counts.size}`;
      },
    }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker);
  h.worker.addNamedOrchestrator("two_calls", async function* (ctx) {
    return [yield* agent.runInOrchestration(ctx, "first"), yield* agent.runInOrchestration(ctx, "second")];
  });
  await h.worker.start();
  try {
    const id = await h.client.scheduleNewOrchestration("two_calls", {});
    const result = await h.client.waitForOrchestrationCompletion(id, true, 5); result!.raiseIfFailed();
    expect(keys[0]).toBe(keys[1]); expect(keys[2]).toBe(keys[3]); expect(new Set(keys).size).toBe(2);
    expect(JSON.parse(result!.serializedOutput!).map((r: { text: string }) => r.text)).toEqual(["mutation-1", "mutation-2"]);
  } finally { await h.close(); }
});

it("evaluates native/custom outer stop conditions on complete persisted steps across rollover", async () => {
  for (const stopWhen of [stepCountIs(3), ({ steps }: { steps: { toolResults: unknown[] }[] }) => steps.length === 3 && steps.at(-1)!.toolResults.length === 1]) {
    const stepNumbers: number[] = [], finalCounts: number[] = [];
    const agent = new DurableAgent({
      name: `stop_${finalCounts.length}`, historyStore: new InMemoryHistoryStore(), limits: new Limits({ stepsPerGeneration: 1 }), stopWhen,
      model: scriptedModel(p => calls({ name: "work", id: `w-${toolValues(p).length}`, input: {} })),
      onStepFinish: step => { stepNumbers.push(step.stepNumber); },
      onFinish: event => { finalCounts.push(event.steps.length); },
      tools: { work: tool({ inputSchema: z.object({}), execute: () => "ok" }) },
    });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    try {
      const result = await agent.client(h.client).run("go");
      expect(stepNumbers).toEqual([0, 1, 2]); expect(finalCounts).toEqual([3]); expect(result.toolCalls).toHaveLength(3);
    } finally { await h.close(); }
  }
});

it("shares one initial MCP discovery and preserves multimodal output under explicit retry policy", async () => {
  let discoveries = 0, attempts = 0;
  const pool = new MCPClientPool(async () => ({
    tools: async () => {
      discoveries++; await delay(2);
      return { image: tool({
        inputSchema: z.object({}),
        execute: () => { if (++attempts === 1) throw new Error("retry MCP"); return "image"; },
        toModelOutput: () => ({ type: "content", value: [{ type: "text", text: "diagram" }, { type: "image-data", data: "aGVsbG8=", mediaType: "image/png" }] }),
      }) };
    }, close: async () => {},
  }));
  await Promise.all(Array.from({ length: 10 }, () => pool.listTools())); expect(discoveries).toBe(1);
  const agent = new DurableAgent({
    name: "mcp_content", mcp: { a__b: pool },
    mcpToolPolicies: { a__b__image: new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }) }) },
    model: scriptedModel(p => p.some(m => m.role === "tool") ? text("seen") : calls({ name: "a__b__image", id: "image", input: {} })),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("go");
    expect(attempts).toBe(2);
    expect(JSON.stringify(result.messages)).toContain('"type":"image-data"');
  } finally { await h.close(); await pool.close(); }
});

it("rejects native/MCP name collisions before the model runs", async () => {
  const pool = new MCPClientPool(async () => ({ tools: async () => ({ quote: tool({ inputSchema: z.object({}), execute: () => "remote" }) }), close: async () => {} }));
  const model = scriptedModel(() => text("never"));
  const agent = new DurableAgent({ name: "mcp_collision", model, mcp: { a: pool }, tools: { a__quote: tool({ inputSchema: z.object({}), execute: () => "local" }) } });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try { await expect(agent.client(h.client).run("go")).rejects.toThrow("collision"); expect(model.doGenerateCalls).toHaveLength(0); }
  finally { await h.close(); await pool.close(); }
});

it("normalizes policy contradictions with an exported, typed error", () => {
  expect(() => new ToolPolicy({ execution: ToolExecution.LOCAL, timeoutMs: 1 })).toThrow(PolicyConflictError);
  expect(() => durableTool({ inputSchema: z.object({}), policy: new ToolPolicy(), durable: false, execute: () => "x" })).toThrow(PolicyConflictError);
});

it("reconnects an old version through its own stream subscriber rather than the newest transport", async () => {
  const old = new InMemoryStreamBroker(), latest = new InMemoryStreamBroker();
  const agent = new DurableAgent({
    name: "versioned_stream", version: "v2", model: scriptedModel(() => text("new")),
    streamPublisher: latest, streamSubscriber: latest,
    previousVersions: { v1: {
      name: "versioned_stream", version: "v1", model: scriptedModel(() => text("old transport")),
      streamPublisher: old, streamSubscriber: old,
    } },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("go", { version: "v1" });
    const response = await (await agent.client(h.client).reconnect(handle.instanceId).toUIMessageStreamResponse()).text();
    expect(response).toContain("old transport"); expect(latest.read(handle.instanceId, 0)).toEqual([]);
  } finally { await h.close(); }
});

it.each([false, true])("cleans already-created or late-created dependencies exactly once after timeout; late=%s", async late => {
  let cleanups = 0, executions = 0;
  const agent = new DurableAgent({
    name: `late_deps_${late}`, failRunOnToolError: true,
    depsFactory: async () => { if (late) await delay(30); return { [Symbol.asyncDispose]: async () => { cleanups++; } }; },
    model: scriptedModel(() => calls({ name: "work", id: "w", input: {} })),
    tools: { work: durableTool({
      inputSchema: z.object({}), policy: new ToolPolicy({ timeoutMs: 5 }),
      execute: () => { executions++; return new Promise<string>(() => {}); },
    }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    await expect(agent.client(h.client).run("go")).rejects.toThrow("timed out");
    await delay(50); expect(cleanups).toBe(1); expect(executions).toBe(late ? 0 : 1);
  } finally { await h.close(); }
});

it.each([false, true])("routes overlapping MCP namespaces exactly and rejects ambiguous discovered names; collide=%s", async collide => {
  const make = (remote: string, value: string) => new MCPClientPool(async () => ({
    tools: async () => ({ [remote]: tool({ inputSchema: z.object({}), execute: () => value }) }), close: async () => {},
  }));
  const a = make(collide ? "b__q" : "q", "one"), ab = make("q", "two");
  const agent = new DurableAgent({
    name: `mcp_routes_${collide}`, mcp: { a, a__b: ab },
    model: scriptedModel(p => toolValues(p).length ? text(toolValues(p).join(",")) : calls({ name: "a__q", id: "one", input: {} }, { name: "a__b__q", id: "two", input: {} })),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    if (collide) await expect(agent.client(h.client).run("go")).rejects.toThrow("collision");
    else expect((await agent.client(h.client).run("go")).text).toBe("one,two");
  } finally { await h.close(); await a.close(); await ab.close(); }
});

it("retries failed MCP discovery and passes a timeout AbortSignal into the MCP tool", async () => {
  let discoveries = 0, aborted = false;
  const pool = new MCPClientPool(async () => ({
    tools: async () => {
      if (++discoveries === 1) throw new Error("discovery failed");
      return { slow: tool({ inputSchema: z.object({}), execute: (_input, { abortSignal }) => new Promise<string>((_resolve, reject) => {
        abortSignal!.addEventListener("abort", () => { aborted = true; reject(abortSignal!.reason); }, { once: true });
      }) }) };
    }, close: async () => {},
  }));
  await expect(pool.listTools()).rejects.toThrow("discovery failed");
  expect(await pool.listTools()).toHaveLength(1); expect(discoveries).toBe(2);
  const agent = new DurableAgent({
    name: "mcp_abort", failRunOnToolError: true, mcp: { server: pool }, mcpToolPolicies: { server__slow: new ToolPolicy({ timeoutMs: 5 }) },
    model: scriptedModel(() => calls({ name: "server__slow", id: "slow", input: {} })),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try { await expect(agent.client(h.client).run("go")).rejects.toThrow("timed out"); expect(aborted).toBe(true); }
  finally { await h.close(); await pool.close(); }
});
