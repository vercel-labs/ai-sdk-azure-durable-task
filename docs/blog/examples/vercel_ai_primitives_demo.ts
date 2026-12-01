import assert from "node:assert/strict";
import { generateText, tool, Output, stepCountIs, wrapLanguageModel } from "ai";
import { z } from "zod";
import { scriptedModel, calls, text } from "../../../src/testing/index.js";
import { toolValues } from "../../../examples/common.js";

const schema = z.object({ answer: z.number() });
const tools = { double: tool({ inputSchema: z.object({ n: z.number() }), execute: ({ n }) => n * 2 }) };
let requests = 0;
const model = wrapLanguageModel({
  model: scriptedModel(p => toolValues(p).length ? text('{"answer":42}') : calls({ name: "double", id: "double-1", input: { n: 21 } })),
  middleware: { specificationVersion: "v3", wrapGenerate: async ({ doGenerate }) => { requests++; return doGenerate(); } },
});
const result = await generateText({ model, prompt: "Double 21", tools, output: Output.object({ schema }), stopWhen: stepCountIs(3) });
assert.equal(result.output.answer, 42); assert.equal(requests, 2);
console.log("Native tool schema -> model turn -> execute -> tool result -> structured output:", result.output);
console.log("DTS intercepts between turns, not inside model middleware. Middleware runs on workers.");
