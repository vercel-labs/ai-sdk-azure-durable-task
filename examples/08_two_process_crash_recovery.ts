import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { tool } from "ai";
import { z } from "zod";
import { NoOpLogger } from "@microsoft/durabletask-js";
import { DurableTaskAzureManagedClientBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { DurableAgent } from "../src/index.js";
import { scriptedModel, calls, text, InMemoryTaskHub, InMemoryWorker, InMemoryClient } from "../src/testing/index.js";
import { args, runtime, runMain, toolValues } from "./common.js";

interface LedgerEntry { kind: string; pod: string; pid: number }
export function failoverAgent(pod: string, record: (entry: LedgerEntry) => void) {
  const log = (kind: string): void => record({ kind, pod, pid: process.pid });
  return new DurableAgent({
    name: "failover_order",
    model: scriptedModel(p => {
      const values = toolValues(p);
      log(`model_${values.length}`);
      if (!values.length) return calls({ name: "prepare", id: "prepare-1", input: {} });
      if (values.length === 1) return calls({ name: "release", id: "release-1", input: {} });
      return text(`Completed on ${pod}: ${values.join(" -> ")}`);
    }),
    tools: {
      prepare: tool({ inputSchema: z.object({}), execute: () => { log("prepare"); return `prepared:on:${pod}`; } }),
      release: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { log("release"); return `released:on:${pod}`; } }),
    },
  });
}
function verify(entries: LedgerEntry[]): void {
  for (const kind of ["model_0", "model_1", "model_2", "prepare", "release"]) assert.equal(entries.filter(e => e.kind === kind).length, 1, `${kind} must execute once`);
  assert.equal(entries.find(e => e.kind === "prepare")?.pod, "pod-A");
  assert.equal(entries.find(e => e.kind === "release")?.pod, "pod-B");
}
function launch(pod: string, ledger: string, endpoint: string, taskhub: string): ChildProcess {
  return fork(fileURLToPath(import.meta.url), ["--endpoint", endpoint, "--taskhub", taskhub, "--worker", pod, "--ledger", ledger], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
}
async function ready(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Worker readiness timed out")), 30000);
    child.once("message", () => { clearTimeout(timer); resolve(); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Worker exited before ready: ${code}`)); });
  });
}
async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL"); await exited;
}
export async function main() {
  const options = args();
  const values = parseArgs({ options: { worker: { type: "string" }, ledger: { type: "string" }, endpoint: { type: "string" }, taskhub: { type: "string" }, "in-memory": { type: "boolean" } } }).values;
  if (values.worker) {
    assert(values.ledger);
    const agent = failoverAgent(values.worker, entry => appendFileSync(values.ledger!, `${JSON.stringify(entry)}\n`));
    const r = await runtime([agent], options);
    process.send?.({ ready: true, pid: process.pid });
    process.on("message", message => { if (message === "stop") void r.close().then(() => process.exit(0)); });
    await new Promise<void>(resolve => process.once("disconnect", resolve));
    await r.close(); return;
  }
  const entries: LedgerEntry[] = [];
  if (!options.endpoint) {
    const hub = new InMemoryTaskHub();
    const a = failoverAgent("pod-A", e => entries.push(e));
    const b = failoverAgent("pod-B", e => entries.push(e));
    const wa = new InMemoryWorker(hub); a.register(wa);
    const wb = new InMemoryWorker(hub); b.register(wb);
    const client = new InMemoryClient(hub);
    try {
      await wa.start();
      const handle = await a.client(client).start("Process order");
      assert("toolCallId" in await handle.waitForApprovalOrCompletion());
      await wa.stop();
      await handle.approve("release-1", true);
      await wb.start();
      const result = await b.client(client).reconnect(handle.instanceId).waitForResult();
      verify(entries); assert(result.text.includes("prepared:on:pod-A -> released:on:pod-B"));
      console.log("[08_two_process_crash_recovery] offline worker replacement", JSON.stringify({ instanceId: result.instanceId, entries }));
      return result;
    } finally { await wa.stop(); await wb.stop(); await client.stop(); hub.reset(); }
  }
  const dir = mkdtempSync(join(tmpdir(), "vercel-crash-"));
  const ledger = join(dir, "effects.jsonl");
  const endpoint = options.endpoint.includes("://") ? options.endpoint : `http://${options.endpoint}`;
  const client = new DurableTaskAzureManagedClientBuilder().endpoint(endpoint, options.taskhub, null).logger(new NoOpLogger()).build();
  const agent = failoverAgent("supervisor", () => { throw new Error("Supervisor must not execute activities"); });
  let a: ChildProcess | undefined; let b: ChildProcess | undefined;
  try {
    a = launch("pod-A", ledger, options.endpoint, options.taskhub); await ready(a);
    const instanceId = `crash-${randomUUID()}`;
    const handle = await agent.client(client).start("Process order", { instanceId });
    assert("toolCallId" in await handle.waitForApprovalOrCompletion());
    const pidA = a.pid;
    await stop(a); // Actual abrupt process termination after committed model/prepare history.
    console.log("[08_two_process_crash_recovery] interrupted", JSON.stringify({ instanceId, pidA, workers: 0 }));
    await handle.approve("release-1", true); // Buffered while zero workers are alive.
    b = launch("pod-B", ledger, options.endpoint, options.taskhub); await ready(b);
    const result = await agent.client(client).reconnect(instanceId).waitForResult();
    const persisted = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line) as LedgerEntry);
    verify(persisted); assert.notEqual(pidA, b.pid); assert.equal(result.instanceId, instanceId);
    assert(result.text.includes("prepared:on:pod-A -> released:on:pod-B"));
    console.log("[08_two_process_crash_recovery] resumed", JSON.stringify({ instanceId, pidA, pidB: b.pid, entries: persisted }));
    return result;
  } finally { await stop(a); await stop(b); await client.stop(); rmSync(dir, { recursive: true, force: true }); }
}
await runMain(import.meta.url, main);
