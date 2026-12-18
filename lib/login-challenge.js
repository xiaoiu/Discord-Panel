'use strict';
/**
 * Challenge-response login (PAKE-lite) with bounded FIFO challenge pool.
 * Challenges bind to immutable userId when resolved from username, so login
 * verifies password material attached to the UserID rather than a mutable name.
 */
const crypto = require('node:crypto');

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_CHALLENGES = 10000;
const VERIFIER_BYTES = 32;
const PBKDF2_ITERATIONS = 250000;

// challengeId -> { userId, usernameLower, challenge, expiresAt }
const challenges = new Map();

function generateSalt() {
  return crypto.randomBytes(16);
}

function deriveVerifier(password, salt, iterations = PBKDF2_ITERATIONS) {
  return crypto.pbkdf2Sync(password, salt, iterations, VERIFIER_BYTES, 'sha256');
}

function proofFor(verifier, challenge) {
  return crypto.createHmac('sha256', verifier).update(challenge).digest();
}

function pruneChallenges(now = Date.now()) {
  for (const [k, v] of challenges) {
    if (v.expiresAt < now) challenges.delete(k);
  }
  while (challenges.size >= MAX_CHALLENGES) {
    const oldestKey = challenges.keys().next().value;
    if (oldestKey === undefined) break;
    challenges.delete(oldestKey);
  }
}

function createChallenge(username, userId = null) {
  const now = Date.now();
  if (challenges.size >= 2000) {
    pruneChallenges(now);
  }
  if (challenges.size >= MAX_CHALLENGES) {
    const oldestKey = challenges.keys().next().value;
    if (oldestKey !== undefined) challenges.delete(oldestKey);
  }
  const id = crypto.randomBytes(24).toString('base64url');
  const challenge = crypto.randomBytes(32);
  const expiresAt = now + CHALLENGE_TTL_MS;
  challenges.set(id, {
    userId: userId ? String(userId) : null,
    usernameLower: String(username || '').trim().toLowerCase(),
    challenge,
    expiresAt,
  });
  return { id, challenge, expiresAt };
}

function takeChallenge(id) {
  const key = String(id || '');
  const row = challenges.get(key);
  if (!row) return null;
  challenges.delete(key); // single-use
  if (row.expiresAt < Date.now()) return null;
  return row;
}

function verifyProof({ proofBase64, challengeId, expectedUserId = null, expectedUsername = null, verifier }) {
  const row = takeChallenge(challengeId);
  if (!row) return { ok: false, reason: 'challenge_invalid' };
  if (expectedUserId) {
    if (!row.userId || row.userId !== String(expectedUserId)) {
      return { ok: false, reason: 'challenge_user_mismatch' };
    }
  } else if (expectedUsername && row.usernameLower !== String(expectedUsername).trim().toLowerCase()) {
    return { ok: false, reason: 'challenge_user_mismatch' };
  }
  if (!verifier || (!Buffer.isBuffer(verifier) && typeof verifier !== 'string')) {
    return { ok: false, reason: 'no_verifier' };
  }
  const verifierBuf = Buffer.isBuffer(verifier) ? verifier : Buffer.from(String(verifier), 'base64url');
  if (verifierBuf.length !== VERIFIER_BYTES) {
    return { ok: false, reason: 'no_verifier' };
  }
  const expected = proofFor(verifierBuf, row.challenge);
  const supplied = Buffer.from(String(proofBase64 || ''), 'base64url');
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return { ok: false, reason: 'bad_proof' };
  }
  return { ok: true };
}

function verifierToB64(buf) {
  return Buffer.from(buf).toString('base64url');
}

function verifierFromB64(s) {
  return Buffer.from(String(s || ''), 'base64url');
}

function validateLoginMaterial(loginSalt, loginVerifier) {
  if (typeof loginSalt !== 'string' || typeof loginVerifier !== 'string' || !loginSalt || !loginVerifier) {
    return { ok: false, error: '缺少登录证明材料' };
  }
  if (!/^[A-Za-z0-9_-]+$/.test(loginSalt) || !/^[A-Za-z0-9_-]+$/.test(loginVerifier)) {
    return { ok: false, error: '登录证明材料格式无效' };
  }
  const saltBuf = Buffer.from(loginSalt, 'base64url');
  const verifierBuf = Buffer.from(loginVerifier, 'base64url');
  if (saltBuf.length < 16 || saltBuf.length > 64 || verifierBuf.length !== VERIFIER_BYTES) {
    return { ok: false, error: '登录证明材料格式无效' };
  }
  return { ok: true, saltBuf, verifierBuf };
}

module.exports = {
  CHALLENGE_TTL_MS,
  MAX_CHALLENGES,
  VERIFIER_BYTES,
  PBKDF2_ITERATIONS,
  generateSalt,
  deriveVerifier,
  proofFor,
  createChallenge,
  takeChallenge,
  verifyProof,
  verifierToB64,
  verifierFromB64,
  validateLoginMaterial,
};
