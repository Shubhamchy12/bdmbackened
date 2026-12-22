/**
 * End-to-end check of the sticker API on a running LOCAL server, through real logins.
 *
 *   1. node scripts/testStickerApiLive.mjs --seed mongodb://localhost:27017/bdmtiles_sticker_test
 *   2. start the server on that database (MONGODB_URI=... PORT=5056 node server.js)
 *   3. node scripts/testStickerApiLive.mjs --run http://127.0.0.1:5056 mongodb://localhost:27017/bdmtiles_sticker_test
 *
 * Refuses a server or database that is not on this machine, and a database without "test" in its name.
 * --run also writes the ZPL it receives to ../sticker-test-output/api-*.zpl for rendering.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import mongoose from 'mongoose';
import Branch from '../models/Branch.js';
import Warehouse from '../models/Warehouse.js';
import Category from '../models/Category.js';
import Brand from '../models/Brand.js';
import Product from '../models/Product.js';
import Stock from '../models/Stock.js';
import User from '../models/User.js';
import StickerPrintLog from '../models/StickerPrintLog.js';
import LabelSetting from '../models/LabelSetting.js';

const [mode, a1, a2] = process.argv.slice(2);
const LOCAL = /(^|\/\/)(?:[^@/]*@)?(127\.0\.0\.1|localhost|\[::1\]|::1)(:|\/|$)/i;
const stop = (m) => { console.error(`STOP: ${m}`); process.exit(2); };
const checkDb = (uri) => {
  const name = (uri?.match(/^mongodb:\/\/[^/]+\/([^?]*)/i) || [])[1] || '';
  if (!uri || !LOCAL.test(uri) || !/test/i.test(name)) stop(`${uri} is not a local database with "test" in its name.`);
};

const USERS = {
  admin: { email: 'sticker-admin@example.test', password: 'Sticker#Admin1', role: 'super_admin', permissions: ['*'] },
  // Can open the page (a product permission) but may not print or import.
  viewer: { email: 'sticker-viewer@example.test', password: 'Sticker#View1', role: 'sales_executive', permissions: ['products.delete'] },
  // GRN only: may print through the API, but has no product permission, so no page and no settings read.
  grn: { email: 'sticker-grn@example.test', password: 'Sticker#Grn01', role: 'purchase_manager', permissions: ['grn.entry'] },
};

if (mode === '--seed') {
  checkDb(a1);
  await mongoose.connect(a1, { serverSelectionTimeoutMS: 8000 });
  await mongoose.connection.dropDatabase();
  const owner = new mongoose.Types.ObjectId();
  const branch = await Branch.create({ branchCode: 'STK01', name: 'Sticker Test Branch' });
  await Warehouse.create({ warehouseCode: 'BDM', name: 'BDM', branch: branch._id });
  await Category.create({ name: 'Tiles', systemKey: 'tiles', level: 1, parent: null, createdBy: owner });
  for (const name of ['BISHNOI', 'JOHNSON', 'CREANZA']) await Brand.create({ name, createdBy: owner });
  // One product that already exists before the import, with a price, and some stock.
  const existing = await Product.create({ productCode: 'BDM-1', itemName: 'OLD NAME', category: (await Category.findOne({ systemKey: 'tiles' }))._id, unit: 'Box', retailRate: 47, tileSize: '1200x1800' });
  await Stock.create({ product: existing._id, branch: branch._id, warehouse: (await Warehouse.findOne())._id, shade: 'S1', batch: 'B1', totalQty: 40, availableQty: 35, reservedQty: 5 });
  // The products the ZPL checks print (there is no PDF import on the sticker page any more).
  const tiles = (await Category.findOne({ systemKey: 'tiles' }))._id;
  await Product.create([
    { productCode: 'BDM-51', itemName: 'LIBARTO JADE END', category: tiles, unit: 'Box', itemType: 'TILES', tileSize: '600x1200', thickness: '9mm', piecesPerBox: 2, surface: 'GLOSSY-DARK', applicationArea: 'WALL & FLOOR', itemAttributes: { size: '600x1200', thickness: '9mm', pkg: 2, surface: 'GLOSSY-DARK', uses: 'WALL & FLOOR' } },
    { productCode: 'BDM-91', itemName: 'ADDISON WHITE', category: tiles, unit: 'Box', itemType: 'TILES', tileSize: '600x1200', thickness: '9mm', piecesPerBox: 2, surface: 'GLOSSY', applicationArea: 'WALL & FLOOR' },
    { productCode: 'BDM-253', itemName: 'GRANDE PRATONIX', category: tiles, unit: 'Box', itemType: 'TILES', tileSize: '1200x1800', thickness: '9mm', piecesPerBox: 2, surface: 'GLOSSY', applicationArea: 'WALL & FLOOR' },
    { productCode: 'BDM-401', itemName: 'MAPLE BROWN', category: tiles, unit: 'Box', itemType: 'TILES', tileSize: '400x400', thickness: '12mm', piecesPerBox: 5, surface: 'MATT', applicationArea: 'FLOOR & PARKING' },
  ]);
  let phone = 9100000001;
  for (const u of Object.values(USERS)) {
    await User.create({ name: u.email.split('@')[0], username: u.email.split('@')[0], email: u.email, password: u.password, phone: String(phone++), role: u.role, permissions: u.permissions, permissionMode: 'custom', status: 'Active', assignedBranches: [branch._id] });
  }
  fs.writeFileSync('C:/Users/BDMTILES/bdm-testdb/sticker-branch.txt', String(branch._id));
  console.log(`seeded ${a1.split('/').pop()} branch ${branch._id}`);
  await mongoose.disconnect();
  process.exit(0);
}

if (mode !== '--run') stop('use --seed <dbUri> or --run <baseUrl> <dbUri>');
const base = a1;
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(base || '')) stop(`${base} is not a local server.`);
checkDb(a2);
const branchId = fs.readFileSync('C:/Users/BDMTILES/bdm-testdb/sticker-branch.txt', 'utf8').trim();
const outDir = new URL('../../sticker-test-output/', import.meta.url);
fs.mkdirSync(outDir, { recursive: true });

let passed = 0; let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); } catch (e) { failed += 1; console.error(`  FAIL ${name}\n       ${e.message}`); }
};
const call = async (path, { token, method = 'GET', json, form, branch = branchId } = {}) => {
  const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(branch ? { 'X-Branch-Id': branch } : {}) };
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, data, text };
};
const login = async (u) => {
  const r = await call('/auth/login', { method: 'POST', json: { email: u.email, password: u.password }, branch: null });
  assert.equal(r.status, 200, `${u.email}: ${r.text.slice(0, 160)}`);
  return r.data.token;
};

const tokens = {};
console.log('Logins');
await check('three test users log in', async () => { for (const [k, u] of Object.entries(USERS)) tokens[k] = await login(u); });

await mongoose.connect(a2, { serverSelectionTimeoutMS: 8000 });

console.log('Permissions');
await check('no token: 401', async () => { assert.equal((await call('/sticker/settings')).status, 401); });
await check('viewer (product permission only) can read settings', async () => { assert.equal((await call('/sticker/settings', { token: tokens.viewer })).status, 200); });
await check('viewer cannot print, change settings or log', async () => {
  assert.equal((await call('/sticker/zpl', { token: tokens.viewer, method: 'POST', json: { productIds: [new mongoose.Types.ObjectId()] } })).status, 403);
  assert.equal((await call('/sticker/settings', { token: tokens.viewer, method: 'PUT', json: { dpi: 300 } })).status, 403);
  assert.equal((await call('/sticker/print-log', { token: tokens.viewer, method: 'POST', json: { productCode: 'X', size: 'REGULAR', copies: 1, showPrice: true, status: 'success' } })).status, 403);
});
await check('GRN-only user may print through the API but not read settings', async () => {
  const id = (await Product.findOne({ productCode: 'BDM-1' }).lean())._id;
  assert.equal((await call('/sticker/zpl', { token: tokens.grn, method: 'POST', json: { productIds: [String(id)] } })).status, 200);
  assert.equal((await call('/sticker/settings', { token: tokens.grn })).status, 403);
});
await check('"All Branches": settings read the same branch a write would use (the default branch)', async () => {
  const r = await call('/sticker/settings', { token: tokens.admin, branch: 'all' });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.branchSelected, false);
  assert.equal(String(r.data.data.branchId), branchId);
});

console.log('Import PDF removed from the sticker page');
await check('POST /sticker/import-pdf and /sticker/import-pdf/confirm no longer exist (404), nothing is written', async () => {
  const before = await Product.countDocuments({});
  const form = new FormData();
  form.append('file', new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }), 'x.pdf');
  assert.equal((await call('/sticker/import-pdf', { token: tokens.admin, method: 'POST', form })).status, 404);
  assert.equal((await call('/sticker/import-pdf/confirm', { token: tokens.admin, method: 'POST', json: { rows: [{ productCode: 'BDM-999', itemName: 'X' }] } })).status, 404);
  assert.equal(await Product.countDocuments({}), before);
});

console.log('ZPL');
const fiveCodes = ['BDM-1', 'BDM-51', 'BDM-91', 'BDM-253', 'BDM-401'];
const five = await Product.find({ productCode: { $in: fiveCodes } }).lean();
await Product.updateOne({ productCode: 'BDM-51' }, { $set: { retailRate: 62.5 } });
let zplData;
await check('5 products ticked -> 5 labels, copies per product, price warnings flagged', async () => {
  const ids = five.map((p) => String(p._id));
  const r = await call('/sticker/zpl', { token: tokens.admin, method: 'POST', json: { productIds: ids, size: 'REGULAR', copies: 2, copiesByProduct: { [ids[0]]: 5 }, showPrice: true } });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  zplData = r.data.data;
  assert.equal(zplData.labels.length, 5);
  assert.equal(zplData.labels.find((l) => l.productId === ids[0]).copies, 5);
  assert.ok(zplData.labels.filter((l) => l.productId !== ids[0]).every((l) => l.copies === 2));
  assert.ok(zplData.labels.every((l) => l.zpl.startsWith('^XA') && l.zpl.endsWith('^XZ')));
  const bdm1 = zplData.labels.find((l) => l.productCode === 'BDM-1');
  assert.ok(bdm1.zpl.includes('^FDPRICE : 47/- SQFT^FS'));
  assert.ok(bdm1.zpl.includes('^PQ5'));
  assert.equal(bdm1.priceMissing, false);
  assert.equal(zplData.labels.find((l) => l.productCode === 'BDM-91').priceMissing, true);
  for (const l of zplData.labels) fs.writeFileSync(new URL(`api-REGULAR-${l.productCode}.zpl`, outDir), l.zpl);
});
await check('every size comes back with its own ^PW / ^LL; price off removes the price', async () => {
  const id = String(five.find((p) => p.productCode === 'BDM-51')._id);
  const expect = { REGULAR: [480, 320], MEDIUM: [400, 200], SMALL: [240, 160] };
  for (const size of ['REGULAR', 'MEDIUM', 'SMALL']) {
    for (const showPrice of [true, false]) {
      const r = await call('/sticker/zpl', { token: tokens.admin, method: 'POST', json: { productIds: [id], size, showPrice } });
      const zpl = r.data.data.labels[0].zpl;
      assert.ok(zpl.includes(`^PW${expect[size][0]}\n`) && zpl.includes(`^LL${expect[size][1]}\n`), size);
      assert.equal(zpl.includes('62.5/-'), showPrice, `${size} price ${showPrice}`);
      fs.writeFileSync(new URL(`api-${size}-BDM-51-${showPrice ? 'price' : 'noprice'}.zpl`, outDir), zpl);
    }
  }
});
await check('bad input is refused with a clear message', async () => {
  const id = String(five[0]._id);
  for (const json of [{ productIds: [] }, { productIds: ['x'] }, { productIds: [id], size: 'HUGE' }, { productIds: [id], copies: 501 }, { productIds: [id], copies: 0 }]) {
    const r = await call('/sticker/zpl', { token: tokens.admin, method: 'POST', json });
    assert.equal(r.status, 422, JSON.stringify(json));
  }
});
await check('a deleted product is reported as notFound, the rest still print', async () => {
  const r = await call('/sticker/zpl', { token: tokens.admin, method: 'POST', json: { productIds: [String(five[0]._id), String(new mongoose.Types.ObjectId())] } });
  assert.equal(r.data.data.labels.length, 1);
  assert.equal(r.data.data.notFound.length, 1);
});

console.log('Settings');
await check('defaults before anything is saved', async () => {
  const r = await call('/sticker/settings', { token: tokens.admin });
  assert.equal(r.data.data.isDefault, true);
  assert.equal(r.data.data.defaultSize, 'REGULAR');
  assert.equal(r.data.data.dpi, 203);
});
await check('saving for the branch, then 300 dpi changes ^PW/^LL and darkness/speed appear', async () => {
  const put = await call('/sticker/settings', { token: tokens.admin, method: 'PUT', json: { defaultSize: 'MEDIUM', dpi: 300, printerName: 'ZDesigner ZD421-300dpi ZPL', showPriceDefault: false, qrBaseUrl: 'https://bdmtiles.com/product/', darkness: 18, speed: 4 } });
  assert.equal(put.status, 200, put.text.slice(0, 200));
  const got = (await call('/sticker/settings', { token: tokens.admin })).data.data;
  assert.equal(got.isDefault, false);
  assert.equal(got.dpi, 300);
  assert.equal(await LabelSetting.countDocuments({ branch: branchId }), 1);
  const r = await call('/sticker/zpl', { token: tokens.admin, method: 'POST', json: { productIds: [String(five[0]._id)], size: 'REGULAR' } });
  const zpl = r.data.data.labels[0].zpl;
  assert.ok(zpl.includes('^PW709\n') && zpl.includes('^LL472\n'));
  assert.ok(zpl.includes('~SD18') && zpl.includes('^PR4'));
  assert.equal(zpl.includes('PRICE'), false, 'showPriceDefault false applies when the request does not say');
});
await check('invalid settings are refused', async () => {
  for (const json of [{ dpi: 600 }, { defaultSize: 'X' }, { qrBaseUrl: 'javascript:alert(1)' }, { darkness: 31 }, { speed: 1 }]) {
    assert.equal((await call('/sticker/settings', { token: tokens.admin, method: 'PUT', json })).status, 422, JSON.stringify(json));
  }
});
await check('saving again updates the same branch record', async () => {
  await call('/sticker/settings', { token: tokens.admin, method: 'PUT', json: { dpi: 203, darkness: null, speed: null, showPriceDefault: true, defaultSize: 'REGULAR' } });
  assert.equal(await LabelSetting.countDocuments({}), 1);
  const s = (await call('/sticker/settings', { token: tokens.admin })).data.data;
  assert.equal(s.dpi, 203); assert.equal(s.darkness, null);
});

console.log('Print log');
await check('success and failure entries are recorded with user, branch, size, copies, price flag', async () => {
  const before = await StickerPrintLog.countDocuments({});
  const r = await call('/sticker/print-log', { token: tokens.admin, method: 'POST', json: { entries: [
    { productId: String(five[0]._id), productCode: 'BDM-1', size: 'REGULAR', copies: 5, showPrice: true, status: 'success', method: 'zebra' },
    { productCode: 'BDM-51', size: 'SMALL', copies: 1, showPrice: false, status: 'failed', method: 'zebra', errorMessage: 'Printer connect nahi hai. Zebra Browser Print chalu karo.' },
  ] } });
  assert.equal(r.status, 201, r.text.slice(0, 200));
  assert.equal(await StickerPrintLog.countDocuments({}), before + 2);
  const failedEntry = await StickerPrintLog.findOne({ status: 'failed' }).lean();
  assert.equal(String(failedEntry.branch), branchId);
  assert.ok(failedEntry.user);
  assert.match(failedEntry.errorMessage, /Browser Print/);
  const list = await call('/sticker/print-log', { token: tokens.admin });
  assert.equal(list.status, 200);
  assert.ok(list.data.data[0].user.email);
});
await check('a GRN user can log their own prints', async () => {
  const r = await call('/sticker/print-log', { token: tokens.grn, method: 'POST', json: { productCode: 'BDM-1', size: 'MEDIUM', copies: 3, showPrice: true, status: 'success' } });
  assert.equal(r.status, 201);
});
await check('bad log entries are refused', async () => {
  assert.equal((await call('/sticker/print-log', { token: tokens.admin, method: 'POST', json: { productCode: '', size: 'REGULAR', copies: 1, status: 'success' } })).status, 422);
  assert.equal((await call('/sticker/print-log', { token: tokens.admin, method: 'POST', json: { productCode: 'A', size: 'REGULAR', copies: 9999, status: 'success' } })).status, 422);
});

console.log('Existing routes still work');
await check('GET /products returns the products with stock', async () => {
  const r = await call('/products?search=BDM-1&limit=100', { token: tokens.admin });
  assert.equal(r.status, 200);
  const bdm1 = r.data.data.find((p) => p.productCode === 'BDM-1');
  assert.equal(bdm1.stockAvailable, 35);
});
await check('GET /products/:id, /stock and /products/filter-options answer', async () => {
  assert.equal((await call(`/products/${five[0]._id}`, { token: tokens.admin })).status, 200);
  assert.equal((await call('/stock', { token: tokens.admin })).status, 200);
  assert.equal((await call('/products/filter-options', { token: tokens.admin })).status, 200);
});

await mongoose.disconnect();
console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}.`);
process.exit(failed ? 1 : 0);
