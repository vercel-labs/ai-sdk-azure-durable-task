import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ConsoleLogger, type Logger } from "@microsoft/durabletask-js";
import { DurableTaskAzureManagedWorkerBuilder, DurableTaskAzureManagedClientBuilder } from "@microsoft/durabletask-js-azuremanaged";
import { addGrpcUserAgent, GRPC_PRIMARY_USER_AGENT } from "./grpc-user-agent.js";
import { DEFAULT_DTS_CLIENT } from "./default-client.js";

export interface WorkerOptions {
  endpoint: string;
  taskhub: string;
  credential?: Parameters<DurableTaskAzureManagedWorkerBuilder["endpoint"]>[2];
  register(worker: DurableTaskAzureManagedWorkerBuilder): void;
  initialize?(): Promise<void>;
  close?(): Promise<void>;
  probes?: Record<string, () => Promise<unknown>>;
  port?: number;
  host?: string;
  logger?: Logger;
  shutdownTimeoutMs?: number;
  readinessTimeoutMs?: number;
}
export function createWorker(options: WorkerOptions) {
  const logger = options.logger ?? new ConsoleLogger(), timeout = options.readinessTimeoutMs ?? 1500;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2000) throw new Error("readinessTimeoutMs must be 1-2000 ms");
  if (options.probes && "scheduler" in options.probes) throw new Error("scheduler is a reserved readiness probe");
  const builder = new DurableTaskAzureManagedWorkerBuilder().endpoint(options.endpoint, options.taskhub, options.credential)
    .logger(logger).shutdownTimeout(options.shutdownTimeoutMs ?? 30_000)
    .grpcChannelOptions({ "grpc.primary_user_agent": GRPC_PRIMARY_USER_AGENT });
  const sdk = new DurableTaskAzureManagedClientBuilder().endpoint(options.endpoint, options.taskhub, options.credential)
    .logger(logger).grpcChannelOptions({ "grpc.primary_user_agent": GRPC_PRIMARY_USER_AGENT }).build();
  Object.defineProperty(builder, DEFAULT_DTS_CLIENT, { value: sdk, configurable: true });
  options.register(builder);
  addGrpcUserAgent(builder);
  const worker = builder.useWorkItemFilters().build();
  const probes = { ...options.probes, scheduler: () => sdk.getOrchestrationState("__readiness_probe", false) };
  const inFlight = new Map<string, Promise<unknown>>();
  async function checkReadiness(): Promise<void> {
    const checks = Object.entries(probes).map(([name, probe]) => {
      let job = inFlight.get(name);
      if (!job) {
        job = Promise.resolve().then(probe);
        inFlight.set(name, job);
        const release = (): void => { inFlight.delete(name); };
        // A timed-out dependency stays single-flight until its actual request settles.
        void job.then(release, release);
      }
      return job;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all(checks), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Readiness deadline exceeded")), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }
  let ready = false, started = false, stopping: Promise<void> | undefined;
  const health = createServer((request, response) => {
    if (request.url === "/health") { response.writeHead(200).end("alive"); return; }
    if (request.url !== "/ready") { response.writeHead(404).end(); return; }
    if (!ready) { response.writeHead(503).end("not ready"); return; }
    void checkReadiness().then(
      () => { response.writeHead(ready ? 200 : 503).end(ready ? "ready" : "not ready"); },
      () => { logger.warn("Worker readiness failed"); response.writeHead(503).end("dependency unavailable"); },
    );
  });
  return {
    worker, sdk,
    address: () => health.address() as AddressInfo | null,
    async start() {
      try {
        await options.initialize?.();
        await checkReadiness();
        await worker.start(); started = true;
        await new Promise<void>((resolve, reject) => {
          health.once("error", reject);
          health.listen(options.port ?? 3101, options.host ?? "0.0.0.0", () => { health.off("error", reject); resolve(); });
        });
        ready = true; logger.info("Durable worker ready", { taskhub: options.taskhub });
      } catch (error) {
        try { await this.stop(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Worker startup and cleanup failed"); }
        throw error;
      }
    },
    stop(): Promise<void> {
      return stopping ??= (async () => {
        ready = false; logger.info("Draining durable worker; new work will be handled by a replacement.");
        const errors: unknown[] = [];
        try { if (started) await worker.stop(); } catch (error) { errors.push(error); }
        if (health.listening) await new Promise<void>(resolve => health.close(error => { if (error) errors.push(error); resolve(); }));
        const closed = await Promise.allSettled([sdk.stop(), options.close?.()]);
        for (const result of closed) if (result.status === "rejected") errors.push(result.reason);
        if (errors.length) throw new AggregateError(errors, "Worker drain failed");
        logger.info("Durable worker drained");
      })();
    },
  };
}
