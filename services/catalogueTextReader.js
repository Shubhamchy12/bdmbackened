/**
 * Catalogue PDF -> product drafts, using the PDF's own text layer.
 *
 * Most supplier catalogues are made in InDesign or Illustrator, so the product names, size,
 * thickness and surface are real text in the PDF. Reading that text is exact; OCR on the
 * pictures is not. This reader is tried first. When a PDF has no text layer (scanned pages,
 * text turned into outlines) it returns no drafts and the OCR readers take over.
 *
 * Where a name is found, and which picture it gets:
 *   caption    a short name line directly under or over a picture (e.g. two slabs per page
 *              with "Lavize" and "Perlino Royal" under them). That picture is the product's.
 *   showcase   a detail page with a size line, "Label : value" specs and exactly one name
 *              (e.g. "ASTON GOLD-END" / 1200X1800MM / Surface : Glossy). The page's pictures
 *              are the product's, biggest first.
 *   photo      a page that is one big photo with the name printed on it and almost no other
 *              text. The photo is added to the product of the same name (a room scene).
 * The same name on several pages is one product; its pictures are merged.
 *
 * Size, thickness, surface and collection are read from the product's own page. A page
 * without them uses the nearest product page before it, then the most common value in the PDF.
 */
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { readPdfPages, pixelsToJpeg } from './catalogueImageService.js';

const MAX_IMAGES_PER_PRODUCT = 8;
const MIN_PICTURE_SIDE = 80; // pt. Smaller pictures are logos, icons and QR codes.

// ── Text lines ─────────────────────────────────────────────────────────────────────────
/**
 * Positioned text items -> lines of cells. Items on one baseline are one line; a wide gap
 * starts a new cell, so two captions side by side ("Lavize" ... "Perlino Royal") stay apart.
 * Glyph-by-glyph text ("C" "O" "L" ...) and split words ("Golden Gr" "ey") are joined.
 */
export function toCells(items) {
  const rows = [];
  for (const it of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const row = rows.find((r) => Math.abs(r.y - it.y) <= Math.max(2, Math.min(r.h, it.h) * 0.35));
    if (row) { row.items.push(it); row.h = Math.max(row.h, it.h); } else rows.push({ y: it.y, h: it.h, items: [it] });
  }
  const cells = [];
  for (const r of rows) {
    let cur = null;
    for (const it of r.items.sort((a, b) => a.x - b.x)) {
      const gap = cur ? it.x - cur.x1 : Infinity;
      if (cur && gap <= Math.max(8, 1.5 * Math.max(cur.h, it.h))) {
        const space = gap > 0.25 * Math.min(cur.h, it.h) && !/\s$/.test(cur.raw) && !/^\s/.test(it.s);
        cur.raw += (space ? ' ' : '') + it.s;
        cur.x1 = Math.max(cur.x1, it.x + it.w);
        cur.h = Math.max(cur.h, it.h);
      } else {
        cur = { raw: it.s, x: it.x, x1: it.x + it.w, y: r.y, h: it.h };
        cells.push(cur);
      }
    }
  }
  for (const c of cells) {
    c.text = c.raw.replace(/\s+/g, ' ').trim();
    // Letter-spaced headings ("C O L L E C T I O N") come out one glyph per item.
    if (/^(\S )+\S$/.test(c.text)) c.text = c.text.replace(/ /g, '');
  }
  return cells.filter((c) => c.text);
}

// ── Values ─────────────────────────────────────────────────────────────────────────────
const SIZE_RE = /(\d{2,4}(?:\.\d+)?)\s*[x×*]\s*(\d{2,4}(?:\.\d+)?)(?:\s*[x×*]\s*(\d{1,2}(?:\.\d+)?))?\s*(mm|cm)?/i;
const isSizeText = (t) => SIZE_RE.test(t) && t.replace(SIZE_RE, '').replace(/\b(size|mm|cm)\b/gi, '').replace(/[^A-Za-z]/g, '').length <= 2;

/** "1200X1800MM" -> { size: "1200x1800", thickness: "" }, "1200x1800x15" -> thickness "15mm". */
export function parseSize(text) {
  const m = String(text || '').match(SIZE_RE);
  if (!m) return null;
  let a = Number(m[1]); let b = Number(m[2]);
  if (m[4] && m[4].toLowerCase() === 'cm') { a *= 10; b *= 10; }
  return { size: `${a}x${b}`, thickness: m[3] ? `${Number(m[3])}mm` : '' };
}

/** Size on one page. Handles a size split over two lines ("3100 x" above "1400 mm"). */
function pageSize(cells) {
  for (const c of cells) {
    const p = isSizeText(c.text) || /^size\b/i.test(c.text) ? parseSize(c.text) : null;
    if (p) return p;
  }
  for (const c of cells) {
    const m = c.text.match(/^(\d{2,4})\s*[x×*]$/i);
    if (!m) continue;
    const below = cells.find((d) => d !== c && d.y < c.y && c.y - d.y <= 2.5 * c.h && Math.abs(d.x - c.x) <= Math.max(6, c.h));
    const n = below?.text.match(/^(\d{2,4})\s*(mm|cm)?$/i);
    if (n) return parseSize(`${m[1]}x${n[1]}${n[2] || ''}`);
  }
  return null;
}

/** "20mm" next to (or right above / below) "Thickness". */
function pageThickness(cells) {
  for (const c of cells) {
    const inline = c.text.match(/thickness\s*[:\-]?\s*(\d{1,2}(?:\.\d+)?)\s*mm/i) || c.text.match(/(?<![\d.])(\d{1,2}(?:\.\d+)?)\s*mm\s*thick/i);
    if (inline) return `${Number(inline[1])}mm`;
  }
  for (const c of cells.filter((x) => /^thickness$/i.test(x.text))) {
    const near = cells.find((d) => d !== c && /^\d{1,2}(\.\d+)?\s*mm$/i.test(d.text)
      && ((Math.abs(d.x - c.x) <= Math.max(6, c.h) && Math.abs(d.y - c.y) <= 2.5 * c.h) || (Math.abs(d.y - c.y) <= c.h * 0.5 && Math.abs(d.x - c.x1) <= 40)));
    if (near) return `${parseFloat(near.text)}mm`;
  }
  return '';
}

/** "Surface : Glossy   Random : 03" -> { surface: 'Glossy', random: '03' }. Cells may split label and value. */
function pageLabels(cells) {
  const out = {};
  const lines = new Map();
  for (const c of cells) { const k = Math.round(c.y); if (!lines.has(k)) lines.set(k, []); lines.get(k).push(c); }
  for (const row of lines.values()) {
    const t = row.sort((a, b) => a.x - b.x).map((c) => c.text).join('  ');
    for (const m of t.matchAll(/([A-Za-z][A-Za-z ]{1,18}?)\s*:\s*(.*?)(?=\s{2,}[A-Za-z][A-Za-z ]{1,18}?\s*:|$)/g)) {
      const v = m[2].trim();
      if (v) out[m[1].trim().toLowerCase()] = v;
    }
  }
  return out;
}

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s\-/(])([a-z])/g, (_, p, ch) => p + ch.toUpperCase());

/** "GLOSSY COLLECTION" -> "Glossy Collection"; a lone "COLLECTION" takes the word right above it ("ASTRANOVA"). */
function pageCollection(cells) {
  for (const c of cells) {
    if (/^collection$/i.test(c.text)) {
      const above = cells.filter((d) => d !== c && d.y > c.y && d.y - c.y <= 3 * Math.max(c.h, d.h) && d.x <= c.x1 && d.x1 >= c.x)
        .sort((a, b) => a.y - b.y)[0];
      if (above && /^[A-Za-z][A-Za-z &'-]{1,30}$/.test(above.text)) return { name: titleCase(above.text), cells: [c, above] };
      continue;
    }
    if (/\bcollection\b/i.test(c.text) && c.text.length <= 40 && !/[.,:]/.test(c.text)) return { name: titleCase(c.text), cells: [c] };
  }
  return null;
}

// A price list shows a code or a price for nearly every item: `Cat. No. S1044147`, `₹ 18,360`, `MRP 9250`.
const PRICE_OR_CODE = /\bcat\.?\s*no\b|^(?:[`₹]|rs\.?|inr|mrp)\s*:?\s*\d[\d,]*(?:\.\d+)?\s*$|\bmrp\s*[:\-]?\s*(?:[`₹]|rs\.?)?\s*\d/i;

// ── Names ──────────────────────────────────────────────────────────────────────────────
const NOT_A_NAME = /\b(scan|view|360|thickness|size|surface|finish|random|faces?|collection|series|catalogue|catalog|brochure|www|http|email|phone|mobile|tel|page|contact|address|price|mrp|rs|inr|gst|box|pcs|sq\.?\s?ft|application|features?|technical|specifications?|index|contents?)\b|@|\.com|:/i;
// Taglines read like phrases; product names almost never contain these words.
const PHRASE_WORDS = /\b(that|with|for|the|your|our|every|and|of|is|are|to|in|on|by|from|who|which|we|you|its|it's|a|an|this|these|those|perfected|crafted|designed|created)\b/i;

/** Could this cell be a product name? `strict` adds the tagline filter (no picture right next to it). */
function nameLike(text, strict) {
  const t = text.trim();
  if (t.length < 3 || t.length > 40) return false;
  if ((t.match(/[A-Za-z]/g) || []).length < 3) return false;
  if (/^\d/.test(t) || isSizeText(t) || /\d{3,}\s*(mm|cm)/i.test(t)) return false;
  if (NOT_A_NAME.test(t)) return false;
  if (/[.!?,;]$/.test(t) || /,/.test(t)) return false;
  // Product names are short; a longer line under a picture is a tagline ("Where Serenity Meets Signature Style").
  if (t.split(/\s+/).length > 4) return false;
  if (strict && PHRASE_WORDS.test(t)) return false;
  return true;
}

/** "BELLEZA BEIGE -END" -> "BELLEZA BEIGE-END". The name is kept as printed otherwise. */
export const tidyName = (t) => String(t).replace(/\s+/g, ' ').replace(/\s+-\s*(?=[A-Za-z])/g, '-').replace(/[-\s]+$/, '').trim();
const nameKey = (t) => tidyName(t).toLowerCase().replace(/[^a-z0-9]/g, '');

// ── Pictures ───────────────────────────────────────────────────────────────────────────
const overlapX = (img, c) => {
  const cx = (c.x + c.x1) / 2;
  const pad = Math.max(10, img.w * 0.1);
  return cx >= img.x - pad && cx <= img.x + img.w + pad;
};
/** Vertical distance from a text cell to a picture's top or bottom edge (0 when inside). */
const gapY = (img, c) => (c.y > img.y + img.h ? c.y - (img.y + img.h) : c.y < img.y ? img.y - c.y : 0);

// ── Main ───────────────────────────────────────────────────────────────────────────────
/**
 * @param {Buffer} pdfBuffer
 * @param {{ dir: string, onProgress?: Function, isCancelled?: () => boolean }} opts
 * @returns {{ pageCount, drafts, defaults, skippedPages, unmatchedPages, warnings, images, hasText }}
 *   Same shape as designCatalogueService.analyseCatalogue. `drafts` is empty when the PDF has
 *   no usable text layer.
 */
export async function analyseTextCatalogue(pdfBuffer, { dir, onProgress = () => {}, isCancelled = () => false }) {
  const pages = []; // per page: { cells, sizeInfo, thickness, labels, collection, entries }
  const images = {};
  let textChars = 0;

  // Quick text-only pass: a scanned PDF has no text layer, so skip the slow picture decoding.
  // It also spots price lists (codes and prices on every page), which this reader is not for.
  let quickChars = 0;
  let priceCells = 0;
  await readPdfPages(pdfBuffer, (info) => {
    quickChars += info.text.reduce((n, t) => n + t.s.trim().length, 0);
    for (const c of toCells(info.text)) if (PRICE_OR_CODE.test(c.text)) priceCells += 1;
  }, { images: false });
  const empty = { pageCount: 0, drafts: [], defaults: {}, skippedPages: [], unmatchedPages: [], warnings: [], images };
  if (quickChars < 20) return { ...empty, hasText: false };
  if (priceCells >= 15) return { ...empty, hasText: true, priceList: true };

  // Pass 1: read every page, decide names locally, write the chosen pictures to disk.
  const pageCount = await readPdfPages(pdfBuffer, async (info, index, total) => {
    if (isCancelled()) throw Object.assign(new Error('Cancelled.'), { status: 499 });
    onProgress({ stage: 'Reading pages', done: index, total });
    const cells = toCells(info.text);
    textChars += cells.reduce((n, c) => n + c.text.length, 0);
    const pics = info.images.filter((im) => im.pixels && im.w >= MIN_PICTURE_SIDE && im.h >= MIN_PICTURE_SIDE);
    pages.push({
      page: index + 1,
      area: info.width * info.height,
      cells,
      pics: pics.map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, full: p.full })),
      sizeInfo: pageSize(cells),
      thickness: pageThickness(cells),
      labels: pageLabels(cells),
      collection: pageCollection(cells),
    });
    // Keep every usable picture of the page on disk; unused ones are deleted at the end.
    const saved = [];
    for (const [n, p] of pics.entries()) {
      const id = `t${index + 1}_${n + 1}`;
      try {
        const jpeg = await pixelsToJpeg(p.pixels, { maxSide: 2400, quality: 88 });
        const file = path.join(dir, `${id}.jpg`);
        const thumb = path.join(dir, `${id}.thumb.jpg`);
        await fs.writeFile(file, jpeg);
        await fs.writeFile(thumb, await sharp(jpeg).resize({ width: 520, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer());
        const meta = await sharp(jpeg).metadata();
        images[id] = { file, thumb, width: meta.width, height: meta.height, bytes: jpeg.length };
        saved.push(id);
      } catch { saved.push(null); }
    }
    pages[pages.length - 1].picIds = saved;
  });

  const result = { pageCount, drafts: [], defaults: {}, skippedPages: [], unmatchedPages: [], warnings: [], images, hasText: textChars >= 20 };
  if (!result.hasText) return cleanup(result);

  // Text that repeats on many pages is a header or footer ("QUARTZ", the brand, the collection).
  const pageCountOf = new Map();
  for (const p of pages) for (const k of new Set(p.cells.map((c) => nameKey(c.text)))) pageCountOf.set(k, (pageCountOf.get(k) || 0) + 1);
  const boilerLimit = Math.max(4, Math.ceil(pages.length * 0.25));
  const isBoiler = (text) => (pageCountOf.get(nameKey(text)) || 0) >= boilerLimit;

  // Pass 2: names per page.
  for (const p of pages) {
    p.entries = []; // { name, picIdx: [..], kind: 'caption'|'showcase'|'photo' }
    const skip = new Set([...(p.collection?.cells || [])]);
    const candidates = p.cells.filter((c) => !skip.has(c) && !isBoiler(c.text));
    const used = new Set();

    // a) captions: name right under or over a picture that is not the page background.
    const framed = p.pics.map((im, i) => ({ ...im, i })).filter((im) => !im.full);
    for (const c of candidates) {
      if (!nameLike(c.text, false)) continue;
      let best = null;
      for (const im of framed) {
        if (!overlapX(im, c)) continue;
        const g = gapY(im, c);
        if (g === 0 || g > Math.max(28, 3.5 * c.h)) continue;
        // The caption must be the text nearest to the picture edge (not a line further down).
        if (!best || g < best.g) best = { im, g };
      }
      if (!best) continue;
      const closer = candidates.some((d) => d !== c && overlapX(best.im, d) && gapY(best.im, d) > 0 && gapY(best.im, d) < best.g
        && Math.sign(d.y - best.im.y) === Math.sign(c.y - best.im.y) && nameLike(d.text, false));
      if (closer) continue;
      p.entries.push({ name: tidyName(c.text), picIdx: [best.im.i], kind: 'caption', cell: c });
      used.add(c);
    }

    // b) showcase: one detail page per product.
    if (!p.entries.length && p.sizeInfo && Object.keys(p.labels).length) {
      const names = candidates.filter((c) => !used.has(c) && nameLike(c.text, true));
      if (names.length === 1) {
        const order = p.pics.map((im, i) => ({ ...im, i })).sort((a, b) => (a.full - b.full) || (b.w * b.h - a.w * a.h));
        p.entries.push({ name: tidyName(names[0].text), picIdx: order.map((o) => o.i), kind: 'showcase', cell: names[0] });
      }
    }

    // c) photo page: one big picture, the name and hardly anything else.
    if (!p.entries.length && p.pics.length) {
      const words = candidates.filter((c) => !/^\d+$/.test(c.text));
      const names = words.filter((c) => nameLike(c.text, true));
      const biggest = p.pics.map((im, i) => ({ ...im, i })).sort((a, b) => b.w * b.h - a.w * a.h)[0];
      const bigEnough = biggest.w * biggest.h >= 0.5 * p.area;
      if (names.length === 1 && words.length <= 3 && bigEnough) {
        p.entries.push({ name: tidyName(names[0].text), picIdx: [biggest.i], kind: 'photo', cell: names[0] });
      }
    }
  }

  // Pass 3: merge by name, fill specs from the page, then from the page before, then the PDF.
  const common = (vals) => {
    const m = new Map(); vals.filter(Boolean).forEach((v) => m.set(v, (m.get(v) || 0) + 1));
    return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  };
  const docSize = common(pages.map((p) => p.sizeInfo?.size));
  const docThickness = common(pages.map((p) => p.thickness || p.sizeInfo?.thickness));
  const docCollection = common(pages.map((p) => p.collection?.name));
  const docSurface = common(pages.map((p) => p.labels.surface || p.labels.finish));

  const products = new Map();
  let last = { size: '', thickness: '', collection: '', surface: '' };
  for (const p of pages) {
    const own = {
      size: p.sizeInfo?.size || '',
      thickness: p.thickness || p.sizeInfo?.thickness || '',
      collection: p.collection?.name || '',
      surface: p.labels.surface || p.labels.finish || '',
    };
    // A photo page carries no specs; it belongs to the product page before it.
    const ctx = {
      size: own.size || last.size, thickness: own.thickness || last.thickness,
      collection: own.collection || last.collection, surface: own.surface || last.surface,
    };
    if (p.entries.some((e) => e.kind !== 'photo')) last = ctx;
    for (const e of p.entries) {
      const key = nameKey(e.name);
      if (!key) continue;
      let prod = products.get(key);
      if (!prod) {
        prod = { name: e.name, firstPage: p.page, pages: new Set(), pics: [], kinds: new Set(), size: '', thickness: '', collection: '', surface: '', specsFromPage: false };
        products.set(key, prod);
      }
      prod.pages.add(p.page);
      prod.kinds.add(e.kind);
      // Specs from a real product page beat specs inherited by a photo page.
      if (e.kind !== 'photo' || !prod.specsFromPage) {
        for (const k of ['size', 'thickness', 'collection', 'surface']) if (ctx[k] && (!prod[k] || e.kind !== 'photo')) prod[k] = ctx[k];
        if (e.kind !== 'photo') prod.specsFromPage = !!own.size;
      }
      for (const i of e.picIdx) {
        const id = p.picIds[i];
        if (!id || prod.pics.some((x) => x.id === id)) continue;
        prod.pics.push({ id, page: p.page, kind: e.kind === 'photo' || p.pics[i].full ? 'room' : 'main' });
      }
    }
  }

  const usedIds = new Set();
  for (const prod of products.values()) {
    if (!prod.pics.length) continue;
    // Product pictures first, room scenes after.
    const pics = [...prod.pics.filter((x) => x.kind === 'main'), ...prod.pics.filter((x) => x.kind === 'room')].slice(0, MAX_IMAGES_PER_PRODUCT);
    pics.forEach((x) => usedIds.add(x.id));
    const flags = [];
    if (!prod.size) flags.push({ code: 'size_missing', message: 'No size was printed for this design. Enter it.' });
    else if (!prod.specsFromPage) flags.push({ code: 'size_inherited', message: `Size ${prod.size} was taken from the catalogue, not from this design's own page. Check it.` });
    if (prod.kinds.size === 1 && prod.kinds.has('photo')) flags.push({ code: 'low_name_confidence', message: 'The name was read from a photo page only. Check that it is a product.' });
    const sorted = [...prod.pages].sort((a, b) => a - b);
    result.drafts.push({
      id: `d${prod.firstPage}_${result.drafts.length + 1}`,
      pages: { design: sorted[0], room: sorted.find((n) => n !== sorted[0]) || null },
      ocrName: prod.name,
      fields: {
        name: prod.name,
        design: prod.name,
        surface: prod.surface,
        description: '',
        // Only values printed for this design (or its page group). PDF-wide values go in defaults.
        size: prod.size,
        thickness: prod.thickness,
        collection: prod.collection,
      },
      flags,
      images: pics.map((x, n) => ({
        id: x.id, width: images[x.id].width, height: images[x.id].height, kind: n === 0 ? 'main' : x.kind, page: x.page,
        label: n === 0 ? 'Main picture' : x.kind === 'room' ? 'Room scene' : `Picture ${n + 1}`,
      })),
      mainImageId: pics[0].id,
    });
  }

  result.defaults = Object.fromEntries(Object.entries({ size: docSize, thickness: docThickness, collection: docCollection, surface: docSurface }).filter(([, v]) => v));
  for (const p of pages) if (!p.entries.length) result.skippedPages.push({ page: p.page, reason: p.pics.length ? 'No product name next to the pictures (cover, intro or brand page).' : 'No pictures on this page.' });
  if (result.drafts.length) result.warnings.push(`Read ${result.drafts.length} design(s) from the text printed in the PDF. Check names and sizes before saving.`);
  onProgress({ stage: 'Done', done: pageCount, total: pageCount });
  return cleanup(result, usedIds);

  async function cleanup(res, keep = new Set()) {
    for (const [id, im] of Object.entries(images)) {
      if (keep.has(id)) continue;
      await fs.rm(im.file, { force: true }).catch(() => {});
      await fs.rm(im.thumb, { force: true }).catch(() => {});
      delete images[id];
    }
    return res;
  }
}
