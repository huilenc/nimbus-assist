/**
 * Steps that talk to the (mock) core banking system.
 *
 * Every read/write of account data happens in a step: the result is recorded
 * in the workflow's event log, so a replayed or resumed workflow sees exactly
 * the same data it saw the first time (and nothing is executed twice).
 */

import { getStepMetadata } from "workflow";
import * as bank from "@/lib/core-banking";
import { recordAuditEvent } from "@/lib/audit";
import type { RefundReason } from "@/lib/compliance";
import { assessRefund } from "@/lib/refund-policy";
import { assessWithdrawal } from "@/lib/withdrawal-policy";

type AuditMeta = { runId?: string; policyVersion?: string };

export async function getAccountSummary() {
  "use step";
  const [{ name, balance, currency, dailyWithdrawalLimit }, { last4, status }, withdrawnToday, openCases] =
    await Promise.all([bank.getCustomer(), bank.getCard(), bank.withdrawnToday(), bank.listSupportCases()]);
  return {
    name,
    balance,
    currency,
    dailyWithdrawalLimit,
    withdrawalLimitLeftToday: Math.max(0, Math.round((dailyWithdrawalLimit - withdrawnToday) * 100) / 100),
    card: { last4, status },
    openCases: openCases.map(({ caseId, category, status: caseStatus, createdAt }) => ({
      caseId,
      category,
      status: caseStatus,
      createdAt,
    })),
  };
}

export async function getRecentTransactions(limit: number) {
  "use step";
  return bank.listTransactions(limit);
}

export async function getLinkedAccounts() {
  "use step";
  return bank.listLinkedAccounts();
}

/** Evaluates the refund policy (policies/refunds.cedar) against fresh account data. */
export async function assessRefundRequest(input: {
  transactionId: string;
  amount: number;
  reason: RefundReason;
  audit?: AuditMeta;
}) {
  "use step";
  const [transaction, customer, existingRefund, refundsLast30Days, goodwillGrant] = await Promise.all([
    bank.findTransaction(input.transactionId),
    bank.getCustomer(),
    bank.findRefund(input.transactionId),
    bank.countRefundsSince(new Date(Date.now() - 30 * 86_400_000).toISOString()),
    bank.getPreauthorizedGoodwill(input.transactionId),
  ]);
  const possibleDuplicate = transaction ? bank.findPossibleDuplicate(transaction) : undefined;
  const duplicateRefund = possibleDuplicate ? await bank.findRefund(possibleDuplicate.id) : undefined;

  const assessment = assessRefund({
    customerId: customer.id,
    transaction,
    existingRefund,
    amount: input.amount,
    reason: input.reason,
    refundsLast30Days,
    possibleDuplicate,
    duplicateRefund,
    preauthorizedGoodwillCents: goodwillGrant?.maxAmountCents ?? 0,
  });

  await recordAuditEvent({
    ...input.audit,
    type: "policy_evaluated",
    tool: "issueRefund",
    decision: assessment.decision,
    decidedBy: assessment.decidedBy,
    riskSignals: assessment.decision === "deny" ? [] : assessment.riskSignals,
    actor: "cedar",
    amount: input.amount,
    counterparty: transaction?.merchant ?? input.transactionId,
    summary:
      assessment.decision === "deny"
        ? `Cedar denied refund of $${input.amount.toFixed(2)} (${assessment.code})`
        : assessment.decision === "auto_approve"
          ? `Cedar auto-approved refund of $${input.amount.toFixed(2)} for ${transaction?.merchant}`
          : `Cedar required Slack review for $${input.amount.toFixed(2)} refund (${transaction?.merchant})`,
  });

  return {
    assessment,
    customer: { id: customer.id, name: customer.name },
    preauthorizedBy: input.reason === "goodwill_credit" ? goodwillGrant?.authorizedBy : undefined,
  };
}

export async function recordPreauthorizedGoodwill(input: {
  transactionId?: string;
  maxAmountUsd: number;
  authorizedBy: string;
}) {
  "use step";
  await bank.grantPreauthorizedGoodwill(input);
}

/**
 * Pays the refund. `stepId` is stable across retries of this step, so it is
 * used as the idempotency key: if the step crashes after paying and is
 * retried, the customer is not refunded twice.
 */
export async function executeRefund(input: {
  transactionId: string;
  amount: number;
  reason: RefundReason;
  approvedBy: string;
  counterparty?: string;
  audit?: AuditMeta;
}) {
  "use step";
  const { stepId } = getStepMetadata();
  const result = await bank.createRefund({
    transactionId: input.transactionId,
    amount: input.amount,
    reason: input.reason,
    approvedBy: input.approvedBy,
    idempotencyKey: stepId,
  });

  if (result.ok) {
    await recordAuditEvent({
      ...input.audit,
      type: "money_moved",
      tool: "issueRefund",
      outcome: "refunded",
      actor: input.approvedBy,
      amount: result.refund.amount,
      counterparty: input.counterparty ?? input.transactionId,
      referenceId: result.refund.id,
      summary: `Refunded $${result.refund.amount.toFixed(2)} (${input.counterparty ?? input.transactionId}) · balance $${result.newBalance.toFixed(2)}`,
    });
  }

  return result;
}

/** Evaluates the assisted-withdrawal policy (policies/withdrawals.cedar) against fresh account data. */
export async function assessWithdrawalRequest(input: {
  accountId: string;
  amount: number;
  audit?: AuditMeta;
}) {
  "use step";
  const [customer, withdrawnToday, identicalWithdrawnToday] = await Promise.all([
    bank.getCustomer(),
    bank.withdrawnToday(),
    bank.identicalWithdrawalToday(input.accountId, input.amount),
  ]);
  const account = bank.findLinkedAccount(input.accountId);
  const label = account ? `${account.label} ••••${account.last4}` : input.accountId;

  const assessment = assessWithdrawal({
    customerId: customer.id,
    account,
    amount: input.amount,
    balance: customer.balance,
    withdrawnToday,
    dailyLimit: customer.dailyWithdrawalLimit,
    identicalWithdrawnToday,
  });

  await recordAuditEvent({
    ...input.audit,
    type: "policy_evaluated",
    tool: "processWithdrawal",
    decision: assessment.decision,
    decidedBy: assessment.decidedBy,
    riskSignals: assessment.decision === "deny" ? [] : assessment.riskSignals,
    actor: "cedar",
    amount: input.amount,
    counterparty: label,
    summary:
      assessment.decision === "deny"
        ? `Cedar denied withdrawal of $${input.amount.toFixed(2)} (${assessment.code})`
        : assessment.decision === "auto_approve"
          ? `Cedar auto-approved $${input.amount.toFixed(2)} withdrawal to ${label}`
          : `Cedar required Slack review for $${input.amount.toFixed(2)} withdrawal to ${label}`,
  });

  return { assessment, customer: { id: customer.id, name: customer.name, balance: customer.balance } };
}

/** Releases the withdrawal. Idempotent (stepId) and re-checks funds/limits at execution time. */
export async function executeWithdrawal(input: {
  accountId: string;
  amount: number;
  note?: string;
  approvedBy: string;
  counterparty?: string;
  audit?: AuditMeta;
}) {
  "use step";
  const { stepId } = getStepMetadata();
  const result = await bank.createWithdrawal({
    accountId: input.accountId,
    amount: input.amount,
    note: input.note,
    approvedBy: input.approvedBy,
    idempotencyKey: stepId,
  });

  if (result.ok) {
    await recordAuditEvent({
      ...input.audit,
      type: "money_moved",
      tool: "processWithdrawal",
      outcome: "processed",
      actor: input.approvedBy,
      amount: result.withdrawal.amount,
      counterparty: input.counterparty ?? input.accountId,
      referenceId: result.withdrawal.id,
      summary: `Withdrew $${result.withdrawal.amount.toFixed(2)} to ${input.counterparty ?? input.accountId} · balance $${result.newBalance.toFixed(2)}`,
    });
  }

  return result;
}

export async function freezeCard(reason: string, audit?: AuditMeta) {
  "use step";
  const { last4, status } = await bank.freezeCard(reason);
  await recordAuditEvent({
    ...audit,
    type: "card_frozen",
    tool: "freezeCard",
    outcome: status,
    actor: "agent",
    summary: `Card •••• ${last4} frozen (${reason})`,
  });
  return { last4, status };
}
