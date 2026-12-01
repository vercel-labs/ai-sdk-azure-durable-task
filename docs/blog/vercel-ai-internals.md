# What the Vercel AI SDK actually builds before I add durability

I cannot preserve a framework's semantics if I treat it as a function
that returns some text.
AI SDK 6 builds a loop: normalize messages, call a provider,
interpret tool calls, execute or defer work, assemble native results,
evaluate stopping conditions, and possibly call the provider again.
Durability has to preserve that protocol, not just the final string.

This article follows the installed `ai` 6.0.303 behavior.
The manifest accepts `ai: >=6.0.303 <8.0.0`, covering SDK 6 and 7;
the lockfile selects SDK 6 for these native examples.
Source references below describe that installed version,
not a permanent guarantee about every future SDK.
The companion is
[`vercel_ai_primitives_demo.ts`](examples/vercel_ai_primitives_demo.ts).

## 1. The first thing I keep native

A normal tool is a schema plus an execution callback.
The schema informs the provider and validates the returned input.
The callback is local executable code.
Those are related capabilities, not the same wire object.

Here is a complete native loop, with no DTS involved:

<!-- runnable: native-loop -->
```ts
import assert from "node:assert/strict";
import { generateText, tool, stepCountIs } from "ai";
import { z } from "zod";
import {
  scriptedModel, calls, text,
} from "ai-sdk-azure-durable-task/testing";

let executions = 0;
const result = await generateText({
  model: scriptedModel(prompt =>
    prompt.some(message => message.role === "tool")
      ? text("42")
      : calls({
          name: "double",
          id: "double-1",
          input: { value: 21 },
        })),
  prompt: "Double 21",
  tools: {
    double: tool({
      inputSchema: z.object({ value: z.number() }),
      execute: ({ value }) => {
        executions++;
        return value * 2;
      },
    }),
  },
  stopWhen: stepCountIs(3),
});
assert.equal(result.text, "42");
assert.equal(executions, 1);
assert.equal(result.steps.length, 2);
console.log(result.text, result.steps.length);
```

`stepCountIs(3)` does not force three model requests.
The terminal text-only response finishes after two.
The condition is an exact-count predicate in this SDK,
not a generic greater-than-or-equal maximum.

## 2. `generateText` is a protocol interpreter

The result includes messages, steps, usage, response metadata and finish reason.
Tool calls are correlated through `toolCallId`.
Provider reasoning signatures and provider metadata can be necessary
for the next request, even if I do not render them in a UI.

The adapter therefore keeps native `response.messages`.
It does not reconstruct a conversation from `result.text` plus a list of names.
In .NET terms, dropping everything but the text would resemble flattening
`ChatResponse.Messages` into `string` and expecting tool invocation to survive.
That is the wrong abstraction boundary.

## 3. A tool call is not necessarily pending client work

Three examples taught me to distrust the naive loop:

| Native call | Who already handled it? | Adapter action |
|---|---|---|
| `providerExecuted` with a native result | Provider / SDK response | Preserve the result; do not schedule it |
| Invalid input call | SDK validation path | Preserve native error result |
| Unknown tool name | SDK tool resolution path | Do not append another fabricated error |

The pending-work DTO is separate from `generated.response.messages`.
Only unresolved client calls enter the durable tool scheduler.
The descriptor retains provider options and approval requirements.
This is especially important when `finishReason` is still `tool-calls`
but every result has already been supplied.

A stopping condition can make that turn terminal.
The adapter must still finalize `generated.text ?? ""`
or validate the structured output.
Returning an unset `undefined` because the call list is empty is not acceptable.

## 4. Schema transforms happen once

Consider this schema fragment:

```ts
// Schema excerpt: the provider sends a string, execute receives a number.
const inputSchema = z.object({
  value: z.string().transform(Number),
});
```

The native SDK parses raw provider JSON and hands `call.input` to the adapter.
That value has already been transformed.
Parsing the number against the original string schema a second time fails.
With a non-idempotent transform it can silently produce a different value.

Durable, activity-inline and orchestrator-inline paths all consume
the validated/transformed value.
A raw human `overrideArgs` is different: it crosses a new validation boundary,
so it is parsed once.
This is the TypeScript analogue of not running a C# model binder twice
over an already constructed domain value.

## 5. Native output formatting is part of the protocol

The installed `createToolModelOutput` defaults are precise:

```text
"hello"      -> { type: "text", value: "hello" }
42           -> { type: "json", value: 42 }
undefined    -> { type: "json", value: null }
null         -> { type: "json", value: null }
```

`undefined` is not an empty text result in this version.
The adapter's `toToolResultMessage` mirrors those defaults.
A custom `toModelOutput` is authoritative and may return text,
JSON, native content blocks or execution-denied output.
Provider metadata on the call becomes provider options on the result part.
Do not stringify an image result and call that multimodal parity.

For MCP, the worker uses the caller-supplied MCP tool's conversion.
That preserves content/image-data blocks before the result crosses DTS.
The external service itself still needs its own integration test.
`MCPClientPool` accepts a structural `MCPClientLike` factory with `tools()` and
`close()` methods. The host chooses an SDK-compatible MCP client; this package
does not depend on `@ai-sdk/mcp`.

## 6. `streamText` has two different consumers

The model activity can use `streamText`.
It consumes the stream to assemble a completed durable turn.
That completed turn is what the scheduler records.
Live UI chunks are a separate transport through a `StreamPublisher`.

```text
provider chunks -> worker -> optional live stream transport -> browser
                        |
                        +-> completed turn -> DTS history
```

A browser cursor and a durable checkpoint cursor are not interchangeable.
`handle.stream({ cursor })` reads bounded checkpoint summaries.
`toUIMessageStreamResponse` uses a configured live subscriber,
or falls back to a final-answer response when one is unavailable.
The in-memory stream broker is useful locally, not a distributed bus.
The adapter also ships Redis Streams and a browser-only `DurableChatTransport`.
Chunks publish after a model step is assembled and recorded. On reconnect, the
server inserts the assistant `start` and any missing `text-start` or
`reasoning-start` before unread deltas. It does not replay consumed text.
Restore the cached partial message with its stable ID alongside the cursor;
without that message cache, restart at cursor zero. A parked approval does not
publish the assistant's final `finish`.

My C# analogy is the distinction between `IAsyncEnumerable<ChatResponseUpdate>`
and an orchestration's persisted activity result.
Streaming the updates does not make each token a durable checkpoint.

## 7. `ToolLoopAgent` retains configuration, not magic

The native class packages a model, tools and loop settings.
The adapter supports an explicit retention path:

```ts
// Configuration excerpt; retainedSettings supplies model and tools.
const agent = defineDurableAgent({
  name: "retained",
  ...retainedSettings,
});
const attached = attachDurability(nativeAgent, {
  name: "retained_native",
  ...retainedSettings,
});
```

`extractToolLoopAgentSettings` checks retained tools against the dependency type.
It does not cast past incompatible `depsFactory` definitions.
Private fields on a `ToolLoopAgent` are not an extraction API.
If an agent or wrapper exposes a public `settings` getter, `attachDurability`
inherits supported settings from it and applies explicit overrides afterward.
That includes the model, output, loop hooks, context and approval rules.
An opaque native agent still requires the retained object above.
`DurableTaskAgent` and `defineDurableTaskAgent` are the canonical names;
the shorter names shown here are deprecated aliases.

## 8. `prepareStep` belongs on the worker

`prepareStep` can inspect earlier native step results and change
the next model, messages, active tools or provider options.
It can also return durable-safe call-setting overrides.
Those choices happen before each single-step SDK invocation.

```ts
// Settings excerpt; no I/O runs in the replay generator.
prepareStep: ({ stepNumber, experimental_context }) => ({
  temperature: stepNumber === 0 ? 0 : 0.2,
  experimental_context: {
    ...(experimental_context as { phase: string }),
    phase: stepNumber === 0 ? "research" : "compose",
  },
}),
```

The effective `experimental_context` is checked for lossless JSON serialization.
It is persisted in both state and the encoded native step summary.
That same effective value reaches `needsApproval`, all three execution modes,
`onStepFinish`, `stopWhen`, `onFinish` and the next `prepareStep`.
I do not serialize a request-scoped object with methods under that name.
Live service clients belong in worker dependencies.

SDK 7 calls the context `runtimeContext` and adds `toolsContext`.
Agent `contextSchema` validates runtime context; each tool's `contextSchema`
validates its scoped context before approval and execution.
`prepareStep.stepNumber` and `steps` describe the current conversation turn;
`totalStepNumber` continues across turns and generations. Prepared instructions
and context survive rollover. At turn completion, `onEnd.totalUsage` sums every
step in that turn instead of reporting only the final model response.

## 9. Preserve ordinary call settings too

The durable-safe settings are:

| Group | Names |
|---|---|
| Sampling | `temperature`, `topP`, `topK`, `seed` |
| Output bound | `maxOutputTokens`, `stopSequences` |
| Penalties | `presencePenalty`, `frequencyPenalty` |
| Transport metadata | `headers` |

They can come from retained configuration, run `callSettings`,
functional options, and step preparation.
They reach both `generateText` and `streamText` in the worker.
Do not put long-lived credentials in persisted headers.

Native `maxRetries` is supported and defaults to 2 inside the model activity.
`modelRetryPolicy` separately retries the whole activity. Set `maxRetries: 0`
when the durable activity should be the only retry owner; otherwise the two
budgets multiply provider attempts.
Native `abortSignal`, a run-wide `timeout`, `prepareCall` and `callOptionsSchema`
are explicitly rejected rather than silently ignored.
Tool timeout and cooperative cancellation are owned separately.

## 10. Approval predicates see the right messages

Native `ToolExecutionOptions.messages` means the pre-assistant-turn history.
It is not the same thing as the transcript after appending the current calls.
That difference can alter a policy predicate or authorization check.

The model activity evaluates async `needsApproval` against pre-turn messages.
The tool activity receives the same semantic view.
Replay consumes the persisted decision; it does not await the predicate again.
The approval event carries a gate identity so old decisions cannot drift
into a new generation with the same call ID.
SDK 7-style agent `toolApproval` accepts a boolean, predicate or per-tool map.
If a map entry or predicate returns `undefined`, evaluation falls back to the
tool's own `toolApproval` or `needsApproval`. An explicit false/approved decision
does not fall back. The resolved requirement is persisted with the model turn.

The browser detects `approval-responded` parts on ordinary `submit-message`
calls, submits all newly responded tokens, and remembers successful submissions.
Deferred tools use `output-available` or `output-error` parts and their saved
gate tokens instead. These continuations reconnect the current run rather than
POSTing another conversation turn.

## 11. Native step objects are not plain JSON objects

Some native result values expose prototype getters.
Blindly spreading or stringifying them can drop `toolCalls`,
`toolResults` or metadata that hooks and conditions need.
`src/steps.ts` explicitly reads the supported properties.
It encodes dates and binary files, usage, provider data and prepared context.
It decodes a native-shaped step view for worker callbacks.

Hooks run on workers and may run again if their activity is retried.
An `onFinish` callback that sends money still needs idempotency.
The final callback follows validated output,
not merely the first text-shaped result.
The transcript and step history are data, not captured callback closures.

## 12. Why I did not pause a V8 Promise

A Promise represents pending JavaScript work.
It does not expose a portable continuation that DTS can serialize.
A random provider SDK Promise is not a DTS `Task`.
Waiting for it inside replay would move nondeterminism into the wrong process.

The durable engine uses an ordinary async generator:

```ts
// Algorithm sketch, not a replacement implementation.
async function* loop(ctx, state) {
  const turn = yield ctx.callActivity("agent__name__model_step", state);
  const tasks = turn.calls.map(call =>
    ctx.callActivity("agent__name__tool__work", { state, call }));
  const results = yield whenAll(tasks);
  return { turn, results };
}
```

The real engine handles policies, gates, history pointers and correction loops.
The sketch only shows the yield boundary.
`Symbol.asyncIterator` is required by the DTS JS executor.
There is no microtask pump, arbitrary stack snapshot or V8 trampoline.
The .NET synchronization-context mental model helps explain the goal,
but it is not the JavaScript mechanism.

## 13. One model turn, then the outer durable loop

Inside `model_step`, tool execution and native approval hooks are stripped.
The native SDK is called with `stopWhen: stepCountIs(1)`.
It still validates inputs and produces native messages.
The outer generator schedules the unresolved work and re-enters the model.

After tool results, `finishStep` evaluates durable outer stop conditions
over persisted step DTOs.
Structured output failure gets a finite correction budget.
A terminal condition always runs output finalization,
including SDK-resolved call turns.
That is the contract which makes native loop settings meaningful here.

## 14. Read the actual boundary

```powershell
node --import tsx docs\blog\examples\vercel_ai_primitives_demo.ts
node --import tsx docs\blog\examples\dts_anatomy.ts
```

The first prints the native structured result `{ answer: 42 }`
after exactly two provider calls.
The second prints separate model/tool/model activity names and real events.
Read them together: one explains the semantics,
the other explains where those semantics get committed.

For implementation details, continue with [under the hood](under-the-hood.md).
For mismatches, use [four debugging questions](debugging-durable-agents.md).
My rule is simple: preserve the native protocol first,
then decide which operations deserve a durable boundary.
