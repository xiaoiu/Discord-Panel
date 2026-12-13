'use strict';
/**
 * accounts.sqlite — users, password rotation history, audit log, root credential.
 * Lives under PRIVATE_DIR (strict 0600). JSON panel-users.json is migrated on boot.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PRIVATE_DIR, USERS_FILE } = require('./paths');
const { normalizeRole } = require('./access-policy');

const ACCOUNTS_DB_FILE = path.join(PRIVATE_DIR, 'accounts.sqlite');
const PASSWORD_HISTORY_LIMIT = 5;

let db;
let txDepth = 0;

function migrateHierarchyRolesInDb(conn) {
  // Idempotent legacy migration: admin->boss, operator->middle,
  // manager->manager. Unknown legacy values fall back to manager rather than
  // being elevated. Only managers may carry a supervisor (their middle).
  conn.exec(`
    UPDATE users SET role = CASE lower(role)
      WHEN 'admin' THEN 'boss'
      WHEN 'operator' THEN 'middle'
      WHEN 'manager' THEN 'manager'
      WHEN 'boss' THEN 'boss'
      WHEN 'middle' THEN 'middle'
      WHEN 'root' THEN 'root'
      ELSE 'manager'
    END;
    UPDATE users SET supervisor_username = NULL WHERE role != 'manager';
    UPDATE users SET supervisor_username = NULL
      WHERE role = 'manager'
        AND supervisor_username IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM users AS supervisor
          WHERE lower(supervisor.username) = lower(users.supervisor_username)
            AND supervisor.role = 'middle'
        );
  `);
}

function ensureDbPermissions(file) {
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      const info = fs.statSync(f);
      if (typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o777) !== 0o600) {
        fs.chmodSync(f, 0o600);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

function openAccountsDb() {
  if (db) return db;
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o750 });
  const prevUmask = process.umask(0o077);
  try {
    db = new DatabaseSync(ACCOUNTS_DB_FILE);
    db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        role TEXT NOT NULL,
        supervisor_username TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        password_hash TEXT NOT NULL DEFAULT '',
        password_algo TEXT NOT NULL DEFAULT 'scrypt',
        login_salt TEXT,
        login_verifier TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        password_changed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS password_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        login_salt TEXT,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pw_hist_user ON password_history(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        actor TEXT,
        action TEXT NOT NULL,
        target TEXT,
        ip TEXT,
        detail TEXT,
        result TEXT NOT NULL DEFAULT 'ok'
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);

      CREATE TABLE IF NOT EXISTS root_credentials (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        envelope_json TEXT NOT NULL,
        server_key_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        claimed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS server_keys (
        id TEXT PRIMARY KEY,
        public_pem TEXT NOT NULL,
        private_pem TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );`);

    const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    if (!userCols.includes('login_salt')) {
      db.exec('ALTER TABLE users ADD COLUMN login_salt TEXT');
    }
    if (!userCols.includes('login_verifier')) {
      db.exec('ALTER TABLE users ADD COLUMN login_verifier TEXT');
    }
    if (!userCols.includes('supervisor_username')) {
      db.exec('ALTER TABLE users ADD COLUMN supervisor_username TEXT');
    }
    migrateHierarchyRolesInDb(db);

    const histCols = db.prepare('PRAGMA table_info(password_history)').all().map((c) => c.name);
    if (!histCols.includes('login_salt')) {
      db.exec('ALTER TABLE password_history ADD COLUMN login_salt TEXT');
    }

    ensureDbPermissions(ACCOUNTS_DB_FILE);
  } finally {
    process.umask(prevUmask);
  }
  return db;
}

function getDb() {
  return openAccountsDb();
}

function runInTransaction(fn) {
  const conn = getDb();
  if (txDepth > 0) {
    return fn(conn);
  }
  conn.exec('BEGIN IMMEDIATE');
  txDepth += 1;
  try {
    const result = fn(conn);
    conn.exec('COMMIT');
    return result;
  } catch (err) {
    try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    txDepth -= 1;
    try { ensureDbPermissions(ACCOUNTS_DB_FILE); } catch { /* ignore */ }
  }
}

function uuid() {
  return crypto.randomUUID();
}

function rowToUser(row) {
  return {
    id: row.id,
    username: row.username,
    role: normalizeRole(row.role),
    supervisorUsername: normalizeRole(row.role) === 'manager' ? (row.supervisor_username || null) : null,
    disabled: Boolean(row.hidden ? 0 : row.disabled),
    hidden: Boolean(row.hidden),
    passwordHash: row.password_hash,
    passwordAlgo: row.password_algo,
    loginSalt: row.login_salt,
    loginVerifier: row.login_verifier,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    passwordChangedAt: row.password_changed_at,
  };
}

function listUsers() {
  return getDb().prepare('SELECT * FROM users ORDER BY created_at, username').all().map(rowToUser);
}

function getUser(username) {
  const row = getDb().prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(String(username || ''));
  return row ? rowToUser(row) : null;
}

function getUserById(id) {
  const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
  return row ? rowToUser(row) : null;
}

function createUser({ username, role, supervisorUsername = null, passwordHash, disabled = false, hidden = false, createdAt, id, loginSalt, loginVerifier }) {
  return runInTransaction(() => {
    const now = createdAt || new Date().toISOString();
    const userId = id || uuid();
    const normalizedRole = normalizeRole(role);
    getDb().prepare(`INSERT INTO users (id, username, role, supervisor_username, disabled, hidden, password_hash, login_salt, login_verifier, created_at, updated_at, password_changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      userId,
      username,
      normalizedRole,
      normalizedRole === 'manager' ? (supervisorUsername || null) : null,
      disabled ? 1 : 0,
      hidden ? 1 : 0,
      passwordHash || '',
      loginSalt || null,
      loginVerifier || null,
      now,
      now,
      now,
    );
    return getUserById(userId);
  });
}

function updateUser(username, patch) {
  return runInTransaction(() => {
    const user = getUser(username);
    if (!user) return null;
    const now = new Date().toISOString();
    const nextRole = normalizeRole(patch.role !== undefined ? patch.role : user.role);
    const next = {
      role: nextRole,
      supervisorUsername: nextRole === 'manager'
        ? (patch.supervisorUsername !== undefined ? (patch.supervisorUsername || null) : user.supervisorUsername)
        : null,
      disabled: patch.disabled !== undefined ? Boolean(patch.disabled) : user.disabled,
      hidden: patch.hidden !== undefined ? Boolean(patch.hidden) : Boolean(user.hidden),
      passwordHash: patch.passwordHash !== undefined ? patch.passwordHash : user.passwordHash,
      loginSalt: patch.loginSalt !== undefined ? patch.loginSalt : user.loginSalt,
      loginVerifier: patch.loginVerifier !== undefined ? patch.loginVerifier : user.loginVerifier,
      passwordChangedAt: (patch.passwordHash !== undefined || patch.loginVerifier !== undefined) ? now : user.passwordChangedAt,
      updatedAt: now,
    };
    getDb().prepare('UPDATE users SET role=?, supervisor_username=?, disabled=?, hidden=?, password_hash=?, login_salt=?, login_verifier=?, updated_at=?, password_changed_at=? WHERE id=?').run(
      next.role,
      next.supervisorUsername,
      next.disabled ? 1 : 0,
      next.hidden ? 1 : 0,
      next.passwordHash,
      next.loginSalt,
      next.loginVerifier,
      next.updatedAt,
      next.passwordChangedAt,
      user.id,
    );
    return getUserById(user.id);
  });
}

function deleteUser(username) {
  return runInTransaction(() => {
    const user = getUser(username);
    if (!user) return false;
    getDb().prepare('DELETE FROM password_history WHERE user_id = ?').run(user.id);
    getDb().prepare('DELETE FROM users WHERE id = ?').run(user.id);
    return true;
  });
}

function recordPasswordHistory(userId, username, verifierB64, action, saltB64 = null) {
  return runInTransaction(() => {
    getDb().prepare(`INSERT INTO password_history (user_id, username, password_hash, login_salt, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      userId,
      username,
      verifierB64,
      saltB64 || null,
      action,
      new Date().toISOString(),
    );
    getDb().prepare(`DELETE FROM password_history WHERE user_id = ? AND id NOT IN (
      SELECT id FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
    )`).run(userId, userId, PASSWORD_HISTORY_LIMIT);
  });
}

function listPasswordHistory(username, limit = PASSWORD_HISTORY_LIMIT) {
  const user = getUser(username);
  if (!user) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || PASSWORD_HISTORY_LIMIT, 1), 20);
  return getDb()
    .prepare('SELECT action, created_at FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(user.id, safeLimit)
    .map((r) => ({ action: r.action, createdAt: r.created_at }));
}

function recentPasswordHashes(userId, limit = PASSWORD_HISTORY_LIMIT) {
  return getDb()
    .prepare('SELECT password_hash FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(userId, limit)
    .map((r) => r.password_hash);
}

function recentPasswordMaterials(userId, limit = PASSWORD_HISTORY_LIMIT) {
  const user = getUserById(userId);
  const rows = getDb()
    .prepare('SELECT login_salt, password_hash FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(userId, limit);
  const out = [];
  const seenSalts = new Set();
  if (user?.loginSalt && user?.loginVerifier) {
    seenSalts.add(user.loginSalt);
    out.push({ salt: user.loginSalt, verifier: user.loginVerifier });
  }
  for (const r of rows) {
    if (r.login_salt && r.password_hash && !seenSalts.has(r.login_salt)) {
      seenSalts.add(r.login_salt);
      out.push({ salt: r.login_salt, verifier: r.password_hash });
    }
    if (out.length >= limit) break;
  }
  return out;
}

function audit({ actor, action, target, ip, detail, result = 'ok' }) {
  getDb().prepare(`INSERT INTO audit_log (ts, actor, action, target, ip, detail, result)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    new Date().toISOString(),
    actor || null,
    String(action || 'unknown').slice(0, 80),
    target ? String(target).slice(0, 128) : null,
    ip ? String(ip).slice(0, 80) : null,
    detail ? JSON.stringify(detail).slice(0, 2000) : null,
    result,
  );
}

function listAuditLog({ limit = 50, beforeId, visibleUsernames = null } = {}) {
  const safeLimit = Number.isInteger(limit) && limit >= 1 && limit <= 200 ? limit : 50;
  const hasBefore = Number.isInteger(beforeId) && beforeId > 0;
  const scoped = Array.isArray(visibleUsernames);
  const scopeKeys = scoped
    ? [...new Set(visibleUsernames.map((name) => String(name || '').trim().toLowerCase()).filter(Boolean))]
    : [];
  if (scoped && scopeKeys.length === 0) return [];
  const scopeClause = scoped
    ? ` AND (lower(COALESCE(actor, '')) IN (${scopeKeys.map(() => '?').join(', ')})
        OR lower(COALESCE(target, '')) IN (${scopeKeys.map(() => '?').join(', ')}))`
    : '';
  const scopeParams = scoped ? [...scopeKeys, ...scopeKeys] : [];
  const rows = hasBefore
    ? getDb().prepare(`SELECT * FROM audit_log WHERE id < ?${scopeClause} ORDER BY id DESC LIMIT ?`).all(beforeId, ...scopeParams, safeLimit)
    : getDb().prepare(`SELECT * FROM audit_log WHERE 1 = 1${scopeClause} ORDER BY id DESC LIMIT ?`).all(...scopeParams, safeLimit);
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    actor: r.actor,
    action: r.action,
    target: r.target,
    ip: r.ip,
    detail: (() => { try { return r.detail ? JSON.parse(r.detail) : null; } catch { return r.detail; } })(),
    result: r.result,
  }));
}

function saveServerKey({ publicPem, privatePem, fingerprint }) {
  getDb().prepare(`INSERT INTO server_keys (id, public_pem, private_pem, fingerprint, created_at)
    VALUES ('primary', ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET public_pem=excluded.public_pem, private_pem=excluded.private_pem, fingerprint=excluded.fingerprint`).run(
    publicPem,
    privatePem,
    fingerprint,
    new Date().toISOString(),
  );
}

function loadServerKey() {
  return getDb().prepare("SELECT * FROM server_keys WHERE id = 'primary'").get() || null;
}

function saveRootEnvelope(envelopeJson, serverKeyFingerprint) {
  getDb().prepare(`INSERT INTO root_credentials (id, envelope_json, server_key_fingerprint, created_at, claimed_at)
    VALUES (1, ?, ?, ?, NULL)
    ON CONFLICT(id) DO UPDATE SET envelope_json=excluded.envelope_json,
      server_key_fingerprint=excluded.server_key_fingerprint,
      created_at=excluded.created_at,
      claimed_at=NULL`).run(
    envelopeJson,
    serverKeyFingerprint,
    new Date().toISOString(),
  );
}

function loadRootEnvelope() {
  return getDb().prepare('SELECT * FROM root_credentials WHERE id = 1').get() || null;
}

function markRootClaimed() {
  getDb().prepare('UPDATE root_credentials SET claimed_at = ? WHERE id = 1').run(new Date().toISOString());
}

function clearRootEnvelope() {
  getDb().prepare('DELETE FROM root_credentials WHERE id = 1').run();
}

function consumeRootEnvelopeAtomically() {
  const info = getDb().prepare('DELETE FROM root_credentials WHERE id = 1 AND claimed_at IS NULL').run();
  return Number(info?.changes || 0) === 1;
}

function getMeta(key) {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  getDb().prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
}

/**
 * SEC-14: Ensure the initial BOSS identity consistently points to the
 * earliest active boss. The legacy meta key is retained for compatibility
 * and mirrored to initial_boss_id.
 */
function ensureInitialBossIdentityInDb() {
  return runInTransaction(() => {
    migrateHierarchyRolesInDb(getDb());
    const existingId = getMeta('initial_boss_id') || getMeta('initial_admin_id');
    if (existingId) {
      const existingUser = getUserById(existingId);
      if (existingUser && existingUser.role === 'boss' && !existingUser.disabled) {
        setMeta('initial_boss_id', existingUser.id);
        setMeta('initial_admin_id', existingUser.id);
        return { initialBoss: existingUser, initialAdmin: existingUser, changed: false };
      }
    }
    const candidates = listUsers()
      .filter((u) => u.role === 'boss' && !u.disabled)
      .sort((a, b) => {
        const at = Date.parse(a.createdAt || '');
        const bt = Date.parse(b.createdAt || '');
        const aTime = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
        const bTime = Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER;
        return aTime - bTime;
      });
    const first = candidates[0] || null;
    if (!first) return { initialBoss: null, initialAdmin: null, changed: false };
    setMeta('initial_boss_id', first.id);
    setMeta('initial_admin_id', first.id);
    setMeta('setup_completed', '1');
    return { initialBoss: first, initialAdmin: first, changed: true };
  });
}

/** Import legacy panel-users.json once. Returns count migrated. */
function migrateFromJson() {
  const already = getMeta('migrated_from_json');
  if (already) return 0;
  if (!fs.existsSync(USERS_FILE)) {
    setMeta('migrated_from_json', '1');
    return 0;
  }
  let data;
  try {
    const raw = fs.readFileSync(USERS_FILE, 'utf8').replace(/^\uFEFF/, '');
    data = JSON.parse(raw);
  } catch (error) {
    console.error('[accounts] panel-users.json parse failed; not migrating', {
      code: error?.code || null,
      message: String(error?.message || error).slice(0, 120),
    });
    return 0;
  }
  return runInTransaction(() => {
    const users = Array.isArray(data.users) ? data.users : [];
    let n = 0;
    for (const u of users) {
      if (!u?.username || (!u.passwordHash && !u.loginVerifier)) continue;
      if (getUser(u.username)) continue;
      const created = createUser({
        id: typeof u.id === 'string' && u.id ? u.id : uuid(),
        username: String(u.username),
        role: normalizeRole(u.role),
        supervisorUsername: normalizeRole(u.role) === 'manager'
          ? (u.supervisorUsername || u.middleUsername || u.supervisor || null)
          : null,
        passwordHash: u.passwordHash || '',
        loginSalt: u.loginSalt || null,
        loginVerifier: u.loginVerifier || null,
        disabled: Boolean(u.disabled),
        hidden: Boolean(u.hidden) || u.role === 'root',
        createdAt: u.createdAt || new Date().toISOString(),
      });
      recordPasswordHistory(
        created.id,
        String(u.username),
        u.loginVerifier || u.passwordHash,
        'import',
        u.loginSalt || null,
      );
      n += 1;
    }
    const initialBossId = data.initialBossId || data.initialAdminId;
    if (initialBossId) {
      setMeta('initial_boss_id', initialBossId);
      setMeta('initial_admin_id', initialBossId);
    }
    if (n > 0) setMeta('setup_completed', '1');
    try {
      fs.renameSync(USERS_FILE, `${USERS_FILE}.migrated-${Date.now()}`);
    } catch { /* leave in place */ }
    setMeta('migrated_from_json', '1');
    migrateHierarchyRolesInDb(getDb());
    ensureInitialBossIdentityInDb();
    return n;
  });
}

function getInitialBossId() {
  return getMeta('initial_boss_id') || getMeta('initial_admin_id');
}

function setInitialBossId(id) {
  setMeta('initial_boss_id', id);
  setMeta('initial_admin_id', id);
}

// Compatibility aliases for older callers/data.
function getInitialAdminId() {
  return getInitialBossId();
}

function setInitialAdminId(id) {
  setInitialBossId(id);
}

function ensureInitialAdminIdentityInDb() {
  return ensureInitialBossIdentityInDb();
}

function clearSupervisorForSubordinates(middleUsername) {
  const info = getDb().prepare(
    "UPDATE users SET supervisor_username = NULL, updated_at = ? WHERE role = 'manager' AND lower(COALESCE(supervisor_username, '')) = lower(?)",
  ).run(new Date().toISOString(), String(middleUsername || ''));
  return Number(info?.changes || 0);
}

module.exports = {
  ACCOUNTS_DB_FILE,
  PASSWORD_HISTORY_LIMIT,
  openAccountsDb,
  getDb,
  runInTransaction,
  listUsers,
  getUser,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  recordPasswordHistory,
  listPasswordHistory,
  recentPasswordHashes,
  recentPasswordMaterials,
  audit,
  listAuditLog,
  saveServerKey,
  loadServerKey,
  saveRootEnvelope,
  loadRootEnvelope,
  markRootClaimed,
  clearRootEnvelope,
  consumeRootEnvelopeAtomically,
  getMeta,
  setMeta,
  migrateHierarchyRolesInDb,
  ensureInitialBossIdentityInDb,
  ensureInitialAdminIdentityInDb,
  migrateFromJson,
  getInitialBossId,
  setInitialBossId,
  getInitialAdminId,
  setInitialAdminId,
  clearSupervisorForSubordinates,
};
