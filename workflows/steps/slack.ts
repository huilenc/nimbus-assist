/** Steps that post to Slack. Network calls → steps (automatic retries). */

import { getStepMetadata } from "workflow";
import { slackApi } from "@/lib/slack";
import { recordAuditEvent } from "@/lib/audit";
import * as bank from "@/lib/core-banking";
import { approvalBlocks, escalationBlocks, guidanceBlocks, resolveBlocks } from "@/lib/slack-blocks";

export type PostedMessage = { channel: string; ts: string; blocks: Record<string, unknown>[] };

export async function postApprovalRequest(input: Parameters<typeof approvalBlocks>[0]): Promise<PostedMessage> {
  "use step";
  const blocks = approvalBlocks(input);
  const res = await slackApi("chat.postMessage", {
    channel: process.env.SLACK_APPROVAL_CHANNEL_ID,
    text: input.card.summary,
    blocks,
  });
  return { channel: res.channel, ts: res.ts, blocks };
}

export async function postGuidanceRequest(input: {
  token: string;
  topic: string;
  question: string;
  customerContext: string;
  runId: string;
  policyVersion?: string;
  expiresIn: string;
}): Promise<PostedMessage> {
  "use step";
  const { id, name } = await bank.getCustomer();
  const blocks = guidanceBlocks({ ...input, customer: { id, name } });
  const res = await slackApi("chat.postMessage", {
    channel: process.env.SLACK_APPROVAL_CHANNEL_ID,
    text: `Human input needed for ${name}: ${input.topic}`,
    blocks,
  });
  return { channel: res.channel, ts: res.ts, blocks };
}

/** Removes the buttons from a Slack card and adds final status lines. */
export async function resolveSlackMessage(message: PostedMessage, ...statusLines: string[]) {
  "use step";
  await slackApi("chat.update", {
    channel: message.channel,
    ts: message.ts,
    text: statusLines.join(" · "),
    blocks: resolveBlocks(message.blocks, ...statusLines),
  });
}

/**
 * Posts a reply in the approval card's thread. Used for what happened AFTER
 * the decision (money moved or not). The card itself is updated by the Slack
 * route on click; writing here instead of editing the card avoids two writers
 * racing on the same message, and the thread doubles as an audit log.
 */
export async function replyInThread(message: PostedMessage, text: string) {
  "use step";
  await slackApi("chat.postMessage", { channel: message.channel, thread_ts: message.ts, text });
}

export async function postEscalation(input: {
  category: string;
  summary: string;
  transactionId?: string;
  runId: string;
  policyVersion?: string;
}) {
  "use step";
  // Stable across retries → the same case keeps the same ID.
  const caseId = `CASE-${getStepMetadata().stepId.slice(-6).toUpperCase()}`;
  const [{ id, name }, transaction] = await Promise.all([
    bank.getCustomer(),
    input.transactionId ? bank.findTransaction(input.transactionId) : Promise.resolve(undefined),
  ]);

  await slackApi("chat.postMessage", {
    channel: process.env.SLACK_APPROVAL_CHANNEL_ID,
    text: `Case ${caseId} escalated (${input.category}) for ${name}`,
    blocks: escalationBlocks({ ...input, caseId, customer: { id, name }, transaction }),
  });

  await bank.recordSupportCase({
    caseId,
    category: input.category,
    summary: input.summary,
    transactionId: input.transactionId,
  });

  await recordAuditEvent({
    runId: input.runId,
    policyVersion: input.policyVersion,
    type: "escalation_created",
    tool: "escalateToHuman",
    outcome: input.category,
    actor: "agent",
    referenceId: caseId,
    counterparty: transaction?.merchant,
    summary: `Escalated case ${caseId} (${input.category}) to Slack`,
    note: input.summary,
  });

  return { caseId };
}
