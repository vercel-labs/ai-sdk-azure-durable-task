# Developer experience

Install with `npm ci` from the default public npm registry.
Node >=22.15 is required for built-in SQLite. No LLM keys are needed for examples.

### Define

```ts
import { DurableTaskAgent } from "ai-sdk-azure-durable-task";
import { tool, Output } from "ai";
import { z } from "zod";

const agent = new DurableTaskAgent({
  name: "support",
  model, // native AI SDK model, including wrapLanguageModel middleware
  tools: {
    refund: tool({
      inputSchema: z.object({ amount: z.number() }),
      needsApproval: ({ amount }) => amount > 100,
      execute: async ({ amount }) => refundService.issue(amount),
    }),
  },
  output: Output.object({ schema: z.object({ summary: z.string() }) }),
});
```

### Register and run

```ts
agent.register(worker);
await worker.start();
const api = agent.client(dtsClient);
const handle = await api.start("Refund 350", { instanceId: "refund-001" });
```

### Approve

```ts
const pending = await handle.waitForApprovalOrCompletion();
// Authenticate/authorize the human in your application before raising a decision.
if ("toolCallId" in pending) {
  await handle.approve(pending.toolCallId, true, { approvalToken: pending.approvalToken });
}
const result = await handle.waitForResult();
```

### Tools and dependencies

Native tool options may additionally receive typed worker deps and durable
idempotency metadata through `durableTool`. Use inline mode only for synchronous,
pure math/formatting. Native tools are durable without modification.
`defineDurableTaskAgent({ depsFactory, tools: bind => ({ work: bind(...) }), ... })`
infers `deps` from the factory without repeating its type. A required dependency
input makes client and composable `depsInput` options required at compile time.
It also requires `child.asTool({ depsInput: ... })`; pass a bound JSON input or
a pure `(args, parentContext) => input` mapper. The mapper sees serializable parent
depsInput, effective experimental_context and deterministic durable metadata,
never live worker deps. Child input is recorded before execution.
`depsCleanup` or async/sync disposal owns per-activity dependency cleanup.

### Attach an existing ToolLoopAgent

`attachDurability(nativeAgent, { name })` inherits supported settings from the
agent's public `settings` getter; explicit options win. On AI SDK releases
without the getter, retain native settings when constructing ToolLoopAgent and
pass them explicitly to
`attachDurability(nativeAgent, { name, ...retainedSettings })`; private SDK
settings are not reflected. The inherited or retained configuration supports instructions,
toolChoice, activeTools, providerOptions, prepareStep, outer stopWhen and worker
onStepFinish/onFinish hooks. Callback effects are at least once, not once-only.
Native tool inputs are already transformed; only raw approval overrides are parsed.
Ordinary native temperature/token/sampling/penalty/stop/seed/header settings are
retained and forwarded. prepareStep overrides apply per step (headers included).
Returned experimental_context must be lossless JSON; it flows through native
step DTOs, approval predicates, all tool modes, hooks and subsequent steps.
Attachment/extraction enforce the source tools' dependency requirements too.
Inner maxRetries, abortSignal and timeout are not supported retained settings:
configure modelRetryPolicy and worker/tool cancellation explicitly.

### Compose in your own orchestration

Custom orchestration: `yield* agent.runInOrchestration(ctx, prompt)` composes with
ordinary DTS activities, timers, events and child orchestrations.
`durableGenerateText(ctx, { agent, prompt })` is the functional equivalent.
Register the agent before starting workers even when only Surface B is used.

### Store history and bound generations

Configure a HistoryStore for pointer-only wire payloads, pass a shared `threadId`
for conversations, and use Limits for bounded generations. File/SQLite stores
must be accessible to all participating workers and clients; use a distributed
HistoryStore implementation in production. Missing histories fail explicitly.
Stores implement `put(key, messages, steps)` and `getSteps(key)` as well as message
reads and CAS heads. The optional `durableGenerateText` historyStore must match
the registered agent's version-selected worker store; silent substitution fails.

### Resume, sessions and versioning

`start(..., { idempotencyKey, reuseExisting: true })` reconnects on retries.
`reconnect(instanceId)` does not create work. Each `runSession` call enqueues a
unique/caller-provided turnId even when busy; `await handle.waitForTurn()` observes
its completion within a bounded 32-turn status window. `previousVersions` retains
complete old contracts and stores; explicit migrations and `upgrade`
move paused state forward at a deterministic boundary.
Same-name child v1/v2 contracts coalesce on the worker; each retained parent
selects its own child version, including already scheduled child work.
Bind decision UIs to `pending.approvalToken`, not only the toolCallId.
`approveToolCall` aliases `approve`; `resolveDeferredTool` aliases
`resolveDeferredCall`. A migrated gate always requires a fresh decision.

### Stream

`handle.stream({ cursor })` is a resumable checkpoint feed with explicit gaps,
not a token archive. An injected publisher receives native UIMessageChunk
streams in model activities; never publish tokens from an orchestrator.

### Run the examples

See `examples/README.md` for the eight offline/emulator commands and VS Code F5
profiles, `docs/limitations.md` for guarantees and `benchmarks/` for measured
history growth rather than synthetic projections.
`npm run test:emulator` runs dedicated live acceptance against DTS_EMULATOR
(default 127.0.0.1:18080, DTS_TASKHUB default vercel-ai) and never falls back to
an offline harness.
