import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FakeGitHubState, releaseWorkflowTitle } from "./rehearsal-gh.js";

const script = join(import.meta.dir, "..", "release.ts");

export interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * A bare origin and a clone of it in a temporary directory, with a stand-in for GitHub first on
 * PATH. The release script runs in it unchanged, and can reach neither the real origin nor GitHub.
 */
export class DisposableRepository {
  readonly origin: string;
  readonly clone: string;
  readonly env: Record<string, string>;
  private runId = 100;
  private clock = 0;

  constructor(
    protected readonly base: string,
    readonly repository: string,
    releases: FakeGitHubState["releases"],
  ) {
    const bin = join(base, "bin");
    const home = join(base, "home");
    for (const directory of [bin, home, join(base, "tmp")]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nexec "$FAKE_GH_BUN" "$FAKE_GH_SCRIPT" "$@"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    this.origin = join(base, "origin.git");
    this.clone = join(base, "clone");
    this.env = {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: home,
      TMPDIR: join(base, "tmp"),
      FAKE_GH_BUN: process.execPath,
      FAKE_GH_SCRIPT: join(import.meta.dir, "rehearsal-gh.ts"),
      ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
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
      web: "https://github.test",
      nextNumber: 100,
      issues: {},
      pulls: [],
      reviews: {},
      pullComments: {},
      checks: {},
      runs: [],
      closing: {},
      releases,
      failures: [],
    });
    this.git(base, "init", "-q", "--bare", "-b", "main", this.origin);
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

  state(): FakeGitHubState {
    return JSON.parse(readFileSync(this.env.FAKE_GH_STATE!, "utf8")) as FakeGitHubState;
  }

  protected saveState(state: FakeGitHubState): void {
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
        repository: this.repository,
      };
    });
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
      title: "",
      path: ".github/workflows/ci.yml",
      event,
      branch,
      headSha,
      status: "completed",
      conclusion,
      jobs: ["Check", "Test", "Test (arm64)"].map((name) => ({ name, status: "completed", conclusion })),
    };
  }

  review(commit: string, verdict: string, login = this.repository.split("/")[0]!) {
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

  protected run(args: readonly string[], env: Record<string, string>): Result {
    const result = Bun.spawnSync([process.execPath, script, ...args], {
      cwd: this.clone,
      env: { ...this.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }

  /**
   * What GitHub does after the operator pushed a tag: the Release workflow with its jobs. Runs that
   * were started by a dispatch are executed the same way.
   */
  runReleaseWorkflow(version: string): Result[] {
    return this.execute("release.yml", releaseWorkflowTitle("release.yml", version), [
      ["publish-release", version],
      ["issues", version],
      ["backmerge", version],
    ]);
  }

  runIssuesWorkflow(version: string): Result[] {
    return this.execute("release-issues.yml", releaseWorkflowTitle("release-issues.yml", version), [
      ["issues", version],
    ]);
  }

  private execute(workflow: string, title: string, jobs: readonly string[][]): Result[] {
    const path = `.github/workflows/${workflow}`;
    const queued = this.state().runs.find((run) => run.path === path && run.title === title && run.status === "queued");
    const id = queued?.id ?? ++this.runId;
    if (queued === undefined)
      this.update((state) => {
        const run = { path, event: "push", branch: "", headSha: "", status: "queued", conclusion: null, jobs: [] };
        state.runs.push({ id, title, ...run });
      });
    const results: Result[] = [];
    for (const job of jobs) {
      // The first job is the one the others need.
      if (results[0] !== undefined && results[0].code !== 0) break;
      results.push(this.workflow(...job));
    }
    this.update((state) => {
      Object.assign(state.runs.find((run) => run.id === id)!, {
        status: "completed",
        conclusion: results.every((result) => result.code === 0) ? "success" : "failure",
      });
    });
    return results;
  }

  /** Every write the script asked GitHub for. */
  writes(): string[] {
    const log = this.env.FAKE_GH_LOG!;
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("GET "));
  }
}
