/**
 * Step 2 checks for the item type config, the formula engine and the config route.
 * No database and no network. Run:  node scripts/testItemTypeConfig.mjs
 */
import assert from 'node:assert/strict';
import {
  ITEM_TYPES, ITEM_TYPE_CONFIG, TRACKING_MODES, getPublicItemTypeConfig, validateItemTypeConfig,
  conversionsFor, fieldsFor, isIndividualPiece, getTypeConfig,
} from '../config/itemTypeConfig.js';
import { applyConversions, evaluateFormula } from '../utils/itemTypeFormula.js';
import { makeDimensionConverter } from '../utils/dimensionUnits.js';
import { DIMENSION_UNITS, PRODUCT_ATTRIBUTES_FIELD } from '../config/itemTypeConfig.js';
import itemTypeConfigRouter from '../routes/itemTypeConfigRoutes.js';

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (error) { console.error(`  FAIL ${name}\n       ${error.message}`); process.exitCode = 1; }
};
const near = (actual, expected, tolerance = 0.005) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);

console.log('Config structure');
test('config passes its own integrity check', () => assert.deepEqual(validateItemTypeConfig(), []));
test('six item types, each with every section', () => {
  assert.deepEqual(ITEM_TYPES, ['TILES', 'SLAB', 'RAW_BLOCK', 'AAC_BLOCK', 'SANITARY', 'FITTINGS']);
  for (const type of ITEM_TYPES) {
    const config = ITEM_TYPE_CONFIG[type];
    for (const key of ['label', 'icon', 'colour', 'trackingMode', 'units', 'productFields', 'stock', 'grn', 'quotation',
      'dispatch', 'search', 'listColumns', 'stockColumns', 'validation', 'conversions']) {
      assert.ok(key in config, `${type} is missing ${key}`);
    }
  }
});
test('tracking modes match the brief', () => {
  const expected = { TILES: 'BATCH_QUANTITY', AAC_BLOCK: 'SIZE_QUANTITY', SANITARY: 'PIECE_QUANTITY', FITTINGS: 'PIECE_QUANTITY', SLAB: 'INDIVIDUAL_PIECE', RAW_BLOCK: 'INDIVIDUAL_PIECE' };
  for (const [type, mode] of Object.entries(expected)) assert.equal(ITEM_TYPE_CONFIG[type].trackingMode, mode);
  assert.deepEqual(ITEM_TYPES.filter(isIndividualPiece), ['SLAB', 'RAW_BLOCK']);
  assert.equal(TRACKING_MODES.INDIVIDUAL_PIECE.quantityMode, 'ONE');
});
test('type-specific product fields match the brief', () => {
  const names = (type) => ITEM_TYPE_CONFIG[type].productFields.map((f) => f.name);
  assert.deepEqual(names('TILES'), ['size', 'thickness', 'finish', 'pcsPerBox', 'sqftPerBox']);
  assert.deepEqual(names('SLAB'), ['stoneName', 'thickness', 'finish']);
  assert.deepEqual(names('RAW_BLOCK'), ['stoneName']);
  assert.deepEqual(names('AAC_BLOCK'), ['blockSize', 'grade', 'density', 'pcsPerPallet', 'cbmPerPiece']);
  assert.deepEqual(names('SANITARY'), ['modelNo', 'colour', 'grade', 'isSetItem', 'setItems']);
  assert.deepEqual(names('FITTINGS'), ['modelNo', 'finish', 'warrantyMonths', 'serialRequired']);
});
test('common product fields map to real Product columns', () => {
  const targets = Object.fromEntries(fieldsFor('TILES', 'product').filter((f) => f.target).map((f) => [f.name, f.target]));
  assert.equal(targets.name, 'itemName');
  assert.equal(targets.gstPercent, 'gst');
  assert.equal(targets.baseUnit, 'unit');
  assert.equal(targets.sku, 'productCode');
});
test('required GRN fields per type', () => {
  const requiredNames = (type) => fieldsFor(type, 'grn').filter((f) => f.required).map((f) => f.name);
  for (const name of ['shade', 'batch', 'calibre', 'grade']) assert.ok(requiredNames('TILES').includes(name), `TILES grn ${name}`);
  for (const name of ['identityNo', 'length', 'width', 'thickness', 'photo']) assert.ok(requiredNames('SLAB').includes(name), `SLAB grn ${name}`);
  for (const name of ['identityNo', 'length', 'width', 'height', 'cbm', 'weightTon']) assert.ok(requiredNames('RAW_BLOCK').includes(name), `BLOCK grn ${name}`);
  for (const name of ['blockSize', 'grade']) assert.ok(requiredNames('AAC_BLOCK').includes(name), `AAC grn ${name}`);
  for (const name of ['modelNo', 'colour']) assert.ok(requiredNames('SANITARY').includes(name), `SANITARY grn ${name}`);
  for (const name of ['modelNo', 'finish']) assert.ok(requiredNames('FITTINGS').includes(name), `FITTINGS grn ${name}`);
  assert.ok(!fieldsFor('SANITARY', 'grn').some((f) => ['shade', 'batch'].includes(f.name)), 'sanitary must not use shade/batch');
});
test('serial numbers are conditional on serialRequired', () => {
  const serial = fieldsFor('FITTINGS', 'grn').find((f) => f.name === 'serialNos');
  assert.deepEqual(serial.requiredWhen, { attribute: 'serialRequired', equals: true });
});
test('config is JSON-safe (survives the API) and frozen', () => {
  const copy = JSON.parse(JSON.stringify(getPublicItemTypeConfig()));
  assert.deepEqual(copy.itemTypes, ITEM_TYPES);
  assert.throws(() => { 'use strict'; ITEM_TYPE_CONFIG.TILES.label = 'x'; });
  assert.throws(() => { 'use strict'; ITEM_TYPE_CONFIG.TILES.productFields.push({}); });
});

console.log('Item attributes, dimension units, categories');
const dims = makeDimensionConverter(DIMENSION_UNITS);
const run = (type, scope, values, changed) => applyConversions(conversionsFor(type, scope), values, { changed });
test('type-specific values go to itemAttributes, never the old attributes field', () => {
  assert.equal(PRODUCT_ATTRIBUTES_FIELD, 'itemAttributes');
  for (const type of ITEM_TYPES) {
    for (const entry of ITEM_TYPE_CONFIG[type].productFields) assert.equal(entry.storeIn, 'itemAttributes', `${type}.${entry.name}`);
  }
  assert.equal(getPublicItemTypeConfig().productAttributesField, 'itemAttributes');
});
test('category is auto-filled and hidden, so the user never selects it', () => {
  const category = fieldsFor('SLAB', 'product').find((f) => f.name === 'category');
  assert.equal(category.autoDefault, true);
  assert.equal(category.hidden, true);
  assert.equal(category.target, 'category');
});
test('every type names its default category by systemKey', () => {
  const keys = Object.fromEntries(ITEM_TYPES.map((type) => [type, ITEM_TYPE_CONFIG[type].categoryDefault]));
  assert.deepEqual(keys.TILES, { systemKey: 'tiles' });
  assert.deepEqual(keys.SLAB, { systemKey: 'stone-slabs' });
  assert.deepEqual(keys.RAW_BLOCK, { systemKey: 'stone-slabs' });
  assert.deepEqual(keys.AAC_BLOCK, { systemKey: 'building-materials', categoryName: 'Blocks & Bricks' });
  assert.deepEqual(keys.SANITARY, { systemKey: 'sanitaryware' });
  assert.deepEqual(keys.FITTINGS, { systemKey: 'bath-fittings' });
});
test('mm / cm / inch / ft entry is offered for Slab and Raw Block only', () => {
  for (const type of ['SLAB', 'RAW_BLOCK']) {
    assert.deepEqual(ITEM_TYPE_CONFIG[type].dimensionUnits.allowed, ['mm', 'cm', 'inch', 'ft']);
    assert.equal(ITEM_TYPE_CONFIG[type].dimensionUnits.storageUnit, 'mm');
  }
  for (const type of ['TILES', 'AAC_BLOCK', 'SANITARY', 'FITTINGS']) {
    assert.equal(ITEM_TYPE_CONFIG[type].dimensionUnits, undefined, `${type} must keep its existing size handling`);
    for (const stage of ['grn', 'quotation', 'dispatch']) {
      assert.ok(!ITEM_TYPE_CONFIG[type][stage].fields.some((f) => f.dimension), `${type}.${stage} has a dimension field`);
    }
  }
  const slabDimensionFields = ITEM_TYPE_CONFIG.SLAB.grn.fields.filter((f) => f.dimension).map((f) => f.name);
  assert.deepEqual(slabDimensionFields, ['length', 'width', 'thickness', 'netLength', 'netWidth']);
  const blockDimensionFields = ITEM_TYPE_CONFIG.RAW_BLOCK.grn.fields.filter((f) => f.dimension).map((f) => f.name);
  assert.deepEqual(blockDimensionFields, ['length', 'width', 'height']);
});
test('typed units convert to exact millimetres', () => {
  assert.equal(dims.toMm(8, 'ft'), 2438.4);
  assert.equal(dims.toMm(96, 'inch'), 2438.4);
  assert.equal(dims.toMm(243.84, 'cm'), 2438.4);
  assert.equal(dims.toMm(2438.4, 'mm'), 2438.4);
  assert.equal(dims.toMm(0.5, 'inch'), 12.7);
});
test('size is shown back in the unit the user entered', () => {
  for (const [value, unit] of [[8, 'ft'], [96, 'inch'], [243.84, 'cm'], [2438.4, 'mm'], [7.5, 'ft'], [18.5, 'inch']]) {
    assert.equal(dims.fromMm(dims.toMm(value, unit), unit), value, `${value} ${unit} did not round-trip`);
  }
  assert.equal(dims.format(2438.4, 'ft'), '8 ft');
  assert.equal(dims.format(2438.4, 'inch'), '96 inch');
  assert.equal(dims.format(null, 'ft'), '');
});
test('bad unit or value never converts', () => {
  assert.equal(dims.toMm(8, 'yard'), null);
  assert.equal(dims.toMm('', 'ft'), null);
  assert.equal(dims.toMm('abc', 'ft'), null);
  assert.equal(dims.toMm(8, 'constructor'), null);
  assert.equal(dims.toMm(8, '__proto__'), null);
  assert.equal(dims.fromMm(100, 'yard'), null);
});
test('a slab typed as 8 ft x 4 ft is 32 sq.ft through the same conversion', () => {
  const values = { length: dims.toMm(8, 'ft'), width: dims.toMm(4, 'ft') };
  near(run('SLAB', 'grn', values).grossSqft, 32);
});
test('block typed in feet gives the same cbm as the same block in mm', () => {
  const inFeet = run('RAW_BLOCK', 'grn', { length: dims.toMm(9, 'ft'), width: dims.toMm(5, 'ft'), height: dims.toMm(5, 'ft') });
  const inMm = run('RAW_BLOCK', 'grn', { length: 2743.2, width: 1524, height: 1524 });
  assert.equal(inFeet.cbm, inMm.cbm);
});

console.log('Conversions');
test('tiles: 100 sq.ft at 10% wastage with 15.5 sq.ft/box = 8 boxes', () => {
  const out = run('TILES', 'quotation', { sqft: 100, wastagePct: 10, sqftPerBox: 15.5 }, 'sqft');
  assert.equal(out.boxes, 8); // 110 / 15.5 = 7.1 -> 8
  near(out.billedSqft, 124);
});
test('tiles: exact fit does not round up (93 sq.ft / 15.5 = 6 boxes)', () => {
  assert.equal(run('TILES', 'quotation', { sqft: 93, sqftPerBox: 15.5 }, 'sqft').boxes, 6);
});
test('tiles: boxes to sq.ft', () => {
  near(run('TILES', 'quotation', { boxes: 8, sqftPerBox: 15.5 }, 'boxes').sqft, 124);
});
test('tiles: two-way conversions do not overwrite each other', () => {
  const out = run('TILES', 'quotation', { sqft: 100, boxes: 3, sqftPerBox: 15.5 }, 'sqft');
  assert.ok(!('sqft' in out), 'must not recompute the field the user just typed');
});
test('tiles GRN: boxes + loose pcs to sq.ft and pieces', () => {
  const out = run('TILES', 'grn', { boxes: 10, loosePcs: 2, pcsPerBox: 4, sqftPerBox: 16 });
  near(out.sqft, 168);
  assert.equal(out.totalPcs, 42);
});
test('tiles GRN: blank loose pcs still computes', () => {
  assert.equal(run('TILES', 'grn', { boxes: 10, pcsPerBox: 4, sqftPerBox: 16 }).totalPcs, 40);
});
test('slab: 2400 x 1200 mm = 31.00 gross sq.ft, net defaults to gross', () => {
  const out = run('SLAB', 'grn', { length: 2400, width: 1200 });
  near(out.grossSqft, 31.0);
  near(out.netSqft, 31.0);
});
test('slab: net area from net dimensions', () => {
  near(run('SLAB', 'grn', { length: 2400, width: 1200, netLength: 2300, netWidth: 1150 }).netSqft, 28.47);
});
test('raw block: 2800 x 1600 x 1500 mm = 6.72 cbm', () => {
  near(run('RAW_BLOCK', 'grn', { length: 2800, width: 1600, height: 1500 }).cbm, 6.72);
});
test('block cutting: recovery, wastage and cost per sq.ft', () => {
  const slab = run('RAW_BLOCK', 'cutting', { length: 2800, width: 1600, thickness: 20 });
  near(slab.slabSqft, 48.22);
  near(slab.slabCbm, 0.0896, 0.00005);
  const total = run('RAW_BLOCK', 'cutting', { totalSlabCbm: 4.2, blockCbm: 6.72, blockCost: 200000, totalSlabSqft: 1500 });
  near(total.recoveryPct, 62.5);
  near(total.wastagePct, 37.5);
  near(total.costPerSqft, 133.33);
});
test('AAC: cbm per piece from "600x200x100" = 0.012', () => {
  near(run('AAC_BLOCK', 'product', { blockSize: '600x200x100' }).cbmPerPiece, 0.012, 1e-9);
  near(run('AAC_BLOCK', 'product', { blockSize: '600 X 200 x 100' }).cbmPerPiece, 0.012, 1e-9);
});
test('AAC: cbm to pieces and pieces to cbm round-trip', () => {
  const pieces = run('AAC_BLOCK', 'quotation', { cbm: 1, cbmPerPiece: 0.012 }, 'cbm').pieces;
  assert.equal(pieces, 84); // 83.33 -> 84
  near(run('AAC_BLOCK', 'quotation', { pieces: 84, cbmPerPiece: 0.012 }, 'pieces').cbm, 1.008, 1e-9);
});
test('AAC: pieces to pallets and loose pieces', () => {
  const out = run('AAC_BLOCK', 'grn', { pieces: 250, pcsPerPallet: 100, cbmPerPiece: 0.012 });
  assert.equal(out.pallets, 2);
  assert.equal(out.loosePieces, 50);
  near(out.cbm, 3);
});
test('fittings: warranty expiry = invoice date + months', () => {
  const out = run('FITTINGS', 'invoice', { invoiceDate: '2026-01-15', warrantyMonths: 24 });
  assert.equal(out.warrantyExpiryDate, '2028-01-15');
});
test('fittings: month-end is clamped (31 Jan + 1 month = 28 Feb)', () => {
  assert.equal(run('FITTINGS', 'invoice', { invoiceDate: '2027-01-31', warrantyMonths: 1 }).warrantyExpiryDate, '2027-02-28');
});

console.log('Formula engine safety');
test('missing input gives null, not NaN or an exception', () => {
  assert.equal(evaluateFormula({ op: 'mul', args: ['a', 'b'] }, { a: 2 }), null);
});
test('divide by zero gives null', () => assert.equal(evaluateFormula({ op: 'div', args: [1, 0] }), null));
test('unknown op and junk input give null (nothing is eval()d)', () => {
  assert.equal(evaluateFormula({ op: 'constructor', args: [1] }), null);
  assert.equal(evaluateFormula('process.exit(1)', {}), null);
  assert.equal(evaluateFormula({ op: 'mul', args: ['a', 2] }, { a: '__proto__' }), null);
});
test('prototype names are not treated as ops or variables', () => {
  assert.equal(evaluateFormula({ op: 'constructor', args: [5] }), null);
  assert.equal(evaluateFormula({ op: 'toString', args: [5] }), null);
  assert.equal(evaluateFormula('constructor', {}), null);
  assert.equal(evaluateFormula('__proto__', {}), null);
});
test('blank string and false are not numbers', () => {
  assert.equal(evaluateFormula({ op: 'add', args: ['a', 1] }, { a: '' }), null);
  assert.equal(evaluateFormula({ op: 'add', args: ['a', 1] }, { a: false }), null);
});

console.log('Config route');
const routeLayer = itemTypeConfigRouter.stack.find((layer) => layer.route?.path === '/');
const handler = routeLayer.route.stack[0].handle;
const call = (query) => {
  const result = { headers: {} };
  const res = {
    set: (key, value) => { result.headers[key] = value; return res; },
    status: (code) => { result.status = code; return res; },
    json: (body) => { result.body = body; result.status ||= 200; return res; },
  };
  handler({ query }, res);
  return result;
};
test('route is behind authentication', () => {
  assert.equal(itemTypeConfigRouter.stack[0].name, 'protect');
});
test('GET / returns the full config', () => {
  const { status, body, headers } = call({});
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.deepEqual(body.data.itemTypes, ITEM_TYPES);
  assert.ok(headers['Cache-Control'].includes('max-age'));
});
test('GET /?itemType=slab returns just that type', () => {
  const { status, body } = call({ itemType: 'slab' });
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body.data.types), ['SLAB']);
  assert.deepEqual(body.data.types.SLAB, getTypeConfig('SLAB'));
});
test('GET /?itemType=GLASS is rejected with a clear message', () => {
  const { status, body } = call({ itemType: 'GLASS' });
  assert.equal(status, 422);
  assert.match(body.message, /Unknown item type "GLASS".*TILES/);
});

console.log(`\n${passed} checks passed${process.exitCode ? ', with failures' : ''}.`);
