import assert from "node:assert/strict";
import { tool } from "ai";
import { z } from "zod";
import { DurableAgent } from "../src/index.js";
import { scriptedModel, calls, text } from "../src/testing/index.js";
import { runtime, runMain, toolValues } from "./common.js";

function config(version: string) {
  return {
    name: "payout_versioned", version,
    model: scriptedModel(p => toolValues(p).length ? text(`[${version}] ${toolValues(p)[0]}`) : calls({ name: "payout", id: "payout-1", input: { amount: 200 } })),
    tools: { payout: tool({ inputSchema: z.object({ amount: z.number() }), needsApproval: true, execute: ({ amount }) => `payout-${version}:$${amount}` }) },
  };
}
export async function main() {
  const agent = new DurableAgent({
    ...config("v2"), previousVersions: { v1: config("v1") },
    migrations: { "v1->v2": ({ state, payload }) => {
      const uplift = z.object({ uplift: z.number() }).parse(payload).uplift;
      assert(state.pendingTurn?.calls[0]);
      state.pendingTurn.calls[0].input = { amount: 200 + uplift };
      return state;
    } },
  });
  const r = await runtime([agent]);
  try {
    const api = agent.client(r.client);
    const drain = await api.start("Payout A", { version: "v1" });
    const upgrade = await api.start("Payout B", { version: "v1" });
    assert("toolCallId" in await drain.waitForApprovalOrCompletion());
    assert("toolCallId" in await upgrade.waitForApprovalOrCompletion());
    await drain.approve("payout-1", true);
    const drained = await drain.waitForResult();
    await upgrade.upgrade("v2", { uplift: 75 });
    // Wait for the new generation before authorizing the changed amount.
    const deadline = Date.now() + 30000;
    while ((await upgrade.customStatus())?.generation !== 1) {
      if (Date.now() > deadline) throw new Error("Upgrade rollover timed out");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert("toolCallId" in await upgrade.waitForApprovalOrCompletion());
    await upgrade.approve("payout-1", true);
    const upgraded = await upgrade.waitForResult();
    assert.equal(drained.text, "[v1] payout-v1:$200");
    assert.equal(upgraded.text, "[v2] payout-v2:$275");
    console.log("[07_versioning_and_migration]", drained.text, "->", upgraded.text);
    return { drained, upgraded };
  } finally { await r.close(); }
}
await runMain(import.meta.url, main);
