import { randomUUID, timingSafeEqual } from "node:crypto";
import { githubRepositoryId, isValidRepositoryId } from "../config/load.js";
import type { RepositoryConfig } from "../config/types.js";
import { EnvironmentBusyControlError } from "../control/environments.js";
import { ControlError, type RepositoryPolicyPatch } from "../control/protocol.js";
import { isGhPullRequestNotFound } from "../github-user/gh-gateway-repository.js";
import { classifyGhError } from "../github-user/rate-limit.js";
import { isGitHubRepositoryOwner } from "../github-user/types.js";
import type { ReviewIngressOutcome } from "../ingress/dispatch.js";
import { GitHubPullRequestNotAccessibleError, GitHubReviewTargetError } from "../ingress/github.js";
import { errorLocation, StructuredLogger } from "../observability/logger.js";
import {
  DashboardHistoryError,
  type DashboardHistoryPage,
  type DashboardHistoryPoll,
  type DashboardHistoryPollRow,
  type DashboardHistoryRequest,
  parseDashboardHistoryParams,
} from "../storage/dashboard-history.js";
import {
  type DashboardCard,
  type DashboardReviewActivity,
  type DashboardReviewExecution,
  type DismissCardOutcome,
  type RepositoryManagementUpdate,
  type RetryReviewOutcome,
  UnresolvedPostSettleError,
} from "../storage/repository-types.js";
import { type ParangBuild, versionLine } from "../version.js";
import {
  dashboardAppearanceMarkup,
  dashboardAppearanceScript,
  dashboardThemeBootScript,
} from "./dashboard-appearance.js";
import { dashboardBootScript } from "./dashboard-boot.js";
import { dashboardClientCore } from "./dashboard-client-core.js";
import {
  type ComputeEnvironmentMutation,
  type DashboardComputeEnvironment,
  type DashboardComputeEnvironmentList,
  dashboardEnvironmentsHtml,
  dashboardEnvironmentsScript,
  parseComputeEnvironmentMutation,
  projectComputeEnvironment,
  projectComputeEnvironmentList,
} from "./dashboard-environments.js";
import { dashboardFiltersScript } from "./dashboard-filters.js";
import { dashboardOverviewScript } from "./dashboard-overview.js";
import { dashboardPrimitivesScript } from "./dashboard-primitives.js";
import { dashboardReviewsScript } from "./dashboard-reviews.js";
import { dashboardSettingsScript } from "./dashboard-settings.js";
import { dashboardShellScript } from "./dashboard-shell.js";
import { dashboardStyles } from "./dashboard-styles.js";

export type { DashboardCard } from "../storage/repository-types.js";

/** The bounded status projection returned by the daemon's dashboard controls. */
export interface DashboardJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  /** Exact GitHub pull-request URL supplied by the daemon status projection. */
  readonly pullRequestUrl: string;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly state: string;
  readonly priority: number;
  readonly requestedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly error?: string;
  readonly completionCode?: string;
  readonly retryNotBefore?: string;
  readonly publicationState?: string;
  readonly cancellable: boolean;
  readonly retryable?: boolean;
}

export interface DashboardStatus {
  /** Server-owned one-card projection. Legacy feeds remain for internal compatibility. */
  readonly cards: readonly DashboardCard[];
  readonly jobs: readonly DashboardJob[];
  readonly waitingForCi: readonly {
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    /** Exact GitHub pull-request URL supplied by the daemon status projection. */
    readonly pullRequestUrl: string;
    readonly headSha: string;
    readonly status: "PENDING" | "FAILED";
  }[];
  readonly completedReviews?: readonly {
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    readonly pullRequestUrl: string;
    readonly headSha: string;
    readonly reviewState: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
    readonly submittedAt: string;
    readonly tag?: "MERGED WITHOUT FIX";
  }[];
  readonly requested?: readonly {
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    readonly pullRequestUrl: string;
    readonly headSha: string;
    readonly requestedAt?: string;
    readonly requestEpoch?: string;
    readonly source: "webhook" | "poll";
    readonly ciDisposition?: "awaiting_ci" | "awaiting_admission";
    readonly ciStatus?: "PENDING" | "PASSED" | "FAILED" | "CANCELLED";
  }[];
  readonly reviewActivity: DashboardReviewActivity;
  readonly queueDepth: number;
  /** An unfinished update prevents new starts without rewriting environment limits. */
  readonly updateHold?: {
    readonly id: string;
    readonly kind: "update" | "rollback";
    readonly phase: string;
    readonly savedConcurrency: number | null;
    readonly target: string;
    readonly since: string;
  };
}

export type DashboardReviewResult = {
  /** See `ReviewIngressOutcome`. */
  readonly status: ReviewIngressOutcome;
  /** The queued review (accepted) or the queued or running review that answers the request (live). */
  readonly jobId?: string;
  readonly jobState?: "QUEUED" | "RUNNING";
  /** What happened, in the operator's terms. */
  readonly message: string;
  readonly repositoryId: string;
  readonly repositoryHost: string;
  readonly pullRequestNumber: number;
};

export interface DashboardRepositories {
  readonly refresh?: () => Promise<void> | void;
  readonly list: () => Promise<readonly RepositoryConfig[]> | readonly RepositoryConfig[];
  readonly status: (id?: string) => Promise<unknown> | unknown;
  readonly add: (repository: RepositoryConfig) => Promise<RepositoryConfig | undefined> | RepositoryConfig | undefined;
  readonly update?: (
    id: string,
    patch: RepositoryPolicyPatch,
  ) => Promise<{
    readonly repository: RepositoryConfig;
    readonly outcome: "updated" | "pending";
    readonly reviewsRequeued?: boolean;
  }>;
  readonly setManaged?: (
    id: string,
    managed: boolean,
    expectedRevision: number,
  ) => Promise<RepositoryManagementUpdate> | RepositoryManagementUpdate;
  readonly remove: (id: string) => Promise<boolean> | boolean;
  readonly setUseWebhook?: (
    repositoryId: string,
    useWebhook: boolean,
  ) => Promise<"updated" | "not_found" | "pending"> | "updated" | "not_found" | "pending";
}

export interface DashboardSessions {
  /** Reviews history: a fresh page, an adjacent page, or a poll of a displayed page. Throws `DashboardHistoryError`. */
  readonly history: (
    request: DashboardHistoryRequest,
  ) => Promise<DashboardHistoryPage | DashboardHistoryPoll> | DashboardHistoryPage | DashboardHistoryPoll;
}

/**
 * The HTTP surface deliberately knows nothing about SQLite, workers, or model
 * sessions. Mutations are committed by this injected control plane before a
 * response is returned. Optional adapters are omitted only when the daemon is
 * running without the corresponding administration capability.
 */
export interface DashboardControl {
  readonly status: () => DashboardStatus;
  readonly setPriority: (jobId: string, priority: number) => "updated" | "not_found" | "conflict";
  readonly cancel: (jobId: string, attempt: number) => Promise<"cancelled" | "not_found" | "terminal">;
  readonly cancelQueued?: (
    jobId: string,
    queuedAt: string,
    afterAttempt: number,
  ) => Promise<"cancelled" | "not_found" | "terminal">;
  /** `unresolvedPostHead`: the operator confirms the unresolved review POST of that head was not posted. */
  readonly retry?: (
    jobId: string,
    unresolvedPostHead?: string,
    unknownResult?: { readonly headSha: string; readonly attempt: number },
  ) => Promise<RetryReviewOutcome> | RetryReviewOutcome;
  readonly dismissMerged: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    submittedAt: string,
  ) => DismissCardOutcome;
  readonly dismissCompleted?: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    submittedAt: string,
    dismissalEpoch: string,
  ) => DismissCardOutcome;
  readonly dismissStopped?: (jobId: string, stopToken: string) => DismissCardOutcome;
  readonly listComputeEnvironments?: () => DashboardComputeEnvironmentList | Promise<DashboardComputeEnvironmentList>;
  readonly mutateComputeEnvironment?: (mutation: ComputeEnvironmentMutation) => unknown | Promise<unknown>;
  readonly listEnvironmentRequeueTargets?: (
    environmentId: string,
  ) => readonly { jobId: string; attempt: number; pullRequestNumber: number }[];
  readonly getEnvironmentRequeue?: (
    id: string,
  ) => import("../storage/repository-types.js").EnvironmentRequeueOperation | null;
  readonly listEnvironmentRequeues?: (
    environmentId: string,
  ) => readonly import("../storage/repository-types.js").EnvironmentRequeueOperation[];
  readonly beginEnvironmentRequeue?: (
    id: string,
    environmentId: string,
    revision: number,
    targets: readonly { jobId: string; attempt: number; pullRequestNumber: number }[],
  ) => import("../storage/repository-types.js").EnvironmentRequeueOperation;
  readonly submitReview?: (pullRequestUrl: string) => Promise<DashboardReviewResult> | DashboardReviewResult;
  readonly repositories?: DashboardRepositories;
  readonly sessions?: DashboardSessions;
}

export interface DashboardAuth {
  readonly username: string;
  readonly password: string;
}

export interface DashboardHandlerOptions {
  readonly controls: DashboardControl;
  readonly repositoryHost?: string;
  /** Credentials may be supplied as a pair for direct embedding or grouped for daemon wiring. Omit only behind a trusted network boundary. */
  readonly auth?: DashboardAuth;
  readonly username?: string;
  readonly password?: string;
  /** Maximum JSON mutation body size. Defaults to 16 KiB. */
  readonly maxBodyBytes?: number;
  /** The running build. Its `parang --version` line rides on every status response and fills the page footer. */
  readonly version?: ParangBuild;
}

export type DashboardHandler = (request: Request) => Promise<Response>;

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const reviewLogger = new StructuredLogger();

/** Why a review retry queued nothing, in the operator's terms; the dashboard and the CLI show the same sentence. */
export function retryRefusalMessage(jobId: string, outcome: Exclude<RetryReviewOutcome, "requeued">): string {
  switch (outcome) {
    case "paused":
      return `Repository management is paused; no review was queued for job ${jobId}. Resume management in Settings, then retry.`;
    case "not_found":
      return `Review job ${jobId} was not found`;
    case "terminal":
      return `A review of the pull request of job ${jobId} is already queued or running; there is nothing to retry (terminal)`;
    case "blocked_publication_committed":
      return `The review of job ${jobId} is already published for its head and request (blocked_publication_committed)`;
    case "blocked_published_before_rollback":
      return `A review was already published for the head of job ${jobId} before a rollback; use Queue review to review it again (blocked_published_before_rollback)`;
    case "blocked_publication_unresolved":
      return `A review POST for the head job ${jobId} would review is unresolved; retry after it is reconciled, or check the pull request on GitHub and, if no Parang review was posted for this head, run review retry ${jobId} --unresolved-post or confirm Retry on the dashboard card (if one was posted, that posts a second one) (blocked_publication_unresolved)`;
    case "blocked_closed":
      return `The pull request of review job ${jobId} is closed or merged (blocked_closed)`;
    case "blocked_head_changed":
      return `The pull request of review job ${jobId} has a new head since the unresolved review POST was confirmed; nothing was settled or queued. Queue review, or run parang review retry ${jobId}, to review the new head (blocked_head_changed)`;
    default:
      return `The pull request of review job ${jobId} changed or could not be read consistently; no review was queued (${outcome})`;
  }
}

function reviewSubmissionFailure(error: unknown): Response {
  // A local failure to record the operator's confirmation: its cause, not a GitHub classification.
  if (error instanceof UnresolvedPostSettleError) {
    reviewLogger.error("Unresolved review POST confirmation failed", { error });
    return json({ error: error.message }, 500);
  }
  const candidate = error as { readonly code?: unknown; readonly errno?: unknown; readonly message?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "";
  const message = typeof candidate?.message === "string" ? candidate.message : "";
  const invalidTarget = error instanceof GitHubReviewTargetError;
  const storageBusy =
    /^SQLITE_(?:BUSY|LOCKED)(?:_[A-Z]+)*$/.test(code) ||
    (typeof candidate?.errno === "number" && [5, 6].includes(candidate.errno & 0xff)) ||
    /\b(?:SQLITE_(?:BUSY|LOCKED)|database (?:is (?:locked|busy)|table is locked))\b/i.test(message);
  const rateLimited = storageBusy ? undefined : classifyGhError(error);
  const category = storageBusy
    ? "local_storage_busy"
    : rateLimited
      ? "github_rate_limited"
      : invalidTarget
        ? "invalid_review_request"
        : "github_unavailable";
  // Per-request correlation id: a hash of the withheld message would confirm message content
  // and repeat per failure class, so it could never locate one request in the log.
  const diagnosticId = randomUUID();
  const location = errorLocation(error);
  // The logger redacts known token formats, not arbitrary upstream payloads.
  // Record only classified metadata, an exception fingerprint, and the throw site,
  // never the raw error/message/stdout/stderr (which may contain credentials or PR data).
  reviewLogger.warn("Manual review submission failed", {
    category,
    diagnosticId,
    ...(error instanceof Error ? { errorName: error.name } : {}),
    ...(location === undefined ? {} : { location }),
    ...(storageBusy && /^SQLITE_(?:BUSY|LOCKED)(?:_[A-Z]+)*$/.test(code) ? { code } : {}),
    ...(rateLimited === undefined ? {} : { rateLimitKind: rateLimited.kind }),
  });
  if (storageBusy)
    return json(
      { error: "Local review storage is busy. Please retry shortly.", code: "local_storage_busy", retryable: true },
      503,
    );
  if (rateLimited)
    return json(
      { error: "GitHub rate limit reached. Please retry later.", code: "github_rate_limited", retryable: true },
      429,
    );
  if (error instanceof GitHubPullRequestNotAccessibleError || isGhPullRequestNotFound(error))
    return json({ error: "Pull request not found or not accessible with the configured GitHub account." }, 400);
  if (invalidTarget)
    return json({ error: "Invalid review request. Use a pull request URL on the configured GitHub host." }, 400);
  return json({ error: "Unable to validate the review request with GitHub", diagnosticId }, 502);
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function withSecurityHeaders(response: Response, extra?: HeadersInit): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (extra !== undefined) {
    const additions = new Headers(extra);
    for (const [name, value] of additions) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(value: unknown, status = 200): Response {
  return withSecurityHeaders(Response.json(value, { status }));
}

function text(value: string, status: number, headers?: HeadersInit): Response {
  return withSecurityHeaders(
    new Response(value, {
      status,
      headers: { "content-type": "text/plain; charset=utf-8", ...Object.fromEntries(new Headers(headers)) },
    }),
  );
}

function unauthorized(): Response {
  return text("Authentication required", 401, {
    "www-authenticate": 'Basic realm="Parang Dashboard", charset="UTF-8"',
  });
}

function methodNotAllowed(allow: string): Response {
  return text("Method not allowed", 405, { allow });
}

function apiMethodNotAllowed(allow: string): Response {
  return withSecurityHeaders(
    new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: { "content-type": "application/json; charset=utf-8", allow },
    }),
  );
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    const expected = new URL(request.url);
    const forwardedProtocol = request.headers.get("x-forwarded-proto")?.split(",", 1)[0]?.trim();
    if (forwardedProtocol === "http" || forwardedProtocol === "https") expected.protocol = `${forwardedProtocol}:`;
    return origin === expected.origin;
  } catch {
    return false;
  }
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  const length = Math.max(leftBytes.byteLength, rightBytes.byteLength);
  const paddedLeft = Buffer.alloc(length);
  const paddedRight = Buffer.alloc(length);
  leftBytes.copy(paddedLeft);
  rightBytes.copy(paddedRight);
  return leftBytes.byteLength === rightBytes.byteLength && timingSafeEqual(paddedLeft, paddedRight);
}

function authenticated(request: Request, auth: DashboardAuth): boolean {
  const value = request.headers.get("authorization");
  const scheme = value === null ? undefined : /^Basic\s+/i.exec(value);
  if (value === null || scheme === undefined || scheme === null) return false;
  const encoded = value.slice(scheme[0].length).trim();
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return false;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  return (
    constantTimeEqual(decoded.slice(0, separator), auth.username) &&
    constantTimeEqual(decoded.slice(separator + 1), auth.password)
  );
}

async function readJson(request: Request, maximum: number): Promise<Record<string, unknown> | undefined> {
  const contentType = request.headers.get("content-type");
  if (contentType === null || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    return undefined;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^(?:0|[1-9][0-9]*)$/.test(declared) || Number(declared) > maximum)) return undefined;
  const body = await request.text();
  if (Buffer.byteLength(body, "utf8") > maximum) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Repository settings the dashboard edits through `repositories.update`. */
const DASHBOARD_REPOSITORY_SETTINGS: ReadonlySet<string> = new Set([
  "enabled",
  "requirePassedCi",
  "autoSelfReview",
  "prNotices",
  "ciSource",
  "requiredCiChecks",
]);

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key)) && keys.every((key) => Object.hasOwn(value, key));
}

function validJobId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function validId(value: unknown): value is string {
  return isValidRepositoryId(value);
}

function validText(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value;
}

const githubRepository = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

function repositoryFromUrl(
  value: Record<string, unknown>,
  repositoryHost: string,
): Omit<RepositoryConfig, "id"> | undefined {
  if (
    !exactKeys(value, ["repositoryUrl", "defaultBranch", "enabled", "requirePassedCi", "autoSelfReview"]) ||
    !validText(value.repositoryUrl, 2_048) ||
    !validText(value.defaultBranch, 256) ||
    typeof value.enabled !== "boolean" ||
    typeof value.requirePassedCi !== "boolean" ||
    typeof value.autoSelfReview !== "boolean"
  )
    return undefined;
  let url: URL;
  try {
    url = new URL(value.repositoryUrl);
  } catch {
    return undefined;
  }
  const parts = url.pathname.split("/");
  const owner = parts[1];
  const name = parts[2];
  if (
    url.protocol !== "https:" ||
    url.host !== repositoryHost ||
    url.username ||
    url.password ||
    parts.length !== 3 ||
    owner === undefined ||
    name === undefined ||
    !isGitHubRepositoryOwner(owner) ||
    !githubRepository.test(name) ||
    value.repositoryUrl !== `https://${repositoryHost}/${owner}/${name}`
  )
    return undefined;
  const externalId = `${owner}/${name}`;
  return {
    provider: "github",
    externalId,
    owner,
    name,
    defaultBranch: value.defaultBranch,
    enabled: value.enabled,
    requirePassedCi: value.requirePassedCi,
    autoSelfReview: value.autoSelfReview,
    useWebhook: false,
    ciSource: "rest_check_runs",
    requiredCiChecks: [],
  };
}

function routeId(path: string, prefix: string): string | undefined {
  if (path.indexOf(prefix) !== 0) return undefined;
  const encoded = path.slice(prefix.length);
  if (encoded.length === 0 || encoded.includes("/")) return undefined;
  try {
    const value = decodeURIComponent(encoded);
    return isValidRepositoryId(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Explicit allowlist: storage execution authority and raw agent output never leave this boundary. */
function projectDashboardExecution(session: DashboardReviewExecution): DashboardReviewExecution {
  return {
    jobId: session.jobId,
    ...(session.environmentId === undefined ? {} : { environmentId: session.environmentId }),
    ...(session.environmentLabel === undefined ? {} : { environmentLabel: session.environmentLabel }),
    repositoryId: session.repositoryId,
    ...(session.repositoryLabel === undefined ? {} : { repositoryLabel: session.repositoryLabel }),
    ...(session.authorLogin?.trim() ? { authorLogin: session.authorLogin.trim() } : {}),
    pullRequestNumber: session.pullRequestNumber,
    pullRequestUrl: session.pullRequestUrl,
    headSha: session.headSha,
    attempt: session.attempt,
    state: session.state,
    startedAt: session.startedAt,
    ...(session.finishedAt === undefined ? {} : { finishedAt: session.finishedAt }),
    cancellable: session.cancellable,
    summary: session.summary,
    ...(session.outcomeCode === undefined ? {} : { outcomeCode: session.outcomeCode }),
    ...(session.firstFailure === undefined
      ? {}
      : { firstFailure: { stage: session.firstFailure.stage, reason: session.firstFailure.reason } }),
    ...(session.result === undefined
      ? {}
      : {
          result: {
            reviewState: session.result.reviewState,
            headSha: session.result.headSha,
            submittedAt: session.result.submittedAt,
            reviewUrl: session.result.reviewUrl,
          },
        }),
  };
}

function projectDashboardHistoryPollRow(row: DashboardHistoryPollRow): DashboardHistoryPollRow {
  return row.status === "missing"
    ? { status: "missing", jobId: row.jobId, attempt: row.attempt }
    : { status: row.status, execution: projectDashboardExecution(row.execution) };
}

/** Explicit allowlist of a history page or poll; every execution passes `projectDashboardExecution`. */
function projectDashboardHistory(
  history: DashboardHistoryPage | DashboardHistoryPoll,
): DashboardHistoryPage | DashboardHistoryPoll {
  if (history.kind === "poll")
    return {
      kind: "poll",
      pageToken: history.pageToken,
      rows: history.rows.map(projectDashboardHistoryPollRow),
      newResults: history.newResults,
      observedAt: history.observedAt,
    };
  const { query, range, choices } = history;
  return {
    kind: "page",
    pageToken: history.pageToken,
    query: {
      period: query.period,
      pageSize: query.pageSize,
      order: query.order,
      repositoryIds: [...query.repositoryIds],
      states: [...query.states],
      environmentIds: [...query.environmentIds],
      unknownEnvironment: query.unknownEnvironment,
    },
    range: { period: range.period, cutoff: range.cutoff, anchor: range.anchor },
    total: history.total,
    offset: history.offset,
    rows: history.rows.map(projectDashboardExecution),
    hasPrevious: history.hasPrevious,
    hasNext: history.hasNext,
    choices: {
      repositories: choices.repositories.map((choice) => ({
        repositoryId: choice.repositoryId,
        ...(choice.repositoryLabel === undefined ? {} : { repositoryLabel: choice.repositoryLabel }),
        count: choice.count,
      })),
      environments: choices.environments.map((choice) => ({
        ...(choice.environmentId === undefined ? {} : { environmentId: choice.environmentId }),
        ...(choice.environmentLabel === undefined ? {} : { environmentLabel: choice.environmentLabel }),
        count: choice.count,
      })),
      states: choices.states.map((choice) => ({ state: choice.state, count: choice.count })),
      truncated: choices.truncated,
    },
    observedAt: history.observedAt,
  };
}

function renderDashboard(): string {
  return `<!doctype html>
<html lang="en" data-theme="parang-dark" data-mode="system">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light"><title>Parang · Review control center</title>
<script>${dashboardThemeBootScript}</script>
<style>${dashboardStyles}</style>
</head>
<body>
<header class="topbar"><div class="topbar-inner">
<a class="brand" href="#overview"><span class="brand-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16.5 9.2 6l3.3 6.4L15.4 6 20 16.5h-2.7l-2-4.3-2 4.3h-2.6l-2-4.3-2.1 4.3H4Z"/></svg></span>Parang</a>
<nav class="tabs" aria-label="Dashboard sections" role="tablist">
<button class="tab" type="button" role="tab" id="tab-overview" aria-controls="panel-overview" data-tab="overview" aria-selected="true">Overview</button>
<button class="tab" type="button" role="tab" id="tab-reviews" aria-controls="panel-reviews" data-tab="reviews" aria-selected="false">Reviews</button>
<button class="tab" type="button" role="tab" id="tab-settings" aria-controls="panel-settings" data-tab="repositories" aria-selected="false">Settings</button>
</nav>
</div></header>
<main>
<div class="notice" id="disabled-environment-drain" role="status" hidden><span class="notice-icon" aria-hidden="true">!</span><p></p></div>
<section class="tab-panel active" id="panel-overview" data-panel="overview" role="tabpanel" aria-labelledby="tab-overview">
<div class="page-head"><div><h1>Review overview</h1></div><span class="updated" id="updated-at"></span></div>
<div class="metrics">
<div class="metric"><div class="metric-label">Active reviews</div><div class="metric-value num" id="metric-active">—</div></div>
<div class="metric"><div class="metric-label">Queued</div><div class="metric-value num" id="metric-queued">—</div></div>
<div class="metric"><div class="metric-label">Completed</div><div class="metric-value num" id="metric-completed">—</div></div>
<div class="metric"><div class="metric-label">Inactive</div><div class="metric-value num" id="metric-inactive">—</div></div>
</div>
<div class="notice" id="update-hold" role="status" hidden><span class="notice-icon" aria-hidden="true">!</span><p></p></div>
<div class="section-head"><div><h2>Pull requests</h2><div class="section-meta" id="environment-summary" role="status">Review capacity loading…</div></div><div class="section-actions" id="board-actions"><a class="btn" id="manage-workers" href="#repositories/review-compute-environments">Manage workers</a></div></div>
<p class="inline-message" id="message" role="status" aria-live="polite">Loading dashboard…</p>
<p class="sr-only" id="board-action-status" role="status" aria-live="polite"></p>
<div id="board" class="board"></div>
</section>
<section class="tab-panel" id="panel-reviews" data-panel="reviews" role="tabpanel" aria-labelledby="tab-reviews">
<div class="page-head"><div><h1>Reviews</h1></div><span class="updated" id="sessions-updated-at"></span></div>
<form id="review-form" class="manual-panel" aria-labelledby="manual-review-title" novalidate>
<div class="section-head"><h2 id="manual-review-title">Manual review request</h2></div>
<div class="manual-row">
<label class="form-label" for="review-url"><span>Pull request URL <span class="req" aria-hidden="true">*</span></span><input class="field" id="review-url" name="pullRequestUrl" type="url" required autocomplete="off" placeholder="https://github.com/org/repository/pull/123"></label>
<button class="btn btn-primary" type="submit">Queue review</button>
</div>
<p class="inline-message" id="review-message" role="status" aria-live="polite"></p>
</form>
<div class="section-head"><h2>Review executions</h2><div class="section-actions" id="sessions-actions"><button class="icon-btn" id="refresh-sessions" type="button" aria-label="Refresh review executions" title="Refresh review executions"></button></div></div>
<p class="scope-note" id="sessions-scope">Last 7 days · Local time</p>
<p class="inline-message" id="sessions-message" role="status" aria-live="polite"></p>
<div id="sessions" class="history"></div>
</section>
<section class="tab-panel" id="panel-settings" data-panel="repositories" role="tabpanel" aria-labelledby="tab-settings">
<div class="page-head"><div><h1>Settings</h1></div></div>
<div class="settings-layout">
<nav class="settings-rail" aria-label="Settings sections">
<a href="#repositories" data-settings-jump="repositories">Repositories</a>
<a href="#repositories/review-compute-environments" data-settings-jump="review-compute-environments">Environments</a>
<a href="#repositories/appearance" data-settings-jump="appearance">Appearance</a>
</nav>
<div class="settings-main">
<section id="repositories" class="settings-section" tabindex="-1" aria-labelledby="repositories-title">
<div class="section-head"><h2 id="repositories-title">Repositories</h2><button class="icon-btn" id="refresh-repositories" type="button" aria-label="Refresh repositories" title="Refresh repositories"></button></div>
<p class="inline-message" id="repository-message" role="status" aria-live="polite"></p>
<div id="repository-list" class="repo-list"><div class="empty">Loading repositories…</div></div>
<details class="add-card" id="add-repository"><summary>Add repository</summary>
<form id="repository-form">
<div class="form-grid">
<label class="form-label wide"><span>Repository URL <span class="req" aria-hidden="true">*</span></span><input class="field" name="repositoryUrl" type="url" required autocomplete="off" placeholder="https://github.com/owner/repository"></label>
<label class="form-label"><span>Default branch <span class="req" aria-hidden="true">*</span></span><input class="field" name="defaultBranch" value="main" placeholder="main" required></label>
<label class="ui-switch"><input name="enabled" type="checkbox" role="switch" checked> Automatic reviews</label>
<label class="ui-switch"><input name="requirePassedCi" type="checkbox" role="switch" checked> Require passed CI</label>
<label class="ui-switch"><input name="autoSelfReview" type="checkbox" role="switch" checked> Auto self-review</label>
</div>
<div class="card-actions"><button class="btn btn-primary" type="submit">Add repository</button></div>
</form></details>
</section>
${dashboardEnvironmentsHtml}
${dashboardAppearanceMarkup}
</div></div>
</section>
<footer class="version-footer" id="parang-version"></footer>
</main>
<dialog id="stop-dialog" aria-labelledby="stop-title"><div class="dialog-inner">
<h2 id="stop-title">Stop this review?</h2>
<p class="dialog-copy" id="stop-copy">This cancels the durable review and stops active runtime work.</p>
<div class="dialog-actions"><button class="btn" id="stop-close" type="button">Keep running</button><button class="btn btn-danger" id="stop-confirm" type="button">Stop review</button></div>
</div></dialog>
<dialog id="dismiss-dialog" aria-labelledby="dismiss-title"><div class="dialog-inner">
<h2 id="dismiss-title">Dismiss this merged review?</h2>
<p class="dialog-copy" id="dismiss-copy">This hides the merged evidence from every dashboard lane until GitHub records new evidence.</p>
<div class="dialog-actions"><button class="btn" id="dismiss-close" type="button">Keep visible</button><button class="btn btn-danger" id="dismiss-confirm" type="button">Dismiss</button></div>
</div></dialog>
<script>${dashboardClientCore}
${dashboardPrimitivesScript}
${dashboardFiltersScript}
${dashboardOverviewScript}
${dashboardShellScript}
${dashboardSettingsScript}
${dashboardReviewsScript}
${dashboardEnvironmentsScript}
${dashboardAppearanceScript}
${dashboardBootScript}</script></body></html>`;
}
type DashboardRequeueReason =
  | "stale_or_publication_owned"
  | "completed_or_publication_owned"
  | "publication_pending"
  | "result_unknown"
  | "superseded_or_result"
  | "superseded"
  | "other";
function projectRequeueReason(reason: string | null): DashboardRequeueReason | null {
  switch (reason) {
    case null:
    case "stale_or_publication_owned":
    case "completed_or_publication_owned":
    case "publication_pending":
    case "result_unknown":
    case "superseded_or_result":
    case "superseded":
      return reason;
    default:
      return "other";
  }
}
function projectEnvironmentRequeue(operation: import("../storage/repository-types.js").EnvironmentRequeueOperation) {
  return {
    id: operation.id,
    environmentId: operation.environmentId,
    environmentRevision: operation.environmentRevision,
    items: operation.items.map(({ jobId, attempt, pullRequestNumber, state, reason }) => ({
      jobId,
      attempt,
      pullRequestNumber,
      state,
      reason: projectRequeueReason(reason),
    })),
  };
}
export function createDashboardHandler(options: DashboardHandlerOptions): DashboardHandler {
  const suppliedAuth =
    options.auth ??
    (options.username === undefined && options.password === undefined
      ? undefined
      : { username: options.username ?? "", password: options.password ?? "" });
  if (suppliedAuth !== undefined && (suppliedAuth.username.length === 0 || suppliedAuth.password.length === 0))
    throw new TypeError("Dashboard credentials must not be empty");
  const maximum = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maximum) || maximum < 1)
    throw new TypeError("Dashboard body limit must be a positive safe integer");
  const version = options.version === undefined ? undefined : versionLine(options.version);
  return async (request: Request): Promise<Response> => {
    if (suppliedAuth !== undefined && !authenticated(request, suppliedAuth)) return unauthorized();
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/dashboard" || path === "/dashboard/") {
      return request.method === "GET"
        ? withSecurityHeaders(
            new Response(renderDashboard(), { headers: { "content-type": "text/html; charset=utf-8" } }),
          )
        : methodNotAllowed("GET");
    }
    if (path.indexOf("/dashboard/api/") !== 0) return text("Not found", 404);
    if (path === "/dashboard/api/status") {
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      // Only this route carries the version: the shared status operation keeps its shape.
      const status = options.controls.status();
      return json(version === undefined ? status : { ...status, version });
    }
    if (path === "/dashboard/api/environment-requeue") {
      if (request.method !== "GET" && request.method !== "POST") return apiMethodNotAllowed("GET, POST");
      if (!sameOrigin(request)) return json({ error: "Origin is not allowed" }, 403);
      const controls = options.controls;
      if (request.method === "GET" && url.searchParams.has("operationId")) {
        const ids = url.searchParams.getAll("operationId");
        const id = ids[0];
        if (ids.length !== 1 || !id || id.length > 255 || url.searchParams.has("environmentId"))
          return json({ error: "Invalid operation lookup" }, 400);
        if (!controls.getEnvironmentRequeue) return json({ error: "environment_adapter_unavailable" }, 503);
        try {
          const operation = controls.getEnvironmentRequeue(id);
          return json({ operation: operation === null ? null : projectEnvironmentRequeue(operation) });
        } catch {
          return json({ error: "Unable to read requeue operation" }, 503);
        }
      }
      if (
        !controls.listEnvironmentRequeueTargets ||
        !controls.listEnvironmentRequeues ||
        !controls.beginEnvironmentRequeue
      )
        return json({ error: "environment_adapter_unavailable" }, 503);
      if (request.method === "GET") {
        const id = url.searchParams.get("environmentId");
        if (!id || id.length > 255) return json({ error: "Invalid environment" }, 400);
        try {
          return json({
            targets: controls
              .listEnvironmentRequeueTargets(id)
              .map(({ jobId, attempt, pullRequestNumber }) => ({ jobId, attempt, pullRequestNumber })),
            operations: controls.listEnvironmentRequeues(id).map(projectEnvironmentRequeue),
          });
        } catch {
          return json({ error: "Unable to read requeue operations" }, 503);
        }
      }
      const body = (await readJson(request, maximum)) as Record<string, unknown> | null;
      if (
        !body ||
        Object.keys(body).sort().join(",") !== "environmentId,id,revision,targets" ||
        typeof body.id !== "string" ||
        !body.id ||
        body.id.length > 255 ||
        typeof body.environmentId !== "string" ||
        !body.environmentId ||
        body.environmentId.length > 255 ||
        !Number.isSafeInteger(body.revision) ||
        (body.revision as number) < 1 ||
        !Array.isArray(body.targets) ||
        body.targets.length > 1000 ||
        body.targets.some(
          (target: unknown) =>
            !target ||
            typeof target !== "object" ||
            Object.keys(target).sort().join(",") !== "attempt,jobId,pullRequestNumber" ||
            typeof (target as { jobId?: unknown }).jobId !== "string" ||
            !(target as { jobId: string }).jobId ||
            (target as { jobId: string }).jobId.length > 255 ||
            !Number.isSafeInteger((target as { attempt?: unknown }).attempt) ||
            (target as { attempt: number }).attempt < 1 ||
            !Number.isSafeInteger((target as { pullRequestNumber?: unknown }).pullRequestNumber) ||
            (target as { pullRequestNumber: number }).pullRequestNumber < 1,
        )
      )
        return json({ error: "Invalid requeue confirmation" }, 400);
      try {
        return json(
          projectEnvironmentRequeue(
            controls.beginEnvironmentRequeue(body.id, body.environmentId, body.revision as number, body.targets),
          ),
          202,
        );
      } catch (error) {
        return error instanceof TypeError
          ? json(
              {
                error: "The confirmation is stale or conflicts with an existing operation",
                code: "environment_requeue_rejected",
              },
              409,
            )
          : json({ error: "Unable to start requeue operation" }, 503);
      }
    }
    if (path === "/dashboard/api/environments") {
      if (request.method !== "GET" && request.method !== "POST") return apiMethodNotAllowed("GET, POST");
      if (!sameOrigin(request)) return json({ error: "Origin is not allowed" }, 403);
      if (request.method === "GET") {
        if (options.controls.listComputeEnvironments === undefined)
          return json({ error: "environment_adapter_unavailable" }, 503);
        try {
          return json(projectComputeEnvironmentList(await options.controls.listComputeEnvironments()));
        } catch {
          return json({ error: "Unable to read compute environments" }, 503);
        }
      }
      const body = await readJson(request, maximum);
      let mutation: ComputeEnvironmentMutation;
      try {
        mutation = parseComputeEnvironmentMutation(body);
      } catch {
        return json({ error: "Invalid compute environment mutation" }, 400);
      }
      if (options.controls.mutateComputeEnvironment === undefined)
        return json({ error: "environment_adapter_unavailable" }, 503);
      try {
        const raw = await options.controls.mutateComputeEnvironment(mutation);
        const result = raw as {
          status?: unknown;
          environment?: DashboardComputeEnvironment;
          probeGeneration?: unknown;
          probeRevision?: unknown;
        } | null;
        return json({
          status: typeof result?.status === "string" ? result.status : "saved",
          ...(result?.status === "requested" &&
          (mutation.action === "test" || mutation.action === "retry") &&
          typeof result.probeGeneration === "number" &&
          Number.isSafeInteger(result.probeGeneration) &&
          result.probeGeneration > 0 &&
          typeof result.probeRevision === "number" &&
          Number.isSafeInteger(result.probeRevision) &&
          result.probeRevision === mutation.expectedRevision
            ? { probeGeneration: result.probeGeneration, probeRevision: result.probeRevision }
            : {}),
          ...(result?.environment === undefined ? {} : { environment: projectComputeEnvironment(result.environment) }),
        });
      } catch (error) {
        if (error instanceof EnvironmentBusyControlError)
          return json(
            {
              error:
                "Worker has active, unresolved, or held worktree custody. Drain and reconcile it before removal or connection changes.",
              code: "environment_busy",
            },
            409,
          );
        if (error instanceof ControlError && error.code === "CONFLICT")
          return json(
            {
              error: "Worker settings changed. Reload saved settings before editing.",
              code: "environment_conflict",
            },
            409,
          );
        if (error instanceof ControlError && error.code === "NOT_FOUND")
          return json({ error: "Compute environment not found", code: "not_found" }, 404);
        if (error instanceof ControlError && error.code === "USAGE")
          return json({ error: "Invalid compute environment settings" }, 400);
        return json({ error: "Unable to change compute environment" }, 503);
      }
    }
    if (path === "/dashboard/api/concurrency") return json({ error: "not_found" }, 404);
    if ((path === "/dashboard/api/cancel" || path === "/dashboard/api/cancel-queued") && request.method !== "POST")
      return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/retry" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/dismiss-stopped" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/repositories/refresh" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE")
      return apiMethodNotAllowed("GET, POST, DELETE");
    if (!sameOrigin(request)) return json({ error: "Origin is not allowed" }, 403);

    if (path === "/dashboard/api/repositories" && request.method === "GET") {
      return options.controls.repositories === undefined
        ? json({ error: "repository_adapter_unavailable" }, 503)
        : json(await options.controls.repositories.list());
    }
    if (path === "/dashboard/api/repositories/status" && request.method === "GET") {
      return options.controls.repositories === undefined
        ? json({ error: "repository_adapter_unavailable" }, 503)
        : json(await options.controls.repositories.status());
    }
    if (path === "/dashboard/api/repositories/settings" && request.method !== "POST")
      return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/repositories/management" && request.method !== "POST")
      return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/repositories/use-webhook" && request.method !== "POST")
      return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/sessions") {
      if (request.method !== "GET") return apiMethodNotAllowed("GET");
      if (options.controls.sessions === undefined) return json({ error: "session_adapter_unavailable" }, 503);
      try {
        const history = await options.controls.sessions.history(parseDashboardHistoryParams(url.searchParams));
        return json(projectDashboardHistory(history));
      } catch (error) {
        if (!(error instanceof DashboardHistoryError)) throw error;
        return json({ error: error.message, code: error.code }, error.code === "invalid_request" ? 400 : 409);
      }
    }
    if (path === "/dashboard/api/dismiss" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/dismiss-completed" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (request.method === "DELETE") {
      const repositoryId = routeId(path, "/dashboard/api/repositories/");
      if (repositoryId !== undefined) {
        if (options.controls.repositories === undefined) return json({ error: "repository_adapter_unavailable" }, 503);
        const removed = await options.controls.repositories.remove(repositoryId);
        return removed ? json({ status: "removed", id: repositoryId }) : json({ error: "not_found" }, 404);
      }
      return json({ error: "not_found" }, 404);
    }
    const body = await readJson(request, maximum);
    if (body === undefined) return json({ error: "Expected a JSON object" }, 400);
    if (path === "/dashboard/api/repositories/refresh") {
      if (!exactKeys(body, [])) return json({ error: "Expected an empty JSON object" }, 400);
      const refresh = options.controls.repositories?.refresh;
      if (refresh === undefined) return json({ error: "repository_refresh_adapter_unavailable" }, 503);
      try {
        await refresh();
        return json({ status: "refreshed" });
      } catch {
        return json({ error: "Unable to refresh repositories" }, 502);
      }
    }
    if (path === "/dashboard/api/priority") {
      if (
        !exactKeys(body, ["jobId", "priority"]) ||
        !validJobId(body.jobId) ||
        typeof body.priority !== "number" ||
        !Number.isSafeInteger(body.priority) ||
        body.priority < -100 ||
        body.priority > 100
      )
        return json({ error: "jobId and integer priority (-100..100) are required" }, 400);
      const result = options.controls.setPriority(body.jobId, body.priority);
      return result === "updated"
        ? json({ status: result, jobId: body.jobId, priority: body.priority })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/cancel") {
      if (
        !exactKeys(body, ["jobId", "attempt"]) ||
        !validJobId(body.jobId) ||
        typeof body.attempt !== "number" ||
        !Number.isSafeInteger(body.attempt) ||
        body.attempt < 1
      )
        return json({ error: "jobId and a positive integer attempt are required" }, 400);
      const result = await options.controls.cancel(body.jobId, body.attempt);
      return result === "cancelled"
        ? json({ status: result, jobId: body.jobId })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/cancel-queued") {
      if (options.controls.cancelQueued === undefined)
        return json({ error: "queued_cancellation_adapter_unavailable" }, 503);
      if (
        !exactKeys(body, ["jobId", "queuedAt", "afterAttempt"]) ||
        !validJobId(body.jobId) ||
        !validText(body.queuedAt, 64) ||
        typeof body.afterAttempt !== "number" ||
        !Number.isSafeInteger(body.afterAttempt) ||
        body.afterAttempt < 0
      )
        return json({ error: "jobId, queuedAt and a nonnegative integer afterAttempt are required" }, 400);
      const result = await options.controls.cancelQueued(body.jobId, body.queuedAt, body.afterAttempt);
      return result === "cancelled"
        ? json({ status: result, jobId: body.jobId })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/retry") {
      if (options.controls.retry === undefined) return json({ error: "retry_adapter_unavailable" }, 503);
      // A confirmed unresolved-POST retry names the head on the card it confirms.
      const unresolvedPost = body.unresolvedPost === true;
      if (
        !exactKeys(body, unresolvedPost ? ["jobId", "unresolvedPost", "headSha"] : ["jobId"]) ||
        !validJobId(body.jobId) ||
        (unresolvedPost && (typeof body.headSha !== "string" || !/^[0-9a-f]{40}$/i.test(body.headSha)))
      )
        return json({ error: unresolvedPost ? "jobId and the card's headSha are required" : "jobId is required" }, 400);
      try {
        const result = await options.controls.retry(body.jobId, unresolvedPost ? (body.headSha as string) : undefined);
        return result === "requeued"
          ? json({ status: result, jobId: body.jobId }, 202)
          : json({ error: retryRefusalMessage(body.jobId, result), code: result }, result === "not_found" ? 404 : 409);
      } catch (error) {
        return reviewSubmissionFailure(error);
      }
    }
    if (path === "/dashboard/api/dismiss") {
      if (
        !exactKeys(body, ["repositoryId", "pullRequestNumber", "headSha", "submittedAt"]) ||
        !validText(body.submittedAt, 64) ||
        !Number.isFinite(Date.parse(body.submittedAt)) ||
        !validId(body.repositoryId) ||
        typeof body.pullRequestNumber !== "number" ||
        !Number.isSafeInteger(body.pullRequestNumber) ||
        body.pullRequestNumber < 1 ||
        typeof body.headSha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(body.headSha)
      ) {
        return json({ error: "repositoryId, pullRequestNumber, headSha and submittedAt are required" }, 400);
      }
      const result = options.controls.dismissMerged(
        body.repositoryId,
        body.pullRequestNumber,
        body.headSha,
        body.submittedAt,
      );
      // An exact replay is the same idempotent success for the dashboard.
      return result === "dismissed" || result === "already_dismissed"
        ? json({
            status: "dismissed",
            repositoryId: body.repositoryId,
            pullRequestNumber: body.pullRequestNumber,
            headSha: body.headSha,
            submittedAt: body.submittedAt,
          })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/dismiss-completed") {
      if (options.controls.dismissCompleted === undefined)
        return json({ error: "completed_dismissal_adapter_unavailable" }, 503);
      if (
        !exactKeys(body, ["repositoryId", "pullRequestNumber", "headSha", "submittedAt", "dismissalEpoch"]) ||
        !validText(body.dismissalEpoch) ||
        !validText(body.submittedAt, 64) ||
        !validId(body.repositoryId) ||
        typeof body.pullRequestNumber !== "number" ||
        !Number.isSafeInteger(body.pullRequestNumber) ||
        body.pullRequestNumber < 1 ||
        typeof body.headSha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(body.headSha)
      ) {
        return json(
          { error: "repositoryId, pullRequestNumber, headSha, submittedAt and dismissalEpoch are required" },
          400,
        );
      }
      const result = options.controls.dismissCompleted(
        body.repositoryId,
        body.pullRequestNumber,
        body.headSha,
        body.submittedAt,
        body.dismissalEpoch,
      );
      return result === "dismissed" || result === "already_dismissed"
        ? json({
            status: "dismissed",
            repositoryId: body.repositoryId,
            pullRequestNumber: body.pullRequestNumber,
            headSha: body.headSha,
          })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/dismiss-stopped") {
      if (options.controls.dismissStopped === undefined)
        return json({ error: "stopped_dismissal_adapter_unavailable" }, 503);
      if (!exactKeys(body, ["jobId", "stopToken"]) || !validJobId(body.jobId) || !validJobId(body.stopToken))
        return json({ error: "jobId and stopToken are required" }, 400);
      const result = options.controls.dismissStopped(body.jobId, body.stopToken);
      return result === "dismissed" || result === "already_dismissed"
        ? json({ status: "dismissed", jobId: body.jobId, stopToken: body.stopToken })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/reviews") {
      if (options.controls.submitReview === undefined) return json({ error: "review_adapter_unavailable" }, 503);
      if (!exactKeys(body, ["pullRequestUrl"]) || !validText(body.pullRequestUrl, 2_048))
        return json({ error: "pullRequestUrl is required" }, 400);
      try {
        const result = await options.controls.submitReview(body.pullRequestUrl);
        // A new review is 202 and a live one that answers the request is 200;
        // a request that queued nothing for a known reason is 409.
        if (result.status === "accepted") return json(result, 202);
        if (result.status === "live" || result.status === "duplicate") return json(result, 200);
        return json({ ...result, error: result.message, code: result.status }, 409);
      } catch (error) {
        return reviewSubmissionFailure(error);
      }
    }
    if (path === "/dashboard/api/repositories") {
      const repository = repositoryFromUrl(body, options.repositoryHost ?? "github.com");
      if (repository === undefined) return json({ error: "invalid_repository" }, 400);
      if (options.controls.repositories === undefined) return json({ error: "repository_adapter_unavailable" }, 503);
      try {
        const existing = (await options.controls.repositories.list()).find(
          (candidate) =>
            candidate.provider === repository.provider &&
            candidate.externalId.toLowerCase() === repository.externalId.toLowerCase(),
        );
        const id = existing?.id ?? githubRepositoryId(repository.externalId);
        if (!validId(id)) return json({ error: "invalid_repository" }, 400);
        if (existing !== undefined) return json({ error: "repository_already_configured", id }, 409);
        // A repository that is not in the list (removed, or reviewed once manually)
        // keeps its row; adding it lists it again with the same id and history.
        const stored = await options.controls.repositories.add({ ...repository, id });
        return json({ status: "added", id: stored?.id ?? id }, 201);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 422);
      }
    }
    if (path === "/dashboard/api/repositories/settings") {
      // The same update as `parang repo update`, which validates the values.
      const repositories = options.controls.repositories;
      if (repositories?.update === undefined) return json({ error: "repository_policy_adapter_unavailable" }, 503);
      const { repositoryId, ...patch } = body;
      if (
        !validId(repositoryId) ||
        Object.keys(patch).length === 0 ||
        !Object.keys(patch).every((key) => DASHBOARD_REPOSITORY_SETTINGS.has(key))
      )
        return json(
          { error: `repositoryId and one of ${[...DASHBOARD_REPOSITORY_SETTINGS].join(", ")} are required` },
          400,
        );
      const current = (await repositories.list()).find((repository) => repository.id === repositoryId);
      if (current === undefined) return json({ error: "not_found" }, 404);
      try {
        const result = await repositories.update(repositoryId, patch as RepositoryPolicyPatch);
        // Whether a review queued or running under the previous review identity was queued again under the new one.
        return json({
          status: result.outcome,
          repositoryId,
          ...patch,
          reviewsRequeued: result.reviewsRequeued === true,
        });
      } catch (error) {
        return json(
          { error: error instanceof Error ? error.message : String(error) },
          error instanceof ControlError && error.code === "USAGE" ? 400 : 422,
        );
      }
    }
    if (path === "/dashboard/api/repositories/management") {
      const setManaged = options.controls.repositories?.setManaged;
      if (setManaged === undefined) return json({ error: "repository_management_adapter_unavailable" }, 503);
      if (
        !exactKeys(body, ["repositoryId", "managed", "expectedRevision"]) ||
        !validId(body.repositoryId) ||
        typeof body.managed !== "boolean" ||
        typeof body.expectedRevision !== "number" ||
        !Number.isSafeInteger(body.expectedRevision) ||
        body.expectedRevision < 0
      )
        return json({ error: "repositoryId, managed and expectedRevision are required" }, 400);
      const result = await setManaged(body.repositoryId, body.managed, body.expectedRevision);
      if (result.kind === "not_found") return json({ error: "not_found" }, 404);
      if (result.kind === "conflict")
        return json(
          {
            error: "Repository management changed. Refresh the latest state and review it before trying again.",
            code: "management_conflict",
            managed: result.managed,
            revision: result.revision,
          },
          409,
        );
      return json({ status: "updated", managed: result.managed, revision: result.revision });
    }
    if (path === "/dashboard/api/repositories/use-webhook") {
      const setUseWebhook = options.controls.repositories?.setUseWebhook;
      if (setUseWebhook === undefined) return json({ error: "repository_webhook_adapter_unavailable" }, 503);
      if (
        !exactKeys(body, ["repositoryId", "useWebhook"]) ||
        !validId(body.repositoryId) ||
        typeof body.useWebhook !== "boolean"
      ) {
        return json({ error: "repositoryId and useWebhook are required" }, 400);
      }
      let result: Awaited<ReturnType<typeof setUseWebhook>>;
      try {
        result = await setUseWebhook(body.repositoryId, body.useWebhook);
      } catch (error) {
        if (error instanceof ControlError && error.code === "USAGE") return json({ error: error.message }, 400);
        throw error;
      }
      return result === "updated" || result === "pending"
        ? json(
            { status: result, repositoryId: body.repositoryId, useWebhook: body.useWebhook },
            result === "pending" ? 202 : 200,
          )
        : json({ error: result }, 404);
    }
    return json({ error: "not_found" }, 404);
  };
}

export function dashboardSecurityHeaders(response: Response): Response {
  return withSecurityHeaders(response);
}
