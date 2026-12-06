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
const server = createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/api/auth/me") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ email: "a@example.com", is_admin: false }));
  }
  if (url === "/api/posts") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ posts: [] }));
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
    assert.equal(
      s.text,
      `Loaded ${ownerText.length.toLocaleString("en-US")} characters from Yasam_Krizleri_-_Bir_Sohbet.md`,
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
  "an unsupported type and a file over the 1 MB post limit print errors before reading",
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
      text: "big.md is too large: 1,000,001 bytes; the limit is 1,000,000 bytes (1 MB).",
      error: true,
    });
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
