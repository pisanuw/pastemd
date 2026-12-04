// HintWise first-party analytics: platform/src/analytics/hw-events.js from
// claude-built-apps, copied unchanged, and its tag on every static page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const PAGES = [
  "index.html",
  "dashboard.html",
  "post.html",
  "admin.html",
  "email-sent.html",
];
// data-mask="/p/": a post id is too plain for the script's id rule, so the
// segment after /p/ is always sent as ":id".
const TAG =
  '<script defer src="/hw-events.js" data-app="paste-md" data-mask="/p/"></script>';
const HW_EVENTS_SHA256 =
  "60a5d0f1b298e7e2d9f2d64108bdc6a4543488d6abb60d5f3cb6506d20eba9ff";

test("hw-events.js is the platform's copy, byte for byte", () => {
  const js = readFileSync(new URL("../hw-events.js", import.meta.url));
  assert.equal(createHash("sha256").update(js).digest("hex"), HW_EVENTS_SHA256);
});

for (const page of PAGES) {
  test(`${page} loads hw-events.js once, in <head>, as paste-md`, () => {
    const html = readFileSync(new URL(`../${page}`, import.meta.url), "utf8");
    assert.equal(
      html.split("hw-events.js").length - 1,
      2,
      "the tag and its comment, nothing else",
    );
    assert.equal(html.split(TAG).length - 1, 1);
    const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
    assert.ok(head.includes(TAG));
  });
}

// 404.html carries no tag: a mistyped post link (/<id>, /x/<id>) lands there
// with its id in the path, where data-mask="/p/" does not match. (//p/<id> and
// /p//<id> do not: they reach post-page.mjs, whose not-found page carries no
// tag either; test/post-page.test.mjs.)
test("404.html does not load hw-events.js", () => {
  const html = readFileSync(new URL("../404.html", import.meta.url), "utf8");
  assert.equal(html.includes("hw-events"), false);
});

// Run the copied script in a bare page with PasteMD's tag and return the path
// its first pageview sends.
async function pathSent(pathname) {
  const sent = [];
  const windowListeners = {};
  const attrs = { "data-app": "paste-md", "data-mask": "/p/" };
  const page = {
    document: {
      currentScript: { getAttribute: (name) => attrs[name] ?? null },
      visibilityState: "visible",
      referrer: "",
      addEventListener() {},
    },
    navigator: { sendBeacon: (url, blob) => sent.push(blob) > 0 },
    location: {
      pathname,
      hostname: "paste-md.hintwise.org",
      href: `https://paste-md.hintwise.org${pathname}`,
    },
    history: {},
    addEventListener: (type, fn) => (windowListeners[type] = fn),
    Blob,
    URL,
    setTimeout,
    clearTimeout,
  };
  page.window = page;
  vm.runInContext(
    readFileSync(new URL("../hw-events.js", import.meta.url), "utf8"),
    vm.createContext(page),
  );
  windowListeners.pagehide();
  const events = (
    await Promise.all(sent.map(async (blob) => JSON.parse(await blob.text())))
  ).flatMap((body) => body.e);
  return events.find((e) => e.n === "pageview").p;
}

test("hw-events.js sends a post's address as /p/:id, however the link is written", async () => {
  const id = "AbCdEf123456";
  for (const path of [
    `/p/${id}`,
    `/P/${id}`,
    `//p/${id}`,
    `/p//${id}`,
    `/%70/${id}`,
    `/p/${id.slice(0, 6)}%2F${id.slice(6)}`,
  ]) {
    assert.equal(await pathSent(path), "/p/:id", path);
  }
  assert.equal(await pathSent("/dashboard.html"), "/dashboard.html");
});

test("server-rendered post pages load hw-events.js once, in <head>, with /p/ masked", async () => {
  const { shell } = await import("../netlify/functions/post-page.mjs");
  const html = shell("t", "d", "", "<p>x</p>");
  assert.equal(html.split("hw-events.js").length - 1, 2);
  assert.equal(html.split(TAG).length - 1, 1);
  const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
  assert.ok(head.includes(TAG));
});

test("every Content-Security-Policy lets the beacon reach auth.hintwise.org and loads scripts from 'self' only", () => {
  const toml = readFileSync(
    new URL("../netlify.toml", import.meta.url),
    "utf8",
  );
  const policies = [
    ...toml.matchAll(/Content-Security-Policy\s*=\s*"([^"]*)"/g),
  ].map((m) => m[1]);
  assert.ok(policies.length >= 3);
  for (const p of policies) {
    // sendBeacon is checked against connect-src; without it the browser blocks every event.
    assert.match(p, /connect-src 'self' https:\/\/auth\.hintwise\.org;/);
    assert.match(p, /script-src 'self';/);
  }
});

test("the sign-in page's privacy note says what is sent, names every dashboard event, and has no inline style", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const note = html.match(
    /<p class="privacy-note" id="privacy">([\s\S]*?)<\/p>/,
  );
  assert.ok(note, "index.html has the privacy note");
  assert.doesNotMatch(note[0], /\sstyle=/);
  const body = html.slice(
    html.indexOf("<body>"),
    html.indexOf("data-site-footer"),
  );
  assert.ok(body.includes(note[0]), "the note is in <body>, before the footer");
  const text = note[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
  for (const phrase of [
    "HintWise's own analytics",
    "the pages viewed",
    "how long each was on screen",
    "links followed to other sites",
    "script errors",
    "/p/:id, never the post's own code",
    "nothing you write or upload is sent",
    "uses no cookie",
    "Do Not Track",
    "Global Privacy Control",
  ]) {
    assert.ok(text.includes(phrase), `the note says "${phrase}"`);
  }
  // The dashboard's own events, each named in the note.
  const js = readFileSync(
    new URL("../static/dashboard.js", import.meta.url),
    "utf8",
  );
  const events = new Set(
    [...js.matchAll(/hintwise\?\.track\("([a-z_]+)"/g)].map((m) => m[1]),
  );
  assert.deepEqual([...events].sort(), [
    "file_imported",
    "post_created",
    "preview_opened",
  ]);
  const said = {
    post_created: "a post is created (and whether it has a password)",
    file_imported: "a file is imported",
    preview_opened: "a preview is opened",
  };
  for (const e of events) assert.ok(text.includes(said[e]), e);
});
