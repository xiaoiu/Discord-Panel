'use strict';
const assert = require('node:assert/strict');
const {
  IDLE_LOGOUT_MS,
  IDLE_CLEAR_MS,
  evaluateIdle,
  sanitizeReturnTo,
  developerModeEnabled,
} = require('../lib/idle-policy');

const now = 1_800_000_000_000;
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
