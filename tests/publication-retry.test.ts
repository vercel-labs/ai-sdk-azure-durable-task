import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readUIMessageStream, type UIMessage } from "ai";
import { DurableAgent, InMemoryStreamBroker, InMemoryHistoryStore, InMemoryDecisionStore, RetryPolicy, type StreamBroker } from "../src/index.js";
import { tool } from "ai";
import { z } from "zod";
import type { ModelTurn } from "../src/types.js";
import { RedisStreamBroker } from "../src/streaming/redis.js";
import { createInMemoryHarness, scriptedModel, text, calls, InMemoryWorker } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";
import { redisClient } from "./helpers/live-clients.js";

const prefixes = ["start", "start-step", "text-start", "text-delta", "text-end", "finish-step"] as const;
for (const backend of ["memory", "redis"] as const) {
  describe.skipIf(backend === "redis" && !process.env.REDIS_URL)(`${backend} publication fault recovery`, () => {
    it.each(prefixes)("publishes only the checkpointed answer after a failure at %s", async prefix => {
      const client = backend === "redis" ? await redisClient() : undefined;
      const broker: StreamBroker = client ? new RedisStreamBroker({ client, namespace: randomUUID(), tenantId: "publication" })
        : new InMemoryStreamBroker();
      let modelCalls = 0, injected = false;
      const agent = new DurableAgent({
        name: `publication_${backend}`, historyStore: new InMemoryHistoryStore(),
        model: scriptedModel(() => text(++modelCalls === 1 ? "FIRST" : "SECOND")),
        modelRetryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }),
        streamSubscriber: broker,
        streamPublisher: { async publish(event) {
          await broker.publish(event);
          if (!injected && event.chunk.type === prefix) { injected = true; throw new Error("Publisher lost acknowledgement"); }
        } },
      });
      const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
      try {
        const handle = await agent.client(h.client).start("answer");
        const result = await handle.waitForResult();
        let rendered: UIMessage | undefined;
        for await (const message of readUIMessageStream({ stream: handle.toUIMessageStream(), terminateOnError: true })) rendered = message;
        const renderedText = rendered!.parts.filter(part => part.type === "text").map(part => part.text).join("");
        expect(injected).toBe(true);
        expect(renderedText).toBe(result.text);
        expect(modelCalls).toBe(1); // Publication retry must not regenerate an uncommitted replacement.
        const events = await broker.read(handle.instanceId, 0);
        const committed = events.filter(event => event.chunk.type === "data-durable-model-committed");
        expect(committed).toHaveLength(1);
        expect(committed[0]!.chunk).toMatchObject({ data: { projectionId: expect.stringMatching(/^[a-f0-9]{64}$/) } });
        expect(events.filter(event => event.chunk.type === "finish")).toHaveLength(1);
        expect(events.filter(event => event.chunk.type === "start")).toHaveLength(1);
      } finally { await h.close(); await client?.quit(); }
    });
    it("discards an uncommitted FIRST model answer, then retries publication of canonical SECOND", async () => {
      const client = backend === "redis" ? await redisClient() : undefined;
      const broker = client ? new RedisStreamBroker({ client, namespace: randomUUID(), tenantId: "publication" })
        : new InMemoryStreamBroker();
      let modelCalls = 0, injected = false, finished = 0;
      const agent = new DurableAgent({
        name: `canonical_${backend}`, historyStore: new InMemoryHistoryStore(),
        model: scriptedModel(() => text(++modelCalls === 1 ? "FIRST" : "SECOND")),
        onStepFinish: () => { if (++finished === 1) throw new Error("Model attempt did not commit"); },
        modelRetryPolicy: new RetryPolicy({ maxNumberOfAttempts: 2, firstRetryIntervalInMilliseconds: 1 }),
        streamSubscriber: broker, streamPublisher: { async publish(event) {
          await broker.publish(event);
          if (!injected && event.chunk.type === "text-end") { injected = true; throw new Error("Publication interrupted"); }
        } },
      });
      const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
      try {
        const handle = await agent.client(h.client).start("answer"), result = await handle.waitForResult();
        let last: UIMessage | undefined;
        for await (const message of readUIMessageStream({ stream: handle.toUIMessageStream({ cursor: 2 }), terminateOnError: true })) last = message;
        expect(result.text).toBe("SECOND");
        expect(last!.parts.filter(part => part.type === "text").map(part => part.text).join("")).toBe("SECOND");
        expect(modelCalls).toBe(2);
        const events = await broker.read(handle.instanceId, 0);
        expect(events.filter(event => event.chunk.type === "finish")).toHaveLength(1);
        expect(events.some(event => event.chunk.type === "text-delta" && event.chunk.delta.includes("FIRST"))).toBe(false);
      } finally { await h.close(); await client?.quit(); }
    });
  });
}
it("replays a legacy model completion without inserting a projection task into its recorded history", async () => {
  const h = createInMemoryHarness(), broker = new InMemoryStreamBroker();
  const agent = new DurableAgent({
    name: "legacy_projection", streamPublisher: broker, streamSubscriber: broker, decisionStore: new InMemoryDecisionStore(),
    model: scriptedModel(p => toolValues(p).length ? text("new step") : calls({ name: "act", id: "act", input: {} })),
    tools: { act: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => "done" }) },
  });
  const register = h.worker.addNamedActivity.bind(h.worker);
  const registration = vi.spyOn(h.worker, "addNamedActivity").mockImplementation((name, activity) =>
    register(name, name.endsWith("__model_step") ? async (ctx, input) => {
      const result = await activity(ctx, input) as ModelTurn;
      const { committedProjectionId: _marker, ...legacy } = result;
      return legacy;
    } : activity));
  agent.register(h.worker); registration.mockRestore(); await h.worker.start();
  const replacement = new InMemoryWorker(h.hub); agent.register(replacement);
  try {
    const handle = await agent.client(h.client).start("legacy");
    await handle.waitForApprovalOrCompletion();
    expect(h.worker.executedActivities.some(activity => activity.name.endsWith("__project_model"))).toBe(false);
    await h.worker.stop(); await replacement.start();
    const gate = (await handle.pendingDecision())!;
    await handle.approvePending({ approvalToken: gate.approvalToken, approved: true });
    expect((await handle.waitForResult()).text).toBe("new step");
    expect(replacement.executedActivities.filter(activity => activity.name.endsWith("__project_model"))).toHaveLength(1);
  } finally { await replacement.stop(); await h.close(); }
});
