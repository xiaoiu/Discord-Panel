'use strict';
// Re-issue the one-time root credential for an existing deployment.
// Run as the panel service user (NOT as OS root, which would re-own the SQLite WAL files):
//   sudo -u discordpanel env APP_SRC=/opt/discord-panel STATE_DIR=/var/lib/discord-panel node tools/reissue-root.js
// The initial BOSS password is read from a hidden prompt (or piped via stdin); it is never
// accepted through environment variables or command-line arguments.
const path = require('path');
const readline = require('readline');

const APP_SRC = process.env.APP_SRC || path.join(__dirname, '..');
const STATE_DIR = process.env.STATE_DIR || process.env.PANEL_STATE_DIR || '/var/lib/discord-panel';

const tty = process.stdout.isTTY && process.env.TERM !== 'dumb';
const color = tty && process.env.NO_COLOR === undefined;
const accent = (text) => color ? '\x1b[1;36m' + text + '\x1b[0m' : text;
const bar = tty ? '│' : '|';
const fail = (message) => {
  console.error((tty ? '└' : '+') + '  Stopped  ' + message);
  process.exit(1);
};
if (tty || process.argv.length > 2) {
  console.log('\n' + accent((tty ? '┌' : '+') + '  Discord Panel') + '  Root recovery');
}
if (process.argv.length > 2) {
  if (process.argv.length !== 3 || !['--help', '-h'].includes(process.argv[2])) {
    fail('Unexpected arguments. Do not pass passwords on the command line.');
  }
  console.log(bar + '  Usage: sudo -u discordpanel node tools/reissue-root.js');
  console.log(bar + '  Reissue a one-time credential using the initial Founder password.');
  console.log(bar + '  Use the service account and the configured STATE_DIR.');
  process.exit(0);
}

if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
  fail('Run as the service user to preserve database ownership: sudo -u discordpanel node tools/reissue-root.js');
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
        if (c === '\u0003') { process.stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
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

  if (tty) {
    console.log(bar + '  State         ' + STATE_DIR);
    console.log(bar + '  Reissuing replaces the previous Root credential.');
    console.log(accent('◇  Verify the initial Founder account'));
  }
  const adminPw = await readSecret(bar + '  Initial Founder password: ');
  if (!adminPw) {
    fail('Administrator password is required');
  }

  accounts.openAccountsDb();
  security.ensureServerEccKey();

  const initialId = accounts.getInitialFounderId();
  const admin = (initialId && accounts.getUserById(initialId))
    || accounts.listUsers().find((u) => u.role === 'founder' && !u.disabled);
  if (!admin || !admin.loginSalt || !admin.loginVerifier) {
    fail('No upgraded Founder user found; run the setup wizard / sign in once first');
  }

  // Verify the supplied password against the stored verifier instead of overwriting it.
  const verifier = login.deriveVerifier(adminPw, Buffer.from(admin.loginSalt, 'base64url'));
  const verifierB64 = login.verifierToB64(verifier);
  if (verifierB64 !== admin.loginVerifier) {
    fail('Incorrect Founder password');
  }

  security.createRootCredential(verifierB64);
  accounts.setInitialFounderId(admin.id);
  accounts.audit({ actor: 'reissue-root', action: 'root_credential.created', target: 'root', detail: { via: 'reissue-root' } });

  console.log((tty ? '└' : '+') + '  Root credential reissued for ' + admin.username);
  console.log('   Open Account Management / One-time root credentials to claim it.');
})();
