# ADR 0003: selectable tools, dependencies and MCP
Status: Accepted, 2026-10-19.

Native tools default to durable activities. Pure synchronous helpers opt into
zero-RPC inline replay with throwing dependency guards; activity-inline has one
attempt. Worker depsFactory never runs during replay. Use deterministic
idempotency keys and native RetryPolicy; timeouts are cooperative cancellation.
Pool MCP connections on workers and record discovery separately from calls.
Dispose pools explicitly at shutdown, not from the deterministic generator.

Native inputs have already been transformed; only raw approval overrides are
validated again, once on the worker. Dependency-branded tools retain factory
compatibility and required serializable inputs through public generics. Setup,
hydration and execute share timeout/error ownership and exactly-once resource
cleanup (explicit callback, asyncDispose or dispose). Effect keys include agent
and deterministic invocation scope plus monotonic global step and call identity.
MCP discovery is single-flight and retryable, namespace routing is exact and
collision-checked, and native converters retain image/content outputs.
Contradictory local/durable policies raise exported PolicyConflictError.
