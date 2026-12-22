/**
 * Design catalogue PDF reader.
 *
 * Reads a "design catalogue" PDF whose pages are flattened pictures (for example the
 * MasterArt poster catalogue) and turns it into product DRAFTS: a name, a few specs and the
 * cropped images of each design. It never writes to the database and never touches the
 * public uploads folder. Everything it produces lives in the job directory it is given.
 *
 * Page types this reader understands (all measured on a 1653 x 1170 reference page):
 *   A  "design spread"  main design (left), tile-split view (middle), room scene (right),
 *                       and a footer with "Design Name : X" and "Surface : Y".
 *   B  "room page"      one full-page room photo, with "Design Name : X" under it.
 * Anything else (cover, about, specification pages) is skipped, and the last pages are
 * searched for a "Technical Specification" page that supplies default specs.
 *
 * No PDF renderer is needed: each catalogue page is one embedded image, so the image bytes
 * are read straight out of the PDF with pdf-lib. Text comes from Tesseract OCR run on small
 * cropped regions only, which is fast and much more accurate than reading whole pages.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { PDFDocument, PDFName, PDFDict, PDFRawStream } from 'pdf-lib';
import { analyseTextCatalogue } from './catalogueTextReader.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TESSDATA_DIR = path.join(__dirname, '..', 'node_modules', '@tesseract.js-data', 'eng', '4.0.0_best_int');

// ── Layout (pixels on the 1653 x 1170 reference page) ───────────────────────────────────
export const REF_W = 1653;
export const REF_H = 1170;
const BOX = {
  // [left, top, width, height]
  main: [47, 86, 417, 832],
  tile: [519, 418, 253, 503],
  roomSpread: [845, 17, 789, 1011],
  roomFull: [48, 48, 1557, 1011],
  aName: [40, 968, 470, 56],
  aSurface: [505, 965, 520, 60],
  aSizes: [40, 920, 800, 34],
  aDescription: [510, 185, 300, 260],
  bName: [130, 1075, 520, 65],
  bFooterClear: [130, 1070, 470, 60],
  aGap: [480, 20, 340, 80], // blank paper above the tagline on a design page, picture on a room page
};
const WHITE_BELOW = 246; // a pixel at or above this brightness counts as paper white
const MAX_OCR_PAGE_PIXELS = 40e6;

export class CatalogueError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ── Text clean-up (pure functions, exported for tests) ──────────────────────────────────
const SHORT_WORDS = new Set(['a', 'an', 'of', 'to', 'in', 'on', 'at', 'is', 'it', 'as', 'by', 'or', 'so', 'we', 'us', 'if', 'no', 'up', 'my', 'be', 'he', 'me', 'i']);
const isJunkToken = (t) => {
  const bare = t.replace(/[^A-Za-z0-9]/g, '');
  if (!bare) return true;
  if (/\d/.test(bare)) return true;
  if (bare.length <= 2 && !SHORT_WORDS.has(bare.toLowerCase())) return true;
  if (bare.length >= 2 && bare === bare.toUpperCase() && bare.length <= 4 && !SHORT_WORDS.has(bare.toLowerCase())) return true;
  return false;
};

export function titleCaseWord(w) {
  return w.length ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w;
}

/** "Design Name : AutumnHaven" / "DIVINE COUPLE" -> "Autumn Haven" / "Divine Couple". */
export function cleanDesignName(raw = '') {
  let t = String(raw).replace(/\r?\n/g, ' ');
  t = t.replace(/^[\s|_\-~]*d\w{0,3}\s*ign\s*name\s*[:;.\-=]?\s*/i, '');
  t = t.replace(/^[\s:;|_.\-]+/, '').replace(/[|_~]+/g, ' ');
  t = t.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim();
  t = t.replace(/[^A-Za-z0-9&'()\- ]/g, '').trim();
  t = t.split(' ').map((w) => (w.length > 1 && w === w.toUpperCase() && /[A-Z]/.test(w) ? titleCaseWord(w) : w)).join(' ');
  return t;
}

export const isPlaceholderName = (name) => /^(poster|design|untitled|sample|image|img|new design)\s*[-_#]?\s*0*\d*$/i.test(String(name || '').trim());

/** "Surface : Gloster mosaic art a" -> "Gloster mosaic art". */
export function cleanSurface(raw = '') {
  let t = String(raw).replace(/\r?\n/g, ' ').replace(/^[\s|_\-~]*s\w{0,2}rface\s*[:;.\-=]?\s*/i, '');
  t = t.replace(/[|_~:;]+/g, ' ').replace(/\s+/g, ' ').trim();
  const tokens = t.split(' ').filter(Boolean);
  while (tokens.length && isJunkToken(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(' ').replace(/[^A-Za-z0-9&'()\- ]/g, '').trim();
}

/** Remove OCR noise from a description. Returns '' when the text does not look like prose. */
export function cleanDescription(raw = '', confidence = 0) {
  let t = String(raw).replace(/[\u201c\u201d]/g, '\"').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
  t = t.replace(/\s+([,.;:!?])/g, '$1');
  const tokens = t.split(' ').filter(Boolean);
  while (tokens.length && isJunkToken(tokens[tokens.length - 1])) tokens.pop();
  t = tokens.join(' ').replace(/[,;:\-\u2014]+$/, '').trim();
  if (t && !/[.!?]$/.test(t)) t += '.';
  const words = t.split(' ').filter((w) => /[A-Za-z]{2,}/.test(w));
  const letters = (t.match(/[A-Za-z]/g) || []).length;
  if (confidence < 70 || words.length < 8 || letters / Math.max(t.length, 1) < 0.7) return '';
  return t;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function similarity(a, b) {
  const x = norm(a); const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const dp = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)]);
  for (let j = 0; j <= y.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= x.length; i += 1) {
    for (let j = 1; j <= y.length; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
  }
  return 1 - dp[x.length][y.length] / Math.max(x.length, y.length);
}

/** Read the "Technical Specification" page text into default product values. */
export function parseSpecText(text = '') {
  const t = String(text).replace(/\s+/g, ' ');
  const out = {};
  const size = t.match(/tile\s*size\s*[-:\u2013]?\s*(\d{2,4})\s*[x\u00d7*]\s*(\d{2,4})\s*mm/i);
  if (size) out.size = `${size[1]}x${size[2]}`;
  const thick = t.match(/thickness\s*[-:\u2013]?\s*(\d{1,2}(?:\.\d)?)\s*mm/i);
  if (thick) out.thickness = `${thick[1]}mm`;
  const pcs = t.match(/(\d{1,3})\s*tiles?\b/i);
  if (pcs) out.pcs_per_box = Number(pcs[1]);
  // OCR often reads "31 sq." as "315q.", so accept 5 for s and fall back to the square-metre figure.
  const sqft = t.match(/(\d{1,3}(?:\.\d+)?)\s*[s5]q\.?\s*ft/i);
  const sqm = t.match(/(\d{1,2}\.\d{1,2})\s*[s5]q\.?\s*m/i);
  if (sqft) out.sqft_per_box = Number(sqft[1]);
  else if (sqm) out.sqft_per_box = Math.round(Number(sqm[1]) * 10.7639);
  const kg = t.match(/(\d{1,3}(?:\.\d+)?)\s*kg/i);
  if (kg) out.weight_per_box = Number(kg[1]);
  return out;
}

// ── PDF -> page images ──────────────────────────────────────────────────────────────────
const nameOf = (v) => (v instanceof PDFName ? v.decodeText() : String(v || ''));

/** Opens the PDF and returns { pageCount, getPageImage(i) }. Each page must hold one image. */
export async function openCataloguePdf(buffer) {
  let pdf;
  try {
    pdf = await PDFDocument.load(buffer, { updateMetadata: false });
  } catch (err) {
    const locked = /encrypt/i.test(err?.message || '');
    throw new CatalogueError(locked
      ? 'This PDF is password-protected. Remove the password and upload it again.'
      : 'This PDF could not be opened. It may be damaged or not a real PDF.');
  }
  const pages = pdf.getPages();
  if (!pages.length) throw new CatalogueError('The PDF has no pages.');

  const getPageImage = async (index) => {
    const page = pages[index];
    const xobjects = page.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict);
    let best = null;
    for (const [key] of xobjects?.entries() || []) {
      const obj = xobjects.lookup(key);
      if (!(obj instanceof PDFRawStream)) continue;
      if (obj.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
      const w = obj.dict.lookup(PDFName.of('Width'))?.asNumber?.() || 0;
      const h = obj.dict.lookup(PDFName.of('Height'))?.asNumber?.() || 0;
      if (!best || w * h > best.w * best.h) best = { obj, w, h };
    }
    if (!best) return null; // a page without a picture (not a flattened catalogue page)
    const { obj, w, h } = best;
    if (w * h > MAX_OCR_PAGE_PIXELS) throw new CatalogueError(`Page ${index + 1} is too large to process.`);
    const filterRaw = obj.dict.lookup(PDFName.of('Filter'));
    const filter = Array.isArray(filterRaw?.asArray?.()) ? nameOf(filterRaw.asArray()[0]) : nameOf(filterRaw);
    if (filter === 'DCTDecode') return { buffer: Buffer.from(obj.contents), width: w, height: h };
    if (filter === 'FlateDecode' && !obj.dict.lookup(PDFName.of('DecodeParms'))) {
      const cs = nameOf(obj.dict.lookup(PDFName.of('ColorSpace')));
      const channels = cs === 'DeviceGray' ? 1 : cs === 'DeviceRGB' ? 3 : 0;
      if (channels) {
        const raw = zlib.inflateSync(Buffer.from(obj.contents));
        const png = await sharp(raw, { raw: { width: w, height: h, channels } }).jpeg({ quality: 92 }).toBuffer();
        return { buffer: png, width: w, height: h };
      }
    }
    return { unsupported: `image encoding ${filter || 'unknown'}`, width: w, height: h };
  };
  /**
   * Generic extraction for any PDF: every embedded picture on the page, as a decodable buffer.
   * Pictures that use an encoding we cannot decode (JPEG2000, indexed colour, CMYK Flate) are counted in `skipped`.
   */
  const getAllPageImages = async (index) => {
    const page = pages[index];
    const xobjects = page.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict);
    const found = []; let skipped = 0;
    for (const [key] of xobjects?.entries() || []) {
      const obj = xobjects.lookup(key);
      if (!(obj instanceof PDFRawStream)) continue;
      if (obj.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
      const w = obj.dict.lookup(PDFName.of('Width'))?.asNumber?.() || 0;
      const h = obj.dict.lookup(PDFName.of('Height'))?.asNumber?.() || 0;
      if (w < MIN_IMAGE_SIDE || h < MIN_IMAGE_SIDE || w * h > MAX_OCR_PAGE_PIXELS) continue;
      try {
        const filterRaw = obj.dict.lookup(PDFName.of('Filter'));
        const filter = typeof filterRaw?.asArray === 'function' ? nameOf(filterRaw.asArray()[0]) : nameOf(filterRaw);
        if (filter === 'DCTDecode') { found.push({ buffer: Buffer.from(obj.contents), width: w, height: h }); continue; }
        if (filter !== 'FlateDecode') { skipped += 1; continue; }
        const bpc = obj.dict.lookup(PDFName.of('BitsPerComponent'))?.asNumber?.() || 8;
        let channels = 0;
        const csObj = obj.dict.lookup(PDFName.of('ColorSpace'));
        if (csObj instanceof PDFName) channels = { DeviceGray: 1, DeviceRGB: 3 }[csObj.decodeText()] || 0;
        else if (typeof csObj?.lookup === 'function') {
          const kind = nameOf(csObj.lookup(0));
          if (kind === 'ICCBased') channels = csObj.lookup(1)?.dict?.lookup(PDFName.of('N'))?.asNumber?.() || 0;
          else if (kind === 'CalRGB') channels = 3;
          else if (kind === 'CalGray') channels = 1;
        }
        if (bpc !== 8 || ![1, 3].includes(channels)) { skipped += 1; continue; }
        let parms = obj.dict.lookup(PDFName.of('DecodeParms'));
        if (parms && typeof parms.asArray === 'function') parms = parms.lookup(0, PDFDict);
        const predictor = parms?.lookup?.(PDFName.of('Predictor'))?.asNumber?.() || 1;
        let raw = zlib.inflateSync(Buffer.from(obj.contents));
        if (predictor >= 10) raw = unfilterPng(raw, w, h, channels);
        else if (predictor !== 1) { skipped += 1; continue; }
        if (raw.length < w * h * channels) { skipped += 1; continue; }
        const jpeg = await sharp(raw, { raw: { width: w, height: h, channels } }).jpeg({ quality: 92 }).toBuffer();
        found.push({ buffer: jpeg, width: w, height: h });
      } catch { skipped += 1; }
    }
    return { images: found.sort((a, b) => b.width * b.height - a.width * a.height), skipped };
  };
  return { pageCount: pages.length, getPageImage, getAllPageImages };
}

const MIN_IMAGE_SIDE = 150;

/** Undo PNG row filters used by PDF predictors 10-15 (8-bit samples). */
function unfilterPng(data, width, height, channels) {
  const bpp = channels; const rowLen = width * channels;
  const out = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const ft = data[y * (rowLen + 1)];
    const src = y * (rowLen + 1) + 1; const dst = y * rowLen;
    for (let x = 0; x < rowLen; x += 1) {
      const a = x >= bpp ? out[dst + x - bpp] : 0;
      const b = y > 0 ? out[dst - rowLen + x] : 0;
      const c = x >= bpp && y > 0 ? out[dst - rowLen + x - bpp] : 0;
      let v = data[src + x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[dst + x] = v & 255;
    }
  }
  return out;
}

// ── OCR ─────────────────────────────────────────────────────────────────────────────────
export async function createOcr() {
  const cachePath = path.join(os.tmpdir(), 'bdm-tesseract-cache');
  await fs.mkdir(cachePath, { recursive: true });
  const worker = await Tesseract.createWorker('eng', 1, { langPath: TESSDATA_DIR, gzip: true, cachePath, logger: () => {} });
  const scaleBox = (box, s) => ({ left: Math.round(box[0] * s), top: Math.round(box[1] * s), width: Math.round(box[2] * s), height: Math.round(box[3] * s) });
  return {
    /** OCR a region of a page. Returns { text, confidence }. */
    async read(pageBuffer, box, s, psm = Tesseract.PSM.SINGLE_LINE, zoom = 2) {
      const region = scaleBox(box, s);
      const input = await sharp(pageBuffer).extract(region).grayscale().resize({ width: region.width * zoom }).normalise().sharpen().png().toBuffer();
      await worker.setParameters({ tessedit_pageseg_mode: psm });
      const { data } = await worker.recognize(input);
      return { text: String(data.text || '').replace(/\s+/g, ' ').trim(), confidence: Math.round(data.confidence || 0) };
    },
    async readWholePage(pageBuffer) {
      const input = await sharp(pageBuffer).grayscale().normalise().png().toBuffer();
      await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.AUTO });
      const { data } = await worker.recognize(input);
      return String(data.text || '');
    },
    terminate: () => worker.terminate().catch(() => {}),
    scaleBox,
  };
}

// ── Page classification (pixels only, no OCR) ───────────────────────────────────────────
async function pageSignals(pageBuffer, s) {
  const smallW = 207;
  const { data, info } = await sharp(pageBuffer).resize({ width: smallW }).grayscale().raw().toBuffer({ resolveWithObject: true });
  const k = info.width / (REF_W * s);
  const frac = (box) => {
    const x0 = Math.max(0, Math.floor(box[0] * s * k)); const y0 = Math.max(0, Math.floor(box[1] * s * k));
    const x1 = Math.min(info.width, Math.ceil((box[0] + box[2]) * s * k)); const y1 = Math.min(info.height, Math.ceil((box[1] + box[3]) * s * k));
    let non = 0; let total = 0;
    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) { total += 1; if (data[y * info.width + x] < WHITE_BELOW) non += 1; }
    return total ? non / total : 0;
  };
  return { main: frac(BOX.main), roomSpread: frac(BOX.roomSpread), roomFull: frac(BOX.roomFull), footer: frac(BOX.bFooterClear), gap: frac(BOX.aGap) };
}
export const classifySignals = (g) => {
  if (g.main >= 0.85 && g.roomSpread >= 0.85 && g.gap < 0.1) return 'A';
  if (g.roomFull >= 0.8 && g.footer < 0.45) return 'B';
  return null;
};

// ── Generic fallback: any PDF with pictures ─────────────────────────────────────────────
/** First readable line of OCR text that looks like a title. */
export function guessTitle(text = '') {
  const line = String(text).split(/\r?\n/).map((l) => l.replace(/[^A-Za-z0-9&'()\- ]/g, ' ').replace(/\s+/g, ' ').trim())
    .find((l) => (l.match(/[A-Za-z]/g) || []).length >= 4 && l.length <= 50 && l.split(' ').some((w) => w.length >= 3));
  return line ? cleanDesignName(line) : '';
}

async function analyseGenericPdf(pdf, ocr, { dir, onProgress, isCancelled }) {
  const images = {}; const drafts = []; const skippedPages = []; const warnings = [];
  for (let i = 0; i < pdf.pageCount; i += 1) {
    if (isCancelled()) throw new CatalogueError('Cancelled.', 499);
    const pageNo = i + 1;
    onProgress({ stage: 'Extracting pictures', done: i, total: pdf.pageCount });
    await sleepTick();
    let got;
    try { got = await pdf.getAllPageImages(i); } catch { skippedPages.push({ page: pageNo, reason: 'Could not read the page.' }); continue; }
    if (!got.images.length) { skippedPages.push({ page: pageNo, reason: got.skipped ? 'Pictures use an unsupported format.' : 'No pictures on this page.' }); continue; }

    const gallery = [];
    for (const [n, im] of got.images.slice(0, 8).entries()) {
      const id = `p${pageNo}_img${n + 1}`;
      const file = path.join(dir, `${id}.jpg`); const thumb = path.join(dir, `${id}.thumb.jpg`);
      const jpeg = await sharp(im.buffer).rotate().flatten({ background: '#ffffff' })
        .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
      await fs.writeFile(file, jpeg);
      await fs.writeFile(thumb, await sharp(jpeg).resize({ width: 520, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer());
      const meta = await sharp(jpeg).metadata();
      images[id] = { file, thumb, width: meta.width, height: meta.height, bytes: jpeg.length };
      gallery.push({ id, width: meta.width, height: meta.height, kind: n === 0 ? 'main' : 'other', page: pageNo, label: n === 0 ? 'Main picture' : `Picture ${n + 1}` });
    }

    // Name: first title-like line OCR finds on the biggest picture. Often empty, then the user types it.
    let name = ''; let conf = 0;
    try {
      const small = await sharp(got.images[0].buffer).resize({ width: 1400, withoutEnlargement: true }).toBuffer();
      const text = await ocr.readWholePage(small);
      name = guessTitle(text); conf = name ? 60 : 0;
    } catch { /* name stays empty */ }
    const flags = [{ code: name ? 'low_name_confidence' : 'name_missing', message: name ? 'The name was guessed from text in the picture. Check the spelling.' : 'No name could be read from this page. Type it in.' }];
    if (got.skipped) flags.push({ code: 'some_images_skipped', message: `${got.skipped} picture(s) on this page use an unsupported format and were left out.` });
    drafts.push({ id: `d${pageNo}`, pages: { design: pageNo, room: null }, ocrName: name, fields: { name, design: name, surface: '', description: '' }, flags, images: gallery, mainImageId: gallery[0].id, _conf: conf });
    await sleepTick();
  }
  if (drafts.length) warnings.push('This PDF is not in the BDM catalogue layout, so each page with pictures became one product. Names are guesses and details are blank. Review and edit before saving.');
  drafts.forEach((d) => { delete d._conf; });
  onProgress({ stage: 'Done', done: pdf.pageCount, total: pdf.pageCount });
  return { pageCount: pdf.pageCount, drafts, defaults: {}, skippedPages, unmatchedPages: [], warnings, images };
}

// ── Main entry ──────────────────────────────────────────────────────────────────────────
const sleepTick = () => new Promise((r) => setImmediate(r));

/**
 * @param {Buffer} pdfBuffer
 * @param {{ dir: string, onProgress?: Function, isCancelled?: () => boolean }} opts
 * @returns {Promise<{ pageCount, drafts, defaults, skippedPages, unmatchedPages, warnings, images }>}
 *   `images` maps image id -> { file, thumb } (absolute paths inside opts.dir).
 */
export async function analyseCatalogue(pdfBuffer, { dir, onProgress = () => {}, isCancelled = () => false }) {
  const pdf = await openCataloguePdf(pdfBuffer);

  // 1. Catalogues with a text layer: names, size and specs are printed as real text, so read
  //    them exactly instead of guessing with OCR. Scanned / flattened PDFs return no drafts here.
  try {
    const fromText = await analyseTextCatalogue(pdfBuffer, { dir, onProgress, isCancelled });
    if (fromText.priceList) {
      throw new CatalogueError('This PDF is a price list: it shows product codes and prices, not one design per picture. Close this and choose Import > "PDF price list" instead. That option reads the names, codes, sizes and prices from it.');
    }
    if (fromText.drafts.length) { delete fromText.hasText; return fromText; }
  } catch (err) {
    if (err instanceof CatalogueError) throw err;
    if (isCancelled()) throw new CatalogueError('Cancelled.', 499);
    console.warn('[catalogue-import] text-layer read failed, falling back to OCR:', err.message);
  }

  // 2. Picture-only PDFs: the BDM MasterArt layout reader, then the generic OCR fallback.
  const ocr = await createOcr();
  const images = {};
  const warnings = [];
  const skippedPages = [];
  const spreads = []; // type A
  const roomPages = []; // type B
  let lastDesignPage = 0;
  const unreadable = [];

  const saveCrop = async (pageBuffer, box, s, id, thumbWidth) => {
    const region = ocr.scaleBox(box, s);
    const file = path.join(dir, `${id}.jpg`);
    const thumb = path.join(dir, `${id}.thumb.jpg`);
    const crop = await sharp(pageBuffer).extract(region).jpeg({ quality: 90 }).toBuffer();
    await fs.writeFile(file, crop);
    await fs.writeFile(thumb, await sharp(crop).resize({ width: thumbWidth, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer());
    images[id] = { file, thumb, width: region.width, height: region.height, bytes: crop.length };
    return { id, width: region.width, height: region.height };
  };

  try {
    for (let i = 0; i < pdf.pageCount; i += 1) {
      if (isCancelled()) throw new CatalogueError('Cancelled.', 499);
      const pageNo = i + 1;
      onProgress({ stage: 'Reading pages', done: i, total: pdf.pageCount });
      await sleepTick();
      let img;
      try { img = await pdf.getPageImage(i); } catch (err) {
        if (err instanceof CatalogueError) throw err;
        skippedPages.push({ page: pageNo, reason: 'Could not read the page image.' }); continue;
      }
      if (!img || img.unsupported) { skippedPages.push({ page: pageNo, reason: img?.unsupported ? `Unsupported ${img.unsupported}.` : 'Page has no picture.' }); continue; }
      const s = img.width / REF_W;
      if (Math.abs(img.height / img.width - REF_H / REF_W) > 0.02) { skippedPages.push({ page: pageNo, reason: 'Page shape does not match the catalogue layout.' }); continue; }

      const kind = classifySignals(await pageSignals(img.buffer, s));
      if (kind === 'A') {
        const nameRead = await ocr.read(img.buffer, BOX.aName, s);
        let surfaceRead = await ocr.read(img.buffer, BOX.aSurface, s);
        if (!cleanSurface(surfaceRead.text)) surfaceRead = await ocr.read(img.buffer, BOX.aSurface, s, Tesseract.PSM.SINGLE_LINE, 3);
        const sizesRead = await ocr.read(img.buffer, BOX.aSizes, s);
        const descRead = await ocr.read(img.buffer, BOX.aDescription, s, Tesseract.PSM.SINGLE_BLOCK);
        const main = await saveCrop(img.buffer, BOX.main, s, `p${pageNo}_main`, 380);
        const tile = await saveCrop(img.buffer, BOX.tile, s, `p${pageNo}_tile`, 300);
        const room = await saveCrop(img.buffer, BOX.roomSpread, s, `p${pageNo}_roomspread`, 520);
        spreads.push({
          page: pageNo,
          name: cleanDesignName(nameRead.text),
          nameConfidence: nameRead.confidence,
          surface: cleanSurface(surfaceRead.text),
          surfaceConfidence: surfaceRead.confidence,
          panelMentioned: /1200\s*[x\u00d7]\s*2400/i.test(sizesRead.text),
          description: cleanDescription(descRead.text, descRead.confidence),
          images: { main, tile, roomSpread: room },
        });
        lastDesignPage = pageNo;
      } else if (kind === 'B') {
        const nameRead = await ocr.read(img.buffer, BOX.bName, s, Tesseract.PSM.SINGLE_BLOCK);
        if (!/name/i.test(nameRead.text) && !/design/i.test(nameRead.text)) { skippedPages.push({ page: pageNo, reason: 'Full-page picture without a design name (cover or brand page).' }); continue; }
        const room = await saveCrop(img.buffer, BOX.roomFull, s, `p${pageNo}_room`, 520);
        roomPages.push({ page: pageNo, name: cleanDesignName(nameRead.text), nameConfidence: nameRead.confidence, image: room });
        lastDesignPage = pageNo;
      } else {
        skippedPages.push({ page: pageNo, reason: 'Introduction, brand or information page.' });
        // Pages after the last design may hold the technical specification.
        unreadable.push({ page: pageNo, buffer: pageNo > Math.max(lastDesignPage, 1) ? img.buffer : null });
      }
      await sleepTick();
    }

    // Default specs: read pages that follow the last design page.
    onProgress({ stage: 'Reading specifications', done: pdf.pageCount, total: pdf.pageCount });
    let defaults = {};
    for (const p of unreadable.filter((u) => u.buffer && u.page > lastDesignPage).slice(0, 3)) {
      const text = await ocr.readWholePage(p.buffer);
      if (/specification|thickness|tile\s*size/i.test(text)) { defaults = { ...defaults, ...parseSpecText(text) }; }
    }
    if (!Object.keys(defaults).length) warnings.push('No technical specification page was found, so tile size, thickness and box details are blank. Fill them in before saving.');

    // Surface: most common reading, used to repair near-misses and blanks.
    const counts = new Map();
    spreads.forEach((d) => { const key = d.surface.toLowerCase(); if (key && d.surfaceConfidence >= 70) counts.set(key, (counts.get(key) || 0) + 1); });
    const topSurface = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const canonicalSurface = topSurface ? spreads.find((d) => d.surface.toLowerCase() === topSurface).surface : '';

    // Pair each spread with its full-page room photo (the page right after it, same design name).
    const unmatchedRooms = new Set(roomPages.map((r) => r.page));
    const drafts = spreads.map((sp, idx) => {
      const flags = [];
      const room = roomPages.find((r) => unmatchedRooms.has(r.page) && r.page > sp.page && r.page <= sp.page + 2
        && (!spreads[idx + 1] || r.page < spreads[idx + 1].page));
      let roomImage = null; let roomPage = null; let name = sp.name;
      if (room) {
        const sim = similarity(sp.name, room.name);
        if (sim >= 0.6) { roomImage = room.image; roomPage = room.page; unmatchedRooms.delete(room.page); if (sim < 1) { if (room.nameConfidence > sp.nameConfidence + 5 && room.name) name = room.name; } }
        else if (!sp.name || !room.name) { roomImage = room.image; roomPage = room.page; unmatchedRooms.delete(room.page); flags.push({ code: 'room_pairing_unverified', message: 'The room picture was matched by position only because a design name could not be read. Check that it shows this design.' }); }
        else { flags.push({ code: 'room_name_mismatch', message: `The picture after this design is named "${room.name}". It was NOT attached. Add it manually if it belongs here.` }); }
      }
      const gallery = [];
      gallery.push({ ...sp.images.main, kind: 'main', page: sp.page, label: 'Main design' });
      if (roomImage) gallery.push({ ...roomImage, kind: 'room', page: roomPage, label: 'Room scene' });
      else gallery.push({ ...sp.images.roomSpread, kind: 'room', page: sp.page, label: 'Room scene (from design page)' });
      gallery.push({ ...sp.images.tile, kind: 'tile', page: sp.page, label: 'Tile-split view' });
      // The spread's own room crop is a smaller copy of the full-page photo; drop it when the full one exists.
      if (roomImage) delete images[sp.images.roomSpread.id];

      if (!name) flags.push({ code: 'name_missing', message: 'The design name could not be read. Type it in.' });
      else if (isPlaceholderName(name)) flags.push({ code: 'placeholder_name', message: `"${name}" looks like a placeholder, not a real design name. Confirm or rename it.` });
      if (name && sp.nameConfidence < 80) flags.push({ code: 'low_name_confidence', message: 'The design name was hard to read. Check the spelling.' });
      if (!roomImage) flags.push({ code: 'no_room_page', message: 'No separate full-page room photo was found. The smaller room picture from the design page is used.' });
      if (!sp.description) flags.push({ code: 'no_description', message: 'No readable description on this page.' });

      let surface = sp.surface;
      if (canonicalSurface && (!surface || sp.surfaceConfidence < 70 || surface.toLowerCase().startsWith(canonicalSurface.toLowerCase()) || (surface.toLowerCase() !== canonicalSurface.toLowerCase() && similarity(surface, canonicalSurface) >= 0.8))) {
        surface = canonicalSurface;
        if (!sp.surface) flags.push({ code: 'surface_defaulted', message: `Surface could not be read, so "${canonicalSurface}" (used by the other designs) was filled in.` });
      }
      const panel = sp.panelMentioned && defaults.size
        ? `Full panel size 1200 x 2400 mm, made of ${defaults.size.replace('x', ' x ')} mm tiles.` : (sp.panelMentioned ? 'Full panel size 1200 x 2400 mm.' : '');
      const description = [sp.description, panel].filter(Boolean).join(' ');
      return {
        id: `d${sp.page}`,
        pages: { design: sp.page, room: roomPage },
        ocrName: name,
        fields: { name, design: name, surface, description },
        flags,
        images: gallery,
        mainImageId: gallery[0].id,
      };
    });
    const unmatchedPages = roomPages.filter((r) => unmatchedRooms.has(r.page)).map((r) => ({ page: r.page, name: r.name }));
    unmatchedPages.forEach((u) => { const r = roomPages.find((x) => x.page === u.page); delete images[r.image.id]; });
    if (unmatchedPages.length) warnings.push(`${unmatchedPages.length} room picture page(s) could not be matched to a design and were left out (pages ${unmatchedPages.map((u) => u.page).join(', ')}).`);
    if (!drafts.length) {
      // Not the BDM layout: fall back to reading any PDF that contains pictures.
      const generic = await analyseGenericPdf(pdf, ocr, { dir, onProgress, isCancelled });
      if (!generic.drafts.length) throw new CatalogueError('No usable pictures were found in this PDF. It may be text only, or its pictures use an unsupported format.');
      return generic;
    }
    onProgress({ stage: 'Done', done: pdf.pageCount, total: pdf.pageCount });
    // The MasterArt poster catalogue: these were front-end defaults before, applied to every PDF.
    defaults = { collection: 'MasterArt Vintage', size: '600x1200', ...defaults };
    return { pageCount: pdf.pageCount, drafts, defaults, skippedPages, unmatchedPages, warnings, images };
  } finally {
    await ocr.terminate();
  }
}
