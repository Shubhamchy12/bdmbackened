import Customer from '../models/Customer.js';
import Lead from '../models/Lead.js';
import Quotation from '../models/Quotation.js';
import { mobileVariants, parseMobile } from '../utils/dealerLookup.js';

// A walk-in / retail customer who accepts a quotation becomes a Customer Master
// record, so Accounts → Customer Management, Customer 360 and invoices all find them.
// Dealer quotations are skipped: dealers live in Dealer Master.
const CUSTOMER_TYPES = new Set(['retail', 'builder', 'architect', 'contractor', 'interior_designer', 'other']);
const LEAD_SOURCE = {
  walk_in: 'walk_in', referral: 'referral', online_enquiry: 'online', phone_enquiry: 'phone', whatsapp: 'whatsapp',
  google_ads: 'google_ads', facebook: 'facebook', exhibition: 'exhibition', architect_referral: 'architect_referral',
};

const nextCustomerCode = async (prefix, offset) => {
  const count = await Customer.countDocuments();
  return `${prefix}-${String(count + 1 + offset).padStart(5, '0')}`;
};

// Customer has no unique index on the mobile number, so two requests for the same
// number at the same moment (an accept and an import, or a double click) could both
// see "not found" and create two records. Requests for one number run one at a time.
const inFlight = new Map();
const oncePerMobile = (mobile, task) => {
  const previous = inFlight.get(mobile) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  inFlight.set(mobile, next);
  next.finally(() => { if (inFlight.get(mobile) === next) inFlight.delete(mobile); }).catch(() => {});
  return next;
};

/** Returns { customer, created } or null when the quotation has no usable customer. */
export async function ensureCustomerFromQuotation(quotation, actorId) {
  const mobile = parseMobile(quotation?.customerPhone);
  if (!mobile) return null;
  return oncePerMobile(mobile, () => createIfMissing(quotation, actorId));
}

async function createIfMissing(quotation, actorId) {
  if (!quotation || quotation.dealer) return null;
  const mobile = parseMobile(quotation.customerPhone);
  const name = String(quotation.customerName || '').trim();
  if (!mobile || !name) return null;

  const variants = mobileVariants(mobile);
  const existing = await Customer.findOne({ $or: [{ contactNumber: { $in: variants } }, { whatsappNumber: { $in: variants } }] });
  if (existing) return { customer: existing, created: false };

  const lead = quotation.lead ? await Lead.findById(quotation.lead).select('city state pinCode address email customerType businessName assignedTo').lean() : null;
  const customerType = CUSTOMER_TYPES.has(quotation.customerType) ? quotation.customerType : 'retail';
  const prefix = { retail: 'RC', builder: 'BC', architect: 'AC', contractor: 'CC' }[customerType] || 'CU';
  const base = {
    name,
    contactNumber: mobile,
    whatsappNumber: mobile,
    useContactAsWhatsapp: true,
    email: String(quotation.customerEmail || lead?.email || '').trim().toLowerCase(),
    customerType,
    companyName: lead?.businessName || '',
    billingAddress: String(quotation.customerAddress || lead?.address || '').trim(),
    deliveryAddress: String(quotation.deliveryLocation?.text || quotation.customerAddress || '').trim(),
    city: lead?.city || '',
    state: lead?.state || '',
    pinCode: quotation.deliveryPincode || lead?.pinCode || '',
    source: LEAD_SOURCE[lead?.customerType] || 'walk_in',
    assignedSalesExecutive: lead?.assignedTo || quotation.createdBy || undefined,
    createdBy: actorId || quotation.createdBy || undefined,
  };
  // Codes are count based (same as POST /customers); step past a clash.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const customer = await Customer.create({ ...base, customerCode: await nextCustomerCode(prefix, attempt) });
      return { customer, created: true };
    } catch (error) {
      if (error.code !== 11000 || attempt === 4) throw error;
    }
  }
  return null;
}

/** Creates customers for every accepted / converted walk-in quotation (optionally one branch). */
let runningSync = null;
export function syncCustomersFromQuotations(options = {}) {
  // A second import while one is running waits for it instead of starting another.
  if (!runningSync) runningSync = runSync(options).finally(() => { runningSync = null; });
  return runningSync;
}

async function runSync({ branch, actorId } = {}) {
  const quotations = await Quotation.find({
    ...(branch ? { branch } : {}),
    status: { $in: ['accepted', 'converted'] },
    dealer: null,
    customerPhone: { $nin: [null, ''] },
  }).select('customerName customerPhone customerEmail customerAddress customerType deliveryLocation deliveryPincode lead createdBy dealer').lean();
  let created = 0;
  let existing = 0;
  let skipped = 0;
  for (const quotation of quotations) {
    try {
      const result = await ensureCustomerFromQuotation(quotation, actorId);
      if (!result) skipped += 1;
      else if (result.created) created += 1;
      else existing += 1;
    } catch (error) {
      skipped += 1;
      console.error('[customers] sync from quotation failed:', error.message);
    }
  }
  return { checked: quotations.length, created, existing, skipped };
}
