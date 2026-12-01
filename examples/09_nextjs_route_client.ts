import { createHash } from "node:crypto";
import { createDurableClient, traceContextFromHeaders, assertJsonPostRequest, readJsonBody,
  bindRunReceipt, DurableRequestError, type DTSClient } from "ai-sdk-azure-durable-task/client";
import type { HistoryStore } from "ai-sdk-azure-durable-task/client";

export interface TrustedSession { tenantId: string }
// Route factory: the application supplies its trusted server-side session provider.
export function createRunRoute(sdk: DTSClient, authenticate: (request: Request) => Promise<TrustedSession | undefined>,
  options: { origin: string; receiptStore: Pick<HistoryStore, "put"> }) {
  const client = createDurableClient<{ tenantId: string }>(sdk, { name: "route_example", version: "v1" });
  return async function POST(request: Request): Promise<Response> {
    try {
      const session = await authenticate(request);
      if (!session) return Response.json({ code: "unauthenticated" }, { status: 401 });
      assertJsonPostRequest(request, options.origin);
      const key = request.headers.get("idempotency-key");
      if (!key || key.length > 200) return Response.json({ code: "idempotency_key_required" }, { status: 400 });
      const body = await readJsonBody(request);
      if (!body || typeof body !== "object" || !("prompt" in body) || typeof body.prompt !== "string"
        || !body.prompt.trim() || body.prompt.length > 16000 || Object.keys(body).length !== 1) {
        return Response.json({ code: "invalid_prompt" }, { status: 400 });
      }
      const instanceId = createHash("sha256").update(JSON.stringify([session.tenantId, key])).digest("hex");
      await bindRunReceipt(options.receiptStore, instanceId, body.prompt);
      const handle = await client.start(body.prompt, {
        instanceId, reuseExisting: true, depsInput: { tenantId: session.tenantId }, traceContext: traceContextFromHeaders(request.headers),
      });
      return Response.json({ instanceId: handle.instanceId }, { status: 202 });
    } catch (error) {
      if (error instanceof DurableRequestError) return Response.json({ code: error.code, message: error.message }, { status: error.status });
      throw error;
    }
  };
}
// Next.js: export const runtime = "nodejs"; export const POST = createRunRoute(sdk, auth, { origin, receiptStore });
// Full ownership, CSRF, immutable request receipts and typed decisions are application responsibilities.
// This is a route module, not a standalone worker program. Its runnable contract is
// tests/route-client.test.ts; running it directly intentionally starts no worker.
