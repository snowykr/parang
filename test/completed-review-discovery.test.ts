import { Database } from "bun:sqlite";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { createProductionPassedReviewDispatcher } from "../src/cli/daemon/run.js";
import type { GhGateway, PullRequestData, PullRequestReview } from "../src/github-user/gh-gateway.js";
import type { CommandResult } from "../src/github-user/types.js";
import { StructuredLogger } from "../src/observability/logger.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import { renderFormalReview } from "../src/review/renderer.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciRollupChecks } from "./fixtures/ci-rollup.js";

const head = (digit: string): string => digit.repeat(40);
const repository = {
  id: "repo-discovery",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: false,
  reviewConfigId: "c".repeat(64),
};
const config = { providers: { github: {} } };
const reviewAt = "2026-08-20T00:01:00.000Z";
const requestAt = "2026-08-19T00:01:00.000Z";

function pullRequest(number: number, state: string, headRefOid = head(String(number % 10))): PullRequestData {
  return {
    number,
    authorLogin: "author",
    requestedReviewers: ["reviewer"],
    headRefOid,
    baseRefOid: head("b"),
    baseRefName: "main",
    title: "PR",
    body: "",
    state,
    isDraft: false,
    mergeable: "MERGEABLE",
  };
}

function review(state: string, commitId: string, submittedAt = reviewAt): PullRequestReview {
  return { id: Date.parse(submittedAt), state, commitId, login: "reviewer", submittedAt };
}

function canonicalBody(headSha: string): string {
  return renderFormalReview({
    verdict: "APPROVED",
    summary: "Read-only analysis completed.",
    findings: [],
    verification: ["Inspected admitted revisions."],
    limitations: [],
    axisCoverage: {
      A1: "Inspected",
      A2: "Inspected",
      A3: "Inspected",
      A4: "Inspected",
      A5: "Inspected",
      A6: "Inspected",
    },
    axisVerdicts: {
      A1: "APPROVED",
      A2: "APPROVED",
      A3: "APPROVED",
      A4: "APPROVED",
      A5: "APPROVED",
      A6: "APPROVED",
    },
    reviewedHeadSha: headSha,
    baseSha: head("b"),
    evidenceDigest: "e".repeat(64),
    marker: `<!-- parang:pub.v2:${"c".repeat(64)} -->`,
  });
}

function gatewayFor(
  pullRequests: ReadonlyMap<number, PullRequestData>,
  reviews: ReadonlyMap<number, readonly PullRequestReview[]>,
  commits: ReadonlyMap<number, readonly string[]> = new Map(),
  requestTimes: ReadonlyMap<number, string | undefined> = new Map(),
): GhGateway {
  const requested = [...pullRequests.values()].map((pull) => ({
    number: pull.number,
    headSha: pull.headRefOid,
    baseSha: pull.baseRefOid,
    authorLogin: pull.authorLogin,
    requestedReviewers: pull.requestedReviewers,
  }));
  return {
    verifyUser: async () => ({ id: "123", login: "reviewer" }),
    listOpenPullRequests: async () => requested,
    listReviewedByMePullRequests: async () => requested.filter((pr) => (reviews.get(pr.number)?.length ?? 0) > 0),
    getPullRequest: async (pr) => {
      const value = pullRequests.get(pr.number);
      if (!value) throw new Error(`missing PR ${pr.number}`);
      return value;
    },
    getPullRequestChecks: async () => ciRollupChecks(null, []),
    getPullRequestReviews: async (pr) => reviews.get(pr.number) ?? [],
    getPullRequestReviewRequests: async (pr) => {
      if (requestTimes.has(pr.number)) {
        const requestedAt = requestTimes.get(pr.number);
        return requestedAt === undefined ? [] : [{ login: "reviewer", requestedAt }];
      }
      if (pr.number >= 3) throw new Error("merged PR review-request timing must not be consulted");
      return [{ login: "reviewer", requestedAt: requestAt }];
    },
    getPullRequestCommitShas: async (pr) => {
      const value = commits.get(pr.number);
      if (!value) throw new Error(`missing commit history ${pr.number}`);
      return value;
    },
    run: async (): Promise<CommandResult> => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
}

const contendedMessage = "dashboard current-head persistence contended";

/** Reads one rendered Prometheus sample; undefined when the series was never emitted. */
function sample(
  registry: PrometheusMetrics,
  name: string,
  labels: Readonly<Record<string, string>>,
): number | undefined {
  const rendered = Object.entries(labels)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}="${value}"`)
    .join(",");
  const prefix = `${name}{${rendered}} `;
  const line = registry
    .render()
    .split("\n")
    .find((entry) => entry.startsWith(prefix));
  return line === undefined ? undefined : Number(line.slice(prefix.length));
}

function series(registry: PrometheusMetrics, name: string): string[] {
  return registry
    .render()
    .split("\n")
    .filter((line) => line.startsWith(`${name}{`));
}

test.each(["all", "terminal_candidates"] as const)("completed-review %s sweep lists open PRs once", async (scope) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const calls: string[] = [];
    const exact = pullRequest(7, "OPEN", head("a"));
    const control = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token" },
      runner: async ({ command, args, env }) => {
        expect(command).toBe("gh");
        expect(env.GH_TOKEN).toBe("fixture-token");
        const ok = (value: unknown): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
        if (args[0] === "api" && args[1] === "user") {
          calls.push("identity");
          return ok({ id: 123, login: "reviewer" });
        }
        if (args[0] === "api" && args[1] === "repos/acme/widget/pulls?state=open&per_page=100&page=1") {
          expect(args).toEqual(["api", args[1], "--method", "GET"]);
          calls.push("open");
          if (scope === "terminal_candidates") return ok([{ number: 7 }]);
          return ok([
            { number: 7, head: { sha: head("7") }, base: { sha: exact.baseRefOid }, user: { login: "reviewer" } },
          ]);
        }
        if (args[0] === "pr" && args[1] === "list" && args.includes("reviewed-by:@me")) {
          calls.push("reviewed");
          return ok([]);
        }
        if (args[0] === "pr" && args[1] === "view" && args[2] === "7") {
          calls.push("exact");
          return ok({ ...exact, author: { login: "reviewer" }, reviewRequests: [] });
        }
        if (args[1] === "repos/acme/widget/pulls/7/reviews?per_page=100") {
          calls.push("reviews");
          return ok([
            [
              {
                id: 12345,
                user: { login: "reviewer" },
                state: "COMMENTED",
                commit_id: exact.headRefOid,
                submitted_at: reviewAt,
                body: canonicalBody(exact.headRefOid),
              },
            ],
          ]);
        }
        if (args[1] === "repos/acme/widget/issues/7/timeline?per_page=100") {
          calls.push("timeline");
          return ok([[]]);
        }
        throw new Error(`Unexpected completed-review command: ${args.join(" ")}`);
      },
    });
    const result = await control.discoverCompletedReviews!(repository, scope);
    if (scope === "all") {
      expect(result).toMatchObject([
        { headSha: exact.headRefOid, pullRequestNumber: 7, status: "RESOLVED", reviewState: "COMMENTED" },
      ]);
      expect(
        database.sqlite
          .query("SELECT head_sha, publisher_user_id FROM completed_review_snapshots WHERE verified_comment_review = 1")
          .all(),
      ).toEqual([{ head_sha: exact.headRefOid, publisher_user_id: "123" }]);
      expect(calls).toEqual(["identity", "open", "reviewed", "exact", "reviews", "timeline"]);
    } else {
      expect(result).toEqual([]);
      expect(calls).toEqual(["identity", "open"]);
    }
  } finally {
    database.close();
  }
});

test.each([
  "capture",
  "commit",
] as const)("completed discovery counts dashboard %s contention in metrics instead of a per-event warning", async (phase) => {
  const database = new ParangDatabase(":memory:");
  const warn = spyOn(StructuredLogger.prototype, "warn").mockImplementation(() => {});
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pr = pullRequest(1, "OPEN", head("a"));
    const base = gatewayFor(new Map([[1, pr]]), new Map([[1, [review("APPROVED", pr.headRefOid)]]]));
    const calls: string[] = [];
    const gateway = {
      ...base,
      getPullRequest: async (ref: Parameters<GhGateway["getPullRequest"]>[0]) => {
        calls.push("get");
        return base.getPullRequest(ref);
      },
    };
    const busy = () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    };
    if (phase === "capture") repositories.captureDashboardHeadRead = busy;
    else repositories.commitDashboardHeadRead = busy;
    const registry = new PrometheusMetrics();
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      metrics: new ControlPlaneMetrics(registry),
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    expect(await runtime.discoverCompletedReviews!(repository)).toContainEqual(
      expect.objectContaining({
        pullRequestNumber: 1,
        headSha: pr.headRefOid,
        status: "RESOLVED",
        reviewState: "APPROVED",
      }),
    );
    expect(calls).toEqual(["get"]);
    expect(warn.mock.calls.map(([message]) => message)).not.toContain(contendedMessage);
    expect(sample(registry, "parang_dashboard_head_contention_total", { caller: "completed_discovery", phase })).toBe(
      phase === "commit" ? 2 : 1,
    );
    expect(sample(registry, "parang_dashboard_head_skipped_total", { caller: "completed_discovery" })).toBe(1);
    // Bounded labels only: repository and PR identities stay out of metrics.
    expect(registry.render()).not.toContain(repository.id);
  } finally {
    warn.mockRestore();
    database.close();
  }
});

test("one skipped head persistence is counted once per read even when several phases contend", async () => {
  const database = new ParangDatabase(":memory:");
  const warn = spyOn(StructuredLogger.prototype, "warn").mockImplementation(() => {});
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const first = pullRequest(1, "OPEN", head("a"));
    const second = pullRequest(2, "OPEN", head("c"));
    const gateway = gatewayFor(
      new Map([
        [1, first],
        [2, second],
      ]),
      new Map([
        [1, [review("APPROVED", first.headRefOid)]],
        [2, [review("APPROVED", second.headRefOid)]],
      ]),
    );
    const busy = () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY_SNAPSHOT" });
    };
    // Capture and invalidation both lose the writer lock; invalidation is retried after the GET.
    repositories.captureDashboardHeadRead = busy;
    repositories.invalidateDashboardHeadRead = busy;
    const registry = new PrometheusMetrics();
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      metrics: new ControlPlaneMetrics(registry),
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const observed = await runtime.discoverCompletedReviews!(repository);
    expect(observed.map((entry) => entry.pullRequestNumber).sort()).toEqual([1, 2]);
    expect(warn.mock.calls.map(([message]) => message)).not.toContain(contendedMessage);
    expect(
      sample(registry, "parang_dashboard_head_contention_total", { caller: "completed_discovery", phase: "capture" }),
    ).toBe(2);
    expect(
      sample(registry, "parang_dashboard_head_contention_total", {
        caller: "completed_discovery",
        phase: "invalidate",
      }),
    ).toBeGreaterThanOrEqual(2);
    // The final loss is per read, not per contended statement.
    expect(sample(registry, "parang_dashboard_head_skipped_total", { caller: "completed_discovery" })).toBe(2);
  } finally {
    warn.mockRestore();
    database.close();
  }
});

test.each([
  "cas_false",
  "non_contention_error",
] as const)("dashboard head %s is never accounted as writer contention", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  const warn = spyOn(StructuredLogger.prototype, "warn").mockImplementation(() => {});
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pr = pullRequest(1, "OPEN", head("a"));
    const base = gatewayFor(new Map([[1, pr]]), new Map([[1, [review("APPROVED", pr.headRefOid)]]]));
    const calls: string[] = [];
    const gateway = {
      ...base,
      getPullRequest: async (ref: Parameters<GhGateway["getPullRequest"]>[0]) => {
        calls.push("get");
        return base.getPullRequest(ref);
      },
    };
    if (scenario === "cas_false") repositories.commitDashboardHeadRead = () => false;
    else
      repositories.captureDashboardHeadRead = () => {
        throw Object.assign(new Error("constraint failed"), { code: "SQLITE_CONSTRAINT" });
      };
    const registry = new PrometheusMetrics();
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      metrics: new ControlPlaneMetrics(registry),
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const observed = await runtime.discoverCompletedReviews!(repository);
    if (scenario === "cas_false") {
      // A superseded read is a fence decision, not a lost write.
      expect(observed).toContainEqual(expect.objectContaining({ pullRequestNumber: 1, status: "RESOLVED" }));
      expect(calls).toEqual(["get"]);
    } else {
      // A non-contention storage error still fails the candidate before its GET.
      expect(observed).toEqual([]);
      expect(calls).toEqual([]);
    }
    expect(series(registry, "parang_dashboard_head_contention_total")).toEqual([]);
    expect(series(registry, "parang_dashboard_head_skipped_total")).toEqual([]);
  } finally {
    warn.mockRestore();
    database.close();
  }
});

test("CI refresh contention is attributed to its own caller, not completed discovery", async () => {
  const database = new ParangDatabase(":memory:");
  const warn = spyOn(StructuredLogger.prototype, "warn").mockImplementation(() => {});
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pr = pullRequest(1, "OPEN", head("b"));
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 1,
      headSha: pr.headRefOid,
      source: "poll",
      requestAuthority: "assignment",
    });
    repositories.commitDashboardHeadRead = () => {
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    };
    const registry = new PrometheusMetrics();
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      metrics: new ControlPlaneMetrics(registry),
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway: gatewayFor(new Map([[1, pr]]), new Map()) },
    });
    expect(await runtime.refreshCi(repository, 1, pr.headRefOid)).toMatchObject({ headSha: pr.headRefOid });
    expect(warn.mock.calls.map(([message]) => message)).not.toContain(contendedMessage);
    expect(
      sample(registry, "parang_dashboard_head_contention_total", { caller: "ci_refresh", phase: "commit" }),
    ).toBeGreaterThanOrEqual(1);
    expect(
      series(registry, "parang_dashboard_head_contention_total").filter((line) =>
        line.includes('caller="completed_discovery"'),
      ),
    ).toEqual([]);
  } finally {
    warn.mockRestore();
    database.close();
  }
});

test.each([
  "capture",
  "commit",
] as const)("dashboard %s never waits for an actual SQLite writer and the next pass recovers", async (phase) => {
  const root = mkdtempSync(join(tmpdir(), "dashboard-head-contention-"));
  const path = join(root, "db.sqlite");
  const database = new ParangDatabase(path);
  const locker = new Database(path);
  let locked = false;
  let started = 0;
  let delay: number | undefined;
  let observedCode: string | undefined;
  const lock = () => {
    locker.exec("BEGIN IMMEDIATE");
    locked = true;
    started = performance.now();
  };
  const unlock = () => {
    if (locked) {
      locker.exec("ROLLBACK");
      locked = false;
    }
  };
  // Independent barrier: the second writer is released by the contended method itself, never by a log spy.
  const warn = spyOn(StructuredLogger.prototype, "warn").mockImplementation(() => {});
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const method = phase === "capture" ? "captureDashboardHeadRead" : "commitDashboardHeadRead";
    const original = repositories[method].bind(repositories) as (...args: unknown[]) => unknown;
    (repositories as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      const held = locked;
      try {
        return original(...args);
      } catch (error) {
        if (held) observedCode = String((error as { code?: unknown }).code);
        throw error;
      } finally {
        if (held) {
          delay = performance.now() - started;
          unlock();
        }
      }
    };
    const pr = pullRequest(1, "OPEN", head("a"));
    const base = gatewayFor(new Map([[1, pr]]), new Map([[1, [review("APPROVED", pr.headRefOid)]]]));
    let firstPass = true;
    const gateway = {
      ...base,
      getPullRequest: async (ref: Parameters<GhGateway["getPullRequest"]>[0]) => {
        if (phase === "commit" && firstPass) lock();
        return base.getPullRequest(ref);
      },
    };
    const registry = new PrometheusMetrics();
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      metrics: new ControlPlaneMetrics(registry),
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    if (phase === "capture") lock();
    expect(await runtime.discoverCompletedReviews!(repository)).toContainEqual(
      expect.objectContaining({ pullRequestNumber: 1, status: "RESOLVED", reviewState: "APPROVED" }),
    );
    firstPass = false;
    expect(locked).toBe(false);
    expect(observedCode).toMatch(/^SQLITE_(BUSY|LOCKED)(?:_\w+)?$/);
    expect(delay).toBeLessThan(1000);
    expect(database.sqlite.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(warn.mock.calls.map(([message]) => message)).not.toContain(contendedMessage);
    expect(sample(registry, "parang_dashboard_head_contention_total", { caller: "completed_discovery", phase })).toBe(
      1,
    );
    const skipped = () => sample(registry, "parang_dashboard_head_skipped_total", { caller: "completed_discovery" });
    const recovered = () =>
      sample(registry, "parang_dashboard_head_recovered_total", { caller: "completed_discovery" });
    const persisted = () =>
      (
        database.sqlite
          .query("SELECT head_sha FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 1")
          .get(repository.id) as { head_sha: string | null } | null
      )?.head_sha ?? null;
    // Only a successful, fenced GET can be retried at commit. Never recapture a completed read.
    expect(persisted()).toBe(phase === "commit" ? pr.headRefOid : null);
    expect(skipped()).toBe(phase === "capture" ? 1 : undefined);
    expect(recovered()).toBe(phase === "commit" ? 1 : undefined);

    // The next uncontended pass persists the head without inflating loss accounting.
    await runtime.discoverCompletedReviews!(repository);
    expect(persisted()).toBe(pr.headRefOid);
    expect(sample(registry, "parang_dashboard_head_contention_total", { caller: "completed_discovery", phase })).toBe(
      1,
    );
    expect(skipped()).toBe(phase === "capture" ? 1 : undefined);
    expect(recovered()).toBe(phase === "commit" ? 1 : undefined);
  } finally {
    unlock();
    warn.mockRestore();
    locker.close();
    database.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a delayed completed sweep GET cannot overwrite a later ordinary CI current GET", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const a = pullRequest(1, "OPEN", head("a")),
      b = pullRequest(1, "OPEN", head("b"));
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 1,
      headSha: b.headRefOid,
      source: "poll",
      requestAuthority: "assignment",
    });
    const base = gatewayFor(new Map([[1, b]]), new Map());
    let release!: () => void, started!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    let reads = 0;
    const gateway = {
      ...base,
      getPullRequest: async () => {
        if (++reads === 1) {
          started();
          await blocked;
          return a;
        }
        return b;
      },
    };
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const old = runtime.discoverCompletedReviews!(repository);
    await began;
    expect(await runtime.refreshCi(repository, 1, b.headRefOid)).toMatchObject({ headSha: b.headRefOid });
    release();
    await old;
    expect(
      database.sqlite
        .query("SELECT head_sha FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 1")
        .get(repository.id),
    ).toEqual({ head_sha: b.headRefOid });
  } finally {
    database.close();
  }
});

test.each([
  "qualified",
  "not_requested",
  "unmarked",
  "invalid_marker",
  "multiple_markers",
  "wrong_head",
  "wrong_state",
  "invalid_time",
  "other_author",
  "auto_off",
] as const)("COMMENT review discovery requires self-review evidence: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, autoSelfReview: scenario !== "auto_off" };
    repositories.upsertRepository(configured);
    const pr = {
      ...pullRequest(1, "OPEN"),
      authorLogin: scenario === "other_author" || scenario === "not_requested" ? "author" : "reviewer",
      requestedReviewers: scenario === "not_requested" ? [] : ["reviewer"],
    };
    const body = canonicalBody(pr.headRefOid);
    const published = {
      ...review("COMMENTED", pr.headRefOid),
      state: scenario === "wrong_state" ? "PENDING" : "COMMENTED",
      submittedAt: scenario === "invalid_time" ? "not-a-date" : reviewAt,
      body:
        scenario === "unmarked"
          ? "A question"
          : scenario === "invalid_marker"
            ? body.replace("pub.v2:", "pub.v2:INVALID")
            : scenario === "multiple_markers"
              ? `${body}\n${body}`
              : scenario === "wrong_head"
                ? canonicalBody(head("f"))
                : body,
    };
    const runtime = await createProductionControlRuntime({
      config: { ...config },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway: gatewayFor(new Map([[1, pr]]), new Map([[1, [published]]])) },
    });
    const observed = await runtime.discoverCompletedReviews!(configured);
    expect(observed).toContainEqual(
      expect.objectContaining(
        scenario === "qualified" || scenario === "not_requested" || scenario === "auto_off"
          ? {
              status: "RESOLVED",
              reviewState: "COMMENTED",
              headSha: pr.headRefOid,
              verifiedCommentReview: true,
              publisherUserId: "123",
              githubHost: "github.com",
            }
          : { status: "STALE", staleReason: "not_resolved" },
      ),
    );
  } finally {
    database.close();
  }
});

test("unrelated open pull requests cannot consume completed-review candidate slots", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, githubHost: "github.com" };
    repositories.upsertRepository(configured);
    const self = { ...pullRequest(900, "OPEN", head("a")), authorLogin: "reviewer", requestedReviewers: [] };
    const reads: number[] = [];
    const gateway = gatewayFor(
      new Map([[900, self]]),
      new Map([
        [
          900,
          [
            {
              ...review("COMMENTED", self.headRefOid),
              body: canonicalBody(self.headRefOid),
            },
          ],
        ],
      ]),
      new Map(),
      new Map([[900, undefined]]),
    );
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: {
        gateway: {
          ...gateway,
          listReviewedByMePullRequests: async () => [],
          listOpenPullRequests: async () => [
            ...Array.from({ length: 150 }, (_, index) => ({
              number: index + 1,
              headSha: head("c"),
              baseSha: head("b"),
              authorLogin: "foreign",
              requestedReviewers: [],
            })),
            {
              number: self.number,
              headSha: self.headRefOid,
              baseSha: self.baseRefOid,
              authorLogin: self.authorLogin,
              requestedReviewers: [],
            },
          ],
          getPullRequest: async (pr) => {
            reads.push(pr.number);
            return gateway.getPullRequest(pr);
          },
        },
      },
    });
    expect(await runtime.discoverCompletedReviews!(configured)).toMatchObject([
      {
        pullRequestNumber: 900,
        status: "RESOLVED",
        verifiedCommentReview: true,
        publisherUserId: "123",
        githubHost: "github.com",
      },
    ]);
    expect(reads).toEqual([900]);
  } finally {
    database.close();
  }
});

test("startup verifies every new authored admission beyond the bounded completed-review scan", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, githubHost: "github.com", policyDigest: gjcReviewPolicyDigest() };
    repositories.upsertRepository(configured);
    const pullRequests = new Map(
      Array.from({ length: 101 }, (_, index) => {
        const number = index + 1;
        return [number, { ...pullRequest(number, "OPEN"), authorLogin: "reviewer", requestedReviewers: [] }] as const;
      }),
    );
    const reviews = new Map(
      [...pullRequests].map(([number, pr]) => [
        number,
        [{ ...review("COMMENTED", pr.headRefOid), body: canonicalBody(pr.headRefOid) }],
      ]),
    );
    const gateway = gatewayFor(
      pullRequests,
      reviews,
      new Map(),
      new Map([...pullRequests.keys()].map((number) => [number, undefined])),
    );
    const historyReads: number[] = [];
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: {
        gateway: {
          ...gateway,
          getPullRequestReviews: async (pr) => {
            historyReads.push(pr.number);
            return gateway.getPullRequestReviews!(pr);
          },
        },
      },
    });
    const scanned: number[] = [];
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(
      repositories,
      {
        ...runtime,
        reconciliationIntervalMs: 600_000,
        diagnose: ({ error }) => diagnostics.push(error),
        discoverCompletedReviews: async (row, scope) => {
          const observations = await runtime.discoverCompletedReviews!(row, scope);
          scanned.push(observations.length);
          return observations;
        },
      },
      createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
    );
    try {
      await stop.startupReady;
      expect(scanned).toEqual([100]);
      expect(historyReads).toHaveLength(101);
      expect(new Set(historyReads)).toEqual(new Set(pullRequests.keys()));
      expect(database.sqlite.query("SELECT id FROM review_jobs").all()).toEqual([]);
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      for (const [number, pr] of pullRequests)
        expect(
          repositories.hasAutoSelfReviewCoverage(repository.id, number, pr.headRefOid, {
            userId: "123",
            host: "github.com",
          }),
        ).toBeTrue();
      expect(diagnostics).toEqual([]);
    } finally {
      await stop();
    }
  } finally {
    database.close();
  }
});

// #329 production fixture: one same-head PR read by the real production runtime
// and persisted by enabled daemon sweeps through the fenced completion flush.
async function sameHeadSweepFixture(
  database: ParangDatabase,
  useWebhook = false,
  seam: (gateway: GhGateway) => GhGateway = (gateway) => gateway,
) {
  const repositories = new Repositories(database);
  repositories.upsertRepository({
    ...repository,
    githubHost: "github.com",
    policyDigest: gjcReviewPolicyDigest(),
    ...(useWebhook ? { useWebhook: true } : {}),
  });
  const number = 29;
  const pr = { ...pullRequest(number, "OPEN", head("d")), requestedReviewers: [] };
  const reviews = new Map<number, readonly PullRequestReview[]>([[number, []]]);
  const runtime = await createProductionControlRuntime({
    config,
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: {
      gateway: seam(gatewayFor(new Map([[number, pr]]), reviews, new Map(), new Map([[number, undefined]]))),
      runReviewSession: async () => {
        throw new Error("discovery test must not launch review sessions");
      },
    },
  });
  const diagnostics: unknown[] = [];
  // One enabled polling sweep; the hook runs after every read and before the flush.
  const sweep = async (beforeFlush?: () => void | Promise<void>): Promise<void> => {
    const stop = startDaemonLifecycle(
      repositories,
      {
        ...runtime,
        reconciliationIntervalMs: 600_000,
        diagnose: ({ error }) => diagnostics.push(error),
        discoverCompletedReviews: async (...args) => {
          const result = await runtime.discoverCompletedReviews!(...args);
          await beforeFlush?.();
          return result;
        },
      },
      createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
    );
    try {
      await stop.startupReady;
    } finally {
      await stop();
    }
  };
  const card = () => (repositories.dashboardStatus().cards ?? []).find((item) => item.pullRequestNumber === number);
  const latest = () =>
    database.sqlite
      .query(
        "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(number);
  const hide = (submittedAt: string) =>
    repositories.dismissCompletedCard(repository.id, number, pr.headRefOid, submittedAt, submittedAt);
  const receipts = () =>
    database.sqlite.query("SELECT * FROM completed_review_card_dismissals WHERE pull_request_number = ?").all(number);
  return { repositories, runtime, number, pr, reviews, diagnostics, sweep, card, latest, hide, receipts };
}

test.each([
  "before",
  "during",
] as const)("#329 a native COMMENT hidden %s a fresh sweep cannot fence a newer same-head APPROVED", async (when) => {
  const database = new ParangDatabase(":memory:");
  try {
    const {
      number,
      pr,
      reviews,
      diagnostics,
      sweep,
      card,
      latest,
      hide: dismiss,
      receipts,
    } = await sameHeadSweepFixture(database);
    const commentedAt = reviewAt;
    const approvedAt = "2026-08-21T00:01:00.000Z";
    const comment = { ...review("COMMENTED", pr.headRefOid, commentedAt), body: canonicalBody(pr.headRefOid) };
    const approval = review("APPROVED", pr.headRefOid, approvedAt);
    reviews.set(number, [comment]);
    const hideComment = () => dismiss(commentedAt);

    // The account's branded native COMMENT on another author's PR is discovered and hidden.
    await sweep();
    expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: commentedAt });
    let saved: ReturnType<typeof receipts> = [];
    const hide = () => {
      expect(hideComment()).toBe("dismissed");
      saved = receipts();
      expect(saved).toHaveLength(1);
      expect(card()).toBeUndefined();
    };
    if (when === "before") hide();
    // Approval predates the read even if the old card is hidden while the result is buffered.
    reviews.set(number, [comment, approval]);
    await sweep(when === "during" ? hide : undefined);
    expect(latest()).toEqual({
      head_sha: pr.headRefOid,
      status: "RESOLVED",
      review_state: "APPROVED",
      stale_reason: null,
      submitted_at: approvedAt,
    });
    expect(card()).toMatchObject({
      kind: "COMPLETED",
      headSha: pr.headRefOid,
      submittedAt: approvedAt,
      completionSource: "REMOTE_VERIFIED",
    });
    expect(hideComment()).toBe("conflict");
    expect(receipts()).toEqual(saved);

    // A later genuine stale observation on the same head still lands behind the replayed COMMENT.
    reviews.set(number, [comment, { ...approval, state: "DISMISSED" }]);
    await sweep();
    expect(latest()).toMatchObject({ head_sha: pr.headRefOid, status: "STALE", stale_reason: "dismissed" });
    const afterStale = card();
    expect(afterStale?.kind === "COMPLETED" ? afterStale.submittedAt : undefined).not.toBe(approvedAt);
    expect(receipts()).toEqual(saved);
    expect(diagnostics).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  "re-observed",
  "first-sighting",
  "dismissed",
] as const)("#329 a delayed %s APPROVED webhook hidden during a buffered sweep cannot fence the later GitHub state", async (variant) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { runtime, repositories, number, pr, reviews, diagnostics, sweep, card, latest, hide, receipts } =
      await sameHeadSweepFixture(database, true);
    const approvedAt = reviewAt;
    const changesAt = "2026-08-21T00:01:00.000Z";
    const approval = review("APPROVED", pr.headRefOid, approvedAt);
    const changes = review("CHANGES_REQUESTED", pr.headRefOid, changesAt);
    // GitHub's first delivery of T1's submission, held back until T2's sweep has read.
    const delayedApproval = {
      deliveryId: `delayed-approval-${variant}`,
      event: "pull_request_review",
      payload: {
        action: "submitted",
        number,
        repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
        sender: { login: "reviewer" },
        review: {
          id: approval.id,
          state: "approved",
          commit_id: pr.headRefOid,
          submitted_at: approvedAt,
          user: { login: "reviewer" },
        },
        pull_request: {
          number,
          head: { sha: pr.headRefOid },
          base: { sha: pr.baseRefOid },
          html_url: `https://github.com/acme/widget/pull/${number}`,
        },
      },
    };

    if (variant === "re-observed") {
      // The enabled webhook repository's sweep already knows T1 at the unchanged head.
      reviews.set(number, [approval]);
      await sweep();
      expect(latest()).toMatchObject({ head_sha: pr.headRefOid, review_state: "APPROVED", submitted_at: approvedAt });
      expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: approvedAt });
    } else {
      // The delayed webhook will be T1's first local sighting.
      expect(latest()).toBeNull();
      expect(card()).toBeUndefined();
    }
    expect(receipts()).toEqual([]);

    // The read already includes T1's dismissal or a later verdict before the delayed webhook arrives.
    reviews.set(number, variant === "dismissed" ? [{ ...approval, state: "DISMISSED" }] : [approval, changes]);
    let saved: ReturnType<typeof receipts> = [];
    await sweep(async () => {
      await dispatchDaemonWebhook(repositories, runtime, delayedApproval);
      expect(latest()).toMatchObject({ head_sha: pr.headRefOid, review_state: "APPROVED", submitted_at: approvedAt });
      expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: approvedAt });
      expect(hide(approvedAt)).toBe("dismissed");
      saved = receipts();
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ head_sha: pr.headRefOid, submitted_at: approvedAt });
      expect(card()).toBeUndefined();
    });
    expect(saved).toHaveLength(1);

    if (variant === "dismissed") {
      expect(latest()).toMatchObject({ status: "STALE", stale_reason: "dismissed" });
      expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeFalse();
      expect(hide(approvedAt)).toBe("conflict");
      expect(receipts()).toEqual(saved);
      expect(diagnostics).toEqual([]);
      return;
    }
    // T2 was submitted after T1 and read by the sweep, so hiding T1 cannot suppress it.
    expect(latest()).toEqual({
      head_sha: pr.headRefOid,
      status: "RESOLVED",
      review_state: "CHANGES_REQUESTED",
      stale_reason: null,
      submitted_at: changesAt,
    });
    expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: changesAt });
    expect(hide(approvedAt)).toBe("conflict");
    expect(receipts()).toEqual(saved);

    // A redelivery and the next unchanged sweep keep T2 visible and T1's receipt immutable.
    await dispatchDaemonWebhook(repositories, runtime, delayedApproval);
    await sweep();
    expect(latest()).toMatchObject({ review_state: "CHANGES_REQUESTED", submitted_at: changesAt });
    expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: changesAt });
    expect(hide(approvedAt)).toBe("conflict");
    expect(receipts()).toEqual(saved);
    expect(diagnostics).toEqual([]);
  } finally {
    database.close();
  }
});

// GitHub's first delivery of an APPROVED submission, held back by the contested-closure tests.
function approvalWebhook(deliveryId: string, pr: PullRequestData, approval: PullRequestReview) {
  return {
    deliveryId,
    event: "pull_request_review",
    payload: {
      action: "submitted",
      number: pr.number,
      repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
      sender: { login: "reviewer" },
      review: {
        id: approval.id,
        state: "approved",
        commit_id: pr.headRefOid,
        submitted_at: approval.submittedAt,
        user: { login: "reviewer" },
      },
      pull_request: {
        number: pr.number,
        head: { sha: pr.headRefOid },
        base: { sha: pr.baseRefOid },
        html_url: `https://github.com/acme/widget/pull/${pr.number}`,
      },
    },
  };
}

test.each([
  "still-closed",
  "reopened",
] as const)("#329 an APPROVED webhook hidden during a buffered CLOSED sweep fences closure only when the PR is %s at flush", async (variant) => {
  const database = new ParangDatabase(":memory:");
  try {
    // The fixture PR's live GitHub state; it is the only PR the fixture gateway serves.
    let state = "OPEN";
    // Counts PR reads after the buffered sweep's hook and before the next phase's open-PR listing.
    let flushing = false;
    let revalidations = 0;
    const { runtime, repositories, number, pr, reviews, diagnostics, sweep, card, latest, hide, receipts } =
      await sameHeadSweepFixture(database, true, (gateway) => ({
        ...gateway,
        // GitHub lists only open PRs; reviewed-by:@me still lists the closed one.
        listOpenPullRequests: async (ref) => {
          flushing = false;
          return state === "OPEN" ? gateway.listOpenPullRequests!(ref) : [];
        },
        getPullRequest: async (ref) => {
          if (flushing) revalidations += 1;
          return { ...(await gateway.getPullRequest(ref)), state };
        },
      }));
    const reconciled = spyOn(runtime, "reconcileClosedPullRequest");
    const changesAt = reviewAt;
    // The still-closed approval predates the close; the reopened one follows the reopen.
    const approvedAt = variant === "still-closed" ? "2026-08-21T00:01:00.000Z" : "2026-08-22T00:01:00.000Z";
    const changes = review("CHANGES_REQUESTED", pr.headRefOid, changesAt);
    const approval = review("APPROVED", pr.headRefOid, approvedAt);
    // GitHub's first delivery of the approval, held back until the CLOSED read has completed.
    const delayedApproval = approvalWebhook(`approval-${variant}`, pr, approval);

    // A prior CHANGES_REQUESTED snapshot keeps the PR in the completed-review sweep.
    reviews.set(number, [changes]);
    await sweep();
    expect(latest()).toEqual({
      head_sha: pr.headRefOid,
      status: "RESOLVED",
      review_state: "CHANGES_REQUESTED",
      stale_reason: null,
      submitted_at: changesAt,
    });
    expect(receipts()).toEqual([]);
    reconciled.mockClear();

    // GitHub reports the PR CLOSED at the unchanged head when the sweep reads it.
    state = "CLOSED";
    if (variant === "still-closed") reviews.set(number, [changes, approval]);
    let saved: ReturnType<typeof receipts> = [];
    await sweep(async () => {
      if (variant === "reopened") {
        // The same PR is reopened after the original read and newly approved.
        state = "OPEN";
        reviews.set(number, [changes, approval]);
      }
      await dispatchDaemonWebhook(repositories, runtime, delayedApproval);
      expect(latest()).toMatchObject({ head_sha: pr.headRefOid, review_state: "APPROVED", submitted_at: approvedAt });
      expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: approvedAt });
      expect(hide(approvedAt)).toBe("dismissed");
      saved = receipts();
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ head_sha: pr.headRefOid, submitted_at: approvedAt });
      expect(card()).toBeUndefined();
      flushing = true;
    });
    expect(saved).toHaveLength(1);
    // The contested closure is revalidated by exactly one authenticated PR read.
    expect(revalidations).toBe(1);

    if (variant === "still-closed") {
      // A delayed pre-close approval is not reopening evidence: the confirmed closure lands.
      expect(latest()).toMatchObject({ head_sha: pr.headRefOid, status: "STALE", stale_reason: "closed" });
      expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeFalse();
      expect(reconciled).toHaveBeenCalledTimes(1);
      expect(reconciled).toHaveBeenCalledWith(
        expect.objectContaining({ id: repository.id }),
        number,
        "STALE",
        pr.headRefOid,
      );
    } else {
      // The genuine reopen keeps the hidden approval effective and runs no closure reconciliation.
      expect(latest()).toEqual({
        head_sha: pr.headRefOid,
        status: "RESOLVED",
        review_state: "APPROVED",
        stale_reason: null,
        submitted_at: approvedAt,
      });
      expect(card()).toBeUndefined();
      expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeTrue();
      expect(reconciled).not.toHaveBeenCalled();
    }
    expect(receipts()).toEqual(saved);

    // The next unchanged sweep agrees with GitHub and leaves the receipt immutable.
    await sweep();
    if (variant === "still-closed") {
      expect(latest()).toMatchObject({ status: "STALE", stale_reason: "closed" });
      expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeFalse();
    } else {
      expect(latest()).toMatchObject({ status: "RESOLVED", review_state: "APPROVED", submitted_at: approvedAt });
      expect(card()).toBeUndefined();
      expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeTrue();
      expect(reconciled).not.toHaveBeenCalled();
    }
    expect(receipts()).toEqual(saved);
    expect(diagnostics).toEqual([]);
  } finally {
    database.close();
  }
});

test("#329 a failed closure recheck for a contested PR cannot discard a peer's already-read closure", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    // A is the fixture PR; B is a second PR this account reviewed. Both close at unchanged heads.
    let state = "OPEN";
    let flushing = false;
    let rechecks = 0;
    const peer = { ...pullRequest(31, "OPEN", head("e")), requestedReviewers: [] };
    const peerRef = {
      number: peer.number,
      headSha: peer.headRefOid,
      baseSha: peer.baseRefOid,
      authorLogin: peer.authorLogin,
      requestedReviewers: [],
    };
    const changesAt = reviewAt;
    const approvedAt = "2026-08-21T00:01:00.000Z";
    const peerChanges = review("CHANGES_REQUESTED", peer.headRefOid, changesAt);
    const { runtime, repositories, number, pr, reviews, diagnostics, sweep, card, latest, hide, receipts } =
      await sameHeadSweepFixture(database, true, (gateway) => ({
        ...gateway,
        listOpenPullRequests: async (ref) => {
          flushing = false;
          return state === "OPEN" ? [...(await gateway.listOpenPullRequests!(ref)), peerRef] : [];
        },
        listReviewedByMePullRequests: async (ref) => [...(await gateway.listReviewedByMePullRequests!(ref)), peerRef],
        getPullRequest: async (ref) => {
          if (ref.number === peer.number) return { ...peer, state };
          if (flushing) {
            // Only A's closure confirmation, issued after the batch was read, fails.
            rechecks += 1;
            throw new Error("HTTP 503: Service Unavailable (https://api.github.com/graphql)");
          }
          return { ...(await gateway.getPullRequest(ref)), state };
        },
        getPullRequestReviews: async (ref) =>
          ref.number === peer.number ? [peerChanges] : gateway.getPullRequestReviews!(ref),
        getPullRequestReviewRequests: async (ref) =>
          ref.number === peer.number ? [] : gateway.getPullRequestReviewRequests!(ref),
      }));
    // Buffered results are deterministic: A's contested closure precedes B's.
    const discover = runtime.discoverCompletedReviews!;
    const order: number[][] = [];
    spyOn(runtime, "discoverCompletedReviews").mockImplementation(async (...args) => {
      const result = await discover(...args);
      const sorted = [
        ...result.filter((observation) => observation.pullRequestNumber === number),
        ...result.filter((observation) => observation.pullRequestNumber !== number),
      ];
      order.push(sorted.map((observation) => observation.pullRequestNumber));
      return sorted;
    });
    const reconciled = spyOn(runtime, "reconcileClosedPullRequest");
    const peerCard = () =>
      (repositories.dashboardStatus().cards ?? []).find((item) => item.pullRequestNumber === peer.number);
    const peerLatest = () =>
      database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(peer.number);
    const changes = review("CHANGES_REQUESTED", pr.headRefOid, changesAt);
    const approval = review("APPROVED", pr.headRefOid, approvedAt);

    // Both PRs are initially reviewed and shown as Completed.
    reviews.set(number, [changes]);
    await sweep();
    expect(latest()).toMatchObject({ head_sha: pr.headRefOid, status: "RESOLVED", review_state: "CHANGES_REQUESTED" });
    expect(peerLatest()).toMatchObject({
      head_sha: peer.headRefOid,
      status: "RESOLVED",
      review_state: "CHANGES_REQUESTED",
    });
    expect(peerCard()).toMatchObject({ kind: "COMPLETED", headSha: peer.headRefOid, submittedAt: changesAt });
    expect(receipts()).toEqual([]);
    expect(diagnostics).toEqual([]);
    reconciled.mockClear();

    // Both read CLOSED; A's delayed pre-close approval is delivered and hidden before the flush.
    state = "CLOSED";
    reviews.set(number, [changes, approval]);
    let saved: ReturnType<typeof receipts> = [];
    await sweep(async () => {
      await dispatchDaemonWebhook(repositories, runtime, approvalWebhook("approval-peer-closure", pr, approval));
      expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: approvedAt });
      expect(hide(approvedAt)).toBe("dismissed");
      saved = receipts();
      expect(saved).toHaveLength(1);
      expect(card()).toBeUndefined();
      flushing = true;
    });
    expect(order.at(-1)).toEqual([number, peer.number]);
    expect(rechecks).toBe(1);

    // B's independently read closure is persisted and reconciled despite A's failed recheck.
    expect(peerLatest()).toMatchObject({ head_sha: peer.headRefOid, status: "STALE", stale_reason: "closed" });
    expect(peerCard()).toBeUndefined();
    expect(reconciled).toHaveBeenCalledWith(
      expect.objectContaining({ id: repository.id }),
      peer.number,
      "STALE",
      peer.headRefOid,
    );
    // A's unconfirmed closure does not land, and its dismissal receipt is unchanged.
    expect(latest()).toMatchObject({ head_sha: pr.headRefOid, status: "RESOLVED", review_state: "APPROVED" });
    expect(reconciled).not.toHaveBeenCalledWith(expect.anything(), number, expect.anything(), expect.anything());
    expect(receipts()).toEqual(saved);
    // The failed recheck is still reported.
    expect(
      database.sqlite
        .query(
          "SELECT last_error_kind FROM discovery_health WHERE repository_id = ? AND component = 'completed_reviews'",
        )
        .get(repository.id),
    ).toEqual({ last_error_kind: "transient" });
    expect(diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining("503") }));
  } finally {
    database.close();
  }
});

test.each([
  "during requests",
  "before flush",
])("#329 an already-read unmarked COMMENT hidden %s cannot fence verified history or the effective APPROVED", async (when) => {
  const database = new ParangDatabase(":memory:");
  try {
    let onRequests: (() => Promise<void>) | undefined;
    const { runtime, repositories, number, pr, reviews, diagnostics, sweep, card, latest, hide, receipts } =
      await sameHeadSweepFixture(database, true, (gateway) => ({
        ...gateway,
        getPullRequestReviewRequests: async (ref) => {
          const result = await gateway.getPullRequestReviewRequests!(ref);
          const hook = onRequests;
          onRequests = undefined;
          await hook?.();
          return result;
        },
      }));
    const approvedAt = reviewAt;
    const commentedAt = "2026-08-21T00:01:00.000Z";
    const approval = review("APPROVED", pr.headRefOid, approvedAt);
    // An ordinary reviewer COMMENT without the parang marker is never formal review evidence.
    const comment = { ...review("COMMENTED", pr.headRefOid, commentedAt), body: "A normal review comment" };
    const commentWebhook = {
      deliveryId: "ordinary-comment",
      event: "pull_request_review",
      payload: {
        action: "submitted",
        number,
        repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
        sender: { login: "reviewer" },
        review: {
          id: comment.id,
          state: "commented",
          body: comment.body,
          commit_id: pr.headRefOid,
          submitted_at: commentedAt,
          user: { login: "reviewer" },
        },
        pull_request: {
          number,
          head: { sha: pr.headRefOid },
          base: { sha: pr.baseRefOid },
          html_url: `https://github.com/acme/widget/pull/${number}`,
        },
      },
    };

    reviews.set(number, [approval]);
    await sweep();
    expect(latest()).toMatchObject({ head_sha: pr.headRefOid, review_state: "APPROVED", submitted_at: approvedAt });
    expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: approvedAt });
    expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeTrue();
    expect(receipts()).toEqual([]);

    // The authenticated read already includes T2, yet still selects T1 as the effective verdict.
    const prior = {
      ...review("COMMENTED", pr.headRefOid, new Date(Date.parse(approvedAt) - 60000).toISOString()),
      body: canonicalBody(pr.headRefOid),
    };
    reviews.set(number, [prior, approval, comment]);
    let saved: ReturnType<typeof receipts> = [];
    const deliver = async () => {
      // T2's first delivery lands unverified as RESOLVED/COMMENTED and the operator hides it.
      await dispatchDaemonWebhook(repositories, runtime, commentWebhook);
      expect(latest()).toMatchObject({ head_sha: pr.headRefOid, review_state: "COMMENTED", submitted_at: commentedAt });
      expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: commentedAt });
      expect(hide(commentedAt)).toBe("dismissed");
      saved = receipts();
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ head_sha: pr.headRefOid, submitted_at: commentedAt });
      expect(card()).toBeUndefined();
    };
    if (when === "during requests") onRequests = deliver;
    await sweep(when === "before flush" ? deliver : undefined);
    expect(saved).toHaveLength(1);
    expect(
      database.sqlite
        .query(
          "SELECT submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? AND verified_comment_review = 1",
        )
        .get(repository.id, number),
    ).toEqual({ submitted_at: prior.submittedAt });

    // Hiding an already-read non-verdict must not drop the effective T1 approval.
    expect(latest()).toEqual({
      head_sha: pr.headRefOid,
      status: "RESOLVED",
      review_state: "APPROVED",
      stale_reason: null,
      submitted_at: approvedAt,
    });
    expect(card()).toMatchObject({
      kind: "COMPLETED",
      headSha: pr.headRefOid,
      submittedAt: approvedAt,
      completionSource: "REMOTE_VERIFIED",
    });
    expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeTrue();
    expect(receipts()).toEqual(saved);

    // The next unchanged sweep keeps T1 effective and T2's receipt immutable.
    await sweep();
    expect(latest()).toMatchObject({ review_state: "APPROVED", submitted_at: approvedAt });
    expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: approvedAt });
    expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeTrue();
    expect(receipts()).toEqual(saved);
    expect(diagnostics).toEqual([]);
  } finally {
    database.close();
  }
});

test("#329 a peer candidate's transient 503 cannot discard an already verified COMMENT or report a healthy sweep", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    // PR B is listed by reviewed-by:@me beside A; its read fails only after A's
    // authenticated exact-head COMMENT read has completed.
    const peer = 31;
    let releasePeer!: () => void;
    const commentRead = new Promise<void>((resolve) => {
      releasePeer = resolve;
    });
    let peerReads = 0;
    const { repositories, number, pr, reviews, diagnostics, sweep, card, latest } = await sameHeadSweepFixture(
      database,
      false,
      (gateway) => ({
        ...gateway,
        listReviewedByMePullRequests: async (ref) => [
          ...(await gateway.listReviewedByMePullRequests!(ref)),
          { number: peer, headSha: head("e"), baseSha: head("b"), authorLogin: "author", requestedReviewers: [] },
        ],
        getPullRequest: async (ref) => {
          if (ref.number !== peer) return gateway.getPullRequest(ref);
          peerReads += 1;
          await commentRead;
          throw new Error("HTTP 503: Service Unavailable (https://api.github.com/graphql)");
        },
        getPullRequestReviewRequests: async (ref) => {
          const requests = await gateway.getPullRequestReviewRequests!(ref);
          // A macrotask runs after A's synchronous evidence handling completes.
          if (ref.number === number) setImmediate(releasePeer);
          return requests;
        },
      }),
    );
    reviews.set(number, [{ ...review("COMMENTED", pr.headRefOid), body: canonicalBody(pr.headRefOid) }]);

    await sweep();

    expect(peerReads).toBe(1);
    expect(latest()).toMatchObject({
      head_sha: pr.headRefOid,
      status: "RESOLVED",
      review_state: "COMMENTED",
      submitted_at: reviewAt,
    });
    expect(card()).toMatchObject({ kind: "COMPLETED", headSha: pr.headRefOid, submittedAt: reviewAt });
    expect(repositories.hasEffectiveFormalReview(repository.id, number, pr.headRefOid)).toBeTrue();
    expect(
      database.sqlite
        .query(
          "SELECT last_error_kind, last_success_at FROM discovery_health WHERE repository_id = ? AND component = 'completed_reviews'",
        )
        .get(repository.id),
    ).toEqual({ last_error_kind: "transient", last_success_at: null });
    expect(diagnostics).toContainEqual(expect.objectContaining({ message: expect.stringContaining("503") }));
  } finally {
    database.close();
  }
});

test.each([
  "admission",
  "background_scan",
] as const)("remote H1/H2 history retains H1 coverage without local evidence via %s", async (entry) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, githubHost: "github.com" };
    repositories.upsertRepository(configured);
    const h1 = head("a");
    const h2 = head("d");
    const pullRequests = new Map([
      [1, { ...pullRequest(1, "OPEN", h1), authorLogin: "reviewer", requestedReviewers: [] }],
    ]);
    const reviews = new Map([
      [
        1,
        [
          { ...review("COMMENTED", h1), body: canonicalBody(h1) },
          { ...review("COMMENTED", h2, "2026-08-21T00:01:00.000Z"), body: canonicalBody(h2) },
        ],
      ],
    ]);
    const gateway = gatewayFor(pullRequests, reviews, new Map(), new Map([[1, undefined]]));
    const options = {
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: {
        gateway: {
          ...gateway,
          listOpenPullRequests: async () =>
            [...pullRequests.values()].map((pr) => ({
              number: pr.number,
              headSha: pr.headRefOid,
              baseSha: pr.baseRefOid,
              authorLogin: pr.authorLogin,
              requestedReviewers: [],
            })),
        },
      },
    };
    const runtime = await createProductionControlRuntime(options);
    const principal = { userId: "123", host: "github.com" };
    expect(repositories.hasAutoSelfReviewCoverage(repository.id, 1, h1, principal)).toBeFalse();
    expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    if (entry === "background_scan") {
      const observedAt = "2026-12-20T11:00:00.000Z";
      setSystemTime(Date.parse(observedAt));
      const observed = await runtime.discoverCompletedReviews!(configured);
      setSystemTime();
      expect(observed).toEqual([
        {
          repositoryId: repository.id,
          pullRequestNumber: 1,
          headSha: h1,
          status: "STALE",
          staleReason: "stale_head",
          observedAt,
        },
      ]);
      for (const snapshot of observed) repositories.recordCompletedReviewSnapshot(snapshot);
    }
    expect(await runtime.discoverOpenPullRequests!(configured)).toEqual([]);
    expect(repositories.hasAutoSelfReviewCoverage(repository.id, 1, h1, principal)).toBeTrue();
    pullRequests.set(1, { ...pullRequests.get(1)!, headRefOid: h2 });
    expect(await runtime.discoverOpenPullRequests!(configured)).toEqual([]);
    expect(repositories.hasAutoSelfReviewCoverage(repository.id, 1, h2, principal)).toBeTrue();
    pullRequests.set(1, { ...pullRequests.get(1)!, headRefOid: h1 });
    const restarted = await createProductionControlRuntime(options);
    expect(await restarted.discoverOpenPullRequests!(configured)).toEqual([]);
    expect(repositories.hasAutoSelfReviewCoverage(repository.id, 1, h1, principal)).toBeTrue();
    expect(database.sqlite.query("SELECT id FROM review_jobs").all()).toEqual([]);
  } finally {
    setSystemTime();
    database.close();
  }
});

test.each([
  "qualified",
  "foreign",
  "unknown_actor",
  "ordinary",
  "malformed",
  "multiple_markers",
  "wrong_head",
  "wrong_body_head",
  "pending",
  "invalid_time",
] as const)("new auto admission validates exact-head remote COMMENT history: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, githubHost: "github.com" };
    repositories.upsertRepository(configured);
    const pr = { ...pullRequest(1, "OPEN"), authorLogin: "reviewer", requestedReviewers: [] };
    const body = canonicalBody(pr.headRefOid);
    const published = {
      ...review("COMMENTED", scenario === "wrong_head" ? head("f") : pr.headRefOid),
      login: scenario === "foreign" ? "someone-else" : scenario === "unknown_actor" ? null : "reviewer",
      state: scenario === "pending" ? "PENDING" : "COMMENTED",
      submittedAt: scenario === "invalid_time" ? "not-a-date" : reviewAt,
      body:
        scenario === "ordinary"
          ? "A normal review comment"
          : scenario === "malformed"
            ? body.replace("pub.v2:", "pub.v2:INVALID")
            : scenario === "multiple_markers"
              ? `${body}\n${body}`
              : scenario === "wrong_body_head" || scenario === "wrong_head"
                ? canonicalBody(head("f"))
                : body,
    };
    let reads = 0;
    const gateway = gatewayFor(new Map([[1, pr]]), new Map([[1, [published]]]), new Map(), new Map([[1, undefined]]));
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: {
        gateway: {
          ...gateway,
          getPullRequestReviews: async (ref) => {
            reads += 1;
            return gateway.getPullRequestReviews!(ref);
          },
        },
      },
    });
    const observed = await runtime.discoverOpenPullRequests!(configured);
    expect(reads).toBe(1);
    if (scenario === "qualified") expect(observed).toEqual([]);
    else {
      expect(observed).toHaveLength(1);
      expect(observed[0]!.requestAuthority).toBe("auto_self");
      expect(observed[0]!.headSha).toBe(pr.headRefOid);
      expect(observed[0]!.autoSelfReviewUserId).toBe("123");
      expect(observed[0]!.autoSelfReviewHost).toBe("github.com");
    }
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 1, pr.headRefOid, { userId: "123", host: "github.com" }),
    ).toBe(scenario === "qualified");
  } finally {
    database.close();
  }
});

test("new auto admission fails closed when authenticated remote review history cannot be read", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, githubHost: "github.com" };
    repositories.upsertRepository(configured);
    const pr = { ...pullRequest(1, "OPEN"), authorLogin: "reviewer", requestedReviewers: [] };
    const gateway = gatewayFor(new Map([[1, pr]]), new Map());
    let failed = true;
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: {
        gateway: {
          ...gateway,
          getPullRequestReviews: async () => {
            if (failed) throw new Error("remote review history unavailable");
            return [];
          },
        },
      },
    });
    const listing = new Map<number, string>();
    await expect(
      runtime.discoverOpenPullRequests!(configured, { full: false, listing, unchanged: new Set(), moved: new Set() }),
    ).rejects.toThrow("remote review history unavailable");
    await expect(runtime.automaticReviewEligibility!(configured, 1, pr.headRefOid)).rejects.toThrow(
      "remote review history unavailable",
    );
    expect(listing.size).toBe(0);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    expect(database.sqlite.query("SELECT id FROM review_jobs").all()).toEqual([]);
    failed = false;
    const recovered = await runtime.discoverOpenPullRequests!(configured);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.requestAuthority).toBe("auto_self");
    expect(recovered[0]!.headSha).toBe(pr.headRefOid);
  } finally {
    database.close();
  }
});

test("completed-review discovery is open-only except for exact-SHA merged without fix", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>([
      [1, pullRequest(1, "OPEN")],
      [2, pullRequest(2, "CLOSED")],
      [3, pullRequest(3, "MERGED")],
      [4, pullRequest(4, "MERGED")],
      [5, pullRequest(5, "MERGED")],
      [6, pullRequest(6, "MERGED")],
      [7, pullRequest(7, "MERGED")],
      [8, pullRequest(8, "MERGED")],
      [9, pullRequest(9, "MERGED")],
    ]);
    const reviews = new Map<number, readonly PullRequestReview[]>([
      [1, [review("CHANGES_REQUESTED", head("1"))]],
      [3, [review("CHANGES_REQUESTED", head("3"))]],
      [4, [review("CHANGES_REQUESTED", head("4"))]],
      [
        5,
        [
          review("CHANGES_REQUESTED", head("5"), "2026-08-20T00:01:00.000Z"),
          review("APPROVED", head("5"), "2026-08-21T00:01:00.000Z"),
        ],
      ],
      [6, [review("CHANGES_REQUESTED", head("6")), review("DISMISSED", head("6"), "2026-08-21T00:01:00.000Z")]],
      [7, [review("CHANGES_REQUESTED", head("7"))]],
      [8, [review("CHANGES_REQUESTED", head("8"))]],
      [9, [review("CHANGES_REQUESTED", head("9")), review("COMMENTED", head("9"), "2026-08-21T00:01:00.000Z")]],
    ]);
    const commits = new Map<number, readonly string[]>([
      [3, [head("3")]],
      [4, [head("9")]],
      [5, [head("5")]],
      [6, [head("6")]],
      [7, [head("7")]],
      [9, [head("9")]],
    ]);
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "test-token", PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-test" },
      seams: {
        gateway: gatewayFor(pullRequests, reviews, commits),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    const observations = await runtime.discoverCompletedReviews?.(repository);
    setSystemTime();
    expect(observations).toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: 1,
          headSha: head("1"),
          status: "RESOLVED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
          observedAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 2,
          headSha: head("2"),
          status: "STALE",
          staleReason: "closed",
          observedAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 3,
          headSha: head("3"),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
          observedAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 4,
          headSha: head("4"),
          status: "STALE",
          staleReason: "merged_with_fix",
          observedAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 5,
          headSha: head("5"),
          status: "STALE",
          staleReason: "merged",
          observedAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 6,
          headSha: head("6"),
          status: "STALE",
          staleReason: "merged",
          observedAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: head("7"),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
          observedAt,
        },
        // A later COMMENT by the account does not clear its requested changes on GitHub.
        {
          repositoryId: repository.id,
          pullRequestNumber: 9,
          headSha: head("9"),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
          observedAt,
        },
      ]),
    );
    expect(observations?.some((observation) => observation.pullRequestNumber === 8)).toBeFalse();

    for (const observation of observations ?? []) repositories.recordCompletedReviewSnapshot(observation);
    expect(repositories.dashboardStatus().completedReviews).toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: 1,
          pullRequestUrl: "https://github.com/acme/widget/pull/1",
          headSha: head("1"),
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 3,
          pullRequestUrl: "https://github.com/acme/widget/pull/3",
          headSha: head("3"),
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
          tag: "MERGED WITHOUT FIX",
        },
      ]),
    );
    expect(repositories.dashboardStatus().completedReviews?.some((item) => item.pullRequestNumber === 4)).toBeFalse();
  } finally {
    setSystemTime();
    database.close();
  }
});

test("consumed exact-head request remains RESOLVED without a newer request", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>([[11, pullRequest(11, "OPEN", head("1"))]]);
    const reviews = new Map<number, readonly PullRequestReview[]>([[11, [review("APPROVED", head("1"))]]]);
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "test-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-consumed-test",
      },
      seams: {
        gateway: gatewayFor(pullRequests, reviews, new Map(), new Map([[11, undefined]])),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });
    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    await expect(runtime.discoverCompletedReviews?.(repository)).resolves.toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: 11,
          headSha: head("1"),
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt: reviewAt,
          observedAt,
        },
      ]),
    );
    setSystemTime();
  } finally {
    setSystemTime();
    database.close();
  }
});

test("terminal dashboard discovery seeding does not admit queued work or alter queue depth", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 12, head("2"), "PASSED", undefined, {
      baseSha: head("b"),
      reviewConfigId: repository.reviewConfigId,
    });
    expect(queued?.state).toBe("QUEUED");
    expect(repositories.queuedReviewDepth()).toBe(1);
    expect(repositories.listTerminalReviewCandidates(repository.id)).toEqual([]);
    expect(repositories.queuedReviewDepth()).toBe(1);
  } finally {
    database.close();
  }
});

test("a reopened PR is eligible for terminal discovery after an older closed observation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const oldHead = head("2");
    const newHead = head("3");
    const queued = repositories.recordCiAndEnqueue(repository.id, 12, oldHead, "PASSED", undefined, {
      baseSha: head("b"),
      reviewConfigId: repository.reviewConfigId,
    });
    if (!queued) throw new Error("expected a queued review job");
    expect(repositories.cancelDashboardJob(queued.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: oldHead,
      status: "STALE",
      staleReason: "closed",
    });
    expect(repositories.listTerminalReviewCandidates(repository.id)).toEqual([]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: newHead,
      status: "STALE",
      staleReason: "new_request",
    });
    expect(repositories.listTerminalReviewCandidates(repository.id)).toContainEqual({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: oldHead,
      inactiveCard: false,
      finishedAt: expect.any(String),
    });
  } finally {
    database.close();
  }
});

test("terminal completed reviews leave revalidation while new open evidence remains visible", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const mergedHead = head("3");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: reviewAt,
    });
    expect(repositories.dismissMergedCompletedReview(repository.id, 30, mergedHead, reviewAt)).toBe("dismissed");
    expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("4"),
      status: "STALE",
      staleReason: "closed",
    });
    expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("5"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T00:01:00.000Z",
    });
    expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([
      { pullRequestNumber: 30, status: "RESOLVED", headSha: head("5") },
    ]);
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { pullRequestNumber: 30, headSha: head("5") },
    ]);
  } finally {
    database.close();
  }
});

test("retained completed reviews are revalidated before the open-PR discovery cap", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const closedNumber = 4946;
    const closedHead = head("f");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: closedNumber,
      headSha: closedHead,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: reviewAt,
    });
    const pullRequests = new Map<number, PullRequestData>();
    for (let number = 1; number <= 100; number += 1) pullRequests.set(number, pullRequest(number, "OPEN"));
    pullRequests.set(closedNumber, pullRequest(closedNumber, "CLOSED", closedHead));
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "test-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-priority-test",
      },
      seams: {
        gateway: gatewayFor(pullRequests, new Map()),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    await expect(runtime.discoverCompletedReviews?.(repository)).resolves.toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: closedNumber,
          headSha: closedHead,
          status: "STALE",
          staleReason: "closed",
          observedAt,
        },
      ]),
    );
    setSystemTime();
  } finally {
    setSystemTime();
    database.close();
  }
}, 15_000);

/** A finished job on `number`, as the database keeps one after its review ended. */
function finishedJob(
  repositories: Repositories,
  database: ParangDatabase,
  number: number,
  sha: string,
  finishedAt: string,
  cancellation?: string,
): void {
  const job = repositories.recordCiAndEnqueue(repository.id, number, sha, "PASSED", undefined, {
    baseSha: head("b"),
    reviewConfigId: repository.reviewConfigId,
  });
  if (!job) throw new Error(`expected a queued review job for ${number}`);
  database.sqlite
    .query("UPDATE review_jobs SET state = ?, completion_code = ?, request_authority = ?, finished_at = ? WHERE id = ?")
    .run(
      cancellation === undefined ? "COMPLETED" : "CANCELLED",
      cancellation ?? "completed_publication",
      cancellation === undefined ? "assignment" : "manual",
      finishedAt,
      job.id,
    );
}

/** Many open pull requests whose reviews finished after the old ones. */
function busyHistory(
  repositories: Repositories,
  database: ParangDatabase,
  pullRequests: Map<number, PullRequestData>,
  requestTimes: Map<number, string | undefined>,
): void {
  for (let number = 1001; number <= 1150; number += 1) {
    const open = pullRequest(number, "OPEN");
    pullRequests.set(number, open);
    requestTimes.set(number, undefined);
    finishedJob(repositories, database, number, open.headRefOid, "2026-11-25T00:00:00.000Z");
  }
}

/** The test gateway, listing only open pull requests as requested and noting each pull request it reads. */
function countingGateway(
  pullRequests: ReadonlyMap<number, PullRequestData>,
  reviews: ReadonlyMap<number, readonly PullRequestReview[]>,
  commits: ReadonlyMap<number, readonly string[]>,
  requestTimes: ReadonlyMap<number, string | undefined>,
  read: number[],
): GhGateway {
  const gateway = gatewayFor(pullRequests, reviews, commits, requestTimes);
  return {
    ...gateway,
    listOpenPullRequests: async () =>
      [...pullRequests.values()]
        .filter((pull) => pull.state === "OPEN")
        .map((pull) => ({
          number: pull.number,
          headSha: pull.headRefOid,
          baseSha: pull.baseRefOid,
          authorLogin: pull.authorLogin,
          requestedReviewers: pull.requestedReviewers,
        })),
    listOpenPullRequestNumbers: async () =>
      [...pullRequests.values()].filter((pull) => pull.state === "OPEN").map((pull) => pull.number),
    getPullRequest: async (pr) => {
      read.push(pr.number);
      return gateway.getPullRequest(pr);
    },
  };
}

test("completed sweep does not prioritize an irrelevant open PR as a closure", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const closed = pullRequest(1, "CLOSED");
    const irrelevant = { ...pullRequest(2, "OPEN"), requestedReviewers: [] };
    const assigned = pullRequest(3, "OPEN");
    for (const [pr, observedAt] of [
      [closed, "2026-10-01T00:00:00Z"],
      [irrelevant, "2026-10-02T00:00:00Z"],
    ] as const)
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: pr.number,
        headSha: pr.headRefOid,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt: reviewAt,
        observedAt,
      });
    const read: number[] = [];
    const gateway = countingGateway(
      new Map([closed, irrelevant, assigned].map((pr) => [pr.number, pr])),
      new Map(),
      new Map(),
      new Map([[assigned.number, undefined]]),
      read,
    );
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token" },
      seams: { gateway },
    });
    const observations = await runtime.discoverCompletedReviews!(repository, "all");
    expect(read).toEqual([closed.number, assigned.number, irrelevant.number]);
    expect(observations).toContainEqual(
      expect.objectContaining({ pullRequestNumber: closed.number, status: "STALE", staleReason: "closed" }),
    );
  } finally {
    database.close();
  }
});

/** One discovery pass, recorded as the daemon records it; returns the pull requests it read. */
async function discoveryPass(
  runtime: Awaited<ReturnType<typeof createProductionControlRuntime>>,
  repositories: Repositories,
  read: number[],
): Promise<readonly number[]> {
  read.length = 0;
  for (const observation of (await runtime.discoverCompletedReviews?.(repository)) ?? [])
    repositories.recordCompletedReviewSnapshot(observation);
  return [...read];
}

test("an old cancelled manual review's card leaves the dashboard once its pull request merged, behind a long history", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>();
    const requestTimes = new Map<number, string | undefined>();
    const merged = [7053, 7476, 7739];
    for (const [index, number] of merged.entries()) {
      const pull = pullRequest(number, "MERGED");
      pullRequests.set(number, pull);
      finishedJob(
        repositories,
        database,
        number,
        pull.headRefOid,
        `2026-10-2${index}T00:00:00.000Z`,
        index === 2 ? "head_changed" : "review_request_removed",
      );
    }
    busyHistory(repositories, database, pullRequests, requestTimes);
    const inactive = (): readonly number[] =>
      (repositories.dashboardStatus().cards ?? [])
        .filter((card) => card.kind === "INACTIVE")
        .map((card) => card.pullRequestNumber)
        .sort();
    expect(inactive()).toEqual(merged);
    const read: number[] = [];
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "test-token", PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-old-card" },
      seams: {
        gateway: countingGateway(pullRequests, new Map(), new Map(), requestTimes, read),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    const firstPass = await discoveryPass(runtime, repositories, read);
    expect(firstPass.length).toBeLessThanOrEqual(100);
    expect(firstPass).toEqual(expect.arrayContaining(merged));
    expect(inactive()).toEqual([]);
  } finally {
    database.close();
  }
}, 30_000);

test("every pull request discovery follows is read within a few passes, merged without fix included", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>();
    const requestTimes = new Map<number, string | undefined>();
    const reviews = new Map<number, readonly PullRequestReview[]>();
    const commits = new Map<number, readonly string[]>();
    // Merged with the account's requested changes on its final commit: the "merged without fix" card.
    const unfixed = 2000;
    pullRequests.set(unfixed, pullRequest(unfixed, "MERGED", head("a")));
    reviews.set(unfixed, [review("CHANGES_REQUESTED", head("a"))]);
    commits.set(unfixed, [head("a")]);
    finishedJob(repositories, database, unfixed, head("a"), "2026-10-01T00:00:00.000Z");
    // Merged after a fix: no card.
    const fixed = 2001;
    pullRequests.set(fixed, pullRequest(fixed, "MERGED", head("c")));
    reviews.set(fixed, [review("CHANGES_REQUESTED", head("a"))]);
    commits.set(fixed, [head("a"), head("c")]);
    finishedJob(repositories, database, fixed, head("c"), "2026-10-02T00:00:00.000Z");
    // GitHub cannot read this one: it records nothing and must not hold the others back.
    const unreadable = 3000;
    finishedJob(repositories, database, unreadable, head("d"), "2026-10-03T00:00:00.000Z");
    // A merged pull request whose only trace is a completed review discovery found.
    const remote = 4000;
    pullRequests.set(remote, pullRequest(remote, "MERGED", head("e")));
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: remote,
      headSha: head("e"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: reviewAt,
      observedAt: "2026-10-01T00:00:00.000Z",
    });
    busyHistory(repositories, database, pullRequests, requestTimes);
    // Open pull requests with newer completed reviews, read again on every pass.
    for (let number = 5001; number <= 5080; number += 1) {
      pullRequests.set(number, pullRequest(number, "OPEN", head("f")));
      requestTimes.set(number, undefined);
      reviews.set(number, [review("APPROVED", head("f"))]);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: head("f"),
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt: reviewAt,
      });
    }
    const shown = (): readonly number[] =>
      (repositories.dashboardStatus().cards ?? [])
        .map((card) => card.pullRequestNumber)
        .filter((number) => [unfixed, fixed, remote].includes(number));
    expect(shown()).toEqual([remote]);
    const read: number[] = [];
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "test-token", PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-sweep" },
      seams: {
        gateway: countingGateway(pullRequests, reviews, commits, requestTimes, read),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    const reached = new Set<number>();
    for (let pass = 0; pass < 4; pass += 1) {
      const passRead = await discoveryPass(runtime, repositories, read);
      expect(passRead.length).toBeLessThanOrEqual(100);
      for (const number of passRead) reached.add(number);
    }
    expect([...pullRequests.keys(), unreadable].filter((number) => !reached.has(number))).toEqual([]);
    expect(shown()).toEqual([unfixed]);
    expect(
      (repositories.dashboardStatus().cards ?? []).find((card) => card.pullRequestNumber === unfixed),
    ).toMatchObject({ kind: "COMPLETED", lane: "Inactive", tag: "MERGED WITHOUT FIX" });
  } finally {
    database.close();
  }
}, 60_000);

test("a pull request merged just after its review leaves the dashboard on the next pass, behind a long backlog", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>();
    const requestTimes = new Map<number, string | undefined>();
    const reviews = new Map<number, readonly PullRequestReview[]>();
    busyHistory(repositories, database, pullRequests, requestTimes);
    // The backlog was read once already, a while ago.
    for (let number = 1001; number <= 1150; number += 1)
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: pullRequests.get(number)!.headRefOid,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt: reviewAt,
        observedAt: "2026-11-26T00:00:00.000Z",
      });
    // Reviewed and observed a moment ago, then merged: the newest of all.
    const fresh = 6000;
    pullRequests.set(fresh, pullRequest(fresh, "MERGED", head("a")));
    reviews.set(fresh, [review("APPROVED", head("a"))]);
    finishedJob(repositories, database, fresh, head("a"), "2026-11-27T10:00:00.000Z");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: fresh,
      headSha: head("a"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: reviewAt,
      observedAt: "2026-11-27T10:00:00.000Z",
    });
    const shown = () => (repositories.dashboardStatus().cards ?? []).some((card) => card.pullRequestNumber === fresh);
    expect(shown()).toBeTrue();
    const read: number[] = [];
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "test-token", PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-fresh" },
      seams: {
        gateway: countingGateway(pullRequests, reviews, new Map(), requestTimes, read),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    const firstPass = await discoveryPass(runtime, repositories, read);
    expect(firstPass.length).toBeLessThanOrEqual(100);
    expect(firstPass).toContain(fresh);
    expect(shown()).toBeFalse();
  } finally {
    database.close();
  }
}, 30_000);

test("repeated discovery passes with unchanged results keep the table bounded and still rotate", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>();
    const requestTimes = new Map<number, string | undefined>();
    const reviews = new Map<number, readonly PullRequestReview[]>();
    const seededAt = (number: number): string => new Date(Date.UTC(2026, 10, 26) + number * 1_000).toISOString();
    for (let number = 1001; number <= 1150; number += 1) {
      const open = pullRequest(number, "OPEN");
      pullRequests.set(number, open);
      requestTimes.set(number, undefined);
      reviews.set(number, [review("APPROVED", open.headRefOid)]);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: open.headRefOid,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt: reviewAt,
        observedAt: seededAt(number),
      });
    }
    const read: number[] = [];
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "test-token", PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-repeat" },
      seams: {
        gateway: countingGateway(pullRequests, reviews, new Map(), requestTimes, read),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });
    const rowsPerPullRequest = () =>
      database.sqlite
        .query<{ rows: number }, []>(
          "SELECT COUNT(*) AS rows FROM completed_review_snapshots GROUP BY pull_request_number ORDER BY rows DESC LIMIT 1",
        )
        .get()?.rows;

    // Least recently observed first: the second pass starts with the ones the first did not reach.
    const first = await discoveryPass(runtime, repositories, read);
    expect([...first].sort()).toEqual(Array.from({ length: 100 }, (_, index) => 1001 + index));
    const second = await discoveryPass(runtime, repositories, read);
    expect(second).toHaveLength(100);
    expect(second).toEqual(expect.arrayContaining(Array.from({ length: 50 }, (_, index) => 1101 + index)));
    for (let pass = 0; pass < 4; pass += 1) expect(await discoveryPass(runtime, repositories, read)).toHaveLength(100);

    // Each pull request was read at least four times with the same result.
    expect(rowsPerPullRequest()).toBe(2);
    expect(database.sqlite.query("SELECT COUNT(*) AS rows FROM completed_review_snapshots").get()).toEqual({
      rows: 300,
    });
    const open = repositories.listOpenCompletedReviewSnapshots();
    expect(open).toHaveLength(150);
    for (const snapshot of open) expect(snapshot.observedAt! > seededAt(1150)).toBeTrue();
  } finally {
    database.close();
  }
}, 60_000);
