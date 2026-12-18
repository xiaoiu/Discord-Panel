'use strict';
/**
 * accounts.sqlite — users, user_credentials (bound to immutable user_id),
 * password rotation history, audit log, root credential.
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
const ROLE_SCHEMA_VERSION = '2';

let db;
let txDepth = 0;

function readMetaRaw(conn, key) {
  const row = conn.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function writeMetaRaw(conn, key, value) {
  conn.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
}

function enforceSingleFounderInDb(conn) {
  const founders = conn.prepare(`SELECT id, disabled, created_at FROM users
    WHERE role = 'founder' AND hidden = 0
    ORDER BY disabled ASC, created_at ASC, id ASC`).all();
  if (founders.length <= 1) return;
  const preferredId = readMetaRaw(conn, 'initial_founder_id')
    || readMetaRaw(conn, 'initial_boss_id')
    || readMetaRaw(conn, 'initial_admin_id');
  const keep = founders.find((u) => u.id === preferredId && !u.disabled)
    || founders.find((u) => !u.disabled)
    || founders[0];
  const now = new Date().toISOString();
  for (const row of founders) {
    if (row.id !== keep.id) {
      conn.prepare("UPDATE users SET role = 'manager', updated_at = ? WHERE id = ?").run(now, row.id);
    }
  }
}

function syncSupervisorsInDb(conn) {
  conn.exec(`
    UPDATE users SET supervisor_username = NULL, supervisor_id = NULL WHERE role != 'operator';
    UPDATE users SET supervisor_id = (
      SELECT supervisor.id FROM users AS supervisor
      WHERE lower(supervisor.username) = lower(users.supervisor_username)
        AND supervisor.role = 'manager'
      LIMIT 1
    )
    WHERE role = 'operator'
      AND supervisor_id IS NULL
      AND supervisor_username IS NOT NULL;
    UPDATE users SET supervisor_username = (
      SELECT supervisor.username FROM users AS supervisor
      WHERE supervisor.id = users.supervisor_id
        AND supervisor.role = 'manager'
      LIMIT 1
    )
    WHERE role = 'operator'
      AND supervisor_id IS NOT NULL;
    UPDATE users SET supervisor_username = NULL, supervisor_id = NULL
    WHERE role = 'operator'
      AND (supervisor_id IS NULL OR supervisor_username IS NULL);
  `);
}

function backfillCredentialsTable(conn) {
  conn.exec(`
    INSERT OR IGNORE INTO user_credentials (
      user_id, password_hash, password_algo, login_salt, login_verifier,
      must_change_password, password_changed_at, updated_at
    )
    SELECT
      id,
      COALESCE(password_hash, ''),
      COALESCE(password_algo, 'scrypt'),
      login_salt,
      login_verifier,
      COALESCE(must_change_password, 0),
      password_changed_at,
      updated_at
    FROM users;
  `);
}

function migrateHierarchyRolesInDb(conn) {
  // One-time atomic migration to Founder / Manager / Operator hierarchy.
  // Because legacy 'middle' becomes 'manager' and legacy 'manager' becomes 'operator',
  // this migration MUST be gated by meta.role_schema_version === '2' so subsequent
  // boots never demote new 'manager' accounts into 'operator'.
  const version = readMetaRaw(conn, 'role_schema_version');
  if (version !== ROLE_SCHEMA_VERSION) {
    const roles = conn.prepare('SELECT DISTINCT lower(role) AS r FROM users').all().map((row) => row.r);
    const hasV1 = roles.includes('boss') || roles.includes('middle');
    const hasV0 = !hasV1 && !roles.includes('founder') && (roles.includes('admin') || roles.includes('operator'));

    if (hasV1) {
      conn.exec(`
        UPDATE users SET role = CASE lower(role)
          WHEN 'boss' THEN 'founder'
          WHEN 'admin' THEN 'founder'
          WHEN 'founder' THEN 'founder'
          WHEN 'middle' THEN 'manager'
          WHEN 'manager' THEN 'operator'
          WHEN 'operator' THEN 'operator'
          WHEN 'root' THEN 'root'
          ELSE 'operator'
        END;
      `);
    } else if (hasV0) {
      // Legacy v0 (admin -> boss -> founder, operator -> middle -> manager, manager -> manager -> operator)
      conn.exec(`
        UPDATE users SET role = CASE lower(role)
          WHEN 'admin' THEN 'founder'
          WHEN 'operator' THEN 'manager'
          WHEN 'manager' THEN 'operator'
          WHEN 'root' THEN 'root'
          ELSE 'operator'
        END;
      `);
    } else {
      conn.exec(`
        UPDATE users SET role = CASE lower(role)
          WHEN 'founder' THEN 'founder'
          WHEN 'manager' THEN 'manager'
          WHEN 'operator' THEN 'operator'
          WHEN 'root' THEN 'root'
          ELSE 'operator'
        END;
      `);
    }
    enforceSingleFounderInDb(conn);
    writeMetaRaw(conn, 'role_schema_version', ROLE_SCHEMA_VERSION);
  } else {
    conn.exec(`
      UPDATE users SET role = CASE lower(role)
        WHEN 'founder' THEN 'founder'
        WHEN 'boss' THEN 'founder'
        WHEN 'admin' THEN 'founder'
        WHEN 'manager' THEN 'manager'
        WHEN 'middle' THEN 'manager'
        WHEN 'operator' THEN 'operator'
        WHEN 'root' THEN 'root'
        ELSE 'operator'
      END;
    `);
    enforceSingleFounderInDb(conn);
  }
  syncSupervisorsInDb(conn);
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
        supervisor_id TEXT,
        supervisor_username TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        password_hash TEXT NOT NULL DEFAULT '',
        password_algo TEXT NOT NULL DEFAULT 'scrypt',
        login_salt TEXT,
        login_verifier TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        password_changed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS user_credentials (
        user_id TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL DEFAULT '',
        password_algo TEXT NOT NULL DEFAULT 'scrypt',
        login_salt TEXT,
        login_verifier TEXT,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        password_changed_at TEXT,
        updated_at TEXT NOT NULL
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
    if (!userCols.includes('supervisor_id')) {
      db.exec('ALTER TABLE users ADD COLUMN supervisor_id TEXT');
    }
    if (!userCols.includes('must_change_password')) {
      db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
    }

    migrateHierarchyRolesInDb(db);
    backfillCredentialsTable(db);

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

const USER_SELECT_SQL = `
  SELECT
    u.id,
    u.username,
    u.role,
    u.supervisor_id,
    u.supervisor_username,
    u.disabled,
    u.hidden,
    COALESCE(c.password_hash, u.password_hash, '') AS password_hash,
    COALESCE(c.password_algo, u.password_algo, 'scrypt') AS password_algo,
    COALESCE(c.login_salt, u.login_salt) AS login_salt,
    COALESCE(c.login_verifier, u.login_verifier) AS login_verifier,
    COALESCE(c.must_change_password, u.must_change_password, 0) AS must_change_password,
    u.created_at,
    u.updated_at,
    COALESCE(c.password_changed_at, u.password_changed_at) AS password_changed_at
  FROM users u
  LEFT JOIN user_credentials c ON c.user_id = u.id
`;

function rowToUser(row) {
  const role = normalizeRole(row.role);
  return {
    id: row.id,
    userId: row.id,
    username: row.username,
    role,
    supervisorId: role === 'operator' ? (row.supervisor_id || null) : null,
    supervisorUsername: role === 'operator' ? (row.supervisor_username || null) : null,
    disabled: Boolean(row.hidden ? 0 : row.disabled),
    hidden: Boolean(row.hidden),
    mustChangePassword: Boolean(row.hidden ? 0 : row.must_change_password),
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
  return getDb().prepare(`${USER_SELECT_SQL} ORDER BY u.created_at, u.username`).all().map(rowToUser);
}

/** Step 1 of UserID-decoupled auth: resolve mutable username to immutable UserID. */
function findUserIdByUsername(username) {
  const clean = String(username || '').trim();
  if (!clean) return null;
  const row = getDb().prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(clean);
  return row ? row.id : null;
}

/** Step 2 of UserID-decoupled auth: fetch password material bound to UserID. */
function getCredentialsByUserId(userId) {
  const id = String(userId || '').trim();
  if (!id) return null;
  const row = getDb().prepare(`
    SELECT
      user_id,
      password_hash,
      password_algo,
      login_salt,
      login_verifier,
      must_change_password,
      password_changed_at,
      updated_at
    FROM user_credentials
    WHERE user_id = ?
  `).get(id);
  if (!row) return null;
  return {
    userId: row.user_id,
    passwordHash: row.password_hash || '',
    passwordAlgo: row.password_algo || 'scrypt',
    loginSalt: row.login_salt || null,
    loginVerifier: row.login_verifier || null,
    mustChangePassword: Boolean(row.must_change_password),
    passwordChangedAt: row.password_changed_at || null,
    updatedAt: row.updated_at || null,
  };
}

function getUserById(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  const row = getDb().prepare(`${USER_SELECT_SQL} WHERE u.id = ?`).get(cleanId);
  return row ? rowToUser(row) : null;
}

function getUser(username) {
  const userId = findUserIdByUsername(username);
  return userId ? getUserById(userId) : null;
}

function getUserByIdentifier(idOrUsername) {
  const clean = String(idOrUsername || '').trim();
  if (!clean) return null;
  return getUserById(clean) || getUser(clean);
}

function hasFounderAccount(excludeUserId = null) {
  const row = excludeUserId
    ? getDb().prepare("SELECT 1 AS found FROM users WHERE role = 'founder' AND hidden = 0 AND id != ? LIMIT 1").get(excludeUserId)
    : getDb().prepare("SELECT 1 AS found FROM users WHERE role = 'founder' AND hidden = 0 LIMIT 1").get();
  return Boolean(row?.found);
}

function resolveSupervisorLink(conn, role, supervisorUsername, supervisorId = null) {
  if (role !== 'operator') return { supervisorId: null, supervisorUsername: null };
  if (supervisorId) {
    const sup = conn.prepare("SELECT id, username FROM users WHERE id = ? AND role = 'manager'").get(supervisorId);
    if (sup) return { supervisorId: sup.id, supervisorUsername: sup.username };
  }
  const cleanName = String(supervisorUsername || '').trim();
  if (!cleanName) return { supervisorId: null, supervisorUsername: null };
  const sup = conn.prepare("SELECT id, username FROM users WHERE username = ? COLLATE NOCASE AND role = 'manager'").get(cleanName);
  if (sup) return { supervisorId: sup.id, supervisorUsername: sup.username };
  return { supervisorId: null, supervisorUsername: cleanName };
}

function createUser({
  username,
  role,
  supervisorUsername = null,
  supervisorId = null,
  passwordHash,
  disabled = false,
  hidden = false,
  mustChangePassword = false,
  createdAt,
  id,
  loginSalt,
  loginVerifier,
}) {
  return runInTransaction((conn) => {
    const now = createdAt || new Date().toISOString();
    const userId = id || uuid();
    const normalizedRole = normalizeRole(role);
    const sup = resolveSupervisorLink(conn, normalizedRole, supervisorUsername, supervisorId);
    const mustChange = hidden ? 0 : (mustChangePassword ? 1 : 0);

    conn.prepare(`INSERT INTO users (
      id, username, role, supervisor_id, supervisor_username, disabled, hidden,
      must_change_password, password_hash, login_salt, login_verifier,
      created_at, updated_at, password_changed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      userId,
      username,
      normalizedRole,
      sup.supervisorId,
      sup.supervisorUsername,
      disabled ? 1 : 0,
      hidden ? 1 : 0,
      mustChange,
      passwordHash || '',
      loginSalt || null,
      loginVerifier || null,
      now,
      now,
      now,
    );

    conn.prepare(`INSERT INTO user_credentials (
      user_id, password_hash, password_algo, login_salt, login_verifier,
      must_change_password, password_changed_at, updated_at
    ) VALUES (?, ?, 'scrypt', ?, ?, ?, ?, ?)`).run(
      userId,
      passwordHash || '',
      loginSalt || null,
      loginVerifier || null,
      mustChange,
      now,
      now,
    );

    return getUserById(userId);
  });
}

function updateUserById(userId, patch) {
  return runInTransaction((conn) => {
    const user = getUserById(userId);
    if (!user) return null;
    const now = new Date().toISOString();
    const nextRole = normalizeRole(patch.role !== undefined ? patch.role : user.role);
    const supInputName = patch.supervisorUsername !== undefined ? patch.supervisorUsername : user.supervisorUsername;
    const supInputId = patch.supervisorId !== undefined
      ? patch.supervisorId
      : (patch.supervisorUsername !== undefined ? null : user.supervisorId);
    const sup = resolveSupervisorLink(conn, nextRole, supInputName, supInputId);
    const passwordUpdated = patch.passwordHash !== undefined || patch.loginVerifier !== undefined;
    const nextHidden = patch.hidden !== undefined ? Boolean(patch.hidden) : Boolean(user.hidden);
    const nextMustChange = nextHidden
      ? false
      : (patch.mustChangePassword !== undefined ? Boolean(patch.mustChangePassword) : Boolean(user.mustChangePassword));

    const next = {
      role: nextRole,
      supervisorId: sup.supervisorId,
      supervisorUsername: sup.supervisorUsername,
      disabled: patch.disabled !== undefined ? Boolean(patch.disabled) : user.disabled,
      hidden: nextHidden,
      mustChangePassword: nextMustChange,
      passwordHash: patch.passwordHash !== undefined ? patch.passwordHash : user.passwordHash,
      loginSalt: patch.loginSalt !== undefined ? patch.loginSalt : user.loginSalt,
      loginVerifier: patch.loginVerifier !== undefined ? patch.loginVerifier : user.loginVerifier,
      passwordChangedAt: passwordUpdated ? now : user.passwordChangedAt,
      updatedAt: now,
    };

    conn.prepare(`UPDATE users SET
      role=?, supervisor_id=?, supervisor_username=?, disabled=?, hidden=?,
      must_change_password=?, password_hash=?, login_salt=?, login_verifier=?,
      updated_at=?, password_changed_at=?
      WHERE id=?`).run(
      next.role,
      next.supervisorId,
      next.supervisorUsername,
      next.disabled ? 1 : 0,
      next.hidden ? 1 : 0,
      next.mustChangePassword ? 1 : 0,
      next.passwordHash,
      next.loginSalt,
      next.loginVerifier,
      next.updatedAt,
      next.passwordChangedAt,
      user.id,
    );

    conn.prepare(`INSERT INTO user_credentials (
      user_id, password_hash, password_algo, login_salt, login_verifier,
      must_change_password, password_changed_at, updated_at
    ) VALUES (?, ?, 'scrypt', ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      password_hash=excluded.password_hash,
      login_salt=excluded.login_salt,
      login_verifier=excluded.login_verifier,
      must_change_password=excluded.must_change_password,
      password_changed_at=excluded.password_changed_at,
      updated_at=excluded.updated_at`).run(
      user.id,
      next.passwordHash,
      next.loginSalt,
      next.loginVerifier,
      next.mustChangePassword ? 1 : 0,
      next.passwordChangedAt,
      next.updatedAt,
    );

    return getUserById(user.id);
  });
}

function updateUser(username, patch) {
  const userId = findUserIdByUsername(username);
  if (!userId) return null;
  return updateUserById(userId, patch);
}

function renameUserById(userId, newUsername) {
  return runInTransaction((conn) => {
    const user = getUserById(userId);
    if (!user) return null;
    const oldUsername = user.username;
    const now = new Date().toISOString();
    conn.prepare('UPDATE users SET username = ?, updated_at = ? WHERE id = ?').run(newUsername, now, user.id);
    if (user.role === 'manager') {
      conn.prepare(`UPDATE users SET supervisor_username = ?, supervisor_id = ?, updated_at = ?
        WHERE role = 'operator' AND (supervisor_id = ? OR lower(COALESCE(supervisor_username, '')) = lower(?))`).run(
        newUsername,
        user.id,
        now,
        user.id,
        oldUsername,
      );
    }
    conn.prepare('UPDATE password_history SET username = ? WHERE user_id = ?').run(newUsername, user.id);
    return { oldUsername, user: getUserById(user.id) };
  });
}

function deleteUserById(userId) {
  return runInTransaction((conn) => {
    const user = getUserById(userId);
    if (!user) return false;
    conn.prepare('DELETE FROM password_history WHERE user_id = ?').run(user.id);
    conn.prepare('DELETE FROM user_credentials WHERE user_id = ?').run(user.id);
    conn.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    return true;
  });
}

function deleteUser(username) {
  const userId = findUserIdByUsername(username);
  if (!userId) return false;
  return deleteUserById(userId);
}

function recordPasswordHistory(userId, username, verifierB64, action, saltB64 = null) {
  return runInTransaction((conn) => {
    conn.prepare(`INSERT INTO password_history (user_id, username, password_hash, login_salt, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      userId,
      username,
      verifierB64,
      saltB64 || null,
      action,
      new Date().toISOString(),
    );
    conn.prepare(`DELETE FROM password_history WHERE user_id = ? AND id NOT IN (
      SELECT id FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
    )`).run(userId, userId, PASSWORD_HISTORY_LIMIT);
  });
}

function listPasswordHistoryById(userId, limit = PASSWORD_HISTORY_LIMIT) {
  const safeLimit = Math.min(Math.max(Number(limit) || PASSWORD_HISTORY_LIMIT, 1), 20);
  return getDb()
    .prepare('SELECT action, created_at FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(userId, safeLimit)
    .map((r) => ({ action: r.action, createdAt: r.created_at }));
}

function listPasswordHistory(username, limit = PASSWORD_HISTORY_LIMIT) {
  const userId = findUserIdByUsername(username);
  if (!userId) return [];
  return listPasswordHistoryById(userId, limit);
}

function recentPasswordHashes(userId, limit = PASSWORD_HISTORY_LIMIT) {
  return getDb()
    .prepare('SELECT password_hash FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(userId, limit)
    .map((r) => r.password_hash);
}

function recentPasswordMaterials(userId, limit = PASSWORD_HISTORY_LIMIT) {
  const creds = getCredentialsByUserId(userId);
  const rows = getDb()
    .prepare('SELECT login_salt, password_hash FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(userId, limit);
  const out = [];
  const seenSalts = new Set();
  if (creds?.loginSalt && creds?.loginVerifier) {
    seenSalts.add(creds.loginSalt);
    out.push({ salt: creds.loginSalt, verifier: creds.loginVerifier });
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
 * SEC-14: Ensure the initial Founder identity consistently points to the
 * single active founder. Legacy meta keys are mirrored for compatibility.
 */
function ensureInitialFounderIdentityInDb() {
  return runInTransaction(() => {
    migrateHierarchyRolesInDb(getDb());
    const existingId = getMeta('initial_founder_id') || getMeta('initial_boss_id') || getMeta('initial_admin_id');
    if (existingId) {
      const existingUser = getUserById(existingId);
      if (existingUser && existingUser.role === 'founder' && !existingUser.disabled) {
        setMeta('initial_founder_id', existingUser.id);
        setMeta('initial_boss_id', existingUser.id);
        setMeta('initial_admin_id', existingUser.id);
        return { initialFounder: existingUser, initialBoss: existingUser, initialAdmin: existingUser, changed: false };
      }
    }
    const candidates = listUsers()
      .filter((u) => u.role === 'founder' && !u.disabled)
      .sort((a, b) => {
        const at = Date.parse(a.createdAt || '');
        const bt = Date.parse(b.createdAt || '');
        const aTime = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
        const bTime = Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER;
        return aTime - bTime;
      });
    const first = candidates[0] || null;
    if (!first) return { initialFounder: null, initialBoss: null, initialAdmin: null, changed: false };
    setMeta('initial_founder_id', first.id);
    setMeta('initial_boss_id', first.id);
    setMeta('initial_admin_id', first.id);
    setMeta('setup_completed', '1');
    return { initialFounder: first, initialBoss: first, initialAdmin: first, changed: true };
  });
}

function mapLegacyJsonRole(rawRole, hasV1, hasV0) {
  const lower = String(rawRole || '').trim().toLowerCase();
  if (hasV1) {
    if (lower === 'boss' || lower === 'admin' || lower === 'founder') return 'founder';
    if (lower === 'middle') return 'manager';
    if (lower === 'manager' || lower === 'operator') return 'operator';
    if (lower === 'root') return 'root';
    return 'operator';
  }
  if (hasV0) {
    if (lower === 'admin') return 'founder';
    if (lower === 'operator') return 'manager';
    if (lower === 'manager') return 'operator';
    if (lower === 'root') return 'root';
    return 'operator';
  }
  return normalizeRole(lower);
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
    const rawRoles = users.map((u) => String(u?.role || '').trim().toLowerCase());
    const hasV1 = rawRoles.includes('boss') || rawRoles.includes('middle');
    const hasV0 = !hasV1 && !rawRoles.includes('founder') && (rawRoles.includes('admin') || rawRoles.includes('operator'));

    let n = 0;
    for (const u of users) {
      if (!u?.username || (!u.passwordHash && !u.loginVerifier)) continue;
      if (getUser(u.username)) continue;
      const mappedRole = mapLegacyJsonRole(u.role, hasV1, hasV0);
      const created = createUser({
        id: typeof u.id === 'string' && u.id ? u.id : uuid(),
        username: String(u.username),
        role: mappedRole,
        supervisorUsername: mappedRole === 'operator'
          ? (u.supervisorUsername || u.middleUsername || u.supervisor || null)
          : null,
        passwordHash: u.passwordHash || '',
        loginSalt: u.loginSalt || null,
        loginVerifier: u.loginVerifier || null,
        disabled: Boolean(u.disabled),
        hidden: Boolean(u.hidden) || mappedRole === 'root',
        mustChangePassword: Boolean(u.mustChangePassword),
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
    const initialFounderId = data.initialFounderId || data.initialBossId || data.initialAdminId;
    if (initialFounderId) {
      setMeta('initial_founder_id', initialFounderId);
      setMeta('initial_boss_id', initialFounderId);
      setMeta('initial_admin_id', initialFounderId);
    }
    if (n > 0) setMeta('setup_completed', '1');
    try {
      fs.renameSync(USERS_FILE, `${USERS_FILE}.migrated-${Date.now()}`);
    } catch { /* leave in place */ }
    setMeta('migrated_from_json', '1');
    enforceSingleFounderInDb(getDb());
    syncSupervisorsInDb(getDb());
    ensureInitialFounderIdentityInDb();
    return n;
  });
}

function getInitialFounderId() {
  return getMeta('initial_founder_id') || getMeta('initial_boss_id') || getMeta('initial_admin_id');
}

function setInitialFounderId(id) {
  setMeta('initial_founder_id', id);
  setMeta('initial_boss_id', id);
  setMeta('initial_admin_id', id);
}

// Compatibility aliases for older callers/data.
const getInitialBossId = getInitialFounderId;
const setInitialBossId = setInitialFounderId;
const ensureInitialBossIdentityInDb = ensureInitialFounderIdentityInDb;
const getInitialAdminId = getInitialFounderId;
const setInitialAdminId = setInitialFounderId;
const ensureInitialAdminIdentityInDb = ensureInitialFounderIdentityInDb;

function clearSupervisorForSubordinates(managerIdOrUsername) {
  const val = String(managerIdOrUsername || '').trim();
  if (!val) return 0;
  const info = getDb().prepare(`
    UPDATE users SET supervisor_id = NULL, supervisor_username = NULL, updated_at = ?
    WHERE role = 'operator' AND (supervisor_id = ? OR lower(COALESCE(supervisor_username, '')) = lower(?))
  `).run(new Date().toISOString(), val, val);
  return Number(info?.changes || 0);
}

module.exports = {
  ACCOUNTS_DB_FILE,
  PASSWORD_HISTORY_LIMIT,
  ROLE_SCHEMA_VERSION,
  openAccountsDb,
  getDb,
  runInTransaction,
  listUsers,
  findUserIdByUsername,
  getCredentialsByUserId,
  getUser,
  getUserById,
  getUserByIdentifier,
  hasFounderAccount,
  createUser,
  updateUser,
  updateUserById,
  renameUserById,
  deleteUser,
  deleteUserById,
  recordPasswordHistory,
  listPasswordHistory,
  listPasswordHistoryById,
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
  ensureInitialFounderIdentityInDb,
  ensureInitialBossIdentityInDb,
  ensureInitialAdminIdentityInDb,
  migrateFromJson,
  getInitialFounderId,
  setInitialFounderId,
  getInitialBossId,
  setInitialBossId,
  getInitialAdminId,
  setInitialAdminId,
  clearSupervisorForSubordinates,
};
