'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-userid-auth-test-'));
fs.mkdirSync(path.join(stateDir, 'shared'), { recursive: true });
fs.mkdirSync(path.join(stateDir, 'private'), { recursive: true });
process.env.PANEL_STATE_DIR = stateDir;

const accounts = require('../lib/accounts-db');
const security = require('../lib/security');
const login = require('../lib/login-challenge');
const store = require('../lib/store');
const { renameAccountUsername } = require('../lib/user-rename');
const { upsertVolunteerRoute, lookupUserRouting } = require('../lib/volunteer-routing');

function makeMaterial(password) {
  const salt = login.generateSalt();
  const saltB64 = salt.toString('base64url');
  const verifierB64 = login.verifierToB64(login.deriveVerifier(password, salt));
  return { loginSalt: saltB64, loginVerifier: verifierB64 };
}

function loginViaChallenge(username, password) {
  const ch = security.issueLoginChallenge(username);
  assert.equal(ch.needsUpgrade, false);
  const verifier = login.deriveVerifier(password, Buffer.from(ch.salt, 'base64url'), ch.iterations);
  const proof = login.proofFor(verifier, Buffer.from(ch.challenge, 'base64url')).toString('base64url');
  return security.verifyLoginProof({ username, challengeId: ch.challengeId, proof });
}

async function main() {
  try {
    accounts.openAccountsDb();
    store.initializeHistoryDb();

    // 1. Founder creation + unique Founder enforcement
    const fMat = makeMaterial('FounderPass12345!');
    const founder = accounts.createUser({
      username: 'FounderOne',
      role: 'founder',
      loginSalt: fMat.loginSalt,
      loginVerifier: fMat.loginVerifier,
      mustChangePassword: false,
    });
    assert.equal(founder.role, 'founder');
    assert.equal(founder.mustChangePassword, false);
    assert.equal(accounts.hasFounderAccount(), true);
    assert.equal(accounts.hasFounderAccount(founder.id), false);

    // 2. Manager & Operator creation with mandatory temp password
    const mMat = makeMaterial('ManagerTemp12345!');
    const manager = accounts.createUser({
      username: 'ManagerAlpha',
      role: 'manager',
      loginSalt: mMat.loginSalt,
      loginVerifier: mMat.loginVerifier,
      mustChangePassword: true,
    });
    assert.equal(manager.mustChangePassword, true);

    const oMat = makeMaterial('OperatorTemp1234!');
    const operator = accounts.createUser({
      username: 'OpAlpha',
      role: 'operator',
      supervisorUsername: manager.username,
      supervisorId: manager.id,
      loginSalt: oMat.loginSalt,
      loginVerifier: oMat.loginVerifier,
      mustChangePassword: true,
    });
    assert.equal(operator.mustChangePassword, true);
    assert.equal(operator.supervisorId, manager.id);
    assert.equal(operator.supervisorUsername, 'ManagerAlpha');

    // 3. Login resolves username -> UserID -> credentials bound to UserID
    assert.equal(accounts.findUserIdByUsername('opalpha'), operator.id);
    const creds = accounts.getCredentialsByUserId(operator.id);
    assert.equal(creds.loginVerifier, oMat.loginVerifier);
    assert.equal(creds.mustChangePassword, true);

    const loginRes1 = loginViaChallenge('OpAlpha', 'OperatorTemp1234!');
    assert.equal(loginRes1.ok, true);
    assert.equal(loginRes1.user.id, operator.id);
    assert.equal(loginRes1.user.mustChangePassword, true);

    // 4. Changing temporary password clears mustChangePassword; admin-reset re-enables it
    const oNewMat = makeMaterial('OperatorNewPass99!');
    await security.setCredentials({
      userId: operator.id,
      loginSalt: oNewMat.loginSalt,
      loginVerifier: oNewMat.loginVerifier,
      action: 'self',
      actor: operator.username,
      priorVerifiersCheck: [{
        salt: oMat.loginSalt,
        verifier: login.verifierToB64(login.deriveVerifier('OperatorNewPass99!', Buffer.from(oMat.loginSalt, 'base64url'))),
      }],
    });
    assert.equal(accounts.getCredentialsByUserId(operator.id).mustChangePassword, false);

    const oResetMat = makeMaterial('OperatorReset999!');
    await security.setCredentials({
      userId: operator.id,
      loginSalt: oResetMat.loginSalt,
      loginVerifier: oResetMat.loginVerifier,
      action: 'admin-reset',
      actor: founder.username,
    });
    assert.equal(accounts.getCredentialsByUserId(operator.id).mustChangePassword, true);

    // 5. Seed webhook & volunteer route owned by OpAlpha, then rename both Manager and Operator
    await store.writeConfig({
      servers: [],
      webhookTargets: [
        { id: 'wh1', name: 'OpAlpha-Primary', url: 'https://hook.make.com/op1', enabled: true },
      ],
      messageLanguage: 'en',
      dryRun: true,
      receiptDebug: false,
      updatedAt: new Date().toISOString(),
    });
    const historyDb = store.getHistoryDb();
    upsertVolunteerRoute(historyDb, {
      userId: '123456789012345678',
      volunteerName: 'Alex',
      managerUsername: 'OpAlpha',
      webhookTargetId: 'wh1',
      actor: founder.username,
    });

    // Rename Manager -> subordinate Operator keeps supervisor link with new username
    const mgrRenamed = await renameAccountUsername({
      userId: manager.id,
      newUsername: 'ManagerBeta',
      actor: founder.username,
    });
    assert.equal(mgrRenamed.user.id, manager.id);
    assert.equal(mgrRenamed.user.username, 'ManagerBeta');
    const opAfterMgrRename = accounts.getUserById(operator.id);
    assert.equal(opAfterMgrRename.supervisorId, manager.id);
    assert.equal(opAfterMgrRename.supervisorUsername, 'ManagerBeta');

    // Rename Operator -> same UserID, password still works with NEW username, old username rejected
    const opRenamed = await renameAccountUsername({
      userId: operator.id,
      newUsername: 'OpBeta',
      actor: 'ManagerBeta',
    });
    assert.equal(opRenamed.user.id, operator.id);
    assert.equal(opRenamed.user.username, 'OpBeta');
    assert.equal(accounts.findUserIdByUsername('OpAlpha'), null);
    assert.equal(accounts.findUserIdByUsername('OpBeta'), operator.id);

    const oldNameLogin = loginViaChallenge('OpAlpha', 'OperatorReset999!');
    assert.equal(oldNameLogin.ok, false);
    const newNameLogin = loginViaChallenge('OpBeta', 'OperatorReset999!');
    assert.equal(newNameLogin.ok, true);
    assert.equal(newNameLogin.user.id, operator.id);
    assert.equal(newNameLogin.user.username, 'OpBeta');

    // Cascade check: webhook prefix and volunteer routing owner followed the rename
    const cfg = await store.readConfig();
    assert.equal(cfg.webhookTargets[0].name, 'OpBeta-Primary');
    const route = lookupUserRouting(historyDb, '123456789012345678');
    assert.equal(route.status, 'matched');
    assert.equal(route.manager, 'OpBeta');

    console.log('userid-auth-and-roles: ok');
  } finally {
    store.closeHistoryDb();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
