import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import { DurableAgent } from "../src/index.js";
import { scriptedModel, calls, text } from "../src/testing/index.js";
import { runtime, runMain, toolValues } from "./common.js";

export async function main() {
  const agent = new DurableAgent({
    name: "support_hitl",
    model: scriptedModel(p => toolValues(p).length ? text(`Ticket closed: ${toolValues(p)[0]}`) : calls({ name: "credit", input: { amount: 350 }, id: "credit-1" })),
    tools: { credit: tool({ inputSchema: z.object({ amount: z.number() }), needsApproval: ({ amount }) => amount > 100, execute: ({ amount }) => `Issued $${amount}` }) },
  });
  const r = await runtime([agent]);
  try {
    const handle = await agent.client(r.client).start("Credit for outage");
    const pending = await handle.waitForApprovalOrCompletion();
    assert("toolCallId" in pending);
    console.log("[03_support_hitl_agent] parked", pending.toolCallId, pending.argsPreview);
    await handle.approve(pending.toolCallId, true, { approvalToken: pending.approvalToken });
    const result = await handle.waitForResult();
    assert.equal(result.text, "Ticket closed: Issued $350");
    const events = [];
    for await (const event of handle.stream({ cursor: 0 })) events.push(event.kind);
    assert(events.includes("approval_resolved"));
    console.log("[03_support_hitl_agent]", result.text, events);
    return result;
  } finally { await r.close(); }
}
await runMain(import.meta.url, main);
