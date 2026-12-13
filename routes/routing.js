'use strict';
const { HttpError, json, readBody, safeDecodeURIComponent } = require('../lib/http-util');
const { getHistoryDb, readConfig, readUsers } = require('../lib/store');
const accounts = require('../lib/accounts-db');
const {
  requireSession,
  requireDailyRole,
  checkCsrf,
  clientIp,
} = require('../lib/session');
const {
  CONFLICT_REASON,
  listRoutesForViewer,
  upsertVolunteerRoute,
  deleteVolunteerRoute,
  importXlsxBuffer,
  buildTemplateXlsxBuffer,
  resolveConflictForRouting,
} = require('../lib/volunteer-routing');
const {
  normalizeRole,
  isBossRole,
  isMiddleRole,
  isManagerRole,
  managerScopeKeys,
  canAccessManagerScope,
  visibleWebhookTargets,
  webhookOwnerUsername,
  canSeeDedicatedTargetAlert,
  usernameKey,
} = require('../lib/access-policy');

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

function listConflictMessagesForViewer(db, viewer, users) {
  if (isBossRole(viewer.role)) {
    const rows = db
      .prepare(`SELECT * FROM received_messages
                WHERE conflict_flag = 1 OR conflict_status = 'pending'
                ORDER BY created_at DESC LIMIT 100`)
      .all();
    return rows.map(formatConflictMessageRow);
  }
  const scope = [...(managerScopeKeys(viewer, users) || [])];
  if (scope.length === 0) return [];
  const placeholders = scope.map(() => '?').join(', ');
  // SEC-28: Filter by involved in-scope manager inside SQL before LIMIT 100
  // so unrelated conflicts cannot starve the viewer's queue.
  const rows = db
    .prepare(`SELECT * FROM received_messages
              WHERE (conflict_flag = 1 OR conflict_status = 'pending')
                AND EXISTS (
                  SELECT 1 FROM json_each(
                    CASE WHEN json_valid(conflict_managers_json) THEN conflict_managers_json ELSE '[]' END
                  )
                  WHERE lower(CAST(value AS TEXT)) IN (${placeholders})
                )
              ORDER BY created_at DESC LIMIT 100`)
    .all(...scope);
  return rows.map(formatConflictMessageRow);
}

async function loadRoutingReferenceSets(session) {
  const [usersData, config] = await Promise.all([readUsers(), readConfig()]);
  const users = usersData.users || [];
  const validManagers = new Map();
  const allManagers = new Map();
  const visibleManagers = [];
  for (const u of users) {
    if (normalizeRole(u.role) !== 'manager' || u.hidden) continue;
    allManagers.set(usernameKey(u.username), u.username);
    if (!u.disabled && canAccessManagerScope(session, u.username, users)) {
      validManagers.set(usernameKey(u.username), u.username);
      visibleManagers.push({
        username: u.username,
        role: 'manager',
        supervisorUsername: u.supervisorUsername || null,
      });
    }
  }
  // Prefix isolation + hierarchy: manager=own targets, middle=subordinate
  // managers' targets, boss=all targets.
  const visibleTargets = visibleWebhookTargets(session, config.webhookTargets || [], users);
  const webhookTargets = visibleTargets.map((w) => ({
    id: w.id,
    name: w.name,
    enabled: Boolean(w.enabled),
    ownerUsername: webhookOwnerUsername(w, users),
  }));
  const validWebhookIds = new Set(webhookTargets.map((w) => w.id));
  const validWebhookOwners = new Map(
    webhookTargets.filter((w) => w.ownerUsername).map((w) => [w.id, w.ownerUsername]),
  );
  return {
    users,
    validManagers,
    allManagers,
    visibleManagers,
    webhookTargets,
    validWebhookIds,
    validWebhookOwners,
  };
}

function listDedicatedTargetAlertsForViewer(db, viewer, users) {
  const rows = db
    .prepare(`SELECT * FROM received_messages
              WHERE make_status = 'dedicated_target_unavailable'
              ORDER BY created_at DESC LIMIT 100`)
    .all();
  return rows
    .filter((row) => canSeeDedicatedTargetAlert(viewer, row, users))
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
  requireDailyRole(session);
  const ip = clientIp(req);
  const db = getHistoryDb();

  if (method === 'GET' && pathname === '/api/routing/template.xlsx') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const lang = reqUrl.searchParams.get('lang') === 'en' ? 'en' : 'zh-CN';
    const refs = await loadRoutingReferenceSets(session);
    const sampleManager = isManagerRole(session.role)
      ? session.username
      : (refs.visibleManagers[0]?.username || 'manager');
    const buf = await buildTemplateXlsxBuffer(sampleManager, lang);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="volunteer-routing-template.xlsx"',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
    return true;
  }

  if (method === 'GET' && pathname === '/api/routing') {
    const refs = await loadRoutingReferenceSets(session);
    const routes = listRoutesForViewer(db, session, refs.users);
    const conflictMessages = listConflictMessagesForViewer(db, session, refs.users);
    const dedicatedTargetAlerts = listDedicatedTargetAlertsForViewer(db, session, refs.users);
    const { visibleManagers, webhookTargets } = refs;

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
      isBoss: isBossRole(session.role),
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
    const { validManagers, validWebhookIds, validWebhookOwners } = await loadRoutingReferenceSets(session);
    let result;
    try {
      result = await importXlsxBuffer(db, {
        buffer,
        viewer: session,
        defaultManager: String(body.defaultManager || '').trim(),
        validManagers,
        validWebhookIds,
        validWebhookOwners,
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
    const requestedManager = String(body.managerUsername || '').trim();
    const targetManager = isManagerRole(session.role)
      ? session.username
      : requestedManager;
    if (!targetManager) {
      throw new HttpError(400, '请选择负责管理者');
    }
    const refs = await loadRoutingReferenceSets(session);
    const { validManagers, validWebhookIds, validWebhookOwners } = refs;
    if (!canAccessManagerScope(session, targetManager, refs.users)) {
      throw new HttpError(403, '无权管理作用域外管理者的人员名单');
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
        validManagers,
        validWebhookIds,
        validWebhookOwners,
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
    const refs = await loadRoutingReferenceSets(session);
    const outcome = deleteVolunteerRoute(db, { id, viewer: session, users: refs.users });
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
    const refs = await loadRoutingReferenceSets(session);
    let outcome;
    try {
      outcome = resolveConflictForRouting(db, {
        userId: body.userId,
        messageId: body.messageId || null,
        targetManager: body.targetManager,
        resolveRouting: body.resolveRouting !== false,
        viewer: session,
        // Canonicalization may name a conflict peer outside the actor's
        // branch (manager yield); authorization is enforced in the resolver.
        validManagers: refs.allManagers,
        users: refs.users,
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
