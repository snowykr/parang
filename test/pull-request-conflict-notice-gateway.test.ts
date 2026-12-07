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

interface Remote {
  head: string;
  mergeable: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  /** null: GitHub has no status-check rollup for the head, as no check or status exists. */
  rollup: Context[] | null;
  /** When the reviewer was last asked. */
  requestedAt?: string;
  /** The read that asks for the head's checks fails; the pull request alone stays readable. */
  failChecks?: boolean;
  /** Check runs, by id, whose output says needs-human. */
  needsHuman?: readonly number[];
}

/** `tickMs` is how far every call to GitHub moves the clock, which otherwise stands still within a pass. */
async function world(pulls: Record<number, Remote>, requiredCiChecks?: readonly string[], tickMs = 0) {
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
    autoSelfReview: false,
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
    if (args[0] === "api" && path.startsWith("repos/acme/widget/pulls?state=open"))
      return ok(
        Object.entries(pulls).map(([number, pull]) => ({
          number: Number(number),
          user: { login: "contributor" },
          head: { sha: pull.head },
          base: { sha: BASE },
          requested_reviewers: [{ login: "reviewer" }],
          draft: false,
          updated_at: "2026-12-01T00:00:00Z",
        })),
      );
    if (args[0] === "pr" && path === "view") {
      const number = Number(args[2]);
      const pull = pulls[number]!;
      return ok({
        number,
        author: { login: "contributor" },
        reviewRequests: [{ __typename: "User", login: "reviewer" }],
        headRefOid: pull.head,
        baseRefOid: BASE,
        baseRefName: "main",
        title: `PR ${number}`,
        body: "Body",
        state: "OPEN",
        isDraft: false,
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
      if (pull.failChecks === true) return { exitCode: 1, stdout: "", stderr: "gh: HTTP 502: Bad Gateway (fixture)" };
      return ok({
        data: {
          repository: {
            pullRequest: {
              headRefOid: pull.head,
              baseRefOid: BASE,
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
                          : { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: pull.rollup } },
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
        (rollup ?? []).some((context) => context.databaseId === id),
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
        diagnose: ({ component, error }) =>
          diagnostics.push(`${component}: ${error instanceof Error ? error.message : String(error)}`),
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
    /** The daemon stops, and a new one starts on the same database at `time`. */
    restart: async (time: string) => {
      await lifecycle();
      setSystemTime(new Date(`2026-12-06T${time}.000Z`));
      lifecycle = await start();
    },
    comments,
    writes,
    checksReads: (numbers: readonly number[]) => numbers.map((number) => checksReads.get(number) ?? 0),
    unexpected,
    diagnostics,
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
  const cases: readonly [string, readonly string[] | undefined, Context[], readonly number[]][] = [
    ["its only run was cancelled", undefined, [checkRun("build", "COMPLETED", "CANCELLED", 11)], []],
    // A commit status is a check of the head as much as a check run is.
    [
      "an external status passed and a required check is not among the head's",
      ["build"],
      [statusContext("ci/external", "SUCCESS")],
      [],
    ],
    [
      "every run passed and a required check is not among them",
      ["build"],
      [checkRun("lint", "COMPLETED", "SUCCESS", 21), checkRun("unit", "COMPLETED", "SUCCESS", 22)],
      [],
    ],
    [
      "the required check ran twice",
      ["build"],
      [checkRun("build", "COMPLETED", "SUCCESS", 31), checkRun("build", "COMPLETED", "SUCCESS", 32)],
      [],
    ],
    // A failed check that needs a human is left out of the CI state, not out of the head's checks.
    ["its only run failed and needs a human", undefined, [checkRun("build", "COMPLETED", "FAILURE", 41)], [41]],
  ];
  for (const [label, required, rollup, needsHuman] of cases) {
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
        ciStates: ["PENDING/0", "PENDING/0"],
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
    7: { head: head("a"), mergeable: "CONFLICTING", rollup: [statusContext("build", "EXPECTED")] },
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
    pulls[6]!.rollup = [checkRun("CI", "COMPLETED", "FAILURE", 62)];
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
    7: { head: head("a"), mergeable: "MERGEABLE", rollup: [checkRun("CI", "COMPLETED", "SUCCESS", 71)] },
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
    pulls[24]!.rollup = [checkRun("CI", "IN_PROGRESS", null, 241)];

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
    // Its failed reads took the conflict off ten heads. The rows of the other two are as the
    // earlier process left them, still current and marked, and nothing is written from them.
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
