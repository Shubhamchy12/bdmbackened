/**
 * Customer Review Earnings: the slab table and the helpers that apply it.
 *
 * Change the amounts here only. The earning is computed once, on the server, when a
 * review is saved and is stored on the record together with the slab key, so editing
 * these numbers later never rewrites reviews that were already recorded.
 */

// Only a review with this rating (or higher) earns anything.
export const MIN_EARNING_RATING = 5;

// A written review counts as "text" only when the trimmed text has at least this many characters.
export const MIN_REVIEW_TEXT_LENGTH = 10;
export const MAX_REVIEW_TEXT_LENGTH = 1000;

// Slab key -> { label, amount in INR }. Order is the display order.
export const REVIEW_SLABS = {
  none: { label: 'Below 5 star', amount: 0 },
  five_star: { label: '5 star', amount: 30 },
  five_star_photo: { label: '5 star + photo', amount: 40 },
  five_star_text: { label: '5 star + text', amount: 50 },
  five_star_photo_text: { label: '5 star + photo + text', amount: 50 },
};

export const REVIEW_SLAB_KEYS = Object.keys(REVIEW_SLABS);

export const hasMeaningfulText = (text) => String(text || '').trim().length >= MIN_REVIEW_TEXT_LENGTH;

/** Highest applicable slab (slabs are not additive). */
export const computeReviewEarning = ({ rating, hasPhoto, reviewText }) => {
  const hasText = hasMeaningfulText(reviewText);
  let slab = 'none';
  if (Number(rating) >= MIN_EARNING_RATING) {
    if (hasPhoto && hasText) slab = 'five_star_photo_text';
    else if (hasText) slab = 'five_star_text';
    else if (hasPhoto) slab = 'five_star_photo';
    else slab = 'five_star';
  }
  return { slab, slabLabel: REVIEW_SLABS[slab].label, earningAmount: REVIEW_SLABS[slab].amount, hasText, hasPhoto: Boolean(hasPhoto) };
};

// Same business timezone as attendance (IST by default).
export const TZ_MS = (() => {
  const parsed = Number.parseInt(process.env.BUSINESS_TZ_OFFSET_MINUTES, 10);
  return (Number.isFinite(parsed) ? parsed : 330) * 60 * 1000;
})();

export const currentMonthKey = () => {
  const local = new Date(Date.now() + TZ_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** { from, to } (to exclusive) for a YYYY-MM business month, or null when the value is invalid. */
export const monthRange = (value) => {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(value || '').trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2000 || year > 2100) return null;
  return {
    key: `${year}-${String(month).padStart(2, '0')}`,
    from: new Date(Date.UTC(year, month - 1, 1) - TZ_MS),
    to: new Date(Date.UTC(year, month, 1) - TZ_MS),
  };
};

/** Last four digits only, e.g. XXXXXX1234. */
export const maskMobile = (mobile) => {
  const text = String(mobile || '');
  if (!text) return '';
  return text.length <= 4 ? '*'.repeat(text.length) : `${'X'.repeat(text.length - 4)}${text.slice(-4)}`;
};

/** Per-slab { count, earning } rows (all slabs, in order) plus totals for a list of reviews. */
export const summariseBySlab = (rows) => {
  const bySlab = REVIEW_SLAB_KEYS.map((key) => {
    const subset = rows.filter((row) => row.slab === key);
    return {
      slab: key,
      label: REVIEW_SLABS[key].label,
      rate: REVIEW_SLABS[key].amount,
      count: subset.length,
      earning: subset.reduce((sum, row) => sum + (row.earningAmount || 0), 0),
    };
  });
  return {
    count: rows.length,
    totalEarning: bySlab.reduce((sum, row) => sum + row.earning, 0),
    bySlab,
  };
};
