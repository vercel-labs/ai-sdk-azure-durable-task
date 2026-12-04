import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolLoopAgent, Output, tool } from "ai";
import { z } from "zod";
import { NoOpLogger } from "@microsoft/durabletask-js";
import { DurableTaskAzureManagedClientBuilder, DurableTaskAzureManagedWorkerBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { attachDurability, DurableTaskAgent } from "../src/agent.js";
import { DEFAULT_DTS_CLIENT } from "../src/default-client.js";
import { createWorker } from "../src/worker.js";
import { createInMemoryHarness, scriptedModel, text } from "../src/testing/index.js";

afterEach(() => vi.restoreAllMocks());

describe("direct agent execution", () => {
  it("runs, starts and reconnects using the client bound by harness registration", async () => {
    const agent = new DurableTaskAgent({
      name: "direct", model: scriptedModel(() => text('{"answer":42}')),
      output: Output.object({ schema: z.object({ answer: z.number() }) }),
      tools: { native: tool({ inputSchema: z.object({}), execute: () => 1 }) },
    });
    const harness = createInMemoryHarness();
    expect(agent.register(harness.worker)).toBe(harness.worker);
    agent.register(harness.worker);
    await harness.worker.start();
    try {
      expect((await agent.run("run")).output).toEqual({ answer: 42 });
      const handle = await agent.start("start", { instanceId: "direct-start" });
      expect(handle.instanceId).toBe("direct-start");
      expect((await agent.reconnect(handle.instanceId).waitForResult()).output).toEqual({ answer: 42 });
      expect((await agent.client(harness.client).run("explicit")).output).toEqual({ answer: 42 });
    } finally { await harness.close(); }
  });

  it("binds createWorker's SDK before its registration callback", async () => {
    const agent = new DurableTaskAgent({ name: "managed", model: scriptedModel(() => text("managed result")) });
    const harness = createInMemoryHarness();
    // The managed SDK is replaced by the in-memory executor, without harness auto-binding.
    Reflect.deleteProperty(harness.worker, DEFAULT_DTS_CLIENT);
    agent.register(harness.worker);
    vi.spyOn(DurableTaskAzureManagedClientBuilder.prototype, "build")
      .mockReturnValue(harness.client as unknown as ReturnType<DurableTaskAzureManagedClientBuilder["build"]>);
    vi.spyOn(DurableTaskAzureManagedWorkerBuilder.prototype, "build")
      .mockReturnValue(harness.worker as unknown as ReturnType<DurableTaskAzureManagedWorkerBuilder["build"]>);
    const service = createWorker({
      endpoint: "http://127.0.0.1:18080", taskhub: "direct", credential: null,
      port: 0, host: "127.0.0.1", logger: new NoOpLogger(),
      register(builder) {
        expect(Object.getOwnPropertyDescriptor(builder, DEFAULT_DTS_CLIENT))
          .toMatchObject({ value: harness.client, enumerable: false });
        agent.register(builder);
      },
    });
    try {
      await service.start();
      expect((await agent.run("go")).text).toBe("managed result");
    } finally { await service.stop(); await harness.close(); }
  });

  it.each(["constructor", "attach", "bind"] as const)("uses an explicit %s client rather than the worker's default", async source => {
    const harness = createInMemoryHarness(), other = createInMemoryHarness();
    const settings = { model: scriptedModel(() => text("explicit result")) };
    const config = { name: "explicit", ...settings };
    const agent = source === "attach"
      ? attachDurability(new ToolLoopAgent(settings), { ...config, client: harness.client })
      : new DurableTaskAgent({ ...config, ...(source === "constructor" ? { client: harness.client } : {}) });
    if (source === "bind") expect(agent.bindClient(harness.client)).toBe(agent);
    agent.register(other.worker);
    agent.register(harness.worker);
    const schedule = vi.spyOn(other.client, "scheduleNewOrchestration");
    await harness.worker.start();
    try {
      expect((await agent.run("go")).text).toBe("explicit result");
      expect(schedule).not.toHaveBeenCalled();
    } finally { await harness.close(); await other.close(); }
  });

  it("allows explicit rebinding without changing the configured or per-call client", async () => {
    const first = createInMemoryHarness(), second = createInMemoryHarness();
    const agent = new DurableTaskAgent({
      name: "rebind", model: scriptedModel(() => text("done")), client: first.client,
    });
    agent.register(first.worker); agent.register(second.worker);
    await first.worker.start(); await second.worker.start();
    try {
      agent.bindClient(second.client);
      const result = await agent.run("bound");
      expect(second.hub.getInstanceState(result.instanceId)).toBeDefined();
      expect(first.hub.getInstanceState(result.instanceId)).toBeUndefined();
      const explicit = await agent.client(first.client).run("per-call");
      expect(first.hub.getInstanceState(explicit.instanceId)).toBeDefined();
      expect(agent.config.client).toBe(first.client);
    } finally { await first.close(); await second.close(); }
  });

  it("uses the most recently registered worker when no explicit client was supplied", async () => {
    const first = createInMemoryHarness(), second = createInMemoryHarness();
    const agent = new DurableTaskAgent({ name: "replacement", model: scriptedModel(() => text("replacement result")) });
    agent.register(first.worker); agent.register(second.worker);
    await second.worker.start();
    try {
      const result = await agent.run("go");
      expect(second.hub.getInstanceState(result.instanceId)).toBeDefined();
      expect(first.hub.getInstanceState(result.instanceId)).toBeUndefined();
    } finally { await first.close(); await second.close(); }
  });

  it("starts and appends session turns, and waits for session closure in runSession", async () => {
    const agent = new DurableTaskAgent({ name: "sessions", model: scriptedModel(() => text("session result")) });
    const harness = createInMemoryHarness();
    agent.register(harness.worker); await harness.worker.start();
    try {
      const handle = await agent.startSession("first", { threadId: "thread", turnId: "first" });
      await handle.waitForTurn(5);
      const pending = agent.runSession("second", { threadId: "thread", turnId: "second", timeoutSeconds: 5 });
      const second = await agent.client(harness.client).runSession("third", { threadId: "thread", turnId: "third" });
      await second.waitForTurn(5);
      expect(second.instanceId).toBe(handle.instanceId);
      await agent.reconnect(handle.instanceId).finish();
      const result = await pending;
      expect(result.text).toBe("session result");
      expect(result.messages.filter(message => message.role === "user").map(message => message.content))
        .toEqual(["first", "second", "third"]);
    } finally { await harness.close(); }
  });

  it("gives actionable guidance for every unbound entry point without scheduling work", async () => {
    const agent = new DurableTaskAgent({ name: "unbound", model: scriptedModel(() => text("unused")) });
    const message = "No Durable Task client is bound to this agent. Register the agent with createWorker/createInMemoryHarness, pass { client } in options, call agent.bindClient(sdk), or use agent.client(sdk).";
    await expect(agent.run("go")).rejects.toThrow(message);
    await expect(agent.start("go")).rejects.toThrow(message);
    await expect(agent.runSession("go", { threadId: "thread" })).rejects.toThrow(message);
    await expect(agent.startSession("go", { threadId: "thread" })).rejects.toThrow(message);
    expect(() => agent.reconnect("missing")).toThrow(message);
  });
});
