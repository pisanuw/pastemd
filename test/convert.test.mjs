/**
 * test/convert.test.mjs — POST /api/convert/docx: sign-in and the size limit
 * (4,500,000 bytes, the same as static/dashboard.js; R-UP.1-5, and review
 * round 1, RPF2.1-6).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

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
