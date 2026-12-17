import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareDirectComputeSource } from "../src/runtime/compute-source-cache.js";
import { acquireNativeFileLock } from "../src/runtime/native-child-process.js";
import { linkReviewObjectFiles, runReviewObjectGit } from "../src/runtime/review-object-transfer.js";
import {
  createSourceObservationCollector,
  objectStoreFootprint,
  observeFetchedObjects,
  observeSourceEvent,
  observeSourcePhase,
  observeSourceTransfer,
  type SourceEvent,
  type SourceObservation,
  type SourceObservationSnapshot,
  type SourcePhase,
  type SourceRole,
  sourceOutcomeOf,
  sourcePhaseBucketsMs,
  sourcePhaseEnd,
  sourcePhaseStart,
} from "../src/runtime/source-observations.js";

const phaseCount = (snapshot: SourceObservationSnapshot, role: SourceRole, phase: SourcePhase, outcome?: string) =>
  snapshot.phases
    .filter(
      (series) =>
        series.role === role && series.phase === phase && (outcome === undefined || series.outcome === outcome),
    )
    .reduce((sum, series) => sum + series.count, 0);
const eventCount = (snapshot: SourceObservationSnapshot, role: SourceRole, event: SourceEvent) =>
  snapshot.events.find((entry) => entry.role === role && entry.event === event)?.count ?? 0;
const transfer = (snapshot: SourceObservationSnapshot, role: SourceRole, kind: string) =>
  snapshot.transfers.find((entry) => entry.role === role && entry.kind === kind);

test("roles are separate series and are never summed together", () => {
  const collector = createSourceObservationCollector();
  const local = collector.observation("local");
  const resident = collector.observation("ssh_resident");
  expect(local).toEqual({ observer: collector, role: "local" });
  local.observer.phase(local.role, "fetch", "ok", 3);
  resident.observer.phase(resident.role, "fetch", "ok", 7);
  resident.observer.phase(resident.role, "fetch", "ok", 9);
  observeSourceEvent(local, "seed_hit");
  observeSourceEvent(resident, "seed_hit", 4);
  observeSourceTransfer(local, "hardlink", 2, 20);
  observeSourceTransfer(resident, "hardlink", 1, 5);
  const snapshot = collector.snapshot();
  expect(snapshot.phases.map(({ role, phase, count, sumMs }) => ({ role, phase, count, sumMs }))).toEqual([
    { role: "local", phase: "fetch", count: 1, sumMs: 3 },
    { role: "ssh_resident", phase: "fetch", count: 2, sumMs: 16 },
  ]);
  expect(snapshot.events).toEqual([
    { role: "local", event: "seed_hit", count: 1 },
    { role: "ssh_resident", event: "seed_hit", count: 4 },
  ]);
  expect(snapshot.transfers).toEqual([
    { role: "local", kind: "hardlink", operations: 1, files: 2, bytes: 20 },
    { role: "ssh_resident", kind: "hardlink", operations: 1, files: 1, bytes: 5 },
  ]);
  expect(eventCount(snapshot, "controller_evidence", "seed_hit")).toBe(0);
});

test("a timed phase records ok, error and aborted outcomes and returns or rethrows unchanged", async () => {
  const collector = createSourceObservationCollector();
  const observation = collector.observation("controller_evidence");
  expect(await observeSourcePhase(observation, "verify", async () => 42)).toBe(42);
  const failure = new Error("verification failed");
  await expect(
    observeSourcePhase(observation, "verify", async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  const timeout = new DOMException("deadline", "TimeoutError");
  await expect(
    observeSourcePhase(observation, "verify", async () => {
      throw timeout;
    }),
  ).rejects.toBe(timeout);
  const aborter = new AbortController();
  aborter.abort(new Error("cancelled"));
  const ordinary = new Error("fails after cancellation");
  await expect(
    observeSourcePhase(
      observation,
      "verify",
      async () => {
        throw ordinary;
      },
      aborter.signal,
    ),
  ).rejects.toBe(ordinary);
  const snapshot = collector.snapshot();
  expect(phaseCount(snapshot, "controller_evidence", "verify", "ok")).toBe(1);
  expect(phaseCount(snapshot, "controller_evidence", "verify", "error")).toBe(1);
  expect(phaseCount(snapshot, "controller_evidence", "verify", "aborted")).toBe(2);
  expect(sourceOutcomeOf(new DOMException("stop", "AbortError"))).toBe("aborted");
  expect(sourceOutcomeOf("not an error")).toBe("error");
  // Manual start/end marks record the given outcome; an unstarted mark records nothing.
  sourcePhaseEnd(observation, "lock_wait", "bypassed", sourcePhaseStart(observation));
  sourcePhaseEnd(observation, "lock_wait", "ok", undefined);
  expect(phaseCount(collector.snapshot(), "controller_evidence", "lock_wait", "bypassed")).toBe(1);
  expect(phaseCount(collector.snapshot(), "controller_evidence", "lock_wait", "ok")).toBe(0);
});

test("raw samples are bounded per series while aggregates stay exact, and reset clears everything", () => {
  const collector = createSourceObservationCollector({ maxSamplesPerSeries: 2 });
  for (const duration of [0, 1, 1.5, 700, sourcePhaseBucketsMs.at(-1)! + 1])
    collector.phase("local", "fetch", "ok", duration);
  collector.phase("local", "fetch", "error", 4);
  collector.event("local", "fetch_failed");
  collector.transfer("local", "fetched", 1, 10);
  const [error, ok] = collector.snapshot().phases;
  expect(error).toMatchObject({ outcome: "error", count: 1, samplesMs: [4], droppedSamples: 0 });
  expect(ok).toMatchObject({
    outcome: "ok",
    count: 5,
    sumMs: 0 + 1 + 1.5 + 700 + sourcePhaseBucketsMs.at(-1)! + 1,
    minMs: 0,
    maxMs: sourcePhaseBucketsMs.at(-1)! + 1,
    samplesMs: [0, 1],
    droppedSamples: 3,
  });
  // Non-cumulative: 0 and 1 in the <=1 bucket, 1.5 in <=5, 700 in <=1000, the rest in +Inf.
  const expected = new Array<number>(sourcePhaseBucketsMs.length + 1).fill(0);
  expected[0] = 2;
  expected[1] = 1;
  expected[sourcePhaseBucketsMs.indexOf(1_000)] = 1;
  expected[sourcePhaseBucketsMs.length] = 1;
  expect(ok!.buckets).toEqual(expected);
  // A snapshot is a copy: later records do not change it.
  const before = collector.snapshot();
  collector.phase("local", "fetch", "ok", 2);
  expect(before.phases[1]!.count).toBe(5);
  collector.reset();
  expect(collector.snapshot()).toEqual({ bucketsMs: [...sourcePhaseBucketsMs], phases: [], events: [], transfers: [] });
  collector.phase("local", "fetch", "ok", 9);
  expect(collector.snapshot().phases[0]).toMatchObject({ count: 1, samplesMs: [9], droppedSamples: 0 });
  const none = createSourceObservationCollector({ maxSamplesPerSeries: 0 });
  none.phase("local", "seed", "ok", 3);
  expect(none.snapshot().phases[0]).toMatchObject({ count: 1, samplesMs: [], droppedSamples: 1 });
});

test("only fixed labels and finite non-negative values are accepted", () => {
  for (const maxSamplesPerSeries of [-1, 1.5, Number.NaN])
    expect(() => createSourceObservationCollector({ maxSamplesPerSeries })).toThrow("Invalid source sample bound");
  const collector = createSourceObservationCollector();
  const unknown = "/home/acme/widget.git" as never;
  expect(() => collector.phase(unknown, "fetch", "ok", 1)).toThrow("Unknown source observation role");
  expect(() => collector.phase("local", unknown, "ok", 1)).toThrow("Unknown source observation phase");
  expect(() => collector.phase("local", "fetch", unknown, 1)).toThrow("Unknown source observation outcome");
  expect(() => collector.event("local", unknown)).toThrow("Unknown source observation event");
  expect(() => collector.transfer("local", unknown, 1, 1)).toThrow("Unknown source observation transfer");
  expect(() => collector.observation(unknown)).toThrow("Unknown source observation role");
  expect(() => collector.phase("local", "fetch", "ok", -1)).toThrow("Invalid source observation duration");
  expect(() => collector.phase("local", "fetch", "ok", Number.POSITIVE_INFINITY)).toThrow(
    "Invalid source observation duration",
  );
  expect(() => collector.event("local", "seed_hit", -1)).toThrow("Invalid source observation count");
  expect(() => collector.transfer("local", "stream", -1, 0)).toThrow("Invalid source observation files");
  expect(() => collector.transfer("local", "stream", 0, Number.NaN)).toThrow("Invalid source observation bytes");
  // Rejected input leaves nothing behind, and the error names no rejected value.
  expect(collector.snapshot()).toMatchObject({ phases: [], events: [], transfers: [] });
  try {
    collector.event("local", unknown);
  } catch (error) {
    expect((error as Error).message).not.toContain("acme");
  }
});

test("without an observation the helpers only run the action", async () => {
  expect(sourcePhaseStart(undefined)).toBeUndefined();
  expect(await observeSourcePhase(undefined, "fetch", async () => "value")).toBe("value");
  const failure = new Error("unchanged");
  await expect(
    observeSourcePhase(undefined, "fetch", async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  // No object store is read: a missing directory would otherwise still be walked.
  expect(await observeFetchedObjects(undefined, "/nonexistent/source.git", async () => 7)).toBe(7);
  observeSourceEvent(undefined, "seed_hit");
  observeSourceTransfer(undefined, "stream", 1, 1);
  sourcePhaseEnd(undefined, "fetch", "ok", 0);
});

test("object store footprints count only pack and loose object files, and fetch growth is recorded even on failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-source-footprint-"));
  try {
    const objects = join(root, "objects");
    await mkdir(join(objects, "pack"), { recursive: true });
    await mkdir(join(objects, "ab"));
    await mkdir(join(objects, "info"));
    await writeFile(join(objects, "pack", "pack-1.pack"), "12345");
    await writeFile(join(objects, "pack", "tmp_pack_partial"), "ignored");
    await writeFile(join(objects, "ab", "cdef"), "123");
    await writeFile(join(objects, "info", "alternates"), "ignored");
    expect(await objectStoreFootprint(root)).toEqual({ files: 2, bytes: 8 });
    expect(await objectStoreFootprint(join(root, "missing"))).toEqual({ files: 0, bytes: 0 });
    const collector = createSourceObservationCollector();
    const observation = collector.observation("local");
    const failure = new Error("fetch broke after writing a pack");
    await expect(
      observeFetchedObjects(observation, root, async () => {
        await writeFile(join(objects, "pack", "pack-2.pack"), "1234567");
        throw failure;
      }),
    ).rejects.toBe(failure);
    await observeFetchedObjects(observation, root, async () => undefined);
    expect(collector.snapshot().transfers).toEqual([
      { role: "local", kind: "fetched", operations: 2, files: 1, bytes: 7 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The resident source cache fixture of compute-source-cache.test.ts, with names that must never reach a snapshot.
async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

async function residentFixture() {
  const root = await mkdtemp(join(tmpdir(), "parang-source-observed-"));
  const source = join(root, "source");
  await mkdir(source);
  await git(source, "init", "--quiet", "--initial-branch=main");
  await git(source, "config", "user.name", "Test");
  await git(source, "config", "user.email", "test@example.invalid");
  const commits: string[] = [];
  for (let commit = 0; commit < 4; commit += 1) {
    await writeFile(join(source, `history-${commit}.txt`), `${commit}\n`.repeat(4096));
    await git(source, "add", ".");
    await git(source, "commit", "--quiet", "-m", `history ${commit}`);
    commits.push(await git(source, "rev-parse", "HEAD"));
  }
  const gitDir = join(root, "controller.git");
  await git(source, "clone", "--bare", "--quiet", source, gitDir);
  return {
    root,
    gitDir,
    headSha: commits[3]!,
    baseSha: commits[1]!,
    cacheRoot: join(root, "remote-cache"),
    evidenceRoot: join(root, "remote-evidence"),
  };
}
type ResidentFixture = Awaited<ReturnType<typeof residentFixture>>;

function residentInput(f: ResidentFixture, attemptId: string) {
  return {
    cacheRoot: f.cacheRoot,
    evidenceRoot: f.evidenceRoot,
    attemptId,
    approvedHost: "github.com",
    identity: {
      host: "github.com",
      owner: "secretowner",
      name: "secretrepo",
      repositoryNodeId: "secret_node",
      pullRequestNumber: 1,
      headSha: f.headSha,
      baseSha: f.baseSha,
    },
    git: runReviewObjectGit,
    signal: new AbortController().signal,
    fetch: async (target: string) => {
      await linkReviewObjectFiles(f.gitDir, target, runReviewObjectGit, undefined, "copy");
      await runReviewObjectGit(target, "update-ref", "refs/parang/head", f.headSha);
      await runReviewObjectGit(target, "update-ref", "refs/parang/base", f.baseSha);
    },
  };
}

function expectNoSensitiveNames(snapshot: SourceObservationSnapshot, f: ResidentFixture, attempts: readonly string[]) {
  const text = JSON.stringify(snapshot);
  for (const secret of [f.root, f.headSha, f.baseSha, "secretowner", "secretrepo", "secret_node", ...attempts])
    expect(text).not.toContain(secret);
}

test("a real resident cache is observed cold, then warm, without changing what is prepared", async () => {
  const f = await residentFixture();
  try {
    const collector = createSourceObservationCollector();
    const observation = collector.observation("ssh_resident");
    const cold = await prepareDirectComputeSource({ ...residentInput(f, "attempt-cold-secret"), observation });
    let snapshot = collector.snapshot();
    expect(eventCount(snapshot, "ssh_resident", "cache_cold")).toBe(1);
    expect(eventCount(snapshot, "ssh_resident", "seed_hit")).toBe(0);
    expect(eventCount(snapshot, "ssh_resident", "writeback_published")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "seed_lock_wait", "ok")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "seed")).toBe(0);
    expect(phaseCount(snapshot, "ssh_resident", "verify", "ok")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "writeback_lock_wait", "ok")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "writeback", "ok")).toBe(1);
    // Each cache lock holder prunes once, and a published copy prunes again.
    expect(phaseCount(snapshot, "ssh_resident", "evict", "ok")).toBe(3);
    expect(phaseCount(snapshot, "ssh_resident", "prepare", "ok")).toBe(1);
    // Write-back copies every attempt object exactly once, by clone or by stream.
    const coldCopied =
      (transfer(snapshot, "ssh_resident", "reflink")?.files ?? 0) +
      (transfer(snapshot, "ssh_resident", "stream")?.files ?? 0);
    expect(coldCopied).toBeGreaterThan(0);
    expect(snapshot.phases.every((series) => series.role === "ssh_resident")).toBe(true);
    expectNoSensitiveNames(snapshot, f, ["attempt-cold-secret"]);

    collector.reset();
    const verifySeed = async (target: string) => {
      expect(await runReviewObjectGit(target, "rev-parse", "refs/parang/cache/head")).toBe(f.headSha);
    };
    const warm = await prepareDirectComputeSource({
      ...residentInput(f, "attempt-warm-secret"),
      observation,
      fetch: verifySeed,
    });
    snapshot = collector.snapshot();
    expect(eventCount(snapshot, "ssh_resident", "cache_cold")).toBe(0);
    expect(eventCount(snapshot, "ssh_resident", "seed_hit")).toBe(1);
    expect(eventCount(snapshot, "ssh_resident", "bypass_busy")).toBe(0);
    expect(phaseCount(snapshot, "ssh_resident", "seed", "ok")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "prepare", "ok")).toBe(1);
    const warmCopied =
      (transfer(snapshot, "ssh_resident", "reflink")?.files ?? 0) +
      (transfer(snapshot, "ssh_resident", "stream")?.files ?? 0);
    // The seed and the following write-back each copy objects; neither is a hard link.
    expect(warmCopied).toBeGreaterThan(coldCopied);
    expect(transfer(snapshot, "ssh_resident", "hardlink")).toBeUndefined();
    expectNoSensitiveNames(snapshot, f, ["attempt-warm-secret"]);

    // The same preparation without an observation yields the same graph.
    const plain = await prepareDirectComputeSource({ ...residentInput(f, "attempt-plain"), fetch: verifySeed });
    expect(warm.graph).toEqual(cold.graph);
    expect(plain.graph).toEqual(cold.graph);
    expect(await readdir(f.evidenceRoot)).toEqual(
      expect.arrayContaining(["attempt-cold-secret", "attempt-warm-secret", "attempt-plain"]),
    );
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a resident preparation failure is the same error with and without observation", async () => {
  const f = await residentFixture();
  try {
    const failure = new Error("fetch unavailable");
    const failing = (attemptId: string) => ({
      ...residentInput(f, attemptId),
      fetch: async () => {
        throw failure;
      },
    });
    await expect(prepareDirectComputeSource(failing("plain-failure"))).rejects.toBe(failure);
    const collector = createSourceObservationCollector();
    const observation = collector.observation("ssh_resident");
    await expect(prepareDirectComputeSource({ ...failing("observed-failure"), observation })).rejects.toBe(failure);
    const snapshot = collector.snapshot();
    expect(phaseCount(snapshot, "ssh_resident", "prepare", "error")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "prepare", "ok")).toBe(0);
    expect(eventCount(snapshot, "ssh_resident", "writeback_published")).toBe(0);
    expect(await readdir(f.evidenceRoot)).toEqual([]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a busy resident cache is bypassed for both the seed and the write-back while the review still prepares", async () => {
  const f = await residentFixture();
  try {
    await prepareDirectComputeSource(residentInput(f, "warm-up"));
    const release = await acquireNativeFileLock(join(f.cacheRoot, "cache.lock"), 0, { closeOnExec: true });
    const collector = createSourceObservationCollector();
    let fetched = false;
    try {
      await prepareDirectComputeSource({
        ...residentInput(f, "busy-secret"),
        observation: collector.observation("ssh_resident"),
        fetch: async (target) => {
          fetched = true;
          await residentInput(f, "busy-secret").fetch(target);
        },
      });
    } finally {
      release();
    }
    expect(fetched).toBe(true);
    const snapshot = collector.snapshot();
    expect(phaseCount(snapshot, "ssh_resident", "seed_lock_wait", "bypassed")).toBe(1);
    expect(phaseCount(snapshot, "ssh_resident", "writeback_lock_wait", "bypassed")).toBe(1);
    expect(eventCount(snapshot, "ssh_resident", "bypass_busy")).toBe(1);
    expect(eventCount(snapshot, "ssh_resident", "writeback_busy")).toBe(1);
    expect(eventCount(snapshot, "ssh_resident", "seed_hit")).toBe(0);
    expect(eventCount(snapshot, "ssh_resident", "cache_cold")).toBe(0);
    expect(phaseCount(snapshot, "ssh_resident", "seed")).toBe(0);
    expect(phaseCount(snapshot, "ssh_resident", "writeback")).toBe(0);
    expect(phaseCount(snapshot, "ssh_resident", "prepare", "ok")).toBe(1);
    // The bounded seed wait is the cost of a busy cache, and it is recorded as such.
    const wait = snapshot.phases.find((series) => series.phase === "seed_lock_wait")!;
    expect(wait.minMs).toBeGreaterThanOrEqual(9_000);
    expectNoSensitiveNames(snapshot, f, ["busy-secret"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
}, 30_000);

for (const waitPhase of ["seed_lock_wait", "writeback_lock_wait"] as const) {
  test(`a throwing ${waitPhase} observer never leaks the resident cache lock, so the next review reuses the cache`, async () => {
    const f = await residentFixture();
    try {
      await prepareDirectComputeSource(residentInput(f, "warm-up"));
      const collector = createSourceObservationCollector();
      const base = collector.observation("ssh_resident");
      let thrown = 0;
      const throwing: SourceObservation = {
        role: base.role,
        observer: {
          phase(role, phase, outcome, durationMs) {
            // Throw only once the real lock is held: the acquired wait reports "ok".
            if (phase === waitPhase && outcome === "ok" && thrown === 0) {
              thrown += 1;
              throw new Error("observer broke");
            }
            base.observer.phase(role, phase, outcome, durationMs);
          },
          event: (role, event, count) => base.observer.event(role, event, count),
          transfer: (role, kind, files, bytes) => base.observer.transfer(role, kind, files, bytes),
        },
      };
      const input = residentInput(f, "throwing-observer");
      const verifySeed = async (target: string) => {
        expect(await runReviewObjectGit(target, "rev-parse", "refs/parang/cache/head")).toBe(f.headSha);
      };
      await prepareDirectComputeSource({
        ...input,
        observation: throwing,
        fetch: waitPhase === "seed_lock_wait" ? input.fetch : verifySeed,
      });
      expect(thrown).toBe(1);

      // A leaked flock makes this zero-wait acquisition fail immediately instead of hanging the test.
      const release = await acquireNativeFileLock(join(f.cacheRoot, "cache.lock"), 0, { closeOnExec: true });
      release();

      collector.reset();
      await prepareDirectComputeSource({
        ...residentInput(f, "after-throw"),
        observation: base,
        fetch: verifySeed,
      });
      const snapshot = collector.snapshot();
      expect(phaseCount(snapshot, "ssh_resident", "seed_lock_wait", "ok")).toBe(1);
      expect(phaseCount(snapshot, "ssh_resident", "writeback_lock_wait", "ok")).toBe(1);
      expect(eventCount(snapshot, "ssh_resident", "seed_hit")).toBe(1);
      expect(eventCount(snapshot, "ssh_resident", "bypass_busy")).toBe(0);
      expect(eventCount(snapshot, "ssh_resident", "writeback_busy")).toBe(0);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }, 30_000);
}
