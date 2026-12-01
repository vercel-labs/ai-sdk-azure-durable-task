import { DefaultChatTransport, type ChatTransport, type UIMessage, type UIMessageChunk } from "ai";

export interface DurableUiCursor {
  instanceId: string; cursor: number; messageId?: string; turnId?: string; resolvedApprovalToken?: string;
  submittedApprovalTokens?: string[]; pendingDeferredTokens?: Record<string, string>; lastUserMessageId?: string;
  resolvedApprovalTokens?: string[];
}
export interface DurableCursorStorage {
  get(chatId: string): DurableUiCursor | undefined;
  set(chatId: string, state: DurableUiCursor): void;
}
export interface DurableChatTransportOptions {
  api?: string;
  fetch?: typeof globalThis.fetch;
  credentials?: RequestCredentials;
  headers?: HeadersInit;
  storage?: DurableCursorStorage;
  onRun?: (state: DurableUiCursor) => void;
  sendFullHistory?: boolean;
}
export type ChatTransportSendOptions<M extends UIMessage = UIMessage> = Parameters<ChatTransport<M>["sendMessages"]>[0];
/** @deprecated Direct-call compatibility only. AI SDK useChat never sends these triggers. */
export type LegacyDurableSendMessagesOptions<M extends UIMessage = UIMessage> = Omit<ChatTransportSendOptions<M>, "trigger"> & {
  trigger: "submit-tool-result" | "add-tool-result" | "submit-approval";
};
export class DurableTransportError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = "DurableTransportError"; }
}
/** The server owns tenant/model context; chatId binds turns to the same durable thread. */
export class DurableChatTransport<M extends UIMessage = UIMessage> implements ChatTransport<M> {
  private readonly storage: DurableCursorStorage;
  private readonly submissions = new Map<string, Promise<void>>();
  constructor(private readonly options: DurableChatTransportOptions = {}) {
    const cursors = new Map<string, DurableUiCursor>();
    this.storage = options.storage ?? { get: id => cursors.get(id), set: (id, state) => { cursors.set(id, state); } };
  }
  /** Approvals and client tool results are detected from message parts, not special SDK triggers. */
  sendMessages(options: ChatTransportSendOptions<M>): Promise<ReadableStream<UIMessageChunk>>;
  /** @deprecated Use submit-message with approval-responded / output-available / output-error parts. */
  sendMessages(options: LegacyDurableSendMessagesOptions<M>): Promise<ReadableStream<UIMessageChunk>>;
  /** @deprecated Compatibility for legacy union-typed callers; prefer ChatTransportSendOptions. */
  sendMessages(options: ChatTransportSendOptions<M> | LegacyDurableSendMessagesOptions<M>): Promise<ReadableStream<UIMessageChunk>>;
  async sendMessages(options: ChatTransportSendOptions<M> | LegacyDurableSendMessagesOptions<M>): Promise<ReadableStream<UIMessageChunk>> {
    if (options.trigger === "regenerate-message") throw new Error("Regeneration may repeat business effects. Submit a new explicit user message instead.");
    const user = options.messages.findLast(message => message.role === "user");
    const prompt = user?.parts.filter(part => part.type === "text").map(part => part.text).join("\n");
    if (!user || !user.parts.length) throw new Error("The durable route transport requires a user message.");
    const key = `${options.chatId}:${user.id}`;
    if (key.length > 200) throw new Error("chatId + message ID exceeds the route's 200-character idempotency-key limit");
    const headers = new Headers(this.options.headers);
    new Headers(options.headers).forEach((value, name) => headers.set(name, value));
    headers.set("content-type", "application/json"); headers.set("idempotency-key", key);
    const current = this.storage.get(options.chatId);
    const submitted = new Set(current?.submittedApprovalTokens ?? []);
    const approvals = new Map<string, { approvalToken: string; approved: boolean; reason?: string; result?: unknown }>();
    for (const message of options.messages.filter(message => message.role === "assistant")) for (const part of message.parts) {
      if (!("state" in part)) continue;
      if (part.state === "approval-responded" && "approval" in part) {
        const approval = part.approval as { id: string; approved: boolean; reason?: string };
        if (!submitted.has(approval.id)) approvals.set(approval.id, { approvalToken: approval.id, approved: approval.approved, reason: approval.reason });
      }
      if ("toolCallId" in part && typeof part.toolCallId === "string") {
        const token = current?.pendingDeferredTokens?.[part.toolCallId];
        if (token && !submitted.has(token) && (part.state === "output-available" || part.state === "output-error")) {
          approvals.set(token, { approvalToken: token, approved: part.state === "output-available",
            result: "output" in part ? part.output : undefined, reason: "errorText" in part ? part.errorText as string : undefined });
        }
      }
    }
    if (current && approvals.size) {
      current.resolvedApprovalTokens = [...approvals.keys()];
      this.storage.set(options.chatId, { ...current });
      for (const approval of approvals.values()) {
        const submissionKey = `${options.chatId}:${approval.approvalToken}`;
        const submit = async (): Promise<void> => {
          const response = await (this.options.fetch ?? globalThis.fetch)(
            `${(this.options.api ?? "/api/runs").replace(/\/$/, "")}/${encodeURIComponent(current.instanceId)}/decisions`,
            { method: "POST", headers, signal: options.abortSignal, credentials: this.options.credentials ?? "same-origin",
              body: JSON.stringify(approval) },
          );
          if (!response.ok) throw new DurableTransportError(response.status, await response.text());
          const saved = this.storage.get(options.chatId) ?? current;
          saved.resolvedApprovalToken = approval.approvalToken;
          saved.submittedApprovalTokens = [...new Set([...(saved.submittedApprovalTokens ?? []), approval.approvalToken])];
          this.storage.set(options.chatId, { ...saved });
        };
        let flight = this.submissions.get(submissionKey);
        if (!flight) { flight = submit(); this.submissions.set(submissionKey, flight); }
        try { await flight; } finally { this.submissions.delete(submissionKey); }
      }
      const stream = await this.reconnectToStream(options);
      if (!stream) throw new Error("Approval run has no UI stream");
      return stream;
    }
    if (current && (options.trigger !== "submit-message" || current.lastUserMessageId === user.id)) {
      const stream = await this.reconnectToStream(options);
      if (!stream) throw new Error("Tool-result run has no UI stream");
      return stream;
    }
    const response = await (this.options.fetch ?? globalThis.fetch)(this.options.api ?? "/api/runs", {
      method: "POST", headers, body: JSON.stringify({ ...options.body, prompt: prompt ?? "", threadId: options.chatId,
        messages: this.options.sendFullHistory ? options.messages : [user] }), signal: options.abortSignal,
      credentials: this.options.credentials ?? "same-origin",
    });
    if (!response.ok) throw new DurableTransportError(response.status, await response.text());
    const body: unknown = await response.json();
    if (!body || typeof body !== "object" || !("instanceId" in body) || typeof body.instanceId !== "string"
      || !/^[a-zA-Z0-9_-]{1,100}$/.test(body.instanceId)) throw new Error("Run start returned an invalid instanceId");
    const previous = this.storage.get(options.chatId);
    const turnId = "turnId" in body && typeof body.turnId === "string" ? body.turnId : undefined;
    const state: DurableUiCursor = { ...(previous?.instanceId === body.instanceId ? previous : {}),
      instanceId: body.instanceId, cursor: previous?.instanceId === body.instanceId ? previous.cursor : 0, turnId, lastUserMessageId: user.id,
      resolvedApprovalToken: undefined };
    state.resolvedApprovalTokens = undefined;
    this.storage.set(options.chatId, state); this.options.onRun?.(state);
    const stream = await this.reconnectToStream(options);
    if (!stream) throw new Error("New run has no UI stream");
    return stream;
  }
  async reconnectToStream(options: Parameters<ChatTransport<M>["reconnectToStream"]>[0]): Promise<ReadableStream<UIMessageChunk> | null> {
    const state = this.storage.get(options.chatId);
    if (!state) return null;
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(state.instanceId) || !Number.isSafeInteger(state.cursor) || state.cursor < 0) throw new Error("Invalid saved durable UI cursor");
    const headers = new Headers(this.options.headers);
    new Headers(options.headers).forEach((value, name) => headers.set(name, value));
    const transport = new DefaultChatTransport<M>({
      credentials: this.options.credentials ?? "same-origin",
      fetch: async (input, init) => {
        const response = await (this.options.fetch ?? globalThis.fetch)(input, init);
        if (!response.ok && response.status !== 204) throw new DurableTransportError(response.status, await response.text());
        // Only consumed chunk cursors are safe resume positions, not the server's high-water mark.
        return response;
      },
      prepareReconnectToStreamRequest: () => ({
        api: `${(this.options.api ?? "/api/runs").replace(/\/$/, "")}/${encodeURIComponent(state.instanceId)}/stream?cursor=${state.cursor}${state.turnId ? `&turnId=${encodeURIComponent(state.turnId)}` : ""}${state.resolvedApprovalToken ? `&resolvedApprovalToken=${encodeURIComponent(state.resolvedApprovalToken)}` : ""}${state.resolvedApprovalTokens?.length ? `&resolvedApprovalTokens=${encodeURIComponent(state.resolvedApprovalTokens.join(","))}` : ""}`,
        headers,
      }),
    });
    const stream = await transport.reconnectToStream(options);
    const save = (): void => {
      const latest = this.storage.get(options.chatId);
      if (latest?.instanceId !== state.instanceId || latest.turnId !== state.turnId) return;
      this.storage.set(options.chatId, { ...latest, cursor: Math.max(latest.cursor, state.cursor),
        messageId: state.messageId ?? latest.messageId,
        pendingDeferredTokens: { ...latest.pendingDeferredTokens, ...state.pendingDeferredTokens } });
    };
    return stream?.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform: (chunk, controller) => {
        if (chunk.type === "data-durable-cursor") {
          const data: unknown = chunk.data;
          if (!data || typeof data !== "object" || !("cursor" in data) || typeof data.cursor !== "number"
            || !Number.isSafeInteger(data.cursor) || data.cursor < 0) throw new Error("Invalid live durable cursor");
          state.cursor = Math.max(state.cursor, data.cursor);
          save();
        }
        if (chunk.type === "start" && chunk.messageId) {
          state.messageId = chunk.messageId; save();
        }
        if (chunk.type === "data-durable-approval-pending") {
          const data = chunk.data as { kind?: string; toolCallId?: string; approvalToken?: string };
          if (data?.kind === "deferred" && typeof data.toolCallId === "string" && typeof data.approvalToken === "string") {
            state.pendingDeferredTokens = { ...state.pendingDeferredTokens, [data.toolCallId]: data.approvalToken };
            save();
          }
        }
        controller.enqueue(chunk);
      },
    })) ?? null;
  }
}
