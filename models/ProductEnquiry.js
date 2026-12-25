import mongoose from 'mongoose';

export const ENQUIRY_STATUSES = ['open', 'sent', 'closed'];

// A Sales Executive asks accounts to share a product's details (usually in a WhatsApp group).
// productSnapshot is always built server-side from the Product document.
const productEnquirySchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    productSnapshot: {
      name: { type: String, default: '' },
      code: { type: String, default: '' },
      colour: { type: String, default: '' },
      dimension: { type: String, default: '' },
      finish: { type: String, default: '' },
      brand: { type: String, default: '' },
      features: { type: String, default: '' },
      mrp: { type: Number, default: 0 },
      imageUrl: { type: String, default: '' },
      knowMoreUrl: { type: String, default: '' },
      unit: { type: String, default: '' },
      pcsPerBox: { type: Number, default: 0 },
      sqftPerBox: { type: Number, default: 0 },
    },
    quantity: { type: Number, min: 0, default: 0 }, // boxes
    sqft: { type: Number, min: 0, default: 0 },
    lead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },
    quotation: { type: mongoose.Schema.Types.ObjectId, ref: 'Quotation' },
    customerName: { type: String, trim: true, default: '' },
    note: { type: String, trim: true, maxlength: 300, default: '' },
    branch: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', required: true, index: true },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    status: { type: String, enum: ENQUIRY_STATUSES, default: 'open', index: true },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    sentAt: Date,
    closedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    closedAt: Date,
  },
  { timestamps: true }
);

productEnquirySchema.index({ branch: 1, status: 1, createdAt: -1 });
productEnquirySchema.index({ requestedBy: 1, product: 1, createdAt: -1 });

export default mongoose.models.ProductEnquiry || mongoose.model('ProductEnquiry', productEnquirySchema);
