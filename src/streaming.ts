import type { StreamPublisher, StreamBroker, LiveStreamEvent, StreamPage } from "./types.js";
import type { UIMessageChunk } from "ai";

export class StreamRetentionGapError extends Error {
  constructor(readonly gap: { requestedCursor: number; firstAvailableCursor: number }) {
    super("UI stream retention gap; refresh the authoritative run and rebuild the assistant message.");
    this.name = "StreamRetentionGapError";
  }
}
export function assistantMessageId(instanceId: string, state: { invocationId?: string; turnId?: string; turnStartStep?: number }): string {
  return `${instanceId}:${state.invocationId ?? "root"}:${state.turnId ?? state.turnStartStep ?? 0}`;
}
export function stepChunk(chunk: UIMessageChunk, step: number): UIMessageChunk {
  if ("id" in chunk && /^(text|reasoning)-/.test(chunk.type)) return { ...chunk, id: `${step}:${chunk.id}` };
  return chunk;
}
export function coalesceChunks(chunks: readonly UIMessageChunk[]): UIMessageChunk[] {
  const compact: UIMessageChunk[] = [];
  for (const chunk of chunks) {
    const previous = compact.at(-1);
    if ((chunk.type === "text-delta" || chunk.type === "reasoning-delta")
      && previous?.type === chunk.type && previous.id === chunk.id) {
      compact[compact.length - 1] = { ...previous, delta: previous.delta + chunk.delta };
    } else compact.push(chunk);
  }
  return compact;
}

export class InMemoryStreamBroker implements StreamBroker {
  private readonly logs = new Map<string, LiveStreamEvent[]>();
  private readonly cursors = new Map<string, number>();
  private readonly published = new Set<string>();
  publish(event: Parameters<StreamPublisher["publish"]>[0]): void {
    const key = event.eventId ? JSON.stringify([event.instanceId, event.eventId]) : undefined;
    if (key && this.published.has(key)) return;
    const events = this.logs.get(event.instanceId) ?? [];
    const cursor = (this.cursors.get(event.instanceId) ?? 0) + 1;
    events.push(structuredClone({ ...event, cursor }));
    this.logs.set(event.instanceId, events);
    this.cursors.set(event.instanceId, cursor);
    if (key) this.published.add(key);
  }
  read(instanceId: string, afterCursor: number): LiveStreamEvent[] {
    if (!Number.isSafeInteger(afterCursor) || afterCursor < 0) throw new Error("Invalid stream cursor");
    return structuredClone((this.logs.get(instanceId) ?? []).filter(event => event.cursor > afterCursor));
  }
  readPage(instanceId: string, afterCursor: number): StreamPage {
    const events = this.read(instanceId, afterCursor);
    const lastCursor = this.cursors.get(instanceId) ?? 0;
    const first = events[0]?.cursor ?? lastCursor + 1;
    return { events, lastCursor, gap: first > afterCursor + 1 ? { requestedCursor: afterCursor, firstAvailableCursor: first } : undefined };
  }
  trim(instanceId: string, throughCursor: number): void {
    if (!Number.isSafeInteger(throughCursor) || throughCursor < 0) throw new Error("Invalid trim cursor");
    this.logs.set(instanceId, (this.logs.get(instanceId) ?? []).filter(event => event.cursor > throughCursor));
  }
  clear(instanceId: string): void { this.trim(instanceId, this.cursors.get(instanceId) ?? 0); }
}
