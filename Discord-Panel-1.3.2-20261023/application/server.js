'use strict';
process.umask(0o007);

const http = require('node:http');
const fsp = require('node:fs').promises;

const { PORT, HOST, PRIVATE_DIR, SHARED_DIR, CONFIG_FILE } = require('./lib/paths');
const { HttpError, json, secureHeaders } = require('./lib/http-util');
const {
  initializeHistoryDb,
  readUsers,
  writeUsers,
  writeConfig,
  defaultConfig,
  needsSetup,
} = require('./lib/store');
const { ensureInitialAdminIdentity } = require('./admin-identity');

const { routeSetup } = require('./routes/setup');
const { routeAuth } = require('./routes/auth');
const { routeConfig } = require('./routes/config');
const { routeHistory } = require('./routes/history');
const { routeUsers } = require('./routes/users');
const { routeStatus } = require('./routes/status');
const { routeAudit } = require('./routes/audit');
const { routeRouting } = require('./routes/routing');
const { serveStatic, redirectSetup } = require('./routes/static');
const { ensureRoutingKey } = require('./lib/volunteer-routing');

async function route(req, res) {
  secureHeaders(res, req);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const method = req.method || 'GET';
  const pathname = url.pathname;

  const usersSnapshot = await readUsers();
  const setupRequired = needsSetup(usersSnapshot);

  // Setup wizard assets and API are always available; business pages redirect until setup finishes.
  if (await routeSetup(method, pathname, req, res, setupRequired)) return;

  if (setupRequired && method === 'GET') {
    const isAsset = pathname === '/setup.html'
      || pathname === '/setup.js'
      || pathname === '/i18n.js'
      || pathname === '/theme-init.js'
      || pathname === '/style.css'
      || pathname === '/discord-symbol.png';
    if (!isAsset) {
      if (pathname === '/' || pathname === '/index.html' || pathname.endsWith('.html')) {
        redirectSetup(res);
        return;
      }
    }
  }

  if (serveStatic(method, pathname, res)) return;

  if (await routeAuth(method, pathname, req, res)) return;
  if (await routeConfig(method, pathname, req, res)) return;
  if (await routeHistory(method, pathname, req, res, url)) return;
  if (await routeUsers(method, pathname, req, res)) return;
  if (await routeAudit(method, pathname, req, res, url)) return;
  if (await routeRouting(method, pathname, req, res)) return;
  if (await routeStatus(method, pathname, req, res)) return;

  if (pathname.startsWith('/api/')) throw new HttpError(404, '未找到');
  throw new HttpError(404, '未找到');
}

async function main() {
  await fsp.mkdir(PRIVATE_DIR, { recursive: true, mode: 0o750 });
  await fsp.mkdir(SHARED_DIR, { recursive: true, mode: 0o750 });

  // accounts.sqlite: users + password history + audit log + root credential
  const accounts = require('./lib/accounts-db');
  accounts.openAccountsDb();
  const migrated = accounts.migrateFromJson();
  if (migrated) console.info(`[panel] Migrated ${migrated} user(s) from panel-users.json`);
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

  const userData = await readUsers();
  if (!userData.users) userData.users = [];
  const identityMigration = ensureInitialAdminIdentity(userData);
  if (identityMigration.changed) await writeUsers(userData);

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      json(res, status, { error: status === 500 ? '服务器暂时无法处理请求' : err.message });
    });
  });

  server.listen(PORT, HOST, () => {
    console.info(`[panel] Listening on ${HOST}:${PORT} (plain HTTP upstream; terminate TLS at a reverse proxy)`);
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
