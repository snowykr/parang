/** A bounded retry budget for callers using monotonic millisecond timestamps. */
export interface RetryBudget {
  /** Maximum total attempts, including the initial attempt. Must be a positive integer. */
  readonly maxAttempts: number;
  /** Absolute, exclusive deadline: no attempt may start at or after this time. */
  readonly deadlineMs: number;
}

/** Return whether another attempt may start; attemptsStarted includes all prior attempts. */
export function mayStartAttempt(budget: RetryBudget, attemptsStarted: number, nowMs: number): boolean {
  if (!Number.isSafeInteger(budget.maxAttempts) || budget.maxAttempts < 1) {
    throw new TypeError("maxAttempts must be a positive safe integer");
  }
  if (!Number.isSafeInteger(attemptsStarted) || attemptsStarted < 0) {
    throw new TypeError("attemptsStarted must be a nonnegative safe integer");
  }
  if (!Number.isFinite(budget.deadlineMs) || !Number.isFinite(nowMs)) {
    throw new TypeError("Timestamps must be finite");
  }
  return attemptsStarted < budget.maxAttempts && nowMs <= budget.deadlineMs;
}
