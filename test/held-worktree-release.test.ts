import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  parseControllerWorktreeName,
} from "../src/runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import type { ReviewWorktreeCustodyMessage } from "../src/runtime/review-agent-protocol.js";
import { ParangDatabase } from "../src/storage/database.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { Repositories } from "../src/storage/repositories.js";
import { migrations } from "../src/storage/schema.js";
import {
  cleanupLiveControllerWorktrees,
  cleanupStaleArtifacts,
  releaseHeldControllerWorktree,
} from "../src/workers/cleanup.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";

const repositorySettings = {
  id: "held-repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: false,
};
const repository = {
  ...repositorySettings,
  githubHost: "github.com",
  policyDigest: gjcReviewPolicyDigest(),
  reviewConfigId: policyReviewConfigId(repositorySettings, "github.com"),
};
const description = createDescriptionObservationV1({ title: "Held", body: "Operator release" });

// The checkout names of the three production shapes: legacy generation names
// keep their marker at the root, attempt names inside .git.
const names = {
  materialized: "acme-widget-pr41-g1700000000041",
  startupPreserved: "acme-widget-pr42-g1700000000042",
  reapingPreserved: "acme-widget-pr43-a00000000-0000-4000-8000-000000000043",
} as const;

function fixture(openDatabase = (path: string) => new ParangDatabase(path), historical = false) {
  const directory = mkdtempSync(join(tmpdir(), "parang-held-"));
  const path = join(directory, "parang.sqlite");
  const workspaceRoot = join(directory, "workspaces");
  mkdirSync(workspaceRoot);
  const database = openDatabase(path);
  const repositories = new Repositories(database);
  if (!historical) {
    markLocalReady(repositories);
    repositories.upsertRepository(repository);
  }
  return { directory, path, workspaceRoot, database, repositories };
}
type Fixture = ReturnType<typeof fixture>;

async function runWorktreeCli(f: Fixture, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["worktree", ...argv, "--json"], {
    shell: { HOME: f.directory, PARANG_DATABASE_PATH: f.path, PARANG_WORKSPACE_ROOT: f.workspaceRoot },
    io: { writeStdout: (value) => (stdout += value), writeStderr: (value) => (stderr += value) },
  });
  return { code, out: stdout ? JSON.parse(stdout) : undefined, err: stderr ? JSON.parse(stderr) : undefined };
}

test("worktree list help describes retry with the original listed checkout name", async () => {
  let help = "";
  expect(
    await runCli(["worktree", "list", "--help"], {
      io: { writeStdout: (value) => (help += value), writeStderr: () => {} },
    }),
  ).toBe(0);
  expect(help).toContain("reason release_retry");
  expect(help).toContain("rerun worktree release with the listed checkout name, not its quarantine name");
});

function state(f: Fixture, checkoutName: string) {
  return f.database.sqlite
    .query<{ state: string; quarantine_name: string | null }, [string, string]>(
      "SELECT state, quarantine_name FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
    )
    .get(f.workspaceRoot, checkoutName);
}

/** A custody record and its checkout as an older build left them: no execution receipts. */
async function seed(
  f: Fixture,
  checkoutName: string,
  pullRequestNumber: number,
  shape: "materialized" | "startup_preserved" | "reaping_preserved" | "running" | "quarantined",
  options: { readonly protocol?: 0 | 1; readonly notStartedExecution?: boolean } = {},
) {
  const queued = f.repositories.recordCiAndEnqueue(
    repository.id,
    pullRequestNumber,
    pullRequestNumber.toString(16).padStart(40, "a"),
    "PASSED",
    undefined,
    {
      baseSha: "b".repeat(40),
      ...ciProof("SUCCESS", "SATISFIED"),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
  );
  if (!queued) throw new Error("expected queued job");
  const job = f.repositories.claimNextReviewJob();
  if (!job?.claimToken || job.id !== queued.id) throw new Error("expected running job");
  const marker = controllerWorktreeMarker({
    workspaceRoot: f.workspaceRoot,
    checkoutName,
    headSha: job.headSha,
    baseSha: job.baseSha,
  });
  const custody = {
    workspaceRoot: f.workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: job.repositoryId,
    pullRequestNumber,
    headSha: job.headSha,
    baseSha: job.baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
  };
  const checkout = join(f.workspaceRoot, checkoutName);
  mkdirSync(join(checkout, ".git", "objects"), { recursive: true });
  await writeFile(
    join(
      parseControllerWorktreeName(checkoutName)?.attemptId === undefined ? checkout : join(checkout, ".git"),
      controllerWorktreeMarkerName,
    ),
    marker.text,
  );
  await writeFile(join(checkout, "README.md"), "checked out");
  const custodyStore = f.repositories.controllerWorktrees;
  custodyStore.reserve(custody);
  expect(custodyStore.beginMaterialization(custody)).toBeTrue();
  if (options.notStartedExecution) {
    const executionId = custodyStore.beginExecution(custody);
    expect(custodyStore.recordExecutionNotStarted(custody, executionId)).toBeTrue();
  }
  if (shape === "startup_preserved") {
    // A failed checkout kept its partial tree; the next start preserved it.
    expect(custodyStore.markMaterializationFailed(custody, true)).toBeTrue();
    expect(f.repositories.cancelReviewJobById(job.id, "fixture")).toBe("cancelled");
    expect(custodyStore.preserveIncomplete(f.workspaceRoot, checkoutName)).toBeTrue();
  } else if (shape === "quarantined") {
    // A failed checkout kept its partial tree while the worker kept running.
    expect(custodyStore.markMaterializationFailed(custody, true)).toBeTrue();
  } else {
    expect(custodyStore.markMaterialized(custody)).toBeTrue();
    if (shape !== "running") expect(f.repositories.cancelReviewJobById(job.id, "fixture")).toBe("cancelled");
    if (shape === "reaping_preserved") {
      // A startup reaper renamed nothing, refused, and kept the quarantine name.
      const reclaim = custodyStore.claimTerminalCleanup(f.workspaceRoot, checkoutName);
      if (!reclaim) throw new Error("expected a REAPING grant");
      expect(custodyStore.markPreserved(f.workspaceRoot, checkoutName, reclaim.quarantineName)).toBeTrue();
    }
  }
  if ((options.protocol ?? 0) === 0)
    f.database.sqlite
      .query(
        "UPDATE controller_worktree_custody_v1 SET execution_protocol = 0 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .run(f.workspaceRoot, checkoutName);
  return { custody, job, marker, checkout };
}

async function seedProductionShapes(f: Fixture) {
  return {
    materialized: await seed(f, names.materialized, 41, "materialized"),
    startupPreserved: await seed(f, names.startupPreserved, 42, "startup_preserved"),
    reapingPreserved: await seed(f, names.reapingPreserved, 43, "reaping_preserved"),
  };
}

test("held production checkouts: every automatic path refuses them, the operator release reclaims them", async () => {
  const f = fixture();
  try {
    await seedProductionShapes(f);
    const custody = f.repositories.controllerWorktrees;
    const reapingQuarantine = state(f, names.reapingPreserved)?.quarantine_name;
    expect(reapingQuarantine).toStartWith(`.reaping-${names.reapingPreserved}-`);
    // The stuck state: no automatic claim, however often it is retried.
    for (const name of Object.values(names)) {
      expect(custody.claimLiveCleanup(f.workspaceRoot, { checkoutName: name })).toBeUndefined();
      expect(custody.claimTerminalCleanup(f.workspaceRoot, name)).toBeUndefined();
    }
    expect(custody.listReapingCleanup(f.workspaceRoot)).toEqual([]);
    expect(state(f, names.materialized)?.state).toBe("MATERIALIZED");
    expect(state(f, names.startupPreserved)?.state).toBe("PRESERVED");
    expect(state(f, names.reapingPreserved)?.state).toBe("PRESERVED");

    expect(
      custody.listHeldForOperator(f.workspaceRoot).map(({ checkoutName, state, reason, jobState }) => ({
        checkoutName,
        state,
        reason,
        jobState,
      })),
    ).toEqual([
      { checkoutName: names.materialized, state: "MATERIALIZED", reason: "no_drain_proof", jobState: "CANCELLED" },
      { checkoutName: names.startupPreserved, state: "PRESERVED", reason: "preserved", jobState: "CANCELLED" },
      { checkoutName: names.reapingPreserved, state: "PRESERVED", reason: "preserved", jobState: "CANCELLED" },
    ]);
    // The scan sees a recorded quarantine name as well as the checkout name.
    expect(custody.isHeldForOperator(f.workspaceRoot, reapingQuarantine!)).toBeTrue();

    for (const name of Object.values(names)) {
      expect(await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: name })).toBe(
        "reclaimed",
      );
      expect(existsSync(join(f.workspaceRoot, name))).toBeFalse();
      expect(state(f, name)?.state).toBe("RECLAIMED");
    }
    // The recorded quarantine was reused, not replaced.
    expect(state(f, names.reapingPreserved)?.quarantine_name).toBe(reapingQuarantine!);
    expect(custody.listHeldForOperator(f.workspaceRoot)).toEqual([]);
    expect(
      await releaseHeldControllerWorktree({
        workspaceRoot: f.workspaceRoot,
        custody,
        checkoutName: names.materialized,
      }),
    ).toBe("not_held");
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("operator release keeps a mismatched tree, a running owner and automatically reclaimable custody", async () => {
  const f = fixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    const tampered = await seed(f, names.startupPreserved, 42, "startup_preserved");
    await writeFile(join(tampered.checkout, controllerWorktreeMarkerName), "tampered\n");
    expect(
      await releaseHeldControllerWorktree({
        workspaceRoot: f.workspaceRoot,
        custody,
        checkoutName: names.startupPreserved,
      }),
    ).toBe("refused");
    expect(state(f, names.startupPreserved)?.state).toBe("PRESERVED");
    expect(readFileSync(join(tampered.checkout, "README.md"), "utf8")).toBe("checked out");

    // An intact marker that the record never committed to is not authority either.
    const uncommitted = "acme-widget-pr44-g1700000000044";
    const intact = await seed(f, uncommitted, 44, "startup_preserved");
    f.database.sqlite
      .query(
        "UPDATE controller_worktree_custody_v1 SET marker_digest = ? WHERE workspace_root = ? AND checkout_name = ?",
      )
      .run("e".repeat(64), f.workspaceRoot, uncommitted);
    expect(
      await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: uncommitted }),
    ).toBe("refused");
    expect(state(f, uncommitted)?.state).toBe("PRESERVED");
    expect(readFileSync(join(intact.checkout, "README.md"), "utf8")).toBe("checked out");

    // A pre-protocol record whose exact claim still runs is not the operator's to release.
    await seed(f, names.materialized, 41, "running");
    expect(custody.isHeldForOperator(f.workspaceRoot, names.materialized)).toBeTrue();
    expect(
      await releaseHeldControllerWorktree({
        workspaceRoot: f.workspaceRoot,
        custody,
        checkoutName: names.materialized,
      }),
    ).toBe("owner_running");
    expect(state(f, names.materialized)?.state).toBe("MATERIALIZED");
    expect(existsSync(join(f.workspaceRoot, names.materialized))).toBeTrue();

    // A current record with drain receipts belongs to the automatic cleanup.
    const current = "acme-widget-pr9-g1";
    await seed(f, current, 9, "materialized", { protocol: 1 });
    expect(custody.isHeldForOperator(f.workspaceRoot, current)).toBeFalse();
    expect(
      await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: current }),
    ).toBe("not_held");
    expect(state(f, current)?.state).toBe("MATERIALIZED");
    expect(
      await releaseHeldControllerWorktree({
        workspaceRoot: f.workspaceRoot,
        custody,
        checkoutName: "acme-widget-pr1-g1",
      }),
    ).toBe("not_found");
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

/** An unresolved publication action owned by this job's epoch, as live recovery leaves it. */
function addOwnedAction(
  f: { readonly database: ParangDatabase },
  job: { readonly id: string; readonly evidenceEpoch?: string },
  pr: number,
) {
  const digest = "9".repeat(64);
  const actionKey = `pub.v2:ci_failure:APPROVED:${digest}`;
  const timestamp = new Date().toISOString();
  f.database.sqlite
    .query(
      `INSERT INTO review_publication_intents
       (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
        verdict, evidence_epoch, review_config_id, policy_digest, observed_description_digest, projection_digest,
        description_snapshot_key, publisher_login, publisher_host, publisher_user_id,
        action_key, marker, body, body_digest, state, created_at, updated_at)
       VALUES (?, 2, ?, 'ci_failure', ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, 'reviewer', 'github.com', '12345', ?, ?, 'test', ?, 'ACTIVE', ?, ?)`,
    )
    .run(
      "held-intent",
      digest,
      repository.id,
      pr,
      "9".repeat(40),
      "b".repeat(40),
      "e".repeat(64),
      repository.reviewConfigId,
      "a".repeat(64),
      "b".repeat(64),
      "c".repeat(64),
      "snapshot-held",
      actionKey,
      `<!-- parang:pub.v2:${digest} -->`,
      digest,
      timestamp,
      timestamp,
    );
  f.database.sqlite
    .query(
      `INSERT INTO action_reservations
       (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state,
        publication_target, owner_job_id, owner_job_epoch, owner_claim_token, created_at, updated_at)
       VALUES ('held-action', 'held-intent', ?, ?, ?, ?, ?, 'PENDING', NULL, ?, ?, 'old-claim', ?, ?)`,
    )
    .run(digest, repository.id, pr, "9".repeat(40), actionKey, job.id, job.evidenceEpoch ?? null, timestamp, timestamp);
}

/**
 * A schema-79 file migrated to the current schema: custody then carried no
 * claim token, so v80 gives the row an empty one. The v79 build recorded the
 * job's evidence epoch on custody, as it is passed here to both rows.
 */
async function migratedV79(job: { readonly state: "RUNNING" | "FAILED"; readonly evidenceEpoch: string | null }) {
  const directory = mkdtempSync(join(tmpdir(), "parang-held-v79-"));
  const path = join(directory, "parang.sqlite");
  const workspaceRoot = join(directory, "workspaces");
  const checkoutName = names.materialized;
  const checkout = join(workspaceRoot, checkoutName);
  const headSha = "c".repeat(40);
  const baseSha = "d".repeat(40);
  const timestamp = "2026-01-01T00:00:00.000Z";
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
  mkdirSync(join(checkout, ".git", "objects"), { recursive: true });
  await writeFile(join(checkout, controllerWorktreeMarkerName), marker.text);
  await writeFile(join(checkout, "README.md"), "checked out");
  const legacy = new Database(path, { create: true, strict: true });
  try {
    legacy.exec("BEGIN IMMEDIATE");
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    for (const migration of migrations.filter(({ version }) => version <= 79)) {
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
      legacy.exec(migration.sql);
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
      legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
    }
    legacy
      .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, created_at, updated_at)
        VALUES (?, 'github', ?, ?, ?, 'main', ?, ?)`)
      .run(repository.id, repository.externalId, repository.owner, repository.name, timestamp, timestamp);
    legacy
      .query(`INSERT INTO review_jobs
        (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, started_at, finished_at, claim_token, evidence_epoch)
        VALUES ('legacy-job', ?, 41, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        repository.id,
        headSha,
        baseSha,
        repository.reviewConfigId,
        job.state,
        timestamp,
        timestamp,
        job.state === "RUNNING" ? null : timestamp,
        job.state === "RUNNING" ? "legacy-claim" : null,
        job.evidenceEpoch,
      );
    legacy
      .query(`INSERT INTO controller_worktree_custody_v1
        (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, evidence_epoch, state, created_at, updated_at, marker_digest)
        VALUES (?, ?, 'legacy-job', ?, 41, ?, ?, ?, 'MATERIALIZED', ?, ?, ?)`)
      .run(
        workspaceRoot,
        checkoutName,
        repository.id,
        headSha,
        baseSha,
        job.evidenceEpoch,
        timestamp,
        timestamp,
        marker.digest,
      );
    legacy.exec("COMMIT");
  } finally {
    legacy.close();
  }
  const database = new ParangDatabase(path);
  // The legacy host binding the operator attests once after upgrade.
  database.sqlite
    .query("UPDATE repositories SET github_host = 'github.com' WHERE id = ? AND github_host IS NULL")
    .run(repository.id);
  const row = () =>
    database.sqlite
      .query<Record<string, unknown>, [string, string]>(
        `SELECT custody.state, custody.claim_token, custody.evidence_epoch, custody.execution_protocol, custody.quarantine_name, job.state AS job_state
         FROM controller_worktree_custody_v1 custody JOIN review_jobs job ON job.id = custody.job_id
         WHERE custody.workspace_root = ? AND custody.checkout_name = ?`,
      )
      .get(workspaceRoot, checkoutName);
  const release = () =>
    releaseHeldControllerWorktree({
      workspaceRoot,
      custody: new Repositories(database).controllerWorktrees,
      checkoutName,
    });
  const untouched = () => {
    expect(readFileSync(join(checkout, controllerWorktreeMarkerName), "utf8")).toBe(marker.text);
    expect(readFileSync(join(checkout, "README.md"), "utf8")).toBe("checked out");
    expect(readdirSync(workspaceRoot)).toEqual([checkoutName]);
  };
  const close = () => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { database, workspaceRoot, checkoutName, checkout, row, release, untouched, close };
}

test("operator release keeps a checkout recorded before claim tokens while its review still runs", async () => {
  const legacy = await migratedV79({ state: "RUNNING", evidenceEpoch: null });
  try {
    const before = legacy.row();
    expect(before).toEqual({
      state: "MATERIALIZED",
      claim_token: "",
      evidence_epoch: null,
      execution_protocol: 0,
      quarantine_name: null,
      job_state: "RUNNING",
    });
    const custody = new Repositories(legacy.database).controllerWorktrees;
    expect(custody.isHeldForOperator(legacy.workspaceRoot, legacy.checkoutName)).toBeTrue();
    expect(await legacy.release()).toBe("owner_running");
    expect(legacy.row()).toEqual(before);
    legacy.untouched();

    // Quarantined by a failed materialization of the running claim: not the operator's either.
    legacy.database.sqlite
      .query("UPDATE controller_worktree_custody_v1 SET state = 'QUARANTINED' WHERE checkout_name = ?")
      .run(legacy.checkoutName);
    expect(custody.isHeldForOperator(legacy.workspaceRoot, legacy.checkoutName)).toBeFalse();
    expect(await legacy.release()).toBe("not_held");
    legacy.untouched();
    legacy.database.sqlite
      .query("UPDATE controller_worktree_custody_v1 SET state = 'MATERIALIZED' WHERE checkout_name = ?")
      .run(legacy.checkoutName);

    // A known earlier claim of the same job is not the running one.
    legacy.database.sqlite
      .query("UPDATE controller_worktree_custody_v1 SET claim_token = 'earlier-claim' WHERE checkout_name = ?")
      .run(legacy.checkoutName);
    expect(await legacy.release()).toBe("reclaimed");
    expect(legacy.row()?.state).toBe("RECLAIMED");
    expect(existsSync(legacy.checkout)).toBeFalse();
  } finally {
    legacy.close();
  }
});

test("operator release keeps a checkout recorded before claim tokens while its claim's publication is unresolved", async () => {
  // The owner stopped; its action reservation carries the job's epoch, as custody does, or no epoch on either.
  for (const evidenceEpoch of ["e".repeat(64), null]) {
    const legacy = await migratedV79({ state: "FAILED", evidenceEpoch });
    try {
      addOwnedAction(legacy, { id: "legacy-job", ...(evidenceEpoch === null ? {} : { evidenceEpoch }) }, 41);
      const before = legacy.row();
      expect(before).toEqual({
        state: "MATERIALIZED",
        claim_token: "",
        evidence_epoch: evidenceEpoch,
        execution_protocol: 0,
        quarantine_name: null,
        job_state: "FAILED",
      });
      expect(await legacy.release()).toBe("recovery_live");
      expect(legacy.row()).toEqual(before);
      legacy.untouched();
    } finally {
      legacy.close();
    }
  }
});

test("operator release waits for the owner's unresolved publication", async () => {
  const f = fixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    const { job } = await seed(f, names.materialized, 41, "materialized");
    addOwnedAction(f, job, 41);
    expect(
      await releaseHeldControllerWorktree({
        workspaceRoot: f.workspaceRoot,
        custody,
        checkoutName: names.materialized,
      }),
    ).toBe("recovery_live");
    expect(state(f, names.materialized)?.state).toBe("MATERIALIZED");
    expect(existsSync(join(f.workspaceRoot, names.materialized))).toBeTrue();
    f.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED' WHERE id = 'held-action'").run();
    expect(
      await releaseHeldControllerWorktree({
        workspaceRoot: f.workspaceRoot,
        custody,
        checkoutName: names.materialized,
      }),
    ).toBe("reclaimed");
    expect(state(f, names.materialized)?.state).toBe("RECLAIMED");
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "reclaimed",
  "refused",
] as const)("an interrupted protocol-1 release is listed and immediately retried as %s", async (outcome) => {
  const f = fixture();
  try {
    const name = "acme-widget-pr5-aclaim-5";
    const { checkout, job } = await seed(f, name, 5, "reaping_preserved", {
      protocol: 1,
      notStartedExecution: true,
    });
    const custody = f.repositories.controllerWorktrees;
    const quarantineName = state(f, name)?.quarantine_name;
    if (!quarantineName) throw new Error("expected preserved quarantine name");
    const quarantine = join(f.workspaceRoot, quarantineName);
    renameSync(checkout, quarantine);
    expect(custody.hasRecordedExecutionDrainProof(f.workspaceRoot, name)).toBeTrue();

    // The diagnostics lookup inside filesystem reclamation throws ENOTDIR after the durable grant commits.
    const blockedDiagnostics = join(f.workspaceRoot, ".review-diagnostics");
    await writeFile(blockedDiagnostics, "not a directory");
    const interrupted = await runWorktreeCli(f, "release", name);
    expect(interrupted.code).toBe(1);
    expect(interrupted.err.error.message).toContain("ENOTDIR");
    expect(state(f, name)).toEqual({ state: "REAPING", quarantine_name: quarantineName });
    expect(readFileSync(join(quarantine, "README.md"), "utf8")).toBe("checked out");
    rmSync(blockedDiagnostics);

    const listed = await runWorktreeCli(f, "list");
    expect(listed.code).toBe(0);
    expect(listed.out.data.worktrees).toEqual([
      expect.objectContaining({ checkoutName: name, state: "REAPING", reason: "release_retry", jobId: job.id }),
    ]);
    expect(custody.isHeldForOperator(f.workspaceRoot, quarantineName)).toBeTrue();
    expect((await runWorktreeCli(f, "release", quarantineName)).code).toBe(3);
    expect(custody.claimOperatorRelease(join(f.workspaceRoot, "other"), name)).toEqual({ kind: "not_found" });
    expect(custody.claimOperatorRelease(f.workspaceRoot, name, `${quarantineName}-other`)).toEqual({ kind: "changed" });
    expect(() =>
      f.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1 SET quarantine_name = ?
             WHERE workspace_root = ? AND checkout_name = ?`,
        )
        .run(`${quarantineName}-other`, f.workspaceRoot, name),
    ).toThrow("CHECK constraint failed");

    const owner = f.database.sqlite.query("UPDATE review_jobs SET state = ?, claim_token = ? WHERE id = ?");
    owner.run("RUNNING", job.claimToken!, job.id);
    expect(custody.claimOperatorRelease(f.workspaceRoot, name)).toEqual({ kind: "owner_running" });
    owner.run("CANCELLED", null, job.id);
    addOwnedAction(f, job, 5);
    expect(custody.claimOperatorRelease(f.workspaceRoot, name)).toEqual({ kind: "recovery_live" });
    expect(state(f, name)).toEqual({ state: "REAPING", quarantine_name: quarantineName });
    expect(readFileSync(join(quarantine, "README.md"), "utf8")).toBe("checked out");
    f.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED' WHERE id = 'held-action'").run();

    if (outcome === "refused") await writeFile(join(quarantine, ".git", controllerWorktreeMarkerName), "tampered\n");
    const retried = await runWorktreeCli(f, "release", name);
    const after = await runWorktreeCli(f, "list");
    if (outcome === "reclaimed") {
      expect(retried.code).toBe(0);
      expect(retried.out.data).toEqual({ checkoutName: name, outcome });
      expect(state(f, name)).toEqual({ state: "RECLAIMED", quarantine_name: quarantineName });
      expect(existsSync(quarantine)).toBeFalse();
      expect(after.out.data.worktrees).toEqual([]);
    } else {
      expect(retried.code).toBe(4);
      expect(retried.err.error.code).toBe("CONFLICT");
      expect(state(f, name)).toEqual({ state: "PRESERVED", quarantine_name: quarantineName });
      expect(readFileSync(join(quarantine, "README.md"), "utf8")).toBe("checked out");
      expect(after.out.data.worktrees).toEqual([
        expect.objectContaining({ checkoutName: name, state: "PRESERVED", reason: "preserved" }),
      ]);
    }
    expect(existsSync(checkout)).toBeFalse();
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("migration 110 does not give a v109 REAPING grant or a new automatic grant operator provenance", async () => {
  const f = fixture((path) => {
    const legacy = new Database(path, { create: true, strict: true });
    try {
      legacy.exec("PRAGMA foreign_keys = ON;");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      const timestamp = "2026-01-01T00:00:00.000Z";
      for (const migration of migrations.filter(({ version }) => version <= 109)) {
        const rewritesSchema = migration.version === 72 || migration.version === 108;
        if (rewritesSchema) legacy.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
        legacy.transaction(() => {
          legacy.exec(migration.sql);
          legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
        })();
        if (rewritesSchema) legacy.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON");
      }
      return new ParangDatabase(path, legacy);
    } catch (error) {
      legacy.close();
      throw error;
    }
  }, true);
  let database: ParangDatabase | undefined = f.database;
  try {
    // Seed v109 rows directly: today's admission and custody readers require
    // columns introduced after this historical schema.
    const name = names.materialized;
    const headSha = (41).toString(16).padStart(40, "a");
    const baseSha = "b".repeat(40);
    const jobId = "v109-job";
    const claimToken = "v109-claim";
    const timestamp = "2026-01-01T00:00:00.000Z";
    f.database.sqlite
      .query(`INSERT INTO repositories
      (id, provider, external_id, owner, name, default_branch, enabled, review_config_id, policy_digest, github_host, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
      .run(
        repository.id,
        repository.provider,
        repository.externalId,
        repository.owner,
        repository.name,
        repository.defaultBranch,
        repository.reviewConfigId,
        repository.policyDigest,
        repository.githubHost,
        timestamp,
        timestamp,
      );
    const marker = controllerWorktreeMarker({ workspaceRoot: f.workspaceRoot, checkoutName: name, headSha, baseSha });
    const checkout = join(f.workspaceRoot, name);
    mkdirSync(join(checkout, ".git", "objects"), { recursive: true });
    await writeFile(join(checkout, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(checkout, "README.md"), "checked out");
    f.database.sqlite
      .query(`INSERT INTO review_jobs
      (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at)
      VALUES (?, ?, 41, ?, ?, ?, 'CANCELLED', 0, ?)`)
      .run(jobId, repository.id, headSha, baseSha, repository.reviewConfigId, timestamp);
    const old = {
      workspaceRoot: f.workspaceRoot,
      checkoutName: name,
      quarantineName: `.reaping-${name}-v109`,
      headSha,
      baseSha,
      markerDigest: marker.digest,
    };
    f.database.sqlite
      .query(`INSERT INTO controller_worktree_custody_v1
      (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha,
       state, quarantine_name, created_at, updated_at, marker_digest, claim_token, execution_protocol)
      VALUES (?, ?, ?, ?, 41, ?, ?, 'REAPING', ?, ?, ?, ?, ?, 1)`)
      .run(
        f.workspaceRoot,
        name,
        jobId,
        repository.id,
        headSha,
        baseSha,
        old.quarantineName,
        timestamp,
        timestamp,
        marker.digest,
        claimToken,
      );
    f.database.sqlite
      .query(`INSERT INTO controller_worktree_executions_v1
      (id, workspace_root, checkout_name, claim_token, state) VALUES (?, ?, ?, ?, 'NOT_STARTED')`)
      .run("v109-execution", f.workspaceRoot, name, claimToken);
    expect(
      f.database.sqlite.query("SELECT name FROM sqlite_schema WHERE name='environment_requeue_items'").get(),
    ).toBeNull();
    expect(f.database.sqlite.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({
      version: 109,
    });
    const rowSql = "SELECT * FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?";
    const before = f.database.sqlite
      .query<Record<string, unknown>, [string, string]>(rowSql)
      .get(f.workspaceRoot, name);
    database.close();
    database = undefined;
    const migrated = new ParangDatabase(f.path);
    database = migrated;
    const current = { ...f, database: migrated, repositories: new Repositories(migrated) };
    const local = current.repositories.computeEnvironments.get("local")!;
    current.repositories.computeEnvironments.confirmLocal(local.revision, { laneLimit: 3 });
    markLocalReady(current.repositories);
    const custody = current.repositories.controllerWorktrees;
    expect(migrated.sqlite.query("SELECT version FROM schema_migrations WHERE version = 110").get()).toEqual({
      version: 110,
    });
    expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrated.sqlite.query(rowSql).get(f.workspaceRoot, name)).toEqual({
      ...before,
      operator_release_quarantine_name: null,
    });
    const other = await seed(current, names.startupPreserved, 42, "materialized", { protocol: 1 });
    const automatic = custody.claimTerminalCleanup(f.workspaceRoot, names.startupPreserved);
    if (!automatic) throw new Error("expected a current automatic REAPING grant");
    for (const reclaim of [old, automatic]) {
      expect(custody.claimOperatorRelease(f.workspaceRoot, reclaim.checkoutName)).toEqual({ kind: "not_held" });
      expect(custody.isHeldForOperator(f.workspaceRoot, reclaim.quarantineName)).toBeFalse();
      expect(custody.claimReapingCleanup(f.workspaceRoot, reclaim.quarantineName)).toEqual(reclaim);
    }
    expect(custody.listHeldForOperator(f.workspaceRoot)).toEqual([]);
    expect(existsSync(checkout)).toBeTrue();
    expect(existsSync(other.checkout)).toBeTrue();
  } finally {
    database?.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("a worker reaper that keeps the half-released tree PRESERVED does not leave the release unsettled", async () => {
  const f = fixture();
  try {
    // A current record: once released to REAPING, the worker's sweep may reap it too.
    const name = "acme-widget-pr5-aclaim-5";
    await seed(f, name, 5, "reaping_preserved", { protocol: 1 });
    const custody = f.repositories.controllerWorktrees;
    const quarantineName = state(f, name)?.quarantine_name;
    if (!quarantineName) throw new Error("expected preserved quarantine name");
    let raced = false;
    const racing = new Proxy(custody, {
      get(target, property) {
        if (property === "markReclaimed")
          return (workspaceRoot: string, checkoutName: string, quarantineName: string) => {
            if (!raced) {
              raced = true;
              // The competing reaper found the marker already removed and refused.
              const grant = target.claimLiveCleanup(workspaceRoot, { checkoutName });
              expect(grant?.quarantineName).toBe(quarantineName);
              expect(target.markPreserved(workspaceRoot, checkoutName, quarantineName)).toBeTrue();
              return target.markReclaimed(workspaceRoot, checkoutName, quarantineName);
            }
            return target.markReclaimed(workspaceRoot, checkoutName, quarantineName);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(
      await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody: racing, checkoutName: name }),
    ).toBe("gone");
    expect(raced).toBeTrue();
    expect(state(f, name)).toEqual({ state: "RECLAIMED", quarantine_name: quarantineName });
    expect(existsSync(join(f.workspaceRoot, name))).toBeFalse();
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("the live reaper accepts a concurrent operator settling the same grant", async () => {
  const f = fixture();
  try {
    const name = names.reapingPreserved;
    await seed(f, name, 43, "reaping_preserved", { protocol: 1, notStartedExecution: true });
    const custody = f.repositories.controllerWorktrees;
    const claim = custody.claimOperatorRelease(f.workspaceRoot, name);
    if (claim.kind !== "authorized") throw new Error("expected operator release grant");
    const settle = custody.markReclaimed.bind(custody);
    const race = spyOn(custody, "markReclaimed").mockImplementation((workspaceRoot, checkoutName, quarantineName) => {
      expect(quarantineName).toBe(claim.reclaim.quarantineName);
      expect(settle(workspaceRoot, checkoutName, quarantineName)).toBeTrue();
      return settle(workspaceRoot, checkoutName, quarantineName);
    });
    try {
      const result = await cleanupLiveControllerWorktrees({
        workspaceRoot: f.workspaceRoot,
        custody,
        isWorktreeReclaimable: () => true,
      });
      expect(race).toHaveBeenCalledTimes(1);
      expect(result.attempts).toEqual([{ checkoutName: name, trigger: "terminal", outcome: "gone" }]);
    } finally {
      race.mockRestore();
    }
    expect(state(f, name)).toEqual({ state: "RECLAIMED", quarantine_name: claim.reclaim.quarantineName });
    expect(readdirSync(f.workspaceRoot)).toEqual([]);
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("the stale scan passes shared children and held checkouts without a diagnostic", async () => {
  const f = fixture();
  try {
    const { materialized } = await seedProductionShapes(f);
    for (const shared of [".gjc", ".review-diagnostics", ".repository-cache", "unknown-child"])
      mkdirSync(join(f.workspaceRoot, shared), { mode: 0o700 });
    const diagnostics: string[] = [];
    const reclaimed: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: f.workspaceRoot,
      maxAgeMs: 0,
      now: () => new Date("2100-01-01T00:00:00.000Z"),
      isHeld: (name) => f.repositories.controllerWorktrees.isHeldForOperator(f.workspaceRoot, name),
      reclaim: async (name) => {
        reclaimed.push(name);
        return "refused";
      },
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(0);
    expect(reclaimed).toEqual([]);
    expect(diagnostics).toEqual(["skipping unknown workspace child"]);
    expect(existsSync(materialized.checkout)).toBeTrue();
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("the stale scan passes a held checkout whose marker is missing or tampered, and still diagnoses an unowned one", async () => {
  const f = fixture();
  try {
    const missing = await seed(f, "acme-widget-pr51-g1700000000051", 51, "startup_preserved");
    rmSync(join(missing.checkout, controllerWorktreeMarkerName));
    const tampered = await seed(f, "acme-widget-pr52-a00000000-0000-4000-8000-000000000052", 52, "reaping_preserved");
    await writeFile(join(tampered.checkout, ".git", controllerWorktreeMarkerName), "tampered\n");
    // A controller-shaped directory no custody record owns.
    mkdirSync(join(f.workspaceRoot, "acme-widget-pr53-g1700000000053"));
    const diagnostics: string[] = [];
    const reclaimed: string[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      const result = await cleanupStaleArtifacts({
        workspaceRoot: f.workspaceRoot,
        maxAgeMs: 0,
        now: () => new Date("2100-01-01T00:00:00.000Z"),
        isHeld: (name) => f.repositories.controllerWorktrees.isHeldForOperator(f.workspaceRoot, name),
        reclaim: async (name) => {
          reclaimed.push(name);
          return "refused";
        },
        diagnose: (message) => diagnostics.push(message),
      });
      expect(result.workspacesRemoved).toBe(0);
    }
    expect(reclaimed).toEqual([]);
    expect(diagnostics).toEqual(Array(3).fill("preserving unmarked workspace child"));
    for (const { checkout } of [missing, tampered]) expect(existsSync(join(checkout, "README.md"))).toBeTrue();
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("a checkout QUARANTINED by a failed materialization is held once its claim stops, without a restart", async () => {
  const f = fixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    const listed = () => custody.listHeldForOperator(f.workspaceRoot).map((held) => [held.checkoutName, held.reason]);
    const kept = "acme-widget-pr45-aclaim-45";
    const unverified = "acme-widget-pr46-aclaim-46";
    const first = await seed(f, kept, 45, "quarantined", { protocol: 1 });
    const second = await seed(f, unverified, 46, "quarantined", { protocol: 1 });

    // The claim that quarantined them still runs: neither is the operator's.
    expect(listed()).toEqual([]);
    expect(custody.isHeldForOperator(f.workspaceRoot, kept)).toBeFalse();
    expect(await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: kept })).toBe(
      "not_held",
    );
    expect(state(f, kept)).toEqual({ state: "QUARANTINED", quarantine_name: null });
    expect(existsSync(first.checkout)).toBeTrue();

    // The job runs again under a later claim: the quarantining claim has stopped.
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = 'later-claim' WHERE id = ?").run(first.job.id);
    expect(listed()).toEqual([[kept, "materialization_failed"]]);
    expect(f.repositories.cancelReviewJobById(second.job.id, "fixture")).toBe("cancelled");
    expect(listed()).toEqual([
      [kept, "materialization_failed"],
      [unverified, "materialization_failed"],
    ]);

    // A guard of the release path, not the production outcome: a failed checkout never has its
    // exact marker (the runtime tests show release refusing it), but the checks alone decide.
    expect(await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: kept })).toBe(
      "reclaimed",
    );
    expect(state(f, kept)?.state).toBe("RECLAIMED");
    expect(existsSync(first.checkout)).toBeFalse();

    // The production shape: a partial tree without its marker is kept for inspection.
    rmSync(join(second.checkout, ".git", controllerWorktreeMarkerName));
    expect(
      await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: unverified }),
    ).toBe("refused");
    expect(state(f, unverified)?.state).toBe("PRESERVED");
    expect(readFileSync(join(second.checkout, "README.md"), "utf8")).toBe("checked out");
    expect(listed()).toEqual([[unverified, "preserved"]]);
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("operator release reclaims a pre-protocol REAPING tree already moved to its recorded quarantine", async () => {
  const f = fixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    const name = "acme-widget-pr54-g1700000000054";
    const { checkout } = await seed(f, name, 54, "materialized", { protocol: 1 });
    const reclaim = custody.claimTerminalCleanup(f.workspaceRoot, name);
    if (!reclaim) throw new Error("expected a REAPING grant");
    const quarantine = join(f.workspaceRoot, reclaim.quarantineName);
    renameSync(checkout, quarantine);
    f.database.sqlite
      .query(
        "UPDATE controller_worktree_custody_v1 SET execution_protocol = 0 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .run(f.workspaceRoot, name);
    expect(state(f, name)).toEqual({ state: "REAPING", quarantine_name: reclaim.quarantineName });
    expect(custody.listReapingCleanup(f.workspaceRoot)).toEqual([]);
    expect(custody.isHeldForOperator(f.workspaceRoot, reclaim.quarantineName)).toBeTrue();
    expect(custody.claimOperatorRelease(f.workspaceRoot, name)).toEqual({ kind: "authorized", reclaim });
    expect(custody.listHeldForOperator(f.workspaceRoot)[0]?.reason).toBe("no_drain_proof");
    expect(await releaseHeldControllerWorktree({ workspaceRoot: f.workspaceRoot, custody, checkoutName: name })).toBe(
      "reclaimed",
    );
    expect(existsSync(quarantine)).toBeFalse();
    expect(existsSync(checkout)).toBeFalse();
    expect(state(f, name)).toEqual({ state: "RECLAIMED", quarantine_name: reclaim.quarantineName });
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("the review worker names held checkouts once at start and its cleanup passes stay quiet", async () => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await seedProductionShapes(f);
    for (const shared of [".gjc", ".review-diagnostics"]) mkdirSync(join(f.workspaceRoot, shared), { mode: 0o700 });
    setLocalLaneLimit(f.repositories, 0);
    const configPath = join(f.directory, "config.toml");
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "held-worker.ts");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    // Two hourly scans in one run: the second must stay as quiet as the first.
    await writeFile(
      fixturePath,
      `
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const interval = globalThis.setInterval;
globalThis.setInterval = ((callback, milliseconds, ...args) => interval(callback, milliseconds === 30_000 ? 25 : milliseconds, ...args));
const now = Date.now;
let shift = 0;
Date.now = () => now() + shift;
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  isWorktreeReclaimable: () => true,
});
const port = process.env.PARANG_WORKER_METRICS_PORT;
const successes = async () => {
  try {
    const text = await (await fetch("http://127.0.0.1:" + port + "/metrics")).text();
    return Number(/parang_cleanup_total\\{outcome="success"\\} (\\d+)/.exec(text)?.[1] ?? 0);
  } catch {
    return 0;
  }
};
for (let attempt = 0; attempt < 400 && (await successes()) < 1; attempt += 1) await Bun.sleep(10);
shift = 2 * 60 * 60 * 1_000;
const first = await successes();
for (let attempt = 0; attempt < 400 && (await successes()) < first + 2; attempt += 1) await Bun.sleep(10);
console.log("passes " + (await successes()));
process.kill(process.pid, "SIGTERM");
await running;
`,
    );
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: f.workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
        PARANG_CLEANUP_MAX_AGE_MS: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (typeof child.stdout === "number" || typeof child.stderr === "number") throw new Error("expected pipes");
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(Number(/passes (\d+)/.exec(await stdout)?.[1])).toBeGreaterThanOrEqual(3);
    const lines = (await stderr)
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { level: string; message: string; fields?: Record<string, unknown> });
    expect(lines).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "controller worktrees await operator release",
        fields: expect.objectContaining({
          count: 3,
          checkoutNames: [names.materialized, names.startupPreserved, names.reapingPreserved],
        }),
      }),
    ]);
    for (const name of Object.values(names)) expect(existsSync(join(f.workspaceRoot, name))).toBeTrue();
    expect(state(f, names.materialized)?.state).toBe("MATERIALIZED");
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 20_000);

test("a live-sweep refusal is named once as it is preserved, not on every later pass", async () => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    setLocalLaneLimit(f.repositories, 0);
    const configPath = join(f.directory, "config.toml");
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "live-worker.ts");
    const readyPath = join(f.directory, "ready");
    const stopPath = join(f.directory, "stop");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    await writeFile(
      fixturePath,
      `
import { existsSync, writeFileSync } from "node:fs";
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const interval = globalThis.setInterval;
globalThis.setInterval = ((callback, milliseconds, ...args) => interval(callback, milliseconds === 30_000 ? 25 : milliseconds, ...args));
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  isWorktreeReclaimable: () => true,
});
for (let attempt = 0; attempt < 400; attempt += 1) {
  try {
    if ((await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics")).ok) break;
  } catch {}
  await Bun.sleep(10);
}
writeFileSync(process.env.READY, "ready");
while (!existsSync(process.env.STOP)) await Bun.sleep(10);
process.kill(process.pid, "SIGTERM");
await running;
`,
    );
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        READY: readyPath,
        STOP: stopPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: f.workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (typeof child.stdout === "number" || typeof child.stderr === "number") throw new Error("expected pipes");
    const stderr = new Response(child.stderr).text();
    for (let attempt = 0; attempt < 500 && !existsSync(readyPath); attempt += 1) await Bun.sleep(10);
    // A current record, finished after startup: only the live sweep can reach it. Its marker no longer matches.
    const name = "acme-widget-pr4-aclaim-4";
    // The worker stays paused: the claim is this test's own, taken in the same tick as the enqueue.
    setLocalLaneLimit(f.repositories, 1);
    const seeded = seed(f, name, 4, "materialized", { protocol: 1 });
    setLocalLaneLimit(f.repositories, 0);
    const { checkout } = await seeded;
    await writeFile(join(checkout, ".git", controllerWorktreeMarkerName), "tampered\n");
    const passes = async (): Promise<number> =>
      Number(
        /parang_cleanup_total\{outcome="success"\} (\d+)/.exec(
          await (await fetch(`http://127.0.0.1:${port}/metrics`)).text(),
        )?.[1] ?? 0,
      );
    for (let attempt = 0; attempt < 500 && state(f, name)?.state !== "PRESERVED"; attempt += 1) await Bun.sleep(10);
    expect(state(f, name)?.state).toBe("PRESERVED");
    const preservedAt = await passes();
    for (let attempt = 0; attempt < 500 && (await passes()) < preservedAt + 5; attempt += 1) await Bun.sleep(10);
    expect(await passes()).toBeGreaterThanOrEqual(preservedAt + 5);
    await writeFile(stopPath, "stop");
    expect(await child.exited).toBe(0);
    const lines = (await stderr)
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        const { level, message, fields } = JSON.parse(line);
        return { level, message, fields };
      });
    expect(lines).toEqual([
      {
        level: "warn",
        message: "controller worktree preserved for operator release",
        fields: {
          component: "cleanup",
          checkoutName: name,
          phase: "live",
          release: "parang worktree release <checkout-name>",
        },
      },
    ]);
    expect(readFileSync(join(checkout, "README.md"), "utf8")).toBe("checked out");
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 20_000);

test("parang worktree list and release act on the deployment named by the environment", async () => {
  const f = fixture();
  try {
    await seedProductionShapes(f);
    await writeFile(join(f.workspaceRoot, names.startupPreserved, controllerWorktreeMarkerName), "tampered\n");
    const run = (...argv: string[]) => runWorktreeCli(f, ...argv);
    const listed = await run("list");
    expect(listed.code).toBe(0);
    expect(listed.out.data.worktrees.map((held: { checkoutName: string }) => held.checkoutName)).toEqual(
      Object.values(names),
    );
    expect(await run("release", names.materialized)).toEqual({
      code: 0,
      out: { ok: true, data: { checkoutName: names.materialized, outcome: "reclaimed" } },
      err: undefined,
    });
    expect(existsSync(join(f.workspaceRoot, names.materialized))).toBeFalse();
    const refused = await run("release", names.startupPreserved);
    expect(refused.code).toBe(4);
    expect(refused.err.error).toEqual({
      code: "CONFLICT",
      message: "The checkout's marker or path does not match its custody record; it stays PRESERVED for inspection",
    });
    expect(existsSync(join(f.workspaceRoot, names.startupPreserved))).toBeTrue();
    expect((await run("release", "acme-widget-pr1-g1")).code).toBe(3);
    expect((await run("list")).out.data.worktrees).toHaveLength(2);

    // The worker resolves a relative root against its own working directory, which the CLI cannot know.
    for (const argv of [
      ["worktree", "list"],
      ["worktree", "release", names.reapingPreserved],
    ]) {
      let stderr = "";
      const code = await runCli([...argv, "--json"], {
        shell: { HOME: f.directory, PARANG_DATABASE_PATH: f.path, PARANG_WORKSPACE_ROOT: "workspaces" },
        io: { writeStdout: () => undefined, writeStderr: (value) => (stderr += value) },
      });
      expect(code).toBe(2);
      expect(JSON.parse(stderr).error.code).toBe("USAGE");
      expect(JSON.parse(stderr).error.message).toStartWith("PARANG_WORKSPACE_ROOT must be an absolute path");
    }
    expect(state(f, names.reapingPreserved)?.state).toBe("PRESERVED");

    // The worker opens the file a relative PARANG_DATABASE_PATH names from its own working directory.
    let stderr = "";
    const code = await runCli(["worktree", "list", "--json"], {
      shell: { HOME: f.directory, PARANG_DATABASE_PATH: "parang.sqlite", PARANG_WORKSPACE_ROOT: f.workspaceRoot },
      io: { writeStdout: () => undefined, writeStderr: (value) => (stderr += value) },
    });
    expect(code).toBe(2);
    expect(JSON.parse(stderr).error.code).toBe("USAGE");
    expect(JSON.parse(stderr).error.message).toStartWith("PARANG_DATABASE_PATH must be an absolute path");

    // Another account than the worker's (root on a system-unit host) is refused before any claim.
    const before = f.database.sqlite.query("SELECT * FROM controller_worktree_custody_v1 ORDER BY checkout_name").all();
    const tree = readdirSync(f.workspaceRoot).sort();
    const owner = process.getuid!();
    const uid = spyOn(process, "getuid").mockReturnValue(owner + 1);
    try {
      for (const argv of [["release", names.reapingPreserved], ["list"]]) {
        const refused = await run(...argv);
        expect(refused.code).toBe(2);
        expect(refused.err.error).toEqual({
          code: "USAGE",
          message: `worktree commands must run as the account that runs the review worker: PARANG_WORKSPACE_ROOT is owned by UID ${owner}, this process runs as UID ${owner + 1}`,
        });
      }
    } finally {
      uid.mockRestore();
    }
    expect(
      f.database.sqlite.query("SELECT * FROM controller_worktree_custody_v1 ORDER BY checkout_name").all(),
    ).toEqual(before);
    expect(readdirSync(f.workspaceRoot).sort()).toEqual(tree);
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("environment worktree commands list stable custody IDs and only queue release without opening host paths", async () => {
  const f = fixture();
  try {
    await seedProductionShapes(f);
    const environment = f.repositories.computeEnvironments.add({
      label: "Remote host",
      connection: { host: "worker.example" },
    });
    const another = f.repositories.computeEnvironments.add({
      label: "Remote host",
      connection: { host: "other.example" },
    });
    const custodyId = "00000000-0000-4000-8000-000000000099";
    const at = new Date().toISOString();
    // Deliberately overlaps a real controller checkout. This metadata is a host
    // path, never authority for the controller filesystem.
    f.database.sqlite
      .query(`INSERT INTO remote_worktree_custody
      (custody_id,environment_id,configuration_revision,configuration_json,workspace_root,checkout_name,attempt_id,claim_token,descriptor_digest,marker_digest,state,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'HELD',?,?)`)
      .run(
        custodyId,
        environment.id,
        environment.revision,
        JSON.stringify({ connection: environment.connection, pinnedHostKey: null }),
        f.workspaceRoot,
        names.materialized,
        "remote-attempt",
        "remote-claim",
        "d".repeat(64),
        "e".repeat(64),
        at,
        at,
      );
    const run = async (...argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli([...argv, "--json"], {
        // No local workspace root is needed to inspect or request remote release.
        shell: { HOME: f.directory, PARANG_DATABASE_PATH: f.path },
        io: { writeStdout: (value) => (stdout += value), writeStderr: (value) => (stderr += value) },
      });
      return { code, out: stdout ? JSON.parse(stdout) : undefined, err: stderr ? JSON.parse(stderr) : undefined };
    };
    const listed = await run("worktree", "list", "--environment", environment.id);
    expect(listed.code).toBe(0);
    expect(listed.out.data.worktrees).toMatchObject([
      { custodyId, environmentId: environment.id, checkoutName: names.materialized, state: "HELD" },
    ]);
    expect((await run("worktree", "list", "--environment", another.id)).out.data.worktrees).toEqual([]);
    expect((await run("worktree", "release", custodyId, "--environment", another.id)).code).toBe(3);
    const requested = await run("worktree", "release", custodyId, "--environment", environment.id);
    expect(requested.code).toBe(0);
    expect(requested.out.data).toMatchObject({ custodyId, environmentId: environment.id, outcome: "requested" });
    expect((await run("worktree", "release", custodyId, "--environment", environment.id)).out).toEqual(requested.out);
    expect((await run("worktree", "list", "--environment", environment.id)).out.data.worktrees).toMatchObject([
      { state: "RELEASE_REQUESTED" },
    ]);
    expect(existsSync(join(f.workspaceRoot, names.materialized, "README.md"))).toBeTrue();
    expect(state(f, names.materialized)?.state).toBe("MATERIALIZED");
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

/**
 * One remote attempt with its claim, reservation and attempt row, recorded through the resident
 * custody path so its drain receipt is genuine. `review_runs.id = attempt_id = claim_token`.
 */
function seedRemoteAttempt(
  f: Fixture,
  environment: { readonly id: string; readonly revision: number; readonly connection: unknown },
  pullRequestNumber: number,
  attempt: {
    readonly run?: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
    readonly reservation?: "RUNNING" | "RELEASED";
    readonly disposition?: "normal_success" | "operator_hold";
    readonly drained?: boolean;
    readonly accepted?: boolean;
  },
) {
  const claimToken = `remote-claim-${pullRequestNumber}`;
  const jobId = `remote-job-${pullRequestNumber}`;
  const descriptorDigest = pullRequestNumber.toString(16).padStart(64, "0");
  const now = new Date().toISOString();
  f.database.sqlite
    .query(`INSERT INTO review_jobs(id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at)
    VALUES (?,?,?,?,?,?,'CANCELLED',?)`)
    .run(jobId, repository.id, pullRequestNumber, "a".repeat(40), "b".repeat(40), repository.reviewConfigId, now);
  f.database.sqlite
    .query(`INSERT INTO compute_environment_reservations
    (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,descriptor_digest,reserved_at,updated_at)
    VALUES (?,?,?,?,?,?,'agent-one','boot-one',?,?,?)`)
    .run(
      claimToken,
      jobId,
      environment.id,
      environment.revision,
      JSON.stringify({ connection: environment.connection, pinnedHostKey: null }),
      attempt.reservation ?? "RELEASED",
      descriptorDigest,
      now,
      now,
    );
  if (attempt.run)
    f.database.sqlite
      .query("INSERT INTO review_runs (id,job_id,attempt,state,started_at,environment_id) VALUES (?,?,1,?,?,?)")
      .run(claimToken, jobId, attempt.run, now, environment.id);
  if (attempt.accepted)
    f.database.sqlite
      .query(`UPDATE compute_environment_reservations SET started_at=?,accepted_at=?,result_digest=?,seal_identity_digest=?
      WHERE claim_token=?`)
      .run(now, now, "e".repeat(64), "f".repeat(64), claimToken);
  const message: ReviewWorktreeCustodyMessage = {
    version: 1,
    type: "worktree_custody",
    environmentId: environment.id,
    agentIncarnation: "boot-one",
    attemptId: claimToken,
    descriptorDigest,
    markerDigest: "d".repeat(64),
    workspaceRoot: "/host-only/workspaces",
    checkoutName: `remote-checkout-${pullRequestNumber}`,
    drained: attempt.drained ?? true,
    ...(attempt.disposition ? { custodyDisposition: attempt.disposition } : {}),
    ...(attempt.accepted ? { resultDigest: "e".repeat(64) } : {}),
  };
  expect(new RemoteWorktreeCustody(f.database).recordHeld(message, claimToken, "boot-one")).toBeTrue();
  const { custody_id: custodyId } = f.database.sqlite
    .query<{ custody_id: string }, [string]>("SELECT custody_id FROM remote_worktree_custody WHERE attempt_id=?")
    .get(claimToken)!;
  return { claimToken, jobId, custodyId };
}

test("worktree release-bulk help names the read-only preview and the exact confirmation", async () => {
  let help = "";
  expect(
    await runCli(["worktree", "release-bulk", "--help"], {
      io: { writeStdout: (value) => (help += value), writeStderr: () => {} },
    }),
  ).toBe(0);
  expect(help).toContain("worktree release-bulk --environment <id> [--confirm <digest>]");
});

test("environment worktree list shows why each remote checkout is held, and release-bulk previews then confirms exactly the eligible set", async () => {
  const f = fixture();
  try {
    const environment = f.repositories.computeEnvironments.add({
      label: "WSL",
      connection: { host: "wsl.example" },
    });
    const other = f.repositories.computeEnvironments.add({
      label: "Other",
      connection: { host: "other.example" },
    });
    const rows = {
      failed: seedRemoteAttempt(f, environment, 71, { run: "FAILED", disposition: "normal_success" }),
      cancelled: seedRemoteAttempt(f, environment, 72, { run: "CANCELLED", disposition: "normal_success" }),
      acceptedCancelled: seedRemoteAttempt(f, environment, 73, {
        run: "CANCELLED",
        disposition: "normal_success",
        accepted: true,
      }),
      running: seedRemoteAttempt(f, environment, 74, {
        run: "RUNNING",
        reservation: "RUNNING",
        disposition: "normal_success",
        drained: false,
      }),
      manual: seedRemoteAttempt(f, environment, 75, { run: "FAILED" }),
      operatorHold: seedRemoteAttempt(f, environment, 76, { run: "FAILED", disposition: "operator_hold" }),
      publication: seedRemoteAttempt(f, environment, 77, { run: "CANCELLED", disposition: "normal_success" }),
    };
    addOwnedAction(f, { id: rows.publication.jobId }, 77);
    f.database.sqlite
      .query("UPDATE action_reservations SET owner_claim_token=? WHERE id='held-action'")
      .run(rows.publication.claimToken);
    const foreign = seedRemoteAttempt(f, other, 78, { run: "FAILED", disposition: "normal_success" });
    const expected: Record<keyof typeof rows, Record<string, unknown>> = {
      failed: { attemptState: "FAILED", resultAccepted: false, holdReason: "result_not_accepted", bulkEligible: true },
      cancelled: {
        attemptState: "CANCELLED",
        resultAccepted: false,
        holdReason: "result_not_accepted",
        bulkEligible: true,
      },
      acceptedCancelled: {
        attemptState: "CANCELLED",
        resultAccepted: true,
        holdReason: "result_accepted",
        bulkEligible: false,
      },
      running: { attemptState: "RUNNING", resultAccepted: false, holdReason: "attempt_live", bulkEligible: false },
      manual: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "manual",
        bulkEligible: false,
        custodyDisposition: "manual",
      },
      operatorHold: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "operator_hold",
        bulkEligible: false,
        custodyDisposition: "operator_hold",
      },
      publication: {
        attemptState: "CANCELLED",
        resultAccepted: false,
        holdReason: "publication_unresolved",
        bulkEligible: false,
      },
    };
    const run = async (...argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli([...argv, "--json"], {
        shell: { HOME: f.directory, PARANG_DATABASE_PATH: f.path },
        io: { writeStdout: (value) => (stdout += value), writeStderr: (value) => (stderr += value) },
      });
      return { code, out: stdout ? JSON.parse(stdout) : undefined, err: stderr ? JSON.parse(stderr) : undefined };
    };
    const expectProjections = (worktrees: readonly { custodyId?: string }[]) => {
      const byCustody = new Map(worktrees.map((held) => [held.custodyId, held]));
      for (const [name, projection] of Object.entries(expected))
        expect({ name, ...byCustody.get(rows[name as keyof typeof rows].custodyId) }).toMatchObject({
          name,
          environmentId: environment.id,
          state: "HELD",
          custodyDisposition: "normal_success",
          ...projection,
        });
    };

    const listed = await run("worktree", "list", "--environment", environment.id);
    expect(listed.code).toBe(0);
    expect(listed.out.data.worktrees).toHaveLength(Object.keys(rows).length);
    expectProjections(listed.out.data.worktrees);
    // The deployment-wide list carries the same remote projections next to controller checkouts.
    const all = await runWorktreeCli(f, "list");
    expect(all.code).toBe(0);
    expectProjections(all.out.data.worktrees);

    const missing = await run("worktree", "release-bulk");
    expect(missing.code).toBe(2);
    expect(missing.err.error.code).toBe("USAGE");

    const snapshot = () => f.database.sqlite.query("SELECT * FROM remote_worktree_custody ORDER BY custody_id").all();
    const before = snapshot();
    const eligible = [rows.failed.custodyId, rows.cancelled.custodyId].sort();
    const preview = await run("worktree", "release-bulk", "--environment", environment.id);
    expect(preview.code).toBe(0);
    expect(preview.out).toEqual({
      ok: true,
      data: { environmentId: environment.id, custodyIds: eligible, confirmation: expect.any(String) },
    });
    const { confirmation } = preview.out.data as { confirmation: string };
    expect(snapshot()).toEqual(before);
    expect((await run("worktree", "release-bulk", "--environment", environment.id)).out).toEqual(preview.out);

    const foreignPreview = await run("worktree", "release-bulk", "--environment", other.id);
    expect(foreignPreview.out.data.custodyIds).toEqual([foreign.custodyId]);
    const crossed = await run("worktree", "release-bulk", "--environment", other.id, "--confirm", confirmation);
    expect(crossed.code).toBe(4);
    expect(crossed.err.error.code).toBe("CONFLICT");
    const wrong = await run("worktree", "release-bulk", "--environment", environment.id, "--confirm", "not-a-digest");
    expect(wrong.code).toBe(4);
    expect(wrong.err.error.code).toBe("CONFLICT");
    expect(snapshot()).toEqual(before);

    const confirmed = await run("worktree", "release-bulk", "--environment", environment.id, "--confirm", confirmation);
    expect(confirmed.code).toBe(0);
    expect(confirmed.out).toEqual({
      ok: true,
      data: {
        environmentId: environment.id,
        outcome: "requested",
        releases: eligible.map((custodyId) => ({ custodyId, requestId: expect.any(String) })),
      },
    });
    const after = await run("worktree", "list", "--environment", environment.id);
    const byCustody = new Map(
      (after.out.data.worktrees as { custodyId: string }[]).map((held) => [held.custodyId, held]),
    );
    for (const release of confirmed.out.data.releases as { custodyId: string; requestId: string }[])
      expect(byCustody.get(release.custodyId)).toMatchObject({
        state: "RELEASE_REQUESTED",
        releaseRequestId: release.requestId,
        holdReason: "release_requested",
        bulkEligible: false,
      });
    for (const name of ["acceptedCancelled", "running", "manual", "operatorHold", "publication"] as const)
      expect(byCustody.get(rows[name].custodyId)).toMatchObject({
        state: "HELD",
        releaseRequestId: null,
        ...expected[name],
      });
    expect(
      f.database.sqlite
        .query("SELECT DISTINCT release_origin FROM remote_worktree_custody WHERE release_request_id IS NOT NULL")
        .all(),
    ).toEqual([{ release_origin: "operator" }]);
    expect((await run("worktree", "list", "--environment", other.id)).out.data.worktrees).toMatchObject([
      { custodyId: foreign.custodyId, state: "HELD", bulkEligible: true },
    ]);

    // A replayed confirmation is stale and changes nothing.
    const requestedSnapshot = snapshot();
    const replay = await run("worktree", "release-bulk", "--environment", environment.id, "--confirm", confirmation);
    expect(replay.code).toBe(4);
    expect(replay.err.error.code).toBe("CONFLICT");
    expect(snapshot()).toEqual(requestedSnapshot);
    expect((await run("worktree", "release-bulk", "--environment", environment.id)).out.data.custodyIds).toEqual([]);

    // The explicit single release keeps its envelope for a row bulk never selects.
    const single = await run("worktree", "release", rows.manual.custodyId, "--environment", environment.id);
    expect(single).toEqual({
      code: 0,
      out: {
        ok: true,
        data: {
          custodyId: rows.manual.custodyId,
          environmentId: environment.id,
          requestId: expect.any(String),
          outcome: "requested",
        },
      },
      err: undefined,
    });
  } finally {
    f.database.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
