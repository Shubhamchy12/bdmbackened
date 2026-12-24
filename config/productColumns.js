// Product Master table columns and the Product document fields each one shows.
//
// This is the single server-side allow-list for the "Sales Executive Columns" setting.
// Keys and labels mirror ALL_COLUMNS in the frontend ProductManagement.jsx.
//
// locked   - always visible to sales executives and cannot be switched off.
// fields   - Product document keys removed from the response when the column is not allowed.
// always   - true when the fields are also removed on every product request from a sales
//            executive (see services/productColumnSettings.js). Only set for fields no
//            quotation, sales order or price list screen reads from the product response.
export const PRODUCT_COLUMNS = [
  { key: 'image', label: 'Image', fields: ['images', 'images360', 'videos', 'cataloguePdf'] },
  { key: 'code', label: 'Product Code', locked: true, fields: [] },
  { key: 'name', label: 'Product Name', locked: true, fields: [] },
  { key: 'owner', label: 'Owner', always: true, fields: ['sharedWithAll', 'allowedCompanyCodes', 'companyColumns'] },
  { key: 'ownerCode', label: 'Owner Code', always: true, fields: ['sharedWithAll', 'allowedCompanyCodes', 'companyColumns'] },
  { key: 'ownerType', label: 'Owner Type', always: true, fields: ['sharedWithAll', 'allowedCompanyCodes', 'companyColumns'] },
  { key: 'addedBy', label: 'Added By (User)', always: true, fields: ['createdBy'] },
  { key: 'brand', label: 'Brand', fields: ['brand'] },
  { key: 'category', label: 'Category', fields: ['category', 'categoryType'] },
  { key: 'subcategory', label: 'Uses', fields: ['subcategory'] },
  { key: 'collection', label: 'Collection', fields: ['collection'] },
  { key: 'size', label: 'Size', fields: ['tileSize'] },
  { key: 'finish', label: 'Finish', fields: ['finish'] },
  { key: 'surface', label: 'Surface', fields: ['surface'] },
  { key: 'thickness', label: 'Thickness', fields: ['thickness'] },
  { key: 'tileType', label: 'Type', fields: ['tileType'] },
  { key: 'grade', label: 'Grade', fields: ['grade'] },
  { key: 'packing', label: 'Packing', fields: ['piecesPerBox', 'sqftPerBox', 'weightPerBox'] },
  { key: 'unit', label: 'Unit', fields: [] },
  { key: 'gst', label: 'GST %', fields: ['gst'] },
  { key: 'hsn', label: 'HSN Code', fields: ['hsnCode'] },
  { key: 'mrp', label: 'MRP', fields: ['mrp', 'discountPercent', 'savingPerUnit'] },
  { key: 'purchase', label: 'Purchase Price', always: true, fields: ['purchaseRate', 'landingCost', 'maxPurchaseRate'], masterOnlyFields: ['basicPrice', 'excessPrice', 'minimumSellingRate'] },
  { key: 'retail', label: 'Retail Rate', fields: [], masterOnlyFields: ['retailRate', 'dealerRate'] },
  { key: 'wholesale', label: 'Wholesale Rate', fields: [], masterOnlyFields: ['wholesaleRate', 'distributorRate', 'projectRate', 'builderRate'] },
  { key: 'status', label: 'Status', fields: ['status'] },
];

export const PRODUCT_COLUMN_KEYS = PRODUCT_COLUMNS.map((c) => c.key);
export const LOCKED_PRODUCT_COLUMN_KEYS = PRODUCT_COLUMNS.filter((c) => c.locked).map((c) => c.key);
export const PRODUCT_COLUMN_SETTING_KEY = 'product.salesExecutiveColumns';

// Roles that may change the setting.
export const PRODUCT_COLUMN_ADMIN_ROLES = ['owner', 'super_admin', 'admin'];
// Role the setting applies to.
export const PRODUCT_COLUMN_RESTRICTED_ROLE = 'sales_executive';
