import mongoose from 'mongoose';

const productSchema = new mongoose.Schema(
  {
    productCode: { type: String, unique: true, sparse: true, trim: true },
    itemName: { type: String, required: true, trim: true },
    aliasName: { type: String, trim: true, default: '' },
    description: { type: String, trim: true, default: '' },
    // Product Details tab content (shown on the website product page)
    applications: { type: String, trim: true, default: '' }, // newline-separated list or HTML
    maintenance: { type: String, trim: true, default: '' },
    disclaimer: { type: String, trim: true, default: '' },
    hsnCode: { type: String, trim: true, default: '' },
    gst: { type: Number, required: true, min: 0, max: 28, default: 18 },

    // ── Taxonomy ──────────────────────────────────────────────────────────
    // Category is the spine, and it is the only required part: it decides which
    // attributes the product carries and how its quantity is calculated. Everything
    // else is optional.
    //
    // Brand is NOT a parent any more. It is a filter — a cement bag may have no brand
    // at all, and forcing one is what pushed the legacy data into brand-named
    // categories like "KAJARIA CATEGORY".
    //
    // `subcategory` now points at a level-3 Category node; the standalone Subcategory
    // collection is deprecated. The ref is switched here so `populate('subcategory')`
    // resolves against the tree once the migration has run.
    category: { type: mongoose.Schema.Types.ObjectId, ref: 'Category', required: true },
    subcategory: { type: mongoose.Schema.Types.ObjectId, ref: 'Category' },
    brand: { type: mongoose.Schema.Types.ObjectId, ref: 'Brand' },

    // ── Flexible attributes ───────────────────────────────────────────────
    // Whatever the product's category declares via AttributeDefinition: `finish`,
    // `packSize`, `grade`, `thickness` … Keys are the definition `key`, values are the
    // entered value. This is what carries the other eighteen verticals without adding
    // a column per vertical.
    attributes: { type: Map, of: mongoose.Schema.Types.Mixed, default: undefined },
    // Product Management form: the product type chosen in Step 1 (tiles, granite, marble...)
    // and the type-specific / admin-added specifications entered with it. Stored as-is,
    // separate from `attributes`, which is validated against the category definitions.
    categoryType: { type: String, trim: true, default: '' },
    specifications: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // ── Item type ───────────────────────────────────────────────────────────────────
    // One product model for every kind of item. `itemType` decides which fields the form
    // shows, which rules apply and how stock behaves (see config/itemTypeConfig.js).
    // Products saved before item types existed read back as TILES through this default, and
    // scripts/migrateItemTypes.js writes it to the stored documents.
    itemType: {
      type: String,
      enum: ['TILES', 'SLAB', 'RAW_BLOCK', 'AAC_BLOCK', 'SANITARY', 'FITTINGS'],
      default: 'TILES',
    },
    // Type-specific values from the item type config (stoneName, modelNo, pcsPerBox ...).
    // Deliberately separate from `attributes`: that field is checked against the category's
    // AttributeDefinition rows and drops any key those rows do not declare, so it cannot
    // carry config-driven fields. Keep `attributes` as it is for the old category system.
    itemAttributes: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Product Access: which companies may see this product and which details each sees.
    sharedWithAll: { type: Boolean, default: true },
    allowedCompanyCodes: { type: [String], default: undefined },
    companyColumns: { type: mongoose.Schema.Types.Mixed, default: undefined },

    // Tile-specific fields
    tileSize: { type: String, trim: true, default: '' },
    thickness: { type: String, trim: true, default: '' },
    finish: { type: String, trim: true, default: '' },
    surface: { type: String, trim: true, default: '' },
    colour: { type: String, trim: true, default: '' },
    design: { type: String, trim: true, default: '' },
    // Free text: the product form lets staff add their own grade values.
    grade: { type: String, trim: true, default: '' },
    collection: { type: String, trim: true, default: '' },

    // Additional tile-industry fields
    tileType: { type: String, trim: true, default: '' },  // Ceramic, Vitrified, GVT, PGVT, etc.
    applicationArea: { type: String, trim: true, default: '' }, // Floor, Wall, Bathroom, Parking, Elevation
    antiSkidRating: { type: String, trim: true, default: '' }, // R9, R10, R11
    waterAbsorption: { type: String, trim: true, default: '' }, // e.g. "<0.5%"
    breakingStrength: { type: String, trim: true, default: '' }, // e.g. "2000N"
    countryOfOrigin: { type: String, trim: true, default: 'India' },
    manufacturer: { type: String, trim: true, default: '' }, // Actual manufacturer if different from brand
    barcode: { type: String, trim: true, sparse: true },

    // Units. Existing `unit` remains the commercial/display UOM. Inventory fields
    // are additive and default to factor-1 semantics for legacy products.
    unit: { type: String, required: true, default: 'Box', trim: true },
    inventoryBaseUom: { type: String, trim: true, default: function () { return this.unit || 'Box'; } },
    inventoryUomVersion: { type: Number, min: 1, default: 1 },
    uomConversions: {
      type: [{
        uom: { type: String, required: true, trim: true },
        toBaseFactor: { type: Number, required: true, min: 0.000000001 },
        precision: { type: Number, min: 0, max: 6, default: 6 },
        allowFraction: { type: Boolean, default: true },
        version: { type: Number, min: 1, default: 1 },
        effectiveFrom: { type: Date, default: () => new Date(0) },
      }],
      default: function () { return [{ uom: this.unit || 'Box', toBaseFactor: 1, precision: 6, allowFraction: true, version: 1, effectiveFrom: new Date(0) }]; },
    },
    piecesPerBox: { type: Number, min: 0, default: 0 },
    sqftPerBox: { type: Number, min: 0, default: 0 },
    weightPerBox: { type: Number, min: 0, default: 0 },

    // Pricing
    basicPrice: { type: Number, min: 0, default: 0 },       // Base purchase price
    excessPrice: { type: Number, min: 0, default: 0 },       // Max excess allowed above basic (margin cap)
    maxPurchaseRate: { type: Number, min: 0, default: 0 },   // Auto: basicPrice + excessPrice
    purchaseRate: { type: Number, min: 0, default: 0 },
    landingCost: { type: Number, min: 0, default: 0 },
    mrp: { type: Number, min: 0, default: 0 },
    retailRate: { type: Number, min: 0, default: 0 },
    dealerRate: { type: Number, min: 0, default: 0 },
    wholesaleRate: { type: Number, min: 0, default: 0 },
    distributorRate: { type: Number, min: 0, default: 0 },
    projectRate: { type: Number, min: 0, default: 0 },
    builderRate: { type: Number, min: 0, default: 0 },
    minimumSellingRate: { type: Number, min: 0, default: 0 },

    // Stock settings
    minStockLevel: { type: Number, min: 0, default: 0 },
    reorderLevel: { type: Number, min: 0, default: 0 },

    // Media
    images: [String],
    videos: [String],           // product video URLs
    images360: [String],        // 360-degree image URLs
    cataloguePdf: { type: String, default: '' }, // catalogue PDF URL

    // Image embedding for visual search (1000-dim MobileNetV2-12 ONNX features, L2-normalised)
    imageEmbedding: { type: [Number], default: null },
    imageEmbeddingVersion: { type: Number, default: 1 }, // bump when model changes to trigger re-index
    imageEmbeddingUpdatedAt: { type: Date, default: null },

    // Flags
    status: { type: String, enum: ['active', 'inactive', 'draft'], default: 'active' },
    isNewArrival: { type: Boolean, default: false },
    isFeatured: { type: Boolean, default: false },
    isDealOfWeek: { type: Boolean, default: false },  // shown in "Deals of the Week" on the website
    onlineVisible: { type: Boolean, default: true },
    dealerVisible: { type: Boolean, default: true },

    // Sales type
    salesType: { type: String, enum: ['Regular Sale', 'CD Sales'], default: 'Regular Sale' },
    productType: { type: String, enum: ['Regular Product', 'AO Product'], default: 'Regular Product' },

    // Storefront ratings (aggregate from reviews; updated when reviews are posted)
    rating: { type: Number, min: 0, max: 5, default: null },
    reviewCount: { type: Number, min: 0, default: 0 },

    // Tally Integration
    tallyStockItemName: { type: String, trim: true, default: '' },
    tallyGUID: { type: String, trim: true, default: '' },
    tallySyncStatus: { type: String, enum: ['not_synced', 'pending', 'synced', 'failed', 'tally_created'], default: 'not_synced' },
    tallySyncDate: Date,

    createdBy: { type: mongoose.Schema.Types.ObjectId },
  },
  { timestamps: true, suppressReservedKeysWarning: true }
);

// Indexes for fast search/filter at 1 lakh products
productSchema.index({ itemName: 'text', productCode: 'text', aliasName: 'text' });
productSchema.index({ brand: 1, category: 1, subcategory: 1 });
productSchema.index({ status: 1 });
// Wildcard index so storefront filters can query any category-defined attribute key
// (`attributes.finish`, `attributes.packSize`, …) without the schema knowing the names
// in advance. Without this, every attribute filter is a collection scan.
productSchema.index({ 'attributes.$**': 1 });
// Index for visual search - products with embeddings
productSchema.index({ imageEmbedding: 1, status: 1, onlineVisible: 1 });

// Auto-calculate maxPurchaseRate before save
productSchema.pre('save', function (next) {
  if (this.basicPrice !== undefined || this.excessPrice !== undefined) {
    this.maxPurchaseRate = (this.basicPrice || 0) + (this.excessPrice || 0);
  }
  next();
});

// Also handle findOneAndUpdate
productSchema.pre('findOneAndUpdate', function (next) {
  const update = this.getUpdate();
  if (update.basicPrice !== undefined || update.excessPrice !== undefined) {
    const basic = update.basicPrice ?? update.$set?.basicPrice ?? 0;
    const excess = update.excessPrice ?? update.$set?.excessPrice ?? 0;
    if (update.$set) {
      update.$set.maxPurchaseRate = basic + excess;
    } else {
      update.maxPurchaseRate = (update.basicPrice || 0) + (update.excessPrice || 0);
    }
  }
  next();
});

export default mongoose.model('Product', productSchema);
