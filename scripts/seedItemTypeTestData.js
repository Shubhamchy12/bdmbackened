/**
 * Seeds a TEST database with old-style (pre item type) data for trying the item type migration
 * and the config API. Never use it on a real database.
 *
 *   node scripts/seedItemTypeTestData.js --uri mongodb://localhost:27017/bdmtiles_itemtypes_test --reset
 *
 * Guards: the URI must be on this machine AND the database name must contain "test".
 * --reset drops that database first. It does not read .env.
 *
 * What it creates, as the system looked before item types:
 *  - products and stock rows WITHOUT itemType (written straight to the collection so Mongoose
 *    does not add the new defaults), with only the original stock indexes
 *  - some stock rows that deliberately break "available = total - reserved - ... - sample"
 *  - one orphan stock row (its product does not exist)
 *  - departments for Tiles, Stone & Slabs, Sanitaryware, Bath Fittings, Building Materials,
 *    but no "Blocks & Bricks" category, so the missing-category report has something to show
 *  - one super admin to log in with
 */
import mongoose from 'mongoose';
import Branch from '../models/Branch.js';
import Warehouse from '../models/Warehouse.js';
import Category from '../models/Category.js';
import Brand from '../models/Brand.js';
import Product from '../models/Product.js';
import Stock from '../models/Stock.js';
import User from '../models/User.js';

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const URI = option('--uri');
const fail = (message) => { console.error(`\nSTOP: ${message}\n`); process.exit(2); };

if (!URI) fail('--uri is required.');
if (!/(^|\/\/)(?:[^@/]*@)?(127\.0\.0\.1|localhost|\[::1\]|::1)(:|\/|$)/i.test(URI)) fail('The database must be on this machine.');
const dbName = (URI.match(/^mongodb:\/\/[^/]+\/([^?]*)/i) || [])[1] || '';
if (!/test/i.test(dbName)) fail(`The database name "${dbName}" must contain "test".`);

export const TEST_LOGIN = { email: 'itemtest@example.test', password: 'ItemTest#2026' };

await mongoose.connect(URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 8000 });
try {
  if (args.includes('--reset')) await mongoose.connection.dropDatabase();
  else if (await Product.collection.countDocuments({}) > 0) fail('The test database already has data. Use --reset to start over.');

  const owner = new mongoose.Types.ObjectId();
  const now = new Date();

  const branch = await Branch.create({ branchCode: 'TEST01', name: 'Test Branch' });
  const warehouse = await Warehouse.create({ warehouseCode: 'WH1', name: 'Main Godown', branch: branch._id });
  const brand = await Brand.create({ name: 'TestBrand', createdBy: owner });

  const department = (name, systemKey) => Category.create({ name, systemKey, level: 1, parent: null, createdBy: owner });
  const tilesDept = await department('Tiles', 'tiles');
  await department('Stone & Slabs', 'stone-slabs');
  await department('Sanitaryware', 'sanitaryware');
  await department('Bath Fittings', 'bath-fittings');
  await department('Building Materials', 'building-materials');
  const floorTiles = await Category.create({ name: 'Floor Tiles', level: 2, parent: tilesDept._id, createdBy: owner });

  // ── legacy products: written to the collection, so there is no itemType field ──────────
  const legacy = (itemName, productCode, extra = {}) => ({
    productCode, itemName, aliasName: '', description: '', hsnCode: '6907', gst: 18,
    category: floorTiles._id, brand: brand._id, unit: 'Box', inventoryBaseUom: 'Box', inventoryUomVersion: 1,
    piecesPerBox: 4, sqftPerBox: 15.5, status: 'active', images: [], createdAt: now, updatedAt: now, ...extra,
  });
  const tileNames = ['Glossy White 600x600', 'Matt Grey 600x600', 'Wood Look 200x1200', 'Carving Beige 300x300', 'Parking Rustic 300x300', 'Wall Blue 300x450'];
  const tileDocs = tileNames.map((name, i) => legacy(name, `T${String(i + 1).padStart(3, '0')}`, { categoryType: 'tiles', tileSize: name.split(' ').pop() }));
  const odd = [
    legacy('Black Galaxy Granite Slab', 'G001', { categoryType: 'granite', unit: 'Pcs' }),
    legacy('Black Galaxy Raw Block', 'B001', { categoryType: 'stone_block', unit: 'Pcs' }),
    legacy('Wall Hung WC', 'S001', { categoryType: 'sanitaryware', unit: 'Pcs' }),
    legacy('Plain Product With No Type', 'X001'),
  ];
  const inserted = await Product.collection.insertMany([...tileDocs, ...odd]);
  const productId = (index) => inserted.insertedIds[index];

  // ── one product created the new way, to prove the new fields persist ───────────────────
  await Product.create({
    productCode: 'N001', itemName: 'New Style Slab', gst: 18, category: floorTiles._id, unit: 'Pcs',
    itemType: 'SLAB', itemAttributes: { stoneName: 'Black Galaxy', thickness: '18mm', finish: 'Polished' },
  });

  // ── legacy stock rows (no itemType, original fields only) ──────────────────────────────
  const row = (productIndex, shade, batch, q) => ({
    product: productId(productIndex), branch: branch._id, warehouse: warehouse._id, shade, batch,
    totalQty: 0, availableQty: 0, reservedQty: 0, quotedQty: 0, blockedQty: 0, damagedQty: 0, sampleQty: 0,
    transitQty: 0, shortQty: 0, baseUnit: 'Box', uomVersion: 1, zone: 'A', rack: '1', bin: String(productIndex + 1),
    purchaseRate: 400, landingCost: 420, tallySyncStatus: 'not_synced', createdAt: now, updatedAt: now, ...q,
  });
  const stockRows = [
    // consistent with  available = total - reserved - quoted - blocked - damaged - sample
    row(0, 'S1', 'B1', { totalQty: 100, availableQty: 100 }),
    row(0, 'S1', 'B2', { totalQty: 100, reservedQty: 20, availableQty: 80 }),
    row(1, 'S2', 'B1', { totalQty: 60, quotedQty: 10, damagedQty: 5, availableQty: 45 }),
    row(2, 'S1', 'B1', { totalQty: 40, blockedQty: 4, sampleQty: 1, availableQty: 35 }),
    row(3, 'S1', 'B1', { totalQty: 0, availableQty: 0 }),
    row(4, 'S1', 'B1', { totalQty: 250, reservedQty: 50, quotedQty: 25, availableQty: 175 }),
    row(6, 'G', 'L1', { totalQty: 1, availableQty: 1 }),
    row(8, 'WH', 'C1', { totalQty: 12, sampleQty: 2, availableQty: 10 }),
    // breaks the formula: reserved is not taken out of available
    row(1, 'S2', 'B2', { totalQty: 100, reservedQty: 20, availableQty: 100 }),
    // breaks the formula: available is more than total
    row(2, 'S2', 'B1', { totalQty: 50, availableQty: 60 }),
    // fits "minus transit", breaks the brief formula
    row(3, 'S2', 'B1', { totalQty: 100, transitQty: 10, availableQty: 90 }),
    // sample not taken out of available
    row(5, 'S1', 'B1', { totalQty: 30, sampleQty: 5, availableQty: 30 }),
    // product that no longer exists
    { ...row(0, 'ORPHAN', 'B1', { totalQty: 5, availableQty: 5 }), product: new mongoose.Types.ObjectId() },
  ];
  // The original stock indexes only (as before this change).
  await Stock.collection.createIndex({ branch: 1, product: 1, warehouse: 1, shade: 1, batch: 1 }, { unique: true });
  await Stock.collection.createIndex({ branch: 1, product: 1, availableQty: 1 });
  await Stock.collection.createIndex({ branch: 1, warehouse: 1 });
  await Stock.collection.insertMany(stockRows);

  await User.create({
    name: 'Item Test Admin', username: 'itemtest', email: TEST_LOGIN.email, password: TEST_LOGIN.password,
    phone: '9000000001', role: 'super_admin', permissions: ['*'], status: 'Active', assignedBranches: [branch._id],
  });

  console.log(`Seeded ${dbName}:`);
  console.log(`  products ${tileDocs.length + odd.length} old-style + 1 new-style, stock rows ${stockRows.length}`);
  console.log(`  branch ${branch._id}  (header X-Branch-Id)`);
  console.log(`  login  ${TEST_LOGIN.email} / ${TEST_LOGIN.password}`);
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
