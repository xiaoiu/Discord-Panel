'use strict';
// Re-issue the one-time root credential for an existing deployment.
// Run as the panel service user (NOT as OS root, which would re-own the SQLite WAL files):
//   sudo -u discordpanel env APP_SRC=/opt/discord-panel STATE_DIR=/var/lib/discord-panel node tools/reissue-root.js
// The initial admin password is read from a hidden prompt (or piped via stdin); it is never
// accepted through environment variables or command-line arguments.
const path = require('path');
const readline = require('readline');

const APP_SRC = process.env.APP_SRC || path.join(__dirname, '..');
const STATE_DIR = process.env.STATE_DIR || process.env.PANEL_STATE_DIR || '/var/lib/discord-panel';

if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
  console.error('Refusing to run as OS root: it would change ownership of the SQLite files.');
  console.error('Run as the service user instead, e.g.: sudo -u discordpanel node tools/reissue-root.js');
  process.exit(1);
}

process.env.PANEL_STATE_DIR = STATE_DIR;

function readSecret(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', (line) => { rl.close(); resolve(line); });
      rl.once('close', () => resolve(''));
      return;
    }
    process.stdout.write(promptText);
    const chunks = [];
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(chunks.join(''));
          return;
        }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') chunks.pop();
        else chunks.push(c);
      }
    };
    process.stdin.on('data', onData);
  });
}

(async () => {
  const accounts = require(path.join(APP_SRC, 'lib', 'accounts-db.js'));
  const security = require(path.join(APP_SRC, 'lib', 'security.js'));
  const login = require(path.join(APP_SRC, 'lib', 'login-challenge.js'));

  const adminPw = await readSecret('Initial administrator password: ');
  if (!adminPw) {
    console.error('Administrator password is required');
    process.exit(1);
  }

  accounts.openAccountsDb();
  security.ensureServerEccKey();

  const initialId = accounts.getInitialAdminId();
  const admin = (initialId && accounts.getUserById(initialId))
    || accounts.listUsers().find((u) => u.role === 'admin' && !u.disabled);
  if (!admin || !admin.loginSalt || !admin.loginVerifier) {
    console.error('No upgraded admin user found; run the setup wizard / sign in once first');
    process.exit(1);
  }

  // Verify the supplied password against the stored verifier instead of overwriting it.
  const verifier = login.deriveVerifier(adminPw, Buffer.from(admin.loginSalt, 'base64url'));
  const verifierB64 = login.verifierToB64(verifier);
  if (verifierB64 !== admin.loginVerifier) {
    console.error('Incorrect administrator password');
    process.exit(1);
  }

  security.createRootCredential(verifierB64);
  accounts.setInitialAdminId(admin.id);
  accounts.audit({ actor: 'reissue-root', action: 'root_credential.created', target: 'root', detail: { via: 'reissue-root' } });

  console.log(`Root credential re-issued for admin "${admin.username}".`);
  console.log('Claim it in the panel: Accounts & Collaboration -> One-time root credential.');
})();
