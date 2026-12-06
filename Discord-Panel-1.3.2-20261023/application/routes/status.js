'use strict';
const { json } = require('../lib/http-util');
const {
  getHistoryDb,
  readConfig,
  readUsers,
} = require('../lib/store');
const { requireSession } = require('../lib/session');

async function routeStatus(method, pathname, req, res) {
  if (pathname !== '/api/status' || method !== 'GET') return false;
  await requireSession(req);
  const config = await readConfig();
  const users = await readUsers();
  return json(res, 200, {
    userCount: users.users.filter((u) => !u.disabled && !u.hidden && u.role !== 'root').length,
    serverCount: config.servers.length,
    monitoredChannelCount: config.servers.reduce((n, s) => n + s.channelIds.length, 0),
    monitoredThreadCount: config.servers.reduce((n, s) => n + s.threadIds.length, 0),
    webhookTargetCount: config.webhookTargets.filter((w) => w.enabled && w.url).length,
    archivedMessageCount: getHistoryDb().prepare('SELECT COUNT(*) AS count FROM received_messages').get().count,
    volunteerRouteCount: getHistoryDb().prepare('SELECT COUNT(*) AS count FROM volunteer_routes').get().count,
    pendingConflictCount: getHistoryDb().prepare('SELECT COUNT(*) AS count FROM received_messages WHERE conflict_flag = 1').get().count,
    dryRun: config.dryRun !== false,
    routingEnabled: true,
  });
}

module.exports = { routeStatus };
