/**
 * Human-in-the-loop gates, shared by every operation that pauses for a human
 * in Slack:
 * - `requireHumanApproval`: Approve / Reject (with optional rejection reason modal)
 *   for risky refunds and transfers.
 * - `requestHumanInput`: Free-text guidance from a human specialist via Slack modal
 *   for ambiguous requests or policy exceptions.
 *
 * Workflow-level code (no "use step"): uses `createHook` and `sleep`, which
 * only exist in workflow context. All I/O happens in steps.
 * Notice `timeoutMs` and `policyVersion` come from the initial config step so
 * replay remains 100% deterministic even if env vars change while suspended.
 */

import { createHook, getWorkflowMetadata, sleep } from "workflow";
import {
  formatDuration,
  type ApprovalDecision,
  type ApprovalUpdate,
  type GuidanceResponse,
} from "@/lib/approvals";
import { escapeMrkdwn, type ApprovalCard } from "@/lib/slack-blocks";
import { recordAudit } from "./steps/audit";
import { recordPreauthorizedGoodwill } from "./steps/banking";
import {
  postApprovalRequest,
  postGuidanceRequest,
  replyInThread,
  resolveSlackMessage,
  type PostedMessage,
} from "./steps/slack";
import { emitApprovalUpdate } from "./steps/ui";

export type ApprovalOutcome =
  | { outcome: "expired" }
  | { outcome: "rejected"; approver: string; comment?: string }
  | { outcome: "approved"; approver: ApprovalDecision["approver"]; slackMessage: PostedMessage };

export type GuidanceOutcome =
  | { outcome: "expired" }
  | {
      outcome: "answered";
      responder: GuidanceResponse["responder"];
      answer: string;
      preauthorizedGoodwillUsd?: number;
    };

type RunMeta = {
  timeoutMs: number;
  policyVersion?: string;
};

export async function requireHumanApproval(input: {
  toolCallId: string;
  ui: Pick<ApprovalUpdate, "kind" | "amount" | "counterparty">;
  card: ApprovalCard;
  justification: string;
  riskSignals: string[];
  meta: RunMeta;
}): Promise<ApprovalOutcome> {
  // Disposed automatically when this function returns (`using`), so a late
  // click in Slack can't resume anything.
  using hook = createHook<ApprovalDecision>();
  const { timeoutMs, policyVersion } = input.meta;
  const runId = getWorkflowMetadata().workflowRunId;
  const tool = input.ui.kind === "refund" ? "issueRefund" : "processWithdrawal";

  // Customer-facing stream never receives internal Cedar riskSignals or staff
  // handles (anti-structuring & privacy): those stay in Slack and the Audit Trail.
  await emitApprovalUpdate(input.toolCallId, {
    ...input.ui,
    status: "pending",
  });

  const slackMessage = await postApprovalRequest({
    token: hook.token,
    card: input.card,
    justification: input.justification,
    riskSignals: input.riskSignals,
    runId,
    policyVersion,
    expiresIn: formatDuration(timeoutMs),
  });

  await recordAudit({
    runId,
    policyVersion,
    type: "hitl_requested",
    tool,
    riskSignals: input.riskSignals,
    outcome: "pending",
    actor: "agent",
    amount: input.ui.amount,
    counterparty: input.ui.counterparty,
    summary: `Paused workflow waiting for Slack approval (${input.ui.kind} $${(input.ui.amount ?? 0).toFixed(2)} · ${input.ui.counterparty})`,
  });

  const decision = await Promise.race([hook, sleep(timeoutMs).then(() => null)]);

  if (!decision) {
    await resolveSlackMessage(slackMessage, `⏱️ Expired after ${formatDuration(timeoutMs)} without a decision`);
    await emitApprovalUpdate(input.toolCallId, { ...input.ui, status: "expired" });
    await recordAudit({
      runId,
      policyVersion,
      type: "hitl_resolved",
      tool,
      outcome: "expired",
      actor: "system",
      amount: input.ui.amount,
      counterparty: input.ui.counterparty,
      summary: `Slack approval expired after ${formatDuration(timeoutMs)}`,
    });
    return { outcome: "expired" };
  }

  if (!decision.approved) {
    const customNote =
      decision.comment && !decision.comment.startsWith("Rejected by @") ? decision.comment : undefined;

    // Modal rejections don't have original blocks in private_metadata, so the
    // workflow updates the Slack card cleanly here with the reviewer's note.
    if (decision.resolvedViaModal) {
      const lines = [`❌ Rejected by <@${decision.approver.id}>`];
      if (customNote) lines.push(`Note: _${escapeMrkdwn(customNote)}_`);
      await resolveSlackMessage(slackMessage, ...lines);
    }

    await emitApprovalUpdate(input.toolCallId, {
      ...input.ui,
      status: "rejected",
    });
    await recordAudit({
      runId,
      policyVersion,
      type: "hitl_resolved",
      tool,
      outcome: "rejected",
      actor: `slack:${decision.approver.id}`,
      amount: input.ui.amount,
      counterparty: input.ui.counterparty,
      summary: `Rejected in Slack by @${decision.approver.name}`,
      note: customNote,
    });
    return { outcome: "rejected", approver: decision.approver.name, comment: decision.comment };
  }

  await recordAudit({
    runId,
    policyVersion,
    type: "hitl_resolved",
    tool,
    outcome: "approved",
    actor: `slack:${decision.approver.id}`,
    amount: input.ui.amount,
    counterparty: input.ui.counterparty,
    summary: `Approved in Slack by @${decision.approver.name}`,
  });

  return { outcome: "approved", approver: decision.approver, slackMessage };
}

/**
 * Pauses the workflow to ask a human specialist in Slack for free-text input
 * or a judgment call (e.g. ambiguous requests or policy exceptions).
 */
export async function requestHumanInput(input: {
  toolCallId: string;
  topic: string;
  question: string;
  customerContext: string;
  transactionId?: string;
  meta: RunMeta;
}): Promise<GuidanceOutcome> {
  using hook = createHook<GuidanceResponse>();
  const { timeoutMs, policyVersion } = input.meta;
  const runId = getWorkflowMetadata().workflowRunId;
  const ui = { kind: "guidance" as const, counterparty: input.topic };

  await emitApprovalUpdate(input.toolCallId, { ...ui, status: "pending" });

  const slackMessage = await postGuidanceRequest({
    token: hook.token,
    topic: input.topic,
    question: input.question,
    customerContext: input.customerContext,
    runId,
    policyVersion,
    expiresIn: formatDuration(timeoutMs),
  });

  await recordAudit({
    runId,
    policyVersion,
    type: "hitl_requested",
    tool: "requestHumanGuidance",
    outcome: "pending",
    actor: "agent",
    counterparty: input.topic,
    summary: `Paused workflow waiting for Slack guidance: ${input.topic}`,
    note: input.question,
  });

  const response = await Promise.race([hook, sleep(timeoutMs).then(() => null)]);

  if (!response) {
    await resolveSlackMessage(slackMessage, `⏱️ Expired after ${formatDuration(timeoutMs)} without a reply`);
    await emitApprovalUpdate(input.toolCallId, { ...ui, status: "expired" });
    await recordAudit({
      runId,
      policyVersion,
      type: "hitl_resolved",
      tool: "requestHumanGuidance",
      outcome: "expired",
      actor: "system",
      counterparty: input.topic,
      summary: `Human guidance request expired after ${formatDuration(timeoutMs)}`,
    });
    return { outcome: "expired" };
  }

  if (response.preauthorizedGoodwillUsd) {
    await recordPreauthorizedGoodwill({
      transactionId: input.transactionId,
      maxAmountUsd: response.preauthorizedGoodwillUsd,
      authorizedBy: `slack:${response.responder.id}`,
    });
  }

  const resolvedLines = [
    response.preauthorizedGoodwillUsd
      ? `💬 Answered by <@${response.responder.id}> · Pre-authorized up to $${response.preauthorizedGoodwillUsd.toFixed(2)} goodwill`
      : `💬 Answered by <@${response.responder.id}>`,
    `>${escapeMrkdwn(response.answer)}`,
  ];
  await resolveSlackMessage(slackMessage, ...resolvedLines);
  await emitApprovalUpdate(input.toolCallId, {
    ...ui,
    status: "answered",
  });
  await recordAudit({
    runId,
    policyVersion,
    type: "hitl_resolved",
    tool: "requestHumanGuidance",
    outcome: "answered",
    actor: `slack:${response.responder.id}`,
    amount: response.preauthorizedGoodwillUsd,
    counterparty: input.topic,
    summary: response.preauthorizedGoodwillUsd
      ? `Guidance from @${response.responder.name} (pre-authorized up to $${response.preauthorizedGoodwillUsd.toFixed(2)} goodwill)`
      : `Human guidance received from @${response.responder.name}`,
    note: response.answer,
  });

  return {
    outcome: "answered",
    responder: response.responder,
    answer: response.answer,
    preauthorizedGoodwillUsd: response.preauthorizedGoodwillUsd,
  };
}

/**
 * After an approved operation runs, records the result in the Slack card's
 * thread and in the chat, so the approver sees whether money actually moved.
 */
export async function reportExecution(input: {
  toolCallId: string;
  ui: Pick<ApprovalUpdate, "kind" | "amount" | "counterparty">;
  approval: Extract<ApprovalOutcome, { outcome: "approved" }>;
  result: { ok: true; reference: string } | { ok: false; detail: string };
  meta?: Omit<RunMeta, "timeoutMs">;
}) {
  const { approver, slackMessage } = input.approval;
  if (input.result.ok) {
    await replyInThread(slackMessage, `💰 Executed · \`${input.result.reference}\``);
    await emitApprovalUpdate(input.toolCallId, { ...input.ui, status: "approved" });
  } else {
    await replyInThread(slackMessage, `⚠️ Approved, but NOT executed: ${input.result.detail}. No money moved.`);
    await emitApprovalUpdate(input.toolCallId, {
      ...input.ui,
      status: "blocked",
      detail: input.result.detail,
    });
    await recordAudit({
      runId: getWorkflowMetadata().workflowRunId,
      policyVersion: input.meta?.policyVersion,
      type: "hitl_resolved",
      tool: input.ui.kind === "refund" ? "issueRefund" : "processWithdrawal",
      outcome: "blocked",
      actor: `slack:${approver.id}`,
      amount: input.ui.amount,
      counterparty: input.ui.counterparty,
      summary: `Approved by @${approver.name} but blocked at execution: ${input.result.detail}`,
    });
  }
}
