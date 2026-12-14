import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DisposableRepository, type Result } from "../../scripts/release/disposable.js";

export type { Result } from "../../scripts/release/disposable.js";

const script = join(import.meta.dir, "..", "..", "scripts", "release.ts");
const repository = "fixture/parang";

const initialChangelog = `# Changelog

## [Unreleased]

## [0.1.0] - 2026-10-13

Initial deployment.
`;

/** A disposable repository whose history starts at a published 0.1.0 with its manifest on main. */
export class ReleaseRepository extends DisposableRepository {
  constructor(base: string) {
    super(base, repository, [
      {
        id: 9000,
        tag: "v0.1.0",
        title: "parang v0.1.0",
        body: "Initial deployment.",
        draft: false,
        prerelease: false,
        latest: true,
      },
    ]);
    this.env.TZ = "UTC";
    this.git(base, "clone", "-q", this.origin, this.clone);
    this.local("symbolic-ref", "HEAD", "refs/heads/develop");
    this.write({
      "package.json": `{\n  "name": "parang",\n  "version": "0.1.0",\n  "repository": {\n    "type": "git",\n    "url": "https://github.com/${repository}.git"\n  }\n}\n`,
      "CHANGELOG.md": initialChangelog,
      "src/kept.ts": "export const kept = 1;\n",
    });
    this.local("add", ".");
    this.local("commit", "-q", "-m", "Initial");
    const source = this.local("rev-parse", "HEAD");
    // main's history is its own, as it is after years of squashed promotions.
    this.local("checkout", "-q", "--orphan", "main");
    this.write({
      "releases/0.1.0.json": `${JSON.stringify(
        {
          schema: 1,
          repository,
          version: "0.1.0",
          date: "2026-10-13",
          previous: { tag: "v0.0.9", commit: source, source },
          mainBase: source,
          source,
          pullRequests: [],
          reviewedCommits: [],
          issues: { resolved: [], related: [] },
          compatibility: "Initial deployment.",
        },
        null,
        2,
      )}\n`,
    });
    this.local("add", ".");
    this.local("commit", "-q", "-m", "Release 0.1.0\n\nCo-authored-by: Someone <someone@example.invalid>");
    this.local("tag", "-a", "v0.1.0", "-m", "parang v0.1.0");
    this.local("push", "-q", "origin", "main", "develop", "v0.1.0");
    this.local("checkout", "-q", "develop");
    this.sync("0.1.0");
  }

  write(files: Record<string, string>): void {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(this.clone, path)), { recursive: true });
      writeFileSync(join(this.clone, path), content);
    }
  }

  /** An input file outside the working tree. */
  input(name: string, content: unknown): string {
    const path = join(this.base, name);
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
  }

  /** Commits on develop as GitHub squashes a pull request there; `change` edits the clone. */
  land(title: string, body: string, change: () => void): { number: number; commit: string } {
    this.local("checkout", "-q", "develop");
    change();
    const number = this.state().nextNumber;
    this.local("add", "-A");
    this.local("commit", "-q", "-m", `${title} (#${number})\n\n${body}`);
    this.local("push", "-q", "origin", "develop");
    const commit = this.local("rev-parse", "HEAD");
    this.update((state) => {
      state.nextNumber += 1;
      const headRef = `feature-${number}`;
      state.pulls.push({
        number,
        title,
        body,
        base: "develop",
        headRef,
        headSha: commit,
        state: "closed",
        mergeCommit: commit,
      });
    });
    return { number, commit };
  }

  /** Merges a release tag into develop without a conflict policy: the fixture has no later work then. */
  sync(version: string): string {
    this.local("fetch", "-q", "origin");
    this.local("checkout", "-q", "develop");
    const tag = `v${version}`;
    const commit = this.local(
      "commit-tree",
      `${tag}^{tree}`,
      "-p",
      "develop",
      "-p",
      `${tag}^{commit}`,
      "-m",
      `chore: sync main after ${version}`,
    );
    this.local("merge", "-q", "--ff-only", commit);
    this.local("push", "-q", "origin", "develop");
    return commit;
  }

  /** A new checkout of origin, as on another machine. */
  reclone(): void {
    rmSync(this.clone, { recursive: true, force: true });
    this.git(this.base, "clone", "-q", "-b", "develop", this.origin, this.clone);
  }

  /** Runs the same command several times at once. */
  async concurrently(count: number, ...args: string[]): Promise<Result[]> {
    const processes = Array.from({ length: count }, () =>
      Bun.spawn([process.execPath, script, ...args], {
        cwd: this.clone,
        env: this.env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    return Promise.all(
      processes.map(async (child) => {
        const [stdout, stderr] = [await new Response(child.stdout).text(), await new Response(child.stderr).text()];
        return { code: await child.exited, stdout, stderr };
      }),
    );
  }

  /** prepare, promote, pass the gates and merge; returns the squash commit and its pull request. */
  ship(version: string, scope: Record<string, unknown> = {}): { commit: string; pull: number } {
    const complete = { resolved: [], related: [], reviewedCommits: [], compatibility: "No migration.", ...scope };
    const inputs = [
      "--scope",
      this.input("ship-scope.json", complete),
      "--notes",
      this.input("ship-notes.md", `### Fixed\n\n- Fixed in ${version}.\n`),
    ];
    for (const args of [
      ["prepare", version, ...inputs],
      ["promote", version],
    ]) {
      const result = this.release(...args);
      if (result.code !== 0) throw new Error(result.stderr);
    }
    const pull = this.state().pulls.find((entry) => entry.headRef === `release/${version}`)!.number;
    this.passGates(pull);
    const commit = this.mergePromotion(pull);
    // Recovery works without anything the operator's checkout kept.
    this.local("branch", "-D", `release/${version}`);
    return { commit, pull };
  }

  /** Pushes the tag and publishes its release. */
  publish(version: string): void {
    for (const result of [this.release("publish", version), this.workflow("publish-release", version)])
      if (result.code !== 0) throw new Error(result.stderr);
  }

  /** Everything a dry run must leave alone: both repositories' refs, the object store, the tree and GitHub. */
  snapshot(): string {
    const objects = this.local("rev-parse", "--path-format=absolute", "--git-path", "objects");
    const files = [...new Bun.Glob("**/*").scanSync({ cwd: objects, onlyFiles: true })].sort();
    return JSON.stringify({
      local: this.local("for-each-ref"),
      origin: this.remote("for-each-ref"),
      status: this.local("status", "--porcelain"),
      fetchHead: existsSync(join(this.clone, ".git", "FETCH_HEAD")),
      files,
      temporary: [...new Bun.Glob("**/*").scanSync({ cwd: join(this.base, "tmp"), onlyFiles: false, dot: true })],
      writes: this.writes(),
    });
  }
}
