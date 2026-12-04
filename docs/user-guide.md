# Developer guide: using the Durable Task extension for the Vercel AI SDK

This guide explains the public APIs of `ai-sdk-azure-durable-task`.
Start with the [Getting Started Guide](getting-started.md) for installation and
emulator wiring. Examples below either run with the in-memory harness or export
factories/handlers whose application dependencies are explicit parameters.
Use `npx tsx <file>.ts` for standalone Node.js examples.

> [!NOTE]
> **Public Preview:** `ai-sdk-azure-durable-task` `0.1.0` is pre-1.0
> Preview software for evaluation and feedback. APIs, behaviors, packaging,
> and support may change or be retired before General Availability.

## Authoring durable agents

Use `DurableTaskAgent` for an agent defined directly from native AI SDK settings.
`defineDurableTaskAgent` additionally infers dependency types from `depsFactory`
and binds them to your tools. `attachDurability` wraps an existing
`ToolLoopAgent` without rewriting its tools and inherits the supported settings
from its public `settings` getter. On AI SDK releases without that getter, retain
the execution settings and pass them explicitly.
The original instance remains a native agent.

This complete example uses structured output, a prepared step, an outer stop
condition, and worker callbacks:

```ts
import { Output, stepCountIs } from "ai";
import { z } from "zod";
import { DurableTaskAgent } from "ai-sdk-azure-durable-task";
import {
  createInMemoryHarness, scriptedModel, text,
} from "ai-sdk-azure-durable-task/testing";

const agent = new DurableTaskAgent({
  name: "summary",
  model: scriptedModel(() => text('{"summary":"Durable execution preserves progress."}')),
  output: Output.object({ schema: z.object({ summary: z.string() }) }),
  stopWhen: stepCountIs(3),
  prepareStep: ({ totalStepNumber }) => ({
    instructions: `Produce a JSON summary. Durable step: ${totalStepNumber}.`,
    temperature: 0,
  }),
  onStepEnd: step => console.log("Step tokens:", step.usage.totalTokens),
  onEnd: event => console.log("Total tokens:", event.totalUsage.totalTokens),
});
const harness = createInMemoryHarness();
agent.register(harness.worker);
await harness.worker.start();
try {
  const result = await agent.client(harness.client).run("Summarize durability");
  console.log(result.output.summary);
} finally {
  await harness.close();
}
```

`prepareStep` receives turn-local `stepNumber`/`steps` and global
`totalStepNumber`, initial messages, accumulated response messages, and effective
context. Prepared model, messages, tools, instructions, and call settings are
applied on the worker. Instruction/runtime-context changes survive rollover.
`onStepEnd`/`onEnd` are aliases of `onStepFinish`/`onFinish`; hooks execute on the
worker, not in replay. Hooks are not an exactly-once side-effect mechanism.

| Concern | Guidance |
| --- | --- |
| AI SDK versions | Declared peer range: `>=6.0.303 <8.0.0`; SDK 6 and 7 |
| Instructions | `instructions` or `system` |
| Context / telemetry | `runtimeContext` / `experimental_context`; `telemetry` / `experimental_telemetry` |
| Structured output | Native `Output.object({ schema })`; inferred `result.output` |
| Stop conditions | Native `stopWhen` over persisted steps; `Limits` bounds the durable run |
| Provider retries | Native `maxRetries` defaults to 2; separate from activity retries |
| Unsupported native settings | Do not silently copy `prepareCall`, `callOptionsSchema`, native `abortSignal`/`timeout`, repair/download callbacks |

Native string/tool results, provider metadata, sources, finish reasons, and
custom `toModelOutput` formats are preserved. Legacy `DurableAgent` and
`defineDurableAgent` are deprecated, identity-preserving aliases; use the canonical
`DurableTaskAgent` and `defineDurableTaskAgent` names. This extension uses the
Durable Task engine, not Workflow DevKit's `WorkflowAgent`.
See [migration details](#migration-from-native-agents).

## Tool durability and execution policies

Native `ai.tool()` definitions run as durable activities by default. Use
`durableTool` to access `options.durable` and worker dependencies, and `ToolPolicy`
to select retries, timeouts, or local execution.

```ts
import { z } from "zod";
import {
  durableTool, ToolPolicy, ToolExecution, LocalToolMode, RetryPolicy,
} from "ai-sdk-azure-durable-task";

export const tools = {
  reserve: durableTool({
    inputSchema: z.object({ itemId: z.string() }),
    policy: new ToolPolicy({
      execution: ToolExecution.DURABLE,
      retryPolicy: new RetryPolicy({ maxNumberOfAttempts: 3, firstRetryIntervalInMilliseconds: 1000 }),
      timeoutMs: 10_000,
    }),
    execute: ({ itemId }, options) => ({
      itemId, idempotencyKey: options.durable.idempotencyKey,
    }),
  }),
  normalize: durableTool({
    inputSchema: z.object({ value: z.string() }),
    policy: new ToolPolicy({
      execution: ToolExecution.LOCAL,
      localMode: LocalToolMode.ORCHESTRATOR_INLINE,
    }),
    execute: ({ value }) => value.trim().toLowerCase(),
  }),
  preview: durableTool({
    inputSchema: z.object({ value: z.string() }),
    policy: new ToolPolicy({
      execution: ToolExecution.LOCAL,
      localMode: LocalToolMode.ACTIVITY_INLINE,
    }),
    execute: async ({ value }) => `Preview: ${value}`,
  }),
};
```

| Execution policy | Behavior |
| --- | --- |
| `DURABLE` | Separate activity checkpoint; configured retries/timeouts |
| `LOCAL` + `ORCHESTRATOR_INLINE` | Pure synchronous replay code; no RPC, I/O, randomness, wall clock, or live deps |
| `LOCAL` + `ACTIVITY_INLINE` | Runs inside a worker activity with one attempt and no automatic retry |

LOCAL policies cannot specify durable retries/timeouts. `maxConcurrency` on the
agent bounds ordered batches of parallel tools. `toolPolicies` overrides policies
by tool name; `modelRetryPolicy` separately controls model activity retries.
Set native `maxRetries: 0` if the activity policy alone should retry the provider.
Timeout cancellation is cooperative; an external operation may still complete.

For mutations, atomically bind `options.durable.idempotencyKey` to the downstream
operation. The key is stable across attempts and rollover, not an exactly-once
guarantee. A run-start `idempotencyKey` deduplicates scheduling and is distinct from
the per-tool effect key.

| Tool failure | Result |
| --- | --- |
| Ordinary exception | After retries, a model-visible `tool-error` allows recovery |
| `NonRetryableToolError` | Model-visible business rejection without activity retry |
| `FatalToolError` | Fails the run rather than continuing the model loop |
| `failRunOnToolError: true` | Fails the run on tool errors |

For example, classify expected business rejections separately from a fatal
configuration failure:

```ts
import {
  NonRetryableToolError, FatalToolError,
} from "ai-sdk-azure-durable-task";

export function validateReservation(available: boolean, configured: boolean) {
  if (!configured) throw new FatalToolError("Reservation service is not configured");
  if (!available) throw new NonRetryableToolError("Item is no longer available");
  return { accepted: true };
}
```

## Dependency injection and context

Only JSON-serializable `depsInput` crosses the scheduler boundary. Construct
live database/service clients in `depsFactory` on each worker activity attempt.
Use `depsCleanup` or `Symbol.asyncDispose`/`Symbol.dispose` to release them on
success, error, or timeout. Do not dispose a shared pooled client accidentally.

This factory keeps dependency input and tool dependencies fully inferred:

```ts
import type { LanguageModel } from "ai";
import { z } from "zod";
import { defineDurableTaskAgent } from "ai-sdk-azure-durable-task/worker";

interface CreditApi {
  issue(amount: number, idempotencyKey: string): Promise<{ receiptId: string }>;
  close(): Promise<void>;
}
export function buildSupportAgent(
  model: LanguageModel,
  connect: (tenantId: string) => Promise<CreditApi>,
) {
  return defineDurableTaskAgent({
    name: "support_di", model,
    depsFactory: async (input: { tenantId: string }) => ({
      creditApi: await connect(input.tenantId),
    }),
    depsCleanup: deps => deps.creditApi.close(),
    tools: bind => ({
      credit: bind({
        inputSchema: z.object({ amount: z.number().positive() }),
        execute: ({ amount }, { deps, durable }) =>
          deps.creditApi.issue(amount, durable.idempotencyKey),
      }),
    }),
  });
}
```

The resulting client requires `{ depsInput: { tenantId } }` at
`start`, `run`, and `runSession`. Authenticate the tenant before constructing that
input; model-generated tool arguments are not authority for tenant selection.

Use `runtimeContext` for serializable execution context and `toolsContext` for
per-tool scoped context. Agent `contextSchema` parses runtime context; a tool's
`contextSchema` parses its context before approval/execution, including inline
tools. Runtime context is separate from live `deps`.

```ts
import type { LanguageModel } from "ai";
import { z } from "zod";
import { DurableTaskAgent, durableTool } from "ai-sdk-azure-durable-task";

export function contextualAgent(model: LanguageModel) {
  return new DurableTaskAgent({
    name: "contextual", model,
    runtimeContext: { locale: "en-US" },
    contextSchema: z.object({ locale: z.string() }),
    toolsContext: { lookup: { region: "west" } },
    tools: {
      lookup: durableTool({
        inputSchema: z.object({ query: z.string() }),
        contextSchema: z.object({ region: z.string() }),
        execute: ({ query }, options) => ({
          query, context: options.context, runtimeContext: options.runtimeContext,
        }),
      }),
    },
  });
}
```

Functions, class instances, cycles, nested `undefined`, and non-finite numbers
cannot be losslessly serialized. Do not cast away a
`ToolRequiresDepsNotProvidedByDepsFactory` error: fix the factory or use the
bound-tools callback.

## Conversation state, sessions, and scaling limits

`run(prompt)` completes a single run; `start(prompt)` returns a handle.
Without a store, history is inline and a separate call must explicitly pass
`messages: previousResult.messages`. A `HistoryStore` persists snapshots and
thread heads; a `threadId` associates successive runs with conversation history.

`runSession` maintains a durable, multi-turn orchestration. Each call on the same
thread enqueues a turn; `waitForTurn` waits for that handle's turn, and `finish`
closes the session. See the
[complete session program](getting-started.md#step-5-run-a-multi-turn-conversational-session).

| Store | Import / intended use |
| --- | --- |
| `InMemoryHistoryStore` | Root; isolated, same-process tests |
| `FileHistoryStore(directory)` | Root; persistent local snapshots |
| `SqliteHistoryStore(filename)` | `/stores/sqlite`; local SQLite snapshots |
| `PostgresHistoryStore({ pool, namespace, tenantId })` | `/stores/postgres`; caller-owned structural pool; shared, tenant-scoped snapshots |

`SqliteHistoryStore` implements `HistoryStore`, not `DecisionStore`; the package
does not ship a SQLite decision adapter. Use `InMemoryDecisionStore` for a
same-process demo or `PostgresDecisionStore` for persistent decisions. PostgreSQL
provides separate history/decision classes.
Initialize shared stores before serving traffic. The caller creates, configures
and closes PostgreSQL pools and Redis clients after worker shutdown; adapter
`close()` never ends caller-owned connections. File/SQLite stores are not cross-host adapters.

```ts
import type { LanguageModel } from "ai";
import {
  DurableTaskAgent, InMemoryHistoryStore, Limits,
} from "ai-sdk-azure-durable-task";

export function boundedConversation(model: LanguageModel) {
  return new DurableTaskAgent({
    name: "bounded_chat", model,
    historyStore: new InMemoryHistoryStore(),
    toolOutputOffloadThresholdBytes: 32_768,
    limits: new Limits({
      maxSteps: 100,
      stepsPerGeneration: 10,
      maxTurnsPerGeneration: 4,
      maxGenerationBytes: 512_000,
    }),
  });
}
```

Owned runs automatically `continueAsNew` at configured generation boundaries,
carrying history pointers, unread events, and global step/cursor counters.
Defaults are `maxSteps: 100`, `maxTurnsPerGeneration: 20`,
`maxGenerationBytes: 512_000`; `stepsPerGeneration` is opt-in.
`maxSteps` returns completed history by default; `throwOnMaxSteps: true` makes
the business budget a hard failure.

With a history store, tool outputs exceeding `toolOutputOffloadThresholdBytes`
(default 32,768 serialized UTF-8 bytes) are claim-checked and hydrated for the
model/UI. Rollover bounds scheduler generations, not the provider context window.
Keep referenced snapshots until no live run needs them.

Serialize independent runs for a thread. CAS detects conflicting heads but cannot
undo effects from a losing run. Session dependency input is fixed at creation;
status retains only the latest 32 completed turn IDs. Archive older results in
application storage rather than waiting on evicted turn IDs.

## Human-in-the-loop approvals and browser tools

Set tool `needsApproval` to a boolean/predicate, or configure agent-level
`toolApproval` with per-tool statuses/predicates or a generic predicate. Undefined
agent rules fall back to the tool's rule. `approvalTimeoutMs` bounds parked gates;
timeouts return an error tool result without executing the protected operation.

Use `waitForApprovalOrCompletion` to detect a gate, `pendingDecision` to retrieve
full typed input, and token-required `approvePending` to submit the reviewed gate.
This complete offline example handles multiple gates, one decision at a time:

```ts
import { tool } from "ai";
import { z } from "zod";
import {
  DurableTaskAgent, InMemoryDecisionStore,
} from "ai-sdk-azure-durable-task";
import {
  createInMemoryHarness, scriptedModel, calls, text,
} from "ai-sdk-azure-durable-task/testing";

const agent = new DurableTaskAgent({
  name: "approvals", decisionStore: new InMemoryDecisionStore(),
  approvalTimeoutMs: 60_000,
  toolApproval: { publish: "user-approval" },
  model: scriptedModel(prompt => prompt.some(m => m.role === "tool")
    ? text("Both publications completed.")
    : calls(
      { name: "publish", id: "publish-1", input: { title: "First" } },
      { name: "publish", id: "publish-2", input: { title: "Second" } },
    )),
  tools: {
    publish: tool({
      inputSchema: z.object({ title: z.string() }),
      execute: ({ title }) => `Demo publication: ${title}`,
    }),
  },
});
const harness = createInMemoryHarness();
agent.register(harness.worker);
await harness.worker.start();
try {
  const handle = await agent.client(harness.client).start("Publish two drafts");
  const submitted = new Set<string>();
  while ("toolCallId" in await handle.waitForApprovalOrCompletion()) {
    const pending = await handle.pendingDecision();
    if (!pending) throw new Error("Missing decision");
    if (submitted.has(pending.approvalToken)) {
      await new Promise(resolve => setTimeout(resolve, 10));
      continue;
    }
    console.log("Review:", pending.input);
    await handle.approvePending({
      approvalToken: pending.approvalToken, approved: true, reason: "Demo only",
    });
    submitted.add(pending.approvalToken);
  }
  console.log((await handle.waitForResult()).text);
} finally {
  await harness.close();
}
```

This automatically approves **demo** actions, not production operations. In an
application, review full input in an authorized UI and submit the displayed token.
Parallel gates can resolve out of order; status/UI updates as each decision arrives.
Use `InMemoryDecisionStore` only in the same process. Use `PostgresDecisionStore`
for persistent decisions across hosts; never treat `argsPreview` as the
authoritative input.

An execute-less tool is a **deferred tool**: the worker parks until a browser or
external client returns its result. Define its native `inputSchema` without
`execute`; use `handle.resolveDeferredCall(toolCallId, result, { approvalToken })`.

```ts
import type { LanguageModel } from "ai";
import { tool } from "ai";
import { z } from "zod";
import {
  DurableTaskAgent, InMemoryDecisionStore,
} from "ai-sdk-azure-durable-task";

export function browserLocationAgent(model: LanguageModel) {
  return new DurableTaskAgent({
    name: "browser_location", model,
    decisionStore: new InMemoryDecisionStore(),
    tools: {
      location: tool({
        description: "Request the user's location from the browser",
        inputSchema: z.object({ reason: z.string() }),
      }),
    },
  });
}
```

Register this factory's agent on the worker; the browser must obtain consent
before returning location data. Replace its in-memory decision store with shared
persistent decisions in a split-host deployment.

The browser transport also sends completed client tool results to the decision
route. A shared decision store plus `approvePending` with a result is the
receipt-backed application path. Deferred results are untrusted external input;
validate and authorize them at the route.

Legacy `approve`/`approveToolCall` accept optional tokens and are deprecated.
Do not use them for new application decision routes. Stale tokens, already-recorded
decisions, and missing gates have distinct typed errors. Atomic receipts cover
the decision store; DTS event delivery is at least once, not a cross-service
transaction. Use an application outbox for unattended delivery recovery.
See [decision safety details](#decisions-events-and-upgrades).

## Multi-agent and custom orchestrations

`child.asTool()` turns a durable agent into a native tool backed by a child
orchestration. Parent handles expose and route child approvals, and stream child
completion. Bind required child dependency input with
`child.asTool({ depsInput: ... })`; input mapper functions must be synchronous
and deterministic, with no live worker dependency access.

Inside custom async-generator orchestrators, use `yield*` for durable work:

```ts
import type { LanguageModel } from "ai";
import type { OrchestrationContext } from "@microsoft/durabletask-js";
import {
  DurableTaskAgent, durableGenerateText,
} from "ai-sdk-azure-durable-task";

export function createResearchWorkflow(model: LanguageModel) {
  const researcher = new DurableTaskAgent({ name: "researcher", model });
  const writer = new DurableTaskAgent({
    name: "report_writer", model, tools: { research: researcher.asTool() },
  });
  async function* report(ctx: OrchestrationContext, topic: string) {
    const facts = yield* researcher.runInOrchestration(ctx, topic);
    const draft = yield* durableGenerateText(ctx, {
      agent: writer, prompt: `Write a report using: ${facts.text}`, temperature: 0,
    });
    return draft.text;
  }
  return { researcher, writer, report };
}
```

Register the agents and `addNamedOrchestrator("report", report)` before worker
startup. For fan-out/fan-in, schedule child orchestrations and use
`ctx.whenAll(tasks)`; see [example 04](../examples/04_multi_agent_graph.ts).
Branch on persisted results, and use external-event waits for human decisions.
Custom orchestrator owners must design their rollover boundary; an embedded agent
does not transparently `continueAsNew` an arbitrary surrounding workflow.

For MCP tools, supply a factory returning a structural `MCPClientLike`:
`tools(): Promise<ToolSet>` and `close(): Promise<void>`. The SDK does not import
or depend on `@ai-sdk/mcp`; the application can install a matching client
(1.x for SDK 6 or 2.x for SDK 7) or provide another implementation.
Configure worker connection pools and namespaced policies:

```ts
import type { LanguageModel } from "ai";
import {
  DurableTaskAgent, MCPClientPool, ToolPolicy,
  type MCPClientLike,
} from "ai-sdk-azure-durable-task";

export function mcpAgent(model: LanguageModel, createClient: () => Promise<MCPClientLike>) {
  const pool = new MCPClientPool(createClient);
  const agent = new DurableTaskAgent({
    name: "mcp_assistant", model,
    mcp: { catalog: pool },
    mcpToolPolicies: { catalog__lookup: new ToolPolicy({ timeoutMs: 10_000 }) },
  });
  return { agent, close: () => pool.close() };
}
```

Pools share discovery, cache tool schemas, and disconnect when idle. Close them
explicitly after stopping the worker; do not close during active calls. Tool
names are routed exactly and collisions are rejected. Tool discovery/model calls
and MCP execution happen on workers, never in deterministic replay.

## Reliable streaming and Next.js useChat

Use the split topology: **Node.js routes import `/client`; a separate long-lived
worker imports `/worker`; browsers import `/transport`**. The SDK repository
does not include application workspaces; use the factories below and
[route example](../examples/09_nextjs_route_client.ts) in your own web application.

Configure matching `StreamPublisher` and `StreamSubscriber` implementations.
`InMemoryStreamBroker` is both in one process; `RedisStreamBroker` is the shared
adapter for separate hosts. A publisher selects worker `streamText`; without a
subscriber, the response helper falls back to completed text.

This factory creates worker-side lifecycle and route-side client configuration.
Its store/broker arguments can be PostgreSQL and Redis adapters:

```ts
import type { LanguageModel } from "ai";
import type { DTSClient, HistoryStore, DecisionStore, StreamBroker } from "ai-sdk-azure-durable-task";
import { DurableTaskAgent, createWorker } from "ai-sdk-azure-durable-task/worker";
import { createDurableClient } from "ai-sdk-azure-durable-task/client";

export function splitAgent(
  model: LanguageModel, sdk: DTSClient, historyStore: HistoryStore,
  decisionStore: DecisionStore, broker: StreamBroker,
) {
  const agent = new DurableTaskAgent({
    name: "chat", model, historyStore, decisionStore,
    streamPublisher: broker, streamSubscriber: broker,
  });
  const service = createWorker({
    endpoint: "http://localhost:8080", taskhub: "vercel-ai", credential: null,
    register: worker => { agent.register(worker); },
  });
  const client = createDurableClient(sdk, {
    name: "chat", historyStore, decisionStore, streamSubscriber: broker,
  });
  return { service, client };
}
```

The factory illustrates matching contracts; deploy the two sides as separate
modules/processes so the route never imports the model or worker graph.
Use the same name/version, output parser, namespaces, tenant scope, and stores.
In an authorized Node route, `await handle.toUIMessageStreamResponse({ cursor })`
returns native AI SDK SSE. A reader abort/timeout does not terminate the workflow.

Install `pg` and `redis` in your application for these example clients, not as
SDK dependencies. Adapters accept pure TypeScript `PgPoolLike`/`PgClientLike`
and `RedisClientLike` interfaces, without driver declarations or dynamic imports.
Construct clients using application-supplied connection settings and the same
namespace/tenant on both hosts:

```ts
import pg from "pg";
import { createClient } from "redis";
import {
  PostgresHistoryStore, PostgresDecisionStore,
} from "ai-sdk-azure-durable-task/stores/postgres";
import { RedisStreamBroker } from "ai-sdk-azure-durable-task/streaming/redis";

export async function sharedState(databaseUrl: string, redisUrl: string, tenantId: string) {
  const scope = { namespace: "support-app", tenantId };
  const pool = new pg.Pool({ connectionString: databaseUrl });
  pool.on("error", error => console.error("Postgres connection error", error.message));
  const client = createClient({ url: redisUrl });
  client.on("error", error => console.error("Redis connection error", error.message));
  const history = new PostgresHistoryStore({ ...scope, pool });
  const decisions = new PostgresDecisionStore({ ...scope, pool });
  const broker = new RedisStreamBroker({ ...scope, client, maxLength: 10_000 });
  try {
    await client.connect();
    await Promise.all([history.initialize(), decisions.initialize(), broker.probe()]);
    return {
      history, decisions, broker,
      close: () => Promise.all([pool.end(), client.quit()]),
    };
  } catch (error) {
    await pool.end();
    if (client.isOpen) client.destroy();
    throw error;
  }
}
```

Authenticate the tenant before invoking the factory. Load connection settings from
your application's secret management, not committed source. Configure TLS, store
retention, schema permissions, and tenant isolation for your deployment.

Install the AI SDK React binding matching your SDK major in the web app. This
browser-only hook wires `useChat` and persists the entire cursor state:

```ts
import { useChat } from "@ai-sdk/react";
import { useMemo } from "react";
import type { UIMessage } from "ai";
import {
  DurableChatTransport, type DurableUiCursor,
} from "ai-sdk-azure-durable-task/transport";

export function useDurableChat(chatId: string, cachedMessages: UIMessage[]) {
  const transport = useMemo(() => new DurableChatTransport({
    api: "/api/runs",
    storage: {
      get: id => {
        const value = sessionStorage.getItem(`durable:${id}`);
        return value ? JSON.parse(value) as DurableUiCursor : undefined;
      },
      set: (id, state) => sessionStorage.setItem(`durable:${id}`, JSON.stringify(state)),
    },
  }), []);
  return useChat({ id: chatId, transport, messages: cachedMessages, resume: true });
}
```

Scope storage keys/chat IDs to the authenticated subject and tenant; clear them
on sign-out. Persist the **message list as well as cursor state** in the app.
Keep the partial assistant with its stable ID when resuming. If no message cache
exists, reset the cursor to zero and rebuild from retained events.

The transport submits the newest user message/attachments, binds `chatId` to a
durable thread, and sends approval/browser-tool results to the same run.
It reconnects from the consumed cursor after refresh or an approval boundary,
without scheduling a replacement run. A retention gap is explicit (HTTP 410);
fetch authoritative status/result rather than pretending missing chunks exist.

Streaming is **committed-step streaming**, not pre-commit per-token latency.
Chunks publish only after the model checkpoint commits. Stable assistant
start/finish spans steps; a parked approval does not finish that assistant.
Projection retries redeliver the same immutable output instead of rerunning a
successful model call. Broker retention is separate from durable execution history.
See [stream/cursor details](#streaming-and-mcp).

## In-flight versioning and migrations

`version` identifies a registered execution contract. `previousVersions` retains
complete old configurations so in-flight runs can drain on their recorded
version. Keep old models, tools, limits, dependency factories, and stores available.
This factory registers an explicit migration and retains version 1:

```ts
import type { LanguageModel } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { DurableTaskAgent, InMemoryDecisionStore } from "ai-sdk-azure-durable-task";

export function versionedAgent(model: LanguageModel) {
  const decisionStore = new InMemoryDecisionStore();
  const config = (version: string) => ({
    name: "versioned", version, model, decisionStore,
    tools: {
      payout: tool({
        inputSchema: z.object({ amount: z.number().positive() }),
        needsApproval: true,
        execute: ({ amount }) => `Demo ${version}: ${amount}`,
      }),
    },
  });
  return new DurableTaskAgent({
    ...config("v2"),
    previousVersions: { v1: config("v1") },
    migrations: {
      "v1->v2": ({ state, payload }) => {
        const { amount } = z.object({ amount: z.number().positive() }).parse(payload);
        const pending = state.pendingTurn?.calls.find(call => call.toolName === "payout");
        if (!pending) throw new Error("Upgrade requires a parked payout");
        pending.input = { amount };
        return state;
      },
    },
  });
}
```

Start an old run with `{ version: "v1" }`, wait for its parked gate, then call
`await handle.upgrade("v2", { amount: 275 })`. Poll `customStatus` until the new
version/generation is visible, display the new pending decision, and obtain
**fresh approval**. A previous token never authorizes migrated arguments.

Migrations receive serializable state/payload and must be deterministic.
Conflicting registrations for the same name/version fail preflight; retained
child versions coalesce under stable dispatchers. Route clients need matching
old output parsers/stores in their own `previousVersions` configuration.
See [example 07](../examples/07_versioning_and_migration.ts) and
[version drain guidance](operations.md).

## Unit and integration testing

Import test fixtures only from `/testing`. `createInMemoryHarness` executes real
Durable Task replay/activity logic without network infrastructure; it is not a
production persistence backend. `scriptedModel` supplies deterministic provider
responses and synthetic usage.

```ts
import assert from "node:assert/strict";
import { DurableTaskAgent } from "ai-sdk-azure-durable-task";
import {
  createInMemoryHarness, scriptedModel, text,
} from "ai-sdk-azure-durable-task/testing";

const agent = new DurableTaskAgent({
  name: "test_hello", model: scriptedModel(() => text("Hello")),
});
const harness = createInMemoryHarness();
agent.register(harness.worker);
await harness.worker.start();
try {
  const result = await agent.client(harness.client).run("Greet me");
  assert.equal(result.text, "Hello");
  assert.equal(result.totalUsage.totalTokens, 20);
  assert(harness.worker.executedActivities.some(a => a.name.endsWith("__model_step")));
} finally {
  await harness.close();
}
```

`MockLanguageModelV3` supports SDK 6 fixtures; `MockLanguageModelV4` supports SDK 7.
Use `scriptedModel(script, "v4")` with SDK 7 when selecting the model protocol
explicitly. Both mocks are exported from `/testing`; do not mix their protocol
versions unintentionally. Streaming fixtures use native simulated AI SDK streams.

From the repository:

```powershell
npm run build
npm run typecheck
npm test
npm run check:package
npm run test:emulator
```

Hosted tests need configured Azure identity/endpoint and explicitly skip without
them. Emulator/offline success is not commercial-provider or hosted acceptance.
See [development](development.md), [hosted DTS](Hosted-DTS.md), and
[support matrix](support-matrix.md).

## Detailed contracts and migration reference

The sections below document the compatibility and safety boundaries behind the
examples. Use them when migrating existing agents or implementing custom adapters.

## Start with the bound-tools factory: no explicit generics

Author the worker contract first. `defineDurableTaskAgent` infers the dependency
input, live dependency object, tool inputs/outputs and final output. Do not start
with a four-parameter generic list or cast a dependency mismatch away.

```ts
import { defineDurableTaskAgent } from "ai-sdk-azure-durable-task/worker";
import type { LanguageModel } from "ai";
import { z } from "zod";

interface CreditApi {
  issue(amount: number, idempotencyKey: string): Promise<{ receiptId: string }>;
  close(): Promise<void>;
}
export function buildSupportAgent(
  model: LanguageModel,
  connect: (tenantId: string) => Promise<CreditApi>,
) {
  return defineDurableTaskAgent({
    name: "support", model,
    depsFactory: async (input: { tenantId: string }) => ({
      creditApi: await connect(input.tenantId),
    }),
    depsCleanup: deps => deps.creditApi.close(),
    tools: bind => ({
      credit: bind({
        inputSchema: z.object({ amount: z.number().positive() }),
        needsApproval: ({ amount }) => amount > 100,
        execute: ({ amount }, { deps, durable }) =>
          deps.creditApi.issue(amount, durable.idempotencyKey),
      }),
    }),
  });
}
```

Only JSON `depsInput` crosses the wire. `CreditApi` is constructed per worker
attempt, never serialized or accessed from replay. The downstream service must
atomically honor the supplied idempotency key. The result of `buildSupportAgent`
requires `{depsInput:{tenantId:string}}` at `start`/`run`/`runSession`, and exposes
exact `credit` tool-call input types. Add native `Output.object({schema})` to infer
structured `result.output` too. Register before starting the long-lived worker:

```ts
const agent = buildSupportAgent(model, connectCreditApi);
agent.register(worker);
await worker.start(); // on the worker host, not inside an HTTP request
const handle = await agent.client(sdk).start("Credit 350", {
  depsInput: { tenantId: authenticatedSession.tenantId },
});
```

`model`, `worker`, `sdk`, `connectCreditApi` and `authenticatedSession` in the
second fragment are application integrations. For complete runnable wiring see
[the split Next.js/worker guide](#reliable-streaming-and-nextjs-usechat); for isolated engine work
import `createInMemoryHarness` from `/testing`. Node routes import `/client`,
not model/tool registration code. This is not an Edge-compatible package.

## Migration from native agents

`attachDurability(native, options)` and `extractToolLoopAgentSettings` copy the
public `native.tools` property and take supported defaults from the public
`native.settings` getter. They do **not** intercept the source agent's
`.generate()`/`.stream()` or inspect private settings.

```ts
const durable = attachDurability(nativeAgent, { name: "support", temperature: 0 });
```

Inheritance also applies when the options already repeat the settings: a hook
or instruction that exists only on the native agent now runs in the durable
agent, and a native agent that uses a rejected setting from the table below
fails at attachment. Pass `{ tools: nativeAgent.tools }` as the source to attach
with explicit options only.

AI SDK releases without the `ToolLoopAgent.settings` getter keep `settings`
private. With those releases, keep the original config in an application-owned
variable and pass it explicitly, or supply it through an application-owned
`{ tools, settings }` wrapper:

```ts
const durable = attachDurability(
  { tools: nativeAgent.tools, settings: retained },
  { name: "support", temperature: 0 },
);
```

Public defaults include `model`, `instructions`/`system`, `output`, `stopWhen`,
`prepareStep`, `toolApproval`, `onStepFinish`/`onStepEnd`, `onFinish`/`onEnd`,
`experimental_telemetry`/`telemetry`, `experimental_context`/`runtimeContext`,
`toolsContext`, `contextSchema`, tool selection/provider options and ordinary
call settings. Explicit options override defaults (including instruction,
context and telemetry aliases); source tools remain authoritative. Worker-only
policies, factories, stores and durable names still belong in the explicit options.
Unsupported public settings fail rather than being silently dropped.

**Public API boundary:** in AI SDK releases without the getter, the
TypeScript-private `settings` compiles to an ordinary JavaScript field. Simply
testing `"settings" in nativeAgent` would read private internals there. The
adapter therefore ignores a plain `settings` field on a `ToolLoopAgent` instance
and reads `settings` only through the public getter.

In the table, "explicitly retain" applies to AI SDK releases without the getter;
with the getter those settings are inherited unless an explicit option overrides
them.

| Native setting | Migration action |
|---|---|
| `tools` | Extracted from the public source; dependency compatibility is still checked |
| `model`, `instructions`/`system`, `output` | Explicit options or supported public settings defaults |
| `toolChoice`, `activeTools`, `providerOptions` | Explicitly retain |
| `prepareStep`, `stopWhen`, `onStepFinish`, `onFinish` | Explicitly retain; run on worker with persisted steps/context |
| temperature, maxOutputTokens, topP/topK, presence/frequency penalties, stopSequences, seed, headers | Explicitly retain; per-run `callSettings` / per-step overrides supported |
| `experimental_context` | Explicitly retain lossless JSON; effective prepared context survives rollover |
| `experimental_telemetry` | Explicitly retain; forwarded inside model activity, not run in replay |
| `prepareCall`, `callOptionsSchema` | Unsupported; validate/prepare serializable input at the application boundary; native preparation can dynamically replace model/tools with non-serializable values |
| `maxRetries` | Defaults to 2 native provider retries; `modelRetryPolicy` separately retries DTS model activities |
| `abortSignal`, native `timeout` | Rejected; live signals cannot cross durable processes, and run-wide wall clocks incorrectly include approval waits and retry timers. Use reader abort, `client.terminate(instanceId, reason)`, tool `timeoutMs`, `approvalTimeoutMs` and DTS retry policies |
| `experimental_repairToolCall`, `experimental_download` | Rejected; no silent partial native migration |

**Default budget changes:** native SDK v6 `ToolLoopAgent` defaults to
`stepCountIs(20)`; this adapter defaults to **`Limits({maxSteps:100})`**. If the
old budget matters, explicitly retain the stop condition and/or set
`new Limits({maxSteps:20})`. Rollover limits bound generations, not the business
budget and not the growing model transcript.

```ts
const retained = {
  name: "support", model, instructions, output, toolChoice,
  activeTools, providerOptions, prepareStep, stopWhen, onStepFinish, onFinish,
  experimental_telemetry,
  limits: new Limits({ maxSteps: 20 }),
};
validateAgentConfig(retained);
const durable = attachDurability(nativeAgent, retained);
```

`validateAgentConfig` also catches unsupported properties introduced by JavaScript
or object spreads, with an actionable replacement. TypeScript's excess-property
checks alone do not catch every spread. Native-only callbacks are not silently
ignored. Do not spread a whole opaque/native settings object into an adapter and
assume equivalent request-time behavior.

## Register and call

`defineDurableAgent`, `new DurableAgent({ name, model, tools, output, ... })` and
`attachDurability(config)` share the same implementation. Call `.register` before
starting either an SDK TaskHubGrpcWorker or Azure-managed worker builder, then
`.client(dtsClient)`. `run` waits for a result; `start` returns a handle;
`reconnect` only addresses existing work. Calls use ordinary promises outside
the orchestrator.

A native ToolLoopAgent exposes its tools and, through the public `settings`
getter, its model, instructions and other execution settings.
`attachDurability(nativeAgent, { name })` inherits the supported ones; explicit
options win. On AI SDK releases without the getter,
`attachDurability(nativeAgent, { name, model, system, ... })` requires
explicit execution configuration. It does not inspect private `.settings` or
silently copy callbacks from private fields. Retain the full original settings and pass instructions,
toolChoice, activeTools, providerOptions, prepareStep, stopWhen, onStepFinish and
onFinish explicitly there. Native loop hooks execute on the worker; persisted steps
keep outer stop conditions and aggregate usage correct across rollover.
Supported call settings are temperature, maxOutputTokens, topP, topK,
presencePenalty, frequencyPenalty, stopSequences, seed and headers. Zero values
are retained. prepareStep can override these for its step (including headers).
`durableGenerateText(ctx, { agent, prompt, temperature: 0, maxOutputTokens: 100 })`
supports call-local overrides; client/composable run options accept callSettings.
Native maxRetries is supported (default 2); modelRetryPolicy independently retries
model activities. AbortSignal and timeout are rejected on agent config: use explicit
reader/worker/tool cancellation instead.
See [operations](operations.md) for telemetry, trace propagation, exact worker
attempt observers, terminal failure and terminate/purge controls.

prepareStep's effective experimental_context is carried to approval predicates,
every tool policy, current/prior step DTOs, stopWhen, hooks and the next step,
including rollover. Context must be lossless JSON; class instances, functions,
cycles, undefined nested values and non-finite numbers fail before the model call.
An outer stop finalizes native text/structured output even when the SDK already
resolved the tools; invalid structured output still follows bounded correction.

## Tool policy and worker dependencies

Unmodified `ai.tool()` definitions run as durable worker activities. Wrap with
`durableTool({ inputSchema, execute, policy })` for typed
`DurableToolOptions<TDeps>`; `options.deps` comes from
`depsFactory(depsInput, activityCtx)`. Only serializable depsInput crosses DTS.
Construct live clients on the worker; `depsCleanup` or async/sync disposal closes
per-activity dependencies on success, error and timeout. Do not return a shared
pooled client from the factory unless its cleanup deliberately releases a lease.
Use `defineDurableAgent({ depsFactory, tools: bind => ({ name: bind(...) }), ... })`
to infer tool deps directly from the factory. Required factory input makes
depsInput mandatory on typed client/composable calls. Typed result.toolCalls
retains exact native tool names and input shapes; asTool retains child output.
Both attachment and settings extraction enforce the same dependency factory
compatibility; they cannot silently erase a source tool's dependency contract.
By default native strings produce text results and undefined/null produce JSON
null. Custom toModelOutput text/json/content/denial formats remain authoritative.

### Why is my tool `never` / incompatible?

Older diagnostics reduced a dependency mismatch to `never`. The mapped type now
names it `ToolRequiresDepsNotProvidedByDepsFactory<Required>` with the property
`tool_requires_deps_not_provided_by_depsFactory`. It means the declared tool needs
live dependencies absent from the inferred factory output, **not** that its Zod
schema failed. Fix the factory or use `tools: bind => ({...})` so both are inferred
together. Do not use `as any`, erase the tool set to a generic `ToolSet`, or delete
the dependency brand to make it compile. Source attachment/extraction and child
`asTool({depsInput})` enforce the same contract.

`ToolPolicy({ retryPolicy: new RetryPolicy(...), timeoutMs })` controls isolated
activity retries and cooperative cancellation. Unexpected infrastructure errors
propagate to DTS. Throw NonRetryableToolError for a model-visible business error.
LOCAL + ORCHESTRATOR_INLINE is pure synchronous replay code: no I/O, randomness,
wall clock or live dependency access. The DepsProxy throws on live access.
LOCAL + ACTIVITY_INLINE uses one worker attempt, never automatic retry.
`maxConcurrency` chunks ordered parallel tasks.

Each mutation receives
`sha256(instanceId + ":" + agentName + ":" + invocationId + ":" + step + ":" + toolCallId)`.
Owned runs use scope `root`; composable entries allocate replay-safe ctx.newGuid().
Global step counts do not reset at generation rollover.
Persist it atomically with the external side effect. Task retries, process death
and network ambiguity make at-least-once execution unavoidable.

## Decisions, events and upgrades

For application UI decisions, configure a shared `decisionStore` on worker and
client (for example `PostgresDecisionStore` from `/stores/postgres`). Retrieve
`handle.pendingDecision()` for **full typed input**, gate token and version/step;
`pendingApproval().argsPreview` remains a bounded diagnostic preview, not an
authoritative amount/action to approve.

```ts
// Inside an authenticated route, after tenant ownership and reviewer permission checks:
const pending = await client.reconnect(instanceId).pendingDecision();
if (!pending) throw new NoPendingApprovalError();
await client.approvePending(instanceId, {
  approvalToken: pending.approvalToken, // required, never reconstructed from a tool ID
  approved: true,
  reason: "Reviewed the full request",
  actorSubject: authenticatedSession.subject, // trusted server session, never request JSON
});
```

In a real decision POST, use the token displayed in the reviewer's submitted
form, **not** a freshly fetched token that could authorize a different gate.
The fetch above illustrates the initial authorized view. The starter POST
accepts the submitted token and never substitutes the current one.
It adds `actorSubject` from the authenticated server session; strict request
validation rejects browser-supplied actor fields. First-writer receipts preserve
the original actor through double-clicks and interrupted-delivery recovery.
The field is optional for legacy/CLI callers, not a substitute for authorization.
Tenant scoping does not by itself grant per-subject resource privacy.

| UI event | Behavior |
|---|---|
| Refresh while parked | Fetch authoritative full pending input + token; no model/tool re-execution from refresh |
| Double-click / network retry | Atomic first decision wins; `DecisionAlreadyRecordedError` includes the original receipt |
| Stale tab after upgrade | `ApprovalGateChangedError` (409 in starter); refresh and review the new input/token |
| Gate already resolved/timed out | `NoPendingApprovalError`; refresh completion/status, do not auto-authorize a later gate |
| Process crash after record, before event send | Repeat the same POST/token; recover delivery of the **original** decision |

The receipt/event send is at least once, not a transaction spanning Postgres and
DTS. An application outbox job is needed for unattended delivery recovery. Tokens
bind events to gates; the scheduler validates the gate when consuming them.
A concurrent gate change after the route's status read may make an event stale;
that event cannot authorize the replacement gate. It is not a synchronous
compare-and-swap of scheduler state. Add server-session auth, tenant ownership,
reviewer permission, CSRF and audit controls; tokens are not credentials.
`InMemoryDecisionStore` is for a shared-process harness only.

Native needsApproval can be a boolean or async predicate. Predicates execute on
the worker with native pre-assistant-turn messages and record their decision.
Execute-less tools become deferred calls. Authenticate/authorize decisions in
your HTTP/application boundary; DTS events themselves are not human identity.
`waitForApprovalOrCompletion` returns either PendingApproval or a final result.
`approve` and `approveToolCall` are **deprecated** legacy APIs: their optional
token/no-receipt behavior is retained only for compatibility. Use token-required
`approvePending` for application decision routes. Deferred integrations use
`resolveDeferredCall(id, result, { approvalToken })` / `resolveDeferredTool(...)`.
UI decisions must supply the published token:
it binds version, generation, step and invocation as well as call ID. Raw
overrideArgs are parsed once; SDK-transformed inputs are never parsed again.
Timeouts return an error tool result without
executing the protected operation.

`previousVersions` maps labels to complete historical worker configurations.
Old limits, concurrency, approval/model retry policy, MCP and stores remain
version-selected. Registration retains the union of activity/child names, even
when the newest definition is deferred. `migrations["v1->v2"]`
receives serializable state plus an upgrade payload at a parked gate. Change
`state.pendingTurn` if the pending tool's arguments must evolve. `upgrade("v2")`
rolls into a new generation; the migrated effect requires **fresh approval**.
Upgrade is not automatic authorization of a different amount or action.
Distinct same-name child agents with different version labels coalesce behind
one stable worker dispatcher. A different contract under the same name+version
fails before registration touches the worker; reusing that worker after a
preflight failure does not silently return a partially registered parent.
Register compatible old/latest agents before starting the worker in either
order. Their migration declarations are merged per worker, so a retained v1
engine can discover a transition declared by the latest registration while
still using v1's exact tools, model, limits and store. The new generation then
dispatches by its recorded v2 version. Reuse the same migration function object
for duplicate transition declarations; different functions under the same
`from->to` key throw PolicyConflictError before worker mutation. Migration
capabilities registered on one worker do not affect another worker.

## History, threads and sessions

Default history is inline. Separate calls explicitly pass previous
`result.messages`; no hidden process-only conversation cache exists. A
HistoryStore enables persistent `threadId` heads and reference-only orchestration
payloads. The client hydrates `result.messages`; worker activities alone hydrate
model inputs. Missing data and conflicting immutable writes fail explicitly.
Serialize turns for a thread: compare-and-swap detects concurrent head writes
but does not undo effects that already occurred in a losing run.

`runSession(firstPrompt)` creates a long-lived workflow; handle `send(prompt)`
queues durable turns and `finish()` closes the session. Limits bound steps per
turn, steps per generation and turns per generation. Continue-as-new retains
unread events and global step/cursor counters, counting terminal model steps too.
Calling runSession again for the same session always enqueues a unique turnId,
even while busy. Optional caller turnId supports bounded duplicate suppression.
Each returned handle carries its ID and waitForTurn observes completion; only
the latest 32 completed IDs remain in status. Use a separate application archive
for older per-turn results. Session dependency input is fixed at creation.

HistoryStore snapshots contain both messages and native encoded step DTOs:
implement `put(key, messages, steps)` and `getSteps(key)` for custom stores.
File snapshots/head changes publish atomically. Native provider signatures,
custom tool toModelOutput and multimodal content survive round trips.

Production cross-host state uses `PostgresHistoryStore` with explicit namespace
and tenant ID. It implements immutable snapshots, CAS heads and
`trim({before,protectedKeys})`; inventory/pin every live run reference before
trimming. Memory/file/SQLite are still local fixtures. SQLite loads only when
constructed, not when root/client modules are imported. See the
[operations retention runbook](operations.md) and shared contract tests.

## Composition and multi-agent workflows

Inside `async function*`, use `yield* agent.runInOrchestration(ctx, prompt)` or
`yield* durableGenerateText(ctx, { agent, prompt })` with registered agents.
The optional durableGenerateText historyStore must be the registered agent's
version-selected worker store; conflicting stores/models fail explicitly.
The orchestration result retains `history` as an inline array or reference;
it deliberately does not hydrate external storage inside replay.
Use `.asTool({ description, toModelOutput })` for a real child orchestration.
If a child factory requires DI, bind it with
`child.asTool({ depsInput: { tenantId: "tenant" } })` or
`child.asTool({ depsInput: (args, parent) => ({ tenantId: args.prompt }) })`.
Options are then required at compile time. Mappers run during replay and must
be synchronous/pure; parent has deterministic durable metadata, effective
experimental_context and serializable depsInput (not live deps). The resolved
child input is persisted in its own state and survives worker replacement.
`asTool({ version: "v1", ... })` can select a retained child contract explicitly.
Ordinary `ctx.callActivity` nodes compose into graph-like workflows (example 04).
Whole-owner rollover is not transparent to a custom graph: a composable agent
fails explicitly at stepsPerGeneration; its owner must design that boundary.

## Streaming and MCP

`streamPublisher` switches the worker model activity to streamText. Provide a
matching `streamSubscriber` for handle.toUIMessageStreamResponse; without one,
the response adapts the final text. InMemoryStreamBroker is a development-only
transport, kept alive after completion until explicitly cleared. Live cursor and
checkpoint cursor are independent. `handle.stream({ cursor })` yields bounded
committed checkpoints and explicit gap events, never a full token archive.

`RedisStreamBroker` from `/streaming/redis` supplies a cross-process ordered log
with deduplication, trim and explicit retention gaps. One stable assistant
`start`/`finish` spans model steps; **no finish is published while approval is
parked**. Worker tool outcomes emit native `tool-output-available` /
`tool-output-error`; gate updates emit `data-durable-approval-pending` and
`data-durable-approval-resolved`. Model chunks are saved with the encoded step,
then published by a separate `__project_model` activity **after** DTS commits
the model result. Its content-addressed projection ID scopes redelivery. A
publisher failure retries the same immutable projection, never regenerates a
different model answer. Failed, uncommitted model attempts publish nothing.
`data-durable-model-committed` identifies the projection and step. This is per-step
UI buffering, **not per-token latency** during an active model call.

`await handle.toUIMessageStreamResponse({cursor,signal,pollIntervalMs,readerTimeoutSeconds})`
defaults to 250 ms polling and a 60-second reader budget (configurable also in
`streamOptions`). A timeout or abort does not cancel the orchestration.
`x-durable-instance-id` identifies the run. The generic helper and starter route
preflight the broker asynchronously and report its actual high-water snapshot
as `x-durable-cursor`, with a separate `x-durable-replay-cursor` requested origin.
Custom subscribers must implement `readPage` for this response helper; missing
metadata fails explicitly rather than advertising a fabricated cursor.
Transient `data-durable-cursor` chunks
expose later high-water marks after headers are sent. Pass `?cursor=` through the
route on refresh.

Reconnection reads from the **last consumed cursor**, without replaying prior
parts. Native `useChat` keeps the current assistant; direct `readUIMessageStream`
callers must pass that assistant as `message` when resuming. A fresh browser with
no cached message must rebuild from cursor zero. An HTTP 410 /
`StreamRetentionGapError` means retained
chunks cannot reconstruct the message; fetch authoritative status/completion.
See the [useChat integration guide](#reliable-streaming-and-nextjs-usechat).

`mcp: { serverName: new MCPClientPool(clientFactory) }` records list_tools
schemas before model calls and schedules namespaced serverName__tool calls as
activities. Pools retain worker connections, cache tools, idle-disconnect and
must be closed explicitly after worker stop. Initial discovery is single-flight;
failed discovery can retry. Exact tool routing rejects duplicate/colliding names
instead of using prefix matching. `mcpToolPolicies["serverName__tool"]` controls
retry and timeout/AbortSignal; MCP native toModelOutput preserves image/content
blocks. LOCAL policies cannot request durable retries/timeouts.
