'use strict';
const { HttpError, json } = require('../lib/http-util');
const { getHistoryDb, readConfig, isSnowflake } = require('../lib/store');
const { requireSession } = require('../lib/session');
const { isBossRole, canViewChannel } = require('../lib/access-policy');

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

async function routeHistory(method, pathname, req, res, url) {
  if (!pathname.startsWith('/api/history')) return false;
  const session = await requireSession(req);
  const historyDb = getHistoryDb();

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
      .prepare('SELECT DISTINCT channel_id, parent_id FROM received_messages WHERE guild_id = ? ORDER BY channel_id')
      .all(guildId);
    for (const row of archived) {
      if (!channels.has(row.channel_id)) {
        channels.set(row.channel_id, { id: row.channel_id, type: row.parent_id ? 'Thread' : '频道' });
      }
    }
    // Temporary channel authorization: BOSS sees every channel; a middle
    // Admin only sees channels registered in the panel configuration.
    const visible = [...channels.values()].filter((channel) => {
      if (isBossRole(session.role)) return true;
      const archivedRow = archived.find((row) => row.channel_id === channel.id);
      return canViewChannel(session, server, channel.id, archivedRow?.parent_id || null);
    });
    return json(res, 200, { channels: visible });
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
    // Temporary channel authorization (volunteer routing not finalized):
    // BOSS may query any channel; a middle Admin may only query channels
    // registered in the configuration (threads under a registered parent
    // channel included). Everyone else is denied.
    if (!isBossRole(session.role)) {
      const parentRow = historyDb
        .prepare('SELECT parent_id FROM received_messages WHERE guild_id = ? AND channel_id = ? AND parent_id IS NOT NULL LIMIT 1')
        .get(guildId, channelId);
      if (!canViewChannel(session, server, channelId, parentRow?.parent_id || null)) {
        throw new HttpError(403, '无权查询该频道（未在配置中登记或权限不足）');
      }
    }
    const rows = before
      ? (() => {
        const [timestamp, messageId] = decodeHistoryCursor(before);
        return historyDb
          .prepare('SELECT * FROM received_messages WHERE guild_id = ? AND channel_id = ? AND (created_at < ? OR (created_at = ? AND message_id < ?)) ORDER BY created_at DESC, message_id DESC LIMIT 100')
          .all(guildId, channelId, timestamp, timestamp, messageId);
      })()
      : historyDb
        .prepare('SELECT * FROM received_messages WHERE guild_id = ? AND channel_id = ? ORDER BY created_at DESC, message_id DESC LIMIT 100')
        .all(guildId, channelId);
    const safeMessages = rows.map((m) => ({
      id: m.message_id,
      content: m.content || '',
      timestamp: m.created_at,
      author: {
        username: m.username || '未知用户',
        globalName: m.global_name || null,
        bot: Boolean(m.author_bot),
        id: m.user_id,
      },
      displayName: m.display_name || m.global_name || m.username || '未知用户',
      serverNickname: m.server_nickname || null,
      volunteerName: m.volunteer_name || null,
      channelId: m.channel_id,
      parentId: m.parent_id || null,
      botMentioned: Boolean(m.bot_mentioned),
      processingStatus: m.processing_status,
      receiptStatus: m.receipt_status,
      makeStatus: m.make_status,
      makeTargetCount: m.make_target_count,
      routingManager: m.routing_manager || null,
      conflictFlag: Boolean(m.conflict_flag),
      conflictStatus: m.conflict_status || 'none',
      conflictReason: m.conflict_reason || null,
      conflictManagers: (() => {
        try {
          return JSON.parse(m.conflict_managers_json || '[]');
        } catch {
          return [];
        }
      })(),
      resolvedBy: m.resolved_by || null,
      resolvedManager: m.resolved_manager || null,
      resolvedAt: m.resolved_at || null,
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
