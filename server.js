'use strict';
process.umask(0o007);

const http = require('node:http');
const fsp = require('node:fs').promises;

const { PORT, HOST, PRIVATE_DIR, SHARED_DIR, CONFIG_FILE } = require('./lib/paths');
const { HttpError, json, secureHeaders } = require('./lib/http-util');
const {
  initializeHistoryDb,
  readUsers,
  writeConfig,
  defaultConfig,
  needsSetup,
} = require('./lib/store');

const { routeSetup } = require('./routes/setup');
const { routeAuth } = require('./routes/auth');
const { routeConfig } = require('./routes/config');
const { routeHistory } = require('./routes/history');
const { routeUsers } = require('./routes/users');
const { routeStatus } = require('./routes/status');
const { routeAudit } = require('./routes/audit');
const { routeRouting } = require('./routes/routing');
const { serveStatic, redirectSetup } = require('./routes/static');
const { ensureRoutingKey } = require('./lib/routing-core');

const SETUP_ALLOWED_ASSETS = new Set([
  '/setup.html',
  '/setup.js',
  '/username.js',
  '/login-crypto.js',
  '/i18n.js',
  '/theme-init.js',
  '/style.css',
  '/discord-symbol.svg',
]);

async function route(req, res) {
  secureHeaders(res);
  // SEC-28: Parse against a constant internal base URL so untrusted `Host` headers can never throw ERR_INVALID_URL
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    throw new HttpError(400, '请求格式无效');
  }
  const method = req.method || 'GET';
  const pathname = url.pathname;

  const usersSnapshot = await readUsers();
  const setupRequired = needsSetup(usersSnapshot);

  if (await routeSetup(method, pathname, req, res, setupRequired)) return;

  if (setupRequired) {
    if (method === 'GET' && !SETUP_ALLOWED_ASSETS.has(pathname)) {
      if (pathname === '/' || pathname === '/index.html' || pathname.endsWith('.html')) {
        redirectSetup(res);
        return;
      }
    }
    if (pathname.startsWith('/api/')) {
      throw new HttpError(503, '面板尚未完成初始化，请先完成开始向导');
    }
  }

  if (serveStatic(method, pathname, res)) return;

  // The read-only notice check must precede handlers that touch idle time.
  if (await routeRouting(method, pathname, req, res)) return;
  if (await routeAuth(method, pathname, req, res)) return;
  if (await routeConfig(method, pathname, req, res)) return;
  if (await routeHistory(method, pathname, req, res, url)) return;
  if (await routeUsers(method, pathname, req, res)) return;
  if (await routeAudit(method, pathname, req, res, url)) return;
  if (await routeStatus(method, pathname, req, res)) return;

  throw new HttpError(404, '未找到');
}

async function main() {
  await fsp.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o750 });
  await fsp.mkdir(SHARED_DIR, { recursive: true, mode: 0o750 });

  const accounts = require('./lib/accounts-db');
  accounts.openAccountsDb();
  const migrated = accounts.migrateFromJson();
  if (migrated) console.info(`[panel] Migrated ${migrated} user(s) from panel-users.json`);
  accounts.ensureInitialBossIdentityInDb();

  const security = require('./lib/security');
  security.ensureServerEccKey();
  ensureRoutingKey();

  initializeHistoryDb();

  try {
    const rawCfg = JSON.parse(await fsp.readFile(CONFIG_FILE, 'utf8'));
    if (rawCfg && rawCfg.messageLanguage !== 'en') {
      rawCfg.messageLanguage = 'en';
      await writeConfig(rawCfg);
    }
  } catch {
    await writeConfig(defaultConfig());
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) {
        console.error('[panel] Unhandled request error', {
          method: req.method || 'GET',
          code: err?.code || null,
          name: err?.name || 'Error',
          message: String(err?.message || 'unknown').replace(/https?:\/\/\S+/gi, '[redacted]').slice(0, 160),
        });
      }
      json(res, status, { error: status === 500 ? '服务器暂时无法处理请求' : err.message, ...(err.code ? { code: err.code } : {}), ...(err.returnTo ? { returnTo: err.returnTo } : {}) });
    });
  });

  // SEC-28: Enforce HTTP header & request timeouts against Slowloris / hanging sockets
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;

  server.listen(PORT, HOST, () => {
    console.info(`[panel] Listening on ${HOST}:${PORT}; TLS is not configured`);
  });

  const close = () => server.close(() => process.exit(0));
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}

main().catch((error) => {
  const message = String(error?.message || 'unknown')
    .replace(/https?:\/\/\S+/gi, '[redacted]')
    .slice(0, 160);
  console.error('[panel] Startup failed', {
    name: error?.name || 'Error',
    code: error?.code || null,
    message,
  });
  process.exit(1);
});
