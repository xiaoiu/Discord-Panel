'use strict';
const { HttpError, json, readBody, safeDecodeURIComponent } = require('../lib/http-util');
const { readUsers } = require('../lib/store');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const { renameAccountUsername } = require('../lib/user-rename');
const {
  DAILY_ROLES,
  normalizeRole,
  isFounderRole,
  isManagerRole,
  canSeeUserAccount,
  canManageUserAccount,
  canRenameUserAccount,
  validateSupervisor,
  usernameKey,
} = require('../lib/access-policy');
const {
  clientUser,
  enabledFounderCount,
  revokeUserSessions,
  requireSession,
  requireAccountManager,
  checkCsrf,
  clientIp,
} = require('../lib/session');

function visibleDailyUsers(session, users) {
  return users.filter((user) => canSeeUserAccount(session, user, users));
}

function assertCanCreate(session, role, supervisorUsername) {
  if (!DAILY_ROLES.includes(role)) throw new HttpError(400, '角色无效');
  if (isFounderRole(session.role)) return;
  if (!isManagerRole(session.role)) {
    throw new HttpError(403, 'Operator 不能创建账号');
  }
  if (role !== 'operator') {
    throw new HttpError(403, 'Manager 只能创建自己下属的 Operator 账号');
  }
  if (usernameKey(supervisorUsername) !== usernameKey(session.username)) {
    throw new HttpError(403, 'Manager 创建的 Operator 必须挂在自己名下');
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
      hasFounder: accounts.hasFounderAccount(),
      middleManagers: isFounderRole(session.role)
        ? data.users
          .filter((user) => normalizeRole(user.role) === 'manager' && !user.disabled && !user.hidden)
          .map(clientUser)
        : [clientUser(data.users.find(
          (user) => user.id === session.userId || usernameKey(user.username) === usernameKey(session.username),
        ) || session)],
    });
  }

  if (method === 'POST' && pathname === '/api/users') {
    checkCsrf(req, session);
    const body = await readBody(req, 16 * 1024);
    const username = typeof body.username === 'string' ? body.username : '';
    const role = String(body.role || '');
    const loginSalt = String(body.loginSalt || '').trim();
    const loginVerifier = String(body.loginVerifier || '').trim();
    if (!DAILY_ROLES.includes(role)) throw new HttpError(400, '角色无效');
    if (!/^[A-Za-z0-9]{2,64}$/.test(username) || username.toLowerCase() === 'root') {
      throw new HttpError(400, '用户名仅限 2–64 位英文字母或数字，不能使用 root');
    }
    const matCheck = security.validateLoginMaterial(loginSalt, loginVerifier);
    if (!matCheck.ok) throw new HttpError(400, matCheck.error);

    const data = await readUsers();
    let supervisorUsername = body.supervisorUsername ?? body.middleUsername ?? null;
    if (isManagerRole(session.role) && role === 'operator' && !supervisorUsername) {
      supervisorUsername = session.username;
    }
    const supervisorCheck = validateSupervisor(data.users, role, supervisorUsername);
    if (!supervisorCheck.ok) throw new HttpError(400, supervisorCheck.error);
    supervisorUsername = supervisorCheck.supervisorUsername;
    assertCanCreate(session, role, supervisorUsername);
    if (role === 'founder' && accounts.hasFounderAccount()) {
      throw new HttpError(409, '系统中只能存在一个 Founder 账号');
    }
    if (data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
      throw new HttpError(409, '此用户名已存在');
    }

    const created = accounts.createUser({
      username,
      role,
      supervisorUsername,
      supervisorId: supervisorCheck.supervisorId || null,
      passwordHash: '',
      loginSalt,
      loginVerifier,
      disabled: false,
      hidden: false,
      mustChangePassword: true,
    });
    accounts.recordPasswordHistory(created.id, username, loginVerifier, 'create', loginSalt);
    accounts.audit({
      actor: session.username,
      action: 'user.create',
      target: username,
      ip,
      detail: { userId: created.id, role, supervisorUsername, mustChangePassword: true },
    });
    return json(res, 201, { ok: true, user: clientUser(created) });
  }

  if (pathname.startsWith('/api/users/')) {
    const identifier = safeDecodeURIComponent(pathname.slice('/api/users/'.length));
    if (!identifier || identifier.toLowerCase() === 'root') {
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
        (u) => (u.id === identifier || u.username.toLowerCase() === identifier.toLowerCase())
          && !u.hidden && normalizeRole(u.role) !== 'root',
      );
      if (!user || !canSeeUserAccount(session, user, data.users)) {
        throw new HttpError(404, '未找到该用户');
      }

      const wantsRename = body.username !== undefined && body.username !== user.username;
      const wantsOtherChanges = body.role !== undefined
        || body.disabled !== undefined
        || body.supervisorUsername !== undefined
        || body.middleUsername !== undefined
        || Boolean(body.loginVerifier);

      if (wantsRename && !canRenameUserAccount(session, user, data.users)) {
        throw new HttpError(403, '无权修改该账号的用户名');
      }
      if (wantsOtherChanges && !canManageUserAccount(session, user, data.users)) {
        throw new HttpError(403, '无权管理该账号');
      }

      const nextRole = body.role !== undefined ? body.role : normalizeRole(user.role);
      let supervisorUsername = body.supervisorUsername !== undefined
        ? body.supervisorUsername
        : (body.middleUsername !== undefined ? body.middleUsername : user.supervisorUsername);
      let supervisorId = user.supervisorId || null;
      if (nextRole !== 'operator') {
        supervisorUsername = null;
        supervisorId = null;
      }
      if (isManagerRole(session.role) && wantsOtherChanges) {
        if (nextRole !== 'operator') {
          throw new HttpError(403, 'Manager 不能把下属 Operator 提升为 Manager 或 Founder');
        }
        if (usernameKey(supervisorUsername) !== usernameKey(session.username)) {
          throw new HttpError(403, 'Manager 不能把 Operator 改挂到其他 Manager 名下');
        }
      }
      if (nextRole === 'founder' && normalizeRole(user.role) !== 'founder' && accounts.hasFounderAccount(user.id)) {
        throw new HttpError(409, '系统中只能存在一个 Founder 账号');
      }
      const supervisorChanged = usernameKey(supervisorUsername) !== usernameKey(user.supervisorUsername)
        || nextRole !== normalizeRole(user.role);
      if (supervisorChanged) {
        const supervisorCheck = validateSupervisor(data.users, nextRole, supervisorUsername);
        if (!supervisorCheck.ok) throw new HttpError(400, supervisorCheck.error);
        supervisorUsername = supervisorCheck.supervisorUsername;
        supervisorId = supervisorCheck.supervisorId || null;
      } else {
        supervisorUsername = nextRole === 'operator' ? (user.supervisorUsername || null) : null;
        supervisorId = nextRole === 'operator' ? (user.supervisorId || null) : null;
      }

      const isSelf = user.id === session.userId || usernameKey(user.username) === usernameKey(session.username);
      if (isSelf && body.disabled === true) {
        throw new HttpError(400, '不能停用当前登录账号');
      }
      const initialFounderId = data.initialFounderId || data.initialBossId || data.initialAdminId;
      const removesFounder = normalizeRole(user.role) === 'founder'
        && !user.disabled
        && (body.disabled === true || nextRole !== 'founder');
      if (removesFounder && enabledFounderCount(data.users) <= 1) {
        throw new HttpError(400, '不能停用或降级最后一个可用 Founder');
      }
      if (user.id === initialFounderId && (body.disabled === true || nextRole !== 'founder')) {
        throw new HttpError(400, '不能停用或降级初始 Founder');
      }

      if (wantsRename) {
        await renameAccountUsername({
          userId: user.id,
          newUsername: body.username,
          actor: session.username,
          ip,
        });
      }

      const patch = {};
      if (body.disabled !== undefined) patch.disabled = Boolean(body.disabled);
      if (body.role !== undefined) patch.role = nextRole;
      if (body.supervisorUsername !== undefined || body.middleUsername !== undefined || body.role !== undefined) {
        patch.supervisorUsername = supervisorUsername;
        patch.supervisorId = supervisorId;
      }
      const resetPassword = Boolean(body.loginVerifier);

      if (resetPassword) {
        try {
          await security.setCredentials({
            userId: user.id,
            loginSalt: body.loginSalt,
            loginVerifier: body.loginVerifier,
            action: 'admin-reset',
            actor: session.username,
            mustChangePassword: true,
          });
        } catch (error) {
          throw new HttpError(error.status || 400, error.message);
        }
      }
      if (Object.keys(patch).length) {
        accounts.updateUserById(user.id, patch);
      }
      if (normalizeRole(user.role) === 'manager' && nextRole !== 'manager') {
        accounts.clearSupervisorForSubordinates(user.id);
      }

      const updated = accounts.getUserById(user.id);
      const roleChanged = nextRole !== normalizeRole(user.role);
      const supervisorActuallyChanged = usernameKey(updated.supervisorUsername) !== usernameKey(user.supervisorUsername);
      if (updated.disabled || resetPassword || roleChanged || supervisorActuallyChanged) {
        revokeUserSessions(updated.id);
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
      if (resetPassword) changes.push({ field: 'password', mustChangePassword: true });
      if (changes.length) {
        accounts.audit({
          actor: session.username,
          action: 'user.update',
          target: updated.username,
          ip,
          detail: { userId: updated.id, changes },
        });
      }
      return json(res, 200, { ok: true, user: clientUser(updated) });
    }

    if (method === 'DELETE') {
      checkCsrf(req, session);
      const data = await readUsers();
      const user = data.users.find(
        (u) => (u.id === identifier || u.username.toLowerCase() === identifier.toLowerCase())
          && !u.hidden && normalizeRole(u.role) !== 'root',
      );
      if (!user || !canSeeUserAccount(session, user, data.users)) {
        throw new HttpError(404, '未找到该用户');
      }
      if (!canManageUserAccount(session, user, data.users)) {
        throw new HttpError(403, '无权管理该账号');
      }
      if (user.id === session.userId || usernameKey(user.username) === usernameKey(session.username)) {
        throw new HttpError(400, '不能删除当前登录账号');
      }
      const initialFounderId = data.initialFounderId || data.initialBossId || data.initialAdminId;
      if (user.id === initialFounderId) {
        throw new HttpError(400, '不能删除初始 Founder');
      }
      if (normalizeRole(user.role) === 'founder' && !user.disabled && enabledFounderCount(data.users) <= 1) {
        throw new HttpError(400, '不能删除最后一个可用 Founder');
      }
      if (normalizeRole(user.role) === 'manager') {
        accounts.clearSupervisorForSubordinates(user.id);
      }
      accounts.deleteUserById(user.id);
      revokeUserSessions(user.id);
      accounts.audit({ actor: session.username, action: 'user.delete', target: user.username, ip, detail: { userId: user.id } });
      return json(res, 200, { ok: true, deleted: user.username, deletedUserId: user.id });
    }
  }

  return false;
}

module.exports = { routeUsers };
