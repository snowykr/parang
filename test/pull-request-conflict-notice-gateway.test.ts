// The merge-conflict notice through the real GitHub gateway: only the `gh` command runner is
// a fixture. The daemon is wired as src/cli/daemon/run.ts wires it, with production discovery,
// so each case is what GitHub answers and nothing else.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { createProductionPassedReviewDispatcher } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { type CiRollupState, WAITING_MERGEABILITY_MAX_AGE_MS } from "../src/storage/repository-types.js";

const BASE = "b".repeat(40);
const START = "2026-12-06T05:46:30.000Z";
const head = (digit: string) => digit.repeat(40);
/** A head for each of many pull requests. */
const headOf = (number: number) => number.toString(16).padStart(2, "0").repeat(20);
afterEach(() => setSystemTime());

type Context = Record<string, unknown>;
/** One check run in the head's status-check rollup. */
const checkRun = (name: string, status: string, conclusion: string | null, databaseId: number): Context => ({
  __typename: "CheckRun",
  databaseId,
  name,
  status,
  conclusion,
  completedAt: status === "COMPLETED" ? "2026-12-06T05:40:00Z" : null,
  detailsUrl: null,
  checkSuite: { workflowRun: { workflow: { name: "CI" } } },
});

/** One commit status in the head's status-check rollup, as an external service reports it. */
const statusContext = (context: string, state: string): Context => ({
  __typename: "StatusContext",
  context,
  state,
  targetUrl: null,
});

type Rollup = Readonly<{
  state: Exclude<CiRollupState, null>;
  contexts: Context[];
}>;

interface Remote {
  head: string;
  /** The base commit; the fixture's first one unless given. */
  base?: string;
  /** What the listing of open pull requests still reports as the base, while it lags `base`. */
  listedBase?: string;
  /** The author; someone else than the reviewing account unless given. */
  author?: string;
  /** false: the reviewing account is not asked. */
  requested?: boolean;
  /** What a read of the pull request reports, while the listing still has it open and ready. */
  closed?: boolean;
  draft?: boolean;
  mergeable: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  /** null: GitHub has no status-check rollup for the head, as no check or status exists. */
  rollup: Rollup | null;
  /** When the reviewer was last asked. */
  requestedAt?: string;
  /** The read that asks for the head's checks fails; the pull request alone stays readable. */
  failChecks?: boolean;
  /** Check runs, by id, whose output says needs-human. */
  needsHuman?: readonly number[];
}

/**
 * `tickMs` is how far every call to GitHub moves the clock, which otherwise stands still within a pass.
 * With `autoSelfReview` the repository reviews the reviewing account's own pull requests unasked.
 */
async function world(
  pulls: Record<number, Remote>,
  requiredCiChecks?: readonly string[],
  tickMs = 0,
  autoSelfReview = false,
) {
  setSystemTime(new Date(START));
  const settings = {
    id: "repo-1",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    listed: true,
    autoSelfReview,
    githubHost: "github.com",
    policyDigest: gjcReviewPolicyDigest(),
    requirePassedCi: true,
    ...(requiredCiChecks === undefined ? {} : { requiredCiChecks }),
  };
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const reviewConfigId = policyReviewConfigId(settings, "github.com");
  repositories.upsertRepository({ ...settings, reviewConfigId });
  const comments: { id: number; number: number; body: string }[] = [];
  const writes: string[] = [];
  /** Reads that asked GitHub for a head's checks, per pull request. */
  const checksReads = new Map<number, number>();
  /** Runs once, when the listing of open pull requests has next been answered. */
  let afterListing: (() => void) | undefined;
  let nextChecksRead: { number: number; run: () => void } | undefined;
  const unexpected: string[] = [];
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  /** GitHub answers no read; comments can still be listed and written. */
  let outage = false;
  const runner: CommandRunner = async ({ command, args, stdin }) => {
    if (command !== "gh") throw new Error(`unexpected command ${command}`);
    if (tickMs > 0) setSystemTime(new Date(Date.now() + tickMs));
    const path = args[1] ?? "";
    if (args[0] === "api" && path === "user") return ok({ id: 101, login: "reviewer" });
    if (outage && !/^repos\/acme\/widget\/issues\/(?:\d+\/comments|comments\/\d+)/.test(path))
      return { exitCode: 1, stdout: "", stderr: "gh: HTTP 502: Bad Gateway (fixture)" };
    if (args[0] === "api" && path.startsWith("repos/acme/widget/pulls?state=open")) {
      const listed = ok(
        Object.entries(pulls).map(([number, pull]) => ({
          number: Number(number),
          user: { login: pull.author ?? "contributor" },
          head: { sha: pull.head },
          base: { sha: pull.listedBase ?? pull.base ?? BASE },
          requested_reviewers: pull.requested === false ? [] : [{ login: "reviewer" }],
          draft: false,
          updated_at: "2026-12-01T00:00:00Z",
        })),
      );
      const then = afterListing;
      afterListing = undefined;
      then?.();
      return listed;
    }
    if (args[0] === "pr" && path === "view") {
      const number = Number(args[2]);
      const pull = pulls[number]!;
      return ok({
        number,
        author: { login: pull.author ?? "contributor" },
        reviewRequests: pull.requested === false ? [] : [{ __typename: "User", login: "reviewer" }],
        headRefOid: pull.head,
        baseRefOid: pull.base ?? BASE,
        baseRefName: "main",
        title: `PR ${number}`,
        body: "Body",
        state: pull.closed === true ? "CLOSED" : "OPEN",
        isDraft: pull.draft === true,
        mergeable: pull.mergeable,
      });
    }
    if (args[0] === "pr" && path === "list") return ok([]);
    if (args[0] === "api" && path === "graphql") {
      const number = Number(args.find((arg) => arg.startsWith("number="))?.slice("number=".length));
      const pull = pulls[number];
      if (pull === undefined) {
        unexpected.push(args.join(" ").slice(0, 200));
        return { exitCode: 1, stdout: "", stderr: "unexpected graphql" };
      }
      checksReads.set(number, (checksReads.get(number) ?? 0) + 1);
      if (nextChecksRead?.number === number) {
        const { run } = nextChecksRead;
        nextChecksRead = undefined;
        run();
      }
      if (pull.failChecks === true) return { exitCode: 1, stdout: "", stderr: "gh: HTTP 502: Bad Gateway (fixture)" };
      return ok({
        data: {
          repository: {
            pullRequest: {
              headRefOid: pull.head,
              baseRefOid: pull.base ?? BASE,
              commits: {
                nodes: [
                  {
                    commit: {
                      id: `commit-${number}`,
                      oid: pull.head,
                      checkSuites: { nodes: [] },
                      statusCheckRollup:
                        pull.rollup === null
                          ? null
                          : {
                              state: pull.rollup.state,
                              contexts: {
                                pageInfo: { hasNextPage: false, endCursor: null },
                                nodes: pull.rollup.contexts,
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
    const checkRunRead = path.match(/^repos\/acme\/widget\/check-runs\/(\d+)$/);
    if (args[0] === "api" && checkRunRead) {
      const id = Number(checkRunRead[1]);
      const pull = Object.values(pulls).find(({ rollup }) =>
        (rollup?.contexts ?? []).some((context) => context.databaseId === id),
      );
      if (pull === undefined) {
        unexpected.push(args.join(" ").slice(0, 200));
        return { exitCode: 1, stdout: "", stderr: "unexpected check run" };
      }
      return ok({
        id,
        head_sha: pull.head,
        output: {
          title: pull.needsHuman?.includes(id) ? "needs-human: the runner is out of disk space" : "Tests failed",
          summary: null,
          text: null,
          annotations_count: 0,
        },
      });
    }
    if (args[0] === "api" && /^repos\/acme\/widget\/pulls\/\d+\/reviews/.test(path)) return ok([[]]);
    const timeline = path.match(/^repos\/acme\/widget\/issues\/(\d+)\/timeline/);
    if (args[0] === "api" && timeline)
      return ok([
        [
          {
            event: "review_requested",
            actor: { login: "maintainer" },
            requested_reviewer: { login: "reviewer" },
            created_at: pulls[Number(timeline[1])]?.requestedAt ?? "2026-12-01T00:00:00Z",
          },
        ],
      ]);
    const post = path.match(/^repos\/acme\/widget\/issues\/(\d+)\/comments$/);
    if (args[0] === "api" && post && args[3] === "POST") {
      const id = 3_000_000_001 + comments.length;
      const body = (JSON.parse(String(stdin)) as { body: string }).body;
      comments.push({ id, number: Number(post[1]), body });
      writes.push(`post #${post[1]}`);
      return ok({ id });
    }
    const patch = path.match(/^repos\/acme\/widget\/issues\/comments\/(\d+)$/);
    if (args[0] === "api" && patch && args[3] === "PATCH") {
      const comment = comments.find((candidate) => candidate.id === Number(patch[1]))!;
      comment.body = (JSON.parse(String(stdin)) as { body: string }).body;
      writes.push(`patch #${comment.number}`);
      return ok({});
    }
    const list = path.match(/^repos\/acme\/widget\/issues\/(\d+)\/comments\?/);
    if (args[0] === "api" && list)
      return ok([
        comments
          .filter((comment) => comment.number === Number(list[1]))
          .map((comment) => ({ id: comment.id, body: comment.body, user: { login: "reviewer", id: 101 } })),
      ]);
    unexpected.push(args.join(" ").slice(0, 200));
    return { exitCode: 1, stdout: "", stderr: `unexpected gh command: ${args.join(" ").slice(0, 120)}` };
  };
  const diagnostics: string[] = [];
  const moves: unknown[] = [];
  /** A daemon process on the database: its runtime, and its startup pass. */
  const start = async () => {
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway: createGhGateway({ kind: "github_user", token: "token" }, runner) },
    });
    const started = startDaemonLifecycle(
      repositories,
      {
        ...runtime,
        reconciliationIntervalMs: 120_000,
        diagnose: (event) => {
          const { component, error } = event;
          if (event.reason === "expected_head_mismatch")
            moves.push([
              event.operation,
              event.repositoryId,
              event.pullRequestNumber,
              event.expectedHeadPrefix,
              event.observedHeadPrefix,
            ]);
          diagnostics.push(`${component}: ${error instanceof Error ? error.message : String(error)}`);
        },
      },
      createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
    );
    await started.startupReady;
    return started;
  };
  let lifecycle = await start();
  return {
    outage: (on: boolean) => {
      outage = on;
    },
    /** The operator switches the repository off, or on again. */
    switchRepository: (on: boolean) => repositories.upsertRepository({ ...settings, reviewConfigId, enabled: on }),
    /** The daemon stops, and a new one starts on the same database at `time`. */
    restart: async (time: string) => {
      await lifecycle();
      setSystemTime(new Date(`2026-12-06T${time}.000Z`));
      lifecycle = await start();
    },
    comments,
    writes,
    checksReads: (numbers: readonly number[]) => numbers.map((number) => checksReads.get(number) ?? 0),
    /** What happens on GitHub between the next listing of open pull requests and the reads that follow it. */
    afterListing: (change: () => void) => {
      afterListing = change;
    },
    beforeChecks: (number: number, run: () => void) => {
      nextChecksRead = { number, run };
    },
    /** The open review requests, as `#number head`. */
    requests: () =>
      repositories
        .listOpenReviewRequests(settings.id)
        .map((request) => `#${request.pullRequestNumber} ${request.headSha.slice(0, 2)}`)
        .sort(),
    /** The repository's discovery reads that last failed. */
    failedReads: () =>
      database.sqlite
        .query<{ component: string }, []>(
          "SELECT component FROM discovery_health WHERE last_error_kind IS NOT NULL ORDER BY component",
        )
        .all()
        .map(({ component }) => component),
    unexpected,
    diagnostics,
    moves,
    /** A review of the head asked for by hand: it is queued whatever CI says. */
    queueManualReview: (number: number) =>
      repositories.recordCiAndEnqueue(
        settings.id,
        number,
        pulls[number]!.head,
        "PENDING",
        undefined,
        {
          baseSha: BASE,
          reviewConfigId,
          policyDigest: settings.policyDigest,
          observedDescriptionDigest: "d".repeat(64),
          projectionDigest: "e".repeat(64),
        },
        false,
        false,
        0,
        undefined,
        undefined,
        "manual",
      ),
    /** The next periodic pass, at `time` of the fixture's day. */
    pass: async (time: string) => {
      setSystemTime(new Date(`2026-12-06T${time}.000Z`));
      await lifecycle.refresh();
    },
    /** The pull request's stored CI states, oldest first, as `STATUS/running`. */
    ciStates: (number: number) =>
      database.sqlite
        .query<{ status: string; running: number }, [number]>(
          "SELECT status, running FROM ci_snapshots WHERE pull_request_number = ? ORDER BY rowid",
        )
        .all(number)
        .map(({ status, running }) => `${status}/${running}`),
    display: (number: number) =>
      database.sqlite
        .query<{ mergeability: string | null; no_checks: number }, [number]>(
          "SELECT mergeability, no_checks FROM pull_request_mergeability_display_v1 WHERE pull_request_number = ?",
        )
        .get(number),
    displaySettlement: (number: number) =>
      database.sqlite
        .query<
          {
            base_sha: string | null;
            mergeability: string | null;
            mergeable: number;
            no_checks: number;
            observed_at: string | null;
            expires_at: string | null;
            display_cursor: string;
            commit_order: number;
          },
          [number]
        >(`SELECT base_sha, mergeability, mergeable, no_checks, observed_at, expires_at, display_cursor, commit_order
          FROM pull_request_mergeability_display_v1 WHERE pull_request_number = ?`)
        .get(number),
    card: (number: number) =>
      repositories.dashboardStatus().cards.find((candidate) => candidate.pullRequestNumber === number)?.kind,
    /** Whether the pull request's card is a review job's; otherwise it is the request's. */
    cardIsReview: (number: number) =>
      "jobId" in
      (repositories.dashboardStatus().cards.find((candidate) => candidate.pullRequestNumber === number) ?? {}),
    notices: () =>
      database.sqlite
        .query<{ pull_request_number: number; kind: string; state: string }, []>(
          "SELECT pull_request_number, kind, state FROM pull_request_notices_v1 ORDER BY rowid",
        )
        .all()
        .map(({ pull_request_number, kind, state }) => `#${pull_request_number} ${kind} ${state}`),
    jobs: () =>
      database.sqlite
        .query<{ state: string; request_authority: string }, []>(
          "SELECT state, request_authority FROM review_jobs ORDER BY rowid",
        )
        .all()
        .map(({ state, request_authority }) => `${request_authority} ${state}`),
    close: async () => {
      await lifecycle();
      database.close();
    },
  };
}

test("a conflicting head GitHub reports no check at all for gets the comment", async () => {
  const w = await world({ 7: { head: head("a"), mergeable: "CONFLICTING", rollup: null } });
  try {
    expect(w.ciStates(7)).toEqual(["PENDING/0"]);
    expect(w.display(7)).toEqual({ mergeability: "CONFLICTING", no_checks: 1 });
    expect(w.writes).toEqual(["post #7"]);
    expect(w.comments[0]!.body).toContain(
      "GitHub runs no pull request workflows while it does, so CI and the requested review wait.",
    );
    await w.pass("05:48:30");
    await w.pass("05:50:30");
    expect(w.writes).toEqual(["post #7"]);
    expect(w.notices()).toEqual(["#7 merge_conflict ACTIVE"]);
    expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
  } finally {
    await w.close();
  }
});

test("a conflicting head that carries a check gets no conflict comment, although its CI state reads as for no checks", async () => {
  const cases: readonly [string, readonly string[] | undefined, Rollup, readonly number[], readonly string[]][] = [
    [
      "its only run was cancelled",
      undefined,
      { state: "FAILURE", contexts: [checkRun("build", "COMPLETED", "CANCELLED", 11)] },
      [],
      ["FAILED/0", "FAILED/0"],
    ],
    // A commit status is a check of the head as much as a check run is.
    [
      "an external status passed and a required check is not among the head's",
      ["build"],
      { state: "SUCCESS", contexts: [statusContext("ci/external", "SUCCESS")] },
      [],
      ["PENDING/0", "PENDING/0"],
    ],
    [
      "every run passed and a required check is not among them",
      ["build"],
      {
        state: "SUCCESS",
        contexts: [checkRun("lint", "COMPLETED", "SUCCESS", 21), checkRun("unit", "COMPLETED", "SUCCESS", 22)],
      },
      [],
      ["PENDING/0", "PENDING/0"],
    ],
    [
      "the required check ran twice",
      ["build"],
      {
        state: "SUCCESS",
        contexts: [checkRun("build", "COMPLETED", "SUCCESS", 31), checkRun("build", "COMPLETED", "SUCCESS", 32)],
      },
      [],
      ["PENDING/0", "PENDING/0"],
    ],
    // A failed check that needs a human blocks instead of filtering into a pass.
    [
      "its only run failed and needs a human",
      undefined,
      { state: "FAILURE", contexts: [checkRun("build", "COMPLETED", "FAILURE", 41)] },
      [41],
      ["FAILED/0", "FAILED/0"],
    ],
    [
      "a completed non-gating check on a pending rollup",
      undefined,
      { state: "PENDING", contexts: [checkRun("build", "COMPLETED", "SKIPPED", 51)] },
      [],
      ["PENDING/0", "PENDING/0"],
    ],
  ];
  for (const [label, required, rollup, needsHuman, expectedCiStates] of cases) {
    const w = await world({ 7: { head: head("a"), mergeable: "CONFLICTING", rollup, needsHuman } }, required);
    try {
      await w.pass("05:48:30");
      expect({
        label,
        ciStates: w.ciStates(7),
        display: w.display(7),
        card: w.card(7),
        writes: w.writes,
        notices: w.notices(),
        unexpected: w.unexpected,
        diagnostics: w.diagnostics,
      }).toEqual({
        label,
        ciStates: [...expectedCiStates],
        display: { mergeability: "CONFLICTING", no_checks: 0 },
        card: "CONFLICTING",
        writes: [],
        notices: [],
        unexpected: [],
        diagnostics: [],
      });
    } finally {
      await w.close();
    }
  }
});

test("a conflicting head with a status that is expected and not reported yet gets no conflict comment", async () => {
  const w = await world({
    7: {
      head: head("a"),
      mergeable: "CONFLICTING",
      rollup: { state: "EXPECTED", contexts: [statusContext("build", "EXPECTED")] },
    },
  });
  try {
    await w.pass("05:48:30");
    // GitHub lists the status, so it counts as a check that has not finished.
    expect(w.ciStates(7)).toEqual(["PENDING/1", "PENDING/1"]);
    expect(w.display(7)?.no_checks ?? 0).toBe(0);
    expect(w.writes).toEqual([]);
    expect(w.notices()).toEqual([]);
    expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
  } finally {
    await w.close();
  }
});

test("a conflict found by a read of the pull request alone is not paired with an older read of the head's checks", async () => {
  // More waiting heads than a pass between two full ones reads the checks of.
  const numbers = [1, 2, 3, 4, 5, 6];
  const pulls: Record<number, Remote> = {};
  for (const number of numbers) pulls[number] = { head: head(String(number)), mergeable: "MERGEABLE", rollup: null };
  const w = await world(pulls);
  try {
    // Startup reads every head's checks: none has one yet.
    expect(w.checksReads(numbers)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(w.ciStates(6)).toEqual(["PENDING/0"]);

    // The workflows of #6 run and fail, and a push to the base makes it conflict.
    pulls[6]!.rollup = { state: "FAILURE", contexts: [checkRun("CI", "COMPLETED", "FAILURE", 62)] };
    pulls[6]!.mergeable = "CONFLICTING";
    // This pass reads the checks of four other heads, and the pull request of #6 alone.
    await w.pass("05:48:30");
    expect(w.checksReads(numbers)).toEqual([2, 2, 2, 2, 1, 1]);
    expect(w.ciStates(6)).toEqual(["PENDING/0"]);
    expect(w.display(6)).toEqual({ mergeability: "CONFLICTING", no_checks: 0 });
    expect(w.card(6)).toBe("CONFLICTING");
    expect(w.writes).toEqual([]);

    // The next one reads the checks of #6: the CI-failed comment, and no other.
    await w.pass("05:50:30");
    expect(w.ciStates(6)).toEqual(["PENDING/0", "FAILED/0"]);
    expect(w.writes).toEqual(["post #6"]);
    expect(w.comments[0]!.body).toContain("**CI failed on this pull request.**");
    expect(w.notices()).toEqual(["#6 ci_failed ACTIVE"]);
    expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
  } finally {
    await w.close();
  }
});

test("a queued review whose reviewer is asked again while every read of the checks fails gets no conflict comment", async () => {
  const pulls: Record<number, Remote> = {
    7: {
      head: head("a"),
      mergeable: "MERGEABLE",
      rollup: { state: "SUCCESS", contexts: [checkRun("CI", "COMPLETED", "SUCCESS", 71)] },
    },
  };
  const w = await world(pulls);
  try {
    // CI passed and the review is queued.
    expect(w.ciStates(7)).toEqual(["PASSED/0"]);
    expect(w.jobs()).toEqual(["assignment QUEUED"]);

    // The reviewer is asked again, the pull request conflicts, and from now on the read that
    // asks for the head's checks fails.
    pulls[7]!.requestedAt = "2026-12-06T05:47:00Z";
    pulls[7]!.mergeable = "CONFLICTING";
    pulls[7]!.failChecks = true;
    for (const time of ["05:48:30", "05:50:30", "05:52:30", "05:54:30", "05:56:30"]) await w.pass(time);
    // The stored CI state is `PENDING` with nothing running now, and no read found that.
    expect(w.ciStates(7).at(-1)).toBe("PENDING/0");
    expect(w.display(7)).toEqual({ mergeability: "CONFLICTING", no_checks: 0 });
    expect(w.card(7)).toBe("CONFLICTING");
    expect(w.writes).toEqual([]);
    expect(w.notices()).toEqual([]);
    expect(w.unexpected).toEqual([]);
    expect([...new Set(w.diagnostics)]).toEqual([
      "reconciliation: Repository repo-1: gh failed (1): gh: HTTP 502: Bad Gateway (fixture)",
    ]);
  } finally {
    await w.close();
  }
});

test("a head a review asked for by hand is queued for gets no conflict comment, also once the reviewer is asked again", async () => {
  for (const askedAgain of [false, true]) {
    const pulls: Record<number, Remote> = { 7: { head: head("a"), mergeable: "MERGEABLE", rollup: null } };
    const w = await world(pulls);
    try {
      expect(w.ciStates(7)).toEqual(["PENDING/0"]);
      w.queueManualReview(7);
      expect(w.jobs()).toEqual(["manual QUEUED"]);
      if (askedAgain) pulls[7]!.requestedAt = "2026-12-06T05:47:00Z";
      // The head has no check and now conflicts: the review asked for by hand runs all the same.
      pulls[7]!.mergeable = "CONFLICTING";
      // Past the next full pass, which is the one that stores that the reviewer was asked again.
      for (const time of ["05:48:30", "05:50:30", "05:52:30", "05:54:30", "05:56:30", "05:58:30"]) await w.pass(time);
      // Asked again, the tag is on the request's card; otherwise on the queued review's.
      expect({ askedAgain, card: w.card(7), review: w.cardIsReview(7), jobs: w.jobs() }).toEqual({
        askedAgain,
        card: "CONFLICTING",
        review: !askedAgain,
        jobs: ["manual QUEUED"],
      });
      expect(w.display(7)).toEqual({ mergeability: "CONFLICTING", no_checks: 1 });
      expect({ askedAgain, writes: w.writes, notices: w.notices() }).toEqual({ askedAgain, writes: [], notices: [] });
      expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
    } finally {
      await w.close();
    }
  }
});

test("with more waiting heads than a pass reads, three comments a pass are written from reads of that pass, and the reads for them stop when none waits", async () => {
  const numbers = Array.from({ length: 24 }, (_, index) => index + 1);
  const pulls: Record<number, Remote> = {};
  for (const number of numbers) pulls[number] = { head: headOf(number), mergeable: "CONFLICTING", rollup: null };
  // Time passes within a pass here: every call to GitHub takes 50 ms.
  const w = await world(pulls, undefined, 50);
  try {
    const posted = () => w.writes.map((write) => Number(write.slice("post #".length)));
    // Startup reads every head's checks: twenty-four comments are due, three are written.
    expect(numbers.map((number) => w.display(number)?.no_checks)).toEqual(numbers.map(() => 1));
    expect(posted()).toEqual([1, 2, 3]);

    // While their comments wait, the conflict of #23 is resolved and a check starts on #24.
    pulls[23]!.mergeable = "MERGEABLE";
    pulls[24]!.rollup = { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, 241)] };

    const reads: number[] = [];
    const written: number[] = [];
    let minute = 48;
    for (let pass = 0; pass < 14; pass += 1) {
      const readsBefore = w.checksReads(numbers);
      const writesBefore = w.writes.length;
      await w.pass(
        `${String(5 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:30`,
      );
      minute += 2;
      const readsAfter = w.checksReads(numbers);
      const readThisPass = numbers.filter((_, index) => readsAfter[index]! > readsBefore[index]!);
      // No pass reads a head's checks twice, and none writes about a head it did not read,
      // although the rows an earlier pass left for the others are still current and marked.
      expect(numbers.filter((_, index) => readsAfter[index]! > readsBefore[index]! + 1)).toEqual([]);
      for (const number of posted().slice(writesBefore)) expect(readThisPass).toContain(number);
      reads.push(readThisPass.length);
      written.push(w.writes.length - writesBefore);
    }
    // A pass between two full ones reads four heads by itself. While comments wait, it also
    // reads the heads of the three it can write, so the twenty-fourth head does not wait for
    // the full passes. Once none waits, the reads are the four again.
    expect({ reads, written }).toEqual({
      reads: [6, 7, 7, 24, 7, 7, 5, 24, 4, 4, 4, 24, 4, 4],
      written: [3, 3, 3, 3, 3, 3, 1, 0, 0, 0, 0, 0, 0, 0],
    });
    // Every head that still conflicts without checks has its one comment; the two that
    // changed while they waited have none.
    expect(w.writes.every((write) => write.startsWith("post #"))).toBeTrue();
    expect(posted().sort((left, right) => left - right)).toEqual(numbers.slice(0, 22));
    expect(w.comments.map(({ number }) => number).sort((left, right) => left - right)).toEqual(numbers.slice(0, 22));
    expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
  } finally {
    await w.close();
  }
});

test("after a restart, a conflict the earlier process read is written about only once this process has read it", async () => {
  const numbers = Array.from({ length: 12 }, (_, index) => index + 1);
  const pulls: Record<number, Remote> = {};
  for (const number of numbers) pulls[number] = { head: headOf(number), mergeable: "CONFLICTING", rollup: null };
  const w = await world(pulls, undefined, 50);
  try {
    const posted = () => w.writes.map((write) => Number(write.slice("post #".length)));
    expect(posted()).toEqual([1, 2, 3]);

    // The daemon restarts a minute later, and GitHub answers none of its reads.
    w.outage(true);
    await w.restart("05:47:30");
    expect(w.checksReads(numbers)).toEqual(numbers.map(() => 1));
    // Its failed reads say nothing about the conflicts: every conflict the earlier process read
    // stays on the card. The ten those reads settled no longer say their heads have no checks,
    // as when the reads cleared them. The rows of the other two are as the earlier process left
    // them, still marked. Nothing is written from any of them.
    expect(numbers.filter((number) => w.display(number)?.mergeability === "CONFLICTING")).toEqual(numbers);
    expect(numbers.filter((number) => w.display(number)?.no_checks === 1)).toEqual([11, 12]);
    expect(w.display(12)).toEqual({ mergeability: "CONFLICTING", no_checks: 1 });
    expect(posted()).toEqual([1, 2, 3]);

    // GitHub answers again. Every comment still owed is posted in a pass that read its head's checks.
    w.outage(false);
    let minute = 49;
    for (let pass = 0; pass < 12; pass += 1) {
      const readsBefore = w.checksReads(numbers);
      const writesBefore = w.writes.length;
      await w.pass(`05:${String(minute).padStart(2, "0")}:30`);
      minute += 2;
      const readThisPass = numbers.filter((_, index) => w.checksReads(numbers)[index]! > readsBefore[index]!);
      for (const number of posted().slice(writesBefore)) expect(readThisPass).toContain(number);
    }
    expect(w.writes.every((write) => write.startsWith("post #"))).toBeTrue();
    expect(posted().sort((left, right) => left - right)).toEqual(numbers);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("comments the write budget kept back are read again and written by the next passes", async () => {
  const numbers = [1, 2, 3, 4, 5, 6, 7];
  const pulls: Record<number, Remote> = {};
  for (const number of numbers) pulls[number] = { head: head(String(number)), mergeable: "CONFLICTING", rollup: null };
  const w = await world(pulls);
  try {
    // Startup reads every head's checks and finds the conflict with none: seven are due, three are written.
    expect(numbers.map((number) => w.display(number)?.no_checks)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);

    // The next pass reads the checks of the four heads read longest ago, and of the three whose
    // comments it can write. The seventh is read alone: its conflict is stored again without
    // the mark, so its comment is not due, and the notice kept for it is closed.
    await w.pass("05:48:30");
    expect(w.checksReads(numbers)).toEqual([2, 2, 2, 2, 2, 2, 1]);
    expect(numbers.map((number) => w.display(number)?.no_checks)).toEqual([1, 1, 1, 1, 1, 1, 0]);
    expect(w.writes).toEqual(["post #1", "post #2", "post #3", "post #4", "post #5", "post #6"]);
    expect(w.notices().slice(6)).toEqual(["#7 merge_conflict ABANDONED"]);

    // The pass after it comes to the seventh by itself, and nothing waits any more.
    await w.pass("05:50:30");
    expect(w.checksReads(numbers)).toEqual([3, 3, 3, 2, 2, 2, 2]);
    expect(w.writes.slice(6)).toEqual(["post #7"]);

    // Later passes keep moving the mark and never touch a comment: one for each pull request.
    // They read four heads each, and the full pass every head once.
    const reads: number[] = [];
    for (const time of ["05:52:30", "05:54:30", "05:56:30", "05:58:30"]) {
      const before = w.checksReads(numbers);
      await w.pass(time);
      reads.push(w.checksReads(numbers).reduce((sum, count, index) => sum + count - before[index]!, 0));
    }
    expect(reads).toEqual([4, 7, 4, 4]);
    expect(w.writes).toHaveLength(7);
    expect(w.comments.map(({ number }) => number)).toEqual(numbers);
    expect(w.notices().filter((notice) => notice.endsWith("ACTIVE"))).toEqual(
      numbers.map((number) => `#${number} merge_conflict ACTIVE`),
    );
    expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
  } finally {
    await w.close();
  }
});

const NEXT_BASE = "c".repeat(40);
const failed = (id: number): Rollup => ({ state: "FAILURE", contexts: [checkRun("CI", "COMPLETED", "FAILURE", id)] });
const passed = (id: number): Rollup => ({ state: "SUCCESS", contexts: [checkRun("CI", "COMPLETED", "SUCCESS", id)] });
/** The time of the nth pass after startup. Every fourth one reads every listed pull request. */
const passAt = (n: number) => new Date(Date.parse(START) + n * 120_000).toISOString().slice(11, 19);

test("conflicts that age in a CI batch settle the display without writing a notice until a fresh read", async () => {
  const numbers = [1, 2, 3, 4, 5];
  const pulls: Record<number, Remote> = {};
  for (const number of numbers) pulls[number] = { head: headOf(number), mergeable: "CONFLICTING", rollup: null };
  const w = await world(pulls);
  try {
    expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);
    const originalBody = w.comments[0]!.body;
    const sameBase = w.displaySettlement(4)!;
    const oldBase = w.displaySettlement(1)!;
    expect(sameBase).toMatchObject({ base_sha: BASE, mergeability: "CONFLICTING", no_checks: 1 });
    expect(oldBase).toMatchObject({ base_sha: BASE, mergeability: "CONFLICTING", no_checks: 1 });

    // The unchanged listing leaves #1 for the CI batch. #5 was waiting for a notice too,
    // so its check read follows all four entries that the regular window selected.
    pulls[1]!.base = NEXT_BASE;
    pulls[1]!.listedBase = BASE;
    pulls[5]!.mergeable = "MERGEABLE";
    let readsAtDelay: number[] | undefined;
    w.beforeChecks(5, () => {
      readsAtDelay = w.checksReads(numbers);
      setSystemTime(Date.now() + WAITING_MERGEABILITY_MAX_AGE_MS);
    });
    await w.pass(passAt(1));
    expect(readsAtDelay).toEqual([2, 2, 2, 2, 2]);
    expect(w.checksReads(numbers)).toEqual([2, 2, 2, 2, 2]);

    expect(w.displaySettlement(4)).toMatchObject({
      base_sha: BASE,
      mergeability: "CONFLICTING",
      observed_at: sameBase.observed_at,
      expires_at: sameBase.expires_at,
      no_checks: 0,
    });
    expect(w.displaySettlement(4)?.display_cursor).not.toBe(sameBase.display_cursor);
    expect(w.displaySettlement(4)!.commit_order).toBeGreaterThan(sameBase.commit_order);
    expect(w.card(4)).toBe("CONFLICTING");
    expect(w.displaySettlement(1)).toMatchObject({
      base_sha: null,
      mergeability: null,
      mergeable: 0,
      observed_at: new Date(`2026-12-06T${passAt(2)}.000Z`).toISOString(),
      no_checks: 0,
    });
    expect(w.displaySettlement(1)?.display_cursor).not.toBe(oldBase.display_cursor);
    expect(w.card(1)).toBe("REQUESTED_AWAITING_CI");
    expect(w.writes.slice(3)).toEqual([]);
    expect(w.comments[0]?.body).toBe(originalBody);

    pulls[1]!.listedBase = NEXT_BASE;
    await w.pass(passAt(3));
    expect(w.writes.slice(3)).toEqual(["patch #1", "post #4"]);
    expect(w.comments[0]!.body).toContain("- Base: `ccccccc`");
    expect(w.comments[0]!.body).not.toContain("**Fixed.**");
    expect(w.displaySettlement(4)).toMatchObject({ base_sha: BASE, mergeability: "CONFLICTING", no_checks: 1 });
    expect({ unexpected: w.unexpected, diagnostics: w.diagnostics }).toEqual({ unexpected: [], diagnostics: [] });
  } finally {
    await w.close();
  }
});

// A change on GitHub between a pass's listing of open pull requests and its reads of them: the request is
// not known to be gone, so it and the comments that hang on it stay, for both kinds of notice.
test("a base that changes between a pass's listing and its reads takes no request away, and the next pass gives each comment its usual edit", async () => {
  const pulls: Record<number, Remote> = {
    1: { head: head("1"), mergeable: "CONFLICTING", rollup: null },
    2: { head: head("2"), mergeable: "CONFLICTING", rollup: null },
    3: { head: head("3"), mergeable: "MERGEABLE", rollup: failed(31) },
    4: { head: head("4"), mergeable: "MERGEABLE", rollup: failed(41) },
    5: {
      head: head("5"),
      mergeable: "MERGEABLE",
      rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, 51)] },
    },
  };
  const w = await world(pulls);
  try {
    for (const n of [1, 2, 3]) await w.pass(passAt(n));
    expect(w.writes).toEqual(["post #1", "post #2", "post #3", "post #4"]);
    const posted = w.comments.map(({ body }) => body);
    // Every pull request is listed against the first base and read against the next.
    w.afterListing(() => {
      for (const pull of Object.values(pulls)) pull.base = NEXT_BASE;
      pulls[5]!.rollup = passed(51);
    });
    await w.pass(passAt(4));
    expect(w.requests()).toEqual(["#1 11", "#2 22", "#3 33", "#4 44", "#5 55"]);
    expect(w.notices()).toEqual([
      "#1 merge_conflict ACTIVE",
      "#2 merge_conflict ACTIVE",
      "#3 ci_failed ACTIVE",
      "#4 ci_failed ACTIVE",
    ]);
    // The CI the pass read is applied all the same: the review whose CI passed meanwhile is queued.
    expect(w.jobs()).toEqual(["assignment QUEUED"]);
    expect(w.failedReads()).toEqual([]);
    // The comments wait for a pass that has decided the request: the next one writes each conflict's new base.
    expect(w.writes.slice(4)).toEqual([]);
    await w.pass(passAt(5));
    expect(w.writes.slice(4)).toEqual(["patch #1", "patch #2"]);
    pulls[3]!.rollup = passed(31);
    for (const n of [6, 7, 8]) await w.pass(passAt(n));
    expect(w.writes.slice(6)).toEqual(["patch #3"]);
    expect(w.comments.map(({ number }) => number)).toEqual([1, 2, 3, 4]);
    for (const comment of w.comments.slice(0, 2)) {
      expect(comment.body).toContain("- <del>Base: `bbbbbbb`</del>");
      expect(comment.body).toContain("- Base: `ccccccc`");
      expect(comment.body.match(/Base: `/g)).toHaveLength(2);
    }
    expect(w.comments[2]!.body).toContain("**Fixed.** CI passed on `3333333`");
    expect(w.comments[3]!.body).toBe(posted[3]!);
    expect(w.notices()).toEqual([
      "#1 merge_conflict ACTIVE",
      "#2 merge_conflict ACTIVE",
      "#3 ci_failed RESOLVED",
      "#4 ci_failed ACTIVE",
    ]);
    expect(w.diagnostics).toEqual([]);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("a push between a pass's listing and its reads keeps the request for that pass, and the next pass edits the same comment", async () => {
  const pulls: Record<number, Remote> = {
    1: { head: head("1"), mergeable: "MERGEABLE", rollup: failed(11) },
    2: { head: head("2"), mergeable: "CONFLICTING", rollup: null },
    3: { head: head("3"), mergeable: "MERGEABLE", rollup: failed(31) },
    4: {
      head: head("4"),
      mergeable: "MERGEABLE",
      rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, 41)] },
    },
  };
  const w = await world(pulls);
  try {
    for (const n of [1, 2, 3]) await w.pass(passAt(n));
    expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);
    // Listed at the heads commented on; read at new ones: CI passes on one, one still conflicts, one still fails.
    // The fourth pull request stays where it is, and its CI passes.
    expect(w.diagnostics).toEqual([]);
    w.afterListing(() => {
      pulls[1] = { head: head("a"), mergeable: "MERGEABLE", rollup: passed(12) };
      pulls[2] = { head: head("d"), mergeable: "CONFLICTING", rollup: null };
      pulls[3] = { head: head("e"), mergeable: "MERGEABLE", rollup: failed(32) };
      pulls[4]!.rollup = passed(41);
    });
    await w.pass(passAt(4));
    expect(w.requests()).toEqual(["#1 11", "#2 22", "#3 33", "#4 44"]);
    expect(w.notices()).toEqual(["#1 ci_failed ACTIVE", "#2 merge_conflict ACTIVE", "#3 ci_failed ACTIVE"]);
    expect(w.writes.slice(3)).toEqual([]);
    expect(w.failedReads()).toEqual([]);
    // A pull request that did not move is decided as in any pass.
    expect(w.jobs()).toEqual(["assignment QUEUED"]);
    await w.pass(passAt(5));
    expect(w.requests()).toEqual(["#1 aa", "#2 dd", "#3 ee", "#4 44"]);
    expect(w.writes.slice(3)).toEqual(["patch #1", "patch #2", "patch #3"]);
    expect(w.jobs()).toEqual(["assignment QUEUED", "assignment QUEUED"]);
    for (const n of [6, 7, 8]) await w.pass(passAt(n));
    expect(w.writes).toHaveLength(6);
    expect(w.comments.map(({ number }) => number)).toEqual([1, 2, 3]);
    expect(w.comments[0]!.body).toContain("**Fixed.** CI passed on `aaaaaaa`");
    expect(w.comments[1]!.body).toContain("- <del>Head: `2222222`</del>");
    expect(w.comments[1]!.body).toContain("- Head: `ddddddd`");
    expect(w.comments[2]!.body).toContain("- <del>Head: `3333333`</del>");
    expect(w.comments[2]!.body).toContain("- Head: `eeeeeee`");
    expect(w.notices()).toEqual(["#1 ci_failed RESOLVED", "#2 merge_conflict ACTIVE", "#3 ci_failed ACTIVE"]);
    expect(w.moves).toEqual(
      (
        [
          [1, "a"],
          [2, "d"],
          [3, "e"],
        ] as const
      ).map(([pr, sha]) => ["refresh", "repo-1", pr, head(String(pr)).slice(0, 12), head(sha).slice(0, 12)]),
    );
    expect(w.diagnostics).toEqual(
      Array(3).fill("reconciliation: Pull request head does not match the expected exact SHA"),
    );
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("the reviewing account's own pull requests keep their requests and comments through a base that changes after the listing too", async () => {
  const pulls: Record<number, Remote> = {
    1: { head: head("1"), author: "reviewer", requested: false, mergeable: "CONFLICTING", rollup: null },
    2: { head: head("2"), author: "reviewer", requested: false, mergeable: "MERGEABLE", rollup: failed(21) },
  };
  const w = await world(pulls, undefined, 0, true);
  try {
    for (const n of [1, 2, 3]) await w.pass(passAt(n));
    expect(w.writes).toEqual(["post #1", "post #2"]);
    w.afterListing(() => {
      for (const pull of Object.values(pulls)) pull.base = NEXT_BASE;
    });
    await w.pass(passAt(4));
    expect(w.requests()).toEqual(["#1 11", "#2 22"]);
    expect(w.notices()).toEqual(["#1 merge_conflict ACTIVE", "#2 ci_failed ACTIVE"]);
    expect(w.writes.slice(2)).toEqual([]);
    expect(w.failedReads()).toEqual([]);
    await w.pass(passAt(5));
    expect(w.writes.slice(2)).toEqual(["patch #1"]);
    pulls[2]!.rollup = passed(21);
    for (const n of [6, 7, 8]) await w.pass(passAt(n));
    expect(w.writes.slice(3)).toEqual(["patch #2"]);
    expect(w.jobs()).toEqual(["auto_self QUEUED"]);
    expect(w.comments.map(({ number }) => number)).toEqual([1, 2]);
    expect(w.comments[0]!.body.match(/Base: `/g)).toHaveLength(2);
    expect(w.comments[1]!.body).toContain("**Fixed.** CI passed on `2222222`");
    expect(w.notices()).toEqual(["#1 merge_conflict ACTIVE", "#2 ci_failed RESOLVED"]);
    expect(w.diagnostics).toEqual([]);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("a pull request the read finds closed or a draft, and one whose reviewer is no longer asked, lose the request in that pass, whatever else moved", async () => {
  const pulls: Record<number, Remote> = {
    1: { head: head("1"), mergeable: "MERGEABLE", rollup: failed(11) },
    2: { head: head("2"), mergeable: "MERGEABLE", rollup: failed(21) },
    3: { head: head("3"), mergeable: "MERGEABLE", rollup: failed(31) },
    4: { head: head("4"), mergeable: "MERGEABLE", rollup: failed(41) },
  };
  const w = await world(pulls);
  try {
    for (const n of [1, 2, 3]) await w.pass(passAt(n));
    expect(w.writes).toEqual(["post #1", "post #2", "post #3", "post #4"]);
    const posted = w.comments.map(({ body }) => body);
    pulls[4]!.requested = false;
    // Between the listing and the reads: a base that moved, a close after a push, and a draft against the new base.
    w.afterListing(() => {
      pulls[1]!.base = NEXT_BASE;
      pulls[2]!.head = head("e");
      pulls[2]!.closed = true;
      pulls[3]!.base = NEXT_BASE;
      pulls[3]!.draft = true;
    });
    await w.pass(passAt(4));
    expect(w.requests()).toEqual(["#1 11"]);
    expect(w.notices()).toEqual([
      "#1 ci_failed ACTIVE",
      "#2 ci_failed ABANDONED",
      "#3 ci_failed ABANDONED",
      "#4 ci_failed ABANDONED",
    ]);
    pulls[1]!.rollup = passed(11);
    for (const n of [5, 6]) await w.pass(passAt(n));
    expect(w.writes.slice(4)).toEqual(["patch #1"]);
    expect(w.comments[0]!.body).toContain("**Fixed.** CI passed on `1111111`");
    expect(w.comments.slice(1).map(({ body }) => body)).toEqual(posted.slice(1));
    expect(w.diagnostics).toEqual([]);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("while the listing lags a new base for several passes, the request stays, no read fails, and the comments are edited once it agrees", async () => {
  const pulls: Record<number, Remote> = {
    1: { head: head("1"), mergeable: "CONFLICTING", rollup: null },
    2: { head: head("2"), mergeable: "MERGEABLE", rollup: failed(21) },
  };
  const w = await world(pulls);
  try {
    for (const n of [1, 2, 3]) await w.pass(passAt(n));
    expect(w.writes).toEqual(["post #1", "post #2"]);
    for (const pull of Object.values(pulls)) {
      pull.listedBase = BASE;
      pull.base = NEXT_BASE;
    }
    for (const n of [4, 5, 6]) {
      await w.pass(passAt(n));
      expect(w.requests()).toEqual(["#1 11", "#2 22"]);
      expect(w.failedReads()).toEqual([]);
      // The comments wait with the request.
      expect(w.writes.slice(2)).toEqual([]);
    }
    for (const pull of Object.values(pulls)) delete pull.listedBase;
    pulls[2]!.rollup = passed(21);
    for (const n of [7, 8, 9]) await w.pass(passAt(n));
    expect(w.requests()).toEqual(["#1 11", "#2 22"]);
    expect(w.writes.slice(2)).toEqual(["patch #1", "patch #2"]);
    expect(w.comments.map(({ number }) => number)).toEqual([1, 2]);
    expect(w.comments[0]!.body.match(/Base: `/g)).toHaveLength(2);
    expect(w.comments[1]!.body).toContain("**Fixed.** CI passed on `2222222`");
    expect(w.notices()).toEqual(["#1 merge_conflict ACTIVE", "#2 ci_failed RESOLVED"]);
    expect(w.diagnostics).toEqual([]);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("a reviewer withdrawn in the same gap as a change of base loses the request in that pass, and no review is queued", async () => {
  const pulls: Record<number, Remote> = {
    1: {
      head: head("1"),
      mergeable: "MERGEABLE",
      rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, 11)] },
    },
    2: { head: head("2"), mergeable: "MERGEABLE", rollup: failed(21) },
  };
  const w = await world(pulls);
  try {
    for (const n of [1, 2, 3]) await w.pass(passAt(n));
    expect(w.requests()).toEqual(["#1 11", "#2 22"]);
    expect(w.writes).toEqual(["post #2"]);
    // Listed with the reviewer asked, against the first base. Read: no longer asked, the next base, and for
    // one of them CI has passed meanwhile.
    w.afterListing(() => {
      for (const pull of Object.values(pulls)) {
        pull.requested = false;
        pull.base = NEXT_BASE;
      }
      pulls[1]!.rollup = passed(11);
    });
    await w.pass(passAt(4));
    expect(w.requests()).toEqual([]);
    expect(w.jobs()).toEqual([]);
    expect(w.notices()).toEqual(["#2 ci_failed ABANDONED"]);
    for (const n of [5, 6]) await w.pass(passAt(n));
    expect(w.jobs()).toEqual([]);
    expect(w.writes).toEqual(["post #2"]);
    expect(w.diagnostics).toEqual([]);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

test("a CI-failed comment the write budget kept back is not posted about a head the same pass read as replaced", async () => {
  const pulls: Record<number, Remote> = {};
  for (const number of [1, 2, 3, 4])
    pulls[number] = {
      head: head(String(number)),
      mergeable: "MERGEABLE",
      rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, number * 10 + 1)] },
    };
  const w = await world(pulls);
  try {
    for (const n of [1, 2]) await w.pass(passAt(n));
    for (const [number, pull] of Object.entries(pulls)) pull.rollup = failed(Number(number) * 10 + 1);
    await w.pass(passAt(3));
    // Four comments are due and three are written; the fourth is kept for the next pass.
    expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);
    expect(w.notices()).toContain("#4 ci_failed PENDING");
    expect(w.diagnostics).toEqual([]);
    w.afterListing(() => {
      pulls[4] = {
        head: head("e"),
        mergeable: "MERGEABLE",
        rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, 42)] },
      };
    });
    await w.pass(passAt(4));
    expect(w.requests()).toEqual(["#1 11", "#2 22", "#3 33", "#4 44"]);
    expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);
    await w.pass(passAt(5));
    expect(w.requests()).toEqual(["#1 11", "#2 22", "#3 33", "#4 ee"]);
    expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);
    // The new head's CI fails in turn: the one comment the pull request gets is about that head.
    pulls[4]!.rollup = failed(42);
    for (const n of [6, 7, 8]) await w.pass(passAt(n));
    expect(w.writes).toEqual(["post #1", "post #2", "post #3", "post #4"]);
    const comment = w.comments.find(({ number }) => number === 4)!;
    expect(comment.body).toContain("- Head: `eeeeeee`");
    expect(comment.body).not.toContain("4444444");
    expect(w.moves).toEqual([["refresh", "repo-1", 4, head("4").slice(0, 12), head("e").slice(0, 12)]]);
    expect(w.diagnostics).toEqual(["reconciliation: Pull request head does not match the expected exact SHA"]);
    expect(w.unexpected).toEqual([]);
  } finally {
    await w.close();
  }
});

// A pass that could not read the repository writes nothing about its pull requests: what is
// stored about them is of an earlier pass. Here that is a request of a head since replaced.
type World = Awaited<ReturnType<typeof world>>;
const push = (pulls: Record<number, Remote>, number: number, digit: string, checkRunId: number) => () => {
  pulls[number] = {
    ...pulls[number]!,
    head: head(digit),
    rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, checkRunId)] },
  };
};
/** The account opens a pull request of its own, which the repository reviews unasked. */
const openOwn = (pulls: Record<number, Remote>) => {
  pulls[9] = { head: head("9"), author: "reviewer", requested: false, mergeable: "MERGEABLE", rollup: passed(91) };
};
for (const [how, unreadable] of [
  [
    "the pass after a push between a listing and its read, when GitHub answers no read",
    async (w: World, pulls: Record<number, Remote>) => {
      w.afterListing(push(pulls, 4, "e", 42));
      await w.pass(passAt(4));
      expect(w.failedReads()).toEqual([]);
      w.outage(true);
      await w.pass(passAt(5));
      return 5;
    },
  ],
  [
    "the pass after a push between a listing and its read, when the account's own pull request is pushed in its gap",
    async (w: World, pulls: Record<number, Remote>) => {
      openOwn(pulls);
      w.afterListing(push(pulls, 4, "e", 42));
      await w.pass(passAt(4));
      expect(w.failedReads()).toEqual([]);
      // Two pushes: the listing has the first, and the read of the pull request already the second.
      push(pulls, 9, "7", 92)();
      w.afterListing(push(pulls, 9, "8", 93));
      await w.pass(passAt(5));
      return 5;
    },
  ],
  [
    "the pass of that push itself, when the account's own pull request is pushed in the same gap",
    async (w: World, pulls: Record<number, Remote>) => {
      openOwn(pulls);
      w.afterListing(() => {
        push(pulls, 4, "e", 42)();
        push(pulls, 9, "7", 92)();
      });
      await w.pass(passAt(4));
      return 4;
    },
  ],
  [
    "the pass after a push between two passes, when GitHub answers no read",
    async (w: World, pulls: Record<number, Remote>) => {
      push(pulls, 4, "e", 42)();
      w.outage(true);
      await w.pass(passAt(4));
      return 4;
    },
  ],
  [
    "the first pass of a restarted daemon, when GitHub has answered no read since the push",
    async (w: World, pulls: Record<number, Remote>) => {
      w.afterListing(push(pulls, 4, "e", 42));
      await w.pass(passAt(4));
      w.outage(true);
      await w.pass(passAt(5));
      await w.restart(passAt(6));
      return 6;
    },
  ],
  [
    "the first pass after the repository was switched off and on again, when GitHub answers no read",
    async (w: World, pulls: Record<number, Remote>) => {
      w.afterListing(push(pulls, 4, "e", 42));
      await w.pass(passAt(4));
      w.switchRepository(false);
      await w.pass(passAt(5));
      w.switchRepository(true);
      w.outage(true);
      await w.pass(passAt(6));
      return 6;
    },
  ],
] as const)
  test(`a CI-failed comment kept back is not posted about a replaced head in a pass that cannot read the repository: ${how}`, async () => {
    const pulls: Record<number, Remote> = {};
    for (const number of [1, 2, 3, 4])
      pulls[number] = {
        head: head(String(number)),
        mergeable: "MERGEABLE",
        rollup: { state: "PENDING", contexts: [checkRun("CI", "IN_PROGRESS", null, number * 10 + 1)] },
      };
    const w = await world(pulls, undefined, 0, true);
    try {
      for (const n of [1, 2]) await w.pass(passAt(n));
      for (const number of [1, 2, 3, 4]) pulls[number]!.rollup = failed(number * 10 + 1);
      await w.pass(passAt(3));
      // Four comments are due and three are written; the fourth is kept for the next pass.
      expect(w.writes).toEqual(["post #1", "post #2", "post #3"]);
      expect(w.notices()).toContain("#4 ci_failed PENDING");

      const last = await unreadable(w, pulls);
      w.outage(false);
      expect(w.failedReads()).toContain("open_prs");
      expect(w.requests()).toContain("#4 44");
      expect(w.comments.filter(({ number }) => number === 4)).toEqual([]);

      // The next pass reads the repository: the request moves, and there is still nothing to say about #4.
      await w.pass(passAt(last + 1));
      expect(w.failedReads()).toEqual([]);
      expect(w.requests()).toContain("#4 ee");
      expect(w.comments.filter(({ number }) => number === 4)).toEqual([]);
      // The new head's CI fails in turn: the one comment the pull request gets is about that head.
      pulls[4]!.rollup = failed(42);
      for (const n of [2, 3, 4, 5, 6]) await w.pass(passAt(last + n));
      const about4 = w.comments.filter(({ number }) => number === 4);
      expect(about4).toHaveLength(1);
      expect(about4[0]!.body).toContain("- Head: `eeeeeee`");
      expect(about4[0]!.body).not.toContain("4444444");
      expect(w.unexpected).toEqual([]);
    } finally {
      await w.close();
    }
  });
