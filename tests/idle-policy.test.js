'use strict';
const assert = require('node:assert/strict');
const {
  DEFAULT_IDLE_LOGOUT_MINUTES,
  IDLE_LOGOUT_MS,
  IDLE_CLEAR_MS,
  normalizeIdleLogoutMinutes,
  idleThresholds,
  evaluateIdle,
  sanitizeReturnTo,
  developerModeEnabled,
} = require('../lib/idle-policy');

const now = 1_800_000_000_000;
// Default is 50 minutes; clear tier is 3x (150 minutes).
assert.equal(DEFAULT_IDLE_LOGOUT_MINUTES, 50);
assert.equal(IDLE_LOGOUT_MS, 50 * 60 * 1000);
assert.equal(IDLE_CLEAR_MS, 150 * 60 * 1000);
assert.deepEqual(idleThresholds(undefined), {
  logoutMinutes: 50, logoutMs: 50 * 60 * 1000, clearMs: 150 * 60 * 1000,
});
assert.deepEqual(idleThresholds(20), {
  logoutMinutes: 20, logoutMs: 20 * 60 * 1000, clearMs: 60 * 60 * 1000,
});
// Validation: integers within 5..1440 only.
assert.equal(normalizeIdleLogoutMinutes(5), 5);
assert.equal(normalizeIdleLogoutMinutes(1440), 1440);
assert.equal(normalizeIdleLogoutMinutes('60'), 60);
assert.equal(normalizeIdleLogoutMinutes(4), null);
assert.equal(normalizeIdleLogoutMinutes(1441), null);
assert.equal(normalizeIdleLogoutMinutes(50.5), null);
assert.equal(normalizeIdleLogoutMinutes('abc'), null);
assert.equal(normalizeIdleLogoutMinutes(null), null);
// Invalid stored values fall back to the 50-minute default.
assert.equal(idleThresholds(99999).logoutMinutes, 50);
// Tiers follow the configured value.
assert.equal(evaluateIdle(now - 20 * 60 * 1000, now, 20), 'active');
assert.equal(evaluateIdle(now - 20 * 60 * 1000 - 1, now, 20), 'logout');
assert.equal(evaluateIdle(now - 60 * 60 * 1000, now, 20), 'logout');
assert.equal(evaluateIdle(now - 60 * 60 * 1000 - 1, now, 20), 'cleared');
assert.equal(evaluateIdle(now - 49 * 60 * 1000, now), 'active');
assert.equal(evaluateIdle(now, now), 'active');
assert.equal(evaluateIdle(now - IDLE_LOGOUT_MS, now), 'active');
assert.equal(evaluateIdle(now - IDLE_LOGOUT_MS - 1, now), 'logout');
assert.equal(evaluateIdle(now - IDLE_CLEAR_MS, now), 'logout');
assert.equal(evaluateIdle(now - IDLE_CLEAR_MS - 1, now), 'cleared');
assert.equal(evaluateIdle(0, now), 'cleared');
assert.equal(evaluateIdle(undefined, now), 'cleared');

assert.equal(sanitizeReturnTo('/collaboration.html'), '/collaboration.html');
assert.equal(sanitizeReturnTo('/index.html'), '/');
assert.equal(sanitizeReturnTo('/'), '/');
assert.equal(sanitizeReturnTo('/setup.html'), null);
assert.equal(sanitizeReturnTo('https://evil.example/'), null);
assert.equal(sanitizeReturnTo('//evil.example/'), null);
assert.equal(sanitizeReturnTo('/history.html?x=1'), null);
assert.equal(sanitizeReturnTo('/unknown.html'), null);
assert.equal(sanitizeReturnTo(null), null);

assert.equal(developerModeEnabled({ DEVELOPER_MODE: '1' }), true);
assert.equal(developerModeEnabled({ DEVELOPER_MODE: 'true' }), true);
assert.equal(developerModeEnabled({ DEVELOPER_MODE: '0' }), false);
assert.equal(developerModeEnabled({}), false);

// Developer preview must not reopen setup writes: routes/setup.js still
// refuses every write when setup is complete, regardless of the flag.
const fs = require('node:fs');
const path = require('node:path');
const setupSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'setup.js'), 'utf8');
assert.match(setupSource, /developerPreview/);
assert.doesNotMatch(setupSource, /DEVELOPER_MODE[\s\S]{0,200}setupRequired\s*=\s*true/);
for (const handler of ['handleSetupDatabase', 'handleSetupComplete', 'handleSetupCodeSend']) {
  const start = setupSource.indexOf(`function ${handler}`);
  assert.ok(start >= 0, handler);
  assert.match(setupSource.slice(start, start + 400), /!setupRequired/);
}

console.log('idle-policy: ok');
