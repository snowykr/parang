import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../src/runtime/gjc-controller-worktree.js";
import { readDashboardHeadFence, revokeDashboardConfirmation } from "../src/storage/dashboard-head-fence.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  type DashboardConflictingCard,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationMarkerV2,
  type ReviewJob,
  WAITING_MERGEABILITY_MAX_AGE_MS,
  WAITING_MERGEABILITY_POLL_CYCLE_SIZE,
  WAITING_MERGEABILITY_POLL_INTERVAL_MS,
  type WaitingMergeabilityAuthority,
  type WaitingMergeabilityObservation,
  waitingMergeabilityLifetimeMs,
} from "../src/storage/repository-types.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { persistCiObservationSnapshot, processCiObservation } from "../src/workers/ci-gate.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { recordCurrentCiSnapshot as recordCiFixture } from "./fixtures/repositories.js";

function recordCurrentCiSnapshot(
  repositories: Repositories,
  repositoryId: string,
  pullRequestNumber: number,
  head: string,
  status: Parameters<Repositories["recordCiSnapshot"]>[3],
): string {
  const repository = repositories.getRepository(repositoryId)!;
  return recordCiFixture(repositories, repositoryId, pullRequestNumber, head, status, undefined, false, undefined, {
    ...(repository.reviewConfigId === undefined ? {} : { reviewConfigId: repository.reviewConfigId }),
    ...(repository.policyDigest === undefined ? {} : { policyDigest: repository.policyDigest }),
    displayCiObservedAt: new Date().toISOString(),
  });
}

const databases: ParangDatabase[] = [];
const temporaryDirectories: string[] = [];
const clock = Date.now();
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const configId = sha256Hex("mergeability-config");
const policyDigest = sha256Hex("mergeability-policy");
const requestEpoch = "2026-12-03T11:00:00.000Z";
afterEach(() => {
  setSystemTime();
  for (const database of databases.splice(0)) database.close();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function withClock(run: () => void): void {
  setSystemTime(clock);
  try {
    run();
  } finally {
    setSystemTime();
  }
}

function fixture(
  options: {
    requirePassedCi?: boolean;
    githubHost?: string | null;
    partialPolicy?: boolean;
    databasePath?: string;
  } = {},
) {
  const requirePassedCi = options.requirePassedCi ?? true;
  const database = new ParangDatabase(options.databasePath ?? ":memory:");
  databases.push(database);
  const repositories = new Repositories(database);
  const repositoryId = "mergeability-repo";
  repositories.upsertRepository({
    id: repositoryId,
    provider: "github",
    externalId: "123",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    githubHost: "github.com",
    reviewConfigId: configId,
    policyDigest,
    requirePassedCi,
  });
  if (options.githubHost === null)
    database.sqlite.query("UPDATE repositories SET github_host = NULL WHERE id = ?").run(repositoryId);
  if (options.partialPolicy)
    database.sqlite.query("UPDATE repositories SET policy_digest = NULL WHERE id = ?").run(repositoryId);

  function request(pr = 7, head = headSha, epoch = requestEpoch, authority: "assignment" | "auto_self" = "assignment") {
    const principal = { host: "github.com", userId: "12345" };
    const epochValue =
      authority === "auto_self"
        ? makeAutoSelfReviewEpoch({ ...principal, repositoryId, pullRequestNumber: pr, headSha: head })
        : epoch;
    repositories.upsertReviewRequest({
      repositoryId,
      pullRequestNumber: pr,
      headSha: head,
      source: "poll",
      requestAuthority: authority,
      requestedAt: epochValue,
      requestEpoch: epochValue,
      ...(authority === "auto_self"
        ? { autoSelfReviewUserId: principal.userId, autoSelfReviewHost: principal.host }
        : {}),
    });
    return epochValue;
  }

  function queue(
    pr = 7,
    authority: "assignment" | "manual" = "assignment",
    head = headSha,
    base = baseSha,
    seedRequest = true,
  ): ReviewJob {
    if (seedRequest) request(pr, head);
    const description = createDescriptionObservationV1({
      title: `Real waiting PR ${pr}`,
      body: "Retained exact description.",
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId,
      pullRequestNumber: pr,
      headSha: head,
      baseSha: base,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const identity = {
      baseSha: base,
      reviewConfigId: configId,
      policyDigest,
      requestEpoch,
      ciFingerprint: sha256Hex(`ci-${pr}`),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...(requirePassedCi ? ciProof("SUCCESS", "SATISFIED") : {}),
    };
    const job = repositories.recordCiAndEnqueue(
      repositoryId,
      pr,
      head,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      17,
      identity.ciFingerprint,
      identity,
      authority,
    );
    if (!job) throw new Error("fixture requires a genuinely admitted waiting job");
    return job;
  }

  function capture(pr = 7, head = headSha): WaitingMergeabilityAuthority {
    const authority = repositories.captureWaitingMergeabilityAuthority(repositoryId, pr, head);
    if (!authority) throw new Error("expected canonical otherwise-waiting authority");
    return authority;
  }

  function observe(
    authority: WaitingMergeabilityAuthority,
    mergeability: string | null = "CONFLICTING",
    observedAt = new Date().toISOString(),
    base: string | null = baseSha,
    lifetimeMs?: number,
    noChecks = false,
  ) {
    const observation: WaitingMergeabilityObservation = {
      headSha: authority.headSha,
      baseSha: base,
      mergeability,
      observedAt,
      noChecks,
    };
    return repositories.commitWaitingMergeabilityIfCurrent(authority, observation, lifetimeMs);
  }

  // An independent authenticated PR read confirms the head used by the dashboard.
  function confirmHead(pr = 7, head = headSha) {
    const generation = repositories.captureDashboardHeadRead(repositoryId, pr);
    expect(repositories.commitDashboardHeadRead(repositoryId, pr, generation, head)).toBe(true);
  }

  function card(pr = 7) {
    return repositories
      .dashboardStatus()
      .cards.find((candidate) => candidate.repositoryId === repositoryId && candidate.pullRequestNumber === pr);
  }

  function conflicting(pr = 7): DashboardConflictingCard {
    const value = card(pr);
    if (value?.kind !== "CONFLICTING") throw new Error("expected the one primary CONFLICTING card");
    return value;
  }

  function domain() {
    return Object.fromEntries(
      [
        "repositories",
        "review_requests",
        "review_jobs",
        "review_runs",
        "ci_snapshots",
        "review_description_snapshots",
        "review_publication_intents",
        "action_reservations",
        "completed_review_snapshots",
        "outbox",
        "review_checkout_policy_blocks_v1",
        "controller_worktree_custody_v1",
        "controller_worktree_executions_v1",
      ].map((table) => [table, database.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    );
  }
  function display() {
    return database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1 ORDER BY rowid").all();
  }
  return {
    database,
    repositories,
    repositoryId,
    request,
    queue,
    capture,
    observe,
    confirmHead,
    card,
    conflicting,
    domain,
    display,
  };
}

function nativePublication(f: ReturnType<typeof fixture>, job: ReviewJob) {
  markLocalReady(f.repositories);
  const live = f.repositories.claimNextReviewJob();
  if (
    !live?.claimToken ||
    !live.evidenceEpoch ||
    !live.policyDigest ||
    !live.requestEpoch ||
    !live.ciFingerprint ||
    !live.observedDescriptionDigest ||
    !live.projectionDigest
  )
    throw new Error("native fixture requires a real exact execution claim");
  expect(live.id).toBe(job.id);
  const identity: PublicationIntentV2Identity = {
    channel: "review",
    repositoryId: f.repositoryId,
    pullRequestNumber: live.pullRequestNumber,
    headSha: live.headSha,
    baseSha: live.baseSha,
    reviewConfigId: live.reviewConfigId,
    policyDigest: live.policyDigest,
    evidenceEpoch: live.evidenceEpoch,
    requestEpoch: live.requestEpoch,
    ciFingerprint: live.ciFingerprint,
    observedDescriptionDigest: live.observedDescriptionDigest,
    projectionDigest: live.projectionDigest,
    descriptionSnapshotKey: makeDescriptionSnapshotKey({
      repositoryId: f.repositoryId,
      pullRequestNumber: live.pullRequestNumber,
      headSha: live.headSha,
      baseSha: live.baseSha,
      observedDescriptionDigest: live.observedDescriptionDigest,
    }),
    verdict: "APPROVED",
  };
  const body = `A genuine native review.\n\n${publicationMarkerV2(identity)}`;
  const intent = f.repositories.materializePublicationIntentV2({
    ...identity,
    body,
    publisherUserId: "12345",
    publisherHost: "github.com",
    publisherLogin: "parang-bot",
    nativeAuthority: {
      jobId: live.id,
      jobClaimToken: live.claimToken,
      sourceSnapshotDigest: sha256Hex(canonicalizeJson({ headSha: live.headSha, baseSha: live.baseSha })),
      acceptedSynthesisDigest: sha256Hex(canonicalizeJson({ verdict: "APPROVED", findings: [] })),
      bodyDigest: sha256Hex(body),
    },
  });
  const reservation = f.repositories.reservePublicationIntentV2(intent.intentId, intent.actionId, {
    jobId: live.id,
    jobEpoch: live.evidenceEpoch,
    jobClaimToken: live.claimToken,
  });
  if (!reservation) throw new Error("native fixture requires its real publication reservation");
  return {
    live: {
      ...live,
      claimToken: live.claimToken,
      evidenceEpoch: live.evidenceEpoch,
      policyDigest: live.policyDigest,
      requestEpoch: live.requestEpoch,
      ciFingerprint: live.ciFingerprint,
    },
    identity,
    body,
    intent,
    reservation,
  };
}

describe("waiting mergeability immutable migration and read-only capture", () => {
  test("retains immutable migrations 98 through 100 alongside later migrations", () => {
    expect(SCHEMA_VERSION).toBe(124);
    expect(migrations.filter(({ version }) => version > 99).map(({ version }) => version)).toEqual([
      100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122,
      123, 124,
    ]);
    expect(sha256Hex(migrations.find(({ version }) => version === 98)!.sql)).toBe(
      "8230a429915e52c34c48c5255c233e1fed94c0e5dfb90d0a7ef815b7927b715a",
    );
    expect(sha256Hex(migrations.find(({ version }) => version === 99)!.sql)).toBe(
      "b40251180d8b926fdfec3159f32f0afa52a8d811f8a8eb6da25e54e815920f35",
    );
    // Migration 104 replaces two of migration 100's triggers; it does so in its own text.
    expect(sha256Hex(migrations.find(({ version }) => version === 100)!.sql)).toBe(
      "22e6f8e6cf1d45c61e82a7c9dcfd2db7b5060fd1860bd4a2a0e4b5b47724ad62",
    );
    expect(WAITING_MERGEABILITY_POLL_INTERVAL_MS).toBe(30_000);
    expect(WAITING_MERGEABILITY_POLL_CYCLE_SIZE).toBe(4);
    expect(WAITING_MERGEABILITY_MAX_AGE_MS).toBe(
      WAITING_MERGEABILITY_POLL_INTERVAL_MS * WAITING_MERGEABILITY_POLL_CYCLE_SIZE,
    );
  });

  test("committed polling order MAX uses the narrow covering index", () => {
    const f = fixture();
    f.request();
    expect(f.repositories.clearWaitingMergeabilityIfCurrent(f.capture())).toBe("applied");
    const plan = f.database.sqlite
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN
      SELECT COALESCE(MAX(committed.commit_order), 0) + 1
      FROM pull_request_mergeability_display_v1 committed`)
      .all();
    expect(
      plan.some(({ detail }) =>
        /USING (?:COVERING )?INDEX pull_request_mergeability_display_v1_commit_order\b/.test(detail),
      ),
    ).toBe(true);
    expect(
      f.database.sqlite
        .query<{ next_order: number }, []>(`SELECT COALESCE(MAX(commit_order), 0) + 1 AS next_order
      FROM pull_request_mergeability_display_v1`)
        .get()?.next_order,
    ).toBe(2);
  });

  test("request-only no-CI capture has a seeded tombstone but no guessed base or read-side writes", () => {
    const f = fixture();
    f.request();
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    const before = f.domain();
    const display = f.display();
    const first = f.capture();
    // Bun's asymmetric matcher replaces fields on its received object; keep
    // the actual captured CAS witness untouched for the subsequent commit.
    expect({ ...first }).toMatchObject({
      repositoryId: f.repositoryId,
      pullRequestNumber: 7,
      headSha,
      baseSha: null,
      githubHost: "github.com",
      requestAuthority: "assignment",
      authorityDigest: expect.any(String),
      expectedDisplayCursor: expect.any(String),
    });
    expect(first.expectedDisplayCursor).not.toBeNull();
    expect(f.capture()).toEqual(first);
    expect(f.repositories.listWaitingMergeabilityCandidates()).toEqual([first]);
    expect(f.domain()).toEqual(before);
    expect(f.display()).toEqual(display);
    expect(f.observe(first)).toBe("applied");
    const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, generation, headSha)).toBe(true);
    expect(f.conflicting()).toMatchObject({
      kind: "CONFLICTING",
      lane: "Inactive",
      tag: "CONFLICTING",
      baseSha,
      mergeabilityObservedAt: expect.any(String),
      cancellable: false,
    });
    expect(f.domain()).toEqual(before);
  });

  test("job-backed capture binds exact queued base and preserves priority and action fields", () => {
    const f = fixture();
    f.confirmHead();
    const job = f.queue();
    const ordinary = f.card();
    expect(ordinary?.kind).toBe("QUEUED");
    const before = f.domain();
    const authority = f.capture();
    expect(authority.baseSha).toBe(job.baseSha);
    expect(f.observe(authority)).toBe("applied");
    const conflict = f.conflicting();
    expect(conflict).toMatchObject({
      jobId: job.id,
      priority: ordinary?.priority,
      cancellable: ordinary?.cancellable,
      cancellation: ordinary?.cancellation,
      requestEpoch: ordinary?.requestEpoch,
      evidenceEpoch: ordinary?.evidenceEpoch,
    });
    if (ordinary?.kind === "QUEUED") {
      expect(conflict.gate).toEqual(ordinary.gate);
      expect(conflict.ciObservation).toEqual(ordinary.ciObservation);
    }
    expect(f.domain()).toEqual(before);
    expect(f.repositories.setReviewPriority(job.id, 42)).toBe("updated");
    expect(f.conflicting().priority).toBe(42);
    markLocalReady(f.repositories);
    expect(f.repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING", priority: 42 });
    expect(f.card()?.kind).toBe("RUNNING");
    expect(f.repositories.captureWaitingMergeabilityAuthority(f.repositoryId, 7, headSha)).toBeUndefined();
  });

  test("a retained unrelated old description never supplies request-only base", () => {
    const f = fixture();
    const old = f.queue();
    markLocalReady(f.repositories);
    const live = f.repositories.claimNextReviewJob();
    if (!live?.claimToken) throw new Error("expected real old attempt");
    f.repositories.failReviewJob(old.id, live.claimToken, "old_analysis_failed");
    f.request(7, "c".repeat(40), "2026-12-03T11:30:00.000Z");
    const authority = f.capture(7, "c".repeat(40));
    expect(authority.baseSha).toBeNull();
    expect(f.observe(authority, "CONFLICTING", new Date().toISOString(), null)).toBe("applied");
    expect(f.card()?.kind).not.toBe("CONFLICTING");
  });
});

describe("dashboard head confirmation freshness and generations", () => {
  for (const initial of ["cold", "warm"] as const) {
    for (const write of ["none", "request", "ci"] as const) {
      test(`deferred drift outranks an older positive read after a newer capture (${initial}, ${write})`, () => {
        const f = fixture();
        f.request();
        recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
        if (initial === "warm") f.confirmHead();
        const earlier = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
        const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
        expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, earlier, headSha)).toBeTrue();
        if (write === "request") f.request();
        if (write === "ci") recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
        const pending = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
        expect(f.card()?.kind).toBe("CI_BLOCKED");
        expect(f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40))).toBeTrue();
        expect(f.card()?.kind).not.toBe("CI_BLOCKED");
        expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, pending, headSha)).toBeTrue();
        expect(f.card()?.kind).toBe("CI_BLOCKED");
      });

      test(`newer positive settlement outranks deferred drift after a same-head write (${initial}, ${write})`, () => {
        const f = fixture();
        f.request();
        recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
        if (initial === "warm") f.confirmHead();
        else f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
        const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
        const newer = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
        if (write === "request") f.request();
        if (write === "ci") recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
        f.repositories.commitDashboardHeadRead(f.repositoryId, 7, newer, headSha);
        const pending = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
        const before = f.database.sqlite
          .query(
            "SELECT confirmed_at, head_sha, settled_generation FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=7",
          )
          .get(f.repositoryId);
        expect(f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40))).toBeFalse();
        expect(
          f.database.sqlite
            .query(
              "SELECT confirmed_at, head_sha, settled_generation FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=7",
            )
            .get(f.repositoryId),
        ).toEqual(before);
        if (initial === "warm" || write === "none") expect(f.card()?.kind).toBe("CI_BLOCKED");
        expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, pending, headSha)).toBeTrue();
        expect(f.card()?.kind).toBe("CI_BLOCKED");
      });
    }
  }

  test("newer changed-head settlement protects its confirmation from deferred drift", () => {
    const f = fixture();
    f.request();
    f.confirmHead();
    const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
    const newer = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, newer, "d".repeat(40))).toBeTrue();
    f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    const before = f.database.sqlite
      .query(
        "SELECT head_sha, confirmed_at, confirmation_id FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=7",
      )
      .get(f.repositoryId);
    expect(f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40))).toBeFalse();
    expect(
      f.database.sqlite
        .query(
          "SELECT head_sha, confirmed_at, confirmation_id FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=7",
        )
        .get(f.repositoryId),
    ).toEqual(before);
  });

  test("a different queued manual head cannot revoke a fresh requested-head conflict", () => {
    const f = fixture();
    f.request();
    f.queue(7, "manual", "c".repeat(40), baseSha, false);
    f.confirmHead();
    for (let i = 0; i < 2; i++) {
      const read = f.capture();
      f.confirmHead();
      expect(f.observe(read)).toBe("applied");
      expect(f.card()?.kind).toBe("CONFLICTING");
    }
  });

  for (const previous of ["MERGEABLE", "empty"] as const) {
    test(`deferred drift fences a buffered first conflict after ${previous}`, () => {
      const f = fixture();
      f.queue();
      f.confirmHead();
      if (previous === "MERGEABLE") expect(f.observe(f.capture(), previous)).toBe("applied");
      const pending = f.capture();
      const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
      expect(f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40))).toBeTrue();
      expect(f.observe(pending)).toBe("applied");
      f.confirmHead();
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(), undefined, { baseSha })).toBe(
        "kept",
      );
      expect(f.card()?.kind).not.toBe("CONFLICTING");
      expect(f.observe(f.capture())).toBe("applied");
      expect(f.card()?.kind).toBe("CONFLICTING");
    });
  }

  test("accepted deferred positive drift permanently retires an old conflict across head ABA and UNKNOWN", () => {
    const f = fixture();
    f.queue();
    const authority = f.capture();
    expect(f.observe(authority)).toBe("applied");
    f.confirmHead();
    expect(f.card()?.kind).toBe("CONFLICTING");
    const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
    const before = f.domain();
    const oldRead = f.capture();
    const display = () => f.database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1").all();
    const prior = display();
    expect(f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40))).toBeTrue();
    expect(display()).toEqual(prior);
    expect(f.observe(oldRead)).toBe("applied");
    expect(f.domain()).toEqual(before);
    f.confirmHead();
    expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(), undefined, { baseSha })).toBe(
      "kept",
    );
    expect(f.card()?.kind).not.toBe("CONFLICTING");
    expect(f.domain()).toEqual(before);
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.card()?.kind).toBe("CONFLICTING");
  });

  for (const mode of ["inconclusive", "later confirmation", "earlier confirmation"] as const) {
    test(`accepted deferred drift after ordinary capture: ${mode}`, () => {
      const f = fixture();
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      f.confirmHead();
      const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
      const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      const confirm = () => f.repositories.commitDashboardHeadRead(f.repositoryId, 7, generation, headSha);
      if (mode === "earlier confirmation") expect(confirm()).toBeTrue();
      expect(f.card()?.kind).toBe("CI_BLOCKED");
      f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40));
      if (mode !== "earlier confirmation") expect(f.card()?.kind).not.toBe("CI_BLOCKED");
      if (mode === "later confirmation") expect(confirm()).toBeTrue();
      if (mode !== "inconclusive") expect(f.card()?.kind).toBe("CI_BLOCKED");
    });
  }

  test("accepted deferred confirmation fences older ordinary drift without fencing a newer pending read", () => {
    const f = fixture();
    f.request();
    f.confirmHead();
    expect(f.observe(f.capture())).toBe("applied");
    const older = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
    const pending = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    expect(f.repositories.settleDeferredDashboardHeadRead(deferred, headSha)).toBeTrue();
    expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, older, "c".repeat(40))).toBeFalse();
    expect(f.card()?.kind).toBe("CONFLICTING");
    expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, pending, headSha)).toBeTrue();
    expect(f.card()?.kind).toBe("CONFLICTING");
  });

  test("a stale WAL projection cannot revive a deferred moved-head settlement", () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-deferred-stale-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "state.sqlite");
    const f = fixture({ databasePath: path });
    f.request();
    recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
    f.confirmHead();
    const prior = f.database.sqlite
      .query<{ confirmation_id: string }, []>(
        "SELECT confirmation_id FROM dashboard_current_heads WHERE pull_request_number = 7",
      )
      .get()!;
    const deferred = f.repositories.captureDeferredDashboardHeadRead(f.repositoryId, 7)!;
    const reader = new ParangDatabase(path);
    databases.push(reader);
    const staleRepositories = new Repositories(reader);
    reader.sqlite.exec("BEGIN");
    const card = () => staleRepositories.dashboardStatus().cards.find((candidate) => candidate.pullRequestNumber === 7);
    expect(card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
    expect(f.repositories.settleDeferredDashboardHeadRead(deferred, "c".repeat(40))).toBeTrue();
    const row = f.database.sqlite
      .query<{ confirmation_id: string; confirmed_at: string | null }, []>(
        "SELECT confirmation_id, confirmed_at FROM dashboard_current_heads WHERE pull_request_number = 7",
      )
      .get()!;
    expect(row.confirmation_id).toBe(prior.confirmation_id);
    expect(row.confirmed_at).toBeNull();
    expect(card()?.kind).not.toBe("CI_BLOCKED");
    reader.sqlite.exec("ROLLBACK");
  });

  test("fresh confirmation reads reuse one lazy connection and close it with the owner", () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-head-reader-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "state.sqlite");
    const f = fixture({ databasePath: path });
    const owner = new ParangDatabase(path);
    const internals = owner as unknown as { dashboardConfirmationReader?: import("bun:sqlite").Database };
    expect(internals.dashboardConfirmationReader).toBeUndefined();
    f.request();
    f.confirmHead();
    const row = f.database.sqlite
      .query<{ confirmation_id: string; fence_nonce: string }, []>(
        "SELECT confirmation_id, fence_nonce FROM dashboard_current_heads WHERE pull_request_number = 7",
      )
      .get()!;
    expect(readDashboardHeadFence(owner, f.repositoryId, 7, row.confirmation_id)).toBe(row.fence_nonce);
    const connection = internals.dashboardConfirmationReader!;
    expect(connection).toBeDefined();
    for (let i = 0; i < 20; i++) {
      expect(readDashboardHeadFence(owner, f.repositoryId, 7, row.confirmation_id)).toBe(row.fence_nonce);
      expect(internals.dashboardConfirmationReader).toBe(connection);
    }
    owner.close();
    expect(() => connection.query("SELECT 1").get()).toThrow();
  });

  test("contention markers are pruned without reviving a stale WAL reader or revoking a replacement", () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-head-markers-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "state.sqlite");
    const f = fixture({ databasePath: path });
    const reader = new ParangDatabase(path);
    const writer = new ParangDatabase(path);
    databases.push(reader, writer);
    f.request();
    recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
    f.confirmHead();
    const staleRepositories = new Repositories(reader);
    const projection = (store: Repositories) =>
      store.dashboardStatus().cards.find((card) => card.pullRequestNumber === 7);
    const moved = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    reader.sqlite.exec("BEGIN");
    expect(projection(staleRepositories)?.kind).toBe("CI_BLOCKED");
    const stale = reader.sqlite
      .query<{ confirmation_id: string; fence_nonce: string }, []>(
        "SELECT confirmation_id, fence_nonce FROM dashboard_current_heads WHERE pull_request_number = 7",
      )
      .get()!;
    writer.sqlite.exec("BEGIN IMMEDIATE");
    expect(f.repositories.revokeCarriedDashboardHead(f.repositoryId, 7, moved, "c".repeat(40))).toBeTrue();
    expect(readDashboardHeadFence(reader, f.repositoryId, 7, stale.confirmation_id)).toBeUndefined();
    writer.sqlite.exec("ROLLBACK");
    f.confirmHead();
    const current = f.database.sqlite
      .query<{ confirmation_id: string; fence_nonce: string }, []>(
        "SELECT confirmation_id, fence_nonce FROM dashboard_current_heads WHERE pull_request_number = 7",
      )
      .get()!;
    expect(readDashboardHeadFence(f.database, f.repositoryId, 7, current.confirmation_id)).toBe(current.fence_nonce);
    expect(revokeDashboardConfirmation(reader, f.repositoryId, 7, stale.confirmation_id)).toBeFalse();
    // Simulate a late legacy writer leaving an old marker after replacement.
    const fenceDirectory = readdirSync(directory).find((name) => name.endsWith(".dashboard-heads"))!;
    const key = createHash("sha256")
      .update(JSON.stringify([f.repositoryId, 7]))
      .digest("hex");
    writeFileSync(join(directory, fenceDirectory, `${key}.${stale.confirmation_id}`), "");
    // A subsequent capture removes the obsolete marker while the old snapshot remains open.
    f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    expect(readdirSync(join(directory, fenceDirectory))).not.toContain(`${key}.${stale.confirmation_id}`);
    expect(projection(staleRepositories)?.kind).not.toBe("CI_BLOCKED");
    expect(projection(f.repositories)?.kind).toBe("CI_BLOCKED");
    expect(readDashboardHeadFence(reader, f.repositoryId, 7, stale.confirmation_id)).toBeUndefined();
    expect(readDashboardHeadFence(f.database, f.repositoryId, 7, current.confirmation_id)).toBe(current.fence_nonce);
    for (let i = 0; i < 10; i++) {
      f.confirmHead();
      const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      writer.sqlite.exec("BEGIN IMMEDIATE");
      expect(f.repositories.revokeCarriedDashboardHead(f.repositoryId, 7, generation, "c".repeat(40))).toBeTrue();
      writer.sqlite.exec("ROLLBACK");
    }
    expect(
      readdirSync(join(directory, fenceDirectory)).filter((name) => /^[a-f0-9]{64}\.[a-f0-9]{32}$/.test(name)).length,
    ).toBeLessThanOrEqual(1);
    expect(readDashboardHeadFence(reader, f.repositoryId, 7, stale.confirmation_id)).toBeUndefined();
    reader.sqlite.exec("ROLLBACK");
  });
  test("inconclusive reads and same-head failure fences preserve confirmed conflict and its timestamp", () =>
    withClock(() => {
      const f = fixture();
      f.queue();
      f.confirmHead();
      expect(f.observe(f.capture())).toBe("applied");
      const confirmation = () =>
        f.database.sqlite
          .query<{ confirmed_at: string }, []>(
            "SELECT confirmed_at FROM dashboard_current_heads WHERE pull_request_number = 7",
          )
          .get()!.confirmed_at;
      const original = confirmation();
      setSystemTime(clock + 1_000);
      f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.card()?.kind).toBe("CONFLICTING");
      expect(confirmation()).toBe(original);
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "PENDING");
      f.request();
      expect(f.card()?.kind).toBe("CONFLICTING");
      expect(confirmation()).toBe(original);
      f.confirmHead();
      expect(confirmation()).not.toBe(original);
    }));

  test("stale positive reads invalidate a different carried head but never a newer successful read", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      f.confirmHead();
      expect(f.observe(f.capture())).toBe("applied");
      const stale = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      f.request();
      expect(f.card()?.kind).toBe("CONFLICTING");
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, stale, "c".repeat(40))).toBeFalse();
      expect(f.card()?.lane).toBe("Queued");
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, stale, headSha)).toBeFalse();
      f.confirmHead();
      // A matching head alone cannot revive conflict evidence retired by the intervening move.
      expect(f.card()?.lane).toBe("Queued");
      expect(f.observe(f.capture())).toBe("applied");
      expect(f.card()?.kind).toBe("CONFLICTING");
      const older = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      f.request();
      const newer = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, newer, headSha)).toBeTrue();
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, newer, headSha)).toBeFalse();
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, older, "c".repeat(40))).toBeFalse();
      expect(f.card()?.kind).toBe("CONFLICTING");
    }));

  test("a later inconclusive capture cannot suppress an earlier moved-head revocation", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      f.confirmHead();
      const moved = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      const pending = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, moved, "c".repeat(40))).toBeFalse();
      expect(f.card()?.lane).toBe("Queued");
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, pending, headSha)).toBeTrue();
      expect(f.card()?.lane).toBe("Inactive");
    }));

  test.each([
    "revoke-only",
    "settle",
  ] as const)("only a final same-head read orders against an older moved-head revocation (%s)", (evidence) =>
    withClock(() => {
      const f = fixture();
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      f.confirmHead();
      const moved = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      const failed = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(
        f.repositories.commitDashboardHeadRead(f.repositoryId, 7, failed, headSha, undefined, evidence),
      ).toBeFalse();
      expect(f.card()?.lane).toBe("Inactive");
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, moved, "c".repeat(40))).toBeFalse();
      expect(f.card()?.lane).toBe(evidence === "revoke-only" ? "Queued" : "Inactive");
    }));

  test("stale same-head success does not refresh confirmation", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      f.confirmHead();
      const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      f.request();
      setSystemTime(clock + 1_000);
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, generation, headSha)).toBeFalse();
      const row = f.database.sqlite
        .query<{ confirmed_at: string }, []>(
          "SELECT confirmed_at FROM dashboard_current_heads WHERE pull_request_number = 7",
        )
        .get();
      expect(row?.confirmed_at).toBe(new Date(clock).toISOString());
    }));

  test("same-head writes retain only a current confirmation; intervening ABA cannot revive it", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      f.confirmHead();
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      const old = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      f.request(7, "c".repeat(40));
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, old, headSha)).toBe(false);
      expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      f.confirmHead();
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
    }));

  test("a newer fenced read invalidates an older SQLite confirmation even without a capture", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      const old = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(
        f.repositories.invalidateDashboardHeadRead(
          f.repositoryId,
          7,
          f.repositories.getRepository(f.repositoryId)!.managementRevision!,
        ),
      ).toBeTrue();
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, old, headSha)).toBe(false);
      expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      f.confirmHead();
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
    }));

  test("a same-head request mutation cannot certify a carried conflict over a moved read", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      f.confirmHead();
      expect(f.observe(f.capture())).toBe("applied");
      const pending = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.card()?.kind).toBe("CONFLICTING");
      f.request();
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, pending, "c".repeat(40))).toBeFalse();
      expect(f.card()?.lane).toBe("Queued");
    }));

  test("a third inconclusive poll cannot restore a conflict invalidated outside SQLite", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      f.confirmHead();
      expect(f.observe(f.capture())).toBe("applied");
      expect(f.card()?.kind).toBe("CONFLICTING");
      expect(
        f.repositories.invalidateDashboardHeadRead(
          f.repositoryId,
          7,
          f.repositories.getRepository(f.repositoryId)!.managementRevision!,
        ),
      ).toBeTrue();
      expect(f.card()?.lane).toBe("Queued");
      f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.card()?.lane).toBe("Queued");
      f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.card()?.lane).toBe("Queued");
    }));

  test("unstamped settled CI stays raw but cannot become fresh from its persistence time", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      for (const status of ["FAILED", "CANCELLED"] as const) {
        const id = f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, status, undefined, false, undefined, {
          reviewConfigId: configId,
          policyDigest,
        });
        f.confirmHead();
        expect(f.repositories.captureCiObservationCursor(f.repositoryId, 7)).toBe(id);
        expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
        recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, status);
        expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      }
    }));

  test("confirmed head and settled CI independently expire at the freshness boundary", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      f.confirmHead();
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS - 1);
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      f.confirmHead();
      expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      expect(f.card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      setSystemTime(clock + 2 * WAITING_MERGEABILITY_MAX_AGE_MS);
      recordCurrentCiSnapshot(f.repositories, f.repositoryId, 7, headSha, "FAILED");
      expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
    }));
});

describe("waiting mergeability freshness and committed CAS", () => {
  test("freshness uses final-read observedAt and expires exactly at the 120000ms boundary", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead();
      f.request();
      const observedAt = new Date(clock - 1_000).toISOString();
      expect(f.observe(f.capture(), "CONFLICTING", observedAt)).toBe("applied");
      expect(f.conflicting().mergeabilityObservedAt).toBe(observedAt);
      setSystemTime(clock - 1_000 + WAITING_MERGEABILITY_MAX_AGE_MS - 1);
      expect(f.card()?.kind).toBe("CONFLICTING");
      setSystemTime(clock - 1_000 + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
      setSystemTime(clock - 1_000 + WAITING_MERGEABILITY_MAX_AGE_MS + 1);
      expect(f.card()?.kind).not.toBe("CONFLICTING");
    }));

  test("a buffered conflict at the freshness boundary counts as a read without reviving red", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead();
      f.request();
      const captured = f.capture();
      const at = clock + WAITING_MERGEABILITY_MAX_AGE_MS;
      setSystemTime(at);
      expect(f.observe(captured, "CONFLICTING", new Date(clock).toISOString())).toBe("applied");
      expect(f.capture().expectedDisplayCursor).not.toBe(captured.expectedDisplayCursor);
      expect(f.display()[0]).toMatchObject({
        mergeability: null,
        observed_at: new Date(at).toISOString(),
        mergeable: 0,
        no_checks: 0,
      });
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
      expect(f.observe(f.capture(), "CONFLICTING", new Date(clock + 1).toISOString())).toBe("applied");
      f.confirmHead();
      expect(f.card()?.kind).toBe("CONFLICTING");
    }));

  test("a late same-base conflict preserves the original expiry and moves to the end without notice evidence", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead(1);
      f.request(1);
      f.request(2);
      const originalAt = new Date(clock - 1_000).toISOString();
      const originalLifetimeMs = 480_000;
      expect(f.observe(f.capture(1), "CONFLICTING", originalAt, baseSha, originalLifetimeMs, true)).toBe("applied");
      expect(f.observe(f.capture(2), "UNKNOWN", originalAt, baseSha, originalLifetimeMs)).toBe("applied");
      const captured = f.capture(1);
      const [first, second] = f.display() as [{ no_checks: number; commit_order: number }, { commit_order: number }];
      expect(first.no_checks).toBe(1);
      const order = () =>
        f.repositories.listWaitingMergeabilityCandidates().map(({ pullRequestNumber }) => pullRequestNumber);
      expect(order()).toEqual([1, 2]);

      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(
        f.observe(captured, "CONFLICTING", new Date(clock).toISOString(), baseSha.toUpperCase(), 960_000, true),
      ).toBe("kept");
      const current = f.capture(1);
      expect(current.expectedDisplayCursor).not.toBe(captured.expectedDisplayCursor);
      expect(f.display()).toEqual([
        {
          ...first,
          display_cursor: current.expectedDisplayCursor,
          commit_order: second.commit_order + 1,
          no_checks: 0,
        },
        second,
      ]);
      expect(order()).toEqual([2, 1]);
      f.confirmHead(1);
      expect(f.conflicting(1).mergeabilityObservedAt).toBe(originalAt);
      setSystemTime(clock - 1_000 + originalLifetimeMs);
      expect(f.card(1)?.kind).toBe("REQUESTED_AWAITING_CI");
    }));

  test("a late conflict against a different unpinned base clears the old conflict without proving mergeable", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      const observedAt = new Date(clock).toISOString();
      expect(f.observe(f.capture(), "CONFLICTING", observedAt, baseSha, 480_000, true)).toBe("applied");
      const captured = f.capture();
      const at = clock + WAITING_MERGEABILITY_MAX_AGE_MS;
      setSystemTime(at);
      expect(f.observe(captured, "CONFLICTING", observedAt, "c".repeat(40), 480_000, true)).toBe("applied");
      expect(f.capture().expectedDisplayCursor).not.toBe(captured.expectedDisplayCursor);
      expect(f.display()[0]).toMatchObject({
        mergeability: null,
        base_sha: null,
        observed_at: new Date(at).toISOString(),
        mergeable: 0,
        no_checks: 0,
      });
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    }));

  test("invalid or superseded late conflict observations cannot settle the display", () =>
    withClock(() => {
      const f = fixture();
      f.queue();
      const observedAt = new Date(clock).toISOString();
      const superseded = f.capture();
      expect(f.observe(superseded, "CONFLICTING", observedAt, baseSha, 480_000, true)).toBe("applied");
      const current = f.capture();
      expect(current.baseSha).toBe(baseSha);
      const before = f.display();
      const at = clock + WAITING_MERGEABILITY_MAX_AGE_MS;
      setSystemTime(at);
      expect(f.observe(superseded, "CONFLICTING", observedAt, baseSha, 480_000)).toBe("stale");
      expect(f.observe(current, "CONFLICTING", observedAt, "c".repeat(40), 480_000)).toBe("stale");
      expect(f.observe(current, "CONFLICTING", observedAt, "not-a-commit", 480_000)).toBe("stale");
      expect(f.observe(current, "CONFLICTING", "2026-02-30T00:00:00.000Z", baseSha, 480_000)).toBe("stale");
      expect(f.observe(current, "CONFLICTING", new Date(at + 1).toISOString(), baseSha, 480_000)).toBe("stale");
      expect(f.display()).toEqual(before);
    }));

  test("a late conflict whose CI snapshot is dropped does not settle an otherwise matching display", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      const observedAt = new Date(clock).toISOString();
      expect(f.observe(f.capture(), "CONFLICTING", observedAt, baseSha, 480_000, true)).toBe("applied");
      const authority = f.capture();
      const ciSnapshotCursor = f.repositories.captureCiObservationCursor(f.repositoryId, 7);
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      const newer = f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "PENDING");
      expect(newer).not.toBe(ciSnapshotCursor);
      expect(f.capture()).toEqual(authority);
      const buffered = {
        repositoryId: f.repositoryId,
        pullRequestNumber: 7,
        headSha,
        status: "PENDING" as const,
        ciSnapshotCursor,
        waitingMergeability: {
          authority,
          observation: { headSha, baseSha, mergeability: "CONFLICTING", observedAt, noChecks: true },
          lifetimeMs: 480_000,
        },
      };
      const before = f.display();
      expect(persistCiObservationSnapshot(f.repositories, buffered)).toBeUndefined();
      expect(processCiObservation(f.repositories, buffered).job).toBeNull();
      expect(f.repositories.captureCiObservationCursor(f.repositoryId, 7)).toBe(newer);
      expect(f.display()).toEqual(before);
    }));

  test("the lifetime is one polling cycle of the reconciliation cadence, by default the commit freshness", () => {
    expect(waitingMergeabilityLifetimeMs()).toBe(WAITING_MERGEABILITY_MAX_AGE_MS);
    expect(waitingMergeabilityLifetimeMs(120_000)).toBe(480_000);
    expect(waitingMergeabilityLifetimeMs(5)).toBe(20);
  });

  for (const lifetimeMs of [480_000, 20])
    test(`a commit stamped with a ${lifetimeMs}ms lifetime stays current until exactly observedAt plus that lifetime`, () =>
      withClock(() => {
        const f = fixture();
        setSystemTime(clock - 10);
        f.confirmHead();
        setSystemTime(clock);
        f.request();
        const observedAt = new Date(clock - 10).toISOString();
        expect(f.observe(f.capture(), "CONFLICTING", observedAt, baseSha, lifetimeMs)).toBe("applied");
        expect(f.display()).toMatchObject([
          { observed_at: observedAt, expires_at: new Date(clock - 10 + lifetimeMs).toISOString() },
        ]);
        if (lifetimeMs > WAITING_MERGEABILITY_MAX_AGE_MS) {
          setSystemTime(clock - 10 + WAITING_MERGEABILITY_MAX_AGE_MS);
          expect(f.conflicting().mergeabilityObservedAt).toBe(observedAt);
        }
        setSystemTime(clock - 10 + lifetimeMs - 1);
        expect(f.conflicting().mergeabilityObservedAt).toBe(observedAt);
        setSystemTime(clock - 10 + lifetimeMs);
        expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
        setSystemTime(clock - 10 + lifetimeMs + 1);
        expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
        // A clock that reads earlier than the observation proves nothing about it.
        setSystemTime(clock - 10 - 1);
        expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
        setSystemTime(clock - 10);
        expect(f.card()?.kind).toBe("CONFLICTING");
      }));

  test("a late conflict cannot renew an expired conflict even when the late read has a longer lifetime", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      const observedAt = new Date(clock).toISOString();
      expect(f.observe(f.capture(), "CONFLICTING", observedAt)).toBe("applied");
      const captured = f.capture();
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(f.observe(captured, "CONFLICTING", observedAt, baseSha, 480_000)).toBe("applied");
      expect(f.display()[0]).toMatchObject({ mergeability: null, mergeable: 0, no_checks: 0 });
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    }));

  test("a commit without a lifetime replaces the stamp that an invalidation left on the row", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead();
      f.request();
      const observedAt = new Date(clock).toISOString();
      expect(f.observe(f.capture(), "CONFLICTING", observedAt, baseSha, 480_000)).toBe("applied");
      // A new request epoch invalidates the row. Migration 100's triggers do not know the stamp.
      f.request(7, headSha, "2026-12-03T11:30:00.000Z");
      expect(f.display()).toMatchObject([
        { mergeability: null, committed_at: null, expires_at: new Date(clock + 480_000).toISOString() },
      ]);
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
      expect(f.observe(f.capture(), "CONFLICTING", observedAt)).toBe("applied");
      expect(f.display()).toMatchObject([{ mergeability: "CONFLICTING", expires_at: null }]);
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS - 1);
      expect(f.card()?.kind).toBe("CONFLICTING");
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    }));

  test("coalescing and repeated reads cannot refresh observedAt or change meaningful updatedAt", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead();
      f.request();
      expect(f.observe(f.capture())).toBe("applied");
      const first = f.conflicting();
      const initialCursor = f.capture().expectedDisplayCursor;
      setSystemTime(clock + 30_000);
      const beforeRead = f.display();
      expect(f.repositories.listWaitingMergeabilityCandidates()).toHaveLength(1);
      expect(f.capture().expectedDisplayCursor).toBe(initialCursor);
      expect(f.display()).toEqual(beforeRead);
      expect(f.observe(f.capture())).toBe("applied");
      const refreshed = f.conflicting();
      expect(refreshed.updatedAt).toBe(first.updatedAt);
      expect(refreshed.mergeabilityObservedAt).toBe(new Date(clock + 30_000).toISOString());
      expect(f.capture().expectedDisplayCursor).not.toBe(initialCursor);
      setSystemTime(clock + 30_000 + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(f.card()?.kind).not.toBe("CONFLICTING");
    }));

  for (const newer of ["UNKNOWN", "MERGEABLE", "computing", "UNSUPPORTED", null, "error"] as const) {
    test(`a newer committed ${newer} clears conflict and invalidates an older positive`, () => {
      const f = fixture();
      f.request();
      expect(f.observe(f.capture())).toBe("applied");
      const old = f.capture();
      const newerRead = f.capture();
      expect(newerRead).toEqual(old);
      const before = f.domain();
      const cleared =
        newer === "error" ? f.repositories.clearWaitingMergeabilityIfCurrent(newerRead) : f.observe(newerRead, newer);
      expect(cleared).toBe("applied");
      const after = f.capture();
      expect(after.expectedDisplayCursor).not.toBe(old.expectedDisplayCursor);
      expect(f.observe(old)).toBe("stale");
      expect(f.repositories.clearWaitingMergeabilityIfCurrent(old)).toBe("stale");
      expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
      expect(f.domain()).toEqual(before);
      expect(
        newer === "error" ? f.repositories.clearWaitingMergeabilityIfCurrent(after) : f.observe(after, newer),
      ).toBe("applied");
      expect(f.capture().expectedDisplayCursor).not.toBe(after.expectedDisplayCursor);
    });
  }

  test("missing current base clears prior conflict while a mismatched job base is stale", () => {
    const f = fixture();
    f.queue();
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.observe(f.capture(), "CONFLICTING", new Date().toISOString(), null)).toBe("applied");
    expect(f.card()?.kind).not.toBe("CONFLICTING");
    const current = f.capture();
    expect(f.observe(current, "CONFLICTING", new Date().toISOString(), "c".repeat(40))).toBe("stale");
    expect(f.capture()).toEqual(current);
  });

  test("a newer committed non-conflict changes meaningful time, while repeated clearing commits only advance the cursor", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead();
      f.request();
      expect(f.observe(f.capture())).toBe("applied");
      const conflictChangedAt = f.conflicting().updatedAt;
      setSystemTime(clock + 30_000);
      expect(f.observe(f.capture(), "UNKNOWN")).toBe("applied");
      const clearedChangedAt = f.card()?.updatedAt;
      expect(clearedChangedAt).not.toBe(conflictChangedAt);
      const firstCursor = f.capture().expectedDisplayCursor;
      setSystemTime(clock + 60_000);
      expect(f.observe(f.capture(), "UNKNOWN")).toBe("applied");
      expect(f.card()?.updatedAt).toBe(clearedChangedAt);
      expect(f.capture().expectedDisplayCursor).not.toBe(firstCursor);
    }));

  test("head mismatch and tampered capability fields cannot replace the captured waiting authority", () => {
    const f = fixture();
    f.queue();
    const original = f.capture();
    const mutations: Partial<WaitingMergeabilityAuthority>[] = [
      { headSha: "c".repeat(40) },
      { baseSha: "c".repeat(40) },
      { githubHost: "github.example.com" },
      { requestAuthority: "manual" },
      { authorityDigest: "e".repeat(64) },
      { expectedDisplayCursor: null },
      { expectedDisplayCursor: "invented-cursor" },
      { repositoryId: "other" },
      { pullRequestNumber: 99 },
    ];
    const before = f.display();
    for (const change of mutations) {
      expect(f.observe({ ...original, ...change })).toBe("stale");
      expect(f.repositories.clearWaitingMergeabilityIfCurrent({ ...original, ...change })).toBe("stale");
    }
    expect(
      f.repositories.commitWaitingMergeabilityIfCurrent(original, {
        headSha: "c".repeat(40),
        baseSha,
        mergeability: "CONFLICTING",
        observedAt: new Date().toISOString(),
      }),
    ).toBe("stale");
    expect(f.display()).toEqual(before);
  });
});

describe("waiting authority invalidation and ABA", () => {
  test("request-only remove/relist rejects a buffered old observation and requires a fresh captured read", () => {
    const f = fixture();
    f.confirmHead();
    f.request();
    const old = f.capture();
    const before = f.domain();
    expect(old.baseSha).toBeNull();
    expect(f.repositories.removeRepository(f.repositoryId)).toBe(true);
    expect(f.repositories.removeRepository(f.repositoryId)).toBe(false);
    expect(f.repositories.getRepository(f.repositoryId)).toMatchObject({ enabled: false, listed: false });
    const removedCursor = f.database.sqlite
      .query<{ display_cursor: string }, [string, number]>(
        "SELECT display_cursor FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(f.repositoryId, 7)?.display_cursor;
    expect(typeof removedCursor).toBe("string");
    expect(removedCursor).not.toBe(old.expectedDisplayCursor);
    expect(f.card()).toBeUndefined();
    expect(f.repositories.captureWaitingMergeabilityAuthority(f.repositoryId, 7, headSha)).toBeUndefined();
    expect(f.repositories.relistRepository(f.repositoryId, true)).toBe(true);
    expect(f.repositories.relistRepository(f.repositoryId, true)).toBe(false);
    expect(f.repositories.getRepository(f.repositoryId)).toMatchObject({ enabled: true, listed: true });
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    const fresh = f.capture();
    expect(fresh.authorityDigest).toBe(old.authorityDigest);
    expect(fresh.expectedDisplayCursor).not.toBe(old.expectedDisplayCursor);
    expect(fresh.expectedDisplayCursor).not.toBe(removedCursor);
    expect(f.observe(old)).toBe("stale");
    expect(f.repositories.clearWaitingMergeabilityIfCurrent(old)).toBe("stale");
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    const after = f.domain();
    const { repositories: _beforeRepository, ...originalAuthority } = before;
    const { repositories: _afterRepository, ...retainedAuthority } = after;
    expect(retainedAuthority).toEqual(originalAuthority);
    const beforeFreshRead = f.domain();
    expect(f.observe(fresh, "CONFLICTING", new Date().toISOString())).toBe("applied");
    expect(f.conflicting()).toMatchObject({ headSha, baseSha });
    expect(f.domain()).toEqual(beforeFreshRead);
  });

  test("a request-only conflict cannot reappear after remove/relist until a fresh final observation commits", () => {
    const f = fixture();
    f.confirmHead();
    f.request();
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.card()?.kind).toBe("CONFLICTING");
    const old = f.capture();
    expect(f.repositories.removeRepository(f.repositoryId)).toBe(true);
    expect(f.card()).toBeUndefined();
    expect(f.repositories.relistRepository(f.repositoryId, true)).toBe(true);
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    const fresh = f.capture();
    expect(fresh.expectedDisplayCursor).not.toBe(old.expectedDisplayCursor);
    const display = f.display();
    expect(f.capture()).toEqual(fresh);
    expect(f.repositories.listWaitingMergeabilityCandidates()).toEqual([fresh]);
    expect(f.display()).toEqual(display);
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");
    expect(f.observe(old)).toBe("stale");
    const before = f.domain();
    expect(f.observe(fresh, "CONFLICTING", new Date().toISOString())).toBe("applied");
    expect(f.card()?.kind).toBe("CONFLICTING");
    expect(f.domain()).toEqual(before);
  });

  test("visibility invalidates only request-only PRs alongside retained admitted work in the same repository", () => {
    const f = fixture();
    f.confirmHead(7);
    f.confirmHead(8);
    const job = f.queue(7, "manual");
    f.request(8);
    const admitted = f.capture(7);
    const requestOnly = f.capture(8);
    expect(f.observe(admitted)).toBe("applied");
    const retained = f.capture(7);
    expect(f.repositories.removeRepository(f.repositoryId)).toBe(true);
    expect(f.capture(7)).toEqual(retained);
    expect(f.conflicting(7).jobId).toBe(job.id);
    expect(f.repositories.relistRepository(f.repositoryId, true)).toBe(true);
    expect(f.capture(7)).toEqual(retained);
    expect(f.capture(8).expectedDisplayCursor).not.toBe(requestOnly.expectedDisplayCursor);
    expect(f.observe(requestOnly)).toBe("stale");
    expect(f.card(8)?.kind).toBe("REQUESTED_AWAITING_CI");
    expect(f.observe(f.capture(8))).toBe("applied");
    expect(f.conflicting(8).pullRequestNumber).toBe(8);
    markLocalReady(f.repositories);
    const live = f.repositories.claimNextReviewJob();
    if (!live?.claimToken) throw new Error("mixed visibility update must preserve the real admitted claim");
    expect(live.id).toBe(job.id);
    expect(f.repositories.hasLiveReviewClaim(live.id, live.claimToken)).toBe(true);
  });

  for (const authority of ["assignment", "manual"] as const) {
    test(`remove/relist retains admitted ${authority} display authority and genuine execution eligibility`, () => {
      const f = fixture();
      f.confirmHead();
      const job = f.queue(7, authority);
      expect(f.observe(f.capture())).toBe("applied");
      const captured = f.capture();
      const before = f.domain();
      expect(f.repositories.removeRepository(f.repositoryId)).toBe(true);
      expect(f.repositories.getRepository(f.repositoryId)).toMatchObject({ enabled: false, listed: false });
      expect(f.capture()).toEqual(captured);
      expect(f.conflicting().jobId).toBe(job.id);
      expect(f.repositories.relistRepository(f.repositoryId, false)).toBe(true);
      expect(f.repositories.getRepository(f.repositoryId)).toMatchObject({ enabled: false, listed: true });
      expect(f.capture()).toEqual(captured);
      expect(f.conflicting().jobId).toBe(job.id);
      expect(f.repositories.removeRepository(f.repositoryId)).toBe(true);
      expect(f.repositories.getRepository(f.repositoryId)).toMatchObject({ enabled: false, listed: false });
      expect(f.capture()).toEqual(captured);
      const after = f.domain();
      const { repositories: _beforeRepository, ...originalAuthority } = before;
      const { repositories: _afterRepository, ...retainedAuthority } = after;
      expect(retainedAuthority).toEqual(originalAuthority);
      markLocalReady(f.repositories);
      const live = f.repositories.claimNextReviewJob();
      if (!live?.claimToken || !live.evidenceEpoch)
        throw new Error("retained admitted authority must acquire a genuine live claim");
      expect(live).toMatchObject({ id: job.id, state: "RUNNING", requestAuthority: authority });
      expect(f.repositories.hasLiveReviewClaim(live.id, live.claimToken)).toBe(true);
      expect(
        f.database.sqlite
          .query("SELECT state, evidence_epoch FROM review_runs WHERE id = ? AND job_id = ?")
          .get(live.claimToken, job.id),
      ).toEqual({ state: "RUNNING", evidence_epoch: live.evidenceEpoch });
      expect(f.card()?.kind).toBe("RUNNING");
      expect(f.repositories.heartbeatReviewJob(live.id, live.claimToken)).toBe("renewed");
    });
  }

  test("initial tombstone invalidates a read across request clear/reopen before any positive commit", () => {
    const f = fixture();
    f.request();
    const old = f.capture();
    f.repositories.clearReviewRequest(f.repositoryId, 7, "review_request_removed", headSha);
    expect(f.repositories.captureWaitingMergeabilityAuthority(f.repositoryId, 7, headSha)).toBeUndefined();
    f.request();
    const reopened = f.capture();
    expect(reopened.expectedDisplayCursor).not.toBe(old.expectedDisplayCursor);
    expect(f.observe(old)).toBe("stale");
    expect(f.repositories.clearWaitingMergeabilityIfCurrent(old)).toBe("stale");
    expect(f.observe(reopened)).toBe("applied");
  });

  for (const field of ["head", "base", "policy", "config", "host", "requestEpoch", "principal"] as const) {
    test(`${field} effective identity change and restoration cannot resurrect an overlapping old read`, () => {
      const f = fixture();
      if (field === "principal") f.request(7, headSha, requestEpoch, "auto_self");
      else if (field === "base") f.queue();
      else f.request();
      const old = f.capture();
      const sql = f.database.sqlite;
      switch (field) {
        case "head":
          f.request(7, "c".repeat(40));
          f.request();
          break;
        case "base":
          sql.query("UPDATE review_jobs SET base_sha = ? WHERE repository_id = ?").run("c".repeat(40), f.repositoryId);
          sql.query("UPDATE review_jobs SET base_sha = ? WHERE repository_id = ?").run(baseSha, f.repositoryId);
          break;
        case "policy":
          sql.query("UPDATE repositories SET policy_digest = ? WHERE id = ?").run("e".repeat(64), f.repositoryId);
          sql.query("UPDATE repositories SET policy_digest = ? WHERE id = ?").run(policyDigest, f.repositoryId);
          break;
        case "config":
          sql.query("UPDATE repositories SET review_config_id = ? WHERE id = ?").run("e".repeat(64), f.repositoryId);
          sql.query("UPDATE repositories SET review_config_id = ? WHERE id = ?").run(configId, f.repositoryId);
          break;
        case "host":
          sql.query("UPDATE repositories SET github_host = ? WHERE id = ?").run("github.example.com", f.repositoryId);
          sql.query("UPDATE repositories SET github_host = ? WHERE id = ?").run("github.com", f.repositoryId);
          break;
        case "requestEpoch":
          f.request(7, headSha, "2026-12-03T11:30:00.000Z");
          f.request();
          break;
        case "principal":
          sql
            .query("UPDATE review_requests SET auto_self_review_user_id = '99999' WHERE repository_id = ?")
            .run(f.repositoryId);
          sql
            .query("UPDATE review_requests SET auto_self_review_user_id = '12345' WHERE repository_id = ?")
            .run(f.repositoryId);
          break;
      }
      expect(f.observe(old)).toBe("stale");
      expect(f.capture().expectedDisplayCursor).not.toBe(old.expectedDisplayCursor);
      expect(f.card()?.kind).not.toBe("CONFLICTING");
    });
  }

  test("same identity request rediscovery and CI-only evidence advance neither capability nor conflict identity", () => {
    const f = fixture();
    f.confirmHead();
    f.queue();
    expect(f.observe(f.capture())).toBe("applied");
    const old = f.capture();
    const updatedAt = f.conflicting().updatedAt;
    const ciCursor = f.repositories.captureCiObservationCursor(f.repositoryId, 7);
    f.request();
    f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "FAILED", undefined, false, sha256Hex("changed-ci"), {
      reviewConfigId: configId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(f.repositories.captureCiObservationCursor(f.repositoryId, 7)).not.toBe(ciCursor);
    expect(f.capture()).toEqual(old);
    expect(f.card()?.kind).toBe("CONFLICTING");
    expect(f.conflicting().ciObservation).toMatchObject({ status: "FAILED", running: false, requirePassedCi: true });
    expect(f.conflicting().updatedAt).not.toBeUndefined();
    const observedAt = new Date().toISOString();
    expect(f.observe(old, "CONFLICTING", observedAt)).toBe("applied");
    expect(f.conflicting().mergeabilityObservedAt).toBe(observedAt);
    expect(updatedAt).not.toBeUndefined();
  });

  test("heartbeats of a real running claim never rotate the already-invalidated waiting tombstone", () => {
    const f = fixture();
    const job = f.queue();
    const old = f.capture();
    markLocalReady(f.repositories);
    const live = f.repositories.claimNextReviewJob();
    if (!live?.claimToken) throw new Error("expected genuine running claim");
    expect(live.id).toBe(job.id);
    const display = f.display();
    f.repositories.heartbeatReviewJob(live.id, live.claimToken);
    expect(f.display()).toEqual(display);
    expect(f.observe(old)).toBe("stale");
    expect(f.card()?.kind).toBe("RUNNING");
  });

  test("real null and partial policy metadata are captured without guessed compatibility identities", () => {
    const f = fixture({ githubHost: null, partialPolicy: true });
    f.request();
    const old = f.capture();
    expect(old.githubHost).toBeNull();
    expect(old.baseSha).toBeNull();
    f.database.sqlite.query("UPDATE repositories SET policy_digest = ? WHERE id = ?").run(policyDigest, f.repositoryId);
    f.database.sqlite.query("UPDATE repositories SET policy_digest = NULL WHERE id = ?").run(f.repositoryId);
    expect(f.observe(old)).toBe("stale");
    expect(f.capture().authorityDigest).toBe(old.authorityDigest);
    expect(f.capture().expectedDisplayCursor).not.toBe(old.expectedDisplayCursor);
  });
});

describe("canonical waiting selection and stronger states", () => {
  test.each([false, true])("conflict requires a confirmed matching head for display with queued job=%s", (hasJob) => {
    const f = fixture();
    const job = hasJob ? f.queue() : undefined;
    if (!hasJob) f.request();
    const authority = f.capture();
    expect(f.observe(authority)).toBe("applied");
    const expectWaiting = () => {
      expect(f.card()).toMatchObject({
        kind: hasJob ? "QUEUED" : "REQUESTED_AWAITING_CI",
        lane: "Queued",
        headSha,
      });
      if (job) expect(f.card()).toMatchObject({ jobId: job.id, cancellable: true, priority: job.priority });
    };
    const confirm = (observed: string) => {
      const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
      expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, generation, observed)).toBe(true);
    };
    expectWaiting();
    expect(f.repositories.listWaitingMergeabilityCandidates()).toContainEqual(f.capture());
    confirm(headSha.toUpperCase());
    expect(f.card()).toMatchObject({ kind: "CONFLICTING", lane: "Inactive", headSha, baseSha });
    confirm("c".repeat(40));
    expectWaiting();
    confirm(headSha.toUpperCase());
    // The head returned, but the old conflict was observed before the move.
    expectWaiting();
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.card()).toMatchObject({ kind: "CONFLICTING", lane: "Inactive", headSha, baseSha });
    if (job) expect(f.card()).toMatchObject({ jobId: job.id, cancellable: true, priority: job.priority });
  });

  test("fresh conflicting plus failed CI has one primary conflict and the real CI detail without writes", () => {
    const f = fixture();
    f.request();
    f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "FAILED", undefined, false, sha256Hex("failed"), {
      reviewConfigId: configId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, generation, headSha)).toBe(true);
    expect(f.card()?.kind).toBe("CI_BLOCKED");
    const before = f.domain();
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.conflicting().ciStatus).toBe("FAILED");
    expect(
      f.repositories.dashboardStatus().cards.filter(({ pullRequestNumber }) => pullRequestNumber === 7),
    ).toHaveLength(1);
    expect(f.domain()).toEqual(before);
    markLocalReady(f.repositories);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  });

  test.each([
    false,
    true,
  ])("conflict precedes persistent failed CI and resolves to CI failure with queued job=%s", async (hasJob) => {
    const app = await createDashboardApp();
    const f = fixture();
    const badge = (expected: string) => {
      app.client.drawCards(f.repositories.dashboardStatus());
      const card = app.document
        .querySelector('#board a.pr-link[href="https://github.com/acme/widget/pull/7"]')
        ?.closest(".card");
      expect(card?.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
      expect(card?.querySelector(".badge")?.textContent).toBe(expected);
    };
    const job = hasJob ? f.queue() : undefined;
    if (!hasJob) f.request();
    f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "FAILED", undefined, false, sha256Hex("failed"), {
      reviewConfigId: configId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    const generation = f.repositories.captureDashboardHeadRead(f.repositoryId, 7);
    expect(f.repositories.commitDashboardHeadRead(f.repositoryId, 7, generation, headSha)).toBe(true);
    expect(f.card()).toMatchObject({ kind: hasJob ? "QUEUED" : "CI_BLOCKED", lane: "Inactive" });
    badge("CI failed");
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.card()).toMatchObject({ kind: "CONFLICTING", lane: "Inactive", tag: "CONFLICTING" });
    badge("Conflicting");
    expect(f.repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 7)).toHaveLength(1);
    expect(f.observe(f.capture(), "MERGEABLE")).toBe("applied");
    expect(f.card()).toMatchObject({ kind: hasJob ? "QUEUED" : "CI_BLOCKED", lane: "Inactive" });
    badge("CI failed");
    if (job)
      expect(
        f.database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
          ?.state,
      ).toBe("QUEUED");
  });

  test("current running CI remains visible as detail beneath a single primary conflict", () => {
    const f = fixture();
    f.confirmHead();
    f.request();
    f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "PENDING", undefined, true, sha256Hex("running"), {
      reviewConfigId: configId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
      ...ciProof("PENDING", "SATISFIED"),
      ciActivity: "in_progress",
    });
    const ordinary = f.card();
    expect(ordinary).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: true,
      ciStatus: "PENDING",
      ciObservation: { status: "PENDING", running: true, requirePassedCi: true },
    });
    const before = f.domain();
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.conflicting().ciObservation).toMatchObject({ status: "PENDING", running: true, requirePassedCi: true });
    if (ordinary?.kind === "QUEUED") expect(f.conflicting().gate).toEqual(ordinary.gate);
    expect(f.domain()).toEqual(before);
  });

  test("a manual queued job without a request projection remains a candidate and never acquires a new CI gate", () => {
    const f = fixture();
    f.confirmHead();
    const job = f.queue(7, "manual");
    f.database.sqlite.query("DELETE FROM review_requests WHERE repository_id = ?").run(f.repositoryId);
    f.confirmHead();
    const authority = f.capture();
    expect(authority).toMatchObject({ baseSha, requestAuthority: "manual" });
    const before = f.domain();
    expect(f.observe(authority)).toBe("applied");
    expect(f.conflicting()).toMatchObject({ jobId: job.id, ciBypass: true, priority: 17 });
    expect(f.domain()).toEqual(before);
    markLocalReady(f.repositories);
    expect(f.repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
  });

  test("manual and optional-CI waiting jobs remain display candidates when disabled and unlisted", () => {
    for (const manual of [false, true]) {
      const f = fixture({ requirePassedCi: manual });
      f.confirmHead();
      const job = f.queue(7, manual ? "manual" : "assignment");
      f.database.sqlite.query("UPDATE repositories SET enabled = 0, listed = 0 WHERE id = ?").run(f.repositoryId);
      f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "FAILED", undefined, false, sha256Hex("failed"), {
        reviewConfigId: configId,
        policyDigest,
      });
      const before = f.domain();
      expect(f.observe(f.capture())).toBe("applied");
      expect(f.conflicting().jobId).toBe(job.id);
      if (manual) expect(f.conflicting().ciBypass).toBe(true);
      expect(f.domain()).toEqual(before);
      markLocalReady(f.repositories);
      expect(f.repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
      expect(f.card()?.kind).toBe("RUNNING");
    }
  });

  test("closed and merged pull requests revoke waiting authority and delayed positives", () => {
    for (const merged of [false, true]) {
      const f = fixture();
      f.request();
      const old = f.capture();
      f.repositories.recordCompletedReviewSnapshot({
        repositoryId: f.repositoryId,
        pullRequestNumber: 7,
        headSha,
        status: "STALE",
        staleReason: merged ? "merged" : "closed",
        observedAt: new Date().toISOString(),
      });
      expect(f.observe(old)).toBe("stale");
      expect(f.repositories.captureWaitingMergeabilityAuthority(f.repositoryId, 7, headSha)).toBeUndefined();
      expect(f.card()?.kind).not.toBe("CONFLICTING");
    }
  });

  test("a real operator stop wins over retained conflict and rejects overlap", () => {
    const f = fixture();
    const job = f.queue();
    expect(f.observe(f.capture())).toBe("applied");
    const old = f.capture();
    f.repositories.cancelReviewJobById(job.id, "cancelled_by_dashboard");
    expect(f.card()).toMatchObject({ kind: "INACTIVE", tag: "STOPPED" });
    expect(f.observe(old)).toBe("stale");
    expect(f.repositories.captureWaitingMergeabilityAuthority(f.repositoryId, 7, headSha)).toBeUndefined();
  });

  test("a genuine checkout block remains sole BLOCKED card and never a display candidate", () => {
    const f = fixture();
    f.queue();
    expect(f.observe(f.capture())).toBe("applied");
    const old = f.capture();
    markLocalReady(f.repositories);
    const live = f.repositories.claimNextReviewJob();
    if (!live?.claimToken || !live.evidenceEpoch || !live.policyDigest || !live.requestEpoch || !live.ciFingerprint)
      throw new Error("expected exact live claim");
    const checkoutName = controllerWorktreeName({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId: live.claimToken,
    });
    const workspaceRoot = "/tmp/parang-mergeability-storage";
    const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
    const custody = {
      workspaceRoot,
      checkoutName,
      jobId: live.id,
      repositoryId: f.repositoryId,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      markerDigest: marker.digest,
      claimToken: live.claimToken,
      evidenceEpoch: live.evidenceEpoch,
    };
    f.repositories.controllerWorktrees.reserve(custody);
    expect(f.repositories.controllerWorktrees.beginMaterialization(custody)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(custody)).toBe(true);
    f.repositories.blockReviewJob(live.id, live.claimToken, {
      kind: "blocked",
      code: "checkout_policy_blocked",
      phase: "controller",
      retry: "none",
      detail: { phase: "controller", code: "checkout_policy_blocked" },
      evidenceEpoch: live.evidenceEpoch,
      requestEpoch: live.requestEpoch,
      ciFingerprint: live.ciFingerprint,
      policyDigest: live.policyDigest,
      checkoutPolicyBlock: {
        schemaVersion: 1,
        checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
        blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
        paths: [".gjc/evidence"],
        omittedPathCount: 0,
      },
    });
    expect(f.card()).toMatchObject({ kind: "INACTIVE", tag: "BLOCKED" });
    expect(f.observe(old)).toBe("stale");
    expect(f.repositories.listWaitingMergeabilityCandidates()).toEqual([]);
  });

  for (const disposition of ["pending", "deferred", "ambiguous", "confirmed"] as const) {
    test(`a real normal native publication ${disposition} outranks mergeability and is excluded from polling`, () => {
      const f = fixture();
      const job = f.queue();
      expect(f.observe(f.capture())).toBe("applied");
      const old = f.capture();
      const native = nativePublication(f, job);
      if (disposition === "deferred") {
        const retryAt = new Date(Date.now() + 60_000).toISOString();
        expect(
          f.repositories.deferPublicationReservationV2(
            native.intent.intentId,
            native.intent.actionId,
            native.reservation.claimToken,
            retryAt,
            "publication_prepost_transient",
          ),
        ).toBe(true);
        expect(
          f.repositories.deferReviewJob(
            native.live.id,
            native.live.claimToken,
            {
              kind: "retryable_lane_runtime_failure",
              code: "publication_prepost_transient",
              retry: "defer",
              phase: "publication",
              detail: { phase: "publication", code: "publication_prepost_transient" },
              evidenceEpoch: native.live.evidenceEpoch,
              requestEpoch: native.live.requestEpoch,
              ciFingerprint: native.live.ciFingerprint,
              policyDigest: native.live.policyDigest,
            },
            retryAt,
          ),
        ).toBe(true);
        expect(f.database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
          state: "QUEUED",
        });
      } else if (disposition === "pending") {
        expect(
          f.repositories.requeueInterruptedReviewJob(native.live.id, native.live.claimToken, {
            phase: "operator",
            code: "worker_shutdown",
          }),
        ).toBe(true);
        expect(f.database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
          state: "QUEUED",
        });
      } else {
        expect(
          f.repositories.fencePublicationV2({
            ...native.intent,
            actionKey: publicationActionKeyV2(native.identity),
            bodyDigest: sha256Hex(native.body),
            claimToken: native.reservation.claimToken,
            target: "formal_review",
            publisherUserId: "12345",
            publisherHost: "github.com",
          }),
        ).toBe(true);
        if (disposition === "ambiguous")
          expect(
            f.repositories.markPublicationPostAmbiguousV2(
              native.intent.intentId,
              native.intent.actionId,
              "formal_review",
            ),
          ).toBe(true);
        else
          expect(
            f.repositories.confirmPublicationPostV2({
              ...native.intent,
              publicationTarget: "formal_review",
              review: {
                reviewId: 123456,
                reviewHeadSha: headSha,
                reviewState: "APPROVED",
                submittedAt: new Date().toISOString(),
              },
            }),
          ).toBe(true);
      }
      expect(f.card()?.kind).not.toBe("CONFLICTING");
      expect(f.observe(old)).toBe("stale");
      expect(f.repositories.listWaitingMergeabilityCandidates()).toEqual([]);
    });
  }

  test("a waiting request with observed passed CI is an admission candidate, not a display-created job", () => {
    const f = fixture();
    f.confirmHead();
    f.request();
    f.repositories.recordCiSnapshot(f.repositoryId, 7, headSha, "PASSED", undefined, false, sha256Hex("passed"), {
      reviewConfigId: configId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_ADMISSION");
    const before = f.domain();
    expect(f.observe(f.capture())).toBe("applied");
    expect(f.conflicting().ciStatus).toBe("PASSED");
    expect(f.domain()).toEqual(before);
    expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(f.database.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  test("default candidate batches are bounded to 25 and committed clears advance fair polling", () => {
    const f = fixture();
    for (let pr = 1; pr <= 30; pr += 1) f.request(pr);
    const first = f.repositories.listWaitingMergeabilityCandidates();
    expect(first).toHaveLength(25);
    for (const authority of first) expect(f.repositories.clearWaitingMergeabilityIfCurrent(authority)).toBe("applied");
    const next = f.repositories.listWaitingMergeabilityCandidates();
    const previouslyMissing = next.slice(0, 5).map(({ pullRequestNumber }) => pullRequestNumber);
    expect(previouslyMissing.every((pr) => !first.some((item) => item.pullRequestNumber === pr))).toBe(true);
    expect(f.repositories.listWaitingMergeabilityCandidates(100)).toHaveLength(30);
  });

  test("candidate ordering rotates committed observations but never read attempts or backlog freshness", () =>
    withClock(() => {
      const f = fixture();
      f.request(1);
      f.request(2);
      f.request(3);
      const first = f.repositories.listWaitingMergeabilityCandidates(1)[0];
      if (!first) throw new Error("expected oldest missing evidence candidate");
      const before = f.display();
      expect(f.repositories.listWaitingMergeabilityCandidates(1)).toEqual([first]);
      expect(f.display()).toEqual(before);
      expect(f.repositories.clearWaitingMergeabilityIfCurrent(first)).toBe("applied");
      const second = f.repositories.listWaitingMergeabilityCandidates(1)[0];
      expect(second?.pullRequestNumber).not.toBe(first.pullRequestNumber);
      expect(f.repositories.listWaitingMergeabilityCandidates(25)).toHaveLength(3);
      const ordered = f.repositories.listWaitingMergeabilityCandidates(25);
      expect(ordered.at(-1)?.pullRequestNumber).toBe(first.pullRequestNumber);
      for (const item of ordered) expect(f.observe(item)).toBe("applied");
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(f.repositories.dashboardStatus().cards.some(({ kind }) => kind === "CONFLICTING")).toBe(false);
      expect(f.repositories.listWaitingMergeabilityCandidates(25)).toHaveLength(3);
      for (const limit of [0, -1, 1.5, Number.NaN])
        expect(() => f.repositories.listWaitingMergeabilityCandidates(limit)).toThrow();
    }));
});

describe("waiting display polling order and committed lifetimes", () => {
  test("a stamped observation, conflict or clear, is current until its stamp and an unstamped one until the commit freshness", () =>
    withClock(() => {
      const f = fixture();
      for (const pr of [1, 2, 3]) f.request(pr);
      const lifetimeMs = 480_000;
      expect(f.observe(f.capture(1), "CONFLICTING", new Date(clock).toISOString(), baseSha, lifetimeMs)).toBe(
        "applied",
      );
      expect(f.repositories.clearWaitingMergeabilityIfCurrent(f.capture(2))).toBe("applied");
      expect(f.repositories.clearWaitingMergeabilityIfCurrent(f.capture(3), lifetimeMs)).toBe("applied");
      const stamp = new Date(clock + lifetimeMs).toISOString();
      expect(f.display()).toMatchObject([
        { pull_request_number: 1, mergeability: "CONFLICTING", expires_at: stamp },
        { pull_request_number: 2, mergeability: null, expires_at: null },
        { pull_request_number: 3, mergeability: null, expires_at: stamp },
      ]);
      const order = () =>
        f.repositories.listWaitingMergeabilityCandidates().map(({ pullRequestNumber }) => pullRequestNumber);
      // Observations that are still current are read again in the order they were committed.
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS - 1);
      expect(order()).toEqual([1, 2, 3]);
      // One that is no longer current is read before all that still are.
      setSystemTime(clock + WAITING_MERGEABILITY_MAX_AGE_MS);
      expect(order()).toEqual([2, 1, 3]);
      setSystemTime(clock + lifetimeMs - 1);
      expect(order()).toEqual([2, 1, 3]);
      setSystemTime(clock + lifetimeMs);
      expect(order()).toEqual([1, 2, 3]);
    }));
});

describe("a read that says nothing about the conflict", () => {
  test("leaves a current conflict as committed, and clears every other state as a clear does", () =>
    withClock(() => {
      const f = fixture();
      f.confirmHead(1);
      for (const pr of [1, 2, 3, 4]) f.request(pr);
      const lifetimeMs = 480_000;
      const found = new Date(clock).toISOString();
      // 1 and 2 conflict, 3 was read mergeable, 4 has never been read.
      expect(f.observe(f.capture(1), "CONFLICTING", found, baseSha, lifetimeMs)).toBe("applied");
      expect(f.observe(f.capture(2), "CONFLICTING", found, baseSha)).toBe("applied");
      expect(f.repositories.clearWaitingMergeabilityIfCurrent(f.capture(3), lifetimeMs, found)).toBe("applied");
      const row = (pr: number) =>
        f.display().find((candidate) => (candidate as { pull_request_number: number }).pull_request_number === pr) as
          | Record<string, unknown>
          | undefined;
      const observation = (pr: number) => {
        const { display_cursor: _cursor, commit_order: _order, ...rest } = row(pr)!;
        return rest;
      };
      const before = row(1)!;
      const observed = observation(1);

      // Within the stamp the conflict stays as observed. The read still counts as one: a new
      // cursor, and the end of the polling order.
      setSystemTime(clock + lifetimeMs - 1);
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(1), lifetimeMs)).toBe("kept");
      expect(observation(1)).toEqual(observed);
      expect(row(1)!.display_cursor).not.toBe(before.display_cursor);
      expect(row(1)!.commit_order as number).toBeGreaterThan(before.commit_order as number);
      f.confirmHead(1);
      expect(f.conflicting(1).kind).toBe("CONFLICTING");
      // A read that saw the base the conflict was found against keeps it too; one that saw
      // another base does not, and is checked last below.
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(1), lifetimeMs, { baseSha })).toBe(
        "kept",
      );
      expect(observation(1)).toEqual(observed);

      // An unstamped conflict counts for the freshness a commit needs, here long past.
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(2), lifetimeMs)).toBe("applied");
      // A mergeable read and a row never read are cleared, stamped, as a clear stamps them.
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(3), lifetimeMs)).toBe("applied");
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(4), lifetimeMs)).toBe("applied");
      const now = new Date(clock + lifetimeMs - 1).toISOString();
      const stamp = new Date(clock + 2 * lifetimeMs - 1).toISOString();
      for (const pr of [2, 3, 4])
        expect(row(pr)).toMatchObject({ mergeability: null, observed_at: now, expires_at: stamp, mergeable: 0 });

      // A value that is not a commit id says nothing about the base, as no value does.
      expect(
        f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(1), lifetimeMs, {
          baseSha: "not-a-commit",
        }),
      ).toBe("kept");
      expect(observation(1)).toEqual(observed);
      // A read that saw another base clears a conflict found against the old one.
      const other = fixture();
      other.request();
      expect(
        other.observe(
          other.capture(),
          "CONFLICTING",
          new Date(clock + lifetimeMs - 1).toISOString(),
          baseSha,
          lifetimeMs,
        ),
      ).toBe("applied");
      expect(
        other.repositories.clearWaitingMergeabilityUnlessConflictCurrent(other.capture(), lifetimeMs, {
          baseSha: "f".repeat(40),
        }),
      ).toBe("applied");
      expect(other.card()?.kind).not.toBe("CONFLICTING");

      // At its stamp the conflict is no longer current, and the same read clears it.
      setSystemTime(clock + lifetimeMs);
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(1), lifetimeMs)).toBe("applied");
      expect(row(1)).toMatchObject({ mergeability: null, observed_at: new Date(clock + lifetimeMs).toISOString() });
      expect(f.card(1)?.kind).not.toBe("CONFLICTING");
    }));

  test("drops the no-checks mark of a kept conflict, as clearing the row did", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      const authority = f.capture();
      expect(
        f.repositories.commitWaitingMergeabilityIfCurrent(
          authority,
          {
            headSha: authority.headSha,
            baseSha,
            mergeability: "CONFLICTING",
            observedAt: new Date(clock).toISOString(),
            noChecks: true,
          },
          480_000,
        ),
      ).toBe("applied");
      expect(f.display()[0]).toMatchObject({ mergeability: "CONFLICTING", no_checks: 1 });
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(f.capture(), 480_000, { baseSha })).toBe(
        "kept",
      );
      expect(f.display()[0]).toMatchObject({ mergeability: "CONFLICTING", no_checks: 0 });
    }));

  test("is stale, and writes nothing, for an authority another write has replaced", () =>
    withClock(() => {
      const f = fixture();
      f.request();
      const old = f.capture();
      expect(f.observe(f.capture(), "CONFLICTING", new Date(clock).toISOString(), baseSha, 480_000)).toBe("applied");
      const committed = f.display();
      expect(f.repositories.clearWaitingMergeabilityUnlessConflictCurrent(old, 480_000)).toBe("stale");
      expect(f.display()).toEqual(committed);
    }));
});

describe("completed-review observations and the waiting display row", () => {
  const observation = {
    head_sha: headSha,
    status: "STALE",
    review_state: null,
    stale_reason: "not_resolved",
    submitted_at: null,
    verified_comment_review: 0,
    request_epoch: null,
    publisher_user_id: null,
    github_host: null,
  } as const;
  /** One completed-review row written as SQL, so that a test decides every column and every delete. */
  function insert(
    f: ReturnType<typeof fixture>,
    id: string,
    differing: Partial<Record<keyof typeof observation, string | number>> = {},
    pr = 7,
    repositoryId = f.repositoryId,
  ): void {
    const row = { ...observation, ...differing };
    f.database.sqlite
      .query(`INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, observed_at,
        head_sha, status, review_state, stale_reason, submitted_at, verified_comment_review, request_epoch,
        publisher_user_id, github_host) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        repositoryId,
        pr,
        new Date().toISOString(),
        row.head_sha,
        row.status,
        row.review_state,
        row.stale_reason,
        row.submitted_at,
        row.verified_comment_review,
        row.request_epoch,
        row.publisher_user_id,
        row.github_host,
      );
  }
  const remove = (f: ReturnType<typeof fixture>, id: string): void => {
    f.database.sqlite.query("DELETE FROM completed_review_snapshots WHERE id = ?").run(id);
  };
  const ids = (f: ReturnType<typeof fixture>) =>
    f.database.sqlite
      .query<{ id: string }, []>("SELECT id FROM completed_review_snapshots ORDER BY rowid")
      .all()
      .map(({ id }) => id);
  /** The display cursor of a pull request: every invalidation of its display row replaces it. */
  const cursor = (f: ReturnType<typeof fixture>, pr = 7, repositoryId = f.repositoryId) =>
    f.database.sqlite
      .query<{ display_cursor: string }, [string, number]>(
        "SELECT display_cursor FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repositoryId, pr)?.display_cursor;
  const notReviewed = (f: ReturnType<typeof fixture>) => ({
    repositoryId: f.repositoryId,
    pullRequestNumber: 7,
    headSha,
    status: "STALE" as const,
    staleReason: "not_resolved",
  });

  test("recording an identical observation again, with or without the compaction delete, leaves the display row alone", () => {
    const f = fixture();
    f.confirmHead();
    f.request();
    f.repositories.recordCompletedReviewSnapshot(notReviewed(f));
    expect(f.observe(f.capture())).toBe("applied");
    const committed = f.display();
    const captured = f.capture();
    const [first] = ids(f);
    // The second row of the run.
    const second = f.repositories.recordCompletedReviewSnapshot(notReviewed(f));
    expect(ids(f)).toEqual([first!, second]);
    expect(f.display()).toEqual(committed);
    // The third: its insert is followed by the delete of the second.
    const third = f.repositories.recordCompletedReviewSnapshot(notReviewed(f));
    expect(ids(f)).toEqual([first!, third]);
    expect(f.display()).toEqual(committed);
    // A read that overlapped them still commits its result.
    expect(f.capture()).toEqual(captured);
    expect(f.observe(captured)).toBe("applied");
    expect(f.card()?.kind).toBe("CONFLICTING");
  });

  test("the first observation of a pull request and an observation that differs still invalidate", () => {
    const f = fixture();
    f.request();
    expect(f.observe(f.capture())).toBe("applied");
    const beforeFirst = f.capture();
    f.repositories.recordCompletedReviewSnapshot(notReviewed(f));
    expect(f.display()).toMatchObject([{ mergeability: null, committed_at: null }]);
    expect(f.observe(beforeFirst)).toBe("stale");
    expect(f.card()?.kind).toBe("REQUESTED_AWAITING_CI");

    expect(f.observe(f.capture())).toBe("applied");
    const beforeDiffering = f.capture();
    f.repositories.recordCompletedReviewSnapshot({ ...notReviewed(f), requestEpoch });
    expect(f.display()).toMatchObject([{ mergeability: null, committed_at: null }]);
    expect(f.observe(beforeDiffering)).toBe("stale");
  });

  for (const [column, value] of Object.entries({
    head_sha: "c".repeat(40),
    status: "RESOLVED",
    review_state: "COMMENTED",
    stale_reason: "dismissed",
    submitted_at: "2026-12-03T10:00:00.000Z",
    verified_comment_review: 1,
    request_epoch: requestEpoch,
    publisher_user_id: "12345",
    github_host: "github.com",
  }))
    test(`a row that differs from its neighbour only in ${column} invalidates on insert and on delete`, () => {
      const f = fixture();
      f.request();
      insert(f, "first");
      const first = cursor(f);
      insert(f, "repeated");
      expect(cursor(f)).toBe(first);
      insert(f, "differing", { [column]: value });
      const differing = cursor(f);
      expect(differing).not.toBe(first);
      insert(f, "differing-repeated", { [column]: value });
      expect(cursor(f)).toBe(differing);
      // Its older neighbour says the same: what the pull request's latest row says does not change.
      remove(f, "differing-repeated");
      expect(cursor(f)).toBe(differing);
      // Now the older neighbour says something else in this one column.
      remove(f, "differing");
      expect(cursor(f)).not.toBe(differing);
      expect(ids(f)).toEqual(["first", "repeated"]);
    });

  test("only the nearest row of the same pull request counts as a neighbour", () => {
    const f = fixture();
    f.request(7);
    f.request(8);
    f.repositories.upsertRepository({
      id: "other-repo",
      provider: "github",
      externalId: "456",
      owner: "acme",
      name: "gadget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      reviewConfigId: configId,
      policyDigest,
    });
    f.repositories.upsertReviewRequest({
      repositoryId: "other-repo",
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestAuthority: "assignment",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    // The same observation of another pull request and of another repository's number 7.
    insert(f, "other-pr-before", {}, 8);
    insert(f, "other-repo-before", {}, 7, "other-repo");
    let previous = cursor(f);
    const invalidated = (): boolean => {
      const current = cursor(f);
      const changed = current !== previous;
      previous = current;
      return changed;
    };
    insert(f, "a-1");
    expect(invalidated()).toBe(true);
    insert(f, "b", { stale_reason: "dismissed" });
    expect(invalidated()).toBe(true);
    // The same as "a-1", but the row before it is "b".
    insert(f, "a-2");
    expect(invalidated()).toBe(true);
    insert(f, "other-pr-after", {}, 8);
    insert(f, "other-repo-after", {}, 7, "other-repo");
    expect(invalidated()).toBe(false);
    // The latest row, whose predecessor differs: the latest observation becomes "b".
    remove(f, "a-2");
    expect(invalidated()).toBe(true);
    insert(f, "a-3");
    expect(invalidated()).toBe(true);
    // The middle of a, b, a: neither neighbour says what it said.
    remove(f, "b");
    expect(invalidated()).toBe(true);
    // The first of two identical rows, then the only row left.
    remove(f, "a-1");
    expect(invalidated()).toBe(false);
    remove(f, "a-3");
    expect(invalidated()).toBe(true);
    expect(ids(f)).toEqual(["other-pr-before", "other-repo-before", "other-pr-after", "other-repo-after"]);
  });
});

test("CONFLICTING keeps precedence over a CI APPROVAL WAITING request", () => {
  const f = fixture();
  f.confirmHead();
  f.request();
  f.repositories.recordCiSnapshot(
    f.repositoryId,
    7,
    headSha,
    "PENDING",
    undefined,
    false,
    undefined,
    {
      reviewConfigId: configId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
      ...ciProof("PENDING", "SATISFIED"),
    },
    true,
  );
  expect(f.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", tag: "CI APPROVAL WAITING" });
  expect(f.observe(f.capture())).toBe("applied");
  expect(f.conflicting()).toMatchObject({ lane: "Inactive", tag: "CONFLICTING" });
});
