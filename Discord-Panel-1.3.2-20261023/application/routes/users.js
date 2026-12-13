'use strict';
const { HttpError, json, readBody, safeDecodeURIComponent } = require('../lib/http-util');
const { readUsers } = require('../lib/store');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const {
  clientUser,
  enabledAdminCount,
  revokeUserSessions,
  requireSession,
  requireAdmin,
  checkCsrf,
  clientIp,
} = require('../lib/session');

const ROLE_VALUES = ['operator', 'manager', 'admin'];

async function routeUsers(method, pathname, req, res) {
  if (!pathname.startsWith('/api/users')) return false;

  const session = await requireSession(req);
  requireAdmin(session);
  const ip = clientIp(req);

  if (method === 'GET' && pathname === '/api/users') {
    const users = await readUsers();
    return json(res, 200, {
      users: users.users.filter((u) => !u.hidden && u.role !== 'root').map(clientUser),
    });
  }

  if (method === 'POST' && pathname === '/api/users') {
    checkCsrf(req, session);
    const body = await readBody(req, 16 * 1024);
    const username = String(body.username || '').trim();
    const role = String(body.role || '');
    const loginSalt = String(body.loginSalt || '').trim();
    const loginVerifier = String(body.loginVerifier || '').trim();
    if (!ROLE_VALUES.includes(role)) throw new HttpError(400, '角色无效');
    if (!/^[A-Za-z0-9_.@-]{2,64}$/.test(username)) {
      throw new HttpError(400, '用户名需为 2–64 位字母、数字或 . _ @ -');
    }
    const matCheck = security.validateLoginMaterial(loginSalt, loginVerifier);
    if (!matCheck.ok) {
      throw new HttpError(400, matCheck.error);
    }
    const data = await readUsers();
    if (data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new HttpError(409, '此用户名已存在');
    }
    const created = accounts.createUser({
      username,
      role,
      passwordHash: '',
      loginSalt,
      loginVerifier,
      disabled: false,
      hidden: false,
    });
    accounts.recordPasswordHistory(created.id, username, loginVerifier, 'create', loginSalt);
    accounts.audit({ actor: session.username, action: 'user.create', target: username, ip, detail: { role } });
    return json(res, 201, { ok: true, user: clientUser(created) });
  }

  if (pathname.startsWith('/api/users/')) {
    const username = safeDecodeURIComponent(pathname.slice('/api/users/'.length));
    if (!username || username.toLowerCase() === 'root') {
      throw new HttpError(404, '未找到该用户');
    }

    if (method === 'PATCH') {
      checkCsrf(req, session);
      const body = await readBody(req, 16 * 1024);
      if (body.role !== undefined && !ROLE_VALUES.includes(body.role)) {
        throw new HttpError(400, '角色无效');
      }
      const data = await readUsers();
      const user = data.users.find(
        (u) => u.username.toLowerCase() === username.toLowerCase() && !u.hidden && u.role !== 'root',
      );
      if (!user) throw new HttpError(404, '未找到该用户');
      if (user.username.toLowerCase() === session.username.toLowerCase() && body.disabled === true) {
        throw new HttpError(400, '不能停用当前登录账号');
      }
      const removesLastAdmin = user.role === 'admin'
        && !user.disabled
        && (body.disabled === true || (body.role !== undefined && body.role !== 'admin'));
      if (removesLastAdmin && enabledAdminCount(data.users) <= 1) {
        throw new HttpError(400, '不能停用或降级最后一个可用管理员');
      }

      const patch = {};
      if (body.disabled !== undefined) patch.disabled = Boolean(body.disabled);
      if (body.role !== undefined) patch.role = body.role;
      const resetPassword = Boolean(body.loginVerifier);

      // SEC-08: Apply both password reset and role/disabled updates without dropping fields
      if (resetPassword) {
        try {
          await security.setCredentials({
            username: user.username,
            loginSalt: body.loginSalt,
            loginVerifier: body.loginVerifier,
            action: 'admin-reset',
            actor: session.username,
          });
        } catch (error) {
          throw new HttpError(error.status || 400, error.message);
        }
      }
      if (Object.keys(patch).length) {
        accounts.updateUser(user.username, patch);
      }

      const updated = accounts.getUser(user.username);
      if (updated.disabled || resetPassword || (body.role !== undefined && body.role !== user.role)) {
        revokeUserSessions(updated.username);
      }
      const changes = [];
      if (body.role !== undefined && body.role !== user.role) changes.push({ field: 'role', from: user.role, to: body.role });
      if (body.disabled !== undefined && Boolean(body.disabled) !== user.disabled) changes.push({ field: 'disabled', to: Boolean(body.disabled) });
      if (resetPassword) changes.push({ field: 'password' });
      accounts.audit({ actor: session.username, action: 'user.update', target: updated.username, ip, detail: { changes } });
      return json(res, 200, { ok: true, user: clientUser(updated) });
    }

    if (method === 'DELETE') {
      checkCsrf(req, session);
      const data = await readUsers();
      const user = data.users.find(
        (u) => u.username.toLowerCase() === username.toLowerCase() && !u.hidden && u.role !== 'root',
      );
      if (!user) throw new HttpError(404, '未找到该用户');
      if (user.username.toLowerCase() === session.username.toLowerCase()) {
        throw new HttpError(400, '不能删除当前登录账号');
      }
      if (user.role === 'admin' && !user.disabled && enabledAdminCount(data.users) <= 1) {
        throw new HttpError(400, '不能删除最后一个可用管理员');
      }
      accounts.deleteUser(user.username);
      revokeUserSessions(user.username);
      accounts.audit({ actor: session.username, action: 'user.delete', target: user.username, ip });
      return json(res, 200, { ok: true, deleted: user.username });
    }
  }

  return false;
}

module.exports = { routeUsers };
