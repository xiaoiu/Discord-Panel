#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  CJK_EXTENDED_RE,
  I18N_STUB_CONTENT,
  HTML_FILE_RULES,
  CSS_COMMENT_RULES,
  JS_COMMENT_RULES,
  JS_UNICODE_ESCAPE_RULES,
  JS_TOKEN_RULES,
} = require('./release-translations');

const EXPR_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'await', 'yield', 'else', 'do', 'of',
]);
const COND_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const EXPR_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=', '=>', '~', '!',
  '&', '|', '^', '&&', '||', '??', '<', '<=', '>', '>=', '==', '!=', '===', '!==',
  '+', '-', '*', '/', '%', '**', '<<', '>>', '>>>', '...',
]);

function parseArgs(argv) {
  let stageRoot = null;
  let repoRoot = path.resolve(__dirname, '..');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root') {
      repoRoot = path.resolve(argv[++i] || '');
    } else if (arg.startsWith('--repo-root=')) {
      repoRoot = path.resolve(arg.slice('--repo-root='.length));
    } else if (!arg.startsWith('-') && !stageRoot) {
      stageRoot = path.resolve(arg);
    } else {
      throw new Error(`Unknown or unexpected argument: ${arg}`);
    }
  }
  if (!stageRoot) {
    throw new Error('Usage: node scripts/build-english-release.js <stage_root> [--repo-root <repo_root>]');
  }
  return { stageRoot, repoRoot };
}

function assertSafeStageRoot(stageRoot, repoRoot) {
  if (!fs.existsSync(stageRoot) || !fs.statSync(stageRoot).isDirectory()) {
    throw new Error(`Stage directory does not exist: ${stageRoot}`);
  }
  const rel = path.relative(repoRoot, stageRoot);
  if (rel === '') {
    throw new Error(`Refusing to mutate repository root directly: ${stageRoot}`);
  }
  const forbiddenTargets = ['bot', 'lib', 'routes', 'public', 'tools', 'scripts', 'tests', 'docs'];
  const firstSegment = rel.split(path.sep)[0];
  if (!rel.startsWith('..') && forbiddenTargets.includes(firstSegment)) {
    throw new Error(`Refusing to mutate source tree directory: ${stageRoot}`);
  }
}

function tokenizeJS(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  const modeStack = [{ type: 'code' }];
  const parenCondStack = [];
  let lastMeaningful = null;
  let prevWasDot = false;

  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);

  function canStartRegex() {
    if (!lastMeaningful) return true;
    const t = lastMeaningful;
    if (t.type === 'TemplateExprOpen') return true;
    if (t.type === 'Punctuator' && EXPR_PUNCT.has(t.raw)) return true;
    if (t.type === 'BraceClose') return true;
    if (t.type === 'ParenClose' && t.isCondition) return true;
    if (t.type === 'Keyword' && EXPR_KEYWORDS.has(t.raw)) return true;
    return false;
  }

  while (i < n) {
    const top = modeStack[modeStack.length - 1];
    if (top.type === 'template') {
      const start = i;
      while (i < n) {
        const ch = src[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '`') {
          if (i > start) tokens.push({ type: 'TemplateQuasi', start, end: i, raw: src.slice(start, i) });
          tokens.push({ type: 'TemplateEnd', start: i, end: i + 1, raw: '`' });
          i += 1;
          modeStack.pop();
          lastMeaningful = { type: 'TemplateEnd', raw: '`' };
          prevWasDot = false;
          break;
        }
        if (ch === '$' && src[i + 1] === '{') {
          if (i > start) tokens.push({ type: 'TemplateQuasi', start, end: i, raw: src.slice(start, i) });
          tokens.push({ type: 'TemplateExprOpen', start: i, end: i + 2, raw: '${' });
          i += 2;
          modeStack.push({ type: 'templateExpr', braceDepth: 1 });
          lastMeaningful = { type: 'TemplateExprOpen', raw: '${' };
          prevWasDot = false;
          break;
        }
        i += 1;
      }
      if (i >= n && modeStack[modeStack.length - 1]?.type === 'template' && i > start) {
        tokens.push({ type: 'TemplateQuasi', start, end: i, raw: src.slice(start, i) });
      }
      continue;
    }

    const ch = src[i];
    if (/\s/.test(ch)) {
      const start = i;
      while (i < n && /\s/.test(src[i])) i += 1;
      tokens.push({ type: 'Whitespace', start, end: i, raw: src.slice(start, i) });
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i += 1;
      tokens.push({ type: 'Comment', kind: 'line', start, end: i, raw: src.slice(start, i) });
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      tokens.push({ type: 'Comment', kind: 'block', start, end: i, raw: src.slice(start, i) });
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i += 1; break; }
        i += 1;
      }
      const raw = src.slice(start, i);
      const tok = { type: 'StringLiteral', quote, start, end: i, raw, value: raw.slice(1, -1) };
      tokens.push(tok);
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (ch === '`') {
      tokens.push({ type: 'TemplateStart', start: i, end: i + 1, raw: '`' });
      i += 1;
      modeStack.push({ type: 'template' });
      prevWasDot = false;
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[' && !inClass) { inClass = true; i += 1; continue; }
        if (c === ']' && inClass) { inClass = false; i += 1; continue; }
        if (c === '/' && !inClass) { i += 1; break; }
        i += 1;
      }
      while (i < n && /[a-zA-Z]/.test(src[i])) i += 1;
      const tok = { type: 'RegExpLiteral', start, end: i, raw: src.slice(start, i) };
      tokens.push(tok);
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (ch === '{') {
      if (top.type === 'templateExpr') top.braceDepth += 1;
      const tok = { type: 'Punctuator', start: i, end: i + 1, raw: '{' };
      tokens.push(tok);
      i += 1;
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (ch === '}') {
      if (top.type === 'templateExpr') {
        top.braceDepth -= 1;
        if (top.braceDepth === 0) {
          tokens.push({ type: 'TemplateExprClose', start: i, end: i + 1, raw: '}' });
          i += 1;
          modeStack.pop();
          prevWasDot = false;
          continue;
        }
      }
      const tok = { type: 'BraceClose', start: i, end: i + 1, raw: '}' };
      tokens.push(tok);
      i += 1;
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (ch === '(') {
      const isCond = Boolean(lastMeaningful && lastMeaningful.type === 'Keyword' && COND_KEYWORDS.has(lastMeaningful.raw));
      parenCondStack.push(isCond);
      const tok = { type: 'Punctuator', start: i, end: i + 1, raw: '(' };
      tokens.push(tok);
      i += 1;
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (ch === ')') {
      const isCond = parenCondStack.length ? parenCondStack.pop() : false;
      const tok = { type: 'ParenClose', start: i, end: i + 1, raw: ')', isCondition: isCond };
      tokens.push(tok);
      i += 1;
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPart(src[i])) i += 1;
      const raw = src.slice(start, i);
      const isKw = !prevWasDot && (EXPR_KEYWORDS.has(raw) || COND_KEYWORDS.has(raw));
      const tok = { type: isKw ? 'Keyword' : 'Identifier', start, end: i, raw };
      tokens.push(tok);
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9a-zA-Z_.]/.test(src[i])) i += 1;
      const tok = { type: 'Number', start, end: i, raw: src.slice(start, i) };
      tokens.push(tok);
      lastMeaningful = tok;
      prevWasDot = false;
      continue;
    }
    const three = src.slice(i, i + 3);
    const four = src.slice(i, i + 4);
    let p = ch;
    if (four === '>>>=') p = four;
    else if (['===', '!==', '>>>', '<<=', '>>=', '**=', '&&=', '||=', '??=', '...'].includes(three)) p = three;
    else {
      const two = src.slice(i, i + 2);
      if (['=>', '++', '--', '&&', '||', '??', '==', '!=', '<=', '>=', '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '?.'].includes(two)) p = two;
    }
    const tok = { type: 'Punctuator', start: i, end: i + p.length, raw: p };
    tokens.push(tok);
    i += p.length;
    lastMeaningful = tok;
    prevWasDot = (p === '.' || p === '?.');
  }
  return tokens;
}

function tokenizeCSS(src) {
  const tokens = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      tokens.push({ type: 'Comment', start, end: i, raw: src.slice(start, i) });
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i += 1; break; }
        i += 1;
      }
      tokens.push({ type: 'StringLiteral', start, end: i, raw: src.slice(start, i) });
      continue;
    }
    const start = i;
    while (i < n) {
      if (src[i] === '/' && src[i + 1] === '*') break;
      if (src[i] === '\'' || src[i] === '"') break;
      i += 1;
    }
    tokens.push({ type: 'Other', start, end: i, raw: src.slice(start, i) });
  }
  return tokens;
}

function toAsciiUnicodeEscapes(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code > 0x7f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += str[i];
    }
  }
  return out;
}

function escapeForQuote(body, quote) {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === quote && (i === 0 || body[i - 1] !== '\\')) {
      out += `\\${quote}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function applyHtmlRules(stageRoot) {
  for (const [relPath, rules] of Object.entries(HTML_FILE_RULES)) {
    const absPath = path.join(stageRoot, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Expected HTML file missing in stage: ${relPath}`);
    }
    const orig = fs.readFileSync(absPath, 'utf8');
    const usesCrlf = orig.includes('\r\n');
    let content = usesCrlf ? orig.replace(/\r\n/g, '\n') : orig;

    for (const rule of rules) {
      let actualCount = 0;
      if (rule.pattern) {
        const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`);
        content = content.replace(re, () => {
          actualCount += 1;
          return rule.replace;
        });
      } else {
        const parts = content.split(rule.search);
        actualCount = parts.length - 1;
        content = parts.join(rule.replace);
      }
      if (actualCount !== rule.expectedCount) {
        throw new Error(
          `[HTML] Expected-count mismatch in ${relPath} (rule "${rule.id}"): expected ${rule.expectedCount}, matched ${actualCount}`,
        );
      }
    }

    const finalContent = usesCrlf ? content.replace(/\n/g, '\r\n') : content;
    fs.writeFileSync(absPath, finalContent, 'utf8');
  }
}

function applyCssCommentRules(stageRoot) {
  for (const [relPath, rules] of Object.entries(CSS_COMMENT_RULES)) {
    const absPath = path.join(stageRoot, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Expected CSS file missing in stage: ${relPath}`);
    }
    const orig = fs.readFileSync(absPath, 'utf8');
    const tokens = tokenizeCSS(orig);
    if (tokens.map((t) => t.raw).join('') !== orig) {
      throw new Error(`CSS tokenizer round-trip mismatch in ${relPath}`);
    }

    for (const rule of rules) {
      let actualCount = 0;
      for (const tok of tokens) {
        if (tok.type !== 'Comment') continue;
        const normalized = tok.raw.replace(/\r\n/g, '\n');
        if (rule.pattern) {
          if (rule.pattern.test(normalized)) {
            actualCount += 1;
            tok.raw = normalized.replace(rule.pattern, rule.replace);
          }
        } else if (normalized === rule.search) {
          actualCount += 1;
          tok.raw = rule.replace;
        }
      }
      if (actualCount !== rule.expectedCount) {
        throw new Error(
          `[CSS] Expected-count mismatch in ${relPath} (rule "${rule.id}"): expected ${rule.expectedCount}, matched ${actualCount}`,
        );
      }
    }

    fs.writeFileSync(absPath, tokens.map((t) => t.raw).join(''), 'utf8');
  }
}

function applyJsRules(stageRoot) {
  const jsFiles = new Set([
    ...Object.keys(JS_COMMENT_RULES),
    ...Object.keys(JS_UNICODE_ESCAPE_RULES),
    ...Object.keys(JS_TOKEN_RULES),
  ]);

  for (const relPath of jsFiles) {
    const absPath = path.join(stageRoot, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Expected JS file missing in stage: ${relPath}`);
    }
    let src = fs.readFileSync(absPath, 'utf8');
    const tokens = tokenizeJS(src);
    if (tokens.map((t) => t.raw).join('') !== src) {
      throw new Error(`JS tokenizer round-trip mismatch in ${relPath}`);
    }

    // Step 1: Lexical Comment rules
    for (const rule of JS_COMMENT_RULES[relPath] || []) {
      let actualCount = 0;
      for (const tok of tokens) {
        if (tok.type !== 'Comment') continue;
        if (tok.raw === rule.search) {
          actualCount += 1;
          tok.raw = rule.replace;
        }
      }
      if (actualCount !== rule.expectedCount) {
        throw new Error(
          `[JS Comment] Expected-count mismatch in ${relPath} (rule "${rule.id}"): expected ${rule.expectedCount}, matched ${actualCount}`,
        );
      }
    }

    // Step 2: Decision 3.1 Option 3c — ASCII \uXXXX Unicode escape conversion
    for (const rule of JS_UNICODE_ESCAPE_RULES[relPath] || []) {
      let actualCount = 0;
      for (const tok of tokens) {
        if (!rule.tokenTypes.includes(tok.type)) continue;
        if (rule.hasCjk && !CJK_EXTENDED_RE.test(tok.raw)) continue;
        if (rule.values && !(tok.type === 'StringLiteral' && rule.values.includes(tok.value))) continue;
        if (rule.search && tok.raw !== rule.search) continue;

        const before = src.slice(Math.max(0, tok.start - 120), tok.start);
        if (rule.contextBeforeNot && rule.contextBeforeNot.test(before)) continue;
        if (rule.contextBeforeAny && !rule.contextBeforeAny.some((re) => re.test(before))) continue;

        actualCount += 1;
        tok.raw = toAsciiUnicodeEscapes(tok.raw);
        if (tok.type === 'StringLiteral') {
          tok.value = tok.raw.slice(1, -1);
        }
      }
      if (actualCount !== rule.expectedCount) {
        throw new Error(
          `[JS UnicodeEscape] Expected-count mismatch in ${relPath} (rule "${rule.id}"): expected ${rule.expectedCount}, matched ${actualCount}`,
        );
      }
    }

    // Step 3: Lexical StringLiteral / TemplateQuasi deterministic replacements
    for (const rule of JS_TOKEN_RULES[relPath] || []) {
      let actualCount = 0;
      for (const tok of tokens) {
        if (!rule.tokenTypes.includes(tok.type)) continue;
        const candidate = tok.type === 'StringLiteral' ? tok.value : tok.raw;
        if (candidate !== rule.search) continue;

        if (rule.contextBefore) {
          const before = src.slice(Math.max(0, tok.start - 120), tok.start);
          if (!rule.contextBefore.test(before)) continue;
        }
        if (rule.contextAfter) {
          const after = src.slice(tok.end, Math.min(src.length, tok.end + 120));
          if (!rule.contextAfter.test(after)) continue;
        }

        actualCount += 1;
        if (tok.type === 'StringLiteral') {
          const body = escapeForQuote(rule.replace, tok.quote);
          tok.value = body;
          tok.raw = `${tok.quote}${body}${tok.quote}`;
        } else {
          tok.raw = rule.replace;
        }
      }
      if (actualCount !== rule.expectedCount) {
        throw new Error(
          `[JS Token] Expected-count mismatch in ${relPath} (rule "${rule.id}"): expected ${rule.expectedCount}, matched ${actualCount}`,
        );
      }
    }

    src = tokens.map((t) => t.raw).join('');
    fs.writeFileSync(absPath, src, 'utf8');
  }
}

function syncReadmeAndI18nStub(stageRoot, repoRoot) {
  const repoReadmeEn = path.join(repoRoot, 'README_en.md');
  const stageReadme = path.join(stageRoot, 'README.md');
  const stageReadmeEn = path.join(stageRoot, 'README_en.md');

  if (fs.existsSync(repoReadmeEn)) {
    const enContent = fs.readFileSync(repoReadmeEn);
    if (enContent.length === 0) {
      throw new Error(`Repository README_en.md is empty: ${repoReadmeEn}`);
    }
    fs.writeFileSync(stageReadme, enContent);
  } else if (!fs.existsSync(stageReadme) || CJK_EXTENDED_RE.test(fs.readFileSync(stageReadme, 'utf8'))) {
    throw new Error(`Missing repository README_en.md (${repoReadmeEn}) and stage README.md is missing or still contains CJK.`);
  }

  if (fs.existsSync(stageReadmeEn)) {
    fs.unlinkSync(stageReadmeEn);
  }

  const stageI18n = path.join(stageRoot, 'public', 'i18n.js');
  if (!fs.existsSync(stageI18n)) {
    throw new Error(`Expected public/i18n.js missing in stage: ${stageI18n}`);
  }
  fs.writeFileSync(stageI18n, I18N_STUB_CONTENT, 'utf8');
}

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function runSelfChecks(stageRoot) {
  // 1. Assert preserved #login-username attributes and removal of .language-control
  const appShellPath = path.join(stageRoot, 'public', 'layouts', 'app-shell.html');
  const appShell = fs.readFileSync(appShellPath, 'utf8');
  if (!appShell.includes('<html lang="en">')) {
    throw new Error('Self-check failed: app-shell.html does not have <html lang="en">');
  }
  if (appShell.includes('language-control') || appShell.includes('panel-language-select')) {
    throw new Error('Self-check failed: language-control still present in app-shell.html');
  }
  const loginInputMatch = /<input id="login-username"[^>]*>/.exec(appShell);
  if (!loginInputMatch) {
    throw new Error('Self-check failed: #login-username input missing in app-shell.html');
  }
  for (const requiredAttr of ['lang="en"', 'inputmode="email"', 'pattern="[A-Za-z0-9]+"']) {
    if (!loginInputMatch[0].includes(requiredAttr)) {
      throw new Error(`Self-check failed: #login-username lost attribute ${requiredAttr}`);
    }
  }

  // 2. Syntax check all .js files in stage + full CJK 0-hit scan
  const files = listFilesRecursive(stageRoot);
  const cjkHits = [];
  let checkedJs = 0;

  for (const file of files) {
    if (file.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
      checkedJs += 1;
    }
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const m = CJK_EXTENDED_RE.exec(lines[idx]);
      if (m) {
        cjkHits.push(`${path.relative(stageRoot, file)}:${idx + 1}: ${lines[idx].trim().slice(0, 120)}`);
        if (cjkHits.length >= 20) break;
      }
    }
    if (cjkHits.length >= 20) break;
  }

  if (cjkHits.length > 0) {
    throw new Error(`Self-check failed: residual CJK characters found in stage:\n${cjkHits.join('\n')}`);
  }

  return { checkedJs, totalFiles: files.length };
}

function main() {
  const { stageRoot, repoRoot } = parseArgs(process.argv.slice(2));
  assertSafeStageRoot(stageRoot, repoRoot);

  syncReadmeAndI18nStub(stageRoot, repoRoot);
  applyHtmlRules(stageRoot);
  applyCssCommentRules(stageRoot);
  applyJsRules(stageRoot);

  const summary = runSelfChecks(stageRoot);
  console.log(
    `[build-english-release] OK: converted stage at ${stageRoot} (${summary.totalFiles} files scanned, ${summary.checkedJs} JS syntax-checked, 0 CJK hits)`,
  );
}

try {
  main();
} catch (err) {
  console.error(`[build-english-release] ERROR: ${err.message}`);
  process.exit(1);
}
