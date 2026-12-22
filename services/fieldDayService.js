/**
 * Field day: one Sales Executive's working day, assembled from the records that already
 * exist. Nothing here writes, except `legForCheckIn`, which only computes a value the
 * check-in route stores on the new visit.
 *
 *   Attendance     punch-in / punch-out, selfies, locations          (keyed on Employee)
 *   DealerVisit    every visit: dealer, lead or prospect              (keyed on User)
 *   TrackingPing   GPS breadcrumbs sent while the app/web is open    (keyed on User)
 *   Lead / Quotation / SalesOrder / Payment / Expense  what the day produced
 *
 * Distances are straight-line (haversine) between GPS fixes. Road distance would need a
 * routing provider; straight-line is free, deterministic and never overstates travel.
 * Two figures are reported and labelled separately:
 *   legsKm  sum of punch-in -> visit 1 -> visit 2 -> ... -> punch-out
 *   gpsKm   sum over every recorded fix (pings + punches + visits), jitter filtered.
 *           Only as complete as the pings: a browser cannot report with the screen off.
 */
import mongoose from 'mongoose';
import Attendance from '../models/Attendance.js';
import DealerVisit from '../models/DealerVisit.js';
import Employee from '../models/Employee.js';
import Expense from '../models/Expense.js';
import Lead from '../models/Lead.js';
import LeadVisit from '../models/LeadVisit.js';
import Payment from '../models/Payment.js';
import Quotation from '../models/Quotation.js';
import SalesOrder from '../models/SalesOrder.js';
import TrackingPing from '../models/TrackingPing.js';
import User from '../models/User.js';

// Same business clock as salesExecutiveRoutes (IST unless configured).
const TZ_MINUTES = (() => {
  const parsed = Number.parseInt(process.env.BUSINESS_TZ_OFFSET_MINUTES, 10);
  return Number.isFinite(parsed) ? parsed : 330;
})();
const TZ_MS = TZ_MINUTES * 60000;

export const OPEN_LEAD_STATUSES = ['assigned', 'accepted', 'contacted', 'qualified', 'proposal_sent', 'negotiation', 'site_visit', 'on_hold'];
const ORDER_EXCLUDED = ['draft', 'cancelled'];
const QUOTATION_EXCLUDED = ['cancelled', 'rejected'];

const round = (value, digits = 2) => {
  const f = 10 ** digits;
  return Math.round((Number(value) || 0) * f) / f;
};
const oid = (value) => (value instanceof mongoose.Types.ObjectId ? value : new mongoose.Types.ObjectId(String(value)));

/** Branch clause that works in both find() and aggregate() ($match does not cast). */
export const branchClause = (scope) => {
  const raw = Array.isArray(scope?.$in) ? scope.$in : [scope];
  const ids = raw.filter(Boolean).map((id) => oid(id?._id || id));
  return ids.length === 1 ? ids[0] : { $in: ids };
};

// ── Business-day helpers ────────────────────────────────────────────────────────────
/** 'YYYY-MM-DD' of a moment in business time. */
export const dayKeyOf = (date = new Date()) => new Date(new Date(date).getTime() + TZ_MS).toISOString().slice(0, 10);

/** [start, end] of a business day as UTC instants. `start` equals Attendance.date for that day. */
export function dayWindow(dayKey = dayKeyOf()) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey));
  if (!match) throw Object.assign(new Error('date must be YYYY-MM-DD.'), { status: 422 });
  const startMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) - TZ_MS;
  return { day: dayKey, start: new Date(startMs), end: new Date(startMs + 86400000 - 1) };
}

/** Inclusive range of business days. */
export function rangeWindow(fromKey, toKey) {
  const from = dayWindow(fromKey);
  const to = dayWindow(toKey || fromKey);
  if (to.end < from.start) throw Object.assign(new Error('to must not be before from.'), { status: 422 });
  if (to.end - from.start > 366 * 86400000) throw Object.assign(new Error('A range can cover at most one year.'), { status: 422 });
  return { from: from.day, to: to.day, start: from.start, end: to.end };
}

// ── Distance ────────────────────────────────────────────────────────────────────────
export function haversineKm(a, b) {
  if (!a || !b) return 0;
  const lat1 = Number(a.lat); const lng1 = Number(a.lng);
  const lat2 = Number(b.lat); const lng2 = Number(b.lng);
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return 0;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const hasFix = (p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));

/**
 * Distance over a time-ordered list of fixes, ignoring GPS noise:
 *  - fixes worse than 150 m accuracy are dropped,
 *  - movement under 30 m from the last kept fix is jitter, not travel,
 *  - a hop implying more than 160 km/h is a bad fix and is skipped.
 */
export function trailDistanceKm(points) {
  let total = 0;
  let anchor = null;
  for (const p of points) {
    if (!hasFix(p)) continue;
    if (Number.isFinite(Number(p.accuracy)) && Number(p.accuracy) > 150) continue;
    if (!anchor) { anchor = p; continue; }
    const km = haversineKm(anchor, p);
    if (km < 0.03) continue;
    const hours = Math.max(0, (new Date(p.at) - new Date(anchor.at)) / 3600000);
    if (hours > 0 && km / hours > 160) continue;
    total += km;
    anchor = p;
  }
  return round(total, 2);
}

// ── Lookups ─────────────────────────────────────────────────────────────────────────
export async function employeeForUser(userId, branch) {
  const filter = { userId: oid(userId) };
  if (branch) filter.branchId = branch;
  return Employee.findOne(filter).select('_id name empId department designation phone email mobile photo branchId dateOfJoining status').lean();
}

/**
 * Where the executive was last, before `at`, on the business day of `at`:
 * the latest visit (its check-out if it has one, else its check-in), or the punch-in.
 * Returns null when there is no earlier fix today.
 */
export async function previousPoint({ branch, userId, at = new Date() }) {
  const { start } = dayWindow(dayKeyOf(at));
  const employee = await employeeForUser(userId, branch);
  const [attendance, visits] = await Promise.all([
    employee ? Attendance.findOne({ branch, employee: employee._id, date: start }).select('punchIn punchInLocation').lean() : null,
    DealerVisit.find({
      salesExecutive: oid(userId),
      checkInAt: { $gte: start, $lt: at },
      status: { $in: ['checked_in', 'completed'] },
    }).select('_id dealerName prospect visitType checkInAt checkOutAt checkInLocation checkOutLocation')
      .sort({ checkInAt: -1 }).limit(1).lean(),
  ]);
  const candidates = [];
  const last = visits[0];
  if (last) {
    const useOut = last.checkOutAt && hasFix(last.checkOutLocation);
    const loc = useOut ? last.checkOutLocation : last.checkInLocation;
    if (hasFix(loc)) {
      candidates.push({
        fromType: 'visit',
        fromVisit: last._id,
        fromLabel: last.dealerName || last.prospect?.businessName || last.prospect?.name || 'Previous visit',
        fromAt: useOut ? last.checkOutAt : last.checkInAt,
        fromLat: loc.lat,
        fromLng: loc.lng,
      });
    }
  }
  if (attendance?.punchIn && hasFix(attendance.punchInLocation) && new Date(attendance.punchIn) < at) {
    candidates.push({
      fromType: 'punch_in',
      fromLabel: 'Day start (punch-in)',
      fromAt: attendance.punchIn,
      fromLat: attendance.punchInLocation.lat,
      fromLng: attendance.punchInLocation.lng,
    });
  }
  candidates.sort((a, b) => new Date(b.fromAt) - new Date(a.fromAt));
  return candidates[0] || null;
}

/** The leg to store on a new check-in at `location`. */
export async function legForCheckIn({ branch, userId, location, at = new Date() }) {
  const prev = await previousPoint({ branch, userId, at });
  if (!prev || !hasFix(location)) return { fromType: 'none', distanceKm: 0 };
  return { ...prev, distanceKm: round(haversineKm({ lat: prev.fromLat, lng: prev.fromLng }, location), 2) };
}

// ── Views ───────────────────────────────────────────────────────────────────────────
export const visitTarget = (v) => {
  const type = v.visitType || 'dealer';
  if (type === 'dealer') {
    const d = v.dealer && typeof v.dealer === 'object' ? v.dealer : null;
    return {
      type,
      id: d?._id || v.dealer || null,
      name: v.dealerName || d?.businessName || '',
      code: d?.dealerCode || '',
      phone: d?.mobile || '',
    };
  }
  if (type === 'customer') {
    const c = v.customer && typeof v.customer === 'object' ? v.customer : null;
    return {
      type,
      id: c?._id || v.customer || null,
      name: v.dealerName || c?.companyName || c?.name || 'Customer',
      code: c?.customerCode || '',
      phone: c?.contactNumber || '',
    };
  }
  if (type === 'lead') {
    const l = v.lead && typeof v.lead === 'object' ? v.lead : null;
    return {
      type,
      id: l?._id || v.lead || null,
      name: v.dealerName || l?.businessName || l?.name || '',
      code: l?.leadNumber || '',
      phone: l?.phone || '',
    };
  }
  return {
    type,
    id: null,
    name: v.dealerName || v.prospect?.businessName || v.prospect?.name || 'Prospect',
    code: '',
    phone: v.prospect?.phone || '',
  };
};

export const fieldVisitView = (v) => ({
  _id: v._id,
  visitType: v.visitType || 'dealer',
  target: visitTarget(v),
  dealer: v.dealer && typeof v.dealer === 'object' ? v.dealer._id : v.dealer || null,
  dealerName: visitTarget(v).name,
  lead: v.lead && typeof v.lead === 'object' ? v.lead._id : v.lead || null,
  prospect: v.prospect || null,
  status: v.status,
  purpose: v.purpose,
  checkInAt: v.checkInAt,
  checkOutAt: v.checkOutAt || null,
  durationMinutes: v.durationMinutes || 0,
  checkInLocation: v.checkInLocation || null,
  checkOutLocation: v.checkOutLocation || null,
  placeAddress: v.placeAddress || '',
  placePincode: v.placePincode || '',
  placeCity: v.placeCity || '',
  checkInPhoto: v.checkInPhoto || '',
  attachments: v.attachments || [],
  leg: v.leg || null,
  productsDiscussed: v.productsDiscussed || [],
  requirement: v.requirement || '',
  enquiry: v.enquiry || '',
  generatedLead: v.generatedLead && typeof v.generatedLead === 'object'
    ? { _id: v.generatedLead._id, leadNumber: v.generatedLead.leadNumber, name: v.generatedLead.name }
    : v.generatedLead || null,
  quotation: v.quotation && typeof v.quotation === 'object'
    ? { _id: v.quotation._id, quotationNumber: v.quotation.quotationNumber, grandTotal: v.quotation.grandTotal, status: v.quotation.status }
    : v.quotation || null,
  salesOrder: v.salesOrder && typeof v.salesOrder === 'object'
    ? { _id: v.salesOrder._id, orderNumber: v.salesOrder.orderNumber, grandTotal: v.salesOrder.grandTotal, status: v.salesOrder.status }
    : v.salesOrder || null,
  orderReceived: v.orderReceived === true || Boolean(v.salesOrder),
  orderValue: v.orderValue ?? null,
  nextFollowUpDate: v.nextFollowUpDate || null,
  notes: v.notes || '',
  outcome: v.outcome || '',
  checklist: v.checklist || [],
  missedReason: v.missedReason || '',
  channel: v.channel || 'app',
  createdAt: v.createdAt,
  partyType: v.partyType || v.visitType || 'dealer',
  customer: v.customer && typeof v.customer === 'object' ? v.customer._id : v.customer || null,
  report: v.report || null,
  photos: v.photos || [],
});

export const populateVisit = (query) => query
  .populate('dealer', 'businessName dealerCode mobile address city pinCode')
  .populate('customer', 'customerCode name companyName contactNumber city pinCode billingAddress')
  .populate('lead', 'leadNumber name businessName phone address city pinCode')
  .populate('generatedLead', 'leadNumber name')
  .populate('quotation', 'quotationNumber grandTotal status')
  .populate('salesOrder', 'orderNumber grandTotal status');

const attendanceView = (a) => (a ? {
  _id: a._id,
  date: a.date,
  status: a.status,
  punchIn: a.punchIn || null,
  punchOut: a.punchOut || null,
  punchInLocation: a.punchInLocation || null,
  punchOutLocation: a.punchOutLocation || null,
  punchInSelfie: a.punchInSelfie || null,
  punchOutSelfie: a.punchOutSelfie || null,
  totalHours: a.totalHours || 0,
  lateMinutes: a.lateMinutes || 0,
  lateReason: a.lateReason || '',
  source: a.source,
} : null);

/** Work status from the day's records. Never "live" from stale data. */
export function workStatus({ attendance, activeVisit, lastPing, staleMinutes = 10, now = new Date() }) {
  const pingAgeMin = lastPing?.at ? (now - new Date(lastPing.at)) / 60000 : null;
  // After punch-out the server refuses pings, so the last fix is from earlier in the day.
  // It must never read as "live" just because it is a few minutes old.
  const ended = Boolean(attendance?.punchOut);
  const tracking = !lastPing
    ? (ended ? 'ended' : 'no_data')
    : ended ? 'ended'
      : lastPing.status === 'gps_off' ? 'gps_off'
        : lastPing.status === 'offline' ? 'offline'
          : pingAgeMin <= staleMinutes ? 'live' : 'stale';
  let status = 'not_started';
  if (attendance?.punchOut) status = 'day_ended';
  else if (activeVisit) status = 'on_visit';
  else if (attendance?.punchIn) status = 'on_duty';
  return { status, tracking, lastPingAt: lastPing?.at || null, lastPingAgeMinutes: pingAgeMin == null ? null : Math.round(pingAgeMin) };
}

export const staleMinutes = () => {
  const parsed = Number.parseInt(process.env.TRACKING_STALE_MINUTES, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
};

/** Counts of what an executive produced in [start, end]. One query per collection. */
async function producedCounts({ branch, userId, employeeId, start, end }) {
  const user = oid(userId);
  const window = { $gte: start, $lte: end };
  const [leads, quotations, orderAgg, collectionAgg, expenseAgg, won] = await Promise.all([
    Lead.countDocuments({ branch, createdBy: user, createdAt: window }),
    Quotation.aggregate([
      { $match: { branch, createdBy: user, createdAt: window, status: { $nin: QUOTATION_EXCLUDED } } },
      { $group: { _id: null, count: { $sum: 1 }, value: { $sum: '$grandTotal' } } },
    ]),
    SalesOrder.aggregate([
      { $match: { branch, $or: [{ salesExecutive: user }, { createdBy: user }], orderDate: window, status: { $nin: ORDER_EXCLUDED } } },
      { $group: { _id: null, count: { $sum: 1 }, value: { $sum: '$grandTotal' } } },
    ]),
    Payment.aggregate([
      { $match: { branch, isFieldCollection: true, collectedBy: user, paymentDate: window, status: { $ne: 'cancelled' } } },
      { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ]),
    employeeId ? Expense.aggregate([
      { $match: { branch, employee: oid(employeeId), expenseDate: window, status: { $ne: 'cancelled' } } },
      { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: '$amount' } } },
    ]) : [],
    Lead.countDocuments({ branch, assignedTo: user, status: 'won', $or: [{ convertedAt: window }, { convertedAt: { $exists: false }, updatedAt: window }] }),
  ]);
  const collections = { count: 0, amount: 0, confirmedAmount: 0, pendingAmount: 0 };
  for (const row of collectionAgg) {
    collections.count += row.count;
    collections.amount += row.amount;
    if (row._id === 'confirmed') collections.confirmedAmount += row.amount;
    if (row._id === 'pending') collections.pendingAmount += row.amount;
  }
  return {
    leads,
    quotations: quotations[0]?.count || 0,
    quotationValue: round(quotations[0]?.value || 0),
    orders: orderAgg[0]?.count || 0,
    orderValue: round(orderAgg[0]?.value || 0),
    collections: { ...collections, amount: round(collections.amount), confirmedAmount: round(collections.confirmedAmount), pendingAmount: round(collections.pendingAmount) },
    expenses: { count: expenseAgg[0]?.count || 0, amount: round(expenseAgg[0]?.amount || 0) },
    closedWon: won,
  };
}

/** Follow-ups due for an executive up to `until`: leads, visit follow-ups, scheduled lead visits. */
export async function followUps({ branch, userId, from, until }) {
  const user = oid(userId);
  const due = { $lte: until, ...(from ? { $gte: from } : {}) };
  const [leads, visits, leadVisits] = await Promise.all([
    Lead.find({ branch, assignedTo: user, status: { $in: OPEN_LEAD_STATUSES }, nextFollowupDate: due })
      .select('leadNumber name businessName phone city status priority nextFollowupDate')
      .sort({ nextFollowupDate: 1 }).limit(200).lean(),
    DealerVisit.find({ salesExecutive: user, nextFollowUpDate: due, status: 'completed' })
      .select('visitType dealer dealerName lead prospect nextFollowUpDate purpose outcome checkInAt')
      .sort({ nextFollowUpDate: 1 }).limit(200).lean(),
    LeadVisit.find({ branch, assignedTo: user, status: 'scheduled', scheduledAt: due })
      .populate('lead', 'leadNumber name businessName phone city')
      .select('lead scheduledAt status location remarks')
      .sort({ scheduledAt: 1 }).limit(200).lean(),
  ]);
  return {
    leads: leads.map((l) => ({ ...l, kind: 'lead_followup', dueAt: l.nextFollowupDate })),
    visits: visits.map((v) => ({
      _id: v._id, kind: 'visit_followup', dueAt: v.nextFollowUpDate, target: visitTarget(v),
      purpose: v.purpose, outcome: v.outcome || '', lastVisitAt: v.checkInAt,
    })),
    scheduledVisits: leadVisits.map((v) => ({ ...v, kind: 'scheduled_lead_visit', dueAt: v.scheduledAt })),
  };
}

/**
 * Everything about one executive's business day.
 * `branch` is a branch clause (see branchClause).
 */
export async function buildDay({ branch, userId, day = dayKeyOf(), includeTrail = true }) {
  const { start, end } = dayWindow(day);
  const user = oid(userId);
  const [userDoc, employee] = await Promise.all([
    User.findById(user).select('name username email phone role status').lean(),
    employeeForUser(user, null),
  ]);
  const [attendance, visits, pings, lastPing] = await Promise.all([
    employee ? Attendance.findOne({ branch, employee: employee._id, date: start }).lean() : null,
    populateVisit(DealerVisit.find({ branch, salesExecutive: user, checkInAt: { $gte: start, $lte: end } }).sort({ checkInAt: 1 })).lean(),
    includeTrail
      ? TrackingPing.find({ branch, executive: user, day, status: 'active', lat: { $ne: null } })
        .select('at lat lng accuracy speed address mocked context battery').sort({ at: 1 }).limit(3000).lean()
      : [],
    TrackingPing.findOne({ executive: user, day }).sort({ at: -1 }).select('at status lat lng accuracy address battery charging mocked').lean(),
  ]);
  const produced = await producedCounts({ branch, userId: user, employeeId: employee?._id, start, end });

  const visitRows = visits.map(fieldVisitView);
  // Legs: stored at check-in; for visits recorded before legs existed, derive from order.
  let prevFix = attendance?.punchIn && hasFix(attendance.punchInLocation)
    ? { lat: attendance.punchInLocation.lat, lng: attendance.punchInLocation.lng, label: 'Day start (punch-in)', at: attendance.punchIn }
    : null;
  let legsKm = 0;
  for (const row of visitRows) {
    if (!row.leg && prevFix && hasFix(row.checkInLocation)) {
      row.leg = {
        fromType: prevFix.label.startsWith('Day start') ? 'punch_in' : 'visit',
        fromLabel: prevFix.label,
        fromAt: prevFix.at,
        fromLat: prevFix.lat,
        fromLng: prevFix.lng,
        distanceKm: round(haversineKm(prevFix, row.checkInLocation), 2),
        derived: true,
      };
    }
    legsKm += Number(row.leg?.distanceKm || 0);
    const out = row.checkOutAt && hasFix(row.checkOutLocation) ? row.checkOutLocation : row.checkInLocation;
    if (hasFix(out)) prevFix = { lat: out.lat, lng: out.lng, label: row.dealerName || 'Previous visit', at: row.checkOutAt || row.checkInAt };
  }
  let returnLegKm = 0;
  if (attendance?.punchOut && hasFix(attendance.punchOutLocation) && prevFix) {
    returnLegKm = round(haversineKm(prevFix, attendance.punchOutLocation), 2);
    legsKm += returnLegKm;
  }

  // Every fix of the day in time order, for the GPS total and the map.
  const fixes = [];
  if (attendance?.punchIn && hasFix(attendance.punchInLocation)) fixes.push({ ...attendance.punchInLocation, at: attendance.punchIn, kind: 'punch_in' });
  for (const p of pings) fixes.push({ lat: p.lat, lng: p.lng, accuracy: p.accuracy, at: p.at, kind: 'ping' });
  for (const v of visitRows) {
    if (hasFix(v.checkInLocation)) fixes.push({ ...v.checkInLocation, at: v.checkInAt, kind: 'check_in' });
    if (v.checkOutAt && hasFix(v.checkOutLocation)) fixes.push({ ...v.checkOutLocation, at: v.checkOutAt, kind: 'check_out' });
  }
  if (attendance?.punchOut && hasFix(attendance.punchOutLocation)) fixes.push({ ...attendance.punchOutLocation, at: attendance.punchOut, kind: 'punch_out' });
  fixes.sort((a, b) => new Date(a.at) - new Date(b.at));

  const activeVisit = visitRows.find((v) => v.status === 'checked_in') || null;
  const status = workStatus({ attendance, activeVisit, lastPing, staleMinutes: staleMinutes() });

  return {
    day,
    executive: userDoc ? { _id: userDoc._id, name: userDoc.name, username: userDoc.username, phone: userDoc.phone, email: userDoc.email, status: userDoc.status } : { _id: user },
    employee: employee || null,
    attendance: attendanceView(attendance),
    status,
    lastPing: lastPing || null,
    activeVisit,
    visits: visitRows,
    trail: includeTrail ? fixes : [],
    distance: {
      legsKm: round(legsKm, 2),
      returnLegKm,
      gpsKm: trailDistanceKm(fixes),
      pingCount: pings.length,
      method: 'straight_line',
    },
    totals: {
      visits: visitRows.length,
      completed: visitRows.filter((v) => v.status === 'completed').length,
      inProgress: visitRows.filter((v) => v.status === 'checked_in').length,
      missed: visitRows.filter((v) => v.status === 'missed').length,
      dealerVisits: visitRows.filter((v) => v.visitType === 'dealer').length,
      leadVisits: visitRows.filter((v) => v.visitType === 'lead').length,
      prospectVisits: visitRows.filter((v) => v.visitType === 'prospect').length,
      customerVisits: visitRows.filter((v) => v.visitType === 'customer').length,
      retailerVisits: visitRows.filter((v) => v.partyType === 'retailer').length,
      ordersFromVisits: visitRows.filter((v) => v.orderReceived).length,
      minutesOnVisits: visitRows.reduce((sum, v) => sum + (v.durationMinutes || 0), 0),
      ...produced,
    },
  };
}

/**
 * Totals over a date range plus a per-day series. Used for "My Performance" and the
 * admin overview. Distance per day comes from stored legs (cheap); the GPS figure is
 * only computed for single days in buildDay.
 */
export async function buildRange({ branch, userId, from, to }) {
  const range = rangeWindow(from, to);
  const user = oid(userId);
  const employee = await employeeForUser(user, null);
  const [visitDays, attendance, produced] = await Promise.all([
    DealerVisit.aggregate([
      { $match: { branch, salesExecutive: user, checkInAt: { $gte: range.start, $lte: range.end } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$checkInAt', timezone: tzString() } },
          visits: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
          missed: { $sum: { $cond: [{ $eq: ['$status', 'missed'] }, 1, 0] } },
          km: { $sum: { $ifNull: ['$leg.distanceKm', 0] } },
          minutes: { $sum: '$durationMinutes' },
          orders: { $sum: { $cond: [{ $or: ['$orderReceived', { $gt: ['$salesOrder', null] }] }, 1, 0] } },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    employee ? Attendance.find({ branch, employee: employee._id, date: { $gte: range.start, $lte: range.end } })
      .select('date status punchIn punchOut totalHours lateMinutes source punchInSelfie').sort({ date: 1 }).lean() : [],
    producedCounts({ branch, userId: user, employeeId: employee?._id, start: range.start, end: range.end }),
  ]);
  const totals = visitDays.reduce((acc, d) => ({
    visits: acc.visits + d.visits,
    completed: acc.completed + d.completed,
    missed: acc.missed + d.missed,
    km: acc.km + d.km,
    minutes: acc.minutes + d.minutes,
    ordersFromVisits: acc.ordersFromVisits + d.orders,
  }), { visits: 0, completed: 0, missed: 0, km: 0, minutes: 0, ordersFromVisits: 0 });
  const present = attendance.filter((a) => a.punchIn).length;
  return {
    from: range.from,
    to: range.to,
    totals: { ...totals, km: round(totals.km, 2), ...produced, daysPresent: present, hoursWorked: round(attendance.reduce((s, a) => s + (a.totalHours || 0), 0)) },
    days: visitDays.map((d) => ({ day: d._id, visits: d.visits, completed: d.completed, missed: d.missed, km: round(d.km, 2), minutes: d.minutes, orders: d.orders })),
    attendance,
  };
}

function tzString() {
  const sign = TZ_MINUTES >= 0 ? '+' : '-';
  const abs = Math.abs(TZ_MINUTES);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** Light per-executive summary for the admin list. A handful of grouped queries in total. */
export async function buildTeamDay({ branch, day = dayKeyOf(), executives }) {
  const { start, end } = dayWindow(day);
  const ids = executives.map((e) => oid(e._id));
  const employees = await Employee.find({ userId: { $in: ids } }).select('_id userId name empId designation photo').lean();
  const employeeByUser = new Map(employees.map((e) => [String(e.userId), e]));
  const [attendance, visitAgg, activeVisits, lastPings, leadAgg, quoteAgg, orderAgg] = await Promise.all([
    Attendance.find({ branch, employee: { $in: employees.map((e) => e._id) }, date: start })
      .select('employee status punchIn punchOut punchInSelfie punchInLocation totalHours lateMinutes source').lean(),
    DealerVisit.aggregate([
      { $match: { branch, salesExecutive: { $in: ids }, checkInAt: { $gte: start, $lte: end } } },
      {
        $group: {
          _id: '$salesExecutive',
          visits: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
          missed: { $sum: { $cond: [{ $eq: ['$status', 'missed'] }, 1, 0] } },
          km: { $sum: { $ifNull: ['$leg.distanceKm', 0] } },
        },
      },
    ]),
    DealerVisit.find({ salesExecutive: { $in: ids }, status: 'checked_in' }).select('salesExecutive dealerName prospect visitType checkInAt').lean(),
    TrackingPing.aggregate([
      { $match: { executive: { $in: ids }, day } },
      { $sort: { at: -1 } },
      { $group: { _id: '$executive', at: { $first: '$at' }, status: { $first: '$status' }, lat: { $first: '$lat' }, lng: { $first: '$lng' }, address: { $first: '$address' }, battery: { $first: '$battery' } } },
    ]),
    Lead.aggregate([{ $match: { branch, createdBy: { $in: ids }, createdAt: { $gte: start, $lte: end } } }, { $group: { _id: '$createdBy', n: { $sum: 1 } } }]),
    Quotation.aggregate([{ $match: { branch, createdBy: { $in: ids }, createdAt: { $gte: start, $lte: end }, status: { $nin: QUOTATION_EXCLUDED } } }, { $group: { _id: '$createdBy', n: { $sum: 1 }, value: { $sum: '$grandTotal' } } }]),
    SalesOrder.aggregate([
      { $match: { branch, orderDate: { $gte: start, $lte: end }, status: { $nin: ORDER_EXCLUDED }, $or: [{ salesExecutive: { $in: ids } }, { createdBy: { $in: ids } }] } },
      { $group: { _id: { $ifNull: ['$salesExecutive', '$createdBy'] }, n: { $sum: 1 }, value: { $sum: '$grandTotal' } } },
    ]),
  ]);
  const byEmployee = new Map(attendance.map((a) => [String(a.employee), a]));
  const map = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  const visitsBy = map(visitAgg); const pingsBy = map(lastPings); const leadsBy = map(leadAgg); const quotesBy = map(quoteAgg); const ordersBy = map(orderAgg);
  const activeBy = new Map(activeVisits.map((v) => [String(v.salesExecutive), v]));
  const stale = staleMinutes();
  return executives.map((exec) => {
    const key = String(exec._id);
    const employee = employeeByUser.get(key) || null;
    const att = employee ? byEmployee.get(String(employee._id)) || null : null;
    const active = activeBy.get(key) || null;
    const ping = pingsBy.get(key) || null;
    const v = visitsBy.get(key) || {};
    return {
      executive: exec,
      employee,
      attendance: att,
      ...workStatus({ attendance: att, activeVisit: active, lastPing: ping, staleMinutes: stale }),
      activeVisit: active ? { _id: active._id, name: visitTarget(active).name, since: active.checkInAt } : null,
      lastLocation: ping && ping.lat != null ? { lat: ping.lat, lng: ping.lng, address: ping.address || '', at: ping.at, battery: ping.battery ?? null } : null,
      visits: v.visits || 0,
      completed: v.completed || 0,
      missed: v.missed || 0,
      km: round(v.km || 0, 2),
      leads: leadsBy.get(key)?.n || 0,
      quotations: quotesBy.get(key)?.n || 0,
      quotationValue: round(quotesBy.get(key)?.value || 0),
      orders: ordersBy.get(key)?.n || 0,
      orderValue: round(ordersBy.get(key)?.value || 0),
    };
  });
}
