'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const APP = path.join(__dirname, '..');

function runChild(stateDir, script) {
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: APP,
    env: { ...process.env, PANEL_STATE_DIR: stateDir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

// --- Legacy SQLite: admin/operator/manager/root/unknown + supervisor cleanup.
{
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-migrate-sqlite-'));
  const priv = path.join(state, 'private');
  fs.mkdirSync(priv, { recursive: true });
  const db = new DatabaseSync(path.join(priv, 'accounts.sqlite'));
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      role TEXT NOT NULL,
      supervisor_username TEXT,
      disabled INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT NOT NULL DEFAULT '',
      password_algo TEXT NOT NULL DEFAULT 'scrypt',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      password_changed_at TEXT
    );
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  const ins = db.prepare(`INSERT INTO users
    (id, username, role, supervisor_username, disabled, hidden, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const now = '2026-01-01T00:00:00.000Z';
  ins.run('u-admin', 'oldAdmin', 'admin', 'someone', 0, 0, now, now);
  ins.run('u-op', 'oldOperator', 'operator', null, 0, 0, now, now);
  ins.run('u-mgr', 'mgrKept', 'manager', 'oldOperator', 0, 0, now, now);
  ins.run('u-mgr2', 'mgrBossSup', 'manager', 'oldAdmin', 0, 0, now, now);
  ins.run('u-mgr3', 'mgrGhostSup', 'manager', 'ghost', 0, 0, now, now);
  ins.run('u-root', 'root', 'root', null, 0, 1, now, now);
  ins.run('u-weird', 'weird', 'surprise', null, 0, 0, now, now);
  db.prepare("INSERT INTO meta (key, value) VALUES ('initial_admin_id', 'u-admin')").run();
  db.close();

  const script = `
    const accounts = require('./lib/accounts-db');
    accounts.openAccountsDb();
    const identity = accounts.ensureInitialBossIdentityInDb();
    console.log(JSON.stringify({
      users: accounts.listUsers().map((u) => [u.username, u.role, u.supervisorUsername]),
      initialBossId: accounts.getInitialBossId(),
      initialBoss: identity.initialBoss?.username || null,
    }));
  `;
  const first = runChild(state, script);
  const second = runChild(state, script); // idempotent second open
  assert.deepEqual(second, first);
  const byName = Object.fromEntries(first.users.map(([name, role, sup]) => [name, [role, sup]]));
  assert.deepEqual(byName.oldAdmin, ['boss', null]);
  assert.deepEqual(byName.oldOperator, ['middle', null]);
  assert.deepEqual(byName.mgrKept, ['manager', 'oldOperator']);
  assert.deepEqual(byName.mgrBossSup, ['manager', null]);
  assert.deepEqual(byName.mgrGhostSup, ['manager', null]);
  assert.deepEqual(byName.root, ['root', null]);
  assert.deepEqual(byName.weird, ['manager', null]);
  assert.equal(first.initialBossId, 'u-admin');
  assert.equal(first.initialBoss, 'oldAdmin');
  fs.rmSync(state, { recursive: true, force: true });
}

// --- Legacy panel-users.json import with the same mapping.
{
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-migrate-json-'));
  const priv = path.join(state, 'private');
  fs.mkdirSync(priv, { recursive: true });
  fs.writeFileSync(path.join(priv, 'panel-users.json'), JSON.stringify({
    initialAdminId: 'json-admin',
    users: [
      { id: 'json-admin', username: 'jsonAdmin', role: 'admin', passwordHash: 'h1' },
      { id: 'json-op', username: 'jsonOperator', role: 'operator', passwordHash: 'h2' },
      { id: 'json-mgr', username: 'jsonMgr', role: 'manager', supervisorUsername: 'jsonOperator', passwordHash: 'h3' },
      { id: 'json-mgr2', username: 'jsonMgr2', role: 'manager', middleUsername: 'jsonAdmin', passwordHash: 'h4' },
    ],
  }));
  const script = `
    const accounts = require('./lib/accounts-db');
    accounts.openAccountsDb();
    const migrated = accounts.migrateFromJson();
    console.log(JSON.stringify({
      migrated,
      users: accounts.listUsers().map((u) => [u.username, u.role, u.supervisorUsername]),
      initialBossId: accounts.getInitialBossId(),
    }));
  `;
  const first = runChild(state, script);
  const second = runChild(state, script);
  assert.equal(first.migrated, 4);
  assert.equal(second.migrated, 0);
  assert.deepEqual(second.users, first.users);
  const byName = Object.fromEntries(first.users.map(([name, role, sup]) => [name, [role, sup]]));
  assert.deepEqual(byName.jsonAdmin, ['boss', null]);
  assert.deepEqual(byName.jsonOperator, ['middle', null]);
  assert.deepEqual(byName.jsonMgr, ['manager', 'jsonOperator']);
  assert.deepEqual(byName.jsonMgr2, ['manager', null]);
  assert.equal(first.initialBossId, 'json-admin');
  fs.rmSync(state, { recursive: true, force: true });
}

console.log('account-migration: ok');
