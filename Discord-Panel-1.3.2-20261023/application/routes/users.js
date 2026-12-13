'use strict';
const { HttpError, json, readBody, safeDecodeURIComponent } = require('../lib/http-util');
const { readUsers } = require('../lib/store');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const {
  DAILY_ROLES,
  normalizeRole,
  isBossRole,
  isMiddleRole,
  canSeeUserAccount,
  canManageUserAccount,
  validateSupervisor,
  usernameKey,
} = require('../lib/access-policy');
const {
  clientUser,
  enabledBossCount,
  revokeUserSessions,
  requireSession,
  requireAccountManager,
  checkCsrf,
  clientIp,
} = require('../lib/session');

function visibleDailyUsers(session, users) {
  return users.filter((user) => canSeeUserAccount(session, user, users));
}

function assertCanCreate(session, role, supervisorUsername, users) {
  if (!DAILY_ROLES.includes(role)) throw new HttpError(400, '角色无效');
  if (isBossRole(session.role)) return;
  if (!isMiddleRole(session.role)) {
    throw new HttpError(403, '管理者不能创建账号');
  }
  if (role !== 'manager') {
    throw new HttpError(403, '中层只能创建自己下属的管理者账号');
  }
  if (usernameKey(supervisorUsername) !== usernameKey(session.username)) {
    throw new HttpError(403, '中层创建的管理者必须挂在自己名下');
  }
}

async function routeUsers(method, pathname, req, res) {
  if (!pathname.startsWith('/api/users')) return false;

  const session = await requireSession(req);
  requireAccountManager(session);
  const ip = clientIp(req);

  if (method === 'GET' && pathname === '/api/users') {
    const data = await readUsers();
    return json(res, 200, {
      users: visibleDailyUsers(session, data.users).map(clientUser),
      middleManagers: isBossRole(session.role)
        ? data.users
          .filter((user) => normalizeRole(user.role) === 'middle' && !user.disabled && !user.hidden)
          .map(clientUser)
        : [clientUser(data.users.find(
          (user) => usernameKey(user.username) === usernameKey(session.username),
        ) || session)],
    });
  }

  if (method === 'POST' && pathname === '/api/users') {
    checkCsrf(req, session);
    const body = await readBody(req, 16 * 1024);
    const username = String(body.username || '').trim();
    const role = String(body.role || '');
    const loginSalt = String(body.loginSalt || '').trim();
    const loginVerifier = String(body.loginVerifier || '').trim();
    if (!DAILY_ROLES.includes(role)) throw new HttpError(400, '角色无效');
    if (!/^[A-Za-z0-9_.@-]{2,64}$/.test(username) || username.toLowerCase() === 'root') {
      throw new HttpError(400, '用户名需为 2–64 位字母、数字或 . _ @ -');
    }
    const matCheck = security.validateLoginMaterial(loginSalt, loginVerifier);
    if (!matCheck.ok) throw new HttpError(400, matCheck.error);

    const data = await readUsers();
    if (data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new HttpError(409, '此用户名已存在');
    }
    let supervisorUsername = body.supervisorUsername ?? body.middleUsername ?? null;
    if (isMiddleRole(session.role) && role === 'manager' && !supervisorUsername) {
      supervisorUsername = session.username;
    }
    const supervisorCheck = validateSupervisor(data.users, role, supervisorUsername);
    if (!supervisorCheck.ok) throw new HttpError(400, supervisorCheck.error);
    supervisorUsername = supervisorCheck.supervisorUsername;
    assertCanCreate(session, role, supervisorUsername, data.users);

    const created = accounts.createUser({
      username,
      role,
      supervisorUsername,
      passwordHash: '',
      loginSalt,
      loginVerifier,
      disabled: false,
      hidden: false,
    });
    accounts.recordPasswordHistory(created.id, username, loginVerifier, 'create', loginSalt);
    accounts.audit({
      actor: session.username,
      action: 'user.create',
      target: username,
      ip,
      detail: { role, supervisorUsername },
    });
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
      if (body.role !== undefined && !DAILY_ROLES.includes(body.role)) {
        throw new HttpError(400, '角色无效');
      }
      const data = await readUsers();
      const user = data.users.find(
        (u) => u.username.toLowerCase() === username.toLowerCase() && !u.hidden && normalizeRole(u.role) !== 'root',
      );
      if (!user || !canSeeUserAccount(session, user, data.users)) {
        throw new HttpError(404, '未找到该用户');
      }
      if (!canManageUserAccount(session, user, data.users)) {
        throw new HttpError(403, '无权管理该账号');
      }

      const nextRole = body.role !== undefined ? body.role : normalizeRole(user.role);
      let supervisorUsername = body.supervisorUsername !== undefined
        ? body.supervisorUsername
        : (body.middleUsername !== undefined ? body.middleUsername : user.supervisorUsername);
      if (nextRole !== 'manager') supervisorUsername = null;
      if (isMiddleRole(session.role)) {
        if (nextRole !== 'manager') {
          throw new HttpError(403, '中层不能把下属管理者提升为中层或 BOSS');
        }
        if (usernameKey(supervisorUsername) !== usernameKey(session.username)) {
          throw new HttpError(403, '中层不能把管理者改挂到其他中层名下');
        }
      }
      const supervisorChanged = usernameKey(supervisorUsername) !== usernameKey(user.supervisorUsername)
        || nextRole !== normalizeRole(user.role);
      if (supervisorChanged) {
        const supervisorCheck = validateSupervisor(data.users, nextRole, supervisorUsername);
        if (!supervisorCheck.ok) throw new HttpError(400, supervisorCheck.error);
        supervisorUsername = supervisorCheck.supervisorUsername;
      } else {
        supervisorUsername = nextRole === 'manager' ? (user.supervisorUsername || null) : null;
      }

      const isSelf = usernameKey(user.username) === usernameKey(session.username);
      if (isSelf && body.disabled === true) {
        throw new HttpError(400, '不能停用当前登录账号');
      }
      const initialBossId = data.initialBossId || data.initialAdminId;
      const removesBoss = normalizeRole(user.role) === 'boss'
        && !user.disabled
        && (body.disabled === true || nextRole !== 'boss');
      if (removesBoss && enabledBossCount(data.users) <= 1) {
        throw new HttpError(400, '不能停用或降级最后一个可用 BOSS');
      }
      if (user.id === initialBossId && (body.disabled === true || nextRole !== 'boss')) {
        throw new HttpError(400, '不能停用或降级初始 BOSS');
      }

      const patch = {};
      if (body.disabled !== undefined) patch.disabled = Boolean(body.disabled);
      if (body.role !== undefined) patch.role = nextRole;
      if (body.supervisorUsername !== undefined || body.middleUsername !== undefined || body.role !== undefined) {
        patch.supervisorUsername = supervisorUsername;
      }
      const resetPassword = Boolean(body.loginVerifier);

      // SEC-08: Apply both password reset and role/disabled updates without dropping fields.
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
      // If a middle leaves the middle layer, their managers become
      // unassigned (BOSS-only) instead of pointing at a non-middle account.
      if (normalizeRole(user.role) === 'middle' && nextRole !== 'middle') {
        accounts.clearSupervisorForSubordinates(user.username);
      }

      const updated = accounts.getUser(user.username);
      const roleChanged = nextRole !== normalizeRole(user.role);
      const supervisorActuallyChanged = usernameKey(updated.supervisorUsername) !== usernameKey(user.supervisorUsername);
      if (updated.disabled || resetPassword || roleChanged || supervisorActuallyChanged) {
        revokeUserSessions(updated.username);
      }
      const changes = [];
      if (roleChanged) changes.push({ field: 'role', from: normalizeRole(user.role), to: nextRole });
      if (supervisorActuallyChanged) {
        changes.push({
          field: 'supervisorUsername',
          from: user.supervisorUsername || null,
          to: updated.supervisorUsername || null,
        });
      }
      if (body.disabled !== undefined && Boolean(body.disabled) !== user.disabled) {
        changes.push({ field: 'disabled', to: Boolean(body.disabled) });
      }
      if (resetPassword) changes.push({ field: 'password' });
      accounts.audit({
        actor: session.username,
        action: 'user.update',
        target: updated.username,
        ip,
        detail: { changes },
      });
      return json(res, 200, { ok: true, user: clientUser(updated) });
    }

    if (method === 'DELETE') {
      checkCsrf(req, session);
      const data = await readUsers();
      const user = data.users.find(
        (u) => u.username.toLowerCase() === username.toLowerCase() && !u.hidden && normalizeRole(u.role) !== 'root',
      );
      if (!user || !canSeeUserAccount(session, user, data.users)) {
        throw new HttpError(404, '未找到该用户');
      }
      if (!canManageUserAccount(session, user, data.users)) {
        throw new HttpError(403, '无权管理该账号');
      }
      if (usernameKey(user.username) === usernameKey(session.username)) {
        throw new HttpError(400, '不能删除当前登录账号');
      }
      const initialBossId = data.initialBossId || data.initialAdminId;
      if (user.id === initialBossId) {
        throw new HttpError(400, '不能删除初始 BOSS');
      }
      if (normalizeRole(user.role) === 'boss' && !user.disabled && enabledBossCount(data.users) <= 1) {
        throw new HttpError(400, '不能删除最后一个可用 BOSS');
      }
      if (normalizeRole(user.role) === 'middle') {
        accounts.clearSupervisorForSubordinates(user.username);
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
