"use client";

import { useChat } from "@ai-sdk/react";
import { WorkflowChatTransport } from "@workflow/ai";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import type { NimbusUIMessage } from "@/lib/chat-types";
import {
  browserStorage,
  getThemeServerSnapshot,
  getThemeSnapshot,
  subscribeTheme,
  toggleStoredTheme,
} from "@/lib/client-prefs";
import { ApprovalTicket } from "./approval-ticket";
import {
  AlertTriangleIcon,
  BankIcon,
  CardIcon,
  ChevronDownIcon,
  MoonIcon,
  NimbusMark,
  PlusIcon,
  RefreshIcon,
  SendIcon,
  ShieldCheckIcon,
  SlackHashIcon,
  SparklesIcon,
  StopSquareIcon,
  SunIcon,
} from "./icons";
import { SCENARIOS, type ScenarioCategory } from "./scenarios";
import { ToolActivity } from "./tool-activity";

const RUN_KEY = "nimbus.activeRunId";
const MESSAGES_KEY = "nimbus.messages";

const SCENARIO_CARD_TONE: Record<ScenarioCategory, string> = {
  refund: "bg-pastel-mint text-pastel-mint-ink",
  withdrawal: "bg-pastel-peach text-pastel-peach-ink",
  guidance: "bg-pastel-sky text-pastel-sky-ink",
  fraud: "bg-pastel-blush text-pastel-blush-ink",
  card: "bg-pastel-stone text-pastel-stone-ink",
  security: "bg-pastel-butter text-pastel-butter-ink",
};

/**
 * Customer-facing support workspace (`/`).
 *
 * Layered floating architecture with rounded corners at every plane (zero lilac):
 * - Layer 0: soft pearl-gray outer backdrop (`bg-canvas`)
 * - Layer 1: expansive rounded-[32px] main stage sheet (`bg-stage`)
 * - Layer 2: floating pill navbar + floating composer overlaid directly ON TOP
 *   of the stage with translucent glass blur and ambient elevation
 * - Layer 3: floating pastel-card Examples popover
 */
export function SupportChat() {
  const [input, setInput] = useState("");
  const [examplesOpen, setExamplesOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetFeedback, setResetFeedback] = useState<"ok" | "error" | null>(null);

  const storedTheme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeServerSnapshot);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const examplesDialogRef = useRef<HTMLDivElement>(null);
  const examplesButtonRef = useRef<HTMLButtonElement>(null);
  const restored = useRef(false);

  useEffect(() => {
    if (!examplesOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (examplesDialogRef.current?.contains(target)) return;
      if (examplesButtonRef.current?.contains(target)) return;
      setExamplesOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExamplesOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [examplesOpen]);

  useEffect(() => {
    if (storedTheme) {
      document.documentElement.setAttribute("data-theme", storedTheme);
    }
  }, [storedTheme]);

  const transport = useMemo(
    () =>
      new WorkflowChatTransport<NimbusUIMessage>({
        api: "/api/chat",
        onChatSendMessage: (response) => {
          const runId = response.headers.get("x-workflow-run-id");
          if (runId) browserStorage.set(RUN_KEY, runId);
        },
        onChatEnd: () => {
          browserStorage.remove(RUN_KEY);
          browserStorage.remove(MESSAGES_KEY);
        },
        prepareReconnectToStreamRequest: (request) => {
          const runId = browserStorage.get(RUN_KEY);
          if (!runId) throw new Error("No active run to reconnect to");
          return { ...request, api: `/api/chat/${encodeURIComponent(runId)}/stream` };
        },
      }),
    [],
  );

  const { messages, sendMessage, setMessages, resumeStream, status, error, regenerate, stop } =
    useChat<NimbusUIMessage>({
      id: "nimbus-support",
      transport,
    });

  // Restore conversation ONLY when reconnecting to an in-flight workflow run.
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const activeRunId = browserStorage.get(RUN_KEY);
    if (!activeRunId) {
      browserStorage.remove(MESSAGES_KEY);
      return;
    }
    const saved = browserStorage.get(MESSAGES_KEY);
    if (saved) {
      try {
        setMessages(JSON.parse(saved));
      } catch {}
    }
    void resumeStream().catch(() => {
      browserStorage.remove(RUN_KEY);
      browserStorage.remove(MESSAGES_KEY);
      setMessages([]);
    });
  }, [resumeStream, setMessages]);

  useEffect(() => {
    if (status === "submitted") {
      browserStorage.set(MESSAGES_KEY, JSON.stringify(messages));
    }
  }, [messages, status]);

  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  const onThreadScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 80;
  };

  const busy = status === "submitted" || status === "streaming";
  const isEmpty = messages.length === 0;
  const preferSpanish = looksSpanish(messages);

  const send = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    stickToBottomRef.current = true;
    setExamplesOpen(false);
    void sendMessage({ text: trimmed });
    setInput("");
  };

  const newConversation = () => {
    void stop();
    setMessages([]);
    browserStorage.remove(MESSAGES_KEY);
    browserStorage.remove(RUN_KEY);
  };

  const handleResetDemo = async () => {
    if (busy || resetting) return;
    setResetting(true);
    setResetFeedback(null);
    try {
      const res = await fetch("/api/account/reset", { method: "POST" });
      if (!res.ok) throw new Error("Reset failed");
      newConversation();
      setResetFeedback("ok");
      window.setTimeout(() => setResetFeedback(null), 2200);
    } catch {
      setResetFeedback("error");
      window.setTimeout(() => setResetFeedback(null), 3500);
    } finally {
      setResetting(false);
    }
  };

  const composer = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        send(input);
      }}
      className="relative w-full"
    >
      {/* Overlapping soft sky/mint accent plate behind the hero composer (zero lilac) */}
      {isEmpty && (
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-x-2.5 -inset-y-2 -rotate-[1deg] rounded-[30px] bg-pastel-sky/80"
        />
      )}

      {/* Layer 3: Floating pastel-card Examples popover (always opens upward) */}
      {examplesOpen && (
        <div
          ref={examplesDialogRef}
          role="dialog"
          aria-label="Example prompts"
          className="animate-rise absolute right-0 bottom-full left-0 z-40 mb-3.5 overflow-hidden rounded-[26px] border border-line/80 bg-surface p-3 shadow-float"
        >
          <div className="mb-2.5 flex items-center justify-between px-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-muted">
              Try a scenario
            </span>
            <button
              type="button"
              onClick={() => setExamplesOpen(false)}
              className="rounded-full px-2.5 py-0.5 text-xs font-medium text-muted transition-colors hover:bg-subtle hover:text-ink"
            >
              Close
            </button>
          </div>
          <ul className="grid max-h-[min(19rem,44vh)] gap-2 overflow-y-auto pr-0.5 sm:grid-cols-2">
            {SCENARIOS.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => send(s.prompt)}
                  className={`flex h-full w-full flex-col justify-between rounded-[20px] p-3.5 text-left transition-all duration-150 hover:-translate-y-0.5 hover:brightness-[0.98] disabled:opacity-40 ${SCENARIO_CARD_TONE[s.category]}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-[13px] font-semibold leading-snug tracking-tight">{s.title}</span>
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface/80">
                      <ScenarioIcon category={s.category} />
                    </span>
                  </div>
                  <span className="mt-1.5 line-clamp-2 text-[11.5px] leading-relaxed opacity-80">{s.subtitle}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <label htmlFor="chat-input" className="sr-only">
        Message Nimbus Assist
      </label>

      <div className="relative rounded-[26px] border border-line/80 bg-surface/95 p-2.5 shadow-float backdrop-blur-md transition-colors focus-within:border-ink/25">
        <textarea
          id="chat-input"
          rows={isEmpty ? 2 : 1}
          value={input}
          maxLength={4000}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send(input);
            }
          }}
          placeholder="Ask about your balance or recent charges, request a refund, retry a failed withdrawal, or freeze your card…"
          className="max-h-36 min-h-10 w-full resize-none bg-transparent px-3.5 py-2 text-[14.5px] leading-relaxed text-ink outline-none focus:outline-none focus-visible:outline-none placeholder:text-muted"
        />

        <div className="mt-1 flex items-center justify-between gap-2 px-1">
          <button
            ref={examplesButtonRef}
            type="button"
            aria-expanded={examplesOpen}
            onClick={() => setExamplesOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
              examplesOpen ? "bg-subtle text-ink" : "text-muted hover:bg-subtle hover:text-ink"
            }`}
          >
            <SparklesIcon className="h-3.5 w-3.5" />
            <span>Examples</span>
            <ChevronDownIcon className={`h-3 w-3 transition-transform ${examplesOpen ? "rotate-180" : ""}`} />
          </button>

          <div className="flex items-center gap-2">
            <span className="hidden text-[11px] text-muted sm:inline">↵ to send</span>
            {busy ? (
              <button
                type="button"
                onClick={() => void stop()}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-subtle px-4 text-xs font-semibold text-ink transition-opacity hover:opacity-85"
              >
                <StopSquareIcon className="h-3 w-3" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim()}
                aria-label="Send message"
                className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-accent text-accent-ink transition-opacity hover:opacity-90 disabled:opacity-25"
              >
                <SendIcon className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </form>
  );

  return (
    /* Layer 0: Outer architectural backdrop */
    <div className="flex h-full min-h-0 flex-col bg-canvas p-2.5 sm:p-4 lg:p-5">
      {/* Layer 1: Expansive rounded workspace stage */}
      <div className="relative mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col rounded-[32px] border border-surface/80 bg-stage shadow-stage">
        {/* Layer 2 (Overlaid top): Floating pill navbar */}
        <div className="pointer-events-none absolute inset-x-0 top-3.5 z-20 px-4 sm:top-5 sm:px-6">
          <header className="pointer-events-auto mx-auto flex w-full max-w-4xl items-center justify-between gap-3 rounded-full border border-line/70 bg-surface/92 px-4 py-2 shadow-float backdrop-blur-md sm:px-5">
            <div className="flex min-w-0 items-center gap-2 pl-0.5">
              <NimbusMark className="h-5 w-5 shrink-0 text-ink" />
              <span className="text-[15px] font-semibold tracking-[-0.03em] text-ink">Nimbus</span>
              <span className="hidden rounded-full bg-subtle px-2.5 py-0.5 text-[11px] font-medium text-muted sm:inline">
                Support
              </span>
            </div>

            <div className="hidden items-center gap-2 rounded-full bg-subtle px-3.5 py-1 text-xs font-medium text-muted sm:inline-flex">
              <span
                aria-hidden
                className={`h-1.5 w-1.5 rounded-full ${busy ? "bg-signal animate-waiting" : "bg-ok"}`}
              />
              <span>{busy ? "Replying…" : "Online 24/7"}</span>
            </div>

            <div className="flex items-center gap-1">
              {!isEmpty && (
                <button
                  type="button"
                  onClick={newConversation}
                  aria-label="New chat"
                  title="New chat"
                  className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-ink transition-colors hover:bg-subtle"
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">New chat</span>
                </button>
              )}

              <button
                type="button"
                disabled={busy || resetting}
                onClick={() => void handleResetDemo()}
                aria-label="Reset demo"
                title="Reset demo account balance, transactions, and chat"
                className="inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-muted transition-colors hover:bg-subtle hover:text-ink disabled:opacity-40"
              >
                <RefreshIcon className={`h-3.5 w-3.5 ${resetting ? "animate-spin" : ""}`} />
                <span className="hidden sm:inline">
                  {resetting
                    ? "Resetting…"
                    : resetFeedback === "ok"
                      ? "Demo reset"
                      : resetFeedback === "error"
                        ? "Reset failed"
                        : "Reset demo"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => toggleStoredTheme(storedTheme)}
                aria-label="Toggle color theme"
                title="Toggle light / dark theme"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-subtle text-ink transition-opacity hover:opacity-80"
              >
                {storedTheme === "dark" ? <SunIcon className="h-3.5 w-3.5" /> : <MoonIcon className="h-3.5 w-3.5" />}
              </button>
            </div>
          </header>
        </div>

        {/* Main stage content (flows underneath the overlaid navbar & composer) */}
        <main className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[32px]">
          {isEmpty ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pt-20 pb-8 sm:px-12 sm:pt-24 sm:pb-10">
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center">
                <div className="flex flex-col items-center text-center">
                  <span className="rounded-full bg-surface px-3.5 py-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted shadow-card">
                    Customer Care
                  </span>

                  <h1 className="font-display mt-5 text-[38px] font-bold leading-[1.06] tracking-[-0.025em] text-ink sm:text-[54px]">
                    Hi Sofía.
                    <br />
                    How can we help?
                  </h1>

                  <p className="mt-4 max-w-lg text-[15px] leading-relaxed text-muted">
                    Ask about your balance or recent charges, request a refund, retry a failed withdrawal, or freeze
                    your card.
                  </p>
                </div>

                <div className="mt-10 w-full">{composer}</div>

                <div className="mt-7 flex flex-wrap items-center justify-center gap-2 text-xs text-muted">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1 shadow-card">
                    <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-ok" />
                    Real-time account checks
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1 shadow-card">
                    <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-ok" />
                    Instant card freeze
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-surface px-3 py-1 shadow-card">
                    <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-ok" />
                    Live specialist review when needed
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div
                ref={scrollRef}
                onScroll={onThreadScroll}
                className="min-h-0 flex-1 overflow-y-auto px-5 pt-24 pb-36 sm:px-10 sm:pt-28 sm:pb-40"
                aria-live="polite"
              >
                <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col">
                  <ol className="flex flex-col gap-6">
                    {messages.map((message) => (
                      <li key={message.id} className="animate-rise">
                        <Message message={message} preferSpanish={preferSpanish} />
                      </li>
                    ))}
                  </ol>

                  {status === "submitted" && (
                    <div className="mt-6 inline-flex w-fit items-center gap-2 rounded-full bg-surface px-3.5 py-1.5 text-xs text-muted shadow-card">
                      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-signal animate-waiting" />
                      <span>Nimbus Assist is checking your account…</span>
                    </div>
                  )}

                  {error && (
                    <div
                      role="alert"
                      className="mt-5 flex items-start justify-between gap-4 rounded-[22px] bg-pastel-blush px-4 py-3 text-xs text-pastel-blush-ink shadow-card"
                    >
                      <span>{error.message || "Nimbus Assist couldn't finish this reply."}</span>
                      <button
                        type="button"
                        onClick={() => void regenerate()}
                        className="shrink-0 rounded-full bg-surface/85 px-3 py-1 font-semibold text-ink hover:bg-surface"
                      >
                        Retry
                      </button>
                    </div>
                  )}

                </div>
              </div>

              {/* Layer 2 (Overlaid bottom): Floating composer hovering above the scrolling thread */}
              <div className="pointer-events-none absolute inset-x-0 bottom-3.5 z-20 px-4 sm:bottom-5 sm:px-8">
                <div className="pointer-events-auto mx-auto w-full max-w-3xl">{composer}</div>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function ScenarioIcon({ category }: { category: ScenarioCategory }) {
  switch (category) {
    case "refund":
      return <SparklesIcon className="h-3.5 w-3.5" />;
    case "withdrawal":
      return <BankIcon className="h-3.5 w-3.5" />;
    case "guidance":
      return <SlackHashIcon className="h-3.5 w-3.5" />;
    case "fraud":
      return <AlertTriangleIcon className="h-3.5 w-3.5" />;
    case "card":
      return <CardIcon className="h-3.5 w-3.5" />;
    case "security":
      return <ShieldCheckIcon className="h-3.5 w-3.5" />;
  }
}

const SPANISH_HINT_RE =
  /[¿¡ñ]|\b(hola|quiero|necesito|puedo|podés|podes|saldo|retiro|retirar|reembolso|reembolsar|transferir|tarjeta|cuenta|cobraron|cobro|perdí|perdi|por favor|gracias|reclamo|fraude|ayuda|cuánto|cuanto|devolver|devolveme)\b/i;

function looksSpanish(messages: NimbusUIMessage[]): boolean {
  const userText = messages
    .filter((m) => m.role === "user")
    .flatMap((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")))
    .join(" ");
  return SPANISH_HINT_RE.test(userText);
}

function Message({ message, preferSpanish }: { message: NimbusUIMessage; preferSpanish: boolean }) {
  if (message.role === "user") {
    const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    return (
      <div className="ml-auto w-fit max-w-[80%] whitespace-pre-wrap rounded-[22px] rounded-br-md bg-accent px-4 py-2.5 text-sm leading-relaxed text-accent-ink shadow-card">
        {text}
      </div>
    );
  }

  const approvals = new Map(
    message.parts.flatMap((p) => (p.type === "data-approval" && p.id ? [[p.id, p.data] as const] : [])),
  );
  const hasVisibleText = message.parts.some((p) => p.type === "text" && p.text.trim().length > 0);
  const pendingApproval = [...approvals.values()].find((a) => a.status === "pending");

  const pendingIntro =
    pendingApproval?.kind === "refund"
      ? preferSpanish
        ? "Necesito una rápida aprobación de nuestro equipo antes de acreditar este reembolso. Podés seguir el estado en vivo acá abajo — te aviso apenas lo revisen."
        : "I need a quick sign-off from our team before crediting this refund. You can follow the live status below — I'll update you right here once they review it."
      : pendingApproval?.kind === "withdrawal"
        ? preferSpanish
          ? "Por tu seguridad, nuestro equipo necesita hacer una revisión rápida antes de liberar este retiro. Vas a ver la actualización en vivo acá abajo."
          : "For your security, our team needs to do a quick review before releasing this withdrawal. You'll see the live status update right below."
        : pendingApproval?.kind === "guidance"
          ? preferSpanish
            ? "Estoy consultando tu caso con un especialista de soporte para darte la mejor opción. Te aviso acá mismo apenas responda."
            : "I'm checking this with a support specialist so I can give you the right options. You'll see the update right here as soon as they reply."
          : null;

  return (
    <div className="max-w-[92%] text-[14.5px] leading-relaxed text-ink">
      <div className="mb-1.5 flex items-center gap-2">
        <span
          aria-hidden
          className="flex h-6 w-6 items-center justify-center rounded-full bg-surface text-ink shadow-card"
        >
          <NimbusMark className="h-3.5 w-3.5" />
        </span>
        <span className="text-xs font-semibold tracking-tight text-ink">Nimbus Assist</span>
      </div>
      <div className="flex flex-col items-start pl-8">
        {!hasVisibleText && pendingIntro && (
          <div className="prose-chat my-1 w-fit max-w-full rounded-[22px] rounded-tl-md bg-surface px-4 py-3 shadow-card">
            <p>{pendingIntro}</p>
          </div>
        )}
        {message.parts.map((part, i) => {
          if (part.type === "text") {
            return (
              <div
                key={i}
                className="prose-chat my-1 w-fit max-w-full rounded-[22px] rounded-tl-md bg-surface px-4 py-3 shadow-card"
              >
                <ReactMarkdown>{part.text}</ReactMarkdown>
              </div>
            );
          }
          if (
            (part.type === "tool-issueRefund" ||
              part.type === "tool-processWithdrawal" ||
              part.type === "tool-requestHumanGuidance") &&
            approvals.has(part.toolCallId)
          ) {
            return <ApprovalTicket key={i} update={approvals.get(part.toolCallId)!} />;
          }
          if (part.type.startsWith("tool-")) return <ToolActivity key={i} part={part} />;
          return null;
        })}
      </div>
    </div>
  );
}
