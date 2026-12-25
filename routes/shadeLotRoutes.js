import { Router } from 'express';
import mongoose from 'mongoose';
import ShadeLot, { normalizeLotKey } from '../models/ShadeLot.js';
import Product from '../models/Product.js';
import Stock from '../models/Stock.js';
import { protect, requireAnyPermission } from '../middleware/auth.js';

// Shade / Batch lot master and lot-wise stock (Masters → Shade & Batch Registry).
const router = Router();
router.use(protect);

const canRead = requireAnyPermission('stock.view', 'grn.entry', 'product.master', 'products.view', 'quotation.management');
const canWrite = requireAnyPermission('grn.entry', 'product.master', 'products.update', 'stock.adjustment');

const fail = (status, message) => Object.assign(new Error(message), { status });
const sendError = (res, error) => {
  if (error.code === 11000) return res.status(409).json({ success: false, message: 'Ye shade / batch is product ke liye pehle se bana hai.' });
  const status = error.status || (['CastError', 'ValidationError'].includes(error.name) ? 422 : 500);
  return res.status(status).json({ success: false, message: error.message });
};
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const GRADES = ['premium', 'standard', 'commercial', 'economy', ''];

const readBody = (body = {}) => {
  const data = {};
  if (body.shade !== undefined) data.shade = String(body.shade || '').trim();
  if (body.batch !== undefined) data.batch = String(body.batch || '').trim();
  if (body.caliber !== undefined) data.caliber = String(body.caliber || '').trim();
  if (body.grade !== undefined) {
    const grade = String(body.grade || '').trim().toLowerCase();
    if (!GRADES.includes(grade)) throw fail(422, 'Grade must be premium, standard, commercial or economy.');
    data.grade = grade;
  }
  if (body.productionDate !== undefined) data.productionDate = body.productionDate ? new Date(body.productionDate) : null;
  if (body.remarks !== undefined) data.remarks = String(body.remarks || '').trim().slice(0, 500);
  if (body.status !== undefined) {
    if (!['active', 'inactive'].includes(body.status)) throw fail(422, 'Invalid status.');
    data.status = body.status;
  }
  return data;
};

// GET /api/v1/shade-lots?product=&search=&status=&page=&limit=
router.get('/', canRead, async (req, res) => {
  try {
    const { product, search, status } = req.query;
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const filter = {};
    if (product) {
      if (!mongoose.isValidObjectId(product)) throw fail(422, 'Invalid product.');
      filter.product = product;
    }
    if (status) filter.status = status;
    if (search) {
      const rx = new RegExp(escapeRegex(String(search).trim()), 'i');
      const products = await Product.find({ $or: [{ itemName: rx }, { productCode: rx }] }).select('_id').limit(200).lean();
      filter.$or = [{ shade: rx }, { batch: rx }, { caliber: rx }, { product: { $in: products.map((p) => p._id) } }];
    }
    const [data, total] = await Promise.all([
      ShadeLot.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit)
        .populate('product', 'productCode itemName tileSize unit sqftPerBox piecesPerBox').populate('createdBy', 'name').lean(),
      ShadeLot.countDocuments(filter),
    ]);
    res.json({ success: true, data, pagination: { currentPage: page, totalPages: Math.ceil(total / limit), totalItems: total } });
  } catch (error) { sendError(res, error); }
});

// POST /api/v1/shade-lots { product, shade, batch?, caliber?, grade?, productionDate?, remarks? }
router.post('/', canWrite, async (req, res) => {
  try {
    const { product } = req.body || {};
    if (!mongoose.isValidObjectId(product)) throw fail(422, 'Select a product.');
    const exists = await Product.exists({ _id: product });
    if (!exists) throw fail(404, 'Product not found.');
    const data = readBody(req.body);
    if (!data.shade) throw fail(422, 'Shade is required.');
    const lot = await ShadeLot.create({ ...data, product, createdBy: req.user._id, updatedBy: req.user._id });
    res.status(201).json({ success: true, message: 'Lot added.', data: lot });
  } catch (error) { sendError(res, error); }
});

// PUT /api/v1/shade-lots/:id — edit. Shade / batch of a lot that already holds stock
// cannot be renamed here: the stock bucket keeps its old text, so the two would split.
router.put('/:id', canWrite, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw fail(422, 'Invalid lot id.');
    const lot = await ShadeLot.findById(req.params.id);
    if (!lot) throw fail(404, 'Lot not found.');
    const data = readBody(req.body);
    const renaming = (data.shade !== undefined && normalizeLotKey(data.shade) !== lot.shadeKey)
      || (data.batch !== undefined && normalizeLotKey(data.batch) !== lot.batchKey);
    if (renaming) {
      const inStock = await Stock.exists({
        product: lot.product,
        shade: { $regex: `^\\s*${escapeRegex(lot.shade)}\\s*$`, $options: 'i' },
        ...(lot.batch ? { batch: { $regex: `^\\s*${escapeRegex(lot.batch)}\\s*$`, $options: 'i' } } : {}),
        totalQty: { $gt: 0 },
      });
      if (inStock) throw fail(409, 'Is lot mein stock hai, isliye shade / batch ka naam nahi badal sakte. Naya lot banaiye aur stock adjustment se maal shift karein.');
    }
    if (data.shade !== undefined && !data.shade) throw fail(422, 'Shade is required.');
    Object.assign(lot, data, { updatedBy: req.user._id });
    await lot.save();
    res.json({ success: true, message: 'Lot updated.', data: lot });
  } catch (error) { sendError(res, error); }
});

// GET /api/v1/shade-lots/stock?product=&search=&onlyAvailable=true
// Stock grouped by product + shade + batch across warehouses, with boxes and sq.ft and
// the lot master details (caliber, grade) when the lot is registered.
router.get('/stock', canRead, async (req, res) => {
  try {
    const match = { branch: req.branchScope };
    if (req.query.product) {
      if (!mongoose.isValidObjectId(req.query.product)) throw fail(422, 'Invalid product.');
      match.product = new mongoose.Types.ObjectId(String(req.query.product));
    }
    if (String(req.query.onlyAvailable) === 'true') match.availableQty = { $gt: 0 };
    const rows = await Stock.aggregate([
      { $match: match },
      {
        $group: {
          _id: { product: '$product', shade: { $trim: { input: { $ifNull: ['$shade', ''] } } }, batch: { $trim: { input: { $ifNull: ['$batch', ''] } } } },
          totalQty: { $sum: '$totalQty' },
          availableQty: { $sum: '$availableQty' },
          reservedQty: { $sum: { $ifNull: ['$reservedQty', 0] } },
          warehouses: { $addToSet: '$warehouse' },
          lastGRNDate: { $max: '$lastGRNDate' },
        },
      },
      { $sort: { availableQty: -1 } },
      { $limit: 2000 },
    ]);
    const productIds = [...new Set(rows.map((r) => String(r._id.product)))];
    const [products, lots] = await Promise.all([
      Product.find({ _id: { $in: productIds } }).select('productCode itemName tileSize unit sqftPerBox piecesPerBox').lean(),
      ShadeLot.find({ product: { $in: productIds } }).lean(),
    ]);
    const productById = new Map(products.map((p) => [String(p._id), p]));
    const lotByKey = new Map(lots.map((l) => [`${l.product}|${l.shadeKey}|${l.batchKey}`, l]));
    const term = String(req.query.search || '').trim().toLowerCase();
    const data = rows.map((r) => {
      const product = productById.get(String(r._id.product)) || {};
      const lot = lotByKey.get(`${r._id.product}|${normalizeLotKey(r._id.shade)}|${normalizeLotKey(r._id.batch)}`) || null;
      const sqftPerBox = Number(product.sqftPerBox) || 0;
      return {
        product: { _id: r._id.product, productCode: product.productCode, itemName: product.itemName, tileSize: product.tileSize, unit: product.unit },
        shade: r._id.shade,
        batch: r._id.batch,
        caliber: lot?.caliber || '',
        grade: lot?.grade || '',
        registered: Boolean(lot),
        totalQty: Math.round(r.totalQty * 100) / 100,
        availableQty: Math.round(r.availableQty * 100) / 100,
        reservedQty: Math.round(r.reservedQty * 100) / 100,
        availableSqft: sqftPerBox > 0 ? Math.round(r.availableQty * sqftPerBox * 100) / 100 : null,
        warehouseCount: r.warehouses.length,
        lastGRNDate: r.lastGRNDate || null,
      };
    }).filter((row) => !term || [row.product.itemName, row.product.productCode, row.shade, row.batch, row.caliber]
      .some((value) => String(value || '').toLowerCase().includes(term)));
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

export default router;
