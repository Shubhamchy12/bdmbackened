import { Router } from 'express';
import mongoose from 'mongoose';
import Product from '../models/Product.js';
import LabelSetting from '../models/LabelSetting.js';
import StickerPrintLog from '../models/StickerPrintLog.js';
import { protect, requireAnyPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import {
  STICKER_SIZES, STICKER_SIZE_KEYS, SUPPORTED_DPI, DEFAULT_STICKER_SIZE, DEFAULT_DPI, DEFAULT_QR_BASE_URL, MAX_COPIES,
  buildLayout, layoutToZpl, productToStickerData,
} from '../utils/stickerZpl.js';

/**
 * Sticker print (CRM).
 *
 *   POST /api/v1/sticker/zpl                  ZPL for products (built by the shared utils/stickerZpl.js)
 *   GET  /api/v1/sticker/settings             label settings of the active branch
 *   PUT  /api/v1/sticker/settings
 *   POST /api/v1/sticker/print-log            record who printed what
 *   GET  /api/v1/sticker/print-log            read the log
 *
 * The product list for the Print tab is the existing GET /api/v1/products (it already returns
 * stock quantities), so there is no second product API here.
 *
 * Who may do what:
 *   look at settings          any product permission (the same gate as the Product page)
 *   print / log               products.update or grn.entry
 *   change settings           products.update
 */
const router = Router();
router.use(protect);
// Reads work with "All Branches" selected, writes need one concrete branch.
router.use(requireBranch);

const canView = requireAnyPermission('product.master', 'products.view', 'products.create', 'products.update', 'products.delete');
const canPrint = requireAnyPermission('products.update', 'grn.entry');
const canEditSettings = requireAnyPermission('products.update');

const fail = (res, error) => {
  if (!error.status) console.error('[sticker]', error);
  return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Something went wrong while handling the sticker request.' });
};
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * The branch whose settings apply. A write under "All Branches" already lands on the user's
 * default branch (utils/branchScope.js); a read uses the same rule, so what the screen shows
 * is what a print or a save would use.
 */
const effectiveBranchId = (req) => {
  if (req.branchId) return req.branchId;
  const scoped = (req.branchIds || []).map(String);
  const preferred = String(req.user?.defaultBranch?._id || req.user?.defaultBranch || '');
  return (preferred && scoped.includes(preferred) ? preferred : scoped[0]) || null;
};

const defaultSettings = () => ({
  defaultSize: DEFAULT_STICKER_SIZE, printerName: '', dpi: DEFAULT_DPI, showPriceDefault: true,
  qrBaseUrl: DEFAULT_QR_BASE_URL, darkness: null, speed: null,
});
// `branchId` may be a string or an ObjectId.
const settingsFor = async (branchId) => {
  const saved = branchId ? await LabelSetting.findOne({ branch: branchId }).lean() : null;
  return { ...defaultSettings(), ...(saved || {}), isDefault: !saved };
};

// ── ZPL ─────────────────────────────────────────────────────────────────────────────────
const parseCopies = (value, label = 'copies') => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_COPIES) throw bad(`${label} must be a whole number from 1 to ${MAX_COPIES}.`, 422);
  return n;
};

router.post('/zpl', canPrint, async (req, res) => {
  try {
    const { productIds, size = DEFAULT_STICKER_SIZE, copies = 1, copiesByProduct = {}, showPrice } = req.body || {};
    if (!STICKER_SIZE_KEYS.includes(size)) throw bad(`size must be one of ${STICKER_SIZE_KEYS.join(', ')}.`, 422);
    if (!Array.isArray(productIds) || !productIds.length) throw bad('productIds must be a non-empty list.', 422);
    if (productIds.length > 200) throw bad('At most 200 products can be printed at once.', 422);
    if (productIds.some((id) => !mongoose.isValidObjectId(id))) throw bad('productIds contains an invalid id.', 422);
    const defaultCopies = parseCopies(copies);
    const settings = await settingsFor(req.branchId);
    const priceOn = showPrice === undefined ? settings.showPriceDefault : Boolean(showPrice);

    const products = await Product.find({ _id: { $in: productIds } }).select('productCode itemName retailRate unit tileSize thickness piecesPerBox surface finish applicationArea itemAttributes').lean();
    const byId = new Map(products.map((p) => [String(p._id), p]));
    const labels = [];
    const notFound = [];
    for (const id of productIds) {
      const product = byId.get(String(id));
      if (!product) { notFound.push(id); continue; }
      const own = copiesByProduct[id] !== undefined ? parseCopies(copiesByProduct[id], `copiesByProduct.${id}`) : defaultCopies;
      const data = productToStickerData(product);
      const layout = buildLayout({ size, dpi: settings.dpi, product: data, showPrice: priceOn, qrBaseUrl: settings.qrBaseUrl });
      labels.push({
        productId: String(product._id), productCode: product.productCode, itemName: product.itemName, copies: own,
        zpl: layoutToZpl(layout, { copies: own, darkness: settings.darkness, speed: settings.speed }),
        priceMissing: priceOn && !data.price, priceUnit: product.unit || '', warnings: layout.warnings,
      });
    }
    return res.json({
      success: true,
      data: { size, dpi: settings.dpi, showPrice: priceOn, widthMm: STICKER_SIZES[size].widthMm, heightMm: STICKER_SIZES[size].heightMm, labels, notFound },
    });
  } catch (error) { return fail(res, error); }
});

// ── Settings ────────────────────────────────────────────────────────────────────────────
router.get('/settings', canView, async (req, res) => {
  try {
    const branchId = effectiveBranchId(req);
    return res.json({ success: true, data: { ...(await settingsFor(branchId)), branchId, branchSelected: Boolean(req.branchId) } });
  } catch (error) { return fail(res, error); }
});

router.put('/settings', canEditSettings, async (req, res) => {
  try {
    const b = req.body || {};
    const update = {};
    if (b.defaultSize !== undefined) {
      if (!STICKER_SIZE_KEYS.includes(b.defaultSize)) throw bad(`defaultSize must be one of ${STICKER_SIZE_KEYS.join(', ')}.`, 422);
      update.defaultSize = b.defaultSize;
    }
    if (b.dpi !== undefined) {
      if (!SUPPORTED_DPI.includes(Number(b.dpi))) throw bad(`dpi must be ${SUPPORTED_DPI.join(' or ')}.`, 422);
      update.dpi = Number(b.dpi);
    }
    if (b.printerName !== undefined) update.printerName = String(b.printerName || '').trim().slice(0, 120);
    if (b.showPriceDefault !== undefined) update.showPriceDefault = Boolean(b.showPriceDefault);
    if (b.qrBaseUrl !== undefined) {
      const url = String(b.qrBaseUrl || '').trim();
      if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 200) throw bad('qrBaseUrl must be a web address starting with http:// or https://.', 422);
      update.qrBaseUrl = url;
    }
    for (const [field, min, max] of [['darkness', 0, 30], ['speed', 2, 8]]) {
      if (b[field] === undefined) continue;
      if (b[field] === null || b[field] === '') { update[field] = null; continue; }
      const n = Number(b[field]);
      if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number from ${min} to ${max}, or empty to leave the printer's own setting.`, 422);
      update[field] = n;
    }
    update.updatedBy = req.user._id;
    await LabelSetting.updateOne({ branch: req.branchId }, { $set: update }, { upsert: true, runValidators: true });
    return res.json({ success: true, message: 'Label settings saved.', data: { ...(await settingsFor(req.branchId)), branchSelected: true } });
  } catch (error) { return fail(res, error); }
});

// ── Print log ───────────────────────────────────────────────────────────────────────────
router.post('/print-log', canPrint, async (req, res) => {
  try {
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : [req.body];
    if (!entries.length || entries.length > 500) throw bad('Send between 1 and 500 log entries.', 422);
    const docs = entries.map((e, i) => {
      const where = entries.length > 1 ? ` (entry ${i + 1})` : '';
      if (!e || !String(e.productCode || '').trim()) throw bad(`productCode is required${where}.`, 422);
      if (!STICKER_SIZE_KEYS.includes(e.size)) throw bad(`size must be one of ${STICKER_SIZE_KEYS.join(', ')}${where}.`, 422);
      if (!['success', 'failed'].includes(e.status)) throw bad(`status must be success or failed${where}.`, 422);
      if (e.productId && !mongoose.isValidObjectId(e.productId)) throw bad(`productId is invalid${where}.`, 422);
      return {
        user: req.user._id, branch: req.branchId, product: e.productId || undefined, productCode: String(e.productCode).trim(),
        size: e.size, copies: parseCopies(e.copies), showPrice: Boolean(e.showPrice), status: e.status,
        method: ['zebra', 'zpl_download', 'browser'].includes(e.method) ? e.method : 'zebra',
        errorMessage: e.status === 'failed' ? String(e.errorMessage || '').slice(0, 500) : '',
      };
    });
    await StickerPrintLog.insertMany(docs);
    return res.status(201).json({ success: true, message: `${docs.length} print record(s) saved.`, data: { logged: docs.length } });
  } catch (error) { return fail(res, error); }
});

router.get('/print-log', canEditSettings, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const filter = { ...(req.branchScope ? { branch: req.branchScope } : {}) };
    if (req.query.productCode) filter.productCode = String(req.query.productCode).trim().toUpperCase();
    const [items, total] = await Promise.all([
      StickerPrintLog.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('user', 'name email').lean(),
      StickerPrintLog.countDocuments(filter),
    ]);
    return res.json({ success: true, data: items, pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalItems: total, itemsPerPage: limit } });
  } catch (error) { return fail(res, error); }
});

export default router;
