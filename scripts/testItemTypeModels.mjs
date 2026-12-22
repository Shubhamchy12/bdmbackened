/**
 * Step 3 checks: Product and Stock model changes, the new unique indexes, the category-default
 * lookup and the safety rules of the migration script.
 *
 * Needs a MongoDB on this machine. Uses its own database and drops it before and after:
 *   node scripts/testItemTypeModels.mjs [mongodb://localhost:27017/bdmtiles_itemtypes_unit_test]
 *
 * Refuses any database that is not local or whose name does not contain "test".
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import Stock from '../models/Stock.js';
import Category from '../models/Category.js';
import { resolveDefaultCategory, resolveAllDefaultCategories } from '../services/itemTypeCategoryService.js';

const URI = process.argv[2] || 'mongodb://localhost:27017/bdmtiles_itemtypes_unit_test';
const dbName = (URI.match(/^mongodb:\/\/[^/]+\/([^?]*)/i) || [])[1] || '';
if (!/(^|\/\/)(?:[^@/]*@)?(127\.0\.0\.1|localhost|\[::1\]|::1)(:|\/|$)/i.test(URI) || !/test/i.test(dbName)) {
  console.error(`STOP: ${URI} is not a local database with "test" in its name.`);
  process.exit(2);
}

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (error) { failed += 1; console.error(`  FAIL ${name}\n       ${error.message}`); }
};
const rejects = async (promise, matcher) => {
  try { await promise; } catch (error) {
    if (!matcher(error)) throw new Error(`rejected for the wrong reason: ${error.message}`);
    return;
  }
  throw new Error('expected a rejection but it succeeded');
};
const isDuplicate = (error) => error.code === 11000;
const oid = () => new mongoose.Types.ObjectId();

// ── 1. models, no database needed ───────────────────────────────────────────────────────
console.log('Product model');
await test('a new product defaults to TILES and keeps `attributes` empty', () => {
  const product = new Product({ itemName: 'x', category: oid(), unit: 'Box' });
  assert.equal(product.itemType, 'TILES');
  assert.equal(product.itemAttributes, undefined);
  assert.equal(product.attributes, undefined);
});
await test('itemType accepts the six types and rejects anything else', async () => {
  for (const itemType of ['TILES', 'SLAB', 'RAW_BLOCK', 'AAC_BLOCK', 'SANITARY', 'FITTINGS']) {
    assert.equal(new Product({ itemName: 'x', category: oid(), unit: 'Box', itemType }).validateSync(), undefined, itemType);
  }
  const error = new Product({ itemName: 'x', category: oid(), unit: 'Box', itemType: 'GLASS' }).validateSync();
  assert.ok(error?.errors?.itemType, 'GLASS must be rejected');
});
await test('itemAttributes holds type fields and does not touch attributes', () => {
  const product = new Product({ itemName: 'x', category: oid(), unit: 'Pcs', itemType: 'SLAB', itemAttributes: { stoneName: 'Black Galaxy', thickness: '18mm' } });
  assert.deepEqual(product.toObject().itemAttributes, { stoneName: 'Black Galaxy', thickness: '18mm' });
  assert.equal(product.attributes, undefined);
});

console.log('Stock model');
const stockBase = () => ({ product: oid(), warehouse: oid(), branch: oid() });
await test('a new stock row defaults to TILES / BATCH_QUANTITY and unused fields are null', () => {
  const row = new Stock(stockBase());
  assert.equal(row.itemType, 'TILES');
  assert.equal(row.trackingMode, 'BATCH_QUANTITY');
  assert.equal(row.dimensionUnit, 'mm');
  assert.equal(row.loosePcs, 0);
  for (const field of ['identityNo', 'parentIdentityNo', 'serialNo', 'colour', 'grade', 'calibre', 'modelNo', 'length', 'width',
    'height', 'thickness', 'grossSqft', 'netSqft', 'cbm', 'weightTon', 'photo', 'status', 'warrantyExpiryDate', 'unit']) {
    assert.equal(row[field], null, `${field} should default to null`);
  }
});
await test('old fields and defaults are unchanged', () => {
  const row = new Stock(stockBase());
  for (const field of ['totalQty', 'availableQty', 'reservedQty', 'quotedQty', 'blockedQty', 'damagedQty', 'sampleQty', 'transitQty', 'shortQty']) {
    assert.equal(row[field], 0, field);
  }
  assert.equal(row.baseUnit, 'Unit');
  assert.equal(row.tallySyncStatus, 'not_synced');
});
await test('a slab row validates with its piece fields', () => {
  const row = new Stock({
    ...stockBase(), itemType: 'SLAB', trackingMode: 'INDIVIDUAL_PIECE', identityNo: 'SL-001', batch: 'SL-001', totalQty: 1, availableQty: 1,
    length: 2438.4, width: 1219.2, thickness: 18, dimensionUnit: 'ft', grossSqft: 32, netSqft: 31.5, photo: '/uploads/s.jpg', status: 'AVAILABLE',
  });
  assert.equal(row.validateSync(), undefined);
});
await test('bad status, unit, tracking mode, item type and negative size are rejected', () => {
  const bad = { status: 'LOST', dimensionUnit: 'yard', trackingMode: 'MAGIC', itemType: 'GLASS', length: -1 };
  const error = new Stock({ ...stockBase(), ...bad }).validateSync();
  for (const field of Object.keys(bad)) assert.ok(error?.errors?.[field], `${field} should be rejected`);
});
await test('index definitions: original three kept, two partial unique indexes added', () => {
  const indexes = Stock.schema.indexes();
  const find = (key) => indexes.find(([fields]) => JSON.stringify(fields) === JSON.stringify(key));
  const compound = find({ branch: 1, product: 1, warehouse: 1, shade: 1, batch: 1 });
  assert.ok(compound && compound[1].unique === true, 'existing compound unique index must be unchanged');
  assert.ok(find({ branch: 1, product: 1, availableQty: 1 }));
  assert.ok(find({ branch: 1, warehouse: 1 }));
  const identity = find({ branch: 1, identityNo: 1 });
  const serial = find({ branch: 1, serialNo: 1 });
  assert.equal(identity[1].unique, true);
  assert.deepEqual(identity[1].partialFilterExpression, { identityNo: { $type: 'string' } });
  assert.equal(serial[1].unique, true);
  assert.deepEqual(serial[1].partialFilterExpression, { serialNo: { $type: 'string' } });
});

// ── 2. database ─────────────────────────────────────────────────────────────────────────
await mongoose.connect(URI, { serverSelectionTimeoutMS: 8000 });
await mongoose.connection.dropDatabase();
await Promise.all([Stock.init(), Product.init(), Category.init()]);

console.log('Stock indexes against a real MongoDB');
const branchA = oid();
const branchB = oid();
const warehouse = oid();
const slab = (overrides) => ({
  branch: branchA, warehouse, product: oid(), itemType: 'SLAB', trackingMode: 'INDIVIDUAL_PIECE',
  totalQty: 1, availableQty: 1, status: 'AVAILABLE', ...overrides,
});

await test('many old-style rows with no identityNo / serialNo coexist', async () => {
  const product = oid();
  for (const batch of ['B1', 'B2', 'B3']) await Stock.create({ branch: branchA, warehouse, product, shade: 'S', batch, totalQty: 10, availableQty: 10 });
  assert.equal(await Stock.countDocuments({ product }), 3);
});
await test('the original compound unique index still blocks a duplicate row', async () => {
  const product = oid();
  await Stock.create({ branch: branchA, warehouse, product, shade: 'S', batch: 'B1' });
  await rejects(Stock.create({ branch: branchA, warehouse, product, shade: 'S', batch: 'B1' }), isDuplicate);
});
await test('the same Slab No cannot exist twice in a branch, even on another product', async () => {
  await Stock.create(slab({ identityNo: 'SL-100', batch: 'SL-100' }));
  await rejects(Stock.create(slab({ identityNo: 'SL-100', batch: 'SL-100' })), isDuplicate);
  await rejects(Stock.create(slab({ identityNo: 'SL-100', batch: 'other-batch' })), isDuplicate);
});
await test('the same Slab No is allowed in a different branch', async () => {
  await Stock.create(slab({ branch: branchB, identityNo: 'SL-100', batch: 'SL-100' }));
});
await test('two slabs of one product and warehouse coexist when batch carries the Slab No', async () => {
  const product = oid();
  await Stock.create(slab({ product, identityNo: 'SL-201', batch: 'SL-201' }));
  await Stock.create(slab({ product, identityNo: 'SL-202', batch: 'SL-202' }));
  assert.equal(await Stock.countDocuments({ product }), 2);
});
await test('a Serial No cannot exist twice in a branch; null serials are unlimited', async () => {
  await Stock.create({ branch: branchA, warehouse, product: oid(), itemType: 'FITTINGS', serialNo: 'SN-1', batch: 'SN-1', totalQty: 1, availableQty: 1 });
  await rejects(Stock.create({ branch: branchA, warehouse, product: oid(), itemType: 'FITTINGS', serialNo: 'SN-1', batch: 'SN-1' }), isDuplicate);
  for (const batch of ['n1', 'n2', 'n3']) await Stock.create({ branch: branchA, warehouse, product: oid(), itemType: 'FITTINGS', batch });
});
await test('a block cut into slabs keeps the parent block number', async () => {
  const product = oid();
  await Stock.create(slab({ product, itemType: 'RAW_BLOCK', identityNo: 'BL-014', batch: 'BL-014', status: 'CUT', totalQty: 0, availableQty: 0 }));
  for (const seq of ['01', '02']) {
    await Stock.create(slab({ product: oid(), identityNo: `BL-014/${seq}`, batch: `BL-014/${seq}`, parentIdentityNo: 'BL-014' }));
  }
  assert.equal(await Stock.countDocuments({ parentIdentityNo: 'BL-014' }), 2);
});

console.log('Old documents keep working');
await test('a stock row saved before item types reads back as TILES with null piece fields', async () => {
  const { insertedId } = await Stock.collection.insertOne({
    product: oid(), branch: branchA, warehouse, shade: 'LEGACY', batch: 'L1', totalQty: 7, availableQty: 7, reservedQty: 0,
    quotedQty: 0, blockedQty: 0, damagedQty: 0, sampleQty: 0, transitQty: 0, shortQty: 0, createdAt: new Date(), updatedAt: new Date(),
  });
  const row = await Stock.findById(insertedId);
  assert.equal(row.itemType, 'TILES');
  assert.equal(row.trackingMode, 'BATCH_QUANTITY');
  assert.equal(row.identityNo, null);
  assert.equal(row.totalQty, 7);
});
await test('a product saved before item types reads back as TILES', async () => {
  const { insertedId } = await Product.collection.insertOne({
    itemName: 'Legacy', category: oid(), gst: 18, unit: 'Box', status: 'active', categoryType: 'tiles',
    attributes: { finish: 'Glossy' }, createdAt: new Date(), updatedAt: new Date(),
  });
  const product = await Product.findById(insertedId);
  assert.equal(product.itemType, 'TILES');
  assert.equal(product.itemAttributes, undefined);
  assert.equal(product.attributes.get('finish'), 'Glossy');
});
await test('itemAttributes survive a save and a reload; attributes stay separate', async () => {
  const saved = await Product.create({
    itemName: 'AAC 600', category: oid(), unit: 'Pcs', itemType: 'AAC_BLOCK',
    itemAttributes: { blockSize: '600x200x100', grade: 'AAC 4', pcsPerPallet: 100 },
  });
  const loaded = await Product.findById(saved._id).lean();
  assert.deepEqual(loaded.itemAttributes, { blockSize: '600x200x100', grade: 'AAC 4', pcsPerPallet: 100 });
  assert.equal(loaded.attributes, undefined);
});

console.log('Default category lookup');
const owner = oid();
const dept = (name, systemKey, extra = {}) => Category.create({ name, systemKey, level: 1, parent: null, createdBy: owner, ...extra });
await test('every type is reported missing on an empty taxonomy, and nothing is created', async () => {
  const { missing, byType } = await resolveAllDefaultCategories();
  assert.deepEqual(missing.sort(), ['AAC_BLOCK', 'FITTINGS', 'RAW_BLOCK', 'SANITARY', 'SLAB', 'TILES']);
  assert.equal(byType.TILES.status, 'missing');
  assert.match(byType.TILES.reason, /systemKey "tiles"/);
  assert.equal(await Category.countDocuments({}), 0, 'the lookup must not create categories');
});
await test('departments are found by systemKey', async () => {
  await dept('Tiles', 'tiles');
  await dept('Stone & Slabs', 'stone-slabs');
  const tiles = await resolveDefaultCategory('TILES');
  assert.equal(tiles.status, 'found');
  assert.equal(tiles.category.name, 'Tiles');
  assert.equal((await resolveDefaultCategory('SLAB')).category.name, 'Stone & Slabs');
  assert.equal((await resolveDefaultCategory('RAW_BLOCK')).category.name, 'Stone & Slabs');
});
await test('an inactive department counts as missing', async () => {
  await dept('Sanitaryware', 'sanitaryware', { status: 'inactive' });
  const result = await resolveDefaultCategory('SANITARY');
  assert.equal(result.status, 'missing');
});
await test('AAC needs its category inside Building Materials, matched case-insensitively', async () => {
  const building = await dept('Building Materials', 'building-materials');
  const without = await resolveDefaultCategory('AAC_BLOCK');
  assert.equal(without.status, 'missing');
  assert.match(without.reason, /no active category "Blocks & Bricks"/);
  await Category.create({ name: 'blocks & bricks', level: 2, parent: building._id, createdBy: owner });
  const withIt = await resolveDefaultCategory('AAC_BLOCK');
  assert.equal(withIt.status, 'found');
  assert.equal(withIt.category.level, 2);
});
await test('an unknown item type has no rule', async () => {
  assert.equal((await resolveDefaultCategory('GLASS')).status, 'no-rule');
});

console.log('Migration script safety');
const here = path.dirname(fileURLToPath(import.meta.url));
const migrate = (...args) => spawnSync(process.execPath, [path.join(here, 'migrateItemTypes.js'), ...args], { encoding: 'utf8', timeout: 60000 });
await test('refuses to run without --uri (it never reads .env)', () => {
  const result = migrate();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--uri is required/);
});
await test('refuses a database that is not on this machine', () => {
  const result = migrate('--uri', 'mongodb+srv://someone:secret@cluster0.example.mongodb.net/live');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not on this machine/);
  assert.ok(!result.stderr.includes('secret'), 'credentials must not be printed');
});
await test('refuses --execute without --i-have-a-backup', () => {
  const result = migrate('--uri', URI, '--execute');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /i-have-a-backup/);
});

console.log('Dry-run is read-only');
await test('a dry-run changes no document and no index', async () => {
  await mongoose.connection.dropDatabase();
  const owner2 = oid();
  await Product.collection.insertMany([
    { itemName: 'Old 1', category: owner2, gst: 18, unit: 'Box', categoryType: 'tiles', status: 'active' },
    { itemName: 'Old 2', category: owner2, gst: 18, unit: 'Pcs', categoryType: 'granite', status: 'active' },
  ]);
  await Stock.collection.insertMany([
    { product: oid(), branch: branchA, warehouse, shade: 'a', batch: 'b', totalQty: 5, availableQty: 5 },
    { product: oid(), branch: branchA, warehouse, shade: 'a', batch: 'c', totalQty: 5, availableQty: 9 },
  ]);
  const snapshot = async () => ({
    products: JSON.stringify(await Product.collection.find({}).sort({ _id: 1 }).toArray()),
    stock: JSON.stringify(await Stock.collection.find({}).sort({ _id: 1 }).toArray()),
    indexes: JSON.stringify((await Stock.collection.indexes()).map((i) => i.name).sort()),
    collections: JSON.stringify((await mongoose.connection.db.listCollections().toArray()).map((c) => c.name).sort()),
  });
  const before = await snapshot();
  const result = migrate('--uri', URI);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /DRY-RUN \(read-only, nothing is written\)/);
  assert.match(result.stdout, /Would be set to TILES:\s+2/);
  assert.match(result.stdout, /Nothing was written\./);
  const after = await snapshot();
  assert.deepEqual(after, before);
});

await mongoose.connection.dropDatabase();
await mongoose.disconnect();
console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}.`);
process.exit(failed ? 1 : 0);
