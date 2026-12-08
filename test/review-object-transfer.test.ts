import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptReviewObjectBundle,
  createReviewObjectBundle,
  runReviewObjectGit,
  verifyReviewObjectGraph,
} from "../src/runtime/review-object-transfer.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

async function fixture(objectFormat: "sha1" | "sha256" = "sha1") {
  const root = await mkdtemp(join(tmpdir(), "parang-object-transfer-"));
  const source = join(root, "source");
  await mkdir(source);
  await git(source, "init", "--quiet", "--initial-branch=main", `--object-format=${objectFormat}`);
  await git(source, "config", "user.name", "Test");
  await git(source, "config", "user.email", "test@example.invalid");
  const commits: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    await writeFile(join(source, "file.txt"), `version ${i}\n`);
    await git(source, "add", ".");
    await git(source, "commit", "--quiet", "-m", `commit ${i}`);
    commits.push(await git(source, "rev-parse", "HEAD"));
  }
  const gitDir = join(root, "objects.git");
  await git(source, "clone", "--bare", "--quiet", source, gitDir);
  return {
    root,
    source,
    gitDir,
    ancestor: commits[0]!,
    prerequisite: commits[1]!,
    baseSha: commits[2]!,
    headSha: commits[3]!,
    transferRoot: join(root, "transfers"),
    evidenceRoot: join(root, "evidence"),
  };
}

test.each([
  "sha1",
  "sha256",
] as const)("verified %s full bundles retain history, trees and blobs without the source cache", async (objectFormat) => {
  const f = await fixture(objectFormat);
  try {
    const bundle = await createReviewObjectBundle({ ...f, transferId: "transfer-1" });
    const accepted = await acceptReviewObjectBundle({ ...f, bundlePath: bundle.bundlePath, attemptId: "attempt-1" });
    await rm(f.gitDir, { recursive: true });
    expect(accepted.graph).toEqual({ headSha: f.headSha, baseSha: f.baseSha, mergeBaseSha: f.baseSha });
    expect(await runReviewObjectGit(accepted.gitDir, "show", `${f.ancestor}:file.txt`)).toBe("version 0");
    expect((await runReviewObjectGit(accepted.gitDir, "log", "--format=%H", f.headSha)).split("\n")).toHaveLength(4);
    expect(await runReviewObjectGit(accepted.gitDir, "diff", f.baseSha, f.headSha)).toContain("+version 3");
    await expect(lstat(join(accepted.gitDir, "objects/info/alternates"))).rejects.toThrow();
    await expect(
      acceptReviewObjectBundle({ ...f, bundlePath: bundle.bundlePath, attemptId: "attempt-1" }),
    ).rejects.toThrow("already exists");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("incremental bundles require complete local prerequisite history before publication", async () => {
  const f = await fixture();
  try {
    const bundle = await createReviewObjectBundle({
      ...f,
      transferId: "incremental",
      prerequisiteShas: [f.prerequisite],
    });
    await expect(
      acceptReviewObjectBundle({ ...f, bundlePath: bundle.bundlePath, attemptId: "missing-prerequisite" }),
    ).rejects.toThrow();
    await expect(lstat(join(f.evidenceRoot, "missing-prerequisite"))).rejects.toThrow();
    const seed = join(f.root, "seed.git");
    await git(f.source, "clone", "--bare", "--quiet", f.source, seed);
    const accepted = await acceptReviewObjectBundle({
      ...f,
      bundlePath: bundle.bundlePath,
      attemptId: "complete",
      prerequisiteGitDir: seed,
    });
    expect(await runReviewObjectGit(accepted.gitDir, "show", `${f.ancestor}:file.txt`)).toBe("version 0");
    // The prerequisite tip still exists, but one of its ancestors does not.
    await rm(join(seed, "objects", f.ancestor.slice(0, 2), f.ancestor.slice(2)));
    await expect(
      acceptReviewObjectBundle({
        ...f,
        bundlePath: bundle.bundlePath,
        attemptId: "broken-prerequisite",
        prerequisiteGitDir: seed,
      }),
    ).rejects.toThrow();
    await expect(lstat(join(f.evidenceRoot, "broken-prerequisite"))).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "ancestor",
  "blob",
] as const)("verification rejects a missing reachable %s even when both tip commits exist", async (missing) => {
  const f = await fixture();
  try {
    const object =
      missing === "ancestor" ? f.ancestor : await runReviewObjectGit(f.gitDir, "rev-parse", `${f.ancestor}:file.txt`);
    await rm(join(f.gitDir, "objects", object.slice(0, 2), object.slice(2)));
    await runReviewObjectGit(f.gitDir, "cat-file", "-e", `${f.headSha}^{commit}`);
    await runReviewObjectGit(f.gitDir, "cat-file", "-e", `${f.baseSha}^{commit}`);
    await expect(verifyReviewObjectGraph(f)).rejects.toThrow();
    await expect(createReviewObjectBundle({ ...f, transferId: "incomplete" })).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test.each([
  "shallow",
  "alternates",
  "http-alternates",
  "promisor",
  "partial-config",
  "grafts",
  "symlink",
  "packed-replacement",
  "config-include",
] as const)("verification refuses %s escape without fetching", async (kind) => {
  const f = await fixture();
  try {
    if (kind === "shallow") await writeFile(join(f.gitDir, "shallow"), `${f.baseSha}\n`);
    if (kind === "alternates" || kind === "http-alternates")
      await writeFile(join(f.gitDir, "objects/info", kind), `${f.source}/.git/objects\n`);
    if (kind === "promisor") await writeFile(join(f.gitDir, "objects/pack/pack-deadbeef.promisor"), "");
    if (kind === "partial-config") {
      await runReviewObjectGit(f.gitDir, "config", "remote.origin.promisor", "true");
      await runReviewObjectGit(f.gitDir, "config", "remote.origin.url", "ssh://invalid.example.invalid/repo");
    }
    if (kind === "grafts") await writeFile(join(f.gitDir, "info/grafts"), `${f.headSha}\n`);
    if (kind === "symlink") await symlink(f.source, join(f.gitDir, "objects/escape"));
    if (kind === "packed-replacement") {
      await runReviewObjectGit(f.gitDir, "update-ref", `refs/replace/${f.headSha}`, f.baseSha);
      await runReviewObjectGit(f.gitDir, "pack-refs", "--all", "--prune");
    }
    if (kind === "config-include") {
      const external = join(f.root, "external-config");
      await writeFile(external, '[remote "escape"]\n    promisor = true\n');
      await runReviewObjectGit(f.gitDir, "config", "include.path", external);
    }
    await expect(verifyReviewObjectGraph(f)).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("bad, truncated, and wrong-tip bundles never publish attempt evidence", async () => {
  const f = await fixture();
  try {
    const bundle = await createReviewObjectBundle({ ...f, transferId: "valid" });
    const bytes = await readFile(bundle.bundlePath);
    for (const [id, data] of [
      ["not-bundle", Buffer.from("not a bundle\n")],
      ["truncated", bytes.subarray(0, bytes.length - 40)],
    ] as const) {
      const path = join(f.root, id);
      await writeFile(path, data);
      await expect(acceptReviewObjectBundle({ ...f, bundlePath: path, attemptId: id })).rejects.toThrow();
      await expect(lstat(join(f.evidenceRoot, id))).rejects.toThrow();
    }
    await expect(
      acceptReviewObjectBundle({
        ...f,
        headSha: "0".repeat(40),
        bundlePath: bundle.bundlePath,
        attemptId: "wrong-tip",
      }),
    ).rejects.toThrow();
    await expect(lstat(join(f.evidenceRoot, "wrong-tip"))).rejects.toThrow();
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("attempt paths and symlinked controller roots cannot redirect writes", async () => {
  const f = await fixture();
  try {
    for (const transferId of ["../escape", "/absolute", "a/b", "--option", ".", "a:revision", "a\nref"]) {
      await expect(createReviewObjectBundle({ ...f, transferId })).rejects.toThrow("identity");
      await expect(acceptReviewObjectBundle({ ...f, bundlePath: "/unused", attemptId: transferId })).rejects.toThrow(
        "identity",
      );
    }
    const outside = join(f.root, "outside");
    await mkdir(outside);
    await symlink(outside, f.transferRoot);
    await expect(createReviewObjectBundle({ ...f, transferId: "safe-id" })).rejects.toThrow("controller-owned");
    await expect(lstat(join(outside, "safe-id"))).rejects.toThrow();
    await expect(verifyReviewObjectGraph({ ...f, headSha: "HEAD:../../etc/passwd" })).rejects.toThrow("object ID");
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
