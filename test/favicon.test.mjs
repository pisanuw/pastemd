// The HintWise icon on every page is the shared snippet's percent-encoded
// form (claude-built-apps platform/brand/favicon-link.html, fixed in 34d4cbe):
// no bare space, <, > or # in the data: address (a raw # ends the address in
// browsers, and the validator refuses the others), and it still decodes to the
// same SVG. The last test draws it in Chromium when Playwright is installed.
/* global document */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const PAGES = readdirSync(new URL("../", import.meta.url))
  .filter((f) => f.endsWith(".html"))
  .sort();
// The two functions that write a whole page: /p/<id> and the preview.
const SOURCES = [
  ...PAGES,
  "netlify/functions/post-page.mjs",
  "netlify/functions/preview.mjs",
];

// sha256 of the href in platform/brand/favicon-link.html at 34d4cbe.
const SHARED_HREF_SHA256 =
  "a82c8c15963a5efbc491a0427c6b4f379264ca640220f8e995bdf409f512f375";
const ICON = /<link rel="icon" href="(data:image\/svg\+xml,[^"]*)"/g;
const icons = (text) => [...text.matchAll(ICON)].map((m) => m[1]);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

test("every page and page-writing function carries one icon", () => {
  for (const file of SOURCES) {
    assert.equal(icons(read(file)).length, 1, file);
  }
});

test("each icon address is percent-encoded: no bare space, <, >, # or quote", () => {
  for (const file of SOURCES) {
    const [href] = icons(read(file));
    const data = href.slice("data:image/svg+xml,".length);
    assert.doesNotMatch(data, /[\s<>#"]/, file);
  }
});

test("each icon is the shared snippet's, and decodes to one SVG", () => {
  for (const file of SOURCES) {
    const [href] = icons(read(file));
    assert.equal(sha256(href), SHARED_HREF_SHA256, file);
    const svg = decodeURIComponent(href.slice("data:image/svg+xml,".length));
    assert.match(svg, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' /, file);
    assert.match(svg, /<\/svg>\n$/, file);
    assert.match(svg, /fill='#312E81'/, file);
  }
});

let browser;
let skip = false;
try {
  const { chromium } = createRequire(import.meta.url)("playwright");
  browser = await chromium.launch();
} catch (err) {
  skip = `Playwright's Chromium is not available (${String(err?.message || err).split("\n")[0]})`;
  console.log(`# favicon.test.mjs browser check skipped: ${skip}`);
}
after(async () => browser?.close());

test("the icon draws as an image in Chromium", { skip }, async () => {
  const [href] = icons(read("index.html"));
  const page = await browser.newPage();
  const loaded = await page.evaluate(
    (src) =>
      new Promise((resolve) => {
        const img = document.createElement("img");
        img.onload = () => resolve(img.naturalWidth > 0);
        img.onerror = () => resolve(false);
        img.src = src;
      }),
    href,
  );
  assert.equal(loaded, true);
  await page.close();
});
