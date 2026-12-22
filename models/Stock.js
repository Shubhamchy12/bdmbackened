import mongoose from 'mongoose';

/**
 * Stock tracked at Product → Warehouse → Shade → Batch level
 * This is the CRITICAL tile-industry model (Section 5 of requirements)
 */
const stockSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },
    warehouse: { type: mongoose.Schema.Types.ObjectId, ref: 'Warehouse', required: true },
    shade: { type: String, default: '' },
    batch: { type: String, default: '' },

    // Quantities
    totalQty: { type: Number, default: 0 },
    availableQty: { type: Number, default: 0 },
    reservedQty: { type: Number, default: 0 },
    // Held for an approved quotation that has not become a Sales Order yet.
    // Carved out of availableQty so the same stock cannot be promised twice, and
    // released automatically when the hold TTL lapses.
    quotedQty: { type: Number, default: 0 },
    blockedQty: { type: Number, default: 0 },
    damagedQty: { type: Number, default: 0 },
    sampleQty: { type: Number, default: 0 },
    transitQty: { type: Number, default: 0 },
    shortQty: { type: Number, default: 0 },

    // Stable inventory-UOM snapshot. These fields are deliberately excluded from
    // the unique key and do not reinterpret or multiply legacy balances.
    baseUnit: { type: String, trim: true, default: 'Unit' },
    uomVersion: { type: Number, min: 1, default: 1 },

    // Location within warehouse
    zone: { type: String, default: '' },
    rack: { type: String, default: '' },
    bin: { type: String, default: '' },

    // Valuation
    purchaseRate: { type: Number, default: 0 },
    landingCost: { type: Number, default: 0 },

    // Tracking
    lastGRNDate: Date,
    lastSaleDate: Date,

    // Tally
    tallySyncStatus: { type: String, enum: ['not_synced', 'pending', 'synced', 'failed'], default: 'not_synced' },

    // ── Item type fields (see config/itemTypeConfig.js) ─────────────────────────────
    // Every field below is additive. Rows saved before item types existed keep working: they
    // read back as TILES / BATCH_QUANTITY, and scripts/migrateItemTypes.js stores that.
    // Fields that do not apply to a type stay null, never 0 or '', so "not used" and "zero"
    // can be told apart and the partial unique indexes below ignore them.
    itemType: {
      type: String,
      enum: ['TILES', 'SLAB', 'RAW_BLOCK', 'AAC_BLOCK', 'SANITARY', 'FITTINGS'],
      default: 'TILES',
    },
    trackingMode: {
      type: String,
      enum: ['BATCH_QUANTITY', 'SIZE_QUANTITY', 'PIECE_QUANTITY', 'INDIVIDUAL_PIECE'],
      default: 'BATCH_QUANTITY',
    },
    // Commercial / display unit (Box, Pcs, CBM ...). `baseUnit` above stays the inventory
    // UOM snapshot and is not touched.
    unit: { type: String, trim: true, default: null },
    // Tiles: loose pieces that do not make a full box. Counted separately from boxes.
    loosePcs: { type: Number, min: 0, default: 0 },
    colour: { type: String, trim: true, default: null },
    grade: { type: String, trim: true, default: null },
    calibre: { type: String, trim: true, default: null },
    finish: { type: String, trim: true, default: null },
    modelNo: { type: String, trim: true, default: null },
    // Slab No / Block No. For SLAB and RAW_BLOCK the same value is also stored in `batch`, so
    // the existing unique index (branch+product+warehouse+shade+batch) already allows only one
    // row per piece and did not have to be rebuilt.
    identityNo: { type: String, trim: true, default: null },
    parentIdentityNo: { type: String, trim: true, default: null },
    bundleNo: { type: String, trim: true, default: null },
    quarry: { type: String, trim: true, default: null },
    // Dimensions are always stored in millimetres. `dimensionUnit` remembers the unit the user
    // typed them in (mm, cm, inch, ft) so the screen can show them back the same way.
    length: { type: Number, min: 0, default: null },
    width: { type: Number, min: 0, default: null },
    height: { type: Number, min: 0, default: null },
    thickness: { type: Number, min: 0, default: null },
    dimensionUnit: { type: String, enum: ['mm', 'cm', 'inch', 'ft'], default: 'mm' },
    grossSqft: { type: Number, min: 0, default: null },
    netSqft: { type: Number, min: 0, default: null },
    cbm: { type: Number, min: 0, default: null },
    weightTon: { type: Number, min: 0, default: null },
    photo: { type: String, trim: true, default: null },
    // Lifecycle of an individual piece (AVAILABLE, QUOTED, RESERVED, SOLD, CUT, DAMAGED).
    // Null for quantity-tracked types.
    status: {
      type: String,
      enum: ['AVAILABLE', 'QUOTED', 'RESERVED', 'SOLD', 'CUT', 'DAMAGED', null],
      default: null,
    },
    // Fittings with serialRequired: one row per serial number, quantity 1.
    serialNo: { type: String, trim: true, default: null },
    warrantyExpiryDate: { type: Date, default: null },
  },
  { timestamps: true }
);

// CRITICAL: Compound unique index — one row per product+warehouse+shade+batch
stockSchema.index({ branch: 1, product: 1, warehouse: 1, shade: 1, batch: 1 }, { unique: true });
stockSchema.index({ branch: 1, product: 1, availableQty: 1 });
stockSchema.index({ branch: 1, warehouse: 1 });
// A Slab No / Block No exists once per branch, and a fittings Serial No exists once per
// branch. Partial indexes: they only cover rows where the field is a string, so every old row
// and every quantity-tracked row (identityNo / serialNo null) is outside the index. The
// indexes are empty on existing data, so building them is instant and cannot conflict.
// The existing compound unique index above is unchanged.
stockSchema.index(
  { branch: 1, identityNo: 1 },
  { unique: true, name: 'uniq_branch_identityNo', partialFilterExpression: { identityNo: { $type: 'string' } } },
);
stockSchema.index(
  { branch: 1, serialNo: 1 },
  { unique: true, name: 'uniq_branch_serialNo', partialFilterExpression: { serialNo: { $type: 'string' } } },
);

export default mongoose.model('Stock', stockSchema);
