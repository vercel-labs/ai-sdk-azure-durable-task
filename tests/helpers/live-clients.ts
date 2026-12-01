import type { PgPoolLike } from "../../src/stores/postgres.js";
import type { RedisClientLike } from "../../src/streaming/redis.js";

export async function postgresPool(): Promise<PgPoolLike & { end(): Promise<void> }> {
  const driver = "pg";
  const { default: pg } = await import(driver) as {
    default: { Pool: new (options: { connectionString: string }) => PgPoolLike & { end(): Promise<void> } };
  };
  return new pg.Pool({ connectionString: process.env.DATABASE_URL! });
}

export async function redisClient(): Promise<RedisClientLike & { quit(): Promise<unknown> }> {
  const driver = "redis";
  const { createClient } = await import(driver) as {
    createClient(options: { url: string }): RedisClientLike & {
      connect(): Promise<unknown>; quit(): Promise<unknown>; on(event: "error", handler: (error: Error) => void): unknown;
    };
  };
  const client = createClient({ url: process.env.REDIS_URL! });
  client.on("error", () => {});
  await client.connect();
  return client;
}
