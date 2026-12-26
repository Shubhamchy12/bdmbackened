import mongoose from 'mongoose';
import { Router } from 'express';
import ApprovalRequest from '../models/ApprovalRequest.js';
import SalesOrder from '../models/SalesOrder.js';
import DealerLedger from '../models/DealerLedger.js';
import PickList from '../models/PickList.js';
import Quotation from '../models/Quotation.js';
import PurchaseOrder from '../models/PurchaseOrder.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import SalesReturn from '../models/SalesReturn.js';
import StockAdjustment from '../models/StockAdjustment.js';
import PhysicalStockAudit from '../models/PhysicalStockAudit.js';
import Complaint from '../models/Complaint.js';
import Expense from '../models/Expense.js';
import Leave from '../models/Leave.js';
import ProductEnquiry from '../models/ProductEnquiry.js';
import '../models/Employee.js';
import '../models/User.js';
import { protect, requireAnyPermission, userHasPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import { generateBranchNumber } from '../utils/branchSequence.js';
import { approvalExposureFingerprint } from '../services/approvalRequestService.js';
import { actionPurchaseOrderApproval } from '../services/purchaseOrderService.js';
import { reserveSalesOrderInventory } from '../utils/salesOrderInventory.js';
import { releaseSalesOrderReservation } from '../utils/releaseSalesOrderReservation.js';
import { postSubledgerEntry } from '../utils/subledgerPosting.js';
import { actionPhysicalAuditApproval, actionStockAdjustmentApproval } from '../services/stockWorkflowService.js';
import { actionSalesOrderRemainingCancellation } from '../services/salesOrderRemainingCancellationService.js';
import { getDealerCreditExposure } from '../services/dealerCreditService.js';

const APPROVAL_TYPE_PERMISSIONS = Object.freeze({
  sales_order: 'sales.order.approve',
  sales_order_cancellation: 'sales.order.approve',
  sales_order_remaining_cancellation: 'sales.order.approve',
  quotation: 'sales.order.approve',
  purchase_order: 'po.approve',
  stock_adjustment: 'stock.adjustment.approve',
  physical_stock_audit: 'stock.audit.approve',
  credit_limit: 'finance.management',
  rate_override: 'dealer.discounts',
  debit_note: 'debit.note',
  credit_note: 'credit.note',
  discount: 'dealer.discounts',
  other: 'system.management',
});

const APPROVAL_REFERENCE_TYPES = Object.freeze({
  sales_order: { referenceModel: 'SalesOrder', Model: SalesOrder, displayField: 'orderNumber', required: true },
  sales_order_cancellation: { referenceModel: 'SalesOrder', Model: SalesOrder, displayField: 'orderNumber', required: true },
  sales_order_remaining_cancellation: { referenceModel: 'SalesOrder', Model: SalesOrder, displayField: 'orderNumber', required: true },
  quotation: { referenceModel: 'Quotation', Model: Quotation, displayField: 'quotationNumber', required: true },
  purchase_order: { referenceModel: 'PurchaseOrder', Model: PurchaseOrder, displayField: 'poNumber', required: true },
  stock_adjustment: { referenceModel: 'StockAdjustment', Model: StockAdjustment, displayField: 'adjustmentNumber', required: true },
  physical_stock_audit: { referenceModel: 'PhysicalStockAudit', Model: PhysicalStockAudit, displayField: 'auditNumber', required: true },
  credit_limit: { referenceModel: 'SalesOrder', Model: SalesOrder, displayField: 'orderNumber' },
  rate_override: { referenceModel: 'SalesOrder', Model: SalesOrder, displayField: 'orderNumber' },
  debit_note: { referenceModel: 'PurchaseReturn', Model: PurchaseReturn, displayField: 'debitNoteNumber' },
  credit_note: { referenceModel: 'SalesReturn', Model: SalesReturn, displayField: 'returnNumber' },
  discount: { referenceModel: 'SalesOrder', Model: SalesOrder, displayField: 'orderNumber' },
});

// Fields pulled onto the reference document for the detail view. Kept explicit
// rather than `.lean()` with no select: an approver reviewing a rate override or a
// credit limit request should see the money and the lines, not the whole document.
const REFERENCE_DETAIL_SELECT = Object.freeze({
  SalesOrder: 'orderNumber orderDate status dealer dealerName dealerCode customerName customerPhone deliveryAddress orderType items subtotal totalDiscount totalSchemeDiscount totalTax freightCharges loadingCharges installationCharges otherCharges roundOff grandTotal balanceAmount paymentStatus creditLimitExceeded approvalStatus approvalReasons remarks sourceQuotation',
  Quotation: 'quotationNumber quotationDate validUntil status dealer dealerName dealerCode customerName customerPhone customerAddress customerType items subtotal totalDiscount totalSchemeDiscount totalTax freightCharges loadingCharges installationCharges otherCharges roundOff grandTotal approvalStatus approvalReasons remarks sourceDealerOrderRequest',
  PurchaseOrder: 'poNumber poDate status supplier items subtotal totalTax grandTotal remarks',
  PurchaseReturn: 'debitNoteNumber returnDate status supplier items grandTotal remarks',
  SalesReturn: 'returnNumber returnDate status dealer customerName items grandTotal remarks',
  StockAdjustment: 'adjustmentNumber adjustmentDate status product warehouse quantity reason remarks',
  PhysicalStockAudit: 'auditNumber auditDate status warehouse remarks',
});

/**
 * Everything an approver needs to see about the document behind a request: its
 * full line items, the dealer it belongs to, and — for the two money-driven
 * reasons a rate or credit approval actually exists — the dealer's live credit
 * exposure. `approvalReasons` already carries the exact threshold that was
 * crossed, so it is returned as-is rather than re-derived.
 */
async function loadApprovalReferenceDetail(branchId, approval) {
  const config = APPROVAL_REFERENCE_TYPES[approval.type];
  if (!config || !approval.referenceId) return null;
  const select = REFERENCE_DETAIL_SELECT[config.referenceModel] || '';
  let query = config.Model.findOne({ _id: approval.referenceId, branch: branchId });
  if (select) query = query.select(select);
  if ('dealer' in (config.Model.schema.paths || {})) {
    query = query.populate('dealer', 'businessName dealerCode ownerName mobile address city creditLimit creditDays status');
  }
  const reference = await query.lean();
  if (!reference) return null;

  let creditExposure = null;
  if (reference.dealer && reference.dealer._id) {
    try {
      creditExposure = await getDealerCreditExposure({
        branchId,
        dealer: reference.dealer,
        asOf: new Date(),
      });
    } catch { /* advisory only; the approval still opens without it */ }
  }
  return { model: config.referenceModel, document: reference, creditExposure };
}

const CREATE_FIELDS = [
  'type',
  'title',
  'description',
  'referenceModel',
  'referenceId',
  'requestedValue',
  'currentValue',
  'reason',
  'priority',
];

const routeError = (status, message) => Object.assign(new Error(message), { status });

const sendRouteError = (res, error) => {
  let status = error.status;
  if (!status && (error.name === 'CastError' || error.name === 'ValidationError')) status = 422;
  if (!status && error.code === 11000) status = 409;
  return res.status(status || 500).json({ success: false, message: error.message, ...(error.details ? { details: error.details } : {}) });
};

const allowedApprovalTypes = (user) => Object.entries(APPROVAL_TYPE_PERMISSIONS)
  .filter(([, permission]) => userHasPermission(user, permission))
  .map(([type]) => type);

const canActionApproval = (user, approval) => {
  const permission = APPROVAL_TYPE_PERMISSIONS[approval.type];
  return permission ? userHasPermission(user, permission) : false;
};

const pick = (source, fields) => fields.reduce((result, field) => {
  if (Object.prototype.hasOwnProperty.call(source, field)) result[field] = source[field];
  return result;
}, {});

const validateApprovalReference = async (branchId, type, referenceModel, referenceId) => {
  const config = APPROVAL_REFERENCE_TYPES[type];
  const hasReferenceModel = Boolean(referenceModel);
  const hasReferenceId = Boolean(referenceId);

  if (!hasReferenceModel && !hasReferenceId) {
    if (config?.required) throw routeError(422, `${type} approvals require a reference.`);
    return null;
  }
  if (!hasReferenceModel || !hasReferenceId) {
    throw routeError(422, 'Both referenceModel and referenceId are required for a referenced approval.');
  }
  if (!config || referenceModel !== config.referenceModel) {
    throw routeError(422, 'Unsupported approval type and reference model combination.');
  }

  const reference = await config.Model.findOne({ _id: referenceId, branch: branchId })
    .select(config.displayField)
    .lean();
  if (!reference) throw routeError(404, 'Referenced document was not found in the active branch.');
  return reference[config.displayField] || String(reference._id);
};

const validateActionBody = (body = {}) => {
  const unexpected = Object.keys(body).filter((key) => key !== 'remarks');
  if (unexpected.length) throw routeError(422, 'Only remarks may be supplied for approval actions.');
  if (body.remarks !== undefined && typeof body.remarks !== 'string') {
    throw routeError(422, 'Remarks must be a string.');
  }
  return body.remarks || '';
};

const router = Router();
router.use(protect);
router.use(requireBranch);

const readApprovalPermissions = requireAnyPermission(...new Set(Object.values(APPROVAL_TYPE_PERMISSIONS)));

// GET /api/v1/approvals
router.get('/', readApprovalPermissions, async (req, res) => {
  try {
    const { page = 1, limit = 20, status, type, search } = req.query;
    const parsedPage = Number.parseInt(page, 10);
    const parsedLimit = Number.parseInt(limit, 10);
    const p = Number.isFinite(parsedPage) ? Math.max(1, parsedPage) : 1;
    const l = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 20;
    const allowedTypes = allowedApprovalTypes(req.user);

    if (type && (!Object.hasOwn(APPROVAL_TYPE_PERMISSIONS, type) || !allowedTypes.includes(type))) {
      return res.status(403).json({ success: false, message: 'Access denied for this approval type.' });
    }

    const filter = {
      branch: req.branchScope,
      type: type || { $in: allowedTypes },
      ...(status ? { status } : {}),
    };
    if (search) {
      const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [
        { requestNumber: regex }, { title: regex }, { description: regex },
        { referenceNumber: regex }, { requestedByName: regex },
      ];
    }
    const [data, total] = await Promise.all([
      ApprovalRequest.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l)
        .populate('requestedBy', 'name').populate('approvedBy', 'name').lean(),
      ApprovalRequest.countDocuments(filter),
    ]);
    return res.json({ success: true, data, pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total } });
  } catch (error) {
    return sendRouteError(res, error);
  }
});

// GET /api/v1/approvals/stats — declared before /:id so "stats" is never read as an id.
router.get('/stats', readApprovalPermissions, async (req, res) => {
  try {
    const visible = { branch: req.branchScope, type: { $in: allowedApprovalTypes(req.user) } };
    const [total, pending, approved, rejected, byType] = await Promise.all([
      ApprovalRequest.countDocuments(visible),
      ApprovalRequest.countDocuments({ ...visible, status: 'pending' }),
      ApprovalRequest.countDocuments({ ...visible, status: 'approved' }),
      ApprovalRequest.countDocuments({ ...visible, status: 'rejected' }),
      ApprovalRequest.aggregate([
        { $match: { ...visible, status: 'pending' } },
        { $group: { _id: '$type', count: { $sum: 1 } } },
      ]),
    ]);
    return res.json({ success: true, data: { total, pending, approved, rejected, byType } });
  } catch (error) {
    return sendRouteError(res, error);
  }
});

// GET /api/v1/approvals/documents?kind=&status=&search=&page=&limit=
// Read-only "All Documents" view: every quotation, sales order, purchase order, sales
// return, stock adjustment, complaint, expense and leave in the branch with its status,
// whether or not it needed an approval. Each source is shown only to users holding a
// permission for it. Declared before /:id so "documents" is never read as an id.
const DOCUMENT_SOURCES = [
  {
    // finance.management: finance collects quotation payments, so it sees quotations here (read-only).
    kind: 'quotation', label: 'Quotation', Model: Quotation, permissions: ['quotation.management', 'sales.order.approve', 'finance.management'],
    select: 'quotationNumber quotationDate validUntil status approvalStatus dealerName customerName customerPhone grandTotal receivedAmount createdBy createdAt',
    populate: ['createdBy', 'name'],
    row: (d) => ({
      number: d.quotationNumber, date: d.quotationDate || d.createdAt, party: d.dealerName || d.customerName, phone: d.customerPhone,
      amount: d.grandTotal, status: d.status, approvalStatus: d.approvalStatus, by: d.createdBy?.name,
      validUntil: d.validUntil, received: Number(d.receivedAmount || 0),
      balance: Math.max(0, Math.round((Number(d.grandTotal || 0) - Number(d.receivedAmount || 0)) * 100) / 100),
    }),
    pending: (d) => d.status === 'pending_approval' || d.approvalStatus === 'pending',
  },
  {
    kind: 'sales_order', label: 'Sales Order', Model: SalesOrder, permissions: ['sales.order.approve', 'finance.management', 'sales.order.create'],
    select: 'orderNumber orderDate status approvalStatus dealerName customerName customerPhone grandTotal createdBy createdAt',
    populate: ['createdBy', 'name'],
    row: (d) => ({ number: d.orderNumber, date: d.orderDate || d.createdAt, party: d.dealerName || d.customerName, phone: d.customerPhone, amount: d.grandTotal, status: d.status, approvalStatus: d.approvalStatus, by: d.createdBy?.name }),
    pending: (d) => d.approvalStatus === 'pending',
  },
  {
    kind: 'purchase_order', label: 'Purchase Order', Model: PurchaseOrder, permissions: ['po.approve'],
    select: 'poNumber poDate status approvalStatus supplierName grandTotal createdBy createdAt',
    populate: ['createdBy', 'name'],
    row: (d) => ({ number: d.poNumber, date: d.poDate || d.createdAt, party: d.supplierName, amount: d.grandTotal, status: d.status, approvalStatus: d.approvalStatus, by: d.createdBy?.name }),
    pending: (d) => d.status === 'pending_approval' || d.approvalStatus === 'pending',
  },
  {
    kind: 'sales_return', label: 'Sales Return', Model: SalesReturn, permissions: ['credit.note', 'finance.management'],
    select: 'returnNumber returnDate status dealerName customerName grandTotal createdBy createdAt',
    populate: ['createdBy', 'name'],
    row: (d) => ({ number: d.returnNumber, date: d.returnDate || d.createdAt, party: d.dealerName || d.customerName, amount: d.grandTotal, status: d.status, by: d.createdBy?.name }),
    pending: (d) => ['pending', 'pending_approval'].includes(d.status),
  },
  {
    kind: 'stock_adjustment', label: 'Stock Adjustment', Model: StockAdjustment, permissions: ['stock.adjustment.approve'],
    select: 'adjustmentNumber adjustmentDate status reason createdBy createdAt',
    populate: ['createdBy', 'name'],
    row: (d) => ({ number: d.adjustmentNumber, date: d.adjustmentDate || d.createdAt, party: d.reason, status: d.status, by: d.createdBy?.name }),
    pending: (d) => d.status === 'submitted',
  },
  {
    kind: 'complaint', label: 'Complaint', Model: Complaint, permissions: ['complaint.management', 'finance.management'],
    select: 'complaintNumber status dealerName customerName customerPhone category createdByName createdAt',
    row: (d) => ({ number: d.complaintNumber, date: d.createdAt, party: d.customerName || d.dealerName, phone: d.customerPhone, status: d.status, note: d.category, by: d.createdByName }),
    pending: (d) => d.status === 'finance_review',
  },
  {
    kind: 'expense', label: 'Expense', Model: Expense, permissions: ['expense.approve', 'expense.management'],
    select: 'expenseNumber status employeeName category amount description createdAt',
    row: (d) => ({ number: d.expenseNumber, date: d.createdAt, party: d.employeeName, amount: d.amount, status: d.status, note: d.description }),
    pending: (d) => ['pending', 'submitted'].includes(String(d.status || '').toLowerCase()),
  },
  {
    kind: 'leave', label: 'Leave', Model: Leave, permissions: ['leave.management', 'hrms.management'],
    select: 'employee leaveType fromDate toDate reason status createdAt',
    populate: ['employee', 'name empId'],
    row: (d) => ({ number: d.employee?.empId || 'Leave', date: d.fromDate || d.createdAt, party: d.employee?.name, status: d.status, note: `${d.leaveType || ''} leave · ${d.reason || ''}` }),
    pending: (d) => d.status === 'Pending',
  },
  {
    // Product enquiries a sales executive sent to accounts, and accounts' reply.
    kind: 'product_enquiry', label: 'Product Enquiry', Model: ProductEnquiry,
    permissions: ['product.enquiry.create', 'quotation.management', 'product.enquiry.manage', 'finance.management'],
    select: 'productSnapshot.name productSnapshot.code customerName quantity sqft status reply.availability reply.price reply.priceUnit requestedBy createdAt',
    populate: ['requestedBy', 'name'],
    own: (me) => ({ requestedBy: me }),
    row: (d) => ({
      number: d.productSnapshot?.code || 'Enquiry', date: d.createdAt, party: d.productSnapshot?.name, amount: d.reply?.price || undefined,
      status: d.status, by: d.requestedBy?.name,
      note: [d.customerName && `Customer: ${d.customerName}`, Number(d.quantity) > 0 && `${d.quantity} box`, d.reply?.availability && `Reply: ${String(d.reply.availability).replace(/_/g, ' ')}`].filter(Boolean).join(' · '),
    }),
    pending: (d) => d.status === 'open',
  },
];
// Sales executives see only their own documents in the All Documents view.
const OWN_DOCUMENT_FILTERS = {
  quotation: (me) => ({ createdBy: me }),
  sales_order: (me) => ({ $or: [{ salesExecutive: me }, { createdBy: me }] }),
  sales_return: (me) => ({ createdBy: me }),
  complaint: (me) => ({ $or: [{ createdBy: me }, { assignedTo: me }] }),
};

router.get('/documents', async (req, res) => {
  try {
    const { kind, status, search } = req.query;
    const p = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const l = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
    const allowed = DOCUMENT_SOURCES
      .filter((source) => source.permissions.some((perm) => userHasPermission(req.user, perm)))
      // Sales executives: only kinds that can be narrowed to their own records.
      .filter((source) => req.user?.role !== 'sales_executive' || source.own || OWN_DOCUMENT_FILTERS[source.kind]);
    if (!allowed.length) return res.status(403).json({ success: false, message: 'Access denied.' });
    const PER_SOURCE = 300;

    // Every allowed source is read so the type chips keep their counts while one type is selected.
    const isSe = req.user?.role === 'sales_executive';
    const lists = await Promise.all(allowed.map(async (source) => {
      // A sales executive sees only their own records; kinds with no owner field are skipped.
      let own = {};
      if (isSe) {
        const ownFilter = source.own || OWN_DOCUMENT_FILTERS[source.kind];
        if (!ownFilter) return [];
        own = ownFilter(req.user._id);
      } else if (source.kind === 'product_enquiry'
        && !['product.enquiry.manage', 'finance.management'].some((perm) => userHasPermission(req.user, perm))) {
        own = source.own(req.user._id);
      }
      let query = source.Model.find({ branch: req.branchScope, ...own }).sort({ createdAt: -1 }).limit(PER_SOURCE).select(source.select);
      if (source.populate) query = query.populate(source.populate[0], source.populate[1]);
      const docs = await query.lean().catch(() => []);
      return docs.map((doc) => ({
        _id: doc._id,
        kind: source.kind,
        kindLabel: source.label,
        createdAt: doc.createdAt,
        needsApproval: Boolean(source.pending(doc)),
        ...source.row(doc),
      }));
    }));

    let rows = lists.flat();
    const counts = Object.fromEntries(allowed.map((source) => [source.kind, 0]));
    rows.forEach((row) => { counts[row.kind] = (counts[row.kind] || 0) + 1; });
    if (kind) rows = rows.filter((row) => row.kind === kind);
    if (status === 'pending') rows = rows.filter((row) => row.needsApproval);
    else if (status) rows = rows.filter((row) => String(row.status || '').toLowerCase() === String(status).toLowerCase());
    if (search) {
      const term = String(search).trim().toLowerCase();
      rows = rows.filter((row) => [row.number, row.party, row.phone, row.by, row.note]
        .some((value) => String(value || '').toLowerCase().includes(term)));
    }
    rows.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const total = rows.length;
    return res.json({
      success: true,
      data: rows.slice((p - 1) * l, p * l),
      kinds: allowed.map((source) => ({ kind: source.kind, label: source.label, count: counts[source.kind] || 0 })),
      pagination: { currentPage: p, totalPages: Math.ceil(total / l), totalItems: total },
    });
  } catch (error) {
    return sendRouteError(res, error);
  }
});

// GET /api/v1/approvals/:id — full detail for the review screen: the request
// itself plus the underlying document (line items, dealer, credit exposure) so an
// approver can see exactly what they are being asked to approve without leaving
// the page.
router.get('/:id', readApprovalPermissions, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw routeError(422, 'Approval id is invalid.');
    const approval = await ApprovalRequest.findOne({ _id: req.params.id, branch: req.branchScope })
      .populate('requestedBy', 'name email')
      .populate('approvedBy', 'name email')
      .lean();
    if (!approval) throw routeError(404, 'Approval request not found.');
    if (!allowedApprovalTypes(req.user).includes(approval.type)) {
      throw routeError(403, 'Access denied for this approval type.');
    }
    const reference = await loadApprovalReferenceDetail(req.branchId, approval);
    return res.json({ success: true, data: { ...approval, reference } });
  } catch (error) {
    return sendRouteError(res, error);
  }
});

// POST /api/v1/approvals — create request
router.post('/', async (req, res) => {
  try {
    const data = pick(req.body || {}, CREATE_FIELDS);
    if (!Object.hasOwn(APPROVAL_TYPE_PERMISSIONS, data.type)) {
      throw routeError(422, 'Unsupported approval type.');
    }

    if (['sales_order_cancellation', 'sales_order_remaining_cancellation'].includes(data.type)) {
      throw routeError(422, 'Use the owning Sales Order cancellation-request endpoint.');
    }
    if (['purchase_order', 'stock_adjustment', 'physical_stock_audit'].includes(data.type)) {
      throw routeError(422, 'Use the owning document submit endpoint to create this approval request.');
    }
    const referenceNumber = await validateApprovalReference(
      req.branchId,
      data.type,
      data.referenceModel,
      data.referenceId
    );
    data.branch = req.branchId;
    data.requestedBy = req.user._id;
    data.requestedByName = req.user.name;
    data.status = 'pending';
    data.requestNumber = await generateBranchNumber(req.branchId, 'approval', new Date());
    if (referenceNumber) data.referenceNumber = referenceNumber;

    const approval = await ApprovalRequest.create(data);
    return res.status(201).json({ success: true, message: 'Approval request submitted.', data: approval });
  } catch (error) {
    return sendRouteError(res, error);
  }
});

const actionApproval = async (req, res, nextStatus) => {
  let remarks;
  try {
    remarks = validateActionBody(req.body);
  } catch (error) {
    return sendRouteError(res, error);
  }

  // Durable stock workflows must always execute their domain action; generic approval
  // is never allowed to update only the ApprovalRequest status.
  try {
    const current = await ApprovalRequest.findOne({ _id: req.params.id, branch: req.branchScope }).lean();
    if (current && ['stock_adjustment', 'physical_stock_audit'].includes(current.type)) {
      if (!canActionApproval(req.user, current)) throw routeError(403, 'Access denied for this approval type.');
      if (current.status !== 'pending') throw routeError(409, 'Already actioned.');
      const domainResult = current.type === 'stock_adjustment'
        ? await actionStockAdjustmentApproval({ branchId: req.branchScope, actorId: req.user._id, adjustmentId: current.referenceId, nextStatus, remarks, approvalRequestId: current._id })
        : await actionPhysicalAuditApproval({ branchId: req.branchScope, actorId: req.user._id, auditId: current.referenceId, nextStatus, remarks, approvalRequestId: current._id });
      const updatedApproval = await ApprovalRequest.findById(current._id).lean();
      return res.json({
        success: true,
        message: nextStatus === 'approved' ? 'Approved and domain posting completed.' : 'Rejected without stock posting.',
        data: updatedApproval,
        domainDocument: domainResult.document,
        affectedStockIds: domainResult.stocks || [],
        movementIds: domainResult.movements || [],
      });
    }
  } catch (error) {
    return sendRouteError(res, error);
  }

  const session = await mongoose.startSession();
  let approval;
  try {
    await session.withTransaction(async () => {
      const current = await ApprovalRequest.findOne({ _id: req.params.id, branch: req.branchScope }).session(session);
      if (!current) throw routeError(404, 'Not found.');
      if (!canActionApproval(req.user, current)) {
        throw routeError(403, 'Access denied for this approval type.');
      }
      if (current.status !== 'pending') throw routeError(409, 'Already actioned.');

      if (current.type === 'sales_order_remaining_cancellation') {
        const result = await actionSalesOrderRemainingCancellation({
          branchId: req.branchScope,
          orderId: current.referenceId,
          approvalRequestId: current._id,
          actorId: req.user._id,
          nextStatus,
          remarks,
          session,
        });
        approval = result.approval;
        return;
      }

      const purchaseOrderAction = current.type === 'purchase_order'
        && current.referenceModel === 'PurchaseOrder'
        && current.referenceId;
      if (purchaseOrderAction) {
        const result = await actionPurchaseOrderApproval({
          branchId: req.branchScope,
          poId: current.referenceId,
          actorId: req.user._id,
          nextStatus,
          remarks,
          session,
          approvalRequestId: current._id,
        });
        approval = await ApprovalRequest.findById(current._id).session(session);
        if (!approval || approval.status !== nextStatus || result.po.status !== nextStatus) {
          throw routeError(409, 'Purchase order and approval request could not be synchronized.');
        }
        return;
      }

      const cancellationAction = current.type === 'sales_order_cancellation'
        && current.referenceModel === 'SalesOrder'
        && current.referenceId;
      const autoActionSalesOrder = ['sales_order', 'credit_limit', 'rate_override', 'discount'].includes(current.type)
        && current.referenceModel === 'SalesOrder'
        && current.referenceId;
      const autoActionQuotation = current.type === 'quotation'
        && current.referenceModel === 'Quotation'
        && current.referenceId;
      let referencedSalesOrder = null;
      let referencedQuotation = null;

      if (cancellationAction) {
        referencedSalesOrder = await SalesOrder.findOne({
          _id: current.referenceId,
          branch: req.branchScope,
          cancellationRequestStatus: 'pending',
          status: { $in: ['confirmed', 'approved', 'processing'] },
        }).session(session).lean();
        if (!referencedSalesOrder) throw routeError(409, 'Referenced Sales Order is unavailable or no longer pending cancellation.');
        if ((referencedSalesOrder.items || []).some(item => Number(item.dispatchedQuantity || 0) > 0)) {
          throw routeError(409, 'A partially dispatched Sales Order cannot be cancelled wholesale.');
        }
      }

      if (autoActionSalesOrder) {
        referencedSalesOrder = await SalesOrder.findOne({
          _id: current.referenceId,
          branch: req.branchScope,
          approvalStatus: 'pending',
        }).session(session).lean();
        if (!referencedSalesOrder) throw routeError(409, 'Referenced sales order is unavailable or no longer pending approval.');
      }
      if (autoActionQuotation) {
        referencedQuotation = await Quotation.findOne({
          _id: current.referenceId,
          branch: req.branchScope,
          status: 'pending_approval',
          approvalStatus: 'pending',
        }).session(session).lean();
        if (!referencedQuotation) throw routeError(409, 'Referenced quotation is unavailable or no longer pending approval.');
      }

      if (current.isAutomatic) {
        const referencedDocument = referencedSalesOrder || referencedQuotation;
        const currentExposure = approvalExposureFingerprint(referencedDocument);
        if (!current.exposureFingerprint || current.exposureFingerprint !== currentExposure) {
          throw routeError(409, 'The referenced document changed after this request was created. Review the latest approval request.');
        }
      }

      const actionedAt = new Date();
      approval = await ApprovalRequest.findOneAndUpdate(
        { _id: current._id, branch: req.branchScope, status: 'pending' },
        {
          $set: {
            status: nextStatus,
            approvedBy: req.user._id,
            approvedAt: actionedAt,
            approvalRemarks: remarks,
          },
        },
        { new: true, runValidators: true, session }
      );
      if (!approval) throw routeError(409, 'Approval was actioned by another request.');

      if (cancellationAction) {
        if (nextStatus === 'approved') {
          await releaseSalesOrderReservation(current.referenceId, { session, actor: req.user._id });
          await PickList.updateMany(
            { branch: req.branchScope, salesOrder: current.referenceId, stockConsumedAt: null },
            {
              $set: {
                status: 'cancelled', stockReserved: false, reservationState: 'released',
                reservationReleasedAt: actionedAt, cancellationProcessing: false,
              },
              $unset: { dispatchTrip: 1, tripClaimedAt: 1 },
            },
            { session }
          );
          const cancelledOrder = await SalesOrder.findOneAndUpdate(
            {
              _id: current.referenceId,
              branch: req.branchScope,
              cancellationRequestStatus: 'pending',
              status: { $in: ['confirmed', 'approved', 'processing'] },
            },
            {
              $set: {
                status: 'cancelled', cancellationRequestStatus: 'approved',
                cancellationReason: current.reason || current.description || '',
                tallySyncStatus: referencedSalesOrder.tallySyncStatus === 'synced' ? 'pending' : referencedSalesOrder.tallySyncStatus,
              },
              $push: { modificationLogs: { field: 'status', oldValue: referencedSalesOrder.status, newValue: 'cancelled', changedBy: req.user._id, changedAt: actionedAt, reason: current.reason || current.description || '' } },
            },
            { new: true, runValidators: true, session }
          );
          if (!cancelledOrder) throw routeError(409, 'Sales Order cancellation state changed before approval was applied.');
          await ApprovalRequest.updateMany(
            { branch: req.branchScope, referenceModel: 'SalesOrder', referenceId: current.referenceId, type: 'sales_order', status: 'pending' },
            { $set: { status: 'cancelled' } },
            { session }
          );
          if (cancelledOrder.dealer) {
            const originalPostingKey = `sales-order:${cancelledOrder._id}:confirmed`;
            const originalPosting = await DealerLedger.findOne({ branch: req.branchScope, dealer: cancelledOrder.dealer, postingKey: originalPostingKey }).session(session).select('_id').lean();
            if (originalPosting) {
              await postSubledgerEntry({
                session, branch: req.branchId, partyType: 'dealer', partyId: cancelledOrder.dealer,
                postingKey: `sales-order:${cancelledOrder._id}:cancelled`, reversalOfPostingKey: originalPostingKey,
                entryType: 'credit_note', entryDate: actionedAt,
                description: `Cancellation reversal for Sales Order ${cancelledOrder.orderNumber}`,
                referenceNumber: cancelledOrder.orderNumber, referenceModel: 'SalesOrder', referenceId: cancelledOrder._id, createdBy: req.user._id,
              });
            }
          }
        } else {
          const rejectedOrder = await SalesOrder.findOneAndUpdate(
            { _id: current.referenceId, branch: req.branchScope, cancellationRequestStatus: 'pending' },
            { $set: { cancellationRequestStatus: 'rejected' } },
            { new: true, session }
          );
          if (!rejectedOrder) throw routeError(409, 'Sales Order cancellation state changed before rejection was applied.');
        }
      }

      if (autoActionSalesOrder) {
        const reasonType = current.type === 'credit_limit'
          ? 'credit_limit'
          : ['rate_override', 'discount'].includes(current.type)
            ? 'below_minimum_price'
            : null;
        const updatedReasons = (referencedSalesOrder.approvalReasons || []).map((reason) => ({
          ...reason,
          status: !reasonType || reason.type === reasonType ? nextStatus : reason.status,
        }));
        const aggregateStatus = updatedReasons.length
          ? updatedReasons.some((reason) => reason.status === 'rejected')
            ? 'rejected'
            : updatedReasons.some((reason) => reason.status !== 'approved')
              ? 'pending'
              : 'approved'
          : nextStatus;
        const setFields = {
          approvalStatus: aggregateStatus,
          approvalReasons: updatedReasons,
          approvalRemarks: remarks,
        };
        if (aggregateStatus === 'approved') {
          setFields.approvedBy = req.user._id;
          setFields.approvalDate = actionedAt;
        }
        const salesOrderUpdate = aggregateStatus === 'approved'
          ? { $set: setFields }
          : { $set: setFields, $unset: { approvedBy: 1, approvalDate: 1 } };
        const updatedOrder = await SalesOrder.findOneAndUpdate(
          { _id: current.referenceId, branch: req.branchScope, approvalStatus: 'pending' },
          salesOrderUpdate,
          { new: true, runValidators: true, session }
        );
        if (!updatedOrder) throw routeError(409, 'Referenced sales order approval state changed.');
        if (aggregateStatus === 'rejected' && updatedOrder.reservationStatus === 'reserved') {
          await releaseSalesOrderReservation(updatedOrder._id, { session, actor: req.user._id });
        }
        if (aggregateStatus === 'approved' && updatedOrder.confirmationRequested && updatedOrder.status === 'draft') {
          await reserveSalesOrderInventory(updatedOrder, { session, actor: req.user._id });
          updatedOrder.status = 'confirmed';
          await updatedOrder.save({ session });
          if (updatedOrder.dealer && updatedOrder.grandTotal > 0) {
            await postSubledgerEntry({
              session, branch: req.branchId, partyType: 'dealer', partyId: updatedOrder.dealer,
              amount: updatedOrder.grandTotal, side: 'debit', postingKey: `sales-order:${updatedOrder._id}:confirmed`,
              entryType: 'invoice', entryDate: updatedOrder.orderDate,
              description: `Receivable for Sales Order ${updatedOrder.orderNumber}`,
              referenceNumber: updatedOrder.orderNumber, referenceModel: 'SalesOrder', referenceId: updatedOrder._id, createdBy: req.user._id,
            });
          }
        }
      }

      if (autoActionQuotation) {
        const updatedReasons = (referencedQuotation.approvalReasons || []).map((reason) => ({
          ...reason,
          status: nextStatus,
        }));
        const setFields = {
          status: nextStatus === 'approved' ? 'approved' : 'pending_approval',
          approvalStatus: nextStatus,
          approvalReasons: updatedReasons,
          approvalRemarks: remarks,
        };
        if (nextStatus === 'approved') {
          setFields.approvedBy = req.user._id;
          setFields.approvalDate = actionedAt;
          setFields.stockQueuedAt = referencedQuotation.stockQueuedAt || actionedAt;
        }
        const quotationUpdate = nextStatus === 'approved'
          ? { $set: setFields }
          : { $set: setFields, $unset: { approvedBy: 1, approvalDate: 1 } };
        const updatedQuotation = await Quotation.findOneAndUpdate(
          {
            _id: current.referenceId,
            branch: req.branchScope,
            status: 'pending_approval',
            approvalStatus: 'pending',
          },
          quotationUpdate,
          { new: true, runValidators: true, session }
        );
        if (!updatedQuotation) throw routeError(409, 'Referenced quotation approval state changed.');
      }
    });

    return res.json({
      success: true,
      message: nextStatus === 'approved' ? 'Approved.' : 'Rejected.',
      data: approval,
    });
  } catch (error) {
    return sendRouteError(res, error);
  } finally {
    await session.endSession();
  }
};

// PATCH /api/v1/approvals/:id/approve
router.patch('/:id/approve', (req, res) => actionApproval(req, res, 'approved'));

// PATCH /api/v1/approvals/:id/reject
router.patch('/:id/reject', (req, res) => actionApproval(req, res, 'rejected'));

export default router;
