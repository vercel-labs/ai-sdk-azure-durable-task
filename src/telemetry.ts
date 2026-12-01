import { context, trace, createTraceState } from "@opentelemetry/api";
export interface TraceContext { traceparent: string; tracestate?: string }
export class InvalidTraceContextError extends Error {
  constructor() { super("Invalid W3C trace context; supply a version-00 traceparent and valid tracestate."); this.name = "InvalidTraceContextError"; }
}
export function validateTraceContext(value: TraceContext | undefined): void {
  if (!value) return;
  if (!/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/.test(value.traceparent)
    || value.traceparent.slice(3, 35) === "0".repeat(32) || value.traceparent.slice(36, 52) === "0".repeat(16)) throw new InvalidTraceContextError();
  if (value.tracestate !== undefined) {
    const entries = value.tracestate.split(",");
    const keys = new Set<string>();
    if (!value.tracestate || value.tracestate.length > 512 || entries.length > 32) throw new InvalidTraceContextError();
    for (const entry of entries) {
      const member = entry.trim();
      if (!/^[a-z0-9][_0-9a-z*/-]*(?:@[a-z0-9][_0-9a-z*/-]*)?=[\x20-\x2b\x2d-\x3c\x3e-\x7e]+$/.test(member)) throw new InvalidTraceContextError();
      const key = member.split("=")[0]!;
      if (key.length > 256 || keys.has(key) || member.endsWith(" ")) throw new InvalidTraceContextError();
      keys.add(key);
    }
  }
}
export function traceContextFromHeaders(headers: Pick<Headers, "get">): TraceContext | undefined {
  const traceparent = headers.get("traceparent"), tracestate = headers.get("tracestate");
  if (!traceparent) { if (tracestate) throw new InvalidTraceContextError(); return; }
  const result = { traceparent, ...(tracestate ? { tracestate } : {}) };
  validateTraceContext(result); return result;
}
export function withTraceContext<R>(value: TraceContext | undefined, callback: () => R): R {
  if (!value) return callback();
  validateTraceContext(value);
  const extracted = trace.setSpanContext(context.active(), {
    traceId: value.traceparent.slice(3, 35), spanId: value.traceparent.slice(36, 52),
    traceFlags: Number.parseInt(value.traceparent.slice(53), 16), isRemote: true,
    traceState: value.tracestate ? createTraceState(value.tracestate) : undefined,
  });
  return context.with(extracted, callback);
}
