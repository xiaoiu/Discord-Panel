'use strict';
const crypto = require('node:crypto');
const { HttpError, parseCookies } = require('./http-util');
const { SESSION_TTL_MS } = require('./paths');
const { readUsers } = require('./store');
const { getInitialAdmin } = require('../admin-identity');

const ABSOLUTE_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RATE_BUCKETS = 10000;
const CHALLENGE_WINDOW_MS = 60 * 1000;
const CHALLENGE_MAX_PER_WINDOW = 60;

const sessions = new Map();
const failedLogins = new Map();
const challengeRateBuckets = new Map();

function trustProxyEnabled() {
  const raw = String(process.env.PANEL_TRUST_PROXY || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function isLoopbackAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isSecureRequest(req) {
  if (req?.socket?.encrypted) return true;
  if (trustProxyEnabled() && isLoopbackAddress(req?.socket?.remoteAddress || '')) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }
  return false;
}

function buildSessionCookie(id, maxAge, req) {
  const base = id
    ? `panel_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`
    : 'panel_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0';
  return isSecureRequest(req) ? `${base}; Secure` : base;
}

function clientUser(user) {
  return {
    username: user.username,
    role: user.role,
    disabled: Boolean(user.disabled),
    createdAt: user.createdAt,
  };
}

function isInitialAdminUser(data, user) {
  const initialAdmin = getInitialAdmin(data);
  return Boolean(
    initialAdmin
    && user
    && initialAdmin.id === user.id
    && initialAdmin.role === 'admin'
    && !initialAdmin.disabled,
  );
}

function enabledAdminCount(users) {
  return users.filter((user) => user.role === 'admin' && !user.disabled).length;
}

function getSession(req) {
  const id = parseCookies(req).panel_session;
  const s = id && sessions.get(id);
  const now = Date.now();
  if (!s || s.expiresAt < now || (s.absoluteExpiresAt && s.absoluteExpiresAt < now)) {
    if (id) sessions.delete(id);
    return null;
  }
  s.expiresAt = Math.min(now + SESSION_TTL_MS, s.absoluteExpiresAt || (now + ABSOLUTE_SESSION_TTL_MS));
  s.sessionId = id;
  return s;
}

function revokeUserSessions(username, exceptSessionId = null) {
  const targetLower = String(username || '').trim().toLowerCase();
  if (!targetLower) return 0;
  let removed = 0;
  for (const [id, active] of sessions) {
    if (exceptSessionId && id === exceptSessionId) continue;
    if (String(active.username || '').toLowerCase() === targetLower) {
      sessions.delete(id);
      removed += 1;
    }
  }
  return removed;
}

async function requireSession(req) {
  const session = getSession(req);
  if (!session) throw new HttpError(401, '请先登录');
  const data = await readUsers();
  const user = data.users.find(
    (candidate) => candidate.username.toLowerCase() === session.username.toLowerCase() && !candidate.disabled,
  );
  if (!user) {
    revokeUserSessions(session.username);
    throw new HttpError(401, '账户已停用或不存在，请重新登录');
  }
  session.username = user.username;
  session.role = user.role;
  session.isInitialAdmin = isInitialAdminUser(data, user);
  return session;
}

function requireAdmin(session) {
  if (!['admin', 'root'].includes(session.role)) {
    throw new HttpError(403, '此操作需要管理员权限');
  }
}

function requireConfigManager(session) {
  if (!['admin', 'manager', 'root'].includes(session.role)) {
    throw new HttpError(403, '此操作需要管理权限');
  }
}

function checkCsrf(req, session) {
  const supplied = String(req.headers['x-csrf-token'] || '');
  const expected = Buffer.from(session.csrf || '');
  const actual = Buffer.from(supplied);
  if (!supplied || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new HttpError(403, '安全校验失败，请刷新后重试');
  }
}

function createSession(user, usersData) {
  const now = Date.now();
  const id = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const session = {
    sessionId: id,
    username: user.username,
    role: user.role,
    isInitialAdmin: isInitialAdminUser(usersData, user),
    csrf,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
    absoluteExpiresAt: now + ABSOLUTE_SESSION_TTL_MS,
  };
  sessions.set(id, session);
  return { id, session, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

function destroySession(id) {
  if (id) sessions.delete(id);
}

function clientIp(req) {
  const peer = req?.socket?.remoteAddress || 'unknown';
  if (trustProxyEnabled() && isLoopbackAddress(peer)) {
    const forwarded = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim();
    if (forwarded) return forwarded.slice(0, 80);
  }
  return String(peer).slice(0, 80);
}

function capMapSize(map, max = MAX_RATE_BUCKETS) {
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function rateLimitChallenge(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  let bucket = challengeRateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    capMapSize(challengeRateBuckets);
    bucket = { count: 0, resetAt: now + CHALLENGE_WINDOW_MS };
    challengeRateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > CHALLENGE_MAX_PER_WINDOW) {
    throw new HttpError(429, '登录尝试过多，请稍后再试');
  }
}

function authRateKeys(ip, username = '') {
  const ipKey = `ip:${String(ip || 'unknown')}`;
  const userNorm = String(username || '').trim().toLowerCase();
  return userNorm ? [ipKey, `acct:${userNorm}`] : [ipKey];
}

function rateLimitLogin(ip, username = '') {
  const now = Date.now();
  const keys = authRateKeys(ip, username);
  for (const key of keys) {
    const entry = failedLogins.get(key);
    if (entry && entry.until > now) {
      throw new HttpError(429, '登录尝试过多，请稍后再试');
    }
  }
  return keys;
}

function recordLoginFailure(ip, keysOrEntry, username = '') {
  const now = Date.now();
  const keys = Array.isArray(keysOrEntry) ? keysOrEntry : authRateKeys(ip, username);
  for (const key of keys) {
    const entry = failedLogins.get(key) || { count: 0, until: 0 };
    entry.count += 1;
    if (entry.count >= 5) {
      entry.count = 0;
      entry.until = now + 15 * 60 * 1000;
    }
    if (!failedLogins.has(key)) capMapSize(failedLogins);
    failedLogins.set(key, entry);
  }
}

function clearLoginFailures(ip, username = '') {
  for (const key of authRateKeys(ip, username)) {
    failedLogins.delete(key);
  }
}

module.exports = {
  ABSOLUTE_SESSION_TTL_MS,
  sessions,
  trustProxyEnabled,
  isSecureRequest,
  buildSessionCookie,
  clientUser,
  isInitialAdminUser,
  enabledAdminCount,
  getSession,
  revokeUserSessions,
  requireSession,
  requireAdmin,
  requireConfigManager,
  checkCsrf,
  createSession,
  destroySession,
  clientIp,
  rateLimitChallenge,
  rateLimitLogin,
  recordLoginFailure,
  clearLoginFailures,
};
