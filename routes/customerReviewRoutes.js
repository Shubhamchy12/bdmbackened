import { Router } from 'express';
import mongoose from 'mongoose';
import CustomerReview from '../models/CustomerReview.js';
import { protect, requirePermission, requireAnyPermission } from '../middleware/auth.js';
import { uploadCustomerReviewPhoto, removeReviewPhotoFile } from '../middleware/upload.js';
import { parseMobile } from '../utils/dealerLookup.js';
import {
  MAX_REVIEW_TEXT_LENGTH,
  MIN_REVIEW_TEXT_LENGTH,
  REVIEW_SLABS,
  REVIEW_SLAB_KEYS,
  TZ_MS,
  computeReviewEarning,
  currentMonthKey,
  maskMobile,
  monthRange,
  summariseBySlab,
} from '../config/reviewEarnings.js';

/**
 * Customer Review Earnings.
 *
 * A sales executive records a customer's review. The earning is computed here, on the
 * server, from rating / photo / text and stored with the slab. The salesExecutive is
 * always req.user; nothing about identity is read from the request body.
 *
 * Duplicate rules
 *  - With a mobile: one review per normalised mobile across ALL sales executives
 *    (unique partial index, so concurrent requests cannot both succeed).
 *  - Without a mobile: the same SE cannot save the same normalised name (lower-case,
 *    collapsed spaces) with no mobile again within DUPLICATE_NAME_WINDOW_DAYS days.
 *    This check is a query, not an index, so two truly simultaneous requests could both pass.
 */
const router = Router();
router.use(protect);

const DUPLICATE_NAME_WINDOW_DAYS = 30;
const DUPLICATE_MESSAGE = 'This customer has already given a review';

const normaliseName = (value) => String(value || '').trim().replace(/\s+/g, ' ');
const nameKey = (value) => normaliseName(value).toLowerCase();
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const fail = (res, status, message) => res.status(status).json({ success: false, message });

const googleReviewUrl = () => {
  const raw = String(process.env.GOOGLE_REVIEW_URL || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
  } catch {
    return '';
  }
};

// Business-local day (YYYY-MM-DD) bounds, `to` exclusive.
const dayStart = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return null;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isNaN(ms) ? null : new Date(ms - TZ_MS);
};

const branchOf = (req) => {
  const candidates = [(!req.allBranches ? req.branchScope : null), req.user.defaultBranch?._id || req.user.defaultBranch];
  const found = candidates.find((value) => value && mongoose.isValidObjectId(String(value)));
  return found ? String(found) : undefined;
};

const shape = (doc, { withSE = false } = {}) => ({
  _id: doc._id,
  createdAt: doc.createdAt,
  customerName: doc.customerName,
  customerMobileMasked: maskMobile(doc.customerMobile),
  rating: doc.rating,
  reviewText: doc.reviewText || '',
  photo: doc.photo || '',
  hasPhoto: Boolean(doc.hasPhoto),
  hasText: Boolean(doc.hasText),
  slab: doc.slab,
  slabLabel: doc.slabLabel || REVIEW_SLABS[doc.slab]?.label || '',
  earningAmount: doc.earningAmount || 0,
  googleShared: Boolean(doc.googleShared),
  googleSharedAt: doc.googleSharedAt || null,
  ...(withSE ? { salesExecutive: doc.salesExecutive ? { _id: doc.salesExecutive._id, name: doc.salesExecutive.name || '' } : null } : {}),
});

// ── Settings ─────────────────────────────────────────────────────────────────
router.get('/settings', requireAnyPermission('review.entry', 'review.view.all'), (_req, res) => {
  res.json({
    success: true,
    data: {
      googleReviewUrl: googleReviewUrl(),
      minTextLength: MIN_REVIEW_TEXT_LENGTH,
      maxTextLength: MAX_REVIEW_TEXT_LENGTH,
      slabs: REVIEW_SLAB_KEYS.map((key) => ({ slab: key, ...REVIEW_SLABS[key] })),
    },
  });
});

// ── Create ───────────────────────────────────────────────────────────────────
router.post('/', requirePermission('review.entry'), (req, res) => {
  uploadCustomerReviewPhoto(req, res, async (uploadError) => {
    const file = req.file;
    const reject = (status, message) => {
      removeReviewPhotoFile(file);
      return fail(res, status, message);
    };
    if (uploadError) {
      const message = uploadError.code === 'LIMIT_FILE_SIZE' ? 'Photo must be 5 MB or smaller.' : uploadError.message;
      return fail(res, 400, message);
    }

    try {
      const customerName = normaliseName(req.body.customerName);
      if (customerName.length < 2 || customerName.length > 100) {
        return reject(422, 'Customer name is required (2 to 100 characters).');
      }

      const rawMobile = String(req.body.customerMobile ?? '').trim();
      let customerMobile;
      if (rawMobile) {
        customerMobile = parseMobile(rawMobile);
        if (!customerMobile || !/^[6-9]\d{9}$/.test(customerMobile)) {
          return reject(422, 'Enter a valid 10-digit Indian mobile number, or leave it blank.');
        }
      }

      const ratingText = String(req.body.rating ?? '').trim();
      const rating = Number(ratingText);
      if (!/^[1-5]$/.test(ratingText)) return reject(422, 'Rating must be a whole number from 1 to 5.');

      const reviewText = String(req.body.reviewText ?? '').trim();
      if (reviewText.length > MAX_REVIEW_TEXT_LENGTH) {
        return reject(422, `Review text can be at most ${MAX_REVIEW_TEXT_LENGTH} characters.`);
      }

      const key = nameKey(customerName);
      if (customerMobile) {
        if (await CustomerReview.exists({ customerMobile })) return reject(409, DUPLICATE_MESSAGE);
      } else {
        const since = new Date(Date.now() - DUPLICATE_NAME_WINDOW_DAYS * 24 * 3600 * 1000);
        const duplicate = await CustomerReview.exists({
          salesExecutive: req.user._id,
          customerNameKey: key,
          customerMobile: { $exists: false },
          createdAt: { $gte: since },
        });
        if (duplicate) return reject(409, DUPLICATE_MESSAGE);
      }

      const earning = computeReviewEarning({ rating, hasPhoto: Boolean(file), reviewText });
      let review;
      try {
        review = await CustomerReview.create({
          salesExecutive: req.user._id,
          branch: branchOf(req),
          customerName,
          customerNameKey: key,
          ...(customerMobile ? { customerMobile } : {}),
          rating,
          reviewText,
          photo: file ? `/uploads/reviews/${file.filename}` : '',
          hasPhoto: earning.hasPhoto,
          hasText: earning.hasText,
          slab: earning.slab,
          slabLabel: earning.slabLabel,
          earningAmount: earning.earningAmount,
        });
      } catch (error) {
        if (error?.code === 11000) return reject(409, DUPLICATE_MESSAGE);
        throw error;
      }

      return res.status(201).json({ success: true, message: 'Review saved.', data: shape(review) });
    } catch (error) {
      removeReviewPhotoFile(file);
      return fail(res, 500, error.message);
    }
  });
});

// ── My reviews ───────────────────────────────────────────────────────────────
router.get('/mine', requirePermission('review.entry'), async (req, res) => {
  try {
    const range = monthRange(req.query.month || currentMonthKey());
    if (!range) return fail(res, 400, 'month must be in YYYY-MM format.');
    const rows = await CustomerReview.find({ salesExecutive: req.user._id, createdAt: { $gte: range.from, $lt: range.to } })
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();
    return res.json({ success: true, data: { month: range.key, summary: summariseBySlab(rows), reviews: rows.map((row) => shape(row)) } });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

// ── Mark shared on Google (creator only) ─────────────────────────────────────
router.patch('/:id/google-shared', requirePermission('review.entry'), async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 404, 'Review not found.');
    const review = await CustomerReview.findOneAndUpdate(
      { _id: req.params.id, salesExecutive: req.user._id },
      { $set: { googleShared: true, googleSharedAt: new Date() } },
      { new: true },
    ).lean();
    if (!review) return fail(res, 404, 'Review not found.');
    return res.json({ success: true, data: shape(review) });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

// ── Admin: all reviews ───────────────────────────────────────────────────────
router.get('/', requirePermission('review.view.all'), async (req, res) => {
  try {
    const filter = {};
    if (!req.allBranches && req.branchScope && mongoose.isValidObjectId(String(req.branchScope))) {
      filter.branch = req.branchScope;
    }

    if (req.query.salesExecutive) {
      if (!mongoose.isValidObjectId(req.query.salesExecutive)) return fail(res, 400, 'Invalid sales executive.');
      filter.salesExecutive = new mongoose.Types.ObjectId(String(req.query.salesExecutive));
    }

    if (req.query.month) {
      const range = monthRange(req.query.month);
      if (!range) return fail(res, 400, 'month must be in YYYY-MM format.');
      filter.createdAt = { $gte: range.from, $lt: range.to };
    } else if (req.query.from || req.query.to) {
      const from = req.query.from ? dayStart(req.query.from) : null;
      const toDay = req.query.to ? dayStart(req.query.to) : null;
      if ((req.query.from && !from) || (req.query.to && !toDay)) return fail(res, 400, 'from and to must be YYYY-MM-DD.');
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = from;
      if (toDay) filter.createdAt.$lt = new Date(toDay.getTime() + 24 * 3600 * 1000);
    }

    if (req.query.rating) {
      if (!/^[1-5]$/.test(String(req.query.rating))) return fail(res, 400, 'rating must be 1 to 5.');
      filter.rating = Number(req.query.rating);
    }
    if (req.query.slab) {
      if (!REVIEW_SLAB_KEYS.includes(req.query.slab)) return fail(res, 400, 'Unknown slab.');
      filter.slab = req.query.slab;
    }

    const search = String(req.query.search || '').trim().slice(0, 100);
    if (search) {
      const digits = search.replace(/\D/g, '');
      const clauses = [{ customerName: { $regex: escapeRegex(search), $options: 'i' } }];
      if (digits.length >= 3) clauses.push({ customerMobile: { $regex: escapeRegex(digits) } });
      filter.$or = clauses;
    }

    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));

    const [rows, total, perExecutive] = await Promise.all([
      CustomerReview.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('salesExecutive', 'name')
        .lean(),
      CustomerReview.countDocuments(filter),
      CustomerReview.aggregate([
        { $match: filter },
        { $group: { _id: '$salesExecutive', count: { $sum: 1 }, totalEarning: { $sum: '$earningAmount' } } },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
        { $project: { count: 1, totalEarning: 1, name: { $ifNull: [{ $arrayElemAt: ['$user.name', 0] }, 'Unknown'] } } },
        { $sort: { totalEarning: -1, count: -1 } },
      ]),
    ]);

    return res.json({
      success: true,
      data: {
        reviews: rows.map((row) => shape(row, { withSE: true })),
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
        totals: {
          count: total,
          totalEarning: perExecutive.reduce((sum, row) => sum + row.totalEarning, 0),
          perExecutive: perExecutive.map((row) => ({ salesExecutive: row._id, name: row.name, count: row.count, totalEarning: row.totalEarning })),
        },
      },
    });
  } catch (error) {
    return fail(res, 500, error.message);
  }
});

export default router;
