import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli/commands.js";
import { createRepositoryHostBindingCliApi } from "../src/cli/repository-api.js";
import { canonicalizeJson } from "../src/contracts/canonical.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  PublicationIdentityConflictError,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

const repositoryId = "v37-repo";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);
const timestamp = "2026-08-21T00:00:00.000Z";

const COMPLETED_REVIEW_DISPLAY_TRIGGERS = [
  "completed_review_snapshots_mergeability_display_insert",
  "completed_review_snapshots_mergeability_display_delete",
] as const;
/** Build authentic old schemas without guessing how to reverse newer DDL. */
function historicalDatabase(path: string, version: number): ParangDatabase {
  const sqlite = new Database(path, { create: true, strict: true });
  try {
    sqlite.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
    sqlite.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter((candidate) => candidate.version <= version)) {
      // Production runs both schema rewrites with foreign keys disabled and
      // legacy rename semantics; this fixture's connection starts with them off.
      const rewritesSchema = migration.version === 72 || migration.version === 108;
      if (rewritesSchema) sqlite.exec("PRAGMA legacy_alter_table = ON");
      sqlite.exec(migration.sql);
      if (migration.version === 108 && sqlite.query("PRAGMA foreign_key_check").all().length !== 0)
        throw new Error("Remote checkout block migration violated foreign key integrity");
      if (rewritesSchema) sqlite.exec("PRAGMA legacy_alter_table = OFF");
      sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
    }
    sqlite.exec("COMMIT; PRAGMA foreign_keys = ON;");
    return new ParangDatabase(path, sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** Run today's projection on a production-migrated copy, leaving the fixture untouched. */
function withCurrentReaderSchema<T>(database: ParangDatabase, read: (current: ParangDatabase) => T): T {
  const version = database.sqlite
    .query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_migrations")
    .get()!.version;
  if (version === SCHEMA_VERSION) return read(database);
  const root = mkdtempSync(join(tmpdir(), "parang-current-reader-"));
  let current: ParangDatabase | undefined;
  try {
    const path = join(root, "parang.sqlite");
    // Serialization includes uncommitted fixture data without releasing any caller savepoint.
    // A separate connection lets production set foreign_keys outside its migration transactions.
    writeFileSync(path, database.sqlite.serialize());
    current = new ParangDatabase(path);
    return read(current);
  } finally {
    current?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([
  113, 114, 115, 116,
])("released v%i upgrade installs local command custody with the requeue schema", (version) => {
  const old = historicalDatabase(":memory:", version);
  try {
    withCurrentReaderSchema(old, (current) => {
      expect(current.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      expect(
        current.sqlite
          .query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('local_command_attempts_v1','local_command_executions_v1') ORDER BY name",
          )
          .all(),
      ).toEqual([{ name: "local_command_attempts_v1" }, { name: "local_command_executions_v1" }]);
      expect(current.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    });
  } finally {
    old.close();
  }
});

test("v115 does not treat a delayed legacy FAILED persistence as a fresh CI read", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-v115-legacy-ci-"));
  const path = join(root, "db.sqlite");
  const readStart = Date.parse("2026-08-20T23:50:00.000Z");
  const persistedAt = Date.parse("2026-08-21T00:00:00.000Z");
  setSystemTime(persistedAt);
  try {
    const legacy = historicalDatabase(path, 114);
    try {
      legacy.sqlite
        .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled,
          require_passed_ci, github_host, review_config_id, policy_digest, created_at, updated_at)
          VALUES (?, 'github', 'acme/legacy-ci', 'acme', 'legacy-ci', 'main', 1, 1, 'github.com', ?, ?, ?, ?)`)
        .run(repositoryId, reviewConfigId, "f".repeat(64), timestamp, timestamp);
      // The old FAILED read started before checks passed, but persisted much later on the same head.
      expect(persistedAt - readStart).toBeGreaterThan(120_000);
      legacy.sqlite
        .query(`INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at,
          running, review_config_id, policy_digest) VALUES ('delayed-failed', ?, 7, ?, 'FAILED', ?, 0, ?, ?)`)
        .run(repositoryId, headSha, timestamp, reviewConfigId, "f".repeat(64));
    } finally {
      legacy.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      const repositories = new Repositories(migrated);
      repositories.upsertReviewRequest({
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
      });
      const generation = repositories.captureDashboardHeadRead(repositoryId, 7);
      expect(repositories.commitDashboardHeadRead(repositoryId, 7, generation, headSha)).toBeTrue();
      const card = () => repositories.dashboardStatus().cards.find((candidate) => candidate.pullRequestNumber === 7);
      const raw = () =>
        migrated.sqlite
          .query("SELECT status, observed_at, display_ci_observed_at FROM ci_snapshots WHERE id = 'delayed-failed'")
          .get();
      expect(raw()).toEqual({ status: "FAILED", observed_at: timestamp, display_ci_observed_at: null });
      expect(repositories.captureCiObservationCursor(repositoryId, 7)).toBe("delayed-failed");
      expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      // An inconclusive refresh persists no new CI result; another head GET is not a CI read.
      const retryGeneration = repositories.captureDashboardHeadRead(repositoryId, 7);
      expect(repositories.commitDashboardHeadRead(repositoryId, 7, retryGeneration, headSha)).toBeTrue();
      expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      expect(raw()).toEqual({ status: "FAILED", observed_at: timestamp, display_ci_observed_at: null });
      repositories.recordCiSnapshot(repositoryId, 7, headSha, "FAILED", undefined, false, undefined, {
        reviewConfigId,
        policyDigest: "f".repeat(64),
        displayCiObservedAt: new Date(persistedAt).toISOString(),
        ciEvaluatorVersion: 1,
        rollupState: "FAILURE",
        ciPolicyResult: "NO_EVIDENCE",
      });
      expect(card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive" });
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    setSystemTime();
    rmSync(root, { recursive: true, force: true });
  }
});

test("v121 legacy PASSED CI stays readable but cannot authorize a new strict claim or cancel existing work", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-v121-legacy-ci-"));
  const path = join(root, "db.sqlite");
  const policyDigest = "f".repeat(64);
  const legacySnapshotId = "v121-legacy-passed";
  const runningJobId = "v121-running";
  const queuedJobId = "v121-queued";
  const legacyFingerprint = "c".repeat(64);
  try {
    const old = historicalDatabase(path, 121);
    let jobsBefore: unknown[];
    try {
      old.sqlite
        .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled,
          require_passed_ci, review_config_id, policy_digest, github_host, created_at, updated_at, managed, management_revision)
          VALUES (?, 'github', 'acme/v121', 'acme', 'v121', 'main', 1, 1, ?, ?, 'github.com', ?, ?, 1, 0)`)
        .run(repositoryId, reviewConfigId, policyDigest, timestamp, timestamp);
      for (const pullRequestNumber of [7, 8]) {
        old.sqlite
          .query(`INSERT INTO review_requests
            (repository_id, pull_request_number, head_sha, requested_at, source, observed_at, request_epoch, request_authority)
            VALUES (?, ?, ?, ?, 'poll', ?, ?, 'assignment')`)
          .run(repositoryId, pullRequestNumber, headSha, timestamp, timestamp, timestamp);
      }
      old.sqlite
        .query(`INSERT INTO ci_snapshots
          (id, repository_id, pull_request_number, head_sha, status, observed_at, running,
           authorization_fingerprint, review_config_id, policy_digest)
          VALUES (?, ?, 7, ?, 'PASSED', ?, 0, ?, ?, ?)`)
        .run(legacySnapshotId, repositoryId, headSha, timestamp, legacyFingerprint, reviewConfigId, policyDigest);
      old.sqlite
        .query(`INSERT INTO review_jobs
          (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority,
           requested_at, observed_description_digest, projection_digest, evidence_epoch, ci_fingerprint,
           policy_digest, request_authority, request_epoch)
          VALUES (?, ?, 7, ?, ?, ?, 'QUEUED', 100, ?, ?, ?, ?, ?, ?, 'assignment', ?)`)
        .run(
          queuedJobId,
          repositoryId,
          headSha,
          baseSha,
          reviewConfigId,
          timestamp,
          "d".repeat(64),
          "e".repeat(64),
          "a".repeat(64),
          legacyFingerprint,
          policyDigest,
          timestamp,
        );
      old.sqlite
        .query(`INSERT INTO review_jobs
          (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority,
           requested_at, started_at, claim_token, heartbeat_at, lease_expires_at, observed_description_digest,
           projection_digest, evidence_epoch, policy_digest, request_authority)
          VALUES (?, ?, 8, ?, ?, ?, 'RUNNING', 0, ?, ?, 'v121-running-claim', ?, '2999-01-01T00:00:00.000Z',
            ?, ?, ?, ?, 'assignment')`)
        .run(
          runningJobId,
          repositoryId,
          headSha,
          baseSha,
          reviewConfigId,
          timestamp,
          timestamp,
          timestamp,
          "d".repeat(64),
          "e".repeat(64),
          "b".repeat(64),
          policyDigest,
        );
      old.sqlite
        .query(
          "INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES ('v121-running-claim', ?, 1, 'RUNNING', ?)",
        )
        .run(runningJobId, timestamp);
      jobsBefore = old.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all();
    } finally {
      old.close();
    }

    const migrated = new ParangDatabase(path);
    try {
      expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      expect(
        migrated.sqlite
          .query(
            "SELECT status, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
          )
          .get(legacySnapshotId),
      ).toEqual({
        status: "PASSED",
        ci_evaluator_version: null,
        rollup_state: null,
        ci_policy_result: null,
        ci_activity: null,
      });
      expect(migrated.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobsBefore);
      const repositories = new Repositories(migrated);
      const environments = repositories.computeEnvironments;
      environments.confirmLocal(environments.get("local")!.revision, { laneLimit: 2 });
      markLocalReady(repositories);
      expect(environments.admissionHold().held).toBeFalse();
      // An unreserved running claim holds all lanes independently of CI.
      expect(
        environments.reserve({
          jobId: runningJobId,
          claimToken: "v121-running-claim",
          environmentId: "local",
          configurationRevision: environments.get("local")!.revision,
        }),
      ).toBeTrue();
      expect(environments.listEligible(new Date().toISOString())).toHaveLength(1);
      // The migrated legacy PASSED row has no v1 proof, so it cannot admit new strict work.
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(
        migrated.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(runningJobId),
      ).toEqual({ state: "RUNNING", claim_token: "v121-running-claim" });
      expect(migrated.sqlite.query("SELECT state FROM review_runs WHERE id = 'v121-running-claim'").get()).toEqual({
        state: "RUNNING",
      });
      expect(migrated.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queuedJobId)).toEqual({
        state: "QUEUED",
      });
      // A fresh explicit unobserved proof is distinct from the legacy missing column.
      const unobserved = repositories.recordCiSnapshot(
        repositoryId,
        7,
        headSha,
        "PENDING",
        undefined,
        false,
        undefined,
        {
          reviewConfigId,
          policyDigest,
          ciEvaluatorVersion: 1,
          rollupState: null,
          ciPolicyResult: "NO_EVIDENCE",
        },
      );
      expect(
        migrated.sqlite
          .query(
            "SELECT ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
          )
          .get(unobserved),
      ).toEqual({ ci_evaluator_version: 1, rollup_state: null, ci_policy_result: "NO_EVIDENCE", ci_activity: null });
      expect(
        migrated.sqlite
          .query(
            "SELECT ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
          )
          .get(legacySnapshotId),
      ).toEqual({ ci_evaluator_version: null, rollup_state: null, ci_policy_result: null, ci_activity: null });
      expect(repositories.claimNextReviewJob()).toBeNull();
      const fresh = repositories.recordCiSnapshot(repositoryId, 7, headSha, "PASSED", undefined, false, undefined, {
        reviewConfigId,
        policyDigest,
        ciEvaluatorVersion: 1,
        rollupState: "SUCCESS",
        ciPolicyResult: "SATISFIED",
      });
      expect(
        migrated.sqlite
          .query("SELECT ci_evaluator_version, rollup_state, ci_policy_result FROM ci_snapshots WHERE id = ?")
          .get(fresh),
      ).toEqual({
        ci_evaluator_version: 1,
        rollup_state: "SUCCESS",
        ci_policy_result: "SATISFIED",
      });
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: queuedJobId, state: "RUNNING" });
      expect(
        migrated.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(runningJobId),
      ).toEqual({ state: "RUNNING", claim_token: "v121-running-claim" });
      expect(migrated.sqlite.query("SELECT state FROM review_runs WHERE id = 'v121-running-claim'").get()).toEqual({
        state: "RUNNING",
      });
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v113 to v124 preserves repository preferences and defaults managed", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-management-v113-"));
  const path = join(root, "db.sqlite");
  const sqlite = new Database(path, { create: true, strict: true });
  sqlite.exec(
    "PRAGMA foreign_keys = OFF; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  for (const migration of migrations.filter(({ version }) => version <= 113)) {
    if (migration.version === 72 || migration.version === 108) sqlite.exec("PRAGMA legacy_alter_table = ON");
    sqlite.exec(migration.sql);
    if (migration.version === 72 || migration.version === 108) sqlite.exec("PRAGMA legacy_alter_table = OFF");
    sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
  }
  const legacy = new ParangDatabase(path, sqlite);
  try {
    legacy.sqlite
      .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, use_webhook, created_at, updated_at)
      VALUES (?, 'github', ?, 'acme', 'widget', 'main', ?, ?, ?, ?)`)
      .run("enabled", "one", 1, 1, timestamp, timestamp);
    legacy.sqlite
      .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, use_webhook, created_at, updated_at)
      VALUES (?, 'github', ?, 'acme', 'other', 'main', ?, ?, ?, ?)`)
      .run("disabled", "two", 0, 0, timestamp, timestamp);
    legacy.close();
    const migrated = new ParangDatabase(path);
    try {
      expect(
        migrated.sqlite.query("SELECT version FROM schema_migrations WHERE version >= 113 ORDER BY version").all(),
      ).toEqual([
        { version: 113 },
        { version: 114 },
        { version: 115 },
        { version: 116 },
        { version: 117 },
        { version: 118 },
        { version: 119 },
        { version: 120 },
        { version: 121 },
        { version: 122 },
        { version: 123 },
        { version: 124 },
      ]);
      expect(migrated.sqlite.query("SELECT * FROM dashboard_current_heads").all()).toEqual([]);
      const repositories = new Repositories(migrated);
      expect(repositories.getRepository("enabled")).toMatchObject({
        managed: true,
        managementRevision: 0,
        enabled: true,
        useWebhook: true,
      });
      expect(repositories.getRepository("disabled")).toMatchObject({
        managed: true,
        managementRevision: 0,
        enabled: false,
        useWebhook: false,
      });
      expect(repositories.setRepositoryManaged("enabled", false, 0)).toEqual({
        kind: "updated",
        managed: false,
        revision: 1,
      });
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const failure of ["none", "migration", "reader"] as const) {
  test(`current reader schema preserves fixture data, pragmas and caller savepoints after ${failure === "none" ? "success" : `${failure} failure`}`, () => {
    for (const foreignKeys of [0, 1]) {
      for (const legacyAlterTable of [0, 1]) {
        const database = historicalDatabase(":memory:", 105);
        try {
          database.sqlite.exec(`PRAGMA foreign_keys = ${foreignKeys};
            PRAGMA legacy_alter_table = ${legacyAlterTable};
            CREATE TABLE reader_fixture (value TEXT NOT NULL);
            INSERT INTO reader_fixture VALUES ('committed');`);
          if (failure === "migration") {
            database.sqlite.exec(`CREATE TRIGGER fail_reader_migration BEFORE INSERT ON schema_migrations
              WHEN NEW.version = 108 BEGIN SELECT RAISE(ABORT, 'injected reader migration failure'); END;`);
          }
          // The projection must neither release nor roll back the caller's transaction.
          database.sqlite.exec("SAVEPOINT caller; UPDATE reader_fixture SET value = 'uncommitted'");
          const before = database.sqlite.serialize();
          let readCalled = false;
          const project = () =>
            withCurrentReaderSchema(database, (current) => {
              readCalled = true;
              expect(current).not.toBe(database);
              expect(current.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
                version: SCHEMA_VERSION,
              });
              expect(current.sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
              expect(current.sqlite.query("PRAGMA legacy_alter_table").get()).toEqual({ legacy_alter_table: 0 });
              expect(current.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
              expect(current.sqlite.query("SELECT * FROM reader_fixture").all()).toEqual([{ value: "uncommitted" }]);
              current.sqlite.exec("UPDATE reader_fixture SET value = 'projection-only'");
              if (failure === "reader") throw new Error("injected reader failure");
              return "projected";
            });
          if (failure === "none") expect(project()).toBe("projected");
          else expect(project).toThrow(`injected reader ${failure === "migration" ? "migration " : ""}failure`);
          expect(readCalled).toBe(failure !== "migration");
          expect(database.sqlite.serialize()).toEqual(before);
          expect(database.sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: foreignKeys });
          expect(database.sqlite.query("PRAGMA legacy_alter_table").get()).toEqual({
            legacy_alter_table: legacyAlterTable,
          });
          database.sqlite.exec("ROLLBACK TO caller; RELEASE caller");
          expect(database.sqlite.query("SELECT * FROM reader_fixture").all()).toEqual([{ value: "committed" }]);
        } finally {
          database.close();
        }
      }
    }
  });
}

/** Undoes migration 105 on a database at schema 105: its two notice flags gone. */
const UNDO_V105_SQL = [
  "ALTER TABLE pull_request_mergeability_display_v1 DROP COLUMN no_checks;",
  "ALTER TABLE pull_request_mergeability_display_v1 DROP COLUMN mergeable;",
].join("\n");
/** Undoes migration 104 on a database at schema 104: migration 100's two triggers back, the expiry column gone. */
const UNDO_V104_SQL = [
  ...COMPLETED_REVIEW_DISPLAY_TRIGGERS.map((name) => {
    const original = migrations
      .find(({ version }) => version === 100)!
      .sql.match(new RegExp(`CREATE TRIGGER ${name} [\\s\\S]*?\\bEND;`));
    if (!original) throw new Error(`migration 100 creates ${name}`);
    return `DROP TRIGGER ${name}; ${original[0]}`;
  }),
  "ALTER TABLE pull_request_mergeability_display_v1 DROP COLUMN expires_at;",
].join("\n");

test("v116 observations retain their heartbeat without inventing SSH contact", () => {
  const old = historicalDatabase(":memory:", 116);
  try {
    old.sqlite
      .query(`INSERT INTO compute_environments(id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',1,4,0,1,'{"host":"example.org"}',?,?)`)
      .run(timestamp, timestamp);
    old.sqlite
      .query(`INSERT INTO compute_environment_observations(environment_id,configuration_revision,agent_incarnation,status,ready,compatible,reconciled,heartbeat_at,expires_at)
      VALUES ('remote',1,'unverified','reconciling',0,0,0,?,datetime(?, '+45 seconds'))`)
      .run(timestamp, timestamp);
    withCurrentReaderSchema(old, (current) => {
      expect(
        current.sqlite
          .query(
            "SELECT heartbeat_at,peer_contact_at,peer_target FROM compute_environment_observations WHERE environment_id='remote'",
          )
          .get(),
      ).toEqual({ heartbeat_at: timestamp, peer_contact_at: null, peer_target: null });
      expect(current.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    });
  } finally {
    old.close();
  }
});
test("v124 opens fresh databases and upgrades v113 through the normal constructor", () => {
  const fresh = new ParangDatabase(":memory:");
  try {
    expect(SCHEMA_VERSION).toBe(124);
    expect(fresh.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 124 });
    expect(fresh.sqlite.query("SELECT count(*) AS count FROM dashboard_current_heads").get()).toEqual({ count: 0 });
  } finally {
    fresh.close();
  }
  const root = mkdtempSync(join(tmpdir(), "parang-v120-"));
  const path = join(root, "database.sqlite");
  try {
    const old = historicalDatabase(path, 113);
    old.close();
    const upgraded = new ParangDatabase(path);
    try {
      expect(upgraded.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: 124,
      });
      expect(
        upgraded.sqlite.query("SELECT version FROM schema_migrations WHERE version >= 113 ORDER BY version").all(),
      ).toEqual([
        { version: 113 },
        { version: 114 },
        { version: 115 },
        { version: 116 },
        { version: 117 },
        { version: 118 },
        { version: 119 },
        { version: 120 },
        { version: 121 },
        { version: 122 },
        { version: 123 },
        { version: 124 },
      ]);
      expect(upgraded.sqlite.query("SELECT count(*) AS count FROM dashboard_current_heads").get()).toEqual({
        count: 0,
      });
      expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v114 to v124 preserves paused repositories and mutation generations without inventing heads", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-v114-populated-"));
  const path = join(root, "database.sqlite");
  try {
    const old = historicalDatabase(path, 114);
    try {
      old.sqlite
        .query(`INSERT INTO repositories
        (id, provider, external_id, owner, name, default_branch, enabled, use_webhook, created_at, updated_at, managed, management_revision)
        VALUES (?, 'github', ?, 'acme', 'widget', 'main', 1, 1, ?, ?, 0, 7)`)
        .run(repositoryId, "123", timestamp, timestamp);
      old.sqlite.query("INSERT INTO assignment_mutation_generations VALUES (?, ?, ?)").run(repositoryId, 7, 3);
    } finally {
      old.close();
    }
    const upgraded = new ParangDatabase(path);
    try {
      expect(
        upgraded.sqlite.query("SELECT managed, management_revision FROM repositories WHERE id = ?").get(repositoryId),
      ).toEqual({ managed: 0, management_revision: 7 });
      expect(upgraded.sqlite.query("SELECT * FROM assignment_mutation_generations").all()).toEqual([
        { repository_id: repositoryId, pull_request_number: 7, generation: 3 },
      ]);
      expect(
        upgraded.sqlite.query("SELECT version FROM schema_migrations WHERE version >= 114 ORDER BY version").all(),
      ).toEqual([
        { version: 114 },
        { version: 115 },
        { version: 116 },
        { version: 117 },
        { version: 118 },
        { version: 119 },
        { version: 120 },
        { version: 121 },
        { version: 122 },
        { version: 123 },
        { version: 124 },
      ]);
      expect(upgraded.sqlite.query("SELECT * FROM dashboard_current_heads").all()).toEqual([]);
      expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v113 populated failed CI stays neutral after matching head confirmation until a genuine CI read", async () => {
  const root = mkdtempSync(join(tmpdir(), "parang-v113-failed-ci-"));
  const path = join(root, "database.sqlite");
  const policyDigest = "d".repeat(64);
  const tables = ["repositories", "review_requests", "ci_snapshots"] as const;
  const rows = (database: ParangDatabase) =>
    Object.fromEntries(
      tables.map((table) => [
        table,
        database.sqlite.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all(),
      ]),
    );
  try {
    const old = historicalDatabase(path, 113);
    let before: ReturnType<typeof rows>;
    try {
      old.sqlite
        .query(`INSERT INTO repositories
        (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, review_config_id, policy_digest, github_host, created_at, updated_at)
        VALUES (?, 'github', ?, 'acme', 'widget', 'main', 1, 1, ?, ?, 'github.com', ?, ?)`)
        .run(repositoryId, "123", reviewConfigId, policyDigest, timestamp, timestamp);
      const repositories = new Repositories(old);
      repositories.upsertReviewRequest({
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt: timestamp,
        requestEpoch: timestamp,
      });
      old.sqlite
        .query(`INSERT INTO ci_snapshots
          (id, repository_id, pull_request_number, head_sha, status, observed_at, running, review_config_id, policy_digest)
          VALUES ('v113-failed', ?, 7, ?, 'FAILED', ?, 0, ?, ?)`)
        .run(repositoryId, headSha, new Date().toISOString(), reviewConfigId, policyDigest);
      before = rows(old);
      expect(before.repositories).toMatchObject([
        { id: repositoryId, require_passed_ci: 1, review_config_id: reviewConfigId, policy_digest: policyDigest },
      ]);
      expect(before.review_requests).toMatchObject([
        {
          repository_id: repositoryId,
          pull_request_number: 7,
          head_sha: headSha,
          request_authority: "assignment",
          request_epoch: timestamp,
          cleared_at: null,
        },
      ]);
      expect(before.ci_snapshots).toMatchObject([
        {
          repository_id: repositoryId,
          pull_request_number: 7,
          head_sha: headSha,
          status: "FAILED",
          running: 0,
          review_config_id: reviewConfigId,
          policy_digest: policyDigest,
        },
      ]);
    } finally {
      old.close();
    }
    const upgraded = new ParangDatabase(path);
    try {
      expect(upgraded.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      const expectedRows = {
        ...before,
        repositories: before.repositories!.map((row) => ({
          ...row,
          managed: 1,
          management_revision: 0,
          ci_policy_revision: 0,
          ci_enforcement_generation: 0,
        })),
        ci_snapshots: before.ci_snapshots!.map((row) => ({
          ...row,
          display_ci_observed_at: null,
          display_ci_lifetime_ms: null,
          ci_evaluator_version: null,
          rollup_state: null,
          ci_policy_result: null,
          ci_activity: null,
        })),
      };
      expect(rows(upgraded)).toEqual(expectedRows);
      expect(upgraded.sqlite.query("SELECT * FROM dashboard_current_heads").all()).toEqual([]);
      const repositories = new Repositories(upgraded);
      const app = await createDashboardApp();
      const render = () => {
        const status = repositories.dashboardStatus();
        expect(status.cards).toHaveLength(1);
        app.client.drawCards(status);
        const card = app.document
          .querySelector('#board a.pr-link[href="https://github.com/acme/widget/pull/7"]')
          ?.closest(".card");
        if (!card) throw new Error("Missing migrated review request card");
        return { projected: status.cards[0]!, card };
      };
      const unconfirmed = render();
      expect(unconfirmed.projected).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      expect(unconfirmed.card.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
      expect(unconfirmed.card.querySelector(".badge")?.textContent).toBe("Review requested");
      expect(rows(upgraded)).toEqual(expectedRows);

      // Confirming the head does not establish when the legacy CI read started.
      const generation = repositories.captureDashboardHeadRead(repositoryId, 7);
      expect(repositories.commitDashboardHeadRead(repositoryId, 7, generation, headSha)).toBe(true);
      const confirmed = render();
      expect(confirmed.projected).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
      expect(confirmed.card.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
      expect(confirmed.card.querySelector(".badge")?.textContent).toBe("Review requested");
      expect(rows(upgraded)).toEqual(expectedRows);
      repositories.recordCiSnapshot(repositoryId, 7, headSha, "FAILED", undefined, false, undefined, {
        reviewConfigId,
        policyDigest,
        displayCiObservedAt: new Date().toISOString(),
        ciEvaluatorVersion: 1,
        rollupState: "FAILURE",
        ciPolicyResult: "NO_EVIDENCE",
      });
      const refreshed = render();
      expect(refreshed.projected).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive", ciStatus: "FAILED" });
      expect(refreshed.card.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
      expect(refreshed.card.querySelector(".badge")?.textContent).toBe("CI failed");
      expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("latest schema has no independent self-review comment permission", () => {
  const database = new ParangDatabase(":memory:");
  try {
    expect(database.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
      version: SCHEMA_VERSION,
    });
    expect(
      database.sqlite
        .query<{ name: string }, []>("PRAGMA table_info(repositories)")
        .all()
        .map(({ name }) => name),
    ).not.toContain("comment_on_self_review");
    expect(() => database.sqlite.query("SELECT comment_on_self_review FROM repositories").all()).toThrow();
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally {
    database.close();
  }
});

for (const failUpgrade of [false, true]) {
  test(`v97 ${failUpgrade ? "rolls back a failed upgrade of" : "drops only the permission from"} real v96 saved-false state`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-v97-comment-migration-"));
    const path = join(root, "parang.sqlite");
    const tables = [
      "review_jobs",
      "review_runs",
      "review_requests",
      "review_publication_intents",
      "action_reservations",
    ];
    const schemaObjects = (sqlite: Database) =>
      sqlite
        .query(
          "SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master WHERE name <> 'repositories' ORDER BY type, name",
        )
        .all();
    const repositoryRows = (sqlite: Database) =>
      sqlite.query<Record<string, unknown>, []>("SELECT rowid, * FROM repositories ORDER BY id").all();
    let database: ParangDatabase | undefined;
    let legacy: Database | undefined;
    try {
      legacy = new Database(path, { create: true, strict: true });
      legacy.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of migrations.filter((candidate) => candidate.version <= 96)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      legacy
        .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch,
          enabled, listed, auto_self_review, comment_on_self_review, review_config_id, policy_digest, github_host,
          require_passed_ci, required_ci_checks, use_webhook, ci_source, webhook_id, webhook_url,
          created_at, updated_at)
          VALUES (?, 'github', 'acme/v97', 'acme', 'v97', 'trunk', 0, 0, 0, 0, ?, ?, 'github.com',
            1, '["Build"]', 1, 'graphql_status_check_rollup', 42, 'https://parang.example/hook', ?, ?)`)
        .run(repositoryId, reviewConfigId, "d".repeat(64), timestamp, timestamp);
      for (const [index, authority] of ["auto_self", "assignment", "manual"].entries()) {
        const running = authority === "auto_self";
        legacy
          .query(`INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha,
            review_config_id, policy_digest, observed_description_digest, projection_digest, evidence_epoch,
            request_epoch, request_authority, state, requested_at, started_at, claim_token, heartbeat_at, lease_expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            authority,
            repositoryId,
            index + 7,
            headSha,
            baseSha,
            reviewConfigId,
            "d".repeat(64),
            "e".repeat(64),
            "f".repeat(64),
            "1".repeat(64),
            timestamp,
            authority,
            running ? "RUNNING" : "QUEUED",
            timestamp,
            running ? timestamp : null,
            running ? "v97-claim" : null,
            running ? timestamp : null,
            running ? "2999-01-01T00:00:00.000Z" : null,
          );
      }
      legacy
        .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch)
          VALUES ('v97-claim', 'auto_self', 1, 'RUNNING', ?, ?)`)
        .run(timestamp, "1".repeat(64));
      legacy
        .query(`INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at,
          source, observed_at, request_epoch, request_authority, auto_self_review_user_id, auto_self_review_host)
          VALUES (?, 7, ?, ?, 'poll', ?, ?, 'auto_self', '12345', 'github.com')`)
        .run(repositoryId, headSha, timestamp, timestamp, timestamp);
      const identity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: "1".repeat(64),
        requestEpoch: timestamp,
        reviewConfigId,
        policyDigest: "d".repeat(64),
        observedDescriptionDigest: "e".repeat(64),
        projectionDigest: "f".repeat(64),
        descriptionSnapshotKey: `${repositoryId}:7:${headSha}:${baseSha}:${"e".repeat(64)}`,
      };
      const digest = publicationIdentityDigestV2(identity);
      const actionKey = publicationActionKeyV2(identity);
      const marker = publicationMarkerV2(identity);
      const body = `admitted self review\n${marker}`;
      legacy
        .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel,
          repository_id, pull_request_number, head_sha, base_sha, verdict, evidence_epoch, request_epoch,
          review_config_id, policy_digest, observed_description_digest, projection_digest, description_snapshot_key,
          action_key, marker, body, body_digest, source_snapshot_digest, accepted_synthesis_digest,
          publisher_login, publisher_host, publisher_user_id, state, created_at, updated_at)
          VALUES ('v97-intent', 2, ?, 'review', ?, 7, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            'publisher', 'github.com', '12345', 'PENDING', ?, ?)`)
        .run(
          digest,
          repositoryId,
          headSha,
          baseSha,
          identity.evidenceEpoch,
          timestamp,
          reviewConfigId,
          identity.policyDigest,
          identity.observedDescriptionDigest,
          identity.projectionDigest,
          identity.descriptionSnapshotKey,
          actionKey,
          marker,
          body,
          publicationBodyDigestV2(body),
          "2".repeat(64),
          "3".repeat(64),
          timestamp,
          timestamp,
        );
      legacy
        .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id,
          pull_request_number, head_sha, action_key, state, created_at, updated_at)
          VALUES ('v97-action', 'v97-intent', ?, ?, 7, ?, ?, 'PENDING', ?, ?)`)
        .run(digest, repositoryId, headSha, actionKey, timestamp, timestamp);
      legacy
        .query(`UPDATE action_reservations SET state = 'RESERVED', owner_job_id = 'auto_self',
          owner_job_epoch = ?, owner_claim_token = 'v97-claim' WHERE id = 'v97-action'`)
        .run(identity.evidenceEpoch);
      legacy.exec("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = 'v97-intent'");
      legacy
        .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review',
          publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = 'v97-action'`)
        .run(timestamp);
      legacy.exec("UPDATE action_reservations SET state = 'AMBIGUOUS' WHERE id = 'v97-action'");
      if (failUpgrade)
        legacy.exec(`CREATE TRIGGER reject_v97_marker BEFORE INSERT ON schema_migrations WHEN NEW.version = 97
          BEGIN SELECT RAISE(ABORT, 'injected v97 marker failure'); END`);
      legacy.exec("COMMIT; PRAGMA foreign_keys = ON");
      const repositoriesBefore = repositoryRows(legacy);
      expect(repositoriesBefore).toMatchObject([{ comment_on_self_review: 0, auto_self_review: 0 }]);
      const rowsBefore = tables.map((table) => legacy!.query(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all());
      const objectsBefore = schemaObjects(legacy);
      const rootpageBefore = legacy.query("SELECT rootpage FROM sqlite_master WHERE name = 'repositories'").get();
      const migrationsBefore = legacy.query("SELECT * FROM schema_migrations ORDER BY version").all();
      if (failUpgrade) {
        database = new ParangDatabase(path, legacy);
        const migration = migrations.find(({ version }) => version === 97)!;
        // Fail after the actual DROP succeeds, at the migration marker write.
        expect(() =>
          database!.transaction(() => {
            database!.sqlite.exec(migration.sql);
            expect(() => database!.sqlite.query("SELECT comment_on_self_review FROM repositories").all()).toThrow();
            database!.sqlite.query("INSERT INTO schema_migrations VALUES (97, ?)").run(timestamp);
          }),
        ).toThrow("injected v97 marker failure");
        expect(repositoryRows(database.sqlite)).toEqual(repositoriesBefore);
        expect(database.sqlite.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(
          migrationsBefore,
        );
      } else {
        // This fixture isolates v97's DROP, including rootpage/schema equality.
        // Opening latest code here would also apply unrelated v98-v100 DDL.
        database = new ParangDatabase(path, legacy);
        const migration = migrations.find(({ version }) => version === 97)!;
        database.transaction(() => {
          database!.sqlite.exec(migration.sql);
          database!.sqlite.query("INSERT INTO schema_migrations VALUES (97, ?)").run(timestamp);
        });
        expect(repositoryRows(database.sqlite)).toEqual(
          repositoriesBefore.map(({ comment_on_self_review: _removed, ...row }) => row),
        );
        expect(() => database!.sqlite.query("SELECT comment_on_self_review FROM repositories").all()).toThrow();
        // Read the v97 row directly: today's repository code also reads v103's switch.
        expect(
          database.sqlite
            .query(
              "SELECT auto_self_review, enabled, listed, default_branch, review_config_id, policy_digest, github_host, require_passed_ci, required_ci_checks, use_webhook, ci_source, webhook_id, webhook_url FROM repositories WHERE id = ?",
            )
            .get(repositoryId),
        ).toEqual({
          auto_self_review: 0,
          enabled: 0,
          listed: 0,
          default_branch: "trunk",
          review_config_id: reviewConfigId,
          policy_digest: identity.policyDigest,
          github_host: "github.com",
          require_passed_ci: 1,
          required_ci_checks: JSON.stringify(["Build"]),
          use_webhook: 1,
          ci_source: "graphql_status_check_rollup",
          webhook_id: 42,
          webhook_url: "https://parang.example/hook",
        });
        expect(
          database.sqlite.query("SELECT * FROM schema_migrations WHERE version <= 96 ORDER BY version").all(),
        ).toEqual(migrationsBefore);
        expect(database.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: 97,
        });
      }
      expect(
        tables.map((table) => database!.sqlite.query(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all()),
      ).toEqual(rowsBefore);
      expect(schemaObjects(database.sqlite)).toEqual(objectsBefore);
      expect(database.sqlite.query("SELECT rootpage FROM sqlite_master WHERE name = 'repositories'").get()).toEqual(
        rootpageBefore,
      );
      expect(() =>
        database!.sqlite.exec("UPDATE review_publication_intents SET body = 'rewritten' WHERE id = 'v97-intent'"),
      ).toThrow();
      expect(() =>
        database!.sqlite.exec("UPDATE action_reservations SET owner_claim_token = 'other' WHERE id = 'v97-action'"),
      ).toThrow();
      expect(() =>
        database!.sqlite.exec(
          "UPDATE action_reservations SET state = 'RESERVED', publication_target = NULL WHERE id = 'v97-action'",
        ),
      ).toThrow();
      expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(database.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      database.close();
      database = undefined;
      legacy = undefined;
      const reopened = new Database(path, { readwrite: true, strict: true });
      try {
        expect(repositoryRows(reopened)).toEqual(
          failUpgrade
            ? repositoriesBefore
            : repositoriesBefore.map(({ comment_on_self_review: _removed, ...row }) => row),
        );
        expect(reopened.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: failUpgrade ? 96 : 97,
        });
        expect(reopened.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(reopened.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        reopened.close();
      }
    } finally {
      if (database) database.close();
      else legacy?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("v94-v96 enable existing rows without admission and preserve native jobs and schema objects", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-auto-self-migration-"));
  const path = join(root, "parang.sqlite");
  const schemaObjects = (db: Database | ParangDatabase["sqlite"]) =>
    db.query("SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger','index') ORDER BY type,name").all();
  let before: unknown[] = [];
  let jobs: unknown[] = [];
  let jobsBeforeLatest: unknown[] = [];
  try {
    const legacy = new Database(path, { create: true, strict: true });
    try {
      legacy.exec(
        "BEGIN IMMEDIATE; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const migration of migrations.filter((candidate) => candidate.version <= 93)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table=ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table=OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      for (const [id, enabled, listed] of [
        ["listed", 1, 1],
        ["disabled", 0, 1],
        ["unlisted", 0, 0],
      ] as const)
        legacy
          .query(`INSERT INTO repositories (id,provider,external_id,owner,name,default_branch,enabled,listed,created_at,updated_at)
          VALUES (?,'github',?,'acme',?,'main',?,?,?,?)`)
          .run(id, id, id, enabled, listed, timestamp, timestamp);
      for (const authority of ["assignment", "manual"] as const)
        legacy
          .query(`INSERT INTO review_jobs (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,priority,requested_at,request_authority)
          VALUES (?,'listed',?,?,?,?, 'QUEUED',0,?,?)`)
          .run(authority, authority === "manual" ? 2 : 1, headSha, baseSha, reviewConfigId, timestamp, authority);
      before = schemaObjects(legacy);
      jobs = legacy.query("SELECT * FROM review_jobs ORDER BY id").all();
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }
    // Exercise exactly the historical v94-v96 contract before later migrations
    // add checkout receipts/notices and display indexes/triggers. Do not hide
    // those additions by filtering them out of the historical object comparison.
    const migrated = new ParangDatabase(path, new Database(path, { readwrite: true, strict: true }));
    migrated.sqlite.exec("PRAGMA foreign_keys = ON");
    try {
      migrated.transaction(() => {
        for (const migration of migrations.filter(({ version }) => version >= 94 && version <= 96)) {
          migrated.sqlite.exec(migration.sql);
          migrated.sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
        }
      });
      expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: 96,
      });
      expect(migrated.sqlite.query("SELECT id, auto_self_review FROM repositories ORDER BY id").all()).toEqual([
        { id: "disabled", auto_self_review: 1 },
        { id: "listed", auto_self_review: 1 },
        { id: "unlisted", auto_self_review: 1 },
      ]);
      expect(migrated.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobs);
      expect(
        schemaObjects(migrated.sqlite).filter(
          (row) => (row as { name: string }).name !== "completed_review_snapshots_auto_coverage",
        ),
      ).toEqual(before);
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(migrated.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(() =>
        migrated.sqlite.exec("UPDATE review_jobs SET request_authority='auto_self' WHERE id='assignment'"),
      ).not.toThrow();
      expect(() =>
        migrated.sqlite.exec("UPDATE review_jobs SET request_authority='invalid' WHERE id='manual'"),
      ).toThrow();
      expect(() => migrated.sqlite.exec("UPDATE repositories SET auto_self_review=2 WHERE id='listed'")).toThrow();
      // Apply v96 scheduling and metadata writes without current-schema APIs.
      migrated.sqlite.query("UPDATE repositories SET auto_self_review = 0 WHERE id = 'listed'").run();
      expect(migrated.sqlite.query("SELECT auto_self_review FROM repositories WHERE id = 'listed'").get()).toEqual({
        auto_self_review: 0,
      });
      migrated.sqlite.query("UPDATE repositories SET default_branch = 'trunk' WHERE id = 'listed'").run();
      expect(
        migrated.sqlite.query("SELECT auto_self_review, default_branch FROM repositories WHERE id = 'listed'").get(),
      ).toEqual({ auto_self_review: 0, default_branch: "trunk" });
      expect(
        migrated.sqlite
          .query(`INSERT INTO repositories (id,provider,external_id,owner,name,default_branch,created_at,updated_at)
        VALUES ('new','github','new','acme','new','main',?,?)`)
          .run(timestamp, timestamp).changes,
      ).toBe(1);
      expect(migrated.sqlite.query("SELECT auto_self_review FROM repositories WHERE id = 'new'").get()).toEqual({
        auto_self_review: 1,
      });
      jobsBeforeLatest = migrated.sqlite.query("SELECT rowid, * FROM review_jobs ORDER BY id").all();
    } finally {
      migrated.close();
    }
    const reopened = new ParangDatabase(path);
    try {
      expect(reopened.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      expect(
        reopened.sqlite
          .query("SELECT version FROM schema_migrations WHERE version BETWEEN 94 AND 97 ORDER BY version")
          .all(),
      ).toEqual([{ version: 94 }, { version: 95 }, { version: 96 }, { version: 97 }]);
      expect(new Repositories(reopened).getRepository("listed")?.autoSelfReview).toBe(false);
      expect(reopened.sqlite.query("SELECT rowid, * FROM review_jobs ORDER BY id").all()).toEqual(jobsBeforeLatest);
      expect(reopened.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(reopened.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      reopened.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v93 lists every existing repository, keeps its automatic-review switch and frees publication from it", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v93-listed-migration-"));
  const path = join(root, "parang.sqlite");
  const trigger = (database: Database | ParangDatabase["sqlite"]) =>
    database
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'review_publication_intents_v86_native_authority'",
      )
      .get()?.sql;
  let triggerBefore: string | undefined;
  try {
    const legacy = new Database(path, { create: true, strict: true });
    try {
      legacy.exec(
        "BEGIN IMMEDIATE; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const migration of migrations.filter((candidate) => candidate.version <= 92)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      for (const [id, enabled] of [
        ["v93-on", 1],
        ["v93-off", 0],
      ] as const)
        legacy
          .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled,
            review_config_id, github_host, created_at, updated_at)
            VALUES (?, 'github', ?, 'acme', ?, 'main', ?, ?, 'github.com', ?, ?)`)
          .run(id, `acme/${id}`, id, enabled, reviewConfigId, timestamp, timestamp);
      triggerBefore = trigger(legacy);
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }
    expect(triggerBefore).toContain("AND repo.enabled = 1 AND (repo.review_config_id IS NULL");
    const migrated = new ParangDatabase(path);
    try {
      expect(migrated.sqlite.query("SELECT id, enabled, listed FROM repositories ORDER BY id").all()).toEqual([
        { id: "v93-off", enabled: 0, listed: 1 },
        { id: "v93-on", enabled: 1, listed: 1 },
      ]);
      // The trigger is recreated byte-for-byte except for the dropped repository condition.
      expect(trigger(migrated.sqlite)).toBe(triggerBefore!.replace("AND repo.enabled = 1 AND ", "AND "));
      const repositories = new Repositories(migrated);
      expect(repositories.listEnabledRepositories().map((repository) => repository.id)).toEqual(["v93-on"]);
      expect(repositories.getRepository("v93-off")).toMatchObject({ listed: true, enabled: false });
      expect(() => migrated.sqlite.exec("UPDATE repositories SET listed = 2 WHERE id = 'v93-on'")).toThrow();
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v92 preserves every v91 publisher shape and fence without backfilling account IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v92-publisher-migration-"));
  const path = join(root, "parang.sqlite");
  const tables = [
    "action_reservations",
    "review_agent_trees_v2",
    "review_independent_trees_v1",
    "review_tree_publication_intents_v2",
    "review_independent_publication_provenance_v1",
    "review_wrapup_artifacts_v1",
    "review_engine_bindings_v1",
    "review_description_snapshots",
    "review_jobs",
    "review_runs",
    "legacy_publication_publishers_v1",
    "publication_pre_post_publishers_v1",
  ];
  let before: unknown[][] = [];
  let intents: Record<string, unknown>[] = [];
  try {
    const legacy = new Database(path, { create: true, strict: true });
    try {
      legacy.exec(
        "BEGIN IMMEDIATE; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const migration of migrations.filter((candidate) => candidate.version <= 91)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      legacy
        .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch,
        github_host, created_at, updated_at) VALUES (?, 'github', 'acme/v92', 'acme', 'v92', 'main', 'github.com', ?, ?)`)
        .run(repositoryId, timestamp, timestamp);
      legacy
        .query(`INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha,
        review_config_id, state, requested_at, claim_token, evidence_epoch)
        VALUES ('v92-owner', ?, 7, ?, ?, ?, 'RUNNING', ?, 'v92-claim', ?)`)
        .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp, "f".repeat(64));
      legacy
        .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch)
        VALUES ('v92-claim', 'v92-owner', 1, 'RUNNING', ?, ?)`)
        .run(timestamp, "f".repeat(64));
      for (const [index, shape] of [
        "login",
        "attested",
        "prepost",
        "unfenced",
        "released-ci",
        "released-ci-null",
      ].entries()) {
        const identity: PublicationIntentV2Identity = {
          channel: "ci_failure",
          repositoryId,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          verdict: "APPROVED",
          evidenceEpoch: String(index + 1).repeat(64),
          reviewConfigId,
          policyDigest: "d".repeat(64),
          observedDescriptionDigest: "e".repeat(64),
          projectionDigest: "f".repeat(64),
          descriptionSnapshotKey: "historical-description",
        };
        const digest = publicationIdentityDigestV2(identity);
        const key = publicationActionKeyV2(identity);
        const marker = publicationMarkerV2(identity);
        const body = `historical ${shape}\n${marker}`;
        const bodyDigest = publicationBodyDigestV2(body);
        legacy
          .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel,
          repository_id, pull_request_number, head_sha, base_sha, verdict, evidence_epoch, review_config_id,
          policy_digest, observed_description_digest, projection_digest, description_snapshot_key, action_key,
          marker, body, body_digest, publisher_login, publisher_host, state, created_at, updated_at)
          VALUES (?, 2, ?, 'ci_failure', ?, 7, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`)
          .run(
            shape,
            digest,
            repositoryId,
            headSha,
            baseSha,
            identity.evidenceEpoch,
            reviewConfigId,
            identity.policyDigest,
            identity.observedDescriptionDigest,
            identity.projectionDigest,
            identity.descriptionSnapshotKey,
            key,
            marker,
            body,
            bodyDigest,
            shape === "login" ? "Legacy_Owner[bot]" : shape === "released-ci" ? "LegacyOwner" : null,
            shape === "login" || shape === "released-ci" ? "github.com" : null,
            timestamp,
            timestamp,
          );
        legacy
          .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id,
          pull_request_number, head_sha, action_key, state, owner_job_id, owner_job_epoch, owner_claim_token,
          created_at, updated_at) VALUES (?, ?, ?, ?, 7, ?, ?, 'RESERVED', 'v92-owner', ?, 'v92-claim', ?, ?)`)
          .run(shape, shape, digest, repositoryId, headSha, key, "f".repeat(64), timestamp, timestamp);
        if (shape === "prepost")
          legacy
            .query(`INSERT INTO publication_pre_post_publishers_v1
          (receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest, marker,
            publisher_login, publisher_host, reason, evidence, created_at)
          VALUES ('prepost-v1', ?, ?, ?, ?, ?, ?, ?, 'publisher', 'github.com',
            'runtime_pre_post_binding', 'authenticated_publisher_exact_unfenced_intent', ?)`)
            .run(shape, shape, repositoryId, digest, key, bodyDigest, marker, timestamp);
        if (shape !== "unfenced" && shape !== "released-ci" && shape !== "released-ci-null")
          legacy
            .query(`UPDATE action_reservations SET state = 'POST_FENCED',
          publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?`)
            .run(timestamp, shape);
        if (shape === "attested")
          legacy
            .query(`INSERT INTO legacy_publication_publishers_v1
          (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
            marker, publication_target, publication_protocol, publisher_login, publisher_host, operator,
            reason, evidence_reference, created_at) VALUES ('legacy-v1', ?, ?, ?, ?, ?, ?, ?,
            'formal_review', 'github_review_v1', 'publisher', 'github.com', 'operator', 'retained', 'audit://v1', ?)`)
            .run(shape, shape, repositoryId, digest, key, bodyDigest, marker, timestamp);
        if (shape === "released-ci" || shape === "released-ci-null") {
          legacy
            .query("UPDATE action_reservations SET state = 'RELEASED', released_at = ? WHERE id = ?")
            .run(timestamp, shape);
          legacy
            .query("UPDATE review_publication_intents SET state = 'RELEASED', released_at = ? WHERE id = ?")
            .run(timestamp, shape);
        }
      }
      for (let index = 0; index < 205; index++) {
        const id = `000-page-${String(index).padStart(3, "0")}`;
        const identity: PublicationIntentV2Identity = {
          channel: "ci_failure",
          repositoryId,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          verdict: "APPROVED",
          evidenceEpoch: (index + 1000).toString(16).padStart(64, "0"),
          reviewConfigId,
          policyDigest: "d".repeat(64),
          observedDescriptionDigest: "e".repeat(64),
          projectionDigest: "f".repeat(64),
          descriptionSnapshotKey: "historical-description",
        };
        const digest = publicationIdentityDigestV2(identity);
        const key = publicationActionKeyV2(identity);
        const marker = publicationMarkerV2(identity);
        const body = `pagination ${id}\n${marker}`;
        legacy
          .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel,
          repository_id, pull_request_number, head_sha, base_sha, verdict, evidence_epoch, review_config_id,
          policy_digest, observed_description_digest, projection_digest, description_snapshot_key, action_key,
          marker, body, body_digest, publisher_login, publisher_host, state, created_at, updated_at)
          VALUES (?, 2, ?, 'ci_failure', ?, 7, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`)
          .run(
            id,
            digest,
            repositoryId,
            headSha,
            baseSha,
            identity.evidenceEpoch,
            reviewConfigId,
            identity.policyDigest,
            identity.observedDescriptionDigest,
            identity.projectionDigest,
            identity.descriptionSnapshotKey,
            key,
            marker,
            body,
            publicationBodyDigestV2(body),
            index === 0 ? "publisher" : null,
            index === 0 ? "github.com" : null,
            timestamp,
            timestamp,
          );
        legacy
          .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest,
          repository_id, pull_request_number, head_sha, action_key, state, owner_job_id, owner_job_epoch,
          owner_claim_token, created_at, updated_at) VALUES (?, ?, ?, ?, 7, ?, ?, 'RESERVED',
          'v92-owner', ?, 'v92-claim', ?, ?)`)
          .run(id, id, digest, repositoryId, headSha, key, "f".repeat(64), timestamp, timestamp);
        legacy
          .query(`UPDATE action_reservations SET state = 'POST_FENCED',
          publication_target = 'formal_review', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?`)
          .run(timestamp, id);
      }
      const independentTreeId = "v92-independent-tree";
      const independentBindingId = "v92-independent-binding";
      const independentAuthorityDigest = "1".repeat(64);
      const independentSourceSnapshot = "2".repeat(64);
      const independentSynthesisDigest = "3".repeat(64);
      const independentEngineDigest = "4".repeat(64);
      const independentIdentity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId,
        pullRequestNumber: 8,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: "5".repeat(64),
        requestEpoch: timestamp,
        reviewConfigId,
        policyDigest: "6".repeat(64),
        observedDescriptionDigest: "7".repeat(64),
        projectionDigest: "8".repeat(64),
        descriptionSnapshotKey: `${repositoryId}:8:${headSha}:${baseSha}:${"7".repeat(64)}`,
      };
      const independentIdentityDigest = publicationIdentityDigestV2(independentIdentity);
      const independentActionKey = publicationActionKeyV2(independentIdentity);
      const independentMarker = publicationMarkerV2(independentIdentity);
      const independentBody = `legacy independent synthesis\n${independentMarker}`;
      const independentBodyDigest = publicationBodyDigestV2(independentBody);
      const descriptionIdentityJson = canonicalizeJson({
        observedDescriptionDigest: independentIdentity.observedDescriptionDigest,
        projectionDigest: independentIdentity.projectionDigest,
        descriptionSnapshotKey: independentIdentity.descriptionSnapshotKey,
      });
      legacy
        .query("INSERT INTO review_engine_bindings_v1 (digest, binding_json, created_at) VALUES (?, '{}', ?)")
        .run(independentEngineDigest, timestamp);
      legacy
        .query(`INSERT INTO review_agent_trees_v2
          (id, authority_digest, repository_id, pull_request_number, head_sha, base_sha, preset_id,
            review_config_id, policy_digest, snapshot_digest, state, engine_digest, created_at, updated_at)
          VALUES (?, ?, ?, 8, ?, ?, 'review-luna', ?, ?, ?, 'ADMITTED', ?, ?, ?)`)
        .run(
          independentTreeId,
          independentAuthorityDigest,
          repositoryId,
          headSha,
          baseSha,
          reviewConfigId,
          independentIdentity.policyDigest,
          independentSourceSnapshot,
          independentEngineDigest,
          timestamp,
          timestamp,
        );
      legacy
        .query(
          "INSERT INTO review_independent_trees_v1 (tree_id, state, created_at, updated_at) VALUES (?, 'PUBLICATION_READY', ?, ?)",
        )
        .run(independentTreeId, timestamp, timestamp);
      legacy
        .query(`INSERT INTO review_tree_publication_intents_v2
          (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch,
            request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'PENDING', ?, ?)`)
        .run(
          independentBindingId,
          independentTreeId,
          independentAuthorityDigest,
          independentSourceSnapshot,
          independentSynthesisDigest,
          independentIdentity.evidenceEpoch,
          timestamp,
          descriptionIdentityJson,
          independentActionKey,
          timestamp,
          timestamp,
        );
      legacy
        .query(`UPDATE review_agent_trees_v2
          SET state = 'FINALIZING', master_session_id = 'v92-session', state_path = '/v92/state',
            accepted_synthesis_digest = ?, publication_intent_id = ?, updated_at = ? WHERE id = ?`)
        .run(independentSynthesisDigest, independentBindingId, timestamp, independentTreeId);
      legacy
        .query(`INSERT INTO review_publication_intents
          (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
            verdict, evidence_epoch, request_epoch, review_config_id, policy_digest, observed_description_digest,
            projection_digest, description_snapshot_key, publisher_login, publisher_host, action_key, marker,
            body, body_digest, source_tree_id, source_snapshot_digest, accepted_synthesis_digest, state,
            created_at, updated_at)
          VALUES ('independent-intent', 2, ?, 'review', ?, 8, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?,
            NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
        .run(
          independentIdentityDigest,
          repositoryId,
          headSha,
          baseSha,
          independentIdentity.evidenceEpoch,
          timestamp,
          reviewConfigId,
          independentIdentity.policyDigest,
          independentIdentity.observedDescriptionDigest,
          independentIdentity.projectionDigest,
          independentIdentity.descriptionSnapshotKey,
          independentActionKey,
          independentMarker,
          independentBody,
          independentBodyDigest,
          independentTreeId,
          independentSourceSnapshot,
          independentSynthesisDigest,
          timestamp,
          timestamp,
        );
      legacy
        .query(`INSERT INTO action_reservations
          (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key,
            state, created_at, updated_at)
          VALUES ('independent-action', 'independent-intent', ?, ?, 8, ?, ?, 'PENDING', ?, ?)`)
        .run(independentIdentityDigest, repositoryId, headSha, independentActionKey, timestamp, timestamp);
      legacy
        .query(`INSERT INTO review_independent_publication_provenance_v1
          (publication_intent_id, publication_identity_digest, source_tree_id, source_snapshot_digest,
            engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest,
            accepted_adjudication_digest, final_evidence_digest, accepted_synthesis_digest, provenance_json, created_at)
          VALUES ('independent-intent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`)
        .run(
          independentIdentityDigest,
          independentTreeId,
          independentSourceSnapshot,
          independentEngineDigest,
          "9".repeat(64),
          "a".repeat(64),
          "b".repeat(64),
          "c".repeat(64),
          "d".repeat(64),
          independentSynthesisDigest,
          timestamp,
        );
      legacy
        .query(`INSERT INTO review_wrapup_artifacts_v1
          (artifact_digest, tree_id, phase, attempt, attempt_id, input_set_digest, canonical_json, created_at)
          VALUES (?, ?, 'NORMALIZE', 1, 'v92-normalize', ?, ?, ?)`)
        .run(
          independentSynthesisDigest,
          independentTreeId,
          "1".repeat(64),
          canonicalizeJson({
            rawEvidenceDigest: "9".repeat(64),
            receiptLedgerDigest: "a".repeat(64),
            laneSetDigest: "b".repeat(64),
            summaryDigest: "c".repeat(64),
            finalEvidenceDigest: "d".repeat(64),
          }),
          timestamp,
        );
      legacy
        .query(`INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha,
          review_config_id, state, requested_at, claim_token, evidence_epoch, request_epoch, lease_expires_at,
          policy_digest, observed_description_digest, projection_digest, request_authority)
          VALUES ('v92-independent-owner', ?, 8, ?, ?, ?, 'RUNNING', ?, 'v92-independent-claim', ?, ?, ?, ?, ?, ?, 'manual')`)
        .run(
          repositoryId,
          headSha,
          baseSha,
          reviewConfigId,
          timestamp,
          independentIdentity.evidenceEpoch,
          timestamp,
          new Date(Date.now() + 600_000).toISOString(),
          independentIdentity.policyDigest,
          independentIdentity.observedDescriptionDigest,
          independentIdentity.projectionDigest,
        );
      legacy
        .query(`INSERT INTO review_description_snapshots
          (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest,
            projection_digest, projection_json, observed_at)
          VALUES (?, 8, ?, ?, ?, ?, '{}', ?)`)
        .run(
          repositoryId,
          headSha,
          baseSha,
          independentIdentity.observedDescriptionDigest,
          independentIdentity.projectionDigest,
          timestamp,
        );
      const nativeIdentity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: "f".repeat(64),
        reviewConfigId,
        policyDigest: "d".repeat(64),
        observedDescriptionDigest: "e".repeat(64),
        projectionDigest: "f".repeat(64),
        descriptionSnapshotKey: `${repositoryId}:7:${headSha}:${baseSha}:${"e".repeat(64)}`,
      };
      const nativeActionKey = publicationActionKeyV2(nativeIdentity);
      const nativeMarker = publicationMarkerV2(nativeIdentity);
      const nativeBody = `legacy released native synthesis\n${nativeMarker}`;
      const nativeBodyDigest = publicationBodyDigestV2(nativeBody);
      const nativeSourceSnapshot = "2".repeat(64);
      const nativeAcceptedSynthesis = "3".repeat(64);
      const nativeLeaseExpiresAt = new Date(Date.now() + 600_000).toISOString();
      legacy
        .query(`UPDATE review_jobs SET lease_expires_at = ?, policy_digest = ?, observed_description_digest = ?,
          projection_digest = ?, request_authority = 'manual' WHERE id = 'v92-owner'`)
        .run(
          nativeLeaseExpiresAt,
          nativeIdentity.policyDigest,
          nativeIdentity.observedDescriptionDigest,
          nativeIdentity.projectionDigest,
        );
      legacy
        .query(`INSERT INTO review_description_snapshots
          (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest,
            projection_digest, projection_json, observed_at)
          VALUES (?, 7, ?, ?, ?, ?, '{}', ?)`)
        .run(
          repositoryId,
          headSha,
          baseSha,
          nativeIdentity.observedDescriptionDigest,
          nativeIdentity.projectionDigest,
          timestamp,
        );
      legacy
        .query(`INSERT INTO review_publication_intents
          (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
            verdict, evidence_epoch, request_epoch, ci_fingerprint, review_config_id, policy_digest,
            observed_description_digest, projection_digest, description_snapshot_key, publisher_login,
            publisher_host, action_key, marker, body, body_digest, source_snapshot_digest,
            accepted_synthesis_digest, state, released_at, created_at, updated_at)
          VALUES ('native-released-intent', 2, ?, 'review', ?, 7, ?, ?, 'APPROVED', ?, NULL, NULL, ?, ?, ?, ?, ?,
            NULL, NULL, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?, ?)`)
        .run(
          publicationIdentityDigestV2(nativeIdentity),
          repositoryId,
          headSha,
          baseSha,
          nativeIdentity.evidenceEpoch,
          reviewConfigId,
          nativeIdentity.policyDigest,
          nativeIdentity.observedDescriptionDigest,
          nativeIdentity.projectionDigest,
          nativeIdentity.descriptionSnapshotKey,
          nativeActionKey,
          nativeMarker,
          nativeBody,
          nativeBodyDigest,
          nativeSourceSnapshot,
          nativeAcceptedSynthesis,
          timestamp,
          timestamp,
        );
      legacy
        .query(`INSERT INTO action_reservations
          (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key,
            state, created_at, updated_at)
          VALUES ('native-released-action', 'native-released-intent', ?, ?, 7, ?, ?, 'PENDING', ?, ?) `)
        .run(publicationIdentityDigestV2(nativeIdentity), repositoryId, headSha, nativeActionKey, timestamp, timestamp);
      legacy
        .query(`UPDATE action_reservations
          SET owner_job_id = 'v92-owner', owner_job_epoch = ?, owner_claim_token = 'v92-claim'
          WHERE id = 'native-released-action'`)
        .run(nativeIdentity.evidenceEpoch);
      const fencedIdentity: PublicationIntentV2Identity = { ...nativeIdentity, verdict: "CHANGES_REQUESTED" };
      const fencedBody = `legacy fenced native synthesis\n${publicationMarkerV2(fencedIdentity)}`;
      legacy
        .query(`INSERT INTO review_publication_intents
        (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
          verdict, evidence_epoch, review_config_id, policy_digest, observed_description_digest, projection_digest,
          description_snapshot_key, action_key, marker, body, body_digest, source_snapshot_digest,
          accepted_synthesis_digest, state, created_at, updated_at)
        VALUES ('native-fenced-intent', 2, ?, 'review', ?, 7, ?, ?, 'CHANGES_REQUESTED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
        .run(
          publicationIdentityDigestV2(fencedIdentity),
          repositoryId,
          headSha,
          baseSha,
          fencedIdentity.evidenceEpoch,
          reviewConfigId,
          fencedIdentity.policyDigest,
          fencedIdentity.observedDescriptionDigest,
          fencedIdentity.projectionDigest,
          fencedIdentity.descriptionSnapshotKey,
          publicationActionKeyV2(fencedIdentity),
          publicationMarkerV2(fencedIdentity),
          fencedBody,
          publicationBodyDigestV2(fencedBody),
          nativeSourceSnapshot,
          nativeAcceptedSynthesis,
          timestamp,
          timestamp,
        );
      legacy
        .query(`INSERT INTO action_reservations
        (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state, created_at, updated_at)
        VALUES ('native-fenced-action', 'native-fenced-intent', ?, ?, 7, ?, ?, 'PENDING', ?, ?)`)
        .run(
          publicationIdentityDigestV2(fencedIdentity),
          repositoryId,
          headSha,
          publicationActionKeyV2(fencedIdentity),
          timestamp,
          timestamp,
        );
      legacy
        .query(`UPDATE action_reservations SET owner_job_id = 'v92-owner', owner_job_epoch = ?, owner_claim_token = 'v92-claim'
        WHERE id = 'native-fenced-action'`)
        .run(fencedIdentity.evidenceEpoch);
      legacy.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = 'native-fenced-action'").run();
      legacy
        .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review',
        publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = 'native-fenced-action'`)
        .run(timestamp);
      legacy
        .query(
          "UPDATE review_publication_intents SET state = 'RELEASED', released_at = ? WHERE id = 'native-fenced-intent'",
        )
        .run(timestamp);
      legacy
        .query(
          "UPDATE action_reservations SET state = 'RELEASED', released_at = ?, updated_at = ? WHERE id = 'native-released-action'",
        )
        .run(timestamp, timestamp);
      legacy
        .query(
          "UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ? WHERE id = 'native-released-intent'",
        )
        .run(timestamp, timestamp);
      before = tables.map((table) => legacy.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
      intents = legacy.query<Record<string, unknown>, []>("SELECT * FROM review_publication_intents ORDER BY id").all();
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      expect(tables.map((table) => migrated.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all())).toEqual(
        before.map((rows, index) =>
          tables[index] === "review_runs"
            ? rows.map((row) => ({ ...(row as Record<string, unknown>), environment_id: "local" }))
            : rows,
        ),
      );
      const after = migrated.sqlite
        .query<Record<string, unknown>, []>("SELECT * FROM review_publication_intents ORDER BY id")
        .all();
      expect(
        after.map(({ publisher_user_id, ...row }) => {
          expect(publisher_user_id).toBeNull();
          return row;
        }),
      ).toEqual(intents);
      expect(migrated.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toEqual([]);
      const repositories = new Repositories(migrated);
      const releasedCiIdentity: PublicationIntentV2Identity = {
        channel: "ci_failure",
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: "5".repeat(64),
        reviewConfigId,
        policyDigest: "d".repeat(64),
        observedDescriptionDigest: "e".repeat(64),
        projectionDigest: "f".repeat(64),
        descriptionSnapshotKey: "historical-description",
      };
      const releasedCiBefore = migrated.sqlite
        .query(`SELECT i.*, a.state AS action_state, a.released_at AS action_released_at
          FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
          WHERE i.id = 'released-ci'`)
        .get();
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...releasedCiIdentity,
          body: `historical released-ci\n${publicationMarkerV2(releasedCiIdentity)}`,
          publisherUserId: "12345",
          publisherLogin: "LegacyOwner",
          publisherHost: "github.com",
        }),
      ).toThrow();
      expect(
        migrated.sqlite
          .query(`SELECT i.*, a.state AS action_state, a.released_at AS action_released_at
            FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
            WHERE i.id = 'released-ci'`)
          .get(),
      ).toEqual(releasedCiBefore);
      expect(() =>
        migrated.sqlite
          .query("UPDATE review_publication_intents SET publisher_user_id = '12345' WHERE id = 'released-ci'")
          .run(),
      ).toThrow();
      expect(
        migrated.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1 WHERE intent_id = 'released-ci'").all(),
      ).toEqual([]);
      const releasedNullIdentity = { ...releasedCiIdentity, evidenceEpoch: "6".repeat(64) };
      const releasedNullBefore = migrated.sqlite
        .query(`SELECT i.*, a.state AS action_state, a.released_at AS action_released_at
        FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
        WHERE i.id = 'released-ci-null'`)
        .get();
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...releasedNullIdentity,
          body: `historical released-ci-null\n${publicationMarkerV2(releasedNullIdentity)}`,
          publisherUserId: "12345",
          publisherLogin: "FreshOwner",
          publisherHost: "github.com",
        }),
      ).toThrow();
      expect(
        migrated.sqlite
          .query(`SELECT i.*, a.state AS action_state, a.released_at AS action_released_at
        FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
        WHERE i.id = 'released-ci-null'`)
          .get(),
      ).toEqual(releasedNullBefore);
      expect(
        migrated.sqlite
          .query("SELECT * FROM publication_pre_post_publishers_v1 WHERE intent_id = 'released-ci-null'")
          .all(),
      ).toEqual([]);
      const candidates = repositories.listLegacyPublicationPublisherAttestationCandidatesV2(100, "000-page-204");
      expect(candidates.map((row) => row.intentId).sort()).toEqual(["attested", "login", "prepost"]);
      const legacyLogin = candidates.find((candidate) => candidate.intentId === "login");
      if (!legacyLogin?.publisherLogin || !legacyLogin.postFencedAt)
        throw new Error("expected mixed-case legacy publisher candidate");
      expect(legacyLogin.publisherLogin).toBe("Legacy_Owner[bot]");
      const publisherUserId = "900719925474099312345";
      const attestationRequest = {
        intentId: legacyLogin.intentId,
        actionId: legacyLogin.actionId,
        identityDigest: legacyLogin.identityDigest,
        actionKey: legacyLogin.actionKey,
        bodyDigest: legacyLogin.bodyDigest,
        publicationTarget: legacyLogin.publicationTarget,
        publicationProtocol: legacyLogin.publicationProtocol,
        marker: legacyLogin.marker,
        postFencedAt: legacyLogin.postFencedAt,
        publisherUserId,
        publisherLogin: legacyLogin.publisherLogin,
        publisherHost: legacyLogin.repositoryHost,
        operator: "operator",
        reason: "Verified historical account identity",
        evidenceReference: "audit://v92/mixed-case-publisher",
        requestReceiptId: "v2-mixed-case-publisher",
      };
      for (const publisherLogin of [
        "Legacy_Owner[Bot]",
        "Legacy_Owner[bot]/path",
        "Legacy_Owner",
        "legacy_owner[bot]",
      ]) {
        expect(() =>
          repositories.attestLegacyPublicationPublisherV2({ ...attestationRequest, publisherLogin }),
        ).toThrow();
      }
      expect(() =>
        repositories.attestLegacyPublicationPublisherV2({ ...attestationRequest, publisherHost: "ghe.example" }),
      ).toThrow();
      expect(() =>
        repositories.attestLegacyPublicationPublisherV2({
          ...attestationRequest,
          postFencedAt: "2000-01-01T00:00:00.000Z",
        }),
      ).toThrow();
      expect(migrated.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toEqual([]);
      const attestation = repositories.attestLegacyPublicationPublisherV2(attestationRequest);
      expect(attestation.publisherLogin).toBe("Legacy_Owner[bot]");
      expect(
        migrated.sqlite.query("SELECT publisher_user_id FROM review_publication_intents WHERE id = 'login'").get(),
      ).toEqual({ publisher_user_id: null });
      expect(
        repositories.markPublicationPostAmbiguousV2(legacyLogin.intentId, legacyLogin.actionId, "formal_review"),
      ).toBeTrue();
      migrated.sqlite
        .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", legacyLogin.actionId);
      expect(
        repositories.claimPublicationReconciliationWork(20).find((work) => work.intentId === "login"),
      ).toMatchObject({
        publisherUserId,
        publisherLogin: "Legacy_Owner[bot]",
        publisherHost: "github.com",
        publisherAttestationReceiptId: "v2-mixed-case-publisher",
      });
      // A migrated tree-sourced intent is never reused: the native path refuses
      // its identity, and the intent cannot be reserved.
      const treeSourcedIdentity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId,
        pullRequestNumber: 8,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: "5".repeat(64),
        requestEpoch: timestamp,
        reviewConfigId,
        policyDigest: "6".repeat(64),
        observedDescriptionDigest: "7".repeat(64),
        projectionDigest: "8".repeat(64),
        descriptionSnapshotKey: `${repositoryId}:8:${headSha}:${baseSha}:${"7".repeat(64)}`,
      };
      const treeSourcedBody = `new attempt body\n${publicationMarkerV2(treeSourcedIdentity)}`;
      const treeSourcedRow = () =>
        migrated.sqlite
          .query(`SELECT i.*, a.state AS action_state, a.owner_job_id, a.owner_claim_token
            FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
            WHERE i.id = 'independent-intent'`)
          .get();
      const treeSourcedBefore = treeSourcedRow();
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...treeSourcedIdentity,
          body: treeSourcedBody,
          publisherUserId: "12345",
          publisherLogin: "Fresh_Owner[bot]",
          publisherHost: "github.com",
          nativeAuthority: {
            jobId: "v92-independent-owner",
            jobClaimToken: "v92-independent-claim",
            sourceSnapshotDigest: "2".repeat(64),
            acceptedSynthesisDigest: "3".repeat(64),
            bodyDigest: publicationBodyDigestV2(treeSourcedBody),
          },
        }),
      ).toThrow(PublicationIdentityConflictError);
      expect(
        repositories.reservePublicationIntentV2("independent-intent", "independent-action", {
          jobId: "v92-independent-owner",
          jobEpoch: treeSourcedIdentity.evidenceEpoch,
          jobClaimToken: "v92-independent-claim",
        }),
      ).toBeNull();
      expect(treeSourcedRow()).toEqual(treeSourcedBefore);
      expect(
        migrated.sqlite
          .query("SELECT * FROM publication_pre_post_publishers_v1 WHERE intent_id = 'independent-intent'")
          .all(),
      ).toEqual([]);
      const nativeIdentity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: "f".repeat(64),
        reviewConfigId,
        policyDigest: "d".repeat(64),
        observedDescriptionDigest: "e".repeat(64),
        projectionDigest: "f".repeat(64),
        descriptionSnapshotKey: `${repositoryId}:7:${headSha}:${baseSha}:${"e".repeat(64)}`,
      };
      const nativePublisher = { jobId: "v92-owner", jobClaimToken: "v92-claim" };
      const nativeActionKey = publicationActionKeyV2(nativeIdentity);
      const nativeMarker = publicationMarkerV2(nativeIdentity);
      const nativeBody = `legacy released native synthesis\n${nativeMarker}`;
      const nativeBodyDigest = publicationBodyDigestV2(nativeBody);
      expect(repositories.readSealedNativePublicationV2({ ...nativeIdentity, ...nativePublisher })).toMatchObject({
        verdict: "APPROVED",
        body: nativeBody,
        sourceSnapshotDigest: "2".repeat(64),
        acceptedSynthesisDigest: "3".repeat(64),
      });
      const nativeAuthority = {
        ...nativePublisher,
        sourceSnapshotDigest: "2".repeat(64),
        acceptedSynthesisDigest: "3".repeat(64),
        bodyDigest: nativeBodyDigest,
      };
      const snapshotNative = (id: string) => ({
        intent: migrated.sqlite.query("SELECT * FROM review_publication_intents WHERE id = ?").get(id),
        action: migrated.sqlite.query("SELECT * FROM action_reservations WHERE publication_intent_id = ?").get(id),
        receipts: migrated.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1 WHERE intent_id = ?").all(id),
      });
      const retryNative = (authority: typeof nativeAuthority) =>
        repositories.materializePublicationIntentV2({
          ...nativeIdentity,
          body: nativeBody,
          publisherUserId: "67890",
          publisherLogin: "LegacyOwner",
          publisherHost: "github.com",
          sourceSnapshotDigest: authority.sourceSnapshotDigest,
          acceptedSynthesisDigest: authority.acceptedSynthesisDigest,
          nativeAuthority: authority,
        });
      expect(() =>
        migrated.transaction(() => {
          migrated.sqlite
            .query("UPDATE review_jobs SET claim_token = 'successor-without-run' WHERE id = 'v92-owner'")
            .run();
          const beforeTransfer = snapshotNative("native-released-intent");
          expect(() => retryNative({ ...nativeAuthority, jobClaimToken: "successor-without-run" })).toThrow(
            "native publication requires exact durable owner",
          );
          expect(snapshotNative("native-released-intent")).toEqual(beforeTransfer);
          expect(beforeTransfer.receipts).toEqual([]);
          throw new Error("restore transfer fixture");
        }),
      ).toThrow("restore transfer fixture");

      expect(() =>
        migrated.transaction(() => {
          migrated.sqlite
            .query(
              "UPDATE review_publication_intents SET state = 'PENDING', released_at = NULL WHERE id = 'native-released-intent'",
            )
            .run();
          const beforeMismatch = snapshotNative("native-released-intent");
          expect(() => retryNative(nativeAuthority)).toThrow();
          expect(snapshotNative("native-released-intent")).toEqual(beforeMismatch);
          expect(beforeMismatch.receipts).toEqual([]);
          throw new Error("restore mismatch fixture");
        }),
      ).toThrow("restore mismatch fixture");

      const fencedIdentity: PublicationIntentV2Identity = { ...nativeIdentity, verdict: "CHANGES_REQUESTED" };
      const fencedBody = `legacy fenced native synthesis\n${publicationMarkerV2(fencedIdentity)}`;
      const beforeFence = snapshotNative("native-fenced-intent");
      expect(() =>
        repositories.materializePublicationIntentV2({
          ...fencedIdentity,
          body: fencedBody,
          publisherUserId: "67890",
          publisherLogin: "LegacyOwner",
          publisherHost: "github.com",
          sourceSnapshotDigest: nativeAuthority.sourceSnapshotDigest,
          acceptedSynthesisDigest: nativeAuthority.acceptedSynthesisDigest,
          nativeAuthority: { ...nativeAuthority, bodyDigest: publicationBodyDigestV2(fencedBody) },
        }),
      ).toThrow();
      expect(snapshotNative("native-fenced-intent")).toEqual(beforeFence);
      expect(beforeFence.receipts).toEqual([]);
      const nativeReused = repositories.materializePublicationIntentV2({
        ...nativeIdentity,
        body: nativeBody,
        publisherUserId: "67890",
        publisherLogin: "LegacyOwner",
        publisherHost: "github.com",
        sourceSnapshotDigest: nativeAuthority.sourceSnapshotDigest,
        acceptedSynthesisDigest: nativeAuthority.acceptedSynthesisDigest,
        nativeAuthority,
      });
      expect(nativeReused).toMatchObject({
        intentId: "native-released-intent",
        actionId: "native-released-action",
      });
      expect(repositories.readSealedNativePublicationV2({ ...nativeIdentity, ...nativePublisher })).toMatchObject({
        verdict: "APPROVED",
        body: nativeBody,
        sourceSnapshotDigest: "2".repeat(64),
        acceptedSynthesisDigest: "3".repeat(64),
      });
      expect(
        migrated.sqlite
          .query(`SELECT i.publisher_user_id, i.publisher_login, i.publisher_host, i.state, i.released_at,
            a.state AS action_state, a.publication_target, a.publication_protocol, a.post_fenced_at, a.released_at AS action_released_at
            FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
            WHERE i.id = 'native-released-intent'`)
          .get(),
      ).toEqual({
        publisher_user_id: "67890",
        publisher_login: null,
        publisher_host: null,
        state: "PENDING",
        released_at: null,
        action_state: "PENDING",
        publication_target: null,
        publication_protocol: null,
        post_fenced_at: null,
        action_released_at: null,
      });
      expect(
        migrated.sqlite
          .query(
            "SELECT publisher_login, publisher_host, reason, evidence FROM publication_pre_post_publishers_v1 WHERE intent_id = 'native-released-intent'",
          )
          .get(),
      ).toEqual({
        publisher_login: "legacyowner",
        publisher_host: "github.com",
        reason: "runtime_pre_post_binding",
        evidence: "authenticated_publisher_exact_unfenced_intent",
      });
      const nativeReservation = repositories.reservePublicationIntentV2(nativeReused.intentId, nativeReused.actionId, {
        jobId: nativePublisher.jobId,
        jobEpoch: nativeIdentity.evidenceEpoch,
        jobClaimToken: nativePublisher.jobClaimToken,
      });
      if (!nativeReservation) throw new Error("expected migrated native retry reservation");
      expect(
        repositories.fencePublicationV2({
          intentId: nativeReused.intentId,
          actionId: nativeReused.actionId,
          identityDigest: nativeReused.identityDigest,
          actionKey: nativeActionKey,
          bodyDigest: nativeBodyDigest,
          publisherUserId: "67890",
          publisherHost: "github.com",
          claimToken: nativeReservation.claimToken,
          target: "formal_review",
        }),
      ).toBeFalse(); // The same head still has an unresolved legacy publication.
      const first = repositories.listLegacyPublicationPublisherAttestationCandidatesV2()[0]!;
      repositories.attestLegacyPublicationPublisherV2({
        intentId: first.intentId,
        actionId: first.actionId,
        identityDigest: first.identityDigest,
        actionKey: first.actionKey,
        bodyDigest: first.bodyDigest,
        publicationTarget: first.publicationTarget,
        publicationProtocol: first.publicationProtocol,
        marker: first.marker,
        postFencedAt: first.postFencedAt,
        publisherUserId: "12345",
        publisherLogin: "publisher",
        publisherHost: "github.com",
        operator: "operator",
        reason: "verified",
        evidenceReference: "audit://pagination",
        requestReceiptId: "pagination-receipt",
      });
      const api = createRepositoryHostBindingCliApi({ providers: {}, repositories: [] } as never, repositories);
      const invoke = async (args: string[]) => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        const code = await runCli(args, {
          repositories: api,
          io: {
            writeStdout: (value) => stdout.push(value),
            writeStderr: (value) => stderr.push(value),
          },
        });
        return { code, stdout, stderr };
      };
      const firstPage = await invoke(["repo", "recovery-list"]);
      expect(firstPage.code).toBe(0);
      const page1 = JSON.parse(firstPage.stdout[0]!);
      expect(page1.candidates).toHaveLength(100);
      expect(page1.candidates[0].publisherAttestationReceiptId).toBe("pagination-receipt");
      expect(page1.candidates[1].publisherLogin).toBeNull();
      expect(page1.nextCursor).toBeTruthy();
      const anchor = page1.candidates[99].actionId;
      migrated.sqlite
        .query("UPDATE action_reservations SET state = 'CONFIRMED', confirmed_at = ? WHERE id = ?")
        .run(timestamp, anchor);
      const seen = page1.candidates.map((candidate: { actionId: string }) => candidate.actionId);
      let cursor = page1.nextCursor as string | null;
      while (cursor !== null) {
        const response = await invoke(["repo", "recovery-list", "--cursor", cursor]);
        expect(response.code).toBe(0);
        const page = JSON.parse(response.stdout[0]!);
        expect(page.candidates.length).toBeLessThanOrEqual(100);
        seen.push(...page.candidates.map((candidate: { actionId: string }) => candidate.actionId));
        cursor = page.nextCursor;
      }
      expect(new Set(seen).size).toBe(seen.length);
      for (let index = 0; index < 205; index++) expect(seen).toContain(`000-page-${String(index).padStart(3, "0")}`);
      for (const args of [
        ["--cursor", ""],
        ["--cursor", "!"],
        ["--cursor", "v1.a"],
        ["--cursor", "v1.YQ=="],
        ["--cursor", "v1.YQ", "--cursor", "v1.Yg"],
        ["--unknown", "x"],
      ]) {
        const response = await invoke(["repo", "recovery-list", ...args]);
        expect(response.code).toBe(2);
        expect(response.stderr[0]).toStartWith("USAGE: ");
        const jsonResponse = await invoke(["repo", "recovery-list", ...args, "--json"]);
        expect(jsonResponse.code).toBe(2);
        expect(JSON.parse(jsonResponse.stderr[0]!).error.code).toBe("USAGE");
      }
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v85 preserves OPEN and DRAINED receipts while adding exact NOT_STARTED proof", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v85-execution-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { create: true, strict: true });
    try {
      legacy.exec(
        "BEGIN IMMEDIATE; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
      );
      for (const migration of migrations.filter((candidate) => candidate.version < 85)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      legacy
        .query(
          "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, created_at, updated_at) VALUES (?, 'github', 'acme/v85', 'acme', 'v85', 'main', ?, ?)",
        )
        .run(repositoryId, timestamp, timestamp);
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES ('old-job', ?, 7, ?, ?, ?, 'FAILED', ?)",
        )
        .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp);
      legacy
        .query(
          "INSERT INTO controller_worktree_custody_v1 (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, state, created_at, updated_at, marker_digest, claim_token, execution_protocol) VALUES ('/workspaces', 'checkout', 'old-job', ?, 7, ?, ?, 'MATERIALIZED', ?, ?, ?, 'old-claim', 1)",
        )
        .run(repositoryId, headSha, baseSha, timestamp, timestamp, "d".repeat(64));
      legacy.exec(
        "INSERT INTO controller_worktree_executions_v1 VALUES ('open', '/workspaces', 'checkout', 'old-claim', 'OPEN'), ('drained', '/workspaces', 'checkout', 'old-claim', 'DRAINED'); COMMIT",
      );
    } finally {
      legacy.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      const custody = new Repositories(migrated).controllerWorktrees;
      expect(
        migrated.sqlite.query("SELECT id, state FROM controller_worktree_executions_v1 ORDER BY id").all(),
      ).toEqual([
        { id: "drained", state: "DRAINED" },
        { id: "open", state: "OPEN" },
      ]);
      expect(custody.hasExecutionDrainProof("/workspaces", "checkout")).toBe(false);
      expect(
        custody.recordExecutionNotStarted(
          { workspaceRoot: "/workspaces", checkoutName: "checkout", claimToken: "wrong" },
          "open",
        ),
      ).toBe(false);
      expect(
        custody.recordExecutionNotStarted(
          { workspaceRoot: "/workspaces", checkoutName: "checkout", claimToken: "old-claim" },
          "open",
        ),
      ).toBe(true);
      expect(custody.hasExecutionDrainProof("/workspaces", "checkout")).toBe(true);
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v84 preserves old checkout custody without inventing execution drain proof", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v84-execution-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { create: true, strict: true });
    try {
      legacy.exec("BEGIN IMMEDIATE");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of migrations.filter((candidate) => candidate.version < 84)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      legacy
        .query(
          "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, created_at, updated_at) VALUES (?, 'github', 'acme/v84', 'acme', 'v84', 'main', ?, ?)",
        )
        .run(repositoryId, timestamp, timestamp);
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES ('old-job', ?, 7, ?, ?, ?, 'FAILED', ?)",
        )
        .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp);
      for (const state of ["MATERIALIZED", "REAPING"] as const) {
        legacy
          .query(
            "INSERT INTO controller_worktree_custody_v1 (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, state, quarantine_name, created_at, updated_at, marker_digest, claim_token) VALUES ('/workspaces', ?, 'old-job', ?, 7, ?, ?, ?, ?, ?, ?, ?, 'old-claim')",
          )
          .run(
            `old-${state}`,
            repositoryId,
            headSha,
            baseSha,
            state,
            state === "REAPING" ? ".reaping-old" : null,
            timestamp,
            timestamp,
            "d".repeat(64),
          );
      }
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      const custody = new Repositories(migrated).controllerWorktrees;
      expect(custody.hasExecutionDrainProof("/workspaces", "old-MATERIALIZED")).toBe(false);
      expect(custody.claimTerminalCleanup("/workspaces", "old-MATERIALIZED")).toBeUndefined();
      expect(custody.claimReapingCleanup("/workspaces", "old-REAPING")).toBeUndefined();
      expect(custody.listReapingCleanup("/workspaces")).toEqual([]);
      expect(
        migrated.sqlite
          .query("SELECT state, execution_protocol FROM controller_worktree_custody_v1 ORDER BY state")
          .all(),
      ).toEqual([
        { state: "MATERIALIZED", execution_protocol: 0 },
        { state: "REAPING", execution_protocol: 0 },
      ]);
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v83 preserves legacy CI evidence without attributing the current repository policy", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v83-ci-policy-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { create: true, strict: true });
    let snapshotBefore: unknown;
    try {
      legacy.exec("BEGIN IMMEDIATE");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      for (const migration of migrations.filter((candidate) => candidate.version < 83)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy
          .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, timestamp);
      }
      legacy
        .query(
          "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, review_config_id, policy_digest, created_at, updated_at) VALUES (?, 'github', 'acme/v83', 'acme', 'v83', 'main', 1, 1, ?, ?, ?, ?)",
        )
        .run(repositoryId, reviewConfigId, "f".repeat(64), timestamp, timestamp);
      legacy
        .query(
          "INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, running, authorization_fingerprint) VALUES ('legacy-ci', ?, 7, ?, 'PASSED', ?, 0, ?)",
        )
        .run(repositoryId, headSha, timestamp, "d".repeat(64));
      snapshotBefore = legacy.query("SELECT * FROM ci_snapshots WHERE id = 'legacy-ci'").get();
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      expect(migrated.sqlite.query("SELECT * FROM ci_snapshots WHERE id = 'legacy-ci'").get()).toEqual({
        ...(snapshotBefore as Record<string, unknown>),
        review_config_id: null,
        policy_digest: null,
        ci_approval_waiting: 0,
        failed_checks_json: null,
        display_ci_observed_at: null,
        display_ci_lifetime_ms: null,
        ci_evaluator_version: null,
        rollup_state: null,
        ci_policy_result: null,
        ci_activity: null,
      });
      const repositories = new Repositories(migrated);
      repositories.upsertReviewRequest({
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
      });
      expect(repositories.dashboardStatus().cards).toMatchObject([
        { kind: "REQUESTED_AWAITING_CI", ciRunning: false, headSha },
      ]);
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v102 adds a display-only CI approval flag that existing CI snapshots read as not waiting", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v102-ci-approval-migration-"));
  const path = join(root, "parang.sqlite");
  const policyDigest = "f".repeat(64);
  try {
    const legacy = new Database(path, { create: true, strict: true });
    let snapshotsBefore: unknown[] = [];
    try {
      legacy.exec("BEGIN IMMEDIATE");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      for (const migration of migrations.filter((candidate) => candidate.version <= 101)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy
          .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, timestamp);
      }
      legacy
        .query(
          "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, review_config_id, policy_digest, created_at, updated_at) VALUES (?, 'github', 'acme/v102', 'acme', 'v102', 'main', 1, 1, ?, ?, ?, ?)",
        )
        .run(repositoryId, reviewConfigId, policyDigest, timestamp, timestamp);
      const snapshot = legacy.query(
        "INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, running, authorization_fingerprint, review_config_id, policy_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      snapshot.run(
        "v101-pending",
        repositoryId,
        7,
        headSha,
        "PENDING",
        timestamp,
        0,
        "d".repeat(64),
        reviewConfigId,
        policyDigest,
      );
      snapshot.run(
        "v101-running",
        repositoryId,
        8,
        headSha,
        "PENDING",
        timestamp,
        1,
        "e".repeat(64),
        reviewConfigId,
        policyDigest,
      );
      snapshotsBefore = legacy.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      expect(migrated.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(
        snapshotsBefore.map((row) => ({
          ...(row as Record<string, unknown>),
          ci_approval_waiting: 0,
          failed_checks_json: null,
          display_ci_observed_at: null,
          display_ci_lifetime_ms: null,
          ci_evaluator_version: null,
          rollup_state: null,
          ci_policy_result: null,
          ci_activity: null,
        })),
      );
      const repositories = new Repositories(migrated);
      repositories.upsertReviewRequest({
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
      });
      const card = () => repositories.dashboardStatus().cards.find((candidate) => candidate.pullRequestNumber === 7);
      expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", tag: "REVIEW REQUESTED", ciStatus: "PENDING" });
      const headRead = repositories.captureDashboardHeadRead(repositoryId, 7);
      expect(repositories.commitDashboardHeadRead(repositoryId, 7, headRead, headSha)).toBeTrue();
      const pendingSnapshot = repositories.recordCiSnapshot(
        repositoryId,
        7,
        headSha,
        "PENDING",
        undefined,
        false,
        undefined,
        {
          reviewConfigId,
          policyDigest,
          displayCiObservedAt: new Date().toISOString(),
        },
        true,
      );
      expect(
        migrated.sqlite
          .query(
            "SELECT ci_approval_waiting, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
          )
          .get(pendingSnapshot),
      ).toEqual({
        ci_approval_waiting: 1,
        ci_evaluator_version: null,
        rollup_state: null,
        ci_policy_result: null,
        ci_activity: null,
      });
      // #403: unversioned legacy evidence has no approval-waiting display permission,
      // even when its fresh snapshot carries the display-only flag.
      expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", tag: "REVIEW REQUESTED", ciStatus: "PENDING" });
      const freshSnapshot = repositories.recordCiSnapshot(
        repositoryId,
        7,
        headSha,
        "PENDING",
        undefined,
        false,
        undefined,
        {
          reviewConfigId,
          policyDigest,
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1,
          rollupState: "PENDING",
          ciPolicyResult: "NO_EVIDENCE",
        },
        true,
      );
      expect(
        migrated.sqlite
          .query(
            "SELECT ci_approval_waiting, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
          )
          .get(freshSnapshot),
      ).toEqual({
        ci_approval_waiting: 1,
        ci_evaluator_version: 1,
        rollup_state: "PENDING",
        ci_policy_result: "NO_EVIDENCE",
        ci_activity: null,
      });
      // A fresh evaluator-v1 observation has approval-waiting display authority.
      expect(card()).toMatchObject({
        kind: "REQUESTED_AWAITING_CI",
        tag: "CI APPROVAL WAITING",
        ciEvaluatorVersion: 1,
        ciStatus: "PENDING",
      });
      expect(() =>
        migrated.sqlite.query("UPDATE ci_snapshots SET ci_approval_waiting = 2 WHERE id = 'v101-pending'").run(),
      ).toThrow();
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(migrated.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v37 reconciles duplicate live jobs with linked controller state before indexing PR liveness", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v37-live-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter((candidate) => candidate.version < 37)) {
      legacy.exec(migration.sql);
      legacy
        .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, timestamp);
    }
    legacy
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, 'acme', 'v37', 'main', 1, 1, ?, ?)",
      )
      .run(repositoryId, "acme/v37", timestamp, timestamp);
    const insertJob = (id: string, state: "QUEUED" | "RUNNING", requestedAt: string, jobBaseSha: string): void => {
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, started_at, claim_token, heartbeat_at, lease_expires_at) VALUES (?, ?, 7, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          repositoryId,
          headSha,
          jobBaseSha,
          reviewConfigId,
          state,
          requestedAt,
          state === "RUNNING" ? requestedAt : null,
          state === "RUNNING" ? `${id}-claim` : null,
          state === "RUNNING" ? requestedAt : null,
          state === "RUNNING" ? "2999-01-01T00:00:00.000Z" : null,
        );
    };
    insertJob("live-old", "RUNNING", "2026-08-21T00:00:00.000Z", baseSha);
    insertJob("live-new", "QUEUED", "2026-08-21T00:01:00.000Z", "c".repeat(40));
    legacy
      .query(
        "INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES ('old-run', 'live-old', 1, 'RUNNING', ?)",
      )
      .run(timestamp);
    legacy
      .query(
        "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES ('old-session', ?, 7, ?, ?, ?, 1, 'old-task', 'live-old', 'SYNTHESIZING', ?, ?)",
      )
      .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp, timestamp);
    legacy
      .query(
        "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, created_at, updated_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES ('old-lane', 'old-session', 1, 'A1', 1, 2, 'RUNNING', ?, ?, 'old-session-nonce', 'old-lane-nonce', ?)",
      )
      .run(timestamp, timestamp, "d".repeat(64));
    legacy.close();

    const migrated = new ParangDatabase(path);
    const oldJob = migrated.sqlite
      .query<
        { state: string; error: string | null; completion_code: string | null; claim_token: string | null },
        [string]
      >("SELECT state, error, completion_code, claim_token FROM review_jobs WHERE id = ?")
      .get("live-old");
    expect(oldJob).toEqual({
      state: "CANCELLED",
      error: "superseded_live_job",
      completion_code: "head_changed",
      claim_token: null,
    });
    expect(
      migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE id = ?").get("old-run"),
    ).toEqual({ state: "CANCELLED" });
    expect(
      migrated.sqlite
        .query<{ state: string; cancellation_reason: string | null }, [string]>(
          "SELECT state, cancellation_reason FROM review_sessions WHERE id = ?",
        )
        .get("old-session"),
    ).toEqual({ state: "CANCELLED", cancellation_reason: "superseded_live_job" });
    expect(
      migrated.sqlite
        .query<{ state: string; error: string | null }, [string]>(
          "SELECT state, error FROM review_lane_allocations WHERE id = ?",
        )
        .get("old-lane"),
    ).toEqual({ state: "CANCELLED", error: "superseded_live_job" });
    expect(
      migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get("live-new"),
    ).toEqual({ state: "CANCELLED" });
    expect(
      migrated.sqlite
        .query<{ event_type: string; detail_json: string }, [string]>(
          "SELECT event_type, detail_json FROM audit_log WHERE subject = ?",
        )
        .get("live-old"),
    ).toMatchObject({ event_type: "review.live_constraint" });

    migrated.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at) VALUES ('terminal-old', ?, 7, ?, ?, ?, 'FAILED', ?, ?)",
      )
      .run(repositoryId, headSha, "d".repeat(40), reviewConfigId, timestamp, timestamp);
    expect(
      migrated.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
        .get("terminal-old"),
    ).toEqual({ state: "FAILED" });
    expect(() =>
      migrated.sqlite
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES ('live-rejected', ?, 7, ?, ?, ?, 'QUEUED', ?)",
        )
        .run(repositoryId, headSha, "e".repeat(40), reviewConfigId, timestamp),
    ).not.toThrow();
    expect(
      migrated.sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'review_jobs_one_live_per_pull_request'",
        )
        .get(),
    ).toEqual({ name: "review_jobs_one_live_per_pull_request" });
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const target of [undefined, 1, 32, 64]) {
  test(`v77 preserves v76 dashboard target ${target ?? "absence"} and live review state`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-v77-dashboard-migration-"));
    const path = join(root, "parang.sqlite");
    try {
      const legacy = new Database(path, { create: true, strict: true });
      let settingsBefore: unknown[];
      let jobsBefore: unknown[];
      let runsBefore: unknown[];
      let migrationsBefore: unknown[];
      try {
        // Build the historical fixture atomically instead of fsyncing every
        // statement in all 76 migrations; the actual v77 upgrade runs on reopen.
        legacy.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
        legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
        for (const migration of migrations.filter((candidate) => candidate.version <= 76)) {
          if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
          legacy.exec(migration.sql);
          if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
          legacy
            .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .run(migration.version, timestamp);
        }
        if (target !== undefined) {
          legacy
            .query("INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at) VALUES (1, ?, ?)")
            .run(target, timestamp);
        }
        legacy
          .query(
            "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES ('v77-repo', 'github', 'acme/v77', 'acme', 'v77', 'main', 1, 1, ?, ?)",
          )
          .run(timestamp, timestamp);
        for (const [index, state] of ["QUEUED", "RUNNING"].entries()) {
          const running = state === "RUNNING";
          legacy
            .query(
              "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, started_at, claim_token, heartbeat_at, lease_expires_at, observed_description_digest, projection_digest, evidence_epoch) VALUES (?, 'v77-repo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              `v77-${state}`,
              index + 7,
              headSha,
              baseSha,
              reviewConfigId,
              state,
              running ? 0 : 100,
              timestamp,
              running ? timestamp : null,
              running ? "v77-running-claim" : null,
              running ? timestamp : null,
              running ? "2999-01-01T00:00:00.000Z" : null,
              "d".repeat(64),
              "e".repeat(64),
              "f".repeat(64),
            );
        }
        legacy
          .query(
            "INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch) VALUES ('v77-running-claim', 'v77-RUNNING', 1, 'RUNNING', ?, ?)",
          )
          .run(timestamp, "f".repeat(64));
        settingsBefore = legacy.query("SELECT * FROM dashboard_settings").all();
        jobsBefore = legacy.query("SELECT * FROM review_jobs ORDER BY id").all();
        runsBefore = legacy.query("SELECT * FROM review_runs ORDER BY id").all();
        migrationsBefore = legacy.query("SELECT * FROM schema_migrations ORDER BY version").all();
        expect(() => legacy.exec("INSERT OR REPLACE INTO dashboard_settings VALUES (1, 0, 'invalid')")).toThrow();
        legacy.exec("COMMIT");
      } finally {
        legacy.close();
      }

      // Isolate v77's historical guarantee from the later replacement of the
      // scalar authority and review-run provenance introduced by v106.
      const migrated = new ParangDatabase(path, new Database(path, { readwrite: true, strict: true }));
      migrated.sqlite.exec("PRAGMA foreign_keys = ON");
      try {
        migrated.transaction(() => {
          const migration = migrations.find(({ version }) => version === 77)!;
          migrated.sqlite.exec(migration.sql);
          migrated.sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
        });
        expect(migrated.sqlite.query("SELECT * FROM dashboard_settings").all()).toEqual(settingsBefore);
        expect(migrated.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobsBefore);
        expect(migrated.sqlite.query("SELECT * FROM review_runs ORDER BY id").all()).toEqual(runsBefore);
        expect(
          migrated.sqlite.query("SELECT * FROM schema_migrations WHERE version <= 76 ORDER BY version").all(),
        ).toEqual(migrationsBefore);
        expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: 77,
        });
        migrated.sqlite
          .query(
            "INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at) VALUES (1, 0, ?) ON CONFLICT(id) DO UPDATE SET max_concurrent_reviews = 0",
          )
          .run(timestamp);
        expect(migrated.sqlite.query("SELECT * FROM dashboard_settings").all()).toEqual([
          { id: 1, max_concurrent_reviews: 0, updated_at: timestamp },
        ]);
        expect(() => migrated.sqlite.exec("UPDATE dashboard_settings SET max_concurrent_reviews = -1")).toThrow();
        expect(() => migrated.sqlite.exec("UPDATE dashboard_settings SET id = 2")).toThrow();
        expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        migrated.close();
      }
      const current = new ParangDatabase(path);
      try {
        expect(current.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobsBefore);
        expect(current.sqlite.query("SELECT * FROM review_runs ORDER BY id").all()).toEqual(
          runsBefore.map((row) => ({ ...(row as Record<string, unknown>), environment_id: "local" })),
        );
        expect(
          current.sqlite.query("SELECT * FROM schema_migrations WHERE version <= 76 ORDER BY version").all(),
        ).toEqual(migrationsBefore);
        expect(current.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: SCHEMA_VERSION,
        });
        expect(current.sqlite.query("SELECT id, lane_limit FROM compute_environments").all()).toEqual([
          { id: "local", lane_limit: 0 },
        ]);
        expect(current.sqlite.query("SELECT reason, held FROM compute_admission_holds ORDER BY reason").all()).toEqual([
          { reason: "local_confirmation", held: 1 },
          { reason: "operator_pause", held: 1 },
          { reason: "update", held: 0 },
        ]);
        expect(current.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(current.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        current.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("v101 keeps only the first and last row of each run of identical completed-review observations and changes no reader", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v101-migration-"));
  const path = join(root, "parang.sqlite");
  const repository = {
    id: "v101-repo",
    provider: "github" as const,
    externalId: "v101",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
    reviewConfigId,
  };
  const sha = (digit: string) => digit.repeat(40);
  const submittedAt = "2026-10-31T00:00:00.000Z";
  const requestEpoch = "2026-10-30T00:00:00.000Z";
  const passAt = (pass: number, index = 0) =>
    new Date(Date.parse("2026-11-01T00:00:00.000Z") + pass * 20 * 60_000 + index * 1_000).toISOString();
  type Observation = readonly [
    head_sha: string,
    status: "RESOLVED" | "STALE" | "MERGED",
    review_state: string | null,
    stale_reason: string | null,
    submitted_at: string | null,
    verified_comment_review: 0 | 1,
    request_epoch: string | null,
    publisher_user_id: string | null,
    github_host: string | null,
  ];
  const approved = (head: string, epoch: string | null = null): Observation => [
    head,
    "RESOLVED",
    "APPROVED",
    null,
    submittedAt,
    0,
    epoch,
    null,
    null,
  ];
  const stale = (head: string, reason: string): Observation => [head, "STALE", null, reason, null, 0, null, null, null];
  // Ten discovery passes, in alternating order so that rowids interleave across pull requests.
  const observationAt = (number: number, pass: number): Observation | undefined => {
    switch (number) {
      case 11:
        return approved(sha("1"), pass >= 4 && pass < 7 ? requestEpoch : null);
      case 12:
        return [sha("2"), "MERGED", "CHANGES_REQUESTED", null, submittedAt, 0, null, null, null];
      case 13:
        return pass % 2 === 0
          ? [sha("3"), "RESOLVED", "COMMENTED", null, submittedAt, 1, null, "123", "github.com"]
          : approved(sha("3"));
      case 14:
      case 15:
        return stale(sha(String(number - 10)), "closed");
      case 16:
        return approved(sha("6"));
      case 17:
        return pass < 5 ? approved(sha("7")) : pass < 8 ? stale(sha("8"), "stale_head") : approved(sha("8"));
      case 18:
        return pass < 3 ? undefined : approved(sha("9"));
      case 19:
        return stale(sha("0"), "not_resolved");
      default:
        return undefined;
    }
  };
  const numbers = [11, 12, 13, 14, 15, 16, 17, 18, 19];
  const readers = (database: ParangDatabase) =>
    withCurrentReaderSchema(database, (current) => {
      const repositories = new Repositories(current);
      return {
        dashboard: repositories.dashboardStatus(),
        terminal: repositories.listTerminalReviewCandidates(repository.id),
        open: repositories.listOpenCompletedReviewSnapshots(),
        effective: [
          repositories.hasEffectiveFormalReview(repository.id, 11, sha("1")),
          repositories.hasEffectiveFormalReview(repository.id, 11, sha("1"), requestEpoch),
          repositories.hasEffectiveFormalReview(repository.id, 17, sha("8")),
        ],
        coverage: repositories.hasAutoSelfReviewCoverage(repository.id, 13, sha("3"), {
          host: "github.com",
          userId: "123",
        }),
      };
    });
  try {
    let before: ReturnType<typeof readers>;
    let expected: unknown[] = [];
    const seeded = historicalDatabase(path, 105);
    try {
      seeded.sqlite
        .query(`INSERT INTO repositories (id,provider,external_id,owner,name,default_branch,enabled,require_passed_ci,review_config_id,created_at,updated_at)
        VALUES (?, 'github', ?, ?, ?, ?, 1, 0, ?, ?, ?)`)
        .run(
          repository.id,
          repository.externalId,
          repository.owner,
          repository.name,
          repository.defaultBranch,
          reviewConfigId,
          timestamp,
          timestamp,
        );
      const finishedJob = (number: number, head: string, requestedAt: string) => {
        seeded.sqlite
          .query(`INSERT INTO review_jobs (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,priority,requested_at,finished_at,completion_code)
          VALUES (?,?,?, ?,?,?,'COMPLETED',0,?,?,'completed_publication')`)
          .run(`v101-job-${number}`, repository.id, number, head, baseSha, reviewConfigId, requestedAt, requestedAt);
      };
      finishedJob(12, sha("2"), "2026-10-31T12:00:00.000Z");
      // Requested between the first and the last closed observation: the latest row still covers it.
      finishedJob(14, sha("4"), passAt(3));
      // Requested after every closed observation: a terminal candidate.
      finishedJob(15, sha("5"), passAt(10));
      const insert = seeded.sqlite.query(
        `INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, observed_at, head_sha, status,
          review_state, stale_reason, submitted_at, verified_comment_review, request_epoch, publisher_user_id, github_host)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const history = new Map<number, { id: string; observedAt: string; observation: string }[]>();
      for (let pass = 0; pass < 10; pass += 1)
        for (const [index, number] of (pass % 2 === 0 ? numbers : [...numbers].reverse()).entries()) {
          const observation = observationAt(number, pass);
          if (observation === undefined) continue;
          const id = `v101-${number}-${pass}`;
          insert.run(id, repository.id, number, passAt(pass, index), ...observation);
          history.set(number, [
            ...(history.get(number) ?? []),
            { id, observedAt: passAt(pass, index), observation: JSON.stringify(observation) },
          ]);
        }
      expected = [...history.entries()]
        .sort(([left], [right]) => left - right)
        .flatMap(([number, rows]) =>
          rows
            .filter(
              (row, index) =>
                rows[index - 1]?.observation !== row.observation || rows[index + 1]?.observation !== row.observation,
            )
            .map((row) => ({ pull_request_number: number, id: row.id, observed_at: row.observedAt })),
        );
      before = readers(seeded);
      expect(readers(seeded)).toEqual(before);
      // The seeded history is a v100 database: v101 has no DDL; undo the objects of v102 to v105.
      seeded.sqlite.exec(
        `${UNDO_V105_SQL}
        ${UNDO_V104_SQL}
        DROP TABLE pull_request_notices_v1; ALTER TABLE repositories DROP COLUMN pr_notices;
        ALTER TABLE ci_snapshots DROP COLUMN failed_checks_json; ALTER TABLE ci_snapshots DROP COLUMN ci_approval_waiting;
        DELETE FROM schema_migrations WHERE version >= 101`,
      );
    } finally {
      seeded.close();
    }

    const migrated = new ParangDatabase(path);
    try {
      expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      const rows = migrated.sqlite
        .query(
          "SELECT pull_request_number, id, observed_at FROM completed_review_snapshots ORDER BY pull_request_number, rowid",
        )
        .all();
      expect(rows).toEqual(expected);
      const kept = (number: number) =>
        rows
          .filter((row) => (row as { pull_request_number: number }).pull_request_number === number)
          .map((row) => (row as { id: string }).id);
      expect(kept(11)).toEqual(["v101-11-0", "v101-11-3", "v101-11-4", "v101-11-6", "v101-11-7", "v101-11-9"]);
      expect(kept(12)).toEqual(["v101-12-0", "v101-12-9"]);
      expect(kept(13)).toHaveLength(10);
      expect(rows).toHaveLength(34);
      expect(readers(migrated)).toEqual(before);
      const merged = before.dashboard.cards.find((card) => card.pullRequestNumber === 12);
      expect(merged).toMatchObject({ tag: "MERGED WITHOUT FIX", updatedAt: passAt(0, 1) });
      expect(before.terminal.map((candidate) => candidate.pullRequestNumber)).toEqual([15]);
      expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(migrated.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v101 keeps an observation that differs in one field from its neighbours and orders runs by rowid", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v101-fields-"));
  const path = join(root, "parang.sqlite");
  const repository = {
    id: "v101-fields",
    provider: "github" as const,
    externalId: "v101-fields",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
  };
  const approved = {
    head_sha: "a".repeat(40),
    status: "RESOLVED",
    review_state: "APPROVED",
    stale_reason: null,
    submitted_at: "2026-10-31T00:00:00.000Z",
    verified_comment_review: 0,
    request_epoch: null,
    publisher_user_id: null,
    github_host: null,
  };
  const changesRequested = { ...approved, review_state: "CHANGES_REQUESTED" };
  const closed = { ...approved, status: "STALE", review_state: null, stale_reason: "closed", submitted_at: null };
  const published = {
    ...approved,
    review_state: "COMMENTED",
    verified_comment_review: 1,
    publisher_user_id: "123",
    github_host: "github.com",
  };
  // X, X', X: X' differs from X in exactly the named field.
  const sequences = {
    head_sha: [approved, { ...approved, head_sha: "b".repeat(40) }],
    status: [changesRequested, { ...changesRequested, status: "MERGED" }],
    review_state: [approved, changesRequested],
    stale_reason: [closed, { ...closed, stale_reason: "merged" }],
    submitted_at: [approved, { ...approved, submitted_at: "2026-10-31T00:01:00.000Z" }],
    verified_comment_review: [published, { ...published, verified_comment_review: 0 }],
    request_epoch: [approved, { ...approved, request_epoch: "2026-10-30T00:00:00.000Z" }],
    publisher_user_id: [published, { ...published, publisher_user_id: "456" }],
    github_host: [published, { ...published, github_host: "ghe.example.com" }],
  };
  try {
    const seeded = historicalDatabase(path, 105);
    try {
      seeded.sqlite
        .query(`INSERT INTO repositories (id,provider,external_id,owner,name,default_branch,enabled,review_config_id,created_at,updated_at)
        VALUES (?, 'github', ?, ?, ?, ?, 1, ?, ?, ?)`)
        .run(
          repository.id,
          repository.externalId,
          repository.owner,
          repository.name,
          repository.defaultBranch,
          reviewConfigId,
          timestamp,
          timestamp,
        );
      const insert = seeded.sqlite.query(
        `INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, observed_at, head_sha, status,
          review_state, stale_reason, submitted_at, verified_comment_review, request_epoch, publisher_user_id, github_host)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const row = (id: string, number: number, observedAt: string, observation: typeof approved) =>
        insert.run(
          id,
          repository.id,
          number,
          observedAt,
          ...(Object.values(observation) as (string | number | null)[]),
        );
      for (const [index, [field, [first, changed]]] of Object.entries(sequences).entries())
        for (const [position, observation] of [first, changed, first].entries())
          row(
            `${field}-${position}`,
            100 + index,
            `2026-11-01T00:0${position}:00.000Z`,
            observation as typeof approved,
          );
      // Observation times disagree with row order: the middle row by rowid goes, not the middle by time.
      row("rowid-0", 200, "2026-11-01T00:00:00.000Z", approved);
      row("rowid-1", 200, "2026-11-01T00:02:00.000Z", approved);
      row("rowid-2", 200, "2026-11-01T00:01:00.000Z", approved);
      seeded.sqlite.exec(
        `${UNDO_V105_SQL}
        ${UNDO_V104_SQL}
        DROP TABLE pull_request_notices_v1; ALTER TABLE repositories DROP COLUMN pr_notices;
        ALTER TABLE ci_snapshots DROP COLUMN failed_checks_json; ALTER TABLE ci_snapshots DROP COLUMN ci_approval_waiting;
        DELETE FROM schema_migrations WHERE version >= 101`,
      );
    } finally {
      seeded.close();
    }
    const migrated = new ParangDatabase(path);
    try {
      const ids = (number: number) =>
        migrated.sqlite
          .query<{ id: string }, [number]>(
            "SELECT id FROM completed_review_snapshots WHERE pull_request_number = ? ORDER BY rowid",
          )
          .all(number)
          .map(({ id }) => id);
      for (const [index, field] of Object.keys(sequences).entries())
        expect(ids(100 + index)).toEqual([`${field}-0`, `${field}-1`, `${field}-2`]);
      expect(ids(200)).toEqual(["rowid-0", "rowid-2"]);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("v104 leaves existing display rows without an expiry and makes only the completed-review insert and delete triggers conditional", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v104-display-lifetime-migration-"));
  const path = join(root, "parang.sqlite");
  const policyDigest = "f".repeat(64);
  const observedAt = "2026-12-05T00:00:00.000Z";
  // A requested pull request that the reviewer has not reviewed, as SQL every schema since v100 accepts.
  const seed = (sqlite: Database): void => {
    sqlite
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, review_config_id, policy_digest, github_host, created_at, updated_at) VALUES (?, 'github', 'acme/v104', 'acme', 'v104', 'main', 1, 1, ?, ?, 'github.com', ?, ?)",
      )
      .run(repositoryId, reviewConfigId, policyDigest, timestamp, timestamp);
    sqlite
      .query(
        "INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at, source, observed_at, request_epoch, request_authority) VALUES (?, 7, ?, ?, 'poll', ?, ?, 'assignment')",
      )
      .run(repositoryId, headSha, timestamp, timestamp, timestamp);
  };
  const notReviewed = (sqlite: Database, id: string, staleReason = "not_resolved"): void => {
    sqlite
      .query(
        "INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, stale_reason, observed_at) VALUES (?, ?, 7, ?, 'STALE', ?, ?)",
      )
      .run(id, repositoryId, headSha, staleReason, observedAt);
  };
  const triggers = (sqlite: Database) =>
    new Map(
      sqlite
        .query<{ name: string; sql: string }, []>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
        .all()
        .map(({ name, sql }) => [name, sql]),
    );
  const columns = (sqlite: Database) =>
    sqlite
      .query<{ name: string }, []>("PRAGMA table_info(pull_request_mergeability_display_v1)")
      .all()
      .map(({ name }) => name);
  const display = (sqlite: Database) =>
    sqlite.query<Record<string, unknown>, []>("SELECT * FROM pull_request_mergeability_display_v1").all();
  setSystemTime(new Date(observedAt));
  try {
    // What today's code calls the waiting authority of that request: the digest a daemon of v103 stored.
    const twin = new ParangDatabase(":memory:");
    let authorityDigest: string;
    try {
      seed(twin.sqlite);
      notReviewed(twin.sqlite, "v103-first");
      const authority = new Repositories(twin).captureWaitingMergeabilityAuthority(repositoryId, 7, headSha);
      if (!authority) throw new Error("expected the request to be a waiting display candidate");
      authorityDigest = authority.authorityDigest;
    } finally {
      twin.close();
    }

    const legacy = new Database(path, { create: true, strict: true });
    let displayBefore: Record<string, unknown>[] = [];
    let triggersBefore = new Map<string, string>();
    let columnsBefore: string[] = [];
    try {
      legacy.exec("BEGIN IMMEDIATE");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      for (const migration of migrations.filter((candidate) => candidate.version <= 103)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy
          .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, timestamp);
      }
      seed(legacy);
      notReviewed(legacy, "v103-first");
      // The conflict a v103 daemon committed for the request.
      legacy
        .query(`UPDATE pull_request_mergeability_display_v1 SET display_cursor = ?, authority_digest = ?, head_sha = ?,
          base_sha = ?, mergeability = 'CONFLICTING', observed_at = ?, committed_at = ?, changed_at = ?, commit_order = 1
          WHERE repository_id = ? AND pull_request_number = 7`)
        .run("e".repeat(32), authorityDigest, headSha, baseSha, observedAt, observedAt, observedAt, repositoryId);
      // On v103 even an identical observation invalidated the row.
      legacy.exec("SAVEPOINT v103_trigger");
      notReviewed(legacy, "v103-identical");
      expect(display(legacy)).toMatchObject([{ mergeability: null, committed_at: null }]);
      legacy.exec("ROLLBACK TO v103_trigger; RELEASE v103_trigger");
      displayBefore = display(legacy);
      expect(displayBefore).toMatchObject([{ mergeability: "CONFLICTING", observed_at: observedAt }]);
      triggersBefore = triggers(legacy);
      columnsBefore = columns(legacy);
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }

    // Keep this trigger-diff assertion scoped to v104 and v105; unrelated
    // registry triggers introduced later must not weaken its exact comparison.
    const migrated = new ParangDatabase(path, new Database(path, { readwrite: true, strict: true }));
    migrated.sqlite.exec("PRAGMA foreign_keys = ON");
    try {
      const sqlite = migrated.sqlite;
      migrated.transaction(() => {
        for (const migration of migrations.filter(
          (candidate) => candidate.version === 104 || candidate.version === 105,
        )) {
          sqlite.exec(migration.sql);
          sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
        }
      });
      expect(sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: 105,
      });
      // Migration 105 then adds its two flags, 0 on every existing row.
      expect(columns(sqlite)).toEqual([...columnsBefore, "expires_at", "mergeable", "no_checks"]);
      expect(display(sqlite)).toEqual(
        displayBefore.map((row) => ({ ...row, expires_at: null, mergeable: 0, no_checks: 0 })),
      );

      // Only the two triggers changed, and only by their condition.
      const triggersAfter = triggers(sqlite);
      expect([...triggersAfter.keys()].sort()).toEqual([...triggersBefore.keys()].sort());
      for (const [name, sql] of triggersBefore)
        if (!COMPLETED_REVIEW_DISPLAY_TRIGGERS.includes(name as (typeof COMPLETED_REVIEW_DISPLAY_TRIGGERS)[number]))
          expect({ name, sql: triggersAfter.get(name) }).toEqual({ name, sql });
      const observation = (row: string) =>
        `json_array(${[
          "head_sha",
          "status",
          "review_state",
          "stale_reason",
          "submitted_at",
          "verified_comment_review",
          "request_epoch",
          "publisher_user_id",
          "github_host",
        ]
          .map((column) => `${row}.${column}`)
          .join(", ")})`;
      const neighbour = (row: string, side: "older" | "newer") =>
        `(SELECT ${side === "older" ? "MAX" : "MIN"}(${side}.rowid) FROM completed_review_snapshots AS ${side} ` +
        `WHERE ${side}.repository_id = ${row}.repository_id AND ${side}.pull_request_number = ${row}.pull_request_number ` +
        `AND ${side}.rowid ${side === "older" ? "<" : ">"} ${row}.rowid)`;
      const parts = (sql: string | undefined) => {
        const [, event, condition, body] = (sql ?? "")
          .replace(/\s+/g, " ")
          .match(/^(.*?) (?:(WHEN .*?) )?(BEGIN .*)$/)!;
        return { event, condition, body };
      };
      const [insertTrigger, deleteTrigger] = COMPLETED_REVIEW_DISPLAY_TRIGGERS;
      expect(parts(triggersAfter.get(insertTrigger))).toEqual({
        ...parts(triggersBefore.get(insertTrigger)),
        condition:
          "WHEN NOT EXISTS (SELECT 1 FROM completed_review_snapshots AS neighbour " +
          `WHERE neighbour.rowid = ${neighbour("NEW", "older")} ` +
          `AND ${observation("neighbour")} = ${observation("NEW")})`,
      });
      expect(parts(triggersAfter.get(deleteTrigger))).toEqual({
        ...parts(triggersBefore.get(deleteTrigger)),
        condition:
          "WHEN NOT EXISTS (SELECT 1 FROM completed_review_snapshots AS neighbour " +
          `WHERE neighbour.rowid IN (${neighbour("OLD", "older")}, ${neighbour("OLD", "newer")}) ` +
          `AND ${observation("neighbour")} = ${observation("OLD")})`,
      });
      expect(parts(triggersBefore.get(insertTrigger)).condition).toBeUndefined();
      expect(parts(triggersBefore.get(deleteTrigger)).condition).toBeUndefined();

      // The row a v103 daemon committed has no expiry: it stays current for the commit freshness.
      const kind = () =>
        withCurrentReaderSchema(migrated, (current) => {
          const reader = new Repositories(current);
          // The historical conflict alone does not confirm the PR's current head.
          expect(reader.dashboardStatus().cards.map((card) => card.kind)).toEqual(["REQUESTED_AWAITING_CI"]);
          const read = reader.captureDashboardHeadRead(repositoryId, 7);
          expect(reader.commitDashboardHeadRead(repositoryId, 7, read, headSha)).toBeTrue();
          return reader.dashboardStatus().cards.map((card) => card.kind);
        });
      expect(kind()).toEqual(["CONFLICTING"]);
      setSystemTime(new Date(Date.parse(observedAt) + 120_000 - 1));
      expect(kind()).toEqual(["CONFLICTING"]);
      setSystemTime(new Date(Date.parse(observedAt) + 120_000));
      expect(kind()).toEqual(["REQUESTED_AWAITING_CI"]);
      setSystemTime(new Date(observedAt));

      // An identical observation and its compaction no longer touch the row; a differing one does.
      const committed = display(sqlite);
      notReviewed(sqlite, "v104-identical-middle");
      notReviewed(sqlite, "v104-identical-latest");
      sqlite.query("DELETE FROM completed_review_snapshots WHERE id = ?").run("v104-identical-middle");
      expect(sqlite.query("SELECT COUNT(*) AS rows FROM completed_review_snapshots").get()).toEqual({ rows: 2 });
      expect(display(sqlite)).toEqual(committed);
      // Today's writer consults the current dashboard schema. Keep the historical
      // fixture available for the exact trigger and undo checks below.
      withCurrentReaderSchema(migrated, (current) => {
        const currentRepositories = new Repositories(current);
        const authority = currentRepositories.captureWaitingMergeabilityAuthority(repositoryId, 7, headSha);
        if (!authority) throw new Error("expected the migrated request to be a waiting display candidate");
        expect(
          currentRepositories.commitWaitingMergeabilityIfCurrent(
            authority,
            { headSha, baseSha, mergeability: "CONFLICTING", observedAt },
            480_000,
          ),
        ).toBe("applied");
        expect(display(current.sqlite)).toMatchObject([
          { mergeability: "CONFLICTING", expires_at: new Date(Date.parse(observedAt) + 480_000).toISOString() },
        ]);
      });
      expect(display(sqlite)).toEqual(committed);
      notReviewed(sqlite, "v104-differing", "dismissed");
      expect(display(sqlite)).toMatchObject([{ mergeability: null, committed_at: null }]);
      // The expiry is a time or nothing; every write of the row still needs a new cursor.
      const stamp = (value: string) =>
        sqlite
          .query(
            "UPDATE pull_request_mergeability_display_v1 SET display_cursor = lower(hex(randomblob(16))), expires_at = ?",
          )
          .run(value);
      expect(() => stamp("soon")).toThrow(/CHECK constraint failed/);
      stamp("2026-12-05T00:08:00.000Z");
      expect(display(sqlite)).toMatchObject([{ expires_at: "2026-12-05T00:08:00.000Z" }]);
      expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });

      // The undo that the fixtures of older schemas apply restores v103's triggers and columns.
      sqlite.exec(`${UNDO_V105_SQL}\n${UNDO_V104_SQL}`);
      expect(columns(sqlite)).toEqual(columnsBefore);
      const normalized = (map: Map<string, string>) =>
        [...map].map(([name, sql]) => [name, sql.replace(/\s+/g, " ")]).sort();
      expect(normalized(triggers(sqlite))).toEqual(normalized(triggersBefore));
    } finally {
      migrated.close();
    }
  } finally {
    setSystemTime();
    await rm(root, { recursive: true, force: true });
  }
});
