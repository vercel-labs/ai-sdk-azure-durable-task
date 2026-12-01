import { tool, type FlexibleSchema, type Tool, type ToolResultPart } from "ai";
import { RetryPolicy } from "@microsoft/durabletask-js";

export enum ToolExecution { DURABLE = "durable", LOCAL = "local" }
export enum LocalToolMode { ORCHESTRATOR_INLINE = "orchestrator-inline", ACTIVITY_INLINE = "activity-inline" }
export interface ToolPolicyOptions {
  execution?: ToolExecution;
  localMode?: LocalToolMode;
  durable?: boolean;
  retryPolicy?: RetryPolicy;
  timeoutMs?: number;
}
export class ToolPolicy {
  readonly execution: ToolExecution;
  readonly localMode: LocalToolMode;
  readonly retryPolicy?: RetryPolicy;
  readonly timeoutMs?: number;
  constructor(options: ToolPolicyOptions = {}) {
    if (options.execution && options.durable !== undefined && (options.execution === ToolExecution.DURABLE) !== options.durable) throw new PolicyConflictError("Policy conflict: execution and durable");
    this.execution = options.execution ?? (options.durable === false ? ToolExecution.LOCAL : ToolExecution.DURABLE);
    this.localMode = options.localMode ?? LocalToolMode.ORCHESTRATOR_INLINE;
    this.retryPolicy = options.retryPolicy;
    this.timeoutMs = options.timeoutMs;
    if (this.execution === ToolExecution.LOCAL && (this.retryPolicy || this.timeoutMs !== undefined)) throw new PolicyConflictError("LOCAL execution cannot configure durable retries or timeouts");
    if (this.timeoutMs !== undefined && (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0)) throw new Error("timeoutMs must be positive");
  }
}
export interface DurableToolContext {
  instanceId: string;
  step: number;
  idempotencyKey: string;
  currentUtcDateTime: string;
  traceContext?: import("./telemetry.js").TraceContext;
}
export type CompatibleToolExecutionOptions = Parameters<NonNullable<Tool<unknown, unknown>["execute"]>>[1] & {
  experimental_context?: unknown; runtimeContext?: unknown; toolsContext?: Record<string, unknown>;
  context?: unknown;
};
export type DurableToolOptions<TDeps> = CompatibleToolExecutionOptions & { deps: TDeps; durable: DurableToolContext };
export const TOOL_POLICY = Symbol.for("ai-sdk-azure-durable-task/tool-policy");
export const TOOL_DEPS = Symbol.for("ai-sdk-azure-durable-task/tool-deps");
export type DurableToolDefinition<I, O, D> = Tool<I, O> & { [TOOL_POLICY]: ToolPolicy; [TOOL_DEPS]: (deps: D) => void };
export interface ToolRequiresDepsNotProvidedByDepsFactory<Required> {
  readonly tool_requires_deps_not_provided_by_depsFactory: Required;
}
export type CompatibleTools<T, D> = {
  [K in keyof T]: T[K] extends { [TOOL_DEPS]: (deps: infer Required) => void }
    ? undefined extends Required ? T[K] : D extends Required ? T[K] : ToolRequiresDepsNotProvidedByDepsFactory<Required>
    : T[K];
};
export interface DurableToolConfig<I, O, D> {
  description?: string;
  inputSchema: FlexibleSchema<I>;
  execute?: (input: I, options: DurableToolOptions<D>) => O | Promise<O>;
  needsApproval?: boolean | ((input: I, options: Pick<CompatibleToolExecutionOptions, "toolCallId" | "messages"> & {
    experimental_context?: unknown; runtimeContext?: unknown; toolsContext?: Record<string, unknown>;
  }) => boolean | PromiseLike<boolean>);
  toolApproval?: DurableToolConfig<I, O, D>["needsApproval"];
  contextSchema?: FlexibleSchema<unknown>;
  toModelOutput?: Tool<I, O>["toModelOutput"];
  outputSchema?: Tool<I, O>["outputSchema"];
  policy?: ToolPolicy;
  durable?: boolean;
}
export function durableTool<I, O, D = undefined>(config: DurableToolConfig<I, O, D>): DurableToolDefinition<I, O, D> {
  const { policy, durable, ...definition } = config;
  if (policy && durable !== undefined && (policy.execution === ToolExecution.DURABLE) !== durable) throw new PolicyConflictError("Policy conflict: policy and durable");
  const result = tool({ ...definition } as Tool<I, O>);
  return Object.assign(result, { [TOOL_POLICY]: policy ?? new ToolPolicy({ durable }), [TOOL_DEPS]: (_deps: D): void => {} });
}
export class NonDeterministicDepsAccessError extends Error {
  constructor() { super("Worker deps are unavailable in orchestrator-inline tools; use a durable activity."); this.name = "NonDeterministicDepsAccessError"; }
}
export class NonRetryableToolError extends Error {}
export class FatalToolError extends Error {
  constructor(message: string) { super(message); this.name = "FatalToolError"; }
}
export class PolicyConflictError extends Error {
  constructor(message: string) { super(message); this.name = "PolicyConflictError"; }
}
export interface ToolOutcome { value?: unknown; error?: boolean; modelOutput?: ToolResultPart["output"] }
export async function toToolResultMessage<I, O>(
  call: { toolCallId: string; toolName: string; input: I; providerOptions?: ToolResultPart["providerOptions"] },
  outcome: ToolOutcome, definition?: Pick<Tool<I, O>, "toModelOutput">,
): Promise<ToolResultPart> {
  type ModelOutputArgs = Parameters<NonNullable<Tool<I, O>["toModelOutput"]>>[0];
  const output: ToolResultPart["output"] = outcome.modelOutput ?? (outcome.error
    ? { type: "error-text", value: JSON.stringify(outcome.value) ?? "" }
    : definition?.toModelOutput ? await definition.toModelOutput({ toolCallId: call.toolCallId, input: call.input, output: outcome.value } as ModelOutputArgs)
    : outcome.value === undefined ? { type: "json", value: null }
    : typeof outcome.value === "string" ? { type: "text", value: outcome.value }
    : { type: "json", value: JSON.parse(JSON.stringify(outcome.value)) });
  return { type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output, providerOptions: call.providerOptions };
}
export function createDepsProxy<D>(): D {
  return new Proxy({}, {
    get() { throw new NonDeterministicDepsAccessError(); },
    set() { throw new NonDeterministicDepsAccessError(); },
    ownKeys() { throw new NonDeterministicDepsAccessError(); },
    has() { throw new NonDeterministicDepsAccessError(); },
  }) as D;
}
export { RetryPolicy };
