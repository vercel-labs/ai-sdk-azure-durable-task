# Runnable examples and benchmarks

Examples `01` to `08` are standalone programs that `npm run examples` executes in
order. [09_nextjs_route_client.ts](09_nextjs_route_client.ts) is a client-only Node
route factory, exercised by `tests/route-client.test.ts`, not a standalone worker
program, so the runner intentionally selects 01-08. For complete
split hosting, auth integration, shared stores and decisions use the
[Next.js/worker guide](../docs/user-guide.md#reliable-streaming-and-nextjs-usechat). Never start a worker in a Vercel route.

All scripts use a deterministic **real AI SDK provider interface** and execute
real Durable Task SDK state machines. They require no LLM credentials.

```powershell
npm install
npm run examples
npm run examples:emulator
```

The second command runs offline; the third uses `127.0.0.1:18080` and the isolated
`vercel-ai` task hub. Each script can be run independently:

```powershell
node --import tsx examples\03_support_hitl_agent.ts --in-memory
node --import tsx examples\03_support_hitl_agent.ts --endpoint 127.0.0.1:18080 --taskhub vercel-ai
```

| Script | Concept | Asserted result |
|---|---|---|
| `01_hello_agent.ts` | attachDurability, native structured output, typed worker deps | cust-42, Enterprise-Gold |
| `02_calculator_tools.ts` | two durable quotes, pure zero-RPC formatting, chunked whenAll | 1.1, 1.28, $1250.50 |
| `03_support_hitl_agent.ts` | predicate approval, reconnect handle, cursor stream | only issues $350 after approval |
| `04_multi_agent_graph.ts` | native generator graph, durableGenerateText, child agent | researched article plus verification activity |
| `05_vacation_booking.ts` | three parallel tools, isolated retry, idempotent start/effect key | three ledger entries; car attempted twice |
| `06_multi_turn_conversation_store.ts` | SQLite pointer history, ten queued session turns, continueAsNew | 20 hydrated messages, generation 2 |
| `07_versioning_and_migration.ts` | old-version drain, live migration, fresh authorization | v1 $200, v2 $275 |
| `08_two_process_crash_recovery.ts` | abrupt child-process death and replacement | same run, different PIDs, prepare once on A/release once on B |

Example 08 offline replaces real executor workers against the same in-memory
backend **within one process**. Emulator mode actually forks A, kills it after a
persisted approval boundary, sends an approval with zero workers, forks B, and
checks execution PIDs and once-only committed effects. It is not a proof that an
uncommitted side effect can never repeat. The parent cleans up only its own PIDs.
Example 06 chooses a fresh conversation ID per invocation, so rerunning it does
not try to append to a previously closed session retained by the emulator.

## Docker emulator

Use an existing emulator if already running. For a new local instance:

```powershell
docker run -d --name vercel-ai-dts -e DTS_USE_DYNAMIC_TASK_HUBS=true -p 18080:8080 -p 18082:8082 mcr.microsoft.com/dts/dts-emulator:latest
```

Dashboard:
`http://localhost:18082/subscriptions/local/schedulers/emulator/taskhubs/vercel-ai/orchestrations`.
Workers use generated work-item filters and anonymous HTTP only for the local
emulator. For hosted DTS, use the Azure-managed builders with an HTTPS endpoint,
task hub and TokenCredential; do not use the anonymous example adapter.

## One-click F5

Open the repo root in VS Code, run `npm install` once, then choose any of the
sixteen example profiles in Run and Debug. Eight are offline and eight target
the emulator/task hub above. Set breakpoints in examples and `src/`; `tsx` exposes
TypeScript source maps. The crash profile auto-attaches child processes.
Additional profiles cover the three blog demos, benchmark, active file and
Vitest. Tasks expose strict typecheck, build and both example sweeps.

## Companion demos

```powershell
node --import tsx docs\blog\examples\crash_demo.ts --in-memory
node --import tsx docs\blog\examples\crash_demo.ts --endpoint 127.0.0.1:18080
node --import tsx docs\blog\examples\dts_anatomy.ts
node --import tsx docs\blog\examples\vercel_ai_primitives_demo.ts
npm run benchmark
```

The anatomy demo prints actual protobuf history from the offline executor.
The primitives demo shows a native AI SDK loop and middleware without durability.
Benchmark counts are **3, 6, 10, 50, 100** for independent conversations, tool
loops and long-lived sessions. The full inline/SQLite x rollover off/on matrix
asserts complete transcript hashes and reports external SQLite storage.
Results are actual protobuf byte
counts and observed timings, written to `benchmarks/BENCHMARK-RESULTS.json` and
`BENCHMARK-SUMMARY.md`. Numbers vary; none are borrowed from the Python project.
