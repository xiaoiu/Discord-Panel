'use strict';
const { HttpError, json, readBody, parseCookies } = require('../lib/http-util');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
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

async function routeAuth(method, pathname, req, res) {
  // 1) Issue a login challenge (rate-limited, anti-enumeration).
  if (pathname === '/api/auth/challenge' && method === 'POST') {
    const ip = clientIp(req);
    rateLimitChallenge(ip);
    const body = await readBody(req, 8 * 1024);
    const username = String(body.username || '').trim();
    if (!username || username.length > 64) throw new HttpError(400, '请填写账号');
    return json(res, 200, security.issueLoginChallenge(username));
  }

  // 2) Login with challenge-response proof (or strictly-gated one-time legacy upgrade).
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
      const user = accounts.getUser(username);
      const eligibleLegacy = Boolean(user && !user.disabled && !user.loginVerifier && user.passwordHash);
      const valid = eligibleLegacy && await checkPassword(String(body.password), user.passwordHash);
      if (!valid) {
        recordLoginFailure(ip, rateKeys, username);
        security.auditLogin({
          username,
          ip,
          ok: false,
          reason: user?.loginVerifier ? 'legacy_downgrade_blocked' : 'invalid_credentials',
        });
        throw new HttpError(401, '账号或密码不正确');
      }
      const upgraded = security.upgradeLegacyCredentials({
        username: user.username,
        password: String(body.password),
        actor: user.username,
      });
      clearLoginFailures(ip, user.username);
      security.auditLogin({ username: user.username, ip, ok: true, legacy: true });
      const fresh = await require('../lib/store').readUsers();
      const { id, session, maxAge } = createSession(upgraded || user, fresh);
      return json(res, 200, {
        user: { ...clientUser(upgraded || user), isInitialBoss: session.isInitialBoss, isInitialAdmin: session.isInitialAdmin },
        csrf: session.csrf,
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
    security.auditLogin({ username: result.user.username, ip, ok: true });
    const users = await require('../lib/store').readUsers();
    const { id, session, maxAge } = createSession(result.user, users);
    return json(res, 200, {
      user: { ...clientUser(result.user), isInitialBoss: session.isInitialBoss, isInitialAdmin: session.isInitialAdmin },
      csrf: session.csrf,
    }, {
      'Set-Cookie': buildSessionCookie(id, maxAge, req),
    });
  }

  if (!pathname.startsWith('/api/')) return false;

  const session = await requireSession(req);
  const ip = clientIp(req);

  if (method === 'POST' && pathname === '/api/session/activity') {
    checkCsrf(req, session);
    const body = await readBody(req, 4 * 1024).catch(() => ({}));
    const { sanitizeReturnTo, IDLE_CLEAR_MS } = require('../lib/idle-policy');
    const page = sanitizeReturnTo(body.page);
    if (page) session.lastPage = page;
    return json(res, 200, { ok: true }, {
      'Set-Cookie': buildSessionCookie(parseCookies(req).panel_session, Math.floor(IDLE_CLEAR_MS / 1000), req),
    });
  }

  if (method === 'GET' && pathname === '/api/me') {
    return json(res, 200, {
      user: {
        username: session.username,
        role: session.role,
        supervisorUsername: session.supervisorUsername || null,
        isInitialBoss: session.isInitialBoss,
        isInitialAdmin: session.isInitialAdmin,
      },
      csrf: session.csrf,
    });
  }

  if (method === 'GET' && pathname === '/api/password-history/salts') {
    return json(res, 200, {
      salts: security.getPasswordHistorySalts(session.username),
      iterations: security.PBKDF2_ITERATIONS,
    });
  }

  if (method === 'GET' && pathname === '/api/root-bootstrap/status') {
    if (!session.isInitialAdmin || session.role !== 'boss') {
      throw new HttpError(403, '只有初始 BOSS 可以领取初始凭据');
    }
    return json(res, 200, security.rootBootstrapStatus());
  }

  if (method === 'POST' && pathname === '/api/root-bootstrap/reveal') {
    checkCsrf(req, session);
    if (!session.isInitialAdmin || session.role !== 'boss') {
      security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', ip, result: 'denied' });
      throw new HttpError(403, '只有初始 BOSS 可以领取初始凭据');
    }
    const rateKeys = rateLimitLogin(ip, session.username);
    const body = await readBody(req, 16 * 1024);
    try {
      if (body.currentPassword !== undefined && !body.proof) {
        const checkPassword = require('../lib/password').checkPassword;
        const user = accounts.getUser(session.username);
        const eligibleLegacy = Boolean(user && !user.loginVerifier && user.passwordHash);
        if (!eligibleLegacy || !(await checkPassword(String(body.currentPassword), user.passwordHash))) {
          recordLoginFailure(ip, rateKeys, session.username);
          throw new HttpError(403, '初始 BOSS 当前密码不正确');
        }
        security.upgradeLegacyCredentials({
          username: session.username,
          password: String(body.currentPassword),
          actor: session.username,
        });
        const credential = security.revealRootCredential({
          username: session.username,
          password: String(body.currentPassword),
        });
        clearLoginFailures(ip, session.username);
        security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', ip, result: 'ok', detail: { via: 'legacy' } });
        return json(res, 200, { ok: true, username: credential.username, password: credential.password });
      }

      const credential = security.revealRootCredential({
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
          username: session.username,
          loginSalt: body.newLoginSalt,
          loginVerifier: body.newLoginVerifier,
          priorVerifiersCheck: body.priorVerifiersCheck || null,
          action: 'self',
          actor: session.username,
          currentVerifierB64: check.user.loginVerifier,
        });
      } catch (error) {
        throw new HttpError(error.status || 400, error.message);
      }
      clearLoginFailures(ip, session.username);
      // SEC-08: Revoke all sessions for this user and issue a fresh rotated session cookie
      revokeUserSessions(session.username);
      const freshUsers = await require('../lib/store').readUsers();
      const freshUser = accounts.getUser(session.username);
      const { id, session: nextSession, maxAge } = createSession(freshUser, freshUsers);
      return json(res, 200, { ok: true, csrf: nextSession.csrf }, {
        'Set-Cookie': buildSessionCookie(id, maxAge, req),
      });
    }

    // Strictly-gated legacy migration password change
    const checkPassword = require('../lib/password').checkPassword;
    const user = accounts.getUser(session.username);
    const eligibleLegacy = Boolean(user && !user.loginVerifier && user.passwordHash);
    if (!eligibleLegacy || !(await checkPassword(String(body.currentPassword || ''), user.passwordHash))) {
      recordLoginFailure(ip, rateKeys, session.username);
      security.audit({ actor: session.username, action: 'password.changed', target: session.username, ip, result: 'denied' });
      throw new HttpError(403, '当前密码不正确');
    }
    const next = String(body.newPassword || '');
    if (next.length < 12 || next.length > 128) {
      throw new HttpError(400, '新密码需至少 12 个字符');
    }
    security.upgradeLegacyCredentials({
      username: session.username,
      password: next,
      actor: session.username,
    });
    clearLoginFailures(ip, session.username);
    revokeUserSessions(session.username);
    const freshUsers = await require('../lib/store').readUsers();
    const freshUser = accounts.getUser(session.username);
    const { id, session: nextSession, maxAge } = createSession(freshUser, freshUsers);
    return json(res, 200, { ok: true, csrf: nextSession.csrf }, {
      'Set-Cookie': buildSessionCookie(id, maxAge, req),
    });
  }

  return false;
}

module.exports = { routeAuth };
