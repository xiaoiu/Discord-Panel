'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { resolveHistoryDbFile } = require('../history-schema');

const SNOWFLAKE = /^\d{17,20}$/;
const stateRoot = process.env.PANEL_STATE_DIR || '/var/lib/discord-panel';
const panelSharedDir = process.env.DISCORD_PANEL_SHARED_DIR || path.join(stateRoot, 'shared');
const panelConfigPath = process.env.DISCORD_PANEL_CONFIG || path.join(panelSharedDir, 'bot-config.json');
const panelPrivateDir = process.env.DISCORD_PANEL_PRIVATE_DIR || path.join(path.dirname(panelSharedDir), 'private');
const panelSettingsPath = process.env.DISCORD_PANEL_SETTINGS || path.join(panelPrivateDir, 'panel-settings.json');

const fallbackGuildId = process.env.DISCORD_GUILD_ID?.trim();
const fallbackChannelId = process.env.DISCORD_TEST_CHANNEL_ID?.trim();

function isValidMakeUrl(value) {
  try {
    const u = new URL(String(value));
    const host = u.hostname.toLowerCase();
    const isMakeDomain = host === 'make.com'
      || host.endsWith('.make.com')
      || host === 'integromat.com'
      || host.endsWith('.integromat.com');
    return u.protocol === 'https:' && isMakeDomain && !u.username && !u.password;
  } catch {
    return false;
  }
}

function loadPanelSettings() {
  try {
    return JSON.parse(fs.readFileSync(panelSettingsPath, 'utf8'));
  } catch {
    return {};
  }
}

const historyDbPath = resolveHistoryDbFile({
  settings: loadPanelSettings(),
  sharedDir: panelSharedDir,
  fallback: path.join(panelSharedDir, 'received-messages.sqlite'),
});

function buildFallbackConfig() {
  const fallbackUrl = process.env.MAKE_WEBHOOK_URL?.trim();
  const validGuild = SNOWFLAKE.test(String(fallbackGuildId || ''));
  const validChannel = SNOWFLAKE.test(String(fallbackChannelId || ''));
  return {
    servers: validGuild
      ? [{
        guildId: fallbackGuildId,
        name: 'Discord 服务器',
        channelIds: validChannel ? [fallbackChannelId] : [],
        threadIds: [],
      }]
      : [],
    webhookTargets: (fallbackUrl && isValidMakeUrl(fallbackUrl))
      ? [{ id: 'legacy-default', name: 'Make 默认目标', url: fallbackUrl, enabled: true }]
      : [],
    dryRun: (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false',
    receiptDebug: false,
  };
}

function validateConfig(candidate) {
  if (!candidate || !Array.isArray(candidate.servers) || !Array.isArray(candidate.webhookTargets)) {
    throw new Error('Invalid configuration');
  }
  const servers = candidate.servers
    .filter((s) => s && SNOWFLAKE.test(String(s.guildId || '')))
    .map((s) => ({
      guildId: String(s.guildId),
      channelIds: Array.isArray(s.channelIds)
        ? s.channelIds.map(String).filter((id) => SNOWFLAKE.test(id))
        : [],
      threadIds: Array.isArray(s.threadIds)
        ? s.threadIds.map(String).filter((id) => SNOWFLAKE.test(id))
        : [],
    }));
  // SEC-12: Enforce strict Make domain allowlist in Bot process matching Panel validation
  const webhookTargets = candidate.webhookTargets
    .filter((w) => w && typeof w.url === 'string' && isValidMakeUrl(w.url))
    .map((w) => ({
      id: String(w.id || ''),
      name: String(w.name || ''),
      url: String(w.url),
      enabled: w.enabled === true,
    }));
  const dryRun = typeof candidate.dryRun === 'boolean'
    ? candidate.dryRun
    : (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
  return {
    servers, webhookTargets, dryRun,
    configuredWebhookCount: candidate.webhookTargets.length,
    receiptDebug: candidate.receiptDebug === true,
  };
}

// Use a fresh snapshot immediately before outbound work. Never fall back
// to a cached opt-in or a single environment target on a read error.
function readOutboundConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(panelConfigPath, 'utf8'));
    return { ...validateConfig(parsed), dryRun: parsed.dryRun !== false };
  } catch {
    return null;
  }
}

function currentDryRun() {
  try {
    const parsed = JSON.parse(fs.readFileSync(panelConfigPath, 'utf8'));
    if (typeof parsed.dryRun === 'boolean') return parsed.dryRun;
    return (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
  } catch {
    return true;
  }
}

function loadConfig() {
  try {
    return validateConfig(JSON.parse(fs.readFileSync(panelConfigPath, 'utf8')));
  } catch {
    return validateConfig(buildFallbackConfig());
  }
}

function createConfigReloader(onReload, onError) {
  return function reloadConfig() {
    try {
      const next = validateConfig(JSON.parse(fs.readFileSync(panelConfigPath, 'utf8')));
      onReload(next);
    } catch {
      onError();
    }
  };
}

module.exports = {
  SNOWFLAKE,
  isValidMakeUrl,
  panelConfigPath,
  historyDbPath,
  buildFallbackConfig,
  validateConfig,
  readOutboundConfig,
  currentDryRun,
  loadConfig,
  createConfigReloader,
};
