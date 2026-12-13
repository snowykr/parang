import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FakeGitHubState } from "./release-gh.js";

// A disposable bare origin, a clone of it and a fake `gh` first on PATH. The real repository and
// GitHub are never used. The history starts at a published 0.1.0 whose manifest is on main.

const script = join(import.meta.dir, "..", "..", "scripts", "release.ts");
export const repository = "fixture/parang";

export const initialChangelog = `# Changelog

## [Unreleased]

## [0.1.0] - 2026-10-13

Initial deployment.
`;

export interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class ReleaseRepository {
  readonly origin: string;
  readonly clone: string;
  readonly env: Record<string, string>;
  private runId = 100;
  private clock = 0;

  constructor(private readonly base: string) {
    const bin = join(base, "bin");
    const home = join(base, "home");
    for (const directory of [bin, home, join(base, "tmp")]) mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "release-gh.ts")}' "$@"\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    this.origin = join(base, "origin.git");
    this.clone = join(base, "clone");
    this.env = {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: home,
      TMPDIR: join(base, "tmp"),
      TZ: "UTC",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      FAKE_GH_STATE: join(base, "github.json"),
      FAKE_GH_LOG: join(base, "gh.log"),
    };
    this.saveState({
      repository,
      origin: this.origin,
      nextNumber: 100,
      issues: {},
      pulls: [],
      reviews: {},
      pullComments: {},
      checks: {},
      runs: [],
      closing: {},
      releases: [
        {
          id: 9000,
          tag: "v0.1.0",
          title: "parang v0.1.0",
          body: "Initial deployment.",
          draft: false,
          prerelease: false,
          latest: true,
        },
      ],
      failures: [],
    });
    this.git(base, "init", "-q", "--bare", "-b", "main", this.origin);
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

  git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(["git", ...args], { cwd, env: this.env, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  }

  local(...args: string[]): string {
    return this.git(this.clone, ...args);
  }

  remote(...args: string[]): string {
    return this.git(this.origin, ...args);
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

  state(): FakeGitHubState {
    return JSON.parse(readFileSync(this.env.FAKE_GH_STATE!, "utf8")) as FakeGitHubState;
  }

  private saveState(state: FakeGitHubState): void {
    writeFileSync(this.env.FAKE_GH_STATE!, JSON.stringify(state));
  }

  update(change: (state: FakeGitHubState) => void): void {
    const state = this.state();
    change(state);
    this.saveState(state);
  }

  issue(number: number, title: string): void {
    this.update((state) => {
      state.issues[number] = {
        title,
        state: "open",
        reason: null,
        labels: [],
        comments: [],
        events: [],
        repository,
      };
    });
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

  /** CI, GitGuardian and Parang all pass for the head of a promotion pull request. */
  passGates(pull: number, options: { gitGuardian?: string; verdict?: string } = {}): void {
    this.update((state) => {
      const { headSha, headRef } = state.pulls.find((entry) => entry.number === pull)!;
      state.runs.push(this.ciRun(headSha, "pull_request", headRef, "success"));
      state.checks[headSha] = [
        {
          name: "GitGuardian Security Checks",
          appId: 46505,
          status: "completed",
          conclusion: options.gitGuardian ?? "success",
        },
      ];
      state.reviews[pull] = [...(state.reviews[pull] ?? []), this.review(headSha, options.verdict ?? "APPROVED")];
    });
  }

  ciRun(headSha: string, event: string, branch: string, conclusion: string): FakeGitHubState["runs"][number] {
    return {
      id: ++this.runId,
      path: ".github/workflows/ci.yml",
      event,
      branch,
      headSha,
      status: "completed",
      conclusion,
      jobs: ["Check", "Test", "Test (arm64)"].map((name) => ({ name, status: "completed", conclusion })),
    };
  }

  review(commit: string, verdict: string, login = "fixture") {
    return {
      login,
      commit,
      body: `## Verdict\n\n**${verdict}**\n\n## Summary\n\nText.\n\n<!-- parang:pub.v2:${"a".repeat(64)} -->`,
      submittedAt: `2026-12-13T00:00:${String(++this.clock).padStart(2, "0")}Z`,
    };
  }

  /** Squash-merges an open promotion pull request, and deletes its branch as GitHub does. */
  mergePromotion(pull: number, options: { tree?: string } = {}): string {
    const { headRef, headSha } = this.state().pulls.find((entry) => entry.number === pull)!;
    const commit = this.remote(
      "commit-tree",
      options.tree ?? `${headSha}^{tree}`,
      "-p",
      "main",
      "-m",
      `Release (#${pull})\n\nCo-authored-by: Someone <someone@example.invalid>`,
    );
    this.remote("update-ref", "refs/heads/main", commit);
    this.remote("update-ref", "-d", `refs/heads/${headRef}`);
    this.update((state) => {
      Object.assign(state.pulls.find((entry) => entry.number === pull)!, { state: "closed", mergeCommit: commit });
      state.runs.push(this.ciRun(commit, "push", "main", "success"));
    });
    return commit;
  }

  release(...args: string[]): Result {
    return this.run(args, {});
  }

  /** The script as the Release workflow runs it. */
  workflow(...args: string[]): Result {
    return this.run(args, { GITHUB_ACTIONS: "true" });
  }

  private run(args: readonly string[], env: Record<string, string>): Result {
    const result = Bun.spawnSync([process.execPath, script, ...args], {
      cwd: this.clone,
      env: { ...this.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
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

  /** Every write the script asked GitHub for. */
  writes(): string[] {
    const log = this.env.FAKE_GH_LOG!;
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("GET "));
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
