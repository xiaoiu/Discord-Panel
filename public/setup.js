'use strict';
(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const t = (value) => (window.panelI18n ? window.panelI18n.text(value) : value);

  const steps = [1, 2, 3, 4];
  let current = 1;
  let dbReady = false;
  let toastTimer = null;

  const SETUP_TOAST_SOURCE = '来自初始化向导';
  const THEME_TOAST_SOURCE = '来自外观主题';
  const MAX_TOAST_STACK = 5;
  function showToast(message, options = false) {
    const stack = $('#toast');
    if (!stack) return;
    const isObj = options && typeof options === 'object';
    const error = isObj ? (options.type === 'error' || Boolean(options.error)) : Boolean(options);
    const type = isObj && ['success', 'warning', 'error', 'info'].includes(options.type)
      ? options.type
      : (error ? 'error' : 'success');
    const customTitle = isObj && options.title ? options.title : null;
    const duration = isObj && Number.isFinite(options.duration) ? options.duration : 4200;

    const slot = document.createElement('div');
    slot.className = 'toast-slot';
    const item = document.createElement('div');
    item.className = `toast-item ${type}${type === 'error' ? '' : (error ? ' error' : '')}`;
    item.innerHTML = `<div class="win10-toast-header"><span class="win10-toast-app-icon" aria-hidden="true"><img src="/discord-symbol.svg" alt="" width="11" height="9"></span><span class="win10-toast-app-name">Discord 志愿者控制台</span><button class="win10-toast-dismiss" type="button" aria-label="关闭通知" title="关闭通知"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 2.2 9.8 9.8M9.8 2.2 2.2 9.8"></path></svg></button></div><div class="win10-toast-body"><strong class="win10-toast-title"></strong><p class="win10-toast-message"></p></div>`;
    item.querySelector('.win10-toast-title').textContent = customTitle || SETUP_TOAST_SOURCE;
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

  function setError(message) {
    const box = $('#setup-error');
    if (!box) return;
    box.textContent = message || '';
  }

  function goTo(step) {
    const form = $('#setup-form');
    if (form) form.dataset.dir = step < current ? 'back' : 'forward';
    current = step;
    for (const n of steps) {
      const panel = $(`.setup-step[data-step="${n}"]`);
      const indicator = $(`[data-step-indicator="${Math.min(n, 3)}"]`);
      if (panel) {
        panel.hidden = n !== step;
        panel.classList.toggle('active', n === step);
      }
      if (indicator && n <= 3) {
        indicator.classList.toggle('active', n === step || (step === 4 && n === 3));
        indicator.classList.toggle('done', n < step);
      }
    }
    setError('');
  }

  function normalizePath(value) {
    return String(value || '').trim().replace(/\\/g, '/');
  }

  function fillDefaults(status) {
    const dbInput = $('#setup-db-path');
    const stateInput = $('#setup-state-dir');
    if (dbInput && !dbInput.value && status?.defaultDbPath) dbInput.value = status.defaultDbPath;
    if (stateInput && !stateInput.value && status?.defaultStateDir) stateInput.value = status.defaultStateDir;
  }

  function readDbForm() {
    return {
      dbPath: normalizePath($('#setup-db-path')?.value),
      stateDir: normalizePath($('#setup-state-dir')?.value),
    };
  }

  function readAdminForm() {
    return {
      username: String($('#setup-admin-username')?.value || ''),
      password: String($('#setup-admin-password')?.value || ''),
      confirmPassword: String($('#setup-admin-confirm')?.value || ''),
    };
  }

  function validateDbForm() {
    const { dbPath, stateDir } = readDbForm();
    if (!dbPath) return '请填写数据库文件路径';
    if (!dbPath.toLowerCase().endsWith('.sqlite') && !dbPath.toLowerCase().endsWith('.db')) {
      return '数据库文件路径应以 .sqlite 或 .db 结尾';
    }
    if (!stateDir) return '请填写数据目录';
    return null;
  }

  function validateAdminForm() {
    const admin = readAdminForm();
    if (!/^[A-Za-z0-9]{2,64}$/.test(admin.username) || admin.username.toLowerCase() === 'root') {
      return '用户名仅限 2–64 位英文字母或数字，不能使用 root';
    }
    if (admin.password.length < 12 || admin.password.length > 128) {
      return '新密码需至少 12 个字符';
    }
    if (admin.password !== admin.confirmPassword) {
      return '两次输入的新密码不一致。';
    }
    return null;
  }

  function fillSummary() {
    const db = readDbForm();
    const admin = readAdminForm();
    const map = {
      '#summary-db-path': db.dbPath,
      '#summary-state-dir': db.stateDir,
      '#summary-username': admin.username,
    };
    for (const [sel, value] of Object.entries(map)) {
      const el = $(sel);
      if (el) el.textContent = value || '—';
    }
  }

  async function api(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    if (options.body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(path, {
      ...options,
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data?.error || t('服务器暂时无法处理请求');
      throw new Error(message);
    }
    return data;
  }

  async function testDatabase() {
    setError('');
    const invalid = validateDbForm();
    if (invalid) {
      setError(invalid);
      return false;
    }
    const button = $('#setup-db-test');
    const status = $('#setup-db-status');
    if (button) button.disabled = true;
    if (status) status.textContent = '正在检查数据库路径…';
    try {
      const body = readDbForm();
      const result = await api('/api/setup/database', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      dbReady = true;
      if (status) {
        status.textContent = result?.ok
          ? '数据库路径可用，已创建或验证数据表。'
          : '数据库检查完成。';
      }
      showToast('数据库路径可用，已创建或验证数据表。', { title: SETUP_TOAST_SOURCE, type: 'success' });
      return true;
    } catch (error) {
      dbReady = false;
      if (status) status.textContent = '';
      setError(error.message);
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function submitSetup() {
    setError('');
    const invalidDb = validateDbForm();
    if (invalidDb) {
      goTo(1);
      setError(invalidDb);
      return;
    }
    const invalidAdmin = validateAdminForm();
    if (invalidAdmin) {
      goTo(2);
      setError(invalidAdmin);
      return;
    }
    if (!/^[A-Za-z0-9]{8}$/.test(String($('#setup-code')?.value || '').trim())) {
      setError('请输入 8 位初始化验证码（未收到私信时查看服务端日志）');
      return;
    }
    const button = $('#setup-submit');
    if (button) button.disabled = true;
    try {
      const db = readDbForm();
      const admin = readAdminForm();
      const material = await window.loginCrypto.makeLoginMaterial(admin.password);
      const result = await api('/api/setup/complete', {
        method: 'POST',
        body: JSON.stringify({
          dbPath: db.dbPath,
          stateDir: db.stateDir,
          username: admin.username,
          loginSalt: material.loginSalt,
          loginVerifier: material.loginVerifier,
          setupCode: String($('#setup-code')?.value || '').trim(),
        }),
      });
      const successDb = $('#success-db-path');
      const successUser = $('#success-username');
      if (successDb) successDb.textContent = result?.dbPath || db.dbPath;
      if (successUser) successUser.textContent = result?.username || admin.username;
      if ($('#setup-admin-password')) $('#setup-admin-password').value = '';
      if ($('#setup-admin-confirm')) $('#setup-admin-confirm').value = '';
      goTo(4);
      showToast('初始化完成', { title: SETUP_TOAST_SOURCE, type: 'success' });
    } catch (error) {
      setError(error.message);
      showToast(error.message, { title: SETUP_TOAST_SOURCE, type: 'error' });
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function init() {
    // Theme toggle + system color-scheme sync + Win10 toast notification
    const SESSION_THEME_KEY = 'discordPanelSessionTheme';
    const SESSION_THEME_NOTIFIED_KEY = 'discordPanelThemeNotified';
    const syncThemeMeta = (dark, persistSession = false) => {
      if (persistSession) {
        try { sessionStorage.setItem(SESSION_THEME_KEY, dark ? 'dark' : 'light'); } catch { /* ignore */ }
      }
      const label = dark ? '切换到浅色模式' : '切换到深色模式';
      const title = dark ? '点击 Discord 图标切换到浅色模式' : '点击 Discord 图标切换到深色模式';
      $$('[data-theme-toggle]').forEach((button) => {
        if (button.classList.contains('theme-toggle')) button.textContent = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('title', title);
        button.setAttribute('aria-pressed', String(dark));
      });
    };
    const applyTheme = (theme, persistSession = false) => {
      const dark = theme === 'dark';
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      syncThemeMeta(dark, persistSession);
    };
    const notifyThemeChange = (dark) => {
      showToast(
        dark ? '已切换到深色模式，可通过点击左上角 Discord 图标切换' : '已切换到浅色模式，可通过点击左上角 Discord 图标切换',
        { title: THEME_TOAST_SOURCE, type: 'info' },
      );
    };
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
$$('[data-theme-toggle]').forEach((button) => {
    button.addEventListener('click', () => {
      if (themeTransitionBusy) return;
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      transitionToTheme(next, { button, persistSession: true, notify: true });
    });
  });
    syncThemeMeta(document.documentElement.dataset.theme === 'dark');
    window.addEventListener('panel-locale-change', () => {
      syncThemeMeta(document.documentElement.dataset.theme === 'dark');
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
    try {
      if (sessionStorage.getItem(SESSION_THEME_NOTIFIED_KEY) !== '1') {
        sessionStorage.setItem(SESSION_THEME_NOTIFIED_KEY, '1');
        setTimeout(() => notifyThemeChange(document.documentElement.dataset.theme === 'dark'), 280);
      }
    } catch { /* ignore */ }

    try {
      const status = await api('/api/setup/status');
      if (status?.needsSetup === false) {
        if (status?.developerPreview) {
          // DEVELOPER_MODE=1: read-only preview of the setup wizard.
          // Setup write APIs still refuse; nothing can be re-initialized.
          const banner = document.createElement('div');
          banner.textContent = '开发者预览：初始化已完成，此页面仅供查看，无法重新初始化';
          banner.style.cssText = 'position:sticky;top:0;z-index:99;padding:10px 16px;background:#92400e;color:#fff;font-weight:600;text-align:center';
          document.body.prepend(banner);
          ['#setup-code-send', '#setup-submit', '#setup-db-test'].forEach((sel) => { const el = document.querySelector(sel); if (el) el.disabled = true; });
          return;
        }
        window.location.replace('/');
        return;
      }
      fillDefaults(status);
    } catch {
      // still allow manual fill if status endpoint fails
    }

    $('#setup-db-test')?.addEventListener('click', () => { testDatabase(); });
    $('#setup-next-1')?.addEventListener('click', async () => {
      const ok = await testDatabase();
      if (ok) goTo(2);
    });
    $('#setup-back-2')?.addEventListener('click', () => goTo(1));
    $('#setup-code-send')?.addEventListener('click', async () => {
      const button = $('#setup-code-send');
      const hint = $('#setup-code-hint');
      if (button) button.disabled = true;
      try {
        const result = await api('/api/setup/code/send', { method: 'POST', body: '{}' });
        if (hint && result?.hint) hint.textContent = result.hint;
        showToast(result?.hint || '验证码已发送', { title: SETUP_TOAST_SOURCE, type: 'success' });
      } catch (error) {
        setError(error.message);
        showToast(error.message, { title: SETUP_TOAST_SOURCE, type: 'error' });
      } finally {
        if (button) button.disabled = false;
      }
    });
    $('#setup-next-2')?.addEventListener('click', () => {
      const invalid = validateAdminForm();
      if (invalid) {
        setError(invalid);
        return;
      }
      fillSummary();
      goTo(3);
    });
    $('#setup-back-3')?.addEventListener('click', () => goTo(2));
    $('#setup-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      submitSetup();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
