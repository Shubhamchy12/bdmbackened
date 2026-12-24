import mongoose from 'mongoose';

// A Sales Executive handing collected cash to an accountant.
//
// Flow: SE creates the request (pending_accountant) -> accountant clicks "Send OTP"
// (otp_sent; OTP delivered in-app to the SE only) -> SE tells the accountant the OTP
// -> accountant enters it (completed). The accountant can reject; the SE can cancel.
//
// The OTP is verified against a salted scrypt hash. `otpCipher` (AES-256-GCM) exists
// only so the SE can read the code in-app; it is never returned to the accountant.
// `coverage` pins the SE cash receipts (Payment) this handover covers (FIFO, set at creation).
// Cash in hand = SE cash receipts (Payment, seReceipt, cash, confirmed) minus completed
// handovers. Pending handovers (pending_accountant, otp_sent) reserve their amount.
//
// `pending_otp` is the legacy status of the old SE-enters-OTP flow; those records carry
// no coverage and are marked `expired` automatically (see expireStaleHandovers).
export const HANDOVER_STATUSES = ['pending_accountant', 'otp_sent', 'completed', 'cancelled', 'rejected', 'expired', 'pending_otp'];
export const PENDING_STATUSES = ['pending_accountant', 'otp_sent'];

const cashHandoverSchema = new mongoose.Schema(
  {
    handoverNumber: { type: String, required: true, unique: true },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },
    salesExecutive: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    accountant: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    amount: { type: Number, required: true, min: 0.01 },
    status: { type: String, enum: HANDOVER_STATUSES, default: 'pending_accountant', index: true },
    coverage: [{
      _id: false,
      payment: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', required: true },
      amount: { type: Number, required: true, min: 0.01 },
    }],
    otpSalt: { type: String, select: false },
    otpHash: { type: String, select: false },
    otpCipher: { type: String, default: '', select: false },
    otpExpiresAt: Date,
    otpGeneratedAt: Date,
    otpSentCount: { type: Number, default: 0 },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 5, min: 1 },
    completedAt: Date,
    cancelledAt: Date,
    rejectedAt: Date,
    rejectReason: { type: String, default: '' },
    remarks: { type: String, default: '' },
  },
  { timestamps: true }
);

cashHandoverSchema.index({ salesExecutive: 1, status: 1, createdAt: -1 });
cashHandoverSchema.index({ accountant: 1, status: 1, createdAt: -1 });

export default mongoose.model('CashHandover', cashHandoverSchema);
