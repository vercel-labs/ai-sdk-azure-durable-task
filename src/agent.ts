import {
  generateText, streamText, stepCountIs, asSchema, jsonSchema, NoObjectGeneratedError, ToolLoopAgent,
  type ToolSet, type Tool, type ModelMessage,
  type OutputInterface, type StepResult, type UIMessageChunk,
} from "ai";
import {
  whenAll, whenAny, TaskFailedError, type RetryPolicy, type OrchestrationContext, type Task, type ActivityContext,
} from "@microsoft/durabletask-js";
import { hash, isHistoryRef, isToolOutputRef, type History, type HistoryStore } from "./history.js";
import { buildBoundedCustomStatus, type AgentStatus } from "./status.js";
import { ToolPolicy, TOOL_POLICY, ToolExecution, LocalToolMode, NonRetryableToolError, FatalToolError, PolicyConflictError, createDepsProxy, toToolResultMessage, durableTool, type DurableToolOptions, type ToolOutcome, type DurableToolConfig, type DurableToolDefinition, type CompatibleTools } from "./tools.js";
import { approvalGates, removePendingExternalEventWaiter, type ApprovalGateInput } from "./approvals.js";
import {
  Limits, type AgentConfig, type WorkerRegistration, type RunOptions, type RunSettings, type RunArguments, type RunState,
  type WireResult, type ToolCall, type DTSClient, type DurableAgentResult, type ModelTurn, type DurableCallSettings, type DurableGenerateTextOptions, type MigrationInput,
} from "./types.js";
import { DurableAgentClient, type DurableRunHandle } from "./client.js";
import { DEFAULT_DTS_CLIENT } from "./default-client.js";
import type { MCPToolSchema } from "./mcp.js";
import { encodeStep, decodeStep, decodeStepProjection, sumUsage, assertSerializable, appendStepMessages, stepContext, parseContext } from "./steps.js";

import { validateAgentConfig } from "./validation.js";
import { assistantMessageId, stepChunk, coalesceChunks } from "./streaming.js";
import type { PendingDecision } from "./decisions.js";
import { validateTraceContext, withTraceContext, type TraceContext } from "./telemetry.js";
import { addGrpcUserAgent } from "./grpc-user-agent.js";
interface StepInput { state: RunState; mcpTools: Record<string, MCPToolSchema[]> }
interface ToolInput { state: RunState; call: ToolCall; utc: string; preHistory: History; attempt?: number; mcp?: { serverKey: string; remoteToolName: string } }
interface ObservedTool { activity: string; input: ToolInput; policy?: RetryPolicy; started: number }
interface AppendInput { state: RunState; messages: ModelMessage[]; suffix: string; calls?: ToolCall[]; outcomes?: ToolOutcome[] }
interface HistoryUpdate { history: History; stepHistory?: string[]; stop?: boolean; output?: unknown; validationError?: string; initialTurnMessagesCount?: number; experimental_context?: unknown }
type ActivityHandler = Parameters<WorkerRegistration["addNamedActivity"]>[1];
type OrchestratorHandler = Parameters<WorkerRegistration["addNamedOrchestrator"]>[1];
interface CanonicalContracts {
  versions: Map<string, object>;
  migrations: Map<string, (input: MigrationInput) => RunState>;
}
interface RegistrationPlan extends CanonicalContracts {
  installers: Map<object, { versions: string[]; install: (worker: WorkerRegistration, canonical: () => CanonicalContracts) => void }>;
}
interface RegisteredAgent extends CanonicalContracts {
  activities: Map<string, Map<string, ActivityHandler>>;
  orchestrators: Map<string, Map<string, OrchestratorHandler>>;
}
const workerNames = new WeakMap<WorkerRegistration, Map<string, RegisteredAgent>>();
const CHILD = Symbol.for("ai-sdk-azure-durable-task/subagent");
interface ChildDescriptor {
  name: string;
  collect: (plan: Map<string, RegistrationPlan>, seen: Set<object>) => void;
  initialState: (input: unknown, context: ChildToolContext) => RunState;
  summarize: (result: WireResult) => unknown;
  projectToolOutputs: (history: History, version: string, toolCallIds: string[]) => Promise<UIMessageChunk[]>;
}
interface ChildProgress {
  resolvedDecision?: { approvalToken: string; approved: boolean; reason?: string };
  completedTools?: { history: History; version: string; toolCallIds: string[] };
}
export interface ChildToolContext {
  durable: DurableToolOptions<unknown>["durable"];
  experimental_context: unknown;
  runtimeContext?: unknown;
  toolsContext?: Record<string, unknown>;
  depsInput: unknown;
  traceContext?: TraceContext;
}
export type ChildToolOptions<DI, O, TO> = {
  description?: string;
  version?: string;
  toModelOutput?: (result: OrchestrationResult<O>) => TO;
} & (undefined extends DI
  ? { depsInput?: DI | ((input: { prompt: string }, context: ChildToolContext) => DI) }
  : { depsInput: DI | ((input: { prompt: string }, context: ChildToolContext) => DI) });
type OrchestrationResult<O> = Omit<WireResult, "output"> & { output: O };
function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === "object" && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === "function";
}
function callSettings(source: DurableCallSettings): DurableCallSettings {
  const settings: DurableCallSettings = {};
  for (const key of ["temperature", "maxOutputTokens", "topP", "topK", "presencePenalty", "frequencyPenalty", "stopSequences", "seed", "headers"] as const) {
    if (source[key] !== undefined) Object.assign(settings, { [key]: source[key] });
  }
  return settings;
}
function registrationVersion(input: unknown): string {
  const state = input && typeof input === "object" && "state" in input ? input.state : input;
  if (!state || typeof state !== "object" || !("version" in state) || typeof state.version !== "string") throw new Error("Missing registered execution version");
  return state.version;
}

export class DurableTaskAgent<T extends ToolSet = {}, O = string, DI = undefined, D = undefined> {
  readonly orchestratorName: string;
  readonly config: AgentConfig<T, O, DI, D>;
  private readonly registrations = new WeakSet<WorkerRegistration>();
  private boundClient?: DTSClient;
  private clientExplicitlyBound = false;
  constructor(config: AgentConfig<T, O, DI, D>) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(config.name)) throw new Error("Agent name must be 1-64 alphanumeric, underscore or hyphen characters");
    this.config = config; this.orchestratorName = `agent__${config.name}`;
    assertSerializable(config.runtimeContext ?? config.experimental_context, "runtimeContext");
    assertSerializable(config.toolsContext, "toolsContext");
    validateAgentConfig(config);
    if (config.system !== undefined && config.instructions !== undefined && JSON.stringify(config.system) !== JSON.stringify(config.instructions)) throw new PolicyConflictError("Conflicting system and instructions");
    if (config.maxConcurrency !== undefined && (!Number.isSafeInteger(config.maxConcurrency) || config.maxConcurrency < 1)) throw new Error("maxConcurrency must be a positive integer");
    if (config.approvalTimeoutMs !== undefined && (!Number.isFinite(config.approvalTimeoutMs) || config.approvalTimeoutMs <= 0)) throw new Error("approvalTimeoutMs must be positive");
    if (config.toolOutputOffloadThresholdBytes !== undefined && (!Number.isSafeInteger(config.toolOutputOffloadThresholdBytes) || config.toolOutputOffloadThresholdBytes < 1)) throw new Error("toolOutputOffloadThresholdBytes must be a positive safe integer");
    for (const [name, definition] of Object.entries(config.tools ?? {})) {
      const inline = TOOL_POLICY in definition ? definition[TOOL_POLICY] as ToolPolicy : undefined;
      const external = config.toolPolicies?.[name];
      if (inline && external && JSON.stringify(inline) !== JSON.stringify(external)) throw new PolicyConflictError(`Policy conflict: ${name}`);
    }
  }
  versionConfig(version: string): AgentConfig<T, O, DI, D> {
    if (version === (this.config.version ?? "v1")) return this.config;
    const previous = this.config.previousVersions?.[version];
    if (!previous) throw new Error(`Unsupported agent version: ${version}`);
    return previous;
  }
  private async messages(history: History | undefined, version: string): Promise<ModelMessage[]> {
    if (!history) return [];
    if (isHistoryRef(history)) {
      const store = this.versionConfig(history.version ?? version).historyStore;
      if (!store) throw new Error("HistoryStore required for reference");
      return store.get(history.__history_ref__);
    }
    return history;
  }
  private async stepHistory(state: RunState): Promise<string[]> {
    if (state.history && isHistoryRef(state.history)) {
      const store = this.versionConfig(state.history.version ?? state.version).historyStore;
      if (!store) throw new Error("HistoryStore required for step history");
      return store.getSteps(state.history.__history_ref__);
    }
    return state.stepHistory ?? [];
  }
  private async save(state: RunState, messages: ModelMessage[], suffix: string, instanceId: string, steps: string[] = []): Promise<History> {
    const store = this.versionConfig(state.version).historyStore;
    if (!store) return messages;
    const key = hash(`${instanceId}:${this.config.name}:${state.invocationId}:${state.generation}:${state.step}:${state.turns}:${suffix}:${hash(JSON.stringify({ messages, steps }))}`);
    await store.put(key, messages, steps);
    return { __history_ref__: key, version: state.version };
  }
  private async finishStep(state: RunState, encoded: string[], terminal: boolean): Promise<boolean> {
    const config = this.versionConfig(state.version);
    const steps = encoded.map(data => decodeStep<T>(data)).filter(step => step.stepNumber >= (state.turnStartStep ?? 0));
    const last = steps.at(-1);
    if (!last) throw new Error("Missing persisted model step");
    await config.onStepFinish?.(last);
    if (config.onStepEnd !== config.onStepFinish) await config.onStepEnd?.(last);
    const conditions = config.stopWhen ? Array.isArray(config.stopWhen) ? config.stopWhen : [config.stopWhen] : [];
    let stop = terminal;
    const limits = config.limits ?? new Limits();
    if (!limits.throwOnMaxSteps && steps.length >= limits.maxSteps) stop = true;
    for (const condition of conditions) if (await condition({ steps })) stop = true;
    return stop;
  }
  private async finishRun(state: RunState, encoded: string[], output?: unknown): Promise<void> {
    const steps = encoded.map(data => decodeStep<T>(data)).filter(step => step.stepNumber >= (state.turnStartStep ?? 0));
    const last = steps.at(-1);
    if (!last) throw new Error("Missing persisted final model step");
    const config = this.versionConfig(state.version);
    const totalUsage = sumUsage(steps);
    const event = { ...last, steps, usage: totalUsage, totalUsage, finalStep: last,
      output: output as O,
      content: steps.flatMap(step => step.content),
      files: steps.flatMap(step => step.files), sources: steps.flatMap(step => step.sources),
      toolCalls: steps.flatMap(step => step.toolCalls), staticToolCalls: steps.flatMap(step => step.staticToolCalls),
      dynamicToolCalls: steps.flatMap(step => step.dynamicToolCalls),
      toolResults: steps.flatMap(step => step.toolResults), staticToolResults: steps.flatMap(step => step.staticToolResults),
      dynamicToolResults: steps.flatMap(step => step.dynamicToolResults), warnings: steps.flatMap(step => step.warnings ?? []),
      responseMessages: steps.flatMap(step => step.response.messages) };
    await config.onFinish?.(event);
    if (config.onEnd !== config.onFinish) await config.onEnd?.(event);
  }
  private async finalizeOutput(state: RunState, step: Pick<StepResult<T>, "text" | "response" | "usage" | "finishReason">): Promise<Pick<ModelTurn, "output" | "validationError">> {
    const config = this.versionConfig(state.version);
    try {
      return { output: config.output
        ? await config.output.parseCompleteOutput({ text: step.text }, { response: step.response, usage: step.usage, finishReason: step.finishReason })
        : step.text };
    } catch (error) {
      if (!NoObjectGeneratedError.isInstance(error)) throw error;
      return { validationError: `${error.message}${error.cause instanceof Error ? ` ${error.cause.message}` : ""}` };
    }
  }
  private async modelStep(ctx: ActivityContext, input: StepInput): Promise<ModelTurn> {
    const { state } = input;
    const config = this.versionConfig(state.version);
    const messages = await this.messages(state.history, state.version);
    const encoded = await this.stepHistory(state);
    const priorSteps = encoded.map(data => decodeStep<T>(data)).filter(step => step.stepNumber >= (state.turnStartStep ?? 0));
    const schemaTools: ToolSet = {};
    for (const [name, definition] of Object.entries(config.tools ?? {})) {
      const { execute: _execute, needsApproval: _approval, toolApproval: _toolApproval, contextSchema: _contextSchema, onInputAvailable: _available, onInputStart: _start, onInputDelta: _delta, ...schema } = definition as Tool<unknown, unknown> & { toolApproval?: unknown; contextSchema?: unknown };
      schemaTools[name] = schema;
    }
    for (const [server, tools] of Object.entries(input.mcpTools)) {
      for (const definition of tools) schemaTools[`${server}__${definition.name}`] = { description: definition.description, inputSchema: jsonSchema(await definition.schema) };
    }
    const rawOutput: OutputInterface<string, unknown, unknown> | undefined = config.output
      ? { ...config.output, parseCompleteOutput: async ({ text }) => text } : undefined;
    const context = "experimental_context" in state ? state.experimental_context : config.experimental_context;
    const prepared = await config.prepareStep?.({
      model: config.model, messages, stepNumber: state.step - (state.turnStartStep ?? 0), totalStepNumber: state.step,
      steps: priorSteps, experimental_context: context, runtimeContext: context, toolsContext: state.toolsContext ?? config.toolsContext,
      instructions: state.instructions ?? config.instructions ?? config.system, initialInstructions: config.instructions ?? config.system,
      initialMessages: messages.slice(0, state.initialTurnMessagesCount ?? messages.length),
      responseMessages: messages.slice(state.initialTurnMessagesCount ?? messages.length),
    });
    const newContext = prepared && stepContext(prepared);
    const preparedContext = newContext === undefined ? context : await parseContext(newContext, config.contextSchema, "runtimeContext");
    let toolsContext = prepared?.toolsContext ?? state.toolsContext ?? config.toolsContext;
    assertSerializable(preparedContext, "prepareStep runtimeContext/experimental_context");
    assertSerializable(toolsContext, "prepareStep toolsContext");
    const telemetry = config.telemetry ?? config.experimental_telemetry;
    const options = {
      ...callSettings(config), ...state.callSettings,
      model: config.model, tools: schemaTools as T, system: state.instructions ?? config.system ?? config.instructions,
      instructions: state.instructions ?? config.instructions ?? config.system, messages,
      toolChoice: config.toolChoice, activeTools: config.activeTools, providerOptions: config.providerOptions,
      experimental_context: preparedContext, runtimeContext: preparedContext, toolsContext,
      headers: prepared?.headers ?? state.callSettings?.headers ?? config.headers,
      experimental_telemetry: telemetry ? { ...telemetry,
        metadata: { ...Reflect.get(telemetry, "metadata"), durable_instance_id: ctx.orchestrationId,
          durable_generation: state.generation, durable_step: state.step, traceparent: state.traceContext?.traceparent ?? "" } } : undefined,
      prepareStep: prepared ? () => ({
        ...prepared,
        system: Reflect.get(prepared, "system") ?? Reflect.get(prepared, "instructions"),
        instructions: Reflect.get(prepared, "instructions") ?? Reflect.get(prepared, "system"),
        experimental_context: preparedContext, runtimeContext: preparedContext,
      }) : undefined,
      experimental_include: { requestBody: config.includeRequestResponseBodies === true, responseBody: config.includeRequestResponseBodies === true },
      include: { requestBody: config.includeRequestResponseBodies === true, responseBody: config.includeRequestResponseBodies === true },
      stopWhen: stepCountIs(1), maxRetries: config.maxRetries ?? 2, output: rawOutput,
    };
    Object.assign(options, { telemetry: options.experimental_telemetry });
    if (config.propagateTraceHeaders && state.traceContext) options.headers = { ...options.headers, ...state.traceContext };
    let generated;
    const ui: UIMessageChunk[] = [];
    if (config.streamPublisher) {
      const streamed = streamText(options as unknown as Parameters<typeof streamText<T>>[0]);
      for await (const chunk of streamed.toUIMessageStream({ sendSources: true })) {
        if (chunk.type !== "start" && chunk.type !== "finish") ui.push(stepChunk(chunk, state.step));
      }
      generated = { text: await streamed.text, toolCalls: await streamed.toolCalls, response: await streamed.response, usage: await streamed.usage, finishReason: await streamed.finishReason, steps: await streamed.steps };
    } else { generated = await generateText(options as unknown as Parameters<typeof generateText<T>>[0]); }
    const next = appendStepMessages(messages, generated.response.messages);
    const nativeStep = generated.steps[0];
    if (!nativeStep) throw new Error("AI SDK did not return a model step");
    toolsContext = Reflect.get(nativeStep, "toolsContext") as Record<string, unknown> | undefined ?? toolsContext;
    assertSerializable(toolsContext, "toolsContext");
    const encodedStep = encodeStep(nativeStep, state.step, config.streamPublisher ? coalesceChunks(ui) : undefined, config.includeRequestResponseBodies);
    encoded.push(encodedStep);
    const history = await this.save(state, next, "model", ctx.orchestrationId, encoded);
    const resolved = new Set(next.slice(messages.length).flatMap(message =>
      typeof message.content === "string" ? [] : message.content.flatMap(part => part.type === "tool-result" ? [part.toolCallId] : [])));
    const pending = generated.toolCalls.filter(call => !resolved.has(call.toolCallId));
    const calls: ToolCall[] = pending.map(call => ({
      toolCallId: call.toolCallId, toolName: call.toolName, input: call.input,
      validationError: call.invalid ? String(call.error) : undefined,
      providerExecuted: call.providerExecuted, providerOptions: call.providerMetadata,
    }));
    for (const call of calls) {
      if (call.providerExecuted) throw new Error(`Provider-executed tool has no completed provider result: ${call.toolName}`);
      const definition = config.tools?.[call.toolName];
      if (call.validationError) continue;
      const approval = (definition ? Reflect.get(definition, "toolApproval") ?? definition.needsApproval : undefined) as Tool<unknown, unknown>["needsApproval"];
      const toolContextSchema = definition ? Reflect.get(definition, "contextSchema") as import("ai").FlexibleSchema<unknown> | undefined : undefined;
      if (toolContextSchema) call.context = await parseContext(toolsContext?.[call.toolName], toolContextSchema, `tool context ${call.toolName}`);
      const approvalOptions = { toolCallId: call.toolCallId, messages, experimental_context: preparedContext,
        runtimeContext: preparedContext, toolsContext, context: "context" in call ? call.context : toolsContext?.[call.toolName] };
      let decision: import("./types.js").DurableToolApprovalStatus;
      if (typeof config.toolApproval === "function") decision = await config.toolApproval({
        toolCall: call as import("./types.js").DurableToolCall<T>, tools: config.tools, messages,
        runtimeContext: preparedContext, toolsContext,
      });
      else if (config.toolApproval && typeof config.toolApproval === "object") {
        const rule = config.toolApproval[call.toolName];
        decision = typeof rule === "function" ? await rule(call.input as import("ai").InferToolInput<T[string]>, {
          ...approvalOptions, toolContext: approvalOptions.context,
        }) : rule;
      } else if (typeof config.toolApproval === "boolean") decision = config.toolApproval;
      else decision = undefined;
      if (decision === undefined) decision = typeof approval === "function" ? await approval(call.input, approvalOptions) : approval;
      const status = typeof decision === "object" ? decision.type : decision;
      call.needsApproval = status === true || status === "user-approval";
      if (status === "denied") call.deniedReason = typeof decision === "object" ? decision.reason ?? "Execution denied" : "Execution denied";
    }
    if (calls.some(c => Buffer.byteLength(c.toolCallId) > 128 || Buffer.byteLength(c.toolName) > 128)) throw new Error("Tool identity exceeds 128-byte status budget");
    if (new Set(calls.map(call => call.toolCallId)).size !== calls.length) throw new Error("Duplicate pending tool-call identity");
    const result: ModelTurn = { history, preHistory: state.history ?? [], text: generated.text, calls, tokens: generated.usage.totalTokens ?? 0, stepHistory: isHistoryRef(history) ? undefined : encoded, experimental_context: stepContext(nativeStep) ?? preparedContext };
    result.toolsContext = toolsContext;
    result.instructions = (prepared ? Reflect.get(prepared, "instructions") ?? Reflect.get(prepared, "system") : undefined)
      ?? state.instructions ?? config.instructions ?? config.system;
    if (config.streamPublisher) result.committedProjectionId = hash(encodedStep);
    const { messages: _messages, ...metadata } = generated.response;
    result.outputContext = { response: { ...metadata, timestamp: metadata.timestamp.toISOString() }, usage: generated.usage, finishReason: generated.finishReason };
    result.continueModel = !calls.length && generated.toolCalls.length > 0 && generated.finishReason === "tool-calls";
    if (!calls.length) {
      const stop = await this.finishStep(state, encoded, !result.continueModel || state.corrections > 0);
      if (stop) {
        result.continueModel = false;
        Object.assign(result, await this.finalizeOutput(state, nativeStep));
        if (!result.validationError) await this.finishRun(state, encoded, result.output);
      }
    }
    return result;
  }
  private async publishUI(instanceId: string, state: RunState, chunks: UIMessageChunk[], key: string): Promise<void> {
    const publisher = this.versionConfig(state.version).streamPublisher;
    if (!publisher) return;
    chunks = coalesceChunks(chunks);
    for (let index = 0; index < chunks.length; index++) {
      await publisher.publish({ instanceId, step: state.step, generation: state.generation,
        eventId: `${assistantMessageId(instanceId, state)}:${state.generation}:${state.step}:${key}:${index}`, chunk: chunks[index]! });
    }
  }
  private async executeTool(ctx: ActivityContext, input: ToolInput): Promise<ToolOutcome> {
    const config = this.versionConfig(input.state.version);
    const policy = this.policyFor(config, input.call.toolName);
    const controller = new AbortController();
    let deps: D | undefined, created = false, cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (!created || cleaned) return;
      cleaned = true;
      if (config.depsCleanup) await config.depsCleanup(deps as D);
      else if (deps && (typeof deps === "object" || typeof deps === "function")) {
        const asyncDispose: unknown = Symbol.asyncDispose in deps ? deps[Symbol.asyncDispose] : undefined;
        const dispose: unknown = Symbol.dispose in deps ? deps[Symbol.dispose] : undefined;
        if (typeof asyncDispose === "function") await asyncDispose.call(deps);
        else if (typeof dispose === "function") dispose.call(deps);
      }
    };
    let timer: NodeJS.Timeout | undefined;
    const timeout = policy.timeoutMs ? new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`Tool timed out after ${policy.timeoutMs}ms`);
        controller.abort(error); reject(error);
      }, policy.timeoutMs);
    }) : undefined;
    const execution = (async (): Promise<ToolOutcome> => {
      try {
        if (config.depsFactory) { deps = await config.depsFactory(input.state.depsInput as DI, ctx); created = true; }
        controller.signal.throwIfAborted();
        const options: DurableToolOptions<D | undefined> = {
          toolCallId: input.call.toolCallId, messages: await this.messages(input.preHistory, input.state.version),
          deps, abortSignal: controller.signal, experimental_context: input.state.experimental_context,
          context: (input.state.toolsContext ?? config.toolsContext)?.[input.call.toolName],
          durable: { instanceId: ctx.orchestrationId, step: input.state.step, idempotencyKey: this.effectKey(ctx.orchestrationId, input.state, input.call), currentUtcDateTime: input.utc, traceContext: input.state.traceContext },
        };
        Object.assign(options, { runtimeContext: input.state.experimental_context,
          toolsContext: input.state.toolsContext ?? config.toolsContext });
        const nativeDefinition = config.tools?.[input.call.toolName];
        options.context = "context" in input.call ? input.call.context : await parseContext(options.context,
          nativeDefinition ? Reflect.get(nativeDefinition, "contextSchema") as import("ai").FlexibleSchema<unknown> | undefined : undefined,
          `tool context ${input.call.toolName}`);
        controller.signal.throwIfAborted();
        if (input.mcp) {
          const pool = config.mcp?.[input.mcp.serverKey];
          if (!pool) throw new Error(`Unknown MCP server: ${input.mcp.serverKey}`);
          return await pool.executeTool(input.mcp.remoteToolName, input.call.input, options);
        }
        const definition = config.tools?.[input.call.toolName] as Tool<unknown, unknown> | undefined;
        if (!definition?.execute) throw new Error(`Unknown executable tool: ${input.call.toolName}`);
        const result = await definition.execute(input.call.input, options);
        if (isAsyncIterable(result)) {
          let final: unknown;
          let yielded = false;
          for await (const value of result) { final = value; yielded = true; }
          if (!yielded) throw new Error("Streaming tool completed without an output");
          return { value: final };
        }
        return { value: result };
      } catch (error) {
        if (error instanceof NonRetryableToolError && !config.failRunOnToolError) return { error: true, value: { error: error.message } };
        throw error;
      } finally { await cleanup(); }
    })();
    let outcome: ToolOutcome | undefined, failure: unknown, failed = false;
    try { outcome = await (timeout ? Promise.race([execution, timeout]) : execution); }
    catch (error) { failed = true; failure = error; }
    finally {
      clearTimeout(timer);
      try { await cleanup(); }
      catch (error) { failure = failed ? new AggregateError([failure, error], "Tool execution and cleanup failed") : error; failed = true; }
    }
    await config.onToolAttempt?.({
      toolName: input.call.toolName, attempt: input.attempt ?? 1,
      maxAttempts: policy.execution === ToolExecution.LOCAL ? 1 : policy.retryPolicy?.maxNumberOfAttempts ?? 1,
      error: failed ? failure : outcome?.error ? outcome.value : undefined,
      classification: failed ? "infrastructure-failure" : outcome?.error ? "business-rejection" : "succeeded",
      instanceId: ctx.orchestrationId, generation: input.state.generation, step: input.state.step, traceContext: input.state.traceContext,
    });
    if (failed) throw failure;
    if (config.historyStore) {
      const serialized = JSON.stringify(outcome!.value);
      if (serialized !== undefined && Buffer.byteLength(serialized) > (config.toolOutputOffloadThresholdBytes ?? 32_768)) {
        const key = hash(`tool-output:${this.effectKey(ctx.orchestrationId, input.state, input.call)}:${hash(JSON.stringify(outcome))}`);
        // Persist the whole outcome so MCP model-output variants are also kept off the wire.
        await config.historyStore.put(key, [{ role: "user", content: JSON.stringify(outcome) }]);
        return { value: { __tool_output_ref__: key }, ...(outcome!.error ? { error: true } : {}) };
      }
    }
    return outcome!;
  }
  private async *observeToolBatch(ctx: OrchestrationContext, tasks: Task<unknown>[], observed: Map<number, ObservedTool>,
    config: AgentConfig<T, O, DI, D>, onChildStatus?: (data: unknown) => AsyncGenerator<Task<unknown>, void, unknown>):
    AsyncGenerator<Task<unknown>, unknown[], unknown> {
    const pending = new Map<Task<unknown>, { index: number; attempt: number; timer: boolean }>(
      tasks.map((task, index) => [task, { index, attempt: 1, timer: false }]));
    const values: unknown[] = [], failures = new Map<number, unknown>();
    let notification = onChildStatus ? ctx.waitForExternalEvent("vercel_ai.child_status") : undefined;
    while (pending.size) {
      const winner = (yield whenAny([...pending.keys(), ...notification ? [notification] : []])) as Task<unknown>;
      if (winner === notification) {
        yield* onChildStatus!(notification!.getResult());
        notification = ctx.waitForExternalEvent("vercel_ai.child_status"); continue;
      }
      const current = pending.get(winner)!;
      pending.delete(winner);
      const retry = observed.get(current.index);
      if (current.timer) {
        if (!retry) throw new Error("Missing observed retry contract");
        pending.set(ctx.callActivity(retry.activity, { ...retry.input, attempt: current.attempt }), { ...current, timer: false });
        continue;
      }
      if (!winner.isFailed) { values[current.index] = winner.getResult(); continue; }
      const failure = winner.getException(), policy = retry?.policy;
      if (!retry || !policy || current.attempt >= policy.maxNumberOfAttempts) { failures.set(current.index, failure); continue; }
      const details = failure instanceof TaskFailedError ? failure.details
        : { errorType: failure instanceof Error ? failure.name : "Error", message: String(failure) };
      if (!policy.shouldRetry(details)) { failures.set(current.index, failure); continue; }
      const interval = Math.min(policy.firstRetryIntervalInMilliseconds * policy.backoffCoefficient ** (current.attempt - 1),
        policy.maxRetryIntervalInMilliseconds < 0 ? Infinity : policy.maxRetryIntervalInMilliseconds);
      if (policy.retryTimeoutInMilliseconds >= 0 && ctx.currentUtcDateTime.getTime() - retry.started + interval > policy.retryTimeoutInMilliseconds) {
        failures.set(current.index, failure); continue;
      }
      pending.set(ctx.createTimer(interval / 1000), { ...current, attempt: current.attempt + 1, timer: true });
    }
    while (notification?.isComplete) {
      yield* onChildStatus!(notification.getResult());
      notification = ctx.waitForExternalEvent("vercel_ai.child_status");
    }
    if (notification) removePendingExternalEventWaiter(ctx, "vercel_ai.child_status", notification);
    for (const [index, failure] of failures) values[index] = this.toolFailure(failure, config);
    return values;
  }
  private toolFailure(failure: unknown, config: AgentConfig<T, O, DI, D>): ToolOutcome {
    const details = failure instanceof TaskFailedError ? failure.details : undefined;
    const type = details?.errorType ?? (failure instanceof Error ? failure.name : "");
    if (type.includes("FatalToolError")) throw new FatalToolError(details?.message ?? String(failure));
    if (config.failRunOnToolError || /FatalToolError|NonDeterministicDepsAccessError|PolicyConflictError/.test(type)) throw failure;
    return { error: true, value: { error: details?.message ?? (failure instanceof Error ? failure.message : String(failure)) } };
  }
  private effectKey(instanceId: string, state: RunState, call: ToolCall): string {
    return hash(`${instanceId}:${this.config.name}:${state.invocationId ?? "root"}:${state.step}:${call.toolCallId}`);
  }
  private policyFor(config: AgentConfig<T, O, DI, D>, name: string): ToolPolicy {
    const definition = config.tools?.[name];
    const attached = definition && TOOL_POLICY in definition ? definition[TOOL_POLICY] as ToolPolicy : undefined;
    return config.mcpToolPolicies?.[name] ?? config.toolPolicies?.[name] ?? attached ?? new ToolPolicy();
  }
  private collectRegistration(plan: Map<string, RegistrationPlan>, seen: Set<object>): void {
    if (seen.has(this)) return;
    seen.add(this);
    const entry: RegistrationPlan = plan.get(this.orchestratorName) ?? { versions: new Map(), migrations: new Map(), installers: new Map() };
    const versions = [[this.config.version ?? "v1", this.config] as const, ...Object.entries(this.config.previousVersions ?? {})];
    for (const [version, config] of versions) {
      if (entry.versions.has(version) && entry.versions.get(version) !== config) throw new PolicyConflictError(`Conflicting registration: ${this.orchestratorName}@${version}`);
      entry.versions.set(version, config);
      for (const [transition, migrate] of Object.entries(config.migrations ?? {})) {
        const existing = entry.migrations.get(transition);
        if (existing && existing !== migrate) throw new PolicyConflictError(`Conflicting migration: ${this.orchestratorName}@${transition}`);
        entry.migrations.set(transition, migrate);
      }
    }
    entry.installers.set(this, { versions: versions.map(([version]) => version), install: (worker, canonical) => this.install(worker, canonical) });
    plan.set(this.orchestratorName, entry);
    for (const [, config] of versions) {
      for (const tool of Object.values(config.tools ?? {})) if (CHILD in tool) (tool[CHILD] as ChildDescriptor).collect(plan, seen);
    }
  }
  register<W extends WorkerRegistration>(worker: W): W {
    if (!this.config.client && !this.clientExplicitlyBound && worker[DEFAULT_DTS_CLIENT]) this.boundClient = worker[DEFAULT_DTS_CLIENT];
    addGrpcUserAgent(worker);
    if (this.registrations.has(worker)) return worker;
    const plan = new Map<string, RegistrationPlan>();
    this.collectRegistration(plan, new Set());
    const names = workerNames.get(worker) ?? new Map<string, RegisteredAgent>();
    for (const [name, entry] of plan) {
      for (const [version, config] of entry.versions) {
        const old = names.get(name)?.versions.get(version);
        if (old && old !== config) throw new PolicyConflictError(`Conflicting registration: ${name}@${version}`);
      }
      for (const [transition, migrate] of entry.migrations) {
        const old = names.get(name)?.migrations.get(transition);
        if (old && old !== migrate) throw new PolicyConflictError(`Conflicting migration: ${name}@${transition}`);
      }
    }
    const staged = new Map<string, RegisteredAgent>();
    for (const [name, entry] of plan) {
      const old = names.get(name);
      const record: RegisteredAgent = {
        versions: new Map([...old?.versions ?? [], ...entry.versions]),
        migrations: new Map([...old?.migrations ?? [], ...entry.migrations]),
        activities: new Map([...old?.activities ?? []].map(([key, handlers]) => [key, new Map(handlers)])),
        orchestrators: new Map([...old?.orchestrators ?? []].map(([key, handlers]) => [key, new Map(handlers)])),
      };
      for (const installer of entry.installers.values()) {
        const capture: WorkerRegistration = {
          addNamedActivity(key, handler) {
            const handlers = record.activities.get(key) ?? new Map<string, ActivityHandler>();
            for (const version of installer.versions) if (!handlers.has(version)) handlers.set(version, handler);
            record.activities.set(key, handlers);
          },
          addNamedOrchestrator(key, handler) {
            const handlers = record.orchestrators.get(key) ?? new Map<string, OrchestratorHandler>();
            for (const version of installer.versions) if (!handlers.has(version)) handlers.set(version, handler);
            record.orchestrators.set(key, handlers);
          },
        };
        installer.install(capture, () => {
          const canonical = names.get(name);
          if (!canonical) throw new Error(`Unregistered agent contract: ${name}`);
          return canonical;
        });
      }
      staged.set(name, record);
    }
    for (const [name, record] of staged) {
      const old = names.get(name);
      for (const key of record.activities.keys()) if (!old?.activities.has(key)) {
        worker.addNamedActivity(key, (ctx, input) => {
          const handler = names.get(name)?.activities.get(key)?.get(registrationVersion(input));
          if (!handler) throw new Error(`Unregistered activity contract: ${key}@${registrationVersion(input)}`);
          const state = input && typeof input === "object" && "state" in input ? input.state : input;
          const traceContext = state && typeof state === "object" && "traceContext" in state ? state.traceContext as TraceContext | undefined : undefined;
          return withTraceContext(traceContext, () => handler(ctx, input));
        });
      }
      for (const key of record.orchestrators.keys()) if (!old?.orchestrators.has(key)) {
        worker.addNamedOrchestrator(key, async function* (ctx, input) {
          const handler = names.get(name)?.orchestrators.get(key)?.get(registrationVersion(input));
          if (!handler) throw new Error(`Unregistered orchestration contract: ${key}@${registrationVersion(input)}`);
          return yield* handler(ctx, input);
        });
      }
    }
    for (const [name, record] of staged) names.set(name, record);
    workerNames.set(worker, names);
    this.registrations.add(worker);
    return worker;
  }
  private install(worker: WorkerRegistration, canonical: () => CanonicalContracts): void {
    const self = this;
    worker.addNamedActivity(`${this.orchestratorName}__init`, async (ctx, state: RunState) => {
      const store = self.versionConfig(state.version).historyStore;
      let expectedHead = state.expectedHead;
      let history = state.history;
      if (!history && state.threadId && store) {
        expectedHead = await store.head(state.threadId);
        if (expectedHead) history = { __history_ref__: expectedHead, version: state.version };
      }
      const steps = state.turns ? await self.stepHistory(state) : [];
      const messages = [...await self.messages(history, state.version), { role: "user" as const, content: state.userContent ?? state.prompt }];
      const saved = await self.save(state, messages, "init", ctx.orchestrationId, steps);
      const config = self.versionConfig(state.version);
      const context = state.contextValidated ? state.experimental_context
        : await parseContext(state.experimental_context, config.contextSchema, "runtimeContext");
      assertSerializable(context, "runtimeContext");
      return { history: saved, stepHistory: isHistoryRef(saved) ? undefined : steps, expectedHead,
        initialTurnMessagesCount: messages.length, experimental_context: context };
    });
    worker.addNamedActivity(`${this.orchestratorName}__model_step`, (ctx, input: StepInput) => self.modelStep(ctx, input));
    worker.addNamedActivity(`${this.orchestratorName}__project_model`, async (ctx, input: { state: RunState; projectionId: string }) => {
      const { state, projectionId } = input;
      const encoded = (await self.stepHistory(state)).at(-1);
      if (!encoded) throw new Error("Missing committed model projection");
      const chunks = decodeStepProjection(encoded);
      if (!chunks) throw new Error("Missing UI projection in committed model snapshot");
      if (hash(encoded) !== projectionId) throw new Error("Committed model projection identity mismatch");
      if (state.step === (state.turnStartStep ?? 0)) {
        await self.publishUI(ctx.orchestrationId, state, [{ type: "start", messageId: assistantMessageId(ctx.orchestrationId, state) }], "start");
      }
      await self.publishUI(ctx.orchestrationId, state, [{
        type: "data-durable-model-committed", transient: true, data: { projectionId, step: state.step },
      }, ...chunks], `model:${projectionId}`);
      return null;
    });
    worker.addNamedActivity(`${this.orchestratorName}__history_append`, async (ctx, input: AppendInput) => {
      const config = self.versionConfig(input.state.version);
      const steps = await self.stepHistory(input.state);
      let appended = input.messages, stop = false;
      let finalized: Pick<ModelTurn, "output" | "validationError"> = {};
      if (input.calls && input.outcomes) {
        input.outcomes = await Promise.all(input.outcomes.map(async outcome => {
          if (!isToolOutputRef(outcome.value)) return outcome;
          if (!config.historyStore) throw new Error("HistoryStore required for tool output reference");
          const snapshot = await config.historyStore.get(outcome.value.__tool_output_ref__);
          const stored = snapshot[0];
          if (snapshot.length !== 1 || stored?.role !== "user" || typeof stored.content !== "string") throw new Error("Invalid tool output snapshot");
          return JSON.parse(stored.content) as ToolOutcome;
        }));
        const results = await Promise.all(input.calls.map((call, i) =>
          toToolResultMessage(call, input.outcomes![i]!, config.tools?.[call.toolName] as Tool<unknown, unknown> | undefined)));
        appended = [{ role: "tool", content: results }];
        const last = decodeStep(steps.at(-1)!);
        const extra = input.calls.map((call, i) => ({
          type: input.outcomes![i]!.modelOutput?.type === "execution-denied" ? "tool-output-denied"
            : input.outcomes![i]!.error ? "tool-error" : "tool-result",
          toolCallId: call.toolCallId, toolName: call.toolName, input: call.input,
          output: input.outcomes![i]!.value, error: input.outcomes![i]!.error ? input.outcomes![i]!.value : undefined,
          dynamic: false, providerMetadata: call.providerOptions,
        }));
        const toolResults = [...last.toolResults, ...extra.filter(part => part.type === "tool-result")] as StepResult<ToolSet>["toolResults"];
        const updated = {
          ...last, content: [...last.content, ...extra], toolResults,
          staticToolResults: toolResults.filter(part => !part.dynamic), dynamicToolResults: toolResults.filter(part => part.dynamic),
          response: { ...last.response, messages: [...last.response.messages, ...appended] },
        } as StepResult<ToolSet>;
        steps[steps.length - 1] = encodeStep(updated, updated.stepNumber, decodeStepProjection(steps.at(-1)!), config.includeRequestResponseBodies);
        await self.publishUI(ctx.orchestrationId, input.state, input.calls.map((call, i) => {
          const outcome = input.outcomes![i]!;
          return stepChunk(outcome.modelOutput?.type === "execution-denied"
            ? { type: "tool-output-denied", toolCallId: call.toolCallId }
            : outcome.error
            ? { type: "tool-output-error", toolCallId: call.toolCallId, errorText: JSON.stringify(outcome.value) }
            : { type: "tool-output-available", toolCallId: call.toolCallId, output: outcome.value ?? null }, input.state.step);
        }), "tools");
        stop = await self.finishStep(input.state, steps, false);
        if (stop) {
          finalized = await self.finalizeOutput(input.state, updated);
          if (!finalized.validationError) await self.finishRun(input.state, steps, finalized.output);
        }
      }
      const history = await self.save(input.state, [...await self.messages(input.state.history, input.state.version), ...appended], input.suffix, ctx.orchestrationId, steps);
      return { history, stepHistory: isHistoryRef(history) ? undefined : steps, stop, ...finalized } satisfies HistoryUpdate;
    });
    worker.addNamedActivity(`${this.orchestratorName}__validate_override`, async (_ctx, input: { version: string; call: ToolCall; value: unknown }) => {
      const definition = self.versionConfig(input.version).tools?.[input.call.toolName];
      if (!definition) throw new Error("Approval override requires a native tool schema");
      const schema = asSchema(definition.inputSchema);
      const result = schema.validate ? await schema.validate(input.value) : { success: true as const, value: input.value };
      if (!result.success) throw new Error(`Invalid approval override: ${String(result.error)}`);
      return result.value;
    });
    worker.addNamedActivity(`${this.orchestratorName}__commit`, async (ctx, state: RunState) => {
      const store = self.versionConfig(state.version).historyStore;
      if (state.threadId && state.history && isHistoryRef(state.history) && store) {
        await store.commitHead(state.threadId, state.expectedHead, state.history.__history_ref__);
      }
      const encoded = (await self.stepHistory(state)).at(-1);
      await self.publishUI(ctx.orchestrationId, state, [{ type: "finish", finishReason: encoded ? decodeStep(encoded).finishReason : "stop" }], "finish");
      return null;
    });
    worker.addNamedActivity(`${this.orchestratorName}__child_tools`, async (ctx, input: {
      state: RunState; childToolName: string; completed: NonNullable<ChildProgress["completedTools"]>;
    }) => {
      const definition = self.versionConfig(input.state.version).tools?.[input.childToolName];
      if (!definition || !(CHILD in definition)) throw new Error("Missing child projection contract");
      const chunks = await (definition[CHILD] as ChildDescriptor).projectToolOutputs(
        input.completed.history, input.completed.version, input.completed.toolCallIds);
      await self.publishUI(ctx.orchestrationId, input.state, chunks,
        `child-tools:${input.childToolName}:${hash(JSON.stringify(input.completed))}`);
      return null;
    });
    worker.addNamedActivity(`${this.orchestratorName}__decision`, async (ctx, input: {
      state: RunState; pending: PendingDecision; resolved?: unknown;
    }) => {
      const config = self.versionConfig(input.state.version);
      if (input.resolved === undefined) {
        await config.decisionStore?.put(input.pending);
        await self.publishUI(ctx.orchestrationId, input.state, [
          ...(input.pending.targetInstanceId ? [{
            type: "tool-input-available" as const, toolCallId: input.pending.toolCallId,
            toolName: input.pending.toolName, input: input.pending.input,
          }] : []),
          ...(input.pending.kind === "approval" ? [{ type: "tool-approval-request" as const, approvalId: input.pending.approvalToken, toolCallId: input.pending.toolCallId }] : []),
          { type: "data-durable-approval-pending", id: input.pending.approvalToken, data: input.pending },
        ], `approval:${input.pending.approvalToken}`);
      } else {
        await self.publishUI(ctx.orchestrationId, input.state, [
          { type: "data-durable-approval-resolved", id: input.pending.approvalToken,
            data: { approvalToken: input.pending.approvalToken, toolCallId: input.pending.toolCallId, decision: input.resolved } },
        ], `resolved:${input.pending.approvalToken}`);
      }
      return null;
    });
    worker.addNamedActivity(`${this.orchestratorName}__run_failed`, async (ctx, input: {
      state: RunState; error: { name: string; message: string };
    }) => {
      await self.versionConfig(input.state.version).onRunFailed?.({
        instanceId: ctx.orchestrationId, version: input.state.version, generation: input.state.generation,
        step: input.state.step, error: input.error, traceContext: input.state.traceContext,
      });
      await self.publishUI(ctx.orchestrationId, input.state, [{ type: "error", errorText: input.error.message }], "failed");
      return null;
    });
    const configs = [this.config, ...Object.values(this.config.previousVersions ?? {})];
    const activities = new Set<string>(), servers = new Set<string>();
    for (const config of configs) {
      for (const [name, definition] of Object.entries(config.tools ?? {})) {
        if (definition.execute && !activities.has(name)) {
          worker.addNamedActivity(`${this.orchestratorName}__tool__${name}`, (ctx, input: ToolInput) => self.executeTool(ctx, input));
          activities.add(name);
        }
      }
      for (const server of Object.keys(config.mcp ?? {})) servers.add(server);
    }
    for (const server of servers) {
      worker.addNamedActivity(`${this.orchestratorName}__mcp__${server}__list_tools`, (_ctx, input: { version: string }) => {
        const pool = self.versionConfig(input.version).mcp?.[server];
        if (!pool) throw new Error(`Unknown MCP server: ${server}`);
        return pool.listTools();
      });
      worker.addNamedActivity(`${this.orchestratorName}__mcp__${server}__call_tool`, (ctx, input: ToolInput) => self.executeTool(ctx, input));
    }
    worker.addNamedOrchestrator(this.orchestratorName, async function* (ctx, state: RunState) { return yield* self.engine(ctx, state, true, canonical); });
  }
  client(client: DTSClient): DurableAgentClient<T, O, DI, D> { return new DurableAgentClient<T, O, DI, D>(this, client); }
  bindClient(client: DTSClient): this { this.boundClient = client; this.clientExplicitlyBound = true; return this; }
  private requireClient(): DTSClient {
    const client = this.boundClient ?? this.config.client;
    if (!client) throw new Error("No Durable Task client is bound to this agent. Register the agent with createWorker/createInMemoryHarness, pass { client } in options, call agent.bindClient(sdk), or use agent.client(sdk).");
    return client;
  }
  async run(prompt: string, ...args: RunArguments<DI>): Promise<DurableAgentResult<O, T>> {
    return this.client(this.requireClient()).run(prompt, ...args);
  }
  async start(prompt: string, ...args: RunArguments<DI>): Promise<DurableRunHandle<O, DI, T>> {
    return this.client(this.requireClient()).start(prompt, ...args);
  }
  async runSession(prompt: string, options: RunOptions<DI> & { threadId: string }): Promise<DurableAgentResult<O, T>> {
    return (await this.startSession(prompt, options)).waitForResult(options.timeoutSeconds);
  }
  async startSession(prompt: string, options: RunOptions<DI> & { threadId: string }): Promise<DurableRunHandle<O, DI, T>> {
    return this.client(this.requireClient()).runSession(prompt, ...[options] as RunArguments<DI>);
  }
  reconnect(instanceId: string): DurableRunHandle<O, DI, T> {
    return this.client(this.requireClient()).reconnect(instanceId);
  }
  initialState(prompt: string, options: RunSettings<DI> = {}): RunState {
    validateTraceContext(options.traceContext);
    const version = options.version ?? this.config.version ?? "v1";
    this.versionConfig(version);
    return { prompt, userContent: options.userContent, depsInput: options.depsInput, threadId: options.threadId, history: options.messages, version,
      step: 0, generation: 0, cursor: 0, corrections: 0, turns: 0, totalTokens: 0,
      experimental_context: this.versionConfig(version).runtimeContext ?? this.versionConfig(version).experimental_context,
      toolsContext: this.versionConfig(version).toolsContext, callSettings: options.callSettings, traceContext: options.traceContext };
  }
  async *runInOrchestration(ctx: OrchestrationContext, prompt: string, ...args: RunArguments<DI>):
    AsyncGenerator<Task<unknown>, OrchestrationResult<O>, unknown> {
    const state = this.initialState(prompt, args[0]);
    state.invocationId = ctx.newGuid();
    const result = yield* this.engine(ctx, state, false);
    if (!result) throw new Error("Unexpected composable rollover");
    return result as OrchestrationResult<O>;
  }
  private async *engine(ctx: OrchestrationContext, original: RunState, owned: boolean, canonical?: () => CanonicalContracts):
    AsyncGenerator<Task<unknown>, WireResult | undefined, unknown> {
    const state: RunState = JSON.parse(JSON.stringify(original)) as RunState;
    try { return yield* this.executeEngine(ctx, state, owned, canonical); }
    catch (error) {
      const config = this.versionConfig(state.version);
      if (state.parentInstanceId && error instanceof FatalToolError) ctx.sendEvent(state.parentInstanceId, "vercel_ai.child_status", {
        instanceId: ctx.instanceId, pendingApprovals: [], fatalError: { message: error.message },
      });
      if (config.onRunFailed || config.streamPublisher) yield ctx.callActivity(`${this.orchestratorName}__run_failed`, {
        state, error: { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }
  private async *executeEngine(ctx: OrchestrationContext, state: RunState, owned: boolean, canonical?: () => CanonicalContracts):
    AsyncGenerator<Task<unknown>, WireResult | undefined, unknown> {
    const config = this.versionConfig(state.version);
    const limits = config.limits ?? new Limits();
    let generationSteps = 0;
    let generationTurns = 0;
    let generationBytes = 0;
    const accountBytes = (value: unknown): void => { generationBytes += Buffer.byteLength(JSON.stringify(value) ?? ""); };
    const rolloverNeeded = (): boolean => generationBytes >= limits.maxGenerationBytes
      || Buffer.byteLength(JSON.stringify(state)) >= limits.maxGenerationBytes
      || !!(limits.stepsPerGeneration && generationSteps >= limits.stepsPerGeneration);
    const rollover = (): void => {
      if (!owned) throw new Error("Composable agent reached generation limits; the owning orchestrator must manage rollover");
      state.generation++;
      if (state.status) state.status.generation = state.generation;
      ctx.continueAsNew(state, true);
    };
    const status: AgentStatus = state.status ?? { state: "running", step: state.step, generation: state.generation, cursor: state.cursor, pendingApprovals: [], recentEvents: [] };
    const pendingDecisions = new Map<string, PendingDecision>();
    const emit = (kind: string, summary = "", progress: ChildProgress = {}): void => {
      status.state = kind; status.step = state.step; status.generation = state.generation;
      status.turnId = state.turnId; status.completedTurnIds = state.completedTurnIds;
      status.lastCompletedTurnId = state.completedTurnIds?.at(-1);
      status.cursor = ++state.cursor;
      status.recentEvents.push({ cursor: status.cursor, kind, summary });
      status.recentEvents = status.recentEvents.slice(-15);
      state.status = buildBoundedCustomStatus(status);
      ctx.setCustomStatus(state.status);
      if (state.parentInstanceId) ctx.sendEvent(state.parentInstanceId, "vercel_ai.child_status", {
        ...progress,
        instanceId: ctx.instanceId, pendingApprovals: state.status.pendingApprovals.map(p => ({
          ...p, instanceId: p.instanceId ?? ctx.instanceId,
        })),
        pendingDecisions: state.status.pendingApprovals.flatMap(p => {
          const pending = p.approvalToken ? pendingDecisions.get(p.approvalToken) : undefined;
          return pending ? [pending] : [];
        }),
      });
    };
    const mcpTools: Record<string, MCPToolSchema[]> = {};
    const routes = new Map<string, { serverKey: string; remoteToolName: string }>();
    for (const server of Object.keys(config.mcp ?? {})) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(server)) throw new PolicyConflictError(`Invalid MCP server key: ${server}`);
      mcpTools[server] = (yield ctx.callActivity(`${this.orchestratorName}__mcp__${server}__list_tools`, { version: state.version })) as MCPToolSchema[];
      for (const remote of mcpTools[server]!) {
        const name = `${server}__${remote.name}`;
        if (Buffer.byteLength(name) > 128 || routes.has(name) || name in (config.tools ?? {})) throw new PolicyConflictError(`MCP tool name collision or oversize: ${name}`);
        routes.set(name, { serverKey: server, remoteToolName: remote.name });
      }
    }
    if (state.session && state.awaitingUser) {
      const first = (yield ctx.waitForExternalEvent("vercel_ai.user_message")) as { prompt?: string; turnId?: string; userContent?: RunState["userContent"] };
      if (typeof first.prompt !== "string") throw new Error("Session requires an initial user message");
      state.prompt = first.prompt; state.userContent = first.userContent; state.turnId = first.turnId ?? ctx.newGuid(); state.awaitingUser = false;
    }
    while (true) {
      if (!state.started) {
        const init = (yield ctx.callActivity(`${this.orchestratorName}__init`, state)) as HistoryUpdate & { expectedHead?: string };
        accountBytes(init);
        state.history = init.history; state.stepHistory = init.stepHistory; state.expectedHead = init.expectedHead; state.started = true;
        state.initialTurnMessagesCount = init.initialTurnMessagesCount;
        state.experimental_context = init.experimental_context;
        state.contextValidated = true;
        state.instructions = config.instructions ?? config.system;
        emit("running");
      }
      if (!state.pendingTurn && state.step - (state.turnStartStep ?? 0) >= limits.maxSteps) throw new Error(`Agent exceeded maxSteps=${limits.maxSteps}`);
      const resumed = state.pendingTurn !== undefined;
      const turn = state.pendingTurn ?? (yield ctx.callActivity(`${this.orchestratorName}__model_step`, { state, mcpTools }, { retry: config.modelRetryPolicy })) as ModelTurn;
      if (!resumed) accountBytes(turn);
      delete state.pendingTurn;
      state.history = turn.history; state.stepHistory = turn.stepHistory;
      state.experimental_context = turn.experimental_context;
      state.toolsContext = turn.toolsContext;
      state.instructions = turn.instructions ?? state.instructions;
      if (!resumed) { state.totalTokens += turn.tokens; generationSteps++; }
      // Recorded legacy model results have no marker and must retain their original task sequence.
      if (!resumed && turn.committedProjectionId) {
        yield ctx.callActivity(`${this.orchestratorName}__project_model`, {
          state, projectionId: turn.committedProjectionId,
        }, { retry: config.modelRetryPolicy });
      }
      status.latestTextPreview = turn.text;
      emit("model_completed", turn.text);
      if (!turn.calls.length && !turn.validationError && !turn.continueModel) {
        yield ctx.callActivity(`${this.orchestratorName}__commit`, state);
        const result: WireResult = {
          instanceId: ctx.instanceId, text: turn.text, output: turn.output, history: state.history, steps: state.step + 1,
          generation: state.generation, version: state.version, totalUsage: { totalTokens: state.totalTokens },
          outputContext: turn.outputContext,
          stepHistory: state.stepHistory,
        };
        state.turns++; generationTurns++;
        if (state.session && state.turnId) state.completedTurnIds = [...(state.completedTurnIds ?? []), state.turnId].slice(-32);
        emit(state.session ? "idle" : "completed", turn.text);
        if (!state.session) return result;
        if (isHistoryRef(state.history)) state.expectedHead = state.history.__history_ref__;
        while (true) {
          const next = (yield ctx.waitForExternalEvent("vercel_ai.user_message")) as { prompt?: string; close?: boolean; turnId?: string; userContent?: RunState["userContent"] };
          if (next.close) { emit("completed", turn.text); return result; }
          if (typeof next.prompt !== "string") throw new Error("Session message must include a prompt");
          if (next.turnId && state.completedTurnIds?.includes(next.turnId)) continue;
          state.prompt = next.prompt; state.userContent = next.userContent; state.turnId = next.turnId ?? ctx.newGuid(); break;
        }
        state.started = false; state.step++; state.turnStartStep = state.step; state.corrections = 0;
        if (generationTurns >= limits.maxTurnsPerGeneration || rolloverNeeded()) {
          rollover(); return;
        }
        continue;
      }
      if (turn.validationError) {
        if (++state.corrections > (config.structuredOutputRetries ?? 2)) throw new Error(`Structured output validation failed: ${turn.validationError}`);
        const corrected = (yield ctx.callActivity(`${this.orchestratorName}__history_append`, {
          state, messages: [{ role: "user", content: `Correct the output to match the requested schema: ${turn.validationError}` }], suffix: "correction",
        })) as HistoryUpdate;
        accountBytes(corrected);
        state.history = corrected.history; state.stepHistory = corrected.stepHistory;
      } else if (turn.calls.length) {
        const outputs: ToolOutcome[] = [];
        status.pendingApprovals = turn.calls.filter(call => {
          const definition = config.tools?.[call.toolName];
          const server = routes.get(call.toolName);
          return !call.deniedReason && !call.validationError && (definition || server) && !state.approvedCalls?.includes(call.toolCallId)
            && (call.needsApproval || (definition && !definition.execute && !server && !(CHILD in definition)));
        }).map(call => {
          const definition = config.tools?.[call.toolName];
          return { toolCallId: call.toolCallId, toolName: call.toolName,
            kind: !definition?.execute && !routes.has(call.toolName) && !(definition && CHILD in definition) ? "deferred" as const : "approval" as const,
            argsPreview: JSON.stringify(call.input),
            approvalToken: hash(`${this.config.name}:${state.invocationId ?? "root"}:${state.version}:${state.generation}:${state.step}:${call.toolCallId}`) };
        });
        for (const gate of status.pendingApprovals) {
            const call = turn.calls.find(call => call.toolCallId === gate.toolCallId)!;
            const pending: PendingDecision = { instanceId: ctx.instanceId, approvalToken: gate.approvalToken!,
              toolCallId: gate.toolCallId, toolName: gate.toolName, input: call.input, kind: gate.kind,
              version: state.version, generation: state.generation, step: state.step };
            pendingDecisions.set(gate.approvalToken!, pending);
            if (config.decisionStore || config.streamPublisher) yield ctx.callActivity(`${this.orchestratorName}__decision`, { state, pending });
        }
        for (let index = 0; index < turn.calls.length; index++) {
          const call = turn.calls[index]!;
          if (call.deniedReason) { outputs[index] = { error: true, value: { error: call.deniedReason },
            modelOutput: { type: "execution-denied", reason: call.deniedReason } }; continue; }
          if (call.validationError) { outputs[index] = { error: true, value: { error: call.validationError } }; continue; }
          const definition = config.tools?.[call.toolName] as Tool<unknown, unknown> | undefined;
          const server = routes.get(call.toolName);
          if (!definition && !server) { outputs[index] = { error: true, value: { error: `Unknown tool: ${call.toolName}` } }; continue; }
        }
        // Listen to the entire batch, but schedule no effects until every gate resolves.
        const gates: ApprovalGateInput[] = status.pendingApprovals.map(gate => ({ toolCallId: gate.toolCallId, token: gate.approvalToken! }));
        if (gates.length) emit("waiting");
        const self = this;
        const upgrade = yield* approvalGates(ctx, gates, config.approvalTimeoutMs ?? 86_400_000, async function* (gate, decision) {
          const index = turn.calls.findIndex(call => call.toolCallId === gate.toolCallId);
          const call = turn.calls[index]!;
          const pending = pendingDecisions.get(gate.token)!;
          status.pendingApprovals = status.pendingApprovals.filter(p => p.approvalToken !== gate.token);
          pendingDecisions.delete(gate.token);
          emit(status.pendingApprovals.length ? "waiting" : "approval_resolved", call.toolName,
            { resolvedDecision: { approvalToken: gate.token, approved: decision.approved, reason: decision.reason } });
          if (config.decisionStore || config.streamPublisher) {
            yield ctx.callActivity(`${self.orchestratorName}__decision`, { state, pending, resolved: decision });
          }
          if (!decision.approved) {
            outputs[index] = { error: true, value: { error: decision.reason ?? "Approval rejected" },
              modelOutput: { type: "execution-denied", reason: decision.reason ?? "Approval rejected" } };
          } else if (pending.kind === "deferred") {
            outputs[index] = { value: decision.result };
          } else {
            if (decision.overrideArgs !== undefined) call.input = yield ctx.callActivity(`${self.orchestratorName}__validate_override`, { version: state.version, call, value: decision.overrideArgs });
            (state.approvedCalls ??= []).push(call.toolCallId);
          }
        });
        if (upgrade) {
          for (const gate of status.pendingApprovals) {
            const pending = pendingDecisions.get(gate.approvalToken!)!;
            if (config.decisionStore || config.streamPublisher) yield ctx.callActivity(`${this.orchestratorName}__decision`, { state, pending, resolved: upgrade });
          }
          status.pendingApprovals = [];
          if (!owned) throw new Error("Upgrade requires an owned agent orchestration");
          const contracts = canonical?.();
          if (!contracts) throw new Error("Owned upgrade requires canonical registration");
          const migrate = contracts.migrations.get(`${state.version}->${upgrade.targetVersion}`);
          if (!migrate) throw new Error(`No migration: ${state.version}->${upgrade.targetVersion}`);
          if (!contracts.versions.has(upgrade.targetVersion)) throw new Error(`Unsupported agent version: ${upgrade.targetVersion}`);
          state.pendingTurn = turn;
          const migrated = migrate({ state, payload: upgrade.payload });
          migrated.version = upgrade.targetVersion; migrated.generation = state.generation + 1;
          // Migration is not approval: the replacement version must publish its own gate.
          migrated.approvedCalls = [];
          if (migrated.pendingTurn) for (const pending of migrated.pendingTurn.calls) pending.needsApproval = true;
          ctx.continueAsNew(migrated, true); return;
        }
        const concurrency = config.maxConcurrency ?? Math.max(turn.calls.length, 1);
        for (let offset = 0; offset < turn.calls.length; offset += concurrency) {
          const batch = turn.calls.slice(offset, offset + concurrency);
          const tasks: Task<unknown>[] = [];
          const observed = new Map<number, ObservedTool>();
          const indices: number[] = [];
          const childInstances = new Set<string>();
          const childToolNames = new Map<string, string>();
          for (let i = 0; i < batch.length; i++) {
            const call = batch[i]!;
            if (outputs[offset + i]) continue;
            const definition = config.tools?.[call.toolName] as Tool<unknown, unknown> | undefined;
            const server = routes.get(call.toolName);
            if (definition && CHILD in definition) {
              const child = definition[CHILD] as ChildDescriptor;
              const childState = child.initialState(call.input, {
                depsInput: state.depsInput, experimental_context: state.experimental_context, runtimeContext: state.experimental_context,
                toolsContext: state.toolsContext, traceContext: state.traceContext,
                durable: { instanceId: ctx.instanceId, step: state.step, idempotencyKey: this.effectKey(ctx.instanceId, state, call), currentUtcDateTime: ctx.currentUtcDateTime.toISOString() },
              });
              childState.parentInstanceId = ctx.instanceId;
              childState.invocationId = ctx.newGuid();
              childInstances.add(childState.invocationId);
              childToolNames.set(childState.invocationId, call.toolName);
              tasks.push(ctx.callSubOrchestrator(child.name, childState, { instanceId: childState.invocationId }));
              indices.push(offset + i);
            } else if (server) {
              const policy = this.policyFor(config, call.toolName);
              if (policy.execution === ToolExecution.LOCAL && policy.localMode === LocalToolMode.ORCHESTRATOR_INLINE) throw new PolicyConflictError("MCP tools cannot execute inside an orchestrator");
              const activity = `${this.orchestratorName}__mcp__${server.serverKey}__call_tool`;
              const input: ToolInput = {
                state, call, preHistory: turn.preHistory, utc: ctx.currentUtcDateTime.toISOString(), mcp: server,
              };
              if (config.onToolAttempt) observed.set(tasks.length, { activity, input, policy: policy.retryPolicy, started: ctx.currentUtcDateTime.getTime() });
              tasks.push(ctx.callActivity(activity, input, { retry: config.onToolAttempt ? undefined : policy.retryPolicy })); indices.push(offset + i);
            } else {
              const policy = this.policyFor(config, call.toolName);
              if (policy.execution === ToolExecution.LOCAL && policy.localMode === LocalToolMode.ORCHESTRATOR_INLINE) {
                const options: DurableToolOptions<D> = {
                  toolCallId: call.toolCallId,
                  get messages() {
                    if (isHistoryRef(turn.preHistory)) throw new Error("Orchestrator-inline message access requires inline history; use activity-inline with HistoryStore");
                    return turn.preHistory;
                  },
                  deps: createDepsProxy<D>(), experimental_context: state.experimental_context,
                  context: "context" in call ? call.context : (state.toolsContext ?? config.toolsContext)?.[call.toolName], runtimeContext: state.experimental_context,
                  toolsContext: state.toolsContext ?? config.toolsContext,
                  durable: { instanceId: ctx.instanceId, step: state.step, idempotencyKey: this.effectKey(ctx.instanceId, state, call), currentUtcDateTime: ctx.currentUtcDateTime.toISOString(), traceContext: state.traceContext },
                };
                let value: unknown;
                try { value = definition!.execute!(call.input, options); }
                catch (error) { outputs[offset + i] = this.toolFailure(error, config); continue; }
                if (value && (typeof value === "object" || typeof value === "function") && "then" in value) throw new Error("Orchestrator-inline tools must return synchronously");
                if (isAsyncIterable(value)) throw new Error("Orchestrator-inline tools cannot stream; use activity-inline or durable execution");
                outputs[offset + i] = { value };
              } else {
                const activity = `${this.orchestratorName}__tool__${call.toolName}`;
                const input: ToolInput = { state, call, preHistory: turn.preHistory, utc: ctx.currentUtcDateTime.toISOString() };
                const retry = policy.execution === ToolExecution.LOCAL ? undefined : policy.retryPolicy;
                if (config.onToolAttempt) observed.set(tasks.length, { activity, input, policy: retry, started: ctx.currentUtcDateTime.getTime() });
                tasks.push(ctx.callActivity(activity, input, {
                  retry: config.onToolAttempt ? undefined : retry,
                })); indices.push(offset + i);
              }
            }
          }
          if (tasks.length) {
            let values: unknown[];
            const childStates = new Map<string, import("./status.js").PendingApproval[]>();
            const surfacedTools = new Map<string, Set<string>>();
            const hasChildren = batch.some(call => {
              const definition = config.tools?.[call.toolName];
              return definition && CHILD in definition;
            });
            const decisionActivity = `${this.orchestratorName}__decision`;
            const onChildStatus = hasChildren ? async function* (data: unknown): AsyncGenerator<Task<unknown>, void, unknown> {
                const update = data as {
                  instanceId: string; pendingApprovals: import("./status.js").PendingApproval[]; pendingDecisions?: PendingDecision[];
                  fatalError?: { message: string };
                } & ChildProgress;
                if (!update || !childInstances.has(update.instanceId) || !Array.isArray(update.pendingApprovals)) {
                  return;
                }
                if (update.fatalError) throw new FatalToolError(update.fatalError.message);
                if (update.resolvedDecision) {
                  const pending = pendingDecisions.get(update.resolvedDecision.approvalToken);
                  if (pending && (config.decisionStore || config.streamPublisher)) {
                    yield ctx.callActivity(decisionActivity, { state, pending, resolved: update.resolvedDecision });
                    pendingDecisions.delete(pending.approvalToken);
                  }
                }
                if (update.completedTools && config.streamPublisher) {
                  const surfaced = surfacedTools.get(update.instanceId);
                  const completed = { ...update.completedTools,
                    toolCallIds: update.completedTools.toolCallIds.filter(id => surfaced?.has(id)) };
                  if (completed.toolCallIds.length) {
                    yield ctx.callActivity(`${self.orchestratorName}__child_tools`, {
                      state, childToolName: childToolNames.get(update.instanceId), completed,
                    });
                    for (const id of completed.toolCallIds) surfaced!.delete(id);
                  }
                }
                childStates.set(update.instanceId, update.pendingApprovals);
                for (const pending of update.pendingDecisions ?? []) {
                  const surfaced = surfacedTools.get(update.instanceId) ?? new Set<string>();
                  surfaced.add(pending.toolCallId); surfacedTools.set(update.instanceId, surfaced);
                  const mirror = { ...pending, instanceId: ctx.instanceId, targetInstanceId: pending.targetInstanceId ?? pending.instanceId };
                  pendingDecisions.set(mirror.approvalToken, mirror);
                  if (config.decisionStore || config.streamPublisher) yield ctx.callActivity(decisionActivity, { state, pending: mirror });
                }
                status.pendingApprovals = [...childStates.values()].flat();
                emit(status.pendingApprovals.length ? "waiting" : "running", "", update.resolvedDecision ? { resolvedDecision: update.resolvedDecision } : {});
            } : undefined;
            if (observed.size || hasChildren) values = yield* this.observeToolBatch(ctx, tasks, observed, config, onChildStatus);
            else {
              try { values = (yield whenAll(tasks)) as unknown[]; }
              catch {
                values = tasks.map(task => task.isFailed ? this.toolFailure(task.getException(), config) : task.getResult());
              }
            }
            status.pendingApprovals = [];
            for (let j = 0; j < values.length; j++) {
              const call = turn.calls[indices[j]!]!;
              const definition = config.tools?.[call.toolName];
              if (definition && CHILD in definition && !(values[j] as ToolOutcome)?.error) {
                outputs[indices[j]!] = { value: (definition[CHILD] as ChildDescriptor).summarize(values[j] as WireResult) };
              } else outputs[indices[j]!] = values[j] as ToolOutcome;
            }
          }
        }
        accountBytes(outputs);
        const appended = (yield ctx.callActivity(`${this.orchestratorName}__history_append`, {
          state, messages: [], suffix: "tools", calls: turn.calls, outcomes: outputs,
        })) as HistoryUpdate;
        accountBytes(appended);
        state.history = appended.history; state.stepHistory = appended.stepHistory;
        emit("tools_completed", "", { completedTools: { history: state.history, version: state.version, toolCallIds: turn.calls.map(call => call.toolCallId) } });
        state.approvedCalls = [];
        if (appended.stop) {
          state.pendingTurn = { ...turn, history: state.history, stepHistory: state.stepHistory, calls: [], continueModel: false, output: appended.output, validationError: appended.validationError, tokens: 0 };
          if (rolloverNeeded()) { rollover(); return; }
          continue;
        }
      }
      state.step++;
      if (rolloverNeeded()) {
        rollover(); return;
      }
    }
  }
  asTool<TO = O>(...args: undefined extends DI ? [options?: ChildToolOptions<DI, O, TO>] : [options: ChildToolOptions<DI, O, TO>]): Tool<{ prompt: string }, TO> {
    const options = args[0];
    const self = this;
    const definition: Tool<{ prompt: string }, unknown> = {
      description: options?.description ?? `Delegate to ${this.config.name}`,
      inputSchema: jsonSchema<{ prompt: string }>({ type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"], additionalProperties: false }),
      outputSchema: jsonSchema<unknown>({}),
    };
    const descriptor: ChildDescriptor = {
      name: self.orchestratorName,
      initialState(input, context) {
        if (!input || typeof input !== "object" || !("prompt" in input) || typeof input.prompt !== "string") throw new Error("Subagent input requires prompt");
        const depsInput = typeof options?.depsInput === "function"
          ? (options.depsInput as (input: { prompt: string }, context: ChildToolContext) => DI)({ prompt: input.prompt }, context)
          : options?.depsInput;
        assertSerializable(depsInput, "Child depsInput");
        return self.initialState(input.prompt, { version: options?.version, depsInput, traceContext: context.traceContext });
      },
      collect: (plan, seen) => self.collectRegistration(plan, seen),
      summarize: result => options?.toModelOutput ? options.toModelOutput(result as OrchestrationResult<O>) : result.output,
      projectToolOutputs: async (history, version, toolCallIds) => {
        const wanted = new Set(toolCallIds);
        const messages = await self.messages(history, version);
        return messages.flatMap(message => message.role !== "tool" ? [] : message.content.flatMap(part => {
          if (part.type !== "tool-result" || !wanted.has(part.toolCallId)) return [];
          const output = part.output;
          return [output.type === "execution-denied"
            ? { type: "tool-output-denied" as const, toolCallId: part.toolCallId }
            : output.type === "error-text" || output.type === "error-json"
            ? { type: "tool-output-error" as const, toolCallId: part.toolCallId, errorText: typeof output.value === "string" ? output.value : JSON.stringify(output.value) }
            : { type: "tool-output-available" as const, toolCallId: part.toolCallId, output: "value" in output ? output.value : output }];
        }));
      },
    };
    return Object.assign(definition, { [CHILD]: descriptor }) as unknown as Tool<{ prompt: string }, TO>;
  }
}
type InheritableAgentSetting =
  | "model" | "instructions" | "system" | "stopWhen" | "prepareStep" | "toolApproval" | "output"
  | "onStepFinish" | "onStepEnd" | "onFinish" | "onEnd" | "experimental_telemetry" | "telemetry"
  | "experimental_context" | "runtimeContext" | "toolsContext" | "contextSchema"
  | "toolChoice" | "activeTools" | "providerOptions" | "maxRetries" | keyof DurableCallSettings;
type PublicAgentSettings<O> = {
  model: AgentConfig["model"];
  output?: OutputInterface<O, unknown, unknown>;
} & Partial<Record<Exclude<InheritableAgentSetting, "model" | "output">, unknown>>;
type PublicSettingsAgent<T extends ToolSet, O, DI, D> = {
  tools: T & CompatibleTools<T, NoInfer<D>>;
  readonly settings: PublicAgentSettings<O>;
};
type AttachOptions<T extends ToolSet, O, DI, D> = Omit<AgentConfig<T, O, DI, D>, "tools" | "model"> & {
  model?: AgentConfig<T, O, DI, D>["model"];
};
export function attachDurability<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  config: AgentConfig<T, O, DI, D>,
): DurableTaskAgent<T, O, DI, D>;
export function attachDurability<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  agent: PublicSettingsAgent<T, O, DI, D>, config: AttachOptions<T, O, DI, D>,
): DurableTaskAgent<T, O, DI, D>;
export function attachDurability<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  agent: { tools: T & CompatibleTools<T, NoInfer<D>> }, config: Omit<AgentConfig<T, O, DI, D>, "tools">,
): DurableTaskAgent<T, O, DI, D>;
export function attachDurability<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  source: AgentConfig<T, O, DI, D> | { tools: T & CompatibleTools<T, NoInfer<D>> }, overrides?: AttachOptions<T, O, DI, D>,
): DurableTaskAgent<T, O, DI, D> {
  if (overrides) return new DurableTaskAgent(extractToolLoopAgentSettings(source, overrides as Omit<AgentConfig<T, O, DI, D>, "tools">));
  if (!("model" in source) || !("name" in source)) throw new Error("Opaque AI SDK agents require explicit name and model configuration");
  return new DurableTaskAgent(source);
}
export function extractToolLoopAgentSettings<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  source: PublicSettingsAgent<T, O, DI, D>, settings: AttachOptions<T, O, DI, D>,
): AgentConfig<T, O, DI, D>;
export function extractToolLoopAgentSettings<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  source: { tools?: T & CompatibleTools<T, NoInfer<D>> }, settings: Omit<AgentConfig<T, O, DI, D>, "tools">,
): AgentConfig<T, O, DI, D>;
export function extractToolLoopAgentSettings<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  source: { tools?: T & CompatibleTools<T, NoInfer<D>> }, settings: AttachOptions<T, O, DI, D>,
): AgentConfig<T, O, DI, D> {
  let descriptor: PropertyDescriptor | undefined;
  for (let owner: object | null = source; owner && !descriptor; owner = Object.getPrototypeOf(owner)) {
    descriptor = Object.getOwnPropertyDescriptor(owner, "settings");
  }
  // AI SDK releases without the public getter emit a TS-private own field. Its presence is NOT a public API.
  const exposed = descriptor && (!(source instanceof ToolLoopAgent) || descriptor.get)
    ? Reflect.get(source, "settings") as unknown : undefined;
  const defaults: Partial<AgentConfig<T, O, DI, D>> = {};
  if (exposed && typeof exposed === "object") {
    validateAgentConfig(exposed);
    for (const key of [
      "model", "instructions", "system", "stopWhen", "prepareStep", "toolApproval", "output",
      "onStepFinish", "onStepEnd", "onFinish", "onEnd", "experimental_telemetry", "telemetry",
      "experimental_context", "runtimeContext", "toolsContext", "contextSchema",
      "toolChoice", "activeTools", "providerOptions", "maxRetries",
      "temperature", "maxOutputTokens", "topP", "topK", "presencePenalty", "frequencyPenalty", "stopSequences", "seed", "headers",
    ] as const) {
      if (Reflect.get(exposed, key) !== undefined) Object.assign(defaults, { [key]: Reflect.get(exposed, key) });
    }
    for (const aliases of [["instructions", "system"], ["runtimeContext", "experimental_context"], ["telemetry", "experimental_telemetry"]] as const) {
      if (aliases.some(key => Object.hasOwn(settings, key))) for (const key of aliases) delete defaults[key];
    }
  }
  const config = { ...defaults, ...settings, tools: source.tools };
  if (!config.model) throw new Error("Opaque AI SDK agents require explicit name and model configuration; provide model or a public settings wrapper/getter.");
  return config as AgentConfig<T, O, DI, D>;
}
type BoundTool<D> = <I, O>(config: DurableToolConfig<I, O, D>) => DurableToolDefinition<I, O, D>;
export function defineDurableTaskAgent<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  config: Omit<AgentConfig<T, O, DI, D>, "tools"> & { tools: (tool: BoundTool<D>) => T & CompatibleTools<T, D> },
): DurableTaskAgent<T, O, DI, D>;
export function defineDurableTaskAgent<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  config: AgentConfig<T, O, DI, D>,
): DurableTaskAgent<T, O, DI, D>;
export function defineDurableTaskAgent<T extends ToolSet, O = string, DI = undefined, D = undefined>(
  config: AgentConfig<T, O, DI, D> | (Omit<AgentConfig<T, O, DI, D>, "tools"> & { tools: (tool: BoundTool<D>) => T & CompatibleTools<T, D> }),
): DurableTaskAgent<T, O, DI, D> {
  if (typeof config.tools === "function") {
    const bound: BoundTool<D> = definition => durableTool(definition);
    return new DurableTaskAgent({ ...config, tools: config.tools(bound) });
  }
  return new DurableTaskAgent(config as AgentConfig<T, O, DI, D>);
}
/**
 * Legacy alias for {@link DurableTaskAgent}.
 *
 * @deprecated Use `DurableTaskAgent`. This name collides with the Vercel AI SDK's own
 * deprecated `DurableAgent` (renamed to `WorkflowAgent`), so importing both in one module is
 * ambiguous. The alias is identity-preserving (`DurableAgent === DurableTaskAgent`) and is kept
 * for backward compatibility; it may be removed in a future major release.
 */
export const DurableAgent = DurableTaskAgent;
/**
 * Legacy type alias for {@link DurableTaskAgent}.
 *
 * @deprecated Use `DurableTaskAgent`. See the `DurableAgent` value export for details.
 */
export type DurableAgent<T extends ToolSet = {}, O = string, DI = undefined, D = undefined> = DurableTaskAgent<T, O, DI, D>;
/**
 * Legacy alias for {@link defineDurableTaskAgent}.
 *
 * @deprecated Use `defineDurableTaskAgent`. Kept for backward compatibility alongside `DurableAgent`.
 */
export const defineDurableAgent = defineDurableTaskAgent;
export async function* durableGenerateText<T extends ToolSet, O, DI, D>(
  ctx: OrchestrationContext, options: DurableGenerateTextOptions<T, O, DI, D>,
): AsyncGenerator<Task<unknown>, OrchestrationResult<O>, unknown> {
  if (options.historyStore && options.historyStore !== options.agent.versionConfig(options.version ?? options.agent.config.version ?? "v1").historyStore) {
    throw new PolicyConflictError("durableGenerateText historyStore must match the registered agent's worker-bound store");
  }
  return yield* options.agent.runInOrchestration(ctx, options.prompt, ...[{ ...options, callSettings: { ...options.callSettings, ...callSettings(options) } }] as RunArguments<DI>);
}
