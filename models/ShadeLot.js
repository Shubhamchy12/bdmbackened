import mongoose from 'mongoose';

// One production lot of a tile product: the shade (tone), caliber (size grade) and
// batch printed on the carton. Tiles from different lots look different side by side,
// so GRN, stock and orders refer to these instead of free-typed text.
export const normalizeLotKey = (value) => String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');

const shadeLotSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    shade: { type: String, required: true, trim: true, maxlength: 60 },
    batch: { type: String, trim: true, default: '', maxlength: 60 },
    caliber: { type: String, trim: true, default: '', maxlength: 30 },
    grade: { type: String, enum: ['premium', 'standard', 'commercial', 'economy', ''], default: '' },
    productionDate: Date,
    remarks: { type: String, trim: true, default: '', maxlength: 500 },
    status: { type: String, enum: ['active', 'inactive'], default: 'active', index: true },
    // Normalised keys stop "SH-01", "sh 01" and "SH01 " from becoming three lots.
    shadeKey: { type: String, required: true },
    batchKey: { type: String, default: '' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

shadeLotSchema.pre('validate', function setKeys() {
  this.shadeKey = normalizeLotKey(this.shade);
  this.batchKey = normalizeLotKey(this.batch);
});

shadeLotSchema.index({ product: 1, shadeKey: 1, batchKey: 1 }, { unique: true });

export default mongoose.model('ShadeLot', shadeLotSchema);
