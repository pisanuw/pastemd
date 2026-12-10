/**
 * lib/log.mjs — Structured logging
 *
 * Netlify keeps function log lines, so no line carries a whole email address:
 * a field named email, to or admin is masked (maskEmail) whatever the caller
 * passes. A sign-in link request puts any address a visitor types there.
 */

const ADDRESS_FIELDS = new Set(["email", "to", "admin"]);

/**
 * "ann@example.com" → "a***@example.com"; anything without a local part →
 * "***". A list (Resend's `to` for the admins' notice) is masked address by
 * address, so the line names no mix of two of them.
 */
export function maskEmail(value) {
  if (Array.isArray(value)) return value.map(maskEmail);
  const s = String(value ?? "");
  const at = s.lastIndexOf("@");
  if (at < 1) return "***";
  return `${s[0]}***${s.slice(at)}`;
}

export function log(level, fn, message, data = {}) {
  const fields = {};
  for (const [key, value] of Object.entries(data)) {
    fields[key] =
      ADDRESS_FIELDS.has(key) && value != null ? maskEmail(value) : value;
  }
  const entry = { level, fn, message, ...fields, ts: new Date().toISOString() };
  if (level === "error") {
    console.error(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}
