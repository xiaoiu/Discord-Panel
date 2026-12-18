'use strict';
/**
 * Dependency-free cryptographic & lookup core for Volunteer Routing.
 * Shared by both the Web Control Panel and the Discord Bot process (no exceljs dependency).
 *
 * Security properties:
 * - Master 256-bit key in PRIVATE_DIR/volunteer-routing.key (mode 0640 for panel+bot group read)
 *   or supplied via PANEL_ROUTING_KEY / PANEL_ROUTING_KEY_FILE.
 * - HKDF-SHA256 domain separation derives independent 256-bit subkeys for:
 *     1) AES-256-GCM payload encryption (v2 envelope; v1 legacy read-compatible)
 *     2) HMAC-SHA256 blind indexing (v2 hash; v1 legacy read-compatible)
 * - Strict 12-byte IV & 16-byte GCM AuthTag enforcement.
 * - Fail-Closed lookup: if routes exist in DB and key/decryption fails, returns status: 'error'
 *   so the Bot holds outbound Make delivery instead of leaking/broadcasting.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PRIVATE_DIR, SNOWFLAKE } = require('./paths');

const CONFLICT_REASON = 'USERID同时存在于两个 Operator 的名单当中，需要进一步确认是谁的';
const ROUTING_KEY_FILE = process.env.PANEL_ROUTING_KEY_FILE
  || path.join(PRIVATE_DIR, 'volunteer-routing.key');

const HKDF_SALT = Buffer.from('discord-panel-volunteer-routing-v2', 'utf8');
const HKDF_INFO_ENC = Buffer.from('aes-256-gcm-payload-key', 'utf8');
const HKDF_INFO_MAC = Buffer.from('hmac-sha256-blind-index-key', 'utf8');

let cachedDefaultKeys = null;

function parseKeyString(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('EMPTY_ROUTING_KEY');
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const buf = Buffer.from(trimmed, 'base64url');
  if (buf.length !== 32) {
    throw new Error('INVALID_ROUTING_KEY_LENGTH');
  }
  return buf;
}

function deriveKeyBundle(masterKey) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new Error('INVALID_ROUTING_KEY_LENGTH');
  }
  const encKey = Buffer.from(crypto.hkdfSync('sha256', masterKey, HKDF_SALT, HKDF_INFO_ENC, 32));
  const macKey = Buffer.from(crypto.hkdfSync('sha256', masterKey, HKDF_SALT, HKDF_INFO_MAC, 32));
  return Object.freeze({ masterKey, encKey, macKey });
}

function resolveKeyBundle(keyOrBundle) {
  if (keyOrBundle && Buffer.isBuffer(keyOrBundle.encKey) && Buffer.isBuffer(keyOrBundle.macKey)) {
    return keyOrBundle;
  }
  if (Buffer.isBuffer(keyOrBundle)) {
    return deriveKeyBundle(keyOrBundle);
  }
  return deriveKeyBundle(ensureRoutingKey());
}

function loadRoutingKey(keyFile = ROUTING_KEY_FILE) {
  if (keyFile === ROUTING_KEY_FILE && process.env.PANEL_ROUTING_KEY) {
    return parseKeyString(process.env.PANEL_ROUTING_KEY);
  }
  const raw = fs.readFileSync(keyFile, 'utf8');
  return parseKeyString(raw);
}

function ensureRoutingKey(keyFile = ROUTING_KEY_FILE, options = {}) {
  const allowCreate = options.allowCreate !== false;
  if (cachedDefaultKeys && keyFile === ROUTING_KEY_FILE) {
    return cachedDefaultKeys.masterKey;
  }
  if (keyFile === ROUTING_KEY_FILE && process.env.PANEL_ROUTING_KEY) {
    const envBuf = parseKeyString(process.env.PANEL_ROUTING_KEY);
    cachedDefaultKeys = deriveKeyBundle(envBuf);
    return envBuf;
  }

  let keyBuf;
  try {
    keyBuf = loadRoutingKey(keyFile);
  } catch (err) {
    // NEVER overwrite an existing unreadable or malformed key file (prevents silent data destruction)
    if (err?.code !== 'ENOENT' || !allowCreate) {
      throw err;
    }
    const dir = path.dirname(keyFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    keyBuf = crypto.randomBytes(32);
    const tmp = `${keyFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${keyBuf.toString('base64url')}\n`, { mode: 0o640 });
    try { fs.chmodSync(tmp, 0o640); } catch { /* ignore */ }
    fs.renameSync(tmp, keyFile);
    try { fs.chmodSync(keyFile, 0o640); } catch { /* ignore */ }
  }

  if (keyFile === ROUTING_KEY_FILE) {
    cachedDefaultKeys = deriveKeyBundle(keyBuf);
  }
  return keyBuf;
}

function resetRoutingKeyCache() {
  cachedDefaultKeys = null;
}

function blindHash(kind, value, key = ensureRoutingKey()) {
  const bundle = resolveKeyBundle(key);
  return crypto
    .createHmac('sha256', bundle.macKey)
    .update(`${kind}:${String(value || '').trim().toLowerCase()}`)
    .digest('base64url');
}

function legacyBlindHash(kind, value, key = ensureRoutingKey()) {
  const bundle = resolveKeyBundle(key);
  return crypto
    .createHmac('sha256', bundle.masterKey)
    .update(`${kind}:${String(value || '').trim().toLowerCase()}`)
    .digest('base64url');
}

function blindHashCandidates(kind, value, key = ensureRoutingKey()) {
  const v2 = blindHash(kind, value, key);
  const v1 = legacyBlindHash(kind, value, key);
  return v2 === v1 ? [v2] : [v2, v1];
}

function encryptRoutePayload(payload, key = ensureRoutingKey()) {
  const bundle = resolveKeyBundle(key);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', bundle.encKey, iv, { authTagLength: 16 });
  const aad = Buffer.from('volunteer-route:v2', 'utf8');
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 2,
    alg: 'AES-256-GCM',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  });
}

function decryptRoutePayload(envelopeStr, key = ensureRoutingKey()) {
  const bundle = resolveKeyBundle(key);
  const env = typeof envelopeStr === 'string' ? JSON.parse(envelopeStr) : envelopeStr;
  if (!env || typeof env !== 'object' || env.alg !== 'AES-256-GCM') {
    throw new Error('INVALID_ROUTE_ENVELOPE');
  }
  if (env.v !== 1 && env.v !== 2) {
    throw new Error('UNSUPPORTED_ROUTE_ENVELOPE_VERSION');
  }
  if (typeof env.iv !== 'string' || typeof env.tag !== 'string' || typeof env.ct !== 'string') {
    throw new Error('MALFORMED_ROUTE_ENVELOPE_FIELDS');
  }
  const iv = Buffer.from(env.iv, 'base64url');
  const tag = Buffer.from(env.tag, 'base64url');
  const ct = Buffer.from(env.ct, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('INVALID_GCM_IV_OR_TAG_LENGTH');
  }
  const activeKey = env.v === 2 ? bundle.encKey : bundle.masterKey;
  const decipher = crypto.createDecipheriv('aes-256-gcm', activeKey, iv, { authTagLength: 16 });
  if (env.v === 2) {
    decipher.setAAD(Buffer.from('volunteer-route:v2', 'utf8'));
  }
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

function isFounder(role) {
  return role === 'root' || role === 'founder' || role === 'boss' || role === 'admin';
}

const isBoss = isFounder;

function isDailyRole(role) {
  return role === 'root' || role === 'founder' || role === 'boss' || role === 'middle'
    || role === 'manager' || role === 'admin' || role === 'operator';
}

// Compatibility alias; the hierarchy now has founder/manager/operator daily roles.
const isManagerOrBoss = isDailyRole;

function lookupUserRouting(db, userId, keyFile = ROUTING_KEY_FILE, options = {}) {
  const uid = String(userId || '').trim();
  if (!SNOWFLAKE.test(uid)) {
    return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
  }

  let routeCount = 0;
  try {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM volunteer_routes').get();
    routeCount = Number(row?.cnt || 0);
  } catch {
    return {
      status: 'error',
      reason: 'ROUTING_TABLE_READ_FAILED',
      routes: [],
      managers: [],
      conflictReason: null,
    };
  }

  if (routeCount === 0) {
    return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
  }

  let bundle;
  try {
    const master = options.allowCreate === false
      ? loadRoutingKey(keyFile)
      : ensureRoutingKey(keyFile, { allowCreate: options.allowCreate !== false });
    bundle = deriveKeyBundle(master);
  } catch (err) {
    return {
      status: 'error',
      reason: err?.code === 'EACCES' ? 'ROUTING_KEY_PERMISSION_DENIED' : 'ROUTING_KEY_UNAVAILABLE',
      routes: [],
      managers: [],
      conflictReason: null,
    };
  }

  const [v2Hash, v1Hash] = blindHashCandidates('uid', uid, bundle);
  const rows = v1Hash
    ? db
      .prepare('SELECT id, encrypted_payload, created_at, updated_at FROM volunteer_routes WHERE user_id_hash IN (?, ?) ORDER BY created_at ASC')
      .all(v2Hash, v1Hash)
    : db
      .prepare('SELECT id, encrypted_payload, created_at, updated_at FROM volunteer_routes WHERE user_id_hash = ? ORDER BY created_at ASC')
      .all(v2Hash);

  if (!rows.length) {
    // Canary: with a wrong/rotated key every blind index silently misses, which would look like
    // "unmatched" and let conflict/dedicated routes be bypassed. Prove the key still opens real data.
    const sample = db
      .prepare('SELECT encrypted_payload FROM volunteer_routes ORDER BY updated_at DESC LIMIT 1')
      .get();
    if (sample) {
      try {
        decryptRoutePayload(sample.encrypted_payload, bundle);
      } catch {
        return {
          status: 'error',
          reason: 'ROUTING_KEY_MISMATCH',
          routes: [],
          managers: [],
          conflictReason: null,
        };
      }
    }
    return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
  }

  const routes = [];
  for (const row of rows) {
    let payload;
    try {
      payload = decryptRoutePayload(row.encrypted_payload, bundle);
    } catch {
      // Fail-Closed: any corrupted/tampered matching ciphertext row halts forwarding
      return {
        status: 'error',
        reason: 'ROUTING_ROW_DECRYPT_FAILED',
        routes: [],
        managers: [],
        conflictReason: null,
      };
    }
    if (String(payload.userId) === uid) {
      routes.push({
        id: row.id,
        userId: uid,
        volunteerName: String(payload.volunteerName || ''),
        managerUsername: String(payload.managerUsername || ''),
        webhookTargetId: String(payload.webhookTargetId || ''),
        note: String(payload.note || ''),
      });
    }
  }

  const managers = [...new Set(routes.map((r) => r.managerUsername).filter(Boolean))];
  if (managers.length > 1) {
    return {
      status: 'conflict',
      routes,
      managers,
      conflictReason: CONFLICT_REASON,
    };
  }
  if (managers.length === 1) {
    return {
      status: 'matched',
      routes,
      managers,
      manager: managers[0],
      webhookTargetId: routes[0]?.webhookTargetId || '',
      conflictReason: null,
    };
  }
  return { status: 'unmatched', routes: [], managers: [], conflictReason: null };
}

module.exports = {
  CONFLICT_REASON,
  ROUTING_KEY_FILE,
  deriveKeyBundle,
  loadRoutingKey,
  ensureRoutingKey,
  resetRoutingKeyCache,
  blindHash,
  legacyBlindHash,
  blindHashCandidates,
  encryptRoutePayload,
  decryptRoutePayload,
  isBoss,
  isDailyRole,
  isManagerOrBoss,
  lookupUserRouting,
};
