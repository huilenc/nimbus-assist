/**
 * Assisted-withdrawal decisions: policies/withdrawals.cedar evaluated by lib/policy-engine.ts.
 * Only steps import this module (it loads WASM and reads files).
 */

import type { LinkedAccount } from "./core-banking";
import type { WithdrawalAssessment } from "./compliance";
import { authorize, customerRef, explain, toCents } from "./policy-engine.ts";

export function assessWithdrawal(input: {
  customerId: string;
  account: LinkedAccount | undefined;
  amount: number;
  balance: number;
  withdrawnToday: number;
  dailyLimit: number;
  /** A withdrawal to this linked account for this amount was already processed today. */
  identicalWithdrawnToday?: boolean;
}): WithdrawalAssessment {
  const { account, amount } = input;

  if (!account) {
    return {
      decision: "deny",
      code: "account_not_found",
      message: "That payout account isn't linked to this wallet. Only a human can verify and link new accounts.",
      decidedBy: ["input_validation"],
    };
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      decision: "deny",
      code: "invalid_amount",
      message: "The withdrawal amount must be greater than zero.",
      decidedBy: ["input_validation"],
    };
  }

  const request = (action: string) =>
    authorize({
      action,
      customerId: input.customerId,
      resource: {
        type: "Nimbus::LinkedAccount",
        id: account.id,
        attrs: {
          owner: customerRef(input.customerId),
          label: account.label,
          added_days_ago: account.addedDaysAgo,
        },
      },
      context: {
        amount_cents: toCents(amount),
        balance_cents: toCents(input.balance),
        withdrawn_today_cents: toCents(input.withdrawnToday),
        daily_limit_cents: toCents(input.dailyLimit),
        identical_withdrawn_today: input.identicalWithdrawnToday ?? false,
      },
    });

  // 1. Can this withdrawal happen at all?
  const gate = request("withdraw");
  if (!gate.allowed) {
    const decidedBy = gate.policyIds.length ? gate.policyIds : ["default_deny"];
    if (gate.policyIds.includes("insufficient_funds")) {
      return {
        decision: "deny",
        code: "insufficient_funds",
        message: `The balance ($${input.balance}) isn't enough for this withdrawal.`,
        decidedBy,
      };
    }
    if (gate.policyIds.includes("over_daily_limit")) {
      const left = Math.max(0, input.dailyLimit - input.withdrawnToday);
      return {
        decision: "deny",
        code: "over_daily_limit",
        message: `This exceeds the daily withdrawal limit of $${input.dailyLimit} ($${left} left today). Raising the limit needs a human.`,
        decidedBy,
      };
    }
    return {
      decision: "deny",
      code: "not_permitted",
      message: "Nimbus policy doesn't allow this withdrawal. A human can review it if the customer asks.",
      decidedBy,
    };
  }

  // 2. Can the agent process it without a human?
  const review = request("withdraw_without_review");
  return {
    decision: review.allowed ? "auto_approve" : "needs_approval",
    account,
    riskSignals: review.allowed ? [] : explain(review),
    decidedBy: review.policyIds,
  };
}
