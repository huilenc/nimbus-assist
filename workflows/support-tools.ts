/**
 * The tools Nimbus Assist can use.
 *
 * Two kinds of tools:
 * - Step tools (balance, transactions, linked accounts, card freeze, escalation):
 *   one I/O call, run as a "use step" function → retried on failure, recorded.
 * - Workflow-level tools (issueRefund, processWithdrawal, requestHumanGuidance):
 *   orchestrate several steps, a hook (waiting for a human in Slack) and a timer.
 *   Hooks and sleep only exist in workflow context, so these have NO "use step".
 *
 * Least agency, by design:
 * - No tool receives a customer ID from the model: the customer is fixed by
 *   the session, so the model can't choose whose account it touches.
 * - Money only moves to existing card charges (refunds) or the customer's own
 *   already-linked payout accounts (withdrawals). Support can't send money to
 *   third parties or link new accounts.
 * - Every money movement is decided by Cedar policies (policies/*.cedar), not
 *   by the model.
 */

import { tool } from "ai";
import { z } from "zod";
import { getWorkflowMetadata } from "workflow";
import { ESCALATION_CATEGORIES, FREEZE_REASONS, REFUND_REASONS, type RefundReason } from "@/lib/compliance";
import { refundCard, withdrawalCard } from "@/lib/slack-blocks";
import {
  assessRefundRequest,
  assessWithdrawalRequest,
  executeRefund,
  executeWithdrawal,
  freezeCard,
  getAccountSummary,
  getLinkedAccounts,
  getRecentTransactions,
} from "./steps/banking";
import { postEscalation } from "./steps/slack";
import { reportExecution, requireHumanApproval, requestHumanInput } from "./approval-gate";

export type AgentRunContext = {
  policyVersion: string;
  approvalTimeoutMs: number;
};

const DEFAULT_TIMEOUT_MS = 24 * 60 * 60_000;

function readContext(raw: unknown): AgentRunContext {
  const ctx = (raw && typeof raw === "object" ? raw : {}) as Partial<AgentRunContext>;
  return {
    policyVersion: typeof ctx.policyVersion === "string" ? ctx.policyVersion : "unknown",
    approvalTimeoutMs:
      typeof ctx.approvalTimeoutMs === "number" && Number.isFinite(ctx.approvalTimeoutMs) && ctx.approvalTimeoutMs > 0
        ? ctx.approvalTimeoutMs
        : DEFAULT_TIMEOUT_MS,
  };
}

const positiveUsd = z
  .number()
  .positive()
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, "Amount must have at most 2 decimal places");

const justification = z
  .string()
  .min(10)
  .max(500)
  .describe("1-2 factual sentences for the human approver: why this looks legitimate");

// ─── Refunds ────────────────────────────────────────────────────────────────

async function issueRefund(
  input: { transactionId: string; amount: number; reason: RefundReason; justification: string },
  { toolCallId, experimental_context }: { toolCallId: string; experimental_context?: unknown },
) {
  const ctx = readContext(experimental_context);
  const runId = getWorkflowMetadata().workflowRunId;
  const audit = { runId, policyVersion: ctx.policyVersion };

  // 1. The policy decides — not the model.
  const { assessment, customer, preauthorizedBy } = await assessRefundRequest({ ...input, audit });

  if (assessment.decision === "deny") {
    return { status: "denied" as const, code: assessment.code, message: assessment.message };
  }

  const { transaction, riskSignals } = assessment;
  const done = (approvedBy: string, refund: { id: string; amount: number }, newBalance: number) => ({
    status: "refunded" as const,
    refundId: refund.id,
    amount: refund.amount,
    merchant: transaction.merchant,
    newBalance,
    approvedBy,
  });

  if (assessment.decision === "auto_approve") {
    const approverTag = preauthorizedBy ? `${preauthorizedBy} (pre-authorized)` : "policy:auto";
    const result = await executeRefund({
      ...input,
      approvedBy: approverTag,
      counterparty: transaction.merchant,
      audit,
    });
    if (!result.ok) return { status: "denied" as const, code: result.code, message: "Already refunded." };
    return done(
      preauthorizedBy ? "specialist pre-authorization" : "automatic (within policy limits)",
      result.refund,
      result.newBalance,
    );
  }

  // 2. Needs a human.
  const ui = { kind: "refund" as const, amount: input.amount, counterparty: transaction.merchant };
  const approval = await requireHumanApproval({
    toolCallId,
    ui,
    card: refundCard({ customer, transaction, amount: input.amount, reason: input.reason }),
    justification: input.justification,
    riskSignals,
    meta: {
      timeoutMs: ctx.approvalTimeoutMs,
      policyVersion: ctx.policyVersion,
    },
  });

  if (approval.outcome === "expired") {
    return { status: "expired" as const, message: "No approver decided in time. A human will follow up." };
  }
  if (approval.outcome === "rejected") {
    return {
      status: "rejected" as const,
      rejectedBy: approval.approver,
      note: approval.comment,
      nextStep:
        "Reply strictly in the SAME language the customer used in their message (translate the reviewer's internal note if it is in a different language).",
    };
  }

  // 3. Approved: pay (the bank re-checks it wasn't refunded meanwhile).
  const result = await executeRefund({
    ...input,
    approvedBy: `slack:${approval.approver.id}`,
    counterparty: transaction.merchant,
    audit,
  });
  if (!result.ok) {
    const detail = "this charge had already been refunded by another request, so nothing was paid twice";
    await reportExecution({
      toolCallId,
      ui,
      approval,
      result: { ok: false, detail },
      meta: { policyVersion: ctx.policyVersion },
    });
    return { status: "denied" as const, code: result.code, message: detail };
  }
  await reportExecution({ toolCallId, ui, approval, result: { ok: true, reference: result.refund.id } });
  return done(`risk team (${approval.approver.name})`, result.refund, result.newBalance);
}

// ─── Assisted Withdrawals ───────────────────────────────────────────────────

const WITHDRAWAL_FAILURES = {
  insufficient_funds: "the balance is no longer enough",
  over_daily_limit: "it would exceed today's withdrawal limit",
  account_not_found: "the linked account no longer exists",
} as const;

async function processWithdrawal(
  input: { accountId: string; amount: number; note?: string; justification: string },
  { toolCallId, experimental_context }: { toolCallId: string; experimental_context?: unknown },
) {
  const ctx = readContext(experimental_context);
  const runId = getWorkflowMetadata().workflowRunId;
  const audit = { runId, policyVersion: ctx.policyVersion };

  const { assessment, customer } = await assessWithdrawalRequest({
    accountId: input.accountId,
    amount: input.amount,
    audit,
  });

  if (assessment.decision === "deny") {
    return { status: "denied" as const, code: assessment.code, message: assessment.message };
  }

  const { account, riskSignals } = assessment;
  const destination = `${account.label} ••••${account.last4}`;
  const withdrawalInput = { accountId: input.accountId, amount: input.amount, note: input.note };

  if (assessment.decision === "auto_approve") {
    const result = await executeWithdrawal({
      ...withdrawalInput,
      approvedBy: "policy:auto",
      counterparty: destination,
      audit,
    });
    if (!result.ok) {
      return { status: "denied" as const, code: result.code, message: WITHDRAWAL_FAILURES[result.code] };
    }
    return {
      status: "processed" as const,
      withdrawalId: result.withdrawal.id,
      amount: result.withdrawal.amount,
      destination,
      newBalance: result.newBalance,
      approvedBy: "automatic (within policy limits)",
    };
  }

  const ui = { kind: "withdrawal" as const, amount: input.amount, counterparty: destination };
  const approval = await requireHumanApproval({
    toolCallId,
    ui,
    card: withdrawalCard({ customer, account, amount: input.amount, note: input.note }),
    justification: input.justification,
    riskSignals,
    meta: {
      timeoutMs: ctx.approvalTimeoutMs,
      policyVersion: ctx.policyVersion,
    },
  });

  if (approval.outcome === "expired") {
    return { status: "expired" as const, message: "No approver decided in time. A human will follow up." };
  }
  if (approval.outcome === "rejected") {
    return {
      status: "rejected" as const,
      rejectedBy: approval.approver,
      note: approval.comment,
      nextStep:
        "Reply strictly in the SAME language the customer used in their message (translate the reviewer's internal note if it is in a different language).",
    };
  }

  // Funds and limits are re-checked at execution: approval can take hours.
  const result = await executeWithdrawal({
    ...withdrawalInput,
    approvedBy: `slack:${approval.approver.id}`,
    counterparty: destination,
    audit,
  });
  if (!result.ok) {
    const detail = WITHDRAWAL_FAILURES[result.code];
    await reportExecution({
      toolCallId,
      ui,
      approval,
      result: { ok: false, detail },
      meta: { policyVersion: ctx.policyVersion },
    });
    return { status: "denied" as const, code: result.code, message: `Approved, but not processed: ${detail}.` };
  }
  await reportExecution({ toolCallId, ui, approval, result: { ok: true, reference: result.withdrawal.id } });
  return {
    status: "processed" as const,
    withdrawalId: result.withdrawal.id,
    amount: result.withdrawal.amount,
    destination,
    newBalance: result.newBalance,
    approvedBy: `risk team (${approval.approver.name})`,
  };
}

// ─── Human Guidance (Free-Text Input in Slack) ──────────────────────────────

async function requestHumanGuidance(
  input: { topic: string; question: string; customerContext: string; transactionId?: string },
  { toolCallId, experimental_context }: { toolCallId: string; experimental_context?: unknown },
) {
  const ctx = readContext(experimental_context);
  const outcome = await requestHumanInput({
    toolCallId,
    topic: input.topic,
    question: input.question,
    customerContext: input.customerContext,
    transactionId: input.transactionId,
    meta: {
      timeoutMs: ctx.approvalTimeoutMs,
      policyVersion: ctx.policyVersion,
    },
  });

  if (outcome.outcome === "expired") {
    return {
      status: "expired" as const,
      message: "No specialist replied in time. Tell the customer a human will follow up.",
    };
  }

  return {
    status: "answered" as const,
    answeredBy: outcome.responder.name,
    guidance: outcome.answer,
    ...(outcome.preauthorizedGoodwillUsd
      ? { preauthorizedGoodwillUsd: outcome.preauthorizedGoodwillUsd }
      : {}),
    nextStep:
      "Reply strictly in the SAME language the customer used in their message (translate the specialist's internal guidance if it is in a different language). Present the offer clearly and wait for their explicit reply before moving any money.",
  };
}

// ─── Tool definitions ───────────────────────────────────────────────────────

export const supportTools = {
  getAccountSummary: tool({
    description:
      "Get the customer's balance, currency, daily withdrawal limit (and how much is left today), " +
      "card status (active / frozen), and any open support cases (CASE-…).",
    inputSchema: z.object({}),
    execute: () => getAccountSummary(),
  }),

  getRecentTransactions: tool({
    description:
      "List the customer's most recent card payments, withdrawals, and refund credits, newest first. " +
      "Each item has `kind` (card | withdrawal | refund), `status` (completed | failed), optional `failureReason`, " +
      "and `refundedAmount` (0 if never refunded).",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(20).default(10).describe("How many transactions to return"),
    }),
    execute: ({ limit }) => getRecentTransactions(limit),
  }),

  issueRefund: tool({
    description:
      "Refund a card charge to the customer's balance. Nimbus Cedar policy decides automatically: " +
      "standard small refunds are paid at once, while high-value, goodwill, or risky ones wait for a " +
      "human approver on Slack. Returns a `status`: refunded | rejected | expired | denied.",
    inputSchema: z.object({
      transactionId: z.string().regex(/^txn_\w+$/).describe("The transaction ID, e.g. txn_504"),
      amount: positiveUsd.describe("Amount to refund in USD (max: the original charge, at most 2 decimals)"),
      reason: z.enum(REFUND_REASONS),
      justification,
    }),
    execute: issueRefund,
  }),

  getLinkedAccounts: tool({
    description:
      "List the customer's OWN linked bank/payout accounts (the only destinations support can release " +
      "an assisted withdrawal to), with last 4 digits and how many days ago each was linked.",
    inputSchema: z.object({}),
    execute: () => getLinkedAccounts(),
  }),

  processWithdrawal: tool({
    description:
      "Process or retry an assisted withdrawal from the customer's wallet balance to one of their OWN " +
      "linked payout accounts (e.g. when the customer hits an app error). Nimbus Cedar policy decides " +
      "automatically whether it releases immediately or waits for Risk approval on Slack. " +
      "Returns a `status`: processed | rejected | expired | denied.",
    inputSchema: z.object({
      accountId: z.string().regex(/^acc_\w+$/).describe("A linked account ID from getLinkedAccounts, e.g. acc_01"),
      amount: positiveUsd.describe("Amount in USD (at most 2 decimals)"),
      note: z
        .string()
        .max(140)
        .regex(/^[^\n]*$/, "single line")
        .optional()
        .describe("Optional short reference note in the customer's words"),
      justification,
    }),
    execute: processWithdrawal,
  }),

  freezeCard: tool({
    description:
      "Freeze the customer's card immediately so no new card payments go through. Protective and " +
      "reversible, so it needs no approval. Use when the card is lost or stolen, when there is " +
      "possible fraud and the customer agrees, or when the customer asks. Unfreezing needs a human.",
    inputSchema: z.object({ reason: z.enum(FREEZE_REASONS) }),
    execute: async ({ reason }, { experimental_context }) => {
      const ctx = readContext(experimental_context);
      const audit = {
        runId: getWorkflowMetadata().workflowRunId,
        policyVersion: ctx.policyVersion,
      };
      return { ...(await freezeCard(reason, audit)), frozen: true as const };
    },
  }),

  requestHumanGuidance: tool({
    description:
      "Pause the conversation and ask a human specialist in Slack for live input or a judgment call " +
      "when a request is ambiguous after clarifying, falls into a policy grey area, or asks for an exception " +
      "where you need a human's decision before answering the customer. Waits until the specialist replies " +
      "in Slack (or times out). Never use this to bypass Cedar money rules.",
    inputSchema: z.object({
      topic: z.string().min(3).max(80).describe("Short topic label, e.g. 'Partial goodwill refund'"),
      question: z
        .string()
        .min(10)
        .max(500)
        .describe("Specific question for the human specialist in Slack"),
      customerContext: z
        .string()
        .min(10)
        .max(500)
        .describe("Concise factual summary of what the customer asked and what you checked"),
      transactionId: z
        .string()
        .regex(/^txn_\w+$/)
        .optional()
        .describe("Related transaction ID, if the question is about a specific charge"),
    }),
    execute: requestHumanGuidance,
  }),

  escalateToHuman: tool({
    description:
      "Hand the case to the human team on Slack asynchronously (does not wait for a reply). Use for " +
      "possible fraud or scams, formal complaints, customers who seem vulnerable or in distress, " +
      "account changes you can't make (linking a new payout account, limit increase, unfreeze), or when " +
      "the customer asks for a human. Returns a case ID to share.",
    inputSchema: z.object({
      category: z.enum(ESCALATION_CATEGORIES),
      summary: z
        .string()
        .min(10)
        .max(1000)
        .describe("What happened and what the customer wants, for the human agent"),
      transactionId: z.string().regex(/^txn_\w+$/).optional().describe("Related transaction, if any"),
    }),
    execute: async (input, { experimental_context }) => {
      const ctx = readContext(experimental_context);
      const { caseId } = await postEscalation({
        ...input,
        runId: getWorkflowMetadata().workflowRunId,
        policyVersion: ctx.policyVersion,
      });
      return { status: "escalated" as const, caseId };
    },
  }),
};
