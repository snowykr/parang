export interface QualificationRetryBudget {
  maxAttempts: number;
  deadlineMs: number;
}

/** A retry is admissible only before its exclusive deadline and below the attempt limit. */
export function qualificationRetryAllowed(
  budget: QualificationRetryBudget,
  attemptsStarted: number,
  nowMs: number,
): boolean {
  return attemptsStarted < budget.maxAttempts && nowMs <= budget.deadlineMs;
}
