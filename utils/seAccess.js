import { userHasPermission } from '../middleware/auth.js';

/**
 * Who may see OTHER sales executives' attendance, locations, trails and visits.
 *
 * `se.attendance.view` cannot decide this on its own: every sales executive holds it,
 * because it gates their own attendance. A manager is therefore:
 *   - anyone with `se.management` (owner / super admin via '*', admin, sub admin,
 *     sales manager by default), or
 *   - a monitoring-only role: holds `se.attendance.view` but is not a field executive
 *     itself (not the sales_executive role and no `sales.executive.app`).
 * Any role that works in the field app — built-in or custom — only ever sees its own data.
 */
export const isSeManager = (user) => {
  if (!user) return false;
  if (userHasPermission(user, 'se.management')) return true;
  const isFieldExecutive = user.role === 'sales_executive' || userHasPermission(user, 'sales.executive.app');
  return !isFieldExecutive && userHasPermission(user, 'se.attendance.view');
};

/** Express guard for manager-only monitoring endpoints. */
export const requireSeManager = (req, res, next) => {
  if (!isSeManager(req.user)) {
    return res.status(403).json({ success: false, message: 'Access denied: only managers can view other executives\u2019 locations and visits.' });
  }
  return next();
};
