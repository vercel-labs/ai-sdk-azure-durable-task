import { whenAny, type OrchestrationContext, type Task } from "@microsoft/durabletask-js";

export interface ApprovalDecision { approved: boolean; result?: unknown; overrideArgs?: unknown; reason?: string; approvalToken?: string }
export const approvalEventName = (id: string, token?: string): string => `vercel_ai.approval.${id}${token ? `.${token}` : ""}`;
export interface UpgradeDecision { targetVersion: string; payload?: unknown }
export function removePendingExternalEventWaiter(ctx: object, name: string, task: Task<unknown>): void {
  if (!("_pendingEvents" in ctx) || !ctx._pendingEvents || typeof ctx._pendingEvents !== "object") {
    throw new Error("Unsupported durabletask-js pending-events contract; expected a Map or record");
  }
  const pending = ctx._pendingEvents;
  const key = name.toLowerCase();
  const waiters: unknown = pending instanceof Map ? pending.get(key) : (pending as Record<string, unknown>)[key];
  if (!waiters) return;
  if (!Array.isArray(waiters)) throw new Error("Unsupported durabletask-js event-waiter collection");
  const index = waiters.indexOf(task);
  if (index >= 0) waiters.splice(index, 1);
  if (!waiters.length) {
    if (pending instanceof Map) pending.delete(key);
    else delete (pending as Record<string, unknown>)[key];
  }
}
export async function* approvalGate(ctx: OrchestrationContext, toolCallId: string, timeoutMs: number, token?: string):
  AsyncGenerator<Task<unknown>, ApprovalDecision | UpgradeDecision, unknown> {
  const name = approvalEventName(toolCallId, token);
  let approval: Task<unknown> = ctx.waitForExternalEvent(name);
  const upgrade: Task<unknown> = ctx.waitForExternalEvent("vercel_ai.upgrade");
  const timer = ctx.createTimer(timeoutMs / 1000);
  while (true) {
    const winner = (yield whenAny([approval, upgrade, timer])) as Task<unknown>;
    const data: unknown = winner === timer ? undefined : winner.getResult();
    if (winner === approval && token && (!data || typeof data !== "object" || !("approvalToken" in data) || data.approvalToken !== token)) {
      approval = ctx.waitForExternalEvent(name); continue;
    }

    if (winner !== timer && !timer.isComplete) timer.cancel();
    if (winner !== approval) removePendingExternalEventWaiter(ctx, name, approval);
    if (winner !== upgrade) removePendingExternalEventWaiter(ctx, "vercel_ai.upgrade", upgrade);
    if (winner === timer) return { approved: false, reason: "Approval timed out" };
    if (!data || typeof data !== "object") throw new Error("Invalid approval/upgrade payload");
    if (winner === upgrade) {
      if (!("targetVersion" in data) || typeof data.targetVersion !== "string") throw new Error("Invalid upgrade version");
      return data as UpgradeDecision;
    }
    if (!("approved" in data) || typeof data.approved !== "boolean") throw new Error("Invalid approval decision");
    return data as ApprovalDecision;
  }
}
export interface ApprovalGateInput { toolCallId: string; token: string }
export async function* approvalGates(
  ctx: OrchestrationContext, gates: ApprovalGateInput[], timeoutMs: number,
  resolve: (gate: ApprovalGateInput, decision: ApprovalDecision) => AsyncGenerator<Task<unknown>, void, unknown>,
): AsyncGenerator<Task<unknown>, UpgradeDecision | undefined, unknown> {
  if (!gates.length) return;
  const unresolved = new Map<Task<unknown>, ApprovalGateInput>(
    gates.map(gate => [ctx.waitForExternalEvent(approvalEventName(gate.toolCallId, gate.token)), gate]));
  const upgrade: Task<unknown> = ctx.waitForExternalEvent("vercel_ai.upgrade");
  const timer = ctx.createTimer(timeoutMs / 1000);
  try {
    while (unresolved.size) {
      const winner = (yield whenAny([...unresolved.keys(), upgrade, timer])) as Task<unknown>;
      if (winner === timer) {
        for (const [waiter, gate] of unresolved) {
          removePendingExternalEventWaiter(ctx, approvalEventName(gate.toolCallId, gate.token), waiter);
          unresolved.delete(waiter);
          yield* resolve(gate, { approved: false, reason: "Approval timed out" });
        }
        return;
      }
      const data: unknown = winner.getResult();
      if (winner === upgrade) {
        if (!data || typeof data !== "object" || !("targetVersion" in data) || typeof data.targetVersion !== "string") {
          throw new Error("Invalid upgrade version");
        }
        return data as UpgradeDecision;
      }
      const gate = unresolved.get(winner)!;
      unresolved.delete(winner);
      if (!data || typeof data !== "object" || !("approvalToken" in data) || data.approvalToken !== gate.token) {
        unresolved.set(ctx.waitForExternalEvent(approvalEventName(gate.toolCallId, gate.token)), gate);
        continue;
      }
      if (!("approved" in data) || typeof data.approved !== "boolean") throw new Error("Invalid approval decision");
      yield* resolve(gate, data as ApprovalDecision);
    }
  } finally {
    if (!timer.isComplete) timer.cancel();
    removePendingExternalEventWaiter(ctx, "vercel_ai.upgrade", upgrade);
    for (const [waiter, gate] of unresolved) {
      removePendingExternalEventWaiter(ctx, approvalEventName(gate.toolCallId, gate.token), waiter);
    }
  }
}
