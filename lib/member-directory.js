'use strict';
/**
 * Guild member directory synced by the Bot.
 *
 * Identity rule: a person is identified internally by Discord UserID only.
 * Nickname (server nickname) is display data; when it is missing the
 * username is shown. Names never act as a primary key anywhere.
 */
const routingCore = require('./routing-core');

const SNOWFLAKE = /^\d{17,20}$/;

function normalizeNameKey(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^@+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function displayNameOf(member, fallback = '') {
  if (!member) return fallback;
  return member.nickname || member.username || fallback;
}

function ensureMemberTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS guild_members (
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
  CREATE TABLE IF NOT EXISTS volunteer_name_bindings (
    name_hash TEXT PRIMARY KEY,
    encrypted_payload TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`);
}

function memberRowToObject(row) {
  if (!row) return null;
  return {
    guildId: row.guild_id,
    userId: row.user_id,
    username: row.username || null,
    globalName: row.global_name || null,
    nickname: row.nickname || null,
    avatarUrl: row.avatar_url || null,
    isBot: Boolean(row.is_bot),
    present: Boolean(row.present),
    updatedAt: row.updated_at,
    displayName: row.nickname || row.username || row.user_id,
  };
}

function upsertGuildMember(db, member) {
  if (!member || !SNOWFLAKE.test(String(member.guildId || '')) || !SNOWFLAKE.test(String(member.userId || ''))) {
    return false;
  }
  ensureMemberTables(db);
  db.prepare(`INSERT INTO guild_members
      (guild_id, user_id, username, global_name, nickname, avatar_url, is_bot, present, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET
      username = excluded.username,
      global_name = excluded.global_name,
      nickname = excluded.nickname,
      avatar_url = excluded.avatar_url,
      is_bot = excluded.is_bot,
      present = 1,
      updated_at = excluded.updated_at`)
    .run(
      String(member.guildId),
      String(member.userId),
      member.username ? String(member.username).slice(0, 100) : null,
      member.globalName ? String(member.globalName).slice(0, 100) : null,
      member.nickname ? String(member.nickname).slice(0, 100) : null,
      member.avatarUrl ? String(member.avatarUrl).slice(0, 500) : null,
      member.isBot ? 1 : 0,
      new Date().toISOString(),
    );
  return true;
}

function markGuildMemberAbsent(db, guildId, userId) {
  ensureMemberTables(db);
  db.prepare('UPDATE guild_members SET present = 0, updated_at = ? WHERE guild_id = ? AND user_id = ?')
    .run(new Date().toISOString(), String(guildId), String(userId));
}

// Replace the present-member set for one guild after a full fetch. Members
// who left stay in the table with present = 0 so historical nickname
// display keeps working; import matching only considers present members.
function replaceGuildMembers(db, guildId, members) {
  ensureMemberTables(db);
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE guild_members SET present = 0 WHERE guild_id = ?').run(String(guildId));
    let count = 0;
    for (const member of members || []) {
      if (upsertGuildMember(db, { ...member, guildId })) count += 1;
    }
    db.exec('COMMIT');
    return count;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function listPresentMembers(db) {
  ensureMemberTables(db);
  return db.prepare('SELECT * FROM guild_members WHERE present = 1').all().map(memberRowToObject);
}

// Latest known record per UserID across guilds (present preferred).
function memberMapByUserId(db, userIds = null) {
  ensureMemberTables(db);
  let rows;
  if (Array.isArray(userIds) && userIds.length) {
    const ids = [...new Set(userIds.map(String).filter((id) => SNOWFLAKE.test(id)))];
    if (!ids.length) return new Map();
    const placeholders = ids.map(() => '?').join(', ');
    rows = db.prepare(
      `SELECT * FROM guild_members WHERE user_id IN (${placeholders}) ORDER BY present DESC, updated_at DESC`,
    ).all(...ids);
  } else {
    rows = db.prepare('SELECT * FROM guild_members ORDER BY present DESC, updated_at DESC').all();
  }
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.user_id)) map.set(row.user_id, memberRowToObject(row));
  }
  return map;
}

function displayNameForUserId(db, userId, fallback = '') {
  const member = memberMapByUserId(db, [userId]).get(String(userId));
  return displayNameOf(member, fallback || String(userId || ''));
}

// Match an Excel name against present members by nickname, global name or
// username (exact, case-insensitive). Returns every candidate; callers must
// not guess when there is more than one.
function matchMembersByName(members, rawName) {
  const key = normalizeNameKey(rawName);
  if (!key) return [];
  const byUserId = new Map();
  for (const member of members || []) {
    if (member.isBot) continue;
    const names = [member.nickname, member.globalName, member.username];
    if (names.some((name) => normalizeNameKey(name) === key)) {
      if (!byUserId.has(member.userId)) byUserId.set(member.userId, member);
    }
  }
  return [...byUserId.values()];
}

// Render <@id> / <@!id> mentions with the member's nickname for the web UI.
// Unknown IDs keep a neutral placeholder instead of leaking a bare snowflake
// as if it were a name; the raw content stays stored untouched.
function resolveMentionsForDisplay(content, memberMap) {
  return String(content ?? '').replace(/<@!?(\d{17,20})>/g, (whole, userId) => {
    const member = memberMap?.get(userId);
    if (!member) return '@未知用户';
    return `@${displayNameOf(member, member.username || '未知用户')}`;
  });
}

// Remembered name -> UserID confirmations from earlier imports. Stored with
// the same blind-hash + AES-256-GCM model as the volunteer roster.
function rememberNameBinding(db, rawName, userId, actor) {
  const key = normalizeNameKey(rawName);
  if (!key || !SNOWFLAKE.test(String(userId || ''))) return false;
  ensureMemberTables(db);
  const bundle = routingCore.deriveKeyBundle(routingCore.ensureRoutingKey());
  const nameHash = routingCore.blindHash('name', key, bundle);
  const encrypted = routingCore.encryptRoutePayload(
    { name: String(rawName).trim().slice(0, 100), userId: String(userId) },
    bundle,
  );
  db.prepare(`INSERT INTO volunteer_name_bindings (name_hash, encrypted_payload, updated_by, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name_hash) DO UPDATE SET
      encrypted_payload = excluded.encrypted_payload,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at`)
    .run(nameHash, encrypted, String(actor || ''), new Date().toISOString());
  return true;
}

function recallNameBinding(db, rawName) {
  const key = normalizeNameKey(rawName);
  if (!key) return null;
  ensureMemberTables(db);
  try {
    const bundle = routingCore.deriveKeyBundle(routingCore.ensureRoutingKey());
    const nameHash = routingCore.blindHash('name', key, bundle);
    const row = db.prepare('SELECT encrypted_payload FROM volunteer_name_bindings WHERE name_hash = ?').get(nameHash);
    if (!row) return null;
    const payload = routingCore.decryptRoutePayload(row.encrypted_payload, bundle);
    return SNOWFLAKE.test(String(payload.userId || '')) ? String(payload.userId) : null;
  } catch {
    return null;
  }
}

module.exports = {
  SNOWFLAKE,
  normalizeNameKey,
  displayNameOf,
  ensureMemberTables,
  upsertGuildMember,
  markGuildMemberAbsent,
  replaceGuildMembers,
  listPresentMembers,
  memberMapByUserId,
  displayNameForUserId,
  matchMembersByName,
  resolveMentionsForDisplay,
  rememberNameBinding,
  recallNameBinding,
};
