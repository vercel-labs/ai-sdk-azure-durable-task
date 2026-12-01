import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { hash, type HistoryStore } from "./history-types.js";
export * from "./history-types.js";
const require = createRequire(import.meta.url);
interface Snapshot { messages: ModelMessage[]; steps: string[] }
const snapshot = (data: string): Snapshot => {
  const value: Snapshot | ModelMessage[] = JSON.parse(data);
  return Array.isArray(value) ? { messages: value, steps: [] } : value;
};

export class InMemoryHistoryStore implements HistoryStore {
  private readonly snapshots = new Map<string, string>();
  private readonly heads = new Map<string, string>();
  put(key: string, messages: ModelMessage[], steps: string[] = []): void {
    const data = JSON.stringify({ messages, steps });
    const old = this.snapshots.get(key);
    if (old !== undefined && old !== data) throw new Error(`History conflict at ${key}`);
    this.snapshots.set(key, data);
  }
  get(key: string): ModelMessage[] {
    const data = this.snapshots.get(key);
    if (data === undefined) throw new Error(`Missing history ${key}`);
    return snapshot(data).messages;
  }
  getSteps(key: string): string[] {
    const data = this.snapshots.get(key);
    if (data === undefined) throw new Error(`Missing history ${key}`);
    return snapshot(data).steps;
  }
  head(threadId: string): string | undefined { return this.heads.get(threadId); }
  commitHead(threadId: string, expected: string | undefined, key: string): void {
    const current = this.heads.get(threadId);
    if (current === key) return;
    if (current !== expected) throw new Error(`Thread conflict: ${threadId}`);
    this.heads.set(threadId, key);
  }
  close(): void {}
}

export class FileHistoryStore implements HistoryStore {
  private readonly fs: typeof import("node:fs");
  constructor(private readonly directory: string) {
    this.fs = require("node:fs") as typeof import("node:fs");
    this.fs.mkdirSync(directory, { recursive: true });
  }
  private path(key: string): string { return join(this.directory, `${hash(key)}.json`); }
  put(key: string, messages: ModelMessage[], steps: string[] = []): void {
    const { writeFileSync, linkSync, readFileSync, existsSync, unlinkSync } = this.fs;
    const path = this.path(`snapshot:${key}`);
    const data = JSON.stringify({ messages, steps });
    const temp = `${path}.tmp.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(temp, data, { flag: "wx" });
      try { linkSync(temp, path); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        if (readFileSync(path, "utf8") !== data) throw new Error(`History conflict at ${key}`);
      }
    } finally { if (existsSync(temp)) unlinkSync(temp); }
  }
  get(key: string): ModelMessage[] {
    const { existsSync, readFileSync } = this.fs;
    const path = this.path(`snapshot:${key}`);
    if (!existsSync(path)) throw new Error(`Missing history ${key}`);
    return snapshot(readFileSync(path, "utf8")).messages;
  }
  getSteps(key: string): string[] { return snapshot(this.fs.readFileSync(this.path(`snapshot:${key}`), "utf8")).steps; }
  head(threadId: string): string | undefined {
    const { existsSync, readFileSync } = this.fs;
    const path = this.path(`head:${threadId}`);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }
  commitHead(threadId: string, expected: string | undefined, key: string): void {
    const { writeFileSync, renameSync, existsSync, unlinkSync } = this.fs;
    const path = this.path(`head:${threadId}`);
    const lock = `${path}.lock`;
    writeFileSync(lock, "", { flag: "wx" });
    try {
      const current = this.head(threadId);
      if (current === key) return;
      if (current !== expected) throw new Error(`Thread conflict: ${threadId}`);
      const temp = `${path}.tmp.${process.pid}.${randomUUID()}`;
      try { writeFileSync(temp, key, { flag: "wx" }); renameSync(temp, path); }
      finally { if (existsSync(temp)) unlinkSync(temp); }
    } finally { unlinkSync(lock); }
  }
  close(): void {}
}

export class SqliteHistoryStore implements HistoryStore {
  private readonly db: import("node:sqlite").DatabaseSync;
  constructor(filename: string) {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS snapshots (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS heads (thread TEXT PRIMARY KEY, key TEXT NOT NULL)");
  }
  put(key: string, messages: ModelMessage[], steps: string[] = []): void {
    const data = JSON.stringify({ messages, steps });
    this.db.prepare("INSERT OR IGNORE INTO snapshots VALUES (?, ?)").run(key, data);
    const row = this.db.prepare("SELECT data FROM snapshots WHERE key = ?").get(key);
    if (row?.data !== data) throw new Error(`History conflict at ${key}`);
  }
  get(key: string): ModelMessage[] {
    const row = this.db.prepare("SELECT data FROM snapshots WHERE key = ?").get(key);
    if (typeof row?.data !== "string") throw new Error(`Missing history ${key}`);
    return snapshot(row.data).messages;
  }
  getSteps(key: string): string[] {
    const row = this.db.prepare("SELECT data FROM snapshots WHERE key = ?").get(key);
    if (typeof row?.data !== "string") throw new Error(`Missing history ${key}`);
    return snapshot(row.data).steps;
  }
  head(threadId: string): string | undefined {
    const row = this.db.prepare("SELECT key FROM heads WHERE thread = ?").get(threadId);
    return typeof row?.key === "string" ? row.key : undefined;
  }
  commitHead(threadId: string, expected: string | undefined, key: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.head(threadId);
      if (current !== key) {
        if (current !== expected) throw new Error(`Thread conflict: ${threadId}`);
        this.db.prepare("INSERT INTO heads VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET key=excluded.key").run(threadId, key);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  close(): void { this.db.close(); }
}
