import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptComputeSourceBundle,
  ComputeSourceColdRequiredError,
  createComputeSourceBundle,
  readComputeSourceInventory,
  recoverComputeSourceCache,
} from "../src/runtime/compute-source-cache.js";
import { UndrainedCommandError } from "../src/runtime/native-child-process.js";
import { runReviewObjectGit, verifyReviewObjectGraph } from "../src/runtime/review-object-transfer.js";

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
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "parang-source-cache-"));
  const source = join(root, "source");
  await mkdir(source);
  await git(source, "init", "--quiet", "--initial-branch=main");
  await git(source, "config", "user.name", "Test");
  await git(source, "config", "user.email", "test@example.invalid");
  const commits: string[] = [];
  // Deterministic high-entropy history bounds the experiment: the only delta
  // after warming is one tiny file, not Git timing, network, or process reuse.
  for (let commit = 0; commit < 6; commit += 1) {
    const chunks = Array.from({ length: 1024 }, (_, block) =>
      createHash("sha256").update(`${commit}:${block}`).digest(),
    );
    await writeFile(join(source, `history-${commit}.bin`), Buffer.concat(chunks));
    await git(source, "add", ".");
    await git(source, "commit", "--quiet", "-m", `history ${commit}`);
    commits.push(await git(source, "rev-parse", "HEAD"));
  }
  const oldHead = commits[5]!;
  await writeFile(join(source, "delta.txt"), "one incremental change\n");
  await git(source, "add", ".");
  await git(source, "commit", "--quiet", "-m", "small delta");
  const headSha = await git(source, "rev-parse", "HEAD");
  const gitDir = join(root, "controller.git");
  await git(source, "clone", "--bare", "--quiet", source, gitDir);
  return {
    root,
    source,
    gitDir,
    oldHead,
    headSha,
    baseSha: commits[3]!,
    ancestor: commits[0]!,
    cacheRoot: join(root, "remote-cache"),
    evidenceRoot: join(root, "remote-evidence"),
    transferRoot: join(root, "outgoing"),
    repositoryId: "controller-opaque-repo-id",
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function warm(f: Fixture) {
  const bundle = await createComputeSourceBundle({ ...f, headSha: f.oldHead, transferId: "seed" });
  return acceptComputeSourceBundle({
    ...f,
    headSha: f.oldHead,
    bundlePath: bundle.bundlePath,
    attemptId: "seed-attempt",
  });
}

async function cacheDirectories(root: string) {
  return (await readdir(root)).filter((entry) => /^[a-f0-9]{64}\.git$/.test(entry));
}

test("verified warm source negotiation transfers fewer bytes for one controlled new commit", async () => {
  const f = await fixture();
  try {
    const first = await warm(f);
    const prerequisiteShas = await readComputeSourceInventory(f);
    expect(prerequisiteShas).toEqual([f.oldHead, f.baseSha]);
    const full = await createComputeSourceBundle({ ...f, transferId: "full" });
    const incremental = await createComputeSourceBundle({ ...f, transferId: "incremental", prerequisiteShas });
    expect(incremental.prerequisiteShas).toEqual(prerequisiteShas);
    const fullBytes = (await stat(full.bundlePath)).size;
    const incrementalBytes = (await stat(incremental.bundlePath)).size;
    expect(fullBytes).toBeGreaterThan(150_000);
    expect(incrementalBytes).toBeLessThan(fullBytes / 10);
    const accepted = await acceptComputeSourceBundle({
      ...f,
      bundlePath: incremental.bundlePath,
      attemptId: "second-attempt",
    });
    expect(await runReviewObjectGit(accepted.gitDir, "show", `${f.headSha}:delta.txt`)).toBe("one incremental change");
    expect((await runReviewObjectGit(accepted.gitDir, "log", "--format=%H", f.headSha)).split("\n")).toHaveLength(7);
    expect(await readComputeSourceInventory(f)).toEqual([f.headSha, f.baseSha]);
    await rm(f.cacheRoot, { recursive: true });
    await verifyReviewObjectGraph({ gitDir: accepted.gitDir, headSha: f.headSha, baseSha: f.baseSha });
    await verifyReviewObjectGraph({ gitDir: first.gitDir, headSha: f.oldHead, baseSha: f.baseSha });
    await expect(lstat(join(accepted.gitDir, "objects/info/alternates"))).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("cache eviction after inventory requires an explicit cold retry before accepting the same attempt", async () => {
  const f = await fixture();
  try {
    await warm(f);
    const prerequisiteShas = await readComputeSourceInventory(f);
    const incremental = await createComputeSourceBundle({ ...f, transferId: "incremental", prerequisiteShas });
    await rm(f.cacheRoot, { recursive: true });
    await expect(
      acceptComputeSourceBundle({ ...f, bundlePath: incremental.bundlePath, attemptId: "retry-attempt" }),
    ).rejects.toBeInstanceOf(ComputeSourceColdRequiredError);
    await expect(lstat(join(f.evidenceRoot, "retry-attempt"))).rejects.toThrow();
    expect(await readComputeSourceInventory(f)).toEqual([]);
    const cold = await createComputeSourceBundle({ ...f, transferId: "cold-retry", prerequisiteShas: [] });
    expect(cold.prerequisiteShas).toEqual([]);
    const accepted = await acceptComputeSourceBundle({ ...f, bundlePath: cold.bundlePath, attemptId: "retry-attempt" });
    await verifyReviewObjectGraph({ gitDir: accepted.gitDir, headSha: f.headSha, baseSha: f.baseSha });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("missing cached ancestry is never advertised and incremental import cannot bypass complete graph verification", async () => {
  const f = await fixture();
  try {
    const first = await warm(f);
    const prerequisiteShas = await readComputeSourceInventory(f);
    const incremental = await createComputeSourceBundle({ ...f, transferId: "incremental", prerequisiteShas });
    const directory = join(f.cacheRoot, (await cacheDirectories(f.cacheRoot))[0]!);
    for (const entry of await readdir(join(directory, "objects/pack")))
      if (entry.endsWith(".pack")) await rm(join(directory, "objects/pack", entry));
    expect(await readComputeSourceInventory(f)).toEqual([]);
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    await expect(
      acceptComputeSourceBundle({ ...f, bundlePath: incremental.bundlePath, attemptId: "incomplete" }),
    ).rejects.toBeInstanceOf(ComputeSourceColdRequiredError);
    await expect(lstat(join(f.evidenceRoot, "incomplete"))).rejects.toThrow();
    // Cached files were hard-linked, not rewritten; deleting their names does
    // not alter the independently retained running attempt.
    await verifyReviewObjectGraph({ gitDir: first.gitDir, headSha: f.oldHead, baseSha: f.baseSha });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("cache bounds evict repository generations without evicting attempt evidence", async () => {
  const f = await fixture();
  try {
    const bundle = await createComputeSourceBundle({ ...f, transferId: "full" });
    const a = await acceptComputeSourceBundle({
      ...f,
      repositoryId: "../../outside/repo",
      bundlePath: bundle.bundlePath,
      attemptId: "bounded-a",
      limits: { maxRepositories: 1 },
    });
    const b = await acceptComputeSourceBundle({
      ...f,
      repositoryId: "second opaque identity",
      bundlePath: bundle.bundlePath,
      attemptId: "bounded-b",
      limits: { maxRepositories: 1 },
    });
    expect(await cacheDirectories(f.cacheRoot)).toHaveLength(1);
    await verifyReviewObjectGraph({ gitDir: a.gitDir, headSha: f.headSha, baseSha: f.baseSha });
    await verifyReviewObjectGraph({ gitDir: b.gitDir, headSha: f.headSha, baseSha: f.baseSha });
    await expect(lstat(join(f.root, "outside"))).rejects.toThrow();
    const uncached = await acceptComputeSourceBundle({
      ...f,
      bundlePath: bundle.bundlePath,
      attemptId: "byte-bound",
      limits: { maxBytes: 0 },
    });
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    await verifyReviewObjectGraph({ gitDir: uncached.gitDir, headSha: f.headSha, baseSha: f.baseSha });
    await expect(readComputeSourceInventory({ ...f, limits: { maxRepositories: -1 } })).rejects.toThrow("bound");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unknown or already-current advertised tips use real cold bundles rather than empty payloads", async () => {
  const f = await fixture();
  try {
    const bundle = await createComputeSourceBundle({
      ...f,
      transferId: "unknown-tip",
      prerequisiteShas: ["0".repeat(40)],
    });
    expect(bundle.prerequisiteShas).toEqual([]);
    const same = await createComputeSourceBundle({
      ...f,
      baseSha: f.headSha,
      transferId: "same-tip",
      prerequisiteShas: [f.headSha],
    });
    expect(same.prerequisiteShas).toEqual([]);
    expect((await stat(same.bundlePath)).size).toBeGreaterThan(0);
    await expect(
      createComputeSourceBundle({ ...f, transferId: "excess", prerequisiteShas: [f.headSha, f.baseSha, f.ancestor] }),
    ).rejects.toThrow("Too many");
    const accepted = await acceptComputeSourceBundle({
      ...f,
      bundlePath: same.bundlePath,
      baseSha: f.headSha,
      attemptId: "same-tip",
    });
    expect(accepted.graph.mergeBaseSha).toBe(f.headSha);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("corrupt transferred packs never populate cache or evidence, and every Git operation uses the injected runner", async () => {
  const f = await fixture();
  try {
    const calls: string[] = [];
    const runner = async (gitDir: string, ...args: string[]) => {
      calls.push(args[0]!);
      return runReviewObjectGit(gitDir, ...args);
    };
    const bundle = await createComputeSourceBundle({ ...f, transferId: "full", git: runner });
    const bad = join(f.root, "bad.bundle");
    const bytes = await readFile(bundle.bundlePath);
    await writeFile(bad, bytes.subarray(0, bytes.length - 100));
    await expect(
      acceptComputeSourceBundle({ ...f, bundlePath: bad, attemptId: "bad", git: runner }),
    ).rejects.toBeInstanceOf(ComputeSourceColdRequiredError);
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    await expect(lstat(join(f.evidenceRoot, "bad"))).rejects.toThrow();
    await acceptComputeSourceBundle({ ...f, bundlePath: bundle.bundlePath, attemptId: "good", git: runner });
    expect(await readComputeSourceInventory({ ...f, git: runner })).toEqual([f.headSha, f.baseSha]);
    for (const command of ["config", "cat-file", "fsck", "merge-base", "bundle", "gc", "init", "update-ref"])
      expect(calls).toContain(command);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("source cache rejects symlinked roots and locks and reclaims only abandoned staging generations", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside");
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, f.cacheRoot);
    await expect(readComputeSourceInventory(f)).rejects.toThrow("controller-owned");
    await rm(f.cacheRoot);
    await mkdir(f.cacheRoot, { mode: 0o700 });
    const outsideLock = join(outside, "lock");
    await writeFile(outsideLock, "external lock remains untouched\n");
    await symlink(outsideLock, join(f.cacheRoot, "cache.lock"));
    await expect(readComputeSourceInventory(f)).rejects.toThrow("Unsafe source cache lock");
    expect(await readFile(outsideLock, "utf8")).toBe("external lock remains untouched\n");
    await rm(join(f.cacheRoot, "cache.lock"));
    const abandoned = join(f.cacheRoot, ".incoming-12345678-1234-1234-1234-123456789abc");
    const unrelated = join(f.cacheRoot, "operator-owned-directory");
    await mkdir(abandoned);
    await writeFile(join(abandoned, "objects"), "abandoned upload bytes");
    await mkdir(unrelated);
    expect(await readComputeSourceInventory(f)).toEqual([]);
    await expect(lstat(abandoned)).rejects.toThrow();
    await lstat(unrelated);
    await expect(readComputeSourceInventory({ ...f, repositoryId: "invalid\nidentity" })).rejects.toThrow("identity");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "unbundle",
  "fsck",
  "gc",
] as const)("an undrained %s preserves held evidence and blocks pruning until native drain proof", async (failure) => {
  const f = await fixture();
  try {
    const bundle = await createComputeSourceBundle({ ...f, transferId: "full" });
    const undrained = new UndrainedCommandError();
    let heldDirectory: string | undefined;
    const runner = async (gitDir: string, ...args: string[]) => {
      if ((failure === "unbundle" && args[0] === "bundle" && args[1] === "unbundle") || args[0] === failure) {
        heldDirectory = gitDir;
        throw undrained;
      }
      return runReviewObjectGit(gitDir, ...args);
    };
    await expect(
      acceptComputeSourceBundle({ ...f, bundlePath: bundle.bundlePath, attemptId: "held", git: runner }),
    ).rejects.toBe(undrained);
    if (heldDirectory === undefined)
      throw new Error("Expected the real import to reach the injected supervisor failure");
    await lstat(heldDirectory);
    await lstat(join(f.cacheRoot, "parang-source-cache-active"));
    await expect(readComputeSourceInventory(f)).rejects.toThrow();
    await lstat(heldDirectory);
    expect(await recoverComputeSourceCache({ cacheRoot: f.cacheRoot, hasDrainProof: () => false })).toBe(false);
    await lstat(heldDirectory);
    await lstat(join(f.cacheRoot, "parang-source-cache-active"));
    expect(await recoverComputeSourceCache({ cacheRoot: f.cacheRoot, hasDrainProof: () => true })).toBe(true);
    await expect(lstat(join(f.cacheRoot, "parang-source-cache-active"))).rejects.toThrow();
    expect(await readComputeSourceInventory(f)).toEqual([]);
    if (failure === "gc") {
      // Cache staging may now be reclaimed, but accepted per-attempt evidence
      // remains under independent custody until its own terminal settlement.
      await expect(lstat(heldDirectory)).rejects.toThrow();
      await verifyReviewObjectGraph({
        gitDir: join(f.evidenceRoot, "held", "repository.git"),
        headSha: f.headSha,
        baseSha: f.baseSha,
      });
    } else {
      await lstat(heldDirectory);
      await expect(lstat(join(f.evidenceRoot, "held"))).rejects.toThrow();
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
