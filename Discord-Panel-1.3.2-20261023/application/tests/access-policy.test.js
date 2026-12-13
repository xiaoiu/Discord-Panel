'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canViewChannel,
  canViewWebhookTarget,
  visibleWebhookTargets,
  selectForwardTargets,
} = require('../lib/access-policy');

const boss = { username: 'boss', role: 'admin' };
const root = { username: 'root', role: 'root' };
const middle = { username: 'lucas', role: 'manager' };
const otherMiddle = { username: 'other', role: 'manager' };
const operator = { username: 'op', role: 'operator' };
const server = { guildId: '1', channelIds: ['111'], threadIds: ['222'] };

test('channel authorization: BOSS any, middle registered only', () => {
  assert.equal(canViewChannel(boss, server, '999'), true);
  assert.equal(canViewChannel(root, server, '999'), true);
  assert.equal(canViewChannel(middle, server, '111'), true);
  assert.equal(canViewChannel(middle, server, '222'), true);
  assert.equal(canViewChannel(middle, server, '999'), false);
  assert.equal(canViewChannel(middle, server, '333', '111'), true);
  assert.equal(canViewChannel(middle, server, '333', '999'), false);
  assert.equal(canViewChannel(operator, server, '111'), false);
});

const targets = [
  { id: 'a', name: 'A', url: 'https://hook.make.com/a', enabled: true, ownerUsername: 'lucas' },
  { id: 'b', name: 'B', url: 'https://hook.make.com/b', enabled: true, ownerUsername: 'other' },
  { id: 'legacy', name: 'Legacy', url: 'https://hook.make.com/l', enabled: true },
  { id: 'off', name: 'Off', url: 'https://hook.make.com/off', enabled: false, ownerUsername: 'lucas' },
];

test('webhook visibility: BOSS all, middle own only, legacy BOSS-only', () => {
  assert.equal(visibleWebhookTargets(boss, targets).length, 4);
  assert.deepEqual(visibleWebhookTargets(middle, targets).map((t) => t.id), ['a', 'off']);
  assert.deepEqual(visibleWebhookTargets(otherMiddle, targets).map((t) => t.id), ['b']);
  assert.equal(visibleWebhookTargets(operator, targets).length, 0);
  assert.equal(canViewWebhookTarget(middle, targets[2]), false);
});

test('dedicated target selection fails closed, never broadcasts', () => {
  const ok = selectForwardTargets(targets, { status: 'matched', webhookTargetId: 'a' });
  assert.deepEqual(ok.targets.map((t) => t.id), ['a']);
  assert.equal(ok.dedicatedUnavailable, false);

  const missing = selectForwardTargets(targets, { status: 'matched', webhookTargetId: 'gone' });
  assert.deepEqual(missing.targets, []);
  assert.equal(missing.dedicatedUnavailable, true);

  const disabled = selectForwardTargets(targets, { status: 'matched', webhookTargetId: 'off' });
  assert.deepEqual(disabled.targets, []);
  assert.equal(disabled.dedicatedUnavailable, true);
});

test('unmatched / no dedicated target keeps follow-all behaviour', () => {
  const unmatched = selectForwardTargets(targets, { status: 'unmatched' });
  assert.deepEqual(unmatched.targets.map((t) => t.id), ['a', 'b', 'legacy']);
  const noDedicated = selectForwardTargets(targets, { status: 'matched', webhookTargetId: '' });
  assert.deepEqual(noDedicated.targets.map((t) => t.id), ['a', 'b', 'legacy']);
});
