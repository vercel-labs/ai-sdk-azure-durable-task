import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";

export type MaybePromise<T> = T | Promise<T>;
export interface HistoryRef { __history_ref__: string; version?: string }
export interface ToolOutputRef { __tool_output_ref__: string }
export const isToolOutputRef = (value: unknown): value is ToolOutputRef =>
  value !== null && typeof value === "object" && "__tool_output_ref__" in value
  && typeof value.__tool_output_ref__ === "string" && Object.keys(value).length === 1;
export type History = ModelMessage[] | HistoryRef;
export interface HistoryStore {
  put(key: string, messages: ModelMessage[], steps?: string[]): MaybePromise<void>;
  get(key: string): MaybePromise<ModelMessage[]>;
  getSteps(key: string): MaybePromise<string[]>;
  head(threadId: string): MaybePromise<string | undefined>;
  commitHead(threadId: string, expected: string | undefined, key: string): MaybePromise<void>;
  close(): MaybePromise<void>;
}
export const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
export const isHistoryRef = (value: History): value is HistoryRef => !Array.isArray(value);
