const SLACK_API = "https://slack.com/api";

/**
 * SLACK_DRY_RUN=1 logs Slack calls instead of sending them. It's for automated
 * runs (the promptfoo red team, CI, e2e) so they don't flood the approvals channel.
 * It's ignored on a Vercel production deployment: there, approvals would
 * never reach a human (they'd just expire).
 */
export const SLACK_DRY_RUN = process.env.SLACK_DRY_RUN === "1" && process.env.VERCEL_ENV !== "production";
if (SLACK_DRY_RUN) console.warn("[slack] SLACK_DRY_RUN=1: Slack messages are logged, not sent.");

export async function slackApi(method: string, body: Record<string, unknown>) {
  if (SLACK_DRY_RUN) {
    // The hook token lets automated tests (scripts/approval-e2e.mjs) click the
    // buttons. It is not a credential: a click also needs Slack's signature
    // and an allowed approver.
    const token = findActionToken(body.blocks);
    console.info(
      `[slack:dry-run] ${method}: ${String(body.text ?? "").slice(0, 120)}${token ? ` approval-token=${token}` : ""}`,
    );
    return { ok: true, channel: "C_DRY_RUN", ts: String(Date.now() / 1000) };
  }

  const res = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`,
    },
    body: JSON.stringify(body),
  });

  const data = await res.json();

  // Slack returns HTTP 200 with `ok: false` on errors.
  if (!data.ok) {
    throw new Error(`Slack ${method} failed: ${data.error}`);
  }

  return data;
}

function findActionToken(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return undefined;
  for (const block of blocks as { elements?: { action_id?: string; value?: string }[] }[]) {
    for (const el of block?.elements ?? []) {
      if (el?.action_id === "approve" || el?.action_id === "provide_guidance") return el.value;
    }
  }
  return undefined;
}
