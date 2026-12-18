'use strict';
function bindPanelUsername(input) {
  // Chromium on macOS keeps the ASCII input context of a revealed password
  // field. Only prime empty account fields before the form can be used.
  // Never switch a populated field or the actual password control.
  const macChromium = /Mac/.test(navigator.platform) && /\b(?:Chrome|Chromium)\//.test(navigator.userAgent);
  if (macChromium && (input.closest('[hidden]') || input.id !== 'login-username') && input.type === 'text' && !input.value) {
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

document.querySelectorAll('#login-username, #new-username, #setup-admin-username, #my-new-username').forEach(bindPanelUsername);
