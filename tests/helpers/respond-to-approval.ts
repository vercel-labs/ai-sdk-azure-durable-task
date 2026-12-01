import type { Chat } from "@ai-sdk/react";
import type { UIMessage } from "ai";

export async function respondToApproval(
  chat: Pick<Chat<UIMessage>, "stop" | "addToolApprovalResponse">,
  response: Parameters<Chat<UIMessage>["addToolApprovalResponse"]>[0],
): Promise<void> {
  // A gate can render before SSE closes; useChat only auto-submits while idle.
  // stop() closes the reader, not the durable run.
  await chat.stop();
  await chat.addToolApprovalResponse(response);
}
