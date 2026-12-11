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
  - Composer above list. The list is **threaded** (§9): each top-level comment is a thread with its replies grouped under it, and the newest thread sits on top, so a submitted comment appears immediately without scrolling.
  - Disable submit button while in flight; clear `body` on success while keeping `name`; announce status/errors via `aria-live="polite"`.
  - Slow or failed loads are states too (§9): a "Loading comments…" line after 350 ms, a 15 s timeout, and a **Try again** button on the unavailable notice.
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
- **Daily KV write quota**: recommend adding 1 free Cloudflare WAF Rate Limiting rule on `POST /api/comments` and `POST /api/comment-likes` (§10), e.g. 5 req/min per IP.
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

## 7. Replies (one level)

Replies are plain comments that name a parent; the stored list stays flat — a reply is just a comment carrying one extra field.

- **Data model**: a comment may carry an optional `replyTo`, a string holding the parent comment's id. Top-level comments have **no `replyTo` key at all**, so records stored before this field stay valid and unchanged. Only the parent's **id** is ever stored — never its name.
- **API contract**: `POST /api/comments` accepts an optional `body.replyTo`. When present (not `undefined` and not `''`) it must be a string of at most 100 characters matching the id of a comment **currently stored for that article**; anything else answers `400 { ok: false, error: 'bad-reply-to' }`. The check runs after the stored list has been read and normalised and after the 200-comment cap check. `normalizeComments` keeps `replyTo` only when it is a string ≤ 100 chars, so mangled records degrade to top-level comments. The honeypot's fake 200 carries `replyTo` too, so a bot cannot tell the silent branch from a real accepted comment.
- **Duplicate rule**: the exact-duplicate check compares `(name, body, replyTo ?? '')` over the last 25 comments — supersedes the `(name, body)` rule in §2, so the same words may be posted as replies to two different people.
- **Deletion**: `DELETE` is unchanged; replies keep their `replyTo` (a dangling id is fine). Because a reply never copies the parent's name, deleting a comment removes its author's name everywhere. The UI never repeats the parent's name: a reply simply renders inside its parent's thread (§9). A reply whose parent has been deleted becomes a thread of its own and shows "↳ Replying to a removed comment" (`commentsReplyToGone`), and a stale `replyTo` sent from an open form answers `bad-reply-to`, whose client message invites posting the note as a new comment (`commentsErrReplyGone`).

## 8. Live test page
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

## 9. Comments UI: threads and the in-place composer

Everything here lives in `src/components/articles/ArticleComments.astro` (markup plus one `<script>`). The API and the stored data are exactly as in §3 and §7 — this section is only about how the flat list is shown and answered.

- **Threads, not a flat list.** `groupThreads` groups the stored list: a comment is a *thread root* when it has no `replyTo`, or when its own parent no longer exists; every other comment is a reply of the top-most ancestor it can reach (`rootOf`, guarded by a seen-set so malformed cycles cannot loop). Threads render newest-first; replies render inside their thread, oldest-first, behind a thin left rule — an answer always sits under what it answers. A reply to a reply lands in the same thread, and only the root carries a Reply button (one level).
- **One composer that moves.** The form lives in a home slot under the heading. Reply moves it directly under that thread's conversation, just above its Reply row; the bar renames to "Replying to <name>" with a Cancel button and the submit button says "Post reply". Cancel, Escape (outside IME composition), a successful post, a `bad-reply-to` answer and any re-render return it home — the one exception is the language-toggle rebuild, which keeps a reply in place. A cancelled or failed reply keeps its draft, and Cancel returns keyboard focus to the Reply button that opened the form.
- **After posting**, the new comment carries a turmeric left edge (`kadali-comment-new`), receives focus (`tabindex="-1"`) and is scrolled into view; the status line (`role="status"`) announces it.
- **Identity.** A saved name collapses the name field into a compact row — initials tile, name, Change. Every comment carries the same square initials tile (`kadali-comment-tile`, the first grapheme of the name); it is decorative (`aria-hidden`), the name always follows as text.
- **Composer details.** The character counter appears only from 800 characters and turns red at the 900 limit; the box grows with the text up to 22rem; Ctrl/⌘+Enter posts; Enter in the name field moves to the comment field; an invalid field gets `aria-invalid`, a red border and the explanation in the live region. The note links to the privacy policy.
- **States.** A loading line after 350 ms (`role="status"`), a 15 s request timeout, **Try again** on the unavailable notice, the empty notice, the closed notice at 200 comments (no form, no Reply buttons), the `<noscript>` notice, and a 503 that hides the whole section.
- **Language toggle.** Visible text rides the dual spans; script-set `aria-label`s, `title`s and the list itself are rebuilt by a `MutationObserver` on `html[data-lang]`. A reply being written is kept across that rebuild, and a name being edited is left alone.
- **Timestamps.** `formatIstCompact` (`src/i18n/dates.ts`): on the same IST day only the clock ("ರಾತ್ರಿ 10:38" / "10:38 pm"), otherwise the date ("9 ಡಿಸೆಂಬರ್ 2026" / "9 Dec 2026"). The full IST date-time stays on the element's `title`.
- **Touch and motion.** Reply, Cancel, Change, Try again and Post are at least 44 px tall. The only entrance motion is a short opacity/transform fade on the new comment, switched off under `prefers-reduced-motion`, where the turmeric edge alone marks it.

**Checking it locally** — after `npm run build`, with the `wrangler pages dev` command from §6, open `/articles/comment-test/` and: (1) post a comment, then press Reply on it and post a reply; (2) press Reply, type a line, press Cancel — the draft must survive and focus must return to the Reply button; (3) press Reply again and switch the language — the form must stay under the thread; (4) in DevTools, go Offline and reload, then go back online and press Try again.

## 10. Comment order and likes

- **Order.** Threads render newest-first; the **Newest first / Oldest first** toggle beside the heading reverses them. Replies always stay oldest-first inside their thread. The choice lives in memory only (nothing is stored), and the control appears once an article has two or more threads.
- **Likes.** Every comment — thread roots and replies — carries one **ಮೆಚ್ಚುಗೆ / Like** button with a count. `POST /api/comment-likes` takes `{ slug, id, delta: 1 | -1 }`, requires `Origin === url.origin` (403 `bad-origin` otherwise) and only accepts the id of a comment currently stored for that article (400 `bad-comment`). It keeps one anonymous total per comment in `REACTIONS_KV` under `comments:<slug>` — a separate key from the comments, so a like can never overwrite a comment. Counts never go below 0 (the entry is dropped at 0), and `GET /api/comments` returns them as `likes: { [id]: n }` for the ids still in the list. When `REACTIONS_KV` is not bound the field is absent, the endpoint answers `503 not-configured`, and the UI renders no like buttons.
- **What is stored where.** The server keeps only totals. Which comments *this browser* liked lives in `localStorage` under `kadali-comment-likes` (`{ [slug]: [commentId, …] }`); the privacy policy's "Article comments and reactions" section names it. The UI updates at once and rolls back if the request fails.
- **Known limits.** Like the article reaction bar, nothing on the server ties a like to a person: clearing the browser's storage, another browser or a direct API call can add more. Each toggle is one KV write on the free tier's 1,000-a-day allowance (shared with comment posts), so the rate-limit rule in §2 matters more once likes are on. A like and an unlike racing on the same article can lose one count (read-modify-write on one key) — harmless for a count.

**Checking it locally** — on `/articles/comment-test/`: like a comment and a reply (the heart fills, the count shows), reload (both still liked), like again (the count is gone); switch to *Oldest first* (threads reverse, replies do not) and reload (back to newest).
