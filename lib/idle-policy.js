'use strict';

// Idle session policy:
// - Idle longer than the configured logout threshold (default 50 min,
//   adjustable in Settings by the Founder): log out, but remember the page
//   the user was on so re-login returns there.
// - Idle longer than 3x that threshold (default 150 min): session and
//   remembered page are both cleared; re-login lands on the home page.
const DEFAULT_IDLE_LOGOUT_MINUTES = 50;
const MIN_IDLE_LOGOUT_MINUTES = 5;
const MAX_IDLE_LOGOUT_MINUTES = 1440;
const IDLE_CLEAR_MULTIPLIER = 3;

function normalizeIdleLogoutMinutes(value) {
  const minutes = Number(value);
  if (!Number.isInteger(minutes)) return null;
  if (minutes < MIN_IDLE_LOGOUT_MINUTES || minutes > MAX_IDLE_LOGOUT_MINUTES) return null;
  return minutes;
}

function idleThresholds(logoutMinutes) {
  const minutes = normalizeIdleLogoutMinutes(logoutMinutes) ?? DEFAULT_IDLE_LOGOUT_MINUTES;
  return {
    logoutMinutes: minutes,
    logoutMs: minutes * 60 * 1000,
    clearMs: minutes * IDLE_CLEAR_MULTIPLIER * 60 * 1000,
  };
}

const IDLE_LOGOUT_MS = DEFAULT_IDLE_LOGOUT_MINUTES * 60 * 1000;
const IDLE_CLEAR_MS = IDLE_LOGOUT_MS * IDLE_CLEAR_MULTIPLIER;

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

function evaluateIdle(lastActivityAt, now = Date.now(), logoutMinutes) {
  const last = Number(lastActivityAt);
  if (!Number.isFinite(last) || last <= 0) return 'cleared';
  const { logoutMs, clearMs } = idleThresholds(logoutMinutes);
  const idleMs = now - last;
  if (idleMs > clearMs) return 'cleared';
  if (idleMs > logoutMs) return 'logout';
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
  DEFAULT_IDLE_LOGOUT_MINUTES,
  MIN_IDLE_LOGOUT_MINUTES,
  MAX_IDLE_LOGOUT_MINUTES,
  IDLE_CLEAR_MULTIPLIER,
  IDLE_LOGOUT_MS,
  IDLE_CLEAR_MS,
  RETURNABLE_PAGES,
  normalizeIdleLogoutMinutes,
  idleThresholds,
  evaluateIdle,
  sanitizeReturnTo,
  developerModeEnabled,
};
