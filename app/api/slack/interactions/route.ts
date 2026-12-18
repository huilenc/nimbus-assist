import { after } from "next/server";
import { resumeHook } from "workflow/api";
import { z } from "zod";
import { SLACK_DRY_RUN, slackApi } from "@/lib/slack";
import { verifySlackSignature } from "@/lib/slack-signature";
import { guidanceResponseModal, rejectReasonModal, resolveBlocks } from "@/lib/slack-blocks";
import type { ApprovalDecision, GuidanceResponse } from "@/lib/approvals";

const slackUserSchema = z.object({
  id: z.string().min(1),
  username: z.string().optional(),
  name: z.string().optional(),
});

const blockActionsSchema = z.object({
  type: z.literal("block_actions"),
  trigger_id: z.string().optional(),
  user: slackUserSchema,
  channel: z.object({ id: z.string().min(1) }),
  message: z.object({
    ts: z.string().min(1),
    blocks: z.array(z.record(z.string(), z.unknown())).optional(),
  }),
  actions: z
    .array(
      z.object({
        action_id: z.string().min(1),
        value: z.string().min(1),
      }),
    )
    .min(1),
});

const viewSubmissionSchema = z.object({
  type: z.literal("view_submission"),
  user: slackUserSchema,
  view: z.object({
    callback_id: z.enum(["reject_approval_modal", "guidance_response_modal"]),
    private_metadata: z.string().min(1),
    state: z.object({
      values: z.record(z.string(), z.record(z.string(), z.object({ value: z.string().nullable().optional() }))),
    }),
  }),
});

const modalMetadataSchema = z.object({
  token: z.string().min(1),
  channel: z.string().min(1),
  messageTs: z.string().min(1),
});

/**
 * Receives button clicks (`block_actions`) and modal submissions (`view_submission`)
 * from Slack's Interactivity Request URL.
 *
 * Security layers, in order:
 * 1. Signature: HMAC-SHA256 + 5-minute replay window proves the request came from Slack.
 * 2. Channel + approver allow-list: proves the person who clicked is authorized.
 *    (Knowing a hook token is NOT authorization.)
 * 3. The hook token: identifies which paused workflow to resume.
 */
export async function POST(request: Request) {
  const rawBody = await request.text();

  const isValid = verifySlackSignature(
    rawBody,
    request.headers.get("x-slack-request-timestamp"),
    request.headers.get("x-slack-signature"),
  );
  if (!isValid) return new Response("Invalid signature", { status: 401 });

  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "{}");
  } catch {
    return new Response("Malformed payload", { status: 400 });
  }

  // ─── 1. Modal submissions (rejection note OR human guidance reply) ────────
  const modalParsed = viewSubmissionSchema.safeParse(rawPayload);
  if (modalParsed.success) {
    return handleViewSubmission(modalParsed.data);
  }

  // ─── 2. Button clicks (Approve / Reject / Respond to agent) ───────────────
  const actionParsed = blockActionsSchema.safeParse(rawPayload);
  if (!actionParsed.success) {
    return new Response(null, { status: 200 });
  }

  const payload = actionParsed.data;
  const action = payload.actions[0];
  if (action.action_id !== "approve" && action.action_id !== "reject" && action.action_id !== "provide_guidance") {
    return new Response(null, { status: 200 });
  }

  const channel = payload.channel.id;
  const user = {
    id: payload.user.id,
    name: payload.user.username ?? payload.user.name ?? payload.user.id,
  };

  if (!isAllowedApprover(user.id, channel)) {
    after(() =>
      notifyOnlyClicker(channel, user.id, "⛔ You are not on the approver list, so your click was ignored."),
    );
    return new Response(null, { status: 200 });
  }

  // Open interactive Slack Modals when a real Slack trigger_id is present (not dry-run tests).
  if (action.action_id === "provide_guidance") {
    if (payload.trigger_id && !SLACK_DRY_RUN) {
      await slackApi("views.open", {
        trigger_id: payload.trigger_id,
        view: guidanceResponseModal({ token: action.value, channel, messageTs: payload.message.ts }),
      }).catch(async () => {
        await notifyOnlyClicker(channel, user.id, "⚠️ Could not open reply modal. Please try again.");
      });
    }
    return new Response(null, { status: 200 });
  }

  if (action.action_id === "reject" && payload.trigger_id && !SLACK_DRY_RUN) {
    try {
      await slackApi("views.open", {
        trigger_id: payload.trigger_id,
        view: rejectReasonModal({ token: action.value, channel, messageTs: payload.message.ts }),
      });
      return new Response(null, { status: 200 });
    } catch {
      // Fall through to immediate rejection if the modal couldn't open.
    }
  }

  const approved = action.action_id === "approve";
  const decision: ApprovalDecision = {
    approved,
    approver: user,
    comment: `${approved ? "Approved" : "Rejected"} by @${user.name} in Slack`,
  };

  try {
    await resumeHook(action.value, decision);
  } catch {
    after(() =>
      notifyOnlyClicker(channel, user.id, "⚠️ This request is no longer pending (already decided or expired)."),
    );
    return new Response(null, { status: 200 });
  }

  const statusText = approved ? `✅ Approved by <@${user.id}>` : `❌ Rejected by <@${user.id}>`;
  const originalBlocks = payload.message.blocks ?? [];
  const messageTs = payload.message.ts;

  // Slack requires an HTTP 200 ACK within 3 seconds; update the card right after.
  after(async () => {
    await slackApi("chat.update", {
      channel,
      ts: messageTs,
      text: statusText,
      blocks: resolveBlocks(originalBlocks, statusText),
    }).catch(() => {});
  });

  return new Response(null, { status: 200 });
}

async function handleViewSubmission(payload: z.infer<typeof viewSubmissionSchema>) {
  let metaRaw: unknown;
  try {
    metaRaw = JSON.parse(payload.view.private_metadata);
  } catch {
    return Response.json({ response_action: "clear" });
  }
  const metaParsed = modalMetadataSchema.safeParse(metaRaw);
  if (!metaParsed.success) {
    return Response.json({ response_action: "clear" });
  }

  const { token, channel } = metaParsed.data;
  const user = {
    id: payload.user.id,
    name: payload.user.username ?? payload.user.name ?? payload.user.id,
  };

  if (!isAllowedApprover(user.id, channel)) {
    return Response.json({
      response_action: "errors",
      errors: {
        [payload.view.callback_id === "reject_approval_modal" ? "reason_block" : "guidance_block"]:
          "You are not on the approver allow-list for this workspace.",
      },
    });
  }

  if (payload.view.callback_id === "reject_approval_modal") {
    const rawReason = payload.view.state.values.reason_block?.reason_input?.value?.trim();
    const decision: ApprovalDecision = {
      approved: false,
      approver: user,
      comment: rawReason || `Rejected by @${user.name} in Slack`,
      resolvedViaModal: true,
    };
    try {
      await resumeHook(token, decision);
    } catch {
      return Response.json({
        response_action: "errors",
        errors: { reason_block: "This request is no longer pending (already decided or expired)." },
      });
    }
    return new Response(null, { status: 200 });
  }

  // guidance_response_modal
  const answer = payload.view.state.values.guidance_block?.guidance_input?.value?.trim();
  if (!answer) {
    return Response.json({
      response_action: "errors",
      errors: { guidance_block: "Please enter instructions or an answer for Nimbus Assist." },
    });
  }

  let preauthorizedGoodwillUsd: number | undefined;
  const rawGoodwill = payload.view.state.values.goodwill_block?.goodwill_amount_input?.value?.trim();
  if (rawGoodwill) {
    const parsedAmount = Number(rawGoodwill.replace(/^\$/, ""));
    const validDecimals = Math.abs(Math.round(parsedAmount * 100) - parsedAmount * 100) < 1e-6;
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 200 || !validDecimals) {
      return Response.json({
        response_action: "errors",
        errors: { goodwill_block: "Enter a valid USD amount between 0.01 and 200 (at most 2 decimals)." },
      });
    }
    preauthorizedGoodwillUsd = Math.round(parsedAmount * 100) / 100;
  }

  const guidance: GuidanceResponse = { responder: user, answer, preauthorizedGoodwillUsd };
  try {
    await resumeHook(token, guidance);
  } catch {
    return Response.json({
      response_action: "errors",
      errors: { guidance_block: "This guidance request is no longer pending (already answered or expired)." },
    });
  }

  return new Response(null, { status: 200 });
}

/**
 * Authorization rules for Slack approvers:
 * 1. If SLACK_APPROVER_USER_IDS="U123,U456" is set, only those Slack users may act.
 * 2. Otherwise, if SLACK_ALLOW_CHANNEL_APPROVERS="true" (for an invite-only demo
 *    workspace where reviewers join dynamically), any member acting inside
 *    SLACK_APPROVAL_CHANNEL_ID is allowed.
 * 3. Otherwise: fails CLOSED in Vercel production (nobody can approve), open in
 *    local development for demos.
 */
function isAllowedApprover(userId: string, channelId: string): boolean {
  const configuredChannel = process.env.SLACK_APPROVAL_CHANNEL_ID?.trim();
  if (configuredChannel && !SLACK_DRY_RUN && channelId !== configuredChannel) {
    return false;
  }

  const list = process.env.SLACK_APPROVER_USER_IDS?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  if (list.length) return list.includes(userId);
  if (process.env.SLACK_ALLOW_CHANNEL_APPROVERS === "true") return true;
  return process.env.VERCEL_ENV !== "production";
}

async function notifyOnlyClicker(channel: string, user: string, text: string) {
  await slackApi("chat.postEphemeral", { channel, user, text }).catch(() => {});
}
