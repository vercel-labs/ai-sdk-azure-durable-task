# ADR 0002: deterministic Option A
Status: Accepted, 2026-10-19.

Yield real DTS Tasks from async function*; run one AI SDK turn in a named model
activity with schema-only, execute-less tools and stepCountIs(1). AI SDK 6 does
not use the research's older maxSteps option. Parallel tools use whenAll with
bounded chunks. Preserve response messages verbatim. No V8 microtask trampoline
or exception suspension. Test with the real pinned executor.
