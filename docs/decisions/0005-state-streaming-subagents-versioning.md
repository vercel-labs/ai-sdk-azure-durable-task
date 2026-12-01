# ADR 0005: state plane, sessions, streaming and versioning
Status: Accepted, 2026-10-19.

Inline messages need no extra infrastructure. Optional immutable HistoryStore
references keep DTS payloads constant-sized while client/worker hydrate content.
Ship memory, file and node:sqlite stores with conflict detection. Roll generations
via continueAsNew(state, true) and preserve unread events. Subagent tools create
real child orchestrations. Live UI chunks are worker-published; checkpoint
cursors reconnect independently. Retain previous version handlers and allow
explicit pure migrations only at a parked upgrade gate.

Snapshots persist native encoded step DTOs alongside messages (`getSteps`),
including explicit serialization of SDK prototype getters. File snapshots and
heads publish atomically. Versioned references resolve the correct old store;
draining selects the entire old contract and registers the union of handlers.
Queue each runSession invocation with its own turnId, count terminal model
steps toward generation limits and never reset the global step at rollover.
Benchmark the independent storage/rollover controls as a complete 2x2 matrix
with full transcript equality and external storage measurements.
