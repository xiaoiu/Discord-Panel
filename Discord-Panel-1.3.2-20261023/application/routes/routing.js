'use strict';
const { HttpError, json, readBody, safeDecodeURIComponent } = require('../lib/http-util');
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
  upsertVolunteerRoute,
  deleteVolunteerRoute,
  importXlsxBuffer,
  buildTemplateXlsxBuffer,
  resolveConflictForRouting,
} = require('../lib/volunteer-routing');
const { visibleWebhookTargets, canSeeDedicatedTargetAlert } = require('../lib/access-policy');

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
  if (isBoss(viewer.role)) {
    const rows = db
      .prepare(`SELECT * FROM received_messages
                WHERE conflict_flag = 1 OR conflict_status = 'pending'
                ORDER BY created_at DESC LIMIT 100`)
      .all();
    return rows.map(formatConflictMessageRow);
  }
  const me = String(viewer.username || '').toLowerCase();
  // SEC-28: Filter by involved manager inside SQL before LIMIT 100 so unrelated conflicts cannot starve a manager's queue
  const rows = db
    .prepare(`SELECT * FROM received_messages
              WHERE (conflict_flag = 1 OR conflict_status = 'pending')
                AND EXISTS (
                  SELECT 1 FROM json_each(
                    CASE WHEN json_valid(conflict_managers_json) THEN conflict_managers_json ELSE '[]' END
                  )
                  WHERE lower(CAST(value AS TEXT)) = ?
                )
              ORDER BY created_at DESC LIMIT 100`)
    .all(me);
  return rows.map(formatConflictMessageRow);
}

async function loadRoutingReferenceSets(session) {
  const [usersData, config] = await Promise.all([readUsers(), readConfig()]);
  const validManagers = new Map();
  const visibleManagers = [];
  for (const u of usersData.users || []) {
    if (u.disabled) continue;
    if (['root', 'admin', 'manager'].includes(u.role)) {
      validManagers.set(u.username.toLowerCase(), u.username);
      if (!u.hidden && u.role !== 'root') {
        visibleManagers.push({ username: u.username, role: u.role });
      }
    }
  }
  // Prefix isolation: managers only reference their own targets; boss all.
  const visibleTargets = session
    ? visibleWebhookTargets(session, config.webhookTargets || [])
    : (config.webhookTargets || []);
  const webhookTargets = visibleTargets.map((w) => ({
    id: w.id,
    name: w.name,
    enabled: Boolean(w.enabled),
  }));
  const validWebhookIds = new Set(webhookTargets.map((w) => w.id));
  return { validManagers, visibleManagers, webhookTargets, validWebhookIds };
}

function listDedicatedTargetAlertsForViewer(db, viewer) {
  const rows = db
    .prepare(`SELECT * FROM received_messages
              WHERE make_status = 'dedicated_target_unavailable'
              ORDER BY created_at DESC LIMIT 100`)
    .all();
  return rows
    .filter((row) => canSeeDedicatedTargetAlert(viewer, row))
    .map((row) => ({
      id: row.message_id,
      guildId: row.guild_id,
      channelId: row.channel_id,
      timestamp: row.created_at,
      displayName: row.display_name || row.global_name || row.username || row.user_id,
      volunteerName: row.volunteer_name || null,
      routingManager: row.routing_manager || null,
      content: row.content || '',
    }));
}

async function routeRouting(method, pathname, req, res) {
  if (!pathname.startsWith('/api/routing')) return false;

  const session = await requireSession(req);
  requireConfigManager(session);
  const ip = clientIp(req);
  const db = getHistoryDb();

  if (method === 'GET' && pathname === '/api/routing/template.xlsx') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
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
    const dedicatedTargetAlerts = listDedicatedTargetAlertsForViewer(db, session);
    const { visibleManagers, webhookTargets } = await loadRoutingReferenceSets(session);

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
      algorithm: 'HKDF-SHA256 + AES-256-GCM + HMAC-SHA256',
      viewerRole: session.role,
      viewerUsername: session.username,
      isBoss: isBoss(session.role),
      conflictReasonDefault: CONFLICT_REASON,
      routes,
      conflictUsers: [...conflictUserMap.values()],
      conflictMessages,
      dedicatedTargetAlerts,
      managers: visibleManagers,
      webhookTargets,
    });
  }

  if (method === 'POST' && pathname === '/api/routing/import') {
    checkCsrf(req, session);
    const body = await readBody(req, 12 * 1024 * 1024);
    const filename = String(body.filename || '').trim().slice(0, 200);
    const base64 = String(body.base64 || '').trim();
    if (!base64) throw new HttpError(400, '请选择要上传的 .xlsx 文件');
    if (filename && !filename.toLowerCase().endsWith('.xlsx')) {
      throw new HttpError(400, '仅支持 .xlsx 格式的 Excel 表格文件');
    }
    if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
      throw new HttpError(400, '文件内容解码失败');
    }
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
      throw new HttpError(400, 'Excel 文件为空或超过 8 MB 限制');
    }
    const { validManagers, validWebhookIds } = await loadRoutingReferenceSets(session);
    let result;
    try {
      result = await importXlsxBuffer(db, {
        buffer,
        viewer: session,
        defaultManager: String(body.defaultManager || '').trim(),
        validManagers,
        validWebhookIds,
      });
    } catch (err) {
      throw new HttpError(
        err?.status || 400,
        err?.expose ? err.message : 'Excel 解析失败，请确认是有效的 .xlsx 文件',
      );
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
    const { validManagers, validWebhookIds } = await loadRoutingReferenceSets(session);
    let lookup;
    try {
      lookup = upsertVolunteerRoute(db, {
        userId: body.userId,
        volunteerName: body.volunteerName,
        managerUsername: targetManager,
        webhookTargetId: body.webhookTargetId,
        note: body.note,
        actor: session.username,
        validManagers,
        validWebhookIds,
      });
    } catch (err) {
      throw new HttpError(err?.status || 400, err?.expose ? err.message : '路由记录保存失败');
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
    const id = safeDecodeURIComponent(pathname.slice('/api/routing/entries/'.length));
    if (!id) throw new HttpError(400, '路由记录不存在');
    const outcome = deleteVolunteerRoute(db, { id, viewer: session });
    if (!outcome.deleted) {
      if (outcome.reason === 'forbidden') {
        accounts.audit({ actor: session.username, action: 'routing.delete', ip, result: 'denied' });
      }
      throw new HttpError(
        outcome.reason === 'forbidden' ? 403 : 404,
        outcome.reason === 'forbidden' ? '无权删除此路由记录' : '路由记录不存在',
      );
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
    const { validManagers } = await loadRoutingReferenceSets(session);
    let outcome;
    try {
      outcome = resolveConflictForRouting(db, {
        userId: body.userId,
        messageId: body.messageId || null,
        targetManager: body.targetManager,
        resolveRouting: body.resolveRouting !== false,
        viewer: session,
        validManagers,
      });
    } catch (err) {
      if (err?.status === 403) {
        accounts.audit({ actor: session.username, action: 'routing.conflict_resolved', ip, result: 'denied' });
      }
      throw new HttpError(err?.status || 400, err?.expose ? err.message : '冲突裁决失败');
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
