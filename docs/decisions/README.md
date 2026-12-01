# Architecture decisions

1. [Dual native surfaces](0001-dual-surface-authoring.md)
2. [Deterministic generator turn stepper](0002-generator-turn-stepper.md)
3. [Tool durability, deps and MCP](0003-tools-deps-and-mcp.md)
4. [Approvals and bounded status](0004-approvals-and-status.md)
5. [State, streaming, sessions, subagents and versions](0005-state-streaming-subagents-versioning.md)
6. [MAF entity sessions, turn steppers and the hybrid model](0006-maf-entity-session-comparison-and-hybrid-model.md)

Decisions 0001–0006 are accepted. They adapt the verified Vercel research and
Python sibling architecture to the actual pinned TypeScript SDK contracts. See
the root engineering design for compatibility corrections and the support matrix
for implementation boundaries.

## Proposed integration sketches

7. [A Durable Task World for Workflow SDK: DTS and Durable Functions](0007-workflow-world-dts-and-durable-functions-sketch.md) — proposed for discussion with the Vercel Workflow / AI SDK team; not an implemented or accepted runtime change.
