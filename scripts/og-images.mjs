/**
 * Post-build step: crawler-safe og:image siblings.
 *
 * WhatsApp and other link-preview crawlers are unreliable with WebP and
 * ignore SVG, but the CMS pipeline stores photos as WebP and some event
 * posters are SVG. Seo.astro therefore points og:image/twitter:image at a
 * sibling path (.jpg for .webp sources, .png for .svg sources), and this
 * script generates those siblings after `astro build` has copied public/
 * into dist/: for every .jpg/.png path the built pages reference in
 * og:image, if a .webp/.svg twin sits next to it, the twin is downscaled
 * (max 1200px wide, quality 80 — WhatsApp-friendly size) and written to
 * the crawler-safe path. Covers authored as .jpg/.png need nothing here.
 *
 * Best-effort by design: a single conversion failing logs a warning and
 * carries on — an og:image hiccup must never turn a build red.
 */
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const DIST = 'dist';
// WhatsApp rejects og:images over ~300 KB; 1080px @ q75 keeps even busy
// posters under that while staying well above the 300×200px minimum.
const OG_IMAGE_TAG =
  /<meta (?:property|name)="(?:og:image|twitter:image)" content="([^"]+)"/g;
const MAX_WIDTH = 1080;
const JPEG_QUALITY = 75;
const SIZE_BUDGET = 300 * 1024; // WhatsApp's ~300 KB og:image ceiling

const htmlFiles = (await readdir(DIST, { recursive: true })).filter((f) =>
  f.endsWith('.html'),
);

// Collect every og:image/twitter:image URL across the built pages.
const ogImages = new Set();
for (const file of htmlFiles) {
  const html = await readFile(path.join(DIST, file), 'utf8');
  for (const match of html.matchAll(OG_IMAGE_TAG)) ogImages.add(match[1]);
}

if (ogImages.size === 0) {
  console.log('og-images: no og:image references found — nothing to do.');
  process.exit(0);
}

let made = 0;
for (const rawUrl of ogImages) {
  // Tags carry absolute URLs (Astro.site); map back into dist/.
  const distPath = path.join(DIST, decodeURIComponent(new URL(rawUrl).pathname));
  const ext = path.extname(distPath).toLowerCase();
  if (ext !== '.jpg' && ext !== '.jpeg' && ext !== '.png') continue;

  // A crawler-unsafe twin next to the target marks it as needing conversion.
  const webpSource = distPath.replace(/\.(jpe?g|png)$/i, '.webp');
  const svgSource = distPath.replace(/\.png$/i, '.svg');
  const isWebp = existsSync(webpSource);
  const source = isWebp ? webpSource : existsSync(svgSource) ? svgSource : null;
  if (!source) continue; // authored crawler-safe already, or missing source

  const render = (width, quality) =>
    isWebp
      ? sharp(source).resize({ width, withoutEnlargement: true }).jpeg({ quality }).toFile(distPath)
      : sharp(source, { density: 150 }).resize({ width }).png().toFile(distPath);

  try {
    let out = await render(MAX_WIDTH, JPEG_QUALITY);
    // Artwork-heavy posters can still overshoot the budget — trade size
    // down once rather than dropping quality for every image.
    if (out.size > SIZE_BUDGET) out = await render(900, 70);
    made += 1;
    console.log(
      `og-images: ${path.basename(source)} -> ${path.basename(distPath)} (${Math.round(out.size / 1024)} KB)`,
    );
  } catch (err) {
    console.warn(`og-images: WARN could not convert ${source}: ${err.message}`);
  }
}

console.log(`og-images: ${made} crawler-safe sibling${made === 1 ? '' : 's'} written.`);
