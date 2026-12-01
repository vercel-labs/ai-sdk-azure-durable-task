# Durable Vercel AI SDK on Azure Durable Task Scheduler: a hands-on tutorial

*Part 2 of [Durable Vercel AI on DTS](README.md).*

I prefer proving control flow before adding provider credentials, cloud identity,
or a real booking API. The eight examples use scripted native AI SDK models.
They exercise the SDK's real schema/tool loop and DTS's real executors without
charging for model calls.

I will start offline, move the same registration to the local DTS emulator,
and show the hosted connection boundary.
These are different levels of evidence.
An offline pass is not a cloud deployment test.

## 1. Use the repository baseline

The examples below use the locked AI SDK 6 installation and DTS JS/azuremanaged
0.4.0. The package also accepts AI SDK 7 through its sole peer dependency,
`ai: >=6.0.303 <8.0.0`.
Node 22.15 or later is required for the built-in experimental `node:sqlite`.
Run from the repository root in PowerShell:

```powershell
node --version
npm --version
```

Dependencies install from the default public npm registry; no `.npmrc` or
registry configuration is required.

```powershell
npm ci
npm run typecheck
npm run build
```

This is a source-repository tutorial. Examples import source; consumers use the
built exports. For package installation, start with the
[Getting Started Guide](../getting-started.md).

New applications should use `DurableTaskAgent` or `defineDurableTaskAgent`.
The `DurableAgent` and `defineDurableAgent` names in existing examples are
deprecated aliases for those same implementations.
The SDK's runtime dependencies are only the two Durable Task packages and
`@opentelemetry/api`; install model providers and UI bindings in the application.
The Next.js/worker starter is in `vercel-ai-durabletask-samples/apps`, not an
SDK workspace. Its app dependencies do not become SDK dependencies.

## 2. Run the smallest complete example

```powershell
node --import tsx examples\01_hello_agent.ts --in-memory
```

[Example 01](../../examples/01_hello_agent.ts) combines:

| Piece | Why it matters |
|---|---|
| Native `Output.object` | Runtime validation and inferred result type |
| Native model contract | The real AI SDK processes responses |
| Serializable `depsInput` | Only a customer identifier crosses DTS |
| Worker dependency factory | Live objects are constructed at execution time |

It asks for a customer tier and asserts:

```json
{"customerId":"cust-42","tier":"Enterprise-Gold"}
```

The output also includes a fresh orchestration ID.
Do not compare that ID with a hardcoded tutorial value.
In .NET terms, the DTO crosses the wire; a scoped service does not.

## 3. Understand the harness before replacing it

This complete repository-local script can be placed in a root-level `.ts` file:

<!-- runnable: tutorial-hello -->
```ts
import assert from "node:assert/strict";
import { DurableAgent } from "./src/index.js";
import { createInMemoryHarness } from "./src/testing/index.js";
import { scriptedModel, text } from "./src/testing/index.js";

const agent = new DurableAgent({
  name: "tutorial_hello",
  model: scriptedModel(() => text("Hello from a recorded model turn")),
});
const h = createInMemoryHarness();
agent.register(h.worker);
await h.worker.start();
try {
  const result = await agent.client(h.client).run("Hello");
  assert.equal(result.text, "Hello from a recorded model turn");
  console.log(result.instanceId, result.output);
} finally {
  await h.close();
}
```

Run it with `node --import tsx <filename>.ts`.
Register before starting the worker.
The harness uses the SDK's `Registry`, `OrchestrationExecutor`, and
`ActivityExecutor`; it does not fake the agent loop.
Its backend is still memory in one process. Closing it discards that memory.

I have swapped the worker host's backend, not replaced the orchestration with
a unit-test stub.

## 4. Choose the tool's execution location

```powershell
node --import tsx examples\02_calculator_tools.ts --in-memory
```

[Example 02](../../examples/02_calculator_tools.ts) requests two exchange quotes
and one formatter with `maxConcurrency: 2`.
Quotes use the default durable activity policy.
The formatter uses:

```ts
new ToolPolicy({
  execution: ToolExecution.LOCAL,
  localMode: LocalToolMode.ORCHESTRATOR_INLINE,
});
```

The asserted output is `1.1, 1.28, $1250.50`.
Offline, it also verifies no `__tool__format` activity exists in real history.
That is what zero RPC means.
It does not make arbitrary async helpers replay-safe.

Use `ACTIVITY_INLINE` for a worker helper without a configured retry policy,
or `DURABLE` for a separately retryable operation.
Even an activity with no configured retry may be redelivered after process death.
Never read live dependencies from orchestrator-inline code.

## 5. Park at a human gate

```powershell
node --import tsx examples\03_support_hitl_agent.ts --in-memory
```

[Example 03](../../examples/03_support_hitl_agent.ts) proposes a $350 credit.
Its native `needsApproval: ({ amount }) => amount > 100` predicate parks the run.
The final answer is `Ticket closed: Issued $350`.
Checkpoint inspection includes `approval_resolved`.

In an application endpoint, bind the displayed gate:

```ts
const pending = await handle.waitForApprovalOrCompletion();
if ("toolCallId" in pending && pending.kind === "approval") {
  // Authenticate and authorize the caller before reaching this point.
  await handle.approve(pending.toolCallId, true, {
    approvalToken: pending.approvalToken,
  });
}
```

For a deferred tool, use `resolveDeferredCall(id, result, { approvalToken })`.
The token rejects stale correlation; it does not identify the human.
Overrides are raw input and are schema-validated on a worker.
Already-transformed model arguments are not transformed a second time.
Agent-level `toolApproval` supports a boolean, predicate or per-tool map.
Unlisted tools still use their own `needsApproval`. If a step opens several
gates, all event waits are armed together and decisions may resolve out of order.
The engine waits for the entire batch before executing any protected effects.
Set `approvalTimeoutMs` to change the default 24-hour batch timeout.

## 6. Compose instead of nesting opaque promises

```powershell
node --import tsx examples\04_multi_agent_graph.ts --in-memory
```

[Example 04](../../examples/04_multi_agent_graph.ts) registers a writer,
a researcher exposed by `asTool()`, and a verification activity.
Inside its orchestration:

```ts
const article = yield* durableGenerateText(ctx, {
  agent: writer,
  prompt: "Write an article",
});
return yield ctx.callActivity("pipeline__verify", article.text);
```

`yield*` delegates to the durable generator.
It is not `await generateText(...)` inside replay.
The researcher is a child orchestration with its own history.
The serialized result includes `(verified)`.

This is the same architectural seam as composing activities/child orchestrations
with `TaskOrchestrationContext`, not merely calling C# delegates.
Register all components before starting the worker.

## 7. Watch one sibling retry

```powershell
node --import tsx examples\05_vacation_booking.ts --in-memory
```

[Example 05](../../examples/05_vacation_booking.ts) asserts:

```text
Trip confirmed: FLIGHT-Kyoto, HOTEL-Kyoto, CAR-Kyoto
ledger=3, carAttempts=2
```

The first car attempt fails before its effect.
The retry does not rerun flight or hotel.
A second start reuses the same completed instance.
A real mutation API must atomically enforce `durable.idempotencyKey`;
the example's map is only a teaching ledger.

The [animator](../presentation/vacation-booking-walkthrough.html) shows the
join, retry, and ledger. It is explanatory, not connected to the emulator.

## 8. Queue a conversation across generations

```powershell
node --import tsx examples\06_multi_turn_conversation_store.ts --in-memory
```

[Example 06](../../examples/06_multi_turn_conversation_store.ts) creates a
temporary SQLite store and sends ten turns rapidly.
`maxTurnsPerGeneration: 4` forces rollover while later messages are queued.
It asserts 20 hydrated messages, `generation === 2`, and:

```text
Turn 10: Fact #10
```

The instance stays the same; execution generations change.
`continueAsNew(state, true)` retains unread events.
Pointer mode carries immutable transcript and step references through DTS.
It does not truncate the model conversation.

There are two additional payload protections to configure. With a history store,
tool activity outputs larger than 32,768 bytes are offloaded before their gRPC
completion and returned as `__tool_output_ref__` references. The history-append
activity rehydrates them. `Limits.maxGenerationBytes` defaults to 512,000 bytes
and triggers rollover when accumulated boundary results or run state reach it,
even before a configured step limit. Session rollover happens between turns.

Keep application storage longer than this temporary example does.
Use a new instance for a closed session.
Session dependency input is fixed at creation.
Serialize separate writers to a shared thread: CAS detects head conflicts,
but cannot undo external effects.

## 9. Drain one version, migrate another

```powershell
node --import tsx examples\07_versioning_and_migration.ts --in-memory
```

[Example 07](../../examples/07_versioning_and_migration.ts) starts two v1 payouts.
One drains under its retained contract.
The other upgrades at a gate through a registered migration:

```text
[v1] payout-v1:$200 -> [v2] payout-v2:$275
```

The example waits for the replacement generation before approving.
In a UI, fetch the fresh pending gate and submit its new token.
Do not reuse authorization for $200 as authorization for $275.
Retain complete historical configurations until old runs drain.

## 10. Move to a real local scheduler

Reuse an existing emulator when possible.
For a new instance:

```powershell
docker run -d --name vercel-ai-dts -e DTS_USE_DYNAMIC_TASK_HUBS=true -p 18080:8080 -p 18082:8082 mcr.microsoft.com/dts/dts-emulator:latest
```

Use `127.0.0.1:18080`, task hub `vercel-ai`.
The [runtime helper](../../examples/common.ts) normalizes local HTTP, uses
anonymous credentials, registers work-item filters, and starts the Azure-managed
client/worker builders. Anonymous HTTP is an emulator convenience only.

```powershell
node --import tsx examples\01_hello_agent.ts --endpoint 127.0.0.1:18080 --taskhub vercel-ai
npm run examples:emulator
```

Open the local
[task-hub dashboard](http://localhost:18082/subscriptions/local/schedulers/emulator/taskhubs/vercel-ai/orchestrations)
and select the printed instance ID.

## 11. Run actual process-death recovery

```powershell
node --import tsx examples\08_two_process_crash_recovery.ts --endpoint 127.0.0.1:18080 --taskhub vercel-ai
```

[Example 08](../../examples/08_two_process_crash_recovery.ts) prints the
interrupted ID, A's PID, and `workers: 0`, then the resumed ID and B's new PID.
Its assertions cover once-only **committed** actions in this scenario.

Offline mode replaces workers within one process.
Only emulator mode forks and abruptly terminates a worker.
Neither removes the effect-before-commit ambiguity for external mutations.

## 12. Hosted Azure DTS: replace the connection

This is an integration sketch, not hosted acceptance evidence.
Install the Azure identity package in the consuming application:

```powershell
npm install @azure/identity
```

Supply your existing HTTPS endpoint, task hub, identity, and DTS data-plane
permissions. With a previously declared `agent`:

```ts
import { DefaultAzureCredential } from "@azure/identity";
import {
  DurableTaskAzureManagedClientBuilder,
  DurableTaskAzureManagedWorkerBuilder,
} from "@microsoft/durabletask-js-azuremanaged";

const credential = new DefaultAzureCredential();
const endpoint = process.env.DTS_ENDPOINT;
if (!endpoint || !endpoint.startsWith("https://")) {
  throw new Error("DTS_ENDPOINT must be the hosted HTTPS scheduler endpoint");
}
const taskhub = "vercel-ai";
const builder = new DurableTaskAzureManagedWorkerBuilder()
  .endpoint(endpoint, taskhub, credential);
agent.register(builder);
const worker = builder.useWorkItemFilters().build();
const client = new DurableTaskAzureManagedClientBuilder()
  .endpoint(endpoint, taskhub, credential)
  .build();
await worker.start();
try {
  console.log((await agent.client(client).run("Hello")).output);
} finally {
  await worker.stop();
  await client.stop();
}
```

Use managed identity in deployment and suitable developer credentials locally.
Do not commit tokens in headers or run state.
Use shared production history/stream infrastructure across hosts.
Do not add identity dependencies merely to run offline examples.

## 13. Verify the level you intended to exercise

```powershell
npm run typecheck
npm run check:package
$env:DTS_EMULATOR = "127.0.0.1:18080"
$env:DTS_TASKHUB = "vercel-ai"
npm test
```

Without `DTS_EMULATOR`, emulator tests intentionally opt out.
`npm run test:emulator` requests the emulator and fails if unavailable.
There is no memory fallback.
The [verification record](../verification.md) distinguishes observed results
from new-environment claims.

For F5, choose an `Offline` profile and then its `DTS vercel-ai` counterpart
in [launch.json](../../.vscode/launch.json).
The crash profile auto-attaches child processes.

I now have separate answers for engine correctness, real scheduler transport,
worker replacement, and hosted application configuration.
That is more useful than one enormous "agent works" checkbox.

For a web application, follow the
[route factory](../../examples/09_nextjs_route_client.ts) for the authenticated
Node boundary and the [useChat guide](../user-guide.md#reliable-streaming-and-nextjs-usechat)
for the complete session/SSE contract. The browser imports `/transport`, Node
routes import `/client`, and the long-lived process imports `/worker`.
Supply your own `PgPoolLike`, `RedisClientLike` and MCP client factory if needed;
the SDK does not install `pg`, `redis` or `@ai-sdk/mcp`.

**Next:** [what the native AI SDK actually builds](vercel-ai-internals.md).
