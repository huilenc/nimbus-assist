import type { ApprovalKind, ApprovalUpdate } from "@/lib/approvals";
import { AlertTriangleIcon, CheckCircleIcon, ShieldCheckIcon } from "./icons";

/**
 * Customer-facing live review status card driven by `data-approval` parts
 * streamed from the durable workflow. Updates live across page refreshes
 * without leaking internal channels, staff handles, or risk thresholds.
 */

const COPY: Record<
  ApprovalKind,
  {
    title: string;
    firstStage: string;
    reviewerLabel: string;
    done: string;
    doneNote: string;
    pendingNote: string;
  }
> = {
  refund: {
    title: "Refund review",
    firstStage: "Submitted",
    reviewerLabel: "Support team",
    done: "Credited",
    doneNote: "Approved and credited to your Nimbus balance.",
    pendingNote:
      "Our team is reviewing your refund request. You can close this page — your status updates here automatically.",
  },
  withdrawal: {
    title: "Withdrawal review",
    firstStage: "Submitted",
    reviewerLabel: "Security check",
    done: "Released",
    doneNote: "Approved and released to your linked payout account.",
    pendingNote:
      "For your security, our team is reviewing this withdrawal before releasing it. You can close this page and check back any time.",
  },
  guidance: {
    title: "Specialist check",
    firstStage: "Submitted",
    reviewerLabel: "Specialist",
    done: "Reviewed",
    doneNote: "A specialist reviewed your case — see Nimbus Assist's update below.",
    pendingNote:
      "Checking with a support specialist on your question. You can close this page and we'll continue right here.",
  },
};

function finalStage(update: ApprovalUpdate) {
  const copy = COPY[update.kind];
  switch (update.status) {
    case "pending":
      return {
        label: update.kind === "guidance" ? "Update" : "Decision",
        badge: "In review",
        surface:
          update.kind === "guidance"
            ? "bg-pastel-sky text-pastel-sky-ink"
            : "bg-pastel-peach text-pastel-peach-ink",
        pill: "bg-surface/85 text-ink",
        tone: "text-muted",
        icon: "pending" as const,
        note: copy.pendingNote,
      };
    case "approved":
    case "answered":
      return {
        label: copy.done,
        badge: copy.done,
        surface:
          update.kind === "guidance"
            ? "bg-pastel-sky text-pastel-sky-ink"
            : "bg-pastel-mint text-pastel-mint-ink",
        pill: "bg-surface/85 text-ok",
        tone: "text-ok",
        icon: "ok" as const,
        note: copy.doneNote,
      };
    case "rejected":
      return {
        label: "Declined",
        badge: "Declined",
        surface: "bg-pastel-blush text-pastel-blush-ink",
        pill: "bg-surface/85 text-danger",
        tone: "text-danger",
        icon: "alert" as const,
        note: `Our team couldn't approve this ${update.kind}. See the explanation below.`,
      };
    case "blocked":
      return {
        label: "Not executed",
        badge: "Not processed",
        surface: "bg-pastel-butter text-pastel-butter-ink",
        pill: "bg-surface/85 text-warn",
        tone: "text-warn",
        icon: "alert" as const,
        note: `Approved, but not processed: ${update.detail ?? "your account changed while it waited"}. No money moved.`,
      };
    case "expired":
      return {
        label: "Follow-up",
        badge: "Follow-up",
        surface: "bg-pastel-butter text-pastel-butter-ink",
        pill: "bg-surface/85 text-warn",
        tone: "text-warn",
        icon: "alert" as const,
        note: "This review is taking longer than usual. A support agent will follow up with you directly.",
      };
  }
}

export function ApprovalTicket({ update }: { update: ApprovalUpdate }) {
  const final = finalStage(update);
  const pending = update.status === "pending";
  const copy = COPY[update.kind];

  return (
    <section
      aria-label={copy.title}
      aria-live="polite"
      className="animate-rise my-3 w-full max-w-lg rounded-[22px] border border-line/80 bg-surface p-1.5 shadow-card"
    >
      <div className={`flex items-center justify-between gap-3 rounded-2xl px-4 py-2.5 ${final.surface}`}>
        <div className="flex items-center gap-2">
          {final.icon === "pending" && <ShieldCheckIcon className="h-3.5 w-3.5" />}
          {final.icon === "ok" && <CheckCircleIcon className="h-3.5 w-3.5" />}
          {final.icon === "alert" && <AlertTriangleIcon className="h-3.5 w-3.5" />}
          <span className="text-xs font-semibold tracking-tight">{copy.title}</span>
        </div>
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${final.pill}`}>
          {pending && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-warn animate-waiting" />}
          {final.badge}
        </span>
      </div>

      <div className="px-4 pt-3 pb-3">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-[13.5px] font-semibold text-ink">
            {update.kind === "withdrawal" ? `To ${update.counterparty}` : update.counterparty}
          </p>
          {typeof update.amount === "number" && (
            <p className="font-mono text-sm font-semibold tabular-nums text-ink">${update.amount.toFixed(2)}</p>
          )}
        </div>

        <ol className="relative mt-3.5 grid grid-cols-3 gap-2 pt-0.5 text-[11px]">
          <div aria-hidden className="pointer-events-none absolute top-[5px] right-[18%] left-[8px] h-px bg-line" />
          <Stage label={copy.firstStage} state="done" />
          <Stage
            label={copy.reviewerLabel}
            state={pending ? "active" : "done"}
            detail={pending ? "reviewing…" : "done"}
          />
          <Stage label={final.label} state={pending ? "todo" : "done"} tone={final.tone} />
        </ol>

        <p className="mt-3 text-xs leading-relaxed text-muted">{final.note}</p>
      </div>
    </section>
  );
}

function Stage({
  label,
  state,
  detail,
  tone = "text-ink",
}: {
  label: string;
  state: "done" | "active" | "todo";
  detail?: string;
  tone?: string;
}) {
  const dot =
    state === "done"
      ? "bg-ink ring-2 ring-surface"
      : state === "active"
        ? "bg-warn ring-2 ring-surface animate-waiting"
        : "border border-line bg-surface ring-2 ring-surface";
  return (
    <li className="relative z-10 flex flex-col gap-0.5">
      <span aria-hidden className={`h-2.5 w-2.5 rounded-full ${dot}`} />
      <span className={`mt-1 font-medium ${state === "todo" ? "text-muted" : tone}`}>{label}</span>
      {detail && <span className={`text-[10px] ${state === "active" ? "text-warn" : "text-muted"}`}>{detail}</span>}
    </li>
  );
}
