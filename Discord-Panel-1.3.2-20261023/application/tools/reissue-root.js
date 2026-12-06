'use strict';
// Re-issue the one-time root credential for an existing deployment.
// Run as root after upgrade:
//   APP_SRC=/opt/discord-panel STATE_DIR=/var/lib/discord-panel ADMIN_PW=... node tools/reissue-root.js
const path = require('path');

const APP_SRC = process.env.APP_SRC || '/opt/discord-panel';
const STATE_DIR = process.env.STATE_DIR || '/var/lib/discord-panel';
const ADMIN_PW = process.env.ADMIN_PW || '';

process.env.PANEL_STATE_DIR = STATE_DIR;

const accounts = require(path.join(APP_SRC, 'lib', 'accounts-db.js'));
const security = require(path.join(APP_SRC, 'lib', 'security.js'));
const login = require(path.join(APP_SRC, 'lib', 'login-challenge.js'));

if (!ADMIN_PW) {
  console.error('ADMIN_PW environment variable is required');
  process.exit(1);
}

accounts.openAccountsDb();
security.ensureServerEccKey();

const initialId = accounts.getInitialAdminId();
const admin = (initialId && accounts.getUserById(initialId))
  || accounts.listUsers().find((u) => u.role === 'admin' && !u.disabled);
if (!admin) {
  console.error('No admin user found; run the setup wizard first');
  process.exit(1);
}

const salt = admin.loginSalt
  ? Buffer.from(admin.loginSalt, 'base64url')
  : login.generateSalt();
const verifier = login.deriveVerifier(ADMIN_PW, salt);
const verifierB64 = login.verifierToB64(verifier);

accounts.updateUser(admin.username, {
  loginSalt: salt.toString('base64url'),
  loginVerifier: verifierB64,
});
accounts.recordPasswordHistory(admin.id, admin.username, verifierB64, 'admin-reset');
security.createRootCredential(verifierB64);
accounts.setInitialAdminId(admin.id);
accounts.audit({ actor: 'upgrade-script', action: 'root_credential.created', target: 'root', detail: { via: 'reissue-root' } });

console.log(`Root credential re-issued for admin "${admin.username}".`);
console.log('Claim it in the panel: Accounts & Collaboration -> One-time root credential.');
