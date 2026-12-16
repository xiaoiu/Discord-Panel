'use strict';

// Idle session policy (Lucas, 2026-12-16):
// - >10 min without activity: log out, but remember the page the user was on
//   so re-login returns there.
// - >30 min without activity: session and remembered page are both cleared;
//   re-login lands on the home page.
const IDLE_LOGOUT_MS = 10 * 60 * 1000;
const IDLE_CLEAR_MS = 30 * 60 * 1000;

// Pages that may be remembered as a post-login destination. Login and setup
// pages are deliberately excluded.
const RETURNABLE_PAGES = new Set([
  '/',
  '/index.html',
  '/history.html',
  '/servers.html',
  '/webhooks.html',
  '/routing.html',
  '/collaboration.html',
  '/accounts.html',
  '/audit.html',
]);

function evaluateIdle(lastActivityAt, now = Date.now()) {
  const last = Number(lastActivityAt);
  if (!Number.isFinite(last) || last <= 0) return 'cleared';
  const idleMs = now - last;
  if (idleMs > IDLE_CLEAR_MS) return 'cleared';
  if (idleMs > IDLE_LOGOUT_MS) return 'logout';
  return 'active';
}

// Only same-site known page paths are accepted; anything else (absolute URLs,
// protocol-relative URLs, query strings, unknown paths) falls back to home.
function sanitizeReturnTo(value) {
  if (typeof value !== 'string') return null;
  const path = value.trim();
  if (!RETURNABLE_PAGES.has(path)) return null;
  return path === '/index.html' ? '/' : path;
}

function developerModeEnabled(env = process.env) {
  const raw = String(env.DEVELOPER_MODE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

module.exports = {
  IDLE_LOGOUT_MS,
  IDLE_CLEAR_MS,
  RETURNABLE_PAGES,
  evaluateIdle,
  sanitizeReturnTo,
  developerModeEnabled,
};
