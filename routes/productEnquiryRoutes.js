import { Router } from 'express';
import mongoose from 'mongoose';
import ProductEnquiry, { ENQUIRY_STATUSES, REPLY_AVAILABILITY, REPLY_PRICE_UNITS } from '../models/ProductEnquiry.js';
import Stock from '../models/Stock.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import AppSetting from '../models/AppSetting.js';
import { protect, requireAnyPermission } from '../middleware/auth.js';
import { requireBranch, branchFilter } from '../utils/branchScope.js';
import createNotificationEvent from '../services/notificationService.js';
import { findFinanceUsers } from '../services/cashHandoverService.js';

/*
 * Product enquiries: a Sales Executive asks accounts to share a product's details.
 *
 *   SE         POST  /            { productId, quantity?, sqft?, leadId?, quotationId?, customerName?, note? }
 *   SE         GET   /mine        own enquiries and their status
 *   Accounts   GET   /            list (status, dateFrom, dateTo, requestedBy, search, page, limit)
 *   Accounts   PATCH /:id/sent    mark as sent on WhatsApp
 *   Accounts   PATCH /:id/close   close without sending
 *
 * The product snapshot is built here from the Product document; nothing from the client is trusted.
 */
const router = Router();
router.use(protect);
router.use(requireBranch);

const DUPLICATE_WINDOW_MS = 30 * 60 * 1000;
const MANAGE = ['product.enquiry.manage', 'finance.management'];
// Enquiries are sent from a quotation, so anyone who can build quotations may send one.
// Users saved with a custom permission list before product.enquiry.create existed lack it.
const CREATE = ['product.enquiry.create', 'quotation.management'];

const fail = (status, message) => Object.assign(new Error(message), { status });
const sendError = (res, error) => {
  const status = error.status || (error.name === 'CastError' ? 422 : 500);
  res.status(status).json({
    success: false,
    message: error.name === 'CastError' ? 'Invalid identifier.' : error.message,
    ...(error.extra || {}),
  });
};
const parseId = (value, label = 'id') => {
  if (!mongoose.isValidObjectId(value)) throw fail(422, `Invalid ${label}.`);
  return value;
};
const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
};
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const apiOrigin = (req) => {
  const configured = String(process.env.PUBLIC_API_URL || process.env.BACKEND_URL || '').replace(/\/+$/, '');
  if (configured) return configured;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
};
const absoluteUrl = (req, value) => {
  const url = String(value || '').trim();
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  return `${apiOrigin(req)}/${url.replace(/^\/+/, '')}`;
};

// The public website is a separate app. A "Know More" link is built only when STOREFRONT_URL is set.
const knowMoreUrl = (product) => {
  const base = String(process.env.STOREFRONT_URL || '').replace(/\/+$/, '');
  return base ? `${base}/product/${product._id}` : '';
};

const buildSnapshot = (req, product) => ({
  name: product.itemName || '',
  code: product.productCode || '',
  colour: product.colour || '',
  dimension: product.tileSize || product.itemAttributes?.size || product.itemAttributes?.dimension || '',
  finish: product.finish || '',
  brand: product.brand?.name || '',
  features: String(product.description || '').trim().slice(0, 500),
  mrp: Number(product.mrp) || 0,
  imageUrl: absoluteUrl(req, (product.images || [])[0]),
  knowMoreUrl: knowMoreUrl(product),
  unit: product.unit || '',
  pcsPerBox: Number(product.piecesPerBox) || 0,
  sqftPerBox: Number(product.sqftPerBox) || 0,
});

const populateView = (q) => q
  .populate('requestedBy', 'name email phone')
  .populate('sentBy', 'name')
  .populate('closedBy', 'name')
  .populate('reply.repliedBy', 'name');

// Accounts' reply, checked field by field. Returns the reply object or throws 422.
// Accounts answers availability, a delivery date and a note. Price and quantity are
// not accounts' to change: any price / availableQty / priceUnit sent is ignored, and
// the reply carries the quotation's price and the asked quantity (set by the route).
const REPLY_CHOICES = REPLY_AVAILABILITY.filter((value) => value !== 'partial'); // partial needs a different qty
export const validateReply = (body = {}) => {
  const availability = String(body.availability || '');
  if (!REPLY_CHOICES.includes(availability)) throw fail(422, 'Choose whether the product is available.');
  const reply = { availability, note: String(body.note || '').trim().slice(0, 500) };
  if (body.deliveryDate !== undefined && body.deliveryDate !== null && body.deliveryDate !== '') {
    const date = new Date(body.deliveryDate);
    if (Number.isNaN(date.getTime())) throw fail(422, 'Delivery date is not a valid date.');
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const latest = new Date(today); latest.setFullYear(latest.getFullYear() + 1);
    if (date < today) throw fail(422, 'Delivery date cannot be in the past.');
    if (date > latest) throw fail(422, 'Delivery date must be within one year.');
    reply.deliveryDate = date;
  }
  return reply;
};

// POST /
router.post('/', requireAnyPermission(...CREATE), async (req, res) => {
  try {
    const body = req.body || {};
    const productId = parseId(body.productId, 'product');
    const product = await Product.findById(productId).populate('brand', 'name').lean();
    if (!product) throw fail(404, 'Product not found.');

    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
    const duplicate = await ProductEnquiry.findOne({
      requestedBy: req.user._id, product: productId, status: 'open', createdAt: { $gte: since },
    }).select('_id createdAt').lean();
    if (duplicate) {
      throw Object.assign(fail(409, 'Already sent'), { extra: { duplicate: true, enquiryId: duplicate._id } });
    }

    let customerName = String(body.customerName || '').trim().slice(0, 120);
    let lead;
    if (body.leadId) {
      lead = parseId(body.leadId, 'lead');
      const doc = await mongoose.model('Lead').findById(lead).select('name').lean();
      if (doc?.name) customerName = doc.name;
    }
    const quotation = body.quotationId ? parseId(body.quotationId, 'quotation') : undefined;

    const enquiry = await ProductEnquiry.create({
      product: productId,
      productSnapshot: buildSnapshot(req, product),
      quantity: num(body.quantity),
      sqft: num(body.sqft),
      quotedPrice: num(body.quotedPrice),
      lead,
      quotation,
      customerName,
      note: String(body.note || '').trim().slice(0, 300),
      branch: req.branchId,
      requestedBy: req.user._id,
    });

    try {
      const finance = await findFinanceUsers({ branch: req.branchId, excludeUserId: req.user._id });
      const recipients = finance.map((u) => u._id);
      if (recipients.length) {
        await createNotificationEvent({
          branch: req.branchId,
          module: 'finance',
          event: 'product_enquiry',
          eventKey: `product-enquiry:${enquiry._id}`,
          title: 'New product enquiry',
          body: `New product enquiry: ${enquiry.productSnapshot.name} from ${req.user.name}`,
          data: { enquiryId: String(enquiry._id), productId: String(productId) },
          deepLink: '/finance/product-enquiries',
          actor: req.user._id,
          recipientUserIds: recipients,
          respectSettings: false,
        });
      }
    } catch (error) {
      console.error('[product-enquiry] notification failed:', error.message);
    }

    res.status(201).json({
      success: true,
      message: 'Enquiry sent to accounts',
      data: await populateView(ProductEnquiry.findById(enquiry._id)).lean(),
    });
  } catch (error) { sendError(res, error); }
});

// GET /mine
router.get('/mine', requireAnyPermission(...CREATE), async (req, res) => {
  try {
    const rows = await populateView(ProductEnquiry.find({ requestedBy: req.user._id })
      .sort({ createdAt: -1 }).limit(100)).lean();
    res.json({ success: true, data: rows });
  } catch (error) { sendError(res, error); }
});

// GET /
router.get('/', requireAnyPermission(...MANAGE), async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const filter = branchFilter(req);
    if (req.query.status) {
      if (!ENQUIRY_STATUSES.includes(req.query.status)) throw fail(422, 'Invalid status.');
      filter.status = req.query.status;
    }
    if (req.query.requestedBy) filter.requestedBy = parseId(req.query.requestedBy, 'requestedBy');
    if (req.query.dateFrom || req.query.dateTo) {
      filter.createdAt = {};
      if (req.query.dateFrom) filter.createdAt.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo) { const end = new Date(req.query.dateTo); end.setHours(23, 59, 59, 999); filter.createdAt.$lte = end; }
    }
    const search = String(req.query.search || '').trim().slice(0, 80);
    if (search) {
      const rx = new RegExp(escapeRegex(search), 'i');
      const users = await User.find({ name: rx }).select('_id').limit(50).lean();
      filter.$or = [
        { 'productSnapshot.name': rx }, { 'productSnapshot.code': rx }, { customerName: rx },
        { requestedBy: { $in: users.map((u) => u._id) } },
      ];
    }
    // Open enquiries first, then newest.
    const [rows, total] = await Promise.all([
      populateView(ProductEnquiry.find(filter)
        .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)).lean(),
      ProductEnquiry.countDocuments(filter),
    ]);
    if (!req.query.status) {
      rows.sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1));
    }
    res.json({ success: true, data: rows, pagination: { currentPage: page, totalItems: total, itemsPerPage: limit } });
  } catch (error) { sendError(res, error); }
});

const transition = (status) => async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const now = new Date();
    let doc;
    if (status === 'sent') {
      // Shared on WhatsApp. An answered enquiry keeps its 'answered' status; only the
      // sent stamp is recorded.
      doc = await ProductEnquiry.findOneAndUpdate(
        branchFilter(req, { _id: id, status: { $in: ['open', 'sent'] } }),
        { $set: { status: 'sent', sentBy: req.user._id, sentAt: now } },
        { new: true },
      ) || await ProductEnquiry.findOneAndUpdate(
        branchFilter(req, { _id: id, status: 'answered' }),
        { $set: { sentBy: req.user._id, sentAt: now } },
        { new: true },
      );
    } else {
      doc = await ProductEnquiry.findOneAndUpdate(
        branchFilter(req, { _id: id, status: { $ne: 'closed' } }),
        { $set: { status, closedBy: req.user._id, closedAt: now } },
        { new: true },
      );
    }
    if (!doc) throw fail(404, 'Enquiry not found or already closed.');
    res.json({ success: true, data: await populateView(ProductEnquiry.findById(doc._id)).lean() });
  } catch (error) { sendError(res, error); }
};

// GET/PUT /settings { whatsappGroupLink }: the accounts WhatsApp group the enquiry popup opens.
// Declared before /:id routes. Stored globally (AppSetting), not per branch.
const GROUP_LINK_KEY = 'product_enquiry_whatsapp_group';
const GROUP_LINK_RE = /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,40}$/;
router.get('/settings', requireAnyPermission(...MANAGE), async (req, res) => {
  try {
    const doc = await AppSetting.findOne({ key: GROUP_LINK_KEY }).lean();
    res.json({ success: true, data: { whatsappGroupLink: doc?.value?.whatsappGroupLink || '' } });
  } catch (error) { sendError(res, error); }
});
router.put('/settings', requireAnyPermission(...MANAGE), async (req, res) => {
  try {
    const link = String(req.body?.whatsappGroupLink || '').trim().replace(/[?#].*$/, '');
    if (link && !GROUP_LINK_RE.test(link)) throw fail(422, 'Paste the group invite link, e.g. https://chat.whatsapp.com/AbCdEf123456');
    await AppSetting.findOneAndUpdate(
      { key: GROUP_LINK_KEY },
      { $set: { value: { whatsappGroupLink: link }, updatedBy: req.user._id } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    res.json({ success: true, data: { whatsappGroupLink: link } });
  } catch (error) { sendError(res, error); }
});

// GET /:id/hint: what the system knows, to help accounts answer (stock in this
// enquiry's branch, MRP). Accounts still decides what to reply.
router.get('/:id/hint', requireAnyPermission(...MANAGE), async (req, res) => {
  try {
    const enquiry = await ProductEnquiry.findOne(branchFilter(req, { _id: parseId(req.params.id) }))
      .select('product branch productSnapshot').lean();
    if (!enquiry) throw fail(404, 'Enquiry not found.');
    const [stock] = await Stock.aggregate([
      { $match: { product: enquiry.product, branch: enquiry.branch } },
      { $group: { _id: null, available: { $sum: '$availableQty' }, total: { $sum: '$totalQty' }, rows: { $sum: 1 } } },
    ]);
    const product = await Product.findById(enquiry.product).select('mrp unit').lean();
    res.json({
      success: true,
      data: {
        stockAvailable: Math.round((stock?.available || 0) * 100) / 100,
        stockTotal: Math.round((stock?.total || 0) * 100) / 100,
        stockRows: stock?.rows || 0,
        mrp: Number(product?.mrp) || Number(enquiry.productSnapshot?.mrp) || 0,
        unit: product?.unit || enquiry.productSnapshot?.unit || '',
        productFound: Boolean(product),
      },
    });
  } catch (error) { sendError(res, error); }
});

// PATCH /:id/reply { availability, availableQty?, price?, priceUnit?, deliveryDays?, note? }
// Accounts answers the enquiry; the sales executive gets a notification and a popup.
router.patch('/:id/reply', requireAnyPermission(...MANAGE), async (req, res) => {
  try {
    const id = parseId(req.params.id);
    const answer = validateReply(req.body);
    const existing = await ProductEnquiry.findOne(branchFilter(req, { _id: id, status: { $ne: 'closed' } }))
      .select('quantity quotedPrice productSnapshot.mrp').lean();
    if (!existing) throw fail(404, 'Enquiry not found or already closed.');
    // Price and quantity stay as the sales executive quoted them.
    const price = Number(existing.quotedPrice) || Number(existing.productSnapshot?.mrp) || 0;
    const reply = {
      ...answer,
      ...(price > 0 ? { price } : {}),
      priceUnit: 'box',
      ...(answer.availability === 'in_stock' && Number(existing.quantity) > 0 ? { availableQty: Number(existing.quantity) } : {}),
      repliedBy: req.user._id,
      repliedAt: new Date(),
    };
    const doc = await ProductEnquiry.findOneAndUpdate(
      branchFilter(req, { _id: id, status: { $ne: 'closed' } }),
      { $set: { reply, status: 'answered' }, $unset: { replySeenAt: 1 } },
      { new: true },
    );
    if (!doc) throw fail(404, 'Enquiry not found or already closed.');
    // No notification or popup for the sales executive: the reply shows on the quotation
    // line next to the Enquiry button (and in My Enquiries).
    res.json({ success: true, message: 'Reply sent to the sales executive', data: await populateView(ProductEnquiry.findById(doc._id)).lean() });
  } catch (error) { sendError(res, error); }
});

// PATCH /:id/seen: the sales executive has read the reply (own enquiries only).
router.patch('/:id/seen', requireAnyPermission(...CREATE), async (req, res) => {
  try {
    const doc = await ProductEnquiry.findOneAndUpdate(
      { _id: parseId(req.params.id), requestedBy: req.user._id, 'reply.repliedAt': { $exists: true } },
      { $set: { replySeenAt: new Date() } },
      { new: true },
    ).select('_id replySeenAt').lean();
    if (!doc) throw fail(404, 'Enquiry not found.');
    res.json({ success: true, data: doc });
  } catch (error) { sendError(res, error); }
});

router.patch('/:id/sent', requireAnyPermission(...MANAGE), transition('sent'));
router.patch('/:id/close', requireAnyPermission(...MANAGE), transition('closed'));

export default router;
