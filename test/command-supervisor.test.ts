import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { controllerWorktreeMarker, controllerWorktreeMarkerName } from "../src/runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import {
  acquireNativeFileLock,
  CommandNotStartedError,
  spawnSupervisedCommand,
} from "../src/runtime/native-child-process.js";
import { createSupervisedCommandRunner, isSupervisedCommandRunner } from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { cleanupLiveControllerWorktrees } from "../src/workers/cleanup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";

async function until(check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("supervisor fixture condition timed out");
}

function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

function openPipeTargets(): Set<string> {
  return new Set(
    fs.readdirSync("/proc/self/fd").flatMap((fd) => {
      try {
        const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
        return target.startsWith("pipe:[") ? [target] : [];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    }),
  );
}

test.each(["ENOENT", "ESRCH", "EACCES"])("supervisor liveness handles only disappearance code %s", (code) => {
  const error = Object.assign(new Error("procfs fixture"), { code });
  const read = spyOn(fs, "readFileSync").mockImplementation(() => {
    throw error;
  });
  try {
    if (code === "EACCES") expect(() => running(123)).toThrow(error);
    else expect(running(123)).toBeFalse();
  } finally {
    read.mockRestore();
  }
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "parang-supervisor-regression-"));
  const databasePath = join(root, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const settings = {
    id: "supervisor-repo",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
  };
  const repository = {
    ...settings,
    githubHost: "github.com",
    reviewConfigId: policyReviewConfigId(settings, "github.com"),
    policyDigest: gjcReviewPolicyDigest(),
  };
  repositories.upsertRepository(repository);
  const description = createDescriptionObservationV1({ title: "Crash safety", body: "Owned process drain" });
  const reviewIdentity = {
    baseSha: "b".repeat(40),
    reviewConfigId: repository.reviewConfigId,
    policyDigest: repository.policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, reviewIdentity);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken) throw new Error("expected running custody owner");
  const workspaceRoot = join(root, "workspaces");
  const checkoutName = "acme-widget-pr7-g1";
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha: job.headSha, baseSha: job.baseSha });
  const identity = {
    workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: job.headSha,
    baseSha: job.baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
  };
  const custody = repositories.controllerWorktrees;
  custody.reserve(identity);
  if (!custody.beginMaterialization(identity)) throw new Error("expected materializing custody");
  const checkout = join(workspaceRoot, checkoutName);
  await mkdir(checkout, { recursive: true });
  await writeFile(join(checkout, controllerWorktreeMarkerName), marker.text);
  await writeFile(join(checkout, "owned-content"), "still in use");
  if (!custody.markMaterialized(identity)) throw new Error("expected materialized custody");
  const executionId = custody.beginExecution(identity);
  const configPath = join(root, "config.toml");
  setLocalLaneLimit(repositories, 0);
  await writeFile(configPath, "[providers.github]\n");
  const retention = { required: false };
  return {
    root,
    databasePath,
    database,
    repositories,
    reviewIdentity,
    identity,
    custody,
    checkout,
    executionId,
    configPath,
    retention,
  };
}

async function worker(f: Awaited<ReturnType<typeof fixture>>, cwd: string) {
  const ready = join(f.root, "command-ready");
  const script = join(f.root, "foreground-worker.ts");
  await writeFile(
    script,
    `
import { acquireNativeFileLock } from ${JSON.stringify(new URL("../src/runtime/native-child-process.ts", import.meta.url).href)};
import { createSupervisedCommandRunner } from ${JSON.stringify(new URL("../src/runtime/production-command.ts", import.meta.url).href)};
const release = await acquireNativeFileLock(process.env.DATABASE, 0);
try {
  await createSupervisedCommandRunner(release.fd)({
    command: '/bin/sh', args: ['-c', 'trap "" TERM; printf "%s %s" "$$" "$PPID" > "$1"; while :; do sleep 1; done', 'owned-command', process.env.READY],
    env: process.env, cwd: process.env.CHECKOUT, timeoutMs: 5_000,
    executionCustody: { databasePath: process.env.DATABASE, executionId: process.env.EXECUTION },
  });
} finally { release(); }
process.exit(0);
`,
  );
  const child = Bun.spawn([process.execPath, script], {
    env: { ...process.env, DATABASE: f.databasePath, EXECUTION: f.executionId, CHECKOUT: cwd, READY: ready },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    await until(() => existsSync(ready) && readFileSync(ready, "utf8").trim().split(" ").length === 2);
    const [commandPid, supervisorPid] = readFileSync(ready, "utf8").split(" ").map(Number) as [number, number];
    return { child, output, commandPid, supervisorPid };
  } catch (error) {
    f.retention.required = true;
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    try {
      await until(() => f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName));
      await output;
      f.retention.required = false;
    } catch (drainError) {
      throw new AggregateError([error, drainError], `undrained fixture retained at ${f.root}`);
    }
    throw error;
  }
}

async function replacement(f: Awaited<ReturnType<typeof fixture>>) {
  const script = join(f.root, "replacement-worker.ts");
  await writeFile(
    script,
    `
import { runReviewWorker } from ${JSON.stringify(new URL("../src/cli/review-worker.ts", import.meta.url).href)};
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async () => { throw new Error('paused replacement must not execute'); },
  isWorktreeReclaimable: () => true,
});
// The cleanup is before the metrics listener; a reachable listener proves startup replay completed.
const ready = (async () => {
  for (let i = 0; i < 500; i++) {
    try { const r = await fetch('http://127.0.0.1:' + process.env.PARANG_WORKER_METRICS_PORT + '/metrics');
      if (r.ok) { process.kill(process.pid, 'SIGTERM'); return; }
    } catch {}
    await Bun.sleep(10);
  }
  throw new Error('replacement did not become ready');
})();
try { await Promise.race([running, ready]); await running; process.exit(0); }
catch(error) { console.error(String(error)); process.exit(2); }
`,
  );
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
  const port = probe.port;
  probe.stop(true);
  const child = Bun.spawn([process.execPath, script], {
    env: {
      ...process.env,
      CONFIG: f.configPath,
      PARANG_DATABASE_PATH: f.databasePath,
      PARANG_WORKSPACE_ROOT: f.identity.workspaceRoot,
      PARANG_WORKER_METRICS_PORT: String(port),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

for (const stage of ["materialized", "reaping-source", "reaping-quarantine"] as const) {
  test(`worker SIGKILL retains ${stage} until orphan descendants really drain, then restart reclaims`, async () => {
    const f = await fixture();
    let owned: Awaited<ReturnType<typeof worker>> | undefined;
    let supervisorStopped = false;
    try {
      let path = f.checkout;
      if (stage !== "materialized") {
        // Fault-inject an already-persisted grant: recovery must recheck drain even for old REAPING authority.
        const quarantine = `.reaping-${f.identity.checkoutName}-00000000-0000-4000-8000-000000000001`;
        f.database.sqlite
          .query("UPDATE controller_worktree_custody_v1 SET state = 'REAPING', quarantine_name = ?")
          .run(quarantine);
        if (stage === "reaping-quarantine") {
          path = join(f.identity.workspaceRoot, quarantine);
          await rename(f.checkout, path);
        }
      }
      owned = await worker(f, path);
      // Hold the trusted supervisor at a deterministic crash boundary rather than racing its 250ms grace.
      process.kill(owned.supervisorPid, "SIGSTOP");
      supervisorStopped = true;
      f.database.sqlite
        .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
        .run(f.identity.jobId);
      owned.child.kill("SIGKILL");
      await owned.child.exited;
      expect(running(owned.commandPid)).toBe(true);
      const blocked = await replacement(f);
      expect(blocked.code).toBe(2);
      expect(blocked.stderr).toContain("native file lock is unavailable");
      expect(existsSync(join(path, "owned-content"))).toBe(true);
      expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(false);
      process.kill(owned.supervisorPid, "SIGCONT");
      supervisorStopped = false;
      await until(() => f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName));
      expect(running(owned.commandPid)).toBe(false);
      const resumed = await replacement(f);
      expect(resumed).toMatchObject({ code: 0, stderr: "" });
      expect(existsSync(path)).toBe(false);
      expect(f.database.sqlite.query("SELECT state FROM controller_worktree_custody_v1").get()).toEqual({
        state: "RECLAIMED",
      });
    } finally {
      if (supervisorStopped && owned) process.kill(owned.supervisorPid, "SIGCONT");
      if (owned?.child.exitCode === null) owned.child.kill("SIGKILL");
      await owned?.child.exited;
      if (owned) {
        const commandPid = owned.commandPid;
        await until(() => !running(commandPid));
      }
      await owned?.output;
      f.database.close();
      if (!f.retention.required) await rm(f.root, { recursive: true, force: true });
    }
  }, 20_000);
}

test.each([
  "certified",
  "unknown",
  "blocked",
] as const)("startup materialization (%s) honors durable proof and active-job fences", async (mode) => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  try {
    f.database.sqlite.query("UPDATE controller_worktree_custody_v1 SET state = 'MATERIALIZING'").run();
    if (mode !== "unknown") {
      const originalOpen = fs.openSync;
      const open = spyOn(fs, "openSync").mockImplementation((path, flags, permissions) => {
        if (path === "/dev/null") throw new Error("fixture pre-helper failure");
        return originalOpen(path, flags, permissions);
      });
      try {
        const error = await createSupervisedCommandRunner(release.fd)({
          command: "/bin/true",
          args: [],
          env: process.env,
          executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
        }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(error).toBeInstanceOf(CommandNotStartedError);
        if (!(error instanceof CommandNotStartedError)) throw new Error("missing positive no-helper proof");
        expect(f.custody.recordExecutionNotStarted(f.identity, f.executionId)).toBe(true);
      } finally {
        open.mockRestore();
      }
    }
    f.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL").run();
    // A legacy row without description evidence is terminalized during startup
    // polling even at zero capacity. Use real admission for the live-job fence.
    const blocker =
      mode === "blocked"
        ? f.repositories.recordCiAndEnqueue(
            f.identity.repositoryId,
            7,
            "f".repeat(40),
            "PASSED",
            undefined,
            f.reviewIdentity,
          )
        : undefined;
    if (mode === "blocked") expect(blocker?.state).toBe("QUEUED");
    release();
    const restarted = await replacement(f);
    expect(restarted.code).toBe(0);
    // Only the unprovable materialization is kept, and named for the operator once as it is kept.
    expect(
      restarted.stderr
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line).message),
    ).toEqual(
      mode === "unknown"
        ? ["controller worktree preserved for operator release", "controller worktrees await operator release"]
        : [],
    );
    expect(f.database.sqlite.query("SELECT state FROM controller_worktree_custody_v1").get()).toEqual({
      state: mode === "certified" ? "RECLAIMED" : mode === "unknown" ? "PRESERVED" : "MATERIALIZING",
    });
    expect(existsSync(join(f.checkout, "owned-content"))).toBe(mode !== "certified");
    if (mode === "blocked") {
      if (!blocker) throw new Error("expected an admitted cleanup blocker");
      expect(f.repositories.getActiveReviewJobForHead(f.identity.repositoryId, 7, blocker.headSha)).toMatchObject({
        id: blocker.id,
        state: "QUEUED",
      });
      expect(f.repositories.cancelDashboardJob(blocker.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
      expect(await replacement(f)).toMatchObject({ code: 0, stderr: "" });
      expect(f.database.sqlite.query("SELECT state FROM controller_worktree_custody_v1").get()).toEqual({
        state: "RECLAIMED",
      });
      expect(existsSync(f.checkout)).toBe(false);
    }
  } finally {
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
}, 15_000);

test("supervisor SIGKILL leaves durable OPEN evidence that protects a still-live orphan after restart", async () => {
  const f = await fixture();
  let owned: Awaited<ReturnType<typeof worker>> | undefined;
  try {
    owned = await worker(f, f.checkout);
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(f.identity.jobId);
    process.kill(owned.supervisorPid, "SIGKILL");
    await owned.child.exited;
    expect(running(owned.commandPid)).toBe(true);
    // Unlike worker-only death, no surviving helper holds flock. Durable OPEN must independently refuse deletion.
    const restarted = await replacement(f);
    expect(restarted).toMatchObject({ code: 0, stderr: "" });
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(false);
    expect(existsSync(join(f.checkout, "owned-content"))).toBe(true);
    expect(f.database.sqlite.query("SELECT state FROM controller_worktree_custody_v1").get()).toEqual({
      state: "MATERIALIZED",
    });
  } finally {
    if (owned && running(owned.commandPid)) process.kill(-owned.commandPid, "SIGKILL");
    if (owned?.child.exitCode === null) owned.child.kill("SIGKILL");
    await owned?.child.exited;
    if (owned) {
      const commandPid = owned.commandPid;
      await until(() => !running(commandPid));
    }
    await owned?.output;
    f.database.close();
    if (!f.retention.required) await rm(f.root, { recursive: true, force: true });
  }
}, 15_000);

test("successful leader exit drains a setsid descendant that closes stdio and ignores TERM", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const ready = join(f.root, "detached-ready");
  const failures: unknown[] = [];
  try {
    const result = await createSupervisedCommandRunner(release.fd)({
      command: "/bin/sh",
      args: [
        "-c",
        `setsid /bin/sh -c 'trap "" TERM; read -r stat < /proc/$$/stat; printf "%s\\n%s" "$$" "$stat" > "$1"; exec >/dev/null 2>&1; while :; do sleep 1; done' owned-child "$1" & while [ ! -s "$1" ]; do sleep 0.01; done; exit 0`,
        "owned-leader",
        ready,
      ],
      env: process.env,
      cwd: f.checkout,
      timeoutMs: 5_000,
      executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
    });
    expect(result.exitCode).toBe(0);
    expect(running(Number(readFileSync(ready, "utf8").split("\n")[0]))).toBe(false);
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(true);
    expect(f.custody.claimOwnerCleanup(f.identity)).toBeDefined();
  } catch (error) {
    failures.push(error);
  }
  try {
    try {
      if (existsSync(ready)) {
        const [pidText, recordedStat] = readFileSync(ready, "utf8").split("\n");
        const pid = Number(pidText);
        const startTime = recordedStat?.slice(recordedStat.lastIndexOf(")") + 2).split(" ")[19];
        if (Number.isSafeInteger(pid) && pid > 0 && startTime !== undefined) {
          const sameExecution = (): boolean => {
            try {
              const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
              const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
              return fields[19] === startTime && fields[0] !== "Z";
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
              throw error;
            }
          };
          if (sameExecution()) process.kill(-pid, "SIGKILL");
          await until(() => !sameExecution());
        }
      }
      await until(() => f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName));
    } catch (error) {
      f.retention.required = true;
      failures.push(new Error(`undrained detached fixture retained at ${f.root}`, { cause: error }));
    }
  } finally {
    release();
    f.database.close();
    if (!f.retention.required) await rm(f.root, { recursive: true, force: true });
  }
  if (failures.length > 0) throw new AggregateError(failures, "detached fixture execution or drain failed");
}, 15_000);

test("worker close-only lock release cannot unlock a surviving supervisor; abort waits for drain", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const ready = join(f.root, "abort-ready");
  const aborter = new AbortController();
  const execution = createSupervisedCommandRunner(release.fd)({
    command: "/bin/sh",
    args: ["-c", 'trap "" TERM; echo $$ > "$1"; while :; do sleep 1; done', "owned-command", ready],
    env: process.env,
    signal: aborter.signal,
    cwd: f.checkout,
    timeoutMs: 5_000,
    executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
  });
  const settled = execution.then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await until(() => existsSync(ready));
    release();
    await expect(acquireNativeFileLock(f.databasePath, 0)).rejects.toThrow("unavailable");
    aborter.abort(new Error("fixture cancellation"));
    expect(await settled).toBeInstanceOf(Error);
    expect(running(Number(readFileSync(ready, "utf8")))).toBe(false);
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(true);
    const next = await acquireNativeFileLock(f.databasePath, 0);
    next();
  } finally {
    aborter.abort();
    await settled;
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
}, 15_000);

test("pre-aborted supervised requests retain their exact cause and certify no helper launch", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  try {
    const aborter = new AbortController();
    const reason = new DOMException("fixture already cancelled", "AbortError");
    aborter.abort(reason);
    const error = await createSupervisedCommandRunner(release.fd)({
      command: "/bin/true",
      args: [],
      env: process.env,
      signal: aborter.signal,
      executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(CommandNotStartedError);
    if (!(error instanceof CommandNotStartedError)) throw new Error("missing pre-launch classification");
    expect(error.cause).toBe(reason);
    expect(f.custody.recordExecutionNotStarted(f.identity, f.executionId)).toBe(true);
    expect(f.custody.claimOwnerCleanup(f.identity)).toBeDefined();
  } finally {
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each(["copied", "bound"] as const)("%s runner functions cannot inherit supervised capability", async (mode) => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  try {
    const original = createSupervisedCommandRunner(release.fd);
    const adapted =
      mode === "bound"
        ? original.bind(null)
        : Object.assign((...args: Parameters<typeof original>) => original(...args), original);
    expect(isSupervisedCommandRunner(original)).toBe(true);
    expect(isSupervisedCommandRunner(adapted)).toBe(false);
  } finally {
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "drop",
  "redirect",
] as const)("supervised preparation cannot %s the caller's execution receipt", async (mode) => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  try {
    const runner = createSupervisedCommandRunner(release.fd, (request) => ({
      command: request.command,
      args: request.args,
      env: request.env,
      ...(mode === "redirect"
        ? { executionCustody: { databasePath: join(f.root, "wrong.sqlite"), executionId: "wrong" } }
        : {}),
    }));
    const result = await runner({
      command: "/bin/true",
      args: [],
      env: process.env,
      timeoutMs: 2_000,
      executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
    });
    expect(result.exitCode).toBe(0);
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(true);
    expect(fs.existsSync(join(f.root, "wrong.sqlite"))).toBe(false);
  } finally {
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("native spawn attribute initialization stays inside its allocated storage", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const originalAlloc = Buffer.alloc;
  const guarded: { readonly backing: Buffer; readonly size: number }[] = [];
  const allocation = spyOn(Buffer, "alloc").mockImplementation((size, fill, encoding) => {
    // Keep native overruns inside a real allocation, making an undersized ABI buffer fail without corrupting the test runner.
    const backing = originalAlloc(size + 512);
    if (fill !== undefined) backing.fill(fill, 0, size, encoding);
    backing.fill(0xa5, size);
    guarded.push({ backing, size });
    return backing.subarray(0, size);
  });
  try {
    const result = await createSupervisedCommandRunner(release.fd)({
      command: "/bin/true",
      args: [],
      env: process.env,
    });
    allocation.mockRestore();
    expect(result.exitCode).toBe(0);
    expect(guarded.length).toBeGreaterThan(0);
    for (const { backing, size } of guarded) expect(backing.subarray(size).every((byte) => byte === 0xa5)).toBe(true);
  } finally {
    allocation.mockRestore();
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("supervisor startup failure closes each parent-owned descriptor only once", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const originalClose = fs.closeSync;
  const closed: number[] = [];
  const close = spyOn(fs, "closeSync").mockImplementation((fd) => {
    closed.push(fd);
    originalClose(fd);
  });
  try {
    const child = spawnSupervisedCommand({
      argv: ["/bin/true"],
      env: null as unknown as Record<string, string>,
      lockFd: release.fd,
    });
    await expect(child.exited).rejects.toThrow("supervisor command env is invalid");
    expect(closed.length).toBeGreaterThan(0);
    expect(new Set(closed).size).toBe(closed.length);
    await child.stdout.cancel();
    await child.stderr.cancel();
  } finally {
    close.mockRestore();
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("supervisor startup status waits asynchronously and accepts fragmented lines", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const originalRead = fs.readSync;
  let blocked = true;
  let blockedReads = 0;
  const read = spyOn(fs, "readSync").mockImplementation(((
    fd: number,
    buffer: NodeJS.ArrayBufferView,
    offset: number,
    length: number,
    position: fs.ReadPosition | null,
  ) => {
    if (blocked) {
      blockedReads++;
      throw Object.assign(new Error("fixture status unavailable"), { code: "EAGAIN" });
    }
    return originalRead(fd, buffer, offset, Math.min(length, 1), position);
  }) as typeof fs.readSync);
  try {
    const child = spawnSupervisedCommand({ argv: ["/bin/true"], env: process.env, lockFd: release.fd });
    expect(blockedReads).toBeGreaterThan(0);
    await Bun.sleep(30);
    blocked = false;
    expect(await child.exited).toBe(0);
    expect(child.pid).toBeGreaterThan(0);
    await child.stdout.cancel();
    await child.stderr.cancel();
  } finally {
    read.mockRestore();
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("cancelled output polling never reads a reused descriptor", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const marker = join(f.root, "reused-descriptor");
  await writeFile(marker, "unrelated data");
  const originalRead = fs.readSync;
  const outputFds = new Set<number>();
  const read = spyOn(fs, "readSync").mockImplementation(((
    fd: number,
    buffer: NodeJS.ArrayBufferView,
    offset: number,
    length: number,
    position: fs.ReadPosition | null,
  ) => {
    if (length === 64 * 1024) outputFds.add(fd);
    return originalRead(fd, buffer, offset, length, position);
  }) as typeof fs.readSync);
  const replacementFds: number[] = [];
  const child = spawnSupervisedCommand({ argv: ["/bin/sleep", "30"], env: process.env, lockFd: release.fd });
  try {
    await until(() => outputFds.size === 2);
    await child.stdout.cancel();
    await child.stderr.cancel();
    while (!Array.from(outputFds).every((fd) => replacementFds.includes(fd)) && replacementFds.length < 32)
      replacementFds.push(fs.openSync(marker, "r"));
    expect(Array.from(outputFds).every((fd) => replacementFds.includes(fd))).toBe(true);
    await Bun.sleep(80);
    for (const fd of outputFds) {
      const buffer = Buffer.alloc(14);
      expect(originalRead(fd, buffer, 0, buffer.length, null)).toBe(buffer.length);
      expect(buffer.toString()).toBe("unrelated data");
    }
  } finally {
    read.mockRestore();
    for (const fd of replacementFds) fs.closeSync(fd);
    child.kill();
    await child.exited.catch(() => undefined);
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "deadline",
  "abort",
  "read-error",
] as const)("stalled startup handles %s but retains custody until drain", async (mode) => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const helperPidFile = join(f.root, "stopped-helper.pid");
  const wrapper = join(f.root, "stopped-helper.sh");
  const sideEffect = join(f.root, "command-ran");
  const bun = process.execPath;
  await writeFile(
    wrapper,
    `#!/bin/sh\nprintf '%s' "$$" > ${JSON.stringify(helperPidFile)}\nkill -STOP "$$"\nexec ${JSON.stringify(bun)} "$@"\n`,
    { mode: 0o700 },
  );
  const controller = new AbortController();
  const originalRead = fs.readSync;
  let injected = false;
  const read =
    mode === "read-error"
      ? spyOn(fs, "readSync").mockImplementation(((
          fd: number,
          buffer: NodeJS.ArrayBufferView,
          offset: number,
          length: number,
          position: fs.ReadPosition | null,
        ) => {
          if (!injected && length === 64 * 1024) {
            injected = true;
            throw Object.assign(new Error("fixture output read error"), { code: "EIO" });
          }
          return originalRead(fd, buffer, offset, length, position);
        }) as typeof fs.readSync)
      : undefined;
  let helperPid: number | undefined;
  let result: Promise<unknown> | undefined;
  try {
    process.execPath = wrapper;
    try {
      result = createSupervisedCommandRunner(release.fd)({
        command: "/bin/sh",
        args: ["-c", 'printf ran > "$1"; sleep 30', "fixture-command", sideEffect],
        env: process.env,
        ...(mode === "deadline" ? { deadlineMs: Date.now() + 150 } : { signal: controller.signal }),
        executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
      });
    } finally {
      process.execPath = bun;
    }
    let settled = false;
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await until(() => existsSync(helperPidFile));
    helperPid = Number(readFileSync(helperPidFile, "utf8"));
    await until(() => readFileSync(`/proc/${helperPid}/stat`, "utf8").split(") ")[1]?.startsWith("T") === true);
    if (mode === "abort") controller.abort(new Error("fixture aborted"));
    await Bun.sleep(300);
    if (mode === "read-error") expect(injected).toBe(true);
    expect(settled).toBe(false);
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(false);
    release();
    await expect(acquireNativeFileLock(f.databasePath, 0)).rejects.toThrow("native file lock is unavailable");
    process.kill(helperPid, "SIGCONT");
    await expect(result).rejects.toThrow(
      mode === "deadline" ? "Command timed out" : mode === "abort" ? "fixture aborted" : "fixture output read error",
    );
    expect(existsSync(sideEffect)).toBe(false);
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(true);
  } finally {
    process.execPath = bun;
    if (helperPid !== undefined && running(helperPid)) process.kill(helperPid, "SIGCONT");
    if (result !== undefined) await result.catch(() => undefined);
    read?.mockRestore();
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
}, 15_000);

test("stdin acquisition failure releases pipes allocated before openSync", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const originalOpen = fs.openSync;
  let pipesBefore = new Set<string>();
  let pipesAtFailure: string[] = [];
  const open = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    if (path === "/dev/null") {
      pipesAtFailure = [...openPipeTargets()].filter((target) => !pipesBefore.has(target));
      throw new Error("fixture stdin open failed");
    }
    return originalOpen(path, flags, mode);
  });
  try {
    for (let attempt = 0; attempt < 10; attempt++) {
      pipesAtFailure = [];
      pipesBefore = openPipeTargets();
      expect(() => spawnSupervisedCommand({ argv: ["/bin/true"], env: process.env, lockFd: release.fd })).toThrow(
        CommandNotStartedError,
      );
      const remainingPipes = openPipeTargets();
      expect(pipesAtFailure.length).toBeGreaterThan(0);
      expect(pipesAtFailure.some((target) => remainingPipes.has(target))).toBeFalse();
    }
  } finally {
    open.mockRestore();
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("supervisor drops the credential stdin fd and detach truncates the shared memfd for every ancestor", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-stdin-channel-"));
  const lockFd = fs.openSync(join(root, "lock"), "w+");
  const canary = "PARANG-REVIEW-CANARY-STDIN-CHANNEL-4c1d";
  const script = join(root, "probe.ts");
  await writeFile(
    script,
    `
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
const canary = process.env.PROBE_CANARY;
let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch {}
const ppidOf = (pid: number): number => {
  const stat = readFileSync(\`/proc/\${pid}/stat\`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
};
function scan(): { pids: number[]; hits: { pid: number; fd: string; self: boolean }[]; holders: string[] } {
  const pids: number[] = [];
  const hits: { pid: number; fd: string; self: boolean }[] = [];
  const holders: string[] = [];
  let pid = process.pid;
  while (pid > 1) {
    pids.push(pid);
    let names: string[] = [];
    try { names = readdirSync(\`/proc/\${pid}/fd\`); } catch {}
    for (const fd of names) {
      let target = "";
      try { target = readlinkSync(\`/proc/\${pid}/fd/\${fd}\`); } catch { continue; }
      if (target.includes("parang-command-stdin")) holders.push(\`\${pid}:\${fd}\`);
      if (!target.includes("parang-command-stdin")) continue;
      let contents = "";
      try {
        if (!statSync(\`/proc/\${pid}/fd/\${fd}\`).isFile()) continue;
        contents = readFileSync(\`/proc/\${pid}/fd/\${fd}\`, "utf8");
      } catch {}
      if (contents.includes(canary)) hits.push({ pid, fd, self: pid === process.pid });
    }
    const next = ppidOf(pid);
    if (next === pid) break;
    pid = next;
  }
  return { pids, hits, holders };
}
const before = scan();
const { detachReviewStdin } = await import(process.env.PROBE_DETACH);
detachReviewStdin();
const after = scan();
let selfFd0 = "";
try { selfFd0 = readlinkSync("/proc/self/fd/0"); } catch {}
process.stdout.write(JSON.stringify({
  stdinHasCanary: stdin.includes(canary),
  selfFd0,
  trunc: stdin.includes(canary) ? "ok" : "missing",
  before,
  after,
  leaked: after.hits.length > 0,
}) + "\\n");
`,
  );
  const child = spawnSupervisedCommand({
    argv: ["/bin/sh", "-c", 'exec "$1" "$2"', "probe-shell", process.execPath, script],
    env: {
      PATH: "/usr/bin:/bin",
      PROBE_CANARY: canary,
      PROBE_DETACH: import.meta.resolve("../src/runtime/gjc-review-process.ts"),
    },
    lockFd,
    stdin: Buffer.from(`PARANG-REVIEW-CREDENTIALS 1\n{"token":"${canary}"}\nprobe prompt\n`),
  });
  try {
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(stderr).toBe("");
    const probe = JSON.parse(stdout) as {
      stdinHasCanary: boolean;
      selfFd0: string;
      trunc: string;
      before: { pids: number[]; hits: { pid: number; fd: string; self: boolean }[]; holders: string[] };
      after: { hits: unknown[]; holders: string[] };
      leaked: boolean;
    };
    expect(probe.stdinHasCanary).toBeTrue();
    expect(probe.trunc).toBe("ok");
    // The process's own stdin no longer names the memfd after detach.
    expect(probe.selfFd0).toBe("/dev/null");
    // The supervisor releases fd 6 before the command runs; only the command's
    // own fd 0 may still name the memfd, and detach empties it.
    expect(probe.before.hits.filter((hit) => !hit.self)).toEqual([]);
    expect(probe.before.holders.filter((holder) => !holder.startsWith(`${probe.before.pids[0]}:`))).toEqual([]);
    expect(probe.after.hits).toEqual([]);
    expect(probe.after.holders).toEqual([]);
    expect(probe.leaked).toBeFalse();
    expect(stdout).not.toContain(canary);
  } finally {
    fs.closeSync(lockFd);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("the supervisor helper inherits no host authority environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-supervisor-env-"));
  const lockFd = fs.openSync(join(root, "lock"), "w+");
  const key = "PARANG_TEST_SUPERVISOR_PARENT_SECRET";
  const previous = process.env[key];
  process.env[key] = "supervisor-parent-sentinel";
  try {
    const child = spawnSupervisedCommand({
      argv: ["/bin/sh", "-c", 'printf "config:%s\\n" "$PROBE_CONFIG_ENV"; tr "\\0" "\\n" < /proc/$PPID/environ'],
      env: { PATH: "/usr/bin:/bin", PROBE_CONFIG_ENV: "config-only" },
      lockFd,
    });
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(stdout).toContain("config:config-only");
    // The command environment still arrives through the supervisor config...
    expect(stdout).not.toContain("PROBE_CONFIG_ENV=config-only");
    // ...but the helper itself carries no credential-bearing parent environment.
    expect(stdout).not.toContain("supervisor-parent-sentinel");
    expect(stdout).toContain("PATH=");
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    fs.closeSync(lockFd);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("proven no-child launch failure records drain but missing proof never grants live cleanup", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  try {
    const failed = await createSupervisedCommandRunner(release.fd)({
      command: join(f.root, "missing-executable"),
      args: [],
      env: process.env,
      executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
    });
    expect(failed.exitCode).toBe(127);
    expect(f.custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(true);
    f.custody.beginExecution(f.identity);
    f.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL").run();
    const result = await cleanupLiveControllerWorktrees({
      workspaceRoot: f.identity.workspaceRoot,
      custody: f.custody,
      isWorktreeReclaimable: () => true,
    });
    expect(result.attempts).toMatchObject([{ outcome: "deferred" }]);
    expect(existsSync(join(f.checkout, "owned-content"))).toBe(true);
  } finally {
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
}, 15_000);

test("supervised analysis environments replace rather than overlay the credential-bearing parent environment", async () => {
  const f = await fixture();
  const release = await acquireNativeFileLock(f.databasePath, 0);
  const key = "PARANG_TEST_PARENT_ONLY_AUTHORITY";
  const previous = process.env[key];
  process.env[key] = "test-parent-only-sentinel";
  try {
    const result = await createSupervisedCommandRunner(release.fd)({
      command: process.execPath,
      args: ["-e", `process.stdout.write(process.env.${key} === undefined ? 'absent' : 'inherited')`],
      env: { PATH: process.env.PATH },
      cwd: f.checkout,
      timeoutMs: 5_000,
      executionCustody: { databasePath: f.databasePath, executionId: f.executionId },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("absent");
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    release();
    f.database.close();
    await rm(f.root, { recursive: true, force: true });
  }
}, 15_000);
