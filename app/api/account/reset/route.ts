import {
  getCard,
  getCustomer,
  listLinkedAccounts,
  listSupportCases,
  listTransactions,
  resetDemoBank,
  withdrawnToday,
} from "@/lib/core-banking";
import { resetAuditLog } from "@/lib/audit";
import { kvBackend } from "@/lib/kv";
import type { AccountSnapshot } from "@/lib/chat-types";

/**
 * Restores the demo wallet and audit log to a clean initial state so
 * reviewers can run every scenario without restarting the server.
 */
export async function POST() {
  await Promise.all([resetDemoBank(), resetAuditLog()]);

  const [customer, { last4, status }, transactions, todayWithdrawn, openCases] = await Promise.all([
    getCustomer(),
    getCard(),
    listTransactions(20),
    withdrawnToday(),
    listSupportCases(),
  ]);

  const snapshot: AccountSnapshot = {
    customer: {
      ...customer,
      withdrawalLimitLeftToday: Math.max(0, Math.round((customer.dailyWithdrawalLimit - todayWithdrawn) * 100) / 100),
    },
    card: { last4, status },
    linkedAccounts: listLinkedAccounts(),
    openCases,
    transactions,
    storageBackend: kvBackend(),
  };
  return Response.json(snapshot);
}
