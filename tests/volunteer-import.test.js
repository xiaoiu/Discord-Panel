'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
process.env.PANEL_ROUTING_KEY = crypto.randomBytes(32).toString('base64');
const { DatabaseSync } = require('node:sqlite');
const { applyHistorySchema } = require('../history-schema');
const {
  upsertGuildMember,
  matchMembersByName,
  listPresentMembers,
  resolveMentionsForDisplay,
  displayNameOf,
  rememberNameBinding,
  recallNameBinding,
} = require('../lib/member-directory');
const {
  detectFieldMapping,
  buildImportPreview,
  applyImportPreview,
} = require('../lib/volunteer-import');
const { readAllRoutesDecrypted } = require('../lib/volunteer-routing');

const db = new DatabaseSync(':memory:');
applyHistorySchema(db);

const GUILD = '111111111111111111';
const members = [
  { userId: '222222222222222222', username: 'alice', nickname: '小爱', globalName: 'Alice' },
  { userId: '333333333333333333', username: 'bob1', nickname: '小明', globalName: 'Bob' },
  { userId: '444444444444444444', username: 'bob2', nickname: '小明', globalName: 'Bobby' },
  { userId: '555555555555555555', username: 'carol', nickname: null, globalName: 'Carol' },
];
for (const m of members) upsertGuildMember(db, { guildId: GUILD, ...m });

// Nickname display rule: nickname first, username fallback, never global name.
assert.equal(displayNameOf(members[0]), '小爱');
assert.equal(displayNameOf(members[3]), 'carol');

// Same-name candidates are all returned; matching never guesses.
assert.equal(matchMembersByName(listPresentMembers(db), '小明').length, 2);
assert.equal(matchMembersByName(listPresentMembers(db), '小爱').length, 1);
assert.equal(matchMembersByName(listPresentMembers(db), '不存在').length, 0);

// Mentions render as nickname.
const map = new Map(listPresentMembers(db).map((m) => [m.userId, m]));
assert.equal(
  resolveMentionsForDisplay('<@222222222222222222> 和 <@!555555555555555555> 与 <@999999999999999999>', map),
  '@小爱 和 @carol 与 @未知用户',
);

// Header detection: manager and middle columns stay separate.
const mapping = detectFieldMapping(['志愿者昵称', '负责管理者', '中层', '备注']);
assert.deepEqual(
  [mapping.volunteerName, mapping.manager, mapping.middle, mapping.note],
  [0, 1, 2, 3],
);
const mapping2 = detectFieldMapping(['Name', 'Manager', 'Supervisor', 'UserID']);
assert.deepEqual(
  [mapping2.volunteerName, mapping2.manager, mapping2.middle, mapping2.userId],
  [0, 1, 2, 3],
);

const users = [
  { username: 'boss1', role: 'boss' },
  { username: 'middle1', role: 'middle' },
  { username: 'mgr1', role: 'manager', supervisorUsername: null },
];
const refs = {
  users,
  validManagers: new Map([['mgr1', 'mgr1']]),
  validWebhookIds: new Set(),
  validWebhookOwners: new Map(),
};
const viewer = { username: 'boss1', role: 'boss' };
const headers = ['志愿者昵称', '负责管理者', '中层'];
const rows = [
  { rowNumber: 2, cells: ['小爱', 'mgr1', 'middle1'] },
  { rowNumber: 3, cells: ['小明', 'mgr1', 'middle1'] },
  { rowNumber: 4, cells: ['查无此人', 'mgr1', 'middle1'] },
];
const preview = buildImportPreview(db, { headers, rows, mapping, viewer, refs });
assert.equal(preview.summary.matched, 1);
assert.equal(preview.summary.ambiguous, 1);
assert.equal(preview.summary.unmatched, 1);
assert.equal(preview.rows[0].userId, '222222222222222222');
assert.equal(preview.rows[1].candidates.length, 2);
assert.deepEqual(preview.pendingRowNumbers, [3, 4]);
assert.equal(preview.diff.added.length, 1);

// Confirming without resolving pending rows fails and writes nothing.
assert.throws(
  () => applyImportPreview(db, { preview, resolutions: {}, viewer, refs }),
  /尚未确认/,
);
assert.equal(readAllRoutesDecrypted(db).length, 0);

// Resolve: pick bob2 for 小明, skip the unmatched row.
const result = applyImportPreview(db, {
  preview,
  resolutions: {
    3: { userId: '444444444444444444', managerUsername: 'mgr1', supervisorUsername: 'middle1' },
    4: { skip: true },
  },
  viewer,
  refs,
});
assert.equal(result.imported, 2);
assert.equal(result.skipped, 1);
assert.equal(result.supervisorChanges.length, 1);
assert.equal(result.supervisorChanges[0].toSupervisor, 'middle1');
const routes = readAllRoutesDecrypted(db);
assert.deepEqual(routes.map((r) => r.userId).sort(), ['222222222222222222', '444444444444444444']);

// The confirmed name -> UserID binding is remembered for the next import.
assert.equal(recallNameBinding(db, '小明'), '444444444444444444');
const preview2 = buildImportPreview(db, { headers, rows: [rows[1]], mapping, viewer, refs });
assert.equal(preview2.rows[0].status, 'matched');
assert.equal(preview2.rows[0].reason, 'remembered_binding');
assert.equal(preview2.diff.unchanged, 1);
assert.equal(preview2.diff.removed.length, 1);

// Nickname change updates display only; identity stays the UserID.
upsertGuildMember(db, { guildId: GUILD, userId: '222222222222222222', username: 'alice', nickname: '小爱新名' });
assert.equal(matchMembersByName(listPresentMembers(db), '小爱新名')[0].userId, '222222222222222222');
rememberNameBinding(db, '临时名', '555555555555555555', 'boss1');
assert.equal(recallNameBinding(db, '临时名'), '555555555555555555');

console.log('volunteer-import: ok');
