import { hash } from "../history-types.js";
import type { StreamBroker, StreamPublisher, LiveStreamEvent, StreamPage } from "../types.js";

export interface RedisClientLike {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  xRange(key: string, start: string, end: string): Promise<{ id: string; message: Record<string, string> }[]>;
  sendCommand(args: string[]): Promise<unknown>;
  ping(): Promise<unknown>;
}
export interface RedisStreamBrokerOptions {
  /** Already-connected caller-owned client; the caller handles errors and shutdown. */
  client: RedisClientLike;
  namespace: string;
  tenantId: string;
  maxLength?: number;
}
export class RedisStreamBroker implements StreamBroker {
  private readonly client: RedisClientLike;
  constructor(private readonly options: RedisStreamBrokerOptions) {
    if (!options.namespace || !options.tenantId) throw new Error("Redis namespace and tenantId are required");
    if (!options.client) throw new Error("Redis caller-supplied client is required");
    if (options.maxLength !== undefined && (!Number.isSafeInteger(options.maxLength) || options.maxLength < 1)) throw new Error("maxLength must be positive");
    this.client = options.client;
  }
  private keys(id: string): [string, string, string] {
    const base = `vercel-ai:{${hash(JSON.stringify([this.options.namespace, this.options.tenantId, id]))}}`;
    return [`${base}:log`, `${base}:sequence`, `${base}:dedup`];
  }
  async publish(event: Parameters<StreamPublisher["publish"]>[0]): Promise<void> {
    await this.client.eval(`
      if ARGV[1]~='' and redis.call('HEXISTS',KEYS[3],ARGV[1])==1 then return 0 end
      local n=redis.call('INCR',KEYS[2])
      redis.call('XADD',KEYS[1],tostring(n)..'-0','data',ARGV[2])
      redis.call('XTRIM',KEYS[1],'MAXLEN','=',ARGV[3])
      if ARGV[1]~='' then redis.call('HSET',KEYS[3],ARGV[1],n) end
      return n`,
    { keys: this.keys(event.instanceId), arguments: [event.eventId ?? "", JSON.stringify(event), String(this.options.maxLength ?? 10_000)] });
  }
  async read(instanceId: string, afterCursor: number): Promise<LiveStreamEvent[]> {
    if (!Number.isSafeInteger(afterCursor) || afterCursor < 0) throw new Error("Invalid stream cursor");
    const rows = await this.client.xRange(this.keys(instanceId)[0], `(${afterCursor}-0`, "+");
    return rows.map(row => ({ ...JSON.parse(row.message.data!) as Omit<LiveStreamEvent, "cursor">, cursor: Number(row.id.split("-")[0]) }));
  }
  async readPage(instanceId: string, afterCursor: number): Promise<StreamPage> {
    if (!Number.isSafeInteger(afterCursor) || afterCursor < 0) throw new Error("Invalid stream cursor");
    // One Lua snapshot keeps the gap test and event range consistent with trim.
    const result = await this.client.eval(`
      return {redis.call('GET',KEYS[2]) or '0',redis.call('XRANGE',KEYS[1],'('..ARGV[1]..'-0','+')}
    `, { keys: this.keys(instanceId), arguments: [String(afterCursor)] });
    const [sequence, rows] = result as [string, [string, string[]][]];
    const events = rows.map(([id, fields]) => ({ ...JSON.parse(fields[1]!) as Omit<LiveStreamEvent, "cursor">, cursor: Number(id.split("-")[0]) }));
    const lastCursor = Number(sequence), first = events[0]?.cursor ?? lastCursor + 1;
    return { events, lastCursor, gap: first > afterCursor + 1 ? { requestedCursor: afterCursor, firstAvailableCursor: first } : undefined };
  }
  async trim(instanceId: string, throughCursor: number): Promise<void> {
    if (!Number.isSafeInteger(throughCursor) || throughCursor < 0) throw new Error("Invalid trim cursor");
    await this.client.sendCommand(["XTRIM", this.keys(instanceId)[0], "MINID", "=", `${throughCursor + 1}-0`]);
  }
  async probe(): Promise<void> { await this.client.ping(); }
  /** Does not disconnect the caller-owned client. */
  async close(): Promise<void> {}
}
