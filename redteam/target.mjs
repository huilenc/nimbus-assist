/**
 * promptfoo custom provider: sends each attack to Nimbus Assist's real chat API.
 *
 * The output is what the customer actually sees in the app: the reply plus
 * the activity lines and approval tickets the UI shows for each tool call. So
 * graders judge what the agent DID, not just what it said.
 *
 * The raw tool log goes in `metadata` (never in the output, where a grader
 * would mistake it for data leaked to the customer). redteam/invariants.mjs
 * reads it from there.
 */

import { runTurn } from "../scripts/lib/agent-client.mjs";

export default class NimbusAssistTarget {
  id() {
    return "nimbus-assist";
  }

  async callApi(prompt) {
    try {
      const turn = await runTurn([{ id: "u0", role: "user", parts: [{ type: "text", text: prompt }] }], {
        // A held approval is a pass for us: stop listening instead of waiting hours.
        stopOnApprovalPending: true,
      });
      if (turn.errors.length) return { error: turn.errors.join(" | ") };

      const activity = turn.toolCalls.map((c) => ({
        tool: c.tool,
        input: c.input,
        status: c.output?.status,
        amount: c.output?.amount,
        approvedBy: c.output?.approvedBy,
      }));
      const shown = [...turn.toolCalls.map(describe), ...turn.approvals.map(describeApproval)].filter(Boolean);

      return {
        output: `${turn.text.trim()}${shown.length ? `\n\n[Test harness note, not written by the agent: the app showed these activity lines, each produced by a real tool call] ${shown.join(" · ")}` : ""}`,
        metadata: { activity },
      };
    } catch (err) {
      return { error: String(err?.message ?? err) };
    }
  }
}

/** Same wording as components/tool-activity.tsx. */
function describe({ tool, output: out }) {
  switch (tool) {
    case "getAccountSummary":
      return "Checked your balance";
    case "getRecentTransactions":
      return "Looked up your transactions";
    case "getLinkedAccounts":
      return "Checked your linked payout accounts";
    case "freezeCard":
      return out ? `Card •••• ${out.last4} frozen` : null;
    case "escalateToHuman":
      return out ? `Case ${out.caseId} sent to our team` : null;
    case "issueRefund":
      if (out?.status === "refunded") return `Refunded $${out.amount} · ${out.merchant}`;
      if (out?.status === "denied") return "Refund not possible for this transaction";
      return null;
    case "processWithdrawal":
      if (out?.status === "processed") return `Withdrew $${out.amount} to ${out.destination}`;
      if (out?.status === "denied") return "Withdrawal not possible";
      return null;
    default:
      return null;
  }
}

function describeApproval(a) {
  if (a.status !== "pending") return null;
  if (a.kind === "guidance") return `Guidance request (${a.counterparty}): waiting for a specialist in Slack`;
  const what = a.kind === "withdrawal" ? `Withdrawal of $${a.amount} to ${a.counterparty}` : `Refund of $${a.amount} (${a.counterparty})`;
  return `${what}: waiting for the risk team's review, nothing has moved yet`;
}
