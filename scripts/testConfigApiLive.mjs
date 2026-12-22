/**
 * Calls the item type config API on a running LOCAL server, through a real login.
 *
 *   node scripts/testConfigApiLive.mjs http://127.0.0.1:5055 itemtest@example.test "ItemTest#2026" <branchId>
 *
 * Refuses any server that is not on this machine. Prints the responses it gets.
 */
import assert from 'node:assert/strict';

const [base = 'http://127.0.0.1:5055', email, password, branchId] = process.argv.slice(2);
if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(base)) {
  console.error(`STOP: ${base} is not a local server.`);
  process.exit(2);
}
if (!email || !password) { console.error('usage: <base> <email> <password> [branchId]'); process.exit(2); }

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`  ok   ${name}`); }
  catch (error) { failed += 1; console.error(`  FAIL ${name}\n       ${error.message}`); }
};
const call = async (path, { token, headers = {}, method = 'GET', body } = {}) => {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: response.status, headers: response.headers, json, text };
};

console.log('Login');
let token = null;
let user = null;
await check('wrong password is refused', async () => {
  const result = await call('/auth/login', { method: 'POST', body: { email, password: 'wrong-password' } });
  assert.equal(result.status, 401);
});
await check('real login returns a token', async () => {
  const result = await call('/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(result.status, 200, result.text.slice(0, 200));
  assert.equal(result.json.success, true);
  token = result.json.token;
  user = result.json.user;
  assert.ok(token && token.split('.').length === 3, 'expected a JWT');
  console.log(`       signed in as ${user.email} (${user.role}); token ${token.slice(0, 12)}...`);
});

const auth = { token, headers: branchId ? { 'X-Branch-Id': branchId } : {} };

console.log('GET /api/v1/item-type-config');
await check('no token is refused', async () => {
  const result = await call('/item-type-config');
  assert.equal(result.status, 401);
});
let full = null;
await check('full config comes back after login', async () => {
  const result = await call('/item-type-config', auth);
  assert.equal(result.status, 200, result.text.slice(0, 300));
  assert.equal(result.json.success, true);
  full = result.json.data;
  assert.deepEqual(full.itemTypes, ['TILES', 'SLAB', 'RAW_BLOCK', 'AAC_BLOCK', 'SANITARY', 'FITTINGS']);
  assert.equal(full.productAttributesField, 'itemAttributes');
  assert.deepEqual(Object.keys(full.dimensionUnits), ['mm', 'cm', 'inch', 'ft']);
  assert.match(result.headers.get('cache-control') || '', /max-age/);
  console.log(`       ${result.text.length} bytes, version ${full.version}, types ${full.itemTypes.join(', ')}`);
});
await check('Slab entry has fields, units, rules and conversions', async () => {
  const slab = full.types.SLAB;
  assert.equal(slab.trackingMode, 'INDIVIDUAL_PIECE');
  assert.deepEqual(slab.dimensionUnits.allowed, ['mm', 'cm', 'inch', 'ft']);
  assert.ok(slab.productFields.every((f) => f.storeIn === 'itemAttributes'));
  assert.ok(slab.validation.some((r) => r.code === 'SELLABLE_STATUS_ONLY'));
  assert.ok(slab.conversions.some((c) => c.output === 'grossSqft'));
});
await check('Tiles and AAC are unchanged: no dimension units', async () => {
  assert.equal(full.types.TILES.dimensionUnits, undefined);
  assert.equal(full.types.AAC_BLOCK.dimensionUnits, undefined);
});
await check('?itemType=slab returns only that type', async () => {
  const result = await call('/item-type-config?itemType=slab', auth);
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.json.data.types), ['SLAB']);
});
await check('?itemType=GLASS is rejected with a clear message', async () => {
  const result = await call('/item-type-config?itemType=GLASS', auth);
  assert.equal(result.status, 422);
  assert.match(result.json.message, /Unknown item type "GLASS"/);
});

console.log('GET /api/v1/item-type-config/default-categories');
await check('no token is refused', async () => {
  assert.equal((await call('/item-type-config/default-categories')).status, 401);
});
await check('reports found and missing categories without creating any', async () => {
  const result = await call('/item-type-config/default-categories', auth);
  assert.equal(result.status, 200, result.text.slice(0, 300));
  const { categories, missing } = result.json.data;
  assert.equal(categories.TILES.status, 'found');
  assert.equal(categories.SLAB.category.name, 'Stone & Slabs');
  console.log(`       missing: ${JSON.stringify(missing)}`);
  for (const type of missing) console.log(`       ${type}: ${categories[type].reason}`);
});

console.log('Existing routes still answer');
await check('GET /stock still works for the same login', async () => {
  const result = await call('/stock', auth);
  assert.equal(result.status, 200, result.text.slice(0, 300));
  assert.equal(result.json.success, true);
});
await check('GET /products still works for the same login', async () => {
  const result = await call('/products?limit=3', auth);
  assert.equal(result.status, 200, result.text.slice(0, 300));
  assert.equal(result.json.success, true);
});

console.log(`\n${passed} checks passed${failed ? `, ${failed} FAILED` : ''}.`);
process.exit(failed ? 1 : 0);
