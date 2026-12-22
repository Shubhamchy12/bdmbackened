import mongoose from 'mongoose';

// A role/position added by an administrator (for example "Store Keeper" or "Accountant").
// The built-in roles stay in config/permissions.js and cannot be changed from here. On
// startup the active custom roles are merged into the same registry (see
// services/customRoleService.js), so every existing role check treats them like any other role.
const customRoleSchema = new mongoose.Schema(
  {
    // Stored on users.role. Always starts with "custom_" so it can never collide with a built-in role.
    key: { type: String, required: true, unique: true, trim: true, lowercase: true, match: /^custom_[a-z0-9_]{2,60}$/ },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, trim: true, maxlength: 200, default: '' },
    color: { type: String, trim: true, default: '#1677ff' },
    // Hierarchy level. A user may only assign or manage roles ranked below their own role.
    rank: { type: Number, required: true, min: 1, max: 99 },
    // The existing role this one was modelled on (informational).
    basedOn: { type: String, trim: true, default: '' },
    permissions: [String],
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

// Role names are unique regardless of capital letters.
customRoleSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export default mongoose.model('CustomRole', customRoleSchema);
