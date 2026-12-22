/**
 * Sales Executive web: field-visit tracking and the admin "Sales Executive Management" views.
 *
 * Mounted on /api/v1/sales-executive next to salesExecutiveRoutes.js and built on the same
 * records (Attendance, DealerVisit, TrackingPing, Lead, Quotation, SalesOrder, Payment,
 * Expense). Nothing the mobile app calls is changed here; these paths are all new.
 *
 *   Executive (own data only)
 *     POST  /me/visits/check-in            check in at a LEAD or a new PROSPECT
 *                                          (dealers use POST /me/dealers/:id/visits/check-in)
 *     PATCH /me/visits/:id/details         save visit details while checked in
 *     GET   /me/day?date=YYYY-MM-DD        the day: attendance, visits + legs, trail, totals
 *     GET   /me/range?from=&to=            totals + per-day series (My Performance)
 *     GET   /me/follow-ups?days=7          lead follow-ups, visit follow-ups, scheduled visits
 *     GET   /me/plan                       today's plan: route dealers + scheduled visits + due follow-ups
 *     GET   /me/geocode?lat=&lng=          address + PIN for a fix (when a geocoder is configured)
 *
 *   Admin (managers; never another sales executive)
 *     GET   /monitoring/executives?date=          every executive's day at a glance
 *     GET   /monitoring/executives/:id/day?date=  one executive's day (same builder as /me/day)
 *     GET   /monitoring/executives/:id/range      totals over a range
 *     GET   /monitoring/executives/:id/profile    employee details, recent attendance, targets
 */
import { Router } from 'express';
import mongoose from 'mongoose';
import Dealer from '../models/Dealer.js';
import DealerVisit from '../models/DealerVisit.js';
import Lead from '../models/Lead.js';
import LeadVisit from '../models/LeadVisit.js';
import Route from '../models/Route.js';
import User from '../models/User.js';
import Attendance from '../models/Attendance.js';
import Expense from '../models/Expense.js';
import Payment from '../models/Payment.js';
import { protect, requirePermission, userHasPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import { isSeManager } from '../utils/seAccess.js';
import {
  branchClause, buildDay, buildRange, buildTeamDay, dayKeyOf, dayWindow, employeeForUser,
  followUps, legForCheckIn, populateVisit, fieldVisitView,
} from '../services/fieldDayService.js';
import { applyVisitDetails, cleanPincode, resolvePlace, VISIT_FORM_OPTIONS } from '../services/fieldVisitService.js';
import Customer from '../models/Customer.js';
import DealerType from '../models/DealerType.js';
import { reverseGeocodeDetail, geocodeStatus } from '../services/geoService.js';
import { listMyTargetProgress } from '../services/targetService.js';
import { normalizeLocation, VISIT_PURPOSES } from './salesExecutiveRoutes.js';

const router = Router();
router.use(protect);
router.use(requireBranch);

const send = (res, error) => res
  .status(error.status || (error.name === 'ValidationError' ? 422 : 500))
  .json({ success: false, message: error.message, ...(error.code ? { code: error.code } : {}) });
const str = (value, max = 500) => String(value ?? '').trim().slice(0, max);
const dayParam = (value) => (value && /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? String(value) : dayKeyOf());

/**
 * Admin access. `se.attendance.view` is also held by every sales executive (it gates their
 * own attendance), so on its own it would let one executive read another's day. Managers
 * either hold the dedicated `se.management` permission or the monitoring permission while
 * not being a sales executive themselves.
 */
const requireSeManager = (req, res, next) => {
  const user = req.user;
  // Shared rule (utils/seAccess.js) so every monitoring endpoint decides the same way.
  // The old inline rule let any non-SE role holding `sales.executive.app` (e.g. a custom
  // field role) read other executives' days.
  if (!isSeManager(user)) return res.status(403).json({ success: false, message: 'Access denied: Sales Executive Management.' });
  return next();
};

/** Sales executives visible in the active branch scope. */
async function executivesInScope(req, { includeInactive = false } = {}) {
  const filter = { role: 'sales_executive', ...(includeInactive ? {} : { status: 'Active' }) };
  if (!req.allBranches) filter.$or = [{ defaultBranch: req.branchScope }, { assignedBranches: req.branchScope }];
  return User.find(filter).select('name username phone email status').sort({ name: 1 }).limit(500).lean();
}

async function assertExecutiveInScope(req, id) {
  if (!mongoose.isValidObjectId(id)) throw Object.assign(new Error('Invalid executive id.'), { status: 422 });
  const filter = { _id: id, role: 'sales_executive' };
  if (!req.allBranches) filter.$or = [{ defaultBranch: req.branchScope }, { assignedBranches: req.branchScope }];
  const user = await User.findOne(filter).select('_id name').lean();
  if (!user) throw Object.assign(new Error('Sales executive not found in this branch.'), { status: 404 });
  return user;
}

// Customers an executive may pick: their own, plus unassigned ones (walk-ins). Customers
// assigned to another executive stay private to that executive.
const visibleCustomerFilter = (userId) => ({
  $or: [{ assignedSalesExecutive: userId }, { assignedSalesExecutive: null }, { assignedSalesExecutive: { $exists: false } }],
});
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const digitsOf = (value) => String(value || '').replace(/\D/g, '').slice(-10);

// ── Executive: visit form choices (shared by web and mobile) ────────────────────────
router.get('/me/visits/form-options', requirePermission('se.route.plan'), (req, res) => res.json({
  success: true,
  data: { ...VISIT_FORM_OPTIONS, purposes: [...VISIT_PURPOSES] },
}));

/**
 * Search the records an executive can visit, for the check-in picker.
 *   type=dealer    assigned dealers that are not retailers
 *   type=retailer  assigned dealers whose dealer type is a retailer type
 *   type=customer  own + unassigned customers from Customer Master
 *   type=lead      own open leads
 */
router.get('/me/visits/parties', requirePermission('se.route.plan'), async (req, res) => {
  try {
    const type = String(req.query.type || 'dealer');
    const q = str(req.query.q, 80);
    const rx = q ? new RegExp(escapeRegex(q), 'i') : null;
    const limit = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    let data = [];
    if (type === 'dealer' || type === 'retailer') {
      const retailTypes = await DealerType.find({ name: /retail/i }).select('_id').lean();
      const retailIds = retailTypes.map((t) => t._id);
      const filter = {
        assignedSalesExecutive: req.user._id,
        status: { $ne: 'blocked' },
        ...(type === 'retailer' ? { dealerType: { $in: retailIds } } : { dealerType: { $nin: retailIds } }),
        ...(rx ? { $or: [{ businessName: rx }, { ownerName: rx }, { dealerCode: rx }, { mobile: rx }, { city: rx }] } : {}),
      };
      const rows = await Dealer.find(filter).sort({ businessName: 1 }).limit(limit)
        .select('businessName ownerName dealerCode mobile city status dealerType').populate('dealerType', 'name').lean();
      data = rows.map((d) => ({ id: d._id, type, name: d.businessName, sub: [d.ownerName, d.city].filter(Boolean).join(' · '), code: d.dealerCode || '', phone: d.mobile || '', status: d.status, dealerType: d.dealerType?.name || '' }));
    } else if (type === 'customer') {
      const filter = {
        status: 'active',
        $and: [visibleCustomerFilter(req.user._id), ...(rx ? [{ $or: [{ name: rx }, { companyName: rx }, { customerCode: rx }, { contactNumber: rx }, { city: rx }] }] : [])],
      };
      const rows = await Customer.find(filter).sort({ name: 1 }).limit(limit)
        .select('name companyName customerCode contactNumber city customerType').lean();
      data = rows.map((c) => ({ id: c._id, type, name: c.companyName ? `${c.name} (${c.companyName})` : c.name, sub: [c.customerType, c.city].filter(Boolean).join(' · '), code: c.customerCode || '', phone: c.contactNumber || '' }));
    } else if (type === 'lead') {
      const filter = {
        branch: req.branchScope,
        $and: [{ $or: [{ assignedTo: req.user._id }, { createdBy: req.user._id }] }, ...(rx ? [{ $or: [{ name: rx }, { businessName: rx }, { phone: rx }, { leadNumber: rx }] }] : [])],
      };
      const rows = await Lead.find(filter).sort({ updatedAt: -1 }).limit(limit).select('leadNumber name businessName phone city status').lean();
      data = rows.map((l) => ({ id: l._id, type, name: l.businessName ? `${l.name} (${l.businessName})` : l.name, sub: [l.status, l.city].filter(Boolean).join(' · '), code: l.leadNumber || '', phone: l.phone || '' }));
    } else {
      return res.status(422).json({ success: false, message: 'type must be dealer, retailer, customer or lead.' });
    }
    return res.json({ success: true, data });
  } catch (error) {
    return send(res, error);
  }
});

/**
 * Before recording a new prospect: does this person or business already exist?
 * Matches by phone (last 10 digits, exact) or name, across the records this executive can
 * see, so a duplicate prospect is offered as "visit the existing record instead".
 */
router.get('/me/visits/duplicates', requirePermission('se.route.plan'), async (req, res) => {
  try {
    const phone = digitsOf(req.query.phone);
    const name = str(req.query.name, 80);
    if (phone.length < 10 && name.length < 3) return res.json({ success: true, data: [] });
    const phoneRx = phone.length === 10 ? new RegExp(`${phone}$`) : null;
    const nameRx = name.length >= 3 ? new RegExp(`^${escapeRegex(name)}$`, 'i') : null;
    const any = (fields) => [
      ...(phoneRx ? fields.phone.map((f) => ({ [f]: phoneRx })) : []),
      ...(nameRx ? fields.name.map((f) => ({ [f]: nameRx })) : []),
    ];
    const retailIds = (await DealerType.find({ name: /retail/i }).select('_id').lean()).map((t) => String(t._id));
    const [dealers, customers, leads, prospects] = await Promise.all([
      Dealer.find({ assignedSalesExecutive: req.user._id, $or: any({ phone: ['mobile', 'alternateMobile'], name: ['businessName', 'ownerName'] }) })
        .limit(5).select('businessName ownerName mobile dealerType').lean(),
      Customer.find({ status: 'active', $and: [visibleCustomerFilter(req.user._id), { $or: any({ phone: ['contactNumber', 'whatsappNumber'], name: ['name', 'companyName'] }) }] })
        .limit(5).select('name companyName contactNumber').lean(),
      Lead.find({ branch: req.branchScope, $and: [{ $or: [{ assignedTo: req.user._id }, { createdBy: req.user._id }] }, { $or: any({ phone: ['phone'], name: ['name', 'businessName'] }) }] })
        .limit(5).select('leadNumber name businessName phone').lean(),
      DealerVisit.find({ salesExecutive: req.user._id, visitType: 'prospect', $or: any({ phone: ['prospect.phone'], name: ['prospect.name', 'prospect.businessName'] }) })
        .sort({ checkInAt: -1 }).limit(3).select('prospect checkInAt').lean(),
    ]);
    const data = [
      ...dealers.map((d) => ({ type: retailIds.includes(String(d.dealerType)) ? 'retailer' : 'dealer', id: d._id, name: d.businessName, phone: d.mobile || '' })),
      ...customers.map((c) => ({ type: 'customer', id: c._id, name: c.companyName ? `${c.name} (${c.companyName})` : c.name, phone: c.contactNumber || '' })),
      ...leads.map((l) => ({ type: 'lead', id: l._id, name: l.businessName ? `${l.name} (${l.businessName})` : l.name, phone: l.phone || '', code: l.leadNumber || '' })),
      ...prospects.map((v) => ({ type: 'prospect', id: null, name: v.prospect?.businessName || v.prospect?.name || 'Prospect', phone: v.prospect?.phone || '', lastVisitAt: v.checkInAt })),
    ];
    return res.json({ success: true, data });
  } catch (error) {
    return send(res, error);
  }
});

// ── Executive: check in at a lead, customer or prospect ─────────────────────────────
router.post('/me/visits/check-in', requirePermission('se.route.plan'), async (req, res) => {
  const clientRef = str(req.body?.clientRef || req.get('Idempotency-Key'), 100) || undefined;
  try {
    const visitType = String(req.body?.visitType || '');
    if (visitType === 'dealer') {
      return res.status(422).json({ success: false, message: 'Use /me/dealers/:id/visits/check-in for a registered dealer or retailer.' });
    }
    if (!['lead', 'prospect', 'customer'].includes(visitType)) {
      return res.status(422).json({ success: false, message: 'visitType must be lead, prospect or customer.' });
    }

    const open = await DealerVisit.findOne({ salesExecutive: req.user._id, status: 'checked_in' }).lean();
    if (open && clientRef && open.clientRef === clientRef) {
      const replay = await populateVisit(DealerVisit.findById(open._id)).lean();
      return res.json({ success: true, message: `Checked in at ${open.dealerName || 'the visit'}.`, data: fieldVisitView(replay) });
    }
    if (open) {
      return res.status(409).json({
        success: false,
        code: 'VISIT_IN_PROGRESS',
        message: `You are already checked in at ${open.dealerName || 'a visit'}. Check out first.`,
        data: fieldVisitView(open),
      });
    }

    const purpose = str(req.body?.purpose || 'sales', 40);
    if (!VISIT_PURPOSES.has(purpose)) return res.status(422).json({ success: false, message: 'A valid visit purpose is required.' });
    const location = normalizeLocation(req.body?.location);
    if (!location) return res.status(422).json({ success: false, message: 'A valid GPS location (lat, lng) is required to check in.' });

    let lead = null;
    let customer = null;
    let prospect;
    let displayName = '';
    let record = {};
    if (visitType === 'customer') {
      if (!mongoose.isValidObjectId(req.body?.customer)) return res.status(422).json({ success: false, message: 'Choose a customer.' });
      customer = await Customer.findOne({ _id: req.body.customer, status: 'active', ...visibleCustomerFilter(req.user._id) })
        .select('_id name companyName contactNumber billingAddress city pinCode').lean();
      if (!customer) return res.status(404).json({ success: false, message: 'Customer not found, or assigned to another executive.' });
      displayName = customer.companyName ? `${customer.name} (${customer.companyName})` : customer.name;
      record = { address: customer.billingAddress, city: customer.city, pinCode: customer.pinCode };
    } else if (visitType === 'lead') {
      if (!mongoose.isValidObjectId(req.body?.lead)) return res.status(422).json({ success: false, message: 'Choose a lead.' });
      lead = await Lead.findOne({
        _id: req.body.lead,
        branch: req.branchScope,
        $or: [{ assignedTo: req.user._id }, { createdBy: req.user._id }],
      }).select('_id name businessName phone address city pinCode').lean();
      if (!lead) return res.status(404).json({ success: false, message: 'Lead not found or not assigned to you.' });
      displayName = lead.businessName ? `${lead.name} (${lead.businessName})` : lead.name;
      record = lead;
    } else {
      const p = req.body?.prospect || {};
      prospect = {
        name: str(p.name, 120),
        businessName: str(p.businessName, 160),
        phone: str(p.phone, 20),
        address: str(p.address, 500),
        city: str(p.city, 120),
        pincode: cleanPincode(p.pincode),
      };
      if (!prospect.name && !prospect.businessName) {
        return res.status(422).json({ success: false, message: 'Enter the name of the person or business you are visiting.' });
      }
      if (p.pincode && !prospect.pincode) return res.status(422).json({ success: false, message: 'PIN code must be 6 digits.' });
      displayName = prospect.businessName || prospect.name;
      record = { address: prospect.address, city: prospect.city, pinCode: prospect.pincode };
    }

    const now = new Date();
    const [leg, place] = await Promise.all([
      legForCheckIn({ branch: req.branchScope, userId: req.user._id, location, at: now }),
      resolvePlace({ typed: { address: req.body?.placeAddress, pincode: req.body?.placePincode, city: req.body?.placeCity }, record, location }),
    ]);
    if (prospect) {
      if (!prospect.address) prospect.address = place.placeAddress;
      if (!prospect.pincode) prospect.pincode = place.placePincode;
      if (!prospect.city) prospect.city = place.placeCity;
    }
    const photo = typeof req.body?.photo === 'string' ? req.body.photo.trim().slice(0, 500) : '';

    const visit = await DealerVisit.create({
      branch: req.branchScope,
      visitType,
      partyType: visitType,
      ...(lead ? { lead: lead._id } : {}),
      ...(customer ? { customer: customer._id } : {}),
      ...(prospect ? { prospect } : {}),
      dealerName: displayName,
      salesExecutive: req.user._id,
      status: 'checked_in',
      purpose,
      checkInAt: now,
      checkInLocation: location,
      placeAddress: place.placeAddress,
      placePincode: place.placePincode,
      placeCity: place.placeCity,
      ...(photo ? { checkInPhoto: photo } : {}),
      leg,
      channel: 'web',
      ...(clientRef ? { clientRef } : {}),
      createdBy: req.user._id,
      transitions: [{ to: 'checked_in', at: now, by: req.user._id, byName: req.user.name || '' }],
    });
    const saved = await populateVisit(DealerVisit.findById(visit._id)).lean();
    return res.status(201).json({ success: true, message: `Checked in at ${displayName}.`, data: fieldVisitView(saved) });
  } catch (error) {
    if (error.code === 11000) {
      const open = await DealerVisit.findOne({ salesExecutive: req.user._id, status: 'checked_in' }).lean();
      if (open && clientRef && open.clientRef === clientRef) return res.json({ success: true, message: 'Checked in.', data: fieldVisitView(open) });
      return res.status(409).json({ success: false, code: 'VISIT_IN_PROGRESS', message: 'You are already checked in at another visit. Check out first.', ...(open ? { data: fieldVisitView(open) } : {}) });
    }
    return send(res, error);
  }
});

// ── Executive: visit details while checked in ───────────────────────────────────────
router.patch('/me/visits/:id/details', requirePermission('se.route.plan'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(422).json({ success: false, message: 'Invalid visit id.' });
    const visit = await DealerVisit.findOne({ _id: req.params.id, salesExecutive: req.user._id });
    if (!visit) return res.status(404).json({ success: false, message: 'Visit not found.' });
    // A completed visit can still have its outcome links filled in the same day (the order
    // is often confirmed an hour later); anything older is part of the record.
    const editable = visit.status === 'checked_in'
      || (visit.status === 'completed' && dayKeyOf(visit.checkInAt) === dayKeyOf());
    if (!editable) return res.status(409).json({ success: false, message: `This visit is ${visit.status} and can no longer be edited.` });
    if (req.body?.purpose && !VISIT_PURPOSES.has(String(req.body.purpose))) {
      return res.status(422).json({ success: false, message: 'A valid visit purpose is required.' });
    }
    await applyVisitDetails(visit, req.body || {}, { userId: req.user._id, branch: req.branchScope });
    await visit.save();
    const saved = await populateVisit(DealerVisit.findById(visit._id)).lean();
    return res.json({ success: true, message: 'Visit details saved.', data: fieldVisitView(saved) });
  } catch (error) {
    return send(res, error);
  }
});

// ── Executive: day / range / follow-ups / plan ──────────────────────────────────────
router.get('/me/day', requirePermission('sales.executive.app'), async (req, res) => {
  try {
    const data = await buildDay({
      branch: branchClause(req.branchScope),
      userId: req.user._id,
      day: dayParam(req.query.date),
      includeTrail: req.query.trail !== '0',
    });
    return res.json({ success: true, data: { ...data, geocoding: geocodeStatus() } });
  } catch (error) {
    return send(res, error);
  }
});

router.get('/me/range', requirePermission('sales.executive.app'), async (req, res) => {
  try {
    const to = dayParam(req.query.to);
    const from = dayParam(req.query.from || dayKeyOf(new Date(Date.now() - 6 * 86400000)));
    const [range, targets] = await Promise.all([
      buildRange({ branch: branchClause(req.branchScope), userId: req.user._id, from, to }),
      userHasPermission(req.user, 'se.targets.view')
        ? listMyTargetProgress({ branchId: req.branchScope, executiveId: req.user._id })
        : [],
    ]);
    return res.json({ success: true, data: { ...range, targets } });
  } catch (error) {
    return send(res, error);
  }
});

router.get('/me/follow-ups', requirePermission('sales.executive.app'), async (req, res) => {
  try {
    const days = Math.min(60, Math.max(0, Number.parseInt(req.query.days, 10) || 7));
    const until = dayWindow(dayKeyOf(new Date(Date.now() + days * 86400000))).end;
    const data = await followUps({ branch: branchClause(req.branchScope), userId: req.user._id, until });
    return res.json({ success: true, data });
  } catch (error) {
    return send(res, error);
  }
});

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

router.get('/me/plan', requirePermission('sales.executive.app'), async (req, res) => {
  try {
    const today = dayKeyOf();
    const { start, end } = dayWindow(today);
    const weekday = WEEKDAYS[new Date(`${today}T12:00:00Z`).getUTCDay()];
    // Routes that run today: daily routes, plus weekly ones set to today's weekday.
    const routes = await Route.find({
      assignedSE: req.user._id,
      status: 'active',
      $or: [{ visitFrequency: 'daily' }, { dayOfWeek: weekday }],
    }).select('name visitFrequency dayOfWeek citiesCovered').lean();
    const [routeDealers, visitedToday, scheduled, due] = await Promise.all([
      routes.length ? Dealer.find({ assignedSalesExecutive: req.user._id, assignedRoute: { $in: routes.map((r) => r._id) } })
        .select('businessName dealerCode mobile address city pinCode assignedRoute').sort({ businessName: 1 }).limit(200).lean() : [],
      DealerVisit.find({ salesExecutive: req.user._id, checkInAt: { $gte: start, $lte: end } }).select('dealer lead status').lean(),
      LeadVisit.find({ branch: req.branchScope, assignedTo: req.user._id, scheduledAt: { $gte: start, $lte: end }, status: { $in: ['scheduled', 'travelling', 'arrived', 'attending'] } })
        .populate('lead', 'leadNumber name businessName phone address city pinCode').sort({ scheduledAt: 1 }).lean(),
      followUps({ branch: branchClause(req.branchScope), userId: req.user._id, until: end }),
    ]);
    const visitedDealers = new Set(visitedToday.filter((v) => v.dealer).map((v) => String(v.dealer)));
    const visitedLeads = new Set(visitedToday.filter((v) => v.lead).map((v) => String(v.lead)));
    const routeName = new Map(routes.map((r) => [String(r._id), r.name]));
    return res.json({
      success: true,
      data: {
        day: today,
        routes,
        dealers: routeDealers.map((d) => ({ ...d, routeName: routeName.get(String(d.assignedRoute)) || '', visitedToday: visitedDealers.has(String(d._id)) })),
        scheduledLeadVisits: scheduled.map((v) => ({ ...v, visitedToday: v.lead ? visitedLeads.has(String(v.lead._id)) : false })),
        followUpsDue: due,
      },
    });
  } catch (error) {
    return send(res, error);
  }
});

router.get('/me/geocode', requirePermission('sales.executive.app'), async (req, res) => {
  try {
    const location = normalizeLocation({ lat: req.query.lat, lng: req.query.lng });
    if (!location) return res.status(422).json({ success: false, message: 'lat and lng are required.' });
    const detail = await reverseGeocodeDetail(location);
    return res.json({ success: true, data: { ...detail, pincode: cleanPincode(detail.pincode), enabled: geocodeStatus().enabled } });
  } catch (error) {
    return send(res, error);
  }
});

// ── Admin ───────────────────────────────────────────────────────────────────────────
router.get('/monitoring/executives', requireSeManager, async (req, res) => {
  try {
    const day = dayParam(req.query.date);
    const executives = await executivesInScope(req);
    const rows = await buildTeamDay({ branch: branchClause(req.branchScope), day, executives });
    const summary = rows.reduce((acc, r) => ({
      executives: acc.executives + 1,
      present: acc.present + (r.attendance?.punchIn ? 1 : 0),
      onVisit: acc.onVisit + (r.status === 'on_visit' ? 1 : 0),
      live: acc.live + (r.tracking === 'live' ? 1 : 0),
      visits: acc.visits + r.visits,
      km: Math.round((acc.km + r.km) * 100) / 100,
      leads: acc.leads + r.leads,
      quotations: acc.quotations + r.quotations,
      orders: acc.orders + r.orders,
      orderValue: Math.round((acc.orderValue + r.orderValue) * 100) / 100,
    }), { executives: 0, present: 0, onVisit: 0, live: 0, visits: 0, km: 0, leads: 0, quotations: 0, orders: 0, orderValue: 0 });
    return res.json({ success: true, data: { day, summary, rows } });
  } catch (error) {
    return send(res, error);
  }
});

router.get('/monitoring/executives/:id/day', requireSeManager, async (req, res) => {
  try {
    await assertExecutiveInScope(req, req.params.id);
    const data = await buildDay({ branch: branchClause(req.branchScope), userId: req.params.id, day: dayParam(req.query.date) });
    return res.json({ success: true, data });
  } catch (error) {
    return send(res, error);
  }
});

router.get('/monitoring/executives/:id/range', requireSeManager, async (req, res) => {
  try {
    await assertExecutiveInScope(req, req.params.id);
    const to = dayParam(req.query.to);
    const from = dayParam(req.query.from || dayKeyOf(new Date(Date.now() - 29 * 86400000)));
    const [range, targets] = await Promise.all([
      buildRange({ branch: branchClause(req.branchScope), userId: req.params.id, from, to }),
      listMyTargetProgress({ branchId: req.branchScope, executiveId: req.params.id }),
    ]);
    return res.json({ success: true, data: { ...range, targets } });
  } catch (error) {
    return send(res, error);
  }
});

// Every visit in a date range, newest first, with legs, places and outputs (admin table).
router.get('/monitoring/executives/:id/visits', requireSeManager, async (req, res) => {
  try {
    await assertExecutiveInScope(req, req.params.id);
    const to = dayParam(req.query.to);
    const from = dayParam(req.query.from || dayKeyOf(new Date(Date.now() - 6 * 86400000)));
    const start = dayWindow(from).start;
    const end = dayWindow(to).end;
    if (end < start) return res.status(422).json({ success: false, message: 'to must not be before from.' });
    const filter = { branch: branchClause(req.branchScope), salesExecutive: new mongoose.Types.ObjectId(req.params.id), checkInAt: { $gte: start, $lte: end } };
    if (['checked_in', 'completed', 'missed', 'cancelled'].includes(String(req.query.status))) filter.status = req.query.status;
    const rows = await populateVisit(DealerVisit.find(filter).sort({ checkInAt: -1 }).limit(1000)).lean();
    return res.json({ success: true, data: rows.map(fieldVisitView), from, to });
  } catch (error) {
    return send(res, error);
  }
});

router.get('/monitoring/executives/:id/profile', requireSeManager, async (req, res) => {
  try {
    await assertExecutiveInScope(req, req.params.id);
    const branch = branchClause(req.branchScope);
    const [user, employee] = await Promise.all([
      User.findById(req.params.id).select('name username email phone status role lastLogin createdAt defaultBranch').populate('defaultBranch', 'name').lean(),
      employeeForUser(req.params.id, null),
    ]);
    const [attendance, dealers, routes, expenses, collections, fu] = await Promise.all([
      employee ? Attendance.find({ branch, employee: employee._id }).sort({ date: -1 }).limit(31)
        .select('date status punchIn punchOut punchInLocation punchOutLocation punchInSelfie punchOutSelfie totalHours lateMinutes lateReason source').lean() : [],
      Dealer.find({ assignedSalesExecutive: req.params.id }).select('businessName dealerCode city mobile status').sort({ businessName: 1 }).limit(500).lean(),
      Route.find({ assignedSE: req.params.id, status: 'active' }).select('name visitFrequency dayOfWeek citiesCovered').lean(),
      employee ? Expense.find({ branch, employee: employee._id }).sort({ expenseDate: -1 }).limit(50)
        .select('expenseNumber category amount expenseDate description status billUpload photoUpload').lean() : [],
      Payment.find({ branch, isFieldCollection: true, collectedBy: req.params.id }).sort({ paymentDate: -1 }).limit(50)
        .select('paymentNumber paymentDate partyName amount paymentMode status receiptImage').lean(),
      followUps({ branch, userId: req.params.id, until: dayWindow(dayKeyOf(new Date(Date.now() + 14 * 86400000))).end }),
    ]);
    return res.json({ success: true, data: { user, employee, attendance, dealers, routes, expenses, collections, followUps: fu } });
  } catch (error) {
    return send(res, error);
  }
});

export default router;
