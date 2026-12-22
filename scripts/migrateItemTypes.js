/**
 * Item type migration: adds `itemType` to existing products and stock rows, and checks that
 * the available-quantity formula holds on the data you already have.
 *
 * DRY-RUN BY DEFAULT. A dry-run only reads. It prints what --execute would change plus the
 * formula check, and writes nothing, not even indexes (auto-index is switched off).
 *
 *   node scripts/migrateItemTypes.js --uri mongodb://localhost:27017/bdmtiles_itemtypes_test
 *   node scripts/migrateItemTypes.js --uri <uri> --sample 20 --out report.json
 *   node scripts/migrateItemTypes.js --uri <uri> --execute --i-have-a-backup      (needs approval)
 *
 * Safety rules built into the script:
 *  - It does NOT read .env. The database must be named with --uri, so a stray .env can never
 *    point it at the live database by accident.
 *  - A database that is not on this machine is refused unless --allow-remote is also given.
 *  - --execute is refused without --i-have-a-backup.
 *  - Old fields are never deleted or renamed. `attributes` is never touched.
 *  - Re-running is safe: it only fills documents that have no `itemType` yet.
 *
 * What --execute does:
 *   products  itemType = TILES where itemType is missing   (every old product is a tile)
 *   stock     itemType = TILES, trackingMode = BATCH_QUANTITY where itemType is missing,
 *             and `unit` copied from the product's unit where `unit` is missing
 *   indexes   creates the two partial unique indexes (identityNo, serialNo). They are empty on
 *             old data. The existing stock unique index is not touched.
 */
import fs from 'node:fs';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import Stock from '../models/Stock.js';
import { ITEM_TYPES, DEFAULT_ITEM_TYPE, TRACKING_MODES, ITEM_TYPE_CONFIG } from '../config/itemTypeConfig.js';
import { resolveAllDefaultCategories } from '../services/itemTypeCategoryService.js';

// ── arguments ───────────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
};

const URI = option('--uri');
const EXECUTE = flag('--execute');
const SAMPLE = Math.max(1, Number(option('--sample', 10)) || 10);
const OUT = option('--out');
const TOLERANCE = 1e-6;
const DEFAULT_TRACKING = ITEM_TYPE_CONFIG[DEFAULT_ITEM_TYPE].trackingMode;

const isLoopback = (uri) => /(^|\/\/)(?:[^@/]*@)?(127\.0\.0\.1|localhost|\[::1\]|::1)(:|\/|$)/i.test(uri);
const describeTarget = (uri) => {
  const host = uri.replace(/^mongodb(\+srv)?:\/\//i, '').replace(/^[^@/]*@/, '').split(/[/?]/)[0];
  const db = (uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/i) || [])[1] || '(none)';
  return { host, db };
};
const fail = (message) => { console.error(`\nSTOP: ${message}\n`); process.exit(2); };

if (!URI) fail('--uri is required. This script never reads .env. Example: --uri mongodb://localhost:27017/bdmtiles_itemtypes_test');
if (!isLoopback(URI) && !flag('--allow-remote')) {
  fail(`${describeTarget(URI).host} is not on this machine. Pass --allow-remote only after you have approved running against it.`);
}
if (EXECUTE && !flag('--i-have-a-backup')) {
  fail('--execute needs --i-have-a-backup. Take a fresh backup of the database first.');
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────
const n = (value) => Number(value || 0).toLocaleString('en-IN');
const heading = (title) => console.log(`\n=== ${title} ${'='.repeat(Math.max(3, 66 - title.length))}`);
const num = (field) => ({ $ifNull: [`$${field}`, 0] });

// available = total - reserved - quoted - blocked - damaged - sample   (the formula from the brief)
const BRIEF_EXPECTED = {
  $subtract: [num('totalQty'), { $add: [num('reservedQty'), num('quotedQty'), num('blockedQty'), num('damagedQty'), num('sampleQty')] }],
};
const FORMULAS = [
  { key: 'brief', label: 'total - reserved - quoted - blocked - damaged - sample', expected: BRIEF_EXPECTED },
  { key: 'minusTransit', label: '... - transit', expected: { $subtract: [BRIEF_EXPECTED, num('transitQty')] } },
  { key: 'minusTransitShort', label: '... - transit - short', expected: { $subtract: [{ $subtract: [BRIEF_EXPECTED, num('transitQty')] }, num('shortQty')] } },
];

// ── read-only checks ────────────────────────────────────────────────────────────────────
async function productReport() {
  const [total, withType, missingType, withItemAttributes, invalidType, byCategoryType, nonTileSamples] = await Promise.all([
    Product.collection.countDocuments({}),
    Product.collection.countDocuments({ itemType: { $exists: true } }),
    Product.collection.countDocuments({ itemType: { $exists: false } }),
    Product.collection.countDocuments({ itemAttributes: { $exists: true } }),
    Product.collection.countDocuments({ itemType: { $exists: true, $nin: ITEM_TYPES } }),
    Product.collection.aggregate([
      { $match: { itemType: { $exists: false } } },
      { $group: { _id: { $ifNull: ['$categoryType', ''] }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]).toArray(),
    Product.collection.find(
      { itemType: { $exists: false }, categoryType: { $nin: ['', null, 'tiles'] } },
      { projection: { productCode: 1, itemName: 1, categoryType: 1 }, limit: SAMPLE },
    ).toArray(),
  ]);
  return {
    total, withType, missingType, withItemAttributes, invalidType,
    byCategoryType: byCategoryType.map((row) => ({ categoryType: row._id || '(blank)', count: row.count })),
    nonTileSamples: nonTileSamples.map((row) => ({ code: row.productCode || '', name: row.itemName, categoryType: row.categoryType })),
  };
}

async function stockReport() {
  const [total, withType, missingType, withIdentity, withSerial, orphans, withoutUnit] = await Promise.all([
    Stock.collection.countDocuments({}),
    Stock.collection.countDocuments({ itemType: { $exists: true } }),
    Stock.collection.countDocuments({ itemType: { $exists: false } }),
    Stock.collection.countDocuments({ identityNo: { $type: 'string' } }),
    Stock.collection.countDocuments({ serialNo: { $type: 'string' } }),
    Stock.collection.aggregate([
      { $lookup: { from: Product.collection.name, localField: 'product', foreignField: '_id', as: 'p', pipeline: [{ $project: { _id: 1 } }] } },
      { $match: { p: { $size: 0 } } },
      { $count: 'count' },
    ]).toArray().then((rows) => rows[0]?.count || 0),
    Stock.collection.countDocuments({ unit: { $exists: false } }),
  ]);
  return { total, withType, missingType, withIdentity, withSerial, orphans, withoutUnit };
}

async function indexReport() {
  let indexes = [];
  try { indexes = await Stock.collection.indexes(); } catch (error) { if (error.codeName !== 'NamespaceNotFound') throw error; }
  const names = indexes.map((index) => index.name);
  return {
    existing: indexes.map((index) => ({ name: index.name, unique: Boolean(index.unique), partial: Boolean(index.partialFilterExpression) })),
    identityIndexPresent: names.includes('uniq_branch_identityNo'),
    serialIndexPresent: names.includes('uniq_branch_serialNo'),
  };
}

async function formulaReport() {
  const project = {
    totalQty: num('totalQty'), availableQty: num('availableQty'), reservedQty: num('reservedQty'), quotedQty: num('quotedQty'),
    blockedQty: num('blockedQty'), damagedQty: num('damagedQty'), sampleQty: num('sampleQty'), transitQty: num('transitQty'),
    shortQty: num('shortQty'), product: 1, warehouse: 1, shade: 1, batch: 1,
  };
  for (const formula of FORMULAS) project[`diff_${formula.key}`] = { $subtract: ['$availableQty', formula.expected] };
  const isOff = (key) => ({ $gt: [{ $abs: `$diff_${key}` }, TOLERANCE] });

  const facets = {
    totalRows: [{ $count: 'count' }],
    negativeBuckets: [
      { $match: { $expr: { $or: ['totalQty', 'availableQty', 'reservedQty', 'quotedQty', 'blockedQty', 'damagedQty', 'sampleQty'].map((field) => ({ $lt: [`$${field}`, 0] })) } } },
      { $count: 'count' },
    ],
    briefMismatchSamples: [
      { $match: { $expr: isOff('brief') } },
      { $sort: { diff_brief: 1 } },
      { $limit: SAMPLE },
      { $lookup: { from: Product.collection.name, localField: 'product', foreignField: '_id', as: 'p', pipeline: [{ $project: { itemName: 1, productCode: 1 } }] } },
      { $lookup: { from: 'warehouses', localField: 'warehouse', foreignField: '_id', as: 'w', pipeline: [{ $project: { name: 1 } }] } },
    ],
    briefMismatchByBucket: [
      { $match: { $expr: isOff('brief') } },
      {
        $group: {
          _id: null,
          rows: { $sum: 1 },
          withReserved: { $sum: { $cond: [{ $ne: ['$reservedQty', 0] }, 1, 0] } },
          withQuoted: { $sum: { $cond: [{ $ne: ['$quotedQty', 0] }, 1, 0] } },
          withBlocked: { $sum: { $cond: [{ $ne: ['$blockedQty', 0] }, 1, 0] } },
          withDamaged: { $sum: { $cond: [{ $ne: ['$damagedQty', 0] }, 1, 0] } },
          withSample: { $sum: { $cond: [{ $ne: ['$sampleQty', 0] }, 1, 0] } },
          withTransit: { $sum: { $cond: [{ $ne: ['$transitQty', 0] }, 1, 0] } },
          withShort: { $sum: { $cond: [{ $ne: ['$shortQty', 0] }, 1, 0] } },
          availableAboveExpected: { $sum: { $cond: [{ $gt: ['$diff_brief', 0] }, 1, 0] } },
          availableBelowExpected: { $sum: { $cond: [{ $lt: ['$diff_brief', 0] }, 1, 0] } },
        },
      },
    ],
  };
  for (const formula of FORMULAS) facets[`mismatch_${formula.key}`] = [{ $match: { $expr: isOff(formula.key) } }, { $count: 'count' }];

  const [result] = await Stock.collection.aggregate([{ $project: project }, { $facet: facets }], { allowDiskUse: true }).toArray();
  const total = result.totalRows[0]?.count || 0;
  const formulas = FORMULAS.map((formula) => {
    const mismatch = result[`mismatch_${formula.key}`][0]?.count || 0;
    return { key: formula.key, label: formula.label, match: total - mismatch, mismatch };
  });
  return {
    total,
    negativeBucketRows: result.negativeBuckets[0]?.count || 0,
    formulas,
    bestFit: [...formulas].sort((a, b) => a.mismatch - b.mismatch)[0]?.key || null,
    mismatchByBucket: result.briefMismatchByBucket[0] || null,
    samples: result.briefMismatchSamples.map((row) => ({
      stockId: String(row._id),
      product: row.p?.[0]?.itemName || '(product missing)',
      code: row.p?.[0]?.productCode || '',
      warehouse: row.w?.[0]?.name || String(row.warehouse || ''),
      shade: row.shade || '', batch: row.batch || '',
      total: row.totalQty, available: row.availableQty, reserved: row.reservedQty, quoted: row.quotedQty,
      blocked: row.blockedQty, damaged: row.damagedQty, sample: row.sampleQty, transit: row.transitQty, short: row.shortQty,
      expectedAvailable: +(row.totalQty - row.reservedQty - row.quotedQty - row.blockedQty - row.damagedQty - row.sampleQty).toFixed(6),
      difference: +row.diff_brief.toFixed(6),
    })),
  };
}

// ── report ──────────────────────────────────────────────────────────────────────────────
function printReport(report) {
  const { target, products, stock, indexes, formula, categories } = report;
  console.log(`\nMODE: ${EXECUTE ? 'EXECUTE' : 'DRY-RUN (read-only, nothing is written)'}`);
  console.log(`Database: ${target.db} on ${target.host}`);

  heading('Products');
  console.log(`Total products:                    ${n(products.total)}`);
  console.log(`Already have itemType:             ${n(products.withType)}`);
  console.log(`Would be set to ${DEFAULT_ITEM_TYPE}:               ${n(products.missingType)}`);
  console.log(`Have itemAttributes already:       ${n(products.withItemAttributes)}`);
  console.log(`Invalid itemType values:           ${n(products.invalidType)}`);
  console.log('Old categoryType of the products that would become TILES:');
  for (const row of products.byCategoryType) console.log(`   ${row.categoryType.padEnd(16)} ${n(row.count)}`);
  if (products.nonTileSamples.length) {
    console.log(`Review these: old categoryType is not tiles, but they will still be set to ${DEFAULT_ITEM_TYPE} (sample of ${products.nonTileSamples.length}):`);
    for (const row of products.nonTileSamples) console.log(`   ${row.code.padEnd(14)} ${String(row.categoryType).padEnd(14)} ${row.name}`);
  }

  heading('Stock rows');
  console.log(`Total stock rows:                  ${n(stock.total)}`);
  console.log(`Already have itemType:             ${n(stock.withType)}`);
  console.log(`Would be set to ${DEFAULT_ITEM_TYPE} / ${DEFAULT_TRACKING}: ${n(stock.missingType)}`);
  console.log(`Rows without unit (copied from the product where it exists): ${n(stock.withoutUnit)}`);
  console.log(`Rows whose product no longer exists: ${n(stock.orphans)}`);
  console.log(`Rows already holding identityNo / serialNo: ${n(stock.withIdentity)} / ${n(stock.withSerial)}  (must be 0 on old data)`);

  heading('Indexes on stocks');
  for (const index of indexes.existing) console.log(`   ${index.name}${index.unique ? '  [unique]' : ''}${index.partial ? '  [partial]' : ''}`);
  console.log(`uniq_branch_identityNo present: ${indexes.identityIndexPresent ? 'yes' : 'no (--execute creates it, empty)'}`);
  console.log(`uniq_branch_serialNo present:   ${indexes.serialIndexPresent ? 'yes' : 'no (--execute creates it, empty)'}`);
  console.log('The existing compound unique index (branch+product+warehouse+shade+batch) is not changed.');

  heading('Available quantity formula check (read-only)');
  console.log(`Stock rows checked: ${n(formula.total)}   rows with a negative bucket: ${n(formula.negativeBucketRows)}`);
  for (const entry of formula.formulas) {
    const marker = entry.key === 'brief' ? ' <- the formula from the brief' : (entry.key === formula.bestFit && formula.bestFit !== 'brief' ? ' <- best fit' : '');
    console.log(`   available = ${entry.label}`);
    console.log(`      match ${n(entry.match)}   mismatch ${n(entry.mismatch)}${marker}`);
  }
  if (formula.mismatchByBucket) {
    const m = formula.mismatchByBucket;
    console.log(`Among the ${n(m.rows)} rows that break the brief formula:`);
    console.log(`   availableQty higher than expected: ${n(m.availableAboveExpected)}   lower: ${n(m.availableBelowExpected)}`);
    console.log(`   rows with non-zero  reserved ${n(m.withReserved)} | quoted ${n(m.withQuoted)} | blocked ${n(m.withBlocked)} | damaged ${n(m.withDamaged)}`);
    console.log(`                       sample ${n(m.withSample)} | transit ${n(m.withTransit)} | short ${n(m.withShort)}`);
  }
  if (formula.samples.length) {
    console.log(`Sample mismatches (brief formula), up to ${SAMPLE}:`);
    for (const row of formula.samples) {
      console.log(`   ${row.code || row.product} | ${row.warehouse} | shade ${row.shade || '-'} | batch ${row.batch || '-'}`);
      console.log(`      total ${row.total}  reserved ${row.reserved}  quoted ${row.quoted}  blocked ${row.blocked}  damaged ${row.damaged}  sample ${row.sample}  transit ${row.transit}  short ${row.short}`);
      console.log(`      available stored ${row.available}  expected ${row.expectedAvailable}  difference ${row.difference}`);
    }
  } else {
    console.log('No mismatches.');
  }

  heading('Default categories for item types (read-only lookup)');
  for (const type of ITEM_TYPES) {
    const entry = categories.byType[type];
    console.log(`   ${type.padEnd(10)} ${entry.status === 'found' ? `OK  -> ${entry.category.name} (level ${entry.category.level})` : `MISSING  ${entry.reason}`}`);
  }
  if (categories.missing.length) console.log(`Missing for: ${categories.missing.join(', ')}. Nothing is created automatically.`);

  heading(EXECUTE ? 'Executed' : 'What --execute would do');
}

async function execute(report) {
  const done = {};
  const productResult = await Product.collection.updateMany({ itemType: { $exists: false } }, { $set: { itemType: DEFAULT_ITEM_TYPE } });
  done.productsUpdated = productResult.modifiedCount;

  const stockResult = await Stock.collection.updateMany(
    { itemType: { $exists: false } },
    { $set: { itemType: DEFAULT_ITEM_TYPE, trackingMode: DEFAULT_TRACKING } },
  );
  done.stockUpdated = stockResult.modifiedCount;

  // Copy each product's unit onto its stock rows, one product at a time (updateMany cannot join).
  const units = await Stock.collection.aggregate([
    { $match: { unit: { $exists: false } } },
    { $group: { _id: '$product' } },
    { $lookup: { from: Product.collection.name, localField: '_id', foreignField: '_id', as: 'p', pipeline: [{ $project: { unit: 1 } }] } },
    { $project: { unit: { $arrayElemAt: ['$p.unit', 0] } } },
  ]).toArray();
  const operations = units
    .filter((row) => row.unit)
    .map((row) => ({ updateMany: { filter: { product: row._id, unit: { $exists: false } }, update: { $set: { unit: row.unit } } } }));
  for (let i = 0; i < operations.length; i += 500) await Stock.collection.bulkWrite(operations.slice(i, i + 500), { ordered: false });
  done.stockUnitsCopied = operations.length;

  await Stock.collection.createIndex({ branch: 1, identityNo: 1 }, { unique: true, name: 'uniq_branch_identityNo', partialFilterExpression: { identityNo: { $type: 'string' } } });
  await Stock.collection.createIndex({ branch: 1, serialNo: 1 }, { unique: true, name: 'uniq_branch_serialNo', partialFilterExpression: { serialNo: { $type: 'string' } } });
  done.indexesEnsured = 2;

  // Verify what we just did with the same read-only counts.
  done.productsStillMissingItemType = await Product.collection.countDocuments({ itemType: { $exists: false } });
  done.stockStillMissingItemType = await Stock.collection.countDocuments({ itemType: { $exists: false } });
  return done;
}

// ── main ────────────────────────────────────────────────────────────────────────────────
const target = describeTarget(URI);
try {
  // autoIndex / autoCreate off: connecting with the models loaded must not build indexes or
  // collections, otherwise even a dry-run would write to the database.
  await mongoose.connect(URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 8000 });

  const report = {
    target,
    products: await productReport(),
    stock: await stockReport(),
    indexes: await indexReport(),
    formula: await formulaReport(),
    categories: await resolveAllDefaultCategories(),
  };
  printReport(report);

  if (EXECUTE) {
    report.executed = await execute(report);
    console.log(JSON.stringify(report.executed, null, 2));
  } else {
    console.log(`   products   set itemType = ${DEFAULT_ITEM_TYPE} on ${n(report.products.missingType)} documents`);
    console.log(`   stock      set itemType = ${DEFAULT_ITEM_TYPE}, trackingMode = ${DEFAULT_TRACKING} on ${n(report.stock.missingType)} rows; copy unit onto up to ${n(report.stock.withoutUnit - report.stock.orphans)} rows`);
    console.log('   indexes    create uniq_branch_identityNo and uniq_branch_serialNo (partial, empty)');
    console.log('   nothing is deleted or renamed; Product.attributes is not touched');
    console.log('\nDry-run finished. Nothing was written.');
  }

  if (OUT) {
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
    console.log(`Report saved to ${OUT}`);
  }
} catch (error) {
  console.error(`\nFAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect().catch(() => {});
}
