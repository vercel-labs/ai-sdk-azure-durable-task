import { afterEach, expect, it, vi } from "vitest";
import { AzureCliCredential, DefaultAzureCredential } from "@azure/identity";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DurableTaskAzureManagedClientBuilder, DurableTaskAzureManagedWorkerBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { connectionOptions, runtime } from "../examples/common.js";
import { liveTestConfiguration, liveRuntime } from "./live-dts.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("cleared hosted variables cannot turn a requested emulator run into an in-memory run", () => {
  expect(liveTestConfiguration({ DTS_ENDPOINT: "", DTS_HOSTED_ENDPOINT: "", DTS_EMULATOR: "1" })).toEqual({
    requested: true, options: { endpoint: "127.0.0.1:18080", taskhub: "vercel-ai" },
  });
  expect(liveTestConfiguration({}).requested).toBe(false);
  expect(liveTestConfiguration({
    DTS_ENDPOINT: "https://example.durabletask.io", DTS_EMULATOR: "1",
    DTS_HOSTED_TASKHUB: "hosted", DTS_TASKHUB: "local",
  }).options).toEqual({ endpoint: "https://example.durabletask.io", taskhub: "hosted" });
  expect(() => liveTestConfiguration({ DTS_ENDPOINT: "http://127.0.0.1:18080" })).toThrow("HTTPS");
});
it("preserves data-plane readiness failures and closes the client before starting a worker", async () => {
  const failure = new Error("PERMISSION_DENIED: missing task hub RBAC");
  const client = { getOrchestrationState: vi.fn().mockRejectedValue(failure), stop: vi.fn().mockResolvedValue(undefined) };
  const worker = { start: vi.fn(), stop: vi.fn() };
  vi.spyOn(DurableTaskAzureManagedClientBuilder.prototype, "build")
    .mockReturnValue(client as unknown as ReturnType<DurableTaskAzureManagedClientBuilder["build"]>);
  vi.spyOn(DurableTaskAzureManagedWorkerBuilder.prototype, "build")
    .mockReturnValue(worker as unknown as ReturnType<DurableTaskAzureManagedWorkerBuilder["build"]>);
  await expect(runtime([], { endpoint: "http://127.0.0.1:18080", taskhub: "test" })).rejects.toBe(failure);
  expect(worker.start).not.toHaveBeenCalled();
  expect(worker.stop).not.toHaveBeenCalled();
  expect(client.stop).toHaveBeenCalledOnce();
});

it("live runtimes never silently use the in-memory harness", async () => {
  await expect(liveRuntime([], { endpoint: "", taskhub: "test" })).rejects.toThrow("no in-memory fallback");
});

it("keeps emulator connections anonymous and selects credentials only for HTTPS", () => {
  vi.stubEnv("DTS_CREDENTIAL", "default");
  expect(connectionOptions({ endpoint: "127.0.0.1:18080", taskhub: "test" })).toEqual({
    endpoint: "http://127.0.0.1:18080", taskhub: "test", credential: null,
  });
  expect(connectionOptions({ endpoint: "https://example.centralus.durabletask.io", taskhub: "test" }).credential)
    .toBeInstanceOf(DefaultAzureCredential);
  vi.stubEnv("DTS_CREDENTIAL", "azure-cli");
  expect(connectionOptions({ endpoint: "https://example.centralus.durabletask.io", taskhub: "test" }).credential)
    .toBeInstanceOf(AzureCliCredential);
});

it("honors an explicitly supplied credential without constructing a default chain", () => {
  const credential = { getToken: async () => null };
  expect(connectionOptions({ endpoint: "https://example.durabletask.io", taskhub: "test", credential }).credential).toBe(credential);
  expect(() => connectionOptions({ taskhub: "test" })).toThrow("endpoint is required");
});

it.each([undefined, "http://127.0.0.1:18080"])("test:dts fails rather than falling back when endpoint=%s", endpoint => {
  const env = { ...process.env };
  delete env.DTS_HOSTED_ENDPOINT;
  delete env.DTS_ENDPOINT;
  if (endpoint) env.DTS_ENDPOINT = endpoint;
  env.DTS_EMULATOR = "127.0.0.1:18080";
  const result = spawnSync(process.execPath, ["--import", "tsx",
    fileURLToPath(new URL("../scripts/run-dts-tests.ts", import.meta.url))], { env, encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("No emulator fallback");
});
