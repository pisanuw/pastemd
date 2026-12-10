/**
 * lib/email.mjs — Email sending via Resend
 */
import { getResendApiKey, getAuthFromEmail } from "./env.mjs";
import { log } from "./log.mjs";

// How long a send may take, headers and body. Resend answers in well under a
// second. A send with no limit hangs until Netlify stops the function, and then
// no catch or limit.release() runs. The sign-in link request has already spent
// about 2 s in the limiter (lib/rate-limit.mjs, settleMs), so 5 s ends a hung
// send under the shortest function time limit we know of (10 s), early enough
// for the caller to give the request back.
export const RESEND_TIMEOUT_MS = 5000;

/**
 * Send one email. Answers { ok: true } or { ok: false, status, error }, with
 * status 0 when nothing came back from Resend (no key, or the time limit, which
 * also sets timedOut). A network error throws, as fetch does.
 */
export async function sendEmail({ to, subject, html, text }) {
  const apiKey = getResendApiKey();
  if (!apiKey) {
    log("warn", "email", "RESEND_API_KEY not set — skipping email", {
      to,
      subject,
    });
    return { ok: false, status: 0, error: "RESEND_API_KEY not configured" };
  }

  let res;
  let data;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: getAuthFromEmail(),
        to,
        subject,
        html,
        text,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
    data = await res.json().catch((err) => {
      if (err?.name === "TimeoutError") throw err;
      return {};
    });
  } catch (err) {
    if (err?.name !== "TimeoutError") throw err;
    const error = `Resend did not answer within ${RESEND_TIMEOUT_MS / 1000} s`;
    log("error", "email", "send timed out", {
      to,
      timeoutMs: RESEND_TIMEOUT_MS,
    });
    return { ok: false, status: 0, timedOut: true, error };
  }

  if (!res.ok) {
    log("error", "email", "send failed", {
      to,
      status: res.status,
      message: data.message,
    });
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status}: ${data.message || "Unknown error"}`,
    };
  }

  log("info", "email", "sent", { to, subject });
  return { ok: true };
}
