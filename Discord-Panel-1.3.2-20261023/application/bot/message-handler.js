'use strict';
const { currentDryRun } = require('./config');
const { resolveName, buildMakePayload, sendReceipt } = require('./identity');
const { forwardToMake } = require('./make-forward');
const { selectForwardTargets } = require('../lib/access-policy');

const MAX_SEEN_MESSAGE_IDS = 2000;
const seenMessageIds = new Set();

function isDuplicate(messageId) {
  if (seenMessageIds.has(messageId)) return true;
  seenMessageIds.add(messageId);
  if (seenMessageIds.size > MAX_SEEN_MESSAGE_IDS) {
    seenMessageIds.delete(seenMessageIds.values().next().value);
  }
  return false;
}

function isAllowedChannel(server, message) {
  const channelId = message.channelId;
  const parentId = message.channel?.parentId || null;
  return server.channelIds.includes(channelId)
    || server.threadIds.includes(channelId)
    || Boolean(parentId && server.channelIds.includes(parentId));
}

function buildInitialRecord({ message, botMentioned, contentForMake, liveConfig }) {
  const authorBot = Boolean(message.author?.bot);
  const authorId = message.author.id;
  const firstName = message.author.globalName || message.author.username || authorId;
  const firstNameSource = message.author.globalName
    ? 'global_display_name'
    : message.author.username
      ? 'username'
      : 'user_id';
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
    content: String(message.content ?? ''),
    botMentioned,
    contentForMake,
    processingStatus: authorBot ? 'archived' : 'processing',
    receiptStatus: authorBot ? 'not_applicable' : 'pending',
    makeStatus: authorBot ? 'bot_message' : botMentioned ? 'pending' : 'not_mentioned',
    makeTargetCount: authorBot
      ? 0
      : liveConfig.webhookTargets.filter((target) => target.enabled && target.url).length,
    attachments: [...message.attachments.values()].map((a) => ({
      filename: a.name || '附件',
      url: a.url,
      contentType: a.contentType || null,
      size: a.size || null,
    })),
    processedAt: null,
    routingManager: null,
    conflictFlag: false,
    conflictStatus: 'none',
    conflictReason: null,
    conflictManagers: [],
  };
}

function createMessageHandler({ getLiveConfig, persistHistory, getBotUserId, lookupRouting = null, onWebhookAlert = null }) {
  return async function handleMessage(message) {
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
    persistHistory(historyRecord);

    if (authorBot) {
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.info('[archive] Stored bot message without receipt or Make forwarding', {
        messageId: message.id,
        channelId: message.channelId,
      });
      return;
    }

    let member;
    try {
      member = await message.guild.members.fetch({ user: message.author.id, force: true });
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

    const names = resolveName(member, message.author.id);
    historyRecord.serverNickname = names.serverNickname;
    historyRecord.displayName = names.displayName;
    historyRecord.volunteerName = names.volunteerName;
    historyRecord.nameSource = names.nameSource;

    historyRecord.receiptStatus = await sendReceipt(message, names, message.channelId);
    historyRecord.processingStatus = 'processed';

    // Check encrypted volunteer routing table for conflict or dedicated manager routing
    const routing = typeof lookupRouting === 'function'
      ? lookupRouting(message.author.id)
      : { status: 'unmatched', routes: [], managers: [], conflictReason: null };

    if (routing.status === 'conflict') {
      historyRecord.conflictFlag = true;
      historyRecord.conflictStatus = 'pending';
      historyRecord.conflictReason = routing.conflictReason;
      historyRecord.conflictManagers = routing.managers || [];
      historyRecord.routingManager = null;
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
      console.info('[filter] Bot was not mentioned; skipped Make forwarding', { messageId: message.id });
      return;
    }
    if (!contentForMake) {
      historyRecord.makeStatus = 'empty_after_mention';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.info('[filter] Bot was mentioned but no other text remained; skipped Make forwarding', {
        messageId: message.id,
      });
      return;
    }

    const selection = selectForwardTargets(liveConfig.webhookTargets, routing);
    if (selection.dedicatedUnavailable) {
      // Fail closed: the volunteer's dedicated Webhook target is missing or
      // disabled. Never fall back to broadcasting to all enabled targets.
      // Report to the BOSS and to the volunteer's assigned middle Admin:
      // the persisted make_status surfaces in the panel routing view for
      // exactly those viewers, and the structured log/alert hook fires now.
      historyRecord.makeStatus = 'dedicated_target_unavailable';
      historyRecord.makeTargetCount = 0;
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      const alert = {
        type: 'dedicated_webhook_target_unavailable',
        messageId: message.id,
        guildId: message.guildId,
        channelId: message.channelId,
        volunteerUserId: message.author.id,
        volunteerName: names.volunteerName,
        routingManager: routing.manager || null,
        dedicatedTargetId: selection.dedicatedTargetId,
        alertRecipients: ['BOSS', routing.manager].filter(Boolean),
      };
      console.error('[webhook-alert] Dedicated target unavailable; message held, NOT broadcast', alert);
      if (typeof onWebhookAlert === 'function') {
        try { onWebhookAlert(alert); } catch { /* alerting must not break handling */ }
      }
      return;
    }
    const targets = selection.targets;
    historyRecord.makeTargetCount = targets.length;

    if (currentDryRun()) {
      historyRecord.makeStatus = 'dry_run';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.info('[dry-run] Would send message data to enabled Make targets', {
        targetCount: targets.length,
        userId: message.author.id,
        guildId: message.guildId,
        channelId: message.channelId,
        messageId: message.id,
        volunteerName: names.volunteerName,
        nameSource: names.nameSource,
        contentLength: contentForMake.length,
      });
      return;
    }
    if (!targets.length) {
      historyRecord.makeStatus = 'no_enabled_targets';
      historyRecord.processedAt = new Date().toISOString();
      persistHistory(historyRecord);
      console.info('[handler] No enabled Make target; skipped forwarding', { messageId: message.id });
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
    });
    historyRecord.makeStatus = result.makeStatus;
    historyRecord.processedAt = new Date().toISOString();
    persistHistory(historyRecord);
  };
}

module.exports = { createMessageHandler };
