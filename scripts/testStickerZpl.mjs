/**
 * Checks for the shared sticker layout / ZPL builder (utils/stickerZpl.js). No network, no database.
 *   node scripts/testStickerZpl.mjs
 * Rendering the ZPL and checking nothing is cut is done separately against a ZPL renderer.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  STICKER_SIZES, DEFAULT_STICKER_SIZE, DEMO_PRODUCT, MAX_COPIES, buildLayout, layoutToZpl, buildZpl, dotsFor, escapeZpl,
  formatPrice, sizeThicknessText, qrUrlFor, productToStickerData, textWidthDots, qrModules, QR_Y_OFFSET_DOTS,
} from '../utils/stickerZpl.js';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed += 1; console.log(`  ok   ${name}`); } catch (error) { console.error(`  FAIL ${name}\n       ${error.message}`); process.exitCode = 1; }
};
const zplOf = (opts, print) => buildZpl({ product: DEMO_PRODUCT, ...opts }, print);
const field = (zpl, text) => zpl.split('\n').filter((l) => l.includes(`^FD${text}^FS`));

console.log('Sizes');
test('40x60 Regular is the default and is landscape 60 wide x 40 high', () => {
  assert.equal(DEFAULT_STICKER_SIZE, 'REGULAR');
  assert.deepEqual([STICKER_SIZES.REGULAR.widthMm, STICKER_SIZES.REGULAR.heightMm], [60, 40]);
  assert.deepEqual([STICKER_SIZES.MEDIUM.widthMm, STICKER_SIZES.MEDIUM.heightMm], [50, 25]);
  assert.deepEqual([STICKER_SIZES.SMALL.widthMm, STICKER_SIZES.SMALL.heightMm], [30, 20]);
});
test('^PW and ^LL come from the size and DPI (nothing hard-coded)', () => {
  const expected = { 203: { REGULAR: [480, 320], MEDIUM: [400, 200], SMALL: [240, 160] }, 300: { REGULAR: [709, 472], MEDIUM: [591, 295], SMALL: [354, 236] } };
  for (const dpi of [203, 300]) for (const size of Object.keys(STICKER_SIZES)) {
    const zpl = zplOf({ size, dpi });
    const [pw, ll] = expected[dpi][size];
    assert.ok(zpl.includes(`^PW${pw}\n`), `${size}@${dpi} ^PW${pw}`);
    assert.ok(zpl.includes(`^LL${ll}\n`), `${size}@${dpi} ^LL${ll}`);
    assert.equal(dotsFor(STICKER_SIZES[size].widthMm, dpi), pw);
  }
});
test('unknown size or DPI is refused', () => {
  assert.throws(() => buildLayout({ size: 'HUGE' }), /Unknown sticker size/);
  assert.throws(() => buildLayout({ dpi: 600 }), /Unsupported DPI/);
});

console.log('Content of each template');
test('Regular has the six lines of the reference sticker', () => {
  const zpl = zplOf({ size: 'REGULAR' });
  for (const t of ['BDMTILES.COM', 'BDM-4148-CL', 'PRICE : 47/- SQFT', '300x450x9MM', '6 Pcs Pkg', 'GLOSSY | WALL TILE']) assert.ok(field(zpl, t).length, `missing ${t}`);
  assert.ok(zpl.includes('^BQN,2,'), 'QR code');
});
test('Medium has brand, code, and "47/- SQFT | 300x450x9MM"', () => {
  const zpl = zplOf({ size: 'MEDIUM' });
  for (const t of ['BDMTILES.COM', 'BDM-4148-CL', '47/- SQFT | 300x450x9MM']) assert.ok(field(zpl, t).length, `missing ${t}`);
  assert.ok(!zpl.includes('6 Pcs Pkg') && !zpl.includes('GLOSSY'));
});
test('Small has only the code and the price, no BDMTILES.COM', () => {
  const zpl = zplOf({ size: 'SMALL' });
  assert.ok(field(zpl, 'BDM-4148-CL').length && field(zpl, '47/-').length);
  assert.ok(!zpl.includes('BDMTILES.COM') && !zpl.includes('SQFT') && !zpl.includes('GLOSSY'));
});
test('the three templates are different layouts, not one scaled design', () => {
  const sets = ['REGULAR', 'MEDIUM', 'SMALL'].map((size) => buildLayout({ size, product: DEMO_PRODUCT }).items.filter((i) => i.kind === 'text').map((i) => i.id).join(','));
  assert.equal(new Set(sets).size, 3);
});

console.log('Price on / off');
test('price off removes the price text only, every other line stays where it was', () => {
  for (const size of Object.keys(STICKER_SIZES)) {
    const on = buildLayout({ size, product: DEMO_PRODUCT, showPrice: true });
    const off = buildLayout({ size, product: DEMO_PRODUCT, showPrice: false });
    assert.ok(!zplOf({ size, showPrice: false }).includes('47/-'), `${size} still prints the price`);
    for (const item of off.items) {
      const twin = on.items.find((o) => o.id === item.id);
      assert.ok(twin, `${size}.${item.id} moved or vanished`);
      assert.deepEqual([item.x, item.y], [twin.x, twin.y], `${size}.${item.id} shifted`);
    }
    assert.equal(off.items.length, on.items.length - (size === 'MEDIUM' ? 0 : 1));
  }
});
test('Medium without price keeps the size text in the same place', () => {
  assert.ok(field(zplOf({ size: 'MEDIUM', showPrice: false }), '300x450x9MM').length);
});
test('a product with no price prints no price line even when the toggle is on', () => {
  const zpl = zplOf({ size: 'REGULAR', product: { ...DEMO_PRODUCT, price: null } });
  assert.ok(!zpl.includes('PRICE'));
});

console.log('QR code');
test('QR content is https://bdmtiles.com/product/{code}', () => {
  const layout = buildLayout({ size: 'REGULAR', product: DEMO_PRODUCT });
  assert.equal(layout.qrUrl, 'https://bdmtiles.com/product/BDM-4148-CL');
  assert.ok(zplOf({ size: 'REGULAR' }).includes('^FDMA,https://bdmtiles.com/product/BDM-4148-CL^FS'));
});
test('QR base URL is configurable and codes are URL-encoded', () => {
  assert.equal(qrUrlFor('A B/1', 'https://x.in/p'), 'https://x.in/p/A%20B%2F1');
});
test('QR modules never get smaller than 3 dots, and 29 modules for the demo URL', () => {
  for (const size of Object.keys(STICKER_SIZES)) for (const dpi of [203, 300]) {
    const qr = buildLayout({ size, dpi, product: DEMO_PRODUCT }).items.find((i) => i.kind === 'qr');
    assert.ok(qr.mag >= 3, `${size}@${dpi} mag ${qr.mag}`);
    assert.equal(qr.modules, 29);
  }
  assert.equal(qrModules('x'.repeat(100)), 17 + 4 * 6); // 100 bytes -> version 6 (capacity 106)
});
test('the QR stays inside the label and ^FO is lifted by the 10-dot ^BQ offset', () => {
  for (const size of Object.keys(STICKER_SIZES)) for (const dpi of [203, 300]) {
    const layout = buildLayout({ size, dpi, product: DEMO_PRODUCT });
    const qr = layout.items.find((i) => i.kind === 'qr');
    assert.ok(qr.x + qr.sizeDots <= layout.widthDots && qr.y + qr.sizeDots <= layout.heightDots, `${size}@${dpi} QR outside`);
    assert.ok(layoutToZpl(layout).includes(`^FO${qr.x},${qr.y - QR_Y_OFFSET_DOTS}^BQ`));
  }
});
test('no text starts to the right of the QR column when it shares a row with it', () => {
  for (const size of Object.keys(STICKER_SIZES)) {
    const layout = buildLayout({ size, product: DEMO_PRODUCT });
    const qr = layout.items.find((i) => i.kind === 'qr');
    for (const t of layout.items.filter((i) => i.kind === 'text')) {
      const sharesRows = t.y < qr.y + qr.sizeDots && t.y + t.h > qr.y;
      if (sharesRows) assert.ok(t.x + t.widthDots <= qr.x, `${size}.${t.id} reaches the QR`);
    }
  }
});

console.log('Fitting and safety');
test('long text is condensed or shrunk to fit, never left to run off the label', () => {
  const layout = buildLayout({ size: 'SMALL', product: { ...DEMO_PRODUCT, productCode: 'BDM-123456-VERYLONGCODE' } });
  for (const t of layout.items.filter((i) => i.kind === 'text')) assert.ok(t.widthDots <= t.maxWidth + 1 || layout.warnings.length, t.id);
});
test('an impossible text raises a warning instead of failing silently', () => {
  const layout = buildLayout({ size: 'SMALL', product: { ...DEMO_PRODUCT, productCode: 'X'.repeat(80) } });
  assert.ok(layout.warnings.some((w) => /too long/.test(w)));
});
test('the widest text of every template fits at both DPIs for realistic data', () => {
  const product = { productCode: 'BDM-1234-CL', price: 1250.5, size: '1200x1800', thickness: '15', pkg: 12, surface: 'GLOSSY-DARK', uses: 'FLOOR & PARKING' };
  for (const size of Object.keys(STICKER_SIZES)) for (const dpi of [203, 300]) assert.deepEqual(buildLayout({ size, dpi, product }).warnings, [], `${size}@${dpi}`);
});
test('^, ~ and \\ in text cannot break the ZPL', () => {
  assert.equal(escapeZpl('A^B~C\\D'), 'A\\5EB\\7EC\\5CD');
  assert.equal(escapeZpl('₹ é'), '? ?');
  const zpl = zplOf({ size: 'REGULAR', product: { ...DEMO_PRODUCT, surface: 'A^B' } });
  assert.equal(zpl.split('^XA').length, 2);
  assert.equal(zpl.split('^XZ').length, 2);
});
test('copies go to ^PQ and are limited to 1..500', () => {
  assert.ok(zplOf({ size: 'REGULAR' }, { copies: 25 }).includes('^PQ25\n'));
  assert.ok(zplOf({ size: 'REGULAR' }, { copies: 9999 }).includes(`^PQ${MAX_COPIES}\n`));
  assert.ok(zplOf({ size: 'REGULAR' }, { copies: 0 }).includes('^PQ1\n'));
});
test('darkness and speed are written only when set', () => {
  const plain = zplOf({ size: 'REGULAR' });
  assert.ok(!plain.includes('~SD') && !plain.includes('^PR'));
  const tuned = zplOf({ size: 'REGULAR' }, { darkness: 18, speed: 4 });
  assert.ok(tuned.includes('~SD18') && tuned.includes('^PR4'));
  assert.ok(zplOf({ size: 'REGULAR' }, { darkness: 99 }).includes('~SD30'));
});
test('the ZPL is one complete label: ^XA first, ^XZ last', () => {
  const zpl = zplOf({ size: 'MEDIUM' });
  assert.ok(zpl.startsWith('^XA') && zpl.endsWith('^XZ'));
});

console.log('Helpers');
test('price formatting', () => {
  assert.equal(formatPrice(47), '47');
  assert.equal(formatPrice(47.5), '47.5');
  assert.equal(formatPrice('1250.00'), '1250');
  assert.equal(formatPrice(0), '0');
  assert.equal(formatPrice(null), '');
  assert.equal(formatPrice('abc'), '');
});
test('size and thickness text', () => {
  assert.equal(sizeThicknessText('300x450', '9'), '300x450x9MM');
  assert.equal(sizeThicknessText('300 X 450', '9mm'), '300x450x9MM');
  assert.equal(sizeThicknessText('', ''), '');
});
test('products from before the PDF import still print: legacy columns are the fallback', () => {
  const legacy = { productCode: 'OLD-1', retailRate: 52, tileSize: '600x600', thickness: '8mm', piecesPerBox: 4, surface: 'MATT', applicationArea: 'FLOOR' };
  assert.deepEqual(productToStickerData(legacy), { productCode: 'OLD-1', price: 52, size: '600x600', thickness: '8mm', pkg: 4, surface: 'MATT', uses: 'FLOOR' });
});
test('itemAttributes win over the legacy columns; retailRate 0 means no price', () => {
  const data = productToStickerData({ productCode: 'N-1', retailRate: 0, tileSize: '1x1', itemAttributes: { size: '1200x1800', thickness: '9mm', pkg: 2, surface: 'GLOSSY', uses: 'WALL & FLOOR' } });
  assert.equal(data.size, '1200x1800');
  assert.equal(data.pkg, 2);
  assert.equal(data.price, null);
});
test('text width prediction grows with the text', () => {
  assert.ok(textWidthDots('BDMTILES.COM', 60) > textWidthDots('BDM', 60));
});

console.log('Backend and frontend copies');
test('the browser copy of the ZPL builder is byte-identical', () => {
  const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const name of ['stickerZpl.js']) {
    const here = new URL(`../utils/${name}`, import.meta.url);
    const there = new URL(`../../BDMTILES-Fronted/src/utils/${name}`, import.meta.url);
    assert.equal(hash(here), hash(there), name);
  }
});

console.log(`\n${passed} checks passed${process.exitCode ? ', with failures' : ''}.`);
