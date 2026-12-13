'use strict';
const crypto = require('node:crypto');
const { normalizeRole } = require('./lib/access-policy');

function ensureInitialBossIdentity(data) {
  if (!data || !Array.isArray(data.users)) throw new Error('invalid_user_data');
  const existingId = data.initialBossId || data.initialAdminId;
  if (typeof existingId === 'string' && existingId) {
    const existing = data.users.find((user) => user.id === existingId) || null;
    if (existing && normalizeRole(existing.role) === 'boss' && !existing.disabled) {
      data.initialBossId = existing.id;
      data.initialAdminId = existing.id;
      return { initialBoss: existing, initialAdmin: existing, changed: false };
    }
  }
  const candidates = data.users
    .map((user, index) => ({ user, index }))
    .filter(({ user }) => normalizeRole(user.role) === 'boss' && !user.disabled)
    .sort((a, b) => {
      const at = Date.parse(a.user.createdAt || '');
      const bt = Date.parse(b.user.createdAt || '');
      const aTime = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
      const bTime = Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER;
      return aTime - bTime || a.index - b.index;
    });
  const initialBoss = candidates[0]?.user || null;
  if (!initialBoss) return { initialBoss: null, initialAdmin: null, changed: false };
  if (typeof initialBoss.id !== 'string' || !initialBoss.id || data.users.some((user) => user !== initialBoss && user.id === initialBoss.id)) {
    initialBoss.id = crypto.randomUUID();
  }
  data.initialBossId = initialBoss.id;
  data.initialAdminId = initialBoss.id;
  return { initialBoss, initialAdmin: initialBoss, changed: true };
}

function getInitialBoss(data) {
  const id = data?.initialBossId || data?.initialAdminId;
  if (!data || typeof id !== 'string' || !id || !Array.isArray(data.users)) return null;
  return data.users.find((user) => user.id === id) || null;
}

// Compatibility aliases.
const ensureInitialAdminIdentity = ensureInitialBossIdentity;
const getInitialAdmin = getInitialBoss;

module.exports = {
  ensureInitialBossIdentity,
  getInitialBoss,
  ensureInitialAdminIdentity,
  getInitialAdmin,
};
