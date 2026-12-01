# Security and tenancy

For vulnerabilities, follow the [private reporting guidance](../README.md#security).
Do not put exploit details, credentials or customer data in
GitHub issues. This document describes application obligations, not a security
certification or a replacement reporting channel.

## Application boundaries

Authenticate every route, derive tenant and actor identity from trusted
server-side authentication, and authorize run ownership and reviewer permission
before accessing state or submitting a decision. Tenant membership alone is not
a per-subject resource ACL. The starter's auth provider intentionally fails closed
until the application supplies a real integration.

Bind human decisions to the currently published `approvalToken` and use shared
atomic decision receipts. A token is not identity or authorization. Do not expose
legacy token-optional approval APIs as production decision routes. Retrying a
decision must preserve its original instance/token and pass authorization again.

## Storage, transport and operations

Use explicit namespaces and tenant scope for shared stores. Restrict database and
Redis roles/network access, use TLS and configure persistence and retention.
Keep immutable history snapshots referenced by active or retained runs.
Reclaim Redis instance metadata only after runs and reconnect windows expire.

Routes and workers need separate least-privilege scheduler and store credentials;
worker identity does not grant route access. Keep provider credentials on workers,
not browser bundles or serialized orchestration inputs. Only `/transport` is
browser-safe; client/worker/store entry points are Node-only.

Do not log prompts, full tool inputs, credentials or trace baggage by default.
Trace headers and `actorSubject` audit fields are not authentication.
Disable telemetry input/output recording for sensitive workloads and retrieve
payloads only through authorized tooling.

An at-least-once tool effect needs downstream atomic idempotency. Termination,
purge and approval denial are not rollback of already committed external effects.
See [operations](operations.md), [limitations](limitations.md) and
[hosted DTS](Hosted-DTS.md).
