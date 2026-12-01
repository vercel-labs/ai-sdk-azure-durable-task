import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tool, ToolLoopAgent, type ToolSet } from "ai";
import { z } from "zod";
import { DurableAgent, DurableTaskAgent, attachDurability, durableTool, ToolPolicy, ToolExecution, Limits, SqliteHistoryStore, InMemoryHistoryStore, InMemoryStreamBroker, InMemoryDecisionStore, type AgentConfig, type WorkerRegistration } from "../src/index.js";
import { scriptedModel, calls, text } from "../src/testing/index.js";
import { toolValues, userText } from "../examples/common.js";
import { liveRuntime as runtime, testDirectory, liveTestConfiguration } from "./live-dts.js";
import { versionedChildren } from "./fixtures/versioned-children.js";
import { canonicalMigrations } from "./fixtures/canonical-migrations.js";
import { setTimeout as delay } from "node:timers/promises";

const { requested, options } = liveTestConfiguration();
const name = (prefix: string): string => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

describe.skipIf(!requested).sequential("live Azure-managed gRPC builders (emulator or hosted DTS)", () => {
  it.each([false, true])("executes a single-turn durable tool; attached native agent=%s", async attached => {
    const effects: { instanceId: string; idempotencyKey: string }[] = [];
    const model = scriptedModel(prompt => toolValues(prompt).length ? text(`answer ${toolValues(prompt)[0]}`)
      : calls({ name: "add", id: "sum", input: { a: 20, b: 22 } }));
    const tools = { add: durableTool({
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      policy: new ToolPolicy({ execution: ToolExecution.DURABLE }),
      execute: ({ a, b }, { durable }) => { effects.push(durable); return a + b; },
    }) };
    const agent = attached ? attachDurability(new ToolLoopAgent({ model, tools }), { name: name("live_attached"), model })
      : new DurableTaskAgent({ name: name("live_durable"), model, tools });
    const env = await runtime([agent], options);
    try {
      const handle = await agent.client(env.client).start("add");
      expect((await handle.waitForResult(120)).text).toBe("answer 42");
      expect(effects).toHaveLength(1);
      expect(effects[0]!.instanceId).toBe(handle.instanceId);
      expect(effects[0]!.idempotencyKey).toBeTruthy();
      expect(model.doGenerateCalls).toHaveLength(2);
    } finally { await env.close(); }
  }, 180_000);

  it("composes child.asTool and a custom outer orchestration", async () => {
    const child = new DurableTaskAgent({ name: name("live_child"), model: scriptedModel(() => text("child answer")) });
    const parent = new DurableTaskAgent({ name: name("live_parent"),
      model: scriptedModel(prompt => toolValues(prompt).length ? text(`parent: ${toolValues(prompt)[0]}`)
        : calls({ name: "delegate", id: "delegate", input: { prompt: "research" } })),
      tools: { delegate: child.asTool() },
    });
    const outer = name("live_outer");
    const registration = { register<W extends WorkerRegistration>(worker: W): W {
      parent.register(worker);
      worker.addNamedOrchestrator(outer, async function* (ctx) {
        const result = yield* parent.runInOrchestration(ctx, "delegate");
        return { text: result.text, instanceId: ctx.instanceId };
      });
      return worker;
    } };
    const env = await runtime([registration], options);
    try {
      expect((await parent.client(env.client).run("delegate", { timeoutSeconds: 120 })).text).toBe("parent: child answer");
      const id = await env.client.scheduleNewOrchestration(outer, {});
      const state = await env.client.waitForOrchestrationCompletion(id, true, 120);
      expect(state).toBeDefined(); state!.raiseIfFailed();
      expect(JSON.parse(state!.serializedOutput!)).toEqual({ text: "parent: child answer", instanceId: id });
    } finally { await env.close(); }
  }, 180_000);

  it("executes live activities and deduplicates concurrent starts", async () => {
    const model = scriptedModel(() => text("live gRPC"));
    const agent = new DurableAgent({ name: name("live_start"), model });
    const env = await runtime([agent], options);
    try {
      const client = agent.client(env.client), id = randomUUID();
      const handles = await Promise.all(Array.from({ length: 6 }, () => client.start("go", { instanceId: id, reuseExisting: true })));
      expect(new Set(handles.map(handle => handle.instanceId)).size).toBe(1);
      expect((await handles[0]!.waitForResult()).text).toBe("live gRPC");
      expect(model.doGenerateCalls).toHaveLength(1);
    } finally { await env.close(); }
  }, 90_000);

  it("runs correlated HITL approval and timer timeout without a protected effect", async () => {
    let effects = 0;
    const config = (timeout: boolean) => new DurableAgent({
      name: name(timeout ? "live_timeout" : "live_approval"), approvalTimeoutMs: timeout ? 100 : 30_000,
      model: scriptedModel(prompt => toolValues(prompt).length ? text(String(toolValues(prompt)[0])) : calls({ name: "work", id: "protected", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { effects++; return "approved"; } }) },
    });
    const approved = config(false), timedOut = config(true), env = await runtime([approved, timedOut], options);
    try {
      const handle = await approved.client(env.client).start("go");
      const pending = await handle.waitForApprovalOrCompletion();
      expect(pending).toMatchObject({ kind: "approval" });
      if (!("approvalToken" in pending)) throw new Error("Approval completed before a decision");
      await handle.approveToolCall("protected", true, { approvalToken: pending.approvalToken });
      expect((await handle.waitForResult()).text).toBe("approved");
      expect((await timedOut.client(env.client).run("go")).text).toContain("Approval timed out");
      expect(effects).toBe(1);
    } finally { await env.close(); }
  }, 90_000);

  it("hydrates SQLite history and retains every queued session turn across generation rollovers", async () => {
    const directory = testDirectory("vercel-live-sqlite");
    const store = new SqliteHistoryStore(join(directory, "history.db"));
    const agent = new DurableAgent({
      name: name("live_session"), historyStore: store, limits: new Limits({ stepsPerGeneration: 2, maxTurnsPerGeneration: 100 }),
      model: scriptedModel(prompt => text(`turn ${userText(prompt).length}`)),
    });
    const env = await runtime([agent], options);
    try {
      const client = agent.client(env.client), instanceId = randomUUID(), threadId = randomUUID();
      const first = await client.runSession("1", { instanceId, threadId });
      const later = await Promise.all([2, 3, 4, 5].map(turn => client.runSession(String(turn), { instanceId, threadId })));
      await Promise.all([first, ...later].map(handle => handle.waitForTurn()));
      await first.finish();
      const result = await first.waitForResult();
      expect(result.text).toBe("turn 5"); expect(result.messages).toHaveLength(10); expect(result.generation).toBe(2);
      expect(result.messages.filter(message => message.role === "user").map(message => message.content).sort()).toEqual(["1", "2", "3", "4", "5"]);
      expect(await store.head(threadId)).toBeDefined();
    } finally { await env.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  }, 90_000);

  it("drains v1 and replaces a parked version with a fresh v2 approval gate on a new worker", async () => {
    let effects = 0;
    const agentName = name("live_versions");
    const v1: AgentConfig<ToolSet> = {
      name: agentName, version: "v1", model: scriptedModel(prompt => toolValues(prompt).length ? text("v1 done") : calls({ name: "work", id: "same", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { effects++; return "ok"; } }) },
    };
    const original = new DurableAgent<ToolSet>(v1);
    const before = await runtime([original], options);
    const drain = await original.client(before.client).start("drain");
    const migrate = await original.client(before.client).start("upgrade");
    const oldPending = await migrate.waitForApprovalOrCompletion(); await drain.waitForApprovalOrCompletion();
    if (!("approvalToken" in oldPending)) throw new Error("Missing old approval");
    await before.close();
    const replacement = new DurableAgent<ToolSet>({
      ...v1, version: "v2", model: scriptedModel(prompt => toolValues(prompt).length ? text("v2 done") : calls({ name: "work", id: "same", input: {} })),
      previousVersions: { v1 }, migrations: { "v1->v2": ({ state }) => state },
    });
    const after = await runtime([replacement], options);
    try {
      const drainHandle = replacement.client(after.client).reconnect(drain.instanceId);
      await drainHandle.approve("same", true);
      expect((await drainHandle.waitForResult()).text).toBe("v1 done");
      const handle = replacement.client(after.client).reconnect(migrate.instanceId);
      await handle.upgrade("v2");
      const deadline = Date.now() + 30_000;
      let pending = await handle.pendingApproval();
      while ((!pending || pending.approvalToken === oldPending.approvalToken) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20)); pending = await handle.pendingApproval();
      }
      expect(pending?.approvalToken).toBeDefined(); expect(pending?.approvalToken).not.toBe(oldPending.approvalToken);
      await expect(handle.approve("same", true, { approvalToken: oldPending.approvalToken })).rejects.toThrow("changed");
      await handle.approve("same", true, { approvalToken: pending!.approvalToken });
      const result = await handle.waitForResult();
      expect(result.version).toBe("v2"); expect(result.generation).toBe(1); expect(effects).toBe(2);
    } finally { await after.close(); }
  }, 120_000);

  it.each([false, true])("upgrades a retained engine after compatible canonical extension; latestFirst=%s", async latestFirst => {
    const family = canonicalMigrations(name("live_canonical"));
    const env = await runtime(latestFirst ? [family.latest, family.old] : [family.old, family.latest], options);
    try {
      const handle = await family.latest.client(env.client).start("upgrade", { version: "v1", threadId: "upgrade-thread" });
      const oldGate = await handle.waitForApprovalOrCompletion();
      if (!("approvalToken" in oldGate)) throw new Error("Missing v1 approval gate");
      expect(family.effects).toEqual(["v1.prepare"]);
      await handle.upgrade("v2", { amount: 2 });
      let fresh = await handle.pendingApproval();
      const deadline = Date.now() + 30_000;
      while ((!fresh || fresh.approvalToken === oldGate.approvalToken) && Date.now() < deadline) {
        await delay(20); fresh = await handle.pendingApproval();
      }
      expect(fresh).toMatchObject({ toolCallId: "same", argsPreview: '{"amount":2}' });
      expect(fresh!.approvalToken).not.toBe(oldGate.approvalToken);
      await expect(handle.approve("same", true, { approvalToken: oldGate.approvalToken })).rejects.toThrow("changed");
      expect(family.effects).toEqual(["v1.prepare"]);
      await handle.approve("same", true, { approvalToken: fresh!.approvalToken });
      expect(await handle.waitForResult()).toMatchObject({ version: "v2", generation: 1, text: "v2:prepared:new:2" });
      expect(family.effects).toEqual(["v1.prepare", "v2.work:2"]);
      expect(family.oldStore.head("upgrade-thread")).toBeUndefined();
      expect(family.newStore.head("upgrade-thread")).toBeDefined();
      for (const call of family.oldModel.doGenerateCalls) expect(call.temperature).toBe(0.1);
      expect(family.newModel.doGenerateCalls).toHaveLength(1);
      expect(family.newModel.doGenerateCalls[0]!.temperature).toBe(0.9);
    } finally { await env.close(); }
  }, 120_000);

  it("retains same-name child versions and already-scheduled v1 work on a replacement worker", async () => {
    const family = versionedChildren(`_${randomUUID().replaceAll("-", "").slice(0, 12)}`);
    const before = await runtime([family.parentV1], options);
    let instanceId: string, childId: string;
    try {
      instanceId = (await family.parentV1.client(before.client).start("old")).instanceId;
      const deadline = Date.now() + 30_000;
      while (!family.scheduledChildIds[0] && Date.now() < deadline) await delay(20);
      childId = family.scheduledChildIds[0]!;
      expect(childId).toBeDefined();
      await family.childV1.client(before.client).reconnect(childId).waitForApprovalOrCompletion();
    } finally { await before.close(); }
    const after = await runtime([family.parentV2], options);
    try {
      await family.childV1.client(after.client).reconnect(childId).approve("legacy", true);
      expect((await family.parentV2.client(after.client).reconnect(instanceId).waitForResult()).text).toBe("v1:prepared:old");
      expect((await family.parentV2.client(after.client).run("new")).text).toBe("v2:new");
      expect(family.effects).toEqual(["v1.prepare", "v1.legacy", "v2.modern"]);
    } finally { await after.close(); }
  }, 120_000);

  it("claim-checks a 5 MB tool result over real gRPC and automatically rolls generations by byte budget", async () => {
    const large = "x".repeat(5 * 1024 * 1024);
    const seen: unknown[] = [];
    const agent = new DurableAgent({ name: name("live_claim_check"), historyStore: new InMemoryHistoryStore(),
      limits: new Limits({ maxGenerationBytes: 2_000 }),
      model: scriptedModel(prompt => {
        const values = toolValues(prompt);
        if (values.length) { seen.push(values[0]); return text("large result hydrated"); }
        return calls({ name: "large", id: "large", input: { padding: "x".repeat(1500) } });
      }),
      tools: { large: tool({ inputSchema: z.object({ padding: z.string() }), execute: () => large }) } });
    const offloaded: unknown[] = [];
    const env = await runtime([agent], options, (activity, _id, output) => {
      if (activity.endsWith("__tool__large")) offloaded.push(output);
    });
    try {
      const result = await agent.client(env.client).run("go");
      expect(offloaded).toEqual([{ value: { __tool_output_ref__: expect.any(String) } }]);
      expect(Buffer.byteLength(JSON.stringify(offloaded[0]))).toBeLessThan(256);
      expect(result.generation).toBeGreaterThan(0); expect(seen).toEqual([large]);
      expect(result.messages.find(m => m.role === "tool")?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ output: { type: "text", value: large } }),
      ]));
    } finally { await env.close(); }
  }, 90_000);

  it("projects out-of-order live approvals while another gate remains parked", async () => {
    const broker = new InMemoryStreamBroker();
    const effects: string[] = [];
    const agent = new DurableAgent({ name: name("live_batch_gates"), streamPublisher: broker, streamSubscriber: broker,
      decisionStore: new InMemoryDecisionStore(),
      model: scriptedModel(prompt => toolValues(prompt).length ? text("done")
        : calls({ name: "work", id: "first", input: {} }, { name: "work", id: "second", input: {} })),
      tools: { work: durableTool({ inputSchema: z.object({}), toolApproval: true,
        execute: (_input, { toolCallId }) => { effects.push(toolCallId); return "ok"; } }) } });
    const env = await runtime([agent], options);
    try {
      const handle = await agent.client(env.client).start("go"); await handle.waitForApprovalOrCompletion();
      const second = (await handle.customStatus())!.pendingApprovals.find(p => p.toolCallId === "second")!;
      await handle.approve("second", true, { approvalToken: second.approvalToken! });
      await expect.poll(async () => (await handle.customStatus())?.pendingApprovals.map(p => p.toolCallId), { timeout: 30_000 }).toEqual(["first"]);
      await expect.poll(async () => (await broker.read(handle.instanceId, 0)).some(event => event.chunk.type === "data-durable-approval-resolved"
        && (event.chunk.data as { toolCallId: string }).toolCallId === "second"), { timeout: 30_000 }).toBe(true);
      const first = (await handle.customStatus())!.pendingApprovals[0]!;
      await handle.approve("first", true, { approvalToken: first.approvalToken! });
      expect((await handle.waitForResult()).text).toBe("done");
      expect(effects.sort()).toEqual(["first", "second"]);
    } finally { await env.close(); }
  }, 90_000);
});
