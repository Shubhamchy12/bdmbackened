/**
 * itemTypeConfig: the single source of truth for how each item type behaves.
 *
 * The backend validates and applies stock rules from this file. The frontend loads the same
 * object from GET /api/v1/item-type-config and builds its forms, tables and filters from it.
 * Changing a field, column, unit or conversion here changes both sides.
 *
 * Nothing here touches the database. This file is data plus a few small helpers.
 *
 * ── Field definition ────────────────────────────────────────────────────────────────────
 *   name         key used in the payload
 *   label        text shown to the user
 *   type         text | textarea | number | integer | select | boolean | date | image |
 *                serialList | stockPick | ref | list
 *   required     true, or `requiredWhen: { field, equals }` for conditional requirements
 *   visibleWhen  { field, equals }  hide the field unless the condition holds
 *   options      fixed choices for `select`
 *   optionsSource { endpoint, field }  choices fetched from an existing API (GET /products/options)
 *   computed     true = calculated from a conversion, shown read-only, never typed
 *   unit         display unit only
 *   target       (product common fields) the REAL Product model field this maps to
 *   storeIn      'column' for a Product column, 'itemAttributes' for the Product.itemAttributes
 *                JSON (not the old Product.attributes, which is tied to category definitions)
 *   dimension    true = a length stored in millimetres. The form lets the user type it in mm,
 *                cm, inch or ft (see `dimensionUnits`) and converts to mm before saving.
 *   autoDefault  true = the form hides the field and fills it from the item type
 *                (`categoryDefault`), so the user never picks the same thing twice.
 *
 * ── Category ────────────────────────────────────────────────────────────────────────────
 *   categoryDefault { systemKey, categoryName? } says where the type's products are filed in
 *   the existing category tree. services/itemTypeCategoryService.js resolves it against the
 *   database at request time. `systemKey` is the permanent machine name of a department
 *   (models/Category.js); `categoryName`, when set, picks a category inside that department.
 *   A type whose category does not exist is reported, never created silently.
 *
 * ── Conversions ─────────────────────────────────────────────────────────────────────────
 *   { id, scope, label, output, expr, precision?, when? }
 *   `expr` is a JSON expression tree (see utils/itemTypeFormula.js). `scope` says where it
 *   runs. Variable names are SEMANTIC (boxes, sqft, pieces ...). Steps 5 and 7 bind them to
 *   the concrete line fields of the existing GRN, quotation and dispatch documents.
 *
 * ── Rules ───────────────────────────────────────────────────────────────────────────────
 *   { code, stage, message, ...params }
 *   `code` names a behaviour implemented in the backend rule layer (Step 4). The message is
 *   what the user sees, so the frontend can show the same text before the server rejects it.
 */

export const CONFIG_VERSION = '1.0.0';

export const ITEM_TYPES = Object.freeze(['TILES', 'SLAB', 'RAW_BLOCK', 'AAC_BLOCK', 'SANITARY', 'FITTINGS']);

/**
 * How stock is counted.
 *   QUANTITY  one Stock row holds a quantity (the way the system works today)
 *   ONE       one Stock row is one physical piece, quantity is always 1
 * `identityField` is the Stock field that names a single piece. It is also copied into
 * `batch`, so the existing unique index (branch+product+warehouse+shade+batch) keeps
 * guaranteeing one row per piece without being rebuilt.
 */
export const TRACKING_MODES = Object.freeze({
  BATCH_QUANTITY: { label: 'Quantity by shade / batch', quantityMode: 'QUANTITY', identityField: null },
  SIZE_QUANTITY: { label: 'Quantity by size', quantityMode: 'QUANTITY', identityField: null },
  PIECE_QUANTITY: { label: 'Quantity by piece', quantityMode: 'QUANTITY', identityField: null },
  INDIVIDUAL_PIECE: { label: 'Individual piece', quantityMode: 'ONE', identityField: 'identityNo' },
});

/** Rule codes the backend must implement. Used by validateItemTypeConfig() to catch typos. */
export const RULE_CODES = Object.freeze([
  'NO_MIX_IN_LINE',           // one quotation/sale line may not mix these stock attributes
  'SHOW_SHADE_TOTALS',        // stock search shows the total and the quantity per shade
  'IDENTITY_REQUIRED_ON_SALE', // sale must name the exact Slab No / Block No
  'IDENTITY_UNIQUE',          // identityNo is unique per branch
  'SELLABLE_STATUS_ONLY',     // only pieces whose status is sellable can be quoted or sold
  'QTY_ALWAYS_ONE',           // quantity of a stock row is fixed at 1
  'CUT_CREATES_REMNANT',      // cutting a slab creates a new stock row for the offcut
  'CUT_CREATES_SLABS',        // cutting a block creates SLAB stock rows
  'BREAKAGE_ENTRY',           // breakage is a separate entry, not an adjustment of available
  'SET_ALL_PARTS_AVAILABLE',  // a set item sells only when every part is available
  'COLOUR_MUST_MATCH',        // the colour sold must equal the colour in stock
  'DISPLAY_TO_SAMPLE_BUCKET', // display pieces go to sampleQty, not availableQty
  'SERVICE_ENTRY',            // defect / replacement / company claim entry
  'SERIAL_REQUIRED',          // serial numbers are mandatory (when the product says so)
  'SERIAL_UNIQUE',            // a serial number can exist only once
  'WARRANTY_FROM_INVOICE',    // warranty expiry is counted from the invoice date
  'WARRANTY_CLAIM_ENTRY',     // warranty claim entry
]);

// ── builders ────────────────────────────────────────────────────────────────────────────
const field = (name, label, type = 'text', extra = {}) => ({ name, label, type, required: false, ...extra });
const required = (name, label, type = 'text', extra = {}) => field(name, label, type, { required: true, ...extra });
const column = (key, label, extra = {}) => ({ key, label, type: 'text', ...extra });
const op = (name, ...args) => ({ op: name, args });
const rule = (code, stage, message, extra = {}) => ({ code, stage, message, ...extra });
const conversion = (id, scope, label, output, expr, extra = {}) => ({ id, scope, label, output, expr, ...extra });

const MM2_PER_SQFT = 92903.04;
const MM3_PER_CBM = 1e9;

/**
 * Units a length can be typed in. The database always stores millimetres. `toMm` is the
 * exact factor (1 inch = 25.4 mm, 1 ft = 304.8 mm). Used for Slab and Raw Block only; Tiles
 * and AAC sizes stay the text sizes the system already uses.
 */
export const DIMENSION_UNITS = {
  mm: { label: 'mm', toMm: 1 },
  cm: { label: 'cm', toMm: 10 },
  inch: { label: 'inch', toMm: 25.4 },
  ft: { label: 'ft', toMm: 304.8 },
};
const STONE_DIMENSION_UNITS = { allowed: ['mm', 'cm', 'inch', 'ft'], default: 'mm', storageUnit: 'mm' };

/** The Product JSON field that holds type-specific values. */
export const PRODUCT_ATTRIBUTES_FIELD = 'itemAttributes';

/** Product-form fields every item type shares. `target` is the real Product field. */
const COMMON_PRODUCT_FIELDS = [
  // Product.category is still required in the database (old reports use it), but the form does
  // not ask for it: it is filled from the item type's `categoryDefault`.
  required('category', 'Category', 'ref', { target: 'category', ref: 'Category', storeIn: 'column', autoDefault: true, hidden: true }),
  field('subcategory', 'Sub Category', 'ref', { target: 'subcategory', ref: 'Category', storeIn: 'column' }),
  field('brand', 'Brand', 'ref', { target: 'brand', ref: 'Brand', storeIn: 'column' }),
  // `series` has no Product column today. It maps to `collection`, the nearest existing field.
  field('series', 'Series', 'text', { target: 'collection', storeIn: 'column' }),
  required('name', 'Product Name', 'text', { target: 'itemName', storeIn: 'column' }),
  field('sku', 'SKU / Product Code', 'text', { target: 'productCode', storeIn: 'column', help: 'Leave blank to auto-generate.' }),
  field('hsnCode', 'HSN Code', 'text', { target: 'hsnCode', storeIn: 'column' }),
  required('gstPercent', 'GST %', 'number', { target: 'gst', storeIn: 'column', min: 0, max: 28, default: 18 }),
  required('baseUnit', 'Base Unit', 'select', { target: 'unit', storeIn: 'column', optionsFrom: 'units' }),
  field('purchaseRate', 'Purchase Rate', 'number', { target: 'purchaseRate', storeIn: 'column', min: 0 }),
  // `sellingRate` maps to retailRate, the walk-in price. Other rate lists stay in the price list.
  field('sellingRate', 'Selling Rate', 'number', { target: 'retailRate', storeIn: 'column', min: 0 }),
  field('mrp', 'MRP', 'number', { target: 'mrp', storeIn: 'column', min: 0 }),
  field('image', 'Photo', 'image', { target: 'images', storeIn: 'column', multiple: true }),
  field('isActive', 'Active', 'boolean', {
    target: 'status', storeIn: 'column', default: true, valueMap: { true: 'active', false: 'inactive' },
  }),
];

/** Dispatch header fields shared by every type. Verified against the existing trip model in Step 5. */
const COMMON_DISPATCH_FIELDS = [
  field('vehicleNo', 'Vehicle No', 'text'),
  field('driverName', 'Driver', 'text'),
  field('challanNo', 'Challan No', 'text'),
  field('eWayBillNo', 'E-Way Bill No', 'text'),
];

const LOCATION_COLUMN = column('location', 'Location', { path: ['zone', 'rack', 'bin'], join: ' / ' });
const PHOTO_COLUMN = column('photo', 'Photo', { type: 'image' });
const STATUS_COLUMN = column('status', 'Status', { type: 'status' });

const PIECE_STATUSES = ['AVAILABLE', 'QUOTED', 'RESERVED', 'SOLD', 'CUT', 'DAMAGED'];

// ── the six item types ──────────────────────────────────────────────────────────────────
const TILES = {
  label: 'Tiles',
  icon: 'appstore',
  colour: '#1677ff',
  categoryDefault: { systemKey: 'tiles' },
  trackingMode: 'BATCH_QUANTITY',
  units: { allowed: ['Box', 'Sq.Ft', 'Pcs', 'Sq.M'], default: 'Box', priceUnit: 'Sq.Ft' },
  productFields: [
    required('size', 'Size', 'select', { storeIn: 'itemAttributes', optionsSource: { endpoint: '/products/options', field: 'tileSize' }, allowCustom: true }),
    field('thickness', 'Thickness', 'select', { storeIn: 'itemAttributes', optionsSource: { endpoint: '/products/options', field: 'thickness' }, allowCustom: true }),
    field('finish', 'Finish', 'select', { storeIn: 'itemAttributes', optionsSource: { endpoint: '/products/options', field: 'finish' }, allowCustom: true }),
    required('pcsPerBox', 'Pcs / Box', 'integer', { storeIn: 'itemAttributes', min: 1 }),
    required('sqftPerBox', 'Sq.Ft / Box', 'number', { storeIn: 'itemAttributes', min: 0.0001, unit: 'sq.ft' }),
  ],
  stock: {
    quantityMode: 'QUANTITY',
    identityField: null,
    fields: ['shade', 'batch', 'calibre', 'grade', 'loosePcs', 'zone', 'rack', 'bin'],
    nullFields: ['identityNo', 'serialNo', 'modelNo', 'colour', 'length', 'width', 'height', 'cbm', 'weightTon', 'photo'],
  },
  grn: {
    lineMode: 'AGGREGATE',
    fields: [
      required('shade', 'Shade', 'text'),
      required('batch', 'Batch', 'text'),
      required('calibre', 'Calibre', 'text'),
      required('grade', 'Grade', 'select', { options: ['A', 'B', 'C', 'Premium', 'Standard', 'Commercial'] }),
      required('boxes', 'Boxes', 'integer', { min: 0 }),
      field('loosePcs', 'Loose Pcs', 'integer', { min: 0 }),
      field('totalPcs', 'Total Pcs', 'integer', { computed: true }),
      field('sqft', 'Total Sq.Ft', 'number', { computed: true, unit: 'sq.ft' }),
    ],
  },
  quotation: {
    fields: [
      required('sqft', 'Area (Sq.Ft)', 'number', { min: 0.01, unit: 'sq.ft' }),
      field('wastagePct', 'Wastage %', 'number', { min: 0, max: 50, default: 0 }),
      field('boxes', 'Boxes', 'integer', { computed: true }),
      field('billedSqft', 'Billed Sq.Ft', 'number', { computed: true, unit: 'sq.ft' }),
      required('shade', 'Shade', 'stockPick', { pickBy: 'shade' }),
      required('batch', 'Batch', 'stockPick', { pickBy: 'batch' }),
      required('calibre', 'Calibre', 'stockPick', { pickBy: 'calibre' }),
    ],
    features: { roomEstimation: true, showShadeAvailability: true },
  },
  dispatch: {
    fields: [
      field('location', 'Zone / Rack / Bin', 'text', { readOnly: true }),
      field('shade', 'Shade', 'text', { readOnly: true }),
      field('batch', 'Batch', 'text', { readOnly: true }),
      required('boxes', 'Boxes to pick', 'integer', { min: 1 }),
    ],
    scanOnLoading: true,
  },
  search: {
    placeholder: 'Search name, SKU, shade, batch',
    fields: ['itemName', 'productCode', 'shade', 'batch'],
    filters: [
      field('size', 'Size', 'select', { optionsSource: { endpoint: '/products/options', field: 'tileSize' } }),
      field('finish', 'Finish', 'select', { optionsSource: { endpoint: '/products/options', field: 'finish' } }),
      field('shade', 'Shade', 'text'),
    ],
  },
  listColumns: [
    column('name', 'Product', { path: 'itemName' }),
    column('sku', 'SKU', { path: 'productCode' }),
    column('size', 'Size', { path: 'attributes.size' }),
    column('finish', 'Finish', { path: 'attributes.finish' }),
    column('pcsPerBox', 'Pcs/Box', { path: 'attributes.pcsPerBox', type: 'number' }),
    column('sqftPerBox', 'Sq.Ft/Box', { path: 'attributes.sqftPerBox', type: 'number' }),
    column('sellingRate', 'Rate', { path: 'retailRate', type: 'money' }),
  ],
  stockColumns: [
    column('shade', 'Shade'),
    column('batch', 'Batch'),
    column('calibre', 'Calibre'),
    column('totalQty', 'Box', { type: 'number' }),
    column('totalSqft', 'Sq.Ft', { type: 'number', derived: true }),
    column('availableQty', 'Available', { type: 'number' }),
  ],
  statuses: null,
  validation: [
    rule('NO_MIX_IN_LINE', 'quotation', 'One line cannot mix different shade, batch or calibre. Add a separate line.', { fields: ['shade', 'batch', 'calibre'] }),
    rule('SHOW_SHADE_TOTALS', 'stock-search', 'Stock search shows the total and the quantity in each shade.'),
  ],
  conversions: [
    conversion('tilesGrnSqft', 'grn', 'Sq.Ft from boxes and loose pcs', 'sqft',
      op('add', op('mul', 'boxes', 'sqftPerBox'), op('mul', op('coalesce', 'loosePcs', 0), op('div', 'sqftPerBox', 'pcsPerBox'))), { precision: 2 }),
    conversion('tilesGrnPcs', 'grn', 'Total pieces from boxes and loose pcs', 'totalPcs',
      op('add', op('mul', 'boxes', 'pcsPerBox'), op('coalesce', 'loosePcs', 0))),
    conversion('tilesBoxesFromSqft', 'quotation', 'Boxes from area (with wastage)', 'boxes',
      op('ceil', op('div', op('pctUp', 'sqft', op('coalesce', 'wastagePct', 0)), 'sqftPerBox')), { when: 'sqft' }),
    conversion('tilesBilledSqft', 'quotation', 'Billed area from boxes', 'billedSqft',
      op('mul', 'boxes', 'sqftPerBox'), { precision: 2, when: 'sqft' }),
    conversion('tilesSqftFromBoxes', 'quotation', 'Area from boxes', 'sqft',
      op('mul', 'boxes', 'sqftPerBox'), { precision: 2, when: 'boxes' }),
    conversion('tilesPicksPcs', 'dispatch', 'Pieces from boxes', 'pieces', op('mul', 'boxes', 'pcsPerBox')),
  ],
};

const SLAB = {
  label: 'Slab',
  icon: 'border',
  colour: '#722ed1',
  categoryDefault: { systemKey: 'stone-slabs' },
  trackingMode: 'INDIVIDUAL_PIECE',
  units: { allowed: ['Pcs', 'Sq.Ft'], default: 'Pcs', priceUnit: 'Sq.Ft' },
  dimensionUnits: STONE_DIMENSION_UNITS,
  productFields: [
    required('stoneName', 'Stone Name', 'text', { storeIn: 'itemAttributes' }),
    field('thickness', 'Thickness', 'select', { storeIn: 'itemAttributes', options: ['15mm', '16mm', '18mm', '20mm', '25mm', '30mm'], allowCustom: true }),
    field('finish', 'Finish', 'select', { storeIn: 'itemAttributes', options: ['Polished', 'Honed', 'Flamed', 'Leather', 'Brushed', 'Natural', 'Lappato'], allowCustom: true }),
  ],
  stock: {
    quantityMode: 'ONE',
    identityField: 'identityNo',
    uniqueIdentity: true,
    fields: ['identityNo', 'parentIdentityNo', 'length', 'width', 'thickness', 'grossSqft', 'netSqft', 'grade', 'finish', 'colour', 'photo', 'status', 'zone', 'rack', 'bin'],
    nullFields: ['serialNo', 'modelNo', 'height', 'cbm', 'weightTon', 'calibre', 'bundleNo', 'warrantyExpiryDate'],
  },
  grn: {
    lineMode: 'PER_PIECE',
    fields: [
      required('identityNo', 'Slab No', 'text'),
      required('length', 'Length', 'number', { min: 1, unit: 'mm', dimension: true }),
      required('width', 'Width', 'number', { min: 1, unit: 'mm', dimension: true }),
      required('thickness', 'Thickness', 'number', { min: 1, unit: 'mm', dimension: true }),
      required('photo', 'Slab Photo', 'image'),
      field('netLength', 'Net Length', 'number', { min: 1, unit: 'mm', dimension: true, help: 'After removing damaged edges. Defaults to the gross length.' }),
      field('netWidth', 'Net Width', 'number', { min: 1, unit: 'mm', dimension: true, help: 'Defaults to the gross width.' }),
      field('grade', 'Grade', 'select', { options: ['A', 'B', 'C'] }),
      field('quarry', 'Quarry', 'text'),
      field('grossSqft', 'Gross Sq.Ft', 'number', { computed: true, unit: 'sq.ft' }),
      field('netSqft', 'Net Sq.Ft', 'number', { computed: true, unit: 'sq.ft' }),
    ],
  },
  quotation: {
    fields: [
      required('identityNo', 'Slab No', 'stockPick', { pickBy: 'identityNo', showPhoto: true }),
      field('netSqft', 'Sq.Ft', 'number', { computed: true, unit: 'sq.ft' }),
    ],
  },
  dispatch: {
    fields: [
      required('identityNo', 'Slab No', 'text', { readOnly: true }),
      field('location', 'Location', 'text', { readOnly: true }),
      field('photo', 'Photo', 'image', { readOnly: true, help: 'Match the slab with this photo while loading.' }),
    ],
    scanOnLoading: true,
  },
  search: {
    placeholder: 'Search slab no, stone name, SKU',
    fields: ['identityNo', 'itemName', 'productCode'],
    filters: [field('status', 'Status', 'select', { options: PIECE_STATUSES }), field('grade', 'Grade', 'select', { options: ['A', 'B', 'C'] })],
  },
  listColumns: [
    column('name', 'Product', { path: 'itemName' }),
    column('stoneName', 'Stone', { path: 'attributes.stoneName' }),
    column('thickness', 'Thickness', { path: 'attributes.thickness' }),
    column('finish', 'Finish', { path: 'attributes.finish' }),
    column('sellingRate', 'Rate / Sq.Ft', { path: 'retailRate', type: 'money' }),
  ],
  stockColumns: [
    column('identityNo', 'Slab No'),
    PHOTO_COLUMN,
    column('size', 'Size', { path: ['length', 'width', 'thickness'], join: ' x ' }),
    column('netSqft', 'Sq.Ft', { type: 'number' }),
    STATUS_COLUMN,
    LOCATION_COLUMN,
  ],
  statuses: { all: PIECE_STATUSES, sellable: ['AVAILABLE'], default: 'AVAILABLE' },
  validation: [
    rule('QTY_ALWAYS_ONE', 'stock', 'A slab is one stock row and its quantity is always 1.'),
    rule('IDENTITY_UNIQUE', 'grn', 'This Slab No already exists.'),
    rule('IDENTITY_REQUIRED_ON_SALE', 'quotation', 'Select the exact Slab No. Slabs are not sold by quantity.'),
    rule('SELLABLE_STATUS_ONLY', 'quotation', 'This slab is not available. Sold, held and cut slabs cannot be sold again.'),
    rule('CUT_CREATES_REMNANT', 'cutting', 'A remnant becomes a new slab with its own Slab No.'),
  ],
  conversions: [
    conversion('slabGrossSqft', 'grn', 'Gross Sq.Ft', 'grossSqft', op('div', op('mul', 'length', 'width'), MM2_PER_SQFT), { precision: 2 }),
    conversion('slabNetSqft', 'grn', 'Net Sq.Ft', 'netSqft',
      op('coalesce', op('div', op('mul', 'netLength', 'netWidth'), MM2_PER_SQFT), 'grossSqft'), { precision: 2 }),
    conversion('slabCutSqft', 'cutting', 'Sq.Ft of a cut piece', 'sqft', op('div', op('mul', 'length', 'width'), MM2_PER_SQFT), { precision: 2 }),
  ],
  cutting: {
    remnantIdentityPattern: '{parent}-R{seq:1}',
  },
};

const RAW_BLOCK = {
  label: 'Raw Block',
  icon: 'cluster',
  colour: '#fa8c16',
  categoryDefault: { systemKey: 'stone-slabs' },
  trackingMode: 'INDIVIDUAL_PIECE',
  units: { allowed: ['Pcs', 'CBM', 'Ton'], default: 'Pcs', priceUnit: 'CBM' },
  dimensionUnits: STONE_DIMENSION_UNITS,
  productFields: [
    required('stoneName', 'Stone Name', 'text', { storeIn: 'itemAttributes' }),
  ],
  stock: {
    quantityMode: 'ONE',
    identityField: 'identityNo',
    uniqueIdentity: true,
    fields: ['identityNo', 'parentIdentityNo', 'quarry', 'length', 'width', 'height', 'cbm', 'weightTon', 'grade', 'colour', 'photo', 'status', 'zone', 'rack', 'bin'],
    nullFields: ['serialNo', 'modelNo', 'thickness', 'grossSqft', 'netSqft', 'calibre', 'bundleNo', 'warrantyExpiryDate'],
  },
  grn: {
    lineMode: 'PER_PIECE',
    fields: [
      required('identityNo', 'Block No', 'text'),
      field('quarry', 'Quarry', 'text'),
      required('length', 'Length', 'number', { min: 1, unit: 'mm', dimension: true }),
      required('width', 'Width', 'number', { min: 1, unit: 'mm', dimension: true }),
      required('height', 'Height', 'number', { min: 1, unit: 'mm', dimension: true }),
      required('cbm', 'CBM', 'number', { computed: true, unit: 'cbm' }),
      required('weightTon', 'Weight', 'number', { min: 0.001, unit: 'ton' }),
      field('photo', 'Block Photo', 'image'),
    ],
  },
  quotation: {
    fields: [
      required('identityNo', 'Block No', 'stockPick', { pickBy: 'identityNo', showPhoto: true }),
      field('cbm', 'CBM', 'number', { computed: true, unit: 'cbm' }),
      field('rate', 'Rate', 'number', { min: 0 }),
    ],
  },
  dispatch: {
    fields: [
      required('identityNo', 'Block No', 'text', { readOnly: true }),
      field('location', 'Location', 'text', { readOnly: true }),
      field('photo', 'Photo', 'image', { readOnly: true }),
    ],
    scanOnLoading: true,
  },
  search: {
    placeholder: 'Search block no, stone name, SKU',
    fields: ['identityNo', 'itemName', 'productCode'],
    filters: [field('status', 'Status', 'select', { options: PIECE_STATUSES })],
  },
  listColumns: [
    column('name', 'Product', { path: 'itemName' }),
    column('stoneName', 'Stone', { path: 'attributes.stoneName' }),
    column('sellingRate', 'Rate', { path: 'retailRate', type: 'money' }),
  ],
  stockColumns: [
    column('identityNo', 'Block No'),
    PHOTO_COLUMN,
    column('cbm', 'CBM', { type: 'number' }),
    column('weightTon', 'Weight (Ton)', { type: 'number' }),
    STATUS_COLUMN,
    LOCATION_COLUMN,
  ],
  statuses: { all: PIECE_STATUSES, sellable: ['AVAILABLE'], default: 'AVAILABLE' },
  validation: [
    rule('QTY_ALWAYS_ONE', 'stock', 'A block is one stock row and its quantity is always 1.'),
    rule('IDENTITY_UNIQUE', 'grn', 'This Block No already exists.'),
    rule('IDENTITY_REQUIRED_ON_SALE', 'quotation', 'Select the exact Block No.'),
    rule('SELLABLE_STATUS_ONLY', 'quotation', 'This block is not available. Sold, held and cut blocks cannot be sold again.'),
    rule('CUT_CREATES_SLABS', 'cutting', 'Cutting marks the block CUT and creates one slab stock row per slab.'),
  ],
  conversions: [
    conversion('blockCbm', 'grn', 'CBM from dimensions', 'cbm', op('div', op('mul', 'length', 'width', 'height'), MM3_PER_CBM), { precision: 3 }),
    // Per slab cut out of a block.
    conversion('cutSlabSqft', 'cutting', 'Sq.Ft of a slab', 'slabSqft', op('div', op('mul', 'length', 'width'), MM2_PER_SQFT), { precision: 2 }),
    conversion('cutSlabCbm', 'cutting', 'CBM of a slab', 'slabCbm', op('div', op('mul', 'length', 'width', 'thickness'), MM3_PER_CBM), { precision: 4 }),
    // Totals (summed by the caller across all slabs of one cutting).
    conversion('cutRecoveryPct', 'cutting', 'Recovery %', 'recoveryPct', op('mul', op('div', 'totalSlabCbm', 'blockCbm'), 100), { precision: 2 }),
    conversion('cutWastagePct', 'cutting', 'Wastage %', 'wastagePct', op('sub', 100, 'recoveryPct'), { precision: 2 }),
    conversion('cutCostPerSqft', 'cutting', 'Cost per Sq.Ft', 'costPerSqft', op('div', 'blockCost', 'totalSlabSqft'), { precision: 2 }),
  ],
  cutting: {
    // BL-014 -> BL-014/01, BL-014/02 ...
    slabIdentityPattern: '{parent}/{seq:2}',
    slabProductItemType: 'SLAB',
    resultingBlockStatus: 'CUT',
  },
};

const AAC_BLOCK = {
  label: 'AAC Block',
  icon: 'build',
  colour: '#8c8c8c',
  categoryDefault: { systemKey: 'building-materials', categoryName: 'Blocks & Bricks' },
  trackingMode: 'SIZE_QUANTITY',
  units: { allowed: ['Pcs', 'Pallet', 'CBM'], default: 'Pcs', priceUnit: 'CBM' },
  dimensionUnit: 'mm',
  productFields: [
    required('blockSize', 'Block Size (L x W x H mm)', 'text', { storeIn: 'itemAttributes', placeholder: '600x200x100' }),
    required('grade', 'Grade', 'select', { storeIn: 'itemAttributes', options: ['AAC 3.5', 'AAC 4', 'AAC 4.5', 'AAC 5'], allowCustom: true }),
    field('density', 'Density', 'number', { storeIn: 'itemAttributes', unit: 'kg/m3', min: 0 }),
    field('pcsPerPallet', 'Pcs / Pallet', 'integer', { storeIn: 'itemAttributes', min: 1 }),
    field('cbmPerPiece', 'CBM / Piece', 'number', { storeIn: 'itemAttributes', computed: true, unit: 'cbm' }),
  ],
  stock: {
    quantityMode: 'QUANTITY',
    identityField: null,
    fields: ['grade', 'length', 'width', 'height', 'cbm', 'zone', 'rack', 'bin'],
    nullFields: ['identityNo', 'serialNo', 'modelNo', 'colour', 'calibre', 'photo', 'grossSqft', 'netSqft', 'weightTon'],
  },
  grn: {
    lineMode: 'AGGREGATE',
    fields: [
      required('blockSize', 'Size', 'text', { prefillFrom: 'attributes.blockSize' }),
      required('grade', 'Grade', 'text', { prefillFrom: 'attributes.grade' }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
      field('cbm', 'CBM', 'number', { computed: true, unit: 'cbm' }),
      field('pallets', 'Full Pallets', 'integer', { computed: true }),
      field('loosePieces', 'Loose Pieces', 'integer', { computed: true }),
    ],
  },
  quotation: {
    fields: [
      required('cbm', 'CBM', 'number', { min: 0.0001, unit: 'cbm' }),
      field('pieces', 'Pieces', 'integer', { computed: true }),
    ],
  },
  dispatch: {
    fields: [
      field('blockSize', 'Size', 'text', { readOnly: true }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
      field('pallets', 'Full Pallets', 'integer', { computed: true }),
    ],
    scanOnLoading: false,
  },
  search: {
    placeholder: 'Search size, grade, SKU',
    fields: ['itemName', 'productCode', 'blockSize'],
    filters: [field('grade', 'Grade', 'text')],
  },
  listColumns: [
    column('name', 'Product', { path: 'itemName' }),
    column('blockSize', 'Size', { path: 'attributes.blockSize' }),
    column('grade', 'Grade', { path: 'attributes.grade' }),
    column('pcsPerPallet', 'Pcs/Pallet', { path: 'attributes.pcsPerPallet', type: 'number' }),
    column('sellingRate', 'Rate', { path: 'retailRate', type: 'money' }),
  ],
  stockColumns: [
    column('size', 'Size', { path: ['length', 'width', 'height'], join: ' x ' }),
    column('totalQty', 'Piece', { type: 'number' }),
    column('pallets', 'Pallet', { type: 'number', derived: true }),
    column('cbm', 'CBM', { type: 'number', derived: true }),
    column('availableQty', 'Available', { type: 'number' }),
  ],
  statuses: null,
  validation: [
    rule('BREAKAGE_ENTRY', 'stock', 'Record breakage as its own entry so it shows in the damaged quantity.'),
  ],
  conversions: [
    conversion('aacCbmPerPiece', 'product', 'CBM per piece from block size', 'cbmPerPiece',
      op('div', op('dimsVolume', 'blockSize'), MM3_PER_CBM), { precision: 6 }),
    conversion('aacCbmFromPieces', 'grn', 'CBM from pieces', 'cbm', op('mul', 'pieces', 'cbmPerPiece'), { precision: 4 }),
    conversion('aacPalletsFromPieces', 'grn', 'Full pallets from pieces', 'pallets', op('floor', op('div', 'pieces', 'pcsPerPallet'))),
    conversion('aacLoosePieces', 'grn', 'Loose pieces left after full pallets', 'loosePieces',
      op('sub', 'pieces', op('mul', op('floor', op('div', 'pieces', 'pcsPerPallet')), 'pcsPerPallet'))),
    conversion('aacPiecesFromCbm', 'quotation', 'Pieces from CBM', 'pieces', op('ceil', op('div', 'cbm', 'cbmPerPiece')), { when: 'cbm' }),
    conversion('aacCbmFromPiecesQ', 'quotation', 'CBM from pieces', 'cbm', op('mul', 'pieces', 'cbmPerPiece'), { precision: 4, when: 'pieces' }),
    conversion('aacPiecesFromPallets', 'dispatch', 'Pieces from pallets', 'pieces', op('mul', 'pallets', 'pcsPerPallet'), { when: 'pallets' }),
    conversion('aacPalletsFromPiecesD', 'dispatch', 'Full pallets from pieces', 'pallets',
      op('floor', op('div', 'pieces', 'pcsPerPallet')), { when: 'pieces' }),
  ],
};

const SANITARY = {
  label: 'Sanitary',
  icon: 'experiment',
  colour: '#13c2c2',
  categoryDefault: { systemKey: 'sanitaryware' },
  trackingMode: 'PIECE_QUANTITY',
  units: { allowed: ['Pcs', 'Set'], default: 'Pcs', priceUnit: 'Pcs' },
  productFields: [
    required('modelNo', 'Model No', 'text', { storeIn: 'itemAttributes' }),
    required('colour', 'Colour', 'text', { storeIn: 'itemAttributes' }),
    field('grade', 'Grade', 'select', { storeIn: 'itemAttributes', options: ['A', 'B', 'C'], allowCustom: true }),
    field('isSetItem', 'Set Item', 'boolean', { storeIn: 'itemAttributes', default: false }),
    field('setItems', 'Set Parts', 'list', { storeIn: 'itemAttributes', visibleWhen: { field: 'isSetItem', equals: true }, itemRef: 'Product', help: 'Products that make up this set.' }),
  ],
  stock: {
    quantityMode: 'QUANTITY',
    identityField: null,
    // Shade / batch are not used for sanitary ware.
    fields: ['modelNo', 'colour', 'grade', 'zone', 'rack', 'bin'],
    nullFields: ['shade', 'batch', 'identityNo', 'serialNo', 'calibre', 'length', 'width', 'height', 'cbm', 'weightTon', 'photo'],
  },
  grn: {
    lineMode: 'AGGREGATE',
    fields: [
      required('modelNo', 'Model No', 'text', { prefillFrom: 'attributes.modelNo' }),
      required('colour', 'Colour', 'text', { prefillFrom: 'attributes.colour' }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
      field('grade', 'Grade', 'text', { prefillFrom: 'attributes.grade' }),
    ],
  },
  quotation: {
    fields: [
      required('modelNo', 'Model No', 'stockPick', { pickBy: 'modelNo' }),
      required('colour', 'Colour', 'stockPick', { pickBy: 'colour' }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
      field('wholeSet', 'Full set', 'boolean', { visibleWhen: { field: 'isSetItem', equals: true }, default: true }),
    ],
  },
  dispatch: {
    fields: [
      field('modelNo', 'Model No', 'text', { readOnly: true }),
      field('colour', 'Colour', 'text', { readOnly: true }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
    ],
    scanOnLoading: true,
  },
  search: {
    placeholder: 'Search model no, colour, SKU',
    fields: ['itemName', 'productCode', 'modelNo', 'colour'],
    filters: [field('colour', 'Colour', 'text')],
  },
  listColumns: [
    column('name', 'Product', { path: 'itemName' }),
    column('modelNo', 'Model', { path: 'attributes.modelNo' }),
    column('colour', 'Colour', { path: 'attributes.colour' }),
    column('isSetItem', 'Set', { path: 'attributes.isSetItem', type: 'boolean' }),
    column('sellingRate', 'Rate', { path: 'retailRate', type: 'money' }),
  ],
  stockColumns: [
    column('modelNo', 'Model'),
    column('colour', 'Colour'),
    column('totalQty', 'Piece', { type: 'number' }),
    column('availableQty', 'Available', { type: 'number' }),
    column('sampleQty', 'Display', { type: 'number' }),
  ],
  statuses: null,
  validation: [
    rule('COLOUR_MUST_MATCH', 'quotation', 'The colour sold must match the colour in stock.'),
    rule('SET_ALL_PARTS_AVAILABLE', 'quotation', 'Every part of the set must be available before the set can be sold.'),
    rule('DISPLAY_TO_SAMPLE_BUCKET', 'stock', 'Display pieces are counted as sample stock, not available stock.'),
    rule('SERVICE_ENTRY', 'service', 'Record a defect, replacement or company claim as its own entry.', { kinds: ['DEFECT', 'REPLACEMENT', 'COMPANY_CLAIM'] }),
  ],
  conversions: [],
};

const FITTINGS = {
  label: 'Fittings',
  icon: 'tool',
  colour: '#eb2f96',
  categoryDefault: { systemKey: 'bath-fittings' },
  trackingMode: 'PIECE_QUANTITY',
  // Serial numbers are tracked per piece only when the product sets serialRequired.
  serial: { field: 'serialNo', whenAttribute: 'serialRequired', equals: true },
  units: { allowed: ['Pcs', 'Set'], default: 'Pcs', priceUnit: 'Pcs' },
  productFields: [
    required('modelNo', 'Model No', 'text', { storeIn: 'itemAttributes' }),
    required('finish', 'Finish', 'text', { storeIn: 'itemAttributes' }),
    field('warrantyMonths', 'Warranty (months)', 'integer', { storeIn: 'itemAttributes', min: 0, max: 240 }),
    field('serialRequired', 'Serial No Required', 'boolean', { storeIn: 'itemAttributes', default: false }),
  ],
  stock: {
    quantityMode: 'QUANTITY',
    identityField: null,
    fields: ['modelNo', 'finish', 'serialNo', 'warrantyExpiryDate', 'zone', 'rack', 'bin'],
    nullFields: ['shade', 'batch', 'identityNo', 'calibre', 'length', 'width', 'height', 'cbm', 'weightTon', 'photo'],
    // With serialRequired every serial is its own stock row of quantity 1 (serial copied into batch).
    serialRowsWhenRequired: true,
  },
  grn: {
    lineMode: 'AGGREGATE',
    fields: [
      required('modelNo', 'Model No', 'text', { prefillFrom: 'attributes.modelNo' }),
      required('finish', 'Finish', 'text', { prefillFrom: 'attributes.finish' }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
      field('serialNos', 'Serial Numbers', 'serialList', { requiredWhen: { attribute: 'serialRequired', equals: true }, countMustEqual: 'pieces' }),
    ],
  },
  quotation: {
    fields: [
      required('modelNo', 'Model No', 'stockPick', { pickBy: 'modelNo' }),
      required('finish', 'Finish', 'stockPick', { pickBy: 'finish' }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
    ],
  },
  dispatch: {
    fields: [
      field('modelNo', 'Model No', 'text', { readOnly: true }),
      field('finish', 'Finish', 'text', { readOnly: true }),
      required('pieces', 'Pieces', 'integer', { min: 1 }),
      field('serialNos', 'Serial Numbers (scan)', 'serialList', { requiredWhen: { attribute: 'serialRequired', equals: true }, countMustEqual: 'pieces' }),
    ],
    scanOnLoading: true,
  },
  search: {
    placeholder: 'Search model no, finish, serial no, SKU',
    fields: ['itemName', 'productCode', 'modelNo', 'serialNo'],
    filters: [field('finish', 'Finish', 'text')],
  },
  listColumns: [
    column('name', 'Product', { path: 'itemName' }),
    column('modelNo', 'Model', { path: 'attributes.modelNo' }),
    column('finish', 'Finish', { path: 'attributes.finish' }),
    column('warrantyMonths', 'Warranty (m)', { path: 'attributes.warrantyMonths', type: 'number' }),
    column('serialRequired', 'Serial', { path: 'attributes.serialRequired', type: 'boolean' }),
    column('sellingRate', 'Rate', { path: 'retailRate', type: 'money' }),
  ],
  stockColumns: [
    column('modelNo', 'Model'),
    column('finish', 'Finish'),
    column('totalQty', 'Piece', { type: 'number' }),
    column('serialNo', 'Serial No'),
    column('warrantyExpiryDate', 'Warranty Until', { type: 'date' }),
  ],
  statuses: null,
  validation: [
    rule('SERIAL_REQUIRED', 'grn', 'Serial numbers are required for this product.', { whenAttribute: 'serialRequired', stages: ['grn', 'quotation', 'dispatch'] }),
    rule('SERIAL_UNIQUE', 'grn', 'This serial number already exists.'),
    rule('WARRANTY_FROM_INVOICE', 'invoice', 'Warranty is counted from the invoice date.'),
    rule('WARRANTY_CLAIM_ENTRY', 'service', 'Record a warranty claim as its own entry.'),
  ],
  conversions: [
    conversion('fittingsWarrantyExpiry', 'invoice', 'Warranty expiry date', 'warrantyExpiryDate', op('addMonths', 'invoiceDate', 'warrantyMonths')),
  ],
};

// Freeze everything so no request handler can change the shared config by accident.
const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
};

deepFreeze(DIMENSION_UNITS);

export const ITEM_TYPE_CONFIG = deepFreeze({ TILES, SLAB, RAW_BLOCK, AAC_BLOCK, SANITARY, FITTINGS });

export const COMMON_CONFIG = deepFreeze({
  productFields: COMMON_PRODUCT_FIELDS,
  dispatchFields: COMMON_DISPATCH_FIELDS,
  // Partial dispatch is allowed. The remaining quantity stays on the order.
  partialDispatch: true,
});

// ── helpers ─────────────────────────────────────────────────────────────────────────────
export const isValidItemType = (value) => ITEM_TYPES.includes(value);

/** Default for products and stock saved before item types existed. */
export const DEFAULT_ITEM_TYPE = 'TILES';

export const getTypeConfig = (itemType) => (isValidItemType(itemType) ? ITEM_TYPE_CONFIG[itemType] : null);

export const isIndividualPiece = (itemType) =>
  TRACKING_MODES[getTypeConfig(itemType)?.trackingMode]?.quantityMode === 'ONE';

/** Every field a payload may carry for one type and one stage ('product' includes the common fields). */
export const fieldsFor = (itemType, stage) => {
  const config = getTypeConfig(itemType);
  if (!config) return [];
  if (stage === 'product') return [...COMMON_CONFIG.productFields, ...config.productFields];
  return config[stage]?.fields || [];
};

export const conversionsFor = (itemType, scope) =>
  (getTypeConfig(itemType)?.conversions || []).filter((entry) => entry.scope === scope);

/** What GET /api/v1/item-type-config returns. */
export const getPublicItemTypeConfig = () => ({
  version: CONFIG_VERSION,
  itemTypes: ITEM_TYPES,
  defaultItemType: DEFAULT_ITEM_TYPE,
  trackingModes: TRACKING_MODES,
  productAttributesField: PRODUCT_ATTRIBUTES_FIELD,
  dimensionUnits: DIMENSION_UNITS,
  common: COMMON_CONFIG,
  types: ITEM_TYPE_CONFIG,
});

/**
 * Self-check. Returns a list of problems (empty = valid). Run by the test script and safe to
 * call at start-up. Catches the mistakes that would otherwise only appear as a broken form.
 */
export function validateItemTypeConfig() {
  const problems = [];
  const FIELD_TYPES = new Set(['text', 'textarea', 'number', 'integer', 'select', 'boolean', 'date', 'image', 'serialList', 'stockPick', 'ref', 'list']);
  const checkFields = (where, fields) => {
    const seen = new Set();
    for (const entry of fields) {
      if (!entry.name || !entry.label) problems.push(`${where}: field missing name or label`);
      if (!FIELD_TYPES.has(entry.type)) problems.push(`${where}.${entry.name}: unknown type "${entry.type}"`);
      if (seen.has(entry.name)) problems.push(`${where}: duplicate field "${entry.name}"`);
      seen.add(entry.name);
    }
  };
  checkFields('common.productFields', COMMON_PRODUCT_FIELDS);

  for (const itemType of ITEM_TYPES) {
    const config = ITEM_TYPE_CONFIG[itemType];
    if (!config) { problems.push(`${itemType}: missing config`); continue; }
    if (!TRACKING_MODES[config.trackingMode]) problems.push(`${itemType}: unknown trackingMode "${config.trackingMode}"`);
    if (!config.units.allowed.includes(config.units.default)) problems.push(`${itemType}: default unit is not in allowed units`);
    checkFields(`${itemType}.productFields`, config.productFields);
    for (const stage of ['grn', 'quotation', 'dispatch']) checkFields(`${itemType}.${stage}`, config[stage].fields);
    for (const entry of config.validation) {
      if (!RULE_CODES.includes(entry.code)) problems.push(`${itemType}: unknown rule code "${entry.code}"`);
    }
    const outputs = new Set();
    for (const entry of config.conversions) {
      const key = `${entry.scope}:${entry.output}:${entry.when || ''}`;
      if (outputs.has(key)) problems.push(`${itemType}: duplicate conversion ${key}`);
      outputs.add(key);
      if (!entry.expr) problems.push(`${itemType}.${entry.id}: missing expression`);
    }
    const mode = TRACKING_MODES[config.trackingMode];
    if (!config.categoryDefault?.systemKey) problems.push(`${itemType}: missing categoryDefault.systemKey`);
    // A field flagged `dimension` is typed in a user-chosen unit, so the type must say which.
    const dimensionFields = ['grn', 'quotation', 'dispatch'].flatMap((stage) => config[stage].fields).filter((entry) => entry.dimension);
    if (dimensionFields.length) {
      const units = config.dimensionUnits;
      if (!units) problems.push(`${itemType}: has dimension fields but no dimensionUnits`);
      else {
        if (units.storageUnit !== 'mm') problems.push(`${itemType}: storage unit must be mm`);
        if (!units.allowed.includes(units.default)) problems.push(`${itemType}: default dimension unit is not allowed`);
        for (const unit of units.allowed) if (!DIMENSION_UNITS[unit]) problems.push(`${itemType}: unknown dimension unit "${unit}"`);
      }
    }
    if (mode?.quantityMode === 'ONE' && !config.stock.uniqueIdentity) problems.push(`${itemType}: individual piece type must set stock.uniqueIdentity`);
    if (mode?.quantityMode === 'ONE' && !config.statuses?.sellable?.length) problems.push(`${itemType}: individual piece type needs sellable statuses`);
  }
  return problems;
}
