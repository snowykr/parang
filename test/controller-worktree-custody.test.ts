import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { Repositories } from "../src/storage/repositories.js";
import { publicationMarkerV2, type PublicationIntentV2Identity } from "../src/storage/repository-types.js";

const repository = {
  id: "custody-repository",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  reviewConfigId: "c".repeat(64),
};
const description = createDescriptionObservationV1({ title: "Custody", body: "Durable checkout authority" });

function runningFixture() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const queued = repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, {
    baseSha: "b".repeat(40),
    reviewConfigId: repository.reviewConfigId,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
  if (!queued) throw new Error("expected queued job");
  const job = repositories.claimNextReviewJob();
  if (!job) throw new Error("expected running job");
  const identity = {
    workspaceRoot: "/var/lib/parang/workspaces",
    checkoutName: "acme-widget-pr7-g1",
    jobId: job.id,
    repositoryId: job.repositoryId,
    pullRequestNumber: job.pullRequestNumber,
    headSha: job.headSha,
    baseSha: job.baseSha,
    markerDigest: "d".repeat(64),
    claimToken: job.claimToken ?? "",
    ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
  };
  return { database, repositories, identity };
}

test("custody authorizes only its exact running owner and records a single reclaim", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    const reclaim = f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity);
    const quarantineName = reclaim?.quarantineName;
    if (quarantineName === undefined) throw new Error("expected custody quarantine name");
    expect(reclaim).toMatchObject({
      workspaceRoot: f.identity.workspaceRoot,
      checkoutName: f.identity.checkoutName,
      quarantineName: expect.stringMatching(/^\.reaping-acme-widget-pr7-g1-/),
    });
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.markReclaimed(f.identity.workspaceRoot, f.identity.checkoutName, "foreign"),
    ).toBe(false);
    expect(f.repositories.controllerWorktrees.claimReapingCleanup(f.identity.workspaceRoot, quarantineName)).toEqual(
      reclaim,
    );
    expect(
      f.repositories.controllerWorktrees.markReclaimed(
        f.identity.workspaceRoot,
        f.identity.checkoutName,
        quarantineName,
      ),
    ).toBe(true);
    expect(
      f.repositories.controllerWorktrees.markReclaimed(
        f.identity.workspaceRoot,
        f.identity.checkoutName,
        quarantineName,
      ),
    ).toBe(false);
    expect(
      f.repositories.controllerWorktrees.claimReapingCleanup(f.identity.workspaceRoot, quarantineName),
    ).toBeUndefined();
    expect(
      f.database.sqlite
        .query<{ state: string; marker_digest: string }, [string, string]>(
          "SELECT state, marker_digest FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toEqual({ state: "RECLAIMED", marker_digest: f.identity.markerDigest });
    expect(() => f.repositories.controllerWorktrees.reserve(f.identity)).toThrow(
      "controller worktree custody identity is already occupied",
    );
    expect(() =>
      f.database.sqlite
        .query(
          "UPDATE controller_worktree_custody_v1 SET state = 'RESERVED' WHERE workspace_root = ? AND checkout_name = ?",
        )
        .run(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toThrow("reclaimed controller worktree custody is immutable");
  } finally {
    f.database.close();
  }
});

test("custody preserves a materialized checkout when the owner identity is not exact", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    expect(
      f.repositories.controllerWorktrees.claimOwnerCleanup({ ...f.identity, jobId: "different-running-job" }),
    ).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.claimOwnerCleanup({ ...f.identity, markerDigest: "e".repeat(64) }),
    ).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.claimOwnerCleanup({ ...f.identity, headSha: "f".repeat(40) }),
    ).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.claimOwnerCleanup({ ...f.identity, repositoryId: "foreign" }),
    ).toBeUndefined();
  } finally {
    f.database.close();
  }
});

test("custody fences cleanup for an unclaimed pending publication of the same evidence epoch", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    const publication: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: f.identity.repositoryId,
      pullRequestNumber: f.identity.pullRequestNumber,
      headSha: f.identity.headSha,
      baseSha: f.identity.baseSha,
      verdict: "CHANGES_REQUESTED",
      evidenceEpoch: f.identity.evidenceEpoch!,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: "f".repeat(64),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: "custody-pending-publication",
    };
    const action = f.repositories.materializePublicationIntentV2({
      ...publication,
      body: `Pending publication\n${publicationMarkerV2(publication)}`,
    });
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(f.identity.jobId);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.identity.workspaceRoot)).toEqual([]);
    expect(
      f.repositories.controllerWorktrees.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBeUndefined();
    f.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED' WHERE id = ?").run(action.actionId);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.identity.workspaceRoot)).toEqual([
      { checkoutName: f.identity.checkoutName },
    ]);
  } finally {
    f.database.close();
  }
});

test("custody rejects occupied names, foreign reaping names, and ambiguous quarantine paths", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(() => f.repositories.controllerWorktrees.reserve({ ...f.identity, markerDigest: "e".repeat(64) })).toThrow(
      "controller worktree custody identity is already occupied",
    );
    expect(f.repositories.controllerWorktrees.claimReapingCleanup(f.identity.workspaceRoot, "foreign")).toBeUndefined();
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    const first = f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity);
    if (!first) throw new Error("expected reaping claim");
    expect(
      f.repositories.controllerWorktrees.claimReapingCleanup(f.identity.workspaceRoot, first.quarantineName),
    ).toEqual(first);
    const duplicate = { ...f.identity, checkoutName: first.quarantineName };
    expect(() => f.repositories.controllerWorktrees.reserve(duplicate)).toThrow(
      "controller worktree custody identity is already occupied",
    );
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(duplicate)).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.claimReapingCleanup(f.identity.workspaceRoot, first.quarantineName),
    ).toEqual(first);
    expect(
      f.repositories.controllerWorktrees.markPreserved(f.identity.workspaceRoot, f.identity.checkoutName, "foreign"),
    ).toBe(false);
  } finally {
    f.database.close();
  }
});

test("custody requires completed host materialization before owner cleanup", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toMatchObject({
      checkoutName: f.identity.checkoutName,
    });
  } finally {
    f.database.close();
  }
});

test("terminal custody preserves an interrupted materialization without deletion authority", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(f.identity.jobId);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.identity.workspaceRoot)).toEqual([]);
    expect(
      f.repositories.controllerWorktrees.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.preserveIncomplete(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBe(true);
  } finally {
    f.database.close();
  }
});

test("custody rejects a stale owner after its claim token rotates", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run("rotated", f.identity.jobId);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
  } finally {
    f.database.close();
  }
});

test("custody rejects stale materialization after claim rotation", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run("rotated", f.identity.jobId);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(false);
  } finally {
    f.database.close();
  }
});

test("successor claim takes over a reserved custody record", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    const successor = { ...f.identity, claimToken: "successor" };
    f.database.sqlite
      .query("UPDATE review_jobs SET claim_token = ? WHERE id = ?")
      .run(successor.claimToken, f.identity.jobId);
    f.repositories.controllerWorktrees.reserve(successor);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(successor)).toBeUndefined();
    expect(f.repositories.controllerWorktrees.beginMaterialization(successor)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(successor)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(successor)).toMatchObject({
      checkoutName: successor.checkoutName,
    });
  } finally {
    f.database.close();
  }
});

test("terminal custody cannot reclaim a reservation without host creation proof", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(f.identity.jobId);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.identity.workspaceRoot)).toEqual([]);
    expect(
      f.repositories.controllerWorktrees.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBeUndefined();
  } finally {
    f.database.close();
  }
});

test("custody records a failed materialization without authorizing its partial checkout for deletion", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterializationFailed(f.identity, true)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    const row = f.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .get(f.identity.workspaceRoot, f.identity.checkoutName);
    expect(row?.state).toBe("QUARANTINED");
  } finally {
    f.database.close();
  }
});

test("custody records an absent failed materialization as never materialized", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterializationFailed(f.identity, false)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    const row = f.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .get(f.identity.workspaceRoot, f.identity.checkoutName);
    expect(row?.state).toBe("NEVER_MATERIALIZED");
  } finally {
    f.database.close();
  }
});

test("custody startup reconciliation preserves partial states and reclaims verified absences", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.listIncomplete(f.identity.workspaceRoot)).toEqual([
      { checkoutName: f.identity.checkoutName, state: "MATERIALIZING" },
    ]);
    expect(
      f.repositories.controllerWorktrees.preserveIncomplete(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBe(true);
    expect(
      f.repositories.controllerWorktrees.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBeUndefined();
    expect(() => f.repositories.controllerWorktrees.reserve(f.identity)).toThrow(
      "controller worktree custody identity is already occupied",
    );

    const neverMaterialized = { ...f.identity, checkoutName: "acme-widget-pr7-g2" };
    f.repositories.controllerWorktrees.reserve(neverMaterialized);
    expect(f.repositories.controllerWorktrees.beginMaterialization(neverMaterialized)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterializationFailed(neverMaterialized, false)).toBe(true);
    expect(
      f.repositories.controllerWorktrees.reclaimNeverMaterialized(
        f.identity.workspaceRoot,
        neverMaterialized.checkoutName,
      ),
    ).toBe(true);
  } finally {
    f.database.close();
  }
});
