import { Router } from 'express';
import mongoose from 'mongoose';
import ProductEnquiry, { ENQUIRY_STATUSES } from '../models/ProductEnquiry.js';
import Product from '../models/Product.js';
import User from '../models/User.js';
import { protect, requirePermission, requireAnyPermission } from '../middleware/auth.js';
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
  .populate('closedBy', 'name');

// POST /
router.post('/', requirePermission('product.enquiry.create'), async (req, res) => {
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
router.get('/mine', requirePermission('product.enquiry.create'), async (req, res) => {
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
    const update = status === 'sent'
      ? { status, sentBy: req.user._id, sentAt: now }
      : { status, closedBy: req.user._id, closedAt: now };
    const doc = await ProductEnquiry.findOneAndUpdate(
      branchFilter(req, { _id: id, status: status === 'sent' ? { $in: ['open', 'sent'] } : { $ne: 'closed' } }),
      { $set: update },
      { new: true },
    );
    if (!doc) throw fail(404, 'Enquiry not found or already closed.');
    res.json({ success: true, data: await populateView(ProductEnquiry.findById(doc._id)).lean() });
  } catch (error) { sendError(res, error); }
};

router.patch('/:id/sent', requireAnyPermission(...MANAGE), transition('sent'));
router.patch('/:id/close', requireAnyPermission(...MANAGE), transition('closed'));

export default router;
