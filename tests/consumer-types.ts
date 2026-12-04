import { Output, tool, ToolLoopAgent, type InferToolOutput } from "ai";
import { z } from "zod";
import { DurableAgent, defineDurableAgent, attachDurability, extractToolLoopAgentSettings, durableTool, type DTSClient } from "../src/index.js";
import { scriptedModel, text, type MockLanguageModelV4 } from "../src/testing/index.js";
import type { ChatTransport, UIMessage } from "ai";
import { DurableChatTransport, type ChatTransportSendOptions } from "../src/durable-chat-transport.js";
type AssertTrue<Value extends true> = Value;
type V4ModelCompatibility = AssertTrue<typeof import("ai/test") extends { MockLanguageModelV4: unknown }
  ? MockLanguageModelV4 extends import("ai").LanguageModel ? true : false : true>;

function assertType<T>(_value: T): void {}
export async function consumer(client: DTSClient): Promise<void> {
  const tools = {
    native: tool({ inputSchema: z.object({ count: z.number() }), execute: ({ count }) => count * 2 }),
    dependent: durableTool<{ id: string }, string, { db: { lookup(id: string): string } }>({
      inputSchema: z.object({ id: z.string() }), execute: ({ id }, { deps }) => deps.db.lookup(id),
    }),
  };
  const schema = z.object({ answer: z.number(), tags: z.array(z.string()) });
  const agent = new DurableAgent({
    name: "typed", model: scriptedModel(() => text('{"answer":42,"tags":[]}')),
    tools, output: Output.object({ schema }),
    depsFactory: (input: { tenantId: string }) => ({ db: { lookup: (id: string) => `${input.tenantId}:${id}` } }),
  });
  assertType<typeof tools>(agent.config.tools!);
  const result = await agent.client(client).run("answer", { depsInput: { tenantId: "tenant" } });
  assertType<z.infer<typeof schema>>(result.output);
  agent.bindClient(client);
  const direct = await agent.run("answer", { depsInput: { tenantId: "tenant" } });
  assertType<z.infer<typeof schema>>(direct.output);
  assertType<typeof result.toolCalls>(direct.toolCalls);
  const directHandle = await agent.start("answer", { depsInput: { tenantId: "tenant" } });
  assertType<z.infer<typeof schema>>((await directHandle.waitForResult()).output);
  assertType<z.infer<typeof schema>>((await agent.reconnect(directHandle.instanceId).waitForResult()).output);
  const sessionOptions = { threadId: "thread", depsInput: { tenantId: "tenant" } };
  assertType<z.infer<typeof schema>>((await agent.runSession("answer", sessionOptions)).output);
  assertType<z.infer<typeof schema>>((await (await agent.startSession("answer", sessionOptions)).waitForResult()).output);
  // @ts-expect-error Direct runs must retain required dependency input.
  await agent.run("missing tenant");
  // @ts-expect-error Direct starts must retain dependency input types.
  await agent.start("invalid tenant", { depsInput: { tenantId: 12 } });
  // @ts-expect-error Direct sessions must retain required dependency input.
  await agent.runSession("missing tenant", { threadId: "thread" });
  // @ts-expect-error Direct sessions require a thread ID.
  await agent.startSession("missing thread", { depsInput: { tenantId: "tenant" } });
  assertType<number>(result.output.answer);
  // @ts-expect-error Structured output must not decay to any.
  assertType<string>(result.output.answer);
  // @ts-expect-error Dependency inputs retain their inferred shape.
  await agent.client(client).start("answer", { depsInput: { tenantId: 12 } });
  // @ts-expect-error The tool set retains native argument types.
  await tools.native.execute!({ count: "invalid" }, { toolCallId: "x", messages: [] });
  // @ts-expect-error Required dependency input cannot be omitted.
  await agent.client(client).run("missing tenant");
  // @ts-expect-error Required dependency input cannot be omitted on sessions either.
  await agent.client(client).runSession("missing tenant");
  // @ts-expect-error A dependency-requiring tool cannot be registered without a factory.
  new DurableAgent({ name: "missing_factory", model: scriptedModel(() => text("x")), tools: { dependent: tools.dependent } });
  // @ts-expect-error Factory output must satisfy the durable tool's retained dependency contract.
  new DurableAgent({ name: "wrong_factory", model: scriptedModel(() => text("x")), tools, depsFactory: () => ({ cache: true }) });
  new DurableAgent({ name: "native_retry", model: scriptedModel(() => text("x")), maxRetries: 3 });
  // @ts-expect-error Retry counts must remain numeric.
  new DurableAgent({ name: "invalid_retry", model: scriptedModel(() => text("x")), maxRetries: "3" });
  // @ts-expect-error A live abort signal is not durable configuration.
  new DurableAgent({ name: "native_abort", model: scriptedModel(() => text("x")), abortSignal: new AbortController().signal });
  for (const call of result.toolCalls) {
    assertType<"native" | "dependent">(call.toolName);
    if (call.toolName === "native") {
      assertType<number>(call.input.count);
      // @ts-expect-error Tool-call inputs are discriminated by exact declared tool name.
      assertType<string>(call.input.count);
    }
  }
  // @ts-expect-error Child construction cannot drop required dependency input.
  agent.asTool();
  // @ts-expect-error Required child input must retain its inferred type.
  agent.asTool({ depsInput: { tenantId: 123 } });
  const child = agent.asTool({ depsInput: { tenantId: "tenant" } });
  agent.asTool({ depsInput: (input, context) => {
    assertType<string>(input.prompt); assertType<string>(context.durable.instanceId);
    return { tenantId: input.prompt };
  } });
  // @ts-expect-error Child input mapping must return the child's input contract.
  agent.asTool({ depsInput: () => ({ tenantId: 123 }) });
  const childOutput = (value: InferToolOutput<typeof child>): void => { assertType<number>(value.answer); };
  void childOutput;
  const native = new ToolLoopAgent({ model: scriptedModel(() => text("done")), tools });
  // @ts-expect-error Attachment cannot omit a factory required by source tools.
  attachDurability(native, { name: "attached_missing", model: scriptedModel(() => text("done")) });
  // @ts-expect-error Attachment cannot erase a mismatched tool dependency contract.
  attachDurability(native, { name: "attached_wrong", model: scriptedModel(() => text("done")), depsFactory: () => ({ cache: true }) });
  // @ts-expect-error Extraction cannot omit a factory required by source tools.
  extractToolLoopAgentSettings(native, { name: "extract_missing", model: scriptedModel(() => text("done")) });
  // @ts-expect-error Extraction cannot cast away a mismatched dependency contract.
  extractToolLoopAgentSettings(native, { name: "extract_wrong", model: scriptedModel(() => text("done")), depsFactory: () => ({ cache: true }) });
  const retained = {
    name: "attached_valid", model: scriptedModel(() => text('{"answer":42,"tags":[]}')),
    output: Output.object({ schema }), temperature: 0, maxOutputTokens: 40,
    depsFactory: (input: { tenantId: string }) => ({ db: { lookup: (id: string) => `${input.tenantId}:${id}` } }),
  };
  const attached = attachDurability(native, { ...retained, client });
  assertType<number>((await attached.run("go", { depsInput: { tenantId: "t" } })).output.answer);
  assertType<number>((await attached.client(client).run("go", { depsInput: { tenantId: "t" } })).output.answer);
  const extracted = new DurableAgent(extractToolLoopAgentSettings({ tools }, retained));
  assertType<number>((await extracted.client(client).run("go", { depsInput: { tenantId: "t" } })).output.answer);
  const publicSource = { tools: { native: tools.native }, settings: { model: retained.model, output: retained.output } };
  const publicAttached = attachDurability(publicSource, { name: "public_settings" });
  assertType<number>((await publicAttached.client(client).run("go")).output.answer);
  const publicExtracted = extractToolLoopAgentSettings(publicSource, { name: "public_extracted" });
  assertType<number>((await new DurableAgent(publicExtracted).client(client).run("go")).output.answer);
  // @ts-expect-error Public defaults must actually include a model to omit the override.
  attachDurability({ tools: {}, settings: { instructions: "No model" } }, { name: "missing_public_model" });
  // @ts-expect-error Public settings must not erase a durable tool dependency requirement.
  attachDurability({ tools, settings: { model: retained.model } }, { name: "missing_public_factory" });
  const transport: ChatTransport<UIMessage> = new DurableChatTransport();
  assertType<"submit-message" | "regenerate-message">({} as ChatTransportSendOptions["trigger"]);
  // @ts-expect-error SDK callers cannot send legacy adapter-only trigger strings.
  void transport.sendMessages({ trigger: "submit-approval", chatId: "chat", messages: [] });
  const bound = defineDurableAgent({
    name: "bound_deps", model: scriptedModel(() => text("done")),
    depsFactory: (input: { tenant: string }) => ({ db: { read: () => input.tenant } }),
    tools: bind => ({
      read: bind({ inputSchema: z.object({}), execute: (_input, { deps }) => {
        assertType<string>(deps.db.read());
        // @ts-expect-error Bound factory context does not have a cache.
        void deps.cache;
        return deps.db.read();
      } }),
    }),
  });
  await bound.client(client).run("read", { depsInput: { tenant: "tenant" } });
}
