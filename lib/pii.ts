/**
 * Deterministic PII and payment-secret redaction.
 *
 * Prompts ask the model not to repeat card numbers or CVVs, but prompts are
 * probabilistic. Before text is logged, stored in the audit trail, or posted
 * to Slack, this helper strips payment card numbers (Luhn-verified 13-19 digit
 * PANs) and explicit CVV / PIN / OTP mentions deterministically.
 */

const CARD_CANDIDATE_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const SECRET_FIELD_RE = /\b(cvv|cvc|pin|otp|one[- ]time code|password|passcode)\s*(?:is|=|:|#)?\s*(\d{3,8}|\S{4,24})\b/gi;

/** Standard Luhn check to avoid redacting benign long numbers (e.g. timestamps or order IDs). */
export function passesLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/** Replaces Luhn-valid card PANs and explicit CVV/PIN/OTP/password values with safe placeholders. */
export function redactSensitiveText(text: string): string {
  const withoutCards = text.replace(CARD_CANDIDATE_RE, (match) => {
    const digits = match.replace(/\D/g, "");
    if (!passesLuhn(digits)) return match;
    return `[REDACTED-CARD ••••${digits.slice(-4)}]`;
  });

  return withoutCards.replace(SECRET_FIELD_RE, (_, label: string) => `${label}: [REDACTED]`);
}

/** True when `text` contains a Luhn-valid card PAN or an explicit CVV/PIN/OTP/password secret. */
export function containsSensitivePaymentData(text: string): boolean {
  return redactSensitiveText(text) !== text;
}
