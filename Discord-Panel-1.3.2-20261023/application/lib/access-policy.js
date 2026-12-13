'use strict';

// Four-layer organization confirmed by Lucas (2026-12-13):
//   BOSS -> middle -> manager -> volunteer
// Volunteers have no panel account. Daily panel roles are boss/middle/manager;
// root remains a hidden disaster-recovery account with boss-level scope.
// Legacy role migration is admin->boss, operator->middle, manager->manager.
//
// Scope is always resolved on the server from the account hierarchy:
// - manager: only their own volunteers, webhook targets, history and alerts.
// - middle: only subordinate managers (users.supervisorUsername === middle).
//   Unassigned managers are therefore invisible to every middle.
// - boss/root: all business data.
//
// Webhook ownership remains the temporary username-prefix scheme: a target
// belongs to the manager whose username prefixes its name (case-insensitive,
// followed by a separator). Unprefixed/unknown-owner targets are boss-only.
// A future User ID based ownership may replace this because duplicate or
// prefix-overlapping usernames are otherwise ambiguous; when several manager
// usernames prefix a target, the longest match is treated as the owner.

const DAILY_ROLES = Object.freeze(['boss', 'middle', 'manager']);
const LEGACY_ROLE_MAP = Object.freeze({
  admin: 'boss',
  operator: 'middle',
  manager: 'manager',
  boss: 'boss',
  middle: 'middle',
  root: 'root',
});

function normalizeRole(role) {
  return LEGACY_ROLE_MAP[String(role || '').trim().toLowerCase()] || 'manager';
}

function isBossRole(role) {
  const normalized = normalizeRole(role);
  return normalized === 'boss' || normalized === 'root';
}

function isMiddleRole(role) {
  return normalizeRole(role) === 'middle';
}

function isManagerRole(role) {
  return normalizeRole(role) === 'manager';
}

function isDailyRole(role) {
  return DAILY_ROLES.includes(normalizeRole(role));
}

function usernameKey(username) {
  return String(username || '').trim().toLowerCase();
}

function userList(users) {
  if (Array.isArray(users)) return users;
  if (Array.isArray(users?.users)) return users.users;
  return [];
}

function findUser(users, username) {
  const key = usernameKey(username);
  if (!key) return null;
  return userList(users).find((user) => usernameKey(user?.username) === key) || null;
}

function subordinateManagers(users, middleUsername) {
  const key = usernameKey(middleUsername);
  if (!key) return [];
  return userList(users).filter((user) => (
    normalizeRole(user?.role) === 'manager'
    && usernameKey(user?.supervisorUsername) === key
  ));
}

// Manager usernames whose business data the actor may access. Boss/root use
// null as the explicit "all managers" sentinel; every other actor gets a Set
// of lowercase usernames (possibly empty).
function managerScopeKeys(session, users) {
  if (!session) return new Set();
  if (isBossRole(session.role)) return null;
  if (isManagerRole(session.role)) {
    return new Set([usernameKey(session.username)].filter(Boolean));
  }
  if (isMiddleRole(session.role)) {
    // requireSession enriches the session from the current account table;
    // accepting that snapshot keeps lower-level routing helpers synchronous.
    if (!users && Array.isArray(session.scopeManagerUsernames)) {
      return new Set(session.scopeManagerUsernames.map(usernameKey).filter(Boolean));
    }
    return new Set(subordinateManagers(users, session.username)
      .map((user) => usernameKey(user.username))
      .filter(Boolean));
  }
  return new Set();
}

function scopeManagerUsernames(session, users) {
  const scope = managerScopeKeys(session, users);
  if (scope === null) {
    return userList(users)
      .filter((user) => normalizeRole(user?.role) === 'manager')
      .map((user) => user.username);
  }
  const byKey = new Map(userList(users).map((user) => [usernameKey(user?.username), user?.username]));
  return [...scope].map((key) => byKey.get(key) || key);
}

function canAccessManagerScope(session, managerUsername, users) {
  if (!session || !managerUsername) return false;
  if (isBossRole(session.role)) return true;
  const scope = managerScopeKeys(session, users);
  return Boolean(scope?.has(usernameKey(managerUsername)));
}

function accountScopeKeys(session, users) {
  if (!session) return new Set();
  if (isBossRole(session.role)) return null;
  const keys = new Set([usernameKey(session.username)].filter(Boolean));
  if (isMiddleRole(session.role)) {
    for (const manager of subordinateManagers(users, session.username)) {
      keys.add(usernameKey(manager.username));
    }
  }
  return keys;
}

function canSeeUserAccount(session, target, users) {
  if (!session || !target || normalizeRole(target.role) === 'root' || target.hidden) return false;
  if (isBossRole(session.role)) return true;
  const scope = accountScopeKeys(session, users);
  return Boolean(scope?.has(usernameKey(target.username)));
}

function canManageUserAccount(session, target, users) {
  if (!session || !target || normalizeRole(target.role) === 'root' || target.hidden) return false;
  if (isBossRole(session.role)) return true;
  if (!isMiddleRole(session.role)) return false;
  return normalizeRole(target.role) === 'manager'
    && usernameKey(target.supervisorUsername) === usernameKey(session.username);
}

function validateSupervisor(users, role, supervisorUsername) {
  const normalizedRole = normalizeRole(role);
  const rawSupervisor = String(supervisorUsername || '').trim();
  if (normalizedRole !== 'manager') {
    return rawSupervisor
      ? { ok: false, error: '只有管理者账号可以设置上级中层' }
      : { ok: true, supervisorUsername: null };
  }
  if (!rawSupervisor) return { ok: true, supervisorUsername: null };
  const supervisor = findUser(users, rawSupervisor);
  if (!supervisor || normalizeRole(supervisor.role) !== 'middle' || supervisor.disabled || supervisor.hidden) {
    return { ok: false, error: '上级必须是已启用的中层账号' };
  }
  return { ok: true, supervisorUsername: supervisor.username };
}

function registeredChannelIds(server) {
  return new Set([...(server?.channelIds || []), ...(server?.threadIds || [])].map(String));
}

function canAccessChannel(session, server, channelId, parentId) {
  if (!session || !server) return false;
  if (isBossRole(session.role)) return true;
  if (!isMiddleRole(session.role) && !isManagerRole(session.role)) return false;
  const registered = registeredChannelIds(server);
  if (registered.has(String(channelId))) return true;
  return Boolean(parentId) && (server.channelIds || []).map(String).includes(String(parentId));
}

const PREFIX_SEPARATORS = new Set(['-', '_', ':', '/', ' ', '·', '|']);

function webhookNameHasOwnerPrefix(name, username) {
  const targetName = String(name || '').trim();
  const owner = String(username || '').trim();
  if (!targetName || !owner) return false;
  if (targetName.length < owner.length) return false;
  if (targetName.slice(0, owner.length).toLowerCase() !== owner.toLowerCase()) return false;
  const next = targetName[owner.length];
  return next === undefined || PREFIX_SEPARATORS.has(next);
}

function webhookOwnerUsername(target, users) {
  const managers = userList(users)
    .filter((user) => normalizeRole(user?.role) === 'manager')
    .map((user) => String(user.username || ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return managers.find((username) => webhookNameHasOwnerPrefix(target?.name, username)) || null;
}

function canSeeWebhookTarget(session, target, users) {
  if (!session || !target) return false;
  if (isBossRole(session.role)) return true;
  const owner = webhookOwnerUsername(target, users);
  if (owner) return canAccessManagerScope(session, owner, users);
  // Without a user directory we can still recognize a manager's own prefix.
  // A middle must never infer ownership from their own name: targets belong
  // to managers, so an unknown owner stays boss-only.
  return isManagerRole(session.role)
    && webhookNameHasOwnerPrefix(target.name, session.username);
}

function visibleWebhookTargets(session, targets, users) {
  return (targets || []).filter((target) => canSeeWebhookTarget(session, target, users));
}

// Dedicated-target failure alerts go to the responsible manager, that
// manager's middle, and BOSS. An unassigned manager's alert is manager+BOSS.
function canSeeDedicatedTargetAlert(session, row, users) {
  if (!session || !row) return false;
  if (isBossRole(session.role)) return true;
  return canAccessManagerScope(session, row.routing_manager, users);
}

function canSeeAuditEvent(session, event, users) {
  if (!session || !event) return false;
  if (isBossRole(session.role)) return true;
  const scope = accountScopeKeys(session, users);
  return Boolean(scope && (scope.has(usernameKey(event.actor)) || scope.has(usernameKey(event.target))));
}

module.exports = {
  DAILY_ROLES,
  LEGACY_ROLE_MAP,
  normalizeRole,
  isBossRole,
  isMiddleRole,
  isManagerRole,
  isDailyRole,
  usernameKey,
  findUser,
  subordinateManagers,
  managerScopeKeys,
  scopeManagerUsernames,
  canAccessManagerScope,
  accountScopeKeys,
  canSeeUserAccount,
  canManageUserAccount,
  validateSupervisor,
  registeredChannelIds,
  canAccessChannel,
  webhookNameHasOwnerPrefix,
  webhookOwnerUsername,
  canSeeWebhookTarget,
  visibleWebhookTargets,
  canSeeDedicatedTargetAlert,
  canSeeAuditEvent,
};
