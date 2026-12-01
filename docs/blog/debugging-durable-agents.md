# Debugging durable agents: four questions, four direct checks

When an agent stops making progress, I do not start by blaming the model.
I ask four narrower questions:
did I install the contract, did I cross a worker boundary,
am I looking at the right gate, and what did the scheduler actually record?
Each question has a direct check.
Each check rules out a different class of failure.

This guide covers the AI SDK 6/7 adapter with DTS JS 0.4.
The runnable companions use scripted providers so I can distinguish
execution bugs from provider variance.
No `.env` file, real customer prompt or service token is needed.

## Question 1: did the worker install the contract I think it installed?

The first check is boring, which is why I do it first:

```powershell
npm run typecheck
npm run build
node --import tsx examples\01_hello_agent.ts --in-memory
```

Registration happens before `worker.start()`.
Registering only the client-side agent object does not install activities remotely.
The worker needs the orchestration plus every retained activity/child contract.

### Check the generated names

```text
agent__<name>
agent__<name>__init
agent__<name>__model_step
agent__<name>__tool__<toolName>
agent__<name>__history_append
agent__<name>__commit
```

If a scheduled activity is missing, compare the name and version,
not just the current tool dictionary.
A retained v1 may need an activity absent from the latest v2.
A v2 execute-less definition must not erase v1's executable activity.

### Check registration conflicts before retrying registration

| Error | Likely mismatch | Useful next check |
|---|---|---|
| Conflicting registration | Same name/version, different config identity | Reuse the exact retained config object |
| Conflicting migration | Different function objects for one transition | Share the migration function object |
| MCP collision | Ambiguous or oversized discovered name | Inspect exact route table inputs |
| Local policy conflict | LOCAL combined with retries or timeout | Choose a real durable activity |

`register` preflights the graph before marking success.
Old/latest registration order is covered in both the harness and live tests.
Do not "fix" the conflict by catching `PolicyConflictError` and continuing.
That would hide a different execution contract behind a familiar name.

### Check dependency types, not just whether code emitted

`DurableToolDefinition<I,O,D>` retains a dependency brand.
`CompatibleTools<T, NoInfer<D>>` compares required dependencies to the factory.
Constructor, attachment and settings extraction all enforce it.
Required `DI` makes client `depsInput` and child `asTool` binding mandatory.
Use `DurableTaskAgent` and `defineDurableTaskAgent` in new code.
The shorter names in existing examples are deprecated aliases.
When attaching an agent, supported public `settings` getters are inherited;
opaque native agents require explicit retained settings.

```ts
// API shape excerpt: infer D from the factory, then bind tools to it.
const agent = defineDurableAgent({
  name: "tenant_lookup",
  model,
  depsFactory: (tenantId: string) => ({ tenantId }),
  tools: bind => ({
    lookup: bind({
      inputSchema: z.object({}),
      execute: (_input, { deps }) => deps.tenantId,
    }),
  }),
});
```

The compile-time negative cases live in
[`tests/consumer-types.ts`](../../tests/consumer-types.ts).
`@ts-expect-error` is meaningful there: an unused directive fails compilation.
An `as any` at the application boundary removes that evidence.
My C# equivalent would be replacing typed service requirements with `dynamic`.

## Question 2: did this operation run where it is allowed to run?

I make the execution order visible before adding network instrumentation.
The in-memory harness uses the actual SDK executors.
It exposes both scheduled protobuf history and actual worker activity attempts.

This complete block steps the hub manually:

<!-- runnable: debug-stepping -->
```ts
import assert from "node:assert/strict";
import {
  DurableAgent,
} from "ai-sdk-azure-durable-task";
import { createInMemoryHarness } from "ai-sdk-azure-durable-task/testing";
import {
  scriptedModel, text,
} from "ai-sdk-azure-durable-task/testing";

const agent = new DurableAgent({
  name: "debug_steps",
  model: scriptedModel(() => text("inspected")),
});
const h = createInMemoryHarness();
agent.register(h.worker);
try {
  const handle = await agent.client(h.client).start("Inspect me");
  let worked = true;
  let ticks = 0;
  while (worked && ticks++ < 100) {
    worked = await h.worker.stepNext();
  }
  assert(ticks < 100);
  const result = await handle.waitForResult();
  assert.equal(result.text, "inspected");
  console.log(h.worker.executedActivities.map(item => item.name));
  assert(h.hub.getHistoryEvents(handle.instanceId).length > 0);
} finally {
  await h.close();
}
```

Do not start the background worker loop and manually step the same worker.
That introduces a second consumer and destroys the diagnostic simplicity.
`stepNext()` returns whether it processed work.
It is not a universal virtual-time jump for every durable timer.

### Read execution attempts separately from completed receipts

`executedActivities` records actual worker execution attempts.
History shows scheduler-committed results and failures.
One scheduled logical tool may have multiple attempts under retry.
One tool body may mutate an external API before a completion receipt exists.
The effect ledger is a third piece of evidence.

```powershell
node --import tsx examples\05_vacation_booking.ts --in-memory
```

Expected invariants are three bookings and two car attempts.
If the ledger contains four bookings, inspect the downstream key handling.
If the model reruns after a committed receipt, inspect history matching.
If only a pure formatter reruns, that may be intended replay.

### Recognize the inline-dependency exception

`NonDeterministicDepsAccessError` means the tool tried to read live dependencies
from orchestrator-inline code.
Moving the read behind a getter does not make it deterministic.
Choose a durable or activity-inline boundary.

An inline tool may only return synchronously.
A Promise or async iterable there is rejected.
With pointer history, reading `options.messages` inline is also rejected:
hydration would require I/O during replay.
Use a worker activity if the tool needs the full messages.

### Debug the full timeout lifecycle

A tool timeout covers factory creation, history loading and execution.
It is not only a stopwatch around `execute`.
The worker attaches rejection ownership immediately and clears its timer.
Cleanup runs after dependency creation, including supported disposal hooks.

Timeout does not mean the remote mutation was rolled back.
Inspect whether the SDK honors `AbortSignal`.
Keep the same idempotency key for a retry.
Log the stable key, call ID and attempt correlation without logging secrets.
In .NET, the same caution applies to a canceled `HttpClient` request:
the server may already have committed.

## Question 3: is this the same human gate the UI displayed?

I first inspect status through the handle:

```ts
// Handle inspection excerpt.
const status = await handle.customStatus();
console.log({
  state: status?.state,
  step: status?.step,
  generation: status?.generation,
  cursor: status?.cursor,
  pending: status?.pendingApprovals,
});
```

The approval payload is not keyed by `toolCallId` alone.
A migration can retain a call ID but change its arguments.
The gate token changes with version/generation/step/invocation.
My UI stores the exact displayed token and submits it back.

```ts
// Authorize the user before this application boundary.
const pending = await handle.waitForApprovalOrCompletion();
if ("toolCallId" in pending && pending.kind === "approval") {
  await handle.approve(pending.toolCallId, true, {
    approvalToken: pending.approvalToken,
    reason: "Approved by the authenticated support workflow",
  });
}
```

For a deferred tool, call `resolveDeferredCall` with the result and token.
Do not call `approve` and assume the tool has an execution callback.
The handle validates kind and current gate.
The orchestration validates the event identity again.
Defense at both boundaries matters when events carry over a rollover.

### A missing old checkpoint is not a missing execution

`customStatus` has a hard 7,500 UTF-8-byte bound.
Its recent event window, argument previews and completion-ID list are bounded.
The serializer trims on Unicode code points rather than splitting surrogates.
It can shed older summaries or all but the current gate preview.

```ts
// Checkpoint consumer excerpt.
for await (const event of handle.stream({ cursor: lastSeen })) {
  if (event.kind === "gap") {
    await refreshFromAuthoritativeApplicationState();
  }
  lastSeen = event.cursor;
}
```

A gap is an explicit observation, not a successful replay of missing events.
This cursor stream is not a permanent token log.
`waitForTurn` can time out after its turn falls outside the bounded
32-completion-ID window.
Use an application result/audit archive for permanent turn tracking.

### Check timer and waiter cleanup

`approvalGates` listens to every pending call in the step concurrently.
Decisions may resolve out of order; no tool batch runs until all gates resolve.
It cancels the shared timer and removes remaining approval/upgrade waiters.
The default `approvalTimeoutMs` is 24 hours. If a tool unexpectedly skips review,
inspect agent `toolApproval` first: undefined rules fall back to per-tool
`needsApproval`, while explicit approval/denial statuses override it.
The private `_pendingEvents` seam is version-sensitive.
An unsupported shape throws rather than accumulating dead waiters.
If changing DTS JS, run the timer race and carryover regression cases first.
Do not patch the scheduler's private collections from application code.

### Separate browser continuation from a new turn

The transport scans all assistant tool parts on `submit-message`, submits every
new approval token, and records successful submissions. It does not depend on
an SDK-specific approval trigger. Deferred tools instead submit completed output
or error parts with their saved tokens. Child gates appear in the parent stream,
but their authoritative decisions retain the child's `targetInstanceId`.

If a reconnect fails midway through text or reasoning, check both cursor and
cached message state. The server inserts missing opening frames for unread
events; it does not resend consumed deltas. Restore the partial assistant with
its stable message ID, or use cursor zero when the cache is missing. A 410 means
the retained stream has a gap and requires reconstruction, not silent skipping.
New-turn POSTs contain only the latest user message by default. A growing
conversation should not enlarge each request; an individual large attachment
can still exceed the route's body limit.

## Question 4: what did DTS actually record?

I use the anatomy companion before guessing at dashboard semantics:

```powershell
node --import tsx docs\blog\examples\dts_anatomy.ts
```

It prints real `pb.HistoryEvent.toObject()` values.
Inspect the event ID, scheduled task name/ID,
completion correlation and serialized input/output.
The displayed `HistoryEvent` sequence is not necessarily the same
as a list of activity task IDs.
Rollover starts another generation under the same orchestration identity.

```ts
// Completed-harness inspection excerpt.
for (const event of h.hub.getHistoryEvents(instanceId)) {
  const scheduled = event.getTaskscheduled();
  if (scheduled) {
    console.log({
      eventId: event.getEventid(),
      name: scheduled.getName(),
      payload: scheduled.getInput()?.getValue(),
      bytes: event.serializeBinary().byteLength,
    });
  }
}
```

In pointer mode, look for `__history_ref__`.
Then inspect the corresponding store snapshot on an authorized worker/client.
A valid reference plus a missing shared store is a deployment defect.
It is not evidence that the scheduler lost the transcript.
Do not silently substitute an empty conversation for missing history.

Large tool activity completions use `__tool_output_ref__` when a history store
is configured and their output exceeds 32,768 bytes by default.
`__history_append` resolves that reference before building model/UI results.
If gRPC reports an oversized completion, verify the store and
`toolOutputOffloadThresholdBytes`, not only the conversation head.
`Limits.maxGenerationBytes` separately defaults to 512,000 bytes and triggers
rollover for accumulated boundary results or run state. It cannot retroactively
shrink a completion already sent to the scheduler.

For split hosts, check that PostgreSQL and Redis adapters received application
clients satisfying `PgPoolLike` and `RedisClientLike` and use the same namespace
and tenant scope. The SDK installs neither driver. MCP similarly takes a
caller-supplied `MCPClientLike` factory.

### F5 without a custom debug ritual

Open the root folder and choose one of the checked-in launch profiles:

| Profile | Good breakpoint |
|---|---|
| `03 Support HITL (Offline)` | Before publishing/consuming a gate |
| `05 Vacation Booking (Offline)` | Car's first failing attempt |
| `06 Conversation Store (Offline)` | Snapshot creation and head commit |
| `07 Version Migration (Offline)` | Migration function and fresh gate |
| `08 Two-Process Crash Recovery (DTS vercel-ai)` | Child-worker start and release |
| `Blog: DTS History Anatomy` | `stepNext` and real executor call |

`tsx` supplies TypeScript source mapping.
The real-crash profile auto-attaches child processes.
Do not confuse a debugger-suspended worker with an intentionally dead worker.
For crash proof, run the supervisor normally and inspect its recorded PIDs.

### Verify the transport separately

```powershell
Test-NetConnection 127.0.0.1 -Port 18080
$env:DTS_EMULATOR = "127.0.0.1:18080"
$env:DTS_TASKHUB = "vercel-ai"
npm test
```

The TCP probe checks only reachability.
The live tests check actual gRPC execution, approvals, SQLite and versions.
A failed live layer stays failed even when the offline suite passes.
Do not restart another user's shared emulator as a first diagnostic step.

## The small incident packet I keep

In a private incident note, I record the source revision, Node/SDK versions, endpoint/hub,
instance and generation IDs, command, observed gate token,
actual interruption/restart identities, and the relevant event/effect sequence.
I exclude credentials, private prompts and full production transcripts.
I say whether the failure is type-level, harness, local live, real model or hosted.

That packet makes a bug reproducible without claiming every test proves every layer.
The [under-the-hood tour](under-the-hood.md) maps each symptom to its owner.
The [C# maintainer tour](codebase-guided-tour-for-csharp-developers.md)
explains why a familiar `Task` intuition sometimes needs a TypeScript adjustment.
