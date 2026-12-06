'use strict';
const crypto = require('node:crypto');
const { HttpError, parseCookies } = require('./http-util');
const { SESSION_TTL_MS } = require('./paths');
const { readUsers } = require('./store');
const { checkPassword } = require('./password');
const { getInitialAdmin } = require('../admin-identity');

const sessions = new Map();
const failedLogins = new Map();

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
  return Boolean(initialAdmin && initialAdmin === user && initialAdmin.role === 'admin' && !initialAdmin.disabled);
}

function enabledAdminCount(users) {
  return users.filter((user) => user.role === 'admin' && !user.disabled).length;
}

function getSession(req) {
  const id = parseCookies(req).panel_session;
  const s = id && sessions.get(id);
  if (!s || s.expiresAt < Date.now()) {
    if (id) sessions.delete(id);
    return null;
  }
  s.expiresAt = Date.now() + SESSION_TTL_MS;
  return s;
}

async function requireSession(req) {
  const session = getSession(req);
  if (!session) throw new HttpError(401, '请先登录');
  const data = await readUsers();
  const user = data.users.find((candidate) => candidate.username === session.username && !candidate.disabled);
  if (!user) {
    for (const [id, active] of sessions) if (active.username === session.username) sessions.delete(id);
    throw new HttpError(401, '账户已停用或不存在，请重新登录');
  }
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
  const id = crypto.randomBytes(32).toString('base64url');
  const csrf = crypto.randomBytes(24).toString('base64url');
  const session = {
    username: user.username,
    role: user.role,
    isInitialAdmin: isInitialAdminUser(usersData, user),
    csrf,
    expiresAt: Date.now() + SESSION_TTL_MS,
  };
  sessions.set(id, session);
  return { id, session, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

function destroySession(id) {
  if (id) sessions.delete(id);
}

function clientIp(req) {
  const peer = req.socket.remoteAddress || 'unknown';
  const isLoopbackProxy = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  return isLoopbackProxy ? String(req.headers['x-real-ip'] || peer).slice(0, 80) : peer;
}

function rateLimitLogin(ip) {
  const entry = failedLogins.get(ip) || { count: 0, until: 0 };
  if (entry.until > Date.now()) throw new HttpError(429, '登录尝试过多，请稍后再试');
  return entry;
}

function recordLoginFailure(ip, entry) {
  entry.count += 1;
  if (entry.count >= 5) {
    entry.count = 0;
    entry.until = Date.now() + 15 * 60 * 1000;
  }
  failedLogins.set(ip, entry);
}

function clearLoginFailures(ip) {
  failedLogins.delete(ip);
}

module.exports = {
  sessions,
  clientUser,
  isInitialAdminUser,
  enabledAdminCount,
  getSession,
  requireSession,
  requireAdmin,
  requireConfigManager,
  checkCsrf,
  createSession,
  destroySession,
  clientIp,
  rateLimitLogin,
  recordLoginFailure,
  clearLoginFailures,
  checkPassword,
};
