import { expect, it } from "vitest";
import { DurableAgent, createDurableClient, validateAgentConfig } from "../src/index.js";
import { createInMemoryHarness, scriptedModel, text } from "../src/testing/index.js";

it.each(["prepareCall", "abortSignal", "experimental_repairToolCall"])(
  "rejects unsupported native %s with an actionable migration diagnostic", field => {
    expect(() => validateAgentConfig({ [field]: true })).toThrow(`Unsupported native ${field}`);
    expect(() => validateAgentConfig({ [field]: true })).toThrow("Only tools are extracted");
  },
);
it("accepts native retry counts and rejects invalid counts", () => {
  expect(() => validateAgentConfig({ maxRetries: 2 })).not.toThrow();
  expect(() => validateAgentConfig({ maxRetries: -1 })).toThrow("non-negative safe integer");
});
it("runs and hydrates through a provider-free client contract", async () => {
  const agent = new DurableAgent({ name: "client_only", model: scriptedModel(() => text("client contract")) });
  const h = createInMemoryHarness(); agent.register(h.worker); await h.worker.start();
  try {
    const client = createDurableClient(h.client, { name: "client_only" });
    expect((await client.run("hello")).output).toBe("client contract");
  } finally { await h.close(); }
});
