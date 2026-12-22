import Category from '../models/Category.js';
import { ITEM_TYPES, getTypeConfig } from '../config/itemTypeConfig.js';

/**
 * Finds the existing category an item type's products are filed under, so the product form can
 * fill `Product.category` itself and the user never picks the same thing twice.
 *
 * Read-only on purpose. If the category is not in the database the result says so and the
 * caller must stop and report it. This never creates a category: a silent create would put
 * products under a node nobody reviewed.
 *
 * The match rule lives in the item type config (`categoryDefault`):
 *   { systemKey }                  the department with that permanent machine name
 *   { systemKey, categoryName }    the category with that name inside that department
 */

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const describe = (node) => ({
  _id: node._id,
  name: node.name,
  level: node.level || 2,
  systemKey: node.systemKey || null,
});

export async function resolveDefaultCategory(itemType) {
  const rule = getTypeConfig(itemType)?.categoryDefault;
  if (!rule?.systemKey) {
    return { itemType, status: 'no-rule', rule: null, category: null, reason: 'The item type config has no categoryDefault.' };
  }

  const department = await Category.findOne({ systemKey: rule.systemKey, status: 'active' })
    .select('name level systemKey')
    .lean();
  if (!department) {
    return {
      itemType, status: 'missing', rule, category: null,
      reason: `No active department with systemKey "${rule.systemKey}". Seed or create it, then retry.`,
    };
  }
  if (!rule.categoryName) {
    return { itemType, status: 'found', rule, category: describe(department), reason: null };
  }

  const category = await Category.findOne({
    parent: department._id,
    name: new RegExp(`^${escapeRegExp(rule.categoryName)}$`, 'i'),
    status: 'active',
  }).select('name level systemKey').lean();
  if (!category) {
    return {
      itemType, status: 'missing', rule, category: null,
      reason: `Department "${department.name}" exists but has no active category "${rule.categoryName}".`,
    };
  }
  return { itemType, status: 'found', rule, category: describe(category), reason: null };
}

/** Resolves every item type. `missing` lists the types that could not be matched. */
export async function resolveAllDefaultCategories() {
  const results = await Promise.all(ITEM_TYPES.map((itemType) => resolveDefaultCategory(itemType)));
  return {
    byType: Object.fromEntries(results.map((entry) => [entry.itemType, entry])),
    missing: results.filter((entry) => entry.status !== 'found').map((entry) => entry.itemType),
  };
}
