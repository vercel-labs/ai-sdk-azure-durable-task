import {
  InMemoryOrchestrationBackend, TestOrchestrationClient, NoOpLogger,
  type TOrchestrator, type TActivity, type TInput, type TOutput,
} from "@microsoft/durabletask-js";
import type * as pb from "@microsoft/durabletask-js/dist/proto/orchestrator_service_pb.js";
import type { OrchestrationInstance } from "@microsoft/durabletask-js/dist/testing/in-memory-backend.js";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import * as sdkTesting from "ai/test";
import { Registry } from "@microsoft/durabletask-js/dist/worker/registry.js";
import { OrchestrationExecutor } from "@microsoft/durabletask-js/dist/worker/orchestration-executor.js";
import { ActivityExecutor } from "@microsoft/durabletask-js/dist/worker/activity-executor.js";
import { newCompleteOrchestrationAction, newFailureDetails } from "@microsoft/durabletask-js/dist/utils/pb-helper.util.js";
import { ProtoOrchestrationStatus } from "@microsoft/durabletask-js";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_DTS_CLIENT } from "../default-client.js";
export type LanguageModelV3 = MockLanguageModelV3;
export type LanguageModelV3Prompt = Parameters<MockLanguageModelV3["doGenerate"]>[0]["prompt"];
type LanguageModelV3Content = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>["content"][number];
type LanguageModelV3StreamPart = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

export class InMemoryTaskHub extends InMemoryOrchestrationBackend {
  private readonly archives = new Map<string, pb.HistoryEvent[][]>();
  override completeOrchestration(instanceId: string, token: number, actions: pb.OrchestratorAction[], status?: string): void {
    const instance = this.getInstance(instanceId);
    const executionId = instance?.executionId;
    const before = instance ? [...instance.history, ...instance.pendingEvents] : [];
    super.completeOrchestration(instanceId, token, actions, status);
    if (executionId && instance?.executionId !== executionId) {
      const archives = this.archives.get(instanceId) ?? [];
      archives.push(before); this.archives.set(instanceId, archives);
    }
  }
  getGenerations(instanceId: string): pb.HistoryEvent[][] {
    return [...(this.archives.get(instanceId) ?? []), [...(this.getInstance(instanceId)?.history ?? [])]];
  }
  getHistoryEvents(instanceId: string): pb.HistoryEvent[] { return this.getGenerations(instanceId).flat(); }
  getInstanceState(instanceId: string): OrchestrationInstance | undefined { return this.getInstance(instanceId); }
}
export class InMemoryWorker {
  private readonly registry = new Registry();
  private running = false;
  private loop?: Promise<void>;
  readonly executedActivities: { name: string; instanceId: string; taskId: number }[] = [];
  constructor(readonly hub: InMemoryTaskHub, readonly maxConcurrentActivities = 32) {
    if (!Number.isSafeInteger(maxConcurrentActivities) || maxConcurrentActivities < 1) throw new Error("Invalid worker concurrency");
  }
  addNamedOrchestrator(name: string, fn: TOrchestrator): string {
    if (this.running) throw new Error("Cannot register on a running worker");
    this.registry.addNamedOrchestrator(name, fn); return name;
  }
  addNamedActivity(name: string, fn: TActivity<TInput, TOutput>): string {
    if (this.running) throw new Error("Cannot register on a running worker");
    this.registry.addNamedActivity(name, fn); return name;
  }
  async start(): Promise<void> {
    if (this.running) throw new Error("Worker already running");
    this.running = true;
    this.loop = this.process();
  }
  async stop(): Promise<void> { this.running = false; await this.loop; }
  private async process(): Promise<void> {
    while (this.running) {
      const worked = await this.stepNext();
      if (!worked) await delay(1);
    }
  }
  async stepNext(): Promise<boolean> {
    const instance = this.hub.getNextOrchestrationWorkItem();
    if (instance) {
      try {
        const result = await new OrchestrationExecutor(this.registry, new NoOpLogger())
          .execute(instance.instanceId, instance.history, instance.pendingEvents, instance.executionId);
        this.hub.completeOrchestration(instance.instanceId, instance.completionToken, result.actions, result.customStatus);
      } catch (error) {
        this.hub.completeOrchestration(instance.instanceId, instance.completionToken, [
          newCompleteOrchestrationAction(-1, ProtoOrchestrationStatus.ORCHESTRATION_STATUS_FAILED, undefined, newFailureDetails(error)),
        ]);
      }
      return true;
    }
    const work = [];
    for (let i = 0; i < this.maxConcurrentActivities; i++) {
      const item = this.hub.getNextActivityWorkItem();
      if (!item) break;
      work.push(item);
    }
    await Promise.all(work.map(async item => {
      this.executedActivities.push({ name: item.name, instanceId: item.instanceId, taskId: item.taskId });
      try {
        const result = await new ActivityExecutor(this.registry, new NoOpLogger()).execute(item.instanceId, item.name, item.taskId, item.input);
        this.hub.completeActivity(item.instanceId, item.taskId, result);
      } catch (error) {
        this.hub.completeActivity(item.instanceId, item.taskId, undefined, error instanceof Error ? error : new Error(String(error)));
      }
    }));
    return work.length > 0;
  }
}
export class InMemoryClient extends TestOrchestrationClient {}
export { MockLanguageModelV3 };
class CompatibleMockLanguageModelV4 {
  readonly specificationVersion = "v4";
  readonly provider: string;
  readonly modelId: string;
  readonly supportedUrls: LanguageModelV3["supportedUrls"];
  readonly doGenerate: LanguageModelV3["doGenerate"];
  readonly doStream: LanguageModelV3["doStream"];
  constructor(options: ConstructorParameters<typeof MockLanguageModelV3>[0] = {}) {
    const model = new MockLanguageModelV3(options);
    this.provider = model.provider; this.modelId = model.modelId;
    this.supportedUrls = model.supportedUrls; this.doGenerate = model.doGenerate; this.doStream = model.doStream;
  }
}
type MockV4Constructor = typeof sdkTesting extends { MockLanguageModelV4: infer Constructor }
  ? Constructor : typeof CompatibleMockLanguageModelV4;
export const MockLanguageModelV4 = (Reflect.get(sdkTesting, "MockLanguageModelV4") ?? CompatibleMockLanguageModelV4) as MockV4Constructor;
export type MockLanguageModelV4 = InstanceType<typeof MockLanguageModelV4>;
export function createInMemoryHarness() {
  const hub = new InMemoryTaskHub();
  const worker = new InMemoryWorker(hub);
  const client = new InMemoryClient(hub);
  Object.defineProperty(worker, DEFAULT_DTS_CLIENT, { value: client, configurable: true });
  return { hub, worker, client, async close(): Promise<void> { await worker.stop(); await client.stop(); hub.reset(); } };
}
export type ScriptReply = { content: LanguageModelV3Content[]; finishReason: "stop" | "tool-calls" };
export const text = (value: string): ScriptReply => ({ content: [{ type: "text", text: value }], finishReason: "stop" });
export const calls = (...items: { name: string; input: unknown; id: string }[]): ScriptReply => ({
  content: items.map(i => ({ type: "tool-call" as const, toolName: i.name, toolCallId: i.id, input: JSON.stringify(i.input) })),
  finishReason: "tool-calls",
});
export function scriptedModel(script: (prompt: LanguageModelV3Prompt) => ScriptReply, specificationVersion?: "v3"): MockLanguageModelV3;
export function scriptedModel(script: (prompt: LanguageModelV3Prompt) => ScriptReply, specificationVersion: "v4"): MockLanguageModelV4;
export function scriptedModel(script: (prompt: LanguageModelV3Prompt) => ScriptReply, specificationVersion: "v3" | "v4"): MockLanguageModelV3 | MockLanguageModelV4;
export function scriptedModel(script: (prompt: LanguageModelV3Prompt) => ScriptReply, specificationVersion: "v3" | "v4" = "v3"): MockLanguageModelV3 | MockLanguageModelV4 {
  const result = (options: Parameters<LanguageModelV3["doGenerate"]>[0]) => {
    const reply = script(options.prompt);
    return {
      content: reply.content, finishReason: { unified: reply.finishReason, raw: reply.finishReason },
      usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } }, warnings: [],
    };
  };
  const options: ConstructorParameters<typeof MockLanguageModelV3>[0] = {
    doGenerate: async options => result(options),
    doStream: async options => {
      const generated = result(options);
      return {
        stream: simulateReadableStream<LanguageModelV3StreamPart>({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            ...generated.content.flatMap<LanguageModelV3StreamPart>(part => part.type === "text"
              ? [{ type: "text-start" as const, id: "text-0", providerMetadata: part.providerMetadata }, { type: "text-delta" as const, id: "text-0", delta: part.text }, { type: "text-end" as const, id: "text-0", providerMetadata: part.providerMetadata }]
              : part.type === "reasoning" ? [{ type: "reasoning-start", id: "reasoning-0", providerMetadata: part.providerMetadata }, { type: "reasoning-delta", id: "reasoning-0", delta: part.text }, { type: "reasoning-end", id: "reasoning-0", providerMetadata: part.providerMetadata }]
              : part.type === "tool-call" || part.type === "tool-result" ? [part] : []),
            { type: "finish" as const, finishReason: generated.finishReason, usage: generated.usage },
          ],
          initialDelayInMs: null, chunkDelayInMs: null,
        }),
      };
    },
  };
  return specificationVersion === "v4"
    ? new MockLanguageModelV4(options as unknown as ConstructorParameters<typeof MockLanguageModelV4>[0])
    : new MockLanguageModelV3(options);
}
