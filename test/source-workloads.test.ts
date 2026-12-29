import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withScratchRoot } from "../scripts/benchmark-source.js";
import {
  AdjustableGate,
  acceptanceFailures,
  advanceCapacity,
  buildSuite,
  capacityPlan,
  classifyGitArgs,
  commandLimitProfile,
  commitMark,
  compareRepeats,
  DEFAULT_SCENARIO_WEIGHTS,
  distribution,
  emptyCommandBreakdown,
  fastImportStream,
  fileContent,
  fixtureRefs,
  generateWorkload,
  gitLimitSettings,
  type JobResult,
  PreparationPermits,
  parseLaneSchedule,
  percentile,
  type RepeatSample,
  type RepositoryPlan,
  summarizeHeldCleanup,
  summarizeHeldIntegrity,
  summarizePhase,
  type WorkloadSpec,
} from "../scripts/source-workloads.js";

const spec = (overrides: Partial<WorkloadSpec> = {}): WorkloadSpec => ({
  name: "test",
  seed: 382,
  namespace: "t",
  pattern: "uniform",
  repositories: 4,
  jobsPerWindow: 30,
  windows: 2,
  skew: 1.1,
  classWeights: { small: 1, medium: 0, large: 0, very_large: 0 },
  scenarioWeights: DEFAULT_SCENARIO_WEIGHTS,
  heldProbability: 0.2,
  baseAdvanceProbability: 0.2,
  meanInterArrivalMs: 10,
  ...overrides,
});

/** Applies a fast-import stream to file trees, checking marks and parents along the way. */
function replayStream(repo: RepositoryPlan, chunks: Iterable<string>) {
  const text = [...chunks].join("");
  const blobs = new Map<number, string>();
  const commits = new Map<number, { parent?: number; merge?: number; tree: Map<string, number> }>();
  const refs = new Map<string, number>();
  let offset = 0;
  const line = (): string => {
    const end = text.indexOf("\n", offset);
    const value = text.slice(offset, end);
    offset = end + 1;
    return value;
  };
  const data = (): string => {
    const length = Number(/^data (\d+)$/.exec(line())![1]);
    const value = text.slice(offset, offset + length);
    offset += length;
    return value;
  };
  while (offset < text.length) {
    const command = line();
    if (command === "") continue;
    if (command === "blob") {
      const mark = Number(line().slice("mark :".length));
      blobs.set(mark, data());
      if (text[offset] === "\n") offset += 1;
    } else if (command.startsWith("reset ")) {
      const ref = command.slice("reset ".length);
      if (text.startsWith("from :", offset)) refs.set(ref, Number(line().slice("from :".length)));
    } else if (command.startsWith("commit ")) {
      const mark = Number(line().slice("mark :".length));
      expect(line()).toStartWith("author Parang Bench");
      expect(line()).toStartWith("committer Parang Bench");
      data();
      let parent: number | undefined;
      let merge: number | undefined;
      if (text.startsWith("from :", offset)) parent = Number(line().slice("from :".length));
      if (text.startsWith("merge :", offset)) merge = Number(line().slice("merge :".length));
      const tree = new Map(parent === undefined ? [] : commits.get(parent)!.tree);
      for (let entry = line(); entry !== ""; entry = line()) {
        const modify = /^M 100644 :(\d+) (.+)$/.exec(entry);
        if (modify) {
          expect(blobs.has(Number(modify[1]))).toBe(true);
          tree.set(modify[2]!, Number(modify[1]));
        } else {
          expect(entry).toStartWith("D ");
          expect(tree.delete(entry.slice(2))).toBe(true);
        }
      }
      commits.set(mark, {
        ...(parent === undefined ? {} : { parent }),
        ...(merge === undefined ? {} : { merge }),
        tree,
      });
    } else throw new Error(`Unexpected fast-import command: ${command}`);
  }
  expect(commits.size).toBe(repo.commits.length);
  return { blobs, commits, refs };
}

describe("workload generation", () => {
  test("is deterministic for a seed and changes with it", () => {
    const first = generateWorkload(spec());
    expect(JSON.stringify(generateWorkload(spec()))).toBe(JSON.stringify(first));
    expect(JSON.stringify(generateWorkload(spec({ seed: 383 })).jobs)).not.toBe(JSON.stringify(first.jobs));
  });

  test("references only commits that exist and keeps PR history consistent", () => {
    for (const pattern of ["uniform", "skew", "hot_one_hit", "stream", "cycle", "reversal"] as const) {
      const workload = generateWorkload(spec({ pattern, jobsPerWindow: 60 }));
      const seen = new Set<string>();
      for (const job of workload.jobs) {
        const repo = workload.repositories[job.repository]!;
        expect(job.repositoryClass).toBe(repo.repositoryClass);
        expect(job.head).toBeLessThan(repo.commits.length);
        expect(repo.baseHistory).toContain(job.base);
        const pull = repo.pulls.find((candidate) => candidate.number === job.pullRequest)!;
        expect(pull.revisions).toContain(job.head);
        const identity = `${job.repository}:${job.head}:${job.base}`;
        if (job.scenario === "retry") expect(seen.has(identity)).toBe(true);
        seen.add(identity);
      }
      for (const repo of workload.repositories)
        for (const op of repo.commits) {
          if (op.kind === "change" || op.kind === "merge") expect(op.parent).toBeLessThan(op.id);
          if (op.kind === "merge") expect(repo.commits[op.merge]!.kind).toBe("orphan");
        }
    }
  });

  test("exercises every scenario over a long sequence", () => {
    const scenarios = new Set(
      generateWorkload(spec({ jobsPerWindow: 400, windows: 1 })).jobs.map((job) => job.scenario),
    );
    expect(Object.keys(DEFAULT_SCENARIO_WEIGHTS).sort()).toEqual([...scenarios].sort());
  });

  test("splits windows with arrival offsets restarting per window", () => {
    const workload = generateWorkload(spec());
    for (const window of [0, 1]) {
      const jobs = workload.jobs.filter((job) => job.window === window);
      expect(jobs).toHaveLength(30);
      expect(jobs[0]!.arrivalOffsetMs).toBe(0);
      for (let index = 1; index < jobs.length; index += 1)
        expect(jobs[index]!.arrivalOffsetMs).toBeGreaterThanOrEqual(jobs[index - 1]!.arrivalOffsetMs);
    }
    expect(generateWorkload(spec({ meanInterArrivalMs: 0 })).jobs.every((job) => job.arrivalOffsetMs === 0)).toBe(true);
  });

  test("patterns shape repository demand", () => {
    const cycle = generateWorkload(spec({ pattern: "cycle", windows: 1 }));
    expect(cycle.jobs.map((job) => job.repository)).toEqual(cycle.jobs.map((_, index) => index % 4));

    const stream = generateWorkload(spec({ pattern: "stream", windows: 1, jobsPerWindow: 20 }));
    const order = stream.jobs.map((job) => job.repository);
    // Each repository receives one consecutive burst and is never seen again.
    expect(order).toEqual([...order].sort((left, right) => left - right));

    const hot = generateWorkload(spec({ pattern: "hot_one_hit", windows: 1, jobsPerWindow: 80 }));
    const counts = new Map<number, number>();
    for (const job of hot.jobs) counts.set(job.repository, (counts.get(job.repository) ?? 0) + 1);
    for (const [repository, count] of counts) if (repository !== 0) expect(count).toBe(1);
    expect(counts.get(0)! > 10).toBe(true);

    const reversal = generateWorkload(spec({ pattern: "reversal", windows: 1, jobsPerWindow: 400, skew: 2 }));
    const mostCommon = (jobs: typeof reversal.jobs) => {
      const tally = new Map<number, number>();
      for (const job of jobs) tally.set(job.repository, (tally.get(job.repository) ?? 0) + 1);
      return [...tally].sort((left, right) => right[1] - left[1])[0]![0];
    };
    expect(mostCommon(reversal.jobs.slice(0, 200))).toBe(0);
    expect(mostCommon(reversal.jobs.slice(200))).toBe(3);
  });

  test("hot_one_hit preflights the repository cap with an actionable --jobs bound", () => {
    for (const [windows, limit] of [
      [1, 511],
      [2, 255],
    ] as const) {
      const generate = (jobsPerWindow: number) =>
        generateWorkload(spec({ pattern: "hot_one_hit", windows, jobsPerWindow }));
      for (const jobs of [limit + 1, 2_000])
        expect(() => generate(jobs)).toThrow(new RegExp(`hot_one_hit.*512.*--jobs ${limit} `));
      const accepted = generate(limit);
      expect(accepted.jobs).toHaveLength(limit * windows);
      expect(accepted.repositories.length).toBeLessThanOrEqual(512);
    }
  });

  test("holdout suites use unseen identities and their own counts", () => {
    const options = {
      profile: "quick",
      patterns: ["uniform", "skew"],
      jobsPerWindow: 10,
      windows: 1,
      meanInterArrivalMs: 0,
    } as const;
    const development = buildSuite({ ...options, seed: 1, namespace: "d" });
    const holdout = buildSuite({ ...options, seed: 2, namespace: "h" });
    const names = (suite: typeof development) => new Set(suite.flatMap((w) => w.repositories.map((r) => r.name)));
    const overlap = [...names(development)].filter((name) => names(holdout).has(name));
    expect(overlap).toEqual([]);
    expect(
      development.every((w) =>
        w.repositories.every((r) => r.repositoryClass === "small" || r.repositoryClass === "medium"),
      ),
    ).toBe(true);
  });

  test("rejects unbounded or invalid specifications", () => {
    expect(() => generateWorkload(spec({ jobsPerWindow: 0 }))).toThrow(RangeError);
    expect(() => generateWorkload(spec({ jobsPerWindow: 1e9 }))).toThrow(RangeError);
    expect(() => generateWorkload(spec({ meanInterArrivalMs: Number.POSITIVE_INFINITY }))).toThrow(RangeError);
    expect(() => generateWorkload(spec({ namespace: "Bad-NS" }))).toThrow(RangeError);
    expect(() => generateWorkload(spec({ classWeights: { small: 0, medium: 0, large: 0, very_large: 0 } }))).toThrow(
      RangeError,
    );
  });
});

describe("fast-import stream", () => {
  const workload = generateWorkload(spec({ jobsPerWindow: 40, windows: 1 }));
  const repo = workload.repositories[0]!;

  test("is deterministic and reproduces every commit tree", () => {
    const first = [...fastImportStream(repo)].join("");
    expect([...fastImportStream(repo)].join("")).toBe(first);
    const { commits, refs } = replayStream(repo, [first]);
    for (const op of repo.commits) {
      const commit = commits.get(commitMark(op.id))!;
      if (op.kind === "root") expect(commit.tree.size).toBe(op.files);
      if (op.kind === "change" || op.kind === "merge") expect(commit.parent).toBe(commitMark(op.parent));
      if (op.kind === "merge") {
        expect(commit.merge).toBe(commitMark(op.merge));
        for (const path of commits.get(commitMark(op.merge))!.tree.keys()) expect(commit.tree.has(path)).toBe(true);
      }
    }
    for (const [ref, id] of fixtureRefs(repo)) expect(refs.get(ref)).toBe(commitMark(id));
    expect(refs.get("refs/heads/main")).toBe(commitMark(repo.baseHistory.at(-1)!));
  });

  test("content is unique per version and bounded by the byte limit", () => {
    expect(fileContent(repo, "src/d0/f0.txt", 0)).toBe(fileContent(repo, "src/d0/f0.txt", 0));
    expect(fileContent(repo, "src/d0/f0.txt", 1)).not.toBe(fileContent(repo, "src/d0/f0.txt", 0));
    expect(() => [...fastImportStream(repo, { maxBlobBytes: 1_000 })]).toThrow(RangeError);
  });

  test("imports into Git with identical commit IDs on every run", async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-workload-"));
    try {
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      };
      const importOnce = async (name: string): Promise<string> => {
        const gitDir = join(root, name);
        expect(await Bun.spawn(["git", "init", "--bare", "--quiet", gitDir], { env }).exited).toBe(0);
        const child = Bun.spawn(["git", "fast-import", "--quiet", "--date-format=raw"], {
          env: { ...env, GIT_DIR: gitDir },
          stdin: "pipe",
        });
        for (const chunk of fastImportStream(repo)) child.stdin.write(chunk);
        await child.stdin.end();
        expect(await child.exited).toBe(0);
        const fsck = Bun.spawn(["git", "fsck", "--strict", "--no-dangling"], { env: { ...env, GIT_DIR: gitDir } });
        expect(await fsck.exited).toBe(0);
        const refs = Bun.spawn(
          ["git", "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/pull"],
          {
            env: { ...env, GIT_DIR: gitDir },
            stdout: "pipe",
          },
        );
        return new Response(refs.stdout).text();
      };
      const first = await importOnce("first.git");
      expect(first).toContain("refs/heads/main");
      expect(await importOnce("second.git")).toBe(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("admission and capacity", () => {
  test("parses lane schedules and splits admissions between nonzero steps", () => {
    expect(parseLaneSchedule("10, 2,0,10")).toEqual([10, 2, 0, 10]);
    expect(() => parseLaneSchedule("10")).toThrow(RangeError);
    expect(() => parseLaneSchedule("0,10")).toThrow(RangeError);
    expect(() => parseLaneSchedule("10,x")).toThrow(RangeError);
    const plan = capacityPlan([10, 2, 0, 10], 20, 500);
    expect(plan).toEqual([
      { lanes: 10, untilAdmitted: 7 },
      { lanes: 2, untilAdmitted: 13 },
      { lanes: 0, holdMs: 500 },
      { lanes: 10 },
    ]);
    expect(advanceCapacity(plan, 0, 6)).toBe(0);
    expect(advanceCapacity(plan, 0, 13)).toBe(2);
    // A zero step only ends by its timer.
    expect(advanceCapacity(plan, 2, 100)).toBe(2);
    expect(advanceCapacity(plan, 3, 100)).toBe(3);
  });

  test("adjustable gate queues FIFO and never preempts when lowered", async () => {
    const gate = new AdjustableGate(1);
    const order: number[] = [];
    const first = await gate.acquire();
    const second = gate.acquire().then((release) => {
      order.push(2);
      return release;
    });
    const third = gate.acquire().then((release) => {
      order.push(3);
      return release;
    });
    await Bun.sleep(0);
    expect(order).toEqual([]);
    gate.setLimit(0);
    first();
    await Bun.sleep(0);
    expect(gate.active).toBe(0);
    expect(order).toEqual([]);
    gate.setLimit(2);
    (await second)();
    (await third)();
    expect(order).toEqual([2, 3]);
    expect(gate.active).toBe(0);
  });

  test("#057reg a queued 1,20,0,1 burst freezes grants after admission 8 until the zero-lane hold ends", async () => {
    const plan = capacityPlan([1, 20, 0, 1], 12, 500);
    expect(plan).toEqual([
      { lanes: 1, untilAdmitted: 4 },
      { lanes: 20, untilAdmitted: 8 },
      { lanes: 0, holdMs: 500 },
      { lanes: 1 },
    ]);
    let step = 0;
    let admitted = 0;
    // The admission is counted when the gate grants the permit, not when the grantee resumes.
    const gate = new AdjustableGate(plan[0]!.lanes, () => {
      admitted += 1;
      const next = advanceCapacity(plan, step, admitted);
      if (next === step) return;
      step = next;
      gate.setLimit(plan[step]!.lanes);
    });
    const permits: ((() => void) | undefined)[] = Array.from({ length: 12 }, () => undefined);
    const order: number[] = [];
    const pending = Array.from({ length: 12 }, (_, index) =>
      gate.acquire().then((release) => {
        permits[index] = release;
        order.push(index + 1);
      }),
    );
    const granted = (): number[] => permits.flatMap((permit, index) => (permit ? [index + 1] : []));
    await Bun.sleep(0);
    expect(admitted).toBe(1);
    expect(granted()).toEqual([1]);
    for (const index of [0, 1]) {
      permits[index]!();
      await pending[index + 1];
      expect(admitted).toBe(index + 2);
    }
    // Releasing #3 grants #4, which opens 20 lanes; the synchronous drain must stop at #8's quota.
    permits[2]!();
    expect(admitted).toBe(8);
    await Promise.resolve();
    expect(step).toBe(2);
    expect(gate.limit).toBe(0);
    expect(gate.active).toBe(5);
    expect(gate.waiting).toBe(4);
    expect(granted()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const index of [3, 4, 5, 6, 7]) permits[index]!();
    await Bun.sleep(0);
    // Free lanes during the zero-lane hold still grant nothing: #9 has no permit before the hold ends.
    expect(gate.active).toBe(0);
    expect(gate.waiting).toBe(4);
    expect(admitted).toBe(8);
    expect(permits[8]).toBeUndefined();
    step = advanceCapacity(plan, step + 1, admitted);
    expect(step).toBe(3);
    gate.setLimit(plan[step]!.lanes);
    await Bun.sleep(0);
    expect(admitted).toBe(9);
    expect(granted()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(gate.active).toBe(1);
    expect(gate.waiting).toBe(3);
    for (const index of [8, 9, 10]) {
      permits[index]!();
      await Bun.sleep(0);
      expect(admitted).toBe(index + 2);
    }
    permits[11]!();
    await Promise.all(pending);
    expect(order).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(gate.active).toBe(0);
  });

  test("preparation permits share one host pool across repositories", async () => {
    // One repository may hold every host permit; a fifth request waits in the shared pool.
    const permits = new PreparationPermits(4);
    const releases = [
      await permits.acquire(),
      await permits.acquire(),
      await permits.acquire(),
      await permits.acquire(),
    ];
    expect(permits.total).toBe(4);
    let fifth = false;
    const pending = permits.acquire().then((release) => {
      fifth = true;
      return release;
    });
    await Bun.sleep(0);
    expect(fifth).toBe(false);
    releases[0]!();
    const releaseFifth = await pending;
    expect(fifth).toBe(true);
    expect(permits.total).toBe(4);
    for (const release of [...releases.slice(1), releaseFifth]) release();
    expect(permits.total).toBe(0);
  });
});

describe("summaries", () => {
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
    cleanupMs: 1,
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

  test("percentiles use nearest rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(
      percentile(
        Array.from({ length: 20 }, (_, index) => index + 1),
        95,
      ),
    ).toBe(19);
    expect(percentile([7], 95)).toBe(7);
    expect(() => percentile([1], 0)).toThrow(RangeError);
    expect(distribution([1, 2, 3, 4])).toEqual({ count: 4, p50: 2, p95: 4, max: 4, mean: 2.5 });
  });

  test("aggregates timings over successful jobs and counts failures by class", () => {
    const fetch = emptyCommandBreakdown();
    fetch.fetch = { count: 2, ms: 30 };
    const jobs = [
      job({
        sequence: 0,
        prepareMs: 100,
        admissionWaitMs: 5,
        commands: fetch,
        fetchObjectBytes: 1_000,
        seedCopied: true,
        footprint: { files: 3, ownedBytes: 4_096, externallyLinkedBytes: 8_192 },
      }),
      job({
        sequence: 1,
        prepareMs: 300,
        admissionWaitMs: 15,
        repositoryClass: "medium",
        scenario: "retry",
        cleanupMs: null,
        held: true,
        cacheEntryPresentAtStart: true,
      }),
      job({
        sequence: 2,
        outcome: "failed",
        failure: "TimeoutError",
        prepareMs: 9_999,
        verified: false,
        directFetchFallback: true,
      }),
    ];
    const summary = summarizePhase(jobs, 2_000);
    expect(summary).toMatchObject({
      jobs: 3,
      ok: 2,
      failed: 1,
      held: 1,
      verificationFailures: 1,
      throughputJobsPerSecond: 1,
    });
    expect(summary.latencyMs.prepare).toEqual({ count: 2, p50: 100, p95: 300, max: 300, mean: 200 });
    expect(summary.latencyMs.cleanup.count).toBe(1);
    expect(summary.latencyMs.lockWait.count).toBe(0);
    expect(summary.byRepositoryClass.medium?.jobs).toBe(1);
    expect(summary.byScenario.retry?.prepareMs.p50).toBe(300);
    expect(summary.commands.fetch).toEqual({ count: 2, ms: 30 });
    expect(summary.fetchObjectBytes).toBe(1_000);
    expect(summary.cache).toEqual({ entryPresentAtStart: 1, seedCopied: 1, directFetchFallback: 1 });
    expect(summary.footprint).toEqual({ jobs: 1, files: 3, ownedBytes: 4_096, externallyLinkedBytes: 8_192 });
    expect(summary.failures).toEqual({ TimeoutError: 1 });
    expect(summarizePhase([], 0).throughputJobsPerSecond).toBeNull();
    expect(() => summarizePhase(jobs, Number.NaN)).toThrow(RangeError);
  });

  test("classifies Git commands after global options", () => {
    expect(classifyGitArgs(["--no-replace-objects", "-c", "protocol.allow=never", "fetch", "origin"])).toBe("fetch");
    expect(classifyGitArgs(["--git-dir=/x", "cat-file", "-e", "a"])).toBe("verify");
    expect(classifyGitArgs(["config", "--local", "--list"])).toBe("verify");
    expect(classifyGitArgs(["config", "gc.auto", "0"])).toBe("setup");
    expect(classifyGitArgs(["-c", "gc.autoDetach=false", "gc", "--auto"])).toBe("gc");
    expect(classifyGitArgs(["checkout", "--detach"])).toBe("checkout");
    expect(classifyGitArgs(["update-ref", "refs/x", "a"])).toBe("refs");
    expect(classifyGitArgs(["merge-tree"])).toBe("other");
  });

  test("summarizes waits per repository class, including failures and lock waits", () => {
    const jobs = [
      job({ sequence: 0, permitWaitMs: 2, admissionWaitMs: 5, lockWaitMs: 3 }),
      job({ sequence: 1, permitWaitMs: 0, admissionWaitMs: 20, lockWaitMs: null, held: true }),
      job({ sequence: 2, outcome: "failed", failure: "Error", admissionWaitMs: 900 }),
      job({ sequence: 3, repositoryClass: "large", admissionWaitMs: 40 }),
    ];
    const summary = summarizePhase(jobs, 1_000);
    expect(summary.byRepositoryClass.small).toMatchObject({ jobs: 3, ok: 2, failed: 1, held: 1 });
    expect(summary.byRepositoryClass.small?.waitMs).toMatchObject({ count: 2, p50: 10, max: 20 });
    expect(summary.byRepositoryClass.small?.admissionWaitMs.max).toBe(20);
    expect(summary.byRepositoryClass.small?.lockWaitMs.count).toBe(1);
    expect(summary.byRepositoryClass.large?.waitMs.p95).toBe(40);
    expect(summary.byRepositoryClass.medium).toBeUndefined();
    expect(summary.latencyMs.wait.max).toBe(40);
    expect(summary.heldOk).toBe(1);
  });

  test("held-row verdicts and every failure kind make acceptance fail", () => {
    const integrity = summarizeHeldIntegrity(
      [
        { outcome: "intact" },
        { outcome: "contaminated", reason: "objects" },
        { outcome: "contaminated", reason: "objects" },
        { outcome: "error", reason: "Error:ENOENT" },
      ],
      12.3456,
    );
    expect(integrity).toEqual({
      checked: 4,
      intact: 1,
      contaminated: 2,
      errors: 1,
      reasons: { "contaminated:objects": 2, "error:Error:ENOENT": 1 },
      ms: 12.346,
    });
    expect(() => summarizeHeldIntegrity([], -1)).toThrow(RangeError);

    const clean = summarizePhase([job({ held: true })], 10);
    const intact = summarizeHeldIntegrity([{ outcome: "intact" }], 0);
    const released = (rows: number) =>
      summarizeHeldCleanup(
        Array.from({ length: rows }, () => ({ outcome: "released" as const })),
        0,
      );
    expect(acceptanceFailures([{ summary: clean, heldIntegrity: intact, heldCleanup: released(1) }]).total).toBe(0);
    expect(acceptanceFailures([])).toMatchObject({ total: 0 });
    // A held job that was never re-verified is a failure, not a pass.
    expect(
      acceptanceFailures([{ summary: clean, heldIntegrity: summarizeHeldIntegrity([], 0), heldCleanup: released(0) }]),
    ).toMatchObject({
      heldUnchecked: 1,
      total: 1,
    });
    const failing = summarizePhase(
      [job({ outcome: "failed", failure: "Error" }), job({ sequence: 1, verified: false })],
      10,
    );
    expect(
      acceptanceFailures([
        { summary: failing, heldIntegrity: integrity, heldCleanup: released(4) },
        { summary: clean, heldIntegrity: intact, heldCleanup: released(1) },
      ]),
    ).toEqual({
      failedJobs: 1,
      verificationFailures: 1,
      contaminatedHeld: 2,
      heldCheckErrors: 1,
      heldUnchecked: 0,
      heldCleanupFailures: 0,
      heldUncleaned: 0,
      total: 5,
    });
  });

  test("compares repeats per phase without judging them", () => {
    const fetch = emptyCommandBreakdown();
    fetch.fetch = { count: 1, ms: 5 };
    const sample = (repeat: number, overrides: Partial<RepeatSample> = {}, jobs = [job({})]): RepeatSample => ({
      repeat,
      refsDigest: "a",
      wallMs: 100 + repeat * 10,
      summary: summarizePhase(jobs, 100),
      peak: { allocatedBytes: 1_000 * (repeat + 1), inodes: 10, processRssBytes: null, descendantRssBytes: null },
      ...overrides,
    });
    const same = compareRepeats([sample(2), sample(0), sample(1)]);
    expect(same).toMatchObject({
      repeats: 3,
      refsMatch: true,
      jobsMatch: true,
      outcomesMatch: true,
      commandCountsMatch: true,
      fetchObjectBytesMatch: true,
    });
    expect(same.metrics.wallMs).toEqual({ values: [100, 110, 120], min: 100, max: 120, spread: 20 });
    expect(same.metrics.peakAllocatedBytes?.values).toEqual([1_000, 2_000, 3_000]);
    expect(same.metrics.peakProcessRssBytes).toEqual({
      values: [null, null, null],
      min: null,
      max: null,
      spread: null,
    });
    expect(same.metrics["small.waitP95Ms"]?.values).toEqual([0, 0, 0]);

    const differing = compareRepeats([
      sample(0),
      sample(1, { refsDigest: "b" }, [job({ commands: fetch, fetchObjectBytes: 7 }), job({ outcome: "failed" })]),
    ]);
    expect(differing).toMatchObject({
      refsMatch: false,
      jobsMatch: false,
      outcomesMatch: false,
      commandCountsMatch: false,
      fetchObjectBytesMatch: false,
    });
    expect(differing.metrics["commands.fetch.count"]?.values).toEqual([0, 1]);
    expect(() => compareRepeats([])).toThrow(RangeError);
  });

  test("reports only the limit bounds a command actually carried", () => {
    expect(
      gitLimitSettings([
        "--no-replace-objects",
        "-c",
        "http.lowSpeedLimit=1000",
        "-c",
        "remote.origin.url=https://example.invalid/x.git",
        "-c",
        "gc.autoPackLimit=20",
        "fetch",
        "origin",
      ]),
    ).toEqual(["gc.autopacklimit=20", "http.lowspeedlimit=1000"]);
    expect(gitLimitSettings(["config", "fetch.unpackLimit", "1"])).toEqual(["fetch.unpacklimit=1"]);
    expect(gitLimitSettings(["config", "remote.origin.url", "/tmp/x"])).toEqual([]);
    expect(gitLimitSettings(["config", "--local", "--list"])).toEqual([]);
    expect(
      commandLimitProfile({
        command: "git",
        args: ["-c", "http.lowSpeedTime=240", "fetch"],
        timeoutMs: null,
        maxStdoutBytes: 16_384,
      }),
    ).toEqual({
      command: "git",
      commandClass: "fetch",
      timeoutMs: null,
      maxStdoutBytes: 16_384,
      maxStderrBytes: "default",
      output: "capture",
      gitLimits: ["http.lowspeedtime=240"],
    });
    expect(commandLimitProfile({ command: "gh", args: ["api"], timeoutMs: 30_000, discardOutput: true })).toMatchObject(
      { command: "gh", commandClass: null, timeoutMs: 30_000, output: "discard", gitLimits: [] },
    );
  });
});

describe("benchmark scratch root", () => {
  /** A caller-owned directory with a top-level and a nested marker, inside an isolated temp fixture. */
  const callerDirectory = async (fixture: string, name = "caller") => {
    const directory = join(fixture, name);
    await mkdir(join(directory, "nested"), { recursive: true });
    await writeFile(join(directory, "marker.txt"), "keep me");
    await writeFile(join(directory, "nested", "marker.txt"), "keep me too");
    return directory;
  };
  const expectMarkersIntact = async (directory: string, entries = ["marker.txt", "nested"]) => {
    expect((await readdir(directory)).sort()).toEqual(entries);
    expect(await readFile(join(directory, "marker.txt"), "utf8")).toBe("keep me");
    expect(await readFile(join(directory, "nested", "marker.txt"), "utf8")).toBe("keep me too");
  };
  const withFixture = async (body: (fixture: string) => Promise<void>) => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "parang-scratch-test-")));
    try {
      await body(fixture);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  };

  test("--root is only a parent: success removes the owned child and keeps the caller's files", () =>
    withFixture(async (fixture) => {
      const parent = await callerDirectory(fixture);
      let owned = "";
      const value = await withScratchRoot(parent, false, async (root) => {
        owned = root;
        expect(dirname(root)).toBe(parent);
        expect(root).not.toBe(parent);
        await mkdir(join(root, "fixtures"));
        await writeFile(join(root, "fixtures", "data"), "x");
        return 42;
      });
      expect(value).toBe(42);
      expect(await lstat(owned).catch(() => null)).toBeNull();
      await expectMarkersIntact(parent);
    }));

  test("failure still removes only the owned child", () =>
    withFixture(async (fixture) => {
      const parent = await callerDirectory(fixture);
      let owned = "";
      await expect(
        withScratchRoot(parent, false, async (root) => {
          owned = root;
          await writeFile(join(root, "partial"), "x");
          throw new Error("benchmark failed");
        }),
      ).rejects.toThrow("benchmark failed");
      expect(owned).not.toBe("");
      expect(await lstat(owned).catch(() => null)).toBeNull();
      await expectMarkersIntact(parent);
    }));

  test("a symlinked parent keeps the link and the target's files", () =>
    withFixture(async (fixture) => {
      const target = await callerDirectory(fixture, "target");
      const link = join(fixture, "link");
      await symlink(target, link, "dir");
      let owned = "";
      await withScratchRoot(link, false, async (root) => {
        owned = root;
        // The child is reported by its real path, under the link's target.
        expect(dirname(root)).toBe(target);
        await writeFile(join(root, "data"), "x");
      });
      expect(await lstat(owned).catch(() => null)).toBeNull();
      expect((await lstat(link)).isSymbolicLink()).toBeTrue();
      expect(await realpath(link)).toBe(target);
      await expectMarkersIntact(target);
      expect((await readdir(fixture)).sort()).toEqual(["link", "target"]);
    }));

  test("#057edge a symlinked parent retargeted during the run still removes the original child", () =>
    withFixture(async (fixture) => {
      const original = await callerDirectory(fixture, "original");
      const retarget = await callerDirectory(fixture, "retarget");
      const link = join(fixture, "link");
      await symlink(original, link, "dir");
      let owned = "";
      const value = await withScratchRoot(link, false, async (root) => {
        owned = root;
        expect(dirname(root)).toBe(original);
        await writeFile(join(root, "data"), "x");
        await rm(link);
        await symlink(retarget, link, "dir");
        return "done";
      });
      expect(value).toBe("done");
      expect(owned).not.toBe("");
      expect(await lstat(owned).catch(() => null)).toBeNull();
      await expectMarkersIntact(original);
      await expectMarkersIntact(retarget);
      expect(await realpath(link)).toBe(retarget);
      expect((await readdir(fixture)).sort()).toEqual(["link", "original", "retarget"]);
    }));

  test("concurrent runs under one parent get distinct children and never remove each other's or the caller's files", () =>
    withFixture(async (fixture) => {
      const parent = await callerDirectory(fixture);
      const failure = new Error("one run failed");
      const ready = [Promise.withResolvers<string>(), Promise.withResolvers<string>()] as const;
      const bothReady = Promise.all([ready[0].promise, ready[1].promise]);
      const inspected = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
      const bothInspected = Promise.all([inspected[0].promise, inspected[1].promise]);
      const run = (index: 0 | 1) => {
        const done = withScratchRoot(parent, false, async (root) => {
          await writeFile(join(root, "own"), root);
          ready[index].resolve(root);
          const paths = await bothReady;
          try {
            for (const path of paths) expect(await readFile(join(path, "own"), "utf8")).toBe(path);
          } finally {
            // Neither child can be removed while the other callback is still reading.
            inspected[index].resolve();
            await bothInspected;
          }
          if (index === 0) throw failure;
        });
        // Setup or writing can fail before the callback publishes its root.
        void done.catch(ready[index].reject);
        return done;
      };
      const first = run(0);
      const second = run(1);
      let roots: [string, string];
      let outcomes: [PromiseSettledResult<void>, PromiseSettledResult<void>];
      try {
        roots = await bothReady;
      } finally {
        outcomes = await Promise.allSettled([first, second]);
      }
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["rejected", "fulfilled"]);
      if (outcomes[0].status === "rejected") expect(outcomes[0].reason).toBe(failure);
      expect(new Set(roots).size).toBe(2);
      for (const root of roots) {
        expect(dirname(root)).toBe(parent);
        expect(await lstat(root).catch(() => null)).toBeNull();
      }
      await expectMarkersIntact(parent);
    }));

  test("--keep keeps the owned child; a missing parent is created and kept", () =>
    withFixture(async (fixture) => {
      const parent = await callerDirectory(fixture);
      const kept = await withScratchRoot(parent, true, async (root) => {
        await writeFile(join(root, "data"), "x");
        return root;
      });
      expect(await readFile(join(kept, "data"), "utf8")).toBe("x");
      await expectMarkersIntact(parent, ["marker.txt", "nested", kept.slice(parent.length + 1)].sort());

      const missing = join(fixture, "new", "parent");
      await withScratchRoot(missing, false, async (root) => {
        expect(dirname(root)).toBe(missing);
      });
      expect((await stat(missing)).isDirectory()).toBeTrue();
      expect(await readdir(missing)).toEqual([]);
    }));
});
