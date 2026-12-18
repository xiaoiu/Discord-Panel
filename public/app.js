'use strict';
const PAGE_ROUTES = Object.freeze({ overview: '/', history: '/history.html', configuration: '/servers.html', webhooks: '/webhooks.html', routing: '/routing.html', accounts: '/accounts.html', collaboration: '/collaboration.html', audit: '/audit.html' });
const SESSION_THEME_KEY = 'discordPanelSessionTheme';
const SESSION_THEME_NOTIFIED_KEY = 'discordPanelThemeNotified';
function syncThemeMeta(dark, persistSession = false) {
  if (persistSession) {
    try { sessionStorage.setItem(SESSION_THEME_KEY, dark ? 'dark' : 'light'); } catch { /* ignore */ }
  }
  const label = dark ? '切换到浅色模式' : '切换到深色模式';
  const title = dark ? '点击 Discord 图标切换到浅色模式' : '点击 Discord 图标切换到深色模式';
  document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
    button.setAttribute('aria-label', label);
    button.setAttribute('title', title);
    button.setAttribute('aria-pressed', String(dark));
  });
}
function applyTheme(theme, persistSession = false) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  syncThemeMeta(dark, persistSession);
}
const TOAST_SOURCE = Object.freeze({
  routing: '来自志愿者路由',
  accounts: '来自面板账户',
  servers: '来自服务器与频道',
  webhooks: '来自 Make Webhook',
  security: '来自安全模式',
  password: '来自账户与密码',
  overview: '来自运行总览',
  history: '来自消息历史',
  audit: '来自操作记录',
  theme: '来自外观主题',
});
function defaultToastSource() {
  const page = document.body?.dataset?.page || 'overview';
  if (page === 'routing') return TOAST_SOURCE.routing;
  if (page === 'accounts') return TOAST_SOURCE.accounts;
  if (page === 'configuration') return TOAST_SOURCE.servers;
  if (page === 'webhooks') return TOAST_SOURCE.webhooks;
  if (page === 'collaboration') return TOAST_SOURCE.password;
  if (page === 'history') return TOAST_SOURCE.history;
  if (page === 'audit') return TOAST_SOURCE.audit;
  return TOAST_SOURCE.overview;
}
function notifyThemeChange(dark) {
  showToast(
    dark ? '已切换到深色模式，可通过点击左上角 Discord 图标切换' : '已切换到浅色模式，可通过点击左上角 Discord 图标切换',
    { title: TOAST_SOURCE.theme, type: 'info' },
  );
}
let themeTransitionBusy = false;
let pendingSystemTheme = null;
const THEME_TRANSITION_MS = 560;
const themeTransitionPoint = (button) => {
  const rect = button?.getBoundingClientRect?.();
  const x = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
  const y = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
  const radius = Math.ceil(Math.max(
    Math.hypot(x, y), Math.hypot(window.innerWidth - x, y),
    Math.hypot(x, window.innerHeight - y), Math.hypot(window.innerWidth - x, window.innerHeight - y),
  ));
  return { x, y, radius };
};
const setThemeTransitionVars = ({ x, y, radius }, color) => {
  const root = document.documentElement;
  root.style.setProperty('--theme-transition-x', `${x}px`);
  root.style.setProperty('--theme-transition-y', `${y}px`);
  root.style.setProperty('--theme-transition-radius', `${radius}px`);
  root.style.setProperty('--theme-transition-color', color);
};
const transitionToTheme = (next, { button = null, persistSession = false, notify = true } = {}) => {
  if (themeTransitionBusy) return false;
  const dark = next === 'dark';
  themeTransitionBusy = true;
  let active = true;
  let timer = null;
  let reveal = null;
  let viewTransition = null;
  if (persistSession) {
    try { sessionStorage.setItem(SESSION_THEME_KEY, next); } catch { /* ignore */ }
  }
  const finish = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    // For the fallback, retain the old UI until the expanding cover fills the viewport.
    // This also ensures a failed or skipped View Transition still applies the change.
    if (document.documentElement.dataset.theme !== next) applyTheme(next, false);
    reveal?.remove();
    themeTransitionBusy = false;
    if (notify) notifyThemeChange(dark);
    if (pendingSystemTheme !== null) {
      const pending = pendingSystemTheme;
      pendingSystemTheme = null;
      if (document.documentElement.dataset.theme !== pending) {
        transitionToTheme(pending, { notify: true });
      }
    }
  };
  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    finish();
    return true;
  }
  setThemeTransitionVars(themeTransitionPoint(button), dark ? '#111827' : '#f8fafc');
  const runFallback = () => {
    reveal = document.createElement('div');
    reveal.className = 'theme-transition-reveal';
    reveal.setAttribute('aria-hidden', 'true');
    document.body.append(reveal);
    reveal.addEventListener('animationend', finish, { once: true });
    reveal.addEventListener('animationcancel', finish, { once: true });
  };
  if (typeof document.startViewTransition === 'function') {
    try {
      viewTransition = document.startViewTransition(() => {
        if (active) applyTheme(next, false);
      });
      viewTransition.finished.then(finish, finish);
    } catch {
      runFallback();
    }
  } else {
    runFallback();
  }
  // Avoid a stuck lock if an animation is cancelled or the browser omits its event.
  timer = setTimeout(() => {
    viewTransition?.skipTransition?.();
    finish();
  }, THEME_TRANSITION_MS + 2000);
  return true;
};
document.querySelectorAll('[data-theme-toggle]').forEach((button) => {
button.addEventListener('click', () => {
if (themeTransitionBusy) return;
const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
transitionToTheme(next, { button, persistSession: true, notify: true });
});
});
syncThemeMeta(document.documentElement.dataset.theme === 'dark');
function syncRoutingTemplateHref() {
  const link = document.getElementById('download-routing-template');
  if (!link) return;
  const isEn = window.panelI18n?.getLocale?.() === 'en';
  link.href = isEn ? '/api/routing/template.xlsx?lang=en' : '/api/routing/template.xlsx';
}
syncRoutingTemplateHref();
window.addEventListener('panel-locale-change', () => {
  syncThemeMeta(document.documentElement.dataset.theme === 'dark');
  syncRoutingTemplateHref();
  if (historyMessages.length && $('#history-list')) renderHistory(false);
});
const systemDarkQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
systemDarkQuery?.addEventListener?.('change', (event) => {
  try { sessionStorage.removeItem(SESSION_THEME_KEY); } catch { /* ignore */ }
  const next = event.matches ? 'dark' : 'light';
  if (themeTransitionBusy) {
    pendingSystemTheme = next;
  } else if (document.documentElement.dataset.theme !== next) {
    transitionToTheme(next, { notify: true });
  } else {
    notifyThemeChange(event.matches);
  }
});
let csrfToken = '';
let currentUser = null;
let configData = null;
let historyMessages = [];
let historyBefore = null;
let historyHasMore = false;
let toastTimer = null;

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const loginScreen = $('#login-screen');
const appShell = $('#app-shell');
function updateTlsStatus() {
  // The panel itself speaks plain HTTP upstream; TLS is terminated by the
  // reverse proxy, so the browser's own scheme is the ground truth here.
  const secure = window.location.protocol === 'https:';
  const box = $('#tls-status');
  const sub = $('#tls-status-sub');
  const footer = $('#tls-footer');
  if (box) box.title = secure ? '控制面板在线 · HTTPS TLS 已启用' : '控制面板在线 · HTTP 暂未启用 TLS';
  if (sub) sub.textContent = secure ? 'HTTPS · TLS 已启用' : 'HTTP · 暂未启用 TLS';
  if (footer) footer.textContent = secure ? 'HTTPS 加密连接' : 'HTTP 明文连接 · 请避免在不可信网络登录';
}
updateTlsStatus();
const pageNames = { overview: '总览', history: '消息历史', configuration: '服务器与频道', webhooks: 'Make Webhook', routing: '志愿者路由', accounts: '账户列表', collaboration: '设置', audit: '操作记录' };

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const MAX_TOAST_STACK = 5;
function showToast(message, options = false) {
  const stack = $('#toast');
  if (!stack) return;
  const isObj = options && typeof options === 'object';
  const error = isObj ? (options.type === 'error' || Boolean(options.error)) : Boolean(options);
  const type = isObj && ['success', 'warning', 'error', 'info', 'neutral'].includes(options.type)
    ? options.type
    : (error ? 'error' : 'success');
  const customTitle = isObj && options.title ? options.title : null;
  const duration = isObj && Number.isFinite(options.duration) ? options.duration : 4200;
  const slot = document.createElement('div');
  slot.className = 'toast-slot';
  const item = document.createElement('div');
  item.className = `toast-item ${type}${type === 'error' ? '' : (error ? ' error' : '')}`;
  item.innerHTML = `<div class="win10-toast-header"><span class="win10-toast-app-icon" aria-hidden="true"><img src="/discord-symbol.svg" alt="" width="11" height="9"></span><span class="win10-toast-app-name">Discord 志愿者控制台</span><button class="win10-toast-dismiss" type="button" aria-label="关闭通知" title="关闭通知"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 2.2 9.8 9.8M9.8 2.2 2.2 9.8"></path></svg></button></div><div class="win10-toast-body"><strong class="win10-toast-title"></strong><p class="win10-toast-message"></p></div>`;
  item.querySelector('.win10-toast-title').textContent = customTitle || defaultToastSource();
  item.querySelector('.win10-toast-message').textContent = message;
  slot.append(item);
  stack.append(slot);
  window.panelI18n?.apply?.(slot);

  let dismissed = false;
  let remaining = duration;
  let startedAt = 0;
  let timerId = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timerId);
    item.classList.remove('show');
    setTimeout(() => {
      slot.style.height = `${slot.offsetHeight}px`;
      void slot.offsetHeight;
      slot.classList.add('collapsing');
      setTimeout(() => slot.remove(), 240);
    }, 190);
  };
  slot._dismiss = dismiss;

  const startTimer = () => {
    if (dismissed) return;
    clearTimeout(timerId);
    startedAt = Date.now();
    timerId = setTimeout(dismiss, remaining);
  };

  item.querySelector('.win10-toast-dismiss')?.addEventListener('click', dismiss);
  item.addEventListener('mouseenter', () => {
    if (dismissed) return;
    clearTimeout(timerId);
    remaining = Math.max(800, remaining - (Date.now() - startedAt));
  });
  item.addEventListener('mouseleave', () => {
    if (!dismissed) startTimer();
  });

  let touchStartY = null;
  item.addEventListener('touchstart', (event) => {
    if (event.touches?.length === 1) touchStartY = event.touches[0].clientY;
  }, { passive: true });
  item.addEventListener('touchend', (event) => {
    if (touchStartY === null) return;
    const endY = event.changedTouches?.[0]?.clientY ?? touchStartY;
    if (touchStartY - endY > 24) dismiss();
    touchStartY = null;
  }, { passive: true });

  // Trim oldest toast if stack exceeds limit
  const activeSlots = [...stack.children].filter((el) => !el.classList.contains('collapsing'));
  while (activeSlots.length > MAX_TOAST_STACK) {
    const oldest = activeSlots.shift();
    oldest?._dismiss?.();
  }

  requestAnimationFrame(() => {
    void item.offsetWidth;
    item.classList.add('show');
    startTimer();
  });
}

// 首次进入会话时弹出当前系统匹配的深浅模式提示通知（同一标签页跨菜单跳转不重复打扰）
(() => {
  let alreadyNotified = false;
  try {
    alreadyNotified = sessionStorage.getItem(SESSION_THEME_NOTIFIED_KEY) === '1';
    if (!alreadyNotified) sessionStorage.setItem(SESSION_THEME_NOTIFIED_KEY, '1');
  } catch { /* ignore */ }
  if (!alreadyNotified) {
    setTimeout(() => {
      notifyThemeChange(document.documentElement.dataset.theme === 'dark');
    }, 280);
  }
})();
function showLogin() {
  currentUser = null;
  csrfToken = '';
  configData = null;
  historyMessages = [];
  historyBefore = null;
  historyHasMore = false;
  auditEvents = [];
  auditBeforeId = null;
  auditHasMore = false;
  routingData = null;
  for (const sel of ['#history-list', '#audit-list', '#user-list', '#routing-list', '#conflict-message-list', '#pw-history-list']) {
    $(sel)?.replaceChildren();
  }
  for (const sel of ['#login-password', '#current-password', '#new-password', '#confirm-password', '#new-user-password', '#root-bootstrap-password']) {
    const el = $(sel);
    if (el) el.value = '';
  }
  for (const sel of ['#root-bootstrap-password-value', '#root-bootstrap-username-value']) {
    const el = $(sel);
    if (el) el.textContent = '';
  }
  const rootBootstrapResult = $('#root-bootstrap-result');
  if (rootBootstrapResult) rootBootstrapResult.hidden = true;
  const rootBootstrapForm = $('#root-bootstrap-form');
  if (rootBootstrapForm) rootBootstrapForm.hidden = false;
  const rootBootstrapError = $('#root-bootstrap-error');
  if (rootBootstrapError) rootBootstrapError.textContent = '';
  const rootBootstrapDialog = $('#root-bootstrap-dialog');
  if (rootBootstrapDialog?.open) rootBootstrapDialog.close();
  appShell.hidden = true;
  loginScreen.hidden = false;
}
function isBossUser() { return ['root', 'boss'].includes(currentUser?.role); }
function isMiddleUser() { return currentUser?.role === 'middle'; }
function isManagerUser() { return currentUser?.role === 'manager'; }
function canManageOperations() { return ['root', 'boss', 'middle', 'manager'].includes(currentUser?.role); }
function canManageAccounts() { return ['root', 'boss', 'middle'].includes(currentUser?.role); }
function canManageGlobalConfig() { return isBossUser(); }
function roleLabel(role) {
  return role === 'root' ? 'Root 灾备' : role === 'boss' ? 'BOSS' : role === 'middle' ? '中层' : role === 'manager' ? '管理者' : '未知角色';
}
function showApp() {
  loginScreen.hidden = true;
  appShell.hidden = false;
  const badge = $('#user-badge');
  if (badge) {
    badge.textContent = currentUser.username;
    badge.setAttribute('aria-label', canManageGlobalConfig() ? '连续快速点击五次打开安全模式选择' : '当前账户');
    badge.classList.toggle('mode-chooser-enabled', canManageGlobalConfig());
  }
  const welcomeName = $('#welcome-name');
  if (welcomeName) welcomeName.textContent = currentUser.username;
  const isAccountManager = canManageAccounts();
  const canManage = canManageOperations();
  const isBoss = canManageGlobalConfig();
  $$('.admin-only').forEach((x) => x.hidden = !isAccountManager);
  for (const selector of ['#add-server', '#save-config-a']) {
    const control = $(selector);
    if (control) control.hidden = !isBoss;
  }
  for (const selector of ['#add-webhook', '#save-config-b']) {
    const control = $(selector);
    if (control) control.hidden = !canManage;
  }
  document.querySelectorAll('[data-view="configuration"]').forEach((b) => b.hidden = !isBoss);
  document.querySelectorAll('[data-view="accounts"]').forEach((b) => b.hidden = !isAccountManager);
  document.querySelectorAll('[data-view="webhooks"], [data-view="routing"], [data-view="audit"]').forEach((b) => b.hidden = !canManage);
  const configGroup = $('#nav-group-config');
  if (configGroup) configGroup.hidden = !canManage;
  const page = document.body.dataset.page || 'overview';
  const mobileSaveBtn = $('#mobile-save-config');
  if (mobileSaveBtn) {
    mobileSaveBtn.hidden = !((page === 'configuration' && isBoss) || (page === 'webhooks' && canManage));
  }
  if ((page === 'configuration' && !isBoss) || (page === 'accounts' && !isAccountManager) || (['webhooks', 'routing', 'audit'].includes(page) && !canManage)) {
    window.location.replace('/');
    return;
  }
  if (canManage && (page === 'collaboration' || page === 'audit')) {
    setCollabSubmenuOpen(true);
  }
  activateView(page);
  if (page === 'overview') loadOverview();
  if (['overview', 'history', 'configuration', 'webhooks'].includes(page)) {
    loadConfig().then(() => {
      if (page === 'history') loadHistoryServers();
    }).catch((e) => showToast(e.message, { title: defaultToastSource(), type: 'error' }));
  }
  if (page === 'accounts' && isAccountManager) {
    loadUsers();
  }
  if (page === 'collaboration') {
    syncIdleTimeoutCard();
    loadPasswordHistory();
    if (isAccountManager) loadUsers();
    if ((currentUser.isInitialBoss || currentUser.isInitialAdmin) && currentUser.role === 'boss') checkRootBootstrapStatus();
  }
  if (page === 'audit' && canManage) {
    loadAuditLog(false);
  }
  if (page === 'routing' && canManage) {
    loadRouting();
  }
}

// Idle policy: idle longer than the configured threshold (default 50 min,
// Founder-adjustable in Settings) logs out but remembers the page; idle
// longer than 3x the threshold clears the remembered page too.
let idleLogoutMinutes = 50;
let IDLE_LOGOUT_MS = idleLogoutMinutes * 60 * 1000;
let IDLE_CLEAR_MS = IDLE_LOGOUT_MS * 3;
function applyPanelSettings(settings) {
  const minutes = Number(settings?.idleLogoutMinutes);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) return;
  idleLogoutMinutes = minutes;
  IDLE_LOGOUT_MS = minutes * 60 * 1000;
  IDLE_CLEAR_MS = IDLE_LOGOUT_MS * 3;
  const input = $('#idle-timeout-minutes');
  if (input && document.activeElement !== input) input.value = String(minutes);
}
const RETURNABLE_PAGES = new Set(Object.values(PAGE_ROUTES).concat(['/index.html']));
let lastInteractionAt = Date.now();
let lastActivityPingAt = 0;
function sanitizeReturnTo(value) {
  if (!RETURNABLE_PAGES.has(value)) return null;
  return value === '/index.html' ? '/' : value;
}
function rememberReturnTo(page, since) {
  const target = sanitizeReturnTo(page);
  try {
    if (target && target !== '/') {
      sessionStorage.setItem('panel_return_to', JSON.stringify({ page: target, since: since || Date.now() }));
    } else {
      sessionStorage.removeItem('panel_return_to');
    }
  } catch { /* storage unavailable */ }
}
function takeReturnTo() {
  try {
    const raw = sessionStorage.getItem('panel_return_to');
    sessionStorage.removeItem('panel_return_to');
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || Date.now() - Number(saved.since || 0) > IDLE_CLEAR_MS) return null;
    return sanitizeReturnTo(saved.page);
  } catch { return null; }
}
function showLoginNotice(message) {
  const errorBox = $('#login-error');
  if (errorBox && message) errorBox.textContent = message;
}
function handleIdleLogout(cleared, message) {
  if (cleared) {
    try { sessionStorage.removeItem('panel_return_to'); } catch { /* ignore */ }
  } else {
    rememberReturnTo(window.location.pathname, lastInteractionAt);
  }
  currentUser = null;
  csrfToken = '';
  showLogin();
  showLoginNotice(message || (cleared
    ? '长时间未操作，登录会话已清除，请重新登录'
    : `超过 ${idleLogoutMinutes} 分钟未操作，已自动退出登录，重新登录后回到刚才的页面`));
}
function noteInteraction() {
  lastInteractionAt = Date.now();
  if (!currentUser || !csrfToken) return;
  if (Date.now() - lastActivityPingAt < 60 * 1000) return;
  lastActivityPingAt = Date.now();
  fetch('/api/session/activity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify({ page: window.location.pathname }),
  }).then((r) => r.json().catch(() => ({})))
    .then((data) => applyPanelSettings(data.panelSettings))
    .catch(() => { /* next API call surfaces expiry */ });
}
['pointerdown', 'keydown', 'click', 'touchstart'].forEach((name) => {
  window.addEventListener(name, noteInteraction, { passive: true });
});
setInterval(() => {
  if (!currentUser) return;
  const idleMs = Date.now() - lastInteractionAt;
  if (idleMs > IDLE_CLEAR_MS) handleIdleLogout(true);
  else if (idleMs > IDLE_LOGOUT_MS) handleIdleLogout(false);
}, 30 * 1000);

async function api(path, options = {}) {
  const { allow401 = false, ...fetchOpts } = options;
  const method = (fetchOpts.method || 'GET').toUpperCase();
  const headers = new Headers(fetchOpts.headers || {});
  if (fetchOpts.body !== undefined) headers.set('Content-Type', 'application/json');
  if (method !== 'GET' && method !== 'HEAD' && csrfToken) headers.set('X-CSRF-Token', csrfToken);
  const response = await fetch(path, { ...fetchOpts, method, headers, credentials: 'same-origin', cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login' && !allow401) {
    if (data.code === 'idle_cleared') handleIdleLogout(true, data.error);
    else if (data.code === 'idle_logout') {
      if (data.returnTo) rememberReturnTo(data.returnTo, lastInteractionAt);
      handleIdleLogout(false, data.error);
    } else showLogin();
    throw new Error(data.error || '登录已过期，请重新登录');
  }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}
async function restoreSession() {
  try {
    const data = await api('/api/me');
    currentUser = data.user;
    csrfToken = data.csrf;
    applyPanelSettings(data.panelSettings);
    showApp();
  } catch {
    // Unauthenticated deep link: remember the page like the idle-logout tier.
    if (!currentUser) rememberReturnTo(window.location.pathname, Date.now());
    showLogin();
  }
}
const loginUsernameInput = $('#login-username');

function setupLoginUsername(input) {
  if (!input) return;

  // Chromium on macOS keeps the ASCII input context of a revealed password
  // field. Only prime an empty, hidden username before the form can be used.
  // Never switch a populated field or the actual password control.
  const macChromium = /Mac/.test(navigator.platform) && /\b(?:Chrome|Chromium)\//.test(navigator.userAgent);
  if (macChromium && loginScreen.hidden && input.type === 'text' && !input.value) {
    input.type = 'password';
    input.type = 'text';
  }

  const alphanumeric = (value) => value.replace(/[^A-Za-z0-9]/g, '');
  function insert(text) {
    const { selectionStart: start, selectionEnd: end, value, maxLength } = input;
    const available = maxLength - (value.length - (end - start));
    if (!text || available <= 0) return;
    input.setRangeText(text.slice(0, available), start, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Some desktop IMEs report the first physical key as Process (229).
  // Leave shortcuts, virtual keyboards and ongoing compositions to the browser.
  input.addEventListener('keydown', (event) => {
    if (!event.cancelable || event.defaultPrevented || event.isComposing ||
        event.ctrlKey || event.altKey || event.metaKey ||
        (event.key !== 'Process' && event.keyCode !== 229)) return;
    const letter = /^Key([A-Z])$/.exec(event.code)?.[1];
    const digit = /^(?:Digit|Numpad)([0-9])$/.exec(event.code)?.[1];
    if (!letter && (!digit || event.shiftKey)) return;
    event.preventDefault();
    const upper = event.shiftKey !== event.getModifierState('CapsLock');
    insert(letter ? (upper ? letter : letter.toLowerCase()) : digit);
  });

  input.addEventListener('beforeinput', (event) => {
    if (!event.cancelable || event.defaultPrevented || event.isComposing ||
        !event.inputType.startsWith('insert') || typeof event.data !== 'string') return;
    const clean = alphanumeric(event.data);
    if (clean === event.data) return;
    event.preventDefault();
    insert(clean);
  });

  // IME commits, drag-and-drop and autofill may bypass cancelable beforeinput.
  function sanitize() {
    const { value, selectionStart, selectionEnd, selectionDirection, maxLength } = input;
    const clean = alphanumeric(value).slice(0, maxLength);
    if (value === clean) return;
    const position = (offset) => alphanumeric(value.slice(0, offset)).length;
    input.value = clean;
    input.setSelectionRange(position(selectionStart), position(selectionEnd), selectionDirection);
  }
  input.addEventListener('input', sanitize);
  input.addEventListener('compositionend', sanitize);
  input.addEventListener('change', sanitize);
}
setupLoginUsername(loginUsernameInput);

$('#login-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = $('#login-error');
  errorBox.textContent = '';
  const username = loginUsernameInput.value;
  if (!/^[A-Za-z0-9]{1,64}$/.test(username)) {
    errorBox.textContent = window.panelI18n ? window.panelI18n.text('账号仅支持输入英文字母和数字') : '账号仅支持输入英文字母和数字';
    return;
  }
  const button = event.submitter;
  button.disabled = true;
  try {
    const data = await window.loginCrypto.performLogin(
      username,
      $('#login-password').value,
      api,
    );
    currentUser = data.user;
    csrfToken = data.csrf;
    applyPanelSettings(data.panelSettings);
    lastInteractionAt = Date.now();
    $('#login-password').value = '';
    const returnTo = takeReturnTo();
    if (returnTo && returnTo !== window.location.pathname) {
      window.location.replace(returnTo);
      return;
    }
    showApp();
  } catch (e) {
    errorBox.textContent = e.message;
    const form = $('#login-form');
    form.classList.remove('shake');
    void form.offsetWidth;
    form.classList.add('shake');
    form.addEventListener('animationend', () => form.classList.remove('shake'), { once: true });
  }
  finally { button.disabled = false; }
});
$('#logout-button')?.addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch { /* always return to login */ }
  try { sessionStorage.removeItem('panel_return_to'); } catch { /* ignore */ }
  showLogin();
});

function setCollabSubmenuOpen(open) {
  const tree = $('#nav-tree-collab');
  const submenu = $('#collab-submenu');
  const toggle = $('#collab-submenu-toggle');
  if (!tree || !submenu || !canManageOperations()) return;
  tree.classList.toggle('open', Boolean(open));
  submenu.hidden = !open;
  if (toggle) toggle.setAttribute('aria-expanded', String(Boolean(open)));
}
$('#collab-submenu-toggle')?.addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  const tree = $('#nav-tree-collab');
  setCollabSubmenuOpen(!tree?.classList.contains('open'));
});

function activateView(name) {
  if (!PAGE_ROUTES[name]) name = 'overview';
  $$('.view').forEach((view) => view.classList.toggle('active', view.id === `view-${name}`));
  $$('.nav-item').forEach((link) => {
    const active = link.dataset.view === name;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  $$('.nav-subitem').forEach((link) => {
    const active = link.dataset.view === name;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  $$('.mobile-tab').forEach((link) => {
    const active = link.dataset.view === name || ((name === 'audit' || name === 'accounts') && link.dataset.view === 'collaboration');
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  $('#page-title').textContent = pageNames[name] || '总览';
}
function reduceMotion() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
// 数字滚动：easeOutQuart，先快后慢，自然落定；减弱动态效果时直接显示
function animateNumber(el, to) {
  if (!el) return;
  const target = Number(to);
  if (!Number.isFinite(target)) { el.textContent = to; return; }
  const from = Number(el.dataset.value) || 0;
  el.dataset.value = String(target);
  cancelAnimationFrame(Number(el.dataset.raf) || 0);
  if (reduceMotion() || from === target) { el.textContent = target; return; }
  const start = performance.now();
  const duration = 900;
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 4);
    el.textContent = Math.round(from + (target - from) * eased);
    if (t < 1) el.dataset.raf = String(requestAnimationFrame(tick));
  };
  el.dataset.raf = String(requestAnimationFrame(tick));
}
async function loadOverview() {
  try {
    const s = await api('/api/status');
    animateNumber($('#metric-servers'), s.serverCount);
    animateNumber($('#metric-channels'), s.monitoredChannelCount);
    animateNumber($('#metric-threads'), s.monitoredThreadCount);
    animateNumber($('#metric-webhooks'), s.webhookTargetCount);
  } catch (e) { showToast(e.message, { title: TOAST_SOURCE.overview, type: 'error' }); }
}
// 卡片移除：先锁定高度再平滑收起，结束后再真正删除数据；移除期间忽略重复点击
let cardLeaving = false;
function animateLeave(card, done) {
  if (!card || reduceMotion()) { done(); return; }
  cardLeaving = true;
  card.style.height = `${card.offsetHeight}px`;
  void card.offsetHeight;
  card.classList.add('is-leaving');
  let finished = false;
  const finish = () => { if (finished) return; finished = true; cardLeaving = false; done(); };
  card.addEventListener('transitionend', (event) => { if (event.propertyName === 'height') finish(); });
  setTimeout(finish, 420);
}

async function loadConfig() {
  const data = await api('/api/config');
  configData = data;
  renderServerCards();
  renderWebhookCards();
  renderSecurityMode(data.dryRun);
  renderMessageLanguage(data.messageLanguage);
  markConfigDirty(false);
}

function renderSecurityMode(dryRun) {
  const pill = $('#dry-run-pill');
  const summary = $('#security-mode-summary');
  const detail = $('#security-mode-detail');
  const webhookCallout = $('#webhook-mode-callout');
  if (typeof dryRun !== 'boolean') return;
  if (pill) {
    const label = dryRun ? '安全模式：已开启' : '安全模式：已关闭';
    const changed = pill.dataset.state !== undefined && pill.dataset.state !== String(dryRun);
    pill.dataset.state = String(dryRun);
    pill.className = `pill ${dryRun ? 'warning' : 'success'}`;
    pill.textContent = label;
    if (changed) { void pill.offsetWidth; pill.classList.add('pop'); }
  }
  if (summary) summary.textContent = dryRun ? 'Make 出站发送被阻止' : 'Make 出站发送已开放';
  if (detail) detail.textContent = dryRun ? 'Bot 不会向任何 Make Webhook 发出请求。' : 'Bot 收到符合条件的提及后，会向已配置且启用的 Make Webhook 发送消息。';
  if (webhookCallout) {
    webhookCallout.classList.toggle('danger-callout', !dryRun);
    webhookCallout.classList.toggle('warning-callout', dryRun);
    webhookCallout.querySelector('b').textContent = dryRun ? '当前为 dry-run' : '安全模式已关闭';
    webhookCallout.querySelector('span').textContent = dryRun ? 'Bot 即使检测到提及，也只记录“计划发送”；不会向任何 Make Webhook 发出请求。' : '检测到符合条件的提及后，Bot 会向已配置且启用的 Make Webhook 发送真实消息。';
  }
}
let pendingSecurityDryRun = true;
function previewSecurityEffort(dryRun) {
  pendingSecurityDryRun = Boolean(dryRun);
  const control = $('#security-effort-control');
  const dryBtn = $('#enable-dry-run');
  const liveBtn = $('#disable-dry-run');
  const title = $('#security-effort-title');
  const desc = $('#security-effort-desc');
  const applyBtn = $('#apply-security-mode');
  if (control) control.dataset.mode = pendingSecurityDryRun ? 'dry-run' : 'live';
  if (dryBtn) {
    dryBtn.classList.toggle('active', pendingSecurityDryRun);
    dryBtn.setAttribute('aria-checked', String(pendingSecurityDryRun));
  }
  if (liveBtn) {
    liveBtn.classList.toggle('active', !pendingSecurityDryRun);
    liveBtn.setAttribute('aria-checked', String(!pendingSecurityDryRun));
  }
  if (title) title.textContent = pendingSecurityDryRun ? '安全模式（阻止所有 Make 请求）' : '真实放行（允许向 Make 发送请求）';
  if (desc) desc.textContent = pendingSecurityDryRun
    ? '仅在本地归档消息并记录“计划发送”，不会向任何 Make Webhook 发起网络请求。适合日常保护与规则核对。'
    : '检测到符合条件的提及后，立即向所有已配置且启用的 Make Webhook 发送真实消息。';
  const currentDryRun = configData?.dryRun !== false;
  const unchanged = pendingSecurityDryRun === currentDryRun;
  if (applyBtn) {
    applyBtn.disabled = unchanged;
    applyBtn.textContent = unchanged ? '当前已生效' : '应用更改';
  }
}

let securityDialogOpening = false;
async function openSecurityModeChooser() {
  if (!canManageGlobalConfig() || !$('#security-mode-dialog') || securityDialogOpening) return;
  const dialog = $('#security-mode-dialog');
  if (dialog.open) return;
  securityDialogOpening = true;
  try {
    if (!configData) {
      try { await loadConfig(); } catch (e) { showToast(e.message, { title: TOAST_SOURCE.security, type: 'error' }); return; }
    }
    const currentDryRun = configData?.dryRun !== false;
    $('#security-mode-current').textContent = `当前状态：${currentDryRun ? '安全模式已开启' : '安全模式已关闭'}`;
    previewSecurityEffort(currentDryRun);
    if (!dialog.open) dialog.showModal();
  } finally {
    securityDialogOpening = false;
  }
}
async function setSecurityMode(dryRun) {
  if (!canManageGlobalConfig()) return;
  if (!dryRun && !window.confirm(window.panelI18n.text('关闭安全模式后，符合条件的消息将被发送到已配置且启用的 Make Webhook。确认关闭并允许真实发送？'))) return;
  const payload = { dryRun };
  if (!dryRun) payload.confirmDisable = true;
  const controls = [$('#enable-dry-run'), $('#disable-dry-run'), $('#apply-security-mode')].filter(Boolean);
  controls.forEach((button) => button.disabled = true);
  try {
    const result = await api('/api/security-mode', { method: 'POST', body: JSON.stringify(payload) });
    configData.dryRun = result.dryRun;
    renderSecurityMode(result.dryRun);
    closeDialog($('#security-mode-dialog'));
    showToast(
      result.dryRun ? '安全模式已开启；Bot 将阻止所有 Make 请求。' : '安全模式已关闭；Bot 将向已配置的 Make Webhook 发送真实消息。',
      { title: TOAST_SOURCE.security, type: result.dryRun ? 'success' : 'warning' },
    );
    if ($('#view-overview')) await loadOverview();
  } catch (error) { showToast(error.message, { title: TOAST_SOURCE.security, type: 'error' }); }
  finally {
    controls.forEach((button) => button.disabled = false);
    previewSecurityEffort(configData?.dryRun !== false);
  }
}
$('#enable-dry-run')?.addEventListener('click', () => previewSecurityEffort(true));
$('#disable-dry-run')?.addEventListener('click', () => previewSecurityEffort(false));
$('#security-effort-control .effort-track')?.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowLeft') { event.preventDefault(); previewSecurityEffort(true); $('#enable-dry-run')?.focus(); }
  else if (event.key === 'ArrowRight') { event.preventDefault(); previewSecurityEffort(false); $('#disable-dry-run')?.focus(); }
});
$('#apply-security-mode')?.addEventListener('click', () => setSecurityMode(pendingSecurityDryRun));
function renderMessageLanguage(language = 'bilingual') {
  const select = $('#bot-message-language');
  if (!select) return;
  select.value = ['bilingual', 'zh-CN', 'en'].includes(language) ? language : 'bilingual';
  select.disabled = !canManageGlobalConfig();
}
$('#bot-message-language')?.addEventListener('change', async (event) => {
  if (!canManageGlobalConfig()) return;
  const select = event.currentTarget;
  const previous = configData?.messageLanguage || 'bilingual';
  select.disabled = true;
  try {
    const result = await api('/api/message-language', { method: 'POST', body: JSON.stringify({ messageLanguage: select.value }) });
    configData.messageLanguage = result.messageLanguage;
    select.value = result.messageLanguage;
    showToast(
      result.changed ? '机器人消息语言已更新。' : '机器人消息语言未发生变化。',
      { title: TOAST_SOURCE.overview, type: result.changed ? 'success' : 'warning' },
    );
  } catch (error) {
    select.value = previous;
    showToast(error.message, { title: TOAST_SOURCE.overview, type: 'error' });
  } finally { select.disabled = !canManageGlobalConfig(); }
});
async function checkRootBootstrapStatus() {
  const card = $('#root-bootstrap-card');
  if (!card || !(currentUser?.isInitialBoss || currentUser?.isInitialAdmin) || currentUser?.role !== 'boss') return;
  try { const result = await api('/api/root-bootstrap/status'); card.hidden = !result.available; }
  catch { card.hidden = true; }
}
$('#root-bootstrap-open')?.addEventListener('click', () => $('#root-bootstrap-dialog').showModal());
$('#root-bootstrap-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = $('#root-bootstrap-submit');
  const error = $('#root-bootstrap-error');
  error.textContent = '';
  submit.disabled = true;
  try {
    const password = $('#root-bootstrap-password').value;
    const proof = await window.loginCrypto.provePassword(currentUser.username, password, api);
    const body = proof.legacy
      ? { currentPassword: password }
      : { challengeId: proof.challengeId, proof: proof.proof };
    const data = await api('/api/root-bootstrap/reveal', {
      method: 'POST',
      body: JSON.stringify(body),
      allow401: true,
    });
    $('#root-bootstrap-password').value = '';
    $('#root-bootstrap-username-value').textContent = data.username;
    $('#root-bootstrap-password-value').textContent = data.password;
    $('#root-bootstrap-result').hidden = false;
    $('#root-bootstrap-form').hidden = true;
    $('#root-bootstrap-card').hidden = true;
  } catch (e) { error.textContent = e.message; }
  finally { submit.disabled = false; }
});
$('#root-bootstrap-copy')?.addEventListener('click', async () => {
  try {
    const ok = await window.httpCompat.copyText($('#root-bootstrap-password-value').textContent);
    if (ok) showToast('Root 密码已复制。请立即保存在密码管理器中。', { title: TOAST_SOURCE.password, type: 'success' });
    else showToast('无法自动复制，请手动复制当前显示的密码。', { title: TOAST_SOURCE.password, type: 'error' });
  } catch {
    showToast('无法自动复制，请手动复制当前显示的密码。', { title: TOAST_SOURCE.password, type: 'error' });
  }
});
$('#root-bootstrap-close')?.addEventListener('click', () => {
  $('#root-bootstrap-password-value').textContent = '';
  $('#root-bootstrap-username-value').textContent = '';
  if ($('#root-bootstrap-password')) $('#root-bootstrap-password').value = '';
  $('#root-bootstrap-result').hidden = true;
  $('#root-bootstrap-form').hidden = false;
  closeDialog($('#root-bootstrap-dialog'));
});
// 弹窗关闭：先播放收起动画再 close()；Esc 同样走动画，且动画期间不阻塞交互
function closeDialog(dialog) {
  if (!dialog || !dialog.open) return;
  if (reduceMotion() || dialog.classList.contains('closing')) { dialog.classList.remove('closing'); dialog.close(); return; }
  dialog.classList.add('closing');
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    dialog.classList.remove('closing');
    if (dialog.open) dialog.close();
  };
  dialog.addEventListener('animationend', (event) => { if (event.target === dialog) finish(); }, { once: true });
  setTimeout(finish, 320);
}
document.querySelectorAll('dialog.cue-dialog').forEach((dialog) => dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  closeDialog(dialog);
}));
document.querySelectorAll('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => closeDialog(button.closest('dialog'))));
$('#root-bootstrap-dialog')?.addEventListener('close', () => {
  $('#root-bootstrap-password-value').textContent = '';
  $('#root-bootstrap-username-value').textContent = '';
  if ($('#root-bootstrap-password')) $('#root-bootstrap-password').value = '';
  $('#root-bootstrap-result').hidden = true;
  $('#root-bootstrap-form').hidden = false;
});
// Google M3 自适应导航：宽屏折叠 Rail / 中屏展开 Drawer / 窄屏模态抽屉 + 顶栏滚动色调抬升
const RAIL_STORAGE_KEY = 'discordPanelRailCollapsed';
function syncDrawerAria() {
  const toggle = $('#nav-drawer-toggle');
  if (!toggle) return;
  const w = window.innerWidth;
  const expanded = w <= 700
    ? document.body.classList.contains('drawer-open')
    : w < 1100
      ? document.body.classList.contains('rail-expanded')
      : !document.body.classList.contains('rail-collapsed');
  toggle.setAttribute('aria-expanded', String(expanded));
}
function closeMobileDrawer() {
  document.body.classList.remove('drawer-open');
  const scrim = $('#sidebar-scrim');
  if (scrim) scrim.hidden = true;
  syncDrawerAria();
}
try {
  if (localStorage.getItem(RAIL_STORAGE_KEY) === '1') document.body.classList.add('rail-collapsed');
} catch { /* ignore */ }
syncDrawerAria();
$('#nav-drawer-toggle')?.addEventListener('click', () => {
  const w = window.innerWidth;
  if (w <= 700) {
    const open = !document.body.classList.contains('drawer-open');
    document.body.classList.toggle('drawer-open', open);
    const scrim = $('#sidebar-scrim');
    if (scrim) scrim.hidden = !open;
  } else if (w < 1100) {
    document.body.classList.toggle('rail-expanded');
  } else {
    const collapsed = document.body.classList.toggle('rail-collapsed');
    try { localStorage.setItem(RAIL_STORAGE_KEY, collapsed ? '1' : '0'); } catch { /* ignore */ }
  }
  syncDrawerAria();
});
$('#sidebar-scrim')?.addEventListener('click', closeMobileDrawer);
window.addEventListener('resize', () => {
  if (window.innerWidth > 700 && document.body.classList.contains('drawer-open')) closeMobileDrawer();
  else syncDrawerAria();
}, { passive: true });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && document.body.classList.contains('drawer-open')) closeMobileDrawer();
});
const mainScrollContainer = $('#main-content');
function syncTopbarScrollState() {
  const topbar = $('.topbar');
  if (!topbar) return;
  const scrolled = (mainScrollContainer ? mainScrollContainer.scrollTop : window.scrollY) > 4;
  if (scrolled) topbar.dataset.scrolled = 'true';
  else delete topbar.dataset.scrolled;
}
mainScrollContainer?.addEventListener('scroll', syncTopbarScrollState, { passive: true });
window.addEventListener('scroll', syncTopbarScrollState, { passive: true });

function markConfigDirty(dirty) {
  const mobileSaveBtn = $('#mobile-save-config');
  if (mobileSaveBtn) mobileSaveBtn.classList.toggle('is-dirty', Boolean(dirty));
  $$('.save-row').forEach((row) => {
    row.classList.toggle('is-dirty', Boolean(dirty));
    let badge = row.querySelector('.dirty-badge');
    if (dirty && !badge) {
      badge = document.createElement('span');
      badge.className = 'dirty-badge';
      badge.textContent = '有未保存的更改';
      row.prepend(badge);
    } else if (!dirty && badge) {
      badge.remove();
    }
  });
}

let badgeClickCount = 0;
let badgeClickAt = 0;
let badgeDownPoint = null;
let badgeLastPointerTrigger = 0;
function handleUserBadgeTap() {
  const now = Date.now();
  if (now - badgeClickAt > 2000) badgeClickCount = 0;
  badgeClickAt = now;
  badgeClickCount += 1;
  if (badgeClickCount >= 5) {
    badgeClickCount = 0;
    if (!canManageGlobalConfig()) {
      showToast('仅 BOSS / Root 账户可调节安全模式。', { title: TOAST_SOURCE.security, type: 'error' });
      return;
    }
    openSecurityModeChooser();
  }
}
const userBadgeBtn = $('#user-badge');
if (userBadgeBtn) {
  userBadgeBtn.addEventListener('pointerdown', (event) => {
    if (event.isPrimary === false) return;
    badgeDownPoint = { x: event.clientX, y: event.clientY };
  });
  userBadgeBtn.addEventListener('pointerup', (event) => {
    if (event.isPrimary === false || !badgeDownPoint) return;
    const dx = Math.abs(event.clientX - badgeDownPoint.x);
    const dy = Math.abs(event.clientY - badgeDownPoint.y);
    badgeDownPoint = null;
    if (dx > 16 || dy > 16) return;
    badgeLastPointerTrigger = Date.now();
    handleUserBadgeTap();
  });
  userBadgeBtn.addEventListener('click', () => {
    // 键盘回车或不支持 PointerEvent 的环境走 click 兜底，避免与 pointerup 重复计数
    if (Date.now() - badgeLastPointerTrigger < 400) return;
    handleUserBadgeTap();
  });
}

function parseIds(value) {
  return [...new Set(String(value || '').split(/[\s,，;；]+/).map((x) => x.trim()).filter(Boolean))];
}
function renderServerCards() {
  const root = $('#server-cards');
  if (!root) return;
  root.replaceChildren();
  const servers = configData?.servers || [];
  if (!servers.length) {
    root.innerHTML = '<div class="empty-state"><strong>尚未配置服务器</strong><p>点击“添加服务器”，手动填写 Discord 服务器 ID。</p></div>';
    return;
  }
  servers.forEach((server, index) => {
    const card = document.createElement('article');
    card.className = 'server-card';
    const monitoredName = server.name || 'Discord 服务器';
    card.innerHTML = `<div class="server-card-head"><div><h3>${escapeHtml(monitoredName)}</h3><p>Guild ID · ${escapeHtml(server.guildId)}</p></div><button class="button subtle danger-text remove-server" data-index="${index}" ${!canManageGlobalConfig() ? 'disabled' : ''}>移除</button></div><div class="server-label-grid"><label class="field-label">服务器名称<input type="text" data-index="${index}" data-field="name" value="${escapeHtml(server.name || monitoredName)}" ${!canManageGlobalConfig() ? 'disabled' : ''}></label><label class="field-label">服务器 ID<input type="text" data-index="${index}" data-field="guildId" value="${escapeHtml(server.guildId)}" inputmode="numeric" ${!canManageGlobalConfig() ? 'disabled' : ''}></label></div><div class="form-grid"><label>监听的父频道 ID<textarea data-index="${index}" data-field="channelIds" placeholder="每行或逗号分隔一个 ID" ${!canManageGlobalConfig() ? 'disabled' : ''}>${escapeHtml((server.channelIds || []).join('\n'))}</textarea><span class="field-hint">监听这些频道，以及它们下属的 Thread。也可粘贴 Forum / 文字频道 ID。</span></label><label>单独监听的 Thread ID<textarea data-index="${index}" data-field="threadIds" placeholder="每行或逗号分隔一个 Thread ID" ${!canManageGlobalConfig() ? 'disabled' : ''}>${escapeHtml((server.threadIds || []).join('\n'))}</textarea><span class="field-hint">可直接加入特定 Thread；需 Bot 拥有查看频道与读取消息历史权限。</span></label></div>`;
    root.append(card);
  });
}
$('#server-cards')?.addEventListener('input', (event) => {
  const field = event.target.dataset.field;
  if (!field || !configData) return;
  const server = configData.servers[Number(event.target.dataset.index)];
  if (!server) return;
  if (field === 'channelIds' || field === 'threadIds') server[field] = parseIds(event.target.value);
  else server[field] = event.target.value.trim();
  markConfigDirty(true);
});
$('#server-cards')?.addEventListener('click', (event) => {
  const button = event.target.closest('.remove-server');
  if (!button || !canManageGlobalConfig() || cardLeaving) return;
  animateLeave(button.closest('.server-card'), () => {
    configData.servers.splice(Number(button.dataset.index), 1);
    renderServerCards();
    markConfigDirty(true);
  });
});
$('#add-server')?.addEventListener('click', () => {
  if (!canManageGlobalConfig()) return;
  configData.servers.push({ guildId: '', name: 'Discord 服务器', channelIds: [], threadIds: [] });
  renderServerCards();
  markConfigDirty(true);
  $('#server-cards .server-card:last-child')?.classList.add('card-enter');
  $('#server-cards .server-card:last-child [data-field="guildId"]')?.focus({ preventScroll: false });
});

function renderWebhookCards() {
  const root = $('#webhook-cards');
  if (!root) return;
  root.replaceChildren();
  const targets = configData?.webhookTargets || [];
  if (!targets.length) {
    root.innerHTML = '<div class="empty-state"><strong>尚未配置 Webhook</strong><p>可添加一个或多个 Make Webhook；没有配置也不会触发发送。</p></div>';
    return;
  }
  targets.forEach((target, index) => {
    const card = document.createElement('article');
    card.className = 'webhook-card';
    card.innerHTML = `<div class="webhook-card-head"><div><h3>${escapeHtml(target.name || 'Make Webhook')}</h3><p>${target.configured ? `已保存：${escapeHtml(target.maskedUrl || '已隐藏')}` : '尚未配置地址'}</p></div><button class="button subtle danger-text remove-webhook" data-index="${index}" ${!canManageOperations() ? 'disabled' : ''}>移除</button></div><div class="form-grid"><label>Webhook 名称<input data-index="${index}" data-field="name" value="${escapeHtml(target.name || '')}" ${!canManageOperations() ? 'disabled' : ''}></label><label>HTTPS Make Webhook<input data-index="${index}" data-field="url" type="password" autocomplete="new-password" placeholder="${target.configured ? '留空保留当前地址；填写新地址以替换' : '粘贴 HTTPS Make Webhook 地址'}" ${!canManageOperations() ? 'disabled' : ''}></label></div><div class="inline-field target-toggle"><label class="toggle"><input data-index="${index}" data-field="enabled" type="checkbox" ${target.enabled ? 'checked' : ''} ${!canManageOperations() ? 'disabled' : ''}>启用（dry-run 时仍不会发送）</label></div>`;
    root.append(card);
  });
}
$('#webhook-cards')?.addEventListener('input', (event) => {
  const field = event.target.dataset.field;
  if (!field || field === 'enabled') return;
  const target = configData.webhookTargets[Number(event.target.dataset.index)];
  if (target) { target[field] = event.target.value; markConfigDirty(true); }
});
$('#webhook-cards')?.addEventListener('change', (event) => {
  if (event.target.dataset.field !== 'enabled') return;
  const target = configData.webhookTargets[Number(event.target.dataset.index)];
  if (target) { target.enabled = event.target.checked; markConfigDirty(true); }
});
$('#webhook-cards')?.addEventListener('click', (event) => {
  const button = event.target.closest('.remove-webhook');
  if (!button || !canManageOperations() || cardLeaving) return;
  animateLeave(button.closest('.webhook-card'), () => {
    configData.webhookTargets.splice(Number(button.dataset.index), 1);
    renderWebhookCards();
    markConfigDirty(true);
  });
});
$('#add-webhook')?.addEventListener('click', async () => {
  if (!canManageOperations()) return;
  let ownerUsername = currentUser?.username || '';
  if (!isManagerUser()) {
    try {
      const routing = await api('/api/routing');
      const managers = routing.managers || [];
      if (!managers.length) {
        showToast(
          isMiddleUser() ? '你名下暂无管理者，请先创建下属管理者再添加 Webhook。' : '暂无管理者账号，请先创建管理者再添加 Webhook。',
          { title: TOAST_SOURCE.webhooks, type: 'error' },
        );
        return;
      }
      const chosen = window.prompt(
        `请输入负责管理者用户名（Webhook 名称将以该用户名为前缀）：\n${managers.map((m) => m.username).join(' / ')}`,
        managers[0].username,
      );
      if (!chosen) return;
      const match = managers.find((m) => m.username.toLowerCase() === chosen.trim().toLowerCase());
      if (!match) { showToast('该管理者不在你的作用域内。', { title: TOAST_SOURCE.webhooks, type: 'error' }); return; }
      ownerUsername = match.username;
    } catch (e) { showToast(e.message, { title: TOAST_SOURCE.webhooks, type: 'error' }); return; }
  }
  configData.webhookTargets.push({ id: window.httpCompat.randomId('target').replace(/[^A-Za-z0-9_-]/g, ''), name: `${ownerUsername}-Webhook ${configData.webhookTargets.length + 1}`, enabled: true, configured: false, maskedUrl: null });
  renderWebhookCards();
  markConfigDirty(true);
  $('#webhook-cards .webhook-card:last-child')?.classList.add('card-enter');
  $('#webhook-cards input[data-field="url"]:last-of-type')?.focus();
});
async function saveConfiguration() {
  if (!configData || !canManageOperations()) return;
  const serverRoot = $('#server-cards');
  const webhookRoot = $('#webhook-cards');
  const servers = serverRoot ? $$('.server-card').map((card, index) => {
    const prior = configData.servers[index];
    const field = (name) => card.querySelector(`[data-field="${name}"]`);
    return {
      guildId: field('guildId')?.value.trim() || prior.guildId,
      name: field('name')?.value.trim() || '',
      channelIds: parseIds(field('channelIds')?.value),
      threadIds: parseIds(field('threadIds')?.value),
    };
  }) : (configData.servers || []).map((server) => ({
    guildId: server.guildId, name: server.name || '',
    channelIds: server.channelIds || [], threadIds: server.threadIds || [],
  }));
  const webhookTargets = webhookRoot ? $$('.webhook-card').map((card, index) => {
    const prior = configData.webhookTargets[index];
    return {
      id: prior.id,
      name: card.querySelector('[data-field="name"]')?.value.trim() || 'Make Webhook',
      url: card.querySelector('[data-field="url"]')?.value || '',
      enabled: card.querySelector('[data-field="enabled"]')?.checked || false,
    };
  }) : (configData.webhookTargets || []).map((target) => ({
    id: target.id, name: target.name, enabled: target.enabled,
  }));
  const buttons = [$('#save-config-a'), $('#save-config-b'), $('#mobile-save-config')].filter(Boolean);
  buttons.forEach((button) => button.disabled = true);
  const configToastSource = serverRoot ? TOAST_SOURCE.servers : TOAST_SOURCE.webhooks;
  try {
    const result = await api('/api/config', { method: 'PUT', body: JSON.stringify({ servers, webhookTargets }) });
    configData = result.config;
    if (serverRoot) renderServerCards();
    if (webhookRoot) renderWebhookCards();
    markConfigDirty(false);
    showToast(
      result.changed ? '配置已保存，Bot 将自动加载。' : '配置未发生变化。',
      { title: configToastSource, type: result.changed ? 'success' : 'warning' },
    );
    if ($('#view-overview')) await loadOverview();
  } catch (e) { showToast(e.message, { title: configToastSource, type: 'error' }); }
  finally { buttons.forEach((button) => button.disabled = false); }
}
$('#save-config-a')?.addEventListener('click', saveConfiguration);
$('#save-config-b')?.addEventListener('click', saveConfiguration);
$('#mobile-save-config')?.addEventListener('click', saveConfiguration);

async function loadHistoryServers() {
  const serverSelect = $('#history-server');
  if (!configData) return;
  const oldValue = serverSelect.value;
  serverSelect.innerHTML = '';
  for (const server of configData.servers) {
    const option = document.createElement('option');
    option.value = server.guildId;
    option.textContent = server.name || server.guildId;
    serverSelect.append(option);
  }
  if (oldValue && configData.servers.some((s) => s.guildId === oldValue)) serverSelect.value = oldValue;
  await loadHistoryChannels();
}
async function loadHistoryChannels() {
  const select = $('#history-channel');
  const prior = select.value;
  select.innerHTML = '';
  const guildId = $('#history-server').value;
  if (!guildId) {
    select.innerHTML = '<option value="">先配置服务器 ID</option>';
    return;
  }
  select.innerHTML = '<option value="">读取本地归档索引…</option>';
  try {
    const data = await api(`/api/history/channels?guildId=${encodeURIComponent(guildId)}`);
    select.innerHTML = '';
    for (const channel of data.channels) {
      const option = document.createElement('option');
      option.value = channel.id;
      option.textContent = `${channel.type} · ${channel.id}`;
      select.append(option);
    }
    if (!data.channels.length) select.innerHTML = '<option value="">请先配置频道或 Thread ID</option>';
    else if (data.channels.some((c) => c.id === prior)) select.value = prior;
  } catch (e) {
    select.innerHTML = '<option value="">本地归档索引读取失败</option>';
    $('#history-error').textContent = e.message;
  }
}
$('#history-server')?.addEventListener('change', () => { resetHistory(); loadHistoryChannels(); });
$('#history-channel')?.addEventListener('change', resetHistory);
function resetHistory() {
  historyMessages = []; historyBefore = null; historyHasMore = false;
  const searchInput = $('#history-search');
  if (searchInput) searchInput.value = '';
  $('#history-list').innerHTML = '<div class="empty-state"><strong>准备读取历史消息</strong><p>点击“读取最新消息”。</p></div>';
  $('#history-count').textContent = '尚未读取';
  $('#history-older').disabled = true;
  $('#history-error').textContent = '';
}
async function fetchHistory(older = false) {
  const guildId = $('#history-server').value;
  const channelId = $('#history-channel').value;
  if (!guildId || !channelId) { $('#history-error').textContent = '请先选择服务器和频道。'; return; }
  if (older && (!historyBefore || !historyHasMore)) return;
  const button = older ? $('#history-older') : $('#history-load');
  button.disabled = true;
  $('#history-error').textContent = '';
  try {
    const params = new URLSearchParams({ guildId, channelId });
    if (older) params.set('before', historyBefore);
    const page = await api(`/api/history?${params}`);
    if (!older) historyMessages = page.messages;
    else historyMessages = historyMessages.concat(page.messages);
    historyMessages.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    historyBefore = page.nextBefore;
    historyHasMore = page.hasMore && Boolean(page.nextBefore);
    renderHistory(true);
    $('#history-count').textContent = `已显示 ${historyMessages.length} 条${historyHasMore ? ' · 可继续向前加载' : ' · 已到可读取的最早消息'}`;
    $('#history-older').disabled = !historyHasMore;
    if (!historyMessages.length) $('#history-count').textContent = '暂无归档消息 · 归档仅从 Bot 启用后接收的新消息开始';
  } catch (e) { $('#history-error').textContent = e.message; }
  finally { button.disabled = false; }
}
function renderHistory(animate = false) {
  const root = $('#history-list');
  root.replaceChildren();
  root.classList.toggle('stagger', animate && !reduceMotion());
  if (!historyMessages.length) {
    root.innerHTML = '<div class="empty-state"><strong>这个频道目前没有归档消息</strong><p>归档只记录 Bot 在当前监听范围内启用后实际收到的新消息，不会导入 Discord 的旧消息。收到新消息后重新读取即可。</p></div>';
    return;
  }
  const keyword = String($('#history-search')?.value || '').trim().toLowerCase();
  const filtered = keyword
    ? historyMessages.filter((message) => {
        const hay = [
          message.displayName,
          message.author?.globalName,
          message.author?.username,
          message.content,
          message.channelId,
          message.id,
        ].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(keyword);
      })
    : historyMessages;
  if (!filtered.length) {
    root.innerHTML = '<div class="empty-state"><strong>没有匹配筛选条件的消息</strong><p>请调整或清空筛选关键词以查看全部已加载消息。</p></div>';
    return;
  }
  const frag = document.createDocumentFragment();
  let order = 0;
  for (const message of filtered) {
    const item = document.createElement('article'); item.className = 'message-item';
    item.style.setProperty('--i', String(order++));
    const meta = document.createElement('div'); meta.className = 'message-meta';
    const avatar = document.createElement('span'); avatar.className = 'avatar-fallback'; avatar.textContent = (message.displayName || message.author.username || '?').trim().slice(0, 1).toUpperCase();
    const author = document.createElement('span'); author.className = 'message-author';
    const shownName = message.displayName || message.author.username || '未知用户';
    const localizedName = shownName === '未知用户' ? window.panelI18n.text(shownName) : shownName;
    author.textContent = localizedName;
    if (message.author.username) author.title = `@${message.author.username} · ${message.author.id}`;
    meta.append(avatar, author);
    if (message.author.bot) { const bot = document.createElement('span'); bot.className = 'message-bot'; bot.textContent = 'BOT'; meta.append(bot); }
    const makeLabels = { processing: '处理中', pending: '待处理', not_mentioned: '未提及 Bot', bot_message: 'Bot 消息 · 仅归档', dry_run: 'dry-run · 未发送', empty_after_mention: '提及但无正文', no_enabled_targets: '无启用目标', not_attempted: '未尝试发送', sent: '已发送', partial_failure: '部分失败', failed: '发送失败', routing_conflict: '路由冲突 · 未转发', conflict_resolved: '冲突已处理', routing_error: '路由校验异常 · 已拦截', dedicated_target_unavailable: '专属目标未启用 · 已拦截' };
    const makeState = document.createElement('span');
    if (['routing_conflict', 'conflict_resolved', 'dedicated_target_unavailable'].includes(message.makeStatus)) {
      makeState.className = 'routing-status';
    } else {
      makeState.className = 'message-state';
      if (message.makeStatus === 'sent') makeState.classList.add('state-sent');
      if (message.makeStatus === 'dry_run') makeState.classList.add('state-dry');
      if (['failed', 'partial_failure', 'routing_error'].includes(message.makeStatus)) makeState.classList.add('state-error');
    }
    makeState.textContent = makeLabels[message.makeStatus] || message.makeStatus || '已归档';
    meta.append(makeState);
    if (message.conflictFlag && message.makeStatus !== 'routing_conflict') {
      const warn = document.createElement('span');
      warn.className = 'routing-status';
      warn.textContent = '冲突未转发';
      meta.append(warn);
    }
    const time = document.createElement('time'); time.className = 'message-time'; time.dateTime = message.timestamp; time.textContent = new Date(message.timestamp).toLocaleString('zh-CN', { hour12: false }); meta.append(time);
    const content = document.createElement('div'); content.className = `message-content${message.content ? '' : ' empty'}`; content.textContent = message.contentDisplay || message.content || (message.attachments?.length ? '（无文字内容）' : '（空消息）');
    const detail = document.createElement('div'); detail.className = 'message-detail';
    const receiptLabels = { sent: '已回执', failed: '回执失败', not_sent: '未回执', pending: '回执中' };
    detail.textContent = `频道 / Thread ${message.channelId} · 消息 ${message.id} · ${receiptLabels[message.receiptStatus] || '回执状态未知'} · ${message.makeTargetCount || 0} 个目标${message.routingManager ? ` · 归属 ${message.routingManager}` : ''}`;
    if (message.conflictFlag && canManageOperations()) {
      const resolveLink = document.createElement('a');
      resolveLink.className = 'message-conflict-link';
      resolveLink.href = '/routing.html';
      resolveLink.textContent = '前往志愿者路由确认归属 →';
      detail.append(resolveLink);
    }
    item.append(meta, content, detail);
    if (message.attachments?.length) {
      const files = document.createElement('div'); files.className = 'attachments';
      for (const attachment of message.attachments) {
        try {
          const link = document.createElement('a'); const href = new URL(attachment.url);
          if (href.protocol !== 'https:') continue;
          link.href = href.toString(); link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = `附件 · ${attachment.filename}${attachment.size ? ` (${Math.ceil(attachment.size / 1024)} KB)` : ''}`; files.append(link);
        } catch { /* ignore malformed remote URLs */ }
      }
      if (files.childElementCount) item.append(files);
    }
    frag.append(item);
  }
  root.append(frag);
}
$('#history-load')?.addEventListener('click', () => { resetHistory(); fetchHistory(false); });
$('#history-older')?.addEventListener('click', () => fetchHistory(true));
$('#history-search')?.addEventListener('input', () => { if (historyMessages.length) renderHistory(); });

function formatAuditTime(ts) {
  try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch { return ts; }
}

async function loadPasswordHistory() {
  const root = $('#pw-history-list');
  if (!root) return;
  root.replaceChildren();
  try {
    const data = await api('/api/password-history');
    const items = data.history || [];
    if (!items.length) {
      root.innerHTML = '<div class="empty-state"><strong>暂无轮换记录</strong><p>修改密码后会在此显示最近记录。</p></div>';
      return;
    }
    const labels = {
      setup: '初始化创建',
      create: '创建账户',
      self: '本人修改',
      'admin-reset': '上级重置',
      import: '历史导入',
    };
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'audit-row';
      const action = document.createElement('strong');
      action.textContent = labels[item.action] || item.action;
      const time = document.createElement('time');
      time.textContent = formatAuditTime(item.createdAt);
      row.append(action, time);
      root.append(row);
    }
  } catch (e) {
    root.innerHTML = '<div class="form-error"></div>';
    root.firstChild.textContent = e.message;
  }
}

let auditEvents = [];
let auditBeforeId = null;
let auditHasMore = false;
const AUDIT_PAGE_SIZE = 50;
const AUDIT_ACTION_LABELS = Object.freeze({
  'auth.login': '账号登录',
  'auth.logout': '账号退出',
  'password.changed': '修改密码',
  'user.create': '创建账户',
  'user.update': '更新账户',
  'user.delete': '删除账户',
  'setup.complete': '初始化部署完成',
  'config.update': '更新 Bot 配置',
  'config.message_language': '更改消息语言',
  'security_mode.enable': '开启安全模式',
  'security_mode.disable': '关闭安全模式',
  'root_credential.created': '生成 Root 凭据',
  'root_credential.reveal': '领取 Root 凭据',
  'root_credential.claimed': 'Root 凭据已领取',
  'routing.import': '导入志愿者路由表',
  'routing.upsert': '更新志愿者路由',
  'routing.delete': '删除志愿者路由',
  'routing.conflict_resolved': '处理路由冲突',
});

function renderAuditLog() {
  const root = $('#audit-list');
  if (!root) return;
  root.replaceChildren();
  if (!auditEvents.length) {
    root.innerHTML = '<div class="empty-state"><strong>暂无操作记录</strong><p>登录、改密、账户与安全设置操作会记录在此。</p></div>';
    return;
  }
  const keyword = String($('#audit-search')?.value || '').trim().toLowerCase();
  const filtered = keyword
    ? auditEvents.filter((event) => {
        const label = AUDIT_ACTION_LABELS[event.action] || event.action || '';
        const enLabel = window.panelI18n ? window.panelI18n.text(label) : '';
        const hay = [label, enLabel, event.action, event.actor, event.target, event.result].filter(Boolean).join(' ').toLowerCase();
        return hay.includes(keyword);
      })
    : auditEvents;
  if (!filtered.length) {
    root.innerHTML = '<div class="empty-state"><strong>没有匹配筛选条件的操作记录</strong><p>请调整或清空筛选关键词。</p></div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const event of filtered) {
    const row = document.createElement('div');
    row.className = 'audit-row';
    const action = document.createElement('strong');
    const label = AUDIT_ACTION_LABELS[event.action] || event.action;
    action.textContent = label;
    if (event.result === 'denied') action.classList.add('danger-text');
    const meta = document.createElement('span');
    meta.className = 'audit-meta';
    const who = event.actor || '—';
    meta.textContent = `${who}${event.target ? ` → ${event.target}` : ''} · ${formatAuditTime(event.ts)}`;
    row.append(action, meta);
    frag.append(row);
  }
  root.append(frag);
}

async function loadAuditLog(older = false) {
  const root = $('#audit-list');
  if (!root || !canManageOperations()) return;
  if (older && (!auditBeforeId || !auditHasMore)) return;
  const button = older ? $('#audit-older') : $('#refresh-audit');
  if (button) button.disabled = true;
  try {
    const params = new URLSearchParams({ limit: String(AUDIT_PAGE_SIZE) });
    if (older && auditBeforeId) params.set('beforeId', String(auditBeforeId));
    const data = await api(`/api/audit?${params}`);
    const events = data.events || [];
    if (!older) auditEvents = events;
    else auditEvents = auditEvents.concat(events);
    auditHasMore = events.length >= AUDIT_PAGE_SIZE;
    auditBeforeId = events.length ? events[events.length - 1].id : null;
    renderAuditLog();
    const countEl = $('#audit-count');
    if (countEl) {
      countEl.textContent = auditEvents.length
        ? `已加载 ${auditEvents.length} 条操作记录`
        : '暂无操作记录';
    }
    const olderBtn = $('#audit-older');
    if (olderBtn) olderBtn.disabled = !auditHasMore;
  } catch (e) {
    root.innerHTML = '<div class="form-error"></div>';
    root.firstChild.textContent = e.message;
  } finally {
    if (button) button.disabled = button === $('#audit-older') ? !auditHasMore : false;
  }
}

$('#refresh-pw-history')?.addEventListener('click', loadPasswordHistory);
$('#refresh-audit')?.addEventListener('click', () => loadAuditLog(false));
$('#audit-older')?.addEventListener('click', () => loadAuditLog(true));
$('#audit-search')?.addEventListener('input', () => { if (auditEvents.length) renderAuditLog(); });

let accountMiddleManagers = [];

function renderAccountCreateOptions() {
  const roleSel = $('#new-user-role');
  const supervisorWrap = $('#new-user-supervisor-wrap');
  const supervisorSel = $('#new-user-supervisor');
  if (!roleSel) return;
  const previousRole = roleSel.value;
  roleSel.replaceChildren();
  const roles = isBossUser()
    ? [['manager', '管理者'], ['middle', '中层'], ['boss', 'BOSS']]
    : [['manager', '管理者']];
  for (const [value, label] of roles) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    roleSel.append(opt);
  }
  roleSel.value = roles.some(([value]) => value === previousRole) ? previousRole : 'manager';
  roleSel.disabled = !isBossUser();
  if (supervisorSel) {
    const previousSupervisor = supervisorSel.value;
    supervisorSel.replaceChildren();
    const unassigned = document.createElement('option');
    unassigned.value = '';
    unassigned.textContent = '未分配（仅 BOSS 可见）';
    supervisorSel.append(unassigned);
    for (const middle of accountMiddleManagers) {
      const opt = document.createElement('option');
      opt.value = middle.username;
      opt.textContent = middle.username;
      supervisorSel.append(opt);
    }
    if ([...supervisorSel.options].some((opt) => opt.value === previousSupervisor)) {
      supervisorSel.value = previousSupervisor;
    }
  }
  if (supervisorWrap) {
    supervisorWrap.hidden = !isBossUser() || roleSel.value !== 'manager';
  }
}

$('#new-user-role')?.addEventListener('change', renderAccountCreateOptions);

let accountUsers = [];

function renderUserList() {
  const root = $('#user-list');
  if (!root) return;
  const countEl = $('#accounts-total-count');
  const keyword = String($('#accounts-search')?.value || '').trim().toLowerCase();
  const roleFilter = String($('#accounts-role-filter')?.value || '').trim();
  const filtered = accountUsers.filter((user) => {
    if (roleFilter && user.role !== roleFilter) return false;
    if (!keyword) return true;
    return [user.username, user.supervisorUsername, roleLabel(user.role)].filter(Boolean).join(' ').toLowerCase().includes(keyword);
  });
  if (countEl) {
    countEl.textContent = (keyword || roleFilter)
      ? `显示 ${filtered.length} / ${accountUsers.length} 个账户`
      : `${accountUsers.length} 个账户`;
  }
  root.replaceChildren();
  if (!filtered.length) {
    root.innerHTML = `<div class="empty-state"><strong>${accountUsers.length ? '没有匹配的面板账户' : '暂无可管理的面板账户'}</strong><p>${accountUsers.length ? '请调整搜索关键词或角色筛选条件' : '点击右上角“创建面板账户”即可添加新账户'}</p></div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const user of filtered) {
      const row = document.createElement('div'); row.className = 'user-row';
      const info = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = user.username;
      const status = document.createElement('small');
      status.textContent = user.disabled ? '已停用' : '可登录';
      info.append(name, status);
      if (user.role === 'manager') {
        const supervisor = document.createElement('small');
        supervisor.textContent = user.supervisorUsername
          ? `上级中层：${user.supervisorUsername}`
          : '上级中层：未分配（仅 BOSS 可见）';
        info.append(supervisor);
      }
      const role = document.createElement('span'); role.className = 'role-tag'; role.textContent = roleLabel(user.role);
      const actions = document.createElement('div'); actions.className = 'user-actions';
      if (user.username !== currentUser.username) {
        if (isBossUser()) {
          const roleSel = document.createElement('select');
          roleSel.className = 'user-account-select';
          roleSel.setAttribute('aria-label', `${user.username} 的角色`);
          for (const [value, label] of [['manager', '管理者'], ['middle', '中层'], ['boss', 'BOSS']]) {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = label;
            roleSel.append(opt);
          }
          roleSel.value = user.role;
          roleSel.addEventListener('change', async () => {
            roleSel.disabled = true;
            try {
              await api(`/api/users/${encodeURIComponent(user.username)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                  role: roleSel.value,
                  supervisorUsername: roleSel.value === 'manager' ? (user.supervisorUsername || null) : null,
                }),
              });
              await loadUsers();
              showToast('账号角色已更新，相关会话已撤销。', { title: TOAST_SOURCE.accounts, type: 'success' });
            } catch (e) {
              roleSel.value = user.role;
              roleSel.disabled = false;
              showToast(e.message, { title: TOAST_SOURCE.accounts, type: 'error' });
            }
          });
          actions.append(roleSel);
          if (user.role === 'manager') {
            const supervisorSel = document.createElement('select');
            supervisorSel.className = 'user-account-select';
            supervisorSel.setAttribute('aria-label', `${user.username} 的上级中层`);
            const unassigned = document.createElement('option');
            unassigned.value = '';
            unassigned.textContent = '未分配';
            supervisorSel.append(unassigned);
            for (const middle of accountMiddleManagers) {
              const opt = document.createElement('option');
              opt.value = middle.username;
              opt.textContent = `上级：${middle.username}`;
              supervisorSel.append(opt);
            }
            supervisorSel.value = user.supervisorUsername || '';
            supervisorSel.addEventListener('change', async () => {
              supervisorSel.disabled = true;
              try {
                await api(`/api/users/${encodeURIComponent(user.username)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ supervisorUsername: supervisorSel.value || null }),
                });
                await loadUsers();
                showToast('管理者上级中层已更新。', { title: TOAST_SOURCE.accounts, type: 'success' });
              } catch (e) {
                supervisorSel.value = user.supervisorUsername || '';
                supervisorSel.disabled = false;
                showToast(e.message, { title: TOAST_SOURCE.accounts, type: 'error' });
              }
            });
            actions.append(supervisorSel);
          }
        }
        const toggle = document.createElement('button'); toggle.className = `button ${user.disabled ? 'secondary' : 'subtle'}`; toggle.textContent = user.disabled ? '启用' : '停用';
        toggle.addEventListener('click', async () => {
          try {
            await api(`/api/users/${encodeURIComponent(user.username)}`, { method: 'PATCH', body: JSON.stringify({ disabled: !user.disabled }) });
            await loadUsers();
            showToast(user.disabled ? '账户已启用' : '账户已停用', { title: TOAST_SOURCE.accounts, type: 'success' });
          } catch (e) { showToast(e.message, { title: TOAST_SOURCE.accounts, type: 'error' }); }
        });
        actions.append(toggle);
        const remove = document.createElement('button'); remove.className = 'button subtle danger-text'; remove.textContent = '删除';
        remove.addEventListener('click', async () => {
          if (!window.confirm(window.panelI18n.text(`确定删除账户“${user.username}”吗？该账户将无法再登录；此操作不可撤销，但不会删除消息历史。`))) return;
          remove.disabled = true;
          try {
            await api(`/api/users/${encodeURIComponent(user.username)}`, { method: 'DELETE' });
            await loadUsers();
            showToast('账户已删除，消息历史未受影响。', { title: TOAST_SOURCE.accounts, type: 'success' });
          } catch (e) { remove.disabled = false; showToast(e.message, { title: TOAST_SOURCE.accounts, type: 'error' }); }
        });
        actions.append(remove);
      }
      row.append(info, role, actions);
      frag.append(row);
  }
  root.append(frag);
}

async function loadUsers() {
  if (!canManageAccounts()) return;
  try {
    const data = await api('/api/users');
    accountUsers = data.users || [];
    accountMiddleManagers = data.middleManagers || [];
    renderAccountCreateOptions();
    renderUserList();
  } catch (e) { showToast(e.message, { title: TOAST_SOURCE.accounts, type: 'error' }); }
}
$('#refresh-users')?.addEventListener('click', loadUsers);
$('#accounts-search')?.addEventListener('input', renderUserList);
$('#accounts-role-filter')?.addEventListener('change', renderUserList);
$('#add-user-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = $('#new-user-password').value;
  try {
    const material = await window.loginCrypto.makeLoginMaterial(password);
    const role = $('#new-user-role').value;
    await api('/api/users', { method: 'POST', body: JSON.stringify({
      username: $('#new-username').value.trim(),
      loginSalt: material.loginSalt,
      loginVerifier: material.loginVerifier,
      role,
      supervisorUsername: role === 'manager'
        ? (isMiddleUser() ? currentUser.username : ($('#new-user-supervisor')?.value || null))
        : null,
    }) });
    event.target.reset();
    renderAccountCreateOptions();
    await loadUsers();
    showToast('账户已创建。请通过安全渠道告知临时密码，并提醒用户首次登录后修改。', { title: TOAST_SOURCE.accounts, type: 'success' });
  } catch (e) { showToast(e.message, { title: TOAST_SOURCE.accounts, type: 'error' }); }
});
function isFounderUser() { return ['root', 'founder', 'boss'].includes(currentUser?.role); }
function syncIdleTimeoutCard() {
  const card = $('#idle-timeout-card');
  if (card) card.hidden = !isFounderUser();
  const input = $('#idle-timeout-minutes');
  if (input) input.value = String(idleLogoutMinutes);
}
$('#idle-timeout-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#idle-timeout-minutes');
  const minutes = Number(input?.value);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) {
    showToast('会话空闲时长须为 5–1440 分钟的整数', { type: 'error' });
    return;
  }
  try {
    const result = await api('/api/session/idle-timeout', {
      method: 'POST',
      body: JSON.stringify({ idleLogoutMinutes: minutes }),
    });
    applyPanelSettings(result.panelSettings);
    lastInteractionAt = Date.now();
    showToast(result.changed ? '会话空闲时长已更新。' : '会话空闲时长未发生变化。');
  } catch (error) { showToast(error.message, { type: 'error' }); }
});
$('#password-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const newPassword = $('#new-password').value;
  if (newPassword !== $('#confirm-password').value) {
    showToast('两次输入的密码不一致', { title: TOAST_SOURCE.password, type: 'error' });
    return;
  }
  try {
    const currentPassword = $('#current-password').value;
    const [proof, saltsInfo] = await Promise.all([
      window.loginCrypto.provePassword(currentUser.username, currentPassword, api),
      api('/api/password-history/salts').catch(() => ({ salts: [], iterations: 250000 })),
    ]);
    let result;
    if (proof.legacy) {
      result = await api('/api/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
        allow401: true,
      });
    } else {
      const material = await window.loginCrypto.makeLoginMaterial(newPassword);
      const priorVerifiersCheck = await window.loginCrypto.derivePriorVerifiers(
        newPassword,
        saltsInfo.salts || [],
        saltsInfo.iterations || 250000,
      );
      result = await api('/api/change-password', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: proof.challengeId,
          proof: proof.proof,
          newLoginSalt: material.loginSalt,
          newLoginVerifier: material.loginVerifier,
          priorVerifiersCheck,
        }),
        allow401: true,
      });
    }
    if (result?.csrf) csrfToken = result.csrf;
    event.target.reset();
    loadPasswordHistory();
    showToast('密码已更新。', { title: TOAST_SOURCE.password, type: 'success' });
  } catch (e) { showToast(e.message, { title: TOAST_SOURCE.password, type: 'error' }); }
});

let routingData = null;

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function renderRoutingSelectors() {
  if (!routingData) return;
  const managers = routingData.managers || [];
  const boss = Boolean(routingData.isBoss);
  const defaultWrap = $('#routing-default-manager-wrap');
  const routeMgrWrap = $('#route-manager-wrap');
  const defaultSel = $('#routing-default-manager');
  const routeMgrSel = $('#route-manager-select');
  const whSel = $('#route-webhook-select');
  const scopePill = $('#routing-viewer-scope');

  if (scopePill) {
    scopePill.textContent = boss
      ? 'BOSS 全局视角'
      : routingData.viewerRole === 'middle'
        ? `中层视角 · ${routingData.viewerUsername}`
        : `管理者视角 · ${routingData.viewerUsername}`;
  }
  const showManagerSelectors = boss || routingData.viewerRole === 'middle';
  if (defaultWrap) defaultWrap.hidden = !showManagerSelectors;
  if (routeMgrWrap) routeMgrWrap.hidden = !showManagerSelectors;

  const fillManagers = (sel) => {
    if (!sel) return;
    const prev = sel.value;
    sel.replaceChildren();
    if (!managers.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无可选管理者';
      sel.append(opt);
      sel.value = '';
      return;
    }
    for (const m of managers) {
      const opt = document.createElement('option');
      opt.value = m.username;
      opt.textContent = m.supervisorUsername
        ? `${m.username} (${roleLabel(m.role)} · 上级 ${m.supervisorUsername})`
        : `${m.username} (${roleLabel(m.role)} · 未分配)`;
      sel.append(opt);
    }
    if (prev && managers.some((m) => m.username === prev)) sel.value = prev;
    else sel.value = managers[0].username;
  };
  fillManagers(defaultSel);
  fillManagers(routeMgrSel);

  if (whSel) {
    const prev = whSel.value;
    whSel.innerHTML = '<option value="">跟随全部已启用目标</option>';
    for (const w of routingData.webhookTargets || []) {
      const opt = document.createElement('option');
      opt.value = w.id;
      opt.textContent = `${w.name}${w.ownerUsername ? `（负责管理者：${w.ownerUsername}）` : ''}${w.enabled ? '' : '（未启用）'}`;
      whSel.append(opt);
    }
    if (prev) whSel.value = prev;
  }
}

function renderRoutingMetrics() {
  if (!routingData) return;
  const routes = routingData.routes || [];
  const conflictUsers = routingData.conflictUsers || [];
  const conflictMsgs = routingData.conflictMessages || [];
  const alerts = routingData.dedicatedTargetAlerts || [];

  const setNum = (id, value) => {
    const el = $(id);
    if (el) el.textContent = String(value);
  };
  setNum('#routing-stat-total', routes.length);
  setNum('#routing-stat-conflict-users', conflictUsers.length);
  setNum('#routing-stat-conflict-msgs', conflictMsgs.length);
  setNum('#routing-stat-alerts', alerts.length);
}

function renderDedicatedTargetAlerts() {
  const root = $('#dedicated-target-alert-list');
  const pill = $('#dedicated-alert-count-pill');
  const card = $('#dedicated-target-alerts-card');
  if (!root || !routingData) return;
  const list = routingData.dedicatedTargetAlerts || [];
  if (card) card.classList.toggle('is-clear', !list.length);
  if (pill) {
    pill.hidden = !list.length;
    pill.textContent = `${list.length} 条`;
  }
  root.replaceChildren();
  if (!list.length) {
    root.innerHTML = '<div class="routing-clear-state">专属 Webhook 通道状态正常，当前无停发告警</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const msg of list) {
    const card = document.createElement('article');
    card.className = 'conflict-card';
    const head = document.createElement('div');
    head.className = 'conflict-card-head';
    const warn = document.createElement('span');
    warn.className = 'routing-status';
    warn.textContent = '专属目标失效 · 已停发';
    const author = document.createElement('strong');
    author.textContent = msg.displayName || msg.volunteerName || '未知志愿者';
    const mgr = document.createElement('span');
    mgr.className = 'routing-status';
    mgr.textContent = `负责管理者：${msg.routingManager || '未分配'}`;
    const time = document.createElement('time');
    time.className = 'message-time';
    time.textContent = formatAuditTime(msg.timestamp);
    head.append(warn, author, mgr, time);
    const body = document.createElement('div');
    body.className = 'conflict-card-content';
    body.textContent = msg.contentDisplay || msg.content || '（空消息）';
    card.append(head, body);
    frag.append(card);
  }
  root.append(frag);
}

function renderConflictMessages() {
  const root = $('#conflict-message-list');
  const pill = $('#conflict-msg-count-pill');
  const card = $('#conflict-messages-card');
  if (!root || !routingData) return;
  const list = routingData.conflictMessages || [];
  if (card) card.classList.toggle('is-clear', !list.length);
  if (pill) {
    pill.hidden = !list.length;
    pill.textContent = `${list.length} 条待确认`;
  }
  root.replaceChildren();
  if (!list.length) {
    root.innerHTML = '<div class="routing-clear-state">暂无待处理冲突消息</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const msg of list) {
    const card = document.createElement('article');
    card.className = 'conflict-card';
    const head = document.createElement('div');
    head.className = 'conflict-card-head';
    const warn = document.createElement('span');
    warn.className = 'routing-status';
    warn.textContent = '冲突未转发';
    const author = document.createElement('strong');
    author.textContent = `${msg.displayName} (UserID: ${msg.userId})`;
    const mgrInfo = document.createElement('span');
    mgrInfo.className = 'routing-status';
    mgrInfo.textContent = `涉及管理者：${(msg.conflictManagers || []).join(' / ') || '多位管理者'}`;
    const time = document.createElement('time');
    time.className = 'message-time';
    time.textContent = formatAuditTime(msg.timestamp);
    head.append(warn, author, mgrInfo, time);

    const body = document.createElement('div');
    body.className = 'conflict-card-content';
    body.textContent = msg.contentDisplay || msg.content || '（空消息）';

    const bar = document.createElement('div');
    bar.className = 'conflict-resolve-bar';
    const hint = document.createElement('span');
    hint.className = 'field-hint';
    hint.textContent = `消息 ID: ${msg.id} · 频道: ${msg.channelId}`;

    const controls = document.createElement('div');
    controls.className = 'conflict-resolve-controls';
    const sel = document.createElement('select');
    const bossViewer = Boolean(routingData.isBoss);
    const viewerLower = String(routingData.viewerUsername || '').toLowerCase();
    const scopedManagers = new Set((routingData.managers || []).map((m) => String(m.username).toLowerCase()));
    const rawCandidates = (msg.conflictManagers && msg.conflictManagers.length)
      ? msg.conflictManagers
      : (routingData.managers || []).map((m) => m.username);
    const allCandidatesInScope = rawCandidates.every((m) => scopedManagers.has(String(m).toLowerCase()));
    let candidates = rawCandidates;
    let canResolve = bossViewer;
    if (routingData.viewerRole === 'manager') {
      // A manager involved in the conflict may claim the volunteer for
      // themselves or give them to the peer; the claim is audit-logged.
      candidates = rawCandidates;
      canResolve = rawCandidates.some((m) => String(m).toLowerCase() === viewerLower);
    } else if (routingData.viewerRole === 'middle') {
      // A middle may decide only conflicts wholly inside their branch.
      canResolve = allCandidatesInScope;
      if (!canResolve) candidates = [];
    }
    for (const mgr of candidates) {
      const opt = document.createElement('option');
      opt.value = mgr;
      opt.textContent = String(mgr).toLowerCase() === viewerLower ? `归属：${mgr}（我自己认领）` : `归属：${mgr}`;
      sel.append(opt);
    }
    const syncLabel = document.createElement('label');
    syncLabel.className = 'toggle';
    const syncCheck = document.createElement('input');
    syncCheck.type = 'checkbox';
    syncCheck.checked = true;
    const syncText = document.createElement('span');
    syncText.textContent = '同步清理重复路由';
    syncLabel.append(syncCheck, syncText);

    const btn = document.createElement('button');
    btn.className = 'button primary';
    btn.type = 'button';
    btn.textContent = canResolve ? '确认归属' : '跨中层冲突 · 仅 BOSS 可处理';
    btn.disabled = !canResolve;
    sel.disabled = !canResolve;
    syncCheck.disabled = !canResolve;
    sel.hidden = !canResolve;
    syncLabel.hidden = !canResolve;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api('/api/routing/resolve', {
          method: 'POST',
          body: JSON.stringify({
            userId: msg.userId,
            messageId: msg.id,
            targetManager: sel.value,
            resolveRouting: syncCheck.checked,
          }),
        });
        showToast(`已确认归属给 ${sel.value}，冲突标记已解除。`, { title: TOAST_SOURCE.routing, type: 'success' });
        await loadRouting();
      } catch (e) {
        btn.disabled = false;
        showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
      }
    });
    controls.append(sel, syncLabel, btn);
    bar.append(hint, controls);
    card.append(head, body, bar);
    frag.append(card);
  }
  root.append(frag);
}

function renderRoutingList() {
  const root = $('#routing-list');
  const totalPill = $('#routing-total-pill');
  const tableHead = $('#routing-table-head');
  if (!root || !routingData) return;
  const all = routingData.routes || [];
  if (totalPill) {
    const conflictCount = (routingData.conflictUsers || []).length;
    totalPill.textContent = conflictCount ? `${all.length} 条映射 · ${conflictCount} 个冲突` : `${all.length} 条映射`;
  }
  const keyword = String($('#routing-search')?.value || '').trim().toLowerCase();
  const onlyConflicts = Boolean($('#routing-only-conflicts')?.checked);
  const filtered = all.filter((r) => {
    if (onlyConflicts && !r.conflict) return false;
    if (!keyword) return true;
    return [r.userId, r.volunteerName, r.displayName, r.username, r.managerUsername, r.note].filter(Boolean).join(' ').toLowerCase().includes(keyword);
  });

  if (tableHead) tableHead.hidden = !filtered.length;
  root.replaceChildren();
  if (!filtered.length) {
    root.innerHTML = `<div class="empty-state"><strong>${all.length ? '没有匹配的路由记录' : '尚未导入志愿者路由名单'}</strong><p>${all.length ? '调整搜索关键词或关闭“仅看冲突”即可查看全部条目' : '在右侧上传 .xlsx 表格或添加单条映射，导入后自动保存至数据库'}</p></div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const r of filtered) {
    const row = document.createElement('div');
    row.className = 'routing-row';

    const col1 = document.createElement('div');
    const uid = document.createElement('div');
    uid.className = 'routing-row-uid';
    uid.textContent = r.displayName || r.volunteerName || r.userId;
    if (r.username) uid.title = `@${r.username}`;
    const sub = document.createElement('span');
    sub.className = 'routing-row-sub';
    sub.textContent = `${r.userId}${r.note ? ` · ${r.note}` : ''}`;
    col1.append(uid, sub);

    const col2 = document.createElement('div');
    col2.className = 'routing-row-manager';
    const mgrTag = document.createElement('span');
    mgrTag.className = 'role-tag';
    mgrTag.textContent = r.managerUsername;
    mgrTag.title = r.managerUsername;
    col2.append(mgrTag);

    const col3 = document.createElement('div');
    col3.className = 'routing-status';
    col3.textContent = r.conflict ? `冲突 (${r.conflictManagers.join(' / ')})` : '唯一归属';

    const col4 = document.createElement('div');
    col4.className = 'routing-row-actions';
    const bossViewer = Boolean(routingData.isBoss);
    const viewerLower = String(routingData.viewerUsername || '').toLowerCase();
    const scopedManagers = new Set((routingData.managers || []).map((m) => String(m.username).toLowerCase()));
    const isOwnRoute = r.managerUsername.toLowerCase() === viewerLower;
    const routeInScope = bossViewer || scopedManagers.has(r.managerUsername.toLowerCase());
    const conflictInScope = (r.conflictManagers || []).every(
      (m) => scopedManagers.has(String(m).toLowerCase()),
    );
    const canResolveRoute = bossViewer
      || (routingData.viewerRole === 'manager' && !isOwnRoute)
      || (routingData.viewerRole === 'middle' && conflictInScope);
    if (r.conflict && canResolveRoute) {
      const resolveBtn = document.createElement('button');
      resolveBtn.className = 'button secondary';
      resolveBtn.type = 'button';
      resolveBtn.textContent = `归属给 ${r.managerUsername}`;
      resolveBtn.addEventListener('click', async () => {
        const confirmPrompt = `确认将 UserID ${r.userId} 唯一归属给管理者“${r.managerUsername}”，并移除其他冲突名单中的该 UserID？`;
        if (!window.confirm(window.panelI18n ? window.panelI18n.text(confirmPrompt) : confirmPrompt)) return;
        resolveBtn.disabled = true;
        try {
          await api('/api/routing/resolve', {
            method: 'POST',
            body: JSON.stringify({ userId: r.userId, targetManager: r.managerUsername, resolveRouting: true }),
          });
          showToast(`已将 ${r.userId} 确认归属给 ${r.managerUsername}。`, { title: TOAST_SOURCE.routing, type: 'success' });
          await loadRouting();
        } catch (e) {
          resolveBtn.disabled = false;
          showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
        }
      });
      col4.append(resolveBtn);
    }
    if (routeInScope) {
      const delBtn = document.createElement('button');
      delBtn.className = 'button subtle danger-text';
      delBtn.type = 'button';
      delBtn.textContent = '移除';
      delBtn.addEventListener('click', async () => {
        delBtn.disabled = true;
        try {
          await api(`/api/routing/entries/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
          showToast('已移除志愿者路由记录。', { title: TOAST_SOURCE.routing, type: 'success' });
          await loadRouting();
        } catch (e) {
          delBtn.disabled = false;
          showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
        }
      });
      col4.append(delBtn);
    }

    row.append(col1, col2, col3, col4);
    frag.append(row);
  }
  root.append(frag);
}

async function loadRouting() {
  if (!canManageOperations()) return;
  try {
    routingData = await api('/api/routing');
    renderRoutingSelectors();
    renderRoutingMetrics();
    renderConflictMessages();
    renderDedicatedTargetAlerts();
    renderRoutingList();
  } catch (e) {
    showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
  }
}

document.querySelectorAll('[data-intake-tab]').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.intakeTab;
    document.querySelectorAll('[data-intake-tab]').forEach((btn) => {
      const active = btn.dataset.intakeTab === target;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-intake-pane]').forEach((pane) => {
      const active = pane.dataset.intakePane === target;
      pane.classList.toggle('active', active);
      pane.hidden = !active;
    });
  });
});

function setupRoutingExpansion() {
  const restore = $('#routing-restore');
  if (!restore) return;
  const main = $('#main-content');
  $('.top-actions').prepend(restore);
  const button = $('.routing-expand');
  const card = $('.routing-roster-card');
  let pageOffset = 0;
  let motion;

  function toggle(expanding) {
    const before = card.getBoundingClientRect();
    motion?.cancel();
    if (expanding) pageOffset = main.scrollTop;
    document.body.classList.toggle('roster-expanded', expanding);
    restore.hidden = !expanding;
    main.scrollTop = expanding ? 0 : pageOffset;
    (expanding ? restore : button).focus({ preventScroll: true });

    const after = card.getBoundingClientRect();
    if (reduceMotion() || !after.width || !after.height) return;
    const dx = before.left - after.left;
    const dy = before.top - after.top;
    const sx = before.width / after.width;
    const sy = before.height / after.height;
    motion = card.animate([
      { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
      { transform: 'none' },
    ], { duration: 300, easing: 'cubic-bezier(.22, 1, .36, 1)' });
  }

  button.addEventListener('click', () => toggle(true));
  restore.addEventListener('click', () => toggle(false));
  document.addEventListener('keydown', (event) => {
    if (!restore.hidden && event.key === 'Escape' && !event.defaultPrevented) toggle(false);
  });
}
setupRoutingExpansion();

$('#refresh-routing')?.addEventListener('click', loadRouting);
$('#routing-search')?.addEventListener('input', renderRoutingList);
$('#routing-only-conflicts')?.addEventListener('change', renderRoutingList);

let importPreviewState = null;

function importFieldLabel(field) {
  return {
    volunteerName: '志愿者', userId: 'UserID', manager: '管理者',
    middle: '中层', webhookTargetId: 'Make 目标 ID', note: '备注',
  }[field] || field;
}

function renderImportPreview(data, filePayload) {
  const root = $('#routing-import-preview');
  if (!root) return;
  root.replaceChildren();
  importPreviewState = { ...data, filePayload };
  const status = $('#routing-import-summary');
  if (status) status.textContent = data.needsMapping
    ? '请先指定字段映射。'
    : `预览已生成：自动匹配 ${data.summary.matched} 行，待确认 ${data.summary.pending} 行。确认前不会写入。`;

  const mappingWrap = document.createElement('div');
  mappingWrap.className = 'routing-import-mapping';
  const mappingTitle = document.createElement('p');
  mappingTitle.className = 'field-hint';
  mappingTitle.textContent = '字段映射（自动识别，可手动调整后重新预览）：';
  mappingWrap.append(mappingTitle);
  const mappingSelects = {};
  for (const field of ['volunteerName', 'userId', 'manager', 'middle', 'webhookTargetId']) {
    const label = document.createElement('label');
    label.textContent = importFieldLabel(field);
    const sel = document.createElement('select');
    sel.dataset.importField = field;
    const none = document.createElement('option');
    none.value = '-1'; none.textContent = '（无此列）';
    sel.append(none);
    (data.headers || []).forEach((header, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      opt.textContent = header || `第 ${idx + 1} 列`;
      if (header) opt.dataset.noI18n = '';
      sel.append(opt);
    });
    sel.value = String(data.mapping?.[field] ?? -1);
    mappingSelects[field] = sel;
    label.append(sel);
    mappingWrap.append(label);
  }
  const remapBtn = document.createElement('button');
  remapBtn.type = 'button';
  remapBtn.className = 'button secondary';
  remapBtn.textContent = '按此映射重新预览';
  remapBtn.addEventListener('click', async () => {
    const mapping = { ...(data.mapping || {}) };
    for (const [field, sel] of Object.entries(mappingSelects)) mapping[field] = Number(sel.value);
    remapBtn.disabled = true;
    try {
      const next = await api('/api/routing/import/preview', {
        method: 'POST',
        body: JSON.stringify({ ...filePayload, mapping }),
      });
      renderImportPreview(next, filePayload);
    } catch (e) {
      showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
    } finally { remapBtn.disabled = false; }
  });
  mappingWrap.append(remapBtn);
  root.append(mappingWrap);

  if (data.needsMapping) {
    const hint = document.createElement('p');
    hint.className = 'field-hint';
    hint.textContent = '没识别出志愿者或 UserID 列，请在上面指定后重新预览。';
    root.append(hint);
    return;
  }

  const summary = document.createElement('p');
  summary.className = 'field-hint';
  const d = data.diff || {};
  summary.textContent = `共 ${data.summary.total} 行：自动匹配 ${data.summary.matched}，同名待确认 ${data.summary.ambiguous}，匹配不到 ${data.summary.unmatched}，问题行 ${data.summary.invalid}。`
    + `已匹配的记录中，新增 ${(d.added || []).length}，换管理者 ${(d.managerChanged || []).length}，更换目标 ${d.targetChanged || 0}，不变 ${d.unchanged || 0}。`
    + (data.memberDirectorySize ? '' : '成员目录为空：Bot 尚未同步服务器成员，名字匹配不到人，可手动填 UserID。');
  root.append(summary);
  const targetHint = document.createElement('p');
  targetHint.className = 'field-hint';
  targetHint.textContent = '同一志愿者和管理者已有专属目标时，缺少目标列或留空会保留原目标。';
  root.append(targetHint);

  const pendingNumbers = new Set(data.pendingRowNumbers || []);
  const pendingRows = (data.rows || []).filter((row) => pendingNumbers.has(row.rowNumber));
  const reviewList = document.createElement('div');
  reviewList.className = 'routing-review-list';
  reviewList.setAttribute('role', 'region');
  reviewList.setAttribute('aria-label', '待确认行');
  reviewList.tabIndex = 0;
  if (pendingRows.length) root.append(reviewList);
  const resolutionInputs = new Map();
  for (const row of pendingRows) {
    const card = document.createElement('div');
    card.className = 'conflict-card';
    const title = document.createElement('p');
    title.textContent = `第 ${row.rowNumber} 行：${row.volunteerName || '（无姓名）'}`
      + (row.status === 'ambiguous' ? ' — 服务器里有多个同名成员，请选是哪个人' : '')
      + (row.status === 'unmatched' ? ' — 服务器成员里匹配不到，请填 UserID 或跳过' : '')
      + (row.status === 'invalid' ? ' — 缺少姓名与 UserID' : '')
      + (row.needsManagerChoice ? ` — 管理者“${row.managerCell || '（空）'}”未对上面板账号，请指定` : '')
      + (row.needsSupervisorChoice ? ` — 中层“${row.middleCell}”未对上面板账号，请指定上级` : '');
    card.append(title);

    const inputs = { row, card };
    if (row.candidates?.length) {
      for (const candidate of row.candidates) {
        const label = document.createElement('label');
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = `import-candidate-${row.rowNumber}`;
        radio.value = candidate.userId;
        label.append(radio, document.createTextNode(
          ` ${candidate.displayName} (@${candidate.username || ''} · ${candidate.userId})`,
        ));
        card.append(label);
      }
    }
    if (!row.userId && !row.candidates?.length) {
      const label = document.createElement('label');
      label.textContent = '手动填写 UserID';
      const input = document.createElement('input');
      input.type = 'text'; input.inputMode = 'numeric'; input.placeholder = '17–20 位数字';
      label.append(input);
      card.append(label);
      inputs.manualUserId = input;
    }
    const managerLabel = document.createElement('label');
    managerLabel.textContent = '管理者是谁';
    const managerSel = document.createElement('select');
    for (const m of data.managers || []) {
      const opt = document.createElement('option');
      opt.value = m.username; opt.textContent = m.username;
      managerSel.append(opt);
    }
    if (row.managerUsername) managerSel.value = row.managerUsername;
    managerLabel.append(managerSel);
    card.append(managerLabel);
    inputs.managerSel = managerSel;

    const middleLabel = document.createElement('label');
    middleLabel.textContent = '上级中层';
    const middleSel = document.createElement('select');
    const middles = [...(data.middles || [])];
    // Managers may confirm their existing supervisor but cannot reassign one.
    if (isManagerUser() && row.needsSupervisorChoice && !middles.length) {
      const own = data.managers?.find((m) => m.username === row.managerUsername);
      if (own?.supervisorUsername) middles.push({ username: own.supervisorUsername });
    }
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = row.needsSupervisorChoice
      ? (middles.length ? '请选择上级中层' : '没有可选的上级中层，请跳过此行')
      : '（不变更）';
    middleSel.append(noneOpt);
    for (const m of middles) {
      const opt = document.createElement('option');
      opt.value = m.username; opt.textContent = m.username;
      middleSel.append(opt);
    }
    if (row.supervisorUsername) middleSel.value = row.supervisorUsername;
    middleLabel.append(middleSel);
    card.append(middleLabel);
    inputs.middleSel = middleSel;

    const skipLabel = document.createElement('label');
    const skip = document.createElement('input');
    skip.type = 'checkbox';
    skipLabel.append(skip, document.createTextNode(' 跳过这一行'));
    card.append(skipLabel);
    inputs.skip = skip;

    resolutionInputs.set(row.rowNumber, inputs);
    reviewList.append(card);
  }

  const selectedUserId = ({ card, manualUserId }) =>
    card.querySelector('input[type="radio"]:checked')?.value || manualUserId?.value.trim();
  let removalsCheckbox = null;
  if ((d.removed || []).length) {
    const label = document.createElement('label');
    removalsCheckbox = document.createElement('input');
    removalsCheckbox.type = 'checkbox';
    const description = document.createTextNode('');
    label.append(removalsCheckbox, description);
    const updateRemovals = () => {
      const keep = new Set();
      for (const inputs of resolutionInputs.values()) {
        if (inputs.skip.checked) {
          for (const candidate of inputs.row.candidates) keep.add(candidate.userId);
        } else {
          keep.add(selectedUserId(inputs));
        }
        if (inputs.row.userId) keep.add(inputs.row.userId);
      }
      const count = d.removed.filter((r) => !keep.has(r.userId)).length;
      label.hidden = count === 0;
      removalsCheckbox.checked = false;
      description.nodeValue = ` 同时移除名单中未匹配的 ${count} 条记录`;
    };
    for (const { card } of resolutionInputs.values()) {
      card.addEventListener('input', (event) => {
        if (event.target.matches('input')) updateRemovals();
      });
    }
    updateRemovals();
    root.append(label);
  }

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'button primary full';
  confirmBtn.textContent = pendingRows.length ? '处理完待确认后确认导入' : '确认导入';
  confirmBtn.addEventListener('click', async () => {
    if (remapBtn.disabled || Object.entries(mappingSelects).some(
      ([field, sel]) => Number(sel.value) !== (data.mapping[field] ?? -1),
    )) {
      remapBtn.focus();
      showToast('列映射已修改，请重新预览后再确认。', { title: TOAST_SOURCE.routing, type: 'error' });
      return;
    }
    const resolutions = {};
    for (const [rowNumber, inputs] of resolutionInputs) {
      const resolution = { skip: inputs.skip.checked };
      if (!resolution.skip && inputs.row.needsSupervisorChoice && !inputs.middleSel.value) {
        inputs.middleSel.focus();
        showToast(`第 ${rowNumber} 行：请选择上级中层或跳过此行`, { title: TOAST_SOURCE.routing, type: 'error' });
        return;
      }
      resolution.userId = selectedUserId(inputs);
      resolution.managerUsername = inputs.managerSel.value;
      resolution.supervisorUsername = inputs.middleSel.value;
      resolutions[rowNumber] = resolution;
    }
    confirmBtn.disabled = true;
    try {
      const result = await api('/api/routing/import/confirm', {
        method: 'POST',
        body: JSON.stringify({
          previewToken: data.previewToken,
          resolutions,
          applyRemovals: Boolean(removalsCheckbox?.checked),
        }),
      });
      const msg = `导入完成：写入 ${result.imported} 条，跳过 ${result.skipped} 条`
        + (result.removed ? `，移除 ${result.removed} 条` : '')
        + (result.supervisorChanges?.length ? `，更新 ${result.supervisorChanges.length} 位管理者的上级` : '') + '。';
      showToast(msg, { title: TOAST_SOURCE.routing, type: 'success' });
      const summaryEl = $('#routing-import-summary');
      if (summaryEl) summaryEl.textContent = msg;
      root.replaceChildren();
      importPreviewState = null;
      await loadRouting();
    } catch (e) {
      showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
      confirmBtn.disabled = false;
    }
  });
  root.append(confirmBtn);
}

$('#routing-import-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const fileInput = $('#routing-xlsx-file');
  const file = fileInput?.files?.[0];
  if (!file) { showToast('请先选择 .xlsx 文件。', { title: TOAST_SOURCE.routing, type: 'error' }); return; }
  if (!file.name.toLowerCase().endsWith('.xlsx')) { showToast('仅支持 .xlsx 格式的 Excel 文件。', { title: TOAST_SOURCE.routing, type: 'error' }); return; }
  if (file.size > 8 * 1024 * 1024) { showToast('Excel 文件为空或超过 8 MB 限制', { title: TOAST_SOURCE.routing, type: 'error' }); return; }
  const btn = $('#routing-import-submit');
  const summary = $('#routing-import-summary');
  if (btn) btn.disabled = true;
  if (summary) summary.textContent = '正在解析并匹配服务器成员…';
  try {
    const buf = await file.arrayBuffer();
    const filePayload = {
      filename: file.name,
      base64: arrayBufferToBase64(buf),
      defaultManager: $('#routing-default-manager')?.value || '',
    };
    const data = await api('/api/routing/import/preview', {
      method: 'POST',
      body: JSON.stringify(filePayload),
    });
    renderImportPreview(data, filePayload);
  } catch (e) {
    if (summary) summary.textContent = '';
    showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
  } finally {
    if (btn) btn.disabled = false;
  }
});

$('#routing-add-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const selectedManager = $('#route-manager-select')?.value || '';
  if (!isManagerUser() && !selectedManager) {
    showToast('暂无可选管理者，请先创建并分配管理者账号。', { title: TOAST_SOURCE.routing, type: 'error' });
    return;
  }
  try {
    const result = await api('/api/routing/entries', {
      method: 'POST',
      body: JSON.stringify({
        userId: $('#route-user-id').value.trim(),
        volunteerName: $('#route-volunteer-name').value.trim(),
        managerUsername: isManagerUser() ? currentUser.username : selectedManager,
        webhookTargetId: $('#route-webhook-select')?.value || '',
      }),
    });
    event.target.reset();
    showToast('志愿者路由已保存。', { title: TOAST_SOURCE.routing, type: 'success' });
    if (result.conflict) {
      showToast(
        `检测到跨管理者冲突：${result.conflictReason || 'USERID同时存在于两个管理者的名单当中，需要进一步确认是谁的'}`,
        { title: TOAST_SOURCE.routing, type: 'neutral' },
      );
    }
    await loadRouting();
  } catch (e) {
    showToast(e.message, { title: TOAST_SOURCE.routing, type: 'error' });
  }
});

restoreSession();
