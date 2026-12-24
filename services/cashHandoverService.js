import crypto from 'crypto';
import mongoose from 'mongoose';
import Payment from '../models/Payment.js';
import CashHandover, { PENDING_STATUSES } from '../models/CashHandover.js';
import User from '../models/User.js';
import { ROLE_DEFAULT_PERMISSIONS } from '../config/permissions.js';
import { userHasPermission } from '../middleware/auth.js';

export const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;

const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

// ---------------------------------------------------------------------------
// OTP helpers. The hash is what is verified; the cipher only lets the Sales
// Executive read the code in the app.
// ---------------------------------------------------------------------------
const otpKey = () => crypto.createHash('sha256')
  .update(`cash-handover-otp:${process.env.JWT_SECRET || 'otp'}`)
  .digest();

export const generateOtp = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');

export const hashOtp = (code, salt) => crypto.scryptSync(String(code), salt, 32).toString('hex');

export const otpMatches = (code, salt, expectedHash) => {
  const actual = Buffer.from(hashOtp(code, salt), 'hex');
  const expected = Buffer.from(String(expectedHash || ''), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
};

const encryptOtp = (code) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', otpKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(code), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64')).join('.');
};

export const decryptOtp = (payload) => {
  try {
    const [iv, tag, encrypted] = String(payload || '').split('.').map((part) => Buffer.from(part, 'base64'));
    if (!iv || !tag || !encrypted) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', otpKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
};

/** New OTP material for a handover. The code is shown only to the Sales Executive. */
export const buildOtpFields = () => {
  const code = generateOtp();
  const otpSalt = crypto.randomBytes(16).toString('hex');
  return {
    code,
    fields: {
      otpSalt,
      otpHash: hashOtp(code, otpSalt),
      otpCipher: encryptOtp(code),
      otpGeneratedAt: new Date(),
      otpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
      attempts: 0,
    },
  };
};

export const generateHandoverNumber = () => {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `CH-${stamp}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

/**
 * - Legacy `pending_otp` records (old flow, no receipt coverage) become `expired`.
 * - An `otp_sent` handover whose OTP lapsed returns to `pending_accountant`; the cash
 *   stays reserved and the accountant can send a new OTP.
 */
export const expireStaleHandovers = async () => {
  await CashHandover.updateMany({ status: 'pending_otp' }, { $set: { status: 'expired' } });
  await CashHandover.updateMany(
    { status: 'otp_sent', otpExpiresAt: { $lte: new Date() } },
    { $set: { status: 'pending_accountant', otpCipher: '' }, $unset: { otpHash: '', otpSalt: '' } }
  );
};

// ---------------------------------------------------------------------------
// Receipt coverage (FIFO). A handover covers the SE's oldest un-handed-over cash
// receipts first. Pure function so it can be tested without a database.
//   payments        [{ _id, amount }] oldest first
//   coveredByPayment Map(paymentId -> amount) already claimed by completed/pending handovers
//   legacyHandedOver amount of completed handovers that have no coverage (old flow);
//                    treated as consumed from the oldest receipts
// Returns [{ payment, amount }] summing to `amount` (throws if not enough uncovered cash).
// ---------------------------------------------------------------------------
export const allocateFifoCoverage = (payments, coveredByPayment, legacyHandedOver, amount) => {
  let legacyLeft = round2(legacyHandedOver || 0);
  let needed = round2(amount);
  const coverage = [];
  for (const p of payments) {
    let free = round2(Number(p.amount) - (coveredByPayment.get(String(p._id)) || 0));
    if (free <= 0) continue;
    if (legacyLeft > 0) {
      const used = Math.min(free, legacyLeft);
      legacyLeft = round2(legacyLeft - used);
      free = round2(free - used);
      if (free <= 0) continue;
    }
    if (needed <= 0) break;
    const take = round2(Math.min(free, needed));
    coverage.push({ payment: p._id, amount: take });
    needed = round2(needed - take);
  }
  if (needed > 0.005) throw Object.assign(new Error('Not enough uncovered cash receipts for this amount.'), { status: 422 });
  return coverage;
};

/** Load the SE's cash receipts and existing claims, then allocate `amount` FIFO. */
export const computeCoverage = async (seId, amount, { session = null } = {}) => {
  const id = toObjectId(seId);
  const q = (query) => (session ? query.session(session) : query);
  const payments = await q(Payment.find({ seReceipt: true, collectedBy: id, paymentMode: 'cash', status: 'confirmed' })
    .select('_id amount').sort({ paymentDate: 1, _id: 1 }).lean());
  const claims = await q(CashHandover.find({
    salesExecutive: id,
    status: { $in: ['completed', ...PENDING_STATUSES] },
  }).select('amount status coverage').lean());
  const covered = new Map();
  let legacy = 0;
  for (const h of claims) {
    if (h.coverage?.length) {
      for (const c of h.coverage) covered.set(String(c.payment), round2((covered.get(String(c.payment)) || 0) + c.amount));
    } else if (h.status === 'completed') {
      legacy = round2(legacy + h.amount);
    }
  }
  return allocateFifoCoverage(payments, covered, legacy, amount);
};

// ---------------------------------------------------------------------------
// Cash in hand
// cash in hand = confirmed SE cash receipts - completed handovers
// reserved     = live (unexpired) pending handovers; they cap new handovers but do
//                not reduce cash in hand until the OTP is verified.
// ---------------------------------------------------------------------------
const sumBy = (rows) => new Map(rows.map((row) => [String(row._id), row.total]));

export const cashSummaryFor = async (seId, { session = null, excludeHandoverId = null } = {}) => {
  const id = toObjectId(seId);
  const withSession = (agg) => (session ? agg.session(session) : agg);
  const pendingMatch = {
    salesExecutive: id,
    status: { $in: PENDING_STATUSES },
    ...(excludeHandoverId ? { _id: { $ne: toObjectId(excludeHandoverId) } } : {}),
  };
  // Sequential: operations inside one transaction session must not run in parallel.
  const received = await withSession(Payment.aggregate([
    { $match: { seReceipt: true, collectedBy: id, paymentMode: 'cash', status: 'confirmed' } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]));
  const handed = await withSession(CashHandover.aggregate([
    { $match: { salesExecutive: id, status: 'completed' } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]));
  const reserved = await withSession(CashHandover.aggregate([
    { $match: pendingMatch },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]));
  const receivedTotal = round2(received[0]?.total || 0);
  const handedTotal = round2(handed[0]?.total || 0);
  const cashInHand = round2(Math.max(0, receivedTotal - handedTotal));
  const reservedTotal = round2(reserved[0]?.total || 0);
  return {
    totalCollected: receivedTotal,
    totalHandedOver: handedTotal,
    cashInHand,
    reserved: reservedTotal,
    available: round2(Math.max(0, cashInHand - reservedTotal)),
  };
};

/** Cash in hand for every SE that has collected or handed over cash. */
export const cashSummaryForAll = async () => {
  const [received, handed, reserved] = await Promise.all([
    Payment.aggregate([
      { $match: { seReceipt: true, paymentMode: 'cash', status: 'confirmed', collectedBy: { $ne: null } } },
      { $group: { _id: '$collectedBy', total: { $sum: '$amount' } } },
    ]),
    CashHandover.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: '$salesExecutive', total: { $sum: '$amount' } } },
    ]),
    CashHandover.aggregate([
      { $match: { status: { $in: PENDING_STATUSES } } },
      { $group: { _id: '$salesExecutive', total: { $sum: '$amount' } } },
    ]),
  ]);
  const receivedMap = sumBy(received);
  const handedMap = sumBy(handed);
  const reservedMap = sumBy(reserved);
  const ids = [...new Set([...receivedMap.keys(), ...handedMap.keys()])];
  const users = await User.find({ _id: { $in: ids } }).select('name email phone').lean();
  const userMap = new Map(users.map((u) => [String(u._id), u]));
  return ids.map((id) => {
    const collected = round2(receivedMap.get(id) || 0);
    const handedOver = round2(handedMap.get(id) || 0);
    const cashInHand = round2(Math.max(0, collected - handedOver));
    const reservedTotal = round2(reservedMap.get(id) || 0);
    return {
      salesExecutive: { _id: id, name: userMap.get(id)?.name || 'Unknown', phone: userMap.get(id)?.phone || '' },
      totalCollected: collected,
      totalHandedOver: handedOver,
      cashInHand,
      reserved: reservedTotal,
    };
  }).sort((a, b) => b.cashInHand - a.cashInHand);
};

// ---------------------------------------------------------------------------
// Accountants = active users holding finance.management (role defaults included).
// ---------------------------------------------------------------------------
export const findFinanceUsers = async ({ branch = null, excludeUserId = null } = {}) => {
  const users = await User.find({ status: 'Active' })
    .select('name email role permissions permissionMode assignedBranches')
    .lean();
  return users.filter((user) => {
    if (excludeUserId && String(user._id) === String(excludeUserId)) return false;
    const permissions = user.permissionMode === 'role_default'
      ? [...(ROLE_DEFAULT_PERMISSIONS[user.role] || [])]
      : (user.permissions || []);
    if (!userHasPermission({ role: user.role, permissions }, 'finance.management')) return false;
    if (!branch || ['super_admin', 'owner'].includes(user.role)) return true;
    return (user.assignedBranches || []).some((b) => String(b) === String(branch));
  });
};
