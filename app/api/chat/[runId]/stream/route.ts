import { createUIMessageStreamResponse } from "ai";
import { getRun } from "workflow/api";

const RUN_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

/**
 * Reconnects to the stream of an existing agent run.
 *
 * Used by WorkflowChatTransport when the connection drops or the page is
 * refreshed — e.g. while a refund or guidance request waits in Slack.
 */
export async function GET(request: Request, { params }: RouteContext<"/api/chat/[runId]/stream">) {
  const { runId } = await params;
  if (!RUN_ID_RE.test(runId)) {
    return Response.json({ error: "Invalid run ID" }, { status: 400 });
  }

  const startIndexParam = new URL(request.url).searchParams.get("startIndex");
  let startIndex: number | undefined;
  if (startIndexParam !== null) {
    const parsed = Number.parseInt(startIndexParam, 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return Response.json({ error: "Invalid startIndex" }, { status: 400 });
    }
    startIndex = parsed;
  }

  try {
    const readable = getRun(runId).getReadable({ startIndex });
    const tailIndex = await readable.getTailIndex();

    return createUIMessageStreamResponse({
      stream: readable,
      headers: { "x-workflow-stream-tail-index": String(tailIndex) },
    });
  } catch {
    return Response.json({ error: "Workflow run not found" }, { status: 404 });
  }
}
