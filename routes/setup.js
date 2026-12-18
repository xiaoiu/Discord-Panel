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
  defaultConfig,
  writeConfig,
  DEFAULT_HISTORY_DB_FILE,
  CONFIG_FILE,
} = require('../lib/store');
const { applyHistorySchema, isAllowedHistoryDbPath } = require('../history-schema');
const accounts = require('../lib/accounts-db');
const { ensureServerEccKey, createRootCredential, validateLoginMaterial } = require('../lib/security');
const { clientIp } = require('../lib/session');
const { createSetupCodeManager, META_KEY } = require('../lib/setup-code');
const { sendSetupCodeDm } = require('../lib/setup-dm');

function setupCodeManager() {
  accounts.openAccountsDb();
  return createSetupCodeManager({
    storage: {
      get: () => accounts.getMeta(META_KEY),
      set: (value) => accounts.setMeta(META_KEY, value || ''),
    },
    sendDm: (code) => sendSetupCodeDm(code),
  });
}

// Per-IP throttle for code requests/verifications on top of the global
// resend cooldown and per-code attempt cap.
const setupCodeHits = new Map();
function throttleSetupCode(ip) {
  const now = Date.now();
  const hits = (setupCodeHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (hits.length >= 30) throw new HttpError(429, '请求过于频繁，请稍后再试');
  hits.push(now);
  setupCodeHits.set(ip, hits);
}

async function handleSetupCodeSend(req, res, setupRequired) {
  if (!setupRequired) throw new HttpError(409, '初始化向导已完成，无法再次运行');
  throttleSetupCode(clientIp(req));
  await readBody(req, 4 * 1024).catch(() => ({}));
  const result = await setupCodeManager().requestCode();
  if (!result.ok) {
    return json(res, 429, {
      error: '验证码发送过于频繁，请稍后再试',
      retryAfterSeconds: result.retryAfterSeconds,
    });
  }
  return json(res, 200, {
    ok: true,
    dmSent: result.dmSent,
    expiresInSeconds: result.expiresInSeconds,
    hint: result.dmSent
      ? '验证码已通过 Discord 私信发送给 Bot 应用拥有者；收不到时请查看服务端日志。'
      : '私信未能送达，验证码已打印在服务端日志中。',
  });
}

let setupInFlight = false;

function assertDbPath(dbPath) {
  if (!dbPath || dbPath.length > 512) throw new HttpError(400, '数据库文件路径无效');
  if (!/\.sqlite$/i.test(dbPath) && !/\.db$/i.test(dbPath)) {
    throw new HttpError(400, '数据库文件路径应以 .sqlite 或 .db 结尾');
  }
  if (!isAllowedHistoryDbPath(dbPath)) {
    throw new HttpError(400, '数据库文件必须位于数据目录或状态目录内');
  }
}

async function handleSetupStatus(res, setupRequired) {
  // SEC-05: Hide internal host paths once initial setup is finished
  if (!setupRequired) {
    return json(res, 200, { needsSetup: false, developerPreview: require('../lib/paths').DEVELOPER_MODE });
  }
  return json(res, 200, {
    needsSetup: true,
    defaultDbPath: DEFAULT_HISTORY_DB_FILE,
    defaultStateDir: STATE_DIR,
    configuredDbPath: getHistoryDbFile() || DEFAULT_HISTORY_DB_FILE,
  });
}

async function handleSetupDatabase(req, res, setupRequired) {
  if (!setupRequired || setupInFlight) throw new HttpError(409, '初始化向导已完成，无法再次运行');
  const body = await readBody(req, 16 * 1024);
  const dbPath = path.resolve(String(body.dbPath || '').trim());
  assertDbPath(dbPath);

  await fsp.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o750 });
  await fsp.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o750 });
  await fsp.mkdir(SHARED_DIR, { recursive: true, mode: 0o750 });

  // Re-check symlink escape after directory creation
  assertDbPath(dbPath);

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
  if (!setupRequired || setupInFlight) {
    throw new HttpError(409, '初始化向导已完成，无法再次运行');
  }
  setupInFlight = true;
  try {
    const body = await readBody(req, 32 * 1024);
    const dbPath = path.resolve(String(body.dbPath || '').trim());
    const username = typeof body.username === 'string' ? body.username : '';
    const loginSalt = String(body.loginSalt || '').trim();
    const loginVerifier = String(body.loginVerifier || '').trim();
    if (!/^[A-Za-z0-9]{2,64}$/.test(username) || username.toLowerCase() === 'root') {
      throw new HttpError(400, '用户名仅限 2–64 位英文字母或数字，不能使用 root');
    }
    const matCheck = validateLoginMaterial(loginSalt, loginVerifier);
    if (!matCheck.ok) {
      throw new HttpError(400, matCheck.error);
    }
    throttleSetupCode(clientIp(req));
    const codeCheck = setupCodeManager().verifyAndConsume(body.setupCode);
    if (!codeCheck.ok) {
      throw new HttpError(401, codeCheck.reason === 'missing' || codeCheck.reason === 'expired'
        ? '验证码不存在或已过期，请重新发送验证码'
        : '验证码不正确或已作废，请重新发送验证码');
    }
    assertDbPath(dbPath);

    await fsp.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o750 });
    await fsp.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o750 });
    await fsp.mkdir(SHARED_DIR, { recursive: true, mode: 0o750 });
    assertDbPath(dbPath);

    accounts.openAccountsDb();
    accounts.migrateFromJson();
    if (accounts.getMeta('setup_completed') === '1' || accounts.listUsers().length > 0) {
      throw new HttpError(409, '初始化向导已完成，无法再次运行');
    }

    // SEC-15: panel-settings.json mode tightened to 0640 (panel owner writable, group read-only)
    await atomicWrite(SETTINGS_FILE, `${JSON.stringify({
      historyDbFile: dbPath,
      stateDir: STATE_DIR,
      configuredAt: new Date().toISOString(),
    }, null, 2)}\n`, 0o640);

    closeHistoryDb();
    initializeHistoryDb();

    const ip = clientIp(req);
    accounts.runInTransaction(() => {
      if (accounts.getMeta('setup_completed') === '1' || accounts.getUser(username)) {
        throw new HttpError(409, '初始化向导已完成，无法再次运行');
      }
      const created = accounts.createUser({
        username,
        role: 'founder',
        passwordHash: '',
        loginSalt,
        loginVerifier,
        disabled: false,
        hidden: false,
        mustChangePassword: false,
      });
      accounts.recordPasswordHistory(created.id, username, loginVerifier, 'setup', loginSalt);
      ensureServerEccKey();
      createRootCredential(loginVerifier);
      accounts.setInitialFounderId(created.id);
      accounts.setMeta('setup_completed', '1');
      accounts.setMeta(META_KEY, '');
      accounts.audit({ actor: username, action: 'setup.complete', target: username, ip, detail: { dbPath } });
    });

    try {
      await fsp.access(CONFIG_FILE);
    } catch {
      await writeConfig(defaultConfig());
    }

    return json(res, 201, { ok: true, username, dbPath, stateDir: STATE_DIR });
  } finally {
    setupInFlight = false;
  }
}

async function routeSetup(method, pathname, req, res, setupRequired) {
  if (pathname === '/api/setup/status' && method === 'GET') {
    return handleSetupStatus(res, setupRequired);
  }
  if (pathname === '/api/setup/database' && method === 'POST') {
    return handleSetupDatabase(req, res, setupRequired);
  }
  if (pathname === '/api/setup/code/send' && method === 'POST') {
    return handleSetupCodeSend(req, res, setupRequired);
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
