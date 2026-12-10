/**
 * lib/utils-core.mjs — Pure utility functions
 */
import { randomBytes, scryptSync, timingSafeEqual } from "crypto";

/**
 * Generate a URL-safe random ID (12 characters).
 */
export function generateId() {
  return randomBytes(9).toString("base64url");
}

// The longest address SMTP allows (RFC 5321: a 254-character path, a
// 64-character local part), as the platform's sign-in service checks it.
export const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
// A plain address only, the platform's pattern (claude-built-apps
// platform/src/signin/validate.ts, the HTML standard's, with a dot required in
// the domain): an ASCII local part without <>()",;: or spaces, and a domain of
// dot-separated labels with no trailing dot. It is run on lowercased input.
// Each odd form the old pattern let through (victim@gmail.com., <victim@...>,
// x<victim@...>, "victim"@..., victim(a)@..., full-width letters) would have
// been counted under its own key by the sign-in link limiter.
const PLAIN_EMAIL =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Validate and normalise an email address: trimmed and lowercased, or null
 * when it is not a plain address. The length is checked before the pattern,
 * so the pattern never runs on long input.
 */
export function validateEmail(email) {
  if (!email || typeof email !== "string") return null;
  const trimmed = email.trim().toLowerCase();
  if (trimmed.length > MAX_EMAIL_LENGTH) return null;
  if (!PLAIN_EMAIL.test(trimmed)) return null;
  if (trimmed.indexOf("@") > MAX_LOCAL_LENGTH) return null;
  return trimmed;
}

/**
 * An address Google has verified (the Google sign-in paths), trimmed and
 * lowercased, or null. No sign-in link is sent to it and the limiter does not
 * count it, so the odd spellings validateEmail refuses cannot split a count
 * here, and refusing a verified address would only lock its owner out (a
 * Unicode domain, for one). So it keeps the check it always had, with the
 * same length bound first, which keeps that pattern's run short.
 */
export function normalizeVerifiedEmail(email) {
  if (!email || typeof email !== "string") return null;
  const trimmed = email.trim().toLowerCase();
  if (trimmed.length > MAX_EMAIL_LENGTH) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Hash a plaintext password. Returns { hash, salt } as hex strings.
 */
export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return { hash, salt };
}

/**
 * Verify a plaintext password against a stored hash and salt.
 */
export function verifyPassword(password, hash, salt) {
  try {
    const derived = scryptSync(password, salt, 64);
    return timingSafeEqual(derived, Buffer.from(hash, "hex"));
  } catch {
    return false;
  }
}

/**
 * Parse JSON from a Request body. Returns null on parse error.
 */
export async function safeJson(req) {
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    return JSON.parse(text);
  } catch {
    return null;
  }
}
