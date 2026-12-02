# ai-sdk-azure-durable-task

The [Vercel AI SDK](https://ai-sdk.dev/) (`ai`) provides a programming model for
building AI agents and tool-calling workflows in TypeScript and JavaScript.
`ai-sdk-azure-durable-task` extends that model with stateful, durable
execution powered by the [Durable Task SDK for JavaScript (`@microsoft/durabletask-js`)](https://github.com/microsoft/durabletask-js)
and [Azure Durable Task Scheduler (DTS)](https://learn.microsoft.com/azure/azure-functions/durable/durable-task-scheduler/durable-task-scheduler).

Source: [vercel-labs/ai-sdk-azure-durable-task](https://github.com/vercel-labs/ai-sdk-azure-durable-task).

> [!NOTE]
> **Public Preview:** `ai-sdk-azure-durable-task` version `0.1.0` is
> pre-1.0 Preview software, provided for evaluation and feedback. APIs, behaviors,
> packaging, and support may change or be retired before General Availability.
> This is not a General Availability release; see the [support matrix](docs/support-matrix.md).

Author agents with familiar `ToolLoopAgent` settings and native tools, providers,
middleware, and structured outputs. The extension executes `generateText` or
`streamText` on a Durable Task worker, checkpoints model steps and tool
activities, and connects browser applications through a durable `useChat`
transport. Completed checkpoints survive worker restarts; sessions and approvals
do not depend on an HTTP request staying open.

Core capabilities:

- **Durable execution and recovery:** checkpoint model steps and tool activities.
- **Persistent conversations:** thread history, multi-turn sessions, and automatic
  generation rollover with `continueAsNew`.
- **Human-in-the-loop:** durable approval gates and deferred browser tools.
- **Multi-agent workflows:** child agents and deterministic custom orchestrations.
- **Reliable UI delivery:** committed-step streaming, cursor resumption, and
  Next.js App Router integration.
- **Operational controls:** retries, timeouts, typed dependencies, versioned
  contracts, migrations, telemetry, and test harnesses.

| Capability | Ordinary agent | Durable agent |
| --- | --- | --- |
| Conversation history | Application manages persistence | Persistent thread history with a `HistoryStore` |
| Failure recovery | Application reconstructs interrupted work | Replay resumes from committed checkpoints |
| Multi-instance scale-out | Application coordinates state | Compatible workers resume scheduler-managed work |
| Multi-agent orchestrations | Application coordinates calls | Deterministic, checkpointed workflows |
| Human-in-the-loop | Application manages waits and recovery | Durable external-event waits with optional timeouts |
| Hosting | In-process model/tool loop | Long-lived Node.js worker; web routes act as clients |

Durable activities execute **at least once**, not exactly once. Use the supplied
idempotency key for external mutations. Local in-memory testing does not persist
through process exit; production history and UI delivery need shared storage.

## Packages and installation

```powershell
npm install ai-sdk-azure-durable-task ai zod @microsoft/durabletask-js @microsoft/durabletask-js-azuremanaged
```

Use Node.js **22.15 or later**. The AI SDK peer range is `>=6.0.303 <8.0.0`
(SDK 6 and 7). Install your chosen model provider separately. Until the package
is published to your registry, use a built source checkout or a local tarball;
see [local package installation](docs/development.md#local-package-installation). Package self-imports below
work inside this repository after `npm ci` and `npm run build`.

The only peer dependency is `ai`. PostgreSQL, Redis, and MCP integrations accept
caller-supplied structural TypeScript clients; the SDK does not install or import
`pg`, `redis`, or `@ai-sdk/mcp`. Install your chosen clients in your application.
All entries below are
subpath exports of the **same package**, not separate packages to install.

| Import | Purpose | Runtime environment |
| --- | --- | --- |
| `ai-sdk-azure-durable-task` | Agents, tools, policies, history, and orchestration helpers | Node.js |
| `ai-sdk-azure-durable-task/client` | `createDurableClient`, handles, and decisions without worker code | Node.js web routes / console clients |
| `ai-sdk-azure-durable-task/worker` | Agent registration and `createWorker` lifecycle | Long-lived Node.js services |
| `ai-sdk-azure-durable-task/transport` | `DurableChatTransport` for `useChat` | Browser |
| `ai-sdk-azure-durable-task/stores/postgres` | Shared history/decisions; caller supplies a `PgPoolLike` (e.g. `pg.Pool`) | Node.js |
| `ai-sdk-azure-durable-task/stores/sqlite` | Local SQLite history store | Node.js; built-in `node:sqlite` |
| `ai-sdk-azure-durable-task/streaming/redis` | Shared stream publisher/subscriber; caller supplies a connected `RedisClientLike` | Node.js |
| `ai-sdk-azure-durable-task/testing` | In-memory Durable Task harness and scripted/mock models | Node.js tests |

## Getting started

Build a durable customer-support agent with a demo credit tool and a
human-in-the-loop approval gate in the
**[Getting Started Guide](docs/getting-started.md)**. Run it against the local
Azure Durable Task Scheduler (DTS) Emulator, add multi-turn conversation history,
and inspect execution in the DTS Dashboard. The **[Developer Guide](docs/user-guide.md)**
explains authoring, tools, sessions, approvals, streaming, and deployment.

For a zero-setup first run, save this as `hello.ts` and run `npx tsx hello.ts`
from the built source checkout or a project with the package installed.
The scripted model needs no provider credentials.

```ts
import { ToolLoopAgent } from "ai";
import { attachDurability } from "ai-sdk-azure-durable-task";
import {
  createInMemoryHarness, scriptedModel, text,
} from "ai-sdk-azure-durable-task/testing";

const native = new ToolLoopAgent({
  model: scriptedModel(() => text("Hello from a durable agent!")),
  instructions: "Respond with a short greeting.",
});
const agent = attachDurability(native, { name: "hello" });
const harness = createInMemoryHarness();
agent.register(harness.worker);
await harness.worker.start();
try {
  const result = await agent.run("Hello");
  console.log(result.text);
} finally {
  await harness.close();
}
```

`attachDurability` reads the native agent's public `tools` and `settings`, so its
model, instructions, hooks, and other supported settings carry over. Explicit
options win. It returns a new durable agent; it does not intercept the original
agent's methods. Alternatively, construct
`new DurableTaskAgent({ name, model, tools, ... })` directly.

AI SDK releases without the public `ToolLoopAgent.settings` getter keep the
settings private, and private fields are deliberately not read. With those
releases, retain the settings and pass them explicitly,
`attachDurability(native, { name: "hello", ...settings })`, or through an
application-owned wrapper, `attachDurability({ tools: native.tools, settings },
{ name: "hello" })`. See [migration details](docs/user-guide.md#migration-from-native-agents).

Registration with `createInMemoryHarness().worker` or inside
`createWorker({ ..., register: builder => agent.register(builder) })` automatically
binds a default Durable Task client. Call `agent.run(prompt)` for a result,
`agent.start(prompt)` for a run handle, or `agent.reconnect(instanceId)` to recover
a handle. For manually constructed workers, pass `{ client: sdk }` to the agent
options or call `agent.bindClient(sdk)`. Explicit configuration/binding takes
precedence over automatic registration; `bindClient` can replace the default.
Otherwise, the most recently registered worker supplies the default.
`agent.client(sdk)` remains fully supported and does not change the default.
The worker/harness owns the client's lifecycle; binding does not start or stop it.

For open conversations, `agent.startSession(prompt, { threadId })` returns a
turn-bound handle, like `agent.client(sdk).runSession(...)`. Direct
`agent.runSession(prompt, { threadId })` instead waits for the **whole session**
to close via `handle.finish()` (possibly from another caller), then returns its
final result. Use `startSession()` and `handle.waitForTurn()` for per-turn waits.

To use the local **DTS Emulator** instead of the in-memory harness:

```powershell
docker run --name dts-vercel-ai -d -e DTS_USE_DYNAMIC_TASK_HUBS=true -p 127.0.0.1:8080:8080 -p 127.0.0.1:8082:8082 mcr.microsoft.com/dts/dts-emulator:latest
```

Register the agent on a `DurableTaskAzureManagedWorkerBuilder` and connect a
`DurableTaskAzureManagedClientBuilder` to `http://localhost:8080`, task hub
`vercel-ai`, with `null` credentials for the emulator. The
[complete tutorial](docs/getting-started.md#step-3-create-your-first-durable-agent)
shows runnable worker/client wiring. Open the DTS Dashboard at
**http://localhost:8082** to inspect persisted execution.

## Hosting models

### Next.js App Router and a separate worker

Web routes are **clients, not workers**. Use `createDurableClient` from `/client`
in Node.js App Router routes, and run model/tool execution on a separate,
long-lived Node.js Durable Task worker. Never start a worker in a route handler
or rely on request lifetime/background promises. Client/worker are not
Edge-compatible; only `/transport` is browser-safe.

```mermaid
flowchart LR
  Browser["useChat / approval UI"] --> Route["Next.js Node routes: auth + tenant ownership"]
  Route --> DTS["Azure DTS / local emulator"]
  DTS <--> Worker["Long-lived Node worker: models + tools"]
  Route <--> Shared["Postgres history + decisions / Redis UI stream"]
  Worker <--> Shared
```

See the [split-topology guide](docs/user-guide.md#reliable-streaming-and-nextjs-usechat)
and [route example](examples/09_nextjs_route_client.ts). Routes and workers need their
own scheduler authentication, least-privilege permissions, and network access.
Use shared PostgreSQL history/decisions and Redis UI events across hosts.

For example, install `pg` and `redis` in the **application**, then pass your
own clients to the adapters (namespace and tenant must match on both hosts):

```ts
import pg from "pg";
import { createClient } from "redis";
import { PostgresHistoryStore } from "ai-sdk-azure-durable-task/stores/postgres";
import { RedisStreamBroker } from "ai-sdk-azure-durable-task/streaming/redis";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const client = createClient({ url: process.env.REDIS_URL });
client.on("error", error => console.error("Redis connection error", error.message));
await client.connect();
const scope = { namespace: "support-app", tenantId: "authenticated-tenant" };
const history = new PostgresHistoryStore({ pool, ...scope });
const broker = new RedisStreamBroker({ client, ...scope });
```

The application configures TLS, authentication and error handlers and closes
`pool`/`client` after stopping all consumers. Adapter `close()` does not close
caller-owned connections. See the [shared-state factory](docs/user-guide.md#reliable-streaming-and-nextjs-usechat)
for initialization and cleanup. Sample apps are intentionally outside this
SDK repository; Next.js, PostgreSQL and Redis are not SDK dependencies.

### Standalone workers and console apps

A console app can register agents, start a worker, and use a Durable Task client
in the same process. A supervised worker service can run independently in
containers, AKS, Azure Container Apps, or another Node.js host with scheduler
connectivity. `createWorker` provides startup, health/readiness, and shutdown
controls. See [hosted DTS setup](docs/Hosted-DTS.md) and
[operations](docs/operations.md) before deployment.

## Deterministic multi-agent orchestrations

| Pattern | Description |
| --- | --- |
| Sequential chaining | Call agents in order and pass outputs forward |
| Parallel fan-out/fan-in | Schedule multiple child tasks and aggregate results |
| Conditional branching | Branch on checkpointed, structured agent output |
| Human-in-the-loop approvals | Pause for external decisions with optional timeouts |

Agents can act as tools of another agent or participate in custom Durable Task
generator orchestrations. This factory accepts an application-provided model:

```ts
import type { LanguageModel } from "ai";
import type { OrchestrationContext } from "@microsoft/durabletask-js";
import {
  DurableTaskAgent, durableGenerateText,
} from "ai-sdk-azure-durable-task";

export function writingWorkflow(model: LanguageModel) {
  const child = new DurableTaskAgent({ name: "writer", model });
  const editor = new DurableTaskAgent({
    name: "editor", model, tools: { draft: child.asTool() },
  });
  async function* workflow(ctx: OrchestrationContext, topic: string) {
    const draft = yield* child.runInOrchestration(ctx, topic);
    const edited = yield* durableGenerateText(ctx, {
      agent: editor, prompt: `Improve this draft: ${draft.text}`,
    });
    return edited.text;
  }
  return { child, editor, workflow };
}
```

Register both agents and the custom orchestrator before starting the worker.
Keep orchestration code deterministic: model/provider calls and external I/O
belong in activities. See the [multi-agent guide](docs/user-guide.md#multi-agent-and-custom-orchestrations)
and [graph example](examples/04_multi_agent_graph.ts).

## Documentation

| Guide | Contents |
| --- | --- |
| [Getting Started Guide](docs/getting-started.md) | Install, emulator, first agent, tools, approvals, and sessions |
| [Developer Guide (How to Use the Library)](docs/user-guide.md) | APIs, policies, dependencies, state, streaming, versioning, and testing |
| [Architecture & Execution Model](docs/architecture.md) | Replay, checkpoints, wire boundaries, and composition |
| [Azure Durable Task Scheduler (Hosted DTS) Setup](docs/Hosted-DTS.md) | Endpoints, credentials, topology, and hosted validation |
| [Operations & Production Readiness](docs/operations.md) | Lifecycle, telemetry, health checks, retention, and failure handling |
| [Security & Multi-Tenancy](docs/security-and-tenancy.md) | Authentication, authorization, tenancy, and approval boundaries |
| [Support Matrix & Compatibility](docs/support-matrix.md) | Supported interfaces, dependency ranges, and validation scope |

## Repository layout

```text
src/                   Agents, clients, workers, stores, and streaming
src/testing/           In-memory harness and model fixtures
tests/                 Unit, contract, emulator, and hosted tests
fixtures/              Built-package consumer and type checks
examples/              Console examples and route-only integration
docs/                  Tutorials, usage guides, architecture, and operations
scripts/               Validation, packaging, and example runners
benchmarks/            History scaling measurements
```

## Samples

- [Console examples](examples/README.md): greeting, tools, approvals, multi-agent
  graphs, vacation booking, conversations, versioning, and crash recovery.
- [Next.js and worker integration](docs/user-guide.md#reliable-streaming-and-nextjs-usechat): shared PostgreSQL/Redis,
  authenticated route boundaries, and resumable browser transport.
- [Route-only integration](examples/09_nextjs_route_client.ts): Node client
  without importing worker/model code.

## Build and test

From a source checkout:

```powershell
npm ci
npm run build
npm run typecheck
npm test
npm run check:package
npm run examples
npm audit
```

No repository registry configuration is required. See
[development](docs/development.md) and [contributing](CONTRIBUTING.md).
`check:package` verifies import boundaries, built consumers, and packaged docs;
it does not publish a package.

## Integration tests

Unit tests use scripted models and require no provider keys. Emulator tests
require Docker/DTS; the repository runner defaults to `127.0.0.1:18080` and task
hub `vercel-ai`, independently of the tutorial's `8080` port.

```powershell
npm run test:emulator
npm run examples:emulator
```

Hosted tests are opt-in:

```powershell
npm test -- tests/hosted.test.ts
```

Configure `DTS_HOSTED_ENDPOINT`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and an
authorized credential chain; `DTS_HOSTED_TASKHUB` selects the hub and
`DATABASE_URL` enables the PostgreSQL case. See [hosted setup](docs/Hosted-DTS.md).
Missing configuration skips the hosted lane; local tests alone do not establish
hosted, commercial-provider, or high-availability qualification.

## Contributing

This project welcomes contributions and suggestions. See [CONTRIBUTING.md](CONTRIBUTING.md)
for setup, validation, and the PR checklist.

## Security

Do not disclose vulnerabilities, credentials, or customer data in public issues.
Use [GitHub private vulnerability reporting](https://github.com/vercel-labs/ai-sdk-azure-durable-task/security/advisories/new)
when available, or ask a repository maintainer for a private reporting channel.

## Support

For bug reports and feature requests, open an issue in
[vercel-labs/ai-sdk-azure-durable-task](https://github.com/vercel-labs/ai-sdk-azure-durable-task/issues).
Review the [support matrix](docs/support-matrix.md) and
[known limitations](docs/limitations.md) before deploying.
