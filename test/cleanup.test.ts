import { expect, test } from "bun:test";
import { lstat, lutimes, mkdir, mkdtemp, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  reclaimAuthorizedControllerWorktree,
} from "../src/runtime/gjc-controller-worktree.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { publicationMarkerV2, type PublicationIntentV2Identity } from "../src/storage/repository-types.js";
import { cleanupStaleArtifacts } from "../src/workers/cleanup.js";

test("periodic cleanup delegates only old named entries to async exact custody", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-"));
  try {
    const active = join(root, "acme-widget-pr7-g1");
    const stale = join(root, "acme-widget-pr7-g2");
    const recent = join(root, "acme-widget-pr7-g3");
    await mkdir(active, { recursive: true });
    await mkdir(stale, { recursive: true });
    await mkdir(recent);
    await writeFile(join(stale, "stale"), "stale");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(active, old, old);
    await utimes(stale, old, old);
    const diagnostics: string[] = [];
    const claimed: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 1,
      now: () => new Date("2026-08-21T00:00:00.000Z"),
      reclaim: async (name) => {
        claimed.push(name);
        return "refused";
      },
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(0);
    expect(claimed.sort()).toEqual(["acme-widget-pr7-g1", "acme-widget-pr7-g2"]);
    expect(await lstat(active)).toBeDefined();
    expect(await lstat(stale)).toBeDefined();
    expect(await lstat(recent)).toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("periodic cleanup continues after a child disappears between listing and stat", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-race-"));
  try {
    const old = new Date("2000-01-01T00:00:00.000Z");
    for (const name of ["acme-widget-pr7-g1", "acme-widget-pr7-g2", "acme-widget-pr7-g3"]) {
      await mkdir(join(root, name));
      await utimes(join(root, name), old, old);
    }
    const [trigger, disappeared, stale] = await readdir(root);
    if (!trigger || !disappeared || !stale) throw new Error("expected three workspace children");
    const claimed: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 1,
      now: () => new Date("2026-08-21T00:00:00.000Z"),
      reclaim: async (name) => {
        claimed.push(name);
        if (name === trigger) {
          // Simulate an independent owner removing the next child after readdir.
          await rm(join(root, disappeared), { recursive: true });
        }
        return "refused";
      },
    });
    expect(claimed).toEqual([trigger, stale]);
    expect(result.workspacesRemoved).toBe(0);
    expect(await lstat(join(root, trigger))).toBeDefined();
    expect(await lstat(join(root, stale))).toBeDefined();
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
    const factsName = `.review-tree-facts-review-tree-${"a".repeat(64)}`;
    await mkdir(join(root, factsName));
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(link, old, old);
    await utimes(join(root, "unknown"), old, old);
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
    expect(await lstat(join(root, factsName))).toBeDefined();
    expect(diagnostics.some((message) => message.includes("unknown"))).toBe(true);
    expect(diagnostics.some((message) => message.includes(factsName))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("exact terminal custody reclaims a marker-bound checkout but preserves foreign and dirty siblings", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-custody-cleanup-"));
  const database = new ParangDatabase(":memory:");
  try {
    const checkoutName = "acme-widget-pr7-g1";
    const checkout = join(root, checkoutName);
    await mkdir(checkout);
    const git = (...args: string[]): string => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd: checkout,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "--quiet");
    await writeFile(join(checkout, "tracked"), "tracked content");
    git("add", "tracked");
    git("-c", "user.name=Cleanup", "-c", "user.email=cleanup@example.test", "commit", "--quiet", "-m", "fixture");
    const headSha = git("rev-parse", "HEAD");
    const branch = git("symbolic-ref", "--short", "HEAD");
    git("checkout", "--quiet", "--detach", headSha);
    git("branch", "-D", branch);
    const repositories = new Repositories(database);
    const repository = {
      id: "cleanup-repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
    };
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: "Cleanup", body: "Exact custody" });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, {
      baseSha: headSha,
      reviewConfigId: repository.reviewConfigId,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    })!;
    const job = repositories.claimNextReviewJob()!;
    const dirtyName = "acme-widget-pr8-g1";
    const linkName = "acme-widget-pr9-g1";
    const marker = controllerWorktreeMarker({
      workspaceRoot: root,
      checkoutName,
      headSha: job.headSha,
      baseSha: job.baseSha,
    });
    const identity = {
      workspaceRoot: root,
      checkoutName,
      jobId: job.id,
      repositoryId: job.repositoryId,
      pullRequestNumber: job.pullRequestNumber,
      headSha: job.headSha,
      baseSha: job.baseSha,
      markerDigest: marker.digest,
      claimToken: job.claimToken!,
      ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
    };
    repositories.controllerWorktrees.reserve(identity);
    expect(repositories.controllerWorktrees.beginMaterialization(identity)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(identity)).toBe(true);
    await writeFile(join(root, checkoutName, controllerWorktreeMarkerName), marker.text);
    const cloned = Bun.spawnSync(["git", "clone", "--quiet", checkout, join(root, dirtyName)], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (cloned.exitCode !== 0) throw new Error(cloned.stderr.toString());
    const dirtyQueued = repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, {
      baseSha: headSha,
      reviewConfigId: repository.reviewConfigId,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    })!;
    const dirtyJob = repositories.claimNextReviewJob()!;
    const dirtyMarker = controllerWorktreeMarker({
      workspaceRoot: root,
      checkoutName: dirtyName,
      headSha,
      baseSha: headSha,
    });
    const dirtyIdentity = {
      ...identity,
      checkoutName: dirtyName,
      jobId: dirtyJob.id,
      pullRequestNumber: dirtyJob.pullRequestNumber,
      claimToken: dirtyJob.claimToken!,
      markerDigest: dirtyMarker.digest,
      ...(dirtyJob.evidenceEpoch === undefined ? {} : { evidenceEpoch: dirtyJob.evidenceEpoch }),
    };
    repositories.controllerWorktrees.reserve(dirtyIdentity);
    expect(repositories.controllerWorktrees.beginMaterialization(dirtyIdentity)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(dirtyIdentity)).toBe(true);
    await writeFile(join(root, dirtyName, controllerWorktreeMarkerName), dirtyMarker.text);
    await writeFile(join(root, dirtyName, "user-untracked.txt"), "preserve user content");
    const linkQueued = repositories.recordCiAndEnqueue(repository.id, 9, headSha, "PASSED", undefined, {
      baseSha: headSha,
      reviewConfigId: repository.reviewConfigId,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    })!;
    const linkJob = repositories.claimNextReviewJob()!;
    const linkMarker = controllerWorktreeMarker({
      workspaceRoot: root,
      checkoutName: linkName,
      headSha,
      baseSha: headSha,
    });
    const linkIdentity = {
      ...identity,
      checkoutName: linkName,
      jobId: linkJob.id,
      pullRequestNumber: linkJob.pullRequestNumber,
      claimToken: linkJob.claimToken!,
      markerDigest: linkMarker.digest,
      ...(linkJob.evidenceEpoch === undefined ? {} : { evidenceEpoch: linkJob.evidenceEpoch }),
    };
    repositories.controllerWorktrees.reserve(linkIdentity);
    expect(repositories.controllerWorktrees.beginMaterialization(linkIdentity)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(linkIdentity)).toBe(true);
    await symlink(checkout, join(root, linkName));
    await mkdir(join(root, "acme-widget-pr7-g3"));
    const old = new Date("2000-01-01T00:00:00.000Z");
    for (const name of [checkoutName, dirtyName, "acme-widget-pr7-g3"]) await utimes(join(root, name), old, old);
    await lutimes(join(root, linkName), old, old);
    // Terminal state is necessary but never sufficient without exact custody.
    database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?").run(queued.id);
    database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(dirtyQueued.id);
    database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(linkQueued.id);
    const reclaim = async (name: string): Promise<"removed" | "gone" | "refused"> => {
      const authority =
        repositories.controllerWorktrees.claimReapingCleanup(root, name) ??
        repositories.controllerWorktrees.claimTerminalCleanup(root, name);
      if (!authority) return "refused";
      const outcome = await reclaimAuthorizedControllerWorktree(authority);
      if (outcome === "refused")
        repositories.controllerWorktrees.markPreserved(root, authority.checkoutName, authority.quarantineName);
      else repositories.controllerWorktrees.markReclaimed(root, authority.checkoutName, authority.quarantineName);
      return outcome;
    };
    const options = { workspaceRoot: root, maxAgeMs: 1, now: () => new Date("2026-08-21T00:00:00.000Z"), reclaim };
    expect((await cleanupStaleArtifacts(options)).workspacesRemoved).toBe(1);
    await expect(lstat(join(root, checkoutName))).rejects.toThrow();
    expect(await lstat(join(root, dirtyName))).toBeDefined();
    expect((await lstat(join(root, linkName))).isSymbolicLink()).toBe(true);
    expect(
      database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(root, linkName),
    ).toEqual({ state: "PRESERVED" });
    expect(
      database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(root, dirtyName),
    ).toEqual({ state: "PRESERVED" });
    expect(await lstat(join(root, "acme-widget-pr7-g3"))).toBeDefined();
    expect((await cleanupStaleArtifacts(options)).workspacesRemoved).toBe(0);
    // Simulate a crash after the exact custody claim and quarantine rename.
    const recoveredName = "acme-widget-pr10-g1";
    const recoveredPath = join(root, recoveredName);
    const recoveredClone = Bun.spawnSync(["git", "clone", "--quiet", join(root, dirtyName), recoveredPath], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (recoveredClone.exitCode !== 0) throw new Error(recoveredClone.stderr.toString());
    const recoveredQueued = repositories.recordCiAndEnqueue(repository.id, 10, headSha, "PASSED", undefined, {
      baseSha: headSha,
      reviewConfigId: repository.reviewConfigId,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    })!;
    const recoveredJob = repositories.claimNextReviewJob()!;
    const recoveredMarker = controllerWorktreeMarker({
      workspaceRoot: root,
      checkoutName: recoveredName,
      headSha,
      baseSha: headSha,
    });
    const recoveredIdentity = {
      ...identity,
      checkoutName: recoveredName,
      jobId: recoveredJob.id,
      pullRequestNumber: recoveredJob.pullRequestNumber,
      claimToken: recoveredJob.claimToken!,
      markerDigest: recoveredMarker.digest,
      ...(recoveredJob.evidenceEpoch === undefined ? {} : { evidenceEpoch: recoveredJob.evidenceEpoch }),
    };
    repositories.controllerWorktrees.reserve(recoveredIdentity);
    expect(repositories.controllerWorktrees.beginMaterialization(recoveredIdentity)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(recoveredIdentity)).toBe(true);
    await writeFile(join(recoveredPath, controllerWorktreeMarkerName), recoveredMarker.text);
    database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(recoveredQueued.id);
    const authority = repositories.controllerWorktrees.claimTerminalCleanup(root, recoveredName)!;
    await rename(recoveredPath, join(root, authority.quarantineName));
    await utimes(join(root, authority.quarantineName), old, old);
    expect((await cleanupStaleArtifacts(options)).workspacesRemoved).toBe(1);
    expect((await cleanupStaleArtifacts(options)).workspacesRemoved).toBe(0);
    await expect(lstat(join(root, authority.quarantineName))).rejects.toThrow();
    const pendingName = "acme-widget-pr11-g1";
    const pendingPath = join(root, pendingName);
    const pendingClone = Bun.spawnSync(["git", "clone", "--quiet", join(root, dirtyName), pendingPath], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if (pendingClone.exitCode !== 0) throw new Error(pendingClone.stderr.toString());
    const pendingQueued = repositories.recordCiAndEnqueue(repository.id, 11, headSha, "PASSED", undefined, {
      baseSha: headSha,
      reviewConfigId: repository.reviewConfigId,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    })!;
    const pendingJob = repositories.claimNextReviewJob()!;
    const pendingMarker = controllerWorktreeMarker({
      workspaceRoot: root,
      checkoutName: pendingName,
      headSha,
      baseSha: headSha,
    });
    const pendingIdentity = {
      ...identity,
      checkoutName: pendingName,
      jobId: pendingJob.id,
      pullRequestNumber: pendingJob.pullRequestNumber,
      claimToken: pendingJob.claimToken!,
      markerDigest: pendingMarker.digest,
      ...(pendingJob.evidenceEpoch === undefined ? {} : { evidenceEpoch: pendingJob.evidenceEpoch }),
    };
    repositories.controllerWorktrees.reserve(pendingIdentity);
    expect(repositories.controllerWorktrees.beginMaterialization(pendingIdentity)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(pendingIdentity)).toBe(true);
    await writeFile(join(pendingPath, controllerWorktreeMarkerName), pendingMarker.text);
    const publication: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 11,
      headSha,
      baseSha: headSha,
      verdict: "CHANGES_REQUESTED",
      evidenceEpoch: pendingJob.evidenceEpoch!,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: "f".repeat(64),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: "cleanup-pending-publication",
    };
    repositories.materializePublicationIntentV2({
      ...publication,
      body: `Pending publication\n${publicationMarkerV2(publication)}`,
    });
    database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(pendingQueued.id);
    await utimes(pendingPath, old, old);
    expect((await cleanupStaleArtifacts(options)).workspacesRemoved).toBe(0);
    expect(await lstat(pendingPath)).toBeDefined();
    expect(
      database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(root, pendingName),
    ).toEqual({ state: "MATERIALIZED" });
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});
