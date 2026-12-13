'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { applyHistorySchema, resolveHistoryDbFile: resolveDbFromSettings } = require('../history-schema');
const {
  STATE_DIR,
  PRIVATE_DIR,
  SHARED_DIR,
  USERS_FILE,
  CONFIG_FILE,
  DEFAULT_HISTORY_DB_FILE,
  SETTINGS_FILE,
  SNOWFLAKE,
  normalizeMessageLanguage,
} = require('./paths');
const { HttpError } = require('./http-util');
const { isBossRole, canViewWebhookTarget, visibleWebhookTargets } = require('./access-policy');

async function atomicWrite(file, data, mode = 0o660) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, data, { mode });
  await fsp.chmod(tmp, mode);
  await fsp.rename(tmp, file);
}

function readSettingsSync() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function readSettings() {
  try {
    const parsed = JSON.parse(await fsp.readFile(SETTINGS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}

function resolveHistoryDbFile() {
  const settings = readSettingsSync();
  return resolveDbFromSettings({
    settings,
    sharedDir: SHARED_DIR,
    fallback: DEFAULT_HISTORY_DB_FILE,
  });
}

function ensureDatabaseFilePermissions(dbPath) {
  for (const filePath of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const info = fs.statSync(filePath);
      if (
        typeof process.getuid === 'function'
        && info.uid === process.getuid()
        && (info.mode & 0o777) !== 0o660
      ) {
        fs.chmodSync(filePath, 0o660);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

let historyDb;
let historyDbFile = DEFAULT_HISTORY_DB_FILE;

function getHistoryDb() {
  return historyDb;
}

function getHistoryDbFile() {
  return historyDbFile;
}

function initializeHistoryDb() {
  historyDbFile = resolveHistoryDbFile();
  historyDb = new DatabaseSync(historyDbFile);
  applyHistorySchema(historyDb);
  ensureDatabaseFilePermissions(historyDbFile);
  return historyDb;
}

function closeHistoryDb() {
  try {
    historyDb?.close();
  } catch {
    /* already closed */
  }
  historyDb = undefined;
}

async function readUsers() {
  // Backed by accounts.sqlite (JSON panel-users.json is migrated once on boot).
  const accounts = require('./accounts-db');
  accounts.openAccountsDb();
  const users = accounts.listUsers().map((u) => ({
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: u.disabled,
    hidden: u.hidden,
    passwordHash: u.passwordHash,
    createdAt: u.createdAt,
  }));
  return { users, initialAdminId: accounts.getInitialAdminId() };
}

async function writeUsers(data) {
  // Compatibility shim: upsert the provided user set into accounts.sqlite.
  const accounts = require('./accounts-db');
  accounts.openAccountsDb();
  if (data?.initialAdminId) accounts.setInitialAdminId(data.initialAdminId);
  const incoming = Array.isArray(data?.users) ? data.users : [];
  for (const u of incoming) {
    if (!u?.username || !u.passwordHash) continue;
    const existing = accounts.getUser(u.username);
    if (!existing) {
      const created = accounts.createUser({
        id: u.id,
        username: u.username,
        role: u.role,
        passwordHash: u.passwordHash,
        disabled: Boolean(u.disabled),
        hidden: Boolean(u.hidden),
        createdAt: u.createdAt,
      });
      accounts.recordPasswordHistory(created.id, u.username, u.passwordHash, 'import');
    } else {
      accounts.updateUser(u.username, {
        role: u.role,
        disabled: u.disabled,
        hidden: u.hidden,
        passwordHash: u.passwordHash,
      });
    }
  }
}

function isSnowflake(id) {
  return SNOWFLAKE.test(String(id || ''));
}

function uniqueIds(value) {
  if (!Array.isArray(value)) throw new HttpError(400, '频道 ID 列表格式无效');
  const ids = [...new Set(value.map((v) => String(v).trim()).filter(Boolean))];
  if (ids.length > 300 || ids.some((id) => !isSnowflake(id))) {
    throw new HttpError(400, '频道或 Thread ID 无效');
  }
  return ids;
}

function validMakeUrl(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    throw new HttpError(400, 'Webhook 必须是有效的 HTTPS Make 链接');
  }
  const host = u.hostname.toLowerCase();
  const isMakeDomain = host === 'make.com'
    || host.endsWith('.make.com')
    || host === 'integromat.com'
    || host.endsWith('.integromat.com');
  if (u.protocol !== 'https:' || !isMakeDomain || u.username || u.password) {
    throw new HttpError(400, '仅接受 HTTPS 的 Make Webhook 地址');
  }
  return u.toString();
}

function maskUrl(value) {
  if (!value) return null;
  try {
    return `https://${new URL(value).hostname}/••••••••`;
  } catch {
    return '已保存（隐藏）';
  }
}

function sanitizeConfig(config, viewer = null) {
  // Webhook visibility: BOSS sees every target; a middle Admin only sees
  // their own; legacy unowned targets are BOSS-only until assigned.
  const targets = viewer ? visibleWebhookTargets(viewer, config.webhookTargets) : config.webhookTargets;
  return {
    servers: config.servers.map((s) => ({
      guildId: s.guildId,
      name: s.name || '',
      channelIds: s.channelIds,
      threadIds: s.threadIds,
    })),
    webhookTargets: targets.map((w) => ({
      id: w.id,
      name: w.name,
      enabled: Boolean(w.enabled),
      configured: Boolean(w.url),
      maskedUrl: maskUrl(w.url),
      ownerUsername: String(w.ownerUsername || ''),
    })),
    routing: { enabled: false, mappings: [] },
    messageLanguage: normalizeMessageLanguage(config.messageLanguage),
    dryRun: config.dryRun !== false,
  };
}

function defaultConfig() {
  const guildId = String(process.env.DISCORD_GUILD_ID || '').trim();
  const channelId = String(process.env.DISCORD_TEST_CHANNEL_ID || '').trim();
  const servers = guildId && isSnowflake(guildId)
    ? [{
      guildId,
      name: 'Discord 服务器',
      channelIds: channelId && isSnowflake(channelId) ? [channelId] : [],
      threadIds: [],
    }]
    : [];
  const webhook = String(process.env.MAKE_WEBHOOK_URL || '').trim();
  let webhookTargets = [];
  if (webhook) {
    try {
      webhookTargets = [{ id: crypto.randomUUID(), name: 'Make 默认目标', url: validMakeUrl(webhook), enabled: true }];
    } catch {
      webhookTargets = [];
    }
  }
  return {
    servers,
    webhookTargets,
    messageLanguage: 'en',
    dryRun: (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false',
    updatedAt: new Date().toISOString(),
  };
}

async function readConfig() {
  try {
    const config = JSON.parse(await fsp.readFile(CONFIG_FILE, 'utf8'));
    if (typeof config.dryRun !== 'boolean') {
      config.dryRun = (process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
    }
    config.messageLanguage = normalizeMessageLanguage(config.messageLanguage);
    return config;
  } catch (e) {
    if (e.code === 'ENOENT') return defaultConfig();
    throw e;
  }
}

async function writeConfig(config) {
  config.updatedAt = new Date().toISOString();
  await atomicWrite(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, 0o660);
}

async function saveBotConfig(body, viewer = null) {
  const previous = await readConfig();
  if (!Array.isArray(body.servers) || body.servers.length > 20) {
    throw new HttpError(400, '服务器列表格式无效');
  }
  const servers = body.servers.map((s) => {
    const guildId = String(s.guildId || '').trim();
    if (!isSnowflake(guildId)) throw new HttpError(400, '服务器 ID 无效');
    return {
      guildId,
      name: String(s.name || '').trim().slice(0, 100),
      channelIds: uniqueIds(s.channelIds || []),
      threadIds: uniqueIds(s.threadIds || []),
    };
  });
  if (new Set(servers.map((s) => s.guildId)).size !== servers.length) {
    throw new HttpError(400, '服务器 ID 不能重复');
  }
  if (!Array.isArray(body.webhookTargets) || body.webhookTargets.length > 20) {
    throw new HttpError(400, 'Webhook 目标列表格式无效');
  }
  const oldTargets = new Map(previous.webhookTargets.map((w) => [w.id, w]));
  const boss = !viewer || isBossRole(viewer.role);
  const submittedIds = new Set();
  const submittedTargets = body.webhookTargets.map((w) => {
    const id = String(w.id || '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, 'Webhook 目标 ID 无效');
    if (submittedIds.has(id)) throw new HttpError(400, 'Webhook 目标 ID 不能重复');
    submittedIds.add(id);
    const old = oldTargets.get(id);
    // A middle Admin may only create/edit their own targets; touching
    // another Admin's (or an unassigned legacy) target is rejected.
    if (!boss && old && !canViewWebhookTarget(viewer, old)) {
      throw new HttpError(403, '无权修改其他管理员的 Webhook 目标');
    }
    const suppliedUrl = String(w.url || '').trim();
    const url = suppliedUrl ? validMakeUrl(suppliedUrl) : (old?.url || '');
    if (!url) {
      throw new HttpError(400, `请为“${String(w.name || 'Webhook').slice(0, 40)}”填写 Make Webhook 地址`);
    }
    // Ownership: BOSS may assign/reassign; a middle Admin's targets are
    // always owned by themselves; existing ownership is otherwise kept.
    let ownerUsername = String(old?.ownerUsername || '').trim();
    if (boss && w.ownerUsername !== undefined) {
      ownerUsername = String(w.ownerUsername || '').trim().slice(0, 64);
    } else if (!boss) {
      ownerUsername = String(viewer.username || '').trim();
    }
    return {
      id,
      name: String(w.name || 'Make 目标').trim().slice(0, 80) || 'Make 目标',
      url,
      enabled: Boolean(w.enabled),
      ownerUsername,
    };
  });
  // A middle Admin's form only contains their own targets, so targets they
  // cannot see must be preserved instead of being wiped by the full replace.
  const preservedTargets = boss
    ? []
    : previous.webhookTargets.filter((w) => !canViewWebhookTarget(viewer, w));
  const webhookTargets = [...preservedTargets, ...submittedTargets];
  if (webhookTargets.length > 20) {
    throw new HttpError(400, 'Webhook 目标列表格式无效');
  }
  const newConfig = {
    servers,
    webhookTargets,
    messageLanguage: normalizeMessageLanguage(previous.messageLanguage),
    dryRun: previous.dryRun !== false,
    updatedAt: new Date().toISOString(),
  };
  const before = JSON.stringify({ servers: previous.servers, webhookTargets: previous.webhookTargets });
  const after = JSON.stringify({ servers: newConfig.servers, webhookTargets: newConfig.webhookTargets });
  if (before === after) return { config: newConfig, changed: false };
  await writeConfig(newConfig);
  return { config: newConfig, changed: true };
}

function countAdminUsers(users) {
  return (users?.users || []).filter((user) => !user.disabled && (user.role === 'admin' || user.role === 'root')).length;
}

function needsSetup(users) {
  return countAdminUsers(users) === 0;
}

module.exports = {
  STATE_DIR,
  PRIVATE_DIR,
  SHARED_DIR,
  USERS_FILE,
  CONFIG_FILE,
  DEFAULT_HISTORY_DB_FILE,
  SETTINGS_FILE,
  atomicWrite,
  readSettingsSync,
  readSettings,
  resolveHistoryDbFile,
  ensureDatabaseFilePermissions,
  getHistoryDb,
  getHistoryDbFile,
  initializeHistoryDb,
  closeHistoryDb,
  readUsers,
  writeUsers,
  isSnowflake,
  uniqueIds,
  validMakeUrl,
  maskUrl,
  sanitizeConfig,
  defaultConfig,
  readConfig,
  writeConfig,
  saveBotConfig,
  countAdminUsers,
  needsSetup,
};
