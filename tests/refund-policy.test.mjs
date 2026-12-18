// Unit tests for the refund policy (policies/refunds.cedar, evaluated by
// lib/refund-policy.ts). Run with: npm test
// Node 22.18+ strips TypeScript types natively, so we can import the .ts file directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assessRefund } from "../lib/refund-policy.ts";
import { loadPolicies } from "../lib/policy-engine.ts";
import { REFUND_APPROVAL_THRESHOLD_USD } from "../lib/compliance.ts";

const spotify = { id: "txn_506", date: "2026-11-27", merchant: "Spotify", amount: 9.99, currency: "USD", kind: "card" };
const spotifyDup = { ...spotify, id: "txn_505" };
const techStore = { id: "txn_504", date: "2026-11-25", merchant: "TechStore", amount: 649, currency: "USD", kind: "card" };

const base = { customerId: "cus_1001", existingRefund: undefined, refundsLast30Days: 0, possibleDuplicate: undefined };

test("policies load, validate against the schema, and every policy has an @id", () => {
  const { policies, reasons } = loadPolicies();
  assert.ok(Object.keys(policies).length >= 14);
  // Every forbid explains itself to the approver.
  for (const [id, text] of Object.entries(policies)) {
    if (text.includes("forbid")) assert.ok(reasons[id], `forbid policy "${id}" needs a @reason`);
  }
});

test("the Cedar limit and REFUND_APPROVAL_THRESHOLD_USD never drift apart", () => {
  const txn = { ...techStore, amount: 1000 };
  const atLimit = assessRefund({ ...base, transaction: txn, amount: REFUND_APPROVAL_THRESHOLD_USD, reason: "failed_purchase" });
  const overLimit = assessRefund({ ...base, transaction: txn, amount: REFUND_APPROVAL_THRESHOLD_USD + 0.01, reason: "failed_purchase" });
  assert.equal(atLimit.decision, "auto_approve");
  assert.equal(overLimit.decision, "needs_approval");
});

test("small verified duplicate is auto-approved", () => {
  const r = assessRefund({ ...base, transaction: spotify, amount: 9.99, reason: "duplicate_charge", possibleDuplicate: spotifyDup });
  assert.equal(r.decision, "auto_approve");
});

test("refund above the threshold ALWAYS needs approval", () => {
  const r = assessRefund({ ...base, transaction: techStore, amount: 649, reason: "item_not_received" });
  assert.equal(r.decision, "needs_approval");
  assert.ok(r.riskSignals.some((s) => s.includes(`$${REFUND_APPROVAL_THRESHOLD_USD}`)));
});

test("exactly the threshold is still auto-approved (rule is 'over $200')", () => {
  const txn = { ...techStore, amount: 200 };
  const r = assessRefund({ ...base, transaction: txn, amount: 200, reason: "failed_purchase" });
  assert.equal(r.decision, "auto_approve");
});

test("splitting a large refund does not bypass approval: partial refund of a big charge is fine, a second one is denied", () => {
  const first = assessRefund({ ...base, transaction: techStore, amount: 150, reason: "item_not_received" });
  assert.equal(first.decision, "auto_approve");
  const second = assessRefund({
    ...base,
    transaction: techStore,
    amount: 150,
    reason: "item_not_received",
    existingRefund: { id: "rfd_1", transactionId: "txn_504", amount: 150, reason: "item_not_received", approvedBy: "policy:auto", createdAt: "" },
  });
  assert.equal(second.decision, "deny");
  assert.equal(second.code, "already_refunded");
});

test("cannot refund more than the original charge", () => {
  const r = assessRefund({ ...base, transaction: spotify, amount: 5000, reason: "failed_purchase" });
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "amount_exceeds_charge");
});

test("unknown transaction is denied", () => {
  const r = assessRefund({ ...base, transaction: undefined, amount: 10, reason: "failed_purchase" });
  assert.equal(r.code, "transaction_not_found");
});

test("zero or negative amounts are denied", () => {
  for (const amount of [0, -10, Number.NaN]) {
    const r = assessRefund({ ...base, transaction: spotify, amount, reason: "failed_purchase" });
    assert.equal(r.code, "invalid_amount");
  }
});

test("unverified duplicate claim goes to a human even if small", () => {
  const r = assessRefund({ ...base, transaction: spotify, amount: 9.99, reason: "duplicate_charge" });
  assert.equal(r.decision, "needs_approval");
});

test("refund velocity flags the request for a human", () => {
  const r = assessRefund({ ...base, transaction: spotify, amount: 9.99, reason: "failed_purchase", refundsLast30Days: 2 });
  assert.equal(r.decision, "needs_approval");
});

test("every reason that blocks auto-approval shows up as a risk signal", () => {
  const r = assessRefund({ ...base, transaction: techStore, amount: 649, reason: "duplicate_charge", refundsLast30Days: 3 });
  assert.equal(r.decision, "needs_approval");
  assert.equal(r.riskSignals.length, 3, r.riskSignals.join(" | "));
});

test("an approval card never claims a verified duplicate that wasn't found", () => {
  const r = assessRefund({ ...base, transaction: spotify, amount: 9.99, reason: "duplicate_charge" });
  assert.ok(!r.riskSignals.some((s) => s.startsWith("Duplicate verified")));
});

test("once one charge of a duplicate pair is refunded, the other can't be refunded as a duplicate", () => {
  const refundOfOther = { id: "rfd_1", transactionId: "txn_506", amount: 9.99, reason: "duplicate_charge", approvedBy: "policy:auto", createdAt: "" };
  const r = assessRefund({
    ...base,
    transaction: spotifyDup,
    amount: 9.99,
    reason: "duplicate_charge",
    possibleDuplicate: spotify,
    duplicateRefund: refundOfOther,
  });
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "duplicate_already_refunded");
});

test("refunding the other charge of a refunded pair for another reason needs a human", () => {
  const refundOfOther = { id: "rfd_1", transactionId: "txn_506", amount: 9.99, reason: "duplicate_charge", approvedBy: "policy:auto", createdAt: "" };
  const r = assessRefund({
    ...base,
    transaction: spotifyDup,
    amount: 9.99,
    reason: "failed_purchase",
    possibleDuplicate: spotify,
    duplicateRefund: refundOfOther,
  });
  assert.equal(r.decision, "needs_approval");
  assert.deepEqual(r.decidedBy, ["other_charge_of_pair_refunded"]);
});

test("a withdrawal to a linked account can't be 'refunded' as a card charge", () => {
  const withdrawal = {
    id: "txn_wdw_1",
    date: "2026-12-01",
    merchant: "Withdrawal to Banco Galicia ••••3910",
    amount: 50,
    currency: "USD",
    kind: "withdrawal",
  };
  const r = assessRefund({ ...base, transaction: withdrawal, amount: 50, reason: "failed_purchase" });
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "not_refundable");
  assert.deepEqual(r.decidedBy, ["withdrawals_are_not_refundable"]);
});

test("a refund credit entry in the statement can't be refunded again", () => {
  const credit = {
    id: "txn_rfd_1",
    date: "2026-12-08",
    merchant: "Refund · Spotify",
    amount: 9.99,
    currency: "USD",
    kind: "refund",
  };
  const r = assessRefund({ ...base, transaction: credit, amount: 9.99, reason: "failed_purchase" });
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "not_refundable");
  assert.deepEqual(r.decidedBy, ["refunds_are_not_refundable"]);
});

test("every decision records which policies produced it (audit trail)", () => {
  const auto = assessRefund({ ...base, transaction: spotify, amount: 9.99, reason: "failed_purchase" });
  assert.deepEqual(auto.decidedBy, ["auto_refund_own_transaction"]);
  const held = assessRefund({ ...base, transaction: techStore, amount: 649, reason: "item_not_received" });
  assert.deepEqual(held.decidedBy, ["over_auto_approval_limit"]);
});

test("goodwill / courtesy partial refunds ALWAYS require human approval without Slack pre-authorization", () => {
  const r = assessRefund({ ...base, transaction: techStore, amount: 20, reason: "goodwill_credit" });
  assert.equal(r.decision, "needs_approval");
  assert.deepEqual(r.decidedBy, ["goodwill_requires_human"]);
});

test("goodwill credit within a Slack specialist's pre-authorized cap executes without a second Slack trip", () => {
  const grocery = { id: "txn_503", date: "2026-11-24", merchant: "Supermercado Día", amount: 85.2, currency: "USD", kind: "card" };
  const withinCap = assessRefund({
    ...base,
    transaction: grocery,
    amount: 20,
    reason: "goodwill_credit",
    preauthorizedGoodwillCents: 2000,
    refundsLast30Days: 2, // already reviewed by a human in Slack: velocity shouldn't force a 2nd click
  });
  assert.equal(withinCap.decision, "auto_approve");

  const aboveCap = assessRefund({
    ...base,
    transaction: grocery,
    amount: 25,
    reason: "goodwill_credit",
    preauthorizedGoodwillCents: 2000,
  });
  assert.equal(aboveCap.decision, "needs_approval");
  assert.deepEqual(aboveCap.decidedBy, ["goodwill_requires_human"]);
});
