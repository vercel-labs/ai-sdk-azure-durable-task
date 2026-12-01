import { asSchema, type ToolSet, type LanguageModel } from "ai";
import { consoleLogger, type Logger } from "./logging.js";
import { PolicyConflictError, toToolResultMessage, type ToolOutcome, type CompatibleToolExecutionOptions } from "./tools.js";

export class DurableModelRegistry {
  private readonly models = new Map<string, LanguageModel>();
  register(key: string, model: LanguageModel): this {
    if (this.models.has(key) && this.models.get(key) !== model) throw new PolicyConflictError(`Model already registered: ${key}`);
    this.models.set(key, model); return this;
  }
  resolve(key: string): LanguageModel {
    const model = this.models.get(key);
    if (!model) throw new Error(`Unknown model: ${key}`);
    return model;
  }
}
export interface MCPToolSchema { name: string; description?: string; schema: Awaited<ReturnType<typeof asSchema>>["jsonSchema"] }
export interface MCPClientLike { tools(): Promise<ToolSet>; close(): Promise<void> }
export type MCPConnection = MCPClientLike;
export interface MCPClientPoolOptions {
  /** Idle time after the last borrower releases before the connection is closed. Default 300,000 ms. */
  idleTimeoutMs?: number;
  /** Receives background failures (idle disconnect). Defaults to a console-backed logger. */
  logger?: Logger;
}
export class MCPClientPool {
  private connection?: Promise<MCPConnection>;
  private toolsPromise?: Promise<ToolSet>;
  private idle?: NodeJS.Timeout;
  private active = 0;
  private closed = false;
  private readonly logger: Logger;
  readonly idleTimeoutMs: number;
  constructor(
    private readonly factory: () => Promise<MCPClientLike>,
    options: number | MCPClientPoolOptions = {},
  ) {
    const resolved = typeof options === "number" ? { idleTimeoutMs: options } : options;
    this.idleTimeoutMs = resolved.idleTimeoutMs ?? 300_000;
    this.logger = resolved.logger ?? consoleLogger;
    if (typeof factory !== "function") throw new Error("MCPClientPool requires a caller-supplied client factory");
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs <= 0) throw new Error("idleTimeoutMs must be positive");
  }
  private async borrow<T>(fn: (tools: ToolSet) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("MCP pool is closed");
    clearTimeout(this.idle); this.active++;
    try {
      if (!this.connection) this.connection = this.factory();
      const connection = this.connection;
      let client: MCPConnection;
      try { client = await connection; }
      catch (error) {
        if (this.connection === connection) this.connection = undefined;
        throw error;
      }
      const discovery = this.toolsPromise ??= client.tools();
      let tools: ToolSet;
      try { tools = await discovery; }
      catch (error) {
        if (this.toolsPromise === discovery) this.toolsPromise = undefined;
        throw error;
      }
      return await fn(tools);
    } finally {
      this.active--;
      if (!this.active && !this.closed) {
        this.idle = setTimeout(() => {
          void this.disconnect().catch(error => { this.logger.error("MCP idle disconnect failed", error); });
        }, this.idleTimeoutMs);
        this.idle.unref();
      }
    }
  }
  listTools(): Promise<MCPToolSchema[]> {
    return this.borrow(async tools => Promise.all(Object.entries(tools).map(async ([name, definition]) => ({
      name, description: typeof definition.description === "string" ? definition.description : undefined,
      schema: await asSchema(definition.inputSchema).jsonSchema,
    }))));
  }
  callTool(name: string, input: unknown, toolCallId: string): Promise<unknown> {
    return this.executeTool(name, input, { toolCallId, messages: [], context: undefined }).then(outcome => outcome.value);
  }
  executeTool(name: string, input: unknown, options: CompatibleToolExecutionOptions): Promise<ToolOutcome> {
    return this.borrow(async tools => {
      const definition = tools[name];
      if (!definition?.execute) throw new Error(`Unknown executable MCP tool: ${name}`);
      const value = await definition.execute(input, options);
      const result = await toToolResultMessage({ toolCallId: options.toolCallId, toolName: name, input }, { value }, definition);
      return { value, modelOutput: result.output };
    });
  }
  private async disconnect(): Promise<void> {
    const connection = this.connection; this.connection = undefined; this.toolsPromise = undefined;
    if (connection) await (await connection).close();
  }
  async close(): Promise<void> {
    if (this.active) throw new Error("Cannot close MCP pool with active calls");
    this.closed = true; clearTimeout(this.idle); await this.disconnect();
  }
}
