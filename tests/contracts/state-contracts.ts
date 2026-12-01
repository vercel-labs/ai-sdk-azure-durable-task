import { describe, expect, it } from "vitest";
import type { HistoryStore, MaybePromise } from "../../src/history-types.js";
import type { StreamBroker } from "../../src/types.js";

export function historyStoreContract(name: string, create: () => MaybePromise<{ store: HistoryStore; close(): MaybePromise<void> }>): void {
  describe(`${name} HistoryStore contract`, () => {
    it("round trips detached immutable messages and encoded steps", async () => {
      const fixture = await create(), s = fixture.store;
      try {
        const messages = [{ role: "user" as const, content: "hello" }];
        await s.put("a", messages, ["step"]);
        messages[0]!.content = "mutated";
        expect(await s.get("a")).toEqual([{ role: "user", content: "hello" }]);
        const loaded = await s.get("a"); loaded.length = 0;
        expect(await s.get("a")).toHaveLength(1);
        expect(await s.getSteps("a")).toEqual(["step"]);
        await s.put("a", [{ role: "user", content: "hello" }], ["step"]);
        await expect(Promise.resolve().then(() => s.put("a", []))).rejects.toThrow("conflict");
        await expect(Promise.resolve().then(() => s.get("missing"))).rejects.toThrow();
        await expect(Promise.resolve().then(() => s.getSteps("missing"))).rejects.toThrow();
      } finally { await fixture.close(); }
    });
    it("initializes heads once, compares expected heads and accepts idempotent commits", async () => {
      const fixture = await create(), s = fixture.store;
      try {
        expect(await s.head("thread")).toBeUndefined();
        await s.put("a", []); await s.put("b", []); await s.put("c", []);
        await s.commitHead("thread", undefined, "a");
        const results = await Promise.allSettled(["b", "c"].map(key => Promise.resolve().then(() => s.commitHead("thread", "a", key))));
        expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
        const head = await s.head("thread");
        expect(["b", "c"]).toContain(head);
        await s.commitHead("thread", undefined, head!);
        await expect(Promise.resolve().then(() => s.commitHead("thread", "a", "a"))).rejects.toThrow("conflict");
        expect(await s.head("another")).toBeUndefined();
      } finally { await fixture.close(); }
    });
  });
}
export function streamBrokerContract(name: string, create: () => MaybePromise<{ broker: StreamBroker; close(): MaybePromise<void> }>): void {
  describe(`${name} StreamBroker contract`, () => {
    it("orders per-instance events, detaches reads and deduplicates logical publication", async () => {
      const fixture = await create(), broker = fixture.broker;
      try {
        const event = { instanceId: "a", step: 0, generation: 0, chunk: { type: "start" as const, messageId: "a" } };
        await broker.publish({ ...event, eventId: "start" });
        await broker.publish({ ...event, eventId: "start" });
        await broker.publish({ ...event, chunk: { type: "finish" } });
        event.chunk.messageId = "changed after publishing";
        expect((await broker.read("a", 0))[0]!.chunk).toMatchObject({ messageId: "a" });
        await expect(Promise.resolve().then(() => broker.read("a", -1))).rejects.toThrow("cursor");
        await expect(Promise.resolve().then(() => broker.readPage?.("a", -1))).rejects.toThrow("cursor");
        await expect(Promise.resolve().then(() => broker.trim("a", -1))).rejects.toThrow("cursor");
        expect((await broker.read("a", 0)).map(e => e.cursor)).toEqual([1, 2]);
        expect(await broker.read("b", 0)).toEqual([]);
        const read = await broker.read("a", 0); read[0]!.step = 100;
        expect((await broker.read("a", 0))[0]!.step).toBe(0);
        expect((await broker.read("a", 1)).map(e => e.cursor)).toEqual([2]);
      } finally { await fixture.close(); }
    });
    it("reports retention gaps, including empty logs, without resetting sequence numbers", async () => {
      const fixture = await create(), broker = fixture.broker;
      try {
        for (let i = 0; i < 3; i++) await broker.publish({ instanceId: "a", step: i, generation: 0, chunk: { type: "start-step" } });
        await broker.trim("a", 2);
        expect(await broker.readPage?.("a", 0)).toMatchObject({ lastCursor: 3, gap: { requestedCursor: 0, firstAvailableCursor: 3 } });
        await broker.trim("a", 3);
        expect(await broker.readPage?.("a", 0)).toMatchObject({ lastCursor: 3, gap: { firstAvailableCursor: 4 }, events: [] });
        await broker.publish({ instanceId: "a", step: 4, generation: 0, chunk: { type: "finish-step" } });
        expect((await broker.read("a", 3))[0]!.cursor).toBe(4);
      } finally { await fixture.close(); }
    });
  });
}
