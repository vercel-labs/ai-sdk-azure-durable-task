# Limitations and guarantees

**Experimental, not production certification.** Current verification uses a
scripted AI SDK provider with the real local DTS emulator and real SDK executors.
Hosted Azure acceptance remains **unexecuted**: gated tests skip without the
endpoint and identity configuration. Actual commercial LLM providers and external
MCP servers also require separate checks. Bundled Postgres/Redis adapters have local live
contract/HTTP tests, not production-scale/HA certification.

**At-least-once activities.** Recorded completions replay without rerunning.
A crash after a side effect but before its completion commits may repeat it.
Idempotency keys help only when downstream systems enforce them atomically.
Timeout abort signals are cooperative; a timed-out mutation may still finish
if the downstream client ignores cancellation. Retry can overlap that old work.

**Pure replay code only.** Orchestrator-inline tools must be synchronous and
deterministic. Dependency guards do not sandbox fetch, Date.now or random calls.
With pointer history they cannot hydrate `options.messages`: use activity-inline
or durable tools when full pre-turn context is required. Async approval predicates,
prepareStep, step/final hooks and stop conditions run on workers against persisted
step DTOs, never in replay; their side effects are at least once. ToolLoopAgent's
private settings and prepareCall are not intercepted: retain and pass supported
configuration explicitly rather than assuming whole-agent monkey-patching.
Supported defaults can also come from an application-owned public settings
wrapper or a public getter. Current native SDK private fields remain ignored;
a future visibility-only change needs a compatibility update, since JavaScript
cannot distinguish TypeScript public/private fields.
Durable-safe native call settings are forwarded, including prepared step
overrides. Native maxRetries defaults to two provider retries; modelRetryPolicy
controls separate activity retries. Retained abortSignal and timeout are rejected.
Headers must not contain committed credentials; trace headers are opt-in.
Prepared context is lossless JSON, not a channel for live dependencies. Native
nullish prepared context follows the installed SDK's fallback behavior.

**JSON wire boundary.** Inputs, outputs, tool arguments, messages and provider
metadata must survive JSON serialization. Use text/base64/URL strings for media,
not live streams, class instances or raw Uint8Array message content. Client-side
native output parsing re-applies schema transforms; composable orchestration
results must remain serializable DTOs. Tool call IDs must fit 128 UTF-8 bytes.

**State lifecycle.** Memory is not cross-process storage. SQLite/file need a
shared durable filesystem for multiple processes on one host; use the bundled
Postgres adapter across hosts. Snapshots are immutable. Postgres exposes explicit
pinned retention/trim, not automatic reachability GC or encryption policies. A file head
lock left by process death fails closed and requires operator recovery. CAS
detects concurrent thread commits, not concurrent external effects. No hidden
thread history survives in a client's process-only cache.
HistoryStore implementations must retain both messages and encoded steps
(`put(key, messages, steps)` / `getSteps(key)`). Immutable snapshots and native
step retention still grow external storage; rollover bounds DTS history, not
database size. Legacy raw-array snapshots have empty step history.
`Limits.maxGenerationBytes` defaults to 512,000 bytes and automatically rolls
owned runs over at committed step boundaries (also honoring `stepsPerGeneration`).
It accounts for serialized activity results and the current inline state; it is
not a hard per-RPC size limit. Use a shared `HistoryStore` for large histories:
rollover alone cannot shrink inline state. With a store configured, tool
activities claim-check outputs larger than
`AgentConfig.toolOutputOffloadThresholdBytes` (default 32,768 serialized UTF-8
bytes). Only a small reference crosses the scheduler; the history-append activity
hydrates the full outcome for model messages, hooks and UI output. Tool-output
snapshots share the history store's retention policy. Large model outputs, tool
inputs, deferred results and inline/subagent outputs are not covered by
tool-activity claim checks.

**Streaming is two channels, not one archive.** Checkpoint status is capped at
7,500 bytes and may drop old details. Gap events require refresh. Live chunks
are now projected only **after** DTS records the canonical model activity result.
The immutable encoded step holds its UI projection; a separate activity publishes
that exact projection under a content-addressed identity. Publication failure
retries publication, not the model, so partial speculative answers cannot mask a
different committed answer. A failed model attempt publishes no chunks.
Bundled brokers deduplicate redelivery of that committed projection, but do not
transactionally commit the snapshot, UI log and scheduler completion together.
Configure a model retry policy for projection retries too; exhausted publication
can fail the run, and a UI log can lag committed work. Already-written legacy UI
logs are not repaired. Recorded model results without a projection marker retain
their original task sequence during replay. Configure
auth and retention; the UI is not an authoritative effect ledger.
InMemoryStreamBroker is unbounded until cleared.
Without a subscriber the UI response emits final text, not live deltas.
Opening a stream selects the run's versioned subscriber. Live migrations across
versions must share one ordered cursor transport; separate unrelated brokers
cannot provide a continuous cross-version token archive.
The native model chunks are assembled/persisted per step before publication,
not guaranteed token-by-token during generation. Reconnect rewinds the complete
message; the browser transport requires fresh UI parser state and stable-ID
replacement, not appending to cached partial messages. The starter's cursor
header is a high-water snapshot at response creation, with replay origin in a
separate header; later high-water marks arrive in transient data chunks.
The generic `await handle.toUIMessageStreamResponse(...)` has the same headers;
a configured custom subscriber must implement `readPage` for authoritative
high-water and retention metadata. A cursor is not proof a browser rendered it.
Redis event trim retains dedup/sequence metadata; apps must reclaim whole
expired instance key groups separately.

**Versioning boundary.** Ship old version configs to drain them. Migration is
only at parked approval/deferred boundaries and does not imply authorization.
Custom owning generators must manage their own rollover; this library does not
magically resume a surrounding application graph after continue-as-new.
Same-name distinct child versions are coalesced, but one name+version cannot
refer to different config objects/contracts. Preflight rejects those conflicts
before mutating the worker. Third-party worker registration failures are not
transactionally rollbackable: fix the worker or create a fresh worker instead
of treating a failed external install as a usable registration. Child DI mappers
must be deterministic; bind tenant/authorization inputs explicitly.

**Concurrency and duplicate start.** Client preflight queries improve errors;
the backend's atomic duplicate-instance rejection is authoritative under races.
Never substitute a backend which silently overwrites existing instances.
Approval decision APIs validate the currently published pending call; application
endpoints must add identity and authorization. `approvePending` requires a token
and shared atomic receipt store; the starter adds authenticated tenant ownership,
reviewer permission, server-derived actor subject and key-bound request deduplication.
Tenant ownership is not a per-subject resource ACL. Its auth provider intentionally fails closed
until integrated. Receipt/event delivery is not a distributed transaction:
retry the same POST for recovery, or implement an application outbox sweep.
Bind UI decisions to `approvalToken`; legacy token-optional `approve` and
`approveToolCall` are deprecated, have no atomic receipt and must not back a
production decision route. Optional `actorSubject` is server-supplied audit
attribution, not authentication; old/CLI receipts can lack it. `runSession` queues submissions by
turnId even while busy. Completion status retains only the latest 32 turn IDs:
waitForTurn can time out if a consumer waits beyond this window. It is not a
permanent turn-result archive, and it does not make independent thread writers safe.
All approval gates in a tool batch share a timeout and upgrade listener. Each
decision updates status and the UI immediately, in arrival order; no tool
effects are scheduled until all gates resolve.

**Termination and purge.** Termination is not compensation or guaranteed
cancellation of an in-flight mutation. Purge does not delete shared stores or
external effects.
