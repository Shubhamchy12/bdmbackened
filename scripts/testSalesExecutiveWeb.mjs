/**
 * End-to-end test of the Sales Executive web field module against a LOCAL database.
 *
 *   1. Start a local replica-set mongod (transactions are used by quotations/orders).
 *   2. Start the backend against it:
 *        MONGODB_URI=mongodb://127.0.0.1:27099/bdm_se_test?replicaSet=rs0 PORT=5099 node server.js
 *   3. node scripts/testSalesExecutiveWeb.mjs
 *
 * Refuses to run unless MONGODB_URI (or TEST_MONGODB_URI) points at localhost, because it
 * wipes and seeds the database it is given.
 */
import mongoose from 'mongoose';
import { ROLE_DEFAULT_PERMISSIONS } from '../config/permissions.js';
import User from '../models/User.js';
import Branch from '../models/Branch.js';
import Employee from '../models/Employee.js';
import Dealer from '../models/Dealer.js';
import Route from '../models/Route.js';
import Lead from '../models/Lead.js';
import HrmsSettings from '../models/HrmsSettings.js';
import SalesOrder from '../models/SalesOrder.js';
import DealerVisit from '../models/DealerVisit.js';
import Expense from '../models/Expense.js';
import Payment from '../models/Payment.js';
import { haversineKm, trailDistanceKm, workStatus } from '../services/fieldDayService.js';

const URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27099/bdm_se_test?replicaSet=rs0';
const BASE = process.env.TEST_API_BASE || 'http://127.0.0.1:5099/api/v1';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(URI)) {
  console.error(`Refusing to seed a non-local database: ${URI}`);
  process.exit(2);
}

let passed = 0;
let failed = 0;
const fails = [];
const check = (name, condition, detail = '') => {
  if (condition) { passed += 1; console.log(`  PASS  ${name}`); }
  else { failed += 1; fails.push(name); console.log(`  FAIL  ${name}${detail ? `  -> ${detail}` : ''}`); }
};
const section = (title) => console.log(`\n== ${title}`);

async function api(token, method, path, body, headers = {}) {
  const opts = { method, headers: { Authorization: `Bearer ${token}`, ...headers } };
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(`${BASE}${path}`, opts);
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, ...data };
}

async function login(email) {
  const res = await fetch(`${BASE}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'Test@12345' }),
  });
  const data = await res.json();
  if (!data.token) throw new Error(`login failed for ${email}: ${data.message}`);
  return data.token;
}

// A few real places around Bangalore (lat, lng).
const PLACES = {
  home: { lat: 12.9698, lng: 77.7500, accuracy: 12 },        // Whitefield
  dealer1: { lat: 12.9592, lng: 77.6974, accuracy: 15 },     // Marathahalli
  prospect: { lat: 12.9352, lng: 77.6245, accuracy: 20 },    // Koramangala
  lead: { lat: 12.9784, lng: 77.6408, accuracy: 18 },        // Indiranagar
  end: { lat: 12.9716, lng: 77.5946, accuracy: 10 },         // MG Road
};

async function seed() {
  await mongoose.connect(URI);
  await mongoose.connection.db.dropDatabase();
  const branch = await Branch.create({ branchCode: 'TST', name: 'Test Branch', city: 'Bengaluru' });
  await HrmsSettings.create({ branch: branch._id, defaultShiftStart: '00:00', graceMinutes: 1439 }).catch(() => {});
  const mkUser = (name, email, role, extra = {}) => User.create({
    name, email, username: email.split('@')[0], password: 'Test@12345', phone: `9${Math.floor(100000000 + Math.random() * 899999999)}`,
    role, status: 'Active', permissionMode: 'custom', permissions: ROLE_DEFAULT_PERMISSIONS[role],
    defaultBranch: branch._id, assignedBranches: [branch._id], mustChangePassword: false, ...extra,
  });
  const admin = await mkUser('Test Admin', 'admin@test.local', 'admin', {
    permissions: [...ROLE_DEFAULT_PERMISSIONS.admin, 'se.attendance.view'],
  });
  const manager = await mkUser('Test Sales Manager', 'manager@test.local', 'sales_manager');
  const se1 = await mkUser('Ravi Field', 'se1@test.local', 'sales_executive');
  const se2 = await mkUser('Sita Field', 'se2@test.local', 'sales_executive');
  const mkEmp = (user, empId) => Employee.create({
    name: user.name, designation: 'Sales Executive', department: 'Sales', dateOfJoining: new Date('2026-01-01'),
    mobile: user.phone, userId: user._id, branchId: branch._id, empId,
  });
  await mkEmp(se1, 'TST-SE-1');
  await mkEmp(se2, 'TST-SE-2');
  const route = await Route.create({ name: 'Whitefield Beat', assignedSE: se1._id, visitFrequency: 'daily', status: 'active', citiesCovered: ['Bengaluru'] });
  const dealer1 = await Dealer.create({
    businessName: 'Marathahalli Tiles House', ownerName: 'Kumar', mobile: '9811111111', deviceId: 'dev-1', dealerCode: 'D-T-1',
    address: '12 Outer Ring Road, Marathahalli', city: 'Bengaluru', pinCode: '560037',
    assignedSalesExecutive: se1._id, assignedRoute: route._id, status: 'active',
  });
  const dealer2 = await Dealer.create({
    businessName: 'Indiranagar Ceramics', ownerName: 'Anil', mobile: '9822222222', deviceId: 'dev-2', dealerCode: 'D-T-2',
    address: '100 Feet Road, Indiranagar', city: 'Bengaluru', pinCode: '560038',
    assignedSalesExecutive: se1._id, assignedRoute: route._id, status: 'active',
  });
  const otherDealer = await Dealer.create({
    businessName: 'Someone Else Dealer', ownerName: 'X', mobile: '9833333333', deviceId: 'dev-3', dealerCode: 'D-T-3',
    assignedSalesExecutive: se2._id, status: 'active',
  });
  const lead = await Lead.create({
    leadNumber: 'LD-T-0001', branch: branch._id, name: 'Priya Sharma', phone: '9844444444', businessName: 'Sharma Villa',
    address: '5th Cross, HAL 2nd Stage, Indiranagar', city: 'Bengaluru', pinCode: '560008',
    status: 'accepted', assignedTo: se1._id, assignedToName: se1.name, assignmentStatus: 'accepted', acceptedAt: new Date(),
    nextFollowupDate: new Date(), createdBy: admin._id,
  });
  return { branch, admin, manager, se1, se2, dealer1, dealer2, otherDealer, lead };
}

function unitTests() {
  section('Distance and status rules (no database)');
  const t0 = Date.parse('2026-12-20T04:00:00Z');
  const at = (min) => new Date(t0 + min * 60000);
  const trail = [
    { ...PLACES.home, at: at(0) },
    { lat: PLACES.home.lat + 0.0001, lng: PLACES.home.lng, accuracy: 10, at: at(5) },   // ~11 m jitter
    { ...PLACES.dealer1, at: at(25) },                                                 // 5.8 km in 20 min
    { lat: 13.5, lng: 78.5, accuracy: 10, at: at(26) },                                // ~100 km in 1 min: bad fix
    { lat: PLACES.prospect.lat, lng: PLACES.prospect.lng, accuracy: 900, at: at(40) }, // poor accuracy
    { ...PLACES.prospect, at: at(55) },                                                // 8.3 km in 30 min
  ];
  const expect = haversineKm(PLACES.home, PLACES.dealer1) + haversineKm(PLACES.dealer1, PLACES.prospect);
  const km = trailDistanceKm(trail);
  check(`GPS trail: jitter, impossible jump and poor fix ignored (~${expect.toFixed(2)} km)`, Math.abs(km - expect) < 0.05, String(km));
  const now = new Date();
  const recent = { at: new Date(now - 2 * 60000), status: 'active' };
  check('fresh fix on duty reads live', workStatus({ attendance: { punchIn: now }, lastPing: recent }).tracking === 'live');
  check('old fix reads stale, not live', workStatus({ attendance: { punchIn: now }, lastPing: { at: new Date(now - 30 * 60000), status: 'active' } }).tracking === 'stale');
  check('gps_off is reported as such', workStatus({ attendance: { punchIn: now }, lastPing: { at: now, status: 'gps_off' } }).tracking === 'gps_off');
  check('after punch-out a recent fix reads ended, not live', workStatus({ attendance: { punchIn: now, punchOut: now }, lastPing: recent }).tracking === 'ended');
  check('no fixes reads no_data', workStatus({ attendance: { punchIn: now }, lastPing: null }).tracking === 'no_data');
}

async function run() {
  if (process.env.SEED_ONLY === '1') {
    await seed();
    console.log('Seeded. Users: admin@test.local, manager@test.local, se1@test.local, se2@test.local / Test@12345');
    await mongoose.disconnect();
    process.exit(0);
  }
  unitTests();
  const s = await seed();
  console.log('Seeded local test database.');
  const [tAdmin, tManager, tSe1, tSe2] = await Promise.all(['admin', 'manager', 'se1', 'se2'].map((u) => login(`${u}@test.local`)));
  const se = (m, p, b, h) => api(tSe1, m, p, b, h);

  section('Start of day: selfie + GPS punch-in');
  let r = await se('GET', '/sales-executive/me/attendance/today');
  check('attendance/today before punch-in is empty', r.success && r.data.attendance === null, JSON.stringify(r).slice(0, 200));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const fd = new FormData();
  fd.append('images', new Blob([png], { type: 'image/png' }), 'selfie.png');
  r = await se('POST', '/sales-executive/me/uploads', fd);
  const selfieUrl = r.data?.[0]?.url;
  check('selfie upload returns a URL', r.success && /^\/uploads\/se\//.test(selfieUrl || ''), JSON.stringify(r).slice(0, 200));
  r = await se('POST', '/sales-executive/me/attendance/punch-in', { location: PLACES.home, selfie: selfieUrl, channel: 'web' });
  check('punch-in succeeds', r.success, r.message);
  check('punch-in stores selfie, GPS and source=Web', r.data?.punchInSelfie === selfieUrl && r.data?.punchInLocation?.lat === PLACES.home.lat && r.data?.source === 'Web', JSON.stringify(r.data).slice(0, 300));
  r = await se('POST', '/sales-executive/me/attendance/punch-in', { location: PLACES.home, selfie: selfieUrl, channel: 'web' });
  check('second punch-in is refused (no duplicate attendance)', r.status === 409, `${r.status} ${r.message}`);

  section('Live location while the app is open');
  r = await se('GET', '/sales-executive/me/tracking/status');
  check('tracking is active after punch-in', r.data?.shouldTrack === true, JSON.stringify(r.data));
  const midway = { lat: (PLACES.home.lat + PLACES.dealer1.lat) / 2, lng: (PLACES.home.lng + PLACES.dealer1.lng) / 2, accuracy: 15 };
  for (const p of [PLACES.home, midway]) {
    r = await se('POST', '/sales-executive/me/tracking/ping', { location: p });
  }
  check('tracking ping stored', r.success && r.data?.stored === true, JSON.stringify(r));
  r = await se('POST', '/sales-executive/me/tracking/ping', { status: 'gps_off' });
  check('gps_off status is recorded', r.success, JSON.stringify(r));
  r = await se('POST', '/sales-executive/me/tracking/ping', { location: PLACES.dealer1 });

  section('Visit 1: registered dealer (existing app endpoint, extended)');
  const ref1 = `web-${Date.now()}-1`;
  r = await se('POST', `/sales-executive/me/dealers/${s.dealer1._id}/visits/check-in`, { purpose: 'sales', location: PLACES.dealer1, photo: selfieUrl, clientRef: ref1, channel: 'web' });
  check('dealer check-in succeeds', r.success && r.status === 201, `${r.status} ${r.message}`);
  const v1 = r.data;
  const expectLeg1 = haversineKm(PLACES.home, PLACES.dealer1);
  check('existing response fields still present (app compatibility)', v1 && 'dealer' in v1 && 'dealerName' in v1 && 'checkInLocation' in v1 && 'status' in v1 && 'purpose' in v1, Object.keys(v1 || {}).join(','));
  check('first leg is from punch-in', v1?.leg?.fromType === 'punch_in', JSON.stringify(v1?.leg));
  check(`first leg distance ~${expectLeg1.toFixed(2)} km`, Math.abs((v1?.leg?.distanceKm || 0) - expectLeg1) < 0.02, String(v1?.leg?.distanceKm));
  check('address + PIN taken from the dealer master', v1?.placePincode === '560037' && /Marathahalli/.test(v1?.placeAddress || ''), `${v1?.placeAddress} ${v1?.placePincode}`);
  check('check-in photo stored', v1?.checkInPhoto === selfieUrl);
  r = await se('POST', `/sales-executive/me/dealers/${s.dealer1._id}/visits/check-in`, { purpose: 'sales', location: PLACES.dealer1, clientRef: ref1, channel: 'web' });
  check('retried check-in with same clientRef returns the same visit (no duplicate)', r.success && r.data?._id === v1._id, `${r.status} ${r.data?._id}`);
  r = await se('POST', `/sales-executive/me/dealers/${s.dealer2._id}/visits/check-in`, { purpose: 'sales', location: PLACES.dealer1 });
  check('second open visit is refused with VISIT_IN_PROGRESS', r.status === 409 && r.code === 'VISIT_IN_PROGRESS', `${r.status} ${r.code}`);
  r = await se('POST', `/sales-executive/me/dealers/${s.otherDealer._id}/visits/check-in`, { purpose: 'sales', location: PLACES.dealer1 });
  check("cannot check in at another executive's dealer", r.status === 404, String(r.status));

  r = await se('PATCH', `/sales-executive/me/visits/${v1._id}/details`, {
    productsDiscussed: ['Statuario 1200x1800', 'Onyx Grey'], requirement: '2,000 sq ft for a showroom floor', enquiry: 'Asked for bulk rate', orderReceived: true, orderValue: 45000,
  });
  check('visit details saved while checked in', r.success && r.data?.productsDiscussed?.length === 2 && r.data?.orderReceived === true, r.message);

  section('Lead created during the visit');
  r = await se('POST', '/leads', { name: 'Mahesh Contractor', phone: '9855555555', city: 'Bengaluru', address: 'Marathahalli Bridge', pinCode: '560037', customerType: 'dealer_referral', remarks: 'Met at Marathahalli Tiles House' });
  const newLead = r.data;
  check('lead created by the executive', r.success && newLead?._id, `${r.status} ${r.message}`);
  r = await se('PATCH', `/sales-executive/me/visits/${v1._id}/details`, { generatedLead: newLead?._id });
  check('lead linked to the visit', r.success && r.data?.generatedLead?._id === newLead?._id, r.message);
  r = await se('PATCH', `/sales-executive/me/visits/${v1._id}/details`, { quotation: new mongoose.Types.ObjectId().toString() });
  check('linking a quotation that is not yours is refused', r.status === 404, String(r.status));

  const followUpDate = new Date(Date.now() + 2 * 86400000).toISOString();
  r = await se('PATCH', `/sales-executive/me/visits/${v1._id}/check-out`, { location: PLACES.dealer1, outcome: 'Order likely next week', notes: 'Owner wants samples', nextFollowUpDate: followUpDate, attachments: [selfieUrl] });
  check('dealer check-out succeeds (existing endpoint)', r.success && r.data?.status === 'completed', r.message);
  check('check-out kept the details saved earlier', r.data?.requirement === '2,000 sq ft for a showroom floor' && r.data?.productsDiscussed?.length === 2);

  section('Visit 2: new prospect');
  const ref2 = `web-${Date.now()}-2`;
  r = await se('POST', '/sales-executive/me/visits/check-in', {
    visitType: 'prospect', purpose: 'new_business', location: PLACES.prospect, clientRef: ref2, photo: selfieUrl,
    prospect: { name: 'Arjun Rao', businessName: 'Rao Interiors', phone: '9866666666', address: '80 Feet Road, Koramangala', city: 'Bengaluru', pincode: '560034' },
  });
  check('prospect check-in succeeds', r.success && r.status === 201, `${r.status} ${r.message}`);
  const v2 = r.data;
  const expectLeg2 = haversineKm(PLACES.dealer1, PLACES.prospect);
  check('second leg is from the previous visit', v2?.leg?.fromType === 'visit' && v2?.leg?.fromLabel === 'Marathahalli Tiles House', JSON.stringify(v2?.leg));
  check(`second leg distance ~${expectLeg2.toFixed(2)} km`, Math.abs((v2?.leg?.distanceKm || 0) - expectLeg2) < 0.02, String(v2?.leg?.distanceKm));
  check('prospect PIN recorded', v2?.placePincode === '560034');
  r = await se('POST', '/sales-executive/me/visits/check-in', { visitType: 'prospect', purpose: 'new_business', location: PLACES.prospect, clientRef: ref2, prospect: { name: 'Arjun Rao' } });
  check('retried prospect check-in returns the same visit', r.success && r.data?._id === v2?._id, `${r.status}`);
  r = await se('PATCH', `/sales-executive/me/visits/${v2._id}/check-out`, { location: PLACES.prospect, outcome: 'Interested, wants a quote', nextFollowUpDate: followUpDate });
  check('prospect check-out (existing endpoint) works for a non-dealer visit', r.success && r.data?.status === 'completed', r.message);

  section('Visit 3: existing lead + quotation');
  r = await se('POST', '/sales-executive/me/visits/check-in', { visitType: 'lead', lead: String(s.lead._id), purpose: 'follow_up', location: PLACES.lead });
  check('lead check-in succeeds', r.success, `${r.status} ${r.message}`);
  const v3 = r.data;
  check('lead address/PIN from the lead record', v3?.placePincode === '560008', `${v3?.placeAddress} ${v3?.placePincode}`);
  check(`third leg ~${haversineKm(PLACES.prospect, PLACES.lead).toFixed(2)} km`, Math.abs((v3?.leg?.distanceKm || 0) - haversineKm(PLACES.prospect, PLACES.lead)) < 0.02, String(v3?.leg?.distanceKm));
  const r2 = await api(tSe2, 'POST', '/sales-executive/me/visits/check-in', { visitType: 'lead', lead: String(s.lead._id), purpose: 'sales', location: PLACES.lead });
  check("another executive cannot check in at this executive's lead", r2.status === 404, String(r2.status));

  // A quotation through the normal quotation module; the visit only links it.
  const qDoc = await mongoose.connection.collection('quotations').insertOne({
    branch: s.branch._id, quotationNumber: 'QT-T-0001', quotationDate: new Date(), createdBy: s.se1._id, lead: s.lead._id,
    customerName: 'Priya Sharma', status: 'draft', grandTotal: 82000, items: [], createdAt: new Date(), updatedAt: new Date(),
  });
  r = await se('PATCH', `/sales-executive/me/visits/${v3._id}/details`, { quotation: String(qDoc.insertedId), requirement: 'Villa flooring' });
  check('own quotation links to the visit', r.success && r.data?.quotation?.quotationNumber === 'QT-T-0001', r.message);
  const order = await SalesOrder.create({
    branch: s.branch._id, orderNumber: 'SO-T-0001', orderDate: new Date(), salesExecutive: s.se1._id, createdBy: s.se1._id,
    dealer: s.dealer1._id, status: 'confirmed', grandTotal: 45000, items: [],
  }).catch((e) => ({ error: e.message }));
  check('test order inserted', !order.error, order.error);
  if (!order.error) {
    r = await se('PATCH', `/sales-executive/me/visits/${v1._id}/details`, { salesOrder: String(order._id) });
    check('order links to a completed visit the same day', r.success && r.data?.salesOrder?.orderNumber === 'SO-T-0001', r.message);
  }
  r = await se('PATCH', `/sales-executive/me/visits/${v3._id}/check-out`, { location: PLACES.lead, outcome: 'Quotation shared' });
  check('lead visit check-out', r.success, r.message);

  section('Missed visit');
  r = await se('POST', `/sales-executive/me/dealers/${s.dealer2._id}/visits/check-in`, { purpose: 'collection', location: PLACES.lead });
  const v4 = r.data;
  r = await se('PATCH', `/sales-executive/me/visits/${v4?._id}/miss`, { reason: 'Shop closed' });
  check('visit marked missed with reason', r.success && r.data?.status === 'missed', r.message);

  section('App compatibility of the visit list');
  r = await se('GET', '/sales-executive/me/visits?limit=50');
  check('default /me/visits returns dealer visits only (what the app always got)', r.success && r.data.every((v) => v.visitType === 'dealer'), r.data?.map((v) => v.visitType).join(','));
  r = await se('GET', '/sales-executive/me/visits?limit=50&scope=all');
  check('/me/visits?scope=all includes lead and prospect visits', r.data?.length === 4 && r.data.some((v) => v.visitType === 'prospect'), String(r.data?.length));
  r = await se('GET', '/sales-executive/me/visits/active');
  check('no open visit after check-outs', r.success && r.data === null);

  section('Expenses and collections (retry-safe)');
  const expKey = `exp-${Date.now()}`;
  const expenseBody = { category: 'fuel', amount: 350, description: 'Petrol for beat', expenseDate: new Date().toISOString(), billUpload: [selfieUrl], gpsLocation: PLACES.lead };
  const e1 = await se('POST', '/sales-executive/me/expenses', expenseBody, { 'Idempotency-Key': expKey });
  const e2 = await se('POST', '/sales-executive/me/expenses', expenseBody, { 'Idempotency-Key': expKey });
  check('expense submitted', e1.success, e1.message);
  check('retried expense returns the same claim', e2.success && e2.data?._id === e1.data?._id, `${e1.data?._id} vs ${e2.data?._id}`);
  check('only one expense stored', (await Expense.countDocuments({ clientRef: expKey })) === 1);
  const colKey = `col-${Date.now()}`;
  const colBody = { dealer: String(s.dealer1._id), amount: 15000, paymentMode: 'upi', transactionRef: 'UPI123456', collectionLocation: PLACES.dealer1, receiptImage: selfieUrl };
  const c1 = await se('POST', '/sales-executive/me/collections', colBody, { 'Idempotency-Key': colKey });
  const c2 = await se('POST', '/sales-executive/me/collections', colBody, { 'Idempotency-Key': colKey });
  check('collection recorded as pending', c1.success && c1.data?.status === 'pending', c1.message);
  check('retried collection returns the same receipt', c2.data?._id === c1.data?._id);
  check('only one collection stored', (await Payment.countDocuments({ isFieldCollection: true, collectedBy: s.se1._id })) === 1);

  section('End of day');
  r = await se('POST', '/sales-executive/me/attendance/punch-out', { location: PLACES.end, channel: 'web' });
  check('punch-out succeeds', r.success && r.data?.punchOut, r.message);
  r = await se('POST', '/sales-executive/me/tracking/ping', { location: PLACES.end });
  check('tracking stops after punch-out', r.status === 409 && r.code === 'TRACKING_NOT_ALLOWED', `${r.status} ${r.code}`);

  r = await se('GET', '/sales-executive/me/day');
  const day = r.data;
  check('day summary loads', r.success, r.message);
  check('day shows 4 visits (3 completed, 1 missed)', day?.totals?.visits === 4 && day.totals.completed === 3 && day.totals.missed === 1, JSON.stringify(day?.totals));
  const expectLegs = expectLeg1 + expectLeg2 + haversineKm(PLACES.prospect, PLACES.lead) + haversineKm(PLACES.lead, PLACES.lead) + haversineKm(PLACES.lead, PLACES.end);
  check(`leg total ~${expectLegs.toFixed(2)} km incl. return to punch-out`, Math.abs((day?.distance?.legsKm || 0) - expectLegs) < 0.1, `${day?.distance?.legsKm}`);
  // This test posts every fix within a second, which the speed filter (>160 km/h) rightly
  // rejects as impossible travel; the filter itself is exercised with real timings below.
  check('GPS trail distance is reported', typeof day?.distance?.gpsKm === 'number' && day.distance.method === 'straight_line', JSON.stringify(day?.distance));
  check('trail contains punch-in, pings, check-ins and punch-out', ['punch_in', 'ping', 'check_in', 'check_out', 'punch_out'].every((k) => day?.trail?.some((p) => p.kind === k)), [...new Set(day?.trail?.map((p) => p.kind))].join(','));
  check('day counts lead generated, quotation, order', day?.totals?.leads === 1 && day.totals.quotations === 1 && day.totals.orders === 1 && day.totals.orderValue === 45000, JSON.stringify({ l: day?.totals?.leads, q: day?.totals?.quotations, o: day?.totals?.orders, v: day?.totals?.orderValue }));
  check('day counts expenses and collections', day?.totals?.expenses?.amount === 350 && day.totals.collections.amount === 15000);
  check('status is day_ended', day?.status?.status === 'day_ended', JSON.stringify(day?.status));

  r = await se('GET', '/sales-executive/me/follow-ups?days=7');
  check('follow-ups include the lead follow-up and both visit follow-ups', r.data?.leads?.length >= 1 && r.data?.visits?.length === 2, JSON.stringify({ l: r.data?.leads?.length, v: r.data?.visits?.length }));
  r = await se('GET', '/sales-executive/me/plan');
  check("today's plan lists the route dealers, visited ones flagged", r.data?.dealers?.length === 2 && r.data.dealers.every((d) => d.visitedToday), JSON.stringify(r.data?.dealers?.map((d) => [d.businessName, d.visitedToday])));

  section('Targets (daily / weekly / monthly, leads, quotations, order value)');
  const today = new Date().toISOString().slice(0, 10);
  const monthEnd = new Date(Date.now() + 25 * 86400000).toISOString().slice(0, 10);
  const mkTarget = (title, targetMetric, period, targetValue) => api(tAdmin, 'POST', '/targets', {
    title, targetMetric, period, targetValue, salesExecutive: String(s.se1._id), startDate: today, endDate: monthEnd,
  });
  const targetResults = await Promise.all([
    mkTarget('Daily visits', 'visits', 'daily', 5),
    mkTarget('Weekly visits', 'visits', 'weekly', 25),
    mkTarget('Monthly visits', 'visits', 'monthly', 100),
    mkTarget('Leads this month', 'leads', 'monthly', 10),
    mkTarget('Quotations this month', 'quotations', 'monthly', 8),
    mkTarget('Order value this month', 'sales', 'monthly', 500000),
  ]);
  check('admin can create all six targets', targetResults.every((t) => t.success), targetResults.map((t) => `${t.status}:${t.message}`).join(' | '));
  r = await se('GET', '/sales-executive/me/target-progress');
  const byTitle = Object.fromEntries((r.data?.targets || []).map((t) => [t.incentiveName, t]));
  check('executive sees six targets', Object.keys(byTitle).length === 6, Object.keys(byTitle).join(','));
  check('daily visits achieved = 3 of 5', byTitle['Daily visits']?.achievedValue === 3 && byTitle['Daily visits']?.repeating === true, JSON.stringify(byTitle['Daily visits']));
  check('weekly visits achieved = 3', byTitle['Weekly visits']?.achievedValue === 3);
  check('leads achieved = 1', byTitle['Leads this month']?.achievedValue === 1);
  check('quotations achieved = 1', byTitle['Quotations this month']?.achievedValue === 1);
  check('order value achieved = 45000', byTitle['Order value this month']?.achievedValue === 45000, String(byTitle['Order value this month']?.achievedValue));
  const meta = await api(tAdmin, 'GET', '/targets/meta');
  check('target meta lists the new metrics and periods', meta.data?.metrics?.some((m) => m.value === 'leads') && meta.data?.periods?.includes('daily'));

  section('Admin: Sales Executive Management');
  r = await api(tAdmin, 'GET', '/sales-executive/monitoring/executives');
  const row = r.data?.rows?.find((x) => String(x.executive._id) === String(s.se1._id));
  check('admin team list loads both executives', r.success && r.data.rows.length === 2, `${r.status} ${r.message}`);
  check('team row: 4 visits, distance, lead, quotation, order', row?.visits === 4 && row.km > 0 && row.leads === 1 && row.quotations === 1 && row.orders === 1, JSON.stringify(row && { v: row.visits, km: row.km, l: row.leads, q: row.quotations, o: row.orders }));
  check('team row status is day_ended and tracking is not shown live', row?.status === 'day_ended' && row?.tracking !== 'live', `${row?.status} ${row?.tracking}`);
  r = await api(tManager, 'GET', `/sales-executive/monitoring/executives/${s.se1._id}/day`);
  check('sales manager can open an executive day', r.success && r.data?.visits?.length === 4, `${r.status} ${r.message}`);
  check('admin day view matches the executive view', r.data?.distance?.legsKm === day?.distance?.legsKm);
  r = await api(tAdmin, 'GET', `/sales-executive/monitoring/executives/${s.se1._id}/profile`);
  check('profile has employee, attendance with selfie, dealers, expenses, collections', r.success && r.data?.employee?.empId === 'TST-SE-1' && r.data.attendance?.[0]?.punchInSelfie === selfieUrl && r.data.dealers.length === 2 && r.data.expenses.length === 1 && r.data.collections.length === 1, r.message);
  r = await api(tAdmin, 'GET', `/sales-executive/monitoring/executives/${s.se1._id}/range`);
  check('admin range view with targets', r.success && r.data?.totals?.visits === 4 && r.data?.targets?.length === 6, r.message);

  section('Access control');
  r = await se('GET', '/sales-executive/monitoring/executives');
  check('a sales executive cannot open the admin team list', r.status === 403, String(r.status));
  r = await api(tSe2, 'GET', `/sales-executive/monitoring/executives/${s.se1._id}/day`);
  check("a sales executive cannot read another executive's day", r.status === 403, String(r.status));
  r = await api(tSe2, 'GET', '/sales-executive/me/day');
  check("second executive's own day is empty (no data leak)", r.success && r.data?.visits?.length === 0, String(r.data?.visits?.length));
  r = await api(tSe2, 'PATCH', `/sales-executive/me/visits/${v1._id}/details`, { requirement: 'hijack' });
  check("a sales executive cannot edit another executive's visit", r.status === 404, String(r.status));

  section('Existing admin endpoints still work');
  r = await api(tAdmin, 'GET', '/sales-executive/monitoring/route-history?executive=' + s.se1._id);
  check('route-history returns all four visits with names', r.success && r.data?.length === 4 && r.data.every((v) => v.dealerName), r.data?.map((v) => v.dealerName).join(','));
  r = await api(tAdmin, 'GET', '/sales-executive/visits/summary');
  check('visits summary counts include the new visits', r.success && r.data?.total === 4, JSON.stringify(r.data));
  r = await api(tAdmin, 'GET', '/sales-executive/monitoring/live');
  check('live endpoint still responds', r.success && Array.isArray(r.data));
  const stored = await DealerVisit.findById(v1._id).lean();
  check('stored dealer visit has visitType=dealer and channel=web', stored.visitType === 'dealer' && stored.channel === 'web');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) console.log(`Failed: \n - ${fails.join('\n - ')}`);
  await mongoose.disconnect();
  process.exit(failed ? 1 : 0);
}

run().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
