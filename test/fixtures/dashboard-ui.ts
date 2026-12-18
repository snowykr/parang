import type { RepositoryConfig } from "../../src/config/types.js";
import {
  createDashboardHandler,
  type DashboardControl,
  type DashboardHandler,
  type DashboardStatus,
} from "../../src/http/dashboard.js";
import type {
  DashboardComputeEnvironment,
  DashboardComputeEnvironmentList,
} from "../../src/http/dashboard-environments.js";
import {
  DASHBOARD_HISTORY_STATES,
  type DashboardExecutionKey,
  DashboardHistoryError,
  type DashboardHistoryPage,
  type DashboardHistoryPoll,
  type DashboardHistoryPollRow,
  type DashboardHistoryQuery,
  type DashboardHistoryRange,
  type DashboardHistoryRequest,
  dashboardHistoryCutoff,
  dashboardHistoryQuery,
} from "../../src/storage/dashboard-history.js";
import type {
  DashboardCard,
  DashboardReviewExecution,
  EnvironmentRequeueOperation,
} from "../../src/storage/repository-types.js";

/**
 * Sanitized, deterministic dashboard fixture: mixed lanes, long identifiers,
 * update hold, stale/offline/disabled workers, and enough history for paging.
 * No real repository, PR, user, host, key, or runtime path.
 */
const minute = 60_000;
const now = new Date();
const ago = (minutes: number): string => new Date(now.getTime() - minutes * minute).toISOString();
const head = (digit: string): string => digit.repeat(40);

type PreviewRepository = RepositoryConfig & { managed: boolean; managementRevision: number };

const repositories: PreviewRepository[] = [
  {
    id: "repo-acme-api",
    managed: true,
    managementRevision: 0,
    provider: "github",
    externalId: "acme/api",
    owner: "acme",
    name: "api",
    defaultBranch: "main",
    enabled: true,
    useWebhook: true,
    ciSource: "rest_check_runs",
    requirePassedCi: true,
    requiredCiChecks: ["build", "test"],
    autoSelfReview: true,
    prNotices: true,
  },
  {
    id: "repo-acme-cli",
    managed: true,
    managementRevision: 0,
    provider: "github",
    externalId: "acme/cli",
    owner: "acme",
    name: "cli",
    defaultBranch: "main",
    enabled: true,
    useWebhook: false,
    ciSource: "graphql_status_check_rollup",
    requirePassedCi: true,
    requiredCiChecks: ["build"],
    autoSelfReview: false,
    prNotices: true,
  },
  {
    id: "repo-long",
    managed: true,
    managementRevision: 0,
    provider: "github",
    externalId: "snowykr/kadai-calendar-with-an-unusually-long-repository-name",
    owner: "snowykr",
    name: "kadai-calendar-with-an-unusually-long-repository-name",
    defaultBranch: "release/2026.09",
    enabled: false,
    useWebhook: true,
    ciSource: "rest_check_runs",
    requirePassedCi: false,
    requiredCiChecks: [],
    autoSelfReview: false,
    prNotices: false,
  },
];

const base = (
  repositoryId: string,
  repositoryLabel: string,
  pullRequestNumber: number,
  minutes: number,
  extra: Partial<DashboardCard> = {},
): Omit<DashboardCard, "kind" | "lane" | "tag" | "copy"> =>
  ({
    repositoryId,
    repositoryLabel,
    pullRequestNumber,
    pullRequestUrl: `https://github.com/${repositoryLabel}/pull/${pullRequestNumber}`,
    headSha: head(String(pullRequestNumber % 10)),
    authorLogin: "octocat",
    updatedAt: ago(minutes),
    cancellable: false,
    ...extra,
  }) as Omit<DashboardCard, "kind" | "lane" | "tag" | "copy">;

function cards(): DashboardCard[] {
  const api = "acme/api";
  const cli = "acme/cli";
  const long = "snowykr/kadai-calendar-with-an-unusually-long-repository-name";
  return [
    {
      ...base(api, api, 128, 2, {
        jobId: "job-running-api-128",
        cancellable: true,
        cancellation: { kind: "execution", attempt: 1 },
      }),
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      copy: "Review is running.",
      claimEpoch: "epoch-api-128",
    },
    {
      ...base(cli, cli, 76, 4, {
        jobId: "job-running-cli-76",
        cancellable: true,
        cancellation: { kind: "execution", attempt: 2 },
      }),
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      copy: "Review is running.",
      claimEpoch: "epoch-cli-76",
    },
    {
      ...base(api, api, 131, 6, {
        jobId: "job-queued-api-131",
        cancellable: true,
        priority: 0,
        cancellation: { kind: "queued", queuedAt: ago(6), afterAttempt: 0 },
      }),
      kind: "QUEUED",
      lane: "Queued",
      gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
      ciObservation: {
        status: "PENDING",
        running: true,
        requirePassedCi: true,
        policyCurrent: true,
        ciEvaluatorVersion: 1,
        rollupState: "PENDING",
        ciPolicyResult: "SATISFIED",
        ciActivity: "in_progress",
      },
      tag: "CI RUNNING",
      copy: "Waiting for CI checks to finish.",
    },
    {
      ...base(cli, cli, 319, 9, {
        jobId: "job-queued-cli-319",
        cancellable: true,
        priority: 50,
        cancellation: { kind: "queued", queuedAt: ago(9), afterAttempt: 0 },
      }),
      kind: "QUEUED",
      lane: "Queued",
      gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
      ciObservation: {
        status: "PASSED",
        running: false,
        requirePassedCi: true,
        policyCurrent: true,
        ciEvaluatorVersion: 1,
        rollupState: "SUCCESS",
        ciPolicyResult: "SATISFIED",
      },
      tag: "QUEUED",
      copy: "Queued for review.",
    },
    {
      ...base(api, api, 80, 11),
      kind: "CONFLICTING",
      lane: "Inactive",
      tag: "CONFLICTING",
      copy: "Pull request has merge conflicts.",
      baseSha: head("b"),
      mergeabilityObservedAt: ago(11),
      ciStatus: "PASSED",
      ciRunning: false,
    },
    {
      ...base(api, api, 129, 13),
      kind: "REQUESTED_AWAITING_CI",
      lane: "Inactive",
      tag: "CI APPROVAL WAITING",
      copy: "Review requested · awaiting CI observation.",
      ciEvaluatorVersion: 1,
      rollupState: "PENDING",
      ciPolicyResult: "SATISFIED",
      ciRunning: true,
      ciStatus: "PENDING",
    },
    {
      ...base(api, api, 308, 18, {
        submittedAt: ago(18),
      }),
      kind: "COMPLETED",
      lane: "Completed",
      tag: "APPROVED",
      copy: "Review completed.",
      reviewState: "APPROVED",
      submittedAt: ago(18),
      dismissalEpoch: ago(18),
    },
    {
      ...base(api, api, 120, 26, { submittedAt: ago(26) }),
      kind: "COMPLETED",
      lane: "Completed",
      tag: "CHANGES REQUESTED",
      copy: "Review completed.",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: ago(26),
      dismissalEpoch: ago(26),
    },
    {
      ...base(cli, cli, 305, 31, { submittedAt: ago(31) }),
      kind: "COMPLETED",
      lane: "Inactive",
      tag: "MERGED WITHOUT FIX",
      copy: "Merged without a fix.",
      reviewState: "COMMENTED",
      submittedAt: ago(31),
      dismissalEpoch: ago(31),
      mergedWithoutFix: true,
    },
    {
      ...base(long, long, 74, 34, {
        jobId: "job-failed-long-74",
        retryable: true,
      }),
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "FAILED",
      reason:
        "Review execution timed out after 30m on WSL (Ubuntu-24.04) while reading the diff; code review_session_stale. The next attempt waits for a healthy worker and the same exact head.",
      error: "review_session_stale",
    },
    {
      ...base(cli, cli, 119, 40, { jobId: "job-stopped-cli-119", stopToken: "stop-token-119" }),
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "STOPPED",
      reason: "Stopped by operator.",
    },
    {
      ...base(api, api, 305, 44, { jobId: "job-blocked-api-305" }),
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "BLOCKED",
      reason: "Checkout policy blocked analysis: the workspace is owned by another local user.",
      checkoutPolicyNotice: {
        state: "CONFIRMED",
        reviewUrl: "https://github.com/acme/api/pull/305#pullrequestreview-12345",
      },
    },
  ];
}

const local: DashboardComputeEnvironment = {
  id: "local",
  label: "OCI Local",
  kind: "local",
  enabled: true,
  laneLimit: 4,
  priority: 0,
  revision: 3,
  connection: null,
  pinnedHostKey: null,
  hostKeyCandidate: null,
  configuredLanes: 4,
  onlineLanes: 4,
  availableLanes: 0,
  running: 4,
  reserved: 0,
  unresolved: 0,
  hasHeldWorktrees: false,
  status: "ready",
  lastContact: ago(0),
  diagnostic: null,
  effectiveExecutionMode: "native",
  effectiveWslDistribution: null,
};

const wsl: DashboardComputeEnvironment = {
  id: "wsl",
  label: "WSL",
  kind: "ssh",
  enabled: false,
  laneLimit: 20,
  priority: -1,
  revision: 7,
  connection: {
    host: "wsl-builder.example.com",
    user: "parang",
    port: 22,
    executionMode: "wsl",
    wslDistribution: "Ubuntu-24.04",
    entrypoint: "/usr/local/bin/parang",
    runtimePath: "/opt/parang/runtime",
    workspaceRoot: "/srv/parang/workspaces",
    cacheRoot: "/var/cache/parang",
  },
  pinnedHostKey: { fingerprint: "SHA256:example-pinned-key" },
  hostKeyCandidate: { fingerprint: "SHA256:example-candidate-key" },
  configuredLanes: 20,
  onlineLanes: 0,
  availableLanes: 0,
  running: 1,
  reserved: 1,
  unresolved: 0,
  hasHeldWorktrees: true,
  status: "offline",
  lastContact: ago(15),
  diagnostic: "Candidate host key differs from the pinned key; approve it before retrying.",
  effectiveExecutionMode: "wsl",
  effectiveWslDistribution: "Ubuntu-24.04",
};

const remote: DashboardComputeEnvironment = {
  id: "remote-gpu",
  label: "Remote GPU builders with a deliberately long display label",
  kind: "ssh",
  enabled: true,
  laneLimit: 8,
  priority: 10,
  revision: 2,
  connection: {
    host: "gpu-builder.example.com",
    user: "parang",
    port: 2222,
    executionMode: "native",
    entrypoint: "parang",
    runtimePath: "/opt/parang/runtime",
    workspaceRoot: "/srv/parang/workspaces",
    cacheRoot: "/var/cache/parang",
  },
  pinnedHostKey: { fingerprint: "SHA256:example-gpu-pinned-key" },
  hostKeyCandidate: null,
  configuredLanes: 8,
  onlineLanes: 0,
  availableLanes: 0,
  running: 0,
  reserved: 0,
  unresolved: 0,
  hasHeldWorktrees: false,
  status: "offline",
  lastContact: null,
  diagnostic: "Connection refused after 3 attempts.",
  effectiveExecutionMode: "native",
  effectiveWslDistribution: null,
};

const sessionStates: DashboardReviewExecution["state"][] = [
  "FAILED",
  "COMPLETED",
  "RUNNING",
  "CANCELLED",
  "BLOCKED",
  "COMPLETED",
  "FAILED",
];
const labels = ["acme/api", "acme/cli", "acme/web", "snowykr/kadai-calendar-with-an-unusually-long-repository-name"];
const environments = ["WSL", "OCI Local", undefined];

function sessions(): DashboardReviewExecution[] {
  return Array.from({ length: 82 }, (_, index) => {
    const state = sessionStates[index % sessionStates.length]!;
    const repositoryLabel = labels[index % labels.length]!;
    const environmentLabel = environments[index % environments.length];
    const startedAt = ago(index * 9 + 1);
    const failed = state === "FAILED";
    return {
      jobId: `job-history-${String(index + 1).padStart(3, "0")}`,
      ...(environmentLabel === undefined ? {} : { environmentId: `env-${index % 3}`, environmentLabel }),
      repositoryId: `repo-${index % labels.length}`,
      repositoryLabel,
      pullRequestNumber: 100 + index,
      pullRequestUrl: `https://github.com/${repositoryLabel}/pull/${100 + index}`,
      headSha: head(String(index % 10)),
      attempt: (index % 3) + 1,
      state,
      startedAt,
      ...(state === "RUNNING" ? {} : { finishedAt: ago(index * 9) }),
      cancellable: state === "RUNNING",
      ...(failed ? { outcomeCode: "review_session_stale" } : {}),
      ...(state === "COMPLETED" && index % 2 === 1
        ? {
            result: {
              reviewState: (index % 4 === 1 ? "CHANGES_REQUESTED" : "APPROVED") as "APPROVED" | "CHANGES_REQUESTED",
              headSha: head(String(index % 10)),
              submittedAt: ago(index * 9),
              reviewUrl: `https://github.com/${repositoryLabel}/pull/${100 + index}#pullrequestreview-${9000 + index}`,
            },
          }
        : {}),
      summary: failed
        ? "Review execution timed out after 30m while reading the diff on WSL (Ubuntu-24.04); the exact head was retained for a safe retry."
        : state === "RUNNING"
          ? "Review analysis is running."
          : state === "BLOCKED"
            ? "Publication requires reconciliation before another attempt."
            : state === "CANCELLED"
              ? "Cancelled by the operator."
              : "Review finished.",
    };
  });
}

interface MockHistoryWindow {
  readonly query: DashboardHistoryQuery;
  readonly range: DashboardHistoryRange;
  /** Every match of the fresh query, in display order. */
  readonly keys: readonly DashboardExecutionKey[];
  /** Every attempt that existed at the fresh query: the insertion high-water mark. */
  readonly existing: ReadonlySet<string>;
  readonly choices: DashboardHistoryPage["choices"];
}

interface MockHistoryHandle {
  readonly window: MockHistoryWindow;
  readonly offset: number;
}

const executionKey = (key: DashboardExecutionKey): string => JSON.stringify([key.jobId, key.attempt]);

function historyMatches(query: DashboardHistoryQuery, execution: DashboardReviewExecution): boolean {
  const environmentFiltered = query.environmentIds.length > 0 || query.unknownEnvironment;
  return (
    (query.repositoryIds.length === 0 || query.repositoryIds.includes(execution.repositoryId)) &&
    (query.states.length === 0 || query.states.includes(execution.state)) &&
    (!environmentFiltered ||
      (execution.environmentId === undefined
        ? query.unknownEnvironment
        : query.environmentIds.includes(execution.environmentId)))
  );
}

function inHistoryRange(range: DashboardHistoryRange, execution: DashboardReviewExecution): boolean {
  const started = Date.parse(execution.startedAt);
  return Number.isFinite(started) && started >= Date.parse(range.cutoff) && started <= Date.parse(range.anchor);
}

function historyChoices(rows: readonly DashboardReviewExecution[]): DashboardHistoryPage["choices"] {
  const count = <T>(values: readonly T[]): Map<T, number> =>
    values.reduce((counts, value) => counts.set(value, (counts.get(value) ?? 0) + 1), new Map<T, number>());
  const repositories = count(rows.map((row) => row.repositoryId));
  const environments = count(rows.map((row) => row.environmentId));
  const states = count(rows.map((row) => row.state));
  return {
    repositories: [...repositories]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repositoryId, total]) => {
        const repositoryLabel = rows.find((row) => row.repositoryId === repositoryId)?.repositoryLabel;
        return { repositoryId, ...(repositoryLabel === undefined ? {} : { repositoryLabel }), count: total };
      }),
    environments: [...environments]
      .sort(([a], [b]) => (a === b ? 0 : a === undefined ? 1 : b === undefined ? -1 : a.localeCompare(b)))
      .map(([environmentId, total]) => {
        if (environmentId === undefined) return { count: total };
        const environmentLabel = rows.find((row) => row.environmentId === environmentId)?.environmentLabel;
        return { environmentId, ...(environmentLabel === undefined ? {} : { environmentLabel }), count: total };
      }),
    states: DASHBOARD_HISTORY_STATES.flatMap((state) => {
      const total = states.get(state);
      return total === undefined ? [] : [{ state, count: total }];
    }),
    truncated: false,
  };
}

/**
 * In-memory Reviews history over a mutable row array, for fixtures only. It keeps
 * the HTTP contract of `DashboardExecutionHistory` (query normalization, period
 * cutoff, fixed windows, opaque page tokens, poll statuses and typed errors) with
 * array filters in place of SQL. Navigation refuses when the window's matching
 * membership changed; attempts added later surface only as poll `newResults`.
 */
export function createDashboardHistoryMock(
  rows: () => readonly DashboardReviewExecution[],
): (request: DashboardHistoryRequest) => DashboardHistoryPage | DashboardHistoryPoll {
  const handles = new Map<string, MockHistoryHandle>();
  let issued = 0;
  const changed = (): never => {
    throw new DashboardHistoryError("results_changed", "history results changed; start a fresh query");
  };
  const current = (): Map<string, DashboardReviewExecution> => new Map(rows().map((row) => [executionKey(row), row]));
  const matches = (
    query: DashboardHistoryQuery,
    range: DashboardHistoryRange,
    existing: ReadonlySet<string> | undefined,
  ): DashboardReviewExecution[] => {
    const direction = query.order === "newest" ? -1 : 1;
    return rows()
      .filter(
        (row) =>
          (existing === undefined || existing.has(executionKey(row))) &&
          inHistoryRange(range, row) &&
          historyMatches(query, row),
      )
      .sort(
        (a, b) =>
          direction * (Date.parse(a.startedAt) - Date.parse(b.startedAt)) ||
          (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0) ||
          a.attempt - b.attempt,
      );
  };
  const page = (handle: MockHistoryHandle): DashboardHistoryPage => {
    const { window, offset } = handle;
    const executions = current();
    const pageRows = window.keys
      .slice(offset, offset + window.query.pageSize)
      .map((key) => executions.get(executionKey(key)) ?? changed());
    issued += 1;
    const pageToken = `mock${String(issued).padStart(20, "0")}`;
    handles.set(pageToken, handle);
    return {
      kind: "page",
      pageToken,
      query: window.query,
      range: window.range,
      total: window.keys.length,
      offset,
      rows: pageRows,
      hasPrevious: offset > 0,
      hasNext: offset + pageRows.length < window.keys.length,
      choices: window.choices,
      observedAt: new Date().toISOString(),
    };
  };
  const handle = (pageToken: string): MockHistoryHandle =>
    handles.get(pageToken) ??
    (() => {
      throw new DashboardHistoryError("page_expired", "history page expired; start a fresh query");
    })();
  return (request) => {
    if (request.kind === "fresh") {
      const query = dashboardHistoryQuery(request.query);
      const anchor = new Date();
      const range = {
        period: query.period,
        cutoff: dashboardHistoryCutoff(query.period, anchor).toISOString(),
        anchor: anchor.toISOString(),
      };
      const keys = matches(query, range, undefined).map((row) => ({ jobId: row.jobId, attempt: row.attempt }));
      const existing = new Set(rows().map(executionKey));
      const choices = historyChoices(rows().filter((row) => inHistoryRange(range, row)));
      return page({ window: { query, range, keys, existing, choices }, offset: 0 });
    }
    const { window, offset } = handle(request.pageToken);
    if (request.kind === "navigate") {
      const next = request.direction === "next" ? offset + window.query.pageSize : offset - window.query.pageSize;
      if (next < 0 || next >= window.keys.length)
        throw new DashboardHistoryError("invalid_request", `no ${request.direction} history page`);
      const membership = matches(window.query, window.range, window.existing).map(executionKey);
      const expected = new Set(window.keys.map(executionKey));
      if (membership.length !== expected.size || membership.some((key) => !expected.has(key))) changed();
      return page({ window, offset: next });
    }
    const executions = current();
    const pageRows = window.keys.slice(offset, offset + window.query.pageSize).map((key): DashboardHistoryPollRow => {
      const execution = executions.get(executionKey(key));
      if (execution === undefined) return { status: "missing", jobId: key.jobId, attempt: key.attempt };
      return { status: historyMatches(window.query, execution) ? "current" : "outside_query", execution };
    });
    const cutoff = Date.parse(window.range.cutoff);
    const matched = new Set(window.keys.map(executionKey));
    const newResults = rows().some(
      (row) =>
        !matched.has(executionKey(row)) && Date.parse(row.startedAt) >= cutoff && historyMatches(window.query, row),
    );
    return {
      kind: "poll",
      pageToken: request.pageToken,
      rows: pageRows,
      newResults,
      observedAt: new Date().toISOString(),
    };
  };
}

export interface DashboardPreview {
  readonly handler: DashboardHandler;
  readonly auth: string;
  readonly state: {
    readonly cards: DashboardCard[];
    readonly sessions: DashboardReviewExecution[];
    readonly environments: DashboardComputeEnvironment[];
    readonly repositories: PreviewRepository[];
    readonly writes: string[];
    failRepositoryUpdate: boolean;
    failRepositoryRefresh: boolean;
    failCancel: boolean;
    failEnvironmentMutation: boolean;
    environmentMutations: unknown[];
    readonly requeueOperations: EnvironmentRequeueOperation[];
    readonly updateHold: DashboardStatus["updateHold"];
  };
}

export const emptyDashboardStatus: DashboardStatus = {
  cards: [],
  jobs: [],
  waitingForCi: [],
  completedReviews: [],
  queueDepth: 0,
  reviewActivity: {
    runningOnEnabled: 0,
    runningOnDisabled: [],
    starting: 0,
    unresolved: 0,
    finishing: 0,
    publicationRecovery: 0,
    unplaced: 0,
  },
};

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;

export function createDashboardPreview(): DashboardPreview {
  const state = {
    cards: cards(),
    sessions: sessions(),
    environments: structuredClone([local, wsl, remote]),
    repositories: structuredClone(repositories),
    writes: [] as string[],
    failRepositoryUpdate: false,
    failRepositoryRefresh: false,
    failCancel: false,
    failEnvironmentMutation: false,
    environmentMutations: [] as unknown[],
    requeueOperations: [] as EnvironmentRequeueOperation[],
    updateHold: {
      id: "update-42",
      kind: "update" as const,
      phase: "draining",
      savedConcurrency: 4,
      target: "0.6.0",
      since: ago(25),
    },
  };
  const status = (): DashboardStatus => ({
    ...emptyDashboardStatus,
    cards: state.cards,
    queueDepth: state.cards.filter((card) => card.kind === "QUEUED").length,
    reviewActivity: {
      ...emptyDashboardStatus.reviewActivity,
      runningOnEnabled: state.environments.reduce((count, row) => count + (row.enabled ? row.running : 0), 0),
      runningOnDisabled: state.environments
        .filter((row) => !row.enabled && row.running > 0)
        .map((row) => ({ environmentId: row.id, label: row.label, count: row.running })),
      starting: state.environments.reduce((count, row) => count + row.reserved, 0),
      unresolved: state.environments.reduce((count, row) => count + row.unresolved, 0),
    },
    updateHold: state.updateHold,
  });
  const environmentList = (): DashboardComputeEnvironmentList => ({
    environments: state.environments,
    admissionHold: { held: false, reasons: [] },
  });
  const removeCard = (predicate: (card: DashboardCard) => boolean): "dismissed" | "not_found" => {
    const index = state.cards.findIndex(predicate);
    if (index < 0) return "not_found";
    state.cards.splice(index, 1);
    return "dismissed";
  };
  const controls: DashboardControl = {
    status,
    setPriority: (jobId: string, priority: number) => {
      const card = state.cards.find((candidate) => candidate.jobId === jobId);
      if (!card) return "not_found";
      (card as { priority?: number }).priority = priority;
      state.writes.push(`priority:${jobId}:${priority}`);
      return "updated";
    },
    cancel: async (jobId: string, attempt: number) => {
      state.writes.push(`cancel:${jobId}:${attempt}`);
      if (state.failCancel) throw new Error("Cancellation failed upstream");
      return removeCard((card) => card.jobId === jobId) === "dismissed" ? "cancelled" : "not_found";
    },
    cancelQueued: async (jobId: string, queuedAt: string, afterAttempt: number) => {
      state.writes.push(`cancel-queued:${jobId}:${queuedAt}:${afterAttempt}`);
      if (state.failCancel) throw new Error("Cancellation failed upstream");
      return removeCard((card) => card.jobId === jobId) === "dismissed" ? "cancelled" : "not_found";
    },
    dismissMerged: (repositoryId: string, pullRequestNumber: number, headSha: string, submittedAt: string) => {
      state.writes.push(`dismiss:${repositoryId}:${pullRequestNumber}:${headSha}:${submittedAt}`);
      const card = state.cards.find(
        (candidate) =>
          candidate.kind === "COMPLETED" &&
          candidate.repositoryId === repositoryId &&
          candidate.pullRequestNumber === pullRequestNumber,
      );
      if (!card) return "not_found";
      if (card.kind !== "COMPLETED" || card.headSha !== headSha || card.submittedAt !== submittedAt) return "conflict";
      return removeCard((candidate) => candidate === card);
    },
    dismissCompleted: (
      repositoryId: string,
      pullRequestNumber: number,
      headSha: string,
      submittedAt: string,
      dismissalEpoch: string,
    ) => {
      state.writes.push(
        `hide-completed:${repositoryId}:${pullRequestNumber}:${headSha}:${submittedAt}:${dismissalEpoch}`,
      );
      const card = state.cards.find(
        (candidate) =>
          candidate.kind === "COMPLETED" &&
          candidate.repositoryId === repositoryId &&
          candidate.pullRequestNumber === pullRequestNumber,
      );
      if (!card) return "not_found";
      if (
        card.kind !== "COMPLETED" ||
        card.headSha !== headSha ||
        card.submittedAt !== submittedAt ||
        card.dismissalEpoch !== dismissalEpoch
      )
        return "conflict";
      return removeCard((candidate) => candidate === card);
    },
    dismissStopped: (jobId: string, stopToken: string) => {
      state.writes.push(`hide-stopped:${jobId}:${stopToken}`);
      return removeCard((card) => card.jobId === jobId);
    },
    retry: async (jobId: string, unresolvedPostHead?: string) => {
      state.writes.push(`retry:${jobId}:${String(unresolvedPostHead)}`);
      return "requeued" as const;
    },
    submitReview: (pullRequestUrl: string) => {
      state.writes.push(`submit:${pullRequestUrl}`);
      return {
        status: "accepted",
        jobId: "job-manual",
        repositoryId: "repo-acme-api",
        repositoryHost: "github.com",
        pullRequestNumber: 999,
        message: "Review queued for acme/api #999.",
      };
    },
    repositories: {
      refresh: () => {
        state.writes.push("repositories:refresh");
        if (state.failRepositoryRefresh) throw new Error("Synchronization failed");
      },
      list: () => state.repositories,
      status: () => [
        { id: "repo-acme-api", discoveryErrors: [] },
        {
          id: "repo-acme-cli",
          discoveryErrors: [{ component: "ci", kind: "rate_limited", lastSuccessAt: ago(40) }],
        },
        { id: "repo-long", discoveryErrors: [], webhookLastError: "Webhook signature check failed for one delivery." },
      ],
      add: (repository: RepositoryConfig) => {
        state.writes.push(`repository:add:${repository.externalId}`);
        const stored = { ...repository, managed: true, managementRevision: 0 };
        state.repositories.push(stored);
        return stored;
      },
      update: async (id: string, patch: Record<string, unknown>) => {
        state.writes.push(`repository:update:${id}:${JSON.stringify(patch)}`);
        if (state.failRepositoryUpdate) throw new Error("Scheduling save failed.");
        const repository = state.repositories.find((candidate) => candidate.id === id)!;
        Object.assign(repository, patch);
        return { repository, outcome: "updated" as const, reviewsRequeued: false };
      },
      setManaged: (id, managed, expectedRevision) => {
        const repository = state.repositories.find((candidate) => candidate.id === id);
        if (!repository) return { kind: "not_found" };
        if (repository.managementRevision !== expectedRevision)
          return { kind: "conflict", managed: repository.managed, revision: repository.managementRevision };
        if (repository.managed !== managed) {
          repository.managed = managed;
          repository.managementRevision++;
          state.writes.push(`repository:management:${id}:${managed}:${repository.managementRevision}`);
        }
        return { kind: "updated", managed: repository.managed, revision: repository.managementRevision };
      },
      remove: (id: string) => {
        state.writes.push(`repository:remove:${id}`);
        const index = state.repositories.findIndex((candidate) => candidate.id === id);
        if (index >= 0) state.repositories.splice(index, 1);
        return index >= 0;
      },
      setUseWebhook: (repositoryId: string, useWebhook: boolean) => {
        state.writes.push(`repository:webhook:${repositoryId}:${useWebhook}`);
        const repository = state.repositories.find((candidate) => candidate.id === repositoryId);
        if (!repository) return "not_found";
        (repository as { useWebhook?: boolean }).useWebhook = useWebhook;
        return "updated";
      },
    },
    listComputeEnvironments: environmentList,
    listEnvironmentRequeueTargets: (environmentId) =>
      environmentId === "wsl"
        ? [
            { jobId: "preview-review-128", attempt: 1, pullRequestNumber: 128 },
            { jobId: "preview-review-129", attempt: 2, pullRequestNumber: 129 },
          ]
        : [],
    getEnvironmentRequeue: (id) => state.requeueOperations.find((operation) => operation.id === id) ?? null,
    listEnvironmentRequeues: (environmentId) =>
      state.requeueOperations.filter((operation) => operation.environmentId === environmentId),
    beginEnvironmentRequeue: (id, environmentId, revision, targets) => {
      const existing = state.requeueOperations.find((operation) => operation.id === id);
      if (existing) {
        if (
          existing.environmentId !== environmentId ||
          existing.environmentRevision !== revision ||
          JSON.stringify(
            existing.items.map(({ jobId, attempt, pullRequestNumber }) => ({ jobId, attempt, pullRequestNumber })),
          ) !== JSON.stringify(targets)
        )
          throw new TypeError("Conflicting preview operation");
        return existing;
      }
      const environment = state.environments.find((row) => row.id === environmentId);
      if (!environment || environment.enabled || environment.revision !== revision)
        throw new TypeError("Stale preview environment");
      const operation: EnvironmentRequeueOperation = {
        id,
        environmentId,
        environmentRevision: revision,
        items: targets.map((target) => ({ ...target, state: "checking", reason: null })),
      };
      state.requeueOperations.unshift(operation);
      return operation;
    },
    mutateComputeEnvironment: (mutation) => {
      state.writes.push(`environment:${mutation.action}:${"id" in mutation ? mutation.id : "add"}`);
      state.environmentMutations.push(structuredClone(mutation));
      if (state.failEnvironmentMutation) throw new Error("Environment save failed.");
      if (mutation.action === "add") {
        const environment: DashboardComputeEnvironment = {
          ...remote,
          id: `ssh-${state.environments.length + 1}`,
          label: mutation.input.label,
          revision: 1,
          enabled: mutation.input.enabled ?? true,
          laneLimit: mutation.input.laneLimit ?? 1,
          priority: mutation.input.priority ?? 0,
        };
        state.environments.push(environment);
        return { status: "added", environment };
      }
      const environment = state.environments.find((candidate) => candidate.id === mutation.id);
      if (!environment) return { status: "not_found" };
      if (mutation.action === "remove") {
        state.environments.splice(state.environments.indexOf(environment), 1);
        return { status: "removed" };
      }
      if (mutation.action === "test" || mutation.action === "retry") {
        const generation = (environment.probe?.generation ?? 0) + 1;
        Object.assign(environment, {
          probe: { generation, kind: mutation.action, requestedAt: new Date().toISOString(), state: "pending" },
        });
        return { status: "requested", probeGeneration: generation, probeRevision: mutation.expectedRevision };
      }
      if (mutation.action === "approve-host-key") {
        const approved = { ...environment, pinnedHostKey: environment.hostKeyCandidate, hostKeyCandidate: null };
        Object.assign(environment, approved);
        return { status: "approved", environment };
      }
      if (mutation.action === "confirm-local") {
        Object.assign(environment, {
          laneLimit: mutation.laneLimit,
          configuredLanes: mutation.laneLimit,
          revision: environment.revision + 1,
        });
        return { status: "confirmed", environment };
      }
      if (mutation.action !== "update") return { status: "not_found" };
      if (mutation.expectedRevision !== environment.revision)
        throw new Error("Configuration changed; reload before editing");
      const patch = mutation.patch;
      Object.assign(environment, {
        ...(patch.label === undefined ? {} : { label: patch.label }),
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.laneLimit === undefined ? {} : { laneLimit: patch.laneLimit, configuredLanes: patch.laneLimit }),
        ...(patch.priority === undefined ? {} : { priority: patch.priority }),
        ...(patch.connection === undefined ? {} : { connection: { ...environment.connection, ...patch.connection } }),
        revision: environment.revision + 1,
      });
      return { status: "updated", environment };
    },
    sessions: { history: createDashboardHistoryMock(() => state.sessions) },
  };
  return {
    handler: createDashboardHandler({
      auth: { username: "operator", password: "secret" },
      version: { version: "0.5.0", revision: "abcdefg1234567" },
      controls,
    }),
    auth,
    state,
  };
}

export const dashboardPreviewAuth = auth;
