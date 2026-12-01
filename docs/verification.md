# Verification evidence

<!-- independent-artifact:start -->
## Independent artifact qualification

Executed `npm run qualify:artifact` on Node v22.23.5, npm 11.8.0.
Public Preview qualification; APIs/support may change or be retired before General Availability.
Fresh standalone `npm init -y` consumer under `.work/`; registry `https://registry.npmjs.org/`.
Installed the actual tarball, exact lockfile AI SDK/Zod peers and declaration
toolchain, with install scripts disabled. No workspace link or checkout
TypeScript/compiler was used. The consumer has its own dependency tree.
Postgres, Redis and MCP imports compile/run without their driver packages installed.

| Provenance | Recorded value |
|---|---|
| Package | `ai-sdk-azure-durable-task@0.1.0` |
| Artifact | `ai-sdk-azure-durable-task-0.1.0.tgz` |
| SHA-256 | `464d99c82c994cdca20fd73b55988269b5c4aefd7e40e18c7979c69289451ad4` |
| Exported dist/src tree SHA-256 | `26f2846f2e8e8f25ce7d85f696bc42d01f9d1e447721c8cb28f4816cb128d5c8` |
| Source HEAD before qualification/evidence commit | `a6c1c66aa9b191b9d2a4197500d2df526e289523` |
| Source package-lock SHA-256 | `8dba748516615c91c7a5651a4e73326358e9e9d78ca2d4aae13162fc819b59d1` |

| Installed dependency/tool | Exact version |
|---|---|
| `ai` | `7.0.172` |
| `zod` | `4.6.7` |
| `typescript` | `5.9.3` |
| `@types/node` | `22.20.5` |
| `@types/json-schema` | `7.0.15` |
| `@types/google-protobuf` | `3.15.12` |
| `@microsoft/durabletask-js` | `0.4.0` |
| `@microsoft/durabletask-js-azuremanaged` | `0.4.0` |
| `@opentelemetry/api` | `1.10.0` |

| Independent check | Result |
|---|---|
| All eight public exports | Strict NodeNext consumer compiles; skipLibCheck=false, noImplicitAny=true; required input/token and root-harness negatives enforced |
| Real packed installation | Installed package is not a symlink; entire exported dist/src tree matches the packed checkout build |
| Runtime | Native in-memory harness completes; client/worker/transport/store entry imports succeed |
| Client boundary | No SQLite load or experimental warning; no agent/worker/MCP/testing graph |
| Browser condition | Transport constructs with a resolver rejecting every Node built-in |
| Dependency footprint | No pg, @types/pg, redis, @ai-sdk/mcp, Next.js or PostCSS in the fresh consumer; npm audit passes |
| Ledger independence | Repacking after updating this ledger produces the identical tarball SHA-256 |

The command retains the exact tarball, `SHA256SUMS` and `qualification.json`
in the artifact directory printed on stdout; it removes its disposable consumer.
Use those exact files for [local package installation](development.md#local-package-installation),
not a differently repacked artifact. This command does not publish to npm.
Only this mutable ledger is excluded from npm packing to prevent its SHA-256
record from changing the artifact it describes; all other packaged docs remain.
This is packed-artifact evidence, not hosted Azure, provider, HA or official SDK
support certification. Release tag/signature state is documented separately.
<!-- independent-artifact:end -->


Migration timestamp: **2026-12-01T23:19:12.582+02:00**.

> **Public Preview:** `ai-sdk-azure-durable-task` `0.1.0` is pre-1.0 software
> for evaluation and feedback. APIs, behaviors, packaging, and support may
> change or be retired before General Availability.

The initial `vercel-labs/ai-sdk-azure-durable-task` checkout contains source
without predecessor repository history or internal release pipelines.
Historical qualification records for other package names are not evidence
for this package. Run the commands below to qualify the current checkout.

## Local validation

Node.js **22.23.5**, npm **11.8.0**, locked AI SDK **6.0.303**:

| Exact command | Result |
|---|---|
| `npm ci --registry=https://registry.npmjs.org/` | Passed; clean installation, zero audit vulnerabilities |
| `npm run build` | Passed |
| `npm run typecheck` | Passed |
| `npm test` | 250 passed, 34 skipped; 19 test files passed, 3 skipped |
| `npm run check:package` | Passed; built consumer, strict declarations, import boundaries, package documents, and four runnable blog blocks |
| `npm run examples` | All eight standalone examples passed |
| `npm audit` | Zero vulnerabilities |
| `npm run qualify:artifact -- --ai-version=6.0.303` | Passed; fresh tarball consumer, all eight exports, strict declarations, runtime/import boundaries, and consumer audit |
| `npm run qualify:artifact -- --ai-version=7.0.172` | Passed; fresh tarball consumer, all eight exports, strict declarations, runtime/import boundaries, and consumer audit |

Both SDK consumers qualified the identical `ai-sdk-azure-durable-task-0.1.0.tgz`:
SHA-256 `464d99c82c994cdca20fd73b55988269b5c4aefd7e40e18c7979c69289451ad4`.
Each qualification also confirmed that updating this excluded ledger leaves the
packed tarball byte-identical.

Tests for the removed Microsoft-only restore/release scripts are not part of
this repository. Runtime APIs, tests, and public import boundaries are retained.
The standard MIT license retains the predecessor's copyright attribution.

```powershell
npm ci
npm run build
npm run typecheck
npm test
npm run check:package
npm run examples
npm audit
npm run qualify:artifact -- --ai-version=6.0.303
npm run qualify:artifact -- --ai-version=7.0.172
```

Artifact qualification installs `ai-sdk-azure-durable-task-0.1.0.tgz` in a fresh
consumer for the selected AI SDK version. It checks all eight exports, strict
declarations, the in-memory runtime, browser/client import boundaries, and the
consumer dependency audit. Output includes the tarball, SHA-256 checksum, and
qualification JSON under the printed repository-local `.work/` directory.
The generated section below describes the most recent qualification; retain
each command's separate JSON report when qualifying both SDK majors.

CI checks Node.js 22 and 24 against AI SDK 6.0.303 and 7.0.172, plus the DTS
Emulator lane. Local runs without explicit backend configuration skip live
integration tests. Neither those skips nor tarball checks prove hosted Azure,
commercial-provider, high-availability, or production-scale qualification.
