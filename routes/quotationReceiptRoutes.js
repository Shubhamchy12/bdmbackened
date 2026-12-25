import { Router } from 'express';
import mongoose from 'mongoose';
import Quotation from '../models/Quotation.js';
import Dealer from '../models/Dealer.js';
import Voucher from '../models/Voucher.js';
import BankAccount from '../models/BankAccount.js';
import { protect, requirePermission } from '../middleware/auth.js';
import { requireBranch } from '../utils/branchScope.js';
import { parseMobile, dealerMobileFilter } from '../utils/dealerLookup.js';

// Customer payments taken against an accepted quotation, from Voucher Entry.
// Each payment line becomes a posted Receipt Voucher (Dr Cash/Bank, Cr customer)
// and the quotation's receivedAmount goes up by the same total.
const router = Router();
router.use(protect);
router.use(requireBranch);

const BANK_METHODS = ['upi', 'neft', 'rtgs', 'cheque'];
const MAX_LINES = 10;
const UTR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\-_/ ]{3,49}$/;
const round2 = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

const fail = (status, message) => Object.assign(new Error(message), { status });
const sendError = (res, error) => {
  const status = error.status || (error.name === 'CastError' ? 422 : 500);
  res.status(status).json({ success: false, message: error.name === 'CastError' ? 'Invalid identifier.' : error.message });
};

const QUOTATION_FIELDS = 'quotationNumber quotationDate validUntil status dealer dealerName dealerCode customerName customerPhone '
  + 'grandTotal receivedAmount items.productName items.productCode items.quantity items.unit items.rate items.totalAmount';

const view = (q) => {
  const received = round2(q.receivedAmount || 0);
  return { ...q, receivedAmount: received, balanceAmount: round2(Math.max(0, Number(q.grandTotal || 0) - received)) };
};

// "9876543210" -> regex that also matches "+91 98765-43210" style stored values.
const phoneRegex = (mobile) => new RegExp(`${mobile.split('').join('\\D*')}$`);

// GET /api/v1/quotation-receipts/lookup?mobile=9876543210
// Accepted quotations in the active branch for this customer / dealer mobile.
router.get('/lookup', requirePermission('finance.management'), async (req, res) => {
  try {
    const mobile = parseMobile(req.query.mobile);
    if (!mobile) return res.status(400).json({ success: false, message: 'Enter the full 10-digit mobile number.' });
    const dealers = await Dealer.find(dealerMobileFilter(mobile)).select('_id').limit(20).lean();
    const quotations = await Quotation.find({
      branch: req.branchScope,
      status: 'accepted',
      $or: [
        { customerPhone: phoneRegex(mobile) },
        ...(dealers.length ? [{ dealer: { $in: dealers.map((d) => d._id) } }] : []),
      ],
    }).select(QUOTATION_FIELDS).sort({ quotationDate: -1 }).limit(50).lean();
    if (!quotations.length) {
      return res.status(404).json({ success: false, message: 'No accepted quotation found for this mobile number.' });
    }
    return res.json({ success: true, data: quotations.map(view) });
  } catch (error) { return sendError(res, error); }
});

// GET /api/v1/quotation-receipts/:quotationId/vouchers — receipts already taken
router.get('/:quotationId/vouchers', requirePermission('finance.management'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.quotationId)) throw fail(422, 'Invalid quotation id.');
    const rows = await Voucher.find({ quotation: req.params.quotationId, status: { $ne: 'cancelled' } })
      .sort({ voucherDate: -1 }).populate('bankAccount', 'accountName bankName').lean();
    res.json({ success: true, data: rows });
  } catch (error) { sendError(res, error); }
});

const parseLines = async (rawLines) => {
  if (!Array.isArray(rawLines) || !rawLines.length) throw fail(422, 'Add at least one payment line.');
  if (rawLines.length > MAX_LINES) throw fail(422, `At most ${MAX_LINES} payment lines.`);
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] || {};
    const label = `Line ${i + 1}`;
    const mode = String(raw.mode || '').trim().toLowerCase();
    if (!['cash', 'bank'].includes(mode)) throw fail(422, `${label}: mode must be cash or bank.`);
    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw fail(422, `${label}: amount must be greater than zero.`);
    const line = { mode, amount: round2(amount) };
    if (mode === 'bank') {
      if (!mongoose.isValidObjectId(raw.bankAccount)) throw fail(422, `${label}: select a company bank account.`);
      const account = await BankAccount.findOne({ _id: raw.bankAccount, isActive: true }).select('accountName bankName').lean();
      if (!account) throw fail(422, `${label}: the selected bank account is not available.`);
      const utr = String(raw.utr || '').trim();
      if (!UTR_PATTERN.test(utr)) throw fail(422, `${label}: enter a valid UTR / reference number.`);
      const method = String(raw.method || 'neft').trim().toLowerCase();
      if (!BANK_METHODS.includes(method)) throw fail(422, `${label}: bank method must be one of ${BANK_METHODS.join(', ')}.`);
      Object.assign(line, { account, utr, method });
    }
    lines.push(line);
  }
  return lines;
};

// Same RV-00001 style as POST /vouchers; on a clash, try the next numbers.
const nextVoucherNumber = async (offset = 0) => {
  const count = await Voucher.countDocuments();
  return `RV-${String(count + 1 + offset).padStart(5, '0')}`;
};

// POST /api/v1/quotation-receipts
// body: { quotationId, lines: [{ mode: 'cash'|'bank', amount, bankAccount?, method?, utr? }], remarks? }
router.post('/', requirePermission('finance.management'), async (req, res) => {
  let reserved = null;
  try {
    const { quotationId, remarks } = req.body || {};
    if (!mongoose.isValidObjectId(quotationId)) throw fail(422, 'Select a quotation.');
    const lines = await parseLines(req.body?.lines);
    const total = round2(lines.reduce((sum, l) => sum + l.amount, 0));

    // Reserve the amount atomically so two accountants cannot over-collect.
    reserved = await Quotation.findOneAndUpdate(
      {
        _id: quotationId,
        branch: req.branchId,
        status: 'accepted',
        $expr: { $lte: [{ $add: [{ $ifNull: ['$receivedAmount', 0] }, total] }, { $add: ['$grandTotal', 0.005] }] },
      },
      { $inc: { receivedAmount: total } },
      { new: true },
    ).select('quotationNumber customerName customerPhone dealerName grandTotal receivedAmount').lean();
    if (!reserved) {
      const exists = await Quotation.findOne({ _id: quotationId, branch: req.branchId }).select('status grandTotal receivedAmount').lean();
      if (!exists) throw fail(404, 'Quotation not found in this branch.');
      if (exists.status !== 'accepted') throw fail(409, 'Only accepted quotations can take a payment.');
      const balance = round2(Number(exists.grandTotal || 0) - Number(exists.receivedAmount || 0));
      throw fail(422, `Amount ₹${total} is more than the balance ₹${balance}.`);
    }

    const party = reserved.customerName || reserved.dealerName || 'Customer';
    const note = String(remarks || '').trim().slice(0, 500);
    const created = [];
    try {
      for (const line of lines) {
        const isBank = line.mode === 'bank';
        const cashOrBank = isBank ? line.account.accountName : 'Cash';
        let voucher = null;
        for (let attempt = 0; attempt < 5 && !voucher; attempt += 1) {
          try {
            voucher = await Voucher.create({
              voucherNumber: await nextVoucherNumber(attempt),
              voucherDate: new Date(),
              voucherType: 'receipt',
              branch: req.branchId,
              quotation: reserved._id,
              customerPhone: reserved.customerPhone || '',
              referenceNumber: reserved.quotationNumber,
              narration: `Received from ${party} against ${reserved.quotationNumber}${note ? ` · ${note}` : ''}`,
              entries: [
                { accountName: cashOrBank, accountType: isBank ? 'bank' : 'cash', debit: line.amount, credit: 0, narration: reserved.quotationNumber },
                { accountName: party, accountType: 'dealer', debit: 0, credit: line.amount, narration: reserved.quotationNumber },
              ],
              totalAmount: line.amount,
              paymentMode: isBank ? line.method : 'cash',
              bankAccount: isBank ? line.account._id : undefined,
              transactionRef: isBank ? line.utr : undefined,
              status: 'posted',
              tallySyncStatus: 'not_synced',
              createdBy: req.user._id,
            });
          } catch (error) {
            if (error.code !== 11000 || attempt === 4) throw error; // voucher number taken, retry
          }
        }
        if (isBank) await BankAccount.findByIdAndUpdate(line.account._id, { $inc: { currentBalance: line.amount } });
        created.push(voucher);
      }
    } catch (error) {
      // Undo what was written so the quotation balance stays correct.
      for (const v of created) {
        await Voucher.findByIdAndUpdate(v._id, { status: 'cancelled' }).catch(() => {});
        if (v.bankAccount) await BankAccount.findByIdAndUpdate(v.bankAccount, { $inc: { currentBalance: -v.totalAmount } }).catch(() => {});
      }
      await Quotation.findByIdAndUpdate(reserved._id, { $inc: { receivedAmount: -total } }).catch(() => {});
      throw error;
    }

    const balance = round2(Math.max(0, Number(reserved.grandTotal || 0) - Number(reserved.receivedAmount || 0)));
    return res.status(201).json({
      success: true,
      message: `₹${total} received against ${reserved.quotationNumber}.`,
      data: {
        quotationNumber: reserved.quotationNumber,
        total,
        receivedAmount: round2(reserved.receivedAmount),
        balanceAmount: balance,
        vouchers: created.map((v) => ({ _id: v._id, voucherNumber: v.voucherNumber, paymentMode: v.paymentMode, amount: v.totalAmount, transactionRef: v.transactionRef || '' })),
      },
    });
  } catch (error) { return sendError(res, error); }
});

export default router;
