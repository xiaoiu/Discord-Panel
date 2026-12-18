'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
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
const {
  DEFAULT_IDLE_LOGOUT_MINUTES,
  normalizeIdleLogoutMinutes,
} = require('./idle-policy');

let configMutex = Promise.resolve();

function withConfigLock(fn) {
  const next = configMutex.then(fn, fn);
  configMutex = next.catch(() => {});
  return next;
}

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

function getIdleLogoutMinutesSync() {
  const settings = readSettingsSync();
  return normalizeIdleLogoutMinutes(settings.idleLogoutMinutes)
    ?? DEFAULT_IDLE_LOGOUT_MINUTES;
}

async function updateIdleLogoutMinutes(minutes) {
  const normalized = normalizeIdleLogoutMinutes(minutes);
  if (normalized === null) return null;
  return withConfigLock(async () => {
    const settings = await readSettings();
    const changed = settings.idleLogoutMinutes !== normalized;
    if (changed) {
      settings.idleLogoutMinutes = normalized;
      await atomicWrite(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, 0o600);
    }
    return { minutes: normalized, changed };
  });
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
  const accounts = require('./accounts-db');
  accounts.openAccountsDb();
  const users = accounts.listUsers().map((u) => ({
    id: u.id,
    userId: u.id,
    username: u.username,
    role: u.role,
    supervisorId: u.supervisorId || null,
    supervisorUsername: u.supervisorUsername || null,
    disabled: u.disabled,
    hidden: u.hidden,
    mustChangePassword: Boolean(u.mustChangePassword),
    passwordHash: u.passwordHash,
    loginSalt: u.loginSalt,
    loginVerifier: u.loginVerifier,
    createdAt: u.createdAt,
  }));
  const initialBossId = accounts.getInitialBossId();
  return { users, initialBossId, initialAdminId: initialBossId };
}

async function writeUsers(data) {
  const accounts = require('./accounts-db');
  accounts.openAccountsDb();
  accounts.runInTransaction(() => {
    const initialBossId = data?.initialBossId || data?.initialAdminId;
    if (initialBossId) accounts.setInitialBossId(initialBossId);
    const incoming = Array.isArray(data?.users) ? data.users : [];
    for (const u of incoming) {
      if (!u?.username || (!u.passwordHash && !u.loginVerifier)) continue;
      const existing = accounts.getUser(u.username);
      if (!existing) {
        const created = accounts.createUser({
          id: u.id,
          username: u.username,
          role: u.role,
          supervisorUsername: u.supervisorUsername || u.middleUsername || null,
          passwordHash: u.passwordHash || '',
          loginSalt: u.loginSalt || null,
          loginVerifier: u.loginVerifier || null,
          disabled: Boolean(u.disabled),
          hidden: Boolean(u.hidden),
          createdAt: u.createdAt,
        });
        accounts.recordPasswordHistory(
          created.id,
          u.username,
          u.loginVerifier || u.passwordHash,
          'import',
          u.loginSalt || null,
        );
      } else {
        accounts.updateUser(u.username, {
          role: u.role,
          supervisorUsername: u.supervisorUsername || u.middleUsername || null,
          disabled: u.disabled,
          hidden: u.hidden,
          ...(u.passwordHash !== undefined ? { passwordHash: u.passwordHash } : {}),
        });
      }
    }
  });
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

function isValidMakeWebhookUrl(value) {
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

function validMakeUrl(value) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    throw new HttpError(400, 'Webhook 必须是有效的 HTTPS Make 链接');
  }
  if (!isValidMakeWebhookUrl(u.toString())) {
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

function sanitizeConfig(config, session, users = null) {
  const { visibleWebhookTargets } = require('./access-policy');
  return {
    servers: config.servers.map((s) => ({
      guildId: s.guildId,
      name: s.name || '',
      channelIds: s.channelIds,
      threadIds: s.threadIds,
    })),
    webhookTargets: (session ? visibleWebhookTargets(session, config.webhookTargets, users) : config.webhookTargets).map((w) => ({
      id: w.id,
      name: w.name,
      enabled: Boolean(w.enabled),
      configured: Boolean(w.url),
      maskedUrl: maskUrl(w.url),
    })),
    routing: { enabled: false, mappings: [] },
    messageLanguage: normalizeMessageLanguage(config.messageLanguage),
    dryRun: config.dryRun !== false,
    receiptDebug: config.receiptDebug === true,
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
    receiptDebug: false,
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
    config.receiptDebug = config.receiptDebug === true;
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

async function saveBotConfig(body, session, users = null) {
  return withConfigLock(async () => {
    if (!body || typeof body !== 'object') {
      throw new HttpError(400, '请求格式无效');
    }
    const previous = await readConfig();
    if (!Array.isArray(body.servers) || body.servers.length > 20) {
      throw new HttpError(400, '服务器列表格式无效');
    }
    const servers = body.servers.map((s) => {
      if (!s || typeof s !== 'object') throw new HttpError(400, '服务器列表格式无效');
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
    const { isFounderRole, canSeeWebhookTarget, webhookOwnerUsername, canAccessOperatorScope } = require('./access-policy');
    const isFounder = !session || isFounderRole(session.role);
    if (!isFounder) {
      const normalizeServers = (list) => JSON.stringify((list || []).map((server) => ({
        guildId: String(server.guildId || ''),
        name: String(server.name || ''),
        channelIds: [...(server.channelIds || [])].map(String),
        threadIds: [...(server.threadIds || [])].map(String),
      })));
      if (normalizeServers(servers) !== normalizeServers(previous.servers)) {
        throw new HttpError(403, '只有 Founder 可以修改服务器与频道配置');
      }
    }
    const oldTargets = new Map(previous.webhookTargets.map((w) => [w.id, w]));
    const webhookTargets = body.webhookTargets.map((w) => {
      if (!w || typeof w !== 'object') throw new HttpError(400, 'Webhook 目标列表格式无效');
      const id = String(w.id || '').trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new HttpError(400, 'Webhook 目标 ID 无效');
      const old = oldTargets.get(id);
      const suppliedUrl = String(w.url || '').trim();
      const url = suppliedUrl ? validMakeUrl(suppliedUrl) : (old?.url || '');
      if (!url) {
        throw new HttpError(400, `请为“${String(w.name || 'Webhook').slice(0, 40)}”填写 Make Webhook 地址`);
      }
      return {
        id,
        name: String(w.name || 'Make 目标').trim().slice(0, 80) || 'Make 目标',
        url,
        enabled: Boolean(w.enabled),
      };
    });
    if (new Set(webhookTargets.map((w) => w.id)).size !== webhookTargets.length) {
      throw new HttpError(400, 'Webhook 目标 ID 无效');
    }
    // Webhook prefix isolation: targets belong to operators. An operator submits
    // only their own prefixed targets; a manager submits only subordinate
    // operators' targets. Targets outside the actor's scope are preserved.
    let mergedTargets = webhookTargets;
    if (session && !isFounder) {
      for (const target of webhookTargets) {
        const owner = webhookOwnerUsername(target, users);
        if (!owner || !canAccessOperatorScope(session, owner, users)) {
          const exampleOwner = session.role === 'operator' ? session.username : 'Operator用户名';
          throw new HttpError(400, `Webhook 名称必须以作用域内 Operator 用户名作前缀（例如 ${exampleOwner}-目标名）`);
        }
        const old = oldTargets.get(target.id);
        if (old && !canSeeWebhookTarget(session, old, users)) {
          throw new HttpError(403, '无权修改作用域外的 Webhook 目标');
        }
      }
      const submittedIds = new Set(webhookTargets.map((w) => w.id));
      const preserved = previous.webhookTargets.filter(
        (w) => !submittedIds.has(w.id) && !canSeeWebhookTarget(session, w, users),
      );
      mergedTargets = [...preserved, ...webhookTargets];
    }
    const newConfig = {
      servers,
      webhookTargets: mergedTargets,
      messageLanguage: normalizeMessageLanguage(previous.messageLanguage),
      dryRun: previous.dryRun !== false,
      receiptDebug: previous.receiptDebug === true,
      updatedAt: new Date().toISOString(),
    };
    const before = JSON.stringify({ servers: previous.servers, webhookTargets: previous.webhookTargets });
    const after = JSON.stringify({ servers: newConfig.servers, webhookTargets: newConfig.webhookTargets });
    if (before === after) return { config: newConfig, changed: false };
    await writeConfig(newConfig);
    return { config: newConfig, changed: true };
  });
}

async function renameWebhookOwnerPrefix(oldUsername, newUsername) {
  const prevName = String(oldUsername || '').trim();
  const nextName = String(newUsername || '').trim();
  if (!prevName || !nextName || prevName.toLowerCase() === nextName.toLowerCase()) {
    return 0;
  }
  const { webhookNameHasOwnerPrefix } = require('./access-policy');
  return withConfigLock(async () => {
    const config = await readConfig();
    let changed = 0;
    const webhookTargets = (config.webhookTargets || []).map((target) => {
      const currentName = String(target?.name || '').trim();
      if (!webhookNameHasOwnerPrefix(currentName, prevName)) return target;
      changed += 1;
      const suffix = currentName.slice(prevName.length);
      return {
        ...target,
        name: `${nextName}${suffix}`.slice(0, 80),
      };
    });
    if (!changed) return 0;
    await writeConfig({
      ...config,
      webhookTargets,
      updatedAt: new Date().toISOString(),
    });
    return changed;
  });
}

function countFounderUsers(users) {
  return (users?.users || []).filter((user) => !user.disabled && (user.role === 'founder' || user.role === 'root')).length;
}

const countBossUsers = countFounderUsers;
const countAdminUsers = countFounderUsers;

function needsSetup(users) {
  const accounts = require('./accounts-db');
  accounts.openAccountsDb();
  if (accounts.getMeta('setup_completed') === '1') {
    return false;
  }
  const list = users?.users || [];
  if (countFounderUsers(users) > 0) {
    accounts.setMeta('setup_completed', '1');
    return false;
  }
  return list.length === 0;
}

module.exports = {
  STATE_DIR,
  PRIVATE_DIR,
  SHARED_DIR,
  USERS_FILE,
  CONFIG_FILE,
  DEFAULT_HISTORY_DB_FILE,
  SETTINGS_FILE,
  withConfigLock,
  atomicWrite,
  readSettingsSync,
  readSettings,
  getIdleLogoutMinutesSync,
  updateIdleLogoutMinutes,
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
  isValidMakeWebhookUrl,
  validMakeUrl,
  maskUrl,
  sanitizeConfig,
  defaultConfig,
  readConfig,
  writeConfig,
  saveBotConfig,
  renameWebhookOwnerPrefix,
  countFounderUsers,
  countBossUsers,
  countAdminUsers,
  needsSetup,
};
