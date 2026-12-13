'use strict';
const crypto = require('node:crypto');

function ensureInitialAdminIdentity(data) {
  if (!data || !Array.isArray(data.users)) throw new Error('invalid_user_data');
  if (typeof data.initialAdminId === 'string' && data.initialAdminId) {
    return { initialAdmin: data.users.find((user) => user.id === data.initialAdminId) || null, changed: false };
  }
  const candidates = data.users
    .map((user, index) => ({ user, index }))
    .filter(({ user }) => user.role === 'admin' && !user.disabled)
    .sort((a, b) => {
      const at = Date.parse(a.user.createdAt || '');
      const bt = Date.parse(b.user.createdAt || '');
      const aTime = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
      const bTime = Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER;
      return aTime - bTime || a.index - b.index;
    });
  const initialAdmin = candidates[0]?.user || null;
  if (!initialAdmin) return { initialAdmin: null, changed: false };
  if (typeof initialAdmin.id !== 'string' || !initialAdmin.id || data.users.some((user) => user !== initialAdmin && user.id === initialAdmin.id)) {
    initialAdmin.id = crypto.randomUUID();
  }
  data.initialAdminId = initialAdmin.id;
  return { initialAdmin, changed: true };
}

function getInitialAdmin(data) {
  if (!data || typeof data.initialAdminId !== 'string' || !data.initialAdminId || !Array.isArray(data.users)) return null;
  return data.users.find((user) => user.id === data.initialAdminId) || null;
}

module.exports = { ensureInitialAdminIdentity, getInitialAdmin };
