'use strict';
const { HttpError, json, readBody } = require('../lib/http-util');
const { readUsers } = require('../lib/store');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const {
  clientUser,
  enabledAdminCount,
  requireSession,
  requireAdmin,
  checkCsrf,
  clientIp,
  sessions,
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
    if (!loginSalt || !loginVerifier) {
      throw new HttpError(400, '缺少登录证明材料');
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
    accounts.recordPasswordHistory(created.id, username, loginVerifier, 'create');
    accounts.audit({ actor: session.username, action: 'user.create', target: username, ip, detail: { role } });
    return json(res, 201, { ok: true, user: clientUser(created) });
  }

  if (pathname.startsWith('/api/users/')) {
    const username = decodeURIComponent(pathname.slice('/api/users/'.length));
    if (username.toLowerCase() === 'root') throw new HttpError(404, '未找到该用户');

    if (method === 'PATCH') {
      checkCsrf(req, session);
      const body = await readBody(req, 16 * 1024);
      if (body.role !== undefined && !ROLE_VALUES.includes(body.role)) {
        throw new HttpError(400, '角色无效');
      }
      const data = await readUsers();
      const user = data.users.find((u) => u.username === username && !u.hidden && u.role !== 'root');
      if (!user) throw new HttpError(404, '未找到该用户');
      if (username === session.username && body.disabled === true) {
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

      if (body.loginVerifier) {
        try {
          await security.setCredentials({
            username,
            loginSalt: body.loginSalt,
            loginVerifier: body.loginVerifier,
            action: 'admin-reset',
            actor: session.username,
          });
        } catch (error) {
          throw new HttpError(error.status || 400, error.message);
        }
      } else if (Object.keys(patch).length) {
        accounts.updateUser(username, patch);
      }

      const updated = accounts.getUser(username);
      if (updated.disabled || body.password !== undefined || body.role !== undefined) {
        for (const [id, s] of sessions) {
          if (s.username === username) sessions.delete(id);
        }
      }
      const changes = [];
      if (body.role !== undefined && body.role !== user.role) changes.push({ field: 'role', from: user.role, to: body.role });
      if (body.disabled !== undefined && Boolean(body.disabled) !== user.disabled) changes.push({ field: 'disabled', to: Boolean(body.disabled) });
      if (body.password !== undefined) changes.push({ field: 'password' });
      accounts.audit({ actor: session.username, action: 'user.update', target: username, ip, detail: { changes } });
      return json(res, 200, { ok: true, user: clientUser(updated) });
    }

    if (method === 'DELETE') {
      checkCsrf(req, session);
      const data = await readUsers();
      const index = data.users.findIndex((u) => u.username === username && !u.hidden && u.role !== 'root');
      if (index < 0) throw new HttpError(404, '未找到该用户');
      const user = data.users[index];
      if (username === session.username) throw new HttpError(400, '不能删除当前登录账号');
      if (user.role === 'admin' && !user.disabled && enabledAdminCount(data.users) <= 1) {
        throw new HttpError(400, '不能删除最后一个可用管理员');
      }
      accounts.deleteUser(username);
      for (const [id, s] of sessions) if (s.username === username) sessions.delete(id);
      accounts.audit({ actor: session.username, action: 'user.delete', target: username, ip });
      return json(res, 200, { ok: true, deleted: username });
    }
  }

  return false;
}

module.exports = { routeUsers };
