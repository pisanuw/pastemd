# CHANGES

2026-04-30 [code] added optional post password: hashed with scrypt, stored in post blob, admins emailed plaintext on creation
2026-04-30 [code] GET /api/posts/:id returns passwordRequired:true (no content) when post has password set
2026-04-30 [code] added POST /api/posts/:id/verify endpoint for password-protected posts; password re-entered each visit
2026-04-30 [code] added inline password prompt to post.html/post.js; no page redirect on password challenge
2026-04-30 [code] added optional password field to dashboard new-post form; password cannot be changed after creation
2026-04-30 [code] added POST /api/preview endpoint: renders markdown server-side and returns full HTML page for author preview
2026-04-30 [code] added Preview in new tab button to dashboard; opens blank tab then writes server-rendered HTML into it
2026-04-30 [scope] preview uses same renderMarkdown pipeline as published posts, ensuring WYSIWYG fidelity
2026-05-02 [code] added POST /api/convert/docx endpoint using mammoth; converts .docx to markdown, strips images, extracts title from docx metadata or first heading
2026-05-02 [code] extended dashboard file upload to accept .docx; conversion result populates title and textarea for edit-then-publish flow
2026-05-02 [code] Admin button removed from static HTML; injected into DOM dynamically only for admin users
2026-06-05 [decision] hard-coded pisan@uw.edu and yusuf.pisan@gmail.com as permanent superadmins in env.mjs; ADMIN_EMAILS env var still additive
2026-06-05 [code] added post-views Blobs store; incremented fire-and-forget on public GET and successful password verify in posts.mjs
2026-06-05 [code] admin GET /api/admin/posts now batch-fetches view counts and merges as views field on each post
2026-06-05 [code] admin table shows Views column (right-aligned, tabular numerals) and lock badge on password-protected posts
2026-06-05 [decision] SSR for /p/:id: post-page.mjs function renders full HTML so non-JS clients (AI agents, curl) see content
2026-06-05 [code] added post-page.mjs; /p/* redirect changed from post.html to function; OG meta tags included
2026-06-05 [code] post.js skips initial fetch when body has data-ssr-rendered; password form listener uses optional chaining

2026-11-09 [decision] Google sign-in moves to the shared HintWise Supabase project (owner): Google sees only Supabase's callback, so new addresses need no Google Cloud change.
2026-11-09 [code] google/start redirects to Supabase /authorize with PKCE; new /api/auth/supabase/callback exchanges the code, accepts only a Google-verified email, signs in by email as before.
2026-11-09 [code] GOOGLE_AUTH_VIA=direct keeps the old Google client flow for rollback and local dev; netlify.toml sends paste-md.netlify.app to paste-md.hintwise.org.

2026-11-10 [code] Sign-in buttons follow Google's branding guidelines: Google's G (sha256-checked), light theme, 40px pill; magic-link button no longer more prominent.
2026-11-10 [code] Shared HintWise footer on every page (6 static pages and server-rendered posts): footerHtml('paste-md') from claude-built-apps scripts/site-footer.mjs, sha256-checked; owner's yes.
2026-11-11 [code] Footer copy updated to the HintWise icon version (claude-built-apps 2e17481).
2026-11-11 [code] Footer was unstyled (left-aligned) on every page: the CSP style-src 'self' blocked its inline style. CSP now allows that one style by sha256 hash; test keeps them in step.
2026-11-11 [code] HintWise icon as favicon on every page (static and server-rendered); ships on the next deploy.
2026-11-17 [code] HintWise first-party analytics (owner: add, do not deploy; branch analytics): hw-events.js copied unchanged and sha256-checked, its tag in <head> of the 6 static pages as paste-md, every CSP connect-src allows https://auth.hintwise.org.
2026-11-17 [code] Dashboard events post_created {protected}, file_imported {kind}, preview_opened; never content, titles or ids.
2026-11-17 [decision] /p/:id pages carry no analytics tag for now: post ids (12 base64url chars) are masked as :id only about 4 in 10 times, so most paths would carry the id. Owner decides.
2026-11-17 [code] hw-events.js updated to the platform copy with data-mask (sha256 d2833162); every tag carries data-mask="/p/" and /p/:id pages now load it too, so a post's path is always sent as /p/:id, never the id.
2026-11-19 [code] Security updates in production dependencies (npm audit fix, lockfile only): @xmldom/xmldom 0.8.13 -> 0.8.15 under mammoth; sanitize-html 2.17.5 -> 2.18.2 with postcss 8.5.33, nanoid 3.3.20, source-map-js 1.2.3, htmlparser2 12; prod audit 4 high + 1 moderate -> 0.
2026-11-19 [code] Correction to the line above (never merged): only the four high-advisory packages update: @xmldom/xmldom 0.8.15 under mammoth, postcss 8.5.33, nanoid 3.3.20, source-map-js 1.2.3.
2026-11-19 [decision] sanitize-html stays 2.17.5 (2.18 needs Node 20.19+ or 22.12+ for functions); 1 moderate advisory open until the runtime moves. Malformed .docx XML (end tag + junk) now gets 422.
2026-11-23 [code] Branch analytics brought up to date with main as analytics-on-main (owner: "Merge all the apps"); merging deploys it; origin https://paste-md.hintwise.org already registered (shared/0016).
2026-11-23 [code] Privacy note on the sign-in page (index.html #privacy, class privacy-note in style.css, no inline style): what the analytics sends, /p/:id never the post code, no content, no cookie, DNT/GPC; test checks it names every dashboard event.
2026-11-23 [code] 404.html loads no analytics: a mistyped post link (/P/<id>, //p/<id>) would send the raw id there, past data-mask="/p/" (review of PR #5)

2026-11-17 [code] CSP fix (owner: "Fix it"; branch csp-fix, not deployed): every style="" attribute moved to classes in static/style.css, since style-src has no unsafe-inline and the browser dropped them all; the two inside Google's G (sha256-checked asset) are allowed by hash in style-src-attr with unsafe-hashes.
2026-11-17 [code] email-sent.html's inline script moved to static/email-sent.js: script-src 'self' blocked it, so the page never showed the address. test/csp.test.mjs checks no style attributes, no inline scripts and the address.
2026-11-26 [code] The two 2026-11-17 csp-fix lines above arrive here: branch csp-fix (1cb58a5, never merged) cherry-picked onto main as fix/paste-md-followups, its CSP keeping connect-src https://auth.hintwise.org and its CSS beside the privacy note from #5; csp-fix itself is left as it was.
2026-11-26 [code] Correction to the 2026-11-23 line "404.html loads no analytics: a mistyped post link (/P/<id>, //p/<id>) ...": //p/<id> does not reach 404.html; it and /p//<id> reach post-page.mjs's not-found page, which still loaded the tag. shell() now takes { analytics: false }, and both not-found responses use it (test/post-page.test.mjs); their message, never filled in before, now shows without JavaScript.
2026-11-26 [code] Post pages (/p/<id>, found or not) had no CSP or security headers: Netlify does not apply [[headers]] to function responses. post-page.mjs ct() now sends the /* headers and the /p/* CSP from netlify.toml; test/post-page.test.mjs checks them on 200 and 404 against netlify.toml.
2026-11-26 [code] test/csp.test.mjs finds every *.html page and static/*.js script on disk (and pins the list), and also checks the post-page not-found pages for //p/<id>, /p//<id> and /p/, so the pages and tag from #5 and any new page stay under the CSP checks.
2026-11-26 [code] npm run lint runs again: eslint.config.js (ESLint 9 flat config, @eslint/js recommended; browser globals for static/*.js, Node for netlify/ and test/; hw-events.js ignored); 5 unused names removed (3 handler context params, getEnv import, after import), 0 errors. hw-events.js in .prettierignore; 30 files still fail format:check, left for their own fix.
2026-11-26 [doc] README Analytics: the not-found pages load no tag, and post pages send their own CSP and security headers.
2026-11-26 [note] No privacy link on post pages yet (inbox 2026-11-23-analytics-followups, item 6): the note is index.html#privacy, and index.js sends a signed-in visitor straight to /dashboard.html, so a link there would not show it to them; it needs index.js to stay for #privacy, or the note on its own page.
2026-12-03 [code] Rate limit on POST /api/auth/magic-link/request, before any login token or email: per address 3/15 min and 10/day, per client IP 10/15 min and 50/day (IPv6 by /64), in Blobs store rate_limits keyed by HMAC, never the address; 429 with Retry-After and a message the sign-in page shows; Blobs failure fails closed (503); test/rate-limit.test.mjs.
2026-12-03 [code] Sign-in link limits, round 2: IPv6 also counted by /48 (30/15 min, 150/day); site-wide ceiling of 100/hour and 300/day (503, email sign-in paused, Google still works; trade-off: a flood can pause email sign-in for everyone for up to the window); earliest keys win after a 1.5 s settle, so parallel requests fill free slots and never exceed a limit; a link not sent for a reason on our side is not counted; +tag and Gmail dot aliases count as one address; no client IP skips the IP buckets; hex IPv4-mapped addresses parsed; no JWT_SECRET fails closed; a non-string name is ignored; the page needs success before the email-sent page.
2026-12-03 [code] hw-events.js updated to the platform copy from claude-built-apps PR #47 (head b2dce6d, sha256 60a5d0f1, was d2833162): the path is made canonical before the mask (runs of / become one, %70 is p, from an encoded slash on is :id) and masks match in any letter case, so //p/<id>, /P/<id> and /%70/<id> are sent as /p/:id; pin updated in test/analytics.test.mjs, which now also runs the script on those forms; the not-found pages still load no tag (a second guard).
2026-12-03 [code] Sign-in link limits, after review round 2: a request takes its key timestamp just before its writes (after the first listing), so the 1.25 s deadline covers the writes only; any Resend 4xx (422, 429, 403) stays counted, only a failed token write, a network error, a Resend 5xx or no key give the request back, so calls to Resend stay bounded; the page treats a JSON body of null as a failure; parallel tests run with the ordering guarantee on, one at production timing with store calls of up to 300 ms.
