'use strict';
(() => {
  let theme = 'light';
  try {
    localStorage.removeItem('discordVolunteerPanelTheme');
    const sessionOverride = sessionStorage.getItem('discordPanelSessionTheme');
    if (sessionOverride === 'dark' || sessionOverride === 'light') {
      theme = sessionOverride;
    } else if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      theme = 'dark';
    }
  } catch {
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      theme = 'dark';
    }
  }
  document.documentElement.dataset.theme = theme;
})();
