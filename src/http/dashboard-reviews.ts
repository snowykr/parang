/** Frontend-only dashboard asset; assembled into the single page script. */
export const dashboardReviewsScript = String.raw`
const executionDateFormat = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  timeZoneName: 'short',
});
const executionStates = new Map([
  ['RUNNING', 'Running'], ['COMPLETED', 'Completed'], ['FAILED', 'Failed'], ['CANCELLED', 'Cancelled'], ['BLOCKED', 'Blocked'],
]);
const executionVerdicts = new Map([
  ['APPROVED', ['Approved', 'ok']], ['CHANGES_REQUESTED', ['Changes requested', 'danger']], ['COMMENTED', ['Comment review', 'neutral']],
]);
const unknownExecutionEnvironment = 'Unknown environment';
const executionPageSize = 25;

function executionTime(value) {
  const time = uiTime(value);
  if (time) time.textContent = executionDateFormat.format(new Date(time.dateTime));
  return time;
}
function executionLink(text, url, focusKey) {
  const link = document.createElement('a');
  link.textContent = text;
  link.setAttribute('data-execution-focus', focusKey);
  try {
    const target = new URL(url);
    if (target.protocol === 'https:' && !target.username && !target.password) {
      link.href = target.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
  } catch {}
  return link;
}
function executionKey(session, ...control) {
  return JSON.stringify([session.jobId, session.attempt, ...control]);
}
function executionEnvironmentKey(session) {
  return session.environmentId ? 'id:' + session.environmentId : 'unknown';
}
function renderExecutionTable(sessions, retainedKeys = new Set(), expandedKeys = new Set()) {
  const table = document.createElement('table');
  table.className = 'execution-table';
  table.setAttribute('aria-label', 'Review execution history');
  table.innerHTML = '<thead><tr><th scope="col">Pull request</th><th scope="col">Status / result</th><th scope="col">Started</th><th scope="col">Finished</th></tr></thead>';
  const body = document.createElement('tbody');
  for (const session of sessions) {
    const key = executionKey(session);
    const retained = retainedKeys.has(key);
    const row = document.createElement('tr');
    if (retained) row.className = 'retained';
    const pr = document.createElement('td');
    pr.className = 'identity';
    const identity = document.createElement('div');
    identity.className = 'card-head';
    const linkWrap = document.createElement('div');
    linkWrap.className = 'card-identity';
    const label = (session.repositoryLabel ?? 'Repository unavailable') + ' #' + String(session.pullRequestNumber);
    const link = executionLink(label, session.pullRequestUrl, executionKey(session, 'pr'));
    link.className = 'pr-link';
    if (link.hasAttribute('href')) link.append(iconSvg('external', 13));
    linkWrap.append(link);
    const authorLogin = typeof session.authorLogin === 'string' ? session.authorLogin.trim().replace(/^@+/, '').trim() : '';
    if (authorLogin) {
      const author = document.createElement('div');
      author.className = 'author';
      author.textContent = '@' + authorLogin;
      linkWrap.append(author);
    }
    identity.append(linkWrap);
    if (session.state === 'RUNNING' && session.cancellable === true) {
      const stop = iconButton({
        icon: 'stop', label: 'Stop review ' + label, variant: 'danger', disabled: retained,
        onClick: retained ? undefined : () => openStop({ ...session, kind: 'RUNNING' }, stop),
      });
      stop.setAttribute('data-execution-focus', executionKey(session, 'stop'));
      identity.append(stop);
    }
    const meta = document.createElement('div');
    meta.className = 'attempt';
    meta.textContent = 'Attempt ' + String(session.attempt) + ' · ' + (session.environmentLabel || unknownExecutionEnvironment);
    pr.append(identity, meta);
    if (retained) {
      const note = document.createElement('div');
      note.className = 'attempt';
      note.textContent = 'Outside the latest 200 attempts · read-only';
      pr.append(note);
    }

    const status = document.createElement('td');
    status.className = 'status';
    const result = session.state === 'COMPLETED' ? session.result : undefined;
    const verdict = executionVerdicts.get(result?.reviewState);
    const stateTone = session.state === 'RUNNING' ? 'info' : session.state === 'FAILED' ? 'danger' : 'neutral';
    status.append(badge(verdict?.[0] ?? executionStates.get(session.state) ?? 'Unknown state', verdict?.[1] ?? stateTone));
    const reason = document.createElement('div');
    reason.className = 'reason execution-summary';
    reason.textContent = session.summary;
    status.append(reason);
    if (session.firstFailure) {
      const firstFailure = document.createElement('div');
      firstFailure.className = 'reason';
      firstFailure.textContent = 'First failure: ' + session.firstFailure.stage + ' · ' + session.firstFailure.reason;
      status.append(firstFailure);
    }
    if (session.outcomeCode || result?.reviewUrl || (result && result.headSha !== session.headSha)) {
      const details = document.createElement('details');
      details.dataset.executionKey = key;
      details.toggleAttribute('open', expandedKeys.has(key));
      const summary = document.createElement('summary');
      summary.textContent = 'Details';
      summary.setAttribute('data-execution-focus', executionKey(session, 'details'));
      details.append(summary);
      if (session.outcomeCode) {
        const code = document.createElement('div');
        code.className = 'mono';
        code.textContent = session.outcomeCode;
        details.append(code);
      }
      if (result && result.headSha !== session.headSha) {
        const head = document.createElement('div');
        head.className = 'execution-meta';
        head.textContent = 'Reviewed head ' + String(result.headSha).slice(0, 8);
        details.append(head);
      }
      if (result?.reviewUrl) {
        details.append(executionLink('Submitted review for this attempt', result.reviewUrl, executionKey(session, 'review')));
      }
      status.append(details);
    }
    row.append(pr, status);
    for (const value of [session.startedAt, session.finishedAt]) {
      const cell = document.createElement('td');
      cell.className = 'time';
      const time = executionTime(value);
      if (time) cell.append(time);
      else cell.textContent = '—';
      row.append(cell);
    }
    body.append(row);
  }
  table.append(body);
  return table;
}

const sessionRefresh={sequence:0,inFlight:0};
const executionHistory = {
  latest: null, rows: [], page: 0, error: '', newResults: false, expanded: new Set(), renderedRows: '',
};
function makeExecutionSelect(id, label, options) {
  const control = uiSelect({ label, options, value: options[0].value, onChange: resetExecutionPage });
  $(id).append(control.element);
  return control;
}
const executionAllRepositories = { value: '', label: 'All repositories' };
const executionAllEnvironments = { value: '', label: 'All environments' };
const executionRepository = makeExecutionSelect('sessions-repository-filter', 'Repository', [executionAllRepositories]);
const executionState = makeExecutionSelect('sessions-state-filter', 'State', [
  { value: '', label: 'All states' },
  ...Array.from(executionStates, ([value, label]) => ({ value, label })),
]);
const executionEnvironment = makeExecutionSelect('sessions-environment-filter', 'Environment', [executionAllEnvironments]);
const executionSort = makeExecutionSelect('sessions-sort', 'Sort', [
  { value: 'newest', label: 'Started: newest first' }, { value: 'oldest', label: 'Started: oldest first' },
]);
let executionRepositoryOptions = [executionAllRepositories];
let executionEnvironmentOptions = [executionAllEnvironments];
function updateExecutionOptions(control, previous, labels) {
  // Replacing the listbox options during keyboard navigation would lose focus.
  if (control.element.dataset.open === 'true') return previous;
  const selected = previous.find(option => option.value === control.value);
  if (selected?.value && !labels.has(selected.value)) labels.set(selected.value, selected.label);
  const options = [...labels].map(([value, label]) => ({ value, label }));
  options.sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  options.unshift(previous[0]);
  if (JSON.stringify(options) !== JSON.stringify(previous)) control.setOptions(options);
  return options;
}
function syncExecutionFilters(sessions) {
  const repositories = new Map();
  const environments = new Map();
  for (const session of sessions) {
    if (session.repositoryLabel || !repositories.has(session.repositoryId)) {
      repositories.set(session.repositoryId, session.repositoryLabel ?? 'Repository unavailable');
    }
    const key = executionEnvironmentKey(session);
    environments.set(key, key === 'unknown' ? unknownExecutionEnvironment : session.environmentLabel || 'Environment unavailable');
  }
  const environmentLabelCounts = new Map();
  for (const label of environments.values()) environmentLabelCounts.set(label, (environmentLabelCounts.get(label) ?? 0) + 1);
  for (const [key, label] of environments) {
    if (key !== 'unknown' && environmentLabelCounts.get(label) > 1) environments.set(key, label + ' (' + key.slice(3) + ')');
  }
  executionRepositoryOptions = updateExecutionOptions(executionRepository, executionRepositoryOptions, repositories);
  executionEnvironmentOptions = updateExecutionOptions(executionEnvironment, executionEnvironmentOptions, environments);
}
function matchingExecutions(sessions) {
  const repository = executionRepository.value;
  const stateFilter = executionState.value;
  const environment = executionEnvironment.value;
  const direction = executionSort.value === 'oldest' ? 1 : -1;
  return sessions.filter(session =>
    (!repository || session.repositoryId === repository) &&
    (!stateFilter || session.state === stateFilter) &&
    (!environment || executionEnvironmentKey(session) === environment),
  ).sort((a, b) => {
    const startA = typeof a.startedAt === 'string' ? Date.parse(a.startedAt) : NaN;
    const startB = typeof b.startedAt === 'string' ? Date.parse(b.startedAt) : NaN;
    const missingA = !Number.isFinite(startA), missingB = !Number.isFinite(startB);
    if (missingA !== missingB) return missingA ? 1 : -1;
    if (!missingA && startA !== startB) return (startA - startB) * direction;
    return (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0) || a.attempt - b.attempt;
  });
}
function executionButton(label, icon, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-ghost btn-compact';
  if (icon === 'chevronLeft') button.append(iconSvg(icon));
  const text = document.createElement('span');
  text.textContent = label;
  button.append(text);
  if (icon === 'chevronRight') button.append(iconSvg(icon));
  button.onclick = onClick;
  return button;
}
const executionRoot = $('sessions');
const executionScroll = document.createElement('div');
executionScroll.className = 'history-scroll';
executionScroll.setAttribute('role', 'region');
executionScroll.setAttribute('aria-label', 'Scrollable review execution history');
executionScroll.tabIndex = 0;
const executionPagination = document.createElement('nav');
executionPagination.className = 'pagination';
executionPagination.setAttribute('aria-label', 'Review execution history pages');
const executionRange = document.createElement('span');
executionRange.className = 'range';
const executionPrevious = executionButton('Previous', 'chevronLeft', () => changeExecutionPage(-1));
const executionNext = executionButton('Next', 'chevronRight', () => changeExecutionPage(1));
executionPagination.append(executionRange, executionPrevious, executionNext);
const executionEmpty = document.createElement('div');
executionEmpty.className = 'history-empty';
executionEmpty.textContent = 'No review executions yet. Queued requests appear in Overview.';
const executionMessage = document.createElement('span');
const executionNewResults = executionButton('Show latest results', null, resetExecutionPage);
const executionClear = $('sessions-clear');
executionClear.onclick = () => {
  executionRepository.setValue('');
  executionState.setValue('');
  executionEnvironment.setValue('');
  resetExecutionPage();
  executionRepository.element.querySelector('button').focus({ preventScroll: true });
};
executionRoot.hidden = true;

function showExecutionMessage(noMatches = '') {
  const root = $('sessions-message');
  const { error, newResults } = executionHistory;
  const message = [error || noMatches, newResults ? 'New results are available.' : ''].filter(Boolean).join(' ');
  if (executionMessage.textContent !== message) executionMessage.textContent = message;
  if ((root.contains(executionNewResults) && !newResults) || Boolean(message) !== root.contains(executionMessage)) {
    root.replaceChildren(...(message ? [executionMessage] : []));
  }
  if (newResults && !root.contains(executionNewResults)) root.append(' ', executionNewResults);
  root.classList.toggle('error', Boolean(error));
}
function executionDialogOpen() {
  return $('stop-dialog').open || $('dismiss-dialog').open;
}
function resetExecutionPage() {
  if (executionDialogOpen()) return;
  executionHistory.page = 0;
  renderExecutionHistory();
}
function changeExecutionPage(delta) {
  if (executionDialogOpen()) return;
  const page = executionHistory.page + delta;
  if (page < 0 || page * executionPageSize >= executionHistory.rows.length) return;
  executionHistory.page = page;
  renderExecutionHistory();
}
function renderExecutionHistory(preserveScroll = false) {
  if (executionDialogOpen()) return;
  const scrollRoot = preserveScroll ? document.scrollingElement : null;
  const scrollTop = scrollRoot?.scrollTop;
  const tableTop = scrollTop && executionHistory.page > 0 && executionScroll.isConnected
    ? executionScroll.getBoundingClientRect().top + scrollTop : null;
  const view = executionHistory;
  for (const details of executionScroll.querySelectorAll('details[data-execution-key]')) {
    if (details.hasAttribute('open')) view.expanded.add(details.dataset.executionKey);
    else view.expanded.delete(details.dataset.executionKey);
  }
  const latest = view.latest ?? [];
  const matches = matchingExecutions(latest);
  const latestByKey = new Map(latest.map(session => [executionKey(session), session]));
  const retained = new Set();
  // Beyond the first page, keep the full browse order while updating each known attempt in place.
  view.rows = view.page === 0 ? matches : view.rows.map(session => {
    const key = executionKey(session);
    const current = latestByKey.get(key);
    if (current) return current;
    retained.add(key);
    return session;
  });
  for (const key of view.expanded) {
    if (!latestByKey.has(key) && !retained.has(key)) view.expanded.delete(key);
  }
  // Once shown, keep the notice available until the operator returns to the first page.
  view.newResults = view.page > 0 && (view.newResults || matches.length !== view.rows.length ||
    matches.some((session, index) => executionKey(session) !== executionKey(view.rows[index])));
  const filtered = Boolean(executionRepository.value || executionState.value || executionEnvironment.value);
  executionClear.hidden = !filtered;
  const count = $('sessions-count');
  const countText = view.latest === null ? '' : view.rows.length + (view.rows.length === 1 ? ' match' : ' matches') +
    (view.newResults ? ' in this view' : '');
  if (count.textContent !== countText) count.textContent = countText;

  const focused = document.activeElement;
  const hadFocus = executionScroll.contains(focused);
  const focusKey = hadFocus ? focused.getAttribute('data-execution-focus') : null;
  const start = view.page * executionPageSize;
  const rows = view.rows.slice(start, start + executionPageSize);
  if (rows.length) {
    const signature = JSON.stringify(rows.map(session => [retained.has(executionKey(session)), session]));
    if (signature !== view.renderedRows) {
      const scrollLeft = executionScroll.scrollLeft;
      const scrollTop = executionScroll.scrollTop;
      executionScroll.replaceChildren(renderExecutionTable(rows, retained, view.expanded));
      executionScroll.scrollLeft = scrollLeft;
      executionScroll.scrollTop = scrollTop;
      view.renderedRows = signature;
    }
    if (!executionRoot.contains(executionScroll)) executionRoot.replaceChildren(executionScroll, executionPagination);
    executionRoot.hidden = false;
    const range = (start + 1) + '–' + (start + rows.length) + ' of ' + view.rows.length;
    if (executionRange.textContent !== range) executionRange.textContent = range;
    executionPrevious.disabled = view.page === 0;
    executionNext.disabled = start + rows.length >= view.rows.length;
  } else {
    executionScroll.replaceChildren();
    view.renderedRows = '';
    const emptyHistory = view.latest !== null && latest.length === 0;
    executionRoot.hidden = !emptyHistory;
    if (emptyHistory && !executionRoot.contains(executionEmpty)) executionRoot.replaceChildren(executionEmpty);
  }
  const paginationFocusLost = executionPagination.contains(focused) && (!rows.length || focused.disabled);
  const noticeFocusLost = focused === executionNewResults && !view.newResults;
  if (paginationFocusLost || noticeFocusLost || (hadFocus && (!rows.length || !executionScroll.contains(focused)))) {
    const replacement = focusKey && Array.from(executionScroll.querySelectorAll('[data-execution-focus]')).find(node =>
      !node.disabled && node.getAttribute('data-execution-focus') === focusKey && (node.tagName !== 'A' || node.hasAttribute('href')),
    );
    (replacement || (rows.length ? executionScroll : $('refresh-sessions'))).focus({ preventScroll: true });
  }
  const noMatches = latest.length && !rows.length ? 'No review executions match these filters.' : '';
  showExecutionMessage(noMatches);
  if (scrollRoot) {
    const shift = tableTop === null || !executionScroll.isConnected ? 0 :
      executionScroll.getBoundingClientRect().top + scrollRoot.scrollTop - tableTop;
    const restoredTop = scrollTop + shift;
    if (scrollRoot.scrollTop !== restoredTop) scrollRoot.scrollTop = restoredTop;
  }
}
async function refreshSessions(force = false, resetPage = force) {
  if (!force && (sessionRefresh.inFlight || state.busy || executionDialogOpen())) return;
  const sequence = ++sessionRefresh.sequence;
  sessionRefresh.inFlight = sequence;
  try {
    const sessions = await call('/dashboard/api/sessions', { method: 'GET' });
    if (sequence !== sessionRefresh.sequence) return;
    if (!Array.isArray(sessions)) throw new Error('Invalid review execution response');
    if (executionDialogOpen()) return;
    executionHistory.latest = sessions;
    executionHistory.error = '';
    syncExecutionFilters(sessions);
    if (resetPage) resetExecutionPage();
    else renderExecutionHistory(true);
    const updated = executionTime(new Date().toISOString());
    if (updated) $('sessions-updated-at').replaceChildren('Updated ', updated);
  } catch (error) {
    if (sequence === sessionRefresh.sequence) {
      executionHistory.error = 'Unable to refresh review executions. Displayed data may be out of date. ' + error.message;
      showExecutionMessage();
    }
  } finally {
    if (sessionRefresh.inFlight === sequence) sessionRefresh.inFlight = 0;
  }
}
function pollSessions() {
  if (!document.hidden && document.querySelector('[data-panel="reviews"]').classList.contains('active')) void refreshSessions();
}
$('refresh-sessions').append(iconSvg('refresh'));
$('refresh-sessions').onclick = () => refreshSessions(true);
refresh();
setInterval(refresh,5000);
setInterval(pollSessions,5000);
`;
