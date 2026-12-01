# Plan: Lightweight Article Comments for Kadali

## Context
Kadali (ಕದಳಿ ವನಿತಾ ಸಮಾಜ) is a small community site running on Astro + Cloudflare Pages advanced-mode Worker (`public/_worker.js`). Heavy pre-approval queues or login-gated widgets (like Giscus) add unnecessary friction for community readers, and third-party comment embeds violate Kadali's no-cookie privacy policy.

This plan adds **instant, cookie-free article comments** on the existing Worker + KV stack, with link filtering, invisible bot protection, Kannada-aware limits/formatting, privacy policy updates, and an emergency admin delete endpoint.

---

## 1. Comment Fields & Reader UX
- **Commenter name (`name`)**: required, 2–60 characters. Remembered in `localStorage` (`kadali-commenter-name`, no cookies) so repeat commenters don't have to retype it.
- **Comment text (`body`)**: required, 2–900 UTF-16 code units (gives Kannada writers ~300–400 visual characters / ~100+ words, since Kannada conjuncts use multiple code units). Plain text only, rendered via `textContent` (prevents XSS) with `whitespace-pre-line break-words`.
- **Timestamp (`at`)**: set by the server (ISO UTC), formatted using Kadali's own `src/i18n/dates.ts` with dual `<span data-kn lang="kn">…</span><span data-en>…</span>` spans so `ಕನ್ನಡ ↔ English` toggling updates immediately (avoiding unreliable mobile WebView `Intl.DateTimeFormat('kn-IN')`).
- **Script handling**: detect Kannada script (`/[\u0C80-\u0CFF]/`) on comment name/body and set `lang="kn"` so Kannada comments use Noto Sans/Serif Kannada with proper line-height even in English UI mode.
- **No email, no login, no cookies.**
- **Placement**: render `<ArticleComments slug={post.id} />` in its own `<div class="mx-auto max-w-3xl px-4 sm:px-6">` **after** the closing `</div>` of `.prose-kadali` (before `<Beads />`) in `src/pages/articles/[...slug].astro` — because `.prose-kadali` is custom CSS where `not-prose` has no effect.
- **Ordering & states**:
  - Form above list, **newest-first** so submitted comments appear immediately without scrolling.
  - Disable submit button while in flight; clear `body` on success while keeping `name`; announce status/errors via `aria-live="polite"`.
  - When `comments.length >= 200`, hide/disable the form up front with a polite bilingual notice.
  - Gate interactive form on `html.js` (no broken form when JS is off) and degrade gracefully on offline PWA or `503 not-configured`.

---

## 2. Spam, Link Filtering & Cloudflare KV Hardening (`public/_worker.js`)
- **Honeypot**: visually hidden off-screen input with an obscure name (e.g. `hp_code`, not `website` so password managers don't autofill it), `autocomplete="off"`, `tabindex="-1"`, `aria-hidden="true"`. If filled, silently return `200` without writing to KV.
- **Link blocking**: reject `name` or `body` containing `http://`, `https://`, `www.`, `mailto:`, `t.me/`, `wa.me/`, or bare domains matching common TLDs (`[a-z0-9-]{2,}\.(?:com|net|org|in|co|io|me|ly|xyz|info|biz|shop|site|online|app|dev|tk|top|click|link)\b`) while allowing common Indian abbreviations like `B.Com` / `M.Com`. Return `400 { ok: false, error: 'links-not-allowed' }` and show a bilingual message (*"ಲಿಂಕ್‌ಗಳನ್ನು ಹಾಕುವಂತಿಲ್ಲ / Links are not allowed in comments"*).
- **Text sanitization**: normalize `\r\n` → `\n`, collapse 3+ consecutive newlines to `\n\n`, trim whitespace. **Preserve `\u200C` (ZWNJ) and `\u200D` (ZWJ)** for Kannada conjunct rendering.
- **Origin & duplicate checks**: verify `Origin` matches `url.origin` on `POST`; reject exact-duplicate `(name, body)` already present in recent comments.
- **Slug hygiene**: normalize slugs to lowercase, reject `..` / leading or trailing `/`, and on the **first** `POST` for a slug not yet in KV, verify the article exists via `env.ASSETS.fetch(new Request(new URL(\`/articles/${slug}/\`, url.origin), { method: 'HEAD' }))` to prevent KV pollution with fake slugs.
- **No post-write KV re-fetch**: `POST /api/comments` returns `{ ok: true, comment, comments }` and the client renders directly from the response (avoids KV's ~60s eventual-consistency stale read).
- **Daily KV write quota**: recommend adding 1 free Cloudflare WAF Rate Limiting rule on `POST /api/comments` (e.g. 5 req/min per IP).
- **Known trade-off**: storing all comments for an article under one `article:<slug>` KV array has a theoretical read-modify-write race on simultaneous posts, which is acceptable for a low-traffic community site (can migrate to Cloudflare D1 later if traffic grows).

---

## 3. Backend API (`public/_worker.js`)
Reuses existing helpers (`json`, `methodNotAllowed`, `readJson` with `maxChars: 4000`, `secretMatches`):
- `GET /api/comments?slug=<slug>` → returns `{ ok: true, comments: [{ id, name, body, at }] }` from `COMMENTS_KV` (`503 not-configured` if unbound).
- `POST /api/comments` → validates `slug`, `name`, `body`, honeypot, origin, link filter, duplicate check, and 200-comment cap; appends `{ id: crypto.randomUUID(), name, body, at }`; returns `{ ok: true, comment, comments }`.
- `DELETE /api/comments?slug=<slug>&id=<id>` → admin-only (`x-comments-key` matching `env.COMMENTS_KEY` via `secretMatches()`). Matches `_worker.js` conventions: `503 not-configured` if `COMMENTS_KEY` missing, bare `404` on wrong key, `503 not-armed` if `COMMENTS_KV` missing. Uses query params instead of a `DELETE` body to avoid proxy stripping.

---

## 4. Privacy Policy & Repo Contract Updates
- **`src/pages/privacy.astro`**: update bilingually (and bump `lastUpdated`) to note that article comments are optional and public (storing only name, comment text, and timestamp in KV — no email or IP), can be removed on request via `contact@kadali.org`, and list `kadali-commenter-name` and `kadali-reactions` alongside the existing `localStorage` keys.
- **`src/i18n/ui.ts`**: narrow `contact.noFormLede` to "no contact form" and add all bilingual comment UI strings under `ui.articles`.
- **`src/i18n/client.ts`**: export `COMMENTER_NAME_KEY` alongside existing storage keys, and widen `[data-ph-en]` selector to include `textarea[data-ph-en]` if placeholders are used on `<textarea>`.

---

## 5. Files to Modify / Create
1. `public/_worker.js` — `/api/comments` (`GET`, `POST`, `DELETE`) + link/slug/sanitization helpers.
2. `src/i18n/ui.ts` — bilingual comment strings + narrowed `contact.noFormLede`.
3. `src/i18n/client.ts` — `COMMENTER_NAME_KEY` export + `<textarea>` placeholder selector fix.
4. `src/components/articles/ArticleComments.astro` — comment list, form, bilingual UI, `localStorage` name persistence, graceful degradation.
5. `src/pages/articles/[...slug].astro` — render `<ArticleComments slug={post.id} />` outside `.prose-kadali`.
6. `src/pages/privacy.astro` — document optional public comments and new `localStorage` keys.

---

## 6. Cloudflare Setup & Verification
- **Build check**: run `npm run build` to verify Astro compilation and zero broken imports.
- **Cloudflare Pages (one-time)**:
  1. Create a KV namespace (e.g. `kadali-comments`) and bind it as **`COMMENTS_KV`**.
  2. Add a secret **`COMMENTS_KEY`** under Environment Variables to enable `DELETE /api/comments`.
  3. Optionally add 1 free WAF Rate Limiting rule on `POST /api/comments` (5 req/min per IP).
  4. Redeploy.
