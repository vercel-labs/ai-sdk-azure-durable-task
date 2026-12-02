# Getting started with durable Vercel AI agents

This tutorial creates a durable support agent, runs it on the local Azure Durable
Task Scheduler Emulator, adds a tool approval, and carries conversation history
across turns. Model steps and tool activities are checkpointed by Durable Task.

> [!NOTE]
> **Public Preview:** `ai-sdk-azure-durable-task` `0.1.0` is pre-1.0
> Preview software for evaluation and feedback. APIs, behaviors, packaging,
> and support may change or be retired before General Availability.

## Prerequisites

- Node.js **22.15 or later** and npm.
- Docker with a running container engine for the DTS Emulator.
- A terminal and a TypeScript editor.
- A built source checkout or access to a package registry containing a release.

The examples use a scripted AI model so you can learn the execution model without
provider credentials. Later, replace it with your chosen AI SDK provider model.
The in-memory harness in the [README quickstart](../README.md#getting-started)
is an alternative when Docker is unavailable; it does not persist after exit.

## Step 1: Install packages

Create an empty project directory and run:

```powershell
npm init -y
npm pkg set type=module
npm install ai-sdk-azure-durable-task ai zod @microsoft/durabletask-js @microsoft/durabletask-js-azuremanaged
npm install --save-dev typescript tsx @types/node
```

For source-checkout development, use `npm ci` and `npm run build` instead.
Until a registry release is available, run the tutorial files from that built
checkout or install its locally packed tarball. No package publication is implied
by these commands.
See [local package installation](development.md#local-package-installation)
for building and installing the tarball before a registry release.

## Step 2: Start the Azure Durable Task Scheduler Emulator

```powershell
docker run --name dts-vercel-ai -d -e DTS_USE_DYNAMIC_TASK_HUBS=true -p 127.0.0.1:8080:8080 -p 127.0.0.1:8082:8082 mcr.microsoft.com/dts/dts-emulator:latest
```

The scheduler gRPC endpoint is `http://localhost:8080`; the DTS Dashboard is
**http://localhost:8082**. Dynamic task hubs allow this tutorial to use the hub
`vercel-ai` without provisioning it separately. If these ports are occupied,
change the host-side mappings and the client/worker endpoint together.

Wait for startup and inspect errors with:

```powershell
docker logs dts-vercel-ai
```

The emulator runs locally without Azure credentials. Do not expose its ports to
an untrusted network. The container keeps state while it exists; this command
does not configure persistence after container deletion.

## Step 3: Create your first durable agent

Save the following complete program as **`hello.ts`**. It registers the agent
before starting the worker, schedules one run, and shuts down the connections
after completion.

```ts
import {
  DurableTaskAzureManagedClientBuilder,
  DurableTaskAzureManagedWorkerBuilder,
} from "@microsoft/durabletask-js-azuremanaged";
import { DurableTaskAgent } from "ai-sdk-azure-durable-task";
import { scriptedModel, text } from "ai-sdk-azure-durable-task/testing";

const agent = new DurableTaskAgent({
  name: "hello",
  instructions: "Respond with a short greeting.",
  model: scriptedModel(() => text("Hello from Durable Task!")),
});
const endpoint = "http://localhost:8080";
const taskhub = "vercel-ai";
const builder = new DurableTaskAzureManagedWorkerBuilder()
  .endpoint(endpoint, taskhub, null);
agent.register(builder);
const worker = builder.useWorkItemFilters().build();
const sdk = new DurableTaskAzureManagedClientBuilder()
  .endpoint(endpoint, taskhub, null).build();

try {
  await worker.start();
  const handle = await agent.client(sdk).start("Hello");
  console.log("Instance:", handle.instanceId);
  const result = await handle.waitForResult();
  console.log(result.text);
  console.log("Tokens:", result.totalUsage.totalTokens);
} finally {
  await worker.stop();
  await sdk.stop();
}
```

Run it:

```powershell
npx tsx hello.ts
```

`agent.register(builder)` adds `ai-sdk-azure-durable-task`, `vercel-ai-sdk`
and `durabletask-js-azuremanaged` to the worker's gRPC user-agent, preserving
custom tokens and channel options configured before registration. `createWorker()`
also configures its readiness client and preserves channel options set in its
`register` callback. This identifies framework usage in scheduler telemetry;
it does not send prompts or tool inputs.

Expected text: `Hello from Durable Task!`. The scripted model reports synthetic
usage for demonstration; it is not provider billing data.

### Attach durability to an existing ToolLoopAgent

Instead of constructing the agent above, create a durable wrapper around an
existing agent. This complete alternative runs without Docker:

```ts
import { ToolLoopAgent } from "ai";
import { attachDurability } from "ai-sdk-azure-durable-task";
import {
  createInMemoryHarness, scriptedModel, text,
} from "ai-sdk-azure-durable-task/testing";

const nativeAgent = new ToolLoopAgent({
  model: scriptedModel(() => text("Hello from the wrapped agent!")),
  instructions: "Respond with a short greeting.",
});
const agent = attachDurability(nativeAgent, { name: "wrapped" });
const harness = createInMemoryHarness();
agent.register(harness.worker);
await harness.worker.start();
try {
  console.log((await agent.run("Hello")).text);
} finally {
  await harness.close();
}
```

The wrapper copies the public tools and the supported public settings: the model,
instructions, `prepareStep`, `stopWhen`, outputs, and hooks. Explicit options
override them. AI SDK releases without the public `ToolLoopAgent.settings` getter
keep those settings private; retain and pass them explicitly there:
`attachDurability(nativeAgent, { name: "wrapped", ...settings })`.
Native `generate()`/`stream()` calls on the original instance stay native.
See [authoring and migration](user-guide.md#authoring-durable-agents).

`agent.register(harness.worker)` binds the harness client automatically. The same
applies inside `createWorker({ ..., register: builder => agent.register(builder) })`.
You can then call `agent.run()`, `agent.start()` and `agent.reconnect()` directly.
With a manually constructed worker, pass `client: sdk` in the agent options or
call `agent.bindClient(sdk)` first. `agent.client(sdk)` remains supported for
explicit clients without changing the default; explicit options/bindings are
not replaced by registration. Binding does not manage client or worker lifetime.

## Step 4: Add durable tools and a human-in-the-loop approval gate

Save as **`approval.ts`** and run `npx tsx approval.ts`. This complete emulator
example requests a credit, exposes the full pending decision, and approves the
demonstration operation. No money moves: the tool returns a local demo receipt.

```ts
import { z } from "zod";
import {
  DurableTaskAzureManagedClientBuilder,
  DurableTaskAzureManagedWorkerBuilder,
} from "@microsoft/durabletask-js-azuremanaged";
import {
  DurableTaskAgent, durableTool, InMemoryDecisionStore,
} from "ai-sdk-azure-durable-task";
import {
  scriptedModel, calls, text,
} from "ai-sdk-azure-durable-task/testing";

const decisionStore = new InMemoryDecisionStore();
const agent = new DurableTaskAgent({
  name: "support",
  decisionStore,
  approvalTimeoutMs: 300_000,
  model: scriptedModel(prompt =>
    prompt.some(message => message.role === "tool")
      ? text("Credit request processed.")
      : calls({ name: "credit", id: "credit-1", input: { amount: 350 } })),
  tools: {
    credit: durableTool({
      inputSchema: z.object({ amount: z.number().positive() }),
      needsApproval: ({ amount }) => amount > 100,
      execute: ({ amount }, options) => ({
        amount, receiptId: `demo-${options.durable.idempotencyKey}`,
      }),
    }),
  },
});
const builder = new DurableTaskAzureManagedWorkerBuilder()
  .endpoint("http://localhost:8080", "vercel-ai", null);
agent.register(builder);
const worker = builder.useWorkItemFilters().build();
const sdk = new DurableTaskAzureManagedClientBuilder()
  .endpoint("http://localhost:8080", "vercel-ai", null).build();

try {
  await worker.start();
  const api = agent.client(sdk);
  const handle = await api.start("Credit 350");
  console.log("Instance:", handle.instanceId);
  const boundary = await handle.waitForApprovalOrCompletion();
  if ("toolCallId" in boundary) {
    const pending = await handle.pendingDecision();
    if (!pending) throw new Error("Expected a pending decision");
    console.log("Review:", pending.input);
    await handle.approvePending({
      approvalToken: pending.approvalToken,
      approved: true,
      reason: "Approved the tutorial's demo operation",
    });
  }
  console.log((await handle.waitForResult()).text);
} finally {
  await worker.stop();
  await sdk.stop();
}
```

For a real human review, send the **displayed** `approvalToken` back from the
reviewer's form after authentication, tenant ownership, and reviewer permission
checks. Never replace a stale submitted token with a newly fetched one.
`InMemoryDecisionStore` works here because client and worker share a process;
use `PostgresDecisionStore` or an application-provided persistent decision store for
restart recovery. Tokens identify gates; they are not authorization credentials.

Alternatively, set agent-level `toolApproval: { credit: "user-approval" }` to
require approval for every credit call. An undefined agent-level rule falls back
to the tool's `needsApproval`. Durable waits release the orchestration work item;
they do not require a request to remain open.

Forward `options.durable.idempotencyKey` to real mutation APIs. Checkpointing does
not prevent a side effect from repeating if a worker dies before its result commits.

## Step 5: Run a multi-turn conversational session

Save as **`session.ts`** and run `npx tsx session.ts`. This complete example uses
the same emulator with a persistent local `FileHistoryStore` in `./chat-history`.
Each returned handle carries the turn ID that `waitForTurn()` observes.

```ts
import {
  DurableTaskAzureManagedClientBuilder,
  DurableTaskAzureManagedWorkerBuilder,
} from "@microsoft/durabletask-js-azuremanaged";
import {
  DurableTaskAgent, FileHistoryStore, Limits,
} from "ai-sdk-azure-durable-task";
import { scriptedModel, text } from "ai-sdk-azure-durable-task/testing";

const historyStore = new FileHistoryStore("./chat-history");
const agent = new DurableTaskAgent({
  name: "conversation", historyStore,
  limits: new Limits({ maxTurnsPerGeneration: 4 }),
  model: scriptedModel(prompt =>
    text(`I have received ${prompt.filter(m => m.role === "user").length} user turns.`)),
});
const builder = new DurableTaskAzureManagedWorkerBuilder()
  .endpoint("http://localhost:8080", "vercel-ai", null);
agent.register(builder);
const worker = builder.useWorkItemFilters().build();
const sdk = new DurableTaskAzureManagedClientBuilder()
  .endpoint("http://localhost:8080", "vercel-ai", null).build();

try {
  await worker.start();
  const api = agent.client(sdk);
  const threadId = `tutorial-${crypto.randomUUID()}`;
  const first = await api.runSession("My name is Alex.", { threadId });
  console.log("Session:", first.instanceId);
  await first.waitForTurn();
  const second = await api.runSession("What did I just tell you?", { threadId });
  await second.waitForTurn();
  await second.finish();
  const result = await second.waitForResult();
  console.log(result.text); // I have received 2 user turns.
  console.log("Messages:", result.messages.length); // 4
} finally {
  await worker.stop();
  await sdk.stop();
  historyStore.close();
}
```

The scripted model counts turns rather than reasoning about your name. A real
provider receives the accumulated history. `runSession` reuses the thread's
session and enqueues each new prompt; `handle.send()` is another way to enqueue.
Call `finish()` when done, then `waitForResult()` for session completion.

With a bound client, `agent.startSession(prompt, { threadId })` is the direct
equivalent of `api.runSession(...)` above. Direct
`agent.runSession(prompt, { threadId })` waits for the entire session to close,
not just the submitted turn; another handle/caller must call `finish()`. Prefer
`startSession()` followed by `waitForTurn()` when continuing a conversation.

A `HistoryStore` persists messages and step metadata and enables automatic
claim-check offloading for large tool outputs. File and SQLite stores are local;
use PostgreSQL across separate web/worker hosts. Serialize work on a thread:
conflict detection is not compensation for already-executed external effects.
See [sessions and scaling](user-guide.md#conversation-state-sessions-and-scaling-limits).

## Step 6: Inspect execution and token usage in the DTS Dashboard

Open **http://localhost:8082**, select the `vercel-ai` task hub, and locate the
instance ID printed by the program.

1. Inspect orchestration status and execution history.
2. Find model-step activities (names ending in `__model_step`) and tool activities.
   Their completed results are the checkpoints used during replay.
3. For the support agent, inspect approval status and the external decision event.
   Pause before approving, or use a separate reviewer client, to observe a live gate.
4. Inspect persisted activity/result payloads and custom status for step counts
   and token totals. `result.totalUsage.totalTokens` is also printed by `hello.ts`.
   When results are stored by reference, hydrate them with the client API.

The dashboard is the scheduler's execution viewer, not a model billing portal.
Scripted usage is synthetic. In production, enable model telemetry and use
provider usage records alongside the scheduler history.

## Clean up and next steps

Stop only the tutorial container when finished:

```powershell
docker stop dts-vercel-ai
docker rm dts-vercel-ai
```

Deleting the container removes its unmounted local scheduler state. Retain
`chat-history` if you want to inspect snapshots; delete it only after the tutorial
runs no longer reference it.

- Continue with the [Developer Guide](user-guide.md).
- Run the [console examples](../examples/README.md).
- Build a [Next.js client and separate worker](user-guide.md#reliable-streaming-and-nextjs-usechat).
- Configure [hosted DTS](Hosted-DTS.md), [security and tenancy](security-and-tenancy.md),
  and [operations](operations.md) before deployment.
