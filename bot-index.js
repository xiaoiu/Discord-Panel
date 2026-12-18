'use strict';
process.umask(0o007);

const fs = require('node:fs');
const { Client, Events, GatewayIntentBits } = require('discord.js');

const {
  SNOWFLAKE,
  panelConfigPath,
  historyDbPath,
  loadConfig,
  readOutboundConfig,
  createConfigReloader,
} = require('./bot/config');
const { createHistoryStore } = require('./bot/history-store');
const { createMessageHandler } = require('./bot/message-handler');
const { createMemberSync } = require('./bot/member-sync');
const { createResendWorker } = require('./bot/conflict-resend');

const token = process.env.DISCORD_TOKEN?.trim();
const fallbackGuildId = process.env.DISCORD_GUILD_ID?.trim();
const fallbackChannelId = process.env.DISCORD_TEST_CHANNEL_ID?.trim();

if (!token) {
  console.error('[startup] DISCORD_TOKEN is missing');
  process.exit(1);
}
if (!fallbackGuildId || !SNOWFLAKE.test(fallbackGuildId)) {
  console.error('[startup] DISCORD_GUILD_ID is missing or not a valid Discord Snowflake');
  process.exit(1);
}
if (!fallbackChannelId || !SNOWFLAKE.test(fallbackChannelId)) {
  console.error('[startup] DISCORD_TEST_CHANNEL_ID is missing or not a valid Discord Snowflake');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent,
  ],
});

const { db: historyDb, persistHistory, lookupRouting } = createHistoryStore(historyDbPath);
const drainResends = createResendWorker({ db: historyDb, lookupRouting });
let resendTimer = null;
let liveConfig = loadConfig();

const memberSync = createMemberSync({
  db: historyDb,
  getGuildIds: () => {
    const ids = liveConfig.servers.map((server) => server.guildId);
    return ids.length ? ids : [fallbackGuildId];
  },
});

const handleMessage = createMessageHandler({
  getLiveConfig: () => liveConfig,
  getOutboundConfig: readOutboundConfig,
  persistHistory,
  getBotUserId: () => client.user.id,
  lookupRouting,
  onMemberSeen: (member) => memberSync.onMemberUpsert(member),
});

const reloadConfig = createConfigReloader(
  (next) => {
    liveConfig = next;
    console.info('[config] Loaded panel configuration', {
      servers: next.servers.length,
      monitoredChannels: next.servers.reduce((n, s) => n + s.channelIds.length, 0),
      monitoredThreads: next.servers.reduce((n, s) => n + s.threadIds.length, 0),
      webhookTargets: next.webhookTargets.filter((w) => w.enabled).length,
      dryRun: next.dryRun,
    });
  },
  () => {
    console.error('[config] Could not reload panel configuration; retaining previous settings');
  },
);

fs.watchFile(panelConfigPath, { interval: 1500, persistent: false }, reloadConfig);

const MEMBER_SYNC_INTERVAL_MS = 15 * 60 * 1000;
let memberSyncTimer = null;

client.once(Events.ClientReady, (readyClient) => {
  const checkResends = () => drainResends().catch((error) => {
    console.error('[routing] Could not check manual resends', { code: error?.code });
  });
  checkResends();
  resendTimer = setInterval(checkResends, 2000);
  resendTimer.unref?.();
  memberSync.syncAll(readyClient).catch(() => {});
  memberSyncTimer = setInterval(() => {
    memberSync.syncAll(readyClient).catch(() => {});
  }, MEMBER_SYNC_INTERVAL_MS);
  memberSyncTimer.unref?.();
  console.info('[startup] Discord Gateway connected', {
    bot: readyClient.user.tag,
    guildCount: liveConfig.servers.length,
    dryRun: liveConfig.dryRun,
  });
});

client.on(Events.GuildMemberAdd, (member) => memberSync.onMemberUpsert(member));
client.on(Events.GuildMemberUpdate, (_oldMember, newMember) => memberSync.onMemberUpsert(newMember));
client.on(Events.GuildMemberRemove, (member) => memberSync.onMemberRemove(member));

client.on(Events.MessageCreate, (message) => {
  handleMessage(message).catch((error) => {
    console.error('[handler] Unexpected error', {
      name: error?.name ?? 'Error',
      messageId: message.id,
    });
  });
});

client.on(Events.Error, (error) => {
  console.error('[gateway] Discord client error', {
    name: error?.name ?? 'Error',
    code: error?.code ?? null,
  });
});

function shutdown(signal) {
  console.info(`[shutdown] Received ${signal}; closing Discord Gateway`);
  fs.unwatchFile(panelConfigPath, reloadConfig);
  if (memberSyncTimer) clearInterval(memberSyncTimer);
  if (resendTimer) clearInterval(resendTimer);
  historyDb.close();
  client.destroy();
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

client.login(token).catch((error) => {
  const detail = String(error?.message ?? 'Unknown login error')
    .replaceAll(token, '[REDACTED]')
    .slice(0, 300);
  console.error('[startup] Discord login failed', {
    name: error?.name ?? 'Error',
    code: error?.code ?? null,
    detail,
  });
  process.exit(1);
});
