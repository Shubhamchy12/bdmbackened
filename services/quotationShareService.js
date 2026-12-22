// Builds the customer-facing quotation email (HTML + plain text) from a stored quotation.
// Everything comes from the database and is escaped, so nothing the browser sends ends up as HTML.
import { escapeHtml } from './mailService.js';

const money = (value) => `Rs. ${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qty = (value) => Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });
const date = (value) => (value ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '-');

export function buildQuotationEmail({ quotation: q, branch = {}, note = '', senderName = '' }) {
  const e = escapeHtml;
  const company = branch?.name || 'BDM Tiles';
  const customer = q.dealerName || q.customerName || 'Customer';
  const subject = `Quotation ${q.quotationNumber} from ${company}`;
  const items = q.items || [];

  const rows = items.map((item, i) => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #eee">${i + 1}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee"><b>${e(item.productName)}</b><br><span style="color:#888;font-size:11px">${e(item.productCode)}</span></td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${qty(item.quantity)} ${e(item.unit || '')}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${money(item.rate)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${Number(item.gstPercentage || 0)}%</td>
      <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${money(item.totalAmount)}</td>
    </tr>`).join('');

  const charges = [
    ['Subtotal', q.subtotal],
    ['Discount', q.totalDiscount ? -Math.abs(q.totalDiscount) : 0],
    ['Scheme discount', q.totalSchemeDiscount ? -Math.abs(q.totalSchemeDiscount) : 0],
    ['GST', q.totalTax],
    ['Freight', q.freightCharges],
    ['Loading', q.loadingCharges],
    ['Installation', q.installationCharges],
    ['Other charges', q.otherCharges],
    ['Round off', q.roundOff],
  ].filter(([, v]) => Number(v));
  const totals = charges.map(([label, v]) => `<tr><td style="padding:3px 8px;color:#555">${label}</td><td style="padding:3px 8px;text-align:right">${money(v)}</td></tr>`).join('');

  const address = [branch?.address, branch?.city, branch?.state].filter(Boolean).join(', ');
  const html = `
<div style="font-family:Arial,sans-serif;color:#333;font-size:13px;max-width:760px">
  <p>Dear ${e(customer)},</p>
  <p>Thank you for your enquiry. Please find our quotation below.</p>
  ${note ? `<p style="white-space:pre-line">${e(note)}</p>` : ''}
  <table style="width:100%;margin:12px 0"><tr>
    <td><div style="font-size:18px;font-weight:bold;color:#FD5C02">${e(company)}</div>
      <div style="color:#777;font-size:11px">${e(address)}${branch?.phone ? ` · ${e(branch.phone)}` : ''}${branch?.gstin ? ` · GSTIN ${e(branch.gstin)}` : ''}</div></td>
    <td style="text-align:right"><div style="font-size:16px;font-weight:bold">QUOTATION</div>
      <div style="color:#666;font-size:12px">${e(q.quotationNumber)}<br>Date: ${date(q.quotationDate)}<br>Valid until: ${date(q.validUntil)}</div></td>
  </tr></table>
  <table style="width:100%;border-collapse:collapse">
    <thead><tr style="background:#f5f5f5;font-size:11px;color:#666;text-transform:uppercase">
      <th style="padding:6px 8px;text-align:left">#</th><th style="padding:6px 8px;text-align:left">Product</th>
      <th style="padding:6px 8px;text-align:right">Qty</th><th style="padding:6px 8px;text-align:right">Rate</th>
      <th style="padding:6px 8px;text-align:right">GST</th><th style="padding:6px 8px;text-align:right">Amount</th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <table style="margin-left:auto;margin-top:10px;min-width:260px">
    ${totals}
    <tr><td style="padding:6px 8px;font-weight:bold;border-top:2px solid #FD5C02">Grand total</td>
      <td style="padding:6px 8px;text-align:right;font-weight:bold;border-top:2px solid #FD5C02">${money(q.grandTotal)}</td></tr>
  </table>
  ${q.termsAndConditions ? `<div style="margin-top:16px;padding:10px;background:#f9f9f9;font-size:11px;color:#666;white-space:pre-line"><b>Terms &amp; conditions</b><br>${e(q.termsAndConditions)}</div>` : ''}
  <p style="margin-top:18px">Please reply to this email or call us to confirm the order.</p>
  <p>Regards,<br>${e(senderName || company)}<br>${e(company)}</p>
</div>`;

  const text = [
    `Dear ${customer},`,
    '',
    `Quotation ${q.quotationNumber} from ${company}`,
    `Date: ${date(q.quotationDate)}  |  Valid until: ${date(q.validUntil)}`,
    note ? `\n${note}` : '',
    '',
    ...items.map((item, i) => `${i + 1}. ${item.productName} (${item.productCode || '-'}) - ${qty(item.quantity)} ${item.unit || ''} x ${money(item.rate)} = ${money(item.totalAmount)}`),
    '',
    `Grand total: ${money(q.grandTotal)}`,
    q.termsAndConditions ? `\nTerms: ${q.termsAndConditions}` : '',
    '',
    `Regards,\n${senderName || company}\n${company}`,
  ].filter((line) => line !== undefined).join('\n');

  return { subject, html, text };
}
