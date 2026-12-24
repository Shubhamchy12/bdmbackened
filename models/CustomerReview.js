import mongoose from 'mongoose';
import { REVIEW_SLAB_KEYS } from '../config/reviewEarnings.js';

/**
 * A customer review recorded by a sales executive. The earning and slab are fixed at
 * save time (see config/reviewEarnings.js) and are never recomputed.
 */
const customerReviewSchema = new mongoose.Schema(
  {
    salesExecutive: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', index: true },

    customerName: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    // Lower-case, single-spaced copy of the name, used for duplicate checks.
    customerNameKey: { type: String, required: true },
    // Normalised 10-digit mobile. Left undefined (not null/'') when not given so the partial unique index ignores it.
    customerMobile: { type: String },

    rating: { type: Number, required: true, min: 1, max: 5, validate: Number.isInteger },
    reviewText: { type: String, trim: true, maxlength: 1000, default: '' },
    photo: { type: String, default: '' },

    hasPhoto: { type: Boolean, default: false },
    hasText: { type: Boolean, default: false },
    slab: { type: String, enum: REVIEW_SLAB_KEYS, required: true },
    slabLabel: { type: String, default: '' },
    earningAmount: { type: Number, required: true, min: 0 },

    googleShared: { type: Boolean, default: false },
    googleSharedAt: { type: Date },
  },
  { timestamps: true },
);

// One review per customer mobile across all sales executives.
customerReviewSchema.index(
  { customerMobile: 1 },
  { unique: true, partialFilterExpression: { customerMobile: { $type: 'string' } } },
);
customerReviewSchema.index({ salesExecutive: 1, createdAt: -1 });
customerReviewSchema.index({ salesExecutive: 1, customerNameKey: 1, createdAt: -1 });

export default mongoose.models.CustomerReview || mongoose.model('CustomerReview', customerReviewSchema);
