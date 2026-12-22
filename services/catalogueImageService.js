/**
 * Catalogue PDF -> product images.
 *
 * Reads the pictures embedded in a catalogue PDF together with their position on the page,
 * finds the caption text around each picture, and matches that caption to an EXISTING product
 * by name. Nothing here creates products; the caller only ever sets images on products that
 * already exist.
 *
 * Limits: only pictures embedded as separate images are found. A page that is one flattened
 * picture (a poster, a scan) has no per-product image to cut out, and its text is not read.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);

const MIN_SIDE = 60;          // pt. Smaller pictures are icons, logos and bullets.
const MAX_PAGE_SHARE = 0.85;  // A picture covering this much of the page is a full-page photo or a background.
const MAX_OUTPUT_SIDE = 1200; // px
const MAX_IMAGES = 600;

// Words that carry no identity in a tile name.
const STOP = new Set(['tile', 'tiles', 'the', 'and', 'of', 'for', 'with', 'new', 'series', 'mm', 'cm', 'ft', 'x']);

/** Lowercase tokens; sizes like "600x1200" and bare numbers are dropped, they are not names. */
export function nameTokens(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t && !STOP.has(t) && !/^\d+(x\d+)*$/.test(t));
}

const squash = (s) => nameTokens(s).join('');

/**
 * "1200x1800", "1200 X 1800 MM", "1200x1800x15" -> "1200x1800" (larger side first), else ''.
 * Trade shorthand in feet ("2x4", "4x6") is converted to mm, as the Excel import does.
 */
export function sizeKey(v) {
  const nums = (String(v || '').toLowerCase().match(/\d+(?:\.\d+)?/g) || []).map(Number);
  const m = String(v || '').toLowerCase().replace(/\s+/g, '').match(/^(\d+(?:\.\d+)?)[x*×](\d+(?:\.\d+)?)/);
  if (!m || nums.length < 2) return '';
  let [a, b] = [Number(m[1]), Number(m[2])];
  if (Number.isInteger(a) && Number.isInteger(b) && a <= 8 && b <= 8) { a *= 300; b *= 300; }
  return [a, b].sort((x, y) => y - x).join('x');
}
const SIZE_IN_TEXT = /\b\d{2,4}\s*[xX×*]\s*\d{2,4}(?!\d)/;

// ── 1. Read pictures and text from the PDF ─────────────────────────────────────────────
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

function getObj(page, id) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 8000);
    try {
      page.objs.get(id, (o) => { clearTimeout(timer); resolve(o || null); });
    } catch { clearTimeout(timer); resolve(null); }
  });
}

/** pdf.js image object -> { data, channels } as 8-bit raw pixels, or null if unsupported. */
function toRaw(img) {
  const { width: w, height: h, data } = img;
  if (!data || !w || !h) return null;
  if (data.length === w * h * 3) return { raw: Buffer.from(data.buffer, data.byteOffset, data.length), channels: 3 };
  if (data.length === w * h * 4) return { raw: Buffer.from(data.buffer, data.byteOffset, data.length), channels: 4 };
  if (data.length === w * h) return { raw: Buffer.from(data.buffer, data.byteOffset, data.length), channels: 1 };
  const rowBytes = Math.ceil(w / 8);
  if (data.length === rowBytes * h) { // 1 bit per pixel
    const out = Buffer.alloc(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = (data[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
    return { raw: out, channels: 1 };
  }
  return null;
}

/**
 * Reads a PDF page by page with pdf.js: positioned text, and every picture with its position
 * on the page and decoded pixels. `onPage(info, index, numPages)` is awaited for each page and
 * the pixels are dropped afterwards, so a 40 MB catalogue is never held in memory at once.
 *   info = { width, height, size, text: [{ s, x, y, w, h }], images: [{ x, y, w, h, full, pixels }] }
 * Coordinates are PDF points with the origin at the bottom-left of the page.
 * Pass { images: false } to read text only, which is much faster (no picture decoding).
 */
export async function readPdfPages(source, onPage, { images: withImages = true } = {}) {
  const PDFJS = require('pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js');
  const { OPS } = PDFJS;

  const readPage = async (page) => {
    const [vx0, vy0, vx1, vy1] = page.view;
    const info = { width: vx1 - vx0, height: vy1 - vy0, text: [], images: [] };
    const tc = await page.getTextContent({ normalizeWhitespace: true });
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      info.text.push({ s: it.str, x: it.transform[4] - vx0, y: it.transform[5] - vy0, w: it.width || 0, h: it.height || Math.abs(it.transform[3]) || 8 });
    }
    info.size = sizeKey((info.text.find((t) => SIZE_IN_TEXT.test(t.s)) || {}).s?.match(SIZE_IN_TEXT)?.[0]);
    if (!withImages) return info;
    const ops = await page.getOperatorList();
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() || ctm;
      else if (fn === OPS.transform) ctm = mul(ctm, args);
      else if (fn === OPS.paintImageXObject || fn === OPS.paintJpegXObject || fn === OPS.paintInlineImageXObject) {
        const w = Math.abs(ctm[0]) + Math.abs(ctm[2]);
        const h = Math.abs(ctm[1]) + Math.abs(ctm[3]);
        const x = ctm[4] + Math.min(0, ctm[0]) + Math.min(0, ctm[2]) - vx0;
        const y = ctm[5] + Math.min(0, ctm[1]) + Math.min(0, ctm[3]) - vy0;
        if (w < MIN_SIDE || h < MIN_SIDE) continue;
        const full = (w * h) / (info.width * info.height) > MAX_PAGE_SHARE;
        info.images.push({ x, y, w, h, full, ref: args[0], inline: fn === OPS.paintInlineImageXObject });
      }
    }
    // Resolve pixels now: the page proxy is not usable after this callback returns.
    for (const im of info.images) {
      const obj = im.inline ? im.ref : await getObj(page, im.ref);
      const raw = obj ? toRaw(obj) : null;
      im.pixels = raw && { ...raw, width: obj.width, height: obj.height };
      delete im.ref;
    }
    return info;
  };

  const buf = Buffer.isBuffer(source) ? source : await fs.promises.readFile(source);
  PDFJS.disableWorker = true;
  // There is no DOM to attach fonts to. pdf.js 1.x reads this flag from the global PDFJS object.
  globalThis.PDFJS = Object.assign(globalThis.PDFJS || {}, { disableFontFace: true });
  // 'none': decode JPEGs inside pdf.js. The default hands them to a browser Image, which Node lacks.
  const doc = await PDFJS.getDocument({ data: new Uint8Array(buf), nativeImageDecoderSupport: 'none', disableFontFace: true });
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const info = await readPage(page);
      await onPage(info, i - 1, doc.numPages);
      for (const im of info.images) im.pixels = null;
      page.cleanup?.();
    }
  } finally {
    doc.destroy?.();
  }
  return doc.numPages;
}

/** Raw pixels from readPdfPages -> JPEG buffer (white behind transparency). */
export async function pixelsToJpeg(px, { maxSide = MAX_OUTPUT_SIDE, quality = 85 } = {}) {
  let pipeline = sharp(px.raw, { raw: { width: px.width, height: px.height, channels: px.channels } });
  if (px.channels === 4) pipeline = pipeline.flatten({ background: '#ffffff' });
  return pipeline.resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true }).jpeg({ quality }).toBuffer();
}

async function readPdf(filePath) {
  const pages = [];
  await readPdfPages(filePath, (info) => {
    // matchCatalogueImages needs the pixels after reading, so keep a copy on this path.
    pages.push({ ...info, text: info.text.map((t) => ({ ...t, s: t.s.trim() })), images: info.images.map((im) => ({ ...im })) });
  });
  return pages;
}
// ── 2. Caption lookup ──────────────────────────────────────────────────────────────────
function groupLines(items) {
  const lines = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const l = lines.find((r) => Math.abs(r.y - it.y) <= Math.max(2.5, it.h * 0.4));
    if (l) l.items.push(it); else lines.push({ y: it.y, items: [it] });
  }
  return lines.map((l) => ({ y: l.y, text: l.items.sort((a, b) => a.x - b.x).map((i) => i.s).join(' ') }));
}

/** Caption candidates for one picture, nearest first: below, then above, then on top of it. */
function captionsFor(img, text, others) {
  const pad = Math.max(8, img.w * 0.08);
  const inColumn = (im, t) => { const cx = t.x + t.w / 2; return cx >= im.x - pad && cx <= im.x + im.w + pad; };
  const gap = (im, t) => (t.y > im.y + im.h ? t.y - (im.y + im.h) : t.y < im.y ? im.y - t.y : 0);
  // A line belongs to the picture nearest to it, so a caption under picture A is not read as picture B's.
  const column = text.filter((t) => inColumn(img, t) && !others.some((o) => o !== img && inColumn(o, t) && gap(o, t) < gap(img, t)));
  const reach = Math.max(70, Math.min(140, img.h * 0.5));
  const below = column.filter((t) => t.y <= img.y + 4 && t.y >= img.y - reach);
  const above = column.filter((t) => t.y >= img.y + img.h - 4 && t.y <= img.y + img.h + reach);
  const inside = column.filter((t) => t.y > img.y + 4 && t.y < img.y + img.h - 4);
  const nearest = (items, dir) => groupLines(items).sort((a, b) => dir * (b.y - a.y)).slice(0, 3).map((l) => l.text);
  return [
    { where: 'below', lines: nearest(below, 1) },
    { where: 'above', lines: nearest(above, -1) },
    { where: 'inside', lines: nearest(inside, 1) },
  ].filter((c) => c.lines.length);
}

// ── 3. Name matching ───────────────────────────────────────────────────────────────────
/**
 * Score how well `caption` names `product`. 0 = no match.
 * 1.0   the product's whole name appears in the caption (ignoring spaces, case, symbols).
 * 0.6-1 every token of the product name appears in the caption (word order may differ).
 */
function score(prod, caption, captionTokens, captionSquashed) {
  if (!prod.tokens.length) return 0;
  if (prod.squashed.length >= 4 && captionSquashed.includes(prod.squashed)) return 1 + Math.min(prod.squashed.length, 30) / 100;
  const set = new Set(captionTokens);
  const hit = prod.tokens.filter((t) => set.has(t)).length;
  if (hit !== prod.tokens.length) return 0;
  // A single short word ("Grey") is not enough to name a product.
  if (prod.tokens.length === 1 && prod.tokens[0].length < 5) return 0;
  return 0.6 + Math.min(prod.tokens.length, 4) / 10;
}

function matchCaption(lines, products) {
  // Try line by line first (nearest line wins), then the lines joined, because names wrap.
  const attempts = [...lines.map((l) => l), lines.join(' ')];
  for (const cap of attempts) {
    const tokens = nameTokens(cap);
    const sq = tokens.join('');
    if (!tokens.length) continue;
    let best = 0;
    let winners = [];
    for (const p of products) {
      const s = score(p, cap, tokens, sq);
      if (s > best) { best = s; winners = [p]; } else if (s > 0 && s === best) winners.push(p);
    }
    if (best > 0) {
      // Prefer the longest name when one name contains another ("Onyx" vs "Onyx Gold").
      const longest = Math.max(...winners.map((p) => p.squashed.length));
      const top = winners.filter((p) => p.squashed.length === longest);
      return { score: best, products: top, caption: cap };
    }
  }
  return null;
}

// ── 4. Entry point ─────────────────────────────────────────────────────────────────────
/**
 * @param {string} filePath      uploaded PDF
 * @param {Array<{_id, name, code, images}>} products  existing products to match against
 * @param {{ outDir: string, publicBase: string }} out  where to write the pictures and their URL prefix
 * @returns {{ pages, imageCount, matches, unmatched }}
 */
export async function matchCatalogueImages(filePath, products, { outDir, publicBase }) {
  const pages = await readPdf(filePath);
  const imageCount = pages.reduce((n, p) => n + p.images.length, 0);
  if (!imageCount) {
    const hasText = pages.some((p) => p.text.length);
    throw Object.assign(new Error(hasText
      ? 'No separate product pictures were found in this PDF. Each page may be one flattened picture.'
      : 'This PDF has no embedded pictures and no text. It may be scanned pages, which cannot be split into product images.'), { status: 400 });
  }

  const prepared = products
    .map((p) => ({ ...p, tokens: nameTokens(p.name), squashed: squash(p.name), sizeKey: sizeKey(p.tileSize || p.size) }))
    .filter((p) => p.tokens.length);

  await fs.promises.mkdir(outDir, { recursive: true });
  const candidates = []; // one per picture that matched exactly one product
  const unmatched = [];
  const ambiguous = [];
  let n = 0;

  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi];
    // A page that states a size only matches products of that size. When the product has no
    // size on record it can still match.
    // Photo pages (a name and nothing else) carry no size line, so they take the previous page's.
    if (!page.size && pi > 0 && page.text.length <= 4) page.size = pages[pi - 1].size;
    const pool = page.size ? prepared.filter((p) => !p.sizeKey || p.sizeKey === page.size) : prepared;
    const matched = new Set();
    for (const img of page.images) {
      if (img.full) continue; // backgrounds and full-page photos have no caption beside them
      if (++n > MAX_IMAGES) break;
      const caps = captionsFor(img, page.text, page.images);
      let m = null;
      for (const c of caps) { m = matchCaption(c.lines, pool); if (m) break; }
      const ref = { page: pi + 1, caption: m?.caption || caps[0]?.lines[0] || '' };
      if (!m) { unmatched.push({ ...ref, img }); continue; }
      if (m.products.length > 1) { ambiguous.push({ ...ref, products: m.products.map((p) => p.name) }); continue; }
      matched.add(img);
      candidates.push({ img, m, page: pi + 1 });
    }
    // Page-level fallback for "one product per page" layouts: the name sits somewhere on the
    // page (not under a picture) or the picture is the whole page. If the page names exactly
    // one product, its largest unclaimed picture belongs to that product.
    const pageHits = new Map();
    for (const line of groupLines(page.text)) {
      const m = matchCaption([line.text], pool);
      if (m && m.products.length === 1) pageHits.set(String(m.products[0]._id), m);
    }
    if (pageHits.size === 1) {
      const [m] = pageHits.values();
      const pics = page.images.filter((i) => !matched.has(i) && i.pixels);
      if (pics.length && !candidates.some((c) => c.page === pi + 1 && c.m.products[0] === m.products[0])) {
        const img = pics.sort((a, b) => b.w * b.h - a.w * a.h)[0];
        candidates.push({ img, m, page: pi + 1 });
        // The other pictures on this page (faces, close-ups) belong to the same product.
        for (let k = unmatched.length - 1; k >= 0; k--) if (unmatched[k].page === pi + 1) unmatched.splice(k, 1);
      }
    }
  }
  // Extra pictures on a page that did match a product (faces, close-ups) are not 'unmatched'.
  const matchedPages = new Set(candidates.map((c) => c.page));
  const unmatchedClean = unmatched.filter((u) => !matchedPages.has(u.page)).map(({ img, ...r }) => r);
  // One picture per product: the best caption score, then the larger picture.
  const bestFor = new Map();
  for (const c of candidates) {
    const id = String(c.m.products[0]._id);
    const cur = bestFor.get(id);
    // A full-page picture is usually a room scene or background; a cut-out picture on the product's own page shows the tile itself, so it wins a tie.
    const better = !cur || c.m.score > cur.m.score || (c.m.score === cur.m.score && (c.img.full !== cur.img.full ? !c.img.full : c.img.w * c.img.h > cur.img.w * cur.img.h));
    if (better) bestFor.set(id, c);
  }

  const matches = [];
  for (const [id, c] of bestFor) {
    const px = c.img.pixels;
    if (!px) continue;
    try {
      const file = `p${c.page}-${id}.jpg`;
      let pipeline = sharp(px.raw, { raw: { width: px.width, height: px.height, channels: px.channels } });
      if (px.channels === 4) pipeline = pipeline.flatten({ background: '#ffffff' });
      await pipeline
        .resize({ width: MAX_OUTPUT_SIDE, height: MAX_OUTPUT_SIDE, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toFile(path.join(outDir, file));
      const prod = c.m.products[0];
      matches.push({
        productId: id,
        productName: prod.name,
        productCode: prod.code,
        hasImage: Array.isArray(prod.images) && prod.images.length > 0,
        caption: c.m.caption,
        page: c.page,
        confidence: c.m.score >= 1 ? 'high' : 'medium',
        imageUrl: `${publicBase}/${file}`,
      });
    } catch { /* an image that cannot be encoded is skipped, not fatal */ }
  }
  matches.sort((a, b) => a.page - b.page || a.productName.localeCompare(b.productName));
  return { pages: pages.length, imageCount, matches, unmatched: unmatchedClean.length, ambiguous };
}
