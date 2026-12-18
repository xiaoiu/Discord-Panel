'use strict';
const { currentDryRun } = require('./config');
const { resolveName, buildMakePayload, sendReceipt } = require('./identity');
const { forwardToMake } = require('./make-forward');

const MAX_SEEN_MESSAGE_IDS = 2000;
const MEMBER_CACHE_TTL_MS = 60 * 1000;
const MAX_MEMBER_CACHE = 1000;
const MAX_ATTACHMENTS = 20;
const MAX_CONCURRENT_HANDLERS = 8;

const seenMessageIds = new Set();
const memberCache = new Map();

function isDuplicate(messageId) {
  if (seenMessageIds.has(messageId)) return true;
  seenMessageIds.add(messageId);
  if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
    seenMessageIds.delete(seenMessageIds.values().next().value);
  }
  return false;
}

function isThreadChannel(channel) {
  if (!channel) return false;
  if (typeof channel.isThread === 'function') return Boolean(channel.isThread());
  return Boolean(channel.parentId && channel.isTextBased?.());
}

function isAllowedChannel(server, message) {
  const channelId = message.channelId;
  if (server.channelIds.includes(channelId) || server.threadIds.includes(channelId)) {
    return true;
  }
  const parentId = message.channel?.parentId || null;
  return Boolean(parentId && isThreadChannel(message.channel) && server.channelIds.includes(parentId));
}

function sanitizeAttachments(attachmentsCollection) {
  if (!attachmentsCollection || typeof attachmentsCollection.values !== 'function') return [];
  const safe = [];
  for (const a of attachmentsCollection.values()) {
    if (safe.length >= MAX_ATTACHMENTS) break;
    try {
      const parsed = new URL(String(a.url || ''));
      if (parsed.protocol !== 'https:') continue;
      safe.push({
        filename: String(a.name || '附件').slice(0, 200),
        url: parsed.toString(),
        contentType: a.contentType ? String(a.contentType).slice(0, 100) : null,
        size: Number.isFinite(a.size) ? a.size : null,
      });
    } catch {
      /* skip malformed attachment URL */
    }
  }
  return safe;
}

async function resolveGuildMember(message) {
  if (message.member && message.member.user) {
    return message.member;
  }
  const cacheKey = `${message.guildId}:${message.author.id}`;
  const now = Date.now();
  const hit = memberCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return hit.member;
  }
  const member = await message.guild.members.fetch(message.author.id);
  if (memberCache.size >= MAX_MEMBER_CACHE) {
    const oldest = memberCache.keys().next().value;
    if (oldest !== undefined) memberCache.delete(oldest);
  }
  memberCache.set(cacheKey, { member, expiresAt: now + MEMBER_CACHE_TTL_MS });
  return member;
}

function buildInitialRecord({ message, botMentioned, contentForMake, liveConfig }) {
  const authorBot = Boolean(message.author?.bot);
  const authorId = message.author.id;
  const firstName = message.author.username || authorId;
  const firstNameSource = message.author.username ? 'username' : 'user_id';
  return {
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    parentId: message.channel?.parentId || null,
    createdAt: new Date(message.createdTimestamp).toISOString(),
    userId: authorId,
    authorBot,
    username: message.author.username || null,
    globalName: message.author.globalName || null,
    serverNickname: null,
    displayName: firstName,
    volunteerName: firstName,
    nameSource: firstNameSource,
    content: String(message.content ?? '').slice(0, 8000),
    botMentioned,
    contentForMake: contentForMake ? contentForMake.slice(0, 8000) : null,
    processingStatus: authorBot ? 'archived' : 'processing',
    receiptStatus: authorBot ? 'not_applicable' : 'disabled',
    makeStatus: authorBot ? 'bot_message' : botMentioned ? 'pending' : 'not_mentioned',
    makeTargetCount: authorBot
      ? 0
      : liveConfig.webhookTargets.filter((target) => target.enabled && target.url).length,
    attachments: sanitizeAttachments(message.attachments),
    processedAt: null,
    routingManager: null,
    conflictFlag: false,
    conflictStatus: 'none',
    conflictReason: null,
    conflictManagers: [],
  };
}

function createConcurrencyLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

function createMessageHandler({ getLiveConfig, getOutboundConfig = getLiveConfig, persistHistory, getBotUserId, lookupRouting = null, onMemberSeen = null }) {
  const limitConcurrency = createConcurrencyLimiter(MAX_CONCURRENT_HANDLERS);

  async function processMessage(message) {
    if (!message.inGuild()) return;

    const liveConfig = getLiveConfig();
    const server = liveConfig.servers.find((s) => s.guildId === message.guildId);
    if (!server || !isAllowedChannel(server, message)) return;
    if (isDuplicate(message.id)) return;

    const botUserId = getBotUserId();
    const authorBot = Boolean(message.author?.bot);
    const originalContent = String(message.content ?? '');
    const botMentioned = !authorBot && message.mentions.users.has(botUserId);
    const botMentionPattern = new RegExp(`<@!?${botUserId}>`, 'g');
    const contentForMake = botMentioned
      ? originalContent.replace(botMentionPattern, ' ').replace(/[ \t]{2,}/g, ' ').trim()
      : null;

    const historyRecord = buildInitialRecord({
      message,
      botMentioned,
      contentForMake,
      liveConfig,
    });

    // SEC-23: Abort outbound actions if local archive persistence fails
    if (!persistHistory(historyRecord)) {
      console.error('[archive] Aborting message handling because initial DB write failed', {
        messageId: message.id,
      });
      return;
    }

    if (authorBot) {
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      return;
    }

    let member;
    try {
      member = await resolveGuildMember(message);
    } catch (error) {
      historyRecord.processingStatus = 'member_lookup_failed';
      historyRecord.receiptStatus = 'not_sent';
      historyRecord.makeStatus = botMentioned ? 'not_attempted' : 'not_mentioned';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.error('[handler] Discord member lookup failed', {
        messageId: message.id,
        status: error?.status ?? null,
        code: error?.code ?? null,
      });
      return;
    }

    if (typeof onMemberSeen === 'function') {
      try { onMemberSeen(member); } catch { /* display sync must not block handling */ }
    }
    const names = resolveName(member, message.author.id);
    historyRecord.serverNickname = names.serverNickname;
    historyRecord.displayName = names.displayName;
    historyRecord.volunteerName = names.volunteerName;
    historyRecord.nameSource = names.nameSource;

    let config = getOutboundConfig();
    const activeServer = config?.servers.find((s) => s.guildId === message.guildId);
    if (config?.receiptDebug === true && activeServer && isAllowedChannel(activeServer, message)) {
      historyRecord.receiptStatus = await sendReceipt(message, names, message.channelId);
      // The Discord request may take time. Never reuse the pre-reply
      // destination list when the routing decision happens later.
      config = getOutboundConfig();
    }
    historyRecord.processingStatus = 'processed';

    const routing = typeof lookupRouting === 'function'
      ? lookupRouting(message.author.id)
      : { status: 'error', reason: 'ROUTING_LOOKUP_UNAVAILABLE', routes: [], managers: [], conflictReason: null };

    // SEC-02: Fail-Closed when routing key or encrypted row cannot be read/verified
    if (!routing || routing.status === 'error') {
      historyRecord.makeTargetCount = 0;
      historyRecord.makeStatus = 'routing_error';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.error('[routing] Fail-Closed: routing lookup error; outbound Make delivery blocked', {
        messageId: message.id,
        reason: routing?.reason || 'UNKNOWN_ROUTING_ERROR',
      });
      return;
    }

    if (routing.status === 'conflict') {
      if (contentForMake) {
        // Retain only the extra fields needed to reconstruct the original payload.
        const payload = buildMakePayload({ message, member, names, contentForMake });
        historyRecord.roleIds = payload.roleIds;
        historyRecord.joinedAt = payload.joinedAt;
        historyRecord.globalName = payload.globalName;
        historyRecord.username = payload.username;
      }
      historyRecord.conflictFlag = true;
      historyRecord.conflictStatus = 'pending';
      historyRecord.conflictReason = routing.conflictReason;
      historyRecord.conflictManagers = routing.managers || [];
      historyRecord.routingManager = null;
      historyRecord.makeTargetCount = 0;
      historyRecord.makeStatus = 'routing_conflict';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.warn('[routing] Conflict detected; message archived with warning and NOT forwarded', {
        messageId: message.id,
        managersCount: historyRecord.conflictManagers.length,
      });
      return;
    }

    if (routing.status === 'matched') {
      historyRecord.routingManager = routing.manager || null;
    }

    if (!botMentioned) {
      historyRecord.makeStatus = 'not_mentioned';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      return;
    }
    if (!contentForMake) {
      historyRecord.makeStatus = 'empty_after_mention';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      return;
    }

    const monitored = config?.servers.find((s) => s.guildId === message.guildId);
    if (!monitored || !isAllowedChannel(monitored, message) || !['matched', 'unmatched'].includes(routing.status)) {
      historyRecord.makeStatus = 'routing_error';
      historyRecord.makeTargetCount = 0;
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      return;
    }
    const configuredCount = config.configuredWebhookCount ?? config.webhookTargets.length;
    // Count configured rows, including disabled ones. Disabling a destination
    // must not redirect unassigned people to the remaining manager.
    if (routing.status === 'unmatched' && (configuredCount > 1 || config.webhookTargets.length > 1)) {
      historyRecord.makeStatus = 'routing_unmatched';
      historyRecord.makeTargetCount = 0;
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.warn('[routing] No matching route for multiple Webhooks. Message held.', {
        messageId: message.id, configuredCount,
      });
      return;
    }
    let targets = config.webhookTargets.filter((target) => target.enabled && target.url);
    // SEC-02: Never fall back to broadcasting across all webhooks when a dedicated target is disabled or removed
    if (routing.status === 'matched' && routing.webhookTargetId) {
      targets = targets.filter((t) => t.id === routing.webhookTargetId);
      if (targets.length !== 1) {
        historyRecord.makeTargetCount = 0;
        historyRecord.makeStatus = 'dedicated_target_unavailable';
        historyRecord.processedAt = new Date().toISOString();
        persistHistory(historyRecord);
        console.warn('[routing] Dedicated Make target unavailable; blocked fallback broadcast', {
          messageId: message.id,
          webhookTargetId: routing.webhookTargetId,
        });
        return;
      }
    }
    historyRecord.makeTargetCount = targets.length;

    const dryRunSnapshot = config.dryRun !== false || currentDryRun();
    if (dryRunSnapshot) {
      historyRecord.makeStatus = 'dry_run';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.info('[dry-run] Would send message data to enabled Make targets', {
        targetCount: targets.length,
        userId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        messageId: message.id,
      });
      return;
    }
    if (!targets.length) {
      historyRecord.makeStatus = 'no_enabled_targets';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      return;
    }

    const payloadToMake = buildMakePayload({
      message,
      member,
      names,
      contentForMake,
    });
    const result = await forwardToMake({
      targets,
      payloadToMake,
      messageId: message.id,
      dryRunSnapshot: false,
    });
    historyRecord.makeStatus = result.makeStatus;
    historyRecord.processedAt = new Date().toISOString();
    persistHistory(historyRecord);
  }

  return (message) => limitConcurrency(() => processMessage(message));
}

module.exports = { createMessageHandler };
