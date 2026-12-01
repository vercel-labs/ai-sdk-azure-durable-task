import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { tool, type ModelMessage } from "ai";
import { z } from "zod";
import { DurableAgent, Limits, SqliteHistoryStore } from "../src/index.js";
import { createInMemoryHarness, scriptedModel, calls, text } from "../src/testing/index.js";
import { toolValues, userText } from "../examples/common.js";

const counts = [3, 6, 10, 50, 100];
type Scenario = "turns" | "steps" | "session";
interface Row {
  count: number; scenario: Scenario; mode: string; pointer: boolean; rollover: boolean;
  historyBytes: number; peakGenerationBytes: number; sqliteBytes: number;
  firstModelInputBytes: number; lastModelInputBytes: number; generations: number;
  messages: number; transcriptSha256: string; elapsedMs: number;
}
async function benchmark(count: number, scenario: Scenario, pointer: boolean, rollover: boolean, directory: string): Promise<Row> {
  const mode = `${pointer ? "sqlite" : "inline"}/${rollover ? "rollover-on" : "rollover-off"}`;
  const filename = join(directory, `${scenario}-${count}-${pointer}-${rollover}.db`);
  const store = pointer ? new SqliteHistoryStore(filename) : undefined;
  let storeClosed = false;
  const agent = new DurableAgent({
    name: `benchmark_${scenario}`, historyStore: store,
    limits: new Limits({
      maxSteps: count + 5, stepsPerGeneration: rollover ? 10 : undefined,
      maxTurnsPerGeneration: rollover ? 10 : Number.MAX_SAFE_INTEGER,
    }),
    model: scriptedModel(prompt => {
      const values = toolValues(prompt);
      if (scenario === "steps" && values.length < count) return calls({ name: "work", id: `step-${values.length}`, input: { step: values.length } });
      return text(scenario !== "steps" ? `Turn ${userText(prompt).length}: ${"M".repeat(600)}` : `Completed ${values.length} steps`);
    }),
    tools: { work: tool({ inputSchema: z.object({ step: z.number() }), execute: ({ step }) => `${step}:${"R".repeat(300)}` }) },
  });
  const harness = createInMemoryHarness(); agent.register(harness.worker); await harness.worker.start();
  let historyBytes = 0, peakGenerationBytes = 0, firstModelInputBytes = 0, lastModelInputBytes = 0, generations = 0;
  let messages: ModelMessage[] = [];
  const started = performance.now();
  const measure = (instanceId: string): void => {
    const logs = harness.hub.getGenerations(instanceId); generations += logs.length;
    for (const history of logs) {
      const size = history.reduce((sum, event) => sum + event.serializeBinary().byteLength, 0);
      historyBytes += size; peakGenerationBytes = Math.max(peakGenerationBytes, size);
      for (const event of history) {
        const scheduled = event.getTaskscheduled();
        if (scheduled?.getName().endsWith("__model_step")) {
          const input = scheduled.getInput()?.getValue() ?? "", bytes = Buffer.byteLength(input);
          firstModelInputBytes ||= bytes; lastModelInputBytes = bytes;
          if (pointer) { assert(input.includes("__history_ref__")); assert(!input.includes('"role"')); assert(!input.includes('"stepHistory"')); }
        }
      }
    }
  };
  const prompt = (turn: number): string => `Turn ${turn}: ${"U".repeat(400)}`;
  try {
    const client = agent.client(harness.client);
    if (scenario === "session") {
      const handle = await client.runSession(prompt(0), { instanceId: `bench-session-${pointer}-${rollover}-${count}`, threadId: pointer ? "thread" : undefined });
      for (let turn = 1; turn < count; turn++) await handle.send(prompt(turn));
      await handle.finish();
      messages = (await handle.waitForResult(120)).messages;
      measure(handle.instanceId);
    } else {
      for (let turn = 0; turn < (scenario === "turns" ? count : 1); turn++) {
        const result = await client.run(prompt(turn), {
          instanceId: `bench-${scenario}-${pointer}-${rollover}-${count}-${turn}`,
          threadId: pointer ? "thread" : undefined, messages: pointer ? undefined : messages, timeoutSeconds: 120,
        });
        messages = result.messages; measure(result.instanceId);
      }
    }
    assert.equal(messages.length, scenario !== "steps" ? count * 2 : count * 2 + 2);
    store?.close(); storeClosed = true;
    const sqliteBytes = pointer ? [filename, `${filename}-wal`, `${filename}-shm`].reduce((bytes, path) => bytes + (existsSync(path) ? statSync(path).size : 0), 0) : 0;
    return {
      count, scenario, mode, pointer, rollover, historyBytes, peakGenerationBytes, sqliteBytes,
      firstModelInputBytes, lastModelInputBytes, generations, messages: messages.length,
      transcriptSha256: createHash("sha256").update(JSON.stringify(messages)).digest("hex"),
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  } finally { await harness.close(); if (!storeClosed) store?.close(); }
}
const { values } = parseArgs({ options: { "output-dir": { type: "string", default: "benchmarks" } } });
const directory = mkdtempSync(join(tmpdir(), "vercel-benchmark-"));
try {
  const rows: Row[] = [];
  for (const scenario of ["turns", "steps", "session"] as const) {
    for (const count of counts) {
      for (const pointer of [false, true]) for (const rollover of [false, true]) {
        const row = await benchmark(count, scenario, pointer, rollover, directory);
        rows.push(row); console.log(JSON.stringify(row));
      }
      const variants = rows.filter(row => row.scenario === scenario && row.count === count);
      assert.equal(new Set(variants.map(row => row.transcriptSha256)).size, 1, `Full transcript mismatch: ${scenario}/${count}`);
    }
  }
  for (const scenario of ["turns", "steps", "session"] as const) {
    for (const rollover of [false, true]) {
      const inline = rows.find(row => row.count === 100 && row.scenario === scenario && !row.pointer && row.rollover === rollover)!;
      const pointer = rows.find(row => row.count === 100 && row.scenario === scenario && row.pointer && row.rollover === rollover)!;
      assert(pointer.historyBytes < inline.historyBytes, `Pointer wire improvement: ${scenario}/${rollover}`);
    }
    if (scenario !== "turns") {
      const off = rows.find(row => row.count === 100 && row.scenario === scenario && row.pointer && !row.rollover)!;
      const on = rows.find(row => row.count === 100 && row.scenario === scenario && row.pointer && row.rollover)!;
      assert(on.peakGenerationBytes < off.peakGenerationBytes, `Rollover bounds generation: ${scenario}`);
    }
  }
  const summary = [
    "# Measured history scaling", "",
    `Real DTS JS 0.4 executors, protobuf serializeBinary byte counts, scripted AI SDK 6 model. Node ${process.version}.`,
    "Full 2x2 matrix: inline/SQLite pointer history x rollover off/on. Every four-way comparison asserts identical complete transcripts (SHA-256).",
    "Scenarios: independent conversation turns, one multi-step tool loop, and one long-lived queued session.",
    "Rollover-on uses 10 model steps / 10 session turns per generation; independent terminal runs do not roll over.",
    "Total wire bytes include retained old generations. SQLite bytes include the database and any WAL/SHM files after close/checkpoint.",
    "Pointer state bounds DTS payload size; immutable external snapshots still consume growing storage. Wall time is not hosted DTS or LLM latency.", "",
    "| Scenario | Count | Mode | Total history B | Peak generation B | External SQLite B | First/last model input B | Generations | ms |",
    "|---|---:|---|---:|---:|---:|---|---:|---:|",
    ...rows.map(row => `| ${row.scenario} | ${row.count} | ${row.mode} | ${row.historyBytes} | ${row.peakGenerationBytes} | ${row.sqliteBytes} | ${row.firstModelInputBytes}/${row.lastModelInputBytes} | ${row.generations} | ${row.elapsedMs} |`), "",
  ].join("\n");
  mkdirSync(values["output-dir"]!, { recursive: true });
  writeFileSync(join(values["output-dir"]!, "BENCHMARK-RESULTS.json"), JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, rows }, null, 2));
  writeFileSync(join(values["output-dir"]!, "BENCHMARK-SUMMARY.md"), summary);
  console.log(summary);
} finally { rmSync(directory, { recursive: true, force: true }); }
