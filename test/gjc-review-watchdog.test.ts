import { expect, test } from "bun:test";
import {
  REVIEW_CRITIC_RUNTIME_MS,
  REVIEW_CRITIC_SDK_RUNTIME_MS,
  REVIEW_CRITIC_STALL_MS,
  REVIEW_CRITIC_WATCHDOG_INTERVAL_MS,
  REVIEW_CRITIC_WATCHDOG_LIMITS,
  ReviewCriticWatchdog,
  type ReviewCriticWatchdogReason,
} from "../src/runtime/gjc-review-watchdog.js";

const limits = { stallMs: 1_000, runtimeMs: 5_000, intervalMs: 100 };

function fixture(accept: (id: string) => boolean = () => true) {
  let now = 0;
  const cancels: string[] = [];
  const reasons: ReviewCriticWatchdogReason[] = [];
  const watchdog = new ReviewCriticWatchdog(
    (id) => {
      cancels.push(id);
      return accept(id);
    },
    limits,
    (reason) => reasons.push(reason),
    () => now,
  );
  return {
    watchdog,
    cancels,
    reasons,
    at(ms: number) {
      now = ms;
    },
    /** Ticks at every interval up to `ms`, as an unblocked timer would. */
    tickUntil(ms: number) {
      for (let t = now + limits.intervalMs; t <= ms; t += limits.intervalMs) {
        now = t;
        watchdog.tick();
      }
    },
  };
}
const started = (id: string) => ({ id, agent: "critic", status: "started", index: 0 });
const ended = (id: string, status = "completed") => ({ id, agent: "critic", status, index: 0 });
const progress = (id: string, status = "running") => ({ index: 0, agent: "critic", progress: { id, status } });

test("production limits: 10 minute stall, 30 minute runtime, 15 second timer, SDK backstop one minute later", () => {
  expect(REVIEW_CRITIC_STALL_MS).toBe(600_000);
  expect(REVIEW_CRITIC_RUNTIME_MS).toBe(1_800_000);
  expect(REVIEW_CRITIC_WATCHDOG_INTERVAL_MS).toBe(15_000);
  expect(REVIEW_CRITIC_SDK_RUNTIME_MS).toBe(1_860_000);
  expect(REVIEW_CRITIC_WATCHDOG_LIMITS).toEqual({
    stallMs: 600_000,
    runtimeMs: 1_800_000,
    intervalMs: 15_000,
    sdkRuntimeMs: 1_860_000,
  });
});

test("a critic with no event for the stall limit is cancelled once by the timer", () => {
  const f = fixture();
  f.watchdog.observeLifecycle(started("0-A1"));
  f.tickUntil(900);
  expect(f.cancels).toEqual([]);
  f.tickUntil(1_000);
  expect(f.cancels).toEqual(["0-A1"]);
  expect(f.watchdog.counts()).toEqual({ stall: 1, runtime: 0 });
  // Still running until its terminal lifecycle arrives: not cancelled again.
  f.tickUntil(3_000);
  expect(f.cancels).toEqual(["0-A1"]);
  f.watchdog.observeLifecycle(ended("0-A1", "aborted"));
  expect(f.watchdog.watched()).toEqual([]);
  expect(f.reasons).toEqual(["stall"]);
});

test("progress keeps a critic alive; the runtime limit still cancels it", () => {
  const f = fixture();
  f.watchdog.observeLifecycle(started("0-A1"));
  for (let t = 500; t < 5_000; t += 500) {
    f.tickUntil(t);
    f.watchdog.observeProgress(progress("0-A1"));
  }
  expect(f.cancels).toEqual([]);
  f.tickUntil(5_000);
  expect(f.cancels).toEqual(["0-A1"]);
  expect(f.watchdog.counts()).toEqual({ stall: 0, runtime: 1 });
});

test("progress of another critic does not keep a silent one alive", () => {
  const f = fixture();
  f.watchdog.observeLifecycle(started("0-A1"));
  f.watchdog.observeLifecycle(started("0-A2"));
  for (let t = 200; t <= 1_000; t += 200) {
    f.tickUntil(t);
    f.watchdog.observeProgress(progress("0-A2"));
  }
  expect(f.cancels).toEqual(["0-A1"]);
});

test("during a burst no timer runs: a listener event cancels for runtime, never for a stall", () => {
  const f = fixture();
  f.watchdog.observeLifecycle(started("0-A1"));
  f.watchdog.observeLifecycle(started("0-A2"));
  // A1's buffered events arrive at once; the timer does not run meanwhile. A2 is silent throughout.
  for (let t = 100; t < 5_000; t += 100) {
    f.at(t);
    f.watchdog.observeChildEvent();
  }
  expect(f.cancels).toEqual([]);
  f.at(5_000);
  f.watchdog.observeChildEvent();
  // The runtime limit applies to every running critic, whichever one the event came from.
  expect(f.cancels).toEqual(["0-A1", "0-A2"]);
  expect(f.watchdog.counts()).toEqual({ stall: 0, runtime: 2 });
});

test("time the timer could not run is not counted as a critic's silence", () => {
  const f = fixture();
  f.at(0);
  f.watchdog.tick();
  f.watchdog.observeLifecycle(started("0-A2"));
  f.tickUntil(500);
  // Another critic's burst blocked the process for 3 s: the next tick is late.
  f.at(3_500);
  f.watchdog.tick();
  expect(f.cancels).toEqual([]);
  // Only the 500 ms before the burst and one timer period of the late tick count so far.
  f.tickUntil(3_800);
  expect(f.cancels).toEqual([]);
  f.tickUntil(3_900);
  expect(f.cancels).toEqual(["0-A2"]);
});

test("a cancel the SDK refuses is tried again and counted only once it succeeds", () => {
  let accept = false;
  const f = fixture(() => accept);
  f.watchdog.observeLifecycle(started("0-A1"));
  f.tickUntil(1_000);
  f.tickUntil(1_100);
  expect(f.cancels).toEqual(["0-A1", "0-A1"]);
  expect(f.watchdog.counts()).toEqual({ stall: 0, runtime: 0 });
  accept = true;
  f.tickUntil(1_200);
  expect(f.cancels).toEqual(["0-A1", "0-A1", "0-A1"]);
  expect(f.watchdog.counts()).toEqual({ stall: 1, runtime: 0 });
});

test("a cancel that re-enters the listeners is not issued twice", () => {
  const cancels: string[] = [];
  let now = 0;
  const watchdog: ReviewCriticWatchdog = new ReviewCriticWatchdog(
    (id) => {
      cancels.push(id);
      // The SDK can publish synchronously from inside the cancel.
      watchdog.observeChildEvent();
      watchdog.observeProgress(progress(id, "aborted"));
      return true;
    },
    limits,
    () => {},
    () => now,
  );
  watchdog.observeLifecycle(started("0-A1"));
  now = 5_000;
  watchdog.observeChildEvent();
  expect(cancels).toEqual(["0-A1"]);
  expect(watchdog.counts()).toEqual({ stall: 0, runtime: 1 });
});

test("a cancel that throws is treated as refused", () => {
  const f = fixture(() => {
    throw new Error("SDK refused");
  });
  f.watchdog.observeLifecycle(started("0-A1"));
  f.tickUntil(1_000);
  expect(f.cancels).toEqual(["0-A1"]);
  expect(f.watchdog.counts()).toEqual({ stall: 0, runtime: 0 });
});

test("a finished critic is no longer watched, and a resumed one starts its clocks again", () => {
  const f = fixture();
  f.watchdog.observeLifecycle(started("0-A1"));
  f.tickUntil(900);
  f.watchdog.observeLifecycle(ended("0-A1"));
  f.tickUntil(4_000);
  expect(f.cancels).toEqual([]);
  // A factual followup resumes the same critic.
  f.watchdog.observeLifecycle(started("0-A1"));
  f.tickUntil(4_900);
  expect(f.cancels).toEqual([]);
  f.tickUntil(5_000);
  expect(f.cancels).toEqual(["0-A1"]);
  for (const status of ["failed", "aborted", "paused"]) {
    f.watchdog.observeLifecycle(started(`1-${status}`));
    f.watchdog.observeLifecycle(ended(`1-${status}`, status));
  }
  expect(f.watchdog.watched()).toEqual(["0-A1"]);
});

test("events without a usable id are ignored", () => {
  const f = fixture();
  for (const value of [null, 7, "x", {}, { id: 3, status: "started" }, { progress: { id: 4 } }, { progress: null }]) {
    f.watchdog.observeLifecycle(value);
    f.watchdog.observeProgress(value);
  }
  expect(f.watchdog.watched()).toEqual([]);
  f.tickUntil(10_000);
  expect(f.cancels).toEqual([]);
});
