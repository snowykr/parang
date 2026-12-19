// What one open-PR discovery pass costs on GitHub, through the real `gh` gateway: only the
// command runner is fake. Discovery decides from the pull request alone, so it reads no CI,
// and a self PR whose listed head this account already reviewed is not read at all.
import { expect, spyOn, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { CoherentPullRequestObservationError } from "../src/github-user/pr-intent.js";
import { GhRateLimitedError } from "../src/github-user/rate-limit.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeAutoSelfReviewEpoch } from "../src/storage/repository-types.js";
import { type CiObservation, processCiObservation } from "../src/workers/ci-gate.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";

const BASE = "b".repeat(40);
const head = (n: number) => n.toString(16).padStart(40, "0");
const settings = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  listed: true,
  autoSelfReview: true,
  githubHost: "github.com",
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: true,
};
const configured = { ...settings, reviewConfigId: policyReviewConfigId(settings, "github.com") };

interface Remote {
  readonly author: string;
  readonly requested: boolean;
  /** Head in the REST listing. */
  listedHead: string;
  /** Head every PR read returns; defaults to the listed head. */
  remoteHead?: string;
  /** Head of every PR read after the first one: drift inside the coherent read. */
  headAfterFirstRead?: string;
  /** Head returned from the third PR GET onward, after inner CI confirmation. */
  headAfterSecondRead?: string;
  /** Exact head returned by CI independently of a subsequent PR read. */
  checksHead?: string;
  checksError?: boolean;
  readonly failing: boolean;
  /** Every PR read is rate-limited, once this other PR has been read twice. */
  limited?: { readonly after?: number };
  listedBase?: string;
  listedDraft?: boolean;
  /** What PR reads return; defaults to the listing. */
  remoteBase?: string;
  remoteRequested?: boolean;
  remoteDraft?: boolean;
  remoteState?: string;
  body?: string;
  /** Runs once, when this PR is first read. */
  onFirstRead?: () => void;
  /** The listing's `updated_at`, which any comment bumps. */
  updatedAt?: string;
}

type Kind = "list" | "user" | "pr_view" | "graphql" | "check_run" | "reviews" | "timeline";

async function world(pulls: Record<number, Remote>) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  repositories.upsertRepository(configured);
  const calls: { kind: Kind; number?: number }[] = [];
  const reads = new Map<number, number>();
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const headOf = (number: number) => {
    const pull = pulls[number]!;
    const count = reads.get(number) ?? 0;
    return count > 1 && pull.headAfterSecondRead !== undefined
      ? pull.headAfterSecondRead
      : count > 0 && pull.headAfterFirstRead !== undefined
        ? pull.headAfterFirstRead
        : (pull.remoteHead ?? pull.listedHead);
  };
  const runner: CommandRunner = async ({ command, args }) => {
    if (command !== "gh") throw new Error(`unexpected command ${command}`);
    if (args[0] === "api" && args[1] === "user") {
      calls.push({ kind: "user" });
      return ok({ id: 101, login: "reviewer" });
    }
    if (args[0] === "api" && args[1]?.startsWith("repos/acme/widget/pulls?state=open")) {
      calls.push({ kind: "list" });
      return ok(
        Object.entries(pulls).map(([number, pull]) => ({
          number: Number(number),
          user: { login: pull.author },
          head: { sha: pull.listedHead },
          base: { sha: pull.listedBase ?? BASE },
          requested_reviewers: pull.requested ? [{ login: "reviewer" }] : [],
          draft: pull.listedDraft === true,
          updated_at: pull.updatedAt ?? "2026-12-01T00:00:00Z",
        })),
      );
    }
    if (args[0] === "pr" && args[1] === "view") {
      const number = Number(args[2]);
      calls.push({ kind: "pr_view", number });
      const pull = pulls[number]!;
      const hook = pull.onFirstRead;
      delete pull.onFirstRead;
      hook?.();
      if (pull.limited !== undefined) {
        const after = pull.limited.after;
        if (after !== undefined) {
          while ((reads.get(after) ?? 0) < 2) await Bun.sleep(1);
          await Bun.sleep(10);
        }
        return { exitCode: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded; retry after 60" };
      }
      const sha = headOf(number);
      reads.set(number, (reads.get(number) ?? 0) + 1);
      return ok({
        number,
        author: { login: pull.author },
        reviewRequests: (pull.remoteRequested ?? pull.requested) ? [{ __typename: "User", login: "reviewer" }] : [],
        headRefOid: sha,
        baseRefOid: pull.remoteBase ?? pull.listedBase ?? BASE,
        baseRefName: "main",
        title: `PR ${number}`,
        body: pull.body ?? "Body",
        state: pull.remoteState ?? "OPEN",
        isDraft: pull.remoteDraft ?? pull.listedDraft === true,
        mergeable: "MERGEABLE",
      });
    }
    if (args[0] === "api" && args[1] === "graphql") {
      const number = Number(args.find((arg) => arg.startsWith("number="))!.slice("number=".length));
      calls.push({ kind: "graphql", number });
      if (pulls[number]!.checksError) throw new Error("unrelated check read failure");
      const sha = pulls[number]!.checksHead ?? headOf(number);
      return ok({
        data: {
          repository: {
            pullRequest: {
              headRefOid: sha,
              baseRefOid: pulls[number]!.remoteBase ?? pulls[number]!.listedBase ?? BASE,
              commits: {
                nodes: [
                  {
                    commit: {
                      id: `commit-${number}`,
                      oid: sha,
                      statusCheckRollup: {
                        state: pulls[number]!.failing ? "FAILURE" : "SUCCESS",
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              __typename: "CheckRun",
                              databaseId: 1_000 + number,
                              name: "CI",
                              status: "COMPLETED",
                              conclusion: pulls[number]!.failing ? "FAILURE" : "SUCCESS",
                              startedAt: "2026-12-01T00:00:00Z",
                              detailsUrl: null,
                              checkSuite: { app: { id: "app-ci" }, workflowRun: null },
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    }
    const checkRun = args[1]?.match(/^repos\/acme\/widget\/check-runs\/(\d+)$/);
    if (args[0] === "api" && checkRun) {
      const number = Number(checkRun[1]) - 1_000;
      calls.push({ kind: "check_run", number });
      return ok({
        id: Number(checkRun[1]),
        head_sha: headOf(number),
        output: { title: null, summary: null, text: null, annotations_count: 0 },
      });
    }
    const reviews = args[1]?.match(/^repos\/acme\/widget\/pulls\/(\d+)\/reviews/);
    if (args[0] === "api" && reviews) {
      calls.push({ kind: "reviews", number: Number(reviews[1]) });
      return ok([[]]);
    }
    const timeline = args[1]?.match(/^repos\/acme\/widget\/issues\/(\d+)\/timeline/);
    if (args[0] === "api" && timeline) {
      calls.push({ kind: "timeline", number: Number(timeline[1]) });
      return ok([
        [
          {
            event: "review_requested",
            actor: { login: "maintainer" },
            requested_reviewer: { login: "reviewer" },
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
      ]);
    }
    throw new Error(`unexpected gh command: ${args.join(" ")}`);
  };
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    runner,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway: createGhGateway({ kind: "github_user", token: "token" }, runner) },
  });
  const covered = (number: number, headSha = pulls[number]!.listedHead) =>
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: number,
      headSha,
      status: "RESOLVED",
      reviewState: "COMMENTED",
      verifiedCommentReview: true,
      publisherUserId: "101",
      githubHost: "github.com",
      submittedAt: "2026-12-01T00:00:00.000Z",
    });
  /** Calls by kind since the last reset; startup identity reads are not part of a pass. */
  const tally = () => {
    const byKind: Partial<Record<Kind, number>> = {};
    for (const call of calls) byKind[call.kind] = (byKind[call.kind] ?? 0) + 1;
    return byKind;
  };
  const readNumbers = () => [...new Set(calls.flatMap((call) => (call.number === undefined ? [] : [call.number])))];
  const reset = () => {
    calls.length = 0;
    reads.clear();
  };
  /** Admits the listed heads as the lifecycle does: discovery, projection, CI refresh, admission. */
  const admit = async (...numbers: number[]) => {
    const discovered = await runtime.discoverOpenPullRequests!(configured);
    return Promise.all(
      numbers.map(async (number) => {
        const request = discovered.find((observation) => observation.pullRequestNumber === number)!;
        repositories.upsertReviewRequest({
          repositoryId: configured.id,
          pullRequestNumber: number,
          headSha: request.headSha,
          source: "poll",
          requestAuthority: "auto_self",
          requestEpoch: request.requestEpoch!,
          autoSelfReviewUserId: "101",
          autoSelfReviewHost: "github.com",
        });
        const job = processCiObservation(repositories, (await runtime.refreshCi(configured, number, request.headSha))!)
          .job!;
        expect(job).toMatchObject({ state: "QUEUED", requestAuthority: "auto_self", headSha: request.headSha });
        return job;
      }),
    );
  };
  /**
   * Leaves a head as production does after its auto-self review was published: the job
   * COMPLETED, the completed-review sweep's verified COMMENTED snapshot, and the request
   * cleared by the next lifecycle pass (whose read finds the head covered).
   */
  const reviewed = async (number: number) => {
    const [job] = await admit(number);
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'COMPLETED', completion_code = 'publication_confirmed', finished_at = ? WHERE id = ?",
      )
      .run(new Date().toISOString(), job!.id);
    covered(number);
    expect(
      (await runtime.discoverOpenPullRequests!(configured)).some((request) => request.pullRequestNumber === number),
    ).toBeFalse();
    repositories.clearReviewRequest(configured.id, number, "Review request is no longer active", job!.headSha);
    expect(repositories.listOpenReviewRequests(configured.id)).toEqual([]);
    return job!;
  };
  /** Every row of every table, without row identities and timestamps. */
  const rows = () =>
    Object.fromEntries(
      database.sqlite
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map(({ name }) => [
          name,
          database.sqlite
            .query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`)
            .all()
            .map((row) =>
              JSON.stringify(
                Object.fromEntries(Object.entries(row).filter(([key]) => key !== "id" && !key.endsWith("_at"))),
              ),
            )
            .sort(),
        ]),
    );
  reset();
  return { database, repositories, runtime, covered, admit, reviewed, rows, tally, readNumbers, reset };
}

const outcome = (discovered: readonly CiObservation[]) =>
  discovered
    .map(({ pullRequestNumber, headSha, requestAuthority }) => ({ pullRequestNumber, headSha, requestAuthority }))
    .sort((a, b) => a.pullRequestNumber - b.pullRequestNumber);

test("a discovery pass reads uncovered self PRs without CI and skips covered heads entirely", async () => {
  const w = await world({
    1: { author: "reviewer", requested: false, listedHead: head(1), failing: false }, // self, already reviewed
    2: { author: "reviewer", requested: false, listedHead: head(2), failing: true }, // self, not reviewed
    3: { author: "contributor", requested: false, listedHead: head(3), failing: true }, // not ours to review
    4: { author: "contributor", requested: true, listedHead: head(4), failing: true }, // review requested
  });
  try {
    await w.reviewed(1);
    w.reset();
    const discovered = await w.runtime.discoverOpenPullRequests!(configured);
    expect(outcome(discovered)).toEqual([
      { pullRequestNumber: 2, headSha: head(2), requestAuthority: "auto_self" },
      { pullRequestNumber: 4, headSha: head(4), requestAuthority: "assignment" },
    ]);
    // Before (618dafd): PR 1 and PR 2 each took pr view ×3 (before, CI confirm, after) and the
    // rollup query, and PR 2's failed check a REST check-run detail: 9 GraphQL + 5 REST in all.
    expect(w.tally()).toEqual({ list: 1, pr_view: 3, reviews: 2, timeline: 1 });
    expect(w.readNumbers().sort()).toEqual([2, 4]);
    // The covered PR keeps its author metadata without a read.
    expect(
      w.database.sqlite
        .query("SELECT pull_request_number, author_login FROM pull_request_metadata ORDER BY pull_request_number")
        .all(),
    ).toEqual([
      { pull_request_number: 1, author_login: "reviewer" },
      { pull_request_number: 2, author_login: "reviewer" },
      { pull_request_number: 4, author_login: "contributor" },
    ]);
  } finally {
    w.database.close();
  }
});

test.each([
  "a live auto-self job",
  "an open request at another head",
] as const)("a covered head is still read while its PR has %s", async (live) => {
  const w = await world({ 2: { author: "reviewer", requested: false, listedHead: head(2), failing: false } });
  try {
    let expected: readonly object[] = [];
    if (live === "a live auto-self job") {
      const [job] = await w.admit(2);
      // Only the job remains: the precedence `automaticDecision` gives it does not hang on the request.
      w.repositories.clearReviewRequest(configured.id, 2, "test", head(2));
      expected = [{ pullRequestNumber: 2, requestAuthority: "auto_self", requestEpoch: job!.requestEpoch }];
    } else
      w.repositories.upsertReviewRequest({
        repositoryId: configured.id,
        pullRequestNumber: 2,
        headSha: head(20),
        source: "poll",
        requestAuthority: "auto_self",
        requestEpoch: makeAutoSelfReviewEpoch({
          host: "github.com",
          userId: "101",
          repositoryId: configured.id,
          pullRequestNumber: 2,
          headSha: head(20),
        }),
        autoSelfReviewUserId: "101",
        autoSelfReviewHost: "github.com",
      });
    w.covered(2);
    w.reset();
    expect(await w.runtime.discoverOpenPullRequests!(configured)).toMatchObject(expected);
    expect(w.tally()).toEqual({ list: 1, pr_view: 2 });
  } finally {
    w.database.close();
  }
});

test("a listing that lags behind a queued head still fails the pass when its old head is covered", async () => {
  const pulls: Record<number, Remote> = {
    2: { author: "reviewer", requested: false, listedHead: head(20), failing: false },
  };
  const w = await world(pulls);
  try {
    const [job] = await w.admit(2);
    pulls[2]!.listedHead = head(2);
    pulls[2]!.remoteHead = head(20);
    w.covered(2);
    const error = await w.runtime.discoverOpenPullRequests!(configured).catch((caught: unknown) => caught);
    expect((error as CoherentPullRequestObservationError).kind).toBe("expected_head_mismatch");
    expect(w.repositories.getActiveReviewJobForHead(configured.id, 2, head(20))).toMatchObject({ id: job!.id });
    expect(w.repositories.listOpenReviewRequests(configured.id)).toMatchObject([{ headSha: head(20) }]);
  } finally {
    w.database.close();
  }
});

// Replaces the discovery entrypoints of "observed CI failure replaces prior queued PASS despite optional
// ..." in production-review-session.test.ts: discovery reads no CI any more, so a rate limit can reach it
// only through a PR read. The fence, the closed gate and the recovery they checked are kept here.
test("a rate-limited discovery read withholds CI authority from every queued review it listed", async () => {
  const pulls: Record<number, Remote> = {
    2: { author: "reviewer", requested: false, listedHead: head(2), failing: false },
    3: { author: "reviewer", requested: false, listedHead: head(3), failing: false },
  };
  const w = await world(pulls);
  try {
    const jobs = await w.admit(2, 3);
    w.reset();
    // PR 2's read completes; only then is PR 3's read rate-limited.
    pulls[3]!.limited = { after: 2 };
    await expect(w.runtime.discoverOpenPullRequests!(configured)).rejects.toBeInstanceOf(GhRateLimitedError);
    expect(w.tally()).toEqual({ list: 1, pr_view: 3 });
    // The PASS that admitted each job is no longer its newest evidence, so neither can be claimed.
    for (const number of [2, 3])
      expect(
        w.database.sqlite
          .query("SELECT status FROM ci_snapshots WHERE pull_request_number = ? ORDER BY rowid DESC LIMIT 1")
          .get(number),
      ).toEqual({ status: "PENDING" });
    setLocalLaneLimit(w.repositories, jobs.length);
    expect(w.repositories.computeEnvironments.get("local")).toMatchObject({
      onlineLanes: jobs.length,
      availableLanes: jobs.length,
    });
    expect(w.repositories.claimNextReviewJob()).toBeNull();
    // A pass under the closed gate spawns no gh command and records no evidence.
    const snapshots = () =>
      w.database.sqlite.query<{ total: number }, []>("SELECT COUNT(*) AS total FROM ci_snapshots").get()!.total;
    const fenced = snapshots();
    await expect(w.runtime.discoverOpenPullRequests!(configured)).rejects.toBeInstanceOf(GhRateLimitedError);
    expect(w.tally()).toEqual({ list: 1, pr_view: 3 });
    expect(snapshots()).toBe(fenced);
    expect(w.repositories.claimNextReviewJob()).toBeNull();
    // Gate expiry permits a fresh read, not a grant: only a fresh PASS restores the same queued jobs.
    const clock = spyOn(Date, "now").mockReturnValue(w.runtime.rateLimitGate!.blockedUntil()! + 1);
    try {
      delete pulls[3]!.limited;
      for (const job of jobs)
        expect(
          processCiObservation(
            w.repositories,
            (await w.runtime.refreshCi(configured, job.pullRequestNumber, job.headSha))!,
          ).job,
        ).toMatchObject({ id: job.id, state: "QUEUED" });
      const claimed = jobs.map(() => w.repositories.claimNextReviewJob()?.id);
      expect(claimed.sort()).toEqual(jobs.map((job) => job.id).sort());
    } finally {
      clock.mockRestore();
    }
  } finally {
    w.database.close();
  }
});

test("head drift between listing and read still fails the pass for an uncovered self PR", async () => {
  const w = await world({
    2: { author: "reviewer", requested: false, listedHead: head(2), remoteHead: head(20), failing: false },
  });
  try {
    const error = await w.runtime.discoverOpenPullRequests!(configured).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CoherentPullRequestObservationError);
    expect((error as CoherentPullRequestObservationError).kind).toBe("expected_head_mismatch");
    expect(w.tally()).toEqual({ list: 1, pr_view: 1 });
  } finally {
    w.database.close();
  }
});

test("head drift inside the coherent read still fails the pass without a CI read between", async () => {
  const w = await world({
    2: { author: "reviewer", requested: false, listedHead: head(2), headAfterFirstRead: head(20), failing: false },
  });
  try {
    const error = await w.runtime.discoverOpenPullRequests!(configured).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CoherentPullRequestObservationError);
    expect((error as CoherentPullRequestObservationError).kind).toBe("head_drift");
    expect(w.tally()).toEqual({ list: 1, pr_view: 2 });
  } finally {
    w.database.close();
  }
});

test("a covered listed head is decided without reading the pull request, even if it moved", async () => {
  // The listed head is already reviewed, so it is never queued. Before, the read of the
  // moved head failed the whole pass; the moved head is listed, and read, next pass.
  const w = await world({
    1: { author: "reviewer", requested: false, listedHead: head(1), remoteHead: head(10), failing: false },
    2: { author: "reviewer", requested: false, listedHead: head(2), failing: false },
  });
  try {
    w.covered(1);
    expect(outcome(await w.runtime.discoverOpenPullRequests!(configured))).toEqual([
      { pullRequestNumber: 2, headSha: head(2), requestAuthority: "auto_self" },
    ]);
    expect(w.readNumbers()).toEqual([2]);
  } finally {
    w.database.close();
  }
});

// The read a skip saves also supplied description, base, draft and state. For a reviewed idle
// self PR none of them changes what the pass writes: the parent commit, which reads, leaves the
// same rows as this one, which does not.
test.each([
  ["description edited after the review", { body: "Edited body" }],
  ["base retargeted", { listedBase: "c".repeat(40), remoteBase: "c".repeat(40) }],
  ["base moved after listing", { remoteBase: "c".repeat(40) }],
  ["listed as draft", { listedDraft: true }],
  ["converted to draft after listing", { remoteDraft: true }],
  ["closed after listing", { remoteState: "CLOSED" }],
] as const)("a reviewed idle self PR writes nothing when %s", async (_, change) => {
  const pulls: Record<number, Remote> = {
    1: { author: "reviewer", requested: false, listedHead: head(1), body: "Body", failing: false },
  };
  const w = await world(pulls);
  try {
    await w.reviewed(1);
    Object.assign(pulls[1]!, change);
    const before = w.rows();
    expect(await w.runtime.discoverOpenPullRequests!(configured)).toEqual([]);
    expect(w.rows()).toEqual(before);
  } finally {
    w.database.close();
  }
});

test("a request for a newer head that arrives during the pass still protects a reviewed idle self PR", async () => {
  const pulls: Record<number, Remote> = {
    2: { author: "reviewer", requested: false, listedHead: head(2), failing: false },
    3: { author: "reviewer", requested: false, listedHead: head(3), failing: false },
    4: { author: "reviewer", requested: false, listedHead: head(4), failing: false },
    5: { author: "reviewer", requested: false, listedHead: head(5), failing: false },
    9: { author: "reviewer", requested: false, listedHead: head(9), failing: false },
  };
  const w = await world(pulls);
  try {
    await w.reviewed(9);
    // PR 9 is decided only after a worker has finished one of PRs 2-5. While PR 2 is
    // being read, PR 9 gets a new head and its synchronize webhook opens a request for it.
    pulls[2]!.onFirstRead = () => {
      pulls[9]!.remoteHead = head(90);
      w.repositories.upsertReviewRequest({
        repositoryId: configured.id,
        pullRequestNumber: 9,
        headSha: head(90),
        source: "webhook",
        requestAuthority: "auto_self",
        requestEpoch: makeAutoSelfReviewEpoch({
          host: "github.com",
          userId: "101",
          repositoryId: configured.id,
          pullRequestNumber: 9,
          headSha: head(90),
        }),
        autoSelfReviewUserId: "101",
        autoSelfReviewHost: "github.com",
      });
    };
    // As on 618dafd, PR 9 is read and the moved head fails the pass, so the lifecycle
    // clears nothing; a skip would return without it and the new request would be cleared.
    const error = await w.runtime.discoverOpenPullRequests!(configured).catch((caught: unknown) => caught);
    expect((error as CoherentPullRequestObservationError).kind).toBe("expected_head_mismatch");
    expect(w.readNumbers()).toContain(9);
    expect(w.repositories.listOpenReviewRequests(configured.id)).toMatchObject([
      { pullRequestNumber: 9, headSha: head(90) },
    ]);
  } finally {
    w.database.close();
  }
});

test("a newer-head request cleared after its PR was skipped is restored and admitted by the next pass", async () => {
  const pulls: Record<number, Remote> = {
    2: { author: "reviewer", requested: false, listedHead: head(2), failing: false },
    9: { author: "reviewer", requested: false, listedHead: head(9), failing: false },
  };
  const w = await world(pulls);
  const newer = {
    repositoryId: configured.id,
    pullRequestNumber: 9,
    headSha: head(90),
    requestAuthority: "auto_self" as const,
    requestEpoch: makeAutoSelfReviewEpoch({
      host: "github.com",
      userId: "101",
      repositoryId: configured.id,
      pullRequestNumber: 9,
      headSha: head(90),
    }),
    autoSelfReviewUserId: "101",
    autoSelfReviewHost: "github.com",
  };
  /** One lifecycle discovery pass: project the returned requests, clear the rest, read their CI, admit. */
  const lifecyclePass = async (afterDiscovery?: () => void) => {
    const discovered = await w.runtime.discoverOpenPullRequests!(configured);
    afterDiscovery?.();
    for (const request of discovered)
      w.repositories.upsertReviewRequest({
        repositoryId: request.repositoryId,
        pullRequestNumber: request.pullRequestNumber,
        headSha: request.headSha,
        source: "poll",
        requestAuthority: request.requestAuthority as "auto_self",
        requestEpoch: request.requestEpoch!,
        autoSelfReviewUserId: request.autoSelfReviewUserId!,
        autoSelfReviewHost: request.autoSelfReviewHost!,
      });
    for (const open of w.repositories.listOpenReviewRequests(configured.id))
      if (!discovered.some((request) => request.pullRequestNumber === open.pullRequestNumber))
        w.repositories.clearReviewRequest(
          configured.id,
          open.pullRequestNumber,
          "Review request is no longer active",
          open.headSha,
        );
    for (const request of discovered)
      processCiObservation(
        w.repositories,
        (await w.runtime.refreshCi(configured, request.pullRequestNumber, request.headSha))!,
      );
    return discovered;
  };
  try {
    await w.reviewed(9);
    w.reset();
    // PR 9 is skipped; its new head and synchronize webhook land after that decision,
    // before the lifecycle's clear loop, which then clears the new request.
    await lifecyclePass(() => {
      pulls[9]!.remoteHead = head(90);
      w.repositories.upsertReviewRequest({ ...newer, source: "webhook" });
    });
    expect(w.readNumbers()).not.toContain(9);
    expect(w.repositories.listOpenReviewRequests(configured.id).some((r) => r.pullRequestNumber === 9)).toBeFalse();
    // The next pass lists the new head, reads it, re-opens the request and admits it.
    pulls[9]!.listedHead = head(90);
    const next = await lifecyclePass();
    expect(next.find((request) => request.pullRequestNumber === 9)).toMatchObject({
      headSha: head(90),
      requestAuthority: "auto_self",
      requestEpoch: newer.requestEpoch,
    });
    expect(w.repositories.getActiveReviewJobForHead(configured.id, 9, head(90))).toMatchObject({
      state: "QUEUED",
      requestAuthority: "auto_self",
    });
    setLocalLaneLimit(w.repositories, 2);
    const claimed = [w.repositories.claimNextReviewJob(), w.repositories.claimNextReviewJob()];
    expect(claimed.map((job) => job?.headSha)).toContain(head(90));
  } finally {
    w.database.close();
  }
});

/** One discovery pass as the lifecycle makes it, with the listing it last applied. */
const discoveryPass = async (
  w: Awaited<ReturnType<typeof world>>,
  full: boolean,
  previous?: ReadonlyMap<number, string>,
) => {
  const pass = {
    full,
    ...(previous === undefined ? {} : { previous }),
    unchanged: new Set<string>(),
    listing: new Map<number, string>(),
    moved: new Set<number>(),
  };
  w.reset();
  const discovered = outcome(await w.runtime.discoverOpenPullRequests!(configured, pass));
  return { discovered, unchanged: [...pass.unchanged], listing: pass.listing, moved: [...pass.moved] };
};

// A push, or a changed base, between the listing and the read says nothing about the request.
test.each([
  ["a requested pull request whose head moved", "contributor", { remoteHead: head(40) }],
  ["a requested pull request whose base moved", "contributor", { remoteBase: "c".repeat(40) }],
  ["the account's own pull request whose base moved", "reviewer", { remoteBase: "c".repeat(40) }],
] as const)("%s after the listing is neither requested nor gone, and the next pass reads it again", async (_, author, change) => {
  const requested = author !== "reviewer";
  const requestAuthority = requested ? "assignment" : "auto_self";
  const pulls: Record<number, Remote> = {
    4: { author, requested, listedHead: head(4), failing: false },
    5: { author, requested, listedHead: head(5), failing: false },
  };
  const w = await world(pulls);
  try {
    const first = await discoveryPass(w, true);
    expect(first.discovered).toEqual([
      { pullRequestNumber: 4, headSha: head(4), requestAuthority },
      { pullRequestNumber: 5, headSha: head(5), requestAuthority },
    ]);
    expect(first.moved).toEqual([]);
    Object.assign(pulls[4]!, change);
    const raced = await discoveryPass(w, true, first.listing);
    expect(raced.discovered).toEqual([{ pullRequestNumber: 5, headSha: head(5), requestAuthority }]);
    expect(raced.moved).toEqual([4]);
    expect([...raced.listing.keys()]).toEqual([5]);
    // The listing still lags. Nothing listed has changed, and the pull request is read all the same.
    const lagging = await discoveryPass(w, false, raced.listing);
    expect(w.readNumbers()).toEqual([4]);
    expect(lagging).toMatchObject({ discovered: [], moved: [4], unchanged: [`5:${head(5)}`] });
    expect([...lagging.listing.keys()]).toEqual([5]);
    // The listing has caught up.
    if ("remoteHead" in change) pulls[4]!.listedHead = change.remoteHead;
    else pulls[4]!.listedBase = change.remoteBase;
    const settled = await discoveryPass(w, false, lagging.listing);
    expect(settled.discovered).toEqual([{ pullRequestNumber: 4, headSha: pulls[4]!.listedHead, requestAuthority }]);
    expect(settled.moved).toEqual([]);
    expect([...settled.listing.keys()]).toEqual([4, 5]);
    // And a pass after that has nothing to read.
    expect(await discoveryPass(w, false, settled.listing)).toMatchObject({ discovered: [], moved: [] });
    expect(w.readNumbers()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test.each([
  ["closed", { remoteState: "CLOSED" }],
  ["closed after a push", { remoteState: "CLOSED", remoteHead: head(40) }],
  ["a draft", { remoteDraft: true }],
  ["a draft against a base that moved", { remoteDraft: true, remoteBase: "c".repeat(40) }],
  ["no longer asking the reviewer", { remoteRequested: false }],
  ["no longer asking the reviewer, after a push", { remoteRequested: false, remoteHead: head(40) }],
  ["no longer asking the reviewer, against a base that moved", { remoteRequested: false, remoteBase: "c".repeat(40) }],
] as const)("a requested pull request the read finds %s is gone, not moved", async (_, change) => {
  const pulls: Record<number, Remote> = {
    4: { author: "contributor", requested: true, listedHead: head(4), failing: false },
  };
  const w = await world(pulls);
  try {
    const first = await discoveryPass(w, true);
    expect(first.discovered).toHaveLength(1);
    Object.assign(pulls[4]!, change);
    const next = await discoveryPass(w, true, first.listing);
    expect(next).toMatchObject({ discovered: [], moved: [] });
    expect([...next.listing.keys()]).toEqual([4]);
  } finally {
    w.database.close();
  }
});

test("a comment that bumps a PR's updated_at costs a light pass no read and never loops", async () => {
  const pull: Remote = { author: "contributor", requested: true, listedHead: head(4), failing: true };
  const w = await world({ 4: pull });
  try {
    const light = async (previous?: ReadonlyMap<number, string>) => {
      const listing = new Map<number, string>();
      const unchanged = new Set<string>();
      const discovered = await w.runtime.discoverOpenPullRequests!(configured, {
        full: false,
        ...(previous === undefined ? {} : { previous }),
        unchanged,
        listing,
        moved: new Set(),
      });
      return { discovered, listing, unchanged };
    };
    const first = await light();
    expect(outcome(first.discovered)).toEqual([
      { pullRequestNumber: 4, headSha: head(4), requestAuthority: "assignment" },
    ]);
    expect(w.tally()).toEqual({ list: 1, pr_view: 1, reviews: 1, timeline: 1 });
    let previous: ReadonlyMap<number, string> = first.listing;
    // Each pass posts or edits a PR notice, which bumps updated_at; the next pass lists only.
    for (const updatedAt of ["2026-12-06T05:46:00Z", "2026-12-06T05:47:00Z", "2026-12-06T05:48:00Z"]) {
      w.reset();
      pull.updatedAt = updatedAt;
      const next = await light(previous);
      expect(w.tally()).toEqual({ list: 1 });
      expect(next.discovered).toEqual([]);
      expect([...next.unchanged]).toEqual([`4:${head(4)}`]);
      expect(next.listing).toEqual(first.listing);
      previous = next.listing;
    }
  } finally {
    w.database.close();
  }
});

test.each([
  "expected_head_mismatch",
  "inner_head_drift",
  "outer_head_drift",
] as const)("real batch %s revokes the prior head without confirming incoherent CI", async (scenario) => {
  const pull: Remote = { author: "contributor", requested: true, listedHead: head(4), failing: true };
  const w = await world({ 4: pull });
  try {
    w.repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 4,
      headSha: head(4),
      source: "poll",
      requestAuthority: "assignment",
    });
    const initialHeadRead = w.repositories.captureDashboardHeadRead(configured.id, 4);
    expect(w.repositories.commitDashboardHeadRead(configured.id, 4, initialHeadRead, head(4))).toBeTrue();
    w.repositories.recordCiSnapshot(configured.id, 4, head(4), "FAILED", undefined, false, undefined, {
      ...configured,
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)).toMatchObject({
      lane: "Inactive",
    });
    const before = w.database.sqlite.query("SELECT count(*) AS n FROM ci_snapshots").get();
    if (scenario === "expected_head_mismatch") pull.remoteHead = head(5);
    else {
      if (scenario === "inner_head_drift") pull.headAfterFirstRead = head(5);
      else pull.headAfterSecondRead = head(5);
      pull.checksHead = head(4);
    }
    const refresh = w.runtime.refreshCiBatch!(configured, [{ pullRequestNumber: 4, headSha: head(4) }]);
    if (scenario === "inner_head_drift") await expect(refresh).rejects.toThrow("head or base changed");
    else expect((await refresh).get(`4:${head(4)}`)).toBeUndefined();
    expect(w.tally().pr_view).toBe(scenario === "expected_head_mismatch" ? 1 : scenario === "inner_head_drift" ? 2 : 3);
    expect(w.database.sqlite.query("SELECT count(*) AS n FROM ci_snapshots").get()).toEqual(before);
    expect(
      w.database.sqlite
        .query(
          "SELECT confirmed_at, committed_generation FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 4",
        )
        .get(configured.id),
    ).toEqual({ confirmed_at: null, committed_generation: -1 });
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      headSha: head(4),
    });
    expect(w.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    w.database.close();
  }
});

test("inner drift rejects the whole batch without applying a sibling pass, while updating Overview", async () => {
  const first: Remote = { author: "contributor", requested: true, listedHead: head(3), failing: false };
  const second: Remote = {
    author: "contributor",
    requested: true,
    listedHead: head(4),
    failing: true,
    headAfterFirstRead: head(5),
    checksHead: head(4),
  };
  const w = await world({ 3: first, 4: second });
  try {
    for (const number of [3, 4])
      w.repositories.upsertReviewRequest({
        repositoryId: configured.id,
        pullRequestNumber: number,
        headSha: head(number),
        source: "poll",
        requestAuthority: "assignment",
      });
    const initialHeadRead = w.repositories.captureDashboardHeadRead(configured.id, 4);
    expect(w.repositories.commitDashboardHeadRead(configured.id, 4, initialHeadRead, head(4))).toBeTrue();
    w.repositories.recordCiSnapshot(configured.id, 4, head(4), "FAILED", undefined, false, undefined, {
      ...configured,
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)).toMatchObject({
      kind: "CI_BLOCKED",
      lane: "Inactive",
    });
    await expect(
      w.runtime.refreshCiBatch!(configured, [
        { pullRequestNumber: 3, headSha: head(3) },
        { pullRequestNumber: 4, headSha: head(4) },
      ]),
    ).rejects.toThrow("head or base changed");
    expect(w.tally().pr_view).toBe(5);
    expect(
      w.database.sqlite.query("SELECT count(*) AS n FROM ci_snapshots WHERE pull_request_number = 3").get(),
    ).toEqual({ n: 0 });
    expect(
      w.database.sqlite.query("SELECT count(*) AS n FROM review_jobs WHERE pull_request_number = 3").get(),
    ).toEqual({ n: 0 });
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      headSha: head(4),
    });
    expect(
      w.database.sqlite
        .query(
          "SELECT confirmed_at, committed_generation FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 4",
        )
        .get(configured.id),
    ).toEqual({ confirmed_at: null, committed_generation: -1 });
    expect(w.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    w.database.close();
  }
});

test("ordinary CI errors are not treated as head drift", async () => {
  const w = await world({
    4: { author: "contributor", requested: true, listedHead: head(4), failing: true, checksError: true },
  });
  try {
    await expect(w.runtime.refreshCiBatch!(configured, [{ pullRequestNumber: 4, headSha: head(4) }])).rejects.toThrow(
      "unrelated check read failure",
    );
  } finally {
    w.database.close();
  }
});

test("moved open listing hides only the Overview conflict for its old head", async () => {
  const pull: Remote = { author: "contributor", requested: true, listedHead: head(4), failing: true };
  const w = await world({ 4: pull });
  try {
    w.repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 4,
      headSha: head(4),
      source: "poll",
      requestAuthority: "assignment",
    });
    const initialHeadRead = w.repositories.captureDashboardHeadRead(configured.id, 4);
    expect(w.repositories.commitDashboardHeadRead(configured.id, 4, initialHeadRead, head(4))).toBeTrue();
    const authority = w.repositories.captureWaitingMergeabilityAuthority(configured.id, 4, head(4));
    if (!authority) throw new Error("expected waiting authority");
    expect(
      w.repositories.commitWaitingMergeabilityIfCurrent(authority, {
        headSha: head(4),
        baseSha: BASE,
        mergeability: "CONFLICTING",
        observedAt: new Date().toISOString(),
        noChecks: false,
      }),
    ).toBe("applied");
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)?.kind).toBe(
      "CONFLICTING",
    );
    const notices = w.repositories.pullRequestNoticeSubjects();
    const display = w.database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1").all();
    pull.remoteHead = head(5);
    const pass = await discoveryPass(w, true);
    expect(pass.moved).toContain(4);
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      headSha: head(4),
    });
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual(notices);
    expect(w.database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1").all()).toEqual(display);
    expect(w.repositories.listOpenReviewRequests(configured.id)).toMatchObject([{ headSha: head(4) }]);
    expect(w.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    w.database.close();
  }
});

test.each([
  "refreshCi",
  "refreshCiBatch",
] as const)("a real %s read stores the failing check names a CI-failed notice reports", async (read) => {
  const w = await world({ 4: { author: "contributor", requested: true, listedHead: head(4), failing: true } });
  try {
    const initial = w.repositories.captureDashboardHeadRead(configured.id, 4);
    expect(w.repositories.commitDashboardHeadRead(configured.id, 4, initial, head(3))).toBeTrue();
    const delayedOld = w.repositories.captureDashboardHeadRead(configured.id, 4);
    const [request] = await w.runtime.discoverOpenPullRequests!(configured);
    expect(w.repositories.commitDashboardHeadRead(configured.id, 4, delayedOld, head(3))).toBeFalse();
    w.repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 4,
      headSha: head(4),
      source: "poll",
      requestAuthority: "assignment",
      requestEpoch: request!.requestEpoch!,
    });
    const priorSweep = w.repositories.captureDashboardHeadRead(configured.id, 4);
    expect(w.repositories.commitDashboardHeadRead(configured.id, 4, priorSweep, head(3))).toBeTrue();
    const observation =
      read === "refreshCi"
        ? await w.runtime.refreshCi(configured, 4, head(4))
        : (await w.runtime.refreshCiBatch!(configured, [{ pullRequestNumber: 4, headSha: head(4) }])).get(
            `4:${head(4)}`,
          );
    expect(observation).toMatchObject({ status: "FAILED", failedChecks: [{ name: "CI" }] });
    processCiObservation(w.repositories, observation!);
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 4)).toMatchObject({
      headSha: head(4),
      lane: "Inactive",
      kind: "CI_BLOCKED",
    });
    expect(
      w.database.sqlite.query("SELECT failed_checks_json FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
    ).toEqual({ failed_checks_json: JSON.stringify({ names: ["CI"], total: 1 }) });
    expect(w.repositories.pullRequestNoticeSubjects()).toMatchObject([
      { pullRequestNumber: 4, failing: { headSha: head(4), checks: { names: ["CI"], total: 1 } } },
    ]);
  } finally {
    w.database.close();
  }
});
