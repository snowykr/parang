import { expect, test } from "bun:test";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRequest, CommandRunner } from "../src/github-user/types.js";
import { ControllerWorktreeGitError, createControllerWorktree } from "../src/runtime/gjc-controller-worktree.js";
import {
  acquireNativeFileLock,
  NativeFileLockUnavailableError,
  UndrainedCommandError,
} from "../src/runtime/native-child-process.js";
import {
  discardRepositoryCache,
  evictInactiveRepositoryCaches,
  populateFromRepositoryCache,
  RepositoryCacheHeldError,
  releaseRepositoryEvidence,
  repositoryCacheDirectoryName,
  repositoryCacheMarkerName,
  retainRepositoryEvidence,
} from "../src/runtime/repository-object-cache.js";
import { runReviewObjectGit, verifyReviewObjectGraph } from "../src/runtime/review-object-transfer.js";
import {
  createSourceObservationCollector,
  type SourceEvent,
  type SourceObservation,
  type SourceObservationSnapshot,
  type SourcePhase,
} from "../src/runtime/source-observations.js";
import { cleanupStaleArtifacts, cleanupStaleWorkspaces } from "../src/workers/cleanup.js";

async function command(args: readonly string[], cwd?: string, env?: Record<string, string>): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

interface Fixture {
  readonly root: string;
  readonly source: string;
  readonly workspace: string;
  readonly remote: string;
  readonly cache: string;
  readonly base: string;
  readonly heads: readonly [string, string];
}

/** A base history of 20 commits and two PR heads that each add one file. */
async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "parang-object-cache-"));
  const source = join(root, "source");
  await mkdir(source);
  await command(["init", "--quiet", "--initial-branch", "main"], source);
  await command(["config", "user.email", "test@example.invalid"], source);
  await command(["config", "user.name", "Test"], source);
  for (let index = 0; index < 20; index += 1) {
    await writeFile(join(source, `file-${index}.txt`), `${index}\n`.repeat(100 + index));
    await command(["add", "."], source);
    await command(["commit", "--quiet", "-m", `base ${index}`], source);
  }
  const base = await command(["rev-parse", "HEAD"], source);
  const heads: string[] = [];
  for (const pr of [1, 2]) {
    await command(["checkout", "--quiet", "-b", `pr${pr}`, "main"], source);
    await writeFile(join(source, `pr-${pr}.txt`), `pull request ${pr}\n`);
    await command(["add", "."], source);
    await command(["commit", "--quiet", "-m", `pr ${pr}`], source);
    heads.push(await command(["rev-parse", "HEAD"], source));
  }
  const remote = join(root, "remote.git");
  await command(["clone", "--bare", "--quiet", source, remote]);
  const workspace = join(root, "workspaces");
  return {
    root,
    source,
    workspace,
    remote,
    cache: join(workspace, repositoryCacheDirectoryName, "github.com", "acme", "widget.git"),
    base,
    heads: [heads[0]!, heads[1]!],
  };
}

/**
 * Runs git for real against the local remote. Fetches keep their packs
 * (`fetch.unpackLimit=1`) so a test can count what each fetch transferred.
 */
function localRunner(
  f: Fixture,
  calls: CommandRequest[] = [],
  intercept?: (request: CommandRequest) => Promise<{ exitCode: number; stdout: string; stderr: string } | undefined>,
): CommandRunner {
  return async (request) => {
    calls.push(request);
    const intercepted = await intercept?.(request);
    if (intercepted !== undefined) return intercepted;
    const args =
      request.args[0] === "remote" && request.args[1] === "add"
        ? [...request.args.slice(0, 3), f.remote]
        : request.args;
    const child = Bun.spawn([request.command, ...args], {
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      env: {
        ...request.env,
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_1: "fetch.unpackLimit",
        GIT_CONFIG_VALUE_1: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stdout, stderr };
  };
}

function checkout(
  f: Fixture,
  runner: CommandRunner,
  pr: 1 | 2,
  attemptId: string,
  { signal, packLimit }: { readonly signal?: AbortSignal; readonly packLimit?: number } = {},
) {
  return createControllerWorktree({
    workspaceRoot: f.workspace,
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: pr,
    attemptId,
    headSha: f.heads[pr - 1]!,
    baseSha: f.base,
    runner,
    credential: { kind: "github_user", token: "test-token" },
    ...(signal === undefined ? {} : { signal }),
    ...(packLimit === undefined ? {} : { repositoryCachePackLimit: packLimit }),
  });
}

const directFetches = (calls: readonly CommandRequest[]) =>
  calls.filter((call) => call.args[0] === "fetch" && call.env.GIT_DIR === undefined);
const cacheFetches = (calls: readonly CommandRequest[]) =>
  calls.filter((call) => call.args[0] === "fetch" && call.env.GIT_DIR !== undefined);

async function packObjectCounts(cache: string): Promise<Map<string, number>> {
  const pack = join(cache, "objects", "pack");
  const counts = new Map<string, number>();
  for (const name of (await readdir(pack)).filter((entry) => entry.endsWith(".idx")))
    counts.set(
      name,
      (await command(["verify-pack", "-v", join(pack, name)], pack, { GIT_DIR: cache }))
        .split("\n")
        .filter((line) => /^[0-9a-f]{40} /.test(line)).length,
    );
  return counts;
}

test("bare-only dispatch fetches and retains verified evidence without a controller checkout", async () => {
  const f = await fixture();
  const fetches: string[][] = [];
  try {
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "remote-only",
    };
    await populateFromRepositoryCache({
      ...location,
      url: f.remote,
      pullRequestNumber: 1,
      headSha: f.heads[0],
      baseSha: f.base,
      git: (gitDir, ...args) => {
        if (args[0] === "fetch") fetches.push(args);
        return command(args, undefined, { GIT_DIR: gitDir });
      },
    });
    // Background maintenance would repack the cache after its lock is released.
    expect(fetches.length).toBeGreaterThan(0);
    expect(fetches.every((args) => args.includes("--no-auto-maintenance"))).toBe(true);
    const evidence = await retainRepositoryEvidence({ ...location, headSha: f.heads[0], baseSha: f.base });
    expect((await readdir(f.workspace)).sort()).toEqual([".repository-cache", ".review-evidence"]);
    expect(await runReviewObjectGit(evidence.gitDir, "merge-base", f.heads[0], f.base)).toBe(f.base);
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("snapshot verification does not block another retention or cache gc and takes no second copy of the objects", async () => {
  const f = await fixture();
  const verifying = Promise.withResolvers<void>();
  const continueVerification = Promise.withResolvers<void>();
  let first: ReturnType<typeof retainRepositoryEvidence> | undefined;
  try {
    await checkout(f, localRunner(f), 1, "warm-concurrent-retain");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      headSha: f.heads[0],
      baseSha: f.base,
    };
    first = retainRepositoryEvidence({
      ...location,
      attemptId: "verify-blocked",
      git: async (gitDir, args) => {
        if (args[0] === "fsck") {
          expect(gitDir).not.toBe(f.cache);
          verifying.resolve();
          await continueVerification.promise;
        }
        return runReviewObjectGit(gitDir, ...args);
      },
    });
    await Promise.race([
      verifying.promise,
      first.then(() => {
        throw new Error("verification did not block");
      }),
    ]);
    const second = await retainRepositoryEvidence({
      ...location,
      attemptId: "verify-second",
      signal: AbortSignal.timeout(5_000),
    });
    // Many attempts of a large repository must not each store its objects again.
    const retained = (await readdir(join(second.gitDir, "objects"), { recursive: true })).filter((name) =>
      /(?:^[a-f0-9]{2}\/[a-f0-9]+|\.(?:pack|idx|rev))$/.test(name),
    );
    expect(retained.length).toBeGreaterThan(0);
    for (const name of retained)
      expect((await lstat(join(second.gitDir, "objects", name))).ino).toBe(
        (await lstat(join(f.cache, "objects", name))).ino,
      );
    await checkout(f, localRunner(f), 2, "concurrent-gc", { packLimit: 0 });
    await discardRepositoryCache(location);
    await lstat(f.cache);
    continueVerification.resolve();
    const evidence = await first;
    // The cache was repacked meanwhile; the snapshot keeps the files it was linked to.
    await verifyReviewObjectGraph({ gitDir: evidence.gitDir, headSha: f.heads[0], baseSha: f.base });
    await releaseRepositoryEvidence({ ...location, attemptId: "verify-blocked", generationId: evidence.generationId });
    await releaseRepositoryEvidence({ ...location, attemptId: "verify-second", generationId: second.generationId });
  } finally {
    continueVerification.resolve();
    await first?.catch(() => {});
    await rm(f.root, { recursive: true, force: true });
  }
});

test("cancelled snapshot verification drains before removing its unpublished snapshot and pin", async () => {
  const f = await fixture();
  const aborter = new AbortController();
  const verifying = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  let pending: ReturnType<typeof retainRepositoryEvidence> | undefined;
  try {
    await checkout(f, localRunner(f), 1, "warm-cancel-verification");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "cancel-verification",
      headSha: f.heads[0],
      baseSha: f.base,
    };
    pending = retainRepositoryEvidence({
      ...location,
      signal: aborter.signal,
      git: async (gitDir, args) => {
        if (args[0] === "fsck") {
          verifying.resolve();
          await drain.promise;
        }
        return runReviewObjectGit(gitDir, ...args);
      },
    });
    await Promise.race([
      verifying.promise,
      pending.then(() => {
        throw new Error("verification did not block");
      }),
    ]);
    aborter.abort(new Error("cancel verification"));
    const evidenceDir = join(f.workspace, ".review-evidence", location.attemptId);
    await lstat(evidenceDir);
    await lstat(join(f.cache, "parang-evidence-pins", location.attemptId));
    await expect(access(join(evidenceDir, "parang-evidence.json"))).rejects.toThrow();
    const unlock = await acquireNativeFileLock(join(f.cache, "..", "widget.lock"), 0);
    unlock();
    drain.resolve();
    await expect(pending).rejects.toThrow("cancel verification");
    await expect(access(evidenceDir)).rejects.toThrow();
    await expect(access(join(f.cache, "parang-evidence-pins", location.attemptId))).rejects.toThrow();
  } finally {
    aborter.abort();
    drain.resolve();
    await pending?.catch(() => {});
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a rollback that finds the cache busy does not wait, keeps no snapshot and leaves no pin in force", async () => {
  const f = await fixture();
  let unlock: (() => void) | undefined;
  try {
    await checkout(f, localRunner(f), 1, "warm-busy-rollback");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "busy-rollback",
    };
    const evidenceDir = join(f.workspace, ".review-evidence", location.attemptId);
    const pin = join(f.cache, "parang-evidence-pins", location.attemptId);
    await expect(
      retainRepositoryEvidence({
        ...location,
        headSha: f.heads[0],
        baseSha: f.base,
        git: async (gitDir, args) => {
          if (args[0] !== "fsck") return runReviewObjectGit(gitDir, ...args);
          // Another attempt takes the cache and keeps it through the whole rollback.
          unlock = await acquireNativeFileLock(join(f.cache, "..", "widget.lock"), 0);
          await lstat(pin);
          throw new Error("invalid graph");
        },
      }),
    ).rejects.toThrow("invalid graph");
    await expect(lstat(evidenceDir)).rejects.toThrow();
    await lstat(pin);
    unlock?.();
    unlock = undefined;
    await discardRepositoryCache(location);
    await expect(lstat(f.cache)).rejects.toThrow();
  } finally {
    unlock?.();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("failed snapshot verification does not publish evidence or remove a replacement generation pin", async () => {
  const f = await fixture();
  const verifying = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let pending: ReturnType<typeof retainRepositoryEvidence> | undefined;
  try {
    await checkout(f, localRunner(f), 1, "warm-replacement");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "replacement-attempt",
      headSha: f.heads[0],
      baseSha: f.base,
    };
    pending = retainRepositoryEvidence({
      ...location,
      git: async (gitDir, args) => {
        if (args[0] === "fsck") {
          expect(gitDir).not.toBe(f.cache);
          verifying.resolve();
          await resume.promise;
          throw new Error("invalid graph");
        }
        return runReviewObjectGit(gitDir, ...args);
      },
    });
    await Promise.race([
      verifying.promise,
      pending.then(() => {
        throw new Error("verification did not block");
      }),
    ]);
    const evidenceDir = join(f.workspace, ".review-evidence", location.attemptId);
    await expect(access(join(evidenceDir, "parang-evidence.json"))).rejects.toThrow();
    await rm(f.cache, { recursive: true });
    await checkout(f, localRunner(f), 1, "replacement-cache");
    await writeFile(join(f.cache, "parang-cache-generation"), "replacement-generation\n");
    const pins = join(f.cache, "parang-evidence-pins");
    await mkdir(pins, { recursive: true });
    await writeFile(join(pins, location.attemptId), "replacement-generation\n");
    resume.resolve();
    await expect(pending).rejects.toThrow("invalid graph");
    expect(await readFile(join(pins, location.attemptId), "utf8")).toBe("replacement-generation\n");
    await expect(access(evidenceDir)).rejects.toThrow();
  } finally {
    resume.resolve();
    await pending?.catch(() => {});
    await rm(f.root, { recursive: true, force: true });
  }
});

test("cancelling retention holds the cache lock until its writer drains and rolls back the pin", async () => {
  const f = await fixture();
  const aborter = new AbortController();
  const writing = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  let pending: ReturnType<typeof retainRepositoryEvidence> | undefined;
  try {
    await checkout(f, localRunner(f), 1, "warm-retain");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "cancelled-retain",
      headSha: f.heads[0],
      baseSha: f.base,
    };
    const ref = `refs/parang/attempts/${location.attemptId}/head`;
    const lock = join(f.cache, "..", "widget.lock");
    const stages: string[] = [];
    pending = retainRepositoryEvidence({
      ...location,
      signal: aborter.signal,
      onPreparationStage: (stage) => stages.push(stage),
      git: async (gitDir, args, signal) => {
        if (args[0] === "update-ref" && args[1] === ref) {
          expect(signal).toBe(aborter.signal);
          writing.resolve();
          await drain.promise;
          // A supervised command may finish a write while its abort drains.
          // Let Git actually create the ref, then require retention to remove it.
        }
        return runReviewObjectGit(gitDir, ...args);
      },
    });
    await Promise.race([
      writing.promise,
      pending.then(() => {
        throw new Error("Retention must reach the controlled writer");
      }),
    ]);
    expect(stages).toEqual(["retain_lock_wait", "retain_lock_acquired", "verify_pin"]);
    aborter.abort(new Error("preparation cancelled"));
    const lockOwner = await acquireNativeFileLock(lock, 0).then(
      (release) => {
        release();
        return "acquired";
      },
      (error: unknown) => error,
    );
    expect(lockOwner).toBeInstanceOf(NativeFileLockUnavailableError);
    drain.resolve();
    await expect(pending).rejects.toThrow("preparation cancelled");
    expect(await runReviewObjectGit(f.cache, "for-each-ref", "--format=%(refname)", ref)).toBe("");
    const evidence = await retainRepositoryEvidence(location);
    expect(evidence.graph).toMatchObject({ headSha: f.heads[0], baseSha: f.base });
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
  } finally {
    aborter.abort();
    drain.resolve();
    await pending?.catch(() => {});
    await rm(f.root, { recursive: true, force: true });
  }
});

test("unresolved warm-cache retention keeps its flock and rejects same-worker cache waiters", async () => {
  const f = await fixture();
  const writing = Promise.withResolvers<void>();
  const waiterStarted = Promise.withResolvers<void>();
  const reportUnresolved = Promise.withResolvers<void>();
  const original = new UndrainedCommandError("native writer details with a sensitive token");
  let retention: ReturnType<typeof retainRepositoryEvidence> | undefined;
  let waiting: ReturnType<typeof populateFromRepositoryCache> | undefined;
  try {
    await checkout(f, localRunner(f), 1, "warm-for-held-retain");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      headSha: f.heads[0],
      baseSha: f.base,
    };
    const attemptId = "held-retain";
    retention = retainRepositoryEvidence({
      ...location,
      attemptId,
      git: async (gitDir, args) => {
        const output = await runReviewObjectGit(gitDir, ...args);
        if (args[0] === "update-ref" && args[1] === `refs/parang/attempts/${attemptId}/head`) {
          writing.resolve();
          await reportUnresolved.promise;
          throw original;
        }
        return output;
      },
    });
    await Promise.race([
      writing.promise,
      retention.then(() => {
        throw new Error("Retention must reach the controlled writer");
      }),
    ]);
    let gitCalls = 0;
    const populate = {
      ...location,
      url: f.remote,
      pullRequestNumber: 1,
      git: (gitDir: string, ...args: string[]) => {
        gitCalls += 1;
        return command(args, undefined, { GIT_DIR: gitDir });
      },
    };
    // Only the originating attempt owns the unresolved drain. Waiters and later
    // same-cache attempts inherit a distinct, nonterminal hold.
    const expected = {
      name: "RepositoryCacheHeldError",
      code: "controller_repository_cache_held",
    };
    waiting = populateFromRepositoryCache({
      ...populate,
      signal: AbortSignal.timeout(1_500),
      onPreparationStage: (stage) => {
        if (stage === "populate_lock_wait") waiterStarted.resolve();
      },
    });
    await Promise.race([
      waiterStarted.promise,
      waiting.then(() => {
        throw new Error("The contender must reach the cache lock");
      }),
    ]);
    reportUnresolved.resolve();
    await expect(retention).rejects.toBe(original);
    await expect(waiting).rejects.toMatchObject(expected);
    await expect(
      populateFromRepositoryCache({ ...populate, signal: AbortSignal.timeout(1_500) }),
    ).rejects.toMatchObject(expected);
    await expect(
      retainRepositoryEvidence({ ...location, attemptId: "after-hold", signal: AbortSignal.timeout(1_500) }),
    ).rejects.toBeInstanceOf(RepositoryCacheHeldError);
    expect(gitCalls).toBe(0);
    expect((await lstat(join(f.cache, "parang-evidence-pins", attemptId))).isFile()).toBeTrue();
    await expect(
      acquireNativeFileLock(join(f.cache, "..", "widget.lock"), 0, { create: false }).then((release) => release()),
    ).rejects.toBeInstanceOf(NativeFileLockUnavailableError);
    // The local checkout must defer the hold instead of bypassing it directly.
    const localCalls: CommandRequest[] = [];
    await expect(checkout(f, localRunner(f, localCalls), 1, "local-after-hold")).rejects.toBeInstanceOf(
      RepositoryCacheHeldError,
    );
    expect(directFetches(localCalls)).toEqual([]);
    await populateFromRepositoryCache({
      ...populate,
      repository: { owner: "acme", name: "different-cache" },
      signal: AbortSignal.timeout(1_500),
    });
    expect(gitCalls).toBeGreaterThan(0);
  } finally {
    reportUnresolved.resolve();
    await Promise.allSettled([retention, waiting]);
    await rm(f.root, { recursive: true, force: true });
  }
});

test("active immutable evidence pins survive cache gc, discard, eviction and whole-directory loss", async () => {
  const f = await fixture();
  try {
    await checkout(f, localRunner(f), 1, "local-1");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "remote-1",
    };
    const evidence = await retainRepositoryEvidence({ ...location, headSha: f.heads[0], baseSha: f.base });
    expect(await runReviewObjectGit(f.cache, "rev-parse", "refs/parang/attempts/remote-1/head")).toBe(f.heads[0]);
    await checkout(f, localRunner(f), 2, "local-2", { packLimit: 0 });
    await discardRepositoryCache(location);
    await lstat(f.cache);
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(join(f.cache, "..", "widget.lock"), old, old);
    expect(await evictInactiveRepositoryCaches(f.workspace, Date.now(), 1)).toBe(0);
    expect(await runReviewObjectGit(f.cache, "cat-file", "-t", f.heads[0])).toBe("commit");
    // Even accidental external loss of the complete generation cannot revoke evidence.
    await rm(f.cache, { recursive: true });
    await verifyReviewObjectGraph({ gitDir: evidence.gitDir, headSha: f.heads[0], baseSha: f.base });
    expect(await runReviewObjectGit(evidence.gitDir, "show", `${f.heads[0]}:pr-1.txt`)).toBe("pull request 1");
    await checkout(f, localRunner(f), 2, "local-3");
    const next = await retainRepositoryEvidence({
      ...location,
      attemptId: "remote-2",
      headSha: f.heads[1],
      baseSha: f.base,
    });
    expect(next.generationId).not.toBe(evidence.generationId);
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
    await expect(lstat(evidence.gitDir)).rejects.toThrow();
    // Releasing an old generation cannot remove a new generation's refs or pin.
    expect(await runReviewObjectGit(f.cache, "rev-parse", "refs/parang/attempts/remote-2/head")).toBe(f.heads[1]);
    await discardRepositoryCache(location);
    await lstat(f.cache);
    await releaseRepositoryEvidence({ ...location, attemptId: "remote-2", generationId: next.generationId });
    await discardRepositoryCache(location);
    await expect(lstat(f.cache)).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a broken fetch cannot recursively delete a generation retained by an active attempt", async () => {
  const f = await fixture();
  try {
    await checkout(f, localRunner(f), 1, "local-1");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "remote-1",
    };
    const evidence = await retainRepositoryEvidence({ ...location, headSha: f.heads[0], baseSha: f.base });
    const runner = localRunner(f, [], async (request) =>
      request.env.GIT_DIR === f.cache && request.args[0] === "cat-file"
        ? { exitCode: 1, stdout: "", stderr: "injected corrupt cache" }
        : undefined,
    );
    await checkout(f, runner, 2, "local-2");
    await lstat(f.cache);
    await verifyReviewObjectGraph({ gitDir: evidence.gitDir, headSha: f.heads[0], baseSha: f.base });
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
    await discardRepositoryCache(location);
    await expect(lstat(f.cache)).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("evidence retention rejects path injection, duplicate identities, and foreign generation release", async () => {
  const f = await fixture();
  try {
    await checkout(f, localRunner(f), 1, "local-1");
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "remote-1",
    };
    for (const attemptId of ["../escape", "a/b", "/absolute", "--option", ".", "a:ref"])
      await expect(
        retainRepositoryEvidence({ ...location, attemptId, headSha: f.heads[0], baseSha: f.base }),
      ).rejects.toThrow("identity");
    const evidence = await retainRepositoryEvidence({ ...location, headSha: f.heads[0], baseSha: f.base });
    await expect(retainRepositoryEvidence({ ...location, headSha: f.heads[1], baseSha: f.base })).rejects.toThrow();
    await expect(releaseRepositoryEvidence({ ...location, generationId: "foreign-generation" })).rejects.toThrow(
      "generation mismatch",
    );
    await verifyReviewObjectGraph({ gitDir: evidence.gitDir, headSha: f.heads[0], baseSha: f.base });
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a second checkout of the same repository downloads only the missing objects", async () => {
  const f = await fixture();
  try {
    const calls: CommandRequest[] = [];
    const runner = localRunner(f, calls);
    const first = await checkout(f, runner, 1, "claim-1");
    expect(await command(["rev-parse", "HEAD"], first.path)).toBe(f.heads[0]);
    expect(directFetches(calls)).toHaveLength(0);
    expect(await command(["rev-parse", "refs/parang/head", "refs/parang/base"], undefined, { GIT_DIR: f.cache })).toBe(
      `${f.heads[0]}\n${f.base}`,
    );
    const before = await packObjectCounts(f.cache);
    // 20 base commits, their trees and blobs, plus the PR commit, tree and blob.
    expect([...before.values()].reduce((sum, count) => sum + count, 0)).toBe(63);

    calls.length = 0;
    const second = await checkout(f, runner, 2, "claim-2");
    expect(await command(["rev-parse", "HEAD"], second.path)).toBe(f.heads[1]);
    expect(await command(["merge-base", f.base, f.heads[1]], second.path)).toBe(f.base);
    expect(directFetches(calls)).toHaveLength(0);
    expect(cacheFetches(calls).map((call) => call.cwd)).toEqual([second.path, second.path]);
    const added = [...(await packObjectCounts(f.cache))].filter(([name]) => !before.has(name));
    // Only the new commit, tree and blob crossed the wire (git completes the
    // thin pack with at most one local delta base); a full download is 63+.
    expect(added).toHaveLength(1);
    expect(added[0]![1]).toBeLessThanOrEqual(4);
    // Every cached object is shared with the checkout, including the first PR's.
    await command(["cat-file", "-e", `${f.heads[0]}^{commit}`], second.path);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cached checkout is self-contained and survives the cache being removed", async () => {
  const f = await fixture();
  try {
    const lease = await checkout(f, localRunner(f), 1, "claim-1");
    await expect(access(join(lease.path, ".git", "objects", "info", "alternates"))).rejects.toThrow();
    await rm(join(f.workspace, repositoryCacheDirectoryName), { recursive: true, force: true });
    await command(["fsck", "--connectivity-only", f.heads[0], f.base], lease.path);
    expect((await command(["log", "--format=%H"], lease.path)).split("\n")).toHaveLength(21);
    expect(await command(["rev-parse", "HEAD"], lease.path)).toBe(f.heads[0]);
    expect(await command(["config", "remote.origin.pushurl"], lease.path)).toBe("disabled://parang-read-only");
    expect(await command(["status", "--porcelain"], lease.path)).toBe("");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("concurrent checkouts of one repository share the cache without corrupting it", async () => {
  const f = await fixture();
  try {
    const calls: CommandRequest[] = [];
    const runner = localRunner(f, calls);
    const leases = await Promise.all([
      checkout(f, runner, 1, "claim-1"),
      checkout(f, runner, 2, "claim-2"),
      checkout(f, runner, 1, "claim-3"),
    ]);
    expect(await Promise.all(leases.map((lease) => command(["rev-parse", "HEAD"], lease.path)))).toEqual([
      f.heads[0],
      f.heads[1],
      f.heads[0],
    ]);
    expect(directFetches(calls)).toHaveLength(0);
    // The fetches ran one at a time, so only the first downloaded the base history.
    expect([...(await packObjectCounts(f.cache)).values()].reduce((sum, count) => sum + count, 0)).toBeLessThan(
      63 + 10,
    );
    await command(["fsck", "--connectivity-only", f.heads[0], f.heads[1]], undefined, { GIT_DIR: f.cache });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  ["a file", async (f: Fixture) => writeFile(f.cache, "not a repository\n")],
  ["an empty directory", async (f: Fixture) => mkdir(f.cache)],
  [
    "a cache whose objects were removed",
    async (f: Fixture) => {
      await checkout(f, localRunner(f), 1, "claim-0");
      await rm(join(f.cache, "objects"), { recursive: true });
    },
  ],
  [
    "a cache whose objects were replaced by a file",
    async (f: Fixture) => {
      await checkout(f, localRunner(f), 1, "claim-0");
      await rm(join(f.cache, "objects"), { recursive: true });
      await writeFile(join(f.cache, "objects"), "corrupt\n");
    },
  ],
  [
    "a cache without the parang marker",
    async (f: Fixture) => {
      await checkout(f, localRunner(f), 1, "claim-0");
      await rm(join(f.cache, repositoryCacheMarkerName));
    },
  ],
] as const)("%s falls back to the direct fetch and is rebuilt by the next checkout", async (_kind, breakCache) => {
  const f = await fixture();
  try {
    await mkdir(join(f.cache, ".."), { recursive: true });
    await breakCache(f);
    const calls: CommandRequest[] = [];
    const fallback = await checkout(f, localRunner(f, calls), 1, "claim-1");
    expect(await command(["rev-parse", "HEAD"], fallback.path)).toBe(f.heads[0]);
    expect(directFetches(calls).map((call) => call.args.at(-1))).toEqual([f.heads[0], f.base]);
    await expect(lstat(f.cache)).rejects.toThrow();

    calls.length = 0;
    const rebuilt = await checkout(f, localRunner(f, calls), 2, "claim-2");
    expect(await command(["rev-parse", "HEAD"], rebuilt.path)).toBe(f.heads[1]);
    expect(directFetches(calls)).toHaveLength(0);
    expect(cacheFetches(calls).length).toBeGreaterThan(0);
    await command(["fsck", "--connectivity-only", f.heads[1], f.base], rebuilt.path);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("past the pack limit the cache is collected and later checkouts still verify", async () => {
  const f = await fixture();
  try {
    const first = await checkout(f, localRunner(f), 1, "claim-1", { packLimit: 1 });
    const packs = async () =>
      (await readdir(join(f.cache, "objects", "pack"))).filter((name) => name.endsWith(".pack"));
    expect(await packs()).toHaveLength(1);
    const calls: CommandRequest[] = [];
    const second = await checkout(f, localRunner(f, calls), 2, "claim-2", { packLimit: 1 });
    expect(calls.filter((call) => call.args[0] === "gc")).toHaveLength(1);
    expect(await packs()).toHaveLength(1);
    // The first PR head is no longer referenced, so collection dropped it from
    // the cache; the checkout that linked it keeps its own copy.
    await expect(
      command(["cat-file", "-e", `${f.heads[0]}^{commit}`], undefined, { GIT_DIR: f.cache }),
    ).rejects.toThrow();
    await command(["fsck", "--connectivity-only", f.heads[0], f.base], first.path);
    await command(["fsck", "--connectivity-only", f.heads[1], f.base], second.path);

    calls.length = 0;
    const third = await checkout(f, localRunner(f, calls), 1, "claim-3");
    expect(directFetches(calls)).toHaveLength(0);
    expect(calls.filter((call) => call.args[0] === "gc")).toHaveLength(0);
    expect(await command(["rev-parse", "HEAD"], third.path)).toBe(f.heads[0]);
    await command(["fsck", "--connectivity-only", f.heads[0], f.base], third.path);
    await command(["fsck", "--connectivity-only"], undefined, { GIT_DIR: f.cache });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "just fetched",
  "already cached for hours",
])("collection by one attempt keeps commits that another has %s but not pinned yet", async (age) => {
  const f = await fixture();
  try {
    const location = { workspaceRoot: f.workspace, host: "github.com", repository: { owner: "acme", name: "widget" } };
    let collections = 0;
    const populate = (pr: 1 | 2, packLimit: number, attemptId?: string) =>
      populateFromRepositoryCache({
        ...location,
        ...(attemptId === undefined ? {} : { attemptId }),
        url: f.remote,
        pullRequestNumber: pr,
        headSha: f.heads[pr - 1]!,
        baseSha: f.base,
        packLimit,
        git: (gitDir, ...args) => {
          if (args[0] === "gc") collections += 1;
          return command(args, undefined, { GIT_DIR: gitDir });
        },
      });
    if (age !== "just fetched") {
      await populate(1, 30);
      const old = new Date(Date.now() - 2 * 60 * 60_000);
      for (const name of await readdir(join(f.cache, "objects", "pack")))
        await utimes(join(f.cache, "objects", "pack", name), old, old);
    }
    await populate(1, 30, "waiting-to-pin");
    await populate(2, 0);
    expect(collections).toBe(1);
    const evidence = await retainRepositoryEvidence({
      ...location,
      attemptId: "waiting-to-pin",
      headSha: f.heads[0],
      baseSha: f.base,
    });
    expect(await runReviewObjectGit(evidence.gitDir, "rev-parse", `${f.heads[0]}^{commit}`)).toBe(f.heads[0]);
    await releaseRepositoryEvidence({
      ...location,
      attemptId: "waiting-to-pin",
      generationId: evidence.generationId,
    });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a GitHub outage still fails as a fetch after the cache falls back and keeps the warm cache", async () => {
  const f = await fixture();
  try {
    await checkout(f, localRunner(f, []), 1, "claim-warm");
    const calls: CommandRequest[] = [];
    const runner = localRunner(f, calls, async (request) =>
      request.args[0] === "fetch" ? { exitCode: 128, stdout: "", stderr: "fatal: unable to access\n" } : undefined,
    );
    const failure = await checkout(f, runner, 1, "claim-1").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControllerWorktreeGitError);
    expect((failure as ControllerWorktreeGitError).subcommand).toBe("fetch");
    expect(cacheFetches(calls)).toHaveLength(2);
    expect(directFetches(calls)).toHaveLength(2);
    // A fetch failure is not a broken cache: the next review still uses it.
    expect((await lstat(f.cache)).isDirectory()).toBe(true);
    const after: CommandRequest[] = [];
    await checkout(f, localRunner(f, after), 1, "claim-2");
    expect(directFetches(after)).toHaveLength(0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cache held during cached checkout verification stops direct refetch", async () => {
  const f = await fixture();
  const calls: CommandRequest[] = [];
  const original = new UndrainedCommandError("fixture writer still active");
  const runner = localRunner(f, calls, async (request) => {
    if (request.args[0] !== "rev-list" || request.env.GIT_DIR !== undefined) return undefined;
    // The local checkout has released the cache lock. A separate retention
    // now acquires it and cannot certify native drain before local fallback.
    await expect(
      retainRepositoryEvidence({
        workspaceRoot: f.workspace,
        host: "github.com",
        repository: { owner: "acme", name: "widget" },
        attemptId: "holding-retention",
        headSha: f.heads[0],
        baseSha: f.base,
        git: async () => {
          throw original;
        },
      }),
    ).rejects.toBe(original);
    return { exitCode: 128, stdout: "", stderr: "missing cached object" };
  });
  try {
    await expect(checkout(f, runner, 1, "local-cached-fallback")).rejects.toBeInstanceOf(RepositoryCacheHeldError);
    expect(cacheFetches(calls)).toHaveLength(2);
    expect(directFetches(calls)).toHaveLength(0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

for (const stage of ["populate", "direct-head", "direct-base", "verify"] as const) {
  test(`local checkout preserves its own unresolved drain during ${stage}`, async () => {
    const f = await fixture();
    const calls: CommandRequest[] = [];
    const original = new UndrainedCommandError("fixture writer still active");
    const runner = localRunner(f, calls, async (request) => {
      if (request.args[0] === "fetch") {
        if (request.env.GIT_DIR !== undefined) {
          if (stage === "populate") throw original;
          if (stage !== "verify") return { exitCode: 128, stdout: "", stderr: "cache fetch unavailable" };
        } else if (
          (stage === "direct-head" && request.args.at(-1) === f.heads[0]) ||
          (stage === "direct-base" && request.args.at(-1) === f.base)
        )
          throw original;
      }
      if (stage === "verify" && request.args[0] === "rev-list") throw original;
      return undefined;
    });
    try {
      await expect(checkout(f, runner, 1, "local-undrained")).rejects.toBe(original);
      expect(directFetches(calls).map(({ args }) => args.at(-1))).toEqual(
        stage === "direct-base" ? [f.heads[0], f.base] : stage === "direct-head" ? [f.heads[0]] : [],
      );
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
}

test("an abort while a cache fetch runs stops the checkout without a direct fetch", async () => {
  const f = await fixture();
  try {
    const aborter = new AbortController();
    const calls: CommandRequest[] = [];
    const runner = localRunner(f, calls, async (request) => {
      if (request.args[0] !== "fetch") return undefined;
      aborter.abort(new Error("review cancelled"));
      return { exitCode: 143, stdout: "", stderr: "" };
    });
    await expect(checkout(f, runner, 1, "claim-1", { signal: aborter.signal })).rejects.toThrow("review cancelled");
    expect(cacheFetches(calls)).toHaveLength(1);
    expect(directFetches(calls)).toHaveLength(0);
    // An abort is not a broken cache: it stays for the next review.
    await lstat(join(f.cache, "objects"));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an abort while waiting for the cache lock stops the checkout", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.cache, ".."), { recursive: true });
    const release = await acquireNativeFileLock(join(f.cache, "..", "widget.lock"), 0);
    try {
      const aborter = new AbortController();
      const calls: CommandRequest[] = [];
      const pending = checkout(f, localRunner(f, calls), 1, "claim-1", { signal: aborter.signal });
      await Bun.sleep(200);
      expect(calls.map((call) => call.args[0])).toEqual(["init", "remote"]);
      aborter.abort(new Error("review cancelled"));
      await expect(pending).rejects.toThrow("review cancelled");
      expect(calls.filter((call) => call.args[0] === "fetch")).toHaveLength(0);
    } finally {
      release();
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a child spawned while the cache lock is held does not inherit it", async () => {
  const f = await fixture();
  try {
    const lockFlags: number[] = [];
    const runner = localRunner(f, [], async (request) => {
      if (request.args[0] !== "fetch" || request.env.GIT_DIR === undefined) return undefined;
      for (const fd of await readdir("/proc/self/fd")) {
        const target = await readlink(`/proc/self/fd/${fd}`).catch(() => "");
        if (target !== join(f.cache, "..", "widget.lock")) continue;
        const flags = /^flags:\s*([0-7]+)$/m.exec(await readFile(`/proc/self/fdinfo/${fd}`, "utf8"))![1]!;
        lockFlags.push(Number.parseInt(flags, 8));
      }
      return undefined;
    });
    await checkout(f, runner, 1, "claim-1");
    expect(lockFlags.length).toBeGreaterThan(0);
    // O_CLOEXEC
    for (const flags of lockFlags) expect(flags & 0o2000000).toBe(0o2000000);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("workspace cleanup leaves the repository cache alone without a diagnostic", async () => {
  const f = await fixture();
  try {
    await checkout(f, localRunner(f), 1, "claim-1");
    const cacheRoot = join(f.workspace, repositoryCacheDirectoryName);
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(cacheRoot, old, old);
    const diagnostics: string[] = [];
    const reclaimed: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: f.workspace,
      maxAgeMs: 1,
      reclaim: async (name) => {
        reclaimed.push(name);
        return "refused";
      },
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(0);
    expect(reclaimed).not.toContain(repositoryCacheDirectoryName);
    expect(diagnostics).not.toContain("skipping unknown workspace child");
    await command(["cat-file", "-e", `${f.heads[0]}^{commit}`], undefined, { GIT_DIR: f.cache });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

/** Repacks the cache with every object but `oid`; commits and refs stay. */
async function dropCachedObject(f: Fixture, oid: string): Promise<void> {
  const cacheGit = { GIT_DIR: f.cache };
  await command(["repack", "-a", "-d", "-q"], undefined, cacheGit);
  const pack = join(f.cache, "objects", "pack");
  const oldPacks = await readdir(pack);
  const kept = (await command(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], undefined, cacheGit))
    .split("\n")
    .filter((object) => object !== oid);
  const packObjects = Bun.spawn(["git", "pack-objects", "-q", join(pack, "pack")], {
    env: { ...process.env, ...cacheGit },
    stdin: new Blob([`${kept.join("\n")}\n`]),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await packObjects.exited).toBe(0);
  for (const name of oldPacks) await rm(join(pack, name));
  await expect(command(["cat-file", "-e", oid], undefined, cacheGit)).rejects.toThrow();
}

test.each([
  "blob",
  "subtree",
] as const)("a cache missing a base-only %s recovers through the direct fetch", async (kind) => {
  const f = await fixture();
  try {
    // The base adds a directory and a file that the head then deletes, so
    // those objects are reachable only from the base tree.
    await command(["checkout", "--quiet", "-b", "base-only", "main"], f.source);
    await mkdir(join(f.source, "dir"));
    await writeFile(join(f.source, "dir", "inner.txt"), "only in the base directory\n");
    await writeFile(join(f.source, "only-base.txt"), "only in the base tree\n");
    await command(["add", "."], f.source);
    await command(["commit", "--quiet", "-m", "base-only content"], f.source);
    const base = await command(["rev-parse", "HEAD"], f.source);
    await command(["rm", "--quiet", "-r", "dir", "only-base.txt"], f.source);
    await writeFile(join(f.source, "pr-3.txt"), "pull request 3\n");
    await command(["add", "."], f.source);
    await command(["commit", "--quiet", "-m", "pr 3"], f.source);
    const head = await command(["rev-parse", "HEAD"], f.source);
    await command(["push", "--quiet", f.remote, "base-only"], f.source);
    const pr3 = (runner: CommandRunner, attemptId: string) =>
      createControllerWorktree({
        workspaceRoot: f.workspace,
        repository: { owner: "acme", name: "widget" },
        pullRequestNumber: 3,
        attemptId,
        headSha: head,
        baseSha: base,
        runner,
        credential: { kind: "github_user", token: "test-token" },
      });

    await pr3(localRunner(f), "claim-1");
    await dropCachedObject(
      f,
      await command(["rev-parse", `${base}:${kind === "blob" ? "only-base.txt" : "dir"}`], f.source),
    );

    const calls: CommandRequest[] = [];
    const lease = await pr3(localRunner(f, calls), "claim-2");
    expect(directFetches(calls).map((call) => call.args.at(-1))).toEqual([head, base]);
    expect(await command(["diff", "--name-only", base, head], lease.path)).toBe(
      "dir/inner.txt\nonly-base.txt\npr-3.txt",
    );
    await expect(lstat(f.cache)).rejects.toThrow();

    calls.length = 0;
    const rebuilt = await pr3(localRunner(f, calls), "claim-3");
    expect(directFetches(calls)).toHaveLength(0);
    expect(await command(["diff", "--name-only", base, head], rebuilt.path)).toContain("only-base.txt");
    await command(["fsck", "--connectivity-only", base, head], rebuilt.path);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cache missing a reachable object is discarded and the checkout is fetched directly", async () => {
  const f = await fixture();
  try {
    await checkout(f, localRunner(f), 1, "claim-1");
    const cacheGit = { GIT_DIR: f.cache };
    // Keep every object but one base blob: the commits and refs stay, so the
    // cache fetch negotiates as if the blob were present.
    const blob = await command(["rev-parse", `${f.base}:file-0.txt`], undefined, cacheGit);
    await dropCachedObject(f, blob);
    await command(["cat-file", "-e", `${f.base}^{commit}`], undefined, cacheGit);
    await expect(command(["cat-file", "-e", blob], undefined, cacheGit)).rejects.toThrow();

    const calls: CommandRequest[] = [];
    const lease = await checkout(f, localRunner(f, calls), 2, "claim-2");
    expect(cacheFetches(calls).length).toBeGreaterThan(0);
    expect(directFetches(calls).map((call) => call.args.at(-1))).toEqual([f.heads[1], f.base]);
    expect(await command(["rev-parse", "HEAD"], lease.path)).toBe(f.heads[1]);
    await command(["fsck", "--connectivity-only", f.heads[1], f.base], lease.path);
    expect(await Bun.file(join(lease.path, "file-0.txt")).text()).toBe("0\n".repeat(100));
    await expect(lstat(f.cache)).rejects.toThrow();

    calls.length = 0;
    const rebuilt = await checkout(f, localRunner(f, calls), 1, "claim-3");
    expect(directFetches(calls)).toHaveLength(0);
    await command(["fsck", "--connectivity-only", f.heads[0], f.base], rebuilt.path);
    await command(["cat-file", "-e", blob], undefined, cacheGit);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("workspace cleanup evicts only marked, inactive, unlocked caches", async () => {
  const f = await fixture();
  try {
    const owner = join(f.cache, "..");
    const lock = join(owner, "widget.lock");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await checkout(f, localRunner(f), 1, "claim-1");
    expect(await readFile(join(f.cache, repositoryCacheMarkerName), "utf8")).toBe(
      "parang repository object cache v1\n",
    );
    // Each successful use refreshes the last-use marker.
    await utimes(lock, old, old);
    await checkout(f, localRunner(f), 2, "claim-2");
    expect((await lstat(lock)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
    await utimes(lock, old, old);
    const outside = join(f.root, "outside.git");
    await mkdir(outside);
    await writeFile(join(outside, repositoryCacheMarkerName), "");
    for (const [name, marked, lockAge] of [
      ["recent", true, undefined],
      ["locked", true, old],
      ["unmarked", false, old],
      ["unlocked-unmarked", false, null],
      ["unlocked-marked", true, null],
      ["linked", true, old],
    ] as const) {
      if (name === "linked") await symlink(outside, join(owner, `${name}.git`));
      else await mkdir(join(owner, `${name}.git`));
      if (marked && name !== "linked") await writeFile(join(owner, `${name}.git`, repositoryCacheMarkerName), "");
      if (lockAge === null) continue;
      await writeFile(join(owner, `${name}.lock`), "");
      if (lockAge !== undefined) await utimes(join(owner, `${name}.lock`), lockAge, lockAge);
    }
    const release = await acquireNativeFileLock(join(owner, "locked.lock"), 0);
    try {
      await cleanupStaleArtifacts({ workspaceRoot: f.workspace, maxAgeMs: 1, reclaim: async () => "refused" });
    } finally {
      release();
    }
    await expect(lstat(f.cache)).rejects.toThrow();
    await lstat(lock);
    for (const name of ["recent", "locked", "unmarked", "unlocked-unmarked", "unlocked-marked", "linked"])
      await lstat(join(owner, `${name}.git`));
    // Eviction opens only existing lock files.
    for (const name of ["unlocked-unmarked", "unlocked-marked"])
      await expect(lstat(join(owner, `${name}.lock`))).rejects.toThrow();
    await lstat(join(outside, repositoryCacheMarkerName));

    // The evicted repository's next review rebuilds its cache.
    const calls: CommandRequest[] = [];
    await checkout(f, localRunner(f, calls), 1, "claim-3");
    expect(directFetches(calls)).toHaveLength(0);
    await lstat(join(f.cache, "objects"));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "normal",
  "fallback",
] as const)("the %s cleanup pass still evicts when reclaiming a stale checkout fails", async (pass) => {
  const f = await fixture();
  try {
    const lease = await checkout(f, localRunner(f), 1, "claim-1");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(lease.path, old, old);
    await utimes(join(f.cache, "..", "widget.lock"), old, old);
    const options = {
      workspaceRoot: f.workspace,
      maxAgeMs: 1,
      reclaim: async (): Promise<"refused"> => {
        throw new Error("reclaim failed");
      },
    };
    const failure =
      pass === "normal"
        ? await cleanupStaleArtifacts(options).catch((error: unknown) => error)
        : await cleanupStaleWorkspaces(options, () => undefined).catch((error: unknown) => error);
    // The scan's own error is thrown unchanged.
    expect((failure as Error).message).toBe(pass === "normal" ? "reclaim failed" : "stale workspace cleanup failed");
    await expect(lstat(f.cache)).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cleanup failure and an eviction failure are both reported", async () => {
  const f = await fixture();
  try {
    const lease = await checkout(f, localRunner(f), 1, "claim-1");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(lease.path, old, old);
    const owner = join(f.cache, "..");
    await chmod(owner, 0);
    try {
      const failure = await cleanupStaleArtifacts({
        workspaceRoot: f.workspace,
        maxAgeMs: 1,
        reclaim: async () => {
          throw new Error("reclaim failed");
        },
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      const [cleanup, eviction] = (failure as AggregateError).errors as Error[];
      expect(cleanup?.message).toBe("reclaim failed");
      expect((eviction as Error & { code?: string }).code).toBe("EACCES");
    } finally {
      await chmod(owner, 0o700);
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

const role = "controller_evidence" as const;
const phases = (snapshot: SourceObservationSnapshot, phase: SourcePhase, outcome?: string) =>
  snapshot.phases
    .filter(
      (series) => series.role === role && series.phase === phase && (outcome ?? series.outcome) === series.outcome,
    )
    .reduce((sum, series) => sum + series.count, 0);
const events = (snapshot: SourceObservationSnapshot, event: SourceEvent) =>
  snapshot.events.find((entry) => entry.role === role && entry.event === event)?.count ?? 0;
const transferred = (snapshot: SourceObservationSnapshot, kind: string) =>
  snapshot.transfers.find((entry) => entry.role === role && entry.kind === kind);

/** Bare-only cache preparation, as in remote dispatch. */
function populateBare(
  f: Fixture,
  pr: 1 | 2,
  options: {
    readonly workspaceRoot?: string;
    readonly attemptId?: string;
    readonly checkoutGitDir?: string;
    readonly observation?: SourceObservation;
    readonly signal?: AbortSignal;
    readonly git?: (gitDir: string, ...args: string[]) => Promise<string>;
  } = {},
) {
  return populateFromRepositoryCache({
    workspaceRoot: options.workspaceRoot ?? f.workspace,
    host: "github.com",
    repository: { owner: "acme", name: "widget" },
    url: f.remote,
    pullRequestNumber: pr,
    headSha: f.heads[pr - 1]!,
    baseSha: f.base,
    git: options.git ?? ((gitDir, ...args) => command(args, undefined, { GIT_DIR: gitDir })),
    ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
    ...(options.checkoutGitDir === undefined ? {} : { checkoutGitDir: options.checkoutGitDir }),
    ...(options.observation === undefined ? {} : { observation: options.observation }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

function expectNoSensitiveNames(snapshot: SourceObservationSnapshot, f: Fixture, attempts: readonly string[]) {
  const text = JSON.stringify(snapshot);
  for (const secret of [f.root, "acme", "widget", "github.com", f.base, ...f.heads, ...attempts])
    expect(text).not.toContain(secret);
}

test("controller cache observations separate cold creation, warm fetch, checkout links and evidence retention", async () => {
  const f = await fixture();
  try {
    const collector = createSourceObservationCollector();
    const observation = collector.observation(role);
    const checkoutGitDir = join(f.root, "checkout.git");
    await command(["init", "--bare", "--quiet", checkoutGitDir]);
    await populateBare(f, 1, { attemptId: "attempt-secret-1", checkoutGitDir, observation });
    let snapshot = collector.snapshot();
    expect(events(snapshot, "cache_created")).toBe(1);
    expect(phases(snapshot, "lock_wait", "ok")).toBe(1);
    // One timed phase per Git fetch command: the head, then the base.
    expect(phases(snapshot, "fetch", "ok")).toBe(2);
    expect(phases(snapshot, "fetch", "error")).toBe(0);
    expect(phases(snapshot, "verify", "ok")).toBe(1);
    expect(phases(snapshot, "gc")).toBe(0);
    expect(phases(snapshot, "link", "ok")).toBe(1);
    const coldFetched = transferred(snapshot, "fetched")!;
    expect(coldFetched.operations).toBe(2);
    expect(coldFetched.files).toBeGreaterThan(0);
    expect(coldFetched.bytes).toBeGreaterThan(0);
    // Linking into the checkout writes no object data: every cached object file is a hard link.
    const linked = transferred(snapshot, "hardlink")!;
    expect(linked.files).toBeGreaterThan(0);
    expect(linked.bytes).toBeGreaterThan(0);
    expect(transferred(snapshot, "stream")).toBeUndefined();
    expect(transferred(snapshot, "reflink")).toBeUndefined();
    expect(snapshot.events.map((entry) => entry.event)).not.toContain("fetch_ref_fallback");
    expectNoSensitiveNames(snapshot, f, ["attempt-secret-1"]);

    collector.reset();
    await populateBare(f, 2, { observation });
    snapshot = collector.snapshot();
    expect(events(snapshot, "cache_created")).toBe(0);
    // A warm cache still runs both fetch commands, but only the new pull request's objects arrive.
    expect(phases(snapshot, "fetch", "ok")).toBe(2);
    const warmFetched = transferred(snapshot, "fetched")!;
    expect(warmFetched.operations).toBe(2);
    expect(warmFetched.bytes).toBeGreaterThan(0);
    expect(warmFetched.bytes).toBeLessThan(coldFetched.bytes);
    expect(phases(snapshot, "link")).toBe(0);
    expect(transferred(snapshot, "hardlink")).toBeUndefined();

    collector.reset();
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "attempt-secret-1",
    };
    const evidence = await retainRepositoryEvidence({ ...location, headSha: f.heads[0], baseSha: f.base, observation });
    snapshot = collector.snapshot();
    expect(phases(snapshot, "retain_lock_wait", "ok")).toBe(1);
    expect(phases(snapshot, "retain", "ok")).toBe(1);
    // Graph verification runs after the lock is released and is its own phase.
    expect(phases(snapshot, "verify", "ok")).toBe(1);
    expect(transferred(snapshot, "hardlink")!.files).toBeGreaterThan(0);
    expect(snapshot.phases.every((series) => series.role === role)).toBe(true);
    expectNoSensitiveNames(snapshot, f, ["attempt-secret-1", evidence.generationId]);
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("observing a controller cache preparation runs exactly the same Git commands", async () => {
  const f = await fixture();
  try {
    // Paths differ only in the workspace directory name.
    const record =
      (calls: string[]) =>
      (gitDir: string, ...args: string[]) => {
        calls.push(`${gitDir.replace(/\/(?:plain|observed)\//, "/workspace/")} ${args.join(" ")}`);
        return command(args, undefined, { GIT_DIR: gitDir });
      };
    const plain: string[] = [];
    const observed: string[] = [];
    const plainRoot = join(f.root, "plain");
    const observedRoot = join(f.root, "observed");
    await populateBare(f, 1, { workspaceRoot: plainRoot, attemptId: "same", git: record(plain) });
    const collector = createSourceObservationCollector();
    await populateBare(f, 1, {
      workspaceRoot: observedRoot,
      attemptId: "same",
      git: record(observed),
      observation: collector.observation(role),
    });
    expect(observed).toEqual(plain);
    expect(plain.length).toBeGreaterThan(0);
    const cache = (root: string) => join(root, repositoryCacheDirectoryName, "github.com", "acme", "widget.git");
    const refs = (root: string) =>
      command(["for-each-ref", "--format=%(refname) %(objectname)"], undefined, { GIT_DIR: cache(root) });
    expect(await refs(observedRoot)).toBe(await refs(plainRoot));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a failed wait observer cannot strand the acquired cache lock", async () => {
  const f = await fixture();
  try {
    const observation = createSourceObservationCollector().observation(role);
    const failed = new Error("observer failed");
    const observer = {
      ...observation.observer,
      phase() {
        throw failed;
      },
    };
    await expect(populateBare(f, 1, { observation: { role, observer } })).rejects.toBe(failed);
    await populateBare(f, 1, { signal: AbortSignal.timeout(3000) });
    await lstat(join(f.cache, "objects"));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
}, 10000);

test("a failed cache fetch is the same error observed or not and records the fallback and the kept cache", async () => {
  const f = await fixture();
  try {
    const outage = new Error("GitHub outage");
    const failingFetch = (gitDir: string, ...args: string[]) =>
      args[0] === "fetch" ? Promise.reject(outage) : command(args, undefined, { GIT_DIR: gitDir });
    await expect(populateBare(f, 1, { workspaceRoot: join(f.root, "plain"), git: failingFetch })).rejects.toBe(outage);
    const collector = createSourceObservationCollector();
    const observation = collector.observation(role);
    await expect(populateBare(f, 1, { git: failingFetch, observation })).rejects.toBe(outage);
    // Both keep the cache, which is still a repository.
    await lstat(join(f.root, "plain", repositoryCacheDirectoryName, "github.com", "acme", "widget.git", "objects"));
    await lstat(join(f.cache, "objects"));
    const snapshot = collector.snapshot();
    expect(phases(snapshot, "fetch", "error")).toBe(2);
    expect(phases(snapshot, "fetch", "ok")).toBe(0);
    expect(phases(snapshot, "verify")).toBe(0);
    expect(events(snapshot, "fetch_ref_fallback")).toBe(1);
    expect(events(snapshot, "fetch_failed")).toBe(1);
    expect(events(snapshot, "cache_kept")).toBe(1);
    expect(events(snapshot, "cache_discarded")).toBe(0);
    // Nothing arrived, but both attempts are still counted.
    expect(transferred(snapshot, "fetched")).toMatchObject({ operations: 2, files: 0, bytes: 0 });
    expect(JSON.stringify(snapshot)).not.toContain("outage");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cancelled cache lock wait is an aborted outcome, not a held cache", async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.cache, ".."), { recursive: true });
    const release = await acquireNativeFileLock(join(f.cache, "..", "widget.lock"), 0);
    try {
      const aborter = new AbortController();
      const collector = createSourceObservationCollector();
      const pending = populateBare(f, 1, { signal: aborter.signal, observation: collector.observation(role) });
      await Bun.sleep(200);
      aborter.abort(new Error("review cancelled"));
      await expect(pending).rejects.toThrow("review cancelled");
      const snapshot = collector.snapshot();
      expect(phases(snapshot, "lock_wait", "aborted")).toBe(1);
      expect(phases(snapshot, "lock_wait", "ok")).toBe(0);
      expect(events(snapshot, "cache_held")).toBe(0);
      expect(phases(snapshot, "fetch")).toBe(0);
    } finally {
      release();
    }
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("discard and eviction record pinned, discarded and evicted caches", async () => {
  const f = await fixture();
  try {
    const collector = createSourceObservationCollector();
    const observation = collector.observation(role);
    const location = {
      workspaceRoot: f.workspace,
      host: "github.com",
      repository: { owner: "acme", name: "widget" },
      attemptId: "pinned-attempt",
    };
    await populateBare(f, 1, { attemptId: location.attemptId });
    const evidence = await retainRepositoryEvidence({ ...location, headSha: f.heads[0], baseSha: f.base });
    await discardRepositoryCache({ ...location, observation });
    await lstat(join(f.cache, "objects"));
    expect(events(collector.snapshot(), "cache_pinned")).toBe(1);
    expect(events(collector.snapshot(), "cache_discarded")).toBe(0);
    await releaseRepositoryEvidence({ ...location, generationId: evidence.generationId });
    await discardRepositoryCache({ ...location, observation });
    await expect(lstat(f.cache)).rejects.toThrow();
    expect(events(collector.snapshot(), "cache_discarded")).toBe(1);

    collector.reset();
    await populateBare(f, 1);
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(join(f.cache, "..", "widget.lock"), old, old);
    expect(await evictInactiveRepositoryCaches(f.workspace, Date.now(), 1, observation)).toBe(1);
    await expect(lstat(f.cache)).rejects.toThrow();
    const snapshot = collector.snapshot();
    expect(phases(snapshot, "evict", "ok")).toBe(1);
    expect(events(snapshot, "evicted_stale")).toBe(1);
    expectNoSensitiveNames(snapshot, f, ["pinned-attempt"]);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
