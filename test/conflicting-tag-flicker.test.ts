import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CiReadOptions,
  type ControlPlaneRuntime,
  type DiscoveryPass,
  dispatchDaemonWebhook,
  startDaemonLifecycle,
} from "../src/cli/daemon/lifecycle.js";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import {
  CoherentPullRequestObservationError,
  type CoherentPullRequestObservationFailure,
  createDescriptionObservationV1,
} from "../src/github-user/pr-intent.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  WAITING_MERGEABILITY_MAX_AGE_MS,
  WAITING_MERGEABILITY_POLL_CYCLE_SIZE,
} from "../src/storage/repository-types.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

// The daemon's default poll interval (`PARANG_POLL_INTERVAL_MS` in src/cli/daemon/run.ts),
// which is also the cadence of its reconciliation passes.
const DEFAULT_POLL_INTERVAL_MS = 120_000;
// How long a conflict that a pass of that daemon committed stays on its card.
const DEFAULT_LIFETIME_MS = WAITING_MERGEABILITY_POLL_CYCLE_SIZE * DEFAULT_POLL_INTERVAL_MS;

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const requestEpoch = "2026-12-01T00:00:00.000Z";
const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
  reviewConfigId: "c".repeat(64),
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: true,
};
const pullRequest = {
  number: 7,
  headRefOid: headSha,
  baseRefOid: baseSha,
  baseRefName: "main",
  title: "Conflicting fixture",
  body: "Conflicting fixture body",
  authorLogin: "contributor",
  requestedReviewers: ["reviewer"],
  state: "OPEN" as const,
  isDraft: false,
  // GitHub reports the conflict on every read of this pull request.
  mergeable: "CONFLICTING" as "CONFLICTING" | "MERGEABLE" | "UNKNOWN",
};

const databases: ParangDatabase[] = [];
afterEach(() => {
  setSystemTime();
  for (const database of databases.splice(0)) database.close();
});

/**
 * An open, requested pull request with a real merge conflict whose required CI
 * never starts: every authenticated read returns CONFLICTING and pending checks.
 */
async function conflictingRequestFixture(databasePath = ":memory:", metrics?: ControlPlaneMetrics) {
  const database = new ParangDatabase(databasePath);
  databases.push(database);
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  let duringRead = () => {};
  let duringGet = () => {};
  let mergeable = pullRequest.mergeable;
  let failure: Error | undefined;
  let checksFailure: Error | undefined;
  let readTakesMs = 0;
  let base = baseSha;
  let failedCi = false;
  let ciReads = 0;
  const gateway = {
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    getPullRequest: async () => {
      duringGet();
      if (failure) throw failure;
      return { ...pullRequest, baseRefOid: base, mergeable };
    },
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
    getPullRequestReviews: async () => [],
    getCoherentPullRequestObservation: async () => {
      ciReads += 1;
      duringRead();
      if (failure) throw failure;
      if (checksFailure) throw checksFailure;
      return {
        pullRequest: { ...pullRequest, baseRefOid: base, mergeable },
        checks: ciRollupChecks(failedCi ? "FAILURE" : "PENDING", [
          {
            name: "CI",
            state: failedCi ? "FAILURE" : "PENDING",
            bucket: failedCi ? "fail" : "pending",
            running: false,
            link: null,
          },
        ]),
        description: createDescriptionObservationV1(pullRequest),
        // The read's answer about the conflict, as old as the read took when it reaches the pass.
        mergeabilityObservedAt: new Date(Date.now() - readTakesMs).toISOString(),
      };
    },
  } as unknown as GhGateway;
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    ...(metrics && { metrics }),
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway },
  });
  const cardKind = () =>
    repositories
      .dashboardStatus()
      .cards.find((card) => card.repositoryId === repository.id && card.pullRequestNumber === 7)?.kind;
  return {
    database,
    repositories,
    runtime,
    cardKind,
    ciReads: () => ciReads,
    failCi: () => {
      failedCi = true;
      mergeable = "MERGEABLE";
    },
    queue: () => {
      const description = createDescriptionObservationV1(pullRequest);
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      });
      const identity = {
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        requestEpoch,
        ciFingerprint: sha256Hex("admitted-ci"),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        ...ciProof("SUCCESS", "SATISFIED"),
      };
      const job = repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        identity,
        false,
        false,
        17,
        identity.ciFingerprint,
        identity,
        "assignment",
      );
      if (!job) throw new Error("expected queued job");
      return job;
    },
    /** One CI read of the requested head stored as a pass stores it, outside any lifecycle. */
    readCi: async () => {
      const observation = await runtime.refreshCi(repository, 7, headSha);
      if (!observation) throw new Error("expected a CI observation of the requested head");
      processCiObservation(repositories, observation);
    },
    /** Runs `callback` while a pass is reading the pull request from GitHub, before it stores the result. */
    duringRead: (callback: () => void) => {
      duringRead = callback;
    },
    duringGet: (callback: () => void) => {
      duringGet = callback;
    },
    /** The conflict is resolved on GitHub: every later read reports the pull request as mergeable. */
    resolveConflict: () => {
      mergeable = "MERGEABLE";
    },
    /** What GitHub reports about the conflict on every later read. */
    answer: (value: "CONFLICTING" | "MERGEABLE" | "UNKNOWN") => {
      mergeable = value;
    },
    /** Every later read of the pull request throws `error`; undefined lets them succeed again. */
    failReads: (error: Error | undefined) => {
      failure = error;
    },
    /** Every later read of the head's checks throws `error`; a read of the pull request alone still succeeds. */
    failChecksReads: (error: Error | undefined) => {
      checksFailure = error;
    },
    /** The pull request is retargeted: every later read reports `sha` as its base. */
    retarget: (sha: string) => {
      base = sha;
    },
    /** Every later read reaches the pass `ms` after GitHub answered it. */
    readsTake: (ms: number) => {
      readTakesMs = ms;
    },
    /** The daemon as it runs by default, reading GitHub through the production runtime. */
    startDaemon: (discovery: Partial<ControlPlaneRuntime> = {}) =>
      startDaemonLifecycle(repositories, {
        reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
        refreshCi: runtime.refreshCi,
        refreshCiBatch: runtime.refreshCiBatch!,
        refreshWaitingMergeability: runtime.refreshWaitingMergeability!,
        ...discovery,
      }),
    /**
     * Discovery as its contract has it: a full pass returns every listed request, and the
     * lifecycle then reads its CI at once; a light pass leaves an unchanged request to the
     * pending-CI read. Completed-review discovery finds the pull request not reviewed.
     */
    discovery: (): Partial<ControlPlaneRuntime> => ({
      discoverOpenPullRequests: async (_repository, pass?: DiscoveryPass) => {
        const listingKey = `${headSha}:${baseSha}`;
        pass?.listing.set(7, listingKey);
        if (pass !== undefined && !pass.full && pass.previous?.get(7) === listingKey) {
          pass.unchanged.add(`7:${headSha}`);
          return [];
        }
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            status: "PENDING" as const,
            requestEpoch,
            reviewRequestAt: requestEpoch,
            requestAuthority: "assignment" as const,
          },
        ];
      },
      discoverCompletedReviews: async () => [
        { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "STALE", staleReason: "not_resolved" },
      ],
    }),
    /** The stored display observation of the pull request. */
    stored: () =>
      database.sqlite
        .query<{ observed_at: string | null; expires_at: string | null }, [string]>(
          "SELECT observed_at, expires_at FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repository.id),
    /** What completed-review discovery returns for a requested pull request the reviewer has not reviewed. */
    notReviewed: () => ({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "STALE" as const,
      staleReason: "not_resolved",
    }),
  };
}

test("a lost exclusive dashboard fence creation reuses the winner and retains capture ordering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-fence-race-"));
  const path = join(directory, "parang.sqlite");
  const first = new ParangDatabase(path);
  const second = new ParangDatabase(path);
  const loser = new Repositories(first);
  const winner = new Repositories(second);
  loser.upsertRepository(repository);
  const originalLink = fs.linkSync;
  let winnerNonce: string | undefined;
  let winnerGeneration: number | undefined;
  let lostLink = false;
  const link = spyOn(fs, "linkSync").mockImplementation((source, destination) => {
    if (!winnerNonce) {
      // Run the competing connection after the loser's missing-file read,
      // but before its real exclusive link operation.
      link.mockRestore();
      winnerNonce = winner.writeDashboardHeadFence(repository.id, 7);
      winnerGeneration = winner.captureDashboardHeadRead(repository.id, 7);
      try {
        originalLink(source, destination);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("EEXIST");
        lostLink = true;
        throw error;
      }
      throw new Error("expected exclusive link to lose");
    }
    return originalLink(source, destination);
  });
  try {
    const nonce = loser.writeDashboardHeadFence(repository.id, 7);
    expect(lostLink).toBe(true);
    expect(winnerNonce).toBeDefined();
    expect(nonce).toBe(winnerNonce);
    expect(winner.writeDashboardHeadFence(repository.id, 7)).toBe(winnerNonce);
    const generation = loser.captureDashboardHeadRead(repository.id, 7);
    expect(winnerGeneration).toBeDefined();
    expect(generation).toBeGreaterThan(winnerGeneration!);
    expect(winner.commitDashboardHeadRead(repository.id, 7, winnerGeneration!, baseSha)).toBe(false);
    expect(loser.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBe(true);
    expect(winner.writeDashboardHeadFence(repository.id, 7)).toBe(winnerNonce);
  } finally {
    link.mockRestore();
    first.close();
    second.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const winner of ["malformed", "unreadable"] as const) {
  test(`a lost dashboard fence creation rejects a ${winner} winner`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "parang-fence-invalid-"));
    const database = new ParangDatabase(join(directory, "parang.sqlite"));
    const repositories = new Repositories(database);
    const originalLink = fs.linkSync;
    let lostLink = false;
    const link = spyOn(fs, "linkSync").mockImplementation((source, destination) => {
      if (winner === "malformed") fs.writeFileSync(destination, "not-a-nonce");
      else fs.mkdirSync(destination);
      try {
        originalLink(source, destination);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("EEXIST");
        lostLink = true;
        throw error;
      }
      throw new Error("expected exclusive link to lose");
    });
    try {
      expect(repositories.writeDashboardHeadFence(repository.id, 7)).toBeUndefined();
      expect(lostLink).toBe(true);
    } finally {
      link.mockRestore();
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("a real dashboard fence link I/O failure remains unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-fence-io-"));
  const database = new ParangDatabase(join(directory, "parang.sqlite"));
  const repositories = new Repositories(database);
  const originalLink = fs.linkSync;
  let failureCode: string | undefined;
  const link = spyOn(fs, "linkSync").mockImplementation((source, destination) => {
    // Move the sidecar directory after the temporary file is written so the
    // actual link fails for a reason other than an existing destination.
    fs.renameSync(dirname(String(source)), join(directory, "moved"));
    try {
      return originalLink(source, destination);
    } catch (error) {
      failureCode = (error as NodeJS.ErrnoException).code;
      throw error;
    }
  });
  try {
    expect(repositories.writeDashboardHeadFence(repository.id, 7)).toBeUndefined();
    expect(failureCode).toBe("ENOENT");
  } finally {
    link.mockRestore();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("#366 a blocked capture without a GET counts contention but not skipped read persistence", async () => {
  const registry = new PrometheusMetrics();
  const f = await conflictingRequestFixture(":memory:", new ControlPlaneMetrics(registry));
  const authority = f.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
  if (!authority) throw new Error("missing waiting authority");
  let gets = 0;
  f.duringGet(() => {
    gets++;
  });
  f.repositories.captureDashboardHeadRead = () => {
    throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  };
  await f.runtime.refreshWaitingMergeability!(repository, authority);
  expect(gets).toBe(0);
  expect(registry.render()).toContain(
    'parang_dashboard_head_contention_total{caller="waiting_mergeability",phase="capture"} 1',
  );
  expect(registry.render()).not.toContain("parang_dashboard_head_skipped_total");
});

test("an unavailable dashboard fence still records explicit MERGEABLE evidence for conflict notices", async () => {
  const f = await conflictingRequestFixture();
  const refresh = async () => {
    const authority = f.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
    if (!authority) throw new Error("expected waiting authority");
    await f.runtime.refreshWaitingMergeability!(repository, authority);
  };
  await refresh();
  expect(f.cardKind()).toBe("CONFLICTING");
  f.resolveConflict();
  f.repositories.writeDashboardHeadFence = () => undefined;
  await refresh();
  expect(
    f.database.sqlite
      .query(
        "SELECT mergeable FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 7",
      )
      .get(repository.id),
  ).toEqual({ mergeable: 1 });
  expect(f.cardKind()).not.toBe("CONFLICTING");
});

for (const hasJob of [false, true]) {
  test(`failed CI stays inactive across routine backed-off polls and a failed GET (queued job=${hasJob})`, async () => {
    const start = Date.parse("2026-12-05T00:00:00.000Z");
    setSystemTime(start);
    const fixture = await conflictingRequestFixture();
    if (hasJob) fixture.queue();
    fixture.failCi();
    await fixture.readCi();
    const app = await createDashboardApp();
    const card = () => fixture.repositories.dashboardStatus().cards.find((value) => value.pullRequestNumber === 7);
    const expectFailed = () => {
      const status = fixture.repositories.dashboardStatus();
      expect(status.cards.filter((value) => value.pullRequestNumber === 7)).toHaveLength(1);
      expect(card()).toMatchObject(
        hasJob
          ? {
              kind: "QUEUED",
              lane: "Inactive",
              ciObservation: { status: "FAILED", running: false, policyCurrent: true, requirePassedCi: true },
            }
          : { kind: "CI_BLOCKED", lane: "Inactive", ciStatus: "FAILED" },
      );
      app.client.drawCards(status);
      const element = app.document
        .querySelector('#board a.pr-link[href="https://github.com/acme/widget/pull/7"]')
        ?.closest(".card");
      expect(element?.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
      expect(element?.querySelector(".badge")?.textContent).toBe("CI failed");
    };
    expectFailed();
    const originalInterval = globalThis.setInterval;
    let tick: (() => void) | undefined;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      if (args[1] === DEFAULT_POLL_INTERVAL_MS) tick = () => args[0]();
      return originalInterval(...args);
    }) as typeof setInterval;
    let daemon: ReturnType<typeof startDaemonLifecycle>;
    try {
      daemon = fixture.startDaemon();
    } finally {
      globalThis.setInterval = originalInterval;
    }
    try {
      await daemon.startupReady;
      expect(tick).toBeDefined();
      expectFailed();
      const readsAtStartup = fixture.ciReads();
      const whileReading: unknown[] = [];
      fixture.duringRead(() => {
        whileReading.push(card());
      });
      fixture.duringGet(() => {
        whileReading.push(card());
      });
      const readCounts: number[] = [];
      for (let pass = 1; pass <= 12; pass++) {
        setSystemTime(start + pass * DEFAULT_POLL_INTERVAL_MS);
        expectFailed();
        tick!();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expectFailed();
        readCounts.push(fixture.ciReads() - readsAtStartup);
      }
      // Startup made the second identical observation; the routine path retries at
      // the five-cadence cutoff, not on every poll or an operator's forced refresh.
      expect(readsAtStartup).toBe(2);
      expect(readCounts).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 2, 2, 2]);
      expect(whileReading.length).toBeGreaterThan(0);
      for (const value of whileReading)
        expect(value).toMatchObject(
          hasJob
            ? {
                kind: "QUEUED",
                lane: "Inactive",
                ciObservation: { status: "FAILED", running: false, policyCurrent: true, requirePassedCi: true },
              }
            : { kind: "CI_BLOCKED", lane: "Inactive", ciStatus: "FAILED" },
        );
      fixture.failReads(new Error("GET failed"));
      // Continue normal polls until the next CI GET actually fails; no synthetic success is inserted.
      const beforeFailure = fixture.ciReads();
      for (let pass = 13; pass <= 19; pass++) {
        setSystemTime(start + pass * DEFAULT_POLL_INTERVAL_MS);
        expectFailed();
        tick!();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expectFailed();
        if (fixture.ciReads() > beforeFailure) break;
      }
      expect(fixture.ciReads()).toBeGreaterThan(beforeFailure);
      for (const value of whileReading)
        expect(value).toMatchObject(
          hasJob
            ? {
                kind: "QUEUED",
                lane: "Inactive",
                ciObservation: { status: "FAILED", running: false, policyCurrent: true, requirePassedCi: true },
              }
            : { kind: "CI_BLOCKED", lane: "Inactive", ciStatus: "FAILED" },
        );
      setSystemTime(start + 24 * 60 * 60_000);
      expect(card()).not.toMatchObject(
        hasJob ? { ciObservation: { status: "FAILED" } } : { kind: "CI_BLOCKED", ciStatus: "FAILED" },
      );
    } finally {
      await daemon();
    }
  });

  test(`failed GET and same-head pending/request writes retain a stamped conflict until expiry (queued job=${hasJob})`, async () => {
    const start = Date.parse("2026-12-05T00:00:00.000Z");
    setSystemTime(start);
    const fixture = await conflictingRequestFixture();
    if (hasJob) fixture.queue();
    const authority = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
    if (!authority) throw new Error("expected waiting display authority");
    await fixture.runtime.refreshWaitingMergeability!(repository, authority, 4 * DEFAULT_POLL_INTERVAL_MS);
    expect(fixture.cardKind()).toBe("CONFLICTING");
    const stamp = fixture.stored();
    expect(stamp?.observed_at).toBeTruthy();
    const during: (string | undefined)[] = [];
    fixture.duringGet(() => during.push(fixture.cardKind()));
    const countPending = () =>
      fixture.database.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = 'repo-1' AND pull_request_number = 7 AND status = 'PENDING'",
        )
        .get()!.count;
    const beforeFailure = countPending();
    fixture.failReads(new Error("GET failed before head"));
    await expect(fixture.runtime.refreshCi(repository, 7, headSha)).rejects.toThrow("GET failed before head");
    expect(during).toEqual(["CONFLICTING"]);
    if (hasJob) expect(countPending()).toBeGreaterThan(beforeFailure);
    expect(fixture.cardKind()).toBe("CONFLICTING");
    fixture.repositories.recordCiSnapshot(
      repository.id,
      7,
      headSha,
      "PENDING",
      undefined,
      false,
      sha256Hex("pending"),
      {
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
      },
    );
    expect(fixture.cardKind()).toBe("CONFLICTING");
    fixture.repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
      requestAuthority: "assignment",
    });
    expect(fixture.cardKind()).toBe("CONFLICTING");
    expect(fixture.stored()?.expires_at).toBe(stamp?.expires_at);
    const expiresAt =
      stamp!.expires_at === null
        ? Date.parse(stamp!.observed_at!) + WAITING_MERGEABILITY_MAX_AGE_MS
        : Date.parse(stamp!.expires_at);
    setSystemTime(expiresAt + 1);
    expect(fixture.cardKind()).not.toBe("CONFLICTING");
  });
}

test("a pull request that conflicts on every read keeps its CONFLICTING tag from one default-interval pass to the next", async () => {
  const start = Date.now();
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  let lastReadAt = start;
  const stop = startDaemonLifecycle(fixture.repositories, {
    reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    refreshCi: fixture.runtime.refreshCi,
    refreshCiBatch: fixture.runtime.refreshCiBatch!,
    refreshWaitingMergeability: fixture.runtime.refreshWaitingMergeability!,
  });
  try {
    await stop.startupReady;
    expect(fixture.cardKind()).toBe("CONFLICTING");

    // Each pass starts one poll interval after the previous one, but reads this head a
    // little earlier or later within the pass: at once, about 10 s later when a full
    // discovery pass reads backed-off heads first, and over a minute later when the
    // pass refreshes completed reviews before it reads pending CI.
    const seen: { readonly readLateByMs: number; readonly cardWhileReading: string | undefined }[] = [];
    for (const readLateByMs of [0, 10_000, 75_000]) {
      lastReadAt += DEFAULT_POLL_INTERVAL_MS + readLateByMs;
      setSystemTime(new Date(lastReadAt));
      // What the dashboard shows while the pass is still reading GitHub.
      fixture.duringRead(() => seen.push({ readLateByMs, cardWhileReading: fixture.cardKind() }));
      await stop.refresh();
      expect(fixture.cardKind()).toBe("CONFLICTING");
    }
    expect(seen).toEqual([
      { readLateByMs: 0, cardWhileReading: "CONFLICTING" },
      { readLateByMs: 10_000, cardWhileReading: "CONFLICTING" },
      { readLateByMs: 75_000, cardWhileReading: "CONFLICTING" },
    ]);
  } finally {
    await stop();
  }
});

test("observing the same completed-review state again keeps the CONFLICTING tag and its changed time", async () => {
  const fixture = await conflictingRequestFixture();
  // The first observation of the pull request's review state.
  fixture.repositories.recordCompletedReviewSnapshot(fixture.notReviewed());
  await fixture.readCi();
  const before = fixture.repositories.dashboardStatus().cards[0];
  expect(before?.kind).toBe("CONFLICTING");
  expect(before?.updatedAt).toBeDefined();

  // Completed-review discovery records what it reads on each of its refreshes. Nothing
  // changed here: the second row repeats the first, and the third also replaces the second
  // (only the first and last row of a run of identical observations are kept).
  const seen: (string | undefined)[] = [];
  for (let refresh = 0; refresh < 2; refresh++) {
    fixture.repositories.recordCompletedReviewSnapshot(fixture.notReviewed());
    seen.push(fixture.cardKind());
    await fixture.readCi();
  }
  expect(seen).toEqual(["CONFLICTING", "CONFLICTING"]);
  expect(fixture.repositories.dashboardStatus().cards[0]?.updatedAt).toBe(before?.updatedAt);
});

test("a pass that refreshes completed reviews leaves the CONFLICTING tag on the card", async () => {
  const fixture = await conflictingRequestFixture();
  let reading = "startup";
  const whileReading: string[] = [];
  fixture.duringRead(() => whileReading.push(`${reading}: ${fixture.cardKind()}`));
  const stop = fixture.startDaemon(fixture.discovery());
  try {
    await stop.startupReady;
    const afterPass = [`startup: ${fixture.cardKind()}`];
    // An operator's Refresh runs the periodic pass with its completed-review refresh;
    // every fourth pass is a full discovery pass.
    for (const pass of ["light 1", "light 2", "light 3", "full"]) {
      reading = pass;
      await stop.refresh();
      afterPass.push(`${pass}: ${fixture.cardKind()}`);
    }
    expect({ whileReading, afterPass }).toEqual({
      whileReading: [
        expect.stringMatching(/^startup: /),
        "light 1: CONFLICTING",
        "light 2: CONFLICTING",
        "light 3: CONFLICTING",
        "full: CONFLICTING",
      ],
      afterPass: [
        "startup: CONFLICTING",
        "light 1: CONFLICTING",
        "light 2: CONFLICTING",
        "light 3: CONFLICTING",
        "full: CONFLICTING",
      ],
    });
  } finally {
    await stop();
  }
});

/**
 * `count` requested pull requests, 1 to `count`, of which only number 7 conflicts. None has
 * a CI snapshot, so no CI read carries its mergeability: each is read only by the
 * display pass, which reads four heads per pass.
 */
async function waitingHeadsFixture(count: number) {
  const database = new ParangDatabase(":memory:");
  databases.push(database);
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const head = (number: number) => number.toString(16).padStart(40, "0");
  for (let number = 1; number <= count; number += 1)
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: head(number),
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
      requestAuthority: "assignment",
    });
  let duringRead = (_number: number) => {};
  let ciReads = 0;
  const gateway = {
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    getPullRequest: async ({ number }: { readonly number: number }) => {
      duringRead(number);
      return {
        ...pullRequest,
        number,
        headRefOid: head(number),
        mergeable: number === 7 ? "CONFLICTING" : "MERGEABLE",
      };
    },
    getCoherentPullRequestObservation: async () => {
      ciReads += 1;
      throw new Error("no CI read is expected of a head without a CI snapshot");
    },
  } as unknown as GhGateway;
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway },
  });
  return {
    repositories,
    runtime,
    ciReads: () => ciReads,
    cardKind: () =>
      repositories
        .dashboardStatus()
        .cards.find((card) => card.repositoryId === repository.id && card.pullRequestNumber === 7)?.kind,
    /** Runs `callback` while the display pass is reading a pull request, before it stores the result. */
    duringRead: (callback: (number: number) => void) => {
      duringRead = callback;
    },
  };
}

test("with more waiting heads than one pass reads, the conflicting one keeps its tag between its reads", async () => {
  // Twelve waiting heads at four display reads a pass: each head is read on every third pass.
  const fixture = await waitingHeadsFixture(12);
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  let reading: { read: number[]; tagWhileReading: (string | undefined)[] } = { read: [], tagWhileReading: [] };
  // What the dashboard shows of pull request 7 while a pass is reading one of the heads.
  fixture.duringRead((number) => {
    reading.read.push(number);
    reading.tagWhileReading.push(fixture.cardKind());
  });
  const stop = startDaemonLifecycle(fixture.repositories, {
    reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    refreshCi: fixture.runtime.refreshCi,
    refreshCiBatch: fixture.runtime.refreshCiBatch!,
    refreshWaitingMergeability: fixture.runtime.refreshWaitingMergeability!,
  });
  try {
    await stop.startupReady;
    const passes = [{ ...reading, tagAfterPass: fixture.cardKind() }];
    // Ten more passes, one poll interval apart, each reading a little earlier or later.
    for (let pass = 1; pass <= 10; pass += 1) {
      setSystemTime(new Date(start + pass * DEFAULT_POLL_INTERVAL_MS + [0, 75_000, 10_000, 40_000][pass % 4]!));
      reading = { read: [], tagWhileReading: [] };
      await stop.refresh();
      passes.push({ ...reading, tagAfterPass: fixture.cardKind() });
    }
    const untagged = "REQUESTED_AWAITING_CI";
    expect(passes).toEqual(
      passes.map((_, pass) => ({
        read: [
          [1, 2, 3, 4],
          [5, 6, 7, 8],
          [9, 10, 11, 12],
        ][pass % 3]!,
        // Pull request 7 is first read in the second pass; its result is stored after the read.
        tagWhileReading:
          pass === 0
            ? [untagged, untagged, untagged, untagged]
            : pass === 1
              ? [untagged, untagged, untagged, "CONFLICTING"]
              : ["CONFLICTING", "CONFLICTING", "CONFLICTING", "CONFLICTING"],
        tagAfterPass: pass === 0 ? untagged : "CONFLICTING",
      })),
    );
    expect(passes).toHaveLength(11);
    expect(fixture.ciReads()).toBe(0);
  } finally {
    await stop();
  }
});

test("a conflict the daemon committed ends one polling cycle after its read when the daemon stops reading", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  const stop = fixture.startDaemon();
  await stop.startupReady;
  await stop();
  expect(fixture.stored()).toEqual({
    observed_at: new Date(start).toISOString(),
    expires_at: new Date(start + DEFAULT_LIFETIME_MS).toISOString(),
  });
  // Nothing reads the pull request any more: the tag outlives the freshness a commit needs,
  // and ends when the passes of one polling cycle would all have had their turn.
  for (const [afterMs, kind] of [
    [WAITING_MERGEABILITY_MAX_AGE_MS, "CONFLICTING"],
    [DEFAULT_LIFETIME_MS - 1, "CONFLICTING"],
    [DEFAULT_LIFETIME_MS, "REQUESTED_AWAITING_CI"],
    [DEFAULT_LIFETIME_MS + 1, "REQUESTED_AWAITING_CI"],
  ] as const) {
    setSystemTime(new Date(start + afterMs));
    expect(`${afterMs}: ${fixture.cardKind()}`).toBe(`${afterMs}: ${kind}`);
  }
});

test("a read that finds no conflict removes the tag at once, long before the committed lifetime ends", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  const stop = fixture.startDaemon();
  try {
    await stop.startupReady;
    expect(fixture.cardKind()).toBe("CONFLICTING");
    fixture.resolveConflict();
    setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
    await stop.refresh();
    expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
  } finally {
    await stop();
  }
});

test("a new head of the pull request removes the tag at once, whatever lifetime the old head's conflict had", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  const stop = fixture.startDaemon();
  await stop.startupReady;
  await stop();
  expect(fixture.cardKind()).toBe("CONFLICTING");
  // Discovery records the request of the pushed head; nothing has read its mergeability yet.
  fixture.repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: "d".repeat(40),
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  expect(fixture.repositories.dashboardStatus().cards.map(({ kind }) => kind)).not.toContain("CONFLICTING");
});

test("another process that opens the same database shows the same card for the whole committed lifetime", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-conflicting-tag-"));
  try {
    const start = Date.parse("2026-12-05T00:00:00.000Z");
    setSystemTime(new Date(start));
    const fixture = await conflictingRequestFixture(join(directory, "parang.sqlite"));
    const stop = fixture.startDaemon();
    await stop.startupReady;
    await stop();
    // As `parang status` does on the deployment host: its own connection and its own
    // `Repositories`, which knows nothing of the daemon's poll interval.
    const other = ParangDatabase.openExisting(join(directory, "parang.sqlite"));
    databases.push(other);
    const cli = new Repositories(other);
    for (const [afterMs, kind] of [
      [0, "CONFLICTING"],
      [WAITING_MERGEABILITY_MAX_AGE_MS, "CONFLICTING"],
      [DEFAULT_LIFETIME_MS - 1, "CONFLICTING"],
      [DEFAULT_LIFETIME_MS, "REQUESTED_AWAITING_CI"],
    ] as const) {
      setSystemTime(new Date(start + afterMs));
      const cards = cli.dashboardStatus().cards;
      expect(cards.map((card) => `${afterMs}: ${card.kind}`)).toEqual([`${afterMs}: ${kind}`]);
      expect(cards).toEqual(fixture.repositories.dashboardStatus().cards);
    }
  } finally {
    for (const database of databases.splice(0)) database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the passes of a daemon with discovery keep the tag at the default interval, whichever of them read the head", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  let pass = 0;
  const whileReading: string[] = [];
  fixture.duringRead(() => whileReading.push(`pass ${pass}: ${fixture.cardKind()}`));
  const stop = fixture.startDaemon(fixture.discovery());
  try {
    await stop.startupReady;
    const afterPass = [`pass 0: ${fixture.cardKind()}`];
    // The startup pass and every fourth pass after it are full: discovery reads the head's CI.
    // The light passes between them leave it to the pending-CI read. Some passes read late.
    for (pass = 1; pass <= 9; pass += 1) {
      setSystemTime(new Date(start + pass * DEFAULT_POLL_INTERVAL_MS + [75_000, 0, 10_000][pass % 3]!));
      await stop.refresh();
      afterPass.push(`pass ${pass}: ${fixture.cardKind()}`);
    }
    expect(whileReading.slice(1)).toEqual(
      whileReading.slice(1).map((entry) => `${entry.slice(0, entry.indexOf(":"))}: CONFLICTING`),
    );
    expect(new Set(whileReading.map((entry) => entry.slice(0, entry.indexOf(":")))).size).toBe(10);
    expect(afterPass).toEqual(afterPass.map((_, index) => `pass ${index}: CONFLICTING`));
  } finally {
    await stop();
  }
});

test("a pass whose display read fails stamps its clear like any other commit", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  const stop = startDaemonLifecycle(fixture.repositories, {
    reconciliationIntervalMs: 90_000,
    refreshCi: async () => undefined,
    refreshWaitingMergeability: async () => {
      throw new Error("fixture display read unavailable");
    },
  });
  await stop.startupReady;
  await stop();
  expect(fixture.stored()).toEqual({
    observed_at: new Date(start).toISOString(),
    expires_at: new Date(start + 4 * 90_000).toISOString(),
  });
});

test("a review request and a webhook read name the lifetime of the daemon's own cadence", async () => {
  const database = new ParangDatabase(":memory:");
  databases.push(database);
  const repositories = new Repositories(database);
  repositories.upsertRepository({ ...repository, useWebhook: true });
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  processCiObservation(repositories, { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" });
  const named: { readonly path: string; readonly read: CiReadOptions | undefined }[] = [];
  let debounced = () => {};
  const runtime = (path: string): ControlPlaneRuntime => ({
    reconciliationIntervalMs: 90_000,
    webhookDebounceMs: 0,
    automaticReviewEligibility: async () => ({ requested: true, requestEpoch, requestAuthority: "assignment" }),
    resolvePullRequest: async () => {
      const description = createDescriptionObservationV1(pullRequest);
      return {
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        intentProjection: description.projection,
      };
    },
    refreshCi: async (_repository, _number, _head, _allowDraft, read) => {
      named.push({ path, read });
      debounced();
      return undefined;
    },
  });
  const github = { full_name: "acme/widget", html_url: "https://github.com/acme/widget" };

  await dispatchDaemonWebhook(repositories, runtime("pull request webhook"), {
    deliveryId: "synchronize-1",
    event: "pull_request",
    payload: {
      action: "synchronize",
      number: 7,
      repository: github,
      pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
    },
  } as never);

  const read = new Promise<void>((resolve) => {
    debounced = resolve;
  });
  await dispatchDaemonWebhook(repositories, runtime("check webhook"), {
    deliveryId: "check-run-1",
    event: "check_run",
    payload: { action: "completed", repository: github, check_run: { head_sha: headSha } },
  } as never);
  await read;

  const requesting = runtime("review request");
  const controls = createDashboardControls(
    repositories,
    { list: () => [], status: () => [], add: () => {}, remove: () => true },
    createReviewIngress(repositories, requesting, repository.policyDigest),
  );
  await controls.submitReview!("https://github.com/acme/widget/pull/7");

  const lifetime = { waitingMergeabilityLifetimeMs: 4 * 90_000 };
  expect(named).toEqual([
    {
      path: "pull request webhook",
      read: {
        ...lifetime,
        readOnly: true,
        deferEffect: expect.any(Function),
        deferFailureEffect: expect.any(Function),
        deferHeadEffect: expect.any(Function),
      },
    },
    { path: "check webhook", read: lifetime },
    { path: "review request", read: lifetime },
  ]);
});

// A read that does not report the pull request free of conflicts says nothing about the
// conflict an earlier read found: that conflict stays on the card until its stamp runs out,
// and only a read that finds it again stamps it anew.
const silentReads: readonly {
  readonly name: string;
  readonly silence: (fixture: Awaited<ReturnType<typeof conflictingRequestFixture>>) => void;
  readonly restore: (fixture: Awaited<ReturnType<typeof conflictingRequestFixture>>) => void;
}[] = [
  {
    name: "GitHub has not computed the mergeability yet (UNKNOWN)",
    silence: (fixture) => fixture.answer("UNKNOWN"),
    restore: (fixture) => fixture.answer("CONFLICTING"),
  },
  {
    name: "the read fails",
    silence: (fixture) => fixture.failReads(new Error("fixture GitHub read failed: HTTP 502")),
    restore: (fixture) => fixture.failReads(undefined),
  },
  {
    name: "the read reaches the pass too late to be committed",
    silence: (fixture) => fixture.readsTake(WAITING_MERGEABILITY_MAX_AGE_MS),
    restore: (fixture) => fixture.readsTake(0),
  },
  ...(["description_drift"] as const).map((kind: CoherentPullRequestObservationFailure) => ({
    name: `the pull request changes during the read (${kind})`,
    silence: (fixture: Awaited<ReturnType<typeof conflictingRequestFixture>>) =>
      // As GitHub's reads report it: both reads of the pull request saw the same base.
      fixture.failReads(new CoherentPullRequestObservationError(kind, baseSha)),
    restore: (fixture: Awaited<ReturnType<typeof conflictingRequestFixture>>) => fixture.failReads(undefined),
  })),
];
for (const silent of silentReads)
  test(`a CI read that says nothing about the conflict leaves the CONFLICTING tag until its stamp runs out: ${silent.name}`, async () => {
    const start = Date.parse("2026-12-05T00:00:00.000Z");
    setSystemTime(new Date(start));
    const fixture = await conflictingRequestFixture();
    await fixture.readCi();
    // Only the pass's CI read reads the head: the display-only read is the next test's.
    const stop = startDaemonLifecycle(fixture.repositories, {
      reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      refreshCi: fixture.runtime.refreshCi,
      refreshCiBatch: fixture.runtime.refreshCiBatch!,
    });
    try {
      await stop.startupReady;
      const found = fixture.stored();
      expect(found).toEqual({
        observed_at: new Date(start).toISOString(),
        expires_at: new Date(start + DEFAULT_LIFETIME_MS).toISOString(),
      });
      silent.silence(fixture);
      const seen: string[] = [];
      for (let pass = 1; pass < WAITING_MERGEABILITY_POLL_CYCLE_SIZE; pass += 1) {
        setSystemTime(new Date(start + pass * DEFAULT_POLL_INTERVAL_MS));
        await stop.refresh();
        seen.push(`pass ${pass}: ${fixture.cardKind()}`);
      }
      expect(seen).toEqual(["pass 1: CONFLICTING", "pass 2: CONFLICTING", "pass 3: CONFLICTING"]);
      // The conflict keeps the time and stamp of the read that found it.
      expect(fixture.stored()).toEqual(found);
      // Nothing found it again: the tag ends at the stamp, as for a daemon that stopped reading.
      setSystemTime(new Date(start + DEFAULT_LIFETIME_MS));
      await stop.refresh();
      expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
      silent.restore(fixture);
      setSystemTime(new Date(start + DEFAULT_LIFETIME_MS + DEFAULT_POLL_INTERVAL_MS));
      await stop.refresh();
      expect(fixture.cardKind()).toBe("CONFLICTING");
    } finally {
      await stop();
    }
  });

test("a head that only the display pass reads keeps its CONFLICTING tag when that read fails or finds nothing", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  // The pass's CI read leaves this head alone, so the display pass reads it.
  const stop = startDaemonLifecycle(fixture.repositories, {
    reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    refreshCi: async () => undefined,
    refreshWaitingMergeability: fixture.runtime.refreshWaitingMergeability!,
  });
  try {
    await stop.startupReady;
    expect(fixture.cardKind()).toBe("CONFLICTING");
    const found = fixture.stored();
    const seen: string[] = [];
    for (const [pass, silence] of [
      [1, () => fixture.answer("UNKNOWN")],
      [2, () => fixture.failReads(new Error("fixture GitHub read failed: HTTP 502"))],
    ] as const) {
      silence();
      setSystemTime(new Date(start + pass * DEFAULT_POLL_INTERVAL_MS));
      await stop.refresh();
      seen.push(`pass ${pass}: ${fixture.cardKind()}`);
    }
    expect(seen).toEqual(["pass 1: CONFLICTING", "pass 2: CONFLICTING"]);
    expect(fixture.stored()).toEqual(found);
  } finally {
    await stop();
  }
});

for (const kind of ["head_drift", "expected_head_mismatch", "base_drift", "state_drift", "draft_drift"] as const)
  test(`a pull request whose head, base, state or draft flag changes during the read loses the tag at once: ${kind}`, async () => {
    const start = Date.parse("2026-12-05T00:00:00.000Z");
    setSystemTime(new Date(start));
    const fixture = await conflictingRequestFixture();
    await fixture.readCi();
    const stop = fixture.startDaemon();
    try {
      await stop.startupReady;
      expect(fixture.cardKind()).toBe("CONFLICTING");
      fixture.failReads(new CoherentPullRequestObservationError(kind));
      setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
      await stop.refresh();
      expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
    } finally {
      await stop();
    }
  });

test("a single CI read, as a manual review's head is read, keeps the tag when it fails and clears it for another head", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  const read = { waitingMergeabilityLifetimeMs: DEFAULT_LIFETIME_MS };
  processCiObservation(fixture.repositories, (await fixture.runtime.refreshCi(repository, 7, headSha, false, read))!);
  expect(fixture.cardKind()).toBe("CONFLICTING");
  const found = fixture.stored();
  setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
  for (const error of [
    new Error("fixture GitHub read failed: HTTP 502"),
    new CoherentPullRequestObservationError("description_drift"),
  ]) {
    fixture.failReads(error);
    await expect(fixture.runtime.refreshCi(repository, 7, headSha, false, read)).rejects.toBe(error);
    expect(fixture.cardKind()).toBe("CONFLICTING");
    expect(fixture.stored()).toEqual(found);
  }
  fixture.failReads(new CoherentPullRequestObservationError("head_drift"));
  await expect(fixture.runtime.refreshCi(repository, 7, headSha, false, read)).rejects.toThrow();
  expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
});

test("a read that sees another base and answers UNKNOWN removes a conflict found against the old base", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  const stop = fixture.startDaemon();
  try {
    await stop.startupReady;
    expect(fixture.cardKind()).toBe("CONFLICTING");
    fixture.retarget("d".repeat(40));
    fixture.answer("UNKNOWN");
    setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
    await stop.refresh();
    expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
  } finally {
    await stop();
  }
});

test("a read that says nothing still counts as a read: the kept conflict gets a new cursor and moves to the end of the polling order", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  const stop = fixture.startDaemon();
  try {
    await stop.startupReady;
    const order = () =>
      fixture.database.sqlite
        .query<{ commit_order: number; display_cursor: string }, [string]>(
          "SELECT commit_order, display_cursor FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repository.id)!;
    const before = order();
    fixture.answer("UNKNOWN");
    setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
    await stop.refresh();
    const after = order();
    expect(fixture.cardKind()).toBe("CONFLICTING");
    expect(after.commit_order).toBeGreaterThan(before.commit_order);
    expect(after.display_cursor).not.toBe(before.display_cursor);
  } finally {
    await stop();
  }
});

test("a late CI read that saw another base removes a conflict found against the old base", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  // Only the pass's CI read reads the head, as in the silent-read tests above.
  const stop = startDaemonLifecycle(fixture.repositories, {
    reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    refreshCi: fixture.runtime.refreshCi,
    refreshCiBatch: fixture.runtime.refreshCiBatch!,
  });
  try {
    await stop.startupReady;
    expect(fixture.cardKind()).toBe("CONFLICTING");
    // Too late to show a conflict, but newer than the one on the card, and against another base.
    fixture.retarget("d".repeat(40));
    fixture.readsTake(WAITING_MERGEABILITY_MAX_AGE_MS);
    setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
    await stop.refresh();
    expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
  } finally {
    await stop();
  }
});

// A read that says nothing about the conflict can still have seen the pull request's base.
// A request card has no review job to pin the base, so the read's base is what tells a
// conflict found against an earlier base from the current one.
const retargetedBase = "d".repeat(40);
test("a description change during the read removes a conflict found against the base the pull request had before it was retargeted", async () => {
  const start = Date.parse("2026-12-05T00:00:00.000Z");
  setSystemTime(new Date(start));
  const fixture = await conflictingRequestFixture();
  await fixture.readCi();
  // Only the pass's CI read reads the head: a display read would find the new conflict.
  const stop = startDaemonLifecycle(fixture.repositories, {
    reconciliationIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    refreshCi: fixture.runtime.refreshCi,
    refreshCiBatch: fixture.runtime.refreshCiBatch!,
  });
  try {
    await stop.startupReady;
    expect(fixture.cardKind()).toBe("CONFLICTING");
    fixture.retarget(retargetedBase);
    fixture.failReads(new CoherentPullRequestObservationError("description_drift", retargetedBase));
    setSystemTime(new Date(start + DEFAULT_POLL_INTERVAL_MS));
    await stop.refresh();
    expect(fixture.cardKind()).toBe("REQUESTED_AWAITING_CI");
  } finally {
    await stop();
  }
});

for (const [name, readBase, kept] of [
  ["the base the conflict was found against", baseSha, true],
  ["another base", retargetedBase, false],
] as const)
  test(`a single CI read that reads the pull request against ${name} and then fails to read the checks ${kept ? "keeps" : "removes"} the conflict found before`, async () => {
    setSystemTime(new Date("2026-12-05T00:00:00.000Z"));
    const fixture = await conflictingRequestFixture();
    await fixture.readCi();
    expect(fixture.cardKind()).toBe("CONFLICTING");
    // As a manual review's head is read: the pull request first, then its checks.
    fixture.retarget(readBase);
    fixture.failChecksReads(new Error("fixture GitHub checks read failed: HTTP 502"));
    await expect(
      fixture.runtime.refreshCi(repository, 7, headSha, false, { waitingMergeabilityLifetimeMs: DEFAULT_LIFETIME_MS }),
    ).rejects.toThrow("HTTP 502");
    expect(fixture.cardKind()).toBe(kept ? "CONFLICTING" : "REQUESTED_AWAITING_CI");
  });

for (const [name, readBase, kept] of [
  ["the base the conflict was found against", baseSha, true],
  ["another base", retargetedBase, false],
] as const)
  test(`a batch that fails after it read a pull request against ${name} ${kept ? "keeps" : "removes"} the conflict found before`, async () => {
    const database = new ParangDatabase(":memory:");
    databases.push(database);
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    for (const number of [7, 8])
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha,
        source: "poll",
        requestedAt: requestEpoch,
        requestEpoch,
        requestAuthority: "assignment",
      });
    let base = baseSha;
    const read = (number: number) => ({ ...pullRequest, number, baseRefOid: base });
    const gateway = {
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: async (input: { number: number }) => read(input.number),
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
      getPullRequestReviews: async () => [],
      getCoherentPullRequestObservation: async (input: { number: number }) => {
        // The batch reads #7, then fails on #8 and discards what it read of #7.
        if (input.number === 8) throw new Error("fixture GitHub read failed: HTTP 502");
        return {
          pullRequest: read(input.number),
          checks: ciRollupChecks("PENDING", [
            { name: "CI", state: "PENDING", bucket: "pending", running: false, link: null },
          ]),
          description: createDescriptionObservationV1(pullRequest),
          mergeabilityObservedAt: new Date().toISOString(),
        };
      },
    } as unknown as GhGateway;
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const card = () =>
      repositories
        .dashboardStatus()
        .cards.find((candidate) => candidate.repositoryId === repository.id && candidate.pullRequestNumber === 7)?.kind;
    const observation = await runtime.refreshCi(repository, 7, headSha);
    if (!observation) throw new Error("expected a CI observation of the requested head");
    processCiObservation(repositories, observation);
    expect(card()).toBe("CONFLICTING");
    base = readBase;
    await expect(
      runtime.refreshCiBatch!(
        repository,
        [
          { pullRequestNumber: 7, headSha },
          { pullRequestNumber: 8, headSha },
        ],
        { waitingMergeabilityLifetimeMs: DEFAULT_LIFETIME_MS },
      ),
    ).rejects.toThrow("HTTP 502");
    expect(card()).toBe(kept ? "CONFLICTING" : "REQUESTED_AWAITING_CI");
  });
