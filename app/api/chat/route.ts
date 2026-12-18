import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  safeValidateUIMessages,
} from "ai";
import { start } from "workflow/api";
import { validateChatConstraints } from "@/lib/chat-validation";
import { supportAgentWorkflow } from "@/workflows/support-agent";

/**
 * Starts one agent turn as a durable workflow and streams it back.
 * The run ID goes in a header so the client can reconnect to the same stream
 * (see ./[runId]/stream/route.ts) after a refresh or a dropped connection.
 */
export async function POST(request: Request) {
  const body = await request.json().catch(() => null);

  // Never trust the client: validate shape, roles, and size before it reaches the model.
  // Policies are always loaded server-side from policies/*.md — never accepted from the client.
  const validated = await safeValidateUIMessages({ messages: body?.messages });
  if (!validated.success) {
    return Response.json({ error: "Invalid messages" }, { status: 400 });
  }

  const check = validateChatConstraints(validated.data);
  if (!check.ok) {
    return Response.json({ error: check.error }, { status: check.status });
  }

  const modelMessages = await convertToModelMessages(validated.data);
  const run = await start(supportAgentWorkflow, [modelMessages]);

  return createUIMessageStreamResponse({
    stream: run.readable,
    headers: { "x-workflow-run-id": run.runId },
  });
}
