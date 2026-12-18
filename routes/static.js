'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { PUBLIC_DIR } = require('../lib/paths');
const { renderPage } = require('../lib/render');

const PAGE_FILES = Object.freeze({
  '/': 'index.html',
  '/index.html': 'index.html',
  '/history.html': 'history.html',
  '/servers.html': 'servers.html',
  '/webhooks.html': 'webhooks.html',
  '/routing.html': 'routing.html',
  '/collaboration.html': 'collaboration.html',
  '/accounts.html': 'accounts.html',
  '/audit.html': 'audit.html',
  '/setup.html': 'setup.html',
});

const ASSET_FILES = Object.freeze({
  '/username.js': { file: 'username.js', type: 'text/javascript; charset=utf-8' },
  '/routing-inbox.js': { file: 'routing-inbox.js', type: 'text/javascript; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/setup.js': { file: 'setup.js', type: 'text/javascript; charset=utf-8' },
  '/login-crypto.js': { file: 'login-crypto.js', type: 'text/javascript; charset=utf-8' },
  '/http-compat.js': { file: 'http-compat.js', type: 'text/javascript; charset=utf-8' },
  '/i18n.js': { file: 'i18n.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/theme-init.js': { file: 'theme-init.js', type: 'text/javascript; charset=utf-8' },
  '/discord-symbol.svg': { file: 'discord-symbol.svg', type: 'image/svg+xml' },
});

function serveStatic(method, pathname, res) {
  if (method === 'GET' && Object.hasOwn(PAGE_FILES, pathname)) {
    const name = PAGE_FILES[pathname];
    const html = renderPage(name);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return true;
  }
  if (method === 'GET' && Object.hasOwn(ASSET_FILES, pathname)) {
    const asset = ASSET_FILES[pathname];
    const stream = fs.createReadStream(path.join(PUBLIC_DIR, asset.file));
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not found');
      } else {
        res.destroy();
      }
    });
    res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' });
    stream.pipe(res);
    return true;
  }
  return false;
}

function redirectSetup(res) {
  res.writeHead(302, { Location: '/setup.html', 'Cache-Control': 'no-store' });
  res.end();
}

module.exports = {
  PAGE_FILES,
  ASSET_FILES,
  serveStatic,
  redirectSetup,
};
