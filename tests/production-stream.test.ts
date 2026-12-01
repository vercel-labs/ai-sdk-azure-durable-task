import { expect, it } from "vitest";
import { readUIMessageStream, tool, type UIMessage, type UIMessageChunk } from "ai";
import { z } from "zod";
import { DurableAgent, InMemoryDecisionStore, InMemoryStreamBroker, createDurableClient,
  DecisionAlreadyRecordedError, ApprovalGateChangedError, NoPendingApprovalError, StreamRetentionGapError } from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";

const collect = async (stream: ReadableStream<UIMessageChunk>, message?: UIMessage): Promise<UIMessage[]> => {
  const messages: UIMessage[] = [];
  for await (const update of readUIMessageStream({ stream, message, terminateOnError: true })) messages.push(update);
  return messages;
};
it("rebuilds one stable assistant message with readUIMessageStream after an approval refresh", async () => {
  const broker = new InMemoryStreamBroker(), decisions = new InMemoryDecisionStore();
  let effects = 0;
  const agent = new DurableAgent({
    name: "refresh", model: scriptedModel(p => toolValues(p).length ? text("Approved and completed") : calls({ name: "credit", id: "credit", input: { amount: 350 } })),
    streamPublisher: broker, streamSubscriber: broker, decisionStore: decisions,
    tools: { credit: tool({ inputSchema: z.object({ amount: z.number() }), needsApproval: true, execute: () => ++effects }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("credit");
    const pending = await handle.waitForApprovalOrCompletion();
    if (!("approvalToken" in pending)) throw new Error("Missing gate");
    const parked = broker.read(handle.instanceId, 0);
    expect(parked.filter(event => event.chunk.type === "start")).toHaveLength(1);
    expect(parked.some(event => event.chunk.type === "finish")).toBe(false);
    expect(parked.some(event => event.chunk.type === "data-durable-approval-pending")).toBe(true);
    const partial = await collect(new ReadableStream({ start(controller) {
      parked.forEach(event => controller.enqueue(event.chunk)); controller.close();
    } }));
    const client = createDurableClient(h.client, { name: "refresh", streamSubscriber: broker, decisionStore: decisions });
    await client.approvePending(handle.instanceId, { approvalToken: pending.approvalToken!, approved: true });
    await handle.waitForResult();
    const refreshed = await collect(client.reconnect(handle.instanceId).toUIMessageStream({ cursor: parked.at(-1)!.cursor }), partial.at(-1));
    const final = refreshed.at(-1)!;
    expect(final.id).toBe(partial.at(-1)!.id);
    expect(final.parts.filter(part => part.type === "text").map(part => part.text).join("")).toBe("Approved and completed");
    expect(final.parts.filter(part => part.type === "tool-credit")).toHaveLength(1);
    expect(final.parts.find(part => part.type === "tool-credit")).toMatchObject({ state: "output-available", output: 1 });
    const all = broker.read(handle.instanceId, 0);
    expect(all.filter(event => event.chunk.type === "start")).toHaveLength(1);
    expect(all.filter(event => event.chunk.type === "finish")).toHaveLength(1);
    expect(all.some(event => event.chunk.type === "data-durable-approval-resolved")).toBe(true);
    const response = await handle.toUIMessageStreamResponse({ cursor: 1 });
    expect(response.headers.get("x-durable-instance-id")).toBe(handle.instanceId);
    expect(response.headers.get("x-durable-cursor")).toBe(String(all.at(-1)!.cursor));
    expect(response.headers.get("x-durable-replay-cursor")).toBe("1");
    expect(await response.text()).toContain("data-durable-cursor");
    expect(effects).toBe(1);
  } finally { await h.close(); }
});
it("exposes full decision input outside bounded status, rejects stale tokens and deduplicates decisions", async () => {
  const decisions = new InMemoryDecisionStore();
  const input = { details: "a".repeat(12_000) };
  const agent = new DurableAgent({
    name: "full_gate", decisionStore: decisions,
    model: scriptedModel(p => toolValues(p).length ? text("complete") : calls({ name: "act", id: "a", input })),
    tools: { act: tool({ inputSchema: z.object({ details: z.string() }), needsApproval: true, execute: () => "done" }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const client = agent.client(h.client), handle = await client.start("act");
    await handle.waitForApprovalOrCompletion();
    expect((await handle.pendingDecision())?.input).toEqual(input);
    expect(Buffer.byteLength(JSON.stringify(await handle.customStatus()), "utf8")).toBeLessThanOrEqual(7500);
    await expect(client.approvePending(handle.instanceId, { approvalToken: "stale", approved: true })).rejects.toBeInstanceOf(ApprovalGateChangedError);
    const approvalToken = (await handle.pendingDecision())!.approvalToken;
    const results = await Promise.allSettled([true, true].map(approved => client.approvePending(handle.instanceId, { approvalToken, approved })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failed = results.find(result => result.status === "rejected");
    expect(failed?.status === "rejected" && failed.reason).toBeInstanceOf(DecisionAlreadyRecordedError);
    await handle.waitForResult();
    await expect(client.approvePending(handle.instanceId, { approvalToken, approved: false })).rejects.toBeInstanceOf(DecisionAlreadyRecordedError);
    await expect(client.approvePending(handle.instanceId, { approvalToken: "other", approved: true })).rejects.toBeInstanceOf(NoPendingApprovalError);
  } finally { await h.close(); }
});
it("recovers a decision recorded before a request/process lost event delivery", async () => {
  const decisions = new InMemoryDecisionStore();
  const agent = new DurableAgent({
    name: "receipt_recovery", decisionStore: decisions,
    model: scriptedModel(p => toolValues(p).length ? text("complete") : calls({ name: "act", id: "a", input: {} })),
    tools: { act: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "done" }) },
  });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("act"); await handle.waitForApprovalOrCompletion();
    const approvalToken = (await handle.pendingDecision())!.approvalToken;
    await decisions.record(handle.instanceId, { approvalToken, approved: true });
    const freshClient = createDurableClient(h.client, { name: "receipt_recovery", decisionStore: decisions });
    await expect(freshClient.approvePending(handle.instanceId, { approvalToken, approved: false })).rejects.toBeInstanceOf(DecisionAlreadyRecordedError);
    expect((await handle.waitForResult()).text).toBe("complete");
    expect(decisions.receipt(handle.instanceId, approvalToken)).toMatchObject({ approved: true, delivered: true });
  } finally { await h.close(); }
});
it("fails explicitly on a retained-stream gap instead of returning a corrupt partial message", async () => {
  const broker = new InMemoryStreamBroker();
  const agent = new DurableAgent({ name: "gap", model: scriptedModel(() => text("hello")), streamPublisher: broker, streamSubscriber: broker });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const handle = await agent.client(h.client).start("go"); await handle.waitForResult();
    broker.trim(handle.instanceId, 2);
    await expect(handle.toUIMessageStreamResponse({ cursor: 1 })).rejects.toBeInstanceOf(StreamRetentionGapError);
    await expect(collect(handle.toUIMessageStream({ cursor: 1 }))).rejects.toBeInstanceOf(StreamRetentionGapError);
  } finally { await h.close(); }
});
