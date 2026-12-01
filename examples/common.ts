import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { NoOpLogger } from "@microsoft/durabletask-js";
import { DurableTaskAzureManagedClientBuilder, DurableTaskAzureManagedWorkerBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { AzureCliCredential, DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import type { LanguageModelV3Prompt } from "../src/testing/index.js";
import { createInMemoryHarness } from "../src/testing/index.js";
import type { DTSClient, WorkerRegistration } from "../src/index.js";

export interface ExampleArgs { endpoint?: string; taskhub: string; credential?: TokenCredential }
export function connectionOptions(options: ExampleArgs) {
  if (!options.endpoint) throw new Error("A live DTS endpoint is required");
  const endpoint = options.endpoint?.includes("://") ? options.endpoint : `http://${options.endpoint}`;
  const credential = options.credential ?? (new URL(endpoint).protocol === "https:"
    ? process.env.DTS_CREDENTIAL === "azure-cli" ? new AzureCliCredential() : new DefaultAzureCredential()
    : null);
  return { endpoint, taskhub: options.taskhub, credential };
}
export function args(argv = process.argv.slice(2)): ExampleArgs {
  const { values } = parseArgs({ args: argv, options: {
    "in-memory": { type: "boolean" }, endpoint: { type: "string" }, taskhub: { type: "string", default: "vercel-ai" },
    worker: { type: "string" }, ledger: { type: "string" },
  } });
  if (values["in-memory"] && values.endpoint) throw new Error("Choose in-memory or endpoint, not both");
  return { endpoint: values.endpoint, taskhub: values.taskhub ?? "vercel-ai" };
}
export interface Registrable { register<W extends WorkerRegistration>(worker: W): W }
export async function runtime(registrations: Registrable[], options: ExampleArgs = args()) {
  if (!options.endpoint) {
    const h = createInMemoryHarness();
    for (const registration of registrations) registration.register(h.worker);
    await h.worker.start();
    return { ...h, client: h.client as DTSClient & { stop(): Promise<void> } };
  }
  const { endpoint, credential } = connectionOptions(options);
  const builder = new DurableTaskAzureManagedWorkerBuilder().endpoint(endpoint, options.taskhub, credential).logger(new NoOpLogger()).shutdownTimeout(5000);
  for (const registration of registrations) registration.register(builder);
  const worker = builder.useWorkItemFilters().build();
  const client = new DurableTaskAzureManagedClientBuilder().endpoint(endpoint, options.taskhub, credential).logger(new NoOpLogger()).build();
  try {
    await client.getOrchestrationState(`readiness_${randomUUID()}`, false);
    await worker.start();
  } catch (error) {
    await client.stop();
    throw error;
  }
  return { worker, client, hub: undefined, async close(): Promise<void> { try { await worker.stop(); } finally { await client.stop(); } } };
}
export function toolValues(prompt: LanguageModelV3Prompt): unknown[] {
  return prompt.flatMap(message => message.role !== "tool" ? [] : message.content.flatMap(part => part.type !== "tool-result" ? []
    : "value" in part.output ? [part.output.value]
    : part.output.type === "execution-denied" ? [JSON.stringify({ error: part.output.reason ?? "Approval rejected" })] : []));
}
export function userText(prompt: LanguageModelV3Prompt): string[] {
  return prompt.flatMap(message => message.role === "user" ? message.content.flatMap(part => part.type === "text" ? [part.text] : []) : []);
}
export async function runMain(url: string, main: () => Promise<unknown>): Promise<void> {
  if (process.argv[1] && pathToFileURL(process.argv[1]).href === url) {
    try { await main(); } catch (error) { console.error(error); process.exitCode = 1; }
  }
}
