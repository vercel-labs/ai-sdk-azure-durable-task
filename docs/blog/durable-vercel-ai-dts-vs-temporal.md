# Durable Vercel AI on DTS, Temporal TypeScript and Vercel Workflow

I wanted to compare execution models without accidentally publishing
a performance contest I had not run.
This article therefore has two separate halves:
an architectural comparison based on official documentation,
and a local benchmark of this adapter's own state-plane choices.
There are no measured Temporal or Vercel Workflow timings here.

The package extends the Vercel AI SDK with Durable Task execution.
The 60-run table is a historical local experiment, not a fresh measurement of
today's package defaults. The
[benchmark summary](../../benchmarks/BENCHMARK-SUMMARY.md) retains the run details.

## 1. First compare where nondeterminism lives

All three approaches distinguish coordination from effectful work.
The interesting question is how that distinction is expressed and enforced.

| Concern | This DTS adapter | Temporal TypeScript | Vercel Workflow |
|---|---|---|---|
| Coordination authoring | Explicit `async function*` yielding DTS Tasks | Workflow functions and SDK-provided deterministic environment | Workflow functions with `"use workflow"` |
| I/O boundary | Model/tool activities on Node workers | Activities; AI SDK plugin wraps model calls | Step functions with `"use step"` |
| Runtime integration | Ordinary Node/TypeScript, explicit stepper | Workflow-safe imports plus worker setup | Directive-aware build/runtime integration |
| AI SDK integration | This `DurableTaskAgent` package | Official docs describe `@temporalio/ai-sdk` in public preview | AI SDK 7 `@ai-sdk/workflow` supplies first-party `WorkflowAgent` and `WorkflowChatTransport` |
| Deployment decision | DTS service/task hub plus own workers | Temporal service/cloud plus workers | Choose a supported Workflow deployment/backend |
| Determinism responsibility | Explicit application discipline outside guarded seams | Follow Workflow sandbox/rules | Follow Workflow sandbox/directive rules |

I checked the current official sources while writing:
[Temporal TypeScript](https://docs.temporal.io/develop/typescript),
[Temporal AI SDK integration](https://docs.temporal.io/develop/typescript/integrations/ai-sdk),
and [Workflow functions and steps](https://workflow-sdk.dev/docs/foundations/workflows-and-steps).
These are living documents; verify versions before making a deployment choice.
In particular, "Temporal has no native AI SDK integration" is not accurate.
Its documented integration supplies `AiSdkPlugin` and workflow-safe helpers.

## 2. A .NET lens helps, but does not flatten the differences

My .NET baseline is `Microsoft.Extensions.AI` for the AI pipeline
and `Microsoft.DurableTask` for activity receipts, timers and orchestration.
This adapter uses the same conceptual split with different JavaScript mechanics.
It is not a Node port of the .NET synchronization context.

```text
AI protocol: model messages, schemas, tools, structured outputs
Execution:   schedule, retry, wait, replay, continue as new
State plane: transcript snapshots, execution log, UI projection
```

A durable runtime can own execution without owning every transcript byte.
A transcript database can retain conversation without driving retries.
An HTTP response stream can show tokens without committing each token.
I evaluate these planes separately rather than asking which library has
the longest feature checklist.

## 3. What I specifically chose for this adapter

The model worker executes native SDK one-step generation.
The generator receives unresolved tool-call descriptors.
It gates effects, fans out per-tool activities and appends native results.
Both turnkey handles and composable workflow entry points are public.

```ts
// API comparison excerpt; config, worker, client and ctx are application-owned.
const agent = new DurableAgent(config);
agent.register(worker);
const handle = await agent.client(client).start("Book Kyoto");
const result = await handle.waitForResult();

// Inside an existing DTS async-generator orchestration:
const nested = yield* agent.runInOrchestration(ctx, "Research Kyoto");
```

`DurableTaskAgent` is the canonical class name; `DurableAgent` is its deprecated
alias. `defineDurableTaskAgent` provides dependency inference, with
`defineDurableAgent` retained as the corresponding legacy alias.
The adapter accepts AI SDK 6 and 7. A step's approval gates listen concurrently,
but the tool batch waits until every gate resolves.

This explicit approach makes worker/replay ownership easy to inspect.
It also places a real obligation on application authors:
orchestrator-inline code must remain pure.
A throwing dependency proxy is useful, but it is not a JavaScript sandbox.

## 4. What I would ask before selecting a runtime

Do I already operate DTS or Temporal?
Do I want directive-based integration in my application build?
Who owns worker capacity and deployments?
Which team will debug event history at 3 AM?
How will old code versions drain?
What are my authorization, payload-retention and data-residency requirements?

Approval waits, child workflows, timers and retries are not unique selling claims.
Their exact semantics, tooling and supported deployment combinations matter.
Read the current runtime documentation and exercise your failure modes.
Do not infer a competitor's limitation from this adapter's API choices.

## 5. The benchmark question is narrower

I asked:
what happens to actual DTS protobuf history when I repeatedly carry
an ever-growing conversation inline?
And what changes when I independently enable external history and rollover?

The matrix is:

```text
                 rollover off       rollover on
inline messages  baseline           bound generation length
SQLite pointer   bound payload      bound payload + generation
```

Counts are 3, 6, 10, 50 and 100.
Scenarios are independent conversation turns,
one multi-step tool loop, and one long-lived queued session.
Five counts times three scenarios times four modes equals 60 runs.
Every four-way comparison checks the complete hydrated transcript SHA-256.
A matching message count alone would miss dropped or altered content.

## 6. What runs, and what is measured

The benchmark uses real DTS JS 0.4 executors and actual `pb.HistoryEvent`.
It measures `serializeBinary().byteLength`, not JSON character count.
The provider is a scripted native AI SDK model.
Recorded environment: Node v22.15.0.
Rollover-on uses ten model steps or ten session turns per generation.
Independent terminal runs do not roll over; those cells are a control.

| Column | Meaning |
|---|---|
| Total history B | Sum across all retained generations |
| Peak generation B | Largest single generation |
| External SQLite B | Closed/checkpointed DB plus remaining WAL/SHM files |
| First/last model input B | Scheduled model activity payload, not hydrated provider prompt |
| Generations | Aggregate generations for that scenario |
| ms | Local observed wall time, not provider or hosted latency |

The exact runner and raw output are
[`run_history_scaling_benchmark.ts`](../../benchmarks/run_history_scaling_benchmark.ts)
and [`BENCHMARK-RESULTS.json`](../../benchmarks/BENCHMARK-RESULTS.json).

```powershell
npm run benchmark
```

The command regenerates the result files.
Run it deliberately, on a quiet machine, if you intend to compare timings.
Keep new measurements separate from the historical results below.
The current engine also has a byte-based rollover trigger, so reproducing an
older count-only configuration requires checking the runner's limits explicitly.

## 7. Full measured table: all 60 cases

The following rows reproduce
[`BENCHMARK-SUMMARY.md`](../../benchmarks/BENCHMARK-SUMMARY.md).
Bytes are integers; ms are observed values.
Minor differences in independent-turn rollover control cells reflect
serialized identities/metadata, not a special optimization.

| Scenario | Count | Mode | Total history B | Peak generation B | External SQLite B | First/last model input B | Generations | ms |
|---|---:|---|---:|---:|---:|---|---:|---:|
| turns | 3 | inline/rollover-off | 87614 | 38036 | 0 | 1242/3450 | 3 | 85.6 |
| turns | 3 | inline/rollover-on | 87608 | 38034 | 0 | 1242/3450 | 3 | 17.07 |
| turns | 3 | sqlite/rollover-off | 24846 | 8365 | 49152 | 908/990 | 3 | 25.57 |
| turns | 3 | sqlite/rollover-on | 24840 | 8363 | 49152 | 908/990 | 3 | 30.58 |
| turns | 6 | inline/rollover-off | 254718 | 64536 | 0 | 1242/6762 | 6 | 38.13 |
| turns | 6 | inline/rollover-on | 254711 | 64534 | 0 | 1242/6762 | 6 | 45.12 |
| turns | 6 | sqlite/rollover-off | 49947 | 8366 | 90112 | 908/990 | 6 | 80.7 |
| turns | 6 | sqlite/rollover-on | 49935 | 8364 | 90112 | 908/990 | 6 | 55.83 |
| turns | 10 | inline/rollover-off | 601224 | 99883 | 0 | 1242/11178 | 10 | 53.01 |
| turns | 10 | inline/rollover-on | 601204 | 99881 | 0 | 1242/11178 | 10 | 72.35 |
| turns | 10 | sqlite/rollover-off | 83436 | 8373 | 180224 | 908/990 | 10 | 101.94 |
| turns | 10 | sqlite/rollover-on | 83416 | 8371 | 180224 | 908/990 | 10 | 106.49 |
| turns | 50 | inline/rollover-off | 11852703 | 453825 | 0 | 1242/55419 | 50 | 473.89 |
| turns | 50 | inline/rollover-on | 11852627 | 453823 | 0 | 1242/55419 | 50 | 437.41 |
| turns | 50 | sqlite/rollover-off | 418569 | 8379 | 3039232 | 908/991 | 50 | 486.15 |
| turns | 50 | sqlite/rollover-on | 418494 | 8377 | 3039232 | 908/991 | 50 | 576.03 |
| turns | 100 | inline/rollover-off | 45825359 | 896244 | 0 | 1242/110719 | 100 | 1546.89 |
| turns | 100 | inline/rollover-on | 45825179 | 896242 | 0 | 1242/110719 | 100 | 1377.37 |
| turns | 100 | sqlite/rollover-off | 837718 | 8386 | 11595776 | 908/991 | 100 | 1230.41 |
| turns | 100 | sqlite/rollover-on | 837512 | 8383 | 11595776 | 908/991 | 100 | 1195.12 |
| steps | 3 | inline/rollover-off | 156826 | 156826 | 0 | 1242/12180 | 1 | 26.23 |
| steps | 3 | inline/rollover-on | 156824 | 156824 | 0 | 1242/12180 | 1 | 24.18 |
| steps | 3 | sqlite/rollover-off | 21451 | 21451 | 77824 | 908/1242 | 1 | 28.77 |
| steps | 3 | sqlite/rollover-on | 21450 | 21450 | 77824 | 908/1242 | 1 | 23.17 |
| steps | 6 | inline/rollover-off | 475249 | 475249 | 0 | 1242/23098 | 1 | 48.45 |
| steps | 6 | inline/rollover-on | 475247 | 475247 | 0 | 1242/23098 | 1 | 42.72 |
| steps | 6 | sqlite/rollover-off | 40795 | 40795 | 196608 | 908/1555 | 1 | 46.72 |
| steps | 6 | sqlite/rollover-on | 40793 | 40793 | 196608 | 908/1555 | 1 | 50 |
| steps | 10 | inline/rollover-off | 1165039 | 1165039 | 0 | 1242/37357 | 1 | 99.6 |
| steps | 10 | inline/rollover-on | 1202513 | 1008420 | 0 | 1242/37357 | 2 | 111.78 |
| steps | 10 | sqlite/rollover-off | 69164 | 69164 | 454656 | 908/1674 | 1 | 99.27 |
| steps | 10 | sqlite/rollover-on | 70951 | 64213 | 454656 | 908/1674 | 2 | 84.94 |
| steps | 50 | inline/rollover-off | 24678728 | 24678728 | 0 | 1242/179726 | 1 | 4165.02 |
| steps | 50 | inline/rollover-on | 25221973 | 8707893 | 0 | 1242/179726 | 6 | 1969.57 |
| steps | 50 | sqlite/rollover-off | 354752 | 354752 | 9310208 | 908/1683 | 1 | 1054.53 |
| steps | 50 | sqlite/rollover-on | 363663 | 73181 | 9310208 | 908/1683 | 6 | 646.48 |
| steps | 100 | inline/rollover-off | 96569422 | 96569422 | 0 | 1242/357690 | 1 | 29211.79 |
| steps | 100 | inline/rollover-on | 98545520 | 18329893 | 0 | 1242/357691 | 11 | 6787.51 |
| steps | 100 | sqlite/rollover-off | 714557 | 714557 | 36397056 | 908/1697 | 1 | 3640.73 |
| steps | 100 | sqlite/rollover-on | 732237 | 73732 | 36401152 | 908/1698 | 11 | 1907.13 |
| session | 3 | inline/rollover-off | 129002 | 129002 | 0 | 1337/11190 | 1 | 11.98 |
| session | 3 | inline/rollover-on | 129000 | 129000 | 0 | 1337/11190 | 1 | 22.36 |
| session | 3 | sqlite/rollover-off | 32054 | 32054 | 65536 | 1003/3263 | 1 | 30.69 |
| session | 3 | sqlite/rollover-on | 32052 | 32052 | 65536 | 1003/3263 | 1 | 24.14 |
| session | 6 | inline/rollover-off | 459563 | 459563 | 0 | 1337/24843 | 1 | 60.03 |
| session | 6 | inline/rollover-on | 459561 | 459561 | 0 | 1337/24843 | 1 | 49.3 |
| session | 6 | sqlite/rollover-off | 83300 | 83300 | 176128 | 1003/5402 | 1 | 56.86 |
| session | 6 | sqlite/rollover-on | 83298 | 83298 | 176128 | 1003/5402 | 1 | 58.16 |
| session | 10 | inline/rollover-off | 1194558 | 1194558 | 0 | 1337/40515 | 1 | 137.99 |
| session | 10 | inline/rollover-on | 1194556 | 1194556 | 0 | 1337/40515 | 1 | 153.51 |
| session | 10 | sqlite/rollover-off | 161734 | 161734 | 434176 | 1003/5722 | 1 | 129.78 |
| session | 10 | sqlite/rollover-on | 161732 | 161732 | 434176 | 1003/5722 | 1 | 137.79 |
| session | 50 | inline/rollover-off | 26601628 | 26601628 | 0 | 1337/196091 | 1 | 6392.1 |
| session | 50 | inline/rollover-on | 27062647 | 9732017 | 0 | 1337/196091 | 5 | 2178.96 |
| session | 50 | sqlite/rollover-off | 1117965 | 1117965 | 9752576 | 1003/7539 | 1 | 3970.82 |
| session | 50 | sqlite/rollover-on | 1195535 | 265385 | 9752576 | 1003/7539 | 5 | 1212.69 |
| session | 100 | inline/rollover-off | 104169997 | 104169997 | 0 | 1337/388292 | 1 | 36441.7 |
| session | 100 | inline/rollover-on | 106191866 | 20279467 | 0 | 1337/388292 | 10 | 7772.43 |
| session | 100 | sqlite/rollover-off | 2389273 | 2389273 | 38715392 | 1003/7540 | 1 | 22660.07 |
| session | 100 | sqlite/rollover-on | 2683481 | 291236 | 38715392 | 1003/7540 | 10 | 2971.71 |

## 8. What the independent-turn control tells me

At 100 independent turns, inline/off cumulative history is 45,825,359 B.
SQLite/off is 837,718 B.
The inline model activity input grows from 1,242 to 110,719 B.
The pointer activity input grows from 908 to 991 B.
That is scheduled input size, not provider context size.

Each terminal call is its own orchestration, so rollover does not help it.
The total generation count is 100, not one long execution with 100 rollovers.
This control is why I do not credit rollover for every improvement in the table.
The transcript still grows externally: SQLite/off uses 11,595,776 B.

## 9. What the one-run loop tells me

At 100 steps, inline/off retains 96,569,422 B in one generation.
Pointer/off lowers that to 714,557 B.
Pointer/on has a peak generation of 73,732 B across eleven generations.
The final text-producing model step also counts;
the scenario count is not a promise that there are exactly N provider calls.

Rollover can slightly increase cumulative history while lowering peak replay.
Pointer/on total is 732,237 B, greater than pointer/off.
That is not a contradiction.
Generation input/metadata adds bytes while the largest replay window shrinks.
This is why I report both total and peak rather than choosing the flattering one.

## 10. What the long-lived session tells me

At 100 session turns, pointer/off peak is 2,389,273 B.
Pointer/on peak is 291,236 B over ten generations.
Its total is 2,683,481 B.
The external database remains 38,715,392 B.
Unread queued user events survive safe-boundary rollover.

This scenario includes session operational state in model activity inputs.
Its pointer payloads are not perfectly constant;
the bounded completion window explains part of their shape.
I do not generalize a compact `__history_ref__` into
"every field in every task payload is O(1) forever."
The actual measured columns are more useful than that slogan.

## 11. Why repeated inline prefixes become expensive

If a new turn adds roughly B bytes,
resending all previous turns produces a sum proportional to
`B * (1 + 2 + ... + K)`.
That is quadratic cumulative payload growth.
The real table also includes protocol data, output, steps and metadata,
so the simple equation is an explanation, not an exact byte predictor.

A reference moves the repeated transcript bytes out of the scheduler plane.
Immutable snapshots can still produce substantial external growth.
A production store might use chunking, compaction or retention,
but those are additional designs, not claims implemented by these fixtures.

The current package also protects the tool-activity completion boundary.
With a history store, outputs above `toolOutputOffloadThresholdBytes`
(32,768 bytes by default) return a `__tool_output_ref__`; the history-append
activity rehydrates the full outcome. Separately, `Limits.maxGenerationBytes`
defaults to 512,000 bytes and can roll an owned run over before its configured
step/turn count is reached. It checks accumulated boundary results and run
state, not the model's context window. These protections are not additional
measured speedups in the historical table.

Production hosts can supply PostgreSQL and Redis clients through structural
`PgPoolLike` and `RedisClientLike` interfaces. The SDK does not require `pg`,
`redis`, Next.js or `@ai-sdk/mcp`; MCP uses a caller-supplied `MCPClientLike`
factory. That keeps runtime selection separate from application driver choice.

## 12. The measurements I will not infer

I did not measure hosted DTS throughput or cross-region behavior.
I did not measure Temporal or Workflow performance.
I did not measure real-model response time, quality or token cost.
I did not test an external MCP service or a distributed live broker in this
historical benchmark. Separate local tests exercise Postgres/
Redis contracts and HTTP integration; they do not change this table or
provide hosted/performance evidence.
One local wall-time sample per case is not a statistical latency distribution.

The useful conclusion is narrower:
conversation placement and replay-generation length are independent controls.
Complete transcript equality matters.
Actual serialized boundary bytes are worth measuring.
External storage belongs in the cost discussion.

## 13. Choosing with an honest trade-off sheet

If my team already operates DTS and wants explicit Node worker boundaries,
this adapter is a useful experiment with native AI SDK semantics.
If my team operates Temporal, I would evaluate its documented AI SDK integration,
versioning tools and operational model directly.
If directive-based authoring fits the app/deployment stack,
I would evaluate Workflow's current runtime and backend support directly.

I would run the same booking, approval, migration and crash experiments
on the candidate system before choosing.
The [tutorial](getting-started-durable-vercel-ai.md) supplies our local versions.
The [debugging guide](debugging-durable-agents.md) names what to inspect.
The [presentation](../presentation/durable-vercel-ai-dts.html)
contains the measured 100-count slices and a full 60-row appendix.

I care less about winning a benchmark slide
than about knowing what will happen after a tool commits and a worker dies.
