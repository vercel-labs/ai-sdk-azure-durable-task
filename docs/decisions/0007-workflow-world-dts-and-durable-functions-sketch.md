# Engineering design sketch: a Durable Task World for Workflow SDK

**ADR 0007 · Proposed for discussion · 27 October 2026**

**For:** the Vercel Workflow / AI SDK team

**Proposed package:** `@microsoft/workflow-world-durabletask`, standalone and proposed to be maintained alongside the Durable Task SDKs. Naming and maintenance commitments remain subject to agreement.

## 1. Overview

We propose implementing Vercel's **World interface**, not replacing its workflow engine. One package would expose two drivers: Azure Durable Task Scheduler (DTS) for managed scheduling and persistence, and Durable Functions for applications already hosted in Azure Functions.

This would bring Azure-backed execution to three entry points:

- **Workflow SDK v5:** retain `"use workflow"` / `"use step"`, the compiler, and Workflow's event replay.
- **AI SDK:** support `WorkflowAgent` from `@ai-sdk/workflow` and World-backed `HarnessAgent` integrations, with resumable chat streaming.
- **`durable-harness`:** support its World-backed Pi, Claude Code, Codex, and OpenCode sessions. A World changes persistence and delivery, not sandbox execution or model access; existing sandbox, credential, and isolation requirements still apply. These are compatibility targets, not tested support claims. ([AI SDK][ai]; [harness hosting][harness])

The community **`fantasticfour-azure`** World, packaged as `@fantasticfour/world-azure`, already offers Cosmos DB + Service Bus with Change Feed streaming.[azure-world] This proposal complements that investment: DTS unifies entity-state persistence, orchestration scheduling, durable timers, and work-item delivery behind one managed Azure resource. It avoids requiring customers to assemble Cosmos DB, Service Bus, or SQL for the base adapter. DTS still needs application compute; it is not an HTTP push queue or a general-purpose database.[dts]

For an existing Durable Functions application, the second driver would reuse its Functions host, task hub, and entity-capable storage provider: **zero additional infrastructure for the base World**, not infrastructure-free execution. Choosing DTS as that provider is optional; an existing Azure Storage-backed app need not provision DTS.

```text
Workflow SDK / WorkflowAgent / HarnessAgent / durable-harness
                     |
          World: Storage + Queue + Streamer
                     |
      @microsoft/workflow-world-durabletask
          /                              \
  DTS SDK driver                 Durable Functions driver
  Node bridge/worker             Existing Functions host
          \                              /
     Run / hook-index / stream entities + dispatch orchestrations
                     |
          Optional live-stream adapter
```

**Boundary:** Workflow or the harness owns application replay. Durable Task orchestrations coordinate adapter commands, deliveries, and timers; activities execute the compiled application handler. We do not run the Workflow VM or model/tool loop inside a state-entity operation or a deterministic Durable Task orchestrator.

## 2. Contract baseline and capability declarations

The inspected upstream snapshot is `vercel/workflow` commit `af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba`, whose `@workflow/world` package is **5.0.5**. Package major v5 is **not protocol spec 5**. Declare `specVersion: mintedSpecVersion()` inside `createWorld()`; at this snapshot it returns **8**, or **6** with `WORKFLOW_SEALED_LOG=0`. Persist each run's version and keep World/runtime dependencies in the same release channel. ([World contract][world]; [version source][spec]; [implementation guide][guide])

| Surface | Proposed implementation / declaration rule |
|---|---|
| `Storage` | `events`, `runs`, `steps`, `hooks`; `Wait` views are returned by events. There is **no `Storage.waits` namespace**. |
| Snapshots / attributes | Optional `experimental_snapshots.save/load/delete`; attributes on `WorkflowRun.attributes`, via `attr_set` and the optional `runs.experimentalSetAttributes` compatibility surface. No top-level `snapshots` or `attributes` storage namespace. |
| `capabilities.inBandFence` | Set only after atomic counter/fence conformance passes. |
| `capabilities.hookRetention` | Shape is **`{ active: true }`**, not a boolean; enable only with retention-aware lookup, conflict, and cleanup. |
| `capabilities.hookForceClaim` | Enable only after the ordered cross-run takeover protocol below is crash-qualified. |
| `capabilities.maxConcurrency` | Enable only with distributed, per-topic consumption limits, including limit 1; host-wide worker concurrency is insufficient. The inspected `createQueueHandler` signature itself takes no concurrency-options argument. |
| `capabilities.dynamicWorkflowCode` | Persist code on both `run_created` and resilient `run_started`, return it on creation and `runs.get({ resolveData: 'all' })`; otherwise leave unsupported. |
| Optional methods | Presence advertises `events.createBatch` and `runs.waitForTerminalStatus`; neither has a separate capability flag. |

Unimplemented capabilities stay absent. Current consumers may also need `invoke` / `capabilities.invoke`: qualify a single active runner per run across workers, processing inputs while awaiting step work, before claiming the request/response harness path. Queue serialization alone is not that guarantee. ([Capabilities][world]; [Queue contract][queue])

## 3. Storage: entity-backed event log and projections

### Per-run commit boundary

**`RunStateEntity`, logical key `wf-run:{runId}`**, owns the event log, counters, command receipts, and materialized `WorkflowRun`, `Step`, `Hook`, and `Wait` views. DTS uses `TaskEntity`; Functions uses a Durable Entity. The installed **`@microsoft/durabletask-js@0.4.0` publicly exports `TaskEntity`**, with worker registration and executable entity-batch support. This is verified SDK support, not proof of a backend-qualified World.[entities]

Each short entity operation validates the transition, allocates dense slots, appends events, updates projections, and records the result in one state commit. Application I/O happens elsewhere. An `events.create` promise resolves **after committed processing**, never merely after `signalEntity` accepts a message.

For DTS 0.4.0, request/response entity calls are on **`ctx.entities.callEntity` inside an orchestration**, not on the external client. Initially, a command orchestration calls the entity and returns its committed result; transport retries reuse a command ID and payload digest. Functions uses the analogous `context.df.callEntity` path. A signal-plus-receipt gateway may optimize this later without changing acknowledgment semantics.

**Required invariants** ([event contracts][events]; [implementation guide][guide]):

- Allocate at commit and format IDs with `slotToEventId`; `requireEventSlot` must recover dense, 1-based positions. No UUID event IDs or speculative slot reservations. Commit-time allocation needs no `noop` hole repair.
- Honor `eventCount` using **bump-and-report**, not routine stale-write rejection: commit at the next slot and return skipped events with valid cursor/pagination semantics.
- Keep `seq` and `seqInBand`; creation initializes both to 1. With `inBand: true`, atomically compare `expectedSeqInBand` before any mutation. A mismatch writes nothing and throws **`InBandSupersededError`** with both counters; a missing count is a 400. Out-of-band writes advance only `seq`. Return a consistent `events.list` snapshot.
- **`PreconditionFailedError` is a distinct, optional stale-snapshot rejection**, not the in-band fence error. Our commit-time allocator should not need it. If introduced, reject only on proven discrepancy with a supplied `eventCount`; never infer an empty log from an absent count.
- Implement `createBatch` as an ordered, **atomic-per-attempt** entity operation with index-aligned per-event results. This does **not** mean all-or-nothing success: valid items may commit together while conflicting items report individual errors. Reject unsupported shapes and over-budget batches before mutation. Exclude `run_created`, `run_started`, `run_cancelled`, `hook_created`, `hook_disposed`, and `attr_set`; permit the special `step_created` + `step_started` pair only with input on the creation event. Do not blindly retry non-convergent events or ambiguous ownership claims.

### Event-to-view mapping

| Event | Materialized behavior |
|---|---|
| `run_created` / `run_started` | Create `WorkflowRun` as `pending`, then `running`; resilient start can atomically synthesize creation when the original write was lost. |
| `step_created` / `step_started` | Create a pending `Step`, then start/increment its attempt. Lazy start carrying creation data atomically synthesizes creation and returns `stepCreated: true` only to the winning creator. Reject starts on terminal runs. |
| `step_completed` / `step_failed` / `step_retrying` | Commit result, terminal error, or pending retry state and `retryAfter`. Preserve legitimate finishing writes from already-started work after run termination. |
| `hook_created` / `hook_received` / `hook_disposed` | Register ownership, append a validated resume payload, or dispose/release ownership. A conflict creates World-authored `hook_conflict`, which the consumer surfaces as `HookConflictError`. |
| `wait_created` / `wait_completed` | Materialize `Wait` as `waiting` with `resumeAt`, then `completed`; the timer/delivery responsibility is described below. |
| `run_completed` / `run_failed` / `run_cancelled` | Commit `completed`, `failed`, or `cancelled`, plus required outcome/timestamps; initiate retention-aware hook cleanup and terminal notifications. |
| `attr_set` | Merge attribute changes into the run, preserving reserved-key rules. |

Reads preserve binary serialized data and the upstream `resolveData` contract, including treating `'skip-step-inputs'` as `'all'` for everything except the optional omission of step inputs. Implement cursor-based `events.get/list/listByCorrelationId`, `runs.get/list`, `steps.get/list`, and `hooks.get/getByToken/list` over the projections. ([Run][runs], [Step][steps], [Hook][hooks], and [Wait][waits] schemas)

### Global hook tokens without an external SQL database

**`HookIndexEntity`**, keyed by `wf-hook-token:{tokenHash}` (or bucketed `wf-hook:{hashBucket}`), serializes claims across runs within the World's tenant/project/environment namespace. Store the original identity to detect hash collisions. Maintain a hook-ID locator too: `hooks.get(hookId)` has no `runId` argument.

This is **not** an automatic transaction across entities. A durable per-token coordinator owns reservation generations, idempotent commands, and recovery:

1. Reserve the token; commit the claimant's hook/event before making a normal claim available to lookups. A competing claim waits for recovery or commits `hook_conflict` with `conflictingRunId`.
2. On forced takeover, first commit the victim's `hook_disposed{forceClaimedBy}` **atomically with its run-local receive fence**. Only then change the index owner and its `claimedFrom`, and commit the claimant's `hook_created{force, forceClaimedFrom}`. Validate the reservation generation so an intervening takeover cannot resurrect an obsolete claim.
3. Keep transitional ownership recoverable, not visible as two live owners. A resume resolved to the old owner is refused with **`HookForceClaimedError`**, after completing any pending index repointing, so the caller can follow the token. Preserve the victim wake-routing data in the log. Refuse takeover of an active victim whose stamped version cannot interpret involuntary disposal.
4. On terminal runs, hooks cannot resume. Retained hooks remain readable and reserve their tokens until `tokenRetentionUntil`; an active run retains ownership beyond that deadline. Explicit `hook_disposed` releases immediately. Cleanup timers use generation checks, and retained owner runs remain readable.

Qualification must cover crashes between every phase, creation racing cancellation, and resume racing takeover. Leave `hookForceClaim` absent until these guarantees hold. If declaring `hookResumeDedup`, also atomically deduplicate `(runId, resumeId)`, validate the payload digest, and round-trip `resumeId` on reads. ([Takeover contract][world]; [event fields][events])

### Terminal waits, listings, and size boundaries

`runs.waitForTerminalStatus(id, { timeoutMs, resolveData, signal })` first reads, registers a waiter, then rereads to close the subscribe race. A terminal entity commit records a notification outbox entry; worker delivery wakes waiting bridges, which reread authoritative state and answer immediately on observing `completed` / `failed` / `cancelled`. Cross-worker notification delivery is adapter work, not a built-in DTS change feed. Bounded rereads repair lost notifications. At the timeout budget return the latest run, even if nonterminal; timeout is not an error, and missing runs fail as `get` does.[world]

Sharded directory entities, populated through durable outboxes, support required cross-run `runs.list` / `hooks.list` operations. Recheck candidate records and honor filters, ordering, and pagination; directory queries are eventually consistent, not cross-entity transactional snapshots. Optional `analytics` is a separate metadata-only query surface, initially omitted rather than pretending DTS is SQL.

Entity state is finite. The first implementation must publish conservative run/event/payload/stream limits and reject before exceeding backend budgets. Large histories and payloads may need paged immutable storage or optional Blob spill; that changes the base infrastructure profile. Optional VM snapshots use atomic bytes-plus-`SnapshotMetadata` envelopes and idempotent deletion, or remain absent with correct full replay.

## 4. Queue and durable timers: two execution topologies

`world.queue(queueName, message, opts)` durably admits an adapter dispatch record and schedules its orchestration/activity. It preserves `deploymentId`, `idempotencyKey`, `delaySeconds`, namespace, binary transport, trace context, and a stable `messageId` across redeliveries. `getDeploymentId()` returns the configured build identity; routing retains that build for existing runs. Authentication and deployment routing are explicit adapter responsibilities.[queue]

| | Topology A — push to HTTP flow route | Topology B — co-located execution |
|---|---|---|
| Hosting | Next.js on Vercel, Azure App Service, or Container Apps; separate DTS worker / Functions bridge | Self-hosted Node worker container or Azure Functions host |
| Delivery | Dispatch activity POSTs to the compiled **`WORKFLOW_FLOW_ROUTE`**, `/.well-known/workflow/v1/flow`, or the prefix's `registerRoute` target served by `createQueueHandler` | Dispatch activity invokes the registered Fetch handler **in-process**, using `registerHandler(prefix, handler)` and the same `createQueueHandler` request/response contract |
| Cost / constraint | Preserves existing web deployment shape; adds a network hop and needs a reachable, authenticated route | Zero extra HTTP delivery hop; requires importing/bundling the appropriate compiled Workflow or harness handler in each worker |

Both use **at-least-once delivery**. A rejected handler retries the same message with incremented attempt; ordinary `{ timeoutSeconds }` results schedule another delivery. Persist backoff/deadlines with native timers, not a sleeping activity. A distributed dispatcher/lease protocol enforces per-topic `maxConcurrency`, with fencing against expired owners; worker-local semaphores alone do not qualify. Application side effects still need idempotency.

**`sleep` ownership:** Workflow records `wait_created` and queues a delayed continuation. The adapter's `TimerOrchestration` honors `delaySeconds` with DTS `ctx.createTimer` or Functions `context.df.createTimer`, then dispatches the handler. Workflow replay completes elapsed waits by writing `wait_completed`. Do not independently append a second completion from the timer worker. Preserve continuation attempt/idempotency keys so an early delivery can re-arm rather than lose the wake; cancel stale dispatches logically when runs terminate.[timers]

Non-Workflow consumers such as `durable-harness` need their **own queue namespace and registered handler/route**; not every message belongs at the default Workflow flow route. Neither topology makes DTS itself an HTTP queue service.

## 5. Streamer: durability first, optional low-latency fan-out

Implement `streams.write`, optional `writeMulti` and `createWriteSession`, `close`, `get`, **`list`**, `getChunks`, and `getInfo`. A write session exposes `write(chunkSeq, chunks)` and `close()`; its `writerId` and sequence describe one in-memory writer lifetime, not a global replay identity. ([Streamer contract][world]; [chunk response types][chunks])

| | Tier 1 — zero-extra-service mode | Tier 2 — high-throughput live mode |
|---|---|---|
| Durable storage | Per-stream entity, logical key `wf-stream:{runId}:{name}`; ordered chunk groups with receipt-based retry deduplication | Pluggable durable Redis Streams adapter, or durable chunk/Blob storage paired with Azure Web PubSub fan-out |
| Writes | Proposed **`streamFlushIntervalMs: 50`** batches high-frequency token traffic; enforce a byte/count flush ceiling and await durable acknowledgment | Lower/zero flush interval and persistent connections; publish only after durable append |
| Readers | `getChunks` paginates persisted chunks; `getInfo` returns `tailIndex` / `done`; `get` exposes a live `ReadableStream` backed by local wakeups and cross-process long polling | Durable cursors provide reconnect/backfill; live Redis/Web PubSub delivery accelerates fan-out, never becomes the sole copy |
| Trade-off | No extra service, but roughly 50 ms batching plus entity/RPC latency, finite entity capacity, and serialization overhead | Additional service and operations; target **sub-10 ms live fan-out**, to be measured, not promised as end-to-end CTT |

Redis Streams can use a compatible managed service such as Azure Managed Redis or an existing Azure Cache for Redis deployment. Blob alone is not a sub-10 ms pub/sub transport.

Persist thousands of chunks per turn without one entity operation per token. `close` must flush and durably finish all prior accepted writes. Preserve zero-based chunk indices, negative `get` start indices, pagination, and `done` independently of `hasMore`; release/dispose transports without accidentally closing the logical stream.

AI SDK may store raw `ModelCallStreamPart` and transform it into `UIMessageChunk`; these cursor spaces are not interchangeable. `WorkflowChatTransport` reconnects must respect that transform boundary.[ai] Benchmark **chunk trip time (CTT)** from the call to write a chunk through reader receipt, including buffering and persistence, alongside fan-out-only latency, p50/p75/p99, reconnect correctness, and sustained backpressure. Tier 1 and Tier 2 must report separate results.

## 6. One package, two drivers; complementary native integration

The proposed internal driver seam supplies entity commands/reads, orchestration admission/results, timers, delivery, and namespace/deployment identity. Shared code owns World event semantics, projections, hook coordination, serialization, and stream adapters.

| Driver | Implementation and hosting |
|---|---|
| **`mode: "dts"`** | `@microsoft/durabletask-js` + `@microsoft/durabletask-js-azuremanaged`; production TLS and `DefaultAzureCredential` with task-hub RBAC. Local development uses **`mcr.microsoft.com/dts/dts-emulator`**. Host the bridge/worker separately from a Vercel function, or co-locate it on Azure compute. |
| **`mode: "durable-functions"`** | `durable-functions` **v3** Node SDK, using **`df.app.entity`**, **`df.app.orchestration`**, **`df.app.activity`**, and **`df.getClient(context)`** with its required durable-client input binding. This SDK version uses the Functions Node programming model v4; the version numbers are different. Register package-owned functions and compiled application handlers at host startup; reuse the app's configured provider.[functions] |

The base package would not require Redis, Blob, Cosmos DB, Service Bus, or SQL as separately provisioned services. Optional adapters and the chosen Functions provider can add or reuse those dependencies. Qualify backend entity support and limits per driver/provider, not just against local SDK types.

| Choose | When |
|---|---|
| **`@microsoft/workflow-world-durabletask` — World adapter** | Authoring with Workflow SDK `"use workflow"` / `"use step"`, AI SDK `WorkflowAgent` / `HarnessAgent`, or `durable-harness`; retain that engine and ecosystem. |
| **`ai-sdk-azure-durable-task` — direct AI SDK integration** | A DTS-native application wants `ToolLoopAgent` / `generateText` / `streamText`-style model work as activities or a turn sub-orchestration inside a larger `async function*` DTS orchestration, including C#/Python polyglot composition. Existing Durable Functions apps have the same native-composition use case, but Functions/provider/polyglot interoperability needs its own qualification; this proposal does not claim the existing package is a drop-in Functions v3 driver. |

The direct integration retains orchestration-owned, step-level model/tool checkpoints rather than moving the whole loop into an entity operation. The World adapter leaves those application durability boundaries to Workflow/the harness. Neither path implies exactly-once external side effects.

## 7. Five questions for the technical sync

1. **v5 write contract:** Are the proposed `createBatch` per-event outcomes, commit-time bump-and-report, and optional `inBandFence` declarations aligned with your intended third-party baseline? Which batch size caps and conformance suites should gate first release?
2. **Timers and hosting:** Can we standardize on World-delayed queue delivery with Workflow owning `wait_completed`, as the inspected runtime does? Which of HTTP topology A or in-process topology B should the first cookbook demonstrate, including harness namespace registration?
3. **Streams:** What chunk byte limits, retention windows, close/reconnect guarantees, and CTT workload should we target for `HarnessAgent` and `WorkflowChatTransport`? Is a 50 ms, bounded entity-backed base mode useful alongside an optional high-throughput adapter?
4. **Queries and harness readiness:** What cross-run `analytics` filters/consistency are required without SQL, beyond canonical storage listings? Should the first milestone include request/response `invoke` and its single-runner contract before advertising all harness integrations?
5. **Packaging:** Do you prefer `@microsoft/workflow-world-dts` or **`@microsoft/workflow-world-durabletask`** for one package covering DTS and Durable Functions? We favor the latter, with driver-specific configuration, Microsoft maintenance, and a jointly reviewed cookbook.

**Suggested next step:** agree on the baseline, then build a conformance-first spike: atomic append/batch/fence tests; cross-run hook crash races; both delivery topologies and timer recovery; terminal long-poll races; bounded streaming/reconnect and CTT. Run the same suite against the DTS emulator, hosted DTS, and a Functions provider. No production-readiness or performance claim precedes that evidence.

### References

Source-checked on 27 October 2026. All adapter behavior above is proposed; upstream contracts and the installed SDK entity surface are the verified inputs.

[world]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/interfaces.ts
[spec]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/spec-version.ts
[events]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/events.ts
[queue]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/queue.ts
[guide]: https://workflow-sdk.dev/worlds/building-a-world.md
[runs]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/runs.ts
[steps]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/steps.ts
[hooks]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/hooks.ts
[waits]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/waits.ts
[chunks]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/world/src/shared.ts
[timers]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/packages/core/src/runtime/wait-continuation.ts
[azure-world]: https://github.com/vercel/workflow/blob/af8c6d3295ebc9aa7c0168cd0ca5007f62e6b9ba/worlds-manifest.json
[dts]: https://learn.microsoft.com/en-us/azure/durable-task/scheduler/durable-task-scheduler
[entities]: https://github.com/microsoft/durabletask-js/tree/main/packages/durabletask-js/src/entities
[functions]: https://github.com/Azure/azure-functions-durable-js/blob/v3.x/src/app.ts
[ai]: https://ai-sdk.dev/docs/agents/workflow-agent
[harness]: https://vercel.com/docs/agent-harnesses/self-hosting
