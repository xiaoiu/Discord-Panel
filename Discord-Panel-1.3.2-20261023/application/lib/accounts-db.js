'use strict';
/**
 * accounts.sqlite — users, password rotation history, audit log, root credential.
 * Lives under PRIVATE_DIR (0600). JSON panel-users.json is migrated on boot.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { PRIVATE_DIR, USERS_FILE, SNOWFLAKE } = require('./paths');

const ACCOUNTS_DB_FILE = path.join(PRIVATE_DIR, 'accounts.sqlite');
const PASSWORD_HISTORY_LIMIT = 5;

let db;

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
  db = new DatabaseSync(ACCOUNTS_DB_FILE);
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      role TEXT NOT NULL,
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

  // Additive migration for databases created before login_verifier existed.
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('login_salt')) {
    db.exec('ALTER TABLE users ADD COLUMN login_salt TEXT');
  }
  if (!userCols.includes('login_verifier')) {
    db.exec('ALTER TABLE users ADD COLUMN login_verifier TEXT');
  }
  ensureDbPermissions(ACCOUNTS_DB_FILE);
  return db;
}

function getDb() {
  return openAccountsDb();
}

function uuid() {
  return crypto.randomUUID();
}

function rowToUser(row) {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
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
  const row = getDb().prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username);
  return row ? rowToUser(row) : null;
}

function getUserById(id) {
  const row = getDb().prepare('SELECT * FROM users WHERE id = ?').get(id);
  return row ? rowToUser(row) : null;
}

function createUser({ username, role, passwordHash, disabled = false, hidden = false, createdAt, id, loginSalt, loginVerifier }) {
  const now = createdAt || new Date().toISOString();
  const userId = id || uuid();
  getDb().prepare(`INSERT INTO users (id, username, role, disabled, hidden, password_hash, login_salt, login_verifier, created_at, updated_at, password_changed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    userId,
    username,
    role,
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
}

function updateUser(username, patch) {
  const user = getUser(username);
  if (!user) return null;
  const now = new Date().toISOString();
  const next = {
    role: patch.role !== undefined ? patch.role : user.role,
    disabled: patch.disabled !== undefined ? Boolean(patch.disabled) : user.disabled,
    hidden: patch.hidden !== undefined ? Boolean(patch.hidden) : Boolean(user.hidden),
    passwordHash: patch.passwordHash !== undefined ? patch.passwordHash : user.passwordHash,
    loginSalt: patch.loginSalt !== undefined ? patch.loginSalt : user.loginSalt,
    loginVerifier: patch.loginVerifier !== undefined ? patch.loginVerifier : user.loginVerifier,
    passwordChangedAt: (patch.passwordHash !== undefined || patch.loginVerifier !== undefined) ? now : user.passwordChangedAt,
    updatedAt: now,
  };
  getDb().prepare(`UPDATE users SET role=?, disabled=?, hidden=?, password_hash=?, login_salt=?, login_verifier=?, updated_at=?, password_changed_at=? WHERE id=?`).run(
    next.role,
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
}

function deleteUser(username) {
  const user = getUser(username);
  if (!user) return false;
  getDb().prepare('DELETE FROM password_history WHERE user_id = ?').run(user.id);
  getDb().prepare('DELETE FROM users WHERE id = ?').run(user.id);
  return true;
}

function recordPasswordHistory(userId, username, verifierB64, action) {
  getDb().prepare(`INSERT INTO password_history (user_id, username, password_hash, action, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(
    userId,
    username,
    verifierB64,
    action,
    new Date().toISOString(),
  );
  // keep last N
  getDb().prepare(`DELETE FROM password_history WHERE user_id = ? AND id NOT IN (
    SELECT id FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
  )`).run(userId, userId, PASSWORD_HISTORY_LIMIT);
}

function listPasswordHistory(username, limit = PASSWORD_HISTORY_LIMIT) {
  const user = getUser(username);
  if (!user) return [];
  return getDb()
    .prepare('SELECT action, created_at FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(user.id, limit)
    .map((r) => ({ action: r.action, createdAt: r.created_at }));
}

function recentPasswordHashes(userId, limit = PASSWORD_HISTORY_LIMIT) {
  return getDb()
    .prepare('SELECT password_hash FROM password_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(userId, limit)
    .map((r) => r.password_hash);
}

function audit({ actor, action, target, ip, detail, result = 'ok' }) {
  getDb().prepare(`INSERT INTO audit_log (ts, actor, action, target, ip, detail, result)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    new Date().toISOString(),
    actor || null,
    action,
    target || null,
    ip || null,
    detail ? JSON.stringify(detail).slice(0, 2000) : null,
    result,
  );
}

function listAuditLog({ limit = 50, beforeId } = {}) {
  const rows = beforeId
    ? getDb().prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?').all(beforeId, limit)
    : getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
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

function getMeta(key) {
  const row = getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  getDb().prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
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
    // Strip UTF-8 BOM if present (PowerShell / Windows editors).
    const raw = fs.readFileSync(USERS_FILE, 'utf8').replace(/^﻿/, '');
    data = JSON.parse(raw);
  } catch (error) {
    console.error('[accounts] panel-users.json parse failed; not migrating', {
      code: error?.code || null,
      message: String(error?.message || error).slice(0, 120),
    });
    return 0; // do NOT mark migrated so it can be retried after a fix
  }
  const users = Array.isArray(data.users) ? data.users : [];
  let n = 0;
  for (const u of users) {
    if (!u?.username || !u.passwordHash) continue;
    if (getUser(u.username)) continue;
    createUser({
      id: typeof u.id === 'string' && u.id ? u.id : uuid(),
      username: String(u.username),
      role: u.role === 'root' ? 'root' : u.role === 'admin' ? 'admin' : u.role === 'manager' ? 'manager' : 'operator',
      passwordHash: u.passwordHash,
      disabled: Boolean(u.disabled),
      hidden: Boolean(u.hidden) || u.role === 'root',
      createdAt: u.createdAt || new Date().toISOString(),
    });
    recordPasswordHistory(getUser(u.username).id, String(u.username), u.passwordHash, 'import');
    n += 1;
  }
  if (data.initialAdminId) setMeta('initial_admin_id', data.initialAdminId);
  // keep original file as backup, do not delete
  try {
    fs.renameSync(USERS_FILE, `${USERS_FILE}.migrated-${Date.now()}`);
  } catch { /* leave in place */ }
  setMeta('migrated_from_json', '1');
  return n;
}

function getInitialAdminId() {
  return getMeta('initial_admin_id');
}

function setInitialAdminId(id) {
  setMeta('initial_admin_id', id);
}

module.exports = {
  ACCOUNTS_DB_FILE,
  PASSWORD_HISTORY_LIMIT,
  openAccountsDb,
  getDb,
  listUsers,
  getUser,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  recordPasswordHistory,
  listPasswordHistory,
  recentPasswordHashes,
  audit,
  listAuditLog,
  saveServerKey,
  loadServerKey,
  saveRootEnvelope,
  loadRootEnvelope,
  markRootClaimed,
  clearRootEnvelope,
  getMeta,
  setMeta,
  migrateFromJson,
  getInitialAdminId,
  setInitialAdminId,
};
