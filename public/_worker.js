/*
 * Kadali launch gate + push subscriptions — Cloudflare Pages advanced-mode
 * Worker.
 *
 * public/_worker.js is copied verbatim into dist/ by the Astro build; its
 * presence switches the Pages project into "advanced mode", so every request
 * that public/_routes.json does NOT exclude enters here, and static files
 * are reached only through env.ASSETS.fetch(). The _routes.json exclusions
 * (assets, images, icons, the CMS) stay on the free static path and never
 * invoke this Worker.
 *
 * The ceremony contract:
 *
 *   LAUNCH_KV binding missing        → fail OPEN, the site behaves exactly
 *                                      as before (arming = bind KV, redeploy)
 *   KV "launched" is not "open"      → curtain: every page serves
 *                                      /opening-soon.html as a 503 that
 *                                      nothing may cache; robots.txt becomes
 *                                      "Disallow: /" so crawlers stay out
 *   KV "launched" = "open"           → the site, untouched
 *
 * The guest's button on /launch POSTs /api/launch with the secret in the
 * x-launch-key header; the flag flips in KV and every curtain page (polling
 * /api/launch-status) opens itself within seconds. Fail-open is the
 * load-bearing decision: the gate must never be able to take the live site
 * down. Setup and the ceremony runbook: docs/launch-gate.md.
 *
 * The push API (/api/push/*) rides alongside the gate. Browsers POST their
 * push subscription into PUSH_KV (subscribe / unsubscribe, no secret needed
 * — a subscription address is anonymous and user-issued); the sending side
 * (GitHub Actions after each deploy, scripts/notify.mjs) lists and prunes
 * with the x-push-key secret. Its failure mode is inert: with no PUSH_KV or
 * no PUSH_KEY the endpoints answer 503 and the site carries on unchanged.
 * Runbook: docs/push-notifications.md.
 */

const KV_KEY = 'launched';
const CURTAIN = '/opening-soon.html';
const NO_STORE = 'no-store';

/* Push API limits: KV metadata (which carries the subscription for cheap
 * listing) must stay under 1024 bytes; the free plan allows ~50 subrequests
 * per invocation, hence the 40-endpoint prune chunk. */
const SUB_MAX_BYTES = 900;
const SUB_LIST_CAP = 500;
const PRUNE_CHUNK = 40;

const REACTION_KINDS = ['love', 'clap', 'namaste'];
const SLUG_RE = /^[a-z0-9][a-z0-9._/-]{0,120}$/i;

const COMMENTS_MAX = 200;
const COMMENT_NAME_MIN = 2;
const COMMENT_NAME_MAX = 60;
const COMMENT_BODY_MIN = 2;
const COMMENT_BODY_MAX = 900;
const COMMENT_SLUG_RE = /^[a-z0-9][a-z0-9._/-]{0,120}$/;
/* Strip dangerous control characters while preserving \t, \n, and Kannada
 * ZWNJ (\u200C) / ZWJ (\u200D). */
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const EXPLICIT_LINK_RE = /(?:https?:\/\/|www\.|mailto:|\bt\.me\/|\bwa\.me\/)/i;
/* Unmistakable TLDs: case-insensitive, ≥2 chars before dot (allows B.Com / M.Com). */
const BARE_DOMAIN_CI_RE =
  /(?<![a-z0-9])[a-z0-9-]{2,}\.(?:com|net|org|xyz|info|biz|shop|site|online|app|dev|tk|top|click|link)\b/i;
/* English-word-colliding TLDs: lowercase TLD only so typos like
 * "Very nice.In Kannada..." or "Thank you.Me too" don't false-positive. */
const BARE_DOMAIN_LC_RE =
  /(?<![a-zA-Z0-9])[a-zA-Z0-9-]{2,}\.(?:in|co|io|me|ly)\b/;

function normalizeCommentSlug(raw) {
  if (typeof raw !== 'string') return null;
  const slug = raw.trim().toLowerCase();
  if (!COMMENT_SLUG_RE.test(slug)) return null;
  if (slug.includes('..') || slug.endsWith('/') || slug.includes('//')) return null;
  return slug;
}

function sanitizeCommentText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function sanitizeCommentName(raw) {
  return sanitizeCommentText(raw)
    .replace(/[\n\t ]+/g, ' ')
    .trim();
}

function containsLink(text) {
  return (
    EXPLICIT_LINK_RE.test(text) ||
    BARE_DOMAIN_CI_RE.test(text) ||
    BARE_DOMAIN_LC_RE.test(text)
  );
}

function normalizeComments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === 'object' &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.body === 'string' &&
      typeof item.at === 'string'
    ) {
      const comment = { id: item.id, name: item.name, body: item.body, at: item.at };
      // A reply names its parent by id; keep it only in the valid shape, so
      // mangled records degrade to ordinary top-level comments.
      if (typeof item.replyTo === 'string' && item.replyTo.length <= 100) {
        comment.replyTo = item.replyTo;
      }
      out.push(comment);
    }
  }
  return out;
}

/**
 * Verify a static article page exists on first KV write so fake slugs cannot
 * pollute COMMENTS_KV. Cloudflare Pages ASSETS can return 308 on /articles/slug/,
 * so check /articles/<slug>/index.html first, then /articles/<slug>.
 */
async function articleExists(env, url, slug) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') return false;
  try {
    const indexRes = await env.ASSETS.fetch(
      new Request(new URL(`/articles/${slug}/index.html`, url.origin), { method: 'HEAD' }),
    );
    if (indexRes.ok) return true;
    const pageRes = await env.ASSETS.fetch(
      new Request(new URL(`/articles/${slug}`, url.origin), { method: 'HEAD' }),
    );
    return pageRes.status === 200 || pageRes.status === 308;
  } catch {
    return false;
  }
}

function emptyReactions() {
  return { love: 0, clap: 0, namaste: 0 };
}

function normalizeReactions(raw) {
  const counts = emptyReactions();
  if (!raw || typeof raw !== 'object') return counts;
  for (const kind of REACTION_KINDS) {
    const n = Number(raw[kind]);
    counts[kind] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  return counts;
}

/**
 * Like counts for one article's comments: { [commentId]: n }. Only plain
 * positive integers survive; mangled data degrades to an empty map.
 */
function normalizeCommentLikes(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    const n = Number(value);
    if (id && id.length <= 100 && id !== '__proto__' && Number.isFinite(n) && n > 0) {
      out[id] = Math.floor(n);
    }
  }
  return out;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': NO_STORE,
    },
  });
}

function methodNotAllowed(allow) {
  return new Response(null, { status: 405, headers: { allow } });
}

/** Small, defensive body reader: null on anything suspicious. */
async function readJson(request, maxChars) {
  try {
    const text = await request.text();
    if (text.length > maxChars) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** SHA-256 of a string, hex-encoded — the KV key for a subscription. */
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Constant-time comparison of a provided secret against the configured one.
 * Both sides are hashed first so the comparison length is fixed regardless
 * of input. No expected value configured → fail CLOSED for that feature.
 */
async function secretMatches(provided, expected) {
  if (!expected) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(String(provided))),
    crypto.subtle.digest('SHA-256', encoder.encode(String(expected))),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  // Fallback for runtimes without the Workers extension (local tooling).
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function launchKeyOk(request, env) {
  return secretMatches(request.headers.get('x-launch-key') ?? '', env.LAUNCH_KEY);
}

async function pushKeyOk(request, env) {
  return secretMatches(request.headers.get('x-push-key') ?? '', env.PUSH_KEY);
}

async function commentsKeyOk(request, env) {
  return secretMatches(request.headers.get('x-comments-key') ?? '', env.COMMENTS_KEY);
}

/**
 * Only what a send needs, nothing that could identify a person: the endpoint
 * URL the browser generated and its encryption keys. Anything larger or
 * stranger is refused.
 */
/** Decode base64url to bytes; null when the string isn't valid base64. */
function base64UrlBytes(value) {
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function isValidSubscription(sub) {
  if (!sub) return false;
  if (typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://')) return false;
  if (sub.endpoint.length > 500) return false;
  if (!sub.keys) return false;
  if (typeof sub.keys.p256dh !== 'string' || sub.keys.p256dh.length > 200) return false;
  if (typeof sub.keys.auth !== 'string' || sub.keys.auth.length > 100) return false;
  // Shape, not just length: a record web-push can't encrypt for would fail
  // every future send yet never look dead to a push service (its rejections
  // are pre-flight, no HTTP status), so it would poison the list forever.
  // Browsers always hand out an uncompressed P-256 point (65 bytes) and a
  // ≥16-byte auth secret — exactly what encryption-helper.js demands.
  const p256dh = base64UrlBytes(sub.keys.p256dh);
  const auth = base64UrlBytes(sub.keys.auth);
  return !!p256dh && p256dh.length === 65 && !!auth && auth.length >= 16;
}

/** The stored record: subscription + when it arrived. */
function subscriptionRecord(sub) {
  return { endpoint: sub.endpoint, keys: sub.keys, at: new Date().toISOString() };
}

/**
 * Read the gate. Fail-open on a missing binding (not armed, or a branch
 * preview environment) and on any KV error — the curtain is a celebration,
 * never a dependency of the live site.
 */
async function readGate(env) {
  try {
    if (!env.LAUNCH_KV) return { armed: false, open: true, since: null };
    const { value, metadata } = await env.LAUNCH_KV.getWithMetadata(KV_KEY);
    if (value === 'open') {
      return { armed: true, open: true, since: (metadata && metadata.at) || null };
    }
    return { armed: true, open: false, since: null };
  } catch {
    return { armed: false, open: true, since: null };
  }
}

/** Branch previews (<branch>.kadali-coo.pages.dev) stay open for team checks. */
function isBranchPreview(url) {
  return url.hostname.endsWith('.kadali-coo.pages.dev');
}

/** Paths served even while the curtain is closed. */
function isExempt(path) {
  return path === '/launch' || path.startsWith('/launch/') || path.startsWith('/admin');
}

/**
 * The curtain: the holding page as a 503 that nothing may cache, with a
 * noindex signal for anything that ignores robots.txt.
 */
async function serveCurtain(env, url) {
  try {
    const asset = await env.ASSETS.fetch(new Request(new URL(CURTAIN, url.origin)));
    const headers = new Headers(asset.headers);
    headers.set('cache-control', NO_STORE);
    headers.set('x-robots-tag', 'noindex, nofollow');
    headers.set('retry-after', '300');
    headers.delete('etag');
    return new Response(asset.body, { status: 503, headers });
  } catch {
    // The holding page itself is somehow missing — a bare bilingual fallback
    // beats a Cloudflare error page.
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex">' +
        '<title>ಉದ್ಘಾಟನೆ ಶೀಘ್ರವೇ · Opening shortly</title>' +
        '<body style="font-family:system-ui;text-align:center;padding:4rem">' +
        '<h1>ಉದ್ಘಾಟನೆ ಶೀಘ್ರವೇ</h1><h2>Opening shortly</h2>' +
        '<p>ಈ ಪುಟವನ್ನು ಮುಚ್ಚಬೇಡಿ — ಉದ್ಘಾಟನೆಯಾದ ಕೂಡಲೇ ತಾನಾಗಿಯೇ ತೆರೆದುಕೊಳ್ಳುತ್ತದೆ.</p>' +
        '<p>Keep this page open — it opens by itself the moment the launch happens.</p>',
      {
        status: 503,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': NO_STORE,
          'x-robots-tag': 'noindex, nofollow',
          'retry-after': '300',
        },
      },
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    /* ——— launch API: reachable in every state, handled first so the gate
       never delays or blocks it ——— */
    if (path === '/api/launch-status') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      return json(await readGate(env));
    }
    if (path === '/api/launch' || path === '/api/reset') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      if (!(await launchKeyOk(request, env))) {
        // Distinguish "the admin never set the secret" (503) from "wrong
        // key" (404 — no confirmation that the endpoint exists at all).
        if (!env.LAUNCH_KEY) return json({ ok: false, error: 'not-configured' }, 503);
        return new Response(null, { status: 404 });
      }
      if (!env.LAUNCH_KV) return json({ ok: false, error: 'not-armed' }, 503);
      const open = path === '/api/launch';
      try {
        await env.LAUNCH_KV.put(KV_KEY, open ? 'open' : 'closed', {
          metadata: { at: new Date().toISOString() },
        });
      } catch {
        return json({ ok: false, error: 'kv-write-failed' }, 503);
      }
      return json({ ok: true, open, since: new Date().toISOString() });
    }
    /* ——— push API: subscriptions in PUSH_KV. Subscribe/unsubscribe are the
       visitor's own, anonymous; list/prune are the sender's, secret-keyed.
       Like the launch API, handled before the gate in every state. ——— */
    if (path === '/api/push/subscribe') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      if (!env.PUSH_KV) return json({ ok: false, error: 'not-configured' }, 503);
      const body = await readJson(request, 2000);
      if (!isValidSubscription(body)) return json({ ok: false, error: 'bad-subscription' }, 400);
      const record = subscriptionRecord(body);
      const value = JSON.stringify(record);
      // The record rides in the metadata (≤1024 bytes in KV) so listing is a
      // single call; the value keeps a full copy for the rare too-big record.
      const metadata =
        value.length <= SUB_MAX_BYTES
          ? { at: record.at, sub: record }
          : { at: record.at };
      try {
        await env.PUSH_KV.put(await sha256Hex(record.endpoint), value, { metadata });
      } catch {
        return json({ ok: false, error: 'kv-write-failed' }, 503);
      }
      return json({ ok: true });
    }

    if (path === '/api/push/unsubscribe') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      if (!env.PUSH_KV) return json({ ok: false, error: 'not-configured' }, 503);
      const body = await readJson(request, 1000);
      if (!body || typeof body.endpoint !== 'string' || !body.endpoint.startsWith('https://')) {
        return json({ ok: false, error: 'bad-endpoint' }, 400);
      }
      try {
        const deleted = await env.PUSH_KV.delete(await sha256Hex(body.endpoint));
        return json({ ok: true, deleted });
      } catch {
        return json({ ok: false, error: 'kv-write-failed' }, 503);
      }
    }

    if (path === '/api/push/subscriptions') {
      if (request.method !== 'GET') return methodNotAllowed('GET');
      if (!env.PUSH_KEY) return json({ ok: false, error: 'not-configured' }, 503);
      if (!(await pushKeyOk(request, env))) {
        // Wrong key: a bare 404, no confirmation the endpoint exists.
        return new Response(null, { status: 404 });
      }
      if (!env.PUSH_KV) return json({ ok: false, error: 'not-armed' }, 503);
      try {
        const subscriptions = [];
        let cursor;
        let truncated = false;
        do {
          const page = await env.PUSH_KV.list({ limit: 1000, cursor });
          for (const key of page.keys) {
            if (subscriptions.length >= SUB_LIST_CAP) {
              truncated = true;
              break;
            }
            // Metadata carries the record (fast path); fall back to a get.
            if (key.metadata && key.metadata.sub) {
              subscriptions.push(key.metadata.sub);
            } else {
              const value = await env.PUSH_KV.get(key.name);
              if (value) {
                try {
                  subscriptions.push(JSON.parse(value));
                } catch {
                  /* a mangled record is skipped, never fatal */
                }
              }
            }
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor && subscriptions.length < SUB_LIST_CAP);
        return json({ ok: true, subscriptions, truncated });
      } catch {
        return json({ ok: false, error: 'kv-read-failed' }, 503);
      }
    }

    if (path === '/api/push/prune') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      if (!env.PUSH_KEY) return json({ ok: false, error: 'not-configured' }, 503);
      if (!(await pushKeyOk(request, env))) {
        return new Response(null, { status: 404 });
      }
      if (!env.PUSH_KV) return json({ ok: false, error: 'not-armed' }, 503);
      const body = await readJson(request, 4000 + PRUNE_CHUNK * 600);
      if (
        !body ||
        !Array.isArray(body.endpoints) ||
        body.endpoints.length === 0 ||
        body.endpoints.length > PRUNE_CHUNK ||
        body.endpoints.some((e) => typeof e !== 'string' || !e.startsWith('https://'))
      ) {
        return json({ ok: false, error: 'bad-endpoints' }, 400);
      }
      try {
        let deleted = 0;
        for (const endpoint of body.endpoints) {
          if (await env.PUSH_KV.delete(await sha256Hex(endpoint))) deleted += 1;
        }
        return json({ ok: true, deleted, remaining: body.endpoints.length - deleted });
      } catch {
        return json({ ok: false, error: 'kv-write-failed' }, 503);
      }
    }

    /* ——— reactions API: anonymous per-article counts in REACTIONS_KV.
       Inert when REACTIONS_KV is not bound (503). ——— */
    if (path === '/api/reactions') {
      if (request.method === 'GET') {
        if (!env.REACTIONS_KV) return json({ ok: false, error: 'not-configured' }, 503);
        const slug = (url.searchParams.get('slug') ?? '').trim();
        if (!SLUG_RE.test(slug)) return json({ ok: false, error: 'bad-slug' }, 400);
        try {
          const stored = await env.REACTIONS_KV.get(`article:${slug}`, 'json');
          return json({ ok: true, counts: normalizeReactions(stored) });
        } catch {
          return json({ ok: false, error: 'kv-read-failed' }, 503);
        }
      }

      if (request.method === 'POST') {
        if (!env.REACTIONS_KV) return json({ ok: false, error: 'not-configured' }, 503);
        const body = await readJson(request, 500);
        const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
        const kind = typeof body?.kind === 'string' ? body.kind : '';
        const delta = body?.delta === 1 ? 1 : body?.delta === -1 ? -1 : 0;
        if (!SLUG_RE.test(slug) || !REACTION_KINDS.includes(kind) || delta === 0) {
          return json({ ok: false, error: 'bad-request' }, 400);
        }
        const key = `article:${slug}`;
        try {
          const current = normalizeReactions(await env.REACTIONS_KV.get(key, 'json'));
          current[kind] = Math.max(0, current[kind] + delta);
          await env.REACTIONS_KV.put(key, JSON.stringify(current));
          return json({ ok: true, counts: current });
        } catch {
          return json({ ok: false, error: 'kv-write-failed' }, 503);
        }
      }

      return methodNotAllowed('GET, POST');
    }

    /* ——— comments API: lightweight per-article comments in COMMENTS_KV.
       Inert when COMMENTS_KV is not bound (503). Admin DELETE is gated by
       x-comments-key matching COMMENTS_KEY (no Origin check for curl). ——— */
    if (path === '/api/comments') {
      if (request.method === 'GET') {
        if (!env.COMMENTS_KV) return json({ ok: false, error: 'not-configured' }, 503);
        const slug = normalizeCommentSlug(url.searchParams.get('slug'));
        if (!slug) return json({ ok: false, error: 'bad-slug' }, 400);
        try {
          const comments = normalizeComments(await env.COMMENTS_KV.get(`article:${slug}`, 'json'));
          // Like counts live in REACTIONS_KV under their own key, so a like can never
          // overwrite a comment. Only ids still in the list are returned; when the
          // namespace is not bound the field is absent and the UI shows no buttons.
          let likes;
          if (env.REACTIONS_KV) {
            try {
              const all = normalizeCommentLikes(await env.REACTIONS_KV.get(`comments:${slug}`, 'json'));
              likes = {};
              for (const c of comments) {
                if (all[c.id] !== undefined) likes[c.id] = all[c.id];
              }
            } catch {
              /* likes are optional — the comments still load */
            }
          }
          return json(likes ? { ok: true, comments, likes } : { ok: true, comments });
        } catch {
          return json({ ok: false, error: 'kv-read-failed' }, 503);
        }
      }

      if (request.method === 'POST') {
        if (!env.COMMENTS_KV) return json({ ok: false, error: 'not-configured' }, 503);
        const origin = request.headers.get('origin');
        if (!origin || origin !== url.origin) {
          return json({ ok: false, error: 'bad-origin' }, 403);
        }
        const body = await readJson(request, 4000);
        if (!body || typeof body !== 'object') {
          return json({ ok: false, error: 'bad-request' }, 400);
        }
        const slug = normalizeCommentSlug(body.slug);
        if (!slug) return json({ ok: false, error: 'bad-slug' }, 400);

        const name = sanitizeCommentName(body.name);
        const text = sanitizeCommentText(body.body);

        // Honeypot: if filled, return an indistinguishable 200 without writing to KV.
        if (typeof body.hp_code === 'string' && body.hp_code.trim().length > 0) {
          let existing = [];
          try {
            existing = normalizeComments(await env.COMMENTS_KV.get(`article:${slug}`, 'json'));
          } catch {
            /* ignore — stay silent */
          }
          const fake = {
            id: crypto.randomUUID(),
            name: name || 'Reader',
            body: text,
            at: new Date().toISOString(),
          };
          // The fake carries replyTo too, so a bot filling the honeypot cannot
          // tell this silent branch from a real accepted comment.
          if (typeof body.replyTo === 'string' && body.replyTo !== '') {
            fake.replyTo = body.replyTo;
          }
          return json({ ok: true, comment: fake, comments: [...existing, fake] }, 200);
        }

        if (name.length < COMMENT_NAME_MIN || name.length > COMMENT_NAME_MAX) {
          return json({ ok: false, error: 'bad-name' }, 400);
        }
        if (text.length < COMMENT_BODY_MIN || text.length > COMMENT_BODY_MAX) {
          return json({ ok: false, error: 'bad-body' }, 400);
        }
        if (containsLink(name) || containsLink(text)) {
          return json({ ok: false, error: 'links-not-allowed' }, 400);
        }

        const key = `article:${slug}`;
        let stored;
        try {
          stored = await env.COMMENTS_KV.get(key, 'json');
        } catch {
          return json({ ok: false, error: 'kv-read-failed' }, 503);
        }

        if (stored === null) {
          if (!(await articleExists(env, url, slug))) {
            return json({ ok: false, error: 'unknown-article' }, 404);
          }
        }

        const current = normalizeComments(stored);
        if (current.length >= COMMENTS_MAX) {
          return json({ ok: false, error: 'comments-closed' }, 400);
        }

        // A reply names its parent by id; the parent must sit in the stored
        // list right now. Empty string counts as absent (top-level comment).
        let replyTo = null;
        if (body.replyTo !== undefined && body.replyTo !== '') {
          if (
            typeof body.replyTo !== 'string' ||
            body.replyTo.length > 100 ||
            !current.some((c) => c.id === body.replyTo)
          ) {
            return json({ ok: false, error: 'bad-reply-to' }, 400);
          }
          replyTo = body.replyTo;
        }

        const recent = current.slice(-25);
        if (
          recent.some(
            (c) => c.name === name && c.body === text && (c.replyTo ?? '') === (replyTo ?? ''),
          )
        ) {
          return json({ ok: false, error: 'duplicate-comment' }, 409);
        }

        const comment = {
          id: crypto.randomUUID(),
          name,
          body: text,
          at: new Date().toISOString(),
        };
        if (replyTo !== null) comment.replyTo = replyTo;
        const next = [...current, comment];
        try {
          await env.COMMENTS_KV.put(key, JSON.stringify(next));
        } catch {
          return json({ ok: false, error: 'kv-write-failed' }, 503);
        }
        return json({ ok: true, comment, comments: next }, 201);
      }

      if (request.method === 'DELETE') {
        if (!env.COMMENTS_KEY) return json({ ok: false, error: 'not-configured' }, 503);
        if (!(await commentsKeyOk(request, env))) {
          return new Response(null, { status: 404 });
        }
        if (!env.COMMENTS_KV) return json({ ok: false, error: 'not-armed' }, 503);
        const slug = normalizeCommentSlug(url.searchParams.get('slug'));
        const id = (url.searchParams.get('id') ?? '').trim();
        if (!slug || !id || id.length > 100) {
          return json({ ok: false, error: 'bad-request' }, 400);
        }
        const key = `article:${slug}`;
        try {
          const current = normalizeComments(await env.COMMENTS_KV.get(key, 'json'));
          const next = current.filter((c) => c.id !== id);
          const deleted = next.length !== current.length;
          if (deleted) {
            if (next.length === 0) {
              await env.COMMENTS_KV.delete(key);
            } else {
              await env.COMMENTS_KV.put(key, JSON.stringify(next));
            }
          }
          return json({ ok: true, deleted, remaining: next.length });
        } catch {
          return json({ ok: false, error: 'kv-write-failed' }, 503);
        }
      }

      return methodNotAllowed('GET, POST, DELETE');
    }

    /* ——— comment likes: one anonymous total per comment, in REACTIONS_KV under
       comments:<slug> (separate from the comments, so a like can never overwrite
       a comment). Inert (503) when either namespace is not bound. ——— */
    if (path === '/api/comment-likes') {
      if (request.method !== 'POST') return methodNotAllowed('POST');
      if (!env.REACTIONS_KV || !env.COMMENTS_KV) {
        return json({ ok: false, error: 'not-configured' }, 503);
      }
      const origin = request.headers.get('origin');
      if (!origin || origin !== url.origin) {
        return json({ ok: false, error: 'bad-origin' }, 403);
      }
      const body = await readJson(request, 500);
      const slug = normalizeCommentSlug(body?.slug);
      if (!slug) return json({ ok: false, error: 'bad-slug' }, 400);
      const id = typeof body?.id === 'string' ? body.id : '';
      const delta = body?.delta === 1 ? 1 : body?.delta === -1 ? -1 : 0;
      if (!id || id.length > 100 || delta === 0) {
        return json({ ok: false, error: 'bad-request' }, 400);
      }
      try {
        const comments = normalizeComments(await env.COMMENTS_KV.get(`article:${slug}`, 'json'));
        // Only a comment that exists right now can be liked.
        if (!comments.some((c) => c.id === id)) {
          return json({ ok: false, error: 'bad-comment' }, 400);
        }
        const key = `comments:${slug}`;
        const likes = normalizeCommentLikes(await env.REACTIONS_KV.get(key, 'json'));
        const next = Math.max(0, (likes[id] ?? 0) + delta);
        if (next === 0) delete likes[id];
        else likes[id] = next;
        await env.REACTIONS_KV.put(key, JSON.stringify(likes));
        return json({ ok: true, likes });
      } catch {
        return json({ ok: false, error: 'kv-write-failed' }, 503);
      }
    }

    if (path.startsWith('/api/')) return new Response(null, { status: 404 });

    /* ——— the gate ——— */
    if (isBranchPreview(url)) return env.ASSETS.fetch(request);
    const gate = await readGate(env);
    if (gate.open) return env.ASSETS.fetch(request);

    // Operator bypass on any path: the x-launch-key header (curl checks,
    // pre-launch screenshots). A browser navigation can never carry a custom
    // header, so it never reaches ordinary visitors.
    if (await launchKeyOk(request, env)) return env.ASSETS.fetch(request);
    if (isExempt(path)) return env.ASSETS.fetch(request);

    // While closed, keep crawlers out entirely; the real robots.txt returns
    // with the launch.
    if (path === '/robots.txt') {
      return new Response('User-agent: *\nDisallow: /\n', {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': NO_STORE,
        },
      });
    }

    return serveCurtain(env, url);
  },
};
