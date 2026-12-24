import mongoose from 'mongoose';

// A Sales Executive handing collected cash to an accountant. The OTP is verified
// against a salted hash. `otpCipher` (AES-256-GCM) exists only so the chosen
// accountant can read the code in-app; it is never returned to the executive.
// Cash in hand = SE cash receipts (Payment, seReceipt, cash, confirmed) minus
// completed handovers. Pending handovers reserve their amount but do not reduce it.
const cashHandoverSchema = new mongoose.Schema(
  {
    handoverNumber: { type: String, required: true, unique: true },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },
    salesExecutive: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    accountant: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    amount: { type: Number, required: true, min: 0.01 },
    status: {
      type: String,
      enum: ['pending_otp', 'completed', 'cancelled', 'expired'],
      default: 'pending_otp',
      index: true,
    },
    otpSalt: { type: String, required: true, select: false },
    otpHash: { type: String, required: true, select: false },
    otpCipher: { type: String, default: '', select: false },
    otpExpiresAt: { type: Date, required: true },
    otpGeneratedAt: { type: Date, default: Date.now },
    otpRegenerations: { type: Number, default: 0 },
    attempts: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 5, min: 1 },
    completedAt: Date,
    cancelledAt: Date,
    remarks: { type: String, default: '' },
  },
  { timestamps: true }
);

cashHandoverSchema.index({ salesExecutive: 1, status: 1, createdAt: -1 });
cashHandoverSchema.index({ accountant: 1, status: 1, createdAt: -1 });

export default mongoose.model('CashHandover', cashHandoverSchema);
