'use strict';

// Four-layer organization:
//   Founder -> Manager -> Operator -> Volunteer
// Volunteers have no panel account. Daily panel roles are founder/manager/operator;
// root remains a hidden disaster-recovery account with founder-level scope.
// Only one Founder account may exist at any time.
//
// Scope is always resolved on the server from the account hierarchy:
// - operator: only their own volunteers, webhook targets, history and alerts.
// - manager: only subordinate operators (users.supervisorId === manager.id,
//   or fallback users.supervisorUsername === manager.username).
//   Unassigned operators are therefore invisible to every manager.
// - founder/root: all business data.
//
// Webhook ownership uses username prefix (case-insensitive, followed by a
// separator) and is kept synchronized when an operator renames their username.

const DAILY_ROLES = Object.freeze(['founder', 'manager', 'operator']);
const CANONICAL_ROLE_MAP = Object.freeze({
  founder: 'founder',
  manager: 'manager',
  operator: 'operator',
  root: 'root',
  // Legacy aliases for callers/data predating the Founder/Manager/Operator rename
  boss: 'founder',
  admin: 'founder',
  middle: 'manager',
});

function normalizeRole(role) {
  return CANONICAL_ROLE_MAP[String(role || '').trim().toLowerCase()] || 'operator';
}

function isFounderRole(role) {
  const normalized = normalizeRole(role);
  return normalized === 'founder' || normalized === 'root';
}

function isManagerRole(role) {
  return normalizeRole(role) === 'manager';
}

function isOperatorRole(role) {
  return normalizeRole(role) === 'operator';
}

function isDailyRole(role) {
  return DAILY_ROLES.includes(normalizeRole(role));
}

// Compatibility aliases for older internal callers
const isBossRole = isFounderRole;
const isMiddleRole = isManagerRole;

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

function findUserById(users, userId) {
  const id = String(userId || '').trim();
  if (!id) return null;
  return userList(users).find((user) => user?.id === id) || null;
}

function isSubordinateOfManager(operator, managerOrUsername, users) {
  if (!operator || normalizeRole(operator.role) !== 'operator') return false;
  const manager = typeof managerOrUsername === 'object' && managerOrUsername !== null
    ? managerOrUsername
    : findUser(users, managerOrUsername);
  const managerId = manager?.id || (typeof managerOrUsername === 'object' ? managerOrUsername?.userId : null);
  if (managerId && operator.supervisorId) {
    return operator.supervisorId === managerId;
  }
  const managerName = manager?.username || (typeof managerOrUsername === 'string' ? managerOrUsername : '');
  const key = usernameKey(managerName);
  return Boolean(key && usernameKey(operator.supervisorUsername) === key);
}

function subordinateOperators(users, managerOrUsername) {
  const list = userList(users);
  return list.filter((user) => isSubordinateOfManager(user, managerOrUsername, list));
}

// Compatibility alias
const subordinateManagers = subordinateOperators;

// Operator usernames whose business data the actor may access. Founder/root use
// null as the explicit "all operators" sentinel; every other actor gets a Set
// of lowercase usernames (possibly empty).
function operatorScopeKeys(session, users) {
  if (!session) return new Set();
  if (isFounderRole(session.role)) return null;
  if (isOperatorRole(session.role)) {
    return new Set([usernameKey(session.username)].filter(Boolean));
  }
  if (isManagerRole(session.role)) {
    if (!users && Array.isArray(session.scopeOperatorUsernames)) {
      return new Set(session.scopeOperatorUsernames.map(usernameKey).filter(Boolean));
    }
    if (!users && Array.isArray(session.scopeManagerUsernames)) {
      return new Set(session.scopeManagerUsernames.map(usernameKey).filter(Boolean));
    }
    return new Set(subordinateOperators(users, session)
      .map((user) => usernameKey(user.username))
      .filter(Boolean));
  }
  return new Set();
}

const managerScopeKeys = operatorScopeKeys;

function scopeOperatorUsernames(session, users) {
  const scope = operatorScopeKeys(session, users);
  if (scope === null) {
    return userList(users)
      .filter((user) => normalizeRole(user?.role) === 'operator')
      .map((user) => user.username);
  }
  const byKey = new Map(userList(users).map((user) => [usernameKey(user?.username), user?.username]));
  return [...scope].map((key) => byKey.get(key) || key);
}

const scopeManagerUsernames = scopeOperatorUsernames;

function canAccessOperatorScope(session, operatorUsername, users) {
  if (!session || !operatorUsername) return false;
  if (isFounderRole(session.role)) return true;
  const scope = operatorScopeKeys(session, users);
  return Boolean(scope?.has(usernameKey(operatorUsername)));
}

const canAccessManagerScope = canAccessOperatorScope;

function accountScopeKeys(session, users) {
  if (!session) return new Set();
  if (isFounderRole(session.role)) return null;
  const keys = new Set([usernameKey(session.username)].filter(Boolean));
  if (isManagerRole(session.role)) {
    for (const operator of subordinateOperators(users, session)) {
      keys.add(usernameKey(operator.username));
    }
  }
  return keys;
}

function canSeeUserAccount(session, target, users) {
  if (!session || !target || normalizeRole(target.role) === 'root' || target.hidden) return false;
  if (isFounderRole(session.role)) return true;
  if (session.userId && target.id && session.userId === target.id) return true;
  const scope = accountScopeKeys(session, users);
  return Boolean(scope?.has(usernameKey(target.username)));
}

function canManageUserAccount(session, target, users) {
  if (!session || !target || normalizeRole(target.role) === 'root' || target.hidden) return false;
  if (isFounderRole(session.role)) return true;
  if (!isManagerRole(session.role)) return false;
  return isSubordinateOfManager(target, session, users);
}

function canRenameUserAccount(session, target, users) {
  if (!session || !target || normalizeRole(target.role) === 'root' || target.hidden) return false;
  if (session.userId && target.id && session.userId === target.id) return true;
  if (usernameKey(session.username) === usernameKey(target.username)) return true;
  if (isFounderRole(session.role)) {
    return normalizeRole(target.role) !== 'founder';
  }
  if (isManagerRole(session.role)) {
    return isSubordinateOfManager(target, session, users);
  }
  return false;
}

function validateSupervisor(users, role, supervisorUsername) {
  const normalizedRole = normalizeRole(role);
  const rawSupervisor = String(supervisorUsername || '').trim();
  if (normalizedRole !== 'operator') {
    return rawSupervisor
      ? { ok: false, error: '只有 Operator 账号可以设置上级 Manager' }
      : { ok: true, supervisorUsername: null, supervisorId: null };
  }
  if (!rawSupervisor) return { ok: true, supervisorUsername: null, supervisorId: null };
  const supervisor = findUser(users, rawSupervisor);
  if (!supervisor || normalizeRole(supervisor.role) !== 'manager' || supervisor.disabled || supervisor.hidden) {
    return { ok: false, error: '上级必须是已启用的 Manager 账号' };
  }
  return { ok: true, supervisorUsername: supervisor.username, supervisorId: supervisor.id || null };
}

function registeredChannelIds(server) {
  return new Set([...(server?.channelIds || []), ...(server?.threadIds || [])].map(String));
}

function canAccessChannel(session, server, channelId, parentId) {
  if (!session || !server) return false;
  if (isFounderRole(session.role)) return true;
  if (!isManagerRole(session.role) && !isOperatorRole(session.role)) return false;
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
  const operators = userList(users)
    .filter((user) => normalizeRole(user?.role) === 'operator')
    .map((user) => String(user.username || ''))
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  return operators.find((username) => webhookNameHasOwnerPrefix(target?.name, username)) || null;
}

function canSeeWebhookTarget(session, target, users) {
  if (!session || !target) return false;
  if (isFounderRole(session.role)) return true;
  const owner = webhookOwnerUsername(target, users);
  if (owner) return canAccessOperatorScope(session, owner, users);
  // Without a user directory we can still recognize an operator's own prefix.
  // A manager must never infer ownership from their own name: targets belong
  // to operators, so an unknown owner stays founder-only.
  return isOperatorRole(session.role)
    && webhookNameHasOwnerPrefix(target.name, session.username);
}

function visibleWebhookTargets(session, targets, users) {
  return (targets || []).filter((target) => canSeeWebhookTarget(session, target, users));
}

// Dedicated-target failure alerts go to the responsible operator, that
// operator's manager, and Founder. An unassigned operator's alert is operator+Founder.
function canSeeDedicatedTargetAlert(session, row, users) {
  if (!session || !row) return false;
  if (isFounderRole(session.role)) return true;
  return canAccessOperatorScope(session, row.routing_manager, users);
}

function canSeeAuditEvent(session, event, users) {
  if (!session || !event) return false;
  if (isFounderRole(session.role)) return true;
  const scope = accountScopeKeys(session, users);
  return Boolean(scope && (scope.has(usernameKey(event.actor)) || scope.has(usernameKey(event.target))));
}

module.exports = {
  DAILY_ROLES,
  CANONICAL_ROLE_MAP,
  LEGACY_ROLE_MAP: CANONICAL_ROLE_MAP,
  normalizeRole,
  isFounderRole,
  isBossRole,
  isManagerRole,
  isMiddleRole,
  isOperatorRole,
  isDailyRole,
  usernameKey,
  findUser,
  findUserById,
  isSubordinateOfManager,
  subordinateOperators,
  subordinateManagers,
  operatorScopeKeys,
  managerScopeKeys,
  scopeOperatorUsernames,
  scopeManagerUsernames,
  canAccessOperatorScope,
  canAccessManagerScope,
  accountScopeKeys,
  canSeeUserAccount,
  canManageUserAccount,
  canRenameUserAccount,
  validateSupervisor,
  registeredChannelIds,
  canAccessChannel,
  PREFIX_SEPARATORS,
  webhookNameHasOwnerPrefix,
  webhookOwnerUsername,
  canSeeWebhookTarget,
  visibleWebhookTargets,
  canSeeDedicatedTargetAlert,
  canSeeAuditEvent,
};
