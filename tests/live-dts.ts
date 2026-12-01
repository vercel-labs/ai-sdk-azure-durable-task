import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runtime, type ExampleArgs, type Registrable } from "../examples/common.js";
import type { WorkerRegistration } from "../src/index.js";

export function liveTestConfiguration(env: NodeJS.ProcessEnv = process.env) {
  const hostedEndpoint = env.DTS_ENDPOINT || env.DTS_HOSTED_ENDPOINT;
  if (hostedEndpoint && new URL(hostedEndpoint).protocol !== "https:") throw new Error("Hosted DTS requires HTTPS");
  const requested = hostedEndpoint || env.DTS_EMULATOR;
  const endpoint = hostedEndpoint || (requested === "1" || requested === "true"
    ? "127.0.0.1:18080" : requested || "127.0.0.1:18080");
  return { requested: Boolean(requested), options: {
    endpoint, taskhub: (hostedEndpoint ? env.DTS_HOSTED_TASKHUB : undefined) || env.DTS_TASKHUB || "vercel-ai",
  } };
}

export function testDirectory(prefix: string): string {
  const directory = join(process.cwd(), ".work", `${prefix}-${randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

export async function liveRuntime(registrations: Registrable[], options: ExampleArgs,
  observeActivity?: (name: string, instanceId: string, output: unknown) => void) {
  if (!options.endpoint) throw new Error("Live tests require a DTS endpoint; no in-memory fallback");
  const seen = new Set<string>();
  const started = Date.now();
  const trace = (instanceId: string, operation: string): void => {
    if (process.env.DTS_TEST_TRACE === "1") console.info(JSON.stringify({
      endpoint: options.endpoint, taskhub: options.taskhub, instanceId, operation, elapsedMs: Date.now() - started,
    }));
  };
  const registration: Registrable = {
    register<W extends WorkerRegistration>(worker: W): W {
      const observed: WorkerRegistration = {
        addNamedOrchestrator: (name, fn) => worker.addNamedOrchestrator(name, fn),
        addNamedActivity: (name, fn) => worker.addNamedActivity(name, async (ctx, input) => {
          if (!seen.has(ctx.orchestrationId)) { seen.add(ctx.orchestrationId); trace(ctx.orchestrationId, name); }
          const output = await fn(ctx, input);
          observeActivity?.(name, ctx.orchestrationId, output);
          return output;
        }),
      };
      for (const item of registrations) item.register(observed);
      return worker;
    },
  };
  const env = await runtime([registration], options);
  const schedule = env.client.scheduleNewOrchestration.bind(env.client);
  env.client.scheduleNewOrchestration = async (name: string, input?: unknown, id?: string) => {
    const instanceId = await schedule(name, input, id);
    trace(instanceId, `schedule:${name}`);
    return instanceId;
  };
  return env;
}
