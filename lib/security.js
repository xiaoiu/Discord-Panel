'use strict';
/**
 * Security helpers: server ECC key bootstrap, root credential lifecycle,
 * password/verifier rotation bound to immutable UserID, challenge-response
 * login (username -> UserID -> UserID-bound credentials) with anti-enumeration
 * fake salt, and audit logging.
 */
const crypto = require('node:crypto');
const accounts = require('./accounts-db');
const {
  VERIFIER_BYTES,
  generateSalt,
  deriveVerifier,
  verifierToB64,
  verifierFromB64,
  createChallenge,
  takeChallenge,
  proofFor,
  verifyProof,
  validateLoginMaterial,
  PBKDF2_ITERATIONS,
} = require('./login-challenge');
const {
  generateServerKeyPair,
  encryptCredential,
  decryptCredential,
  fingerprint,
} = require('./crypto-ecc');

function ensureServerEccKey() {
  accounts.openAccountsDb();
  const existing = accounts.loadServerKey();
  if (existing?.private_pem) return existing;
  const pair = generateServerKeyPair();
  const fp = fingerprint(pair.publicKey);
  accounts.saveServerKey({ publicPem: pair.publicKey, privatePem: pair.privateKey, fingerprint: fp });
  return accounts.loadServerKey();
}

function getServerKey() {
  return ensureServerEccKey();
}

function getVerifierBuffer(credsOrUser) {
  return credsOrUser?.loginVerifier ? verifierFromB64(credsOrUser.loginVerifier) : null;
}

function deterministicFakeSalt(username) {
  const keyRow = ensureServerEccKey();
  return crypto
    .createHmac('sha256', keyRow.private_pem)
    .update(`discord-panel:fake-salt:${String(username || '').trim().toLowerCase()}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

function provisionRootUserInDb(plainPassword) {
  const rootSalt = generateSalt();
  const rootSaltB64 = rootSalt.toString('base64url');
  const rootVerifierB64 = verifierToB64(deriveVerifier(plainPassword, rootSalt));
  const existingRoot = accounts.getUser('root');
  if (!existingRoot) {
    const created = accounts.createUser({
      username: 'root',
      role: 'root',
      disabled: false,
      hidden: true,
      mustChangePassword: false,
      passwordHash: '',
      loginSalt: rootSaltB64,
      loginVerifier: rootVerifierB64,
    });
    accounts.recordPasswordHistory(created.id, 'root', rootVerifierB64, 'setup', rootSaltB64);
  } else {
    accounts.updateUserById(existingRoot.id, {
      role: 'root',
      disabled: false,
      hidden: true,
      mustChangePassword: false,
      passwordHash: '',
      loginSalt: rootSaltB64,
      loginVerifier: rootVerifierB64,
    });
    accounts.recordPasswordHistory(existingRoot.id, 'root', rootVerifierB64, 'admin-reset', rootSaltB64);
  }
}

/**
 * SEC-03: Create one-time root credential envelope AND atomically provision the hidden `root` user in `users`.
 */
function createRootCredential(loginVerifierB64) {
  const knowledge = verifierFromB64(loginVerifierB64);
  if (knowledge.length !== VERIFIER_BYTES) {
    const err = new Error('登录证明材料格式无效');
    err.status = 400;
    throw err;
  }
  return accounts.runInTransaction(() => {
    const keyRow = ensureServerEccKey();
    const credential = {
      username: 'root',
      password: crypto.randomBytes(16).toString('base64url').slice(0, 20),
      version: 2,
      createdAt: new Date().toISOString(),
    };
    provisionRootUserInDb(credential.password);
    const envelope = encryptCredential(credential, knowledge, keyRow.private_pem);
    accounts.saveRootEnvelope(JSON.stringify(envelope), keyRow.fingerprint);
    accounts.audit({ action: 'root_credential.created', target: 'root', detail: { fingerprint: keyRow.fingerprint } });
    return credential;
  });
}

function rootBootstrapStatus() {
  const row = accounts.loadRootEnvelope();
  return {
    available: Boolean(row && !row.claimed_at),
    claimed: Boolean(row?.claimed_at),
    exists: Boolean(row),
  };
}

/**
 * SEC-17: Atomic root credential reveal (prevents concurrent TOCTOU double-claim)
 * and backfills `root` into `users` if upgrading an earlier database.
 */
function revealRootCredential({ userId, username, challengeId, proof, password }) {
  return accounts.runInTransaction(() => {
    const row = accounts.loadRootEnvelope();
    if (!row || row.claimed_at) {
      const err = new Error('一次性凭据已领取或不存在');
      err.status = 410;
      throw err;
    }
    const resolvedId = userId || accounts.findUserIdByUsername(username);
    const user = resolvedId ? accounts.getUserById(resolvedId) : null;
    const creds = resolvedId ? accounts.getCredentialsByUserId(resolvedId) : null;
    let verifier = getVerifierBuffer(creds || user);
    if (!verifier && typeof password === 'string' && password) {
      verifier = deriveVerifier(password, (creds || user)?.loginSalt
        ? Buffer.from((creds || user).loginSalt, 'base64url')
        : generateSalt());
    }
    if (!verifier || !user) {
      const err = new Error('账户缺少登录证明材料');
      err.status = 400;
      throw err;
    }

    if (proof !== undefined || challengeId !== undefined) {
      const check = verifyProof({
        proofBase64: proof,
        challengeId,
        expectedUserId: user.id,
        expectedUsername: user.username,
        verifier,
      });
      if (!check.ok) {
        const err = new Error(check.reason === 'challenge_invalid'
          ? '验证请求已过期，请重试'
          : '无法验证身份；请使用创建该凭据时初始 Founder 的密码');
        err.status = 403;
        throw err;
      }
    } else if (typeof password !== 'string' || !password) {
      const err = new Error('缺少身份验证');
      err.status = 400;
      throw err;
    }

    const keyRow = getServerKey();
    if (!keyRow || keyRow.fingerprint !== row.server_key_fingerprint) {
      const err = new Error('服务器密钥不匹配，无法解密凭据');
      err.status = 500;
      throw err;
    }
    let credential;
    try {
      credential = decryptCredential(JSON.parse(row.envelope_json), verifier, keyRow.private_pem);
    } catch (error) {
      const err = new Error('无法解密一次性凭据；请使用创建该凭据时初始 Founder 的密码');
      err.status = 403;
      err.cause = error;
      throw err;
    }

    if (!accounts.consumeRootEnvelopeAtomically()) {
      const err = new Error('一次性凭据已领取或不存在');
      err.status = 410;
      throw err;
    }

    if (!accounts.getUser('root') && credential?.password) {
      provisionRootUserInDb(credential.password);
    }

    accounts.audit({ actor: user.username, action: 'root_credential.claimed', target: 'root' });
    return credential;
  });
}

function timingSafeB64Equal(aB64, bB64) {
  const a = Buffer.from(String(aB64 || ''), 'base64url');
  const b = Buffer.from(String(bB64 || ''), 'base64url');
  return a.length === VERIFIER_BYTES && b.length === VERIFIER_BYTES && crypto.timingSafeEqual(a, b);
}

/**
 * SEC-07: Verifiable password history reuse check across distinct random salts,
 * anchored to immutable UserID.
 */
async function setCredentials({
  userId,
  username,
  loginSalt,
  loginVerifier,
  priorVerifiersCheck = null,
  action = 'self',
  actor,
  currentVerifierB64,
  mustChangePassword,
}) {
  const resolvedId = userId || accounts.findUserIdByUsername(username);
  const user = resolvedId ? accounts.getUserById(resolvedId) : null;
  if (!user) {
    const err = new Error('未找到该用户');
    err.status = 404;
    throw err;
  }
  const matCheck = validateLoginMaterial(loginSalt, loginVerifier);
  if (!matCheck.ok) {
    const err = new Error(matCheck.error);
    err.status = 400;
    throw err;
  }

  const newSaltB64 = String(loginSalt);
  const newVerifierB64 = String(loginVerifier);
  const historyMaterials = accounts.recentPasswordMaterials(user.id, accounts.PASSWORD_HISTORY_LIMIT);

  // Forbid reusing an existing salt (prevents salt-pinning bypass)
  for (const item of historyMaterials) {
    if (item.salt === newSaltB64) {
      const err = new Error('登录证明材料格式无效');
      err.status = 400;
      throw err;
    }
  }

  const priorVerifiers = [
    user.loginVerifier,
    ...accounts.recentPasswordHashes(user.id, accounts.PASSWORD_HISTORY_LIMIT),
  ].filter(Boolean);
  for (const prior of priorVerifiers) {
    if (prior === newVerifierB64) {
      const err = new Error(`新密码不能与最近 ${accounts.PASSWORD_HISTORY_LIMIT} 次使用过的密码相同`);
      err.status = 400;
      throw err;
    }
  }

  // Cross-salt history verification for self password rotation
  if (action === 'self' && historyMaterials.length > 0) {
    const suppliedMap = new Map();
    if (Array.isArray(priorVerifiersCheck)) {
      for (const entry of priorVerifiersCheck) {
        if (entry && typeof entry.salt === 'string' && typeof entry.verifier === 'string') {
          suppliedMap.set(entry.salt, entry.verifier);
        }
      }
    } else if (priorVerifiersCheck && typeof priorVerifiersCheck === 'object') {
      for (const [k, v] of Object.entries(priorVerifiersCheck)) {
        if (typeof v === 'string') suppliedMap.set(k, v);
      }
    }

    for (const hist of historyMaterials) {
      const candidateVerifier = suppliedMap.get(hist.salt);
      if (!candidateVerifier || Buffer.from(candidateVerifier, 'base64url').length !== VERIFIER_BYTES) {
        const err = new Error('密码轮换历史校验缺失，请刷新页面后重试');
        err.status = 400;
        throw err;
      }
      if (timingSafeB64Equal(candidateVerifier, hist.verifier)) {
        const err = new Error(`新密码不能与最近 ${accounts.PASSWORD_HISTORY_LIMIT} 次使用过的密码相同`);
        err.status = 400;
        throw err;
      }
    }
  }

  const nextMustChange = mustChangePassword !== undefined
    ? Boolean(mustChangePassword)
    : (action === 'admin-reset' ? true : (action === 'self' ? false : Boolean(user.mustChangePassword)));

  return accounts.runInTransaction(() => {
    let rewrapped = false;
    let rootEnvelopeRotated = false;
    const rootRow = accounts.loadRootEnvelope();
    if (rootRow && !rootRow.claimed_at) {
      if (currentVerifierB64) {
        const keyRow = ensureServerEccKey();
        try {
          const credential = decryptCredential(
            JSON.parse(rootRow.envelope_json),
            verifierFromB64(currentVerifierB64),
            keyRow.private_pem,
          );
          const envelope = encryptCredential(credential, matCheck.verifierBuf, keyRow.private_pem);
          accounts.saveRootEnvelope(JSON.stringify(envelope), keyRow.fingerprint);
          rewrapped = true;
        } catch {
          /* leave envelope bound to prior verifier if not matching */
        }
      } else if (action === 'admin-reset' && accounts.getInitialFounderId() === user.id) {
        createRootCredential(newVerifierB64);
        rootEnvelopeRotated = true;
      }
    }

    accounts.updateUserById(user.id, {
      loginSalt: newSaltB64,
      loginVerifier: newVerifierB64,
      passwordHash: '',
      mustChangePassword: nextMustChange,
    });
    accounts.recordPasswordHistory(user.id, user.username, newVerifierB64, action, newSaltB64);
    accounts.audit({
      actor,
      action: 'password.changed',
      target: user.username,
      detail: { userId: user.id, by: action, rootEnvelopeRewrapped: rewrapped, rootEnvelopeRotated },
    });
    return { loginSalt: newSaltB64, loginVerifier: newVerifierB64, rootEnvelopeRotated, mustChangePassword: nextMustChange };
  });
}

function auditLogin({ username, userId = null, ip, ok, legacy = false, reason = null }) {
  accounts.audit({
    actor: username || null,
    action: 'auth.login',
    target: username || null,
    ip,
    result: ok ? 'ok' : 'denied',
    detail: ok
      ? (legacy ? { userId, via: 'legacy-upgrade' } : (userId ? { userId } : null))
      : { ...(userId ? { userId } : {}), reason: reason || 'invalid_credentials' },
  });
}

/**
 * SEC-09 + UserID-decoupled auth:
 * 1) Look up immutable UserID from username.
 * 2) Load salt / credential state bound to that UserID (never leak existence).
 * 3) Issue single-use challenge bound to that UserID.
 */
function issueLoginChallenge(username) {
  const userId = accounts.findUserIdByUsername(username);
  const user = userId ? accounts.getUserById(userId) : null;
  const creds = userId ? accounts.getCredentialsByUserId(userId) : null;
  const activeUserId = (user && !user.disabled) ? user.id : null;
  const { id, challenge } = createChallenge(username, activeUserId);
  const isGenuineLegacy = Boolean(activeUserId && creds && !creds.loginVerifier && creds.passwordHash);
  if (isGenuineLegacy) {
    return {
      challengeId: id,
      challenge: challenge.toString('base64url'),
      salt: null,
      iterations: PBKDF2_ITERATIONS,
      needsUpgrade: true,
    };
  }
  const activeSalt = (activeUserId && creds?.loginSalt)
    ? creds.loginSalt
    : deterministicFakeSalt(username);
  return {
    challengeId: id,
    challenge: challenge.toString('base64url'),
    salt: activeSalt,
    iterations: PBKDF2_ITERATIONS,
    needsUpgrade: false,
  };
}

/**
 * SEC-06: One-time upgrade for legacy scrypt-only accounts; wipes `passwordHash` immediately upon upgrade.
 */
function upgradeLegacyCredentials({ userId, username, password, actor, clearMustChangePassword = false }) {
  return accounts.runInTransaction(() => {
    const resolvedId = userId || accounts.findUserIdByUsername(username);
    const user = resolvedId ? accounts.getUserById(resolvedId) : null;
    if (!user) return null;
    if (user.loginSalt && user.loginVerifier) {
      if (user.passwordHash || clearMustChangePassword) {
        accounts.updateUserById(user.id, {
          passwordHash: '',
          ...(clearMustChangePassword ? { mustChangePassword: false } : {}),
        });
      }
      return accounts.getUserById(user.id);
    }

    const salt = generateSalt();
    const saltB64 = salt.toString('base64url');
    const verifier = deriveVerifier(password, salt);
    const verifierB64 = verifierToB64(verifier);

    let rewrapped = false;
    const rootRow = accounts.loadRootEnvelope();
    if (rootRow && !rootRow.claimed_at && user.passwordHash) {
      try {
        const keyRow = ensureServerEccKey();
        const credential = decryptCredential(
          JSON.parse(rootRow.envelope_json),
          password,
          keyRow.private_pem,
        );
        const envelope = encryptCredential(credential, verifier, keyRow.private_pem);
        accounts.saveRootEnvelope(JSON.stringify(envelope), keyRow.fingerprint);
        rewrapped = true;
      } catch {
        /* leave as-is */
      }
    }

    accounts.updateUserById(user.id, {
      loginSalt: saltB64,
      loginVerifier: verifierB64,
      passwordHash: '',
      ...(clearMustChangePassword ? { mustChangePassword: false } : {}),
    });
    accounts.recordPasswordHistory(user.id, user.username, verifierB64, 'import', saltB64);
    accounts.audit({
      actor,
      action: 'password.changed',
      target: user.username,
      detail: { userId: user.id, by: 'legacy-upgrade', rootEnvelopeRewrapped: rewrapped },
    });
    return accounts.getUserById(user.id);
  });
}

/**
 * UserID-decoupled login verification:
 * 1) Resolve username -> UserID.
 * 2) Load credentials strictly by UserID.
 * 3) Verify challenge proof against UserID-bound verifier.
 */
function verifyLoginProof({ userId = null, username, challengeId, proof }) {
  const resolvedId = userId || accounts.findUserIdByUsername(username);
  const user = resolvedId ? accounts.getUserById(resolvedId) : null;
  const creds = resolvedId ? accounts.getCredentialsByUserId(resolvedId) : null;
  const verifier = getVerifierBuffer(creds);
  if (!user || user.disabled) {
    const row = takeChallenge(challengeId);
    if (row) {
      proofFor(Buffer.alloc(VERIFIER_BYTES, 0x5a), row.challenge);
    }
    return { ok: false, reason: row ? 'no_user' : 'challenge_invalid' };
  }
  if (!verifier) {
    takeChallenge(challengeId);
    return { ok: false, reason: 'needs_upgrade' };
  }
  const result = verifyProof({
    proofBase64: proof,
    challengeId,
    expectedUserId: user.id,
    expectedUsername: user.username,
    verifier,
  });
  return result.ok ? { ok: true, user } : result;
}

function getPasswordHistorySaltsById(userId) {
  if (!userId) return [];
  return accounts
    .recentPasswordMaterials(userId, accounts.PASSWORD_HISTORY_LIMIT)
    .map((m) => m.salt);
}

function getPasswordHistorySalts(username) {
  const userId = accounts.findUserIdByUsername(username);
  return userId ? getPasswordHistorySaltsById(userId) : [];
}

function newLoginMaterial() {
  return {
    loginSalt: generateSalt().toString('base64url'),
    iterations: PBKDF2_ITERATIONS,
  };
}

function deriveVerifierB64(password, saltB64) {
  return verifierToB64(deriveVerifier(password, Buffer.from(saltB64, 'base64url')));
}

module.exports = {
  ensureServerEccKey,
  getServerKey,
  createRootCredential,
  rootBootstrapStatus,
  revealRootCredential,
  setCredentials,
  upgradeLegacyCredentials,
  auditLogin,
  audit: accounts.audit,
  issueLoginChallenge,
  verifyLoginProof,
  getPasswordHistorySalts,
  getPasswordHistorySaltsById,
  validateLoginMaterial,
  newLoginMaterial,
  deriveVerifierB64,
  PBKDF2_ITERATIONS,
};
