# ADR 0006: MAF entity sessions, orchestration turn steppers, and a hybrid model

**Status:** Accepted (`2026-10-20`)

**Recorded at:** `2026-10-20T23:32:16.840+03:00`

**Owner:** maintainers

**Scope:** `ai-sdk-azure-durable-task`; documentation and architectural direction, not a runtime migration.

## Context

Vercel AI SDK's `ToolLoopAgent` / `generateText` and Microsoft Agent Framework's
`ChatClientAgent` / `FunctionInvokingChatClient` are structurally twin agent loops:
send conversation and tool schemas to a model, receive text or tool calls, invoke
tools, append their results, and repeat until a stop condition. Their SDK APIs,
middleware, and message formats differ; the control-flow shape does not.

The durability boundary is a separate choice from the agent loop:

- **MAF durable agent:** `Microsoft.Agents.AI.DurableTask` puts a session in
  `AgentEntity`, and executes an ordinary agent turn inside one entity operation.
- **This adapter:** a `TOrchestrator` drives a **Step-Level Orchestration Turn
  Stepper**, as accepted in [ADR 0002](0002-generator-turn-stepper.md).
  One model step runs in an activity with execute-less tool schemas and
  `stepCountIs(1)`; durable tools run in their own activities or child orchestrations.
  The orchestrator, not a process-local AI SDK loop, owns the next step.

See [model-step implementation](../../src/agent.ts#L175-L198) and
[stepper implementation](../../src/agent.ts#L641-L823). Explicit local tool
execution policies are opt-outs from the durable-tool boundary, not evidence of
per-tool durability.

**Correction to the initial hypothesis:** the installed
`@microsoft/durabletask-js@0.4.0` does have public entity APIs and executable entity
runtime support. The empirical findings below supersede the proposed claim that
entities exist only in protobuf definitions. We retain the stepper because of its
execution semantics, not because of a nonexistent SDK API gap.

## Empirical Verification of `@microsoft/durabletask-js@0.4.0` Entity Support

### Installed artifact and exact evidence

Inspection root: the installed `node_modules/@microsoft/durabletask-js` package
(v0.4.0).
Paths below are relative to that root; line numbers refer to the inspected files.
`package.json:2-6` identifies version `0.4.0`, runtime entry `dist/index.js`, and
types entry `dist/index.d.ts`.

| Question | Finding | Exact installed file evidence |
|---|---|---|
| Public entity identity and base class? | **Yes.** `EntityInstanceId`, `TaskEntity`, and `TaskEntityShim` are public exports, not merely generated messages. | `dist\index.d.ts:27-37`; runtime exports in `dist\index.js:70-85`; `TaskEntity<TState>` in `dist\entities\task-entity.d.ts:46-71`. |
| Client signal/read APIs? | **Yes.** `TaskHubGrpcClient.signalEntity(...)` and `getEntity<T>(...)` have public declarations and actual gRPC implementations. | `dist\client\client.d.ts:301-322`; `dist\client\client.js:740-797`. |
| Worker registration and execution? | **Yes.** `TaskHubGrpcWorker.addEntity`, `addNamedEntity`, and `processEntityBatchRequest` are public. The worker resolves the entity factory and executes a `TaskEntityShim`. | `dist\worker\task-hub-grpc-worker.d.ts:113-164`; runtime registration at `dist\worker\task-hub-grpc-worker.js:217-237`, batch entry at `:289-298`, and factory/shim execution at `:768-822`. |
| Where does request/response `callEntity` live? | **On `ctx.entities`**, not directly on the external client or worker. Its return value is a durable `Task<TResult>`. Absence of `TaskHubGrpcClient.callEntity` is not absence of entity calls. | `dist\task\context\orchestration-context.d.ts:48-56`; `dist\entities\orchestration-entity-feature.d.ts:53-71`; runtime feature getter in `dist\worker\runtime-orchestration-context.js:101-103` and `callEntity` / `signalEntity` implementations at `:663-746`. |
| Are protobuf entities present? | **Yes, alongside the high-level runtime.** They are the wire contracts, not the only implementation. | `dist\proto\orchestrator_service_pb.d.ts:1569` (`SendEntityMessageAction`), `:3100` (`EntityBatchRequest`), and `:3136` (`EntityBatchResult`). |
| Is entity state actually executed and serialized? | **Yes.** The shim hydrates state, executes each operation, serializes results/state, and commits or rolls back operation state/actions. | `dist\worker\entity-executor.js:270-345`. |
| Can an entity signal itself and start a turn orchestration? | **The SDK exposes both operations.** Backend behavior still needs integration qualification. | `dist\entities\task-entity-context.d.ts:26-57` (`signalEntity`, with scheduled-delivery options, and `scheduleNewOrchestration`). |

Fingerprints (SHA-256) of the installed artifact:

| File | SHA-256 |
|---|---|
| `package.json` | `6B85CCF80F3F8DF5ED5B7167FAAF7DBF986C714FF191EBB60B6F27B9E8B0C31E` |
| `dist\index.d.ts` | `E9915A9D023A2B402FD24B5FB9D539AC7C00ADE860396AC111833F692524060C` |
| `dist\worker\task-hub-grpc-worker.js` | `95795B8D566E3E3E90DFC9446341DDEABDF0C15423A57142484B80A7F534598A` |

### Executable verification

A backend-free probe imported the package's public exports, checked client/worker
methods, registered a subclass of `TaskEntity`, and passed two serialized entity
batches through the public `TaskHubGrpcWorker.processEntityBatchRequest` entry
point. The second batch hydrated the first batch's serialized state.

**Result: passed.** Entity state advanced `0 -> 2 -> 5`; the second operation
returned `5`; both batches reported success. Direct external-client `callEntity`
was `undefined`, as expected. No worker listener or gRPC channel was started.

Reproduce from the repository root in PowerShell:

```powershell
@'
const assert = require("node:assert/strict");
const sdk = require("@microsoft/durabletask-js");
const pb = require("@microsoft/durabletask-js/dist/proto/orchestrator_service_pb");
const { StringValue } = require("google-protobuf/google/protobuf/wrappers_pb");
assert.equal(require("@microsoft/durabletask-js/package.json").version, "0.4.0");
for (const name of ["TaskEntity", "EntityInstanceId", "TaskEntityShim"])
  assert.equal(typeof sdk[name], "function");
for (const name of ["signalEntity", "getEntity"])
  assert.equal(typeof sdk.TaskHubGrpcClient.prototype[name], "function");
for (const name of ["addEntity", "addNamedEntity", "processEntityBatchRequest"])
  assert.equal(typeof sdk.TaskHubGrpcWorker.prototype[name], "function");
assert.equal(typeof sdk.TaskHubGrpcClient.prototype.callEntity, "undefined");
class Counter extends sdk.TaskEntity {
  initializeState() { return 0; }
  add(value) { this.state += value; return this.state; }
}
(async () => {
  const worker = new sdk.TaskHubGrpcWorker({ logger: new sdk.NoOpLogger() });
  worker.addNamedEntity("adr0006counter", () => new Counter());
  const id = new sdk.EntityInstanceId("adr0006counter", "verification");
  async function batch(value, previousState) {
    const request = new pb.EntityBatchRequest();
    request.setInstanceid(id.toString());
    if (previousState) request.setEntitystate(previousState);
    const operation = new pb.OperationRequest();
    operation.setOperation("add");
    operation.setRequestid(`probe-${value}`);
    operation.setInput(new StringValue().setValue(JSON.stringify(value)));
    request.setOperationsList([operation]);
    const result = pb.EntityBatchResult.deserializeBinary(
      await worker.processEntityBatchRequest(request.serializeBinary()));
    assert.equal(result.hasFailuredetails(), false);
    assert.equal(result.getResultsList().length, 1);
    assert.equal(result.getResultsList()[0].hasSuccess(), true);
    return result;
  }
  const first = await batch(2);
  assert.equal(JSON.parse(first.getEntitystate().getValue()), 2);
  const second = await batch(3, first.getEntitystate());
  assert.equal(JSON.parse(second.getEntitystate().getValue()), 5);
  assert.equal(
    JSON.parse(second.getResultsList()[0].getSuccess().getResult().getValue()), 5);
  console.log("PASS: public entity runtime, serialized batch states [2, 5]");
})().catch(error => { console.error(error); process.exitCode = 1; });
'@ | node -
```

**Evidence boundary:** this proves the installed SDK surface and local entity
execution, not successful entity RPCs against a live DTS task hub, scheduled TTL
delivery, distributed crash recovery, or production qualification of a hybrid.
It does not establish the contents of every registry artifact bearing this version.

## How MAF's two durability layers work

The comparison uses the local `agent-framework-durable-extension` checkout at
commit `63e87a43396e001e1cfa49f0df657de2f6e80b95`; the cited source files match
that commit. Secondary write-ups were used only as a navigation aid; the
implementation is authoritative.

### Agent layer: whole-turn entity cut

1. **Session identity and storage.** `AgentSessionId` maps an agent name to
   `dafx-{agentName}` plus a session key / `EntityInstanceId`
   ([MAF session identity, lines 15-44][maf-session]).
   `AgentEntity : TaskEntity<DurableAgentState>` holds `ConversationHistory`.
   `Run` appends the request, invokes the wrapped agent, then appends the
   response tagged with the request's `CorrelationId`
   ([AgentEntity, lines 13-107][maf-entity]).
2. **External turn invocation.** `DefaultDurableAgentClient.RunAgentAsync` calls
   `SignalEntityAsync(..., nameof(AgentEntity.Run), request)` and returns a handle
   ([lines 14-29][maf-client]). `AgentRunHandle` polls
   `GetEntityAsync<DurableAgentState>` for the matching response `CorrelationId`,
   with exponential backoff starting at **50 ms** and capped at **3 seconds**
   ([lines 47-80][maf-handle]). Its comment says one second; the implementation's
   three-second cap wins. An orchestrator caller instead uses
   `DurableAIAgent` -> `ctx.Entities.CallEntityAsync<AgentResponse>`
   ([lines 129-143][maf-agent]), not wall-clock client polling.
3. **The real checkpoint boundary.** `AgentEntity.Run` awaits the wrapped
   `AIAgent.RunStreamingAsync` and response aggregation **inside one entity
   operation**. `EntityAgentWrapper` delegates into the registered agent's
   chat-client pipeline ([lines 40-54, 74-127][maf-wrapper]). For the usual
   `ChatClientAgent` / `FunctionInvokingChatClient` configuration, this includes
   the entire model/tool loop. Those tool invocations are **not separate Durable
   Task activities** merely because the outer session is durable.
4. **Consequences.** An inline slow tool or an inline HITL wait occupies the
   session's serialized entity operation. A worker crash before the operation
   commits can cause the **entire uncommitted turn to execute again**: earlier
   model calls and external effects inside that turn have no per-tool Durable
   Task checkpoint. This is operation re-execution, not deterministic replay of
   recorded model results. Committed turns survive; external side effects still
   require idempotency. A tool can request a new orchestration through
   `DurableAgentContext.ScheduleNewOrchestration`, but scheduling is deferred to
   the entity operation's state/actions commit; it does not checkpoint the
   remainder of an inline turn ([lines 80-98][maf-context]).
5. **TTL.** The default is **14 days**, configurable or disabled with `null`
   ([options, lines 24-30][maf-options]). After successful turn execution,
   `Run` updates `ExpirationTimeUtc` and schedules the first deletion check.
   `ScheduleDeletionCheck` sends a delayed self-signal to
   `CheckAndDeleteIfExpired`; subsequent turns extend expiration, and the
   existing check either deletes state or reschedules itself
   ([AgentEntity, lines 121-221][maf-entity]). This is idle-expiration checking,
   not a guarantee of deletion at the exact expiration instant.

### Workflow layer: durable supersteps are a different cut

MAF is **not entity-only**. `DurableWorkflowRunner` is an orchestration that
dispatches ready executors concurrently and routes their results in supersteps
([runner, lines 175-249][maf-runner]). `DurableExecutorDispatcher` selects:

| Executor | Durable boundary |
|---|---|
| Agentic executor | `context.GetAgent(...)` -> `DurableAIAgent.RunAsync` -> `ctx.Entities.CallEntityAsync`; the inner agent turn remains one entity operation. |
| Activity executor | `CallActivityAsync`, independently checkpointed. |
| Request port | `WaitForExternalEvent<string>`; an orchestrator wait, not an entity blocked on a human. No built-in timeout in this path; a timer race must be added for a deadline. |
| Sub-workflow | `CallSubOrchestratorAsync`, with independent orchestration history. |

See [dispatcher, lines 40-88, 103-124, 160-175, 193-206][maf-dispatcher] and
[DurableAIAgent, lines 129-143][maf-agent]. The source method for request ports
is named `WaitForExternalEvent<T>`, not `WaitForExternalEventAsync<T>`.
MAF already demonstrates that entity-backed conversational memory and
orchestration-level workflow durability are complementary.

## Architectural Comparison Table

| Dimension | MAF `AgentEntity` — Whole-Turn Entity Cut | `ai-sdk-azure-durable-task` `TOrchestrator` — Step-Level Activity Cut | Hybrid Entity-Session + Stepper-Turn Model — proposed |
|---|---|---|---|
| Crash recovery granularity | Committed entity state survives; an interrupted, uncommitted agent turn can rerun as a whole. | Recorded model/tool activity completions are replayed; uncommitted activities can rerun. No exactly-once external-effect guarantee. | Same step-level recovery for delegated turns; whole-operation recovery for deliberately inline single-shot turns. |
| Tool retry isolation | Inner chat-client retries are process-local; no independent Durable Task retry/checkpoint for each ordinary agent tool. | Durable tools have isolated retry policies, effect keys, and recorded results; explicit local execution modes opt out. | Tools requiring isolation use the stepper; inline mode must not silently accept side-effecting tools. |
| Long-running HITL approvals | Waiting inside `Run` blocks that entity. MAF workflow request ports avoid this by waiting in an orchestration. | `whenAny` races an approval/deferred event, upgrade event, and durable timer; no worker compute is held while parked. | Child turn orchestration owns approval waits; session entity commits admission and returns immediately, remaining available for control operations. |
| Multi-turn thread storage & TTL | Entity owns `ConversationHistory`; default 14-day sliding TTL uses delayed self-signals. | `runSession`, `continueAsNew(state, true)`, optional immutable `HistoryStore` snapshots and CAS thread heads; automatic TTL cleanup is not currently provided. | Entity owns thread head, request queue, receipts, and TTL; optional external history stores hold large immutable content. |
| Single-turn latency / RPC overhead | Fewer durability boundaries inside the turn; external signal/poll adds RPCs and up to the polling interval in observation delay. Not a measured latency claim. | Model/tool/commit activities incur more scheduler transitions; parallel tool batches can offset wall-clock cost. | Bounded pure chat can run inline; delegated turns pay admission, orchestration, and completion handoff overhead. Benchmark before choosing thresholds. |
| Concurrency / head-of-line blocking | Operations serialize per session entity; a long tool holds that session, not every entity in the hub. | A session intentionally serializes its turns, but durable waits release workers; independent sessions and bounded `whenAll` tool batches run concurrently. | One active conversational writer per session; short entity operations service admission/control while a child waits. Later turns still queue to preserve conversation order. |
| Sub-agent composition | An agent can delegate in-process or schedule workflow work; ordinary inner tool delegation is not automatically a separately checkpointed child. MAF workflows explicitly compose entity agents and sub-orchestrations. | Sub-agent tools create real child orchestrations with their own histories, retries, and summarization boundary. | Child steppers compose sub-agents; entity state tracks correlation and authoritative completion rather than awaiting a child under the entity lock. |
| SDK availability: .NET / Python / JS `0.4.0` | MAF extension implements entity agents in .NET and Python; it is not a JS extension package. | This adapter is TypeScript on JS `0.4.0` orchestration/activity APIs. **JS `0.4.0` also exposes high-level entities**, as verified above. | Native primitives exist in the inspected .NET, Python, and JS surfaces; this adapter's entity-session integration is **not implemented or backend-qualified**. Future work is integration/qualification, not waiting for public JS `TaskEntity` APIs. |

Python availability is supported by MAF's [worker entity registration][maf-py-worker]
(`_worker.py:145-146`) and [signal/read/call paths][maf-py-executors]
(`_executors.py:300,419,512-520`). This does not assert exact .NET/Python feature parity.

## Decision

### 1. Keep the Step-Level Orchestration Turn Stepper as the primary engine

Retain [ADR 0002](0002-generator-turn-stepper.md) and the current public adapter
contract. Vercel AI SDK applications need isolated durable tool retries, bounded
parallel `whenAll` batches, durable sub-agents, and zero-compute HITL `whenAny`
gates. Moving an unrestricted `generateText` / `ToolLoopAgent` execution into one
entity operation would weaken those guarantees.

**Do not use “JS `0.4.0` lacks a high-level `TaskEntity` worker/client runtime” as
a justification: that assertion is false for the installed package.** Entity
availability does not determine the correct checkpoint granularity.

### 2. Adopt MAF's strongest session patterns in today's architecture

Use the mechanisms already present rather than replacing the execution engine:

- `runSession` assigns each submission a unique `turnId`, queues it through the
  session orchestration, and returns a correlation-bound handle. `send` and
  `waitForTurn` address the submitted turn, not just “the latest response”
  ([client](../../src/client.ts#L153-L167),
  [session admission](../../src/client.ts#L310-L341)).
- Keep session state and unread events across
  `continueAsNew(state, true)`; do not reset global step identity at rollover
  ([engine](../../src/agent.ts#L671-L685)).
- Keep optional `HistoryStore` immutable snapshots and compare-and-swap
  `threadId` heads. Snapshot contents include native step DTOs, not only text
  messages ([store contract](../../src/history-types.ts#L7-L14),
  [ADR 0005](0005-state-streaming-subagents-versioning.md)).
- Preserve correlation-bound completion receipts. Current custom status keeps a
  **bounded 32-turn** completion window; it is not an unlimited deduplication or
  receipt database. A timeout outside that window is not proof a turn never ran.
- Adopt optional idle TTL cleanup as a **future, opt-in policy**, not an existing
  capability claim. A durable timer/control orchestration or store sweeper can
  mark idle sessions for expiry. Deletion must distinguish orchestration history,
  receipts, thread heads, and referenced snapshots, and must not purge active
  turns or shared/reachable history.

### 3. Define Phase 2: Entity-Backed Session + Orchestration Turn

Introduce a future `AgentSessionEntity` with a `dafx-`-style, namespaced identity:

```text
client -- Submit(turnId, prompt, expectedHead) --> AgentSessionEntity
       <-- accepted / existing receipt ---------|
                                                | commit admission + start action
                                                v
                                      turn-stepper orchestration
                                      model -> tools -> approval -> ...
                                                |
                          Complete(turnId, epoch, newHistoryRef, outcome)
                                                |
                                                v
client <-- correlated receipt / thread head -- AgentSessionEntity
                                                |
                                       delayed TTL self-signal
```

- **State owner:** the entity owns the authoritative conversation head,
  expiration, FIFO request/correlation queue, active turn identity/epoch, and
  retained receipts. Large conversation/step snapshots may remain in
  `HistoryStore`; do not create competing entity and child writers for the head.
- **Admission and execution:** enqueue a request, durably record its identity,
  schedule the turn orchestration through the entity's scheduling action, and
  **return from the entity operation**. A scheduled turn is a logical child of
  the session; an entity starting an orchestration is not itself
  `CallSubOrchestrator` parentage. The turn may use true sub-orchestrations below it.
- **Completion protocol:** the turn signals a short entity completion operation.
  That operation validates `turnId`, epoch, expected history version, and active
  child identity; publishes the new head/receipt once; and admits the next turn.
  Duplicate submissions/completions return existing outcomes; stale completions
  cannot overwrite newer state. Bound queue and receipt retention explicitly.
  Admission/child-start and completion/head-publication require backend
  crash/retry tests, not assumptions about cross-store atomicity.
- **No entity-held wait:** do not await child completion or human approval
  inside the entity operation. The child parks with durable events/timers;
  request/cancel/status operations can still reach the entity. Conversational
  turns remain ordered even though entity control operations stay responsive.
- **Low-latency inline path:** allow only an explicitly selected, bounded,
  pure single-shot chat turn with tool execution disabled and no approval wait.
  It uses MAF's whole-turn cut deliberately. Any turn needing tools, fine-grained
  retries, sub-agent durability, or HITL uses the stepper. Accept whole-turn
  re-execution and at-least-once model billing for the inline path.
- **TTL:** use a delayed self-signal, extend expiration on activity, and recheck
  current state when the timer fires. Do not delete sessions with active/queued
  work. Use epochs/tombstones or equivalent fencing to reject late completions;
  collect external history only under an explicit reference/retention policy.
- **Availability gate:** the proposed gate “when JS lands public `TaskEntity`
  support” is already satisfied by the inspected `0.4.0` package. Phase 2 remains
  deferred until native entity integration, live-backend support, and failure
  semantics are qualified. A `VirtualEntityOrchestrator` can instead emulate a
  serialized session owner using events, timers, and `continueAsNew`; it is a
  **design alternative, not an exported class or implemented feature in this
  adapter**. Its event, batching, locking, and atomicity semantics must not be
  advertised as equivalent to native entities without tests.

## Consequences and validation boundary

The default path retains its existing step-level recovery, parallel tool
scheduling, and parked approval behavior. MAF supplies valuable session identity,
correlation, and TTL patterns without requiring a whole-turn execution cut.
The hybrid separates state ownership from execution ownership but adds handoff,
deduplication, retention, and recovery complexity.

This ADR changes **no `src/` files**, dependency pins, runtime defaults, or release
tags. Acceptance of the design is not implementation or production readiness.
Phase 2 requires tests for duplicate delivery, concurrent submissions, crashes
before/after admission and completion commits, child failure, TTL races, stale
callbacks, external-store conflicts, and HITL worker restarts, plus latency/RPC
benchmarks for inline versus delegated turns.

The local entity probe above is the empirical SDK check. Repository regression
validation completed with `npm test` (including its build pretest): **passed,
165 tests passed and 28 skipped; 15 test files passed and 3 skipped**.
Environment-dependent emulator, hosted, Postgres, Redis, and related integration
checks were skipped; those backends were not qualified by this run. A separate
local-link check **passed for all 15 local targets** in the ADR index and decision
documents, including source line anchors and reference-style links. The probe
embedded in this document was also executed successfully. Neither check
substitutes for a live-backend entity integration or crash-recovery test.

## Source references

MAF links pin the verified checkout commit. Installed JS file paths/line numbers
above are local artifact evidence because `node_modules` is not tracked here.

[maf-session]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/AgentSessionId.cs#L15-L44
[maf-entity]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/AgentEntity.cs#L13-L221
[maf-client]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/DefaultDurableAgentClient.cs#L14-L29
[maf-handle]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/AgentRunHandle.cs#L47-L80
[maf-agent]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/DurableAIAgent.cs#L129-L143
[maf-wrapper]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/EntityAgentWrapper.cs#L40-L127
[maf-context]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/DurableAgentContext.cs#L80-L98
[maf-options]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/DurableAgentsOptions.cs#L24-L30
[maf-runner]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/Workflows/DurableWorkflowRunner.cs#L175-L249
[maf-dispatcher]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/dotnet/src/Microsoft.Agents.AI.DurableTask/Workflows/DurableExecutorDispatcher.cs#L40-L206
[maf-py-worker]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/python/packages/durabletask/agent_framework_durabletask/_worker.py#L145-L146
[maf-py-executors]: https://github.com/microsoft/agent-framework-durable-extension/blob/63e87a43396e001e1cfa49f0df657de2f6e80b95/python/packages/durabletask/agent_framework_durabletask/_executors.py#L300-L520
