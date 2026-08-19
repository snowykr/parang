/** Shared review-wide deadline and route allocation for direct GJC sessions. */
export const MAX_REVIEW_ROUTE_ATTEMPTS = 57;

export interface ReviewWideBudget {
  readonly deadlineMs: number;
  remainingRouteAttempts: number;
  readonly signal: AbortSignal;
  readonly now: () => number;
  dispose(): void;
}

export function createReviewWideBudget(
  deadlineMs = Date.now() + 3_600_000,
  remainingRouteAttempts = MAX_REVIEW_ROUTE_ATTEMPTS,
): ReviewWideBudget {
  const controller = new AbortController();
  const delay = Math.max(0, deadlineMs - Date.now());
  const timer = setTimeout(() => controller.abort(), delay);
  return {
    deadlineMs,
    remainingRouteAttempts,
    signal: controller.signal,
    now: Date.now,
    dispose: () => clearTimeout(timer),
  };
}

function budgetExhausted(budget: ReviewWideBudget): boolean {
  return isReviewWideBudgetExpired(budget) || budget.remainingRouteAttempts <= 0;
}

export function isReviewWideBudgetExpired(budget: ReviewWideBudget): boolean {
  return budget.signal.aborted || budget.now() >= budget.deadlineMs;
}

export function isReviewWideBudgetExhausted(budget: ReviewWideBudget): boolean {
  return budgetExhausted(budget);
}
