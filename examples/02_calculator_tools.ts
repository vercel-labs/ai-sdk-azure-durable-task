import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import { DurableAgent, durableTool, ToolPolicy, ToolExecution, LocalToolMode } from "../src/index.js";
import { scriptedModel, text, calls } from "../src/testing/index.js";
import { runtime, runMain, toolValues } from "./common.js";

export async function main() {
  const agent = new DurableAgent({
    name: "calculator", maxConcurrency: 2,
    model: scriptedModel(p => toolValues(p).length ? text(toolValues(p).join(", ")) : calls(
      { name: "fx", input: { pair: "EUR/USD" }, id: "fx-1" },
      { name: "fx", input: { pair: "GBP/USD" }, id: "fx-2" },
      { name: "format", input: { amount: 1250.5 }, id: "fmt-1" })),
    tools: {
      fx: tool({ inputSchema: z.object({ pair: z.enum(["EUR/USD", "GBP/USD"]) }), execute: ({ pair }) => pair === "EUR/USD" ? 1.10 : 1.28 }),
      format: durableTool({ inputSchema: z.object({ amount: z.number() }), execute: ({ amount }) => `$${amount.toFixed(2)}`,
        policy: new ToolPolicy({ execution: ToolExecution.LOCAL, localMode: LocalToolMode.ORCHESTRATOR_INLINE }) }),
    },
  });
  const r = await runtime([agent]);
  try {
    const result = await agent.client(r.client).run("Convert currencies");
    assert.equal(result.text, "1.1, 1.28, $1250.50");
    if (r.hub) assert(!r.hub.getHistoryEvents(result.instanceId).some(e => e.getTaskscheduled()?.getName().endsWith("__tool__format")));
    console.log("[02_calculator_tools]", result.text);
    return result;
  } finally { await r.close(); }
}
await runMain(import.meta.url, main);
