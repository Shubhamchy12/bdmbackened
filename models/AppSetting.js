import mongoose from 'mongoose';

// Small global key/value store for settings that apply to the whole system
// (not to one branch or company). One document per key.
const appSettingSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true },
    value: { type: mongoose.Schema.Types.Mixed, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export default mongoose.model('AppSetting', appSettingSchema);
