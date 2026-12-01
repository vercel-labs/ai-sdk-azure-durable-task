import { expect, it } from "vitest";
import { generateText, streamText, stepCountIs, tool, Output, ToolLoopAgent, type ToolSet, type ModelMessage } from "ai";
import { z } from "zod";
import {
  DurableAgent, InMemoryHistoryStore, InMemoryStreamBroker, Limits, PolicyConflictError,
  ToolPolicy, ToolExecution, LocalToolMode, RetryPolicy, durableTool, attachDurability, defineDurableAgent, durableGenerateText,
} from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text, InMemoryWorker, type ScriptReply } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";
import { decodeStep } from "../src/steps.js";
import { versionedChildren } from "./fixtures/versioned-children.js";
import { canonicalMigrations } from "./fixtures/canonical-migrations.js";
import { setTimeout as delay } from "node:timers/promises";

it.each([false, true])("retains DTS-owned model retries with ordinary call settings; streaming=%s", async streaming => {
  let attempts = 0;
  const model = scriptedModel(() => {
    if (++attempts === 1) throw new Error("Retry on DTS");
    return text("retried");
  });
  const agent = new DurableAgent({
    name: "model_retry_settings", model, temperature: 0, maxOutputTokens: 8,
    streamPublisher: streaming ? new InMemoryStreamBroker() : undefined,
    modelRetryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }),
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    expect((await agent.client(h.client).run("go")).text).toBe("retried");
    expect(attempts).toBe(2);
    expect(h.worker.executedActivities.filter(activity => activity.name.endsWith("__model_step"))).toHaveLength(2);
    for (const options of streaming ? model.doStreamCalls : model.doGenerateCalls) expect(options).toMatchObject({ temperature: 0, maxOutputTokens: 8 });
  } finally { await h.close(); }
});

it.each(["abortSignal", "timeout"])("explicitly rejects unsupported retained native %s", key => {
  const retained = { name: "unsupported_setting", model: scriptedModel(() => text("never")), [key]: 1 };
  expect(() => new DurableAgent(retained)).toThrow(PolicyConflictError);
});

it("can extend a canonical child registration and explicitly dispatch the retained version", async () => {
  const old = new DurableAgent({ name: "selected_child", version: "v1", model: scriptedModel(() => text("old child")) });
  const latest = new DurableAgent({
    name: "selected_child", version: "v2", model: scriptedModel(() => text("new child")), previousVersions: { v1: old.config },
  });
  const parent = new DurableAgent({
    name: "select_parent", tools: { child: latest.asTool({ version: "v1" }) },
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "child", id: "child", input: { prompt: "go" } })),
  });
  const h = createInMemoryHarness(); old.register(h.worker); parent.register(h.worker); await h.worker.start();
  try {
    expect((await parent.client(h.client).run("go")).output).toBe("old child");
    expect((await latest.client(h.client).run("go")).output).toBe("new child");
  } finally { await h.close(); }
});

it.each([false, true])("discovers canonical migrations without changing retained contracts; latestFirst=%s", async latestFirst => {
  const family = canonicalMigrations("canonical_upgrade"), h = createInMemoryHarness();
  for (const agent of latestFirst ? [family.latest, family.old] : [family.old, family.latest]) agent.register(h.worker);
  await h.worker.start();
  try {
    const client = family.latest.client(h.client);
    const drain = await client.start("drain", { version: "v1", threadId: "drain-thread" });
    const draining = await drain.waitForApprovalOrCompletion();
    if (!("approvalToken" in draining)) throw new Error("Missing retained approval");
    await drain.approve("same", true, { approvalToken: draining.approvalToken });
    expect((await drain.waitForResult()).text).toBe("v1:prepared:old:1");
    expect(family.oldStore.head("drain-thread")).toBeDefined();
    expect(family.newStore.head("drain-thread")).toBeUndefined();

    const handle = await client.start("upgrade", { version: "v1", threadId: "upgrade-thread" });
    const oldGate = await handle.waitForApprovalOrCompletion();
    if (!("approvalToken" in oldGate)) throw new Error("Missing old approval");
    await handle.upgrade("v2", { amount: 2 });
    let fresh = await handle.pendingApproval();
    const deadline = Date.now() + 5000;
    while ((!fresh || fresh.approvalToken === oldGate.approvalToken) && Date.now() < deadline) {
      await delay(1); fresh = await handle.pendingApproval();
    }
    expect(fresh).toMatchObject({ toolCallId: "same", argsPreview: '{"amount":2}' });
    expect(fresh!.approvalToken).not.toBe(oldGate.approvalToken);
    await expect(handle.approve("same", true, { approvalToken: oldGate.approvalToken })).rejects.toThrow("changed");
    expect(family.effects).toEqual(["v1.prepare", "v1.work:1", "v1.prepare"]);
    await handle.approve("same", true, { approvalToken: fresh!.approvalToken });
    const result = await handle.waitForResult();
    expect(result).toMatchObject({ version: "v2", generation: 1, text: "v2:prepared:new:2" });
    expect(family.effects).toEqual(["v1.prepare", "v1.work:1", "v1.prepare", "v2.work:2"]);
    expect(family.oldStore.head("upgrade-thread")).toBeUndefined();
    expect(family.newStore.head("upgrade-thread")).toBeDefined();
    expect(family.oldModel.doGenerateCalls).toHaveLength(5);
    for (const call of family.oldModel.doGenerateCalls) expect(call.temperature).toBe(0.1);
    expect(family.newModel.doGenerateCalls).toHaveLength(1);
    expect(family.newModel.doGenerateCalls[0]!.temperature).toBe(0.9);
  } finally { await h.close(); }
});

it.each([false, true])("rejects conflicting canonical migration functions before registration mutation; latestFirst=%s", async latestFirst => {
  const family = canonicalMigrations("canonical_conflict"), h = createInMemoryHarness();
  const otherMigration: typeof family.migrate = ({ state }) => state;
  const other = new DurableAgent({
    name: family.old.config.name, version: "v3", model: scriptedModel(() => text("v3")),
    previousVersions: { v1: family.old.config }, migrations: { "v1->v2": otherMigration },
  });
  const [first, second] = latestFirst ? [family.latest, other] : [other, family.latest];
  first.register(h.worker);
  expect(() => second.register(h.worker)).toThrow(PolicyConflictError);
  expect(() => second.register(h.worker)).toThrow("v1->v2");
  const compatible = new DurableAgent({
    name: family.old.config.name, version: "v4", model: scriptedModel(() => text("compatible")),
    previousVersions: { v1: family.old.config },
    migrations: { "v1->v2": latestFirst ? family.migrate : otherMigration },
  });
  compatible.register(h.worker); await h.worker.start();
  try { expect((await compatible.client(h.client).run("go")).text).toBe("compatible"); }
  finally { await h.close(); }
});

it("does not leak canonical migration capabilities to another worker", async () => {
  const family = canonicalMigrations("worker_scoped_migrations");
  const extended = createInMemoryHarness(), isolated = createInMemoryHarness();
  family.old.register(extended.worker); family.latest.register(extended.worker);
  family.old.register(isolated.worker); await isolated.worker.start();
  try {
    const handle = await family.old.client(isolated.client).start("isolated");
    await handle.waitForApprovalOrCompletion();
    await handle.upgrade("v2", { amount: 2 });
    await expect(handle.waitForResult()).rejects.toThrow("No migration: v1->v2");
    expect(family.effects).toEqual(["v1.prepare"]);
  } finally { await isolated.close(); await extended.close(); }
});

it("preflights conflicting migration declarations within one retained graph", async () => {
  const family = canonicalMigrations("retained_migration_conflict"), h = createInMemoryHarness();
  const old = { ...family.old.config, migrations: { "v1->v2": family.migrate } };
  const conflicting = new DurableAgent({
    ...family.latest.config, previousVersions: { v1: old }, migrations: { "v1->v2": ({ state }) => state },
  });
  expect(() => conflicting.register(h.worker)).toThrow(PolicyConflictError);
  const valid = new DurableAgent({ ...family.latest.config, previousVersions: { v1: old } });
  valid.register(h.worker); await h.worker.start();
  try { expect((await valid.client(h.client).run("go")).version).toBe("v2"); }
  finally { await h.close(); }
});

const stoppedCases = [false, true].flatMap(streaming => ["unknown", "invalid", "provider"].flatMap(kind =>
  ["count", "custom"].flatMap(condition => ["native text", ""].map(answer => ({ streaming, kind, condition, answer })))));
const resolvedReply = (kind: string, answer: string): ScriptReply => ({
  finishReason: "tool-calls",
  content: [
    { type: "text", text: answer },
    { type: "tool-call", toolName: kind === "unknown" ? "unknown" : "work", toolCallId: "w", input: kind === "invalid" ? '{"n":"invalid"}' : '{"n":1}', providerExecuted: kind === "provider" || undefined },
    ...(kind === "provider" ? [{ type: "tool-result" as const, toolName: "work", toolCallId: "w", result: "provider result" }] : []),
  ],
});
it.each(stoppedCases)("finalizes SDK-resolved $kind work at outer $condition stop; streaming=$streaming text='$answer'", async ({ streaming, kind, condition, answer }) => {
  const model = scriptedModel(() => resolvedReply(kind, answer));
  const agent = new DurableAgent({
    name: "resolved_stop", model, streamPublisher: streaming ? new InMemoryStreamBroker() : undefined,
    stopWhen: condition === "count" ? stepCountIs(1) : ({ steps }) => steps[0]!.toolResults.length + steps[0]!.content.filter(part => part.type === "tool-error").length > 0,
    tools: { work: tool({ inputSchema: z.object({ n: z.number() }) }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker);
  h.worker.addNamedOrchestrator("owner", async function* (ctx) { return yield* agent.runInOrchestration(ctx, "go"); });
  await h.worker.start();
  try {
    const result = await agent.client(h.client).run("go");
    expect(result.text).toBe(answer); expect(result.output).toBe(answer);
    expect(result.messages.flatMap(message => typeof message.content === "string" ? [] : message.content.filter(part => part.type === "tool-result"))).toHaveLength(1);
    const id = await h.client.scheduleNewOrchestration("owner", {});
    const composed = await h.client.waitForOrchestrationCompletion(id, true, 5); composed!.raiseIfFailed();
    expect(JSON.parse(composed!.serializedOutput!)).toMatchObject({ output: answer, text: answer, steps: 1 });
    expect(streaming ? model.doStreamCalls : model.doGenerateCalls).toHaveLength(2);
  } finally { await h.close(); }
});

it.each([false, true])("validates structured output at resolved outer stops, including corrections; streaming=%s", async streaming => {
  for (const valid of [true, false]) {
    let finished = 0;
    const model = scriptedModel(() => resolvedReply("provider", valid ? '{"answer":42}' : '{"answer":"bad"}'));
    const agent = new DurableAgent({
      name: `structured_stop_${valid}`, model, streamPublisher: streaming ? new InMemoryStreamBroker() : undefined,
      output: Output.object({ schema: z.object({ answer: z.number() }) }), structuredOutputRetries: 1,
      stopWhen: stepCountIs(1), onFinish: () => { finished++; },
      tools: { work: tool({ inputSchema: z.object({ n: z.number() }) }) },
    });
    const h = createInMemoryHarness(); agent.register(h.worker);
    h.worker.addNamedOrchestrator("structured_owner", async function* (ctx) { return yield* agent.runInOrchestration(ctx, "go"); });
    await h.worker.start();
    try {
      if (valid) expect((await agent.client(h.client).run("go")).output).toEqual({ answer: 42 });
      else await expect(agent.client(h.client).run("go")).rejects.toThrow("Structured output validation failed");
      const id = await h.client.scheduleNewOrchestration("structured_owner", {});
      const composed = await h.client.waitForOrchestrationCompletion(id, true, 5);
      if (valid) { composed!.raiseIfFailed(); expect(JSON.parse(composed!.serializedOutput!).output).toEqual({ answer: 42 }); }
      else expect(() => composed!.raiseIfFailed()).toThrow("Structured output validation failed");
      expect(finished).toBe(valid ? 2 : 0);
      expect(streaming ? model.doStreamCalls : model.doGenerateCalls).toHaveLength(valid ? 2 : 4);
    } finally { await h.close(); }
  }
});

const contextCases = [false, true].flatMap(streaming => [false, true].flatMap(pointer =>
  ["durable", "activity", "orchestrator"].map(mode => ({ streaming, pointer, mode }))));
it.each(contextCases)("retains effective context through $mode tools and rollover; streaming=$streaming pointer=$pointer", async ({ streaming, pointer, mode }) => {
  const prepared: unknown[] = [], approvals: unknown[] = [], executed: unknown[] = [], finished: unknown[] = [], stopped: unknown[] = [], final: unknown[] = [];
  const policy = mode === "durable" ? new ToolPolicy() : new ToolPolicy({
    execution: ToolExecution.LOCAL, localMode: mode === "activity" ? LocalToolMode.ACTIVITY_INLINE : LocalToolMode.ORCHESTRATOR_INLINE,
  });
  const agent = new DurableAgent({
    name: "prepared_context", experimental_context: { count: 0 },
    historyStore: pointer ? new InMemoryHistoryStore() : undefined, limits: new Limits({ stepsPerGeneration: 1 }),
    streamPublisher: streaming ? new InMemoryStreamBroker() : undefined,
    model: scriptedModel(p => toolValues(p).length < 2 ? calls({ name: "work", id: `w-${toolValues(p).length}`, input: {} }) : text("done")),
    prepareStep: ({ experimental_context, steps, stepNumber }) => {
      prepared.push({ context: experimental_context, previous: steps.map(step => step.experimental_context), stepNumber });
      return { experimental_context: { count: stepNumber + 1 } };
    },
    onStepFinish: step => { finished.push(step.experimental_context); },
    stopWhen: ({ steps }) => { stopped.push(steps.map(step => step.experimental_context)); return false; },
    onFinish: event => { final.push({ context: event.experimental_context, steps: event.steps.map(step => step.experimental_context) }); },
    tools: { work: durableTool({
      inputSchema: z.object({}), policy,
      needsApproval: async (_input, options) => { approvals.push(options.experimental_context); return false; },
      execute: (_input, options) => { executed.push(options.experimental_context); return "ok"; },
    }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const result = await agent.client(h.client).run("go");
    expect(result.generation).toBe(2);
    expect(prepared).toEqual([
      { context: { count: 0 }, previous: [], stepNumber: 0 },
      { context: { count: 1 }, previous: [{ count: 1 }], stepNumber: 1 },
      { context: { count: 2 }, previous: [{ count: 1 }, { count: 2 }], stepNumber: 2 },
    ]);
    expect(approvals).toEqual([{ count: 1 }, { count: 2 }]);
    expect(new Set(executed.map(value => JSON.stringify(value)))).toEqual(new Set(['{"count":1}', '{"count":2}']));
    expect(finished).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
    expect(stopped).toEqual([[{ count: 1 }], [{ count: 1 }, { count: 2 }], [{ count: 1 }, { count: 2 }, { count: 3 }]]);
    expect(final).toEqual([{ context: { count: 3 }, steps: [{ count: 1 }, { count: 2 }, { count: 3 }] }]);
    const wire = JSON.parse((await h.client.getOrchestrationState(result.instanceId, true))!.serializedOutput!) as { history: { __history_ref__: string }; stepHistory?: string[] };
    const encoded = pointer ? await agent.config.historyStore!.getSteps(wire.history.__history_ref__) : wire.stepHistory!;
    expect(encoded.map(step => decodeStep(step).experimental_context)).toEqual([{ count: 1 }, { count: 2 }, { count: 3 }]);
  } finally { await h.close(); }
});

it.each([() => {}, BigInt(1), new Date(), { lost: undefined }, Number.NaN])("rejects lossy prepared context before invoking the model: %s", async context => {
  const model = scriptedModel(() => text("never"));
  const agent = new DurableAgent({ name: "invalid_context", model, prepareStep: () => ({ experimental_context: context }) });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try { await expect(agent.client(h.client).run("go")).rejects.toThrow("experimental_context"); expect(model.doGenerateCalls).toHaveLength(0); }
  finally { await h.close(); }
});

it.each([false, true])("matches complete native tool messages for default/custom outputs; streaming=%s", async streaming => {
  const variants: { value: unknown; custom?: NonNullable<ReturnType<typeof tool>["toModelOutput"]> }[] = [
    { value: undefined }, { value: null }, { value: "text" }, { value: { answer: 42 } }, { value: [1, "two"] },
    { value: undefined, custom: () => ({ type: "text", value: "" }) },
    { value: "value", custom: () => ({ type: "content", value: [{ type: "text", text: "custom" }] }) },
    { value: "value", custom: () => ({ type: "execution-denied", reason: "custom denial" }) },
    { value: "value", custom: () => ({ type: "json", value: { mapped: true } }) },
  ];
  for (const pointer of [false, true]) for (const [i, variant] of variants.entries()) {
    const tools = { work: tool({ inputSchema: z.object({}), execute: () => variant.value, toModelOutput: variant.custom }) };
    const makeModel = () => scriptedModel(p => p.some(message => message.role === "tool") ? text("done") : calls({ name: "work", id: "w", input: {} }));
    const nativeOptions = { model: makeModel(), tools, prompt: "go", stopWhen: stepCountIs(2), maxRetries: 0 };
    let nativeMessages: ModelMessage[];
    if (streaming) { const native = streamText(nativeOptions); await native.consumeStream(); nativeMessages = (await native.steps)[0]!.response.messages; }
    else nativeMessages = (await generateText(nativeOptions)).steps[0]!.response.messages;
    const agent = new DurableAgent({
      name: `native_output_${i}`, model: makeModel(), tools,
      streamPublisher: streaming ? new InMemoryStreamBroker() : undefined, historyStore: pointer ? new InMemoryHistoryStore() : undefined,
    });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    try {
      const result = await agent.client(h.client).run("go");
      expect(JSON.parse(JSON.stringify(result.messages.filter(message => message.role === "tool"))))
        .toEqual(JSON.parse(JSON.stringify(nativeMessages.filter(message => message.role === "tool"))));
    } finally { await h.close(); }
  }
});

it.each([false, true])("forwards native call settings through direct, retained, old-version and functional surfaces; streaming=%s", async streaming => {
  const settings = { temperature: 0, maxOutputTokens: 23, topP: 0.8, topK: 4, presencePenalty: 0.2, frequencyPenalty: 0.3, stopSequences: ["END"], seed: 9, headers: { "x-durable-test": "kept" } };
  const model = scriptedModel(() => text("done"));
  const retained = { ...settings, model, streamPublisher: streaming ? new InMemoryStreamBroker() : undefined };
  const native = new ToolLoopAgent(retained);
  const old = { name: "old_settings", version: "v1", ...retained };
  const agents = [
    new DurableAgent({ name: "direct_settings", ...retained }),
    attachDurability(native, { name: "attached_settings", ...retained }),
    defineDurableAgent({ name: "defined_settings", ...retained }),
    new DurableAgent({ name: "old_settings", version: "v2", model: scriptedModel(() => text("new")), previousVersions: { v1: old } }),
  ];
  const functional = new DurableAgent({ name: "functional_settings", model, streamPublisher: retained.streamPublisher });
  const prepared = new DurableAgent({
    name: "prepared_settings", ...retained,
    prepareStep: () => ({ temperature: 0.1, maxOutputTokens: 7, topP: 0.7, topK: 2, presencePenalty: 0.4, frequencyPenalty: 0.5, stopSequences: ["STEP"], seed: 3, headers: { "x-step": "prepared" } }),
  });

  const h = createInMemoryHarness(); for (const agent of [...agents, functional, prepared]) agent.register(h.worker);
  h.worker.addNamedOrchestrator("settings_owner", async function* (ctx) { return yield* durableGenerateText(ctx, { agent: functional, prompt: "go", ...settings }); });
  h.worker.addNamedOrchestrator("nested_settings_owner", async function* (ctx) { return yield* durableGenerateText(ctx, { agent: functional, prompt: "go", callSettings: { ...settings, temperature: 0.6 } }); });
  await h.worker.start();
  try {
    for (const agent of agents) await agent.client(h.client).run("go", { version: agent === agents[3] ? "v1" : undefined });
    const id = await h.client.scheduleNewOrchestration("settings_owner", {});
    (await h.client.waitForOrchestrationCompletion(id, true, 5))!.raiseIfFailed();
    const calls = streaming ? model.doStreamCalls : model.doGenerateCalls;
    expect(calls).toHaveLength(5);
    for (const call of calls) expect(call).toMatchObject(settings);
    const nested = await h.client.scheduleNewOrchestration("nested_settings_owner", {});
    (await h.client.waitForOrchestrationCompletion(nested, true, 5))!.raiseIfFailed();
    expect(calls.at(-1)).toMatchObject({ ...settings, temperature: 0.6 });
    await prepared.client(h.client).run("go");
    expect(calls.at(-1)).toMatchObject({ temperature: 0.1, maxOutputTokens: 7, topP: 0.7, topK: 2, presencePenalty: 0.4, frequencyPenalty: 0.5, stopSequences: ["STEP"], seed: 3, headers: { "x-step": "prepared" } });
  } finally { await h.close(); }
});

it("drains an already-scheduled same-name v1 child and runs v2 child contracts on one replacement worker", async () => {
  const family = versionedChildren(), h = createInMemoryHarness();
  family.parentV1.register(h.worker); await h.worker.start();
  const old = await family.parentV1.client(h.client).start("old");
  const deadline = Date.now() + 5000;
  while (!family.scheduledChildIds[0] && Date.now() < deadline) await delay(1);
  const childId = family.scheduledChildIds[0]!;
  const child = family.childV1.client(h.client).reconnect(childId); await child.waitForApprovalOrCompletion();
  await h.worker.stop();
  const replacement = new InMemoryWorker(h.hub); family.parentV2.register(replacement); await replacement.start();
  try {
    await child.approve("legacy", true);
    expect((await family.parentV2.client(h.client).reconnect(old.instanceId).waitForResult()).text).toBe("v1:prepared:old");
    expect((await family.parentV2.client(h.client).run("new")).text).toBe("v2:new");
    expect(family.effects).toEqual(["v1.prepare", "v1.legacy", "v2.modern"]);
    const sub = h.hub.getHistoryEvents(old.instanceId).find(event => event.getSuborchestrationinstancecreated());
    expect(sub?.getSuborchestrationinstancecreated()?.getName()).toBe("agent__researcher");
  } finally { await replacement.stop(); await h.close(); }
});

it("preflights child conflicts without poisoning worker registration or suppressing retries", async () => {
  const h = createInMemoryHarness();
  const childA = new DurableAgent({ name: "researcher", model: scriptedModel(() => text("a")) });
  const childB = new DurableAgent({ name: "researcher", model: scriptedModel(() => text("b")) });
  const parent = new DurableAgent({ name: "parent", model: scriptedModel(() => text("unused")), tools: { a: childA.asTool(), b: childB.asTool() } });
  expect(() => parent.register(h.worker)).toThrow(PolicyConflictError);
  expect(() => parent.register(h.worker)).toThrow(PolicyConflictError);
  const valid = new DurableAgent({ name: "parent", model: scriptedModel(() => text("registered after failure")), tools: { a: childA.asTool() } });
  valid.register(h.worker); await h.worker.start();
  try { expect((await valid.client(h.client).run("go")).output).toBe("registered after failure"); }
  finally { await h.close(); }
});

it.each([false, true])("binds required child dependency input through parent execution and replacement; mapped=%s", async mapped => {
  const tenants: string[] = [];
  const child = defineDurableAgent({
    name: "dependent_child",
    depsFactory: (input: { tenantId: string }) => ({ tenant: input.tenantId }),
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "read", id: "read", input: {} })),
    tools: bind => ({ read: bind({ inputSchema: z.object({}), execute: (_input, { deps }) => { tenants.push(deps.tenant); return deps.tenant; } }) }),
  });
  const parent = new DurableAgent({
    name: "dependent_parent",
    experimental_context: { tenant: "bound-tenant" },
    model: scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "child", id: "child", input: { prompt: "read" } })),
    tools: { child: child.asTool({
      depsInput: mapped ? (_input, context) => ({ tenantId: (context.experimental_context as { tenant: string }).tenant }) : { tenantId: "bound-tenant" },
    }) },
  });
  const h = createInMemoryHarness(); parent.register(h.worker);
  const handle = await parent.client(h.client).start("go");
  for (let i = 0; i < 12 && !h.hub.getHistoryEvents(handle.instanceId).some(event => event.getSuborchestrationinstancecreated()); i++) await h.worker.stepNext();
  expect(h.hub.getHistoryEvents(handle.instanceId).some(event => event.getSuborchestrationinstancecreated())).toBe(true);
  const replacement = new InMemoryWorker(h.hub); parent.register(replacement); await replacement.start();
  try {
    expect((await handle.waitForResult()).text).toBe("bound-tenant"); expect(tenants).toEqual(["bound-tenant"]);
  } finally { await replacement.stop(); await h.close(); }
});
