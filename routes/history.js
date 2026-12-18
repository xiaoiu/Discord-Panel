'use strict';
const { HttpError, json } = require('../lib/http-util');
const { getHistoryDb, readConfig, readUsers, isSnowflake } = require('../lib/store');
const { requireSession } = require('../lib/session');
const {
  isFounderRole,
  isManagerRole,
  isOperatorRole,
  operatorScopeKeys,
  canAccessChannel,
} = require('../lib/access-policy');
const { memberMapByUserId, displayNameOf, resolveMentionsForDisplay } = require('../lib/member-directory');

function encodeHistoryCursor(row) {
  return Buffer.from(JSON.stringify([row.created_at, row.message_id])).toString('base64url');
}

function decodeHistoryCursor(cursor) {
  if (!cursor || cursor.length > 256) throw new HttpError(400, '历史分页游标无效');
  try {
    const [createdAt, messageId] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt)) || !isSnowflake(messageId)) {
      throw new Error('invalid');
    }
    return [createdAt, messageId];
  } catch {
    throw new HttpError(400, '历史分页游标无效');
  }
}

function buildRoleScopeSql(session, users) {
  if (isFounderRole(session.role)) {
    return { clause: '', params: [] };
  }
  const scope = [...(operatorScopeKeys(session, users) || [])];
  if (scope.length === 0) {
    return { clause: ' AND 1 = 0', params: [] };
  }
  const placeholders = scope.map(() => '?').join(', ');
  // Conservative hierarchy rule: unassigned messages are BOSS-only. A manager
  // sees their own routed/conflicted messages; a middle sees subordinate
  // managers' routed/conflicted messages.
  return {
    clause: ` AND (
      lower(COALESCE(routing_manager, '')) IN (${placeholders})
      OR EXISTS (
        SELECT 1 FROM json_each(
          CASE WHEN json_valid(conflict_managers_json) THEN conflict_managers_json ELSE '[]' END
        )
        WHERE lower(CAST(value AS TEXT)) IN (${placeholders})
      )
    )`,
    params: [...scope, ...scope],
  };
}

async function routeHistory(method, pathname, req, res, url) {
  if (!pathname.startsWith('/api/history')) return false;
  const session = await requireSession(req);
  if (!isFounderRole(session.role) && !isManagerRole(session.role) && !isOperatorRole(session.role)) {
    throw new HttpError(403, '当前账户无权查询消息历史');
  }
  const historyDb = getHistoryDb();
  const users = await readUsers();
  const scope = buildRoleScopeSql(session, users.users);

  if (method === 'GET' && pathname === '/api/history/channels') {
    const guildId = String(url.searchParams.get('guildId') || '');
    if (!isSnowflake(guildId)) throw new HttpError(400, '服务器 ID 无效');
    const config = await readConfig();
    const server = config.servers.find((s) => s.guildId === guildId);
    if (!server) throw new HttpError(403, '该服务器尚未加入面板配置');
    const channels = new Map();
    for (const id of server.channelIds) channels.set(id, { id, type: '频道' });
    for (const id of server.threadIds) channels.set(id, { id, type: 'Thread' });
    const archived = historyDb
      .prepare(`SELECT DISTINCT channel_id, parent_id FROM received_messages WHERE guild_id = ?${scope.clause} ORDER BY channel_id`)
      .all(guildId, ...scope.params);
    for (const row of archived) {
      if (!canAccessChannel(session, server, row.channel_id, row.parent_id)) continue;
      if (!channels.has(row.channel_id)) {
        channels.set(row.channel_id, { id: row.channel_id, type: row.parent_id ? 'Thread' : '频道' });
      }
    }
    return json(res, 200, { channels: [...channels.values()] });
  }

  if (method === 'GET' && pathname === '/api/history') {
    const guildId = String(url.searchParams.get('guildId') || '');
    const channelId = String(url.searchParams.get('channelId') || '');
    const before = String(url.searchParams.get('before') || '');
    if (!isSnowflake(guildId) || !isSnowflake(channelId)) {
      throw new HttpError(400, '服务器或频道 ID 无效');
    }
    const config = await readConfig();
    const server = config.servers.find((s) => s.guildId === guildId);
    if (!server) {
      throw new HttpError(403, '该服务器尚未加入面板配置');
    }
    if (!canAccessChannel(session, server, channelId)) {
      // Allow threads whose parent channel is registered.
      const parentRow = historyDb
        .prepare('SELECT parent_id FROM received_messages WHERE guild_id = ? AND channel_id = ? AND parent_id IS NOT NULL LIMIT 1')
        .get(guildId, channelId);
      if (!canAccessChannel(session, server, channelId, parentRow?.parent_id)) {
        throw new HttpError(403, '该频道未登记，无权查询');
      }
    }
    const rows = before
      ? (() => {
        const [timestamp, messageId] = decodeHistoryCursor(before);
        return historyDb
          .prepare(
            `SELECT * FROM received_messages
             WHERE guild_id = ? AND channel_id = ?${scope.clause}
               AND (created_at < ? OR (created_at = ? AND message_id < ?))
             ORDER BY created_at DESC, message_id DESC LIMIT 100`,
          )
          .all(guildId, channelId, ...scope.params, timestamp, timestamp, messageId);
      })()
      : historyDb
        .prepare(
          `SELECT * FROM received_messages
           WHERE guild_id = ? AND channel_id = ?${scope.clause}
           ORDER BY created_at DESC, message_id DESC LIMIT 100`,
        )
        .all(guildId, channelId, ...scope.params);

    const redactRouting = false;
    const mentionIds = new Set();
    for (const m of rows) {
      mentionIds.add(m.user_id);
      for (const match of String(m.content || '').matchAll(/<@!?(\d{17,20})>/g)) mentionIds.add(match[1]);
    }
    const memberMap = memberMapByUserId(historyDb, [...mentionIds]);
    const safeMessages = rows.map((m) => ({
      id: m.message_id,
      content: m.content || '',
      contentDisplay: resolveMentionsForDisplay(m.content || '', memberMap),
      timestamp: m.created_at,
      author: {
        username: m.username || '未知用户',
        globalName: m.global_name || null,
        bot: Boolean(m.author_bot),
        id: m.user_id,
      },
      displayName: displayNameOf(memberMap.get(m.user_id), m.server_nickname || m.username || '未知用户'),
      serverNickname: m.server_nickname || null,
      volunteerName: redactRouting ? null : (m.volunteer_name || null),
      channelId: m.channel_id,
      parentId: m.parent_id || null,
      botMentioned: Boolean(m.bot_mentioned),
      processingStatus: m.processing_status,
      receiptStatus: m.receipt_status,
      makeStatus: m.make_status,
      makeTargetCount: m.make_target_count,
      routingManager: redactRouting ? null : (m.routing_manager || null),
      conflictFlag: redactRouting ? false : Boolean(m.conflict_flag),
      conflictStatus: redactRouting ? 'none' : (m.conflict_status || 'none'),
      conflictReason: redactRouting ? null : (m.conflict_reason || null),
      conflictManagers: redactRouting ? [] : (() => {
        try {
          return JSON.parse(m.conflict_managers_json || '[]');
        } catch {
          return [];
        }
      })(),
      resolvedBy: redactRouting ? null : (m.resolved_by || null),
      resolvedManager: redactRouting ? null : (m.resolved_manager || null),
      resolvedAt: redactRouting ? null : (m.resolved_at || null),
      attachments: (() => {
        try {
          return JSON.parse(m.attachments_json || '[]');
        } catch {
          return [];
        }
      })(),
    }));
    const last = rows.at(-1);
    return json(res, 200, {
      messages: safeMessages,
      nextBefore: rows.length === 100 && last ? encodeHistoryCursor(last) : null,
      hasMore: rows.length === 100,
    });
  }

  return false;
}

module.exports = { routeHistory };
