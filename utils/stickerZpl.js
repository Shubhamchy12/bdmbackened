/**
 * Sticker layout + ZPL builder. ONE implementation shared by the backend and the browser.
 *
 * The browser keeps a byte-identical copy at src/utils/stickerZpl.js (a test compares the two
 * files). The same layout drives three outputs, so they cannot drift apart:
 *   buildLayout()   positions of every text line and the QR code, in printer dots
 *   layoutToZpl()   the ZPL sent to the Zebra / saved as a .zpl file
 *   the on-screen preview and the browser-print page draw the same layout
 *
 * Each size has its own template (nothing is scaled from another size), because a shrunk
 * design would make the text unreadable. All measurements below are in millimetres and are
 * converted with the label DPI, so 203 and 300 dpi printers give the same physical sticker.
 * ^PW (width) and ^LL (height) are computed from the size and DPI, never hard-coded.
 *
 * Label orientation: stickers are landscape. "40x60" in the shop's words is
 * width 60 mm x height 40 mm here.
 */

export const STICKER_SIZES = Object.freeze({
  REGULAR: Object.freeze({ key: 'REGULAR', label: '40 x 60 mm (Regular)', shopName: '40x60', widthMm: 60, heightMm: 40 }),
  MEDIUM: Object.freeze({ key: 'MEDIUM', label: '25 x 50 mm (Medium)', shopName: '25x50', widthMm: 50, heightMm: 25 }),
  SMALL: Object.freeze({ key: 'SMALL', label: '20 x 30 mm (Small)', shopName: '20x30', widthMm: 30, heightMm: 20 }),
});
export const STICKER_SIZE_KEYS = Object.freeze(Object.keys(STICKER_SIZES));
export const DEFAULT_STICKER_SIZE = 'REGULAR';
export const SUPPORTED_DPI = Object.freeze([203, 300]);
export const DEFAULT_DPI = 203;
export const DEFAULT_QR_BASE_URL = 'https://bdmtiles.com/product/';
export const MAX_COPIES = 500;

/** Product used by the Test Print button. */
export const DEMO_PRODUCT = Object.freeze({
  productCode: 'BDM-4148-CL', price: 47, size: '300x450', thickness: '9', pkg: 6, surface: 'GLOSSY', uses: 'WALL TILE',
});

// ── measuring ───────────────────────────────────────────────────────────────────────────
// Advance widths of the printer's scalable font 0 (^A0), in 1/1000 of the ^A0 width parameter
// `w`. Measured character by character on rendered output: for each character, the extra ink
// width of "|cccccccccc|" over "||", divided by ten. The font is a bold condensed face: digits are 0.48 w, a hyphen is 0.90 w.
// They only decide how much to condense a line so it fits; scripts/testStickerZpl.mjs renders
// the ZPL and checks that nothing is cut or touches the QR code.
const ADVANCE = {
  "0": 480, "1": 480, "2": 480, "3": 480, "4": 480, "5": 480, "6": 480, "7": 480,
  "8": 480, "9": 480, " ": 295, "!": 295, "\"": 480, "#": 480, "$": 480, "%": 903,
  "&": 608, "'": 295, "(": 295, ")": 295, "*": 480, "+": 903, ",": 295, "-": 903,
  ".": 295, "/": 295, ":": 295, ";": 295, "<": 995, "=": 903, ">": 995, "?": 443,
  "@": 903, "A": 553, "B": 553, "C": 535, "D": 590, "E": 497, "F": 497, "G": 590,
  "H": 608, "I": 275, "J": 443, "K": 553, "L": 480, "M": 755, "N": 608, "O": 573,
  "P": 553, "Q": 573, "R": 590, "S": 535, "T": 497, "U": 608, "V": 535, "W": 813,
  "X": 553, "Y": 553, "Z": 497, "[": 295, "\\": 480, "]": 295, "^": 497, "_": 497,
  "`": 295, "a": 460, "b": 497, "c": 443, "d": 497, "e": 480, "f": 275, "g": 497,
  "h": 497, "i": 258, "j": 258, "k": 443, "l": 258, "m": 755, "n": 497, "o": 480,
  "p": 497, "q": 497, "r": 333, "s": 423, "t": 275, "u": 497, "v": 443, "w": 665,
  "x": 443, "y": 443, "z": 388, "{": 497, "|": 497, "}": 497, "~": 995,
};
// widthPerW is a 3% safety margin on the measured table; capHeightRatio is how tall a capital
// letter prints compared with `h` (0.75 to 0.80 measured). If a real printer prints wider or
// narrower than the renderer, widthPerW is the one number to change.
export const FONT_CAL = Object.freeze({ widthPerW: 1.03, capHeightRatio: 0.78, minWidthScale: 0.7 });

export const emWidth = (text) => [...String(text)].reduce((sum, ch) => sum + (ADVANCE[ch] ?? 560), 0) / 1000;

/** Predicted printed width in dots of `text` set with ^A0N,h,w. */
export const textWidthDots = (text, w) => Math.ceil(emWidth(text) * w * FONT_CAL.widthPerW);

/**
 * Largest setting of `text` that fits `maxWidth` dots. Starts at height `h`, condenses the
 * letters first (down to minWidthScale) and only then makes the text shorter.
 */
export function fitText(text, maxWidth, h, minH = 0) {
  let height = Math.max(1, Math.round(h));
  const floor = Math.max(1, Math.round(minH));
  for (;;) {
    const natural = textWidthDots(text, height);
    if (natural <= maxWidth) return { h: height, w: height, widthDots: natural, fits: true };
    const scale = maxWidth / natural;
    if (scale >= FONT_CAL.minWidthScale) {
      const w = Math.max(1, Math.floor(height * scale));
      return { h: height, w, widthDots: textWidthDots(text, w), fits: true };
    }
    if (height <= floor) {
      const w = Math.max(1, Math.floor(height * FONT_CAL.minWidthScale));
      return { h: height, w, widthDots: textWidthDots(text, w), fits: textWidthDots(text, w) <= maxWidth };
    }
    height -= 1;
  }
}

export const dotsFor = (mm, dpi) => Math.round((mm * dpi) / 25.4);

/**
 * ^BQ draws the QR symbol 10 dots BELOW the ^FO origin (seen on rendered output). The layout
 * stores where the symbol really is, and layoutToZpl moves ^FO up by this amount, so the
 * preview and the print agree.
 */
export const QR_Y_OFFSET_DOTS = 10;

// ── text content ────────────────────────────────────────────────────────────────────────
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

export function formatPrice(price) {
  const number = Number(price);
  if (price === null || price === undefined || price === '' || !Number.isFinite(number) || number < 0) return '';
  return Number.isInteger(number) ? String(number) : number.toFixed(2).replace(/\.?0+$/, '');
}

/** "300x450" + "9" -> "300x450x9MM". Missing parts are left out. */
export function sizeThicknessText(size, thickness) {
  const s = clean(size).toLowerCase().replace(/\s*[x×*]\s*/g, 'x').replace(/mm$/, '');
  const t = clean(thickness).replace(/\s*mm$/i, '');
  return [s, t].filter(Boolean).join('x') + (t ? 'MM' : s ? 'MM' : '');
}

/**
 * What a sticker needs, taken from a Product document. Reads `itemAttributes` first (the
 * values written by the PDF import) and falls back to the columns every existing product
 * already has, so old products print correctly too. `price` is retailRate; 0 means "not set".
 */
export function productToStickerData(product = {}) {
  const attrs = product.itemAttributes && typeof product.itemAttributes === 'object' ? product.itemAttributes : {};
  const pick = (...values) => values.find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const positive = (v) => (Number(v) > 0 ? Number(v) : undefined);
  return {
    productCode: product.productCode || '',
    price: positive(product.retailRate) ?? null,
    size: pick(attrs.size, product.tileSize) ?? '',
    thickness: pick(attrs.thickness, product.thickness) ?? '',
    pkg: pick(positive(attrs.pkg), positive(product.piecesPerBox)) ?? '',
    surface: pick(attrs.surface, product.surface, product.finish) ?? '',
    uses: pick(attrs.uses, product.applicationArea) ?? '',
  };
}

export const qrUrlFor = (productCode, baseUrl = DEFAULT_QR_BASE_URL) => {
  const base = clean(baseUrl) || DEFAULT_QR_BASE_URL;
  return `${base.endsWith('/') ? base : `${base}/`}${encodeURIComponent(clean(productCode))}`;
};

// ── QR geometry ─────────────────────────────────────────────────────────────────────────
// Byte-mode capacity at error correction M for QR versions 1..10. Used only to know the
// symbol size (modules) before printing; the printer picks the version itself.
const QR_BYTE_CAPACITY_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
export function qrModules(data) {
  const bytes = new TextEncoder().encode(String(data)).length;
  const index = QR_BYTE_CAPACITY_M.findIndex((capacity) => capacity >= bytes);
  const version = index === -1 ? 10 : index + 1;
  return 17 + 4 * version;
}
/** Magnification (dots per module) so one module is about `moduleMm` wide, never below 3 dots. */
export const qrMagnification = (moduleMm, dpi) => Math.min(10, Math.max(3, Math.round((moduleMm * dpi) / 25.4)));

// ── templates ───────────────────────────────────────────────────────────────────────────
// Every number is millimetres. y is the top of the text line's cell.
const TEMPLATES = {
  REGULAR: {
    margin: { left: 2.5, right: 2.5, top: 2.2 },
    qr: { moduleMm: 0.62, right: 2.5, top: 12.0 },
    title: { text: () => 'BDMTILES.COM', y: 2.2, h: 7.6, bold: true, fullWidth: true },
    gapToQr: 2.0,
    lines: [
      { id: 'code', y: 11.6, h: 4.3, bold: false, text: (c) => c.code },
      { id: 'price', y: 16.5, h: 4.3, bold: false, text: (c) => c.priceLongText, isPrice: true },
      { id: 'size', y: 21.4, h: 4.3, bold: false, text: (c) => c.sizeText },
      { id: 'pkg', y: 26.3, h: 4.3, bold: false, text: (c) => c.pkgText },
      { id: 'finish', y: 31.2, h: 4.3, bold: false, text: (c) => c.finishText },
    ],
  },
  MEDIUM: {
    margin: { left: 2, right: 2, top: 2 },
    qr: { moduleMm: 0.4, right: 2, top: 3.2 },
    gapToQr: 1.8,
    lines: [
      { id: 'brand', y: 3.2, h: 3.0, bold: true, text: () => 'BDMTILES.COM' },
      { id: 'code', y: 7.2, h: 4.6, bold: true, text: (c) => c.code },
      // Third line runs under the QR code, so it can use the full label width.
      { id: 'detail', y: 16.6, h: 3.6, bold: false, text: (c) => c.mediumDetailText, isPrice: true, fullWidth: true },
    ],
  },
  SMALL: {
    margin: { left: 1.5, right: 1.5, top: 1.5 },
    // The code runs along the top over the full width (a long code such as BDM-4148-CL does not
    // fit beside the QR); the QR sits right and low, the price to its left.
    qr: { moduleMm: 0.4, right: 1.5, top: 7.2 },
    gapToQr: 1.5,
    lines: [
      { id: 'code', y: 1.6, h: 3.8, bold: true, text: (c) => c.code, fullWidth: true },
      { id: 'price', y: 9.2, h: 5.2, bold: true, text: (c) => c.priceShortText, isPrice: true },
    ],
  },
};

function composeText(product, showPrice) {
  const price = formatPrice(product.price);
  const sizeText = sizeThicknessText(product.size, product.thickness);
  const pkg = clean(product.pkg);
  const surface = clean(product.surface).toUpperCase();
  const uses = clean(product.uses).toUpperCase();
  const priceOn = Boolean(showPrice) && price !== '';
  return {
    code: clean(product.productCode).toUpperCase(),
    priceLongText: priceOn ? `PRICE : ${price}/- SQFT` : '',
    priceShortText: priceOn ? `${price}/-` : '',
    sizeText,
    pkgText: pkg ? `${pkg} Pcs Pkg` : '',
    finishText: [surface, uses].filter(Boolean).join(' | '),
    // Medium: "47/- SQFT | 300x450x9MM"; with the price off only the size remains.
    mediumDetailText: [priceOn ? `${price}/- SQFT` : '', sizeText].filter(Boolean).join(' | '),
  };
}

/**
 * Everything needed to draw and print one sticker.
 * product: { productCode, price, size, thickness, pkg, surface, uses }
 * Returns { sizeKey, dpi, widthDots, heightDots, items, warnings, qrUrl }.
 * `showPrice: false` blanks the price text but keeps every other line where it is.
 */
export function buildLayout({ size = DEFAULT_STICKER_SIZE, dpi = DEFAULT_DPI, product = {}, showPrice = true, qrBaseUrl = DEFAULT_QR_BASE_URL } = {}) {
  const spec = STICKER_SIZES[size];
  if (!spec) throw new Error(`Unknown sticker size "${size}".`);
  if (!SUPPORTED_DPI.includes(Number(dpi))) throw new Error(`Unsupported DPI "${dpi}". Use ${SUPPORTED_DPI.join(' or ')}.`);
  const template = TEMPLATES[size];
  const D = (mm) => dotsFor(mm, dpi);
  const widthDots = D(spec.widthMm);
  const heightDots = D(spec.heightMm);
  const content = composeText(product, showPrice);
  const warnings = [];
  if (!content.code) warnings.push('Product code is empty.');

  const qrUrl = qrUrlFor(product.productCode, qrBaseUrl);
  const modules = qrModules(qrUrl);
  const mag = qrMagnification(template.qr.moduleMm, dpi);
  const qrSize = modules * mag;
  const qrX = widthDots - D(template.qr.right) - qrSize;
  const qrY = D(template.qr.top);
  if (qrY + qrSize > heightDots) warnings.push('QR code does not fit the label height.');

  const items = [];
  const leftX = D(template.margin.left);
  const fullWidth = widthDots - leftX - D(template.margin.right);
  const besideQrWidth = qrX - D(template.gapToQr) - leftX;

  const addText = (def, text, maxWidth) => {
    if (!text) return;
    const fit = fitText(text, maxWidth, D(def.h), Math.round(D(def.h) * 0.6));
    if (!fit.fits) warnings.push(`"${text}" is too long for the ${spec.shopName} label.`);
    items.push({
      kind: 'text', id: def.id, text, x: leftX, y: D(def.y), h: fit.h, w: fit.w, bold: Boolean(def.bold),
      widthDots: fit.widthDots, maxWidth, isPrice: Boolean(def.isPrice),
    });
  };

  if (template.title) addText({ ...template.title, id: 'title' }, template.title.text(), fullWidth);
  for (const def of template.lines) addText(def, def.text(content), def.fullWidth ? fullWidth : besideQrWidth);

  items.push({ kind: 'qr', id: 'qr', x: qrX, y: qrY, mag, modules, sizeDots: qrSize, data: qrUrl });

  return { sizeKey: size, dpi: Number(dpi), widthDots, heightDots, items, warnings, qrUrl };
}

// ── ZPL ─────────────────────────────────────────────────────────────────────────────────
/** ^FH\ lets us send any character as \XX, so '^', '~' and '\' can never break a field. */
export function escapeZpl(text) {
  return [...String(text)].map((ch) => {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code > 0x7e) return '?';
    if (ch === '^' || ch === '~' || ch === '\\') return `\\${code.toString(16).toUpperCase().padStart(2, '0')}`;
    return ch;
  }).join('');
}

const clamp = (value, min, max, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
};

/**
 * ZPL for one layout. `copies` goes to ^PQ so the printer repeats the label itself.
 * darkness is ~SD 0..30, speed is ^PR inches/second 2..8; both are optional.
 */
export function layoutToZpl(layout, { copies = 1, darkness = null, speed = null } = {}) {
  const lines = ['^XA', '^CI27', `^PW${layout.widthDots}`, `^LL${layout.heightDots}`, '^LH0,0', '^LS0', '^LT0', '^MNY', '^MMT', '^PON'];
  if (darkness !== null && darkness !== undefined && darkness !== '') lines.splice(1, 0, `~SD${clamp(darkness, 0, 30, 15)}`);
  if (speed !== null && speed !== undefined && speed !== '') lines.push(`^PR${clamp(speed, 2, 8, 4)}`);
  for (const item of layout.items) {
    if (item.kind === 'text') {
      const offsets = item.bold ? [0, Math.max(1, Math.round(item.h * 0.045))] : [0];
      for (const dx of offsets) lines.push(`^FO${item.x + dx},${item.y}^A0N,${item.h},${item.w}^FH\\^FD${escapeZpl(item.text)}^FS`);
    } else if (item.kind === 'qr') {
      lines.push(`^FO${item.x},${Math.max(0, item.y - QR_Y_OFFSET_DOTS)}^BQN,2,${item.mag}^FDMA,${escapeZpl(item.data)}^FS`);
    }
  }
  lines.push(`^PQ${clamp(copies, 1, MAX_COPIES, 1)}`, '^XZ');
  return lines.join('\n');
}

/** Convenience: layout + ZPL in one call. */
export function buildZpl(options, printOptions) {
  return layoutToZpl(buildLayout(options), printOptions);
}
