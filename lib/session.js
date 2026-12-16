'use strict';
const crypto = require('node:crypto');
const { HttpError, parseCookies } = require('./http-util');
const { SESSION_TTL_MS } = require('./paths');
const { IDLE_CLEAR_MS, evaluateIdle, sanitizeReturnTo } = require('./idle-policy');
const { readUsers } = require('./store');
const { getInitialBoss } = require('../admin-identity');
const {
  normalizeRole,
  isBossRole,
  isMiddleRole,
  isManagerRole,
  scopeManagerUsernames,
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
  return {
    username: user.username,
    role: normalizeRole(user.role),
    supervisorUsername: normalizeRole(user.role) === 'manager'
      ? (user.supervisorUsername || null)
      : null,
    disabled: Boolean(user.disabled),
    createdAt: user.createdAt,
  };
}

function isInitialBossUser(data, user) {
  const initialBoss = getInitialBoss(data);
  return Boolean(
    initialBoss
    && user
    && initialBoss.id === user.id
    && normalizeRole(initialBoss.role) === 'boss'
    && !initialBoss.disabled,
  );
}

const isInitialAdminUser = isInitialBossUser;

function enabledBossCount(users) {
  return users.filter((user) => normalizeRole(user.role) === 'boss' && !user.disabled).length;
}

const enabledAdminCount = enabledBossCount;

function enrichSessionScope(session, data, user) {
  session.username = user.username;
  session.role = normalizeRole(user.role);
  session.supervisorUsername = session.role === 'manager'
    ? (user.supervisorUsername || null)
    : null;
  session.scopeManagerUsernames = scopeManagerUsernames(session, data?.users || []);
  session.isInitialBoss = isInitialBossUser(data, user);
  session.isInitialAdmin = session.isInitialBoss;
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

function getSession(req) {
  const id = parseCookies(req).panel_session;
  const s = id && sessions.get(id);
  const now = Date.now();
  if (!s || s.expiresAt < now || (s.absoluteExpiresAt && s.absoluteExpiresAt < now)) {
    if (id) sessions.delete(id);
    return null;
  }
  // Idle policy: >10 min without activity logs out (page remembered),
  // >30 min clears the remembered page too. Activity = authenticated API
  // requests; the frontend only pings on real user interaction, and there is
  // no automatic polling that would keep the idle timer alive.
  const idleState = evaluateIdle(s.lastActivityAt || s.createdAt, now);
  if (idleState !== 'active') {
    sessions.delete(id);
    if (req) {
      req.idleInfo = {
        code: idleState === 'logout' ? 'idle_logout' : 'idle_cleared',
        returnTo: idleState === 'logout' ? sanitizeReturnTo(s.lastPage) : null,
      };
    }
    return null;
  }
  s.lastActivityAt = now;
  const page = pageFromReferer(req);
  if (page) s.lastPage = page;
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
  if (!session) {
    const idle = req?.idleInfo;
    const err = new HttpError(401, idle?.code === 'idle_cleared'
      ? '长时间未操作，登录会话已清除，请重新登录'
      : idle?.code === 'idle_logout'
        ? '超过 10 分钟未操作，已自动退出登录'
        : '请先登录');
    if (idle) { err.code = idle.code; err.returnTo = idle.returnTo; }
    throw err;
  }
  const data = await readUsers();
  const user = data.users.find(
    (candidate) => candidate.username.toLowerCase() === session.username.toLowerCase() && !candidate.disabled,
  );
  if (!user) {
    revokeUserSessions(session.username);
    throw new HttpError(401, '账户已停用或不存在，请重新登录');
  }
  return enrichSessionScope(session, data, user);
}

function requireBoss(session) {
  if (!isBossRole(session?.role)) {
    throw new HttpError(403, '此操作需要 BOSS 权限');
  }
}

const requireAdmin = requireBoss;

function requireAccountManager(session) {
  if (!isBossRole(session?.role) && !isMiddleRole(session?.role)) {
    throw new HttpError(403, '此操作需要 BOSS 或中层权限');
  }
}

function requireDailyRole(session) {
  if (!isBossRole(session?.role) && !isMiddleRole(session?.role) && !isManagerRole(session?.role)) {
    throw new HttpError(403, '当前账户无权执行此操作');
  }
}

// Historical name: all daily roles may use scoped operational endpoints.
// Global configuration endpoints must use requireBoss instead.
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
    username: user.username,
    role: normalizeRole(user.role),
    supervisorUsername: null,
    scopeManagerUsernames: [],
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
  return { id, session, maxAge: Math.floor(IDLE_CLEAR_MS / 1000) };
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
  isInitialBossUser,
  isInitialAdminUser,
  enabledBossCount,
  enabledAdminCount,
  enrichSessionScope,
  getSession,
  revokeUserSessions,
  requireSession,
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
