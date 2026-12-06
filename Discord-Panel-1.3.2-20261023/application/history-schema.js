'use strict';

const RECEIVED_MESSAGES_DDL = `PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS received_messages (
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
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS received_messages_by_channel
  ON received_messages(guild_id, channel_id, created_at DESC, message_id DESC);

CREATE TABLE IF NOT EXISTS volunteer_routes (
  id TEXT PRIMARY KEY,
  user_id_hash TEXT NOT NULL,
  manager_hash TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id_hash, manager_hash)
);
CREATE INDEX IF NOT EXISTS idx_volunteer_routes_user_hash
  ON volunteer_routes(user_id_hash);
CREATE INDEX IF NOT EXISTS idx_volunteer_routes_manager_hash
  ON volunteer_routes(manager_hash);`;

const HISTORY_COLUMNS = [
  'message_id', 'guild_id', 'channel_id', 'parent_id', 'created_at', 'user_id', 'author_bot',
  'username', 'global_name', 'server_nickname', 'display_name', 'volunteer_name', 'name_source',
  'content', 'bot_mentioned', 'content_for_make', 'processing_status', 'receipt_status',
  'make_status', 'make_target_count', 'attachments_json', 'processed_at',
  'routing_manager', 'conflict_flag', 'conflict_status', 'conflict_reason',
  'conflict_managers_json', 'resolved_by', 'resolved_manager', 'resolved_at',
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
];

function applyHistorySchema(db) {
  db.exec(RECEIVED_MESSAGES_DDL);
  const columns = db.prepare('PRAGMA table_info(received_messages)').all().map((column) => column.name);
  for (const [name, ddl] of ADDITIVE_COLUMNS) {
    if (!columns.includes(name)) {
      db.exec(`ALTER TABLE received_messages ADD COLUMN ${name} ${ddl}`);
      columns.push(name);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS received_messages_by_conflict ON received_messages(conflict_flag, conflict_status, created_at DESC)');
  return columns;
}

function resolveHistoryDbFile(options = {}) {
  const sharedDir = options.sharedDir;
  const fallback = options.fallback
    || (sharedDir ? require('node:path').join(sharedDir, 'received-messages.sqlite') : '');
  if (options.settings && typeof options.settings.historyDbFile === 'string' && options.settings.historyDbFile.trim()) {
    return options.settings.historyDbFile.trim();
  }
  return fallback;
}

module.exports = {
  RECEIVED_MESSAGES_DDL,
  HISTORY_COLUMNS,
  applyHistorySchema,
  resolveHistoryDbFile,
};
