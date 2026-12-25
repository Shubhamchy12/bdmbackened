import { Router } from 'express';
import mongoose from 'mongoose';
import Dealer from '../models/Dealer.js';
import Customer from '../models/Customer.js';
import SalesOrder from '../models/SalesOrder.js';
import Invoice from '../models/Invoice.js';
import Payment from '../models/Payment.js';
import Complaint from '../models/Complaint.js';
import Quotation from '../models/Quotation.js';
import Lead from '../models/Lead.js';
import '../models/User.js';
import '../models/DealerType.js';
import '../models/DealerCategory.js';
import { protect, requirePermission } from '../middleware/auth.js';
import {
  parseMobile, mobileVariants, dealerMobileFilter, dealerScopeFilter, withAnd,
} from '../utils/dealerLookup.js';

const router = Router();
router.use(protect);

// Order statuses. Draft orders are not yet placed, cancelled/expired never happened.
const EXCLUDED_ORDER_STATUSES = ['draft', 'cancelled', 'expired'];
// Placed but not yet delivered.
const PENDING_ORDER_STATUSES = ['confirmed', 'approved', 'processing', 'partial_dispatch', 'partially_closed', 'dispatched'];
const CLOSED_COMPLAINT_STATUSES = ['resolved', 'closed', 'rejected', 'return_reversed'];
const LIST_LIMIT = 20;

const customerMobileFilter = (mobile) => {
  const variants = mobileVariants(mobile);
  return { $or: [{ contactNumber: { $in: variants } }, { whatsappNumber: { $in: variants } }] };
};

// Invoices: billing documents only (not proforma / delivery challan / credit or debit notes),
// sales side (gstType output), and not draft or cancelled.
const INVOICE_TYPES = ['tax_invoice', 'retail_invoice'];
const EXCLUDED_INVOICE_STATUSES = ['draft', 'cancelled'];
const INVOICE_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

const invoiceBase = (partyFilter) => ({
  ...partyFilter,
  gstType: 'output',
  invoiceType: { $in: INVOICE_TYPES },
  status: { $nin: EXCLUDED_INVOICE_STATUSES },
});

const buildInvoiceData = async (partyFilter) => {
  const match = invoiceBase(partyFilter);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dueExpr = { $max: [{ $ifNull: ['$balanceAmount', 0] }, 0] };
  const overdueCond = { $and: [{ $gt: [dueExpr, 0] }, { $ne: [{ $type: '$dueDate' }, 'missing'] }, { $lt: ['$dueDate', startOfToday] }] };

  const [list, summaryAgg, billedAgg] = await Promise.all([
    Invoice.find(match).sort({ invoiceDate: -1 }).limit(INVOICE_LIMIT)
      .select('invoiceNumber invoiceDate dueDate orderNumber salesOrder grandTotal paidAmount balanceAmount paymentStatus status items.productName items.productCode items.quantity items.unit items.rate items.totalAmount')
      .lean(),
    Invoice.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalInvoiced: { $sum: '$grandTotal' },
          totalPaid: { $sum: '$paidAmount' },
          totalDue: { $sum: dueExpr },
          overdueAmount: { $sum: { $cond: [overdueCond, dueExpr, 0] } },
          overdueCount: { $sum: { $cond: [overdueCond, 1, 0] } },
          oldestDueDate: { $min: { $cond: [{ $gt: [dueExpr, 0] }, '$dueDate', null] } },
        },
      },
    ]),
    Invoice.aggregate([
      { $match: match },
      { $unwind: '$items' },
      { $group: { _id: { product: '$items.product', unit: '$items.unit' }, billedQuantity: { $sum: '$items.quantity' } } },
    ]),
  ]);

  const invoices = list.map((i) => {
    const balance = Math.max(i.balanceAmount || 0, 0);
    const daysOverdue = balance > 0 && i.dueDate && new Date(i.dueDate) < startOfToday
      ? Math.max(1, Math.floor((startOfToday - new Date(i.dueDate)) / DAY_MS))
      : 0;
    return {
      _id: i._id,
      invoiceNumber: i.invoiceNumber,
      invoiceDate: i.invoiceDate,
      dueDate: i.dueDate || null,
      orderNumber: i.orderNumber || '',
      grandTotal: i.grandTotal || 0,
      paidAmount: i.paidAmount || 0,
      balanceAmount: balance,
      paymentStatus: i.paymentStatus,
      status: i.status,
      overdue: daysOverdue > 0,
      daysOverdue,
      items: (i.items || []).map((it) => ({
        productName: it.productName, productCode: it.productCode, quantity: it.quantity,
        unit: it.unit, rate: it.rate, totalAmount: it.totalAmount,
      })),
    };
  });

  const s = summaryAgg[0] || {};
  const invoiceSummary = {
    count: s.count || 0,
    totalInvoiced: s.totalInvoiced || 0,
    totalPaid: s.totalPaid || 0,
    totalDue: s.totalDue || 0,
    overdueAmount: s.overdueAmount || 0,
    overdueCount: s.overdueCount || 0,
    oldestDueDate: s.oldestDueDate || null,
    excludedStatuses: EXCLUDED_INVOICE_STATUSES,
    invoiceTypes: INVOICE_TYPES,
  };

  const billed = new Map(billedAgg.map((b) => [`${b._id.product}|${b._id.unit}`, b.billedQuantity]));
  return { invoices, invoiceSummary, billed };
};

// Attach billed quantity (from non-cancelled invoices) to each purchased item and,
// when invoices exist, use the invoice amount due as the balance.
const applyInvoiceData = (details, { invoices, invoiceSummary, billed }) => {
  details.invoices = invoices;
  details.invoiceSummary = invoiceSummary;
  details.itemsPurchased = details.itemsPurchased.map((i) => ({
    ...i, billedQuantity: billed.get(`${i.product}|${i.unit}`) || 0,
  }));
  if (invoiceSummary.count > 0) details.orderSummary.balance = invoiceSummary.totalDue;
  return details;
};

const buildDealerDetails = async (dealer) => {
  const details = await buildDealerDetailsBase(dealer);
  return applyInvoiceData(details, await buildInvoiceData({ dealer: dealer._id }));
};

const buildDealerDetailsBase = async (dealer) => {
  const dealerId = dealer._id;
  const orderBase = { dealer: dealerId };
  const placed = { ...orderBase, status: { $nin: EXCLUDED_ORDER_STATUSES } };
  const pending = { ...orderBase, status: { $in: PENDING_ORDER_STATUSES } };

  const [summaryAgg, pendingOrders, recentOrders, items, paidAgg, recentPayments, complaints, openComplaints] = await Promise.all([
    SalesOrder.aggregate([
      { $match: placed },
      { $group: { _id: null, totalOrders: { $sum: 1 }, totalAmount: { $sum: '$grandTotal' } } },
    ]),
    SalesOrder.find(pending).sort({ orderDate: -1 }).limit(100)
      .select('orderNumber orderDate status paymentStatus grandTotal items.quantity').lean(),
    SalesOrder.find(orderBase).sort({ orderDate: -1 }).limit(LIST_LIMIT)
      .select('orderNumber orderDate status paymentStatus grandTotal items.quantity').lean(),
    SalesOrder.aggregate([
      { $match: placed },
      { $unwind: '$items' },
      {
        $group: {
          _id: { product: '$items.product', unit: '$items.unit' },
          productName: { $last: '$items.productName' },
          productCode: { $last: '$items.productCode' },
          totalQuantity: { $sum: '$items.quantity' },
          totalAmount: { $sum: '$items.totalAmount' },
          orderCount: { $sum: 1 },
          lastPurchasedAt: { $max: '$orderDate' },
        },
      },
      { $sort: { totalAmount: -1 } },
      { $limit: 200 },
    ]),
    Payment.aggregate([
      { $match: { dealer: dealerId, paymentType: 'dealer_receipt', status: 'confirmed' } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    Payment.find({ dealer: dealerId, paymentType: 'dealer_receipt' }).sort({ paymentDate: -1 }).limit(LIST_LIMIT)
      .select('paymentNumber paymentDate paymentMode amount status').lean(),
    Complaint.find({ dealer: dealerId }).sort({ createdAt: -1 }).limit(LIST_LIMIT)
      .select('complaintNumber createdAt category priority status').lean(),
    Complaint.countDocuments({ dealer: dealerId, status: { $nin: CLOSED_COMPLAINT_STATUSES } }),
  ]);

  const shapeOrder = (o) => ({
    _id: o._id, orderNumber: o.orderNumber, orderDate: o.orderDate, status: o.status,
    paymentStatus: o.paymentStatus, grandTotal: o.grandTotal || 0, itemCount: (o.items || []).length,
  });
  const pendingTotal = await SalesOrder.aggregate([
    { $match: pending },
    { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: '$grandTotal' } } },
  ]);

  const totalOrders = summaryAgg[0]?.totalOrders || 0;
  const totalAmount = summaryAgg[0]?.totalAmount || 0;
  const totalPaid = paidAgg[0]?.total || 0;

  return {
    type: 'dealer',
    profile: {
      _id: dealer._id,
      type: 'dealer',
      name: dealer.businessName,
      ownerName: dealer.ownerName || '',
      code: dealer.dealerCode,
      mobile: dealer.mobile,
      alternateMobile: dealer.alternateMobile || '',
      city: dealer.city || '',
      address: dealer.address || '',
      gstin: dealer.gstin || '',
      status: dealer.status,
      dealerType: dealer.dealerType?.name || '',
      category: dealer.dealerCategory?.name || '',
      creditLimit: dealer.creditLimit || 0,
      currentOutstanding: dealer.currentOutstanding || 0,
      assignedSalesExecutive: dealer.assignedSalesExecutive?.name || '',
    },
    orderSummary: {
      totalOrders,
      totalAmount,
      totalPaid,
      balance: dealer.currentOutstanding || 0,
      pendingOrders: pendingTotal[0]?.count || 0,
      pendingAmount: pendingTotal[0]?.amount || 0,
      pendingStatuses: PENDING_ORDER_STATUSES,
      excludedStatuses: EXCLUDED_ORDER_STATUSES,
    },
    pendingOrders: pendingOrders.map(shapeOrder),
    recentOrders: recentOrders.map(shapeOrder),
    itemsPurchased: items.map((i) => ({
      product: i._id.product, productName: i.productName, productCode: i.productCode, unit: i._id.unit,
      totalQuantity: i.totalQuantity, totalAmount: i.totalAmount, orderCount: i.orderCount, lastPurchasedAt: i.lastPurchasedAt,
    })),
    recentPayments,
    complaints,
    openComplaints,
  };
};

// Customer master records are linked to orders only through the phone number
// stored on the order (SalesOrder.customerPhone); there is no customer reference,
// and payments/complaints are recorded against dealers only.
// Invoices have no customer reference either; they are matched on Invoice.buyerPhone
// (non-dealer buyers only, so a dealer's invoices never leak in).
const buildCustomerDetails = async (customer, mobile) => {
  const details = await buildCustomerDetailsBase(customer, mobile);
  return applyInvoiceData(details, await buildInvoiceData({
    buyerPhone: { $in: mobileVariants(mobile) }, dealer: null,
  }));
};

const buildCustomerDetailsBase = async (customer, mobile) => {
  const orderBase = { customerPhone: { $in: mobileVariants(mobile) } };
  const placed = { ...orderBase, status: { $nin: EXCLUDED_ORDER_STATUSES } };
  const pending = { ...orderBase, status: { $in: PENDING_ORDER_STATUSES } };

  const [summaryAgg, pendingAgg, pendingOrders, recentOrders, items] = await Promise.all([
    SalesOrder.aggregate([{ $match: placed }, { $group: { _id: null, totalOrders: { $sum: 1 }, totalAmount: { $sum: '$grandTotal' } } }]),
    SalesOrder.aggregate([{ $match: pending }, { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: '$grandTotal' } } }]),
    SalesOrder.find(pending).sort({ orderDate: -1 }).limit(100)
      .select('orderNumber orderDate status paymentStatus grandTotal items.quantity').lean(),
    SalesOrder.find(orderBase).sort({ orderDate: -1 }).limit(LIST_LIMIT)
      .select('orderNumber orderDate status paymentStatus grandTotal items.quantity').lean(),
    SalesOrder.aggregate([
      { $match: placed },
      { $unwind: '$items' },
      {
        $group: {
          _id: { product: '$items.product', unit: '$items.unit' },
          productName: { $last: '$items.productName' },
          productCode: { $last: '$items.productCode' },
          totalQuantity: { $sum: '$items.quantity' },
          totalAmount: { $sum: '$items.totalAmount' },
          orderCount: { $sum: 1 },
          lastPurchasedAt: { $max: '$orderDate' },
        },
      },
      { $sort: { totalAmount: -1 } },
      { $limit: 200 },
    ]),
  ]);

  const shapeOrder = (o) => ({
    _id: o._id, orderNumber: o.orderNumber, orderDate: o.orderDate, status: o.status,
    paymentStatus: o.paymentStatus, grandTotal: o.grandTotal || 0, itemCount: (o.items || []).length,
  });

  return {
    type: 'customer',
    profile: {
      _id: customer._id,
      type: 'customer',
      name: customer.name,
      ownerName: '',
      code: customer.customerCode || '',
      mobile: customer.contactNumber,
      alternateMobile: customer.whatsappNumber || '',
      city: customer.city || '',
      address: customer.billingAddress || customer.deliveryAddress || '',
      gstin: customer.gstin || '',
      status: customer.status,
      dealerType: customer.customerType || '',
      category: customer.customerCategory || '',
      creditLimit: customer.creditLimit || 0,
      currentOutstanding: customer.currentOutstanding || 0,
      assignedSalesExecutive: customer.assignedSalesExecutive?.name || '',
    },
    orderSummary: {
      totalOrders: summaryAgg[0]?.totalOrders || 0,
      totalAmount: summaryAgg[0]?.totalAmount || 0,
      totalPaid: customer.totalPayments || 0,
      balance: customer.currentOutstanding || 0,
      pendingOrders: pendingAgg[0]?.count || 0,
      pendingAmount: pendingAgg[0]?.amount || 0,
      pendingStatuses: PENDING_ORDER_STATUSES,
      excludedStatuses: EXCLUDED_ORDER_STATUSES,
    },
    pendingOrders: pendingOrders.map(shapeOrder),
    recentOrders: recentOrders.map(shapeOrder),
    itemsPurchased: items.map((i) => ({
      product: i._id.product, productName: i.productName, productCode: i.productCode, unit: i._id.unit,
      totalQuantity: i.totalQuantity, totalAmount: i.totalAmount, orderCount: i.orderCount, lastPurchasedAt: i.lastPurchasedAt,
    })),
    recentPayments: [],
    complaints: [],
    openComplaints: 0,
  };
};

// "9876543210" -> regex that also matches "+91 98765-43210" style stored values.
const phoneRegex = (mobile) => new RegExp(`${mobile.split('').join('\\D*')}$`);
const branchPart = (req) => (req.branchScope ? { branch: req.branchScope } : {});

// Quotations for this number (and dealer, if any). Sales executives see only their own.
const loadQuotations = async (req, mobile, dealerId) => {
  const rows = await Quotation.find({
    ...branchPart(req),
    ...(req.user.role === 'sales_executive' ? { createdBy: req.user._id } : {}),
    status: { $nin: ['split'] },
    $or: [{ customerPhone: phoneRegex(mobile) }, ...(dealerId ? [{ dealer: dealerId }] : [])],
  }).sort({ quotationDate: -1 }).limit(LIST_LIMIT)
    .select('quotationNumber quotationDate validUntil status grandTotal receivedAmount items.productName createdBy')
    .populate('createdBy', 'name').lean();
  return rows.map((q) => ({
    _id: q._id, quotationNumber: q.quotationNumber, quotationDate: q.quotationDate, validUntil: q.validUntil,
    status: q.status, grandTotal: q.grandTotal || 0, receivedAmount: q.receivedAmount || 0,
    balanceAmount: Math.max(0, (q.grandTotal || 0) - (q.receivedAmount || 0)),
    itemCount: (q.items || []).length, createdBy: q.createdBy?.name || '',
  }));
};

// No dealer / customer master record: build the view from the CRM lead and the
// quotations made for this number, so a walk-in customer is still found.
const buildLeadDetails = async (req, mobile) => {
  const leadFilter = {
    ...branchPart(req),
    $or: [{ phone: phoneRegex(mobile) }, { alternatePhone: phoneRegex(mobile) }],
    ...(req.user.role === 'sales_executive' ? { $and: [{ $or: [{ assignedTo: req.user._id }, { createdBy: req.user._id }] }] } : {}),
  };
  const [lead, quotations] = await Promise.all([
    Lead.findOne(leadFilter).sort({ createdAt: -1 }).populate('assignedTo', 'name').lean(),
    loadQuotations(req, mobile),
  ]);
  if (!lead && !quotations.length) return null;
  const latestQuote = quotations.length
    ? await Quotation.findById(quotations[0]._id).select('customerName customerAddress customerType deliveryPincode').lean()
    : null;
  const pseudo = {
    _id: lead?._id || quotations[0]._id,
    name: lead?.businessName || lead?.name || latestQuote?.customerName || 'Customer',
    customerCode: lead?.leadNumber || '',
    contactNumber: mobile,
    whatsappNumber: lead?.alternatePhone || '',
    city: lead?.city || '',
    billingAddress: lead?.address || latestQuote?.customerAddress || '',
    status: lead?.status || 'quotation',
    customerType: latestQuote?.customerType || 'retail',
    customerCategory: lead?.customerType || '',
    assignedSalesExecutive: lead?.assignedTo || null,
  };
  const details = await buildCustomerDetails(pseudo, mobile);
  details.type = 'lead';
  details.profile.type = 'lead';
  details.profile.ownerName = lead?.businessName ? lead.name : '';
  details.quotations = quotations;
  return details;
};

// GET /api/v1/customer-360/lookup?mobile=9876543210[&type=dealer|customer&id=<objectId>]
router.get('/lookup', requirePermission('lead.view'), async (req, res) => {
  try {
    const mobile = parseMobile(req.query.mobile);
    if (!mobile) {
      return res.status(400).json({ success: false, message: 'Enter the full 10-digit mobile number.' });
    }

    const { type, id } = req.query;
    if (type !== undefined || id !== undefined) {
      if (!['dealer', 'customer'].includes(type) || !mongoose.isValidObjectId(id)) {
        return res.status(400).json({ success: false, message: 'Invalid customer selection.' });
      }
    }

    const scope = dealerScopeFilter(req.user);
    const dealerQuery = (extra = {}) => withAnd(dealerMobileFilter(mobile), scope, extra);
    const customerQuery = (extra = {}) => withAnd(customerMobileFilter(mobile), extra);

    const loadDealer = (extra) => Dealer.findOne(dealerQuery(extra))
      .populate('dealerType', 'name').populate('dealerCategory', 'name').populate('assignedSalesExecutive', 'name').lean();
    const loadCustomer = (extra) => Customer.findOne(customerQuery(extra))
      .populate('assignedSalesExecutive', 'name').lean();

    const notFound = () => res.status(404).json({ success: false, message: 'No customer found for this number.' });

    const withQuotations = async (details, dealerId) => (details
      ? { ...details, quotations: await loadQuotations(req, mobile, dealerId) }
      : details);

    if (type === 'dealer') {
      const dealer = await loadDealer({ _id: id });
      if (!dealer) return notFound();
      return res.json({ success: true, data: { matches: [], details: await withQuotations(await buildDealerDetails(dealer), dealer._id) } });
    }
    if (type === 'customer') {
      const customer = await loadCustomer({ _id: id });
      if (!customer) return notFound();
      return res.json({ success: true, data: { matches: [], details: await withQuotations(await buildCustomerDetails(customer, mobile)) } });
    }

    const [dealers, customers] = await Promise.all([
      Dealer.find(dealerQuery()).limit(10).select('businessName dealerCode city').lean(),
      Customer.find(customerQuery()).limit(10).select('name customerCode city').lean(),
    ]);
    const matches = [
      ...dealers.map((d) => ({ id: d._id, type: 'dealer', name: d.businessName, code: d.dealerCode, city: d.city || '' })),
      ...customers.map((c) => ({ id: c._id, type: 'customer', name: c.name, code: c.customerCode || '', city: c.city || '' })),
    ];

    if (matches.length === 0) {
      // Not in Dealer / Customer master: fall back to the lead and its quotations.
      const leadDetails = await buildLeadDetails(req, mobile);
      if (!leadDetails) return notFound();
      return res.json({ success: true, data: { matches: [], details: leadDetails } });
    }
    if (matches.length > 1) return res.json({ success: true, data: { matches, details: null } });

    const only = matches[0];
    const details = only.type === 'dealer'
      ? await withQuotations(await buildDealerDetails(await loadDealer({ _id: only.id })), only.id)
      : await withQuotations(await buildCustomerDetails(await loadCustomer({ _id: only.id }), mobile));
    return res.json({ success: true, data: { matches, details } });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

export default router;
