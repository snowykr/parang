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
let openSelect;
let nextSelectId = 0;
function closeOtherSelects(root) {
  if (openSelect && openSelect.root !== root) openSelect.close();
}
let selectOutsideInstalled = false;
let selectPointer;
let selectPointerTimer;
function clearSelectPointer() {
  clearTimeout(selectPointerTimer);
  selectPointerTimer = undefined;
  selectPointer = undefined;
}
function installSelectOutside() {
  if (selectOutsideInstalled) return;
  selectOutsideInstalled = true;
  const dismiss = (event) => {
    if (openSelect && (!openSelect.root.isConnected || !openSelect.root.contains(event.target))) openSelect.close();
  };
  document.addEventListener('pointerdown', (event) => {
    if (event.button === 0 && event.target.closest('[role=option]') && openSelect?.menu.contains(event.target) && (!selectPointer || selectPointer.released)) {
      clearSelectPointer();
      selectPointer = { root: openSelect.root, pointerId: event.pointerId, released: false };
    }
    dismiss(event);
  });
  document.addEventListener('pointerup', (event) => {
    if (selectPointer && selectPointer.pointerId === event.pointerId) {
      selectPointer.released = true;
      clearTimeout(selectPointerTimer);
      // Allow delayed compatibility clicks (traditionally up to 300–350ms) after touch release.
      selectPointerTimer = setTimeout(clearSelectPointer, 500);
    }
  });
  document.addEventListener('pointercancel', (event) => {
    if (selectPointer && selectPointer.pointerId === event.pointerId) clearSelectPointer();
  });
  document.addEventListener('click', (event) => {
    if (selectPointer && (event.pointerId === undefined || event.pointerId === selectPointer.pointerId)) clearSelectPointer();
  });
  document.addEventListener('keydown', clearSelectPointer, true);
  // WebKit may focus an ancestor during pointer activation, before the option click.
  document.addEventListener('focusin', (event) => {
    if (selectPointer && selectPointer.root === openSelect?.root && event.target.contains(selectPointer.root)) return;
    dismiss(event);
  });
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
  text.id = 'ui-select-value-' + ++nextSelectId;
  trigger.setAttribute('aria-describedby', text.id);
  trigger.append(text, iconSvg('chevronDown'));
  const menu = document.createElement('div');
  menu.className = 'ui-select-menu';
  menu.style.minWidth = '0';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', label);
  menu.hidden = true;
  root.append(trigger, menu);
  let current = value;
  let items = Array.isArray(options) ? options : [];
  let viewport;
  const close = (focus = false) => {
    if (selectPointer?.root === root) clearSelectPointer();
    if (openSelect?.root === root) openSelect = null;
    window.removeEventListener('resize', positionMenu);
    window.removeEventListener('scroll', positionMenu);
    viewport?.removeEventListener('resize', positionMenu);
    viewport?.removeEventListener('scroll', positionMenu);
    viewport = null;
    menu.hidden = true;
    root.dataset.open = 'false';
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    if (focus) trigger.focus({ preventScroll: true });
  };
  const render = () => {
    const selected = items.find((option) => option.value === current) || items[0];
    current = selected ? selected.value : '';
    text.textContent = selected?.label || 'No selection';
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
      button.onclick = () => select(option);
      menu.append(button);
    }
  };
  const revealOption = (option) => {
    const top = menu.getBoundingClientRect().top + menu.clientTop;
    const rect = option.getBoundingClientRect();
    if (rect.top < top || rect.height > menu.clientHeight) menu.scrollTop += rect.top - top;
    else if (rect.bottom > top + menu.clientHeight) menu.scrollTop += rect.bottom - top - menu.clientHeight;
  };
  const focusOption = (option) => {
    if (!option) return;
    option.focus({ preventScroll: true });
    revealOption(option);
  };
  const positionMenu = () => {
    if (!root.isConnected || !trigger.getClientRects().length) {
      close();
      return;
    }
    // Visual viewport offsets and element rectangles are in layout-viewport coordinates.
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportHeight = viewport?.height ?? (document.documentElement.clientHeight || window.innerHeight);
    const viewportWidth = viewport?.width ?? (document.documentElement.clientWidth || window.innerWidth);
    const header = document.querySelector('.topbar')?.getBoundingClientRect();
    const top = Math.max(viewportTop, header?.bottom ?? viewportTop) + 8;
    const bottom = viewportTop + viewportHeight - 8;
    const left = viewportLeft + 8;
    const right = viewportLeft + viewportWidth - 8;
    const chrome = 10; // 4px padding and 1px border on each edge of the menu.
    if (bottom - top <= chrome || right - left <= chrome) {
      close(menu.contains(document.activeElement));
      return;
    }
    const triggerRect = trigger.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    const downStart = Math.max(top, triggerRect.bottom + 4);
    const upEnd = Math.min(bottom, triggerRect.top - 4);
    const below = Math.max(0, bottom - downStart);
    const above = Math.max(0, upEnd - top);
    const width = Math.min(right - left, Math.max(rootRect.width, 180));
    menu.style.width = width + 'px';
    const desired = Math.min(320, menu.scrollHeight + 2 * menu.clientTop);
    const up = desired > below && above > below;
    const available = up ? above : below;
    const firstOptionHeight = menu.firstElementChild?.getBoundingClientRect().height ?? 0;
    // If neither side fits one row, overlap the trigger rather than clipping every option.
    const height = available >= Math.min(desired, firstOptionHeight + chrome) ? available : bottom - top;
    menu.style.maxHeight = Math.min(320, height) + 'px';
    const menuRect = menu.getBoundingClientRect();
    menu.style.left = Math.max(left, Math.min(triggerRect.left, right - width)) - rootRect.left + 'px';
    if (up) {
      menu.dataset.side = 'up';
      menu.style.top = '';
      menu.style.bottom = rootRect.bottom - Math.max(upEnd, top + menuRect.height) + 'px';
    } else {
      delete menu.dataset.side;
      menu.style.bottom = '';
      menu.style.top = Math.min(downStart, bottom - menuRect.height) - rootRect.top + 'px';
    }
    if (menu.contains(document.activeElement)) revealOption(document.activeElement);
  };
  const open = () => {
    if (!menu.hidden) return;
    closeOtherSelects(root);
    openSelect = { root, menu, close, positionMenu };
    render();
    menu.hidden = false;
    viewport = window.visualViewport;
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu);
    viewport?.addEventListener('resize', positionMenu);
    viewport?.addEventListener('scroll', positionMenu);
    positionMenu();
    if (menu.hidden) return;
    root.dataset.open = 'true';
    trigger.setAttribute('aria-expanded', 'true');
    focusOption(menu.querySelector('[aria-selected=true]') || menu.firstElementChild);
  };
  const select = (option) => {
    if (option.value === current) {
      close(true);
      return;
    }
    current = option.value;
    text.textContent = option.label || 'No selection';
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
      focusOption(options[Math.min(options.length - 1, index + 1)]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOption(options[Math.max(0, index - 1)]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOption(options[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOption(options.at(-1));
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
  setTimeout(() => { if (dialog.hasAttribute('open')) focusTarget?.focus(); }, 0);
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
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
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
  openSelect?.positionMenu();
}
new ResizeObserver(syncTopbarHeight).observe(document.querySelector(".topbar"));
syncTopbarHeight();
`;
