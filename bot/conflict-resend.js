'use strict';

const { createHash } = require('node:crypto');
const { isValidMakeUrl, readOutboundConfig } = require('./config');
const { forwardToMake } = require('./make-forward');

// A target ID can be reused for a different URL. Bind the operator's choice
// to the exact destination without putting a Webhook secret in history.
function destinationHash(target) {
  return createHash('sha256').update(JSON.stringify([target.id, target.name, target.url])).digest('hex');
}

function archivedPayload(row) {
  const roles = JSON.parse(row.role_ids_json || '[]');
  if (!Array.isArray(roles)) throw new Error('Invalid archived role IDs');
  return {
    skipped: false,
    userId: row.user_id,
    serverNickname: row.server_nickname,
    displayName: row.display_name || row.server_nickname || row.username || row.user_id,
    volunteerName: row.volunteer_name || row.display_name || row.user_id,
    nameSource: row.name_source || (row.server_nickname ? 'server_nickname' : row.username ? 'username' : 'user_id'),
    username: row.username,
    globalName: row.global_name,
    roleIds: roles,
    joinedAt: row.joined_at,
    guildId: row.guild_id,
    channelId: row.channel_id,
    messageId: row.message_id,
    content: row.content_for_make,
    messageTimestamp: Date.parse(row.created_at),
    messageUrl: 'https://discord.com/channels/' + [row.guild_id, row.channel_id, row.message_id].join('/'),
    lookup: { memberFound: true, nicknameFound: Boolean(row.server_nickname) },
  };
}

function canReplay(row) {
  return row.conflict_status === 'resolved' && !row.conflict_flag && !row.author_bot
    && row.bot_mentioned === 1 && Boolean(row.content_for_make?.trim())
    && ['conflict_resolved', 'resend_blocked', 'resend_failed'].includes(row.make_status);
}

function matchesOwner(routing, manager) {
  return routing?.status === 'matched' && Boolean(manager)
    && routing.manager.toLowerCase() === manager.toLowerCase();
}

function stillMonitored(config, row) {
  const server = config.servers.find((s) => s.guildId === row.guild_id);
  return Boolean(server && (server.channelIds.includes(row.channel_id)
    || server.threadIds.includes(row.channel_id)
    || (row.parent_id && server.channelIds.includes(row.parent_id))));
}

function checkedTarget(row, config, routing) {
  if (!config || config.dryRun !== false || !stillMonitored(config, row)
      || !matchesOwner(routing, row.resolved_manager)
      || row.resolved_manager !== row.routing_manager
      || (routing.webhookTargetId && routing.webhookTargetId !== row.resend_target_id)) return null;
  const matches = config.webhookTargets.filter((t) => t.id === row.resend_target_id);
  const target = matches[0];
  if (matches.length !== 1 || target.enabled !== true || !isValidMakeUrl(target.url)
      || destinationHash(target) !== row.resend_target_hash) return null;
  return target;
}

function createResendWorker({ db, lookupRouting, getConfig = readOutboundConfig, forward = forwardToMake }) {
  // One atomic claim per message, including across overlapping Bot processes.
  // A crash during the HTTP request is an unknown outcome, never an auto-retry.
  const claim = db.prepare(`UPDATE received_messages SET make_status = 'resend_sending', resend_started_at = ?
    WHERE message_id = (SELECT message_id FROM received_messages WHERE make_status = 'resend_queued'
      ORDER BY resend_requested_at, created_at, message_id LIMIT 1)
      AND make_status = 'resend_queued' RETURNING *`);
  const finish = db.prepare(`UPDATE received_messages SET make_status = ?, make_target_count = ?, processed_at = ?
    WHERE message_id = ? AND make_status = 'resend_sending'`);
  const stale = db.prepare(`UPDATE received_messages SET make_status = 'resend_unknown'
    WHERE make_status = 'resend_sending' AND resend_started_at < ?`);
  const waiting = db.prepare("SELECT 1 FROM received_messages WHERE make_status = 'resend_queued' LIMIT 1");
  let busy = false;
  let lastSweep = 0;

  async function processOne(row) {
    let attempted = false;
    let status = 'resend_blocked';
    try {
      const config = getConfig();
      const target = checkedTarget(row, config, lookupRouting(row.user_id));
      if (!target || row.author_bot || !row.bot_mentioned || !row.content_for_make?.trim()
          || row.conflict_flag || row.conflict_status !== 'resolved') return;
      const payloadToMake = archivedPayload(row);
      attempted = true;
      const result = await forward({
        targets: [target], payloadToMake, messageId: row.message_id, dryRunSnapshot: false,
      });
      if (result.makeStatus === 'sent') status = 'resent';
      else if (result.makeStatus === 'dry_run') { attempted = false; status = 'resend_blocked'; }
      else status = result.failureStatuses?.[0] ? 'resend_failed' : 'resend_unknown';
    } catch {
      status = attempted ? 'resend_unknown' : 'resend_blocked';
    } finally {
      finish.run(status, attempted ? 1 : 0, new Date().toISOString(), row.message_id);
      console.info('[routing] Manual resend', { messageId: row.message_id, status });
    }
  }

  return async function drain() {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      if (now - lastSweep >= 60000) {
        stale.run(new Date(now - 120000).toISOString());
        lastSweep = now;
      }
      for (let i = 0; i < 10 && waiting.get(); i++) {
        const row = claim.get(new Date().toISOString());
        if (!row) break;
        await processOne(row);
      }
    } finally {
      busy = false;
    }
  };
}

module.exports = { destinationHash, archivedPayload, canReplay, matchesOwner, stillMonitored, createResendWorker };
