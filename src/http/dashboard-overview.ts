/** Frontend-only dashboard asset; assembled into the single page script. */
export const dashboardOverviewScript = String.raw`
const boardActionIdentities = new WeakMap();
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
  const retryAction = boardRetryAction(item);
  const stopAction = boardStopAction(item);
  // Every Overview action on a card, Hide included, waits while one of its exact targets is unsettled.
  const cardAction = () => pendingCardAction(item);
  const shownAction = cardAction();
  const addAction = (key, icon, label, onClick, variant) => {
    const button = iconButton({ icon, label: label + ' for ' + identity, tooltip: label, onClick: () => onClick(button), variant });
    button.dataset.boardFocus = focusKey + ':' + key;
    if (shownAction) button.setAttribute('aria-disabled', 'true');
    topActions.append(button);
    return button;
  };
  if (stopAction) {
    const stop = addAction('stop', 'stop', 'Stop review', (button) => {
      const busy = cardAction();
      if (busy) return guardedBoardAction(identity, busy);
      openStop(item, button, 'board');
    }, 'danger');
    boardActionIdentities.set(stop, stopAction.key);
  }
  if (retryAction) {
    const retry = addAction('retry', 'retry', 'Retry review', async (button) => {
      const busy = cardAction();
      if (busy) return guardedBoardAction(identity, busy);
      if (item.unresolvedPost === true) {
        if (document.querySelector('dialog[open]')) return;
        try {
          button.focus({ preventScroll: true });
          const confirmed = await confirmDialog({
            title: 'Retry review for ' + identity + '?',
            copy: 'Check the pull request on GitHub first. Retry only if no Parang review was posted for this head. Retrying may post a second review.',
            confirmLabel: 'Retry review', trigger: button, fallback: () => boardFocusTarget(button),
          });
          if (!confirmed) { resumeBoardRefresh(); return; }
        } catch (error) {
          say(message, error.message, true);
          return;
        }
        if (cardAction()) { resumeBoardRefresh(); return; }
      }
      await runBoardAction(retryAction, { label: 'Retrying…', announcement: 'Retrying review for ' + identity, identity, trigger: button });
      resumeBoardRefresh();
    });
    boardActionIdentities.set(retry, retryAction.key);
  }
  // A Hide shown again after its response limit stays guarded until its outcome is known.
  const unlessBusy = (hide, open) => (trigger) => {
    const busy = cardAction() ?? boardActions.get(hide.key);
    if (busy) return guardedBoardAction(identity, busy);
    open(trigger);
  };
  for (const hide of boardHideActions(item)) {
    const button = hide.path === '/dashboard/api/dismiss'
      ? addAction('dismiss', 'close', 'Dismiss merged review', unlessBusy(hide, (trigger) => openDismiss(item, trigger)))
      : addAction(hide.path === '/dashboard/api/dismiss-completed' ? 'hide-completed' : 'hide-stopped', 'close',
        hide.path === '/dashboard/api/dismiss-completed' ? 'Hide completed card' : 'Hide stopped card',
        unlessBusy(hide, (trigger) => confirmHideCard(identity, trigger, hide, item)));
    if (boardActions.has(hide.key)) button.setAttribute('aria-disabled', 'true');
    boardActionIdentities.set(button, hide.key);
  }
  const cardState = document.createElement('div');
  cardState.className = 'card-state';
  const [label, tone] = overviewCardBadge(item);
  const stateBadge = badge(label, tone);
  cardState.append(stateBadge);
  // Keep a single phase badge and show publication detail without requiring hover.
  if ((item.kind === 'PUBLICATION_RETRYING' || item.kind === 'PUBLICATION_RECONCILING') && item.phase === 'Finalizing') {
    const publicationDetail = document.createElement('span');
    publicationDetail.className = 'card-publication';
    publicationDetail.textContent = item.copy;
    cardState.append(publicationDetail);
  }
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
  // A queued card names only the server's wait reason (failed required CI or source
  // preparation); its badge keeps describing CI, so an approval hold adds no line.
  const reason = inactive ? item.reason
    : item.kind === 'OWNER_CONFIRMATION' ? 'No formal verdict was published.'
    : item.kind === 'QUEUED' && typeof item.waitReason === 'string' ? item.waitReason
    : null;
  const restatesBadge = (text) => {
    const normalized = text.trim().replace(/\.$/, '').toLowerCase();
    return normalized === String(item.tag ?? '').toLowerCase() || normalized === label.toLowerCase();
  };
  if (reason && reason.trim() && !restatesBadge(reason)) {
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
        const busy = cardAction();
        if (busy) {
          priority.setValue(String(item.priority));
          guardedBoardAction(identity, busy);
          return;
        }
        const saved = await mutateBoardCard('/dashboard/api/priority', { jobId: item.jobId, priority: Number(value) });
        if (!saved) priority.setValue(String(item.priority));
      },
    });
    priority.element.querySelector('.ui-select-trigger').dataset.boardFocus = focusKey + ':priority';
    actions.append(priority.element);
    el.append(actions);
  }
  // An unsettled Retry/Stop draws one layer inside the original card; a stale one keeps only the guard.
  if (shownAction && !shownAction.stale) {
    el.setAttribute('aria-busy', 'true');
    const layer = document.createElement('div');
    layer.className = 'card-pending';
    const status = document.createElement('div');
    status.className = 'card-pending-status';
    const spinner = document.createElement('span');
    spinner.className = 'card-pending-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const pendingLabel = document.createElement('span');
    pendingLabel.className = 'card-pending-label';
    pendingLabel.textContent = shownAction.label;
    status.append(spinner, pendingLabel);
    layer.append(status);
    el.append(layer);
  }
  return el;
}

const inactiveBadgeLabels = { FAILED: 'Failed', STOPPED: 'Stopped', CANCELLED: 'Cancelled', BLOCKED: 'Blocked' };
function ciActivityBadge(activity) {
  switch (activity) {
    case 'queued': return ['CI queued', 'warn'];
    case 'in_progress': return ['CI in progress', 'warn'];
    case 'pending': return ['CI pending', 'warn'];
  }
}
function overviewCardBadge(item) {
  switch (item.kind) {
    case 'CONFLICTING': return ['Conflicting', 'danger'];
    case 'CI_BLOCKED': return ['CI failed', 'danger'];
    case 'RUNNING':
      if (item.phase === 'Preparing') return ['Preparing', 'warn'];
      if (item.phase === 'Finalizing') return ['Finalizing', 'ok'];
      // Admitted execution, and the lane-level fallback for unknown legacy evidence.
      return ['In progress', 'info'];
    case 'PUBLICATION_RETRYING':
    case 'PUBLICATION_RECONCILING':
      if (item.phase === 'Finalizing') return ['Finalizing', 'ok'];
      return [item.kind === 'PUBLICATION_RETRYING' ? 'Publication retry' : 'Publication reconciliation', 'neutral'];
    case 'REQUESTED_AWAITING_CI':
      if (item.tag === 'CI APPROVAL WAITING' && item.ciEvaluatorVersion === 1) return ['CI approval waiting', 'neutral'];
      if (item.ciEvaluatorVersion === 1 && item.ciActivity) {
        return ciActivityBadge(item.ciActivity) ?? ['Review requested', 'neutral'];
      }
      return ['Review requested', 'neutral'];
    case 'REQUESTED_AWAITING_ADMISSION':
      if (item.ciEvaluatorVersion === 1 && item.ciActivity) return ciActivityBadge(item.ciActivity);
      return item.ciEvaluatorVersion === 1 &&
        item.ciPolicyResult === 'SATISFIED' &&
        item.ciRunning === false &&
        item.ciStatus === 'PASSED'
        ? ['Ready', 'ok']
        : ['Review requested', 'neutral'];
    case 'QUEUED': {
      const ci = item.ciObservation;
      const optionalCi = ci?.requirePassedCi === false;
      if (
        !optionalCi &&
        ci?.ciApprovalWaiting === true &&
        ci.ciEvaluatorVersion === 1 &&
        ci.policyCurrent === true &&
        ci.status === 'PENDING'
      ) {
        return ['CI approval waiting', 'neutral'];
      }
      if (optionalCi) return ['Ready', 'ok'];
      if (item.gate.kind === 'CI_FAILED') return ['CI failed', 'danger'];
      if (ci?.ciEvaluatorVersion === 1 && ci.policyCurrent === true && ci.ciActivity) {
        return ciActivityBadge(ci.ciActivity) ?? ['Review requested', 'neutral'];
      }
      if (!ci) return item.ciBypass === true ? ['Ready', 'ok'] : ['Review requested', 'neutral'];
      if (ci.policyCurrent !== true) return ['Review requested', 'neutral'];
      if (ci.requirePassedCi && ci.status !== 'PASSED') {
        return ci.status === 'PENDING' ? ['Review requested', 'neutral'] : ['CI failed', 'danger'];
      }
      return ci.ciEvaluatorVersion === 1 &&
        ci.ciPolicyResult === 'SATISFIED' &&
        ci.status === 'PASSED'
        ? ['Ready', 'ok']
        : ['Review requested', 'neutral'];
    }
    case 'COMPLETED':
      if (item.mergedWithoutFix || item.tag === 'MERGED WITHOUT FIX') return ['Merged without a fix', 'merged'];
      if (item.tag === 'CHANGES REQUESTED') return ['Changes requested', 'danger'];
      if (item.tag === 'APPROVED') return ['Approved', 'ok'];
      if (item.tag === 'COMMENTED') return ['Commented', 'neutral'];
      break;
    case 'OWNER_CONFIRMATION': return ['Owner confirmation required', 'neutral'];
    case 'INACTIVE':
      if (Object.hasOwn(inactiveBadgeLabels, item.tag)) return [inactiveBadgeLabels[item.tag], 'neutral'];
      break;
  }
  // Canonical tags stay machine tokens; an unmapped one is never shown as the badge.
  return ['Unknown state', 'neutral'];
}

/*
 * Exact action targets. Keys stay in memory only (stop tokens never reach the DOM) and capture
 * the identity the server checks plus the displayed evidence, so a force-push, new job, new
 * execution attempt, new merged review (submittedAt) or new completed evidence epoch is a different target.
 * A Retry is scoped to the displayed generation: a later stop of the same job and head (new stopToken)
 * is a different target.
 */
function boardRetryAction(item) {
  if (!item.jobId || (item.retryable !== true && item.unresolvedPost !== true)) return null;
  const body = item.unresolvedPost === true ? { jobId: item.jobId, unresolvedPost: true, headSha: item.headSha } : { jobId: item.jobId };
  const generation = [item.kind, item.tag, item.stopToken, item.retryAttempt, item.evidenceEpoch];
  return { key: JSON.stringify(['retry', item.jobId, item.headSha, generation]), request: { path: '/dashboard/api/retry', body } };
}
function boardStopAction(item) {
  const queued = item.kind === 'QUEUED' || item.kind === 'CONFLICTING';
  if (!item.cancellable || !item.jobId || !(queued || item.kind === 'RUNNING')) return null;
  try {
    const request = cancellationRequest(item);
    return { key: JSON.stringify(['stop', request.path, request.body]), request };
  } catch (error) {
    return { key: null, request: null, error };
  }
}
/** The unsettled Retry or Stop entry of this card's exact targets, from any entry point. */
function pendingCardAction(item) {
  return [boardRetryAction(item), boardStopAction(item)].map((action) => action?.key && boardActions.get(action.key)).find(Boolean) ?? null;
}
function boardHideActions(item) {
  const actions = [];
  const add = (path, body, evidence = null) =>
    actions.push({ path, key: JSON.stringify(['hide', path, body, item.headSha, evidence]), request: { path, body } });
  if (item.kind === 'COMPLETED' && item.mergedWithoutFix) {
    add('/dashboard/api/dismiss', { repositoryId: item.repositoryId, pullRequestNumber: item.pullRequestNumber, headSha: item.headSha, submittedAt: item.submittedAt });
  }
  if (item.kind === 'COMPLETED' && item.lane === 'Completed') {
    add('/dashboard/api/dismiss-completed', { repositoryId: item.repositoryId, pullRequestNumber: item.pullRequestNumber, headSha: item.headSha, submittedAt: item.submittedAt, dismissalEpoch: item.dismissalEpoch });
  }
  if (item.kind === 'INACTIVE' && item.tag === 'STOPPED' && item.jobId && item.stopToken) {
    add('/dashboard/api/dismiss-stopped', { jobId: item.jobId, stopToken: item.stopToken });
  }
  return actions;
}
/**
 * A Hide removes its card until its outcome is known, except that an unanswered POST past the
 * response limit shows the card again; an acknowledged Hide stays removed until a fresh read. A card
 * shown again is removed again only by a successful (2xx) acknowledgement, never by a failure.
 */
function boardCardHidden(item) {
  return boardActions.size > 0 && boardHideActions(item).some((hide) => {
    const entry = boardActions.get(hide.key);
    return entry !== undefined && (entry.acknowledged || !entry.stale);
  });
}
function guardedBoardAction(identity, entry) {
  if (entry.stale) say(message, 'The last action for ' + identity + ' is not confirmed yet. Displayed reviews may be out of date.', true);
}

let boardCardMutations = 0;
function boardFocusTarget(trigger, fallback = boardFilter.trigger) {
  const action = boardActionIdentities.get(trigger);
  return Array.from($('board').querySelectorAll('[data-board-focus]')).find((node) => {
    if (node.dataset.boardFocus !== trigger.dataset.boardFocus) return false;
    if (!action) return true;
    return boardActionIdentities.get(node) === action &&
      !node.disabled && !node.closest('[hidden]') && node.getClientRects().length;
  }) ?? fallback;
}
async function confirmHideCard(identity, trigger, hide, item) {
  if (document.querySelector('dialog[open]') || boardActions.has(hide.key) || pendingCardAction(item)) return;
  const confirmed = await confirmDialog({
    title: 'Hide card for ' + identity + '?',
    copy: 'This hides the card from Overview. It does not delete the pull request or review, or stop or requeue anything.',
    cancelLabel: 'Keep visible', confirmLabel: 'Hide card', trigger,
    fallback: () => boardFocusTarget(trigger),
  });
  if (!confirmed || boardActions.has(hide.key) || pendingCardAction(item)) { resumeBoardRefresh(); return; }
  await runBoardAction(hide, { announcement: 'Hiding card for ' + identity, identity, trigger });
  resumeBoardRefresh();
}
/**
 * Runs one exact-target Overview action. The target is locked and drawn synchronously; an explicit
 * 4xx rejection releases it at once, while success or an unknown outcome keeps it until a status
 * read started after settlement renders (see releaseSettledBoardActions).
 */
async function runBoardAction(action, { label = null, announcement, identity, trigger = null, errorPrefix = '' }) {
  let finishPost;
  // Resolves with the POST failure (or null) so another entry point to the same target can wait for it.
  const done = new Promise((resolve) => { finishPost = resolve; });
  const entry = { label, announcement, settledAt: null, acknowledged: false, stale: false, warning: '', timer: 0, done };
  boardActions.set(action.key, entry);
  // One limit covers the POST and the status read that confirms it; the guard outlives it.
  entry.timer = setTimeout(() => {
    if (boardActions.get(action.key) !== entry || entry.stale) return;
    entry.stale = true;
    entry.warning = (entry.settledAt === null ? 'No response yet for ' : 'Could not confirm the action for ') +
      identity + '. Displayed reviews may be out of date.';
    redrawBoardActions();
    say(message, entry.warning, true);
  }, boardActionResponseLimitMs);
  const focusedHide = !label && trigger && document.activeElement === boardFocusTarget(trigger, null);
  redrawBoardActions();
  if (focusedHide && document.activeElement === boardFilter.trigger) {
    // Only the Hide that moved focus here may reclaim it. Tabbing away,
    // even briefly, cancels restoration for this action.
    displacedHide = { key: action.key, trigger };
    boardFilter.trigger.addEventListener('blur', clearDisplacedHide, { once: true });
  }
  const status = $('board-action-status');
  if (status) status.textContent = announcement;
  let failure = null;
  try {
    await call(action.request.path, jsonOptions(action.request.body));
  } catch (error) {
    failure = error;
  }
  finishPost(failure);
  if (failure && Number.isInteger(failure.status) && failure.status >= 400 && failure.status < 500) {
    releaseBoardAction(action.key, entry);
  } else {
    // A late acknowledgement can confirm a Hide, but never restarts expired feedback.
    entry.settledAt = state.refreshSequence;
    entry.acknowledged = failure === null;
    if (entry.stale) entry.warning = 'Waiting for a fresh review status for ' + identity + '.';
  }
  redrawBoardActions();
  // The redraw restores only focus displaced by this action. A user who
  // blurred the board while the request was pending keeps their new focus.
  if (failure) say(message, errorPrefix + failure.message, true);
  await refresh(true, failure ? failure.message : '');
  return !failure;
}
async function mutateBoardCard(path, body) {
  boardCardMutations++;
  try {
    await call(path, jsonOptions(body));
    await refresh(true);
    return true;
  } catch (error) {
    say(message, error.message, true);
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
    setDrainNotice('Worker activity unavailable. Current drain status is unknown.');
    return;
  }
  setDrainNotice(activity.runningOnDisabled.map(({ label, count }) =>
    label + ' disabled · No new reviews will be assigned. ' +
    (count === 1 ? '1 existing review is still running.' : count + ' existing reviews are still running.')
  ).join(' '));
}

function drawCards(status) {
  if (!Array.isArray(status?.cards))
    throw new Error('Invalid dashboard status response.');
  renderCardBoard(status.cards);
  state.lastStatus = status;
  drawReviewActivity(status.reviewActivity);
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

let displacedHide = null;
function clearDisplacedHide() { displacedHide = null; }
function renderCardBoard(cards) {
  const groups = new Map([['In progress', []], ['Queued', []], ['Completed', []], ['Inactive', []]]);
  // Pending Hides leave the view before grouping, so counts, Top 5 and empty states use the same cards.
  for (const item of sortedCards(cards, state.cardSortDirection)) if (!boardCardHidden(item)) groups.get(item.lane)?.push(item);
  const board = $('board');
  const focused = document.activeElement;
  const focusKey = board.contains(focused) ? focused.dataset.boardFocus : null;
  const openNotices = new Set(Array.from(board.querySelectorAll('[data-board-notice][open]'), node => node.dataset.boardNotice));
  // An open Priority menu is carried into the new board while its card and value are unchanged.
  const openMenu = board.querySelector('.ui-select[data-open=true]');
  const keptSelect = openMenu && {
    root: openMenu,
    key: openMenu.querySelector('.ui-select-trigger')?.dataset.boardFocus,
    value: openMenu.querySelector('.ui-select-label')?.textContent,
  };
  const lanes = [];
  const repositoryIds = new Set(boardRepositoryIds);
  const counts = new Map();
  groups.forEach((items, name) => {
    const { metricId, headingId } = boardLaneTargets.get(name);
    const lane = document.createElement('section');
    lane.className = 'lane';
    const head = document.createElement('div');
    head.className = 'lane-head';
    const label = document.createElement('h3');
    label.id = headingId;
    // Metric tile jump target; a stable focus key restores it by identity after polling.
    label.setAttribute('tabindex', '-1');
    label.dataset.boardFocus = 'lane-heading:' + name;
    label.textContent = name;
    const count = document.createElement('span');
    count.className = 'lane-count';
    const matching = repositoryIds.size ? items.filter((item) => repositoryIds.has(item.repositoryId)) : items;
    counts.set(metricId, matching.length);
    if (repositoryIds.size) {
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
      empty.textContent = repositoryIds.size ? 'No matching reviews' : 'Nothing here';
      lane.append(empty);
    } else {
      const expanded = expandedBoardLanes.has(name);
      for (const item of matching.slice(0, 5)) lane.append(renderTypedCard(item, openNotices));
      if (matching.length > 5) {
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
  if (keptSelect?.key) {
    const replacement = lanes.flatMap((lane) => Array.from(lane.querySelectorAll('.ui-select-trigger')))
      .find((trigger) => trigger.dataset.boardFocus === keptSelect.key);
    if (replacement && replacement.querySelector('.ui-select-label')?.textContent === keptSelect.value)
      replacement.closest('.ui-select').replaceWith(keptSelect.root);
  }
  board.replaceChildren(...lanes);
  for (const [id, total] of counts) $(id).textContent = String(total);
  if (keptSelect?.root.isConnected && keptSelect.root.contains(focused)) focused.focus({ preventScroll: true });
  else if (focusKey) boardFocusTarget(focused).focus({ preventScroll: true });
  else if (displacedHide && focused === boardFilter.trigger) {
    const restored = boardFocusTarget(displacedHide.trigger, null);
    if (restored || !boardActions.has(displacedHide.key)) clearDisplacedHide();
    restored?.focus({ preventScroll: true });
  }
  syncBoardMetricTiles();
}

// Metric tiles jump to their lane only while the rendered board wraps; the computed
// board grid is the single source of truth, never viewport width or the metric grid.
const boardLaneTargets = new Map([
  ['In progress', { metricId: 'metric-active', headingId: 'board-lane-active-heading' }],
  ['Queued', { metricId: 'metric-queued', headingId: 'board-lane-queued-heading' }],
  ['Completed', { metricId: 'metric-completed', headingId: 'board-lane-completed-heading' }],
  ['Inactive', { metricId: 'metric-inactive', headingId: 'board-lane-inactive-heading' }],
]);
/** Rendered board track count; null while the board has no layout (e.g. hidden tab). */
function boardColumnCount(board) {
  if (!board.getClientRects().length) return null;
  const tracks = String(getComputedStyle(board).getPropertyValue('grid-template-columns') || '')
    .replace(/\[[^\]]*\]/g, ' ').trim();
  // Only resolved track lists count; an unresolved value is not a layout fact.
  if (!tracks || tracks === 'none' || /[(]/.test(tracks)) return 0;
  return tracks.split(/\s+/).length;
}
function syncBoardMetricTiles() {
  const board = $('board');
  const columns = boardColumnCount(board);
  if (columns === null) return;
  const lanes = board.querySelectorAll('.lane').length;
  const wrapped = columns > 0 && lanes > 0 && columns < lanes;
  for (const [lane, { metricId, headingId }] of boardLaneTargets) {
    const value = $(metricId);
    let tile = value.closest('.metric');
    const interactive = wrapped && $(headingId) !== null;
    if ((tile.tagName === 'BUTTON') !== interactive) tile = swapMetricTile(tile, interactive, lane);
    if (!interactive) continue;
    const label = tile.querySelector('.metric-label')?.textContent ?? lane;
    const name = label + ': ' + value.textContent + '. Go to ' + lane + ' lane';
    if (tile.getAttribute('aria-label') !== name) tile.setAttribute('aria-label', name);
  }
}
function swapMetricTile(tile, interactive, lane) {
  const next = document.createElement(interactive ? 'button' : 'div');
  next.className = tile.className;
  next.append(...Array.from(tile.childNodes));
  if (interactive) {
    next.type = 'button';
    next.addEventListener('click', () => jumpToBoardLane(lane));
  }
  const focused = document.activeElement === tile;
  tile.replaceWith(next);
  if (focused) {
    // Keep keyboard position on the same tile without leaving a detached or hidden target.
    if (!interactive) {
      next.setAttribute('tabindex', '-1');
      next.addEventListener('blur', () => next.removeAttribute('tabindex'), { once: true });
    }
    next.focus({ preventScroll: true });
  }
  return next;
}
function jumpToBoardLane(lane) {
  // Resolve at activation: polling replaces every lane heading.
  const heading = $(boardLaneTargets.get(lane).headingId);
  if (!heading?.isConnected) return;
  heading.focus({ preventScroll: true });
  const section = heading.closest('.lane') ?? heading;
  const bar = document.querySelector('.topbar');
  // Explicit offset below the measured sticky bar; scrollTo ignores scroll-padding, so it applies once.
  const offset = (bar ? bar.getBoundingClientRect().height : 0) + 12;
  const scrolled = Number.isFinite(window.scrollY) ? window.scrollY : 0;
  window.scrollTo({ top: Math.max(0, Math.round(section.getBoundingClientRect().top + scrolled - offset)) });
}
new ResizeObserver(() => syncBoardMetricTiles()).observe($('board'));
window.addEventListener('resize', () => syncBoardMetricTiles());
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncBoardMetricTiles(); });

function applyBoardFilters(next) {
  // Lane expansion survives polling and sorting, but not a different repository set.
  if (!sameRepositorySelection(next.repositoryIds, boardRepositoryIds)) expandedBoardLanes.clear();
  boardRepositoryIds = next.repositoryIds;
  state.cardSortDirection = next.sortDirection;
  if (state.lastStatus) renderCardBoard(state.lastStatus.cards);
}
function renderBoardSortField(draft, container) {
  const group = document.createElement('div');
  group.className = 'filter-field';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', 'board-sort-label');
  const heading = document.createElement('span');
  heading.className = 'filter-field-label';
  heading.id = 'board-sort-label';
  heading.textContent = 'Sort';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn filter-sort';
  button.id = 'board-sort-toggle';
  const text = document.createElement('span');
  button.append(iconSvg('sort'), text);
  const sync = () => {
    const oldest = draft.sortDirection === 'asc';
    button.setAttribute('aria-pressed', String(oldest));
    button.setAttribute('aria-label', oldest ? 'Oldest first; sort PR cards newest first' : 'Newest first; sort PR cards oldest first');
    button.title = oldest ? 'Oldest changes first. Switch to newest changes first.' : 'Newest changes first. Switch to oldest changes first.';
    text.textContent = oldest ? 'Oldest first' : 'Newest first';
  };
  button.onclick = () => {
    draft.sortDirection = draft.sortDirection === 'asc' ? 'desc' : 'asc';
    sync();
  };
  sync();
  group.append(heading, button);
  container.append(group);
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
/** Unsettled Overview actions by exact target key; see runBoardAction. */
const boardActions = new Map();
const boardActionResponseLimitMs = 30000;
function redrawBoardActions() {
  if (state.lastStatus) renderCardBoard(state.lastStatus.cards);
}
function releaseBoardAction(key, entry) {
  clearTimeout(entry.timer);
  boardActions.delete(key);
  const status = $('board-action-status');
  if (status && status.textContent === entry.announcement) status.textContent = '';
}
/** Only a successful read started after an action settled is authoritative for it. */
function releaseSettledBoardActions(sequence) {
  for (const [key, entry] of boardActions)
    if (entry.settledAt !== null && entry.settledAt < sequence) releaseBoardAction(key, entry);
}
/** A failed read stops the animation but keeps the guard against a duplicate action. */
function staleSettledBoardActions(sequence) {
  let changed = false;
  for (const entry of boardActions.values()) {
    if (entry.settledAt === null || entry.settledAt >= sequence || entry.stale) continue;
    entry.stale = true;
    changed = true;
  }
  if (changed) redrawBoardActions();
}
async function refresh(force = false, hideError = '') {
  if (!force && overviewRefreshBlocked()) { state.refreshPending = true; return; }
  if (!force && state.refreshInFlight !== 0) return;
  state.refreshPending = false;
  const requestSequence = ++state.refreshSequence;
  state.refreshInFlight = requestSequence;
  // A status read that never answers is abandoned so it cannot hold the spinner or block polling.
  const reading = new AbortController();
  const limit = setTimeout(() => reading.abort(), boardActionResponseLimitMs);
  try {
    const status = await call('/dashboard/api/status', { method: 'GET', signal: reading.signal });
    if (requestSequence !== state.refreshSequence) return;
    if (!force && overviewRefreshBlocked()) { state.refreshPending = true; return; }
    const notice = hideError && message.textContent;
    if (Array.isArray(status?.cards)) releaseSettledBoardActions(requestSequence);
    drawCards(status);
    // A read is not a response to an unanswered action: its warning stays until that outcome is known.
    const unanswered = notice || Array.from(boardActions.values(), (entry) => entry.warning).find(Boolean);
    if (unanswered) say(message, unanswered, true);
  } catch (failure) {
    const error = reading.signal.aborted ? new Error('Dashboard status did not respond.') : failure;
    if (requestSequence === state.refreshSequence) {
      staleSettledBoardActions(requestSequence);
      if ($('disabled-environment-drain')?.hidden === false)
        setDrainNotice('Could not refresh worker activity. Current drain status is unknown.');
      if (!hideError || !message.textContent)
        say(message, error.message + (state.lastStatus ? ' Displayed reviews may be out of date.' : ''), true);
    }
  } finally {
    clearTimeout(limit);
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
  if (state.dialogSource === 'board') return confirmBoardStop(job);
  const fromReviews = job.attempt !== undefined;
  // The same exact target already submitted from Overview is never sent twice, and the
  // confirmation never waits on it: it closes at once and Reviews refreshes when that Stop answers.
  const pending = boardActions.get(boardStopAction(job)?.key);
  if (pending) {
    closeStop();
    const identity = (job.repositoryLabel ?? 'Repository unavailable') + ' #' + job.pullRequestNumber;
    const notice = fromReviews ? $('review-message') : message;
    const waiting = 'A Stop for ' + identity + ' is already in progress from Overview; it was not sent again.' +
      (pending.stale ? ' No response yet. Displayed reviews may be out of date.' : '');
    say(notice, waiting, pending.stale);
    if (fromReviews) void pending.done.then((failure) => {
      if (notice.textContent === waiting)
        say(notice, failure ? 'Unable to stop this work: ' + failure.message : 'Stop accepted for ' + identity + '.', Boolean(failure));
      return refreshSessions(true, false);
    });
    return;
  }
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
/** Overview Stop: close the confirmation at once and acknowledge on the original card. */
function confirmBoardStop(job) {
  const identity = (job.repositoryLabel ?? 'Repository unavailable') + ' #' + job.pullRequestNumber;
  const action = boardStopAction(job);
  const trigger = state.focusReturn;
  closeStop(false);
  if (!action?.key) {
    say(message, 'Unable to stop this work: ' + (action?.error?.message ?? 'Cancellation identity is missing. Refresh the dashboard before stopping work.'), true);
    resumeBoardRefresh();
    return;
  }
  if (!boardActions.has(action.key)) {
    void runBoardAction(action, { label: 'Stopping…', announcement: 'Stopping review for ' + identity, identity, trigger, errorPrefix: 'Unable to stop this work: ' })
      .then(resumeBoardRefresh);
  }
  resumeBoardRefresh();
}
/** Source 'board' is an Overview card; the Reviews table keeps its own submit-then-close path. */
function openStop(job, trigger = document.activeElement, source = 'reviews') {
  if (document.querySelector('dialog[open]')) return;
  state.dialogJob = job;
  state.dialogSource = source;
  state.focusReturn = trigger instanceof HTMLElement && trigger !== document.body ? trigger : null;
  $('stop-copy').textContent = 'Stop review ' + (job.repositoryLabel ?? 'Repository unavailable') + ' #' + job.pullRequestNumber + '? ' +
    (job.cancellation?.kind === 'queued' ? 'Only this queued request will be cancelled. If it starts or is retried, refresh and try again.'
      : 'Only the displayed execution attempt will be stopped.');
  showDialog($('stop-dialog'), $('stop-close'));
}
function closeStop(resume = true) {
  if ($('stop-confirm').disabled) return;
  state.dialogJob = null;
  state.dialogSource = null;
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
  state.dismissJob = null;
  closeBoardDialog('dismiss-dialog', resume);
}
function closeBoardDialog(id, resume) {
  hideDialog($(id));
  const trigger = state.focusReturn;
  state.focusReturn = null;
  const tab = document.querySelector('.tab[aria-selected="true"]');
  const target = trigger?.isConnected ? trigger : boardActionIdentities.has(trigger) ? boardFocusTarget(trigger, tab) : tab;
  target?.focus({ preventScroll: true });
  if (resume) resumeBoardRefresh();
}

$('stop-confirm').onclick = confirmStop;
$('dismiss-confirm').onclick = async () => {
  const job = state.dismissJob;
  if (!job) return;
  const hide = boardHideActions(job).find((action) => action.path === '/dashboard/api/dismiss');
  const trigger = state.focusReturn;
  closeDismiss(false);
  if (hide && !boardActions.has(hide.key) && !pendingCardAction(job)) {
    const identity = (job.repositoryLabel ?? 'Repository unavailable') + ' #' + job.pullRequestNumber;
    await runBoardAction(hide, { announcement: 'Dismissing merged review for ' + identity, identity, trigger });
  }
  resumeBoardRefresh();
};
for (const [name, close] of [['stop', closeStop], ['dismiss', closeDismiss]]) {
  const dialog = $(name + '-dialog');
  $(name + '-close').onclick = () => close();
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
  trapDialog(dialog);
}

const expandedBoardLanes = new Set();
/** Applied Overview repository IDs; [] is All repositories, so new repositories appear only there. */
let boardRepositoryIds = [];
const boardFilter = createFilterDialog({
  label: 'Filter pull requests',
  applied: () => ({ repositoryIds: boardRepositoryIds, sortDirection: state.cardSortDirection }),
  repositories: () => (state.lastStatus?.cards ?? []).map((card) => ({ id: card.repositoryId, label: card.repositoryLabel })),
  fields: renderBoardSortField,
  onApply: applyBoardFilters,
  onClose: resumeBoardRefresh,
});
boardFilter.trigger.id = 'board-filter-trigger';
boardFilter.dialog.id = 'board-filter-dialog';
$('board-actions').prepend(boardFilter.trigger);
`;
