/**
 * test/rate-limit.test.mjs — limits on POST /api/auth/magic-link/request
 *
 * Blobs is the in-memory fake from helpers.mjs (some tests add random delays);
 * email goes to a fake fetch for api.resend.com. Nothing touches the network.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createMemoryDb, makeRequest, makeContext } from "./helpers.mjs";
import { setDbFactory } from "../netlify/functions/lib/db.mjs";

process.env.JWT_SECRET = "test-jwt-secret-for-tests-only";
process.env.APP_URL = "http://localhost:8888";
process.env.RESEND_API_KEY = "re_test_key_not_real";

const rl = await import("../netlify/functions/lib/rate-limit.mjs");
const authHandler = (await import("../netlify/functions/auth.mjs")).default;

// The in-memory store answers at once, so a short settle time is enough, with
// the write deadline equal to it (no clock skew in one process). Tests that run
// requests in parallel freeze the clock (atTime) or set their own timing.
// 50 ms, not 15: with the browser tests running beside this file, a write
// sometimes took longer than 15 ms, the request gave up (503) and was not
// counted, so a later one that should get 429 got 200 (RPML.F-3; 2 runs in 5
// on 10 December 2026). The file takes about 17 s instead of 11.
const FAST = { settleMs: 50, skewMs: 0 };
const PRODUCTION = { settleMs: 1500, skewMs: 250 };
rl.setRateLimitTimingForTests(FAST);

const URL_REQUEST = "http://localhost:8888/api/auth/magic-link/request";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 3, 9, 0, 0);

let db;
let sent;
let resendAnswer;
let realFetch;

function request(email, ip = "203.0.113.7", extra = {}) {
  const headers = ip ? { "x-nf-client-connection-ip": ip } : {};
  return authHandler(
    makeRequest("POST", URL_REQUEST, { body: { email, ...extra }, headers }),
    makeContext({ 0: "magic-link/request" }),
  );
}

const rateKeys = () => [...(db.stores.get(rl.RATE_LIMIT_STORE)?.keys() || [])];
const loginTokenCount = () => db.stores.get("login_tokens")?.size || 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function useStores(wrap) {
  setDbFactory((name) => wrap(name, db.getStore(name)));
}

/**
 * The rate_limits store with each call delayed by a random time before it
 * takes effect (up to `before[op]` ms) and before it answers (up to 4 ms).
 * Writes vary most, so a request with an earlier key often finishes writing
 * after one with a later key has listed.
 */
function slowRateStore(before) {
  useStores((name, store) => {
    if (name !== rl.RATE_LIMIT_STORE) return store;
    const slow =
      (fn, ms) =>
      async (...args) => {
        await sleep(Math.random() * ms);
        const result = await fn(...args);
        await sleep(Math.random() * 4);
        return result;
      };
    return {
      get: slow(store.get, before.get),
      setJSON: slow(store.setJSON, before.setJSON),
      delete: slow(store.delete, before.delete),
      list: slow(store.list, before.list),
    };
  });
}

async function atTime(t, fn) {
  const realNow = Date.now;
  Date.now = () => t;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

/** Put keys in a bucket as if earlier requests had been accepted at `times`. */
async function prefill(bucket, times) {
  const store = db.getStore(rl.RATE_LIMIT_STORE);
  for (const [i, t] of times.entries()) {
    await store.setJSON(`${bucket}/${String(t).padStart(15, "0")}-pre${i}`, {});
  }
}
const emailBucket = (email) =>
  `email/${rl.hashForKey("email", rl.counterAddress(email))}`;

beforeEach(() => {
  db = createMemoryDb();
  sent = [];
  resendAnswer = () =>
    new Response(JSON.stringify({ id: `email-${sent.length}` }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      const answer = resendAnswer();
      if (answer.ok) sent.push(JSON.parse(init.body));
      return answer;
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rl.setRateLimitTimingForTests(FAST);
});

describe("ipBuckets, clientIp, counterAddress", () => {
  const values = (ip) => rl.ipBuckets(ip).map((b) => `${b.kind} ${b.value}`);

  it("keeps an IPv4 address, also IPv4-mapped (dotted or hex)", () => {
    assert.deepEqual(values("203.0.113.7"), ["ip 203.0.113.7"]);
    assert.deepEqual(values("::ffff:203.0.113.7"), ["ip 203.0.113.7"]);
    assert.deepEqual(values("0:0:0:0:0:ffff:203.0.113.7"), ["ip 203.0.113.7"]);
    assert.deepEqual(values("::ffff:102:304"), ["ip 1.2.3.4"]);
    assert.deepEqual(values("::FFFF:CB00:7107"), ["ip 203.0.113.7"]);
  });

  it("counts an IPv6 address by its /64 and its /48", () => {
    const a = values("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    assert.deepEqual(a, ["ip 2001:db8:1:2::/64", "ip48 2001:db8:1::/48"]);
    assert.deepEqual(values("2001:DB8:1:2::1"), a);
    assert.deepEqual(values("2001:0db8:0001:0002:0:0:0:ffff"), a);
    assert.deepEqual(values("fe80::1%eth0"), [
      "ip fe80:0:0:0::/64",
      "ip48 fe80:0:0::/48",
    ]);
    assert.deepEqual(values("2001:db8:1:3::1"), [
      "ip 2001:db8:1:3::/64",
      "ip48 2001:db8:1::/48",
    ]);
  });

  it("keeps ::1 apart from the IPv4-mapped addresses", () => {
    assert.deepEqual(values("::1"), ["ip 0:0:0:0::/64", "ip48 0:0:0::/48"]);
    assert.notDeepEqual(values("::1"), values("::ffff:102:304"));
  });

  it("counts anything that does not parse as written, and no IP as no bucket", () => {
    assert.deepEqual(values("1::2::3"), ["ip 1::2::3"]);
    assert.deepEqual(values("zz::1"), ["ip zz::1"]);
    assert.deepEqual(values("::ffff:999.1.1.1"), ["ip ::ffff:999.1.1.1"]);
    assert.deepEqual(values("999.1.1.1"), ["ip 999.1.1.1"]);
    assert.deepEqual(values(""), []);
    assert.deepEqual(values(undefined), []);
  });

  it("takes Netlify's client IP header, then context.ip, else nothing", () => {
    const withHeader = makeRequest("POST", URL_REQUEST, {
      headers: { "x-nf-client-connection-ip": "198.51.100.1" },
    });
    assert.equal(rl.clientIp(withHeader, { ip: "192.0.2.9" }), "198.51.100.1");
    const bare = makeRequest("POST", URL_REQUEST);
    assert.equal(rl.clientIp(bare, { ip: "192.0.2.9" }), "192.0.2.9");
    assert.equal(rl.clientIp(bare, {}), "");
    assert.equal(rl.clientIp(bare, undefined), "");
  });

  it("counterAddress drops +tags everywhere, and dots for Gmail only", () => {
    assert.equal(rl.counterAddress("victim+1@gmail.com"), "victim@gmail.com");
    assert.equal(
      rl.counterAddress("V.I.C.T.I.M@GoogleMail.com"),
      "victim@gmail.com",
    );
    assert.equal(
      rl.counterAddress("vic.tim+news@gmail.com"),
      "victim@gmail.com",
    );
    assert.equal(
      rl.counterAddress("first.last+x@example.com"),
      "first.last@example.com",
    );
    assert.equal(rl.counterAddress("+only@example.com"), "+only@example.com");
    assert.equal(rl.counterAddress("...@gmail.com"), "...@gmail.com");
  });

  it("hashForKey refuses to run without JWT_SECRET", () => {
    const saved = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
      assert.throws(
        () => rl.hashForKey("email", "a@example.com"),
        /JWT_SECRET/,
      );
    } finally {
      process.env.JWT_SECRET = saved;
    }
  });

  it("waitText words the wait", () => {
    assert.equal(rl.waitText(1), "in a minute");
    assert.equal(rl.waitText(61), "in 2 minutes");
    assert.equal(rl.waitText(15 * 60), "in 15 minutes");
    assert.equal(rl.waitText(20 * 3600 + 1), "in 21 hours");
  });

  it("the test store lists by prefix", async () => {
    const store = db.getStore("any");
    await store.setJSON("a/1", {});
    await store.setJSON("a/2", {});
    await store.setJSON("ab/1", {});
    const { blobs } = await store.list({ prefix: "a/" });
    assert.deepEqual(
      blobs.map((b) => b.key),
      ["a/1", "a/2"],
    );
  });
});

describe("magic-link request — per-client limits", () => {
  it("under the limit: the answer is unchanged, one email, one login token", async () => {
    const res = await request("alice@example.com");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      success: true,
      message: "Check your email for a sign-in link.",
    });
    assert.equal(res.headers.get("retry-after"), null);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "alice@example.com");
    assert.equal(loginTokenCount(), 1);
  });

  it("per address: 3 per 15 minutes; the 4th gets 429 with Retry-After", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await request("alice@example.com", `198.51.100.${i + 1}`);
      assert.equal(res.status, 200, `request ${i + 1}`);
    }
    const res = await request("alice@example.com", "198.51.100.9");
    assert.equal(res.status, 429);
    const retry = Number(res.headers.get("retry-after"));
    assert.ok(
      Number.isInteger(retry) && retry > 0 && retry <= 15 * 60,
      `Retry-After ${retry}`,
    );
    assert.match(res.headers.get("content-type"), /application\/json/);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ["error"]);
    assert.match(body.error, /^Too many sign-in link requests\. /);
    assert.match(
      body.error,
      /A link already sent still works for 15 minutes after it was sent\./,
    );
    assert.match(
      body.error,
      /Please try again in 15 minutes, or sign in with Google\.$/,
    );
  });

  it("when limited, no email is sent and no login token is written", async () => {
    for (let i = 0; i < 3; i++) await request("alice@example.com");
    assert.equal(sent.length, 3);
    assert.equal(loginTokenCount(), 3);
    const keysBefore = rateKeys().length;
    for (let i = 0; i < 5; i++) {
      assert.equal((await request("alice@example.com")).status, 429);
    }
    assert.equal(sent.length, 3);
    assert.equal(loginTokenCount(), 3);
    assert.equal(
      rateKeys().length,
      keysBefore,
      "refused requests leave no keys",
    );
  });

  it("an address counts the same in any letter case", async () => {
    await request("Alice@Example.com");
    await request("ALICE@example.COM");
    await request("alice@example.com");
    assert.equal((await request("alice@EXAMPLE.com")).status, 429);
  });

  it("+tag and Gmail dot aliases count as one address; each email goes as typed", async () => {
    const typed = [
      "victim+1@gmail.com",
      "v.i.c.t.i.m@googlemail.com",
      "VICTIM+x@GMAIL.com",
    ];
    for (const [i, email] of typed.entries()) {
      assert.equal((await request(email, `192.0.2.${i + 1}`)).status, 200);
    }
    assert.equal((await request("victim@gmail.com", "192.0.2.9")).status, 429);
    assert.deepEqual(
      sent.map((m) => m.to),
      [
        "victim+1@gmail.com",
        "v.i.c.t.i.m@googlemail.com",
        "victim+x@gmail.com",
      ],
    );
    // Dots matter outside Gmail.
    for (let i = 0; i < 3; i++)
      await request("first.last@example.com", `192.0.2.${20 + i}`);
    assert.equal(
      (await request("firstlast@example.com", "192.0.2.30")).status,
      200,
    );
  });

  it("per IP: 10 per 15 minutes across addresses; another IP is not affected", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await request(`user${i}@example.com`, "203.0.113.50");
      assert.equal(res.status, 200, `request ${i + 1}`);
    }
    const res = await request("user10@example.com", "203.0.113.50");
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.equal(sent.length, 10);
    assert.equal(
      (await request("user10@example.com", "203.0.113.51")).status,
      200,
    );
  });

  it("per IP: an IPv4-mapped address is the same client as the IPv4 one", async () => {
    for (let i = 0; i < 5; i++)
      await request(`m${i}@example.com`, "203.0.113.60");
    for (let i = 5; i < 10; i++)
      await request(`m${i}@example.com`, "::ffff:cb00:713c");
    assert.equal(sent.length, 10);
    assert.equal(
      (await request("m10@example.com", "::ffff:203.0.113.60")).status,
      429,
    );
  });

  it("per IPv6 /64: one /64 is one client", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await request(
        `v6user${i}@example.com`,
        `2001:db8:5:6::${i + 1}`,
      );
      assert.equal(res.status, 200, `request ${i + 1}`);
    }
    assert.equal(
      (await request("v6user10@example.com", "2001:db8:5:6:ffff::1")).status,
      429,
    );
    assert.equal(
      (await request("v6user10@example.com", "2001:db8:5:7::1")).status,
      200,
    );
  });

  it("per IPv6 /48: 200 /64s of one /48 at once get 30 emails, not 200", async () => {
    const results = await atTime(T0, () =>
      Promise.all(
        Array.from({ length: 200 }, (_, i) =>
          request(`n${i}@example.com`, `2001:db8:aaaa:${i.toString(16)}::1`),
        ),
      ),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 200).length, 30);
    assert.equal(statuses.filter((s) => s === 429).length, 170);
    assert.equal(sent.length, 30);
    const later = await atTime(T0 + MIN, () =>
      request("n200@example.com", "2001:db8:aaaa:ffff::1"),
    );
    assert.equal(later.status, 429);
    const other = await atTime(T0 + MIN, () =>
      request("n200@example.com", "2001:db8:bbbb::1"),
    );
    assert.equal(other.status, 200);
  });

  it("per IPv6 /48: 150 a day", async () => {
    await prefill(`ip48/${rl.hashForKey("ip48", "2001:db8:cccc::/48")}`, [
      ...Array.from({ length: 150 }, (_, i) => T0 - 20 * HOUR + i * 1000),
    ]);
    const res = await atTime(T0, () =>
      request("o@example.com", "2001:db8:cccc:1::1"),
    );
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), String(4 * 3600));
  });

  it("with no client IP, the IP buckets are skipped (not one shared bucket) and it is logged", async () => {
    const errors = [];
    const realError = console.error;
    console.error = (line) => errors.push(String(line));
    try {
      for (let i = 0; i < 12; i++) {
        assert.equal(
          (await request(`noip${i}@example.com`, "")).status,
          200,
          `request ${i + 1}`,
        );
      }
    } finally {
      console.error = realError;
    }
    assert.equal(sent.length, 12);
    assert.ok(
      rateKeys().every((k) => k.startsWith("email/") || k.startsWith("site/")),
    );
    assert.equal(errors.filter((l) => l.includes("no client IP")).length, 12);
    // The per-address limit still holds.
    for (let i = 0; i < 2; i++) await request("noip0@example.com", "");
    assert.equal((await request("noip0@example.com", "")).status, 429);
  });

  it("the 429 says nothing about whether the address has an account", async () => {
    await db.getStore("users").setJSON("member@example.com", {
      id: "u1",
      email: "member@example.com",
      name: "Member",
    });
    const answers = [];
    for (const email of ["member@example.com", "stranger@example.com"]) {
      for (let i = 0; i < 3; i++) {
        await atTime(T0, () =>
          request(email, `192.0.2.${answers.length * 3 + i + 1}`),
        );
      }
      const res = await atTime(T0 + MIN, () => request(email, "192.0.2.200"));
      answers.push({
        status: res.status,
        retry: res.headers.get("retry-after"),
        body: await res.json(),
      });
    }
    assert.deepEqual(answers[0], answers[1]);
    assert.equal(answers[0].status, 429);
  });

  it("the per-address and per-IP messages are the same", async () => {
    // One request after another, so each at a later time than the last (a
    // frozen clock would give a later request an earlier key; real ones cannot).
    for (let i = 0; i < 3; i++) {
      await atTime(T0 + i, () =>
        request("bob@example.com", `192.0.2.${i + 10}`),
      );
    }
    const byAddress = await atTime(T0 + 10, () =>
      request("bob@example.com", "192.0.2.99"),
    );
    db.reset();
    for (let i = 0; i < 10; i++) {
      await atTime(T0 + i, () => request(`c${i}@example.com`, "192.0.2.77"));
    }
    const byIp = await atTime(T0 + 10, () =>
      request("c10@example.com", "192.0.2.77"),
    );
    assert.deepEqual([byAddress.status, byIp.status], [429, 429]);
    assert.equal(
      byAddress.headers.get("retry-after"),
      byIp.headers.get("retry-after"),
    );
    assert.equal((await byAddress.json()).error, (await byIp.json()).error);
  });

  it("stored keys carry neither the address nor the IP", async () => {
    await request("carol.private@example.org", "203.0.113.99");
    await request("dan.private@example.org", "2001:db8:77::5");
    const keys = rateKeys();
    assert.equal(keys.length, 7);
    for (const key of keys) {
      assert.match(
        key,
        /^((email|ip|ip48)\/[0-9a-f]{64}|site\/all)\/\d{15}-[A-Za-z0-9_-]+$/,
      );
      assert.ok(!/carol|dan|example|203\.0|2001/.test(key), key);
    }
  });

  it("a name that is not a string is ignored, not a 500", async () => {
    for (const name of [123, { first: "x" }, ["a"], null, true]) {
      db.reset();
      const res = await request(`named@example.com`, "192.0.2.1", { name });
      assert.equal(res.status, 200, JSON.stringify(name));
    }
    assert.equal(sent.length, 5);
  });
});

describe("magic-link request — parallel requests", () => {
  it("a burst of 12 for one address on an empty bucket sends exactly 3", async () => {
    const results = await atTime(T0, () =>
      Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          request("burst@example.com", `198.18.0.${i + 1}`),
        ),
      ),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(
      statuses.filter((s) => s === 200).length,
      3,
      statuses.join(","),
    );
    assert.equal(statuses.filter((s) => s === 429).length, 9);
    assert.equal(sent.length, 3);
    assert.equal(loginTokenCount(), 3);
    // Only the accepted requests stay counted.
    assert.equal(rateKeys().filter((k) => k.startsWith("email/")).length, 3);
  });

  it("two parallel requests (a double click) both go through", async () => {
    const results = await atTime(T0, () =>
      Promise.all([request("dbl@example.com"), request("dbl@example.com")]),
    );
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200],
    );
    assert.equal(sent.length, 2);
  });

  it("with random store delays: never more than the limit, and the free slots are filled", async () => {
    // Writes take up to 44 ms and lists 8 ms; the write deadline (180 ms)
    // leaves room for a busy test machine.
    rl.setRateLimitTimingForTests({ settleMs: 200, skewMs: 20 });
    for (let trial = 0; trial < 16; trial++) {
      db = createMemoryDb();
      const already = trial % 3; // 0, 1 or 2 accepted a minute before the burst
      await prefill(
        emailBucket("v@example.com"),
        Array.from({ length: already }, (_, i) => Date.now() - MIN + i),
      );
      slowRateStore({ get: 4, list: 4, setJSON: 40, delete: 4 });
      const n = 1 + Math.floor(Math.random() * 10);
      const results = await Promise.all(
        Array.from({ length: n }, async (_, i) => {
          await sleep(Math.random() * 6);
          return rl.limitMagicLinkRequest({
            email: "v@example.com",
            ip: `10.2.${trial}.${i}`,
          });
        }),
      );
      const statuses = results.map((r) => (r.ok ? 200 : r.status));
      const accepted = results.filter((r) => r.ok).length;
      const label = `trial ${trial}: ${already} before, ${n} at once, ${accepted} accepted (${statuses})`;
      assert.ok(
        results.every((r) => r.ok || r.status === 429),
        label,
      );
      assert.ok(already + accepted <= 3, `over the limit: ${label}`);
      assert.equal(
        accepted,
        Math.min(n, 3 - already),
        `free slots left: ${label}`,
      );
      const emailKeys = rateKeys().filter((k) => k.startsWith("email/"));
      assert.equal(emailKeys.length, already + accepted, label);
    }
  });

  it("at production timing, with store calls of up to 300 ms: exactly the free slots", async () => {
    rl.setRateLimitTimingForTests(PRODUCTION);
    await prefill(emailBucket("prod@example.com"), [Date.now() - MIN]);
    slowRateStore({ get: 300, list: 300, setJSON: 300, delete: 300 });
    const results = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        await sleep(Math.random() * 20);
        return request("prod@example.com", `198.18.1.${i + 1}`);
      }),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 200).length, 2, `${statuses}`);
    assert.equal(statuses.filter((s) => s === 429).length, 10, `${statuses}`);
    assert.equal(sent.length, 2);
  });

  it("slow listings do not count against the write deadline", async () => {
    rl.setRateLimitTimingForTests({ settleMs: 60, skewMs: 0 });
    useStores((name, store) =>
      name === rl.RATE_LIMIT_STORE
        ? {
            ...store,
            list: async (opts) => {
              await sleep(80);
              return store.list(opts);
            },
          }
        : store,
    );
    const res = await request("lists@example.com");
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
  });

  it("a request whose writes outlast the settle time fails closed and leaves no key", async () => {
    rl.setRateLimitTimingForTests({ settleMs: 15, skewMs: 0 });
    useStores((name, store) =>
      name === rl.RATE_LIMIT_STORE
        ? {
            ...store,
            setJSON: async (...args) => {
              await sleep(40);
              return store.setJSON(...args);
            },
          }
        : store,
    );
    const res = await request("slow@example.com");
    assert.equal(res.status, 503);
    assert.equal(sent.length, 0);
    assert.equal(rateKeys().length, 0);
  });
});

describe("magic-link request — site-wide ceiling", () => {
  it("100 an hour: the next request gets 503, email sign-in paused, Google still works", async () => {
    await prefill(
      "site/all",
      Array.from({ length: 100 }, (_, i) => T0 - 30 * MIN + i),
    );
    const res = await atTime(T0, () => request("pat@example.com"));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), String(30 * 60));
    const { error } = await res.json();
    assert.match(error, /^Sign-in by email is paused for now/);
    assert.match(error, /A link already sent still works/);
    assert.match(error, /in 30 minutes, or sign in with Google\.$/);
    assert.equal(sent.length, 0);
    assert.equal(loginTokenCount(), 0);
    assert.equal(rateKeys().length, 100, "a refused request writes nothing");
  });

  it("300 a day", async () => {
    // 300 over the last 23 hours, under 100 in any hour.
    await prefill(
      "site/all",
      Array.from({ length: 300 }, (_, i) => T0 - 23 * HOUR + i * 4 * MIN),
    );
    const res = await atTime(T0, () => request("quinn@example.com"));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), String(HOUR / 1000));
  });

  it("101 at once from 101 clients: 100 emails, then the pause", async () => {
    const results = await atTime(T0, () =>
      Promise.all(
        Array.from({ length: 101 }, (_, i) =>
          request(`r${i}@example.com`, `198.51.${100 + (i >> 8)}.${i & 255}`),
        ),
      ),
    );
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 200).length, 100);
    assert.equal(statuses.filter((s) => s === 503).length, 1);
    assert.equal(sent.length, 100);
  });

  it("a per-client limit answers 429 even when the ceiling is also reached", async () => {
    await prefill(
      "site/all",
      Array.from({ length: 100 }, (_, i) => T0 - MIN + i),
    );
    await prefill(emailBucket("sam@example.com"), [
      T0 - MIN,
      T0 - MIN + 1,
      T0 - MIN + 2,
    ]);
    const res = await atTime(T0, () => request("sam@example.com"));
    assert.equal(res.status, 429);
  });
});

describe("magic-link request — windows expire", () => {
  it("the 15-minute window: refused at +5 min, allowed again once the first ages out", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await atTime(T0 + i * MIN, () => request("dave@example.com"));
      assert.equal(r.status, 200);
    }
    const refused = await atTime(T0 + 5 * MIN, () =>
      request("dave@example.com"),
    );
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("retry-after"), String(10 * 60));
    const early = await atTime(T0 + 15 * MIN - 1000, () =>
      request("dave@example.com"),
    );
    assert.equal(
      early.status,
      429,
      "the first request is still inside its window",
    );
    assert.equal(early.headers.get("retry-after"), "1");
    const again = await atTime(T0 + 15 * MIN, () =>
      request("dave@example.com"),
    );
    assert.equal(again.status, 200);
  });

  it("the daily window: 10 a day per address, Retry-After counts to the oldest", async () => {
    for (let i = 0; i < 10; i++) {
      const r = await atTime(T0 + i * 16 * MIN, () =>
        request("erin@example.com", `192.0.2.${i}`),
      );
      assert.equal(r.status, 200, `request ${i + 1}`);
    }
    const t = T0 + 10 * 16 * MIN;
    const refused = await atTime(t, () =>
      request("erin@example.com", "192.0.2.50"),
    );
    assert.equal(refused.status, 429);
    assert.equal(
      Number(refused.headers.get("retry-after")),
      (T0 + 24 * HOUR - t) / 1000,
    );
    assert.match((await refused.json()).error, /in 22 hours/);
    const next = await atTime(T0 + 24 * HOUR + 1000, () =>
      request("erin@example.com", "192.0.2.51"),
    );
    assert.equal(next.status, 200);
  });

  it("the daily window per IP: 50 a day", async () => {
    for (let i = 0; i < 50; i++) {
      const t = T0 + Math.floor(i / 10) * 16 * MIN + (i % 10) * 1000;
      const r = await atTime(t, () =>
        request(`f${i}@example.com`, "198.51.100.200"),
      );
      assert.equal(r.status, 200, `request ${i + 1}`);
    }
    const r = await atTime(T0 + 2 * HOUR, () =>
      request("f50@example.com", "198.51.100.200"),
    );
    assert.equal(r.status, 429);
  });

  it("keys older than a day are deleted when their bucket is next used", async () => {
    await atTime(T0, () => request("gina@example.com", "192.0.2.1"));
    assert.equal(rateKeys().length, 3);
    await atTime(T0 + 25 * HOUR, () =>
      request("gina@example.com", "192.0.2.1"),
    );
    const keys = rateKeys();
    assert.equal(keys.length, 3, keys.join("\n"));
    assert.ok(
      keys.every((k) =>
        k.includes(`/${String(T0 + 25 * HOUR).padStart(15, "0")}-`),
      ),
    );
  });
});

describe("magic-link request — a failure on our side is not counted", () => {
  const resend =
    (status, body = {}) =>
    () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

  const ourSide = {
    "Resend unreachable": () => {
      throw new TypeError("fetch failed");
    },
    "Resend 500": resend(500, { message: "internal" }),
    "Resend 503": resend(503, { message: "unavailable" }),
  };
  for (const [label, answer] of Object.entries(ourSide)) {
    it(`${label}: 500, and the request is given back`, async () => {
      resendAnswer = answer;
      for (let i = 0; i < 5; i++) {
        const res = await request("uma@example.com");
        assert.equal(res.status, 500, `try ${i + 1}`);
        assert.equal(
          (await res.json()).error,
          "Failed to send sign-in email. Please try again.",
        );
      }
      assert.equal(rateKeys().length, 0);
      resendAnswer = resend(200, { id: "ok" });
      assert.equal((await request("uma@example.com")).status, 200);
    });
  }

  it("no Resend key: given back", async () => {
    const saved = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = "";
    try {
      for (let i = 0; i < 4; i++)
        assert.equal((await request("vic@example.com")).status, 500);
    } finally {
      process.env.RESEND_API_KEY = saved;
    }
    assert.equal(rateKeys().length, 0);
  });

  const stayCounted = {
    "Resend refusing the message (422)": resend(422, {
      message: "invalid `to` field",
    }),
    "Resend rate limiting (429)": resend(429, {
      message: "daily_quota_exceeded",
    }),
    "Resend refusing our key (403)": resend(403, {
      message: "invalid_api_key",
    }),
  };
  for (const [label, answer] of Object.entries(stayCounted)) {
    it(`${label}: 500, and the request stays counted, so Resend is called 3 times, not 10`, async () => {
      let calls = 0;
      resendAnswer = () => {
        calls += 1;
        return answer();
      };
      const statuses = [];
      for (let i = 0; i < 10; i++) {
        statuses.push((await request("walt@example.com")).status);
      }
      assert.deepEqual(
        statuses,
        [500, 500, 500, 429, 429, 429, 429, 429, 429, 429],
      );
      assert.equal(calls, 3);
      assert.equal(rateKeys().filter((k) => k.startsWith("email/")).length, 3);
    });
  }

  it("the login token write failing: 500, no email, given back", async () => {
    useStores((name, store) =>
      name === "login_tokens"
        ? {
            ...store,
            setJSON: async () => {
              throw new Error("blobs setJSON failed");
            },
          }
        : store,
    );
    const res = await request("xena@example.com");
    assert.equal(res.status, 500);
    assert.equal(sent.length, 0);
    assert.equal(rateKeys().length, 0);
  });
});

describe("magic-link request — Blobs failures fail closed", () => {
  function failing(op) {
    return (name, store) =>
      name === rl.RATE_LIMIT_STORE
        ? {
            ...store,
            [op]: async () => {
              throw new Error(`blobs ${op} failed`);
            },
          }
        : store;
  }

  for (const op of ["list", "setJSON"]) {
    it(`a ${op} failure answers 503 with Retry-After, sends nothing, writes no token`, async () => {
      useStores(failing(op));
      const res = await request("henry@example.com");
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "60");
      const body = await res.json();
      assert.match(body.error, /cannot be sent right now/);
      assert.equal(sent.length, 0);
      assert.equal(loginTokenCount(), 0);
      assert.equal(rateKeys().length, 0);
    });
  }

  it("a failure on the second count removes the keys it wrote", async () => {
    let wrote = false;
    useStores((name, store) =>
      name === rl.RATE_LIMIT_STORE
        ? {
            ...store,
            setJSON: async (...args) => {
              wrote = true;
              return store.setJSON(...args);
            },
            list: async (opts) => {
              if (wrote) throw new Error("blobs list failed");
              return store.list(opts);
            },
          }
        : store,
    );
    const res = await request("ivy@example.com");
    assert.equal(res.status, 503);
    assert.equal(sent.length, 0);
    assert.equal(rateKeys().length, 0);
  });

  it("a failing delete of expired keys does not stop the request", async () => {
    await atTime(T0, () => request("jack@example.com"));
    useStores((name, store) =>
      name === rl.RATE_LIMIT_STORE
        ? {
            ...store,
            delete: async () => {
              throw new Error("blobs delete failed");
            },
          }
        : store,
    );
    const res = await atTime(T0 + 25 * HOUR, () => request("jack@example.com"));
    assert.equal(res.status, 200);
    assert.equal(sent.length, 2);
  });

  it("a failing store factory also answers 503", async () => {
    setDbFactory((name) => {
      if (name === rl.RATE_LIMIT_STORE) throw new Error("no blobs context");
      return db.getStore(name);
    });
    const res = await request("kim@example.com");
    assert.equal(res.status, 503);
    assert.equal(sent.length, 0);
  });

  it("no JWT_SECRET: 503, nothing written or sent", async () => {
    const saved = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
      const res = await request("lee@example.com");
      assert.equal(res.status, 503);
    } finally {
      process.env.JWT_SECRET = saved;
    }
    assert.equal(sent.length, 0);
    assert.equal(rateKeys().length, 0);
    assert.equal(loginTokenCount(), 0);
  });
});

describe("sign-in page (static/index.js) on a refused request", () => {
  const source = readFileSync(
    new URL("../static/index.js", import.meta.url),
    "utf8",
  );

  function loadPage(answer) {
    const els = new Map();
    const el = (id) => {
      if (!els.has(id)) {
        const classes = new Set(["hidden"]);
        els.set(id, {
          textContent: "",
          value: id === "email" ? "alice@example.com" : "",
          disabled: false,
          classList: {
            remove: (c) => classes.delete(c),
            add: (c) => classes.add(c),
            classes,
          },
          listeners: {},
          addEventListener(type, fn) {
            this.listeners[type] = fn;
          },
        });
      }
      return els.get(id);
    };
    const location = { search: "", href: "/", replace() {} };
    const fetch = async (url) =>
      url === "/api/auth/me" ? new Response("{}", { status: 401 }) : answer();
    vm.runInContext(
      source,
      vm.createContext({
        document: { getElementById: el },
        location,
        fetch,
        URLSearchParams,
      }),
    );
    return {
      submit: () => el("magic-form").listeners.submit({ preventDefault() {} }),
      alert: el("alert"),
      button: el("magic-btn"),
      location,
    };
  }

  it("shows the server's 429 message and re-enables the button", async () => {
    const page = loadPage(
      () =>
        new Response(
          JSON.stringify({
            error:
              "Too many sign-in link requests. Please try again in 15 minutes, or sign in with Google.",
          }),
          {
            status: 429,
            headers: {
              "Retry-After": "900",
              "Content-Type": "application/json",
            },
          },
        ),
    );
    await page.submit();
    assert.match(page.alert.textContent, /in 15 minutes/);
    assert.ok(!page.alert.classList.classes.has("hidden"));
    assert.equal(page.button.disabled, false);
    assert.equal(page.location.href, "/");
  });

  it("a 429 without a JSON body shows the too-many message, not a network error", async () => {
    const page = loadPage(
      () => new Response("Too Many Requests", { status: 429 }),
    );
    await page.submit();
    assert.match(page.alert.textContent, /^Too many sign-in link requests/);
    assert.match(page.alert.textContent, /A link already sent still works/);
  });

  it("another non-JSON failure shows the send failure, not a network error", async () => {
    const page = loadPage(
      () => new Response("<html>Bad gateway</html>", { status: 502 }),
    );
    await page.submit();
    assert.equal(page.alert.textContent, "Failed to send sign-in email.");
  });

  it("a 200 that is not the server's success answer does not claim an email was sent", async () => {
    for (const body of [
      "<html>Wi-Fi login</html>",
      JSON.stringify({ ok: true }),
      "null",
    ]) {
      const page = loadPage(() => new Response(body, { status: 200 }));
      await page.submit();
      assert.equal(page.location.href, "/", body);
      assert.equal(page.alert.textContent, "Failed to send sign-in email.");
    }
  });

  it("a failure with a JSON body of null shows the send failure, not a network error", async () => {
    const page = loadPage(() => new Response("null", { status: 500 }));
    await page.submit();
    assert.equal(page.alert.textContent, "Failed to send sign-in email.");
  });

  it("an accepted request still goes to the email-sent page", async () => {
    const page = loadPage(
      () => new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    await page.submit();
    assert.equal(
      page.location.href,
      "/email-sent.html?email=alice%40example.com",
    );
  });
});
