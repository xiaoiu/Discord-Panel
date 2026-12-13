'use strict';

// Temporary access rules confirmed by Lucas (2026-12-13), pending a final
// volunteer-routing design:
// 1. Channel history: the boss (admin/root) may query every channel; a
//    middle manager may only query channels registered in the panel config
//    (servers[].channelIds, plus threads under them, plus threadIds).
//    Operators have no history access.
// 2. Webhook ownership: a target belongs to the manager whose username
//    prefixes its name (case-insensitive, followed by a separator such as
//    "-"). Managers only see/edit their own prefixed targets; the boss sees
//    all; unprefixed legacy targets are boss-only until renamed with a
//    prefix. This is temporary: a future User ID based ownership may
//    replace it, because duplicate usernames would break prefix matching.

function isBossRole(role) {
  return role === 'admin' || role === 'root';
}

function registeredChannelIds(server) {
  return new Set([...(server?.channelIds || []), ...(server?.threadIds || [])].map(String));
}

function canAccessChannel(session, server, channelId, parentId) {
  if (!session || !server) return false;
  if (isBossRole(session.role)) return true;
  if (session.role !== 'manager') return false;
  const registered = registeredChannelIds(server);
  if (registered.has(String(channelId))) return true;
  // Threads under a registered parent channel are included.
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

function canSeeWebhookTarget(session, target) {
  if (!session || !target) return false;
  if (isBossRole(session.role)) return true;
  if (session.role !== 'manager') return false;
  return webhookNameHasOwnerPrefix(target.name, session.username);
}

function visibleWebhookTargets(session, targets) {
  return (targets || []).filter((target) => canSeeWebhookTarget(session, target));
}

// Dedicated-target failure alerts go to the boss and to the middle manager
// the volunteer belongs to (routing_manager), nobody else.
function canSeeDedicatedTargetAlert(session, row) {
  if (!session || !row) return false;
  if (isBossRole(session.role)) return true;
  if (session.role !== 'manager') return false;
  return String(row.routing_manager || '').toLowerCase()
    === String(session.username || '').toLowerCase();
}

module.exports = {
  isBossRole,
  registeredChannelIds,
  canAccessChannel,
  webhookNameHasOwnerPrefix,
  canSeeWebhookTarget,
  visibleWebhookTargets,
  canSeeDedicatedTargetAlert,
};
