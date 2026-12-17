/**
 * #382 benchmark acceptance and deadline regressions (#057reg).
 *
 * Every fixture is synthetic: pure values, fake command runners, or a private `mkdtemp`
 * directory under the OS temporary directory that the test itself removes.
 */
import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  acquireLane,
  localHeldMarker,
  localHeldVerdict,
  releaseHeldRows,
  scratchFilesystem,
  signalBoundRunner,
  withScratchRoot,
} from "../scripts/benchmark-source.js";
import {
  AdjustableGate,
  acceptanceFailures,
  emptyCommandBreakdown,
  type JobResult,
  PreparationPermits,
  summarizeHeldCleanup,
  summarizeHeldIntegrity,
  summarizePhase,
} from "../scripts/source-workloads.js";
import type { CommandRequest, CommandResult, CommandRunner } from "../src/github-user/types.js";
import { controllerWorktreeMarker, controllerWorktreeMarkerName } from "../src/runtime/gjc-controller-worktree.js";

test("#382 refuses replaceable scratch parents before creating directories and accepts sticky temporary storage", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "parang-parent-"));
  const shared = join(fixture, "shared");
  const nested = join(shared, "nested");
  let calls = 0;
  const run = (path: string) => withScratchRoot(path, false, async () => ++calls);
  try {
    await mkdir(shared);
    await chmod(shared, 0o777);
    await expect(run(shared)).rejects.toThrow("scratch parent");
    await expect(run(nested)).rejects.toThrow("scratch parent");
    expect(await readdir(shared)).toEqual([]);
    await mkdir(nested, { mode: 0o700 });
    await chmod(shared, 0o770);
    await expect(run(nested)).rejects.toThrow("scratch parent");
    expect(calls).toBe(0);
    await chmod(shared, 0o1777);
    expect(await run(shared)).toBe(1);
    expect(await readdir(shared)).toEqual(["nested"]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#382 scratch filesystem follows the open directory across escaped and stacked mount points", () => {
  const info = [
    "10 1 8:1 / / rw - ext4 /dev/sda rw",
    "15 10 8:2 / /data/space\\040mount rw - xfs /dev/sdb rw",
    "150 15 0:9 / /data/space\\040mount rw - tmpfs tmpfs rw",
  ].join("\n");
  expect(scratchFilesystem("pos:\t0\nmnt_id:\t15\nino:\t10\n", info)).toBe("xfs");
  expect(scratchFilesystem("mnt_id: 150", info)).toBe("tmpfs");
  expect(scratchFilesystem("mnt_id: 1", info)).toBe("unknown");
  expect(scratchFilesystem("", info)).toBe("unknown");
  expect(scratchFilesystem("mnt_id: 15", `${info}\n${info}`)).toBe("unknown");
});

const job = (overrides: Partial<JobResult>): JobResult => ({
  sequence: 0,
  repositoryClass: "small",
  scenario: "new_pr",
  held: false,
  outcome: "ok",
  verified: true,
  arrivalMs: 0,
  permitWaitMs: 0,
  admissionWaitMs: 0,
  arrivalToAdmissionMs: 0,
  prepareMs: 0,
  materializeMs: 0,
  cleanupMs: null,
  finishedMs: 10,
  lockWaitMs: null,
  commands: emptyCommandBreakdown(),
  fetchObjectBytes: 0,
  metadataCalls: 0,
  cacheEntryPresentAtStart: null,
  seedCopied: null,
  directFetchFallback: null,
  footprint: null,
  measurementMs: 0,
  ...overrides,
});

/** Settles `promise` or reports it still pending after `ms`; a wait that never ends fails fast. */
async function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ state: "resolved"; value: T } | { state: "rejected"; error: unknown } | { state: "pending" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<{ state: "pending" }>((resolve) => {
    timer = setTimeout(() => resolve({ state: "pending" }), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ state: "resolved" as const, value }),
        (error: unknown) => ({ state: "rejected" as const, error }),
      ),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("#057reg held cleanup is part of acceptance", () => {
  const heldPhase = () => summarizePhase([job({ held: true })], 10);
  const intact = () => summarizeHeldIntegrity([{ outcome: "intact" }], 0);

  test("#057reg summarizeHeldCleanup counts each failed release by bounded reason", () => {
    expect(
      summarizeHeldCleanup(
        [
          { outcome: "released" },
          { outcome: "failed", reason: "Error:EBUSY" },
          { outcome: "failed", reason: "Error:EBUSY" },
        ],
        3.0004,
      ),
    ).toEqual({ attempted: 3, released: 1, failed: 2, reasons: { "failed:Error:EBUSY": 2 }, ms: 3 });
    expect(summarizeHeldCleanup([], 0)).toEqual({ attempted: 0, released: 0, failed: 0, reasons: {}, ms: 0 });
    expect(() => summarizeHeldCleanup([], Number.NaN)).toThrow(RangeError);
    expect(() => summarizeHeldCleanup([], -1)).toThrow(RangeError);
  });

  test("#057reg a failed held release fails acceptance even when the row was intact", () => {
    const heldCleanup = summarizeHeldCleanup([{ outcome: "failed", reason: "Error:EACCES" }], 1);
    expect(acceptanceFailures([{ summary: heldPhase(), heldIntegrity: intact(), heldCleanup }])).toMatchObject({
      failedJobs: 0,
      contaminatedHeld: 0,
      heldCheckErrors: 0,
      heldUnchecked: 0,
      heldCleanupFailures: 1,
      total: 1,
    });
  });

  test("#057reg a verified held row whose cleanup never ran fails acceptance", () => {
    const heldCleanup = summarizeHeldCleanup([], 0);
    expect(acceptanceFailures([{ summary: heldPhase(), heldIntegrity: intact(), heldCleanup }])).toMatchObject({
      heldCleanupFailures: 0,
      heldUncleaned: 1,
      total: 1,
    });
  });

  test("#057reg cleanup failures add to other failures across phases; a released row passes", () => {
    const released = summarizeHeldCleanup([{ outcome: "released" }], 1);
    expect(
      acceptanceFailures([{ summary: heldPhase(), heldIntegrity: intact(), heldCleanup: released }]),
    ).toMatchObject({ heldCleanupFailures: 0, heldUncleaned: 0, total: 0 });
    const contaminatedAndStuck = acceptanceFailures([
      {
        summary: heldPhase(),
        heldIntegrity: summarizeHeldIntegrity([{ outcome: "contaminated", reason: "marker" }], 0),
        heldCleanup: summarizeHeldCleanup([{ outcome: "failed", reason: "Error:EBUSY" }], 0),
      },
      { summary: heldPhase(), heldIntegrity: intact(), heldCleanup: released },
    ]);
    expect(contaminatedAndStuck).toMatchObject({ contaminatedHeld: 1, heldCleanupFailures: 1, total: 2 });
  });

  test("#057reg releaseHeldRows attempts every row after a failure and never swallows it", async () => {
    const calls: string[] = [];
    const busy = Object.assign(new Error("/private/path/should/not/leak"), { code: "EBUSY" });
    const summary = await releaseHeldRows([
      {
        cleanup: async () => {
          calls.push("first");
          throw busy;
        },
      },
      {
        cleanup: async () => {
          calls.push("second");
        },
      },
      {
        cleanup: async () => {
          calls.push("third");
          throw "not an error";
        },
      },
    ]);
    expect(calls).toEqual(["first", "second", "third"]);
    expect(summary).toMatchObject({
      attempted: 3,
      released: 1,
      failed: 2,
      reasons: { "failed:Error:EBUSY": 1, "failed:non_error": 1 },
    });
    expect(JSON.stringify(summary)).not.toContain("/private/path");
    expect(
      acceptanceFailures([
        {
          summary: summarizePhase(
            [job({ held: true }), job({ sequence: 1, held: true }), job({ sequence: 2, held: true })],
            10,
          ),
          heldIntegrity: summarizeHeldIntegrity(
            [{ outcome: "intact" }, { outcome: "intact" }, { outcome: "intact" }],
            0,
          ),
          heldCleanup: summary,
        },
      ]).total,
    ).toBe(2);
  });
});

describe("#057reg Local held rows check their custody marker", () => {
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);

  test("#057reg localHeldMarker is the marker createControllerWorktree writes for the lease", () => {
    const workspaceRoot = "/synthetic/run/controller";
    const leasePath = join(workspaceRoot, "parangbench-r1-pr7-ac0n1");
    expect(localHeldMarker({ workspaceRoot, leasePath, headSha, baseSha })).toEqual({
      path: join(leasePath, ".git", controllerWorktreeMarkerName),
      text: controllerWorktreeMarker({ workspaceRoot, checkoutName: basename(leasePath), headSha, baseSha }).text,
    });
  });

  /** An intact Local held checkout with its custody marker, in a private scratch the helper removes. */
  const withHeldCheckout = async (
    body: (fixture: {
      root: string;
      home: string;
      workspaceRoot: string;
      leasePath: string;
      base: string;
      input: Parameters<typeof localHeldVerdict>[1];
      marker: ReturnType<typeof localHeldMarker>;
    }) => Promise<void>,
  ) => {
    const scratch = await mkdtemp(join(tmpdir(), "parang-057reg-held-"));
    try {
      const root = await realpath(scratch);
      const home = join(root, "home");
      const workspaceRoot = join(root, "controller");
      const leasePath = join(workspaceRoot, "parangbench-r1-pr7-ac0n1");
      await mkdir(home, { mode: 0o700 });
      await mkdir(leasePath, { recursive: true, mode: 0o700 });
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Parang Bench",
        GIT_AUTHOR_EMAIL: "bench@example.invalid",
        GIT_COMMITTER_NAME: "Parang Bench",
        GIT_COMMITTER_EMAIL: "bench@example.invalid",
        GIT_AUTHOR_DATE: "1767225600 +0000",
        GIT_COMMITTER_DATE: "1767225600 +0000",
      };
      const git = (...args: string[]): string => {
        const result = Bun.spawnSync(["git", ...args], { cwd: leasePath, env, stdout: "pipe", stderr: "pipe" });
        if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]} failed: ${result.stderr.toString()}`);
        return result.stdout.toString().trim();
      };
      git("init", "--quiet");
      await writeFile(join(leasePath, "file.txt"), "synthetic\n");
      git("add", "file.txt");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD");
      await writeFile(join(leasePath, "file.txt"), "synthetic head\n");
      git("commit", "--quiet", "-am", "head");
      const head = git("rev-parse", "HEAD");
      const treeSha = git("rev-parse", "HEAD^{tree}");
      const input = { workspaceRoot, leasePath, headSha: head, baseSha: base, treeSha };
      const marker = localHeldMarker(input);
      await writeFile(marker.path, marker.text, { mode: 0o600 });

      await body({ root, home, workspaceRoot, leasePath, base, input, marker });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };

  test("#057reg a replaced or removed Local marker contaminates an otherwise intact held checkout", () =>
    withHeldCheckout(async ({ home, workspaceRoot, leasePath, base, input, marker }) => {
      expect(await localHeldVerdict(home, input)).toEqual({ outcome: "intact" });

      // Another attempt's marker: same layout, different custody.
      const foreign = controllerWorktreeMarker({
        workspaceRoot,
        checkoutName: basename(leasePath),
        headSha: base,
        baseSha: base,
      }).text;
      await writeFile(marker.path, foreign);
      expect(await localHeldVerdict(home, input)).toEqual({ outcome: "contaminated", reason: "marker" });

      await rm(marker.path);
      expect(await localHeldVerdict(home, input)).toEqual({ outcome: "contaminated", reason: "marker" });
      // The working tree and HEAD were never touched: only the marker decided the verdict.
      expect(await readFile(join(leasePath, "file.txt"), "utf8")).toBe("synthetic head\n");
    }));

  test("#057edge a Local marker replaced by a link to its exact bytes contaminates the held checkout", () =>
    withHeldCheckout(async ({ root, home, input, marker }) => {
      expect(await localHeldVerdict(home, input)).toEqual({ outcome: "intact" });

      // A link to a copy of the exact marker bytes is not custody: the runtime reader refuses it.
      const copy = join(root, "marker-copy");
      await writeFile(copy, marker.text, { mode: 0o600 });
      await rm(marker.path);
      await symlink(copy, marker.path);
      expect(await readFile(marker.path, "utf8")).toBe(marker.text);
      expect(await localHeldVerdict(home, input)).toEqual({ outcome: "contaminated", reason: "marker" });
      await rm(marker.path);
      await writeFile(marker.path, marker.text, { mode: 0o600 });
      expect(await localHeldVerdict(home, input)).toEqual({ outcome: "intact" });
    }));
});

describe("#057reg arrival-to-admission is reported apart from the lane wait", () => {
  test("#382 interrupted waits are elapsed time but not an admission", async () => {
    const gate = new AdjustableGate(0);
    const signal = new AbortController();
    const timing = { admissionWaitMs: 0, arrivalToAdmissionMs: null as number | null };
    const requested = performance.now() - 100;
    const pending = acquireLane(gate, signal.signal, timing, requested - 500, requested);
    signal.abort();
    await expect(pending).rejects.toThrow();
    expect(timing.admissionWaitMs).toBeGreaterThanOrEqual(100);
    expect(timing.arrivalToAdmissionMs).toBeNull();
    expect(gate.waiting).toBe(0);
    gate.setLimit(1);
    const release = await acquireLane(gate, new AbortController().signal, timing, requested - 500, requested);
    expect(timing.arrivalToAdmissionMs).toBeCloseTo(timing.admissionWaitMs + 500);
    release();
  });

  test("#057reg p50/p95 of arrival to admission cover permit wait and preparation, per class too", () => {
    // SSH-like rows: the lane gate is immediate, but admission comes after permit wait and preparation.
    const jobs = Array.from({ length: 20 }, (_, index) =>
      job({ sequence: index, admissionWaitMs: 0, permitWaitMs: 5, arrivalToAdmissionMs: (index + 1) * 10 }),
    );
    jobs.push(job({ sequence: 20, outcome: "failed", failure: "TimeoutError", arrivalToAdmissionMs: 9_999 }));
    const summary = summarizePhase(jobs, 1_000);
    expect(summary.latencyMs.admissionWait).toMatchObject({ count: 20, p50: 0, p95: 0 });
    expect(summary.latencyMs.arrivalToAdmission).toMatchObject({ count: 20, p50: 100, p95: 190, max: 200 });
    expect(summary.byRepositoryClass.small?.arrivalToAdmissionMs).toMatchObject({ count: 20, p50: 100, p95: 190 });
  });
});

describe("#057reg the job deadline bounds lane and resident waits", () => {
  test("#057reg an aborted lane wait rejects, leaves the queue and is never granted", async () => {
    const gate = new AdjustableGate(0);
    const controller = new AbortController();
    const reason = new DOMException("job deadline", "TimeoutError");
    const waiting = gate.acquire(controller.signal);
    expect(gate.waiting).toBe(1);
    controller.abort(reason);
    const settled = await settleWithin(waiting, 200);
    expect(settled).toEqual({ state: "rejected", error: reason });
    expect(gate.waiting).toBe(0);
    gate.setLimit(1);
    expect(gate.active).toBe(0);
    const next = await settleWithin(gate.acquire(), 200);
    expect(next.state).toBe("resolved");
    expect(gate.active).toBe(1);
  });

  test("#057reg an already-expired job never takes a lane", async () => {
    const gate = new AdjustableGate(1);
    const expired = AbortSignal.abort(new DOMException("job deadline", "TimeoutError"));
    const settled = await settleWithin(gate.acquire(expired), 200);
    expect(settled.state).toBe("rejected");
    expect(gate.active).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  test("#057reg a job timeout shorter than a zero-lane hold ends the lane wait", async () => {
    const gate = new AdjustableGate(0);
    const settled = await settleWithin(gate.acquire(AbortSignal.timeout(20)), 1_000);
    expect(settled.state).toBe("rejected");
    expect(settled.state === "rejected" && (settled.error as Error).name).toBe("TimeoutError");
    expect(gate.waiting).toBe(0);
  });

  test("#057reg an aborted resident permit wait rejects and never consumes a permit", async () => {
    const permits = new PreparationPermits(1, 1);
    const releaseFirst = await permits.acquire("repo-a");
    const controller = new AbortController();
    const waiting = permits.acquire("repo-a", controller.signal);
    const other = permits.acquire("repo-b");
    const reason = new DOMException("job deadline", "TimeoutError");
    controller.abort(reason);
    expect(await settleWithin(waiting, 200)).toEqual({ state: "rejected", error: reason });
    expect(permits.total).toBe(1);
    releaseFirst();
    await tick();
    // The aborted request is gone; the next live waiter gets the freed permit.
    expect(permits.total).toBe(1);
    const granted = await settleWithin(other, 200);
    expect(granted.state).toBe("resolved");
    if (granted.state === "resolved") granted.value();
    expect(permits.total).toBe(0);
  });

  test("#057reg an expired job never takes a resident permit", async () => {
    const permits = new PreparationPermits(1, 1);
    const settled = await settleWithin(permits.acquire("repo-a", AbortSignal.abort()), 200);
    expect(settled.state).toBe("rejected");
    expect(permits.total).toBe(0);
  });

  test("#057reg the SSH materialization runner carries the job signal into an unbounded checkout", async () => {
    const seen: CommandRequest[] = [];
    // Behaves like a checkout with `timeoutMs: null`: it ends only through its signal.
    const base: CommandRunner = (request) => {
      seen.push(request);
      return new Promise<CommandResult>((resolve) => {
        const done = () => resolve({ exitCode: null, stdout: "", stderr: "" });
        if (request.signal?.aborted) done();
        else request.signal?.addEventListener("abort", done, { once: true });
      });
    };
    const jobSignal = AbortSignal.timeout(20);
    const runner = signalBoundRunner(base, jobSignal);
    const own = new AbortController();
    const settled = await settleWithin(
      runner({
        command: "git",
        args: ["checkout", "--detach", "--force", "a".repeat(40)],
        env: {},
        timeoutMs: null,
        signal: own.signal,
      }),
      1_000,
    );
    expect(settled.state).toBe("resolved");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal).toBe(jobSignal);
    expect(seen[0]!.timeoutMs).toBeNull();
    expect(seen[0]!.args).toEqual(["checkout", "--detach", "--force", "a".repeat(40)]);
  });
});
