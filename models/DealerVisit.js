import mongoose from 'mongoose';

/**
 * DealerVisit — a field visit an executive makes to an assigned dealer.
 * Lifecycle: checked_in -> completed (or cancelled). Mirrors the LeadVisit
 * pattern but scoped to dealers and their route-execution workflow (SOW 18.2).
 */
const locationSchema = new mongoose.Schema({
  address: { type: String, trim: true, default: '' },
  lat: { type: Number, min: -90, max: 90 },
  lng: { type: Number, min: -180, max: 180 },
  // Set when the device reports the fix came from a mock provider. Evidence, not proof.
  mocked: { type: Boolean, default: false },
  accuracy: { type: Number },
}, { _id: false });

/**
 * The leg travelled to reach this visit: from the previous visit of the same day, or from
 * the day's punch-in for the first one. Straight-line (haversine) distance between the two
 * GPS fixes, so it is a lower bound on the road distance, never an overstatement.
 */
const legSchema = new mongoose.Schema({
  fromType: { type: String, enum: ['punch_in', 'visit', 'none'], default: 'none' },
  fromVisit: { type: mongoose.Schema.Types.ObjectId, ref: 'DealerVisit' },
  fromLabel: { type: String, trim: true, default: '' },
  fromAt: Date,
  fromLat: Number,
  fromLng: Number,
  distanceKm: { type: Number, min: 0 },
}, { _id: false });

// Who was visited when it was not a registered dealer.
const prospectSchema = new mongoose.Schema({
  name: { type: String, trim: true, default: '' },
  businessName: { type: String, trim: true, default: '' },
  phone: { type: String, trim: true, default: '' },
  address: { type: String, trim: true, default: '' },
  city: { type: String, trim: true, default: '' },
  pincode: { type: String, trim: true, default: '' },
}, { _id: false });

// ── Structured visit report ─────────────────────────────────────────────────────────
// Every value list is exported from services/fieldVisitService.js (VISIT_FORM_OPTIONS)
// and served by GET /sales-executive/me/visits/form-options, so the web form and the
// mobile app always offer the same choices. All fields are optional: older clients that
// never send `report` keep working unchanged.
const contactSchema = new mongoose.Schema({
  name: { type: String, trim: true, default: '' },
  phone: { type: String, trim: true, default: '' },
  designation: { type: String, trim: true, default: '' },
}, { _id: false });

const productLineSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
  name: { type: String, trim: true, default: '' },
  quantity: { type: Number, min: 0 },
  unit: { type: String, trim: true, default: 'box' },
  remarks: { type: String, trim: true, default: '' },
}, { _id: false });

const competitorSchema = new mongoose.Schema({
  brand: { type: String, trim: true, default: '' },
  product: { type: String, trim: true, default: '' },
  price: { type: Number, min: 0 },
  priceUnit: { type: String, trim: true, default: 'sqft' },
  scheme: { type: String, trim: true, default: '' },
  remarks: { type: String, trim: true, default: '' },
}, { _id: false });

const reportSchema = new mongoose.Schema({
  contact: { type: contactSchema, default: undefined },
  outcomeCode: { type: String, trim: true, default: '' },
  products: { type: [productLineSchema], default: undefined },
  competitors: { type: [competitorSchema], default: undefined },
  stock: { type: [productLineSchema], default: undefined },
  display: {
    type: new mongoose.Schema({
      given: [{ type: String, trim: true }],
      needed: [{ type: String, trim: true }],
      remarks: { type: String, trim: true, default: '' },
    }, { _id: false }),
    default: undefined,
  },
  feedback: {
    type: new mongoose.Schema({
      type: { type: String, trim: true, default: '' },
      category: { type: String, trim: true, default: '' },
      text: { type: String, trim: true, default: '' },
    }, { _id: false }),
    default: undefined,
  },
  payment: {
    type: new mongoose.Schema({
      amount: { type: Number, min: 0 },
      promisedDate: Date,
      mode: { type: String, trim: true, default: '' },
      remarks: { type: String, trim: true, default: '' },
    }, { _id: false }),
    default: undefined,
  },
  site: {
    type: new mongoose.Schema({
      name: { type: String, trim: true, default: '' },
      address: { type: String, trim: true, default: '' },
      stage: { type: String, trim: true, default: '' },
      builder: { type: String, trim: true, default: '' },
      architect: { type: String, trim: true, default: '' },
      contractor: { type: String, trim: true, default: '' },
      areaSqft: { type: Number, min: 0 },
      expectedPurchaseDate: Date,
    }, { _id: false }),
    default: undefined,
  },
  nextAction: {
    type: new mongoose.Schema({
      type: { type: String, trim: true, default: '' },
      dueAt: Date,
      notes: { type: String, trim: true, default: '' },
    }, { _id: false }),
    default: undefined,
  },
}, { _id: false });

const photoSchema = new mongoose.Schema({
  url: { type: String, trim: true, required: true },
  category: { type: String, trim: true, default: 'other' },
  caption: { type: String, trim: true, default: '' },
  takenAt: { type: Date, default: Date.now },
}, { _id: false });

const transitionSchema = new mongoose.Schema({
  from: String,
  to: { type: String, required: true },
  at: { type: Date, default: Date.now },
  by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  byName: String,
  remarks: String,
}, { _id: false });

const dealerVisitSchema = new mongoose.Schema(
  {
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', required: true, index: true },
    // What was visited. Every visit written before this field existed is a dealer visit,
    // so a missing value means 'dealer' everywhere it is read.
    visitType: { type: String, enum: ['dealer', 'lead', 'prospect', 'customer'], default: 'dealer' },
    // Business category of who was met, as the executive picked it. A retailer is a Dealer
    // record (Dealer Master, dealer type "Retailer"), so it stays visitType 'dealer' and
    // keeps every dealer rule (assignment, outstanding, tracking context); this field only
    // labels it. Missing on old visits: read it as the visitType.
    partyType: { type: String, enum: ['dealer', 'retailer', 'customer', 'lead', 'prospect'] },
    customer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: function requiredForCustomerVisits() { return this.visitType === 'customer'; },
    },
    dealer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Dealer',
      required: function requiredForDealerVisits() { return !this.visitType || this.visitType === 'dealer'; },
    },
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
    prospect: { type: prospectSchema, default: undefined },
    // Where the visit took place, as a postal address (from the dealer/lead record, the
    // executive, or reverse geocoding). The GPS fix itself is in checkInLocation.
    placeAddress: { type: String, trim: true, default: '' },
    placePincode: { type: String, trim: true, default: '' },
    placeCity: { type: String, trim: true, default: '' },
    dealerName: { type: String, default: '' },
    salesExecutive: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

    status: {
      type: String,
      // `missed` covers SOW 18.2 "Missed visit reason": the dealer was on the day's
      // route but the visit never happened, so there is no check-in to complete. Without
      // it the only way to close such a visit was `cancelled`, which loses the reason.
      enum: ['checked_in', 'completed', 'cancelled', 'missed'],
      default: 'checked_in',
    },

    // Purpose of the visit (order collection, follow-up, complaint, etc.)
    purpose: {
      type: String,
      enum: ['sales', 'collection', 'follow_up', 'complaint', 'relationship', 'new_business', 'other'],
      default: 'sales',
    },

    checkInAt: { type: Date, default: Date.now },
    checkOutAt: Date,
    cancelledAt: Date,
    checkInLocation: { type: locationSchema, default: () => ({}) },
    checkOutLocation: { type: locationSchema, default: () => ({}) },

    durationMinutes: { type: Number, default: 0 },
    notes: { type: String, trim: true, default: '' },
    outcome: { type: String, trim: true, default: '' },
    nextFollowUpDate: Date,
    attachments: [{ type: String, trim: true }],
    // Photo / selfie taken at check-in as proof of presence (URL from /me/uploads).
    checkInPhoto: { type: String, trim: true, default: '' },
    leg: { type: legSchema, default: undefined },
    // -- Visit details --------------------------------------------------------
    productsDiscussed: [{ type: String, trim: true }],
    requirement: { type: String, trim: true, default: '' },
    enquiry: { type: String, trim: true, default: '' },
    // Records this visit produced. Links only: the lead, quotation and order are created
    // through their own modules and keep their own rules.
    generatedLead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
    quotation: { type: mongoose.Schema.Types.ObjectId, ref: 'Quotation' },
    salesOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'SalesOrder' },
    orderReceived: { type: Boolean, default: false },
    orderValue: { type: Number, min: 0 },
    // Structured report (contact, outcome, products, competitors, stock, display material,
    // feedback, payment promise, site, next action) and categorised photos.
    report: { type: reportSchema, default: undefined },
    photos: { type: [photoSchema], default: undefined },
    // Which client wrote the check-in ('app' when absent), and a client-generated key so a
    // retried check-in after a network drop returns the same visit instead of a 409.
    channel: { type: String, enum: ['app', 'web'], default: 'app' },
    clientRef: { type: String, trim: true },

    // SOW 18.2 "Dealer visit checklist" — the manager defines the steps, the executive
    // ticks them off. Stored as a snapshot rather than a reference to a template, so a
    // later change to the template cannot rewrite what was actually done on the day.
    checklist: [
      {
        _id: false,
        label: { type: String, trim: true },
        done: { type: Boolean, default: false },
      },
    ],

    // SOW 18.2 "Missed visit reason" — only meaningful when status is `missed`.
    missedReason: { type: String, trim: true, default: '' },
    missedAt: Date,

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    transitions: { type: [transitionSchema], default: [] },
  },
  { timestamps: true }
);

dealerVisitSchema.index({ branch: 1, salesExecutive: 1, status: 1 });
dealerVisitSchema.index({ branch: 1, dealer: 1, checkInAt: -1 });
dealerVisitSchema.index({ customer: 1, checkInAt: -1 }, { sparse: true });
dealerVisitSchema.index({ salesExecutive: 1, checkInAt: -1 });
dealerVisitSchema.index({ salesExecutive: 1, clientRef: 1 }, { sparse: true });
dealerVisitSchema.index({ salesExecutive: 1, nextFollowUpDate: 1 }, { sparse: true });
// Enforce at most one open (checked_in) visit per executive, even under
// concurrent check-ins. The route layer catches the resulting E11000 as a 409.
dealerVisitSchema.index(
  { salesExecutive: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'checked_in' } },
);

export default mongoose.model('DealerVisit', dealerVisitSchema);
