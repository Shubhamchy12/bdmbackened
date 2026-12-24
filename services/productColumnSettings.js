import AppSetting from '../models/AppSetting.js';
import {
  PRODUCT_COLUMNS,
  PRODUCT_COLUMN_KEYS,
  LOCKED_PRODUCT_COLUMN_KEYS,
  PRODUCT_COLUMN_SETTING_KEY,
  PRODUCT_COLUMN_RESTRICTED_ROLE,
} from '../config/productColumns.js';

/** Drops unknown keys, adds the locked ones, keeps the allow-list order. */
export const normalizeProductColumns = (columns) => {
  const wanted = new Set([...(Array.isArray(columns) ? columns : []), ...LOCKED_PRODUCT_COLUMN_KEYS]);
  return PRODUCT_COLUMN_KEYS.filter((key) => wanted.has(key));
};

/** Columns sales executives may see. Never configured = every column. */
export const getSalesExecutiveColumns = async () => {
  const doc = await AppSetting.findOne({ key: PRODUCT_COLUMN_SETTING_KEY }).lean();
  if (!doc || !Array.isArray(doc.value?.columns)) return [...PRODUCT_COLUMN_KEYS];
  return normalizeProductColumns(doc.value.columns);
};

export const saveSalesExecutiveColumns = async (columns, userId) => {
  const clean = normalizeProductColumns(columns);
  await AppSetting.findOneAndUpdate(
    { key: PRODUCT_COLUMN_SETTING_KEY },
    { $set: { value: { columns: clean }, updatedBy: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return clean;
};

export const isRestrictedProductRole = (user) => user?.role === PRODUCT_COLUMN_RESTRICTED_ROLE;

/**
 * Product fields to remove for a given allowed-column list.
 * `masterContext` true also removes the fields flagged masterOnlyFields, which quotation and
 * price screens read from the same endpoint (rates, minimum selling rate). Without it only
 * columns flagged `always` are enforced.
 */
export const hiddenProductFields = (allowedColumns, { masterContext = false } = {}) => {
  const allowed = new Set(allowedColumns);
  const keep = new Set();
  const hide = new Set();
  for (const column of PRODUCT_COLUMNS) {
    const isAllowed = allowed.has(column.key) || column.locked;
    const fields = [...(column.fields || []), ...(masterContext ? column.masterOnlyFields || [] : [])];
    if (isAllowed) fields.forEach((f) => keep.add(f));
    else if (masterContext || column.always) fields.forEach((f) => hide.add(f));
  }
  return [...hide].filter((f) => !keep.has(f));
};

/**
 * Express helper: returns the fields to strip for this request, or [] when the user is not a
 * sales executive. `masterContext` is true when the Product Master page sent
 * ?context=product-master.
 */
export const productFieldsToStrip = async (req) => {
  if (!isRestrictedProductRole(req.user)) return [];
  const allowed = await getSalesExecutiveColumns();
  const masterContext = String(req.query?.context || '') === 'product-master';
  return hiddenProductFields(allowed, { masterContext });
};

export const stripProductFields = (product, fields) => {
  if (!fields.length || !product) return product;
  const copy = { ...product };
  for (const field of fields) delete copy[field];
  return copy;
};
