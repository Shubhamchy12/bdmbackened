import SalesOrder from '../models/SalesOrder.js';
import SalesReturn from '../models/SalesReturn.js';
import PurchaseOrder from '../models/PurchaseOrder.js';
import PurchaseReturn from '../models/PurchaseReturn.js';
import GRN from '../models/GRN.js';
import Stock from '../models/Stock.js';
import Payment from '../models/Payment.js';
import Invoice from '../models/Invoice.js';
import DealerLedger from '../models/DealerLedger.js';
import SupplierLedger from '../models/SupplierLedger.js';
import PickList from '../models/PickList.js';
import DispatchTrip from '../models/DispatchTrip.js';
import Delivery from '../models/Delivery.js';
import ApprovalRequest from '../models/ApprovalRequest.js';
import Lead from '../models/Lead.js';
import Complaint from '../models/Complaint.js';
import Employee from '../models/Employee.js';
import Attendance from '../models/Attendance.js';
import Leave from '../models/Leave.js';
import ActivityLog from '../models/ActivityLog.js';
import Branch from '../models/Branch.js';
import Company from '../models/Company.js';
import mongoose from 'mongoose';
import { userHasPermission } from '../middleware/auth.js';

const DASHBOARD_TIMEZONE = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_SALES_STATUSES = { $nin: ['draft', 'cancelled', 'expired'] };

const SECTION_PERMISSIONS = Object.freeze({
  sales: ['reports.sales', 'sales.order.dashboard'],
  collections: ['reports.finance', 'finance.management', 'payment', 'dealer.ledger'],
  inventory: ['reports.inventory', 'stock.view'],
  purchase: ['reports.purchase', 'po.management', 'grn.entry', 'debit.note', 'supplier.ledger'],
  crm: ['lead.view', 'lead.followup', 'lead.app', 'complaint.management'],
  hr: ['reports.hr', 'hrms.management', 'attendance.master', 'leave.management'],
  warehouseDelivery: ['picking.management', 'sorting.management', 'dispatch.management', 'delivery.view', 'delivery.tracking'],
  profitability: ['reports.profit'],
  activity: ['activity.logs'],
});

const APPROVAL_TYPE_PERMISSIONS = Object.freeze({
  sales_order: 'sales.order.approve',
  sales_order_remaining_cancellation: 'sales.order.approve',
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

const hasAnyPermission = (user, permissions) => permissions.some((permission) => userHasPermission(user, permission));
const calendarBoundary = (year, month, day) => new Date(Date.UTC(year, month, day) - IST_OFFSET_MS);
const addDays = (date, days) => new Date(date.getTime() + (days * DAY_MS));
const dateKey = (date) => new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const countById = (rows = []) => Object.fromEntries(rows.map((row) => [row._id, row.count]));
const sumMetric = (row, field = 'total') => row?.[0]?.[field] || 0;
const periodMatch = (field, from, to) => ({ [field]: { $gte: from, $lt: to } });

// Parses a YYYY-MM-DD string as an IST calendar-day start. Returns null for
// anything malformed or impossible (e.g. 2026-02-31, which Date would silently
// roll forward into March).
const parseIstDay = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!match) return null;
  const boundary = calendarBoundary(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return dateKey(boundary) === `${match[1]}-${match[2]}-${match[3]}` ? boundary : null;
};

const PROFIT_PERIODS = new Set(['today', 'month', 'year', 'custom']);
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

// Resolves the Profitability date filter into a half-open IST range [from, to).
// Only Profitability is filtered: every other section reports fixed windows that
// are named in the card itself ("Today's Sales", "Last 7 Days"), so re-dating them
// from a global control would make those labels lie.
const resolveProfitRange = (periods, query = {}) => {
  const preset = String(query.profitPeriod || 'month').toLowerCase();
  if (!PROFIT_PERIODS.has(preset)) {
    throw badRequest('profitPeriod must be today, month, year, or custom.');
  }
  if (preset === 'today') return { preset, from: periods.today, to: periods.tomorrow };
  if (preset === 'year') return { preset, from: periods.yearStart, to: periods.nextYearStart };
  if (preset === 'month') return { preset, from: periods.monthStart, to: periods.nextMonthStart };

  const from = parseIstDay(query.profitFrom);
  const to = parseIstDay(query.profitTo);
  if (!from || !to) {
    throw badRequest('profitFrom and profitTo are required as YYYY-MM-DD for a custom profit period.');
  }
  if (to.getTime() < from.getTime()) throw badRequest('profitTo cannot be before profitFrom.');
  // `to` arrives as an inclusive day; advance it so the range covers that whole day.
  return { preset, from, to: addDays(to, 1) };
};

const getPeriods = () => {
  const now = new Date();
  const indianNow = new Date(now.getTime() + IST_OFFSET_MS);
  const year = indianNow.getUTCFullYear();
  const month = indianNow.getUTCMonth();
  const day = indianNow.getUTCDate();
  const today = calendarBoundary(year, month, day);
  return {
    now,
    today,
    tomorrow: addDays(today, 1),
    yesterday: addDays(today, -1),
    weekStart: addDays(today, -6),
    monthStart: calendarBoundary(year, month, 1),
    nextMonthStart: calendarBoundary(year, month + 1, 1),
    previousMonthStart: calendarBoundary(year, month - 1, 1),
    yearStart: calendarBoundary(year, 0, 1),
    nextYearStart: calendarBoundary(year + 1, 0, 1),
  };
};

const buildSales = async (scopeMatch, periods, user) => {
  const canReadReturns = hasAnyPermission(user, ['reports.sales', 'credit.note']);
  const [facets = {}] = await SalesOrder.aggregate([
    { $match: { ...scopeMatch, status: LIVE_SALES_STATUSES } },
    { $facet: {
      today: [{ $match: periodMatch('orderDate', periods.today, periods.tomorrow) }, { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }],
      yesterday: [{ $match: periodMatch('orderDate', periods.yesterday, periods.today) }, { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }],
      week: [{ $match: periodMatch('orderDate', periods.weekStart, periods.tomorrow) }, { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }],
      month: [{ $match: periodMatch('orderDate', periods.monthStart, periods.nextMonthStart) }, { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 }, average: { $avg: '$grandTotal' } } }],
      previousMonth: [{ $match: periodMatch('orderDate', periods.previousMonthStart, periods.monthStart) }, { $group: { _id: null, total: { $sum: '$grandTotal' } } }],
      year: [{ $match: periodMatch('orderDate', periods.yearStart, periods.nextYearStart) }, { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }],
      trend: [
        { $match: periodMatch('orderDate', periods.weekStart, periods.tomorrow) },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$orderDate', timezone: DASHBOARD_TIMEZONE } }, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ],
      branchWise: [
        { $match: periodMatch('orderDate', periods.monthStart, periods.nextMonthStart) },
        { $group: { _id: '$branch', total: { $sum: '$grandTotal' }, count: { $sum: 1 } } },
        { $lookup: { from: 'branches', localField: '_id', foreignField: '_id', as: 'branchInfo' } },
        { $project: { total: 1, count: 1, name: { $ifNull: [{ $first: '$branchInfo.name' }, 'Unknown branch'] } } },
        { $sort: { total: -1 } },
      ],
      dealerWise: [
        { $match: periodMatch('orderDate', periods.monthStart, periods.nextMonthStart) },
        { $group: { _id: { $ifNull: ['$dealer', '$customerName'] }, name: { $first: { $ifNull: ['$dealerName', '$customerName'] } }, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } },
        { $sort: { total: -1 } }, { $limit: 8 },
      ],
      channelWise: [
        { $match: periodMatch('orderDate', periods.monthStart, periods.nextMonthStart) },
        { $group: { _id: '$orderType', total: { $sum: '$grandTotal' }, count: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ],
      pending: [{ $match: { status: { $in: ['confirmed', 'approved', 'processing', 'partial_dispatch'] } } }, { $count: 'count' }],
    } },
  ]);

  const [returns, cancelledOrders] = await Promise.all([
    canReadReturns ? SalesReturn.aggregate([
      { $match: { ...scopeMatch, status: { $nin: ['draft', 'cancelled'] }, ...periodMatch('returnDate', periods.monthStart, periods.nextMonthStart) } },
      { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } },
    ]) : Promise.resolve([]),
    SalesOrder.countDocuments({ ...scopeMatch, status: 'cancelled', ...periodMatch('orderDate', periods.monthStart, periods.nextMonthStart) }),
  ]);

  const trendMap = new Map((facets.trend || []).map((row) => [row._id, row]));
  const weeklyTrend = Array.from({ length: 7 }, (_, index) => {
    const key = dateKey(addDays(periods.weekStart, index));
    return trendMap.get(key) || { _id: key, total: 0, count: 0 };
  });
  const monthSales = sumMetric(facets.month);
  const previousMonthSales = sumMetric(facets.previousMonth);

  return {
    available: true,
    todaySales: sumMetric(facets.today),
    todayOrders: facets.today?.[0]?.count || 0,
    yesterdaySales: sumMetric(facets.yesterday),
    weekSales: sumMetric(facets.week),
    monthSales,
    monthOrders: facets.month?.[0]?.count || 0,
    yearSales: sumMetric(facets.year),
    pendingOrders: facets.pending?.[0]?.count || 0,
    cancelledOrders,
    salesReturns: canReadReturns ? sumMetric(returns) : null,
    salesReturnCount: canReadReturns ? returns[0]?.count || 0 : null,
    averageOrderValue: facets.month?.[0]?.average || 0,
    monthGrowth: previousMonthSales > 0 ? Number((((monthSales - previousMonthSales) / previousMonthSales) * 100).toFixed(1)) : null,
    weeklyTrend,
    branchWise: facets.branchWise || [],
    dealerWise: facets.dealerWise || [],
    channelWise: facets.channelWise || [],
    warnings: canReadReturns ? [] : ['Sales-return totals are hidden because sales-report or credit-note permission is required.'],
  };
};

const buildCollections = async (scopeMatch, periods, user) => {
  const canReadPayments = hasAnyPermission(user, ['payment', 'reports.finance', 'finance.management']);
  const canReadOutstanding = hasAnyPermission(user, ['dealer.ledger', 'reports.finance', 'finance.management']);
  const [paymentRows, balances, orderAging, customerBalances, overdueInvoices] = await Promise.all([
    canReadPayments ? Payment.aggregate([
      { $match: { ...scopeMatch, paymentType: 'dealer_receipt', status: 'confirmed' } },
      { $facet: {
        today: [
          { $match: periodMatch('paymentDate', periods.today, periods.tomorrow) },
          { $group: { _id: '$paymentMode', total: { $sum: '$amount' }, count: { $sum: 1 } } },
          { $sort: { total: -1 } },
        ],
        month: [
          { $match: periodMatch('paymentDate', periods.monthStart, periods.nextMonthStart) },
          { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
        ],
      } },
    ]) : Promise.resolve([]),
    canReadOutstanding ? DealerLedger.aggregate([
      { $match: scopeMatch },
      { $group: { _id: '$dealer', name: { $last: '$dealerName' }, code: { $last: '$dealerCode' }, outstanding: { $sum: { $subtract: [{ $ifNull: ['$debit', 0] }, { $ifNull: ['$credit', 0] }] } } } },
      { $match: { outstanding: { $gt: 0 } } },
      { $sort: { outstanding: -1 } },
    ]) : Promise.resolve([]),
    canReadOutstanding ? SalesOrder.aggregate([
      { $match: { ...scopeMatch, status: LIVE_SALES_STATUSES, paymentStatus: { $in: ['pending', 'partial', 'overdue'] }, balanceAmount: { $gt: 0 } } },
      { $project: { balanceAmount: 1, paymentStatus: 1, ageDays: { $dateDiff: { startDate: '$orderDate', endDate: periods.now, unit: 'day' } } } },
      { $group: {
        _id: null,
        pendingOrders: { $sum: 1 },
        current: { $sum: { $cond: [{ $lte: ['$ageDays', 30] }, '$balanceAmount', 0] } },
        days31To60: { $sum: { $cond: [{ $and: [{ $gt: ['$ageDays', 30] }, { $lte: ['$ageDays', 60] }] }, '$balanceAmount', 0] } },
        days61To90: { $sum: { $cond: [{ $and: [{ $gt: ['$ageDays', 60] }, { $lte: ['$ageDays', 90] }] }, '$balanceAmount', 0] } },
        over90: { $sum: { $cond: [{ $gt: ['$ageDays', 90] }, '$balanceAmount', 0] } },
      } },
    ]) : Promise.resolve([]),
    canReadOutstanding ? SalesOrder.aggregate([
      { $match: {
        ...scopeMatch,
        status: LIVE_SALES_STATUSES,
        paymentStatus: { $in: ['pending', 'partial', 'overdue'] },
        balanceAmount: { $gt: 0 },
        customerName: { $exists: true, $nin: [null, ''] },
        $or: [{ dealer: null }, { dealer: { $exists: false } }],
      } },
      { $group: { _id: '$customerName', name: { $first: '$customerName' }, outstanding: { $sum: '$balanceAmount' }, count: { $sum: 1 } } },
      { $sort: { outstanding: -1 } }, { $limit: 8 },
    ]) : Promise.resolve([]),
    // Overdue is measured on the invoice, not the order: the invoice is what
    // carries a real dueDate (derived from payment terms) and a maintained
    // balanceAmount. dueDate < start of today means it was due yesterday or
    // earlier, so an invoice falling due today is not yet counted as overdue.
    // Proforma, delivery challans and credit/debit notes are excluded because
    // they are not receivables.
    canReadOutstanding ? Invoice.aggregate([
      { $match: {
        ...scopeMatch,
        status: { $nin: ['draft', 'cancelled'] },
        invoiceType: { $in: ['tax_invoice', 'retail_invoice'] },
        paymentStatus: { $in: ['pending', 'partial'] },
        balanceAmount: { $gt: 0 },
        dueDate: { $lt: periods.today },
      } },
      { $group: { _id: null, overdueAmount: { $sum: '$balanceAmount' }, overdueCount: { $sum: 1 } } },
    ]) : Promise.resolve([]),
  ]);

  const paymentFacets = paymentRows[0] || {};
  const modes = paymentFacets.today || [];
  const modeTotal = (selectedModes) => modes.filter((row) => selectedModes.includes(row._id)).reduce((sum, row) => sum + row.total, 0);
  const warnings = [
    'Overdue is counted from invoice due dates on unpaid tax and retail invoices. Ageing buckets are measured from the order date, so the two can differ when an order is invoiced later. Credit-day alerts and sales-executive collection remain unavailable: receipts do not store a branch-safe executive attribute.',
  ];
  if (!canReadPayments) warnings.push('Collection receipts are hidden because payment or finance-report permission is required.');
  if (!canReadOutstanding) warnings.push('Outstanding balances and ageing are hidden because dealer-ledger or finance-report permission is required.');
  return {
    available: true,
    todayCollection: canReadPayments ? modes.reduce((sum, row) => sum + row.total, 0) : null,
    monthCollection: canReadPayments ? paymentFacets.month?.[0]?.total || 0 : null,
    cashCollection: canReadPayments ? modeTotal(['cash']) : null,
    chequeCollection: canReadPayments ? modeTotal(['cheque']) : null,
    bankCollection: canReadPayments ? modeTotal(['upi', 'neft', 'rtgs', 'card', 'adjustment']) : null,
    pendingCollection: canReadOutstanding ? balances.reduce((sum, row) => sum + row.outstanding, 0) : null,
    overdueCollection: canReadOutstanding ? overdueInvoices[0]?.overdueAmount || 0 : null,
    pendingOrders: canReadOutstanding ? orderAging[0]?.pendingOrders || 0 : null,
    overdueOrders: canReadOutstanding ? overdueInvoices[0]?.overdueCount || 0 : null,
    dealerOutstanding: canReadOutstanding ? balances.slice(0, 8) : null,
    customerOutstanding: canReadOutstanding ? customerBalances : null,
    paymentModes: canReadPayments ? modes : null,
    billAging: canReadOutstanding ? {
      current: orderAging[0]?.current || 0,
      days31To60: orderAging[0]?.days31To60 || 0,
      days61To90: orderAging[0]?.days61To90 || 0,
      over90: orderAging[0]?.over90 || 0,
    } : null,
    salesExecutiveCollection: null,
    creditDaysExceededAlerts: null,
    warnings,
  };
};

const buildInventory = async (scopeMatch, periods) => {
  const valuationRate = { $cond: [{ $gt: ['$landingCost', 0] }, '$landingCost', '$purchaseRate'] };
  const [summary, productBalances, byWarehouse, aging, movement] = await Promise.all([
    Stock.aggregate([
      { $match: scopeMatch },
      { $group: {
        _id: null,
        totalQty: { $sum: '$totalQty' }, availableQty: { $sum: '$availableQty' }, reservedQty: { $sum: '$reservedQty' },
        blockedQty: { $sum: '$blockedQty' }, transitQty: { $sum: '$transitQty' }, damagedQty: { $sum: '$damagedQty' }, sampleQty: { $sum: '$sampleQty' },
        stockValue: { $sum: { $multiply: ['$availableQty', valuationRate] } },
      } },
    ]),
    Stock.aggregate([
      { $match: scopeMatch },
      { $group: { _id: '$product', availableQty: { $sum: '$availableQty' } } },
      { $group: {
        _id: null,
        products: { $sum: 1 },
        lowStockProducts: { $sum: { $cond: [{ $and: [{ $gt: ['$availableQty', 0] }, { $lte: ['$availableQty', 10] }] }, 1, 0] } },
        outOfStockProducts: { $sum: { $cond: [{ $lte: ['$availableQty', 0] }, 1, 0] } },
      } },
    ]),
    Stock.aggregate([
      { $match: scopeMatch },
      { $group: { _id: '$warehouse', availableQty: { $sum: '$availableQty' }, stockValue: { $sum: { $multiply: ['$availableQty', valuationRate] } } } },
      { $lookup: { from: 'warehouses', localField: '_id', foreignField: '_id', as: 'warehouseInfo' } },
      { $project: { availableQty: 1, stockValue: 1, name: { $ifNull: [{ $first: '$warehouseInfo.name' }, 'Unknown warehouse'] } } },
      { $sort: { stockValue: -1 } },
    ]),
    Stock.aggregate([
      { $match: scopeMatch },
      { $project: { availableQty: 1, lastMovement: { $ifNull: ['$lastSaleDate', { $ifNull: ['$lastGRNDate', '$createdAt'] }] } } },
      { $project: { availableQty: 1, ageDays: { $dateDiff: { startDate: '$lastMovement', endDate: periods.now, unit: 'day' } } } },
      { $group: {
        _id: null,
        under30: { $sum: { $cond: [{ $lte: ['$ageDays', 30] }, '$availableQty', 0] } },
        days31To90: { $sum: { $cond: [{ $and: [{ $gt: ['$ageDays', 30] }, { $lte: ['$ageDays', 90] }] }, '$availableQty', 0] } },
        days91To180: { $sum: { $cond: [{ $and: [{ $gt: ['$ageDays', 90] }, { $lte: ['$ageDays', 180] }] }, '$availableQty', 0] } },
        over180: { $sum: { $cond: [{ $gt: ['$ageDays', 180] }, '$availableQty', 0] } },
      } },
    ]),
    // Movement classification, judged per product (a product can hold several
    // stock rows across warehouse/shade/batch, so the most recent sale across all
    // of them is what counts) and only for stock we still physically hold.
    // daysSinceSale uses -1 as a "never sold" sentinel to avoid null comparisons.
    Stock.aggregate([
      { $match: scopeMatch },
      { $group: { _id: '$product', availableQty: { $sum: '$availableQty' }, lastSaleDate: { $max: '$lastSaleDate' } } },
      { $match: { availableQty: { $gt: 0 } } },
      { $project: {
        availableQty: 1,
        hasSale: { $ne: ['$lastSaleDate', null] },
        daysSinceSale: {
          $cond: [
            { $ne: ['$lastSaleDate', null] },
            { $dateDiff: { startDate: '$lastSaleDate', endDate: periods.now, unit: 'day' } },
            -1,
          ],
        },
      } },
      { $group: {
        _id: null,
        movingProducts: { $sum: { $cond: [{ $and: ['$hasSale', { $lte: ['$daysSinceSale', 90] }] }, 1, 0] } },
        slowMovingProducts: { $sum: { $cond: [{ $and: ['$hasSale', { $gt: ['$daysSinceSale', 90] }, { $lte: ['$daysSinceSale', 180] }] }, 1, 0] } },
        slowMovingQty: { $sum: { $cond: [{ $and: ['$hasSale', { $gt: ['$daysSinceSale', 90] }, { $lte: ['$daysSinceSale', 180] }] }, '$availableQty', 0] } },
        nonMovingProducts: { $sum: { $cond: [{ $or: [{ $not: ['$hasSale'] }, { $gt: ['$daysSinceSale', 180] }] }, 1, 0] } },
        nonMovingQty: { $sum: { $cond: [{ $or: [{ $not: ['$hasSale'] }, { $gt: ['$daysSinceSale', 180] }] }, '$availableQty', 0] } },
        neverSoldProducts: { $sum: { $cond: [{ $not: ['$hasSale'] }, 1, 0] } },
      } },
    ]),
  ]);

  return {
    available: true,
    ...(summary[0] || { totalQty: 0, availableQty: 0, reservedQty: 0, blockedQty: 0, transitQty: 0, damagedQty: 0, sampleQty: 0, stockValue: 0 }),
    products: productBalances[0]?.products || 0,
    lowStockProducts: productBalances[0]?.lowStockProducts || 0,
    outOfStockProducts: productBalances[0]?.outOfStockProducts || 0,
    byWarehouse,
    aging: aging[0] || { under30: 0, days31To90: 0, days91To180: 0, over180: 0 },
    movement: movement[0] || {
      movingProducts: 0, slowMovingProducts: 0, slowMovingQty: 0,
      nonMovingProducts: 0, nonMovingQty: 0, neverSoldProducts: 0,
    },
    warnings: ['Slow/non-moving is measured by days since the last recorded sale (slow: 91–180 days, non-moving: over 180 days or never sold) across products still in stock — not by true sales velocity. Ageing uses the latest recorded sale or GRN date.'],
  };
};

const buildPurchase = async (scopeMatch, periods, user) => {
  const canReadPurchaseOrders = hasAnyPermission(user, ['po.management', 'reports.purchase']);
  const canReadGrn = hasAnyPermission(user, ['grn.entry', 'reports.purchase']);
  const canReadReturns = hasAnyPermission(user, ['debit.note', 'reports.purchase']);
  const canReadSupplierLedger = hasAnyPermission(user, ['supplier.ledger', 'reports.purchase']);
  // Purchase value raised today / this month: every PO except draft, rejected or cancelled.
  const livePurchase = { ...scopeMatch, status: { $nin: ['draft', 'rejected', 'cancelled'] } };
  const [poStatuses, grnStatuses, returns, supplierBalances, purchaseValue] = await Promise.all([
    canReadPurchaseOrders ? PurchaseOrder.aggregate([{ $match: scopeMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]) : Promise.resolve([]),
    canReadGrn ? GRN.aggregate([{ $match: scopeMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]) : Promise.resolve([]),
    canReadReturns ? PurchaseReturn.aggregate([
      { $match: { ...scopeMatch, status: { $nin: ['draft', 'cancelled'] }, ...periodMatch('returnDate', periods.monthStart, periods.nextMonthStart) } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$grandTotal' } } },
    ]) : Promise.resolve([]),
    canReadSupplierLedger ? SupplierLedger.aggregate([
      { $match: scopeMatch },
      { $group: { _id: '$supplier', name: { $last: '$supplierName' }, outstanding: { $sum: { $subtract: [{ $ifNull: ['$credit', 0] }, { $ifNull: ['$debit', 0] }] } } } },
      { $match: { outstanding: { $gt: 0 } } },
      { $sort: { outstanding: -1 } },
    ]) : Promise.resolve([]),
    canReadPurchaseOrders ? PurchaseOrder.aggregate([
      { $match: { ...livePurchase, ...periodMatch('poDate', periods.monthStart, periods.nextMonthStart) } },
      { $facet: {
        month: [{ $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }],
        today: [
          { $match: periodMatch('poDate', periods.today, periods.tomorrow) },
          { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } },
        ],
      } },
    ]) : Promise.resolve([]),
  ]);
  const purchaseTotals = purchaseValue[0] || {};
  const po = countById(poStatuses);
  const grn = countById(grnStatuses);
  const warnings = ['Supplier invoice and scheme-due KPIs are unavailable because no dashboard-safe branch-owned source exists for those legacy features.'];
  if (!canReadPurchaseOrders) warnings.push('Purchase-order metrics are hidden because PO or purchase-report permission is required.');
  if (!canReadGrn) warnings.push('GRN metrics are hidden because GRN or purchase-report permission is required.');
  if (!canReadSupplierLedger) warnings.push('Supplier outstanding is hidden because supplier-ledger or purchase-report permission is required.');
  return {
    available: true,
    todayPurchase: canReadPurchaseOrders ? sumMetric(purchaseTotals.today) : null,
    todayPurchaseOrders: canReadPurchaseOrders ? sumMetric(purchaseTotals.today, 'count') : null,
    monthPurchase: canReadPurchaseOrders ? sumMetric(purchaseTotals.month) : null,
    monthPurchaseOrders: canReadPurchaseOrders ? sumMetric(purchaseTotals.month, 'count') : null,
    pendingPurchaseOrders: canReadPurchaseOrders ? (po.draft || 0) + (po.pending_approval || 0) : null,
    approvedPurchaseOrders: canReadPurchaseOrders ? po.approved || 0 : null,
    goodsInTransit: canReadPurchaseOrders ? (po.sent || 0) + (po.partial_received || 0) : null,
    grnPending: canReadGrn ? (grn.draft || 0) + (grn.verified || 0) : null,
    purchaseReturns: canReadReturns ? returns[0]?.count || 0 : null,
    purchaseReturnValue: canReadReturns ? returns[0]?.total || 0 : null,
    supplierOutstanding: canReadSupplierLedger ? supplierBalances.reduce((sum, row) => sum + row.outstanding, 0) : null,
    topSupplierOutstanding: canReadSupplierLedger ? supplierBalances.slice(0, 8) : null,
    supplierInvoicesPending: null,
    supplierSchemeDue: null,
    warnings,
  };
};

const buildWarehouseDelivery = async (scopeMatch, periods, user) => {
  const canReadPicking = hasAnyPermission(user, ['picking.management']);
  const canReadSorting = hasAnyPermission(user, ['sorting.management']);
  const canReadDispatch = hasAnyPermission(user, ['dispatch.management']);
  const canReadDelivery = hasAnyPermission(user, ['delivery.view', 'delivery.tracking']);
  const canReadPickLists = canReadPicking || canReadSorting || canReadDispatch;
  const [pickRows, tripRows, deliveryRows, deliveredToday, pendingPod] = await Promise.all([
    canReadPickLists ? PickList.aggregate([{ $match: { ...scopeMatch, status: { $ne: 'cancelled' } } }, { $group: { _id: '$status', count: { $sum: 1 } } }]) : Promise.resolve([]),
    canReadDispatch ? DispatchTrip.aggregate([{ $match: { ...scopeMatch, status: { $ne: 'cancelled' } } }, { $group: { _id: '$status', count: { $sum: 1 } } }]) : Promise.resolve([]),
    canReadDelivery ? Delivery.aggregate([{ $match: scopeMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]) : Promise.resolve([]),
    canReadDelivery ? Delivery.countDocuments({ ...scopeMatch, status: { $in: ['delivered', 'partially_delivered'] }, ...periodMatch('completionTime', periods.today, periods.tomorrow) }) : Promise.resolve(0),
    canReadDelivery ? Delivery.countDocuments({ ...scopeMatch, status: { $in: ['delivered', 'partially_delivered'] }, $or: [{ podImage: '' }, { podImage: { $exists: false } }] }) : Promise.resolve(0),
  ]);
  const picks = countById(pickRows);
  const trips = countById(tripRows);
  const deliveries = countById(deliveryRows);
  return {
    available: true,
    awaitingPicking: canReadPicking ? (picks.generated || 0) + (picks.assigned || 0) : null,
    underPicking: canReadPicking ? picks.in_progress || 0 : null,
    underSorting: canReadSorting ? (picks.picked || 0) + (picks.verified || 0) + (picks.sorted || 0) : null,
    readyForDispatch: canReadSorting || canReadDispatch ? (picks.packed || 0) + (picks.ready_for_dispatch || 0) : null,
    vehiclesUnderLoading: canReadDispatch ? trips.loading || 0 : null,
    deliveriesInProgress: canReadDelivery ? (deliveries.assigned || 0) + (deliveries.in_transit || 0) + (deliveries.reached || 0) : null,
    deliveredToday: canReadDelivery ? deliveredToday : null,
    failedDeliveries: canReadDelivery ? deliveries.failed || 0 : null,
    rescheduledDeliveries: canReadDelivery ? deliveries.rescheduled || 0 : null,
    pendingPod: canReadDelivery ? pendingPod : null,
  };
};

const buildCrm = async (scopeMatch, periods, user) => {
  const canReadLeads = hasAnyPermission(user, ['lead.view', 'lead.followup', 'lead.app']);
  const canReadComplaints = userHasPermission(user, 'complaint.management');
  const activeLeadStatuses = ['won', 'lost'];
  const terminalComplaintStatuses = ['resolved', 'closed', 'rejected'];

  const [leadRows, recentLeads, complaintRows, recentComplaints] = await Promise.all([
    canReadLeads ? Lead.aggregate([
      { $match: scopeMatch },
      { $facet: {
        totals: [{ $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $in: ['$status', activeLeadStatuses] }, 0, 1] } },
          won: { $sum: { $cond: [{ $eq: ['$status', 'won'] }, 1, 0] } },
          lost: { $sum: { $cond: [{ $eq: ['$status', 'lost'] }, 1, 0] } },
          hot: { $sum: { $cond: [{ $and: [{ $eq: ['$priority', 'hot'] }, { $not: [{ $in: ['$status', activeLeadStatuses] }] }] }, 1, 0] } },
          unassigned: { $sum: { $cond: [{ $and: [{ $eq: ['$assignmentStatus', 'unassigned'] }, { $not: [{ $in: ['$status', activeLeadStatuses] }] }] }, 1, 0] } },
          pending: { $sum: { $cond: [{ $and: [{ $eq: ['$assignmentStatus', 'pending'] }, { $not: [{ $in: ['$status', activeLeadStatuses] }] }] }, 1, 0] } },
        } }],
        today: [{ $match: periodMatch('createdAt', periods.today, periods.tomorrow) }, { $count: 'count' }],
        month: [{ $match: periodMatch('createdAt', periods.monthStart, periods.nextMonthStart) }, { $count: 'count' }],
        followupsToday: [{ $match: { status: { $nin: activeLeadStatuses }, ...periodMatch('nextFollowupDate', periods.today, periods.tomorrow) } }, { $count: 'count' }],
        overdueFollowups: [{ $match: { status: { $nin: activeLeadStatuses }, nextFollowupDate: { $lt: periods.today } } }, { $count: 'count' }],
        trend: [
          { $match: periodMatch('createdAt', periods.monthStart, periods.nextMonthStart) },
          { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: DASHBOARD_TIMEZONE } }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ],
        // Source mix, all-time within scope so it lines up with the totals block.
        // customerType is the field that actually carries the acquisition source
        // (walk_in, google_ads, facebook, instagram, online_enquiry, referral, …);
        // leadChannel is coarser and leadSource is free text.
        bySource: [
          { $group: { _id: { $ifNull: ['$customerType', 'other'] }, count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
        ],
      } },
    ]) : Promise.resolve([]),
    canReadLeads ? Lead.find(scopeMatch)
      .select('leadNumber name businessName city priority status assignmentStatus assignedToName nextFollowupDate createdAt')
      .sort({ createdAt: -1 }).limit(8).lean() : Promise.resolve(null),
    canReadComplaints ? Complaint.aggregate([
      { $match: scopeMatch },
      { $facet: {
        totals: [{ $group: {
          _id: null,
          total: { $sum: 1 },
          open: { $sum: { $cond: [{ $in: ['$status', terminalComplaintStatuses] }, 0, 1] } },
          critical: { $sum: { $cond: [{ $and: [{ $eq: ['$priority', 'critical'] }, { $not: [{ $in: ['$status', terminalComplaintStatuses] }] }] }, 1, 0] } },
        } }],
        today: [{ $match: periodMatch('complaintDate', periods.today, periods.tomorrow) }, { $count: 'count' }],
        month: [{ $match: periodMatch('complaintDate', periods.monthStart, periods.nextMonthStart) }, { $count: 'count' }],
        trend: [
          { $match: periodMatch('complaintDate', periods.monthStart, periods.nextMonthStart) },
          { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$complaintDate', timezone: DASHBOARD_TIMEZONE } }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ],
      } },
    ]) : Promise.resolve([]),
    canReadComplaints ? Complaint.find(scopeMatch)
      .select('complaintNumber dealerName category priority status assignedToName complaintDate createdAt')
      .sort({ complaintDate: -1, createdAt: -1 }).limit(8).lean() : Promise.resolve(null),
  ]);

  const lead = leadRows[0] || {};
  const leadTotals = lead.totals?.[0] || {};
  const complaints = complaintRows[0] || {};
  const complaintTotals = complaints.totals?.[0] || {};
  const warnings = [];
  if (!canReadLeads) warnings.push('Lead and follow-up metrics are hidden because lead-management permission is required.');
  if (!canReadComplaints) warnings.push('Complaint metrics are hidden because complaint-management permission is required.');

  return {
    available: true,
    totalLeads: canReadLeads ? leadTotals.total || 0 : null,
    todayLeads: canReadLeads ? lead.today?.[0]?.count || 0 : null,
    monthLeads: canReadLeads ? lead.month?.[0]?.count || 0 : null,
    activeLeads: canReadLeads ? leadTotals.active || 0 : null,
    wonLeads: canReadLeads ? leadTotals.won || 0 : null,
    lostLeads: canReadLeads ? leadTotals.lost || 0 : null,
    hotLeads: canReadLeads ? leadTotals.hot || 0 : null,
    unassignedLeads: canReadLeads ? leadTotals.unassigned || 0 : null,
    pendingLeads: canReadLeads ? leadTotals.pending || 0 : null,
    followupsToday: canReadLeads ? lead.followupsToday?.[0]?.count || 0 : null,
    overdueFollowups: canReadLeads ? lead.overdueFollowups?.[0]?.count || 0 : null,
    leadTrend: canReadLeads ? lead.trend || [] : null,
    leadsBySource: canReadLeads ? lead.bySource || [] : null,
    recentLeads,
    totalComplaints: canReadComplaints ? complaintTotals.total || 0 : null,
    todayComplaints: canReadComplaints ? complaints.today?.[0]?.count || 0 : null,
    monthComplaints: canReadComplaints ? complaints.month?.[0]?.count || 0 : null,
    openComplaints: canReadComplaints ? complaintTotals.open || 0 : null,
    criticalComplaints: canReadComplaints ? complaintTotals.critical || 0 : null,
    complaintTrend: canReadComplaints ? complaints.trend || [] : null,
    recentComplaints,
    warnings,
  };
};

const buildHr = async (scopeMatch, employeeScopeMatch, periods, user) => {
  const canReadEmployees = hasAnyPermission(user, ['reports.hr', 'hrms.management', 'employee.registration']);
  const canReadAttendance = hasAnyPermission(user, ['reports.hr', 'hrms.management', 'attendance.master']);
  const canReadLeaves = hasAnyPermission(user, ['reports.hr', 'hrms.management', 'attendance.master', 'leave.management']);

  const [employeeRows, attendanceRows, pendingLeaves, upcomingLeaves, pendingLeaveRows, upcomingLeaveRows] = await Promise.all([
    canReadEmployees ? Employee.aggregate([
      { $match: employeeScopeMatch },
      { $facet: {
        totals: [{ $group: {
          _id: null,
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ['$status', 'Active'] }, 1, 0] } },
          inactive: { $sum: { $cond: [{ $eq: ['$status', 'Inactive'] }, 1, 0] } },
          onNotice: { $sum: { $cond: [{ $eq: ['$status', 'On Notice'] }, 1, 0] } },
          terminated: { $sum: { $cond: [{ $eq: ['$status', 'Terminated'] }, 1, 0] } },
          // Still serving probation: an active employee whose probation end date
          // has not passed yet. Employees with no probationEndDate are excluded.
          onProbation: { $sum: { $cond: [{ $and: [
            { $eq: ['$status', 'Active'] },
            { $ne: ['$probationEndDate', null] },
            { $gte: ['$probationEndDate', periods.today] },
          ] }, 1, 0] } },
        } }],
        departments: [{ $group: { _id: { $ifNull: ['$department', 'Unassigned'] }, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }],
      } },
    ]) : Promise.resolve([]),
    canReadAttendance ? Attendance.aggregate([
      { $match: { ...scopeMatch, ...periodMatch('date', periods.today, periods.tomorrow) } },
      { $group: { _id: '$status', count: { $sum: 1 }, totalHours: { $sum: { $ifNull: ['$totalHours', 0] } } } },
      { $sort: { count: -1, _id: 1 } },
    ]) : Promise.resolve(null),
    canReadLeaves ? Leave.countDocuments({ ...scopeMatch, status: 'Pending' }) : Promise.resolve(null),
    canReadLeaves ? Leave.countDocuments({ ...scopeMatch, status: 'Approved', toDate: { $gte: periods.today } }) : Promise.resolve(null),
    canReadLeaves ? Leave.find({ ...scopeMatch, status: 'Pending' })
      .select('employee leaveType fromDate toDate days reason createdAt').populate('employee', 'name empId department')
      .sort({ createdAt: -1 }).limit(6).lean() : Promise.resolve(null),
    canReadLeaves ? Leave.find({ ...scopeMatch, status: 'Approved', toDate: { $gte: periods.today } })
      .select('employee leaveType fromDate toDate days').populate('employee', 'name empId department')
      .sort({ fromDate: 1 }).limit(6).lean() : Promise.resolve(null),
  ]);

  const employees = employeeRows[0] || {};
  const employeeTotals = employees.totals?.[0] || {};
  const warnings = [];
  if (!canReadEmployees) warnings.push('Employee metrics are hidden because employee or HR-report permission is required.');
  if (!canReadAttendance) warnings.push('Attendance metrics are hidden because attendance or HR-report permission is required.');
  if (!canReadLeaves) warnings.push('Leave metrics are hidden because leave or HR-report permission is required.');

  return {
    available: true,
    totalEmployees: canReadEmployees ? employeeTotals.total || 0 : null,
    activeEmployees: canReadEmployees ? employeeTotals.active || 0 : null,
    inactiveEmployees: canReadEmployees ? employeeTotals.inactive || 0 : null,
    onNoticeEmployees: canReadEmployees ? employeeTotals.onNotice || 0 : null,
    terminatedEmployees: canReadEmployees ? employeeTotals.terminated || 0 : null,
    onProbationEmployees: canReadEmployees ? employeeTotals.onProbation || 0 : null,
    departments: canReadEmployees ? employees.departments || [] : null,
    attendanceToday: canReadAttendance ? attendanceRows.reduce((sum, row) => sum + row.count, 0) : null,
    attendanceByStatus: attendanceRows,
    pendingLeaves,
    upcomingLeaves,
    pendingLeaveRows,
    upcomingLeaveRows,
    warnings,
  };
};

const buildActivity = async (scopeMatch, periods) => {
  const [rows = {}, recentLogs] = await Promise.all([
    ActivityLog.aggregate([
      { $match: scopeMatch },
      { $facet: {
        today: [{ $match: periodMatch('timestamp', periods.today, periods.tomorrow) }, { $count: 'count' }],
        period: [{ $match: periodMatch('timestamp', periods.weekStart, periods.tomorrow) }, { $count: 'count' }],
        actions: [
          { $match: periodMatch('timestamp', periods.weekStart, periods.tomorrow) },
          { $group: { _id: '$action', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } },
        ],
        modules: [
          { $match: periodMatch('timestamp', periods.weekStart, periods.tomorrow) },
          { $group: { _id: '$module', count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 10 },
        ],
      } },
    ]),
    ActivityLog.find(scopeMatch)
      .select('userName userRole action module recordTitle description device timestamp branch')
      .sort({ timestamp: -1 }).limit(10).lean(),
  ]);

  return {
    available: true,
    todayCount: rows.today?.[0]?.count || 0,
    periodCount: rows.period?.[0]?.count || 0,
    periodLabel: 'Last 7 days',
    actionDistribution: rows.actions || [],
    moduleDistribution: rows.modules || [],
    recentLogs,
    warnings: [],
  };
};

const buildProfitability = async (scopeMatch, range) => {
  const [sales, returns] = await Promise.all([
    SalesOrder.aggregate([
      { $match: { ...scopeMatch, status: LIVE_SALES_STATUSES, ...periodMatch('orderDate', range.from, range.to) } },
      { $group: { _id: null, grossSales: { $sum: '$grandTotal' }, discounts: { $sum: '$totalDiscount' }, tax: { $sum: '$totalTax' } } },
    ]),
    SalesReturn.aggregate([
      { $match: { ...scopeMatch, status: { $nin: ['draft', 'cancelled'] }, ...periodMatch('returnDate', range.from, range.to) } },
      { $group: { _id: null, total: { $sum: '$grandTotal' } } },
    ]),
  ]);
  const grossSales = sales[0]?.grossSales || 0;
  const salesReturns = returns[0]?.total || 0;
  return {
    available: true,
    // Echo the window actually used so the UI can label the figures and restore
    // the selected filter. `to` is reported as the inclusive last day.
    period: {
      preset: range.preset,
      from: dateKey(range.from),
      to: dateKey(addDays(range.to, -1)),
    },
    grossSales,
    salesReturns,
    netSales: grossSales - salesReturns,
    discounts: sales[0]?.discounts || 0,
    tax: sales[0]?.tax || 0,
    grossProfit: null,
    grossProfitPercent: null,
    estimatedNetProfit: null,
    categoryMargin: null,
    productMargin: null,
    dealerProfitability: null,
    warnings: ['Profit and margin KPIs are unavailable: sales lines do not retain immutable historical COGS. Revenue is live, but current stock rates are not presented as audited profit.'],
  };
};

export const getDashboardReport = async (req, res) => {
  const requestedScope = req.query.scope || (req.allBranches ? 'all' : 'branch');
  if (!['branch', 'all'].includes(requestedScope)) {
    return res.status(400).json({ success: false, message: 'scope must be branch or all.' });
  }
  if (requestedScope === 'all' && !req.hasGlobalBranchAccess && !req.allBranches) {
    return res.status(403).json({ success: false, message: 'All-branch dashboard access is limited to owners and super administrators.' });
  }

  // Company-wise view: a company has no column on transactions, so it is resolved
  // to the branches it trades from (Branch.companies) and the report is scoped to
  // those branches. Limited to roles that may see all branches.
  // Accepts one company (companyId) or several (companyIds=a,b,c); the report is
  // scoped to the union of their branches.
  const companyIds = [...new Set(
    String(req.query.companyIds || req.query.companyId || '').split(',').map((id) => id.trim()).filter(Boolean)
  )];
  const companyId = companyIds.length ? companyIds.join(',') : '';
  let companyInfo = null;
  let companyBranchIds = null;
  if (companyIds.length) {
    if (!req.hasGlobalBranchAccess && !req.allBranches) {
      return res.status(403).json({ success: false, message: 'Company-wise dashboard access is limited to owners and super administrators.' });
    }
    if (companyIds.some((id) => !mongoose.isValidObjectId(id))) {
      return res.status(400).json({ success: false, message: 'companyIds contains an invalid id.' });
    }
    const found = await Company.find({ _id: { $in: companyIds } }).select('legalName tradeName gstin').lean();
    if (!found.length) {
      return res.status(404).json({ success: false, message: 'Company not found.' });
    }
    companyInfo = found.length === 1
      ? found[0]
      : { tradeName: found.map((company) => company.tradeName || company.legalName).join(', '), count: found.length };
    const linked = await Branch.find({ companies: { $in: companyIds } }).select('_id').lean();
    companyBranchIds = linked.map((branch) => String(branch._id));
  }
  // Several branches can be picked for viewing (branchIds=a,b,c). They are only
  // ever narrowed to the user's own assigned branches, never widened.
  const requestedBranchIds = [...new Set(
    String(req.query.branchIds || '').split(',').map((id) => id.trim()).filter(Boolean)
  )];
  if (requestedBranchIds.some((id) => !mongoose.isValidObjectId(id))) {
    return res.status(400).json({ success: false, message: 'branchIds contains an invalid id.' });
  }
  // Several branches picked in the header: report across exactly those.
  const headerMulti = (req.multiBranch === true || req.allBranches === true) && (req.branchIds || []).length > 0;
  const useAllScope = requestedScope === 'all' || Boolean(companyId) || requestedBranchIds.length > 0 || headerMulti;
  let branchIds = useAllScope
    ? (headerMulti ? req.branchIds : (req.user.assignedBranches || []).map((branch) => branch?._id || branch).filter(Boolean))
    : [req.branchId || req.branchScope];
  if (requestedBranchIds.length) {
    branchIds = branchIds.filter((id) => requestedBranchIds.includes(String(id)));
    if (!branchIds.length) {
      return res.status(403).json({ success: false, message: 'None of the selected branches are assigned to you.' });
    }
  }
  if (companyBranchIds) {
    branchIds = branchIds.filter((id) => companyBranchIds.includes(String(id)));
    if (!branchIds.length) {
      return res.status(404).json({ success: false, message: 'No branches are linked to this company.' });
    }
  }
  if (!branchIds.length) {
    return res.status(428).json({ success: false, code: 'BRANCH_REQUIRED', message: 'No active branches are available for this dashboard scope.' });
  }

  const scopeMatch = useAllScope ? { branch: { $in: branchIds } } : { branch: req.branchScope };
  const employeeScopeMatch = useAllScope ? { branchId: { $in: branchIds } } : { branchId: req.branchScope };
  const periods = getPeriods();

  let profitRange;
  try {
    profitRange = resolveProfitRange(periods, req.query);
  } catch (error) {
    return res.status(error.status || 400).json({ success: false, message: error.message });
  }

  const tasks = [];
  const queue = (name, permissions, builder) => {
    if (hasAnyPermission(req.user, permissions)) tasks.push(builder().then((value) => ({ name, value })));
  };

  queue('sales', SECTION_PERMISSIONS.sales, () => buildSales(scopeMatch, periods, req.user));
  queue('collections', SECTION_PERMISSIONS.collections, () => buildCollections(scopeMatch, periods, req.user));
  queue('inventory', SECTION_PERMISSIONS.inventory, () => buildInventory(scopeMatch, periods));
  queue('purchase', SECTION_PERMISSIONS.purchase, () => buildPurchase(scopeMatch, periods, req.user));
  queue('crm', SECTION_PERMISSIONS.crm, () => buildCrm(scopeMatch, periods, req.user));
  queue('hr', SECTION_PERMISSIONS.hr, () => buildHr(scopeMatch, employeeScopeMatch, periods, req.user));
  queue('warehouseDelivery', SECTION_PERMISSIONS.warehouseDelivery, () => buildWarehouseDelivery(scopeMatch, periods, req.user));
  queue('profitability', SECTION_PERMISSIONS.profitability, () => buildProfitability(scopeMatch, profitRange));
  queue('activity', SECTION_PERMISSIONS.activity, () => buildActivity(scopeMatch, periods));

  const allowedApprovalTypes = Object.entries(APPROVAL_TYPE_PERMISSIONS)
    .filter(([, permission]) => userHasPermission(req.user, permission))
    .map(([type]) => type);
  if (allowedApprovalTypes.length) {
    tasks.push(Promise.all([
      ApprovalRequest.countDocuments({ ...scopeMatch, type: { $in: allowedApprovalTypes }, status: 'pending' }),
      ApprovalRequest.find({ ...scopeMatch, type: { $in: allowedApprovalTypes }, status: 'pending' })
        .select('requestNumber type title priority requestedByName referenceNumber createdAt')
        .sort({ priority: -1, createdAt: -1 }).limit(8).lean(),
    ]).then(([pending, recent]) => ({ name: 'approvals', value: { available: true, pending, recent } })));
  }

  // CRM, HR and Activity used to be force-stubbed as "unavailable" here because
  // Lead, Attendance, Leave and ActivityLog had no branch field when this report
  // was first written. They all carry an indexed `branch` now (Employee carries
  // `branchId`, which is what employeeScopeMatch uses), so the builders above are
  // correctly branch-scoped and their results are served directly. Legacy rows
  // saved before branch context existed have no branch and are simply excluded,
  // which is the safe direction — they are never attributed to the wrong branch.
  const resolved = await Promise.all(tasks);
  const sections = Object.fromEntries(resolved.map(({ name, value }) => [name, value]));
  const warnings = resolved.flatMap(({ name, value }) => (value.warnings || []).map((message) => ({ section: name, message })));
  const metadata = {
    branch: req.branch ? { _id: req.branch._id, branchCode: req.branch.branchCode, name: req.branch.name } : null,
    scope: useAllScope ? 'all' : requestedScope,
    company: companyInfo,
    branchCount: branchIds.length,
    timezone: DASHBOARD_TIMEZONE,
    generatedAt: new Date().toISOString(),
    warnings,
  };

  const compatibility = {};
  if (sections.sales) Object.assign(compatibility, {
    todaySales: sections.sales.todaySales,
    todayOrders: sections.sales.todayOrders,
    monthSales: sections.sales.monthSales,
    monthOrders: sections.sales.monthOrders,
    monthGrowth: sections.sales.monthGrowth,
    pendingOrders: sections.sales.pendingOrders,
    weeklySalesTrend: sections.sales.weeklyTrend,
  });
  if (sections.inventory) Object.assign(compatibility, { totalStock: sections.inventory.availableQty, stockValue: sections.inventory.stockValue });
  if (sections.collections) Object.assign(compatibility, { pendingPayments: sections.collections.pendingCollection, pendingPaymentsCount: sections.collections.pendingOrders });

  return res.json({ success: true, data: { metadata, sections, ...compatibility } });
};

// ── Company comparison ──────────────────────────────────────────────────────
// Side-by-side KPIs for several companies. Transactions carry a branch, not a
// company, so each company is resolved to the branches it trades from
// (Branch.companies). "Combined" is computed over the union of those branches,
// so a branch shared by two companies is counted once in the combined row even
// though it appears in both company rows.
const MAX_COMPARE_COMPANIES = 10;

const comparisonRow = async (branchIds, periods, profitRange, user) => {
  const scopeMatch = { branch: { $in: branchIds } };
  const want = (permissions) => hasAnyPermission(user, permissions);
  const [sales, collections, inventory, profitability] = await Promise.all([
    want(SECTION_PERMISSIONS.sales) ? buildSales(scopeMatch, periods, user) : null,
    want(SECTION_PERMISSIONS.collections) ? buildCollections(scopeMatch, periods, user) : null,
    want(SECTION_PERMISSIONS.inventory) ? buildInventory(scopeMatch, periods) : null,
    want(SECTION_PERMISSIONS.profitability) ? buildProfitability(scopeMatch, profitRange) : null,
  ]);
  return {
    branchCount: branchIds.length,
    todaySales: sales?.todaySales ?? null,
    todayOrders: sales?.todayOrders ?? null,
    monthSales: sales?.monthSales ?? null,
    monthOrders: sales?.monthOrders ?? null,
    monthGrowth: sales?.monthGrowth ?? null,
    pendingOrders: sales?.pendingOrders ?? null,
    todayCollection: collections?.todayCollection ?? null,
    monthCollection: collections?.monthCollection ?? null,
    outstanding: collections?.pendingCollection ?? null,
    overdue: collections?.overdueCollection ?? null,
    stockValue: inventory?.stockValue ?? null,
    lowStockProducts: inventory?.lowStockProducts ?? null,
    netSales: profitability?.netSales ?? null,
  };
};

export const getCompanyComparison = async (req, res) => {
  try {
    if (!req.hasGlobalBranchAccess && !req.allBranches) {
      return res.status(403).json({ success: false, message: 'Company comparison is limited to owners and super administrators.' });
    }
    const ids = [...new Set(String(req.query.companyIds || '').split(',').map((id) => id.trim()).filter(Boolean))];
    if (!ids.length) return res.status(422).json({ success: false, message: 'Select at least one company.' });
    if (ids.length > MAX_COMPARE_COMPANIES) {
      return res.status(422).json({ success: false, message: `Compare at most ${MAX_COMPARE_COMPANIES} companies at a time.` });
    }
    if (ids.some((id) => !mongoose.isValidObjectId(id))) {
      return res.status(422).json({ success: false, message: 'One or more company ids are invalid.' });
    }

    const periods = getPeriods();
    let profitRange;
    try {
      profitRange = resolveProfitRange(periods, req.query);
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, message: error.message });
    }

    const allowed = new Set((req.user.assignedBranches || []).map((branch) => String(branch?._id || branch)));
    const [companies, branches] = await Promise.all([
      Company.find({ _id: { $in: ids } }).select('legalName tradeName gstin').lean(),
      Branch.find({ companies: { $in: ids }, status: 'active' }).select('_id name branchCode companies').lean(),
    ]);
    const byId = new Map(companies.map((company) => [String(company._id), company]));

    const rows = await Promise.all(ids.filter((id) => byId.has(id)).map(async (id) => {
      const own = branches.filter((branch) => (branch.companies || []).map(String).includes(id)
        && allowed.has(String(branch._id)));
      const company = byId.get(id);
      const base = {
        companyId: id,
        name: company.tradeName || company.legalName,
        gstin: company.gstin,
        branches: own.map((branch) => ({ _id: branch._id, name: branch.name, branchCode: branch.branchCode })),
      };
      if (!own.length) return { ...base, branchCount: 0, empty: true };
      return { ...base, ...(await comparisonRow(own.map((branch) => branch._id), periods, profitRange, req.user)) };
    }));

    const unionIds = [...new Set(rows.flatMap((row) => row.branches.map((branch) => String(branch._id))))];
    const combined = unionIds.length
      ? await comparisonRow(unionIds.map((id) => new mongoose.Types.ObjectId(id)), periods, profitRange, req.user)
      : null;
    const sharedBranches = rows.length > 1
      && unionIds.length < rows.reduce((sum, row) => sum + row.branches.length, 0);

    return res.json({
      success: true,
      data: {
        rows,
        combined,
        sharedBranches,
        profitPeriod: { preset: profitRange.preset, from: dateKey(profitRange.from), to: dateKey(addDays(profitRange.to, -1)) },
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};