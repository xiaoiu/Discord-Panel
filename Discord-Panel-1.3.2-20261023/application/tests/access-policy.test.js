'use strict';
const assert = require('node:assert/strict');
const {
  canAccessChannel,
  webhookNameHasOwnerPrefix,
  visibleWebhookTargets,
  canSeeDedicatedTargetAlert,
} = require('../lib/access-policy');

const server = { guildId: '1', channelIds: ['100', '200'], threadIds: ['300'] };
const boss = { role: 'admin', username: 'boss' };
const root = { role: 'root', username: 'root' };
const manager = { role: 'manager', username: 'Lucas' };
const operator = { role: 'operator', username: 'op' };

// Channel authorization: boss all, manager registered only, operator none.
assert.equal(canAccessChannel(boss, server, '999'), true);
assert.equal(canAccessChannel(root, server, '999'), true);
assert.equal(canAccessChannel(manager, server, '100'), true);
assert.equal(canAccessChannel(manager, server, '300'), true);
assert.equal(canAccessChannel(manager, server, '999'), false);
assert.equal(canAccessChannel(manager, server, '401', '100'), true); // thread under registered parent
assert.equal(canAccessChannel(manager, server, '401', '999'), false);
assert.equal(canAccessChannel(operator, server, '100'), false);

// Webhook prefix ownership, case-insensitive, separator required.
assert.equal(webhookNameHasOwnerPrefix('Lucas-Main', 'lucas'), true);
assert.equal(webhookNameHasOwnerPrefix('lucas/backup', 'Lucas'), true);
assert.equal(webhookNameHasOwnerPrefix('LucasMain', 'Lucas'), false);
assert.equal(webhookNameHasOwnerPrefix('Alice-Main', 'Lucas'), false);
assert.equal(webhookNameHasOwnerPrefix('Make 默认目标', 'Lucas'), false);

const targets = [
  { id: '1', name: 'Lucas-Main' },
  { id: '2', name: 'Alice-Main' },
  { id: '3', name: 'Make 默认目标' },
];
assert.deepEqual(visibleWebhookTargets(manager, targets).map((t) => t.id), ['1']);
assert.deepEqual(visibleWebhookTargets(boss, targets).map((t) => t.id), ['1', '2', '3']);
assert.deepEqual(visibleWebhookTargets(operator, targets), []);

// Dedicated-target alerts: boss + owning manager only.
const row = { routing_manager: 'lucas' };
assert.equal(canSeeDedicatedTargetAlert(boss, row), true);
assert.equal(canSeeDedicatedTargetAlert(manager, row), true);
assert.equal(canSeeDedicatedTargetAlert({ role: 'manager', username: 'Alice' }, row), false);
assert.equal(canSeeDedicatedTargetAlert(operator, row), false);

console.log('access-policy: ok');
