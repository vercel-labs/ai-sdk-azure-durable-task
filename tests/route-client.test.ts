import { expect, it } from "vitest";
import { DurableAgent, InMemoryHistoryStore } from "../src/index.js";
import { createInMemoryHarness, scriptedModel, text } from "../src/testing/index.js";
import { createRunRoute } from "../examples/09_nextjs_route_client.js";
it("runs the provider-free route example through the built client-only subpath", async () => {
  const h = createInMemoryHarness();
  const agent = new DurableAgent({ name: "route_example", model: scriptedModel(() => text("route complete")) });
  agent.register(h.worker); await h.worker.start();
  try {
    const request = () => new Request("http://localhost/api/runs", {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "one", origin: "http://localhost" }, body: JSON.stringify({ prompt: "hello" }),
    });
    const options = { origin: "http://localhost", receiptStore: new InMemoryHistoryStore() };
    expect((await createRunRoute(h.client, async () => undefined, options)(request())).status).toBe(401);
    const post = createRunRoute(h.client, async () => ({ tenantId: "trusted-tenant" }), options);
    const response = await post(request()), second = await post(request());
    expect(response.status).toBe(202);
    const { instanceId } = await response.json() as { instanceId: string };
    expect(await second.json()).toEqual({ instanceId });
    expect((await agent.client(h.client).reconnect(instanceId).waitForResult()).text).toBe("route complete");
    const changed = request();
    expect((await post(new Request(changed, { body: JSON.stringify({ prompt: "changed" }) }))).status).toBe(409);
    expect((await post(new Request(request(), { body: "{" }))).status).toBe(400);
    expect((await post(new Request(request(), { body: JSON.stringify({ prompt: "a".repeat(70000) }) }))).status).toBe(413);
    const headers = new Headers(request().headers); headers.set("origin", "http://attacker.invalid");
    expect((await post(new Request(request(), { headers }))).status).toBe(403);
  } finally { await h.close(); }
});
