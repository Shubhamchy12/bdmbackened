/**
 * Shared rules for writing visit details, used by both the existing check-out route and
 * the web field routes so a visit saved from the app or the web is validated the same way.
 */
import mongoose from 'mongoose';
import Lead from '../models/Lead.js';
import Quotation from '../models/Quotation.js';
import SalesOrder from '../models/SalesOrder.js';
import { reverseGeocodeDetail } from './geoService.js';

const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
const str = (value, max = 2000) => String(value ?? '').trim().slice(0, max);
const PINCODE = /^[1-9]\d{5}$/;

export const VISIT_TYPES = ['dealer', 'lead', 'prospect', 'customer'];

// ── Structured visit report: the single source of the form's choices ────────────────
// Served as-is by GET /sales-executive/me/visits/form-options so the web form and the
// mobile app offer exactly the same values, and validated here on every save.
const opt = (value, label) => ({ value, label });
export const VISIT_FORM_OPTIONS = {
  partyTypes: [opt('dealer', 'Dealer'), opt('retailer', 'Retailer'), opt('customer', 'Customer'), opt('lead', 'Lead'), opt('prospect', 'New prospect')],
  outcomeCodes: [
    opt('order_taken', 'Order taken'), opt('quotation_given', 'Quotation given'), opt('follow_up', 'Follow-up needed'),
    opt('payment_collected', 'Payment collected'), opt('sample_requested', 'Sample requested'),
    opt('not_interested', 'Not interested'), opt('not_available', 'Person not available'), opt('other', 'Other'),
  ],
  quantityUnits: [opt('box', 'Box'), opt('sqft', 'Sq ft'), opt('sqm', 'Sq m'), opt('piece', 'Piece'), opt('pallet', 'Pallet')],
  priceUnits: [opt('sqft', 'per sq ft'), opt('box', 'per box'), opt('piece', 'per piece')],
  displayMaterials: [
    opt('display_board', 'Display board'), opt('sample_tiles', 'Sample tiles'), opt('catalogue', 'Catalogue'),
    opt('brochure', 'Brochure'), opt('banner', 'Banner / flex'), opt('standee', 'Standee'), opt('shade_card', 'Shade card'),
    opt('rack', 'Display rack'), opt('other', 'Other'),
  ],
  feedbackTypes: [opt('feedback', 'Feedback'), opt('complaint', 'Complaint'), opt('suggestion', 'Suggestion')],
  feedbackCategories: [
    opt('quality', 'Product quality'), opt('pricing', 'Pricing'), opt('delivery', 'Delivery'), opt('availability', 'Stock availability'),
    opt('breakage', 'Breakage / damage'), opt('service', 'Service'), opt('scheme', 'Scheme / incentive'), opt('other', 'Other'),
  ],
  paymentModes: [opt('cash', 'Cash'), opt('cheque', 'Cheque'), opt('upi', 'UPI'), opt('neft', 'NEFT / RTGS'), opt('other', 'Other')],
  siteStages: [
    opt('planning', 'Planning'), opt('foundation', 'Foundation'), opt('structure', 'Structure'), opt('plastering', 'Plastering'),
    opt('flooring', 'Flooring stage'), opt('finishing', 'Finishing'), opt('completed', 'Completed'),
  ],
  nextActionTypes: [
    opt('visit', 'Visit again'), opt('call', 'Call'), opt('send_quotation', 'Send quotation'), opt('send_sample', 'Send sample'),
    opt('collect_payment', 'Collect payment'), opt('arrange_delivery', 'Arrange delivery'), opt('none', 'No action'),
  ],
  photoCategories: [
    opt('shop_front', 'Shop front'), opt('display', 'Display'), opt('stock', 'Stock'), opt('site', 'Site'),
    opt('competitor', 'Competitor product'), opt('other', 'Other'),
  ],
};
const allowed = (list) => new Set(VISIT_FORM_OPTIONS[list].map((o) => o.value));
const ALLOWED = Object.fromEntries(Object.keys(VISIT_FORM_OPTIONS).map((k) => [k, allowed(k)]));
const LIMITS = { products: 50, competitors: 20, stock: 50, photos: 20, display: 20 };

/** "560 066" -> "560066"; anything that is not a 6-digit Indian PIN becomes ''. */
export const cleanPincode = (value) => {
  const digits = String(value ?? '').replace(/\s+/g, '');
  return PINCODE.test(digits) ? digits : '';
};

/** Last 6-digit PIN in a free-text address. */
export const pincodeIn = (text) => {
  const found = String(text || '').match(/(?<!\d)[1-9]\d{5}(?!\d)/g);
  return found ? found[found.length - 1] : '';
};

/**
 * Postal place of a visit: what the executive typed wins, then the dealer/lead record,
 * then reverse geocoding of the check-in fix (only when a provider is configured).
 */
export async function resolvePlace({ typed = {}, record = {}, location }) {
  let address = str(typed.address, 500) || str(record.address, 500);
  let pincode = cleanPincode(typed.pincode) || cleanPincode(record.pinCode || record.pincode) || pincodeIn(address);
  let city = str(typed.city, 120) || str(record.city, 120);
  let geocoded = false;
  if ((!address || !pincode) && location) {
    const detail = await reverseGeocodeDetail(location);
    if (detail.address) {
      geocoded = true;
      if (!address) address = detail.address;
      if (!pincode) pincode = cleanPincode(detail.pincode);
      if (!city) city = detail.city;
    }
  }
  if (record.address && record.city && !address.toLowerCase().includes(String(record.city).toLowerCase())) {
    address = [address, record.city].filter(Boolean).join(', ');
  }
  return { placeAddress: address, placePincode: pincode, placeCity: city, geocoded };
}

// ── Report sanitising ─────────────────────────────────────────────────────────────
const choice = (value, list, label) => {
  const v = str(value, 40);
  if (!v) return '';
  if (!ALLOWED[list].has(v)) throw fail(422, `${label} "${v}" is not a valid choice.`, 'INVALID_CHOICE');
  return v;
};
const amount = (value, label) => {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw fail(422, `${label} must be 0 or more.`);
  return Math.round(n * 100) / 100;
};
const dateOrUndef = (value, label) => {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw fail(422, `${label} is not a valid date.`);
  return d;
};
const listOf = (value, key, label) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail(422, `${label} must be a list.`);
  if (value.length > LIMITS[key]) throw fail(422, `${label}: at most ${LIMITS[key]} rows.`);
  return value;
};
const productLines = (value, label) => listOf(value, label === 'Stock' ? 'stock' : 'products', label)
  .map((row, i) => {
    const r = row || {};
    const product = r.product && mongoose.isValidObjectId(r.product) ? new mongoose.Types.ObjectId(String(r.product)) : undefined;
    const name = str(r.name, 200);
    if (!product && !name) return null; // empty row in the form: skip, do not fail
    return {
      ...(product ? { product } : {}),
      name,
      quantity: amount(r.quantity, `${label} row ${i + 1} quantity`),
      unit: choice(r.unit || 'box', 'quantityUnits', `${label} unit`) || 'box',
      remarks: str(r.remarks, 300),
    };
  })
  .filter(Boolean);

/**
 * Merge `report` into the visit. Each top-level key present in the input replaces that
 * section; sections not sent are left as they are, so the mobile app can save one block
 * at a time. Send `null` for a section to clear it.
 */
export function applyReport(visit, input) {
  if (input === null) { visit.report = undefined; return; }
  if (typeof input !== 'object' || Array.isArray(input)) throw fail(422, 'report must be an object.');
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const current = visit.report?.toObject ? visit.report.toObject() : { ...(visit.report || {}) };
  const next = { ...current };
  const section = (k, build) => { if (has(k)) next[k] = input[k] === null ? undefined : build(input[k] || {}); };

  section('contact', (c) => ({ name: str(c.name, 120), phone: str(c.phone, 20), designation: str(c.designation, 80) }));
  if (has('outcomeCode')) next.outcomeCode = choice(input.outcomeCode, 'outcomeCodes', 'Outcome');
  if (has('products')) next.products = input.products === null ? undefined : productLines(input.products, 'Products');
  if (has('stock')) next.stock = input.stock === null ? undefined : productLines(input.stock, 'Stock');
  if (has('competitors')) {
    next.competitors = input.competitors === null ? undefined : listOf(input.competitors, 'competitors', 'Competitors')
      .map((row, i) => {
        const r = row || {};
        const brand = str(r.brand, 120);
        if (!brand && !str(r.product)) return null;
        return {
          brand,
          product: str(r.product, 200),
          price: amount(r.price, `Competitor row ${i + 1} price`),
          priceUnit: choice(r.priceUnit || 'sqft', 'priceUnits', 'Competitor price unit') || 'sqft',
          scheme: str(r.scheme, 300),
          remarks: str(r.remarks, 300),
        };
      })
      .filter(Boolean);
  }
  section('display', (d) => {
    const pick = (list, label) => [...new Set(listOf(list, 'display', label).map((v) => choice(v, 'displayMaterials', label)).filter(Boolean))];
    return { given: pick(d.given, 'Display material given'), needed: pick(d.needed, 'Display material needed'), remarks: str(d.remarks, 500) };
  });
  section('feedback', (f) => ({
    type: choice(f.type, 'feedbackTypes', 'Feedback type'),
    category: choice(f.category, 'feedbackCategories', 'Feedback category'),
    text: str(f.text, 2000),
  }));
  section('payment', (p) => ({
    amount: amount(p.amount, 'Payment promised'),
    promisedDate: dateOrUndef(p.promisedDate, 'Payment date'),
    mode: choice(p.mode, 'paymentModes', 'Payment mode'),
    remarks: str(p.remarks, 500),
  }));
  section('site', (s) => ({
    name: str(s.name, 200),
    address: str(s.address, 500),
    stage: choice(s.stage, 'siteStages', 'Site stage'),
    builder: str(s.builder, 160),
    architect: str(s.architect, 160),
    contractor: str(s.contractor, 160),
    areaSqft: amount(s.areaSqft, 'Site area'),
    expectedPurchaseDate: dateOrUndef(s.expectedPurchaseDate, 'Expected purchase date'),
  }));
  section('nextAction', (n) => ({
    type: choice(n.type, 'nextActionTypes', 'Next action'),
    dueAt: dateOrUndef(n.dueAt, 'Next action date'),
    notes: str(n.notes, 1000),
  }));
  visit.report = next;
}

/** Replace the visit's categorised photos; mirrors the URLs into `attachments` for older readers. */
export function applyPhotos(visit, input) {
  const rows = listOf(input, 'photos', 'Photos').map((row) => {
    const r = typeof row === 'string' ? { url: row } : (row || {});
    const url = str(r.url, 500);
    if (!url) return null;
    if (!/\/uploads\/se\/[A-Za-z0-9._-]+$/.test(url)) throw fail(422, 'Photos must be taken in the app.', 'PHOTO_INVALID');
    return { url, category: choice(r.category || 'other', 'photoCategories', 'Photo type') || 'other', caption: str(r.caption, 200), takenAt: dateOrUndef(r.takenAt, 'Photo time') || new Date() };
  }).filter(Boolean);
  visit.photos = rows;
  const urls = new Set([...(visit.attachments || []), ...rows.map((p) => p.url)]);
  visit.attachments = [...urls].slice(0, 25);
}

/**
 * Apply the optional detail fields from a request body to a DealerVisit document.
 * Only fields present in the body are touched, so a partial save never clears others.
 * Linked records must belong to this executive and branch.
 */
export async function applyVisitDetails(visit, body = {}, { userId, branch }) {
  const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
  if (has('productsDiscussed')) {
    const list = Array.isArray(body.productsDiscussed) ? body.productsDiscussed : String(body.productsDiscussed || '').split(',');
    visit.productsDiscussed = [...new Set(list.map((p) => str(p, 200)).filter(Boolean))].slice(0, 50);
  }
  if (has('requirement')) visit.requirement = str(body.requirement);
  if (has('enquiry')) visit.enquiry = str(body.enquiry);
  if (has('notes')) visit.notes = str(body.notes, 4000);
  if (has('remarks') && !has('notes')) visit.notes = str(body.remarks, 4000);
  if (has('outcome')) visit.outcome = str(body.outcome, 1000);
  if (has('purpose') && body.purpose) visit.purpose = str(body.purpose, 40);
  if (has('orderReceived')) visit.orderReceived = body.orderReceived === true;
  if (has('orderValue')) {
    if (body.orderValue === null || body.orderValue === '') visit.orderValue = undefined;
    else {
      const value = Number(body.orderValue);
      if (!Number.isFinite(value) || value < 0) throw fail(422, 'Order value must be 0 or more.');
      visit.orderValue = Math.round(value * 100) / 100;
    }
  }
  if (has('nextFollowUpDate')) {
    if (!body.nextFollowUpDate) visit.nextFollowUpDate = undefined;
    else {
      const date = new Date(body.nextFollowUpDate);
      if (Number.isNaN(date.getTime())) throw fail(422, 'nextFollowUpDate is invalid.');
      visit.nextFollowUpDate = date;
    }
  }

  if (has('report')) applyReport(visit, body.report);
  if (has('photos')) applyPhotos(visit, body.photos);
  // An "order taken" outcome is an order received, unless the caller says otherwise.
  if (visit.report?.outcomeCode === 'order_taken' && !has('orderReceived')) visit.orderReceived = true;
  // The next action date drives the existing follow-up lists, which read nextFollowUpDate.
  // Only when this save sent a next action, and never over an explicit follow-up date.
  const nextActionSent = has('report') && body.report && Object.prototype.hasOwnProperty.call(body.report, 'nextAction');
  if (nextActionSent && !has('nextFollowUpDate') && visit.report?.nextAction?.dueAt) visit.nextFollowUpDate = visit.report.nextAction.dueAt;

  const user = new mongoose.Types.ObjectId(String(userId));
  const link = async (key, Model, ownership, label) => {
    if (!has(key)) return;
    const id = body[key];
    if (!id) { visit[key] = undefined; return; }
    if (!mongoose.isValidObjectId(id)) throw fail(422, `${label} is invalid.`);
    const doc = await Model.findOne({ _id: id, branch, ...ownership(user) }).select('_id').lean();
    if (!doc) throw fail(404, `${label} not found, or it was not created by you.`);
    visit[key] = doc._id;
  };
  await link('generatedLead', Lead, (u) => ({ $or: [{ createdBy: u }, { assignedTo: u }] }), 'Lead');
  await link('quotation', Quotation, (u) => ({ createdBy: u }), 'Quotation');
  await link('salesOrder', SalesOrder, (u) => ({ $or: [{ salesExecutive: u }, { createdBy: u }] }), 'Order');
  if (visit.salesOrder) visit.orderReceived = true;
  return visit;
}
