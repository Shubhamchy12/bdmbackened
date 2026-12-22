/**
 * Freight for a quotation, looked up from the delivery location.
 *
 * Rates live on the Delivery Pincodes master (CRM > Web Management > Delivery Pincodes):
 * each pincode row may carry a flat `freightCharge` in rupees. Only rows that are active and
 * have a rate above 0 take part.
 *
 * Lookup order, first hit wins:
 *   1. pincode  the delivery pincode (typed, from the dealer master, or the 6-digit number in
 *               the address).
 *   2. area     an area name from the master that appears as whole words in the address
 *               ("Whitefield"). The longest matching area wins.
 *   3. city     the city of the address or dealer. Used only when every rate for that city is
 *               the same amount, because a city with several areas has no single price.
 * Nothing found returns found=false and the caller leaves freight at 0 for staff to type.
 */
import DeliveryPincode from '../models/webContent/DeliveryPincode.js';

const PINCODE_RE = /(?<!\d)[1-9]\d{5}(?!\d)/g;
const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hasWords = (text, phrase) => {
  const p = clean(phrase);
  return p.length >= 3 && ` ${clean(text)} `.includes(` ${p} `);
};

/** The delivery pincode: an explicit valid one, else the last 6-digit number in the address. */
export function pickPincode(pincode, address) {
  const typed = String(pincode || '').trim();
  if (/^[1-9]\d{5}$/.test(typed)) return typed;
  const found = String(address || '').match(PINCODE_RE);
  return found ? found[found.length - 1] : '';
}

/**
 * @param {{ pincode?: string, address?: string, city?: string }} where
 * @returns {Promise<{ found: boolean, amount: number, matchedBy: string, pincode: string, area: string, city: string, message: string }>}
 */
export async function estimateFreight({ pincode, address, city } = {}) {
  const pin = pickPincode(pincode, address);
  const rates = await DeliveryPincode.find({ status: 'active', freightCharge: { $gt: 0 } })
    .select('pincode area city freightCharge').lean();
  const hit = (row, matchedBy) => ({
    found: true, amount: Number(row.freightCharge), matchedBy,
    pincode: row.pincode || '', area: row.area || '', city: row.city || '', message: '',
  });
  const miss = (message) => ({ found: false, amount: 0, matchedBy: '', pincode: pin, area: '', city: city || '', message });

  if (!pin && !String(address || '').trim() && !String(city || '').trim()) return miss('Enter the delivery address or pincode to calculate freight.');
  if (!rates.length) return miss('No freight rates are set up yet. Add them in Web Management > Delivery Pincodes.');

  // 1. Pincode.
  if (pin) {
    const row = rates.find((r) => r.pincode === pin);
    if (row) return hit(row, 'pincode');
  }

  // 2. Area named in the address. The longest name wins ("Whitefield Main" over "Whitefield").
  const areaHits = rates.filter((r) => r.area && hasWords(address, r.area))
    .sort((a, b) => clean(b.area).length - clean(a.area).length);
  if (areaHits.length) {
    const best = areaHits.filter((r) => clean(r.area) === clean(areaHits[0].area));
    const amounts = new Set(best.map((r) => Number(r.freightCharge)));
    if (amounts.size === 1) return hit(best[0], 'area');
  }

  // 3. City: from the dealer master, or named in the address.
  const cityRows = rates.filter((r) => r.city && (hasWords(city, r.city) || hasWords(address, r.city)));
  if (cityRows.length) {
    const amounts = new Set(cityRows.map((r) => Number(r.freightCharge)));
    if (amounts.size === 1) return { ...hit(cityRows[0], 'city'), pincode: '', area: '' };
    return miss(`${cityRows[0].city} has ${amounts.size} different freight rates. Enter the delivery pincode to pick the right one.`);
  }

  return miss(pin
    ? `No freight rate is set for pincode ${pin}. Enter the freight amount, or add the rate in Delivery Pincodes.`
    : 'No freight rate matches this address. Add the pincode to the address, or enter the freight amount.');
}
