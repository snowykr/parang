import { timingSafeEqual } from "node:crypto";
import type { JsonValue } from "../contracts/canonical.js";
import type { RepositoryConfig } from "../config/types.js";
import { MAX_DASHBOARD_CONCURRENCY } from "../storage/repository-work.js";
import type { RetryReviewOutcome } from "../storage/repository-types.js";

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
  readonly restartable?: boolean;
}

export interface DashboardConcurrency {
  readonly target: number;
  readonly active: number;
}

export interface DashboardStatus {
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
  readonly concurrency: DashboardConcurrency;
}

export type DashboardReviewResult =
  | "accepted"
  | "duplicate"
  | "stale"
  | { readonly status: "accepted" | "duplicate" | "stale"; readonly [key: string]: unknown };

/** The bounded lane failure fields safe for dashboard presentation. */
export interface DashboardSessionLaneDiagnostic {
  readonly category?: string;
  readonly rootError?: string;
  readonly rootCause?: string;
  readonly retryable?: boolean;
  readonly evidence?: string;
}

export interface DashboardSession {
  readonly sessionId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly presetId?: string;
  readonly generation?: number;
  readonly state: string;
  readonly lanes?: readonly {
    readonly lane: string;
    readonly attempt: number;
    readonly maxAttempts: number;
    readonly state: string;
    readonly terminal: boolean;
    /** Existing bounded diagnostic projection; other terminal fields stay server-side. */
    readonly diagnostic?: DashboardSessionLaneDiagnostic | JsonValue;
  }[];
}

export interface DashboardRepositoryStatus {
  readonly id: string;
  readonly enabled: boolean;
  readonly pendingCi: number;
  readonly queuedReviews: number;
  readonly useWebhook?: boolean;
  readonly webhookState?: string;
}

export interface DashboardRepositories {
  readonly list: () => Promise<readonly RepositoryConfig[]> | readonly RepositoryConfig[];
  readonly status: (id?: string) => Promise<unknown> | unknown;
  readonly add: (repository: RepositoryConfig) => Promise<void> | void;
  readonly remove: (id: string) => Promise<boolean> | boolean;
  readonly setRequirePassedCi?: (repositoryId: string, requirePassedCi: boolean) => Promise<"updated" | "not_found"> | "updated" | "not_found";
  readonly setUseWebhook?: (repositoryId: string, useWebhook: boolean) => Promise<"updated" | "not_found" | "pending"> | "updated" | "not_found" | "pending";
}

export interface DashboardSessions {
  readonly list: () => Promise<readonly DashboardSession[]> | readonly DashboardSession[];
  readonly cancel: (sessionId: string) => Promise<"cancelled" | "not_found" | "terminal"> | "cancelled" | "not_found" | "terminal";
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
  readonly cancel: (jobId: string) => Promise<"cancelled" | "not_found" | "terminal">;
  readonly retry?: (jobId: string) => Promise<RetryReviewOutcome> | RetryReviewOutcome;
  readonly dismissMerged: (repositoryId: string, pullRequestNumber: number, headSha: string) => "dismissed" | "not_found" | "conflict";
  readonly concurrency: () => DashboardConcurrency;
  readonly setConcurrency: (value: number) => DashboardConcurrency;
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
  /** Credentials may be supplied as a pair for direct embedding or grouped for daemon wiring. Omit only behind a trusted network boundary. */
  readonly auth?: DashboardAuth;
  readonly username?: string;
  readonly password?: string;
  /** Maximum JSON mutation body size. Defaults to 16 KiB. */
  readonly maxBodyBytes?: number;
}

export type DashboardHandler = (request: Request) => Promise<Response>;

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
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
  return withSecurityHeaders(new Response(value, { status, headers: { "content-type": "text/plain; charset=utf-8", ...Object.fromEntries(new Headers(headers)) } }));
}

function unauthorized(): Response {
  return text("Authentication required", 401, { "www-authenticate": 'Basic realm="Parang Dashboard", charset="UTF-8"' });
}

function methodNotAllowed(allow: string): Response {
  return text("Method not allowed", 405, { allow });
}

function apiMethodNotAllowed(allow: string): Response {
  return withSecurityHeaders(new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "content-type": "application/json; charset=utf-8", allow } }));
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return origin === new URL(request.url).origin;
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
  if (value === null || !/^Basic\s+/i.test(value)) return false;
  const encoded = value.replace(/^Basic\s+/i, "").trim();
  if (encoded.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return false;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) return false;
  return constantTimeEqual(decoded.slice(0, separator), auth.username) && constantTimeEqual(decoded.slice(separator + 1), auth.password);
}

async function readJson(request: Request, maximum: number): Promise<Record<string, unknown> | undefined> {
  const contentType = request.headers.get("content-type");
  if (contentType === null || contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return undefined;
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

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key)) && keys.every((key) => Object.hasOwn(value, key));
}

function optionalKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const allowed = new Set([...required, ...optional]);
  return Object.keys(value).every((key) => allowed.has(key)) && required.every((key) => Object.hasOwn(value, key));
}

function validJobId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
}

function validText(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum && value.trim() === value;
}

function validRepository(value: Record<string, unknown>): value is Record<string, unknown> & RepositoryConfig {
  if (!optionalKeys(value, ["id", "provider", "externalId", "owner", "name", "defaultBranch", "enabled"], ["useWebhook", "ciSource", "requirePassedCi", "requiredCiChecks", "commentOnSelfReview"])) return false;
  if (!validId(value.id) || value.provider !== "github" || !validText(value.externalId, 256) || !validText(value.owner, 128) || !validText(value.name, 128) || !validText(value.defaultBranch, 256) || typeof value.enabled !== "boolean") return false;
  if (value.requirePassedCi !== undefined && typeof value.requirePassedCi !== "boolean") return false;
  if (value.useWebhook !== undefined && typeof value.useWebhook !== "boolean") return false;
  if (value.ciSource !== undefined && value.ciSource !== "rest_check_runs" && value.ciSource !== "graphql_status_check_rollup") return false;
  if (value.commentOnSelfReview !== undefined && typeof value.commentOnSelfReview !== "boolean") return false;
  if (value.requiredCiChecks !== undefined && (!Array.isArray(value.requiredCiChecks) || value.requiredCiChecks.some((check) => !validText(check, 256)))) return false;
  return true;
}

function routeId(path: string, prefix: string): string | undefined {
  if (!path.startsWith(prefix)) return undefined;
  const value = path.slice(prefix.length);
  return value.length === 0 || value.includes("/") ? undefined : value;
}

function boundedDashboardDiagnosticText(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, maximum) : undefined;
}

/** Exposes only the closed, bounded lane diagnostic fields intended for operators. */
function projectDashboardSessionDiagnostic(value: unknown): DashboardSessionLaneDiagnostic | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const category = boundedDashboardDiagnosticText(source.category, 128);
  const rootError = boundedDashboardDiagnosticText(source.rootError, 512);
  const rootCause = boundedDashboardDiagnosticText(source.rootCause, 768);
  const evidence = boundedDashboardDiagnosticText(source.evidence, 768);
  const retryable = typeof source.retryable === "boolean" ? source.retryable : undefined;
  if (category === undefined && rootError === undefined && rootCause === undefined && evidence === undefined && retryable === undefined) return undefined;
  return {
    ...(category === undefined ? {} : { category }),
    ...(rootError === undefined ? {} : { rootError }),
    ...(rootCause === undefined ? {} : { rootCause }),
    ...(retryable === undefined ? {} : { retryable }),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

function projectDashboardSession(session: DashboardSession): DashboardSession {
  const lanes = session.lanes?.map((lane) => {
    const diagnostic = lane.state === "FAILED" ? projectDashboardSessionDiagnostic(lane.diagnostic) : undefined;
    return {
      lane: lane.lane,
      attempt: lane.attempt,
      maxAttempts: lane.maxAttempts,
      state: lane.state,
      terminal: lane.terminal,
      ...(diagnostic === undefined ? {} : { diagnostic }),
    };
  });
  return {
    sessionId: session.sessionId,
    repositoryId: session.repositoryId,
    pullRequestNumber: session.pullRequestNumber,
    ...(session.headSha === undefined ? {} : { headSha: session.headSha }),
    ...(session.baseSha === undefined ? {} : { baseSha: session.baseSha }),
    ...(session.presetId === undefined ? {} : { presetId: session.presetId }),
    ...(session.generation === undefined ? {} : { generation: session.generation }),
    state: session.state,
    ...(lanes === undefined ? {} : { lanes }),
  };
}

function renderDashboard(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parang · Review control center</title>
<style>
:root{color-scheme:dark;--bg:#0b0c0f;--panel:#121419;--panel-2:#17191f;--line:#2a2d35;--line-strong:#3b3f4a;--ink:#f7f7f8;--muted:#9a9ca5;--subtle:#747781;--purple:#a78bfa;--purple-strong:#8b5cf6;--green:#5ee6a8;--yellow:#f7ca70;--red:#fb7185;--blue:#7dd3fc;--radius:12px}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 18% -12%,#202037 0,#0b0c0f 42rem);color:var(--ink);font:14px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}button,input,select{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--purple);outline-offset:2px}main{max-width:1440px;margin:0 auto;padding:28px clamp(16px,4vw,56px) 64px}.topbar{display:flex;align-items:center;justify-content:space-between;gap:20px}.brand{display:flex;align-items:center;gap:11px;font-weight:650;letter-spacing:-.02em}.brand-mark{width:28px;height:28px;display:grid;place-items:center;border-radius:8px;background:linear-gradient(135deg,#c4b5fd,#7c3aed);box-shadow:0 5px 20px #8b5cf633}.brand-mark svg{width:17px;height:17px;fill:#fff}.subhead{color:var(--muted);margin:4px 0 0 39px;font-size:13px}.top-actions{display:flex;align-items:center;gap:9px}.icon-button,.secondary,.primary,.danger{border:1px solid var(--line);background:var(--panel-2);color:var(--ink);border-radius:8px;padding:8px 12px;min-height:40px}.icon-button{display:grid;place-items:center;padding:8px;min-width:40px}.icon-button svg{width:16px;height:16px;fill:currentColor}.primary{background:var(--purple-strong);border-color:#a78bfa66}.primary:hover{background:#9b73fa}.secondary:hover,.icon-button:hover{border-color:var(--line-strong);background:#20232c}.danger{color:#ff9cab;border-color:#763644}.danger:hover{background:#321820}.tabs{display:flex;gap:3px;border-bottom:1px solid var(--line);margin-top:32px}.tab{border:0;border-bottom:2px solid transparent;background:none;color:var(--muted);padding:11px 14px;margin-bottom:-1px}.tab[aria-selected=true]{color:var(--ink);border-bottom-color:var(--purple)}.tab-panel{display:none}.tab-panel.active{display:block}.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:22px 0}.metric{background:#111319aa;border:1px solid var(--line);border-radius:var(--radius);padding:16px}.metric-label{color:var(--muted);font-size:12px}.metric-value{font-size:26px;font-weight:650;letter-spacing:-.04em;margin-top:4px}.metric-note{color:var(--subtle);font-size:12px;margin-top:2px}.section-head{display:flex;justify-content:space-between;align-items:center;gap:16px;margin:26px 0 12px}.section-head h2{font-size:16px;margin:0;letter-spacing:-.02em}.toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.field,.select{border:1px solid var(--line);background:#0e1014;color:var(--ink);border-radius:8px;padding:8px 10px;min-width:0;min-height:40px}.field::placeholder{color:var(--subtle)}.number{width:88px}.panel{background:#111319aa;border:1px solid var(--line);border-radius:var(--radius);padding:16px}.board{display:grid;grid-template-columns:repeat(4,minmax(220px,1fr));gap:12px;align-items:start}.lane{min-height:130px;background:#101116aa;border:1px solid var(--line);border-radius:var(--radius);padding:12px}.lane-head{display:flex;justify-content:space-between;align-items:center;color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em}.lane-count{color:var(--subtle);font-variant-numeric:tabular-nums}.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:13px;margin-top:10px;box-shadow:0 5px 16px #00000017}.card:hover{border-color:#4a4e5a}.card-title{display:flex;align-items:flex-start;justify-content:space-between;gap:8px}.pr{font-size:14px;font-weight:620;overflow-wrap:anywhere}.repo{color:var(--muted);font-size:12px;overflow-wrap:anywhere}.status-dot{width:7px;height:7px;border-radius:50%;background:var(--subtle);margin-top:6px;flex:none}.status-dot.running{background:var(--blue);box-shadow:0 0 0 4px #7dd3fc18}.status-dot.queued{background:var(--yellow)}.status-dot.done{background:var(--green)}.status-dot.stopped{background:var(--red)}.status-dot.waiting{background:var(--purple)}.card-meta{color:var(--subtle);font-size:12px;margin-top:9px;display:flex;gap:7px;flex-wrap:wrap}.chip{border:1px solid var(--line);border-radius:999px;padding:2px 7px;color:var(--muted);font-size:11px}.card-actions{display:flex;gap:7px;align-items:center;margin-top:12px}.card-actions .select{padding:6px 8px;font-size:12px;flex:1}.small-button{padding:6px 9px;font-size:12px}.empty{padding:22px 8px;color:var(--subtle);font-size:13px;text-align:center}.inline-message{min-height:20px;color:var(--muted);font-size:13px;margin:12px 0}.error{color:#ff9cab}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:var(--radius)}table{border-collapse:collapse;width:100%;min-width:700px}th,td{text-align:left;padding:12px 14px;border-bottom:1px solid var(--line)}th{color:var(--subtle);font-size:11px;text-transform:uppercase;letter-spacing:.08em;font-weight:550}td{color:var(--muted)}tr:last-child td{border-bottom:0}.repo-name,.session-name{color:var(--ink);font-weight:600}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.form-grid .wide{grid-column:1/-1}.form-label{display:flex;flex-direction:column;gap:6px;color:var(--muted);font-size:12px}.check{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px}.check input{accent-color:var(--purple)}dialog{border:1px solid var(--line-strong);border-radius:14px;background:#171920;color:var(--ink);padding:0;width:min(420px,calc(100vw - 32px));box-shadow:0 24px 90px #000b}dialog::backdrop{background:#050509b8;backdrop-filter:blur(3px)}.dialog-inner{padding:22px}.dialog-inner h2{font-size:17px;margin:0 0 7px}.dialog-inner p{color:var(--muted);margin:0 0 20px}.dialog-actions{display:flex;justify-content:flex-end;gap:8px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}@media(max-width:1050px){.board{grid-template-columns:repeat(2,minmax(220px,1fr))}}@media(max-width:680px){main{padding:20px 14px 44px}.topbar{align-items:flex-start}.top-actions{flex-wrap:wrap;justify-content:flex-end}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.board{grid-template-columns:1fr}.form-grid{grid-template-columns:1fr}.form-grid .wide{grid-column:auto}.subhead{margin-left:0}.brand{font-size:14px}}
</style><style>
/* VoltAgent awesome-design-md / linear.app: literal dark-system override. */
:root{--bg:#010102;--panel:#0f1011;--panel-2:#141516;--line:#23252a;--line-strong:#23252a;--ink:#f7f8f8;--muted:#a0a0a8;--subtle:#6f7078;--purple:#5e6ad2;--purple-strong:#828fff;--green:#5e6ad2;--yellow:#828fff;--red:#5e6ad2;--blue:#828fff;--radius:8px}body{background:#010102}.brand-mark{display:none}.subhead{margin-left:0}.danger{background:#5e6ad2}.danger:hover{background:#828fff}
.status-dot{display:none}.card-title{align-items:flex-start}.card-top-actions{display:flex;gap:6px;margin-left:auto}.card-top-actions .icon-button{width:32px;min-width:32px;height:32px;min-height:32px;padding:0;display:grid;place-items:center;border-radius:50%}.card-top-actions svg{width:15px;height:15px;fill:currentColor}.card-top-actions .danger{color:var(--ink)}
.chip.verdict-changes{background:#4a1f2a;border-color:#9f3149;color:#ffd6df}.chip.verdict-approved{background:#153b2b;border-color:#2f8d62;color:#c9f7df}.chip.verdict-ci{background:#4a3916;border-color:#a77b20;color:#fff0b8}.chip.verdict-merged{background:#302152;border-color:#7250b5;color:#e4d8ff}
@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:0.01ms!important;animation-iteration-count:1!important;scroll-behavior:auto!important;transition-duration:0.01ms!important}}
</style></head><body><main>
<header class="topbar"><div><div class="brand"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M5 4h14v3H8v4h8v3H8v6H5V4Zm10 0h4v3h-4V4Z"/></svg></span><span>Parang control center</span></div><p class="subhead">Review operations at a glance</p></div><div class="top-actions"><button class="icon-button" id="refresh" type="button" title="Refresh dashboard" aria-label="Refresh dashboard"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.4 7.1A8 8 0 1 0 20 12h-2a6 6 0 1 1-1.8-4.3L14 10h6V4l-2.6 3.1Z"/></svg></button><button class="secondary" id="open-review" type="button">Request review</button></div></header>
<nav class="tabs" aria-label="Dashboard sections"><button class="tab" type="button" data-tab="overview" aria-selected="true">Overview</button><button class="tab" type="button" data-tab="reviews" aria-selected="false">Reviews</button><button class="tab" type="button" data-tab="repositories" aria-selected="false">Repositories</button></nav>
<section class="tab-panel active" data-panel="overview"><div class="metrics"><div class="metric"><div class="metric-label">Active reviews</div><div class="metric-value" id="metric-active">—</div><div class="metric-note">running now</div></div><div class="metric"><div class="metric-label">Queued</div><div class="metric-value" id="metric-queued">—</div><div class="metric-note">waiting for a slot</div></div><div class="metric"><div class="metric-label">Waiting on CI</div><div class="metric-value" id="metric-ci">—</div><div class="metric-note">latest head observation</div></div><div class="metric"><div class="metric-label">Concurrency</div><div class="metric-value" id="metric-concurrency">—</div><div class="metric-note">target capacity</div></div></div><div class="section-head"><h2>Pull requests</h2><div class="toolbar"><label class="sr-only" for="concurrency">Concurrency target</label><input class="field number" id="concurrency" type="number" min="1" max="32" step="1" inputmode="numeric" placeholder="Target"><button class="secondary" id="save-concurrency" type="button">Apply</button></div></div><p class="inline-message" id="message" role="status" aria-live="polite">Loading dashboard…</p><div id="board" class="board" aria-live="polite"></div></section>
<section class="tab-panel" data-panel="reviews"><div class="section-head"><h2>Manual review request</h2></div><p class="inline-message" id="review-message" role="status" aria-live="polite"></p><form id="review-form" class="panel"><label class="form-label" for="review-url">Pull request URL<input class="field" id="review-url" name="pullRequestUrl" type="url" required placeholder="https://github.com/org/repository/pull/123"></label><div class="card-actions"><button class="primary" type="submit">Queue review</button></div></form><div class="section-head"><h2>Controller sessions</h2><button class="secondary" id="refresh-sessions" type="button">Refresh</button></div><div id="sessions" class="table-wrap"><div class="empty">Loading sessions…</div></div></section>
<section class="tab-panel" data-panel="repositories"><div class="section-head"><h2>Repositories</h2><button class="secondary" id="refresh-repositories" type="button">Refresh</button></div><div id="repositories" class="table-wrap"><div class="empty">Loading repositories…</div></div><div class="section-head"><h2>Add repository</h2></div><p class="inline-message" id="repository-message" role="status" aria-live="polite"></p><form id="repository-form" class="panel"><div class="form-grid"><label class="form-label">ID<input class="field" name="id" required pattern="[A-Za-z0-9._-]{1,128}"></label><label class="form-label">External ID<input class="field" name="externalId" required placeholder="org/repository"></label><label class="form-label">Owner<input class="field" name="owner" required></label><label class="form-label">Name<input class="field" name="name" required></label><label class="form-label wide">Default branch<input class="field" name="defaultBranch" value="main" required></label><label class="check wide"><input name="enabled" type="checkbox" checked> Enable pull request reviews</label><label class="check"><input name="requirePassedCi" type="checkbox" checked> Require passed CI</label><label class="check"><input name="commentOnSelfReview" type="checkbox" checked> Comment on self review</label></div><div class="card-actions"><button class="primary" type="submit">Add repository</button></div></form></section>
</main><dialog id="stop-dialog" aria-modal="true" aria-labelledby="stop-title"><div class="dialog-inner"><h2 id="stop-title">Stop this review?</h2><p id="stop-copy">This cancels the durable review and stops active runtime work.</p><div class="dialog-actions"><button class="secondary" id="stop-close" type="button">Keep running</button><button class="danger" id="stop-confirm" type="button">Stop review</button></div></div></dialog><dialog id="dismiss-dialog" aria-modal="true" aria-labelledby="dismiss-title"><div class="dialog-inner"><h2 id="dismiss-title">Dismiss this merged review?</h2><p id="dismiss-copy">This durably hides the merged PR evidence from every dashboard lane. It reappears only if the pull request genuinely reopens on GitHub.</p><div class="dialog-actions"><button class="secondary" id="dismiss-close" type="button">Keep visible</button><button class="danger" id="dismiss-confirm" type="button">Dismiss</button></div></div></dialog><dialog id="restart-dialog" aria-modal="true" aria-labelledby="restart-title"><div class="dialog-inner"><h2 id="restart-title">Restart this review?</h2><p id="restart-copy">This starts a fresh controller generation on the exact same head. Restart budget and current request, CI, policy, and publication checks still apply.</p><div class="dialog-actions"><button class="secondary" id="restart-close" type="button">Keep stopped</button><button class="primary" id="restart-confirm" type="button">Restart review</button></div></div></dialog>
<script>
const $=id=>document.getElementById(id), state={busy:0,dialogJob:null,dismissJob:null,restartJob:null,lastStatus:null,refreshPending:false,focusReturn:null};
const message=$('message');
function say(node,text,error=false){node.textContent=text;node.classList.toggle('error',error)}
async function call(path,options={}){const response=await fetch(path,{credentials:'same-origin',...options});let body=null;try{body=await response.json()}catch{}if(!response.ok)throw new Error(body&&body.error||'Request failed ('+response.status+')');return body}
function jsonOptions(body){return {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}}
function busyElement(target){return target&&target.matches('input,select,textarea,button,[contenteditable=true]')}
function enterBusy(event){if(busyElement(event.target))state.busy++}
function leaveBusy(event){if(busyElement(event.target))setTimeout(()=>{state.busy=Math.max(0,state.busy-1);if(state.busy===0&&state.refreshPending&&!$('stop-dialog').open&&!$('dismiss-dialog').open&&!$('restart-dialog').open){state.refreshPending=false;void refresh()}},0)}
document.addEventListener('focusin',enterBusy);document.addEventListener('focusout',leaveBusy);
function statusName(value){return String(value||'UNKNOWN').toUpperCase()}
function laneFor(job){const stateName=statusName(job.state);if(stateName==='QUEUED'||stateName.startsWith('REVIEW REQUESTED')||stateName.startsWith('CI OBSERVED')||stateName.startsWith('WAITING FOR CI'))return 'Queued';if(stateName==='RUNNING')return 'In progress';if(stateName.startsWith('COMPLETED')||stateName==='MERGED WITHOUT FIX'||stateName==='SUCCEEDED')return 'Completed';if(['CANCELLED','STOPPED','FAILED'].includes(stateName))return 'Inactive';return 'Needs attention'}
function dotClass(job){const lane=laneFor(job);return lane==='Queued'?'queued':lane==='In progress'?'running':lane==='Completed'?'done':lane==='Inactive'?'stopped':''}
function priorityLabel(value){const n=Number(value);return n>=100?'Critical':n>=50?'High':n<=-50?'Low':'Normal'}
function card(job){const el=document.createElement('article');el.className='card';const title=document.createElement('div');title.className='card-title';const copy=document.createElement('div');const pr=document.createElement('div');pr.className='pr';pr.textContent='#'+String(job.pullRequestNumber??'—');const repo=document.createElement('div');repo.className='repo';repo.textContent=String(job.repositoryId??'Unknown repository');copy.append(pr,repo);const dot=document.createElement('span');dot.className='status-dot '+dotClass(job);dot.setAttribute('aria-hidden','true');title.append(copy,dot);el.append(title);const meta=document.createElement('div');meta.className='card-meta';const stateChip=document.createElement('span');stateChip.className='chip';stateChip.textContent=statusName(job.state);meta.append(stateChip);if(job.headSha){const sha=document.createElement('span');sha.className='chip';sha.textContent=String(job.headSha).slice(0,8);meta.append(sha)}el.append(meta);if(job.completionCode||job.publicationState){const outcome=document.createElement('div');outcome.className='inline-message';outcome.textContent=String(job.completionCode||'publication_'+String(job.publicationState).toLowerCase());el.append(outcome)}if(job.retryNotBefore){const retryAt=document.createElement('div');retryAt.className='metric-note';retryAt.textContent='Retry after '+String(job.retryNotBefore);el.append(retryAt)}if(job.error){const error=document.createElement('div');error.className='inline-message error';error.textContent=String(job.error);el.append(error)}if(job.cancellable&&statusName(job.state)==='QUEUED'){const actions=document.createElement('div');actions.className='card-actions';const select=document.createElement('select');select.className='select';select.setAttribute('aria-label','Priority for '+String(job.repositoryId)+' #'+String(job.pullRequestNumber));[['100','Critical'],['50','High'],['0','Normal'],['-50','Low']].forEach(([value,label])=>{const option=document.createElement('option');option.value=value;option.textContent=label;if(Number(job.priority)===Number(value))option.selected=true;select.append(option)});select.onchange=async()=>{try{await call('/dashboard/api/priority',jsonOptions({jobId:job.id,priority:Number(select.value)}));say(message,'Priority updated');await refresh(true)}catch(error){say(message,error.message,true)}};actions.append(select);const stop=document.createElement('button');stop.className='danger small-button';stop.type='button';stop.textContent='Stop';stop.onclick=()=>openStop(job);actions.append(stop);el.append(actions)}else if(job.cancellable&&statusName(job.state)==='RUNNING'){const actions=document.createElement('div');actions.className='card-actions';const stop=document.createElement('button');stop.className='danger small-button';stop.type='button';stop.textContent='Stop';stop.onclick=()=>openStop(job);actions.append(stop);el.append(actions)}return el}
const renderCard=card;
card=function(job){const el=renderCard(job);const title=el.querySelector('.card-title');const topActions=document.createElement('div');topActions.className='card-top-actions';const existingStop=el.querySelector('button.danger');if(existingStop){const formerActions=existingStop.parentElement;existingStop.className='icon-button danger';existingStop.textContent='';existingStop.title='Stop review';existingStop.setAttribute('aria-label','Stop review #'+String(job.pullRequestNumber));existingStop.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h12v12H6V6Z"/></svg>';topActions.append(existingStop);if(formerActions&&formerActions.children.length===0)formerActions.remove()}if(statusName(job.state)==='MERGED WITHOUT FIX'){const dismiss=document.createElement('button');dismiss.className='icon-button dismiss-button';dismiss.type='button';dismiss.title='Dismiss merged review';dismiss.setAttribute('aria-label','Dismiss merged review #'+String(job.pullRequestNumber));dismiss.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.4 5 1.4-1.4L12 7.8l4.2-4.2L17.6 5 13.4 9.2l4.2 4.2-1.4 1.4-4.2-4.2-4.2 4.2-1.4-1.4 4.2-4.2L6.4 5Z"/></svg>';dismiss.onclick=()=>openDismiss(job);topActions.append(dismiss)}if(job.retryable===true){const retry=document.createElement('button');retry.className='icon-button retry-button';retry.type='button';retry.title='Retry review';retry.setAttribute('aria-label','Retry review #'+String(job.pullRequestNumber));retry.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5a7 7 0 1 1-6.7 5H3l3.5-3.5L10 10H7.3A5 5 0 1 0 12 7V5Z"/></svg>';retry.onclick=async()=>{try{await call('/dashboard/api/retry',jsonOptions({jobId:job.id}));await refresh(true)}catch(error){say(message,error.message,true)}};topActions.append(retry)}if(job.restartable===true){const restart=document.createElement('button');restart.className='icon-button restart-button';restart.type='button';restart.title='Restart review';restart.setAttribute('aria-label','Restart review #'+String(job.pullRequestNumber));restart.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5a7 7 0 1 1-6.7 5H3l3.5-3.5L10 10H7.3A5 5 0 1 0 12 7V5Z"/></svg>';restart.onclick=()=>openRestart(job);topActions.append(restart)}const link=document.createElement('a');link.className='icon-button pr-link-button';link.href=job.pullRequestUrl;link.target='_blank';link.rel='noopener noreferrer';link.title='Open pull request';link.setAttribute('aria-label','Open GitHub pull request #'+String(job.pullRequestNumber)+' in a new tab');link.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7h-2V6.41l-9.29 9.3-1.42-1.42L17.59 5H14V3ZM5 5h6v2H7v10h10v-4h2v6H5V5Z"/></svg>';topActions.append(link);title?.append(topActions);return el}
function jobsFrom(status){const jobs=Array.isArray(status.jobs)?status.jobs.slice():[];const requested=Array.isArray(status.requested)?status.requested.map(item=>({id:'requested:'+item.repositoryId+':'+item.pullRequestNumber+':'+item.headSha,repositoryId:item.repositoryId,pullRequestNumber:item.pullRequestNumber,pullRequestUrl:item.pullRequestUrl,state:item.ciDisposition==='awaiting_admission'?'CI OBSERVED · AWAITING ADMISSION':'REVIEW REQUESTED · AWAITING CI',priority:0,cancellable:false,headSha:item.headSha,requestedAt:item.requestedAt,source:item.source,ciStatus:item.ciStatus})):[];const waiting=Array.isArray(status.waitingForCi)?status.waitingForCi.map(item=>({id:'waiting:'+item.repositoryId+':'+item.pullRequestNumber+':'+item.headSha,repositoryId:item.repositoryId,pullRequestNumber:item.pullRequestNumber,pullRequestUrl:item.pullRequestUrl,state:'WAITING FOR CI · '+item.status,priority:0,cancellable:false,headSha:item.headSha})):[];const completed=Array.isArray(status.completedReviews)?status.completedReviews.map(item=>({id:'completed:'+item.repositoryId+':'+item.pullRequestNumber+':'+item.headSha,repositoryId:item.repositoryId,pullRequestNumber:item.pullRequestNumber,pullRequestUrl:item.pullRequestUrl,state:item.tag==='MERGED WITHOUT FIX'?'MERGED WITHOUT FIX':'COMPLETED · '+item.reviewState,priority:0,cancellable:false,headSha:item.headSha,submittedAt:item.submittedAt,tag:item.tag})):[];return jobs.concat(requested,waiting,completed)}
function draw(status){state.lastStatus=status;const jobs=jobsFrom(status),groups=new Map([['In progress',[]],['Queued',[]],['Completed',[]],['Inactive',[]]]);jobs.forEach(job=>{const lane=laneFor(job);if(!groups.has(lane))groups.set(lane,[]);groups.get(lane).push(job)});const board=$('board');board.replaceChildren();groups.forEach((items,name)=>{const lane=document.createElement('section');lane.className='lane';const head=document.createElement('div');head.className='lane-head';const label=document.createElement('span');label.textContent=name;const count=document.createElement('span');count.className='lane-count';count.textContent=String(items.length);head.append(label,count);lane.append(head);if(items.length===0){const empty=document.createElement('div');empty.className='empty';empty.textContent='Nothing here';lane.append(empty)}else items.forEach(item=>lane.append(card(item)));board.append(lane)});const concurrency=status.concurrency||{};const active=Number(concurrency.active??jobs.filter(job=>statusName(job.state)==='RUNNING').length);const queued=Number(status.queueDepth??jobs.filter(job=>statusName(job.state)==='QUEUED').length)+(Array.isArray(status.waitingForCi)?status.waitingForCi.length:0);$('metric-active').textContent=String(active);$('metric-queued').textContent=String(queued);$('metric-ci').textContent=String(Array.isArray(status.waitingForCi)?status.waitingForCi.length:0);$('metric-concurrency').textContent=String(concurrency.target??'—');if(Number.isSafeInteger(concurrency.target))$('concurrency').value=concurrency.target;say(message,'Updated '+new Date().toLocaleTimeString())}
async function refresh(force=false){if(!force&&(state.busy||$('stop-dialog').open||$('dismiss-dialog').open||$('restart-dialog').open)){state.refreshPending=true;return}state.refreshPending=false;try{draw(await call('/dashboard/api/status',{method:'GET'}))}catch(error){say(message,error.message,true)}}
function openStop(job){state.dialogJob=job;state.focusReturn=document.activeElement instanceof HTMLElement?document.activeElement:null;$('stop-copy').textContent='Stop review '+String(job.repositoryId)+' #'+String(job.pullRequestNumber)+'? This durable action also aborts active runtime work.';const dialog=$('stop-dialog');if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');setTimeout(()=>$('stop-close').focus(),0)}
function closeStop(){state.dialogJob=null;const dialog=$('stop-dialog');if(typeof dialog.close==='function')dialog.close();else dialog.removeAttribute('open');const focusReturn=state.focusReturn;state.focusReturn=null;if(focusReturn&&focusReturn.isConnected)focusReturn.focus();else $('refresh').focus();if(state.refreshPending&&state.busy===0){state.refreshPending=false;void refresh()}}
const restartMessages={restart_rejected_auth:'Restart not allowed: lane evidence indicates an auth or credentials failure; rotate credentials before restarting.',restart_rejected_schema:'Restart not allowed: lane evidence indicates a schema, sandbox, or protocol failure.',restart_rejected_deterministic:'Restart not allowed: lane evidence indicates a deterministic controller failure.',restart_rejected_unclassified:'Restart not allowed: lane evidence is missing or unclassified.',restart_budget_exhausted:'Restart budget exhausted for this review.',blocked_stale:'Restart blocked: the exact head, request, CI, or policy evidence changed.',ci_blocked:'Restart blocked: CI is still running or not authorized.'};
function openRestart(job){state.restartJob=job;state.focusReturn=document.activeElement instanceof HTMLElement?document.activeElement:null;$('restart-copy').textContent='Restart review '+String(job.repositoryId)+' #'+String(job.pullRequestNumber)+'? This starts a fresh controller generation on the exact same head and consumes one bounded restart.';const dialog=$('restart-dialog');if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');setTimeout(()=>$('restart-close').focus(),0)}
function closeRestart(){state.restartJob=null;const dialog=$('restart-dialog');if(typeof dialog.close==='function')dialog.close();else dialog.removeAttribute('open');const focusReturn=state.focusReturn;state.focusReturn=null;if(focusReturn&&focusReturn.isConnected)focusReturn.focus();else $('refresh').focus();if(state.refreshPending&&state.busy===0){state.refreshPending=false;void refresh()}}
$('restart-close').onclick=closeRestart;$('restart-dialog').addEventListener('cancel',event=>{event.preventDefault();closeRestart()});$('restart-dialog').addEventListener('keydown',event=>{if(event.key!=='Tab')return;const focusables=Array.from($('restart-dialog').querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter(node=>!node.disabled);if(!focusables.length)return;const first=focusables[0],last=focusables[focusables.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}});$('restart-confirm').onclick=async()=>{const job=state.restartJob;if(!job)return;const confirm=$('restart-confirm');confirm.disabled=true;try{await call('/dashboard/api/retry',jsonOptions({jobId:job.id}));closeRestart();await refresh(true);say(message,'Review restarted — queued with a fresh controller generation.')}catch(error){closeRestart();const code=error&&error.message?String(error.message):'restart_rejected_unclassified';const text=restartMessages[code]||'Restart not allowed: '+code;await refresh(true);say(message,text,true)}finally{confirm.disabled=false}};
$('stop-close').onclick=closeStop;$('stop-dialog').addEventListener('cancel',event=>{event.preventDefault();closeStop()});$('stop-dialog').addEventListener('keydown',event=>{if(event.key!=='Tab')return;const focusables=Array.from($('stop-dialog').querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter(node=>!node.disabled);if(!focusables.length)return;const first=focusables[0],last=focusables[focusables.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}});$('stop-confirm').onclick=async()=>{const job=state.dialogJob;if(!job)return;try{await call('/dashboard/api/cancel',jsonOptions({jobId:job.id}));closeStop();say(message,'Review stopped');await refresh(true)}catch(error){say(message,error.message,true)}};function openDismiss(job){state.dismissJob=job;state.focusReturn=document.activeElement instanceof HTMLElement?document.activeElement:null;$('dismiss-copy').textContent='Dismiss merged review '+String(job.repositoryId)+' #'+String(job.pullRequestNumber)+'? This hides this exact merged evidence epoch until GitHub records new evidence.';const dialog=$('dismiss-dialog');if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');setTimeout(()=>$('dismiss-close').focus(),0)}
function closeDismiss(){state.dismissJob=null;const dialog=$('dismiss-dialog');if(typeof dialog.close==='function')dialog.close();else dialog.removeAttribute('open');const focusReturn=state.focusReturn;state.focusReturn=null;if(focusReturn&&focusReturn.isConnected)focusReturn.focus();else $('refresh').focus();if(state.refreshPending&&state.busy===0){state.refreshPending=false;void refresh()}}
$('dismiss-close').onclick=closeDismiss;$('dismiss-dialog').addEventListener('cancel',event=>{event.preventDefault();closeDismiss()});$('dismiss-dialog').addEventListener('keydown',event=>{if(event.key!=='Tab')return;const focusables=Array.from($('dismiss-dialog').querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter(node=>!node.disabled);if(!focusables.length)return;const first=focusables[0],last=focusables[focusables.length-1];if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}});$('dismiss-confirm').onclick=async()=>{const job=state.dismissJob;if(!job)return;try{await call('/dashboard/api/dismiss',jsonOptions({repositoryId:job.repositoryId,pullRequestNumber:job.pullRequestNumber,headSha:job.headSha}));closeDismiss();say(message,'Merged review dismissed');await refresh(true)}catch(error){closeDismiss();say(message,error.message,true);await refresh(true)}};
$('save-concurrency').onclick=async()=>{const value=Number($('concurrency').value);try{const result=await call('/dashboard/api/concurrency',jsonOptions({value}));say(message,result.active>result.target?'Target saved; active reviews will drain.':'Concurrency updated');await refresh(true)}catch(error){say(message,error.message,true)}};$('refresh').onclick=refresh;
function selectTab(name){document.querySelectorAll('.tab').forEach(tab=>tab.setAttribute('aria-selected',tab.dataset.tab===name?'true':'false'));document.querySelectorAll('.tab-panel').forEach(panel=>panel.classList.toggle('active',panel.dataset.panel===name));if(name==='repositories')refreshRepositories();if(name==='reviews')refreshSessions()}
document.querySelectorAll('.tab').forEach(tab=>tab.onclick=()=>selectTab(tab.dataset.tab));$('open-review').onclick=()=>{selectTab('reviews');$('review-url').focus()};
$('review-form').onsubmit=async event=>{event.preventDefault();const url=$('review-url').value.trim();try{const result=await call('/dashboard/api/reviews',jsonOptions({pullRequestUrl:url}));say($('review-message'),result.status==='duplicate'?'Review already queued.':result.status==='stale'?'Review request is stale.':'Review queued.');$('review-url').value='';await refresh(true)}catch(error){say($('review-message'),error.message,true)}};
function rows(value){if(Array.isArray(value))return value;if(value&&Array.isArray(value.repositories))return value.repositories;return []}
async function refreshRepositories(){const root=$('repositories');try{const [list,status]=await Promise.all([call('/dashboard/api/repositories',{method:'GET'}),call('/dashboard/api/repositories/status',{method:'GET'})]);const repos=rows(list),statuses=new Map(rows(status).map(item=>[item.id,item]));if(!repos.length){root.innerHTML='<div class="empty">No repositories configured.</div>';return}const table=document.createElement('table');table.innerHTML='<thead><tr><th>Repository</th><th>State</th><th>Queued</th><th>Pending CI</th><th></th></tr></thead>';const body=document.createElement('tbody');repos.forEach(repo=>{const row=document.createElement('tr'),state= statuses.get(repo.id);const name=document.createElement('td'),nameValue=document.createElement('span');nameValue.className='repo-name';nameValue.textContent=String(repo.externalId||repo.id);name.append(nameValue);const stateCell=document.createElement('td');stateCell.textContent=repo.enabled===false?'Disabled':'Enabled';const queued=document.createElement('td');queued.textContent=String(state?.queuedReviews??0);const pending=document.createElement('td');pending.textContent=String(state?.pendingCi??0);const action=document.createElement('td');const button=document.createElement('button');button.className=repo.enabled===false?'secondary small-button':'danger small-button';button.textContent=repo.enabled===false?'Enable':'Disable';button.onclick=async()=>{if(repo.enabled===false){say($('repository-message'),'Enable is available through the CLI policy flow.');return}try{await call('/dashboard/api/repositories/'+encodeURIComponent(repo.id),{method:'DELETE'});say($('repository-message'),'Repository disabled.');await refreshRepositories()}catch(error){say($('repository-message'),error.message,true)}};action.append(button);row.append(name,stateCell,queued,pending,action);body.append(row)});table.append(body);root.replaceChildren(table)}catch(error){root.textContent='';const empty=document.createElement('div');empty.className='empty error';empty.textContent=error.message;root.append(empty)}}
$('refresh-repositories').onclick=refreshRepositories;$('repository-form').onsubmit=async event=>{event.preventDefault();const form=new FormData(event.currentTarget);const body={id:String(form.get('id')||''),provider:'github',externalId:String(form.get('externalId')||''),owner:String(form.get('owner')||''),name:String(form.get('name')||''),defaultBranch:String(form.get('defaultBranch')||''),enabled:form.get('enabled')==='on',requirePassedCi:form.get('requirePassedCi')==='on',commentOnSelfReview:form.get('commentOnSelfReview')==='on'};try{await call('/dashboard/api/repositories',jsonOptions(body));say($('repository-message'),'Repository added.');event.currentTarget.reset();$('repository-form').elements.enabled.checked=true;$('repository-form').elements.requirePassedCi.checked=true;$('repository-form').elements.commentOnSelfReview.checked=true;await refreshRepositories()}catch(error){say($('repository-message'),error.message,true)}};
function appendFailedLaneDiagnostics(cell,session){const lanes=Array.isArray(session.lanes)?session.lanes:[];lanes.forEach(lane=>{if(String(lane.state).toUpperCase()!=='FAILED')return;const diagnostic=lane&&lane.diagnostic;if(!diagnostic||typeof diagnostic!=='object'||Array.isArray(diagnostic))return;const root=document.createElement('div');root.className='inline-message error';const heading=document.createElement('div');heading.textContent='Lane '+String(lane.lane)+' failed';root.append(heading);[['category','Category'],['rootError','Root error'],['rootCause','Root cause'],['retryable','Retryable'],['evidence','Evidence']].forEach(([key,label])=>{const value=diagnostic[key];if(typeof value!=='string'&&typeof value!=='boolean')return;const detail=document.createElement('div');detail.textContent=label+': '+String(value);root.append(detail)});cell.append(root)})}
async function refreshSessions(){const root=$('sessions');try{const sessions=rows(await call('/dashboard/api/sessions',{method:'GET'}));if(!sessions.length){root.innerHTML='<div class="empty">No controller sessions.</div>';return}const table=document.createElement('table');table.innerHTML='<thead><tr><th>Session</th><th>Pull request</th><th>State</th><th></th></tr></thead>';const body=document.createElement('tbody');sessions.forEach(session=>{const row=document.createElement('tr'),name=document.createElement('td'),label=document.createElement('span');label.className='session-name';label.textContent=String(session.sessionId);name.append(label);const pr=document.createElement('td');pr.textContent=String(session.repositoryId)+' #'+String(session.pullRequestNumber);const stateCell=document.createElement('td');stateCell.textContent=String(session.state);appendFailedLaneDiagnostics(stateCell,session);const action=document.createElement('td');if(['ADMITTED','SYNTHESIZING'].includes(String(session.state))){const button=document.createElement('button');button.className='danger small-button';button.textContent='Stop';button.onclick=async()=>{try{await call('/dashboard/api/sessions/'+encodeURIComponent(session.sessionId)+'/cancel',jsonOptions({}));say($('review-message'),'Session stopped.');await refreshSessions()}catch(error){say($('review-message'),error.message,true)}};action.append(button)}row.append(name,pr,stateCell,action);body.append(row)});table.append(body);root.replaceChildren(table)}catch(error){root.textContent='';const empty=document.createElement('div');empty.className='empty error';empty.textContent=error.message;root.append(empty)}}
const baseCard=card;card=function(job){const el=baseCard(job);const state=statusName(job.state);const chip=el.querySelector('.chip');if(state.startsWith('COMPLETED · ')){if(chip)chip.textContent=state.slice('COMPLETED · '.length)}else if(state==='MERGED WITHOUT FIX'){if(chip){chip.textContent='MERGED WITHOUT FIX';chip.classList.add('verdict-merged')}}else if(state.startsWith('WAITING FOR CI')){if(chip){chip.textContent='CI RUNNING';chip.classList.add('verdict-ci')}const note=document.createElement('div');note.className='inline-message';note.textContent='Waiting for CI checks to finish.';el.append(note)}else if(state.startsWith('REVIEW REQUESTED')){if(chip){chip.textContent='REVIEW REQUESTED';chip.classList.add('verdict-ci')}const note=document.createElement('div');note.className='inline-message';note.textContent='Review requested · awaiting CI observation.';el.append(note)}else if(state.startsWith('CI OBSERVED')){if(chip){chip.textContent='CI OBSERVED';chip.classList.add('verdict-ci')}const note=document.createElement('div');note.className='inline-message';note.textContent='CI observed · awaiting admission'+(job.ciStatus?' ('+String(job.ciStatus)+')':'')+'.';el.append(note)}else if(['QUEUED','RUNNING'].includes(state))chip?.remove();else if(state==='CANCELLED'||state==='STOPPED'){if(chip)chip.textContent='STOPPED'}else if(state==='FAILED'){if(chip)chip.textContent='FAILED'}if(state==='COMPLETED · CHANGES_REQUESTED')chip?.classList.add('verdict-changes');if(state==='COMPLETED · APPROVED')chip?.classList.add('verdict-approved');return el};
$('refresh-sessions').onclick=refreshSessions;refresh();setInterval(refresh,5000);
async function syncRepositoryPolicies(){const root=$('repositories'),table=root.querySelector('table'),body=table&&table.querySelector('tbody');if(!body)return;let repos;try{repos=rows(await call('/dashboard/api/repositories',{method:'GET'}))}catch{return}const headingRow=table.querySelector('thead tr');if(headingRow&&!headingRow.querySelector('[data-policy-heading]')){const heading=document.createElement('th');heading.dataset.policyHeading='true';heading.textContent='CI policy';headingRow.insertBefore(heading,headingRow.lastElementChild)}repos.forEach((repo,index)=>{const row=body.children[index];if(!row||row.querySelector('[data-require-passed-ci]'))return;const cell=document.createElement('td'),label=document.createElement('label');label.className='check';const input=document.createElement('input');input.type='checkbox';input.checked=repo.requirePassedCi!==false;input.dataset.requirePassedCi='true';input.dataset.repositoryId=String(repo.id);const explanation='Enabled means reviews require completed passing CI; disabled means completed CI failures may proceed.';input.setAttribute('aria-label','Require passed CI for '+String(repo.externalId||repo.id)+'. '+explanation);const text=document.createElement('span');text.textContent='Require passed CI';label.append(input,text);const help=document.createElement('div');help.className='metric-note';help.textContent=explanation;cell.append(label,help);row.insertBefore(cell,row.lastElementChild);let policyBusy=false;input.onchange=async()=>{if(policyBusy){input.checked=!input.checked;return}policyBusy=true;const value=input.checked;input.disabled=true;try{await call('/dashboard/api/repositories/require-passed-ci',jsonOptions({repositoryId:String(repo.id),requirePassedCi:value}));say($('repository-message'),value?'Reviews now require completed passing CI.':'Completed CI failures may proceed.');await Promise.all([refreshRepositories(),refresh(true)])}catch(error){input.checked=!value;say($('repository-message'),error.message,true)}finally{policyBusy=false;input.disabled=false}}})}
async function syncWebhookPolicies(){const root=$('repositories'),table=root.querySelector('table'),body=table&&table.querySelector('tbody');if(!body)return;let repos,statuses;try{const result=await Promise.all([call('/dashboard/api/repositories',{method:'GET'}),call('/dashboard/api/repositories/status',{method:'GET'})]);repos=rows(result[0]);statuses=new Map(rows(result[1]).map(item=>[item.id,item]))}catch{return}const headingRow=table.querySelector('thead tr');if(headingRow&&!headingRow.querySelector('[data-webhook-heading]')){const heading=document.createElement('th');heading.dataset.webhookHeading='true';heading.textContent='Webhook acceleration';headingRow.insertBefore(heading,headingRow.lastElementChild)}repos.forEach((repo,index)=>{const row=body.children[index];if(!row||row.querySelector('[data-use-webhook]'))return;const cell=document.createElement('td'),label=document.createElement('label');label.className='check';const input=document.createElement('input');input.type='checkbox';input.checked=repo.useWebhook===true;input.dataset.useWebhook='true';input.dataset.repositoryId=String(repo.id);input.setAttribute('aria-label','Use webhook acceleration for '+String(repo.externalId||repo.id));const text=document.createElement('span');text.textContent=repo.useWebhook===true?'Accelerated':'Polling';const state=document.createElement('div');state.className='metric-note';state.textContent=String(statuses.get(repo.id)?.webhookState||repo.webhookState||'disabled');label.append(input,text);cell.append(label,state);row.insertBefore(cell,row.lastElementChild);let busy=false;input.onchange=async()=>{if(busy){input.checked=!input.checked;return}busy=true;const value=input.checked;input.disabled=true;try{const result=await call('/dashboard/api/repositories/use-webhook',jsonOptions({repositoryId:String(repo.id),useWebhook:value}));text.textContent=value?'Accelerated':'Polling';state.textContent=String(result.status||'updated');say($('repository-message'),result.status==='pending'?'Webhook change is converging; polling remains active.':value?'Webhook acceleration enabled.':'Polling-only mode enabled.');await Promise.all([refreshRepositories(),refresh(true)])}catch(error){input.checked=!value;say($('repository-message'),error.message,true)}finally{busy=false;input.disabled=false}}})}
const baseRefreshRepositories=refreshRepositories;refreshRepositories=async()=>{await baseRefreshRepositories();await syncRepositoryPolicies();await syncWebhookPolicies();await refresh(true)};$('refresh-repositories').onclick=refreshRepositories;
</script></body></html>`;
}

export function createDashboardHandler(options: DashboardHandlerOptions): DashboardHandler {
  const suppliedAuth = options.auth ?? (options.username === undefined && options.password === undefined ? undefined : { username: options.username ?? "", password: options.password ?? "" });
  if (suppliedAuth !== undefined && (suppliedAuth.username.length === 0 || suppliedAuth.password.length === 0)) throw new TypeError("Dashboard credentials must not be empty");
  const maximum = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new TypeError("Dashboard body limit must be a positive safe integer");
  return async (request: Request): Promise<Response> => {
    if (suppliedAuth !== undefined && !authenticated(request, suppliedAuth)) return unauthorized();
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/dashboard" || path === "/dashboard/") {
      return request.method === "GET" ? withSecurityHeaders(new Response(renderDashboard(), { headers: { "content-type": "text/html; charset=utf-8" } })) : methodNotAllowed("GET");
    }
    if (!path.startsWith("/dashboard/api/")) return text("Not found", 404);
    if (path === "/dashboard/api/status") return request.method === "GET" ? json(options.controls.status()) : apiMethodNotAllowed("GET");
    if (path === "/dashboard/api/concurrency" && request.method === "GET") return json(options.controls.concurrency());
    if (path === "/dashboard/api/retry" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") return apiMethodNotAllowed("GET, POST, DELETE");
    if (!sameOrigin(request)) return json({ error: "Origin is not allowed" }, 403);

    if (path === "/dashboard/api/repositories" && request.method === "GET") {
      return options.controls.repositories === undefined ? json({ error: "repository_adapter_unavailable" }, 503) : json(await options.controls.repositories.list());
    }
    if (path === "/dashboard/api/repositories/status" && request.method === "GET") {
      return options.controls.repositories === undefined ? json({ error: "repository_adapter_unavailable" }, 503) : json(await options.controls.repositories.status());
    }
    if (path === "/dashboard/api/repositories/require-passed-ci" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/repositories/use-webhook" && request.method !== "POST") return apiMethodNotAllowed("POST");
    if (path === "/dashboard/api/sessions" && request.method === "GET") {
      if (options.controls.sessions === undefined) return json({ error: "session_adapter_unavailable" }, 503);
      const sessions = await options.controls.sessions.list();
      return json(sessions.map(projectDashboardSession));
    }
    if (path === "/dashboard/api/dismiss" && request.method !== "POST") return apiMethodNotAllowed("POST");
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
    if (path === "/dashboard/api/priority") {
      if (!exactKeys(body, ["jobId", "priority"]) || !validJobId(body.jobId) || typeof body.priority !== "number" || !Number.isSafeInteger(body.priority) || body.priority < -100 || body.priority > 100) return json({ error: "jobId and integer priority (-100..100) are required" }, 400);
      const result = options.controls.setPriority(body.jobId, body.priority);
      return result === "updated" ? json({ status: result, jobId: body.jobId, priority: body.priority }) : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/cancel") {
      if (!exactKeys(body, ["jobId"]) || !validJobId(body.jobId)) return json({ error: "jobId is required" }, 400);
      const result = await options.controls.cancel(body.jobId);
      return result === "cancelled" ? json({ status: result, jobId: body.jobId }) : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/retry") {
      if (options.controls.retry === undefined) return json({ error: "retry_adapter_unavailable" }, 503);
      if (!exactKeys(body, ["jobId"]) || !validJobId(body.jobId)) return json({ error: "jobId is required" }, 400);
      try {
        const result = await options.controls.retry(body.jobId);
        return result === "requeued" || result === "legacy_recovered" || result === "restart_queued" || result === "restart_already_applied"
          ? json({ status: result, jobId: body.jobId }, 202)
          : json({ error: result }, result === "not_found" ? 404 : 409);
      } catch {
        return json({ error: "retry_validation_failed" }, 502);
      }
    }
    if (path === "/dashboard/api/dismiss") {
      if (!exactKeys(body, ["repositoryId", "pullRequestNumber", "headSha"]) || !validId(body.repositoryId) || typeof body.pullRequestNumber !== "number" || !Number.isSafeInteger(body.pullRequestNumber) || body.pullRequestNumber < 1 || typeof body.headSha !== "string" || !/^[0-9a-f]{40}$/i.test(body.headSha)) {
        return json({ error: "repositoryId, pullRequestNumber and headSha are required" }, 400);
      }
      const result = options.controls.dismissMerged(body.repositoryId, body.pullRequestNumber, body.headSha);
      return result === "dismissed"
        ? json({ status: result, repositoryId: body.repositoryId, pullRequestNumber: body.pullRequestNumber, headSha: body.headSha })
        : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    if (path === "/dashboard/api/concurrency") {
      if (!exactKeys(body, ["value"]) || typeof body.value !== "number" || !Number.isSafeInteger(body.value) || body.value < 1 || body.value > MAX_DASHBOARD_CONCURRENCY) return json({ error: `value must be an integer between 1 and ${MAX_DASHBOARD_CONCURRENCY}` }, 400);
      return json(options.controls.setConcurrency(body.value));
    }
    if (path === "/dashboard/api/reviews") {
      if (options.controls.submitReview === undefined) return json({ error: "review_adapter_unavailable" }, 503);
      if (!exactKeys(body, ["pullRequestUrl"]) || !validText(body.pullRequestUrl, 2_048)) return json({ error: "pullRequestUrl is required" }, 400);
      try {
        const result = await options.controls.submitReview(body.pullRequestUrl);
        const status = typeof result === "string" ? result : result.status;
        return json(typeof result === "string" ? { status } : result, status === "accepted" ? 202 : 200);
      } catch (error) {
        if (error instanceof TypeError) return json({ error: error.message }, 400);
        return json({ error: "Unable to submit review to GitHub" }, 502);
      }
    }
    if (path === "/dashboard/api/repositories") {
      if (options.controls.repositories === undefined) return json({ error: "repository_adapter_unavailable" }, 503);
      if (!validRepository(body)) return json({ error: "invalid_repository" }, 400);
      try {
        await options.controls.repositories.add(body as RepositoryConfig);
        return json({ status: "added", id: body.id }, 201);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 422);
      }
    }
    if (path === "/dashboard/api/repositories/require-passed-ci") {
      if (options.controls.repositories?.setRequirePassedCi === undefined) return json({ error: "repository_policy_adapter_unavailable" }, 503);
      if (!exactKeys(body, ["repositoryId", "requirePassedCi"]) || !validId(body.repositoryId) || typeof body.requirePassedCi !== "boolean") {
        return json({ error: "repositoryId and requirePassedCi are required" }, 400);
      }
      const result = await options.controls.repositories.setRequirePassedCi(body.repositoryId, body.requirePassedCi);
      return result === "updated"
        ? json({ status: result, repositoryId: body.repositoryId, requirePassedCi: body.requirePassedCi })
        : json({ error: result }, 404);
    }
    if (path === "/dashboard/api/repositories/use-webhook") {
      if (options.controls.repositories?.setUseWebhook === undefined) return json({ error: "repository_webhook_adapter_unavailable" }, 503);
      if (!exactKeys(body, ["repositoryId", "useWebhook"]) || !validId(body.repositoryId) || typeof body.useWebhook !== "boolean") {
        return json({ error: "repositoryId and useWebhook are required" }, 400);
      }
      const result = await options.controls.repositories.setUseWebhook(body.repositoryId, body.useWebhook);
      return result === "updated" || result === "pending"
        ? json({ status: result, repositoryId: body.repositoryId, useWebhook: body.useWebhook }, result === "pending" ? 202 : 200)
        : json({ error: result }, 404);
    }
    const sessionCancel = path.match(/^\/dashboard\/api\/sessions\/([^/]+)\/cancel$/);
    if (sessionCancel !== null) {
      if (options.controls.sessions === undefined) return json({ error: "session_adapter_unavailable" }, 503);
      if (!exactKeys(body, [])) return json({ error: "request body must be an empty object" }, 400);
      const sessionId = sessionCancel[1]!;
      if (!validId(sessionId)) return json({ error: "sessionId is invalid" }, 400);
      const result = await options.controls.sessions.cancel(sessionId);
      return result === "cancelled" ? json({ status: result }) : json({ error: result }, result === "not_found" ? 404 : 409);
    }
    return json({ error: "not_found" }, 404);
  };
}

export function dashboardSecurityHeaders(response: Response): Response {
  return withSecurityHeaders(response);
}
