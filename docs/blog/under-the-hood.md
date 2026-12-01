# Under the hood: how the durable Vercel AI SDK adapter works

I want a source tour to answer a harder question than "where are the files?"
When a worker disappears, which exact value lets the next worker continue?
This article follows that value from a client call to a model activity,
through tool work, into protobuf history, and back to a hydrated result.

The tour includes checkpoint-first UI publication, external transcript storage,
concurrent approval gates and browser transport resumption.
Start with the [native SDK internals](vercel-ai-internals.md)
if tool calls and tool results are still one indistinct thing in your model.

## 1. The module map

| Module | Main responsibility | .NET analogy |
|---|---|---|
| [`agent.ts`](../../src/agent.ts) | Registration, worker boundaries, generator engine | Orchestration implementation plus worker registration |
| [`types.ts`](../../src/types.ts) | Config, run state, wire/result DTOs | Public contracts and execution state |
| [`tools.ts`](../../src/tools.ts) | Policies, branded dependencies, output conversion | Typed AI functions plus execution policy |
| [`steps.ts`](../../src/steps.ts) | Native step encoding and decoding | Explicit serialization surrogate |
| [`history.ts`](../../src/history.ts) | Immutable transcript snapshots and CAS heads | Claim-check store |
| [`stores/postgres.ts`](../../src/stores/postgres.ts) | Shared snapshots and decision receipts through `PgPoolLike` | Adapter over a caller-owned connection pool |
| [`streaming/redis.ts`](../../src/streaming/redis.ts) | Shared ordered UI log through `RedisClientLike` | Adapter over a caller-owned Redis client |
| [`durable-chat-transport.ts`](../../src/durable-chat-transport.ts) | Browser turns, approvals, deferred results and cursor storage | Chat UI transport |
| [`approvals.ts`](../../src/approvals.ts) | Approval/upgrade/timer race | Durable external event plus timer |
| [`status.ts`](../../src/status.ts) | Bounded operational projection | Small custom status DTO |
| [`client.ts`](../../src/client.ts) | Scheduling, hydration, remote handles | DurableTaskClient facade |
| [`mcp.ts`](../../src/mcp.ts) | Model registry and single-flight MCP pool | Worker-scoped connection management |
| [`streaming.ts`](../../src/streaming.ts) | Local live chunk broker | In-process pub/sub fixture |
| [`testing/index.ts`](../../src/testing/index.ts) | Real executor harness and scripted models | In-memory orchestration host |
| [`index.ts`](../../src/index.ts) | Public package exports | Assembly surface |

The file layout is intentionally small.
There is no separate workflow compiler hidden in a build plugin.
The important boundaries are functions, data and native Task yields.
The public agent names are `DurableTaskAgent` and `defineDurableTaskAgent`;
`DurableAgent` and `defineDurableAgent` are deprecated aliases.
The core runtime dependencies are the two Durable Task packages and
`@opentelemetry/api`, with only `ai: >=6.0.303 <8.0.0` as a peer.
Next.js and driver packages belong to the host application.

## 2. Configuration is not orchestration state

`AgentConfig<T,O,DI,D>` can contain a live model, callbacks and a store.
It is installed on the worker.
`RunState` contains prompt, history/reference, version, counters,
dependency input, pending turn and serializable context.
That is what crosses the scheduler boundary.

```text
Worker config                    Persisted RunState
-------------                    ------------------
model provider                   version = "v1"
tools + closures                 prompt / history reference
depsFactory                      depsInput
HistoryStore                     step / generation / cursor
callback functions               encoded step history
migration functions              experimental_context
```

I do not try to JSON-serialize a provider client.
The C# equivalent is persisting an order ID, not an `HttpClient`
or a service-provider scope inside orchestration input.

## 3. The client chooses a stable execution identity

`DurableAgentClient.start` delegates to `schedule`.
It builds initial state for the requested version.
`instanceId` is explicit, derived from an `idempotencyKey`, or generated.
`reuseExisting` permits attachment to an existing execution.

The existence query is convenient, but not sufficient for concurrent callers.
The scheduler's atomic instance creation is the final duplicate guard.
A duplicate without reuse raises `RunAlreadyExistsError`.
It is not converted into a successful new execution.

`runSession` uses the same identity discipline but sends user-message events.
Every submitted turn gets a caller-supplied or unique `turnId`.
Busy is not the same as "already accepted this particular message."
`reconnect(id)` creates a handle without invoking the agent again.

## 4. Registration is a versioned graph, not a loop over names

`collectRegistration` traverses current and retained contracts,
including child agents discovered through `asTool`.
It builds a plan keyed by orchestration name.
Each entry holds version-to-config identity, migrations and installers.

`register` first checks that plan against the worker's canonical records.
Same name/version with a different config object conflicts.
Different migration functions under the same `from->to` key conflict.
Compatible versions share one physical activity/orchestration name dispatcher.

```text
agent__researcher
  version v1 -> retained v1 handler + exact v1 config
  version v2 -> current v2 handler + exact v2 config

canonical capabilities (per worker)
  v1, v2
  v1->v2 migration
```

The registry is per worker, not process-global contract state.
Only after preflight and installation succeeds is registration marked complete.
Registering old then latest and latest then old has the same capability set.
An old closure still reads its own v1 execution contract,
but discovers migration/target availability through canonical capabilities.

## 5. `install` creates worker activities

For agent `anatomy`, the central names are:

```text
agent__anatomy
agent__anatomy__init
agent__anatomy__model_step
agent__anatomy__project_model
agent__anatomy__tool__quote
agent__anatomy__history_append
agent__anatomy__validate_override
agent__anatomy__commit
```

MCP adds `__mcp__<server>__list_tools` and `__call_tool`.
Tool activity registration uses the union of executable retained definitions.
An execute-less or child definition must not overwrite an executable activity.
At dispatch, `registrationVersion(input)` chooses the correct handler.
Changing a current config does not rewrite an already-running v1's meaning.

## 6. `__init` hydrates and appends the user message

The initializer checks an optional thread head.
It reads existing messages through the active version's history store,
appends the prompt, and saves the next immutable snapshot.
It also carries encoded step history when appropriate.

In inline mode, the activity returns native `ModelMessage[]`.
In pointer mode, it returns:

```json
{"__history_ref__":"immutable-snapshot-key","version":"v1"}
```

That is a reference envelope, not a whole conversation hidden in a field.
Missing references fail explicitly.
The replay generator never reaches into SQLite or the filesystem to hydrate it.

## 7. `modelStep` performs one native SDK turn

The activity resolves `state.version`, loads messages and step summaries,
then runs `prepareStep` inside the worker.
It computes effective durable-safe settings and experimental context.
The callback sees turn-local `stepNumber` and `steps`, plus a global
`totalStepNumber`. Agent/tool `contextSchema` validates runtime/scoped context.
It removes tool execution/approval hooks from the one-step SDK tool definitions.
Then it calls `generateText` or `streamText` with `stepCountIs(1)`.

The SDK still parses schemas and constructs native response messages.
The activity extracts pending unresolved client calls.
Already resolved provider/invalid/unknown results stay native and are not repeated.
The return DTO contains both post-turn and pre-turn history.
The latter is required by `ToolExecutionOptions.messages`.
Agent `toolApproval` rules can override per-tool requirements, but an undefined
rule falls back to the tool's `toolApproval` or `needsApproval`.

When streaming is configured, the encoded step also stores the buffered UI
chunks and the result includes `committedProjectionId`. The engine schedules
`__project_model` only after DTS records that model completion. The projection
activity reads the immutable step, verifies the content hash, and publishes
under that identity. Publisher failure retries publication, not inference.
There is no speculative first answer for a replacement attempt to deduplicate
incorrectly. Old recorded model results lack the marker and keep their original
task sequence, so replacement workers do not insert a new task during replay.

`finalizeOutput` handles every terminal turn.
Text defaults to `generated.text ?? ""`.
Structured output goes through the configured validator.
An outer stop after SDK-resolved work is terminal too.

## 8. Native step summaries need explicit encoding

`encodeStep` reads native result getters deliberately.
It captures content, calls/results, response, usage,
provider metadata and effective `experimental_context`.
Dates and file data get explicit portable representations.
`decodeStep` restores a native-shaped callback view.
`sumUsage` aggregates the supported usage fields.

Blind `JSON.stringify(step)` is not equivalent.
Prototype getters can disappear, while callbacks still expect their data.
`assertSerializable` rejects context that would cross steps lossily.
No live dependency object is smuggled through context.

## 9. The generator reconstructs decisions

`engine` starts from a JSON clone of persisted state.
It chooses the active version's limits and policies.
It yields native SDK Tasks for initialization, model calls and history updates.
It does not await a provider Promise inside replay.

```text
init -> model_step -> [project_model when marked] -> unresolved calls?
                       |
                       +-> resolve all gates
                       +-> schedule bounded tool chunks
                       +-> history_append -> next model_step
                    terminal?
                       +-> commit -> result or await session event
```

The async-generator shape satisfies `Symbol.asyncIterator`.
This is not the Python sibling's event-loop mechanism.
Nor is it the .NET synchronization context implemented in JavaScript.
It is an explicit deterministic turn stepper.

## 10. Every gate resolves before any batch effects start

A migration must not abandon half of a scheduled tool batch.
The engine therefore publishes every approval/deferred gate before starting
tool effects. `approvalGates` arms all gate event waits together and uses
`whenAny` to process whichever decision arrives next. One upgrade wait and one
durable timer cover the batch. The timer uses `approvalTimeoutMs`, defaulting
to 86,400,000 milliseconds. Each decision removes its pending gate and updates
the UI immediately, even when an earlier-listed gate still needs review.
Only after all gates resolve does execution continue.

The winner is the Task, not its payload.
The implementation obtains each result, validates it,
cancels a losing timer and removes exact losing external-event waiters.
The `_pendingEvents` compatibility seam supports Map and record forms.
Unexpected SDK internals fail explicitly rather than leaking waits silently.

```text
vercel_ai.approval.<toolCallId>.<approvalToken>
vercel_ai.upgrade
timer
```

The token binds agent, invocation, version, generation, step and call.
Upgrade resets approvals and forces replacement gates.
Old carryover events cannot approve a new amount just because its call ID matches.

## 11. `executeTool` owns the entire resource lifetime

The worker creates an AbortController and optional timeout.
Rejection ownership is attached immediately.
Factory creation, pre-turn history hydration and tool execution
all happen inside the structured lifecycle.
`finally` clears the timer and performs cleanup once resources are available.

A cooperative signal cannot forcibly undo an external API transaction.
An operation ignoring abort may still finish after a timeout.
That is why the stable mutation key exists.
`NonRetryableToolError` becomes a model-visible tool error result;
other failures can participate in the configured DTS retry policy.

The native input is already validated/transformed.
Only a human's raw override runs through `__validate_override`.
Streaming tool execution is consumed on the worker to its final value.
Orchestrator-inline tools must be pure and synchronous.

Before returning from the tool activity, `executeTool` checks the serialized
output size. With a `HistoryStore`, results above `toolOutputOffloadThresholdBytes`
(32,768 bytes by default) are stored as a complete outcome and replaced on the
wire by `{ value: { __tool_output_ref__: key } }`. That keeps the large result
out of the activity completion sent over gRPC. The reference itself has no
preview field.

## 12. Parallel execution retains positional meaning

The engine creates Tasks in stable call order.
It slices them by `maxConcurrency` and yields `whenAll` per chunk.
An index map associates returned outcomes with original tool calls.
Local inline values join the same positional output array.

Child descriptors instead call `ctx.callSubOrchestrator`.
Their `initialState` resolves static or mapped child `depsInput`,
checks serializability, and records the child's target version.
`summarize` extracts child output or the configured summary.
The child's full transcript does not accidentally become a parent tool string.

## 13. `__history_append` completes the native turn

For tool outcomes, the worker calls `toToolResultMessage`.
First it rehydrates any `__tool_output_ref__` from the configured history store.
It preserves provider options and custom output conversion.
Strings become text; undefined becomes native JSON null.
It updates the encoded step's tool-results/content and response messages.
`finishStep` runs `onStepFinish` and outer stop conditions.
If stopping, it finalizes output and invokes `finishRun` only after validation.
`onStepEnd` and `onEnd` provide the SDK 7 callback names.
The finish event's `totalUsage` sums all persisted steps in the current turn.

Structured errors append a correction request with a finite retry budget.
That is separate from infrastructure model retries.
The global step counter advances across model work and generations.
Every terminal session model turn counts toward the generation limit.

## 14. Two stores and one atomic head rule

`HistoryStore.put` publishes an immutable messages/steps snapshot.
Writing the same key with different content is a conflict.
`commitHead(threadId, expected, key)` is compare-and-swap.
A stale writer cannot silently replace a newer conversation head.

The memory store is a Map fixture.
The file store publishes a fully written sibling temporary snapshot via hard link;
head changes use an exclusive lock and atomic sibling rename.
SQLite uses built-in `DatabaseSync`, WAL and an immediate transaction.
These local implementations illustrate the contract, not distributed durability.
`stores/postgres.ts` now implements the same contract with immutable JSONB,
tenant/namespace scope and transactional CAS heads. Its explicit pinned trim API
requires an application inventory of live references; it is not automatic GC.
The application passes a pool satisfying `PgPoolLike`; the adapter does not
import `pg` or close the caller's pool. Redis follows the same ownership rule
through `RedisClientLike`. `MCPClientPool` takes a structural `MCPClientLike`
factory instead of installing an MCP driver.

The scheduler log and history store have different retention responsibilities.
Offloading reduces repeated wire payloads.
It does not delete old snapshots, truncate model context or supply authorization.

## 15. Rollover and canonical migration

At an owned boundary, the engine increments generation and calls
`ctx.continueAsNew(state, true)`.
The true flag preserves unread external events.
The next generation keeps identity, history, global step and cursor.
Sessions roll only at safe turn boundaries after retaining completion state.
`stepsPerGeneration` is opt-in and `maxTurnsPerGeneration` defaults to 20.
Rollover also occurs when accumulated boundary results or serialized run state
reach `Limits.maxGenerationBytes`, which defaults to 512,000 bytes.
This is a safe-boundary budget, not a way to shrink a single oversized result
that has already crossed gRPC; tool-output claim checks address that boundary.

An upgrade first finds the canonical migration and target version.
The function transforms the pending serializable state.
The replacement generation dispatches by `state.version`.
This fixes the old-first registration closure trap without replacing v1 settings.

## 16. Inspect the protobuf instead of trusting this diagram

```powershell
node --import tsx docs\blog\examples\dts_anatomy.ts
```

The activity order includes init, model, quote tool, history append,
another model and commit.
The script prints `event.toObject()` for real `pb.HistoryEvent` instances.
Activity schedule records contain names, task IDs and input values.
Completion records correlate back to the scheduled task.
Event IDs and task IDs are related diagnostic fields, not interchangeable IDs.

```ts
// Inspection excerpt: h and instanceId come from a completed harness run.
const events = h.hub.getHistoryEvents(instanceId);
for (const event of events) {
  const scheduled = event.getTaskscheduled();
  if (scheduled) {
    console.log(event.getEventid(), scheduled.getName());
    console.log(scheduled.getInput()?.getValue());
  }
  console.log("serialized bytes", event.serializeBinary().byteLength);
}
```

The benchmark uses those serialized bytes rather than JSON string length.
For rollover, `getGenerations` retains old-generation archives for inspection.
The test harness executes the real SDK registry/executors;
it is not evidence for real network loss or hosted performance.

## 17. End at the client boundary

`waitForResult` rejects failed, missing and incomplete executions.
It hydrates the wire history using the active version's store.
`pendingApproval` reads bounded status.
`stream` reports checkpoint gaps when older entries were evicted.
`waitForTurn` explicitly warns that completion may leave the bounded window.

Permanent transcripts live in the chosen history store.
Permanent user/audit decisions need an application-level durable audit system.
Live UI chunks need a shared transport for a distributed deployment.
`streaming/redis.ts` supplies ordered/gap-aware Redis Streams; `decisions.ts` and
`PostgresDecisionStore` supply full pending payloads and atomic first decisions.
The browser-only `/transport` bridges run creation/SSE, while Node routes use
`/client`. New-turn POSTs include only the latest user message unless
`sendFullHistory` is explicitly enabled. Approval resends collect all newly
answered tokens; deferred results use tokens learned from pending-decision
chunks. Mirrored child decisions retain a `targetInstanceId`, so the route
delivers them to the child while the browser follows the parent stream.
The server inserts missing message/text/reasoning opening frames on cursor
resume; the browser restores the cached message with the same stable ID.
One object should not pretend to be all three.

The split Next.js/worker starter lives in `vercel-ai-durabletask-samples/apps`.
For SDK-local examples, use the
[authenticated route factory](../../examples/09_nextjs_route_client.ts) and
[useChat wiring](../user-guide.md#reliable-streaming-and-nextjs-usechat).

For practical diagnosis, continue with
[four direct debugging checks](debugging-durable-agents.md).
For a .NET-oriented reading order, use the
[function-by-function guided tour](codebase-guided-tour-for-csharp-developers.md).
