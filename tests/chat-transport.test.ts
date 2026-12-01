import { expect, it } from "vitest";
import { readUIMessageStream, tool, type UIMessage, type UIMessageChunk } from "ai";
import { z } from "zod";
import { DurableChatTransport, type DurableUiCursor, type DurableCursorStorage } from "../src/durable-chat-transport.js";
import { DurableAgent, InMemoryStreamBroker, InMemoryDecisionStore, DecisionAlreadyRecordedError } from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";
import { Chat, useChat } from "@ai-sdk/react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { lastAssistantMessageIsCompleteWithApprovalResponses } from "ai";
import { respondToApproval } from "./helpers/respond-to-approval.js";

it("binds the real React useChat hook to DurableChatTransport without an app workspace", () => {
  function Conversation() {
    const chat = useChat({
      id: "sdk-hook",
      transport: new DurableChatTransport(),
      messages: [{ id: "cached", role: "assistant", parts: [{ type: "text", text: "persisted answer" }] }],
    });
    return createElement("p", null, chat.messages[0]?.parts.find(part => part.type === "text")?.text);
  }
  expect(renderToString(createElement(Conversation))).toBe("<p>persisted answer</p>");
});

it.each(["submit-message", "submit-approval"] as const)("uses approval response parts via %s and threaded follow-ups without starting an approval run", async trigger => {
  const broker = new InMemoryStreamBroker(), decisionStore = new InMemoryDecisionStore();
  const agent = new DurableAgent({ name: "native_chat", streamPublisher: broker, streamSubscriber: broker, decisionStore,
    model: scriptedModel(prompt => prompt.some(message => message.role === "tool") ? text("remembered")
      : calls({ name: "work", id: "native-call", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "ok" }) } });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  let starts = 0;
  const fetchRoute: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === "POST" && url.pathname.endsWith("/decisions")) {
      const id = url.pathname.split("/").at(-2)!;
      await agent.client(h.client).approvePending(id, JSON.parse(String(init.body)));
      return Response.json({ accepted: true });
    }
    if (init?.method === "POST") {
      starts++;
      const body = JSON.parse(String(init.body)) as { prompt: string; threadId: string; messages: UIMessage[] };
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]?.parts).toEqual([{ type: "text", text: body.prompt }]);
      const handle = await agent.client(h.client).runSession(body.prompt, { threadId: body.threadId });
      return Response.json({ instanceId: handle.instanceId, turnId: handle.turnId });
    }
    const id = url.pathname.split("/").at(-2)!;
    return agent.client(h.client).reconnect(id, { turnId: url.searchParams.get("turnId") ?? undefined })
      .toUIMessageStreamResponse({ cursor: Number(url.searchParams.get("cursor")),
        resolvedApprovalToken: url.searchParams.get("resolvedApprovalToken") ?? undefined, pollIntervalMs: 5 });
  };
  const transport = new DurableChatTransport({ api: "http://local/api/runs", fetch: fetchRoute });
  const user: UIMessage = { id: "native-user", role: "user", parts: [{ type: "text", text: "go" }] };
  const options = { trigger: "submit-message" as const, chatId: "native-chat", messageId: undefined, abortSignal: undefined };
  try {
    let partial: UIMessage | undefined;
    for await (const message of readUIMessageStream({ stream: await transport.sendMessages({ ...options, messages: [user] }), terminateOnError: true })) partial = message;
    const toolPart = partial!.parts.find(part => part.type === "tool-work");
    expect(toolPart).toMatchObject({ state: "approval-requested", toolCallId: "native-call" });
    const approval = (toolPart as { approval: { id: string } }).approval;
    const responded: UIMessage = { ...partial!, parts: partial!.parts.map(part =>
      part.type === "tool-work" && "state" in part && part.state === "approval-requested"
        ? { ...part, state: "approval-responded", approval: { id: approval.id, approved: true } } : part) };
    let final: UIMessage | undefined;
    for await (const message of readUIMessageStream({
      stream: await transport.sendMessages({ ...options, trigger, messages: [user, responded] }), message: responded, terminateOnError: true,
    })) final = message;
    expect(final?.parts.find(part => part.type === "tool-work")).toMatchObject({ state: "output-available", output: "ok" });
    expect(final?.parts.find(part => part.type === "text")).toMatchObject({ text: "remembered" });
    expect(starts).toBe(1);
    const followUp: UIMessage = { id: "follow-up", role: "user", parts: [{ type: "text", text: "again" }] };
    let second: UIMessage | undefined;
    for await (const message of readUIMessageStream({
      stream: await transport.sendMessages({ ...options, messages: [user, final!, followUp] }), terminateOnError: true,
    })) second = message;
    expect(second?.parts.find(part => part.type === "text")).toMatchObject({ text: "remembered" });
    expect(starts).toBe(2);
  } finally { await h.close(); }
});

  async function consume(stream: ReadableStream<UIMessageChunk>, previous?: UIMessage): Promise<UIMessage> {
    let last: UIMessage | undefined = previous;
    for await (const message of readUIMessageStream({ stream, message: previous, terminateOnError: true })) last = message;
    if (!last) throw new Error("No UI message received");
    return last;
  }
  function browserRoutes(agent: DurableAgent<any, any, any, any>, h: ReturnType<typeof createInMemoryHarness>) {
    const states = new Map<string, DurableUiCursor>();
    const storage: DurableCursorStorage = { get: id => states.get(id), set: (id, state) => { states.set(id, state); } };
    const bodies: { prompt: string; threadId: string; messages: UIMessage[] }[] = [];
    const decisions: { approvalToken: string; approved: boolean; result?: unknown; reason?: string }[] = [];
    const fetchRoute: typeof fetch = async (input, init) => {
      const url = new URL(String(input)), id = url.pathname.split("/").at(-2)!;
      if (init?.method === "POST" && url.pathname.endsWith("/decisions")) {
        const decision = JSON.parse(String(init.body));
        decisions.push(decision);
        try { await agent.client(h.client).approvePending(id, decision); }
        catch (error) { if (error instanceof DecisionAlreadyRecordedError) return Response.json({ error: error.message }, { status: 409 }); throw error; }
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)); bodies.push(body);
        const handle = await agent.client(h.client).runSession(body.prompt, { threadId: body.threadId });
        return Response.json({ instanceId: handle.instanceId, turnId: handle.turnId });
      }
      return agent.client(h.client).reconnect(id, { turnId: url.searchParams.get("turnId") ?? undefined })
        .toUIMessageStreamResponse({ cursor: Number(url.searchParams.get("cursor")), pollIntervalMs: 5,
          resolvedApprovalToken: url.searchParams.get("resolvedApprovalToken") ?? undefined,
          resolvedApprovalTokens: url.searchParams.get("resolvedApprovalTokens")?.split(",") });
    };
    const transport = () => new DurableChatTransport({ api: "http://local/api/runs", fetch: fetchRoute, storage });
    return { transport, storage, bodies, decisions };
  }
  const sendOptions = { trigger: "submit-message" as const, chatId: "regressions", messageId: undefined, abortSignal: undefined };
  const initialUser: UIMessage = { id: "user", role: "user", parts: [{ type: "text", text: "go" }] };
  function respond(message: UIMessage, ids: string[], approved = true): UIMessage {
    return { ...message, parts: message.parts.map(part =>
      "toolCallId" in part && ids.includes(part.toolCallId) && "approval" in part
        ? { ...part, state: "approval-responded", approval: { ...(part.approval as { id: string }), approved } } as typeof part : part) };
  }

  it.each([false, true])("N2 submits distinct approval tokens once across sequential/batched approvals and refresh; batched=%s", async batched => {
    const broker = new InMemoryStreamBroker();
    const agent = new DurableAgent({ name: `n2_transport_${batched}`, decisionStore: new InMemoryDecisionStore(), streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "first", input: {} }, { name: "work", id: "second", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "ok" }) } });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    const routes = browserRoutes(agent, h);
    try {
      const partial = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser] }));
      const response = respond(partial, batched ? ["first", "second"] : ["second"]);
      let final = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser, response] }), response);
      if (!batched) {
        expect(routes.decisions).toHaveLength(1);
        const next = respond(final, ["first"]);
        final = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser, next] }), next);
      }
      expect(routes.decisions).toHaveLength(2); expect(new Set(routes.decisions.map(d => d.approvalToken)).size).toBe(2);
      expect(final.parts.filter(p => "state" in p && p.state === "output-available")).toHaveLength(2);
      expect(final.parts.find(p => p.type === "text")).toMatchObject({ text: "done" });
      expect(routes.bodies).toHaveLength(1);
    } finally { await h.close(); }
  });

  it.each([true, false])("N3 completes a surfaced child tool and never resubmits its decision on later messages; approved=%s", async approved => {
    const broker = new InMemoryStreamBroker();
    const child = new DurableAgent({ name: `n3_child_${approved}`,
      model: scriptedModel(p => toolValues(p).length ? text("child done") : calls({ name: "work", id: "child-work", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "child output" }) } });
    const parent = new DurableAgent({ name: `n3_parent_${approved}`, decisionStore: new InMemoryDecisionStore(), streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => toolValues(p).length ? text("parent done") : calls({ name: "child", id: "parent-child", input: { prompt: "go" } })),
      tools: { child: child.asTool() } });
    const h = createInMemoryHarness(); parent.register(h.worker); await h.worker.start(); const routes = browserRoutes(parent, h);
    try {
      const partial = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser] }));
      const response = respond(partial, ["child-work"], approved);
      const final = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser, response] }), response);
      expect(final.parts.find(p => "toolCallId" in p && p.toolCallId === "child-work"))
        .toMatchObject(approved ? { state: "output-available", output: "child output" } : { state: "output-denied" });
      const nextUser: UIMessage = { id: "next-user", role: "user", parts: [{ type: "text", text: "next" }] };
      const next = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser, response, nextUser] }));
      expect(next.parts.find(p => p.type === "text")).toMatchObject({ text: "parent done" });
      expect(routes.decisions).toHaveLength(1); expect(routes.bodies).toHaveLength(2);
    } finally { await h.close(); }
  });

  it.each((["output-available", "output-error"] as const).flatMap(state =>
    (["submit-message", "submit-tool-result"] as const).map(trigger => ({ state, trigger }))))("N4 submits deferred browser $state via $trigger as a decision instead of another turn", async ({ state, trigger }) => {
    const broker = new InMemoryStreamBroker();
    const agent = new DurableAgent({ name: `n4_browser_${state.replaceAll("-", "_")}`, decisionStore: new InMemoryDecisionStore(), streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "browser", id: "browser-call", input: {} })),
      tools: { browser: tool({ inputSchema: z.object({}) }) } });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start(); const routes = browserRoutes(agent, h);
    try {
      const partial = await consume(await routes.transport().sendMessages({ ...sendOptions, messages: [initialUser] }));
      expect(routes.storage.get(sendOptions.chatId)?.pendingDeferredTokens?.["browser-call"]).toBeDefined();
      const resolved: UIMessage = { ...partial, parts: partial.parts.map(p => "toolCallId" in p && p.toolCallId === "browser-call"
        ? { ...p, state, ...(state === "output-available" ? { output: { browser: "result" } } : { errorText: "browser failed" }) } as typeof p : p) };
      const final = await consume(await routes.transport().sendMessages({ ...sendOptions, trigger, messages: [initialUser, resolved] }), resolved);
      expect(final.parts.find(p => p.type === "text")).toMatchObject({ text: "done" });
      expect(routes.decisions).toEqual([expect.objectContaining(state === "output-available"
        ? { approved: true, result: { browser: "result" } } : { approved: false, reason: "browser failed" })]);
      expect(routes.bodies).toHaveLength(1);
      await consume(await routes.transport().sendMessages({ ...sendOptions, trigger: "add-tool-result", messages: [initialUser, final] }), final);
      expect(routes.decisions).toHaveLength(1); expect(routes.bodies).toHaveLength(1);
    } finally { await h.close(); }
  });

  it.each([true, false])("continues the real React Chat binding across an approval gate; approved=%s", async approved => {
    let effects = 0;
    const broker = new InMemoryStreamBroker();
    const agent = new DurableAgent({
      name: `react_approval_${approved}`, decisionStore: new InMemoryDecisionStore(), streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => toolValues(p).length ? text("done") : calls({ name: "work", id: "react-work", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => ++effects }) },
    });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    const routes = browserRoutes(agent, h);
    const chat = new Chat({ id: "react-chat", transport: routes.transport(),
      sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses });
    try {
      const sending = chat.sendMessage({ text: "go" });
      await expect.poll(() => chat.messages.at(-1)?.parts.some(part =>
        "state" in part && part.state === "approval-requested")).toBe(true);
      const part = chat.messages.at(-1)!.parts.find(part => "approval" in part)!;
      const { id } = (part as { approval: { id: string } }).approval;
      await respondToApproval(chat, { id, approved });
      await sending;
      await expect.poll(() => chat.messages.at(-1)?.parts.find(part => part.type === "text")?.text).toBe("done");
      expect(routes.bodies).toHaveLength(1);
      expect(routes.decisions).toEqual([expect.objectContaining({ approvalToken: id, approved })]);
      expect(effects).toBe(approved ? 1 : 0);
    } finally { await chat.stop(); await h.close(); }
  });

  it("N5 posts only the new user message for a long persisted conversation", async () => {
    const sent: unknown[] = [];
    const storage: DurableCursorStorage = { get: () => ({ instanceId: "existing", cursor: 4, lastUserMessageId: "old" }), set: () => {} };
    const fetchRoute: typeof fetch = async (_input, init) => {
      if (init?.method === "POST") { sent.push(JSON.parse(String(init.body))); return Response.json({ instanceId: "existing", turnId: "next" }); }
      return new Response(null, { status: 204 });
    };
    const transport = new DurableChatTransport({ fetch: fetchRoute, storage });
    const old: UIMessage[] = Array.from({ length: 80 }, (_, i) => ({ id: `old-${i}`, role: i % 2 ? "assistant" : "user", parts: [{ type: "text", text: "x".repeat(4000) }] }));
    await expect(transport.sendMessages({ ...sendOptions, messages: [...old, initialUser] })).rejects.toThrow("New run has no UI stream");
    expect(sent).toEqual([{ prompt: "go", threadId: "regressions", messages: [initialUser] }]);
    expect(Buffer.byteLength(JSON.stringify(sent[0]))).toBeLessThan(1024);
  });

  it.each(["text-start", "text-delta", "reasoning-start", "reasoning-delta"] as const)("N6 safely resumes native UI consumption after %s without replaying prior text", async boundary => {
    const broker = new InMemoryStreamBroker();
    const agent = new DurableAgent({ name: `n6_${boundary.replaceAll("-", "_")}`, streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(() => ({ content: [{ type: "reasoning", text: "think" }, { type: "text", text: "hello" }], finishReason: "stop" })) });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    try {
      const handle = await agent.client(h.client).start("go"); await handle.waitForResult(5);
      const events = await broker.read(handle.instanceId, 0), cursor = events.find(e => e.chunk.type === boundary)!.cursor;
      const previous = await consume(new ReadableStream({ start(controller) {
        for (const event of events.filter(e => e.cursor <= cursor)) controller.enqueue(event.chunk);
        controller.close();
      } }));
      const final = await consume(handle.toUIMessageStream({ cursor, pollIntervalMs: 5 }), previous);
      expect(final.id).toBe(previous.id);
      expect(final.parts.filter(p => p.type === "text").map(p => p.text).join("")).toBe("hello");
      expect(final.parts.filter(p => p.type === "reasoning").map(p => p.text).join("")).toBe("think");
    } finally { await h.close(); }
  });
it("bridges native ChatTransport POST/start/SSE and readUIMessageStream across a browser-style refresh", async () => {
  const broker = new InMemoryStreamBroker(), decisionStore = new InMemoryDecisionStore();
  const agent = new DurableAgent({
    name: "chat_transport", streamPublisher: broker, streamSubscriber: broker, decisionStore,
    model: scriptedModel(p => toolValues(p).length ? text("chat completed") : calls({ name: "work", id: "work", input: {} })),
    tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "ok" }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  const cursors = new Map<string, DurableUiCursor>();
  const storage: DurableCursorStorage = { get: id => cursors.get(id), set: (id, state) => { cursors.set(id, state); } };
  let starts = 0;
  const fakeFetch: typeof fetch = async (input, init) => {
    if (init?.method === "POST") {
      starts++;
      const body = JSON.parse(String(init.body)) as { prompt: string };
      const key = new Headers(init.headers).get("idempotency-key")!;
      const handle = await agent.client(h.client).start(body.prompt, { idempotencyKey: key, reuseExisting: true });
      return Response.json({ instanceId: handle.instanceId }, { status: 202 });
    }
    const url = new URL(String(input)), id = url.pathname.split("/").at(-2)!;
    return agent.client(h.client).reconnect(id).toUIMessageStreamResponse({ cursor: Number(url.searchParams.get("cursor")), signal: init?.signal ?? undefined, pollIntervalMs: 5 });
  };
  try {
    const first = new DurableChatTransport({ api: "http://local/api/runs", fetch: fakeFetch, storage });
    const user: UIMessage = { id: "user-1", role: "user", parts: [{ type: "text", text: "act" }] };
    const stream = await first.sendMessages({ trigger: "submit-message", chatId: "chat", messageId: undefined, messages: [user], abortSignal: undefined });
    const reader = stream.getReader(), partial: UIMessageChunk[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Stream finished while approval was parked");
      partial.push(value);
      if (value.type === "data-durable-approval-pending") break;
    }
    await reader.cancel();
    const saved = storage.get("chat")!;
    expect(saved.cursor).toBeGreaterThan(0);
    const handle = agent.client(h.client).reconnect(saved.instanceId), pending = await handle.pendingDecision();
    await handle.approvePending({ approvalToken: pending!.approvalToken, approved: true });
    await handle.waitForResult();
    const refreshed = new DurableChatTransport({ api: "http://local/api/runs", fetch: fakeFetch, storage });
    const resumed = await refreshed.reconnectToStream({ chatId: "chat" });
    let last: UIMessage | undefined;
    let previous: UIMessage | undefined;
    for await (const message of readUIMessageStream({ stream: new ReadableStream({ start(controller) {
      partial.forEach(chunk => controller.enqueue(chunk)); controller.close();
    } }), terminateOnError: true })) previous = message;
    for await (const message of readUIMessageStream({ stream: resumed!, message: previous, terminateOnError: true })) last = message;
    expect(last?.id).toBe(saved.messageId);
    expect(last?.parts.filter(part => part.type === "text").map(part => part.text).join("")).toBe("chat completed");
    expect(partial.some(chunk => chunk.type === "finish")).toBe(false);
    expect(starts).toBe(1);
  } finally { await h.close(); }
});
