import { getWritable } from "workflow";
import type { UIMessageChunk } from "ai";
import type { ApprovalUpdate } from "@/lib/approvals";

/**
 * Writes a `data-approval` part into the same stream the agent writes to.
 * Using the tool call ID as `id` makes the client REPLACE the previous update
 * for that refund (pending → approved) instead of appending a new one.
 */
export async function emitApprovalUpdate(toolCallId: string, data: ApprovalUpdate) {
  "use step";
  const writer = getWritable<UIMessageChunk>().getWriter();
  try {
    await writer.write({ type: "data-approval", id: toolCallId, data });
  } finally {
    writer.releaseLock();
  }
}

/**
 * Sends an `error` chunk so the chat UI can show what went wrong instead of an
 * empty reply. Only a safe, customer-facing message — never internal details.
 */
export async function emitStreamError(errorText: string) {
  "use step";
  const writer = getWritable<UIMessageChunk>().getWriter();
  try {
    await writer.write({ type: "error", errorText });
  } finally {
    writer.releaseLock();
  }
}
