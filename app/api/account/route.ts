import { connection } from "next/server";
import {
  getCard,
  getCustomer,
  listLinkedAccounts,
  listSupportCases,
  listTransactions,
  withdrawnToday,
} from "@/lib/core-banking";
import { kvBackend } from "@/lib/kv";
import type { AccountSnapshot } from "@/lib/chat-types";

/**
 * Read-only snapshot of the demo account (used by evals and end-to-end tests).
 * The agent itself never calls this route — it reads data through its tools.
 */
export async function GET() {
  await connection(); // always fresh: balances change when money moves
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
