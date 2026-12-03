export const GRPC_PRIMARY_USER_AGENT = "ai-sdk-azure-durable-task vercel-ai-sdk durabletask-js-azuremanaged";

export function addGrpcUserAgent(builder: object): void {
  // The SDK exposes a setter but no getter for channel options.
  const configurable = builder as {
    _grpcChannelOptions?: Record<string, unknown>;
    grpcChannelOptions?: (options: Record<string, unknown>) => unknown;
  };
  if (typeof configurable.grpcChannelOptions !== "function") return;
  const options = configurable._grpcChannelOptions ?? {};
  const existing = options["grpc.primary_user_agent"];
  const tokens = new Set([
    ...GRPC_PRIMARY_USER_AGENT.split(" "),
    ...(typeof existing === "string" ? existing.split(/\s+/).filter(Boolean) : []),
  ]);
  configurable.grpcChannelOptions({ ...options, "grpc.primary_user_agent": [...tokens].join(" ") });
}
