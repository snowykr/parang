import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ComputeSourceCacheLimits,
  prepareDirectComputeSource,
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
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function cacheDirectories(root: string) {
  return (await readdir(root)).filter((entry) => /^[a-f0-9]{64}\.git$/.test(entry));
}

/** The sandboxed checkout links to attempt files, so none of them may also be a cache file. */
async function expectUnsharedObjects(gitDir: string) {
  const objects = join(gitDir, "objects");
  const files = (await readdir(objects, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect((await lstat(join(file.parentPath, file.name))).nlink).toBe(1);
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
    await expectUnsharedObjects(cache);
    await runReviewObjectGit(cache, "config", "test.cacheOnly", "secret-marker");
    await runReviewObjectGit(cache, "update-ref", "refs/cache-only", f.headSha);
    let seeded = false;
    const second = await prepareDirectComputeSource({
      ...directInput(f, "direct-second"),
      fetch: async (target) => {
        await runReviewObjectGit(target, "cat-file", "-e", `${f.headSha}^{commit}`);
        await expectUnsharedObjects(target);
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

test("a cached copy with many packs is compacted before it is published again", async () => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "pack-seed"));
    const packs = async (gitDir: string) =>
      (await readdir(join(gitDir, "objects/pack"))).filter((name) => name.endsWith(".pack")).length;
    const prepared = await prepareDirectComputeSource({
      ...directInput(f, "pack-growth"),
      fetch: async (target) => {
        for (let index = 0; index <= 20; index += 1) {
          await writeFile(join(f.root, "blob"), `pack ${index}`);
          const blob = await runReviewObjectGit(target, "hash-object", "-w", join(f.root, "blob"));
          const list = join(f.root, "objects");
          await writeFile(list, `${blob}\n`);
          const child = Bun.spawn(
            ["git", `--git-dir=${target}`, "pack-objects", "-q", join(target, "objects/pack/pack")],
            {
              stdin: Bun.file(list),
              stdout: "ignore",
            },
          );
          expect(await child.exited).toBe(0);
        }
        expect(await packs(target)).toBeGreaterThan(20);
        await runReviewObjectGit(target, "update-ref", "refs/parang/head", f.headSha);
        await runReviewObjectGit(target, "update-ref", "refs/parang/base", f.baseSha);
      },
    });
    const cache = join(f.cacheRoot, (await cacheDirectories(f.cacheRoot))[0]!);
    for (const gitDir of [prepared.gitDir, cache]) {
      expect(await packs(gitDir)).toBe(1);
      const graph = await verifyReviewObjectGraph({ gitDir, headSha: f.headSha, baseSha: f.baseSha });
      expect(graph.headSha).toBe(f.headSha);
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed compaction does not fail a sound cached copy", async () => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "compaction-seed"));
    const input = directInput(f, "compaction-failure");
    let fetches = 0;
    let compactions = 0;
    const prepared = await prepareDirectComputeSource({
      ...input,
      git: async (gitDir, ...args) => {
        if (!args.includes("gc")) return runReviewObjectGit(gitDir, ...args);
        compactions += 1;
        throw new Error("gc failed");
      },
      fetch: async (target) => {
        fetches += 1;
        // The seeded copy already has the objects.
        await runReviewObjectGit(target, "update-ref", "refs/parang/head", f.headSha);
        await runReviewObjectGit(target, "update-ref", "refs/parang/base", f.baseSha);
      },
    });
    expect(prepared.graph.headSha).toBe(f.headSha);
    expect(fetches).toBe(1);
    expect(compactions).toBe(1);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an undrained compaction keeps its attempt and runs nothing after it", async () => {
  const f = await fixture();
  try {
    await prepareDirectComputeSource(directInput(f, "undrained-seed"));
    let undrained = false;
    const after: string[][] = [];
    await expect(
      prepareDirectComputeSource({
        ...directInput(f, "undrained-compaction"),
        git: async (gitDir, ...args) => {
          if (undrained) after.push(args);
          if (!args.includes("gc")) return runReviewObjectGit(gitDir, ...args);
          undrained = true;
          throw new UndrainedCommandError();
        },
        fetch: async () => {},
      }),
    ).rejects.toBeInstanceOf(UndrainedCommandError);
    expect(undrained).toBe(true);
    expect(after).toEqual([]);
    expect((await lstat(join(f.evidenceRoot, "undrained-compaction"))).isDirectory()).toBe(true);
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

test("the cache is given up, not the review, when the disk has no room for another copy", async () => {
  const f = await fixture();
  try {
    let room: boolean | boolean[] = false;
    let compactions = 0;
    const asked: number[] = [];
    const fetched: string[] = [];
    const prepare = async (attemptId: string, limits: ComputeSourceCacheLimits = {}) => {
      const input = directInput(f, attemptId);
      const source = await prepareDirectComputeSource({
        ...input,
        limits,
        hasRoom: (bytes) => {
          asked.push(bytes);
          return typeof room === "boolean" ? room : room.shift()!;
        },
        git: (target, ...args) => {
          if (args.includes("gc")) compactions += 1;
          return input.git(target, ...args);
        },
        fetch: async (target) => {
          const seeded = await runReviewObjectGit(target, "for-each-ref", "--format=x", "refs/parang/cache/head");
          fetched.push(`${attemptId}:${seeded ? "seeded" : "cold"}`);
          if (!seeded) await input.fetch(target);
        },
      });
      expect(source.graph.headSha).toBe(f.headSha);
    };
    await prepare("no-room");
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    // The fixture's objects are not compressible: 7 files of 32 KiB.
    expect(Math.min(...asked)).toBeGreaterThan(6 * 32 * 1024);

    room = true;
    await prepare("room");
    expect(await cacheDirectories(f.cacheRoot)).toHaveLength(1);
    await prepare("warm");
    expect(compactions).toBe(1);
    // Room for the cached copy, but then neither for compacting it nor for caching the result.
    room = [true, false, false];
    await prepare("tight");
    expect(compactions).toBe(1);
    expect(await cacheDirectories(f.cacheRoot)).toHaveLength(1);

    // A cached copy that does not fit makes room for the fetch instead.
    room = false;
    await prepare("evicts");
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);

    // Larger than the whole cache may be: it would be evicted at once.
    room = true;
    asked.length = 0;
    await prepare("too-large", { maxBytes: 1024 });
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    expect(asked).toEqual([]);
    expect(fetched).toEqual([
      "no-room:cold",
      "room:cold",
      "warm:seeded",
      "tight:seeded",
      "evicts:cold",
      "too-large:cold",
    ]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("copying one large pack stops as soon as it is aborted", async () => {
  const f = await fixture();
  try {
    const size = 2 * 1024 ** 3;
    const name = `pack-${"a".repeat(40)}.pack`;
    await writeFile(join(f.gitDir, "objects", "pack", name), "");
    await truncate(join(f.gitDir, "objects", "pack", name), size);
    const target = join(f.root, "target.git");
    const abort = new AbortController();
    const copy = linkReviewObjectFiles(f.gitDir, target, runReviewObjectGit, abort.signal, "copy");
    const written = () =>
      stat(join(target, "objects", "pack", name)).then(
        (file) => file.size,
        () => 0,
      );
    while ((await written()) === 0) await Bun.sleep(1);
    abort.abort(new Error("Disk is full"));
    await expect(copy).rejects.toThrow();
    const stopped = await written();
    expect(stopped).toBeLessThan(size);
    await Bun.sleep(200);
    expect(await written()).toBe(stopped);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("a long copy of one pack reports progress while it runs", async () => {
  const f = await fixture();
  try {
    const size = 256 * 1024 ** 2;
    const name = `pack-${"b".repeat(40)}.pack`;
    await writeFile(join(f.gitDir, "objects", "pack", name), "");
    await truncate(join(f.gitDir, "objects", "pack", name), size);
    const target = join(f.root, "target.git");
    // A file system with reflinks copies the pack at once and reports it once.
    const probe = join(f.root, "reflink-probe");
    await writeFile(probe, "probe");
    const reflinks = await copyFile(probe, `${probe}-copy`, constants.COPYFILE_FICLONE_FORCE).then(
      () => true,
      () => false,
    );
    // Only reports while this one pack is partly written count: other files may be copied first.
    let duringCopy = 0;
    let reports = 0;
    await linkReviewObjectFiles(f.gitDir, target, runReviewObjectGit, undefined, "copy", () => {
      reports += 1;
      const written = lstatSync(join(target, "objects", "pack", name), { throwIfNoEntry: false })?.size;
      if (written !== undefined && written < size) duringCopy += 1;
    });
    if (reflinks) expect(reports).toBeGreaterThan(0);
    else expect(duringCopy).toBeGreaterThan(100);
    expect((await stat(join(target, "objects", "pack", name))).size).toBe(size);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("seeding from the cache and storing a new copy both report progress", async () => {
  const f = await fixture();
  try {
    let stored = 0;
    await prepareDirectComputeSource({ ...directInput(f, "progress-first"), onProgress: () => (stored += 1) });
    expect(await cacheDirectories(f.cacheRoot)).toHaveLength(1);
    expect(stored).toBeGreaterThan(0);
    let seeded = 0;
    let fetched = false;
    await prepareDirectComputeSource({
      ...directInput(f, "progress-second"),
      onProgress: () => {
        if (!fetched) seeded += 1;
      },
      // The seed from the cache already has every object of the same commits.
      fetch: async (target) => {
        fetched = true;
        await runReviewObjectGit(target, "update-ref", "refs/parang/head", f.headSha);
        await runReviewObjectGit(target, "update-ref", "refs/parang/base", f.baseSha);
      },
    });
    expect(seeded).toBeGreaterThan(0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "the worker renews its preparation from cache copy progress, and not after a stop",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-copy-renewal-"));
    try {
      const script = join(root, "renewal.ts");
      const cacheModule = new URL("../src/runtime/compute-source-cache.ts", import.meta.url).pathname;
      await writeFile(
        script,
        `
import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
const cache = await import(${JSON.stringify(cacheModule)});
const abort = new AbortController();
// Stands in for a copy to or from the cache: progress, a stop, then late progress.
mock.module(${JSON.stringify(cacheModule)}, () => ({
  ...cache,
  prepareDirectComputeSource: async (input) => {
    input.onProgress?.();
    input.onProgress?.();
    abort.abort(new Error("Stopped"));
    input.onProgress?.();
    throw new Error("Stopped");
  },
}));
const { createAgentReviewExecutor } = await import(${JSON.stringify(new URL("../src/runtime/agent-review-execution.ts", import.meta.url).pathname)});
const { acquireNativeFileLock } = await import(${JSON.stringify(new URL("../src/runtime/native-child-process.ts", import.meta.url).pathname)});
const root = ${JSON.stringify(root)};
await mkdir(join(root, "runtime"), { mode: 0o700 });
const lock = await acquireNativeFileLock(join(root, "native.lock"), 0);
const backend = createAgentReviewExecutor({
  runtimeRoot: join(root, "runtime"),
  agentId: "agent-1",
  agentDir: join(root, "provider"),
  lockFd: lock.fd,
  approvedSourceHost: "github.example",
  environment: { PATH: "/usr/bin:/bin", HOME: root },
  freeBytes: () => 8 * 1024 ** 3,
});
const sha = (value) => createHash("sha256").update(value).digest("hex");
let renewals = 0;
const outcome = await backend
  .prepareDirectSource(
    {
      attemptId: "copy-renewal",
      jobId: "job-copy-renewal",
      environmentId: "ssh-1",
      agentIncarnation: "boot-1",
      repositoryId: "acme/widgets",
      pullRequestUrl: "https://github.example/acme/widgets/pull/23",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      admissionDigest: "c".repeat(64),
      contextDigest: sha("context"),
      admittedContext: "context",
      policyDigest: "d".repeat(64),
      runtimeDigest: "e".repeat(64),
      preset: "review-luna",
      deadlineMs: Date.now() + 60_000,
      limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 25_000 },
      sourceIdentity: {
        host: "github.example",
        owner: "acme",
        name: "widgets",
        repositoryNodeId: "R_123",
        pullRequestNumber: 23,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      },
    },
    abort.signal,
    () => (renewals += 1),
  )
  .then(() => "prepared", (error) => error.message);
backend.close();
lock();
console.log(JSON.stringify({ outcome, renewals }));
`,
      );
      const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(stdout.trim())).toEqual({ outcome: "Stopped", renewals: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000,
);

test("cache bounds evict repository generations without evicting attempt evidence", async () => {
  const f = await fixture();
  try {
    const prepare = (attemptId: string, repositoryNodeId: string, limits: ComputeSourceCacheLimits) => {
      const input = directInput(f, attemptId);
      return prepareDirectComputeSource({ ...input, identity: { ...input.identity, repositoryNodeId }, limits });
    };
    const verified = async (source: Awaited<ReturnType<typeof prepareDirectComputeSource>>) =>
      (await verifyReviewObjectGraph({ gitDir: source.gitDir, headSha: f.headSha, baseSha: f.baseSha })).headSha;
    const a = await prepare("bounded-a", "node_a", { maxRepositories: 1 });
    const [first] = await cacheDirectories(f.cacheRoot);
    const b = await prepare("bounded-b", "node_b", { maxRepositories: 1 });
    const remaining = await cacheDirectories(f.cacheRoot);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).not.toBe(first);
    const uncached = await prepare("byte-bound", "node_c", { maxBytes: 0 });
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    for (const source of [a, b, uncached]) expect(await verified(source)).toBe(f.headSha);
    await expect(prepare("bad-bound", "node_d", { maxRepositories: -1 })).rejects.toThrow("bound");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an unsafe cache root or lock is bypassed untouched and only abandoned staging is reclaimed", async () => {
  const f = await fixture();
  try {
    const outside = join(f.root, "outside");
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, f.cacheRoot);
    expect((await prepareDirectComputeSource(directInput(f, "linked-root"))).graph.headSha).toBe(f.headSha);
    expect(await readdir(outside)).toEqual([]);
    await rm(f.cacheRoot);
    await mkdir(f.cacheRoot, { mode: 0o700 });
    const outsideLock = join(outside, "lock");
    await writeFile(outsideLock, "external lock remains untouched\n");
    await symlink(outsideLock, join(f.cacheRoot, "cache.lock"));
    expect((await prepareDirectComputeSource(directInput(f, "linked-lock"))).graph.headSha).toBe(f.headSha);
    expect(await readFile(outsideLock, "utf8")).toBe("external lock remains untouched\n");
    expect(await cacheDirectories(f.cacheRoot)).toEqual([]);
    await rm(join(f.cacheRoot, "cache.lock"));
    const abandoned = join(f.cacheRoot, ".incoming-12345678-1234-1234-1234-123456789abc");
    const unrelated = join(f.cacheRoot, "operator-owned-directory");
    await mkdir(abandoned);
    await writeFile(join(abandoned, "objects"), "abandoned staging bytes");
    await mkdir(unrelated);
    await prepareDirectComputeSource(directInput(f, "reclaims"));
    await expect(lstat(abandoned)).rejects.toThrow();
    expect((await lstat(unrelated)).isDirectory()).toBe(true);
    expect(await cacheDirectories(f.cacheRoot)).toHaveLength(1);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("direct attempt identities cannot redirect writes", async () => {
  const f = await fixture();
  try {
    for (const attemptId of ["../escape", "/absolute", "a/b", "--option", ".", "a:revision", "a\nref"])
      await expect(prepareDirectComputeSource(directInput(f, attemptId))).rejects.toThrow("identity");
    await expect(lstat(f.evidenceRoot)).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
