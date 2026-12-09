/** Frontend-only dashboard primitives shared by every view. */
export const dashboardPrimitivesScript = String.raw`
/** Shared client primitives. Every dashboard view consumes these instead of ad-hoc controls. */
const ICON_PATHS = {
  chevronDown: 'M12 15.4 5.6 9 7 7.6l5 5 5-5L18.4 9Z',
  chevronRight: 'M9 5.6 15.4 12 9 18.4 7.6 17l5-5-5-5Z',
  chevronLeft: 'M15 5.6 8.6 12 15 18.4l1.4-1.4-5-5 5-5Z',
  refresh: 'M12 5V2L7 6l5 4V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7Z',
  external: 'M14 3h7v7h-2V6.41l-9.29 9.3-1.42-1.42L17.59 5H14V3ZM5 5h6v2H7v10h10v-4h2v6H5V5Z',
  stop: 'M7 7h10v10H7V7Z',
  retry: 'M12 5a7 7 0 1 1-6.7 5H3l3.5-3.5L10 10H7.3A5 5 0 1 0 12 7V5Z',
  close: 'M6.4 7.8 7.8 6.4 12 10.6 16.2 6.4 17.6 7.8 13.4 12 17.6 16.2 16.2 17.6 12 13.4 7.8 17.6 6.4 16.2 10.6 12Z',
  check: 'M9.5 17.5 4 12l1.4-1.4 4.1 4.1 9.1-9.2L20 7Z',
  info: 'M11 10h2v7h-2v-7Zm0-3h2v2h-2V7Z',
  warning: 'M12 3 2.5 20h19L12 3Zm-1 5h2v6h-2V8Zm0 8h2v2h-2v-2Z',
  brand: 'M4 16.5 9.2 6l3.3 6.4L15.4 6 20 16.5h-2.7l-2-4.3-2 4.3h-2.6l-2-4.3-2.1 4.3H4Z',
};
function iconSvg(name, size = 16) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.info);
  svg.append(path);
  return svg;
}
function badge(label, tone = 'neutral') {
  const node = document.createElement('span');
  node.className = 'badge tone-' + tone;
  node.textContent = String(label);
  return node;
}
function iconButton({ icon, label, tooltip, onClick, variant = '', compact = true, disabled = false }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-btn' + (compact ? ' compact' : '') + (variant ? ' ' + variant : '');
  button.setAttribute('aria-label', label);
  button.title = tooltip || label;
  if (disabled) button.disabled = true;
  button.append(iconSvg(icon));
  if (onClick) button.onclick = onClick;
  return button;
}
function uiSwitch({ label, checked, name, disabled = false, visibleLabel = false, onChange }) {
  const wrap = document.createElement('label');
  wrap.className = 'ui-switch';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.setAttribute('role', 'switch');
  input.checked = checked === true;
  if (name) input.name = name;
  if (disabled) input.disabled = true;
  if (!visibleLabel) input.setAttribute('aria-label', label);
  else {
    const text = document.createElement('span');
    text.textContent = label;
    wrap.append(text);
  }
  if (onChange) input.onchange = () => onChange(input.checked, input);
  wrap.prepend(input);
  return wrap;
}
function uiTime(value, { relative = false } = {}) {
  const date = typeof value === 'string' && value.length ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return null;
  const time = document.createElement('time');
  time.dateTime = date.toISOString();
  time.title = date.toISOString();
  const now = Date.now();
  const elapsed = now - date.getTime();
  if (relative && elapsed >= 0 && elapsed < 864e5) {
    const minutes = Math.max(0, Math.round(elapsed / 6e4));
    time.textContent =
      minutes < 1 ? 'Just now' : minutes < 60 ? minutes + 'm ago' : Math.round(minutes / 60) + 'h ago';
  } else {
    time.textContent = new Intl.DateTimeFormat(undefined, {
      year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  }
  return time;
}
const openSelects = new Map();
function closeOtherSelects(root) {
  for (const [entry, close] of openSelects) {
    if (entry !== root) close();
  }
}
let selectOutsideInstalled = false;
function installSelectOutside() {
  if (selectOutsideInstalled) return;
  selectOutsideInstalled = true;
  const dismiss = (event) => {
    for (const [root, close] of openSelects) {
      if (!root.isConnected || !root.contains(event.target)) close();
    }
  };
  document.addEventListener("pointerdown", dismiss);
  document.addEventListener("focusin", dismiss);
}
function uiSelect({ label, value, options, onChange, id }) {
  const root = document.createElement('div');
  root.className = 'ui-select';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ui-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', label);
  if (id) trigger.id = id;
  const text = document.createElement('span');
  text.className = 'ui-select-label';
  trigger.append(text, iconSvg('chevronDown'));
  const menu = document.createElement('div');
  menu.className = 'ui-select-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', label);
  menu.hidden = true;
  root.append(trigger, menu);
  let current = value;
  let items = Array.isArray(options) ? options : [];
  const close = (focus = false) => {
    openSelects.delete(root);
    menu.hidden = true;
    root.dataset.open = 'false';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    if (focus) trigger.focus({ preventScroll: true });
  };
  const render = () => {
    menu.replaceChildren();
    for (const option of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ui-select-option';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(option.value === current));
      button.dataset.value = String(option.value);
      const mark = document.createElement('span');
      mark.className = 'checkmark';
      mark.append(iconSvg('check', 14));
      const labelNode = document.createElement('span');
      labelNode.className = 'option-label';
      labelNode.textContent = option.label;
      button.append(mark, labelNode);
      button.onclick = () => select(option.value);
      menu.append(button);
    }
    const selected = items.find((option) => option.value === current) || items[0];
    current = selected ? selected.value : '';
    text.textContent = selected ? selected.label : '';
  };
  const open = () => {
    closeOtherSelects(root);
    openSelects.set(root, close);
    render();
    menu.hidden = false;
    menu.style.left = '';
    menu.style.right = '';
    menu.style.maxHeight = '';
    delete menu.dataset.side;
    const triggerRect = trigger.getBoundingClientRect();
    const headerHeight = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-height')) || 0;
    const below = window.innerHeight - triggerRect.bottom - 12;
    const above = triggerRect.top - headerHeight - 12;
    const desired = Math.min(menu.scrollHeight || 320, 320);
    if (desired > below && above > below) {
      menu.dataset.side = 'up';
      menu.style.maxHeight = Math.max(120, Math.min(320, above)) + 'px';
    } else {
      menu.style.maxHeight = Math.max(120, Math.min(320, below)) + 'px';
    }
    const menuRect = menu.getBoundingClientRect();
    if (menuRect.right > window.innerWidth - 8) {
      menu.style.left = 'auto';
      menu.style.right = '0';
    }
    root.dataset.open = 'true';
    trigger.setAttribute('aria-expanded', 'true');
    const selected = menu.querySelector('[aria-selected=true]') || menu.querySelector('[role=option]');
    if (selected) selected.focus({ preventScroll: true });
  };
  const select = (next) => {
    if (next === current) {
      close(true);
      return;
    }
    current = next;
    text.textContent = (items.find((option) => option.value === current) || {}).label || '';
    close(true);
    if (onChange) onChange(current);
  };
  trigger.onclick = () => (menu.hidden ? open() : close(true));
  trigger.onkeydown = (event) => {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      open();
    }
  };
  menu.onkeydown = (event) => {
    const options = Array.from(menu.querySelectorAll('[role=option]'));
    const index = options.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      options[Math.min(options.length - 1, index + 1)]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      options[Math.max(0, index - 1)]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      options[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      options.at(-1)?.focus();
    } else if (event.key === 'Tab') {
      close(true);
    }
  };
  render();
  return {
    element: root,
    get value() {
      return current;
    },
    setValue(next, notify = false) {
      current = next;
      render();
      if (notify && onChange) onChange(current);
    },
    setOptions(next) {
      items = next;
      render();
    },
  };
}
function trapDialog(dialog) {
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const focusables = Array.from(
      dialog.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])'),
    ).filter((node) => !node.disabled && node.getClientRects().length);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
}
function showDialog(dialog, focusTarget) {
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  setTimeout(() => focusTarget?.focus(), 0);
}
function hideDialog(dialog) {
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

installSelectOutside();
/** One native modal pattern for consequential confirmations; resolves from the safer choice. */
function confirmDialog({ title, copy, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = true, trigger = document.activeElement, fallback = () => null }) {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-labelledby", "confirm-dialog-title");
  const inner = document.createElement("div");
  inner.className = "dialog-inner";
  const heading = document.createElement("h2");
  heading.id = "confirm-dialog-title";
  heading.textContent = title;
  const body = document.createElement("p");
  body.className = "dialog-copy";
  body.textContent = copy;
  const actions = document.createElement("div");
  actions.className = "dialog-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = cancelLabel;
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = danger ? "btn btn-danger" : "btn btn-primary";
  confirm.textContent = confirmLabel;
  actions.append(cancel, confirm);
  inner.append(heading, body, actions);
  dialog.append(inner);
  document.body.append(dialog);
  trapDialog(dialog);
  return new Promise((resolve) => {
    const finish = (value) => {
      hideDialog(dialog);
      dialog.remove();
      const target = trigger instanceof HTMLElement && trigger.isConnected && !trigger.disabled &&
        !trigger.closest('[hidden]') && trigger.getClientRects().length ? trigger : fallback();
      target?.focus({ preventScroll: true });
      resolve(value);
    };
    cancel.onclick = () => finish(false);
    confirm.onclick = () => finish(true);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    showDialog(dialog, cancel);
  });
}
function syncTopbarHeight() {
  const bar = document.querySelector(".topbar");
  if (bar) document.documentElement.style.setProperty("--topbar-height", Math.ceil(bar.getBoundingClientRect().height) + "px");
}
new ResizeObserver(syncTopbarHeight).observe(document.querySelector(".topbar"));
syncTopbarHeight();
`;
