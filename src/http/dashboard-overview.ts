/** Frontend-only dashboard asset; assembled into the single page script. */
export const dashboardOverviewScript = String.raw`
const hideActionIdentities = new WeakMap();
function renderTypedCard(item, openNotices) {
  const queued = item.kind === 'QUEUED' || item.kind === 'CONFLICTING';
  const identity = (item.repositoryLabel ?? 'Repository unavailable') + ' #' + item.pullRequestNumber;
  // These keys only restore UI focus; action payloads always use the captured status card.
  const focusKey = JSON.stringify([item.repositoryId, item.pullRequestNumber, item.headSha, item.kind, item.jobId, item.kind === 'COMPLETED' ? item.submittedAt : null, item.kind === 'COMPLETED' ? item.dismissalEpoch : null]);
  const el = document.createElement('article');
  el.className = 'card';
  const head = document.createElement('div');
  head.className = 'overview-card-head';
  const cardSummary = document.createElement('div');
  cardSummary.className = 'overview-card-summary';
  const identityWrap = document.createElement('div');
  identityWrap.className = 'card-identity';
  const link = document.createElement('a');
  link.className = 'pr-link';
  link.href = item.pullRequestUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = identity;
  link.setAttribute('aria-label', 'Open pull request ' + identity + ' in a new tab');
  link.dataset.boardFocus = focusKey + ':pr';
  identityWrap.append(link);
  const authorLogin = typeof item.authorLogin === 'string' ? item.authorLogin.trim().replace(/^@+/, '').trim() : '';
  if (authorLogin) {
    const author = document.createElement('div');
    author.className = 'author';
    author.textContent = '@' + authorLogin;
    identityWrap.append(author);
  }
  cardSummary.append(identityWrap);
  const topActions = document.createElement('div');
  topActions.className = 'card-top-actions';
  const addAction = (key, icon, label, onClick, variant) => {
    const button = iconButton({ icon, label: label + ' for ' + identity, tooltip: label, onClick: () => onClick(button), variant });
    button.dataset.boardFocus = focusKey + ':' + key;
    topActions.append(button);
    return button;
  };
  if (item.cancellable && item.jobId && (queued || item.kind === 'RUNNING')) {
    addAction('stop', 'stop', 'Stop review', (button) => openStop(item, button), 'danger');
  }
  if (item.jobId && (item.retryable === true || item.unresolvedPost === true)) {
    addAction('retry', 'retry', 'Retry review', async (button) => {
      if (item.unresolvedPost === true) {
        if (document.querySelector('dialog[open]')) return;
        try {
          button.focus({ preventScroll: true });
          const confirmed = await confirmDialog({
            title: 'Retry review for ' + identity + '?',
            copy: 'Check the pull request on GitHub first. Retry only if no Parang review was posted for this head. Retrying may post a second review.',
            confirmLabel: 'Retry review',
          });
          if (!confirmed) { resumeBoardRefresh(); return; }
        } catch (error) {
          say(message, error.message, true);
          return;
        }
        await mutateBoardCard('/dashboard/api/retry', { jobId: item.jobId, unresolvedPost: true, headSha: item.headSha });
      } else {
        await mutateBoardCard('/dashboard/api/retry', { jobId: item.jobId });
      }
    });
  }
  if (item.kind === 'COMPLETED' && item.mergedWithoutFix) {
    addAction('dismiss', 'close', 'Dismiss merged review', (button) => openDismiss(item, button));
  }
  if (item.kind === 'COMPLETED' && item.lane === 'Completed') {
    const body = { repositoryId: item.repositoryId, pullRequestNumber: item.pullRequestNumber, headSha: item.headSha, submittedAt: item.submittedAt, dismissalEpoch: item.dismissalEpoch };
    const button = addAction('hide-completed', 'close', 'Hide completed card', (trigger) => confirmHideCard(identity, trigger, '/dashboard/api/dismiss-completed', body));
    hideActionIdentities.set(button, { path: '/dashboard/api/dismiss-completed', body, headSha: item.headSha });
  }
  if (item.kind === 'INACTIVE' && item.tag === 'STOPPED' && item.jobId && item.stopToken) {
    const body = { jobId: item.jobId, stopToken: item.stopToken };
    const button = addAction('hide-stopped', 'close', 'Hide stopped card', (trigger) => confirmHideCard(identity, trigger, '/dashboard/api/dismiss-stopped', body));
    hideActionIdentities.set(button, { path: '/dashboard/api/dismiss-stopped', body, headSha: item.headSha });
  }
  const cardState = document.createElement('div');
  cardState.className = 'card-state';
  const [label, tone] = overviewCardBadge(item);
  cardState.append(badge(label, tone));
  if (item.kind === 'RUNNING' && typeof item.environmentLabel === 'string' && item.environmentLabel.trim()) {
    const placement = document.createElement('span');
    placement.className = 'card-environment';
    placement.textContent = item.environmentLabel;
    cardState.append(placement);
  }
  cardSummary.append(cardState);
  head.append(cardSummary);
  if (topActions.childElementCount) head.append(topActions);
  el.append(head);

  const inactive = item.kind === 'INACTIVE';
  const reason = inactive ? item.reason
    : item.kind === 'OWNER_CONFIRMATION' ? 'No formal verdict was published.'
    : null;
  if (reason && reason.trim() && reason !== item.tag && reason.replace(/\.$/, '') !== label) {
    const detail = document.createElement('p');
    detail.className = inactive ? 'reason-box' + (item.tag === 'FAILED' ? ' error' : '') : 'card-reason';
    detail.textContent = reason;
    el.append(detail);
  }

  if ((item.kind === 'QUEUED' || inactive) && item.firstFailure) {
    const firstFailure = document.createElement('p');
    firstFailure.className = 'card-reason';
    firstFailure.textContent = 'First failure: ' + item.firstFailure.stage + ' · ' + item.firstFailure.reason;
    el.append(firstFailure);
  }

  const updated = uiTime(item.updatedAt, { relative: true });
  const submitted = item.kind === 'COMPLETED' ? uiTime(item.submittedAt) : null;
  if (updated || submitted) {
    const meta = document.createElement('div');
    meta.className = 'card-meta';
    if (submitted) {
      const stamp = document.createElement('span');
      stamp.append('Submitted ', submitted);
      meta.append(stamp);
    }
    if (updated && !submitted) {
      const stamp = document.createElement('span');
      stamp.append('Updated ', updated);
      meta.append(stamp);
    }
    el.append(meta);
  }
  if (inactive && item.tag === 'BLOCKED' && item.checkoutPolicyNotice) {
    const labels = {
      PENDING: 'Notice pending.', RESERVED: 'Notice pending.', DEFERRED: 'Notice delivery deferred.',
      POST_FENCED: 'Notice delivery is unconfirmed.', AMBIGUOUS: 'Notice delivery is unconfirmed.',
      RECONCILING: 'Notice delivery is unconfirmed.', CONFIRMED: 'Notice reported.',
      ABSENT: 'Notice not observed.', STOPPED: 'Notice delivery stopped.',
    };
    const { state: deliveryState, reviewUrl } = item.checkoutPolicyNotice;
    if (Object.hasOwn(labels, deliveryState)) {
      const fragment = typeof reviewUrl === 'string' && reviewUrl.match(/#pullrequestreview-[1-9][0-9]*$/)?.[0];
      const confirmedLink = deliveryState === 'CONFIRMED' && fragment && reviewUrl === item.pullRequestUrl + fragment;
      const detail = document.createElement(confirmedLink ? 'details' : 'p');
      detail.className = 'metric-note checkout-policy-notice';
      detail.setAttribute('aria-label', 'Checkout policy notice delivery');
      if (confirmedLink) {
        const summary = document.createElement('summary');
        summary.textContent = labels[deliveryState];
        summary.dataset.boardFocus = focusKey + ':notice';
        const receipt = document.createElement('a');
        receipt.textContent = 'View notice';
        receipt.href = reviewUrl;
        receipt.target = '_blank';
        receipt.rel = 'noopener noreferrer';
        receipt.setAttribute('aria-label', 'View checkout policy notice for ' + identity);
        receipt.dataset.boardFocus = focusKey + ':notice-link';
        detail.dataset.boardNotice = focusKey;
        detail.toggleAttribute('open', openNotices.has(focusKey));
        detail.append(summary, receipt);
      } else {
        detail.setAttribute('role', 'note');
        detail.textContent = labels[deliveryState];
      }
      el.append(detail);
    }
  }
  const retryNotBefore = item.retryNotBefore ?? (queued ? item.gate?.retryNotBefore : undefined);
  if (queued || item.kind === 'PUBLICATION_RETRYING') {
    const retry = uiTime(retryNotBefore);
    if (retry) {
      const retryAt = document.createElement('p');
      retryAt.className = 'metric-note';
      retryAt.append('Retry after ', retry);
      el.append(retryAt);
    }
  }
  if (queued && item.cancellable && item.jobId && Number.isFinite(item.priority)) {
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const priority = uiSelect({
      label: 'Priority for ' + identity,
      value: String(item.priority),
      options: [
        { value: '100', label: 'Critical' }, { value: '50', label: 'High' },
        { value: '0', label: 'Normal' }, { value: '-50', label: 'Low' },
      ],
      onChange: async (value) => {
        const saved = await mutateBoardCard('/dashboard/api/priority', { jobId: item.jobId, priority: Number(value) });
        if (!saved) priority.setValue(String(item.priority));
      },
    });
    priority.element.querySelector('.ui-select-trigger').dataset.boardFocus = focusKey + ':priority';
    actions.append(priority.element);
    el.append(actions);
  }
  return el;
}

function overviewCardBadge(item) {
  switch (item.kind) {
    case 'CONFLICTING': return ['CONFLICTING', 'danger'];
    case 'CI_BLOCKED': return ['CI failed', 'danger'];
    case 'RUNNING': return ['In progress', 'info'];
    case 'REQUESTED_AWAITING_CI':
      if (item.tag === 'CI APPROVAL WAITING') return ['CI APPROVAL WAITING', 'neutral'];
      return item.ciRunning === true ? ['CI in progress', 'warn'] : ['Review requested', 'neutral'];
    case 'REQUESTED_AWAITING_ADMISSION':
      if (item.ciRunning === true) return ['CI in progress', 'warn'];
      return item.ciRunning === false && item.ciStatus ? ['Ready', 'ok'] : ['Review requested', 'neutral'];
    case 'QUEUED': {
      const ci = item.ciObservation;
      if (ci?.ciApprovalWaiting === true && ci.policyCurrent === true && ci.status === 'PENDING') {
        return ['CI APPROVAL WAITING', 'neutral'];
      }
      if (item.gate.kind === 'CI_RUNNING' || (ci?.policyCurrent === true && ci.running === true)) return ['CI in progress', 'warn'];
      if (!ci) return item.ciBypass === true ? ['Ready', 'ok'] : ['Review requested', 'neutral'];
      if (ci.policyCurrent !== true) return ['Review requested', 'neutral'];
      if (ci.requirePassedCi && ci.status !== 'PASSED') {
        return ci.status === 'PENDING' ? ['Review requested', 'neutral'] : ['CI failed', 'danger'];
      }
      return ['Ready', 'ok'];
    }
    case 'COMPLETED':
      if (item.mergedWithoutFix || item.tag === 'MERGED WITHOUT FIX') return ['Merged without a fix', 'merged'];
      if (item.tag === 'CHANGES REQUESTED') return ['Changes requested', 'danger'];
      if (item.tag === 'APPROVED') return ['Approved', 'ok'];
      if (item.tag === 'COMMENTED') return ['Commented', 'neutral'];
      break;
  }
  return [item.tag, 'neutral'];
}

let boardCardMutations = 0;
function boardFocusTarget(trigger) {
  const action = hideActionIdentities.get(trigger);
  return Array.from($('board').querySelectorAll('[data-board-focus]')).find((node) => {
    if (node.dataset.boardFocus !== trigger.dataset.boardFocus) return false;
    if (!action) return true;
    const candidate = hideActionIdentities.get(node);
    return candidate?.path === action.path && candidate.headSha === action.headSha &&
      JSON.stringify(candidate.body) === JSON.stringify(action.body) &&
      !node.disabled && !node.closest('[hidden]') && node.getClientRects().length;
  }) ?? $('board-sort-trigger');
}
async function confirmHideCard(identity, trigger, path, body) {
  if (document.querySelector('dialog[open]') || boardCardMutations) return;
  const confirmed = await confirmDialog({
    title: 'Hide card for ' + identity + '?',
    copy: 'This hides the card from Overview. It does not delete the pull request or review, or stop or requeue anything.',
    cancelLabel: 'Keep visible', confirmLabel: 'Hide card', trigger,
    fallback: () => boardFocusTarget(trigger),
  });
  if (!confirmed) { resumeBoardRefresh(); return; }
  await mutateBoardCard(path, body, true);
  resumeBoardRefresh();
}
async function mutateBoardCard(path, body, reconcileOnError = false) {
  boardCardMutations++;
  try {
    await call(path, jsonOptions(body));
    await refresh(true);
    return true;
  } catch (error) {
    say(message, error.message, true);
    if (reconcileOnError) void refresh(true, error.message);
    return false;
  } finally {
    boardCardMutations--;
  }
}

function activityCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function drawReviewActivity(activity) {
  if (!Array.isArray(activity?.runningOnDisabled) ||
      ![activity.runningOnEnabled, activity.starting, activity.unresolved,
        activity.finishing, activity.publicationRecovery, activity.unplaced].every(activityCount) ||
      !activity.runningOnDisabled.every(worker => typeof worker?.environmentId === 'string' &&
        worker.environmentId.length > 0 && typeof worker.label === 'string' &&
        activityCount(worker.count) && worker.count > 0)) {
    $('metric-active').textContent = '—';
    $('metric-active-note').textContent = 'Worker activity unavailable';
    $('metric-active-note').hidden = false;
    setDrainNotice('Worker activity unavailable. Current drain status is unknown.');
    return;
  }
  const disabledRunning = activity.runningOnDisabled.reduce((total, worker) => total + worker.count, 0);
  $('metric-active').textContent = String(activity.runningOnEnabled + disabledRunning);
  const other = [
    [activity.starting, 'starting'],
    [activity.unresolved, 'stop or state unconfirmed'],
    [activity.finishing, 'finishing after execution'],
    [activity.publicationRecovery, 'recovering publication'],
    [activity.unplaced, 'without confirmed placement'],
  ].filter(([count]) => count > 0).map(([count, label]) => count + ' ' + label);
  $('metric-active-note').textContent = other.length ? 'Not counted: ' + other.join(', ') : '';
  $('metric-active-note').hidden = other.length === 0;
  setDrainNotice(activity.runningOnDisabled.map(({ label, count }) =>
    label + ' disabled · No new reviews will be assigned. ' +
    (count === 1 ? '1 existing review is still running.' : count + ' existing reviews are still running.')
  ).join(' '));
}

function drawCards(status) {
  if (!Array.isArray(status?.cards) || !Number.isSafeInteger(status.queueDepth))
    throw new Error('Invalid dashboard status response.');
  const cards = status.cards;
  updateBoardRepositoryOptions(cards);
  renderCardBoard(cards);
  state.lastStatus = status;
  drawReviewActivity(status.reviewActivity);
  $('metric-queued').textContent = String(status.queueDepth);
  $('metric-queued-note').textContent = 'Not yet claimed';
  $('metric-completed').textContent = String(cards.filter((item) => item.lane === 'Completed').length);
  $('metric-inactive').textContent = String(cards.filter((item) => item.lane === 'Inactive').length);
  const hold = status.updateHold;
  const holdNote = $('update-hold');
  const holdCopy = hold ? (hold.kind === 'rollback' ? 'Rollback ' : 'Update ') + hold.id + ' to ' + hold.target +
    ' holds new starts on all workers (' + hold.phase + '). Saved worker limits are unchanged; see parang update --status.' : '';
  holdNote.hidden = !hold;
  const notice = holdNote.querySelector('p');
  if (notice.textContent !== holdCopy) notice.textContent = holdCopy;
  $('parang-version').textContent = status.version ?? '';
  const now = new Date();
  const updated = uiTime(now.toISOString());
  updated.textContent = now.toLocaleTimeString();
  $('updated-at').replaceChildren('Updated ', updated);
  say(message, '');
}

function sortedCards(cards, direction) {
  return [...cards].sort((left, right) => {
    const a = typeof left.updatedAt === 'string' ? Date.parse(left.updatedAt) : NaN;
    const b = typeof right.updatedAt === 'string' ? Date.parse(right.updatedAt) : NaN;
    if (Number.isFinite(a) !== Number.isFinite(b)) return Number.isFinite(a) ? -1 : 1;
    if (Number.isFinite(a) && a !== b) return direction === 'asc' ? a - b : b - a;
    if (left.repositoryId < right.repositoryId) return -1;
    if (left.repositoryId > right.repositoryId) return 1;
    return left.pullRequestNumber - right.pullRequestNumber;
  });
}

function renderCardBoard(cards) {
  const groups = new Map([['In progress', []], ['Queued', []], ['Completed', []], ['Inactive', []]]);
  for (const item of sortedCards(cards, state.cardSortDirection)) groups.get(item.lane)?.push(item);
  const board = $('board');
  const focused = document.activeElement;
  const focusKey = board.contains(focused) ? focused.dataset.boardFocus : null;
  const openNotices = new Set(Array.from(board.querySelectorAll('[data-board-notice][open]'), node => node.dataset.boardNotice));
  const lanes = [];
  const repositoryId = boardRepositorySelect.value;
  groups.forEach((items, name) => {
    const lane = document.createElement('section');
    lane.className = 'lane';
    const head = document.createElement('div');
    head.className = 'lane-head';
    const label = document.createElement('h3');
    label.textContent = name;
    const count = document.createElement('span');
    count.className = 'lane-count';
    const matching = repositoryId ? items.filter((item) => item.repositoryId === repositoryId) : items;
    if (repositoryId) {
      const match = document.createElement('span');
      match.className = 'match';
      match.textContent = String(matching.length);
      count.append(match, ' / ' + items.length);
    } else count.textContent = String(items.length);
    head.append(label, count);
    lane.append(head);
    if (!matching.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = repositoryId ? 'No matching reviews' : 'Nothing here';
      lane.append(empty);
    } else {
      const expanded = expandedBoardLanes.has(name);
      const shown = state.showAllCards ? matching : matching.slice(0, 5);
      for (const item of shown) lane.append(renderTypedCard(item, openNotices));
      if (!state.showAllCards && matching.length > 5) {
        const rest = document.createElement('div');
        rest.id = 'board-lane-extra-' + lanes.length;
        rest.hidden = !expanded;
        if (expanded) for (const item of matching.slice(5)) rest.append(renderTypedCard(item, openNotices));
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'btn btn-ghost btn-compact lane-more';
        more.textContent = expanded ? 'Show fewer' : 'Show ' + (matching.length - 5) + ' more';
        more.setAttribute('aria-expanded', String(expanded));
        more.setAttribute('aria-controls', rest.id);
        more.setAttribute('aria-label', more.textContent + ' in ' + name);
        more.dataset.boardFocus = 'lane:' + name;
        more.onclick = () => {
          if (expanded) expandedBoardLanes.delete(name);
          else expandedBoardLanes.add(name);
          more.focus({ preventScroll: true });
          renderCardBoard(state.lastStatus.cards);
        };
        lane.append(more, rest);
      }
    }
    lanes.push(lane);
  });
  board.replaceChildren(...lanes);
  if (focusKey) boardFocusTarget(focused).focus({ preventScroll: true });
}

function toggleCardSort(value) {
  state.cardSortDirection = value;
  if (state.lastStatus) renderCardBoard(state.lastStatus.cards);
}
function toggleCardFold(value) {
  state.showAllCards = value === 'all';
  if (state.lastStatus) renderCardBoard(state.lastStatus.cards);
}
function changeBoardRepository() {
  boardClearFilters.hidden = !boardRepositorySelect.value;
  if (state.lastStatus) renderCardBoard(state.lastStatus.cards);
}
function updateBoardRepositoryOptions(cards) {
  const repositories = new Map();
  for (const { repositoryId, repositoryLabel } of cards) {
    if (repositoryId && (!repositories.has(repositoryId) || repositoryLabel)) {
      repositories.set(repositoryId, repositoryLabel || repositoryId);
    }
  }
  const selected = boardRepositorySelect.value;
  // Keep the current filter when its last card disappears during a poll.
  if (selected && !repositories.has(selected)) {
    const prior = boardRepositoryOptions.find((option) => option.value === selected);
    repositories.set(selected, prior?.label ?? selected);
  }
  const options = Array.from(repositories, ([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  options.unshift({ value: '', label: 'All repositories' });
  if (options.length !== boardRepositoryOptions.length || options.some((option, index) =>
    option.value !== boardRepositoryOptions[index].value || option.label !== boardRepositoryOptions[index].label)) {
    boardRepositoryOptions = options;
    boardRepositorySelect.setOptions(options);
  }
}

function overviewRefreshBlocked() {
  return state.busy || boardCardMutations ||
    document.querySelector('dialog[open], [data-panel=overview].active .ui-select[data-open=true]');
}
function resumeBoardRefresh() {
  if (state.refreshPending && !overviewRefreshBlocked()) void refresh();
}
function setDrainNotice(copy) {
  const banner = $('disabled-environment-drain');
  const notice = banner.querySelector('p');
  if (notice.textContent !== copy) notice.textContent = copy;
  banner.hidden = copy === '';
}
function refreshWorkerActivity() {
  setDrainNotice('Refreshing worker activity…');
  return refresh(true);
}
async function refresh(force = false, hideError = '') {
  if (!force && overviewRefreshBlocked()) { state.refreshPending = true; return; }
  if (!force && state.refreshInFlight !== 0) return;
  state.refreshPending = false;
  const requestSequence = ++state.refreshSequence;
  state.refreshInFlight = requestSequence;
  try {
    const status = await call('/dashboard/api/status', { method: 'GET' });
    if (requestSequence !== state.refreshSequence) return;
    if (!force && overviewRefreshBlocked()) { state.refreshPending = true; return; }
    const notice = hideError && message.textContent;
    drawCards(status);
    if (notice) say(message, notice, true);
  } catch (error) {
    if (requestSequence === state.refreshSequence) {
      if ($('disabled-environment-drain')?.hidden === false)
        setDrainNotice('Could not refresh worker activity. Current drain status is unknown.');
      if (!hideError || !message.textContent)
        say(message, error.message + (state.lastStatus ? ' Displayed reviews may be out of date.' : ''), true);
    }
  } finally {
    if (state.refreshInFlight === requestSequence) state.refreshInFlight = 0;
  }
}

function cancellationRequest(job) {
  const target = job.cancellation || (job.state === 'RUNNING' ? { kind: 'execution', attempt: job.attempt } : null);
  if (target?.kind === 'execution' && Number.isSafeInteger(target.attempt) && target.attempt > 0)
    return { path: '/dashboard/api/cancel', body: { jobId: job.jobId, attempt: target.attempt } };
  if (target?.kind === 'queued' && typeof target.queuedAt === 'string' && target.queuedAt.length > 0 &&
      Number.isSafeInteger(target.afterAttempt) && target.afterAttempt >= 0)
    return { path: '/dashboard/api/cancel-queued', body: { jobId: job.jobId, queuedAt: target.queuedAt, afterAttempt: target.afterAttempt } };
  throw new Error('Cancellation identity is missing. Refresh the dashboard before stopping work.');
}
async function confirmStop() {
  const job = state.dialogJob;
  const confirm = $('stop-confirm');
  if (!job || confirm.disabled) return;
  const fromReviews = job.attempt !== undefined;
  let failure;
  confirm.disabled = true;
  try {
    const request = cancellationRequest(job);
    await call(request.path, jsonOptions(request.body));
  } catch (error) {
    failure = error;
  } finally {
    confirm.disabled = false;
    closeStop(false);
  }
  await refresh(true);
  if (fromReviews) await refreshSessions(true, false);
  if (failure) say(fromReviews ? $('review-message') : message, 'Unable to stop this work: ' + failure.message, true);
}
function openStop(job, trigger = document.activeElement) {
  if (document.querySelector('dialog[open]')) return;
  state.dialogJob = job;
  state.focusReturn = trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
  $('stop-copy').textContent = 'Stop review ' + (job.repositoryLabel ?? 'Repository unavailable') + ' #' + job.pullRequestNumber + '? ' +
    (job.cancellation?.kind === 'queued' ? 'Only this queued request will be cancelled. If it starts or is retried, refresh and try again.'
      : 'Only the displayed execution attempt will be stopped.');
  showDialog($('stop-dialog'), $('stop-close'));
}
function closeStop(resume = true) {
  if ($('stop-confirm').disabled) return;
  state.dialogJob = null;
  closeBoardDialog('stop-dialog', resume);
}
function openDismiss(job, trigger = document.activeElement) {
  if (document.querySelector('dialog[open]')) return;
  state.dismissJob = job;
  state.focusReturn = trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
  $('dismiss-copy').textContent = 'Dismiss merged review ' + (job.repositoryLabel ?? 'Repository unavailable') + ' #' + job.pullRequestNumber +
    '? This hides this exact merged evidence epoch until GitHub records new evidence.';
  showDialog($('dismiss-dialog'), $('dismiss-close'));
}
function closeDismiss(resume = true) {
  if ($('dismiss-confirm').disabled) return;
  state.dismissJob = null;
  closeBoardDialog('dismiss-dialog', resume);
}
function closeBoardDialog(id, resume) {
  hideDialog($(id));
  const trigger = state.focusReturn;
  state.focusReturn = null;
  const target = trigger?.isConnected ? trigger : document.querySelector('.tab[aria-selected="true"]');
  target?.focus({ preventScroll: true });
  if (resume) resumeBoardRefresh();
}

$('stop-confirm').onclick = confirmStop;
$('dismiss-confirm').onclick = async () => {
  const job = state.dismissJob;
  const confirm = $('dismiss-confirm');
  if (!job || confirm.disabled) return;
  let failure;
  confirm.disabled = true;
  try {
    await call('/dashboard/api/dismiss', jsonOptions({ repositoryId: job.repositoryId, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha }));
  } catch (error) {
    failure = error;
  } finally {
    confirm.disabled = false;
    closeDismiss(false);
  }
  await refresh(true);
  if (failure) say(message, failure.message, true);
};
for (const [name, close] of [['stop', closeStop], ['dismiss', closeDismiss]]) {
  const dialog = $(name + '-dialog');
  $(name + '-close').onclick = () => close();
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  trapDialog(dialog);
}

const expandedBoardLanes = new Set();
let boardRepositoryOptions = [{ value: '', label: 'All repositories' }];
const boardRepositorySelect = uiSelect({
  label: 'Repository', id: 'board-repository-trigger', value: '',
  options: boardRepositoryOptions, onChange: changeBoardRepository,
});
const boardClearFilters = document.createElement('button');
boardClearFilters.type = 'button';
boardClearFilters.className = 'btn btn-ghost';
boardClearFilters.textContent = 'Clear filters';
boardClearFilters.hidden = true;
boardClearFilters.onclick = () => {
  boardRepositorySelect.setValue('');
  if (state.lastStatus) updateBoardRepositoryOptions(state.lastStatus.cards);
  changeBoardRepository();
  $('board-repository-trigger').focus({ preventScroll: true });
};
$('board-repository-filter').append(boardRepositorySelect.element);
$('board-sort').append(uiSelect({
  label: 'Sort pull requests', id: 'board-sort-trigger', value: state.cardSortDirection,
  options: [{ value: 'desc', label: 'Recently updated' }, { value: 'asc', label: 'Least recently updated' }],
  onChange: toggleCardSort,
}).element);
$('board-show').append(uiSelect({
  label: 'Show cards per lane', value: state.showAllCards ? 'all' : 'top',
  options: [{ value: 'top', label: 'Top 5' }, { value: 'all', label: 'All' }],
  onChange: toggleCardFold,
}).element);
$('board-show').closest('.board-controls').append(boardClearFilters);
`;
