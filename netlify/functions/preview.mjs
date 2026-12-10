/**
 * preview.mjs — Render markdown to a preview HTML page (auth required, not saved)
 *
 *   POST /api/preview — render {title, content} and return a full HTML page
 */
export const config = { path: "/api/preview" };
import { getUserFromRequest, errorResponse, safeJson, renderMarkdown } from "./utils.mjs";

const MAX_CONTENT_BYTES = 1_000_000;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export default async function handler(req) {
  if (req.method !== "POST") return errorResponse(405, "Method not allowed");

  const user = getUserFromRequest(req);
  if (!user) return errorResponse(401, "Unauthorized");

  const body = await safeJson(req);
  if (body === null) return errorResponse(400, "Invalid JSON");

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const content = typeof body.content === "string" ? body.content : "";

  if (Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) {
    return errorResponse(400, "Content too large (max 1 MB)");
  }

  const sanitizedHtml = renderMarkdown(content || " ");
  const displayTitle = escapeHtml(title || "Untitled");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${displayTitle} — Preview — PasteMD</title>
  <link rel="stylesheet" href="/static/style.css">
  <!-- HintWise icon (platform/brand/hintwise-icon.svg) -->
  <link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%201000%201000'%3E%3Crect%20width='1000'%20height='1000'%20rx='250'%20fill='%23312E81'/%3E%3Cg%20transform='translate%280%201000%29%20scale%281%20-1%29'%3E%3Cpath%20fill='%23FFFFFF'%20d='M557%20253V442Q557%20467%20541%20483Q525%20499%20501%20499Q484%20499%20471%20492Q458%20485%20450%20472Q443%20459%20443%20442L403%20461Q403%20500%20419%20529Q435%20558%20465%20574Q494%20590%20532%20590Q571%20590%20600%20574Q629%20558%20645%20530Q661%20502%20661%20465V253ZM339%20253V747H443V253Z'/%3E%3Cpath%20fill='%23FF7A45'%20d='M750%20893%20L781%20781%20L893%20750%20L781%20719%20L750%20607%20L719%20719%20L607%20750%20L719%20781Z'/%3E%3C/g%3E%3C/svg%3E%0A" />
</head>
<body>
  <header class="site-header">
    <a href="/dashboard.html" class="logo">PasteMD</a>
    <span class="spacer"></span>
    <span class="preview-badge">Preview — not published</span>
  </header>
  <div class="container">
    <div class="post-header">
      <h1>${displayTitle}</h1>
      <p class="post-meta">Draft preview · by ${escapeHtml(user.name)}</p>
    </div>
    <div class="post-body">${sanitizedHtml}</div>
  </div>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
