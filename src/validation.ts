import { PolicyConflictError } from "./tools.js";

export function validateAgentConfig(config: object): void {
  const unsupported: Record<string, string> = {
    prepareCall: "Prepare tenant/input in the authenticated application and pass depsInput/callSettings.",
    callOptionsSchema: "Validate request options at your application boundary.",
    abortSignal: "AbortSignal cannot cross a durable process boundary. Cancel the HTTP reader separately, or terminate the durable run.",
    timeout: "Durable runs can wait days for approvals/retries. Use tool policy timeoutMs, approvalTimeoutMs or client reader/wait timeouts.",
    experimental_repairToolCall: "Repair tool input on a worker before constructing a supported durable config.",
    experimental_download: "Use a provider/worker integration with explicit serializable messages.",
  };
  const maxRetries = Reflect.get(config, "maxRetries");
  if (maxRetries !== undefined && (!Number.isSafeInteger(maxRetries) || maxRetries < 0)) throw new PolicyConflictError("maxRetries must be a non-negative safe integer");
  for (const [field, remedy] of Object.entries(unsupported)) {
    if (Reflect.get(config, field) !== undefined) throw new PolicyConflictError(`Unsupported native ${field}. ${remedy} Only tools are extracted from opaque agents; public settings must use supported durable options.`);
  }
}
