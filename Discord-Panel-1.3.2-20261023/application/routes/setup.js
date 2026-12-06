'use strict';
const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;
const { DatabaseSync } = require('node:sqlite');
const { HttpError, json, readBody } = require('../lib/http-util');
const {
  STATE_DIR,
  PRIVATE_DIR,
  SHARED_DIR,
  SETTINGS_FILE,
} = require('../lib/paths');
const {
  atomicWrite,
  initializeHistoryDb,
  closeHistoryDb,
  getHistoryDbFile,
  ensureDatabaseFilePermissions,
  needsSetup,
  readUsers,
  writeUsers,
  defaultConfig,
  writeConfig,
  DEFAULT_HISTORY_DB_FILE,
  CONFIG_FILE,
} = require('../lib/store');
const { applyHistorySchema } = require('../history-schema');
const accounts = require('../lib/accounts-db');
const { ensureServerEccKey, createRootCredential } = require('../lib/security');

function allowedDbPath(dbPath) {
  const allowedRoots = [STATE_DIR, SHARED_DIR, PRIVATE_DIR, path.dirname(DEFAULT_HISTORY_DB_FILE)];
  return allowedRoots.some((root) => {
    const normalized = path.resolve(root);
    return dbPath === normalized || dbPath.startsWith(normalized + path.sep);
  });
}

function assertDbPath(dbPath) {
  if (!dbPath || dbPath.length > 512) throw new HttpError(400, '数据库文件路径无效');
  if (!/\.sqlite$/i.test(dbPath) && !/\.db$/i.test(dbPath)) {
    throw new HttpError(400, '数据库文件路径应以 .sqlite 或 .db 结尾');
  }
  if (!allowedDbPath(dbPath)) {
    throw new HttpError(400, '数据库文件必须位于数据目录或状态目录内');
  }
}

async function handleSetupStatus(res, setupRequired) {
  return json(res, 200, {
    needsSetup: setupRequired,
    defaultDbPath: DEFAULT_HISTORY_DB_FILE,
    defaultStateDir: STATE_DIR,
    configuredDbPath: getHistoryDbFile() || DEFAULT_HISTORY_DB_FILE,
  });
}

async function handleSetupDatabase(req, res, setupRequired) {
  if (!setupRequired) throw new HttpError(409, '初始化向导已完成，无法再次运行');
  const body = await readBody(req, 16 * 1024);
  const dbPath = path.resolve(String(body.dbPath || '').trim());
  assertDbPath(dbPath);

  await fsp.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o750 });
  await fsp.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o750 });
  await fsp.mkdir(SHARED_DIR, { recursive: true, mode: 0o750 });

  let probe;
  try {
    probe = new DatabaseSync(dbPath);
    applyHistorySchema(probe);
    probe.close();
  } catch {
    try { probe?.close(); } catch { /* ignore */ }
    throw new HttpError(400, '无法初始化数据库文件，请检查路径权限');
  }
  ensureDatabaseFilePermissions(dbPath);
  return json(res, 200, { ok: true, dbPath, stateDir: STATE_DIR });
}

async function handleSetupComplete(req, res, setupRequired) {
  if (!setupRequired) throw new HttpError(409, '初始化向导已完成，无法再次运行');
  const body = await readBody(req, 32 * 1024);
  const dbPath = path.resolve(String(body.dbPath || '').trim());
  const username = String(body.username || '').trim();
  const loginSalt = String(body.loginSalt || '').trim();
  const loginVerifier = String(body.loginVerifier || '').trim();
  if (!/^[A-Za-z0-9_.@-]{2,64}$/.test(username)) {
    throw new HttpError(400, '用户名需为 2–64 位字母、数字或 . _ @ -');
  }
  if (!loginSalt || !loginVerifier) {
    throw new HttpError(400, '缺少登录证明材料');
  }
  assertDbPath(dbPath);

  await fsp.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o750 });
  await fsp.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o750 });
  await fsp.mkdir(SHARED_DIR, { recursive: true, mode: 0o750 });

  await atomicWrite(SETTINGS_FILE, `${JSON.stringify({
    historyDbFile: dbPath,
    stateDir: STATE_DIR,
    configuredAt: new Date().toISOString(),
  }, null, 2)}\n`, 0o660);

  closeHistoryDb();
  initializeHistoryDb();

  accounts.openAccountsDb();
  accounts.migrateFromJson();
  if (accounts.getUser(username)) {
    throw new HttpError(409, '此用户名已存在');
  }
  const created = accounts.createUser({
    username,
    role: 'admin',
    passwordHash: '',
    loginSalt,
    loginVerifier,
    disabled: false,
    hidden: false,
  });
  accounts.recordPasswordHistory(created.id, username, loginVerifier, 'setup');
  ensureServerEccKey();
  createRootCredential(loginVerifier);
  accounts.setInitialAdminId(created.id);
  accounts.audit({ actor: username, action: 'setup.complete', target: username, detail: { dbPath } });

  try {
    await fsp.access(CONFIG_FILE);
  } catch {
    await writeConfig(defaultConfig());
  }

  return json(res, 201, { ok: true, username, dbPath, stateDir: STATE_DIR });
}

async function routeSetup(method, pathname, req, res, setupRequired) {
  if (pathname === '/api/setup/status' && method === 'GET') {
    return handleSetupStatus(res, setupRequired);
  }
  if (pathname === '/api/setup/database' && method === 'POST') {
    return handleSetupDatabase(req, res, setupRequired);
  }
  if (pathname === '/api/setup/complete' && method === 'POST') {
    return handleSetupComplete(req, res, setupRequired);
  }
  return false;
}

module.exports = {
  routeSetup,
  needsSetup,
};
