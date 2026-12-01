import { asSchema, type FlexibleSchema, type StepResult, type ToolSet, type LanguageModelUsage, type UIMessageChunk, type ModelMessage } from "ai";
export type DurableStep<T extends ToolSet> = StepResult<T> & { experimental_context?: unknown };

export function appendStepMessages(messages: ModelMessage[], response: ModelMessage[]): ModelMessage[] {
  const cumulative = response.length >= messages.length
    && messages.every((message, index) => JSON.stringify(message) === JSON.stringify(response[index]));
  if (cumulative) return response;
  for (let overlap = Math.min(messages.length, response.length); overlap > 0; overlap--) {
    if (response.slice(0, overlap).every((message, index) =>
      JSON.stringify(message) === JSON.stringify(messages[messages.length - overlap + index]))) {
      return [...messages, ...response.slice(overlap)];
    }
  }
  return [...messages, ...response];
}
export function stepContext(step: object): unknown {
  return Reflect.get(step, "runtimeContext") ?? Reflect.get(step, "experimental_context");
}
export async function parseContext(value: unknown, schema: FlexibleSchema<unknown> | undefined, label: string): Promise<unknown> {
  if (!schema) return value;
  const validator = asSchema(schema);
  if (!validator.validate) throw new Error(`${label} schema must support validation`);
  const result = await validator.validate(value);
  if (!result.success) throw new Error(`Invalid ${label}: ${String(result.error)}`);
  return result.value;
}

export function assertSerializable(value: unknown, label: string): void {
  const ancestors = new Set<object>();
  const visit = (item: unknown, root = false): void => {
    if (item === undefined && root) return;
    if (item === null || typeof item === "string" || typeof item === "boolean") return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (typeof item !== "object" || item === null) throw new Error(`${label} must be JSON-serializable without lossy values`);
    if (ancestors.has(item)) throw new Error(`${label} must be JSON-serializable without cycles`);
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
      throw new Error(`${label} must contain only JSON objects, arrays and primitives`);
    }
    ancestors.add(item);
    if (Object.getOwnPropertySymbols(item).length) throw new Error(`${label} cannot contain symbol properties`);
    for (const key of Object.keys(item)) {
      const property = Object.getOwnPropertyDescriptor(item, key)!;
      if (!("value" in property)) throw new Error(`${label} cannot contain accessors`);
      visit(property.value);
    }
    if (Array.isArray(item)) {
      if (Object.keys(item).length !== item.length || Object.keys(item).some((key, index) => key !== String(index))) {
        throw new Error(`${label} cannot contain sparse arrays or array properties`);
      }
    }
    ancestors.delete(item);
  };
  visit(value, true);
}

export function encodeStep<T extends ToolSet>(step: StepResult<T>, stepNumber = step.stepNumber, uiProjection?: UIMessageChunk[], includeBodies = false): string {
  const context = stepContext(step);
  assertSerializable(context, "runtimeContext");
  assertSerializable(Reflect.get(step, "toolsContext"), "toolsContext");
  const stripBody = <V extends object>(value: V): V => {
    if (includeBodies) return value;
    const { body: _body, ...metadata } = value as V & { body?: unknown };
    return metadata as V;
  };
  return JSON.stringify({
    ...step, stepNumber, uiProjection,
    experimental_context: context, runtimeContext: context,
    content: step.content, text: step.text, reasoning: step.reasoning, reasoningText: step.reasoningText,
    sources: step.sources, toolCalls: step.toolCalls, staticToolCalls: step.staticToolCalls, dynamicToolCalls: step.dynamicToolCalls,
    toolResults: step.toolResults, staticToolResults: step.staticToolResults, dynamicToolResults: step.dynamicToolResults,
    finishReason: step.finishReason, rawFinishReason: step.rawFinishReason, usage: step.usage, warnings: step.warnings,
    request: stripBody(step.request), response: stripBody(step.response), providerMetadata: step.providerMetadata,
    files: step.files.map(file => ({ mediaType: file.mediaType, base64: file.base64 })),
  });
}
export function decodeStep<T extends ToolSet = ToolSet>(data: string): DurableStep<T> {
  type Stored = Omit<StepResult<T>, "response" | "files"> & {
    response: Omit<StepResult<T>["response"], "timestamp"> & { timestamp: string };
    files: { mediaType: string; base64: string }[];
  };
  const { uiProjection: _projection, ...step } = JSON.parse(data) as Stored & { uiProjection?: UIMessageChunk[] };
  return {
    ...step, response: { ...step.response, timestamp: new Date(step.response.timestamp) },
    files: step.files.map(file => ({ ...file, uint8Array: new Uint8Array(Buffer.from(file.base64, "base64")) })),
  };
}
export function decodeStepProjection(data: string): UIMessageChunk[] | undefined {
  return (JSON.parse(data) as { uiProjection?: UIMessageChunk[] }).uiProjection;
}
type CompatibleUsage = {
  inputTokens?: number | { total?: number; noCache?: number; cacheRead?: number; cacheWrite?: number };
  outputTokens?: number | { total?: number; text?: number; reasoning?: number };
  totalTokens?: number; cachedInputTokens?: number; reasoningTokens?: number;
  raw?: LanguageModelUsage["raw"];
  inputTokenDetails?: { noCacheTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
  outputTokenDetails?: { textTokens?: number; reasoningTokens?: number };
};
export function sumUsage(steps: readonly { usage: CompatibleUsage }[]): LanguageModelUsage {
  const sum = (get: (usage: CompatibleUsage) => number | undefined): number | undefined => {
    const values = steps.map(step => get(step.usage)).filter((n): n is number => n !== undefined);
    return values.length ? values.reduce((a, b) => a + b, 0) : undefined;
  };
  const input = (u: CompatibleUsage) => typeof u.inputTokens === "object" ? u.inputTokens.total : u.inputTokens;
  const output = (u: CompatibleUsage) => typeof u.outputTokens === "object" ? u.outputTokens.total : u.outputTokens;
  const reasoning = (u: CompatibleUsage) => u.outputTokenDetails?.reasoningTokens ?? (typeof u.outputTokens === "object" ? u.outputTokens.reasoning : u.reasoningTokens);
  const cached = (u: CompatibleUsage) => u.inputTokenDetails?.cacheReadTokens ?? (typeof u.inputTokens === "object" ? u.inputTokens.cacheRead : u.cachedInputTokens);
  const usage = {
    inputTokens: sum(input), outputTokens: sum(output),
    totalTokens: sum(u => u.totalTokens ?? (input(u) === undefined && output(u) === undefined ? undefined : (input(u) ?? 0) + (output(u) ?? 0))),
    ...(steps.some(step => "reasoningTokens" in step.usage || "cachedInputTokens" in step.usage) ? {
      reasoningTokens: sum(reasoning), cachedInputTokens: sum(cached),
    } : {}),
    inputTokenDetails: {
      noCacheTokens: sum(u => u.inputTokenDetails?.noCacheTokens ?? (typeof u.inputTokens === "object" ? u.inputTokens.noCache : undefined)),
      cacheReadTokens: sum(cached),
      cacheWriteTokens: sum(u => u.inputTokenDetails?.cacheWriteTokens ?? (typeof u.inputTokens === "object" ? u.inputTokens.cacheWrite : undefined)),
    },
    outputTokenDetails: {
      textTokens: sum(u => u.outputTokenDetails?.textTokens ?? (typeof u.outputTokens === "object" ? u.outputTokens.text : undefined)),
      reasoningTokens: sum(reasoning),
    },
  };
  const nonEmpty = steps.filter(({ usage: u }) => input(u) !== undefined || output(u) !== undefined
    || u.totalTokens !== undefined || Object.values(u.inputTokenDetails ?? {}).some(value => value !== undefined)
    || Object.values(u.outputTokenDetails ?? {}).some(value => value !== undefined) || u.raw !== undefined);
  if (nonEmpty.length === 1 && nonEmpty[0]!.usage.raw !== undefined) Object.assign(usage, { raw: nonEmpty[0]!.usage.raw });
  return usage;
}
