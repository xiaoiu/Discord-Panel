'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { resolveHistoryDbFile } = require('../history-schema');

const panelSharedDir = process.env.DISCORD_PANEL_SHARED_DIR || '/var/lib/discord-panel/shared';
const panelConfigPath = process.env.DISCORD_PANEL_CONFIG || path.join(panelSharedDir, 'bot-config.json');
const panelPrivateDir = process.env.DISCORD_PANEL_PRIVATE_DIR || path.join(path.dirname(panelSharedDir), 'private');
const panelSettingsPath = process.env.DISCORD_PANEL_SETTINGS || path.join(panelPrivateDir, 'panel-settings.json');

const fallbackGuildId = process.env.DISCORD_GUILD_ID?.trim();
const fallbackChannelId = process.env.DISCORD_TEST_CHANNEL_ID?.trim();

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
  return {
    servers: [{
      guildId: fallbackGuildId,
      name: 'Discord 服务器',
      channelIds: [fallbackChannelId],
      threadIds: [],
    }],
    webhookTargets: fallbackUrl
      ? [{ id: 'legacy-default', name: 'Make 默认目标', url: fallbackUrl, enabled: true }]
      : [],
    dryRun: (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false',
  };
}

function validateConfig(candidate) {
  if (!candidate || !Array.isArray(candidate.servers) || !Array.isArray(candidate.webhookTargets)) {
    throw new Error('Invalid configuration');
  }
  const servers = candidate.servers
    .filter((s) => /^\d{17,20}$/.test(String(s.guildId || '')))
    .map((s) => ({
      guildId: String(s.guildId),
      channelIds: Array.isArray(s.channelIds) ? s.channelIds.map(String) : [],
      threadIds: Array.isArray(s.threadIds) ? s.threadIds.map(String) : [],
    }));
  const webhookTargets = candidate.webhookTargets
    .filter((w) => typeof w.url === 'string' && /^https:\/\//i.test(w.url))
    .map((w) => ({
      id: String(w.id || ''),
      name: String(w.name || ''),
      url: String(w.url),
      enabled: Boolean(w.enabled),
      ownerUsername: String(w.ownerUsername || ''),
    }));
  const dryRun = typeof candidate.dryRun === 'boolean'
    ? candidate.dryRun
    : (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
  return { servers, webhookTargets, dryRun };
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
  panelConfigPath,
  historyDbPath,
  buildFallbackConfig,
  validateConfig,
  currentDryRun,
  loadConfig,
  createConfigReloader,
};
