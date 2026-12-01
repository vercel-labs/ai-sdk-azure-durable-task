# ADR 0001: dual-surface native authoring
Status: Accepted, 2026-10-19.

Provide a typed DurableAgent registration/client facade and composable async
generator primitives over the same stepper. Preserve native AI SDK tools,
schemas, middleware and providers. Reject unsupported opaque configuration
rather than guessing. This matches Python's two surfaces without pretending
JavaScript can replace Python's asyncio trampoline.

All construction/attachment/extraction paths enforce dependency-branded tool
compatibility with the worker factory. Child tools with required dependency
input require a serializable binding or deterministic mapping at construction.
Ordinary native call settings are retained; retry and cancellation remain
adapter-owned rather than silently accepting incompatible native controls.
