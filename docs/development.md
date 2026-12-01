# Development

## Local package installation

Until a registry release is available, clone
[vercel-labs/ai-sdk-azure-durable-task](https://github.com/vercel-labs/ai-sdk-azure-durable-task)
and build the package:

```powershell
npm ci
npm run build
npm pack
```

In a separate application, install the resulting local tarball with its peers:

```powershell
npm install C:\path\to\ai-sdk-azure-durable-task-0.1.0.tgz ai zod
```

Use the qualified tarball rather than repacking when validating exact bytes.
`npm run qualify:artifact -- --ai-version=6.0.303` (or `7.0.172`) retains
the tarball, `SHA256SUMS`, and `qualification.json` in the printed `.work/`
artifact directory. None of these commands publishes to npm.

## Validation

```powershell
npm ci
npm run typecheck
npm test
npm run test:emulator
npm run test:dts # opt-in: requires an authenticated HTTPS DTS_ENDPOINT
npm run build
npm run examples
npm run examples:emulator
npm run benchmark
```

No extra tools are installed during validation. `npm ci` installs the locked
dependency versions from the default public npm registry; no registry
configuration is required.
The portable lockfile retains exact versions and integrity hashes without
registry-specific tarball URLs. When regenerating it, use
`npm install --package-lock-only --ignore-scripts --omit-lockfile-registry-resolved=true`
to keep it independent of the maintainer's configured registry.
After dependency updates, run `npm install` and commit the resulting
`package-lock.json`; `npm run check:package` validates the lockfile license
metadata, exact dependency pins, absence of app/driver dependencies, import boundaries and the operational-document
tarball allowlist.
The root manifest pins patched transitive dependencies through npm `overrides`.
After changing those overrides, run `npm audit` and check the lockfile versions,
including the development-only PostCSS dependency required by Vitest/Vite.
No PostCSS is installed by the published SDK. If npm retains stale entries,
regenerate the lockfile without
an existing `node_modules` directory and verify a clean `npm ci`
before running the builds and tests.
CI runs `npm ci` for the locked SDK 6 qualification. The SDK 7 legs back up
the root manifest and move the lockfile aside before installing the alternate
version into a fresh dependency tree and auditing its generated lockfile.
The manifest and original lockfile are restored immediately after
installation (also on failure), leaving SDK 7 in `node_modules` without changing
the tracked package inputs used by `npm run check:package`.
SDK 7 qualification selects `@ai-sdk/react@4.0.176` to match `ai@7.0.172` instead of
the locked SDK 6 React binding (`3.0.306` / `ai@6.0.303`).
`tests/mcp-optional-peer.test.ts` asserts one version of each SDK 7 provider
package. PostgreSQL/Redis/MCP clients are caller-owned structural interfaces,
not SDK dependencies. Factory-backed MCP pools never import an adapter.
`npm run qualify:artifact -- --ai-version=6.0.303` and
`npm run qualify:artifact -- --ai-version=7.0.172` install the actual tarball
in standalone `.work/` consumers and compile/run all exports without drivers.
See [CONTRIBUTING.md](../CONTRIBUTING.md) for the complete CI and emulator commands.
Negative compile-time assertions in
`tests/consumer-types.ts` ensure output/dependency/tool types cannot decay to any.
Real-executor tests cover native tools, local guards, fan-out/retry isolation,
history snapshots, approval timer/waiter cleanup, deferred results, streaming,
MCP pooling, idempotent start and session event carryover. Examples add graph,
version drain/migration and actual process restart coverage.

`npm run build` emits ESM JavaScript, declarations and source maps. Runtime and
testing exports resolve from `dist/src`. No public registry publish is performed.
VS Code profiles use Node plus tsx so breakpoints map directly into TypeScript.

SDK private internals are confined to the explicit compatibility surface in
approvals and the testing harness. When updating durabletask-js, review those
contracts and rerun the timeout cleanup test plus all emulator examples.
Treat missing hosted/provider evidence as an open verification boundary, not as
proof supplied by a large unit-test count.

`npm test` skips the live suites unless `DTS_EMULATOR`, `DTS_ENDPOINT` or
`DTS_HOSTED_ENDPOINT` selects their backend.
CI waits up to 60 seconds for an Azure-managed `getOrchestrationState` gRPC
readiness probe before running emulator tests and examples. A TCP connection alone
is insufficient: Docker can accept connections before the emulator's Kestrel
server is ready. The probe queries a nonexistent instance and closes its client
after readiness or timeout.
`npm run test:emulator` explicitly selects it and defaults DTS_EMULATOR to
127.0.0.1:18080, DTS_TASKHUB default vercel-ai; an unavailable requested backend fails
instead of skipping or using the in-memory harness. Override with
`$env:DTS_EMULATOR = "host:port"` and `$env:DTS_TASKHUB = "hub"` in PowerShell. The suite uses Azure-managed
gRPC builders and covers concurrent starts, approval/timer cleanup, SQLite
session rollover, old-version drain, replacement gates and same-name retained
child versions on a replacement worker. Additional regressions compare
native output messages, prepared context across policies/rollover, ordinary call
settings and terminal outer-stop validation. Compiler negatives cover attachment
dependency compatibility and required child-input binding.
Canonical-extension regressions additionally cover old/latest registration in
both orders, exact retained contracts, fresh upgrade gates, migration conflicts
within/across registrations, recovery after rejected registration and isolation
between workers. The two compatible-order upgrade cases also run over live gRPC.

Storage and streaming contracts run memory/file/SQLite unconditionally. Set
`DATABASE_URL` / `REDIS_URL` to include Postgres/Redis; otherwise those tests
skip clearly, without failing offline CI. Install `pg` and `redis` locally
with `npm install --no-save --package-lock=false pg redis --ignore-scripts`
before opting into those driver-backed tests; they are loaded only in test
helpers, not SDK source. The worker replacement test uses SDK exports directly
and requires only `DTS_EMULATOR`. `npm run test:dts` selects the entire live suite
against a real HTTPS `DTS_ENDPOINT` (legacy `DTS_HOSTED_ENDPOINT` also works).
Both client and worker use `DefaultAzureCredential`, or `AzureCliCredential`
when `DTS_CREDENTIAL=azure-cli`. Azure CLI authentication does not require
`AZURE_CLIENT_ID` / `AZURE_TENANT_ID`. Postgres hosted hydration also requires
`DATABASE_URL`. This explicit lane fails, rather than skipping or substituting
the emulator, when the selected scheduler or credentials are unavailable.
`npm run test:emulator` clears inherited hosted endpoints so it stays local.
See [Hosted-DTS.md](Hosted-DTS.md) for hub/RBAC requirements, coverage and
restricted instance-ID/timing evidence. Never commit connection credentials.

After a package build, `npm run check:package` exercises runtime imports,
strict built-only declaration consumers and `npm pack --dry-run`.
Sample apps are not part of this SDK repository. Example 09 is a route factory,
tested separately instead of run as a worker script. See
[the hosting guide](user-guide.md#reliable-streaming-and-nextjs-usechat) for mandatory auth integration and reader reset
semantics, and [operations](operations.md) for trace/attempt/failure controls.

The benchmark runs 60 combinations: 5 counts x 3 scenarios x inline/SQLite x
rollover off/on. It asserts complete transcript hashes, pointer-only wire shape,
large-run byte improvements and bounded generations, while reporting external
SQLite storage separately. Regenerate its JSON and Markdown together.
