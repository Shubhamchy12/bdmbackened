import mongoose from 'mongoose';
import { STICKER_SIZE_KEYS, SUPPORTED_DPI, DEFAULT_STICKER_SIZE, DEFAULT_DPI, DEFAULT_QR_BASE_URL } from '../utils/stickerZpl.js';

/**
 * Sticker / label printer settings, one document per branch, so a branch's printer name and
 * DPI do not have to be chosen again on every print.
 */
const labelSettingSchema = new mongoose.Schema(
  {
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', required: true, unique: true },
    defaultSize: { type: String, enum: STICKER_SIZE_KEYS, default: DEFAULT_STICKER_SIZE },
    printerName: { type: String, trim: true, default: '', maxlength: 120 },
    dpi: { type: Number, enum: SUPPORTED_DPI, default: DEFAULT_DPI },
    showPriceDefault: { type: Boolean, default: true },
    qrBaseUrl: { type: String, trim: true, default: DEFAULT_QR_BASE_URL, maxlength: 200 },
    // ZPL ~SD (0..30) and ^PR (2..8). null = leave the printer's own setting alone.
    darkness: { type: Number, min: 0, max: 30, default: null },
    speed: { type: Number, min: 2, max: 8, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

export default mongoose.model('LabelSetting', labelSettingSchema);
