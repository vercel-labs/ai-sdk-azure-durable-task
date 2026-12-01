import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { OrchestrationStatus } from "@microsoft/durabletask-js";
import { createUIMessageStreamResponse, type ToolSet, type UIMessageChunk } from "ai";
import { hash, isHistoryRef } from "./history-types.js";
import type { DTSClient, DurableAgentResult, DurableToolCall, RunSettings, RunArguments, WireResult, StreamSubscriber } from "./types.js";
import type { AgentStatus, CheckpointEvent, PendingApproval } from "./status.js";
import { approvalEventName } from "./approvals.js";
import { decodeStep } from "./steps.js";
import type { AgentConfig, RunState } from "./types.js";
import { ApprovalGateChangedError, NoPendingApprovalError, DecisionAlreadyRecordedError,
  type ApprovalDecision, type DecisionStore, type PendingDecision } from "./decisions.js";
import { StreamRetentionGapError } from "./streaming.js";
import { validateTraceContext } from "./telemetry.js";
const pollBackoff = (attempt: number): number => [5, 15, 50, 100][Math.min(attempt, 3)]!;

export type ClientVersionConfig<T extends ToolSet, O> = Pick<AgentConfig<T, O>, "output" | "historyStore" | "streamSubscriber" | "experimental_context" | "runtimeContext" | "toolsContext" | "decisionStore" | "streamOptions"> & { tools?: T };
export interface ClientAgentContract<T extends ToolSet, O, DI> {
  readonly orchestratorName: string;
  readonly config: { version?: string };
  versionConfig(version: string): ClientVersionConfig<T, O>;
  initialState(prompt: string, options?: RunSettings<DI>): RunState;
}
export interface DurableClientConfig<T extends ToolSet = {}, O = string> extends ClientVersionConfig<T, O> {
  name: string;
  version?: string;
  previousVersions?: Record<string, ClientVersionConfig<T, O>>;
}
export function createDurableClient<DI = undefined, T extends ToolSet = {}, O = string>(
  sdk: DTSClient, config: DurableClientConfig<T, O>,
): DurableAgentClient<T, O, DI, undefined> {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(config.name)) throw new Error("Invalid agent name");
  const contract: ClientAgentContract<T, O, DI> = {
    orchestratorName: `agent__${config.name}`, config,
    versionConfig(version) {
      const selected = version === (config.version ?? "v1") ? config : config.previousVersions?.[version];
      if (!selected) throw new Error(`Unsupported agent version: ${version}`);
      return selected;
    },
    initialState(prompt, options = {}) {
      validateTraceContext(options.traceContext);
      const version = options.version ?? config.version ?? "v1";
      const selected = this.versionConfig(version);
      return { prompt, userContent: options.userContent, history: options.messages, depsInput: options.depsInput, threadId: options.threadId,
        version, step: 0, generation: 0, cursor: 0, corrections: 0, turns: 0, totalTokens: 0,
        experimental_context: selected.runtimeContext ?? selected.experimental_context, toolsContext: selected.toolsContext,
        callSettings: options.callSettings, traceContext: options.traceContext };
    },
  };
  return new DurableAgentClient(contract, sdk);
}

export class RunAlreadyExistsError extends Error {
  constructor(readonly instanceId: string) { super(`Run already exists: ${instanceId}`); this.name = "RunAlreadyExistsError"; }
}
export class DurableRunHandle<O, DI = undefined, T extends ToolSet = ToolSet> {
  constructor(
    readonly instanceId: string,
    private readonly sdk: DTSClient,
    private readonly hydrate: (result: WireResult) => Promise<DurableAgentResult<O, T>>,
    private readonly defaultTimeout = 60,
    private readonly subscriber?: StreamSubscriber | (() => Promise<StreamSubscriber | undefined>),
    readonly turnId?: string,
    private readonly decisionStore?: () => Promise<DecisionStore | undefined>,
    private readonly streamOptions?: () => Promise<ClientVersionConfig<T, O>["streamOptions"]>,
  ) {}
  async waitForResult(timeoutSeconds = this.defaultTimeout): Promise<DurableAgentResult<O, T>> {
    const state = await this.sdk.waitForOrchestrationCompletion(this.instanceId, true, timeoutSeconds);
    if (!state) throw new Error(`Run not found: ${this.instanceId}`);
    state.raiseIfFailed();
    if (state.runtimeStatus !== OrchestrationStatus.COMPLETED || !state.serializedOutput) throw new Error(`Run did not complete successfully: ${this.instanceId}`);
    return this.hydrate(JSON.parse(state.serializedOutput) as WireResult);
  }
  async customStatus(): Promise<AgentStatus | undefined> {
    const state = await this.sdk.getOrchestrationState(this.instanceId, true);
    if (!state) throw new Error(`Run not found: ${this.instanceId}`);
    state.raiseIfFailed();
    return state.serializedCustomStatus ? JSON.parse(state.serializedCustomStatus) as AgentStatus : undefined;
  }
  async pendingApproval(): Promise<PendingApproval | undefined> { return (await this.customStatus())?.pendingApprovals[0]; }
  async pendingDecision(): Promise<PendingDecision<T> | undefined> {
    const pending = await this.pendingApproval();
    if (!pending?.approvalToken) return;
    const store = await this.decisionStore?.();
    if (!store) throw new Error("Configure a shared decisionStore to retrieve full pending decision input; argsPreview is not authoritative.");
    const full = await store.get(this.instanceId, pending.approvalToken);
    if (!full) throw new Error("Missing authoritative pending decision");
    return full as PendingDecision<T>;
  }
  async approvePending(decision: ApprovalDecision): Promise<void> {
    if (!decision.approvalToken) throw new ApprovalGateChangedError();
    const store = await this.decisionStore?.();
    if (!store) throw new Error("approvePending requires a shared decisionStore for atomic decision receipts.");
    const deliver = async (recorded: ApprovalDecision): Promise<void> => {
      const full = await store.get(this.instanceId, recorded.approvalToken);
      if (!full || (full.kind !== "approval" && full.kind !== "deferred")) throw new NoPendingApprovalError();
      await this.sdk.raiseOrchestrationEvent(full.targetInstanceId ?? this.instanceId, approvalEventName(full.toolCallId, full.approvalToken), recorded);
      await store.markDelivered(this.instanceId, recorded.approvalToken);
    };
    const previous = await store.receipt(this.instanceId, decision.approvalToken);
    if (previous) {
      // A crash after recording but before delivery is recovered by a repeated POST.
      if (!previous.delivered) await deliver(previous);
      throw new DecisionAlreadyRecordedError({ ...previous, delivered: true });
    }
    const pending = (await this.customStatus())?.pendingApprovals.find(p => p.approvalToken === decision.approvalToken)
      ?? await this.pendingApproval();
    if (!pending || (pending.kind !== "approval" && pending.kind !== "deferred")) throw new NoPendingApprovalError();
    if (pending.approvalToken !== decision.approvalToken) throw new ApprovalGateChangedError();
    if (!await store.record(this.instanceId, decision)) {
      const recorded = await store.receipt(this.instanceId, decision.approvalToken);
      if (!recorded) throw new Error("Decision receipt disappeared");
      if (!recorded.delivered) await deliver(recorded);
      throw new DecisionAlreadyRecordedError({ ...recorded, delivered: true });
    }
    await deliver(decision);
  }
  async waitForApprovalOrCompletion(timeoutSeconds = this.defaultTimeout): Promise<PendingApproval | DurableAgentResult<O, T>> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    let attempt = 0;
    while (Date.now() < deadline) {
      const state = await this.sdk.getOrchestrationState(this.instanceId, true);
      if (!state) throw new Error(`Run not found: ${this.instanceId}`);
      state.raiseIfFailed();
      if (state.runtimeStatus === OrchestrationStatus.COMPLETED) return this.waitForResult(timeoutSeconds);
      if (state.runtimeStatus === OrchestrationStatus.TERMINATED) throw new Error("Run terminated");
      const status = state.serializedCustomStatus ? JSON.parse(state.serializedCustomStatus) as AgentStatus : undefined;
      if (status?.pendingApprovals[0]) return status.pendingApprovals[0];
      await delay(pollBackoff(attempt++));
    }
    throw new Error(`Timed out waiting for approval/completion: ${this.instanceId}`);
  }
  /** @deprecated Use approvePending with the displayed approvalToken and a shared decisionStore; this legacy method has no atomic receipt. */
  async approve(toolCallId: string, approved: boolean, options: { overrideArgs?: unknown; reason?: string; approvalToken?: string } = {}): Promise<void> {
    const approvals = (await this.customStatus())?.pendingApprovals ?? [];
    const pending = approvals.find(p => p.toolCallId === toolCallId && (!options.approvalToken || p.approvalToken === options.approvalToken))
      ?? approvals.find(p => p.toolCallId === toolCallId);
    if (!pending || pending.toolCallId !== toolCallId || pending.kind !== "approval") throw new NoPendingApprovalError();
    if (options.approvalToken && options.approvalToken !== pending.approvalToken) throw new ApprovalGateChangedError();
    await this.sdk.raiseOrchestrationEvent(pending.instanceId ?? this.instanceId, approvalEventName(toolCallId, pending.approvalToken), { approved, ...options, approvalToken: pending.approvalToken });
  }
  async deny(toolCallId: string, options: { reason?: string; approvalToken?: string } = {}): Promise<void> {
    return this.approve(toolCallId, false, options);
  }
  /** @deprecated Use approvePending with the displayed approvalToken and a shared decisionStore. */
  async approveToolCall(toolCallId: string, approved: boolean, options: { overrideArgs?: unknown; reason?: string; approvalToken?: string } = {}): Promise<void> {
    return this.approve(toolCallId, approved, options);
  }
  async resolveDeferredCall(toolCallId: string, result: unknown, options: { approvalToken?: string } = {}): Promise<void> {
    const pending = (await this.customStatus())?.pendingApprovals.find(p =>
      p.toolCallId === toolCallId && (!options.approvalToken || p.approvalToken === options.approvalToken));
    if (!pending || pending.toolCallId !== toolCallId || pending.kind !== "deferred") throw new Error("No matching deferred call");
    if (options.approvalToken && options.approvalToken !== pending.approvalToken) throw new Error("Deferred gate has changed");
    await this.sdk.raiseOrchestrationEvent(pending.instanceId ?? this.instanceId, approvalEventName(toolCallId, pending.approvalToken), { approved: true, result, approvalToken: pending.approvalToken });
  }
  async resolveDeferredTool(toolCallId: string, result: unknown, options: { approvalToken?: string } = {}): Promise<void> {
    return this.resolveDeferredCall(toolCallId, result, options);
  }
  async upgrade(targetVersion: string, payload?: unknown): Promise<void> {
    const pending = await this.pendingApproval();
    if (!pending) throw new Error("Live upgrade requires a parked approval/deferred boundary");
    if (pending.instanceId && pending.instanceId !== this.instanceId) throw new Error("Upgrade requires this orchestration's own approval boundary, not a child's");
    await this.sdk.raiseOrchestrationEvent(this.instanceId, "vercel_ai.upgrade", { targetVersion, payload });
  }
  async send(prompt: string, options: { turnId?: string; userContent?: RunState["userContent"] } = {}): Promise<string> {
    const turnId = options.turnId ?? randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(turnId)) throw new Error("turnId must be 1-64 alphanumeric, underscore or hyphen characters");
    await this.sdk.raiseOrchestrationEvent(this.instanceId, "vercel_ai.user_message", { prompt, turnId, userContent: options.userContent });
    return turnId;
  }
  async waitForTurn(timeoutSeconds = this.defaultTimeout): Promise<AgentStatus> {
    if (!this.turnId) throw new Error("This handle is not bound to a submitted session turn");
    const deadline = Date.now() + timeoutSeconds * 1000;
    let attempt = 0;
    while (Date.now() < deadline) {
      const status = await this.customStatus();
      if (status?.completedTurnIds?.includes(this.turnId) || status?.lastCompletedTurnId === this.turnId) return status;
      await delay(pollBackoff(attempt++));
    }
    throw new Error(`Timed out waiting for session turn ${this.turnId}; completion may be outside the bounded status window`);
  }
  async finish(): Promise<void> { await this.sdk.raiseOrchestrationEvent(this.instanceId, "vercel_ai.user_message", { close: true }); }
  async *stream(options: { cursor?: number; signal?: AbortSignal; timeoutSeconds?: number } = {}): AsyncGenerator<CheckpointEvent> {
    let cursor = options.cursor ?? 0;
    const deadline = Date.now() + (options.timeoutSeconds ?? this.defaultTimeout) * 1000;
    let attempt = 0;
    while (Date.now() < deadline) {
      options.signal?.throwIfAborted();
      const state = await this.sdk.getOrchestrationState(this.instanceId, true);
      if (!state) throw new Error(`Run not found: ${this.instanceId}`);
      state.raiseIfFailed();
      const status = state.serializedCustomStatus ? JSON.parse(state.serializedCustomStatus) as AgentStatus : undefined;
      if (status) {
        const events = status.recentEvents.filter(e => e.cursor > cursor);
        if (events[0] && events[0].cursor > cursor + 1) yield { cursor: events[0].cursor - 1, kind: "gap", summary: "Earlier checkpoints were evicted; refresh run state." };
        for (const event of events) { cursor = event.cursor; yield event; }
        if (status.cursor > cursor && !events.length) { cursor = status.cursor; yield { cursor, kind: "gap", summary: "Checkpoint details were truncated; refresh run state." }; }
      }
      if ([OrchestrationStatus.COMPLETED, OrchestrationStatus.TERMINATED].includes(state.runtimeStatus)) return;
      await delay(pollBackoff(attempt++), undefined, { signal: options.signal });
    }
    throw new Error(`Checkpoint stream timed out: ${this.instanceId}`);
  }
  toUIMessageStream(options: { cursor?: number; signal?: AbortSignal; pollIntervalMs?: number; readerTimeoutSeconds?: number; resolvedApprovalToken?: string; resolvedApprovalTokens?: string[] } = {}): ReadableStream<UIMessageChunk> {
    if (options.cursor !== undefined && (!Number.isSafeInteger(options.cursor) || options.cursor < 0)) throw new Error("Invalid stream cursor");
    const self = this;
    const cancelled = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, cancelled.signal]) : cancelled.signal;
    return new ReadableStream<UIMessageChunk>({
      cancel() { cancelled.abort(); },
      async start(controller) {
        try {
          const defaults = await self.streamOptions?.();
          const pollInterval = options.pollIntervalMs ?? defaults?.pollIntervalMs ?? 250;
          const timeout = options.readerTimeoutSeconds ?? defaults?.readerTimeoutSeconds ?? self.defaultTimeout;
          if (!Number.isFinite(pollInterval) || pollInterval < 1 || !Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid UI stream polling or reader timeout");
          const subscriber = typeof self.subscriber === "function" ? await self.subscriber() : self.subscriber;
          if (subscriber) {
            let cursor = options.cursor ?? 0;
            let targetStarted = !self.turnId || cursor > 0;
            let turnFinished = false;
            const resolving = new Set(options.resolvedApprovalTokens ?? (options.resolvedApprovalToken ? [options.resolvedApprovalToken] : []));
            const resolved = new Set<string>();
            const textStarts = new Set<string>(), reasoningStarts = new Set<string>();
            let framed = false;
            let opening: Extract<UIMessageChunk, { type: "start" }> | undefined;
            const priorStarts = new Map<string, UIMessageChunk>();
            if (cursor > 0) {
              const prefix = await subscriber.readPage?.(self.instanceId, 0);
              for (const event of prefix?.events ?? await subscriber.read(self.instanceId, 0)) {
                if (event.cursor > cursor) break;
                if (event.chunk.type === "start") { opening = event.chunk; priorStarts.clear(); }
                if (event.chunk.type === "text-start" || event.chunk.type === "reasoning-start") priorStarts.set(event.chunk.id, event.chunk);
              }
              if (self.turnId && opening) targetStarted = opening.messageId?.endsWith(`:${self.turnId}`) ?? false;
            }
            const drain = async (): Promise<void> => {
              const page = await subscriber.readPage?.(self.instanceId, cursor);
              if (page?.gap) throw new StreamRetentionGapError(page.gap);
              for (const event of page?.events ?? await subscriber.read(self.instanceId, cursor)) {
                cursor = event.cursor;
                if (event.chunk.type === "start" && self.turnId) targetStarted = event.chunk.messageId?.endsWith(`:${self.turnId}`) ?? false;
                if (!targetStarted) continue;
                const chunk = event.chunk;
                if (chunk.type === "start") { framed = true; textStarts.clear(); reasoningStarts.clear(); }
                else if (cursor > 0 && !framed) {
                  controller.enqueue(opening ?? { type: "start", messageId: `${self.instanceId}:root:${self.turnId ?? 0}` });
                  framed = true;
                }
                if (chunk.type === "text-start") textStarts.add(chunk.id);
                if (chunk.type === "reasoning-start") reasoningStarts.add(chunk.id);
                if ((chunk.type === "text-delta" || chunk.type === "text-end") && !textStarts.has(chunk.id)) {
                  const prior = priorStarts.get(chunk.id);
                  controller.enqueue(prior?.type === "text-start" ? prior : { type: "text-start", id: chunk.id });
                  textStarts.add(chunk.id);
                }
                if ((chunk.type === "reasoning-delta" || chunk.type === "reasoning-end") && !reasoningStarts.has(chunk.id)) {
                  const prior = priorStarts.get(chunk.id);
                  controller.enqueue(prior?.type === "reasoning-start" ? prior : { type: "reasoning-start", id: chunk.id });
                  reasoningStarts.add(chunk.id);
                }
                if (chunk.type === "data-durable-approval-resolved") {
                  const data = chunk.data as { approvalToken?: unknown };
                  if (typeof data?.approvalToken === "string") resolved.add(data.approvalToken);
                }
                controller.enqueue(event.chunk);
                controller.enqueue({ type: "data-durable-cursor", transient: true, data: { instanceId: self.instanceId, cursor } });
                if (event.chunk.type === "finish") { turnFinished = true; break; }
              }
            };
            const deadline = Date.now() + timeout * 1000;
            while (Date.now() < deadline) {
              signal.throwIfAborted();
              await drain();
              const state = await self.sdk.getOrchestrationState(self.instanceId, true);
              if (!state) throw new Error("Run not found");
              state.raiseIfFailed();
              const status = state.serializedCustomStatus ? JSON.parse(state.serializedCustomStatus) as AgentStatus : undefined;
              const completedTurn = self.turnId && (status?.completedTurnIds?.includes(self.turnId) || status?.lastCompletedTurnId === self.turnId);
              if (turnFinished || state.runtimeStatus === OrchestrationStatus.COMPLETED || completedTurn
                || (status?.pendingApprovals.length && !status.pendingApprovals.some(p => p.approvalToken && resolving.has(p.approvalToken))
                  && [...resolving].every(token => resolved.has(token)) && (!self.turnId || status.turnId === self.turnId))
                || status?.state === "WAITING_FOR_INPUT" || status?.state === "WAITING_FOR_APPROVAL"
                || (!self.turnId && status?.state === "idle")) {
                if (!turnFinished) await drain();
                controller.close(); return;
              }
              if (state.runtimeStatus === OrchestrationStatus.TERMINATED) throw new Error("Run terminated");
              await delay(pollInterval, undefined, { signal });
            }
            throw new Error("Live UI stream timed out");
          }
          controller.enqueue({ type: "start", messageId: self.instanceId });
          controller.enqueue({ type: "text-start", id: "answer" });
          const result = await self.waitForResult();
          controller.enqueue({ type: "text-delta", id: "answer", delta: result.text });
          controller.enqueue({ type: "text-end", id: "answer" });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();
        } catch (error) { if (!cancelled.signal.aborted) controller.error(error); }
      },
    });
  }
  async toUIMessageStreamResponse(options: { cursor?: number; signal?: AbortSignal; pollIntervalMs?: number; readerTimeoutSeconds?: number; resolvedApprovalToken?: string; resolvedApprovalTokens?: string[] } = {}): Promise<Response> {
    const subscriber = typeof this.subscriber === "function" ? await this.subscriber() : this.subscriber;
    let highWaterCursor = 0;
    if (subscriber) {
      if (!subscriber.readPage) throw new Error("toUIMessageStreamResponse requires StreamSubscriber.readPage for authoritative cursor and retention metadata");
      const page = await subscriber.readPage(this.instanceId, options.cursor ?? 0);
      if (page.gap) throw new StreamRetentionGapError(page.gap);
      highWaterCursor = page.lastCursor;
    }
    return createUIMessageStreamResponse({ stream: this.toUIMessageStream(options), headers: {
      "x-durable-instance-id": this.instanceId,
      "x-durable-cursor": String(highWaterCursor),
      "x-durable-replay-cursor": String(options.cursor ?? 0),
      "access-control-expose-headers": "x-durable-instance-id, x-durable-cursor, x-durable-replay-cursor",
      "cache-control": "no-cache, no-transform",
    } });
  }
}
export class DurableAgentClient<T extends ToolSet, O, DI, D> {
  constructor(readonly agent: ClientAgentContract<T, O, DI>, readonly sdk: DTSClient) {}
  private handle(instanceId: string, timeout?: number, turnId?: string): DurableRunHandle<O, DI, T> {
    const currentConfig = async (): Promise<ClientVersionConfig<T, O>> => {
      const state = await this.sdk.getOrchestrationState(instanceId, true);
      if (!state) throw new Error(`Run not found: ${instanceId}`);
      const wire = JSON.parse(state.serializedOutput || state.serializedInput || "{}") as { version?: string };
      if (!wire.version) throw new Error("Missing run version");
      return this.agent.versionConfig(wire.version);
    };
    return new DurableRunHandle(instanceId, this.sdk, async result => {
      const history = result.history;
      const config = this.agent.versionConfig(result.version);
      const store = this.agent.versionConfig(isHistoryRef(history) ? history.version ?? result.version : result.version).historyStore;
      if (isHistoryRef(history) && !store) throw new Error("HistoryStore required to hydrate result");
      const messages = isHistoryRef(history) ? await store!.get(history.__history_ref__) : history;
      if (config.output && !result.outputContext) throw new Error("Missing structured output parse context");
      const output = config.output
        ? await config.output.parseCompleteOutput({ text: result.text }, {
          ...result.outputContext!, response: { ...result.outputContext!.response, timestamp: new Date(result.outputContext!.response.timestamp) },
        }) : result.output as O;
      const steps = isHistoryRef(history) ? await store!.getSteps(history.__history_ref__) : result.stepHistory ?? [];
      const toolCalls = steps.flatMap(step => decodeStep(step).toolCalls).filter(call => !call.invalid && call.toolName in (config.tools ?? {}))
        .map(call => ({ toolCallId: call.toolCallId, toolName: call.toolName, input: call.input })) as DurableToolCall<T>[];
      return { ...result, messages, output, toolCalls };
    }, timeout, async () => {
      const state = await this.sdk.getOrchestrationState(instanceId, true);
      if (!state) throw new Error(`Run not found: ${instanceId}`);
      state.raiseIfFailed();
      const wire: unknown = JSON.parse(state.serializedOutput || state.serializedInput || "{}");
      if (!wire || typeof wire !== "object" || !("version" in wire) || typeof wire.version !== "string") throw new Error("Missing run version for stream subscriber");
      return this.agent.versionConfig(wire.version).streamSubscriber;
    }, turnId, async () => (await currentConfig()).decisionStore, async () => (await currentConfig()).streamOptions);
  }
  reconnect(instanceId: string, options: { turnId?: string } = {}): DurableRunHandle<O, DI, T> { return this.handle(instanceId, undefined, options.turnId); }
  async approvePending(instanceId: string, decision: ApprovalDecision): Promise<void> { await this.reconnect(instanceId).approvePending(decision); }
  async terminate(instanceId: string, reason: string): Promise<void> {
    if (!this.sdk.terminateOrchestration) throw new Error("This DTS client does not support terminateOrchestration");
    await this.sdk.terminateOrchestration(instanceId, { reason });
  }
  async purge(instanceId: string): Promise<void> {
    if (!this.sdk.purgeOrchestration) throw new Error("This DTS client does not support purgeOrchestration");
    const state = await this.sdk.getOrchestrationState(instanceId, false);
    if (state && ![OrchestrationStatus.COMPLETED, OrchestrationStatus.FAILED, OrchestrationStatus.TERMINATED].includes(state.runtimeStatus)) {
      throw new Error("Only terminal runs may be purged; terminate and wait first");
    }
    await this.sdk.purgeOrchestration(instanceId);
  }
  async start(prompt: string, ...args: RunArguments<DI>): Promise<DurableRunHandle<O, DI, T>> {
    return this.schedule(prompt, args[0] ?? {}, false);
  }
  async runSession(prompt: string, ...args: RunArguments<DI>): Promise<DurableRunHandle<O, DI, T>> {
    const options: RunSettings<DI> = args[0] ?? {};
    const instanceId = options.instanceId ?? (!options.idempotencyKey && options.threadId ? hash(`${this.agent.orchestratorName}:session:${options.threadId}`) : undefined);
    return this.schedule(prompt, { ...options, instanceId, reuseExisting: options.reuseExisting ?? true, turnId: options.turnId ?? randomUUID() }, true);
  }
  private async schedule(prompt: string, options: RunSettings<DI>, session: boolean): Promise<DurableRunHandle<O, DI, T>> {
    const id = options.instanceId ?? (options.idempotencyKey ? hash(`${this.agent.orchestratorName}:${options.idempotencyKey}`) : randomUUID());
    if (!id || id.length > 100) throw new Error("instanceId must be 1-100 characters");
    const validate = (state: Awaited<ReturnType<DTSClient["getOrchestrationState"]>>): void => {
      if (!state || state.name !== this.agent.orchestratorName) throw new Error("Instance belongs to a different orchestrator");
      if (session && (!state.serializedInput || !JSON.parse(state.serializedInput).session)) throw new Error("Existing instance is not a session");
      if (session && [OrchestrationStatus.COMPLETED, OrchestrationStatus.FAILED, OrchestrationStatus.TERMINATED].includes(state.runtimeStatus)) throw new Error("Cannot append to a closed session; use a new instanceId");
    };
    const deliver = async (): Promise<DurableRunHandle<O, DI, T>> => {
      const handle = this.handle(id, options.timeoutSeconds, options.turnId);
      if (session) await handle.send(prompt, { turnId: options.turnId, userContent: options.userContent });
      return handle;
    };
    const existing = await this.sdk.getOrchestrationState(id, session);
    if (existing) {
      if (!options.reuseExisting) throw new RunAlreadyExistsError(id);
      validate(existing); return deliver();
    }
    const state = { ...this.agent.initialState(session ? "" : prompt, options), session, awaitingUser: session };
    try { await this.sdk.scheduleNewOrchestration(this.agent.orchestratorName, state, id); }
    catch (error) {
      const duplicate = error instanceof Error && (("code" in error && error.code === 6) || /already exists/i.test(error.message));
      if (!duplicate) throw error;
      if (!options.reuseExisting) throw new RunAlreadyExistsError(id);
      const concurrent = await this.sdk.getOrchestrationState(id, session);
      if (!concurrent || concurrent.name !== this.agent.orchestratorName) throw error;
      validate(concurrent);
    }
    return deliver();
  }
  async run(prompt: string, ...args: RunArguments<DI>): Promise<DurableAgentResult<O, T>> {
    return (await this.start(prompt, ...args)).waitForResult(args[0]?.timeoutSeconds);
  }
}
