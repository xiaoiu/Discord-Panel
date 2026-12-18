'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { STATE_DIR, SHARED_DIR, PRIVATE_DIR, DEFAULT_HISTORY_DB_FILE } = require('./lib/paths');

const RECEIVED_MESSAGES_PRELUDE = `PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;`;

const RECEIVED_MESSAGES_TABLES_DDL = `CREATE TABLE IF NOT EXISTS received_messages (
  message_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  parent_id TEXT,
  created_at TEXT NOT NULL,
  user_id TEXT NOT NULL,
  author_bot INTEGER NOT NULL DEFAULT 0,
  username TEXT,
  global_name TEXT,
  server_nickname TEXT,
  display_name TEXT,
  volunteer_name TEXT,
  name_source TEXT,
  content TEXT NOT NULL DEFAULT '',
  bot_mentioned INTEGER NOT NULL DEFAULT 0,
  content_for_make TEXT,
  processing_status TEXT NOT NULL DEFAULT 'processing',
  receipt_status TEXT NOT NULL DEFAULT 'pending',
  make_status TEXT NOT NULL DEFAULT 'not_mentioned',
  make_target_count INTEGER NOT NULL DEFAULT 0,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  processed_at TEXT,
  routing_manager TEXT,
  conflict_flag INTEGER NOT NULL DEFAULT 0,
  conflict_status TEXT NOT NULL DEFAULT 'none',
  conflict_reason TEXT,
  conflict_managers_json TEXT NOT NULL DEFAULT '[]',
  resolved_by TEXT,
  resolved_manager TEXT,
  resolved_at TEXT,
  role_ids_json TEXT NOT NULL DEFAULT '[]',
  joined_at TEXT,
  routing_notice_read_at TEXT,
  resend_target_id TEXT,
  resend_target_hash TEXT,
  resend_requested_by TEXT,
  resend_requested_at TEXT,
  resend_started_at TEXT
);
CREATE INDEX IF NOT EXISTS received_messages_by_channel
  ON received_messages(guild_id, channel_id, created_at DESC, message_id DESC);

CREATE TABLE IF NOT EXISTS volunteer_routes (
  id TEXT PRIMARY KEY,
  user_id_hash TEXT NOT NULL,
  manager_hash TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 2,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id_hash, manager_hash)
);
CREATE INDEX IF NOT EXISTS idx_volunteer_routes_user_hash
  ON volunteer_routes(user_id_hash);
CREATE INDEX IF NOT EXISTS idx_volunteer_routes_manager_hash
  ON volunteer_routes(manager_hash);

-- Member directory synced by the Bot (GuildMembers). Identity is the
-- Discord UserID; nickname/username are display data only and may change.
CREATE TABLE IF NOT EXISTS guild_members (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT,
  global_name TEXT,
  nickname TEXT,
  avatar_url TEXT,
  is_bot INTEGER NOT NULL DEFAULT 0,
  present INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_guild_members_user ON guild_members(user_id);

-- Remembered Excel name -> UserID confirmations. The name is only a blind
-- hash and the payload is encrypted with the routing key bundle, matching
-- the volunteer roster storage model.
CREATE TABLE IF NOT EXISTS volunteer_name_bindings (
  name_hash TEXT PRIMARY KEY,
  encrypted_payload TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;

const RECEIVED_MESSAGES_DDL = `${RECEIVED_MESSAGES_PRELUDE}\n${RECEIVED_MESSAGES_TABLES_DDL}`;

const HISTORY_COLUMNS = [
  'message_id', 'guild_id', 'channel_id', 'parent_id', 'created_at', 'user_id', 'author_bot',
  'username', 'global_name', 'server_nickname', 'display_name', 'volunteer_name', 'name_source',
  'content', 'bot_mentioned', 'content_for_make', 'processing_status', 'receipt_status',
  'make_status', 'make_target_count', 'attachments_json', 'processed_at',
  'routing_manager', 'conflict_flag', 'conflict_status', 'conflict_reason',
  'conflict_managers_json', 'resolved_by', 'resolved_manager', 'resolved_at',
  'role_ids_json', 'joined_at', 'routing_notice_read_at', 'resend_target_id',
  'resend_target_hash', 'resend_requested_by', 'resend_requested_at', 'resend_started_at',
];

const ADDITIVE_COLUMNS = [
  ['author_bot', 'INTEGER NOT NULL DEFAULT 0'],
  ['routing_manager', 'TEXT'],
  ['conflict_flag', 'INTEGER NOT NULL DEFAULT 0'],
  ['conflict_status', "TEXT NOT NULL DEFAULT 'none'"],
  ['conflict_reason', 'TEXT'],
  ['conflict_managers_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['resolved_by', 'TEXT'],
  ['resolved_manager', 'TEXT'],
  ['resolved_at', 'TEXT'],
  ['role_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['joined_at', 'TEXT'],
  ['routing_notice_read_at', 'TEXT'],
  ['resend_target_id', 'TEXT'],
  ['resend_target_hash', 'TEXT'],
  ['resend_requested_by', 'TEXT'],
  ['resend_requested_at', 'TEXT'],
  ['resend_started_at', 'TEXT'],
];

function applyHistorySchema(db) {
  db.exec(RECEIVED_MESSAGES_PRELUDE);
  // SEC-15: Wrap DDL + additive column checks inside an immediate transaction to avoid dual-process cold-start race
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(RECEIVED_MESSAGES_TABLES_DDL);
    const columns = db.prepare('PRAGMA table_info(received_messages)').all().map((column) => column.name);
    for (const [name, ddl] of ADDITIVE_COLUMNS) {
      if (!columns.includes(name)) {
        db.exec(`ALTER TABLE received_messages ADD COLUMN ${name} ${ddl}`);
        columns.push(name);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS received_messages_by_conflict ON received_messages(conflict_flag, conflict_status, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS received_messages_by_delivery ON received_messages(make_status, created_at DESC)');
    db.exec('COMMIT');
    return columns;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function resolveRealAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const tail = [];
  while (true) {
    try {
      const realBase = fs.realpathSync(current);
      return tail.length ? path.join(realBase, ...tail.reverse()) : realBase;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
      try {
        // A dangling symlink can otherwise look like an in-root missing file.
        if (fs.lstatSync(current).isSymbolicLink()) return null;
      } catch (statErr) {
        if (statErr?.code !== 'ENOENT') return null;
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function isAllowedHistoryDbPath(candidatePath, extraRoots = []) {
  if (!candidatePath || typeof candidatePath !== 'string' || candidatePath.length > 512) return false;
  if (!/\.(?:sqlite|db)$/i.test(candidatePath)) return false;
  const realCandidate = resolveRealAncestor(candidatePath);
  if (!realCandidate) return false;
  const accountsDbFile = resolveRealAncestor(path.join(PRIVATE_DIR, 'accounts.sqlite'));
  if (accountsDbFile && realCandidate === accountsDbFile) {
    return false;
  }
  const roots = [
    STATE_DIR,
    SHARED_DIR,
    PRIVATE_DIR,
    path.dirname(DEFAULT_HISTORY_DB_FILE),
    ...extraRoots,
  ].filter(Boolean);

  return roots.some((root) => {
    const realRoot = resolveRealAncestor(root);
    return realCandidate === realRoot || realCandidate.startsWith(realRoot + path.sep);
  });
}

function resolveHistoryDbFile(options = {}) {
  const sharedDir = options.sharedDir;
  const requestedFallback = options.fallback
    || (sharedDir ? path.join(sharedDir, 'received-messages.sqlite') : DEFAULT_HISTORY_DB_FILE);
  const fallback = path.resolve(requestedFallback);
  const fallbackRoot = path.dirname(fallback);
  const fallbackRoots = [sharedDir, fallbackRoot].filter(Boolean);
  const safeFallback = isAllowedHistoryDbPath(fallback, fallbackRoots)
    ? fallback
    : path.resolve(DEFAULT_HISTORY_DB_FILE);
  if (!isAllowedHistoryDbPath(safeFallback, fallbackRoots)) {
    throw new Error('No safe history database fallback path is available');
  }
  if (options.settings && typeof options.settings.historyDbFile === 'string' && options.settings.historyDbFile.trim()) {
    const candidate = path.resolve(options.settings.historyDbFile.trim());
    if (isAllowedHistoryDbPath(candidate, fallbackRoots)) {
      return candidate;
    }
    console.warn('[history-schema] Rejected out-of-bounds historyDbFile from settings; falling back to default');
  }
  return safeFallback;
}

module.exports = {
  RECEIVED_MESSAGES_DDL,
  HISTORY_COLUMNS,
  applyHistorySchema,
  isAllowedHistoryDbPath,
  resolveHistoryDbFile,
};
