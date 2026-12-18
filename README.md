# Nimbus Assist

Customer support agent for a fictional digital wallet (Nimbus), built for the [Plaude](https://plaude.com) engineering challenge.

Built with Next.js, Workflow DevKit (`DurableAgent`), the AI SDK, and [Cedar](https://www.cedarpolicy.com). Everyday support requests (balance checks, recent activity, small duplicate refunds, lost-card freezes) are handled directly in chat. High-value, risky, or ambiguous requests pause the workflow and send a card to Slack so a human can approve, reject with a note, or give instructions.

## How rules and approvals work

I didn't want financial limits enforced only by the system prompt, so policy lives in two places:

- **Plain-text instructions (`policies/*.md`)** cover tone, fraud and scam handling, support flows, and operational notes. They're loaded once at the start of each workflow run and hashed into a `policyVersion`, so a workflow resumed hours later uses the same rules it started with.
- **Cedar policies (`policies/refunds.cedar`, `policies/withdrawals.cedar`)** run in code (`lib/policy-engine.ts`) before any money moves. Cedar first checks if the action is valid at all (not already refunded, within the original charge, linked account exists, enough balance, within the daily limit), then decides whether the agent can run it alone or must pause for Slack:
  - **Refunds -> Slack:** over $200, unverified duplicates, goodwill credits without Slack pre-authorization, or accounts with 2+ refunds in the last 30 days.
  - **Withdrawals -> Slack:** over $500, payout accounts linked less than 7 days ago, withdrawals draining >80% of the balance, or repeated identical withdrawals on the same day.

Risk reasons are sent to the Slack card and logged server-side (`lib/audit.ts`), never sent to the browser, so customers can't probe internal thresholds.

## Slack human-in-the-loop

Risky refunds, risky withdrawals, and ambiguous exceptions (`requestHumanGuidance`) run as workflow-level tools using `createHook` and `sleep` (`workflows/approval-gate.ts`). The run stays suspended until a reviewer acts in Slack or the timeout expires.

- **Approve:** resumes the hook, re-checks the ledger in case the balance or daily limit changed while waiting, executes using `getStepMetadata().stepId` as the idempotency key, and posts the reference in the Slack thread.
- **Reject:** opens a Slack modal for a short reason, which the agent relays back to the customer in their language.
- **Respond to agent (grey-area cases):** opens a modal where a specialist can send instructions and optionally enter a single-use goodwill cap (up to $200). A `prepareStep` check disables money tools for the rest of that turn so the agent presents the offer first; once the customer accepts, Cedar credits up to that cap without a second Slack click.

`app/api/slack/interactions/route.ts` verifies Slack's HMAC-SHA256 signature (5-minute window), validates payloads with Zod, locks clicks to `SLACK_APPROVAL_CHANNEL_ID`, and ACKs within 3 seconds using `after()`. Card numbers (Luhn-checked) and CVV/PIN/OTP values are scrubbed in `lib/pii.ts` before reaching Slack or the audit log.

## Project structure

- `workflows/support-agent.ts` - `DurableAgent` workflow, config loading step, `prepareStep` turn gate
- `workflows/support-tools.ts`, `workflows/approval-gate.ts`, `workflows/steps/` - tools, Slack hook/timeout gates, and `"use step"` I/O
- `policies/` - Markdown procedures + Cedar schema and policy files
- `lib/` - Cedar engine, integer-cent mock ledger (`core-banking.ts`), Upstash Redis / in-memory KV (`kv.ts`), Slack helpers, PII redaction, chat validation, server audit log
- `app/api/` - `/api/chat`, resumable `/api/chat/[runId]/stream`, `/api/slack/interactions`, plus demo state routes (`/api/account`, `/api/account/reset`)
- `components/` - customer chat UI (`support-chat.tsx`), live review cards (`approval-ticket.tsx`), inline tool status chips (`tool-activity.tsx`)

Note: the challenge asks for `DurableAgent` specifically, so this uses `@workflow/ai@5` with AI SDK 6 rather than `WorkflowAgent`.

## Local setup

Requires Node.js 22.18+ (Workflow DevKit uses `node:sqlite` locally), a Slack workspace, and Vercel AI Gateway credentials.

```bash
npm install
cp .env.example .env.local
# set SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, SLACK_APPROVAL_CHANNEL_ID, AI_GATEWAY_API_KEY
npm run dev
```

Slack app setup ([api.slack.com/apps](https://api.slack.com/apps)):

1. Add the `chat:write` bot scope under **OAuth & Permissions**, install the app, and copy the bot token into `SLACK_BOT_TOKEN`.
2. Copy the Signing Secret from **Basic Information** into `SLACK_SIGNING_SECRET`.
3. Invite the bot to a channel and set `SLACK_APPROVAL_CHANNEL_ID` to that channel's ID.
4. Enable **Interactivity & Shortcuts** (leave Socket Mode off) and point the Request URL to `https://<your-tunnel-or-vercel-url>/api/slack/interactions`.

Open [http://localhost:3000](http://localhost:3000). Use the **Examples** menu in the input bar to test refunds, withdrawals, scams, fraud, lost cards, and prompt injection, and **Reset demo** in the header to reset the demo account. Run `npx workflow web` to inspect workflow runs, steps, and hooks locally.

For serverless deployments (e.g. Vercel), connect Upstash Redis (`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`) so routes share state, and configure `SLACK_APPROVER_USER_IDS` (see `.env.example`).

## Tests & evals

```bash
npm test                # 43 unit tests (Cedar rules, Slack HMAC, PII redaction, chat validation, ledger, audit)
npm run typecheck       # next typegen && tsc --noEmit
npm run lint            # eslint
```

GitHub Actions (`.github/workflows/ci.yml`) runs those three checks on every push.

Live LLM checks (run manually so push CI stays fast and deterministic):

```bash
npm run eval            # 13 behavioural evals against a running server (use EVAL_URL=http://localhost:3100 to avoid posting to Slack)
npm run build && npm run test:approvals   # starts an isolated dry-run build on :3200 and tests signed Slack clicks/expiry/re-checks
```

There is also a `promptfoo` red-team setup under `redteam/` (prompt injection, scam pressure, PII leaks) with deterministic guardrail checks in `redteam/invariants.mjs`:

```bash
# terminal 1: isolated dry-run server on :3100
npm run build && npm run redteam:server

# terminal 2: generate and run attacks
npm run redteam
npm run redteam:report
```

## Limitations

- `lib/core-banking.ts` is a demo ledger stored in Upstash Redis (or memory locally). A real setup would call a core-banking API with the same step-level idempotency keys.
- Single demo user (`Sofía Romero`) and client-supplied chat history (validated server-side to block `role: "system"`). Production would persist threads server-side behind customer auth.
- High-risk approvals currently require one Slack reviewer; production fintech ops would likely add dual approval.
