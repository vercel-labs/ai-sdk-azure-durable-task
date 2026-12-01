import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { NoOpLogger } from "@microsoft/durabletask-js";
import { createWorker, type WorkerOptions } from "../src/worker.js";
import { PostgresHistoryStore, PostgresDecisionStore } from "../src/stores/postgres.js";
import { RedisStreamBroker } from "../src/streaming/redis.js";
import { postgresPool, redisClient } from "./helpers/live-clients.js";

function options(probes: WorkerOptions["probes"]): WorkerOptions {
  const emulator = process.env.DTS_EMULATOR ?? "127.0.0.1:18080";
  return { endpoint: emulator.includes("://") ? emulator : `http://${emulator}`, taskhub: process.env.DTS_TASKHUB ?? "vercel-ai",
    credential: null, port: 0, host: "127.0.0.1", logger: new NoOpLogger(),
    register(builder) { builder.addNamedOrchestrator(`readiness_${randomUUID()}`, async function* () { return null; }); }, probes };
}
it("rejects readiness deadlines longer than two seconds", () => {
  expect(() => createWorker({ ...options({}), readinessTimeoutMs: 2001 })).toThrow("1-2000");
});
if (!process.env.DTS_EMULATOR) console.info("SKIP live worker readiness: DTS_EMULATOR is not configured.");
describe.skipIf(!process.env.DTS_EMULATOR)("bounded worker readiness", () => {
  it("fails closed on dependency loss, recovers, and bounds single-flight hanging probes without leaking errors", async () => {
    let failed = "", hanging = false, calls = 0, release: (() => void) | undefined;
    const probes = Object.fromEntries(["history", "decisions", "streaming"].map(name => [name, async () => {
      if (failed === name) throw new Error("private exception with database credentials");
      if (name === "streaming" && hanging) { calls++; await new Promise<void>(resolve => { release = resolve; }); }
    }]));
    const service = createWorker(options(probes));
    try {
      await service.start();
      const base = `http://127.0.0.1:${service.address()!.port}`;
      for (const name of ["history", "decisions", "streaming"]) {
        failed = name;
        const response = await fetch(`${base}/ready`);
        expect(response.status).toBe(503);
        expect(await response.text()).toBe("dependency unavailable");
        expect((await fetch(`${base}/health`)).status).toBe(200);
        failed = "";
        expect((await fetch(`${base}/ready`)).status).toBe(200);
      }
      hanging = true;
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = Date.now();
        expect((await fetch(`${base}/ready`)).status).toBe(503);
        expect(Date.now() - before).toBeLessThanOrEqual(2000);
      }
      expect(calls).toBe(1);
      hanging = false; release!();
      expect((await fetch(`${base}/ready`)).status).toBe(200);
    } finally { release?.(); await service.stop(); }
  }, 20_000);
  for (const Store of [PostgresHistoryStore, PostgresDecisionStore]) {
    it.skipIf(!process.env.DATABASE_URL)(`observes ${Store.name} loss after startup`, async () => {
      const pool = await postgresPool();
      const store = new Store({ pool, namespace: randomUUID(), tenantId: "readiness" });
      const service = createWorker({ ...options({ store: () => store.probe() }), initialize: () => store.initialize() });
      let closed = false;
      try {
        await service.start();
        const url = `http://127.0.0.1:${service.address()!.port}/ready`;
        expect((await fetch(url)).status).toBe(200);
        await pool.end(); closed = true;
        const response = await fetch(url);
        expect(response.status).toBe(503); expect(await response.text()).toBe("dependency unavailable");
      } finally { await service.stop(); if (!closed) await pool.end(); }
    }, 20_000);
  }
  it.skipIf(!process.env.REDIS_URL)("observes Redis connection loss after startup", async () => {
    const client = await redisClient();
    const broker = new RedisStreamBroker({ client, namespace: randomUUID(), tenantId: "readiness" });
    const service = createWorker(options({ streaming: () => broker.probe() }));
    try {
      await service.start();
      const url = `http://127.0.0.1:${service.address()!.port}/ready`;
      expect((await fetch(url)).status).toBe(200);
      await client.quit();
      const response = await fetch(url);
      expect(response.status).toBe(503); expect(await response.text()).toBe("dependency unavailable");
    } finally { await service.stop(); }
  }, 20_000);
});
