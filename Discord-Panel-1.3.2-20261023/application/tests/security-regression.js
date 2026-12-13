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
    env: { ...process.env, PANEL_STATE_DIR: STATE, PANEL_HOST: '127.0.0.1', PANEL_PORT: String(PORT) },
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
    await anon.expect(201, '/api/setup/complete', { method: 'POST', body: JSON.stringify({ dbPath, username: 'admin', loginSalt: adminMat.loginSalt, loginVerifier: adminMat.loginVerifier }) });
    await anon.expect(409, '/api/setup/complete', { method: 'POST', body: JSON.stringify({ dbPath, username: 'evil', loginSalt: adminMat.loginSalt, loginVerifier: adminMat.loginVerifier }) });
    const st2 = await anon.expect(200, '/api/setup/status');
    assert.deepStrictEqual(st2, { needsSetup: false });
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
    assert.strictEqual(ld.user.role, 'admin');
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

    // ---- Create managers + operator ----
    async function mkUser(name, role, pw) {
      const m = await lc.makeLoginMaterial(pw);
      await admin.expect(201, '/api/users', { method: 'POST', body: JSON.stringify({ username: name, role, loginSalt: m.loginSalt, loginVerifier: m.loginVerifier }) });
    }
    await mkUser('mgrA', 'manager', 'ManagerA-Password-1!');
    await mkUser('mgrB', 'manager', 'ManagerB-Password-1!');
    await mkUser('opUser', 'operator', 'Operator-Password-1!');
    await admin.expect(400, '/api/users', { method: 'POST', body: JSON.stringify({ username: 'bad', role: 'operator', loginSalt: 'AAAA', loginVerifier: 'BBBB' }) });
    const A = new Client(); await A.login('mgrA', 'ManagerA-Password-1!');
    const B = new Client(); await B.login('mgrB', 'ManagerB-Password-1!');
    const O = new Client(); await O.login('opUser', 'Operator-Password-1!');
    ok('accounts created; malformed login material rejected (400)');

    // ---- Routing: conflict + IDOR ----
    const UID_X = '111111111111111111';
    const UID_Y = '222222222222222222';
    await A.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, volunteerName: 'Vol X' }) });
    await A.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_Y, volunteerName: 'Vol Y' }) });
    const rb = await B.expect(201, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, volunteerName: 'Vol X' }) });
    assert.strictEqual(rb.conflict, true);
    await O.expect(403, '/api/routing');
    await admin.expect(400, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, managerUsername: 'ghost-manager' }) });
    await admin.expect(400, '/api/routing/entries', { method: 'POST', body: JSON.stringify({ userId: UID_X, managerUsername: 'mgrA', webhookTargetId: 'nope-id' }) });

    const rA = await A.expect(200, '/api/routing');
    const rowsA = rA.routes;
    const bRowInA = rowsA.find((r) => r.userId === UID_X && r.managerUsername === 'mgrB');
    assert.ok(bRowInA, 'conflicted peer row visible to mgrA');
    await A.expect(403, `/api/routing/entries/${bRowInA.id}`, { method: 'DELETE' });
    ok('routing: conflict detected, peer visible, operator blocked, bad manager/webhook rejected, cannot delete peer route');

    // Insert conflict messages straight into the shared DB (simulating the bot)
    const hdb = new DatabaseSync(dbPath);
    const ins = hdb.prepare(`INSERT INTO received_messages (message_id, guild_id, channel_id, created_at, user_id, content, make_status, conflict_flag, conflict_status, conflict_reason, conflict_managers_json)
      VALUES (?, '333333333333333333', '444444444444444444', ?, ?, 'hello', 'routing_conflict', 1, 'pending', 'r', ?)`);
    ins.run('555555555555555551', new Date().toISOString(), UID_X, JSON.stringify(['mgrA', 'mgrB']));
    ins.run('555555555555555552', new Date().toISOString(), '999999999999999999', JSON.stringify(['mgrB', 'mgrC']));
    hdb.prepare(`INSERT INTO received_messages (message_id, guild_id, channel_id, created_at, user_id, content, make_status) VALUES ('555555555555555553','333333333333333333','444444444444444444',?, '777777777777777777','public msg','not_mentioned')`).run(new Date().toISOString());
    hdb.close();

    const lst = await A.expect(200, '/api/routing');
    assert.ok(lst.conflictMessages.every((m) => m.conflictManagers.map((x) => x.toLowerCase()).includes('mgra')));
    assert.strictEqual(lst.conflictMessages.length, 1);
    // IDOR: foreign message id bound to a different userId
    await A.expect(400, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_Y, messageId: '555555555555555551', targetManager: 'mgrA' }) });
    // manager unilaterally claiming contested ownership is refused
    await A.expect(403, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrA' }) });
    // manager yielding to the peer is allowed
    const yielded = await A.expect(200, '/api/routing/resolve', { method: 'POST', body: JSON.stringify({ userId: UID_X, messageId: '555555555555555551', targetManager: 'mgrB' }) });
    assert.strictEqual(yielded.resolvedManager, 'mgrB');
    const afterA = await A.expect(200, '/api/routing');
    assert.ok(!afterA.routes.some((r) => r.userId === UID_X && r.managerUsername === 'mgrA'));
    ok('conflict resolution: msg↔user binding enforced, no unilateral claim, yield works, scoped conflict list');

    // ---- History RBAC ----
    const cfg = { servers: [{ guildId: '333333333333333333', name: 's', channelIds: ['444444444444444444'], threadIds: [] }], webhookTargets: [] };
    await admin.expect(200, '/api/config', { method: 'PUT', body: JSON.stringify(cfg) });
    const q = '/api/history?guildId=333333333333333333&channelId=444444444444444444';
    const hAdmin = await admin.expect(200, q);
    // Lucas rule: operators have no history access; managers only query
    // config-registered channels; boss queries everything.
    await O.expect(403, q);
    const hMgrB = await B.expect(200, q);
    await B.expect(403, '/api/history?guildId=333333333333333333&channelId=444444444444444445');
    await admin.expect(200, '/api/history?guildId=333333333333333333&channelId=444444444444444445');
    assert.ok(hAdmin.messages.length >= 3);
    assert.ok(hMgrB.messages.some((m) => m.id === '555555555555555552'));
    ok('history RBAC: operator blocked; manager registered channels only; boss all');

    // ---- Audit hardening ----
    const aud = await admin.expect(200, '/api/audit?limit=-1');
    assert.ok(aud.events.length <= 200);
    await admin.expect(400, '/api/audit?beforeId=abc');
    await admin.expect(201, '/api/audit', { method: 'POST', body: JSON.stringify({ action: 'auth.login', note: 'spoof' }) });
    const aud2 = await admin.expect(200, '/api/audit?limit=5');
    assert.ok(aud2.events.some((e) => e.action === 'manual.auth.login'));
    assert.ok(!aud2.events.some((e) => e.action === 'auth.login' && e.detail?.note === 'spoof'));
    await O.expect(403, '/api/audit');
    ok('audit: limit clamped, bad cursor 400, manual events namespaced, non-admin 403');

    // ---- xlsx ----
    const tpl = await admin.raw('/api/routing/template.xlsx?lang=en');
    assert.strictEqual(tpl.status, 200);
    const good = tpl.data;
    const imp = await admin.expect(200, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.xlsx', base64: good.toString('base64'), defaultManager: 'mgrA' }) });
    assert.ok(imp.imported >= 1);
    await admin.expect(400, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.xlsx', base64: Buffer.from('this is not a zip file at all').toString('base64') }) });
    await admin.expect(400, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'a.exe', base64: good.toString('base64') }) });
    // crafted central directory declaring a huge uncompressed size (zip bomb shape)
    const bomb = Buffer.from(good);
    const eocd = bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cdOff = bomb.readUInt32LE(eocd + 16);
    bomb.writeUInt32LE(0x7fffffff, cdOff + 24);
    await admin.expect(400, '/api/routing/import', { method: 'POST', body: JSON.stringify({ filename: 'bomb.xlsx', base64: bomb.toString('base64') }) });
    ok('xlsx: template imports; non-zip / wrong ext / oversized-uncompressed rejected (400)');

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

    // ---- Admin reset revokes target sessions ----
    const Bcookie = B.cookie;
    const bm = await lc.makeLoginMaterial('ManagerB-Reset-Pw-3!');
    await admin.expect(200, '/api/users/mgrB', { method: 'PATCH', body: JSON.stringify({ loginSalt: bm.loginSalt, loginVerifier: bm.loginVerifier, role: 'operator' }) });
    const staleB = new Client(); staleB.cookie = Bcookie;
    await staleB.expect(401, '/api/me');
    const bNew = new Client(); const bl = await bNew.login('mgrB', 'ManagerB-Reset-Pw-3!');
    assert.strictEqual(bl.user.role, 'operator');
    ok('admin reset: password + role both applied, target sessions revoked');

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
    console.error('--- server log ---\n' + log.slice(-2000));
    stop();
    process.exit(1);
  }
})();
