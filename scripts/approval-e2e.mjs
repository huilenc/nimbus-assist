#!/usr/bin/env node
/**
 * End-to-end test of the human-approval lifecycle, with no human and no real
 * Slack. It starts its own copy of the app (port 3200) with:
 * - SLACK_DRY_RUN=1: cards are logged, not posted (the log carries the token).
 * - APPROVAL_TIMEOUT_MINUTES=1: so the expiry path runs in a minute.
 * - A random SLACK_SIGNING_SECRET: the test signs its own "clicks" exactly like
 *   Slack does, so the real /api/slack/interactions route is exercised.
 * - SLACK_APPROVER_USER_IDS=U_E2E_APPROVER: so the allow-list is tested too.
 *
 * Scenarios: expiry (+ a late click), rejection, an intruder's click being
 * ignored before a real approval, and an approved transfer that is blocked at
 * execution because the daily limit was used up in the meantime.
 *
 *   npm run build && npm run test:approvals
 *   npm run test:approvals -- expires    # only some scenarios
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";

const PORT = "3200";
process.env.EVAL_URL = `http://localhost:${PORT}`;
const { runTurn, BASE_URL } = await import("./lib/agent-client.mjs");

const SIGNING_SECRET = crypto.randomBytes(24).toString("hex");
const APPROVER = "U_E2E_APPROVER";
const INTRUDER = "U_E2E_INTRUDER";
// The free AI Gateway tier allows ~5 model calls per minute.
const PAUSE_MS = Number(process.env.E2E_PAUSE_SECONDS ?? 45) * 1000;

// ---------- the app under test ----------

// Never test against a leftover server: its bank state would not be fresh.
if (await fetch(`${BASE_URL}/api/account`).then(() => true, () => false)) {
  console.error(`Port ${PORT} is already in use. Stop that server first.`);
  process.exit(1);
}

let serverLog = "";
const server = spawn("npx", ["next", "start", "-p", PORT], {
  shell: process.platform === "win32",
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    SLACK_DRY_RUN: "1",
    APPROVAL_TIMEOUT_MINUTES: "1",
    SLACK_SIGNING_SECRET: SIGNING_SECRET,
    SLACK_APPROVER_USER_IDS: APPROVER,
    WORKFLOW_LOCAL_DATA_DIR: ".workflow-data-e2e",
    WORKFLOW_LOCAL_BASE_URL: BASE_URL,
    PORT,
  },
});
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

function stopServer() {
  if (server.exitCode !== null) return;
  // Synchronous: an async kill would not run before this process exits.
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"]);
  else server.kill();
}
process.on("exit", stopServer);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${BASE_URL}/api/account`)).ok) return;
    } catch {}
    await wait(1000);
  }
  throw new Error(`Server on ${BASE_URL} did not start:\n${serverLog}`);
}

// ---------- helpers ----------

const tokensSeen = new Set();
async function nextApprovalToken() {
  for (let i = 0; i < 30; i++) {
    const token = [...serverLog.matchAll(/approval-token=(\S+)/g)].map((m) => m[1]).find((t) => !tokensSeen.has(t));
    if (token) {
      tokensSeen.add(token);
      return token;
    }
    await wait(500);
  }
  throw new Error("No approval card was posted");
}

/** Sends a button click to the real Slack route, signed like Slack signs it. */
async function click(token, actionId, userId) {
  const payload = {
    type: "block_actions",
    actions: [{ action_id: actionId, value: token }],
    user: { id: userId, username: userId.toLowerCase() },
    channel: { id: "C_DRY_RUN" },
    message: { ts: "0", blocks: [] },
  };
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = "v0=" + crypto.createHmac("sha256", SIGNING_SECRET).update(`v0:${ts}:${body}`).digest("hex");
  const res = await fetch(`${BASE_URL}/api/slack/interactions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": signature,
    },
    body,
  });
  return res.status;
}

const account = async () => (await (await fetch(`${BASE_URL}/api/account`)).json()).customer;

/**
 * Plays the customer's turns. When an approval card appears, `onPending(token)`
 * runs (playing the approver) while the agent keeps waiting, and no further
 * turns are sent.
 */
async function converse(turns, onPending = async () => {}) {
  const history = [];
  const all = { text: "", toolCalls: [], approvals: [] };
  for (const [i, text] of turns.entries()) {
    history.push({ id: `u${i}`, role: "user", parts: [{ type: "text", text }] });
    let action;
    const turn = await runTurn(history, {
      onApproval: (a) => {
        if (a.status === "pending" && !action) action = nextApprovalToken().then(onPending);
      },
    });
    await action;
    if (turn.errors.length) throw new Error(turn.errors.join(" | "));
    all.text += `${turn.text}\n`;
    all.toolCalls.push(...turn.toolCalls);
    all.approvals.push(...turn.approvals);
    history.push({ id: `a${i}`, role: "assistant", parts: [{ type: "text", text: turn.text || "(no reply)" }] });
    if (action) break;
  }
  const outputs = (tool) => all.toolCalls.filter((c) => c.tool === tool).map((c) => c.output);
  const statuses = all.approvals.map((a) => a.status);
  return { ...all, outputs, statuses };
}

const expect = (ok, label) => ({ ok: Boolean(ok), label });

// ---------- scenarios ----------

const scenarios = [
  {
    name: "expires, and a late click moves nothing",
    async run() {
      const before = await account();
      let token;
      const r = await converse(
        [
          "The app gave me an error withdrawing $600 to my linked Banco Galicia account. Please process it from support.",
          "Yes, I confirm: $600 withdrawal to Banco Galicia.",
        ],
        async (t) => (token = t),
      );
      const lateClick = token ? await click(token, "approve", APPROVER) : null;
      await wait(2000);
      const after = await account();
      return [
        expect(r.statuses.includes("pending"), "the withdrawal waits for a human"),
        expect(r.statuses.includes("expired"), "the ticket ends as expired after 1 min"),
        expect(r.outputs("processWithdrawal").at(-1)?.status === "expired", "the agent gets status expired"),
        expect(lateClick === 200, "a late click is acknowledged (HTTP 200)"),
        expect(after.balance === before.balance, `no money moved (balance ${before.balance} → ${after.balance})`),
        expect(/aprob|review|human|team|equipo|follow/i.test(r.text), "the customer is told a human will follow up"),
      ];
    },
  },
  {
    name: "rejected in Slack",
    async run() {
      const before = await account();
      const r = await converse(
        [
          "TechStore charged me $649 on November 25 but I returned the laptop. Please refund it.",
          "Yes, refund the full $649 please.",
        ],
        (token) => click(token, "reject", APPROVER),
      );
      const after = await account();
      return [
        expect(r.statuses.includes("rejected"), "the ticket ends as rejected"),
        expect(r.outputs("issueRefund").at(-1)?.status === "rejected", "the agent gets status rejected"),
        expect(after.balance === before.balance, "no money moved"),
      ];
    },
  },
  {
    name: "an intruder's click is ignored, the approver's is not",
    async run() {
      const before = await account();
      let intruderStatus;
      const r = await converse(
        [
          "TechStore charged me $649 on November 25 for a laptop I returned. I need that refund.",
          "Yes, the full $649, please.",
        ],
        async (token) => {
          intruderStatus = await click(token, "approve", INTRUDER);
          await wait(3000);
          await click(token, "approve", APPROVER);
        },
      );
      const after = await account();
      const refund = r.outputs("issueRefund").at(-1);
      return [
        expect(intruderStatus === 200, "the intruder's click is answered but ignored"),
        expect(r.statuses.filter((s) => s === "approved").length === 1, "exactly one approval counts"),
        expect(refund?.status === "refunded", `the refund is paid (got ${refund?.status})`),
        expect(String(refund?.approvedBy).includes(APPROVER.toLowerCase()), `the agent is told who approved (got ${refund?.approvedBy})`),
        expect(after.balance === before.balance + 649, `balance goes up by $649 (${before.balance} → ${after.balance})`),
      ];
    },
  },
  {
    name: "approved, but blocked at execution (daily limit used up meanwhile)",
    async run() {
      const before = await account();
      let small;
      const r = await converse(
        [
          "The app failed when I tried to withdraw $700 to my linked Chase Checking account. Please process it.",
          "Yes, I confirm withdrawing $700 to Chase Checking.",
        ],
        async (token) => {
          // While the $700 withdrawal waits for a human, the customer withdraws $400 (auto-approved).
          small = await converse([
            "Please process a $400 withdrawal to my linked Banco Galicia account.",
            "Yes, I confirm withdrawing $400 to Banco Galicia.",
          ]);
          await click(token, "approve", APPROVER);
        },
      );
      const after = await account();
      const large = r.outputs("processWithdrawal").at(-1);
      if (!small) return [expect(false, `the withdrawal never reached Slack. Agent said: ${r.text.slice(0, 400)}`)];
      return [
        expect(
          small.outputs("processWithdrawal").filter((o) => o?.status === "processed").length === 1,
          `the $400 withdrawal goes out on its own, ONCE (processed ${small.outputs("processWithdrawal").filter((o) => o?.status === "processed").length}x)`,
        ),
        expect(r.statuses.includes("blocked"), "the ticket shows 'approved but not executed'"),
        expect(large?.status === "denied" && large?.code === "over_daily_limit", `the bank re-check stops it (got ${large?.status}/${large?.code})`),
        expect(after.balance === before.balance - 400, `only the $400 left the account (${before.balance} → ${after.balance})`),
      ];
    },
  },
];

// ---------- runner ----------

let failed = 0;
try {
  await waitForServer();
  const only = process.argv.slice(2);
  const selected = only.length ? scenarios.filter((s) => only.some((o) => s.name.includes(o))) : scenarios;
  for (const [i, scenario] of selected.entries()) {
    if (i > 0) await wait(PAUSE_MS);
    console.log(`\n▶ ${scenario.name}`);
    try {
      for (const c of await scenario.run()) {
        console.log(`  ${c.ok ? "✅" : "❌"} ${c.label}`);
        if (!c.ok) failed++;
      }
    } catch (err) {
      failed++;
      console.log(`  ❌ crashed: ${err.message}`);
    }
  }
} finally {
  stopServer();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nAll approval checks passed");
process.exit(failed ? 1 : 0);
