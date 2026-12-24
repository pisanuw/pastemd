/**
 * test/convert.test.mjs — POST /api/convert/docx: sign-in and the size limit
 * (4,500,000 bytes, the same as static/dashboard.js; R-UP.1-5, and review
 * round 1, RPF2.1-6), and the style map a .docx can carry, which is not read
 * (R3.1-1).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { crc32, makeDocx } from "./docx.mjs";

process.env.JWT_SECRET = "test-jwt-secret-for-tests-only";

const { createToken } = await import("../netlify/functions/lib/jwt.mjs");
const convert = (await import("../netlify/functions/convert.mjs")).default;

const token = createToken({ id: "u1", email: "ann@example.com", name: "Ann" });

function upload(bytes, { signedIn = true } = {}) {
  const form = new FormData();
  form.append(
    "file",
    new File([new Uint8Array(bytes)], "notes.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }),
  );
  return convert(
    new Request("http://localhost:8888/api/convert/docx", {
      method: "POST",
      headers: signedIn ? { cookie: `token=${token}` } : {},
      body: form,
    }),
  );
}

describe("convert.mjs", () => {
  it("needs sign-in", async () => {
    assert.equal((await upload(10, { signedIn: false })).status, 401);
  });

  it("refuses a file of 4,500,001 bytes as too large", async () => {
    const res = await upload(4_500_001);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "File too large (max 4.5 MB)");
  });

  it("takes a file of exactly 4,500,000 bytes past the size check (then mammoth refuses the fake)", async () => {
    const res = await upload(4_500_000);
    assert.equal(res.status, 422);
    assert.match((await res.json()).error, /Could not read the Word document/);
  });
});

describe("convert.mjs: the style map embedded in a .docx is not read", () => {
  const PLAIN = {
    markdown: "Hello __bold__ world\\.\n\n",
    title: "Lab notes",
    imagesStripped: false,
  };
  // If the map were read, the long one would take far longer than this; the
  // escapes one would too on mammoth before 1.12.3. The bound is over 100 times
  // the normal time, so a slow machine does not fail it. The work is
  // synchronous, so a slow run fails only when it ends.
  const BOUND_MS = 5_000;

  async function convertTimed(styleMap) {
    const bytes = makeDocx(styleMap);
    const start = performance.now();
    const res = await upload(bytes);
    const ms = performance.now() - start;
    assert.equal(res.status, 200);
    return { body: await res.json(), ms };
  }

  it("writes a zip whose checksums are right", () => {
    assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  });

  it("converts a plain .docx", async () => {
    assert.deepEqual((await convertTimed()).body, PLAIN);
  });

  it("does not apply a valid embedded map: a Heading 1 stays the title", async () => {
    // Read, this map would make the heading "### Lab notes" and the title empty.
    assert.deepEqual(
      (await convertTimed("p.Heading1 => h3:fresh")).body,
      PLAIN,
    );
  });

  it("is not held up by a long map of unrecognised characters", async () => {
    const { body, ms } = await convertTimed("!".repeat(200_000));
    assert.deepEqual(body, PLAIN);
    assert.ok(ms < BOUND_MS, `took ${Math.round(ms)} ms`);
  });

  it("is not held up by an unterminated string of escapes (GHSA-fp33-4hh4-xjj5)", async () => {
    const { body, ms } = await convertTimed(
      "p[style-name='" + "\\a".repeat(2_000),
    );
    assert.deepEqual(body, PLAIN);
    assert.ok(ms < BOUND_MS, `took ${Math.round(ms)} ms`);
  });
});
