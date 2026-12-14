import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal, Unavailable } from "./errors.js";

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function run(
  command: readonly string[],
  options: { readonly cwd: string; readonly env?: Record<string, string>; readonly input?: string },
): RunResult {
  const result = Bun.spawnSync([...command], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdin: options.input === undefined ? "ignore" : Buffer.from(options.input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

export interface RemoteTag {
  /** The tag object of an annotated tag, or the commit itself for a lightweight one. */
  readonly object: string;
  readonly commit: string;
}

export interface RemoteRefs {
  readonly heads: ReadonlyMap<string, string>;
  readonly tags: ReadonlyMap<string, RemoteTag>;
}

/**
 * The git repository the command runs in. Remote state is read with `ls-remote` and fetched by
 * object only: no local branch, remote-tracking ref, tag or FETCH_HEAD ever changes. A `scratch`
 * repository also keeps every fetched and built object in a temporary directory.
 */
export class Git {
  private constructor(
    readonly root: string,
    /** Where this repository's objects are, the scratch directory first. */
    readonly objectDirectories: readonly string[],
    private readonly scratchDirectory: string | undefined,
    private readonly env: Record<string, string>,
  ) {}

  static open(cwd: string, options: { readonly scratch: boolean }): Git {
    const root = run(["git", "rev-parse", "--show-toplevel"], { cwd });
    if (root.code !== 0) throw new Refusal("The current directory is not inside a git repository");
    const top = root.stdout.trim();
    const objects = run(["git", "rev-parse", "--path-format=absolute", "--git-path", "objects"], { cwd: top });
    if (objects.code !== 0) throw new Refusal(`git rev-parse failed: ${objects.stderr.trim()}`);
    const shared = objects.stdout.trim();
    if (!options.scratch) return new Git(top, [shared], undefined, {});
    const scratch = mkdtempSync(join(tmpdir(), "parang-release-objects-"));
    return new Git(top, [scratch, shared], scratch, {
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: shared,
    });
  }

  close(): void {
    if (this.scratchDirectory !== undefined) rmSync(this.scratchDirectory, { recursive: true, force: true });
  }

  try(args: readonly string[], options: { readonly env?: Record<string, string>; readonly input?: string } = {}) {
    return run(["git", ...args], { cwd: this.root, ...options, env: { ...this.env, ...options.env } });
  }

  /** Standard output without its final newline; a failure is a refusal. */
  text(args: readonly string[], options: { readonly env?: Record<string, string>; readonly input?: string } = {}) {
    const result = this.try(args, options);
    if (result.code !== 0)
      throw new Refusal(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
    return result.stdout.replace(/\n$/, "");
  }

  requireCleanTree(): void {
    const status = this.text(["status", "--porcelain", "--untracked-files=normal"]);
    if (status !== "") throw new Refusal(`The working tree is not clean:\n${status}`);
  }

  remoteRefs(): RemoteRefs {
    const result = this.try(["ls-remote", "origin", "refs/heads/*", "refs/tags/v*"]);
    if (result.code !== 0) throw new Unavailable(`Cannot read origin: ${result.stderr.trim()}`);
    const heads = new Map<string, string>();
    const objects = new Map<string, string>();
    const peeled = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const [sha, ref] = line.split("\t");
      if (sha === undefined || ref === undefined) continue;
      if (ref.startsWith("refs/heads/")) heads.set(ref.slice("refs/heads/".length), sha);
      else if (ref.endsWith("^{}")) peeled.set(ref.slice("refs/tags/".length, -3), sha);
      else objects.set(ref.slice("refs/tags/".length), sha);
    }
    const tags = new Map([...objects].map(([tag, object]) => [tag, { object, commit: peeled.get(tag) ?? object }]));
    return { heads, tags };
  }

  /** Brings the objects of remote refs in, and checks that they still hold `expected`. */
  fetch(refs: readonly string[], expected: readonly string[]): void {
    const result = this.try([
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      "--refmap=",
      "origin",
      ...refs,
    ]);
    if (result.code !== 0) throw new Unavailable(`Cannot fetch from origin: ${result.stderr.trim()}`);
    for (const commit of expected)
      if (!this.hasCommit(commit)) throw new Refusal(`origin changed while it was read (${commit}); run again`);
  }

  hasCommit(sha: string): boolean {
    return this.try(["cat-file", "-e", `${sha}^{commit}`]).code === 0;
  }

  localBranch(name: string): string | undefined {
    const result = this.try(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  isAncestor(ancestor: string, commit: string): boolean {
    const result = this.try(["merge-base", "--is-ancestor", ancestor, commit]);
    if (result.code > 1) throw new Refusal(`git merge-base failed: ${result.stderr.trim()}`);
    return result.code === 0;
  }

  tree(commit: string): string {
    return this.text(["rev-parse", "--verify", `${commit}^{tree}`]);
  }

  parents(commit: string): string[] {
    return this.text(["show", "-s", "--format=%P", commit]).split(" ").filter(Boolean);
  }

  message(commit: string): string {
    return this.text(["show", "-s", "--format=%B", commit]).trimEnd();
  }

  /** The exact text of a file in a commit, or undefined when the commit does not have it. */
  file(commit: string, path: string): string | undefined {
    if (this.text(["ls-tree", "--name-only", commit, "--", path]) === "") return undefined;
    const result = this.try(["cat-file", "blob", `${commit}:${path}`]);
    if (result.code !== 0) throw new Refusal(`Cannot read ${path} of ${commit}: ${result.stderr.trim()}`);
    return result.stdout;
  }

  /** The tree of `commit` with `files` written over it; everything else is taken as is. */
  treeWith(commit: string, files: ReadonlyMap<string, string>): string {
    const directory = mkdtempSync(join(tmpdir(), "parang-release-index-"));
    const env = { GIT_INDEX_FILE: join(directory, "index") };
    try {
      this.text(["read-tree", commit], { env });
      for (const [path, content] of files) {
        const blob = this.text(["hash-object", "-w", "--stdin"], { input: content });
        this.text(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
      }
      return this.text(["write-tree"], { env });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  changedPaths(from: string, to: string): string[] {
    return this.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]).split("\0").filter(Boolean);
  }

  /** The tree of git's own three-way merge; a conflicting file holds its conflict markers. */
  mergeTree(base: string, ours: string, theirs: string): string {
    const result = this.try(["merge-tree", "--write-tree", `--merge-base=${base}`, ours, theirs]);
    if (result.code > 1) throw new Refusal(`git merge-tree failed: ${result.stderr.trim()}`);
    return result.stdout.split("\n", 1)[0]!;
  }

  commitTree(tree: string, parents: readonly string[], message: string): string {
    return this.text(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-F", "-"], {
      input: `${message}\n`,
    });
  }
}
