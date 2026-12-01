import type { ToolSet } from "ai";
import type { DurableToolCall } from "./types.js";
import type { MaybePromise } from "./history-types.js";

export interface ApprovalDecision { approvalToken: string; approved: boolean; result?: unknown; overrideArgs?: unknown; reason?: string; actorSubject?: string }
export interface DecisionReceipt extends ApprovalDecision { delivered: boolean }
export type PendingDecision<T extends ToolSet = ToolSet> = (keyof T extends never
  ? { toolCallId: string; toolName: string; input: unknown } : DurableToolCall<T>) & {
  instanceId: string;
  targetInstanceId?: string;
  approvalToken: string;
  kind: "approval" | "deferred";
  version: string;
  generation: number;
  step: number;
};
export interface DecisionStore {
  put(pending: PendingDecision): MaybePromise<void>;
  get(instanceId: string, token: string): MaybePromise<PendingDecision | undefined>;
  receipt(instanceId: string, token: string): MaybePromise<DecisionReceipt | undefined>;
  record(instanceId: string, decision: ApprovalDecision): MaybePromise<boolean>;
  markDelivered(instanceId: string, token: string): MaybePromise<void>;
}
export class ApprovalGateChangedError extends Error {
  constructor() { super("Approval gate has changed; refresh the run before deciding."); this.name = "ApprovalGateChangedError"; }
}
export class NoPendingApprovalError extends Error {
  constructor() { super("No matching pending approval; refresh the completed or waiting run."); this.name = "NoPendingApprovalError"; }
}
export class DecisionAlreadyRecordedError extends Error {
  constructor(readonly decision: DecisionReceipt) {
    super("A decision is already recorded for this approval token."); this.name = "DecisionAlreadyRecordedError";
  }
}
export class InMemoryDecisionStore implements DecisionStore {
  private readonly pending = new Map<string, PendingDecision>();
  private readonly receipts = new Map<string, DecisionReceipt>();
  private key(id: string, token: string): string { return JSON.stringify([id, token]); }
  put(pending: PendingDecision): void {
    const key = this.key(pending.instanceId, pending.approvalToken);
    const old = this.pending.get(key);
    if (old && JSON.stringify(old) !== JSON.stringify(pending)) throw new Error("Pending decision conflict");
    this.pending.set(key, structuredClone(pending));
  }
  get(id: string, token: string): PendingDecision | undefined { return structuredClone(this.pending.get(this.key(id, token))); }
  receipt(id: string, token: string): DecisionReceipt | undefined { return structuredClone(this.receipts.get(this.key(id, token))); }
  record(id: string, decision: ApprovalDecision): boolean {
    const key = this.key(id, decision.approvalToken);
    if (!this.pending.has(key)) throw new NoPendingApprovalError();
    if (this.receipts.has(key)) return false;
    this.receipts.set(key, { ...decision, delivered: false }); return true;
  }
  markDelivered(id: string, token: string): void {
    const receipt = this.receipts.get(this.key(id, token));
    if (!receipt) throw new Error("Missing decision receipt");
    receipt.delivered = true;
  }
}
