'use strict';
const { HttpError, json, readBody } = require('../lib/http-util');
const { getHistoryDb, readConfig, readUsers } = require('../lib/store');
const accounts = require('../lib/accounts-db');
const {
  requireSession,
  requireConfigManager,
  checkCsrf,
  clientIp,
} = require('../lib/session');
const {
  CONFLICT_REASON,
  isBoss,
  listRoutesForViewer,
  lookupUserRouting,
  upsertVolunteerRoute,
  deleteVolunteerRoute,
  importXlsxBuffer,
  buildTemplateXlsxBuffer,
  resolveConflictForRouting,
} = require('../lib/volunteer-routing');
const { visibleWebhookTargets, canViewWebhookTarget } = require('../lib/access-policy');

function formatConflictMessageRow(row) {
  let managers = [];
  try {
    managers = JSON.parse(row.conflict_managers_json || '[]');
  } catch {
    managers = [];
  }
  return {
    id: row.message_id,
    guildId: row.guild_id,
    channelId: row.channel_id,
    timestamp: row.created_at,
    userId: row.user_id,
    displayName: row.display_name || row.global_name || row.username || row.user_id,
    username: row.username || '',
    content: row.content || '',
    makeStatus: row.make_status,
    conflictFlag: Boolean(row.conflict_flag),
    conflictStatus: row.conflict_status || 'none',
    conflictReason: row.conflict_reason || CONFLICT_REASON,
    conflictManagers: managers,
    routingManager: row.routing_manager || null,
    resolvedBy: row.resolved_by || null,
    resolvedManager: row.resolved_manager || null,
    resolvedAt: row.resolved_at || null,
  };
}

function listConflictMessagesForViewer(db, viewer) {
  const rows = db
    .prepare(`SELECT * FROM received_messages
              WHERE conflict_flag = 1 OR conflict_status = 'pending'
              ORDER BY created_at DESC LIMIT 100`)
    .all();
  const formatted = rows.map(formatConflictMessageRow);
  if (isBoss(viewer.role)) return formatted;
  const me = String(viewer.username || '').toLowerCase();
  return formatted.filter((m) => m.conflictManagers.some((name) => String(name).toLowerCase() === me));
}

function listWebhookAlertsForViewer(db, viewer) {
  // Dedicated Webhook failures are reported to the BOSS (all alerts) and to
  // the volunteer's assigned middle Admin (only their own alerts).
  const rows = db
    .prepare(`SELECT * FROM received_messages
              WHERE make_status = 'dedicated_target_unavailable'
              ORDER BY created_at DESC LIMIT 100`)
    .all();
  const formatted = rows.map((row) => ({
    id: row.message_id,
    guildId: row.guild_id,
    channelId: row.channel_id,
    timestamp: row.created_at,
    userId: row.user_id,
    displayName: row.display_name || row.global_name || row.username || row.user_id,
    content: row.content || '',
    routingManager: row.routing_manager || null,
    reason: '专属 Webhook 目标失效，消息已停发（未广播给其他目标），请检查该目标配置',
  }));
  if (isBoss(viewer.role)) return formatted;
  const me = String(viewer.username || '').toLowerCase();
  return formatted.filter((a) => String(a.routingManager || '').toLowerCase() === me);
}

async function routeRouting(method, pathname, req, res) {
  if (!pathname.startsWith('/api/routing')) return false;

  const session = await requireSession(req);
  requireConfigManager(session);
  const ip = clientIp(req);
  const db = getHistoryDb();

  if (method === 'GET' && pathname === '/api/routing/template.xlsx') {
    const reqUrl = new URL(req.url, 'http://localhost');
    const lang = reqUrl.searchParams.get('lang') === 'en' ? 'en' : 'zh-CN';
    const buf = await buildTemplateXlsxBuffer(session.username, lang);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="volunteer-routing-template.xlsx"',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return true;
  }

  if (method === 'GET' && pathname === '/api/routing') {
    const routes = listRoutesForViewer(db, session);
    const conflictMessages = listConflictMessagesForViewer(db, session);
    const webhookAlerts = listWebhookAlertsForViewer(db, session);
    const usersData = await readUsers();
    const managers = usersData.users
      .filter((u) => !u.disabled && !u.hidden && ['admin', 'manager'].includes(u.role))
      .map((u) => ({ username: u.username, role: u.role }));
    const config = await readConfig();
    // Middle Admins only see (and can only pick) their own Webhook targets;
    // the BOSS sees all of them.
    const webhookTargets = visibleWebhookTargets(session, config.webhookTargets || []).map((w) => ({
      id: w.id,
      name: w.name,
      enabled: Boolean(w.enabled),
      ownerUsername: String(w.ownerUsername || ''),
    }));

    // Build distinct conflicted user summary
    const conflictUserMap = new Map();
    for (const r of routes) {
      if (r.conflict && !conflictUserMap.has(r.userId)) {
        conflictUserMap.set(r.userId, {
          userId: r.userId,
          volunteerName: r.volunteerName,
          managers: r.conflictManagers,
          reason: r.conflictReason,
        });
      }
    }

    return json(res, 200, {
      encrypted: true,
      algorithm: 'AES-256-GCM + HMAC-SHA256',
      viewerRole: session.role,
      viewerUsername: session.username,
      isBoss: isBoss(session.role),
      conflictReasonDefault: CONFLICT_REASON,
      routes,
      conflictUsers: [...conflictUserMap.values()],
      conflictMessages,
      webhookAlerts,
      managers,
      webhookTargets,
    });
  }

  if (method === 'POST' && pathname === '/api/routing/import') {
    checkCsrf(req, session);
    const body = await readBody(req, 10 * 1024 * 1024);
    const filename = String(body.filename || '').trim();
    const base64 = String(body.base64 || '').trim();
    if (!base64) throw new HttpError(400, '请选择要上传的 .xlsx 文件');
    if (filename && !filename.toLowerCase().endsWith('.xlsx')) {
      throw new HttpError(400, '仅支持 .xlsx 格式的 Excel 表格文件');
    }
    let buffer;
    try {
      buffer = Buffer.from(base64, 'base64');
    } catch {
      throw new HttpError(400, '文件内容解码失败');
    }
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
      throw new HttpError(400, 'Excel 文件为空或超过 8 MB 限制');
    }
    let result;
    try {
      result = await importXlsxBuffer(db, {
        buffer,
        viewer: session,
        defaultManager: String(body.defaultManager || '').trim(),
      });
    } catch (err) {
      throw new HttpError(400, err.message || 'Excel 解析失败，请确认是有效的 .xlsx 文件');
    }
    accounts.audit({
      actor: session.username,
      action: 'routing.import',
      target: filename || 'xlsx',
      ip,
      detail: { imported: result.imported, skipped: result.skipped, conflicts: result.conflicts.length },
    });
    return json(res, 200, { ok: true, ...result });
  }

  if (method === 'POST' && pathname === '/api/routing/entries') {
    checkCsrf(req, session);
    const body = await readBody(req, 32 * 1024);
    const targetManager = isBoss(session.role)
      ? (String(body.managerUsername || '').trim() || session.username)
      : session.username;
    const requestedTargetId = String(body.webhookTargetId || '').trim();
    if (requestedTargetId) {
      const config = await readConfig();
      const target = (config.webhookTargets || []).find((w) => w.id === requestedTargetId);
      if (!target) throw new HttpError(400, '所选 Webhook 目标不存在');
      if (!canViewWebhookTarget(session, target)) {
        throw new HttpError(403, '无权使用其他管理员的 Webhook 目标');
      }
    }
    let lookup;
    try {
      lookup = upsertVolunteerRoute(db, {
        userId: body.userId,
        volunteerName: body.volunteerName,
        managerUsername: targetManager,
        webhookTargetId: body.webhookTargetId,
        note: body.note,
        actor: session.username,
      });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    accounts.audit({
      actor: session.username,
      action: 'routing.upsert',
      target: targetManager,
      ip,
      detail: { conflict: lookup.status === 'conflict' },
    });
    return json(res, 201, {
      ok: true,
      conflict: lookup.status === 'conflict',
      conflictManagers: lookup.managers,
      conflictReason: lookup.conflictReason,
    });
  }

  if (method === 'DELETE' && pathname.startsWith('/api/routing/entries/')) {
    checkCsrf(req, session);
    const id = decodeURIComponent(pathname.slice('/api/routing/entries/'.length));
    const outcome = deleteVolunteerRoute(db, { id, viewer: session });
    if (!outcome.deleted) {
      throw new HttpError(outcome.reason === 'forbidden' ? 403 : 404, outcome.reason === 'forbidden' ? '无权删除此路由记录' : '路由记录不存在');
    }
    accounts.audit({
      actor: session.username,
      action: 'routing.delete',
      target: outcome.route.managerUsername,
      ip,
    });
    return json(res, 200, { ok: true });
  }

  if (method === 'POST' && pathname === '/api/routing/resolve') {
    checkCsrf(req, session);
    const body = await readBody(req, 16 * 1024);
    let outcome;
    try {
      outcome = resolveConflictForRouting(db, {
        userId: body.userId,
        messageId: body.messageId || null,
        targetManager: body.targetManager,
        resolveRouting: body.resolveRouting !== false,
        viewer: session,
      });
    } catch (err) {
      throw new HttpError(err.status || 400, err.message);
    }
    accounts.audit({
      actor: session.username,
      action: 'routing.conflict_resolved',
      target: outcome.resolvedManager,
      ip,
      detail: {
        messageId: body.messageId || null,
        updatedMessages: outcome.updatedMessages,
        removedRoutes: outcome.removedRoutes,
      },
    });
    return json(res, 200, { ok: true, ...outcome });
  }

  return false;
}

module.exports = { routeRouting };
