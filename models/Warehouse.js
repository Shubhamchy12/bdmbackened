import mongoose from 'mongoose';

const warehouseSchema = new mongoose.Schema(
  {
    warehouseCode:  { type: String, trim: true },
    name:           { type: String, required: true, trim: true },
    branch:         { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },
    // Company (legal entity) the warehouse belongs to.
    company:        { type: mongoose.Schema.Types.ObjectId, ref: 'Company', index: true },
    // Free text so users can add their own warehouse types (main, branch, transit, godown, ...).
    type:           { type: String, trim: true, maxlength: 60, default: 'main' },
    address:        { type: String, trim: true, default: '' },
    city:           { type: String, trim: true, default: '' },
    state:          { type: String, trim: true, default: '' },
    pinCode:        { type: String, trim: true, default: '' },
    region:         { type: mongoose.Schema.Types.ObjectId, ref: 'Region' },
    // Manager is picked from HRMS employees; name and phone are copied for display and search.
    manager:        { type: mongoose.Schema.Types.ObjectId, ref: 'Employee' },
    managerName:    { type: String, trim: true, default: '' },
    managerPhone:   { type: String, trim: true, default: '' },
    email:          { type: String, trim: true, default: '' },
    capacity:       { type: String, trim: true, default: '' },
    zones:          [String],
    status:         { type: String, enum: ['active', 'inactive', 'maintenance'], default: 'active' },
    createdBy:      { type: mongoose.Schema.Types.ObjectId },
  },
  { timestamps: true }
);

warehouseSchema.index({ branch: 1, warehouseCode: 1 }, { unique: true, sparse: true });
warehouseSchema.index({ branch: 1, name: 1 }, { unique: true });
warehouseSchema.index({ branch: 1, status: 1 });

export default mongoose.model('Warehouse', warehouseSchema);
