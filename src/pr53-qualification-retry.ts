export interface QualificationRetryBudget {
  readonly maxAttempts: number;
  readonly deadlineMs: number;
}

/**
 * Decide whether a retry may begin.
 *
 * attemptsStarted counts attempts already begun. A retry is allowed only while
 * attempts remain and the current time is strictly before the deadline.
 * Invalid counters, clocks, and budgets fail closed.
 */
export function canStartQualificationRetry(
  attemptsStarted: number,
  nowMs: number,
  budget: QualificationRetryBudget,
): boolean {
  if (
    !Number.isSafeInteger(attemptsStarted) ||
    attemptsStarted < 0 ||
    !Number.isSafeInteger(budget.maxAttempts) ||
    budget.maxAttempts < 1 ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(budget.deadlineMs)
  ) {
    return false;
  }
  return attemptsStarted < budget.maxAttempts && nowMs <= budget.deadlineMs;
}
