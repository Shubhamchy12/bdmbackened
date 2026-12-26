import { getAccessPolicyScope } from './accessPolicyService.js';

export const isSalesExecutive = (user) => user?.role === 'sales_executive';

export const getLeadRecordPredicate = async (req, resourceKey = '*') => {
  const policyScope = await getAccessPolicyScope({
    user: req.user,
    branchId: req.branchScope,
    module: 'lead',
    resourceKey,
  });

  if (!isSalesExecutive(req.user)) return policyScope;
  // Reading the list / stats / one lead: a sales executive sees leads assigned to them
  // and leads they created themselves (even if later assigned to someone else).
  // Every action (update, follow-up, status, assign, ...) still needs the lead to be
  // assigned to them.
  if (SE_READ_KEYS.has(resourceKey)) {
    return {
      ...policyScope,
      $and: [...(policyScope.$and || []), { $or: [{ assignedTo: req.user._id }, { createdBy: req.user._id }] }],
    };
  }
  return { ...policyScope, assignedTo: req.user._id };
};
const SE_READ_KEYS = new Set(['list', 'stats', 'detail']);

export const getLeadCreateScope = (req) => ({
  branch: req.branchId,
  createdBy: req.user._id,
  createdByName: req.user.name,
});

export default getLeadRecordPredicate;
