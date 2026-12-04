/**
 * lib/rate-limit.mjs — Limits on sign-in link requests, kept in Netlify Blobs
 *
 * POST /api/auth/magic-link/request is open to anyone and sends an email, so
 * every request is counted, before anything is written or sent, in these
 * buckets:
 *   - email: the address, counted without a "+tag" and, for Gmail, without dots
 *     (the email still goes to the address as typed);
 *   - ip: the client's IPv4 address, or its IPv6 /64;
 *   - ip48: for IPv6, also its /48, since one customer often holds a whole /48;
 *   - site: every request, a ceiling for the whole site.
 * A client with no IP (never on Netlify today) skips the two IP buckets.
 *
 * How counting works. Netlify Blobs 8 has no atomic increment and no
 * conditional write, so each request writes its own key in each bucket,
 * `<bucket>/<15-digit ms timestamp>-<random id>` (the same suffix in every
 * bucket), and keys sort by time. A request is accepted when, in every bucket
 * and window, fewer than `max` keys sort before its own: the earliest keys win,
 * so parallel requests fill the free slots and no more. A request takes its
 * timestamp just before its writes (after a first listing that refuses at once
 * when a bucket is already full). Before counting, it waits until settleMs
 * after that timestamp, and a request whose own writes took longer than
 * settleMs - skewMs gives up (503); so every key that sorts before a request
 * and is ever accepted is already written when that request counts. (A later request cannot get an earlier key: it starts after the
 * earlier one's timestamp plus settleMs, less any clock skew.)
 * A refused request deletes its keys again. Keys older than a day are deleted
 * when their bucket is next used (an unused bucket's keys stay until a later
 * sweep; none exists yet).
 *
 * Assumption: `list` on a store opened with consistency "strong" (lib/db.mjs)
 * sees every write that completed before it. @netlify/blobs 8.2 sends it to the
 * uncached endpoint; that the service itself is read-after-write consistent
 * for listings is Netlify's behaviour, not something a test here can show. If
 * it were not, the limits could be exceeded by the requests in flight at once,
 * not without bound.
 *
 * Keys hold an HMAC-SHA256 keyed with JWT_SECRET, never an address or an IP.
 * Rotating JWT_SECRET starts every count again from zero.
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
const DAY = 24 * HOUR;

/**
 * Per client. A person signing in needs one link, sometimes two (a typo, a
 * slow inbox): 3 per 15 minutes and 10 per day per address. Per client IP 10
 * per 15 minutes and 50 per day, so one machine cannot spray many addresses
 * while a shared network (an office, a campus) still has room for several
 * people. An IPv6 /48 is often one customer's whole allocation (65,536 /64s),
 * so it has its own, wider limits: 30 per 15 minutes and 150 per day.
 *
 * Site-wide ceiling: at most 100 sign-in emails an hour and 300 a day, well
 * above PasteMD's normal use and well under the Resend account's quota. It
 * bounds a sender with many addresses or networks, which nothing above does.
 * The trade-off: a flood can pause email sign-in for everyone until the window
 * passes (up to an hour, or a day if the daily ceiling is reached); Google
 * sign-in keeps working. To change a number, edit `max` here and the README's
 * "Storage layout"; existing keys count against the new number at once.
 */
export const MAGIC_LINK_LIMITS = {
  email: [
    { name: "email-15m", windowMs: 15 * MINUTE, max: 3 },
    { name: "email-24h", windowMs: DAY, max: 10 },
  ],
  ip: [
    { name: "ip-15m", windowMs: 15 * MINUTE, max: 10 },
    { name: "ip-24h", windowMs: DAY, max: 50 },
  ],
  ip48: [
    { name: "ip48-15m", windowMs: 15 * MINUTE, max: 30 },
    { name: "ip48-24h", windowMs: DAY, max: 150 },
  ],
  site: [
    { name: "site-1h", windowMs: HOUR, max: 100 },
    { name: "site-24h", windowMs: DAY, max: 300 },
  ],
};

/**
 * settleMs: how long after its timestamp a request waits before it counts.
 * skewMs: allowance for clocks differing between function instances. Every
 * sign-in link request takes about settleMs longer; the Blobs calls before the
 * wait (two rounds, the buckets in parallel) normally take well under a second.
 */
const timing = { settleMs: 1500, skewMs: 250 };

/** Tests shorten the wait; production never calls this. */
export function setRateLimitTimingForTests({ settleMs, skewMs }) {
  timing.settleMs = settleMs;
  timing.skewMs = skewMs;
}

// At most this many expired keys are deleted per bucket per request.
const MAX_EXPIRED_DELETES = 25;

/** Keyed hash of a value, so stored keys never carry an address or an IP. */
export function hashForKey(kind, value) {
  const secret = getJwtSecret();
  if (!secret) throw new Error("JWT_SECRET is not set");
  return createHmac("sha256", secret).update(`${kind}:${value}`).digest("hex");
}

/**
 * The address an email is counted under: "+tag" removed, and for Gmail the
 * dots too (gmail.com and googlemail.com are one). Only for counting.
 */
export function counterAddress(email) {
  const lower = String(email).trim().toLowerCase();
  const at = lower.lastIndexOf("@");
  if (at < 1) return lower;
  let local = lower.slice(0, at);
  let domain = lower.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    local = local.replace(/\./g, "") || local;
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** The client's IP as Netlify reports it, or "" when there is none. */
export function clientIp(req, context) {
  const raw = req.headers.get("x-nf-client-connection-ip") || context?.ip || "";
  return String(raw).trim();
}

function v4Octets(text) {
  const m = text.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((n) => n <= 255) ? octets : null;
}

/** An IPv6 address as 8 numbers, or null when it does not parse. */
function v6Groups(addr) {
  let text = addr;
  const lastColon = text.lastIndexOf(":");
  const last = text.slice(lastColon + 1);
  if (last.includes(".")) {
    const o = v4Octets(last);
    if (!o) return null;
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parts = (s) => (s ? s.split(":") : []);
  const head = parts(halves[0]);
  const tail = halves.length === 2 ? parts(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * The IP buckets a client is counted in: an IPv4 address (also when written
 * as IPv4-mapped IPv6, dotted or hex) in `ip`; an IPv6 address by its /64 in
 * `ip` and its /48 in `ip48`; anything that does not parse, as written, in
 * `ip`; no IP, none.
 */
export function ipBuckets(ip) {
  const addr = String(ip ?? "")
    .trim()
    .toLowerCase()
    .split("%")[0];
  if (!addr) return [];
  const v4 = v4Octets(addr);
  if (v4) return [{ kind: "ip", value: v4.join(".") }];
  const g = addr.includes(":") ? v6Groups(addr) : null;
  if (!g) return [{ kind: "ip", value: addr }];
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const octets = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
    return [{ kind: "ip", value: octets.join(".") }];
  }
  const hex = g.map((x) => x.toString(16));
  return [
    { kind: "ip", value: `${hex.slice(0, 4).join(":")}::/64` },
    { kind: "ip48", value: `${hex.slice(0, 3).join(":")}::/48` },
  ];
}

function keyTime(key) {
  const last = key.slice(key.lastIndexOf("/") + 1);
  const ts = Number(last.slice(0, last.indexOf("-")));
  return Number.isFinite(ts) ? ts : 0;
}

const sleep = (ms) =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : null;

async function listAll(store, buckets) {
  return Promise.all(
    buckets.map(async (b) => {
      const { blobs } = await store.list({ prefix: `${b.bucket}/` });
      return (blobs || []).map((blob) => blob.key);
    }),
  );
}

/**
 * Seconds until fewer than `max` of `times` are inside each window, or 0 when
 * that is already so.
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
 * null when every bucket has room for this request, else the refusal. Counts
 * the keys that sort before the request's own, or with `everyKey` (before it
 * has one) every key in the window.
 */
function judge(lists, buckets, now, everyKey = false) {
  let personal = 0;
  let site = 0;
  const tripped = [];
  buckets.forEach((b, i) => {
    const before = (
      everyKey ? lists[i] : lists[i].filter((key) => key < b.own)
    ).map(keyTime);
    const wait = secondsUntilAllowed(before, b.limits, now);
    if (!wait) return;
    tripped.push(b.kind);
    if (b.kind === "site") site = wait;
    else personal = Math.max(personal, wait);
  });
  if (personal) {
    return {
      ok: false,
      status: 429,
      retryAfter: personal,
      error: `Too many sign-in link requests. A link already sent still works for 15 minutes after it was sent. Please try again ${waitText(personal)}, or sign in with Google.`,
      reason: tripped.join(","),
    };
  }
  if (site) {
    return {
      ok: false,
      status: 503,
      retryAfter: site,
      error: `Sign-in by email is paused for now, because of unusually many requests. A link already sent still works for 15 minutes after it was sent. Please try again ${waitText(site)}, or sign in with Google.`,
      reason: "site",
    };
  }
  return null;
}

/**
 * Check and count one sign-in link request. Returns
 *   { ok: true, release }                          — go ahead and send; call
 *        release() if the link cannot be sent for a reason on our side, so
 *        the request is not counted
 *   { ok: false, status: 429, retryAfter, error }  — over a per-client limit
 *   { ok: false, status: 503, retryAfter, error }  — over the site ceiling,
 *        or the store failed
 *
 * The site ceiling answers 503, not 429: the person asking has usually done
 * nothing wrong, waiting on their side does not help, and the text says that
 * email sign-in is paused and Google sign-in works.
 *
 * Fail closed: if the store cannot be read or written (or JWT_SECRET is
 * missing), no link is sent. The email quota and the sending domain's
 * reputation are shared by every user and emails cannot be recalled, so an
 * open door during a store outage could not be closed afterwards. Failing
 * closed costs little: the link itself needs the same Blobs service
 * (login_tokens) to be written and verified, so it would likely fail anyway,
 * and Google sign-in does not use this store. Input cannot make the store fail
 * (keys are fixed-length hashes), and someone who floods the endpoint until
 * Blobs throttles it gets 503s, not emails.
 *
 * The answers never depend on whether the address has an account: the users
 * store is not read, and the 429 text is the same for every per-client limit.
 */
export async function limitMagicLinkRequest({ email, ip }) {
  let now = Date.now();
  let store;
  let buckets;
  let lists;
  const written = [];
  const release = async () => {
    const keys = written.splice(0);
    await Promise.allSettled(keys.map((key) => store.delete(key)));
  };

  try {
    buckets = [
      { kind: "email", value: counterAddress(email) },
      ...ipBuckets(ip),
      { kind: "site" },
    ].map((b) => {
      const bucket =
        b.kind === "site"
          ? "site/all"
          : `${b.kind}/${hashForKey(b.kind, b.value)}`;
      return { kind: b.kind, limits: MAGIC_LINK_LIMITS[b.kind], bucket };
    });
    store = getDb(RATE_LIMIT_STORE);

    // 1. Already over a limit? Then write nothing.
    const early = judge(await listAll(store, buckets), buckets, now, true);
    if (early) return early;

    // 2. Count this request in every bucket. Its timestamp is taken here, so
    // the deadline below covers the writes only, not the first listing.
    now = Date.now();
    const suffix = `${String(now).padStart(15, "0")}-${generateId()}`;
    for (const b of buckets) b.own = `${b.bucket}/${suffix}`;
    const at = new Date(now).toISOString();
    const results = await Promise.allSettled(
      buckets.map((b) => store.setJSON(b.own, { at })),
    );
    buckets.forEach((b, i) => {
      if (results[i].status === "fulfilled") written.push(b.own);
    });
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    if (Date.now() - now > timing.settleMs - timing.skewMs) {
      throw new Error("writes took longer than the settle time");
    }

    // 3. Wait until every earlier key is written, then count what sorts first.
    await sleep(now + timing.settleMs - Date.now());
    lists = await listAll(store, buckets);
    const late = judge(lists, buckets, now);
    if (late) {
      await release();
      return late;
    }
  } catch (err) {
    if (store) await release();
    return {
      ok: false,
      status: 503,
      retryAfter: 60,
      error:
        "Sign-in links cannot be sent right now. Please try again in a few minutes, or sign in with Google.",
      reason: `store: ${err?.message || err}`,
    };
  }

  // 4. Housekeeping, best effort: delete this bucket's keys older than a day.
  const expired = buckets.flatMap((b, i) =>
    lists[i]
      .filter((key) => keyTime(key) <= now - DAY)
      .slice(0, MAX_EXPIRED_DELETES),
  );
  await Promise.allSettled(expired.map((key) => store.delete(key)));

  return { ok: true, release };
}

/** "in a minute", "in 12 minutes", "in 3 hours". */
export function waitText(seconds) {
  if (seconds <= 60) return "in a minute";
  if (seconds < 90 * 60) return `in ${Math.ceil(seconds / 60)} minutes`;
  return `in ${Math.ceil(seconds / 3600)} hours`;
}
