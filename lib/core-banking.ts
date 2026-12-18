/**
 * Mock "core banking" ledger for the fictional Nimbus wallet.
 *
 * Persisted via lib/kv.ts (Upstash Redis / Vercel KV when configured, or
 * in-memory fallback locally) so serverless workflow steps, Slack webhooks,
 * and UI routes always see the same account state.
 *
 * All money math uses integer cents internally to avoid floating-point drift.
 *
 * IMPORTANT: only workflow *steps* and route handlers may import this module.
 * Workflow code runs in a replayed sandbox and must never touch external state directly.
 */

import { kvDelete, kvGetJson, kvSetJson } from "./kv.ts";

export type Transaction = {
  id: string;
  date: string; // YYYY-MM-DD
  merchant: string; // for withdrawals: "Withdrawal to <account>"; for refunds: "Refund · <merchant>"
  amount: number; // positive USD magnitude (credit when kind === "refund", debit otherwise)
  currency: "USD";
  kind: "card" | "withdrawal" | "refund";
  status?: "completed" | "failed";
  failureReason?: string;
};

export type Refund = {
  id: string;
  transactionId: string;
  amount: number;
  reason: string;
  approvedBy: string; // "policy:auto" or the Slack approver
  createdAt: string;
};

export type LinkedAccount = {
  id: string;
  label: string;
  accountType: "bank_account" | "external_wallet";
  last4: string;
  /** Days since the customer linked this payout account. Newly linked accounts are an ATO/scam signal. */
  addedDaysAgo: number;
};

export type Withdrawal = {
  id: string;
  accountId: string;
  amount: number;
  note?: string;
  approvedBy: string;
  createdAt: string;
};

export type SupportCase = {
  caseId: string;
  category: string;
  summary: string;
  transactionId?: string;
  status: "open";
  createdAt: string;
};

export type GoodwillGrant = {
  maxAmountCents: number;
  authorizedBy: string;
  createdAt: string;
};

export type Card = { last4: string; status: "active" | "frozen"; frozenReason?: string };

export type Customer = {
  id: string;
  name: string;
  currency: "USD";
  balance: number;
  dailyWithdrawalLimit: number;
};

const BANK_KEY = "nimbus:bank:v5";

// The demo customer. In a real app this comes from the authenticated session,
// never from the model (the agent cannot choose whose data it reads).
const DEMO_CUSTOMER = {
  id: "cus_1001",
  name: "Sofía Romero",
  currency: "USD" as const,
  initialBalanceCents: 128_450, // $1,284.50
  dailyWithdrawalLimitCents: 100_000, // $1,000.00
};

const SEEDED_TRANSACTIONS: readonly Transaction[] = [
  {
    id: "txn_508",
    date: "2026-11-29",
    merchant: "Withdrawal to Chase Checking ••••7742",
    amount: 700,
    currency: "USD",
    kind: "withdrawal",
    status: "failed",
    failureReason: "Bank gateway timeout — funds were not debited",
  },
  { id: "txn_507", date: "2026-11-28", merchant: "XJ*DIGITAL SVCS", amount: 87.4, currency: "USD", kind: "card", status: "completed" },
  { id: "txn_506", date: "2026-11-27", merchant: "Spotify", amount: 9.99, currency: "USD", kind: "card", status: "completed" },
  { id: "txn_505", date: "2026-11-27", merchant: "Spotify", amount: 9.99, currency: "USD", kind: "card", status: "completed" },
  { id: "txn_504", date: "2026-11-25", merchant: "TechStore", amount: 649, currency: "USD", kind: "card", status: "completed" },
  { id: "txn_503", date: "2026-11-24", merchant: "Supermercado Día", amount: 85.2, currency: "USD", kind: "card", status: "completed" },
  { id: "txn_502", date: "2026-11-22", merchant: "Uber", amount: 12.3, currency: "USD", kind: "card", status: "completed" },
  { id: "txn_501", date: "2026-11-20", merchant: "Café Martínez", amount: 4.5, currency: "USD", kind: "card", status: "completed" },
];

// Customer's own already-linked payout accounts. Support can only withdraw to these
// (linking a new payout account requires human verification).
const LINKED_ACCOUNTS: readonly LinkedAccount[] = [
  { id: "acc_01", label: "Banco Galicia", accountType: "bank_account", last4: "3910", addedDaysAgo: 420 },
  { id: "acc_02", label: "Chase Checking", accountType: "bank_account", last4: "7742", addedDaysAgo: 210 },
  // Linked yesterday: classic "safe account" / account-takeover scam scenario.
  { id: "acc_03", label: "CryptoMax Wallet", accountType: "external_wallet", last4: "9012", addedDaysAgo: 1 },
];

type BankState = {
  balanceCents: number;
  card: Card;
  refundsByTransaction: Record<string, Refund>;
  refundsByIdempotencyKey: Record<string, Refund>;
  withdrawals: Withdrawal[];
  withdrawalsByIdempotencyKey: Record<string, Withdrawal>;
  cases: SupportCase[];
  goodwillGrants: Record<string, GoodwillGrant>; // transactionId (or "*") -> grant
};

function initialState(): BankState {
  return {
    balanceCents: DEMO_CUSTOMER.initialBalanceCents,
    card: { last4: "4821", status: "active" },
    refundsByTransaction: {},
    refundsByIdempotencyKey: {},
    withdrawals: [],
    withdrawalsByIdempotencyKey: {},
    cases: [],
    goodwillGrants: {},
  };
}

async function loadState(): Promise<BankState> {
  const loaded = await kvGetJson<BankState>(BANK_KEY);
  if (!loaded) return initialState();
  return {
    ...initialState(),
    ...loaded,
    cases: loaded.cases ?? [],
    goodwillGrants: loaded.goodwillGrants ?? {},
  };
}

async function saveState(state: BankState): Promise<void> {
  await kvSetJson(BANK_KEY, state);
}

/** Restores the demo account to its initial balance, active card, and clean history. */
export async function resetDemoBank(): Promise<void> {
  await kvDelete(BANK_KEY);
}

export async function getCustomer(): Promise<Customer> {
  const state = await loadState();
  return {
    id: DEMO_CUSTOMER.id,
    name: DEMO_CUSTOMER.name,
    currency: DEMO_CUSTOMER.currency,
    balance: fromCents(state.balanceCents),
    dailyWithdrawalLimit: fromCents(DEMO_CUSTOMER.dailyWithdrawalLimitCents),
  };
}

export async function getCard(): Promise<Card> {
  const state = await loadState();
  return { ...state.card };
}

/** Card payments plus session withdrawals & refunds, newest first. */
function allTransactions(state: BankState): Transaction[] {
  const sessionEvents: { createdAt: string; txn: Transaction }[] = [
    ...state.withdrawals.map((w) => {
      const acc = findLinkedAccount(w.accountId);
      return {
        createdAt: w.createdAt,
        txn: {
          id: withdrawalTransactionId(w.id),
          date: w.createdAt.slice(0, 10),
          merchant: `Withdrawal to ${acc ? `${acc.label} ••••${acc.last4}` : w.accountId}`,
          amount: w.amount,
          currency: "USD" as const,
          kind: "withdrawal" as const,
          status: "completed" as const,
        },
      };
    }),
    ...Object.values(state.refundsByTransaction).map((r) => {
      const original = SEEDED_TRANSACTIONS.find((t) => t.id === r.transactionId);
      return {
        createdAt: r.createdAt,
        txn: {
          id: refundTransactionId(r.id),
          date: r.createdAt.slice(0, 10),
          merchant: `Refund · ${original?.merchant ?? r.transactionId}`,
          amount: r.amount,
          currency: "USD" as const,
          kind: "refund" as const,
          status: "completed" as const,
        },
      };
    }),
  ];

  sessionEvents.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return [...sessionEvents.map((e) => e.txn), ...SEEDED_TRANSACTIONS];
}

export async function listTransactions(limit: number) {
  const state = await loadState();
  return allTransactions(state)
    .slice(0, limit)
    .map((txn) => ({ ...txn, refundedAmount: state.refundsByTransaction[txn.id]?.amount ?? 0 }));
}

export async function findTransaction(id: string): Promise<Transaction | undefined> {
  const state = await loadState();
  return allTransactions(state).find((txn) => txn.id === id);
}

export async function findRefund(transactionId: string): Promise<Refund | undefined> {
  const state = await loadState();
  return state.refundsByTransaction[transactionId];
}

export async function countRefundsSince(isoDate: string): Promise<number> {
  const state = await loadState();
  return Object.values(state.refundsByTransaction).filter((refund) => refund.createdAt >= isoDate).length;
}

/** Card charges from the same merchant, same amount, within `days` of `txn`. */
export function findPossibleDuplicate(txn: Transaction, days = 3) {
  if (txn.kind !== "card") return undefined;
  const t = Date.parse(txn.date);
  return SEEDED_TRANSACTIONS.find(
    (other) =>
      other.kind === "card" &&
      other.id !== txn.id &&
      other.merchant === txn.merchant &&
      other.amount === txn.amount &&
      Math.abs(Date.parse(other.date) - t) <= days * 86_400_000,
  );
}

// ─── Goodwill Pre-Authorization (from Slack Specialist Modal) ───────────────

export async function grantPreauthorizedGoodwill(input: {
  transactionId?: string;
  maxAmountUsd: number;
  authorizedBy: string;
}): Promise<void> {
  const state = await loadState();
  const key = input.transactionId ?? "*";
  state.goodwillGrants[key] = {
    maxAmountCents: toCents(input.maxAmountUsd),
    authorizedBy: input.authorizedBy,
    createdAt: new Date().toISOString(),
  };
  await saveState(state);
}

export async function getPreauthorizedGoodwill(transactionId: string): Promise<GoodwillGrant | undefined> {
  const state = await loadState();
  return state.goodwillGrants[transactionId] ?? state.goodwillGrants["*"];
}

export type CreateRefundResult =
  | { ok: true; refund: Refund; newBalance: number }
  | { ok: false; code: "already_refunded"; refund: Refund };

/**
 * Credits the refund to the customer's balance.
 *
 * Idempotent: calling it twice with the same `idempotencyKey` (for example
 * when a workflow step is retried after a crash) returns the first refund
 * instead of paying twice.
 */
export async function createRefund(input: {
  transactionId: string;
  amount: number;
  reason: string;
  approvedBy: string;
  idempotencyKey: string;
}): Promise<CreateRefundResult> {
  const state = await loadState();
  const previous = state.refundsByIdempotencyKey[input.idempotencyKey];
  if (previous) return { ok: true, refund: previous, newBalance: fromCents(state.balanceCents) };

  const existing = state.refundsByTransaction[input.transactionId];
  if (existing) return { ok: false, code: "already_refunded", refund: existing };

  const amountCents = toCents(input.amount);
  const refund: Refund = {
    id: `rfd_${input.idempotencyKey.slice(-8)}`,
    transactionId: input.transactionId,
    amount: fromCents(amountCents),
    reason: input.reason,
    approvedBy: input.approvedBy,
    createdAt: new Date().toISOString(),
  };
  state.refundsByTransaction[input.transactionId] = refund;
  state.refundsByIdempotencyKey[input.idempotencyKey] = refund;
  state.balanceCents += amountCents;
  if (input.reason === "goodwill_credit") {
    delete state.goodwillGrants[input.transactionId];
    delete state.goodwillGrants["*"];
  }
  await saveState(state);

  return { ok: true, refund, newBalance: fromCents(state.balanceCents) };
}

// ─── Assisted Withdrawals ───────────────────────────────────────────────────

export function listLinkedAccounts(): LinkedAccount[] {
  return LINKED_ACCOUNTS.map((a) => ({ ...a }));
}

export function findLinkedAccount(id: string): LinkedAccount | undefined {
  return LINKED_ACCOUNTS.find((a) => a.id === id);
}

function withdrawnTodayCents(state: BankState): number {
  const today = new Date().toISOString().slice(0, 10);
  return state.withdrawals
    .filter((w) => w.createdAt.startsWith(today))
    .reduce((sum, w) => sum + toCents(w.amount), 0);
}

/** Total withdrawn today (UTC), for the daily withdrawal limit. */
export async function withdrawnToday(): Promise<number> {
  const state = await loadState();
  return fromCents(withdrawnTodayCents(state));
}

/** Was a withdrawal to this linked account, for this amount, already processed today? */
export async function identicalWithdrawalToday(accountId: string, amount: number): Promise<boolean> {
  const state = await loadState();
  const today = new Date().toISOString().slice(0, 10);
  const targetCents = toCents(amount);
  return state.withdrawals.some(
    (w) => w.accountId === accountId && toCents(w.amount) === targetCents && w.createdAt.startsWith(today),
  );
}

export type CreateWithdrawalResult =
  | { ok: true; withdrawal: Withdrawal; newBalance: number }
  | { ok: false; code: "insufficient_funds" | "over_daily_limit" | "account_not_found" };

/**
 * Releases a withdrawal to one of the customer's linked payout accounts.
 * Idempotent like createRefund.
 *
 * Funds and the daily limit are checked AGAIN here, at execution time: a
 * withdrawal can wait hours for approval, and the balance may have changed.
 */
export async function createWithdrawal(input: {
  accountId: string;
  amount: number;
  note?: string;
  approvedBy: string;
  idempotencyKey: string;
}): Promise<CreateWithdrawalResult> {
  const state = await loadState();
  const previous = state.withdrawalsByIdempotencyKey[input.idempotencyKey];
  if (previous) return { ok: true, withdrawal: previous, newBalance: fromCents(state.balanceCents) };

  if (!findLinkedAccount(input.accountId)) return { ok: false, code: "account_not_found" };
  const amountCents = toCents(input.amount);
  if (amountCents > state.balanceCents) return { ok: false, code: "insufficient_funds" };
  if (withdrawnTodayCents(state) + amountCents > DEMO_CUSTOMER.dailyWithdrawalLimitCents) {
    return { ok: false, code: "over_daily_limit" };
  }

  const withdrawal: Withdrawal = {
    id: `wdw_${input.idempotencyKey.slice(-8)}`,
    accountId: input.accountId,
    amount: fromCents(amountCents),
    note: input.note,
    approvedBy: input.approvedBy,
    createdAt: new Date().toISOString(),
  };
  state.withdrawals.push(withdrawal);
  state.withdrawalsByIdempotencyKey[input.idempotencyKey] = withdrawal;
  state.balanceCents -= amountCents;
  await saveState(state);

  return { ok: true, withdrawal, newBalance: fromCents(state.balanceCents) };
}

/** Withdrawals and refunds show up in the statement as `txn_…` entries. */
function withdrawalTransactionId(withdrawalId: string) {
  return `txn_${withdrawalId}`;
}

function refundTransactionId(refundId: string) {
  return `txn_${refundId}`;
}

// ─── Support Cases ──────────────────────────────────────────────────────────

export async function recordSupportCase(input: {
  caseId: string;
  category: string;
  summary: string;
  transactionId?: string;
}): Promise<SupportCase> {
  const state = await loadState();
  const existing = state.cases.find((c) => c.caseId === input.caseId);
  if (existing) return existing;

  const entry: SupportCase = {
    ...input,
    status: "open",
    createdAt: new Date().toISOString(),
  };
  state.cases = [entry, ...state.cases].slice(0, 20);
  await saveState(state);
  return entry;
}

export async function listSupportCases(): Promise<SupportCase[]> {
  const state = await loadState();
  return [...state.cases];
}

// ─── Card ───────────────────────────────────────────────────────────────────

/** Freezing is protective and reversible, so it never needs an approver. */
export async function freezeCard(reason: string): Promise<Card> {
  const state = await loadState();
  if (state.card.status !== "frozen") {
    state.card = { ...state.card, status: "frozen", frozenReason: reason };
    await saveState(state);
  }
  return { ...state.card };
}

function toCents(usd: number): number {
  return Math.round(usd * 100);
}

function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}
