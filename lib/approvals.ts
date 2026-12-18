/**
 * Types shared by the workflow (which waits for a decision or human input),
 * the Slack route (which delivers it), and the chat UI (which shows live status).
 */

/** Payload sent to the hook when a human clicks Approve / Reject in Slack. */
export type ApprovalDecision = {
  approved: boolean;
  approver: { id: string; name: string };
  comment?: string;
  /** True when the decision came from a Slack modal (so the workflow updates the card). */
  resolvedViaModal?: boolean;
};

/** Payload sent to the hook when a human replies to a guidance request in Slack. */
export type GuidanceResponse = {
  responder: { id: string; name: string };
  answer: string;
  /** Optional goodwill/courtesy refund cap (USD) pre-authorized by the specialist in Slack. */
  preauthorizedGoodwillUsd?: number;
};

export type ApprovalKind = "refund" | "withdrawal" | "guidance";

/** Live status of a human-in-the-loop step, streamed to the chat UI as a `data-approval` part. */
export type ApprovalUpdate = {
  kind: ApprovalKind;
  /**
   * - `blocked`: approved by a human, but the bank refused to execute it when
   *   it was time to pay (e.g. already refunded, or not enough balance anymore).
   * - `answered`: a human provided guidance/input in Slack (`kind: "guidance"`).
   */
  status: "pending" | "approved" | "rejected" | "expired" | "blocked" | "answered";
  /** Present for refund/withdrawal; omitted for human guidance requests. */
  amount?: number;
  /** Merchant (refunds), linked account (withdrawals), or topic (guidance). */
  counterparty: string;
  approver?: string;
  /** Plain-language detail for `blocked`, rejection note for `rejected`, or human reply summary. */
  detail?: string;
  /** Policy risk signals that triggered human review. */
  riskSignals?: string[];
};

/** How long a request waits for a human before it expires (default 24h). */
export function approvalTimeoutMs(): number {
  const minutes = Number(process.env.APPROVAL_TIMEOUT_MINUTES ?? 24 * 60);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 24 * 60) * 60_000;
}

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return `${hours} h`;
}
