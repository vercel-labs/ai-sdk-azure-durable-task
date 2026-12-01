import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableAgent, SqliteHistoryStore, Limits } from "../src/index.js";
import { scriptedModel, text } from "../src/testing/index.js";
import { runtime, runMain, userText } from "./common.js";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "vercel-conversation-"));
  const store = new SqliteHistoryStore(join(dir, "chat.db"));
  const agent = new DurableAgent({
    name: "conversation", historyStore: store,
    limits: new Limits({ maxTurnsPerGeneration: 4 }),
    model: scriptedModel(p => text(`Turn ${userText(p).length}: ${userText(p).at(-1)}`)),
  });
  const r = await runtime([agent]);
  try {
    const handle = await agent.client(r.client).runSession("Fact #1", { threadId: `conversation-${randomUUID()}` });
    // Buffer turns rapidly: saveEvents=true must carry them across two rollovers.
    for (let turn = 2; turn <= 10; turn++) await handle.send(`Fact #${turn}`);
    await handle.finish();
    const result = await handle.waitForResult();
    assert.equal(result.messages.length, 20); assert.equal(result.text, "Turn 10: Fact #10");
    assert.equal(result.generation, 2);
    if (r.hub) {
      for (const event of r.hub.getHistoryEvents(result.instanceId)) {
        if (event.getTaskscheduled()?.getName().endsWith("__model_step")) {
          const data = event.getTaskscheduled()!.getInput()!.getValue();
          assert(data.includes("__history_ref__")); assert(!data.includes('"role"'));
        }
      }
    }
    console.log("[06_multi_turn_conversation_store]", JSON.stringify({ messages: result.messages.length, generation: result.generation, text: result.text }));
    return result;
  } finally { await r.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
}
await runMain(import.meta.url, main);
