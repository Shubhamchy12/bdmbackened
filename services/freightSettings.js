import AppSetting from '../models/AppSetting.js';
import { FREIGHT_SETTING_KEY, freightConfig, validateFreightConfig } from '../utils/freightLocation.js';

/** Saved slabs and road factor; the defaults when nothing valid is saved. */
export const getFreightSettings = async () => {
  const doc = await AppSetting.findOne({ key: FREIGHT_SETTING_KEY }).lean();
  if (doc?.value) {
    const checked = validateFreightConfig(doc.value);
    if (checked.ok) return checked.value;
  }
  return freightConfig();
};

export const saveFreightSettings = async (input, userId) => {
  const checked = validateFreightConfig(input);
  if (!checked.ok) return checked;
  await AppSetting.findOneAndUpdate(
    { key: FREIGHT_SETTING_KEY },
    { $set: { value: checked.value, updatedBy: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return checked;
};

/** Weight of one box in kg from a product document (camel, snake or nested spellings). Null when unknown. */
export const boxWeightKg = (product) => {
  const sources = [product, product?.attributes, product?.packing, product?.pack];
  for (const source of sources) {
    if (!source) continue;
    for (const field of ['weightPerBox', 'weight_per_box', 'boxWeight', 'box_weight']) {
      const n = Number(source[field]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
};

/** Total load weight for [{ productId, quantity }] (boxes), loading weights from the database. */
export const loadWeightForItems = async (Product, items) => {
  const wanted = new Map();
  for (const item of Array.isArray(items) ? items.slice(0, 500) : []) {
    const id = String(item?.productId ?? item?.product ?? '');
    const qty = Number(item?.quantity);
    if (!/^[a-f\d]{24}$/i.test(id) || !Number.isFinite(qty) || qty <= 0) continue;
    wanted.set(id, (wanted.get(id) || 0) + qty);
  }
  if (!wanted.size) return { weightKg: 0, missingWeightProducts: [] };
  const products = await Product.find({ _id: { $in: [...wanted.keys()] } })
    .select('itemName productCode weightPerBox attributes').lean();
  let weightKg = 0;
  const missingWeightProducts = [];
  for (const product of products) {
    const perBox = boxWeightKg(product);
    if (perBox == null) missingWeightProducts.push({ id: String(product._id), name: product.itemName || product.productCode || '' });
    else weightKg += perBox * wanted.get(String(product._id));
  }
  return { weightKg, missingWeightProducts };
};
