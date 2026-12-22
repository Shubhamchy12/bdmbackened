/**
 * Custom (administrator-created) roles.
 *
 * The rest of the backend reads roles from two objects in config/permissions.js:
 * ROLE_INFO (name, rank, colour) and ROLE_DEFAULT_PERMISSIONS. Rather than touch every place
 * that reads them, active custom roles are registered INTO those same objects, so a custom role
 * behaves exactly like a built-in one for assigning, ranking and permission checks.
 *
 * Built-in roles are never overwritten: their keys are captured the first time this module loads.
 */
import CustomRole from '../models/CustomRole.js';
import { ROLE_INFO, ROLE_DEFAULT_PERMISSIONS } from '../config/permissions.js';

export const BUILT_IN_ROLE_KEYS = new Set(Object.keys(ROLE_INFO));
export const CUSTOM_ROLE_PREFIX = 'custom_';
export const MAX_CUSTOM_ROLES = 100;
const REFRESH_MS = 60 * 1000;

const PALETTE = ['#2f54eb', '#13c2c2', '#52c41a', '#fa8c16', '#eb2f96', '#722ed1', '#fa541c', '#1677ff', '#a0d911', '#faad14'];
export const colorForName = (name) => {
  let hash = 0;
  for (const ch of String(name)) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[hash % PALETTE.length];
};

/** "Store Keeper" -> "custom_store_keeper" */
export const roleKeyFromName = (name) => `${CUSTOM_ROLE_PREFIX}${String(name || '')
  .toLowerCase()
  .replace(/&/g, ' and ')
  .replace(/[^a-z0-9]+/g, '_')
  .replace(/^_+|_+$/g, '')
  .slice(0, 40)}`;

export function registerCustomRole(role) {
  if (!role?.key || BUILT_IN_ROLE_KEYS.has(role.key)) return false;
  ROLE_INFO[role.key] = {
    name: role.name,
    description: role.description || '',
    color: role.color || '#1677ff',
    rank: role.rank,
    custom: true,
  };
  ROLE_DEFAULT_PERMISSIONS[role.key] = [...new Set((role.permissions || []).filter((p) => p !== '*'))];
  return true;
}

export function unregisterCustomRole(key) {
  if (BUILT_IN_ROLE_KEYS.has(key)) return;
  delete ROLE_INFO[key];
  delete ROLE_DEFAULT_PERMISSIONS[key];
}

/** Re-read the active custom roles from the database into the in-memory registry. */
export async function loadCustomRoles() {
  const roles = await CustomRole.find({ status: 'active' }).lean();
  const active = new Set();
  for (const role of roles) if (registerCustomRole(role)) active.add(role.key);
  // A role deactivated or deleted elsewhere (another server process) disappears here too.
  for (const key of Object.keys(ROLE_INFO)) {
    if (ROLE_INFO[key]?.custom && !active.has(key)) unregisterCustomRole(key);
  }
  return active.size;
}

let refreshTimer;
/** Keeps several server processes in step: each one re-reads the list once a minute. */
export function startCustomRoleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    loadCustomRoles().catch((err) => console.error('[custom-roles] refresh failed:', err.message));
  }, REFRESH_MS);
  refreshTimer.unref();
}
