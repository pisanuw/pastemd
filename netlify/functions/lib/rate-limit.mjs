/**
 * lib/rate-limit.mjs — Limits on sign-in link requests, kept in Netlify Blobs
 *
 * POST /api/auth/magic-link/request is open to anyone and sends an email, so
 * it is limited per email address and per client IP before anything is written
 * or sent.
 *
 * Storage: the `rate_limits` store holds one small blob per accepted request,
 * keyed `<bucket>/<ms timestamp>-<random id>`, where the bucket is
 * `email/<hash>` or `ip/<hash>` (an HMAC-SHA256 keyed with JWT_SECRET, never
 * the address itself). Netlify Blobs 8 has no atomic increment and no
 * conditional write, so a read-count-write counter would let a burst of
 * parallel requests all read the same count and all pass. Instead each request
 * writes its own key and then counts the keys it can see: with strongly
 * consistent reads, the last of any set of accepted requests sees all of them,
 * so no more than `max` are accepted per window even under a burst. A request
 * that finds itself over the limit deletes its keys again. Keys older than the
 * longest window are deleted when their bucket is next used.
 *
 * Blobs failures fail closed (the caller answers 503): see limitMagicLinkRequest.
 */
import { createHmac } from "crypto";
import { getDb } from "./db.mjs";
import { getJwtSecret } from "./env.mjs";
import { generateId } from "./utils-core.mjs";

export const RATE_LIMIT_STORE = "rate_limits";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/**
 * A person signing in needs one link, sometimes two (a typo, a slow inbox).
 * Per address: 3 per 15 minutes and 10 per day, so nobody can make PasteMD
 * mail one inbox more than 10 times a day. Per client IP: 10 per 15 minutes
 * and 50 per day, so one machine cannot spray many addresses, while a shared
 * network (an office, a campus) still has room for several people. IPv6
 * clients are counted by their /64, which one machine usually holds whole.
 */
export const MAGIC_LINK_LIMITS = {
  email: [
    { name: "email-15m", windowMs: 15 * MINUTE, max: 3 },
    { name: "email-24h", windowMs: 24 * HOUR, max: 10 },
  ],
  ip: [
    { name: "ip-15m", windowMs: 15 * MINUTE, max: 10 },
    { name: "ip-24h", windowMs: 24 * HOUR, max: 50 },
  ],
};

// At most this many expired keys are deleted per bucket per request.
const MAX_EXPIRED_DELETES = 25;

/** Keyed hash of a value, so stored keys never carry an address or an IP. */
export function hashForKey(kind, value) {
  return createHmac("sha256", getJwtSecret() || "pastemd")
    .update(`${kind}:${value}`)
    .digest("hex");
}

/** The client's IP as Netlify reports it; "unknown" outside Netlify. */
export function clientIp(req, context) {
  const raw = req.headers.get("x-nf-client-connection-ip") || context?.ip || "";
  return raw.trim() || "unknown";
}

/**
 * The value an IP is counted under: an IPv4 address as is (also when written
 * as IPv4-mapped IPv6), an IPv6 address by its first 64 bits. Anything that
 * does not parse is counted as written.
 */
export function ipBucketValue(ip) {
  const addr = String(ip).trim().toLowerCase().split("%")[0];
  if (!addr.includes(":")) return addr;

  const mapped = addr.match(
    /^(?:0{0,4}:){0,5}:?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/,
  );
  if (mapped) return mapped[1];

  let text = addr;
  const v4Tail = text.match(
    /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
  );
  if (v4Tail) {
    const [a, b, c, d] = v4Tail.slice(2).map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    text = `${v4Tail[1]}${hi}:${lo}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return addr;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return addr;
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return addr;

  const prefix = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
  return `${prefix.join(":")}::/64`;
}

function keyTime(key) {
  const last = key.slice(key.lastIndexOf("/") + 1);
  const ts = Number(last.slice(0, last.indexOf("-")));
  return Number.isFinite(ts) ? ts : 0;
}

async function listKeys(store, bucket) {
  const { blobs } = await store.list({ prefix: `${bucket}/` });
  return (blobs || [])
    .map((b) => b.key)
    .filter((k) => k.startsWith(`${bucket}/`));
}

/**
 * Seconds until the bucket is under every one of its limits again, or 0 when
 * it already is. `times` are the other requests' timestamps.
 */
function secondsUntilAllowed(times, limits, now) {
  let wait = 0;
  for (const { windowMs, max } of limits) {
    const inWindow = times
      .filter((t) => t > now - windowMs)
      .sort((a, b) => a - b);
    if (inWindow.length < max) continue;
    // Once the oldest (count - max + 1) of them leave the window, there is room.
    const freeAt = inWindow[inWindow.length - max] + windowMs;
    wait = Math.max(wait, Math.ceil((freeAt - now) / 1000));
  }
  return wait > 0 ? Math.max(1, wait) : 0;
}

/**
 * Check and count one sign-in link request. Returns
 *   { ok: true }                                   — go ahead and send
 *   { ok: false, status: 429, retryAfter, error }  — over a limit
 *   { ok: false, status: 503, retryAfter, error }  — the store failed
 *
 * Fail closed: if the store cannot be read or written, no link is sent. The
 * email quota and the sending domain's reputation are shared by every user and
 * emails cannot be recalled, so an open door during a store outage could not be
 * closed afterwards. Failing closed costs little: the link itself needs the
 * same Blobs service (login_tokens) to be written and verified, so it would
 * likely fail anyway, and Google sign-in does not use this store. Input cannot
 * make the store fail (keys are fixed-length hashes), and someone who floods
 * the endpoint until Blobs throttles it gets 503s, not emails.
 *
 * The answers never depend on whether the address has an account: the users
 * store is not read, and the 429 message is the same for every limit.
 */
export async function limitMagicLinkRequest({ email, ip, now = Date.now() }) {
  const buckets = [
    { kind: "email", value: email, limits: MAGIC_LINK_LIMITS.email },
    { kind: "ip", value: ipBucketValue(ip), limits: MAGIC_LINK_LIMITS.ip },
  ];
  const longest = (limits) => Math.max(...limits.map((l) => l.windowMs));
  const ownKey = (bucket) =>
    `${bucket}/${String(now).padStart(15, "0")}-${generateId()}`;
  for (const b of buckets) {
    b.bucket = `${b.kind}/${hashForKey(b.kind, b.value)}`;
    b.own = ownKey(b.bucket);
  }

  let store;
  const written = [];
  const removeOwn = () =>
    Promise.allSettled(written.map((key) => store.delete(key)));

  try {
    store = getDb(RATE_LIMIT_STORE);

    // 1. Over a limit already? Then write nothing.
    for (const b of buckets) {
      b.keys = await listKeys(store, b.bucket);
      const wait = secondsUntilAllowed(b.keys.map(keyTime), b.limits, now);
      if (wait > 0) return limited(wait, b);
    }

    // 2. Count this request, then 3. count again with every request now visible.
    for (const b of buckets) {
      await store.setJSON(b.own, { at: new Date(now).toISOString() });
      written.push(b.own);
    }
    for (const b of buckets) {
      b.keys = await listKeys(store, b.bucket);
      const others = b.keys.filter((k) => k !== b.own).map(keyTime);
      const wait = secondsUntilAllowed(others, b.limits, now);
      if (wait > 0) {
        await removeOwn();
        return limited(wait, b);
      }
    }
  } catch (err) {
    if (store) await removeOwn();
    return {
      ok: false,
      status: 503,
      retryAfter: 60,
      error:
        "Sign-in links cannot be sent right now. Please try again in a few minutes, or sign in with Google.",
      reason: `store: ${err?.message || err}`,
    };
  }

  // 4. Housekeeping, best effort: delete keys older than the longest window.
  const expired = buckets.flatMap((b) =>
    b.keys
      .filter((k) => keyTime(k) <= now - longest(b.limits))
      .slice(0, MAX_EXPIRED_DELETES),
  );
  await Promise.allSettled(expired.map((key) => store.delete(key)));

  return { ok: true };
}

function limited(retryAfter, bucket) {
  return {
    ok: false,
    status: 429,
    retryAfter,
    error: `Too many sign-in link requests. Please try again ${waitText(retryAfter)}, or sign in with Google.`,
    reason: bucket.kind,
  };
}

/** "in a minute", "in 12 minutes", "in 3 hours". */
export function waitText(seconds) {
  if (seconds <= 60) return "in a minute";
  if (seconds < 90 * 60) return `in ${Math.ceil(seconds / 60)} minutes`;
  return `in ${Math.ceil(seconds / 3600)} hours`;
}
