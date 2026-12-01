import { expect, it } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBoundedCustomStatus, sliceUtf8, FileHistoryStore, InMemoryHistoryStore,
  SqliteHistoryStore, NonDeterministicDepsAccessError, createDepsProxy,
} from "../src/index.js";

it("bounds multilingual and adversarial status without splitting surrogate pairs", () => {
  for (const value of ["😀", "\u0000", "\"", "漢", "x"]) {
    const status = buildBoundedCustomStatus({
      state: "waiting", step: 0, cursor: 40, generation: 0,
      latestTextPreview: value.repeat(20000),
      pendingApprovals: Array.from({ length: 20 }, (_, i) => ({ toolCallId: `c-${i}`, toolName: value.repeat(4000), kind: "approval" as const, argsPreview: value.repeat(5000) })),
      recentEvents: Array.from({ length: 30 }, (_, i) => ({ cursor: i + 1, kind: "event", summary: value.repeat(1000) })),
    });

    expect(Buffer.byteLength(JSON.stringify(status), "utf8")).toBeLessThanOrEqual(7500);
    expect(sliceUtf8("😀😀😀", 9)).toBe("😀😀");
  }
});

it("guards all live dependency access during replay", () => {
  expect(() => createDepsProxy<{ db: string }>().db).toThrow(NonDeterministicDepsAccessError);
});

it("publishes complete file snapshots and replacement heads without partial or temporary artifacts", () => {
  const directory = mkdtempSync(join(tmpdir(), "vercel-atomic-"));
  const store = new FileHistoryStore(directory);
  try {
    let previous: string | undefined;
    for (let i = 0; i < 30; i++) {
      const key = `snapshot-${i}`, messages = [{ role: "user" as const, content: "x".repeat(50_000) }];
      store.put(key, messages, [`step-${i}`]); store.commitHead("thread", previous, key);
      expect(store.head("thread")).toBe(key); expect(store.get(key)).toEqual(messages); expect(store.getSteps(key)).toEqual([`step-${i}`]);
      previous = key;
    }
    const names = readdirSync(directory);
    expect(names.some(name => name.includes(".tmp.") || name.endsWith(".lock"))).toBe(false);
    for (const name of names) {
      const contents = readFileSync(join(directory, name), "utf8");
      if (contents.startsWith("{")) expect(() => JSON.parse(contents)).not.toThrow();
    }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

it.each(["memory", "file", "sqlite"])("enforces immutable snapshots and compare-and-swap thread heads: %s", async kind => {
  const dir = mkdtempSync(join(tmpdir(), "vercel-store-"));
  const store = kind === "memory" ? new InMemoryHistoryStore() : kind === "file" ? new FileHistoryStore(dir) : new SqliteHistoryStore(join(dir, "history.db"));
  try {
    const messages = [{ role: "user" as const, content: "hello" }];
    await store.put("a", messages);
    await store.put("a", messages);
    expect(await store.get("a")).toEqual(messages);
    await expect(Promise.resolve().then(() => store.put("a", []))).rejects.toThrow("conflict");
    await store.commitHead("thread", undefined, "a");
    expect(await store.head("thread")).toBe("a");
    await expect(Promise.resolve().then(() => store.commitHead("thread", undefined, "b"))).rejects.toThrow("conflict");
    await expect(Promise.resolve().then(() => store.get("missing"))).rejects.toThrow("Missing");
  } finally { await store.close(); rmSync(dir, { recursive: true, force: true }); }
});
