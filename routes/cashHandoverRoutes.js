import { Router } from 'express';
import mongoose from 'mongoose';
import CashHandover, { HANDOVER_STATUSES, PENDING_STATUSES } from '../models/CashHandover.js';
import User from '../models/User.js';
import { protect, requirePermission, requireAnyPermission, userHasPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import createNotificationEvent from '../services/notificationService.js';
import {
  round2, OTP_MAX_ATTEMPTS, buildOtpFields, otpMatches, decryptOtp, generateHandoverNumber,
  expireStaleHandovers, cashSummaryFor, cashSummaryForAll, findFinanceUsers, computeCoverage,
} from '../services/cashHandoverService.js';

/*
 * Cash handover from a Sales Executive (SE) to an accountant, confirmed by an OTP.
 *
 *   SE         POST /                  create request { accountant, amount?, remarks? }  -> pending_accountant
 *   Accountant GET  /incoming          pending requests addressed to me, with receipt details (never the OTP)
 *   Accountant POST /:id/send-otp      generate (or resend) OTP -> otp_sent; delivered in-app to the SE only
 *   SE         GET  /mine/pending      my pending requests; includes the OTP once sent
 *   Accountant POST /:id/verify {otp}  enter the OTP the SE read out -> completed
 *   Accountant POST /:id/reject        { reason? } -> rejected, reservation released
 *   SE         POST /:id/cancel        -> cancelled, reservation released
 *   Finance/SE GET  /, /summary        lists (finance sees all, SE sees own), cash in hand
 *   Finance/SE GET  /:id               one handover with receipt details (finance: any, SE: own)
 *   GET /accountants                   users who can receive cash (finance.management)
 *
 * The OTP is returned only by GET /mine/pending, to the creating SE. An OTP lapsing (10 min)
 * returns the request to pending_accountant; the accountant can send a new one.
 * Legacy `pending_otp` records from the old flow are auto-marked `expired`.
 */
const router = Router();
router.use(protect);
router.use(requireBranch);
router.use(async (req, res, next) => {
  try { await expireStaleHandovers(); next(); } catch (error) { next(error); }
});

const handoverError = (status, message) => Object.assign(new Error(message), { status });
const sendError = (res, error) => {
  const status = error.status || (error.name === 'CastError' ? 422 : 500);
  res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
};

const personFields = 'name email phone';

// Never includes otpHash / otpSalt / otpCipher (all select:false) or the OTP itself.
const handoverView = (h) => ({
  _id: h._id,
  handoverNumber: h.handoverNumber,
  salesExecutive: h.salesExecutive,
  accountant: h.accountant,
  amount: h.amount,
  status: h.status,
  otpExpiresAt: h.status === 'otp_sent' ? h.otpExpiresAt : null,
  otpSentCount: h.otpSentCount || 0,
  attempts: h.attempts,
  maxAttempts: h.maxAttempts,
  remarks: h.remarks,
  rejectReason: h.rejectReason || '',
  completedAt: h.completedAt || null,
  cancelledAt: h.cancelledAt || null,
  rejectedAt: h.rejectedAt || null,
  createdAt: h.createdAt,
});

// Receipt vouchers covered by a handover (from the coverage recorded at creation).
const withReceipts = async (rows) => {
  const list = Array.isArray(rows) ? rows : [rows];
  const ids = [...new Set(list.flatMap((h) => (h.coverage || []).map((c) => String(c.payment))))];
  const Payment = mongoose.model('Payment');
  const payments = ids.length
    ? await Payment.find({ _id: { $in: ids } })
      .select('paymentNumber paymentDate paymentMode amount dealer partyName againstOrders')
      .populate('dealer', 'businessName dealerCode').lean()
    : [];
  const byId = new Map(payments.map((p) => [String(p._id), p]));
  return list.map((h) => {
    const receipts = (h.coverage || []).map((c) => {
      const p = byId.get(String(c.payment)) || {};
      return {
        paymentId: c.payment,
        paymentNumber: p.paymentNumber || '',
        paymentDate: p.paymentDate || null,
        paymentMode: p.paymentMode || 'cash',
        dealerName: p.dealer?.businessName || p.partyName || '',
        dealerCode: p.dealer?.dealerCode || '',
        invoices: (p.againstOrders || []).map((o) => o.orderNumber).filter(Boolean),
        receiptAmount: p.amount ?? c.amount,
        coveredAmount: c.amount,
      };
    });
    return { ...handoverView(h), receipts, receiptsTotal: round2(receipts.reduce((s, r) => s + r.coveredAmount, 0)) };
  });
};

const notify = async (req, { handover, recipient, key, title, body }) => {
  try {
    await createNotificationEvent({
      branch: req.branchId,
      module: 'finance',
      event: 'cash_handover',
      eventKey: `cash-handover:${handover._id}:${key}`,
      title,
      body,
      data: { handoverId: String(handover._id), amount: handover.amount },
      deepLink: '/finance/cash-handover',
      actor: req.user._id,
      recipientUserIds: [recipient],
      respectSettings: false,
    });
  } catch (error) {
    console.error('[cash-handover] notification failed:', error.message);
  }
};

// Serialises concurrent handover writes for one executive: two transactions that
// both write this document conflict, and withTransaction retries the loser.
const lockExecutive = (userId, session) => User.updateOne({ _id: userId }, { $set: { updatedAt: new Date() } }, { session });

const parseId = (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw handoverError(422, 'Invalid handover id.');
  return req.params.id;
};
const loadAssigned = async (req) => {
  const handover = await CashHandover.findOne({ _id: parseId(req), accountant: req.user._id });
  if (!handover) throw handoverError(404, 'Handover not found.');
  return handover;
};
const loadOwn = async (req) => {
  const handover = await CashHandover.findOne({ _id: parseId(req), salesExecutive: req.user._id });
  if (!handover) throw handoverError(404, 'Handover not found.');
  return handover;
};

const populateParties = (q) => q.populate('salesExecutive', personFields).populate('accountant', personFields);
const loadView = async (id) => {
  const h = await populateParties(CashHandover.findById(id)).lean();
  return h && (await withReceipts(h))[0];
};

// GET /summary — my cash in hand; finance also gets every executive's balance
router.get('/summary', requireAnyPermission('cash.handover', 'finance.management'), async (req, res) => {
  try {
    const data = { mine: await cashSummaryFor(req.user._id) };
    if (userHasPermission(req.user, 'finance.management')) data.salesExecutives = await cashSummaryForAll();
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

// GET /accountants — who can receive my cash
router.get('/accountants', requirePermission('cash.handover'), async (req, res) => {
  try {
    const users = await findFinanceUsers({ branch: req.branchId, excludeUserId: req.user._id });
    res.json({
      success: true,
      data: users.map((u) => ({ _id: u._id, name: u.name, email: u.email || '' })).sort((a, b) => a.name.localeCompare(b.name)),
    });
  } catch (error) { sendError(res, error); }
});

// GET /incoming — pending requests addressed to me (accountant), with receipt details. No OTP.
router.get('/incoming', requirePermission('finance.management'), async (req, res) => {
  try {
    const rows = await populateParties(CashHandover.find({
      accountant: req.user._id,
      status: { $in: PENDING_STATUSES },
    }).sort({ createdAt: -1 })).lean();
    res.json({ success: true, data: await withReceipts(rows) });
  } catch (error) { sendError(res, error); }
});

// GET /mine/pending — my own pending requests (SE). The OTP is included once the accountant sent it.
router.get('/mine/pending', requirePermission('cash.handover'), async (req, res) => {
  try {
    const rows = await populateParties(CashHandover.find({
      salesExecutive: req.user._id,
      status: { $in: PENDING_STATUSES },
    }).select('+otpCipher').sort({ createdAt: -1 })).lean();
    const views = await withReceipts(rows);
    res.json({
      success: true,
      data: views.map((view, i) => ({
        ...view,
        otp: rows[i].status === 'otp_sent' && new Date(rows[i].otpExpiresAt).getTime() > Date.now()
          ? decryptOtp(rows[i].otpCipher) : '',
      })),
    });
  } catch (error) { sendError(res, error); }
});

// GET / — list. Finance sees all (filters: salesExecutive, accountant, status, dateFrom, dateTo); an executive sees own.
router.get('/', requireAnyPermission('cash.handover', 'finance.management'), async (req, res) => {
  try {
    const isFinance = userHasPermission(req.user, 'finance.management');
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit, 10) || 20);
    const filter = {};
    if (isFinance) {
      for (const key of ['salesExecutive', 'accountant']) {
        if (req.query[key]) {
          if (!mongoose.isValidObjectId(req.query[key])) throw handoverError(422, `Invalid ${key}.`);
          filter[key] = req.query[key];
        }
      }
    } else {
      filter.salesExecutive = req.user._id;
    }
    if (req.query.status) {
      if (!HANDOVER_STATUSES.includes(req.query.status)) throw handoverError(422, 'Invalid status.');
      filter.status = req.query.status;
    }
    if (req.query.dateFrom || req.query.dateTo) {
      filter.createdAt = {};
      if (req.query.dateFrom) filter.createdAt.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo) { const end = new Date(req.query.dateTo); end.setHours(23, 59, 59, 999); filter.createdAt.$lte = end; }
    }
    const [rows, total] = await Promise.all([
      populateParties(CashHandover.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)).lean(),
      CashHandover.countDocuments(filter),
    ]);
    res.json({ success: true, data: rows.map(handoverView), pagination: { currentPage: page, totalItems: total, itemsPerPage: limit } });
  } catch (error) { sendError(res, error); }
});

// POST / — SE creates a request { accountant, amount?, remarks? }. No OTP yet.
router.post('/', requirePermission('cash.handover'), async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const { accountant: accountantId } = req.body || {};
    if (!mongoose.isValidObjectId(accountantId)) throw handoverError(422, 'Choose an accountant.');
    const accountants = await findFinanceUsers({ branch: req.branchId, excludeUserId: req.user._id });
    if (!accountants.some((u) => String(u._id) === String(accountantId))) {
      throw handoverError(422, 'The selected user cannot receive cash handovers.');
    }

    let created;
    await session.withTransaction(async () => {
      await lockExecutive(req.user._id, session);
      const summary = await cashSummaryFor(req.user._id, { session });
      if (summary.available <= 0) throw handoverError(422, 'You have no cash available to hand over.');
      const requested = req.body?.amount === undefined || req.body?.amount === null || req.body?.amount === ''
        ? summary.available : Number(req.body.amount);
      if (!Number.isFinite(requested) || requested <= 0) throw handoverError(422, 'Amount must be greater than zero.');
      if (Math.abs(requested * 100 - Math.round(requested * 100)) > 1e-6) throw handoverError(422, 'Amount can have at most 2 decimal places.');
      const amount = round2(requested);
      if (amount > summary.available + 0.005) {
        throw handoverError(422, `Amount exceeds the cash available to hand over (₹${summary.available}).`);
      }
      const coverage = await computeCoverage(req.user._id, amount, { session });
      [created] = await CashHandover.create([{
        handoverNumber: generateHandoverNumber(),
        branch: req.branchId,
        salesExecutive: req.user._id,
        accountant: accountantId,
        amount,
        status: 'pending_accountant',
        coverage,
        maxAttempts: OTP_MAX_ATTEMPTS,
        remarks: String(req.body?.remarks || '').trim().slice(0, 300),
      }], { session });
    });

    await notify(req, {
      handover: created, recipient: created.accountant, key: 'created',
      title: 'Cash handover request',
      body: `${req.user.name} wants to hand over ₹${created.amount} cash (${created.handoverNumber}). `
        + 'Open Cash Handover, check the receipts and send the OTP.',
    });
    res.status(201).json({
      success: true,
      message: `Handover ${created.handoverNumber} requested. Waiting for the accountant to send the OTP.`,
      data: await loadView(created._id),
    });
  } catch (error) {
    sendError(res, error);
  } finally {
    await session.endSession();
  }
});

// GET /:id — one handover with receipt details (finance: any; SE: own)
router.get('/:id', requireAnyPermission('cash.handover', 'finance.management'), async (req, res) => {
  try {
    const view = await loadView(parseId(req));
    if (!view) throw handoverError(404, 'Handover not found.');
    const mine = String(view.salesExecutive?._id) === String(req.user._id);
    if (!mine && !userHasPermission(req.user, 'finance.management')) throw handoverError(404, 'Handover not found.');
    res.json({ success: true, data: view });
  } catch (error) { sendError(res, error); }
});

// POST /:id/send-otp — assigned accountant generates (or resends) the OTP. It goes to the SE only.
router.post('/:id/send-otp', requirePermission('finance.management'), async (req, res) => {
  try {
    const handover = await loadAssigned(req);
    if (!PENDING_STATUSES.includes(handover.status)) {
      throw handoverError(409, `This handover is ${handover.status.replace('_', ' ')}.`);
    }
    const { fields } = buildOtpFields();
    const updated = await CashHandover.findOneAndUpdate(
      { _id: handover._id, accountant: req.user._id, status: { $in: PENDING_STATUSES } },
      { $set: { ...fields, status: 'otp_sent' }, $inc: { otpSentCount: 1 } },
      { new: true }
    );
    if (!updated) throw handoverError(409, 'The handover is no longer pending.');
    await notify(req, {
      handover: updated, recipient: updated.salesExecutive, key: `otp:${updated.otpSentCount}`,
      title: 'Cash handover OTP ready',
      body: `Your cash handover OTP is ready for ${updated.handoverNumber}. Open Cash Handover and tell it to ${req.user.name}. It expires in 10 minutes.`,
    });
    res.json({ success: true, message: 'OTP sent to the sales executive.', data: await loadView(updated._id) });
  } catch (error) { sendError(res, error); }
});

// POST /:id/verify { otp } — assigned accountant enters the OTP the SE read out
router.post('/:id/verify', requirePermission('finance.management'), async (req, res) => {
  try {
    const handover = await loadAssigned(req);
    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{6}$/.test(otp)) throw handoverError(422, 'Enter the 6-digit OTP.');
    if (handover.status === 'completed') throw handoverError(409, 'This handover is already completed.');
    if (['cancelled', 'rejected', 'expired'].includes(handover.status)) throw handoverError(409, `This handover was ${handover.status}.`);
    if (handover.status === 'pending_accountant') throw handoverError(409, 'Send the OTP to the sales executive first.');

    // Count the attempt atomically before checking the code.
    const attempted = await CashHandover.findOneAndUpdate(
      {
        _id: handover._id,
        accountant: req.user._id,
        status: 'otp_sent',
        otpExpiresAt: { $gt: new Date() },
        $expr: { $lt: ['$attempts', '$maxAttempts'] },
      },
      { $inc: { attempts: 1 } },
      { new: true }
    ).select('+otpSalt +otpHash');
    if (!attempted) {
      const latest = await CashHandover.findById(handover._id).select('status attempts maxAttempts');
      if (latest?.status === 'otp_sent' && latest.attempts >= latest.maxAttempts) {
        throw handoverError(429, 'Too many wrong attempts. Send a new OTP.');
      }
      throw handoverError(409, 'The OTP has expired. Send a new OTP.');
    }

    if (!otpMatches(otp, attempted.otpSalt, attempted.otpHash)) {
      const left = Math.max(0, attempted.maxAttempts - attempted.attempts);
      throw handoverError(422, left > 0
        ? `Incorrect OTP. ${left} attempt${left === 1 ? '' : 's'} left.`
        : 'Incorrect OTP. No attempts left, send a new OTP.');
    }

    const completed = await CashHandover.findOneAndUpdate(
      { _id: attempted._id, accountant: req.user._id, status: 'otp_sent', otpExpiresAt: { $gt: new Date() } },
      { $set: { status: 'completed', completedAt: new Date(), otpCipher: '' }, $unset: { otpHash: '', otpSalt: '' } },
      { new: true }
    );
    if (!completed) throw handoverError(409, 'The handover is no longer pending.');
    await notify(req, {
      handover: completed, recipient: completed.salesExecutive, key: 'completed',
      title: 'Cash handover completed',
      body: `${req.user.name} received ₹${completed.amount} (${completed.handoverNumber}).`,
    });
    res.json({ success: true, message: `₹${completed.amount} received from the sales executive.`, data: await loadView(completed._id) });
  } catch (error) { sendError(res, error); }
});

const clearOtp = { $set: { otpCipher: '' }, $unset: { otpHash: '', otpSalt: '' } };

// POST /:id/reject { reason? } — assigned accountant declines the request
router.post('/:id/reject', requirePermission('finance.management'), async (req, res) => {
  try {
    const handover = await loadAssigned(req);
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    const rejected = await CashHandover.findOneAndUpdate(
      { _id: handover._id, accountant: req.user._id, status: { $in: PENDING_STATUSES } },
      { $set: { ...clearOtp.$set, status: 'rejected', rejectedAt: new Date(), rejectReason: reason }, $unset: clearOtp.$unset },
      { new: true }
    );
    if (!rejected) throw handoverError(409, 'Only a pending handover can be rejected.');
    await notify(req, {
      handover: rejected, recipient: rejected.salesExecutive, key: 'rejected',
      title: 'Cash handover rejected',
      body: `${req.user.name} rejected ${rejected.handoverNumber} (₹${rejected.amount}).${reason ? ` Reason: ${reason}` : ''}`,
    });
    res.json({ success: true, message: 'Handover rejected.', data: await loadView(rejected._id) });
  } catch (error) { sendError(res, error); }
});

// POST /:id/cancel — SE withdraws a pending request
router.post('/:id/cancel', requirePermission('cash.handover'), async (req, res) => {
  try {
    const handover = await loadOwn(req);
    const cancelled = await CashHandover.findOneAndUpdate(
      { _id: handover._id, salesExecutive: req.user._id, status: { $in: PENDING_STATUSES } },
      { $set: { ...clearOtp.$set, status: 'cancelled', cancelledAt: new Date() }, $unset: clearOtp.$unset },
      { new: true }
    );
    if (!cancelled) throw handoverError(409, 'Only a pending handover can be cancelled.');
    res.json({ success: true, message: 'Handover cancelled.', data: await loadView(cancelled._id) });
  } catch (error) { sendError(res, error); }
});

export default router;
