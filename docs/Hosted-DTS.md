# Hosted Azure Durable Task Scheduler

Hosted Azure acceptance is an opt-in qualification lane, not a guarantee supplied
by offline or emulator tests. Validate hosted Azure, commercial model providers,
and high availability against your deployment requirements before rollout.

## Topology and credentials

Run Node web routes as DTS clients and model/tool execution in a separate,
long-lived Node worker. Root, client and worker imports require Node; they are
not Edge-compatible. Only `/transport` is a browser UI transport.

Use Azure-managed DTS client/worker builders with an HTTPS endpoint, the task
hub name and `DefaultAzureCredential`. Authenticate routes and workers separately;
a worker identity does not automatically authenticate the web client. Configure
least-privilege scheduler authorization, network access and TLS outside the
library. Do not commit credentials.

### Vercel OIDC federation to Microsoft Entra ID

Do not copy the worker's managed identity or store a long-lived Entra client secret
in Vercel. Configure an Entra application federated identity credential that trusts
the exact Vercel team/project/environment issuer and subject, and the Azure token
exchange audience. The deployment must obtain a fresh Vercel OIDC assertion for
each token exchange and use `ClientAssertionCredential` (or an explicitly
configured workload identity credential) with the Entra tenant/client IDs.
`DefaultAzureCredential` alone does not discover Vercel's assertion automatically.

Scope the trust to the intended production deployment; preview deployments need
their own explicitly authorized subject/trust. Grant that route principal only
the scheduler/task-hub permissions needed to start/read/raise events. Give the
worker its own principal and permissions. Validate issuer/subject/audience against
the current [Vercel OIDC documentation](https://vercel.com/docs/oidc) and
[Entra workload identity federation](https://learn.microsoft.com/entra/workload-id/workload-identity-federation)
before provisioning; no credential or trust is created by this package.

Use PostgreSQL for history and decisions and Redis for shared UI events across
hosts. File/SQLite and in-memory stores do not provide cross-host persistence.
Configure identical store namespaces and explicit tenant scope on clients and
workers. The application must authenticate and authorize every run and decision.

## Opt-in acceptance

Run the complete live gRPC suite against **real Azure Managed DTS**:

```powershell
az login
$env:DTS_ENDPOINT = "https://<scheduler>.<region>.durabletask.io"
$env:DTS_TASKHUB = "vercel-ai" # or an existing, authorized test hub
$env:DTS_CREDENTIAL = "azure-cli" # optional; default is DefaultAzureCredential
npm run test:dts
```

Use the scheduler's actual `properties.endpoint`, not an endpoint synthesized
from its ARM name. The signed-in identity needs **Durable Task Data Contributor**
on the scheduler or test hub; subscription Owner alone is not data-plane access.
Verify the scheduler and existing hubs before creating anything. A scheduler
may have reached its task-hub quota; reuse an authorized hub with unique test
names and registry-derived worker filters instead of deleting another hub or
creating a new scheduler. No infrastructure or RBAC is provisioned by this
test runner.

`npm run test:dts` requires `DTS_ENDPOINT` (or the legacy `DTS_HOSTED_ENDPOINT`)
with HTTPS, and fails if authentication, authorization or the live scheduler
is unavailable. It never substitutes the emulator or in-memory harness.
`DTS_HOSTED_TASKHUB` overrides `DTS_TASKHUB`; the default hub is `vercel-ai`.
Both client and worker receive the same explicit credential and hub.
`DefaultAzureCredential` is the default; `DTS_CREDENTIAL=azure-cli` selects
`AzureCliCredential` for a locally signed-in developer. Azure client/tenant
environment variables are not prerequisites for Azure CLI credentials.
Service-principal/workload identities must supply their appropriate credential
configuration. Never print access tokens or commit credentials.

The command runs `tests/emulator.test.ts` against hosted DTS plus
`tests/hosted.test.ts`. Coverage includes:

- Single-turn `DurableTaskAgent` with explicit `ToolExecution.DURABLE` tools,
  and `attachDurability` on a native `ToolLoopAgent`.
- Concurrent idempotent starts and multi-turn `runSession` with persistent
  `threadId`, SQLite history and queued turns across `continueAsNew`.
- Parallel `toolApproval` gates, out-of-order `approve`, token correlation,
  timers and worker replacement while approval is parked.
- `child.asTool()` composition, custom `yield* agent.runInOrchestration(ctx, ...)`,
  retained child versions and canonical version migration.
- A 5 MB tool result offloaded before scheduler serialization to a compact
  `__tool_output_ref__`, full result hydration and byte-budget generation rollover.
- Reopened SQLite history across workers and explicit termination.

The PostgreSQL hydration case additionally requires `DATABASE_URL`; without it,
only that case skips. SQLite and in-memory claim-check storage qualify a
single-machine test, **not** a cross-host production deployment. Configure shared
production stores separately.

Offline `npm test` skips the live suites unless a live endpoint is selected.
`npm run test:emulator` continues to use anonymous HTTP with `DTS_EMULATOR`
(default `127.0.0.1:18080`). Clear hosted endpoint variables when selecting the
emulator directly. All live tests use scripted AI models; passing does not qualify
a commercial provider or high availability.

For restricted validation evidence, opt in to `DTS_TEST_TRACE=1`. It emits
endpoint, task hub, root/child instance IDs and elapsed milliseconds, without
model payloads or credentials. Capture the verbose test output with timings:

```powershell
New-Item -ItemType Directory -Force .work | Out-Null
$env:DTS_TEST_TRACE = "1"
npm run test:dts 2>&1 | Tee-Object .work\hosted-dts.log
```

`.work` is gitignored. Keep the exact endpoint/identity configuration, instance
IDs, test output and timings in this restricted record, not public CI logs.

See [operations](operations.md), [security and tenancy](security-and-tenancy.md),
[the support matrix](support-matrix.md) and [limitations](limitations.md)
before deployment.
