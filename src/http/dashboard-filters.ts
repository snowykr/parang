/** Frontend-only dashboard asset; assembled into the single page script after the primitives. */
export const dashboardFiltersScript = String.raw`
ICON_PATHS.filter = 'M3 4h18v2.2l-7 7.4V20l-4 2v-8.4L3 6.2V4Z';
ICON_PATHS.sort = 'M6 3h2v13.2l2.6-2.6L12 15l-5 5-5-5 1.4-1.4L6 16.2V3Zm7 2h8v2h-8V5Zm0 5h6v2h-6v-2Zm0 5h3v2h-3v-2Z';

/** True when two repository ID selections contain the same IDs; [] means All repositories. */
function sameRepositorySelection(left, right) {
  if (left.length !== right.length) return false;
  const ids = new Set(left);
  return right.every((id) => ids.has(id));
}

/**
 * Shared funnel trigger and modal filter dialog. Each caller owns its applied state:
 * the dialog copies applied() into a draft when it opens, Cancel/Escape discard the
 * draft and Apply hands it to onApply() exactly once.
 *
 * - applied(): { repositoryIds: string[], ...extra } — repositoryIds [] is All repositories.
 * - repositories(): [{ id, label }] observed when the dialog opens; selected IDs that are no
 *   longer observed stay listed under their last known name, duplicate names show their ID.
 * - fields(draft, container): optional slot for additional fields, rendered above the
 *   repositories on open and on Reset; it mutates draft in place.
 * - defaults(): optional; adds a Reset button that replaces the draft (not the applied state).
 * - restricted(applied): optional; accents the trigger. Defaults to a repository restriction.
 * - onApply(next): commits the draft. onClose(): runs after every close, focus restored.
 */
let nextFilterDialogId = 0;
function createFilterDialog({ label, title = label, applied, repositories, fields, defaults, restricted, normalizeFullSelection = true, validate, onApply, onClose }) {
  const uid = 'filter-dialog-' + ++nextFilterDialogId;
  const knownLabels = new Map();
  const isRestricted = restricted ?? ((value) => value.repositoryIds.length > 0);
  let draft = null;

  const trigger = iconButton({ icon: 'filter', label, compact: false, onClick: () => open() });
  trigger.classList.add('filter-trigger');
  trigger.setAttribute('aria-haspopup', 'dialog');
  const activeNote = document.createElement('span');
  activeNote.className = 'sr-only';
  activeNote.id = uid + '-active';
  activeNote.textContent = 'Filters applied';

  const dialog = document.createElement('dialog');
  dialog.className = 'filter-dialog';
  dialog.setAttribute('aria-labelledby', uid + '-title');
  const inner = document.createElement('div');
  inner.className = 'dialog-inner';
  const heading = document.createElement('h2');
  heading.id = uid + '-title';
  heading.textContent = title;
  const body = document.createElement('div');
  body.className = 'filter-dialog-body';
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn';
  cancel.textContent = 'Cancel';
  cancel.onclick = () => close(false);
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'btn btn-primary';
  apply.textContent = 'Apply';
  apply.onclick = () => close(true);
  if (defaults) {
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'btn btn-ghost filter-reset';
    reset.textContent = 'Reset';
    reset.onclick = () => {
      draft = structuredClone(defaults());
      renderBody();
    };
    actions.append(reset);
  }
  actions.append(cancel, apply);
  const error = document.createElement('div');
  error.setAttribute('role', 'alert');
  error.className = 'inline-message error';
  error.hidden = true;
  inner.append(heading, body, actions);
  dialog.append(inner);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close(false);
  });
  trapDialog(dialog);
  document.body.append(dialog, activeNote);

  function repositoryOptions() {
    const names = new Map();
    for (const repository of repositories()) {
      if (typeof repository?.id !== 'string' || !repository.id) continue;
      const name = typeof repository.label === 'string' && repository.label.trim() ? repository.label : '';
      if (name) {
        names.set(repository.id, name);
        knownLabels.set(repository.id, name);
      } else if (!names.has(repository.id)) names.set(repository.id, '');
    }
    // A selected repository without current matches keeps its row and last known name.
    for (const id of draft.repositoryIds) if (!names.has(id)) names.set(id, '');
    for (const [id, name] of names) if (!name) names.set(id, knownLabels.get(id) ?? id);
    const counts = new Map();
    for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
    return Array.from(names, ([id, name]) => ({ id, name, label: counts.get(name) > 1 && name !== id ? name + ' (' + id + ')' : name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  function renderRepositories() {
    const fieldset = document.createElement('fieldset');
    fieldset.className = 'filter-field';
    const legend = document.createElement('legend');
    legend.textContent = 'Repositories';
    const options = repositoryOptions();
    const selected = new Set(draft.repositoryIds);
    const checkbox = (text) => {
      const row = document.createElement('label');
      row.className = 'check filter-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      const name = document.createElement('span');
      name.textContent = text;
      row.append(input, name);
      return { row, input };
    };
    const all = checkbox('All repositories');
    const list = document.createElement('div');
    list.className = 'filter-repository-list';
    const boxes = options.map((option) => {
      const box = checkbox(option.label);
      box.input.value = option.id;
      list.append(box.row);
      return box;
    });
    const sync = () => {
      draft.repositoryIds = Array.from(selected).sort();
      all.input.checked = selected.size === 0;
      for (const box of boxes) box.input.checked = selected.has(box.input.value);
    };
    // All is the unrestricted default; it cannot be unchecked into an empty selection.
    all.input.onchange = () => {
      selected.clear();
      sync();
    };
    for (const box of boxes) {
      box.input.onchange = () => {
        if (box.input.checked) selected.add(box.input.value);
        else selected.delete(box.input.value);
        if (normalizeFullSelection && selected.size && boxes.every((candidate) => selected.has(candidate.input.value))) selected.clear();
        sync();
      };
    }
    sync();
    fieldset.append(legend, all.row, list);
    return fieldset;
  }

  function renderBody() {
    const extra = document.createElement('div');
    extra.className = 'filter-dialog-fields';
    if (fields) fields(draft, extra);
    error.hidden = true;
    body.replaceChildren(...(extra.childElementCount ? [extra] : []), renderRepositories(), error);
  }

  function syncActive() {
    const active = isRestricted(applied());
    trigger.dataset.active = String(active);
    if (active) trigger.setAttribute('aria-describedby', activeNote.id);
    else trigger.removeAttribute('aria-describedby');
  }

  function open() {
    if (document.querySelector('dialog[open]')) return;
    closeOtherSelects(null);
    trigger.setAttribute('aria-controls', dialog.id);
    draft = structuredClone(applied());
    renderBody();
    body.scrollTop = 0;
    showDialog(dialog, body.querySelector('button,input,[tabindex]:not([tabindex="-1"])'));
  }

  function close(commit) {
    if (!dialog.open) return;
    const validation = commit && validate?.(draft);
    if (validation) {
      error.hidden = false;
      error.textContent = validation;
      error.scrollIntoView({block: 'nearest'});
      return;
    }
    const next = draft;
    draft = null;
    hideDialog(dialog);
    if (commit) onApply(next);
    syncActive();
    const target = trigger.isConnected && trigger.getClientRects().length ? trigger : document.querySelector('.tab[aria-selected="true"]');
    target?.focus({ preventScroll: true });
    onClose?.();
  }

  syncActive();
  return {
    trigger,
    dialog,
    open,
    close: () => close(false),
    syncActive,
    get isOpen() { return dialog.open; },
  };
}
`;
