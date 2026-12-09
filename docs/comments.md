# Plan: Lightweight Article Comments for Kadali

## Context
Kadali (ಕದಳಿ ವನಿತಾ ಸಮಾಜ) is a small community site running on Astro + Cloudflare Pages advanced-mode Worker (`public/_worker.js`). Heavy pre-approval queues or login-gated widgets (like Giscus) add unnecessary friction for community readers, and third-party comment embeds violate Kadali's no-cookie privacy policy.

This plan adds **instant, cookie-free article comments** on the existing Worker + KV stack, with link filtering, invisible bot protection, Kannada-aware limits/formatting, privacy policy updates, and an emergency admin delete endpoint.

---

## 1. Comment Fields & Reader UX
- **Commenter name (`name`)**: required, 2–60 characters. Remembered in `localStorage` (`kadali-commenter-name`, no cookies) so repeat commenters don't have to retype it.
- **Comment text (`body`)**: required, 2–900 UTF-16 code units (gives Kannada writers ~300–400 visual characters / ~100+ words, since Kannada conjuncts use multiple code units). Plain text only, rendered via `textContent` (prevents XSS) with `whitespace-pre-line break-words`.
- **Timestamp (`at`)**: set by the server (ISO UTC), formatted in IST using a `formatIstDateTime(date: Date): Bi` helper in `src/i18n/dates.ts` (built from `istInstant` + `istTimeRange`, NOT UTC `formatDate()`) with dual `<span data-kn lang="kn">…</span><span data-en>…</span>` spans so `ಕನ್ನಡ ↔ English` toggling updates immediately (avoiding unreliable mobile WebView `Intl.DateTimeFormat('kn-IN')`).
- **Script handling**: detect Kannada script (`/[\u0C80-\u0CFF]/`) on comment name/body and set `lang="kn"` so Kannada comments use Noto Sans/Serif Kannada with proper line-height even in English UI mode.
- **No email, no login, no cookies.**
- **Placement**: render `<ArticleComments slug={post.id} />` in its own `<div class="mx-auto max-w-3xl px-4 sm:px-6">` **after** the closing `</div>` of `.prose-kadali` (before `<Beads />`) in `src/pages/articles/[...slug].astro` — because `.prose-kadali` is custom CSS where `not-prose` has no effect.
- **Ordering & states**:
  - Form above list, **newest-first** so submitted comments appear immediately without scrolling.
  - Disable submit button while in flight; clear `body` on success while keeping `name`; announce status/errors via `aria-live="polite"`.
  - When `comments.length >= 200`, hide/disable the form up front with a polite bilingual notice.
  - Do NOT gate on `html.js` (`html.js` is only set in `index.astro` and `launch.astro`, not `BaseLayout.astro` or `[...slug].astro`). Instead, start the interactive form container with `hidden` in HTML and remove `hidden` in `ArticleComments.astro`'s `<script>` only after `GET /api/comments` succeeds and `comments.length < 200` — cleanly covering no-JS, offline PWA, and `503 not-configured`.

---

## 2. Spam, Link Filtering & Cloudflare KV Hardening (`public/_worker.js`)
- **Honeypot**: visually hidden off-screen input with an obscure name (e.g. `hp_code`, not `website` so password managers don't autofill it), `autocomplete="off"`, `tabindex="-1"`, `aria-hidden="true"` (NOT `type="hidden"`). If filled, silently return `200` with the same JSON shape `{ ok: true, comment: { id, name, body, at }, comments }` without writing to KV so the response is indistinguishable.
- **Link blocking**: reject `name` or `body` containing `http://`, `https://`, `www.`, `mailto:`, `t.me/`, `wa.me/`, or bare domains using split regexes:
  - Case-insensitive for unmistakable TLDs (`com|net|org|xyz|info|biz|shop|site|online|app|dev|tk|top|click|link`) requiring ≥2 characters before the dot (`(?<![a-z0-9])[a-z0-9-]{2,}\.(?:...)`) so Indian abbreviations like `B.Com` / `M.Com` stay allowed.
  - Lowercase-only on the TLD (no `/i`) for English-word-colliding TLDs (`in|co|io|me|ly`) so typos like `"Very nice.In Kannada..."` or `"Thank you.Me too"` do not false-positive while `example.in` and `bit.ly/abc` are blocked.
  Return `400 { ok: false, error: 'links-not-allowed' }` and show a bilingual message (*"ಪ್ರತಿಕ್ರಿಯೆಯಲ್ಲಿ ಲಿಂಕ್‌ಗಳನ್ನು ಹಾಕುವಂತಿಲ್ಲ / Links are not allowed in comments"*).
- **Text sanitization**: normalize `\r\n` / `\r` → `\n`, collapse 3+ consecutive newlines to `\n\n`, strip dangerous control characters (`\x00-\x08\x0B\x0C\x0E-\x1F\x7F`), and trim whitespace. **Preserve `\u200C` (ZWNJ) and `\u200D` (ZWJ)** for Kannada conjunct rendering.
- **Origin & duplicate checks**: on `POST`, require `Origin` and verify `origin === url.origin` (`!origin || origin !== url.origin` is rejected). Do **not** require `Origin` on `DELETE` so admin `curl` works cleanly. Reject exact-duplicate `(name, body)` already present in recent comments (`409 { ok: false, error: 'duplicate-comment' }`).
- **Slug hygiene**: normalize slugs (`trim().toLowerCase()`) and reject `..` or leading/trailing `/` consistently across `GET`, `POST`, and `DELETE`. On the **first** `POST` for a slug not yet in KV, verify the article exists via `env.ASSETS.fetch` by checking `/articles/${slug}/index.html` with `HEAD` (accepting `res.ok`, or `/articles/${slug}` accepting `200`/`308`) — Cloudflare Pages `ASSETS` can return `308` on `/articles/${slug}/` — preventing KV pollution with fake slugs.
- **No post-write KV re-fetch**: `POST /api/comments` returns `{ ok: true, comment, comments }` and the client renders directly from the response (avoids KV's ~60s eventual-consistency stale read).
- **Daily KV write quota**: recommend adding 1 free Cloudflare WAF Rate Limiting rule on `POST /api/comments` (e.g. 5 req/min per IP).
- **Known trade-off**: storing all comments for an article under one `article:<slug>` KV array has a theoretical read-modify-write race on simultaneous posts, which is acceptable for a low-traffic community site (can migrate to Cloudflare D1 later if traffic grows).

---

## 3. Backend API (`public/_worker.js`)
Reuses existing helpers (`json`, `methodNotAllowed`, `readJson` with `maxChars: 4000`, `secretMatches`):
- `GET /api/comments?slug=<slug>` → normalizes and validates `slug`, returns `{ ok: true, comments: [{ id, name, body, at }] }` from `COMMENTS_KV` (`503 not-configured` if unbound).
- `POST /api/comments` → validates `Origin === url.origin`, normalizes `slug`, checks honeypot (silent `200` with `{ ok: true, comment, comments }` without KV write), validates `name`, `body`, link filter, article existence on first write, duplicate check, and 200-comment cap; appends `{ id: crypto.randomUUID(), name, body, at }`; returns `{ ok: true, comment, comments }`.
- `DELETE /api/comments?slug=<slug>&id=<id>` → admin-only (`x-comments-key` matching `env.COMMENTS_KEY` via `secretMatches()`, no `Origin` requirement so `curl` works cleanly). Matches `_worker.js` conventions: `503 not-configured` if `COMMENTS_KEY` missing, bare `404` on wrong key, `503 not-armed` if `COMMENTS_KV` missing. Uses query params instead of a `DELETE` body to avoid proxy stripping.

---

## 4. Privacy Policy & Repo Contract Updates
- **`src/pages/privacy.astro`**: update bilingually (and bump `lastUpdated`) to note that article comments are optional and public (storing only name, comment text, and timestamp in KV — no email or IP), can be removed on request via `contact@kadali.org`, and list `kadali-commenter-name` and `kadali-reactions` alongside the existing `localStorage` keys.
- **`src/i18n/ui.ts`**: narrow both `contact.noFormTitle` and `contact.noFormLede` ("no forms" → "no contact form") and add all bilingual comment UI strings under `ui.articles`.
- **`src/i18n/client.ts`**: export `COMMENTER_NAME_KEY` alongside existing storage keys, and widen `[data-ph-en]` selector to include `HTMLTextAreaElement` so placeholders on `<textarea>` toggle cleanly.
- **`src/i18n/dates.ts`**: add `formatIstDateTime(date: Date): Bi` built from `istInstant` + `istTimeRange` for IST comment timestamps.

---

## 5. Files to Modify / Create
1. `public/_worker.js` — `/api/comments` (`GET`, `POST`, `DELETE`) + link/slug/sanitization helpers.
2. `src/i18n/dates.ts` — `formatIstDateTime(date: Date): Bi` helper for IST comment timestamps.
3. `src/i18n/ui.ts` — bilingual comment strings + narrowed `contact.noFormTitle` / `contact.noFormLede`.
4. `src/i18n/client.ts` — `COMMENTER_NAME_KEY` export + `<textarea>` placeholder selector fix.
5. `src/components/articles/ArticleComments.astro` — comment list, form, bilingual UI, `localStorage` name persistence, graceful degradation.
6. `src/pages/articles/[...slug].astro` — render `<ArticleComments slug={post.id} />` outside `.prose-kadali`.
7. `src/pages/privacy.astro` — document optional public comments and new `localStorage` keys.

---

## 6. Cloudflare Setup & Verification
- **Build & local Worker check**: run `npm run build` to verify Astro compilation and zero broken imports, then verify `/api/comments` against `dist/` with a local KV namespace:
  ```sh
  npm run build
  npx wrangler pages dev dist --kv COMMENTS_KV --binding "COMMENTS_KEY=test-local-key" --port 8789
  ```
- **Cloudflare Pages (one-time)**:
  1. **KV namespace**: create `kadali-comments` in the `KadaliVanitaSamaja` account (`wrangler kv namespace create kadali-comments`) and bind it in `wrangler.toml` under `[[kv_namespaces]]` with `binding = "COMMENTS_KV"` and its namespace `id`.
  2. **Admin secret**: generate a random hex key and set **`COMMENTS_KEY`** on the Pages production environment (never put it in `wrangler.toml`):
     ```sh
     wrangler pages secret put COMMENTS_KEY --project-name kadali
     ```
     Used as the `x-comments-key` header on `DELETE /api/comments?slug=<slug>&id=<id>`.
  3. **Optional WAF rate limit**: add 1 free Cloudflare WAF Rate Limiting rule on `POST /api/comments` (e.g. 5 req/min per IP) in the Cloudflare Zone dashboard (**Security → WAF → Rate limiting rules**).
  4. **Deploy**: push to `main` (or run the GitHub Actions workflow) so the updated `wrangler.toml` binding and `_worker.js` go live.

---

## 7. Live test page
- **Production URL**: https://kadali.org/articles/comment-test — an unlisted page for trying the comment form and the reaction buttons without touching real articles.
- **Not a CMS entry**: it is a standalone page (`src/pages/articles/comment-test.astro`), deliberately outside the `articles` content collection, so it can never appear in `/articles`, the homepage rail, or related writings. Nothing lives under `src/content/`.
- **Kept out of discovery**: excluded from the sitemap via the `filter` in `astro.config.mjs`, `Disallow: /articles/comment-test/` in `public/robots.txt`, and `<meta name="robots" content="noindex, nofollow">` via the `noindex` prop on `BaseLayout`/`Seo`.
- **Worker existence check**: because it is a real static file at `/articles/comment-test/index.html`, the Worker's first-write `HEAD` check (§2) passes and `comment-test` can receive comments like any real article.
- **Storage**: its comments live under the KV key `article:comment-test` in `COMMENTS_KV`; its reaction counts under the same key in `REACTIONS_KV` (binding `REACTIONS_KV`, namespace `kadali-reactions`, id `d97f6760925f46fbb0573e001d26833d`; the binding lives in `wrangler.toml`).
- **Retiring the page**: delete `src/pages/articles/comment-test.astro`, the sitemap filter clause, and the `robots.txt` line, then redeploy. Optionally delete the two KV keys (`--remote` is what makes Wrangler touch the real namespaces instead of its local copy):
  ```sh
  wrangler kv key delete "article:comment-test" --namespace-id af12d0b0b9e84cdcac64228f5b4db773 --remote
  wrangler kv key delete "article:comment-test" --namespace-id d97f6760925f46fbb0573e001d26833d --remote
  ```
