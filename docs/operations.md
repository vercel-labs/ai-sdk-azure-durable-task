# Operating durable Vercel AI agents

The Node web process is a DTS client. The separately supervised worker performs
model/tool I/O; a route timeout/browser abort only ends a reader. Neither implies
run cancellation or rollback. Hosted Azure acceptance is a separate opt-in lane,
not established by local emulator success. See [verification](verification.md).

## Locate a run before acting

Keep the application tenant, instanceId, deployment/version, generation and step
in structured logs. Start with `sdk.getOrchestrationState(instanceId, true)`:
inspect `runtimeStatus`, `failureDetails`, input/output version and bounded custom
status. The client handle `customStatus()` deliberately raises failures; query the
SDK state directly for a failed run. A preview is not the full ledger/input.

```ts
const state = await sdk.getOrchestrationState(instanceId, true);
console.log(state?.runtimeStatus, state?.failureDetails);
const handle = client.reconnect(instanceId);
const decision = await handle.pendingDecision(); // shared DecisionStore, authorized UI only
```

Do not log prompts, tool inputs, credentials, trace baggage or full decision
payloads by default. Correlate by IDs; retrieve sensitive details only through
authorized tooling. Status/Redis retention is not DTS history retention.

## Four failure classes

| Observation | Interpretation | Action |
|---|---|---|
| Parked gate + token | Human decision outstanding | Authorize reviewer, retrieve full input, POST exact token |
| Tool error from `NonRetryableToolError` / rejected approval | Business rejection, usually model-visible | Explain outcome; do not retry an invalid operation |
| Activity attempts exhausted / run FAILED | Infrastructure/provider/tool failure | Inspect failure history, connectivity, timeout and external effect receipt |
| Reader timeout/disconnect/retention gap | Web delivery failure, not necessarily run failure | Reconnect/rebuild by stable message ID or load authoritative completion |

Use SDK/DTS monitoring to read orchestration/activity history and sequence IDs.
The deterministic test hub's `getHistoryEvents(id)` returns real protobuf events
for local diagnostics; it is not a hosted history-query facade. Model/tool
request bodies stay inside activity payloads or history-store snapshots.

## Attempts and terminal failure

`experimental_telemetry` is forwarded to **both** native model activity paths,
including configured tracer/functionId/privacy settings. Adapter correlation
metadata adds instance ID, generation and step. Install your OpenTelemetry SDK,
context manager and exporter in worker bootstrap; the adapter does not silently
create an exporter or send telemetry elsewhere. Prefer `recordInputs:false` and
`recordOutputs:false` for sensitive workloads.

```ts
const agent = defineDurableAgent({
  name: "shipping", model,
  experimental_telemetry: { isEnabled: true, functionId: "shipping",
    recordInputs: false, recordOutputs: false },
  onToolAttempt(event) {
    logger.info("tool-attempt", {
      instanceId: event.instanceId, toolName: event.toolName,
      attempt: event.attempt, maxAttempts: event.maxAttempts,
      classification: event.classification, generation: event.generation, step: event.step,
    });
  },
  onRunFailed(event) {
    logger.error("run-failed", { instanceId: event.instanceId, version: event.version });
  },
});
```

These are **worker activity observers**, at least once, not replay-time side
effects or a guaranteed audit outbox. Observer failures surface rather than
being ignored; make hooks bounded/reliable and idempotent. Worker tool attempts
report success, business rejection or infrastructure failure after cleanup.
For exact attempt numbering when `onToolAttempt` is enabled, the orchestration
records each retry attempt/input and durable timer explicitly, honoring attempt,
backoff, predicate and retry-timeout bounds. Successful parallel siblings are not
re-executed. Without that hook, the existing SDK retry path is unchanged.
Pure orchestrator-inline tools do not run a worker attempt hook; choose a worker
execution mode if attempt telemetry is required. `onRunFailed` reports an engine
failure, not an operator termination, worker process crash, or reader abort.

## Trace propagation

An authenticated Node route calls `traceContextFromHeaders(request.headers)` and
passes `traceContext` to `client.start`. Supported version-00 W3C traceparent/
tracestate is validated; malformed data fails explicitly. This serializable
carrier crosses orchestration input, continue-as-new, child orchestration and
activity input. Activities restore a remote parent in the configured OTel context
manager. Model headers carry the context and telemetry metadata correlates the
run; native AI SDK instrumentation owns its spans. `options.durable.traceContext`
is available to tools for downstream propagation. Do not treat trace headers as
identity, forward arbitrary baggage, or claim scheduler-internal spans are traced.

## Retry, restart, compensation

Retry a transient **activity** under its declared policy, not a whole request
blindly. A completed activity boundary replays without repeating its effect.
An activity that committed externally before its DTS completion was persisted
may execute again. Look up the external system's receipt for the stable
idempotency key before deciding to retry or start a new run. Use a new instance
ID for a new business request; reuse a recorded key only for the same request.

Compensation is an application workflow/tool, not a property of retries. If an
approved charge must be reversed, invoke an authorized idempotent refund with
its own receipt, never purge history to pretend the charge did not happen.

```ts
await client.terminate(instanceId, "Operator stopped after upstream outage");
// Poll scheduler state until terminal; running remote mutations may still finish.
await client.purge(instanceId); // rejects an observed nonterminal run
```

The facade maps to SDK `terminateOrchestration` (reason stored as output) and
`purgeOrchestration`. Termination is not guaranteed cooperative cancellation of
an already-running tool/provider, not compensation, and not a recursive child
termination guarantee. Purge removes scheduler metadata, **not** shared history,
decision receipts, Redis data or external effects. Export required audit evidence
and apply application retention policies before purging.

## State retention and decision recovery

Postgres snapshots are immutable JSONB rows; heads use transactional CAS and
foreign keys. Scope every store with explicit namespace and tenant ID; restrict
database roles/networking. `trim({before, protectedKeys})` excludes head targets
and the caller's pinned in-flight/reference keys. Inventory *all* retained run/
version references before trimming. It is not safe to pass an empty protected
list while unheaded active runs still reference old snapshots. No automatic GC
guesses which scheduler generations are safe to delete.

Redis uses per-instance ordered Streams with an atomic sequence/XADD/dedup step,
exact MAXLEN and explicit trim. `readPage` reports gaps even when the log is
empty. Size retention to the reconnect window. Dedup hashes/sequences are retained
separately from event trim so activity redelivery cannot reset ordering; reclaim
whole instance key groups only after runs and browser reconnect windows expire,
under an application-owned retention job. Production Redis needs persistence/HA;
a process-local broker is a test fixture, not failover storage.

Postgres decision records are immutable first-writer-wins submissions plus a
delivery receipt. If recording succeeded and event delivery failed/crashed, retry
the same instance/token: the original decision is redelivered, never replaced.
An app requiring unattended recovery should sweep undelivered receipts and resend
their exact gate-scoped events using its durable outbox job. Tokens do not grant
reviewer permissions; all retries still pass authentication and tenant ownership.

## Deployment, drain and rollback

`createWorker` from `/worker` supplies the reusable health/drain host; the starter
wires DTS credentials and named history/decision/stream probes. `/health` is
liveness, not dependency health. `/ready` checks every configured dependency and
DTS with one 1,500 ms deadline (`readinessTimeoutMs`, maximum 2,000 ms). Errors or
timeouts return only `dependency unavailable`/503. Underlying driver calls may
outlive that deadline; each remains single-flight until it settles. Configure
driver connection/query timeouts as well, and alert on sustained 503s.

The checkpoint-first UI projection is another worker activity. Monitor its
retries separately from model calls: it republishes the committed snapshot
without paying for a new model answer. Model retry policy also bounds projection
attempts. If its retry budget is exhausted, diagnose Redis before deciding to
start a new business run. A previously recorded model result lacking the new
projection marker replays its legacy task sequence; old UI logs are not rewritten.
Do not roll back a run with `__project_model` history to a binary unaware of that
activity/sequence. Keep compatible workers and snapshot retention while draining.

Register current and retained contracts before starting a worker. Same-name
versions share canonical dispatch, but incompatible contracts/migration function
definitions fail preflight. Do not delete retained versions while runs reference
them. Upgrades occur only at parked boundaries, with explicit migrations and a
fresh gate token; a previously approved v1 gate does not authorize v2.

Deploy a compatible replacement first, verify `/ready`, withdraw old readiness,
then SIGTERM/drain the old worker. The starter's SDK drain budget defaults to
30 seconds; align platform termination grace with it. Outstanding work returns
to the scheduler when leases expire; do not assume instant failover.

Rollback to an image that understands **every active version**, not simply the
previous binary. Keep schemas/store namespaces/provider contracts compatible.
Test old-first/new-first registration, parked migration and a true worker
replacement with the exact candidate. If a new version already mutated state,
roll forward or provide an explicit reverse migration/compensation rather than
silently relabeling it v1.
