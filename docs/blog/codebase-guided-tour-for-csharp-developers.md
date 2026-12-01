# A C# / .NET engineer's guided tour of the codebase

When I open a TypeScript execution library, I translate it into C# in my head.
That is useful until I translate too literally.
`Promise<T>` is not an orchestration Task.
An async generator is not an `async Task` method with unusual punctuation.
A Zod schema transform is not a second deserialization pass to repeat everywhere.

This tour keeps the useful analogies and names the dangerous ones.
It follows the implementation in this repository,
not a separate proposal for a .NET API.
The C# fragments are conceptual comparisons unless explicitly stated otherwise.

## 1. Start with the public surface

Open [`src/index.ts`](../../src/index.ts).
That is the package contract, much like the public members of an assembly.
The main families are agents, client/handle, policies, history stores,
status, MCP and testing.
Do not assume an internal type is public just because TypeScript can import it
through a repository-relative path.

| C# intuition | TypeScript spelling | What survives serialization? |
|---|---|---|
| `Task<T>` for ordinary I/O | `Promise<T>` | Result data only |
| Durable activity call | `yield ctx.callActivity(...)` | Scheduled task and receipt |
| `IAsyncEnumerable<T>` | `AsyncGenerator<Yield,Return,Next>` | Not the iterator object |
| `record` / DTO | `interface` plus plain object | JSON-compatible properties |
| Generic DI contract | `DurableToolDefinition<I,O,D>` | `DI`, not live `D` |
| JSON schema validator | `z.object(...)` | Schema stays worker-side |
| Child orchestration | `ctx.callSubOrchestrator` | Child input/output and history |
| `ContinueAsNew` | `ctx.continueAsNew(state, true)` | New-generation input, unread events |

In particular, interfaces and generics disappear at runtime.
The worker must validate external JSON even when TypeScript compiled cleanly.
That is familiar to anyone who has accepted JSON into a C# Web API.

## 2. `types.ts`: separate four generic roles

`DurableTaskAgent<T,O,DI,D>` keeps four axes:

```text
T  = native tool dictionary
O  = final output type
DI = serialized dependency input
D  = live worker dependency type
```

`DurableAgent` and `defineDurableAgent` remain deprecated aliases for
`DurableTaskAgent` and `defineDurableTaskAgent`. Existing runnable examples below
use those aliases; new application code should prefer the canonical names.
The declared `ai` peer range, `>=6.0.303 <8.0.0`, covers SDK 6 and 7.

`AgentConfig` holds the executable objects.
`RunOptions<DI>` describes caller input.
`RunState` is persisted orchestration data.
`WireResult` is what the scheduler returns.
`DurableAgentResult<O,T>` is the hydrated consumer view.

I would not merge these into one giant C# record.
Doing so makes it too easy to send a live connection or callback over gRPC.
The TypeScript split has the same purpose.

### Required options use conditional tuples

```ts
// Public type shape, simplified for reading.
type RunArguments<DI> = undefined extends DI
  ? [options?: RunOptions<DI>]
  : [options: RunOptions<DI>];
```

That is how a required tenant ID becomes a required call option.
It is not just optional documentation beside a nullable field.
`asTool` uses the same idea to require binding child dependency input.

## 3. `tools.ts`: AI functions with dependency evidence

Native `tool()` is closest to `AIFunctionFactory.Create`:
describe inputs, validate them, invoke code and return a model-visible value.
`durableTool` adds policy plus a dependency brand,
while remaining compatible with the native tool shape.

The symbol brand carries `(deps: D) => void`.
`CompatibleTools<T,D>` checks the required D for every tool.
`NoInfer<D>` prevents a tool from helpfully widening the factory type
until an invalid combination appears valid.
Attachment and extraction must keep that constraint too.

This complete example demonstrates factory inference without a cast:

<!-- runnable: csharp-di -->
```ts
import assert from "node:assert/strict";
import { z } from "zod";
import {
  defineDurableAgent,
} from "ai-sdk-azure-durable-task";
import { createInMemoryHarness } from "ai-sdk-azure-durable-task/testing";
import {
  scriptedModel, calls, text,
} from "ai-sdk-azure-durable-task/testing";

const seen: string[] = [];
const agent = defineDurableAgent({
  name: "typed_tenant",
  depsFactory: (tenantId: string) => ({ tenantId }),
  model: scriptedModel(prompt =>
    prompt.some(message => message.role === "tool")
      ? text("looked up")
      : calls({ name: "lookup", id: "lookup-1", input: {} })),
  tools: bind => ({
    lookup: bind({
      inputSchema: z.object({}),
      execute: (_input, { deps }) => {
        seen.push(deps.tenantId);
        return deps.tenantId;
      },
    }),
  }),
});
const h = createInMemoryHarness();
agent.register(h.worker);
await h.worker.start();
try {
  await agent.client(h.client).run("Lookup", { depsInput: "tenant-42" });
  assert.deepEqual(seen, ["tenant-42"]);
  console.log(seen);
} finally {
  await h.close();
}
```

The C# mental model is a new service scope per worker execution.
The serialized input selects the scope; it is not the scope itself.
Application authorization must validate that selection.
`depsCleanup` and supported disposal methods release resources.

## 4. Policy is validated at construction

`ToolPolicy` normalizes durable/local execution.
Ordinary native tools default to durable.
Attached inline policy and per-agent `toolPolicies` cannot contradict one another.
LOCAL with retry/timeout is a conflict, not an ignored setting.

| Mode | .NET analogy | Replay consequence |
|---|---|---|
| DURABLE | Activity with retry options | Committed receipt skips execution |
| LOCAL / ACTIVITY_INLINE | Worker activity without automatic retry | Still a recorded boundary |
| LOCAL / ORCHESTRATOR_INLINE | Pure helper inside orchestrator | Executes again during replay |

`createDepsProxy` throws on reads, writes, key enumeration and membership tests.
It prevents accidental use of injected live dependencies in inline code.
It cannot stop a developer importing a random HTTP client directly.
This code does not run in a deterministic sandbox.

## 5. `agent.ts`: constructor and active contract lookup

The constructor validates naming, concurrency, retained loop settings and policies.
`versionConfig(version)` resolves current or explicitly retained config.
Use it mentally every time you see `state.version`.
It is not safe to read every setting from the latest `this.config`.

Retained versions preserve model, tools, limits, store, policies,
approval timeout, model retry, MCP and structured-output budget.
This resembles maintaining old orchestrator implementations during deployment,
but it is an explicit registry rather than automatic assembly patching.

## 6. `collectRegistration` and `register`

The graph collector visits current/previous versions and child descriptors.
It accumulates configs and migration functions by identity.
Registration checks the full graph before mutating canonical metadata.
Then it installs physical named dispatchers and commits the per-worker records.

The handler selection is:

```text
physical name -> version -> exact retained closure/config
```

The migration lookup is:

```text
worker canonical record -> transition function + available target version
```

Those are intentionally different.
The old-first bug came from using an old handler's private migration dictionary.
Now old-first and latest-first see the same compatible migration capabilities.
Two different functions under `v1->v2` fail preflight.
Two identical function references are compatible.
Worker A's registrations do not leak capabilities into worker B.

## 7. `install`: think worker registrations, not reflection

`install` registers initializer, model step, tool execution,
history append, override validation and commit activities.
It also registers one owned orchestrator and optional MCP activities.
Retained executable tool definitions are unioned.
Child agents install their own versioned orchestration handlers.

For a .NET reader, this is closer to explicitly adding task activities
to a worker than scanning every class in an assembly.
The application can use the same registration contract with
the in-memory worker or Azure-managed worker builder.

## 8. `modelStep`: `IChatClient` work goes on the worker

This function loads messages and native step summaries.
It runs `prepareStep`, validates effective JSON context,
and computes model settings.
It invokes native `generateText` or `streamText` for one step.
The model activity owns provider nondeterminism and middleware execution.
`prepareStep.stepNumber` and `steps` start over for each session turn;
`totalStepNumber` keeps the global position. Agent `contextSchema` validates
runtime context, and tool `contextSchema` validates that tool's scoped context.
`onEnd.totalUsage` aggregates every step in the turn.

For `attachDurability`, a public `agent.settings` getter supplies supported
defaults, with explicit overrides taking precedence. A native instance's private
field does not qualify; retain its settings separately. `abortSignal`, a run-wide
`timeout`, `prepareCall` and `callOptionsSchema` are rejected because their
request-local semantics cannot simply cross the durable boundary.

```csharp
// Conceptual C# boundary, not an adapter API.
// IChatClient and HTTP credentials live in an activity/service scope.
var response = await chatClient.GetResponseAsync(messages, options);
// Return serializable protocol data to the orchestrator.
```

The native SDK parses tool schemas once.
The adapter keeps response messages and a separate unresolved-work descriptor.
Provider-completed results and invalid/unknown native error results are preserved.
`finalizeOutput` validates every terminal turn, even an outer custom stop.

## 9. `engine`: the async-generator Rosetta Stone

The native DTS JS executor calls `next()` on an async iterator.
The yielded value must be a native durable Task.
The value sent back is the completed Task's result.

```ts
// Structural comparison, not the full agent loop.
async function* process(ctx) {
  const quote = yield ctx.callActivity("quote", { sku: "A" });
  return yield ctx.callActivity("reserve", quote);
}
```

```csharp
// Conceptual Microsoft.DurableTask equivalent.
async Task<string> Process(TaskOrchestrationContext context)
{
    var quote = await context.CallActivityAsync<string>("quote", new { sku = "A" });
    return await context.CallActivityAsync<string>("reserve", quote);
}
```

Ordinary `await fetch(...)` inside the generator is not translated automatically.
There is no portable V8 continuation serialization.
The deterministic engine yields explicit native Tasks.
That is the mechanism to understand before trying to "simplify" the syntax.

## 10. `whenAll` preserves isolated retry domains

The engine records unresolved call order and schedules deterministic chunks.
`whenAll` joins each batch.
Output indices preserve the native call/result correlation.
Flight and hotel success are not reissued because the car failed.

```csharp
// Conceptual fan-out/fan-in, with durable activity tasks.
var bookings = await Task.WhenAll(flightTask, hotelTask, carTask);
```

The analogy is about fan-in.
Ordinary `Task.WhenAll` over HTTP tasks has no scheduler receipts.
The durable task sources matter more than the joining function's name.

## 11. `executeTool`: one structured lifetime

Read this function with `try/finally` highlighted.
The timer starts before dependency creation and message hydration.
The abort signal reaches the native execution options.
Immediate rejection ownership prevents setup failures turning into
unhandled timeout rejections later.
Cleanup supports explicit cleanup and async/sync disposal.

```text
timeout setup
  -> depsFactory
  -> hydrate pre-turn messages
  -> native execute / consume async output
  -> cleanup
finally: clear timeout and release any created resources
```

Cancellation is cooperative, just like `CancellationToken`.
A remote API may still commit after local cancellation.
The mutation key includes invocation scope to avoid sequential composition collisions.
Retries reuse that key; separate invocations get separate keys.

With a history store, the activity also claim-checks outputs larger than
`toolOutputOffloadThresholdBytes` (32,768 bytes by default) before completing.
It saves the full `ToolOutcome` and returns a small `__tool_output_ref__` value.
`__history_append` rehydrates it before saving the transcript and publishing
the tool result, so the large payload does not travel in the gRPC completion.

## 12. `approvals.ts`: `WhenAny` is only half the job

`approvalGates` arms all approval event waits together, with one shared upgrade
wait and durable timer. It repeatedly uses `whenAny` to consume whichever
decision arrives next. That is concurrent waiting, not a loop that blocks on the
first call before listening to the second. It publishes each resolution
immediately, but starts no batch tools until every gate resolves.
`approvalTimeoutMs` defaults to 86,400,000 milliseconds (24 hours).
`whenAny` returns the winning Task.
Then the code reads its result and checks the gate identity.
A losing timer is canceled with `timer.cancel()`.
Losing event waiters are pruned from the exact collection entry.

My .NET instinct is to remember that losing tasks do not vanish.
The same principle applies here, but the waiter cleanup uses
a deliberately tested private DTS JS compatibility seam.
The helper accepts `_pendingEvents` as a Map or a record.
An unsupported shape fails loudly.

```text
approval token = hash(agent + scope + version + generation + step + call)
```

A migration clears old approvals and republishes gates.
Authorization is not transported merely by preserving a tool call ID.
`overrideArgs` is raw input and gets one new schema-validation pass.
Already-transformed native input does not.
SDK 7-style `toolApproval` supports booleans, predicates and per-tool maps.
An undefined rule falls back to that tool's own `toolApproval` or `needsApproval`;
omitting a name from a map does not bypass the tool's approval requirement.

## 13. `asTool`: child input is explicit

`asTool` attaches a descriptor to a native tool definition.
Its descriptor knows the child orchestration name,
how to create initial state, how to collect registrations,
and how to summarize the child result.
The child receives its target version in persisted state.

If the child requires dependency input, options are mandatory:

```ts
// Parent-tool configuration excerpt.
const research = child.asTool({
  description: "Research for this tenant",
  depsInput: (_args, parent) => parent.depsInput as string,
});
```

The mapper is synchronous and pure.
`ChildToolContext.depsInput` is unknown, so a real application validates it
instead of trusting the illustrative cast.
The child factory then creates its own live dependencies.
Do not capture a parent's live service scope in the child descriptor.

## 14. `history.ts`: snapshots plus compare-and-swap heads

`put` is immutable; same key/different content fails.
`get` and `getSteps` hydrate data.
`head` selects the current snapshot for a thread.
`commitHead` compares the expected head before advancing it.

The file implementation uses sibling temporary files.
Snapshots publish via hard link after the complete write.
Head replacement uses an exclusive lock and atomic rename.
SQLite uses `BEGIN IMMEDIATE`, then commit or rollback.
It is built-in Node SQLite, not a native npm binding.

These are local fixtures with explicit limitations.
A production shared store needs its own durability, access control,
retention, concurrency and operational monitoring.
The protocol does not magically promote a local disk into a cloud database.

`PostgresHistoryStore` accepts a caller-owned `PgPoolLike` with `query` and
transactional `connect`/`release` methods. `RedisStreamBroker` accepts one
already-connected `RedisClientLike`; use separate broker instances for worker
publication and route reads if desired. Neither adapter closes the caller's
connection. There is no `pg` or `redis` dependency in the SDK.

Generation rollover is a different control. `stepsPerGeneration`,
`maxTurnsPerGeneration` (default 20), or `maxGenerationBytes` (default 512,000)
can trigger `continueAsNew` at a safe boundary. The byte checks cover accumulated
boundary results and serialized run state. They do not shrink a single
oversized activity result; the tool-output claim check handles that case.

## 15. `steps.ts`, `status.ts`, `streaming.ts`

`encodeStep`/`decodeStep` preserve native callback data, including getters.
`assertSerializable` protects cross-step prepared context.
`sumUsage` aggregates usage without discarding native structure.

`buildBoundedCustomStatus` produces at most 7,500 UTF-8 bytes.
`sliceUtf8` walks Unicode code points.
The recent events, previews and completed turn IDs are a projection.
They are not the event log or an audit archive.

`InMemoryStreamBroker` stores native UI chunks locally.
The bundled `RedisStreamBroker` supplies a shared publisher/subscriber.
Its retained log has ordered cursors, logical-event deduplication and gap
metadata. The separate browser `/transport` bridges an authenticated run route
and native SSE parser. On cursor resume, the server inserts missing
message/text/reasoning opening frames before unread deltas. Restore the cached
partial assistant with its stable ID, or use cursor zero without a cache.
The checkpoint cursor is different from the live chunk cursor.
Think operational status versus a streaming response channel.

`DurableChatTransport` POSTs only the newest user message by default.
It scans all approval responses rather than only the last tool part, remembers
submitted tokens, and submits deferred browser outputs with their gate tokens.
Child approvals are mirrored into the parent stream; authoritative decisions
carry the child's target instance. Reconnecting these continuations does not
create a new user turn.

## 16. `mcp.ts`: resolve exact routes and reuse connections

`MCPClientPool.borrow` owns active-use count and idle disconnect.
Connection creation and tool discovery are single-flight.
Discovery rejection resets its Promise for a later retry.
Closing with active calls fails rather than closing underneath execution.

`listTools` returns schemas.
`executeTool` invokes the native MCP tool and converts model output on the worker.
The engine builds an exact public-name-to-server/remote-name route table.
Prefix matching is insufficient when server keys contain separators.
Duplicate/colliding names fail explicitly.
Policy retry, timeout, abort signal and mutation context still apply.
The pool's factory returns a structural `MCPClientLike` implementing `tools()`
and `close()`. The application chooses its MCP client version; the SDK does not
depend on `@ai-sdk/mcp`.

## 17. `client.ts`: remote handle, not captured agent execution

`start` schedules; `run` schedules and waits.
`reconnect` attaches.
`runSession` sends uniquely identified turns.
`waitForResult` hydrates using the returned active version.
`approve` and deferred resolution check kind and optional stale token.
`upgrade` requires a parked boundary.

`stream` can emit a gap when summaries are evicted.
`waitForTurn` uses a bounded completion window.
`toUIMessageStreamResponse` bridges the configured live stream,
or returns a final-answer stream without inventing replayable tokens.
Permanent turn/audit storage belongs to the application.

## 18. `testing/index.ts`: real executors, honest limits

`InMemoryTaskHub` archives generations and exposes actual protobuf events.
`InMemoryWorker.stepNext` passes work through the SDK registry/executors.
`scriptedModel` implements native generation and streaming.
It does not bypass the SDK's schema, message or tool protocols.

That gives fast deterministic evidence.
The local emulator adds gRPC and separate-process recovery.
Neither proves hosted Azure networking, commercial model behavior,
or an external MCP endpoint. Redis/Postgres now have separate live local
contract/HTTP coverage; neither that nor the emulator proves production HA.
Keep those evidence layers separate in a review.

The split Next.js/worker starter is now in
`vercel-ai-durabletask-samples/apps`, keeping framework/driver packages out of
the SDK. The core runtime dependencies are the two Durable Task packages and
`@opentelemetry/api`, with only `ai` as a peer.
Read the [route factory](../../examples/09_nextjs_route_client.ts) for the
authenticated Node boundary and the
[useChat guide](../user-guide.md#reliable-streaming-and-nextjs-usechat) for the
complete session and SSE wiring.

## Maintainer cheat sheet

| Changing... | Read first | Regressions to keep |
|---|---|---|
| Native tool protocol | `modelStep`, `toToolResultMessage` | Resolved calls, transforms, metadata, undefined output |
| Loop settings | `prepareStep`, `finishStep`, `finalizeOutput` | Context, call settings, custom stop, structured correction |
| Dependency types | `CompatibleTools`, conditional tuples | Constructor/attachment/extraction/child negative types |
| Registration | Collector, canonical records, dispatch | Same-name children, both orders, conflict preflight |
| Approval | Gate race and handle methods | Stale token, carryover, timeout cleanup |
| Storage | Snapshot/head contract | Immutability, CAS, missing refs, atomic publication |
| Rollover | Session/model counters | Terminal steps, unread events, completion output |
| Execution boundary | `stepNext`, emulator builders | Real history, live gRPC, actual crash separately |

```powershell
npm run typecheck
npm run build
$env:DTS_EMULATOR = "127.0.0.1:18080"
$env:DTS_TASKHUB = "vercel-ai"
npm test
```

I finish the tour where I started: with the boundary.
The useful C# analogy is durable orchestration plus typed AI functions.
The dangerous one is assuming an ordinary JavaScript Promise became durable
because it was awaited near an orchestration context.
