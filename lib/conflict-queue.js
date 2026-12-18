'use strict';
const { HttpError } = require('./http-util');
const { canAccessManagerScope, usernameKey, webhookOwnerUsername, isBossRole } = require('./access-policy');
const { lookupUserRouting, selectedMessageIds } = require('./volunteer-routing');
const { canReplay, destinationHash, matchesOwner, stillMonitored } = require('../bot/conflict-resend');
const { isValidMakeUrl } = require('../bot/config');

// Called within the same BEGIN IMMEDIATE as ownership changes. Do not accept
// a URL, payload, or an assertion of message ownership from the browser.
function queueConfirmedMessages(db, { ids, userId, manager, viewer, refs, targetId, confirmed }) {
  selectedMessageIds(ids);
  if (confirmed !== true) throw new HttpError(400, '补发前请明确确认');
  const { users, config } = refs;
  if (!manager || !canAccessManagerScope(viewer, manager, users)
      || !refs.validManagers.has(usernameKey(manager))) {
    throw new HttpError(403, '无权为该 Operator 补发消息');
  }
  if (config.dryRun !== false) throw new HttpError(409, '安全拦截已开启，不能补发');
  const routing = lookupUserRouting(db, userId);
  if (!matchesOwner(routing, manager)) throw new HttpError(409, '请先确认唯一的路由归属');
  const targets = config.webhookTargets.filter((t) => t.id === targetId);
  const target = targets[0];
  const owner = target && webhookOwnerUsername(target, users);
  // Never fall back from a dedicated target. A single legacy unowned target
  // may be selected explicitly by a global administrator only.
  const legacy = !owner && config.webhookTargets.length === 1 && isBossRole(viewer.role);
  if (targets.length !== 1 || target.enabled !== true || !isValidMakeUrl(target.url)
      || (routing.webhookTargetId && routing.webhookTargetId !== target.id)
      || (!legacy && usernameKey(owner) !== usernameKey(manager))) {
    throw new HttpError(409, '没有可用的对应 Webhook，请检查归属和启用状态');
  }
  const get = db.prepare('SELECT * FROM received_messages WHERE message_id = ?');
  const queue = db.prepare(`UPDATE received_messages SET make_status = 'resend_queued',
    make_target_count = 0, resend_target_id = ?, resend_target_hash = ?,
    resend_requested_by = ?, resend_requested_at = ?, resend_started_at = NULL
    WHERE message_id = ? AND make_status = ?`);
  const now = new Date().toISOString();
  const fingerprint = destinationHash(target);
  for (const id of ids) {
    const row = get.get(id);
    if (!row || row.user_id !== userId || !canReplay(row)
        || usernameKey(row.resolved_manager) !== usernameKey(manager)
        || row.routing_manager !== row.resolved_manager || !stillMonitored(config, row)) {
      throw new HttpError(409, '消息状态或归属已变化，请刷新后重新选择');
    }
    if (queue.run(target.id, fingerprint, viewer.username, now, id, row.make_status).changes !== 1) {
      throw new HttpError(409, '消息状态或归属已变化，请刷新后重新选择');
    }
  }
  return ids.length;
}

module.exports = { queueConfirmedMessages };
