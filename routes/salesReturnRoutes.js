import { Router } from 'express';
import mongoose from 'mongoose';
import SalesReturn from '../models/SalesReturn.js';
import SalesOrder from '../models/SalesOrder.js';
import Invoice from '../models/Invoice.js';
import { applyStockMovement, stockOperationKey } from '../services/stockMovementService.js';
import Dealer from '../models/Dealer.js';
import Complaint from '../models/Complaint.js';
import { protect, requirePermission } from '../middleware/auth.js';
import { assertWarehousesInBranch, requireBranch } from '../utils/branchScope.js';
import { generateBranchNumber } from '../utils/branchSequence.js';
import { requestFingerprint as fingerprintRequest } from '../utils/idempotency.js';
import { postSubledgerEntry } from '../utils/subledgerPosting.js';
import { restoreCreditToSalesInvoice } from '../utils/invoiceBalance.js';
import { approveSalesReturn, validateSalesReturnItems, validateFinancialItems, FINANCIAL_REASONS } from '../services/salesReturnService.js';
import { parseMobile, mobileVariants } from '../utils/dealerLookup.js';
import { lockSalesReturnLineage } from '../services/salesReturnLineageService.js';
import { getAnnualReturnDates, saveAnnualReturnDates } from '../services/gstReturnSettings.js';
import { stableUomSnapshot } from '../services/stockUomService.js';
import { refreshSalesOrderLine, QUANTITY_TOLERANCE } from '../utils/salesOrderInventory.js';

const router = Router();
router.use(protect);
router.use(requireBranch);

const ACTIVE_INVOICE_STATUSES = ['generated', 'sent'];
const POSTED_RETURN_STATUSES = ['credit_issued', 'refund_pending', 'replacement_pending'];
const legacyLineKey = (item) => `${String(item.product)}|${item.shade || ''}|${item.batch || ''}`;
const stockKey = (item) => `${String(item.product)}|${String(item.warehouse)}|${item.shade || ''}|${item.batch || ''}|${item.condition}`;
const routeError = (status, message) => Object.assign(new Error(message), { status });
const roundMoney = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function invoiceLineValues(source, quantity) {
  const invoiceQuantity = Number(source.quantity || 0);
  if (!Number.isFinite(invoiceQuantity) || invoiceQuantity <= 0) {
    throw routeError(409, 'The source sales invoice contains an invalid quantity.');
  }
  const ratio = quantity / invoiceQuantity;
  return {
    rate: Number(source.rate || 0),
    discountAmount: roundMoney(Number(source.discountAmount || 0) * ratio),
    schemeDiscount: roundMoney(Number(source.schemeDiscount || 0) * ratio),
    taxableAmount: roundMoney(Number(source.taxableAmount || 0) * ratio),
    gstPercentage: Number(source.gstPercentage || 0),
    gstAmount: roundMoney(Number(source.gstAmount || 0) * ratio),
    totalAmount: roundMoney(Number(source.totalAmount || 0) * ratio),
  };
}

async function validateReturnItems(data, invoice, options = {}) {
  if (!Array.isArray(data.items) || data.items.length === 0) {
    throw routeError(422, 'At least one return item is required.');
  }
  const invoiceLines = new Map((invoice.items || []).map((item) => [String(item._id), item]));
  const requested = new Map();
  const normalizedItems = [];

  for (let index = 0; index < data.items.length; index += 1) {
    const item = data.items[index];
    const returnQty = Number(item.returnQty);
    const source = invoiceLines.get(String(item.invoiceItem || ''));
    if (!source || !Number.isFinite(returnQty) || returnQty <= 0) {
      throw routeError(422, `items[${index}] requires a valid invoiceItem and a finite returnQty greater than zero.`);
    }
    if (!item.condition || !['resaleable', 'damaged', 'scrap'].includes(item.condition)) {
      throw routeError(422, `items[${index}] requires a valid product condition.`);
    }
    if (item.condition !== 'scrap' && !item.warehouse) {
      throw routeError(422, `items[${index}] requires a receiving warehouse for stock adjustment.`);
    }
    const sourceId = String(source._id);
    requested.set(sourceId, (requested.get(sourceId) || 0) + returnQty);
    const lineage = await resolveSalesReturnDeliveryLineage({ branch: data.branch, invoice, invoiceItem: source, requested: item, returnQty, session: options.session });
    normalizedItems.push({
      invoiceItem: source._id,
      salesOrderItem: source.salesOrderItem,
      ...lineage,
      product: source.product,
      productCode: source.productCode || '',
      productName: source.productName || '',
      shade: source.shade || '',
      batch: source.batch || '',
      returnQty,
      unit: source.unit || 'Box',
      baseQuantity: returnQty * Number(source.conversionFactor || 1),
      baseUnit: source.baseUnit || source.unit || 'Box',
      conversionFactor: Number(source.conversionFactor || 1),
      uomVersion: Number(source.uomVersion || 1),
      reason: item.reason,
      reasonDetails: item.reasonDetails || '',
      condition: item.condition,
      warehouse: item.condition === 'scrap' ? undefined : item.warehouse,
      ...invoiceLineValues(source, returnQty),
    });
  }

  let query = SalesReturn.find({
    branch: data.branch,
    status: { $nin: ['cancelled', 'reversed'] },
    $or: [
      { invoice: invoice._id },
      { salesOrder: invoice.salesOrder, invoice: { $exists: false } },
      { salesOrder: invoice.salesOrder, invoice: null },
    ],
    ...(options.excludeId ? { _id: { $ne: options.excludeId } } : {}),
  }).select('items').lean();
  if (options.session) query = query.session(options.session);
  const previous = new Map();
  const previousLegacy = new Map();
  for (const existing of await query) {
    for (const item of existing.items || []) {
      if (item.invoiceItem) {
        const key = String(item.invoiceItem);
        previous.set(key, (previous.get(key) || 0) + Number(item.returnQty || 0));
      } else {
        const key = legacyLineKey(item);
        previousLegacy.set(key, (previousLegacy.get(key) || 0) + Number(item.returnQty || 0));
      }
    }
  }
  for (const [sourceId, quantity] of requested) {
    const source = invoiceLines.get(sourceId);
    const priorQuantity = (previous.get(sourceId) || 0) + (previousLegacy.get(legacyLineKey(source)) || 0);
    if (priorQuantity + quantity > Number(source.quantity || 0) + 1e-9) {
      throw routeError(422, 'Return quantity exceeds the remaining quantity on the selected invoice.');
    }
  }
  return normalizedItems;
}

function applyTotals(data) {
  data.subtotal = roundMoney(data.items.reduce((sum, item) => sum + Number(item.taxableAmount || 0), 0));
  data.totalTax = roundMoney(data.items.reduce((sum, item) => sum + Number(item.gstAmount || 0), 0));
  data.grandTotal = roundMoney(data.items.reduce((sum, item) => sum + Number(item.totalAmount || 0), 0));
}

function postedStatus(adjustmentType) {
  if (adjustmentType === 'credit_note') return 'credit_issued';
  if (adjustmentType === 'refund') return 'refund_pending';
  return 'replacement_pending';
}

function postedMessage(adjustmentType) {
  if (adjustmentType === 'credit_note') return 'Sales Return approved. Stock updated and credit note issued.';
  if (adjustmentType === 'refund') return 'Sales Return approved and stock updated. Customer refund is pending settlement.';
  return 'Sales Return approved and stock updated. Replacement fulfilment is pending.';
}

router.get('/', requirePermission('credit.note'), async (req, res) => {
  try {
    const { page = 1, limit = 20, search, status, dealer } = req.query;
    const p = Math.max(1, Number.parseInt(page, 10) || 1);
    const l = Math.min(100, Number.parseInt(limit, 10) || 20);
    const filter = { branch: req.branchScope };
    if (search) {
      const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ returnNumber: regex }, { creditNoteNumber: regex }, { dealerName: regex }, { dealerCode: regex }, { orderNumber: regex }, { invoiceNumber: regex }];
    }
    if (status) filter.status = status;
    if (dealer) filter.dealer = dealer;

    const [returns, total] = await Promise.all([
      SalesReturn.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l)
        .populate('dealer', 'businessName dealerCode')
        .populate('salesOrder', 'orderNumber grandTotal')
        .populate('invoice', 'invoiceNumber invoiceDate status')
        .lean(),
      SalesReturn.countDocuments(filter),
    ]);
    return res.json({ success: true, data: returns, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total, itemsPerPage: l } });
  } catch (error) {
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.get('/stats', requirePermission('credit.note'), async (req, res) => {
  try {
    const scope = { branch: req.branchScope };
    const [total, draft, approved, creditIssued, refundPending, replacementPending, cancelled, reversed, totalValue] = await Promise.all([
      SalesReturn.countDocuments(scope),
      SalesReturn.countDocuments({ ...scope, status: 'draft' }),
      SalesReturn.countDocuments({ ...scope, status: 'approved' }),
      SalesReturn.countDocuments({ ...scope, status: 'credit_issued' }),
      SalesReturn.countDocuments({ ...scope, status: 'refund_pending' }),
      SalesReturn.countDocuments({ ...scope, status: 'replacement_pending' }),
      SalesReturn.countDocuments({ ...scope, status: 'cancelled' }),
      SalesReturn.countDocuments({ ...scope, status: 'reversed' }),
      SalesReturn.aggregate([
        { $match: { ...scope, status: { $in: POSTED_RETURN_STATUSES } } },
        { $group: { _id: null, total: { $sum: '$grandTotal' } } },
      ]),
    ]);
    return res.json({
      success: true,
      data: { total, draft, approved, creditIssued, refundPending, replacementPending, cancelled, reversed, totalReturnValue: totalValue[0]?.total || 0 },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

router.get('/orders-for-dealer/:dealerId', requirePermission('credit.note'), async (req, res) => {
  try {
    const invoices = await Invoice.find({
      branch: req.branchScope,
      dealer: req.params.dealerId,
      status: { $in: ACTIVE_INVOICE_STATUSES },
      invoiceType: 'tax_invoice',
      salesOrder: { $ne: null },
    }).select('invoiceNumber invoiceDate salesOrder orderNumber grandTotal items status')
      .populate('items.product', 'productCode itemName tileSize images')
      .sort({ invoiceDate: -1 }).limit(50).lean();
    const eligibleOrders = await SalesOrder.find({
      _id: { $in: invoices.map((invoice) => invoice.salesOrder) },
      branch: req.branchScope,
      dealer: req.params.dealerId,
      status: { $in: ['dispatched', 'delivered', 'partially_closed', 'partial_dispatch'] },
    }).select('_id').lean();
    const eligibleOrderIds = new Set(eligibleOrders.map((order) => String(order._id)));
    const eligibleInvoices = invoices.filter((invoice) => eligibleOrderIds.has(String(invoice.salesOrder)));
    const existing = await SalesReturn.find({
      branch: req.branchScope,
      dealer: req.params.dealerId,
      invoice: { $in: eligibleInvoices.map((invoice) => invoice._id) },
      status: { $nin: ['cancelled', 'reversed'] },
      noteKind: { $ne: 'financial' },
    }).select('invoice items').lean();
    const returned = new Map();
    for (const salesReturn of existing) {
      for (const item of salesReturn.items || []) {
        if (!item.invoiceItem) continue;
        const key = `${salesReturn.invoice}:${item.invoiceItem}`;
        returned.set(key, (returned.get(key) || 0) + Number(item.returnQty || 0));
      }
    }
    const data = eligibleInvoices.map((invoice) => ({
      _id: invoice.salesOrder,
      salesOrder: invoice.salesOrder,
      invoice: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      invoiceDate: invoice.invoiceDate,
      orderNumber: invoice.orderNumber,
      orderDate: invoice.invoiceDate,
      grandTotal: invoice.grandTotal,
      status: invoice.status,
      items: (invoice.items || []).map((item) => ({
        ...item,
        remainingReturnQty: Math.max(0, Number(item.quantity || 0) - (returned.get(`${invoice._id}:${item._id}`) || 0)),
      })).filter((item) => item.remainingReturnQty > 0),
    })).filter((invoice) => invoice.items.length > 0);
    return res.json({ success: true, data });
  } catch (error) {
    const status = error.name === 'CastError' ? 422 : 500;
    return res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid dealer identifier.' : error.message });
  }
});

// GET /api/v1/sales-returns/invoices-for-party?dealer=<id> | ?mobile=9876543210 [&kind=financial]
// Active tax invoices a credit note can be raised against, for a dealer or a retail
// (no dealer) buyer found by mobile. Goods returns need a dispatched / delivered order and
// show the quantity still returnable per line; financial notes show the value still
// creditable per line.
router.get('/invoices-for-party', requirePermission('credit.note'), async (req, res) => {
  try {
    const financial = req.query.kind === 'financial';
    let partyFilter;
    if (req.query.dealer) {
      if (!mongoose.isValidObjectId(req.query.dealer)) throw routeError(422, 'Invalid dealer.');
      partyFilter = { dealer: req.query.dealer };
    } else {
      const mobile = parseMobile(req.query.mobile);
      if (!mobile) throw routeError(422, 'Enter a dealer or the customer\'s 10-digit mobile number.');
      partyFilter = { dealer: null, buyerPhone: { $in: mobileVariants(mobile) } };
    }
    const invoices = await Invoice.find({
      branch: req.branchScope,
      ...partyFilter,
      status: { $in: ACTIVE_INVOICE_STATUSES },
      invoiceType: 'tax_invoice',
      gstType: 'output',
    }).select('invoiceNumber invoiceDate salesOrder orderNumber grandTotal balanceAmount items status buyerName buyerPhone buyerGstin isInterState')
      .populate('items.product', 'productCode itemName tileSize images')
      .sort({ invoiceDate: -1 }).limit(50).lean();

    let eligibleIds = new Set(invoices.map((inv) => String(inv._id)));
    if (!financial) {
      const orders = await SalesOrder.find({
        _id: { $in: invoices.map((inv) => inv.salesOrder).filter(Boolean) },
        branch: req.branchScope,
        status: { $in: ['dispatched', 'delivered', 'partially_closed', 'partial_dispatch'] },
      }).select('_id').lean();
      const okOrders = new Set(orders.map((o) => String(o._id)));
      eligibleIds = new Set(invoices.filter((inv) => inv.salesOrder && okOrders.has(String(inv.salesOrder))).map((inv) => String(inv._id)));
    }
    const live = await SalesReturn.find({
      branch: req.branchScope,
      invoice: { $in: [...eligibleIds] },
      status: { $nin: ['cancelled', 'reversed'] },
    }).select('invoice items noteKind').lean();
    const returnedQty = new Map();
    const creditedValue = new Map();
    for (const note of live) {
      for (const item of note.items || []) {
        if (!item.invoiceItem) continue;
        const key = `${note.invoice}:${item.invoiceItem}`;
        creditedValue.set(key, (creditedValue.get(key) || 0) + Number(item.taxableAmount || 0));
        if (note.noteKind !== 'financial') returnedQty.set(key, (returnedQty.get(key) || 0) + Number(item.returnQty || 0));
      }
    }
    const round2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
    const data = invoices.filter((inv) => eligibleIds.has(String(inv._id))).map((inv) => ({
      _id: inv.salesOrder || inv._id,
      salesOrder: inv.salesOrder,
      invoice: inv._id,
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.invoiceDate,
      orderNumber: inv.orderNumber,
      grandTotal: inv.grandTotal,
      balanceAmount: inv.balanceAmount,
      buyerName: inv.buyerName,
      buyerPhone: inv.buyerPhone,
      buyerGstin: inv.buyerGstin,
      isInterState: inv.isInterState,
      items: (inv.items || []).map((item) => {
        const key = `${inv._id}:${item._id}`;
        return {
          ...item,
          remainingReturnQty: Math.max(0, Number(item.quantity || 0) - (returnedQty.get(key) || 0)),
          remainingCreditValue: round2(Math.max(0, Number(item.taxableAmount || 0) - (creditedValue.get(key) || 0))),
        };
      }).filter((item) => (financial ? item.remainingCreditValue > 0.004 : item.remainingReturnQty > 0)),
    })).filter((inv) => inv.items.length > 0);
    return res.json({ success: true, data });
  } catch (error) {
    return res.status(error.status || (error.name === 'CastError' ? 422 : 500)).json({ success: false, message: error.message });
  }
});

// GET /api/v1/sales-returns/gstr1?from=YYYY-MM-DD&to=YYYY-MM-DD
// Issued credit notes in GSTR-1 layout: one row per note per GST rate. Registered
// recipients (GSTIN) go to CDNR (table 9B), unregistered to CDNUR. Reversed and
// cancelled notes are left out.
router.get('/gstr1', requirePermission('credit.note'), async (req, res) => {
  try {
    const range = {};
    if (req.query.from) range.$gte = new Date(`${req.query.from}T00:00:00`);
    if (req.query.to) range.$lte = new Date(`${req.query.to}T23:59:59.999`);
    const notes = await SalesReturn.find({
      branch: req.branchScope,
      status: { $in: ['credit_issued', 'refund_pending', 'replacement_pending'] },
      creditNoteNumber: { $type: 'string' },
      ...(Object.keys(range).length ? { creditNoteDate: range } : {}),
    }).populate('invoice', 'invoiceNumber invoiceDate isInterState buyerName buyerGstin buyerState buyerStateCode sellerStateCode')
      .populate('dealer', 'businessName gstin state')
      .sort({ creditNoteDate: 1 }).lean();
    const round2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;
    const rows = [];
    for (const note of notes) {
      const inv = note.invoice || {};
      const gstin = inv.buyerGstin || note.dealer?.gstin || '';
      const byRate = new Map();
      for (const item of note.items || []) {
        const rate = Number(item.gstPercentage || 0);
        const row = byRate.get(rate) || { taxable: 0, gst: 0 };
        row.taxable += Number(item.taxableAmount || 0);
        row.gst += Number(item.gstAmount || 0);
        byRate.set(rate, row);
      }
      for (const [rate, v] of byRate) {
        rows.push({
          section: gstin ? 'CDNR' : 'CDNUR',
          recipientGstin: gstin,
          recipientName: inv.buyerName || note.dealerName || note.customerName || '',
          noteNumber: note.creditNoteNumber,
          noteDate: note.creditNoteDate || note.approvalDate,
          noteType: 'C',
          originalInvoiceNumber: inv.invoiceNumber || note.invoiceNumber,
          originalInvoiceDate: inv.invoiceDate,
          placeOfSupply: [inv.buyerStateCode, inv.buyerState || note.dealer?.state].filter(Boolean).join('-'),
          reverseCharge: 'N',
          supplyType: inv.isInterState ? 'Inter State' : 'Intra State',
          noteValue: round2(note.grandTotal),
          rate,
          taxableValue: round2(v.taxable),
          igst: inv.isInterState ? round2(v.gst) : 0,
          cgst: inv.isInterState ? 0 : round2(v.gst / 2),
          sgst: inv.isInterState ? 0 : round2(v.gst - round2(v.gst / 2)),
          cess: 0,
          reason: note.noteReason || 'sales_return',
        });
      }
    }
    return res.json({ success: true, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/v1/sales-returns/gst-settings: GSTR-9 filing date per financial year.
router.get('/gst-settings', requirePermission('credit.note'), async (req, res) => {
  try {
    return res.json({ success: true, data: { annualReturnDates: await getAnnualReturnDates() } });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not load GST settings.' });
  }
});

// PUT /api/v1/sales-returns/gst-settings { annualReturnDates: { "2025-26": "2026-10-15" } }
router.put('/gst-settings', requirePermission('credit.note'), async (req, res) => {
  try {
    if (!['owner', 'super_admin', 'admin', 'finance_manager'].includes(req.user?.role)) {
      return res.status(403).json({ success: false, message: 'Only an owner, admin or finance manager can change GST filing dates.' });
    }
    const saved = await saveAnnualReturnDates(req.body?.annualReturnDates, req.user._id);
    if (!saved.ok) return res.status(422).json({ success: false, message: saved.message });
    return res.json({ success: true, data: { annualReturnDates: saved.value } });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Could not save GST settings.' });
  }
});

router.get('/:id', requirePermission('credit.note'), async (req, res) => {
  try {
    const salesReturn = await SalesReturn.findOne({ _id: req.params.id, branch: req.branchScope })
      .populate('dealer', 'businessName dealerCode mobile city address state gstin ownerName')
      .populate('salesOrder', 'orderNumber orderDate grandTotal items')
      // Seller / buyer snapshot of the original tax invoice: what a GST credit note
      // (Rule 53) must quote — GSTINs, addresses, state codes, invoice no. and date.
      .populate('invoice', 'invoiceNumber invoiceDate status isInterState sellerName sellerGstin sellerAddress sellerState sellerStateCode buyerName buyerCode buyerGstin buyerAddress buyerCity buyerState buyerStateCode buyerPhone items._id items.hsnCode')
      .populate('createdBy approvedBy reversedBy', 'name')
      .populate('items.product', 'productCode itemName tileSize images hsnCode')
      .populate('items.warehouse', 'name')
      .lean();
    if (!salesReturn) return res.status(404).json({ success: false, message: 'Sales Return not found.' });
    // HSN per returned line, from the matching invoice line (or the product).
    const hsnByLine = new Map((salesReturn.invoice?.items || []).map((line) => [String(line._id), line.hsnCode || '']));
    salesReturn.items = (salesReturn.items || []).map((item) => ({
      ...item,
      hsnCode: hsnByLine.get(String(item.invoiceItem)) || item.product?.hsnCode || '',
    }));
    if (salesReturn.invoice) delete salesReturn.invoice.items;
    return res.json({ success: true, data: salesReturn });
  } catch (error) {
    return res.status(error.name === 'CastError' ? 422 : 500).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
  }
});

router.post('/', requirePermission('credit.note'), async (req, res) => {
  const rawIdempotencyKey = String(req.get('Idempotency-Key') || '').trim();
  if (!rawIdempotencyKey || rawIdempotencyKey.length > 200) {
    return res.status(422).json({ success: false, message: 'A valid Idempotency-Key header is required.' });
  }
  const sourceKey = `${String(req.branchId)}:${rawIdempotencyKey}`;
  const requestFingerprint = fingerprintRequest(req.body);
  try {
    const existingReturn = await SalesReturn.findOne({ branch: req.branchScope, sourceKey });
    if (existingReturn) {
      if (existingReturn.requestFingerprint && existingReturn.requestFingerprint !== requestFingerprint) {
        throw routeError(409, 'This Idempotency-Key was already used with a different request payload.');
      }
      return res.json({ success: true, message: 'Sales Return already recorded.', data: existingReturn });
    }
    // goods_return: goods come back. financial: value-only credit note (rate difference,
    // post-sale discount, excess charged…). A dealer is optional: a retail / walk-in
    // invoice has no dealer and the buyer's name / mobile come from the invoice.
    const noteKind = req.body.noteKind === 'financial' ? 'financial' : 'goods_return';
    const adjustmentType = req.body.adjustmentType || 'credit_note';
    if (!['credit_note', 'refund', 'replacement'].includes(adjustmentType)) {
      throw routeError(422, 'Invalid sales return adjustment type.');
    }
    if (noteKind === 'financial' && adjustmentType === 'replacement') {
      throw routeError(422, 'A value-only credit note cannot be settled by replacement goods.');
    }
    let dealer = null;
    if (req.body.dealer) {
      dealer = await Dealer.findById(req.body.dealer).lean();
      if (!dealer) throw routeError(404, 'Dealer not found.');
    }
    if (!req.body.invoice) throw routeError(422, 'Select the tax invoice the credit note is against.');
    const invoice = await Invoice.findOne({
      _id: req.body.invoice,
      branch: req.branchScope,
      dealer: dealer ? dealer._id : null,
      status: { $in: ACTIVE_INVOICE_STATUSES },
      invoiceType: 'tax_invoice',
    }).lean();
    if (!invoice) throw routeError(404, 'Active tax invoice not found for this party in the active branch.');
    let order = null;
    if (noteKind === 'goods_return') {
      order = await SalesOrder.findOne({ _id: invoice.salesOrder, branch: req.branchScope, dealer: dealer ? dealer._id : null }).lean();
      if (!order) throw routeError(404, 'Sales order not found in the active branch.');
      if (req.body.salesOrder && String(req.body.salesOrder) !== String(order._id)) throw routeError(422, 'Invoice, sales order, and party lineage do not match.');
      if (!['dispatched', 'delivered', 'partially_closed', 'partial_dispatch'].includes(order.status)) {
        throw routeError(422, 'Only invoiced dispatched, delivered, or partially closed sales can be returned.');
      }
    }
    const noteReason = noteKind === 'financial'
      ? (FINANCIAL_REASONS.includes(req.body.noteReason) ? req.body.noteReason : 'other')
      : 'sales_return';

    const data = {
      ...req.body,
      noteKind,
      noteReason,
      adjustmentType,
      branch: req.branchId,
      dealer: dealer ? dealer._id : undefined,
      dealerName: dealer ? dealer.businessName : (invoice.buyerName || 'Customer'),
      dealerCode: dealer ? dealer.dealerCode : '',
      customerName: dealer ? undefined : (invoice.buyerName || ''),
      customerPhone: dealer ? undefined : (invoice.buyerPhone || ''),
      salesOrder: order ? order._id : invoice.salesOrder,
      orderNumber: order ? order.orderNumber : invoice.orderNumber,
      invoice: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      sourceKey,
      requestFingerprint,
      status: 'draft',
      approvedBy: undefined,
      approvalDate: undefined,
      approvalRemarks: undefined,
      reversedBy: undefined,
      reversedAt: undefined,
      reversalReason: undefined,
      createdBy: req.user._id,
      tallySyncStatus: 'not_synced',
    };
    const creationSession = await mongoose.startSession();
    let salesReturn;
    try {
      await creationSession.withTransaction(async () => {
        if (noteKind === 'financial') {
          data.items = await validateFinancialItems(data, invoice, { session: creationSession });
        } else {
          await lockSalesReturnLineage(req.body.items || [], req.branchId, creationSession);
          data.items = await validateSalesReturnItems(data, invoice, { session: creationSession });
          await assertWarehousesInBranch(data.items.map((item) => item.warehouse).filter(Boolean), req.branchId, { session: creationSession });
        }
        applyTotals(data);
        data.returnNumber = await generateBranchNumber(req.branchId, 'salesReturn', data.returnDate || new Date(), { session: creationSession });
        if (data.adjustmentType === 'credit_note') {
          data.creditNoteNumber = await generateBranchNumber(req.branchId, 'creditNote', data.returnDate || new Date(), { session: creationSession });
          data.creditNoteDate = new Date();
        } else {
          data.creditNoteNumber = undefined;
          data.creditNoteDate = undefined;
        }
        [salesReturn] = await SalesReturn.create([data], { session: creationSession });
      });
    } finally {
      await creationSession.endSession();
    }
    return res.status(201).json({ success: true, message: 'Invoice-linked Sales Return created.', data: salesReturn });
  } catch (error) {
    if (error.code === 11000) {
      const existingReturn = await SalesReturn.findOne({ branch: req.branchScope, sourceKey });
      if (existingReturn) {
        if (existingReturn.requestFingerprint && existingReturn.requestFingerprint !== requestFingerprint) {
          return res.status(409).json({ success: false, message: 'This Idempotency-Key was already used with a different request payload.' });
        }
        return res.json({ success: true, message: 'Sales Return already recorded.', data: existingReturn });
      }
    }
    const status = error.status || (error.name === 'CastError' || error.name === 'ValidationError' ? 422 : 500);
    return res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
  }
});

router.patch('/:id/approve', requirePermission('credit.note'), async (req, res) => {
  const session = await mongoose.startSession();
  try {
    let salesReturn;
    await session.withTransaction(async () => {
      const current = await SalesReturn.findOne({ _id: req.params.id, branch: req.branchScope }).session(session);
      if (!current) throw routeError(404, 'Sales Return not found.');
      salesReturn = await approveSalesReturn({
        current,
        branchId: req.branchScope,
        approver: req.user._id,
        remarks: req.body.remarks,
        session,
      });
    });
    return res.json({ success: true, message: postedMessage(salesReturn.adjustmentType), data: salesReturn });
  } catch (error) {
    const status = error.status || (error.name === 'CastError' || error.name === 'ValidationError' ? 422 : 500);
    return res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
  } finally {
    await session.endSession();
  }
});

router.patch('/:id/reverse', requirePermission('credit.note'), async (req, res) => {
  const reversalReason = String(req.body.reason || '').trim();
  if (!reversalReason) return res.status(422).json({ success: false, message: 'A reversal reason is required.' });
  const session = await mongoose.startSession();
  try {
    let salesReturn;
    await session.withTransaction(async () => {
      const current = await SalesReturn.findOne({ _id: req.params.id, branch: req.branchScope }).session(session);
      if (!current) throw routeError(404, 'Sales Return not found.');
      if (current.status === 'reversed') {
        salesReturn = current;
        return;
      }
      if (!POSTED_RETURN_STATUSES.includes(current.status)) {
        throw routeError(409, `Cannot reverse a sales return in ${current.status} status.`);
      }
      if ((current.createdBy && String(current.createdBy) === String(req.user._id))
        || (current.approvedBy && String(current.approvedBy) === String(req.user._id))) {
        throw routeError(403, 'Maker-checker violation: the Sales Return creator or approver cannot reverse it.');
      }

      // A financial (value-only) note moved no goods: only its money effects are undone.
      const goodsMoved = current.noteKind !== 'financial';
      const order = goodsMoved ? await SalesOrder.findOne({ _id: current.salesOrder, branch: req.branchScope }).session(session) : null;
      if (goodsMoved && !order) throw routeError(409, 'The source Sales Order is unavailable for return reversal.');
      if (goodsMoved) await lockSalesReturnLineage(current.items, req.branchId, session);
      for (const item of (goodsMoved ? current.items : [])) {
        const quantity = Number(item.returnQty || 0);
        if (['resaleable', 'damaged'].includes(item.condition)) {
          const snapshot = stableUomSnapshot(item);
          const baseQuantity = quantity * snapshot.conversionFactor;
          const decrement = item.condition === 'resaleable'
            ? { totalQty: -baseQuantity, availableQty: -baseQuantity }
            : { totalQty: -baseQuantity, damagedQty: -baseQuantity };
          const originalOperationKey = stockOperationKey('sales-return', current._id, item._id, 'post', item.condition);
          await applyStockMovement({
            operationKey: stockOperationKey('sales-return', current._id, item._id, 'reverse', item.condition),
            correlationKey: stockOperationKey('sales-return', current._id),
            movementType: 'sales_return_reversal', phase: 'reversed',
            branch: current.branch, product: item.product, warehouse: item.warehouse, shade: item.shade || '', batch: item.batch || '',
            deltas: decrement,
            enteredQuantity: quantity, ...snapshot, baseQuantity,
            sourceType: 'SalesReturn', sourceModel: 'SalesReturn', sourceId: current._id, sourceLineId: item._id,
            sourceNumber: current.returnNumber, actor: req.user._id, occurredAt: new Date(),
            reason: reversalReason, remarks: current.approvalRemarks || '', reversalOfOperationKey: originalOperationKey,
            metadata: { condition: item.condition, invoice: current.invoice, salesOrder: current.salesOrder, complaint: current.complaint },
            guardMessage: 'Returned stock has changed and cannot be safely removed for reversal.',
          }, { session });
        }
        if (item.salesOrderItem) {
          const orderLine = order.items.id(item.salesOrderItem);
          if (!orderLine || Number(orderLine.returnedQuantity || 0) + QUANTITY_TOLERANCE < quantity) {
            throw routeError(409, `Returned quantity counter is inconsistent for ${item.productName || 'returned item'}.`);
          }
          orderLine.returnedQuantity = Math.max(0, Number(orderLine.returnedQuantity || 0) - quantity);
          refreshSalesOrderLine(orderLine);
        }
      }
      if (order) await order.save({ session });
      if (current.adjustmentType === 'credit_note' && current.grandTotal > 0) {
        // Retail notes were never posted to a dealer ledger, so there is nothing to reverse there.
        if (current.dealer) await postSubledgerEntry({
          session,
          branch: req.branchScope,
          partyType: 'dealer',
          partyId: current.dealer,
          postingKey: `sales-return:${current._id}:credit-note:reversal`,
          reversalOfPostingKey: `sales-return:${current._id}:credit-note`,
          entryType: 'credit_note',
          entryDate: new Date(),
          description: `Reversal of sales return ${current.returnNumber}: ${reversalReason}`,
          referenceNumber: current.creditNoteNumber || current.returnNumber,
          referenceModel: 'SalesReturn',
          referenceId: current._id,
          createdBy: req.user._id,
        });
        await restoreCreditToSalesInvoice({ invoiceId: current.invoice, applied: current.invoiceBalanceApplied, session });
        current.invoiceBalanceApplied = 0;
      }
      current.status = 'reversed';
      current.reversedBy = req.user._id;
      current.reversedAt = new Date();
      current.reversalReason = reversalReason;
      await current.save({ session });
      if (current.complaint) {
        await Complaint.findOneAndUpdate(
          { _id: current.complaint, branch: current.branch, salesReturn: current._id },
          {
            $set: {
              status: 'return_reversed',
              creditNoteIssued: false,
              creditNoteAmount: 0,
            },
            $unset: { creditNoteNumber: 1, resolvedAt: 1 },
            $push: {
              resolutionHistory: {
                action: `Sales Return ${current.returnNumber} reversed`,
                resolvedBy: req.user._id,
                resolvedByName: req.user.name,
                notes: reversalReason,
              },
            },
          },
          { session, runValidators: true }
        );
      }
      salesReturn = current;
    });
    return res.json({ success: true, message: 'Sales Return reversed. Returned stock and any credit-note ledger effect were removed.', data: salesReturn });
  } catch (error) {
    const status = error.status || (error.name === 'CastError' || error.name === 'ValidationError' ? 422 : 500);
    return res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
  } finally {
    await session.endSession();
  }
});

router.patch('/:id/cancel', requirePermission('credit.note'), async (req, res) => {
  try {
    const salesReturn = await SalesReturn.findOneAndUpdate(
      { _id: req.params.id, branch: req.branchScope, status: 'draft' },
      { $set: { status: 'cancelled' } },
      { new: true, runValidators: true }
    );
    if (salesReturn) return res.json({ success: true, message: 'Sales Return cancelled.', data: salesReturn });
    const current = await SalesReturn.findOne({ _id: req.params.id, branch: req.branchScope });
    if (!current) return res.status(404).json({ success: false, message: 'Sales Return not found.' });
    if (current.status === 'cancelled') return res.json({ success: true, message: 'Sales Return is already cancelled.', data: current });
    return res.status(409).json({ success: false, message: `Cannot cancel a sales return in ${current.status} status without reversal.` });
  } catch (error) {
    return res.status(error.name === 'CastError' ? 422 : 500).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
  }
});

export default router;
