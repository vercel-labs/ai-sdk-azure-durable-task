import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { InMemoryHistoryStore, FileHistoryStore, SqliteHistoryStore } from "../src/history.js";
import { InMemoryStreamBroker } from "../src/streaming.js";
import { PostgresHistoryStore, PostgresDecisionStore } from "../src/stores/postgres.js";
import { InMemoryDecisionStore, type DecisionStore } from "../src/decisions.js";
import { RedisStreamBroker } from "../src/streaming/redis.js";
import { historyStoreContract, streamBrokerContract } from "./contracts/state-contracts.js";
import { postgresPool, redisClient } from "./helpers/live-clients.js";

historyStoreContract("memory", () => {
  const store = new InMemoryHistoryStore(); return { store, close: () => store.close() };
});
for (const [name, file] of [["file", true], ["sqlite", false]] as const) {
  historyStoreContract(name, async () => {
    const directory = await mkdtemp(join(tmpdir(), "vercel-store-contract-"));
    const store = file ? new FileHistoryStore(directory) : new SqliteHistoryStore(join(directory, "history.db"));
    return { store, close: async () => { store.close(); await rm(directory, { recursive: true }); } };
  });
}
streamBrokerContract("memory", () => ({ broker: new InMemoryStreamBroker(), close() {} }));
const decisionContract = async (store: DecisionStore): Promise<void> => {
  const pending = { instanceId: "i", approvalToken: "t", kind: "approval" as const, version: "v1", generation: 0, step: 0,
    toolCallId: "call", toolName: "tool", input: { full: "payload" } };
  await store.put(pending); await store.put(pending);
  expect(await store.get("i", "t")).toEqual(pending);
  expect(await store.get("other", "t")).toBeUndefined();
  const claims = await Promise.all(Array.from({ length: 8 }, () => store.record("i", { approvalToken: "t", approved: true, actorSubject: "reviewer-one" })));
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(await store.receipt("i", "t")).toMatchObject({ delivered: false });
  await store.markDelivered("i", "t");
  expect(await store.record("i", { approvalToken: "t", approved: false, actorSubject: "reviewer-two" })).toBe(false);
  expect(await store.receipt("i", "t")).toMatchObject({ delivered: true, approved: true, actorSubject: "reviewer-one" });
};
it("memory DecisionStore contract", () => decisionContract(new InMemoryDecisionStore()));
if (!process.env.DATABASE_URL) console.info("SKIP Postgres contracts: DATABASE_URL is not configured.");
describe.skipIf(!process.env.DATABASE_URL)("Postgres opt-in live contracts", () => {
  it("Postgres DecisionStore contract", async () => {
    const pool = await postgresPool();
    const store = new PostgresDecisionStore({ pool, namespace: randomUUID(), tenantId: "contract" });
    try { await decisionContract(store); } finally { await pool.end(); }
  });
  historyStoreContract("postgres", async () => {
    const pool = await postgresPool();
    const store = new PostgresHistoryStore({ pool, namespace: randomUUID(), tenantId: "contract" });
    return { store, close: () => pool.end() };
  });
  it("isolates namespaces/tenants and trims only unpinned, unreferenced snapshots", async () => {
    const pool = await postgresPool();
    const options = { pool, namespace: randomUUID(), tenantId: "one" };
    const one = new PostgresHistoryStore(options), two = new PostgresHistoryStore({ ...options, tenantId: "two" });
    try {
      await one.put("head", []); await one.put("pinned", []); await one.put("expired", []);
      await one.commitHead("thread", undefined, "head");
      await expect(two.get("head")).rejects.toThrow("Missing");
      await two.put("head", [{ role: "user", content: "other tenant" }]);
      expect(await one.trim({ before: new Date(Date.now() + 1000), protectedKeys: ["pinned"] })).toBe(1);
      expect(await one.get("head")).toEqual([]);
      expect(await one.get("pinned")).toEqual([]);
      await expect(one.get("expired")).rejects.toThrow("Missing");
    } finally { await pool.end(); }
  });
});
if (!process.env.REDIS_URL) console.info("SKIP Redis contracts: REDIS_URL is not configured.");
describe.skipIf(!process.env.REDIS_URL)("Redis opt-in live contracts", () => {
  streamBrokerContract("redis", async () => {
    const client = await redisClient();
    const broker = new RedisStreamBroker({ client, namespace: randomUUID(), tenantId: "contract" });
    return { broker, close: async () => { await client.quit(); } };
  });
  it("isolates tenant streams and orders concurrent XADD operations", async () => {
    const client = await redisClient();
    const options = { client, namespace: randomUUID(), tenantId: "one", maxLength: 3 };
    const one = new RedisStreamBroker(options), two = new RedisStreamBroker({ ...options, tenantId: "two" });
    try {
      await Promise.all(Array.from({ length: 10 }, (_, step) => one.publish({ instanceId: "a", step, generation: 0, chunk: { type: "start-step" } })));
      expect((await one.read("a", 0)).map(event => event.cursor)).toEqual([8, 9, 10]);
      expect((await one.readPage("a", 0)).gap?.firstAvailableCursor).toBe(8);
      expect(await two.read("a", 0)).toEqual([]);
    } finally { await client.quit(); }
  });
});
