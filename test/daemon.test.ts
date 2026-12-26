import { Database } from "bun:sqlite";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ControlPlaneRuntime, DaemonLifecycleStop } from "../src/cli/daemon/lifecycle.js";
import { type ReviewWorkerRuntime, startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import {
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
} from "../src/cli/daemon/run.js";
import {
  dispatchDaemonWebhook,
  interpretGitHubPullRequestEvent,
  reconcileRepositoryPolicies,
  startDaemonLifecycle as startControlPlaneLifecycle,
  withReviewAdmissionAuthority,
} from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi, createRepositoryHostBindingCliApi } from "../src/cli/repository-api.js";
import { parseConfig } from "../src/config/load.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import { canonicalizeJson, canonicalJsonSha256, type JsonValue } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { RateLimitGate } from "../src/github-user/rate-limit.js";
import { createDashboardHandler } from "../src/http/dashboard.js";

import { ReviewIngressDispatcher, type ReviewIngressOutcome } from "../src/ingress/dispatch.js";
import { durableGitHubTargets, githubWebhookReviewIntent, manualGitHubReviewIntent } from "../src/ingress/github.js";
import { gjcReviewPolicyBinding, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { makeDescriptionSnapshotKey, Repositories } from "../src/storage/repositories.js";
import {
  makeAutoSelfReviewEpoch,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
  type ReviewIdentity,
  ReviewIngressPayloadConflictError,
  type ReviewJob,
} from "../src/storage/repository-types.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { type CiObservation, processCiObservation } from "../src/workers/ci-gate.js";
import { ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { deferClaimedReview, recordCurrentCiSnapshot, seedRepositories } from "./fixtures/repositories.js";

// Legacy integrated scenarios explicitly compose the two independently owned lifecycles.
function startDaemonLifecycle(
  repositories: Repositories,
  runtime: ControlPlaneRuntime & ReviewWorkerRuntime,
  dispatchPassedReview?: Parameters<typeof startControlPlaneLifecycle>[2],
): DaemonLifecycleStop {
  const control = startControlPlaneLifecycle(repositories, runtime, dispatchPassedReview);
  let worker: DaemonLifecycleStop | undefined;
  let stopped = false;
  const startupReady = control.startupReady.then(async () => {
    if (stopped) return;
    worker = startReviewWorkerLifecycle(repositories, runtime);
    await worker.startupReady;
  });
  return Object.assign(
    async () => {
      stopped = true;
      await control();
      await startupReady;
      await worker?.();
    },
    { startupReady },
  );
}

const repositorySettings = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
};
const repository = {
  ...repositorySettings,
  reviewConfigId: policyReviewConfigId(repositorySettings, "github.com"),
  policyDigest: gjcReviewPolicyDigest(),
};
const headSha = "a".repeat(40);
const reviewDescription = createDescriptionObservationV1({ title: "Fixture review", body: "Fixture review body" });
const reviewDescriptionIdentity = {
  observedDescriptionDigest: reviewDescription.observedDescriptionDigest,
  projectionDigest: reviewDescription.projection.projectionDigest,
} as const;
const baseReviewJobIdentity = (baseSha: string, reviewConfigId: string) => ({
  baseSha,
  reviewConfigId,
  policyDigest: repository.policyDigest,
  ...reviewDescriptionIdentity,
});
const reviewJobIdentity = (baseSha: string, reviewConfigId: string) => ({
  ...baseReviewJobIdentity(baseSha, reviewConfigId),
  ...ciProof("SUCCESS", "SATISFIED"),
});
const reviewObservationIdentity = (
  repositoryId: string,
  pullRequestNumber: number,
  headSha: string,
  baseSha: string,
  reviewConfigId: string,
) => ({
  baseSha,
  reviewConfigId,
  policyDigest: repository.policyDigest,
  snapshotKey: makeDescriptionSnapshotKey({
    repositoryId,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: reviewDescriptionIdentity.observedDescriptionDigest,
  }),
  ...reviewDescriptionIdentity,
  intentProjection: reviewDescription.projection,
  ciFingerprint: "f".repeat(64),
});

test.each([
  ["PASSED", true, false, true, "current"],
  ["PASSED", true, false, false, "missing"],
  ["PASSED", true, false, false, "stale"],
  ["FAILED", true, false, false, "current"],
  ["FAILED", false, false, true, "current"],
  ["PENDING", true, true, false, "current"],
] as const)("review webhook admission honors %s CI (required=%s, running=%s, expected=%s, policy=%s)", async (status, required, running, expected, policy) => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const baseSha = "b".repeat(40);
  const stored = { ...repository, externalId: "acme/widget", useWebhook: true, requirePassedCi: required };
  try {
    repositories.upsertRepository(stored);
    markLocalReady(repositories);
    const { policyDigest, ...identity } = reviewObservationIdentity(
      stored.id,
      7,
      headSha,
      baseSha,
      stored.reviewConfigId,
    );
    const runtime = {
      githubLogin: "reviewer",
      refreshCi: async () => ({
        repositoryId: stored.id,
        pullRequestNumber: 7,
        headSha,
        status,
        running,
        ...identity,
        ...ciProof(
          status === "PASSED" ? "SUCCESS" : status === "FAILED" ? "FAILURE" : "PENDING",
          status === "FAILED" ? "UNSATISFIED" : "SATISFIED",
        ),
        ...(policy === "missing" ? {} : { policyDigest: policy === "stale" ? "e".repeat(64) : policyDigest }),
      }),
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-09-03T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
    };
    const webhook = {
      deliveryId: `review-${status}-${required}-${running}`,
      event: "pull_request_review",
      payload: {
        action: "submitted",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: headSha },
        pull_request: {
          number: 7,
          head: { sha: headSha },
          base: { sha: baseSha },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    await dispatchDaemonWebhook(repositories, runtime, webhook, undefined, { dispatch: async () => "stale" } as never);
    const jobs = database.sqlite.query<{ id: string; state: string }, []>("SELECT id, state FROM review_jobs").all();
    expect(jobs).toHaveLength(expected ? 1 : 0);
    const snapshot = database.sqlite
      .query<{ policy_digest: string | null; authorization_fingerprint: string | null }, []>(
        "SELECT policy_digest, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    expect(snapshot).toEqual({
      policy_digest: policy === "missing" ? null : policy === "stale" ? "e".repeat(64) : stored.policyDigest,
      authorization_fingerprint: identity.ciFingerprint,
    });
    const claimed = repositories.claimNextReviewJob();
    if (expected) {
      expect(claimed).toMatchObject({ id: jobs[0]!.id, state: "RUNNING", ciFingerprint: identity.ciFingerprint });
    } else expect(claimed).toBeNull();
  } finally {
    database.close();
  }
});

test("control lifecycle reconciles fenced publications at startup and periodically after a read failure", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: DaemonLifecycleStop | undefined;
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  const diagnostics: string[] = [];
  try {
    stop = startControlPlaneLifecycle(new Repositories(database), {
      reconciliationIntervalMs: 5,
      refreshCi: async () => undefined,
      diagnose: ({ component }) => diagnostics.push(component),
      reconcilePublications: async () => {
        calls += 1;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (calls === 1) throw new Error("inconclusive remote publication read");
        } finally {
          active -= 1;
        }
      },
    });
    await stop.startupReady;
    expect(calls).toBe(1);
    expect(diagnostics).toEqual(["reconciliation"]);
    const deadline = Date.now() + 1_000;
    while (calls < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBeGreaterThanOrEqual(2);
    await stop();
    expect(active).toBe(0);
    expect(maximumActive).toBe(1);
    const stoppedCalls = calls;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(stoppedCalls);
  } finally {
    await stop?.();
    database.close();
  }
});

test("manual dashboard synchronization bypasses completed cadence and keeps the existing policy and CI passes", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const calls: string[] = [];
  let completedRead = 0;
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 7, headSha, "PENDING", undefined, true);
    const runtime: ControlPlaneRuntime & {
      processCheckoutPolicyNotices: (signal: AbortSignal) => Promise<void>;
    } = {
      reconciliationIntervalMs: 120_000,
      reconcilePublications: async () => {
        calls.push("publications");
      },
      processCheckoutPolicyNotices: async (signal) => {
        expect(signal.aborted).toBeFalse();
        calls.push("checkout-notices");
      },
      discoverOpenPullRequests: async (_repository, pass) => {
        calls.push("open");
        pass?.listing.set(7, headSha);
        pass?.unchanged.add(`7:${headSha}`);
        return [];
      },
      discoverCompletedReviews: async () => {
        calls.push("completed");
        completedRead += 1;
        return completedRead === 1
          ? []
          : [
              {
                repositoryId: repository.id,
                pullRequestNumber: 8,
                headSha,
                status: "RESOLVED" as const,
                reviewState: "APPROVED" as const,
                submittedAt: "2026-11-29T00:01:00.000Z",
              },
            ];
      },
      refreshCi: async () => {
        calls.push("ci");
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING",
          running: true,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
        };
      },
    };
    stop = startControlPlaneLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(calls).toEqual(["publications", "completed", "open", "ci", "checkout-notices"]);
    calls.length = 0;
    const controls = createDashboardControls(
      repositories,
      { list: () => [], status: () => [], add: () => {}, remove: () => true },
      createReviewIngress(repositories, runtime, repository.policyDigest),
      undefined,
      stop.refresh,
    );
    expect(controls.repositories?.refresh).toBe(stop.refresh);
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    await controls.repositories!.refresh!();
    expect(calls).toEqual(["publications", "open", "completed", "ci", "checkout-notices"]);
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 8, headSha, reviewState: "APPROVED" },
    ]);
    expect(repositories.dashboardStatus().cards).toContainEqual(
      expect.objectContaining({ pullRequestNumber: 8, kind: "COMPLETED", tag: "APPROVED" }),
    );
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    calls.length = 0;
    await stop.refresh();
    expect(calls).toEqual(["publications", "open", "completed", "ci", "checkout-notices"]);
  } finally {
    await stop?.();
    database.close();
  }
});

/** What one pass's discovery of one repository does (issue #224). */
interface ScriptedDiscovery {
  /** Pull requests it names as moved: their listing and their read were of two states. */
  readonly moved?: readonly number[];
  /** The repository cannot be read. */
  readonly fails?: true;
  /** It returns a request that cannot be stored. */
  readonly unstorable?: true;
  /** While it reads, another repository is switched on. */
  readonly switchesOn?: typeof repository;
}

/**
 * Runs the daemon over scripted discoveries, one map of repository id to discovery per pass,
 * and returns what each pass handed to the PR notice pass as undecided. `beforePass` runs
 * before every pass after the startup one. With `discovers` false the runtime has no discovery.
 */
async function undecidedPerPass(
  enabled: readonly (typeof repository)[],
  passes: readonly Readonly<Record<string, ScriptedDiscovery>>[],
  beforePass?: (repositories: Repositories, pass: number) => void,
  discovers = true,
): Promise<{ readonly repositories: string[]; readonly pullRequests: string[] }[]> {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const handed: { readonly repositories: string[]; readonly pullRequests: string[] }[] = [];
  let pass = 0;
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    for (const each of enabled) repositories.upsertRepository(each);
    const discoverOpenPullRequests: NonNullable<ControlPlaneRuntime["discoverOpenPullRequests"]> = async (
      discovered,
      discovery,
    ) => {
      const scripted = passes[pass]?.[discovered.id] ?? {};
      for (const number of scripted.moved ?? []) discovery?.moved.add(number);
      if (scripted.switchesOn) repositories.upsertRepository(scripted.switchesOn);
      if (scripted.fails) throw new Error("the repository cannot be read");
      return scripted.unstorable
        ? [
            {
              repositoryId: discovered.id,
              pullRequestNumber: 99,
              headSha: "not a commit",
              status: "PENDING" as const,
              requestAuthority: "assignment" as const,
            },
          ]
        : [];
    };
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      diagnose: () => {},
      refreshCi: async () => undefined,
      ...(discovers ? { discoverOpenPullRequests } : {}),
      processPullRequestNotices: async (_signal, _passStartedAt, undecided) => {
        handed.push({
          repositories: [...undecided.repositories].sort(),
          pullRequests: [...undecided.pullRequests].sort(),
        });
      },
    });
    await stop.startupReady;
    for (pass = 1; pass < passes.length; pass += 1) {
      beforePass?.(repositories, pass);
      await stop.refresh();
    }
    return handed;
  } finally {
    await stop?.();
    database.close();
  }
}

const secondRepositorySettings = { ...repositorySettings, id: "repo-2", externalId: "456", name: "gadget" };
const secondRepository = {
  ...secondRepositorySettings,
  reviewConfigId: policyReviewConfigId(secondRepositorySettings, "github.com"),
  policyDigest: gjcReviewPolicyDigest(),
};

test("the PR notice pass is handed the repositories a pass did not read and store, and the pull requests it named as moved, of that pass alone", async () => {
  expect(
    await undecidedPerPass(
      [repository, secondRepository],
      [
        { "repo-1": { moved: [7] }, "repo-2": { moved: [7, 9] } },
        // One repository cannot be read; the other is read again and names one of the two.
        { "repo-1": { fails: true }, "repo-2": { moved: [9] } },
        // It is read and names another, but what it returns cannot be stored.
        { "repo-1": { moved: [8], unstorable: true }, "repo-2": {} },
        { "repo-1": {}, "repo-2": {} },
      ],
    ),
  ).toEqual([
    { repositories: [], pullRequests: ["repo-1:7", "repo-2:7", "repo-2:9"] },
    { repositories: ["repo-1"], pullRequests: ["repo-2:9"] },
    { repositories: ["repo-1"], pullRequests: [] },
    { repositories: [], pullRequests: [] },
  ]);
});

test("a repository switched off is not held back, and one switched on while a pass runs is until a pass reads it", async () => {
  expect(
    await undecidedPerPass([repository, secondRepository], [{ "repo-1": { moved: [7] } }, {}], (repositories) =>
      repositories.upsertRepository({ ...repository, enabled: false }),
    ),
  ).toEqual([
    { repositories: [], pullRequests: ["repo-1:7"] },
    { repositories: [], pullRequests: [] },
  ]);
  expect(await undecidedPerPass([repository], [{}, { "repo-1": { switchesOn: secondRepository } }, {}])).toEqual([
    { repositories: [], pullRequests: [] },
    { repositories: ["repo-2"], pullRequests: [] },
    { repositories: [], pullRequests: [] },
  ]);
});

test("a daemon that discovers nothing holds no repository back from the PR notice pass", async () => {
  expect(await undecidedPerPass([repository, secondRepository], [{}, {}], undefined, false)).toEqual([
    { repositories: [], pullRequests: [] },
    { repositories: [], pullRequests: [] },
  ]);
});

test("checkout notice lifecycle coalesces manual refresh with tracked startup and drains its own shutdown signal", async () => {
  const database = new ParangDatabase(":memory:");
  const release = Promise.withResolvers<void>();
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  const signals: AbortSignal[] = [];
  try {
    stop = startControlPlaneLifecycle(new Repositories(database), {
      refreshCi: async () => undefined,
      reconciliationIntervalMs: 5,
      processCheckoutPolicyNotices: async (signal: AbortSignal) => {
        calls++;
        active++;
        maximumActive = Math.max(maximumActive, active);
        signals.push(signal);
        try {
          if (calls === 1) await release.promise;
          else
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            });
        } finally {
          active--;
        }
      },
    });
    // Bound the phase-1 absence check instead of waiting forever for a missing hook.
    for (let tick = 0; calls === 0 && tick < 50; tick++) await Bun.sleep(2);
    expect(calls).toBe(1);
    const first = stop.refresh();
    const second = stop.refresh();
    expect(first).toBe(second);
    release.resolve();
    await stop.startupReady;
    for (let tick = 0; calls < 2 && tick < 50; tick++) await Bun.sleep(2);
    expect(calls).toBe(2);
    expect(active).toBe(1);
    await stop();
    await first;
    expect(active).toBe(0);
    expect(maximumActive).toBe(1);
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBe(signals[1]);
    expect(signals[0]!.aborted).toBeTrue();
    const stoppedCalls = calls;
    await stop.refresh();
    await Bun.sleep(20);
    expect(calls).toBe(stoppedCalls);
  } finally {
    release.resolve();
    await stop?.();
    database.close();
  }
});

test("checkout notice lifecycle runs on the existing periodic pass after independent failure and stops polling", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  let calls = 0;
  let active = 0;
  let maximumActive = 0;
  const diagnostics: string[] = [];
  try {
    stop = startControlPlaneLifecycle(new Repositories(database), {
      refreshCi: async () => undefined,
      reconciliationIntervalMs: 5,
      diagnose: ({ component }) => diagnostics.push(component),
      processCheckoutPolicyNotices: async (signal: AbortSignal) => {
        expect(signal.aborted).toBeFalse();
        calls++;
        active++;
        maximumActive = Math.max(maximumActive, active);
        try {
          await Bun.sleep(10);
          if (calls === 1) throw new Error("inconclusive checkout notice pass");
        } finally {
          active--;
        }
      },
    });
    await stop.startupReady;
    expect(calls).toBe(1);
    expect(diagnostics).toEqual(["reconciliation"]);
    for (let tick = 0; calls < 2 && tick < 50; tick++) await Bun.sleep(2);
    expect(calls).toBeGreaterThanOrEqual(2);
    await stop();
    expect(active).toBe(0);
    expect(maximumActive).toBe(1);
    const stoppedCalls = calls;
    await Bun.sleep(20);
    expect(calls).toBe(stoppedCalls);
  } finally {
    await stop?.();
    database.close();
  }
});

test("checkout notice lifecycle skips gated startup and aborts before a pending earlier stage can reach notice work", async () => {
  const database = new ParangDatabase(":memory:");
  const gate = new RateLimitGate();
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  let noticeCalls = 0;
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  try {
    gate.recordBlocked("rest_primary");
    stop = startControlPlaneLifecycle(new Repositories(database), {
      refreshCi: async () => undefined,
      reconciliationIntervalMs: 120_000,
      rateLimitGate: gate,
      reconcilePublications: async () => {
        entered.resolve();
        await release.promise;
      },
      processCheckoutPolicyNotices: async () => {
        noticeCalls++;
      },
    });
    await stop.startupReady;
    expect(noticeCalls).toBe(0);
    gate.recordSuccess(gate.generation());
    const refreshing = stop.refresh();
    await entered.promise;
    const stopping = stop();
    release.resolve();
    await stopping;
    await refreshing;
    expect(noticeCalls).toBe(0);
  } finally {
    release.resolve();
    await stop?.();
    database.close();
  }
});

test("waiting mergeability lifecycle fairly polls request-only candidates without CI writes or scheduling toggles", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...repository, enabled: true }]);
    for (let number = 1; number <= 6; number++)
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: "a".repeat(40),
        source: "poll",
        requestedAt: "2026-12-01T00:00:00.000Z",
        requestEpoch: "2026-12-01T00:00:00.000Z",
        requestAuthority: "assignment",
      });
    const seen: number[] = [];
    const runtime = {
      reconciliationIntervalMs: 120_000,
      refreshCi: async () => undefined,
      refreshWaitingMergeability: async (
        _repository: RepositoryConfig,
        authority: NonNullable<ReturnType<Repositories["captureWaitingMergeabilityAuthority"]>>,
      ) => {
        seen.push(authority.pullRequestNumber);
        repositories.commitWaitingMergeabilityIfCurrent(authority, {
          headSha: authority.headSha,
          baseSha: "b".repeat(40),
          mergeability: "CONFLICTING",
          observedAt: new Date().toISOString(),
        });
      },
    };
    stop = startControlPlaneLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThanOrEqual(4);
    for (let pass = 0; pass < 4; pass++) await stop.refresh();
    expect(new Set(seen)).toEqual(new Set([1, 2, 3, 4, 5, 6]));
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    const before = seen.length;
    await stop();
    await stop.refresh();
    expect(seen.length).toBe(before);
  } finally {
    await stop?.();
    database.close();
  }
});

test.each([
  "current",
  "superseded",
  "paused",
  "pause-resume",
] as const)("waiting mergeability lifecycle fences a rejected read by management revision (%s)", async (mode) => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  const entered = Promise.withResolvers<void>();
  const rejectedRead = Promise.withResolvers<void>();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...repository, enabled: true }]);
    for (const number of [1, 2]) {
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha,
        source: "poll",
        requestedAt: "2026-12-01T00:00:00.000Z",
        requestEpoch: "2026-12-01T00:00:00.000Z",
        requestAuthority: "assignment",
      });
      const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, number, headSha);
      if (!authority) throw new Error("expected waiting display authority");
      expect(
        repositories.commitWaitingMergeabilityIfCurrent(authority, {
          headSha,
          baseSha: "b".repeat(40),
          mergeability: "CONFLICTING",
          noChecks: true,
          observedAt: new Date().toISOString(),
        }),
      ).toBe("applied");
    }
    // Isolate the independent display poll from the earlier CI polling stage.
    spyOn(repositories, "listPendingCiObservations").mockReturnValue([]);
    const seen: number[] = [];
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      refreshCi: async () => undefined,
      refreshWaitingMergeability: async (_repository, authority) => {
        seen.push(authority.pullRequestNumber);
        if (authority.pullRequestNumber === 1) {
          entered.resolve();
          await rejectedRead.promise;
        } else {
          expect(
            repositories.commitWaitingMergeabilityIfCurrent(authority, {
              headSha,
              baseSha: "b".repeat(40),
              mergeability: "MERGEABLE",
              observedAt: new Date().toISOString(),
            }),
          ).toBe("applied");
        }
      },
    });
    await entered.promise;
    if (mode === "superseded") {
      const newer = repositories.captureWaitingMergeabilityAuthority(repository.id, 1, headSha);
      if (!newer) throw new Error("expected current waiting display authority");
      expect(
        repositories.commitWaitingMergeabilityIfCurrent(newer, {
          headSha,
          baseSha: "b".repeat(40),
          mergeability: "CONFLICTING",
          noChecks: true,
          observedAt: new Date().toISOString(),
        }),
      ).toBe("applied");
    }
    if (mode === "paused" || mode === "pause-resume") {
      expect(repositories.setRepositoryManaged(repository.id, false, 0).kind).toBe("updated");
      if (mode === "pause-resume")
        expect(repositories.setRepositoryManaged(repository.id, true, 1).kind).toBe("updated");
    }
    const display = () =>
      database.sqlite
        .query("SELECT * FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 1")
        .get(repository.id);
    const health = () =>
      database.sqlite
        .query("SELECT * FROM discovery_health WHERE repository_id = ? AND component = 'ci'")
        .get(repository.id);
    const beforeDisplay = display();
    const beforeHealth = health();
    expect(beforeDisplay).toMatchObject({ no_checks: 1 });
    rejectedRead.reject(new Error("waiting read failed"));
    await stop.startupReady;
    if (mode === "current") {
      expect(display()).not.toEqual(beforeDisplay);
      expect(display()).toMatchObject({ no_checks: 0 });
      expect(health()).toMatchObject({ last_error_kind: "error" });
    } else {
      expect(display()).toEqual(beforeDisplay);
      if (mode === "superseded") expect(health()).toMatchObject({ last_error_kind: "error" });
      else expect(health()).toEqual(beforeHealth);
    }
    if (mode !== "paused") {
      expect(seen).toEqual([1, 2]);
      expect(
        database.sqlite
          .query(
            "SELECT mergeable FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 2",
          )
          .get(repository.id),
      ).toEqual({ mergeable: 1 });
    }
  } finally {
    rejectedRead.resolve();
    await stop?.();
    database.close();
  }
});

for (const siblingBase of ["the same base", "another base"] as const)
  test(`waiting mergeability lifecycle commits nothing from siblings a manual refresh group failure discarded, and leaves their current conflicts unless the sibling saw another base: ${siblingBase}`, async () => {
    const database = new ParangDatabase(":memory:");
    let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      seedRepositories(repositories, [{ ...repository, requirePassedCi: true }]);
      const baseSha = "b".repeat(40);
      const headSha = "a".repeat(40);
      // The base the successful sibling's read saw before the group failed.
      const observedBase = siblingBase === "the same base" ? baseSha : "c".repeat(40);
      const stored = repositories.getRepository(repository.id);
      if (!stored?.reviewConfigId) throw new Error("expected seeded review policy identity");
      const capturedReviewConfigId = stored.reviewConfigId;
      const description = createDescriptionObservationV1({
        title: "Manual group",
        body: "Authenticated fixture description",
      });
      for (const number of [71, 72]) {
        repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: number,
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          projection: description.projection,
        });
        const queued = repositories.recordCiAndEnqueue(
          repository.id,
          number,
          headSha,
          "PASSED",
          undefined,
          {
            baseSha,
            reviewConfigId: stored.reviewConfigId,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
          },
          false,
          false,
          0,
          undefined,
          undefined,
          "manual",
        );
        if (!queued || queued.state !== "QUEUED") throw new Error("expected genuine queued sibling");
        const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, number, headSha);
        if (!authority || authority.baseSha !== baseSha)
          throw new Error("expected admitted manual exact-base display authority");
        expect(
          repositories.commitWaitingMergeabilityIfCurrent(authority, {
            headSha,
            baseSha,
            mergeability: "CONFLICTING",
            observedAt: new Date().toISOString(),
          }),
        ).toBe("applied");
      }
      const beforeCi = database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const displays = () =>
        database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1 ORDER BY pull_request_number").all();
      const beforeDisplays = displays();
      let calls = 0;
      let buffered: CiObservation | undefined;
      const ready = Promise.withResolvers<void>();
      stop = startControlPlaneLifecycle(repositories, {
        reconciliationIntervalMs: 120_000,
        refreshCiBatch: async () => new Map(),
        refreshCi: async (_repository, number) => {
          calls++;
          if (number === 72) {
            await ready.promise;
            throw new Error("manual sibling remote failure");
          }
          const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, number, headSha);
          if (!authority) throw new Error("expected original successful-sibling display capture");
          buffered = {
            repositoryId: repository.id,
            pullRequestNumber: number,
            headSha,
            status: "PASSED",
            baseSha: observedBase,
            reviewConfigId: capturedReviewConfigId,
            ciSnapshotCursor: repositories.captureCiObservationCursor(repository.id, number),
            requestAuthority: "manual",
            waitingMergeability: {
              authority,
              observation: {
                headSha,
                baseSha: observedBase,
                mergeability: "CONFLICTING",
                observedAt: new Date().toISOString(),
              },
            },
          };
          ready.resolve();
          return buffered;
        },
      });
      await stop.startupReady;
      expect(calls).toBe(2);
      expect(buffered?.waitingMergeability?.observation.mergeability).toBe("CONFLICTING");
      expect(buffered?.waitingMergeability?.authority.expectedDisplayCursor).toBeDefined();
      expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(beforeCi);
      // The failed group says nothing about either conflict, which are still current: both rows
      // keep the observation committed before, and the discarded sibling's read wrote nothing.
      // Only a sibling whose read saw another base removes the conflict found against the old one.
      const observations = (rows: unknown[]) =>
        rows.map((row) => {
          const { display_cursor: _cursor, commit_order: _order, ...rest } = row as Record<string, unknown>;
          return rest;
        });
      if (siblingBase === "the same base") expect(observations(displays())).toEqual(observations(beforeDisplays));
      else {
        expect(displays().map((row) => (row as { mergeability: string | null }).mergeability)).toEqual([
          null,
          "CONFLICTING",
        ]);
        expect(observations(displays())[1]).toEqual(observations(beforeDisplays)[1]);
      }
      expect(beforeDisplays.map((row) => (row as { mergeability: string | null }).mergeability)).toEqual([
        "CONFLICTING",
        "CONFLICTING",
      ]);
      expect(database.sqlite.query("SELECT state FROM review_jobs ORDER BY pull_request_number").all()).toEqual([
        { state: "QUEUED" },
        { state: "QUEUED" },
      ]);
    } finally {
      await stop?.();
      database.close();
    }
  });

for (const grouped of [false, true]) {
  test(`waiting mergeability capture failure preserves lifecycle ${grouped ? "grouped" : "single"} CI refresh`, async () => {
    const database = new ParangDatabase(":memory:");
    let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
    let restoreCapture = () => {};
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      seedRepositories(repositories, [{ ...repository, requirePassedCi: true }]);
      const stored = repositories.getRepository(repository.id);
      if (!stored?.reviewConfigId) throw new Error("expected current fixture policy");
      const currentReviewConfigId = stored.reviewConfigId;
      const queued = repositories.recordCiAndEnqueue(
        repository.id,
        81,
        headSha,
        "PASSED",
        undefined,
        { baseSha, reviewConfigId: stored.reviewConfigId },
        false,
        false,
        0,
        undefined,
        undefined,
        "manual",
      );
      if (!queued || queued.state !== "QUEUED") throw new Error("expected admitted queued fixture job");
      const capture = spyOn(repositories, "captureWaitingMergeabilityAuthority").mockImplementation(() => {
        throw new Error("display-only capture unavailable");
      });
      restoreCapture = () => capture.mockRestore();
      let refreshes = 0;
      stop = startControlPlaneLifecycle(repositories, {
        reconciliationIntervalMs: 120_000,
        ...(grouped ? { refreshCiBatch: async () => new Map() } : {}),
        refreshCi: async () => {
          refreshes++;
          return {
            repositoryId: repository.id,
            pullRequestNumber: 81,
            headSha,
            baseSha,
            reviewConfigId: currentReviewConfigId,
            requestAuthority: "manual",
            status: "PENDING",
            sourceUrl: "https://ci.example/fresh",
          };
        },
      });
      await stop.startupReady;
      expect(refreshes).toBe(1);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(
        database.sqlite.query("SELECT status, source_url FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
      ).toEqual({ status: "PENDING", source_url: "https://ci.example/fresh" });
      expect(repositories.getActiveReviewJobForHead(repository.id, 81, headSha)?.id).toBe(queued.id);
    } finally {
      restoreCapture();
      await stop?.();
      database.close();
    }
  });
}

test("manual refresh during startup queues one forced follow-up and coalesces callers", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let publications = 0;
  let completed = 0;
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    repositories.upsertRepository(repository);
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      refreshCi: async () => undefined,
      reconcilePublications: async () => {
        publications++;
        if (publications === 1) {
          started.resolve();
          await release.promise;
        }
      },
      discoverCompletedReviews: async () => {
        completed++;
        return [];
      },
    });
    await started.promise;
    const first = stop.refresh();
    const second = stop.refresh();
    expect(second).toBe(first);
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBeFalse();
    expect(publications).toBe(1);
    release.resolve();
    await first;
    expect(publications).toBe(2);
    expect(completed).toBe(2);
  } finally {
    release.resolve();
    await stop?.();
    database.close();
  }
});

test("manual refresh waits for a background pass and forces completed discovery without overlap", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const backgroundStarted = Promise.withResolvers<void>();
  const releaseBackground = Promise.withResolvers<void>();
  const manualStarted = Promise.withResolvers<void>();
  const releaseManual = Promise.withResolvers<void>();
  let publications = 0;
  let completed = 0;
  let active = 0;
  let maximumActive = 0;
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    repositories.upsertRepository(repository);
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 1_000,
      refreshCi: async () => undefined,
      reconcilePublications: async () => {
        publications++;
        active++;
        maximumActive = Math.max(maximumActive, active);
        try {
          if (publications === 2) {
            backgroundStarted.resolve();
            await releaseBackground.promise;
          }
          if (publications === 3) {
            manualStarted.resolve();
            await releaseManual.promise;
          }
        } finally {
          active--;
        }
      },
      discoverCompletedReviews: async () => {
        completed++;
        return [];
      },
    });
    await stop.startupReady;
    await backgroundStarted.promise;
    const first = stop.refresh();
    expect(stop.refresh()).toBe(first);
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBeFalse();
    expect(publications).toBe(2);
    releaseBackground.resolve();
    await manualStarted.promise;
    expect(completed).toBe(1); // The background pass still respects the completed cadence.
    expect(settled).toBeFalse();
    releaseManual.resolve();
    await first;
    expect(completed).toBe(2);
    expect(publications).toBe(3);
    expect(maximumActive).toBe(1);
  } finally {
    releaseBackground.resolve();
    releaseManual.resolve();
    await stop?.();
    database.close();
  }
});

test("shutdown drains an active manual refresh and cancels a queued startup follow-up", async () => {
  for (const duringStartup of [true, false]) {
    const database = new ParangDatabase(":memory:");
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let publications = 0;
    let completed = 0;
    let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
    try {
      repositories.upsertRepository(repository);
      stop = startControlPlaneLifecycle(repositories, {
        reconciliationIntervalMs: 120_000,
        refreshCi: async () => undefined,
        reconcilePublications: async () => {
          publications++;
          if (publications === (duringStartup ? 1 : 2)) {
            started.resolve();
            await release.promise;
          }
        },
        discoverCompletedReviews: async () => {
          completed++;
          return [];
        },
      });
      if (!duringStartup) await stop.startupReady;
      const refresh = stop.refresh();
      await started.promise;
      let stopped = false;
      const shutdown = stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBeFalse();
      await stop.refresh();
      release.resolve();
      await Promise.all([refresh, shutdown]);
      expect(publications).toBe(duringStartup ? 1 : 2);
      expect(completed).toBe(duringStartup ? 0 : 1);
      await stop.refresh();
      expect(publications).toBe(duringStartup ? 1 : 2);
    } finally {
      release.resolve();
      await stop?.();
      database.close();
    }
  }
});

test("rate-limit gate prevents work before and during manual synchronization", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const rateLimitGate = new RateLimitGate();
  rateLimitGate.recordBlocked("rest_primary");
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    repositories.upsertRepository(repository);
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      rateLimitGate,
      reconcilePublications: async () => {
        calls.push("publications");
        started.resolve();
        await release.promise;
      },
      discoverOpenPullRequests: async () => {
        calls.push("open");
        return [];
      },
      discoverCompletedReviews: async () => {
        calls.push("completed");
        return [];
      },
      refreshCi: async () => {
        calls.push("ci");
        return undefined;
      },
    });
    await stop.startupReady;
    await stop.refresh();
    expect(calls).toEqual([]);
    rateLimitGate.recordSuccess(rateLimitGate.generation());
    const first = stop.refresh();
    await started.promise;
    rateLimitGate.recordBlocked("rest_primary");
    await stop.refresh();
    release.resolve();
    await first;
    expect(calls).toEqual(["publications"]);
    await stop.refresh();
    expect(calls).toEqual(["publications"]);
  } finally {
    release.resolve();
    await stop?.();
    database.close();
  }
});

test("a manual follow-up checks the rate-limit gate again after startup", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const rateLimitGate = new RateLimitGate();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    repositories.upsertRepository(repository);
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      rateLimitGate,
      reconcilePublications: async () => {
        calls.push("publications");
        started.resolve();
        await release.promise;
      },
      discoverOpenPullRequests: async () => {
        calls.push("open");
        return [];
      },
      discoverCompletedReviews: async () => {
        calls.push("completed");
        return [];
      },
      refreshCi: async () => {
        calls.push("ci");
        return undefined;
      },
    });
    await started.promise;
    const refresh = stop.refresh();
    rateLimitGate.recordBlocked("rest_primary");
    release.resolve();
    await refresh;
    expect(calls).toEqual(["publications"]);
  } finally {
    release.resolve();
    await stop?.();
    database.close();
  }
});

test("manual refresh leaves failed discovery warnings in persisted repository status", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    repositories.upsertRepository(repository);
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      refreshCi: async () => undefined,
      discoverCompletedReviews: async () => {
        throw new Error("GitHub read failed");
      },
      diagnose: () => {},
    });
    await stop.startupReady;
    await stop.refresh();
    expect(repositories.repositoryStatus(repository.id)[0]?.discoveryErrors).toMatchObject([
      { component: "completed_reviews", kind: "error" },
    ]);
  } finally {
    await stop?.();
    database.close();
  }
});

test("control observations survive a separate SQLite writer and converge after release", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-control-lock-"));
  const database = new ParangDatabase(join(directory, "shared.sqlite"));
  const writer = new ParangDatabase(join(directory, "shared.sqlite"));
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const currentHead = "d".repeat(40);
  const calls: string[] = [];
  const diagnostics: string[] = [];
  let stop: DaemonLifecycleStop | undefined;
  let locked = false;
  try {
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 7, headSha, "PENDING", undefined, true);
    database.sqlite.exec("PRAGMA busy_timeout = 0");
    writer.sqlite.exec("BEGIN IMMEDIATE");
    locked = true;
    stop = startControlPlaneLifecycle(repositories, {
      reconciliationIntervalMs: 5,
      discoverOpenPullRequests: async () => {
        calls.push("open");
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: currentHead,
            status: "PENDING",
            requestAuthority: "assignment",
          },
        ];
      },
      discoverCompletedReviews: async () => {
        calls.push("completed");
        return [];
      },
      refreshCi: async (_repository, pullRequestNumber, observedHead) => {
        calls.push("ci");
        return {
          repositoryId: repository.id,
          pullRequestNumber,
          headSha: observedHead,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          status: "PASSED",
          running: false,
        };
      },
      executeReview: async () => {
        throw new Error("control must not execute reviews");
      },
      diagnose: ({ error }) => diagnostics.push(error instanceof Error ? error.message : String(error)),
    });
    await stop.startupReady;
    expect(calls).toEqual(["completed", "open", "ci"]);
    expect(diagnostics.filter((message) => message.startsWith("SQLite busy:"))).toHaveLength(3);
    expect(repositories.listOpenReviewRequests()[0]?.headSha).toBe(headSha);
    writer.sqlite.exec("ROLLBACK");
    locked = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (repositories.listOpenReviewRequests()[0]?.headSha === currentHead) break;
      await Bun.sleep(5);
    }
    await stop();
    const periodicCalls = calls.slice(3);
    const openIndex = periodicCalls.indexOf("open");
    const completedIndex = periodicCalls.indexOf("completed");
    const ciIndex = periodicCalls.indexOf("ci");
    expect(openIndex).toBeGreaterThanOrEqual(0);
    // Successful open discovery bootstraps this new head's CI before returning.
    expect(ciIndex).toBeGreaterThan(openIndex);
    expect(completedIndex).toBeGreaterThan(ciIndex);
    expect(repositories.listOpenReviewRequests()[0]?.headSha).toBe(currentHead);
    expect(
      database.sqlite.query("SELECT head_sha, status, running FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
    ).toEqual({
      head_sha: currentHead,
      status: "PASSED",
      running: 0,
    });
    expect(repositories.dashboardStatus().cards).not.toContainEqual(expect.objectContaining({ tag: "CI RUNNING" }));
    expect(repositories.dashboardStatus().jobs).toEqual([]);
  } finally {
    if (locked) writer.sqlite.exec("ROLLBACK");
    await stop?.();
    writer.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("daemon configuration rejects removed Pi selectors", () => {
  expect(() => parseConfig({ providers: {}, pi_harness_profile: "pi-v1" })).toThrow(
    "config.pi_harness_profile: is not supported",
  );
});

test("daemon policy identity binds the controller execution contract", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: repository.enabled,
    } as const;
    const config: ParangConfig = { providers: { github: { apiUrl: "https://api.github.com" } } };
    repositories.upsertRepository({ ...configured, githubHost: "github.com", reviewConfigId: "0".repeat(64) });
    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.listRepositories()[0]?.reviewConfigId).toBe(policyReviewConfigId(configured, "github.com"));
    expect(policyReviewConfigId(configured, "github.com")).not.toBe(
      policyReviewConfigId(configured, "git.example.com"),
    );
  } finally {
    database.close();
  }
});

test("daemon binds unbound legacy repositories to the configured host and keeps starting", () => {
  for (const [providers, host, legacyEnabled] of [
    [{}, "github.com", true],
    [{}, "github.com", false],
    [{ github: { apiUrl: "https://git.example.com" } }, "git.example.com", true],
    [{ github: { apiUrl: "https://git.example.com" } }, "git.example.com", false],
  ] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const existing = { ...repositorySettings, id: "existing", githubHost: host, reviewConfigId: "0".repeat(64) };
      const { githubHost: _githubHost, ...legacyPolicy } = repositorySettings;
      const legacy = {
        ...legacyPolicy,
        reviewConfigId: "c".repeat(64),
        id: "legacy",
        externalId: "legacy",
        enabled: legacyEnabled,
      };
      repositories.upsertRepository(existing);
      repositories.upsertRepository(legacy);
      const config: ParangConfig = { providers };
      expect(database.sqlite.query("SELECT github_host FROM repositories WHERE id = 'legacy'").get()).toEqual({
        github_host: null,
      });

      reconcileRepositoryPolicies(config, repositories);

      const stored = (id: string) => repositories.listRepositories().find((candidate) => candidate.id === id)!;
      expect(stored(legacy.id)).toMatchObject({ enabled: legacyEnabled, githubHost: host });
      expect(stored(legacy.id).reviewConfigId).toBe(policyReviewConfigId(stored(legacy.id), host));
      expect(stored(existing.id)).toMatchObject({ githubHost: host });

      // The next start finds every repository bound and changes nothing.
      const bound = database.sqlite.query("SELECT * FROM repositories ORDER BY id").all();
      reconcileRepositoryPolicies(config, repositories);
      expect(database.sqlite.query("SELECT * FROM repositories ORDER BY id").all()).toEqual(bound);

      // The explicit command stays available; it has nothing left to bind here.
      const binding = createRepositoryHostBindingCliApi(config, repositories);
      expect(() =>
        binding.bindLegacyRepositoryHostV1!({
          repositoryId: legacy.id,
          expectedIdentity: { id: legacy.id, provider: "github", externalId: legacy.externalId },
          fromHost: null,
          toHost: host,
          operator: "operator",
          reason: "Confirmed repository host",
          requestReceiptId: "legacy-host-receipt",
        }),
      ).toThrow("Legacy host binding repository is already bound");
    } finally {
      database.close();
    }
  }
});

test("binding an unbound repository at daemon start queues that repository's live reviews again", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const config: ParangConfig = { providers: {} };
    const { githubHost: _githubHost, ...unbound } = repository;
    // The stored identity is already current, so only the host binding changes.
    const reviewConfigId = policyReviewConfigId(unbound, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    repositories.upsertRepository({ ...unbound, reviewConfigId, policyDigest });
    const enqueue = (pullRequestNumber: number, head: string) => {
      const job = repositories.recordCiAndEnqueue(unbound.id, pullRequestNumber, head, "PASSED", undefined, {
        ...reviewJobIdentity(baseSha, reviewConfigId),
        policyDigest,
      });
      if (!job) throw new Error("expected an admitted review job");
    };
    enqueue(7, headSha);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected a running review job");
    enqueue(8, "d".repeat(40));
    const jobs = () =>
      database.sqlite
        .query("SELECT pull_request_number, state, completion_code FROM review_jobs ORDER BY pull_request_number")
        .all();
    expect(jobs()).toEqual([
      { pull_request_number: 7, state: "RUNNING", completion_code: null },
      { pull_request_number: 8, state: "QUEUED", completion_code: null },
    ]);

    reconcileRepositoryPolicies(config, repositories);

    // The identity is unchanged, so each review is queued again in its own row; the running one's claim is revoked.
    expect(repositories.listRepositories()[0]).toMatchObject({ githubHost: "github.com", reviewConfigId });
    expect(jobs()).toEqual([
      { pull_request_number: 7, state: "QUEUED", completion_code: null },
      { pull_request_number: 8, state: "QUEUED", completion_code: null },
    ]);
    expect(repositories.heartbeatReviewJob(running.id, running.claimToken)).toBe("revoked");
    expect(
      database.sqlite.query("SELECT state, outcome_code FROM review_runs WHERE job_id = ?").all(running.id),
    ).toEqual([{ state: "CANCELLED", outcome_code: "superseded_evidence_epoch" }]);
  } finally {
    database.close();
  }
});

test("daemon start rejects a repository bound to another host", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "git.example.com" });
    const before = database.sqlite.query("SELECT * FROM repositories").all();
    const config: ParangConfig = { providers: {} };
    expect(() => reconcileRepositoryPolicies(config, repositories)).toThrow(
      "durably bound to GitHub host git.example.com; configured host is github.com",
    );
    expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);
  } finally {
    database.close();
  }
});

test("daemon startup reconciles a stale repository policy identity without changing lifecycle state", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: true,
      autoSelfReview: false,
    };
    const config: ParangConfig = {
      providers: { github: { apiUrl: "https://api.github.com" } },
    };
    repositories.upsertRepository({
      ...configured,
      githubHost: "github.com",
      reviewConfigId: "0".repeat(64),
      webhookUrl: "https://parang.example/hook",
      webhookId: 42,
    });

    reconcileRepositoryPolicies(config, repositories);

    expect(repositories.listRepositories()[0]).toMatchObject({
      reviewConfigId: policyReviewConfigId(configured, "github.com"),
      autoSelfReview: false,
      webhookUrl: "https://parang.example/hook",
      webhookId: 42,
    });
  } finally {
    database.close();
  }
});

test("a start projects current CI and repairs a missing digest without relabeling old observations", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, requirePassedCi: true, requiredCiChecks: ["A"], useWebhook: false };
    const config: ParangConfig = { providers: {} };
    const digest = gjcReviewPolicyDigest();
    seedRepositories(repositories, [configured]);
    const seeded = repositories.getEnabledRepository(configured.id)!;
    if (seeded.reviewConfigId === undefined) throw new Error("seed did not populate review policy identity");
    expect(seeded).toMatchObject({ policyDigest: digest });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const description = createDescriptionObservationV1({
      title: "Policy lifecycle",
      body: "Preserve historical identity",
    });
    const job = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: seeded.reviewConfigId!,
      policyDigest: digest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!job) throw new Error("expected seeded-policy review job");
    const currentHead = repositories.captureDashboardHeadRead(configured.id, 7);
    expect(repositories.commitDashboardHeadRead(configured.id, 7, currentHead, headSha)).toBeTrue();
    const jobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id);
    for (const [status, kind] of [
      ["PASSED", "REQUESTED_AWAITING_ADMISSION"],
      ["FAILED", "CI_BLOCKED"],
    ] as const) {
      repositories.recordCiSnapshot(configured.id, 7, headSha, status, undefined, false, undefined, {
        displayCiObservedAt: new Date().toISOString(),
        reviewConfigId: seeded.reviewConfigId,
        policyDigest: digest,
        ...ciProof(status === "PASSED" ? "SUCCESS" : "FAILURE", "SATISFIED"),
      });
      expect(repositories.dashboardStatus().cards).toMatchObject([{ kind }]);
    }
    const oldDigest = "1".repeat(64);
    const oldSnapshot = repositories.recordCiSnapshot(
      configured.id,
      7,
      headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId: seeded.reviewConfigId,
        policyDigest: oldDigest,
      },
    );
    database.sqlite
      .query("UPDATE repositories SET policy_digest = NULL, enabled = 0, use_webhook = 1 WHERE id = ?")
      .run(configured.id);
    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.listRepositories()[0]).toMatchObject({
      enabled: false,
      useWebhook: true,
      policyDigest: digest,
    });
    expect(jobBefore).toMatchObject({ state: "QUEUED" });
    // Turning automatic reviews off is not part of the review identity: the queued job stays.
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id)).toEqual(jobBefore);
    expect(
      database.sqlite
        .query<{ policy_digest: string }, [string]>("SELECT policy_digest FROM ci_snapshots WHERE id = ?")
        .get(oldSnapshot),
    ).toEqual({ policy_digest: oldDigest });
    database.sqlite.query("UPDATE repositories SET enabled = 1 WHERE id = ?").run(configured.id);
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "REQUESTED_AWAITING_CI", ciRunning: false }]);
    database.sqlite.query("UPDATE repositories SET policy_digest = ? WHERE id = ?").run(oldDigest, configured.id);
    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.getEnabledRepository(configured.id)).toMatchObject({ policyDigest: digest });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    repositories.recordCiSnapshot(configured.id, 7, headSha, "FAILED", undefined, true, undefined, {
      reviewConfigId: seeded.reviewConfigId,
      policyDigest: oldDigest,
      displayCiObservedAt: new Date().toISOString(),
      ...ciProof("FAILURE", "SATISFIED"),
    });
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { kind: "QUEUED", ciObservation: { running: true, policyCurrent: false } },
    ]);
  } finally {
    database.close();
  }
});

test("a start repairs repositories without changing history or operational settings", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const config: ParangConfig = {
      providers: { github: { apiUrl: "https://api.github.com" } },
    };
    const activeSettings = {
      ...repositorySettings,
      id: "db-only-old-digest",
      externalId: "acme/old-digest",
      enabled: true,
      useWebhook: false,
      ciSource: "graphql_status_check_rollup" as const,
      requirePassedCi: true,
      requiredCiChecks: ["Build"],
      autoSelfReview: false,
    };
    const disabledSettings = {
      ...activeSettings,
      id: "db-only-null-digest",
      externalId: "acme/null-digest",
      enabled: false,
      useWebhook: true,
      ciSource: "rest_check_runs" as const,
      requirePassedCi: false,
      requiredCiChecks: ["Legacy"],
      autoSelfReview: true,
    };
    const activeReviewConfigId = policyReviewConfigId(activeSettings, "github.com");
    const disabledReviewConfigId = policyReviewConfigId(disabledSettings, "github.com");
    const digest = gjcReviewPolicyDigest();
    const oldDigest = "1".repeat(64);
    repositories.upsertRepository({
      ...activeSettings,
      reviewConfigId: activeReviewConfigId,
      policyDigest: oldDigest,
    });
    repositories.upsertRepository({
      ...disabledSettings,
      reviewConfigId: disabledReviewConfigId,
    });

    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: activeSettings.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const historicalSnapshotId = repositories.recordCiSnapshot(
      activeSettings.id,
      7,
      headSha,
      "PASSED",
      undefined,
      false,
      undefined,
      { reviewConfigId: activeReviewConfigId, policyDigest: oldDigest },
    );
    const description = createDescriptionObservationV1({
      title: "DB-only policy repair",
      body: "Keep previous CI and review job identity",
    });
    const historicalJob = repositories.recordCiAndEnqueue(activeSettings.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: activeReviewConfigId,
      policyDigest: oldDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!historicalJob) throw new Error("expected historical DB-only review job");
    const historicalSnapshotBefore = database.sqlite
      .query("SELECT * FROM ci_snapshots WHERE id = ?")
      .get(historicalSnapshotId);
    const historicalJobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(historicalJob.id);

    reconcileRepositoryPolicies(config, repositories);

    const repairedRepositories = repositories.listRepositories();
    expect(repairedRepositories.find(({ id }) => id === activeSettings.id)).toMatchObject({
      reviewConfigId: activeReviewConfigId,
      policyDigest: digest,
      enabled: true,
      useWebhook: false,
      ciSource: "graphql_status_check_rollup",
      requirePassedCi: true,
      requiredCiChecks: ["Build"],
      autoSelfReview: false,
    });
    expect(repairedRepositories.find(({ id }) => id === disabledSettings.id)).toMatchObject({
      reviewConfigId: disabledReviewConfigId,
      policyDigest: digest,
      enabled: false,
      useWebhook: true,
      ciSource: "rest_check_runs",
      requirePassedCi: false,
      requiredCiChecks: ["Legacy"],
      autoSelfReview: true,
    });
    expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(historicalSnapshotId)).toEqual(
      historicalSnapshotBefore,
    );
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(historicalJob.id)).toEqual(
      historicalJobBefore,
    );

    const repositoryRowsBeforeRepeat = database.sqlite.query("SELECT * FROM repositories ORDER BY id").all();
    reconcileRepositoryPolicies(config, repositories);
    expect(database.sqlite.query("SELECT * FROM repositories ORDER BY id").all()).toEqual(repositoryRowsBeforeRepeat);
    expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(historicalSnapshotId)).toEqual(
      historicalSnapshotBefore,
    );
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(historicalJob.id)).toEqual(
      historicalJobBefore,
    );
  } finally {
    database.close();
  }
});

for (const scheduling of ["disabled", "removed"] as const) {
  // Historical automatic self-review admission required this permission to be ON.
  for (const historicalPermission of [true]) {
    test(`v96 to current schema startup preserves admitted auto-self work when ${scheduling} with historical permission ${historicalPermission}`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "parang-v96-auto-self-startup-"));
      const path = join(directory, "parang.sqlite");
      let legacy: Database | undefined;
      let database: ParangDatabase | undefined;
      try {
        const timestamp = "2026-08-25T00:00:00.000Z";
        // Build an actual v96 file, including historical triggers and constraints,
        // using the same migration-72 handling as the live-upgrade fixtures.
        legacy = new Database(path, { create: true, strict: true });
        legacy.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
        legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
        for (const migration of migrations.filter(({ version }) => version <= 96)) {
          if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
          legacy.exec(migration.sql);
          if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
          legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
        }
        legacy.exec("COMMIT; PRAGMA foreign_keys = ON");
        database = new ParangDatabase(path, legacy);
        legacy = undefined;
        const settings = {
          ...repository,
          id: `v96-auto-self-${scheduling}-${historicalPermission}`,
          externalId: `acme/v96-${scheduling}-${historicalPermission}`,
          enabled: true,
          autoSelfReview: true,
          useWebhook: false,
          requirePassedCi: true,
          requiredCiChecks: ["Build"],
          ciSource: "graphql_status_check_rollup" as const,
        };
        const config: ParangConfig = { providers: { github: { apiUrl: "https://api.github.com" } } };
        const policyBinding = gjcReviewPolicyBinding();
        const policyDigest = gjcReviewPolicyDigest();
        // Historical policyReviewConfigId from before 7e1639b: only the retired
        // permission differs from today's canonical identity, not CI or GJC policy.
        const oldReviewConfigId = canonicalJsonSha256({
          repository: {
            id: settings.id,
            provider: settings.provider,
            externalId: settings.externalId,
            owner: settings.owner,
            name: settings.name,
            defaultBranch: settings.defaultBranch,
            enabled: true,
            requirePassedCi: settings.requirePassedCi,
            requiredCiChecks: settings.requiredCiChecks,
            commentOnSelfReview: historicalPermission,
            ciSource: settings.ciSource,
          },
          githubHost: settings.githubHost,
          reviewPolicy: { policyBinding, policyBindingDigest: policyDigest },
        });
        const newReviewConfigId = policyReviewConfigId(settings, settings.githubHost);
        expect(oldReviewConfigId).not.toBe(newReviewConfigId);
        database.sqlite
          .query(`INSERT INTO repositories
          (id, provider, external_id, owner, name, default_branch, enabled, use_webhook,
           ci_source, require_passed_ci, required_ci_checks, auto_self_review, review_config_id,
           policy_digest, github_host, comment_on_self_review, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, 1, ?, 1, ?, ?, ?, ?, ?, ?)`)
          .run(
            settings.id,
            settings.provider,
            settings.externalId,
            settings.owner,
            settings.name,
            settings.defaultBranch,
            settings.ciSource,
            JSON.stringify(settings.requiredCiChecks),
            oldReviewConfigId,
            policyDigest,
            settings.githubHost,
            historicalPermission ? 1 : 0,
            timestamp,
            timestamp,
          );
        const principal = { host: settings.githubHost, userId: "12345" };
        const requestEpoch = makeAutoSelfReviewEpoch({
          ...principal,
          repositoryId: settings.id,
          pullRequestNumber: 7,
          headSha,
        });
        database.sqlite
          .query(`INSERT INTO review_requests
          (repository_id, pull_request_number, head_sha, source, observed_at, request_authority,
           request_epoch, auto_self_review_user_id, auto_self_review_host)
          VALUES (?, 7, ?, 'poll', ?, 'auto_self', ?, ?, ?)`)
          .run(settings.id, headSha, timestamp, requestEpoch, principal.userId, principal.host);
        const descriptionInput = {
          title: "Drain exact admitted self-review across the schema upgrade",
          body: "Disabling or removing scheduling does not retract this admitted request.",
        };
        const description = createDescriptionObservationV1(descriptionInput);
        database.sqlite
          .query(`INSERT INTO review_description_snapshots
          (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest,
           projection_digest, projection_json, observed_at) VALUES (?, 7, ?, ?, ?, ?, ?, ?)`)
          .run(
            settings.id,
            headSha,
            baseSha,
            description.observedDescriptionDigest,
            description.projection.projectionDigest,
            canonicalizeJson(description.projection as unknown as JsonValue),
            timestamp,
          );
        const checks = ciRollupChecks("SUCCESS", [{ name: "Build", state: "success", bucket: "pass", running: false }]);
        const ciFingerprint = ciAuthorizationFingerprint(settings, headSha, baseSha, checks);
        const identity = {
          baseSha,
          reviewConfigId: oldReviewConfigId,
          policyDigest,
          requestEpoch,
          autoSelfReviewUserId: principal.userId,
          autoSelfReviewHost: principal.host,
          ciFingerprint,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          ...ciProof("SUCCESS", "SATISFIED"),
        };
        // Seed the exact historical admission shape, not today's admission
        // guards: the actual v96 schema intentionally has no v98 block latch.
        // This first passing observation has no CI revocation to bind, so its
        // evidence epoch is the canonical exact request/config/description tuple.
        const snapshotId = `v96-auto-self-ci-${scheduling}-${historicalPermission}`;
        const evidenceEpoch = canonicalJsonSha256({
          repositoryId: settings.id,
          pullRequestNumber: 7,
          headSha: headSha.toLowerCase(),
          baseSha: baseSha.toLowerCase(),
          reviewConfigId: oldReviewConfigId,
          policyDigest,
          requestEpoch,
          ciFingerprint,
          observedDescriptionDigest: description.observedDescriptionDigest.toLowerCase(),
          projectionDigest: description.projection.projectionDigest.toLowerCase(),
        });
        const admitted: ReviewJob = {
          id: `v96-auto-self-job-${scheduling}-${historicalPermission}`,
          repositoryId: settings.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId: oldReviewConfigId,
          state: "QUEUED",
          priority: 17,
          requestedAt: timestamp,
          requestAuthority: "auto_self",
          requestEpoch,
          evidenceEpoch,
          ciFingerprint,
          policyDigest,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        };
        const historicalDatabase = database;
        historicalDatabase.transaction(() => {
          historicalDatabase.sqlite
            .query(`INSERT INTO ci_snapshots (
            id, repository_id, pull_request_number, head_sha, status, observed_at,
            source_url, running, authorization_fingerprint, review_config_id, policy_digest
          ) VALUES (?, ?, ?, ?, 'PASSED', ?, NULL, 0, ?, ?, ?)`)
            .run(snapshotId, settings.id, 7, headSha, timestamp, ciFingerprint, oldReviewConfigId, policyDigest);
          historicalDatabase.sqlite
            .query(`INSERT INTO review_jobs (
            id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id,
            state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest,
            observed_description_digest, projection_digest, request_authority
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?, ?, ?, ?, 'auto_self')`)
            .run(
              admitted.id,
              settings.id,
              7,
              headSha,
              baseSha,
              oldReviewConfigId,
              snapshotId,
              admitted.priority,
              admitted.requestedAt,
              evidenceEpoch,
              requestEpoch,
              ciFingerprint,
              policyDigest,
              description.observedDescriptionDigest,
              description.projection.projectionDigest,
            );
        });
        expect(admitted).toMatchObject({
          state: "QUEUED",
          reviewConfigId: oldReviewConfigId,
          requestAuthority: "auto_self",
          requestEpoch,
          evidenceEpoch: expect.any(String),
          ciFingerprint,
          policyDigest,
          priority: 17,
        });
        const admittedBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(admitted.id);
        if (!admittedBefore) throw new Error("expected v96 auto-self admission before scheduling was disabled");
        expect(admittedBefore).toMatchObject({
          id: admitted.id,
          repository_id: settings.id,
          pull_request_number: 7,
          head_sha: headSha,
          base_sha: baseSha,
          review_config_id: oldReviewConfigId,
          ci_snapshot_id: snapshotId,
          state: "QUEUED",
          priority: 17,
          requested_at: timestamp,
          evidence_epoch: evidenceEpoch,
          request_epoch: requestEpoch,
          ci_fingerprint: ciFingerprint,
          policy_digest: policyDigest,
          observed_description_digest: description.observedDescriptionDigest,
          projection_digest: description.projection.projectionDigest,
          request_authority: "auto_self",
        });
        // Model the v96 writer on the historical database. The current writer requires
        // the migrated schema; v96 scheduling changes did not rotate the canonical identity.
        expect(
          database.sqlite
            .query(`UPDATE repositories SET listed = ?, enabled = 0, use_webhook = 0,
          webhook_state = CASE WHEN webhook_id IS NULL THEN 'disabled' ELSE 'cleanup_pending' END,
          webhook_last_error = NULL, webhook_attempts = 0, webhook_next_attempt_at = NULL, updated_at = ?
          WHERE id = ?`)
            .run(scheduling === "removed" ? 0 : 1, timestamp, settings.id).changes,
        ).toBe(1);
        expect(
          database.sqlite
            .query("SELECT enabled, listed, review_config_id FROM repositories WHERE id = ?")
            .get(settings.id),
        ).toEqual({
          enabled: 0,
          listed: scheduling === "removed" ? 0 : 1,
          review_config_id: oldReviewConfigId,
        });
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(admitted.id)).toEqual(
          admittedBefore,
        );
        const authorityBefore = database.sqlite
          .query("SELECT * FROM review_requests ORDER BY pull_request_number")
          .all();
        expect(authorityBefore).toMatchObject([
          {
            repository_id: settings.id,
            pull_request_number: 7,
            head_sha: headSha,
            source: "poll",
            request_authority: "auto_self",
            request_epoch: requestEpoch,
            auto_self_review_user_id: principal.userId,
            auto_self_review_host: principal.host,
          },
        ]);
        const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
        const descriptionsBefore = database.sqlite.query("SELECT * FROM review_description_snapshots").all();
        expect(database.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: 96,
        });
        expect(
          database.sqlite
            .query(`SELECT name FROM sqlite_master WHERE type = 'table'
          AND name IN ('review_checkout_policy_blocks_v1', 'review_checkout_policy_notices_v1')`)
            .all(),
        ).toEqual([]);
        expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
        database.close();
        database = undefined;

        database = new ParangDatabase(path);
        const repositories = new Repositories(database);
        expect(SCHEMA_VERSION).toBe(124);
        expect(repositories.computeEnvironments.admissionHold().reasons).toContain("local_confirmation");
        const local = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.confirmLocal(local.revision, { laneLimit: 3 });
        markLocalReady(repositories);
        expect(database.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: SCHEMA_VERSION,
        });
        expect(database.sqlite.query("SELECT version FROM schema_migrations WHERE version = 97").get()).toEqual({
          version: 97,
        });
        expect(
          database.sqlite
            .query<{ name: string }, []>("PRAGMA table_info(repositories)")
            .all()
            .some(({ name }) => name === "comment_on_self_review"),
        ).toBeFalse();
        expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(admitted.id)).toEqual(
          admittedBefore,
        );
        // v102, v103, v115 and v122 only add display/proof columns, unset for existing rows.
        const ciMigrated = (ciBefore as Record<string, unknown>[]).map((row) => ({
          ...row,
          ci_approval_waiting: 0,
          failed_checks_json: null,
          display_ci_observed_at: null,
          display_ci_lifetime_ms: null,
          ci_evaluator_version: null,
          rollup_state: null,
          ci_policy_result: null,
          ci_activity: null,
        }));
        expect(database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(ciMigrated);
        // Strict v1 proof cannot be inferred onto a legacy row. Add one deliberate
        // fresh exact-head observation (under the pre-rotation identity) so startup
        // can preserve the admitted job while the historical row keeps no proof.
        const freshSnapshotId = repositories.recordCiSnapshot(
          settings.id,
          7,
          headSha,
          "PASSED",
          undefined,
          false,
          ciFingerprint,
          {
            reviewConfigId: oldReviewConfigId,
            policyDigest,
            ...ciProof("SUCCESS", "SATISFIED"),
          },
        );
        reconcileRepositoryPolicies(config, repositories);
        const current = repositories.getRepository(settings.id)!;
        expect(current).toMatchObject({
          enabled: false,
          listed: scheduling !== "removed",
          autoSelfReview: true,
          githubHost: principal.host,
          reviewConfigId: newReviewConfigId,
          policyDigest,
          requirePassedCi: settings.requirePassedCi,
          requiredCiChecks: settings.requiredCiChecks,
          ciSource: settings.ciSource,
          useWebhook: false,
        });
        expect(policyReviewConfigId(current, principal.host)).toBe(newReviewConfigId);
        expect(gjcReviewPolicyBinding()).toEqual(policyBinding);
        expect(gjcReviewPolicyDigest()).toBe(policyDigest);
        expect(ciAuthorizationFingerprint(current, headSha, baseSha, checks)).toBe(ciFingerprint);
        // Historical rows keep NULL proof and are never relabeled.
        expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(snapshotId)).toEqual(ciMigrated[0]);
        const oldConfigCi = database.sqlite
          .query("SELECT * FROM ci_snapshots WHERE review_config_id = ? ORDER BY rowid")
          .all(oldReviewConfigId) as Record<string, unknown>[];
        expect(oldConfigCi).toHaveLength(2);
        expect(oldConfigCi[0]).toEqual(ciMigrated[0]);
        expect(oldConfigCi.find((row) => row.id === freshSnapshotId)).toMatchObject({
          ci_evaluator_version: 1,
          rollup_state: "SUCCESS",
          ci_policy_result: "SATISFIED",
        });
        expect(
          database.sqlite.query("SELECT * FROM ci_snapshots WHERE review_config_id = ?").all(newReviewConfigId),
        ).toEqual([]);
        expect(database.sqlite.query("SELECT * FROM review_description_snapshots").all()).toEqual(descriptionsBefore);
        expect(database.sqlite.query("SELECT * FROM review_requests ORDER BY pull_request_number").all()).toEqual(
          authorityBefore,
        );

        const replacement = database.sqlite
          .query<{ id: string; evidence_epoch: string }, [string]>(
            "SELECT * FROM review_jobs WHERE review_config_id = ?",
          )
          .get(newReviewConfigId);
        // Startup must preserve the admitted source before any current-policy CI refresh.
        expect(replacement).toMatchObject({
          id: expect.any(String),
          state: "QUEUED",
          repository_id: settings.id,
          pull_request_number: 7,
          head_sha: headSha,
          base_sha: baseSha,
          review_config_id: newReviewConfigId,
          policy_digest: policyDigest,
          request_authority: "auto_self",
          request_epoch: requestEpoch,
          observed_description_digest: description.observedDescriptionDigest,
          projection_digest: description.projection.projectionDigest,
          ci_fingerprint: ciFingerprint,
          evidence_epoch: expect.any(String),
          priority: 17,
        });
        expect(replacement?.id).not.toBe(admitted.id);
        expect(replacement?.evidence_epoch).not.toBe(admitted.evidenceEpoch);
        expect(
          database.sqlite.query("SELECT state, error, completion_code FROM review_jobs WHERE id = ?").get(admitted.id),
        ).toEqual({
          state: "CANCELLED",
          error: "superseded_evidence_epoch",
          completion_code: "superseded_evidence_epoch",
        });
        // Historical CI is not relabeled. Claim still requires current-identity CI,
        // with the exact same head/base/check evidence and GJC policy.
        expect(repositories.claimNextReviewJob()).toBeNull();
        const currentDescription = createDescriptionObservationV1(descriptionInput);
        expect(currentDescription.observedDescriptionDigest).toBe(description.observedDescriptionDigest);
        expect(currentDescription.projection.projectionDigest).toBe(description.projection.projectionDigest);
        repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: settings.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          observedDescriptionDigest: currentDescription.observedDescriptionDigest,
          projectionDigest: currentDescription.projection.projectionDigest,
          projection: currentDescription.projection,
        });
        await createProductionPassedReviewDispatcher(
          repositories,
          policyDigest,
        )({
          ...identity,
          repositoryId: settings.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED",
          requestAuthority: "auto_self",
          reviewConfigId: newReviewConfigId,
          observedDescriptionDigest: currentDescription.observedDescriptionDigest,
          projectionDigest: currentDescription.projection.projectionDigest,
          intentProjection: currentDescription.projection,
          snapshotKey: makeDescriptionSnapshotKey({
            repositoryId: settings.id,
            pullRequestNumber: 7,
            headSha,
            baseSha,
            observedDescriptionDigest: currentDescription.observedDescriptionDigest,
          }),
        });
        expect(repositories.claimNextReviewJob()).toMatchObject({
          id: replacement?.id,
          state: "RUNNING",
          requestAuthority: "auto_self",
          requestEpoch,
          reviewConfigId: newReviewConfigId,
          policyDigest,
          ciFingerprint,
          priority: 17,
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          claimToken: expect.any(String),
        });
        expect(database.sqlite.query("SELECT * FROM review_requests WHERE pull_request_number = 7").all()).toEqual(
          authorityBefore,
        );
        expect(
          database.sqlite
            .query("SELECT * FROM ci_snapshots WHERE review_config_id = ? ORDER BY rowid")
            .all(oldReviewConfigId),
        ).toEqual(oldConfigCi);
        expect(database.sqlite.query("SELECT * FROM ci_snapshots WHERE id = ?").get(snapshotId)).toEqual(ciMigrated[0]);
        expect(database.sqlite.query("SELECT * FROM review_description_snapshots").all()).toEqual(descriptionsBefore);

        // Neither the schema upgrade nor continuation grants fresh automatic admission.
        const freshHead = "f".repeat(40);
        const freshEpoch = makeAutoSelfReviewEpoch({
          ...principal,
          repositoryId: settings.id,
          pullRequestNumber: 8,
          headSha: freshHead,
        });
        repositories.upsertReviewRequest({
          repositoryId: settings.id,
          pullRequestNumber: 8,
          headSha: freshHead,
          source: "poll",
          requestAuthority: "auto_self",
          requestEpoch: freshEpoch,
          autoSelfReviewUserId: principal.userId,
          autoSelfReviewHost: principal.host,
        });
        const freshIdentity = {
          ...identity,
          reviewConfigId: newReviewConfigId,
          requestEpoch: freshEpoch,
          ciFingerprint: ciAuthorizationFingerprint(current, freshHead, baseSha, checks),
        };
        expect(
          repositories.recordCiAndEnqueue(
            settings.id,
            8,
            freshHead,
            "PASSED",
            undefined,
            freshIdentity,
            false,
            true,
            0,
            freshIdentity.ciFingerprint,
            freshIdentity,
            "auto_self",
          ),
        ).toBeNull();
        expect(
          repositories.enqueueReviewForPassedHead(
            settings.id,
            8,
            freshHead,
            freshIdentity,
            undefined,
            true,
            0,
            "auto_self",
          ),
        ).toBeNull();
        expect(database.sqlite.query("SELECT id FROM review_jobs WHERE pull_request_number = 8").all()).toEqual([]);
        expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        database?.close();
        legacy?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
}

test("a start applies review identity transitions by queueing work again under the new identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const settings = {
      ...repository,
      id: "db-only-policy-transition",
      externalId: "acme/policy-transition",
      useWebhook: false,
      requirePassedCi: true,
      requiredCiChecks: ["Build"],
    };
    const config: ParangConfig = { providers: {} };
    // Stored under an older setting; the start recomputes it from the row.
    const previousReviewConfigId = policyReviewConfigId({ ...settings, requiredCiChecks: ["Old"] }, "github.com");
    const currentReviewConfigId = policyReviewConfigId(settings, "github.com");
    expect(currentReviewConfigId).not.toBe(previousReviewConfigId);
    const digest = gjcReviewPolicyDigest();
    repositories.upsertRepository({
      ...settings,
      reviewConfigId: previousReviewConfigId,
      policyDigest: digest,
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const description = createDescriptionObservationV1({
      title: "DB-only identity transition",
      body: "Queue work authorized by previous policy identity again",
    });
    const previousJob = repositories.recordCiAndEnqueue(settings.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: previousReviewConfigId,
      policyDigest: digest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!previousJob) throw new Error("expected review job under the previous policy identity");

    reconcileRepositoryPolicies(config, repositories);

    expect(repositories.listRepositories().find(({ id }) => id === settings.id)).toMatchObject({
      reviewConfigId: currentReviewConfigId,
      policyDigest: digest,
      useWebhook: false,
      ciSource: "rest_check_runs",
      requirePassedCi: true,
      requiredCiChecks: ["Build"],
    });
    expect(
      database.sqlite.query("SELECT state, error, completion_code FROM review_jobs WHERE id = ?").get(previousJob.id),
    ).toEqual({
      state: "CANCELLED",
      error: "superseded_evidence_epoch",
      completion_code: "superseded_evidence_epoch",
    });
    expect(
      database.sqlite
        .query("SELECT pull_request_number, head_sha, state FROM review_jobs WHERE review_config_id = ?")
        .all(currentReviewConfigId),
    ).toEqual([{ pull_request_number: 7, head_sha: headSha, state: "QUEUED" }]);
  } finally {
    database.close();
  }
});

test("a start that rotates the identity queues the review again, claimable only after a PASSED refresh under the new identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const settings = {
      ...repository,
      id: "db-only-worker-policy-race",
      externalId: "acme/worker-policy-race",
      requirePassedCi: true,
    };
    const config: ParangConfig = { providers: {} };
    const previousReviewConfigId = policyReviewConfigId(settings, "github.com");
    const currentSettings = { ...settings, requirePassedCi: false };
    const currentReviewConfigId = policyReviewConfigId(currentSettings, "github.com");
    expect(currentReviewConfigId).not.toBe(previousReviewConfigId);
    const policyDigest = gjcReviewPolicyDigest();
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertRepository({ ...settings, reviewConfigId: previousReviewConfigId, policyDigest });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const previousJob = repositories.recordCiAndEnqueue(settings.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: previousReviewConfigId,
      policyDigest,
      requestEpoch,
      ciFingerprint: "1".repeat(64),
      ...reviewDescriptionIdentity,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!previousJob) throw new Error("expected sealed review work under the previous DB-only policy");
    expect(
      database.sqlite
        .query(
          "SELECT state, evidence_epoch, request_epoch, policy_digest, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?",
        )
        .get(previousJob.id),
    ).toMatchObject({
      state: "QUEUED",
      evidence_epoch: expect.any(String),
      request_epoch: requestEpoch,
      policy_digest: policyDigest,
      observed_description_digest: reviewDescriptionIdentity.observedDescriptionDigest,
      projection_digest: reviewDescriptionIdentity.projectionDigest,
    });

    // The stored CI setting changes without the review identity (a DB-only policy edit).
    database.sqlite.query("UPDATE repositories SET require_passed_ci = 0 WHERE id = ?").run(settings.id);
    reconcileRepositoryPolicies(config, repositories);

    expect(repositories.getEnabledRepository(settings.id)).toMatchObject({
      requirePassedCi: false,
      reviewConfigId: currentReviewConfigId,
    });
    expect(
      database.sqlite.query("SELECT state, error, completion_code FROM review_jobs WHERE id = ?").get(previousJob.id),
    ).toEqual({
      state: "CANCELLED",
      error: "superseded_evidence_epoch",
      completion_code: "superseded_evidence_epoch",
    });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 2 });
    expect(repositories.claimNextReviewJob()).toBeNull();

    await createProductionPassedReviewDispatcher(
      repositories,
      policyDigest,
    )({
      ...reviewObservationIdentity(settings.id, 7, headSha, baseSha, currentReviewConfigId),
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      reviewRequestAt: requestEpoch,
      ciFingerprint: "2".repeat(64),
      ...ciProof("SUCCESS", "SATISFIED"),
    });

    const replacement = database.sqlite
      .query<
        {
          id: string;
          state: string;
          base_sha: string;
          ci_snapshot_id: string | null;
          ci_fingerprint: string | null;
          evidence_epoch: string | null;
          request_epoch: string | null;
          review_config_id: string;
          policy_digest: string | null;
          observed_description_digest: string | null;
          projection_digest: string | null;
        },
        [string, string]
      >(
        "SELECT id, state, base_sha, ci_snapshot_id, ci_fingerprint, evidence_epoch, request_epoch, review_config_id, policy_digest, observed_description_digest, projection_digest FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
      )
      .get(settings.id, currentReviewConfigId);
    expect(replacement).toMatchObject({
      id: expect.any(String),
      state: "QUEUED",
      base_sha: baseSha,
      ci_snapshot_id: expect.any(String),
      ci_fingerprint: expect.any(String),
      evidence_epoch: expect.any(String),
      request_epoch: requestEpoch,
      review_config_id: currentReviewConfigId,
      policy_digest: policyDigest,
      observed_description_digest: reviewDescriptionIdentity.observedDescriptionDigest,
      projection_digest: reviewDescriptionIdentity.projectionDigest,
    });
    expect(replacement?.id).not.toBe(previousJob.id);
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({
      id: replacement?.id,
      state: "RUNNING",
      claimToken: expect.any(String),
      evidenceEpoch: expect.any(String),
      requestEpoch,
      policyDigest,
    });
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(previousJob.id)).toEqual({
      state: "CANCELLED",
    });
  } finally {
    database.close();
  }
});

test("daemon ingress target provider follows repository add, remove, and disabled state", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const targetRepository = {
      ...repository,
      id: "target-repo",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      reviewConfigId: "c".repeat(64),
      enabled: true,
      useWebhook: true,
    };
    const targets = durableGitHubTargets(repositories);
    const pullRequestUrl = "https://github.com/acme/widget/pull/7";
    const webhook = {
      deliveryId: "target-delivery",
      event: "pull_request" as const,
      payload: {
        action: "opened",
        number: 7,
        repository: { full_name: targetRepository.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, html_url: pullRequestUrl, head: { sha: headSha }, base: { sha: baseSha } },
        sender: { login: "owner" },
      },
    };

    expect(() => manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toThrow("does not identify a repository");
    expect(githubWebhookReviewIntent(webhook, targets)).toBeUndefined();

    repositories.upsertRepository(targetRepository);
    expect(manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toMatchObject({
      repositoryId: targetRepository.id,
      presetId: targetRepository.reviewConfigId,
    });
    expect(githubWebhookReviewIntent(webhook, targets)).toMatchObject({
      repositoryId: targetRepository.id,
      pullRequestNumber: 7,
    });

    expect(repositories.removeRepository(targetRepository.id)).toBeTrue();
    expect(() => manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toThrow("does not identify a repository");
    expect(githubWebhookReviewIntent(webhook, targets)).toBeUndefined();

    repositories.upsertRepository({ ...targetRepository, enabled: false });
    expect(() => manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toThrow("does not identify a repository");
    expect(githubWebhookReviewIntent(webhook, targets)).toBeUndefined();
  } finally {
    database.close();
  }
});

test("manual review resolves an open PR without requiring passed CI or a GitHub reviewer assignment", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      externalId: "acme/widget",
      reviewConfigId: "c".repeat(64),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    const manualDescription = createDescriptionObservationV1({ title: "Draft review", body: "Manual review body" });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 4669,
      headSha,
      requestedAt: "2026-08-23T00:00:00Z",
      requestEpoch: "2026-08-23T00:00:00Z",
      source: "poll",
    });
    const oldJob = repositories.recordCiAndEnqueue(configured.id, 4669, headSha, "PASSED", undefined, {
      baseSha: "b".repeat(40),
      reviewConfigId: configured.reviewConfigId,
      policyDigest: configured.policyDigest,
      requestEpoch: "2026-08-23T00:00:00Z",
      observedDescriptionDigest: manualDescription.observedDescriptionDigest,
      projectionDigest: manualDescription.projection.projectionDigest,
    });
    expect(oldJob?.state).toBe("QUEUED");
    repositories.clearReviewRequest(configured.id, 4669, "request_not_active", headSha);
    // Assignment removal is projection-only: already admitted work stays queued.
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(oldJob!.id)
        ?.state,
    ).toBe("QUEUED");
    let resolved = 0;
    let discovered = 0;
    const ingress = createReviewIngress(
      repositories,
      {
        resolvePullRequest: async (_repository: unknown, pullRequestNumber: number) => {
          resolved += 1;
          return pullRequestNumber === 4669
            ? {
                headSha,
                baseSha: "b".repeat(40),
                observedDescriptionDigest: manualDescription.observedDescriptionDigest,
                projectionDigest: manualDescription.projection.projectionDigest,
                intentProjection: manualDescription.projection,
              }
            : undefined;
        },
        discoverOpenPullRequests: async () => {
          discovered += 1;
          return [];
        },
        refreshCi: async () => ({
          repositoryId: configured.id,
          pullRequestNumber: 4669,
          headSha,
          baseSha: "b".repeat(40),
          reviewConfigId: configured.reviewConfigId,
          policyDigest: configured.policyDigest,
          status: "FAILED",
          running: true,
          ciFingerprint: "f".repeat(64),
          observedDescriptionDigest: manualDescription.observedDescriptionDigest,
          projectionDigest: manualDescription.projection.projectionDigest,
          intentProjection: manualDescription.projection,
        }),
        executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" }),
      } as never,
      repository.policyDigest,
    );
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/4669", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
    expect(resolved).toBe(1);
    expect(discovered).toBe(0);
    expect(
      database.sqlite
        .query<{ state: string; head_sha: string; request_authority: string }, []>(
          "SELECT state, head_sha, request_authority FROM review_jobs ORDER BY requested_at DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ state: "QUEUED", head_sha: headSha, request_authority: "manual" });
    const admitted = database.sqlite
      .query<{ id: string; request_epoch: string; evidence_epoch: string; ci_fingerprint: string }, []>(
        "SELECT id, request_epoch, evidence_epoch, ci_fingerprint FROM review_jobs",
      )
      .get()!;
    expect(admitted.id).toBe(oldJob!.id);
    expect(admitted.request_epoch).not.toBe(oldJob!.requestEpoch);
    expect(Number.isFinite(Date.parse(admitted.request_epoch))).toBeTrue();
    expect(admitted.evidence_epoch).not.toBe(oldJob!.evidenceEpoch);
    expect(admitted.ci_fingerprint).toBe("f".repeat(64));
    // The queued review answers repeated requests.
    expect(await Promise.all([ingress.reviews.dispatch(intent), ingress.reviews.dispatch(intent)])).toEqual([
      "live",
      "live",
    ]);
    expect(
      database.sqlite.query<{ request_epoch: string }, []>("SELECT request_epoch FROM review_jobs").get()
        ?.request_epoch,
    ).toBe(admitted.request_epoch);
    expect(
      database.sqlite
        .query<{ count: number }, [string, number, string, string]>(
          "SELECT COUNT(*) AS count FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?",
        )
        .get(configured.id, 4669, headSha, "b".repeat(40)),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ status: string; running: number }, []>(
          "SELECT status, running FROM ci_snapshots ORDER BY observed_at DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ status: "FAILED", running: 1 });
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { kind: "QUEUED", pullRequestNumber: 4669, headSha, gate: { kind: "NONE" } },
    ]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 4669,
      headSha,
      requestedAt: "2026-08-24T00:00:00Z",
      requestEpoch: "2026-08-24T00:00:00Z",
      source: "poll",
    });
    repositories.clearReviewRequest(configured.id, 4669, "request_not_active", headSha);
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM review_jobs ORDER BY requested_at DESC LIMIT 1")
        .get(),
    ).toEqual({ state: "QUEUED" });
    expect(repositories.cancelReviewJobById(admitted.id, "request_not_active")).toBe("cancelled");
    expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
    const retried = database.sqlite
      .query<{ state: string; request_epoch: string; ci_fingerprint: string }, []>(
        "SELECT state, request_epoch, ci_fingerprint FROM review_jobs",
      )
      .get()!;
    expect(retried.state).toBe("QUEUED");
    expect(retried.request_epoch).not.toBe(admitted.request_epoch);
    expect(retried.ci_fingerprint).toBe(admitted.ci_fingerprint);
    expect(repositories.cancelDashboardJob(admitted.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // A manual request after a Stop releases it, as Retry does, and queues a new review.
    const afterStop = { ...intent, dedupeKey: `${intent.dedupeKey}:after-stop` };
    expect(await ingress.reviews.dispatch(afterStop)).toBe("accepted");
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs").get()?.state).toBe("QUEUED");
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_ingress").get()?.count,
    ).toBe(2);
  } finally {
    database.close();
  }
});

function requestAssignmentAfterManualFailure(
  repositories: Repositories,
  identity: ReviewIdentity,
  requestEpoch: string,
) {
  const manual = repositories.claimNextReviewJob();
  if (!manual?.claimToken) throw new Error("expected original manual claim");
  expect(manual.requestAuthority).toBe("manual");
  repositories.failReviewJob(manual.id, manual.claimToken, "transient manual failure");
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    requestedAt: requestEpoch,
    source: "poll",
  });
  expect(
    repositories.enqueueReviewForPassedHead(repository.id, 7, headSha, { ...identity, requestEpoch }),
  ).toMatchObject({ state: "QUEUED", requestAuthority: "assignment", requestEpoch });
  return { ...manual, claimToken: manual.claimToken };
}

test.each([
  "same",
  "changed",
] as const)("dashboard retries FAILED assignment work behind a stable manual receipt across repeated cycles with %s payload", async (payload) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, externalId: "acme/widget", requirePassedCi: false });
    let description = reviewDescription;
    const identity = () => ({
      headSha,
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    });
    const runtime = {
      resolvePullRequest: async () => identity(),
      refreshCi: async () => ({ ...identity(), repositoryId: repository.id, pullRequestNumber: 7, status: "PASSED" }),
    } as never;
    const ingress = createReviewIngress(repositories, runtime, repository.policyDigest);
    const controls = createDashboardControls(
      repositories,
      { list: () => [], status: () => [], add: () => {}, remove: () => true },
      ingress,
    );
    const url = "https://github.com/acme/widget/pull/7";
    expect((await controls.submitReview!(url)).status).toBe("accepted");
    const receipt = () =>
      database.sqlite
        .query<{ id: string; payload_hash: string }, []>("SELECT id, payload_hash FROM review_ingress")
        .all();
    const originalReceipt = receipt()[0]!;
    const epochs = new Set<string>();
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const assignmentEpoch = new Date(Date.now() + (cycle + 1) * 60_000).toISOString();
      const manual = requestAssignmentAfterManualFailure(repositories, identity(), assignmentEpoch);
      const assignment = repositories.claimNextReviewJob();
      if (!assignment?.claimToken) throw new Error("expected assignment claim");
      expect(assignment.requestAuthority).toBe("assignment");
      expect(assignment.evidenceEpoch).not.toBe(manual.evidenceEpoch);
      // Exercise ordinary failure semantics as well as the production runtime_failure completion.
      const completion =
        cycle === 0
          ? {
              kind: "retryable_lane_runtime_failure" as const,
              code: "runtime_failure",
              retry: "none" as const,
              phase: "controller" as const,
              detail: {},
            }
          : undefined;
      repositories.failReviewJob(assignment.id, assignment.claimToken, "transient failure", {}, completion);
      const before = receipt()[0]!;
      if (payload === "changed")
        description = createDescriptionObservationV1({ title: `Retry ${cycle}`, body: `Updated body ${cycle}` });
      const retryUrl = payload === "changed" && cycle % 2 === 0 ? `${url}/` : url;
      const submissions = await Promise.all([controls.submitReview!(retryUrl), controls.submitReview!(retryUrl)]);
      expect(submissions.map(({ status }) => status)).toEqual(["accepted", "live"]);
      const receipts = receipt();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.id).toBe(originalReceipt.id);
      if (payload === "same") expect(receipts[0]?.payload_hash).toBe(before.payload_hash);
      else expect(receipts[0]?.payload_hash).not.toBe(before.payload_hash);
      expect(database.sqlite.query("SELECT state, request_authority FROM review_jobs").all()).toEqual([
        { state: "QUEUED", request_authority: "manual" },
      ]);
      const queued = database.sqlite
        .query<{ request_epoch: string; evidence_epoch: string }, []>(
          "SELECT request_epoch, evidence_epoch FROM review_jobs",
        )
        .get()!;
      expect(queued.request_epoch).not.toBe(assignment.requestEpoch);
      expect(queued.request_epoch).not.toBe(manual.requestEpoch);
      expect(queued.evidence_epoch).not.toBe(assignment.evidenceEpoch);
      expect(queued.evidence_epoch).not.toBe(manual.evidenceEpoch);
      expect(epochs.has(queued.evidence_epoch)).toBeFalse();
      epochs.add(queued.evidence_epoch);
      const jobs = database.sqlite.query("SELECT * FROM review_jobs").all();
      const runs = database.sqlite.query("SELECT * FROM review_runs").all();
      for (const old of [manual, { ...assignment, claimToken: assignment.claimToken }]) {
        expect(repositories.hasLiveReviewClaim(old.id, old.claimToken)).toBeFalse();
        expect(repositories.heartbeatReviewJob(old.id, old.claimToken)).toBe("revoked");
        expect(() => repositories.completeReviewJob(old.id, old.claimToken, "APPROVED", {})).toThrow();
        expect(() => repositories.failReviewJob(old.id, old.claimToken, "stale worker")).toThrow();
        expect(() => repositories.cancelReviewJob(old.id, old.claimToken, "stale worker")).toThrow();
      }
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
      expect(database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
    }
    const next = repositories.claimNextReviewJob();
    expect(next).toMatchObject({ state: "RUNNING", requestAuthority: "manual" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test.each(
  (["manual", "assignment"] as const).flatMap((authority) =>
    (
      [
        "CANCELLED",
        "FAILED",
        "COMPLETED",
        "controller_summary_rejected",
        "operator_stopped",
        "FAILED_operator_stopped",
      ] as const
    ).map((terminalState) => [authority, terminalState] as const),
  ),
)("terminal %s %s same-head manual rerequest starts a new review with fresh payload", async (authority, terminalState) => {
  for (const change of ["none", "actor", "url", "base", "description"] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, externalId: "acme/widget", requirePassedCi: false });
      let description = createDescriptionObservationV1({ title: "Initial", body: "Initial body" });
      let currentBase = "b".repeat(40);
      const identity = () => ({
        headSha,
        baseSha: currentBase,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        intentProjection: description.projection,
      });
      const ingress = createReviewIngress(
        repositories,
        {
          resolvePullRequest: async () => identity(),
          refreshCi: async () => ({
            ...identity(),
            repositoryId: repository.id,
            pullRequestNumber: 7,
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
            status: "PASSED",
          }),
        } as never,
        repository.policyDigest,
      );
      const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "dashboard", ingress.targets);
      expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
      const originalReceipt = database.sqlite
        .query<{ id: string; payload_hash: string }, []>("SELECT * FROM review_ingress")
        .get();
      if (authority === "assignment")
        requestAssignmentAfterManualFailure(
          repositories,
          {
            ...identity(),
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
          },
          // The reviewer is requested after the failed manual attempt; an older request would not re-admit it.
          new Date(Date.now() + 30_000).toISOString(),
        );
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected review claim");
      expect(claimed.requestAuthority).toBe(authority);
      if (terminalState === "FAILED") repositories.failReviewJob(claimed.id, claimed.claimToken, "transient failure");
      else if (terminalState === "COMPLETED")
        repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
      else if (terminalState === "controller_summary_rejected")
        repositories.failReviewJob(
          claimed.id,
          claimed.claimToken,
          "controller_summary_rejected",
          { phase: "controller", code: "controller_summary_rejected" },
          {
            kind: "retryable_lane_runtime_failure",
            code: "controller_summary_rejected",
            retry: "none",
            phase: "controller",
            detail: {},
          },
        );
      else if (terminalState === "operator_stopped" || terminalState === "FAILED_operator_stopped") {
        expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
        if (terminalState === "FAILED_operator_stopped") {
          // Normal cancellation is atomic. Model a historical terminal-state overwrite
          // while retaining the real durable stop and cancelled execution history.
          database.sqlite
            .query("UPDATE review_jobs SET state = 'FAILED', completion_code = 'runtime_failure' WHERE id = ?")
            .run(claimed.id);
        }
      } else expect(repositories.cancelReviewJobById(claimed.id, "description_changed")).toBe("cancelled");
      if (change === "base") currentBase = "e".repeat(40);
      if (change === "description")
        description = createDescriptionObservationV1({ title: "Updated", body: "Updated body" });
      const rerequest = {
        ...intent,
        ...(change === "actor" ? { actor: "another-operator" } : {}),
        ...(change === "url" ? { pullRequestUrl: `${intent.pullRequestUrl}/` } : {}),
      };
      // Whatever became of the attempt (published, failed, cancelled or stopped), a repeated manual request starts
      // a new review under either authority; the second of two requests in a row finds it live.
      expect(await Promise.all([ingress.reviews.dispatch(rerequest), ingress.reviews.dispatch(rerequest)])).toEqual([
        "accepted",
        "live",
      ]);
      const receipts = database.sqlite
        .query<{ id: string; payload_hash: string }, []>("SELECT * FROM review_ingress")
        .all();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.id).toBe(originalReceipt?.id);
      if (change === "none") expect(receipts[0]?.payload_hash).toBe(originalReceipt?.payload_hash);
      else expect(receipts[0]?.payload_hash).not.toBe(originalReceipt?.payload_hash);
      const next = repositories.claimNextReviewJob();
      expect(next).toMatchObject({
        state: "RUNNING",
        requestAuthority: "manual",
        headSha,
        baseSha: currentBase,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      });
      expect(next?.requestEpoch).not.toBe(claimed.requestEpoch);
      expect(next?.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
      expect(repositories.claimNextReviewJob()).toBeNull();
      // The old worker cannot use its claim after readmission.
      expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeFalse();
    } finally {
      database.close();
    }
  }
});

test.each(
  (["manual", "assignment"] as const).flatMap((authority) =>
    (["QUEUED", "RUNNING"] as const).map((state) => [authority, state] as const),
  ),
)("active %s %s same-head manual requests are answered by the live review without rewriting receipt or job", async (authority, state) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, externalId: "acme/widget", requirePassedCi: false });
    let description = createDescriptionObservationV1({ title: "Initial", body: "Initial body" });
    const identity = () => ({
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    });
    const ingress = createReviewIngress(
      repositories,
      {
        resolvePullRequest: async () => identity(),
        refreshCi: async () => ({
          ...identity(),
          repositoryId: repository.id,
          pullRequestNumber: 7,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          status: "PASSED",
        }),
      } as never,
      repository.policyDigest,
    );
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
    if (authority === "assignment")
      requestAssignmentAfterManualFailure(
        repositories,
        {
          ...identity(),
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
        },
        // The reviewer is requested after the failed manual attempt; an older request would not re-admit it.
        new Date(Date.now() + 30_000).toISOString(),
      );
    if (state === "RUNNING") expect(repositories.claimNextReviewJob()?.state).toBe("RUNNING");
    else if (authority === "assignment") {
      // A queued automatic review of the head is taken over by the manual request, as the same row.
      const automatic = database.sqlite.query<{ id: string }, []>("SELECT id FROM review_jobs").get();
      expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
      expect(database.sqlite.query("SELECT id, state, request_authority FROM review_jobs").all()).toEqual([
        { id: automatic?.id, state: "QUEUED", request_authority: "manual" },
      ]);
    }
    const receipt = database.sqlite.query("SELECT * FROM review_ingress").get();
    const job = database.sqlite.query("SELECT * FROM review_jobs").get();
    expect(await ingress.reviews.dispatch(intent)).toBe("live");
    expect(await ingress.reviews.dispatch({ ...intent, actor: "another-operator" })).toBe("live");
    expect(await ingress.reviews.dispatch({ ...intent, pullRequestUrl: `${intent.pullRequestUrl}/` })).toBe("live");
    description = createDescriptionObservationV1({ title: "Changed", body: "Changed body" });
    const changed = { ...intent, actor: "another-operator", pullRequestUrl: `${intent.pullRequestUrl}/` };
    expect(await Promise.all([ingress.reviews.dispatch(changed), ingress.reviews.dispatch(changed)])).toEqual([
      "live",
      "live",
    ]);
    expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual([receipt]);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual([job]);
  } finally {
    database.close();
  }
});

test.each(
  (["RESERVED", "POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"] as const).flatMap((boundary) =>
    (["manual", "assignment"] as const).flatMap((authority) =>
      (["FAILED", "CANCELLED"] as const).flatMap((terminal) =>
        [0, 1].map((winner) => [boundary, authority, terminal, winner] as const),
      ),
    ),
  ),
)("two connections serialize terminal manual requests: %s %s %s winner %s", async (boundary, authority, terminal, winner) => {
  const directory = mkdtempSync(join(tmpdir(), "parang-manual-publication-race-"));
  const path = join(directory, "shared.sqlite");
  const databases = [new ParangDatabase(path), new ParangDatabase(path)];
  const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let pending: Promise<ReviewIngressOutcome>[] = [];
  try {
    const stores = databases.map((database) => new Repositories(database));
    const owner = stores[0]!;
    markLocalReady(owner);
    const observer = stores[1]!;
    owner.upsertRepository({ ...repository, externalId: "acme/widget", requirePassedCi: false });
    const identity = {
      headSha,
      baseSha: "b".repeat(40),
      ...reviewDescriptionIdentity,
      intentProjection: reviewDescription.projection,
    };
    let racing = false;
    const ingresses = stores.map((store, index) =>
      createReviewIngress(
        store,
        {
          resolvePullRequest: async () => {
            if (racing) {
              ready[index]!.resolve();
              await release[index]!.promise;
            }
            return identity;
          },
          refreshCi: async () => ({
            ...identity,
            repositoryId: repository.id,
            pullRequestNumber: 7,
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
            status: "PASSED",
          }),
        } as never,
        repository.policyDigest,
      ),
    );
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "initial", ingresses[0]!.targets);
    expect(await ingresses[0]!.reviews.dispatch(intent)).toBe("accepted");
    if (authority === "assignment")
      requestAssignmentAfterManualFailure(
        owner,
        {
          ...identity,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
        },
        // The reviewer is requested after the failed manual attempt; an older request would not re-admit it.
        new Date(Date.now() + 30_000).toISOString(),
      );
    const old = owner.claimNextReviewJob();
    if (!old?.claimToken || !old.evidenceEpoch) throw new Error("expected original review owner");
    expect(old.requestAuthority).toBe(authority);
    const oldClaimToken = old.claimToken;
    const publication: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha: identity.baseSha,
      verdict: "APPROVED",
      evidenceEpoch: old.evidenceEpoch,
      requestEpoch: old.requestEpoch!,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: old.policyDigest!,
      ...reviewDescriptionIdentity,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        ...identity,
      }),
    };
    const body = `original owner publication\n${publicationMarkerV2(publication)}`;
    const action = owner.materializePublicationIntentV2({
      ...publication,
      body,
      publisherUserId: "12345",
      publisherLogin: "reviewer",
      publisherHost: repository.githubHost,
    });
    const reservation = owner.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: old.id,
      jobEpoch: old.evidenceEpoch,
      jobClaimToken: old.claimToken,
    });
    if (!reservation) throw new Error("expected original publication reservation");
    const fence = {
      ...action,
      actionKey: publicationActionKeyV2(publication),
      bodyDigest: publicationBodyDigestV2(body),
      publisherUserId: "12345",
      publisherHost: repository.githubHost,
      claimToken: reservation.claimToken,
      target: "formal_review" as const,
    };
    if (boundary !== "RESERVED") {
      expect(owner.fencePublicationV2(fence)).toBeTrue();
      // Seed each durable post boundary; transition mechanics have their own storage tests.
      databases[0]!.sqlite
        .query("UPDATE action_reservations SET state = ? WHERE id = ?")
        .run(boundary, action.actionId);
    }
    if (terminal === "FAILED") owner.failReviewJob(old.id, old.claimToken, "publication_failure");
    else owner.cancelReviewJob(old.id, old.claimToken, "description_changed");
    const snapshot = () => ({
      receipts: databases[1]!.sqlite.query("SELECT * FROM review_ingress").all(),
      jobs: databases[1]!.sqlite.query("SELECT * FROM review_jobs").all(),
      runs: databases[1]!.sqlite.query("SELECT * FROM review_runs").all(),
      actions: databases[1]!.sqlite.query("SELECT * FROM action_reservations").all(),
      publications: databases[1]!.sqlite.query("SELECT * FROM review_publication_intents").all(),
    });
    const before = snapshot();
    racing = true;
    const requests = ingresses.map((_, index) => ({
      ...intent,
      actor: `operator-${index}`,
      pullRequestUrl: `${intent.pullRequestUrl}${index === 0 ? "/" : ""}`,
    }));
    // Both independent connections start resolving before either may admit.
    // Explicitly exercise both commit orders without timers or scheduler assumptions.
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      pending = ingresses.map((ingress, index) => ingress.reviews.dispatch(requests[index]!));
    } finally {
      clock.mockRestore();
    }
    await Promise.all(ready.map((gate) => gate.promise));
    release[winner]!.resolve();
    // Only an unresolved POST (POST_FENCED, AMBIGUOUS, RECONCILING) refuses a new review; a POST that never left
    // (RESERVED), was proven ABSENT or was CONFIRMED (a second review of the head is intended) does not.
    const retryable = boundary === "RESERVED" || boundary === "ABSENT" || boundary === "CONFIRMED";
    expect(await pending[winner]).toBe(retryable ? "accepted" : "publication_unresolved");
    const committed = snapshot();
    release[1 - winner]!.resolve();
    expect(await pending[1 - winner]).toBe(retryable ? "live" : "publication_unresolved");
    expect(snapshot()).toEqual(committed);
    if (retryable) {
      const expectedHash = canonicalJsonSha256({
        ...requests[winner]!,
        headSha,
        baseSha: identity.baseSha,
        ...reviewDescriptionIdentity,
      });
      expect(databases[1]!.sqlite.query("SELECT id, payload_hash FROM review_ingress").get()).toEqual({
        id: (before.receipts[0] as { id: string }).id,
        payload_hash: expectedHash,
      });
      const next = observer.claimNextReviewJob();
      if (!next?.claimToken) throw new Error("expected one replacement claim");
      expect(next.requestEpoch).not.toBe(old.requestEpoch);
      expect(next.evidenceEpoch).not.toBe(old.evidenceEpoch);
      expect(next.claimToken).not.toBe(old.claimToken);
      expect(owner.claimNextReviewJob()).toBeNull();
    } else {
      expect(snapshot()).toEqual(before);
      expect(observer.claimNextReviewJob()).toBeNull();
    }
    const after = snapshot();
    expect(owner.hasLiveReviewClaim(old.id, old.claimToken)).toBeFalse();
    expect(owner.heartbeatReviewJob(old.id, old.claimToken)).toBe("revoked");
    expect(() => owner.completeReviewJob(old.id, oldClaimToken, "APPROVED", {})).toThrow();
    expect(() => owner.failReviewJob(old.id, oldClaimToken, "stale worker")).toThrow();
    expect(() => owner.cancelReviewJob(old.id, oldClaimToken, "stale worker")).toThrow();
    expect(owner.fencePublicationV2(fence)).toBeFalse();
    expect(
      owner.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: old.id,
        jobEpoch: old.evidenceEpoch,
        jobClaimToken: old.claimToken,
      }),
    ).toBeNull();
    expect(snapshot()).toEqual(after);
  } finally {
    for (const gate of release) gate.resolve();
    await Promise.allSettled(pending);
    for (const database of databases) database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  "self",
  "self-disabled-during-ci",
  "assignment",
  "unassigned",
] as const)("exact webhook fallback preserves authenticated %s authority", async (mode) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, externalId: "acme/widget", requirePassedCi: false, autoSelfReview: true };
    repositories.upsertRepository(configured);
    const epoch = "2026-08-25T00:00:00.000Z";
    const selfEpoch = makeAutoSelfReviewEpoch({
      host: "github.com",
      userId: "123",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
    });
    const authority = mode === "assignment" || mode === "self-disabled-during-ci" ? "assignment" : "auto_self";
    let refreshes = 0;
    const identity = { headSha, baseSha, ...reviewDescriptionIdentity, intentProjection: reviewDescription.projection };
    const ingress = createReviewIngress(
      repositories,
      {
        discoverOpenPullRequests: async () =>
          mode === "unassigned"
            ? []
            : [
                {
                  ...identity,
                  repositoryId: repository.id,
                  pullRequestNumber: 7,
                  status: "PENDING" as const,
                  requestAuthority: authority,
                  requestEpoch: authority === "assignment" ? epoch : selfEpoch,
                  autoSelfReviewUserId: "123",
                  autoSelfReviewHost: "github.com",
                },
              ],
        automaticReviewEligibility: async () =>
          mode === "self-disabled-during-ci"
            ? { requested: true, requestAuthority: "auto_self" as const, requestEpoch: selfEpoch }
            : { requested: true, requestAuthority: "assignment" as const, requestEpoch: epoch },
        refreshCi: async () => {
          refreshes++;
          if (mode === "self-disabled-during-ci")
            repositories.upsertRepository({ ...configured, autoSelfReview: false });
          return {
            ...identity,
            repositoryId: repository.id,
            pullRequestNumber: 7,
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
            status: "PASSED" as const,
            requestAuthority: mode === "self-disabled-during-ci" ? "auto_self" : authority,
            requestEpoch:
              mode === "self-disabled-during-ci" ? selfEpoch : authority === "assignment" ? epoch : selfEpoch,
          };
        },
      } as never,
      repository.policyDigest,
    );
    const manual = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "sender", ingress.targets);
    const result = await ingress.reviews.dispatch({
      ...manual,
      source: "github_webhook",
      dedupeKey: `webhook-${mode}`,
      headSha,
      baseSha,
    });
    expect(result).toBe(mode === "assignment" ? "accepted" : "stale");
    const jobs = database.sqlite
      .query<{ request_authority: string; request_epoch: string }, []>(
        "SELECT request_authority, request_epoch FROM review_jobs",
      )
      .all();
    expect(jobs).toEqual(mode === "assignment" ? [{ request_authority: "assignment", request_epoch: epoch }] : []);
    expect(refreshes).toBe(mode === "assignment" || mode === "self-disabled-during-ci" ? 1 : 0);
  } finally {
    database.close();
  }
});

test.each(
  (["assignment", "slack"] as const).flatMap((source) =>
    (
      [
        "running",
        "base-existing",
        "base-absent",
        "terminal",
        "ambiguous",
        "reconciling",
        "confirmed",
        "absent",
        "unfenced",
      ] as const
    ).map((boundary) => [source, boundary] as const),
  ),
)("manual admission preserves a %s owner at %s", async (source, boundary) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, externalId: "acme/widget", requirePassedCi: false });
    let description = reviewDescription;
    const otherBase = "e".repeat(40);
    let resolvedBase = baseSha;
    const identity = () => ({
      headSha,
      baseSha: resolvedBase,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    });
    const runtime = {
      resolvePullRequest: async () => identity(),
      automaticReviewEligibility: async () => ({
        requested: true,
        requestAuthority: "assignment" as const,
        requestEpoch: "2026-08-25T00:00:00.000Z",
      }),
      discoverOpenPullRequests: async () => [
        {
          ...identity(),
          repositoryId: repository.id,
          pullRequestNumber: 7,
          status: "PASSED" as const,
          requestAuthority: "assignment" as const,
          requestEpoch: "2026-08-25T00:00:00.000Z",
        },
      ],
      refreshCi: async () => ({
        ...identity(),
        repositoryId: repository.id,
        pullRequestNumber: 7,
        requestAuthority: "assignment" as const,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        status: "PASSED" as const,
      }),
    };
    const ingress = createReviewIngress(repositories, runtime, repository.policyDigest);
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "dashboard", ingress.targets);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      requestedAt: requestEpoch,
      source: "poll",
    });
    const assignment =
      source === "assignment"
        ? { ...intent, source: "github_poll" as const, dedupeKey: "assignment-delivery", headSha, baseSha }
        : { ...intent, source: "slack" as const, dedupeKey: "slack-delivery" };
    if (boundary === "base-existing") {
      resolvedBase = otherBase;
      expect(
        await ingress.reviews.dispatch({ ...assignment, dedupeKey: "historical-delivery", baseSha: otherBase }),
      ).toBe("accepted");
      const historical = repositories.claimNextReviewJob();
      if (!historical?.claimToken) throw new Error("expected historical base claim");
      repositories.failReviewJob(historical.id, historical.claimToken, "historical failure");
      resolvedBase = baseSha;
    }
    expect(await ingress.reviews.dispatch(assignment)).toBe("accepted");
    expect(await ingress.reviews.dispatch(assignment)).toBe("duplicate");
    await expect(ingress.reviews.dispatch({ ...assignment, actor: "different" })).rejects.toThrow(
      ReviewIngressPayloadConflictError,
    );
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint || !job.policyDigest)
      throw new Error("expected assignment claim");
    const publication: PublicationIntentV2Identity = {
      channel: "review",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED",
      evidenceEpoch: job.evidenceEpoch,
      requestEpoch: job.requestEpoch,
      ciFingerprint: job.ciFingerprint,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: job.policyDigest,
      ...reviewDescriptionIdentity,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        ...identity(),
      }),
    };
    const body = `assignment publication\n${publicationMarkerV2(publication)}`;
    const action = repositories.materializePublicationIntentV2({
      ...publication,
      body,
      nativeAuthority: {
        jobId: job.id,
        jobClaimToken: job.claimToken,
        sourceSnapshotDigest: "1".repeat(64),
        acceptedSynthesisDigest: "2".repeat(64),
        bodyDigest: publicationBodyDigestV2(body),
      },
      publisherUserId: "12345",
      publisherLogin: "reviewer",
      publisherHost: repository.githubHost,
    });
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: job.id,
      jobEpoch: job.evidenceEpoch,
      jobClaimToken: job.claimToken,
    });
    if (!reservation) throw new Error("expected publication reservation");
    if (boundary !== "unfenced")
      expect(
        repositories.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(publication),
          bodyDigest: publicationBodyDigestV2(body),
          publisherUserId: "12345",
          publisherHost: repository.githubHost,
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
    if (boundary === "confirmed")
      expect(
        repositories.confirmPublicationPostV2({
          ...action,
          publicationTarget: "formal_review",
          review: { reviewId: 555, reviewHeadSha: headSha, reviewState: "APPROVED", submittedAt: requestEpoch },
        }),
      ).toBeTrue();
    if (boundary === "ambiguous" || boundary === "reconciling" || boundary === "absent")
      expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
    if (boundary !== "running" && boundary !== "base-existing" && boundary !== "base-absent") {
      // The worker that owned the claim is gone: its leases expire and recovery reclaims them.
      // The action lease expires first, while its native owner is still live.
      const expired = "2000-01-01T00:00:00.000Z";
      database.sqlite
        .query("UPDATE action_reservations SET lease_expires_at = ? WHERE lease_expires_at IS NOT NULL")
        .run(expired);
      database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run(expired, job.id);
      repositories.reconcileExpiredLeases();
    }
    if (boundary === "reconciling" || boundary === "absent") {
      let work = repositories.claimPublicationReconciliationWork(1)[0];
      if (!work) throw new Error("expected reconciliation work");
      if (boundary === "absent") {
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
          "inconclusive",
        );
        const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 901_000);
        try {
          work = repositories.claimPublicationReconciliationWork(1)[0];
        } finally {
          clock.mockRestore();
        }
        if (!work) throw new Error("expected repeated absence observation");
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
          "absent",
        );
      }
    }
    if (boundary === "unfenced") {
      // Slack already holds manual authority; assignment still requires promotion.
      expect(await ingress.reviews.dispatch(intent)).toBe(source === "slack" ? "live" : "accepted");
      expect(await ingress.reviews.dispatch(intent)).toBe("live");
      expect(
        database.sqlite.query("SELECT state, request_authority FROM review_jobs WHERE id = ?").get(job.id),
      ).toEqual({
        state: "QUEUED",
        request_authority: "manual",
      });
      return;
    }
    if (boundary === "base-existing" || boundary === "base-absent") resolvedBase = otherBase;
    const expectedActionState =
      boundary === "confirmed"
        ? "CONFIRMED"
        : boundary === "absent"
          ? "ABSENT"
          : boundary === "reconciling"
            ? "RECONCILING"
            : boundary === "ambiguous"
              ? "AMBIGUOUS"
              : "POST_FENCED";
    expect(
      database.sqlite
        .query("SELECT state, owner_job_id, owner_job_epoch FROM action_reservations WHERE id = ?")
        .get(action.actionId),
    ).toEqual({
      state: expectedActionState,
      owner_job_id: job.id,
      owner_job_epoch: job.evidenceEpoch,
    });
    if (boundary === "terminal" || boundary === "ambiguous" || boundary === "reconciling")
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "FAILED",
      });
    if (boundary === "base-existing" || boundary === "base-absent")
      expect(database.sqlite.query("SELECT id FROM review_jobs WHERE base_sha = ?").all(otherBase)).toHaveLength(
        boundary === "base-existing" ? 1 : 0,
      );
    const snapshot = () => ({
      receipts: database.sqlite.query("SELECT * FROM review_ingress").all(),
      jobs: database.sqlite.query("SELECT * FROM review_jobs").all(),
      runs: database.sqlite.query("SELECT * FROM review_runs").all(),
      actions: database.sqlite.query("SELECT * FROM action_reservations").all(),
      publications: database.sqlite.query("SELECT * FROM review_publication_intents").all(),
    });
    const before = snapshot();
    if (boundary === "confirmed" || boundary === "absent") {
      expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
      const after = snapshot();
      expect(after.actions).toEqual(before.actions);
      expect(after.publications).toEqual(before.publications);
      expect(after.runs).toEqual(before.runs);
      const successor = database.sqlite
        .query<{ state: string; request_authority: string; evidence_epoch: string }, [string]>(
          "SELECT state, request_authority, evidence_epoch FROM review_jobs WHERE id = ?",
        )
        .get(job.id);
      expect(successor).toMatchObject({ state: "QUEUED", request_authority: "manual" });
      expect(successor?.evidence_epoch).not.toBe(job.evidenceEpoch);
      expect(await ingress.reviews.dispatch(intent)).toBe("live");
      return;
    }
    const enqueue = repositories.enqueueReviewForPassedHead.bind(repositories);
    let returnedJob: ReturnType<typeof enqueue> = null;
    const spy = spyOn(repositories, "enqueueReviewForPassedHead").mockImplementation((...args) => {
      returnedJob = enqueue(...args);
      return returnedJob;
    });
    // The running owner of the requested head and base answers the request; otherwise the POST of the head that
    // is unresolved refuses it (also for a request at another base, which would otherwise supersede the owner).
    const answer = boundary === "running" ? "live" : "publication_unresolved";
    try {
      expect(await ingress.reviews.dispatch(intent)).toBe(answer);
      expect(returnedJob).toBeNull();
      expect(snapshot()).toEqual(before);
      description = createDescriptionObservationV1({ title: "Changed", body: "Changed body" });
      expect(await ingress.reviews.dispatch(intent)).toBe(answer);
      expect(returnedJob).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(snapshot()).toEqual(before);
    expect(database.sqlite.query("SELECT * FROM review_ingress WHERE source = 'manual'").all()).toEqual([]);
    expect(
      database.sqlite
        .query<{ observed_description_digest: string }, [string]>(
          "SELECT observed_description_digest FROM review_description_snapshots WHERE observed_description_digest = ?",
        )
        .get(description.observedDescriptionDigest),
    ).toEqual({ observed_description_digest: description.observedDescriptionDigest });
  } finally {
    database.close();
  }
});

test("manual admission rolls back dedupe when enqueue refuses or returns terminal work", async () => {
  for (const outcome of ["null", "CANCELLED", "FAILED", "COMPLETED"] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const configured = {
        ...repository,
        externalId: "acme/widget",
        reviewConfigId: "c".repeat(64),
        requirePassedCi: false,
      };
      repositories.upsertRepository(configured);
      const description = createDescriptionObservationV1({ title: "Manual refusal", body: "Exact description" });
      const identity = {
        headSha,
        baseSha: "b".repeat(40),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        intentProjection: description.projection,
      };
      const ingress = createReviewIngress(
        repositories,
        {
          resolvePullRequest: async () => identity,
          refreshCi: async () => ({
            ...identity,
            repositoryId: configured.id,
            pullRequestNumber: 7,
            reviewConfigId: configured.reviewConfigId,
            policyDigest: configured.policyDigest,
            status: "PASSED",
          }),
        } as never,
        repository.policyDigest,
      );
      const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "dashboard", ingress.targets);
      const enqueue = repositories.enqueueReviewForPassedHead.bind(repositories);
      repositories.enqueueReviewForPassedHead = (...args) => {
        const job = enqueue(...args);
        expect(job?.state).toBe("QUEUED");
        return outcome === "null" ? null : { ...job!, state: outcome };
      };
      expect(await ingress.reviews.dispatch(intent)).toBe("stale");
      expect(
        database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_ingress").get()?.count,
      ).toBe(0);
      expect(
        database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()?.count,
      ).toBe(0);
      repositories.enqueueReviewForPassedHead = enqueue;
      expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
      expect(await ingress.reviews.dispatch(intent)).toBe("live");
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected retry fixture claim");
      expect(repositories.cancelReviewJobById(job.id, "description_changed")).toBe("cancelled");
      const receiptBeforeRetry = database.sqlite.query("SELECT * FROM review_ingress").get();
      const jobsBeforeRetry = database.sqlite.query("SELECT * FROM review_jobs").all();
      repositories.enqueueReviewForPassedHead = (...args) => {
        const retried = enqueue(...args);
        expect(retried?.state).toBe("QUEUED");
        return outcome === "null" ? null : { ...retried!, state: outcome };
      };
      const changedPayload = { ...intent, actor: "another-operator" };
      expect(await ingress.reviews.dispatch(changedPayload)).toBe("stale");
      expect(database.sqlite.query("SELECT * FROM review_ingress").all()).toEqual([receiptBeforeRetry]);
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBeforeRetry);
      repositories.enqueueReviewForPassedHead = enqueue;
      expect(await ingress.reviews.dispatch(changedPayload)).toBe("accepted");
      expect(await ingress.reviews.dispatch(changedPayload)).toBe("live");
    } finally {
      database.close();
    }
  }
});

test("manual admission rejects incoherent refreshed head, base, description, or target", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      externalId: "acme/widget",
      reviewConfigId: "c".repeat(64),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    const description = createDescriptionObservationV1({ title: "Current", body: "Exact description" });
    const identity = {
      headSha,
      baseSha: "b".repeat(40),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    for (const mismatch of [
      { headSha: "e".repeat(40) },
      { baseSha: "e".repeat(40) },
      { observedDescriptionDigest: "e".repeat(64) },
      { repositoryId: "other" },
      { pullRequestNumber: 8 },
    ]) {
      const ingress = createReviewIngress(
        repositories,
        {
          resolvePullRequest: async () => identity,
          refreshCi: async () => ({
            ...identity,
            repositoryId: configured.id,
            pullRequestNumber: 7,
            reviewConfigId: configured.reviewConfigId,
            policyDigest: configured.policyDigest,
            status: "PASSED",
            ...mismatch,
          }),
        } as never,
        repository.policyDigest,
      );
      const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "dashboard", ingress.targets);
      expect(await ingress.reviews.dispatch(intent)).toBe("stale");
    }
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ci_snapshots").get()?.count,
    ).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()?.count).toBe(
      0,
    );
  } finally {
    database.close();
  }
});

test("manual admission rejects a head/base-only resolution", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      externalId: "acme/widget",
      reviewConfigId: "c".repeat(64),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    const ingress = createReviewIngress(
      repositories,
      {
        resolvePullRequest: async () => ({ headSha, baseSha: "b".repeat(40) }),
        refreshCi: async () => ({
          repositoryId: configured.id,
          pullRequestNumber: 4669,
          headSha,
          baseSha: "b".repeat(40),
          reviewConfigId: configured.reviewConfigId,
          policyDigest: configured.policyDigest,
          status: "PASSED",
        }),
        executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" }),
      } as never,
      repository.policyDigest,
    );
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/4669", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("stale");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

const baseSha = "b".repeat(40);

test("composed dashboard execution list uses actual runs and stops through job cancellation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repositorySettings, externalId: "acme/widget" };
    seedRepositories(repositories, [configured]);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, policyReviewConfigId(configured, "github.com")),
    );
    if (!queued) throw new Error("expected queued dashboard execution");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed dashboard execution");
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => undefined, remove: () => true };
    const ingress = {
      targets: durableGitHubTargets(repositories),
      reviews: new ReviewIngressDispatcher({
        repositories,
        resolver: { resolve: async () => undefined },
        queue: () => ({ outcome: "accepted" }),
      }),
    };
    const controls = createDashboardControls(repositories, repositoryLifecycle, ingress);
    const sessions = controls.sessions;
    if (sessions === undefined) throw new Error("dashboard session controls are missing");

    expect("cancel" in sessions).toBeFalse();
    const executions = async () => {
      const page = await sessions.history({ kind: "fresh", query: {} });
      if (page.kind !== "page") throw new Error("expected a fresh history page");
      return page.rows;
    };
    const running = await executions();
    expect(running).toEqual(repositories.dashboardReviewExecutions());
    expect(running).toMatchObject([{ jobId: claimed.id, attempt: 1, state: "RUNNING", cancellable: true }]);
    expect(JSON.stringify(running)).not.toContain(claimed.claimToken);
    expect(deferClaimedReview(repositories, claimed)).toBeTrue();
    const retried = repositories.claimNextReviewJob();
    if (!retried?.claimToken) throw new Error("expected retried dashboard execution");
    expect(await controls.cancel(claimed.id, 1)).toBe("terminal");
    expect(repositories.hasLiveReviewClaim(retried.id, retried.claimToken)).toBeTrue();
    expect(await controls.cancel(claimed.id, 2)).toBe("cancelled");
    // The durable cancellation revokes the claim, which stops the worker at its next heartbeat.
    expect(repositories.hasLiveReviewClaim(retried.id, retried.claimToken)).toBeFalse();
    expect(
      database.sqlite
        .query("SELECT state, outcome_code FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1")
        .get(claimed.id),
    ).toEqual({ state: "CANCELLED", outcome_code: "cancelled_by_dashboard" });
    const stoppedExecutions = await executions();
    expect(stoppedExecutions.find((row) => row.attempt === 2)).toMatchObject({
      jobId: claimed.id,
      state: "CANCELLED",
      cancellable: false,
    });
    expect(stoppedExecutions.find((row) => row.attempt === 1)).toMatchObject({
      jobId: claimed.id,
      state: "CANCELLED",
      cancellable: false,
    });
  } finally {
    database.close();
  }
});

test("composed dashboard queued cancellation cannot follow work into an execution or retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId!),
    )!;
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'manual' WHERE id = ?").run(job.id);
    const controls = createDashboardControls(
      repositories,
      { list: () => [], status: () => [], add: () => {}, remove: () => true },
      {
        targets: durableGitHubTargets(repositories),
        reviews: new ReviewIngressDispatcher({
          repositories,
          resolver: { resolve: async () => undefined },
          queue: () => ({ outcome: "accepted" }),
        }),
      },
    );
    const queued = controls.status().cards.find((row) => row.jobId === job.id)!.cancellation!;
    if (queued.kind !== "queued") throw new Error("expected queued cancellation identity");
    const handler = createDashboardHandler({ controls });
    const cancelQueued = (target: typeof queued) =>
      handler(
        new Request("http://localhost/dashboard/api/cancel-queued", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId: job.id, queuedAt: target.queuedAt, afterAttempt: target.afterAttempt }),
        }),
      );
    const first = repositories.claimNextReviewJob()!;
    expect((await cancelQueued(queued)).status).toBe(409);
    expect(repositories.hasLiveReviewClaim(first.id, first.claimToken!)).toBeTrue();
    expect(deferClaimedReview(repositories, first)).toBeTrue();
    expect((await cancelQueued(queued)).status).toBe(409);
    const next = controls.status().cards.find((row) => row.jobId === job.id)!.cancellation!;
    if (next.kind !== "queued") throw new Error("expected retried queue cancellation identity");
    expect(next.afterAttempt).toBe(1);
    expect((await cancelQueued(next)).status).toBe(200);
  } finally {
    database.close();
  }
});

test("composed dashboard job cancellation preserves the repository store receiver", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId!),
    );
    if (!job) throw new Error("expected dashboard cancellation job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed dashboard cancellation job");
    const controls = createDashboardControls(
      repositories,
      { list: () => [], status: () => [], add: () => {}, remove: () => true },
      {
        targets: durableGitHubTargets(repositories),
        reviews: new ReviewIngressDispatcher({
          repositories,
          resolver: { resolve: async () => undefined },
          queue: () => ({ outcome: "accepted" }),
        }),
      },
    );
    expect(await controls.cancel(claimed.id, 1)).toBe("cancelled");
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeFalse();
  } finally {
    database.close();
  }
});

test("dashboard retry without an operator retry adapter leaves failures terminal", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      4720,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId!),
    );
    if (!queued) throw new Error("expected retry fixture job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected retry fixture claim");
    repositories.failReviewJob(
      claimed.id,
      claimed.claimToken,
      "controller synthesis failed: transient provider response",
    );
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => undefined, remove: () => true };
    const ingress = {
      targets: durableGitHubTargets(repositories),
      reviews: new ReviewIngressDispatcher({
        repositories,
        resolver: { resolve: async () => undefined },
        queue: () => ({ outcome: "accepted" }),
      }),
    };
    const controls = createDashboardControls(repositories, repositoryLifecycle, ingress);
    expect(await controls.retry!(claimed.id)).toBe("terminal");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id),
    ).toEqual({ state: "FAILED" });
  } finally {
    database.close();
  }
});

test("with no saved target the daemon runs at most three reviews concurrently and starts queued work as a worker frees", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    for (const pullRequestNumber of [7, 8, 9, 10]) {
      repositories.recordCiAndEnqueue(
        repository.id,
        pullRequestNumber,
        `${pullRequestNumber}`.repeat(40),
        "PASSED",
        undefined,
        reviewJobIdentity(baseSha, repository.reviewConfigId),
      );
    }
    const started: number[] = [];
    const releases = new Map<number, () => void>();
    const waitForStarts = async (count: number): Promise<void> => {
      for (let attempt = 0; attempt < 50 && started.length < count; attempt += 1) await Bun.sleep(2);
      expect(started).toHaveLength(count);
    };
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async (job) => {
        started.push(job.pullRequestNumber);
        await new Promise<void>((resolve) => releases.set(job.pullRequestNumber, resolve));
        return { verdict: "APPROVED", detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await waitForStarts(3);
    expect(new Set(started).size).toBe(3);
    releases.get(started[0]!)!();
    await waitForStarts(4);
    expect(new Set(started).size).toBe(4);
    for (const release of releases.values()) release();
    await stop();
  } finally {
    database.close();
  }
});

const reviewIdentity = reviewJobIdentity(baseSha, repository.reviewConfigId);
const dispatchPassedReview = (repositories: Repositories) =>
  createProductionPassedReviewDispatcher(repositories, repository.policyDigest);

test("stale negative CI evidence cannot insert a description or alter a current-policy running job", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const captured = { ...repository, reviewConfigId: "a".repeat(64), policyDigest: "1".repeat(64) };
    const current = { ...captured, reviewConfigId: "b".repeat(64), policyDigest: "2".repeat(64) };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(captured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: captured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    repositories.upsertRepository(current);
    const currentDescription = createDescriptionObservationV1({ title: "Current", body: "Current policy" });
    const currentJob = repositories.recordCiAndEnqueue(captured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: current.reviewConfigId,
      policyDigest: current.policyDigest,
      requestEpoch,
      observedDescriptionDigest: currentDescription.observedDescriptionDigest,
      projectionDigest: currentDescription.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!currentJob) throw new Error("expected a current-policy job");
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: currentJob.id, state: "RUNNING" });
    const currentJobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(currentJob.id);
    const staleDescription = createDescriptionObservationV1({ title: "Stale", body: "Captured policy A" });
    const staleObservation = {
      repositoryId: captured.id,
      pullRequestNumber: 7,
      headSha,
      status: "FAILED" as const,
      running: true,
      sourceUrl: "https://ci.example/stale-run",
      baseSha,
      reviewConfigId: captured.reviewConfigId,
      policyDigest: captured.policyDigest,
      reviewRequestAt: requestEpoch,
      ciFingerprint: "e".repeat(64),
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: captured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: staleDescription.observedDescriptionDigest,
      }),
      observedDescriptionDigest: staleDescription.observedDescriptionDigest,
      projectionDigest: staleDescription.projection.projectionDigest,
      intentProjection: staleDescription.projection,
    };

    expect(processCiObservation(repositories, staleObservation).job).toBeNull();
    expect(
      database.sqlite
        .query(
          "SELECT status, running, source_url, authorization_fingerprint, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    ).toEqual({
      status: "FAILED",
      running: 1,
      source_url: "https://ci.example/stale-run",
      authorization_fingerprint: "e".repeat(64),
      review_config_id: captured.reviewConfigId,
      policy_digest: captured.policyDigest,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(currentJob.id)).toEqual(
      currentJobBefore,
    );
  } finally {
    database.close();
  }
});

test("CI policy digests remain opaque while base and review-config identities stay validated", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const opaquePolicyDigest = "controller-policy:release/v2";
    // Repository digests are hash-constrained; this observation-only fixture intentionally leaves it unbound.
    const configured = { ...repositorySettings, reviewConfigId: repository.reviewConfigId };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const description = createDescriptionObservationV1({ title: "Opaque", body: "Policy digest" });
    const observation = {
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      baseSha,
      reviewConfigId: configured.reviewConfigId,
      policyDigest: opaquePolicyDigest,
      reviewRequestAt: requestEpoch,
      ciFingerprint: "e".repeat(64),
      ...ciProof("SUCCESS", "SATISFIED"),
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    expect(processCiObservation(repositories, observation).job).toMatchObject({
      state: "QUEUED",
      policyDigest: opaquePolicyDigest,
    });

    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-25T00:00:00.000Z",
    });
    expect(
      () =>
        processCiObservation(repositories, {
          repositoryId: configured.id,
          pullRequestNumber: 8,
          headSha,
          status: "PASSED",
          baseSha: "invalid-base",
          reviewConfigId: "invalid-config",
        }).job,
    ).toThrow(TypeError);
    expect(
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ci_snapshots WHERE pull_request_number = 8")
        .get(),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("periodic CI policy rotation at the storage boundary does not abort a fresh claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const captured = {
      ...repository,
      reviewConfigId: "a".repeat(64),
      policyDigest: "1".repeat(64),
      requirePassedCi: true,
    };
    const current = { ...captured, reviewConfigId: "b".repeat(64), policyDigest: "2".repeat(64) };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(captured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    const currentDescription = createDescriptionObservationV1({ title: "Current", body: "Current policy" });
    const staleDescription = createDescriptionObservationV1({ title: "Stale", body: "Captured policy A" });
    let currentJobId: string | undefined;
    const recordCiObservation = repositories.recordCiObservationWithAuthority.bind(repositories);
    let rotated = false;
    repositories.recordCiObservationWithAuthority = (input) => {
      if (!rotated) {
        rotated = true;
        repositories.upsertRepository(current);
        const currentJob = repositories.recordCiAndEnqueue(current.id, 7, headSha, "PASSED", undefined, {
          baseSha,
          reviewConfigId: current.reviewConfigId,
          policyDigest: current.policyDigest,
          requestEpoch,
          observedDescriptionDigest: currentDescription.observedDescriptionDigest,
          projectionDigest: currentDescription.projection.projectionDigest,
          ...ciProof("SUCCESS", "SATISFIED"),
        });
        if (!currentJob) throw new Error("expected a current-policy job");
        currentJobId = currentJob.id;
        expect(repositories.claimNextReviewJob()).toMatchObject({ id: currentJob.id, state: "RUNNING" });
      }
      return recordCiObservation(input);
    };
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: captured.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
          reviewRequestAt: requestEpoch,
        },
      ],
      refreshCi: async () => ({
        repositoryId: captured.id,
        pullRequestNumber: 7,
        headSha,
        status: "FAILED" as const,
        running: true,
        sourceUrl: "https://ci.example/stale-failure",
        baseSha,
        reviewConfigId: captured.reviewConfigId,
        policyDigest: captured.policyDigest,
        reviewRequestAt: requestEpoch,
        ciFingerprint: "e".repeat(64),
        snapshotKey: makeDescriptionSnapshotKey({
          repositoryId: captured.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          observedDescriptionDigest: staleDescription.observedDescriptionDigest,
        }),
        observedDescriptionDigest: staleDescription.observedDescriptionDigest,
        projectionDigest: staleDescription.projection.projectionDigest,
        intentProjection: staleDescription.projection,
      }),
      reconciliationIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    if (!currentJobId) throw new Error("the periodic observation did not cross the storage boundary");
    expect(
      database.sqlite
        .query("SELECT status, running, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({
      status: "FAILED",
      running: 1,
      review_config_id: captured.reviewConfigId,
      policy_digest: captured.policyDigest,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .query<{ state: string; policy_digest: string }, [string]>(
          "SELECT state, policy_digest FROM review_jobs WHERE id = ?",
        )
        .get(currentJobId),
    ).toEqual({ state: "RUNNING", policy_digest: current.policyDigest });
  } finally {
    database.close();
  }
});

test("atomic CI admission rejects a descriptor outside its observed identity without writes", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, policyDigest: "1".repeat(64) };
    repositories.upsertRepository(configured);
    const description = createDescriptionObservationV1({ title: "Current", body: "Exact CI source" });
    const snapshot = {
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    };
    const input = {
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      identity: {
        baseSha,
        reviewConfigId: configured.reviewConfigId,
        policyDigest: configured.policyDigest,
        observedDescriptionDigest: snapshot.observedDescriptionDigest,
        projectionDigest: snapshot.projectionDigest,
      },
      observationPolicy: configured,
    };
    for (const mismatch of [
      { repositoryId: "another-repository" },
      { pullRequestNumber: 8 },
      { headSha: "f".repeat(40) },
      { baseSha: "f".repeat(40) },
      { observedDescriptionDigest: "f".repeat(64) },
      { projectionDigest: "f".repeat(64) },
    ]) {
      expect(() =>
        repositories.recordCiObservationWithAuthority({
          ...input,
          descriptionSnapshot: { ...snapshot, ...mismatch },
        }),
      ).toThrow(TypeError);
    }
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_description_snapshots").get()).toEqual({
      count: 0,
    });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("a passing or failed CI change on a claimed head neither rewrites nor aborts the claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = {
      ...repository,
      requirePassedCi: true,
      requiredCiChecks: ["build"],
      policyDigest: "1".repeat(64),
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const description = createDescriptionObservationV1({ title: "Current", body: "Current policy" });
    const checksA = ciRollupChecks("SUCCESS", [{ name: "build", state: "SUCCESS", bucket: "pass" }]);
    const checksB = ciRollupChecks("SUCCESS", [...checksA, { name: "lint", state: "SUCCESS", bucket: "pass" }]);
    const checksFailed = ciRollupChecks("FAILURE", [{ name: "build", state: "FAILURE", bucket: "fail" }, checksB[1]!]);
    const fingerprintA = ciAuthorizationFingerprint(configured, headSha, baseSha, checksA);
    const fingerprintB = ciAuthorizationFingerprint(configured, headSha, baseSha, checksB);
    expect(fingerprintB).not.toBe(fingerprintA);
    const observation: CiObservation = {
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      baseSha,
      reviewConfigId: configured.reviewConfigId,
      policyDigest: configured.policyDigest,
      reviewRequestAt: requestEpoch,
      ciFingerprint: fingerprintA,
      ciEvaluatorVersion: 1 as const,
      rollupState: "SUCCESS",
      ciPolicyResult: "SATISFIED",
      ciEvidence: checksA,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    const { job } = processCiObservation(repositories, observation);
    if (!job) throw new Error("expected a current-policy job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch) throw new Error("expected a sealed running review claim");
    await createProductionPassedReviewDispatcher(
      repositories,
      configured.policyDigest,
    )({
      ...observation,
      ciFingerprint: fingerprintB,
      ciEvidence: checksB,
    });
    expect(
      database.sqlite
        .query(`SELECT jobs.ci_fingerprint AS job_fingerprint, runs.ci_fingerprint AS run_fingerprint,
          jobs.claim_token, jobs.evidence_epoch AS job_epoch, runs.evidence_epoch AS run_epoch
          FROM review_jobs jobs JOIN review_runs runs ON runs.id = jobs.claim_token AND runs.job_id = jobs.id
          WHERE jobs.id = ?`)
        .get(claimed.id),
    ).toEqual({
      job_fingerprint: fingerprintA,
      run_fingerprint: fingerprintA,
      claim_token: claimed.claimToken,
      job_epoch: claimed.evidenceEpoch,
      run_epoch: claimed.evidenceEpoch,
    });
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
          reviewRequestAt: requestEpoch,
        },
      ],
      refreshCi: async () => ({
        ...observation,
        status: "FAILED" as const,
        running: false,
        ciFingerprint: ciAuthorizationFingerprint(configured, headSha, baseSha, checksFailed),
        ciEvaluatorVersion: 1 as const,
        rollupState: "FAILURE",
        ciPolicyResult: "UNSATISFIED",
        ciEvidence: checksFailed,
      }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    // The claimed review keeps the CI authorization it was claimed under.
    expect(
      database.sqlite.query("SELECT state, claim_token, ci_fingerprint FROM review_jobs WHERE id = ?").get(claimed.id),
    ).toEqual({
      state: "RUNNING",
      claim_token: claimed.claimToken,
      ci_fingerprint: fingerprintA,
    });
    expect(
      database.sqlite
        .query(
          "SELECT state, evidence_epoch, request_epoch, ci_fingerprint FROM review_runs WHERE id = ? AND job_id = ?",
        )
        .get(claimed.claimToken, claimed.id),
    ).toEqual({
      state: "RUNNING",
      evidence_epoch: claimed.evidenceEpoch,
      request_epoch: requestEpoch,
      ci_fingerprint: fingerprintA,
    });
  } finally {
    database.close();
  }
});

test("PR webhook CI policy rotation at the storage boundary does not abort a fresh claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const captured = {
      ...repository,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      useWebhook: true,
      requirePassedCi: true,
      reviewConfigId: "a".repeat(64),
      policyDigest: "1".repeat(64),
    };
    const current = { ...captured, reviewConfigId: "b".repeat(64), policyDigest: "2".repeat(64) };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(captured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: captured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const currentDescription = createDescriptionObservationV1({ title: "Current", body: "Current policy" });
    const staleDescription = createDescriptionObservationV1({ title: "Stale", body: "Captured policy A" });
    let currentJobId: string | undefined;
    const recordCiObservation = repositories.recordCiObservationWithAuthority.bind(repositories);
    let rotated = false;
    repositories.recordCiObservationWithAuthority = (input) => {
      if (!rotated) {
        rotated = true;
        repositories.upsertRepository(current);
        const currentJob = repositories.recordCiAndEnqueue(captured.id, 7, headSha, "PASSED", undefined, {
          baseSha,
          reviewConfigId: current.reviewConfigId,
          policyDigest: current.policyDigest,
          requestEpoch,
          observedDescriptionDigest: currentDescription.observedDescriptionDigest,
          projectionDigest: currentDescription.projection.projectionDigest,
          ...ciProof("SUCCESS", "SATISFIED"),
        });
        if (!currentJob) throw new Error("expected a current-policy job");
        currentJobId = currentJob.id;
        expect(repositories.claimNextReviewJob()).toMatchObject({ id: currentJob.id, state: "RUNNING" });
      }
      return recordCiObservation(input);
    };
    const webhook = {
      deliveryId: "policy-rotation-before-ci-authority",
      event: "pull_request" as const,
      payload: {
        action: "synchronize",
        number: 7,
        repository: { full_name: captured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
      },
    };

    await dispatchDaemonWebhook(
      repositories,
      {
        automaticReviewEligibility: async () => ({
          requested: true,
          requestEpoch: "2026-08-25T00:00:00.000Z",
          requestAuthority: "assignment" as const,
        }),
        refreshCi: async () => ({
          repositoryId: captured.id,
          pullRequestNumber: 7,
          headSha,
          status: "FAILED" as const,
          running: true,
          sourceUrl: "https://ci.example/stale-webhook-failure",
          baseSha,
          reviewConfigId: captured.reviewConfigId,
          policyDigest: captured.policyDigest,
          reviewRequestAt: requestEpoch,
          ciFingerprint: "e".repeat(64),
          snapshotKey: makeDescriptionSnapshotKey({
            repositoryId: captured.id,
            pullRequestNumber: 7,
            headSha,
            baseSha,
            observedDescriptionDigest: staleDescription.observedDescriptionDigest,
          }),
          observedDescriptionDigest: staleDescription.observedDescriptionDigest,
          projectionDigest: staleDescription.projection.projectionDigest,
          intentProjection: staleDescription.projection,
        }),
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );

    if (!currentJobId) throw new Error("the PR webhook observation did not cross the storage boundary");
    expect(
      database.sqlite
        .query("SELECT status, running, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({
      status: "FAILED",
      running: 1,
      review_config_id: captured.reviewConfigId,
      policy_digest: captured.policyDigest,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite.query("SELECT state, policy_digest FROM review_jobs WHERE id = ?").get(currentJobId),
    ).toEqual({
      state: "RUNNING",
      policy_digest: current.policyDigest,
    });
  } finally {
    database.close();
  }
});

test("stale PASSED callback retains captured provenance without admitting stale description identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const captured = { ...repository, reviewConfigId: "a".repeat(64), policyDigest: "1".repeat(64) };
    const current = { ...captured, reviewConfigId: "b".repeat(64), policyDigest: "2".repeat(64) };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(current);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: current.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const currentDescription = createDescriptionObservationV1({ title: "Current", body: "Current policy" });
    const currentJob = repositories.recordCiAndEnqueue(current.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: current.reviewConfigId,
      policyDigest: current.policyDigest,
      requestEpoch,
      observedDescriptionDigest: currentDescription.observedDescriptionDigest,
      projectionDigest: currentDescription.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!currentJob) throw new Error("expected a current-policy job");
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: currentJob.id, state: "RUNNING" });
    const currentJobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(currentJob.id);
    const staleDescription = createDescriptionObservationV1({ title: "Stale pass", body: "Captured policy A" });
    const observation = {
      repositoryId: captured.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      running: true,
      sourceUrl: "https://ci.example/stale-pass",
      baseSha,
      reviewConfigId: captured.reviewConfigId,
      policyDigest: captured.policyDigest,
      reviewRequestAt: requestEpoch,
      ciFingerprint: "f".repeat(64),
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: captured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: staleDescription.observedDescriptionDigest,
      }),
      observedDescriptionDigest: staleDescription.observedDescriptionDigest,
      projectionDigest: staleDescription.projection.projectionDigest,
      intentProjection: staleDescription.projection,
    };

    await createProductionPassedReviewDispatcher(
      repositories,
      current.policyDigest,
    )({
      ...observation,
      reviewConfigId: current.reviewConfigId,
    });
    expect(
      database.sqlite
        .query("SELECT status, running, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({
      status: "PASSED",
      running: 1,
      review_config_id: current.reviewConfigId,
      policy_digest: captured.policyDigest,
    });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(currentJob.id)).toEqual(
      currentJobBefore,
    );
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    await createProductionPassedReviewDispatcher(repositories, captured.policyDigest)(observation);

    expect(
      database.sqlite
        .query(
          "SELECT status, running, source_url, authorization_fingerprint, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    ).toEqual({
      status: "PASSED",
      running: 1,
      source_url: "https://ci.example/stale-pass",
      authorization_fingerprint: "f".repeat(64),
      review_config_id: captured.reviewConfigId,
      policy_digest: captured.policyDigest,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(currentJob.id)).toEqual(
      currentJobBefore,
    );
  } finally {
    database.close();
  }
});

test("edited webhook with an obsolete same-config digest records evidence without cancelling current work", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const captured = {
      ...repository,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      useWebhook: true,
      requirePassedCi: true,
      policyDigest: "3".repeat(64),
    };
    const current = { ...captured, policyDigest: "4".repeat(64) };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(captured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: captured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const staleDescription = createDescriptionObservationV1({ title: "Edited", body: "Old policy digest" });
    const currentDescription = createDescriptionObservationV1({ title: "Current", body: "New policy digest" });
    const webhook = {
      deliveryId: "edited-old-policy-digest",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: captured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
        sender: { login: "owner" },
      },
    };
    let currentJobId: string | undefined;
    let requestReads = 0;
    // The policy moves while the edit's request is checked, before the webhook
    // captures the observation cursor; the work it admits must survive the stale policy.
    const changePolicy = () => {
      repositories.upsertRepository(current);
      const currentJob = repositories.recordCiAndEnqueue(current.id, 7, headSha, "PASSED", undefined, {
        baseSha,
        reviewConfigId: current.reviewConfigId!,
        policyDigest: current.policyDigest,
        requestEpoch,
        observedDescriptionDigest: currentDescription.observedDescriptionDigest,
        projectionDigest: currentDescription.projection.projectionDigest,
        ...ciProof("SUCCESS", "SATISFIED"),
      });
      if (!currentJob) throw new Error("expected a current-policy job");
      currentJobId = currentJob.id;
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: currentJob.id, state: "RUNNING" });
    };

    await dispatchDaemonWebhook(
      repositories,
      {
        automaticReviewEligibility: async () => {
          if (++requestReads === 1) changePolicy();
          return { requested: true, requestEpoch, requestAuthority: "assignment" as const };
        },
        refreshCi: async () => {
          return {
            repositoryId: captured.id,
            pullRequestNumber: 7,
            headSha,
            baseSha,
            reviewConfigId: captured.reviewConfigId,
            policyDigest: captured.policyDigest,
            status: "PASSED" as const,
            running: true,
            sourceUrl: "https://ci.example/old-policy-edit",
            ciApprovalWaiting: true as const,
            ciFingerprint: "f".repeat(64),
            ...ciProof("SUCCESS", "SATISFIED"),
            observedDescriptionDigest: staleDescription.observedDescriptionDigest,
            projectionDigest: staleDescription.projection.projectionDigest,
            intentProjection: staleDescription.projection,
          };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );

    if (!currentJobId) throw new Error("the edit callback did not reach current-job reconciliation");
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .query(
          "SELECT status, running, source_url, ci_approval_waiting, authorization_fingerprint, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    ).toEqual({
      status: "PASSED",
      running: 1,
      source_url: "https://ci.example/old-policy-edit",
      ci_approval_waiting: 1,
      authorization_fingerprint: "f".repeat(64),
      review_config_id: captured.reviewConfigId,
      policy_digest: captured.policyDigest,
    });
    expect(
      database.sqlite
        .query("SELECT state, policy_digest, observed_description_digest FROM review_jobs ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({
      state: "RUNNING",
      policy_digest: current.policyDigest,
      observed_description_digest: currentDescription.observedDescriptionDigest,
    });
  } finally {
    database.close();
  }
});

test("edited webhook preserves missing source policy fields and cannot cancel current-policy work", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const captured = {
      ...repository,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      useWebhook: true,
      requirePassedCi: true,
      reviewConfigId: "a".repeat(64),
      policyDigest: "1".repeat(64),
    };
    const current = { ...captured, reviewConfigId: "b".repeat(64), policyDigest: "2".repeat(64) };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(current);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: captured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const currentDescription = createDescriptionObservationV1({ title: "Current", body: "Current policy" });
    const staleDescription = createDescriptionObservationV1({ title: "Stale edit", body: "Unattributed source" });
    const currentJob = repositories.recordCiAndEnqueue(captured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: current.reviewConfigId,
      policyDigest: current.policyDigest,
      requestEpoch,
      observedDescriptionDigest: currentDescription.observedDescriptionDigest,
      projectionDigest: currentDescription.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!currentJob) throw new Error("expected a current-policy job");
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: currentJob.id, state: "RUNNING" });
    let refreshCount = 0;
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: captured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
        sender: { login: "owner" },
      },
    });
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch,
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => {
        refreshCount += 1;
        return {
          repositoryId: captured.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          status: "PASSED" as const,
          running: true,
          sourceUrl: `https://ci.example/unattributed-edit-${refreshCount}`,
          ...(refreshCount === 1 ? {} : { policyDigest: "3".repeat(64) }),
          ciFingerprint: "f".repeat(64),
          observedDescriptionDigest: staleDescription.observedDescriptionDigest,
          projectionDigest: staleDescription.projection.projectionDigest,
          intentProjection: staleDescription.projection,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };

    await dispatchDaemonWebhook(repositories, runtime, webhook("missing-source-policy"));
    await dispatchDaemonWebhook(repositories, runtime, webhook("missing-config-old-digest"));

    expect(refreshCount).toBe(2);
    expect(
      database.sqlite
        .query("SELECT review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 2")
        .all(),
    ).toEqual([
      { review_config_id: null, policy_digest: "3".repeat(64) },
      { review_config_id: null, policy_digest: null },
    ]);
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE observed_description_digest = ?")
        .get(staleDescription.observedDescriptionDigest),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite.query("SELECT state, policy_digest FROM review_jobs WHERE id = ?").get(currentJob.id),
    ).toEqual({
      state: "RUNNING",
      policy_digest: current.policyDigest,
    });
  } finally {
    database.close();
  }
});

test("webhook events are ignored for the default polling-only repository", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    let refreshes = 0;
    await dispatchDaemonWebhook(
      repositories,
      {
        refreshCi: async () => {
          refreshes += 1;
          return {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
            status: "PASSED" as const,
          };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      {
        deliveryId: "polling-only",
        event: "pull_request",
        payload: {
          repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    expect(refreshes).toBe(0);
    expect(repositories.listPendingCiObservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("verified pull-request webhook refreshes CI and creates one durable review job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const refreshCalls: unknown[] = [];
    const runtime = {
      refreshCi: async (...args: unknown[]) => {
        refreshCalls.push(args);
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED" as const,
          ...reviewIdentity,
        };
      },
      // As in production, the live assignment check is what records the
      // request projection; passed CI alone never admits a review.
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = {
      deliveryId: "delivery-1",
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await dispatchDaemonWebhook(repositories, runtime, webhook, dispatchPassedReview(repositories));
    await dispatchDaemonWebhook(repositories, runtime, webhook, dispatchPassedReview(repositories));

    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]).toMatchObject([
      { id: repository.id, reviewConfigId: repository.reviewConfigId },
      7,
      headSha,
      false,
      // The display lifetime of the default cadence; the read is otherwise fresh.
      { waitingMergeabilityLifetimeMs: 120_000 },
    ]);
    const job = repositories.claimNextReviewJob();
    expect(job).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha, state: "RUNNING" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

for (const scenario of ["unchanged", "changed authority", "display store failure", "superseded CI state"] as const) {
  test(`waiting mergeability edited webhook retains original evidence after ${scenario} CI reconciliation`, async () => {
    const database = new ParangDatabase(":memory:");
    let restoreCommit = () => {};
    try {
      const settings = { ...repositorySettings, externalId: "acme/widget", useWebhook: true, requirePassedCi: true };
      const configured = {
        ...settings,
        githubHost: "github.com",
        reviewConfigId: policyReviewConfigId(settings, "github.com"),
        policyDigest: gjcReviewPolicyDigest(),
      };
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository(configured);
      const epoch = "2026-08-25T00:00:00.000Z";
      const before = createDescriptionObservationV1({ title: "Title", body: "Original description" });
      const refreshedDescription =
        scenario === "changed authority"
          ? createDescriptionObservationV1({ title: "Title", body: "Edited authenticated description" })
          : before;
      repositories.upsertReviewRequest({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: epoch,
        requestEpoch: epoch,
        requestAuthority: "assignment",
      });
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: before.observedDescriptionDigest,
        projectionDigest: before.projection.projectionDigest,
        projection: before.projection,
      });
      const fingerprint = "f".repeat(64);
      const identity = {
        baseSha,
        reviewConfigId: configured.reviewConfigId,
        policyDigest: configured.policyDigest,
        requestEpoch: epoch,
        ciFingerprint: fingerprint,
        observedDescriptionDigest: before.observedDescriptionDigest,
        projectionDigest: before.projection.projectionDigest,
        ...ciProof("SUCCESS", "SATISFIED"),
      };
      const queued = repositories.recordCiAndEnqueue(
        configured.id,
        7,
        headSha,
        "PASSED",
        undefined,
        identity,
        false,
        false,
        0,
        fingerprint,
        identity,
        "assignment",
      );
      if (!queued || queued.state !== "QUEUED") throw new Error("expected genuine automatic queued edit fixture");
      const original = repositories.captureWaitingMergeabilityAuthority(configured.id, 7, headSha);
      if (!original || original.baseSha !== baseSha) throw new Error("expected original job-backed display authority");
      const commit = spyOn(repositories, "commitWaitingMergeabilityIfCurrent");
      restoreCommit = () => commit.mockRestore();
      if (scenario === "display store failure")
        commit.mockImplementation(() => {
          throw new Error("display store unavailable");
        });
      const observedAt = new Date().toISOString();
      let refreshed: CiObservation | undefined;
      const processed = spyOn(repositories, "markWebhookProcessed");
      const restoreDisplayCommit = restoreCommit;
      restoreCommit = () => {
        processed.mockRestore();
        restoreDisplayCommit();
      };
      await dispatchDaemonWebhook(
        repositories,
        {
          automaticReviewEligibility: async () => ({
            requested: true,
            requestEpoch: epoch,
            requestAuthority: "assignment",
          }),
          refreshCi: async () => {
            refreshed = {
              repositoryId: configured.id,
              pullRequestNumber: 7,
              headSha,
              baseSha,
              reviewConfigId: configured.reviewConfigId,
              policyDigest: configured.policyDigest,
              status: "PENDING",
              running: false,
              requestEpoch: epoch,
              requestAuthority: "assignment",
              ciSnapshotCursor: repositories.captureCiObservationCursor(configured.id, 7),
              ciFingerprint: fingerprint,
              observedDescriptionDigest: refreshedDescription.observedDescriptionDigest,
              projectionDigest: refreshedDescription.projection.projectionDigest,
              intentProjection: refreshedDescription.projection,
              waitingMergeability: {
                authority: original,
                observation: { headSha, baseSha, mergeability: "CONFLICTING", observedAt },
              },
            };
            // Another read of the pull request is stored while this one is still in flight.
            if (scenario === "superseded CI state")
              repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED");
            return refreshed;
          },
          executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
        },
        {
          deliveryId: `waiting-edited-${scenario}`,
          event: "pull_request",
          payload: {
            action: "edited",
            number: 7,
            repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
            pull_request: {
              number: 7,
              head: { sha: headSha },
              base: { sha: baseSha },
              title: "ignored webhook title",
              body: "ignored webhook body",
            },
            sender: { login: "owner" },
          },
        },
      );
      const refreshedDisplay = refreshed?.waitingMergeability?.observation;
      if (!refreshedDisplay) throw new Error("expected original refreshed display observation");
      if (scenario === "superseded CI state") {
        // The read's CI state was dropped as stale, so its conflict is not kept next to the
        // CI state of the other read.
        expect(commit).toHaveBeenCalledTimes(0);
        expect(database.sqlite.query("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get()).toEqual({
          status: "FAILED",
        });
      } else {
        expect(commit).toHaveBeenCalledTimes(1);
        expect(commit.mock.calls[0]![0]).toBe(original);
        expect(commit.mock.calls[0]![1]).toBe(refreshedDisplay);
        expect(database.sqlite.query("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get()).toEqual({
          status: "PENDING",
        });
      }
      expect(processed).toHaveBeenCalledTimes(1);
      expect(processed.mock.calls[0]![0]).toBe(`waiting-edited-${scenario}`);
      const display = database.sqlite
        .query<{ mergeability: string | null }, []>(
          "SELECT mergeability FROM pull_request_mergeability_display_v1 WHERE pull_request_number = 7",
        )
        .get();
      expect(display?.mergeability ?? null).toBe(scenario === "unchanged" ? "CONFLICTING" : null);
      if (scenario === "changed authority") {
        expect(commit.mock.results[0]?.value).toBe("stale");
        expect(repositories.getActiveReviewJobForHead(configured.id, 7, headSha)).toBeUndefined();
        expect(
          database.sqlite
            .query("SELECT state, completion_code, observed_description_digest FROM review_jobs WHERE id = ?")
            .get(queued.id),
        ).toEqual({
          state: "CANCELLED",
          completion_code: "description_changed",
          observed_description_digest: before.observedDescriptionDigest,
        });
      }
    } finally {
      restoreCommit();
      database.close();
    }
  });
}

test("edited lifecycle ignores generic ingress and is idempotent for unchanged description identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const settings = { ...repositorySettings, externalId: "acme/widget", useWebhook: true };
    const configured = {
      ...settings,
      reviewConfigId: policyReviewConfigId(settings, "github.com"),
      policyDigest: repository.policyDigest,
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const observation = createDescriptionObservationV1({ title: "Title", body: "Body" });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-25T00:00:00.000Z",
    });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!initial) throw new Error("expected initial automatic job");
    const webhook = {
      deliveryId: "edited-unchanged",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: {
          number: 7,
          html_url: "https://github.com/acme/widget/pull/7",
          head: { sha: headSha },
          base: { sha: baseSha },
          title: "webhook title must not be used",
          body: "webhook body must not be used",
        },
        sender: { login: "owner" },
      },
    };
    expect(githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories))).toBeUndefined();
    let refreshes = 0;
    await dispatchDaemonWebhook(
      repositories,
      {
        automaticReviewEligibility: async () => ({
          requested: true,
          requestEpoch: "2026-08-25T00:00:00.000Z",
          requestAuthority: "assignment" as const,
        }),
        refreshCi: async () => {
          refreshes += 1;
          return {
            repositoryId: configured.id,
            pullRequestNumber: 7,
            headSha,
            baseSha,
            reviewConfigId: configured.reviewConfigId,
            policyDigest: configured.policyDigest,
            status: "PASSED" as const,
            observedDescriptionDigest: observation.observedDescriptionDigest,
            projectionDigest: observation.projection.projectionDigest,
            intentProjection: observation.projection,
            ...ciProof("SUCCESS", "SATISFIED"),
          };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );
    expect(refreshes).toBe(1);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(
      database.sqlite
        .query<{ state: string; observed_description_digest: string | null }, [string]>(
          "SELECT state, observed_description_digest FROM review_jobs WHERE id = ?",
        )
        .get(initial.id),
    ).toEqual({ state: "QUEUED", observed_description_digest: observation.observedDescriptionDigest });
  } finally {
    database.close();
  }
});

test("edited lifecycle supersedes changed automatic identity once and leaves manual work untouched", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = {
      ...repository,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      useWebhook: true,
      policyDigest: "f".repeat(64),
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: "First" });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: "Second" });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-25T00:00:00.000Z",
    });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!initial) throw new Error("expected initial automatic job");
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
        sender: { login: "owner" },
      },
    });
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => ({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        reviewConfigId: configured.reviewConfigId,
        policyDigest: configured.policyDigest,
        displayCiObservedAt: new Date().toISOString(),
        status: "PASSED" as const,
        observedDescriptionDigest: secondObservation.observedDescriptionDigest,
        projectionDigest: secondObservation.projection.projectionDigest,
        intentProjection: secondObservation.projection,
        ...ciProof("SUCCESS", "SATISFIED"),
      }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    expect(githubWebhookReviewIntent(webhook("edited-changed"), durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(repositories, runtime, webhook("edited-changed"));
    await dispatchDaemonWebhook(repositories, runtime, webhook("edited-duplicate"));
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(
      database.sqlite
        .query<{ state: string; request_authority: string; observed_description_digest: string | null }, [string]>(
          "SELECT state, request_authority, observed_description_digest FROM review_jobs WHERE id = ?",
        )
        .get(initial.id),
    ).toEqual({
      state: "QUEUED",
      request_authority: "assignment",
      observed_description_digest: secondObservation.observedDescriptionDigest,
    });
    expect(
      database.sqlite
        .query<{ state: string; request_authority: string; observed_description_digest: string | null }, []>(
          "SELECT state, request_authority, observed_description_digest FROM review_jobs ORDER BY requested_at DESC LIMIT 1",
        )
        .get(),
    ).toEqual({
      state: "QUEUED",
      request_authority: "assignment",
      observed_description_digest: secondObservation.observedDescriptionDigest,
    });
    expect(
      database.sqlite
        .query<{ review_config_id: string; policy_digest: string }, []>(
          "SELECT review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ review_config_id: configured.reviewConfigId!, policy_digest: configured.policyDigest });
    expect(
      database.sqlite
        .query<{ policy_digest: string }, [string]>("SELECT policy_digest FROM review_jobs WHERE id = ?")
        .get(initial.id),
    ).toEqual({ policy_digest: configured.policyDigest });
    const confirmedHead = repositories.captureDashboardHeadRead(configured.id, 7);
    expect(repositories.commitDashboardHeadRead(configured.id, 7, confirmedHead, headSha)).toBe(true);
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { kind: "QUEUED", ciObservation: { status: "PASSED", policyCurrent: true } },
    ]);
  } finally {
    database.close();
  }
});

test("edited lifecycle rejects assignment removal observed after the initial check", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const settings = { ...repositorySettings, externalId: "acme/widget", useWebhook: true };
    const configured = {
      ...settings,
      reviewConfigId: policyReviewConfigId(settings, "github.com"),
      policyDigest: repository.policyDigest,
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: "First" });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: "Second" });
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      policyDigest: configured.policyDigest,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!initial) throw new Error("expected initial automatic job");
    let assignmentChecks = 0;
    const webhook = {
      deliveryId: "edited-assignment-removed",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
        sender: { login: "owner" },
      },
    };
    await dispatchDaemonWebhook(
      repositories,
      {
        automaticReviewEligibility: async () => {
          assignmentChecks += 1;
          return assignmentChecks === 1
            ? { requested: true, requestEpoch, requestAuthority: "assignment" as const }
            : { requested: false, requestEpoch };
        },
        refreshCi: async () => ({
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId: configured.reviewConfigId,
          policyDigest: configured.policyDigest,
          status: "PASSED" as const,
          observedDescriptionDigest: secondObservation.observedDescriptionDigest,
          projectionDigest: secondObservation.projection.projectionDigest,
          intentProjection: secondObservation.projection,
          ...ciProof("SUCCESS", "SATISFIED"),
        }),
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );
    expect(assignmentChecks).toBe(2);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(
      database.sqlite
        .query<{ state: string; observed_description_digest: string | null }, [string]>(
          "SELECT state, observed_description_digest FROM review_jobs WHERE id = ?",
        )
        .get(initial.id),
    ).toEqual({ state: "QUEUED", observed_description_digest: firstObservation.observedDescriptionDigest });
  } finally {
    database.close();
  }
});

test("edited lifecycle does not queue an automatic draft when the authoritative refresh is absent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const settings = { ...repositorySettings, externalId: "acme/widget", useWebhook: true };
    const configured = {
      ...settings,
      reviewConfigId: policyReviewConfigId(settings, "github.com"),
      policyDigest: repository.policyDigest,
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const webhook = {
      deliveryId: "edited-draft",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha } },
        sender: { login: "owner" },
      },
    };
    expect(githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(
      repositories,
      {
        automaticReviewEligibility: async () => ({
          requested: true,
          requestEpoch: "2026-08-25T00:00:00.000Z",
          requestAuthority: "assignment" as const,
        }),
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

test("edited lifecycle remains ignored and idempotent when assignment is absent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const settings = { ...repositorySettings, externalId: "acme/widget", useWebhook: true };
    const configured = {
      ...settings,
      reviewConfigId: policyReviewConfigId(settings, "github.com"),
      policyDigest: repository.policyDigest,
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    let refreshes = 0;
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha } },
        sender: { login: "owner" },
      },
    });
    const runtime = {
      automaticReviewEligibility: async () => ({ requested: false, requestEpoch: "" }),
      refreshCi: async () => {
        refreshes += 1;
        return undefined;
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    expect(
      githubWebhookReviewIntent(webhook("edited-no-assignment"), durableGitHubTargets(repositories)),
    ).toBeUndefined();
    await dispatchDaemonWebhook(repositories, runtime, webhook("edited-no-assignment"));
    await dispatchDaemonWebhook(repositories, runtime, webhook("edited-no-assignment"));
    expect(refreshes).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});
test("review-requested webhook persists a fallback card before CI evidence exists", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    await dispatchDaemonWebhook(
      repositories,
      {
        githubLogin: "reviewer",
        // GitHub's review_requested payload carries no request time; the fresh check's epoch is stored, as polling stores it.
        automaticReviewEligibility: async () => ({
          requested: true,
          requestEpoch: "2026-08-21T00:00:00.000Z",
          requestAuthority: "assignment" as const,
        }),
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      {
        deliveryId: "review-requested-fallback",
        event: "pull_request",
        payload: {
          action: "review_requested",
          repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
          requested_reviewer: { login: "reviewer" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    expect(repositories.dashboardStatus().requested).toMatchObject([
      { pullRequestNumber: 7, headSha, requestedAt: "2026-08-21T00:00:00.000Z" },
    ]);
    expect(repositories.dashboardStatus().jobs).toEqual([]);
  } finally {
    database.close();
  }
});
test("delayed review-requested webhook is fresh-validated and cannot resurrect consumed completion", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T00:01:00.000Z",
    });
    repositories.clearReviewRequest(repository.id, 7, "request consumed", headSha);
    await dispatchDaemonWebhook(
      repositories,
      {
        githubLogin: "reviewer",
        automaticReviewEligibility: async () => ({ requested: false, requestEpoch: "" }),
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      {
        deliveryId: "review-requested-delayed",
        event: "pull_request",
        payload: {
          action: "review_requested",
          repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
          requested_reviewer: { login: "reviewer" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    expect(repositories.listOpenReviewRequests()).toEqual([]);
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED" },
    ]);
  } finally {
    database.close();
  }
});
test.each([
  ["stale_head", headSha],
  ["new_request", headSha],
  ["dismissed", headSha],
  ["closed", headSha],
  ["closed", "9".repeat(40)],
  ["not_resolved", "9".repeat(40)],
  ["stale_head", "9".repeat(40)],
  ["new_request", "9".repeat(40)],
  ["dismissed", "9".repeat(40)],
] as const)("#329 buffered %s at %s cannot supersede a Remote receipt confirmed during the sweep", async (staleReason, observedHead) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const target = { repositoryId: repository.id, pullRequestNumber: 7, headSha };
    const submittedAt = "2026-08-21T00:01:00.000Z";
    repositories.recordCompletedReviewSnapshot({
      ...target,
      headSha: "9".repeat(40),
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-21T00:00:00.000Z",
    });
    const hide = () => repositories.dismissCompletedCard(repository.id, 7, headSha, submittedAt, submittedAt);
    const history = () =>
      database.sqlite.query("SELECT * FROM completed_review_card_dismissals WHERE pull_request_number=7").all();
    let saved: ReturnType<typeof history> = [];
    const closed: number[] = [];
    const stop = startControlPlaneLifecycle(repositories, {
      refreshCi: async () => undefined,
      reconcileClosedPullRequest: async (_, number) => {
        closed.push(number);
      },
      discoverCompletedReviews: async (_repo, _scope, beginRead?: (number: number) => void) => {
        beginRead?.(7);
        const buffered = { ...target, headSha: observedHead, status: "STALE" as const, staleReason };
        // The submitted-review handler records the new verdict while discovery is waiting on a different PR.
        repositories.recordCompletedReviewSnapshot({
          ...target,
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt,
        });
        expect(repositories.dashboardStatus().cards).toMatchObject([
          { completionSource: "REMOTE_VERIFIED", submittedAt },
        ]);
        expect(hide()).toBe("dismissed");
        saved = history();
        // The next PR in this sweep is read after its verdict and dismissal.
        repositories.recordCompletedReviewSnapshot({
          ...target,
          pullRequestNumber: 8,
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt,
        });
        expect(repositories.dismissCompletedCard(repository.id, 8, headSha, submittedAt, submittedAt)).toBe(
          "dismissed",
        );
        beginRead?.(8);
        return [buffered, { ...buffered, pullRequestNumber: 8 }];
      },
      discoverOpenPullRequests: async () => [],
      reconciliationIntervalMs: 60000,
      reviewPollIntervalMs: 60000,
    });
    try {
      await stop.startupReady;
    } finally {
      await stop();
    }
    expect(saved).toHaveLength(1);
    expect(hide()).toBe("already_dismissed");
    expect(history()).toEqual(saved);
    expect(
      database.sqlite
        .query(
          "SELECT stale_reason FROM completed_review_snapshots WHERE pull_request_number = 8 ORDER BY rowid DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ stale_reason: staleReason });
    expect(closed).toEqual(staleReason === "closed" ? [8] : []);
    expect(repositories.dismissCompletedCard(repository.id, 8, headSha, submittedAt, submittedAt)).toBe("conflict");
    repositories.recordCompletedReviewSnapshot({ ...target, headSha: observedHead, status: "STALE", staleReason });
    expect(hide()).toBe("conflict");
    expect(history()).toEqual(saved);
  } finally {
    database.close();
  }
});

test("startup preserves completed-first ordering and periodic discovery publishes a new request first", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00.000Z",
    });
    const order: string[] = [];
    const stop = startControlPlaneLifecycle(repositories, {
      refreshCi: async () => undefined,
      discoverCompletedReviews: async () => {
        order.push("completed");
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            status: "RESOLVED" as const,
            reviewState: "APPROVED" as const,
            submittedAt: "2026-08-21T00:01:00.000Z",
            requestEpoch: "2026-08-21T00:00:00.000Z",
          },
        ];
      },
      discoverOpenPullRequests: async () => {
        order.push("open");
        return [];
      },
      reconciliationIntervalMs: 10,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    expect(order.slice(0, 2)).toEqual(["completed", "open"]);
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED" },
    ]);
    for (let attempt = 0; attempt < 40 && !order.slice(2).includes("completed"); attempt += 1) await Bun.sleep(5);
    expect(order[2]).toBe("open");
    expect(order.slice(2)).toContain("completed");
    await stop();
  } finally {
    database.close();
  }
});
test("periodic new-head discovery survives a stale old-head closure observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const oldHead = "1".repeat(40);
    const newHead = "2".repeat(40);
    let openCalls = 0;
    let completedCalls = 0;
    const reconciledHeads: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        openCalls += 1;
        const head = openCalls === 1 ? oldHead : newHead;
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: head,
            baseSha,
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
            status: "PENDING" as const,
            requestAuthority: "assignment" as const,
            reviewRequestAt: new Date(Date.parse("2026-08-24T00:00:00Z") + openCalls * 1_000).toISOString(),
          },
        ];
      },
      discoverCompletedReviews: async () => {
        completedCalls += 1;
        return completedCalls === 1
          ? []
          : [
              {
                repositoryId: repository.id,
                pullRequestNumber: 7,
                headSha: oldHead,
                status: "STALE" as const,
                staleReason: "closed" as const,
              },
            ];
      },
      refreshCi: async (_configured, _pullRequestNumber, headSha) => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        status: "PENDING" as const,
        running: true,
      }),
      reconcileClosedPullRequest: async (_configured, _pullRequestNumber, _status, headSha) => {
        reconciledHeads.push(headSha);
      },
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      reconciliationIntervalMs: 10,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    for (let attempt = 0; attempt < 30 && (openCalls < 2 || completedCalls < 2); attempt += 1) await Bun.sleep(5);
    expect(repositories.listOpenReviewRequests()).toMatchObject([{ pullRequestNumber: 7, headSha: newHead }]);
    expect(reconciledHeads).toContain(oldHead);
    await stop();
  } finally {
    database.close();
  }
});
test("request discovery bootstraps exact-head CI and admits the review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    const runtime = {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
          reviewRequestAt: "2026-08-21T00:00:00.000Z",
          baseSha,
          reviewConfigId: repository.reviewConfigId,
        },
      ],
      refreshCi: async () => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "PASSED" as const,
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        ...reviewDescriptionIdentity,
        ...ciProof("SUCCESS", "SATISFIED"),
      }),
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(repositories.dashboardStatus().jobs).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, state: "RUNNING" },
    ]);
    expect(
      database.sqlite
        .query<{ last_success_at: string | null }, [string, string]>(
          "SELECT last_success_at FROM discovery_health WHERE repository_id = ? AND component = ?",
        )
        .get(repository.id, "ci"),
    ).toMatchObject({ last_success_at: expect.any(String) });
    releaseExecution?.();
    await stop();
  } finally {
    database.close();
  }
});
test("a newer request revalidates a stranded prior-head snapshot and queues the current head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    recordCurrentCiSnapshot(repositories, repository.id, 7, headSha, "PASSED");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    let refreshes = 0;
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    const runtime = {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
          reviewRequestAt: "2999-01-01T00:00:00.000Z",
          baseSha,
          reviewConfigId: repository.reviewConfigId,
        },
      ],
      refreshCi: async () => {
        refreshes += 1;
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED" as const,
          baseSha,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          ...reviewDescriptionIdentity,
          ...ciProof("SUCCESS", "SATISFIED"),
        };
      },
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(refreshes).toBe(1);
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ pullRequestNumber: 7, headSha, state: "RUNNING" }]);
    releaseExecution?.();
    await stop();
  } finally {
    database.close();
  }
});
test("current review request admits a failed CI observation when passed CI is disabled", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, id: "failed-ci-request-repo", requirePassedCi: false };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const prior = repositories.recordCiAndEnqueue(
      configured.id,
      7,
      headSha,
      "FAILED",
      undefined,
      baseReviewJobIdentity(baseSha, configured.reviewConfigId),
    );
    if (!prior) throw new Error("expected prior failed-CI job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected prior job claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "prior failed attempt");
    recordCurrentCiSnapshot(repositories, configured.id, 7, headSha, "FAILED");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    let refreshes = 0;
    const runtime = {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
          reviewRequestAt: "2999-01-01T00:00:00.000Z",
          baseSha,
          reviewConfigId: configured.reviewConfigId,
        },
      ],
      refreshCi: async () => {
        refreshes += 1;
        return {
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          status: "FAILED" as const,
          ...reviewObservationIdentity(configured.id, 7, headSha, baseSha, configured.reviewConfigId!),
        };
      },
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(refreshes).toBe(1);
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ pullRequestNumber: 7, headSha, state: "RUNNING" }]);
    releaseExecution?.();
    await stop();
  } finally {
    database.close();
  }
});
test("stale pull request webhooks preserve the current head's pending CI observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const currentHead = "c".repeat(40);
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      currentHead,
      "PENDING",
      undefined,
      baseReviewJobIdentity(baseSha, repository.reviewConfigId),
    );
    const pendingBefore = repositories.listPendingCiObservations();
    const webhook = {
      deliveryId: "stale-delivery",
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await dispatchDaemonWebhook(
      repositories,
      {
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      webhook,
    );

    expect(repositories.listPendingCiObservations()).toEqual(pendingBefore);
    expect(pendingBefore).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: currentHead, requestAuthority: "assignment" },
    ]);
  } finally {
    database.close();
  }
});
test("pull-request webhook identifies an opted-in repository by GitHub full_name", () => {
  expect(
    interpretGitHubPullRequestEvent([{ ...repository, externalId: "acme/widget", useWebhook: true }], {
      deliveryId: "delivery-full-name",
      event: "pull_request",
      payload: {
        repository: { id: 987, full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    }),
  ).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha });
});
test("webhook dispatch honors production repository add and removal lifecycle", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const calls: string[] = [];
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => {
        calls.push("refresh");
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED" as const,
          ...reviewIdentity,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    await dispatchDaemonWebhook(repositories, runtime, webhook("added"));
    expect(
      database.sqlite
        .query<{ status: string }, [string]>("SELECT status FROM ci_snapshots WHERE repository_id = ?")
        .get(repository.id),
    ).toEqual({ status: "PASSED" });
    expect(repositories.removeRepository(repository.id)).toBeTrue();
    await dispatchDaemonWebhook(repositories, runtime, webhook("removed"));

    expect(calls).toEqual(["refresh"]);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("a failed webhook delivery remains eligible for an identical retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    let attempts = 0;
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient review failure");
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          status: "PENDING" as const,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      diagnose: () => {},
    };
    const webhook = {
      deliveryId: "delivery-retry",
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await expect(dispatchDaemonWebhook(repositories, runtime, webhook)).rejects.toThrow("transient review failure");
    await dispatchDaemonWebhook(repositories, runtime, webhook);

    expect(attempts).toBe(2);
  } finally {
    database.close();
  }
});

test("PENDING webhook observation schedules no review until a PASSED observation for the same head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-25T00:00:00.000Z",
      requestEpoch: "2026-08-25T00:00:00.000Z",
    });
    const statuses: Array<"PENDING" | "PASSED"> = ["PENDING", "PASSED"];
    const runtime = {
      refreshCi: async () => {
        const status = statuses.shift() ?? "PASSED";
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status,
          ...reviewObservationIdentity(repository.id, 7, headSha, baseSha, repository.reviewConfigId!),
          ...ciProof(status === "PASSED" ? "SUCCESS" : "PENDING", status === "PASSED" ? "SATISFIED" : "NO_EVIDENCE"),
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: {
          id: repository.externalId,
          full_name: repository.externalId,
          html_url: "https://github.com/acme/widget",
        },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });

    await dispatchDaemonWebhook(repositories, runtime, webhook("delivery-pending"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, runtime, webhook("delivery-passed"), dispatchPassedReview(repositories));
    expect(repositories.claimNextReviewJob()).toMatchObject({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
    });
  } finally {
    database.close();
  }
});
test("production PASSED callback binds a PENDING-to-PASSED admission to its fresh CI snapshot", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const policyDigest = "2".repeat(64);
    repositories.reconcileRepositoryPolicy(repository.id, repository.reviewConfigId, policyDigest);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PENDING", undefined, {
      ...baseReviewJobIdentity(baseSha, repository.reviewConfigId),
      policyDigest,
    });
    const ciFingerprint = "1".repeat(64);
    await createProductionPassedReviewDispatcher(
      repositories,
      policyDigest,
    )({
      ...reviewObservationIdentity(repository.id, 7, headSha, baseSha, repository.reviewConfigId!),
      policyDigest,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      sourceUrl: "https://ci.example/passed",
      reviewRequestAt: requestEpoch,
      ciFingerprint,
      ...ciProof("SUCCESS", "SATISFIED"),
    });

    const snapshot = database.sqlite
      .query<{ id: string; status: string; authorization_fingerprint: string | null }, []>(
        "SELECT id, status, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    const job = database.sqlite
      .query<
        {
          ciSnapshotId: string;
          ciFingerprint: string | null;
          policyDigest: string | null;
          requestEpoch: string | null;
          requestAuthority: string;
        },
        []
      >(
        "SELECT ci_snapshot_id AS ciSnapshotId, ci_fingerprint AS ciFingerprint, policy_digest AS policyDigest, request_epoch AS requestEpoch, request_authority AS requestAuthority FROM review_jobs",
      )
      .get();
    if (!job) throw new Error("fresh PASSED snapshot did not enqueue a job");
    expect(snapshot).toEqual({ id: job?.ciSnapshotId, status: "PASSED", authorization_fingerprint: ciFingerprint });
    expect(job).toMatchObject({
      ciFingerprint: expect.any(String),
      policyDigest: "2".repeat(64),
      requestEpoch,
      requestAuthority: "assignment",
    });
    expect(job?.ciFingerprint).not.toBe(ciFingerprint);
  } finally {
    database.close();
  }
});
test("production PASSED callback replaces a materially changed PASSED authorization with its fresh snapshot", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const policyDigest = "3".repeat(64);
    repositories.reconcileRepositoryPolicy(repository.id, repository.reviewConfigId, policyDigest);
    const dispatcher = createProductionPassedReviewDispatcher(repositories, policyDigest);
    const first = createDescriptionObservationV1({ title: "First title", body: "First body" });
    const second = createDescriptionObservationV1({ title: "Second title", body: "Second body" });
    await dispatcher({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      reviewRequestAt: requestEpoch,
      ciFingerprint: "4".repeat(64),
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: first.observedDescriptionDigest,
      }),
      observedDescriptionDigest: first.observedDescriptionDigest,
      projectionDigest: first.projection.projectionDigest,
      intentProjection: first.projection,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    await dispatcher({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      reviewRequestAt: requestEpoch,
      ciFingerprint: "5".repeat(64),
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: second.observedDescriptionDigest,
      }),
      observedDescriptionDigest: second.observedDescriptionDigest,
      projectionDigest: second.projection.projectionDigest,
      intentProjection: second.projection,
      ...ciProof("SUCCESS", "SATISFIED"),
    });

    const snapshot = database.sqlite
      .query<{ id: string; authorization_fingerprint: string | null }, []>(
        "SELECT id, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    const job = database.sqlite
      .query<
        {
          ciSnapshotId: string;
          ciFingerprint: string | null;
          policyDigest: string | null;
          observedDescriptionDigest: string | null;
          projectionDigest: string | null;
          requestAuthority: string;
        },
        []
      >(
        "SELECT ci_snapshot_id AS ciSnapshotId, ci_fingerprint AS ciFingerprint, policy_digest AS policyDigest, observed_description_digest AS observedDescriptionDigest, projection_digest AS projectionDigest, request_authority AS requestAuthority FROM review_jobs",
      )
      .get();
    if (!job) throw new Error("changed PASSED snapshot did not enqueue a job");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(snapshot).toEqual({ id: job?.ciSnapshotId, authorization_fingerprint: "5".repeat(64) });
    expect(job).toMatchObject({
      ciFingerprint: "5".repeat(64),
      policyDigest: "3".repeat(64),
      observedDescriptionDigest: second.observedDescriptionDigest,
      projectionDigest: second.projection.projectionDigest,
      requestAuthority: "assignment",
    });
  } finally {
    database.close();
  }
});
test("daemon periodically refreshes a PASSED exact head while its review remains active", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    let refreshes = 0;
    let executions = 0;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    let releaseExecution!: () => void;
    const executionHeld = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const stop = startDaemonLifecycle(
      repositories,
      {
        refreshCi: async () => {
          refreshes += 1;
          return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED", ...reviewIdentity };
        },
        executeReview: async () => {
          executions += 1;
          await executionHeld;
          return { verdict: "APPROVED", detail: {} };
        },
        reconciliationIntervalMs: 5,
        reviewPollIntervalMs: 1_000,
      },
      dispatchPassedReview(repositories),
    );

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(refreshes).toBeGreaterThanOrEqual(2);
    expect(executions).toBe(1);
    releaseExecution();
    await stop();
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("daemon startup refreshes discovered pull requests on every startup", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    let discoveries = 0;
    let refreshes = 0;
    const runtime = {
      discoverOpenPullRequests: async () => {
        discoveries += 1;
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            status: "PENDING" as const,
            requestAuthority: "assignment" as const,
          },
        ];
      },
      refreshCi: async () => {
        refreshes += 1;
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          status: "PENDING" as const,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stopFirst = startDaemonLifecycle(repositories, runtime);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stopFirst();
    const stopSecond = startDaemonLifecycle(repositories, runtime);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stopSecond();

    expect(discoveries).toBe(2);
    expect(refreshes).toBe(2);
    expect(repositories.listPendingCiObservations()).toEqual([
      {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        reviewRequestAt: expect.any(String),
        requestEpoch: expect.any(String),
        requestAuthority: "assignment",
        ciFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
  } finally {
    database.close();
  }
});
test("successful request discovery preserves an admitted queued job without a live assignment", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected a queued review job");
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: async () => [],
      automaticReviewEligibility: async () => ({ requested: false, requestEpoch: "" }),
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "QUEUED", error: null });
    // The withdrawn assignment must not make the admitted claim impossible.
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ id: job.id, state: "RUNNING" }]);
  } finally {
    database.close();
  }
});
test("successful request discovery does not cancel an explicitly manual job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 4713, headSha, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(
      repository.id,
      4713,
      headSha,
      reviewIdentity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!job) throw new Error("expected a manual review job");
    let assignmentChecks = 0;
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [],
      automaticReviewEligibility: async () => {
        assignmentChecks += 1;
        return { requested: false, requestEpoch: "" };
      },
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();
    expect(assignmentChecks).toBe(0);
    const stored = database.sqlite
      .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
      .get(job.id);
    expect(stored?.error).not.toBe("request_not_active");
  } finally {
    database.close();
  }
});
test("successful request discovery preserves a job with positive exact-head request evidence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    setLocalLaneLimit(repositories, 1);
    const blocker = repositories.recordCiAndEnqueue(
      repository.id,
      999,
      "9".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!blocker || !job) throw new Error("expected queued review jobs");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        entered();
        await releaseDiscovery;
        return [];
      },
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await enteredDiscovery;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: blocker.id, state: "RUNNING" });
    release();
    await stop.startupReady;
    await stop();

    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "QUEUED", error: null });
  } finally {
    database.close();
  }
});
test("request-evidence errors, including rate limits, preserve active jobs", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    setLocalLaneLimit(repositories, 1);
    const blocker = repositories.recordCiAndEnqueue(
      repository.id,
      999,
      "9".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const errorHead = "e".repeat(40);
    const rateHead = "f".repeat(40);
    const errorJob = repositories.recordCiAndEnqueue(
      repository.id,
      4712,
      errorHead,
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const rateJob = repositories.recordCiAndEnqueue(repository.id, 4713, rateHead, "PASSED", undefined, reviewIdentity);
    if (!blocker || !errorJob || !rateJob) throw new Error("expected queued review jobs");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        entered();
        await releaseDiscovery;
        return [];
      },
      automaticReviewEligibility: async (_configured, _pullRequestNumber, observedHeadSha) => {
        if (observedHeadSha === errorHead) throw new Error("GitHub request lookup failed");
        if (observedHeadSha === rateHead) throw new Error("GitHub rate limit");
        return { requested: true, requestEpoch: "2026-08-25T00:00:00.000Z", requestAuthority: "assignment" as const };
      },
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await enteredDiscovery;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: blocker.id, state: "RUNNING" });
    release();
    await stop.startupReady;
    await stop();

    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(errorJob.id),
    ).toEqual({ state: "QUEUED" });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(rateJob.id),
    ).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});
test("request discovery of a newer exact head supersedes an admitted old exact head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const staleHead = "1".repeat(40);
    const currentHead = "2".repeat(40);
    const stale = repositories.recordCiAndEnqueue(repository.id, 4712, staleHead, "PASSED", undefined, reviewIdentity);
    if (!stale) throw new Error("expected a queued stale review job");
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 4712,
          headSha: currentHead,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
        },
      ],
      automaticReviewEligibility: async (_configured, _pullRequestNumber, observedHeadSha) => ({
        requested: observedHeadSha.toLowerCase() === currentHead,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([
      { pullRequestNumber: 4712, headSha: currentHead },
    ]);
    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(stale.id),
    ).toEqual({ state: "CANCELLED", error: "head_changed" });
    // An active request for a different head is positive evidence that the
    // head moved; the old head must not linger as unclaimable QUEUED work.
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("#73: a re-request on a moved head supersedes old-head work that survived a withdrawal", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const settings = { ...repositorySettings, externalId: "acme/widget", useWebhook: true, requirePassedCi: true };
    const configured = {
      ...settings,
      reviewConfigId: policyReviewConfigId(settings, "github.com"),
      policyDigest: repository.policyDigest,
    };
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(configured);
    const oldHead = "1".repeat(40);
    const newHead = "2".repeat(40);
    const live = { headSha: oldHead, requested: true, newHeadCi: "PENDING" as "PENDING" | "FAILED" | "PASSED" };
    const runtime = {
      automaticReviewEligibility: async (
        _configured: unknown,
        _pullRequestNumber: number,
        observedHeadSha: string,
      ) => ({
        requested: live.requested && observedHeadSha.toLowerCase() === live.headSha,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async (_configured: unknown, pullRequestNumber: number, observedHeadSha: string) => {
        const status = observedHeadSha === oldHead ? ("PASSED" as const) : live.newHeadCi;
        return {
          repositoryId: configured.id,
          pullRequestNumber,
          headSha: observedHeadSha,
          status,
          ...ciProof(
            status === "PASSED" ? "SUCCESS" : status === "FAILED" ? "FAILURE" : "PENDING",
            status === "FAILED" ? "UNSATISFIED" : "SATISFIED",
          ),
          ...reviewObservationIdentity(
            configured.id,
            pullRequestNumber,
            observedHeadSha,
            baseSha,
            configured.reviewConfigId,
          ),
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    let delivery = 0;
    const deliver = (action: string, observedHeadSha: string) =>
      dispatchDaemonWebhook(
        repositories,
        runtime,
        {
          deliveryId: `moved-head-${++delivery}`,
          event: "pull_request",
          payload: {
            action,
            repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
            pull_request: { number: 7, head: { sha: observedHeadSha } },
            requested_reviewer: { login: "reviewer" },
          },
        },
        dispatchPassedReview(repositories),
      );
    const jobs = () =>
      database.sqlite
        .query<{ head_sha: string; state: string; completion_code: string | null }, []>(
          "SELECT head_sha, state, completion_code FROM review_jobs ORDER BY rowid",
        )
        .all();

    await deliver("review_requested", oldHead);
    expect(jobs()).toEqual([{ head_sha: oldHead, state: "QUEUED", completion_code: null }]);

    // Withdrawal alone is projection-only: the admitted old-head job survives.
    live.requested = false;
    await deliver("review_request_removed", oldHead);
    expect(repositories.listOpenReviewRequests(configured.id)).toEqual([]);
    expect(jobs()).toEqual([{ head_sha: oldHead, state: "QUEUED", completion_code: null }]);

    // The author pushes while nobody is requested: no request, no evidence.
    live.headSha = newHead;
    await deliver("synchronize", newHead);
    expect(jobs()).toEqual([{ head_sha: oldHead, state: "QUEUED", completion_code: null }]);

    // The reviewer is re-added on the new head whose CI is not yet eligible.
    // The active different-head request is positive evidence that the head
    // moved, so the old-head job must not linger as unclaimable QUEUED work.
    live.requested = true;
    await deliver("review_requested", newHead);
    expect(repositories.listOpenReviewRequests(configured.id)).toMatchObject([{ headSha: newHead }]);
    expect(jobs()).toEqual([{ head_sha: oldHead, state: "CANCELLED", completion_code: "head_changed" }]);
    expect(repositories.claimNextReviewJob()).toBeNull();

    // Repeated observations of the pending head create nothing; the first
    // eligible observation queues exactly one review for the latest head.
    await deliver("review_requested", newHead);
    live.newHeadCi = "FAILED";
    await deliver("synchronize", newHead);
    expect(jobs()).toEqual([{ head_sha: oldHead, state: "CANCELLED", completion_code: "head_changed" }]);
    live.newHeadCi = "PASSED";
    await deliver("synchronize", newHead);
    await deliver("synchronize", newHead);
    expect(jobs()).toEqual([
      { head_sha: oldHead, state: "CANCELLED", completion_code: "head_changed" },
      { head_sha: newHead, state: "QUEUED", completion_code: null },
    ]);
    expect(repositories.claimNextReviewJob()).toMatchObject({ headSha: newHead, state: "RUNNING" });
  } finally {
    database.close();
  }
});
test("#73: a moved-head request spares same-head work and a plain withdrawal cancels nothing", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const oldHead = "1".repeat(40);
    const newHead = "2".repeat(40);
    const state = (jobId: string) =>
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(jobId);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: oldHead,
      source: "webhook",
    });
    const admitted = repositories.recordCiAndEnqueue(repository.id, 4712, oldHead, "PASSED", undefined, reviewIdentity);
    if (!admitted) throw new Error("expected an admitted old-head job");

    // Withdraw, then re-request the identical head: same-head analysis is kept.
    repositories.clearReviewRequest(repository.id, 4712, "Review request is no longer active", oldHead);
    expect(state(admitted.id)).toEqual({ state: "QUEUED", completion_code: null });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: oldHead,
      source: "webhook",
    });
    expect(state(admitted.id)).toEqual({ state: "QUEUED", completion_code: null });
    const running = repositories.claimNextReviewJob();
    expect(running).toMatchObject({ id: admitted.id, state: "RUNNING" });

    // Withdraw again, then a manual attempt is admitted head-first on the new
    // head before any request names it.
    repositories.clearReviewRequest(repository.id, 4712, "Review request is no longer active", oldHead);
    recordCurrentCiSnapshot(repositories, repository.id, 4712, newHead, "PASSED");
    const manual = repositories.enqueueReviewForPassedHead(
      repository.id,
      4712,
      newHead,
      { ...reviewIdentity, requestEpoch: "2026-09-03T00:00:00.000Z" },
      undefined,
      true,
      0,
      "manual",
    );
    if (!manual) throw new Error("expected a manual new-head job");
    // Manual admission of the new head already superseded the old head.
    expect(state(admitted.id)).toEqual({ state: "CANCELLED", completion_code: "head_changed" });

    // The reviewer is then assigned on the new head. The cleared previous row
    // names a different head, but the live job is for the requested head.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: newHead,
      source: "webhook",
    });
    expect(state(manual.id)).toEqual({ state: "QUEUED", completion_code: null });
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: manual.id, state: "RUNNING" });
  } finally {
    database.close();
  }
});
test("#73: a moved-head request revokes a running old-head claim that survived a withdrawal", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const oldHead = "1".repeat(40);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: oldHead,
      source: "webhook",
    });
    repositories.recordCiAndEnqueue(repository.id, 4712, oldHead, "PASSED", undefined, reviewIdentity);
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected a running old-head claim");
    repositories.clearReviewRequest(repository.id, 4712, "Review request is no longer active", oldHead);
    expect(repositories.heartbeatReviewJob(running.id, running.claimToken)).toBe("renewed");

    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: "2".repeat(40),
      source: "webhook",
    });
    // Same outcome as an uncleared previous projection: the claim is revoked
    // and the worker heartbeat aborts the stale analysis.
    expect(
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(running.id),
    ).toEqual({ state: "CANCELLED", completion_code: "head_changed" });
    expect(repositories.heartbeatReviewJob(running.id, running.claimToken)).toBe("revoked");
  } finally {
    database.close();
  }
});
/** A manual review of `manualHead` admitted head-first, before any request names that head. */
function admitManualReviewWithoutRequest(repositories: Repositories, manualHead: string): string {
  recordCurrentCiSnapshot(repositories, repository.id, 4712, manualHead, "PASSED");
  const manual = repositories.enqueueReviewForPassedHead(
    repository.id,
    4712,
    manualHead,
    { ...reviewIdentity, requestEpoch: "2026-09-03T00:00:00.000Z" },
    undefined,
    true,
    0,
    "manual",
  );
  if (!manual) throw new Error("expected a manual job");
  expect(manual).toMatchObject({ headSha: manualHead, state: "QUEUED", requestAuthority: "manual" });
  return manual.id;
}
test("#73: rediscovering an already open same-head request cancels no review of another head", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const requestedHead = "1".repeat(40);
    const request = {
      requestAuthority: "assignment" as const,
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: requestedHead,
      source: "poll" as const,
      requestedAt: "2026-09-02T00:00:00.000Z",
    };
    repositories.upsertReviewRequest(request);
    // The pull request moved on and an operator asks for a manual review of
    // the new head while the projection still names the previous one.
    const manualId = admitManualReviewWithoutRequest(repositories, "2".repeat(40));
    const state = () =>
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(manualId);

    // A list read taken before the push names the same head again. Nothing
    // about the projection changed, so it is no evidence that the head moved.
    repositories.upsertReviewRequest(request);
    expect(state()).toEqual({ state: "QUEUED", completion_code: null });
    // Neither is a same-head epoch change on the still-open projection.
    repositories.upsertReviewRequest({ ...request, requestedAt: "2026-09-02T00:05:00.000Z" });
    expect(state()).toEqual({ state: "QUEUED", completion_code: null });
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: manualId, state: "RUNNING" });
    repositories.upsertReviewRequest({ ...request, requestedAt: "2026-09-02T00:05:00.000Z" });
    expect(state()).toEqual({ state: "RUNNING", completion_code: null });
  } finally {
    database.close();
  }
});
test.each([
  "newly recorded",
  "reopened after a withdrawal",
] as const)("#73: a request %s for one head never cancels a manual review of another head", (establishment) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const requestedHead = "1".repeat(40);
    const request = {
      requestAuthority: "assignment" as const,
      repositoryId: repository.id,
      pullRequestNumber: 4712,
      headSha: requestedHead,
      source: "webhook" as const,
    };
    if (establishment === "reopened after a withdrawal") {
      repositories.upsertReviewRequest(request);
      repositories.clearReviewRequest(repository.id, 4712, "Review request is no longer active", requestedHead);
    }
    // A manual review needs no GitHub assignment, so the request that then
    // establishes another head does not own its lifecycle.
    const manualId = admitManualReviewWithoutRequest(repositories, "2".repeat(40));

    repositories.upsertReviewRequest(request);
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ headSha: requestedHead }]);
    expect(
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(manualId),
    ).toEqual({ state: "QUEUED", completion_code: null });
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: manualId, state: "RUNNING" });
  } finally {
    database.close();
  }
});
test("request discovery preserves an admitted running job without aborting", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected a queued review job");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        entered();
        await releaseDiscovery;
        return [];
      },
      automaticReviewEligibility: async () => ({ requested: false, requestEpoch: "" }),
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await enteredDiscovery;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
    release();
    await stop.startupReady;
    await stop();

    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "RUNNING", error: null });
  } finally {
    database.close();
  }
});
test("daemon periodically discovers newly enabled repositories without duplicating exact heads", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const addedRepository = { ...repositorySettings, id: "repo-2", externalId: "456", name: "new-widget" };
    const disabledRepository = {
      ...repositorySettings,
      id: "repo-3",
      externalId: "789",
      name: "disabled-widget",
      enabled: false,
    };
    let startupDiscovered!: () => void;
    let addedRefreshed!: () => void;
    const startupDiscovery = new Promise<void>((resolve) => {
      startupDiscovered = resolve;
    });
    const addedRefresh = new Promise<void>((resolve) => {
      addedRefreshed = resolve;
    });
    const discoveredRepositoryIds: string[] = [];
    let addedRefreshes = 0;
    const stop = startDaemonLifecycle(
      repositories,
      {
        discoverOpenPullRequests: async (configured) => {
          discoveredRepositoryIds.push(configured.id);
          if (configured.id === repository.id) {
            startupDiscovered();
            return [];
          }
          return configured.id === addedRepository.id
            ? [
                {
                  repositoryId: configured.id,
                  pullRequestNumber: 8,
                  headSha,
                  status: "PENDING" as const,
                  requestAuthority: "assignment" as const,
                },
              ]
            : [];
        },
        refreshCi: async (configured, pullRequestNumber, observedHeadSha) => {
          if (configured.id !== addedRepository.id) return undefined;
          addedRefreshes += 1;
          if (addedRefreshes > 1) return undefined;
          addedRefreshed();
          return {
            repositoryId: configured.id,
            pullRequestNumber,
            headSha: observedHeadSha,
            status: "PASSED" as const,
            ...reviewIdentity,
            reviewConfigId: policyReviewConfigId(addedRepository, "github.com"),
          };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
        reconciliationIntervalMs: 5,
        reviewPollIntervalMs: 60_000,
      },
      dispatchPassedReview(repositories),
    );
    await startupDiscovery;
    seedRepositories(repositories, [addedRepository, disabledRepository]);
    await addedRefresh;
    await Bun.sleep(20);

    expect(discoveredRepositoryIds).toContain(addedRepository.id);
    expect(discoveredRepositoryIds).not.toContain(disabledRepository.id);
    expect(repositories.listPendingCiObservations()).toEqual([
      {
        repositoryId: addedRepository.id,
        pullRequestNumber: 8,
        headSha,
        reviewRequestAt: expect.any(String),
        requestEpoch: expect.any(String),
        requestAuthority: "assignment",
        ciFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });

    await stop();
    const discoveriesAtStop = discoveredRepositoryIds.length;
    const refreshesAtStop = addedRefreshes;
    await Bun.sleep(10);
    expect(discoveredRepositoryIds).toHaveLength(discoveriesAtStop);
    expect(addedRefreshes).toBe(refreshesAtStop);
  } finally {
    database.close();
  }
});
test("tracked closed exact head is cancelled before checks and removed from polling", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    let refreshes = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "CANCELLED" as const };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await Bun.sleep(2);
    await stop();

    expect(refreshes).toBe(1);
    expect(repositories.listPendingCiObservations()).toEqual([]);
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id),
    ).toEqual({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});
test("malformed startup discovery fails closed", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: "not-a-sha",
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
        },
      ],
      refreshCi: async () => {
        throw new Error("malformed discovery must not refresh");
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stop();

    expect(diagnostics).toHaveLength(1);
    expect(repositories.listPendingCiObservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("discovery keeps every requested pull request beyond the 25th open", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const heads = Array.from({ length: 30 }, (_, index) => (index + 1).toString(16).padStart(40, "0"));
    const numbers = heads.map((_, index) => index + 1);
    // Every request is already recorded, as a webhook or an earlier pass would have left it.
    for (const pullRequestNumber of numbers)
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: heads[pullRequestNumber - 1]!,
        source: "poll",
      });
    const viewed: number[] = [];
    const json = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "user-token" },
      runner: async ({ args }: { readonly args: readonly string[] }) => {
        const endpoint = args[1] ?? "";
        if (endpoint === "user") return json({ id: 123, login: "reviewer" });
        if (endpoint.startsWith("repos/acme/widget/pulls?state=open"))
          return json(
            numbers.map((number) => ({
              number,
              head: { sha: heads[number - 1] },
              base: { sha: baseSha },
              requested_reviewers: [{ login: "reviewer" }],
              user: { login: "contributor", id: 456 },
            })),
          );
        if (endpoint.endsWith("/reviews?per_page=100")) return json([[]]);
        if (endpoint.endsWith("/timeline?per_page=100"))
          return json([
            [
              {
                event: "review_requested",
                requested_reviewer: { login: "reviewer" },
                created_at: "2026-09-01T00:00:00Z",
              },
            ],
          ]);
        if (args[0] === "pr" && endpoint === "view") {
          const number = Number(args[2]);
          viewed.push(number);
          return json({
            number,
            headRefOid: heads[number - 1],
            baseRefOid: baseSha,
            baseRefName: "main",
            title: "Requested",
            body: "",
            author: { login: "contributor" },
            reviewRequests: [{ __typename: "User", login: "reviewer" }],
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
          });
        }
        throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      },
    });
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: control.discoverOpenPullRequests!,
      refreshCi: async (_repository, pullRequestNumber, head) => ({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: head,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        status: "PENDING" as const,
      }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    expect(
      repositories
        .listOpenReviewRequests(repository.id)
        .map((request) => request.pullRequestNumber)
        .sort((left, right) => left - right),
    ).toEqual(numbers);
    expect(viewed.sort((left, right) => left - right)).toEqual(numbers);
  } finally {
    database.close();
  }
});
type ListedRequest = {
  readonly number: number;
  readonly head: string;
  readonly reviewers: readonly string[];
  readonly draft?: boolean;
  /** Fails this pull request's `pr view` read, as a GitHub 502 would. */
  readonly failView?: boolean;
};
/**
 * Runs the production control runtime's request discovery under the daemon
 * lifecycle. Each reconciliation cadence starts with a "tick" event (from
 * reconcilePublications), so the GitHub reads of cadence k are segment k.
 * `listingAt(k)` is the review-requested listing GitHub shows during cadence k.
 */
async function runDiscoveryCadences(
  listingAt: (cadence: number) => readonly ListedRequest[],
  cadences: number,
  atCadenceStart?: (
    cadence: number,
    control: Awaited<ReturnType<typeof createProductionControlRuntime>>,
  ) => Promise<unknown>,
): Promise<{ readonly segments: readonly string[][]; readonly open: readonly { number: number; head: string }[] }> {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const segments: string[][] = [];
    const current = () => listingAt(Math.max(0, segments.length - 1));
    const json = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "user-token" },
      runner: async ({ args }: { readonly args: readonly string[] }) => {
        const endpoint = args[1] ?? "";
        if (endpoint === "user") return json({ id: 123, login: "reviewer" });
        const record = (event: string) => segments.at(-1)?.push(event);
        if (endpoint.startsWith("repos/acme/widget/pulls?state=open")) {
          record("list");
          return json(
            current().map((listed) => ({
              number: listed.number,
              head: { sha: listed.head },
              base: { sha: baseSha },
              draft: listed.draft === true,
              requested_reviewers: listed.reviewers.map((login) => ({ login })),
              user: { login: "contributor", id: 456 },
            })),
          );
        }
        const number = Number(args[0] === "pr" ? args[2] : endpoint.split("/")[4]);
        if (endpoint.endsWith("/reviews?per_page=100")) {
          record(`reviews ${number}`);
          return json([[]]);
        }
        if (endpoint.endsWith("/timeline?per_page=100")) {
          record(`timeline ${number}`);
          return json([
            [
              {
                event: "review_requested",
                requested_reviewer: { login: "reviewer" },
                created_at: "2026-09-01T00:00:00Z",
              },
            ],
          ]);
        }
        if (args[0] === "pr" && endpoint === "view") {
          record(`view ${number}`);
          const listed = current().find((candidate) => candidate.number === number);
          if (listed?.failView) return { exitCode: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" };
          return json({
            number,
            headRefOid: listed?.head ?? headSha,
            baseRefOid: baseSha,
            baseRefName: "main",
            title: "Requested",
            body: "",
            author: { login: "contributor" },
            reviewRequests: (listed?.reviewers ?? []).map((login) => ({ __typename: "User", login })),
            state: "OPEN",
            isDraft: listed?.draft === true,
            mergeable: "MERGEABLE",
          });
        }
        throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      },
    });
    const stop = startControlPlaneLifecycle(repositories, {
      discoverOpenPullRequests: control.discoverOpenPullRequests!,
      reconcilePublications: async () => {
        segments.push([]);
        await atCadenceStart?.(segments.length - 1, control);
      },
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 10,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    // Cadence k is complete once cadence k + 1 has started (reconciliation is single-flight).
    for (let attempt = 0; attempt < 400 && segments.length <= cadences; attempt += 1) await Bun.sleep(5);
    await stop();
    expect(segments.length).toBeGreaterThan(cadences);
    return {
      segments: segments.slice(0, cadences),
      open: repositories
        .listOpenReviewRequests(repository.id)
        .map((request) => ({ number: request.pullRequestNumber, head: request.headSha }))
        .sort((left, right) => left.number - right.number),
    };
  } finally {
    database.close();
  }
}
const fullRead = (number: number) => [`reviews ${number}`, `timeline ${number}`, `view ${number}`];
test("#29: a fresh review request is stored on the next polling cadence", async () => {
  const { segments, open } = await runDiscoveryCadences(
    (cadence) => (cadence === 0 ? [] : [{ number: 7, head: headSha, reviewers: ["reviewer"] }]),
    2,
  );
  expect(segments[0]).toEqual(["list"]);
  expect(segments[1]?.[0]).toBe("list");
  expect([...segments[1]!.slice(1)].sort()).toEqual(fullRead(7));
  expect(open).toEqual([{ number: 7, head: headSha }]);
});
test("#29: light passes over an unchanged listing only list, and every 4th cadence re-validates all", async () => {
  const listed = [
    { number: 7, head: headSha, reviewers: ["reviewer"] },
    { number: 8, head: "b".repeat(40), reviewers: ["someone-else"] },
  ];
  const { segments, open } = await runDiscoveryCadences(() => listed, 9);
  const reads = (segment: readonly string[]) => [...segment.slice(1)].sort();
  for (const cadence of [0, 4, 8]) {
    expect(segments[cadence]?.[0]).toBe("list");
    // Unrelated authored/requested PRs are excluded before expensive reads.
    expect(reads(segments[cadence]!)).toEqual(fullRead(7));
  }
  for (const cadence of [1, 2, 3, 5, 6, 7]) expect(segments[cadence]).toEqual(["list"]);
  expect(open).toEqual([{ number: 7, head: headSha }]);
});
test("#29: a head change or a new viewer assignment on a listed pull request is read on the next cadence", async () => {
  const movedHead = "c".repeat(40);
  const { segments, open } = await runDiscoveryCadences(
    (cadence) => [
      { number: 7, head: cadence === 0 ? headSha : movedHead, reviewers: ["reviewer"] },
      { number: 8, head: "b".repeat(40), reviewers: cadence === 0 ? ["someone-else"] : ["someone-else", "reviewer"] },
      { number: 9, head: "d".repeat(40), reviewers: ["reviewer"] },
    ],
    3,
  );
  expect(segments[1]?.[0]).toBe("list");
  expect([...segments[1]!.slice(1)].sort()).toEqual([...fullRead(7), ...fullRead(8)].sort());
  expect(segments[2]).toEqual(["list"]);
  expect(open).toEqual([
    { number: 7, head: movedHead },
    { number: 8, head: "b".repeat(40) },
    { number: 9, head: "d".repeat(40) },
  ]);
});
test("#29: a discovery read outside the lifecycle does not hide a fresh request from the next light pass", async () => {
  const { open } = await runDiscoveryCadences(
    (cadence) => (cadence === 0 ? [] : [{ number: 7, head: headSha, reviewers: ["reviewer"] }]),
    2,
    // A manual intent resolves its head through discovery without applying the result.
    async (cadence, control) => cadence === 1 && control.discoverOpenPullRequests!(repository),
  );
  expect(open).toEqual([{ number: 7, head: headSha }]);
});
test("#29: a draft marked ready for review is read on the next cadence", async () => {
  const { segments, open } = await runDiscoveryCadences(
    (cadence) => [{ number: 7, head: headSha, reviewers: ["reviewer"], draft: cadence === 0 }],
    2,
  );
  expect(segments[1]?.[0]).toBe("list");
  expect([...segments[1]!.slice(1)].sort()).toEqual(fullRead(7));
  expect(open).toEqual([{ number: 7, head: headSha }]);
});
test("#29: a failed full pass makes the next cadence a full pass", async () => {
  const { segments } = await runDiscoveryCadences(
    (cadence) => [
      { number: 7, head: headSha, reviewers: ["reviewer"] },
      { number: 8, head: "b".repeat(40), reviewers: ["reviewer"], failView: cadence === 4 },
    ],
    7,
  );
  expect(segments[4]).toContain("view 8");
  expect(segments[5]?.[0]).toBe("list");
  expect([...segments[5]!.slice(1)].sort()).toEqual([...fullRead(7), ...fullRead(8)].sort());
  expect(segments[6]).toEqual(["list"]);
});
test("#29: a light pass that fails after the listing was read still reads a fresh request on the next cadence", async () => {
  const upsert = spyOn(Repositories.prototype, "upsertReviewRequest").mockImplementationOnce(() => {
    throw new Error("disk I/O error");
  });
  try {
    const { segments, open } = await runDiscoveryCadences(
      (cadence) => (cadence === 0 ? [] : [{ number: 7, head: headSha, reviewers: ["reviewer"] }]),
      3,
    );
    // Cadence 1 read #7 but failed to store it; cadence 2 reads it again instead of trusting the listing.
    expect([...segments[1]!.slice(1)].sort()).toEqual(fullRead(7));
    expect([...segments[2]!.slice(1)].sort()).toEqual(fullRead(7));
    expect(open).toEqual([{ number: 7, head: headSha }]);
  } finally {
    upsert.mockRestore();
  }
});
test("#29: a withdrawn review request is cleared on the next cadence", async () => {
  const { segments, open } = await runDiscoveryCadences(
    (cadence) =>
      cadence === 0
        ? [
            { number: 7, head: headSha, reviewers: ["reviewer"] },
            { number: 8, head: "b".repeat(40), reviewers: ["reviewer", "someone-else"] },
            { number: 9, head: "d".repeat(40), reviewers: ["reviewer"] },
          ]
        : [
            // #7 left the listing; the viewer was withdrawn from #8 while another reviewer remains.
            { number: 8, head: "b".repeat(40), reviewers: ["someone-else"] },
            { number: 9, head: "d".repeat(40), reviewers: ["reviewer"] },
          ],
    2,
  );
  expect(segments[1]?.[0]).toBe("list");
  // The all-open listing itself proves that neither assignment nor self
  // authority remains on #8; no expensive PR read is necessary.
  expect(segments[1]).toEqual(["list"]);
  expect(open).toEqual([{ number: 9, head: "d".repeat(40) }]);
});
test("production refresh persists a closed exact head without querying checks", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    let checkQueries = 0;
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_GJC_AGENT_DIR: "/tmp/parang-gjc-agent",
      },
      runner: async ({ args }: { readonly args: readonly string[] }) => {
        if (args[1] === "user") return { exitCode: 0, stdout: JSON.stringify({ id: 123, login: "owner" }), stderr: "" };
        if (args[1] === "checks") {
          checkQueries += 1;
          throw new Error("closed pull request must not query checks");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 7,
            headRefOid: headSha,
            baseRefOid: baseSha,
            baseRefName: "main",
            title: "",
            body: "",
            author: { login: "contributor" },
            reviewRequests: [],
            state: "CLOSED",
            isDraft: false,
            mergeable: "MERGEABLE",
          }),
          stderr: "",
        };
      },
    });
    expect(await runtime.refreshCi(repository, 7, headSha)).toEqual({
      ciSnapshotCursor: null,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "CANCELLED",
      endedPullRequest: {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "STALE",
        staleReason: "closed",
        observedAt,
      },
    });
    expect(checkQueries).toBe(0);
  } finally {
    setSystemTime();
    database.close();
  }
});
test("a fresh daemon instance does not resurrect a repository removed from SQLite by stale TOML", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const seeded = new Repositories(database);
    seeded.upsertRepository(repository);
    expect(seeded.removeRepository(repository.id)).toBeTrue();

    const freshDaemon = new Repositories(database);
    let refreshes = 0;
    await dispatchDaemonWebhook(
      freshDaemon,
      {
        refreshCi: async () => {
          refreshes += 1;
          return {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            reviewConfigId: repository.reviewConfigId,
            policyDigest: repository.policyDigest,
            status: "PASSED",
          };
        },
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      {
        deliveryId: "stale-toml",
        event: "pull_request",
        payload: {
          repository: {
            id: repository.externalId,
            full_name: repository.externalId,
            html_url: "https://github.com/acme/widget",
          },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );

    expect(refreshes).toBe(0);
    expect(freshDaemon.listEnabledRepositories()).toEqual([]);
  } finally {
    database.close();
  }
});
/** The claim token of the job's latest run: what the review worker aborts a run by. */
const latestRunId = (database: ParangDatabase, jobId: string): string =>
  database.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1")
    .get(jobId)!.id;

test("daemon heartbeat stops benignly when a closed pull request revokes a held review claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();

    let heartbeatCalls = 0;
    const heartbeatReviewJob = repositories.heartbeatReviewJob.bind(repositories);
    repositories.heartbeatReviewJob = (jobId, claimToken, leaseMs) => {
      heartbeatCalls += 1;
      return heartbeatReviewJob(jobId, claimToken, leaseMs);
    };
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const diagnostics: unknown[] = [];
    const aborts: Array<{ claimToken: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      abortReviewJob: (claimToken, reason) => aborts.push({ claimToken, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await executionStarted;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "CANCELLED");
    for (let attempt = 0; attempt < 20 && heartbeatCalls < 2; attempt += 1) await Bun.sleep(2);

    expect(heartbeatCalls).toBeGreaterThanOrEqual(2);
    const callsAfterRevocation = heartbeatCalls;
    await Bun.sleep(5);
    expect(heartbeatCalls).toBe(callsAfterRevocation);
    expect(diagnostics).toEqual([]);
    expect(aborts).toEqual([{ claimToken: latestRunId(database, queued!.id), reason: "review claim revoked" }]);
    releaseExecution();
    await stop();

    expect(
      database.sqlite
        .query<{ state: string; finished_at: string | null }, [string]>(
          "SELECT state, finished_at FROM review_jobs WHERE id = ?",
        )
        .get(queued!.id),
    ).toMatchObject({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("daemon heartbeat aborts held execution when the requested head supersedes its claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const aborts: Array<{ claimToken: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      abortReviewJob: (claimToken, reason) => aborts.push({ claimToken, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await executionStarted;
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "d".repeat(40),
      source: "poll",
    });
    for (let attempt = 0; attempt < 20 && aborts.length === 0; attempt += 1) await Bun.sleep(2);
    expect(aborts).toEqual([{ claimToken: latestRunId(database, queued!.id), reason: "review claim revoked" }]);
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});

test("daemon heartbeat keeps held execution when its review request is cleared", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const aborts: Array<{ claimToken: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      abortReviewJob: (claimToken, reason) => aborts.push({ claimToken, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await executionStarted;
    repositories.clearReviewRequest(repository.id, 8, "request removed", headSha);
    for (let attempt = 0; attempt < 20 && aborts.length === 0; attempt += 1) await Bun.sleep(2);
    // A projection-only clear does not revoke the exact-head claim.
    expect(aborts).toEqual([]);
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id),
    ).toEqual({ state: "RUNNING" });
    releaseExecution();
    await stop();
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id),
    ).toEqual({ state: "COMPLETED" });
  } finally {
    database.close();
  }
});
test("daemon diagnoses an expired heartbeat lease without leaking from its timer", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();

    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await executionStarted;
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", queued!.id);
    for (let attempt = 0; attempt < 20 && diagnostics.length === 0; attempt += 1) await Bun.sleep(2);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      component: "review-worker",
      error: expect.objectContaining({ message: `Review job ${queued!.id} lease expired` }),
    });
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});

test("daemon diagnoses a live-claim heartbeat failure without throwing from its timer", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);

    let heartbeatCalls = 0;
    const heartbeatReviewJob = repositories.heartbeatReviewJob.bind(repositories);
    repositories.heartbeatReviewJob = (jobId, claimToken, leaseMs) => {
      heartbeatCalls += 1;
      if (heartbeatCalls > 1) throw new Error("heartbeat storage failure");
      return heartbeatReviewJob(jobId, claimToken, leaseMs);
    };
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await executionStarted;
    for (let attempt = 0; attempt < 20 && diagnostics.length === 0; attempt += 1) await Bun.sleep(2);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      component: "review-worker",
      error: expect.objectContaining({ message: "heartbeat storage failure" }),
    });
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});
test("lifecycle does not bypass normalized ingress for pull-request review requeue", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const complete = (): void => {
      const job = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      const claimed = job && repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected claimed review");
      repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    };
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const review = (deliveryId: string, action: string, state: string, commit = headSha) => ({
      deliveryId,
      event: "pull_request_review",
      payload: {
        action,
        repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha } },
        review: { state, commit_id: commit },
      },
    });
    complete();
    await dispatchDaemonWebhook(repositories, runtime, review("approved", "submitted", "approved"));
    await dispatchDaemonWebhook(repositories, runtime, review("approved", "submitted", "approved"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, runtime, review("dismissed", "dismissed", "dismissed"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    for (const event of [
      review("stale", "submitted", "approved", "c".repeat(40)),
      review("irrelevant-action", "edited", "approved"),
      review("irrelevant-state", "submitted", "commented"),
      { deliveryId: "malformed", event: "pull_request_review", payload: { action: "submitted" } },
    ])
      await dispatchDaemonWebhook(repositories, runtime, event);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("webhook claims are heartbeated and stale owners cannot complete", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    let beginRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      beginRefresh = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshes = 0;
    const runtime = {
      automaticReviewEligibility: async () => ({
        requested: true,
        requestEpoch: "2026-08-25T00:00:00.000Z",
        requestAuthority: "assignment" as const,
      }),
      refreshCi: async () => {
        refreshes += 1;
        beginRefresh();
        await refreshHeld;
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          status: "PENDING" as const,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      webhookClaimLeaseMs: 8,
      webhookHeartbeatIntervalMs: 1,
    };
    const webhook = {
      deliveryId: "heartbeated",
      event: "pull_request",
      payload: {
        repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };
    // Keep the real heartbeat timer, but do not make its first tick race an
    // eight-millisecond wall-clock deadline on a preempted test process.
    const started = Date.now();
    setSystemTime(started);
    const heartbeat = repositories.heartbeatWebhookDeliveryClaim.bind(repositories);
    const renewed = Promise.withResolvers<void>();
    repositories.heartbeatWebhookDeliveryClaim = (...args) => {
      heartbeat(...args);
      renewed.resolve();
    };
    const dispatch = dispatchDaemonWebhook(repositories, runtime, webhook);
    await refreshStarted;
    await renewed.promise;
    setSystemTime(started + 20);
    const claim = database.sqlite
      .query<{ claim_expires_at: string }, [string]>(
        "SELECT claim_expires_at FROM webhook_deliveries WHERE delivery_id = ?",
      )
      .get(webhook.deliveryId);
    expect(Date.parse(claim!.claim_expires_at)).toBeGreaterThan(Date.now());
    await dispatchDaemonWebhook(repositories, runtime, webhook);
    expect(refreshes).toBe(1);
    releaseRefresh();
    await dispatch;
    await dispatchDaemonWebhook(repositories, runtime, webhook);
    expect(refreshes).toBe(1);

    const revoked = Promise.withResolvers<void>();
    repositories.heartbeatWebhookDeliveryClaim = (deliveryId, claimToken, leaseMs) => {
      repositories.releaseWebhookDeliveryClaim(deliveryId, claimToken);
      revoked.resolve();
      heartbeat(deliveryId, claimToken, leaseMs);
    };
    const lost = { ...webhook, deliveryId: "lost-heartbeat" };
    await expect(
      dispatchDaemonWebhook(
        repositories,
        {
          ...runtime,
          refreshCi: async () => {
            await revoked.promise;
            return undefined;
          },
        },
        lost,
      ),
    ).rejects.toThrow("claim is no longer current");
    repositories.heartbeatWebhookDeliveryClaim = heartbeat;
    await dispatchDaemonWebhook(repositories, runtime, lost);
    expect(refreshes).toBe(2);
  } finally {
    setSystemTime();
    database.close();
  }
});

test("periodic GitHub observation failures do not stop review scheduling", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PENDING",
      undefined,
      baseReviewJobIdentity(baseSha, repository.reviewConfigId),
    );
    const diagnostics: unknown[] = [];
    let refreshCalls = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshCalls += 1;
        throw new Error("GitHub check-runs pagination failed");
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await Bun.sleep(20);

    expect(refreshCalls).toBeGreaterThan(1);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        component: "reconciliation",
        error: expect.objectContaining({ message: "Repository repo-1: GitHub check-runs pagination failed" }),
      }),
    );
    await stop();
  } finally {
    database.close();
  }
});

test("completed-review discovery continues while review controllers are active", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    let executionStarted = false;
    let completedReviewScans = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      discoverCompletedReviews: async () => {
        completedReviewScans += 1;
        return [];
      },
      reconciliationIntervalMs: 2,
      reviewPollIntervalMs: 2,
    });

    await stop.startupReady;
    for (let attempt = 0; !executionStarted && attempt < 40; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    const scansAtExecutionStart = completedReviewScans;
    for (let attempt = 0; completedReviewScans === scansAtExecutionStart && attempt < 40; attempt += 1)
      await Bun.sleep(5);
    expect(completedReviewScans).toBeGreaterThan(scansAtExecutionStart);

    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
  } finally {
    database.close();
  }
});

test("review polling claims queued work during slow remote reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    let executionStarted = false;
    let completedReviewScans = 0;
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    const remoteStarted = Promise.withResolvers<void>();
    const releaseRemote = Promise.withResolvers<void>();
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      discoverCompletedReviews: async () => {
        completedReviewScans += 1;
        if (completedReviewScans > 1) {
          remoteStarted.resolve();
          await releaseRemote.promise;
        }
        return [];
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });

    await stop.startupReady;
    await remoteStarted.promise;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    for (let attempt = 0; !executionStarted && attempt < 40; attempt += 1) await Bun.sleep(5);

    expect(executionStarted).toBeTrue();
    execution.resolve({ verdict: "APPROVED", detail: {} });
    releaseRemote.resolve();
    await stop();
  } finally {
    database.close();
  }
});

test("remote reconciliation stays responsive while an exact-owner review is active", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    let executionStarted = false;
    let completedReviewScans = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      discoverCompletedReviews: async () => {
        completedReviewScans += 1;
        return [];
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });
    await stop.startupReady;
    for (let attempt = 0; !executionStarted && attempt < 20; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    completedReviewScans = 0;
    for (let attempt = 0; completedReviewScans === 0 && attempt < 40; attempt += 1) await Bun.sleep(5);

    expect(completedReviewScans).toBeGreaterThan(0);
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
  } finally {
    database.close();
  }
});

for (const grouped of [false, true])
  for (const [seen, kept] of [
    ["the base the conflict was found against", true],
    ["another base", false],
  ] as const)
    test(`a ${grouped ? "grouped" : "single"} CI read whose observation fails to store, after it read the pull request against ${seen}, ${kept ? "keeps" : "removes"} the conflict found before`, async () => {
      const database = new ParangDatabase(":memory:");
      let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
      try {
        const repositories = new Repositories(database);
        seedRepositories(repositories, [{ ...repository, requirePassedCi: true }]);
        const stored = repositories.getRepository(repository.id);
        if (!stored?.reviewConfigId) throw new Error("expected current fixture policy");
        const foundBase = "b".repeat(40);
        const readBase = kept ? foundBase : "c".repeat(40);
        const requestEpoch = "2026-08-25T00:00:00.000Z";
        repositories.upsertReviewRequest({
          repositoryId: repository.id,
          pullRequestNumber: 81,
          headSha,
          source: "poll",
          requestedAt: requestEpoch,
          requestEpoch,
          requestAuthority: "assignment",
        });
        // CI has not passed yet, so every pass reads the head's checks.
        repositories.recordCiAndEnqueue(repository.id, 81, headSha, "PENDING", undefined, {
          baseSha: foundBase,
          reviewConfigId: stored.reviewConfigId,
        });
        // A request card has no review job to pin the base: the conflict carries the one it was found against.
        const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, 81, headSha);
        if (!authority || authority.baseSha !== null) throw new Error("expected a request card without a pinned base");
        expect(
          repositories.commitWaitingMergeabilityIfCurrent(authority, {
            headSha,
            baseSha: foundBase,
            mergeability: "CONFLICTING",
            observedAt: new Date().toISOString(),
          }),
        ).toBe("applied");
        // The read itself succeeds; storing what it read fails.
        const observation: CiObservation = {
          repositoryId: repository.id,
          pullRequestNumber: 81,
          headSha,
          baseSha: readBase,
          reviewConfigId: stored.reviewConfigId,
          requestAuthority: "assignment",
          requestEpoch,
          status: "PASSED",
        };
        let dispatched = 0;
        stop = startControlPlaneLifecycle(
          repositories,
          {
            reconciliationIntervalMs: 120_000,
            ...(grouped ? { refreshCiBatch: async () => new Map([[`81:${headSha}`, observation]]) } : {}),
            refreshCi: async () => observation,
          },
          async () => {
            dispatched++;
            throw new Error("fixture dispatcher failure");
          },
        );
        await stop.startupReady;
        expect(dispatched).toBe(1);
        const row = database.sqlite
          .query<{ mergeability: string | null; base_sha: string | null }, [number]>(
            "SELECT mergeability, base_sha FROM pull_request_mergeability_display_v1 WHERE pull_request_number = ?",
          )
          .get(81);
        expect(row?.mergeability ?? null).toBe(kept ? "CONFLICTING" : null);
      } finally {
        await stop?.();
        database.close();
      }
    });

const policyWakeupHead = (number: number): string => number.toString(16).padStart(40, "0");
const policyWakeupRequestEpoch = "2026-12-01T00:00:00.000Z";

function seedPolicyWakeupWaiting(
  repositories: Repositories,
  repositoryConfig: RepositoryConfig,
  numbers: readonly number[],
): void {
  for (const number of numbers) {
    const head = policyWakeupHead(number);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repositoryConfig.id,
      pullRequestNumber: number,
      headSha: head,
      source: "poll",
      requestedAt: policyWakeupRequestEpoch,
      requestEpoch: policyWakeupRequestEpoch,
    });
    recordCurrentCiSnapshot(
      repositories,
      repositoryConfig.id,
      number,
      head,
      "FAILED",
      undefined,
      false,
      "f".repeat(64),
    );
    recordCurrentCiSnapshot(
      repositories,
      repositoryConfig.id,
      number,
      head,
      "FAILED",
      undefined,
      false,
      "f".repeat(64),
    );
  }
}

const policyTestGateway: GhGateway = {
  verifyUser: async () => {
    throw new Error("unexpected GitHub user verification");
  },
  getPullRequest: async () => {
    throw new Error("unexpected GitHub pull request read");
  },
  getPullRequestChecks: async () => {
    throw new Error("unexpected GitHub checks read");
  },
  run: async () => {
    throw new Error("unexpected GitHub command");
  },
};

const policyTestRepositorySettings = {
  ...repositorySettings,
  externalId: `${repositorySettings.owner}/${repositorySettings.name}`,
};
const policyTestRepository = {
  ...repository,
  ...policyTestRepositorySettings,
  reviewConfigId: policyReviewConfigId(policyTestRepositorySettings, "github.com"),
};

async function relaxRepositoryPolicy(repositories: Repositories, id: string): Promise<boolean> {
  const api = createProductionRepositoryCliApi({
    config: { providers: {} },
    repositories,
    gateway: policyTestGateway,
    webhookUrl: "",
    webhookSecret: "",
  });
  const updated = await api.update!(id, { requirePassedCi: false });
  return updated.reviewsRequeued === true;
}

function policyWakeupRuntime(reads: Map<string, number>) {
  const observe = (repository: RepositoryConfig, pullRequestNumber: number, headSha: string): CiObservation => {
    reads.set(`${repository.id}:${pullRequestNumber}`, Date.now());
    if (repository.reviewConfigId === undefined) throw new Error("expected current repository review identity");
    return {
      repositoryId: repository.id,
      pullRequestNumber,
      headSha,
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      ...(repository.policyDigest === undefined ? {} : { policyDigest: repository.policyDigest }),
      status: "FAILED",
      running: false,
      ciFingerprint: "f".repeat(64),
    };
  };
  return {
    refreshCi: async (repository: RepositoryConfig, pullRequestNumber: number, headSha: string) =>
      observe(repository, pullRequestNumber, headSha),
    refreshCiBatch: async (
      repository: RepositoryConfig,
      pending: readonly { readonly pullRequestNumber: number; readonly headSha: string }[],
    ) =>
      new Map(
        pending.map((entry) => [
          `${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`,
          observe(repository, entry.pullRequestNumber, entry.headSha),
        ]),
      ),
    automaticReviewEligibility: async () => ({
      requested: true,
      requestEpoch: policyWakeupRequestEpoch,
      requestAuthority: "assignment" as const,
    }),
    resolvePullRequest: async (_repository: RepositoryConfig, pullRequestNumber: number) => {
      const description = createDescriptionObservationV1({ title: "Fixture", body: "Wakeup" });
      return {
        headSha: policyWakeupHead(pullRequestNumber),
        baseSha: "b".repeat(40),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        intentProjection: description.projection,
      };
    },
    reconciliationIntervalMs: 120_000,
  };
}

test("relaxing require passed CI wakes waiting requests across repositories without normal reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const secondSettings = {
      ...repositorySettings,
      id: "repo-2",
      externalId: "other/gadget",
      owner: "other",
      name: "gadget",
    };
    const secondRepository = {
      ...secondSettings,
      reviewConfigId: policyReviewConfigId(secondSettings, "github.com"),
      policyDigest: gjcReviewPolicyDigest(),
    };
    seedRepositories(repositories, [
      { ...policyTestRepository, requirePassedCi: true },
      { ...secondRepository, requirePassedCi: true },
    ]);
    const numbers = [1, 2, 3, 4, 5] as const;
    seedPolicyWakeupWaiting(repositories, policyTestRepository, numbers);
    seedPolicyWakeupWaiting(repositories, secondRepository, numbers);
    const initialIdentities = new Map([
      [policyTestRepository.id, repositories.getRepository(policyTestRepository.id)!.reviewConfigId],
      [secondRepository.id, repositories.getRepository(secondRepository.id)!.reviewConfigId],
    ]);
    const reads = new Map<string, number>();
    stop = startControlPlaneLifecycle(repositories, policyWakeupRuntime(reads));
    await stop.startupReady;
    reads.clear();
    const saveStartedAt = Date.now();
    expect(await relaxRepositoryPolicy(repositories, policyTestRepository.id)).toBe(false);
    expect(await relaxRepositoryPolicy(repositories, secondRepository.id)).toBe(false);
    const savedAt = Date.now();
    const jobs = () =>
      database.sqlite
        .query<
          {
            repository_id: string;
            pull_request_number: number;
            state: string;
            review_config_id: string;
            request_authority: string;
          },
          []
        >(
          "SELECT repository_id, pull_request_number, state, review_config_id, request_authority FROM review_jobs ORDER BY repository_id, pull_request_number",
        )
        .all();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (reads.size < 10 || jobs().length < 10)) await Bun.sleep(10);
    expect([...reads.keys()].sort()).toEqual(
      [policyTestRepository.id, secondRepository.id].flatMap((id) => numbers.map((number) => `${id}:${number}`)).sort(),
    );
    const firstReadAt = Math.min(...reads.values());
    expect(firstReadAt).toBeGreaterThanOrEqual(saveStartedAt);
    expect(firstReadAt - savedAt).toBeLessThan(10_000);
    const queued = jobs();
    expect(queued).toHaveLength(10);
    expect(queued.every((job) => job.state === "QUEUED" && job.request_authority === "assignment")).toBeTrue();
    for (const currentRepository of [policyTestRepository, secondRepository]) {
      const stored = repositories.getRepository(currentRepository.id)!;
      expect(stored).toMatchObject({
        requirePassedCi: false,
        reviewConfigId: initialIdentities.get(currentRepository.id),
      });
      const repositoryJobs = queued.filter((job) => job.repository_id === currentRepository.id);
      expect(repositoryJobs.map((job) => job.pull_request_number)).toEqual([...numbers]);
      expect(repositoryJobs.every((job) => job.review_config_id === stored.reviewConfigId)).toBeTrue();
    }
  } finally {
    await stop?.();
    database.close();
  }
}, 30_000);

test("relaxation wakeup completes at its high-water mark with newer active requests present", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...policyTestRepository, requirePassedCi: true }]);
    seedPolicyWakeupWaiting(repositories, policyTestRepository, [1, 2, 3, 4]);
    const reads = new Map<string, number>();
    stop = startControlPlaneLifecycle(repositories, policyWakeupRuntime(reads));
    await stop.startupReady;
    reads.clear();
    expect(await relaxRepositoryPolicy(repositories, policyTestRepository.id)).toBe(false);
    seedPolicyWakeupWaiting(repositories, policyTestRepository, [5, 6, 7, 8]);
    const wakeupCount = () =>
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM repository_policy_wakeups_v1").get()
        ?.count ?? -1;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && reads.size < 4) await Bun.sleep(10);
    expect([...reads.keys()].sort()).toEqual(
      [1, 2, 3, 4].map((number) => `${policyTestRepository.id}:${number}`).sort(),
    );
    const completionDeadline = Date.now() + 3_000;
    while (Date.now() < completionDeadline && wakeupCount() > 0) await Bun.sleep(10);
    expect(wakeupCount()).toBe(0);
    expect(
      database.sqlite
        .query<{ pull_request_number: number }, []>(
          "SELECT pull_request_number FROM review_jobs ORDER BY pull_request_number",
        )
        .all()
        .map((row) => row.pull_request_number),
    ).toEqual([1, 2, 3, 4]);
  } finally {
    await stop?.();
    database.close();
  }
}, 30_000);

test("daemon restart resumes a persisted relaxation wakeup for backed-off waiting requests", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-policy-wakeup-"));
  const path = join(directory, "state.sqlite");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  let database: ParangDatabase | undefined;
  try {
    const first = new ParangDatabase(path);
    let relaxedIdentity: string | undefined;
    try {
      const repositories = new Repositories(first);
      markLocalReady(repositories);
      seedRepositories(repositories, [{ ...policyTestRepository, requirePassedCi: true }]);
      seedPolicyWakeupWaiting(repositories, policyTestRepository, [1, 2, 3, 4, 5]);
      expect(await relaxRepositoryPolicy(repositories, policyTestRepository.id)).toBe(false);
      relaxedIdentity = repositories.getRepository(policyTestRepository.id)!.reviewConfigId;
      expect(first.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
        count: 0,
      });
    } finally {
      first.close();
    }
    database = new ParangDatabase(path);
    const repositories = new Repositories(database);
    const reloaded = repositories.getRepository(policyTestRepository.id)!;
    expect(reloaded).toMatchObject({ requirePassedCi: false, reviewConfigId: relaxedIdentity });
    const reads = new Map<string, number>();
    stop = startControlPlaneLifecycle(repositories, policyWakeupRuntime(reads));
    await stop.startupReady;
    const jobs = () =>
      database!.sqlite
        .query<{ pull_request_number: number; state: string; review_config_id: string; request_authority: string }, []>(
          "SELECT pull_request_number, state, review_config_id, request_authority FROM review_jobs ORDER BY pull_request_number",
        )
        .all();
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (reads.size < 5 || jobs().length < 5)) await Bun.sleep(10);
    expect(reads.size).toBe(5);
    expect(reads.has(`${policyTestRepository.id}:5`)).toBeTrue();
    const queued = jobs();
    expect(queued.map((job) => job.pull_request_number)).toEqual([1, 2, 3, 4, 5]);
    expect(
      queued.every(
        (job) =>
          job.state === "QUEUED" &&
          job.review_config_id === reloaded.reviewConfigId &&
          job.request_authority === "assignment",
      ),
    ).toBeTrue();
  } finally {
    await stop?.();
    database?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

test("policy relaxation preserves a held running review execution without restart or duplicate run", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
  const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    seedRepositories(repositories, [{ ...policyTestRepository, requirePassedCi: true }]);
    const stored = repositories.getRepository(policyTestRepository.id)!;
    if (stored.reviewConfigId === undefined) throw new Error("expected stored repository review identity");
    const job = repositories.recordCiAndEnqueue(
      policyTestRepository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, stored.reviewConfigId),
    );
    if (!job) throw new Error("expected a queued review job");
    let executionStarted = false;
    stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      reconciliationIntervalMs: 120_000,
      reviewPollIntervalMs: 120_000,
      reviewHeartbeatIntervalMs: 10_000,
    });
    for (let attempt = 0; !executionStarted && attempt < 2_000; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    const running = database.sqlite
      .query<{ id: string; claim_token: string }, [string]>(
        "SELECT id, claim_token FROM review_jobs WHERE id = ? AND state = 'RUNNING'",
      )
      .get(job.id);
    if (!running?.claim_token) throw new Error("expected a running review claim");
    const jobBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id);
    const runBefore = database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claim_token);
    expect(await relaxRepositoryPolicy(repositories, policyTestRepository.id)).toBe(false);
    expect(repositories.getRepository(policyTestRepository.id)).toMatchObject({
      requirePassedCi: false,
      reviewConfigId: stored.reviewConfigId,
    });
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id)).toEqual(jobBefore);
    expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(running.claim_token)).toEqual(runBefore);
    await Bun.sleep(25);
    expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(job.id)).toEqual(jobBefore);
    expect(
      database.sqlite
        .query<{ jobs: number; runs: number }, []>(
          "SELECT (SELECT COUNT(*) FROM review_jobs) AS jobs, (SELECT COUNT(*) FROM review_runs) AS runs",
        )
        .get(),
    ).toEqual({ jobs: 1, runs: 1 });
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop?.();
    database.close();
  }
}, 30_000);

test("#438: startup policy rotation auto-admits exactly one assignment review from a new proof-bound PASSED dispatch", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const config: ParangConfig = { providers: {} };
    const settings = {
      ...policyTestRepositorySettings,
      id: "queue-438-dispatch",
      externalId: "acme/queue-438-dispatch",
      requirePassedCi: true,
      enabled: true,
      githubHost: "github.com",
    };
    const oldConfigId = "c".repeat(64);
    const oldPolicyDigest = "9".repeat(64);
    const requestEpoch = "2026-12-19T17:50:00.000Z";
    repositories.upsertRepository({
      ...policyTestRepository,
      ...settings,
      reviewConfigId: oldConfigId,
      policyDigest: oldPolicyDigest,
    });
    const stored = repositories.getRepository(settings.id);
    if (!stored) throw new Error("expected queue #438 dispatch repository");
    const targetConfigId = policyReviewConfigId(stored, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    expect(targetConfigId).not.toBe(oldConfigId);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const oldJob = repositories.recordCiAndEnqueue(
      settings.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha,
        reviewConfigId: oldConfigId,
        policyDigest: oldPolicyDigest,
        requestEpoch,
        ...reviewDescriptionIdentity,
      },
      false,
      false,
      0,
      "1".repeat(64),
      { reviewConfigId: oldConfigId, policyDigest: oldPolicyDigest, ...ciProof("SUCCESS", "SATISFIED") },
      "assignment",
    );
    if (!oldJob) throw new Error("expected old proof-bound queued job");
    // Model the pre-migration 122 snapshot: the old queued job predates proof columns.
    database.sqlite
      .query(
        "UPDATE ci_snapshots SET ci_evaluator_version = NULL, rollup_state = NULL, ci_policy_result = NULL, ci_activity = NULL WHERE repository_id = ? AND pull_request_number = ?",
      )
      .run(settings.id, 7);
    expect(
      database.sqlite
        .query(
          "SELECT ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(settings.id, 7),
    ).toEqual({ ci_evaluator_version: null, rollup_state: null, ci_policy_result: null });

    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.getRepository(settings.id)).toMatchObject({
      reviewConfigId: targetConfigId,
      policyDigest,
    });
    const targetJobs = () =>
      database.sqlite
        .query<
          {
            id: string;
            state: string;
            request_authority: string;
            request_epoch: string | null;
            policy_digest: string | null;
          },
          [string, string]
        >(
          "SELECT id, state, request_authority, request_epoch, policy_digest FROM review_jobs WHERE repository_id = ? AND review_config_id = ? ORDER BY rowid",
        )
        .all(settings.id, targetConfigId);
    const activeJobCount = () =>
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(settings.id)!.count;
    expect(targetJobs()).toEqual([]);

    const dispatcher = createProductionPassedReviewDispatcher(repositories, policyDigest);
    const observation = {
      ...reviewObservationIdentity(settings.id, 7, headSha, baseSha, targetConfigId),
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      sourceUrl: "https://ci.example/queue-438",
      reviewRequestAt: requestEpoch,
      ciFingerprint: "2".repeat(64),
      ...ciProof("SUCCESS", "SATISFIED"),
    };
    await dispatcher(observation);
    const first = targetJobs();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      state: "QUEUED",
      request_authority: "assignment",
      request_epoch: requestEpoch,
      policy_digest: policyDigest,
    });
    expect(activeJobCount()).toBe(1);

    await dispatcher({ ...observation, ciFingerprint: "3".repeat(64) });
    expect(targetJobs()).toHaveLength(1);
    expect(targetJobs()[0]?.id).toBe(first[0]?.id);
    expect(activeJobCount()).toBe(1);

    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({
      id: first[0]?.id,
      state: "RUNNING",
      requestAuthority: "assignment",
      requestEpoch,
    });
    if (!claimed) throw new Error("expected dispatched review claim");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: claimed.id,
    });
    await dispatcher({ ...observation, ciFingerprint: "4".repeat(64) });
    expect(targetJobs()).toHaveLength(1);
    expect(activeJobCount()).toBe(0);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("#438: dispatcher restores assignment authority and request epoch from the open review request projection", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const config: ParangConfig = { providers: {} };
    const settings = {
      ...policyTestRepositorySettings,
      id: "queue-438-projection",
      externalId: "acme/queue-438-projection",
      requirePassedCi: true,
      enabled: true,
      githubHost: "github.com",
    };
    const oldConfigId = "c".repeat(64);
    const oldPolicyDigest = "9".repeat(64);
    const requestEpoch = "2026-12-19T17:50:00.000Z";
    repositories.upsertRepository({
      ...policyTestRepository,
      ...settings,
      reviewConfigId: oldConfigId,
      policyDigest: oldPolicyDigest,
    });
    const stored = repositories.getRepository(settings.id);
    if (!stored) throw new Error("expected queue #438 projection repository");
    const targetConfigId = policyReviewConfigId(stored, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    expect(targetConfigId).not.toBe(oldConfigId);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.getRepository(settings.id)).toMatchObject({
      reviewConfigId: targetConfigId,
      policyDigest,
    });
    const observation = {
      ...reviewObservationIdentity(settings.id, 7, headSha, baseSha, targetConfigId),
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      ciFingerprint: "2".repeat(64),
      ...ciProof("SUCCESS", "SATISFIED"),
    };
    expect(withReviewAdmissionAuthority(repositories, observation)).toMatchObject({
      requestAuthority: "assignment",
      requestEpoch,
      reviewRequestAt: requestEpoch,
    });
    await createProductionPassedReviewDispatcher(repositories, policyDigest)(observation);
    const jobs = database.sqlite
      .query<
        {
          id: string;
          state: string;
          request_authority: string;
          request_epoch: string | null;
          policy_digest: string | null;
        },
        [string, string]
      >(
        "SELECT id, state, request_authority, request_epoch, policy_digest FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
      )
      .all(settings.id, targetConfigId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      state: "QUEUED",
      request_authority: "assignment",
      request_epoch: requestEpoch,
      policy_digest: policyDigest,
    });
  } finally {
    database.close();
  }
});

test("#438: automatic discovery refreshes a rotated assignment request and the dispatcher registers a replacement review", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startControlPlaneLifecycle> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const config: ParangConfig = { providers: {} };
    const settings = {
      ...policyTestRepositorySettings,
      id: "queue-438-discovery",
      externalId: "acme/queue-438-discovery",
      requirePassedCi: true,
      enabled: true,
      githubHost: "github.com",
    };
    const oldConfigId = "c".repeat(64);
    const oldPolicyDigest = "9".repeat(64);
    const requestEpoch = "2026-12-19T17:50:00.000Z";
    repositories.upsertRepository({
      ...policyTestRepository,
      ...settings,
      reviewConfigId: oldConfigId,
      policyDigest: oldPolicyDigest,
    });
    const stored = repositories.getRepository(settings.id);
    if (!stored) throw new Error("expected queue #438 discovery repository");
    const targetConfigId = policyReviewConfigId(stored, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    expect(targetConfigId).not.toBe(oldConfigId);
    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.getRepository(settings.id)).toMatchObject({
      reviewConfigId: targetConfigId,
      policyDigest,
    });
    const observation = {
      ...reviewObservationIdentity(settings.id, 7, headSha, baseSha, targetConfigId),
      repositoryId: settings.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED" as const,
      requestAuthority: "assignment" as const,
      requestEpoch,
      reviewRequestAt: requestEpoch,
      ciFingerprint: "2".repeat(64),
      ...ciProof("SUCCESS", "SATISFIED"),
    };
    stop = startControlPlaneLifecycle(
      repositories,
      {
        reconciliationIntervalMs: 120_000,
        discoverOpenPullRequests: async () => [
          {
            repositoryId: settings.id,
            pullRequestNumber: 7,
            headSha,
            status: "PENDING" as const,
            requestAuthority: "assignment" as const,
            requestEpoch,
            reviewRequestAt: requestEpoch,
          },
        ],
        refreshCi: async () => observation,
      },
      createProductionPassedReviewDispatcher(repositories, policyDigest),
    );
    await stop.startupReady;
    await stop();
    stop = undefined;
    const jobs = database.sqlite
      .query<
        {
          id: string;
          state: string;
          request_authority: string;
          request_epoch: string | null;
          policy_digest: string | null;
        },
        [string, string]
      >(
        "SELECT id, state, request_authority, request_epoch, policy_digest FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
      )
      .all(settings.id, targetConfigId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      state: "QUEUED",
      request_authority: "assignment",
      request_epoch: requestEpoch,
      policy_digest: policyDigest,
    });
    expect(repositories.listOpenReviewRequests(settings.id)).toMatchObject([
      {
        pullRequestNumber: 7,
        headSha,
        requestAuthority: "assignment",
        requestEpoch,
        requestedAt: requestEpoch,
      },
    ]);
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: jobs[0]?.id,
      state: "RUNNING",
      requestAuthority: "assignment",
      requestEpoch,
    });
  } finally {
    await stop?.();
    database.close();
  }
});

function seedDaemonQueue438A5ToA6Fixture() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const settings = {
    ...policyTestRepositorySettings,
    id: "queue-438-a5-a6-dispatch",
    externalId: "acme/queue-438-a5-a6-dispatch",
    requirePassedCi: true,
    enabled: true,
    githubHost: "github.com",
  };
  const a5ConfigId = policyReviewConfigId({ ...policyTestRepository, ...settings }, "github.com");
  const a5PolicyDigest = gjcReviewPolicyDigest();
  const a6PolicyDigest = canonicalJsonSha256({
    axes: ["A1", "A2", "A3", "A4", "A5", "A6"],
    from: a5PolicyDigest,
    reviewPolicy: "A5->A6",
  } as unknown as JsonValue);
  const a6ConfigId = canonicalJsonSha256({
    from: a5ConfigId,
    githubHost: "github.com",
    policyDigest: a6PolicyDigest,
    reviewConfig: "A5->A6",
  } as unknown as JsonValue);
  expect(a6ConfigId).not.toBe(a5ConfigId);
  expect(a6PolicyDigest).not.toBe(a5PolicyDigest);
  repositories.upsertRepository({
    ...policyTestRepository,
    ...settings,
    reviewConfigId: a5ConfigId,
    policyDigest: a5PolicyDigest,
  });
  const stored = repositories.getRepository(settings.id);
  if (!stored) throw new Error("expected queue #438 A5 to A6 dispatch repository");
  expect(stored.reviewConfigId).toBe(a5ConfigId);
  const requestEpoch = "2026-12-19T17:50:00.000Z";
  repositories.upsertReviewRequest({
    repositoryId: settings.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestAuthority: "assignment",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  const oldJob = repositories.recordCiAndEnqueue(
    settings.id,
    7,
    headSha,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId: a5ConfigId,
      policyDigest: a5PolicyDigest,
      requestEpoch,
      ...reviewDescriptionIdentity,
    },
    false,
    false,
    0,
    "1".repeat(64),
    { reviewConfigId: a5ConfigId, policyDigest: a5PolicyDigest, ...ciProof("SUCCESS", "SATISFIED") },
    "assignment",
  );
  if (!oldJob) throw new Error("expected A5 proof-bound queued job");
  return {
    database,
    repositories,
    settings,
    headSha,
    baseSha,
    requestEpoch,
    oldJob,
    a5ConfigId,
    a5PolicyDigest,
    a6ConfigId,
    a6PolicyDigest,
  };
}

function daemonQueue438A6Observation(
  fixture: ReturnType<typeof seedDaemonQueue438A5ToA6Fixture>,
  ciFingerprint = "2".repeat(64),
) {
  return {
    ...reviewObservationIdentity(fixture.settings.id, 7, fixture.headSha, fixture.baseSha, fixture.a6ConfigId),
    policyDigest: fixture.a6PolicyDigest,
    repositoryId: fixture.settings.id,
    pullRequestNumber: 7,
    headSha: fixture.headSha,
    status: "PASSED" as const,
    sourceUrl: "https://ci.example/queue-438-a5-a6",
    reviewRequestAt: fixture.requestEpoch,
    ciFingerprint,
    ...ciProof("SUCCESS", "SATISFIED"),
  };
}

test("#438: A5->A6 rotation rejects A5-only dispatch and admits exactly one A6 review", async () => {
  const fixture = seedDaemonQueue438A5ToA6Fixture();
  const { database, repositories, settings, headSha, a6ConfigId, a6PolicyDigest } = fixture;
  try {
    expect(
      database.sqlite
        .query(
          "SELECT ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(settings.id),
    ).toEqual({ ci_evaluator_version: 1, rollup_state: "SUCCESS", ci_policy_result: "SATISFIED" });
    expect(repositories.reconcileRepositoryPolicy(settings.id, a6ConfigId, a6PolicyDigest)).toBeTrue();
    expect(repositories.getRepository(settings.id)).toMatchObject({
      reviewConfigId: a6ConfigId,
      policyDigest: a6PolicyDigest,
    });
    const targetJobs = () =>
      database.sqlite
        .query<
          {
            id: string;
            state: string;
            request_authority: string;
            request_epoch: string | null;
            policy_digest: string | null;
          },
          [string, string]
        >(
          "SELECT id, state, request_authority, request_epoch, policy_digest FROM review_jobs WHERE repository_id = ? AND review_config_id = ? ORDER BY rowid",
        )
        .all(settings.id, a6ConfigId);
    const activeJobCount = () =>
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(settings.id)!.count;
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING') AND review_config_id <> ?",
        )
        .get(settings.id, a6ConfigId),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();

    const dispatcher = createProductionPassedReviewDispatcher(repositories, a6PolicyDigest);
    await dispatcher(daemonQueue438A6Observation(fixture));
    const first = targetJobs();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      state: "QUEUED",
      request_authority: "assignment",
      request_epoch: fixture.requestEpoch,
      policy_digest: a6PolicyDigest,
    });
    expect(activeJobCount()).toBe(1);

    await dispatcher(daemonQueue438A6Observation(fixture));
    expect(targetJobs()).toHaveLength(1);
    expect(targetJobs()[0]?.id).toBe(first[0]?.id);
    await dispatcher(daemonQueue438A6Observation(fixture, "3".repeat(64)));
    expect(targetJobs()).toHaveLength(1);
    expect(targetJobs()[0]?.id).toBe(first[0]?.id);
    expect(activeJobCount()).toBe(1);
    expect(
      database.sqlite
        .query(
          "SELECT status, review_config_id, policy_digest, ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = 7 ORDER BY rowid DESC LIMIT 1",
        )
        .get(settings.id),
    ).toEqual({
      status: "PASSED",
      review_config_id: a6ConfigId,
      policy_digest: a6PolicyDigest,
      ci_evaluator_version: 1,
      rollup_state: "SUCCESS",
      ci_policy_result: "SATISFIED",
    });

    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({
      id: first[0]?.id,
      state: "RUNNING",
      requestAuthority: "assignment",
      requestEpoch: fixture.requestEpoch,
      reviewConfigId: a6ConfigId,
      policyDigest: a6PolicyDigest,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ?")
        .get(first[0]!.id),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

test("#438: A5->A6 rotation preserves an operator stop across new A6 dispatches", async () => {
  const fixture = seedDaemonQueue438A5ToA6Fixture();
  const { database, repositories, settings, oldJob, a6ConfigId, a6PolicyDigest } = fixture;
  try {
    expect(repositories.cancelDashboardJob(oldJob.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: oldJob.id,
    });
    expect(repositories.reconcileRepositoryPolicy(settings.id, a6ConfigId, a6PolicyDigest)).toBeTrue();
    expect(repositories.claimNextReviewJob()).toBeNull();
    const dispatcher = createProductionPassedReviewDispatcher(repositories, a6PolicyDigest);
    await dispatcher(daemonQueue438A6Observation(fixture));
    await dispatcher(daemonQueue438A6Observation(fixture, "3".repeat(64)));
    expect(
      database.sqlite
        .query<{ count: number }, [string, string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND review_config_id = ?",
        )
        .get(settings.id, a6ConfigId),
    ).toEqual({ count: 0 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(settings.id),
    ).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE repository_id = ? AND event_type = 'review.operator_stopped'",
        )
        .get(settings.id),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE repository_id = ? AND event_type = 'review.operator_stop_released'",
        )
        .get(settings.id),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});
