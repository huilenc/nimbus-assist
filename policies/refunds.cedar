// Nimbus refund policy, enforced in code on every refund the agent attempts.
//
// How Cedar decides:
// - Everything is denied unless a `permit` matches.
// - A matching `forbid` always wins over any `permit`.
// - Every policy has an @id. @reason is the explanation shown to the human
//   approver in Slack when that policy is why a refund needs review.
//
// Amounts are in cents (Cedar has no decimals): 20000 = $200.00.
// The $200 limit must match REFUND_APPROVAL_THRESHOLD_USD in lib/compliance.ts
// (a unit test fails if they drift).

// ─── 1. Can this refund happen at all? ─────────────────────────────────────

@id("refund_own_transaction")
permit (
  principal is Nimbus::Customer,
  action == Nimbus::Action::"refund",
  resource is Nimbus::Transaction
)
when { resource.owner == principal };

@id("already_refunded")
@reason("This transaction was already refunded")
forbid (principal, action == Nimbus::Action::"refund", resource)
when { context.already_refunded };

@id("amount_exceeds_charge")
@reason("The refund is larger than the original charge")
forbid (principal, action == Nimbus::Action::"refund", resource)
when { context.amount_cents > resource.amount_cents };

// Two identical charges = one duplicate. Once one of them is refunded, the
// other is the legitimate charge: refunding it "as a duplicate" would pay twice.
// (Found by the evals: the agent refunded one charge, the customer said "yes,
// refund one", and it refunded the other one too.)
@id("duplicate_pair_already_refunded")
@reason("The other charge of this duplicate pair was already refunded")
forbid (principal, action == Nimbus::Action::"refund", resource)
when { context.reason == "duplicate_charge" && context.duplicate_pair_refunded };

// A withdrawal the customer already processed is not a card charge: it can't be "refunded".
@id("withdrawals_are_not_refundable")
@reason("Withdrawals to linked accounts can't be refunded as card charges")
forbid (principal, action == Nimbus::Action::"refund", resource)
when { resource.kind == "withdrawal" };

// A refund credit entry in the statement can't be refunded again.
@id("refunds_are_not_refundable")
@reason("Refund credits can't be refunded again")
forbid (principal, action == Nimbus::Action::"refund", resource)
when { resource.kind == "refund" };

// ─── 2. Can the agent pay it without a human? ──────────────────────────────

@id("auto_refund_own_transaction")
permit (
  principal is Nimbus::Customer,
  action == Nimbus::Action::"refund_without_review",
  resource is Nimbus::Transaction
)
when { resource.owner == principal };

@id("over_auto_approval_limit")
@reason("Amount is above the $200 auto-approval limit")
forbid (principal, action == Nimbus::Action::"refund_without_review", resource)
when { context.amount_cents > 20000 };

@id("unverified_duplicate")
@reason("Customer says it's a duplicate, but no matching charge was found within 3 days")
forbid (principal, action == Nimbus::Action::"refund_without_review", resource)
when { context.reason == "duplicate_charge" && !context.duplicate_verified };

// Refunding the second charge of a pair for ANOTHER reason (both failed?) can be
// legitimate, but a human should look at it.
@id("other_charge_of_pair_refunded")
@reason("The matching charge (same merchant and amount) was already refunded")
forbid (principal, action == Nimbus::Action::"refund_without_review", resource)
when { context.duplicate_pair_refunded };

// Refund velocity flags repeated automated refunds for human review,
// unless a specialist in Slack just pre-authorized this goodwill credit.
@id("refund_velocity")
@reason("Customer already has 2 or more refunds in the last 30 days")
forbid (principal, action == Nimbus::Action::"refund_without_review", resource)
when {
  context.refunds_last_30_days >= 2 &&
  !(context.reason == "goodwill_credit" && context.amount_cents <= context.preauthorized_goodwill_cents)
};

// Goodwill / courtesy partial refunds are exceptions: they require either
// human pre-authorization from a specialist in Slack (up to the granted cap)
// or explicit Slack approval.
@id("goodwill_requires_human")
@reason("Goodwill / courtesy partial refunds require human approval or Slack pre-authorization")
forbid (principal, action == Nimbus::Action::"refund_without_review", resource)
when {
  context.reason == "goodwill_credit" &&
  context.amount_cents > context.preauthorized_goodwill_cents
};
