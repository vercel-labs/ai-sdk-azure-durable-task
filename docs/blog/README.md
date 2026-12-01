# Durable Vercel AI on Azure Durable Task Scheduler: engineering series

I built this series for engineers who want to understand the failure boundaries,
not just copy a successful `generateText` call. It follows the actual
[`ai-sdk-azure-durable-task` implementation](../../src/index.ts): native
AI SDK 6 and 7 models and tools, deterministic DTS generators, worker-side effects,
and explicit conversation storage.

The local evidence uses scripted native provider models, real Durable
Task JS 0.4.0 executors, and the local DTS emulator. Hosted Azure, commercial
providers and external MCP servers require separate integration verification.
The package includes Postgres history/decision adapters and a Redis Streams
broker. The host application supplies their clients. The split Next.js/worker
starter lives in the separate `vercel-ai-durabletask-samples/apps` checkout,
so installing the SDK does not install Next.js or database drivers.

## Read the series

| Part | Article | What I want you to be able to explain afterward |
|---|---|---|
| 1 | [I killed my Vercel AI SDK worker mid-run. It finished anyway.](durable-vercel-ai-with-dts.md) | Client/worker/scheduler roles, two APIs, failover, tools, approval, state and version contracts |
| 2 | [A hands-on tutorial](getting-started-durable-vercel-ai.md) | Repository setup, offline harness, emulator, hosted identity boundary, and all eight examples |
| 3 | [What the Vercel AI SDK actually builds](vercel-ai-internals.md) | Native loops, schemas, prepared steps, output conversion, and why Promise suspension is not durable replay |
| 4 | [Under the hood](under-the-hood.md) | Follow one run through the real modules, wire events, history snapshots and worker dispatch |
| 5 | [Debugging: four questions, four direct checks](debugging-durable-agents.md) | Inspect registrations, manually step executors, read status/gates, and correlate protobuf history |
| 6 | [DTS vs. Temporal TypeScript and Vercel Workflow](durable-vercel-ai-dts-vs-temporal.md) | Separate architectural choices from the measured local 60-run state-scaling experiment |
| 7 | [A C# / .NET engineer's guided tour](codebase-guided-tour-for-csharp-developers.md) | Map Microsoft.Extensions.AI and Microsoft.DurableTask concepts to TypeScript functions and invariants |

The [older workflows comparison URL](durable-vercel-ai-dts-vs-workflows.md)
remains a forwarding article so existing links keep working.

## Run the evidence

Run these commands from the repository root. The scripts require no model API keys:

```powershell
npm ci
npm run typecheck
npm run build
npm run check:package
npm run examples
node --import tsx docs\blog\examples\vercel_ai_primitives_demo.ts
node --import tsx docs\blog\examples\dts_anatomy.ts
```

The three companion scripts have different jobs:

| Script | Evidence |
|---|---|
| [crash_demo.ts](examples/crash_demo.ts) | Delegates to example 08; emulator mode kills one OS worker and starts another |
| [dts_anatomy.ts](examples/dts_anatomy.ts) | Prints real protobuf HistoryEvents, activity order, and checkpoint events |
| [vercel_ai_primitives_demo.ts](examples/vercel_ai_primitives_demo.ts) | Runs the native AI SDK tool loop and middleware without DTS |

For the real process-death scenario:

```powershell
node --import tsx docs\blog\examples\crash_demo.ts --endpoint 127.0.0.1:18080 --taskhub vercel-ai
```

See the [eight-example guide](../../examples/README.md) for emulator startup,
expected outputs, and VS Code F5 profiles.
The [benchmark summary](../../benchmarks/BENCHMARK-SUMMARY.md) and
[raw JSON](../../benchmarks/BENCHMARK-RESULTS.json) are the measurement source;
the articles do not borrow Python benchmark numbers.

## Visual companions

- [Full architecture presentation](../presentation/durable-vercel-ai-dts.html):
  fixed 1600x900 stage, keyboard navigation, speaker notes, diagrams and tables.
- [Vacation-booking animator](../presentation/vacation-booking-walkthrough.html):
  code position, fan-out topology, durable timeline and external ledger.
- SVGs: [native/attached](assets/native-and-attached.svg),
  [execution policies](assets/local-and-durable.svg),
  [committed boundary](assets/completed-boundary.svg),
  [uncommitted window](assets/uncommitted-window.svg).

## The rules I keep visible

Completed activities replay from recorded results. Uncommitted effects may repeat:
downstream systems must atomically enforce the supplied idempotency key.
Inline tools rerun during replay and must be pure.
An approval token correlates a gate; it does not authenticate a person.
Pointer history and generation rollover solve different scaling problems.
SQLite/file stores and the in-memory stream broker are development fixtures,
not distributed production infrastructure.

The [limitations](../limitations.md), [support matrix](../support-matrix.md), and
[verification record](../verification.md) define the narrower guarantees.

Use `DurableTaskAgent` and `defineDurableTaskAgent` for new code.
`DurableAgent` and `defineDurableAgent`, used in some examples, remain
identity-preserving deprecated aliases.
For application setup read the [developer guide](../user-guide.md),
[split-host guide](../user-guide.md#reliable-streaming-and-nextjs-usechat),
[authenticated route example](../../examples/09_nextjs_route_client.ts),
and [operations runbook](../operations.md).

The package has three runtime dependencies: `@microsoft/durabletask-js`,
`@microsoft/durabletask-js-azuremanaged`, and `@opentelemetry/api`.
Its only peer dependency is `ai: >=6.0.303 <8.0.0`.
Postgres, Redis and MCP integrations accept structural TypeScript clients;
the application chooses and owns the corresponding driver packages.

Complete standalone article blocks carry a `runnable` HTML comment.
`npm run check:package` compiles and executes every marked block and checks
relative links throughout the blog, in addition to validating the package.
Other blocks are explicitly contextual excerpts, protocol data or C# analogies.
The deck's last three slides reproduce all 60 benchmark rows.
Press **N** for notes, arrows/Page Up/Page Down to navigate,
and Home/End to jump. The animator adds reset, step selection and autoplay.
