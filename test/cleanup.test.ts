import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  parseControllerWorktreeName,
} from "../src/runtime/gjc-controller-worktree.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey, publicationMarkerV2, type ReviewJob } from "../src/storage/repository-types.js";
import {
  cleanupLiveControllerWorktrees,
  cleanupStaleArtifacts,
  cleanupStaleWorkspaces,
} from "../src/workers/cleanup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const repository = {
  id: "cleanup-repository",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
  requirePassedCi: false,
  reviewConfigId: "c".repeat(64),
  policyDigest: "d".repeat(64),
};
const baseSha = "b".repeat(40);
const description = createDescriptionObservationV1({ title: "Cleanup", body: "Durable checkout recovery" });
let nextHead = 1;

interface CleanupFixture {
  readonly root: string;
  readonly database: ParangDatabase;
  readonly repositories: Repositories;
}

interface OwnedGeneration {
  readonly checkoutName: string;
  readonly job: ReviewJob;
  readonly claimToken: string;
  readonly evidenceEpoch: string;
  readonly headSha: string;
}

async function createFixture(): Promise<CleanupFixture> {
  const root = await mkdtemp(join(tmpdir(), "parang-live-cleanup-"));
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  markLocalReady(repositories);
  return { root, database, repositories };
}

async function createOwnedGeneration(
  fixture: CleanupFixture,
  pullRequestNumber: number,
  generation: number,
  workspaceRoot = fixture.root,
  runningJob?: ReviewJob,
): Promise<OwnedGeneration> {
  const headSha = runningJob?.headSha ?? nextHead.toString(16).padStart(40, "0");
  if (runningJob === undefined) nextHead += 1;
  let job = runningJob;
  if (job === undefined) {
    const queued = fixture.repositories.recordCiAndEnqueue(
      repository.id,
      pullRequestNumber,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
    );
    if (!queued) throw new Error("expected a real review job");
    job = fixture.repositories.claimNextReviewJob() ?? undefined;
  }
  if (!job?.claimToken || !job.evidenceEpoch || job.pullRequestNumber !== pullRequestNumber)
    throw new Error("expected an exact running review claim");
  const checkoutName = `acme-widget-pr${pullRequestNumber}-g${generation}`;
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
  const identity = {
    workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: repository.id,
    pullRequestNumber,
    headSha,
    baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
  };
  fixture.repositories.controllerWorktrees.reserve(identity);
  if (!fixture.repositories.controllerWorktrees.beginMaterialization(identity))
    throw new Error("expected custody materialization to begin");
  const checkout = join(workspaceRoot, checkoutName);
  await mkdir(checkout, { recursive: true });
  await writeFile(join(checkout, controllerWorktreeMarkerName), marker.text);
  await writeFile(join(checkout, "owned-content"), "controller checkout");
  if (!fixture.repositories.controllerWorktrees.markMaterialized(identity))
    throw new Error("expected custody materialization to complete");
  return { checkoutName, job, claimToken: job.claimToken, evidenceEpoch: job.evidenceEpoch, headSha };
}

function cancelGeneration(fixture: CleanupFixture, generation: OwnedGeneration): void {
  fixture.repositories.cancelReviewJob(generation.job.id, generation.claimToken, "fixture cancellation");
}

async function waitForPath(path: string, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await lstat(path);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForExit(child: ReturnType<typeof Bun.spawn>, timeoutMs = 4_000): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      child.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("child process did not exit")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function custodyState(fixture: CleanupFixture, checkoutName: string): string | undefined {
  return fixture.database.sqlite
    .query<{ state: string }, [string, string]>(
      "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
    )
    .get(fixture.root, checkoutName)?.state;
}

async function mark(root: string, name: string): Promise<void> {
  const markerRoot =
    parseControllerWorktreeName(name)?.attemptId === undefined ? join(root, name) : join(root, name, ".git");
  await mkdir(markerRoot, { recursive: true });
  await writeFile(
    join(markerRoot, controllerWorktreeMarkerName),
    JSON.stringify({ schemaVersion: 1, workspaceRoot: root, checkoutName: name }),
  );
}

test("live cleanup waits for child-process drain, then reclaims every owned generation without age or restart", async () => {
  const fixture = await createFixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const readyPath = join(fixture.root, "child.ready");
    const termPath = join(fixture.root, "child.term");
    const releasePath = join(fixture.root, "child.release");
    const first = await createOwnedGeneration(fixture, 17, 1);
    const second = await createOwnedGeneration(fixture, 17, 2, fixture.root, first.job);
    expect(second.job.id).toBe(first.job.id);
    child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const fs = require("node:fs");
process.on("SIGTERM", () => fs.writeFileSync(process.env.TERM_PATH, "received"));
fs.writeFileSync(process.env.READY_PATH, "ready");
setInterval(() => { if (fs.existsSync(process.env.RELEASE_PATH)) process.exit(0); }, 5);`,
      ],
      {
        cwd: join(fixture.root, first.checkoutName),
        env: { ...process.env, READY_PATH: readyPath, TERM_PATH: termPath, RELEASE_PATH: releasePath },
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    let exitSettled = false;
    const childExited = child.exited.then((code) => {
      exitSettled = true;
      return code;
    });
    await waitForPath(readyPath, "child readiness handshake");
    cancelGeneration(fixture, first);
    expect(
      fixture.repositories.controllerWorktrees.claimOwnerCleanup({
        workspaceRoot: fixture.root,
        checkoutName: first.checkoutName,
        jobId: first.job.id,
        repositoryId: repository.id,
        pullRequestNumber: 17,
        headSha: first.headSha,
        baseSha,
        markerDigest: controllerWorktreeMarker({
          workspaceRoot: fixture.root,
          checkoutName: first.checkoutName,
          headSha: first.headSha,
          baseSha,
        }).digest,
        claimToken: first.claimToken,
        evidenceEpoch: first.evidenceEpoch,
      }),
    ).toBeUndefined();

    for (const generation of [first, second]) {
      expect(Date.now() - (await lstat(join(fixture.root, generation.checkoutName))).mtimeMs).toBeLessThan(60_000);
    }
    child.kill("SIGTERM");
    await waitForPath(termPath, "child SIGTERM handshake");
    expect(child.exitCode).toBeNull();
    expect(exitSettled).toBeFalse();
    const whileDraining = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => exitSettled,
    });
    expect(whileDraining.attempts).toEqual([
      { checkoutName: first.checkoutName, trigger: "terminal", outcome: "deferred" },
      { checkoutName: second.checkoutName, trigger: "terminal", outcome: "deferred" },
    ]);
    for (const generation of [first, second])
      expect(await lstat(join(fixture.root, generation.checkoutName))).toBeDefined();

    await writeFile(releasePath, "drain complete");
    expect(await waitForExit(child)).toBe(0);
    expect(await childExited).toBe(0);
    expect(exitSettled).toBeTrue();
    const afterDrain = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => exitSettled,
    });
    expect(afterDrain.attempts).toEqual([
      { checkoutName: first.checkoutName, trigger: "terminal", outcome: "reclaimed" },
      { checkoutName: second.checkoutName, trigger: "terminal", outcome: "reclaimed" },
    ]);
    for (const generation of [first, second]) {
      await expect(lstat(join(fixture.root, generation.checkoutName))).rejects.toThrow();
      expect(custodyState(fixture, generation.checkoutName)).toBe("RECLAIMED");
    }
    expect(
      await cleanupLiveControllerWorktrees({
        workspaceRoot: fixture.root,
        custody: fixture.repositories.controllerWorktrees,
        isWorktreeReclaimable: () => true,
      }),
    ).toEqual({ afterCheckoutName: "", attempts: [] });
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    if (child !== undefined) await waitForExit(child);
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("live cleanup lifecycle triggers require the latest eligible closed or merged snapshot", async () => {
  const fixture = await createFixture();
  try {
    const cases: {
      readonly pullRequestNumber: number;
      readonly staleReason?: "closed" | "merged" | "merged_with_fix" | "dismissed";
      readonly status?: "RESOLVED" | "MERGED";
      readonly previousStaleReason?: "closed";
      readonly trigger: "lifecycle" | "terminal";
    }[] = [
      { pullRequestNumber: 21, staleReason: "closed", trigger: "lifecycle" },
      { pullRequestNumber: 22, staleReason: "merged", trigger: "lifecycle" },
      { pullRequestNumber: 23, staleReason: "merged_with_fix", trigger: "lifecycle" },
      { pullRequestNumber: 24, trigger: "terminal" },
      { pullRequestNumber: 25, status: "RESOLVED" as const, trigger: "terminal" },
      { pullRequestNumber: 26, staleReason: "dismissed", trigger: "terminal" },
      { pullRequestNumber: 27, status: "MERGED" as const, trigger: "terminal" },
      { pullRequestNumber: 28, staleReason: "dismissed", previousStaleReason: "closed", trigger: "terminal" },
    ];
    const generations = [] as OwnedGeneration[];
    for (const item of cases) {
      const generation = await createOwnedGeneration(fixture, item.pullRequestNumber, 1);
      cancelGeneration(fixture, generation);
      fixture.repositories.clearReviewRequest(
        repository.id,
        item.pullRequestNumber,
        item.staleReason ?? "fixture disposition",
        generation.headSha,
      );
      if (item.previousStaleReason !== undefined)
        fixture.repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: item.pullRequestNumber,
          headSha: generation.headSha,
          status: "STALE",
          staleReason: item.previousStaleReason,
          observedAt: new Date(Date.now()).toISOString(),
        });
      if (item.staleReason !== undefined || item.status !== undefined) {
        fixture.repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: item.pullRequestNumber,
          headSha: generation.headSha,
          status: item.status ?? "STALE",
          ...(item.staleReason === undefined ? {} : { staleReason: item.staleReason }),
          ...(item.status === "RESOLVED"
            ? { reviewState: "APPROVED" as const, submittedAt: "2026-01-01T00:00:00.000Z" }
            : item.status === "MERGED"
              ? { reviewState: "CHANGES_REQUESTED" as const, submittedAt: "2026-01-01T00:00:00.000Z" }
              : {}),
          observedAt: new Date(Date.now() + 1_000).toISOString(),
        });
      }
      generations.push(generation);
    }
    const result = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => false,
    });
    expect(Object.fromEntries(result.attempts.map((attempt) => [attempt.checkoutName, attempt.trigger]))).toEqual(
      Object.fromEntries(
        generations.map((generation) => [
          generation.checkoutName,
          cases.find((item) => item.pullRequestNumber === generation.job.pullRequestNumber)!.trigger,
        ]),
      ),
    );
    expect(result.attempts.every((attempt) => attempt.outcome === "deferred")).toBeTrue();
    for (const generation of generations)
      expect(await lstat(join(fixture.root, generation.checkoutName))).toBeDefined();
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a superseded lifecycle claim defers and a later current closed observation retries safely", async () => {
  const fixture = await createFixture();
  try {
    const generation = await createOwnedGeneration(fixture, 31, 1);
    cancelGeneration(fixture, generation);
    fixture.repositories.clearReviewRequest(repository.id, 31, "closed", generation.headSha);
    fixture.repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 31,
      headSha: generation.headSha,
      status: "STALE",
      staleReason: "closed",
      observedAt: new Date(Date.now() + 1_000).toISOString(),
    });
    let superseded = false;
    const deferred = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => {
        if (!superseded) {
          const supersedingAt = new Date(Date.now() + 2_000).toISOString();
          fixture.repositories.upsertReviewRequest({
            requestAuthority: "assignment",
            repositoryId: repository.id,
            pullRequestNumber: 31,
            headSha: "f".repeat(40),
            source: "poll",
            requestedAt: supersedingAt,
            requestEpoch: supersedingAt,
          });
          superseded = true;
        }
        return true;
      },
    });
    expect(deferred.attempts).toEqual([
      { checkoutName: generation.checkoutName, trigger: "lifecycle", outcome: "deferred" },
    ]);
    expect(custodyState(fixture, generation.checkoutName)).toBe("MATERIALIZED");
    expect(await lstat(join(fixture.root, generation.checkoutName))).toBeDefined();

    fixture.repositories.clearReviewRequest(repository.id, 31, "closed", "f".repeat(40));
    fixture.repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 31,
      headSha: generation.headSha,
      status: "STALE",
      staleReason: "closed",
      observedAt: new Date(Date.now() + 3_000).toISOString(),
    });
    const retried = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(retried.attempts).toEqual([
      { checkoutName: generation.checkoutName, trigger: "lifecycle", outcome: "reclaimed" },
    ]);
    await expect(lstat(join(fixture.root, generation.checkoutName))).rejects.toThrow();
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a committed lifecycle reap cannot touch a fresh checkout after the PR reopens", async () => {
  const fixture = await createFixture();
  try {
    const oldGeneration = await createOwnedGeneration(fixture, 33, 1);
    cancelGeneration(fixture, oldGeneration);
    fixture.repositories.clearReviewRequest(repository.id, 33, "closed", oldGeneration.headSha);
    fixture.repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 33,
      headSha: oldGeneration.headSha,
      status: "STALE",
      staleReason: "closed",
      observedAt: new Date(Date.now() + 1_000).toISOString(),
    });

    const committedCleanup = cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(custodyState(fixture, oldGeneration.checkoutName)).toBe("REAPING");

    const reopenedHead = nextHead.toString(16).padStart(40, "0");
    fixture.repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 33,
      headSha: reopenedHead,
      status: "STALE",
      staleReason: "new_request",
      observedAt: new Date(Date.now() + 2_000).toISOString(),
    });
    const freshGenerationPromise = createOwnedGeneration(fixture, 33, 2);
    const freshGeneration = await freshGenerationPromise;
    expect(freshGeneration.headSha).toBe(reopenedHead);
    expect(freshGeneration.checkoutName).not.toBe(oldGeneration.checkoutName);

    const oldResult = await committedCleanup;
    expect(oldResult.attempts).toEqual([
      { checkoutName: oldGeneration.checkoutName, trigger: "lifecycle", outcome: "reclaimed" },
    ]);
    await expect(lstat(join(fixture.root, oldGeneration.checkoutName))).rejects.toThrow();
    expect(await lstat(join(fixture.root, freshGeneration.checkoutName, "owned-content"))).toBeDefined();
    expect(custodyState(fixture, freshGeneration.checkoutName)).toBe("MATERIALIZED");

    const afterReopen = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(afterReopen.attempts.some((attempt) => attempt.checkoutName === freshGeneration.checkoutName)).toBeFalse();
    expect(await lstat(join(fixture.root, freshGeneration.checkoutName, "owned-content"))).toBeDefined();
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("publication action barriers defer lifecycle cleanup until released", async () => {
  const fixture = await createFixture();
  try {
    const headSha = (nextHead++).toString(16).padStart(40, "0");
    const requestEpoch = new Date(Date.now() - 1_000).toISOString();
    const ciFingerprint = sha256Hex(canonicalizeJson({ headSha, status: "PASSED", running: false }));
    fixture.repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 32,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    fixture.repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 32,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const queued = fixture.repositories.recordCiAndEnqueue(
      repository.id,
      32,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        requestEpoch,
        ciFingerprint,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      false,
      false,
      0,
      ciFingerprint,
    );
    if (!queued) throw new Error("expected publication job admission");
    const claimed = fixture.repositories.claimNextReviewJob();
    if (!claimed) throw new Error("expected publication job claim");
    const generation = await createOwnedGeneration(fixture, 32, 1, fixture.root, claimed);
    const job = generation.job;
    if (!job.evidenceEpoch || !job.ciFingerprint || !job.requestEpoch || !job.claimToken)
      throw new Error("publication fixture requires exact review authority");
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 32,
      headSha: generation.headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch,
      requestEpoch: job.requestEpoch,
      ciFingerprint: job.ciFingerprint,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 32,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    };
    const body = `cleanup publication barrier\n${publicationMarkerV2(identity)}`;
    const action = fixture.repositories.materializePublicationIntentV2({
      ...identity,
      body,
      publisherUserId: "12345",
      publisherLogin: "reviewer",
      publisherHost: repository.githubHost,
    });
    const reservation = fixture.repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: job.id,
      jobEpoch: job.evidenceEpoch,
      jobClaimToken: job.claimToken,
    });
    if (!reservation) throw new Error("expected a real publication action reservation");
    cancelGeneration(fixture, generation);
    fixture.repositories.clearReviewRequest(repository.id, 32, "closed", generation.headSha);
    fixture.repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 32,
      headSha: generation.headSha,
      status: "STALE",
      staleReason: "merged",
      observedAt: new Date(Date.now() + 1_000).toISOString(),
    });

    const blocked = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(blocked.attempts).toEqual([
      { checkoutName: generation.checkoutName, trigger: "lifecycle", outcome: "deferred" },
    ]);
    expect(custodyState(fixture, generation.checkoutName)).toBe("MATERIALIZED");
    expect(await lstat(join(fixture.root, generation.checkoutName))).toBeDefined();

    expect(
      fixture.repositories.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken),
    ).toBeTrue();
    const retried = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(retried.attempts).toEqual([
      { checkoutName: generation.checkoutName, trigger: "lifecycle", outcome: "reclaimed" },
    ]);
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a deferred low-name candidate cannot starve later bounded keyset pages", async () => {
  const fixture = await createFixture();
  try {
    const generations = [] as OwnedGeneration[];
    for (const pullRequestNumber of [10, 20, 30]) {
      const generation = await createOwnedGeneration(fixture, pullRequestNumber, 1);
      cancelGeneration(fixture, generation);
      generations.push(generation);
    }
    const first = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: (name) => name !== generations[0]!.checkoutName,
      limit: 1,
    });
    expect(first.attempts).toEqual([
      { checkoutName: generations[0]!.checkoutName, trigger: "terminal", outcome: "deferred" },
    ]);
    expect(first.afterCheckoutName).toBe(generations[0]!.checkoutName);

    const second = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
      afterCheckoutName: first.afterCheckoutName,
      limit: 1,
    });
    expect(second.attempts).toEqual([
      { checkoutName: generations[1]!.checkoutName, trigger: "terminal", outcome: "reclaimed" },
    ]);
    expect(second.afterCheckoutName).toBe(generations[1]!.checkoutName);

    const third = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
      afterCheckoutName: second.afterCheckoutName,
      limit: 1,
    });
    expect(third.attempts).toEqual([
      { checkoutName: generations[2]!.checkoutName, trigger: "terminal", outcome: "reclaimed" },
    ]);
    expect(custodyState(fixture, generations[0]!.checkoutName)).toBe("MATERIALIZED");
    for (const generation of generations.slice(1))
      await expect(lstat(join(fixture.root, generation.checkoutName))).rejects.toThrow();
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("default live-cleanup pages are capped at fifty and resume at the exact cursor", async () => {
  const fixture = await createFixture();
  try {
    const generations = [await createOwnedGeneration(fixture, 70, 1)];
    for (let generation = 2; generation <= 51; generation++)
      generations.push(await createOwnedGeneration(fixture, 70, generation, fixture.root, generations[0]!.job));
    cancelGeneration(fixture, generations[0]!);

    const firstPage = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => false,
    });
    expect(firstPage.attempts).toHaveLength(50);
    expect(firstPage.afterCheckoutName).toBe(firstPage.attempts[49]!.checkoutName);
    expect(firstPage.attempts.every((attempt) => attempt.outcome === "deferred")).toBeTrue();

    const secondPage = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => false,
      afterCheckoutName: firstPage.afterCheckoutName,
    });
    expect(secondPage.attempts).toHaveLength(1);
    expect(secondPage.afterCheckoutName).toBe("");
    expect(secondPage.attempts[0]!.checkoutName).not.toBe(firstPage.afterCheckoutName);
    for (const generation of generations)
      expect(await lstat(join(fixture.root, generation.checkoutName, "owned-content"))).toBeDefined();
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("live cleanup refuses tampered markers and checkout/root symlinks while preserving siblings", async () => {
  const fixture = await createFixture();
  const outside = await mkdtemp(join(tmpdir(), "parang-live-cleanup-outside-"));
  const rootAlias = `${fixture.root}-symlink`;
  try {
    const tampered = await createOwnedGeneration(fixture, 41, 1);
    const linked = await createOwnedGeneration(fixture, 42, 1);
    cancelGeneration(fixture, tampered);
    cancelGeneration(fixture, linked);
    await writeFile(join(fixture.root, tampered.checkoutName, controllerWorktreeMarkerName), "tampered marker\n");
    const linkedTarget = join(outside, "real-checkout");
    await rename(join(fixture.root, linked.checkoutName), linkedTarget);
    await symlink(linkedTarget, join(fixture.root, linked.checkoutName));

    const gjcSibling = join(fixture.root, ".gjc");
    const nativeSibling = join(fixture.root, `.review-tree-facts-review-tree-${"a".repeat(64)}`);
    const sessionSibling = join(fixture.root, ".native-session-state");
    await mkdir(gjcSibling);
    await mkdir(nativeSibling);
    await mkdir(sessionSibling);
    await writeFile(join(gjcSibling, "keep"), "GJC-owned");
    await writeFile(join(nativeSibling, "keep"), "native-facts-owned");
    await writeFile(join(sessionSibling, "keep"), "session-owned");

    const result = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(result.attempts).toEqual([
      { checkoutName: tampered.checkoutName, trigger: "terminal", outcome: "refused" },
      { checkoutName: linked.checkoutName, trigger: "terminal", outcome: "refused" },
    ]);
    expect(custodyState(fixture, tampered.checkoutName)).toBe("PRESERVED");
    expect(custodyState(fixture, linked.checkoutName)).toBe("PRESERVED");
    expect(await lstat(join(fixture.root, tampered.checkoutName, "owned-content"))).toBeDefined();
    expect((await lstat(join(fixture.root, linked.checkoutName))).isSymbolicLink()).toBeTrue();
    expect(await lstat(join(linkedTarget, "owned-content"))).toBeDefined();
    expect(await lstat(join(gjcSibling, "keep"))).toBeDefined();
    expect(await lstat(join(nativeSibling, "keep"))).toBeDefined();
    expect(await lstat(join(sessionSibling, "keep"))).toBeDefined();

    await symlink(fixture.root, rootAlias);
    const rootLinked = await createOwnedGeneration(fixture, 43, 1, rootAlias);
    cancelGeneration(fixture, rootLinked);
    const rootRefused = await cleanupLiveControllerWorktrees({
      workspaceRoot: rootAlias,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(rootRefused.attempts).toEqual([
      { checkoutName: rootLinked.checkoutName, trigger: "terminal", outcome: "refused" },
    ]);
    expect(
      fixture.database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(rootAlias, rootLinked.checkoutName)?.state,
    ).toBe("PRESERVED");
    expect(await lstat(join(fixture.root, rootLinked.checkoutName, "owned-content"))).toBeDefined();
  } finally {
    fixture.database.close();
    await rm(rootAlias, { force: true });
    await rm(fixture.root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("live cleanup resumes exact persisted REAPING quarantine after a crash", async () => {
  const fixture = await createFixture();
  try {
    const generation = await createOwnedGeneration(fixture, 51, 1);
    cancelGeneration(fixture, generation);
    const reclaim = fixture.repositories.controllerWorktrees.claimTerminalCleanup(
      fixture.root,
      generation.checkoutName,
    );
    if (!reclaim) throw new Error("expected durable terminal cleanup authority");
    expect(reclaim.checkoutName).toBe(generation.checkoutName);
    await rename(join(fixture.root, generation.checkoutName), join(fixture.root, reclaim.quarantineName));
    expect(custodyState(fixture, generation.checkoutName)).toBe("REAPING");
    expect(fixture.repositories.controllerWorktrees.listReapingCleanup(fixture.root)).toContainEqual(reclaim);
    await expect(lstat(join(fixture.root, generation.checkoutName))).rejects.toThrow();
    expect(await lstat(join(fixture.root, reclaim.quarantineName, controllerWorktreeMarkerName))).toBeDefined();

    const recovered = await cleanupLiveControllerWorktrees({
      workspaceRoot: fixture.root,
      custody: fixture.repositories.controllerWorktrees,
      isWorktreeReclaimable: () => true,
    });
    expect(recovered.attempts).toEqual([
      { checkoutName: generation.checkoutName, trigger: "terminal", outcome: "reclaimed" },
    ]);
    expect(custodyState(fixture, generation.checkoutName)).toBe("RECLAIMED");
    await expect(lstat(join(fixture.root, reclaim.quarantineName))).rejects.toThrow();
  } finally {
    fixture.database.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test.skipIf(process.getuid?.() === 0)(
  "a filesystem reaper failure is recorded without starving independent candidates",
  async () => {
    const fixture = await createFixture();
    let blockedCheckoutName: string | undefined;
    try {
      const blocked = await createOwnedGeneration(fixture, 61, 1);
      blockedCheckoutName = blocked.checkoutName;
      const independent = await createOwnedGeneration(fixture, 62, 1);
      cancelGeneration(fixture, blocked);
      cancelGeneration(fixture, independent);
      const blockedMarker = join(fixture.root, blocked.checkoutName, controllerWorktreeMarkerName);
      await chmod(blockedMarker, 0o000);

      const firstPass = await cleanupLiveControllerWorktrees({
        workspaceRoot: fixture.root,
        custody: fixture.repositories.controllerWorktrees,
        isWorktreeReclaimable: () => true,
      });
      expect(firstPass.attempts).toHaveLength(2);
      expect(firstPass.attempts.find((attempt) => attempt.checkoutName === blocked.checkoutName)?.outcome).toBe(
        "failed",
      );
      expect(firstPass.attempts.find((attempt) => attempt.checkoutName === independent.checkoutName)?.outcome).toBe(
        "reclaimed",
      );
      expect(custodyState(fixture, blocked.checkoutName)).toBe("REAPING");
      expect(custodyState(fixture, independent.checkoutName)).toBe("RECLAIMED");

      const quarantine = fixture.repositories.controllerWorktrees
        .listReapingCleanup(fixture.root)
        .find((candidate) => candidate.checkoutName === blocked.checkoutName);
      if (!quarantine) throw new Error("failed filesystem cleanup lost its exact quarantine authority");
      await chmod(blockedMarker, 0o644);
      const retry = await cleanupLiveControllerWorktrees({
        workspaceRoot: fixture.root,
        custody: fixture.repositories.controllerWorktrees,
        isWorktreeReclaimable: () => true,
      });
      expect(retry.attempts).toEqual([
        { checkoutName: blocked.checkoutName, trigger: "terminal", outcome: "reclaimed" },
      ]);
      expect(custodyState(fixture, blocked.checkoutName)).toBe("RECLAIMED");
    } finally {
      if (blockedCheckoutName !== undefined)
        await chmod(join(fixture.root, blockedCheckoutName, controllerWorktreeMarkerName), 0o644).catch(
          () => undefined,
        );
      const reaping = fixture.repositories.controllerWorktrees.listReapingCleanup(fixture.root);
      for (const candidate of reaping) {
        await chmod(join(fixture.root, candidate.quarantineName), 0o700).catch(() => undefined);
        await chmod(join(fixture.root, candidate.quarantineName, controllerWorktreeMarkerName), 0o644).catch(
          () => undefined,
        );
      }
      fixture.database.close();
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

test("periodic cleanup removes only evidence-reclaimable controller worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-"));
  try {
    const activeName = "acme-widget-pr7-g1";
    const staleName = "acme-widget-pr7-aclaim-2";
    const active = join(root, activeName);
    const stale = join(root, staleName);
    await mkdir(active, { recursive: true });
    await mkdir(stale, { recursive: true });
    await mark(root, activeName);
    await mark(root, staleName);
    await writeFile(join(stale, "stale"), "stale");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(active, old, old);
    await utimes(stale, old, old);
    const diagnostics: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 1,
      now: () => new Date("2026-08-21T00:00:00.000Z"),
      reclaim: async (name) => {
        if (name !== staleName) return "refused";
        await rm(join(root, name), { recursive: true, force: true });
        return "removed";
      },
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(1);
    expect(await lstat(active)).toBeDefined();
    await expect(lstat(stale)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace-only scan continues after a candidate fails and retries without bypassing refusal", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-independent-"));
  try {
    const failed = "acme-widget-pr1-g1";
    const eligible = "acme-widget-pr2-g1";
    const active = "acme-widget-pr3-g1";
    const failedAgain = "acme-widget-pr4-g1";
    for (const name of [failed, eligible, active, failedAgain]) {
      await mkdir(join(root, name));
      await mark(root, name);
    }
    let blocked = true;
    const seen: string[] = [];
    const options = {
      workspaceRoot: root,
      maxAgeMs: 0,
      now: () => new Date("2100-01-01T00:00:00.000Z"),
      reclaim: async (name: string): Promise<"removed" | "refused"> => {
        seen.push(name);
        if ((name === failed || name === failedAgain) && blocked) throw new Error(`reclaim unavailable: ${name}`);
        if (name === active) return "refused";
        await rm(join(root, name), { recursive: true });
        return "removed";
      },
    };
    const failures: { name: string; message: string; reclaimAttempted: boolean }[] = [];
    const report = (name: string, error: unknown, reclaimAttempted: boolean) =>
      failures.push({ name, message: String(error), reclaimAttempted });
    await expect(cleanupStaleWorkspaces(options, report)).rejects.toThrow("stale workspace cleanup failed");
    expect(seen.sort()).toEqual([failed, eligible, active, failedAgain].sort());
    expect(failures).toEqual(
      expect.arrayContaining([
        { name: failed, message: `Error: reclaim unavailable: ${failed}`, reclaimAttempted: true },
        { name: failedAgain, message: `Error: reclaim unavailable: ${failedAgain}`, reclaimAttempted: true },
      ]),
    );
    await expect(lstat(join(root, eligible))).rejects.toThrow();
    expect(await lstat(join(root, failed))).toBeDefined();
    expect(await lstat(join(root, active))).toBeDefined();
    blocked = false;
    expect(await cleanupStaleWorkspaces(options, report)).toEqual({ workspacesRemoved: 2 });
    await expect(lstat(join(root, failed))).rejects.toThrow();
    expect(await lstat(join(root, active))).toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("both cleanup scans preserve retained review evidence and report only the unrelated sibling", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-evidence-"));
  try {
    const evidence = join(root, ".review-evidence");
    const attempt = join(evidence, "attempt-1");
    const manifest = join(attempt, "parang-evidence.json");
    await mkdir(attempt, { recursive: true });
    await writeFile(manifest, "retained");
    const sibling = join(root, ".review-evidence-other");
    const old = new Date(0);
    await utimes(attempt, old, old);
    await utimes(evidence, old, old);
    for (const fallback of [false, true]) {
      const diagnostics: string[] = [];
      const reclaimed: string[] = [];
      const options = {
        workspaceRoot: root,
        maxAgeMs: 1,
        reclaim: async (name: string) => {
          reclaimed.push(name);
          return "refused" as const;
        },
        diagnose: (message: string) => diagnostics.push(message),
      };
      const scan = () =>
        fallback
          ? cleanupStaleWorkspaces(options, (_name, error) => {
              throw error;
            })
          : cleanupStaleArtifacts(options);
      expect((await scan()).workspacesRemoved).toBe(0);
      expect(diagnostics).toEqual([]);
      await mkdir(sibling);
      expect((await scan()).workspacesRemoved).toBe(0);
      await rm(sibling, { recursive: true });
      expect(reclaimed).toEqual([]);
      expect(await readFile(manifest, "utf8")).toBe("retained");
      expect(diagnostics).toEqual(["skipping unknown workspace child"]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("periodic cleanup preserves unknown and symlink children", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-safe-"));
  try {
    const outside = join(root, "outside");
    const link = join(root, "acme-widget-pr7-g1");
    await mkdir(outside);
    await symlink(outside, link);
    await mkdir(join(root, "unknown"));
    const unmarked = join(root, "acme-widget-pr7-aclaim-2");
    await mkdir(unmarked);
    const factsName = `.review-tree-facts-review-tree-${"a".repeat(64)}`;
    await mkdir(join(root, factsName));
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(link, old, old);
    await utimes(join(root, "unknown"), old, old);
    await utimes(unmarked, old, old);
    const diagnostics: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 1,
      now: () => new Date("2026-08-21T00:00:00.000Z"),
      reclaim: async () => "refused",
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await lstat(join(root, "unknown"))).toBeDefined();
    expect(await lstat(unmarked)).toBeDefined();
    expect(await lstat(join(root, factsName))).toBeDefined();
    expect(diagnostics.includes("skipping unknown workspace child")).toBe(true);
    expect(diagnostics.includes("preserving unmarked workspace child")).toBe(true);
    expect(diagnostics.some((message) => message.includes(factsName))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("malformed named files and metadata symlinks do not stop later eligible cleanup", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-malformed-"));
  const outside = await mkdtemp(join(tmpdir(), "parang-cleanup-outside-"));
  try {
    const fileNames = ["aaa-widget-pr1-g1", "aaa-widget-pr2-aclaim-2"];
    for (const name of fileNames) await writeFile(join(root, name), "preserve me");
    const linkedName = "aaa-widget-pr3-aclaim-3";
    await mkdir(join(root, linkedName));
    await writeFile(
      join(outside, controllerWorktreeMarkerName),
      JSON.stringify({
        schemaVersion: 1,
        workspaceRoot: root,
        checkoutName: linkedName,
      }),
    );
    await symlink(outside, join(root, linkedName, ".git"));
    const eligibleName = "zzz-widget-pr4-aclaim-4";
    await mkdir(join(root, eligibleName));
    await mark(root, eligibleName);
    const seen: string[] = [];
    const diagnostics: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 0,
      now: () => new Date("2100-01-01T00:00:00.000Z"),
      diagnose: (message) => diagnostics.push(message),
      reclaim: async (name) => {
        seen.push(name);
        await rm(join(root, name), { recursive: true });
        return "removed";
      },
    });
    expect(result.workspacesRemoved).toBe(1);
    expect(seen).toEqual([eligibleName]);
    for (const name of fileNames) expect((await lstat(join(root, name))).isFile()).toBeTrue();
    expect((await lstat(join(root, linkedName, ".git"))).isSymbolicLink()).toBeTrue();
    expect((await lstat(join(outside, controllerWorktreeMarkerName))).isFile()).toBeTrue();
    expect(diagnostics).toContain("preserving non-directory workspace child");
    expect(diagnostics).toContain("preserving unmarked workspace child");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
