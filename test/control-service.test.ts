import { expect, test } from "bun:test";
import { createProductionRepositoryCliApi, type RepositoryCliApi } from "../src/cli/repository-api.js";
import type { RepositoryConfig } from "../src/config/types.js";
import {
  ControlError,
  type ControlOperation,
  type ControlReviewAttemptFilter,
  type ControlReviewFilter,
  type ControlReviewJob,
  type ControlReviewReader,
  reviewAttemptsDefaultLimit,
} from "../src/control/protocol.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { getPullRequestGraphQlChecks } from "../src/github-user/gh-gateway-pr.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlHandler } from "../src/http/control.js";
import type { DashboardControl, DashboardJob, DashboardStatus } from "../src/http/dashboard.js";
import { GitHubReviewTargetError, manualGitHubReviewIntent } from "../src/ingress/github.js";
import { StructuredLogger } from "../src/observability/logger.js";
import { ciAuthorizationFingerprint, evaluateCi } from "../src/runtime/production-command.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { DashboardCard } from "../src/storage/repository-types.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

const pullRequestUrl = "https://github.com/acme/widget/pull/7";
const diagnosticIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const observedAt = "2026-12-18T00:00:00.000Z";
const inspectedAt = "2026-12-18T01:02:03.000Z";
const inspectedHead = "a".repeat(40);
const inspectedBase = "b".repeat(40);
const ciMessage = "GitHub still reports a queued check for a completed workflow. Required CI is still pending.";

type CiInspection =
  | {
      readonly status: "confirmed";
      readonly reason: "queued_check_in_successful_actions_attempt";
      readonly check: Readonly<{ readonly name: string; readonly link: string | null }>;
      readonly workflowRunLink: string | null;
      readonly observedAt: string;
      readonly message: string;
    }
  | {
      readonly status: "unknown";
      readonly reason: null;
      readonly check: null;
      readonly workflowRunLink: null;
      readonly observedAt: string;
      readonly message: null;
    };

const confirmedInspection: CiInspection = {
  status: "confirmed",
  reason: "queued_check_in_successful_actions_attempt",
  check: {
    name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
    link: "https://github.com/acme/widget/runs/153608939094",
  },
  workflowRunLink: "https://github.com/acme/widget/actions/runs/49836882299",
  observedAt: inspectedAt,
  message: ciMessage,
};

const unknownInspection: CiInspection = {
  status: "unknown",
  reason: null,
  check: null,
  workflowRunLink: null,
  observedAt: inspectedAt,
  message: null,
};

/** Reads the correlation id the handler appends to its diagnostic line. */
function diagnosticIdFrom(log: string): string {
  const match = /\[diagnostic ([0-9a-f-]{36})\]/.exec(log);
  if (match?.[1] === undefined) throw new Error("diagnostic log carries no id");
  expect(match[1]).toMatch(diagnosticIdPattern);
  return match[1];
}
const repository: RepositoryConfig = {
  id: "acme/widget",
  provider: "github",
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};

function job(overrides: Partial<DashboardJob> = {}): DashboardJob {
  return {
    id: "job-7",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    pullRequestUrl,
    state: "QUEUED",
    priority: 0,
    requestedAt: "2026-10-13T00:00:00.000Z",
    cancellable: true,
    ...overrides,
  };
}

function status(jobs: readonly DashboardJob[] = [], cards: readonly DashboardCard[] = []): DashboardStatus {
  return { ...emptyDashboardStatus, cards, jobs, queueDepth: jobs.length };
}

function reviewJobView(value: DashboardJob, cards: readonly DashboardCard[]): ControlReviewJob {
  const card = cards.find((candidate) => candidate.jobId === value.id);
  return { ...value, cancellation: card?.cancellation ?? null };
}

function queuedCard(): DashboardCard {
  return {
    kind: "QUEUED",
    lane: "Queued",
    gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
    tag: "QUEUED",
    copy: "Queued for review.",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    pullRequestUrl,
    headSha: "a".repeat(40),
    jobId: "job-7",
    cancellable: true,
    cancellation: { kind: "queued", queuedAt: "2026-10-13T00:00:00.000Z", afterAttempt: 2 },
  };
}

function fixture(
  options: {
    readonly controls?: Partial<DashboardControl>;
    readonly lifecycle?: Partial<RepositoryCliApi>;
    readonly status?: DashboardStatus;
    readonly reviews?: ControlReviewReader;
    readonly inspectCi?: (request: unknown) => Promise<CiInspection>;
  } = {},
) {
  const controls: DashboardControl = {
    status: () => options.status ?? status(),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    dismissMerged: () => "dismissed",
    submitReview: async () => ({
      status: "accepted",
      message: "Review queued.",
      repositoryId: repository.id,
      repositoryHost: "github.com",
      pullRequestNumber: 7,
    }),
    cancelQueued: async () => "cancelled",
    retry: async () => "requeued" as const,
    ...options.controls,
  };
  const lifecycle: RepositoryCliApi = {
    add: () => undefined,
    remove: () => true,
    list: () => [repository],
    status: () => undefined,
    addFromSlug: async (slug, id, defaultBranch) => ({
      repository: { ...repository, externalId: slug, id: id ?? repository.id, defaultBranch: defaultBranch ?? "main" },
      outcome: "added",
    }),
    update: async (id, patch) => ({ repository: { ...repository, id, ...patch }, outcome: "updated" }),
    ...options.lifecycle,
  };
  const dashboard = options.status ?? status();
  const reviews: ControlReviewReader = options.reviews ?? {
    repository: () => null,
    observedHead: () => null,
    list: (filter: ControlReviewFilter) =>
      dashboard.jobs
        .map((value) => reviewJobView(value, dashboard.cards))
        .filter(
          (value) =>
            (filter.repositoryId === undefined || value.repositoryId === filter.repositoryId) &&
            (filter.state === undefined || value.state === filter.state) &&
            (filter.pullRequestNumber === undefined || value.pullRequestNumber === filter.pullRequestNumber),
        )
        .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? 200)),
    get: (jobId) => {
      const value = dashboard.jobs.find((candidate) => candidate.id === jobId);
      return value === undefined ? undefined : reviewJobView(value, dashboard.cards);
    },
    attempts: () => [],
  };
  return {
    service: createControlService(controls, lifecycle, reviews, options.inspectCi),
    controls,
    lifecycle,
    reviews,
  };
}

function statusReader(overrides: Partial<ControlReviewReader> = {}): ControlReviewReader {
  const queued = job({ headSha: inspectedHead, baseSha: inspectedBase });
  return {
    repository: (host, owner, name) =>
      host === "github.com" && owner.toLowerCase() === "acme" && name.toLowerCase() === "widget"
        ? { id: repository.id, owner: "acme", name: "widget" }
        : null,
    observedHead: () => ({ sha: inspectedHead, observedAt, source: "ci_observation" as const }),
    list: (filter) =>
      [queued]
        .map((value) => reviewJobView(value, []))
        .filter(
          (value) =>
            (filter.repositoryId === undefined || value.repositoryId === filter.repositoryId) &&
            (filter.state === undefined || value.state === filter.state) &&
            (filter.pullRequestNumber === undefined || value.pullRequestNumber === filter.pullRequestNumber) &&
            (filter.headSha === undefined || value.headSha?.toLowerCase() === filter.headSha.toLowerCase()),
        )
        .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? 200)),
    get: (jobId) => (jobId === queued.id ? reviewJobView(queued, []) : undefined),
    attempts: () => [],
    ...overrides,
  };
}

async function expectControlError(
  operation: ControlOperation,
  input: Readonly<Record<string, unknown>>,
  code: ControlError["code"],
  service = fixture().service,
): Promise<void> {
  await expect(service.execute(operation, input)).rejects.toMatchObject({ code });
}

type SyntheticInspectionFailure =
  | { readonly kind: "rest"; readonly path: string; readonly status: number }
  | { readonly kind: "graphql"; readonly after: string };

function syntheticInspectionGateway(input: {
  readonly owner?: string;
  readonly name?: string;
  readonly head: string;
  readonly base: string;
}) {
  const owner = input.owner ?? "acme";
  const name = input.name ?? "widget";
  const slug = `${owner}/${name}`;
  const root = `repos/${slug}`;
  const runLink = `https://github.com/${slug}/actions/runs/23`;
  const checkName = "test (linux)";
  const completed = { status: "completed", conclusion: "success" } as const;
  const app = { id: 99, slug: "github-actions" };
  const head = input.head;
  const base = input.base;
  let attempt = 2;
  let rerunAfter: string | undefined;
  let failure: SyntheticInspectionFailure | undefined;
  let onRead: ((path: string) => void) | undefined;
  const runCalls: string[][] = [];
  const pullRequestCalls: Array<{ readonly owner: string; readonly repo: string; readonly number: number }> = [];
  let authCalls = 0;
  const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const runRecord = () => ({
    id: 23,
    head_sha: head,
    check_suite_id: 19,
    run_attempt: attempt,
    repository: { full_name: slug },
    ...completed,
  });
  const checkRecord = (id: number, job: number) => ({
    id,
    name: checkName,
    head_sha: head,
    check_suite: { id: 19 },
    app,
    details_url: `${runLink}/job/${job}`,
    ...(id === 11 ? { status: "queued", conclusion: null } : completed),
  });
  const jobRecord = (id: number, checkId: number) => ({
    id,
    head_sha: head,
    run_id: 23,
    run_attempt: attempt,
    check_run_url: `https://api.github.com/${root}/check-runs/${checkId}`,
    ...(id === 31 ? { status: "queued", conclusion: null } : completed),
  });
  const context = (id: number, job: number, status: string, conclusion: string | null) => ({
    __typename: "CheckRun",
    databaseId: id,
    name: checkName,
    status,
    conclusion,
    completedAt: conclusion === "SUCCESS" ? "2026-12-18T00:56:44Z" : null,
    detailsUrl: `${runLink}/job/${job}`,
    checkSuite: { workflowRun: { workflow: { name: "CI" } } },
  });
  const firstPage = {
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          baseRefOid: base,
          commits: {
            nodes: [
              {
                commit: {
                  id: "commit-id",
                  oid: head,
                  checkSuites: {
                    nodes: [{ status: "completed", conclusion: "success", checkRuns: { totalCount: 2 } }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  statusCheckRollup: {
                    state: "PENDING",
                    contexts: {
                      nodes: [context(11, 31, "QUEUED", null)],
                      pageInfo: { hasNextPage: true, endCursor: "next" },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
  const secondPage = {
    data: {
      node: {
        oid: head,
        statusCheckRollup: {
          state: "PENDING",
          contexts: {
            nodes: [context(12, 32, "COMPLETED", "SUCCESS")],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
  const restRecord = (path: string): unknown => {
    if (path === "check-runs/11") return checkRecord(11, 31);
    if (path === "check-runs/12") return checkRecord(12, 32);
    if (path === "check-suites/19") return { id: 19, head_sha: head, app, ...completed };
    if (path === "actions/runs/23") return runRecord();
    if (path === `actions/runs/23/attempts/${attempt}`) return runRecord();
    if (path === "actions/jobs/31") return jobRecord(31, 11);
    if (path === "actions/jobs/32") return jobRecord(32, 12);
    throw new Error(`unexpected inspection path: ${path}`);
  };
  const gateway = {
    run: async (args: readonly string[]) => {
      runCalls.push([...args]);
      if (args[0] === "pr" && args[1] === "view") {
        return result({
          number: Number(args[2]),
          author: { login: "author" },
          reviewRequests: [],
          headRefOid: head,
          baseRefOid: base,
          baseRefName: "main",
          title: "Queued check inspection",
          body: "Synthetic GitHub response fixture",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
        });
      }
      if (args[0] === "api" && args[1] === "graphql") {
        const after = args.find((arg) => arg.startsWith("after="))?.slice("after=".length);
        if (failure?.kind === "graphql" && failure.after === after)
          return result({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
        if (after === "next") return result(secondPage);
        if (after !== undefined) throw new Error(`unexpected GraphQL cursor ${after}`);
        return result(firstPage);
      }
      if (args[0] === "api" && typeof args[1] === "string" && args[1].startsWith(`${root}/`)) {
        const path = args[1].slice(root.length + 1);
        if (args.slice(2).join(" ") !== "--method GET") throw new Error("inspection must only GET");
        if (failure?.kind === "rest" && failure.path === path)
          return { exitCode: 1, stdout: "", stderr: `gh: HTTP ${failure.status}` };
        onRead?.(path);
        const record = restRecord(path);
        if (rerunAfter === path) {
          rerunAfter = undefined;
          attempt = 3;
        }
        return result(record);
      }
      throw new Error(`unexpected gh command: ${args.join(" ")}`);
    },
    getPullRequest: async (pr: { readonly owner: string; readonly repo: string; readonly number: number }) => {
      pullRequestCalls.push({ ...pr });
      return {
        number: pr.number,
        authorLogin: "author",
        requestedReviewers: [],
        headRefOid: head,
        baseRefOid: base,
        baseRefName: "main",
        title: "Queued check inspection",
        body: "Synthetic GitHub response fixture",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      };
    },
    verifyUser: async () => {
      authCalls += 1;
      throw new Error("Inspection must not authenticate");
    },
  } as unknown as GhGateway;
  return {
    gateway,
    runCalls,
    pullRequestCalls,
    root,
    runLink,
    checkName,
    get authCalls() {
      return authCalls;
    },
    get attempt() {
      return attempt;
    },
    resetCalls() {
      runCalls.length = 0;
      pullRequestCalls.length = 0;
      authCalls = 0;
    },
    resetScenario() {
      attempt = 2;
      rerunAfter = undefined;
      failure = undefined;
      onRead = undefined;
    },
    setRerunAfter(path: string | undefined) {
      rerunAfter = path;
    },
    setFailure(value: SyntheticInspectionFailure | undefined) {
      failure = value;
    },
    setOnRead(value: ((path: string) => void) | undefined) {
      onRead = value;
    },
  };
}

function seedInspectionRepository(
  repositories: Repositories,
  input: {
    readonly id: string;
    readonly owner: string;
    readonly name: string;
    readonly head: string;
    readonly base: string;
    readonly pullRequestNumber: number;
  },
) {
  const reviewConfigId = "c".repeat(64);
  const policyDigest = "d".repeat(64);
  const configured = {
    ...repository,
    id: input.id,
    externalId: `${input.owner}/${input.name}`,
    owner: input.owner,
    name: input.name,
    githubHost: "github.com",
    reviewConfigId,
    policyDigest,
    requirePassedCi: false,
    requiredCiChecks: ["test (linux)"],
  };
  repositories.upsertRepository(configured);
  const description = createDescriptionObservationV1({
    title: "Queued check inspection",
    body: "Synthetic GitHub inspection fixture",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber: input.pullRequestNumber,
    headSha: input.head,
    baseSha: input.base,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const job = repositories.recordCiAndEnqueue(input.id, input.pullRequestNumber, input.head, "PENDING", undefined, {
    baseSha: input.base,
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
  if (!job) throw new Error("Expected inspection fixture review job");
  return { configured, job };
}

test("#396 review status inspects CI only with explicit inspectCi and returns a bounded inspection", async () => {
  const requests: unknown[] = [];
  let inspection: CiInspection = confirmedInspection;
  const { service } = fixture({
    reviews: statusReader(),
    inspectCi: async (request) => {
      requests.push(request);
      return inspection;
    },
  });

  const ordinary = await service.execute("review.status", { url: pullRequestUrl });
  expect(ordinary).not.toHaveProperty("ciInspection");
  expect(requests).toEqual([]);

  const inspected = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
  expect(inspected).toMatchObject({ disposition: "queued" });
  expect((inspected as { ciInspection: unknown }).ciInspection).toEqual(confirmedInspection);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    repository: { id: repository.id, host: "github.com", owner: "acme", name: "widget" },
    pullRequestNumber: 7,
    headSha: inspectedHead,
    baseSha: inspectedBase,
    observedAt,
  });

  inspection = unknownInspection;
  const unknown = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
  expect((unknown as { ciInspection: unknown }).ciInspection).toEqual(unknownInspection);
  expect(requests).toHaveLength(2);
});

test("#396 review status rejects malformed inspectCi and reports unavailable inspection data as unknown", async () => {
  let calls = 0;
  const { service } = fixture({
    reviews: statusReader(),
    inspectCi: async () => {
      calls += 1;
      return confirmedInspection;
    },
  });
  for (const input of [
    { url: pullRequestUrl, inspectCi: "true" },
    { url: pullRequestUrl, inspectCi: 1 },
    { url: pullRequestUrl, inspectCi: null },
    { url: pullRequestUrl, inspectCi: {} },
    { url: pullRequestUrl, inspectCi: true, unexpected: true },
    { inspectCi: true },
    { url: "https://github.com/acme/widget/pull/7?token=secret", inspectCi: true },
  ])
    await expectControlError("review.status", input, "USAGE", service);
  expect(calls).toBe(0);

  // No local head or an ambiguous head leaves GitHub uninspected and reports unknown.
  for (const observedHead of [null, { sha: null, observedAt, source: "ambiguous" as const }]) {
    let headCalls = 0;
    const noHead = fixture({
      reviews: statusReader({ observedHead: () => observedHead }),
      inspectCi: async () => {
        headCalls += 1;
        return confirmedInspection;
      },
    });
    const result = await noHead.service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
    expect(result).toMatchObject({
      ciInspection: { status: "unknown", reason: null, check: null, workflowRunLink: null, message: null },
    });
    expect(headCalls).toBe(0);
  }

  // A failed inspection is unknown and does not leak upstream diagnostics.
  const rejection = fixture({
    reviews: statusReader(),
    inspectCi: async () => {
      throw new Error("GitHub 403 with token=secret-token");
    },
  });
  const rejected = await rejection.service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
  expect(rejected).toMatchObject({
    ciInspection: {
      status: "unknown",
      reason: null,
      check: null,
      workflowRunLink: null,
      message: null,
      observedAt: expect.any(String),
    },
  });
  expect(JSON.stringify(rejected)).not.toContain("secret-token");

  // An unwired inspector is an unavailable capability, like other optional controls.
  const unwired = fixture({ reviews: statusReader() });
  await expectControlError("review.status", { url: pullRequestUrl, inspectCi: true }, "UNAVAILABLE", unwired.service);
});

test("#396 review status discards a confirmation when the observed head changes during inspection", async () => {
  let head: { readonly sha: string; readonly observedAt: string; readonly source: "ci_observation" } = {
    sha: inspectedHead,
    observedAt,
    source: "ci_observation",
  };
  let calls = 0;
  const { service } = fixture({
    reviews: statusReader({ observedHead: () => head }),
    inspectCi: async () => {
      calls += 1;
      head = { sha: "c".repeat(40), observedAt: "2026-12-18T00:00:01.000Z", source: "ci_observation" };
      return confirmedInspection;
    },
  });
  const result = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
  expect(calls).toBe(1);
  expect(result).toMatchObject({
    ciInspection: { status: "unknown", reason: null, check: null, workflowRunLink: null, message: null },
  });
});

test("#396 production inspection adapter covers pagination, rerun, errors and recovery through real storage", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { configured, job } = seedInspectionRepository(repositories, {
      id: "inspect-widget",
      owner: "acme",
      name: "widget",
      head: inspectedHead,
      base: inspectedBase,
      pullRequestNumber: 7,
    });
    const synthetic = syntheticInspectionGateway({ head: inspectedHead, base: inspectedBase });
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway: synthetic.gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Review status is read only");
    };
    const service = createControlService(new Proxy({} as DashboardControl, { get: forbidden }), api, reader);
    const persistentState = () => ({
      changes: database.sqlite.query("SELECT total_changes() AS count").get(),
      jobs: database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all(),
      snapshots: database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all(),
      runs: database.sqlite.query("SELECT * FROM review_runs ORDER BY rowid").all(),
      requests: database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all(),
    });
    const pr = { owner: "acme", repo: "widget", number: 7 };
    const observeChecks = async () => {
      const checks = await getPullRequestGraphQlChecks(synthetic.gateway.run, pr, inspectedHead);
      return {
        checks,
        rollupState: checks.rollupState,
        running: checks.map(({ name, state, running }) => ({ name, state, running })),
        status: evaluateCi(configured, inspectedHead, inspectedBase, checks).status,
        fingerprint: ciAuthorizationFingerprint(configured, inspectedHead, inspectedBase, checks),
      };
    };
    synthetic.resetScenario();
    const checksBefore = await observeChecks();
    expect(checksBefore.running).toEqual([
      { name: synthetic.checkName, state: "QUEUED", running: true },
      { name: synthetic.checkName, state: "SUCCESS", running: false },
    ]);
    expect(checksBefore.status).toBe("PENDING");
    synthetic.resetCalls();
    const stateBefore = persistentState();
    const restPaths = () =>
      synthetic.runCalls
        .filter((args) => typeof args[1] === "string" && args[1].startsWith(`${synthetic.root}/`))
        .map((args) => args[1]!.slice(synthetic.root.length + 1));
    const graphqlCursors = () =>
      synthetic.runCalls
        .filter((args) => args[0] === "api" && args[1] === "graphql")
        .map((args) => args.find((arg) => arg.startsWith("after=")) ?? "initial");
    const expectReadOnlyCalls = () => {
      for (const args of synthetic.runCalls) {
        if (args[0] === "api" && args[1] === "graphql") {
          expect(args.some((arg) => arg.startsWith("query="))).toBeTrue();
          expect(args.join(" ").toLowerCase()).not.toContain("mutation");
        } else {
          expect(args[0]).toBe("api");
          expect(args[1]?.startsWith(`${synthetic.root}/`)).toBeTrue();
          expect(args.slice(2)).toEqual(["--method", "GET"]);
        }
      }
      expect(synthetic.authCalls).toBe(0);
    };
    synthetic.resetCalls();
    const ordinary = await service.execute("review.status", { url: pullRequestUrl });
    expect(ordinary).not.toHaveProperty("ciInspection");
    expect(ordinary).toMatchObject({ disposition: "queued", currentJob: { id: job.id, baseSha: inspectedBase } });
    expect(synthetic.runCalls).toEqual([]);
    expect(synthetic.pullRequestCalls).toEqual([]);
    expect(synthetic.authCalls).toBe(0);
    const requestObservedAt = (ordinary as { observedHead: { observedAt: string } }).observedHead.observedAt;
    const confirmed = {
      status: "confirmed",
      reason: "queued_check_in_successful_actions_attempt",
      check: { name: synthetic.checkName, link: `${synthetic.runLink}/job/31` },
      workflowRunLink: synthetic.runLink,
      observedAt: requestObservedAt,
      message: ciMessage,
    };
    const unknown = {
      status: "unknown",
      reason: null,
      check: null,
      workflowRunLink: null,
      observedAt: requestObservedAt,
      message: null,
    };
    const inspectionOf = (result: unknown) => (result as { readonly ciInspection?: unknown }).ciInspection;
    const expectConfirmedCalls = (attemptNumber = 2) => {
      expect(restPaths()).toEqual([
        "check-runs/11",
        "check-suites/19",
        "actions/runs/23",
        `actions/runs/23/attempts/${attemptNumber}`,
        "check-runs/12",
        "actions/jobs/32",
        "actions/jobs/31",
        "actions/runs/23",
      ]);
      expect(graphqlCursors()).toEqual(["initial", "after=next", "initial", "after=next"]);
      expect(synthetic.pullRequestCalls).toHaveLength(2);
      expect(synthetic.pullRequestCalls[0]).toEqual(pr);
      expectReadOnlyCalls();
    };
    synthetic.resetScenario();
    synthetic.resetCalls();
    const confirmedResult = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
    expect(confirmedResult).toMatchObject({ disposition: "queued" });
    expect(inspectionOf(confirmedResult)).toEqual(confirmed);
    expectConfirmedCalls();
    expect(persistentState()).toEqual(stateBefore);

    synthetic.resetScenario();
    synthetic.setRerunAfter("actions/jobs/31");
    synthetic.resetCalls();
    const rerun = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
    expect(inspectionOf(rerun)).toEqual(unknown);
    expect(synthetic.attempt).toBe(3);
    expectReadOnlyCalls();
    expect(persistentState()).toEqual(stateBefore);
    synthetic.resetCalls();
    const rerunRecovered = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
    expect(inspectionOf(rerunRecovered)).toEqual(confirmed);
    expectConfirmedCalls(3);

    const failures: readonly { readonly failure: SyntheticInspectionFailure }[] = [
      { failure: { kind: "rest", path: "actions/jobs/32", status: 404 } },
      { failure: { kind: "rest", path: "check-suites/19", status: 429 } },
      { failure: { kind: "rest", path: "actions/runs/23", status: 502 } },
      { failure: { kind: "graphql", after: "next" } },
    ];
    for (const { failure } of failures) {
      synthetic.resetScenario();
      synthetic.setFailure(failure);
      synthetic.resetCalls();
      const failed = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
      expect(inspectionOf(failed)).toEqual(unknown);
      expectReadOnlyCalls();
      expect(persistentState()).toEqual(stateBefore);
      if (failure.kind === "rest") expect(restPaths().at(-1)).toBe(failure.path);
      else expect(graphqlCursors()).toEqual(["initial", "after=next"]);
      synthetic.setFailure(undefined);
      synthetic.resetCalls();
      const recovered = await service.execute("review.status", { url: pullRequestUrl, inspectCi: true });
      expect(inspectionOf(recovered)).toEqual(confirmed);
      expectConfirmedCalls();
      expect(persistentState()).toEqual(stateBefore);
    }

    synthetic.resetScenario();
    synthetic.resetCalls();
    const ordinaryAfter = await service.execute("review.status", { url: pullRequestUrl });
    expect(ordinaryAfter).toEqual(ordinary);
    expect(synthetic.runCalls).toEqual([]);
    expect(synthetic.pullRequestCalls).toEqual([]);
    expect(synthetic.authCalls).toBe(0);
    const checksAfter = await observeChecks();
    expect(checksAfter).toEqual(checksBefore);
    synthetic.resetCalls();
    expect(persistentState()).toEqual(stateBefore);
    expect(reader.get(job.id)).toMatchObject({
      id: job.id,
      state: "QUEUED",
      headSha: inspectedHead,
      baseSha: inspectedBase,
    });
  } finally {
    database.close();
  }
});

test("#396 production inspection adapter invalidates evidence when the review request clears mid-read", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { configured, job } = seedInspectionRepository(repositories, {
      id: "inspect-clear",
      owner: "acme",
      name: "inspect-clear",
      head: inspectedHead,
      base: inspectedBase,
      pullRequestNumber: 7,
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: inspectedHead,
      source: "poll",
    });
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run(new Date(Date.now() + 60_000).toISOString(), configured.id, 7);
    const reader = createControlReviewReader(database);
    const synthetic = syntheticInspectionGateway({
      owner: "acme",
      name: "inspect-clear",
      head: inspectedHead,
      base: inspectedBase,
    });
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway: synthetic.gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const forbidden = () => {
      throw new Error("Review status is read only");
    };
    const service = createControlService(new Proxy({} as DashboardControl, { get: forbidden }), api, reader);
    const url = "https://github.com/acme/inspect-clear/pull/7";
    const inspectionOf = (result: unknown) => (result as { readonly ciInspection?: unknown }).ciInspection;
    expect(await service.execute("review.status", { url })).toMatchObject({
      disposition: "queued",
      observedHead: { sha: inspectedHead, source: "request_observation" },
      currentJob: { id: job.id },
    });
    const storedJob = reader.get(job.id);
    synthetic.resetCalls();
    const confirmed = await service.execute("review.status", { url, inspectCi: true });
    expect(inspectionOf(confirmed)).toMatchObject({
      status: "confirmed",
      reason: "queued_check_in_successful_actions_attempt",
      check: { name: synthetic.checkName, link: `${synthetic.runLink}/job/31` },
      workflowRunLink: synthetic.runLink,
      message: ciMessage,
    });
    expect(synthetic.authCalls).toBe(0);
    synthetic.resetScenario();
    synthetic.resetCalls();
    synthetic.setOnRead((path) => {
      if (path === "check-runs/11")
        repositories.clearReviewRequest(configured.id, 7, "review_request_removed", inspectedHead, "assignment");
    });
    const inspected = await service.execute("review.status", { url, inspectCi: true });
    expect(synthetic.runCalls.some((args) => args[1] === `${synthetic.root}/check-runs/11`)).toBeTrue();
    expect(synthetic.authCalls).toBe(0);
    expect(
      database.sqlite
        .query(
          "SELECT cleared_at, cleared_reason FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(configured.id, 7),
    ).toMatchObject({ cleared_at: expect.any(String), cleared_reason: "review_request_removed" });
    expect(inspectionOf(inspected)).toMatchObject({
      status: "unknown",
      reason: null,
      check: null,
      workflowRunLink: null,
      message: null,
      observedAt: expect.any(String),
    });
    const ordinary = await service.execute("review.status", { url });
    expect(ordinary).not.toHaveProperty("ciInspection");
    expect(ordinary).toMatchObject({
      disposition: "queued",
      observedHead: { sha: inspectedHead, source: "request_observation" },
      currentJob: { id: job.id },
    });
    expect(reader.get(job.id)).toEqual(storedJob);
  } finally {
    database.close();
  }
});

test("repo show exposes safe durable webhook reconciliation status", async () => {
  const base = fixture();
  const runtime = {};
  const { service } = fixture({
    controls: {
      repositories: {
        list: base.lifecycle.list,
        add: base.lifecycle.add,
        remove: base.lifecycle.remove,
        status: (id) => {
          expect(id).toBe(repository.id);
          return runtime;
        },
      },
    },
  });
  expect(await service.execute("repo.show", { id: repository.id })).toEqual({ ...repository, runtime });
});

test("status and manual review request return dashboard projections without claiming completion", async () => {
  const queued = job();
  let submittedUrl = "";
  const { service } = fixture({
    status: status([queued], [queuedCard()]),
    controls: {
      submitReview: async (url) => {
        submittedUrl = url;
        return {
          status: "accepted",
          jobId: queued.id,
          message: `Review queued (job ${queued.id}).`,
          repositoryId: repository.id,
          repositoryHost: "github.com",
          pullRequestNumber: 7,
        };
      },
    },
  });

  expect(await service.execute("status", {})).toEqual(status([queued], [queuedCard()]));
  expect(await service.execute("review.request", { url: pullRequestUrl })).toEqual({
    outcome: "accepted",
    jobId: queued.id,
    message: `Review queued (job ${queued.id}).`,
    jobs: [{ ...queued, cancellation: { kind: "queued", queuedAt: queued.requestedAt, afterAttempt: 2 } }],
  });
  expect(submittedUrl).toBe(pullRequestUrl);
  const answered = (status: "live" | "closed" | "publication_unresolved" | "stale", message: string) =>
    fixture({
      controls: {
        submitReview: async () => ({
          status,
          ...(status === "live" ? { jobId: "job-live", jobState: "RUNNING" as const } : {}),
          message,
          repositoryId: repository.id,
          repositoryHost: "github.com",
          pullRequestNumber: 7,
        }),
      },
    }).service;
  // A live review answers the request; it is not an error.
  expect(
    await answered("live", "A review of this pull request is already running (job job-live).").execute(
      "review.request",
      { url: pullRequestUrl },
    ),
  ).toEqual({
    outcome: "live",
    jobId: "job-live",
    message: "A review of this pull request is already running (job job-live).",
    jobs: [],
  });
  // A request that queued nothing for a known reason is a CONFLICT that names it.
  for (const outcome of ["closed", "publication_unresolved", "stale"] as const)
    await expect(
      answered(outcome, `Nothing was queued because ${outcome}.`).execute("review.request", { url: pullRequestUrl }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: `Nothing was queued because ${outcome}. (${outcome})` });
  await expectControlError(
    "review.request",
    { url: "https://github.com/acme/widget/pull/7?token=secret" },
    "USAGE",
    service,
  );
  await expectControlError("status", { unexpected: true }, "USAGE", service);
});

test("review request reports downstream TypeError as a sanitized server failure", async () => {
  const privateText = "private pull request text and unrecognized sensitive value";
  const failure = new TypeError(privateText);
  let calls = 0;
  const { service } = fixture({
    controls: {
      submitReview: async () => {
        calls += 1;
        throw failure;
      },
    },
  });
  const token = "0123456789abcdef0123456789abcdef";
  const logs: string[] = [];
  const logger = new StructuredLogger({ write: (entry) => logs.push(entry) });
  const handler = createControlHandler({
    token,
    service,
    diagnose: (component, error) => logger.error("control failure", { component, error }),
  });
  const response = await handler(
    new Request("http://localhost/control/v1", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ operation: "review.request", input: { url: pullRequestUrl } }),
    }),
  );
  expect(calls).toBe(1);
  expect(response.status).toBe(500);
  const body = (await response.json()) as {
    ok: false;
    error: { code: string; message: string; diagnosticId?: string };
  };
  expect(logs).toHaveLength(1);
  const logged = logs.join("\n");
  expect(logged).not.toContain(privateText);
  const diagnosticId = diagnosticIdFrom(logged);
  // Exact shape pin: only the generic failure and its correlation id reach the caller.
  expect(body).toEqual({ ok: false, error: { code: "FAILED", message: "Control operation failed", diagnosticId } });
  // The client-facing id must appear on the server log line together with the cause identity.
  expect(logged).toContain(diagnosticId);
  expect(logged).toContain("caused by TypeError at ");
  const preserved = await service.execute("review.request", { url: pullRequestUrl }).catch((error: unknown) => error);
  expect(preserved).toBeInstanceOf(Error);
  expect((preserved as Error).cause).toBe(failure);
  expect(calls).toBe(2);
});

test("review request distinguishes invalid targets from downstream and configuration failures", async () => {
  let calls = 0;
  const failure = new TypeError("downstream failure");
  const service = fixture({
    controls: {
      submitReview: async () => {
        calls += 1;
        throw failure;
      },
    },
  }).service;
  for (const url of ["not a URL", "http://github.com/acme/widget/pull/7", `${pullRequestUrl}?secret=value`]) {
    await expectControlError("review.request", { url }, "USAGE", service);
  }
  expect(calls).toBe(0);
  await expect(service.execute("review.request", { url: pullRequestUrl })).rejects.toThrow("Review submission failed");
  expect(calls).toBe(1);

  const unconfigured = fixture({
    controls: {
      submitReview: async () => {
        manualGitHubReviewIntent(pullRequestUrl, "dashboard", []);
        throw new Error("unexpected admission");
      },
    },
  }).service;
  await expectControlError("review.request", { url: pullRequestUrl }, "USAGE", unconfigured);
  const unbound = fixture({
    controls: {
      submitReview: async () => {
        throw new GitHubReviewTargetError("repository host no longer matches");
      },
    },
  }).service;
  await expectControlError("review.request", { url: pullRequestUrl }, "USAGE", unbound);

  const invalidConfig = fixture({
    controls: {
      submitReview: async () => {
        manualGitHubReviewIntent(pullRequestUrl, "dashboard", [
          { id: repository.id, externalId: repository.externalId, githubHost: "github.com", reviewConfigId: "" },
        ]);
        throw new Error("unexpected admission");
      },
    },
  }).service;
  await expect(invalidConfig.execute("review.request", { url: pullRequestUrl })).rejects.toThrow(
    "Review submission failed",
  );
  const unavailable = new ControlError("UNAVAILABLE", "temporarily unavailable");
  const transient = fixture({
    controls: {
      submitReview: async () => {
        throw unavailable;
      },
    },
  }).service;
  await expect(transient.execute("review.request", { url: pullRequestUrl })).rejects.toBe(unavailable);
});

test("status omits raw worker diagnostics while retaining safe completion codes", async () => {
  const diagnostic = "Authorization: Bearer provider-secret-123";
  const failed = job({ state: "FAILED", error: diagnostic, completionCode: "runtime_failure" });
  const inactive: DashboardCard = {
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "FAILED",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    pullRequestUrl,
    headSha: "a".repeat(40),
    cancellable: false,
    reason: diagnostic,
    error: diagnostic,
  };
  const { service } = fixture({ status: status([failed], [inactive]) });

  const result = await service.execute("status", {});
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain(diagnostic);
  expect(result).toMatchObject({
    jobs: [{ id: failed.id, state: "FAILED", completionCode: "runtime_failure" }],
    cards: [{ kind: "INACTIVE", tag: "FAILED", reason: "FAILED" }],
  });
});

test("manual review response uses repository and pull-request identity, not raw URL spelling", async () => {
  const completed = job({ id: "job-done", state: "COMPLETED", pullRequestUrl });
  const { service } = fixture({
    status: status([completed]),
    controls: {
      submitReview: async () => ({
        status: "live",
        jobId: "job-done",
        jobState: "RUNNING",
        message: "A review of this pull request is already running (job job-done).",
        repositoryId: repository.id,
        repositoryHost: "github.com",
        pullRequestNumber: 7,
      }),
    },
  });
  expect(await service.execute("review.request", { url: "https://GITHUB.com/ACME/WIDGET/pull/7/" })).toEqual({
    outcome: "live",
    jobId: "job-done",
    message: "A review of this pull request is already running (job job-done).",
    jobs: [{ ...completed, cancellation: null }],
  });
});

test("manual review response excludes durable jobs whose output host differs from the requested host", async () => {
  const wrongHost = reviewJobView(job({ pullRequestUrl: "https://github.com.enterprise/acme/widget/pull/7" }), []);
  const { service } = fixture({
    reviews: {
      repository: () => null,
      observedHead: () => null,
      list: (filter) => {
        expect(filter).toEqual({ repositoryId: repository.id, pullRequestNumber: 7 });
        return [wrongHost];
      },
      get: () => undefined,
      attempts: () => {
        throw new Error("Unexpected review attempt read");
      },
    },
  });
  expect(await service.execute("review.request", { url: pullRequestUrl })).toEqual({
    outcome: "accepted",
    message: "Review queued.",
    jobs: [],
  });
});

test("review list filters actual job states and show exposes cancellation identity only from a matching card", async () => {
  const queued = job();
  const completed = job({ id: "job-done", state: "COMPLETED", cancellable: false });
  const { service } = fixture({ status: status([queued, completed], [queuedCard()]) });

  expect(await service.execute("review.list", { repositoryId: repository.id, state: "QUEUED" })).toEqual([
    { ...queued, cancellation: { kind: "queued", queuedAt: queued.requestedAt, afterAttempt: 2 } },
  ]);
  expect(await service.execute("review.show", { jobId: "job-done" })).toEqual({ ...completed, cancellation: null });
  await expectControlError("review.show", { jobId: "missing" }, "NOT_FOUND", service);
  await expectControlError("review.list", { state: "ACTIVE" }, "USAGE", service);
  await expectControlError("review.list", { unknown: true }, "USAGE", service);
  await expectControlError("review.list", { repositoryId: undefined }, "USAGE", service);
});

test("review list forwards only public repository, state, and pagination filters exactly", async () => {
  const filters: ControlReviewFilter[] = [];
  const rows = [reviewJobView(job({ state: "COMPLETED" }), [])];
  const reviews: ControlReviewReader = {
    repository: () => null,
    observedHead: () => null,
    list: (filter) => {
      filters.push(filter);
      return rows;
    },
    get: () => undefined,
    attempts: () => {
      throw new Error("Unexpected review attempt read");
    },
  };
  const { service } = fixture({ reviews });
  expect(
    await service.execute("review.list", {
      repositoryId: repository.id,
      state: "COMPLETED",
      limit: 17,
      offset: 34,
    }),
  ).toBe(rows);
  expect(filters).toEqual([
    {
      repositoryId: repository.id,
      state: "COMPLETED",
      limit: 17,
      offset: 34,
    },
  ]);
  for (const invalid of [
    { limit: 0 },
    { limit: 501 },
    { offset: -1 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { pullRequestNumber: 7 },
  ])
    await expectControlError("review.list", invalid, "USAGE", service);
});

test("#057reg review attempts refuses explicit null paging while omitted paging still defaults", async () => {
  const filters: ControlReviewAttemptFilter[] = [];
  const { service } = fixture({
    reviews: {
      repository: () => null,
      observedHead: () => null,
      list: () => {
        throw new Error("Unexpected review list read");
      },
      get: () => undefined,
      attempts: (filter) => {
        filters.push(filter);
        return [];
      },
    },
  });
  // Omission is the only way to ask for the default page.
  expect(await service.execute("review.attempts", {})).toEqual([]);
  expect(await service.execute("review.attempts", { jobId: "job-7", limit: 25, offset: 50 })).toEqual([]);
  expect(filters).toEqual([
    { limit: reviewAttemptsDefaultLimit, offset: 0 },
    { jobId: "job-7", limit: 25, offset: 50 },
  ]);
  // An explicit null is a malformed value, not an omitted one.
  for (const invalid of [
    { limit: null },
    { offset: null },
    { limit: null, offset: null },
    { jobId: "job-7", limit: null },
    { jobId: "job-7", limit: 25, offset: null },
  ])
    await expectControlError("review.attempts", invalid, "USAGE", service);
  expect(filters).toHaveLength(2);
});

test("#057reg merged review dismissal requires and forwards the card's submittedAt", async () => {
  const calls: unknown[][] = [];
  const { service } = fixture({
    controls: {
      dismissMerged: (...args: unknown[]) => {
        calls.push(args);
        return "dismissed" as const;
      },
    },
  });
  const head = "a".repeat(40);
  const submittedAt = "2026-08-21T00:00:00.000Z";
  const current = { repositoryId: repository.id, pullRequestNumber: 7, headSha: head, submittedAt };
  expect(await service.execute("review.dismiss", { kind: "merged", target: current })).toEqual({
    status: "dismissed",
    kind: "merged",
    target: current,
  });
  expect(calls).toEqual([[repository.id, 7, head, submittedAt]]);
  // A target saved before the card carried its generation (no submittedAt) is refused, not resolved
  // against whatever merged snapshot is newest now.
  const { submittedAt: _omitted, ...legacy } = current;
  for (const target of [
    legacy,
    { ...current, submittedAt: "" },
    { ...current, submittedAt: " 2026-08-21T00:00:00.000Z" },
    { ...current, submittedAt: 1_755_734_400_000 },
    { ...current, submittedAt: null },
    { ...current, dismissalEpoch: submittedAt },
    // #329: the dashboard's timestamp rule; malformed input is USAGE, never the adapter's stale CONFLICT.
    { ...current, submittedAt: "not-a-time" },
    { ...current, submittedAt: "2026-13-01T00:00:00.000Z" },
    { ...current, submittedAt: "x".repeat(65) },
  ])
    await expectControlError("review.dismiss", { kind: "merged", target }, "USAGE", service);
  expect(calls).toHaveLength(1);
});

test("#329 review dismiss reports each kind's adapter replay as already_dismissed, distinct from a fresh dismissal", async () => {
  const head = "a".repeat(40);
  const targets = {
    completed: {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      submittedAt: "2026-08-21T00:00:00.000Z",
      dismissalEpoch: "2026-08-20T00:00:00.000Z",
    },
    stopped: { jobId: "job-7", stopToken: "stop-7" },
    merged: {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      submittedAt: "2026-08-21T00:00:00.000Z",
    },
  } as const;
  let outcome: "dismissed" | "already_dismissed" | "not_found" | "conflict" = "dismissed";
  const calls: string[] = [];
  const { service } = fixture({
    controls: {
      dismissCompleted: () => {
        calls.push("completed");
        return outcome;
      },
      dismissStopped: () => {
        calls.push("stopped");
        return outcome;
      },
      dismissMerged: () => {
        calls.push("merged");
        return outcome;
      },
    },
  });
  for (const kind of ["completed", "stopped", "merged"] as const) {
    const target = targets[kind];
    outcome = "dismissed";
    expect(await service.execute("review.dismiss", { kind, target })).toEqual({ status: "dismissed", kind, target });
    outcome = "already_dismissed";
    expect(await service.execute("review.dismiss", { kind, target })).toEqual({
      status: "already_dismissed",
      kind,
      target,
    });
    // Already handled never masks a stale or unknown identity.
    outcome = "conflict";
    await expectControlError("review.dismiss", { kind, target }, "CONFLICT", service);
    outcome = "not_found";
    await expectControlError("review.dismiss", { kind, target }, "NOT_FOUND", service);
  }
  expect(calls).toEqual([
    ...Array<string>(4).fill("completed"),
    ...Array<string>(4).fill("stopped"),
    ...Array<string>(4).fill("merged"),
  ]);
});

test("review list accepts public BLOCKED while rejecting card-only and malformed states", async () => {
  const filters: ControlReviewFilter[] = [];
  const { service } = fixture({
    reviews: {
      repository: () => null,
      observedHead: () => null,
      get: () => undefined,
      list: (filter) => {
        filters.push(filter);
        return [];
      },
      attempts: () => {
        throw new Error("Unexpected review attempt read");
      },
    },
  });
  expect(await service.execute("review.list", { state: "BLOCKED" })).toEqual([]);
  expect(filters).toEqual([{ state: "BLOCKED" }]);
  for (const state of ["CONFLICTING", "blocked", " BLOCKED", "BLOCKED ", null, undefined, 1]) {
    await expectControlError("review.list", { state }, "USAGE", service);
  }
  expect(filters).toEqual([{ state: "BLOCKED" }]);
});

test("review cancellation requires exactly one durable identity and maps stale outcomes", async () => {
  const executions: Array<readonly [string, number]> = [];
  const queuedIdentities: Array<readonly [string, string, number]> = [];
  const { service } = fixture({
    controls: {
      cancel: async (id, attempt) => {
        executions.push([id, attempt]);
        return "cancelled";
      },
      cancelQueued: async (id, queuedAt, afterAttempt) => {
        queuedIdentities.push([id, queuedAt, afterAttempt]);
        return "cancelled";
      },
    },
  });

  expect(await service.execute("review.cancel", { jobId: "job-7", attempt: 3 })).toEqual({
    status: "cancelled",
    jobId: "job-7",
  });
  expect(
    await service.execute("review.cancel", {
      jobId: "job-7",
      queuedAt: "2026-10-13T00:00:00.000Z",
      afterAttempt: 2,
    }),
  ).toEqual({ status: "cancelled", jobId: "job-7" });
  expect(executions).toEqual([["job-7", 3]]);
  expect(queuedIdentities).toEqual([["job-7", "2026-10-13T00:00:00.000Z", 2]]);

  const terminal = fixture({ controls: { cancel: async () => "terminal" } }).service;
  await expect(terminal.execute("review.cancel", { jobId: "job-7", attempt: 1 })).rejects.toMatchObject({
    code: "CONFLICT",
    message: expect.stringContaining("refresh review show"),
  });
  const missing = fixture({ controls: { cancel: async () => "not_found" } }).service;
  await expectControlError("review.cancel", { jobId: "job-7", attempt: 1 }, "NOT_FOUND", missing);
  const queuedInput = { jobId: "job-7", queuedAt: "2026-10-13T00:00:00.000Z", afterAttempt: 2 };
  const queuedTerminal = fixture({ controls: { cancelQueued: async () => "terminal" } }).service;
  await expectControlError("review.cancel", queuedInput, "CONFLICT", queuedTerminal);
  const queuedMissing = fixture({ controls: { cancelQueued: async () => "not_found" } }).service;
  await expectControlError("review.cancel", queuedInput, "NOT_FOUND", queuedMissing);
  await expectControlError("review.cancel", { jobId: "job-7", attempt: 0 }, "USAGE", service);
  await expectControlError(
    "review.cancel",
    { jobId: "job-7", attempt: 1, queuedAt: "2026-10-13T00:00:00.000Z", afterAttempt: 2 },
    "USAGE",
    service,
  );
});

test("a refused retry is a CONFLICT that names its reason, never a successful result", async () => {
  for (const outcome of [
    "terminal",
    "blocked_publication_committed",
    "blocked_publication_unresolved",
    "blocked_closed",
    "blocked_stale",
  ] as const) {
    const { service } = fixture({ status: status([job()]), controls: { retry: async () => outcome } });
    const refused = await service.execute("review.retry", { jobId: "job-7" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ControlError);
    expect(refused).toMatchObject({ code: "CONFLICT", message: expect.stringContaining(outcome) });
  }
  const { service } = fixture({ status: status([job()]), controls: { retry: async () => "requeued" as const } });
  expect(await service.execute("review.retry", { jobId: "job-7" })).toEqual({ outcome: "requeued" });
  await expectControlError("review.retry", { jobId: "absent" }, "NOT_FOUND", service);
  const unknown = fixture({ status: status([job()]), controls: { retry: async () => "not_found" as const } });
  await expectControlError("review.retry", { jobId: "job-7" }, "NOT_FOUND", unknown.service);
});

test("review priority changes a queued job by id or pull-request URL and maps refusals", async () => {
  const updates: Array<readonly [string, number]> = [];
  const filters: ControlReviewFilter[] = [];
  const jobs = [job(), job({ id: "job-8", pullRequestNumber: 8, state: "RUNNING", cancellable: false })];
  const reviews: ControlReviewReader = {
    repository: (host, owner, name) =>
      host === "github.com" && `${owner}/${name}`.toLowerCase() === "acme/widget"
        ? { id: repository.id, owner: "acme", name: "widget" }
        : null,
    observedHead: () => null,
    list: (filter) => {
      filters.push(filter);
      return jobs
        .filter(
          (value) =>
            value.repositoryId === filter.repositoryId &&
            value.pullRequestNumber === filter.pullRequestNumber &&
            value.state === filter.state,
        )
        .map((value) => reviewJobView(value, []));
    },
    get: (jobId) => {
      const value = jobs.find((candidate) => candidate.id === jobId);
      return value === undefined ? undefined : reviewJobView(value, []);
    },
    attempts: () => {
      throw new Error("Unexpected review attempt read");
    },
  };
  const { service } = fixture({
    reviews,
    controls: {
      setPriority: (jobId, priority) => {
        updates.push([jobId, priority]);
        return jobId === "job-7" ? "updated" : jobId === "job-8" ? "conflict" : "not_found";
      },
    },
  });

  expect(await service.execute("review.priority", { jobId: "job-7", priority: -100 })).toEqual({
    status: "updated",
    jobId: "job-7",
    priority: -100,
  });
  expect(
    await service.execute("review.priority", { url: "https://github.com/ACME/Widget/pull/7", priority: 100 }),
  ).toEqual({ status: "updated", jobId: "job-7", priority: 100 });
  expect(filters).toEqual([{ repositoryId: repository.id, pullRequestNumber: 7, state: "QUEUED", limit: 1 }]);
  expect(updates).toEqual([
    ["job-7", -100],
    ["job-7", 100],
  ]);

  await expect(service.execute("review.priority", { jobId: "job-8", priority: 0 })).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Review job job-8 is RUNNING; only a queued review's priority can be changed",
  });
  await expect(
    service.execute("review.priority", { url: "https://github.com/acme/widget/pull/8", priority: 0 }),
  ).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("already running (job job-8)") });
  await expect(service.execute("review.priority", { jobId: "missing", priority: 0 })).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "Review job missing was not found",
  });
  for (const unqueued of ["https://github.com/acme/widget/pull/9", "https://github.com/other/tool/pull/7"])
    await expect(service.execute("review.priority", { url: unqueued, priority: 0 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringMatching(/^No review of .+#\d+ is queued$/),
    });
  const attempted = updates.length;
  for (const invalid of [
    { jobId: "job-7" },
    { priority: 0 },
    { jobId: "job-7", url: pullRequestUrl, priority: 0 },
    { jobId: "job-7", priority: 101 },
    { jobId: "job-7", priority: -101 },
    { jobId: "job-7", priority: 1.5 },
    { jobId: "job-7", priority: "50" },
    { jobId: " job-7", priority: 0 },
    { url: "https://github.com/acme/widget", priority: 0 },
  ])
    await expectControlError("review.priority", invalid, "USAGE", service);
  expect(updates).toHaveLength(attempted);
});

test("repository operations validate before delegation and report removal as removed", async () => {
  const calls: string[] = [];
  const { service } = fixture({
    lifecycle: {
      addFromSlug: async (slug, id, defaultBranch) => {
        calls.push(`add:${slug}:${id ?? ""}:${defaultBranch ?? ""}`);
        return {
          repository: { ...repository, externalId: slug, id: id ?? slug, defaultBranch: defaultBranch ?? "main" },
          outcome: "pending",
        };
      },
      update: async (id) => {
        calls.push(`update:${id}`);
        return { repository, outcome: "pending" };
      },
      remove: (id) => {
        calls.push(`remove:${id}`);
        return id === repository.id;
      },
    },
  });

  expect(await service.execute("repo.list", {})).toEqual([repository]);
  expect(await service.execute("repo.show", { id: repository.id })).toEqual(repository);
  expect(
    await service.execute("repo.add", { slug: "acme/widget", id: "custom/id", defaultBranch: "release/next" }),
  ).toEqual({
    repository: { ...repository, id: "custom/id", defaultBranch: "release/next" },
    outcome: "pending",
  });
  expect(
    await service.execute("repo.update", { id: repository.id, patch: { enabled: false, ciSource: "rest_check_runs" } }),
  ).toEqual({
    repository,
    outcome: "pending",
  });
  expect(await service.execute("repo.update", { id: repository.id, patch: { autoSelfReview: false } })).toEqual({
    repository,
    outcome: "pending",
  });
  expect(await service.execute("repo.update", { id: repository.id, patch: { prNotices: false } })).toEqual({
    repository,
    outcome: "pending",
  });
  expect(await service.execute("repo.remove", { id: repository.id })).toEqual({
    status: "removed",
    id: repository.id,
  });
  expect(calls).toEqual([
    "add:acme/widget:custom/id:release/next",
    `update:${repository.id}`,
    `update:${repository.id}`,
    `update:${repository.id}`,
    `remove:${repository.id}`,
  ]);

  await expectControlError("repo.show", { id: "absent" }, "NOT_FOUND", service);
  await expectControlError("repo.update", { id: "absent", patch: { enabled: false } }, "NOT_FOUND", service);
  await expectControlError("repo.remove", { id: "absent" }, "NOT_FOUND", service);
  await expectControlError("repo.add", { slug: "acme/widget", force: true }, "USAGE", service);
  await expectControlError(
    "repo.update",
    { id: repository.id, patch: { enabled: false, secret: "no" } },
    "USAGE",
    service,
  );
  await expectControlError(
    "repo.update",
    { id: repository.id, patch: { requiredCiChecks: ["build", "build"] } },
    "USAGE",
    service,
  );
  await expectControlError("repo.update", { id: repository.id, patch: { prNotices: "false" } }, "USAGE", service);
  expect(calls).toEqual([
    "add:acme/widget:custom/id:release/next",
    `update:${repository.id}`,
    `update:${repository.id}`,
    `update:${repository.id}`,
    `remove:${repository.id}`,
    "remove:absent",
  ]);
});

test("repository policy updates reject the retired key and delegate automatic self-review scheduling", async () => {
  const patches: unknown[] = [];
  const { service } = fixture({
    lifecycle: {
      update: async (_id, patch) => {
        patches.push(patch);
        return { repository: { ...repository, ...patch }, outcome: "updated" };
      },
    },
  });

  for (const patch of [
    { commentOnSelfReview: false },
    { commentOnSelfReview: true },
    { autoSelfReview: false, commentOnSelfReview: true },
    { autoSelfReview: true, commentOnSelfReview: false },
    { autoSelfReview: "false" },
  ]) {
    await expectControlError("repo.update", { id: repository.id, patch }, "USAGE", service);
  }
  expect(patches).toEqual([]);

  for (const autoSelfReview of [false, true]) {
    expect(await service.execute("repo.update", { id: repository.id, patch: { autoSelfReview } })).toEqual({
      repository: { ...repository, autoSelfReview },
      outcome: "updated",
    });
  }
  expect(patches).toEqual([{ autoSelfReview: false }, { autoSelfReview: true }]);
});

test("control onboarding persists managed-owner repositories using canonical gateway metadata", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const calls: string[][] = [];
    const gateway = {
      run: async (args: string[]) => {
        calls.push(args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ full_name: args[1]!.slice("repos/".length), default_branch: "main" }),
          stderr: "",
        };
      },
    } as unknown as GhGateway;
    const lifecycle = createProductionRepositoryCliApi({
      config: { providers: { github: { apiUrl: "https://api.github.com" } } },
      repositories,
      gateway,
      webhookUrl: "https://parang.example/webhook",
      webhookSecret: "secret",
    });
    const base = fixture();
    const service = createControlService(base.controls, lifecycle, base.reviews);
    for (const owner of ["mona-cat_octo", "octo_admin", `${"a".repeat(37)}_b`]) {
      const slug = `${owner}/widget`;
      expect(await service.execute("repo.add", { slug })).toMatchObject({
        outcome: "added",
        repository: { externalId: slug, owner, name: "widget" },
      });
      expect(repositories.listRepositories()).toContainEqual(expect.objectContaining({ externalId: slug, owner }));
    }
    expect(calls.map((args) => args[1])).toEqual([
      "repos/mona-cat_octo/widget",
      "repos/octo_admin/widget",
      `repos/${"a".repeat(37)}_b/widget`,
    ]);
    for (const slug of [
      "octo.admin/widget",
      "octo_admin%2Fother/widget",
      "octo_admin/../widget",
      `${"a".repeat(38)}_b/widget`,
    ]) {
      await expectControlError("repo.add", { slug }, "USAGE", service);
    }
    expect(calls).toHaveLength(3);
  } finally {
    database.close();
  }
});

test("optional repository onboarding and policy capabilities fail as unavailable", async () => {
  const base = fixture();
  const lifecycle: RepositoryCliApi = {
    add: () => undefined,
    remove: () => true,
    list: () => [repository],
    status: () => undefined,
  };
  const service = createControlService(base.controls, lifecycle, base.reviews);
  await expectControlError("repo.add", { slug: "acme/widget" }, "UNAVAILABLE", service);
  await expectControlError("repo.update", { id: repository.id, patch: { enabled: false } }, "UNAVAILABLE", service);
});

test("environment mutation validates the lane and action before invoking the operator control", async () => {
  const seen: unknown[] = [];
  const { service } = fixture({
    controls: {
      mutateComputeEnvironment: (mutation) => {
        seen.push(mutation);
        return { status: "updated" };
      },
    },
  });
  const target = { id: "local", expectedRevision: 2 };
  await expect(service.execute("env.update", { ...target, patch: { laneLimit: 0 } })).resolves.toEqual({
    status: "updated",
  });
  for (const laneLimit of [1.5, -1, 33])
    await expectControlError("env.update", { ...target, patch: { laneLimit } }, "USAGE", service);
  await expectControlError("env.update", { ...target, action: "remove", patch: { priority: 4 } }, "USAGE", service);
  await expectControlError("env.remove", target, "USAGE", service);
  expect(seen).toEqual([{ action: "update", ...target, patch: { laneLimit: 0 } }]);
});
