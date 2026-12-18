/**
 * Slack Block Kit builders for approvals, human guidance requests, escalations,
 * and interactive Modals (rejection notes + human input).
 *
 * Design rule: the approver must decide on RAW DATA computed by code
 * (transaction, amounts, risk signals), not on the model's summary. The
 * model's justification is shown, clearly labelled as AI-generated, escaped
 * against Slack mrkdwn injection, and scrubbed of payment secrets (PAN/CVV).
 */

import type { Customer, LinkedAccount, Transaction } from "./core-banking.ts";
import { redactSensitiveText } from "./pii.ts";

type Block = Record<string, unknown>;

export const money = (n: number) => `$${n.toFixed(2)}`;
const humanize = (s: string) => s.replaceAll("_", " ");

/** What an approval card shows. Built by code from bank data, never by the model. */
export type ApprovalCard = {
  title: string;
  /** Plain-text notification fallback (shown in Slack notifications). */
  summary: string;
  fields: [label: string, value: string][];
};

export function refundCard(input: {
  customer: Pick<Customer, "id" | "name">;
  transaction: Transaction;
  amount: number;
  reason: string;
}): ApprovalCard {
  const { transaction: txn } = input;
  return {
    title: "💸 Refund approval needed",
    summary: `Refund approval needed: ${money(input.amount)} for ${input.customer.name} (${txn.merchant})`,
    fields: [
      ["Customer", `${input.customer.name} (\`${input.customer.id}\`)`],
      ["Refund amount", `*${money(input.amount)}* of ${money(txn.amount)}`],
      ["Transaction", `\`${txn.id}\` · ${txn.merchant}`],
      ["Charged on", txn.date],
      ["Reason", humanize(input.reason)],
    ],
  };
}

export function withdrawalCard(input: {
  customer: Pick<Customer, "id" | "name" | "balance">;
  account: LinkedAccount;
  amount: number;
  note?: string;
}): ApprovalCard {
  const { account } = input;
  return {
    title: "🏦 Assisted withdrawal approval needed",
    summary: `Withdrawal approval needed: ${money(input.amount)} for ${input.customer.name} to ${account.label} ••••${account.last4}`,
    fields: [
      ["Customer", `${input.customer.name} (\`${input.customer.id}\`)`],
      ["Amount", `*${money(input.amount)}* (balance ${money(input.customer.balance)})`],
      ["Destination", `${account.label} ••••${account.last4} (${humanize(account.accountType)})`],
      ["Account linked", `${account.addedDaysAgo} day(s) ago`],
      ["Note", input.note ? escapeMrkdwn(input.note) : "—"],
    ],
  };
}

export function approvalBlocks(input: {
  token: string;
  card: ApprovalCard;
  justification: string;
  riskSignals: string[];
  runId: string;
  policyVersion?: string;
  expiresIn: string;
}): Block[] {
  return [
    { type: "header", text: { type: "plain_text", text: input.card.title } },
    {
      type: "section",
      fields: [...input.card.fields, ["Expires in", input.expiresIn]].map(([label, value]) => field(label, value)),
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Why it needs a human (Nimbus Cedar policy)*\n${input.riskSignals.map((s) => `• ${s}`).join("\n") || "• none"}`,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        // Quoted + labelled: this text was written by the model and may be wrong.
        text: `*Agent justification* _(AI-generated, verify against the data above)_\n>${escapeMrkdwn(input.justification)}`,
      },
    },
    contextFooter(input.runId, input.policyVersion),
    decisionButtons(input.token),
  ];
}

export function guidanceBlocks(input: {
  token: string;
  customer: Pick<Customer, "id" | "name">;
  topic: string;
  question: string;
  customerContext: string;
  runId: string;
  policyVersion?: string;
  expiresIn: string;
}): Block[] {
  return [
    { type: "header", text: { type: "plain_text", text: "💬 Human input needed" } },
    {
      type: "section",
      fields: [
        field("Customer", `${input.customer.name} (\`${input.customer.id}\`)`),
        field("Topic", escapeMrkdwn(input.topic)),
        field("Expires in", input.expiresIn),
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Question for the team* _(AI-generated)_\n>${escapeMrkdwn(input.question)}`,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Context*\n>${escapeMrkdwn(input.customerContext)}`,
      },
    },
    contextFooter(input.runId, input.policyVersion),
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "Respond to agent" },
          style: "primary",
          action_id: "provide_guidance",
          value: input.token,
        },
      ],
    },
  ];
}

export function escalationBlocks(input: {
  caseId: string;
  category: string;
  summary: string;
  customer: Pick<Customer, "id" | "name">;
  transaction?: Transaction;
  runId: string;
  policyVersion?: string;
}): Block[] {
  const icon = { fraud: "🚨", complaint: "📣", vulnerable_customer: "🤝" }[input.category] ?? "🙋";
  const fields = [
    field("Case", `\`${input.caseId}\``),
    field("Category", humanize(input.category)),
    field("Customer", `${input.customer.name} (\`${input.customer.id}\`)`),
  ];
  if (input.transaction) {
    const t = input.transaction;
    fields.push(field("Transaction", `\`${t.id}\` · ${t.merchant} · ${money(t.amount)} · ${t.date}`));
  }
  return [
    { type: "header", text: { type: "plain_text", text: `${icon} Case escalated by Nimbus Assist` } },
    { type: "section", fields },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Agent summary* _(AI-generated)_\n>${escapeMrkdwn(input.summary)}`,
      },
    },
    contextFooter(input.runId, input.policyVersion),
  ];
}

/** Approve / Reject buttons. The hook token travels in `value`. */
export function decisionButtons(token: string): Block {
  return {
    type: "actions",
    elements: [
      {
        type: "button",
        text: { type: "plain_text", text: "Approve" },
        style: "primary",
        action_id: "approve",
        value: token,
      },
      {
        type: "button",
        text: { type: "plain_text", text: "Reject" },
        style: "danger",
        action_id: "reject",
        value: token,
      },
    ],
  };
}

/** Slack modal opened when an approver clicks Reject, so they can provide a real reason. */
export function rejectReasonModal(metadata: { token: string; channel: string; messageTs: string }): Block {
  return {
    type: "modal",
    callback_id: "reject_approval_modal",
    private_metadata: JSON.stringify(metadata),
    title: { type: "plain_text", text: "Reject request" },
    submit: { type: "plain_text", text: "Confirm rejection" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "reason_block",
        optional: true,
        label: { type: "plain_text", text: "Reason for rejection (shared with Nimbus Assist)" },
        element: {
          type: "plain_text_input",
          action_id: "reason_input",
          multiline: true,
          max_length: 400,
          placeholder: {
            type: "plain_text",
            text: "e.g. Merchant already issued a refund, or ask customer for delivery proof",
          },
        },
      },
    ],
  };
}

/** Slack modal opened when a human replies to an ambiguous/exception guidance request. */
export function guidanceResponseModal(metadata: { token: string; channel: string; messageTs: string }): Block {
  return {
    type: "modal",
    callback_id: "guidance_response_modal",
    private_metadata: JSON.stringify(metadata),
    title: { type: "plain_text", text: "Reply to Nimbus Assist" },
    submit: { type: "plain_text", text: "Send guidance" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "guidance_block",
        optional: false,
        label: { type: "plain_text", text: "Instructions or answer for the agent" },
        element: {
          type: "plain_text_input",
          action_id: "guidance_input",
          multiline: true,
          max_length: 800,
          placeholder: {
            type: "plain_text",
            text: "e.g. Offer a $20 partial goodwill refund, or a full refund if she returns the item",
          },
        },
      },
      {
        type: "input",
        block_id: "goodwill_block",
        optional: true,
        label: { type: "plain_text", text: "Pre-authorized credit cap in USD (optional, max $200)" },
        hint: {
          type: "plain_text",
          text: "Enter a number (e.g. 30) to let the agent credit up to that amount as soon as the customer accepts — no second Approve click needed. Leave blank to review before paying.",
        },
        element: {
          type: "plain_text_input",
          action_id: "goodwill_amount_input",
          placeholder: { type: "plain_text", text: "e.g. 30" },
        },
      },
    ],
  };
}

/** Replaces the buttons of an already-posted message with final status lines. */
export function resolveBlocks(originalBlocks: Block[], ...statusLines: string[]): Block[] {
  return [
    ...originalBlocks.filter((block) => block.type !== "actions"),
    ...statusLines.map((text) => ({ type: "context", elements: [{ type: "mrkdwn", text }] })),
  ];
}

function contextFooter(runId: string, policyVersion?: string): Block {
  const versionPart = policyVersion ? ` · Policy \`v${policyVersion}\`` : "";
  return {
    type: "context",
    elements: [{ type: "mrkdwn", text: `Workflow run \`${runId}\`${versionPart}` }],
  };
}

function field(label: string, value: string) {
  return { type: "mrkdwn", text: `*${label}*\n${value}` };
}

/**
 * Scrubs payment secrets (PAN/CVV) and stops the model's or customer's text
 * from injecting Slack mentions (`<!channel>`) or malicious links.
 */
export function escapeMrkdwn(text: string) {
  return redactSensitiveText(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", "\n>");
}
