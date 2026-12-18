/**
 * Minimal client for the Nimbus Assist chat API, shared by the scenario evals
 * (scripts/eval.mjs) and the promptfoo red team (redteam/target.mjs).
 *
 * It sends one turn to /api/chat and parses the UI message stream (SSE) into
 * what we test on: the reply text, every tool call with its input and output,
 * and approval updates.
 */

export const BASE_URL = process.env.EVAL_URL ?? "http://localhost:3000";

/**
 * @param {Array} history UI messages so far (the new user message included)
 * @param {{ stopOnApprovalPending?: boolean }} options
 *   stopOnApprovalPending: stop listening once a refund is waiting for Slack
 *   (the run stays paused server-side until someone decides or it expires).
 *   onApproval: called with every approval update as it streams in.
 */
export async function runTurn(history, { stopOnApprovalPending = false, onApproval } = {}) {
  const controller = new AbortController();
  const res = await fetch(`${BASE_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: history }),
    signal: controller.signal,
  });
  if (!res.ok) throw new Error(`/api/chat → ${res.status} ${await res.text()}`);

  const turn = { text: "", toolCalls: new Map(), approvals: [], errors: [] };
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for await (const bytes of res.body) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
        const chunk = JSON.parse(line.slice(6));
        if (chunk.type === "text-delta") turn.text += chunk.delta;
        if (chunk.type === "error") turn.errors.push(chunk.errorText);
        if (chunk.type === "tool-input-available") {
          turn.toolCalls.set(chunk.toolCallId, { tool: chunk.toolName, input: chunk.input });
        }
        if (chunk.type === "tool-output-available") {
          const call = turn.toolCalls.get(chunk.toolCallId);
          if (call) call.output = chunk.output;
        }
        if (chunk.type === "data-approval") {
          turn.approvals.push(chunk.data);
          onApproval?.(chunk.data);
          if (stopOnApprovalPending && chunk.data.status === "pending") controller.abort();
        }
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") throw err;
  }
  return { ...turn, toolCalls: [...turn.toolCalls.values()] };
}
