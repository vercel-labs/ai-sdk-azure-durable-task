import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import { NoOpLogger } from "@microsoft/durabletask-js";
import { createWorker } from "../src/worker.js";
import { createDurableClient } from "../src/client.js";
import { DurableTaskAgent } from "../src/agent.js";
import { InMemoryDecisionStore } from "../src/decisions.js";
import { InMemoryStreamBroker } from "../src/streaming.js";
import { scriptedModel, calls, text } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";

describe.skipIf(!process.env.DTS_EMULATOR)("SDK worker lifecycle", () => {
  it("drains and resumes a retained approval run on a replacement worker", async () => {
    const broker = new InMemoryStreamBroker(), decisionStore = new InMemoryDecisionStore();
    const name = `lifecycle_${randomUUID().replaceAll("-", "")}`;
    const agent = new DurableTaskAgent({
      name, version: "v1",
      decisionStore, streamPublisher: broker, streamSubscriber: broker,
      model: scriptedModel(p => toolValues(p).length ? text("resumed") : calls({ name: "work", id: "work", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "done" }) },
    });
    const emulator = process.env.DTS_EMULATOR!;
    const options = {
      endpoint: emulator.includes("://") ? emulator : `http://${emulator}`,
      taskhub: process.env.DTS_TASKHUB ?? "vercel-ai", credential: null, port: 0, host: "127.0.0.1",
      logger: new NoOpLogger(), register: (builder: Parameters<typeof agent.register>[0]) => { agent.register(builder); },
    };
    const first = createWorker(options), second = createWorker(options);
    try {
      await first.start();
      expect((await fetch(`http://127.0.0.1:${first.address()!.port}/ready`)).status).toBe(200);
      const client = createDurableClient(first.sdk, { name, decisionStore, streamSubscriber: broker });
      const handle = await client.start("go", { version: "v1" });
      await handle.waitForApprovalOrCompletion();
      await first.stop();
      await second.start();
      const recovered = createDurableClient(second.sdk, { name, decisionStore, streamSubscriber: broker }).reconnect(handle.instanceId);
      const gate = await recovered.pendingDecision();
      await recovered.approvePending({ approvalToken: gate!.approvalToken, approved: true });
      expect(await recovered.waitForResult()).toMatchObject({ text: "resumed", version: "v1" });
    } finally { await Promise.all([first.stop(), second.stop()]); }
  }, 90_000);
});
