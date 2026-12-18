'use strict';
const assert = require('node:assert/strict');
const {
  normalizeRole,
  canAccessChannel,
  webhookNameHasOwnerPrefix,
  webhookOwnerUsername,
  visibleWebhookTargets,
  canSeeDedicatedTargetAlert,
  canAccessOperatorScope,
  canSeeUserAccount,
  canManageUserAccount,
  canRenameUserAccount,
  validateSupervisor,
  canSeeAuditEvent,
} = require('../lib/access-policy');

// Canonical role mapping (Founder / Manager / Operator + hidden Root).
// Legacy aliases map safely; unknown values never elevate.
assert.equal(normalizeRole('founder'), 'founder');
assert.equal(normalizeRole('manager'), 'manager');
assert.equal(normalizeRole('operator'), 'operator');
assert.equal(normalizeRole('boss'), 'founder');
assert.equal(normalizeRole('admin'), 'founder');
assert.equal(normalizeRole('middle'), 'manager');
assert.equal(normalizeRole('root'), 'root');
assert.equal(normalizeRole('surprise'), 'operator');
assert.equal(normalizeRole(''), 'operator');

const users = [
  { id: 'u-founder', username: 'founder1', role: 'founder' },
  { id: 'u-mgr-a', username: 'managerA', role: 'manager' },
  { id: 'u-mgr-b', username: 'managerB', role: 'manager' },
  { id: 'u-mgr-off', username: 'disabledManager', role: 'manager', disabled: true },
  { id: 'u-op-a', username: 'opA', role: 'operator', supervisorId: 'u-mgr-a', supervisorUsername: 'managerA' },
  { id: 'u-op-a2', username: 'opA2', role: 'operator', supervisorId: 'u-mgr-a', supervisorUsername: 'managerA' },
  { id: 'u-op-b', username: 'opB', role: 'operator', supervisorId: 'u-mgr-b', supervisorUsername: 'managerB' },
  { id: 'u-op-free', username: 'opFree', role: 'operator', supervisorId: null, supervisorUsername: null },
  { id: 'u-root', username: 'root', role: 'root', hidden: true },
];
const founder = users[0];
const root = { id: 'u-root', username: 'root', role: 'root' };
const managerA = users[1];
const managerB = users[2];
const opA = users[4];
const opB = users[6];
const opFree = users[7];

// Channel authorization: founder all; manager/operator registered channels and
// threads under registered parents only.
const server = { guildId: '1', channelIds: ['100', '200'], threadIds: ['300'] };
for (const actor of [founder, root]) {
  assert.equal(canAccessChannel(actor, server, '999'), true);
}
for (const actor of [managerA, opA]) {
  assert.equal(canAccessChannel(actor, server, '100'), true);
  assert.equal(canAccessChannel(actor, server, '300'), true);
  assert.equal(canAccessChannel(actor, server, '401', '100'), true);
  assert.equal(canAccessChannel(actor, server, '401', '999'), false);
  assert.equal(canAccessChannel(actor, server, '999'), false);
}

// Operator scope: own branch only; unassigned operators are founder-only.
assert.equal(canAccessOperatorScope(founder, 'opFree', users), true);
assert.equal(canAccessOperatorScope(managerA, 'opA', users), true);
assert.equal(canAccessOperatorScope(managerA, 'opA2', users), true);
assert.equal(canAccessOperatorScope(managerA, 'opB', users), false);
assert.equal(canAccessOperatorScope(managerA, 'opFree', users), false);
assert.equal(canAccessOperatorScope(managerB, 'opFree', users), false);
assert.equal(canAccessOperatorScope(opA, 'opA', users), true);
assert.equal(canAccessOperatorScope(opA, 'opA2', users), false);
assert.equal(canAccessOperatorScope(opFree, 'opFree', users), true);

// Account visibility/management/rename follows the tree; root stays hidden.
assert.equal(canSeeUserAccount(founder, opFree, users), true);
assert.equal(canSeeUserAccount(managerA, managerA, users), true);
assert.equal(canSeeUserAccount(managerA, opA, users), true);
assert.equal(canSeeUserAccount(managerA, opB, users), false);
assert.equal(canSeeUserAccount(managerA, opFree, users), false);
assert.equal(canSeeUserAccount(managerA, founder, users), false);
assert.equal(canSeeUserAccount(opA, opA, users), true);
assert.equal(canSeeUserAccount(founder, users[8], users), false);

assert.equal(canManageUserAccount(founder, managerB, users), true);
assert.equal(canManageUserAccount(managerA, opA, users), true);
assert.equal(canManageUserAccount(managerA, opB, users), false);
assert.equal(canManageUserAccount(managerA, opFree, users), false);
assert.equal(canManageUserAccount(managerA, managerA, users), false);
assert.equal(canManageUserAccount(opA, opA, users), false);

// Rename permissions: self + superior renaming subordinates; root never.
assert.equal(canRenameUserAccount(founder, founder, users), true);
assert.equal(canRenameUserAccount(founder, managerA, users), true);
assert.equal(canRenameUserAccount(founder, opA, users), true);
assert.equal(canRenameUserAccount(managerA, managerA, users), true);
assert.equal(canRenameUserAccount(managerA, opA, users), true);
assert.equal(canRenameUserAccount(managerA, opB, users), false);
assert.equal(canRenameUserAccount(managerA, founder, users), false);
assert.equal(canRenameUserAccount(opA, opA, users), true);
assert.equal(canRenameUserAccount(opA, opB, users), false);
assert.equal(canRenameUserAccount(founder, users[8], users), false);

// Supervisor validation: operator may be unassigned or hang under an enabled
// manager; founder/operator/disabled manager are not valid supervisors.
assert.deepEqual(validateSupervisor(users, 'operator', null), { ok: true, supervisorUsername: null, supervisorId: null });
assert.deepEqual(validateSupervisor(users, 'operator', 'MANAGERA'), { ok: true, supervisorUsername: 'managerA', supervisorId: 'u-mgr-a' });
assert.equal(validateSupervisor(users, 'operator', 'founder1').ok, false);
assert.equal(validateSupervisor(users, 'operator', 'opB').ok, false);
assert.equal(validateSupervisor(users, 'operator', 'disabledManager').ok, false);
assert.equal(validateSupervisor(users, 'manager', 'managerA').ok, false);
assert.equal(validateSupervisor(users, 'founder', 'managerA').ok, false);
assert.deepEqual(validateSupervisor(users, 'manager', null), { ok: true, supervisorUsername: null, supervisorId: null });

// Webhook prefix ownership, case-insensitive, separator required; longest
// operator username wins when prefixes overlap.
assert.equal(webhookNameHasOwnerPrefix('opA-Main', 'OPA'), true);
assert.equal(webhookNameHasOwnerPrefix('opA/backup', 'opA'), true);
assert.equal(webhookNameHasOwnerPrefix('opAMain', 'opA'), false);
assert.equal(webhookNameHasOwnerPrefix('opB-Main', 'opA'), false);
assert.equal(webhookNameHasOwnerPrefix('Make 默认目标', 'opA'), false);
const overlapUsers = [
  { id: 'u-l1', username: 'lucas', role: 'operator', supervisorUsername: 'managerA' },
  { id: 'u-l2', username: 'lucas-dev', role: 'operator', supervisorUsername: 'managerB' },
  ...users,
];
assert.equal(webhookOwnerUsername({ name: 'lucas-dev-main' }, overlapUsers), 'lucas-dev');
assert.equal(webhookOwnerUsername({ name: 'lucas-main' }, overlapUsers), 'lucas');

const targets = [
  { id: '1', name: 'opA-Main' },
  { id: '2', name: 'opA2-Main' },
  { id: '3', name: 'opB-Main' },
  { id: '4', name: 'opFree-Main' },
  { id: '5', name: 'Make 默认目标' },
];
assert.deepEqual(visibleWebhookTargets(opA, targets, users).map((t) => t.id), ['1']);
assert.deepEqual(visibleWebhookTargets(managerA, targets, users).map((t) => t.id), ['1', '2']);
assert.deepEqual(visibleWebhookTargets(managerB, targets, users).map((t) => t.id), ['3']);
assert.deepEqual(visibleWebhookTargets(opFree, targets, users).map((t) => t.id), ['4']);
assert.deepEqual(visibleWebhookTargets(founder, targets, users).map((t) => t.id), ['1', '2', '3', '4', '5']);

// Dedicated-target alerts: responsible operator + their manager + Founder.
const rowA = { routing_manager: 'opA' };
assert.equal(canSeeDedicatedTargetAlert(founder, rowA, users), true);
assert.equal(canSeeDedicatedTargetAlert(opA, rowA, users), true);
assert.equal(canSeeDedicatedTargetAlert(managerA, rowA, users), true);
assert.equal(canSeeDedicatedTargetAlert(managerB, rowA, users), false);
assert.equal(canSeeDedicatedTargetAlert(opB, rowA, users), false);
const rowFree = { routing_manager: 'opFree' };
assert.equal(canSeeDedicatedTargetAlert(founder, rowFree, users), true);
assert.equal(canSeeDedicatedTargetAlert(opFree, rowFree, users), true);
assert.equal(canSeeDedicatedTargetAlert(managerA, rowFree, users), false);

// Audit scope: founder all; manager self+subordinates; operator self only.
assert.equal(canSeeAuditEvent(founder, { actor: 'opB', target: 'opFree' }, users), true);
assert.equal(canSeeAuditEvent(managerA, { actor: 'opA', target: null }, users), true);
assert.equal(canSeeAuditEvent(managerA, { actor: 'founder1', target: 'opA2' }, users), true);
assert.equal(canSeeAuditEvent(managerA, { actor: 'opB', target: 'managerB' }, users), false);
assert.equal(canSeeAuditEvent(opA, { actor: 'opA', target: null }, users), true);
assert.equal(canSeeAuditEvent(opA, { actor: 'managerA', target: 'opA2' }, users), false);

console.log('access-policy: ok');
