import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import { resolveAllDefaultCategories } from '../services/itemTypeCategoryService.js';
import {
  getPublicItemTypeConfig,
  getTypeConfig,
  isValidItemType,
  ITEM_TYPES,
} from '../config/itemTypeConfig.js';

/**
 * GET /api/v1/item-type-config            the whole config
 * GET /api/v1/item-type-config?itemType=SLAB   the config of one type
 *
 * Read-only and the same for every branch, so it needs a signed-in user (`protect`, which also
 * resolves the branch context like every other route) but no extra permission: every screen
 * that renders a product, stock or document form depends on it.
 */
const router = Router();
router.use(protect);

router.get('/', (req, res) => {
  const requested = String(req.query.itemType || '').trim().toUpperCase();

  if (requested) {
    if (!isValidItemType(requested)) {
      return res.status(422).json({
        success: false,
        message: `Unknown item type "${requested}". Valid types: ${ITEM_TYPES.join(', ')}.`,
      });
    }
    const full = getPublicItemTypeConfig();
    return res.json({
      success: true,
      data: { ...full, itemTypes: [requested], types: { [requested]: getTypeConfig(requested) } },
    });
  }

  // Config only changes on deploy, so a short browser cache is safe and saves a call per page.
  res.set('Cache-Control', 'private, max-age=300');
  return res.json({ success: true, data: getPublicItemTypeConfig() });
});

/**
 * GET /api/v1/item-type-config/default-categories
 * Which existing category each item type files its products under. Read-only. A type with no
 * matching category is listed in `missing`; nothing is created.
 */
router.get('/default-categories', async (req, res) => {
  try {
    const { byType, missing } = await resolveAllDefaultCategories();
    return res.json({ success: true, data: { categories: byType, missing } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
});

export default router;
