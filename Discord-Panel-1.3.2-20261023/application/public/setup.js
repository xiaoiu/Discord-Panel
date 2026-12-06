'use strict';
(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const t = (value) => (window.panelI18n ? window.panelI18n.text(value) : value);

  const steps = [1, 2, 3, 4];
  let current = 1;
  let dbReady = false;
  let toastTimer = null;

  const MAX_TOAST_STACK = 5;
  function showToast(message, options = false) {
    const stack = $('#toast');
    if (!stack) return;
    const isObj = options && typeof options === 'object';
    const error = isObj ? Boolean(options.error) : Boolean(options);
    const customTitle = isObj && options.title ? options.title : null;
    const duration = isObj && Number.isFinite(options.duration) ? options.duration : 4200;

    const slot = document.createElement('div');
    slot.className = 'toast-slot';
    const item = document.createElement('div');
    item.className = `toast-item${error ? ' error' : ''}`;
    item.innerHTML = `<div class="win10-toast-header"><span class="win10-toast-app-icon" aria-hidden="true"><img src="/discord-symbol.png" alt="" width="11" height="9"></span><span class="win10-toast-app-name">Discord 志愿者控制台</span><button class="win10-toast-dismiss" type="button" aria-label="关闭通知" title="关闭通知"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.2 2.2 9.8 9.8M9.8 2.2 2.2 9.8"></path></svg></button></div><div class="win10-toast-body"><strong class="win10-toast-title"></strong><p class="win10-toast-message"></p></div>`;
    item.querySelector('.win10-toast-title').textContent = customTitle || (error ? '操作未完成' : '系统通知');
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
      username: String($('#setup-admin-username')?.value || '').trim(),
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
    if (!/^[A-Za-z0-9_.@-]{2,64}$/.test(admin.username)) {
      return '用户名需为 2–64 位字母、数字或 . _ @ -';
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
      showToast('数据库路径可用，已创建或验证数据表。');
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
        }),
      });
      const successDb = $('#success-db-path');
      const successUser = $('#success-username');
      if (successDb) successDb.textContent = result?.dbPath || db.dbPath;
      if (successUser) successUser.textContent = result?.username || admin.username;
      goTo(4);
      showToast('初始化完成');
    } catch (error) {
      setError(error.message);
      showToast(error.message, true);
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
      });
    };
    const applyTheme = (theme, persistSession = false) => {
      const dark = theme === 'dark';
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      syncThemeMeta(dark, persistSession);
    };
    const notifyThemeChange = (dark) => {
      showToast('可以通过点击左上角Discord图标进行切换', {
        title: dark ? '已切换到深色模式' : '已切换到浅色模式',
      });
    };
    let themeMorphTimer = null;
    let themeMetaTimer = null;
    let themeVeilNode = null;
    const ensureThemeVeil = () => {
      if (themeVeilNode) return themeVeilNode;
      themeVeilNode = document.createElement('div');
      themeVeilNode.className = 'theme-luminescence';
      themeVeilNode.setAttribute('aria-hidden', 'true');
      document.body.append(themeVeilNode);
      return themeVeilNode;
    };
    const transitionToTheme = (next, { button = null, persistSession = false, notify = true } = {}) => {
      const root = document.documentElement;
      const dark = next === 'dark';
      if (persistSession) {
        try { sessionStorage.setItem(SESSION_THEME_KEY, dark ? 'dark' : 'light'); } catch { /* ignore */ }
      }
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        applyTheme(next, persistSession);
        if (notify) notifyThemeChange(dark);
        return;
      }
      root.classList.add('theme-morph');
      void root.offsetHeight;
      root.dataset.theme = next;
      if (button?.classList.contains('brand-mark')) {
        button.classList.remove('theme-spin-dark', 'theme-spin-light');
        void button.offsetWidth;
        button.classList.add(dark ? 'theme-spin-dark' : 'theme-spin-light');
      }
      const veil = ensureThemeVeil();
      veil.classList.remove('sweeping', 'to-light');
      if (!dark) veil.classList.add('to-light');
      void veil.offsetWidth;
      veil.classList.add('sweeping');
      if (notify) requestAnimationFrame(() => notifyThemeChange(dark));

      clearTimeout(themeMorphTimer);
      clearTimeout(themeMetaTimer);
      themeMorphTimer = setTimeout(() => {
        root.classList.remove('theme-morph');
        veil.classList.remove('sweeping');
        button?.classList.remove('theme-spin-dark', 'theme-spin-light');
      }, 540);
      themeMetaTimer = setTimeout(() => syncThemeMeta(dark, false), 520);
    };
    $$('[data-theme-toggle]').forEach((button) => {
      button.addEventListener('click', () => {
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
      if (document.documentElement.dataset.theme !== next) {
        transitionToTheme(next, { button: null, persistSession: false, notify: true });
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
