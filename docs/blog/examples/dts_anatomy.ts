import assert from "node:assert/strict";
import { z } from "zod";
import { DurableAgent, ToolPolicy, durableTool } from "../../../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text } from "../../../src/testing/index.js";
import { toolValues } from "../../../examples/common.js";

const agent = new DurableAgent({
  name: "anatomy",
  model: scriptedModel(p => toolValues(p).length ? text(`Tool output: ${toolValues(p)[0]}`) : calls({ name: "quote", id: "quote-1", input: { pair: "EUR/USD" } })),
  tools: { quote: durableTool({ inputSchema: z.object({ pair: z.string() }), policy: new ToolPolicy(), execute: ({ pair }) => `${pair}=1.10` }) },
});
const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
try {
  const result = await agent.client(h.client).run("Quote EUR/USD");
  console.log("Real execution order:", h.worker.executedActivities.map(a => a.name));
  const history = h.hub.getHistoryEvents(result.instanceId);
  assert(history.some(e => e.hasTaskscheduled()));
  for (const event of history) console.log(JSON.stringify(event.toObject()));
  for await (const event of agent.client(h.client).reconnect(result.instanceId).stream()) console.log("checkpoint:", event);
} finally { await h.close(); }
