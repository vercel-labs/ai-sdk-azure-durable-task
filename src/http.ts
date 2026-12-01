import type { HistoryStore } from "./history-types.js";

export class DurableRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = "DurableRequestError"; }
}
export function assertJsonPostRequest(request: Request, expectedOrigin: string): void {
  if (request.method !== "POST") throw new DurableRequestError(405, "method_not_allowed", "Use POST");
  if (request.headers.get("origin") !== expectedOrigin) throw new DurableRequestError(403, "invalid_origin", "Same-origin POST required");
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new DurableRequestError(415, "invalid_content_type", "Use application/json");
  }
}
export async function readJsonBody(request: Request): Promise<unknown> {
  const limit = 64 * 1024;
  if (Number(request.headers.get("content-length")) > limit) {
    await request.body?.cancel();
    throw new DurableRequestError(413, "body_too_large", "Maximum request body is 64 KB");
  }
  if (!request.body) throw new DurableRequestError(400, "invalid_json", "Malformed JSON body");
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, raw = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new DurableRequestError(413, "body_too_large", "Maximum request body is 64 KB");
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  } finally { reader.releaseLock(); }
  try { return JSON.parse(raw) as unknown; }
  catch (error) {
    if (error instanceof SyntaxError) throw new DurableRequestError(400, "invalid_json", "Malformed JSON body");
    throw error;
  }
}
export async function bindRunReceipt(store: Pick<HistoryStore, "put">, instanceId: string, prompt: string): Promise<void> {
  try { await store.put(`request:${instanceId}`, [{ role: "user", content: prompt }]); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith("History conflict")) {
      throw new DurableRequestError(409, "idempotency_conflict", "This key was already bound to a different prompt");
    }
    throw error;
  }
}
