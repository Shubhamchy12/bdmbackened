import mongoose from 'mongoose';
import { STICKER_SIZE_KEYS } from '../utils/stickerZpl.js';

/** One row per product per print action: who printed which sticker, when, and whether it worked. */
const stickerPrintLogSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
    productCode: { type: String, required: true, trim: true },
    size: { type: String, enum: STICKER_SIZE_KEYS, required: true },
    copies: { type: Number, required: true, min: 1, max: 500 },
    showPrice: { type: Boolean, required: true },
    status: { type: String, enum: ['success', 'failed'], required: true },
    // How it was printed: straight to the Zebra, a downloaded .zpl file, or the browser print page.
    method: { type: String, enum: ['zebra', 'zpl_download', 'browser'], default: 'zebra' },
    errorMessage: { type: String, trim: true, default: '', maxlength: 500 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

stickerPrintLogSchema.index({ branch: 1, createdAt: -1 });
stickerPrintLogSchema.index({ user: 1, createdAt: -1 });

export default mongoose.model('StickerPrintLog', stickerPrintLogSchema);
