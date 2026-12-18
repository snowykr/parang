import { expect, setSystemTime, test } from "bun:test";
import { type ControlPlaneRuntime, UNCHANGED_FAILED_CI_BACKOFF_CADENCES } from "../src/cli/daemon/lifecycle.js";
import { dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createGhGateway, type GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandResult } from "../src/github-user/types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { evaluateCi } from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { recordCurrentCiSnapshot, seedRepositories } from "./fixtures/repositories.js";

// #198 items 1 and 5: a failed head that stays failed is neither re-read in
// full nor re-observed every cadence, while every read that can admit a review
// stays fresh.

const BASE = "b".repeat(40);
const head = (number: number): string => number.toString(16).padStart(40, "0");
const COMPLETED = "2026-12-06T00:00:00Z";

type FakeRun = {
  id: number;
  name: string;
  status?: "COMPLETED" | "IN_PROGRESS";
  conclusion: "FAILURE" | "SUCCESS" | "SKIPPED" | null;
  completedAt: string | null;
  summary?: string;
  annotations?: readonly string[];
};
type FakePull = { number: number; author?: string; runs: FakeRun[] | null; approvalWaiting?: boolean };

const json = (value: unknown): CommandResult => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
const failed = (id: number, annotations: readonly string[] = ["boom"], extra: Partial<FakeRun> = {}): FakeRun => ({
  id,
  name: `job-${id}`,
  conclusion: "FAILURE",
  completedAt: COMPLETED,
  annotations,
  ...extra,
});
const passed = (id: number, conclusion: "SUCCESS" | "SKIPPED" = "SUCCESS"): FakeRun => ({
  id,
  name: `job-${id}`,
  conclusion,
  completedAt: COMPLETED,
});

/** The GitHub `gh` sees: every call is recorded as one category string. */
class FakeGitHub {
  readonly pulls = new Map<number, FakePull>();
  readonly calls: string[] = [];
  onCall?: (call: string) => void;

  constructor(pulls: readonly FakePull[]) {
    for (const pull of pulls) this.pulls.set(pull.number, pull);
  }

  /** Check-run detail and annotation reads: the REST this change saves. */
  diagnosticReads(calls: readonly string[] = this.calls): number {
    return calls.filter((call) => call.startsWith("detail ") || call.startsWith("annotations ")).length;
  }

  readonly runner = async ({ args }: { readonly args: readonly string[] }): Promise<CommandResult> => {
    const record = (call: string): void => {
      this.calls.push(call);
      this.onCall?.(call);
    };
    const endpoint = args[1] ?? "";
    if (args[0] === "api" && endpoint === "user") {
      record("user");
      return json({ id: 123, login: "reviewer" });
    }
    if (endpoint.startsWith("repos/acme/widget/pulls?state=open")) {
      record("list");
      return json(
        [...this.pulls.values()].map((pull) => ({
          number: pull.number,
          head: { sha: head(pull.number) },
          base: { sha: BASE },
          draft: false,
          requested_reviewers: pull.author === undefined ? [{ login: "reviewer" }] : [],
          user: { login: pull.author ?? "contributor", id: pull.author === undefined ? 456 : 123 },
        })),
      );
    }
    const issue = endpoint.match(/^repos\/acme\/widget\/(?:pulls|issues)\/(\d+)\/(reviews|timeline)\?per_page=100$/);
    if (issue) {
      record(`${issue[2]} ${issue[1]}`);
      return json(
        issue[2] === "reviews"
          ? [[]]
          : [
              [
                {
                  event: "review_requested",
                  requested_reviewer: { login: "reviewer" },
                  created_at: "2026-12-01T00:00:00Z",
                },
              ],
            ],
      );
    }
    if (args[0] === "pr" && endpoint === "view") {
      const number = Number(args[2]);
      const pull = this.pulls.get(number)!;
      record(`view ${number}`);
      return json({
        number,
        headRefOid: head(number),
        baseRefOid: BASE,
        baseRefName: "main",
        title: "PR",
        body: "",
        author: { login: pull.author ?? "contributor" },
        reviewRequests: pull.author === undefined ? [{ __typename: "User", login: "reviewer" }] : [],
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      });
    }
    if (args[0] === "api" && endpoint === "graphql") {
      const number = Number(args.find((arg) => arg.startsWith("number="))!.slice("number=".length));
      const pull = this.pulls.get(number)!;
      record(`graphql ${number}`);
      return json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: head(number),
              baseRefOid: BASE,
              commits: {
                nodes: [
                  {
                    commit: {
                      id: `commit-${number}`,
                      oid: head(number),
                      checkSuites: {
                        nodes: pull.approvalWaiting
                          ? [{ status: "COMPLETED", conclusion: "ACTION_REQUIRED", checkRuns: { totalCount: 0 } }]
                          : [],
                      },
                      statusCheckRollup:
                        pull.runs === null
                          ? null
                          : {
                              // Raw GitHub rollup state for the checks this fake publishes.
                              state: pull.runs.some((run) => run.conclusion === "FAILURE")
                                ? "FAILURE"
                                : pull.runs.some((run) => run.conclusion === null)
                                  ? "PENDING"
                                  : "SUCCESS",
                              contexts: {
                                nodes: pull.runs.map((run) => ({
                                  __typename: "CheckRun",
                                  databaseId: run.id,
                                  name: run.name,
                                  status: run.status ?? "COMPLETED",
                                  conclusion: run.conclusion,
                                  completedAt: run.completedAt,
                                  detailsUrl: null,
                                  checkSuite: { workflowRun: null },
                                })),
                                pageInfo: { hasNextPage: false, endCursor: null },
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
    const detail = endpoint.match(
      /^repos\/acme\/widget\/check-runs\/(\d+)(?:\/annotations\?per_page=100&page=(\d+))?$/,
    );
    if (detail) {
      const id = Number(detail[1]);
      const [pull, run] = [...this.pulls.values()].flatMap((candidate) =>
        (candidate.runs ?? []).filter((entry) => entry.id === id).map((entry) => [candidate, entry] as const),
      )[0]!;
      const annotations = run.annotations ?? [];
      if (detail[2] === undefined) {
        record(`detail ${id}`);
        return json({
          id,
          head_sha: head(pull.number),
          output: { title: null, summary: run.summary ?? null, text: null, annotations_count: annotations.length },
        });
      }
      const page = Number(detail[2]);
      record(`annotations ${id}`);
      return json(
        annotations.slice((page - 1) * 100, page * 100).map((message) => ({ title: null, message, raw_details: null })),
      );
    }
    throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
  };

  gateway(): GhGateway {
    return createGhGateway({ kind: "github_user", token: "user-token" }, this.runner, {});
  }
}

const PR7 = { owner: "acme", repo: "widget", number: 7 };

/** One check read of PR 7 and the diagnostic REST it cost. */
async function readChecks(github: FakeGitHub, gateway: GhGateway, reuse: boolean) {
  const before = github.calls.length;
  const checks = await gateway.getPullRequestRestChecks!(PR7, head(7), reuse);
  const calls = github.calls
    .slice(before)
    .filter((call) => call.startsWith("detail") || call.startsWith("annotations"));
  return { checks, calls };
}

/** What exact-head admission makes of the raw rollup and checks; needs-human is policy evidence, not a pass. */
const admission = (checks: Parameters<typeof evaluateCi>[3]) =>
  evaluateCi({ requiredCiChecks: [] }, head(7), BASE, checks).status;

test("a failed head's failed-run diagnostics are read once and not again while unchanged; fresh reads always read", async () => {
  const github = new FakeGitHub([
    { number: 7, runs: [failed(11), failed(12), failed(13), passed(14), passed(15, "SKIPPED")] },
  ]);
  const gateway = github.gateway();
  const passes = [];
  for (let pass = 0; pass < 4; pass += 1) passes.push(await readChecks(github, gateway, true));
  expect(passes.map((pass) => pass.calls.length)).toEqual([6, 0, 0, 0]);
  expect(passes[0]!.calls).toEqual([
    "detail 11",
    "annotations 11",
    "detail 12",
    "annotations 12",
    "detail 13",
    "annotations 13",
  ]);
  for (const pass of passes) {
    expect(pass.checks).toEqual(passes[0]!.checks);
    expect(admission(pass.checks)).toBe("FAILED");
  }
  // A read without the option (an operator's Refresh, a webhook, a fence) reads everything.
  expect((await readChecks(github, gateway, false)).calls).toHaveLength(6);
  expect((await readChecks(github, gateway, true)).calls).toHaveLength(0);
});

test("a re-run (new run ID) or a re-completion (new completedAt) is read again, and only that run", async () => {
  const github = new FakeGitHub([{ number: 7, runs: [failed(11), failed(12), failed(13), passed(14)] }]);
  const gateway = github.gateway();
  expect((await readChecks(github, gateway, true)).calls).toHaveLength(6);
  const runs = github.pulls.get(7)!.runs!;
  runs[1] = failed(22);
  expect((await readChecks(github, gateway, true)).calls).toEqual(["detail 22", "annotations 22"]);
  runs[0] = failed(11, ["boom"], { completedAt: "2026-12-06T01:00:00Z" });
  expect((await readChecks(github, gateway, true)).calls).toEqual(["detail 11", "annotations 11"]);
  expect((await readChecks(github, gateway, true)).calls).toEqual([]);
});

test("a needs-human result is never remembered: it is read again on every pass", async () => {
  const github = new FakeGitHub([
    {
      number: 7,
      runs: [failed(11), failed(12), failed(13, ["Verdict: needs-human"]), failed(14, [], { summary: "needs-human" })],
    },
  ]);
  const gateway = github.gateway();
  const passes = [];
  for (let pass = 0; pass < 4; pass += 1) passes.push(await readChecks(github, gateway, true));
  expect(passes[0]!.calls).toHaveLength(7);
  for (const pass of passes.slice(1)) expect(pass.calls).toEqual(["detail 13", "annotations 13", "detail 14"]);
  for (const pass of passes)
    expect(pass.checks.map((check) => [check.name, check.needsHuman === true])).toEqual([
      ["job-11", false],
      ["job-12", false],
      ["job-13", true],
      ["job-14", true],
    ]);
});

test("a run whose annotations the diagnostic budget cut short is not remembered", async () => {
  const runs = [
    ...Array.from({ length: 8 }, (_, index) => failed(index + 1, [])),
    failed(
      9,
      Array.from({ length: 150 }, () => "boom"),
    ),
  ];
  const github = new FakeGitHub([{ number: 7, runs }]);
  const gateway = github.gateway();
  const first = await readChecks(github, gateway, true);
  // Eight details, then run 9's detail and first page before the budget of 10 runs out.
  expect(first.calls).toHaveLength(10);
  expect(first.calls.slice(-2)).toEqual(["detail 9", "annotations 9"]);
  for (let pass = 0; pass < 3; pass += 1)
    expect((await readChecks(github, gateway, true)).calls).toEqual(["detail 9", "annotations 9"]);
});

test("needs-human and admission outcomes are identical with and without the cache", async () => {
  const scenarios: Record<string, FakeRun[]> = {
    "plain failures": [failed(11), failed(12), failed(13), passed(14)],
    "a needs-human failure beside plain ones": [failed(11), failed(12, ["needs-human"]), failed(13)],
    // #402: GitHub's raw rollup for failed runs is FAILURE even when every
    // failure carries a needs-human annotation.
    "only needs-human failures": [failed(11, ["needs-human"]), failed(12, [], { summary: "needs-human" }), passed(13)],
    // Runs 11 and 12 lie past the budget of 10: never classified without the
    // cache, so they must not be with it either.
    "needs-human past the diagnostic budget": [
      ...Array.from({ length: 10 }, (_, index) => failed(index + 1, [])),
      failed(11, ["needs-human"]),
      failed(12, [], { summary: "needs-human" }),
    ],
    "a budget cut mid-annotations": [
      ...Array.from({ length: 8 }, (_, index) => failed(index + 1, [])),
      failed(9, [...Array.from({ length: 150 }, () => "boom")]),
      failed(10, ["needs-human"]),
    ],
    "needs-human on a second annotation page": [
      failed(11),
      failed(12, [...Array.from({ length: 100 }, () => "boom"), "needs-human"]),
    ],
    "a failure without a completion time": [failed(11, ["boom"], { completedAt: null }), failed(12)],
  };
  for (const [name, runs] of Object.entries(scenarios)) {
    const github = new FakeGitHub([{ number: 7, runs }]);
    const cached = github.gateway();
    for (let pass = 0; pass < 3; pass += 1) {
      const withCache = await readChecks(github, cached, true);
      const without = await readChecks(github, github.gateway(), false);
      expect({ name, pass, checks: withCache.checks }).toEqual({ name, pass, checks: without.checks });
      expect({ name, pass, admission: admission(withCache.checks) }).toEqual({
        name,
        pass,
        admission: admission(without.checks),
      });
    }
  }
  const needsHumanOnly = new FakeGitHub([{ number: 7, runs: scenarios["only needs-human failures"]! }]);
  expect(admission((await readChecks(needsHumanOnly, needsHumanOnly.gateway(), true)).checks)).toBe("FAILED");
});

test("a remembered negative whose output later gains needs-human keeps FAILED rollup authority while the fresh read reclassifies it", async () => {
  // GitHub can rewrite a completed run's output without a new completion
  // time. The stale negative keeps no needs-human marker until a fresh read.
  const github = new FakeGitHub([{ number: 7, runs: [failed(11), passed(12)] }]);
  const gateway = github.gateway();
  await readChecks(github, gateway, true);
  github.pulls.get(7)!.runs![0] = failed(11, ["needs-human"]);
  const cached = await readChecks(github, gateway, true);
  expect(cached.calls).toEqual([]);
  expect(cached.checks[0]?.needsHuman).not.toBe(true);
  expect(admission(cached.checks)).toBe("FAILED");
  const fresh = await readChecks(github, gateway, false);
  expect(fresh.calls).toEqual(["detail 11", "annotations 11"]);
  expect(fresh.checks[0]?.needsHuman).toBe(true);
  // #402: needs-human is not a pass; the raw GitHub rollup remains FAILURE.
  expect(admission(fresh.checks)).toBe("FAILED");
  // The fresh read (an operator's Refresh) replaced what was remembered: the
  // next routine read reads the run again because needs-human is never cached.
  const routine = await readChecks(github, gateway, true);
  expect(routine.calls).toEqual(["detail 11", "annotations 11"]);
  expect(routine.checks[0]?.needsHuman).toBe(true);
  expect(admission(routine.checks)).toBe("FAILED");
});

// ---------------------------------------------------------------------------
// The production control runtime under the daemon lifecycle, shaped like the
// production state of 2026-12-06: two FAILED heads with three failed runs each
// (with annotations, plus a success and a skip) and one approval-held head with
// no checks, all requested from this account.

const settings = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
};
const repository = {
  ...settings,
  reviewConfigId: policyReviewConfigId(settings, "github.com"),
  policyDigest: gjcReviewPolicyDigest(),
};
const CADENCE_MS = 10;
// The lifecycle tests run real timers; a loaded full gate can exceed bun's 5 s default.
const LIFECYCLE_TIMEOUT_MS = 60_000;
const START = Date.parse("2026-12-06T00:00:00.000Z");

function productionShape(): FakeGitHub {
  return new FakeGitHub([
    { number: 7, runs: [failed(71), failed(72), failed(73), passed(74), passed(75, "SKIPPED")] },
    { number: 8, runs: [failed(81), failed(82), failed(83), passed(84), passed(85, "SKIPPED")] },
    { number: 9, runs: null, approvalWaiting: true },
  ]);
}

/**
 * Runs `cadences` reconciliation passes. Each pass starts with a new segment of
 * recorded `gh` calls and moves the clock one cadence on, so the backoff counts
 * passes. `baseline` drops the read options and moves the clock an hour per pass,
 * which is the behaviour before #198 (no cache, no backoff).
 */
async function runCadences(
  cadences: number,
  options: {
    readonly baseline?: boolean;
    readonly atCadenceStart?: (
      cadence: number,
      world: { github: FakeGitHub; stop: ReturnType<typeof startDaemonLifecycle> },
    ) => void;
  } = {},
): Promise<{ readonly segments: readonly string[][]; readonly diagnostics: readonly unknown[] }> {
  const database = new ParangDatabase(":memory:");
  const github = productionShape();
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "user-token" },
      runner: github.runner,
    });
    const segments: string[][] = [];
    const diagnostics: unknown[] = [];
    github.onCall = (call) => segments.at(-1)?.push(call);
    const step = options.baseline ? 3_600_000 : CADENCE_MS;
    let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
    const runtime: ControlPlaneRuntime = {
      discoverOpenPullRequests: control.discoverOpenPullRequests!,
      refreshCi: options.baseline
        ? (target, number, sha, allowDraft) => control.refreshCi(target, number, sha, allowDraft)
        : control.refreshCi,
      refreshCiBatch: options.baseline
        ? (target, pending) => control.refreshCiBatch!(target, pending)
        : control.refreshCiBatch!,
      reconcilePublications: async () => {
        setSystemTime(new Date(START + segments.length * step));
        segments.push([]);
        if (stop !== undefined) options.atCadenceStart?.(segments.length - 1, { github, stop });
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reconciliationIntervalMs: CADENCE_MS,
    };
    stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    for (let attempt = 0; attempt < 10_000 && segments.length <= cadences; attempt += 1) await Bun.sleep(2);
    await stop();
    expect(segments.length).toBeGreaterThan(cadences);
    return { segments: segments.slice(0, cadences), diagnostics };
  } finally {
    setSystemTime();
    database.close();
  }
}

const reads = (segments: readonly string[][], call: string): number[] =>
  segments.flatMap((segment, cadence) => (segment.includes(call) ? [cadence] : []));
const diagnosticsPerCadence = (segments: readonly string[][]): number[] =>
  segments.map((segment) => segment.filter((call) => /^(detail|annotations) /.test(call)).length);

test(
  "production shape: failed heads are read in full once and re-observed only on full passes",
  async () => {
    const cadences = 24;
    const before = await runCadences(cadences, { baseline: true });
    const after = await runCadences(cadences);
    expect(before.diagnostics).toEqual([]);
    expect(after.diagnostics).toEqual([]);
    const all = Array.from({ length: cadences }, (_, cadence) => cadence);
    const full = all.filter((cadence) => cadence % 4 === 0);

    // Before: every cadence reads all three heads and the six failed-run diagnostics of each failed head.
    for (const number of [7, 8, 9]) expect(reads(before.segments, `graphql ${number}`)).toEqual(all);
    expect(diagnosticsPerCadence(before.segments)).toEqual(all.map(() => 12));

    // After: the failed heads' diagnostics are read once; the heads themselves on
    // each full discovery pass (every 4th cadence) and once more to confirm they
    // are unchanged. The approval-held head, with nothing to back off, every cadence.
    expect(diagnosticsPerCadence(after.segments)).toEqual(all.map((cadence) => (cadence === 0 ? 12 : 0)));
    for (const number of [7, 8])
      expect(reads(after.segments, `graphql ${number}`)).toEqual([...new Set([0, 1, ...full])].sort((a, b) => a - b));
    expect(reads(after.segments, `graphql 9`)).toEqual(all);

    // REST other than diagnostics (the listing and full-pass request authority) is unchanged.
    const otherRest = (segments: readonly string[][]) =>
      segments.flat().filter((call) => /^(list|reviews|timeline|user)/.test(call)).length;
    expect(otherRest(after.segments)).toBe(otherRest(before.segments));
    // A pending-window observation still uses four GraphQL-backed reads. A full
    // pass also uses four: discovery's view, then the eligibility view reused
    // as the opening bracket, the rollup query, and the closing view.
    const graphQl = (segments: readonly string[][]) =>
      segments.map((segment) => segment.filter((call) => /^(graphql|view) /.test(call)).length);
    const observedFailed = new Set([0, 1, ...full]);
    expect(graphQl(before.segments)).toEqual(all.map(() => 12));
    expect(graphQl(after.segments)).toEqual(all.map((cadence) => (observedFailed.has(cadence) ? 12 : 4)));
    // Per 24 cadences (48 minutes at the default 2-minute poll interval).
    expect(before.segments.flat().filter((call) => /^(detail|annotations) /.test(call))).toHaveLength(288);
    expect(after.segments.flat().filter((call) => /^(detail|annotations) /.test(call))).toHaveLength(12);
    expect(graphQl(before.segments).reduce((sum, count) => sum + count, 0)).toBe(288);
    expect(graphQl(after.segments).reduce((sum, count) => sum + count, 0)).toBe(152);
  },
  LIFECYCLE_TIMEOUT_MS,
);

test(
  "production shape: a re-run is seen within the bound, and an operator's Refresh reads everything fresh",
  async () => {
    const rerunAt = 9;
    const completeAt = 14;
    // The operator's pass (refreshAt + 1) is a light one: discovery re-reads nothing in it.
    const refreshAt = 17;
    const { segments, diagnostics } = await runCadences(24, {
      atCadenceStart: (cadence, { github, stop }) => {
        const runs = github.pulls.get(7)!.runs!;
        if (cadence === rerunAt)
          runs[1] = { ...failed(172), status: "IN_PROGRESS", conclusion: null, completedAt: null };
        if (cadence === completeAt) runs[1] = failed(172, ["boom"], { completedAt: "2026-12-06T02:00:00Z" });
        // A click while a pass runs (once the pass is tracked): the next pass is the operator's.
        if (cadence === refreshAt) queueMicrotask(() => void stop.refresh());
      },
    });
    expect(diagnostics).toEqual([]);
    const pr7 = reads(segments, "graphql 7");
    const firstAfterRerun = pr7.find((cadence) => cadence >= rerunAt)!;
    expect(firstAfterRerun - rerunAt).toBeLessThanOrEqual(UNCHANGED_FAILED_CI_BACKOFF_CADENCES);
    // While the re-run is running the head is read every cadence.
    for (let cadence = firstAfterRerun; cadence <= completeAt; cadence += 1) expect(pr7).toContain(cadence);
    // Its completion is read once (only the new run's diagnostics), and the
    // other runs' remembered negatives still hold.
    expect(segments[completeAt]!.filter((call) => /^(detail|annotations) /.test(call))).toEqual([
      "detail 172",
      "annotations 172",
    ]);
    // The operator's pass bypasses the backoff and the cache for both failed heads.
    expect(reads(segments, "graphql 8")).toContain(refreshAt + 1);
    expect(segments[refreshAt + 1]!.filter((call) => /^(detail|annotations) /.test(call))).toHaveLength(12);
    expect(diagnosticsPerCadence(segments).slice(refreshAt + 2)).toEqual([0, 0, 0, 0, 0]);
  },
  LIFECYCLE_TIMEOUT_MS,
);

test(
  "routine passes do not make fence, operator and webhook reads use what they learned",
  async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, autoSelfReview: true });
      const github = new FakeGitHub([
        { number: 7, runs: [failed(71), failed(72), failed(73)] },
        { number: 8, author: "reviewer", runs: [failed(81), failed(82), failed(83)] },
      ]);
      const control = await createProductionControlRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "user-token" },
        runner: github.runner,
      });
      const diagnosticsOf = async (read: () => Promise<unknown>): Promise<number> => {
        const before = github.calls.length;
        await read();
        return github.diagnosticReads(github.calls.slice(before));
      };
      const routine = { reuseNegativeCheckDiagnostics: true };
      const pending = [
        { pullRequestNumber: 7, headSha: head(7) },
        { pullRequestNumber: 8, headSha: head(8) },
      ];
      expect(await diagnosticsOf(() => control.refreshCiBatch!(repository, pending, routine))).toBe(12);
      expect(await diagnosticsOf(() => control.refreshCiBatch!(repository, pending, routine))).toBe(0);
      expect(await diagnosticsOf(() => control.refreshCi(repository, 7, head(7), false, routine))).toBe(0);
      // Webhook, review request and every default read.
      expect(await diagnosticsOf(() => control.refreshCi(repository, 7, head(7)))).toBe(6);
      expect(await diagnosticsOf(() => control.refreshCiBatch!(repository, pending))).toBe(12);
      // An operator's review request of a pull request.
      expect(await diagnosticsOf(() => control.resolvePullRequest!(repository, 7))).toBe(6);
      // Fresh automatic authority before admission (auto-self reads a coherent view).
      expect(await diagnosticsOf(() => control.automaticReviewEligibility!(repository, 8, head(8)))).toBe(6);
    } finally {
      database.close();
    }
  },
  LIFECYCLE_TIMEOUT_MS,
);

test(
  "an operator retry reads failed-run diagnostics fresh through its own gateway",
  async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const retryRepository = { ...settings, requirePassedCi: false };
      seedRepositories(repositories, [retryRepository]);
      const github = new FakeGitHub([{ number: 7, runs: [failed(71), failed(72), failed(73)] }]);
      const gateway = github.gateway();
      // The same gateway has already remembered every negative.
      await readChecks(github, gateway, true);
      expect((await readChecks(github, gateway, true)).calls).toEqual([]);
      const api = createProductionRepositoryCliApi({
        config: { providers: {} },
        repositories,
        gateway,
        webhookUrl: "",
        webhookSecret: "",
      });
      const description = createDescriptionObservationV1({ title: "PR", body: "" });
      const snapshotId = repositories.recordCiSnapshot(settings.id, 7, head(7), "PASSED");
      repositories.enqueueReviewForPassedHead(
        settings.id,
        7,
        head(7),
        {
          baseSha: BASE,
          reviewConfigId: repositories.getRepository(settings.id)!.reviewConfigId!,
          policyDigest: gjcReviewPolicyDigest(),
          requestEpoch: new Date().toISOString(),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        snapshotId,
        true,
        0,
        "manual",
      );
      markLocalReady(repositories);
      const claimed = repositories.claimNextReviewJob()!;
      expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
      const before = github.calls.length;
      expect(await api.retryReview!(claimed.id)).toBe("requeued");
      expect(github.diagnosticReads(github.calls.slice(before))).toBe(6);
    } finally {
      database.close();
    }
  },
  LIFECYCLE_TIMEOUT_MS,
);

// ---------------------------------------------------------------------------
// Item 5 at selection time.

const FAILED_FINGERPRINT = "f".repeat(64);

function requested(repositories: Repositories, number: number): void {
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: number,
    headSha: head(number),
    source: "poll",
    requestedAt: "2026-12-01T00:00:00.000Z",
  });
}

test("the pending window leaves out only a recently confirmed unchanged failure with nothing running", () => {
  const database = new ParangDatabase(":memory:");
  try {
    setSystemTime(new Date(START));
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const record = (number: number, status: "FAILED" | "PENDING", running = false, fingerprint?: string) =>
      recordCurrentCiSnapshot(
        repositories,
        repository.id,
        number,
        head(number),
        status,
        undefined,
        running,
        fingerprint,
      );
    for (const number of [1, 2, 3, 4, 5, 6]) requested(repositories, number);
    record(1, "FAILED", false, FAILED_FINGERPRINT); // first failure: read again once
    record(2, "FAILED", false, FAILED_FINGERPRINT);
    record(2, "FAILED", false, FAILED_FINGERPRINT); // confirmed unchanged: backed off
    record(3, "FAILED", true, FAILED_FINGERPRINT);
    record(3, "FAILED", true, FAILED_FINGERPRINT); // running: never backed off
    record(4, "PENDING");
    record(4, "PENDING"); // approval-held or pending: never backed off
    record(5, "PENDING", false, FAILED_FINGERPRINT);
    record(5, "FAILED", false, "e".repeat(64)); // changed: read again
    setSystemTime(new Date(START - 60_000));
    record(6, "FAILED", false, FAILED_FINGERPRINT);
    record(6, "FAILED", false, FAILED_FINGERPRINT); // unchanged, but observed before the cutoff
    setSystemTime(new Date(START));
    const window = (cutoff?: string) =>
      repositories.listPendingCiObservations(100, true, cutoff).map((pending) => pending.pullRequestNumber);
    expect(window()).toEqual([1, 2, 3, 4, 5, 6].sort((a, b) => a - b));
    expect(window(new Date(START - 30_000).toISOString()).sort((a, b) => a - b)).toEqual([1, 3, 4, 5, 6]);
    // The unrestricted list that webhooks consult still holds every head.
    expect(
      repositories
        .listPendingCiObservations()
        .map((pending) => pending.pullRequestNumber)
        .sort(),
    ).toEqual([1, 2, 3, 4, 5, 6]);
  } finally {
    setSystemTime();
    database.close();
  }
});

/**
 * Six requested heads for a window of four: two unchanged failures holding the
 * oldest observations, four pending heads after them. A fake runtime answers
 * every read; `runningFrom` makes head 1 report a running re-run from that cadence.
 */
async function runWindow(cadences: number, runningFrom = Number.POSITIVE_INFINITY) {
  const database = new ParangDatabase(":memory:");
  try {
    setSystemTime(new Date(START - 1_000));
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    for (const number of [1, 2, 3, 4, 5, 6]) requested(repositories, number);
    for (const number of [1, 2]) {
      recordCurrentCiSnapshot(repositories, repository.id, number, head(number), "FAILED");
      recordCurrentCiSnapshot(repositories, repository.id, number, head(number), "FAILED");
    }
    for (const number of [3, 4, 5, 6])
      recordCurrentCiSnapshot(repositories, repository.id, number, head(number), "PENDING");
    const segments: number[][] = [];
    const observe = (number: number) => ({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: head(number),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      status: number <= 2 ? ("FAILED" as const) : ("PENDING" as const),
      running: number === 1 && segments.length - 1 >= runningFrom,
    });
    const runtime: ControlPlaneRuntime = {
      refreshCi: async (_repository, number) => {
        segments.at(-1)?.push(number);
        return observe(number);
      },
      refreshCiBatch: async (_repository, pending) =>
        new Map(
          pending.map((entry) => {
            segments.at(-1)?.push(entry.pullRequestNumber);
            return [`${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`, observe(entry.pullRequestNumber)];
          }),
        ),
      reconcilePublications: async () => {
        setSystemTime(new Date(START + segments.length * CADENCE_MS));
        segments.push([]);
      },
      reconciliationIntervalMs: CADENCE_MS,
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    for (let attempt = 0; attempt < 10_000 && segments.length <= cadences; attempt += 1) await Bun.sleep(2);
    await stop();
    return segments.slice(0, cadences).map((segment) => [...segment].sort((a, b) => a - b));
  } finally {
    setSystemTime();
    database.close();
  }
}

test(
  "a backed-off failed head yields its window slot and is read again within the bound",
  async () => {
    const segments = await runWindow(20);
    // Every slot is used every cadence: the backed-off heads never pin one.
    expect(segments.map((segment) => segment.length)).toEqual(segments.map(() => 4));
    for (const number of [1, 2]) {
      const cadences = reads(
        segments.map((segment) => segment.map(String)),
        String(number),
      );
      expect(cadences.length).toBeLessThanOrEqual(Math.ceil(20 / UNCHANGED_FAILED_CI_BACKOFF_CADENCES) + 1);
      // Read at least once per backoff period plus one cadence.
      const gaps = [cadences[0]!, ...cadences.slice(1).map((cadence, index) => cadence - cadences[index]!)];
      expect(Math.max(...gaps, 20 - cadences.at(-1)!)).toBeLessThanOrEqual(UNCHANGED_FAILED_CI_BACKOFF_CADENCES + 1);
    }
    // The pending heads take every slot the failed heads leave.
    for (const number of [3, 4, 5, 6])
      expect(segments.filter((segment) => segment.includes(number)).length).toBeGreaterThanOrEqual(15);
  },
  LIFECYCLE_TIMEOUT_MS,
);

test(
  "a re-run of a backed-off head is seen within the bound and then rotates like any pending head",
  async () => {
    const segments = await runWindow(20, 6);
    const head1 = segments.flatMap((segment, cadence) => (segment.includes(1) ? [cadence] : []));
    const seen = head1.find((cadence) => cadence >= 6)!;
    expect(seen - 6).toBeLessThanOrEqual(UNCHANGED_FAILED_CI_BACKOFF_CADENCES);
    // Running, it is never backed off: in a full window of four it waits at most
    // one cadence for its turn, as the pending heads do.
    const after = head1.filter((cadence) => cadence >= seen);
    const gaps = after.slice(1).map((cadence, index) => cadence - after[index]!);
    expect(Math.max(...gaps, 20 - after.at(-1)!)).toBeLessThanOrEqual(2);
    expect(after.length).toBeGreaterThanOrEqual(Math.floor((20 - seen) * 0.6));
  },
  LIFECYCLE_TIMEOUT_MS,
);

test(
  "a check webhook refreshes a backed-off head at once, with a fresh read",
  async () => {
    const database = new ParangDatabase(":memory:");
    try {
      setSystemTime(new Date(START));
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, useWebhook: true });
      requested(repositories, 7);
      recordCurrentCiSnapshot(repositories, repository.id, 7, head(7), "FAILED");
      recordCurrentCiSnapshot(repositories, repository.id, 7, head(7), "FAILED");
      expect(repositories.listPendingCiObservations(4, true, new Date(START - 60_000).toISOString())).toEqual([]);
      const refreshed: unknown[][] = [];
      let done: () => void = () => {};
      const called = new Promise<void>((resolve) => {
        done = resolve;
      });
      const runtime: ControlPlaneRuntime = {
        refreshCi: async (...args) => {
          refreshed.push(args);
          done();
          return undefined;
        },
        webhookDebounceMs: 0,
      };
      await dispatchDaemonWebhook(repositories, runtime, {
        deliveryId: "check-run-1",
        event: "check_run",
        payload: {
          action: "completed",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          check_run: { head_sha: head(7) },
        },
      } as never);
      await called;
      expect(refreshed).toHaveLength(1);
      expect(refreshed[0]!.slice(1, 3)).toEqual([7, head(7)]);
      // The webhook's read is fresh: it names only the display lifetime, here of the default cadence.
      expect(refreshed[0]![4]).toEqual({ waitingMergeabilityLifetimeMs: 120_000 });
    } finally {
      setSystemTime();
      database.close();
    }
  },
  LIFECYCLE_TIMEOUT_MS,
);
