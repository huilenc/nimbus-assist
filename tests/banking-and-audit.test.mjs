// Unit tests for the async ledger (core-banking), audit trail, and policy versioning.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as bank from "../lib/core-banking.ts";
import { listAuditEvents, recordAuditEvent, resetAuditLog } from "../lib/audit.ts";
import { loadPolicies, loadPolicyBundle } from "../lib/policies.ts";

test("core-banking enforces idempotency, exact cent math, re-checks limits, and resets cleanly", async () => {
  await bank.resetDemoBank();
  const initial = await bank.getCustomer();
  assert.equal(initial.balance, 1284.5);

  // Idempotent refund: calling twice with the same step key credits ONCE.
  const r1 = await bank.createRefund({
    transactionId: "txn_506",
    amount: 9.99,
    reason: "duplicate_charge",
    approvedBy: "policy:auto",
    idempotencyKey: "step_rfd_001",
  });
  const r1Retry = await bank.createRefund({
    transactionId: "txn_506",
    amount: 9.99,
    reason: "duplicate_charge",
    approvedBy: "policy:auto",
    idempotencyKey: "step_rfd_001",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1Retry.ok, true);
  assert.equal(r1.newBalance, 1294.49);
  assert.equal(r1Retry.newBalance, 1294.49);

  // Different key for the same transaction is blocked.
  const rDup = await bank.createRefund({
    transactionId: "txn_506",
    amount: 9.99,
    reason: "duplicate_charge",
    approvedBy: "policy:auto",
    idempotencyKey: "step_rfd_002",
  });
  assert.equal(rDup.ok, false);
  assert.equal(rDup.code, "already_refunded");

  // Withdrawals respect daily limit on execution re-check.
  const w1 = await bank.createWithdrawal({
    accountId: "acc_01",
    amount: 600,
    approvedBy: "slack:U1",
    idempotencyKey: "step_wdw_001",
  });
  assert.equal(w1.ok, true);
  const wOver = await bank.createWithdrawal({
    accountId: "acc_01",
    amount: 500,
    approvedBy: "slack:U1",
    idempotencyKey: "step_wdw_002",
  });
  assert.equal(wOver.ok, false);
  assert.equal(wOver.code, "over_daily_limit");

  // Card freeze, support cases, pre-authorized goodwill consumption, and reset.
  const frozen = await bank.freezeCard("lost_or_stolen");
  assert.equal(frozen.status, "frozen");

  await bank.recordSupportCase({
    caseId: "CASE-TEST01",
    category: "fraud",
    summary: "Customer reported unrecognized charge",
    transactionId: "txn_507",
  });
  assert.equal((await bank.listSupportCases()).length, 1);

  await bank.grantPreauthorizedGoodwill({
    transactionId: "txn_503",
    maxAmountUsd: 20,
    authorizedBy: "slack:U_SPEC",
  });
  assert.equal((await bank.getPreauthorizedGoodwill("txn_503"))?.maxAmountCents, 2000);
  const gw = await bank.createRefund({
    transactionId: "txn_503",
    amount: 20,
    reason: "goodwill_credit",
    approvedBy: "slack:U_SPEC (pre-authorized)",
    idempotencyKey: "step_gw_001",
  });
  assert.equal(gw.ok, true);
  // Single-use grant is consumed after execution.
  assert.equal(await bank.getPreauthorizedGoodwill("txn_503"), undefined);
  // Refund appears as a top-level credit entry ahead of seeded transactions.
  const afterRefundTxns = await bank.listTransactions(10);
  const gwIdx = afterRefundTxns.findIndex((t) => t.kind === "refund" && t.merchant === "Refund · Supermercado Día");
  const seededIdx = afterRefundTxns.findIndex((t) => t.id === "txn_508");
  assert.ok(gwIdx >= 0 && gwIdx < seededIdx);
  assert.equal(afterRefundTxns[gwIdx].amount, 20);

  await bank.resetDemoBank();
  assert.equal((await bank.getCustomer()).balance, 1284.5);
  assert.equal((await bank.getCard()).status, "active");
  assert.equal((await bank.listSupportCases()).length, 0);
  const txns = await bank.listTransactions(10);
  assert.equal(txns[0].id, "txn_508");
  assert.equal(txns[0].status, "failed");
});

test("audit log records events newest-first, redacts PII, and resets cleanly", async () => {
  await resetAuditLog();
  await recordAuditEvent({
    type: "policy_evaluated",
    tool: "issueRefund",
    decision: "needs_approval",
    decidedBy: ["over_auto_approval_limit"],
    actor: "cedar",
    summary: "Card 4532-0151-1283-0366 refund review",
    note: "Customer mentioned CVV 999",
  });
  await recordAuditEvent({
    type: "run_completed",
    actor: "agent",
    summary: "Turn completed",
    metrics: { model: "openai/gpt-5-mini", steps: 2, inputTokens: 100, outputTokens: 50 },
  });

  const events = await listAuditEvents(10);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "run_completed");
  assert.ok(!events[1].summary.includes("4532-0151-1283-0366"));
  assert.ok(!events[1].note?.includes("999"));

  await resetAuditLog();
  assert.equal((await listAuditEvents(10)).length, 0);
});

test("policy loader computes a stable version hash and injects live constants", async () => {
  const bundle = await loadPolicyBundle();
  assert.match(bundle.version, /^[a-f0-9]{10}$/);
  assert.ok(bundle.markdownFiles.length >= 5);
  assert.ok(bundle.cedarFiles.length >= 3);

  const def = await loadPolicies();
  assert.equal(def.policyVersion, bundle.version);
  assert.ok(def.instructions.includes("$200"));
  assert.ok(def.instructions.includes("$500"));
});
