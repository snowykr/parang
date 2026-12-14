import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptComputeSourceBundle,
  ComputeSourceColdRequiredError,
  createComputeSourceBundle,
  prepareDirectComputeSource,
  readComputeSourceInventory,
  recoverComputeSourceCache,
} from "../src/runtime/compute-source-cache.js";
import { acquireNativeFileLock, UndrainedCommandError } from "../src/runtime/native-child-process.js";
import {
  linkReviewObjectFiles,
  runReviewObjectGit,
  verifyReviewObjectGraph,
} from "../src/runtime/review-object-transfer.js";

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

function directInput(f: Fixture, attemptId: string) {
  return {
    cacheRoot: f.cacheRoot,
    evidenceRoot: f.evidenceRoot,
    attemptId,
    approvedHost: "github.com",
    identity: {
      host: "github.com",
      owner: "owner",
      name: "repo",
      repositoryNodeId: "node_1",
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

test("direct source reuses copied objects, reserves attempts, and survives cache eviction", async () => {
  const f = await fixture();
  try {
    const first = await prepareDirectComputeSource(directInput(f, "direct-first"));
    const cache = join(f.cacheRoot, (await cacheDirectories(f.cacheRoot))[0]!);
    await runReviewObjectGit(cache, "config", "test.cacheOnly", "secret-marker");
    await runReviewObjectGit(cache, "update-ref", "refs/cache-only", f.headSha);
    let seeded = false;
    const second = await prepareDirectComputeSource({
      ...directInput(f, "direct-second"),
      fetch: async (target) => {
        await runReviewObjectGit(target, "cat-file", "-e", `${f.headSha}^{commit}`);
        expect(await runReviewObjectGit(target, "rev-parse", "refs/parang/cache/head")).toBe(f.headSha);
        expect(await runReviewObjectGit(target, "for-each-ref", "--format=%(refname)", "refs/cache-only")).toBe("");
        expect(await runReviewObjectGit(target, "config", "--local", "--list")).not.toContain("test.cacheonly");
        seeded = true;
      },
    });
    expect(seeded).toBe(true);
    await expect(prepareDirectComputeSource(directInput(f, "direct-first"))).rejects.toThrow();
    await runReviewObjectGit(cache, "gc", "--prune=now");
    await rm(cache, { recursive: true });
    expect(
      (await verifyReviewObjectGraph({ gitDir: first.gitDir, headSha: f.headSha, baseSha: f.baseSha })).headSha,
    ).toBe(f.headSha);
    expect(
      (await verifyReviewObjectGraph({ gitDir: second.gitDir, headSha: f.headSha, baseSha: f.baseSha })).headSha,
    ).toBe(f.headSha);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "reachable tree",
  "cached tip",
] as const)("direct recovery from missing %s cold-fetches into a clean repository", async (missingObject) => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "recovery-seed"));
    const cache = join(f.cacheRoot, (await cacheDirectories(f.cacheRoot))[0]!);
    const object =
      missingObject === "reachable tree" ? await git(f.source, "rev-parse", `${f.headSha}^{tree}`) : f.headSha;
    await rm(join(cache, "objects", object.slice(0, 2), object.slice(2)));
    if (missingObject === "reachable tree") {
      await runReviewObjectGit(cache, "cat-file", "-e", `${f.headSha}^{commit}`);
      await runReviewObjectGit(cache, "cat-file", "-e", `${f.baseSha}^{commit}`);
    }
    let coldFetches = 0;
    const input = directInput(f, "recovery-attempt");
    const result = await prepareDirectComputeSource({
      ...input,
      fetch: async (target) => {
        let hasTips = true;
        try {
          await runReviewObjectGit(target, "cat-file", "-e", `${f.headSha}^{commit}`);
          await runReviewObjectGit(target, "cat-file", "-e", `${f.baseSha}^{commit}`);
        } catch {
          hasTips = false;
        }
        if (hasTips) return;
        const objects = await readdir(join(target, "objects"));
        expect(objects.filter((entry) => /^[a-f0-9]{2}$/.test(entry))).toEqual([]);
        expect(await readdir(join(target, "objects", "pack"))).toEqual([]);
        coldFetches += 1;
        await input.fetch(target);
      },
    });
    expect(coldFetches).toBe(1);
    expect(
      (await verifyReviewObjectGraph({ gitDir: result.gitDir, headSha: f.headSha, baseSha: f.baseSha })).headSha,
    ).toBe(f.headSha);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "overlapping guard",
  "ordinary staging failure",
] as const)("direct recovery preserves verified source after %s", async (failure) => {
  const f = await fixture();
  try {
    const input = directInput(f, "refresh-attempt");
    const guard = join(f.cacheRoot, "parang-source-cache-active");
    let injected = false;
    const result = await prepareDirectComputeSource({
      ...input,
      fetch: async (target) => {
        await input.fetch(target);
        if (failure === "overlapping guard") {
          await writeFile(guard, "overlapping custody\n", { flag: "wx" });
          injected = true;
        }
      },
      git: async (gitDir, ...args) => {
        if (failure === "ordinary staging failure" && gitDir.includes("/.incoming-") && args[0] === "init") {
          injected = true;
          throw new Error("injected drained staging failure");
        }
        return runReviewObjectGit(gitDir, ...args);
      },
    });
    expect(injected).toBe(true);
    expect(
      (await verifyReviewObjectGraph({ gitDir: result.gitDir, headSha: f.headSha, baseSha: f.baseSha })).headSha,
    ).toBe(f.headSha);
    if (failure === "overlapping guard") expect(await readFile(guard, "utf8")).toBe("overlapping custody\n");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("direct recovery stops Git operations when abort occurs during the first cat-file", async () => {
  const f = await fixture();
  const controller = new AbortController();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const afterAbort: string[] = [];
  const input = directInput(f, "abort-at-cat-file");
  const pending = prepareDirectComputeSource({
    ...input,
    signal: controller.signal,
    git: async (gitDir, ...args) => {
      if (controller.signal.aborted) afterAbort.push(args[0]!);
      if (args[0] === "cat-file") {
        const output = await runReviewObjectGit(gitDir, ...args);
        entered();
        await blocked;
        return output;
      }
      return runReviewObjectGit(gitDir, ...args);
    },
  });
  const settled = pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    const reachedCatFile = await Promise.race([started.then(() => true), settled.then(() => false)]);
    expect(reachedCatFile).toBe(true);
    controller.abort();
    release();
    expect(await settled).toBe(controller.signal.reason);
    expect(afterAbort).toEqual([]);
    expect(await readdir(f.evidenceRoot)).toEqual([]);
  } finally {
    release();
    await settled;
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  true,
  false,
])("direct recovery retries a failed warm fetch only for a corrupt seed: corrupt=%s", async (corrupt) => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "seed"));
    if (corrupt) {
      const cache = join(f.cacheRoot, (await cacheDirectories(f.cacheRoot))[0]!);
      const tree = await git(f.source, "rev-parse", `${f.headSha}^{tree}`);
      await rm(join(cache, "objects", tree.slice(0, 2), tree.slice(2)));
    }
    const input = directInput(f, "warm");
    let attempts = 0;
    const failed = new Error("fetch failed");
    const result = prepareDirectComputeSource({
      ...input,
      fetch: async (target) => {
        if (++attempts === 1) {
          expect(await runReviewObjectGit(target, "rev-parse", "refs/parang/cache/head")).toBe(f.headSha);
          throw failed;
        }
        await input.fetch(target);
      },
    });
    if (corrupt) expect((await result).graph.headSha).toBe(f.headSha);
    else await expect(result).rejects.toBe(failed);
    expect(attempts).toBe(corrupt ? 2 : 1);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("direct source rejects missing reachable objects and cancelled fetches", async () => {
  const f = await fixture();
  try {
    const tree = await git(f.source, "rev-parse", `${f.headSha}^{tree}`);
    const input = directInput(f, "broken");
    await expect(
      prepareDirectComputeSource({
        ...input,
        fetch: async (target) => {
          await input.fetch(target);
          await rm(join(target, "objects", tree.slice(0, 2), tree.slice(2)));
        },
      }),
    ).rejects.toThrow();
    const controller = new AbortController();
    await expect(
      prepareDirectComputeSource({
        ...directInput(f, "cancelled"),
        signal: controller.signal,
        fetch: async () => {
          controller.abort();
        },
      }),
    ).rejects.toThrow();
    expect(await readdir(f.evidenceRoot)).toEqual([]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("stalled and undrained fetch custody is isolated from overlapping attempts", async () => {
  const f = await fixture();
  let unblock!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const pending = prepareDirectComputeSource({
    ...directInput(f, "undrained"),
    fetch: async () => {
      entered();
      await blocked;
      throw new UndrainedCommandError();
    },
  });
  const settled = pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await started;
    const same = await prepareDirectComputeSource(directInput(f, "same-repo"));
    const otherInput = directInput(f, "other-repo");
    const other = await prepareDirectComputeSource({
      ...otherInput,
      identity: { ...otherInput.identity, repositoryNodeId: "node_2" },
    });
    expect(same.graph.headSha).toBe(f.headSha);
    expect(other.graph.headSha).toBe(f.headSha);
    expect(await cacheDirectories(f.cacheRoot)).toHaveLength(2);
    await expect(prepareDirectComputeSource(directInput(f, "undrained"))).rejects.toThrow();
  } finally {
    unblock();
    const error = await settled;
    try {
      expect(error).toBeInstanceOf(UndrainedCommandError);
      expect(await stat(join(f.evidenceRoot, "undrained", "repository.git"))).toBeDefined();
      expect(await recoverComputeSourceCache({ cacheRoot: f.cacheRoot, hasDrainProof: () => false })).toBe(true);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  }
});

test("a direct source waits out a short cache lock instead of fetching everything again", async () => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "warm"));
    const release = await acquireNativeFileLock(join(f.cacheRoot, "cache.lock"), 0, { closeOnExec: true });
    const timer = setTimeout(release, 300);
    let seeded = false;
    try {
      await prepareDirectComputeSource({
        ...directInput(f, "waiting"),
        fetch: async (target) => {
          seeded = (await runReviewObjectGit(target, "rev-parse", "refs/parang/cache/head")) === f.headSha;
        },
      });
    } finally {
      clearTimeout(timer);
      release();
    }
    expect(seeded).toBe(true);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("direct attempt collision preserves an existing mount directory", async () => {
  const f = await fixture();
  try {
    const mount = join(f.evidenceRoot, "mounted");
    await mkdir(mount, { recursive: true });
    await writeFile(join(mount, "sentinel"), "preserve");
    await expect(prepareDirectComputeSource(directInput(f, "mounted"))).rejects.toThrow();
    expect(await readFile(join(mount, "sentinel"), "utf8")).toBe("preserve");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("undrained cache access retains shared custody and attempt evidence", async () => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "seed-direct"));
    const input = directInput(f, "cache-undrained");
    await expect(
      prepareDirectComputeSource({
        ...input,
        git: async (dir, ...args) => {
          if (dir.startsWith(f.cacheRoot) && args[0] === "config") throw new UndrainedCommandError();
          return runReviewObjectGit(dir, ...args);
        },
      }),
    ).rejects.toBeInstanceOf(UndrainedCommandError);
    expect(await stat(join(f.evidenceRoot, "cache-undrained"))).toBeDefined();
    expect(await recoverComputeSourceCache({ cacheRoot: f.cacheRoot, hasDrainProof: () => false })).toBe(false);
    expect(await recoverComputeSourceCache({ cacheRoot: f.cacheRoot, hasDrainProof: () => true })).toBe(true);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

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
