'use strict';
// Isolated end-to-end security regression. Spawns a throwaway panel on a temp state dir.
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const APP = path.join(__dirname, '..');
const PORT = 3111;
const BASE = `http://127.0.0.1:${PORT}`;
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-sec-'));

const win = { isSecureContext: true };
vm.runInNewContext(fs.readFileSync(path.join(APP, 'public/login-crypto.js'), 'utf8'), {
  window: win, crypto: crypto.webcrypto, TextEncoder, Uint8Array, Uint32Array, DataView, atob, btoa,
});
const lc = win.loginCrypto;

class Client {
  constructor() { this.cookie = ''; this.csrf = ''; }
  async raw(p, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf && opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = this.csrf;
    const res = await fetch(BASE + p, { method: opts.method || 'GET', headers, body: opts.body });
    const sc = res.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    let data = {};
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('json')) data = await res.json().catch(() => ({}));
    else data = Buffer.from(await res.arrayBuffer());
    return { status: res.status, data };
  }
  api = async (p, opts = {}) => {
    const r = await this.raw(p, opts);
    if (r.status >= 400) throw Object.assign(new Error(r.data.error || `HTTP ${r.status}`), { status: r.status });
    return r.data;
  };
  async login(u, pw) {
    const d = await lc.performLogin(u, pw, this.api);
    this.csrf = d.csrf;
    return d;
  }
  async expect(status, p, opts) {
    const r = await this.raw(p, opts);
    assert.strictEqual(r.status, status, `${opts?.method || 'GET'} ${p} expected ${status} got ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
    return r.data;
  }
}

let passed = 0;
const ok = (name) => { passed += 1; console.log(`  ✓ ${name}`); };

(async () => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP,
    env: {
      PATH: process.env.PATH, PANEL_STATE_DIR: STATE, PANEL_HOST: '127.0.0.1', PANEL_PORT: String(PORT),
      PANEL_ROOT_BOOTSTRAP_FILE: path.join(STATE, 'private', 'root-admin-bootstrap.txt'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const stop = () => { try { child.kill('SIGTERM'); } catch { /* ignore */ } };
  process.on('exit', stop);

  try {
    for (let i = 0; i < 50; i += 1) {
      try { await fetch(`${BASE}/api/setup/status`); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }

    const anon = new Client();
    // ---- Setup ----
    const st = await anon.expect(200, '/api/setup/status');
    assert.strictEqual(st.needsSetup, true);
    await anon.expect(503, '/api/me');
    const dbPath = path.join(STATE, 'shared', 'received-messages.sqlite');
    await anon.expect(400, '/api/setup/complete', { method: 'POST', body: JSON.stringify({ dbPath, username: 'admin', loginSalt: 'x', loginVerifier: 'y' }) });
    const adminPw = 'Sup3r-Secret-Admin-Pw!';
    const adminMat = await lc.makeLoginMaterial(adminPw);
    await anon.expect(400, '/api/setup/complete', { method: 'POST', body: JSON.stringify({ dbPath, username: 'bad.name', ...adminMat }) });
    await anon.expect(200, '/api/setup/code/send', { method: 'POST', body: '{}' });
    const setupCode = /\[setup\] Verification code: ([A-Z2-9]{8})/.exec(log)?.[1];
    assert.ok(setupCode, 'Missing offline setup code');
    await anon.expect(201, '/api/setup/complete', { method: 'POST', body: JSON.stringify({ dbPath, username: 'admin', loginSalt: adminMat.loginSalt, loginVerifier: adminMat.loginVerifier, setupCode }) });
    await anon.expect(409, '/api/setup/complete', { method: 'POST', body: JSON.stringify({ dbPath, username: 'evil', loginSalt: adminMat.loginSalt, loginVerifier: adminMat.loginVerifier }) });
    const st2 = await anon.expect(200, '/api/setup/status');
    assert.deepStrictEqual(st2, { needsSetup: false, developerPreview: false });
    ok('setup runs once, re-run rejected (409), status hides paths');

    // ---- Challenge anti-enumeration ----
    const chKnown = await anon.expect(200, '/api/auth/challenge', { method: 'POST', body: JSON.stringify({ username: 'admin' }) });
    const chUnknown = await anon.expect(200, '/api/auth/challenge', { method: 'POST', body: JSON.stringify({ username: 'nobody-here' }) });
    assert.ok(chKnown.salt && chUnknown.salt && chKnown.needsUpgrade === false && chUnknown.needsUpgrade === false);
    const chUnknown2 = await anon.expect(200, '/api/auth/challenge', { method: 'POST', body: JSON.stringify({ username: 'nobody-here' }) });
    assert.strictEqual(chUnknown.salt, chUnknown2.salt);
    ok('challenge does not reveal account existence (deterministic fake salt)');

    // ---- Login, legacy downgrade blocked, malformed cookie ----
    const admin = new Client();
    const ld = await admin.login('admin', adminPw);
    assert.strictEqual(ld.user.role, 'founder');
    assert.strictEqual(ld.user.isInitialBoss, true);
    assert.strictEqual(ld.user.mustChangePassword, false);
    await new Client().expect(401, '/api/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: adminPw }) });
    await anon.expect(401, '/api/me', { headers: { Cookie: 'panel_session=%E0%A4%A' } });
    await anon.expect(401, '/api/me', { headers: { Cookie: '__proto__=x; panel_session=%' } });
    ok('plaintext legacy login blocked for upgraded account; malformed cookies => 401 (not 500)');

    // ---- Root credential claim + login ----
    const proof = await lc.provePassword('admin', adminPw, admin.api);
    const rc = await admin.expect(200, '/api/root-bootstrap/reveal', { method: 'POST', body: JSON.stringify({ challengeId: proof.challengeId, proof: proof.proof }) });
    assert.strictEqual(rc.username, 'root');
    const proof2 = await lc.provePassword('admin', adminPw, admin.api);
    await admin.expect(410, '/api/root-bootstrap/reveal', { method: 'POST', body: JSON.stringify({ challengeId: proof2.challengeId, proof: proof2.proof }) });
    const root = new Client();
    const rl = await root.login('root', rc.password);
    assert.strictEqual(rl.user.role, 'root');
    const ulist = await admin.expect(200, '/api/users');
    assert.ok(!ulist.users.some((u) => u.username === 'root'));
    await admin.expect(404, '/api/users/root', { method: 'PATCH', body: JSON.stringify({ disabled: true }) });
    ok('root credential: claim once, root can sign in, root hidden & immutable');

    // ---- Four-layer accounts: Founder -> Manager -> Operator -> volunteer ----
    async function mkUser(actor, name, role, pw, supervisorUsername = null) {
      const m = await lc.makeLoginMaterial(pw);
      return actor.expect(201, '/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: name,
          role,
          supervisorUsername,
          loginSalt: m.loginSalt,
          loginVerifier: m.loginVerifier,
        }),
      });
    }
    async function firstLoginAndSetPassword(client, name, tempPw, finalPw) {
      const loginData = await client.login(name, tempPw);
      assert.strictEqual(loginData.user.mustChangePassword, true);
      const blocked = await client.expect(403, '/api/routing');
      assert.strictEqual(blocked.code, 'must_change_password');
      const [prf, salts] = await Promise.all([
        lc.provePassword(name, tempPw, client.api),
        client.api('/api/password-history/salts'),
      ]);
      const mat = await lc.makeLoginMaterial(finalPw);
      const prior = await lc.derivePriorVerifiers(finalPw, salts.salts, salts.iterations);
      const res = await client.expect(200, '/api/change-password', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: prf.challengeId,
          proof: prf.proof,
          newLoginSalt: mat.loginSalt,
          newLoginVerifier: mat.loginVerifier,
          priorVerifiersCheck: prior,
        }),
      });
      client.csrf = res.csrf;
      assert.strictEqual(res.user.mustChangePassword, false);
      return res;
    }

    await mkUser(admin, 'middleA', 'manager', 'MiddleA-Temp-Pw-1!');
    await mkUser(admin, 'middleB', 'manager', 'MiddleB-Temp-Pw-1!');
    await mkUser(admin, 'mgrA', 'operator', 'ManagerA-Temp-Pw-1!', 'middleA');
    await mkUser(admin, 'mgrA2', 'operator', 'ManagerA2-Temp-Pw-1!', 'middleA');
    await mkUser(admin, 'mgrB', 'operator', 'ManagerB-Temp-Pw-1!', 'middleB');
    await mkUser(admin, 'mgrFree', 'operator', 'ManagerFree-Temp-Pw-1!', null);
    const badMat = await lc.makeLoginMaterial('Bad-Role-Password-1!');
    await admin.expect(400, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'badRole', role: 'invalidrole', loginSalt: badMat.loginSalt, loginVerifier: badMat.loginVerifier }) });
    await admin.expect(400, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'bad', role: 'operator', supervisorUsername: 'middleA', loginSalt: 'AAAA', loginVerifier: 'BBBB' }) });
    const badSupMat = await lc.makeLoginMaterial('Bad-Supervisor-Pw-1!');
    await admin.expect(400, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'badSup', role: 'operator', supervisorUsername: 'admin', loginSalt: badSupMat.loginSalt, loginVerifier: badSupMat.loginVerifier }) });

    const MA = new Client(); await firstLoginAndSetPassword(MA, 'middleA', 'MiddleA-Temp-Pw-1!', 'MiddleA-Password-1!');
    const MB = new Client(); await firstLoginAndSetPassword(MB, 'middleB', 'MiddleB-Temp-Pw-1!', 'MiddleB-Password-1!');
    const A = new Client(); await firstLoginAndSetPassword(A, 'mgrA', 'ManagerA-Temp-Pw-1!', 'ManagerA-Password-1!');
    const A2 = new Client(); await firstLoginAndSetPassword(A2, 'mgrA2', 'ManagerA2-Temp-Pw-1!', 'ManagerA2-Password-1!');
    const B = new Client(); await firstLoginAndSetPassword(B, 'mgrB', 'ManagerB-Temp-Pw-1!', 'ManagerB-Password-1!');
    let Free = new Client(); await firstLoginAndSetPassword(Free, 'mgrFree', 'ManagerFree-Temp-Pw-1!', 'ManagerFree-Password-1!');

    const bossUsers = await admin.expect(200, '/api/users');
    assert.ok(bossUsers.users.some((u) => u.username === 'mgrFree' && u.supervisorUsername === null));
    assert.ok(bossUsers.middleManagers.some((u) => u.username === 'middleA'));
    const maUsers = await MA.expect(200, '/api/users');
    assert.deepStrictEqual(
      maUsers.users.map((u) => u.username).sort(),
      ['mgrA', 'mgrA2', 'middleA'],
      'manager sees only self + subordinate operators; unassigned/other branch hidden',
    );
    await A.expect(403, '/api/users');
    const mgrCreateMat = await lc.makeLoginMaterial('Manager-Created-Pw-1!');
    await A.expect(403, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'mgrByMgr', role: 'operator', supervisorUsername: 'middleA', loginSalt: mgrCreateMat.loginSalt, loginVerifier: mgrCreateMat.loginVerifier }) });
    const middleEscMat = await lc.makeLoginMaterial('Middle-Escalation-Pw-1!');
    await MA.expect(403, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'middleByMiddle', role: 'manager', loginSalt: middleEscMat.loginSalt, loginVerifier: middleEscMat.loginVerifier }) });
    await MA.expect(403, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'bossByMiddle', role: 'founder', loginSalt: middleEscMat.loginSalt, loginVerifier: middleEscMat.loginVerifier }) });
    await MA.expect(403, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'mgrCross', role: 'operator', supervisorUsername: 'middleB', loginSalt: middleEscMat.loginSalt, loginVerifier: middleEscMat.loginVerifier }) });
    await mkUser(MA, 'mgrA3', 'operator', 'ManagerA3-Password-1!', null);
    const maUsers2 = await MA.expect(200, '/api/users');
    assert.strictEqual(maUsers2.users.find((u) => u.username === 'mgrA3').supervisorUsername, 'middleA');
    await MA.expect(200, '/api/users/mgrA3', { method: 'DELETE' });
    await MA.expect(404, '/api/users/mgrB', { method: 'PATCH', body: JSON.stringify({ disabled: true }) });
    await MA.expect(404, '/api/users/mgrFree', { method: 'PATCH', body: JSON.stringify({ disabled: true }) });
    await MA.expect(404, '/api/users/admin', { method: 'PATCH', body: JSON.stringify({ disabled: true }) });
    await MA.expect(403, '/api/users/mgrA', { method: 'PATCH', body: JSON.stringify({ role: 'manager' }) });
    await MA.expect(403, '/api/users/mgrA', { method: 'PATCH', body: JSON.stringify({ supervisorUsername: 'middleB' }) });

    // BOSS assigns the unassigned manager; assignment revokes sessions.
    const freeCookie = Free.cookie;
    await admin.expect(200, '/api/users/mgrFree', { method: 'PATCH', body: JSON.stringify({ supervisorUsername: 'middleA' }) });
    const staleFree = new Client(); staleFree.cookie = freeCookie;
    await staleFree.expect(401, '/api/me');
    Free = new Client();
    const freeAssigned = await Free.login('mgrFree', 'ManagerFree-Password-1!');
    assert.strictEqual(freeAssigned.user.supervisorUsername, 'middleA');
    assert.ok((await MA.expect(200, '/api/users')).users.some((u) => u.username === 'mgrFree'));
    await admin.expect(200, '/api/users/mgrFree', { method: 'PATCH', body: JSON.stringify({ supervisorUsername: null }) });
    Free = new Client();
    const freeUnassigned = await Free.login('mgrFree', 'ManagerFree-Password-1!');
    assert.strictEqual(freeUnassigned.user.supervisorUsername, null);
    assert.ok(!(await MA.expect(200, '/api/users')).users.some((u) => u.username === 'mgrFree'));
    ok('hierarchy accounts: scoped lists, middle/manager escalation rejected, unassigned manager boss-only, assignment revokes sessions');

    // ---- Routing: cross-middle conflict + same-branch conflict ----
    const UID_X = '111111111111111111';
    const UID_Y = '222222222222222222';
    const UID_Z = '333333333333333331';
    const UID_W = '333333333333333332';
    await A.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, volunteerName: 'Vol X' }) });
    await A.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_Y, volunteerName: 'Vol Y' }) });
    const rb = await B.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, volunteerName: 'Vol X' }) });
    assert.strictEqual(rb.conflict, true);
    await A2.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_Z, volunteerName: 'Vol Z' }) });
    const rz = await A.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_Z, volunteerName: 'Vol Z' }) });
    assert.strictEqual(rz.conflict, true);
    await A.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_W, volunteerName: 'Vol W', managerUsername: 'mgrB' }) });
    await MA.expect(403, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: '333333333333333333', managerUsername: 'mgrB' }) });
    await MB.expect(403, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: '333333333333333334', managerUsername: 'mgrA' }) });
    await admin.expect(400, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, managerUsername: 'ghost-manager' }) });
    await admin.expect(400, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, managerUsername: 'mgrA', webhookTargetId: 'nope-id' }) });

    const rA = await A.expect(200, '/api/routing');
    assert.ok(rA.routes.some((r) => r.userId === UID_W && r.managerUsername === 'mgrA'), 'manager entry is pinned to self');
    const bRowInA = rA.routes.find((r) => r.userId === UID_X && r.managerUsername === 'mgrB');
    assert.ok(bRowInA, 'conflicted peer row visible to mgrA');
    await A.expect(403, `/api/routing/entries/${bRowInA.id}`, { method: 'DELETE' });
    const rMA = await MA.expect(200, '/api/routing');
    const bRowInMA = rMA.routes.find((r) => r.userId === UID_X && r.managerUsername === 'mgrB');
    assert.ok(bRowInMA, 'cross-branch conflict peer visible to involved middle');
    await MA.expect(403, `/api/routing/entries/${bRowInMA.id}`, { method: 'DELETE' });
    assert.ok(!rMA.routes.some((r) => r.managerUsername === 'mgrFree'));
    ok('routing scope: own/subordinate rosters, conflict peer visible but not deletable cross-branch, bad manager/webhook rejected');

    // Insert messages straight into the shared DB (simulating the bot).
    const hdb = new DatabaseSync(dbPath);
    const ins = hdb.prepare(`INSERT INTO received_messages
      (message_id, guild_id, channel_id, created_at, user_id, content, make_status, routing_manager, conflict_flag, conflict_status, conflict_reason, conflict_managers_json)
      VALUES (?, '333333333333333333', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const nowIso = new Date().toISOString();
    ins.run('555555555555555551', '444444444444444444', nowIso, UID_X, 'cross conflict', 'routing_conflict', null, 1, 'pending', 'r', JSON.stringify(['mgrA', 'mgrB']));
    ins.run('555555555555555552', '444444444444444444', nowIso, '999999999999999999', 'other conflict', 'routing_conflict', null, 1, 'pending', 'r', JSON.stringify(['mgrB', 'mgrC']));
    ins.run('555555555555555553', '444444444444444444', nowIso, '777777777777777777', 'public msg', 'not_mentioned', null, 0, 'none', null, '[]');
    ins.run('555555555555555554', '444444444444444444', nowIso, UID_Y, 'dedicated A failed', 'dedicated_target_unavailable', 'mgrA', 0, 'none', null, '[]');
    ins.run('555555555555555555', '444444444444444444', nowIso, '888888888888888888', 'dedicated free failed', 'dedicated_target_unavailable', 'mgrFree', 0, 'none', null, '[]');
    ins.run('555555555555555556', '444444444444444445', nowIso, UID_Y, 'unregistered channel', 'not_mentioned', 'mgrA', 0, 'none', null, '[]');
    hdb.close();

    const lstA = await A.expect(200, '/api/routing');
    assert.deepStrictEqual(lstA.conflictMessages.map((m) => m.id), ['555555555555555551']);
    const lstMA = await MA.expect(200, '/api/routing');
    assert.deepStrictEqual(lstMA.conflictMessages.map((m) => m.id), ['555555555555555551']);
    const lstMB = await MB.expect(200, '/api/routing');
    assert.deepStrictEqual(
      lstMB.conflictMessages.map((m) => m.id).sort(),
      ['555555555555555551', '555555555555555552'],
    );
    // Dedicated-target alerts: manager + their middle + BOSS; unassigned
    // manager => manager + BOSS only.
    assert.deepStrictEqual(lstA.dedicatedTargetAlerts.map((m) => m.id), ['555555555555555554']);
    assert.deepStrictEqual(lstMA.dedicatedTargetAlerts.map((m) => m.id), ['555555555555555554']);
    assert.deepStrictEqual(lstMB.dedicatedTargetAlerts, []);
    const lstFree = await Free.expect(200, '/api/routing');
    assert.deepStrictEqual(lstFree.dedicatedTargetAlerts.map((m) => m.id), ['555555555555555555']);
    const lstBoss = await admin.expect(200, '/api/routing');
    assert.deepStrictEqual(
      lstBoss.dedicatedTargetAlerts.map((m) => m.id).sort(),
      ['555555555555555554', '555555555555555555'],
    );
    // IDOR: foreign message id bound to a different userId.
    await A.expect(400, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_Y, messageId: '555555555555555551', targetManager: 'mgrA' }) });
    // Cross-middle conflict: neither middle may finally decide it.
    await MA.expect(403, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrA' }) });
    await MA.expect(403, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrB' }) });
    await MB.expect(403, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrB' }) });
    // Manager cannot claim contested ownership, but may yield to the peer.
    await A.expect(403, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrA' }) });
    const yielded = await A.expect(200, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrB' }) });
    assert.strictEqual(yielded.resolvedManager, 'mgrB');
    assert.ok(!(await A.expect(200, '/api/routing')).routes.some((r) => r.userId === UID_X && r.managerUsername === 'mgrA'));
    // Same-branch conflict: the middle may decide.
    const sameBranch = await MA.expect(200, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_Z, targetManager: 'mgrA' }) });
    assert.strictEqual(sameBranch.resolvedManager, 'mgrA');
    assert.ok(!(await A2.expect(200, '/api/routing')).routes.some((r) => r.userId === UID_Z));
    ok('conflicts/alerts: cross-middle boss-only, manager yield, same-branch middle decision, alert recipients scoped');

    // Exercise the routing inbox independently of Discord or a live bot.
    const mailDb = new DatabaseSync(dbPath);
    const noticeId = '677777777777777777';
    mailDb.prepare(`INSERT INTO received_messages
      (message_id, guild_id, channel_id, created_at, user_id, content, make_status)
      VALUES (?, '333333333333333333', '444444444444444444', ?, ?, 'held', 'routing_unmatched')`)
      .run(noticeId, nowIso, UID_X);
    for (const viewer of [A, MA]) {
      await viewer.expect(403, '/api/routing/notices?details=1');
      await viewer.expect(403, '/api/routing/notices/read', { method: 'POST', body: JSON.stringify({ messageId: noticeId }) });
      await viewer.expect(403, '/api/receipt-debug', { method: 'POST', body: '{"enabled":true}' });
    }
    const summary = await admin.expect(200, '/api/routing/notices');
    assert.deepStrictEqual(summary, { count: 1, latest: noticeId, items: [] });
    const details = await admin.expect(200, '/api/routing/notices?details=1');
    assert.deepStrictEqual(details.items.map((item) => item.content), ['held']);
    const acknowledged = await admin.expect(200, '/api/routing/notices/read', {
      method: 'POST', body: JSON.stringify({ messageId: noticeId }),
    });
    assert.strictEqual(acknowledged.count, 0);
    assert.strictEqual(mailDb.prepare('SELECT make_status FROM received_messages WHERE message_id=?').get(noticeId).make_status, 'routing_unmatched');
    mailDb.prepare('DELETE FROM received_messages WHERE message_id=?').run(noticeId);
    mailDb.close();
    ok('unassigned routing notifications and receipt settings are global-only, reading does not send');

    // ---- Config / Webhook scope + global settings are BOSS-only ----
    const makeUrl = (name) => `https://hook.eu1.make.com/${name}`;
    const cfg = {
      servers: [{ guildId: '333333333333333333', name: 's', channelIds: ['444444444444444444'], threadIds: [] }],
      webhookTargets: [
        { id: 'target-a', name: 'mgrA-Main', url: makeUrl('a'), enabled: true },
        { id: 'target-a2', name: 'mgrA2-Main', url: makeUrl('a2'), enabled: true },
        { id: 'target-b', name: 'mgrB-Main', url: makeUrl('b'), enabled: true },
        { id: 'target-free', name: 'mgrFree-Main', url: makeUrl('free'), enabled: true },
        { id: 'target-legacy', name: 'Make 默认目标', url: makeUrl('legacy'), enabled: true },
      ],
    };
    await admin.expect(200, '/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    assert.deepStrictEqual((await A.expect(200, '/api/config')).webhookTargets.map((w) => w.id), ['target-a']);
    assert.deepStrictEqual((await MA.expect(200, '/api/config')).webhookTargets.map((w) => w.id), ['target-a', 'target-a2']);
    assert.deepStrictEqual((await MB.expect(200, '/api/config')).webhookTargets.map((w) => w.id), ['target-b']);
    assert.deepStrictEqual((await Free.expect(200, '/api/config')).webhookTargets.map((w) => w.id), ['target-free']);
    assert.strictEqual((await admin.expect(200, '/api/config')).webhookTargets.length, 5);
    const maCfg = await MA.expect(200, '/api/config');
    maCfg.webhookTargets[0].name = 'mgrA-Renamed';
    await MA.expect(200, '/api/config', { method: 'PUT', body: JSON.stringify({ servers: maCfg.servers, webhookTargets: maCfg.webhookTargets }) });
    const bossCfgAfter = await admin.expect(200, '/api/config');
    assert.deepStrictEqual(
      bossCfgAfter.webhookTargets.map((w) => w.id).sort(),
      ['target-a', 'target-a2', 'target-b', 'target-free', 'target-legacy'],
      'scoped save preserves out-of-scope webhook targets',
    );
    assert.ok(bossCfgAfter.webhookTargets.some((w) => w.name === 'mgrA-Renamed'));
    await MA.expect(403, '/api/config', { method: 'PUT', body: JSON.stringify({ servers: [], webhookTargets: maCfg.webhookTargets }) });
    await MA.expect(403, '/api/security-mode', { method: 'POST', body: JSON.stringify({ dryRun: true }) });
    await A.expect(403, '/api/message-language', { method: 'POST', body: JSON.stringify({ messageLanguage: 'en' }) });
    ok('webhook/config scope: prefix ownership by manager, middle subordinate only, scoped save preserves others, global settings boss-only');

    // ---- History scope ----
    const q = '/api/history?guildId=333333333333333333&channelId=444444444444444444';
    const ids = (data) => data.messages.map((m) => m.id).sort();
    assert.deepStrictEqual(ids(await admin.expect(200, q)), [
      '555555555555555551', '555555555555555552', '555555555555555553',
      '555555555555555554', '555555555555555555',
    ]);
    assert.deepStrictEqual(ids(await A.expect(200, q)), ['555555555555555551', '555555555555555554']);
    assert.deepStrictEqual(ids(await MA.expect(200, q)), ['555555555555555551', '555555555555555554']);
    assert.deepStrictEqual(ids(await B.expect(200, q)), ['555555555555555551', '555555555555555552']);
    assert.deepStrictEqual(ids(await MB.expect(200, q)), ['555555555555555551', '555555555555555552']);
    assert.deepStrictEqual(ids(await Free.expect(200, q)), ['555555555555555555']);
    await B.expect(403, '/api/history?guildId=333333333333333333&channelId=444444444444444445');
    await MA.expect(403, '/api/history?guildId=333333333333333333&channelId=444444444444444445');
    await admin.expect(200, '/api/history?guildId=333333333333333333&channelId=444444444444444445');
    const bossChannels = await admin.expect(200, '/api/history/channels?guildId=333333333333333333');
    assert.ok(bossChannels.channels.some((c) => c.id === '444444444444444445'));
    const aChannels = await A.expect(200, '/api/history/channels?guildId=333333333333333333');
    assert.ok(!aChannels.channels.some((c) => c.id === '444444444444444445'));
    ok('history scope: boss all incl. unassigned/unregistered; manager own, middle subordinate branch only');

    // ---- Audit / password history / status scope ----
    const aud = await admin.expect(200, '/api/audit?limit=-1');
    assert.ok(aud.events.length <= 200);
    await admin.expect(400, '/api/audit?beforeId=abc');
    await admin.expect(201, '/api/audit', { method: 'POST', body: JSON.stringify({ action: 'auth.login', note: 'spoof' }) });
    const aud2 = await admin.expect(200, '/api/audit?limit=5');
    assert.ok(aud2.events.some((e) => e.action === 'manual.auth.login'));
    assert.ok(!aud2.events.some((e) => e.action === 'auth.login' && e.detail?.note === 'spoof'));
    const maAudit = await MA.expect(200, '/api/audit?limit=200');
    const maScope = new Set(['middlea', 'mgra', 'mgra2']);
    assert.ok(maAudit.events.every((e) => maScope.has(String(e.actor || '').toLowerCase()) || maScope.has(String(e.target || '').toLowerCase())));
    const aAudit = await A.expect(200, '/api/audit?limit=200');
    assert.ok(aAudit.events.every((e) => String(e.actor || '').toLowerCase() === 'mgra' || String(e.target || '').toLowerCase() === 'mgra'));
    await A.expect(403, '/api/audit', { method: 'POST', body: JSON.stringify({ action: 'note', target: 'mgrB' }) });
    await MA.expect(403, '/api/audit', { method: 'POST', body: JSON.stringify({ action: 'note', target: 'mgrB' }) });
    await MA.expect(200, '/api/password-history?username=mgrA');
    await MA.expect(403, '/api/password-history?username=mgrB');
    await A.expect(403, '/api/password-history?username=mgrB');
    const bossStatus = await admin.expect(200, '/api/status');
    const maStatus = await MA.expect(200, '/api/status');
    const aStatus = await A.expect(200, '/api/status');
    assert.strictEqual(bossStatus.userCount, 7);
    assert.strictEqual(maStatus.userCount, 3);
    assert.strictEqual(aStatus.userCount, 1);
    assert.strictEqual(bossStatus.webhookTargetCount, 5);
    assert.strictEqual(maStatus.webhookTargetCount, 2);
    assert.strictEqual(aStatus.webhookTargetCount, 1);
    assert.strictEqual(bossStatus.archivedMessageCount, 6);
    assert.strictEqual(maStatus.archivedMessageCount, 3);
    assert.strictEqual(aStatus.archivedMessageCount, 3);
    assert.strictEqual(bossStatus.pendingConflictCount, 1);
    assert.strictEqual(maStatus.pendingConflictCount, 0);
    ok('audit/password-history/status scoped by hierarchy; manual audit namespaced and target-scoped');

    // ---- xlsx ----
    const tpl = await admin.raw('/api/routing/template.xlsx?lang=en');
    assert.strictEqual(tpl.status, 200);
    const good = tpl.data;
    const imp = await admin.expect(200, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.xlsx', base64: good.toString('base64'), defaultManager: 'mgrA' }) });
    assert.ok(imp.imported >= 1);
    const crossImp = await MB.expect(200, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.xlsx', base64: good.toString('base64'), defaultManager: 'mgrB' }) });
    assert.strictEqual(crossImp.imported, 0, 'middle cannot import rows assigned to another branch');
    assert.ok(crossImp.skipped >= 1);
    await admin.expect(400, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.xlsx', base64: Buffer.from('this is not a zip file at all').toString('base64') }) });
    await admin.expect(400, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.exe', base64: good.toString('base64') }) });
    const bomb = Buffer.from(good);
    const eocd = bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cdOff = bomb.readUInt32LE(eocd + 16);
    bomb.writeUInt32LE(0x7fffffff, cdOff + 24);
    await admin.expect(400, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'bomb.xlsx', base64: bomb.toString('base64') }) });
    ok('xlsx: template imports in scope; cross-branch rows skipped; non-zip / wrong ext / oversized-uncompressed rejected (400)');

    // ---- Password change: history reuse, session rotation ----
    const oldCookie = A.cookie;
    const newPw = 'ManagerA-Brand-New-Pw-2!';
    async function changePw(client, user, current, next) {
      const [prf, salts] = await Promise.all([
        lc.provePassword(user, current, client.api),
        client.api('/api/password-history/salts'),
      ]);
      const mat = await lc.makeLoginMaterial(next);
      const prior = await lc.derivePriorVerifiers(next, salts.salts, salts.iterations);
      return client.raw('/api/change-password', { method: 'POST', body: JSON.stringify({ challengeId: prf.challengeId, proof: prf.proof, newLoginSalt: mat.loginSalt, newLoginVerifier: mat.loginVerifier, priorVerifiersCheck: prior }) });
    }
    const reuse = await changePw(A, 'mgrA', 'ManagerA-Password-1!', 'ManagerA-Password-1!');
    assert.strictEqual(reuse.status, 400, `reuse should be 400, got ${reuse.status} ${JSON.stringify(reuse.data)}`);
    const wrong = await changePw(A, 'mgrA', 'totally-wrong-pass', newPw);
    assert.strictEqual(wrong.status, 403);
    const okc = await changePw(A, 'mgrA', 'ManagerA-Password-1!', newPw);
    assert.strictEqual(okc.status, 200, JSON.stringify(okc.data));
    const stale = new Client(); stale.cookie = oldCookie;
    await stale.expect(401, '/api/me');
    A.csrf = okc.data.csrf;
    await A.expect(200, '/api/me');
    const reuse2 = await changePw(A, 'mgrA', newPw, 'ManagerA-Password-1!');
    assert.strictEqual(reuse2.status, 400, 'reusing an OLD password (different salt) must be rejected');
    ok('password change: old-password reuse blocked across salts, wrong current => 403 (no logout), old session revoked');

    // ---- Founder reset + supervisor change revokes target sessions ----
    const Bcookie = B.cookie;
    const bm = await lc.makeLoginMaterial('ManagerB-Reset-Pw-3!');
    await admin.expect(200, '/api/users/mgrB', { method: 'PATCH', body: JSON.stringify({ loginSalt: bm.loginSalt, loginVerifier: bm.loginVerifier, role: 'operator', supervisorUsername: 'middleA' }) });
    const staleB = new Client(); staleB.cookie = Bcookie;
    await staleB.expect(401, '/api/me');
    const bNew = new Client(); const bl = await bNew.login('mgrB', 'ManagerB-Reset-Pw-3!');
    assert.strictEqual(bl.user.role, 'operator');
    assert.strictEqual(bl.user.supervisorUsername, 'middleA');
    assert.strictEqual(bl.user.mustChangePassword, true);

    // Single Founder enforcement + initial Founder protection + role-change session revocation.
    const secondFounderMat = await lc.makeLoginMaterial('Second-Founder-Password-1!');
    await admin.expect(409, '/api/users', {
      method: 'POST',
      body: JSON.stringify({ username: 'boss2', role: 'founder', loginSalt: secondFounderMat.loginSalt, loginVerifier: secondFounderMat.loginVerifier }),
    });
    await admin.expect(409, '/api/users/middleB', { method: 'PATCH', body: JSON.stringify({ role: 'founder' }) });
    const mbCookie = MB.cookie;
    await admin.expect(200, '/api/users/middleB', { method: 'PATCH', body: JSON.stringify({ role: 'operator' }) });
    const staleMb = new Client(); staleMb.cookie = mbCookie;
    await staleMb.expect(401, '/api/me');
    await admin.expect(400, '/api/users/admin', { method: 'PATCH', body: JSON.stringify({ role: 'manager' }) });
    await admin.expect(400, '/api/users/admin', { method: 'PATCH', body: JSON.stringify({ disabled: true }) });
    await admin.expect(400, '/api/users/admin', { method: 'DELETE' });
    ok('founder reset/supervisor change applied with session revocation; single & initial founder protected');

    // ---- Challenge pool / rate limiting ----
    let limited = false;
    for (let i = 0; i < 80; i += 1) {
      const r = await anon.raw('/api/auth/challenge', { method: 'POST', body: JSON.stringify({ username: `u${i}` }) });
      if (r.status === 429) { limited = true; break; }
    }
    assert.ok(limited, 'challenge endpoint should rate-limit');
    ok('challenge endpoint rate-limited (429)');

    // ---- Fail-Closed lookup (bot side) ----
    const { lookupUserRouting } = require(path.join(APP, 'lib/routing-core.js'));
    const db2 = new DatabaseSync(dbPath);
    const rowCount = db2.prepare('SELECT COUNT(*) c FROM volunteer_routes').get().c;
    assert.ok(rowCount > 0);
    const missing = lookupUserRouting(db2, UID_Y, path.join(STATE, 'private', 'does-not-exist.key'), { allowCreate: false });
    assert.strictEqual(missing.status, 'error');
    const badKey = path.join(STATE, 'wrong.key');
    fs.writeFileSync(badKey, `${crypto.randomBytes(32).toString('base64url')}\n`);
    const wrongKey = lookupUserRouting(db2, UID_Y, badKey, { allowCreate: false });
    assert.strictEqual(wrongKey.status, 'error');
    assert.ok(fs.readFileSync(badKey, 'utf8').trim().length > 0);
    const good2 = lookupUserRouting(db2, UID_Y, path.join(STATE, 'private', 'volunteer-routing.key'), { allowCreate: false });
    assert.ok(['matched', 'conflict'].includes(good2.status), good2.status);
    db2.close();
    ok('bot lookup is Fail-Closed on missing/wrong key and never creates or overwrites keys');

    console.log(`\nALL ${passed} SECURITY REGRESSION GROUPS PASSED`);
    stop();
    process.exit(0);
  } catch (err) {
    console.error('\nFAILED:', err.stack || err);
    console.error('--- server log ---\n' + log.replace(/Verification code: \S+/g, 'Verification code: [redacted]').slice(-2000));
    stop();
    process.exit(1);
  }
})();
