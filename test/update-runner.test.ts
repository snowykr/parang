// `parang update` runner: the failure matrix (a runner killed after each step, then `update --status`
// or `update`) and the cutover invariants, on environment-based deployments with fake units.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli/commands.js";
import { BACKUP_DATABASE, listBackups, readBackup, sha256File } from "../src/cli/update/backups.js";
import { runUpdateCommand, type UpdateDeps, type UpdateResult } from "../src/cli/update/command.js";
import { ensureLauncher, LAUNCHER_SOURCE } from "../src/cli/update/launcher.js";
import {
  concurrencyTarget as bootstrapTarget,
  outstandingCompute,
  type StoppedJob,
  schemaVersion,
  withDatabase,
} from "../src/cli/update/live-db.js";
import { renderState, renderUpdateResult } from "../src/cli/update/render.js";
import { recoverUpdate, runUpdate } from "../src/cli/update/runner.js";
import {
  listStates,
  readState,
  readUpdateHold,
  type UpdateState,
  updateLockPath,
  writeState,
} from "../src/cli/update/state.js";
import { systemdServices } from "../src/cli/update/system.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { SCHEMA_VERSION } from "../src/storage/schema.js";
import {
  CONTROL,
  deploymentCapacity as concurrencyTarget,
  type Deployment,
  expectSettled,
  FAKE_BUN,
  insertJob,
  makeDeployment as makeBaseDeployment,
  setDeploymentCapacity as setConcurrencyTarget,
  WORKER,
} from "./fixtures/update-deployment.js";

const T = 60_000;
const OLD_SCHEMA = SCHEMA_VERSION;
const makeDeployment = (options: Parameters<typeof makeBaseDeployment>[0] = {}) =>
  makeBaseDeployment({
    postCutover: true,
    versions: ["0.1.0", "0.2.0"],
    ...options,
  });
const held = (d: Deployment, reason = "update"): number =>
  withDatabase(
    d.databasePath,
    (database) =>
      database
        .query<{ held: number }, [string]>("SELECT held FROM compute_admission_holds WHERE reason = ?")
        .get(reason)!.held,
  );
const setHeld = (d: Deployment, reason: string, value: boolean): void => {
  withDatabase(d.databasePath, (database) =>
    database.query("UPDATE compute_admission_holds SET held = ? WHERE reason = ?").run(Number(value), reason),
  );
};

function stateOf(result: UpdateResult): UpdateState {
  if (!("state" in result) || result.state === null) throw new Error(`no state in ${result.mode}`);
  return result.state;
}

/** A checkpoint that never returns at the `occurrence`th `step`: the runner is killed there. */
function killAt(step: string, occurrence = 1) {
  let seen = 0;
  let reached!: () => void;
  const killed = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const checkpoint = async (name: string): Promise<void> => {
    if (name !== step) return;
    seen += 1;
    if (seen !== occurrence) return;
    reached();
    await new Promise<never>(() => {});
  };
  return { checkpoint, killed };
}

/** Schedules an update (or rollback) whose runner the fake systemd-run starts in this process. */
async function schedule(
  d: Deployment,
  options: Parameters<typeof runUpdateCommand>[0],
  deps: UpdateDeps = d.deps(),
): Promise<{ result: UpdateResult; runner: () => Promise<UpdateState> }> {
  let runner: Promise<UpdateState> | undefined;
  d.services.onDetached = (_unit, argv) => {
    const id = argv.at(-1)!;
    // `update --run` fails (exits non-zero) unless the update completed; its outcome is in the state file.
    runner = runUpdateCommand({ run: id }, deps).then(
      () => readState(d.stateDir, id),
      () => readState(d.stateDir, id),
    );
  };
  const result = await runUpdateCommand({ yes: true, ...options }, deps);
  return { result, runner: () => runner! };
}

async function update(d: Deployment, options: Parameters<typeof runUpdateCommand>[0] = {}, deps?: UpdateDeps) {
  const { result, runner } = await schedule(d, options, deps);
  expect(result.mode).toBe(options.rollback ? "rollback" : "scheduled");
  return runner();
}

/** The phase a runner killed at `step` had reached. */
function recoveredPhase(step: string): string {
  if (step.startsWith("hold")) return "holding";
  if (step === "drained") return "draining";
  if (step.startsWith("stop")) return "stopping";
  if (step.startsWith("backup")) return "backing_up";
  if (step.startsWith("switch")) return "switching";
  if (step.startsWith("start")) return "starting";
  return "restoring_concurrency";
}

/** Kills the runner (or recovery) holding the update lock: its process and so its flock are gone. */
function kill(d: Deployment, _id?: string): void {
  d.locks.get(updateLockPath(d.stateDir))!();
}

const UPDATE_STEPS: readonly [string, "old" | "new"][] = [
  ["hold:saved", "old"],
  ["hold:zero", "old"],
  ["drained", "old"],
  ["stop:worker", "old"],
  ["stop:control", "old"],
  // The backup is complete (meta.json) but its id is not saved yet.
  ["backup:written", "old"],
  ["backup", "old"],
  ["switch:env", "old"],
  ["switch:stager", "old"],
  ["switch:reload", "old"],
  ["start:control", "old"],
  ["start:worker", "old"],
  ["restoring:hold", "new"],
  ["concurrency", "new"],
];

for (const [step, settled] of UPDATE_STEPS)
  test(
    `an update whose runner is killed after ${step} ends fully ${settled} at the next update --status`,
    async () => {
      const d = await makeDeployment();
      try {
        const { checkpoint, killed } = killAt(step);
        const { result } = await schedule(d, {}, d.deps({ checkpoint }));
        await killed;
        const id = stateOf(result).id;
        kill(d, id);
        // Until it is recovered, the dead runner's update still shows its hold on the dashboard.
        expect(readUpdateHold(d.stateDir)?.id).toBe(id);
        const logged: string[] = [];
        const recovered = stateOf(
          await runUpdateCommand({ status: true }, d.deps({ log: (line) => logged.push(line) })),
        );
        // The recovery runs attached; the operator learns how to resume it.
        expect(logged[0]).toBe(
          `Recovering update ${id}, whose runner stopped during ${recoveredPhase(step)}; this can take minutes. If it is interrupted, run parang update --status again to resume it.`,
        );
        expect(recovered.id).toBe(id);
        expect(recovered.outcome).toBe(
          settled === "new"
            ? "completed"
            : step.startsWith("switch") || step.startsWith("start")
              ? "rolled_back"
              : "failed",
        );
        expectSettled(d, settled);
        // Only a completed update keeps its backup; any other leaves none behind.
        expect(existsSync(join(d.backupsDir, id))).toBe(settled === "new");
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "a crash after each update step is recovered by the next `parang update`, which then stops",
  async () => {
    for (const [step, settled] of UPDATE_STEPS) {
      const d = await makeDeployment();
      try {
        const { checkpoint, killed } = killAt(step);
        const { result } = await schedule(d, {}, d.deps({ checkpoint }));
        await killed;
        kill(d, stateOf(result).id);
        const next = await runUpdateCommand({ yes: true }, d.deps());
        expect(next.mode).toBe("recovered");
        expectSettled(d, settled);
      } finally {
        d.cleanup();
      }
    }
  },
  T * 3,
);

const ROLLBACK_STEPS: readonly [string, number, "old" | "new"][] = [
  ["hold:saved", 1, "new"],
  ["hold:zero", 1, "new"],
  ["drained", 1, "new"],
  ["stop:worker", 1, "new"],
  ["stop:control", 1, "new"],
  // restoreBackup stops (and proves) both units again before it touches anything.
  ["stop:worker", 2, "old"],
  ["stop:control", 2, "old"],
  ["restore:heads", 1, "old"],
  ["restore:database", 1, "old"],
  ["restore:cancel", 1, "old"],
  ["restore:env", 1, "old"],
  ["restore:stager", 1, "old"],
  ["restore:reload", 1, "old"],
  ["start:control", 1, "old"],
  ["start:worker", 1, "old"],
  ["restoring:hold", 1, "old"],
  ["concurrency", 1, "old"],
];

for (const [step, occurrence, settled] of ROLLBACK_STEPS)
  test(
    `a rollback whose runner is killed after ${step}${occurrence > 1 ? ` (${occurrence})` : ""} ends fully ${settled}`,
    async () => {
      const d = await makeDeployment();
      try {
        expect((await update(d)).outcome).toBe("completed");
        expectSettled(d, "new");
        // The operator changed the target on the new version; the rollback keeps that choice.
        withDatabase(d.databasePath, (database) => setConcurrencyTarget(database, 6));
        const { checkpoint, killed } = killAt(step, occurrence);
        const { result } = await schedule(d, { rollback: true }, d.deps({ checkpoint }));
        await killed;
        kill(d, stateOf(result).id);
        const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
        expect(recovered.outcome).toBe(settled === "new" ? "failed" : "completed");
        expectSettled(d, settled, settled === "new" ? 6 : 4);
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "a recovery that is itself killed is finished by the next --status",
  async () => {
    const d = await makeDeployment();
    try {
      const first = killAt("start:control");
      const { result } = await schedule(d, {}, d.deps({ checkpoint: first.checkpoint }));
      await first.killed;
      const id = stateOf(result).id;
      kill(d, id);
      // The recovery rolls back and is killed right after it restored the database.
      const second = killAt("restore:database");
      void runUpdateCommand({ status: true }, d.deps({ checkpoint: second.checkpoint }));
      await second.killed;
      kill(d, id);
      const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
      expect(recovered.outcome).toBe("rolled_back");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a complete update: backup after the stop, switch, start in order, concurrency restored last",
  async () => {
    const d = await makeDeployment();
    try {
      // A row written after the preflight's dry-run copy must be in the backup (invariant 7).
      const checkpoint = async (step: string) => {
        if (step === "drained")
          insertJob(d.databasePath, { id: "job-after-preflight", head: "e".repeat(40), state: "QUEUED" });
        if (step === "stop:control") {
          // Invariant 3: until both units are stopped nothing opened the live database with the migrating storage layer.
          expect(withDatabase(d.databasePath, schemaVersion)).toBe(OLD_SCHEMA);
        }
      };
      const state = await update(d, {}, d.deps({ checkpoint }));
      expect(state.outcome).toBe("completed");
      expectSettled(d, "new");
      // Invariant 7: the backup was taken after the stop and records what a rollback needs.
      const backup = await readBackup(d.backupsDir, state.backupId!);
      expect(backup.previous).toMatchObject({
        sourceRoot: d.oldRoot,
        version: "0.1.0",
        schemaVersion: OLD_SCHEMA,
        revision: expect.stringMatching(/^[0-9a-f]{40}$/),
      });
      expect(backup.previous.stagerSha256).toBe(
        await sha256File(join(d.oldRoot, "systemd", "user", "parang-stage-runtime")),
      );
      expect(backup.savedConcurrency).toBeNull();
      expect(backup.target).toMatchObject({ tag: "v0.2.0", sourceRoot: d.newRoot, schemaVersion: SCHEMA_VERSION });
      const copy = join(d.backupsDir, backup.id, "parang.sqlite");
      expect(withDatabase(copy, schemaVersion)).toBe(OLD_SCHEMA);
      expect(statSync(copy).mode & 0o777).toBe(0o600);
      expect(
        withDatabase(copy, (database) =>
          database.query("SELECT id FROM review_jobs WHERE id = 'job-after-preflight'").get(),
        ),
      ).toEqual({ id: "job-after-preflight" });
      // Invariants 1 and 8: stop both, switch, start control then worker; the worker starts with
      // concurrency still 0 and only then is the target restored.
      expect(d.services.events).toEqual([
        `stop ${WORKER}`,
        `stop ${CONTROL}`,
        "daemon-reload",
        `start ${CONTROL} ${d.newRoot}`,
        `start ${WORKER} ${d.newRoot}`,
      ]);
      expect(d.services.starts.map((start) => start.admissionHeld)).toEqual([true, true]);
      expect(state.history.map((entry) => [entry.phase, entry.note])).toEqual([
        ["scheduled", undefined],
        ["holding", undefined],
        ["draining", undefined],
        ["stopping", undefined],
        ["stopping", `${WORKER} stopped; stopping ${CONTROL}`],
        ["backing_up", undefined],
        ["switching", undefined],
        ["starting", undefined],
        ["starting", `${CONTROL} is up at schema ${SCHEMA_VERSION}; starting ${WORKER}`],
        ["restoring_concurrency", undefined],
      ]);
      // The environment file changed only in its PARANG_SOURCE_ROOT line and kept the previous file.
      const before = readFileSync(`${d.envFile}.bak`, "utf8");
      const after = readFileSync(d.envFile, "utf8");
      expect(after).toBe(before.replace(`PARANG_SOURCE_ROOT=${d.oldRoot}`, `PARANG_SOURCE_ROOT=${d.newRoot}`));
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "the runner runs from the target source tree in a transient user unit (invariant 2)",
  async () => {
    const d = await makeDeployment();
    try {
      const state = await update(d);
      expect(d.services.detached).toEqual([
        {
          unit: `parang-update-${state.id}.service`,
          argv: [FAKE_BUN, "run", "src/cli/bin.ts", "update", "--run", state.id],
          cwd: d.newRoot,
          env: { PATH: process.env.PATH!, PARANG_UPDATE_STATE_DIR: d.stateDir },
        },
      ]);
      expect(state.runnerRoot).toBe(d.newRoot);
      // The real hand-off: a collected transient unit of the user manager, which outlives the SSH session.
      const calls: (readonly string[])[] = [];
      await systemdServices(async (argv) => {
        calls.push(argv);
        return { exitCode: 0, stdout: "", stderr: "" };
      }).runDetached("parang-update-x.service", ["bun", "run", "src/cli/bin.ts"], {
        cwd: "/home/u/sources/v0.2.0",
        env: { PATH: "/usr/bin" },
      });
      expect(calls).toEqual([
        [
          "systemd-run",
          "--user",
          "--unit",
          "parang-update-x.service",
          "--collect",
          "--quiet",
          "--working-directory=/home/u/sources/v0.2.0",
          "--setenv=PATH=/usr/bin",
          "--",
          "bun",
          "run",
          "src/cli/bin.ts",
        ],
      ]);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a failed start of the new control plane rolls back to the old version, stager and database",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.failStart = (unit, root) => unit === CONTROL && root === d.newRoot;
      const state = await update(d);
      expect(state.outcome).toBe("rolled_back");
      expect(state.error).toContain(`${CONTROL} failed after its start`);
      expectSettled(d, "old");
      // `update --run` exits non-zero, so the transient unit and a rehearsal script see the failure.
      await expect(runUpdateCommand({ run: state.id }, d.deps())).rejects.toThrow(
        `Update ${state.id} ended rolled_back: ${CONTROL} failed after its start`,
      );
      // Its backup holds what runs now: it is gone, and no rollback returns to it.
      expect(existsSync(join(d.backupsDir, state.id))).toBe(false);
      expect(renderState(state)).toContain(`backup: ${state.id} (removed: it held the version that runs again)`);
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(/There is no backup/);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a new control plane that migrates and then crashes is rolled back to the backup's database",
  async () => {
    const d = await makeDeployment();
    try {
      // The migration ran (schema 93), then the worker refuses: the old code would refuse 93 unless restored.
      d.services.failStart = (unit, root) => unit === WORKER && root === d.newRoot;
      const state = await update(d);
      expect(state.outcome).toBe("rolled_back");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "cancel during the drain restores concurrency and leaves the old version running (invariant 4)",
  async () => {
    const d = await makeDeployment();
    try {
      insertJob(d.databasePath, {
        id: "running-1",
        head: "a".repeat(40),
        state: "RUNNING",
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      const { result, runner } = await schedule(d, {});
      const id = stateOf(result).id;
      // The dashboard shows the hold while the update waits.
      for (let attempt = 0; readUpdateHold(d.stateDir)?.phase !== "draining" && attempt < 200; attempt += 1)
        await Bun.sleep(5);
      expect(readUpdateHold(d.stateDir)).toMatchObject({
        id,
        kind: "update",
        phase: "draining",
        savedConcurrency: null,
        target: "v0.2.0",
      });
      expect(held(d)).toBe(1);
      expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(4);
      const cancelled = stateOf(await runUpdateCommand({ cancel: true }, d.deps()));
      expect(cancelled.outcome).toBe("cancelled");
      expect((await runner()).outcome).toBe("cancelled");
      expect(readUpdateHold(d.stateDir)).toBeUndefined();
      expect(held(d)).toBe(0);
      expectSettled(d, "old");
      expect(d.services.events).toEqual([]);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "capacity edits during the hold survive without rewriting independent holds",
  async () => {
    const d = await makeDeployment();
    try {
      insertJob(d.databasePath, {
        id: "running-1",
        head: "a".repeat(40),
        state: "RUNNING",
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      const { result, runner } = await schedule(d, {});
      const id = stateOf(result).id;
      for (let attempt = 0; readUpdateHold(d.stateDir)?.phase !== "draining" && attempt < 200; attempt += 1)
        await Bun.sleep(5);
      // Capacity edits remain live desired-state writes while the independent admission hold drains.
      withDatabase(d.databasePath, (database) => setConcurrencyTarget(database, 6));
      setHeld(d, "operator_pause", true);
      expect(held(d)).toBe(1);
      expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(6);
      expect(readUpdateHold(d.stateDir)).toMatchObject({ id, savedConcurrency: null });
      // Explicit terminal evidence, not lease expiry, permits the update to continue.
      withDatabase(d.databasePath, (database) =>
        database.query("UPDATE review_jobs SET state = 'COMPLETED' WHERE id = 'running-1'").run(),
      );
      const ended = await runner();
      expect(ended.outcome).toBe("completed");
      expect(ended.savedConcurrency).toBeUndefined();
      expect(held(d, "operator_pause")).toBe(1);
      expect(d.services.starts.map((start) => start.admissionHeld)).toEqual([true, true]);
      expectSettled(d, "new", 6);
      expect(held(d)).toBe(0);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "capacity edits after hold release are not overwritten by updater completion",
  async () => {
    const d = await makeDeployment();
    try {
      // An operator edit after releasing the update hold is never replayed from scalar state.
      const checkpoint = async (step: string) => {
        if (step === "concurrency") withDatabase(d.databasePath, (database) => setConcurrencyTarget(database, 9));
      };
      const state = await update(d, {}, d.deps({ checkpoint }));
      expect(state.outcome).toBe("completed");
      expect(state.savedConcurrency).toBeUndefined();
      expectSettled(d, "new", 9);
      expect(existsSync(join(d.stateDir, `${state.id}.concurrency`))).toBe(false);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a timed out drain releases only its hold; even stale RUNNING rows require reconciliation",
  async () => {
    const d = await makeDeployment({ concurrency: null });
    try {
      insertJob(d.databasePath, {
        id: "stale-1",
        head: "a".repeat(40),
        state: "RUNNING",
        leaseExpiresAt: "2026-01-01T00:00:00.000Z",
      });
      insertJob(d.databasePath, {
        id: "live-1",
        head: "b".repeat(40),
        pr: 8,
        state: "RUNNING",
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      const failed = await update(d, { waitTimeoutMs: 50 });
      expect(failed.outcome).toBe("failed");
      expect(failed.error).toContain("live-1");
      expect(failed.error).toContain("stale-1");
      // No target was saved: the hold removed its 0 again instead of saving 0 as the target.
      expectSettled(d, "old", null);
      withDatabase(d.databasePath, (database) =>
        database.query("UPDATE review_jobs SET state = 'COMPLETED' WHERE id IN ('live-1','stale-1')").run(),
      );
      expect((await update(d)).outcome).toBe("completed");
      expectSettled(d, "new", null);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a worker whose process keeps the database lock after the stop aborts the update (invariant 5)",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.leakWorkerLock = true;
      const state = await update(d);
      expect(state.outcome).toBe("failed");
      expect(state.error).toContain("still holds the database lock");
      // The update changed nothing; the leaked lock stands in for the old worker running again.
      expect(d.services.sourceRoot()).toBe(d.oldRoot);
      expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(4);
      expect(await listBackups(d.backupsDir)).toEqual([]);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "--now cannot bypass an unreserved RUNNING job even after its lease expires",
  async () => {
    const d = await makeDeployment();
    try {
      insertJob(d.databasePath, {
        id: "unreserved-running",
        head: "a".repeat(40),
        state: "RUNNING",
        leaseExpiresAt: "2026-01-01T00:00:00.000Z",
      });
      const state = await update(d, { now: true, waitTimeoutMs: 0 });
      expect(state.outcome).toBe("failed");
      expect(state.error).toContain("job:unreserved-running");
      expect(state.stoppedJobs).toBeUndefined();
      expect(d.services.events).toEqual([]);
      expect(held(d)).toBe(0);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "rollback restores the stager, cancels jobs of heads published since the backup, and keeps a pre-rollback copy",
  async () => {
    const d = await makeDeployment();
    try {
      const head = "d".repeat(40);
      insertJob(d.databasePath, { id: "queued-manual", head, state: "QUEUED", authority: "manual" });
      insertJob(d.databasePath, { id: "queued-other", head: "f".repeat(40), state: "QUEUED", pr: 8 });
      // The 0.1.0 worker cancels an interrupted review as claim_cancelled and replays it at its next start.
      insertJob(d.databasePath, { id: "stopped-auto", head, state: "CANCELLED", completionCode: "claim_cancelled" });
      const updated = await update(d);
      expect(updated.outcome).toBe("completed");
      // The new version publishes a review of that head after the backup (fenced, then confirmed).
      withDatabase(d.databasePath, (database) => {
        const at = new Date().toISOString();
        database.exec("PRAGMA foreign_keys = OFF");
        database
          .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id, pull_request_number,
            head_sha, action_key, state, publication_target, post_fenced_at, confirmed_at, created_at, updated_at)
            VALUES ('action-1', 'intent-1', ?, 'repo-1', 7, ?, 'key-1', 'CONFIRMED', 'formal_review', ?, ?, ?, ?)`)
          .run("1".repeat(64), head, at, at, at, at);
      });
      const rolledBack = await update(d, { rollback: true });
      expect(rolledBack.outcome).toBe("completed");
      expect(rolledBack.publishedHeads).toEqual([
        {
          repositoryId: "repo-1",
          pullRequestNumber: 7,
          headSha: head,
          publishedAt: expect.any(String),
          state: "CONFIRMED",
        },
      ]);
      expect(rolledBack.cancelledJobs?.map((job) => [job.id, job.requestAuthority, job.previousState])).toEqual([
        ["queued-manual", "manual", "QUEUED"],
        ["stopped-auto", "assignment", "CANCELLED"],
      ]);
      const jobs = () =>
        withDatabase(d.databasePath, (database) =>
          database.query("SELECT id, state, completion_code FROM review_jobs ORDER BY id").all(),
        );
      const expected = [
        { id: "queued-manual", state: "CANCELLED", completion_code: "published_before_rollback" },
        { id: "queued-other", state: "QUEUED", completion_code: null },
        { id: "stopped-auto", state: "CANCELLED", completion_code: "published_before_rollback" },
      ];
      expect(jobs()).toEqual(expected);
      expectSettled(d, "old");
      expect(statSync(join(d.backupsDir, updated.backupId!, `pre-rollback-${rolledBack.id}.sqlite`)).mode & 0o777).toBe(
        0o600,
      );
      // A second rollback to the same backup: the database it replaces no longer has the publication,
      // but it has the jobs the first rollback cancelled, so their head is still never run again.
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
        "There is no backup to roll back to by default: no recorded update made the running deployment; pass --backup <id> to choose one",
      );
      const again = await update(d, { rollback: true, backup: updated.backupId! });
      expect(again.outcome).toBe("completed");
      expect(again.publishedHeads?.map((published) => [published.headSha, published.state])).toEqual([
        [head, "CANCELLED_BY_ROLLBACK"],
      ]);
      expect(jobs()).toEqual(expected);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "only the newest three backups are kept",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0"] });
    try {
      for (const version of ["0.2.0", "0.3.0", "0.4.0", "0.5.0"]) {
        const root = join(d.sourcesDir, `v${version}`);
        d.services.schemas.set(root, SCHEMA_VERSION);
        const state = await update(d, { to: `v${version}` });
        expect(state.outcome).toBe("completed");
        expect(d.services.sourceRoot()).toBe(root);
      }
      expect((await listBackups(d.backupsDir)).map((backup) => backup.target.tag)).toEqual([
        "v0.5.0",
        "v0.4.0",
        "v0.3.0",
      ]);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "an unfinished update with a live runner refuses a second update; --cancel after the stop is refused",
  async () => {
    const d = await makeDeployment();
    try {
      const { checkpoint, killed } = killAt("backup");
      const { result } = await schedule(d, {}, d.deps({ checkpoint }));
      await killed;
      // The runner still holds its lock: it is alive.
      await expect(runUpdateCommand({ yes: true }, d.deps())).rejects.toThrow(
        `Another update or rollback is running (update ${stateOf(result).id} (runner pid ${process.pid}))`,
      );
      await expect(runUpdateCommand({ cancel: true }, d.deps())).rejects.toThrow(/past the drain/);
      const status = await runUpdateCommand({ status: true }, d.deps());
      expect(status).toMatchObject({ mode: "status", running: true });
      kill(d, stateOf(result).id);
      expect(stateOf(await runUpdateCommand({ status: true }, d.deps())).outcome).toBe("failed");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "the stager file the runner installs is executable",
  async () => {
    const d = await makeDeployment();
    try {
      await update(d);
      expect(statSync(d.stagerPath).mode & 0o777).toBe(0o755);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a second update command is refused while the first waits at its prompt; the first then completes",
  async () => {
    const d = await makeDeployment();
    try {
      let atPrompt!: () => void;
      const prompted = new Promise<void>((resolve) => {
        atPrompt = resolve;
      });
      let answer!: (yes: boolean) => void;
      const answered = new Promise<boolean>((resolve) => {
        answer = resolve;
      });
      const deps = d.deps({
        confirm: async () => {
          atPrompt();
          return answered;
        },
      });
      let runner: Promise<UpdateState> | undefined;
      d.services.onDetached = (_unit, argv) => {
        const id = argv.at(-1)!;
        runner = runUpdateCommand({ run: id }, deps).then(
          () => readState(d.stateDir, id),
          () => readState(d.stateDir, id),
        );
      };
      const first = runUpdateCommand({}, deps);
      await prompted;
      // Another terminal: refused at once, before its preflight, without touching anything.
      await expect(runUpdateCommand({ yes: true }, d.deps())).rejects.toThrow(
        `Another update or rollback is running (a parang update command (pid ${process.pid}))`,
      );
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(/Another update/);
      expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(4);
      answer(true);
      expect((await first).mode).toBe("scheduled");
      expect((await runner!).outcome).toBe("completed");
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a runner whose deployment changed since its preflight ends failed before touching anything",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.onDetached = (_unit, argv) => {
        // Between the preflight and this runner, something else migrated the database.
        withDatabase(d.databasePath, (database) =>
          database.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, 'x')").run(SCHEMA_VERSION + 1),
        );
        void runUpdateCommand({ run: argv.at(-1)! }, d.deps()).catch(() => {});
      };
      // The command waits for the runner to start, sees it ended, and fails with its error.
      await expect(runUpdateCommand({ yes: true }, d.deps())).rejects.toThrow(
        /^Update \S+ ended failed: The deployment changed since this update was scheduled/,
      );
      const state = (await listStates(d.stateDir))[0]!;
      expect(state.outcome).toBe("failed");
      expect(state.error).toContain("The deployment changed since this update was scheduled");
      expect(state.error).toContain(`schema ${SCHEMA_VERSION + 1}), not`);
      expect(state.savedConcurrency).toBeUndefined();
      expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(4);
      expect(d.services.events).toEqual([]);
      expect(d.services.sourceRoot()).toBe(d.oldRoot);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "--cancel finishes the cancel itself when the runner is killed while it waits",
  async () => {
    const d = await makeDeployment();
    try {
      insertJob(d.databasePath, {
        id: "running-1",
        head: "a".repeat(40),
        state: "RUNNING",
        leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      });
      // The runner dies in the drain before it sees the cancel request.
      const { checkpoint, killed } = killAt("hold:zero");
      const { result } = await schedule(d, {}, d.deps({ checkpoint }));
      await killed;
      const cancelling = runUpdateCommand({ cancel: true }, d.deps());
      await Bun.sleep(20);
      kill(d, stateOf(result).id);
      const cancelled = stateOf(await cancelling);
      expect(cancelled.outcome).toBe("cancelled");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a cancel before the runner started ends the update cancelled",
  async () => {
    const d = await makeDeployment();
    try {
      // systemd-run succeeded but the runner never takes the lock.
      d.services.onDetached = () => {};
      const deps = d.deps({ handOffTimeoutMs: 200 });
      const scheduling = runUpdateCommand({ yes: true }, deps);
      let id: string | undefined;
      for (let attempt = 0; id === undefined && attempt < 200; attempt += 1) {
        await Bun.sleep(5);
        id = (await listStates(d.stateDir))[0]?.id;
      }
      const cancelling = runUpdateCommand({ cancel: true }, deps);
      await expect(scheduling).rejects.toThrow("The runner did not start");
      expect(stateOf(await cancelling).outcome).toBe("cancelled");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

/** 0.1.0 -> 0.2.0 (B1) -> 0.3.0 (B2) -> 0.4.0 (B3), with a manual review of head H queued in B2 and published on 0.4.0. */
async function threeUpdates(d: Deployment): Promise<{ head: string; backups: string[] }> {
  const head = "d".repeat(40);
  for (const version of ["0.2.0", "0.3.0", "0.4.0"])
    d.services.schemas.set(join(d.sourcesDir, `v${version}`), SCHEMA_VERSION);
  const backups: string[] = [];
  backups.push((await update(d, { to: "v0.2.0" })).backupId!);
  insertJob(d.databasePath, { id: "manual-j", head, state: "QUEUED", authority: "manual" });
  backups.push((await update(d, { to: "v0.3.0" })).backupId!);
  // On 0.3.0 the review ends without publishing.
  withDatabase(d.databasePath, (database) =>
    database.query("UPDATE review_jobs SET state = 'COMPLETED' WHERE id = 'manual-j'").run(),
  );
  backups.push((await update(d, { to: "v0.4.0" })).backupId!);
  // On 0.4.0 a review of H is published.
  publish(d, head);
  return { head, backups };
}

/** The running version confirms a published review of `head` (pull request 7). */
function publish(d: Deployment, head: string): void {
  withDatabase(d.databasePath, (database) => {
    const at = new Date().toISOString();
    database.exec("PRAGMA foreign_keys = OFF");
    database
      .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id, pull_request_number,
        head_sha, action_key, state, publication_target, post_fenced_at, confirmed_at, created_at, updated_at)
        VALUES ('action-h', 'intent-h', ?, 'repo-1', 7, ?, 'key-h', 'CONFIRMED', 'formal_review', ?, ?, ?, ?)`)
      .run("3".repeat(64), head, at, at, at, at);
  });
}

const liveJobsOf = (d: Deployment, head: string) =>
  withDatabase(d.databasePath, (database) =>
    database.query("SELECT id, state FROM review_jobs WHERE head_sha = ? AND state IN ('QUEUED', 'RUNNING')").all(head),
  );

test(
  "two rollback hops never run a review of a head published two versions later (invariant 9)",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0", "0.4.0"] });
    try {
      const { head, backups } = await threeUpdates(d);
      const first = await update(d, { rollback: true });
      expect(first).toMatchObject({ outcome: "completed", backupId: backups[2] });
      expect(first.publishedHeads?.map((published) => published.headSha)).toEqual([head]);
      expect(first.cancelledJobs).toEqual([]);
      // The next hop goes one update further back, to B2, where manual-j is still queued.
      const second = await update(d, { rollback: true });
      expect(second).toMatchObject({ outcome: "completed", backupId: backups[1] });
      expect(second.publishedHeads?.map((published) => published.headSha)).toEqual([head]);
      expect(second.cancelledJobs?.map((job) => job.id)).toEqual(["manual-j"]);
      expect(liveJobsOf(d, head)).toEqual([]);
      expect(d.services.sourceRoot()).toBe(join(d.sourcesDir, "v0.2.0"));
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "after a rollback to an old backup, the default never jumps forward into the discarded timeline",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0", "0.4.0"] });
    try {
      const { head, backups } = await threeUpdates(d);
      const toFirst = await update(d, { rollback: true, backup: backups[0]! });
      expect(toFirst.outcome).toBe("completed");
      expect(toFirst.publishedHeads?.map((published) => published.headSha)).toEqual([head]);
      expectSettled(d, "old");
      // B2 and B3 were taken by updates the rollback to B1 discarded.
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
        "There is no backup to roll back to by default: no recorded update made the running deployment; pass --backup <id> to choose one",
      );
      // An explicit forward jump to B2 still never runs the published head.
      const forward = await update(d, { rollback: true, backup: backups[1]! });
      expect(forward.outcome).toBe("completed");
      expect(forward.cancelledJobs?.map((job) => job.id)).toEqual(["manual-j"]);
      expect(liveJobsOf(d, head)).toEqual([]);
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "--status during a long stop shows the latest step: the worker was killed, the control plane is stopping",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.workerStopResult = "timeout";
      let resume!: () => void;
      let reached!: () => void;
      const paused = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const checkpoint = async (step: string) => {
        if (step !== "stop:worker") return;
        reached();
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
      };
      const { runner } = await schedule(d, {}, d.deps({ checkpoint }));
      await paused;
      const status = renderUpdateResult(await runUpdateCommand({ status: true }, d.deps()));
      expect(status).toContain(": stopping (runner active)");
      expect(status).toContain("  the worker was killed by its stop timeout");
      expect(status).toMatch(
        new RegExp(
          `  last step: stopping \\(${WORKER} was killed by its stop timeout; stopping ${CONTROL}\\) at \\S+\n`,
        ),
      );
      resume();
      expect((await runner()).outcome).toBe("completed");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a scheduled update that ends at its start checks fails the command, which does not say the runner continues",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.onDetached = (_unit, argv) => {
        withDatabase(d.databasePath, (database) =>
          database.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, 'x')").run(SCHEMA_VERSION + 1),
        );
        void runUpdateCommand({ run: argv.at(-1)! }, d.deps()).catch(() => {});
      };
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exit = await runCli(["update", "--yes"], {
        io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
        update: d.deps(),
      });
      expect(exit).toBe(1);
      expect(stdout.join("")).toBe("");
      expect(stderr.join("")).toMatch(
        /^FAILED: Update \S+ ended failed: The deployment changed since this update was scheduled: .*\. See parang update --status \S+\n$/,
      );
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a runner whose environment file cannot be read ends failed with that error",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.onDetached = (_unit, argv) => {
        renameSync(d.envFile, `${d.envFile}.away`);
        void runUpdateCommand({ run: argv.at(-1)! }, d.deps())
          .catch(() => {})
          .finally(() => renameSync(`${d.envFile}.away`, d.envFile));
      };
      await expect(runUpdateCommand({ yes: true }, d.deps())).rejects.toThrow(
        `ended failed: Cannot read the environment file ${d.envFile}`,
      );
      const state = (await listStates(d.stateDir))[0]!;
      expect(state.outcome).toBe("failed");
      expect(state.error).toContain(`Cannot read the environment file ${d.envFile}`);
      for (let attempt = 0; !existsSync(d.envFile) && attempt < 200; attempt += 1) await Bun.sleep(5);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "a failed systemd-run marks the update failed at once, and the next update is not refused",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.onDetached = () => {
        throw new Error("systemd-run --user --unit parang-update-x failed (exit 1): Failed to connect to bus");
      };
      await expect(runUpdateCommand({ yes: true }, d.deps())).rejects.toThrow(
        "Failed to connect to bus. Nothing was changed",
      );
      expect((await listStates(d.stateDir))[0]).toMatchObject({ outcome: "failed", phase: "done" });
      expect((await update(d)).outcome).toBe("completed");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "--cancel of a runner that died before the request ends the update cancelled",
  async () => {
    const d = await makeDeployment();
    try {
      const { checkpoint, killed } = killAt("hold:zero");
      const { result } = await schedule(d, {}, d.deps({ checkpoint }));
      await killed;
      kill(d, stateOf(result).id);
      expect(stateOf(await runUpdateCommand({ cancel: true }, d.deps())).outcome).toBe("cancelled");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "--foreground fails when the runner exits early, after finishing its work",
  async () => {
    const d = await makeDeployment();
    try {
      // The attached runner dies right after it saved the target and wrote 0.
      const { checkpoint, killed } = killAt("hold:zero");
      const deps = d.deps({
        runAttached: async (argv) => {
          void runUpdateCommand({ run: argv.at(-1)! }, d.deps({ checkpoint }));
          await killed;
          kill(d);
          return 137;
        },
      });
      await expect(runUpdateCommand({ yes: true, foreground: true }, deps)).rejects.toThrow(
        /ended failed: The runner exited with code 137; The runner stopped during holding/,
      );
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

/** Every state file gone: the protection of invariant 9 must not rest on them. */
function forgetStates(d: Deployment): void {
  for (const name of readdirSync(d.stateDir)) if (name.endsWith(".json")) rmSync(join(d.stateDir, name));
}

test(
  "A: after updating twice to the same release, --backup B1 then a plain rollback never jumps forward",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0"] });
    try {
      for (const version of ["0.2.0", "0.3.0"])
        d.services.schemas.set(join(d.sourcesDir, `v${version}`), SCHEMA_VERSION);
      const head = "d".repeat(40);
      const first = (await update(d, { to: "v0.2.0" })).backupId!;
      expect((await update(d, { rollback: true })).backupId).toBe(first);
      expect((await update(d, { to: "v0.2.0" })).outcome).toBe("completed");
      insertJob(d.databasePath, { id: "manual-j", head, state: "QUEUED", authority: "manual" });
      expect((await update(d, { to: "v0.3.0" })).outcome).toBe("completed");
      publish(d, head);
      const back = await update(d, { rollback: true, backup: first });
      expect(back.outcome).toBe("completed");
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
        "There is no backup to roll back to by default: no recorded update made the running deployment; pass --backup <id> to choose one",
      );
      expect(liveJobsOf(d, head)).toEqual([]);
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "B: with the rollback state files deleted and the oldest backup pruned, a published head never runs again",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0"] });
    try {
      d.services.schemas.set(join(d.sourcesDir, "v0.5.0"), SCHEMA_VERSION);
      const { head, backups } = await threeUpdates(d);
      // Back to before everything: nothing to cancel there, but H is collected.
      expect((await update(d, { rollback: true, backup: backups[0]! })).cancelledJobs).toEqual([]);
      const fourth = (await update(d, { to: "v0.5.0" })).backupId!;
      expect((await listBackups(d.backupsDir)).map((backup) => backup.id)).toEqual([
        fourth,
        ...backups.slice(1).reverse(),
      ]);
      forgetStates(d);
      // The step back from 0.5.0 is its own update; after that there is none (B2 and B3 were discarded).
      expect((await update(d, { rollback: true })).backupId).toBe(fourth);
      forgetStates(d);
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
        "There is no backup to roll back to by default: no recorded update made the running deployment; pass --backup <id> to choose one",
      );
      // An explicit jump into the discarded timeline, where manual-j is still queued.
      const jump = await update(d, { rollback: true, backup: backups[1]! });
      expect(jump.cancelledJobs?.map((job) => job.id)).toEqual(["manual-j"]);
      expect(liveJobsOf(d, head)).toEqual([]);
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "C: after --backup B1 then --backup B3, a plain rollback steps back to B2",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0", "0.4.0"] });
    try {
      const { head, backups } = await threeUpdates(d);
      await update(d, { rollback: true, backup: backups[0]! });
      expect((await update(d, { rollback: true, backup: backups[2]! })).outcome).toBe("completed");
      forgetStates(d);
      const step = await update(d, { rollback: true });
      expect(step.backupId).toBe(backups[1]);
      expect(step.cancelledJobs?.map((job) => job.id)).toEqual(["manual-j"]);
      expect(liveJobsOf(d, head)).toEqual([]);
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "a rollback is refused when the backup's source tree moved off the recorded commit",
  async () => {
    const d = await makeDeployment();
    try {
      const updated = await update(d);
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "local"],
        { cwd: d.oldRoot },
      );
      const moved = execFileSync("git", ["rev-parse", "HEAD"], { cwd: d.oldRoot, encoding: "utf8" }).trim();
      const backup = await readBackup(d.backupsDir, updated.backupId!);
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
        `The source tree of backup ${backup.id}, ${d.oldRoot}, is at ${moved.slice(0, 12)}, not at the recorded ${backup.previous.revision.slice(0, 12)}; check out ${backup.previous.revision} there first`,
      );
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test("a rollback's stop report describes the database it replaced and leaves out jobs it cancelled", () => {
  const job = (id: string, outcome: string) => ({
    id,
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha: "d".repeat(40),
    requestAuthority: "manual",
    leaseExpiresAt: "x",
    outcome,
    state: "FAILED",
    completionCode: "runtime_failure",
  });
  const report = renderState({
    format: 1,
    updaterProtocol: 2,
    id: "r1",
    kind: "rollback",
    phase: "done",
    outcome: "completed",
    settings: { backupsDir: "/nonexistent" } as UpdateState["settings"],
    runnerRoot: "/x",
    current: { sourceRoot: "/new", version: "0.2.0", revision: "a".repeat(40), schemaVersion: 93 },
    target: { sourceRoot: "/old", version: "0.1.0", revision: "b".repeat(40), schemaVersion: 82, tag: null },
    stoppedJobs: [job("j1", "failed_during_stop"), job("j2", "failed_during_stop")] as StoppedJob[],
    cancelledJobs: [
      {
        id: "j1",
        repositoryId: "repo-1",
        pullRequestNumber: 7,
        headSha: "d".repeat(40),
        requestAuthority: "manual",
        previousState: "QUEUED",
      },
    ],
    createdAt: "t",
    updatedAt: "t",
    history: [],
  });
  expect(report).toContain("in the database the rollback replaced:");
  expect(report).toContain("needs Retry: j2");
  expect(report).not.toContain("needs Retry: j1");
});

const publishedHeadsFile = (d: Deployment): string => join(d.backupsDir, "published-heads.jsonl");

test(
  "pruning keeps the running deployment's whole parent chain, so 0.1.0 stays reachable",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0"] });
    try {
      for (const version of ["0.2.0", "0.3.0"])
        d.services.schemas.set(join(d.sourcesDir, `v${version}`), SCHEMA_VERSION);
      const first = (await update(d, { to: "v0.2.0" })).backupId!;
      expect((await update(d, { to: "v0.3.0" })).outcome).toBe("completed");
      expect((await update(d, { rollback: true })).outcome).toBe("completed");
      expect((await update(d, { to: "v0.3.0" })).outcome).toBe("completed");
      expect((await update(d, { rollback: true })).outcome).toBe("completed");
      const fourth = (await update(d, { to: "v0.3.0" })).backupId!;
      expect((await readBackup(d.backupsDir, fourth)).parent).toBe(first);
      expect((await listBackups(d.backupsDir)).map((backup) => backup.id)).toContain(first);
      expect((await update(d, { rollback: true })).backupId).toBe(fourth);
      expect((await update(d, { rollback: true })).backupId).toBe(first);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "a torn last line of the published-heads file is cut off; a corrupt earlier line refuses before anything stops",
  async () => {
    const d = await makeDeployment({ versions: ["0.1.0", "0.2.0", "0.3.0", "0.4.0"] });
    try {
      const { head, backups } = await threeUpdates(d);
      writeFileSync(publishedHeadsFile(d), '{"repositoryId":"repo-1","pullRe');
      const first = await update(d, { rollback: true });
      expect(first.outcome).toBe("completed");
      const lines = () => readFileSync(publishedHeadsFile(d), "utf8").split("\n").filter(Boolean);
      expect(lines().map((line) => (JSON.parse(line) as { headSha: string }).headSha)).toEqual([head]);
      // A second rollback that collects the same head does not append it again.
      expect((await update(d, { rollback: true })).outcome).toBe("completed");
      expect(lines()).toHaveLength(1);
      writeFileSync(publishedHeadsFile(d), `garbage\n${lines()[0]}\n`);
      const before = [...d.services.events];
      for (const options of [{ rollback: true, backup: backups[0]! }, {}])
        await expect(runUpdateCommand({ yes: true, ...options }, d.deps())).rejects.toThrow(
          `${publishedHeadsFile(d)} line 1 is not a JSON record`,
        );
      expect(d.services.events).toEqual(before);
      expect(d.services.units.get(CONTROL)!.active).toBe(true);
    } finally {
      d.cleanup();
    }
  },
  T * 2,
);

test(
  "after an update whose automatic rollback failed, a plain --rollback returns to that update's backup",
  async () => {
    const d = await makeDeployment();
    try {
      // The new control plane fails, and so does the old one when the rollback starts it.
      d.services.failStart = (unit) => unit === CONTROL;
      const failed = await update(d);
      expect(failed.outcome).toBe("rollback_failed");
      d.services.failStart = () => false;
      const back = await update(d, { rollback: true, foreground: false });
      expect(back.backupId).toBe(failed.backupId);
      expect(back.outcome).toBe("completed");
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

/**
 * Runs the installed launcher with `sh` as the operator's shell would, on a copy of the units'
 * environment file whose Bun is a script printing what it was given; returns that output.
 */
function runLauncher(d: Deployment, args: readonly string[]): string {
  const bun = join(d.root, "print-bun");
  writeFileSync(bun, '#!/bin/sh\nprintf \'%s\\n\' "$PARANG_ENV_FILE" "$@"\n', { mode: 0o755 });
  const envFile = join(d.root, "launcher.env");
  writeFileSync(envFile, `${readFileSync(d.envFile, "utf8")}PARANG_BUN_SOURCE="${bun}"\n`);
  return execFileSync("sh", [join(d.home, ".local", "bin", "parang"), ...args], {
    env: { PATH: process.env.PATH, HOME: d.home, PARANG_ENV_FILE: envFile },
    encoding: "utf8",
  });
}

test(
  "an update writes the parang launcher, which runs the deployed tree; a rollback leaves it running the restored one",
  async () => {
    const d = await makeDeployment();
    try {
      const launcher = join(d.home, ".local", "bin", "parang");
      expect(existsSync(launcher)).toBeFalse();
      const updated = await update(d);
      expect(updated.outcome).toBe("completed");
      expect(updated.launcher).toBe(`launcher ${launcher} written: parang runs the deployed version`);
      expect(renderState(updated)).toContain(`launcher ${launcher} written`);
      expect(readFileSync(launcher, "utf8")).toBe(readFileSync(LAUNCHER_SOURCE, "utf8"));
      expect(statSync(launcher).mode & 0o777).toBe(0o755);
      // It reads PARANG_SOURCE_ROOT at run time: the tree the update switched to.
      expect(runLauncher(d, ["review", "list", "two words"]).split("\n")).toEqual([
        join(d.root, "launcher.env"),
        join(d.newRoot, "src", "cli", "bin.ts"),
        "review",
        "list",
        "two words",
        "",
      ]);
      const rolledBack = await update(d, { rollback: true });
      expect(rolledBack.outcome).toBe("completed");
      expect(rolledBack.launcher).toBe(`launcher ${launcher} is current: parang runs the deployed version`);
      expect(runLauncher(d, ["status"]).split("\n")[1]).toBe(join(d.oldRoot, "src", "cli", "bin.ts"));
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "an update leaves a parang command that is not the launcher alone and says so",
  async () => {
    const d = await makeDeployment();
    try {
      const path = join(d.home, ".local", "bin", "parang");
      writeFileSync(path, "#!/bin/sh\necho another tool\n", { mode: 0o755 });
      const updated = await update(d);
      expect(updated.outcome).toBe("completed");
      expect(updated.launcher).toStartWith(`left ${path} alone: it is not Parang's launcher`);
      expect(renderState(updated)).toContain(`left ${path} alone`);
      expect(readFileSync(path, "utf8")).toBe("#!/bin/sh\necho another tool\n");
      // An edited launcher (it keeps its marker line) is Parang's and is replaced.
      writeFileSync(path, `${readFileSync(LAUNCHER_SOURCE, "utf8")}# edited\n`);
      expect(await ensureLauncher(path)).toBe("written");
      expect(readFileSync(path, "utf8")).toBe(readFileSync(LAUNCHER_SOURCE, "utf8"));
      expect(await ensureLauncher(path)).toBe("unchanged");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test("the launcher reads the environment file as systemd does and falls back to the stager's defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "parang-launcher-"));
  try {
    const bun = join(root, "my bun");
    writeFileSync(bun, '#!/bin/sh\nprintf \'%s\\n\' "$PARANG_ENV_FILE" "$@"\n', { mode: 0o755 });
    const run = (envText: string | undefined, environment: Record<string, string> = {}) => {
      const home = join(root, "home");
      mkdirSync(join(home, ".config", "parang"), { recursive: true });
      const envFile = join(home, ".config", "parang", "parang.env");
      if (envText === undefined) rmSync(envFile, { force: true });
      else writeFileSync(envFile, envText);
      return execFileSync("sh", [LAUNCHER_SOURCE, "a"], {
        env: { PATH: process.env.PATH, HOME: home, ...environment },
        encoding: "utf8",
      });
    };
    // Double quotes (as parang update writes a path with spaces), export, a commented line, the last line wins.
    expect(
      run(
        [
          "# PARANG_SOURCE_ROOT=/commented",
          "PARANG_SOURCE_ROOT=/first",
          `export PARANG_SOURCE_ROOT="/srv/my \\"tree\\" \\$x"  `,
          `PARANG_BUN_SOURCE='${bun}'`,
          "",
        ].join("\n"),
      ).split("\n"),
    ).toEqual([join(root, "home", ".config", "parang", "parang.env"), '/srv/my "tree" $x/src/cli/bin.ts', "a", ""]);
    // PARANG_ENV_FILE names another file, which the CLI is told about too.
    const other = join(root, "other.env");
    writeFileSync(other, `PARANG_SOURCE_ROOT=/other\nPARANG_BUN_SOURCE="${bun}"\n`);
    expect(run("", { PARANG_ENV_FILE: other }).split("\n").slice(0, 2)).toEqual([other, "/other/src/cli/bin.ts"]);
    // Without the settings, the stager's defaults; without the file, a clear error.
    mkdirSync(join(root, "home", ".bun", "bin"), { recursive: true });
    writeFileSync(join(root, "home", ".bun", "bin", "bun"), readFileSync(bun), { mode: 0o755 });
    expect(run("PARANG_DATABASE_PATH=/db\n").split("\n")[1]).toBe(
      join(root, "home", "coding", "parang", "src", "cli", "bin.ts"),
    );
    expect(() => run(undefined)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const state of ["RESERVED", "DISPATCHING", "RUNNING", "RESULT_ACCEPTED", "CANCELLING", "UNRESOLVED"])
  test(
    `cutover drain blocks ${state} even with --now and no live job lease`,
    async () => {
      const d = await makeDeployment();
      try {
        insertJob(d.databasePath, { id: "remote-job", head: "a".repeat(40), state: "COMPLETED" });
        withDatabase(d.databasePath, (database) => {
          database.exec(`INSERT INTO compute_environments (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
          VALUES ('remote','Remote','ssh',1,8,0,1,'{}','x','x')`);
          database
            .query(`INSERT INTO compute_environment_reservations
          (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,reserved_at,updated_at)
          VALUES ('remote-attempt','remote-job','remote',1,'{}',?,'x','x')`)
            .run(state);
        });
        const failed = await update(d, { now: true, waitTimeoutMs: 0 });
        expect(failed.outcome).toBe("failed");
        expect(failed.error).toContain("attempt:remote-attempt");
        expect(d.services.events).toEqual([]);
        expect(held(d)).toBe(0);
        expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(4);
        withDatabase(d.databasePath, (database) =>
          database.exec("UPDATE compute_environment_reservations SET state = 'RELEASED'"),
        );
        expect(withDatabase(d.databasePath, outstandingCompute)).toEqual([]);
        expect((await update(d)).outcome).toBe("completed");
      } finally {
        d.cleanup();
      }
    },
    T,
  );

for (const point of [
  "hold:saved",
  "hold:zero",
  "drained",
  "stop:worker",
  "stop:control",
  "backup:written",
  "backup",
  "switch:env",
  "switch:stager",
  "switch:reload",
])
  test(
    `v0.4.0 bootstrap interrupted before migration at ${point} restores the legacy target`,
    async () => {
      const d = await makeBaseDeployment();
      try {
        const crash = killAt(point);
        const { result } = await schedule(d, {}, d.deps({ checkpoint: crash.checkpoint }));
        await crash.killed;
        kill(d, stateOf(result).id);
        const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
        expect(recovered.outcome).toBe(point.startsWith("switch") ? "rolled_back" : "failed");
        expectSettled(d, "old");
        expect(withDatabase(d.databasePath, bootstrapTarget)).toBe(4);
        expect(
          withDatabase(d.databasePath, (database) =>
            database.query("SELECT name FROM sqlite_master WHERE name = 'compute_update_bootstrap'").get(),
          ),
        ).toBeNull();
      } finally {
        d.cleanup();
      }
    },
    T,
  );

for (const original of [null, 0, 4])
  test(
    `v0.4.0 bootstrap preserves original pause semantics (${original}) and requires local confirmation`,
    async () => {
      const d = await makeBaseDeployment({ concurrency: original });
      try {
        const state = await update(d);
        expect(state.outcome).toBe("completed");
        expect(state.savedConcurrency).toBe(original);
        expect(held(d, "operator_pause")).toBe(original === 0 ? 1 : 0);
        expect(held(d, "local_confirmation")).toBe(1);
        expect(held(d)).toBe(0);
        expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(0);
        expect(() => withDatabase(d.databasePath, bootstrapTarget)).toThrow("Legacy concurrency SQL");
      } finally {
        d.cleanup();
      }
    },
    T,
  );

for (const [original, final] of [
  [4, 0],
  [0, 6],
] as const)
  for (const point of [
    "completed",
    "stop:control",
    "bootstrap:saved",
    "bootstrap:reconciled",
    "backup",
    "start:control",
    "restoring:hold",
    "concurrency",
  ])
    test(
      `bootstrap final drain intent ${original}→${final} survives ${point} and local confirmation`,
      async () => {
        const d = await makeBaseDeployment({ concurrency: original });
        try {
          const crash = killAt(point);
          const { runner } = await schedule(
            d,
            {},
            d.deps({
              checkpoint: async (step) => {
                if (step === "hold:zero") {
                  expect(d.services.units.get(CONTROL)!.active).toBe(true);
                  const id = readUpdateHold(d.stateDir)!.id;
                  writeFileSync(join(d.stateDir, `${id}.concurrency`), `${final}\n`);
                }
                if (step === "start:control") {
                  expect(held(d, "operator_pause")).toBe(final === 0 ? 1 : 0);
                  expect(held(d, "local_confirmation")).toBe(1);
                  expect(held(d)).toBe(1);
                }
                await crash.checkpoint(step);
              },
            }),
          );
          let state: UpdateState;
          if (point === "completed") state = await runner();
          else {
            await crash.killed;
            kill(d);
            state = stateOf(await runUpdateCommand({ status: true }, d.deps()));
          }
          if (["stop:control", "bootstrap:saved", "bootstrap:reconciled", "backup"].includes(point)) {
            expect(state.outcome).toBe("failed");
            expectSettled(d, "old", final);
            // A new bootstrap after abort must preserve the same final operator intent.
            state = await update(d);
          }
          expect(state.outcome).toBe("completed");
          expect(held(d, "local_confirmation")).toBe(1);
          expect(held(d)).toBe(0);
          expect(existsSync(join(d.stateDir, `${state.id}.concurrency`))).toBe(false);
          const database = new ParangDatabase(d.databasePath);
          try {
            const store = new ComputeEnvironmentStore(database);
            const local = store.confirmLocal(1, { laneLimit: 3 });
            expect(
              store.recordObservation("local", {
                configurationRevision: local.revision,
                agentIncarnation: "confirmed-local",
                status: "ready",
                ready: true,
                compatible: true,
                reconciled: true,
                heartbeatAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              }),
            ).toBe(true);
            expect(store.admissionHold().reasons).toEqual(final === 0 ? ["operator_pause"] : []);
            expect(store.get("local")!.availableLanes).toBe(final === 0 ? 0 : 3);
          } finally {
            database.close();
          }
          expect(state.savedConcurrency).toBe(final);
          expect(held(d, "operator_pause")).toBe(final === 0 ? 1 : 0);
          const backup = await readBackup(d.backupsDir, state.backupId!);
          expect(backup.savedConcurrency).toBe(final);
          expect(
            withDatabase(join(d.backupsDir, state.backupId!, BACKUP_DATABASE), (database) =>
              database.query("SELECT saved_concurrency FROM compute_update_bootstrap").get(),
            ),
          ).toEqual({ saved_concurrency: final });
        } finally {
          d.cleanup();
        }
      },
      T,
    );

test(
  "bootstrap snapshots the last edit during old control-plane stop, not the drain value",
  async () => {
    const d = await makeBaseDeployment({ concurrency: 4 });
    try {
      d.services.onControlStop = () => {
        const id = readUpdateHold(d.stateDir)!.id;
        writeFileSync(join(d.stateDir, `${id}.concurrency`), "6\n");
      };
      const state = await update(
        d,
        {},
        d.deps({
          checkpoint: async (step) => {
            if (step !== "hold:zero") return;
            const id = readUpdateHold(d.stateDir)!.id;
            writeFileSync(join(d.stateDir, `${id}.concurrency`), "0\n");
          },
        }),
      );
      expect(state.outcome).toBe("completed");
      expect(state.savedConcurrency).toBe(6);
      expect(held(d, "operator_pause")).toBe(0);
      expect(held(d, "local_confirmation")).toBe(1);
      expect(held(d)).toBe(0);
    } finally {
      d.cleanup();
    }
  },
  T,
);

for (const corrupt of ["{", "null", "-1", "1.5", '"4"'])
  test(
    `bootstrap refuses corrupt final sidecar ${corrupt} without migrating or clearing a pause`,
    async () => {
      const d = await makeBaseDeployment({ concurrency: 0 });
      try {
        let resume!: () => void;
        const paused = new Promise<void>((resolve) => {
          resume = resolve;
        });
        let reached!: () => void;
        const stopped = new Promise<void>((resolve) => {
          reached = resolve;
        });
        const { result, runner } = await schedule(
          d,
          {},
          d.deps({
            checkpoint: async (step) => {
              if (step !== "stop:control") return;
              reached();
              await paused;
            },
          }),
        );
        await stopped;
        const id = stateOf(result).id;
        const sidecar = join(d.stateDir, `${id}.concurrency`);
        writeFileSync(sidecar, corrupt);
        resume();
        await expect(runner()).rejects.toThrow("Invalid legacy concurrency sidecar");
        expect(withDatabase(d.databasePath, schemaVersion)).toBe(105);
        expect(withDatabase(d.databasePath, bootstrapTarget)).toBe(0);
        expect(
          withDatabase(d.databasePath, (database) =>
            database.query("SELECT saved_concurrency FROM compute_update_bootstrap").get(),
          ),
        ).toEqual({ saved_concurrency: 0 });
        // Recovery remains closed until the operator repairs the unreadable intent.
        await expect(runUpdateCommand({ status: true }, d.deps())).rejects.toThrow(
          "Invalid legacy concurrency sidecar",
        );
        writeFileSync(sidecar, "0\n");
        const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
        expect(recovered.outcome).toBe("failed");
        expectSettled(d, "old", 0);
        expect((await update(d)).outcome).toBe("completed");
        expect(held(d, "operator_pause")).toBe(1);
        expect(held(d, "local_confirmation")).toBe(1);
      } finally {
        d.cleanup();
      }
    },
    T,
  );

for (const point of ["start:control", "start:worker"])
  test(
    `bootstrap interrupted after migration at ${point} repairs forward without cross-schema rollback`,
    async () => {
      const d = await makeBaseDeployment();
      try {
        const crash = killAt(point);
        const { result } = await schedule(d, {}, d.deps({ checkpoint: crash.checkpoint }));
        await crash.killed;
        kill(d, stateOf(result).id);
        const before = [...d.services.events];
        const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
        expect(recovered.outcome).toBe("completed");
        expect(recovered.error).toBeUndefined();
        expect(d.services.events.slice(before.length)).toEqual(
          point === "start:control" ? [`start ${WORKER} ${d.newRoot}`] : [],
        );
        expect(withDatabase(d.databasePath, schemaVersion)).toBe(SCHEMA_VERSION);
        expect(held(d)).toBe(0);
        expect(held(d, "local_confirmation")).toBe(1);
        expectSettled(d, "new");
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "a failed repair-forward remains retryable and a second recovery releases only the update hold",
  async () => {
    const d = await makeBaseDeployment();
    try {
      const crash = killAt("start:control");
      const { result } = await schedule(d, {}, d.deps({ checkpoint: crash.checkpoint }));
      await crash.killed;
      kill(d, stateOf(result).id);
      setHeld(d, "operator_pause", true);
      d.services.failStart = (unit, root) => unit === WORKER && root === d.newRoot;
      const first = stateOf(await runUpdateCommand({ status: true }, d.deps()));
      expect(first.phase).toBe("starting");
      expect(first.outcome).toBeUndefined();
      expect(first.error).toContain("repair forward failed");
      expect(held(d)).toBe(1);
      expect(held(d, "local_confirmation")).toBe(1);
      expect(held(d, "operator_pause")).toBe(1);
      d.services.failStart = () => false;
      const second = stateOf(await runUpdateCommand({ status: true }, d.deps()));
      expect(second.outcome).toBe("completed");
      expect(second.error).toBeUndefined();
      expect(held(d)).toBe(0);
      expect(held(d, "local_confirmation")).toBe(1);
      expect(held(d, "operator_pause")).toBe(1);
      expect(d.services.events.filter((event) => event.startsWith("stop "))).toEqual([
        `stop ${WORKER}`,
        `stop ${CONTROL}`,
      ]);
    } finally {
      d.cleanup();
    }
  },
  T,
);

for (const mismatch of ["revision", "schema", "backup"])
  test(
    `repair forward refuses ${mismatch} mismatch without changing services or holds`,
    async () => {
      const d = await makeBaseDeployment();
      try {
        const crash = killAt("start:control");
        const { result } = await schedule(d, {}, d.deps({ checkpoint: crash.checkpoint }));
        await crash.killed;
        const id = stateOf(result).id;
        kill(d, id);
        const state = await readState(d.stateDir, id);
        if (mismatch === "revision")
          await writeState(d.stateDir, { ...state, target: { ...state.target, revision: "f".repeat(40) } });
        if (mismatch === "schema")
          withDatabase(d.databasePath, (database) =>
            database.query("INSERT INTO schema_migrations VALUES (?, 'x')").run(SCHEMA_VERSION + 1),
          );
        if (mismatch === "backup") {
          const path = join(d.backupsDir, state.backupId!, "meta.json");
          const backup = JSON.parse(readFileSync(path, "utf8"));
          backup.target.revision = "f".repeat(40);
          writeFileSync(path, JSON.stringify(backup));
        }
        const before = [...d.services.events];
        const holds = withDatabase(d.databasePath, (database) =>
          database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
        );
        const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
        expect(recovered.phase).toBe("starting");
        expect(recovered.outcome).toBeUndefined();
        expect(recovered.error).toContain("repair forward blocked");
        expect(d.services.events).toEqual(before);
        expect(
          withDatabase(d.databasePath, (database) =>
            database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
          ),
        ).toEqual(holds);
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "bootstrap recovery in restoring_concurrency never writes a legacy scalar on schema106",
  async () => {
    const d = await makeBaseDeployment();
    try {
      const crash = killAt("restoring:hold");
      const { result } = await schedule(d, {}, d.deps({ checkpoint: crash.checkpoint }));
      await crash.killed;
      const id = stateOf(result).id;
      kill(d, id);
      expect((await readState(d.stateDir, id)).phase).toBe("restoring_concurrency");
      expect(held(d)).toBe(1);
      // A late write by the old daemon must not reach dashboard_settings on the new schema.
      writeFileSync(join(d.stateDir, `${id}.concurrency`), "9\n");
      withDatabase(d.databasePath, (database) => {
        database.exec(`CREATE TRIGGER reject_legacy_update BEFORE UPDATE ON dashboard_settings BEGIN SELECT RAISE(ABORT,'legacy scalar write'); END;
        CREATE TRIGGER reject_legacy_insert BEFORE INSERT ON dashboard_settings BEGIN SELECT RAISE(ABORT,'legacy scalar write'); END;
        CREATE TRIGGER reject_legacy_delete BEFORE DELETE ON dashboard_settings BEGIN SELECT RAISE(ABORT,'legacy scalar write'); END;`);
      });
      const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
      expect(recovered.phase).toBe("done");
      expect(recovered.outcome).toBe("completed");
      expect(held(d)).toBe(0);
      expect(held(d, "local_confirmation")).toBe(1);
      expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(0);
      expect(existsSync(join(d.stateDir, `${id}.concurrency`))).toBe(false);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "legacy initiating updater states are rejected by run, status and cancel before any mutation",
  async () => {
    const d = await makeDeployment();
    try {
      const completed = await update(d);
      const legacy = {
        ...completed,
        id: "legacy",
        updaterProtocol: undefined,
        outcome: undefined,
        phase: "holding",
      } as unknown as UpdateState;
      await writeState(d.stateDir, legacy);
      const before = [...d.services.events];
      const holds = withDatabase(d.databasePath, (database) =>
        database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
      );
      for (const options of [{ run: legacy.id }, { status: true, id: legacy.id }, { cancel: true, id: legacy.id }]) {
        await expect(runUpdateCommand(options, d.deps())).rejects.toThrow("Legacy updater state is unsupported");
        expect(d.services.events).toEqual(before);
        expect(
          withDatabase(d.databasePath, (database) =>
            database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
          ),
        ).toEqual(holds);
        expect(existsSync(join(d.stateDir, `${legacy.id}.cancel`))).toBe(false);
        expect((await readState(d.stateDir, legacy.id)).phase).toBe("holding");
      }
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "--rollback across the cutover is rejected before service, hold or database mutation",
  async () => {
    const d = await makeBaseDeployment();
    try {
      const completed = await update(d);
      const before = [...d.services.events];
      const env = readFileSync(d.envFile, "utf8");
      const holds = withDatabase(d.databasePath, (database) =>
        database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
      );
      await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
        "Rollback across the compute-environment schema cutover",
      );
      expect(d.services.events).toEqual(before);
      expect(readFileSync(d.envFile, "utf8")).toBe(env);
      expect(withDatabase(d.databasePath, schemaVersion)).toBe(SCHEMA_VERSION);
      expect(
        withDatabase(d.databasePath, (database) =>
          database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
        ),
      ).toEqual(holds);
      const { outcome: _completedOutcome, ...unfinished } = completed;
      const forged: UpdateState = {
        ...unfinished,
        id: "cross-schema",
        kind: "rollback",
        phase: "scheduled",
        current: completed.target,
        target: { ...completed.current, tag: null },
      };
      await writeState(d.stateDir, forged);
      await expect(runUpdateCommand({ run: forged.id }, d.deps())).rejects.toThrow(
        "Rollback across the compute-environment schema cutover",
      );
      expect(d.services.events).toEqual(before);
      // Metadata cannot conceal a pre-cutover database copy.
      const metadataPath = join(d.backupsDir, completed.backupId!, "meta.json");
      const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
      metadata.previous.schemaVersion = SCHEMA_VERSION;
      writeFileSync(metadataPath, JSON.stringify(metadata));
      await writeState(d.stateDir, {
        ...forged,
        id: "mislabeled-backup",
        target: { ...forged.target, schemaVersion: SCHEMA_VERSION },
      });
      await expect(runUpdateCommand({ run: "mislabeled-backup" }, d.deps())).rejects.toThrow(
        "Rollback across the compute-environment schema cutover",
      );
      expect(d.services.events).toEqual(before);
      expect(
        withDatabase(d.databasePath, (database) =>
          database.query("SELECT * FROM compute_admission_holds ORDER BY reason").all(),
        ),
      ).toEqual(holds);
    } finally {
      d.cleanup();
    }
  },
  T,
);

for (const point of ["hold:zero", "switch:reload", "start:control", "start:worker", "restoring:hold"])
  test(
    `v0.4.1 bootstrap recovery at ${point} preserves the final sidecar pause without cross-schema rollback`,
    async () => {
      const d = await makeBaseDeployment({ versions: ["0.4.1", "0.5.0"] });
      try {
        const crash = killAt(point);
        const { result } = await schedule(
          d,
          {},
          d.deps({
            checkpoint: async (step) => {
              if (step === "hold:zero") {
                const id = readUpdateHold(d.stateDir)!.id;
                writeFileSync(join(d.stateDir, `${id}.concurrency`), "0\n");
              }
              await crash.checkpoint(step);
            },
          }),
        );
        await crash.killed;
        kill(d, stateOf(result).id);
        const before = [...d.services.events];
        const recovered = stateOf(await runUpdateCommand({ status: true }, d.deps()));
        expect(recovered.current).toMatchObject({ version: "0.4.1", schemaVersion: 105 });
        expect(recovered.savedConcurrency).toBe(0);
        expect(existsSync(join(d.stateDir, `${recovered.id}.concurrency`))).toBe(false);
        if (point === "hold:zero" || point === "switch:reload") {
          expect(recovered.outcome).toBe(point === "hold:zero" ? "failed" : "rolled_back");
          expectSettled(d, "old", 0);
          expect(withDatabase(d.databasePath, bootstrapTarget)).toBe(0);
        } else {
          expect(recovered.outcome).toBe("completed");
          expect(recovered.error).toBeUndefined();
          expect(d.services.events.slice(before.length)).toEqual(
            point === "start:control" ? [`start ${WORKER} ${d.newRoot}`] : [],
          );
          expectSettled(d, "new");
          expect(held(d)).toBe(0);
          expect(held(d, "operator_pause")).toBe(1);
          expect(held(d, "local_confirmation")).toBe(1);
          expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(0);
          const backup = await readBackup(d.backupsDir, recovered.backupId!);
          expect(backup.previous).toMatchObject({ version: "0.4.1", schemaVersion: 105 });
          expect(backup.savedConcurrency).toBe(0);
          const events = [...d.services.events];
          await expect(runUpdateCommand({ rollback: true, yes: true }, d.deps())).rejects.toThrow(
            "Rollback across the compute-environment schema cutover",
          );
          expect(d.services.events).toEqual(events);
          expectSettled(d, "new");
          expect(held(d, "operator_pause")).toBe(1);
        }
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "v0.4.1 bootstrap runner and recovery reject unsupported source identities and --now without mutation",
  async () => {
    const d = await makeBaseDeployment({ versions: ["0.4.1", "0.5.0"] });
    try {
      const crash = killAt("hold:saved");
      const { result } = await schedule(d, {}, d.deps({ checkpoint: crash.checkpoint }));
      await crash.killed;
      kill(d, stateOf(result).id);
      const state = await readState(d.stateDir, stateOf(result).id);
      const events = [...d.services.events];
      const env = readFileSync(d.envFile, "utf8");
      const recorded = readFileSync(join(d.stateDir, `${state.id}.json`), "utf8");
      const invalid: UpdateState[] = [
        ...["0.3.0", "0.4.2", "0.4.1-rc.1", "0.4.1+custom"].map((version) => ({
          ...state,
          current: { ...state.current, version },
        })),
        ...["0.4.0", "0.4.1"].map((version) => ({
          ...state,
          current: { ...state.current, version, schemaVersion: 104 },
        })),
        { ...state, settings: { ...state.settings, now: true } },
      ];
      for (const candidate of invalid) {
        for (const run of [runUpdate, recoverUpdate]) {
          await expect(run({ ...d.deps(), stateDir: d.stateDir }, candidate)).rejects.toThrow(
            candidate.settings.now ? "--now is unsupported" : "only supported pre-cutover bootstrap",
          );
          expect(d.services.events).toEqual(events);
          expect(readFileSync(d.envFile, "utf8")).toBe(env);
          expect(readFileSync(join(d.stateDir, `${state.id}.json`), "utf8")).toBe(recorded);
          expect(withDatabase(d.databasePath, schemaVersion)).toBe(105);
          expect(withDatabase(d.databasePath, bootstrapTarget)).toBe(4);
          expect(
            withDatabase(d.databasePath, (database) =>
              database.query("SELECT name FROM sqlite_master WHERE name = 'compute_update_bootstrap'").get(),
            ),
          ).toBeNull();
        }
      }
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "bootstrap rejects --now and unsupported source releases before holding or stopping",
  async () => {
    for (const [version, now, schema] of [
      ["0.4.0", true, 105],
      ["0.4.1", true, 105],
      ["0.3.0", false, 105],
      ["0.4.2", false, 105],
      ["0.4.1-rc.1", false, 105],
      ["0.4.1+custom", false, 105],
      ["0.4.0", false, 104],
      ["0.4.1", false, 104],
    ] as const) {
      const d = await makeBaseDeployment({ versions: [version, "0.5.0"] });
      try {
        if (schema !== 105)
          withDatabase(d.databasePath, (database) =>
            database.exec("DELETE FROM schema_migrations WHERE version = 105"),
          );
        await expect(runUpdateCommand({ yes: true, now }, d.deps())).rejects.toThrow(
          now ? "--now is unsupported" : "only supported pre-cutover bootstrap",
        );
        expect(withDatabase(d.databasePath, schemaVersion)).toBe(schema);
        expect(
          withDatabase(d.databasePath, (database) =>
            database.query("SELECT max_concurrent_reviews FROM dashboard_settings WHERE id = 1").get(),
          ),
        ).toEqual({ max_concurrent_reviews: 4 });
        expect(d.services.events).toEqual([]);
      } finally {
        d.cleanup();
      }
    }
  },
  T,
);
