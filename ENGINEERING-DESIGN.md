# Engineering design: durable Vercel AI SDK agents

Status: implementation contract, first written 2026-10-19, revised 2026-11-08.
Package: `ai-sdk-azure-durable-task`.
Baseline: Node >=22.15, AI SDK 6 and 7 (peer `ai` `>=6.0.303 <8.0.0`), Durable
Task JS **0.4.0** (pinned). CI runs the locked SDK 6 version and an SDK 7 leg.
AI SDK 4/5 compatibility is not implied: their provider/message contracts differ.

## Provenance and changes from the research

This design builds on an earlier internal research spike into durable AI SDK
agents on Durable Task. Source and runtime
tests, not the research's proposed snippets, are authoritative for shipped APIs.
In AI SDK 6, **`stopWhen: stepCountIs(1)` replaces `maxSteps: 1`**. Every tool's
`execute` and `needsApproval` are removed before a model call: this library, not
the SDK's internal loop, owns approvals and execution.

## Dual native surfaces

Surface A: `new DurableTaskAgent(config)`, `defineDurableTaskAgent(config)` or
`attachDurability(config)` / `attachDurability(nativeAgent, retainedConfig)`,
`.register(worker)`, `.client(dtsClient)`, `.run()`, `.start()`, `.reconnect()`,
`.runSession()`. `DurableAgent` and `defineDurableAgent` are deprecated aliases.
Native tools, model middleware and output schemas stay on the
worker. ToolLoopAgent attachment takes its public tools and public settings, or
explicit retained execution settings on AI SDK releases without the settings
getter; opaque agent internals are never inspected or approximated.

Surface B: `async function*` orchestrators use
`yield* agent.runInOrchestration(ctx, prompt, options)` or
`yield* durableGenerateText(ctx, { agent, prompt, ...options })`.
Only SDK Task objects are yielded. All I/O occurs in named worker activities.
This satisfies the SDK executor's `Symbol.asyncIterator` invariant. No Promise
trampoline, workflow compiler, sandbox or exception-based suspension.

## Turn stepper and tools

`agent__<name>__model_step` performs one `generateText`/`streamText` turn and
preserves complete response messages including provider metadata. The generator
owns step count, approvals, messages or immutable history pointers and cursor.
Only unresolved client calls are scheduled: provider results and native invalid/
unknown-call errors already present in response messages are never duplicated.
SDK-validated input (including transforms) is not parsed a second time. Raw human
overrides are validated once in a separate activity. Native output converters,
strings as text, undefined/null as JSON null, and provider-specific signatures
are preserved. Every terminal stop finalizes output, including a step whose
tool work was already resolved by the SDK. Structured validation follows the
same bounded correction policy; final hooks run only after valid finalization.
Schema validation errors become recorded correction turns with a finite budget.
Parallel tools are scheduled in deterministic order, `yield whenAll(tasks)`;
`maxConcurrency` chunks bound fan-out without changing result ordering.

Unmodified `ai.tool()` is DURABLE by default. `durableTool`, `ToolPolicy` and
`ToolExecution` select DURABLE or LOCAL. `LocalToolMode.ORCHESTRATOR_INLINE`
is synchronous, pure, zero-RPC, and receives a throwing `DepsProxy`.
`ACTIVITY_INLINE` executes once in the worker. RetryPolicy is native DTS retry;
timeoutMs supplies cooperative AbortSignal cancellation, not exactly-once I/O.
Every call receives
`sha256("${instanceId}:${agentName}:${invocationId}:${step}:${toolCallId}")`.
Owned runs use invocation scope `root`; composition allocates one deterministic
`ctx.newGuid()` per entry. Step numbers remain monotonic across generations.
Downstream systems must honor this key for retry-safe side effects.
`depsFactory(depsInput, activityCtx)` constructs live clients only on the worker.
Timeout covers factory creation, history hydration and execution, with immediate
rejection ownership and timer cleanup. `depsCleanup`, `Symbol.asyncDispose` or
`Symbol.dispose` cleans created dependencies once, including late factory results.
Worker-scoped MCP pooling separates persisted `list_tools` discovery from
`call_tool` execution; a pool must be closed with worker shutdown. Discovery is
single-flight; exact namespace routing rejects collisions before any effects.
MCP activities honor tool policies and native multimodal output conversion.

`instructions` aliases `system`; toolChoice, activeTools, providerOptions and
experimental_context reach the worker model call. Worker-bound prepareStep sees
persisted prior native steps. Outer stopWhen, onStepFinish and onFinish use
rehydrated step DTOs (including completed tool results and aggregate usage), not
the SDK's one-step inner loop. Hooks are at-least-once activity callbacks.
The effective prepareStep experimental_context is validated as lossless JSON,
stored in native step DTOs and RunState, and carried to approvals, every tool
mode, hooks/conditions and the next prepareStep even across generation rollover.
Functions, cycles, non-finite numbers, BigInt and class instances fail explicitly.

DurableCallSettings forwards temperature, maxOutputTokens, topP, topK,
presencePenalty, frequencyPenalty, stopSequences, seed and headers to both model
APIs. Native per-step overrides apply only to that step; the durable prepareStep
also supports per-step headers. The functional surface accepts these settings
directly; run options may use callSettings. Native maxRetries, abortSignal and
timeout are rejected in retained config rather than silently ignored: use the
DTS model retry policy and worker/tool cancellation contracts.

## Approvals and status

Boolean or async/predicate `needsApproval` runs on the worker with native pre-turn
messages; its result is persisted for deterministic replay. Execute-less deferred
tools also publish pending calls, then race
`vercel_ai.approval.<toolCallId>.<approvalToken>` against a durable timer using
`whenAny`. Cancel losing timers; explicitly remove losing event waiters using a
version-checked adapter for SDK `_pendingEvents` objects or Maps. Fail loudly if that
private contract changes. Late decisions cannot execute timed-out tools.
The token binds agent/invocation, version, generation, step and call identity.
Stale carryover decisions cannot authorize a replacement gate. Handles expose
`pendingApproval`, `approve` / `approveToolCall`, `resolveDeferredCall` /
`resolveDeferredTool`,
`waitForApprovalOrCompletion` and cursor-based `stream`.

All status writes pass a **7,500 UTF-8 byte** guard: (1) surrogate-safe field
clamps, (2) oldest-event eviction, (3) smaller previews, (4) bounded emergency
floor retaining state, cursor, generation and minimal pending-call identity.
Status is a lossy checkpoint window, not a permanent token archive; cursors
report gaps. Live UI chunks use an injected stream publisher outside replay.

## Two-tier state and scaling

Without HistoryStore, messages are inline JSON and history traffic is quadratic
over K turns. With InMemoryHistoryStore, FileHistoryStore or SqliteHistoryStore
(Node built-in `node:sqlite` DatabaseSync), only immutable
`{"__history_ref__": "...", "version": "v1"}`
pointers cross the DTS wire. Store writes use deterministic keys and reject
different content at an existing key. Thread heads use compare-and-swap to
reject concurrent conversation writers; reference reads fail on missing data.
Full transcripts hydrate only on the worker or client, never in the generator.
Store access is itself activity work, not orchestrator filesystem I/O.
`put(key, messages, steps)` and `getSteps(key)` preserve native step DTOs with
the transcript in immutable snapshots. File snapshots publish by hard link and
heads by locked atomic rename; torn writes never become visible target files.

Limits `stepsPerGeneration` and `maxTurnsPerGeneration` bound replay via
`ctx.continueAsNew(state, true)`, retaining global step/cursor and unread events.
Standalone and session orchestrators resume saved state. Every model turn counts,
including terminal text-only session turns. Session submissions always enqueue a
unique turnId; status retains the last 32 completed IDs and waitForTurn correlates
the submitting handle. Custom owners must manage whole-owner rollover themselves;
composable agents fail explicitly on reaching stepsPerGeneration.

## Start, versioning, subagents and guarantees

Start chooses stable instance IDs from idempotency keys. Existing runs reconnect
only with `reuseExisting: true`; otherwise RunAlreadyExistsError. Backend atomic
duplicate rejection, not a process-only lock, is required for concurrent starts.
`previousVersions` retains complete old configs, limits, stores, model retries,
concurrency, approval policy and MCP registrations for deterministic drain.
Worker registration is the union of executable/child handlers across versions.
The entire retained child graph is preflighted before worker mutation. A
canonical name/version dispatcher coalesces distinct child versions under stable
orchestration/activity names; different contracts for one name+version conflict.
Registration is marked complete only after all handlers are installed. Child
descriptors select their target version (optionally asTool({ version })) and
initialize the child's own state, not the parent's version configuration.
Compatible registrations also merge migration capabilities per worker. Retained
engines resolve transitions and target availability from that canonical registry,
without changing their version-selected execution config. After continue-as-new,
the recorded target version selects its own handler. Registration order does not
choose a migration winner: different function references for the same transition
throw PolicyConflictError during preflight; reusing the same function is allowed.
`migrations`
transform serializable state only at an external upgrade gate; `upgrade("v2")`
continues as new and never rewrites recorded activity results. Child tools use
real `callSubOrchestrator`, native bounded generation-scoped instance IDs and
optional result summaries.
Required child dependency input makes asTool options mandatory:
`child.asTool({ depsInput: { tenantId } })` or a synchronous deterministic mapper
`depsInput: (args, parentContext) => input`. Resolved JSON input is recorded on
the child state and retained through replacement/replay. Attachment and settings
extraction enforce the same dependency-branded compatibility as the constructor.

Activities are at-least-once; completed tasks replay without rerunning. Inline
tools rerun during replay and must be pure. SQLite/file stores are local-machine
fixtures, not distributed production stores. Real-model and hosted-Azure tests
require separate credentials and are not replaced by scripted-provider tests.

## Acceptance

Strict tsc/noImplicitAny with inferred tools, deps and output; no public loose
any. Vitest drives actual OrchestrationExecutor/ActivityExecutor with real
protobuf history. Eight standalone examples run offline and at
127.0.0.1:18080, task hub vercel-ai. Example 08 records process termination,
stable instance identity, buffered approval, replacement PID and once-only
committed effects. Benchmarks measure actual protobuf bytes at 3/6/10/50/100
turns, tool steps and queued sessions across the full inline/SQLite x rollover
off/on matrix, asserting complete transcript equality and external SQLite bytes.
`npm run test:emulator` explicitly runs live gRPC acceptance and fails if the
requested emulator is unavailable. ADRs 0001-0007 record decisions.

## Source module map

| Module | Responsibility |
|---|---|
| `src/agent.ts` | Dual surfaces, registration, version selection, worker activities, deterministic engine |
| `src/client.ts` | Starts, reconnect, correlated sessions, approval aliases, result hydration and UI response |
| `src/client-entry.ts` | `/client` subpath: client, decision/trace/HTTP helpers and types without the agent, MCP or testing graph |
| `src/worker-entry.ts` | `/worker` subpath: agent constructors, tool policies, `Limits`, config validation and `createWorker` |
| `src/worker.ts` | `createWorker`: Azure-managed builders, work-item filters, `/health` and `/ready` probes, drain on signal |
| `src/durable-chat-transport.ts` | Browser-safe `/transport`: `useChat` transport with cursor storage, approval/deferred submission and reconnect |
| `src/types.ts` | Strict native configuration, conditional depsInput, typed calls, state and wire contracts |
| `src/validation.ts` | Constructor-time rejection of unsupported native settings (prepareCall, abortSignal, timeout, repair hooks) with remedies |
| `src/tools.ts` | Dependency-branded tools, policy conflicts, replay guards and native result conversion |
| `src/steps.ts` | JSON-safe native step DTOs, explicit getter serialization, rehydration and usage aggregation |
| `src/history-types.ts` | `HistoryStore` interface, history and tool-output reference shapes, sha256 helper |
| `src/history.ts` | Immutable message/step snapshots and CAS heads in memory/file/SQLite stores |
| `src/stores/sqlite.ts` | `/stores/sqlite` subpath re-exporting `SqliteHistoryStore`; loads `node:sqlite` only on construction |
| `src/stores/postgres.ts` | `/stores/postgres`: tenant-scoped Postgres history snapshots, CAS heads, pinned trim and atomic decision receipts |
| `src/decisions.ts` | Approval decision and receipt types, typed gate/stale/duplicate errors, in-memory decision store |
| `src/approvals.ts` | Token-correlated event/upgrade/timer race and Map/object waiter cleanup |
| `src/status.ts` | Four-stage 7,500-byte status bound and bounded completion correlation |
| `src/mcp.ts` | Model collision registry, single-flight MCP pool, schemas and multimodal execution |
| `src/streaming.ts` | Stream publisher/subscriber contracts, chunk coalescing, in-memory broker and retention-gap error |
| `src/streaming/redis.ts` | `/streaming/redis`: ordered Redis Streams broker with dedup, retention gaps and trim |
| `src/http.ts` | Route helpers: same-origin JSON POST assertion, bounded body read, immutable run receipts |
| `src/telemetry.ts` | W3C trace context validation, header extraction and OpenTelemetry context propagation |
| `src/testing/index.ts` | Real SDK executors, protobuf history, deterministic controls and scripted provider |
| `src/index.ts` | Public package exports |
