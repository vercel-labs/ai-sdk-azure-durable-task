import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DurableAgent, durableTool, ToolPolicy, RetryPolicy } from "../src/index.js";
import { scriptedModel, text, calls } from "../src/testing/index.js";
import { runtime, runMain, toolValues } from "./common.js";

export async function main() {
  const bookings = new Map<string, string>();
  let carAttempts = 0;
  const policy = new ToolPolicy({ retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 3, firstRetryIntervalInMilliseconds: 10 }) });
  function booking(kind: string) {
    return durableTool({
      inputSchema: z.object({ destination: z.string() }), policy,
      execute: ({ destination }, { durable }) => {
        if (kind === "CAR" && ++carAttempts === 1) throw new Error("Transient car API outage");
        const existing = bookings.get(durable.idempotencyKey);
        if (existing) return existing;
        const value = `${kind}-${destination}`;
        bookings.set(durable.idempotencyKey, value); return value;
      },
    });
  }
  const agent = new DurableAgent({
    name: "vacation", maxConcurrency: 3,
    model: scriptedModel(p => toolValues(p).length ? text(`Trip confirmed: ${toolValues(p).join(", ")}`) : calls(
      { name: "flight", id: "flight-1", input: { destination: "Kyoto" } },
      { name: "hotel", id: "hotel-1", input: { destination: "Kyoto" } },
      { name: "car", id: "car-1", input: { destination: "Kyoto" } })),
    tools: { flight: booking("FLIGHT"), hotel: booking("HOTEL"), car: booking("CAR") },
  });
  const r = await runtime([agent]);
  try {
    const api = agent.client(r.client);
    const instanceId = `vacation-${randomUUID()}`;
    const result = await (await api.start("Book Kyoto", { instanceId, reuseExisting: true })).waitForResult();
    const retry = await (await api.start("Book Kyoto", { instanceId, reuseExisting: true })).waitForResult();
    assert.equal(result.text, retry.text);
    assert.equal(bookings.size, 3); assert.equal(carAttempts, 2);
    console.log("[05_vacation_booking]", result.text, `ledger=${bookings.size}, carAttempts=${carAttempts}`);
    return result;
  } finally { await r.close(); }
}
await runMain(import.meta.url, main);
