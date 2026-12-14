// The dashboard's file upload in a real browser (Playwright's Chromium), served
// with the site CSP from netlify.toml and the sign-in mocked. Skips, with the
// reason printed, when Playwright or its Chromium is not installed; Playwright
// is not a dependency of this repository.
//
// Chromium opens one picker even when a tap activates the input twice, so the
// first test counts the activations themselves: two in one tap is what made
// WebKit (Safari, every browser on iOS) drop the picked file (CHANGES.md
// 2026-12-06).
// Callbacks passed to page.evaluate run in the page, with its globals.
/* global document, window, getComputedStyle, FileReader, DataTransfer, DragEvent */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

let skip = false;
let browser;
try {
  const { chromium } = createRequire(import.meta.url)("playwright");
  browser = await chromium.launch();
} catch (err) {
  skip = `Playwright's Chromium is not available (${String(err?.message || err).split("\n")[0]})`;
  console.log(`# upload.test.mjs skipped: ${skip}`);
}

// The policy Netlify sends with every static page.
const toml = readFileSync(join(root, "netlify.toml"), "utf8");
const siteCsp = toml.match(
  /for = "\/\*"[\s\S]*?Content-Security-Policy\s*=\s*"([^"]+)"/,
)[1];

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};
// /api/convert/docx answers with whatever the test sets here, once the test
// lets it (a held conversion is how a slow one is made, with no timer).
let convertAnswer = async () => ({
  status: 200,
  body: { markdown: "FROM DOCX", title: "", imagesStripped: false },
});
const defaultConvert = convertAnswer;
const held = () => {
  let release;
  const promise = new Promise((r) => (release = r));
  return { promise, release };
};
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// In the page: flags for when the conversion's fetch has its headers
// (__convertHeaders) and when its body has been read (__convertBody), so a
// test waits for those instead of for time. What the page does next runs in
// the microtasks that follow, before the next check of a condition.
const watchConvert = (page) =>
  page.evaluate(() => {
    const real = window.fetch;
    window.fetch = async (...args) => {
      const res = await real(...args);
      if (String(args[0]).includes("/api/convert/docx")) {
        window.__convertHeaders = true;
        const json = res.json.bind(res);
        res.json = async () => {
          try {
            return await json();
          } finally {
            window.__convertBody = true;
          }
        };
      }
      return res;
    };
  });

const server = createServer(async (req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/api/auth/me") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ email: "a@example.com", is_admin: false }));
  }
  if (url === "/api/posts" && req.method === "POST") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ id: "abc123", url: "/p/abc123" }));
  }
  if (url === "/api/posts") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ posts: [] }));
  }
  if (url === "/api/convert/docx") {
    for await (const chunk of req) void chunk; // read the upload
    const {
      status,
      body,
      type = "application/json",
      holdBody, // a promise: send the headers and one byte, the rest once it settles
    } = await convertAnswer();
    res.statusCode = status;
    res.setHeader("content-type", type);
    const text = typeof body === "string" ? body : JSON.stringify(body);
    if (holdBody) {
      res.write(text.slice(0, 1));
      await holdBody;
      return res.end(text.slice(1));
    }
    return res.end(text);
  }
  if (url === "/hw-events.js") {
    res.setHeader("content-type", "text/javascript");
    return res.end("");
  }
  const file = join(root, url);
  if (!file.startsWith(root) || !existsSync(file) || !TYPES[extname(file)]) {
    res.statusCode = 404;
    return res.end();
  }
  res.setHeader("content-type", TYPES[extname(file)]);
  res.setHeader("content-security-policy", siteCsp);
  res.end(readFileSync(file));
});
if (!skip) await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = () => `http://127.0.0.1:${server.address().port}`;

// A file like the owner's: same name, Turkish text, an emoji, about 17 KB.
const dir = mkdtempSync(join(tmpdir(), "pastemd-upload-"));
const ownerLike = join(dir, "Yasam_Krizleri_-_Bir_Sohbet.md");
const paragraph =
  "Yaşam krizleri üzerine bir sohbet: çıkış yolu, güçlük, değişim ve öğrenme. 🌱\n\n";
const ownerText = `# Yaşam Krizleri\n\n${paragraph.repeat(200)}`;
writeFileSync(ownerLike, ownerText);

after(async () => {
  await browser?.close();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function openDashboard(options = {}) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text()))
      problems.push(`csp: ${m.text()}`);
  });
  await page.goto(`${base()}/dashboard.html`);
  await page.waitForSelector("#user-email:not(:empty)");
  return { page, context, problems };
}

const status = (page) =>
  page.$eval("#file-status", (el) => ({
    text: el.textContent,
    error: el.classList.contains("is-error"),
  }));
const content = (page) => page.$eval("#post-content", (el) => el.value);

async function tapAndPick(page, file) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.tap('label[for="post-file"]'),
  ]);
  await chooser.setFiles(file);
}

test(
  "one tap on the label activates the file input once and opens one picker",
  { skip },
  async () => {
    const { page, context, problems } = await openDashboard({
      hasTouch: true,
      isMobile: true,
    });
    await page.evaluate(() => {
      window.__activations = 0;
      document
        .getElementById("post-file")
        .addEventListener("click", () => window.__activations++);
    });
    let choosers = 0;
    page.on("filechooser", () => choosers++);
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.tap('label[for="post-file"]'),
    ]);
    // A second activation would have run in the same tap, before the picker opened.
    assert.equal(await page.evaluate(() => window.__activations), 1);
    assert.equal(choosers, 1);
    await chooser.setFiles(ownerLike);
    await page.waitForFunction(
      () => document.getElementById("post-content").value.length > 0,
    );
    assert.deepEqual(problems, []);
    await context.close();
  },
);

test(
  "the input is visually hidden, not display:none, and takes keyboard focus",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    const display = await page.$eval(
      "#post-file",
      (el) => getComputedStyle(el).display,
    );
    assert.notEqual(display, "none");
    await page.focus("#post-file");
    assert.equal(
      await page.evaluate(() => document.activeElement.id),
      "post-file",
    );
    await context.close();
  },
);

test(
  "picking a file like the owner's fills the text box, the status and a clean title",
  { skip },
  async () => {
    const { page, context, problems } = await openDashboard({
      hasTouch: true,
      isMobile: true,
    });
    await tapAndPick(page, ownerLike);
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.equal(await content(page), ownerText);
    const s = await status(page);
    assert.equal(s.error, false);
    // Characters as a reader counts them: each of the 200 emojis is one.
    assert.equal(
      s.text,
      `Loaded ${[...ownerText].length.toLocaleString("en-US")} characters from Yasam_Krizleri_-_Bir_Sohbet.md`,
    );
    assert.equal(
      await page.inputValue("#post-title"),
      "Yasam Krizleri Bir Sohbet",
    );
    assert.equal(
      await page.inputValue("#post-file"),
      "",
      "the input is cleared after a pick",
    );
    assert.deepEqual(problems, []);
    await context.close();
  },
);

test("picking the same file twice loads it twice", { skip }, async () => {
  const { page, context } = await openDashboard({
    hasTouch: true,
    isMobile: true,
  });
  await tapAndPick(page, ownerLike);
  await page.waitForFunction(
    () => document.getElementById("post-content").value.length > 0,
  );
  await page.fill("#post-content", "");
  await page.evaluate(() => {
    document.getElementById("file-status").textContent = "";
  });
  await tapAndPick(page, ownerLike);
  await page.waitForFunction(() =>
    /^Loaded/.test(document.getElementById("file-status").textContent),
  );
  assert.equal(await content(page), ownerText);
  await context.close();
});

test(
  "an empty file prints an error and leaves the text box alone",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await page.fill("#post-content", "kept");
    await page.setInputFiles("#post-file", {
      name: "empty.md",
      mimeType: "text/markdown",
      buffer: Buffer.alloc(0),
    });
    await page.waitForFunction(() =>
      document.getElementById("file-status").classList.contains("is-error"),
    );
    assert.deepEqual(await status(page), {
      text: "empty.md is empty (0 bytes). Nothing to load.",
      error: true,
    });
    assert.equal(await content(page), "kept");
    await context.close();
  },
);

test(
  "an unsupported type and a file over the 1 MB post limit print errors",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await page.setInputFiles("#post-file", {
      name: "photo.png",
      mimeType: "image/png",
      buffer: Buffer.from("x"),
    });
    await page.waitForFunction(() =>
      document.getElementById("file-status").classList.contains("is-error"),
    );
    assert.match(
      (await status(page)).text,
      /^photo\.png is not a supported file type \(image\/png\)\. Pick a \.md or \.docx file\.$/,
    );

    // Over the limit once read: refused, and the text box is left alone.
    await page.setInputFiles("#post-file", {
      name: "big.md",
      mimeType: "text/markdown",
      buffer: Buffer.alloc(1_000_001, "a"),
    });
    await page.waitForFunction(() =>
      /^big\.md is too large/.test(
        document.getElementById("file-status").textContent,
      ),
    );
    assert.deepEqual(await status(page), {
      text: "big.md is too large: its text is 1,000,001 bytes in UTF-8; the post limit is 1,000,000 bytes (1 MB).",
      error: true,
    });
    assert.equal(await content(page), "");

    // Too large to fit even as UTF-16: refused before it is read.
    await page.evaluate(() => {
      window.__reads = 0;
      const real = FileReader.prototype.readAsText;
      FileReader.prototype.readAsText = function (...args) {
        window.__reads++;
        return real.apply(this, args);
      };
    });
    await page.setInputFiles("#post-file", {
      name: "huge.md",
      mimeType: "text/markdown",
      buffer: Buffer.alloc(2_000_003, "a"),
    });
    await page.waitForFunction(() =>
      /^huge\.md is too large/.test(
        document.getElementById("file-status").textContent,
      ),
    );
    assert.deepEqual(await status(page), {
      text: "huge.md is too large: 2,000,003 bytes; the post limit is 1,000,000 bytes (1 MB) of text.",
      error: true,
    });
    assert.equal(await page.evaluate(() => window.__reads), 0);
    await context.close();
  },
);

test(
  "R-UP.1-1: text files without a known extension or type are read again; plainly binary ones are not",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    const readable = [
      { name: "README", mimeType: "" },
      { name: "notes.mkd", mimeType: "" },
      { name: "notes.mdown", mimeType: "" },
      { name: "notes.text", mimeType: "" },
      { name: "notes.markdown", mimeType: "text/x-markdown" },
      { name: "notes.csv", mimeType: "text/csv" },
      { name: "notes.md", mimeType: "text/markdown" },
    ];
    for (const { name, mimeType } of readable) {
      await page.fill("#post-content", "");
      await page.setInputFiles("#post-file", {
        name,
        mimeType,
        buffer: Buffer.from(`# ${name}\n`),
      });
      await page.waitForFunction(
        (n) =>
          document.getElementById("file-status").textContent ===
          `Loaded ${n.length + 3} characters from ${n}`,
        name,
      );
      assert.equal(await content(page), `# ${name}\n`, name);
      assert.equal((await status(page)).error, false, name);
    }
    const binary = [
      { name: "doc.pdf", mimeType: "application/pdf" },
      { name: "a.zip", mimeType: "application/zip" },
      { name: "clip.mp4", mimeType: "video/mp4" },
      { name: "old.doc", mimeType: "application/msword" },
      { name: "sheet.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
    ];
    for (const { name, mimeType } of binary) {
      await page.fill("#post-content", "kept");
      await page.setInputFiles("#post-file", {
        name,
        mimeType,
        buffer: Buffer.from("x"),
      });
      await page.waitForFunction(
        (n) =>
          document
            .getElementById("file-status")
            .textContent.startsWith(`${n} is not a supported file type`),
        name,
      );
      assert.equal((await status(page)).error, true, name);
      assert.equal(await content(page), "kept", name);
    }
    await context.close();
  },
);

test(
  "R-UP.1-2: a file not in UTF-8 is loaded with a warning; UTF-16 that fits is read",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    // "Açık" in Windows-1254 (Turkish "ANSI"): ç is 0xE7, ı is 0xFD.
    await page.setInputFiles("#post-file", {
      name: "latin.md",
      mimeType: "text/markdown",
      buffer: Buffer.from([0x41, 0xe7, 0xfd, 0x6b]),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.deepEqual(await status(page), {
      text: "Loaded 4 characters from latin.md. This file does not look like UTF-8 text: some bytes could not be read (shown as \uFFFD) or are NUL characters, as in UTF-16 without a byte-order mark. Save it as UTF-8 and pick it again.",
      error: true,
    });
    assert.equal(await content(page), "A\uFFFD\uFFFDk");

    // 1,000,000 such bytes become 3,000,000 bytes of text: refused, and both said.
    await page.fill("#post-content", "");
    await page.setInputFiles("#post-file", {
      name: "latin-big.md",
      mimeType: "text/markdown",
      buffer: Buffer.alloc(1_000_000, 0xe7),
    });
    await page.waitForFunction(() =>
      /^latin-big\.md is too large/.test(
        document.getElementById("file-status").textContent,
      ),
    );
    assert.deepEqual(await status(page), {
      text: "latin-big.md is too large: its text is 3,000,000 bytes in UTF-8; the post limit is 1,000,000 bytes (1 MB). This file does not look like UTF-8 text: some bytes could not be read (shown as \uFFFD) or are NUL characters, as in UTF-16 without a byte-order mark. Save it as UTF-8 and pick it again.",
      error: true,
    });
    assert.equal(await content(page), "");

    // UTF-16 with a byte-order mark, 1,500,002 bytes: 750,000 characters, fits.
    const text = "ab".repeat(375_000);
    await page.setInputFiles("#post-file", {
      name: "wide.md",
      mimeType: "text/markdown",
      buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.deepEqual(await status(page), {
      text: "Loaded 750,000 characters from wide.md",
      error: false,
    });
    assert.equal((await content(page)).length, 750_000);
    await context.close();
  },
);

test(
  "R-UP.1-3: a slow Word conversion that answers after a later pick changes nothing",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    let release;
    const held = new Promise((r) => (release = r));
    let arrived;
    const converting = new Promise((r) => (arrived = r));
    convertAnswer = async () => {
      arrived();
      await held;
      return {
        status: 200,
        body: { markdown: "FROM DOCX", title: "Docx title", imagesStripped: true },
      };
    };
    // Note when the page's fetch of the conversion has its answer, so the test
    // can wait for that instead of for time. What the page does with it runs
    // in the microtasks that follow, before the next check of the condition.
    await page.evaluate(() => {
      const real = window.fetch;
      window.fetch = async (...args) => {
        const res = await real(...args);
        if (String(args[0]).includes("/api/convert/docx")) {
          await res.clone().text(); // the whole body has arrived
          window.__convertAnswered = true;
        }
        return res;
      };
    });
    try {
      await page.setInputFiles("#post-file", {
        name: "slow.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        buffer: Buffer.from("PK fake docx"),
      });
      await converting;
      assert.equal(
        await page.$eval("#file-converting", (el) => el.classList.contains("hidden")),
        false,
      );
      await page.setInputFiles("#post-file", {
        name: "quick.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("FROM MD"),
      });
      await page.waitForFunction(() =>
        /^Loaded/.test(document.getElementById("file-status").textContent),
      );
      // The later pick hid "Converting…" for the earlier one.
      assert.equal(
        await page.$eval("#file-converting", (el) => el.classList.contains("hidden")),
        true,
      );
      // Let the conversion answer, and wait until the page has read it.
      release();
      await page.waitForFunction(() => window.__convertAnswered === true);
      assert.equal(await content(page), "FROM MD");
      assert.deepEqual(await status(page), {
        text: "Loaded 7 characters from quick.md",
        error: false,
      });
      assert.equal(await page.inputValue("#post-title"), "quick");
      assert.equal(
        await page.$eval("#images-stripped-notice", (el) => el.classList.contains("hidden")),
        true,
      );
    } finally {
      convertAnswer = async () => ({
        status: 200,
        body: { markdown: "FROM DOCX", title: "", imagesStripped: false },
      });
    }

    // The nearest case: a conversion with no later pick still fills the page.
    await page.fill("#post-content", "");
    await page.fill("#post-title", "");
    await page.setInputFiles("#post-file", {
      name: "alone.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: Buffer.from("PK fake docx"),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.equal(await content(page), "FROM DOCX");
    assert.equal(
      await page.$eval("#file-converting", (el) => el.classList.contains("hidden")),
      true,
    );
    await context.close();
  },
);

test(
  "RPF2.1-6: a conversion whose body arrives after a later pick changes nothing",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await watchConvert(page);
    const body = held();
    convertAnswer = async () => ({
      status: 200,
      body: { markdown: "FROM DOCX", title: "Docx", imagesStripped: true },
      holdBody: body.promise,
    });
    try {
      await page.setInputFiles("#post-file", {
        name: "slow.docx",
        mimeType: DOCX_MIME,
        buffer: Buffer.from("PK fake docx"),
      });
      // Past the check after the headers, now waiting for the body.
      await page.waitForFunction(() => window.__convertHeaders === true);
      await page.setInputFiles("#post-file", {
        name: "quick.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("FROM MD"),
      });
      await page.waitForFunction(() =>
        /^Loaded/.test(document.getElementById("file-status").textContent),
      );
      body.release();
      await page.waitForFunction(() => window.__convertBody === true);
      assert.equal(await content(page), "FROM MD");
      assert.equal((await status(page)).text, "Loaded 7 characters from quick.md");
      assert.equal(await page.inputValue("#post-title"), "quick");
      assert.equal(
        await page.$eval("#images-stripped-notice", (el) =>
          el.classList.contains("hidden"),
        ),
        true,
      );
    } finally {
      convertAnswer = defaultConvert;
    }
    await context.close();
  },
);

test(
  "RPF2.1-6: a slow text read that finishes after a later pick changes nothing",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    // Hold the read of slow.md until the test lets it run; note when it ends.
    await page.evaluate(() => {
      const real = FileReader.prototype.readAsText;
      FileReader.prototype.readAsText = function (file, ...rest) {
        if (file.name !== "slow.md") return real.call(this, file, ...rest);
        this.addEventListener("loadend", () => (window.__slowDone = true));
        window.__releaseSlow = () => real.call(this, file, ...rest);
      };
    });
    await page.setInputFiles("#post-file", {
      name: "slow.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("FROM SLOW"),
    });
    await page.waitForFunction(() => typeof window.__releaseSlow === "function");
    await page.setInputFiles("#post-file", {
      name: "quick.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("FROM QUICK"),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    await page.evaluate(() => window.__releaseSlow());
    await page.waitForFunction(() => window.__slowDone === true);
    assert.equal(await content(page), "FROM QUICK");
    assert.equal(
      (await status(page)).text,
      "Loaded 10 characters from quick.md",
    );
    await context.close();
  },
);

test(
  "RPF2.1-5: a conversion that answers after Publish does not refill the cleared form",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await watchConvert(page);
    const answer = held();
    convertAnswer = async () => {
      await answer.promise;
      return {
        status: 200,
        body: { markdown: "FROM DOCX", title: "Docx", imagesStripped: true },
      };
    };
    try {
      await page.setInputFiles("#post-file", {
        name: "slow.docx",
        mimeType: DOCX_MIME,
        buffer: Buffer.from("PK fake docx"),
      });
      await page.fill("#post-title", "Typed");
      await page.fill("#post-content", "typed text");
      await page.click("#post-btn");
      await page.waitForSelector("#success-box:not(.hidden)");
      assert.equal(
        await page.$eval("#file-converting", (el) =>
          el.classList.contains("hidden"),
        ),
        true,
      );
      answer.release();
      await page.waitForFunction(() => window.__convertHeaders === true);
      assert.equal(await content(page), "");
      assert.equal(await page.inputValue("#post-title"), "");
      assert.equal((await status(page)).text, "");
      assert.equal(
        await page.$eval("#images-stripped-notice", (el) =>
          el.classList.contains("hidden"),
        ),
        true,
      );
    } finally {
      convertAnswer = defaultConvert;
    }
    await context.close();
  },
);

test(
  "RPF2.1-4: the post limit counts the text as the box posts it (CRLF as LF)",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    // 1,000,500 bytes with 1,000 CRLF line ends: 999,500 bytes once posted.
    const line = `${"a".repeat(998)}\r\n`;
    const text = line.repeat(1000) + "b".repeat(500);
    assert.equal(Buffer.byteLength(text), 1_000_500);
    await page.setInputFiles("#post-file", {
      name: "crlf.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(text),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.deepEqual(await status(page), {
      text: "Loaded 999,500 characters from crlf.md",
      error: false,
    });
    assert.equal((await content(page)).length, 999_500);
    // The nearest case: the same text with LF line ends and 501 more bytes is over.
    await page.fill("#post-content", "");
    await page.setInputFiles("#post-file", {
      name: "over.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("a".repeat(1_000_001)),
    });
    await page.waitForFunction(() =>
      /^over\.md is too large/.test(
        document.getElementById("file-status").textContent,
      ),
    );
    await context.close();
  },
);

test(
  "RPF2.1-3: a file that is not text does not replace typed text; UTF-16 without a byte-order mark is caught",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await page.fill("#post-content", "my typed draft");
    await page.setInputFiles("#post-file", {
      name: "book.epub",
      mimeType: "application/epub+zip",
      buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x00]),
    });
    await page.waitForFunction(() =>
      document.getElementById("file-status").classList.contains("is-error"),
    );
    assert.deepEqual(await status(page), {
      text: "book.epub was not loaded. This file does not look like UTF-8 text: some bytes could not be read (shown as \uFFFD) or are NUL characters, as in UTF-16 without a byte-order mark. Save it as UTF-8 and pick it again. The text box is unchanged.",
      error: true,
    });
    assert.equal(await content(page), "my typed draft");

    // UTF-16 with no byte-order mark: valid UTF-8, but NUL after every letter.
    await page.fill("#post-content", "");
    await page.setInputFiles("#post-file", {
      name: "wide-nobom.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("Hello world", "utf16le"),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    const s = await status(page);
    assert.equal(s.error, true);
    assert.match(s.text, /^Loaded 22 characters from wide-nobom\.md\. This file does not look like UTF-8 text/);

    // The nearest case: a good file still replaces typed text, as before.
    await page.fill("#post-content", "my typed draft");
    await page.setInputFiles("#post-file", {
      name: "good.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# good"),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.equal(await content(page), "# good");
    await context.close();
  },
);

test(
  "R-UP.1-5: a Word file over 4.5 MB is refused before upload; the platform's 413 reads as too large",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    let uploads = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/api/convert/docx")) uploads++;
    });
    await page.setInputFiles("#post-file", {
      name: "big.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      buffer: Buffer.alloc(4_500_001, 1),
    });
    await page.waitForFunction(() =>
      document.getElementById("file-status").classList.contains("is-error"),
    );
    assert.deepEqual(await status(page), {
      text: "big.docx is too large: 4,500,001 bytes; the limit for a Word document is 4,500,000 bytes (4.5 MB).",
      error: true,
    });
    assert.equal(uploads, 0);

    convertAnswer = async () => ({
      status: 413,
      type: "text/plain",
      body: "Payload Too Large",
    });
    try {
      await page.setInputFiles("#post-file", {
        name: "edge.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        buffer: Buffer.alloc(1000, 1),
      });
      await page.waitForFunction(() =>
        /^edge\.docx:/.test(document.getElementById("file-status").textContent),
      );
      assert.deepEqual(await status(page), {
        text: "edge.docx: The Word document is too large to convert; the limit is 4.5 MB.",
        error: true,
      });
      assert.equal(uploads, 1);
    } finally {
      convertAnswer = async () => ({
        status: 200,
        body: { markdown: "FROM DOCX", title: "", imagesStripped: false },
      });
    }
    await context.close();
  },
);

test(
  "R-UP.1-7: sizes are rounded before the unit is picked",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    const sizes = await page.evaluate(() =>
      [999, 1000, 999_949, 999_950, 999_999, 1_000_000, 4_500_000].map(
        // formatBytes is a global of the page's classic script.
        // eslint-disable-next-line no-undef
        (n) => formatBytes(n),
      ),
    );
    assert.deepEqual(sizes, [
      "999 bytes",
      "1 KB",
      "999.9 KB",
      "1 MB",
      "1 MB",
      "1 MB",
      "4.5 MB",
    ]);
    await context.close();
  },
);

test(
  "R-UP.1-8: after Publish, the images-stripped notice is hidden",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    convertAnswer = async () => ({
      status: 200,
      body: { markdown: "# With pictures", title: "Pictures", imagesStripped: true },
    });
    try {
      await page.setInputFiles("#post-file", {
        name: "pictures.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        buffer: Buffer.from("PK fake docx"),
      });
      await page.waitForFunction(() =>
        /^Loaded/.test(document.getElementById("file-status").textContent),
      );
    } finally {
      convertAnswer = async () => ({
        status: 200,
        body: { markdown: "FROM DOCX", title: "", imagesStripped: false },
      });
    }
    const notice = () =>
      page.$eval("#images-stripped-notice", (el) => el.classList.contains("hidden"));
    assert.equal(await notice(), false);
    await page.click("#post-btn");
    await page.waitForSelector("#success-box:not(.hidden)");
    assert.equal(await notice(), true);
    assert.equal(await content(page), "");
    await context.close();
  },
);

test("a file at exactly the 1 MB limit is read", { skip }, async () => {
  const { page, context } = await openDashboard();
  await page.setInputFiles("#post-file", {
    name: "cap.md",
    mimeType: "text/markdown",
    buffer: Buffer.alloc(1_000_000, "a"),
  });
  await page.waitForFunction(() =>
    /^Loaded/.test(document.getElementById("file-status").textContent),
  );
  assert.equal((await content(page)).length, 1_000_000);
  await context.close();
});

test("a FileReader error prints its name and message", { skip }, async () => {
  const { page, context } = await openDashboard();
  await page.evaluate(() => {
    FileReader.prototype.readAsText = function () {
      setTimeout(() => {
        Object.defineProperty(this, "error", {
          value: new DOMException(
            "The file could not be read.",
            "NotReadableError",
          ),
        });
        this.onerror?.();
      });
    };
  });
  await page.setInputFiles("#post-file", {
    name: "notes.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# hi"),
  });
  await page.waitForFunction(() =>
    document.getElementById("file-status").classList.contains("is-error"),
  );
  assert.equal(
    (await status(page)).text,
    "Could not read notes.md (read error): NotReadableError: The file could not be read.",
  );
  await context.close();
});

test(
  "closing the picker without a file prints a message",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await page.$eval("#post-file", (el) =>
      el.dispatchEvent(new Event("cancel")),
    );
    assert.deepEqual(await status(page), {
      text: "The file picker was closed without a file.",
      error: true,
    });
    await context.close();
  },
);

test(
  "R-UP.1-4: closing the picker after a load is not an error, and the text stays",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await page.setInputFiles("#post-file", {
      name: "notes.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# kept"),
    });
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    await page.$eval("#post-file", (el) =>
      el.dispatchEvent(new Event("cancel")),
    );
    assert.deepEqual(await status(page), {
      text: "The file picker was closed without a file. The text box is unchanged.",
      error: false,
    });
    assert.equal(await content(page), "# kept");
    await context.close();
  },
);

test(
  "a file dropped onto the text box is read through the same path",
  { skip },
  async () => {
    const { page, context, problems } = await openDashboard();
    const dropped = await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(["# Dropped\n\nçğıöşü"], "dropped_-_notes.md", {
          type: "text/markdown",
        }),
      );
      const box = document.getElementById("post-content");
      box.dispatchEvent(
        new DragEvent("dragover", {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
      const drop = new DragEvent("drop", {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true,
      });
      box.dispatchEvent(drop);
      return drop.defaultPrevented;
    });
    assert.equal(dropped, true);
    await page.waitForFunction(() =>
      /^Loaded/.test(document.getElementById("file-status").textContent),
    );
    assert.equal(await content(page), "# Dropped\n\nçğıöşü");
    assert.equal(await page.inputValue("#post-title"), "dropped notes");

    // An empty dropped file gets the same error as a picked one.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([], "empty.md", { type: "text/markdown" }));
      document
        .getElementById("post-content")
        .dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
    });
    assert.deepEqual(await status(page), {
      text: "empty.md is empty (0 bytes). Nothing to load.",
      error: true,
    });
    assert.deepEqual(problems, []);
    await context.close();
  },
);

test(
  "a thrown script error and an unhandled rejection print in #post-alert",
  { skip },
  async () => {
    const { page, context } = await openDashboard();
    await page.evaluate(() =>
      setTimeout(() => {
        throw new Error("boom from a test");
      }),
    );
    await page.waitForFunction(() =>
      /boom from a test/.test(
        document.getElementById("post-alert").textContent,
      ),
    );
    const alert = await page.$eval("#post-alert", (el) => ({
      text: el.textContent,
      hidden: el.classList.contains("hidden"),
      visible: el.offsetParent !== null,
    }));
    assert.match(
      alert.text,
      /^Something went wrong on this page: (Uncaught )?Error: boom from a test/,
    );
    assert.equal(alert.hidden, false);
    assert.equal(alert.visible, true);

    await page.evaluate(() => {
      Promise.reject(new Error("rejected in a test"));
    });
    await page.waitForFunction(() =>
      /rejected in a test/.test(
        document.getElementById("post-alert").textContent,
      ),
    );
    assert.equal(
      await page.textContent("#post-alert"),
      "Something went wrong on this page: rejected in a test",
    );
    await context.close();
  },
);
