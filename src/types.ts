import type {
  LanguageModel, ModelMessage, OutputInterface, ToolSet, UIMessageChunk, LanguageModelUsage, LanguageModelResponseMetadata, FinishReason,
  ToolLoopAgentSettings, InferToolInput, ToolResultPart, CallSettings, PrepareStepFunction, FlexibleSchema,
} from "ai";
import type { ActivityContext, OrchestrationState, TOrchestrator, TActivity, TInput, TOutput, RetryPolicy } from "@microsoft/durabletask-js";
import type { History, HistoryStore, MaybePromise } from "./history.js";
import type { ToolPolicy, CompatibleTools } from "./tools.js";
import type { AgentStatus } from "./status.js";
import type { MCPClientPool } from "./mcp.js";
import type { DecisionStore } from "./decisions.js";
import type { TraceContext } from "./telemetry.js";
import type { DurableStep } from "./steps.js";
import type { DEFAULT_DTS_CLIENT } from "./default-client.js";

export interface WorkerRegistration {
  readonly [DEFAULT_DTS_CLIENT]?: DTSClient;
  addNamedOrchestrator(name: string, fn: TOrchestrator): unknown;
  addNamedActivity(name: string, fn: TActivity<TInput, TOutput>): unknown;
}
export interface DTSClient {
  scheduleNewOrchestration(orchestrator: string, input?: unknown, instanceId?: string): Promise<string>;
  getOrchestrationState(instanceId: string, fetchPayloads?: boolean): Promise<OrchestrationState | undefined>;
  waitForOrchestrationCompletion(instanceId: string, fetchPayloads?: boolean, timeout?: number): Promise<OrchestrationState | undefined>;
  raiseOrchestrationEvent(instanceId: string, eventName: string, data?: unknown): Promise<void>;
  terminateOrchestration?(instanceId: string, output?: unknown): Promise<void>;
  purgeOrchestration?(instanceId: string): Promise<unknown>;
}
export class Limits {
  readonly maxSteps: number;
  readonly throwOnMaxSteps: boolean;
  readonly stepsPerGeneration?: number;
  readonly maxGenerationBytes: number;
  readonly maxTurnsPerGeneration: number;
  constructor(options: { maxSteps?: number; throwOnMaxSteps?: boolean; stepsPerGeneration?: number; maxGenerationBytes?: number; maxTurnsPerGeneration?: number } = {}) {
    this.maxSteps = options.maxSteps ?? 100;
    this.throwOnMaxSteps = options.throwOnMaxSteps ?? false;
    this.stepsPerGeneration = options.stepsPerGeneration;
    this.maxGenerationBytes = options.maxGenerationBytes ?? 512_000;
    this.maxTurnsPerGeneration = options.maxTurnsPerGeneration ?? 20;
    for (const value of [this.maxSteps, this.stepsPerGeneration, this.maxGenerationBytes, this.maxTurnsPerGeneration]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error("Limits must be positive safe integers");
    }
  }
}
export interface StreamPublisher {
  publish(event: { instanceId: string; step: number; generation: number; chunk: UIMessageChunk; eventId?: string }): MaybePromise<void>;
}
export interface LiveStreamEvent { cursor: number; instanceId: string; step: number; generation: number; chunk: UIMessageChunk }
export interface StreamPage { events: LiveStreamEvent[]; gap?: { requestedCursor: number; firstAvailableCursor: number }; lastCursor: number }
export interface StreamSubscriber {
  read(instanceId: string, afterCursor: number): MaybePromise<LiveStreamEvent[]>;
  readPage?(instanceId: string, afterCursor: number): MaybePromise<StreamPage>;
}
export interface StreamBroker extends StreamPublisher, StreamSubscriber {
  trim(instanceId: string, throughCursor: number): MaybePromise<void>;
}
export interface RunSettings<D = undefined> {
  instanceId?: string;
  idempotencyKey?: string;
  reuseExisting?: boolean;
  depsInput?: D;
  threadId?: string;
  messages?: ModelMessage[];
  userContent?: Extract<ModelMessage, { role: "user" }>["content"];
  version?: string;
  timeoutSeconds?: number;
  turnId?: string;
  callSettings?: DurableCallSettings;
  traceContext?: TraceContext;
}
export type DurableCallSettings = Pick<CallSettings,
  "temperature" | "maxOutputTokens" | "topP" | "topK" | "presencePenalty" | "frequencyPenalty" | "stopSequences" | "seed" | "headers"
>;
type CompatiblePreparedStep<T extends ToolSet> = NonNullable<Awaited<ReturnType<PrepareStepFunction<T>>>> & {
  headers?: CallSettings["headers"]; experimental_context?: unknown; runtimeContext?: unknown; toolsContext?: Record<string, unknown>;
};
export type DurableInstructions = string | Extract<ModelMessage, { role: "system" }> | Array<Extract<ModelMessage, { role: "system" }>>;
export type DurablePrepareStep<T extends ToolSet> = (
  options: Omit<Parameters<PrepareStepFunction<T>>[0], "instructions" | "initialInstructions" | "initialMessages" | "responseMessages" | "runtimeContext" | "toolsContext" | "steps"> & {
    totalStepNumber: number; experimental_context?: unknown; runtimeContext?: unknown; toolsContext?: unknown;
    steps: DurableStep<T>[];
    instructions?: DurableInstructions;
    initialInstructions?: DurableInstructions;
    initialMessages?: ModelMessage[]; responseMessages?: ModelMessage[];
  },
) => CompatiblePreparedStep<T> | undefined | PromiseLike<CompatiblePreparedStep<T> | undefined>;
export type RunOptions<D = undefined> = RunSettings<D> & (undefined extends D ? { depsInput?: D } : { depsInput: D });
export type RunArguments<D> = undefined extends D ? [options?: RunOptions<D>] : [options: RunOptions<D>];
export interface ToolCall { toolCallId: string; toolName: string; input: unknown; context?: unknown; validationError?: string; providerOptions?: ToolResultPart["providerOptions"]; needsApproval?: boolean; deniedReason?: string; providerExecuted?: boolean }
export interface ModelTurn {
  history: History; preHistory: History; text: string; calls: ToolCall[];
  output?: unknown; validationError?: string; tokens: number;
  stepHistory?: string[]; outputContext?: WireResult["outputContext"];
  continueModel?: boolean;
  committedProjectionId?: string;
  experimental_context?: unknown;
  toolsContext?: Record<string, unknown>;
  instructions?: ToolLoopAgentSettings<never, ToolSet>["instructions"];
}
export type DurableToolCall<T extends ToolSet> = {
  [Name in keyof T & string]: { toolCallId: string; toolName: Name; input: InferToolInput<T[Name]> };
}[keyof T & string];
export interface RunState {
  prompt: string;
  userContent?: Extract<ModelMessage, { role: "user" }>["content"];
  history?: History;
  expectedHead?: string;
  threadId?: string;
  depsInput?: unknown;
  version: string;
  step: number;
  generation: number;
  cursor: number;
  corrections: number;
  turns: number;
  session?: boolean;
  started?: boolean;
  status?: AgentStatus;
  totalTokens: number;
  invocationId?: string;
  stepHistory?: string[];
  turnStartStep?: number;
  initialTurnMessagesCount?: number;
  contextValidated?: boolean;
  instructions?: ToolLoopAgentSettings<never, ToolSet>["instructions"];
  awaitingUser?: boolean;
  turnId?: string;
  completedTurnIds?: string[];
  pendingTurn?: ModelTurn;
  approvedCalls?: string[];
  experimental_context?: unknown;
  toolsContext?: Record<string, unknown>;
  callSettings?: DurableCallSettings;
  traceContext?: TraceContext;
  parentInstanceId?: string;
}
export interface WireResult {
  instanceId: string;
  text: string;
  output: unknown;
  history: History;
  steps: number;
  generation: number;
  version: string;
  totalUsage: { totalTokens: number };
  stepHistory?: string[];
  outputContext?: {
    response: Omit<LanguageModelResponseMetadata, "timestamp" | "messages"> & { timestamp: string; messages?: ModelMessage[] };
    usage: LanguageModelUsage;
    finishReason: FinishReason;
  };
}
export interface DurableAgentResult<O, T extends ToolSet = ToolSet> extends Omit<WireResult, "history" | "output"> {
  output: O;
  messages: ModelMessage[];
  toolCalls: DurableToolCall<T>[];
}
export interface MigrationInput { state: RunState; payload: unknown }
export interface ToolAttemptEvent {
  toolName: string;
  attempt: number;
  maxAttempts: number;
  error?: unknown;
  classification: "succeeded" | "business-rejection" | "infrastructure-failure";
  instanceId: string;
  generation: number;
  step: number;
  traceContext?: TraceContext;
}
export interface RunFailedEvent {
  instanceId: string;
  version: string;
  generation: number;
  step: number;
  error: { name: string; message: string };
  traceContext?: TraceContext;
}
export type DurableToolApprovalStatus = boolean | undefined | "not-applicable" | "approved" | "denied" | "user-approval"
  | { type: "not-applicable" | "approved" | "denied" | "user-approval"; reason?: string };
export type DurableToolApproval<T extends ToolSet> = boolean | ((options: {
  toolCall: DurableToolCall<T>; tools?: T; messages: ModelMessage[]; runtimeContext?: unknown; toolsContext?: unknown;
}) => MaybePromise<DurableToolApprovalStatus>) | {
  [Name in keyof T]?: DurableToolApprovalStatus | ((input: InferToolInput<T[Name]>, options: {
    toolCallId: string; messages: ModelMessage[]; runtimeContext?: unknown; toolContext?: unknown;
  }) => MaybePromise<DurableToolApprovalStatus>);
};
export interface AgentConfig<T extends ToolSet = ToolSet, O = string, DI = undefined, D = undefined> extends Pick<
  ToolLoopAgentSettings<never, T>,
  "instructions" | "toolChoice" | "activeTools" | "providerOptions"
>, DurableCallSettings {
  name: string;
  model: LanguageModel;
  client?: DTSClient;
  tools?: T & CompatibleTools<T, NoInfer<D>>;
  output?: OutputInterface<O, unknown, unknown>;
  system?: ToolLoopAgentSettings<never, T>["instructions"];
  experimental_context?: unknown;
  experimental_telemetry?: ToolLoopAgentSettings<never, T>["experimental_telemetry"] & {
    metadata?: Record<string, string | number | boolean | Array<string | number | boolean>>;
  };
  runtimeContext?: unknown;
  contextSchema?: FlexibleSchema<unknown>;
  toolsContext?: Record<string, unknown>;
  telemetry?: ToolLoopAgentSettings<never, T>["experimental_telemetry"] & { metadata?: Record<string, string | number | boolean | Array<string | number | boolean>> };
  onStepFinish?: (event: DurableStep<T>) => MaybePromise<void>;
  onStepEnd?: AgentConfig<T, O, DI, D>["onStepFinish"];
  onFinish?: (event: DurableStep<T> & { steps: DurableStep<T>[]; totalUsage: LanguageModelUsage; finalStep: DurableStep<T>; responseMessages: ModelMessage[]; output?: O }) => MaybePromise<void>;
  onEnd?: AgentConfig<T, O, DI, D>["onFinish"];
  stopWhen?: ((options: { steps: DurableStep<T>[] }) => boolean | PromiseLike<boolean>)
    | Array<(options: { steps: DurableStep<T>[] }) => boolean | PromiseLike<boolean>>;
  toolApproval?: DurableToolApproval<T>;
  maxRetries?: number;
  failRunOnToolError?: boolean;
  includeRequestResponseBodies?: boolean;
  propagateTraceHeaders?: boolean;
  version?: string;
  limits?: Limits;
  maxConcurrency?: number;
  structuredOutputRetries?: number;
  approvalTimeoutMs?: number;
  depsFactory?: (depsInput: DI, context: ActivityContext) => MaybePromise<D>;
  depsCleanup?: (deps: D) => MaybePromise<void>;
  toolPolicies?: Partial<Record<keyof T, ToolPolicy>>;
  historyStore?: HistoryStore;
  toolOutputOffloadThresholdBytes?: number;
  modelRetryPolicy?: RetryPolicy;
  streamPublisher?: StreamPublisher;
  streamSubscriber?: StreamSubscriber;
  decisionStore?: DecisionStore;
  streamOptions?: { pollIntervalMs?: number; readerTimeoutSeconds?: number };
  onToolAttempt?: (event: ToolAttemptEvent) => MaybePromise<void>;
  onRunFailed?: (event: RunFailedEvent) => MaybePromise<void>;
  previousVersions?: Record<string, AgentConfig<T, O, DI, D>>;
  migrations?: Record<string, (input: MigrationInput) => RunState>;
  mcp?: Record<string, MCPClientPool>;
  mcpToolPolicies?: Record<string, ToolPolicy>;
  prepareStep?: DurablePrepareStep<T>;
}
export type DurableAgentConfig<T extends ToolSet = ToolSet, O = string, DI = undefined, D = undefined> = AgentConfig<T, O, DI, D>;
export type VersionConfig<T extends ToolSet = ToolSet, O = string, DI = undefined, D = undefined> = AgentConfig<T, O, DI, D>;
export type DurableGenerateTextOptions<T extends ToolSet, O, DI, D> =
  { agent: import("./agent.js").DurableAgent<T, O, DI, D>; prompt: string; historyStore?: HistoryStore } & RunOptions<DI> & DurableCallSettings;
