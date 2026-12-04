# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Include AI SDK integration markers in the gRPC user-agent for managed workers
  and `createWorker()` readiness clients, preserving custom worker channel options
  and user-agent tokens during registration.

### Added

- Direct `DurableTaskAgent.run`, `start`, `startSession`, `runSession` and
  `reconnect` methods, with automatic client binding on `createWorker` and
  in-memory harness registration. Supply `{ client }` or call `bindClient`
  for explicit defaults; `agent.client(sdk)` remains supported.

- Interactive Next.js `useChat` starter with native approval/denial controls,
  run ID, reader status/reconnect and a matching AI SDK React dependency.
- Supported public settings wrapper/getter defaults for `attachDurability` and
  `extractToolLoopAgentSettings`, with explicit overrides and no reads of the
  current native SDK's private settings field.
- `attachDurability(nativeAgent, { name })` inherits the supported settings of a
  native `ToolLoopAgent` through its public `settings` getter, available from
  `ai@7.1.1`. Earlier releases, including all of SDK 6, still require explicit
  settings.
- `npm run test:dts` for authenticated Azure Managed DTS E2E qualification,
  sharing the emulator scenarios and adding durable-tool/native attachment,
  child/custom orchestration, parallel approvals and claim-check wire assertions.
  Opt-in restricted traces record root/child instance IDs and timings.
- `DurableTaskAgent` / `defineDurableTaskAgent` as the primary names; `DurableAgent` /
  `defineDurableAgent` remain as deprecated, identity-preserving aliases.
- AI SDK 6 and 7 compatibility, including V4 model test helpers and SDK 7 option aliases
  (`instructions`, `runtimeContext`, `telemetry`, `include`).
- Native provider retries, recoverable tool errors, explicit fatal errors and configurable
  step budgets with graceful exhaustion.
- Native tool approval/denial parts, parent-visible child approvals and parallel approval
  batches that publish each decision immediately under a shared timeout.
- Automatic 512,000-byte generation budgets and worker-side claim checks for tool outputs
  above 32,768 bytes when a history store is configured.
- Turn-local `prepareStep`, parsed agent/tool context schemas and native final-event
  aggregation.
- Browser transport: persisted approval/deferred tokens, tool-result submissions,
  framed mid-part stream resume and latest-message-only submission by default.
- Optional `logger` on `MCPClientPool`, `PostgresHistoryStore`/`PostgresDecisionStore`
  and background MCP cleanup; callers handle PostgreSQL/Redis connection errors.

### Changed

- Package name and source repository are now `ai-sdk-azure-durable-task` in
  [vercel-labs/ai-sdk-azure-durable-task](https://github.com/vercel-labs/ai-sdk-azure-durable-task).
  Update package installations and all subpath imports to the new name.
- Removed Microsoft-specific contribution, support, and internal release pipeline
  boilerplate; package qualification uses independent public-registry consumers.
- Browser transport documents the exact native `ChatTransport` trigger contract;
  deprecated direct-call overloads preserve legacy tool-result/approval triggers.
- Public Preview (`0.1.0`): APIs, behaviors, packaging and support may change or
  be retired before General Availability.
- `ai` (`>=6.0.303 <8.0.0`) is the only peer dependency. PostgreSQL/Redis
  adapters use caller-supplied structural pools/connected clients; callers own
  connection setup, errors and shutdown. `connectionString`/`url` construction
  is removed. `MCPClientPool` now requires a caller-supplied structural client
  factory instead of an MCP configuration object.
- Removed app workspaces and `pg`, `@types/pg`, `redis`, `@ai-sdk/mcp` dependencies;
  Next.js/worker integration lives in SDK docs/examples and direct SDK tests.
  All direct/development dependencies are pinned exactly. Patched PostCSS remains
  development-only through Vitest/Vite, not in the published SDK dependency graph.
- UI stream deltas are coalesced; request/response bodies are excluded from telemetry by
  default and trace headers are opt-in.
- Repository tooling targets the public npm registry; the internal registry
  configuration, lockfile normalization script and `check:package` registry policy
  were removed.

### Fixed

- HTTPS example runtimes now authenticate both Azure-managed builders instead
  of passing anonymous credentials; Azure CLI acceptance no longer requires
  unrelated service-principal environment variables.
- Parallel approval gates re-arm only the invalid-token waiter and no longer lose sibling
  approvals; batch timeouts fire once and publish every denial.
- Session turns and parked approval streams close without reader timeouts; resume uses
  the consumed cursor.
- Sources and finish reasons are preserved through the stream pipeline.

## [0.1.0]

Initial experimental release. This entry does not announce public npm publication or
hosted production qualification.

### Added

- `DurableAgent` and `runInOrchestration` with native AI SDK tools, model turns,
  structured output, approvals and deterministic activity checkpoints.
- `durableGenerateText` for durable text generation inside orchestrations.
- Separate `/client`, `/worker`, `/transport` and `/testing` entry points isolating Node
  clients, long-lived workers, browser UI transport and test harnesses.
- `/stores/sqlite` and `/stores/postgres` history storage; `/streaming/redis` shared UI
  event broker.
- Next.js and worker starter apps demonstrating split hosting and shared storage.
- Operational documentation and ADRs 0001–0007.