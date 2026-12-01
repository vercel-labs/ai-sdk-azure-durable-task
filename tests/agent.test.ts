import { describe, expect, it } from "vitest";
import { Output, tool } from "ai";
import { z } from "zod";
import {
  DurableAgent, InMemoryHistoryStore, Limits, LocalToolMode, ToolExecution,
  ToolPolicy, durableTool, RunAlreadyExistsError,
} from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text } from "../src/testing/index.js";

describe("real DTS executor integration", () => {
  it("runs native tools in durable parallel batches and validates structured output", async () => {
    let executions = 0;
    const model = scriptedModel(prompt => prompt.some(m => m.role === "tool")
      ? text('{"answer":42}')
      : calls({ name: "double", input: { value: 21 }, id: "a" }));
    const agent = new DurableAgent({
      name: "structured", model, output: Output.object({ schema: z.object({ answer: z.number() }) }),
      tools: { double: tool({ inputSchema: z.object({ value: z.number() }), execute: ({ value }) => { executions++; return value * 2; } }) },
    });
    const h = createInMemoryHarness();
    agent.register(h.worker);
    await h.worker.start();
    try {
      const result = await agent.client(h.client).run("calculate");
      expect(result.output).toEqual({ answer: 42 });
      expect(executions).toBe(1);
      expect(result.messages).toHaveLength(4);
      expect(h.hub.getHistoryEvents(result.instanceId).some(e => e.hasTaskscheduled())).toBe(true);
    } finally { await h.close(); }
  });

  it("parks approvals, reconnects, rejects duplicates and emits checkpoint cursors", async () => {
    let count = 0;
    const agent = new DurableAgent({
      name: "approval", model: scriptedModel(p => p.some(m => m.role === "tool") ? text("done") : calls({ name: "refund", input: { amount: 350 }, id: "refund-1" })),
      tools: { refund: tool({ inputSchema: z.object({ amount: z.number() }), needsApproval: ({ amount }) => amount > 100, execute: () => ++count }) },
    });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    try {
      const api = agent.client(h.client);
      const handle = await api.start("refund", { idempotencyKey: "same" });
      const pending = await handle.waitForApprovalOrCompletion();
      expect("toolCallId" in pending && pending.toolCallId).toBe("refund-1");
      expect(count).toBe(0);
      await expect(api.start("refund", { idempotencyKey: "same" })).rejects.toBeInstanceOf(RunAlreadyExistsError);
      expect((await api.start("refund", { idempotencyKey: "same", reuseExisting: true })).instanceId).toBe(handle.instanceId);
      await api.reconnect(handle.instanceId).approve("refund-1", true);
      expect((await handle.waitForResult()).text).toBe("done");
      expect(count).toBe(1);
      const events = [];
      for await (const event of handle.stream({ cursor: 0 })) events.push(event);
      expect(events.at(-1)?.kind).toBe("completed");
    } finally { await h.close(); }
  });

  it("uses immutable pointer history, reuses threads and rolls generations", async () => {
    const store = new InMemoryHistoryStore();
    const agent = new DurableAgent({
      name: "pointer", historyStore: store, limits: new Limits({ stepsPerGeneration: 1 }),
      model: scriptedModel(p => p.filter(m => m.role === "tool").length < 3
        ? calls({ name: "work", id: `work-${p.filter(m => m.role === "tool").length}`, input: {} }) : text("finished")),
      tools: { work: tool({ inputSchema: z.object({}), execute: () => "x".repeat(1000) }) },
    });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    try {
      const result = await agent.client(h.client).run("go", { threadId: "thread" });
      expect(result.messages).toHaveLength(8);
      expect(result.generation).toBeGreaterThan(0);
      expect(h.hub.getGenerations(result.instanceId).length).toBeGreaterThan(1);
      const inputs = h.hub.getHistoryEvents(result.instanceId).filter(e => e.getTaskscheduled()?.getName().endsWith("model_step"))
        .map(e => e.getTaskscheduled()?.getInput()?.getValue() ?? "");
      expect(inputs.every(i => i.includes("__history_ref__") && !i.includes("xxxx"))).toBe(true);
    } finally { await h.close(); }
  });

  it("keeps pure local tools off the activity wire", async () => {
    const agent = new DurableAgent({
      name: "local", model: scriptedModel(p => p.some(m => m.role === "tool") ? text("ok") : calls({ name: "add", id: "local-1", input: { value: 2 } })),
      tools: { add: durableTool({ inputSchema: z.object({ value: z.number() }), execute: ({ value }) => value + 1, policy: new ToolPolicy({ execution: ToolExecution.LOCAL, localMode: LocalToolMode.ORCHESTRATOR_INLINE }) }) },
    });
    const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
    try {
      const r = await agent.client(h.client).run("add");
      expect(h.hub.getHistoryEvents(r.instanceId).some(e => e.getTaskscheduled()?.getName().includes("__tool__add"))).toBe(false);
    } finally { await h.close(); }
  });
});
