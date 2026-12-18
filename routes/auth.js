'use strict';
const { HttpError, json, readBody, parseCookies } = require('../lib/http-util');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const { renameAccountUsername } = require('../lib/user-rename');
const {
  buildSessionCookie,
  clientUser,
  revokeUserSessions,
  requireSession,
  checkCsrf,
  createSession,
  destroySession,
  clientIp,
  rateLimitChallenge,
  rateLimitLogin,
  recordLoginFailure,
  clearLoginFailures,
} = require('../lib/session');

const ALLOW_TEMP_PASSWORD_PATHS = new Set([
  '/api/me',
  '/api/logout',
  '/api/password-history/salts',
  '/api/change-password',
  '/api/session/activity',
]);

async function routeAuth(method, pathname, req, res) {
  // 1) Issue a login challenge (rate-limited, anti-enumeration, username -> UserID -> salt).
  if (pathname === '/api/auth/challenge' && method === 'POST') {
    const ip = clientIp(req);
    rateLimitChallenge(ip);
    const body = await readBody(req, 8 * 1024);
    const username = String(body.username || '').trim();
    if (!username || username.length > 64) throw new HttpError(400, '请填写账号');
    return json(res, 200, security.issueLoginChallenge(username));
  }

  // 2) Login with challenge-response proof (username -> UserID -> UserID-bound credentials).
  if (pathname === '/api/login' && method === 'POST') {
    const ip = clientIp(req);
    const body = await readBody(req, 16 * 1024);
    const username = String(body.username || '').trim();
    const proof = String(body.proof || '');
    let rateKeys;
    try {
      rateKeys = rateLimitLogin(ip, username);
    } catch (rateErr) {
      security.auditLogin({ username, ip, ok: false, reason: 'rate_limited' });
      throw rateErr;
    }

    // SEC-06: Legacy plaintext upgrade path is ONLY permitted for unmigrated accounts (!loginVerifier && passwordHash).
    if (body.password !== undefined && !proof) {
      const checkPassword = require('../lib/password').checkPassword;
      const userId = accounts.findUserIdByUsername(username);
      const user = userId ? accounts.getUserById(userId) : null;
      const creds = userId ? accounts.getCredentialsByUserId(userId) : null;
      const eligibleLegacy = Boolean(user && !user.disabled && creds && !creds.loginVerifier && creds.passwordHash);
      const valid = eligibleLegacy && await checkPassword(String(body.password), creds.passwordHash);
      if (!valid) {
        recordLoginFailure(ip, rateKeys, username);
        security.auditLogin({
          username,
          userId: user?.id || null,
          ip,
          ok: false,
          reason: creds?.loginVerifier ? 'legacy_downgrade_blocked' : 'invalid_credentials',
        });
        throw new HttpError(401, '账号或密码不正确');
      }
      const upgraded = security.upgradeLegacyCredentials({
        userId: user.id,
        username: user.username,
        password: String(body.password),
        actor: user.username,
      });
      clearLoginFailures(ip, user.username);
      security.auditLogin({ username: user.username, userId: user.id, ip, ok: true, legacy: true });
      const fresh = await require('../lib/store').readUsers();
      const { id, session, maxAge } = createSession(upgraded || user, fresh);
      return json(res, 200, {
        user: {
          ...clientUser(upgraded || user),
          isInitialFounder: session.isInitialFounder,
          isInitialBoss: session.isInitialBoss,
          isInitialAdmin: session.isInitialAdmin,
        },
        csrf: session.csrf,
        panelSettings: { idleLogoutMinutes: require('../lib/store').getIdleLogoutMinutesSync() },
      }, {
        'Set-Cookie': buildSessionCookie(id, maxAge, req),
      });
    }

    const result = security.verifyLoginProof({
      username,
      challengeId: body.challengeId,
      proof,
    });
    if (!result.ok) {
      recordLoginFailure(ip, rateKeys, username);
      security.auditLogin({ username, ip, ok: false, reason: result.reason });
      const msg = result.reason === 'challenge_invalid'
        ? '验证请求已过期或已使用，请重新登录'
        : result.reason === 'needs_upgrade'
          ? '账户待升级，请使用密码登录一次'
          : '账号或密码不正确';
      throw new HttpError(401, msg);
    }
    clearLoginFailures(ip, result.user.username);
    security.auditLogin({ username: result.user.username, userId: result.user.id, ip, ok: true });
    const users = await require('../lib/store').readUsers();
    const { id, session, maxAge } = createSession(result.user, users);
    return json(res, 200, {
      user: {
        ...clientUser(result.user),
        isInitialFounder: session.isInitialFounder,
        isInitialBoss: session.isInitialBoss,
        isInitialAdmin: session.isInitialAdmin,
      },
      csrf: session.csrf,
      panelSettings: { idleLogoutMinutes: require('../lib/store').getIdleLogoutMinutesSync() },
    }, {
      'Set-Cookie': buildSessionCookie(id, maxAge, req),
    });
  }

  if (!pathname.startsWith('/api/')) return false;

  const allowMustChangePassword = ALLOW_TEMP_PASSWORD_PATHS.has(pathname);
  const session = await requireSession(req, { allowMustChangePassword });
  const ip = clientIp(req);

  if (method === 'POST' && pathname === '/api/session/activity') {
    checkCsrf(req, session);
    const body = await readBody(req, 4 * 1024).catch(() => ({}));
    const { sanitizeReturnTo, idleThresholds } = require('../lib/idle-policy');
    const { getIdleLogoutMinutesSync } = require('../lib/store');
    const idleLogoutMinutes = getIdleLogoutMinutesSync();
    const page = sanitizeReturnTo(body.page);
    if (page) session.lastPage = page;
    return json(res, 200, { ok: true, panelSettings: { idleLogoutMinutes } }, {
      'Set-Cookie': buildSessionCookie(parseCookies(req).panel_session, Math.floor(idleThresholds(idleLogoutMinutes).clearMs / 1000), req),
    });
  }

  if (method === 'GET' && pathname === '/api/me') {
    return json(res, 200, {
      user: {
        id: session.userId,
        userId: session.userId,
        username: session.username,
        role: session.role,
        supervisorId: session.supervisorId || null,
        supervisorUsername: session.supervisorUsername || null,
        mustChangePassword: Boolean(session.mustChangePassword),
        isInitialFounder: session.isInitialFounder,
        isInitialBoss: session.isInitialBoss,
        isInitialAdmin: session.isInitialAdmin,
      },
      csrf: session.csrf,
      panelSettings: { idleLogoutMinutes: require('../lib/store').getIdleLogoutMinutesSync() },
    });
  }

  if (method === 'POST' && pathname === '/api/me/username') {
    checkCsrf(req, session);
    if (session.role === 'root') {
      throw new HttpError(403, 'Root 灾备账号不可修改用户名');
    }
    const body = await readBody(req, 4 * 1024);
    const { user } = await renameAccountUsername({
      userId: session.userId,
      newUsername: body.username,
      actor: session.username,
      ip,
    });
    return json(res, 200, {
      ok: true,
      user: {
        ...clientUser(user),
        isInitialFounder: session.isInitialFounder,
        isInitialBoss: session.isInitialBoss,
        isInitialAdmin: session.isInitialAdmin,
      },
    });
  }

  if (method === 'GET' && pathname === '/api/password-history/salts') {
    return json(res, 200, {
      salts: security.getPasswordHistorySaltsById(session.userId),
      iterations: security.PBKDF2_ITERATIONS,
    });
  }

  if (method === 'GET' && pathname === '/api/root-bootstrap/status') {
    if (!session.isInitialFounder || session.role !== 'founder') {
      throw new HttpError(403, '只有初始 Founder 可以领取初始凭据');
    }
    return json(res, 200, security.rootBootstrapStatus());
  }

  if (method === 'POST' && pathname === '/api/root-bootstrap/reveal') {
    checkCsrf(req, session);
    if (!session.isInitialFounder || session.role !== 'founder') {
      security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', ip, result: 'denied' });
      throw new HttpError(403, '只有初始 Founder 可以领取初始凭据');
    }
    const rateKeys = rateLimitLogin(ip, session.username);
    const body = await readBody(req, 16 * 1024);
    try {
      if (body.currentPassword !== undefined && !body.proof) {
        const checkPassword = require('../lib/password').checkPassword;
        const user = accounts.getUserById(session.userId);
        const creds = accounts.getCredentialsByUserId(session.userId);
        const eligibleLegacy = Boolean(user && creds && !creds.loginVerifier && creds.passwordHash);
        if (!eligibleLegacy || !(await checkPassword(String(body.currentPassword), creds.passwordHash))) {
          recordLoginFailure(ip, rateKeys, session.username);
          throw new HttpError(403, '初始 Founder 当前密码不正确');
        }
        security.upgradeLegacyCredentials({
          userId: session.userId,
          username: session.username,
          password: String(body.currentPassword),
          actor: session.username,
        });
        const credential = security.revealRootCredential({
          userId: session.userId,
          username: session.username,
          password: String(body.currentPassword),
        });
        clearLoginFailures(ip, session.username);
        security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', ip, result: 'ok', detail: { via: 'legacy' } });
        return json(res, 200, { ok: true, username: credential.username, password: credential.password });
      }

      const credential = security.revealRootCredential({
        userId: session.userId,
        username: session.username,
        challengeId: body.challengeId,
        proof: body.proof,
      });
      clearLoginFailures(ip, session.username);
      security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', ip, result: 'ok' });
      return json(res, 200, { ok: true, username: credential.username, password: credential.password });
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        recordLoginFailure(ip, rateKeys, session.username);
      }
      security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', ip, result: 'error', detail: { message: error.message } });
      throw new HttpError(error.status || 500, error.message);
    }
  }

  if (method === 'POST' && pathname === '/api/logout') {
    checkCsrf(req, session);
    destroySession(parseCookies(req).panel_session);
    security.audit({ actor: session.username, action: 'auth.logout', ip });
    return json(res, 200, { ok: true }, {
      'Set-Cookie': buildSessionCookie('', 0, req),
    });
  }

  if (method === 'POST' && pathname === '/api/change-password') {
    checkCsrf(req, session);
    const rateKeys = rateLimitLogin(ip, session.username);
    const body = await readBody(req, 32 * 1024);

    if (body.newLoginVerifier) {
      const check = security.verifyLoginProof({
        userId: session.userId,
        username: session.username,
        challengeId: body.challengeId,
        proof: body.proof,
      });
      if (!check.ok) {
        recordLoginFailure(ip, rateKeys, session.username);
        security.audit({ actor: session.username, action: 'password.changed', target: session.username, ip, result: 'denied' });
        throw new HttpError(403, '当前密码验证失败');
      }
      try {
        await security.setCredentials({
          userId: session.userId,
          username: session.username,
          loginSalt: body.newLoginSalt,
          loginVerifier: body.newLoginVerifier,
          priorVerifiersCheck: body.priorVerifiersCheck || null,
          action: 'self',
          actor: session.username,
          currentVerifierB64: check.user.loginVerifier,
          mustChangePassword: false,
        });
      } catch (error) {
        throw new HttpError(error.status || 400, error.message);
      }
      clearLoginFailures(ip, session.username);
      revokeUserSessions(session.userId);
      const freshUsers = await require('../lib/store').readUsers();
      const freshUser = accounts.getUserById(session.userId);
      const { id, session: nextSession, maxAge } = createSession(freshUser, freshUsers);
      return json(res, 200, {
        ok: true,
        csrf: nextSession.csrf,
        user: {
          ...clientUser(freshUser),
          isInitialFounder: nextSession.isInitialFounder,
          isInitialBoss: nextSession.isInitialBoss,
          isInitialAdmin: nextSession.isInitialAdmin,
        },
      }, {
        'Set-Cookie': buildSessionCookie(id, maxAge, req),
      });
    }

    // Strictly-gated legacy migration password change
    const checkPassword = require('../lib/password').checkPassword;
    const user = accounts.getUserById(session.userId);
    const creds = accounts.getCredentialsByUserId(session.userId);
    const eligibleLegacy = Boolean(user && creds && !creds.loginVerifier && creds.passwordHash);
    if (!eligibleLegacy || !(await checkPassword(String(body.currentPassword || ''), creds.passwordHash))) {
      recordLoginFailure(ip, rateKeys, session.username);
      security.audit({ actor: session.username, action: 'password.changed', target: session.username, ip, result: 'denied' });
      throw new HttpError(403, '当前密码不正确');
    }
    const next = String(body.newPassword || '');
    if (next.length < 12 || next.length > 128) {
      throw new HttpError(400, '新密码需至少 12 个字符');
    }
    security.upgradeLegacyCredentials({
      userId: session.userId,
      username: session.username,
      password: next,
      actor: session.username,
      clearMustChangePassword: true,
    });
    clearLoginFailures(ip, session.username);
    revokeUserSessions(session.userId);
    const freshUsers = await require('../lib/store').readUsers();
    const freshUser = accounts.getUserById(session.userId);
    const { id, session: nextSession, maxAge } = createSession(freshUser, freshUsers);
    return json(res, 200, {
      ok: true,
      csrf: nextSession.csrf,
      user: {
        ...clientUser(freshUser),
        isInitialFounder: nextSession.isInitialFounder,
        isInitialBoss: nextSession.isInitialBoss,
        isInitialAdmin: nextSession.isInitialAdmin,
      },
    }, {
      'Set-Cookie': buildSessionCookie(id, maxAge, req),
    });
  }

  return false;
}

module.exports = { routeAuth };
