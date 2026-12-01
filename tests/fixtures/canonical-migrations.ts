import { tool } from "ai";
import { z } from "zod";
import { DurableAgent, InMemoryHistoryStore, Limits } from "../../src/index.js";
import type { MigrationInput } from "../../src/types.js";
import { calls, scriptedModel, text } from "../../src/testing/index.js";
import { toolValues } from "../../examples/common.js";

export function canonicalMigrations(name: string) {
  const effects: string[] = [];
  const oldStore = new InMemoryHistoryStore(), newStore = new InMemoryHistoryStore();
  const schema = z.object({ amount: z.number() });
  const oldModel = scriptedModel(prompt => {
    const values = toolValues(prompt);
    if (!values.length) return calls({ name: "prepare", id: "prepare", input: {} });
    if (values.length === 1) return calls({ name: "work", id: "same", input: { amount: 1 } });
    return text(`v1:${values.join(":")}`);
  });
  const old = new DurableAgent({
    name, version: "v1", model: oldModel, historyStore: oldStore,
    temperature: 0.1, limits: new Limits({ maxSteps: 4 }), approvalTimeoutMs: 30_000,
    tools: {
      prepare: tool({ inputSchema: z.object({}), execute: () => { effects.push("v1.prepare"); return "prepared"; } }),
      work: tool({ inputSchema: schema, needsApproval: true, execute: ({ amount }) => { effects.push(`v1.work:${amount}`); return `old:${amount}`; } }),
    },
  });
  const newModel = scriptedModel(prompt => text(`v2:${toolValues(prompt).join(":")}`));
  const migrate = ({ state, payload }: MigrationInput) => {
    const pending = state.pendingTurn?.calls[0];
    if (!pending) throw new Error("Migration requires a pending tool call");
    pending.input = schema.parse(payload);
    return state;
  };
  const latest = new DurableAgent({
    name, version: "v2", model: newModel, historyStore: newStore,
    temperature: 0.9, limits: new Limits({ maxSteps: 3 }), approvalTimeoutMs: 60_000,
    tools: {
      prepare: tool({ inputSchema: z.object({}), execute: () => { effects.push("v2.prepare"); return "new preparation"; } }),
      work: tool({ inputSchema: schema, needsApproval: true, execute: ({ amount }) => { effects.push(`v2.work:${amount}`); return `new:${amount}`; } }),
    },
    previousVersions: { v1: old.config }, migrations: { "v1->v2": migrate },
  });
  return { old, latest, oldModel, newModel, oldStore, newStore, effects, migrate };
}
