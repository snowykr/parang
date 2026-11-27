/**
 * Host-side critic watchdog for the review process.
 *
 * A critic can hold the whole review for its deadline without ever going silent
 * in a way the SDK notices. With the openai-codex Responses provider, a response
 * that so far holds only reasoning and an unfinished tool call is buffered for a
 * possible stream replay, so the critic emits no event while the model works; when
 * the tool call completes, the buffered events are delivered at once and the agent
 * loop processes them in microtasks without yielding, so no timer in this process
 * fires until the burst ends. The watchdog therefore cancels a critic both from a
 * timer (no event for `stallMs`, or running longer than `runtimeMs`) and from the
 * subagent event listeners, the only code that runs during such a burst
 * (`runtimeMs` only).
 *
 * A cancelled critic ends `aborted` (its record `cancelled`): before every axis has
 * a completed critic the gate leaves its axis for a relaunch, and afterwards the
 * coordinator's pending `subagent await` returns with the cancelled result.
 */

/** No subagent event for this long cancels a running critic. */
export const REVIEW_CRITIC_STALL_MS = 10 * 60_000;
/** A critic running longer than this is cancelled, checked on every subagent event too. */
export const REVIEW_CRITIC_RUNTIME_MS = 30 * 60_000;
/** How often the timer checks running critics. */
export const REVIEW_CRITIC_WATCHDOG_INTERVAL_MS = 15_000;
/**
 * The SDK's own per-subagent wall clock (`task.maxRuntimeMs`), set in the review
 * process as a backstop. It is a timer too, so it cannot fire during a burst; one
 * minute after the watchdog's limit, so the watchdog's counted cancel normally wins.
 */
export const REVIEW_CRITIC_SDK_RUNTIME_MS = REVIEW_CRITIC_RUNTIME_MS + 60_000;

/** Why the watchdog cancelled a critic, as fixed codes for retained diagnostics. */
export const REVIEW_CRITIC_WATCHDOG_REASONS = ["stall", "runtime"] as const;
export type ReviewCriticWatchdogReason = (typeof REVIEW_CRITIC_WATCHDOG_REASONS)[number];
/** Critics the watchdog cancelled, by reason; every key is always present. */
export type ReviewCriticWatchdogCounts = Record<ReviewCriticWatchdogReason, number>;

export interface ReviewCriticWatchdogLimits {
  readonly stallMs: number;
  readonly runtimeMs: number;
  /** A non-finite period runs no timer: only the listener runtime check remains. */
  readonly intervalMs: number;
  /** `task.maxRuntimeMs` for every critic; 0 leaves the SDK limit unset. */
  readonly sdkRuntimeMs: number;
}

export const REVIEW_CRITIC_WATCHDOG_LIMITS: ReviewCriticWatchdogLimits = Object.freeze({
  stallMs: REVIEW_CRITIC_STALL_MS,
  runtimeMs: REVIEW_CRITIC_RUNTIME_MS,
  intervalMs: REVIEW_CRITIC_WATCHDOG_INTERVAL_MS,
  sdkRuntimeMs: REVIEW_CRITIC_SDK_RUNTIME_MS,
});

export function emptyWatchdogCounts(): ReviewCriticWatchdogCounts {
  return { stall: 0, runtime: 0 };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const TERMINAL = ["completed", "failed", "aborted", "paused"];

interface RunningCritic {
  startedAt: number;
  lastEventAt: number;
  /** A cancel is in flight; set before calling it, since it can re-enter the listeners. */
  cancelling: boolean;
}

/**
 * Bookkeeping per running critic, keyed by its lifecycle id (the SDK subagent id,
 * such as `0-A1`). Only ids and times are kept, no assignment or output.
 */
export class ReviewCriticWatchdog {
  private readonly running = new Map<string, RunningCritic>();
  private readonly cancelled = emptyWatchdogCounts();
  private lastTickAt: number | undefined;

  constructor(
    /** Cancels the subagent by id; false when the SDK did not cancel it, which is tried again. */
    private readonly cancel: (id: string) => boolean,
    private readonly limits: Pick<ReviewCriticWatchdogLimits, "stallMs" | "runtimeMs" | "intervalMs">,
    private readonly onCancel: (reason: ReviewCriticWatchdogReason) => void = () => {},
    private readonly now: () => number = () => performance.now(),
  ) {}

  counts(): ReviewCriticWatchdogCounts {
    return { ...this.cancelled };
  }

  /** Ids of the critics being watched, for tests. */
  watched(): string[] {
    return [...this.running.keys()];
  }

  observeLifecycle(value: unknown): void {
    const payload = record(value);
    const id = payload?.id;
    if (typeof id === "string") {
      const at = this.now();
      // A resumed critic starts again under the same id.
      if (payload!.status === "started") this.running.set(id, { startedAt: at, lastEventAt: at, cancelling: false });
      else if (TERMINAL.includes(payload!.status as string)) this.running.delete(id);
    }
    this.sweep(false);
  }

  observeProgress(value: unknown): void {
    const progress = record(record(value)?.progress);
    const critic = typeof progress?.id === "string" ? this.running.get(progress.id) : undefined;
    if (critic) critic.lastEventAt = this.now();
    this.sweep(false);
  }

  /** A raw child event names no subagent id, so it only runs the runtime check for every critic. */
  observeChildEvent(): void {
    this.sweep(false);
  }

  /** The timer's check: stall and runtime. */
  tick(): void {
    const at = this.now();
    // A late tick means this process did not run its timers, as during another
    // critic's burst: that time is not a critic's silence.
    if (this.lastTickAt !== undefined) {
      const blocked = at - this.lastTickAt - this.limits.intervalMs;
      if (blocked > 0) for (const critic of this.running.values()) critic.lastEventAt += blocked;
    }
    this.lastTickAt = at;
    this.sweep(true);
  }

  private sweep(stall: boolean): void {
    if (this.running.size === 0) return;
    const at = this.now();
    for (const [id, critic] of this.running) {
      if (critic.cancelling) continue;
      const reason: ReviewCriticWatchdogReason | undefined =
        at - critic.startedAt >= this.limits.runtimeMs
          ? "runtime"
          : stall && at - critic.lastEventAt >= this.limits.stallMs
            ? "stall"
            : undefined;
      if (reason === undefined) continue;
      critic.cancelling = true;
      let ok = false;
      try {
        ok = this.cancel(id);
      } catch {}
      if (!ok) {
        critic.cancelling = false;
        continue;
      }
      this.cancelled[reason] += 1;
      this.onCancel(reason);
    }
  }
}
