/** Tiny DOM helpers. Text is always set with textContent: no user data goes through innerHTML. */

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value; // only for trusted literals icons
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key === 'on' && typeof value === 'object') {
      for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    } else if (key in node && key !== 'list' && typeof value !== 'object') node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  const kids = Array.isArray(children) ? children : [children];
  for (const child of kids) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export const frag = (children) => {
  const f = document.createDocumentFragment();
  for (const child of children) if (child) f.append(child);
  return f;
};

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

export function badge(text, kind = '') {
  return el('span', { class: `badge${kind ? ` badge--${kind}` : ''}`, text });
}

export function stat({ label, value, note, tone = '', id } = {}) {
  return el('div', { class: `stat${tone ? ` is-${tone}` : ''}`, id }, [
    el('div', { class: 'stat__label', text: label }),
    el('div', { class: 'stat__value' }, [
      typeof value === 'string' || typeof value === 'number' ? String(value) : value
    ]),
    note ? el('div', { class: 'stat__note', text: note }) : null
  ]);
}

const toastRoot = () => document.getElementById('toasts');

export function toast(message, kind = 'info', timeout = 4200) {
  const node = el('div', { class: `toast${kind !== 'info' ? ` toast--${kind}` : ''}`, text: message });
  toastRoot()?.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transform = 'translateY(6px)';
    setTimeout(() => node.remove(), 250);
  }, timeout);
  return node;
}

let modalSeq = 0;

/**
 * Accessible modal: focus trap, Escape to close, restore focus.
 * Returns {root, close}.
 */
export function openModal({ title, body, wide = false, onClose, actions = null } = {}) {
  const root = document.getElementById('modal-root');
  const previousFocus = document.activeElement;
  const id = `modal-title-${++modalSeq}`;
  const backdrop = el('div', { class: 'modal-backdrop' });
  const modal = el('div', {
    class: `modal${wide ? ' modal--wide' : ''}`,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': id
  });
  const closeBtn = el('button', {
    class: 'modal__close',
    type: 'button',
    'aria-label': 'Fermer',
    text: '✕',
    on: { click: () => close() }
  });
  const head = el('div', { class: 'modal__head' }, [
    el('div', {}, [el('h2', { id, text: title, style: { margin: '0' } })]),
    closeBtn
  ]);
  const content = el('div', { class: 'modal__content' }, [body]);
  modal.append(head, content);
  if (actions) modal.append(el('div', { class: 'btn-row', style: { marginTop: '16px' } }, actions));
  backdrop.append(modal);
  root.append(backdrop);

  const previouslyFocused = previousFocus;
  const focusable = () =>
    [...modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(
      (n) => !n.disabled && n.offsetParent !== null
    );

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusable();
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('mousedown', (event) => {
    if (event.target === backdrop) close();
  });
  setTimeout(() => (focusable()[0] || closeBtn).focus(), 30);

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    if (previouslyFocused && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
    onClose?.();
  }

  return { root: modal, close, content };
}

export function banner(message, { kind = 'warn', action } = {}) {
  const node = document.getElementById('banner');
  if (!node) return;
  if (!message) {
    node.hidden = true;
    clear(node);
    return;
  }
  clear(node);
  node.hidden = false;
  node.className = `banner${kind === 'info' ? ' banner--info' : ''}`;
  node.append(el('span', { text: message }));
  if (action) {
    node.append(
      el('button', {
        class: 'btn btn--sm',
        type: 'button',
        text: action.label,
        on: { click: action.onClick }
      })
    );
  }
}

export function spinner(label = 'Chargement…') {
  return el('div', { class: 'empty' }, [el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('p', { text: label })]);
}

export function empty({ title, message, action }) {
  return el('div', { class: 'empty' }, [
    el('strong', { text: title }),
    message ? el('p', { text: message }) : null,
    action || null
  ]);
}
