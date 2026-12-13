'use strict';
/**
 * Channel history authorization + Webhook target ownership policy.
 *
 * Business rules confirmed by Lucas (2026-12-13):
 * - The biggest Admin ("BOSS", role admin/root) may query every channel and
 *   see every Webhook target.
 * - A middle Admin ("manager") may only query channels registered in the
 *   panel configuration (servers[].channelIds / threadIds, including threads
 *   under a registered parent channel), and may only see Webhook targets
 *   owned by themselves.
 * - This channel rule is TEMPORARY: the volunteer-routing design is not
 *   finalized yet, so registered Channel IDs are the interim allowlist.
 * - A dedicated Webhook target that is missing/disabled must fail closed:
 *   never fall back to broadcasting to all enabled targets. The failure is
 *   reported to the BOSS and to the volunteer's assigned middle Admin.
 */

function isBossRole(role) {
  return role === 'root' || role === 'admin';
}

function isMiddleRole(role) {
  return role === 'manager';
}

function registeredChannelIds(server) {
  const ids = new Set();
  for (const id of server?.channelIds || []) ids.add(String(id));
  for (const id of server?.threadIds || []) ids.add(String(id));
  return ids;
}

/**
 * Temporary channel authorization (see header). `parentId` is the archived
 * parent channel for threads; a thread under a registered channel counts as
 * registered for middle Admins.
 */
function canViewChannel(viewer, server, channelId, parentId = null) {
  if (!viewer || !server || !channelId) return false;
  if (isBossRole(viewer.role)) return true;
  if (!isMiddleRole(viewer.role)) return false;
  const registered = registeredChannelIds(server);
  if (registered.has(String(channelId))) return true;
  return Boolean(parentId && registered.has(String(parentId)));
}

function targetOwner(target) {
  return String(target?.ownerUsername || '').trim();
}

function canViewWebhookTarget(viewer, target) {
  if (!viewer || !target) return false;
  if (isBossRole(viewer.role)) return true;
  if (!isMiddleRole(viewer.role)) return false;
  const owner = targetOwner(target);
  // Legacy targets without an owner are BOSS-only until the BOSS assigns one;
  // middle Admins must not see each other's (or unassigned) targets.
  return Boolean(owner)
    && owner.toLowerCase() === String(viewer.username || '').trim().toLowerCase();
}

function visibleWebhookTargets(viewer, targets) {
  return (targets || []).filter((target) => canViewWebhookTarget(viewer, target));
}

/**
 * Decide forwarding targets for a routed volunteer message.
 * Returns { targets, dedicatedUnavailable }.
 * - matched + dedicated target id: only that target, and only if enabled
 *   with a URL; otherwise dedicatedUnavailable=true and targets=[] (fail
 *   closed, no broadcast fallback).
 * - otherwise (unmatched, or matched without a dedicated target): the
 *   existing "follow all enabled targets" behaviour is preserved.
 */
function selectForwardTargets(webhookTargets, routing) {
  const enabled = (webhookTargets || []).filter((t) => t.enabled && t.url);
  const dedicatedId = routing?.status === 'matched'
    ? String(routing.webhookTargetId || '').trim()
    : '';
  if (!dedicatedId) return { targets: enabled, dedicatedUnavailable: false };
  const dedicated = enabled.filter((t) => t.id === dedicatedId);
  if (dedicated.length) return { targets: dedicated, dedicatedUnavailable: false };
  return { targets: [], dedicatedUnavailable: true, dedicatedTargetId: dedicatedId };
}

module.exports = {
  isBossRole,
  isMiddleRole,
  registeredChannelIds,
  canViewChannel,
  targetOwner,
  canViewWebhookTarget,
  visibleWebhookTargets,
  selectForwardTargets,
};
