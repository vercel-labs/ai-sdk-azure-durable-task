import type { ModelMessage } from "ai";
import type { HistoryStore } from "../history-types.js";
import type { ApprovalDecision, DecisionReceipt, DecisionStore, PendingDecision } from "../decisions.js";
import { NoPendingApprovalError } from "../decisions.js";

export interface PgQueryableLike {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string, values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}
export interface PgClientLike extends PgQueryableLike {
  release(): void;
}
export interface PgPoolLike extends PgQueryableLike {
  connect(): Promise<PgClientLike>;
}

export interface PostgresStoreOptions {
  /** Caller-owned pool; the caller configures authentication, errors and shutdown. */
  pool: PgPoolLike;
  namespace: string;
  tenantId: string;
}
class PostgresScope {
  readonly pool: PgPoolLike;
  private ready?: Promise<void>;
  constructor(readonly options: PostgresStoreOptions) {
    if (!options.namespace || !options.tenantId) throw new Error("Postgres namespace and tenantId are required");
    if (!options.pool) throw new Error("Postgres caller-supplied pool is required");
    this.pool = options.pool;
  }
  get scope(): [string, string] { return [this.options.namespace, this.options.tenantId]; }
  initialize(): Promise<void> {
    return this.ready ??= this.initializeSchema().catch(error => { this.ready = undefined; throw error; });
  }
  private async initializeSchema(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(7814396501)");
      await client.query(`
      CREATE TABLE IF NOT EXISTS vercel_ai_snapshots (
        namespace text NOT NULL, tenant text NOT NULL, key text NOT NULL, data jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(namespace,tenant,key));
      CREATE TABLE IF NOT EXISTS vercel_ai_heads (
        namespace text NOT NULL, tenant text NOT NULL, thread text NOT NULL, key text NOT NULL,
        PRIMARY KEY(namespace,tenant,thread),
        FOREIGN KEY(namespace,tenant,key) REFERENCES vercel_ai_snapshots(namespace,tenant,key));
      CREATE TABLE IF NOT EXISTS vercel_ai_decisions (
        namespace text NOT NULL, tenant text NOT NULL, instance text NOT NULL, token text NOT NULL,
        pending jsonb NOT NULL, decision jsonb, delivered boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(namespace,tenant,instance,token));
      `);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  /** Does not end the caller-owned pool, which may be shared by other stores. */
  async close(): Promise<void> {}
  async probe(): Promise<void> { await this.initialize(); await this.pool.query("SELECT 1"); }
}
export class PostgresHistoryStore extends PostgresScope implements HistoryStore {
  async put(key: string, messages: ModelMessage[], steps: string[] = []): Promise<void> {
    await this.initialize();
    const data = JSON.stringify({ messages, steps });
    await this.pool.query("INSERT INTO vercel_ai_snapshots(namespace,tenant,key,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [...this.scope, key, data]);
    const result = await this.pool.query<{ equal: boolean }>(
      "SELECT data=$4::jsonb AS equal FROM vercel_ai_snapshots WHERE namespace=$1 AND tenant=$2 AND key=$3", [...this.scope, key, data]);
    if (!result.rows[0]?.equal) throw new Error(`History conflict at ${key}`);
  }
  private async snapshot(key: string): Promise<{ messages: ModelMessage[]; steps: string[] }> {
    await this.initialize();
    const result = await this.pool.query<{ data: { messages: ModelMessage[]; steps: string[] } }>(
      "SELECT data FROM vercel_ai_snapshots WHERE namespace=$1 AND tenant=$2 AND key=$3", [...this.scope, key]);
    const row = result.rows[0];
    if (!row) throw new Error(`Missing history ${key}`);
    return row.data;
  }
  async get(key: string): Promise<ModelMessage[]> { return (await this.snapshot(key)).messages; }
  async getSteps(key: string): Promise<string[]> { return (await this.snapshot(key)).steps; }
  async head(thread: string): Promise<string | undefined> {
    await this.initialize();
    const result = await this.pool.query<{ key: string }>(
      "SELECT key FROM vercel_ai_heads WHERE namespace=$1 AND tenant=$2 AND thread=$3", [...this.scope, thread]);
    return result.rows[0]?.key;
  }
  async commitHead(thread: string, expected: string | undefined, key: string): Promise<void> {
    await this.initialize();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([...this.scope, thread])]);
      const old = await client.query<{ key: string }>(
        "SELECT key FROM vercel_ai_heads WHERE namespace=$1 AND tenant=$2 AND thread=$3", [...this.scope, thread]);
      if (old.rows[0]?.key !== key) {
        if (old.rows[0]?.key !== expected) throw new Error(`Thread conflict: ${thread}`);
        await client.query("INSERT INTO vercel_ai_heads(namespace,tenant,thread,key) VALUES($1,$2,$3,$4) ON CONFLICT(namespace,tenant,thread) DO UPDATE SET key=excluded.key",
          [...this.scope, thread, key]);
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async trim(options: { before: Date; protectedKeys: readonly string[] }): Promise<number> {
    if (!Number.isFinite(options.before.getTime())) throw new Error("Invalid retention cutoff");
    await this.initialize();
    const result = await this.pool.query(`
      DELETE FROM vercel_ai_snapshots s WHERE namespace=$1 AND tenant=$2 AND created_at<$3
      AND NOT(key=ANY($4::text[])) AND NOT EXISTS
      (SELECT 1 FROM vercel_ai_heads h WHERE h.namespace=s.namespace AND h.tenant=s.tenant AND h.key=s.key)`,
    [...this.scope, options.before, options.protectedKeys]);
    return result.rowCount ?? 0;
  }
}
export class PostgresDecisionStore extends PostgresScope implements DecisionStore {
  async put(pending: PendingDecision): Promise<void> {
    await this.initialize();
    const args = [...this.scope, pending.instanceId, pending.approvalToken, JSON.stringify(pending)];
    await this.pool.query("INSERT INTO vercel_ai_decisions(namespace,tenant,instance,token,pending) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", args);
    const old = await this.pool.query<{ equal: boolean }>(
      "SELECT pending=$5::jsonb AS equal FROM vercel_ai_decisions WHERE namespace=$1 AND tenant=$2 AND instance=$3 AND token=$4", args);
    if (!old.rows[0]?.equal) throw new Error("Pending decision conflict");
  }
  async get(instance: string, token: string): Promise<PendingDecision | undefined> {
    await this.initialize();
    const result = await this.pool.query<{ pending: PendingDecision }>(
      "SELECT pending FROM vercel_ai_decisions WHERE namespace=$1 AND tenant=$2 AND instance=$3 AND token=$4", [...this.scope, instance, token]);
    return result.rows[0]?.pending;
  }
  async receipt(instance: string, token: string): Promise<DecisionReceipt | undefined> {
    await this.initialize();
    const result = await this.pool.query<{ decision: ApprovalDecision | null; delivered: boolean }>(
      "SELECT decision,delivered FROM vercel_ai_decisions WHERE namespace=$1 AND tenant=$2 AND instance=$3 AND token=$4", [...this.scope, instance, token]);
    const row = result.rows[0];
    return row?.decision ? { ...row.decision, delivered: row.delivered } : undefined;
  }
  async record(instance: string, decision: ApprovalDecision): Promise<boolean> {
    await this.initialize();
    const result = await this.pool.query(
      "UPDATE vercel_ai_decisions SET decision=$5 WHERE namespace=$1 AND tenant=$2 AND instance=$3 AND token=$4 AND decision IS NULL",
      [...this.scope, instance, decision.approvalToken, JSON.stringify(decision)]);
    if (!result.rowCount && !await this.get(instance, decision.approvalToken)) throw new NoPendingApprovalError();
    return result.rowCount === 1;
  }
  async markDelivered(instance: string, token: string): Promise<void> {
    const result = await this.pool.query(
      "UPDATE vercel_ai_decisions SET delivered=true WHERE namespace=$1 AND tenant=$2 AND instance=$3 AND token=$4 AND decision IS NOT NULL",
      [...this.scope, instance, token]);
    if (!result.rowCount) throw new Error("Missing decision receipt");
  }
}
