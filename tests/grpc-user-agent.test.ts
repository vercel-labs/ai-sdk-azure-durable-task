import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableTaskAzureManagedClientBuilder, DurableTaskAzureManagedWorkerBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { DurableTaskAgent } from "../src/agent.js";
import { createWorker } from "../src/worker.js";
import { scriptedModel, text } from "../src/testing/index.js";

function channelOptions(builder: object): Record<string, unknown> {
  return (builder as { _grpcChannelOptions: Record<string, unknown> })._grpcChannelOptions;
}

function expectFrameworkTokens(options: Record<string, unknown>): void {
  const tokens = String(options["grpc.primary_user_agent"]).split(/\s+/);
  expect(tokens).toEqual(expect.arrayContaining([
    "ai-sdk-azure-durable-task", "vercel-ai-sdk", "durabletask-js-azuremanaged",
  ]));
  expect(tokens.length).toBe(new Set(tokens).size);
}

afterEach(() => vi.restoreAllMocks());

describe("gRPC framework attribution", () => {
  it("configures worker and readiness client before the registration callback", async () => {
    let workerOptions: Record<string, unknown> | undefined;
    let clientOptions: Record<string, unknown> | undefined;
    const workerBuild = DurableTaskAzureManagedWorkerBuilder.prototype.build;
    const clientBuild = DurableTaskAzureManagedClientBuilder.prototype.build;
    const clientSetter = vi.spyOn(DurableTaskAzureManagedClientBuilder.prototype, "grpcChannelOptions");
    vi.spyOn(DurableTaskAzureManagedWorkerBuilder.prototype, "build").mockImplementation(function (this: DurableTaskAzureManagedWorkerBuilder) {
      workerOptions = channelOptions(this);
      return workerBuild.call(this);
    });
    vi.spyOn(DurableTaskAzureManagedClientBuilder.prototype, "build").mockImplementation(function (this: DurableTaskAzureManagedClientBuilder) {
      clientOptions = channelOptions(this);
      return clientBuild.call(this);
    });
    const service = createWorker({
      endpoint: "http://127.0.0.1:18080", taskhub: "telemetry", credential: null,
      register(builder) {
        expectFrameworkTokens(channelOptions(builder));
        expectFrameworkTokens(clientSetter.mock.calls[0]![0]);
        builder.grpcChannelOptions({ "grpc.keepalive_time_ms": 12345, "grpc.primary_user_agent": "my-app" });
      },
    });
    try {
      expectFrameworkTokens(workerOptions!);
      expectFrameworkTokens(clientOptions!);
      expect(workerOptions!["grpc.keepalive_time_ms"]).toBe(12345);
      expect(String(workerOptions!["grpc.primary_user_agent"]).split(" ")).toContain("my-app");
    } finally { await service.stop(); }
  });

  it.each([undefined, "my-app vercel-ai-sdk  my-app ai-sdk-azure-durable-task"])(
    "attributes a directly constructed worker and preserves custom options (%s)", existing => {
      const builder = new DurableTaskAzureManagedWorkerBuilder().grpcChannelOptions({
        "grpc.keepalive_time_ms": 12345,
        ...(existing ? { "grpc.primary_user_agent": existing } : {}),
      });
      const agent = new DurableTaskAgent({ name: "telemetry", model: scriptedModel(() => text("ok")) });
      expect(agent.register(builder)).toBe(builder);
      agent.register(builder);
      const options = channelOptions(builder);
      expectFrameworkTokens(options);
      expect(options["grpc.keepalive_time_ms"]).toBe(12345);
      if (existing) expect(String(options["grpc.primary_user_agent"]).split(" ")).toContain("my-app");
    },
  );
});
