'use strict';
/**
 * HTTP-safe browser helpers.
 * The panel is designed to run on plain HTTP (no TLS certificates).
 * Anything that browsers gate behind "secure context" gets a fallback here.
 */
(() => {
  /** Random hex id — crypto.randomUUID() is secure-context only. */
  function randomId(prefix = '') {
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    let hex = '';
    for (const b of bytes) hex += b.toString(16).padStart(2, '0');
    return prefix ? `${prefix}_${hex}` : hex;
  }

  /** Copy text — navigator.clipboard is secure-context only on HTTP. */
  async function copyText(text) {
    const value = String(text ?? '');
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch {
        /* fall through */
      }
    }
    // HTTP fallback: offscreen textarea + execCommand
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, value.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  window.httpCompat = { randomId, copyText };
})();
