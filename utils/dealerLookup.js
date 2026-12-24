// Exact mobile lookup and sales-executive scoping for dealers.
// Shared by customer360Routes and seReceiptRoutes so both apply the same rules.

/**
 * Returns the bare 10-digit number, or null. Accepts an optional +91 / 91 / 0
 * prefix only when exactly 10 digits remain.
 */
export const parseMobile = (raw) => {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return null;
};

// Stored values may carry a country/trunk prefix. Exact string matches only.
export const mobileVariants = (mobile) => [mobile, `+91${mobile}`, `91${mobile}`, `0${mobile}`, `+91 ${mobile}`];

export const dealerMobileFilter = (mobile) => {
  const variants = mobileVariants(mobile);
  return { $or: [{ mobileNormalized: mobile }, { mobile: { $in: variants } }, { alternateMobile: { $in: variants } }] };
};

// Sales executives only see dealers assigned to them (directly, by dealer list or
// by region) unless they have broad access.
export const dealerScopeFilter = (user) => {
  if (user.role !== 'sales_executive') return {};
  const scope = user.assignmentScopes || {};
  if (scope.dealers === 'all' || scope.regions === 'all') return {};
  const ids = (list) => (list || []).map((v) => v?._id || v).filter(Boolean);
  const assignedDealers = ids(user.assignedDealers);
  const assignedRegions = ids(user.assignedRegions);
  return {
    $or: [
      ...(assignedDealers.length ? [{ _id: { $in: assignedDealers } }] : []),
      ...(assignedRegions.length ? [{ assignedRegion: { $in: assignedRegions } }] : []),
      { assignedSalesExecutive: user._id },
    ],
  };
};

export const withAnd = (...filters) => ({ $and: filters.filter((f) => f && Object.keys(f).length) });
