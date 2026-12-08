import { randomUUID, timingSafeEqual } from "node:crypto";
import { githubRepositoryId, isValidRepositoryId } from "../config/load.js";
import type { RepositoryConfig } from "../config/types.js";
import { ControlError, type RepositoryPolicyPatch } from "../control/protocol.js";
import { isGhPullRequestNotFound } from "../github-user/gh-gateway-repository.js";
import { classifyGhError } from "../github-user/rate-limit.js";
import { isGitHubRepositoryOwner } from "../github-user/types.js";
import type { ReviewIngressOutcome } from "../ingress/dispatch.js";
import { GitHubPullRequestNotAccessibleError, GitHubReviewTargetError } from "../ingress/github.js";
import { errorLocation, StructuredLogger } from "../observability/logger.js";
import {
  type DashboardCard,
  type DashboardReviewExecution,
  type RetryReviewOutcome,
  UnresolvedPostSettleError,
} from "../storage/repository-types.js";
import { type ParangBuild, versionLine } from "../version.js";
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
  readonly remove: (id: string) => Promise<boolean> | boolean;
  readonly setUseWebhook?: (
    repositoryId: string,
    useWebhook: boolean,
  ) => Promise<"updated" | "not_found" | "pending"> | "updated" | "not_found" | "pending";
}

export interface DashboardSessions {
  readonly list: () => Promise<readonly DashboardReviewExecution[]> | readonly DashboardReviewExecution[];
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
  readonly retry?: (jobId: string, unresolvedPostHead?: string) => Promise<RetryReviewOutcome> | RetryReviewOutcome;
  readonly dismissMerged: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ) => "dismissed" | "not_found" | "conflict";
  readonly dismissCompleted?: (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ) => "dismissed" | "not_found" | "conflict";
  readonly dismissStopped?: (jobId: string, stopToken: string) => "dismissed" | "not_found" | "conflict";
  readonly listComputeEnvironments?: () => DashboardComputeEnvironmentList | Promise<DashboardComputeEnvironmentList>;
  readonly mutateComputeEnvironment?: (mutation: ComputeEnvironmentMutation) => unknown | Promise<unknown>;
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

function renderDashboard(): string {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parang · Review control center</title>
<style>
:root{color-scheme:dark;--bg:#0b0c0f;--panel:#121419;--panel-2:#17191f;--line:#2a2d35;--line-strong:#3b3f4a;--ink:#f7f7f8;--muted:#9a9ca5;--subtle:#747781;--purple:#a78bfa;--purple-strong:#8b5cf6;--green:#5ee6a8;--yellow:#f7ca70;--red:#fb7185;--blue:#7dd3fc;--radius:12px}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 18% -12%,#202037 0,#0b0c0f 42rem);color:var(--ink);font:14px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}button,input,select{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--purple);outline-offset:2px}main{max-width:1440px;margin:0 auto;padding:28px clamp(16px,4vw,56px) 64px}.icon-button,.secondary,.primary,.danger{border:1px solid var(--line);background:var(--panel-2);color:var(--ink);border-radius:8px;padding:8px 12px;min-height:40px}.icon-button{display:grid;place-items:center;padding:8px;min-width:40px}.icon-button svg{width:16px;height:16px;fill:currentColor}.primary{background:var(--purple-strong);border-color:#a78bfa66}.primary:hover{background:#9b73fa}.secondary:hover,.icon-button:hover{border-color:var(--line-strong);background:#20232c}.danger{color:#ff9cab;border-color:#763644}.danger:hover{background:#321820}.tabs{display:flex;gap:3px;border-bottom:1px solid var(--line)}.tab{border:0;border-bottom:2px solid transparent;background:none;color:var(--muted);padding:11px 14px;margin-bottom:-1px}.tab[aria-selected=true]{color:var(--ink);border-bottom-color:var(--purple)}.tab-panel{display:none}.tab-panel.active{display:block}.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:22px 0}.metric{background:#111319aa;border:1px solid var(--line);border-radius:var(--radius);padding:16px}.metric-label{color:var(--muted);font-size:12px}.metric-value{font-size:26px;font-weight:650;letter-spacing:-.04em;margin-top:4px}.metric-note{color:var(--subtle);font-size:12px;margin-top:2px}.section-head{display:flex;justify-content:space-between;align-items:center;gap:16px;margin:26px 0 12px}.section-head h2{font-size:16px;margin:0;letter-spacing:-.02em}.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.field,.select{border:1px solid var(--line);background:#0e1014;color:var(--ink);border-radius:8px;padding:8px 10px;min-width:0;min-height:40px}.field::placeholder{color:var(--subtle)}.number{width:88px}.panel{background:#111319aa;border:1px solid var(--line);border-radius:var(--radius);padding:16px}.board{display:grid;grid-template-columns:repeat(4,minmax(220px,1fr));gap:12px;align-items:start}.lane{min-height:130px;background:#101116aa;border:1px solid var(--line);border-radius:var(--radius);padding:12px}.lane-head{display:flex;justify-content:space-between;align-items:center;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em}.lane-count{color:var(--subtle);font-variant-numeric:tabular-nums}.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:13px;margin-top:10px;box-shadow:0 5px 16px #00000017}.card:hover{border-color:#4a4e5a}.card-title{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}.pr{font-size:14px;font-weight:620;overflow-wrap:anywhere}.repo{color:var(--muted);font-size:12px;overflow-wrap:anywhere}.status-dot{width:7px;height:7px;border-radius:50%;background:var(--subtle);margin-top:6px;flex:none}.status-dot.running{background:var(--blue);box-shadow:0 0 0 4px #7dd3fc18}.status-dot.queued{background:var(--yellow)}.status-dot.done{background:var(--green)}.status-dot.stopped{background:var(--red)}.status-dot.waiting{background:var(--purple)}.card-meta{color:var(--subtle);font-size:12px;margin-top:9px;display:flex;gap:7px;flex-wrap:wrap}.chip{border:1px solid var(--line);border-radius:999px;padding:2px 7px;color:var(--muted);font-size:11px}.card-actions{display:flex;gap:7px;align-items:center;margin-top:12px}.card-actions .select{padding:6px 8px;font-size:12px;flex:1}.small-button{padding:6px 9px;font-size:12px}
.empty{padding:22px 8px;color:var(--subtle);font-size:13px;text-align:center}.inline-message{min-height:20px;color:var(--muted);font-size:13px;margin:12px 0}.error{color:#ff9cab}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:var(--radius)}table{border-collapse:collapse;width:100%;min-width:700px}th,td{text-align:left;padding:12px 14px;border-bottom:1px solid var(--line)}th{color:var(--subtle);font-size:11px;text-transform:uppercase;letter-spacing:.08em;font-weight:550}td{color:var(--muted)}tr:last-child td{border-bottom:0}.repo-name,.session-name{color:var(--ink);font-weight:600}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.form-grid .wide{grid-column:1/-1}.form-label{display:flex;flex-direction:column;gap:6px;color:var(--muted);font-size:12px}.check{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px}.check input{accent-color:var(--purple)}dialog{border:1px solid var(--line-strong);border-radius:14px;background:#171920;color:var(--ink);padding:0;width:min(420px,calc(100vw - 32px));box-shadow:0 24px 90px #000b}dialog::backdrop{background:#050509b8;backdrop-filter:blur(3px)}.dialog-inner{padding:22px}.dialog-inner h2{font-size:17px;margin:0 0 7px}.dialog-inner p{color:var(--muted);margin:0 0 20px}.dialog-actions{display:flex;justify-content:flex-end;gap:8px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:1050px){.board{grid-template-columns:repeat(2,minmax(220px,1fr))}}@media(max-width:680px){main{padding:20px 14px 44px}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.board{grid-template-columns:1fr}.form-grid{grid-template-columns:1fr}.form-grid .wide{grid-column:auto}}
</style><style>
/* VoltAgent awesome-design-md / linear.app: literal dark-system override. */
:root{--bg:#010102;--panel:#0f1011;--panel-2:#141516;--line:#23252a;--line-strong:#23252a;--ink:#f7f8f8;--muted:#a0a0a8;--subtle:#6f7078;--purple:#5e6ad2;--purple-strong:#828fff;--green:#5e6ad2;--yellow:#828fff;--red:#5e6ad2;--blue:#828fff;--radius:8px}body{background:#010102}.danger{background:transparent;border-color:#b83b4b;color:#fb7185}.danger:hover{background:#3a151b;border-color:#e05262;color:#fecdd3}
.status-dot{display:none}.card-title{align-items:flex-start}.card-top-actions{display:flex;gap:6px;margin-left:auto}.card-top-actions .icon-button{width:32px;min-width:32px;height:32px;min-height:32px;padding:0;display:grid;place-items:center;border-radius:50%}.card-top-actions svg{width:15px;height:15px;fill:currentColor}.card-top-actions .danger{color:#fb7185}.card-top-actions .danger:hover{color:#fecdd3}
.chip.verdict-changes{background:#4a1f2a;border-color:#9f3149;color:#ffd6df}.chip.verdict-approved{background:#153b2b;border-color:#2f8d62;color:#c9f7df}.chip.verdict-ci{background:#4a3916;border-color:#a77b20;color:#fff0b8}.chip.verdict-merged{background:#302152;border-color:#7250b5;color:#e4d8ff}
.chip.queued-review-requested{background:#3b3d45;border-color:#777985;color:#f0f1f4}.chip.queued-ci-running{background:#4a3916;border-color:#a77b20;color:#fff0b8}.chip.queued-ci-failed{background:#4a1f2a;border-color:#9f3149;color:#ffd6df}.chip.queued-ready{background:#153b2b;border-color:#2f8d62;color:#c9f7df}
.card-subline{margin-top:3px;color:var(--subtle);font-size:12px;line-height:1.35}.card-subline span{display:block}
.board-status{display:flex;align-items:center;gap:12px;margin-bottom:16px}.board-status .inline-message{margin:0;min-width:0;overflow-wrap:anywhere}.card-sort{margin-left:auto;flex-shrink:0;display:inline-flex;align-items:center;gap:6px}.card-sort svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7}.card-sort[aria-pressed="true"] svg{transform:scaleY(-1)}
.board-controls{display:flex;align-items:center;gap:8px;margin-left:auto;flex-shrink:0}.board-controls .card-sort{margin-left:0}
.card-fold{display:inline-flex;align-items:center;gap:6px}.card-fold svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7}.card-fold[aria-pressed="false"] .fold-out,.card-fold[aria-pressed="true"] .fold-in{display:none}
.lane-more{margin-top:10px;color:var(--muted);font-size:12px;text-align:center}
.version-footer{margin-top:40px;color:var(--muted);font-size:12px;text-align:center}
.card-actions select.select{appearance:none;padding-right:36px;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 17px) center,calc(100% - 12px) center;background-size:5px 5px;background-repeat:no-repeat}
@media (forced-colors: active){.card-actions select.select{appearance:auto;background-image:none}}
.toggle-switch{display:inline-flex;align-items:center;gap:10px;cursor:pointer;user-select:none}.toggle-switch input{appearance:none;width:38px;height:22px;margin:0;padding:2px;border:1px solid #3b3e46;border-radius:999px;background:#24262c;display:inline-flex;align-items:center;transition:background-color .16s ease,border-color .16s ease,box-shadow .16s ease}.toggle-switch input::after{content:"";width:16px;height:16px;border-radius:50%;background:#a0a0a8;box-shadow:0 1px 3px #0009;transform:translateX(0);transition:transform .16s ease,background-color .16s ease}.toggle-switch input:checked{border-color:#828fff;background:#5e6ad2;box-shadow:0 0 0 1px #828fff33}.toggle-switch input:checked::after{background:#fff;transform:translateX(16px)}.toggle-switch input:disabled{cursor:not-allowed;opacity:.55}.toggle-switch:has(input:disabled){cursor:not-allowed;color:var(--muted)}
.table-wrap table{font-size:13px}.table-wrap th,.table-wrap td,.table-wrap td *{font-size:inherit}.execution-table{min-width:850px}.execution-table th{white-space:nowrap}.execution-table td{vertical-align:top}.execution-table td:first-child{min-width:180px}.execution-table .execution-status{min-width:260px;max-width:440px}.execution-table a{color:var(--ink);text-decoration:none}.execution-table a:hover{text-decoration:underline}.execution-meta{color:var(--muted);margin-top:6px;overflow-wrap:anywhere}.execution-summary{margin-top:8px;white-space:pre-wrap;overflow-wrap:anywhere}.execution-time{white-space:nowrap;font-variant-numeric:tabular-nums}.execution-time time{display:block}.chip.execution-failed{background:#4a1f2a;border-color:#9f3149;color:#ffd6df}
#review-compute-environments{scroll-margin-top:24px}#review-compute-environments:focus-visible{outline:2px solid var(--purple);outline-offset:6px}#review-compute-environments .panel{margin-bottom:16px;overflow-wrap:anywhere}#review-compute-environments .form-label{min-width:0}#review-compute-environments :is(.field,.select){width:100%;min-width:0}#review-compute-environments .inline-message:empty{display:none}#review-compute-environments .toggle-switch{align-self:end;justify-self:start;min-height:40px}#review-compute-environments .worker-meta{color:var(--muted);font-size:13px}#review-compute-environments .worker-actions{flex-wrap:wrap;align-items:center}#environment-summary{overflow-wrap:anywhere}#manage-workers{white-space:nowrap;text-decoration:none}.section-head:has(#environment-summary){flex-wrap:wrap}.toolbar:has(#environment-summary){flex-wrap:wrap}@media(max-width:640px){#review-compute-environments .form-grid{grid-template-columns:minmax(0,1fr)}.toolbar:has(#environment-summary){align-items:flex-start;flex-direction:column}}
@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:0.01ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important;transition-duration:0.01ms!important}}
</style></head><body><main>
<nav class="tabs" aria-label="Dashboard sections"><button class="tab" type="button" data-tab="overview" aria-selected="true">Overview</button><button class="tab" type="button" data-tab="reviews" aria-selected="false">Reviews</button><button class="tab" type="button" data-tab="repositories" aria-selected="false">Settings</button></nav>
<section class="tab-panel active" data-panel="overview"><div class="metrics"><div class="metric"><div class="metric-label">Active reviews</div><div class="metric-value" id="metric-active">—</div></div><div class="metric"><div class="metric-label">Queued</div><div class="metric-value" id="metric-queued">—</div></div><div class="metric"><div class="metric-label">Completed</div><div class="metric-value" id="metric-completed">—</div></div><div class="metric"><div class="metric-label">Inactive</div><div class="metric-value" id="metric-inactive">—</div></div></div><div class="section-head"><h2>Pull requests</h2><div class="toolbar"><span id="environment-summary" role="status">Review capacity loading…</span><a class="secondary" id="manage-workers" href="#repositories/review-compute-environments">Manage workers</a></div></div><p class="inline-message error" id="update-hold" role="status" hidden></p><div class="board-status"><p class="inline-message" id="message" role="status" aria-live="polite">Loading dashboard…</p><div class="board-controls"><button class="secondary small-button card-fold" id="fold-cards" type="button" aria-label="Top 5; show all PR cards" aria-pressed="false" title="Top 5 cards per lane. Switch to all cards."><svg viewBox="0 0 20 20" aria-hidden="true"><path class="fold-in" d="M6 4l4 4 4-4M6 16l4-4 4 4"/><path class="fold-out" d="M6 8l4-4 4 4M6 12l4 4 4-4"/></svg><span id="fold-cards-label">Top 5</span></button><button class="secondary small-button card-sort" id="sort-cards" type="button" aria-label="Newest first; sort PR cards oldest first" aria-pressed="false" title="Newest changes first. Switch to oldest changes first."><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3v14m-3-3 3 3 3-3M10 5h8M10 10h6M10 15h3"/></svg><span id="sort-cards-label">Newest first</span></button></div></div><div id="board" class="board" aria-live="polite"></div></section>
<section class="tab-panel" data-panel="reviews"><div class="section-head"><h2>Manual review request</h2></div><p class="inline-message" id="review-message" role="status" aria-live="polite"></p><form id="review-form" class="panel"><label class="form-label" for="review-url">Pull request URL<input class="field" id="review-url" name="pullRequestUrl" type="url" required placeholder="https://github.com/org/repository/pull/123"></label><div class="card-actions"><button class="primary" type="submit">Queue review</button></div></form><div class="section-head"><h2>Review executions</h2><button class="secondary" id="refresh-sessions" type="button">Refresh</button></div><p class="inline-message">Latest 200 execution attempts. Queued requests appear in Overview. Times use your browser's local time zone.</p><p class="inline-message" id="sessions-message" role="status" aria-live="polite"></p><div id="sessions" class="table-wrap"><div class="empty">Loading review executions…</div></div></section>
<section class="tab-panel" data-panel="repositories"><div class="section-head"><h2>Repositories</h2><button class="secondary" id="refresh-repositories" type="button">Refresh</button></div><div id="repositories" class="table-wrap"><div class="empty">Loading repositories…</div></div><div class="section-head"><h2>Add repository</h2></div><p class="inline-message" id="repository-message" role="status" aria-live="polite"></p><form id="repository-form" class="panel"><div class="form-grid"><label class="form-label wide">Repository URL<input class="field" name="repositoryUrl" type="url" required placeholder="https://github.com/owner/repository"></label><label class="form-label wide">Default branch<input class="field" name="defaultBranch" value="main" required></label><label class="check wide"><input name="enabled" type="checkbox" checked> Automatic reviews</label><label class="check"><input name="requirePassedCi" type="checkbox" checked> Require passed CI</label><label class="check"><input name="autoSelfReview" type="checkbox" checked> Auto self-review</label></div><div class="card-actions"><button class="primary" type="submit">Add repository</button></div></form>${dashboardEnvironmentsHtml}</section>
<footer class="version-footer" id="parang-version"></footer>
</main><dialog id="stop-dialog" aria-modal="true" aria-labelledby="stop-title"><div class="dialog-inner"><h2 id="stop-title">Stop this review?</h2><p id="stop-copy">This cancels the durable review and stops active runtime work.</p><div class="dialog-actions"><button class="secondary" id="stop-close" type="button">Keep running</button><button class="danger" id="stop-confirm" type="button">Stop review</button></div></div></dialog><dialog id="dismiss-dialog" aria-modal="true" aria-labelledby="dismiss-title"><div class="dialog-inner"><h2 id="dismiss-title">Dismiss this merged review?</h2><p id="dismiss-copy">This durably hides the merged PR evidence from every dashboard lane. It reappears only if the pull request genuinely reopens on GitHub.</p><div class="dialog-actions"><button class="secondary" id="dismiss-close" type="button">Keep visible</button><button class="danger" id="dismiss-confirm" type="button">Dismiss</button></div></div></dialog>
<script>
const $=id=>document.getElementById(id), state={busy:0,dialogJob:null,dismissJob:null,lastStatus:null,refreshPending:false,focusReturn:null,refreshSequence:0,refreshInFlight:0,cardSortDirection:'desc'};
state.showAllCards=false;
const message=$('message');
const priorityLabels=new Map([['100','P0'],['50','P1'],['0','P2'],['-50','P3']]);
function relabelPriorityOptions(root){root.querySelectorAll('select.select option').forEach(option=>{const label=priorityLabels.get(option.value);if(label&&option.textContent!==label)option.textContent=label})}
function say(node,text,error=false){node.textContent=text;node.classList.toggle('error',error)}
async function call(path,options={}){const response=await fetch(path,{credentials:'same-origin',...options});let body=null;try{body=await response.json()}catch{}if(!response.ok){const message=body&&typeof body.error==='string'?body.error:'Request failed ('+response.status+')';throw new Error(body&&typeof body.diagnosticId==='string'?message+' [diagnostic '+body.diagnosticId+']':message)}return body}
function jsonOptions(body){return {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}}
function busyElement(target){return target&&target.matches('input,select,textarea,[contenteditable=true]')}
function enterBusy(event){if(busyElement(event.target))state.busy++}
function leaveBusy(event){if(busyElement(event.target))setTimeout(()=>{state.busy=Math.max(0,state.busy-1);if(state.busy===0&&state.refreshPending&&!$('stop-dialog').open&&!$('dismiss-dialog').open){state.refreshPending=false;void refresh()}},0)}
document.addEventListener('focusin',enterBusy);document.addEventListener('focusout',leaveBusy);

function renderTypedCard(item){
  const queued=item.kind==='QUEUED'||item.kind==='CONFLICTING';
  const el=document.createElement('article');
  el.className='card';
  const title=document.createElement('div');
  title.className='card-title';
  const copy=document.createElement('div');
  const pr=document.createElement('div');
  pr.className='pr';
  pr.textContent='#'+String(item.pullRequestNumber??'—');
  const repo=document.createElement('div');
  repo.className='repo';
  const repositoryLabel=item.repositoryLabel??'Repository unavailable';
  repo.textContent=repositoryLabel;
  const subline=document.createElement('div');
  subline.className='card-subline';
  if(item.authorLogin){
    const author=document.createElement('span');
    author.textContent='@'+String(item.authorLogin).replace(/^@/,'');
    subline.append(author);
  }
  if(item.kind==='COMPLETED'&&item.submittedAt){
    const reviewed=new Date(item.submittedAt);
    if(!Number.isNaN(reviewed.getTime())){
      const stamp=document.createElement('span');
      stamp.textContent=new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'}).format(reviewed);
      subline.append(stamp);
    }
  }
  copy.append(pr);
  if(subline.childNodes.length)copy.append(subline);
  copy.append(repo);
  const dot=document.createElement('span');
  dot.className='status-dot '+(item.lane==='Queued'?'queued':item.lane==='In progress'?'running':item.lane==='Completed'?'done':'stopped');
  dot.setAttribute('aria-hidden','true');
  title.append(copy,dot);
  const topActions=document.createElement('div');
  topActions.className='card-top-actions';
  const iconSvg=pathData=>{
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');
    path.setAttribute('d',pathData);
    svg.append(path);
    return svg;
  };
  const iconButton=(className,titleText,ariaLabel,pathData,onclick)=>{
    const button=document.createElement('button');
    button.className=className;
    button.type='button';
    button.title=titleText;
    button.setAttribute('aria-label',ariaLabel);
    button.append(iconSvg(pathData));
    button.onclick=onclick;
    return button;
  };
  const closeIcon='M6.4 7.8 7.8 6.4 12 10.6 16.2 6.4 17.6 7.8 13.4 12 17.6 16.2 16.2 17.6 12 13.4 7.8 17.6 6.4 16.2 10.6 12Z';
  if(item.cancellable&&item.jobId&&(queued||item.kind==='RUNNING')){
    const stop=iconButton('icon-button danger','Stop review','Stop review #'+String(item.pullRequestNumber),'M6 6h12v12H6V6Z',()=>openStop(item));
    topActions.append(stop);
  }
  if(item.jobId&&(item.retryable===true||item.unresolvedPost===true)){
    const retry=iconButton('icon-button retry-button','Retry review','Retry review #'+String(item.pullRequestNumber),'M12 5a7 7 0 1 1-6.7 5H3l3.5-3.5L10 10H7.3A5 5 0 1 0 12 7V5Z',async()=>{
      try{
        if(item.unresolvedPost===true){
          if(!window.confirm('Check the pull request on GitHub first. If no Parang review was posted for this head, retry; if one was posted, this posts a second one.'))return;
          await call('/dashboard/api/retry',jsonOptions({jobId:item.jobId,unresolvedPost:true,headSha:item.headSha}));
        }else await call('/dashboard/api/retry',jsonOptions({jobId:item.jobId}));
        await refresh(true);
      }catch(error){say(message,error.message,true)}
    });
    topActions.append(retry);
  }
  if(item.kind==='COMPLETED'&&item.mergedWithoutFix){
    const dismiss=iconButton('icon-button dismiss-button','Dismiss merged review','Dismiss merged review #'+String(item.pullRequestNumber),closeIcon,()=>openDismiss(item));
    topActions.append(dismiss);
  }
  if(item.kind==='COMPLETED'&&item.lane==='Completed'){
    const hide=iconButton('icon-button dismiss-button','Hide completed card','Hide completed card for pull request #'+String(item.pullRequestNumber),closeIcon,async()=>{
      try{
        await call('/dashboard/api/dismiss-completed',jsonOptions({repositoryId:item.repositoryId,pullRequestNumber:item.pullRequestNumber,headSha:item.headSha}));
        await refresh(true);
      }catch(error){say(message,error.message,true)}
    });
    topActions.append(hide);
  }
  if(item.kind==='INACTIVE'&&item.tag==='STOPPED'&&item.jobId&&item.stopToken){
    const hideStopped=iconButton('icon-button dismiss-button','Hide stopped card','Hide stopped card for pull request #'+String(item.pullRequestNumber),closeIcon,async()=>{
      try{
        await call('/dashboard/api/dismiss-stopped',jsonOptions({jobId:item.jobId,stopToken:item.stopToken}));
        await refresh(true);
      }catch(error){say(message,error.message,true)}
    });
    topActions.append(hideStopped);
  }
  const link=document.createElement('a');
  link.className='icon-button pr-link-button';
  link.href=item.pullRequestUrl;
  link.target='_blank';
  link.rel='noopener noreferrer';
  link.title='Open pull request';
  link.setAttribute('aria-label','Open GitHub pull request #'+String(item.pullRequestNumber)+' in a new tab');
  const linkSvg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  linkSvg.setAttribute('viewBox','0 0 24 24');
  linkSvg.setAttribute('aria-hidden','true');
  const linkPath=document.createElementNS('http://www.w3.org/2000/svg','path');
  linkPath.setAttribute('d','M14 3h7v7h-2V6.41l-9.29 9.3-1.42-1.42L17.59 5H14V3ZM5 5h6v2H7v10h10v-4h2v6H5V5Z');
  linkSvg.append(linkPath);
  link.append(linkSvg);
  topActions.append(link);
  title.append(topActions);
  el.append(title);
  const meta=document.createElement('div');
  meta.className='card-meta';
  let presentation;
  if(item.kind==='CONFLICTING'){
    presentation={label:'CONFLICTING',className:'queued-ci-failed'};
  }else if(item.kind==='REQUESTED_AWAITING_CI'){
    presentation=item.tag==='CI APPROVAL WAITING'
      ? {label:'CI APPROVAL WAITING',className:'queued-review-requested'}
      : item.ciRunning===true
        ? {label:'CI in progress',className:'queued-ci-running'}
        : {label:'Review requested',className:'queued-review-requested'};
  }else if(item.kind==='REQUESTED_AWAITING_ADMISSION'){
    if(item.ciRunning===true){
      presentation={label:'CI in progress',className:'queued-ci-running'};
    }else if(item.ciRunning!==false||!item.ciStatus){
      presentation={label:'Review requested',className:'queued-review-requested'};
    }else{
      presentation={label:'Ready',className:'queued-ready'};
    }
  }else if(item.kind==='CI_BLOCKED'){
    presentation={
      label:'CI failed',
      className:'queued-ci-failed',
    };
  }else if(item.kind==='QUEUED'){
    const ciObservation=item.ciObservation;
    if(ciObservation){
      if(ciObservation.ciApprovalWaiting===true&&ciObservation.policyCurrent===true&&ciObservation.status==='PENDING'){
        presentation={label:'CI APPROVAL WAITING',className:'queued-review-requested'};
      }else if(ciObservation.running||(ciObservation.policyCurrent===true&&ciObservation.status==='PENDING')){
        presentation={label:'CI in progress',className:'queued-ci-running'};
      }else if(ciObservation.policyCurrent!==true){
        presentation={label:'Review requested',className:'queued-review-requested'};
      }else if(ciObservation.requirePassedCi&&ciObservation.status!=='PASSED'){
        presentation={label:'CI failed',className:'queued-ci-failed'};
      }else{
        presentation={label:'Ready',className:'queued-ready'};
      }
    }else if(item.ciBypass===true){
      presentation={label:'Ready',className:'queued-ready'};
    }else{
      presentation={label:'Review requested',className:'queued-review-requested'};
    }
  }
  const chip=document.createElement('span');
  chip.className='chip';
  chip.textContent=presentation?presentation.label:String(item.kind==='QUEUED'?item.gate.tag:item.tag);
  if(presentation?.className)chip.classList.add(presentation.className);
  if(item.kind==='COMPLETED'&&item.mergedWithoutFix)chip.classList.add('verdict-merged');
  if(item.kind==='COMPLETED'&&item.tag==='CHANGES REQUESTED')chip.classList.add('verdict-changes');
  if(item.kind==='COMPLETED'&&item.tag==='APPROVED')chip.classList.add('verdict-approved');
  if(item.kind==='RUNNING')chip.classList.add('verdict-ci');
  meta.append(chip);
  if(item.headSha){
    const sha=document.createElement('span');
    sha.className='chip';
    sha.textContent=String(item.headSha).slice(0,8);
    meta.append(sha);
  }
  el.append(meta);
  if(item.kind==='OWNER_CONFIRMATION'){
    const note=document.createElement('div');
    note.className='inline-message';
    note.textContent='No formal verdict was published.';
    el.append(note);
  }
  if(item.kind==='INACTIVE'&&item.reason){
    const reason=String(item.reason);
    if(reason!==String(item.tag)&&!(item.tag==='STOPPED'&&reason==='Stopped by operator.')){
      const detail=document.createElement('div');
      detail.className='inline-message'+(item.tag==='FAILED'?' error':'');
      detail.textContent=reason;
      el.append(detail);
    }
  }
  if(item.kind==='INACTIVE'&&item.tag==='BLOCKED'&&item.checkoutPolicyNotice){
    const notice=item.checkoutPolicyNotice;
    const labels={PENDING:'Notice pending.',RESERVED:'Notice pending.',DEFERRED:'Notice delivery deferred.',POST_FENCED:'Notice delivery is unconfirmed.',AMBIGUOUS:'Notice delivery is unconfirmed.',RECONCILING:'Notice delivery is unconfirmed.',CONFIRMED:'Notice reported.',ABSENT:'Notice not observed.',STOPPED:'Notice delivery stopped.'};
    if(typeof notice.state==='string'&&Object.hasOwn(labels,notice.state)){
      const detail=document.createElement('div');
      detail.className='inline-message checkout-policy-notice';
      detail.setAttribute('role','note');
      detail.setAttribute('aria-label','Checkout policy notice delivery');
      detail.textContent=labels[notice.state]+' ';
      if(notice.state==='CONFIRMED'&&typeof notice.reviewUrl==='string'&&typeof item.pullRequestUrl==='string'){
        const fragment=notice.reviewUrl.match(/#pullrequestreview-[1-9][0-9]*$/)?.[0];
        if(fragment&&notice.reviewUrl===item.pullRequestUrl+fragment){
          const link=document.createElement('a');
          link.textContent='View notice';
          link.setAttribute('href',notice.reviewUrl);
          link.setAttribute('target','_blank');
          link.setAttribute('rel','noopener noreferrer');
          link.setAttribute('aria-label','View checkout policy notice for pull request #'+String(item.pullRequestNumber));
          detail.append(link);
        }
      }
      el.append(detail);
    }
  }
  const retryNotBefore=queued
    ? item.retryNotBefore??item.gate?.retryNotBefore
    : item.retryNotBefore;
  if((queued||item.kind==='PUBLICATION_RETRYING')&&retryNotBefore){
    const retryAt=document.createElement('div');
    retryAt.className='metric-note';
    retryAt.textContent='Retry after '+String(retryNotBefore);
    el.append(retryAt);
  }
  if(queued&&item.cancellable&&item.jobId&&typeof item.priority==='number'){
    const actions=document.createElement('div');
    actions.className='card-actions';
    const select=document.createElement('select');
    select.className='select';
    select.setAttribute('aria-label','Priority for '+repositoryLabel+' #'+String(item.pullRequestNumber));
    [['100','Critical'],['50','High'],['0','Normal'],['-50','Low']].forEach(([value,label])=>{
      const option=document.createElement('option');
      option.value=value;
      option.textContent=label;
      if(Number(item.priority)===Number(value))option.selected=true;
      select.append(option);
    });
    select.onchange=async()=>{
      try{
        await call('/dashboard/api/priority',jsonOptions({jobId:item.jobId,priority:Number(select.value)}));
        say(message,'Priority updated');
        await refresh(true);
      }catch(error){say(message,error.message,true)}
    };
    actions.append(select);
    el.append(actions);
  }
  return el;
}
function drawCards(status){state.lastStatus=status;const cards=status.cards;renderCardBoard(cards);const active=cards.filter(item=>item.kind==='RUNNING').length;const queued=cards.filter(item=>item.lane==='Queued').length;const completed=cards.filter(item=>item.lane==='Completed').length;const inactive=cards.filter(item=>item.lane==='Inactive').length;$('metric-active').textContent=String(active);$('metric-queued').textContent=String(queued);$('metric-completed').textContent=String(completed);$('metric-inactive').textContent=String(inactive);const hold=status.updateHold,holdNote=$('update-hold');holdNote.hidden=!hold;holdNote.textContent=hold?(hold.kind==='rollback'?'Rollback ':'Update ')+hold.id+' to '+hold.target+' holds new starts on all workers ('+hold.phase+'). Saved worker limits are unchanged; see parang update --status.':'';$('parang-version').textContent=status.version??'';say(message,'Updated '+new Date().toLocaleTimeString())}
function sortedCards(cards,direction){
  return [...cards].sort((left,right)=>{
    const a=typeof left.updatedAt==='string'?Date.parse(left.updatedAt):NaN,b=typeof right.updatedAt==='string'?Date.parse(right.updatedAt):NaN;
    if(!Number.isFinite(a))return Number.isFinite(b)?1:0;
    if(!Number.isFinite(b))return -1;
    return direction==='asc'?a-b:b-a;
  });
}
function renderCardBoard(cards){
  const groups=new Map([['In progress',[]],['Queued',[]],['Completed',[]],['Inactive',[]]]);
  sortedCards(cards,state.cardSortDirection).forEach(item=>{const lane=groups.get(item.lane);if(lane)lane.push(item)});
  const board=$('board');
  board.replaceChildren();
  groups.forEach((items,name)=>{
    const lane=document.createElement('section');lane.className='lane';
    const head=document.createElement('div');head.className='lane-head';const label=document.createElement('span');label.textContent=name;
    const count=document.createElement('span');count.className='lane-count';count.textContent=String(items.length);head.append(label,count);lane.append(head);
    if(items.length===0){const empty=document.createElement('div');empty.className='empty';empty.textContent='Nothing here';lane.append(empty)}
    else{
      const shown=state.showAllCards?items:items.slice(0,5);
      shown.forEach(item=>lane.append(renderTypedCard(item)));
      if(shown.length<items.length){const more=document.createElement('div');more.className='lane-more';more.textContent='+'+(items.length-shown.length)+' more';lane.append(more)}
    }
    board.append(lane);
  });
}
function toggleCardSort(){
  state.cardSortDirection=state.cardSortDirection==='asc'?'desc':'asc';
  const oldest=state.cardSortDirection==='asc',button=$('sort-cards');
  button.setAttribute('aria-pressed',String(oldest));button.setAttribute('aria-label',oldest?'Oldest first; sort PR cards newest first':'Newest first; sort PR cards oldest first');
  button.title=oldest?'Oldest changes first. Switch to newest changes first.':'Newest changes first. Switch to oldest changes first.';
  $('sort-cards-label').textContent=oldest?'Oldest first':'Newest first';
  if(state.lastStatus)renderCardBoard(state.lastStatus.cards);
}
function toggleCardFold(){
  state.showAllCards=!state.showAllCards;
  const all=state.showAllCards,button=$('fold-cards');
  button.setAttribute('aria-pressed',String(all));button.setAttribute('aria-label',all?'All cards; show the top 5 PR cards per lane':'Top 5; show all PR cards');
  button.title=all?'All cards. Switch to the top 5 per lane.':'Top 5 cards per lane. Switch to all cards.';
  $('fold-cards-label').textContent=all?'All cards':'Top 5';
  if(state.lastStatus)renderCardBoard(state.lastStatus.cards);
}
async function refresh(force=false){if(!force&&(state.busy||$('stop-dialog').open||$('dismiss-dialog').open)){state.refreshPending=true;return}if(!force&&state.refreshInFlight!==0)return;state.refreshPending=false;const requestSequence=state.refreshSequence+1;state.refreshSequence=requestSequence;state.refreshInFlight=requestSequence;try{const status=await call('/dashboard/api/status',{method:'GET'});if(requestSequence===state.refreshSequence)drawCards(status)}catch(error){if(requestSequence===state.refreshSequence)say(message,error.message,true)}finally{if(state.refreshInFlight===requestSequence)state.refreshInFlight=0}}
function cancellationRequest(job){
  const target=job.cancellation||(job.state==='RUNNING'?{kind:'execution',attempt:job.attempt}:null);
  if(target?.kind==='execution'&&Number.isSafeInteger(target.attempt)&&target.attempt>0)
    return {path:'/dashboard/api/cancel',body:{jobId:job.jobId,attempt:target.attempt}};
  if(target?.kind==='queued'&&typeof target.queuedAt==='string'&&target.queuedAt.length>0&&Number.isSafeInteger(target.afterAttempt)&&target.afterAttempt>=0)
    return {path:'/dashboard/api/cancel-queued',body:{jobId:job.jobId,queuedAt:target.queuedAt,afterAttempt:target.afterAttempt}};
  throw new Error('Cancellation identity is missing. Refresh the dashboard before stopping work.');
}
async function confirmStop(){
  const job=state.dialogJob;if(!job)return;
  const fromReviews=job.attempt!==undefined;
  try{
    const request=cancellationRequest(job);await call(request.path,jsonOptions(request.body));closeStop();
    await refresh(true);
    if(fromReviews){await refreshSessions(true);document.querySelector('[data-tab=reviews]').focus()}
    say(fromReviews?$('review-message'):message,'Review stopped');
  }catch(error){
    closeStop();await refresh(true);if(fromReviews)await refreshSessions(true);
    say(fromReviews?$('review-message'):message,'Unable to stop this work: '+error.message,true);
  }
}
function openStop(job){state.dialogJob=job;state.focusReturn=document.activeElement instanceof HTMLElement?document.activeElement:null;$('stop-copy').textContent='Stop review '+(job.repositoryLabel??'Repository unavailable')+' #'+String(job.pullRequestNumber)+'? '+(job.cancellation?.kind==='queued'?'Only this queued request will be cancelled. If it starts or is retried, refresh and try again.':'Only the displayed execution attempt will be stopped.');const dialog=$('stop-dialog');if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');setTimeout(()=>$('stop-close').focus(),0)}
function closeStop(){state.dialogJob=null;const dialog=$('stop-dialog');if(typeof dialog.close==='function')dialog.close();else dialog.removeAttribute('open');const focusReturn=state.focusReturn;state.focusReturn=null;if(focusReturn&&focusReturn.isConnected)focusReturn.focus();else document.querySelector('.tab[aria-selected="true"]')?.focus();if(state.refreshPending&&state.busy===0){state.refreshPending=false;void refresh()}}
$('stop-close').onclick=closeStop;$('stop-dialog').addEventListener('cancel',event=>{event.preventDefault();closeStop()});$('stop-dialog').addEventListener('keydown',event=>{if(event.key!=='Tab')return;const focusables=Array.from($('stop-dialog').querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter(node=>!node.disabled);if(!focusables.length)return;const first=focusables[0],last=focusables[focusables.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}});$('stop-confirm').onclick=confirmStop;function openDismiss(job){state.dismissJob=job;state.focusReturn=document.activeElement instanceof HTMLElement?document.activeElement:null;$('dismiss-copy').textContent='Dismiss merged review '+(job.repositoryLabel??'Repository unavailable')+' #'+String(job.pullRequestNumber)+'? This hides this exact merged evidence epoch until GitHub records new evidence.';const dialog=$('dismiss-dialog');if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');setTimeout(()=>$('dismiss-close').focus(),0)}
function closeDismiss(){state.dismissJob=null;const dialog=$('dismiss-dialog');if(typeof dialog.close==='function')dialog.close();else dialog.removeAttribute('open');const focusReturn=state.focusReturn;state.focusReturn=null;if(focusReturn&&focusReturn.isConnected)focusReturn.focus();else document.querySelector('.tab[aria-selected="true"]')?.focus();if(state.refreshPending&&state.busy===0){state.refreshPending=false;void refresh()}}
$('dismiss-close').onclick=closeDismiss;$('dismiss-dialog').addEventListener('cancel',event=>{event.preventDefault();closeDismiss()});$('dismiss-dialog').addEventListener('keydown',event=>{if(event.key!=='Tab')return;const focusables=Array.from($('dismiss-dialog').querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter(node=>!node.disabled);if(!focusables.length)return;const first=focusables[0],last=focusables[focusables.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}});$('dismiss-confirm').onclick=async()=>{const job=state.dismissJob;if(!job)return;try{await call('/dashboard/api/dismiss',jsonOptions({repositoryId:job.repositoryId,pullRequestNumber:job.pullRequestNumber,headSha:job.headSha}));closeDismiss();say(message,'Merged review dismissed');await refresh(true)}catch(error){closeDismiss();say(message,error.message,true);await refresh(true)}};
function selectTab(name,persist=true){if(!['overview','reviews','repositories'].includes(name))name='overview';document.querySelectorAll('.tab').forEach(tab=>tab.setAttribute('aria-selected',tab.dataset.tab===name?'true':'false'));document.querySelectorAll('.tab-panel').forEach(panel=>panel.classList.toggle('active',panel.dataset.panel===name));if(persist)history.replaceState(null,'','#'+name);if(name==='repositories')refreshRepositories();if(name==='reviews')refreshSessions()}
document.querySelectorAll('.tab').forEach(tab=>tab.onclick=()=>selectTab(tab.dataset.tab));
$('review-form').onsubmit=async event=>{event.preventDefault();const url=$('review-url').value.trim();try{const result=await call('/dashboard/api/reviews',jsonOptions({pullRequestUrl:url}));say($('review-message'),typeof result.message==='string'?result.message:'Review queued.');$('review-url').value='';await refresh(true)}catch(error){say($('review-message'),error.message,true)}};
function rows(value){if(Array.isArray(value))return value;if(value&&Array.isArray(value.repositories))return value.repositories;return []}
async function refreshRepositories(){const root=$('repositories');try{const [list,status]=await Promise.all([call('/dashboard/api/repositories',{method:'GET'}),call('/dashboard/api/repositories/status',{method:'GET'})]);const repos=rows(list),statuses=new Map(rows(status).map(item=>[item.id,item]));if(!repos.length){root.innerHTML='<div class="empty">No repositories configured.</div>';return}const table=document.createElement('table');table.innerHTML='<thead><tr><th>Repository</th><th>Automatic reviews</th><th data-policy-heading="true">Require passed CI</th><th data-webhook-heading="true">Webhook</th><th>Auto self-review</th><th>PR notices</th><th>CI source</th><th>Required checks</th><th></th></tr></thead>';const body=document.createElement('tbody');repos.forEach(repo=>{const row=document.createElement('tr'),state= statuses.get(repo.id);const name=document.createElement('td'),nameValue=document.createElement('span');nameValue.className='repo-name';nameValue.textContent=String(repo.externalId||repo.id);name.append(nameValue);(state?.discoveryErrors||[]).forEach(failure=>{const note=document.createElement('div');note.className='error';note.dataset.discoveryError=String(failure.component);note.textContent='Reading '+({open_prs:'review requests',completed_reviews:'completed reviews',ci:'CI'}[failure.component]||failure.component)+' fails: '+({not_found:'repository not found or not accessible',rate_limited:'rate limited',transient:'GitHub unavailable',error:'error, see the daemon log'}[failure.kind]||failure.kind)+(failure.lastSuccessAt?' (last success '+new Date(failure.lastSuccessAt).toLocaleString()+')':'');name.append(note)});const stateCell=document.createElement('td');const toggleLabel=document.createElement('label');toggleLabel.className='check toggle-switch';const toggle=document.createElement('input');toggle.type='checkbox';toggle.checked=repo.enabled!==false;toggle.dataset.enabled='true';toggle.dataset.repositoryId=String(repo.id);toggle.setAttribute('aria-label','Automatic reviews for '+String(repo.externalId||repo.id));toggleLabel.append(toggle);stateCell.append(toggleLabel);toggle.onchange=async()=>{const value=toggle.checked;toggle.disabled=true;try{await call('/dashboard/api/repositories/settings',jsonOptions({repositoryId:String(repo.id),enabled:value}));say($('repository-message'),value?'Automatic reviews on.':'Automatic reviews off. Queued and running reviews continue.');await refreshRepositories()}catch(error){toggle.checked=!value;say($('repository-message'),error.message,true)}finally{toggle.disabled=false}};const action=document.createElement('td');const button=document.createElement('button');button.className='danger small-button';button.textContent='Remove';button.onclick=async()=>{try{await call('/dashboard/api/repositories/'+encodeURIComponent(repo.id),{method:'DELETE'});say($('repository-message'),'Repository removed from the list. Queued and running reviews continue.');await refreshRepositories()}catch(error){say($('repository-message'),error.message,true)}};action.append(button);const policyCell=document.createElement('td');policyCell.dataset.policyCell='true';const webhookCell=document.createElement('td');webhookCell.dataset.webhookCell='true';const label=String(repo.externalId||repo.id),lines=values=>(values||[]).join(String.fromCharCode(10));const saveSetting=async(setting,undo)=>{try{const saved=await call('/dashboard/api/repositories/settings',jsonOptions({repositoryId:String(repo.id),...setting}));say($('repository-message'),saved.reviewsRequeued?'Saved. Reviews queued or running under the previous settings were queued again under the new settings.':'Saved.');await refreshRepositories()}catch(error){undo();say($('repository-message'),error.message,true)}};const autoCell=document.createElement('td'),autoLabel=document.createElement('label'),auto=document.createElement('input');autoLabel.className='check toggle-switch';auto.type='checkbox';auto.checked=repo.autoSelfReview===true;auto.dataset.autoSelfReview='true';auto.setAttribute('aria-label','Auto self-review for '+label);auto.onchange=async()=>{const value=auto.checked;auto.disabled=true;try{await call('/dashboard/api/repositories/settings',jsonOptions({repositoryId:String(repo.id),autoSelfReview:value}));say($('repository-message'),value?'Auto self-review on. New self reviews also require Automatic reviews.':'Auto self-review off. Already admitted queued and running reviews, including retries, continue.');await refreshRepositories()}catch(error){auto.checked=!value;say($('repository-message'),error.message,true)}finally{auto.disabled=false}};autoLabel.append(auto);autoCell.append(autoLabel);const noticeCell=document.createElement('td'),noticeLabel=document.createElement('label'),notice=document.createElement('input');noticeLabel.className='check toggle-switch';notice.type='checkbox';notice.checked=repo.prNotices!==false;notice.dataset.prNotices='true';notice.setAttribute('aria-label','PR notices for '+label);notice.onchange=async()=>{const value=notice.checked;notice.disabled=true;try{await call('/dashboard/api/repositories/settings',jsonOptions({repositoryId:String(repo.id),prNotices:value}));say($('repository-message'),value?'PR notices on. Parang comments on a waiting pull request whose CI failed or that has a merge conflict.':'PR notices off. Existing comments stay as they are; reviews are unchanged.');await refreshRepositories()}catch(error){notice.checked=!value;say($('repository-message'),error.message,true)}finally{notice.disabled=false}};noticeLabel.append(notice);noticeCell.append(noticeLabel);const ciCell=document.createElement('td'),ci=document.createElement('select');ci.className='select';ci.dataset.ciSource='true';ci.setAttribute('aria-label','CI source for '+label);[['rest_check_runs','REST check runs'],['graphql_status_check_rollup','GraphQL status rollup']].forEach(([value,text])=>{const option=document.createElement('option');option.value=value;option.textContent=text;ci.append(option)});ci.value=repo.ciSource||'rest_check_runs';ci.onchange=()=>saveSetting({ciSource:ci.value},()=>{ci.value=repo.ciSource||'rest_check_runs'});ciCell.append(ci);const checksCell=document.createElement('td'),checks=document.createElement('textarea');checks.className='field';checks.rows=2;checks.placeholder='One check name per line';checks.dataset.requiredCiChecks='true';checks.setAttribute('aria-label','Required checks for '+label+', one per line');checks.value=lines(repo.requiredCiChecks);checks.onchange=()=>saveSetting({requiredCiChecks:checks.value.split(String.fromCharCode(10)).map(check=>check.trim()).filter(Boolean)},()=>{checks.value=lines(repo.requiredCiChecks)});checksCell.append(checks);row.append(name,stateCell,policyCell,webhookCell,autoCell,noticeCell,ciCell,checksCell,action);body.append(row)});table.append(body);root.replaceChildren(table)}catch(error){root.textContent='';const empty=document.createElement('div');empty.className='empty error';empty.textContent=error.message;root.append(empty)}}
$('refresh-repositories').onclick=async()=>{try{await call('/dashboard/api/repositories/refresh',jsonOptions({}));await refreshRepositories()}catch(error){say($('repository-message'),error.message,true)}};$('repository-form').onsubmit=async event=>{event.preventDefault();const target=event.currentTarget,form=new FormData(target);const body={repositoryUrl:String(form.get('repositoryUrl')||''),defaultBranch:String(form.get('defaultBranch')||''),enabled:form.get('enabled')==='on',requirePassedCi:form.get('requirePassedCi')==='on',autoSelfReview:form.get('autoSelfReview')==='on'};try{await call('/dashboard/api/repositories',jsonOptions(body));say($('repository-message'),'Repository added.');target.reset();$('repository-form').elements.enabled.checked=true;$('repository-form').elements.requirePassedCi.checked=true;$('repository-form').elements.autoSelfReview.checked=true;await refreshRepositories()}catch(error){say($('repository-message'),error.message,true)}};
function executionTime(value){
  const date=typeof value==='string'&&value.length?new Date(value):null;
  if(!date||!Number.isFinite(date.getTime()))return null;
  const time=document.createElement('time');time.dateTime=date.toISOString();time.title=date.toISOString();
  time.textContent=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'short',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'}).format(date);
  return time;
}
function executionLink(text,url,focusKey){
  const link=document.createElement('a');link.textContent=text;
  link.setAttribute('data-execution-focus',focusKey);
  try{const target=new URL(url);if(target.protocol==='https:'&&!target.username&&!target.password){link.href=target.href;link.target='_blank';link.rel='noopener noreferrer'}}catch{}
  return link;
}
function renderExecutionTable(sessions){
  if(!sessions.length){const empty=document.createElement('div');empty.className='empty';empty.textContent='No review executions yet. Queued requests appear in Overview.';return empty}
  const table=document.createElement('table');table.className='execution-table';table.setAttribute('aria-label','Review execution history');
  table.innerHTML='<thead><tr><th scope="col">Pull request</th><th scope="col">Status / result</th><th scope="col">Started</th><th scope="col">Finished</th><th scope="col">Actions</th></tr></thead>';
  const body=document.createElement('tbody');
  sessions.forEach(session=>{
    const row=document.createElement('tr'),pr=document.createElement('td'),repositoryLabel=session.repositoryLabel??'Repository unavailable';
    pr.append(executionLink(repositoryLabel+' #'+String(session.pullRequestNumber),session.pullRequestUrl,JSON.stringify([session.jobId,session.attempt,'pr'])));
    const meta=document.createElement('div');meta.className='execution-meta';meta.textContent='Attempt '+String(session.attempt)+' · '+String(session.headSha).slice(0,8);pr.append(meta);if(session.environmentId){const environment=document.createElement('div');environment.className='execution-meta';environment.textContent='Environment: '+(session.environmentLabel??session.environmentId);pr.append(environment)}
    const status=document.createElement('td');status.className='execution-status';const chip=document.createElement('span');chip.className='chip';
    const result=session.state==='COMPLETED'?session.result:undefined;
    const labels={RUNNING:'In progress',COMPLETED:'Completed',FAILED:'Failed',CANCELLED:'Cancelled',BLOCKED:'Blocked',APPROVED:'Approved',CHANGES_REQUESTED:'Changes requested',COMMENTED:'Comment review'};
    chip.textContent=labels[result?.reviewState||session.state]||'Unknown state';
    if(result?.reviewState==='APPROVED')chip.classList.add('verdict-approved');
    else if(result?.reviewState==='CHANGES_REQUESTED')chip.classList.add('verdict-changes');
    else if(session.state==='FAILED')chip.classList.add('execution-failed');
    else if(session.state==='RUNNING')chip.classList.add('verdict-ci');
    status.append(chip);const summary=document.createElement('div');summary.className='execution-summary';summary.textContent=session.summary;status.append(summary);
    if(result){
      const review=document.createElement('div');review.className='execution-meta';review.append(executionLink('View submitted review',result.reviewUrl,JSON.stringify([session.jobId,session.attempt,'review'])));
      if(result.headSha!==session.headSha){const head=document.createElement('div');head.textContent='Reviewed head '+String(result.headSha).slice(0,8);review.append(head)}
      status.append(review);
    }
    const started=document.createElement('td');started.className='execution-time';const start=executionTime(session.startedAt);if(start)started.append(start);else started.textContent='Not recorded';
    const finished=document.createElement('td');finished.className='execution-time';const end=executionTime(session.finishedAt);if(end)finished.append(end);else finished.textContent=session.state==='RUNNING'?'In progress':'Not recorded';
    const action=document.createElement('td');
    if(session.state==='RUNNING'&&session.cancellable===true){const stop=document.createElement('button');stop.type='button';stop.className='danger small-button';stop.textContent='Stop';stop.setAttribute('data-execution-focus',JSON.stringify([session.jobId,session.attempt,'stop']));stop.setAttribute('aria-label','Stop review '+repositoryLabel+' #'+String(session.pullRequestNumber));stop.onclick=()=>openStop(session);action.append(stop)}
    row.append(pr,status,started,finished,action);body.append(row);
  });table.append(body);return table;
}
const sessionRefresh={sequence:0,inFlight:0};
async function refreshSessions(force=false){
  if(!force&&(sessionRefresh.inFlight||state.busy||$('stop-dialog').open||$('dismiss-dialog').open))return;
  const sequence=++sessionRefresh.sequence;sessionRefresh.inFlight=sequence;
  try{
    const sessions=await call('/dashboard/api/sessions',{method:'GET'});
    if(sequence!==sessionRefresh.sequence)return;
    if(!Array.isArray(sessions))throw new Error('Invalid review execution response');
    if(!force&&($('stop-dialog').open||$('dismiss-dialog').open))return;
    const root=$('sessions'),focused=document.activeElement;
    const focusKey=root.contains(focused)?focused.getAttribute('data-execution-focus'):null;
    root.replaceChildren(renderExecutionTable(sessions));
    if(focusKey){const replacement=Array.from(root.querySelectorAll('[data-execution-focus]')).find(node=>node.getAttribute('data-execution-focus')===focusKey);(replacement||$('refresh-sessions')).focus({preventScroll:true})}
    say($('sessions-message'),'Updated '+new Date().toLocaleTimeString()+' · refreshes every 5 seconds');
  }catch(error){if(sequence===sessionRefresh.sequence)say($('sessions-message'),'Unable to refresh review executions. Displayed data may be out of date. '+error.message,true)}
  finally{if(sessionRefresh.inFlight===sequence)sessionRefresh.inFlight=0}
}
function pollSessions(){if(!document.hidden&&document.querySelector('[data-panel="reviews"]').classList.contains('active'))void refreshSessions()}

new MutationObserver(()=>relabelPriorityOptions($('board'))).observe($('board'),{childList:true,subtree:true});
$('fold-cards').onclick=toggleCardFold;
$('sort-cards').onclick=toggleCardSort;$('refresh-sessions').onclick=()=>refreshSessions(true);refresh();setInterval(refresh,5000);setInterval(pollSessions,5000);
async function syncRepositoryPolicies(){const root=$('repositories'),table=root.querySelector('table'),body=table&&table.querySelector('tbody');if(!body)return;let repos;try{repos=rows(await call('/dashboard/api/repositories',{method:'GET'}))}catch{return}const headingRow=table.querySelector('thead tr');if(headingRow&&!headingRow.querySelector('[data-policy-heading]')){const heading=document.createElement('th');heading.dataset.policyHeading='true';heading.textContent='Require passed CI';headingRow.insertBefore(heading,headingRow.lastElementChild)}repos.forEach((repo,index)=>{const row=body.children[index],cell=row&&row.querySelector('[data-policy-cell]');if(!cell||cell.querySelector('[data-require-passed-ci]'))return;const label=document.createElement('label');label.className='check toggle-switch';const input=document.createElement('input');input.type='checkbox';input.checked=repo.requirePassedCi!==false;input.dataset.requirePassedCi='true';input.dataset.repositoryId=String(repo.id);input.setAttribute('aria-label','Require passed CI for '+String(repo.externalId||repo.id));label.append(input);cell.append(label);let policyBusy=false;input.onchange=async()=>{if(policyBusy){input.checked=!input.checked;return}policyBusy=true;const value=input.checked;input.disabled=true;try{const saved=await call('/dashboard/api/repositories/settings',jsonOptions({repositoryId:String(repo.id),requirePassedCi:value}));say($('repository-message'),saved.reviewsRequeued?'Saved. Reviews queued or running under the previous settings were queued again under the new settings.':'Saved.');await refresh(true)}catch(error){input.checked=!value;say($('repository-message'),error.message,true)}finally{policyBusy=false;input.disabled=false}}})}
async function syncWebhookPolicies(){const root=$('repositories'),table=root.querySelector('table'),body=table&&table.querySelector('tbody');if(!body)return;let repos,statuses;try{const result=await Promise.all([call('/dashboard/api/repositories',{method:'GET'}),call('/dashboard/api/repositories/status',{method:'GET'})]);repos=rows(result[0]);statuses=new Map(rows(result[1]).map(item=>[item.id,item]))}catch{return}const headingRow=table.querySelector('thead tr');if(headingRow&&!headingRow.querySelector('[data-webhook-heading]')){const heading=document.createElement('th');heading.dataset.webhookHeading='true';heading.textContent='Webhook';headingRow.insertBefore(heading,headingRow.lastElementChild)}repos.forEach((repo,index)=>{const row=body.children[index],cell=row&&row.querySelector('[data-webhook-cell]');if(!cell||cell.querySelector('[data-use-webhook]'))return;const label=document.createElement('label');label.className='check toggle-switch';const input=document.createElement('input');input.type='checkbox';input.checked=repo.useWebhook===true;input.dataset.useWebhook='true';input.dataset.repositoryId=String(repo.id);input.setAttribute('aria-label','Use webhook acceleration for '+String(repo.externalId||repo.id));label.append(input);cell.append(label);const webhookError=statuses.get(repo.id)?.webhookLastError;if(webhookError){const note=document.createElement('div');note.className='metric-note';note.dataset.webhookError='true';note.textContent=String(webhookError);cell.append(note)}let busy=false;input.onchange=async()=>{if(busy){input.checked=!input.checked;return}busy=true;const value=input.checked;input.disabled=true;try{const result=await call('/dashboard/api/repositories/use-webhook',jsonOptions({repositoryId:String(repo.id),useWebhook:value}));say($('repository-message'),result.status==='pending'?'Webhook change is converging; polling remains active.':value?'Webhook acceleration enabled.':'Polling-only mode enabled.');await refreshRepositories()}catch(error){input.checked=!value;say($('repository-message'),error.message,true)}finally{busy=false;input.disabled=false}}})}
${dashboardEnvironmentsScript}
const baseRefreshRepositories=refreshRepositories;refreshRepositories=async()=>{await baseRefreshRepositories();await syncRepositoryPolicies();await syncWebhookPolicies();await refresh(true)};selectTab(location.hash.slice(1).split('/')[0]||'overview',false);if(location.hash==='#repositories/review-compute-environments')manageWorkers();window.addEventListener('hashchange',()=>{if(location.hash==='#repositories/review-compute-environments')manageWorkers();else selectTab(location.hash.slice(1)||'overview',false)});
</script></body></html>`;
  return page;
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
        const result = raw as { status?: unknown; environment?: DashboardComputeEnvironment } | null;
        return json({
          status: typeof result?.status === "string" ? result.status : "saved",
          ...(result?.environment === undefined ? {} : { environment: projectComputeEnvironment(result.environment) }),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        if (
          name === "ComputeEnvironmentRevisionConflictError" ||
          (error instanceof ControlError && error.code === "CONFLICT")
        )
          return json(
            {
              error:
                "Worker settings changed or still has protected work. Reload saved settings and reconcile active or held work before editing.",
              code: "environment_conflict",
            },
            409,
          );
        if (error instanceof ControlError && error.code === "NOT_FOUND")
          return json({ error: "Compute environment not found", code: "not_found" }, 404);
        if (name === "ComputeEnvironmentBusyError")
          return json(
            {
              error:
                "Worker has active, unresolved, or held worktree custody. Drain and reconcile it before removal or connection changes.",
              code: "environment_busy",
            },
            409,
          );
        if (name === "ComputeEnvironmentValidationError" || (error instanceof ControlError && error.code === "USAGE"))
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
    if (path === "/dashboard/api/repositories/use-webhook" && request.method !== "POST")
      return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/sessions" && request.method === "GET") {
      if (options.controls.sessions === undefined) return json({ error: "session_adapter_unavailable" }, 503);
      const sessions = await options.controls.sessions.list();
      return json(sessions.map(projectDashboardExecution));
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
        !exactKeys(body, ["repositoryId", "pullRequestNumber", "headSha"]) ||
        !validId(body.repositoryId) ||
        typeof body.pullRequestNumber !== "number" ||
        !Number.isSafeInteger(body.pullRequestNumber) ||
        body.pullRequestNumber < 1 ||
        typeof body.headSha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(body.headSha)
      ) {
        return json({ error: "repositoryId, pullRequestNumber and headSha are required" }, 400);
      }
      const result = options.controls.dismissMerged(body.repositoryId, body.pullRequestNumber, body.headSha);
      return result === "dismissed"
        ? json({
            status: result,
            repositoryId: body.repositoryId,
            pullRequestNumber: body.pullRequestNumber,
            headSha: body.headSha,
          })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/dismiss-completed") {
      if (options.controls.dismissCompleted === undefined)
        return json({ error: "completed_dismissal_adapter_unavailable" }, 503);
      if (
        !exactKeys(body, ["repositoryId", "pullRequestNumber", "headSha"]) ||
        !validId(body.repositoryId) ||
        typeof body.pullRequestNumber !== "number" ||
        !Number.isSafeInteger(body.pullRequestNumber) ||
        body.pullRequestNumber < 1 ||
        typeof body.headSha !== "string" ||
        !/^[0-9a-f]{40}$/i.test(body.headSha)
      ) {
        return json({ error: "repositoryId, pullRequestNumber and headSha are required" }, 400);
      }
      const result = options.controls.dismissCompleted(body.repositoryId, body.pullRequestNumber, body.headSha);
      return result === "dismissed"
        ? json({
            status: result,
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
      return result === "dismissed"
        ? json({ status: result, jobId: body.jobId, stopToken: body.stopToken })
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
