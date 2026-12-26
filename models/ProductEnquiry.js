import mongoose from 'mongoose';

// open -> answered (accounts replied with stock / price) -> closed.
// 'sent' = accounts shared it on WhatsApp but has not replied in the app yet.
export const ENQUIRY_STATUSES = ['open', 'sent', 'answered', 'closed'];
export const REPLY_AVAILABILITY = ['in_stock', 'partial', 'out_of_stock', 'on_order', 'discontinued'];
export const REPLY_PRICE_UNITS = ['box', 'sqft', 'piece', 'unit'];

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
    // Box price on the quotation line when the enquiry was sent. Accounts' reply keeps
    // this price and the asked quantity; accounts only answers availability and delivery date.
    quotedPrice: { type: Number, min: 0, default: 0 },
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
    // Accounts' answer, shown to the sales executive.
    reply: {
      availability: { type: String, enum: REPLY_AVAILABILITY },
      availableQty: { type: Number, min: 0 }, // boxes
      price: { type: Number, min: 0 },
      priceUnit: { type: String, enum: REPLY_PRICE_UNITS, default: 'box' },
      deliveryDays: { type: Number, min: 0, max: 365 },    // older replies
      deliveryDate: Date,                                   // date accounts can deliver by
      note: { type: String, trim: true, maxlength: 500, default: '' },
      repliedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      repliedAt: Date,
    },
    // When the sales executive opened the reply (drives their "new reply" popup).
    replySeenAt: Date,
  },
  { timestamps: true }
);

productEnquirySchema.index({ branch: 1, status: 1, createdAt: -1 });
productEnquirySchema.index({ requestedBy: 1, product: 1, createdAt: -1 });

export default mongoose.models.ProductEnquiry || mongoose.model('ProductEnquiry', productEnquirySchema);
