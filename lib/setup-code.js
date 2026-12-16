'use strict';
const crypto = require('node:crypto');

// Setup verification code: proves the person running first-run setup is the
// deployer. The plaintext code is only ever sent by Discord DM to the bot
// application owner and printed to the server log; storage keeps a salted
// SHA-256 hash only.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
const CODE_LENGTH = 8;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 60 * 1000;
const META_KEY = 'setup_code_state';

function generateCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function normalizeCode(input) {
  return String(input || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

function hashCode(salt, code) {
  return crypto.createHash('sha256').update(`${salt}:${normalizeCode(code)}`).digest('hex');
}

function createState(code, now = Date.now()) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    salt,
    hash: hashCode(salt, code),
    expiresAt: now + CODE_TTL_MS,
    attempts: 0,
    lastSentAt: now,
  };
}

// Returns { ok, reason } and mutates state.attempts on a wrong guess.
// reason: 'ok' | 'missing' | 'expired' | 'exhausted' | 'mismatch'
function verifyState(state, input, now = Date.now()) {
  if (!state || !state.hash || !state.salt) return { ok: false, reason: 'missing' };
  if (now > state.expiresAt) return { ok: false, reason: 'expired' };
  if (state.attempts >= MAX_ATTEMPTS) return { ok: false, reason: 'exhausted' };
  const candidate = Buffer.from(hashCode(state.salt, input), 'hex');
  const expected = Buffer.from(state.hash, 'hex');
  const match = candidate.length === expected.length
    && crypto.timingSafeEqual(candidate, expected);
  if (!match) {
    state.attempts += 1;
    return { ok: false, reason: state.attempts >= MAX_ATTEMPTS ? 'exhausted' : 'mismatch' };
  }
  return { ok: true, reason: 'ok' };
}

/**
 * Manager with injected storage / clock / sender so it is unit-testable.
 * storage: { get(): string|null, set(value: string|null): void }
 * sendDm(code): Promise<{ sent: boolean, reason?: string }>
 * log(message): void  (server log; receives the plaintext code by design)
 */
function createSetupCodeManager({ storage, sendDm, log = console.info, now = () => Date.now() }) {
  function readState() {
    try {
      const raw = storage.get();
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function writeState(state) {
    storage.set(state ? JSON.stringify(state) : null);
  }

  async function requestCode() {
    const at = now();
    const existing = readState();
    if (existing && at - existing.lastSentAt < RESEND_COOLDOWN_MS) {
      return {
        ok: false,
        reason: 'cooldown',
        retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - (at - existing.lastSentAt)) / 1000),
      };
    }
    const code = generateCode();
    writeState(createState(code, at)); // replaces any previous code immediately
    log(`[setup] Verification code: ${code} (valid 10 minutes). `
      + 'If the Discord DM to the bot application owner did not arrive, use this code.');
    let dm = { sent: false, reason: 'not-attempted' };
    try {
      dm = await sendDm(code);
    } catch (error) {
      dm = { sent: false, reason: String(error?.message || 'dm-failed').slice(0, 120) };
    }
    if (!dm.sent) {
      log(`[setup] Could not DM the verification code to the bot application owner (${dm.reason || 'unknown'}). `
        + 'The code printed above still works.');
    }
    return { ok: true, dmSent: Boolean(dm.sent), expiresInSeconds: CODE_TTL_MS / 1000 };
  }

  // Verify and, on success, consume the code so it cannot be reused.
  function verifyAndConsume(input) {
    const state = readState();
    const result = verifyState(state, input, now());
    if (result.ok) {
      writeState(null);
    } else if (state) {
      // Persist the incremented attempt counter; drop dead codes.
      writeState(result.reason === 'expired' || result.reason === 'exhausted' ? null : state);
    }
    return result;
  }

  function clear() {
    writeState(null);
  }

  return { requestCode, verifyAndConsume, clear };
}

module.exports = {
  CODE_LENGTH,
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  RESEND_COOLDOWN_MS,
  META_KEY,
  generateCode,
  normalizeCode,
  hashCode,
  createState,
  verifyState,
  createSetupCodeManager,
};
