'use strict';
/**
 * Security helpers: server ECC key bootstrap, root credential lifecycle,
 * password/verifier rotation, challenge-response login, audit logging.
 *
 * Passwords NEVER arrive at the server. Clients send (salt, verifier)
 * pairs computed with PBKDF2, and login proofs computed with HMAC.
 */
const crypto = require('node:crypto');
const accounts = require('./accounts-db');
const {
  generateSalt,
  deriveVerifier,
  verifierToB64,
  verifierFromB64,
  createChallenge,
  verifyProof,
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

function getVerifierBuffer(user) {
  return user?.loginVerifier ? verifierFromB64(user.loginVerifier) : null;
}

/**
 * Create the one-time root credential envelope (AES-256-GCM + P-256 ECDH).
 * Bound to the initial admin's LOGIN VERIFIER (knowledge) AND the server key (device).
 */
function createRootCredential(loginVerifierB64) {
  const keyRow = ensureServerEccKey();
  const credential = {
    username: 'root',
    password: crypto.randomBytes(12).toString('base64url').slice(0, 16),
    version: 1,
    createdAt: new Date().toISOString(),
  };
  const knowledge = verifierFromB64(loginVerifierB64);
  const envelope = encryptCredential(credential, knowledge, keyRow.private_pem);
  accounts.saveRootEnvelope(JSON.stringify(envelope), keyRow.fingerprint);
  accounts.audit({ action: 'root_credential.created', target: 'root', detail: { fingerprint: keyRow.fingerprint } });
  return credential;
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
 * Claim root credential.
 * Preferred: challenge-response proof of the admin password.
 * Legacy: `password` (used right after legacy upgrade, when we still have the plaintext).
 */
function revealRootCredential({ username, challengeId, proof, password }) {
  const row = accounts.loadRootEnvelope();
  if (!row || row.claimed_at) {
    const err = new Error('一次性凭据已领取或不存在');
    err.status = 410;
    throw err;
  }
  const user = accounts.getUser(username);
  let verifier = getVerifierBuffer(user);
  if (!verifier && typeof password === 'string' && password) {
    verifier = deriveVerifier(password, user?.loginSalt
      ? Buffer.from(user.loginSalt, 'base64url')
      : generateSalt());
  }
  if (!verifier) {
    const err = new Error('账户缺少登录证明材料');
    err.status = 400;
    throw err;
  }

  // Proof path: verify the challenge-response first.
  if (proof !== undefined || challengeId !== undefined) {
    const check = verifyProof({ proofBase64: proof, challengeId, expectedUsername: username, verifier });
    if (!check.ok) {
      const err = new Error(check.reason === 'challenge_invalid'
        ? '验证请求已过期，请重试'
        : '无法验证身份；请使用创建该凭据时初始管理员的密码');
      err.status = 401;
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
    const err = new Error('无法解密一次性凭据；请使用创建该凭据时初始管理员的密码');
    err.status = 401;
    err.cause = error;
    throw err;
  }
  accounts.markRootClaimed();
  accounts.clearRootEnvelope();
  accounts.audit({ action: 'root_credential.claimed', target: 'root' });
  return credential;
}

/**
 * Rotate credentials. Accepts either:
 *  - loginSalt/loginVerifier (preferred, password never transmitted)
 *  - a plaintext password only when the server must derive (setup bootstrap path)
 *
 * Re-wrap the unclaimed root envelope so it tracks the new verifier.
 */
async function setCredentials({ username, loginSalt, loginVerifier, action = 'self', actor, currentVerifierB64 }) {
  const user = accounts.getUser(username);
  if (!user) {
    const err = new Error('未找到该用户');
    err.status = 404;
    throw err;
  }
  if (!loginSalt || !loginVerifier) {
    const err = new Error('缺少登录证明材料');
    err.status = 400;
    throw err;
  }
  const newVerifierB64 = String(loginVerifier);
  const newVerifierBuf = verifierFromB64(newVerifierB64);
  if (newVerifierBuf.length !== 32) {
    const err = new Error('登录证明材料格式无效');
    err.status = 400;
    throw err;
  }

  // Reuse ban: compare against current verifier + recent history.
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

  // Re-wrap the unclaimed root credential so it tracks the new verifier.
  let rewrapped = false;
  const rootRow = accounts.loadRootEnvelope();
  if (rootRow && !rootRow.claimed_at && currentVerifierB64) {
    const keyRow = ensureServerEccKey();
    try {
      const credential = decryptCredential(
        JSON.parse(rootRow.envelope_json),
        verifierFromB64(currentVerifierB64),
        keyRow.private_pem,
      );
      const envelope = encryptCredential(credential, newVerifierBuf, keyRow.private_pem);
      accounts.saveRootEnvelope(JSON.stringify(envelope), keyRow.fingerprint);
      rewrapped = true;
    } catch {
      /* leave envelope bound to the old verifier */
    }
  }

  accounts.updateUser(username, {
    loginSalt: String(loginSalt),
    loginVerifier: newVerifierB64,
    passwordHash: '', // password itself is never stored
  });
  accounts.recordPasswordHistory(user.id, user.username, newVerifierB64, action);
  accounts.audit({
    actor,
    action: 'password.changed',
    target: username,
    detail: { by: action, rootEnvelopeRewrapped: rewrapped },
  });
  return { loginSalt: String(loginSalt), loginVerifier: newVerifierB64 };
}

function auditLogin({ username, ip, ok }) {
  accounts.audit({
    actor: username || null,
    action: 'auth.login',
    target: username || null,
    ip,
    result: ok ? 'ok' : 'denied',
    detail: ok ? null : { reason: 'invalid_credentials' },
  });
}

/** Issue a login challenge for the given username (includes the user's salt). */
function issueLoginChallenge(username) {
  const user = accounts.getUser(username);
  const { id, challenge } = createChallenge(username);
  return {
    challengeId: id,
    challenge: challenge.toString('base64url'),
    // null => account not yet upgraded (migrated from panel-users.json)
    salt: user?.loginSalt || null,
    iterations: PBKDF2_ITERATIONS,
    needsUpgrade: Boolean(user && !user.loginSalt),
  };
}

/**
 * One-time upgrade for accounts migrated from panel-users.json.
 * Takes the plaintext password (legacy login), stores (salt, verifier),
 * and re-wraps an unclaimed root envelope if present.
 */
function upgradeLegacyCredentials({ username, password, actor }) {
  const user = accounts.getUser(username);
  if (!user) return null;
  if (user.loginSalt && user.loginVerifier) return user;

  const salt = generateSalt();
  const verifier = deriveVerifier(password, salt);
  const verifierB64 = verifierToB64(verifier);

  let rewrapped = false;
  const rootRow = accounts.loadRootEnvelope();
  if (rootRow && !rootRow.claimed_at && user.passwordHash) {
    // Legacy root envelopes were bound to the password; re-bind to verifier.
    try {
      const keyRow = ensureServerEccKey();
      const { decryptCredential, encryptCredential } = require('./crypto-ecc');
      // Try password-bound decrypt (v2 envelopes from earlier builds).
      const credential = decryptCredential(
        JSON.parse(rootRow.envelope_json),
        password,
        keyRow.private_pem,
      );
      const envelope = encryptCredential(credential, verifier, keyRow.private_pem);
      accounts.saveRootEnvelope(JSON.stringify(envelope), keyRow.fingerprint);
      rewrapped = true;
    } catch {
      /* envelope may already be verifier-bound or undecryptable; leave as-is */
    }
  }

  accounts.updateUser(username, {
    loginSalt: salt.toString('base64url'),
    loginVerifier: verifierB64,
  });
  accounts.recordPasswordHistory(user.id, user.username, verifierB64, 'import');
  accounts.audit({
    actor,
    action: 'password.changed',
    target: username,
    detail: { by: 'legacy-upgrade', rootEnvelopeRewrapped: rewrapped },
  });
  return accounts.getUser(username);
}

/** Verify a challenge-response proof against the user's stored verifier. */
function verifyLoginProof({ username, challengeId, proof }) {
  const user = accounts.getUser(username);
  const verifier = getVerifierBuffer(user);
  if (!user || user.disabled) return { ok: false, reason: 'no_user' };
  if (!verifier) return { ok: false, reason: 'needs_upgrade' };
  const result = verifyProof({
    proofBase64: proof,
    challengeId,
    expectedUsername: username,
    verifier,
  });
  return result.ok ? { ok: true, user } : result;
}

/** Fresh salt for a client about to derive a new verifier. */
function newLoginMaterial() {
  return {
    loginSalt: generateSalt().toString('base64url'),
    iterations: PBKDF2_ITERATIONS,
  };
}

/** Helper for bootstrap paths that still have the plaintext (setup only). */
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
  newLoginMaterial,
  deriveVerifierB64,
  PBKDF2_ITERATIONS,
};
