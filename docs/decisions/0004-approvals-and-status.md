# ADR 0004: approvals and bounded status
Status: Accepted, 2026-10-19.

Scoped external events race durable timers. Cancel losing timers and prune
losing pending-event tasks using an explicit SDK 0.4 compatibility adapter.
Support boolean/predicate approval and deferred tools without execute.
Bound every customStatus to 7,500 UTF-8 bytes using field clamps, event eviction,
preview shrinking and an emergency floor. Clip by code point, never split a
surrogate pair. Expose pending-call identity even when argument previews shrink.
Status is a bounded window; clients must detect cursor gaps.

Evaluate boolean/async approval predicates on workers with native pre-turn
messages, persisting decisions for replay. Every event/payload is scoped by a
token bound to agent, invocation, version, generation, step and call ID. Reject
stale UI tokens and discard mismatched carryover events. Migration requires a
fresh gate even when an old deferred tool becomes executable. The waiter
adapter supports Map and record storage and removes only the exact task.
Retain at most 32 session completion IDs alongside the latest completed ID.
