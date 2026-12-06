'use strict';
const { HttpError, json, readBody, parseCookies } = require('../lib/http-util');
const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const {
  clientUser,
  isInitialAdminUser,
  requireSession,
  checkCsrf,
  createSession,
  destroySession,
  clientIp,
  rateLimitLogin,
  recordLoginFailure,
  clearLoginFailures,
} = require('../lib/session');
const { getInitialAdmin } = require('../admin-identity');

async function routeAuth(method, pathname, req, res) {
  // 1) Issue a login challenge (password never needed here).
  if (pathname === '/api/auth/challenge' && method === 'POST') {
    const body = await readBody(req, 8 * 1024);
    const username = String(body.username || '').trim();
    if (!username) throw new HttpError(400, '请填写账号');
    return json(res, 200, security.issueLoginChallenge(username));
  }

  // 2) Login with a proof — no plaintext password.
  if (pathname === '/api/login' && method === 'POST') {
    const ip = clientIp(req);
    const entry = rateLimitLogin(ip);
    const body = await readBody(req, 16 * 1024);
    const username = String(body.username || '').trim();
    const proof = String(body.proof || '');

    // Legacy fallback: direct password field.
    // Used once for accounts migrated from panel-users.json (scrypt-only).
    // On success the account is upgraded to (loginSalt, loginVerifier).
    if (body.password !== undefined && !proof) {
      const checkPassword = require('../lib/password').checkPassword;
      const users = await require('../lib/store').readUsers();
      const user = users.users.find((u) => u.username === username && !u.disabled);
      const valid = Boolean(user && await checkPassword(String(body.password), user.passwordHash));
      if (!valid) {
        recordLoginFailure(ip, entry);
        security.auditLogin({ username, ip, ok: false });
        throw new HttpError(401, '账号或密码不正确');
      }
      // Upgrade migrated account to challenge-response material.
      const upgraded = security.upgradeLegacyCredentials({
        username,
        password: String(body.password),
        actor: username,
      });
      clearLoginFailures(ip);
      security.auditLogin({ username, ip, ok: true, legacy: true });
      const fresh = await require('../lib/store').readUsers();
      const { id, session, maxAge } = createSession(upgraded || user, fresh);
      return json(res, 200, {
        user: { ...clientUser(upgraded || user), isInitialAdmin: session.isInitialAdmin },
        csrf: session.csrf,
      }, {
        'Set-Cookie': `panel_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
      });
    }

    const result = security.verifyLoginProof({
      username,
      challengeId: body.challengeId,
      proof,
    });
    if (!result.ok) {
      recordLoginFailure(ip, entry);
      security.auditLogin({ username, ip, ok: false });
      const msg = result.reason === 'challenge_invalid'
        ? '验证请求已过期或已使用，请重新登录'
        : result.reason === 'needs_upgrade'
          ? '账户待升级，请使用密码登录一次'
          : '账号或密码不正确';
      throw new HttpError(401, msg);
    }
    clearLoginFailures(ip);
    security.auditLogin({ username, ip, ok: true });
    const users = await require('../lib/store').readUsers();
    const { id, session, maxAge } = createSession(result.user, users);
    return json(res, 200, {
      user: { ...clientUser(result.user), isInitialAdmin: session.isInitialAdmin },
      csrf: session.csrf,
    }, {
      'Set-Cookie': `panel_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
    });
  }

  if (!pathname.startsWith('/api/')) return false;

  const session = await requireSession(req);

  if (method === 'GET' && pathname === '/api/me') {
    return json(res, 200, {
      user: {
        username: session.username,
        role: session.role,
        isInitialAdmin: session.isInitialAdmin,
      },
      csrf: session.csrf,
    });
  }

  if (method === 'GET' && pathname === '/api/root-bootstrap/status') {
    if (!session.isInitialAdmin || session.role !== 'admin') {
      throw new HttpError(403, '只有初始管理员可以领取初始凭据');
    }
    return json(res, 200, security.rootBootstrapStatus());
  }

  if (method === 'POST' && pathname === '/api/root-bootstrap/reveal') {
    checkCsrf(req, session);
    if (!session.isInitialAdmin || session.role !== 'admin') {
      throw new HttpError(403, '只有初始管理员可以领取初始凭据');
    }
    const body = await readBody(req, 16 * 1024);
    try {
      // Legacy path: password field (migrated accounts) — upgrade then reveal.
      if (body.currentPassword !== undefined && !body.proof) {
        const checkPassword = require('../lib/password').checkPassword;
        const user = accounts.getUser(session.username);
        if (!user || !(await checkPassword(String(body.currentPassword), user.passwordHash))) {
          throw new HttpError(401, '初始管理员当前密码不正确');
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
        security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', result: 'ok', detail: { via: 'legacy' } });
        return json(res, 200, { ok: true, username: credential.username, password: credential.password });
      }

      const credential = security.revealRootCredential({
        username: session.username,
        challengeId: body.challengeId,
        proof: body.proof,
      });
      security.audit({ actor: session.username, action: 'root_credential.reveal', target: 'root', result: 'ok' });
      return json(res, 200, { ok: true, username: credential.username, password: credential.password });
    } catch (error) {
      security.audit({ actor: session.username, action: 'root_credential.reveal', result: 'error', detail: { message: error.message } });
      throw new HttpError(error.status || 500, error.message);
    }
  }

  if (method === 'POST' && pathname === '/api/logout') {
    checkCsrf(req, session);
    destroySession(parseCookies(req).panel_session);
    security.audit({ actor: session.username, action: 'auth.logout', ip: clientIp(req) });
    return json(res, 200, { ok: true }, {
      'Set-Cookie': 'panel_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
    });
  }

  if (method === 'POST' && pathname === '/api/change-password') {
    checkCsrf(req, session);
    const body = await readBody(req, 32 * 1024);
    // Preferred: prove current password via challenge, then upload new (salt, verifier).
    if (body.newLoginVerifier) {
      const check = security.verifyLoginProof({
        username: session.username,
        challengeId: body.challengeId,
        proof: body.proof,
      });
      if (!check.ok) throw new HttpError(401, '当前密码验证失败');
      try {
        await security.setCredentials({
          username: session.username,
          loginSalt: body.newLoginSalt,
          loginVerifier: body.newLoginVerifier,
          action: 'self',
          actor: session.username,
          currentVerifierB64: check.user.loginVerifier,
        });
      } catch (error) {
        throw new HttpError(error.status || 400, error.message);
      }
      return json(res, 200, { ok: true });
    }

    // Legacy path: currentPassword + newPassword (migrated accounts).
    const checkPassword = require('../lib/password').checkPassword;
    const user = accounts.getUser(session.username);
    if (!user || !(await checkPassword(String(body.currentPassword || ''), user.passwordHash))) {
      throw new HttpError(401, '当前密码不正确');
    }
    const next = String(body.newPassword || '');
    if (next.length < 12 || next.length > 128) {
      throw new HttpError(400, '新密码需至少 12 个字符');
    }
    // Store the new password as scrypt (legacy field) AND upgrade to verifier material
    // computed server-side so subsequent logins use challenge-response.
    const { scryptHash } = require('../lib/password');
    const passwordHash = await scryptHash(next);
    accounts.updateUser(session.username, { passwordHash });
    security.upgradeLegacyCredentials({
      username: session.username,
      password: next,
      actor: session.username,
    });
    accounts.audit({ actor: session.username, action: 'password.changed', target: session.username, detail: { by: 'self-legacy' } });
    return json(res, 200, { ok: true });
  }

  return false;
}

module.exports = { routeAuth };
