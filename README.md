# pastemd

A small "paste-and-share" service for Markdown documents. Users sign in (Google
or magic link), paste or upload Markdown (or a `.docx` file), and get a public
URL to share. Posts can optionally be password-protected.

Built as a static site plus Netlify Functions, with Netlify Blobs for storage.

## Features

- Sign in with Google OAuth or emailed magic link
- Paste Markdown, or upload `.md` / `.docx` (Word → Markdown conversion)
- Server-side Markdown rendering + HTML sanitization
- Optional password protection per post
- Dashboard to view/delete your posts
- Admin view (configured via `ADMIN_EMAILS`)
- Programmatic API access via Bearer token

## Analytics

Every page, server-rendered posts included, loads `/hw-events.js`, except the
draft preview (it opens in a blank tab) and the not-found pages (`404.html` and
post-page's own, which a malformed link such as `//p/<id>` reaches; the mask
below would not cover its id). It is HintWise's first-party analytics script
(claude-built-apps `platform/src/analytics/hw-events.js`, copied unchanged;
`test/analytics.test.mjs` pins its sha256), as app `paste-md`. Visits are
counted for HintWise's own analytics, with no cookie and nothing kept in the
browser: the page's path (ids masked, never the query or hash), how long it was
open, the referring site's host, the host of a link followed out, and the first
few script errors with quoted text taken out. The dashboard also sends
`post_created` (whether the post has a password), `file_imported` (`md` or
`docx`) and `preview_opened`. Never what a visitor types, pastes or uploads.
Nothing is sent under Global Privacy Control or Do Not Track. Events go to
`https://auth.hintwise.org/functions/v1/app-events`, which every CSP's
`connect-src` allows.

The tag carries `data-mask="/p/"`: a post id is 12 random base64url characters,
too plain for the script's id rule, so the mask makes it always send a post's
address as `/p/:id`, never the id.

Visitors read the same on the sign-in page (`index.html`), in the privacy note
under the sign-in card (`#privacy`); `test/analytics.test.mjs` checks that it
names every dashboard event.

Post pages (`netlify/functions/post-page.mjs`) send their own
Content-Security-Policy and security headers, the same as `netlify.toml`'s:
Netlify does not apply `[[headers]]` to a function's response.

## Tech stack

- Static HTML/CSS/JS frontend (no build step)
- Netlify Functions (`netlify/functions/*.mjs`, ES modules)
- Netlify Blobs for users, posts, sessions, login tokens
- JWT sessions in an HttpOnly cookie (`jsonwebtoken`)
- `marked` + `sanitize-html` for Markdown rendering
- `mammoth` for `.docx` → Markdown
- Resend for transactional email (magic links, admin notifications)

## Local development

```bash
npm install
npm run dev          # netlify dev on http://localhost:8888
npm test             # node --test
npm run lint
```

Required env vars (set in Netlify or a local `.env` consumed by `netlify dev`):

| Variable                | Purpose                                        |
| ----------------------- | ---------------------------------------------- |
| `JWT_SECRET`            | Signs all session and API tokens               |
| `GOOGLE_AUTH_VIA`       | `supabase` (default) or `direct` (see below)   |
| `GOOGLE_CLIENT_ID`      | Google OAuth client (`direct` mode only)       |
| `GOOGLE_CLIENT_SECRET`  | Google OAuth client (`direct` mode only)       |
| `SUPABASE_URL`          | Optional; defaults to the shared HintWise project |
| `SUPABASE_ANON_KEY`     | Optional; defaults to that project's public key |
| `RESEND_API_KEY`        | Email delivery (magic links, admin notifs)     |
| `AUTH_FROM_EMAIL`       | From-address for outbound email                |
| `ADMIN_EMAILS`          | Comma-separated admin email allowlist          |
| `APP_URL`               | Public base URL (optional; auto-detected)      |

### Google sign-in

Google sign-in goes through the shared HintWise Supabase project: Supabase
talks to Google, then returns to `/api/auth/supabase/callback` with a code that
PasteMD exchanges (PKCE, verifier in an HttpOnly cookie) for the person's
Google-verified email. PasteMD then signs them in exactly as before: users are
still keyed by email in Netlify Blobs and the session is still PasteMD's own
`token` cookie, so existing accounts and posts are unchanged. Google only knows
Supabase's callback, so a new address for PasteMD needs no Google Cloud change;
Supabase accepts any `https://*.hintwise.org/**` return address.

`GOOGLE_AUTH_VIA=direct` switches back to the original flow (PasteMD's own
Google client and `/api/auth/google/callback`), for rollback or for local
development, where Supabase will not return to `localhost`.

## HTTP API

All endpoints are mounted under `/api/` via redirects in `netlify.toml`.

### Authentication

Two ways to authenticate:

1. **Cookie** — `token=<jwt>` HttpOnly cookie set by the OAuth/magic-link flow
   (used by the dashboard).
2. **Bearer token** — `Authorization: Bearer <jwt>` header (used by scripts).
   Generate one from the dashboard's "API access" card; it is valid for 365
   days and carries your identity.

Both auth methods grant the same permissions — anything you can do in the UI,
you can do via Bearer token.

### Endpoints

| Method | Path                             | Auth     | Description                                  |
| ------ | -------------------------------- | -------- | -------------------------------------------- |
| GET    | `/api/auth/me`                   | required | Return the current user                      |
| POST   | `/api/auth/api-token`            | cookie   | Issue a 365-day Bearer token for the caller  |
| POST   | `/api/auth/logout`               | none     | Clear the session cookie                     |
| GET    | `/api/auth/google/start`         | none     | Begin Google OAuth                           |
| POST   | `/api/auth/magic-link/request`   | none     | Email a one-time sign-in link (rate-limited) |
| GET    | `/api/posts`                     | required | List the caller's own posts                  |
| POST   | `/api/posts`                     | required | Create a new post                            |
| GET    | `/api/posts/:id`                 | none     | Fetch a post (returns metadata if pwd-gated) |
| POST   | `/api/posts/:id/verify`          | none     | Submit password for a protected post         |
| DELETE | `/api/posts/:id`                 | required | Delete a post (owner or admin)               |
| POST   | `/api/preview`                   | none     | Render Markdown to HTML for preview          |
| POST   | `/api/convert/docx`              | none     | Convert an uploaded `.docx` to Markdown      |

### Programmatic posting

After generating a Bearer token from the dashboard:

```bash
curl -X POST https://your-pastemd-host/api/posts \
  -H "Authorization: Bearer $PASTEMD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Release notes",
    "content": "# v1.2\n\n- Fixed X\n- Added Y",
    "password": "optional"
  }'
# → {"id":"abc123","url":"/p/abc123"}
```

The returned `url` is a path; prepend your host to share it
(`https://your-pastemd-host/p/abc123`).

Constraints (same as the web form):

- `title` required, max 200 chars
- `content` required, max 1 MB
- `password` optional; if set, viewers must enter it to read the post

Same endpoint also lists (`GET`) and deletes (`DELETE`) your posts.

## Project layout

```
index.html, post.html, dashboard.html, admin.html   — page shells
hw-events.js                                         — HintWise analytics (unchanged copy)
static/                                              — page scripts + CSS
netlify/functions/
  auth.mjs        — sign-in, sessions, API tokens
  posts.mjs       — post CRUD
  preview.mjs     — server-side Markdown render
  convert.mjs     — .docx → Markdown
  admin.mjs       — admin views
  lib/            — db, env, jwt, email, markdown, posts-store, http, log
test/             — node:test unit tests
```

## Storage layout (Netlify Blobs)

- `users` — keyed by email
- `posts` — keyed by post id; per-user index under `user_posts`
- `login_tokens` — magic link JTI records (single-use)
- `rate_limits` — one key per accepted sign-in link request,
  `email/<hash>/<ms>-<id>` and `ip/<hash>/<ms>-<id>` (HMAC-SHA256 keyed with
  `JWT_SECRET`, never the address or IP), deleted when older than a day
  (`lib/rate-limit.mjs`). Limits: 3 per 15 minutes and 10 per day per address,
  10 per 15 minutes and 50 per day per client IP (IPv6 by /64). Over a limit the
  request gets 429 with `Retry-After`; if the store fails, 503 (fail closed).
