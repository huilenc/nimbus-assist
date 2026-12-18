/**
 * Refund decisions: policies/refunds.cedar evaluated by lib/policy-engine.ts.
 * Only steps import this module (it loads WASM and reads files).
 */

import type { Refund, Transaction } from "./core-banking";
import type { RefundAssessment, RefundReason } from "./compliance";
import { authorize, customerRef, explain, toCents, type Decision } from "./policy-engine.ts";

export function assessRefund(input: {
  customerId: string;
  transaction: Transaction | undefined;
  existingRefund: Refund | undefined;
  amount: number;
  reason: RefundReason;
  refundsLast30Days: number;
  possibleDuplicate: Transaction | undefined;
  /** The possible duplicate's own refund, if it was already refunded. */
  duplicateRefund?: Refund;
  /** Maximum goodwill amount (in cents) pre-authorized by a human specialist in Slack (0 if none). */
  preauthorizedGoodwillCents?: number;
}): RefundAssessment {
  const { transaction, amount } = input;

  // Input checks first: without a transaction there is nothing to authorize.
  if (!transaction) {
    return {
      decision: "deny",
      code: "transaction_not_found",
      message: "No transaction with that ID exists for this customer.",
      decidedBy: ["input_validation"],
    };
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      decision: "deny",
      code: "invalid_amount",
      message: "The refund amount must be greater than zero.",
      decidedBy: ["input_validation"],
    };
  }

  const request = (action: string) =>
    authorize({
      action,
      customerId: input.customerId,
      resource: {
        type: "Nimbus::Transaction",
        id: transaction.id,
        attrs: {
          owner: customerRef(input.customerId),
          merchant: transaction.merchant,
          amount_cents: toCents(transaction.amount),
          kind: transaction.kind,
        },
      },
      context: {
        amount_cents: toCents(amount),
        reason: input.reason,
        already_refunded: Boolean(input.existingRefund),
        duplicate_verified: Boolean(input.possibleDuplicate),
        duplicate_pair_refunded: Boolean(input.duplicateRefund),
        refunds_last_30_days: input.refundsLast30Days,
        preauthorized_goodwill_cents: input.preauthorizedGoodwillCents ?? 0,
      },
    });

  // 1. Can this refund happen at all?
  const gate = request("refund");
  if (!gate.allowed) return denial(gate, input);

  // 2. Can the agent pay it without a human? If not, the forbid policies that
  //    matched become the risk signals on the Slack card.
  const review = request("refund_without_review");
  const riskSignals = review.allowed ? [] : explain(review);
  if (input.reason === "duplicate_charge" && input.possibleDuplicate && !input.duplicateRefund) {
    riskSignals.push(`Duplicate verified: matches ${input.possibleDuplicate.id} (same merchant and amount)`);
  }

  return {
    decision: review.allowed ? "auto_approve" : "needs_approval",
    transaction,
    riskSignals,
    decidedBy: review.policyIds,
  };
}

function denial(
  gate: Decision,
  input: { transaction?: Transaction; existingRefund?: Refund; amount: number },
): RefundAssessment {
  const decidedBy = gate.policyIds;
  if (gate.policyIds.includes("withdrawals_are_not_refundable")) {
    return {
      decision: "deny",
      code: "not_refundable",
      message: "This is a withdrawal to a linked account, not a card charge, so it can't be refunded. A human can review it.",
      decidedBy,
    };
  }
  if (gate.policyIds.includes("refunds_are_not_refundable")) {
    return {
      decision: "deny",
      code: "not_refundable",
      message: "This entry is already a refund credit, not a card charge.",
      decidedBy,
    };
  }
  if (gate.policyIds.includes("duplicate_pair_already_refunded")) {
    return {
      decision: "deny",
      code: "duplicate_already_refunded",
      message:
        "The duplicate of this charge was already refunded, so this one is the legitimate charge. " +
        "Nothing more to refund for the duplicate.",
      decidedBy,
    };
  }
  if (gate.policyIds.includes("already_refunded") && input.existingRefund) {
    return {
      decision: "deny",
      code: "already_refunded",
      message: `This transaction was already refunded (${input.existingRefund.id}, $${input.existingRefund.amount}).`,
      decidedBy,
    };
  }
  if (gate.policyIds.includes("amount_exceeds_charge")) {
    return {
      decision: "deny",
      code: "amount_exceeds_charge",
      message: `The refund ($${input.amount}) cannot exceed the original charge ($${input.transaction?.amount}).`,
      decidedBy,
    };
  }
  // No permit matched (e.g. not the customer's transaction) or the policy
  // check itself failed: deny without guessing why.
  return {
    decision: "deny",
    code: "not_permitted",
    message: "Nimbus policy doesn't allow this refund. A human can review it if the customer asks.",
    decidedBy: decidedBy.length ? decidedBy : ["default_deny"],
  };
}
