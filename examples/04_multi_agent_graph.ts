import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Task } from "@microsoft/durabletask-js";
import { DurableAgent, durableGenerateText, type WorkerRegistration } from "../src/index.js";
import { scriptedModel, text, calls } from "../src/testing/index.js";
import { runtime, runMain, toolValues, userText } from "./common.js";

export async function main() {
  const researcher = new DurableAgent({ name: "researcher", model: scriptedModel(p => text(`Research: ${userText(p)[0]} - deterministic replay and checkpoints.`)) });
  const writer = new DurableAgent({
    name: "writer", tools: { research: researcher.asTool() },
    model: scriptedModel(p => toolValues(p).length ? text(`Article: ${toolValues(p)[0]}`) : calls({ name: "research", id: "delegate-1", input: { prompt: "Durable AI" } })),
  });
  const pipeline = {
    register<W extends WorkerRegistration>(worker: W): W {
      writer.register(worker);
      worker.addNamedActivity("pipeline__verify", (_ctx, article: string) => {
        assert(article.includes("checkpoints")); return `${article} (verified)`;
      });
      worker.addNamedOrchestrator("research_pipeline", async function* (ctx): AsyncGenerator<Task<unknown>, unknown, unknown> {
        const article = yield* durableGenerateText(ctx, { agent: writer, prompt: "Write an article" });
        return yield ctx.callActivity("pipeline__verify", article.text);
      });
      return worker;
    },
  };
  const r = await runtime([pipeline]);
  try {
    const id = await r.client.scheduleNewOrchestration("research_pipeline", {}, randomUUID());
    const state = await r.client.waitForOrchestrationCompletion(id, true, 60);
    assert(state); state.raiseIfFailed();
    assert(state.serializedOutput?.includes("(verified)"));
    if (r.hub) assert(r.hub.getHistoryEvents(id).some(e => e.hasTaskscheduled()));
    console.log("[04_multi_agent_graph]", state.serializedOutput);
    return state.serializedOutput;
  } finally { await r.close(); }
}
await runMain(import.meta.url, main);
