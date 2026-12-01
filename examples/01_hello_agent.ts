import assert from "node:assert/strict";
import { Output } from "ai";
import { z } from "zod";
import { attachDurability, durableTool } from "../src/index.js";
import { scriptedModel, text, calls } from "../src/testing/index.js";
import { runtime, runMain, toolValues } from "./common.js";

export async function main() {
  const agent = attachDurability({
    name: "hello_support", output: Output.object({ schema: z.object({ customerId: z.string(), tier: z.string() }) }),
    model: scriptedModel(p => toolValues(p).length ? text('{"customerId":"cust-42","tier":"Enterprise-Gold"}') : calls({ name: "tier", id: "tier-1", input: {} })),
    depsFactory: (customerId: string) => ({ customerId, tier: "Enterprise-Gold" }),
    tools: { tier: durableTool<{}, string, { customerId: string; tier: string }>({
      inputSchema: z.object({}), execute: (_input, { deps }) => `${deps.customerId}: ${deps.tier}`,
    }) },
  });
  const r = await runtime([agent]);
  try {
    const result = await agent.client(r.client).run("Refund eligibility?", { depsInput: "cust-42" });
    assert.deepEqual(result.output, { customerId: "cust-42", tier: "Enterprise-Gold" });
    console.log("[01_hello_agent]", JSON.stringify({ instanceId: result.instanceId, output: result.output }));
    return result;
  } finally { await r.close(); }
}
await runMain(import.meta.url, main);
