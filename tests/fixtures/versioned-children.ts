import { Output, tool, type ToolSet } from "ai";
import { z } from "zod";
import { DurableAgent, durableTool } from "../../src/index.js";
import { calls, scriptedModel, text } from "../../src/testing/index.js";
import { toolValues } from "../../examples/common.js";

export function versionedChildren(suffix = "") {
  const effects: string[] = [], scheduledChildIds: string[] = [];
  const childV1 = new DurableAgent({
    name: `researcher${suffix}`, version: "v1",
    output: Output.object({ schema: z.object({ report: z.string() }) }),
    model: scriptedModel(p => {
      const values = toolValues(p);
      if (!values.length) return calls({ name: "prepare", id: "prepare", input: {} });
      if (values.length === 1) return calls({ name: "legacy", id: "legacy", input: {} });
      return text(JSON.stringify({ report: `v1:${values.join(":")}` }));
    }),
    tools: {
      prepare: durableTool({ inputSchema: z.object({}), execute: (_input, { durable }) => {
        scheduledChildIds.push(durable.instanceId); effects.push("v1.prepare"); return "prepared";
      } }),
      legacy: tool({ inputSchema: z.object({}), needsApproval: true, execute: () => { effects.push("v1.legacy"); return "old"; } }),
    },
  });
  const childV2 = new DurableAgent({
    name: `researcher${suffix}`, version: "v2",
    output: Output.object({ schema: z.object({ summary: z.string() }) }),
    model: scriptedModel(p => toolValues(p).length ? text(JSON.stringify({ summary: `v2:${toolValues(p).join(":")}` })) : calls({ name: "modern", id: "modern", input: {} })),
    tools: { modern: tool({ inputSchema: z.object({}), execute: () => { effects.push("v2.modern"); return "new"; } }) },
  });
  const parentModel = () => scriptedModel(p => toolValues(p).length ? text(String(toolValues(p)[0])) : calls({ name: "research", id: "research", input: { prompt: "research" } }));
  const parentV1 = new DurableAgent<ToolSet>({
    name: `parent${suffix}`, version: "v1", model: parentModel(),
    tools: { research: childV1.asTool({ toModelOutput: result => result.output.report }) },
  });
  const parentV2 = new DurableAgent<ToolSet>({
    name: `parent${suffix}`, version: "v2", model: parentModel(),
    tools: { research: childV2.asTool({ toModelOutput: result => result.output.summary }) }, previousVersions: { v1: parentV1.config },
  });
  return { parentV1, parentV2, childV1, childV2, effects, scheduledChildIds };
}
