'use strict';
const crypto = require('node:crypto');
const { normalizeRole } = require('./lib/access-policy');

function ensureInitialFounderIdentity(data) {
  if (!data || !Array.isArray(data.users)) throw new Error('invalid_user_data');
  const existingId = data.initialFounderId || data.initialBossId || data.initialAdminId;
  if (typeof existingId === 'string' && existingId) {
    const existing = data.users.find((user) => user.id === existingId) || null;
    if (existing && normalizeRole(existing.role) === 'founder' && !existing.disabled) {
      data.initialFounderId = existing.id;
      data.initialBossId = existing.id;
      data.initialAdminId = existing.id;
      return { initialFounder: existing, initialBoss: existing, initialAdmin: existing, changed: false };
    }
  }
  const candidates = data.users
    .map((user, index) => ({ user, index }))
    .filter(({ user }) => normalizeRole(user.role) === 'founder' && !user.disabled)
    .sort((a, b) => {
      const at = Date.parse(a.user.createdAt || '');
      const bt = Date.parse(b.user.createdAt || '');
      const aTime = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
      const bTime = Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER;
      return aTime - bTime || a.index - b.index;
    });
  const initialFounder = candidates[0]?.user || null;
  if (!initialFounder) {
    return { initialFounder: null, initialBoss: null, initialAdmin: null, changed: false };
  }
  if (typeof initialFounder.id !== 'string' || !initialFounder.id || data.users.some((user) => user !== initialFounder && user.id === initialFounder.id)) {
    initialFounder.id = crypto.randomUUID();
  }
  data.initialFounderId = initialFounder.id;
  data.initialBossId = initialFounder.id;
  data.initialAdminId = initialFounder.id;
  return { initialFounder, initialBoss: initialFounder, initialAdmin: initialFounder, changed: true };
}

function getInitialFounder(data) {
  const id = data?.initialFounderId || data?.initialBossId || data?.initialAdminId;
  if (!data || typeof id !== 'string' || !id || !Array.isArray(data.users)) return null;
  return data.users.find((user) => user.id === id) || null;
}

// Compatibility aliases.
const ensureInitialBossIdentity = ensureInitialFounderIdentity;
const getInitialBoss = getInitialFounder;
const ensureInitialAdminIdentity = ensureInitialFounderIdentity;
const getInitialAdmin = getInitialFounder;

module.exports = {
  ensureInitialFounderIdentity,
  getInitialFounder,
  ensureInitialBossIdentity,
  getInitialBoss,
  ensureInitialAdminIdentity,
  getInitialAdmin,
};
