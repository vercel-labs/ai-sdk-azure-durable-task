import assert from "node:assert/strict";
import { createDurableClient } from "ai-sdk-azure-durable-task/client";
import { DurableAgent } from "ai-sdk-azure-durable-task/worker";
import { createInMemoryHarness, scriptedModel, text } from "ai-sdk-azure-durable-task/testing";
import { SqliteHistoryStore } from "ai-sdk-azure-durable-task/stores/sqlite";
assert.equal(typeof SqliteHistoryStore, "function"); // Do not instantiate/load SQLite.
const agent = new DurableAgent({ name: "built_consumer", model: scriptedModel(() => text("dist works")) });
const h = createInMemoryHarness();
agent.register(h.worker); await h.worker.start();
try {
  const client = createDurableClient(h.client, { name: "built_consumer" });
  assert.equal((await client.run("hello")).output, "dist works");
} finally { await h.close(); }
console.log("Built package consumer passed.");
