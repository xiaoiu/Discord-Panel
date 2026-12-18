'use strict';
const { DatabaseSync } = require('node:sqlite');
const { applyHistorySchema } = require('../history-schema');
const { lookupUserRouting, ROUTING_KEY_FILE } = require('../lib/routing-core');

const INSERT_SQL = `INSERT INTO received_messages (
  message_id, guild_id, channel_id, parent_id, created_at, user_id, author_bot, username, global_name,
  server_nickname, display_name, volunteer_name, name_source, content, bot_mentioned,
  content_for_make, processing_status, receipt_status, make_status, make_target_count,
  attachments_json, processed_at, routing_manager, conflict_flag, conflict_status,
  conflict_reason, conflict_managers_json, role_ids_json, joined_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(message_id) DO UPDATE SET
  guild_id=excluded.guild_id, channel_id=excluded.channel_id, parent_id=excluded.parent_id,
  created_at=excluded.created_at, user_id=excluded.user_id, author_bot=excluded.author_bot, username=excluded.username,
  global_name=excluded.global_name, server_nickname=excluded.server_nickname,
  display_name=excluded.display_name, volunteer_name=excluded.volunteer_name,
  name_source=excluded.name_source, content=excluded.content,
  bot_mentioned=excluded.bot_mentioned, content_for_make=excluded.content_for_make,
  processing_status=excluded.processing_status, receipt_status=excluded.receipt_status,
  make_status=excluded.make_status, make_target_count=excluded.make_target_count,
  attachments_json=excluded.attachments_json, processed_at=excluded.processed_at,
  routing_manager=excluded.routing_manager, conflict_flag=excluded.conflict_flag,
  conflict_status=excluded.conflict_status, conflict_reason=excluded.conflict_reason,
  conflict_managers_json=excluded.conflict_managers_json,
  role_ids_json=excluded.role_ids_json, joined_at=excluded.joined_at
WHERE received_messages.resolved_at IS NULL AND received_messages.conflict_flag = 0
  AND received_messages.make_status NOT IN ('routing_unmatched', 'routing_conflict')`;

function createHistoryStore(dbPath) {
  const db = new DatabaseSync(dbPath);
  applyHistorySchema(db);
  const writeHistory = db.prepare(INSERT_SQL);

  function persistHistory(record) {
    try {
      const saved = writeHistory.run(
        record.messageId,
        record.guildId,
        record.channelId,
        record.parentId,
        record.createdAt,
        record.userId,
        record.authorBot ? 1 : 0,
        record.username,
        record.globalName,
        record.serverNickname,
        record.displayName,
        record.volunteerName,
        record.nameSource,
        record.content,
        record.botMentioned ? 1 : 0,
        record.contentForMake,
        record.processingStatus,
        record.receiptStatus,
        record.makeStatus,
        record.makeTargetCount,
        JSON.stringify(record.attachments || []),
        record.processedAt,
        record.routingManager || null,
        record.conflictFlag ? 1 : 0,
        record.conflictStatus || 'none',
        record.conflictReason || null,
        JSON.stringify(record.conflictManagers || []),
        JSON.stringify(record.roleIds || []),
        record.joinedAt || null,
      );
      return saved.changes === 1;
    } catch (error) {
      console.error('[archive] Could not save received message', {
        messageId: record.messageId,
        code: error?.code ?? null,
      });
      return false;
    }
  }

  // SEC-02: Bot loads key strictly read-only (allowCreate: false) and fails closed on errors
  function lookupRouting(userId) {
    return lookupUserRouting(db, userId, ROUTING_KEY_FILE, { allowCreate: false });
  }

  return { db, persistHistory, lookupRouting };
}

module.exports = { createHistoryStore };
