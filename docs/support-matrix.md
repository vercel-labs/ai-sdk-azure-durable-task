# Support matrix

> [!NOTE]
> **Public Preview:** `ai-sdk-azure-durable-task` `0.1.0` is pre-1.0
> Preview software for evaluation and feedback. APIs, behaviors, packaging
> and support may change or be retired before General Availability.
> The matrix describes Preview compatibility, not a GA support guarantee.

| Area | Supported | Boundary |
|---|---|---|
| Runtime | Node >=22.15, strict TypeScript, ESM; browser-only `/transport` | client/worker are Node-only, not Edge; SQLite is experimental only when constructed |
| AI SDK | >=6.0.303 <8.0.0; CI pins 6.0.303 and 7.1.1; v3 models on 6/7 and v4 models on 7 | AI SDK 4/5/8 unsupported; hosted providers require separate qualification |
| Native loop settings | retained call settings, defaults from the public `ToolLoopAgent.settings` getter (`ai` >=7.1.1) or a public settings wrapper, effective JSON prepared context, worker hooks, validated output after outer stop | explicit retention for opaque agents and AI SDK releases without the getter; no private ToolLoopAgent field reads or prepareCall interception; DTS-owned retry/cancellation |
| DTS | JS/azuremanaged 0.4.0 locked | private waiter adapter intentionally version-sensitive |
| Tools | native tool, durableTool, pure sync local, worker single-attempt local | async local orchestrator helpers rejected |
| Output | native Output.object parsing, correction turns, typed client revalidation | custom parser logic must be deterministic and JSON-compatible across replay |
| Approvals | predicates, full pending payload, token-required approvePending, shared atomic decision receipts, typed conflicts, timeout/deferred calls | app supplies identity/authorization/CSRF; event delivery remains at least once, not a Postgres/DTS transaction |
| Conversation | inline/stored message and step history, queued correlated sessions | one writer per stored thread; status retains 32 completed turn IDs |
| Stores | memory/file/SQLite and tenant/namespace-scoped Postgres via caller-owned `PgPoolLike`/`PgClientLike`; shared immutable/CAS contracts; explicit pinned Postgres trim | no pg dependency; caller creates/configures/closes pools; local stores are not cross-host storage |
| MCP | caller-supplied `MCPClientLike` factory, single-flight discovery, exact collision-checked routing, native multimodal results, activity retry/timeout policy | no @ai-sdk/mcp dependency; pool closes factory-created connections; tests inject a compatible client, not a real external MCP server |
| Streaming | memory/Redis ordered brokers via caller-supplied connected `RedisClientLike`, coalescing, cursors/retention gaps, turn/approval boundaries, native approval parts and browser ChatTransport | no redis dependency; caller manages connection/errors/shutdown; model-step chunks publish after commit; incremental resume needs the existing assistant message |
| Web hosting | browser transport and Node client routes + separate long-lived worker | no Next.js/app workspaces in SDK repo; auth/tenant controls and platform identity/network setup are application work; Vercel route is never a worker |
| Operations | telemetry forwarding, opt-in W3C provider headers, exact worker attempt observers, engine-failure observer, terminate/purge | supply the installed SDK's telemetry integration/exporter; observers at least once; termination is not compensation |
| Graphs | native generator composition, child orchestrations with typed required DI binding | child input mappers must be replay-pure; not a port of Python pydantic-graph |
| Versions | complete old contracts/stores, coalesced same-name child versions, parked migrations and fresh approval | conflicting same-name+version configs rejected before registration; no arbitrary mid-activity replacement |
| Acceptance | original 133 cases retained, new shared-store/HTTP/UI/ops checks, local DTS + Postgres + Redis, built package consumers, gated hosted lane | no hosted Azure, commercial-model or external-MCP certification; scores require independent re-review |
