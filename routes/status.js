'use strict';
const { json } = require('../lib/http-util');
const {
  getHistoryDb,
  readConfig,
  readUsers,
} = require('../lib/store');
const { requireSession } = require('../lib/session');
const {
  isBossRole,
  managerScopeKeys,
  canSeeUserAccount,
  visibleWebhookTargets,
} = require('../lib/access-policy');
const { listRoutesForViewer } = require('../lib/volunteer-routing');

function scopedMessageCount(db, session, users, extraClause = '') {
  if (isBossRole(session.role)) {
    return db.prepare(`SELECT COUNT(*) AS count FROM received_messages WHERE 1 = 1${extraClause}`).get().count;
  }
  const scope = [...(managerScopeKeys(session, users) || [])];
  if (scope.length === 0) return 0;
  const placeholders = scope.map(() => '?').join(', ');
  return db.prepare(`
    SELECT COUNT(*) AS count FROM received_messages
    WHERE (
      lower(COALESCE(routing_manager, '')) IN (${placeholders})
      OR EXISTS (
        SELECT 1 FROM json_each(
          CASE WHEN json_valid(conflict_managers_json) THEN conflict_managers_json ELSE '[]' END
        )
        WHERE lower(CAST(value AS TEXT)) IN (${placeholders})
      )
    )${extraClause}
  `).get(...scope, ...scope).count;
}

async function routeStatus(method, pathname, req, res) {
  if (pathname !== '/api/status' || method !== 'GET') return false;
  const session = await requireSession(req);
  const config = await readConfig();
  const users = await readUsers();
  const db = getHistoryDb();
  const visibleTargets = visibleWebhookTargets(session, config.webhookTargets || [], users.users);
  const routes = listRoutesForViewer(db, session, users.users)
    .filter((route) => isBossRole(session.role)
      || (managerScopeKeys(session, users.users)?.has(String(route.managerUsername || '').toLowerCase())));
  return json(res, 200, {
    userCount: users.users.filter((user) => !user.disabled && canSeeUserAccount(session, user, users.users)).length,
    serverCount: config.servers.length,
    monitoredChannelCount: config.servers.reduce((n, s) => n + s.channelIds.length, 0),
    monitoredThreadCount: config.servers.reduce((n, s) => n + s.threadIds.length, 0),
    webhookTargetCount: visibleTargets.filter((w) => w.enabled && w.url).length,
    archivedMessageCount: scopedMessageCount(db, session, users.users),
    volunteerRouteCount: routes.length,
    pendingConflictCount: scopedMessageCount(db, session, users.users, ' AND conflict_flag = 1'),
    dryRun: config.dryRun !== false,
    routingEnabled: true,
  });
}

module.exports = { routeStatus };
