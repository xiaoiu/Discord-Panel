#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, execFileSync } = require('node:child_process');

const { CJK_EXTENDED_RE } = require('./release-translations');

const FORBIDDEN_TOP_LEVEL = [
  'README_en.md',
  'scripts',
  'docs',
  'tests',
  'start-panel.sh',
  'root-admin-bootstrap.txt',
  '.git',
  '.github',
  '.gitignore',
  '.venv',
  'node_modules',
];

const FORBIDDEN_ANY_DEPTH_NAMES = new Set(['.git', 'node_modules']);

function parseArgs(argv) {
  let stageRoot = null;
  let repoRoot = path.resolve(__dirname, '..');
  let skipSmoke = false;
  let requireSmoke = false;
  let allowMissingReadmeEn = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root') {
      repoRoot = path.resolve(argv[++i] || '');
    } else if (arg.startsWith('--repo-root=')) {
      repoRoot = path.resolve(arg.slice('--repo-root='.length));
    } else if (arg === '--skip-smoke') {
      skipSmoke = true;
    } else if (arg === '--require-smoke') {
      requireSmoke = true;
    } else if (arg === '--allow-missing-readme-en') {
      allowMissingReadmeEn = true;
    } else if (!arg.startsWith('-') && !stageRoot) {
      stageRoot = path.resolve(arg);
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`);
    }
  }

  if (!stageRoot) {
    throw new Error(
      'Usage: node scripts/verify-release-clean.js <stage_root> [--repo-root <repo_root>] [--skip-smoke] [--require-smoke] [--allow-missing-readme-en]',
    );
  }
  if (skipSmoke && requireSmoke) {
    throw new Error('Cannot combine --skip-smoke and --require-smoke.');
  }

  return { stageRoot, repoRoot, skipSmoke, requireSmoke, allowMissingReadmeEn };
}

function assertNoCjk(text, label) {
  const str = String(text ?? '');
  const lines = str.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = CJK_EXTENDED_RE.exec(lines[i]);
    if (m) {
      throw new Error(`CJK character found in ${label} at line ${i + 1}, col ${m.index + 1}: ${lines[i].trim().slice(0, 140)}`);
    }
  }
}

function collectFilesAndCheckForbidden(stageRoot) {
  const files = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(stageRoot, full);
      assertNoCjk(rel, 'release path');
      if (FORBIDDEN_ANY_DEPTH_NAMES.has(entry.name)) {
        throw new Error(`Forbidden path found in release stage: ${rel}`);
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push({ full, rel });
      }
    }
  }

  for (const name of FORBIDDEN_TOP_LEVEL) {
    const p = path.join(stageRoot, name);
    if (fs.existsSync(p)) {
      throw new Error(`Forbidden path found in release stage: ${name}`);
    }
  }

  walk(stageRoot);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return files;
}

function verifyStaticBoundaries(stageRoot, repoRoot, { allowMissingReadmeEn }) {
  if (!fs.existsSync(stageRoot) || !fs.statSync(stageRoot).isDirectory()) {
    throw new Error(`Stage directory does not exist: ${stageRoot}`);
  }

  // 1. README.md parity with README_en.md
  const stageReadme = path.join(stageRoot, 'README.md');
  if (!fs.existsSync(stageReadme) || fs.statSync(stageReadme).size === 0) {
    throw new Error(`Missing or empty ${stageReadme}`);
  }
  const stageReadmeBuf = fs.readFileSync(stageReadme);
  const repoReadmeEn = path.join(repoRoot, 'README_en.md');
  if (fs.existsSync(repoReadmeEn)) {
    const repoReadmeEnBuf = fs.readFileSync(repoReadmeEn);
    if (Buffer.compare(stageReadmeBuf, repoReadmeEnBuf) !== 0) {
      throw new Error(`Stage README.md does not match ${repoReadmeEn} byte-for-byte.`);
    }
  } else if (!allowMissingReadmeEn) {
    throw new Error(
      `Repository README_en.md not found at ${repoReadmeEn}; cannot verify byte-exact README.md parity (pass --allow-missing-readme-en only for pre-README_en testing).`,
    );
  }

  // 2. LICENSE parity
  const stageLicense = path.join(stageRoot, 'LICENSE');
  const repoLicense = path.join(repoRoot, 'LICENSE');
  if (!fs.existsSync(stageLicense) || fs.statSync(stageLicense).size === 0) {
    throw new Error(`Missing or empty LICENSE in stage: ${stageLicense}`);
  }
  if (fs.existsSync(repoLicense) && Buffer.compare(fs.readFileSync(stageLicense), fs.readFileSync(repoLicense)) !== 0) {
    throw new Error('Stage LICENSE differs from repository LICENSE.');
  }

  // 3. Forbidden paths & extra .md files
  const files = collectFilesAndCheckForbidden(stageRoot);
  const extraMd = files.filter((f) => f.rel.endsWith('.md') && f.rel !== 'README.md');
  if (extraMd.length > 0) {
    throw new Error(`Unexpected Markdown files found in stage: ${extraMd.map((f) => f.rel).join(', ')}`);
  }

  // 4. Full extended CJK 0-hit scan across all non-binary files + JS syntax check
  const cjkHits = [];
  let jsChecked = 0;

  for (const { full, rel } of files) {
    if (rel.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
      jsChecked += 1;
    }

    const buf = fs.readFileSync(full);
    if (buf.includes(0)) continue; // skip binary files

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = CJK_EXTENDED_RE.exec(lines[i]);
      if (m) {
        cjkHits.push(`${rel}:${i + 1}:${m.index + 1}: ${lines[i].trim().slice(0, 140)}`);
      }
    }
  }

  if (cjkHits.length > 0) {
    const preview = cjkHits.slice(0, 30).join('\n');
    const suffix = cjkHits.length > 30 ? `\n... and ${cjkHits.length - 30} more hit(s)` : '';
    throw new Error(`Extended CJK scan found ${cjkHits.length} hit(s) in stage:\n${preview}${suffix}`);
  }

  // 5. Shell syntax check & deploy.sh proxy config check
  for (const shName of ['deploy.sh', 'upgrade.sh', 'uninstall.sh', 'tools/panel-cli.sh']) {
    const shPath = path.join(stageRoot, shName);
    const stat = fs.lstatSync(shPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
      throw new Error(`Missing or empty required script in stage: ${shName}`);
    }
    execFileSync('bash', ['-n', shPath], { stdio: 'pipe' });
  }
  const deploySource = fs.readFileSync(path.join(stageRoot, 'deploy.sh'), 'utf8');
  assert.match(deploySource, /Environment=PANEL_TRUST_PROXY=true/);
  assert.match(deploySource, /Environment=PANEL_HOST=127\.0\.0\.1/);
  assert.equal(deploySource.split('proxy_set_header X-Real-IP \\$remote_addr;').length - 1, 2);

  // 6. Verify HTML contracts (#login-username attributes, lang="en", no .language-control)
  const appShell = fs.readFileSync(path.join(stageRoot, 'public/layouts/app-shell.html'), 'utf8');
  const setupHtml = fs.readFileSync(path.join(stageRoot, 'public/setup.html'), 'utf8');
  const collabHtml = fs.readFileSync(path.join(stageRoot, 'public/collaboration.html'), 'utf8');

  assert.ok(appShell.includes('<html lang="en">'), 'app-shell.html must have <html lang="en">');
  assert.ok(setupHtml.includes('<html lang="en">'), 'setup.html must have <html lang="en">');
  for (const [name, html] of [['app-shell.html', appShell], ['setup.html', setupHtml], ['collaboration.html', collabHtml]]) {
    assert.ok(!html.includes('language-control') && !html.includes('panel-language-select'), `${name} still contains language-control`);
  }
  const loginInputMatch = /<input id="login-username"[^>]*>/.exec(appShell);
  assert.ok(loginInputMatch, '#login-username input missing in app-shell.html');
  for (const attr of ['lang="en"', 'inputmode="email"', 'pattern="[A-Za-z0-9]+"']) {
    assert.ok(loginInputMatch[0].includes(attr), `#login-username missing attribute ${attr}`);
  }

  return { totalFiles: files.length, jsChecked };
}

function resolveNodeModulesWithExcelJs(stageRoot, repoRoot) {
  const candidates = [];
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry) candidates.push(path.resolve(entry));
    }
  }
  candidates.push(path.join(repoRoot, 'node_modules'));
  candidates.push(path.join(stageRoot, 'node_modules'));

  for (const nm of candidates) {
    const excelPkg = path.join(nm, 'exceljs', 'package.json');
    if (fs.existsSync(excelPkg)) {
      return { nodeModulesDir: nm, exceljsEntry: path.join(nm, 'exceljs') };
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

class SmokeClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
    this.csrf = '';
  }

  async raw(reqPath, opts = {}) {
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    if (this.csrf && opts.method && opts.method !== 'GET') headers['X-CSRF-Token'] = this.csrf;
    const res = await fetch(`${this.baseUrl}${reqPath}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    let data;
    if (ct.includes('json')) {
      const rawText = await res.text();
      if (!opts.allowUserCjkEcho) {
        assertNoCjk(rawText, `JSON response ${opts.method || 'GET'} ${reqPath}`);
      }
      data = rawText ? JSON.parse(rawText) : {};
    } else if (ct.includes('text/') || ct.includes('html') || ct.includes('javascript') || ct.includes('css')) {
      data = await res.text();
      assertNoCjk(data, `Text response ${opts.method || 'GET'} ${reqPath}`);
    } else {
      data = Buffer.from(await res.arrayBuffer());
    }
    return { status: res.status, headers: res.headers, data };
  }

  api = async (reqPath, opts = {}) => {
    const r = await this.raw(reqPath, opts);
    if (r.status >= 400) {
      throw Object.assign(new Error(r.data?.error || `HTTP ${r.status}`), { status: r.status });
    }
    return r.data;
  };

  async expect(status, reqPath, opts = {}) {
    const r = await this.raw(reqPath, opts);
    assert.strictEqual(
      r.status,
      status,
      `${opts.method || 'GET'} ${reqPath}: expected HTTP ${status}, got ${r.status} (${typeof r.data === 'string' ? r.data.slice(0, 160) : JSON.stringify(r.data).slice(0, 160)})`,
    );
    return r.data;
  }
}

async function runSmokeTests(stageRoot, nodeModulesInfo) {
  const ExcelJS = require(nodeModulesInfo.exceljsEntry);
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-panel-release-smoke-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, ['server.js'], {
    cwd: stageRoot,
    env: {
      // Keep setup offline and isolate the smoke server from the caller's credentials and state.
      PATH: process.env.PATH,
      PANEL_ROOT_BOOTSTRAP_FILE: path.join(tmpStateDir, 'private', 'root-admin-bootstrap.txt'),
      NODE_PATH: nodeModulesInfo.nodeModulesDir,
      PANEL_STATE_DIR: tmpStateDir,
      PANEL_HOST: '127.0.0.1',
      PANEL_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d.toString('utf8'); });
  child.stderr.on('data', (d) => { serverLog += d.toString('utf8'); });

  let exitedEarly = false;
  let exitInfo = '';
  child.once('exit', (code, signal) => {
    exitedEarly = true;
    exitInfo = `code=${code}, signal=${signal}`;
  });

  const cleanup = async () => {
    if (!exitedEarly) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  };

  try {
    // Wait for server readiness
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (exitedEarly) {
        throw new Error(`Stage server exited early (${exitInfo}):\n${serverLog}`);
      }
      try {
        const res = await fetch(`${baseUrl}/api/setup/status`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) {
      throw new Error(`Stage server failed to become ready within timeout:\n${serverLog}`);
    }

    // Load stage login-crypto.js into VM
    const win = { isSecureContext: true };
    vm.runInNewContext(fs.readFileSync(path.join(stageRoot, 'public/login-crypto.js'), 'utf8'), {
      window: win,
      crypto: crypto.webcrypto,
      TextEncoder,
      Uint8Array,
      Uint32Array,
      DataView,
      atob,
      btoa,
    });
    const lc = win.loginCrypto;

    const anon = new SmokeClient(baseUrl);

    // 1. Setup page & pre-setup checks
    const setupHtml = await anon.expect(200, '/setup.html');
    assert.ok(setupHtml.includes('<html lang="en">'), '/setup.html must have <html lang="en">');
    assert.ok(!setupHtml.includes('language-control'), '/setup.html must not contain language-control');
    assert.ok(!setupHtml.includes('Bilingual UI'), '/setup.html must not contain Bilingual UI');
    assert.ok(setupHtml.includes('English Interface'), '/setup.html must mention English Interface');
    assert.match(setupHtml, /<input id="setup-admin-username"[^>]*pattern="\[A-Za-z0-9\]\+"/);
    assert.ok(setupHtml.includes('src="/username.js"'));
    await anon.expect(200, '/username.js');

    const setupStatus = await anon.expect(200, '/api/setup/status');
    assert.strictEqual(setupStatus.needsSetup, true);
    const notReadyErr = await anon.expect(503, '/api/me');
    assert.strictEqual(notReadyErr.error, 'Control panel setup is not complete. Please finish the setup wizard first.');

    const dbPath = path.join(tmpStateDir, 'shared', 'received-messages.sqlite');
    await anon.expect(200, '/api/setup/database', {
      method: 'POST',
      body: JSON.stringify({ dbPath }),
    });
    const bossPw = 'Release-Smoke-Boss-1!';
    const bossMat = await lc.makeLoginMaterial(bossPw);
    const invalidName = await anon.expect(400, '/api/setup/complete', {
      method: 'POST', body: JSON.stringify({ dbPath, username: 'boss.old', ...bossMat }),
    });
    assert.match(invalidName.error, /English letters or digits/);
    const missingCodeErr = await anon.expect(401, '/api/setup/complete', {
      method: 'POST',
      body: JSON.stringify({
        dbPath,
        username: 'boss1',
        loginSalt: bossMat.loginSalt,
        loginVerifier: bossMat.loginVerifier,
      }),
    });
    assert.strictEqual(missingCodeErr.error, 'Verification code is missing or expired. Please request a new code.');
    const sendCodeRes = await anon.expect(200, '/api/setup/code/send', {
      method: 'POST',
      body: '{}',
    });
    assert.strictEqual(sendCodeRes.ok, true);
    const codeMatch = /\[setup\] Verification code: ([A-Z2-9]{8})/.exec(serverLog);
    assert.ok(codeMatch, `Failed to capture setup verification code from server log:\n${serverLog}`);
    await anon.expect(201, '/api/setup/complete', {
      method: 'POST',
      body: JSON.stringify({
        dbPath,
        username: 'boss1',
        loginSalt: bossMat.loginSalt,
        loginVerifier: bossMat.loginVerifier,
        setupCode: codeMatch[1],
      }),
    });

    // 2. Login page & #login-username attributes + invalid username English error
    const loginHtml = await anon.expect(200, '/');
    assert.ok(loginHtml.includes('<html lang="en">'), '/ HTML must have <html lang="en">');
    assert.ok(!loginHtml.includes('language-control'), '/ HTML must not contain language-control');
    const loginInput = /<input id="login-username"[^>]*>/.exec(loginHtml);
    assert.ok(loginInput, '#login-username missing in / response');
    for (const attr of ['lang="en"', 'inputmode="email"', 'pattern="[A-Za-z0-9]+"']) {
      assert.ok(loginInput[0].includes(attr), `#login-username missing ${attr} in / response`);
    }

    // Verify public/i18n.js stub + public/app.js invalid username message & regex
    const stageI18nSrc = fs.readFileSync(path.join(stageRoot, 'public/i18n.js'), 'utf8');
    const stageAppSrc = fs.readFileSync(path.join(stageRoot, 'public/app.js'), 'utf8');
    assertNoCjk(stageI18nSrc, 'stage public/i18n.js');
    assert.ok(
      stageAppSrc.includes("Username may only contain English letters and numbers."),
      'stage public/app.js missing English invalid username error',
    );
    const i18nWin = { document: { documentElement: { lang: '' } } };
    vm.runInNewContext(stageI18nSrc, { window: i18nWin, document: i18nWin.document });
    assert.strictEqual(i18nWin.panelI18n.getLocale(), 'en');
    assert.strictEqual(
      i18nWin.panelI18n.text('Username may only contain English letters and numbers.'),
      'Username may only contain English letters and numbers.',
    );

    // Verify Option 3c fullwidth punctuation split regex in stage public/app.js
    const splitMatch = /split\((\/\[\\s,\\uff0c;\\uff1b\]\+\/)\)/.exec(stageAppSrc);
    assert.ok(splitMatch, 'stage public/app.js missing ASCII-escaped fullwidth delimiter regex');
    const splitRegex = vm.runInNewContext(splitMatch[1]);
    assert.deepStrictEqual(Array.from('111，222；333,444 555'.split(splitRegex)), ['111', '222', '333', '444', '555']);

    // Verify server-side auth error responses are pure English
    const emptyUserErr = await anon.expect(400, '/api/auth/challenge', {
      method: 'POST',
      body: JSON.stringify({ username: '' }),
    });
    assert.strictEqual(emptyUserErr.error, 'Please enter your username.');
    const badLoginErr = await anon.expect(401, '/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'boss1', password: 'wrong' }),
    });
    assert.strictEqual(badLoginErr.error, 'Incorrect username or password.');

    // 3. Login & Accounts / Config / Routing API checks
    const boss = new SmokeClient(baseUrl);
    const bossLogin = await lc.performLogin('boss1', bossPw, boss.api);
    boss.csrf = bossLogin.csrf;
    assert.strictEqual(bossLogin.user.role, 'founder');

    async function createUser(actor, username, role, pw, supervisorUsername = null) {
      const m = await lc.makeLoginMaterial(pw);
      return actor.expect(201, '/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username,
          role,
          supervisorUsername,
          loginSalt: m.loginSalt,
          loginVerifier: m.loginVerifier,
        }),
      });
    }
    async function completeFirstLoginPasswordChange(client, username, tempPw, nextPw) {
      const loginData = await lc.performLogin(username, tempPw, client.api);
      client.csrf = loginData.csrf;
      assert.strictEqual(loginData.user.mustChangePassword, true);
      const blocked = await client.expect(403, '/api/routing');
      assert.strictEqual(blocked.code, 'must_change_password');
      const [proof, salts] = await Promise.all([
        lc.provePassword(username, tempPw, client.api),
        client.api('/api/password-history/salts'),
      ]);
      const mat = await lc.makeLoginMaterial(nextPw);
      const prior = await lc.derivePriorVerifiers(nextPw, salts.salts, salts.iterations);
      const changed = await client.expect(200, '/api/change-password', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: proof.challengeId,
          proof: proof.proof,
          newLoginSalt: mat.loginSalt,
          newLoginVerifier: mat.loginVerifier,
          priorVerifiersCheck: prior,
        }),
      });
      client.csrf = changed.csrf;
      assert.strictEqual(changed.user.mustChangePassword, false);
      return changed;
    }

    // Only one Founder account may exist globally
    const secondFounderMat = await lc.makeLoginMaterial('Second-Founder-Pw-1!');
    await boss.expect(409, '/api/users', {
      method: 'POST',
      body: JSON.stringify({
        username: 'boss2',
        role: 'founder',
        loginSalt: secondFounderMat.loginSalt,
        loginVerifier: secondFounderMat.loginVerifier,
      }),
    });

    await createUser(boss, 'mid1', 'manager', 'Manager-User-Pw-1!');
    await createUser(boss, 'mgr1', 'operator', 'Operator-Temp-Pw-1!', 'mid1');
    await createUser(boss, 'mgr2', 'operator', 'Operator-Temp-Pw-2!', 'mid1');

    const mgr1 = new SmokeClient(baseUrl);
    await completeFirstLoginPasswordChange(mgr1, 'mgr1', 'Operator-Temp-Pw-1!', 'Operator-Final-Pw-1!');
    const mgr2 = new SmokeClient(baseUrl);
    await completeFirstLoginPasswordChange(mgr2, 'mgr2', 'Operator-Temp-Pw-2!', 'Operator-Final-Pw-2!');

    await mgr1.expect(403, '/api/users');

    const createHtml = await boss.expect(200, '/collaboration.html');
    assert.match(createHtml, /<input id="new-username"[^>]*pattern="\[A-Za-z0-9\]\+"/);
    for (const username of ['a.b', 'a_b', 'a@b', 'a-b', 'RoOt']) {
      const error = await boss.expect(400, '/api/users', {
        method: 'POST', body: JSON.stringify({ username, role: 'operator', ...bossMat }),
      });
      assert.strictEqual(error.error, invalidName.error);
    }
    const settings = await boss.expect(200, '/servers.html');
    assert.ok(settings.includes('id="receipt-debug"') && settings.includes('Debugging mode'));
    const routingHtml = await boss.expect(200, '/routing.html');
    assert.ok(routingHtml.includes('id="resend-confirmation"') && routingHtml.includes('src="/routing-inbox.js"'));
    assert.ok(routingHtml.includes('Unrouted messages'));
    assert.strictEqual((await boss.expect(200, '/api/config')).receiptDebug, false);
    const debug = { method: 'POST', body: JSON.stringify({ enabled: true }) };
    await mgr1.expect(403, '/api/receipt-debug', debug);
    await mgr1.expect(403, '/api/routing/notices?details=1');
    await boss.expect(400, '/api/receipt-debug', { method: 'POST', body: '{"enabled":"false"}' });
    assert.strictEqual((await boss.expect(200, '/api/receipt-debug', debug)).enabled, true);
    assert.strictEqual((await boss.expect(200, '/api/routing/notices')).count, 0);

    await boss.expect(200, '/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        servers: [{ guildId: '333333333333333333', name: 'Smoke Guild', channelIds: ['444444444444444444'], threadIds: [] }],
        receiptDebug: false,
        webhookTargets: [
          { id: 'wh-mgr1', name: 'mgr1-Main', url: 'https://hook.eu1.make.com/smoke1', enabled: true },
          { id: 'wh-mgr2', name: 'mgr2-Main', url: 'https://hook.eu1.make.com/smoke2', enabled: true },
        ],
      }),
    });

    const saved = await boss.expect(200, '/api/config');
    assert.strictEqual(saved.receiptDebug, true, 'Saving channels must preserve the explicit debug choice');
    assert.strictEqual(saved.dryRun, true);
    await boss.expect(200, '/api/receipt-debug', { method: 'POST', body: '{"enabled":false}' });
    const conflictUid = '111111111111111111';
    await mgr1.expect(201, '/api/routing/entries', {
      method: 'POST',
      body: JSON.stringify({ userId: conflictUid, volunteerName: 'Vol One' }),
    });
    const conflictRes = await mgr2.expect(201, '/api/routing/entries', {
      method: 'POST',
      body: JSON.stringify({ userId: conflictUid, volunteerName: 'Vol One' }),
    });
    assert.strictEqual(conflictRes.conflict, true);
    assert.strictEqual(
      conflictRes.conflictReason,
      'This UserID appears on two Operators’ rosters and requires confirmation of ownership.',
    );

    // 4. Parameterless GET /api/routing/template.xlsx returns pure English 'Volunteer Roster'
    const tplRes = await boss.raw('/api/routing/template.xlsx');
    assert.strictEqual(tplRes.status, 200);
    assert.ok(Buffer.isBuffer(tplRes.data) && tplRes.data.length > 0);
    const tplWb = new ExcelJS.Workbook();
    await tplWb.xlsx.load(tplRes.data);
    const tplSheet = tplWb.worksheets[0];
    assert.ok(tplSheet, 'Template workbook missing worksheet');
    assert.strictEqual(tplSheet.name, 'Volunteer Roster');
    const tplHeaders = tplSheet.getRow(1).values.slice(1).map((v) => String(v || ''));
    assert.deepStrictEqual(tplHeaders, [
      'UserID',
      'Volunteer Name',
      'Operator',
      'Make Target ID (Optional)',
      'Note (Optional)',
    ]);
    tplSheet.eachRow((row) => {
      for (const cellVal of row.values) {
        if (cellVal != null) assertNoCjk(String(cellVal), 'template.xlsx cell');
      }
    });

    // 5. Option 3c verification: import .xlsx with Chinese headers & fullwidth parens
    const cnWb = new ExcelJS.Workbook();
    const cnSheet = cnWb.addWorksheet('Roster');
    cnSheet.addRow(['志愿者姓名', 'UserID', '负责管理者', 'Make目标ID（可选）', '备注']);
    cnSheet.addRow(['Smoke Volunteer CN', '444444444444444444', 'mgr1', 'wh-mgr1', 'Note ASCII']);
    const cnBuf = Buffer.from(await cnWb.xlsx.writeBuffer());

    const preview = await boss.expect(200, '/api/routing/import/preview', {
      method: 'POST',
      allowUserCjkEcho: true,
      body: JSON.stringify({
        filename: 'cn-headers.xlsx',
        base64: cnBuf.toString('base64'),
        defaultManager: 'mgr1',
      }),
    });
    assert.deepStrictEqual(preview.mapping, {
      volunteerName: 0,
      userId: 1,
      manager: 2,
      middle: -1,
      webhookTargetId: 3,
      note: 4,
    });
    assert.strictEqual(preview.summary.matched, 1);
    assertNoCjk(JSON.stringify({ summary: preview.summary, rows: preview.rows }), 'preview system fields');

    const directImport = await boss.expect(200, '/api/routing/import', {
      method: 'POST',
      body: JSON.stringify({
        filename: 'cn-headers.xlsx',
        base64: cnBuf.toString('base64'),
        defaultManager: 'mgr1',
      }),
    });
    assert.strictEqual(directImport.imported, 1);

    const routingList = await boss.expect(200, '/api/routing');
    assert.ok(Array.isArray(routingList.resolvedMessages));
    assert.ok(!JSON.stringify(routingList).includes('hook.eu1.make.com'));
    await boss.expect(400, '/api/routing/resolve', {
      method: 'POST', body: JSON.stringify({ userId: conflictUid, targetManager: 'mgr1', messageIds: [] }),
    });
    const importedRow = routingList.routes.find((r) => r.userId === '444444444444444444');
    assert.ok(importedRow, 'Imported row with Chinese headers missing in /api/routing');
    assert.strictEqual(importedRow.managerUsername, 'mgr1');
    assert.strictEqual(importedRow.webhookTargetId, 'wh-mgr1');

    // Verify UserID-bound password survives self-rename
    const renamed = await mgr2.expect(200, '/api/me/username', {
      method: 'POST',
      body: JSON.stringify({ username: 'mgr2renamed' }),
    });
    assert.strictEqual(renamed.user.username, 'mgr2renamed');
    const mgr2AfterRename = new SmokeClient(baseUrl);
    const relogin = await lc.performLogin('mgr2renamed', 'Operator-Final-Pw-2!', mgr2AfterRename.api);
    assert.strictEqual(relogin.user.id, renamed.user.id);

    // Verify static assets from stage also have 0 CJK
    for (const assetPath of ['/style.css', '/app.js', '/setup.js', '/i18n.js', '/login-crypto.js', '/username.js', '/routing-inbox.js']) {
      await anon.expect(200, assetPath);
    }
  } finally {
    await cleanup();
  }
}

async function main() {
  const { stageRoot, repoRoot, skipSmoke, requireSmoke, allowMissingReadmeEn } = parseArgs(process.argv.slice(2));
  const staticSummary = verifyStaticBoundaries(stageRoot, repoRoot, { allowMissingReadmeEn });
  console.log(
    `[verify-release-clean] Static checks PASSED (${staticSummary.totalFiles} files scanned, 0 CJK hits, ${staticSummary.jsChecked} JS files syntax-checked, shell & boundary checks OK)`,
  );

  if (skipSmoke) {
    console.log('[verify-release-clean] Runtime smoke tests skipped (--skip-smoke).');
    return;
  }

  const nodeModulesInfo = resolveNodeModulesWithExcelJs(stageRoot, repoRoot);
  if (!nodeModulesInfo) {
    throw new Error(
      `Cannot run stage runtime smoke tests because 'exceljs' was not found in NODE_PATH (${process.env.NODE_PATH || 'unset'}), ${path.join(repoRoot, 'node_modules')}, or ${path.join(stageRoot, 'node_modules')}. Run 'npm ci' or provide NODE_PATH, or pass --skip-smoke for static-only verification.`,
    );
  }
  if (requireSmoke) {
    console.log(`[verify-release-clean] Using node_modules at ${nodeModulesInfo.nodeModulesDir}`);
  }

  await runSmokeTests(stageRoot, nodeModulesInfo);
  console.log('[verify-release-clean] Runtime smoke tests PASSED (Setup, Login, #login-username, Accounts/Config/Routing, English template.xlsx, Option 3c CN-header .xlsx import, 0 CJK responses).');
}

main().catch((err) => {
  console.error(`[verify-release-clean] ERROR: ${err.stack || err.message}`);
  process.exit(1);
});
