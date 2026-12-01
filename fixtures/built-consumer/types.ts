import { createDurableClient, type DTSClient } from "ai-sdk-azure-durable-task/client";
import { defineDurableAgent, createWorker, type WorkerOptions } from "ai-sdk-azure-durable-task/worker";
import { PostgresHistoryStore } from "ai-sdk-azure-durable-task/stores/postgres";
import { RedisStreamBroker } from "ai-sdk-azure-durable-task/streaming/redis";
import { DurableChatTransport } from "ai-sdk-azure-durable-task/transport";
import { scriptedModel, text } from "ai-sdk-azure-durable-task/testing";
import { z } from "zod";
// @ts-expect-error test harnesses are available only from the dedicated testing entry
import { createInMemoryHarness as rootHarness } from "ai-sdk-azure-durable-task";
void rootHarness;
export async function consumer(sdk: DTSClient) {
  const agent = defineDurableAgent({
    name: "typed_dist", model: scriptedModel(() => text("done")),
    depsFactory: (input: { tenant: string }) => ({ tenant: input.tenant }),
    tools: bind => ({ lookup: bind({ inputSchema: z.object({}), execute: (_input, { deps }) => deps.tenant }) }),
  });
  // @ts-expect-error built dependency input remains required
  agent.client(sdk).start("missing");
  const client = createDurableClient(sdk, { name: "typed_dist" });
  // @ts-expect-error built approval convenience requires the gate token
  await client.approvePending("run", { approved: true });
  void PostgresHistoryStore; void RedisStreamBroker;
  new DurableChatTransport();
}
export function bootstrap(options: WorkerOptions) { return createWorker(options); }
