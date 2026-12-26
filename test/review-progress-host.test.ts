import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewDiagnosticsObserver, type ReviewExecutionDiagnostics } from "../src/runtime/gjc-review-diagnostics.js";
import {
  createReviewDiagnosticStore,
  writeReviewExecutionDiagnostics,
} from "../src/runtime/review-diagnostic-store.js";
import type { ReviewProgressPhase } from "../src/runtime/review-progress.js";
import {
  createReviewProgressHost,
  REVIEW_PROGRESS_HOST_FRESHNESS_MS,
  REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS,
  REVIEW_PROGRESS_HOST_POLL_MS,
  type ReviewProgressHost,
  type ReviewProgressHostOptions,
} from "../src/runtime/review-progress-host.js";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION_ID = "22222222-2222-4222-8222-222222222222";
const BASE_HOST_NOW = 1_000_000;

let root: string;
let store: ReturnType<typeof createReviewDiagnosticStore>;
let hostNow: number;
let template: ReviewExecutionDiagnostics;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "parang-progress-host-")));
  store = createReviewDiagnosticStore({
    workspaceRoot: root,
    checkoutName: "attempt-progress",
    jobId: "job-progress",
    attemptId: "attempt-progress",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    environment: {},
  });
  hostNow = BASE_HOST_NOW;
  let captured: ReviewExecutionDiagnostics | undefined;
  const observer = new ReviewDiagnosticsObserver(
    (snapshot) => {
      captured = snapshot;
    },
    () => 0,
  );
  observer.setSessionId(SESSION_ID);
  observer.checkpoint(true);
  if (captured === undefined) throw new Error("Expected a diagnostic template snapshot");
  template = structuredClone(captured);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface CheckpointPatch {
  readonly seq: number;
  readonly elapsedMs: number;
  readonly sessionId?: string | null;
  readonly outcome?: ReviewExecutionDiagnostics["outcome"];
  readonly phase?: ReviewProgressPhase;
  readonly phaseStartedAtMs?: number;
  readonly milestoneSeq?: number;
  readonly requiredAxesCompleted?: number;
  readonly lastMilestoneAtMs?: number;
  readonly withProgress?: boolean;
}

function checkpoint(patch: CheckpointPatch): ReviewExecutionDiagnostics {
  const value = structuredClone(template);
  value.elapsedMs = patch.elapsedMs;
  value.sessionId = patch.sessionId === undefined ? SESSION_ID : patch.sessionId;
  value.outcome = patch.outcome ?? "running";
  if (patch.withProgress === false) {
    delete value.progress;
    return value;
  }
  const progress = value.progress!;
  progress.producerSeq = patch.seq;
  const milestoneSeq = patch.milestoneSeq ?? 0;
  progress.milestoneSeq = milestoneSeq;
  progress.requiredAxesCompleted = patch.requiredAxesCompleted ?? Math.min(milestoneSeq, 6);
  progress.lastMilestoneAtMs = milestoneSeq === 0 ? null : (patch.lastMilestoneAtMs ?? 0);
  progress.phase = patch.phase ?? (value.outcome === "running" ? "model_wait_or_stream" : "terminal");
  progress.phaseStartedAtMs = patch.phaseStartedAtMs ?? 0;
  return value;
}

function publish(patch: CheckpointPatch): void {
  writeReviewExecutionDiagnostics(store.executionPath, checkpoint(patch));
}

function startHost(options: Partial<ReviewProgressHostOptions> = {}) {
  const base = hostNow;
  let ready: (() => ReturnType<ReviewProgressHost["check"]>) | undefined;
  const host = createReviewProgressHost({
    executionPath: store.executionPath,
    now: () => hostNow,
    pollIntervalMs: 0,
    ...options,
    onProgressCheckReady: (check) => {
      ready = check;
    },
  });
  const check = (): ReturnType<ReviewProgressHost["check"]> => {
    if (ready === undefined) throw new Error("Progress check callback was not registered");
    return ready();
  };
  const advance = (milliseconds: number): number => {
    hostNow += milliseconds;
    return Math.max(0, hostNow - base - 10);
  };
  return { host, check, advance, ready };
}

function established() {
  const started = startHost();
  let elapsed = started.advance(1_000);
  const milestoneAt = elapsed;
  publish({ seq: 1, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  started.host.poll();
  elapsed = started.advance(1_000);
  publish({ seq: 2, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  started.host.poll();
  expect(started.check()).toMatchObject({
    verdict: "running",
    reason: "qualifying_progress",
    producerSeq: 2,
    milestoneSeq: 1,
  });
  return { ...started, elapsed, milestoneAt };
}

test("host constants honor the 1s checkpoint cadence, 5s freshness and 10 minute milestone window", () => {
  expect(REVIEW_PROGRESS_HOST_POLL_MS).toBe(1_000);
  expect(REVIEW_PROGRESS_HOST_FRESHNESS_MS).toBe(5_000);
  expect(REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS).toBe(10 * 60_000);
});

test("binds to the exact producer path and exposes the ready check at creation", () => {
  expect(() => createReviewProgressHost({ executionPath: join(root, "execution.json"), pollIntervalMs: 0 })).toThrow(
    "Invalid review producer directory",
  );
  expect(() =>
    createReviewProgressHost({
      executionPath: store.executionPath.replace("execution.json", "other.json"),
      pollIntervalMs: 0,
    }),
  ).toThrow("Invalid review producer checkpoint path");
  expect(() =>
    createReviewProgressHost({
      executionPath: store.executionPath.replace(".review-diagnostics", ".other-diagnostics"),
      pollIntervalMs: 0,
    }),
  ).toThrow("outside review diagnostics");
  expect(() =>
    createReviewProgressHost({ executionPath: store.executionPath, sessionId: "not-a-session", pollIntervalMs: 0 }),
  ).toThrow("session binding");

  const { host, check, ready } = startHost();
  expect(ready).toBe(host.check);
  expect(check()).toEqual({
    verdict: "unknown",
    producerSeq: 0,
    milestoneSeq: 0,
    milestoneAgeMs: null,
    reason: "missing",
    phase: "unknown",
  });
});

test("the pre-created empty producer file is missing, not tampering", () => {
  const { host, check, advance } = startHost();
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "missing" });
  const elapsed = advance(1_000);
  publish({ seq: 1, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: elapsed });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "producer_stale", producerSeq: 1 });
});

test("a single first snapshot is unknown until a second distinct sequence proves producer liveness", () => {
  const { host, check, advance } = startHost();
  let elapsed = advance(1_000);
  const milestoneAt = elapsed;
  publish({
    seq: 1,
    elapsedMs: elapsed,
    milestoneSeq: 1,
    lastMilestoneAtMs: milestoneAt,
    phase: "awaiting_children",
  });
  host.poll();
  expect(check()).toMatchObject({
    verdict: "unknown",
    reason: "producer_stale",
    producerSeq: 1,
    milestoneSeq: 1,
    phase: "awaiting_children",
  });
  elapsed = advance(1_000);
  publish({
    seq: 2,
    elapsedMs: elapsed,
    milestoneSeq: 1,
    lastMilestoneAtMs: milestoneAt,
    phase: "awaiting_children",
  });
  host.poll();
  const status = check();
  expect(status).toMatchObject({
    verdict: "running",
    reason: "qualifying_progress",
    producerSeq: 2,
    milestoneSeq: 1,
    phase: "awaiting_children",
  });
  expect(status.milestoneAgeMs).not.toBeNull();
  expect(status.milestoneAgeMs!).toBeLessThan(5_000);
});

test("rereading an unchanged checkpoint never refreshes receipt freshness or milestone age", () => {
  const { host, check, advance, milestoneAt } = established();
  const first = check();
  const firstAge = first.milestoneAgeMs!;
  advance(4_000);
  host.poll();
  const second = check();
  expect(second.verdict).toBe("running");
  expect(second.milestoneAgeMs!).toBeGreaterThanOrEqual(firstAge + 4_000);
  advance(4_001);
  host.poll();
  expect(check()).toEqual({
    verdict: "unknown",
    producerSeq: 2,
    milestoneSeq: 1,
    milestoneAgeMs: null,
    reason: "producer_stale",
    phase: "model_wait_or_stream",
  });
  const elapsed = advance(1_000);
  publish({ seq: 3, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  expect(check().verdict).toBe("running");
});

test("a single snapshot after a long observation gap is unknown until another sequence advances", () => {
  const { host, check, advance, milestoneAt } = established();
  let elapsed = advance(20_000);
  publish({ seq: 3, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "producer_stale", producerSeq: 3 });
  elapsed = advance(1_000);
  publish({ seq: 4, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  expect(check().verdict).toBe("running");
});

test("a fresh producer with an old milestone is stale once the 10 minute window expires", () => {
  const { host, check, advance } = startHost();
  let elapsed = advance(1_000);
  const milestoneAt = elapsed;
  publish({ seq: 1, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  elapsed = advance(1_000);
  publish({ seq: 2, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  expect(check().verdict).toBe("running");
  let seq = 2;
  let observedStale = false;
  for (let step = 0; step < 200; step += 1) {
    elapsed = advance(4_000);
    seq += 1;
    publish({ seq, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
    host.poll();
    const status = check();
    if (status.verdict === "stale") {
      expect(status).toMatchObject({
        verdict: "stale",
        reason: "no_qualifying_progress",
        producerSeq: seq,
        milestoneSeq: 1,
      });
      expect(status.milestoneAgeMs).not.toBeNull();
      expect(status.milestoneAgeMs!).toBeGreaterThanOrEqual(REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS);
      observedStale = true;
      break;
    }
    expect(status.verdict).toBe("running");
    expect(status.milestoneAgeMs!).toBeLessThan(REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS);
  }
  expect(observedStale).toBeTrue();
});

test("exact regression: fresh heartbeats without a milestone are observable but never qualify", () => {
  const { host, check, advance } = startHost();
  let elapsed = advance(1_000);
  publish({ seq: 1, elapsedMs: elapsed });
  host.poll();
  elapsed = advance(1_000);
  publish({ seq: 2, elapsedMs: elapsed });
  host.poll();
  const observed = check();
  expect(observed).toEqual({
    verdict: "stale",
    producerSeq: 2,
    milestoneSeq: 0,
    milestoneAgeMs: null,
    reason: "no_qualifying_progress",
    phase: "model_wait_or_stream",
  });
  let seq = 2;
  let observedPastInitialWindow = false;
  for (let step = 0; step < 200; step += 1) {
    elapsed = advance(4_000);
    seq += 1;
    publish({ seq, elapsedMs: elapsed });
    host.poll();
    const status = check();
    expect(status).toEqual({
      verdict: "stale",
      producerSeq: seq,
      milestoneSeq: 0,
      milestoneAgeMs: null,
      reason: "no_qualifying_progress",
      phase: "model_wait_or_stream",
    });
    if (elapsed >= REVIEW_PROGRESS_HOST_MILESTONE_WINDOW_MS) observedPastInitialWindow = true;
  }
  expect(observedPastInitialWindow).toBeTrue();
});

test("exact regression: a five minute milestone budget never lets heartbeats qualify", () => {
  const shortBudgetMs = 5 * 60_000;
  const { host, check, advance } = startHost({ milestoneWindowMs: shortBudgetMs });
  let elapsed = advance(1_000);
  publish({ seq: 1, elapsedMs: elapsed });
  host.poll();
  elapsed = advance(1_000);
  publish({ seq: 2, elapsedMs: elapsed });
  host.poll();
  expect(check()).toEqual({
    verdict: "stale",
    producerSeq: 2,
    milestoneSeq: 0,
    milestoneAgeMs: null,
    reason: "no_qualifying_progress",
    phase: "model_wait_or_stream",
  });
  let seq = 2;
  let observedPastBudget = false;
  for (let step = 0; step < 100; step += 1) {
    elapsed = advance(4_000);
    seq += 1;
    publish({ seq, elapsedMs: elapsed });
    host.poll();
    const status = check();
    expect(status.verdict).not.toBe("running");
    expect(status.reason).not.toBe("qualifying_progress");
    expect(status).toEqual({
      verdict: "stale",
      producerSeq: seq,
      milestoneSeq: 0,
      milestoneAgeMs: null,
      reason: "no_qualifying_progress",
      phase: "model_wait_or_stream",
    });
    if (elapsed >= shortBudgetMs) observedPastBudget = true;
  }
  expect(observedPastBudget).toBeTrue();
  elapsed = advance(1_000);
  seq += 1;
  publish({ seq, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: elapsed, phase: "tool_running" });
  host.poll();
  const qualified = check();
  expect(qualified).toMatchObject({
    verdict: "running",
    producerSeq: seq,
    milestoneSeq: 1,
    reason: "qualifying_progress",
    phase: "tool_running",
  });
  expect(qualified.milestoneAgeMs).not.toBeNull();
  expect(qualified.milestoneAgeMs!).toBeLessThan(shortBudgetMs);
});

test("exact regression: fast model-tool-model phase return and later required-axis milestone qualify", () => {
  const { host, check, advance } = startHost();
  let elapsed = advance(1_000);
  const milestoneAt = elapsed;
  publish({
    seq: 1,
    elapsedMs: elapsed,
    milestoneSeq: 1,
    lastMilestoneAtMs: milestoneAt,
    phase: "model_wait_or_stream",
    phaseStartedAtMs: 0,
  });
  host.poll();
  elapsed = advance(1_000);
  publish({
    seq: 2,
    elapsedMs: elapsed,
    milestoneSeq: 1,
    lastMilestoneAtMs: milestoneAt,
    phase: "model_wait_or_stream",
    phaseStartedAtMs: 1_500,
  });
  host.poll();
  expect(check()).toMatchObject({
    verdict: "running",
    producerSeq: 2,
    milestoneSeq: 1,
    reason: "qualifying_progress",
    phase: "model_wait_or_stream",
  });
  elapsed = advance(1_000);
  publish({
    seq: 3,
    elapsedMs: elapsed,
    milestoneSeq: 2,
    requiredAxesCompleted: 2,
    lastMilestoneAtMs: elapsed,
    phase: "model_wait_or_stream",
    phaseStartedAtMs: 1_500,
  });
  host.poll();
  const status = check();
  expect(status).toMatchObject({
    verdict: "running",
    producerSeq: 3,
    milestoneSeq: 2,
    reason: "qualifying_progress",
    phase: "model_wait_or_stream",
  });
  expect(status.milestoneAgeMs).not.toBeNull();
});

test("missing session correlation does not bind progress; the first valid session id binds it", () => {
  const { host, check, advance } = startHost();
  let elapsed = advance(1_000);
  publish({ seq: 1, elapsedMs: elapsed, sessionId: null });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "missing", producerSeq: 0 });
  const milestoneAt = elapsed;
  publish({ seq: 2, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "producer_stale", producerSeq: 2 });
  elapsed = advance(1_000);
  publish({ seq: 3, elapsedMs: elapsed, milestoneSeq: 1, lastMilestoneAtMs: milestoneAt });
  host.poll();
  expect(check()).toMatchObject({ verdict: "running", producerSeq: 3 });
});

test("an explicit creation-time session binding rejects a different checkpoint session", () => {
  const { host, check, advance } = startHost({ sessionId: SESSION_ID });
  const elapsed = advance(1_000);
  publish({ seq: 1, elapsedMs: elapsed, sessionId: OTHER_SESSION_ID, milestoneSeq: 1, lastMilestoneAtMs: elapsed });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "uncorrelatable" });
});

type Mutation = (context: { elapsed: number; milestoneAt: number }) => void;

const tamperCases: Array<[string, Mutation]> = [
  [
    "malformed JSON",
    () => {
      writeFileSync(store.executionPath, "{not-json");
    },
  ],
  [
    "unknown root key",
    (context) => {
      const value = checkpoint({
        seq: 3,
        elapsedMs: context.elapsed,
        milestoneSeq: 1,
        lastMilestoneAtMs: context.milestoneAt,
      }) as unknown as Record<string, unknown>;
      value.secret = "SYNTHETIC-TAMPER";
      writeFileSync(store.executionPath, JSON.stringify(value));
    },
  ],
  [
    "same sequence with different content",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 2,
          elapsedMs: context.elapsed,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt + 1,
        }),
      );
    },
  ],
  [
    "sequence regression",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 1,
          elapsedMs: context.elapsed,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt,
        }),
      );
    },
  ],
  [
    "milestone sequence regression",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({ seq: 3, elapsedMs: context.elapsed, milestoneSeq: 0 }),
      );
    },
  ],
  [
    "elapsed regression",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 3,
          elapsedMs: context.elapsed - 10,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt,
        }),
      );
    },
  ],
  [
    "milestone timestamp moved without advancing its sequence",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 3,
          elapsedMs: context.elapsed,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt + 1,
        }),
      );
    },
  ],
  [
    "same-phase restart before the previous checkpoint",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 3,
          elapsedMs: context.elapsed,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt,
          phaseStartedAtMs: context.elapsed - 1_000,
        }),
      );
    },
  ],
  [
    "missing progress payload",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 3,
          elapsedMs: context.elapsed,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt,
          withProgress: false,
        }),
      );
    },
  ],
  [
    "session switch after binding",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 3,
          elapsedMs: context.elapsed,
          sessionId: OTHER_SESSION_ID,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt,
        }),
      );
    },
  ],
  [
    "session id removed after binding",
    (context) => {
      writeReviewExecutionDiagnostics(
        store.executionPath,
        checkpoint({
          seq: 3,
          elapsedMs: context.elapsed,
          sessionId: null,
          milestoneSeq: 1,
          lastMilestoneAtMs: context.milestoneAt,
        }),
      );
    },
  ],
  [
    "oversized checkpoint",
    () => {
      writeFileSync(store.executionPath, `${" ".repeat(32_769)}{}`);
    },
  ],
  [
    "loosened file permissions",
    () => {
      chmodSync(store.executionPath, 0o644);
    },
  ],
  [
    "symlinked checkpoint",
    () => {
      unlinkSync(store.executionPath);
      symlinkSync(store.path, store.executionPath);
    },
  ],
  [
    "producer checkpoint removal after binding",
    () => {
      unlinkSync(store.executionPath);
    },
  ],
];

test.each(tamperCases)("tamper: %s is uncorrelatable", (_name, mutate) => {
  const context = established();
  mutate({ elapsed: context.elapsed, milestoneAt: context.milestoneAt });
  context.host.poll();
  expect(context.check()).toMatchObject({
    verdict: "unknown",
    reason: "uncorrelatable",
    producerSeq: 2,
    milestoneSeq: 1,
  });
});

test("a tampered checkpoint stays uncorrelatable after a newer valid checkpoint appears", () => {
  const context = established();
  writeFileSync(store.executionPath, "{not-json");
  context.host.poll();
  expect(context.check()).toMatchObject({ verdict: "unknown", reason: "uncorrelatable" });
  writeReviewExecutionDiagnostics(
    store.executionPath,
    checkpoint({
      seq: 3,
      elapsedMs: context.advance(100),
      milestoneSeq: 1,
      lastMilestoneAtMs: context.milestoneAt,
    }),
  );
  context.host.poll();
  expect(context.check()).toMatchObject({ verdict: "unknown", reason: "uncorrelatable", producerSeq: 2 });
});

test.each([
  "completed",
  "error",
  "aborted",
] as const)("terminal checkpoint outcome %s routes to terminal and remains terminal after removal", (outcome) => {
  const context = established();
  const elapsed = context.advance(100);
  publish({
    seq: 3,
    elapsedMs: elapsed,
    milestoneSeq: 1,
    lastMilestoneAtMs: context.milestoneAt,
    outcome,
    phase: "terminal",
  });
  context.host.poll();
  expect(context.check()).toMatchObject({
    verdict: "terminal",
    reason: "terminal_result",
    producerSeq: 3,
    milestoneSeq: 1,
    phase: "terminal",
  });
  unlinkSync(store.executionPath);
  expect(context.check()).toMatchObject({
    verdict: "terminal",
    reason: "terminal_result",
    producerSeq: 3,
    milestoneSeq: 1,
  });
});

test("producer elapsed ahead of the host-owned clock is uncorrelatable skew", () => {
  const { host, check, advance } = startHost();
  const elapsed = advance(1_000);
  publish({
    seq: 1,
    elapsedMs: elapsed + 60_000,
    milestoneSeq: 1,
    lastMilestoneAtMs: elapsed + 60_000,
  });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "uncorrelatable" });
});

test("a lagging producer clock cannot keep an old milestone fresh", () => {
  const { host, check, advance } = startHost();
  publish({ seq: 1, elapsedMs: 0, milestoneSeq: 1, lastMilestoneAtMs: 0 });
  host.poll();
  advance(1_000);
  publish({ seq: 2, elapsedMs: 0, milestoneSeq: 1, lastMilestoneAtMs: 0 });
  host.poll();
  const observed = check();
  expect(observed).toMatchObject({
    verdict: "running",
    reason: "qualifying_progress",
    producerSeq: 2,
    milestoneSeq: 1,
  });
  expect(observed.milestoneAgeMs).not.toBeNull();
  let seq = 2;
  let observedStale = false;
  for (let step = 0; step < 200; step += 1) {
    advance(4_000);
    seq += 1;
    publish({ seq, elapsedMs: 0, milestoneSeq: 1, lastMilestoneAtMs: 0 });
    host.poll();
    const status = check();
    if (status.verdict === "stale") {
      expect(status).toMatchObject({
        verdict: "stale",
        reason: "no_qualifying_progress",
        producerSeq: seq,
        milestoneSeq: 1,
      });
      observedStale = true;
      break;
    }
    expect(status.verdict).toBe("running");
  }
  expect(observedStale).toBeTrue();
});

test("host clock regression is uncorrelatable and never refreshes progress", () => {
  const { check } = established();
  hostNow -= 1_000;
  expect(check()).toMatchObject({ verdict: "unknown", reason: "uncorrelatable" });
  hostNow += 2_000;
  expect(check()).toMatchObject({ verdict: "unknown", reason: "uncorrelatable" });
});

test("#442: the sixth required-axis milestone qualifies and is observable", () => {
  const { host, check, advance } = startHost();
  let elapsed = advance(1_000);
  const milestoneAt = elapsed;
  publish({
    seq: 1,
    elapsedMs: elapsed,
    milestoneSeq: 6,
    requiredAxesCompleted: 6,
    lastMilestoneAtMs: milestoneAt,
    phase: "awaiting_children",
  });
  host.poll();
  expect(check()).toMatchObject({ verdict: "unknown", reason: "producer_stale", producerSeq: 1, milestoneSeq: 6 });
  elapsed = advance(1_000);
  publish({
    seq: 2,
    elapsedMs: elapsed,
    milestoneSeq: 6,
    requiredAxesCompleted: 6,
    lastMilestoneAtMs: milestoneAt,
    phase: "validating_or_finalizing",
  });
  host.poll();
  const status = check();
  expect(status).toMatchObject({
    verdict: "running",
    reason: "qualifying_progress",
    producerSeq: 2,
    milestoneSeq: 6,
    phase: "validating_or_finalizing",
  });
  expect(status.milestoneAgeMs).not.toBeNull();
});
