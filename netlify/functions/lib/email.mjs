/**
 * lib/email.mjs — Email sending via Resend
 */
import { getResendApiKey, getAuthFromEmail } from "./env.mjs";
import { log } from "./log.mjs";

// How long a send may take before Resend's answer (its status line and
// headers) arrives. Resend answers in well under a second. A send with no
// limit hangs until Netlify stops the function. The sign-in link request has
// already spent about 2 s in the limiter (lib/rate-limit.mjs, settleMs), so
// 5 s gives the visitor an answer within about 7 s.
export const RESEND_TIMEOUT_MS = 5000;

/**
 * Send one email. Answers:
 * - { ok: true } once Resend's answer is 2xx: it has accepted the message, so
 *   it counts as sent whatever happens to the rest of the answer, which is
 *   not read;
 * - { ok: false, status, error } for any other answer (its message read within
 *   the same time limit, or left out);
 * - { ok: false, status: 0, error } when there is no key: nothing was sent;
 * - { ok: false, status: 0, timedOut: true, error } when no answer came in
 *   time. Resend may still send that message, so a caller must not treat it
 *   as "not sent".
 * A network error throws, as fetch does.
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
  } catch (err) {
    if (err?.name !== "TimeoutError") throw err;
    const error = `Resend did not answer within ${RESEND_TIMEOUT_MS / 1000} s`;
    log("error", "email", "send timed out", {
      to,
      timeoutMs: RESEND_TIMEOUT_MS,
    });
    return { ok: false, status: 0, timedOut: true, error };
  }

  if (res.ok) {
    // Accepted. The body (the message id) is not needed; let it go.
    res.body?.cancel().catch(() => {});
    log("info", "email", "sent", { to, subject });
    return { ok: true };
  }

  // Refused: the message, if it comes within the time limit, says why.
  const data = await res.json().catch(() => ({}));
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
