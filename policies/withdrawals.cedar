// Nimbus assisted-withdrawal policy, enforced in code on every withdrawal the
// support agent attempts. Deny by default, `forbid` beats `permit`, and each
// @reason is shown to the human reviewer in Slack (never to the customer).
//
// Amounts are in cents: 50000 = $500.00. The $500 limit must match
// WITHDRAWAL_APPROVAL_THRESHOLD_USD in lib/compliance.ts (a unit test checks it).
//
// The agent can only withdraw funds to the customer's OWN already-linked bank
// or wallet accounts. Linking a new payout account requires human verification.

// ─── 1. Can this withdrawal happen at all? ─────────────────────────────────

@id("withdraw_to_own_account")
permit (
  principal is Nimbus::Customer,
  action == Nimbus::Action::"withdraw",
  resource is Nimbus::LinkedAccount
)
when { resource.owner == principal };

@id("insufficient_funds")
@reason("The customer doesn't have enough balance")
forbid (principal, action == Nimbus::Action::"withdraw", resource)
when { context.amount_cents > context.balance_cents };

@id("over_daily_limit")
@reason("Above the customer's daily withdrawal limit")
forbid (principal, action == Nimbus::Action::"withdraw", resource)
when { context.withdrawn_today_cents + context.amount_cents > context.daily_limit_cents };

// ─── 2. Can the agent process it without a human? ──────────────────────────

@id("auto_withdraw_to_own_account")
permit (
  principal is Nimbus::Customer,
  action == Nimbus::Action::"withdraw_without_review",
  resource is Nimbus::LinkedAccount
)
when { resource.owner == principal };

@id("over_withdrawal_approval_limit")
@reason("Amount is above the $500 auto-approval limit for assisted withdrawals")
forbid (principal, action == Nimbus::Action::"withdraw_without_review", resource)
when { context.amount_cents > 50000 };

// Account-takeover / "safe account" scammers tell victims to link a new
// destination wallet and withdraw immediately.
@id("new_linked_account")
@reason("Payout account was linked less than 7 days ago (account-takeover / scam signal)")
forbid (principal, action == Nimbus::Action::"withdraw_without_review", resource)
when { resource.added_days_ago < 7 };

// Draining the account in one withdrawal is another classic scam pattern.
@id("drains_balance")
@reason("Withdrawal would move more than 80% of the customer's balance")
forbid (principal, action == Nimbus::Action::"withdraw_without_review", resource)
when { context.amount_cents * 5 > context.balance_cents * 4 };

// The same withdrawal twice in a day is usually a mistake (agent retrying after
// "yes, confirmed", or duplicate request). Let a human decide.
@id("possible_duplicate_withdrawal")
@reason("An identical withdrawal (same account, same amount) was already processed today")
forbid (principal, action == Nimbus::Action::"withdraw_without_review", resource)
when { context.identical_withdrawn_today };
