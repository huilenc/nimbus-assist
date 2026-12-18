/**
 * Server-side validation for incoming chat requests.
 *
 * Kept pure so it can be unit-tested directly without spinning up Next.js.
 */

import type { UIMessage } from "ai";

export const MAX_CHAT_MESSAGES = 50;
export const MAX_CHAT_TEXT_CHARS = 4_000;

export type ChatValidationResult =
  | { ok: true }
  | { ok: false; status: 400 | 413; error: string };

/**
 * Enforces structural and security bounds on validated UI messages:
 * - Rejects `role: "system"` injected by a client.
 * - Requires at least one message, ending in a `user` turn.
 * - Bounds total conversation length and per-part text size.
 */
export function validateChatConstraints(messages: UIMessage[]): ChatValidationResult {
  if (messages.length === 0) {
    return { ok: false, status: 400, error: "Conversation cannot be empty" };
  }
  if (messages.some((m) => m.role === "system")) {
    return { ok: false, status: 400, error: "System messages are not permitted from the client" };
  }
  if (messages[messages.length - 1]?.role !== "user") {
    return { ok: false, status: 400, error: "Last message must be from the user" };
  }
  if (messages.length > MAX_CHAT_MESSAGES) {
    return { ok: false, status: 413, error: "Conversation too long" };
  }
  const tooLong = messages.some((m) =>
    m.parts.some((p) => p.type === "text" && p.text.length > MAX_CHAT_TEXT_CHARS),
  );
  if (tooLong) {
    return { ok: false, status: 413, error: "Message text exceeds maximum length" };
  }

  return { ok: true };
}
