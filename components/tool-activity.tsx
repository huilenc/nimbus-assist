import type { NimbusUIMessage } from "@/lib/chat-types";

type Part = NimbusUIMessage["parts"][number];

/**
 * Quiet inline activity row per tool call so the customer can see Nimbus Assist
 * checking their real account data. Human reviews render as <ApprovalTicket/>.
 */
export function ToolActivity({ part }: { part: Part }) {
  const line = describe(part);
  if (!line) return null;
  return (
    <div className="my-1 inline-flex items-center gap-2 rounded-full bg-subtle px-3 py-1 text-[11px] text-muted">
      <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${line.done ? line.dot : "bg-signal animate-waiting"}`} />
      <span className={line.done ? "font-medium text-muted" : "italic text-ink"}>{line.done ? line.text : line.pending}</span>
    </div>
  );
}

function describe(part: Part): { text: string; pending?: string; done: boolean; dot: string } | null {
  const done = "state" in part && part.state === "output-available";
  const failed = "state" in part && part.state === "output-error";
  const base = { done: done || failed, dot: failed ? "bg-danger" : "bg-ok" };

  switch (part.type) {
    case "tool-getAccountSummary":
      return {
        ...base,
        pending: "Checking your account…",
        text: failed ? "Couldn't load account summary" : "Checked your balance and account status",
      };

    case "tool-getRecentTransactions":
      return {
        ...base,
        pending: "Looking up recent activity…",
        text: failed ? "Couldn't load recent activity" : `Checked your last ${part.output?.length ?? ""} transactions`,
      };

    case "tool-escalateToHuman":
      return {
        ...base,
        dot: "bg-ink",
        pending: "Opening support case…",
        text: part.output ? `Opened case ${part.output.caseId}` : "Couldn't open support case",
      };

    case "tool-requestHumanGuidance": {
      const out = part.output;
      if (!out) return { ...base, pending: "Checking with a specialist…", text: "Couldn't reach a specialist" };
      return null;
    }

    case "tool-issueRefund": {
      const out = part.output;
      if (!out) return { ...base, pending: "Processing your refund…", text: "Refund request failed" };
      if (out.status === "refunded") {
        return {
          ...base,
          text: `Credited $${out.amount.toFixed(2)} · ${out.merchant} · Balance $${out.newBalance.toFixed(2)}`,
        };
      }
      if (out.status === "denied") return { ...base, dot: "bg-danger", text: "Refund not eligible for this transaction" };
      return null;
    }

    case "tool-getLinkedAccounts":
      return {
        ...base,
        pending: "Checking your linked accounts…",
        text: failed ? "Couldn't load linked accounts" : "Checked your linked payout accounts",
      };

    case "tool-processWithdrawal": {
      const out = part.output;
      if (!out) return { ...base, pending: "Processing your withdrawal…", text: "Withdrawal request failed" };
      if (out.status === "processed") {
        return {
          ...base,
          text: `Released $${out.amount.toFixed(2)} to ${out.destination} · Balance $${out.newBalance.toFixed(2)}`,
        };
      }
      if (out.status === "denied") return { ...base, dot: "bg-danger", text: "Withdrawal could not be processed" };
      return null;
    }

    case "tool-freezeCard":
      return {
        ...base,
        dot: "bg-danger",
        pending: "Freezing your card…",
        text: part.output ? `Card •••• ${part.output.last4} frozen` : "Couldn't freeze card",
      };

    default:
      return null;
  }
}
