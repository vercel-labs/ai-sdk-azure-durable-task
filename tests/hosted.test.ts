import { describe, expect, it } from "vitest";
import { OrchestrationStatus } from "@microsoft/durabletask-js";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tool } from "ai";
import { z } from "zod";
import { DurableAgent, SqliteHistoryStore, type AgentConfig, type WorkerRegistration } from "../src/index.js";
import { PostgresHistoryStore } from "../src/stores/postgres.js";
import { scriptedModel, text, calls } from "../src/testing/index.js";
import { toolValues } from "../examples/common.js";
import { liveRuntime, testDirectory } from "./live-dts.js";
import { postgresPool } from "./helpers/live-clients.js";

const endpoint = process.env.DTS_ENDPOINT || process.env.DTS_HOSTED_ENDPOINT;
const enabled = Boolean(endpoint);
if (!enabled) console.info("SKIP hosted acceptance: DTS_ENDPOINT / DTS_HOSTED_ENDPOINT is not configured. No Azure claims.");
async function hosted(registration: { register<W extends WorkerRegistration>(worker: W): W }) {
  if (new URL(endpoint!).protocol !== "https:") throw new Error("Hosted tests require HTTPS");
  const hub = process.env.DTS_HOSTED_TASKHUB ?? process.env.DTS_TASKHUB ?? "vercel-ai";
  return liveRuntime([registration], { endpoint: endpoint!, taskhub: hub });
}
describe.skipIf(!enabled).sequential("opt-in hosted Azure DTS acceptance (scripted AI provider)", () => {
  it("starts, parks, replaces a worker, hydrates reopened SQLite, approves with a token, and terminates", async () => {
    const directory = testDirectory("vercel-hosted");
    const filename = join(directory, "history.db");
    const firstStore = new SqliteHistoryStore(filename);
    let effects = 0;
    const base: AgentConfig = {
      name: `hosted_${randomUUID().replaceAll("-", "")}`, historyStore: firstStore,
      model: scriptedModel(p => toolValues(p).length ? text("hosted complete") : calls({ name: "work", id: "work", input: {} })),
      tools: { work: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => ++effects }) },
    };
    const firstAgent = new DurableAgent(base), first = await hosted(firstAgent);
    let id: string;
    try {
      const handle = await firstAgent.client(first.client).start("go");
      id = handle.instanceId; await handle.waitForApprovalOrCompletion();
    } finally { await first.close(); firstStore.close(); }
    const reopened = new SqliteHistoryStore(filename), replacement = new DurableAgent({ ...base, historyStore: reopened });
    const second = await hosted(replacement);
    try {
      const client = replacement.client(second.client), handle = client.reconnect(id!);
      const pending = await handle.pendingApproval();
      expect(pending?.approvalToken).toBeTruthy();
      await handle.approve("work", true, { approvalToken: pending!.approvalToken });
      const result = await handle.waitForResult(120);
      expect(result.text).toBe("hosted complete");
      expect(result.messages.length).toBeGreaterThan(2);
      expect(effects).toBe(1);
      const stopped = await client.start("stop");
      await stopped.waitForApprovalOrCompletion(120);
      await client.terminate(stopped.instanceId, "hosted acceptance cleanup");
      const state = await second.client.waitForOrchestrationCompletion(stopped.instanceId, true, 120);
      expect(state?.runtimeStatus).toBe(OrchestrationStatus.TERMINATED);
      expect(effects).toBe(1);
    } finally { await second.close(); reopened.close(); await rm(directory, { recursive: true }); }
  }, 300_000);
  it.skipIf(!process.env.DATABASE_URL)("hydrates a Postgres pointer-only result through the hosted scheduler", async () => {
    const pool = await postgresPool();
    const store = new PostgresHistoryStore({ pool, namespace: randomUUID(), tenantId: "hosted-test" });
    const agent = new DurableAgent({ name: `hosted_pg_${randomUUID().replaceAll("-", "")}`, historyStore: store, model: scriptedModel(() => text("postgres hosted")) });
    const env = await hosted(agent);
    try {
      const handle = await agent.client(env.client).start("hello", { threadId: randomUUID() });
      const result = await handle.waitForResult(120);
      expect(result.messages).toEqual(expect.arrayContaining([{ role: "user", content: "hello" }]));
      expect(result.text).toBe("postgres hosted");
      const state = await env.client.getOrchestrationState(handle.instanceId, true);
      expect(state?.serializedOutput).toContain("__history_ref__");
    } finally { await env.close(); await pool.end(); }
  }, 180_000);
});
