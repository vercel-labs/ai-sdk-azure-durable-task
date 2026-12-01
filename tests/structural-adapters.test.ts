import { expect, it, vi } from "vitest";
import { PostgresHistoryStore, PostgresDecisionStore, type PgQueryableLike } from "../src/stores/postgres.js";
import { RedisStreamBroker } from "../src/streaming/redis.js";
import { MCPClientPool } from "../src/mcp.js";

function postgres() {
  const execute = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [] as Record<string, unknown>[], rowCount: 1 }));
  const query: PgQueryableLike["query"] = async <Row extends Record<string, unknown>>(sql: string, values?: unknown[]) => {
    const result = await execute(sql, values);
    return { rows: result.rows as Row[], rowCount: result.rowCount };
  };
  const release = vi.fn(), end = vi.fn();
  const client = { query, release };
  const pool = { query, connect: vi.fn(async () => client), end };
  return { pool, execute, release, end };
}

it("uses a structural Postgres pool for transactions and never ends a shared pool", async () => {
  const fixture = postgres();
  const options = { pool: fixture.pool, namespace: "app", tenantId: "tenant" };
  const history = new PostgresHistoryStore(options), decisions = new PostgresDecisionStore(options);
  await history.commitHead("thread", undefined, "snapshot");
  await decisions.probe();
  expect(fixture.execute.mock.calls.some(([sql, values]) => sql.startsWith("INSERT INTO vercel_ai_heads")
    && JSON.stringify(values) === JSON.stringify(["app", "tenant", "thread", "snapshot"]))).toBe(true);
  expect(fixture.release).toHaveBeenCalledTimes(3);
  await Promise.all([history.close(), decisions.close()]);
  expect(fixture.end).not.toHaveBeenCalled();
  await history.probe();
});

it("releases a structural Postgres client on rollback and retries failed schema initialization", async () => {
  const fixture = postgres();
  let failed = false;
  fixture.execute.mockImplementation(async sql => {
    if (sql.includes("CREATE TABLE") && !failed) { failed = true; throw new Error("schema unavailable"); }
    return { rows: [], rowCount: 1 };
  });
  const store = new PostgresHistoryStore({ pool: fixture.pool, namespace: "app", tenantId: "tenant" });
  await expect(store.initialize()).rejects.toThrow("schema unavailable");
  expect(fixture.execute).toHaveBeenCalledWith("ROLLBACK", undefined);
  expect(fixture.release).toHaveBeenCalledTimes(1);
  await store.initialize();
  expect(fixture.release).toHaveBeenCalledTimes(2);
  await expect(store.commitHead("thread", "old", "new")).rejects.toThrow("Thread conflict");
  expect(fixture.release).toHaveBeenCalledTimes(3);
});

it("requires callers to supply Postgres pools and connected Redis clients", () => {
  // @ts-expect-error connection-string construction was removed in Public Preview
  expect(() => new PostgresHistoryStore({ connectionString: "unused", namespace: "app", tenantId: "tenant" })).toThrow("caller-supplied pool");
  // @ts-expect-error URL construction was removed in Public Preview
  expect(() => new RedisStreamBroker({ url: "unused", namespace: "app", tenantId: "tenant" })).toThrow("caller-supplied client");
});

it("uses structural Redis commands with scoped keys, ordered cursors and retention gaps", async () => {
  const event = { instanceId: "run", step: 0, generation: 0, chunk: { type: "start-step" as const } };
  const client = {
    eval: vi.fn().mockResolvedValueOnce(3).mockResolvedValueOnce(["3", [["3-0", ["data", JSON.stringify(event)]]]]),
    xRange: vi.fn(async () => [{ id: "3-0", message: { data: JSON.stringify(event) } }]),
    sendCommand: vi.fn(async () => 1), ping: vi.fn(async () => "PONG"),
    connect: vi.fn(), quit: vi.fn(),
  };
  const broker = new RedisStreamBroker({ client, namespace: "app", tenantId: "tenant", maxLength: 10 });
  await broker.publish(event);
  expect(client.eval.mock.calls[0]?.[1].arguments).toEqual(["", JSON.stringify(event), "10"]);
  expect(await broker.read("run", 2)).toEqual([{ ...event, cursor: 3 }]);
  expect(await broker.readPage("run", 0)).toMatchObject({ lastCursor: 3, gap: { requestedCursor: 0, firstAvailableCursor: 3 } });
  await broker.trim("run", 2);
  expect(client.sendCommand).toHaveBeenCalledWith(["XTRIM", client.eval.mock.calls[0]?.[1].keys[0], "MINID", "=", "3-0"]);
  await broker.probe(); await broker.close();
  expect(client.connect).not.toHaveBeenCalled();
  expect(client.quit).not.toHaveBeenCalled();
});

it("propagates Redis client failures without taking over its lifecycle", async () => {
  const client = {
    eval: vi.fn(async () => { throw new Error("connection lost"); }),
    xRange: vi.fn(async () => []), sendCommand: vi.fn(async () => 0),
    ping: vi.fn(async () => { throw new Error("connection lost"); }),
  };
  const broker = new RedisStreamBroker({ client, namespace: "app", tenantId: "tenant" });
  await expect(broker.probe()).rejects.toThrow("connection lost");
  await expect(broker.publish({ instanceId: "run", step: 0, generation: 0, chunk: { type: "start-step" } })).rejects.toThrow("connection lost");
  await expect(broker.read("run", -1)).rejects.toThrow("Invalid stream cursor");
});

it("creates MCP clients through the caller factory and closes the borrowed connection", async () => {
  const close = vi.fn(async () => {});
  const factory = vi.fn(async () => ({ tools: async () => ({}), close }));
  const pool = new MCPClientPool(factory);
  await Promise.all([pool.listTools(), pool.listTools()]);
  expect(factory).toHaveBeenCalledTimes(1);
  await pool.close();
  expect(close).toHaveBeenCalledTimes(1);
});

it("rejects MCP configuration objects instead of importing an SDK-owned adapter", () => {
  // @ts-expect-error configuration-object construction was removed in Public Preview
  expect(() => new MCPClientPool({ transport: { type: "http", url: "unused" } })).toThrow("caller-supplied client factory");
});
