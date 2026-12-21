import { REVIEW_PROGRESS_EXTENSION_MS, type ReviewProgressVerdict } from "./review-agent-protocol.js";

export const REVIEW_EXECUTION_DECISION_WINDOW_MS = 15_000;
export const REVIEW_EXECUTION_EXTENSION_MS = REVIEW_PROGRESS_EXTENSION_MS;

/** Closed rejection reasons persisted for one exact Local decision. */
export type LocalExtensionRejectionReason =
  | "stale"
  | "unknown"
  | "no_response"
  | "terminal"
  | "superseded"
  | "stopped"
  | "lease_expired"
  | "expired_decision_window"
  | "identity_conflict"
  | "before_soft_deadline"
  | "not_live"
  | "decided"
  | "invalid_request"
  | "authorization_expired";

export type LocalExtensionDecision = "granted" | LocalExtensionRejectionReason;

export interface ReviewExecutionProgress {
  readonly verdict: ReviewProgressVerdict;
  readonly reason?: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly milestoneAgeMs: number | null;
}

export interface LocalReviewExecutionBudgetOptions {
  /** Wall-epoch anchor for the immutable execution clock and extension deadline. */
  readonly startedAtMs: number;
  readonly decisionWindowMs?: number;
  readonly extensionMs?: number;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly reviewAborted: AbortSignal;
  /** `null` means no authenticated checker is available for this attempt. */
  readonly checkProgress: (
    signal: AbortSignal,
  ) => ReviewExecutionProgress | null | Promise<ReviewExecutionProgress | null>;
  readonly authorize: (input: {
    readonly signal: AbortSignal;
    readonly decisionNowMs: number;
    readonly softDeadlineMs: number;
    readonly progress: ReviewExecutionProgress;
  }) => Promise<LocalExtensionDecision>;
  readonly onExpire: (
    reason: string,
    info: {
      readonly decisionNowMs: number;
      readonly softDeadlineMs: number;
    },
  ) => void;
  readonly onReject?: (input: {
    readonly reason: LocalExtensionRejectionReason;
    readonly decisionNowMs: number;
    readonly softDeadlineMs: number;
    readonly progress?: ReviewExecutionProgress;
  }) => void;
  readonly onGrant?: (info: {
    readonly softDeadlineMs: number;
    readonly extensionDeadlineMs: number;
    readonly decisionNowMs: number;
    readonly progress: ReviewExecutionProgress;
  }) => void;
}

type BudgetState = "idle" | "armed" | "deciding" | "granted" | "expired" | "cancelled";

function isPromiseLike(value: unknown): value is Promise<ReviewExecutionProgress | null> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

/**
 * Owns the one soft-deadline decision and one bounded extension for an exact
 * Local execution. The extension deadline is always anchored at the original
 * soft deadline, never at decision response time.
 */
export class LocalReviewExecutionBudget {
  private state: BudgetState = "idle";
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly decisionWindowMs: number;
  private readonly extensionMs: number;
  private softTimer: ReturnType<typeof setTimeout> | undefined;
  private decisionTimer: ReturnType<typeof setTimeout> | undefined;
  private hardTimer: ReturnType<typeof setTimeout> | undefined;
  private decisionAbort: AbortController | undefined;
  private startPerfNow = 0;
  private softDeadlinePerfNow = 0;
  private decisionDeadlinePerfNow = 0;
  private softDeadlineMs = 0;
  private terminalObserved = false;
  private terminalRejectionRecorded = false;
  private decidingProgress: ReviewExecutionProgress | undefined;
  private active = true;
  private readonly abortListener = (): void => this.cancel();

  constructor(private readonly options: LocalReviewExecutionBudgetOptions) {
    this.now = options.now ?? (() => performance.now());
    this.setTimer = options.setTimer ?? ((callback, milliseconds) => globalThis.setTimeout(callback, milliseconds));
    this.clearTimer = options.clearTimer ?? ((timer) => globalThis.clearTimeout(timer));
    this.decisionWindowMs = options.decisionWindowMs ?? REVIEW_EXECUTION_DECISION_WINDOW_MS;
    this.extensionMs = options.extensionMs ?? REVIEW_EXECUTION_EXTENSION_MS;
  }

  start(remainingMs: number): void {
    if (this.state !== "idle") return;
    this.state = "armed";
    if (this.options.reviewAborted.aborted) {
      this.cancel();
      return;
    }
    this.options.reviewAborted.addEventListener("abort", this.abortListener, { once: true });
    this.startPerfNow = this.now();
    const boundedRemaining = Math.max(0, remainingMs);
    this.softDeadlinePerfNow = this.startPerfNow + boundedRemaining;
    this.softDeadlineMs = this.options.startedAtMs + boundedRemaining;
    if (boundedRemaining === 0) {
      this.handleSoftDeadline();
      return;
    }
    this.softTimer = this.setTimer(() => this.handleSoftDeadline(), boundedRemaining);
  }

  cancel(): void {
    this.clearTimers();
    this.options.reviewAborted.removeEventListener("abort", this.abortListener);
    if (this.decisionAbort !== undefined && !this.decisionAbort.signal.aborted) this.decisionAbort.abort();
    if (this.state !== "expired") this.state = "cancelled";
  }

  private decisionNowMs(): number {
    const elapsed = Math.max(0, this.now() - this.startPerfNow);
    return Math.floor(Math.max(this.softDeadlineMs, this.options.startedAtMs + elapsed));
  }

  private clearTimers(): void {
    if (this.softTimer !== undefined) {
      this.clearTimer(this.softTimer);
      this.softTimer = undefined;
    }
    if (this.decisionTimer !== undefined) {
      this.clearTimer(this.decisionTimer);
      this.decisionTimer = undefined;
    }
    if (this.hardTimer !== undefined) {
      this.clearTimer(this.hardTimer);
      this.hardTimer = undefined;
    }
  }

  currentDecisionNowMs(): number {
    return this.decisionNowMs();
  }

  /**
   * The execution has a terminal analysis result. The deadline still covers
   * publication, but no extension may be granted for an inactive execution.
   * A terminal result racing a pending decision completes through the normal
   * publication path without extending it.
   */
  markSessionSettled(): void {
    this.active = false;
    this.observeTerminalDecision();
  }

  /**
   * The exact Local result handoff was durably recorded. Stop any pending
   * authorization and keep only the original bounded decision grace so the
   * session can settle without extending the deadline.
   */
  markTerminalHandoff(): void {
    this.observeTerminalDecision();
  }

  /**
   * A terminal execution raced a pending decision. Stop any pending
   * authorization without extending the deadline, but keep the original
   * bounded decision grace so publication still obeys the execution limit.
   */
  private observeTerminalDecision(): void {
    if (this.state !== "deciding") return;
    this.terminalObserved = true;
    if (this.decisionAbort !== undefined && !this.decisionAbort.signal.aborted) this.decisionAbort.abort();
    this.recordTerminalRejection(this.decidingProgress);
  }

  private handleSoftDeadline(): void {
    if (this.state !== "armed") return;
    this.softTimer = undefined;
    if (this.options.reviewAborted.aborted) {
      this.cancel();
      return;
    }
    if (!this.active) {
      this.state = "deciding";
      this.decisionAbort = new AbortController();
      this.reject("terminal", undefined, "execution_finished");
      return;
    }
    this.state = "deciding";
    const decisionAbort = new AbortController();
    this.decisionAbort = decisionAbort;
    this.decisionDeadlinePerfNow = this.softDeadlinePerfNow + this.decisionWindowMs;
    const scheduleDecisionTimeout = (): void => {
      const remaining = Math.max(0, this.decisionDeadlinePerfNow - this.now());
      if (remaining === 0) {
        this.handleDecisionTimeout();
        return;
      }
      this.decisionTimer = this.setTimer(() => this.handleDecisionTimeout(), remaining);
    };
    let result: ReturnType<LocalReviewExecutionBudgetOptions["checkProgress"]>;
    try {
      result = this.options.checkProgress(decisionAbort.signal);
    } catch {
      result = null;
    }
    if (result === null) {
      this.reject("unknown", undefined, "missing");
      return;
    }
    if (isPromiseLike(result)) {
      scheduleDecisionTimeout();
      result.then(
        (progress) => {
          if (this.state !== "deciding" || decisionAbort.signal.aborted) return;
          if (progress === null) this.reject("unknown", undefined, "missing");
          else this.handleProgress(progress);
        },
        () => {
          if (this.state === "deciding" && !decisionAbort.signal.aborted && !this.options.reviewAborted.aborted)
            this.reject("unknown", undefined, "check_failed");
        },
      );
      return;
    }
    scheduleDecisionTimeout();
    this.handleProgress(result);
  }

  private handleProgress(progress: ReviewExecutionProgress): void {
    const decisionAbort = this.decisionAbort;
    if (
      this.state !== "deciding" ||
      decisionAbort === undefined ||
      decisionAbort.signal.aborted ||
      this.options.reviewAborted.aborted
    )
      return;
    if (progress.verdict === "stale") {
      this.reject("stale", progress, progress.reason ?? "stale");
      return;
    }
    if (progress.verdict === "unknown") {
      this.reject("unknown", progress, progress.reason ?? "unknown");
      return;
    }
    if (progress.verdict === "terminal") {
      // Never grant extra time to a finished run. Let the normal completion
      // path win; the decision window still bounds an uncooperative producer.
      this.terminalObserved = true;
      return;
    }
    if (progress.verdict !== "running") {
      this.reject("unknown", progress, "unknown");
      return;
    }
    this.decidingProgress = progress;
    const decisionSignal = decisionAbort.signal;
    let outcome: Promise<LocalExtensionDecision>;
    try {
      outcome = this.options.authorize({
        signal: decisionSignal,
        decisionNowMs: this.decisionNowMs(),
        softDeadlineMs: this.softDeadlineMs,
        progress,
      });
    } catch {
      outcome = Promise.resolve("unknown");
    }
    outcome.then(
      (decision) => {
        if (this.state !== "deciding" || decisionSignal.aborted || this.options.reviewAborted.aborted) return;
        if (decision === "granted") {
          this.grant(progress);
          return;
        }
        if (decision === "terminal") {
          // A real terminal handoff wins over the deadline decision. Persist
          // the rejection without extending, then wait at most the remaining
          // bounded decision window for the session to settle normally.
          this.terminalObserved = true;
          this.recordTerminalRejection(progress);
          return;
        }
        this.reject(decision, progress, progress.reason ?? decision);
      },
      () => {
        if (this.state === "deciding" && !decisionSignal.aborted && !this.options.reviewAborted.aborted)
          this.reject("unknown", progress, "authorization_failed");
      },
    );
  }

  private handleDecisionTimeout(): void {
    if (this.state !== "deciding") return;
    this.decisionTimer = undefined;
    if (this.terminalObserved) {
      if (this.terminalRejectionRecorded) this.expireTerminalGrace();
      else this.reject("terminal", undefined, "terminal_result");
    } else {
      this.reject("no_response", undefined, "no_response");
    }
  }

  private recordTerminalRejection(progress: ReviewExecutionProgress | undefined): void {
    if (this.terminalRejectionRecorded) return;
    this.terminalRejectionRecorded = true;
    this.options.onReject?.({
      reason: "terminal",
      decisionNowMs: this.decisionNowMs(),
      softDeadlineMs: this.softDeadlineMs,
      ...(progress === undefined ? {} : { progress }),
    });
  }

  private expireTerminalGrace(): void {
    if (this.state !== "deciding") return;
    if (this.decisionTimer !== undefined) {
      this.clearTimer(this.decisionTimer);
      this.decisionTimer = undefined;
    }
    this.state = "expired";
    if (this.decisionAbort !== undefined && !this.decisionAbort.signal.aborted) this.decisionAbort.abort();
    this.options.onExpire("terminal_result", {
      decisionNowMs: this.decisionNowMs(),
      softDeadlineMs: this.softDeadlineMs,
    });
  }

  private reject(
    reason: LocalExtensionRejectionReason,
    progress: ReviewExecutionProgress | undefined,
    detailReason: string,
  ): void {
    if (this.state !== "deciding") return;
    if (this.decisionTimer !== undefined) {
      this.clearTimer(this.decisionTimer);
      this.decisionTimer = undefined;
    }
    this.state = "expired";
    if (this.decisionAbort !== undefined && !this.decisionAbort.signal.aborted) this.decisionAbort.abort();
    const decisionNowMs = this.decisionNowMs();
    this.options.onReject?.({
      reason,
      decisionNowMs,
      softDeadlineMs: this.softDeadlineMs,
      ...(progress === undefined ? {} : { progress }),
    });
    this.options.onExpire(detailReason, { decisionNowMs, softDeadlineMs: this.softDeadlineMs });
  }

  private grant(progress: ReviewExecutionProgress): void {
    if (this.state !== "deciding") return;
    if (this.now() >= this.decisionDeadlinePerfNow) {
      this.reject("expired_decision_window", progress, progress.reason ?? "expired_decision_window");
      return;
    }
    if (this.decisionTimer !== undefined) {
      this.clearTimer(this.decisionTimer);
      this.decisionTimer = undefined;
    }
    this.state = "granted";
    const decisionNowMs = this.decisionNowMs();
    const extensionDeadlineMs = this.softDeadlineMs + this.extensionMs;
    const extensionDeadlinePerfNow = this.softDeadlinePerfNow + this.extensionMs;
    const remaining = Math.max(0, extensionDeadlinePerfNow - this.now());
    if (remaining === 0) {
      this.state = "expired";
      this.options.onExpire("hard_cap", { decisionNowMs, softDeadlineMs: this.softDeadlineMs });
      return;
    }
    this.hardTimer = this.setTimer(() => this.handleHardDeadline(), remaining);
    this.options.onGrant?.({ softDeadlineMs: this.softDeadlineMs, extensionDeadlineMs, decisionNowMs, progress });
  }

  private handleHardDeadline(): void {
    if (this.state !== "granted") return;
    this.hardTimer = undefined;
    this.state = "expired";
    if (this.decisionAbort !== undefined && !this.decisionAbort.signal.aborted) this.decisionAbort.abort();
    this.options.onExpire("hard_cap", {
      decisionNowMs: this.decisionNowMs(),
      softDeadlineMs: this.softDeadlineMs,
    });
  }
}
