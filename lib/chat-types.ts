import type { InferUITools, UIMessage } from "ai";
import type { ApprovalUpdate } from "./approvals";
import type { LinkedAccount, SupportCase } from "./core-banking";
import type { supportTools } from "@/workflows/support-tools";

/**
 * The exact message shape the chat UI receives: tool parts are typed from the
 * real tool definitions, and `data-approval` parts carry ApprovalUpdate.
 * (Type-only imports: no server code ends up in the browser bundle.)
 */
export type NimbusUIMessage = UIMessage<
  never,
  { approval: ApprovalUpdate },
  InferUITools<typeof supportTools>
>;

export type AccountSnapshot = {
  customer: {
    name: string;
    balance: number;
    currency: string;
    id: string;
    dailyWithdrawalLimit: number;
    withdrawalLimitLeftToday: number;
  };
  card: { last4: string; status: "active" | "frozen" };
  linkedAccounts: LinkedAccount[];
  openCases: SupportCase[];
  transactions: {
    id: string;
    date: string;
    merchant: string;
    amount: number;
    kind: "card" | "withdrawal" | "refund";
    status?: "completed" | "failed";
    failureReason?: string;
    refundedAmount: number;
  }[];
  storageBackend: "redis" | "memory";
};
