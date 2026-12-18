'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const ExcelJS = require('exceljs');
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
  parseWorkbookRows,
  sanitizeMapping,
  buildImportPreview,
  applyImportPreview,
} = require('../lib/volunteer-import');
const {
  buildTemplateXlsxBuffer,
  importXlsxBuffer,
  lookupUserRouting,
  readAllRoutesDecrypted,
  upsertVolunteerRoute,
} = require('../lib/volunteer-routing');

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
const mapping2 = detectFieldMapping(['Name', 'Operator', 'Manager', 'UserID']);
assert.deepEqual(
  [mapping2.volunteerName, mapping2.manager, mapping2.middle, mapping2.userId],
  [0, 1, 2, 3],
);

// Legacy English template: only a bare "Manager" column and no Operator
// column reads as the responsible Operator, not the supervising Manager.
const legacyMapping = detectFieldMapping(['UserID', 'Volunteer Name', 'Manager', 'Make Target ID (Optional)', 'Note (Optional)']);
assert.deepEqual(
  [legacyMapping.manager, legacyMapping.middle],
  [2, -1],
);
// New template columns keep the new meanings when both are present.
const newMapping = detectFieldMapping(['UserID', 'Volunteer Name', 'Operator', 'Manager']);
assert.deepEqual(
  [newMapping.manager, newMapping.middle],
  [2, 3],
);

const users = [
  { username: 'boss1', role: 'founder' },
  { username: 'middle1', role: 'manager' },
  { username: 'mgr1', role: 'operator', supervisorUsername: null },
];
const refs = {
  users,
  validManagers: new Map([['mgr1', 'mgr1']]),
  validWebhookIds: new Set(),
  validWebhookOwners: new Map(),
};
const viewer = { username: 'boss1', role: 'founder' };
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

db.close();

const importRefs = {
  users: [
    ...users,
    { username: 'middle2', role: 'manager', disabled: true },
    { username: 'mgr2', role: 'operator', supervisorUsername: 'middle1' },
  ],
  validManagers: new Map([['mgr1', 'mgr1'], ['mgr2', 'mgr2']]),
  validWebhookIds: new Set(['old', 'new', 'other']),
  validWebhookOwners: new Map([['old', 'mgr1'], ['new', 'mgr1'], ['other', 'mgr2']]),
};

function importFixture(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  applyHistorySchema(database);
  for (const member of members) upsertGuildMember(database, { guildId: GUILD, ...member });
  const seed = (userId, managerUsername = 'mgr1', webhookTargetId = 'old') =>
    upsertVolunteerRoute(database, { userId, managerUsername, webhookTargetId, ...importRefs });
  const previewRows = (columns, cells, options = {}) => buildImportPreview(database, {
    headers: columns,
    rows: cells.map((values, i) => ({ rowNumber: i + 2, cells: values })),
    mapping: detectFieldMapping(columns),
    viewer, refs: importRefs, ...options,
  });
  const confirm = (pending, options = {}) => applyImportPreview(database, {
    preview: pending, viewer, refs: importRefs, ...options,
  });
  return { database, seed, previewRows, confirm };
}

test('target headers cannot be mistaken for a volunteer ID in a name-only sheet', () => {
  for (const header of ['Make Target ID (Optional)', 'Make目标ID(可选)', 'Webhook Target ID']) {
    const fields = detectFieldMapping(['姓名', header, '管理者']);
    assert.equal(fields.userId, -1);
    assert.equal(fields.webhookTargetId, 1);
  }
  assert.equal(detectFieldMapping(['ID', 'Make Target ID']).userId, 0);
});

for (const locale of ['en', 'zh-CN']) {
  test(`generated ${locale} template updates targets in preview and direct imports`, async (t) => {
    const { database, seed, previewRows, confirm } = importFixture(t);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await buildTemplateXlsxBuffer('mgr1', locale));
    const sheet = workbook.worksheets[0];
    const uid = members[0].userId;
    sheet.getCell('A2').value = uid;
    sheet.getCell('D2').value = 'new';
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const parsed = await parseWorkbookRows(buffer);
    seed(uid);
    const pending = previewRows(parsed.headers, parsed.rows.map((r) => r.cells));
    assert.equal(pending.mapping.webhookTargetId, 3);
    assert.equal(pending.diff.targetChanged, 1);
    assert.equal(pending.diff.unchanged, 0);
    confirm(pending);
    assert.equal(lookupUserRouting(database, uid).webhookTargetId, 'new');

    seed(uid);
    const direct = await importXlsxBuffer(database, { buffer, viewer, ...importRefs });
    assert.equal(direct.imported, 1);
    assert.equal(lookupUserRouting(database, uid).webhookTargetId, 'new');
    sheet.spliceColumns(4, 1);
    const withoutTarget = Buffer.from(await workbook.xlsx.writeBuffer());
    await importXlsxBuffer(database, { buffer: withoutTarget, viewer, ...importRefs });
    assert.equal(lookupUserRouting(database, uid).webhookTargetId, 'new');
  });
}

test('blank or missing targets preserve the latest assignment for the same user and manager', (t) => {
  const { database, seed, previewRows, confirm } = importFixture(t);
  const uid = members[0].userId;
  seed(uid);
  const pending = previewRows(['姓名', '管理者'], [['小爱', 'mgr1']]);
  seed(uid, 'mgr1', 'new');
  confirm(pending);
  assert.equal(lookupUserRouting(database, uid).webhookTargetId, 'new');
  seed(uid, 'mgr2', 'other');
  confirm(previewRows(['姓名', '管理者', 'WebhookTargetID'], [['小爱', 'mgr1', '  ']]));
  const current = lookupUserRouting(database, uid);
  assert.equal(current.status, 'conflict');
  assert.deepEqual(Object.fromEntries(current.routes.map(r => [r.managerUsername, r.webhookTargetId])),
    { mgr1: 'new', mgr2: 'other' });
});

test('a missing target stays bound until explicitly replaced and is never copied across managers', (t) => {
  const { database, seed, previewRows, confirm } = importFixture(t);
  const uid = members[0].userId;
  seed(uid);
  const withoutOld = { ...importRefs, validWebhookIds: new Set(['new', 'other']) };
  confirm(previewRows(['UserID', 'Operator'], [[uid, 'mgr1']]), { refs: withoutOld });
  assert.equal(lookupUserRouting(database, uid).webhookTargetId, 'old');
  confirm(previewRows(['UserID', 'Operator'], [[uid, 'mgr2']]));
  const current = lookupUserRouting(database, uid);
  assert.equal(current.status, 'conflict');
  assert.equal(current.routes.find(r => r.managerUsername === 'mgr2').webhookTargetId, '');
});

test('manual mapping honors the target owner and an invalid target rolls back the whole confirmation', (t) => {
  const { database, previewRows, confirm } = importFixture(t);
  const cols = ['姓名', '管理者', '接收端'];
  const manual = sanitizeMapping({ ...detectFieldMapping(cols), webhookTargetId: 2 }, cols.length);
  const pending = previewRows(cols, [['小爱', 'mgr1', 'new'], ['carol', 'mgr1', 'other']], { mapping: manual });
  assert.throws(() => confirm(pending), /专属 Make 目标/);
  assert.equal(readAllRoutesDecrypted(database).length, 0);
  assert.equal(recallNameBinding(database, '小爱'), null);
  confirm(previewRows(cols, [['小爱', 'mgr1', 'new']], { mapping: manual }));
  assert.equal(lookupUserRouting(database, members[0].userId).webhookTargetId, 'new');
});

test('removals exclude confirmed candidates, manual IDs and routes added after preview', (t) => {
  const { database, seed, previewRows, confirm } = importFixture(t);
  const [absent, selected, late, manual] = members.map(m => m.userId);
  seed(absent);
  seed(selected);
  seed(manual);
  const pending = previewRows(['姓名', '管理者'], [['小明', 'mgr1'], ['陌生名字', 'mgr1']]);
  assert.equal(pending.diff.removed.length, 3);
  seed(late);
  const applied = confirm(pending, {
    resolutions: { 2: { userId: selected }, 3: { userId: manual } }, applyRemovals: true,
  });
  assert.equal(applied.removed, 1);
  assert.equal(lookupUserRouting(database, absent).status, 'unmatched');
  for (const uid of [selected, manual, late]) {
    assert.equal(lookupUserRouting(database, uid).webhookTargetId, 'old');
  }
});

test('a skipped ambiguous name cannot remove its candidates or another branch', (t) => {
  const { database, seed, previewRows, confirm } = importFixture(t);
  const manager = users[2];
  seed(members[1].userId);
  seed(members[2].userId);
  seed(members[3].userId, 'mgr2', 'other');
  const pending = previewRows(['姓名'], [['小明'], ['小爱']], { viewer: manager });
  const applied = confirm(pending, { viewer: manager, resolutions: { 2: { skip: true } }, applyRemovals: true });
  assert.equal(applied.removed, 0);
  assert.equal(readAllRoutesDecrypted(database).length, 4);
});

test('removals recheck the current branch even when the preview included all managers', (t) => {
  const { database, seed, previewRows, confirm } = importFixture(t);
  seed(members[1].userId);
  seed(members[2].userId, 'mgr2', 'other');
  const pending = previewRows(['姓名', '管理者'], [['小爱', 'mgr1']]);
  assert.equal(pending.diff.removed.length, 2);
  const applied = confirm(pending, { viewer: users[2], applyRemovals: true });
  assert.equal(applied.removed, 1);
  assert.equal(lookupUserRouting(database, members[2].userId).webhookTargetId, 'other');
});

test('a failed supervisor match requires an active middle or an explicit skip before any write', (t) => {
  const { database, seed, previewRows, confirm } = importFixture(t);
  seed(members[1].userId);
  const cols = ['姓名', '管理者', '上级中层'];
  const pending = previewRows(cols, [['小爱', 'mgr1', ''], ['carol', 'mgr1', '未知']]);
  assert.deepEqual(pending.pendingRowNumbers, [3]);
  for (const choice of [undefined, null, '', '   ', 'unknown', 'middle2']) {
    const resolutions = choice === undefined ? {} : { 3: { supervisorUsername: choice } };
    assert.throws(() => confirm(pending, { resolutions, applyRemovals: true }), /第 3 行：.*Manager/);
    assert.deepEqual(readAllRoutesDecrypted(database).map(r => r.userId), [members[1].userId]);
    assert.equal(recallNameBinding(database, '小爱'), null);
  }
  const applied = confirm(pending, { resolutions: { 3: { supervisorUsername: 'middle1' } } });
  assert.equal(applied.imported, 2);
  assert.equal(applied.supervisorChanges[0].toSupervisor, 'middle1');
  const disabled = previewRows(cols, [['小爱', 'mgr1', 'middle2']]);
  assert.deepEqual(disabled.pendingRowNumbers, [2]);
  assert.equal(confirm(disabled, { resolutions: { 2: { skip: true } } }).skipped, 1);
});
