/**
 * test/magic-link-input.test.mjs — what a sign-in link request accepts, how
 * long the send may take, and what the log keeps (the top-tier recheck of
 * 7 December 2026, TR-paste-md-1 to TR-paste-md-4).
 *
 * Blobs is the in-memory fake from helpers.mjs; email goes to a fake fetch for
 * api.resend.com; the send's time limit is a signal the test aborts itself, so
 * no test waits on the clock. Nothing touches the network.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createMemoryDb, makeRequest, makeContext } from "./helpers.mjs";

process.env.JWT_SECRET = "test-jwt-secret-for-tests-only";
process.env.APP_URL = "http://localhost:8888";
process.env.RESEND_API_KEY = "re_test_key_not_real";

const rl = await import("../netlify/functions/lib/rate-limit.mjs");
const { validateEmail, MAX_EMAIL_LENGTH } =
  await import("../netlify/functions/lib/utils-core.mjs");
const { maskEmail, log } = await import("../netlify/functions/lib/log.mjs");
const { RESEND_TIMEOUT_MS } =
  await import("../netlify/functions/lib/email.mjs");
const authHandler = (await import("../netlify/functions/auth.mjs")).default;

// Longer than the 15 ms of rate-limit.test.mjs, so a store write slowed by
// the browser tests running beside this file is not over the deadline.
rl.setRateLimitTimingForTests({ settleMs: 100, skewMs: 0 });

const URL_REQUEST = "http://localhost:8888/api/auth/magic-link/request";

let db;
let sent;
let resendAnswer;
let realFetch;
let lines;
let realLog;
let realError;

function request(email, ip = "203.0.113.7") {
  return authHandler(
    makeRequest("POST", URL_REQUEST, {
      body: { email },
      headers: { "x-nf-client-connection-ip": ip },
    }),
    makeContext({ 0: "magic-link/request" }),
  );
}

const rateKeys = () => [...(db.stores.get(rl.RATE_LIMIT_STORE)?.keys() || [])];
const emailKeys = () => rateKeys().filter((k) => k.startsWith("email/"));
const loginTokenCount = () => db.stores.get("login_tokens")?.size || 0;
const ok = () =>
  new Response(JSON.stringify({ id: "email-1" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  db = createMemoryDb();
  sent = [];
  resendAnswer = ok;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === "https://api.resend.com/emails") {
      const answer = await resendAnswer(init);
      if (answer.ok) sent.push(JSON.parse(init.body));
      return answer;
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  lines = [];
  realLog = console.log;
  realError = console.error;
  console.log = (line) => lines.push(String(line));
  console.error = (line) => lines.push(String(line));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.error = realError;
});

// An address of exactly `length` characters: a 64-character local part and
// a domain of 63-character labels.
function addressOfLength(length) {
  const local = "a".repeat(64);
  let domain = "example.com";
  while (local.length + 1 + domain.length < length) {
    const room = length - (local.length + 1 + domain.length) - 1;
    domain = `${"b".repeat(Math.min(63, room))}.${domain}`;
  }
  return `${local}@${domain}`;
}

describe("TR-paste-md-1: the length is bounded before the pattern", () => {
  it("an address of 254 characters is accepted, 255 and 100,000 are not", () => {
    const at254 = addressOfLength(254);
    assert.equal(at254.length, 254);
    assert.equal(validateEmail(at254), at254);
    const at255 = addressOfLength(255);
    assert.equal(at255.length, 255);
    assert.equal(validateEmail(at255), null);
    assert.equal(validateEmail(`a@${"b".repeat(99_990)}.com`), null);
    assert.equal(MAX_EMAIL_LENGTH, 254);
  });

  it("the input that took quadratic time never reaches a pattern", () => {
    // "a@" + n dots + " x": 551 ms at n = 32,000 with the old pattern.
    const slow = `a@${".".repeat(100_000)} x`;
    const realTest = RegExp.prototype.test;
    let patternRuns = 0;
    RegExp.prototype.test = function (s) {
      patternRuns += 1;
      return realTest.call(this, s);
    };
    try {
      assert.equal(validateEmail(slow), null);
      assert.equal(validateEmail(`  ${"A".repeat(300)}@example.com  `), null);
    } finally {
      RegExp.prototype.test = realTest;
    }
    assert.equal(patternRuns, 0);
    // A short address still runs the pattern once.
    assert.equal(validateEmail("ann@example.com"), "ann@example.com");
  });

  it("through the handler: 400, nothing counted, no token, no email", async () => {
    const res = await request(`a@${".".repeat(100_000)} x`);
    assert.equal(res.status, 400);
    assert.equal(
      (await res.json()).error,
      "A valid email address is required.",
    );
    assert.deepEqual(rateKeys(), []);
    assert.equal(loginTokenCount(), 0);
    assert.equal(sent.length, 0);
  });

  it("a local part over 64 characters is refused", () => {
    assert.equal(validateEmail(`${"a".repeat(65)}@example.com`), null);
    assert.equal(
      validateEmail(`${"a".repeat(64)}@example.com`),
      `${"a".repeat(64)}@example.com`,
    );
  });
});

describe("TR-paste-md-2: only a plain address is accepted", () => {
  const odd = [
    "victim@gmail.com.", // a dot after the domain
    "<victim@gmail.com>", // Resend's display-name form
    "x<victim@gmail.com>",
    "Victim <victim@gmail.com>",
    '"victim"@gmail.com',
    "victim(a)@gmail.com",
    "victim@ｇｍａｉｌ.com", // full-width letters
    "vïctim@gmail.com",
    "victim@gmail..com",
    "victim@-gmail.com",
    "victim@gmail.com,other@example.com",
    "victim;@gmail.com",
    "vic tim@gmail.com",
    "victim@@gmail.com",
    "victim@gmail",
  ];

  it("each odd form the old pattern let through is refused", () => {
    for (const email of odd) {
      assert.equal(validateEmail(email), null, email);
    }
  });

  it("through the handler each gets 400 and counts in no bucket", async () => {
    for (const [i, email] of odd.entries()) {
      const res = await request(email, `192.0.2.${i + 1}`);
      assert.equal(res.status, 400, email);
    }
    assert.deepEqual(rateKeys(), []);
    assert.equal(sent.length, 0);
  });

  it("plain addresses still pass: case and outer spaces are folded, +tags and Gmail dots kept for counting", () => {
    assert.equal(validateEmail("  Ann@Example.COM \n"), "ann@example.com");
    assert.equal(
      validateEmail("o'brien@example.co.uk"),
      "o'brien@example.co.uk",
    );
    assert.equal(
      validateEmail("first.last+news@example.com"),
      "first.last+news@example.com",
    );
    assert.equal(
      validateEmail("v.i.c.t.i.m@googlemail.com"),
      "v.i.c.t.i.m@googlemail.com",
    );
    assert.equal(
      validateEmail("user@xn--mnchen-3ya.de"),
      "user@xn--mnchen-3ya.de",
    );
    assert.equal(validateEmail("u@sub-1.example.io"), "u@sub-1.example.io");
  });

  it("the spellings that remain all count as one address", async () => {
    const typed = [
      " Victim@Gmail.com ",
      "VICTIM+news@gmail.com",
      "vic.tim@googlemail.com",
    ];
    for (const [i, email] of typed.entries()) {
      assert.equal((await request(email, `198.51.100.${i + 1}`)).status, 200);
    }
    assert.equal(
      (await request("victim@gmail.com", "198.51.100.9")).status,
      429,
    );
    assert.equal(new Set(emailKeys().map((k) => k.split("/")[1])).size, 1);
  });
});

describe("TR-paste-md-3: the send to Resend has a time limit", () => {
  let realTimeout;
  let limits;
  let controllers;
  beforeEach(() => {
    realTimeout = AbortSignal.timeout;
    limits = [];
    controllers = [];
    // The signal the code asks for, aborted by the test instead of a timer.
    AbortSignal.timeout = (ms) => {
      limits.push(ms);
      const c = new AbortController();
      controllers.push(c);
      return c.signal;
    };
  });
  afterEach(() => {
    AbortSignal.timeout = realTimeout;
  });
  const timeUp = () =>
    controllers
      .at(-1)
      .abort(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      );
  // A Resend that never answers: the fetch ends only when its signal aborts.
  const hang = (init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
      timeUp();
    });

  it(`the fetch carries a ${RESEND_TIMEOUT_MS} ms limit`, async () => {
    assert.equal((await request("ann@example.com")).status, 200);
    assert.deepEqual(limits, [RESEND_TIMEOUT_MS]);
    assert.ok(RESEND_TIMEOUT_MS <= 5000);
  });

  it("no answer in time: 504 with a clear message, and the request is given back", async () => {
    resendAnswer = hang;
    for (let i = 0; i < 5; i++) {
      const res = await request("bob@example.com");
      assert.equal(res.status, 504, `try ${i + 1}`);
      assert.equal(
        (await res.json()).error,
        "The email service did not answer in time, so no sign-in email was sent. Please try again.",
      );
    }
    assert.deepEqual(rateKeys(), []);
    assert.ok(lines.some((l) => l.includes('"send timed out"')));
    resendAnswer = ok;
    assert.equal((await request("bob@example.com")).status, 200);
  });

  it("headers in time but the body hangs: the same 504, given back", async () => {
    resendAnswer = (init) => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
          init.signal.addEventListener("abort", () =>
            controller.error(init.signal.reason),
          );
        },
      });
      queueMicrotask(timeUp);
      return new Response(body, { status: 200 });
    };
    const res = await request("cat@example.com");
    assert.equal(res.status, 504);
    assert.deepEqual(rateKeys(), []);
  });

  it("a network error is still a 500, given back (the nearest case)", async () => {
    resendAnswer = () => {
      throw new TypeError("fetch failed");
    };
    const res = await request("dan@example.com");
    assert.equal(res.status, 500);
    assert.equal(
      (await res.json()).error,
      "Failed to send sign-in email. Please try again.",
    );
    assert.deepEqual(rateKeys(), []);
  });
});

describe("TR-paste-md-4: the log keeps no whole address", () => {
  it("maskEmail keeps the first letter and the domain", () => {
    assert.equal(maskEmail("ann@example.com"), "a***@example.com");
    assert.equal(maskEmail("a@example.com"), "a***@example.com");
    assert.equal(maskEmail("not an address"), "***");
    assert.equal(maskEmail("@example.com"), "***");
    assert.equal(maskEmail(undefined), "***");
  });

  it("log masks the email, to and admin fields and leaves the rest", () => {
    log("info", "t", "m", {
      email: "ann@example.com",
      to: "bob@example.org",
      admin: "cat@example.net",
      id: "abc",
    });
    const entry = JSON.parse(lines.at(-1));
    assert.equal(entry.email, "a***@example.com");
    assert.equal(entry.to, "b***@example.org");
    assert.equal(entry.admin, "c***@example.net");
    assert.equal(entry.id, "abc");
  });

  const flows = {
    "a link sent": ok,
    "Resend refusing it (422)": () =>
      new Response(JSON.stringify({ message: "invalid" }), { status: 422 }),
  };
  for (const [label, answer] of Object.entries(flows)) {
    it(`${label}: no log line carries the address`, async () => {
      resendAnswer = answer;
      await request("Secret.Person+tag@Example.com");
      assert.ok(lines.length > 0);
      for (const line of lines) {
        assert.doesNotMatch(line, /secret\.person/i, line);
      }
      assert.ok(lines.some((l) => l.includes("s***@example.com")));
    });
  }

  it("no Resend key: the skip line carries no address either", async () => {
    const saved = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = "";
    try {
      await request("hidden@example.com");
    } finally {
      process.env.RESEND_API_KEY = saved;
    }
    assert.ok(lines.some((l) => l.includes("RESEND_API_KEY not set")));
    for (const line of lines) assert.doesNotMatch(line, /hidden@/, line);
  });
});
