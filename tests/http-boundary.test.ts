import { expect, it } from "vitest";
import { readJsonBody, DurableRequestError } from "../src/http.js";

it("cancels an absent-length multi-chunk request as soon as the 64 KB cap is exceeded", async () => {
  let reads = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(32 * 1024).fill(32)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const request = new Request("http://localhost/api/runs", { method: "POST", body, duplex: "half" } as RequestInit);
  expect(request.headers.has("content-length")).toBe(false);
  await expect(readJsonBody(request)).rejects.toMatchObject({ status: 413, code: "body_too_large" } satisfies Partial<DurableRequestError>);
  expect(cancelled).toBe(true); expect(reads).toBe(3);
});
it("decodes split UTF-8 code points across chunks and maps malformed JSON to 400", async () => {
  const data = new TextEncoder().encode(JSON.stringify({ text: "\u20ac" }));
  const body = new ReadableStream({ start(controller) { for (const byte of data) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  expect(await readJsonBody(new Request("http://localhost", { method: "POST", body, duplex: "half" } as RequestInit))).toEqual({ text: "\u20ac" });
  await expect(readJsonBody(new Request("http://localhost", { method: "POST", body: "{" }))).rejects.toMatchObject({ status: 400 });
});
