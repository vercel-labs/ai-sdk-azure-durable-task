export const MAX_CUSTOM_STATUS_BYTES = 7500;
export interface PendingApproval {
  toolCallId: string;
  toolName: string;
  kind: "approval" | "deferred";
  argsPreview: string;
  approvalToken?: string;
  instanceId?: string;
}
export interface CheckpointEvent { cursor: number; kind: string; summary: string }
export interface AgentStatus {
  state: string;
  step: number;
  cursor: number;
  generation: number;
  latestTextPreview?: string;
  pendingApprovals: PendingApproval[];
  recentEvents: CheckpointEvent[];
  truncated?: boolean;
  turnId?: string;
  completedTurnIds?: string[];
  lastCompletedTurnId?: string;
}
export function sliceUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = "";
  for (const point of value) {
    const size = Buffer.byteLength(point, "utf8");
    if (bytes + size > maxBytes) break;
    result += point; bytes += size;
  }
  return result;
}
export function buildBoundedCustomStatus(input: AgentStatus): AgentStatus {
  const status: AgentStatus = {
    state: sliceUtf8(input.state, 64), step: input.step, cursor: input.cursor, generation: input.generation,
    latestTextPreview: sliceUtf8(input.latestTextPreview ?? "", 1024),
    pendingApprovals: input.pendingApprovals.slice(0, 8).map(p => ({
      toolCallId: sliceUtf8(p.toolCallId, 128), toolName: sliceUtf8(p.toolName, 128),
      kind: p.kind, argsPreview: sliceUtf8(p.argsPreview, 512), approvalToken: p.approvalToken ? sliceUtf8(p.approvalToken, 64) : undefined,
      instanceId: p.instanceId ? sliceUtf8(p.instanceId, 128) : undefined,
    })),
    recentEvents: input.recentEvents.slice(-15).map(e => ({ cursor: e.cursor, kind: sliceUtf8(e.kind, 64), summary: sliceUtf8(e.summary, 256) })),
    truncated: input.truncated || input.pendingApprovals.length > 8 || input.recentEvents.length > 15,
    turnId: input.turnId ? sliceUtf8(input.turnId, 64) : undefined,
    completedTurnIds: input.completedTurnIds?.slice(-32).map(id => sliceUtf8(id, 64)),
    lastCompletedTurnId: input.lastCompletedTurnId ? sliceUtf8(input.lastCompletedTurnId, 64) : undefined,
  };
  const size = (): number => Buffer.byteLength(JSON.stringify(status), "utf8");
  while (size() > MAX_CUSTOM_STATUS_BYTES && status.recentEvents.length > 1) {
    status.recentEvents.shift(); status.truncated = true;
  }
  if (size() > MAX_CUSTOM_STATUS_BYTES) {
    status.latestTextPreview = sliceUtf8(status.latestTextPreview ?? "", 256);
    status.pendingApprovals = status.pendingApprovals.map(p => ({ ...p, argsPreview: sliceUtf8(p.argsPreview, 128) }));
    status.truncated = true;
  }
  if (size() > MAX_CUSTOM_STATUS_BYTES) {
    status.recentEvents = []; delete status.latestTextPreview;
    status.completedTurnIds = status.lastCompletedTurnId ? [status.lastCompletedTurnId] : [];
    status.pendingApprovals = status.pendingApprovals.slice(0, 1).map(p => ({ ...p, toolName: "", argsPreview: "" }));
    status.truncated = true;
  }
  if (size() > MAX_CUSTOM_STATUS_BYTES) throw new Error("Custom status invariant violated");
  return status;
}
