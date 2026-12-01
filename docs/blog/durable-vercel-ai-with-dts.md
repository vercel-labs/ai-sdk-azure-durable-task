# I killed my Vercel AI SDK worker mid-run. It finished anyway.

*Part 1 of [Durable Vercel AI on DTS](README.md).*

I wanted a failure demo with an uncomfortable pause in the middle.
Not a retry inside the same JavaScript process.
Not a catch block that starts the whole agent again.
An actual worker process disappearing, an approval arriving while no worker is
alive, and a different process finishing the same run.

That is what [example 08](../../examples/08_two_process_crash_recovery.ts) does
against the local Azure Durable Task Scheduler (DTS) emulator.
It exercises worker replacement against a local scheduler, not hosted
production certification.
The supervisor keeps the orchestration ID.
Worker A prepares an order and parks before releasing it.
The supervisor kills A, submits the approval, and starts worker B.
B releases the order without rerunning A's committed model calls or preparation.

```text
Same orchestration instance

Worker A: model_0 -> prepare -> model_1 -> [approval gate]
                                             |
                                  A is abruptly terminated
                                  approval event is submitted
                                  there are ZERO workers
                                             |
Worker B:                         [replay] -> release -> model_2
```

The important word is **committed**.
I am not claiming exactly-once payments, or that a Node heap was serialized.
I am claiming that a durable event history reconstructs the program's decisions
and skips activity results the scheduler already recorded.

## The problem is larger than a chat transcript

A transcript can tell me that the assistant said "booking your hotel."
It cannot, by itself, tell me whether the hotel API accepted the booking,
whether that result was recorded, or which branch of a three-way fan-out failed.

I separate three responsibilities:

| Role | Owns | Does not own |
|---|---|---|
| Client | Start identity, reconnect, decisions, result hydration | The agent's lifetime |
| Worker | Models, native tools, live dependencies, activity execution | The only copy of progress |
| Scheduler | Durable history, work distribution, events, timers | Provider-specific model objects |

The worker is replaceable.
The scheduler is the continuity mechanism.
The transcript is application data, not a substitute for execution history.

If you come from .NET, this is familiar:

| C# / .NET mental model | This TypeScript package |
|---|---|
| `Microsoft.Extensions.AI.IChatClient` | Native AI SDK language model |
| Function tools / `AIFunction` | Native `ai.tool()` definitions |
| `Microsoft.DurableTask.DurableTaskClient` | DTS client behind the typed facade |
| `TaskOrchestrationContext` | `OrchestrationContext` in an `async function*` |
| Activity invocation | `yield ctx.callActivity(...)` |
| `Task.WhenAll` | `yield whenAll(tasks)` |
| Scoped dependency construction | Worker `depsFactory` and cleanup |
| `ContinueAsNew` | `ctx.continueAsNew(state, true)` |

These are analogies, not interchangeable APIs.
In particular, a JavaScript `Promise` is not a DTS `Task`.

## Two public surfaces, one engine

I did not want adopting durability to require authoring a graph first.
The configuration surface looks like an agent:

```ts
import { DurableAgent, attachDurability } from "ai-sdk-azure-durable-task";

const agent = new DurableAgent({ name: "support", model, tools });
const attached = attachDurability({
  name: "attached_support",
  model,
  tools,
});

agent.register(worker);
const api = agent.client(dtsClient);
const handle = await api.start("Investigate this outage");
const result = await handle.waitForResult();
```

Here, `model`, `tools`, `worker`, and `dtsClient` are application-owned values.
[The tutorial](getting-started-durable-vercel-ai.md) supplies a complete offline
starting point.
For new code, use `DurableTaskAgent` and `defineDurableTaskAgent`.
The shorter `DurableAgent` and `defineDurableAgent` names remain deprecated,
identity-preserving aliases, so existing examples still work.

Attaching an existing `ToolLoopAgent` is deliberately explicit:

```ts
const durable = attachDurability(nativeAgent, {
  name: "retained_support",
  model,
  instructions: retainedInstructions,
  prepareStep: retainedPrepareStep,
  stopWhen: retainedStopConditions,
});
```

When an agent exposes a public `settings` getter, attachment inherits its
supported model, instructions, hooks, context, approval rules and call settings;
explicit overrides win. An opaque `ToolLoopAgent` still needs the retained
settings above. Its TypeScript-private `settings` field is not a public contract.
Attachment rejects `abortSignal`, a run-wide `timeout`, `prepareCall` and
`callOptionsSchema` instead of silently losing their behavior.

![Native configuration and durable attachment](assets/native-and-attached.svg)

When I already have an orchestration, I use the composable surface:

```ts
import { durableGenerateText } from "ai-sdk-azure-durable-task";

worker.addNamedOrchestrator("support_pipeline", async function* (ctx) {
  const diagnosis = yield* agent.runInOrchestration(ctx, "Diagnose the outage");
  const answer = yield* durableGenerateText(ctx, {
    agent: attached,
    prompt: diagnosis.text,
    temperature: 0,
    maxOutputTokens: 300,
  });
  return answer.text;
});
```

Register both agents before starting the worker.
The composable result retains `history` as an array or pointer.
It does not read a database during replay to manufacture the client's hydrated
result shape. The custom owner must design its own rollover boundary.

## What actually runs on the worker?

The engine requests one model turn in a named activity.
Inside it, native `generateText` or `streamText` uses `stepCountIs(1)`.
The adapter removes `execute`, `needsApproval`, and native input callbacks from
the model-facing tool definitions so local effects cannot escape that boundary.

The model still sees native schemas and descriptions.
The worker preserves response messages, provider metadata, prepared context,
and a serializable native step DTO.
The generator receives a recorded result and decides what to schedule next.

That division is why model middleware still works.
Middleware wraps an ordinary SDK provider call on the worker.
It does not need to know how to suspend a workflow.

## The crash demo: what I check, not just what I show

Run the companion from the repository root:

```powershell
node --import tsx docs\blog\examples\crash_demo.ts --endpoint 127.0.0.1:18080 --taskhub vercel-ai
```

The [companion](examples/crash_demo.ts) delegates to example 08 rather than
maintaining a second recovery implementation.
The emulator path forks separate OS processes and asserts:

1. The orchestration ID is unchanged and A/B have different PIDs.
2. `model_0`, `prepare`, and `model_1` execute on A.
3. `release` and `model_2` execute after B takes over.
4. Each ledger kind appears once in this committed-boundary scenario.

The `--in-memory` path replaces executor workers over one process's backend.
That is useful deterministic coverage, not an OS-process crash demonstration.

For example, one recorded local run printed:

```text
instance: crash-f006a8d1-17b6-40f2-be01-5200fd3aa0c2
worker A PID: 39648
worker B PID: 15572
```

Those identities are evidence of that run, not expected constants on rerun.
The script asserts the stable relationships instead.

![A replacement worker crosses a committed boundary](assets/completed-boundary.svg)

## Vacation booking: retry the car, not the vacation

[Example 05](../../examples/05_vacation_booking.ts) answers a different question.
The first model turn requests flight, hotel, and car bookings.
With `maxConcurrency: 3`, the engine schedules all three and joins with `whenAll`.
The car tool throws on its first attempt.
Its native DTS retry policy allows three total attempts:

```ts
const policy = new ToolPolicy({
  retryPolicy: new RetryPolicy({
    maxNumberOfAttempts: 3,
    firstRetryIntervalInMilliseconds: 10,
  }),
});
```

Flight and hotel are recorded successes.
Only the car activity retries.
`whenAll` returns results in call order, not completion order.
The example asserts three ledger entries, two car attempts, and the same answer
when `start` is repeated with the same `instanceId` and `reuseExisting: true`.

This is failure isolation, not a distributed transaction.
If car exhausts its policy, the library does not automatically refund successful
bookings. Compensation is application workflow logic.

## Select durability where it matters

Not every formatter deserves an RPC:

| Policy | Runs where? | Replay / retry meaning |
|---|---|---|
| `ToolExecution.DURABLE` | Worker activity | Independent recorded result; optional DTS retry |
| `LOCAL` + `ORCHESTRATOR_INLINE` | Replay generator | Pure synchronous computation; reruns on replay |
| `LOCAL` + `ACTIVITY_INLINE` | Worker activity | No configured automatic retry; still subject to redelivery |

Unmodified native tools default to `DURABLE`.
I opt into inline execution only for deterministic functions of recorded inputs.
`Date.now()`, random IDs, network calls, and live dependency access do not qualify.
The `DepsProxy` throws on dependency access; it is not a JavaScript sandbox.

![Tool execution locations and guarantees](assets/local-and-durable.svg)

`maxConcurrency` bounds each agent tool batch, not global scheduler concurrency.
Different runs, workers, and old timed-out requests may still be active.

## Dependencies belong to an activity scope

I send a serializable tenant identifier, not a database connection.
With `defineDurableAgent` imported from the package and `z` from `zod`:

```ts
const support = defineDurableAgent({
  name: "tenant_support",
  model,
  depsFactory: (input: { tenantId: string }) => ({
    lookup: (id: string) => `${input.tenantId}:${id}`,
  }),
  tools: bind => ({
    customer: bind({
      inputSchema: z.object({ id: z.string() }),
      execute: ({ id }, { deps }) => deps.lookup(id),
    }),
  }),
});
```

`depsFactory` runs on the worker for the tool activity.
Use `depsCleanup`, async disposal, or sync disposal for owned resources.
The binding helper infers the dependency type and prevents a tool requiring a
database from quietly registering against an incompatible factory.
The type mechanism is `CompatibleTools<T, NoInfer<D>>`.
It protects constructors, native attachment and retained-settings extraction,
not only the helper shown here.

## Approval is a recorded gate, not a suspended HTTP request

`needsApproval` may be a boolean or an async native predicate.
The worker evaluates it with the pre-turn messages and persists the decision.
AI SDK 7-style agent `toolApproval` can supply a boolean, a predicate or per-tool
rules. An absent map entry falls back to that tool's own approval rule.
The generator publishes all pending gates and arms their waits together.
Decisions can arrive in any order, but no tool in the batch executes until all
gates resolve. A shared durable timer uses `approvalTimeoutMs`, which defaults
to 86,400,000 milliseconds (24 hours); an upgrade interrupts the batch.

```ts
const pending = await handle.waitForApprovalOrCompletion();
if ("toolCallId" in pending && pending.kind === "approval") {
  await handle.approve(pending.toolCallId, true, {
    approvalToken: pending.approvalToken,
  });
}
```

The token binds invocation, version, generation, global step, and tool call.
An old page cannot authorize a migrated gate just because its tool ID matches.
It is correlation, not authentication: my application authorizes the human.
An execute-less tool uses the same durable gate for a deferred result supplied
by `resolveDeferredCall`.
The status projection stays at or below 7,500 UTF-8 JSON bytes through
four-stage, surrogate-safe degradation.
`handle.stream({ cursor })` can report a gap when old checkpoints are evicted.
That is not a permanent approval audit log or a replayable per-token feed.

## A child agent should have a child history

`researcher.asTool()` is not an async call hidden inside a parent activity.
The engine schedules a real child orchestration.
Parent registration collects the child's retained versions.
If the child's factory requires input, I must bind it:

```ts
const parent = new DurableAgent({
  name: "writer",
  model,
  tools: {
    research: researcher.asTool({ depsInput: { tenantId: "demo-tenant" } }),
  },
});
```

The mapper form must be pure replay code.
It receives serializable parent input and deterministic metadata, not live deps.

## Two state controls, not one "memory" switch

With `SqliteHistoryStore`, DTS activity payloads carry `__history_ref__` pointers.
Worker activities and client hydration read immutable messages and step DTOs.
Thread heads use compare-and-swap at turn completion.
That detects competing writers; it cannot undo a losing writer's earlier effects.

Large tool results need a claim check before their activity returns, not just
after the transcript is saved. With a `HistoryStore`, `executeTool` stores results
larger than `toolOutputOffloadThresholdBytes` (32,768 bytes by default) and returns
a small `__tool_output_ref__` envelope. `__history_append` restores the complete
outcome before converting the model result and publishing UI output.

Separately, `new Limits({ stepsPerGeneration, maxTurnsPerGeneration,
maxGenerationBytes })` controls `continueAsNew(state, true)` for owned runs.
Either the step/turn limit or the byte budget can trigger rollover.
The byte checks cover accumulated boundary results and serialized run state;
`maxGenerationBytes` defaults to 512,000 bytes, and the turn limit to 20.
The `true` retains unread events, which matters when ten user messages arrive
before a session has processed the first one.
Global steps and cursors survive; generation-local counters restart.

SQLite is a local fixture, not a distributed store.
Pointer mode reduces scheduler payloads, not model context requirements or
total external snapshot storage.

## Version labels are execution contracts

I retain full old configurations under `previousVersions`, not just old prompts.
Old runs need old tools, retries, stores, limits, and child registrations.
Canonical worker dispatch uses the version recorded in state.
Compatible registrations merge migration capabilities without mutating v1's config.
Registering old then latest or latest then old must work identically.
The canonical per-worker registry exposes target versions and migration functions
to retained engines, while ordinary v1 work keeps v1's exact settings.
Different function objects for the same transition throw `PolicyConflictError`
during preflight rather than leaving a partially successful contract.

At a parked approval or deferred boundary:

```ts
await handle.upgrade("v2", { uplift: 75 });
```

A registered `migrations["v1->v2"]` transforms serializable state.
The new generation uses v2 and requests **fresh approval**.
[Example 07](../../examples/07_versioning_and_migration.ts) drains a v1 $200
payout alongside a migrated v2 $275 payout. Upgrade is not authorization.

## The window I refuse to hide

An external service can accept a mutation before DTS records `TaskCompleted`.
If the worker dies in that interval, the activity may execute again.

![External effect before scheduler commit](assets/uncommitted-window.svg)

Every durable tool receives a stable effect key.
Its derivation includes more than a tool-call ID:

```text
sha256(instanceId:agentName:invocationId:globalStep:toolCallId)
```

Composable entries allocate a deterministic `ctx.newGuid()` invocation scope
so two agents or repeated entries cannot collide at step zero.
Owned runs use a root scope; global steps survive generation rollover.
I pass it downstream and require the external mutation and deduplication record
to commit atomically.
An in-memory map illustrates the contract; it is not production payment safety.
Cancellation is cooperative and may not stop a remotely accepted request.

The end-to-end generics are equally intentional:
`DurableAgent<TTools, TOutput, TDepsInput, TDeps>` preserves schema outputs,
discriminated tool-call inputs, required dependency input, and child output.
[Consumer type tests](../../tests/consumer-types.ts) include negative cases
so helpful inference cannot quietly become `any`.

This package extends the Vercel AI SDK with durable execution on Durable Task.
Local evidence uses real DTS executors/emulator with scripted providers.
Postgres history/decisions accept a caller-owned `PgPoolLike`; Redis Streams
accepts a caller-owned `RedisClientLike`. These structural interfaces let the
application use its own drivers without adding `pg` or `redis` to the SDK.
The separate samples checkout supplies the Next.js/worker application.
`DurableChatTransport` sends only the newest user message, submits every new
approval or browser-tool result, routes child approvals through the parent, and
reconnects using consumed chunk cursors. The server restores missing text or
reasoning opening frames when resuming mid-part.
Hosted Azure and real providers still require their own verification; see the
[hosting guide](../user-guide.md#reliable-streaming-and-nextjs-usechat) and [evidence](../verification.md).

**Next:** [build the agent yourself](getting-started-durable-vercel-ai.md),
or open the [architecture deck](../presentation/durable-vercel-ai-dts.html).
