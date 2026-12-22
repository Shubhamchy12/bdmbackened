// TEMPORARY stage D verification: order requests from the field app, ownership rules.
import 'dotenv/config';
import fs from 'fs';
import { spawn } from 'child_process';
import mongoose from 'mongoose';
import User from './models/User.js';
import Employee from './models/Employee.js';
import Branch from './models/Branch.js';
import Dealer from './models/Dealer.js';
import Product from './models/Product.js';
import Category from './models/Category.js';
import DealerOrderRequest from './models/DealerOrderRequest.js';

const OUT = 'D:/btm tiles/_stageD_result.txt';
const lines = [];
const log = (s) => { lines.push(s); fs.writeFileSync(OUT, lines.join('\n')); };
let pass = 0; let fail = 0;
const expect = (label, ok, detail = '') => { ok ? pass++ : fail++; log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  -> ${detail}` : ''}`); };

const PORT = 5057;
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const TAG = `zzd${Date.now().toString(36)}`;
const PASSWORD = 'TestPass#2026x';
const made = { users: [], employees: [], dealers: [], products: [], categories: [], branch: null };
let server;
const phoneN = (n) => `9${String(Date.now()).slice(-7)}${n}${n}`.slice(0, 10);
const api = async (method, path, token, body, headers = {}) => {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(made.branch ? { 'X-Branch-Id': String(made.branch._id) } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = {}; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, json };
};

try {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  made.branch = await Branch.create({ branchCode: TAG.toUpperCase().slice(0, 12), name: `ZZ Test ${TAG}`, status: 'active' });
  const mkUser = async (key) => {
    const u = await User.create({
      name: `ZZ ${key}`, username: `${TAG}_${key}`, email: `${TAG}_${key}@example.com`, password: PASSWORD,
      phone: phoneN(made.users.length + 1), role: 'sales_executive', status: 'Active', permissionMode: 'role_default', permissions: [],
      assignedBranches: [made.branch._id], defaultBranch: made.branch._id, mustChangePassword: false,
    });
    made.users.push(u._id); return u;
  };
  const seA = await mkUser('sea');
  const seB = await mkUser('seb');
  for (const u of [seA, seB]) {
    const e = await Employee.create({ empId: await Employee.generateEmpId(), userId: u._id, name: u.name, mobile: '9000000000', designation: 'Sales Executive', department: 'Sales', dateOfJoining: new Date(), branchId: made.branch._id, status: 'Active' });
    made.employees.push(e._id);
  }
  const dA = await Dealer.create({ dealerCode: `${TAG}-DA`, businessName: `ZZ DA ${TAG}`, ownerName: 'Owner A', mobile: phoneN(5), city: 'Bengaluru', assignedSalesExecutive: seA._id, status: 'active' });
  const dB = await Dealer.create({ dealerCode: `${TAG}-DB`, businessName: `ZZ DB ${TAG}`, ownerName: 'Owner B', mobile: phoneN(6), city: 'Bengaluru', assignedSalesExecutive: seB._id, status: 'active' });
  made.dealers.push(dA._id, dB._id);
  let category;
  try {
    category = await Category.create({ name: `ZZ Cat ${TAG}`, categoryName: `ZZ Cat ${TAG}`, code: `${TAG}C`, status: 'active', isActive: true, createdBy: seA._id });
    made.categories.push(category._id);
  } catch (e) { log(`category create failed: ${e.message}`); }
  const product = await Product.create({ productCode: `${TAG}-P1`, itemName: `ZZ Tile ${TAG}`, category: category?._id, unit: 'Box', piecesPerBox: 4, sqftPerBox: 15.5, gst: 18, status: 'active', tileSize: '600x600' });
  made.products.push(product._id);
  log('== created branch, 2 SEs with employees, dealer for each, 1 tile product');

  server = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(PORT), RESERVATION_EXPIRY_RUN_ON_START: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let boot = '';
  server.stdout.on('data', (d) => { boot += d; }); server.stderr.on('data', (d) => { boot += d; });
  for (let i = 0; i < 60 && !/Backend \|/.test(boot); i++) await new Promise((r) => setTimeout(r, 1000));
  await new Promise((r) => setTimeout(r, 1500));
  const tA = (await api('POST', '/auth/login', null, { email: seA.email, password: PASSWORD })).json.token;
  const tB = (await api('POST', '/auth/login', null, { email: seB.email, password: PASSWORD })).json.token;
  expect('logins', Boolean(tA && tB));

  // ── Request form pickers ──
  let r = await api('GET', `/dealer-order-requests/options/dealers?search=${TAG}`, tA);
  const dIds = (r.json.data || []).map((d) => String(d._id));
  expect('Request form lists only the SE\'s own dealers', dIds.includes(String(dA._id)) && !dIds.includes(String(dB._id)), `${dIds.length} rows`);
  r = await api('GET', `/dealer-order-requests/options/products?dealer=${dA._id}&search=${TAG}`, tA);
  expect('Product search for own dealer works and shows stock', r.status === 200 && (r.json.data || []).some((p) => String(p._id) === String(product._id) && p.stockAvailable !== undefined), `${r.status}`);
  r = await api('GET', `/dealer-order-requests/options/products?dealer=${dB._id}`, tA);
  expect('Product search for another SE\'s dealer is refused', r.status === 404, `${r.status}`);

  // ── Create ──
  const key = `${TAG}-key-1`;
  const body = { dealer: String(dA._id), items: [{ product: String(product._id), quantity: 10 }], remarks: 'from field test', deliveryAddress: 'Site A', expectedDeliveryDate: '2030-01-20' };
  r = await api('POST', '/dealer-order-requests', tA, body, { 'Idempotency-Key': key });
  const reqA = r.json.data;
  expect('SE creates a dealer order request from the field app', r.status === 201 && reqA?.status === 'submitted', `${r.status} ${r.json.message || ''}`);
  expect('Request stores items with box / piece / sq ft quantities', reqA?.items?.[0]?.quantity === 10 && reqA.items[0].pieces === 40 && reqA.items[0].sqft === 155, JSON.stringify(reqA?.items?.[0] && { q: reqA.items[0].quantity, p: reqA.items[0].pieces, s: reqA.items[0].sqft }));
  expect('Delivery address and date are saved', reqA?.deliveryAddress === 'Site A' && String(reqA?.expectedDeliveryDate || '').startsWith('2030-01-20'));
  r = await api('POST', '/dealer-order-requests', tA, body, { 'Idempotency-Key': key });
  expect('Retried submit (same key) does not create a duplicate', r.status === 200 && r.json.idempotent === true && String(r.json.data?._id) === String(reqA?._id), `${r.status}`);
  r = await api('POST', '/dealer-order-requests', tA, { ...body, dealer: String(dB._id) }, { 'Idempotency-Key': `${TAG}-key-2` });
  expect('Cannot raise a request for another SE\'s dealer', r.status === 404, `${r.status}`);

  // ── Read ──
  r = await api('GET', '/dealer-order-requests/mine', tA);
  expect('Request appears in the SE\'s own list', (r.json.data || []).some((x) => String(x._id) === String(reqA?._id)));
  r = await api('GET', `/dealer-order-requests/mine/${reqA?._id}`, tA);
  expect('Request detail opens for its owner', r.status === 200 && r.json.data?.requestNumber === reqA?.requestNumber, `${r.status}`);
  r = await api('GET', `/dealer-order-requests/mine/${reqA?._id}`, tB);
  expect('Another SE cannot open it', r.status === 404, `${r.status}`);

  // ── Processing guard (the fix) ──
  await DealerOrderRequest.updateOne({ _id: reqA._id }, { $set: { status: 'approved' } });
  r = await api('POST', `/sales-executive/me/order-requests/${reqA._id}/process`, tB, { planHash: 'anything', shortfall: [] });
  expect('FIX: another SE cannot process this request (404 "not yours")', r.status === 404 && /not yours/i.test(r.json.message || ''), `${r.status} ${r.json.message}`);
  r = await api('POST', `/sales-executive/me/order-requests/${reqA._id}/stock-plan`, tB);
  expect('Another SE cannot read its stock plan either', r.status === 404, `${r.status}`);
  r = await api('POST', `/sales-executive/me/order-requests/${reqA._id}/process`, tA, { shortfall: [] });
  expect('Owner without a plan is told to fetch the stock plan first', r.status === 422 && /planHash/i.test(r.json.message || ''), `${r.status} ${r.json.message}`);
  r = await api('POST', `/sales-executive/me/order-requests/${reqA._id}/stock-plan`, tA);
  expect('Owner reaches the stock plan step (no ownership error)', r.status !== 404 && r.status !== 403, `${r.status} ${r.json.message || ''}`);
  log(`   (stock plan answer for a product with no price list / stock: ${r.status} ${r.json.message || ''})`);
} catch (error) {
  fail++;
  log(`ERROR ${error.stack || error.message}`);
} finally {
  if (server) server.kill();
  try {
    const db = mongoose.connection.db;
    let removed = 0;
    const ids = made.users;
    for (const { name } of await db.listCollections().toArray()) {
      const or = [];
      if (ids.length) or.push({ _id: { $in: ids } }, { user: { $in: ids } }, { userId: { $in: ids } }, { salesExecutive: { $in: ids } }, { createdBy: { $in: ids } }, { performedBy: { $in: ids } }, { executive: { $in: ids } });
      if (made.employees.length) or.push({ _id: { $in: made.employees } }, { employee: { $in: made.employees } });
      if (made.dealers.length) or.push({ _id: { $in: made.dealers } }, { dealer: { $in: made.dealers } });
      if (made.products.length) or.push({ _id: { $in: made.products } }, { product: { $in: made.products } });
      if (made.categories.length) or.push({ _id: { $in: made.categories } });
      if (made.branch) or.push({ _id: made.branch._id }, { branch: made.branch._id }, { branchId: made.branch._id });
      if (or.length) removed += (await db.collection(name).deleteMany({ $or: or })).deletedCount;
    }
    log(`\ncleanup: removed ${removed} test documents`);
    const left = await User.countDocuments({ username: new RegExp(`^${TAG}_`) }) + await Dealer.countDocuments({ dealerCode: new RegExp(`^${TAG}`) }) + await Product.countDocuments({ productCode: new RegExp(`^${TAG}`) }) + await DealerOrderRequest.countDocuments({ 'dealerSnapshot.businessName': new RegExp(TAG) });
    log(`leftover test records: ${left}`);
  } catch (e) { log(`cleanup ERROR ${e.message}`); }
  log(`\nRESULT: ${pass} passed, ${fail} failed`);
  await mongoose.disconnect().catch(() => {});
  process.exit(0);
}
