'use strict';
const assert = require('node:assert/strict');
const {
  normalizeRole,
  canAccessChannel,
  webhookNameHasOwnerPrefix,
  webhookOwnerUsername,
  visibleWebhookTargets,
  canSeeDedicatedTargetAlert,
  canAccessManagerScope,
  canSeeUserAccount,
  canManageUserAccount,
  validateSupervisor,
  canSeeAuditEvent,
} = require('../lib/access-policy');

// Legacy migration mapping (Lucas: admin->boss, operator->middle,
// manager->manager). Unknown values never elevate.
assert.equal(normalizeRole('admin'), 'boss');
assert.equal(normalizeRole('operator'), 'middle');
assert.equal(normalizeRole('manager'), 'manager');
assert.equal(normalizeRole('boss'), 'boss');
assert.equal(normalizeRole('middle'), 'middle');
assert.equal(normalizeRole('root'), 'root');
assert.equal(normalizeRole('surprise'), 'manager');
assert.equal(normalizeRole(''), 'manager');

const users = [
  { username: 'boss', role: 'boss' },
  { username: 'middleA', role: 'middle' },
  { username: 'middleB', role: 'middle' },
  { username: 'disabledMiddle', role: 'middle', disabled: true },
  { username: 'mgrA', role: 'manager', supervisorUsername: 'middleA' },
  { username: 'mgrA2', role: 'manager', supervisorUsername: 'middleA' },
  { username: 'mgrB', role: 'manager', supervisorUsername: 'middleB' },
  { username: 'mgrFree', role: 'manager', supervisorUsername: null },
  { username: 'root', role: 'root', hidden: true },
];
const boss = users[0];
const root = { username: 'root', role: 'root' };
const middleA = users[1];
const middleB = users[2];
const mgrA = users[4];
const mgrB = users[6];
const mgrFree = users[7];

// Channel authorization: boss all; middle/manager registered channels and
// threads under registered parents only.
const server = { guildId: '1', channelIds: ['100', '200'], threadIds: ['300'] };
for (const actor of [boss, root]) {
  assert.equal(canAccessChannel(actor, server, '999'), true);
}
for (const actor of [middleA, mgrA]) {
  assert.equal(canAccessChannel(actor, server, '100'), true);
  assert.equal(canAccessChannel(actor, server, '300'), true);
  assert.equal(canAccessChannel(actor, server, '401', '100'), true);
  assert.equal(canAccessChannel(actor, server, '401', '999'), false);
  assert.equal(canAccessChannel(actor, server, '999'), false);
}

// Manager scope: own branch only; unassigned managers are boss-only.
assert.equal(canAccessManagerScope(boss, 'mgrFree', users), true);
assert.equal(canAccessManagerScope(middleA, 'mgrA', users), true);
assert.equal(canAccessManagerScope(middleA, 'mgrA2', users), true);
assert.equal(canAccessManagerScope(middleA, 'mgrB', users), false);
assert.equal(canAccessManagerScope(middleA, 'mgrFree', users), false);
assert.equal(canAccessManagerScope(middleB, 'mgrFree', users), false);
assert.equal(canAccessManagerScope(mgrA, 'mgrA', users), true);
assert.equal(canAccessManagerScope(mgrA, 'mgrA2', users), false);
assert.equal(canAccessManagerScope(mgrFree, 'mgrFree', users), true);

// Account visibility/management follows the same tree; root stays hidden.
assert.equal(canSeeUserAccount(boss, mgrFree, users), true);
assert.equal(canSeeUserAccount(middleA, middleA, users), true);
assert.equal(canSeeUserAccount(middleA, mgrA, users), true);
assert.equal(canSeeUserAccount(middleA, mgrB, users), false);
assert.equal(canSeeUserAccount(middleA, mgrFree, users), false);
assert.equal(canSeeUserAccount(middleA, boss, users), false);
assert.equal(canSeeUserAccount(mgrA, mgrA, users), true);
assert.equal(canSeeUserAccount(boss, users[8], users), false);
assert.equal(canManageUserAccount(boss, middleB, users), true);
assert.equal(canManageUserAccount(middleA, mgrA, users), true);
assert.equal(canManageUserAccount(middleA, mgrB, users), false);
assert.equal(canManageUserAccount(middleA, mgrFree, users), false);
assert.equal(canManageUserAccount(middleA, middleA, users), false);
assert.equal(canManageUserAccount(mgrA, mgrA, users), false);

// Supervisor validation: manager may be unassigned or hang under an enabled
// middle; boss/manager/disabled middle are not valid supervisors, and
// non-managers may not carry a supervisor at all.
assert.deepEqual(validateSupervisor(users, 'manager', null), { ok: true, supervisorUsername: null });
assert.deepEqual(validateSupervisor(users, 'manager', 'MIDDLEA'), { ok: true, supervisorUsername: 'middleA' });
assert.equal(validateSupervisor(users, 'manager', 'boss').ok, false);
assert.equal(validateSupervisor(users, 'manager', 'mgrB').ok, false);
assert.equal(validateSupervisor(users, 'manager', 'disabledMiddle').ok, false);
assert.equal(validateSupervisor(users, 'middle', 'middleA').ok, false);
assert.equal(validateSupervisor(users, 'boss', 'middleA').ok, false);
assert.deepEqual(validateSupervisor(users, 'middle', null), { ok: true, supervisorUsername: null });

// Webhook prefix ownership, case-insensitive, separator required; longest
// manager username wins when prefixes overlap.
assert.equal(webhookNameHasOwnerPrefix('mgrA-Main', 'MGRA'), true);
assert.equal(webhookNameHasOwnerPrefix('mgrA/backup', 'mgrA'), true);
assert.equal(webhookNameHasOwnerPrefix('mgrAMain', 'mgrA'), false);
assert.equal(webhookNameHasOwnerPrefix('mgrB-Main', 'mgrA'), false);
assert.equal(webhookNameHasOwnerPrefix('Make 默认目标', 'mgrA'), false);
const overlapUsers = [
  { username: 'lucas', role: 'manager', supervisorUsername: 'middleA' },
  { username: 'lucas-dev', role: 'manager', supervisorUsername: 'middleB' },
  ...users,
];
assert.equal(webhookOwnerUsername({ name: 'lucas-dev-main' }, overlapUsers), 'lucas-dev');
assert.equal(webhookOwnerUsername({ name: 'lucas-main' }, overlapUsers), 'lucas');

const targets = [
  { id: '1', name: 'mgrA-Main' },
  { id: '2', name: 'mgrA2-Main' },
  { id: '3', name: 'mgrB-Main' },
  { id: '4', name: 'mgrFree-Main' },
  { id: '5', name: 'Make 默认目标' },
];
assert.deepEqual(visibleWebhookTargets(mgrA, targets, users).map((t) => t.id), ['1']);
assert.deepEqual(visibleWebhookTargets(middleA, targets, users).map((t) => t.id), ['1', '2']);
assert.deepEqual(visibleWebhookTargets(middleB, targets, users).map((t) => t.id), ['3']);
assert.deepEqual(visibleWebhookTargets(mgrFree, targets, users).map((t) => t.id), ['4']);
assert.deepEqual(visibleWebhookTargets(boss, targets, users).map((t) => t.id), ['1', '2', '3', '4', '5']);

// Dedicated-target alerts: responsible manager + their middle + BOSS;
// unassigned manager => manager + BOSS; other branches never see it.
const rowA = { routing_manager: 'mgrA' };
assert.equal(canSeeDedicatedTargetAlert(boss, rowA, users), true);
assert.equal(canSeeDedicatedTargetAlert(mgrA, rowA, users), true);
assert.equal(canSeeDedicatedTargetAlert(middleA, rowA, users), true);
assert.equal(canSeeDedicatedTargetAlert(middleB, rowA, users), false);
assert.equal(canSeeDedicatedTargetAlert(mgrB, rowA, users), false);
const rowFree = { routing_manager: 'mgrFree' };
assert.equal(canSeeDedicatedTargetAlert(boss, rowFree, users), true);
assert.equal(canSeeDedicatedTargetAlert(mgrFree, rowFree, users), true);
assert.equal(canSeeDedicatedTargetAlert(middleA, rowFree, users), false);

// Audit scope: boss all; middle self+subordinates; manager self only.
assert.equal(canSeeAuditEvent(boss, { actor: 'mgrB', target: 'mgrFree' }, users), true);
assert.equal(canSeeAuditEvent(middleA, { actor: 'mgrA', target: null }, users), true);
assert.equal(canSeeAuditEvent(middleA, { actor: 'boss', target: 'mgrA2' }, users), true);
assert.equal(canSeeAuditEvent(middleA, { actor: 'mgrB', target: 'middleB' }, users), false);
assert.equal(canSeeAuditEvent(mgrA, { actor: 'mgrA', target: null }, users), true);
assert.equal(canSeeAuditEvent(mgrA, { actor: 'middleA', target: 'mgrA2' }, users), false);

console.log('access-policy: ok');
