/**
 * Shared compliance constants and types.
 *
 * The rules themselves live in policies/*.cedar and are enforced by
 * lib/policy-engine.ts. This module stays pure (no I/O, no WASM) because the
 * workflow code imports it, and workflow code runs in a sandbox.
 */

import type { LinkedAccount, Transaction } from "./core-banking";

/**
 * Refunds strictly above this amount always need a human approver.
 * Mirrors the limit in policies/refunds.cedar (a unit test keeps them equal);
 * policies/*.md read it as {{REFUND_APPROVAL_THRESHOLD_USD}}.
 */
export const REFUND_APPROVAL_THRESHOLD_USD = 200;

/** Same idea for assisted withdrawals (policies/withdrawals.cedar). */
export const WITHDRAWAL_APPROVAL_THRESHOLD_USD = 500;

export const REFUND_REASONS = [
  "duplicate_charge",
  "failed_purchase",
  "item_not_received",
  "merchant_cancellation",
  "goodwill_credit",
] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];

export const ESCALATION_CATEGORIES = [
  "fraud", // unrecognized charges, account takeover, scams
  "complaint", // the customer is unhappy with Nimbus: must be logged and answered
  "vulnerable_customer", // hardship, distress, or signs the customer needs extra care
  "account_change", // limits, email/phone, linking new payout accounts, unfreezing a card
  "unclear_request",
  "customer_request", // the customer asked for a human
  "other",
] as const;

export const FREEZE_REASONS = ["suspected_fraud", "lost_or_stolen", "customer_request"] as const;

/** Every decision records which policies produced it, for the audit trail. */
type Audited = { decidedBy: string[] };

export type RefundAssessment = Audited &
  (
    | {
        decision: "deny";
        code:
          | "transaction_not_found"
          | "already_refunded"
          | "duplicate_already_refunded"
          | "invalid_amount"
          | "amount_exceeds_charge"
          | "not_refundable"
          | "not_permitted";
        message: string;
      }
    | {
        decision: "auto_approve" | "needs_approval";
        transaction: Transaction;
        riskSignals: string[];
      }
  );

export type WithdrawalAssessment = Audited &
  (
    | {
        decision: "deny";
        code: "account_not_found" | "invalid_amount" | "insufficient_funds" | "over_daily_limit" | "not_permitted";
        message: string;
      }
    | {
        decision: "auto_approve" | "needs_approval";
        account: LinkedAccount;
        riskSignals: string[];
      }
  );
