import AppSetting from '../models/AppSetting.js';

// Annual GST return (GSTR-9) filing dates, one per financial year, e.g. { "2025-26": "2026-10-15" }.
// Under Section 34(2) a credit note must be declared by 30 November after the FY ends,
// or by the date the annual return is filed, whichever is earlier.
export const GST_ANNUAL_RETURN_KEY = 'gst_annual_return_dates';

const FY_RE = /^(\d{4})-(\d{2})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const getAnnualReturnDates = async () => {
  const doc = await AppSetting.findOne({ key: GST_ANNUAL_RETURN_KEY }).lean();
  const value = doc?.value && typeof doc.value === 'object' ? doc.value : {};
  const clean = {};
  for (const [fy, date] of Object.entries(value)) {
    if (FY_RE.test(fy) && DATE_RE.test(String(date))) clean[fy] = String(date);
  }
  return clean;
};

export const validateAnnualReturnDates = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: 'Send filing dates as { "2025-26": "YYYY-MM-DD" }.' };
  }
  const entries = Object.entries(input);
  if (entries.length > 50) return { ok: false, message: 'Too many financial years.' };
  const value = {};
  for (const [fy, raw] of entries) {
    const m = FY_RE.exec(fy);
    if (!m) return { ok: false, message: `Financial year "${fy}" must look like 2025-26.` };
    const start = Number(m[1]);
    if (Number(m[2]) !== (start + 1) % 100) return { ok: false, message: `Financial year "${fy}" is not valid.` };
    if (raw === null || raw === '') continue; // cleared
    const date = String(raw);
    if (!DATE_RE.test(date) || Number.isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
      return { ok: false, message: `Filing date for ${fy} must be YYYY-MM-DD.` };
    }
    // The return can only be filed after the year ends (1 April of the next year).
    if (date < `${start + 1}-04-01`) return { ok: false, message: `Filing date for ${fy} must be after 31 March ${start + 1}.` };
    value[fy] = date;
  }
  return { ok: true, value };
};

export const saveAnnualReturnDates = async (input, userId) => {
  const checked = validateAnnualReturnDates(input);
  if (!checked.ok) return checked;
  await AppSetting.findOneAndUpdate(
    { key: GST_ANNUAL_RETURN_KEY },
    { $set: { value: checked.value, updatedBy: userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return checked;
};
