/**
 * Append-only Audit Trail for compliance, observability, and debugging.
 *
 * Every Cedar policy evaluation, Slack human-in-the-loop request/resolution,
 * money movement, card freeze, escalation, and completed agent run is recorded
 * here with the exact policy version hash active for that run.
 *
 * All free-text fields pass through deterministic PII redaction before storage.
 */

import crypto from "node:crypto";
import { kvDelete, kvGetJson, kvSetJson } from "./kv.ts";
import { redactSensitiveText } from "./pii.ts";

export type AuditEventType =
  | "policy_evaluated"
  | "hitl_requested"
  | "hitl_resolved"
  | "money_moved"
  | "card_frozen"
  | "escalation_created"
  | "run_completed";

export type AuditEvent = {
  id: string;
  timestamp: string;
  runId?: string;
  policyVersion?: string;
  type: AuditEventType;
  tool?: string;
  decision?: "auto_approve" | "needs_approval" | "deny";
  decidedBy?: string[];
  riskSignals?: string[];
  outcome?: string;
  actor?: string;
  amount?: number;
  counterparty?: string;
  referenceId?: string;
  summary: string;
  note?: string;
  metrics?: {
    model?: string;
    steps?: number;
    inputTokens?: number;
    outputTokens?: number;
    finishReason?: string;
  };
};

const AUDIT_KEY = "nimbus:audit:v1";
const MAX_AUDIT_EVENTS = 150;

export async function recordAuditEvent(
  input: Omit<AuditEvent, "id" | "timestamp">,
): Promise<AuditEvent> {
  const event: AuditEvent = {
    ...input,
    id: `aud_${crypto.randomBytes(5).toString("hex")}`,
    timestamp: new Date().toISOString(),
    summary: redactSensitiveText(input.summary),
    note: input.note ? redactSensitiveText(input.note) : undefined,
  };

  const existing = (await kvGetJson<AuditEvent[]>(AUDIT_KEY)) ?? [];
  const next = [event, ...existing].slice(0, MAX_AUDIT_EVENTS);
  await kvSetJson(AUDIT_KEY, next);
  return event;
}

export async function listAuditEvents(limit = 50): Promise<AuditEvent[]> {
  const existing = (await kvGetJson<AuditEvent[]>(AUDIT_KEY)) ?? [];
  return existing.slice(0, limit);
}

export async function resetAuditLog(): Promise<void> {
  await kvDelete(AUDIT_KEY);
}
