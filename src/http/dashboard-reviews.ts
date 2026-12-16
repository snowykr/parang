import {
  DASHBOARD_HISTORY_MAX_FILTER_BYTES,
  DASHBOARD_HISTORY_MAX_REPOSITORIES,
} from "../storage/dashboard-history.js";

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
const executionPeriods = new Map([
  ['1h', 'Last hour'], ['1d', 'Last day'], ['7d', 'Last 7 days'], ['1mo', 'Last month'], ['1y', 'Last year'],
]);
const executionPageSizes = [50, 100, 200];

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
/** retainedKeys maps a read-only row's executionKey to the reason its displayed data may be stale. */
function renderExecutionTable(sessions, retainedKeys = new Map(), expandedKeys = new Set()) {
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
      note.textContent = retainedKeys.get(key) + ' · read-only';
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

const sessionRefresh = { sequence: 0, inFlight: 0, browsing: 0 };
function defaultExecutionQuery() {
  return { repositoryIds: [], state: '', environment: '', period: '7d', pageSize: 50, order: 'newest' };
}
/**
 * Applied query and the displayed server page. page holds the handle of rows, which
 * stay in server order; polls only re-project exactly those attempts. retained maps
 * a row key to why its data is read-only. fresh means the next read must start a new
 * window for query (after Apply, a failed fresh read, or an expired first page).
 */
const executionHistory = {
  query: defaultExecutionQuery(), shown: null, fresh: true, page: null, rows: [], retained: new Map(), choices: null,
  error: '', notice: '', expanded: new Set(), renderedRows: '',
};
const executionNotices = new Map([
  ['new', 'New results are available.'],
  ['changed', 'Results in this time range changed since they were loaded.'],
  ['expired', 'These results expired and are no longer refreshed.'],
]);
function sameExecutionQuery(left, right) {
  return Boolean(left && right) && left.period === right.period && left.pageSize === right.pageSize &&
    left.order === right.order && left.state === right.state && left.environment === right.environment &&
    sameRepositorySelection(left.repositoryIds, right.repositoryIds);
}
function executionQueryParams(query) {
  const params = new URLSearchParams({ period: query.period, pageSize: String(query.pageSize), order: query.order });
  for (const id of query.repositoryIds) params.append('repositoryId', id);
  if (query.state) params.set('state', query.state);
  if (query.environment === 'unknown') params.set('unknownEnvironment', 'true');
  else if (query.environment) params.set('environmentId', query.environment.slice(3));
  return params;
}

const executionEnvironmentLabels = new Map();
function executionEnvironmentOptions(selected) {
  const environments = new Map();
  for (const choice of executionHistory.choices?.environments ?? []) {
    const key = executionEnvironmentKey(choice);
    const label = key === 'unknown' ? unknownExecutionEnvironment : choice.environmentLabel || 'Environment unavailable';
    environments.set(key, label);
    executionEnvironmentLabels.set(key, label);
  }
  // A selected environment without matches in this window keeps its last known name.
  if (selected && !environments.has(selected)) {
    environments.set(selected, executionEnvironmentLabels.get(selected) ??
      (selected === 'unknown' ? unknownExecutionEnvironment : selected.slice(3)));
  }
  const labelCounts = new Map();
  for (const label of environments.values()) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  const options = Array.from(environments, ([value, label]) => ({
    value, label: value !== 'unknown' && labelCounts.get(label) > 1 ? label + ' (' + value.slice(3) + ')' : label,
  }));
  options.sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  return [{ value: '', label: 'All environments' }, ...options];
}
function executionRadioField(container, { name, legend, options, value, onChange, scroll = false }) {
  const fieldset = document.createElement('fieldset');
  fieldset.className = 'filter-field';
  const title = document.createElement('legend');
  title.textContent = legend;
  fieldset.append(title);
  const list = scroll ? document.createElement('div') : fieldset;
  if (scroll) {
    list.className = 'filter-choice-list';
    fieldset.append(list);
  }
  for (const option of options) {
    const row = document.createElement('label');
    row.className = 'check filter-option';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'sessions-filter-' + name;
    input.value = String(option.value);
    input.checked = option.value === value;
    input.onchange = () => { if (input.checked) onChange(option.value); };
    const text = document.createElement('span');
    text.textContent = option.label;
    row.append(input, text);
    list.append(row);
  }
  container.append(fieldset);
}
function renderExecutionSortField(draft, container) {
  const group = document.createElement('div');
  group.className = 'filter-field';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', 'sessions-sort-label');
  const heading = document.createElement('span');
  heading.className = 'filter-field-label';
  heading.id = 'sessions-sort-label';
  heading.textContent = 'Sort';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn filter-sort';
  button.id = 'sessions-sort-toggle';
  const text = document.createElement('span');
  button.append(iconSvg('sort'), text);
  const sync = () => {
    const oldest = draft.order === 'oldest';
    button.setAttribute('aria-pressed', String(oldest));
    button.setAttribute('aria-label', oldest ? 'Started: oldest first; sort newest first' : 'Started: newest first; sort oldest first');
    button.title = oldest ? 'Oldest starts first. Switch to newest starts first.' : 'Newest starts first. Switch to oldest starts first.';
    text.textContent = oldest ? 'Started: oldest first' : 'Started: newest first';
  };
  button.onclick = () => {
    draft.order = draft.order === 'oldest' ? 'newest' : 'oldest';
    sync();
  };
  sync();
  group.append(heading, button);
  container.append(group);
}
function renderExecutionFilterFields(draft, container) {
  executionRadioField(container, {
    name: 'period', legend: 'Time range', value: draft.period,
    options: Array.from(executionPeriods, ([value, label]) => ({ value, label })),
    onChange: (value) => { draft.period = value; },
  });
  executionRadioField(container, {
    name: 'state', legend: 'State', value: draft.state,
    options: [{ value: '', label: 'All states' }, ...Array.from(executionStates, ([value, label]) => ({ value, label }))],
    onChange: (value) => { draft.state = value; },
  });
  executionRadioField(container, {
    name: 'environment', legend: 'Environment', value: draft.environment, scroll: true,
    options: executionEnvironmentOptions(draft.environment),
    onChange: (value) => { draft.environment = value; },
  });
  renderExecutionSortField(draft, container);
  executionRadioField(container, {
    name: 'page-size', legend: 'Per page', value: draft.pageSize,
    options: executionPageSizes.map((value) => ({ value, label: String(value) })),
    onChange: (value) => { draft.pageSize = value; },
  });
}
function applyExecutionFilters(next) {
  const view = executionHistory;
  view.query = {
    repositoryIds: [...next.repositoryIds], state: next.state, environment: next.environment,
    period: next.period, pageSize: next.pageSize, order: next.order,
  };
  view.fresh = true;
  // Drop the previous query's actions before the next request can yield.
  renderExecutionHistory(true);
  void refreshSessions(true);
}
const executionFilter = createFilterDialog({
  label: 'Filter review executions',
  applied: () => executionHistory.query,
  repositories: () => (executionHistory.choices?.repositories ?? []).map((choice) => ({ id: choice.repositoryId, label: choice.repositoryLabel })),
  fields: renderExecutionFilterFields,
  defaults: defaultExecutionQuery,
  // The dialog's choices come from the old window, not the new period.
  normalizeFullSelection: false,
  validate: draft => {
    const environment = draft.environment.startsWith('id:') ? draft.environment.slice(3) : '';
    if (draft.repositoryIds.length > ${DASHBOARD_HISTORY_MAX_REPOSITORIES} ||
        new TextEncoder().encode(draft.repositoryIds.join('') + environment).length > ${DASHBOARD_HISTORY_MAX_FILTER_BYTES}) {
      return 'Select fewer repositories (up to ${DASHBOARD_HISTORY_MAX_REPOSITORIES}, ${DASHBOARD_HISTORY_MAX_FILTER_BYTES} bytes including the environment).';
    }
  },
  onApply: applyExecutionFilters,
});
executionFilter.trigger.id = 'sessions-filter-trigger';
executionFilter.dialog.id = 'sessions-filter-dialog';
$('sessions-actions').prepend(executionFilter.trigger);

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
const executionPrevious = executionButton('Previous', 'chevronLeft', () => changeExecutionPage('previous'));
const executionNext = executionButton('Next', 'chevronRight', () => changeExecutionPage('next'));
executionPagination.append(executionRange, executionPrevious, executionNext);
const executionEmpty = document.createElement('div');
executionEmpty.className = 'history-empty';
const executionMessage = document.createElement('span');
const executionNewResults = executionButton('Show latest results', null, resetExecutionPage);
executionRoot.hidden = true;

function showExecutionMessage(noMatches = '') {
  const root = $('sessions-message');
  const { error, notice } = executionHistory;
  const message = [error || noMatches, executionNotices.get(notice) ?? ''].filter(Boolean).join(' ');
  if (executionMessage.textContent !== message) executionMessage.textContent = message;
  if ((root.contains(executionNewResults) && !notice) || Boolean(message) !== root.contains(executionMessage)) {
    root.replaceChildren(...(message ? [executionMessage] : []));
  }
  if (notice && !root.contains(executionNewResults)) root.append(' ', executionNewResults);
  root.classList.toggle('error', Boolean(error));
}
function executionDialogOpen() {
  return $('stop-dialog').open || $('dismiss-dialog').open;
}
/** Show latest results: page one of a new window for the applied query. */
function resetExecutionPage() {
  if (executionDialogOpen()) return;
  void refreshSessions(true);
}
function canBrowseHistory(view) {
  return !view.fresh && view.notice !== 'expired' && view.notice !== 'changed';
}
function changeExecutionPage(direction) {
  const view = executionHistory;
  // One browse request at a time: a second click would navigate from the page still displayed.
  if (executionDialogOpen() || sessionRefresh.browsing || !view.page || !canBrowseHistory(view)) return;
  if (direction === 'next' ? !view.page.hasNext : !view.page.hasPrevious) return;
  void loadExecutions('navigate', new URLSearchParams({ pageToken: view.page.pageToken, direction }));
}
function executionFiltered(query) {
  return Boolean(query.repositoryIds.length || query.state || query.environment);
}
function renderExecutionHistory(preserveScroll = false) {
  if (executionDialogOpen()) return;
  const view = executionHistory;
  const scrollRoot = preserveScroll ? document.scrollingElement : null;
  const scrollTop = scrollRoot?.scrollTop;
  const tableTop = scrollTop && (view.page?.offset ?? 0) > 0 && executionScroll.isConnected
    ? executionScroll.getBoundingClientRect().top + scrollTop : null;
  for (const details of executionScroll.querySelectorAll('details[data-execution-key]')) {
    if (details.hasAttribute('open')) view.expanded.add(details.dataset.executionKey);
    else view.expanded.delete(details.dataset.executionKey);
  }
  const rows = view.page ? view.rows : [];
  const keys = new Set(rows.map(session => executionKey(session)));
  for (const key of view.expanded) if (!keys.has(key)) view.expanded.delete(key);
  // Rows of an earlier query stay visible after a failed read but never act for the applied one.
  const retained = view.page && !sameExecutionQuery(view.shown, view.query)
    ? new Map(rows.map(session => [executionKey(session), 'From previous filters'])) : view.retained;
  const scope = (executionPeriods.get(view.query.period) ?? 'Last 7 days') + ' · Local time';
  if ($('sessions-scope').textContent !== scope) $('sessions-scope').textContent = scope;

  const focused = document.activeElement;
  const hadFocus = executionScroll.contains(focused);
  const focusKey = hadFocus ? focused.getAttribute('data-execution-focus') : null;
  if (rows.length) {
    const signature = JSON.stringify(rows.map(session => [retained.get(executionKey(session)) ?? '', session]));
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
    const start = view.page.offset;
    const range = (start + 1) + '–' + (start + rows.length) + ' of ' + view.page.total;
    if (executionRange.textContent !== range) executionRange.textContent = range;
    const browsable = canBrowseHistory(view);
    executionPrevious.disabled = !browsable || !view.page.hasPrevious;
    executionNext.disabled = !browsable || !view.page.hasNext;
  } else {
    executionScroll.replaceChildren();
    view.renderedRows = '';
    const emptyHistory = Boolean(view.page) && !executionFiltered(view.shown);
    if (emptyHistory) {
      const period = (executionPeriods.get(view.shown.period) ?? 'Last 7 days').toLowerCase();
      executionEmpty.textContent = 'No review executions in the ' + period + '. Queued requests appear in Overview.';
    }
    executionRoot.hidden = !emptyHistory;
    if (emptyHistory && !executionRoot.contains(executionEmpty)) executionRoot.replaceChildren(executionEmpty);
  }
  const paginationFocusLost = executionPagination.contains(focused) && (!rows.length || focused.disabled);
  const noticeFocusLost = focused === executionNewResults && !view.notice;
  if (paginationFocusLost || noticeFocusLost || (hadFocus && (!rows.length || !executionScroll.contains(focused)))) {
    const replacement = focusKey && Array.from(executionScroll.querySelectorAll('[data-execution-focus]')).find(node =>
      !node.disabled && node.getAttribute('data-execution-focus') === focusKey && (node.tagName !== 'A' || node.hasAttribute('href')),
    );
    const sibling = paginationFocusLost && rows.length
      ? [executionPrevious, executionNext].find(button => !button.disabled) : null;
    (replacement || sibling || (rows.length ? executionScroll : $('refresh-sessions'))).focus({ preventScroll: true });
  }
  const noMatches = view.page && !rows.length && executionFiltered(view.shown) ? 'No review executions match these filters.' : '';
  showExecutionMessage(noMatches);
  if (scrollRoot) {
    const shift = tableTop === null || !executionScroll.isConnected ? 0 :
      executionScroll.getBoundingClientRect().top + scrollRoot.scrollTop - tableTop;
    const restoredTop = scrollTop + shift;
    if (scrollRoot.scrollTop !== restoredTop) scrollRoot.scrollTop = restoredTop;
  }
}
function isExecutionPage(page) {
  return page?.kind === 'page' && typeof page.pageToken === 'string' && Array.isArray(page.rows) &&
    Number.isSafeInteger(page.total) && Number.isSafeInteger(page.offset) && page.offset >= 0 &&
    page.offset + page.rows.length <= page.total && typeof page.hasPrevious === 'boolean' && typeof page.hasNext === 'boolean' &&
    page.rows.every(session => typeof session?.jobId === 'string' && Number.isSafeInteger(session.attempt));
}
/** Pairs each displayed row with its poll entry; null unless the poll covers exactly these attempts in order. */
function executionPollRows(poll, token, rows) {
  if (poll?.kind !== 'poll' || poll.pageToken !== token || typeof poll.newResults !== 'boolean' ||
    !Array.isArray(poll.rows) || poll.rows.length !== rows.length) return null;
  const sameAttempt = (entry, session) => entry?.jobId === session.jobId && entry.attempt === session.attempt;
  const matched = rows.map((session, index) => {
    const entry = poll.rows[index];
    if (entry?.status === 'missing') return sameAttempt(entry, session) ? { session, note: 'No longer available' } : null;
    if (entry?.status !== 'current' && entry?.status !== 'outside_query') return null;
    if (!sameAttempt(entry.execution, session)) return null;
    return { session: entry.execution, note: entry.status === 'current' ? '' : 'No longer matches these filters' };
  });
  return matched.every(Boolean) ? matched : null;
}
function expireExecutionPage() {
  const view = executionHistory;
  view.notice = 'expired';
  view.retained = new Map(view.rows.map(session => [executionKey(session), 'Results expired']));
  // Page one has nothing to skip, so the next passive refresh starts a new window.
  if (view.page?.offset === 0) view.fresh = true;
}
async function loadExecutions(mode, params) {
  const view = executionHistory;
  const sequence = ++sessionRefresh.sequence;
  sessionRefresh.inFlight = sequence;
  if (mode !== 'poll') sessionRefresh.browsing = sequence;
  const query = view.query;
  const token = view.page?.pageToken;
  const rows = view.rows;
  try {
    const response = await call('/dashboard/api/sessions?' + params, { method: 'GET' });
    if (sequence !== sessionRefresh.sequence) return;
    if (mode === 'poll') {
      const matched = executionPollRows(response, token, rows);
      if (!matched) throw new Error('Invalid review execution response');
      if (executionDialogOpen() || view.page?.pageToken !== token) return;
      view.rows = matched.map(entry => entry.session);
      view.retained = new Map(matched.filter(entry => entry.note).map(entry => [executionKey(entry.session), entry.note]));
      // Once shown, keep the notice available until the operator starts a new window.
      if (response.newResults && !view.notice) view.notice = 'new';
    } else {
      if (!isExecutionPage(response)) throw new Error('Invalid review execution response');
      if (executionDialogOpen()) return;
      if (mode === 'fresh') {
        view.shown = query;
        view.fresh = !sameExecutionQuery(query, view.query);
        view.notice = '';
      }
      view.choices = response.choices ?? null;
      view.page = {
        pageToken: response.pageToken, total: response.total, offset: response.offset,
        hasPrevious: response.hasPrevious, hasNext: response.hasNext,
      };
      view.rows = response.rows;
      view.retained = new Map();
    }
    view.error = '';
    renderExecutionHistory(mode === 'poll');
    const updated = executionTime(new Date().toISOString());
    if (updated) $('sessions-updated-at').replaceChildren('Updated ', updated);
  } catch (error) {
    if (sequence !== sessionRefresh.sequence) return;
    if (error.code === 'results_changed' && mode === 'navigate') {
      // The displayed page is still exact; only browsing the fixed window is refused.
      if (!view.notice || view.notice === 'new') view.notice = 'changed';
      view.error = '';
    } else if (error.code === 'page_expired' && mode !== 'fresh' && view.page?.pageToken === token) {
      expireExecutionPage();
      view.error = '';
    } else {
      view.error = 'Unable to refresh review executions. Displayed data may be out of date. ' + error.message;
    }
    renderExecutionHistory(true);
  } finally {
    if (sessionRefresh.inFlight === sequence) sessionRefresh.inFlight = 0;
    if (sessionRefresh.browsing === sequence) sessionRefresh.browsing = 0;
  }
}
/**
 * Passive refreshes poll the displayed attempts; force skips the busy guards (Refresh,
 * Apply, Show latest results, after Stop) and resetPage starts a new window on page one.
 */
async function refreshSessions(force = false, resetPage = force) {
  if (!force && (sessionRefresh.inFlight || state.busy || executionDialogOpen())) return;
  const view = executionHistory;
  if (resetPage || view.fresh || !view.page) return loadExecutions('fresh', executionQueryParams(view.query));
  // A pending browse replaces the displayed page; a poll must not discard it as a late read.
  if (view.notice === 'expired' || sessionRefresh.browsing) return;
  return loadExecutions('poll', new URLSearchParams({ pageToken: view.page.pageToken }));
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
