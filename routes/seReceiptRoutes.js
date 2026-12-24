import { Router } from 'express';
import mongoose from 'mongoose';
import Dealer from '../models/Dealer.js';
import Invoice from '../models/Invoice.js';
import Payment from '../models/Payment.js';
import BankAccount from '../models/BankAccount.js';
import '../models/User.js';
import { protect, requirePermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import { generateBranchNumber } from '../utils/branchSequence.js';
import { getIdempotencyContext } from '../utils/idempotency.js';
import {
  parseMobile, dealerMobileFilter, dealerScopeFilter, withAnd,
} from '../utils/dealerLookup.js';
import { validatePaymentData, applyPaymentEffects } from './paymentRoutes.js';
import { round2, findFinanceUsers } from '../services/cashHandoverService.js';
import createNotificationEvent from '../services/notificationService.js';

// Customer receipts recorded by a Sales Executive from Voucher Entry.
// Every line becomes a normal confirmed dealer_receipt Payment, posted through the
// same validatePaymentData / applyPaymentEffects path as POST /payments.
const router = Router();
router.use(protect);
router.use(requireBranch);

const BANK_METHODS = ['upi', 'neft', 'rtgs'];
const MAX_LINES = 10;
const MAX_INVOICES = 50;
const UTR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\-_/ ]{3,49}$/;

const receiptError = (status, message) => Object.assign(new Error(message), { status });
const sendError = (res, error) => {
  const status = error.status || (error.name === 'CastError' ? 422 : 500);
  res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
};

const INVOICE_LIST_FIELDS = 'invoiceNumber invoiceDate dueDate orderNumber dispatchNumbers grandTotal paidAmount balanceAmount paymentStatus '
  + 'items.productName items.productCode items.quantity items.unit items.rate items.discountAmount items.totalAmount';

// GET /api/v1/se-receipts/dealer-lookup?mobile=9876543210[&dealerId=<id>]
router.get('/dealer-lookup', requirePermission('receipt.entry'), async (req, res) => {
  try {
    const mobile = parseMobile(req.query.mobile);
    if (!mobile) return res.status(400).json({ success: false, message: 'Enter the full 10-digit mobile number.' });
    const { dealerId } = req.query;
    if (dealerId !== undefined && !mongoose.isValidObjectId(dealerId)) {
      return res.status(400).json({ success: false, message: 'Invalid dealer selection.' });
    }

    const query = withAnd(dealerMobileFilter(mobile), dealerScopeFilter(req.user), dealerId ? { _id: dealerId } : {});
    const dealers = await Dealer.find(query).limit(10)
      .select('businessName ownerName dealerCode mobile city currentOutstanding creditLimit status').lean();
    if (!dealers.length) return res.status(404).json({ success: false, message: 'No dealer found for this number.' });
    if (dealers.length > 1) {
      return res.json({ success: true, data: { matches: dealers, dealer: null, invoices: [], totalOutstanding: 0 } });
    }

    const dealer = dealers[0];
    const invoices = await Invoice.find({
      branch: req.branchScope,
      dealer: dealer._id,
      status: { $ne: 'cancelled' },
      paymentStatus: { $in: ['pending', 'partial'] },
      balanceAmount: { $gt: 0 },
    }).select(INVOICE_LIST_FIELDS).sort({ invoiceDate: 1, createdAt: 1 }).lean();

    return res.json({
      success: true,
      data: {
        matches: [],
        dealer,
        invoices,
        totalOutstanding: round2(invoices.reduce((sum, inv) => sum + Number(inv.balanceAmount || 0), 0)),
      },
    });
  } catch (error) { return sendError(res, error); }
});

// GET /api/v1/se-receipts/bank-accounts — company bank accounts a bank line can be received into
router.get('/bank-accounts', requirePermission('receipt.entry'), async (req, res) => {
  try {
    const accounts = await BankAccount.find({ isActive: true })
      .select('accountName bankName accountNumber isDefault').sort({ isDefault: -1, accountName: 1 }).lean();
    res.json({
      success: true,
      data: accounts.map((a) => ({
        _id: a._id,
        accountName: a.accountName,
        bankName: a.bankName,
        accountLast4: String(a.accountNumber || '').slice(-4),
        isDefault: !!a.isDefault,
      })),
    });
  } catch (error) { sendError(res, error); }
});

const parseLines = async (rawLines) => {
  if (!Array.isArray(rawLines) || !rawLines.length) throw receiptError(422, 'Add at least one payment line.');
  if (rawLines.length > MAX_LINES) throw receiptError(422, `A receipt can have at most ${MAX_LINES} payment lines.`);

  const lines = [];
  const seenRefs = new Set();
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] || {};
    const label = `Line ${i + 1}`;
    const mode = String(raw.mode || '').trim().toLowerCase();
    if (!['cash', 'bank'].includes(mode)) throw receiptError(422, `${label}: mode must be cash or bank.`);
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw receiptError(422, `${label}: amount must be greater than zero.`);
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
      throw receiptError(422, `${label}: amount can have at most 2 decimal places.`);
    }

    const line = { mode, amount: round2(amount), paymentMode: 'cash' };
    if (mode === 'bank') {
      if (!mongoose.isValidObjectId(raw.bankAccount)) throw receiptError(422, `${label}: select a company bank account.`);
      const account = await BankAccount.findOne({ _id: raw.bankAccount, isActive: true }).select('bankName accountName').lean();
      if (!account) throw receiptError(422, `${label}: the selected bank account is not available.`);
      const utr = String(raw.utr || '').trim();
      if (!UTR_PATTERN.test(utr)) throw receiptError(422, `${label}: enter a valid UTR / reference number.`);
      const method = String(raw.method || 'neft').trim().toLowerCase();
      if (!BANK_METHODS.includes(method)) throw receiptError(422, `${label}: bank method must be one of ${BANK_METHODS.join(', ')}.`);
      const refKey = `${account._id}:${utr.toUpperCase()}`;
      if (seenRefs.has(refKey)) throw receiptError(422, `${label}: the same UTR is used twice in this receipt.`);
      seenRefs.add(refKey);
      const used = await Payment.exists({
        bankAccount: account._id,
        transactionRef: { $regex: `^${utr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
        status: { $in: ['pending', 'confirmed'] },
      });
      if (used) throw receiptError(409, `${label}: UTR ${utr} is already recorded against this bank account.`);
      Object.assign(line, { paymentMode: method, bankAccount: account._id, bankName: account.bankName, utr });
    }
    lines.push(line);
  }
  return lines;
};

// POST /api/v1/se-receipts/receipts
// body: { dealerId, invoices: [invoiceId], lines: [{ mode: 'cash'|'bank', amount, bankAccount?, utr?, method? }], remarks? }
router.post('/receipts', requirePermission('receipt.entry'), async (req, res) => {
  let context;
  try { context = getIdempotencyContext(req); } catch (error) { return sendError(res, error); }
  const { sourceKey, requestFingerprint } = context;

  const respondExisting = async () => {
    const first = await Payment.findOne({ sourceKey: `${sourceKey}:0` }).lean();
    if (!first) return null;
    if (first.requestFingerprint && first.requestFingerprint !== requestFingerprint) {
      return res.status(409).json({ success: false, message: 'This Idempotency-Key was already used with a different request payload.' });
    }
    const payments = await Payment.find({ receiptGroup: first.receiptGroup }).sort({ createdAt: 1 }).lean();
    return res.json({ success: true, message: 'Receipt already recorded.', data: receiptView(first.receiptGroup, payments) });
  };

  const session = await mongoose.startSession();
  try {
    const existing = await respondExisting();
    if (existing) return existing;

    const { dealerId, invoices: invoiceIds, remarks } = req.body || {};
    if (!mongoose.isValidObjectId(dealerId)) throw receiptError(422, 'A valid dealer is required.');
    const dealer = await Dealer.findOne(withAnd({ _id: dealerId }, dealerScopeFilter(req.user)))
      .select('businessName dealerCode').lean();
    if (!dealer) throw receiptError(404, 'Dealer not found or not assigned to you.');

    if (!Array.isArray(invoiceIds) || !invoiceIds.length) throw receiptError(422, 'Select at least one invoice.');
    if (invoiceIds.length > MAX_INVOICES) throw receiptError(422, `Select at most ${MAX_INVOICES} invoices.`);
    const uniqueInvoiceIds = [...new Set(invoiceIds.map(String))];
    if (uniqueInvoiceIds.some((id) => !mongoose.isValidObjectId(id))) throw receiptError(422, 'Invalid invoice selection.');

    const lines = await parseLines(req.body?.lines);
    const total = round2(lines.reduce((sum, line) => sum + line.amount, 0));
    const note = String(remarks || '').trim().slice(0, 500);
    const paymentDate = new Date();
    const receiptGroupSeed = sourceKey;
    let payments = [];

    await session.withTransaction(async () => {
      payments = [];
      const invoices = await Invoice.find({
        _id: { $in: uniqueInvoiceIds },
        branch: req.branchId,
        dealer: dealer._id,
        status: { $ne: 'cancelled' },
        paymentStatus: { $in: ['pending', 'partial'] },
        balanceAmount: { $gt: 0 },
      }).sort({ invoiceDate: 1, createdAt: 1 }).session(session).lean();
      if (invoices.length !== uniqueInvoiceIds.length) {
        throw receiptError(422, 'One or more selected invoices are not open for this dealer. Refresh and try again.');
      }
      const outstanding = round2(invoices.reduce((sum, inv) => sum + Number(inv.balanceAmount || 0), 0));
      if (total > outstanding + 0.005) {
        throw receiptError(422, `Receipt total ₹${total} exceeds the selected invoices' outstanding balance ₹${outstanding}.`);
      }

      // Allocate each line to the oldest selected invoice first.
      const remaining = invoices.map((inv) => ({ invoice: inv, left: round2(inv.balanceAmount) }));
      let receiptGroup = '';
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        let toAllocate = line.amount;
        const againstOrders = [];
        for (const slot of remaining) {
          if (toAllocate <= 0.004) break;
          if (slot.left <= 0.004) continue;
          const part = round2(Math.min(slot.left, toAllocate));
          againstOrders.push({ order: slot.invoice._id, orderModel: 'Invoice', allocatedAmount: part });
          slot.left = round2(slot.left - part);
          toAllocate = round2(toAllocate - part);
        }
        if (toAllocate > 0.004) throw receiptError(422, 'Receipt total exceeds the selected invoices\' outstanding balance.');

        const validated = await validatePaymentData({
          paymentType: 'dealer_receipt',
          dealer: dealer._id,
          branch: req.branchId,
          amount: line.amount,
          againstOrders,
        }, session);
        const paymentNumber = await generateBranchNumber(req.branchId, 'payment', paymentDate, { session });
        if (index === 0) receiptGroup = paymentNumber;

        const isBank = line.mode === 'bank';
        const payment = new Payment({
          paymentNumber,
          branch: req.branchId,
          paymentDate,
          paymentType: 'dealer_receipt',
          dealer: dealer._id,
          partyName: validated.partyName,
          againstOrders: validated.againstOrders,
          amount: validated.amount,
          paymentMode: line.paymentMode,
          bankName: isBank ? line.bankName : '',
          transactionRef: isBank ? line.utr : undefined,
          bankAccount: isBank ? line.bankAccount : undefined,
          status: 'confirmed',
          confirmedAt: paymentDate,
          remarks: note,
          seReceipt: true,
          receiptGroup,
          collectedBy: req.user._id,
          bankVerification: { status: isBank ? 'pending' : 'not_required' },
          sourceKey: `${receiptGroupSeed}:${index}`,
          requestFingerprint,
          tallySyncStatus: 'not_synced',
          createdBy: req.user._id,
        });
        await payment.save({ session });
        await applyPaymentEffects(payment, session);
        payments.push(payment.toObject());
      }
    });

    // Notify finance about bank lines. The receipt is already saved, so a
    // notification failure must not fail the request.
    const bankPayments = payments.filter((p) => p.bankVerification?.status === 'pending');
    if (bankPayments.length) {
      try {
        const financeUsers = await findFinanceUsers({ branch: req.branchId, excludeUserId: req.user._id });
        if (financeUsers.length) {
          for (const p of bankPayments) {
            await createNotificationEvent({
              branch: req.branchId,
              module: 'finance',
              event: 'bank_receipt_verification',
              eventKey: `se-bank-receipt:${p._id}`,
              title: 'Bank receipt needs verification',
              body: `${req.user.name} recorded a ${p.paymentMode.toUpperCase()} receipt of ₹${p.amount} from ${dealer.businessName}`
                + ` (UTR ${p.transactionRef}, ${p.paymentNumber}). Verify it against the bank statement.`,
              data: { paymentId: String(p._id), paymentNumber: p.paymentNumber, amount: p.amount, utr: p.transactionRef, dealer: String(dealer._id) },
              deepLink: '/finance/cash-handover',
              actor: req.user._id,
              recipientUserIds: financeUsers.map((u) => u._id),
              respectSettings: false,
            });
          }
        }
      } catch (notifyError) {
        console.error('[se-receipts] bank receipt notification failed:', notifyError.message);
      }
    }

    const dealerAfter = await Dealer.findById(dealer._id).select('currentOutstanding').lean();
    return res.status(201).json({
      success: true,
      message: `Receipt ${payments[0].paymentNumber} recorded.`,
      data: { ...receiptView(payments[0].receiptGroup, payments), dealerOutstanding: dealerAfter?.currentOutstanding ?? null },
    });
  } catch (error) {
    if (error.code === 11000) {
      const existing = await respondExisting().catch(() => null);
      if (existing) return existing;
      return res.status(409).json({ success: false, message: 'Duplicate receipt number or UTR, please retry.' });
    }
    return sendError(res, error);
  } finally {
    await session.endSession();
  }
});

function receiptView(receiptGroup, payments) {
  return {
    receiptNumber: receiptGroup,
    total: round2(payments.reduce((sum, p) => sum + p.amount, 0)),
    payments: payments.map((p) => ({
      _id: p._id,
      paymentNumber: p.paymentNumber,
      paymentMode: p.paymentMode,
      amount: p.amount,
      status: p.status,
      transactionRef: p.transactionRef || '',
      bankVerification: p.bankVerification?.status || 'not_required',
      allocations: (p.againstOrders || []).map((a) => ({ invoiceNumber: a.orderNumber, amount: a.allocatedAmount })),
    })),
  };
}

// GET /api/v1/se-receipts/bank-pending?status=pending|verified — bank lines for the accountant
router.get('/bank-pending', requirePermission('finance.management'), async (req, res) => {
  try {
    const status = req.query.status === 'verified' ? 'verified' : 'pending';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit, 10) || 50);
    const filter = {
      branch: req.branchScope,
      seReceipt: true,
      paymentMode: { $ne: 'cash' },
      'bankVerification.status': status,
    };
    const [rows, total] = await Promise.all([
      Payment.find(filter).sort({ paymentDate: -1 }).skip((page - 1) * limit).limit(limit)
        .select('paymentNumber paymentDate paymentMode amount transactionRef bankName remarks bankVerification dealer collectedBy bankAccount')
        .populate('dealer', 'businessName dealerCode')
        .populate('collectedBy', 'name')
        .populate('bankAccount', 'accountName bankName')
        .populate('bankVerification.verifiedBy', 'name')
        .lean(),
      Payment.countDocuments(filter),
    ]);
    res.json({ success: true, data: rows, pagination: { currentPage: page, totalItems: total, itemsPerPage: limit } });
  } catch (error) { sendError(res, error); }
});

// PATCH /api/v1/se-receipts/payments/:id/verify-bank — accountant confirms the bank credit
router.patch('/payments/:id/verify-bank', requirePermission('finance.management'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw receiptError(422, 'Invalid payment id.');
    const payment = await Payment.findOneAndUpdate(
      {
        _id: req.params.id,
        branch: req.branchScope,
        seReceipt: true,
        paymentMode: { $ne: 'cash' },
        status: 'confirmed',
        'bankVerification.status': 'pending',
      },
      {
        $set: {
          'bankVerification.status': 'verified',
          'bankVerification.verifiedBy': req.user._id,
          'bankVerification.verifiedAt': new Date(),
          'bankVerification.remarks': String(req.body?.remarks || '').trim().slice(0, 500),
        },
      },
      { new: true }
    ).select('paymentNumber amount transactionRef bankVerification').lean();
    if (!payment) throw receiptError(409, 'This bank receipt is not awaiting verification.');
    res.json({ success: true, message: `${payment.paymentNumber} verified.`, data: payment });
  } catch (error) { sendError(res, error); }
});

export default router;
