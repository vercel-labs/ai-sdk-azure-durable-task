# Architecture and internals

```mermaid
flowchart LR
  C[Typed client / handle] --> D[Durable Task Scheduler]
  D --> G[async generator turn stepper]
  G --> M[model_step activity: one native AI SDK turn]
  G --> A[approval event / timer race]
  A --> T[ordered whenAll tool activities or child orchestrations]
  T --> G
  M --> H[HistoryStore snapshots or inline JSON]
  T --> H
  M --> S[live UI chunk transport]
  G --> B[bounded 7500-byte customStatus]
```

`src/agent.ts` owns registration, model/tool activities and the deterministic
generator. AI SDK generateText/streamText run **only in activities**, with
stepCountIs(1), native tool schemas and no execute/needsApproval callbacks.
Complete response messages preserve provider-specific metadata. A distinct
pending-work descriptor excludes provider-completed and SDK error results.
Validated/transformed native inputs are not parsed again. `src/steps.ts` records
explicit StepResult getters as JSON DTOs with usage, dates and media. Worker
prepareStep/stopWhen/hooks see complete persisted native steps across generations.
Prepared experimental_context is lossless-JSON validated and retained both on
step DTOs and RunState. Every tool mode and approval sees the effective context.
An outer stop always finalizes output before returning or invoking final hooks;
structured-output failures retain the bounded correction path.
The generator receives unresolved client calls and gates every approval before scheduling
any effects, so an upgrade cannot abandon a half-dispatched batch.

Tools are created in index order and awaited via native whenAll. Results occupy
their original slots even if workers finish out of order. Chunking bounds
outstanding activity count. Pure inline helpers rerun on replay; durable tools
replay recorded TaskCompleted results. RetryPolicy retries only the failed task.

`src/approvals.ts` races approval, upgrade and timer Tasks. The winning event
cancels the losing timer. Losing event waiters are removed by identity from
the SDK `_pendingEvents` object or Map. Version/generation/step/invocation tokens
bind decisions to a gate rather than only a reusable toolCallId. The adapter fails if the pinned contract
changes; it never optional-chains into a silent no-op.

`src/history.ts` stores immutable, content-addressed message snapshots and CAS
thread heads. Snapshots include both messages and encoded steps. File publication
uses a completed sibling temp file plus hard link (snapshot) or locked rename
(head). Init, append and commit are separate activities. File/SQLite I/O
never runs during orchestration replay. Pointer inputs/results retain compact
references; the full transcript exists off the DTS wire. Inline mode needs no
external store but repeatedly sends growing arrays.

Limits roll complete owned agent/session workflows using continueAsNew(...,
true). An instance ID stays the same; its execution ID changes. Native child
IDs derive from the generation's execution ID and sequence, avoiding deeply
nested parent-name growth. Migration resumes a saved pending turn, preserving
completed work and requiring a new decision for changed effects.
The entire active version's configuration and store is selected at every worker
boundary; registration retains the union of old/new activity and child names.
Preflight traverses the complete retained graph and rejects name/version
conflicts before touching the worker. Canonical per-name dispatch tables route
activities/orchestrators by recorded version, coalescing old/new child objects
without renaming already-scheduled work. Child descriptors build the child's
own version-selected state and record explicitly bound/mapped dependency input.
Migration functions and target-version availability are canonical per worker
too. Old execution closures remain unchanged but consult that registry at the
upgrade gate; the continued generation dispatches to its target handler. All
retained declarations are preflighted for conflicting function identities,
avoiding first-registration-wins migration behavior.
Composition allocates a replay-safe invocation ID for unique effect keys.
Session turns are queued with independent IDs and bounded completion tracking;
terminal model turns count toward rollover without resetting global steps.

`src/testing/index.ts` uses SDK InMemoryOrchestrationBackend with actual
OrchestrationExecutor and ActivityExecutor instances, actual Registry lookup,
and protobuf HistoryEvent logs. It adds concurrent activity draining,
stepNext controls, execution counters and archived generations for measurement.
It is not a simplified agent loop pretending to be DTS.
