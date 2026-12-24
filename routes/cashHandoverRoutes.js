import { Router } from 'express';
import mongoose from 'mongoose';
import CashHandover from '../models/CashHandover.js';
import User from '../models/User.js';
import { protect, requirePermission, requireAnyPermission, userHasPermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import createNotificationEvent from '../services/notificationService.js';
import {
  round2, OTP_MAX_ATTEMPTS, buildOtpFields, otpMatches, decryptOtp, generateHandoverNumber,
  expireStaleHandovers, cashSummaryFor, cashSummaryForAll, findFinanceUsers,
} from '../services/cashHandoverService.js';

// Cash handover from a Sales Executive to an accountant, confirmed by an OTP.
// The OTP is only ever returned by GET /incoming, to the chosen accountant.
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
  otpExpiresAt: h.otpExpiresAt,
  attempts: h.attempts,
  maxAttempts: h.maxAttempts,
  remarks: h.remarks,
  completedAt: h.completedAt || null,
  cancelledAt: h.cancelledAt || null,
  createdAt: h.createdAt,
});

const loadView = (id) => CashHandover.findById(id)
  .populate('salesExecutive', personFields).populate('accountant', personFields).lean().then((h) => h && handoverView(h));

const notifyAccountant = async (req, handover, { regenerated = false } = {}) => {
  try {
    await createNotificationEvent({
      branch: req.branchId,
      module: 'finance',
      event: 'cash_handover_otp',
      eventKey: `cash-handover:${handover._id}:${handover.otpRegenerations || 0}`,
      title: regenerated ? 'New cash handover OTP' : 'Cash handover waiting for you',
      body: `${req.user.name} wants to hand over ₹${handover.amount} cash (${handover.handoverNumber}). `
        + 'Open Cash Handover to see the OTP and tell it to the executive. It expires in 10 minutes.',
      data: { handoverId: String(handover._id), amount: handover.amount },
      deepLink: '/finance/cash-handover',
      actor: req.user._id,
      recipientUserIds: [handover.accountant],
      respectSettings: false,
    });
  } catch (error) {
    console.error('[cash-handover] accountant notification failed:', error.message);
  }
};

// Serialises concurrent handover writes for one executive: two transactions that
// both write this document conflict, and withTransaction retries the loser.
const lockExecutive = (userId, session) => User.updateOne({ _id: userId }, { $set: { updatedAt: new Date() } }, { session });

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

// GET /incoming — pending handovers addressed to me, with the OTP (accountant only)
router.get('/incoming', requirePermission('finance.management'), async (req, res) => {
  try {
    const rows = await CashHandover.find({
      accountant: req.user._id,
      status: 'pending_otp',
      otpExpiresAt: { $gt: new Date() },
    }).select('+otpCipher').sort({ createdAt: -1 }).populate('salesExecutive', personFields).lean();
    res.json({
      success: true,
      data: rows.map((h) => ({ ...handoverView(h), otp: decryptOtp(h.otpCipher) })),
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
      if (!['pending_otp', 'completed', 'cancelled', 'expired'].includes(req.query.status)) throw handoverError(422, 'Invalid status.');
      filter.status = req.query.status;
    }
    if (req.query.dateFrom || req.query.dateTo) {
      filter.createdAt = {};
      if (req.query.dateFrom) filter.createdAt.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo) { const end = new Date(req.query.dateTo); end.setHours(23, 59, 59, 999); filter.createdAt.$lte = end; }
    }
    const [rows, total] = await Promise.all([
      CashHandover.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
        .populate('salesExecutive', personFields).populate('accountant', personFields).lean(),
      CashHandover.countDocuments(filter),
    ]);
    res.json({ success: true, data: rows.map(handoverView), pagination: { currentPage: page, totalItems: total, itemsPerPage: limit } });
  } catch (error) { sendError(res, error); }
});

// POST / — create a pending handover { accountant, amount? } and generate the OTP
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
      const { fields } = buildOtpFields();
      [created] = await CashHandover.create([{
        handoverNumber: generateHandoverNumber(),
        branch: req.branchId,
        salesExecutive: req.user._id,
        accountant: accountantId,
        amount,
        status: 'pending_otp',
        maxAttempts: OTP_MAX_ATTEMPTS,
        remarks: String(req.body?.remarks || '').trim().slice(0, 300),
        ...fields,
      }], { session });
    });

    await notifyAccountant(req, created);
    res.status(201).json({
      success: true,
      message: `Handover ${created.handoverNumber} created. Ask the accountant for the OTP.`,
      data: await loadView(created._id),
    });
  } catch (error) {
    sendError(res, error);
  } finally {
    await session.endSession();
  }
});

const loadOwn = async (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw handoverError(422, 'Invalid handover id.');
  const handover = await CashHandover.findOne({ _id: req.params.id, salesExecutive: req.user._id });
  if (!handover) throw handoverError(404, 'Handover not found.');
  return handover;
};

// POST /:id/verify { otp } — executive enters the OTP the accountant read out
router.post('/:id/verify', requirePermission('cash.handover'), async (req, res) => {
  try {
    const handover = await loadOwn(req);
    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{6}$/.test(otp)) throw handoverError(422, 'Enter the 6-digit OTP.');
    if (handover.status === 'completed') throw handoverError(409, 'This handover is already completed.');
    if (handover.status === 'cancelled') throw handoverError(409, 'This handover was cancelled.');
    if (handover.status === 'expired') throw handoverError(409, 'The OTP has expired. Generate a new OTP.');

    // Count the attempt atomically before checking the code.
    const attempted = await CashHandover.findOneAndUpdate(
      {
        _id: handover._id,
        salesExecutive: req.user._id,
        status: 'pending_otp',
        otpExpiresAt: { $gt: new Date() },
        $expr: { $lt: ['$attempts', '$maxAttempts'] },
      },
      { $inc: { attempts: 1 } },
      { new: true }
    ).select('+otpSalt +otpHash');
    if (!attempted) {
      const latest = await CashHandover.findById(handover._id).select('status attempts maxAttempts');
      if (latest?.status === 'pending_otp' && latest.attempts >= latest.maxAttempts) {
        throw handoverError(429, 'Too many wrong attempts. Generate a new OTP.');
      }
      throw handoverError(409, 'The OTP has expired. Generate a new OTP.');
    }

    if (!otpMatches(otp, attempted.otpSalt, attempted.otpHash)) {
      const left = Math.max(0, attempted.maxAttempts - attempted.attempts);
      throw handoverError(422, left > 0
        ? `Incorrect OTP. ${left} attempt${left === 1 ? '' : 's'} left.`
        : 'Incorrect OTP. No attempts left, generate a new OTP.');
    }

    const completed = await CashHandover.findOneAndUpdate(
      { _id: attempted._id, status: 'pending_otp', otpExpiresAt: { $gt: new Date() } },
      { $set: { status: 'completed', completedAt: new Date() } },
      { new: true }
    );
    if (!completed) throw handoverError(409, 'The handover is no longer pending.');
    res.json({
      success: true,
      message: `₹${completed.amount} handed over.`,
      data: await loadView(completed._id),
      summary: await cashSummaryFor(req.user._id),
    });
  } catch (error) { sendError(res, error); }
});

// POST /:id/cancel
router.post('/:id/cancel', requirePermission('cash.handover'), async (req, res) => {
  try {
    const handover = await loadOwn(req);
    const cancelled = await CashHandover.findOneAndUpdate(
      { _id: handover._id, salesExecutive: req.user._id, status: 'pending_otp' },
      { $set: { status: 'cancelled', cancelledAt: new Date() } },
      { new: true }
    );
    if (!cancelled) throw handoverError(409, 'Only a pending handover can be cancelled.');
    res.json({ success: true, message: 'Handover cancelled.', data: await loadView(cancelled._id) });
  } catch (error) { sendError(res, error); }
});

// POST /:id/regenerate — invalidate the old OTP and issue a new one to the accountant
router.post('/:id/regenerate', requirePermission('cash.handover'), async (req, res) => {
  const session = await mongoose.startSession();
  try {
    const handover = await loadOwn(req);
    if (!['pending_otp', 'expired'].includes(handover.status)) {
      throw handoverError(409, 'Only a pending or expired handover can get a new OTP.');
    }
    let updated;
    await session.withTransaction(async () => {
      await lockExecutive(req.user._id, session);
      const summary = await cashSummaryFor(req.user._id, { session, excludeHandoverId: handover._id });
      if (handover.amount > summary.available + 0.005) {
        throw handoverError(422, `Cash available is now ₹${summary.available}. Cancel this handover and create a new one.`);
      }
      const { fields } = buildOtpFields();
      updated = await CashHandover.findOneAndUpdate(
        { _id: handover._id, salesExecutive: req.user._id, status: { $in: ['pending_otp', 'expired'] } },
        { $set: { ...fields, status: 'pending_otp' }, $inc: { otpRegenerations: 1 } },
        { new: true, session }
      );
      if (!updated) throw handoverError(409, 'The handover is no longer pending.');
    });
    await notifyAccountant(req, updated, { regenerated: true });
    res.json({ success: true, message: 'A new OTP was sent to the accountant.', data: await loadView(updated._id) });
  } catch (error) {
    sendError(res, error);
  } finally {
    await session.endSession();
  }
});

export default router;
