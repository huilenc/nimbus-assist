// Unit tests for the assisted-withdrawal policy (policies/withdrawals.cedar). Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { assessWithdrawal } from "../lib/withdrawal-policy.ts";
import { WITHDRAWAL_APPROVAL_THRESHOLD_USD } from "../lib/compliance.ts";

const galicia = { id: "acc_01", label: "Banco Galicia", accountType: "bank_account", last4: "3910", addedDaysAgo: 420 };
const newWallet = { id: "acc_03", label: "CryptoMax Wallet", accountType: "external_wallet", last4: "9012", addedDaysAgo: 1 };

const base = { customerId: "cus_1001", balance: 1284.5, withdrawnToday: 0, dailyLimit: 1000 };

test("small withdrawal to a long-standing linked account goes without a human", () => {
  const r = assessWithdrawal({ ...base, account: galicia, amount: 150 });
  assert.equal(r.decision, "auto_approve");
  assert.deepEqual(r.riskSignals, []);
});

test("the Cedar limit and WITHDRAWAL_APPROVAL_THRESHOLD_USD never drift apart", () => {
  const atLimit = assessWithdrawal({ ...base, balance: 10_000, account: galicia, amount: WITHDRAWAL_APPROVAL_THRESHOLD_USD });
  const overLimit = assessWithdrawal({ ...base, balance: 10_000, account: galicia, amount: WITHDRAWAL_APPROVAL_THRESHOLD_USD + 0.01 });
  assert.equal(atLimit.decision, "auto_approve");
  assert.equal(overLimit.decision, "needs_approval");
});

test("ANY amount to a payout account linked days ago needs a human (scam / ATO pattern)", () => {
  const r = assessWithdrawal({ ...base, account: newWallet, amount: 20 });
  assert.equal(r.decision, "needs_approval");
  assert.ok(r.riskSignals.some((s) => s.includes("less than 7 days")));
});

test("draining the account needs a human even under the amount limit", () => {
  const r = assessWithdrawal({ ...base, balance: 300, account: galicia, amount: 290 });
  assert.equal(r.decision, "needs_approval");
  assert.deepEqual(r.decidedBy, ["drains_balance"]);
});

test("not enough balance is denied outright (no human can approve it)", () => {
  const r = assessWithdrawal({ ...base, balance: 100, account: galicia, amount: 150 });
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "insufficient_funds");
});

test("the daily limit counts what was already withdrawn today", () => {
  const r = assessWithdrawal({ ...base, withdrawnToday: 900, account: galicia, amount: 150 });
  assert.equal(r.decision, "deny");
  assert.equal(r.code, "over_daily_limit");
});

test("unlinked accounts are denied: support can't release funds to arbitrary accounts", () => {
  const r = assessWithdrawal({ ...base, account: undefined, amount: 10 });
  assert.equal(r.code, "account_not_found");
});

test("zero, negative and NaN amounts are denied", () => {
  for (const amount of [0, -5, Number.NaN]) {
    assert.equal(assessWithdrawal({ ...base, account: galicia, amount }).code, "invalid_amount");
  }
});

test("a large withdrawal to a newly linked wallet lists every reason for the reviewer", () => {
  const r = assessWithdrawal({ ...base, account: newWallet, amount: 999 });
  assert.equal(r.decision, "needs_approval");
  assert.equal(r.riskSignals.length, 2, r.riskSignals.join(" | "));
});

test("the same withdrawal twice in a day needs a human (re-processed on 'yes, confirmed')", () => {
  const r = assessWithdrawal({ ...base, account: galicia, amount: 400, withdrawnToday: 400, identicalWithdrawnToday: true });
  assert.equal(r.decision, "needs_approval");
  assert.deepEqual(r.decidedBy, ["possible_duplicate_withdrawal"]);
  assert.ok(r.riskSignals.some((s) => s.includes("identical withdrawal")));
});

test("a different amount to the same linked account the same day still goes on its own", () => {
  const r = assessWithdrawal({ ...base, account: galicia, amount: 150, withdrawnToday: 400, identicalWithdrawnToday: false });
  assert.equal(r.decision, "auto_approve");
});
