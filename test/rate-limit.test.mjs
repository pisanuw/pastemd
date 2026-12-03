/**
 * test/rate-limit.test.mjs — limits on POST /api/auth/magic-link/request
 *
 * Blobs is the in-memory fake from helpers.mjs; email goes to a fake fetch
 * for api.resend.com. Nothing touches the network.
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

const URL_REQUEST = "http://localhost:8888/api/auth/magic-link/request";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 3, 9, 0, 0);

let db;
let sent;
let realFetch;

function request(email, ip = "203.0.113.7") {
  const headers = ip ? { "x-nf-client-connection-ip": ip } : {};
  return authHandler(
    makeRequest("POST", URL_REQUEST, { body: { email }, headers }),
    makeContext({ 0: "magic-link/request" }),
  );
}

const rateKeys = () => [...(db.stores.get(rl.RATE_LIMIT_STORE)?.keys() || [])];
const loginTokenCount = () => db.stores.get("login_tokens")?.size || 0;

function useStores(wrap) {
  setDbFactory((name) => wrap(name, db.getStore(name)));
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

beforeEach(() => {
  db = createMemoryDb();
  sent = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: `email-${sent.length}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("ipBucketValue and clientIp", () => {
  it("keeps an IPv4 address, also when written IPv4-mapped", () => {
    assert.equal(rl.ipBucketValue("203.0.113.7"), "203.0.113.7");
    assert.equal(rl.ipBucketValue("::ffff:203.0.113.7"), "203.0.113.7");
    assert.equal(rl.ipBucketValue("0:0:0:0:0:ffff:203.0.113.7"), "203.0.113.7");
  });

  it("counts an IPv6 address by its /64", () => {
    const a = rl.ipBucketValue("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    assert.equal(a, "2001:db8:1:2::/64");
    assert.equal(rl.ipBucketValue("2001:DB8:1:2::1"), a);
    assert.equal(rl.ipBucketValue("2001:0db8:0001:0002:0:0:0:ffff"), a);
    assert.equal(rl.ipBucketValue("fe80::1%eth0"), "fe80:0:0:0::/64");
    assert.notEqual(rl.ipBucketValue("2001:db8:1:3::1"), a);
  });

  it("counts anything that does not parse as written", () => {
    assert.equal(rl.ipBucketValue("1::2::3"), "1::2::3");
    assert.equal(rl.ipBucketValue("unknown"), "unknown");
    assert.equal(rl.ipBucketValue("zz::1"), "zz::1");
  });

  it("takes Netlify's client IP header, then context.ip, else unknown", () => {
    const withHeader = makeRequest("POST", URL_REQUEST, {
      headers: { "x-nf-client-connection-ip": "198.51.100.1" },
    });
    assert.equal(rl.clientIp(withHeader, { ip: "192.0.2.9" }), "198.51.100.1");
    const bare = makeRequest("POST", URL_REQUEST);
    assert.equal(rl.clientIp(bare, { ip: "192.0.2.9" }), "192.0.2.9");
    assert.equal(rl.clientIp(bare, {}), "unknown");
  });

  it("waitText words the wait", () => {
    assert.equal(rl.waitText(1), "in a minute");
    assert.equal(rl.waitText(61), "in 2 minutes");
    assert.equal(rl.waitText(15 * 60), "in 15 minutes");
    assert.equal(rl.waitText(20 * 3600 + 1), "in 21 hours");
  });
});

describe("magic-link request — under and at the limit", () => {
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
    assert.match(
      body.error,
      /^Too many sign-in link requests\. Please try again in 15 minutes/,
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

  it("per IP: one IPv6 /64 is one client", async () => {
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
    for (let i = 0; i < 3; i++) {
      await atTime(T0, () => request("bob@example.com", `192.0.2.${i + 10}`));
    }
    const byAddress = await atTime(T0, () =>
      request("bob@example.com", "192.0.2.99"),
    );
    db.reset();
    for (let i = 0; i < 10; i++) {
      await atTime(T0, () => request(`c${i}@example.com`, "192.0.2.77"));
    }
    const byIp = await atTime(T0, () =>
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
    const keys = rateKeys();
    assert.equal(keys.length, 2);
    for (const key of keys) {
      assert.match(key, /^(email|ip)\/[0-9a-f]{64}\/\d{15}-[A-Za-z0-9_-]+$/);
      assert.ok(
        !key.includes("carol") &&
          !key.includes("example") &&
          !key.includes("203.0"),
      );
    }
  });

  it("a burst of parallel requests for one address sends at most 3 emails", async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        request("burst@example.com", `198.18.0.${i + 1}`),
      ),
    );
    const statuses = results.map((r) => r.status);
    assert.ok(
      statuses.every((s) => s === 200 || s === 429),
      statuses.join(","),
    );
    assert.ok(sent.length <= 3, `${sent.length} emails sent`);
    assert.equal(statuses.filter((s) => s === 200).length, sent.length);
    assert.equal(loginTokenCount(), sent.length);
    // Only the accepted requests stay counted, so the next one is judged fairly.
    const emailKeys = rateKeys().filter((k) => k.startsWith("email/"));
    assert.equal(emailKeys.length, sent.length);
  });

  it("two parallel requests (a double click) both go through", async () => {
    const results = await Promise.all([
      request("dbl@example.com"),
      request("dbl@example.com"),
    ]);
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200],
    );
    assert.equal(sent.length, 2);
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
    assert.equal(rateKeys().length, 2);
    await atTime(T0 + 25 * HOUR, () =>
      request("gina@example.com", "192.0.2.1"),
    );
    const keys = rateKeys();
    assert.equal(keys.length, 2, keys.join("\n"));
    assert.ok(
      keys.every((k) =>
        k.includes(`/${String(T0 + 25 * HOUR).padStart(15, "0")}-`),
      ),
    );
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
    });
  }

  it("a failure on the second count removes the keys it wrote", async () => {
    let lists = 0;
    useStores((name, store) =>
      name === rl.RATE_LIMIT_STORE
        ? {
            ...store,
            list: async (opts) => {
              lists += 1;
              if (lists > 2) throw new Error("blobs list failed");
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
  });

  it("another non-JSON failure shows the send failure, not a network error", async () => {
    const page = loadPage(
      () => new Response("<html>Bad gateway</html>", { status: 502 }),
    );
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
