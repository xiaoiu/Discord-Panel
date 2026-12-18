'use strict';
const { HttpError, json, readBody } = require('../lib/http-util');
const { MESSAGE_LANGUAGE_MODES, normalizeMessageLanguage } = require('../lib/paths');
const {
  withConfigLock,
  readConfig,
  readUsers,
  writeConfig,
  sanitizeConfig,
  saveBotConfig,
  getIdleLogoutMinutesSync,
  updateIdleLogoutMinutes,
} = require('../lib/store');
const {
  MIN_IDLE_LOGOUT_MINUTES,
  MAX_IDLE_LOGOUT_MINUTES,
  normalizeIdleLogoutMinutes,
} = require('../lib/idle-policy');
const accounts = require('../lib/accounts-db');
const {
  requireSession,
  requireBoss,
  requireDailyRole,
  checkCsrf,
  clientIp,
} = require('../lib/session');

async function routeConfig(method, pathname, req, res) {
  if (!pathname.startsWith('/api/')) return false;

  const session = await requireSession(req);
  const ip = clientIp(req);

  if (method === 'GET' && pathname === '/api/config') {
    const [config, users] = await Promise.all([readConfig(), readUsers()]);
    return json(res, 200, sanitizeConfig(config, session, users.users));
  }

  if (method === 'POST' && pathname === '/api/message-language') {
    checkCsrf(req, session);
    requireBoss(session);
    const body = await readBody(req, 16 * 1024);
    const messageLanguage = String(body.messageLanguage || '');
    if (!MESSAGE_LANGUAGE_MODES.has(messageLanguage)) {
      throw new HttpError(400, '机器人消息语言无效');
    }
    const { changed, nextLang } = await withConfigLock(async () => {
      const config = await readConfig();
      const didChange = config.messageLanguage !== messageLanguage;
      if (didChange) {
        config.messageLanguage = messageLanguage;
        await writeConfig(config);
      }
      return { changed: didChange, nextLang: config.messageLanguage };
    });
    if (changed) {
      accounts.audit({
        actor: session.username,
        action: 'config.message_language',
        target: messageLanguage,
        ip,
      });
    }
    return json(res, 200, {
      ok: true,
      changed,
      messageLanguage: nextLang,
    });
  }

  if (method === 'POST' && pathname === '/api/session/idle-timeout') {
    checkCsrf(req, session);
    requireBoss(session);
    const body = await readBody(req, 4 * 1024);
    const minutes = normalizeIdleLogoutMinutes(body.idleLogoutMinutes);
    if (minutes === null) {
      throw new HttpError(400, `会话空闲时长须为 ${MIN_IDLE_LOGOUT_MINUTES}–${MAX_IDLE_LOGOUT_MINUTES} 分钟的整数`);
    }
    const result = await updateIdleLogoutMinutes(minutes);
    if (result.changed) {
      accounts.audit({
        actor: session.username,
        action: 'config.idle_timeout',
        target: 'idleLogoutMinutes',
        ip,
        detail: { idleLogoutMinutes: result.minutes },
      });
    }
    return json(res, 200, {
      ok: true,
      changed: result.changed,
      panelSettings: { idleLogoutMinutes: result.minutes },
    });
  }

  if (method === 'GET' && pathname === '/api/session/idle-timeout') {
    return json(res, 200, {
      ok: true,
      panelSettings: { idleLogoutMinutes: getIdleLogoutMinutesSync() },
    });
  }

  if (method === 'PUT' && pathname === '/api/config') {
    checkCsrf(req, session);
    requireDailyRole(session);
    const body = await readBody(req);
    const users = await readUsers();
    const result = await saveBotConfig(body, session, users.users);
    if (result.changed) {
      accounts.audit({
        actor: session.username,
        action: 'config.update',
        target: 'bot-config',
        ip,
        detail: {
          servers: result.config.servers.length,
          webhooks: result.config.webhookTargets.length,
        },
      });
    }
    return json(res, 200, {
      ok: true,
      changed: result.changed,
      config: sanitizeConfig(result.config, session, users.users),
    });
  }

  if (method === 'POST' && pathname === '/api/receipt-debug') {
    checkCsrf(req, session);
    requireBoss(session);
    const { enabled } = await readBody(req, 1024);
    if (typeof enabled !== 'boolean') throw new HttpError(400, '排错模式值无效');
    const changed = await withConfigLock(async () => {
      const config = await readConfig();
      if (config.receiptDebug === enabled) return false;
      config.receiptDebug = enabled;
      await writeConfig(config);
      return true;
    });
    if (changed) {
      accounts.audit({
        actor: session.username, ip, target: 'receiptDebug',
        action: enabled ? 'receipt_debug.enable' : 'receipt_debug.disable',
      });
    }
    return json(res, 200, { ok: true, enabled, changed });
  }

  if (method === 'POST' && pathname === '/api/security-mode') {
    checkCsrf(req, session);
    requireBoss(session);
    const body = await readBody(req, 16 * 1024);
    if (typeof body.dryRun !== 'boolean') throw new HttpError(400, '安全模式值无效');
    if (body.dryRun === false && body.confirmDisable !== true) {
      throw new HttpError(400, '关闭安全模式必须明确确认');
    }
    const { changed, activeDryRun } = await withConfigLock(async () => {
      const config = await readConfig();
      const didChange = config.dryRun !== body.dryRun;
      if (didChange) {
        config.dryRun = body.dryRun;
        await writeConfig(config);
      }
      return { changed: didChange, activeDryRun: config.dryRun };
    });
    if (changed) {
      accounts.audit({
        actor: session.username,
        action: body.dryRun ? 'security_mode.enable' : 'security_mode.disable',
        target: 'dryRun',
        ip,
        result: body.dryRun ? 'ok' : 'warn',
      });
    }
    return json(res, 200, { ok: true, dryRun: activeDryRun, changed });
  }

  return false;
}

module.exports = { routeConfig, normalizeMessageLanguage };
