'use strict';
const crypto = require('node:crypto');
const { HttpError, parseCookies } = require('./http-util');
const { SESSION_TTL_MS } = require('./paths');
const { evaluateIdle, idleThresholds, sanitizeReturnTo } = require('./idle-policy');
const { readUsers, getIdleLogoutMinutesSync } = require('./store');
const { getInitialFounder } = require('../admin-identity');
const {
  normalizeRole,
  isFounderRole,
  isManagerRole,
  isOperatorRole,
  scopeOperatorUsernames,
} = require('./access-policy');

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
  const role = normalizeRole(user.role);
  return {
    id: user.id || user.userId || null,
    userId: user.id || user.userId || null,
    username: user.username,
    role,
    supervisorId: role === 'operator' ? (user.supervisorId || null) : null,
    supervisorUsername: role === 'operator'
      ? (user.supervisorUsername || null)
      : null,
    disabled: Boolean(user.disabled),
    mustChangePassword: Boolean(user.mustChangePassword),
    createdAt: user.createdAt,
  };
}

function isInitialFounderUser(data, user) {
  const initialFounder = getInitialFounder(data);
  return Boolean(
    initialFounder
    && user
    && initialFounder.id === user.id
    && normalizeRole(initialFounder.role) === 'founder'
    && !initialFounder.disabled,
  );
}

const isInitialBossUser = isInitialFounderUser;
const isInitialAdminUser = isInitialFounderUser;

function enabledFounderCount(users) {
  return users.filter((user) => normalizeRole(user.role) === 'founder' && !user.disabled).length;
}

const enabledBossCount = enabledFounderCount;
const enabledAdminCount = enabledFounderCount;

function enrichSessionScope(session, data, user) {
  session.userId = user.id;
  session.username = user.username;
  session.role = normalizeRole(user.role);
  session.supervisorId = session.role === 'operator' ? (user.supervisorId || null) : null;
  session.supervisorUsername = session.role === 'operator'
    ? (user.supervisorUsername || null)
    : null;
  const scopeOps = scopeOperatorUsernames(session, data?.users || []);
  session.scopeOperatorUsernames = scopeOps;
  session.scopeManagerUsernames = scopeOps;
  session.mustChangePassword = Boolean(user.mustChangePassword);
  session.isInitialFounder = isInitialFounderUser(data, user);
  session.isInitialBoss = session.isInitialFounder;
  session.isInitialAdmin = session.isInitialFounder;
  return session;
}

function pageFromReferer(req) {
  try {
    const referer = String(req?.headers?.referer || req?.headers?.referrer || '');
    if (!referer) return null;
    return sanitizeReturnTo(new URL(referer).pathname);
  } catch {
    return null;
  }
}

function getSession(req, { passive = false } = {}) {
  const id = parseCookies(req).panel_session;
  const s = id && sessions.get(id);
  const now = Date.now();
  if (!s || s.expiresAt < now || (s.absoluteExpiresAt && s.absoluteExpiresAt < now)) {
    if (id) sessions.delete(id);
    return null;
  }
  const idleLogoutMinutes = getIdleLogoutMinutesSync();
  const idleState = evaluateIdle(s.lastActivityAt || s.createdAt, now, idleLogoutMinutes);
  if (idleState !== 'active') {
    sessions.delete(id);
    if (req) {
      req.idleInfo = {
        code: idleState === 'logout' ? 'idle_logout' : 'idle_cleared',
        returnTo: idleState === 'logout' ? sanitizeReturnTo(s.lastPage) : null,
        idleLogoutMinutes,
      };
    }
    return null;
  }
  if (passive) return s;
  s.lastActivityAt = now;
  const page = pageFromReferer(req);
  if (page) s.lastPage = page;
  s.expiresAt = Math.min(now + SESSION_TTL_MS, s.absoluteExpiresAt || (now + ABSOLUTE_SESSION_TTL_MS));
  s.sessionId = id;
  return s;
}

function revokeUserSessions(userIdOrUsername, exceptSessionId = null) {
  const raw = String(userIdOrUsername || '').trim();
  const targetLower = raw.toLowerCase();
  if (!targetLower) return 0;
  let removed = 0;
  for (const [id, active] of sessions) {
    if (exceptSessionId && id === exceptSessionId) continue;
    if ((active.userId && active.userId === raw) || String(active.username || '').toLowerCase() === targetLower) {
      sessions.delete(id);
      removed += 1;
    }
  }
  return removed;
}

function syncSessionUsername(userId, newUsername) {
  if (!userId || !newUsername) return 0;
  let updated = 0;
  for (const active of sessions.values()) {
    if (active.userId === userId) {
      active.username = newUsername;
      updated += 1;
    }
  }
  return updated;
}

async function requireSession(req, options = {}) {
  const session = getSession(req, options);
  if (!session) {
    const idle = req?.idleInfo;
    const err = new HttpError(401, idle?.code === 'idle_cleared'
      ? '长时间未操作，登录会话已清除，请重新登录'
      : idle?.code === 'idle_logout'
        ? `超过 ${idle.idleLogoutMinutes || 50} 分钟未操作，已自动退出登录`
        : '请先登录');
    if (idle) { err.code = idle.code; err.returnTo = idle.returnTo; }
    throw err;
  }
  const data = await readUsers();
  const user = data.users.find(
    (candidate) => (
      (session.userId ? candidate.id === session.userId : candidate.username.toLowerCase() === session.username.toLowerCase())
      && !candidate.disabled
    ),
  );
  if (!user) {
    revokeUserSessions(session.userId || session.username);
    throw new HttpError(401, '账户已停用或不存在，请重新登录');
  }
  enrichSessionScope(session, data, user);
  if (!options.allowMustChangePassword && session.mustChangePassword) {
    const err = new HttpError(403, '首次登录或密码被重置后，必须先修改临时密码');
    err.code = 'must_change_password';
    throw err;
  }
  return session;
}

function requireFounder(session) {
  if (!isFounderRole(session?.role)) {
    throw new HttpError(403, '此操作需要 Founder 权限');
  }
}

const requireBoss = requireFounder;
const requireAdmin = requireFounder;

function requireAccountManager(session) {
  if (!isFounderRole(session?.role) && !isManagerRole(session?.role)) {
    throw new HttpError(403, '此操作需要 Founder 或 Manager 权限');
  }
}

function requireDailyRole(session) {
  if (!isFounderRole(session?.role) && !isManagerRole(session?.role) && !isOperatorRole(session?.role)) {
    throw new HttpError(403, '当前账户无权执行此操作');
  }
}

const requireConfigManager = requireDailyRole;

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
    userId: user.id,
    username: user.username,
    role: normalizeRole(user.role),
    supervisorId: null,
    supervisorUsername: null,
    scopeOperatorUsernames: [],
    scopeManagerUsernames: [],
    mustChangePassword: Boolean(user.mustChangePassword),
    isInitialFounder: false,
    isInitialBoss: false,
    isInitialAdmin: false,
    csrf,
    createdAt: now,
    lastActivityAt: now,
    lastPage: null,
    expiresAt: now + SESSION_TTL_MS,
    absoluteExpiresAt: now + ABSOLUTE_SESSION_TTL_MS,
  };
  enrichSessionScope(session, usersData, user);
  sessions.set(id, session);
  return { id, session, maxAge: Math.floor(idleThresholds(getIdleLogoutMinutesSync()).clearMs / 1000) };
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
  isInitialFounderUser,
  isInitialBossUser,
  isInitialAdminUser,
  enabledFounderCount,
  enabledBossCount,
  enabledAdminCount,
  enrichSessionScope,
  getSession,
  revokeUserSessions,
  syncSessionUsername,
  requireSession,
  requireFounder,
  requireBoss,
  requireAdmin,
  requireAccountManager,
  requireDailyRole,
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
