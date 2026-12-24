import { Router } from 'express';
import mongoose from 'mongoose';
import Dealer from '../models/Dealer.js';
import Customer from '../models/Customer.js';
import SalesOrder from '../models/SalesOrder.js';
import Payment from '../models/Payment.js';
import Complaint from '../models/Complaint.js';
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

const buildDealerDetails = async (dealer) => {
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
const buildCustomerDetails = async (customer, mobile) => {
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

    if (type === 'dealer') {
      const dealer = await loadDealer({ _id: id });
      if (!dealer) return notFound();
      return res.json({ success: true, data: { matches: [], details: await buildDealerDetails(dealer) } });
    }
    if (type === 'customer') {
      const customer = await loadCustomer({ _id: id });
      if (!customer) return notFound();
      return res.json({ success: true, data: { matches: [], details: await buildCustomerDetails(customer, mobile) } });
    }

    const [dealers, customers] = await Promise.all([
      Dealer.find(dealerQuery()).limit(10).select('businessName dealerCode city').lean(),
      Customer.find(customerQuery()).limit(10).select('name customerCode city').lean(),
    ]);
    const matches = [
      ...dealers.map((d) => ({ id: d._id, type: 'dealer', name: d.businessName, code: d.dealerCode, city: d.city || '' })),
      ...customers.map((c) => ({ id: c._id, type: 'customer', name: c.name, code: c.customerCode || '', city: c.city || '' })),
    ];

    if (matches.length === 0) return notFound();
    if (matches.length > 1) return res.json({ success: true, data: { matches, details: null } });

    const only = matches[0];
    const details = only.type === 'dealer'
      ? await buildDealerDetails(await loadDealer({ _id: only.id }))
      : await buildCustomerDetails(await loadCustomer({ _id: only.id }), mobile);
    return res.json({ success: true, data: { matches, details } });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

export default router;
