/** Step wrapper for recording compliance and observability events in the Audit Trail. */

import { recordAuditEvent, type AuditEvent } from "@/lib/audit";

export async function recordAudit(input: Omit<AuditEvent, "id" | "timestamp">) {
  "use step";
  return recordAuditEvent(input);
}
