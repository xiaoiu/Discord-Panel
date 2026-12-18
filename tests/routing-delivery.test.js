'use strict';
// Isolated SQLite, synthetic Discord messages and a local HTTP stub.
// This suite never opens a network socket or starts a Discord client.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-routing-test-'));
const shared = path.join(dir, 'shared');
const priv = path.join(dir, 'private');
fs.mkdirSync(priv);
fs.mkdirSync(shared);
Object.assign(process.env, {
  PANEL_STATE_DIR: dir, DISCORD_PANEL_SHARED_DIR: shared, DISCORD_PANEL_PRIVATE_DIR: priv,
  DISCORD_PANEL_CONFIG: path.join(shared, 'bot-config.json'),
  DISCORD_PANEL_SETTINGS: path.join(priv, 'panel-settings.json'),
  PANEL_ROUTING_KEY_FILE: path.join(priv, 'volunteer-routing.key'), DRY_RUN: 'true',
});
delete process.env.PANEL_ROUTING_KEY;
const { createHistoryStore } = require('../bot/history-store');
const { readOutboundConfig, panelConfigPath, validateConfig } = require('../bot/config');
const { createMessageHandler } = require('../bot/message-handler');
const { createResendWorker, archivedPayload } = require('../bot/conflict-resend');
const { buildMakePayload, resolveName } = require('../bot/identity');
const {
  selectedMessageIds, resolveConflictForRouting, runInImmediateTx, upsertVolunteerRoute,
} = require('../lib/volunteer-routing');
const { queueConfirmedMessages } = require('../lib/conflict-queue');
const { applyHistorySchema } = require('../history-schema');

const originalFetch = global.fetch;
const calls = [];
global.fetch = async (url, { body }) => {
  calls.push({ url, payload: JSON.parse(body) });
  return new Response(null, { status: 204 });
};
after(() => {
  global.fetch = originalFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

const guildId = '111111111111111111';
const channelId = '222222222222222222';
const botId = '333333333333333333';
const userId = '444444444444444444';
const server = { guildId, channelIds: [channelId], threadIds: [] };
const targets = ['alice', 'ben'].map((user) => ({
  id: 'wh-' + user, enabled: true, name: user + '-main', url: 'https://hook.make.com/test-' + user,
}));
const config = { servers: [server], webhookTargets: targets, dryRun: false };
const boss = { username: 'admin', role: 'founder' };
const middle = { username: 'supervisor', role: 'manager' };
const alice = { username: 'alice', role: 'operator', supervisorUsername: middle.username };
const ben = { username: 'ben', role: 'operator', supervisorUsername: middle.username };
const users = [boss, middle, alice, ben];
const validManagers = new Map([['alice', 'alice'], ['ben', 'ben']]);
function configure(cfg) {
  fs.writeFileSync(panelConfigPath, JSON.stringify(cfg));
}
let id = 1184201003210659773n;
function message({ mentioned = true, bot = false, text = 'hello', user = userId } = {}) {
  const author = { id: user, username: 'volunteer', globalName: 'Volunteer', bot };
  return {
    id: String(++id), guildId, channelId, author, inGuild: () => true,
    createdTimestamp: Date.now(), content: (mentioned ? '<@!' + botId + '> ' : '') + text,
    mentions: { users: new Set(mentioned ? [botId] : []) },
    member: { user: author, nickname: 'Alex - Translator', joinedAt: new Date(1700000000000),
      roles: { cache: [{ id: guildId }, { id: '888888888888888888' }] } },
    replies: [], async reply(value) { this.replies.push(value); },
  };
}

async function receive({ cfg = config, routing = { status: 'unmatched' }, msg = message(),
  store, fresh = readOutboundConfig } = {}) {
  configure(cfg);
  calls.length = 0;
  let record;
  const handle = createMessageHandler({
    getLiveConfig: () => validateConfig(cfg), getOutboundConfig: fresh, getBotUserId: () => botId,
    persistHistory: (entry) => { record = { ...entry }; return store ? store.persistHistory(entry) : true; },
    lookupRouting: store ? store.lookupRouting : () => routing,
  });
  await handle(msg);
  return { msg, record, sent: calls.slice() };
}

test('unmatched people use just one configured, enabled destination', async () => {
  const [first, second] = targets;
  const disabled = { ...second, enabled: false };
  for (const [webhookTargets, expected] of [
    [[], 'no_enabled_targets'], [[disabled], 'no_enabled_targets'], [[first], 'sent'],
    [[first, second], 'routing_unmatched'], [[first, disabled], 'routing_unmatched'],
    [[first, { ...second, url: 'invalid' }], 'routing_unmatched'],
  ]) {
    const { record, sent, msg } = await receive({ cfg: { ...config, webhookTargets } });
    assert.equal(record.makeStatus, expected);
    assert.equal(record.makeTargetCount, expected === 'sent' ? 1 : 0);
    assert.deepEqual(sent.map((s) => s.url), expected === 'sent' ? [first.url] : []);
    assert.equal(msg.replies.length, 0);
  }
  const paused = await receive({ cfg: { ...config, webhookTargets: [first], dryRun: true } });
  assert.equal(paused.record.makeStatus, 'dry_run');
  assert.equal(paused.sent.length, 0);
});

test('existing routes preserve their selected mode and failed lookups never broadcast', async () => {
  const routing = { status: 'matched', manager: 'ben', webhookTargetId: targets[1].id };
  const dedicated = await receive({ routing });
  assert.deepEqual(dedicated.sent.map((c) => c.url), [targets[1].url]);
  const all = await receive({ routing: { ...routing, webhookTargetId: '' } });
  assert.deepEqual(all.sent.map((c) => c.url), targets.map((t) => t.url));
  const removed = await receive({ routing, cfg: { ...config, webhookTargets: [targets[0]] } });
  assert.equal(removed.record.makeStatus, 'dedicated_target_unavailable');
  assert.equal(removed.sent.length, 0);
  for (const status of ['error', 'invalid']) {
    const result = await receive({ routing: { status } });
    assert.equal(result.record.makeStatus, 'routing_error');
    assert.equal(result.sent.length, 0);
  }
  for (const [opts, expected] of [[{ mentioned: false }, 'not_mentioned'], [{ text: ' ' }, 'empty_after_mention'],
    [{ bot: true }, 'bot_message']]) {
    const result = await receive({ msg: message(opts) });
    assert.equal(result.record.makeStatus, expected);
    assert.equal(result.sent.length, 0);
  }
});

test('only the independent boolean debugging switch allows Discord receipts', async () => {
  for (const value of [undefined, false, 'true', 1, true]) {
    const { msg, record } = await receive({
      cfg: { ...config, receiptDebug: value, dryRun: true }, msg: message({ mentioned: false }),
    });
    assert.equal(msg.replies.length, value === true ? 1 : 0);
    assert.equal(record.receiptStatus, value === true ? 'sent' : 'disabled');
  }
  const enabled = { ...config, receiptDebug: true };
  const bot = await receive({ cfg: enabled, msg: message({ bot: true }) });
  assert.equal(bot.msg.replies.length, 0);
  const lost = await receive({ cfg: enabled, fresh: () => null });
  assert.equal(lost.msg.replies.length, 0);
  assert.equal(lost.sent.length, 0);
  const updated = await receive({ cfg: enabled, fresh: () => ({ ...config, servers: [], receiptDebug: true }) });
  assert.equal(updated.msg.replies.length, 0);
  assert.equal(updated.sent.length, 0);
  const m = message();
  m.reply = async () => configure(config);
  const switched = await receive({ msg: m, cfg: { ...enabled, webhookTargets: [targets[0]] } });
  assert.equal(switched.record.makeStatus, 'routing_unmatched');
  assert.equal(switched.sent.length, 0);
});

test('selection requires unique, exact Discord IDs and a bounded nonempty batch', () => {
  for (const bad of [undefined, null, [], [userId, userId], ['abc'], [Number(userId)], Array(101).fill(userId)]) {
    assert.throws(() => selectedMessageIds(bad), { status: 400 });
  }
  assert.deepEqual(selectedMessageIds([userId]), [userId]);
});

async function inbox(t, options = [{}, {}, {}]) {
  const store = createHistoryStore(':memory:');
  const { db, lookupRouting } = store;
  t.after(() => db.close());
  for (const manager of [alice, ben]) {
    upsertVolunteerRoute(db, {
      userId, actor: boss.username, managerUsername: manager.username, webhookTargetId: 'wh-' + manager.username,
    });
  }
  const row = (id) => db.prepare('SELECT * FROM received_messages WHERE message_id = ?').get(id);
  const msgs = [];
  for (const opts of options) {
    const { msg, sent } = await receive({ store, msg: message(opts) });
    assert.equal(row(msg.id).make_status, 'routing_conflict');
    assert.equal(sent.length, 0);
    msgs.push(msg);
  }
  const ids = msgs.map((msg) => msg.id);
  const queue = (batch, overrides = {}) => queueConfirmedMessages(db, {
    ids: batch, userId, manager: 'alice', viewer: boss, refs: { users, validManagers, config },
    targetId: 'wh-alice', confirmed: true, ...overrides,
  });
  const resolve = (batch, overrides = {}) => resolveConflictForRouting(db, {
    userId, viewer: boss, validManagers, users, messageIds: batch, targetManager: 'alice', ...overrides,
  });
  const worker = (overrides = {}) => createResendWorker({ db, lookupRouting, ...overrides });
  return { db, store, worker, queue, resolve, ids, msgs, row, lookupRouting };
}

test('only checked messages are queued, while assignment alone never sends', async (t) => {
  const { db, ids, msgs, resolve, row, worker, queue, lookupRouting, store } = await inbox(t);
  const [a, b, c] = ids;
  const assigned = resolve([a, c], { viewer: middle, enqueue: (batch) => queue(batch, { viewer: middle }) });
  assert.equal(assigned.updatedMessages, 2);
  assert.equal(assigned.queued, 2);
  assert.equal(row(b).conflict_status, 'pending');
  assert.equal(lookupRouting(userId).manager, 'alice');
  assert.equal(row(a).resend_requested_by, middle.username);
  assert(!JSON.stringify(row(a)).includes('hook.make.com'));
  assert.throws(() => resolve([a]), { status: 409 });
  assert.throws(() => resolve([b], { targetManager: 'ben' }), { status: 409 });
  assert.throws(() => resolve(undefined, { targetManager: 'ben' }), { status: 409 });
  assert.equal(lookupRouting(userId).manager, 'alice');
  assert.equal(calls.length, 0);
  const drain = worker();
  await Promise.all([drain(), drain(), worker()()]);
  assert.equal(calls.length, 2);
  assert(calls.every((call) => call.url === targets[0].url));
  assert.deepEqual(calls.map((call) => call.payload.messageId).sort(), [a, c]);
  const expected = buildMakePayload({
    message: msgs[0], member: msgs[0].member, names: resolveName(msgs[0].member, userId), contentForMake: 'hello',
  });
  assert.deepEqual(archivedPayload(row(a)), expected);
  assert.equal(row(a).make_status, 'resent');
  assert.equal(row(c).make_status, 'resent');
  assert.equal(row(b).make_status, 'routing_conflict');
  assert.throws(() => queue([a]), { status: 409 });
  const only = resolve([b]);
  assert.equal(only.queued, 0);
  await drain();
  assert.equal(calls.length, 2);
  assert.equal(row(b).make_status, 'conflict_resolved');
  assert.throws(() => runInImmediateTx(db, () => queue([b, a])), { status: 409 });
  assert.equal(row(b).make_status, 'conflict_resolved');
  assert.throws(() => queue([b], { viewer: ben }), { status: 403 });
  runInImmediateTx(db, () => queue([b], { viewer: alice }));
  await drain();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].payload.messageId, b);
  assert.equal(row(b).make_status, 'resent');
  assert(msgs.every((msg) => msg.replies.length === 0));
  const duplicate = await receive();
  assert.equal(store.persistHistory({ ...duplicate.record, messageId: a }), false);
  assert.equal(row(a).make_status, 'resent');
});

test('rejected selections roll back both roster changes and queued jobs', async (t) => {
  const { ids, row, resolve, queue, lookupRouting } = await inbox(t, [{}, { mentioned: false }, { text: ' ' }]);
  const [a, b, c] = ids;
  for (const [batch, overrides, status] of [
    [[a], { viewer: alice }, 403],
    [[a], { viewer: middle, users: [alice, middle, { ...ben, supervisorUsername: null }] }, 403],
    [[a], { userId: '555555555555555555' }, 400],
    [[a, '777777777777777777'], {}, 404],
    [[a], { enqueue: (ids) => queue(ids, { confirmed: false }) }, 400],
    [[a], { enqueue: (ids) => queue(ids, { targetId: 'wh-ben' }) }, 409],
    [[a], { enqueue: (ids) => queue(ids, { refs: { users, validManagers, config: { ...config, dryRun: true } } }) }, 409],
    [[a], { resolveRouting: false, enqueue: (ids) => queue(ids) }, 409],
    [[a, b], { enqueue: (ids) => queue(ids) }, 409],
    [[a, c], { enqueue: (ids) => queue(ids) }, 409],
  ]) {
    assert.throws(() => resolve(batch, overrides), { status });
    assert.equal(lookupRouting(userId).status, 'conflict');
    assert(ids.every((id) => row(id).make_status === 'routing_conflict'));
  }
  assert.equal(resolve([a], { viewer: alice, targetManager: 'ben' }).queued, 0);
  assert.equal(lookupRouting(userId).manager, 'ben');
  assert.equal(row(c).conflict_status, 'pending');
});

test('queued jobs re-check the route, channel, safety mode and exact destination before delivery', async (t) => {
  const { db, ids, resolve, row, worker, queue } = await inbox(t, [{}]);
  const [id] = ids;
  resolve(ids);
  for (const cfg of [
    null, { ...config, dryRun: true }, { ...config, servers: [] },
    { ...config, webhookTargets: [{ ...targets[0], enabled: false }] },
    { ...config, webhookTargets: [{ ...targets[0], url: targets[1].url }] },
    { ...config, webhookTargets: [{ ...targets[0], name: 'ben-alias' }] },
    { ...config, webhookTargets: [] },
  ]) {
    queue(ids);
    await worker({ getConfig: () => cfg })();
    assert.equal(row(id).make_status, 'resend_blocked');
  }
  queue(ids);
  upsertVolunteerRoute(db, { userId, actor: boss.username, managerUsername: 'ben', webhookTargetId: 'wh-ben' });
  await worker()();
  assert.equal(row(id).make_status, 'resend_blocked');
  assert.equal(calls.length, 0);
});

test('network uncertainty and a crash after claiming a job do not cause automatic retries', async (t) => {
  const { db, ids, resolve, row, worker, queue } = await inbox(t);
  const [a, b, c] = ids;
  resolve(ids, { enqueue: (batch) => queue(batch) });
  db.prepare("UPDATE received_messages SET make_status='resend_sending', resend_started_at=? WHERE message_id=?")
    .run(new Date(Date.now() - 180000).toISOString(), c);
  const attempts = [];
  const drain = worker({ forward: async ({ messageId }) => {
    attempts.push(messageId);
    if (messageId === a) throw new Error('connection lost after post');
    return { makeStatus: 'failed', failureStatuses: [400] };
  } });
  await drain();
  await drain();
  assert.equal(row(a).make_status, 'resend_unknown');
  assert.equal(row(b).make_status, 'resend_failed');
  assert.equal(row(c).make_status, 'resend_unknown');
  assert.deepEqual(attempts.sort(), [a, b]);
  assert.throws(() => queue([a]), { status: 409 });
  assert.throws(() => queue([c]), { status: 409 });
  assert.equal(queue([b]), 1);
  await worker()();
  assert.equal(row(b).make_status, 'resent');
});

test('schema upgrade preserves an existing archive across repeated starts', (t) => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE received_messages (
    message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, created_at TEXT,
    user_id TEXT, make_status TEXT, content TEXT, receipt_status TEXT
  )`);
  const id = String(123456789012345678n);
  db.prepare('INSERT INTO received_messages VALUES(?,?,?,?,?,?,?,?)')
    .run(id, guildId, channelId, new Date().toISOString(), userId, 'sent', 'original archive', 'sent');
  applyHistorySchema(db);
  applyHistorySchema(db);
  const saved = db.prepare('SELECT * FROM received_messages WHERE message_id = ?').get(id);
  assert.equal(saved.content, 'original archive');
  assert.equal(saved.make_status, 'sent');
  assert.equal(saved.receipt_status, 'sent');
  assert.equal(saved.resend_requested_by, null);
  assert.equal(saved.role_ids_json, '[]');
  assert.equal(saved.routing_notice_read_at, null);
});

test('passive notice checks do not extend the idle timeout or change the last page', () => {
  const { getSession, sessions } = require('../lib/session');
  const now = Date.now();
  const state = { expiresAt: now + 60000, lastActivityAt: now - 15000, lastPage: '/history.html' };
  const req = { headers: { cookie: 'panel_session=test', referer: 'http://localhost/routing.html' } };
  sessions.set('test', state);
  try {
    const before = { ...state };
    assert.equal(getSession(req, { passive: true }), state);
    assert.deepEqual(state, before);
    state.lastActivityAt = now - 11 * 60000;
    assert.equal(getSession(req, { passive: true }), null);
    assert.equal(req.idleInfo.code, 'idle_logout');
  } finally {
    sessions.delete('test');
  }
});
