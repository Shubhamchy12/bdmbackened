import Invoice from '../models/Invoice.js';
import SupplierInvoice from '../models/SupplierInvoice.js';

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const SETTLED = 0.01;

/**
 * A credit note (sales) or debit note (purchase) lowers what is still owed on the
 * invoice it was raised against. The ledger entry is posted separately; these helpers
 * keep the invoice's own balance in step with it.
 *
 * Each apply function returns the amount actually deducted, which the caller stores on
 * the return so a reversal can put back exactly that amount. A note larger than the
 * open balance only deducts the balance; the rest stays as credit in the ledger.
 */

export async function applyCreditToSalesInvoice({ invoiceId, amount, session }) {
  const invoice = await Invoice.findById(invoiceId).session(session);
  if (!invoice) return 0;
  const applied = round2(Math.min(Number(amount) || 0, Number(invoice.balanceAmount) || 0));
  if (applied <= 0) return 0;
  const balance = round2(Number(invoice.balanceAmount) - applied);
  await Invoice.updateOne(
    { _id: invoice._id },
    { $set: { balanceAmount: balance, ...(balance <= SETTLED ? { balanceAmount: 0, paymentStatus: 'paid' } : {}) } },
    { session }
  );
  return applied;
}

export async function restoreCreditToSalesInvoice({ invoiceId, applied, session }) {
  const amount = round2(applied);
  if (amount <= 0) return;
  const invoice = await Invoice.findById(invoiceId).session(session);
  if (!invoice) return;
  const balance = round2(Math.min(Number(invoice.grandTotal) || Infinity, (Number(invoice.balanceAmount) || 0) + amount));
  const paymentStatus = (Number(invoice.paidAmount) || 0) > SETTLED ? (balance > SETTLED ? 'partial' : 'paid') : 'pending';
  await Invoice.updateOne({ _id: invoice._id }, { $set: { balanceAmount: balance, paymentStatus } }, { session });
}

export async function applyDebitToSupplierInvoice({ invoiceId, amount, session }) {
  const invoice = await SupplierInvoice.findById(invoiceId).session(session);
  if (!invoice || !['verified', 'partial'].includes(invoice.status)) return 0;
  const applied = round2(Math.min(Number(amount) || 0, Number(invoice.balanceAmount) || 0));
  if (applied <= 0) return 0;
  const balance = round2(Number(invoice.balanceAmount) - applied);
  await SupplierInvoice.updateOne(
    { _id: invoice._id },
    { $set: balance <= SETTLED ? { balanceAmount: 0, status: 'paid' } : { balanceAmount: balance } },
    { session }
  );
  return applied;
}

export async function restoreDebitToSupplierInvoice({ invoiceId, applied, session }) {
  const amount = round2(applied);
  if (amount <= 0) return;
  const invoice = await SupplierInvoice.findById(invoiceId).session(session);
  if (!invoice || invoice.status === 'cancelled') return;
  const balance = round2(Math.min(Number(invoice.grandTotal) || Infinity, (Number(invoice.balanceAmount) || 0) + amount));
  const status = (Number(invoice.paidAmount) || 0) > SETTLED ? (balance > SETTLED ? 'partial' : 'paid') : 'verified';
  await SupplierInvoice.updateOne({ _id: invoice._id }, { $set: { balanceAmount: balance, status } }, { session });
}
