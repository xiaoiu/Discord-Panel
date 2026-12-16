'use strict';
const assert = require('node:assert/strict');
const {
  generateCode, createState, verifyState, createSetupCodeManager,
  CODE_TTL_MS, MAX_ATTEMPTS,
} = require('../lib/setup-code');
const { ownerIdFromApplication } = require('../lib/setup-dm');

// Code format: 8 chars, no ambiguous I/O/0/1
for (let i = 0; i < 200; i += 1) {
  assert.match(generateCode(), /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
}

// Hash-only storage: state never contains the plaintext code
const state = createState('ABCD2345', 1000);
assert.ok(!JSON.stringify(state).includes('ABCD2345'));
assert.equal(verifyState({ ...state }, 'abcd2345', 2000).ok, true, 'case-insensitive');
assert.equal(verifyState({ ...state }, 'ABCD-2345', 2000).ok, true, 'dashes tolerated');
assert.equal(verifyState({ ...state }, 'ZZZZ9999', 2000).ok, false);
assert.equal(verifyState({ ...state }, 'ABCD2345', 1000 + CODE_TTL_MS + 1).reason, 'expired');
assert.equal(verifyState(null, 'ABCD2345').reason, 'missing');

// Attempt cap
const capped = createState('ABCD2345', 1000);
for (let i = 0; i < MAX_ATTEMPTS; i += 1) verifyState(capped, 'ZZZZ9999', 2000);
assert.equal(verifyState(capped, 'ABCD2345', 2000).reason, 'exhausted');

// Manager: send, cooldown, resend invalidates old code, consume once
async function main() {
  let stored = null;
  let clock = 100000;
  const sent = [];
  const logs = [];
  const manager = createSetupCodeManager({
    storage: { get: () => stored, set: (v) => { stored = v; } },
    sendDm: async (code) => { sent.push(code); return { sent: true }; },
    log: (m) => logs.push(m),
    now: () => clock,
  });

  const first = await manager.requestCode();
  assert.equal(first.ok, true);
  assert.equal(first.dmSent, true);
  assert.equal(sent.length, 1);
  assert.ok(logs.some((l) => l.includes(sent[0])), 'code printed to server log');
  assert.ok(!stored.includes(sent[0]), 'plaintext not stored');

  const cooled = await manager.requestCode();
  assert.equal(cooled.ok, false);
  assert.equal(cooled.reason, 'cooldown');

  clock += 61000;
  const second = await manager.requestCode();
  assert.equal(second.ok, true);
  assert.equal(manager.verifyAndConsume(sent[0]).ok, false, 'old code invalid after resend');
  assert.equal(manager.verifyAndConsume(sent[1]).ok, true);
  assert.equal(manager.verifyAndConsume(sent[1]).ok, false, 'consumed code cannot be reused');
  assert.equal(stored, null);

  // DM failure still leaves a usable code (log fallback)
  clock += 61000;
  const failing = createSetupCodeManager({
    storage: { get: () => stored, set: (v) => { stored = v; } },
    sendDm: async () => ({ sent: false, reason: 'discord-http-403' }),
    log: (m) => logs.push(m),
    now: () => clock,
  });
  const fallback = await failing.requestCode();
  assert.equal(fallback.ok, true);
  assert.equal(fallback.dmSent, false);
  const loggedCode = logs.at(-2).match(/Verification code: ([A-Z2-9]{8})/)[1];
  assert.equal(failing.verifyAndConsume(loggedCode).ok, true);

  // Owner resolution: team owner wins, then app owner
  assert.equal(ownerIdFromApplication({ team: { owner_user_id: '123456789012345678' }, owner: { id: '999999999999999999' } }), '123456789012345678');
  assert.equal(ownerIdFromApplication({ owner: { id: '999999999999999999' } }), '999999999999999999');
  assert.equal(ownerIdFromApplication({}), null);

  console.log('setup-code: ok');
}

main().catch((error) => { console.error(error); process.exit(1); });
