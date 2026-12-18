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

// --- 1. Legacy v1 SQLite: boss/middle/manager/root/unknown -> founder/manager/operator + single founder + idempotency.
{
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-migrate-v1-sqlite-'));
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
  const t1 = '2026-01-01T00:00:00.000Z';
  const t2 = '2026-01-02T00:00:00.000Z';
  ins.run('u-boss1', 'primaryBoss', 'boss', 'someone', 0, 0, t1, t1);
  ins.run('u-boss2', 'secondBoss', 'boss', null, 0, 0, t2, t2);
  ins.run('u-mid', 'oldMiddle', 'middle', null, 0, 0, t1, t1);
  ins.run('u-mgr', 'oldMgrKept', 'manager', 'oldMiddle', 0, 0, t1, t1);
  ins.run('u-mgr2', 'oldMgrBossSup', 'manager', 'primaryBoss', 0, 0, t1, t1);
  ins.run('u-mgr3', 'oldMgrGhostSup', 'manager', 'ghost', 0, 0, t1, t1);
  ins.run('u-root', 'root', 'root', null, 0, 1, t1, t1);
  ins.run('u-weird', 'weird', 'surprise', null, 0, 0, t1, t1);
  db.prepare("INSERT INTO meta (key, value) VALUES ('initial_boss_id', 'u-boss1')").run();
  db.close();

  const script = `
    const accounts = require('./lib/accounts-db');
    accounts.openAccountsDb();
    const identity = accounts.ensureInitialFounderIdentityInDb();
    console.log(JSON.stringify({
      users: accounts.listUsers().map((u) => [u.username, u.role, u.supervisorUsername, u.supervisorId]),
      initialFounderId: accounts.getInitialFounderId(),
      initialFounder: identity.initialFounder?.username || null,
      version: accounts.getMeta('role_schema_version'),
    }));
  `;
  const first = runChild(state, script);
  const second = runChild(state, script); // CRITICAL: second boot must NOT demote new 'manager' to 'operator'
  assert.deepEqual(second, first);
  assert.equal(first.version, '2');
  const byName = Object.fromEntries(first.users.map(([name, role, sup, supId]) => [name, [role, sup, supId]]));
  assert.deepEqual(byName.primaryBoss, ['founder', null, null]);
  assert.deepEqual(byName.secondBoss, ['manager', null, null]); // single-founder enforcement
  assert.deepEqual(byName.oldMiddle, ['manager', null, null]);
  assert.deepEqual(byName.oldMgrKept, ['operator', 'oldMiddle', 'u-mid']);
  assert.deepEqual(byName.oldMgrBossSup, ['operator', null, null]);
  assert.deepEqual(byName.oldMgrGhostSup, ['operator', null, null]);
  assert.deepEqual(byName.root, ['root', null, null]);
  assert.deepEqual(byName.weird, ['operator', null, null]);
  assert.equal(first.initialFounderId, 'u-boss1');
  assert.equal(first.initialFounder, 'primaryBoss');
  fs.rmSync(state, { recursive: true, force: true });
}

// --- 2. Legacy v0 SQLite: admin/operator/manager/root/unknown + supervisor cleanup.
{
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-migrate-v0-sqlite-'));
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
  ins.run('u-root', 'root', 'root', null, 0, 1, now, now);
  db.prepare("INSERT INTO meta (key, value) VALUES ('initial_admin_id', 'u-admin')").run();
  db.close();

  const script = `
    const accounts = require('./lib/accounts-db');
    accounts.openAccountsDb();
    const identity = accounts.ensureInitialFounderIdentityInDb();
    console.log(JSON.stringify({
      users: accounts.listUsers().map((u) => [u.username, u.role, u.supervisorUsername]),
      initialFounderId: accounts.getInitialFounderId(),
      initialFounder: identity.initialFounder?.username || null,
    }));
  `;
  const first = runChild(state, script);
  const second = runChild(state, script);
  assert.deepEqual(second, first);
  const byName = Object.fromEntries(first.users.map(([name, role, sup]) => [name, [role, sup]]));
  assert.deepEqual(byName.oldAdmin, ['founder', null]);
  assert.deepEqual(byName.oldOperator, ['manager', null]);
  assert.deepEqual(byName.mgrKept, ['operator', 'oldOperator']);
  assert.deepEqual(byName.root, ['root', null]);
  assert.equal(first.initialFounderId, 'u-admin');
  fs.rmSync(state, { recursive: true, force: true });
}

// --- 3. Legacy panel-users.json import with the same mapping.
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
      initialFounderId: accounts.getInitialFounderId(),
    }));
  `;
  const first = runChild(state, script);
  const second = runChild(state, script);
  assert.equal(first.migrated, 4);
  assert.equal(second.migrated, 0);
  assert.deepEqual(second.users, first.users);
  const byName = Object.fromEntries(first.users.map(([name, role, sup]) => [name, [role, sup]]));
  assert.deepEqual(byName.jsonAdmin, ['founder', null]);
  assert.deepEqual(byName.jsonOperator, ['manager', null]);
  assert.deepEqual(byName.jsonMgr, ['operator', 'jsonOperator']);
  assert.deepEqual(byName.jsonMgr2, ['operator', null]);
  assert.equal(first.initialFounderId, 'json-admin');
  fs.rmSync(state, { recursive: true, force: true });
}

console.log('account-migration: ok');
