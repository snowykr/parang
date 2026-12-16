import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { isValidRepositoryId } from "../config/load.js";
import { isGitHubRepositoryName, isGitHubRepositoryOwner } from "../github-user/types.js";
import { publicCheckoutPolicyBlockedRunSql } from "./checkout-policy-projection.js";
import type { DashboardReviewExecution } from "./repository-types.js";

/**
 * Dashboard Reviews history: query-bound keyset pages over `review_runs.started_at`
 * and exact-row polls of a displayed page.
 *
 * A fresh query fixes a server UTC anchor and an insertion high-water mark, then
 * counts the matching window once. Navigation stays inside that fixed window and
 * refuses, rather than skipping rows, when its membership changed. A poll never
 * reads the window: it re-projects only the displayed (job, attempt) keys.
 */

export const DASHBOARD_HISTORY_PERIODS = ["1h", "1d", "7d", "1mo", "1y"] as const;
export type DashboardHistoryPeriod = (typeof DASHBOARD_HISTORY_PERIODS)[number];
export const DASHBOARD_HISTORY_PAGE_SIZES = [50, 100, 200] as const;
export type DashboardHistoryPageSize = (typeof DASHBOARD_HISTORY_PAGE_SIZES)[number];
export const DASHBOARD_HISTORY_ORDERS = ["newest", "oldest"] as const;
export type DashboardHistoryOrder = (typeof DASHBOARD_HISTORY_ORDERS)[number];
export type DashboardHistoryState = DashboardReviewExecution["state"];
/** Public execution states, including the projected checkout-policy BLOCKED state. */
export const DASHBOARD_HISTORY_STATES: readonly DashboardHistoryState[] = [
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "BLOCKED",
];
/** Reserved environment filter value for attempts without a recorded environment. */
export const DASHBOARD_HISTORY_UNKNOWN_ENVIRONMENT = "unknown";
export const DASHBOARD_HISTORY_MAX_REPOSITORIES = 100;
export const DASHBOARD_HISTORY_MAX_ENVIRONMENTS = 100;
/** Total bytes of every repository and environment filter value in one query. */
export const DASHBOARD_HISTORY_MAX_FILTER_BYTES = 8_192;
/** Per-dimension cap on returned filter choices; `choices.truncated` reports a cut. */
export const DASHBOARD_HISTORY_MAX_CHOICES = 200;
/** A page handle unused for this long expires; polling a displayed page keeps it alive. */
export const DASHBOARD_HISTORY_PAGE_IDLE_MS = 10 * 60_000;
/** Live page handles kept per process; the least recently used is evicted first. */
export const DASHBOARD_HISTORY_MAX_PAGES = 256;

export interface DashboardHistoryQuery {
  readonly period: DashboardHistoryPeriod;
  readonly pageSize: DashboardHistoryPageSize;
  readonly order: DashboardHistoryOrder;
  /** Distinct and sorted; matched with OR. Empty matches every repository. */
  readonly repositoryIds: readonly string[];
  /** Distinct, in `DASHBOARD_HISTORY_STATES` order; matched with OR. Empty matches every state. */
  readonly states: readonly DashboardHistoryState[];
  /** Distinct and sorted; matched with OR together with `unknownEnvironment`. */
  readonly environmentIds: readonly string[];
  /** Also match attempts without a recorded environment. With no environment IDs, matches only those. */
  readonly unknownEnvironment: boolean;
}

export const DEFAULT_DASHBOARD_HISTORY_QUERY: DashboardHistoryQuery = Object.freeze({
  period: "7d",
  pageSize: 50,
  order: "newest",
  repositoryIds: Object.freeze([]) as readonly string[],
  states: Object.freeze([]) as readonly DashboardHistoryState[],
  environmentIds: Object.freeze([]) as readonly string[],
  unknownEnvironment: false,
});

export type DashboardHistoryRequest =
  /** Page one of a new window anchored at server UTC now; omitted query fields take their defaults. */
  | { readonly kind: "fresh"; readonly query: Partial<DashboardHistoryQuery> }
  /** The adjacent page inside the window fixed by `pageToken`. */
  | { readonly kind: "navigate"; readonly pageToken: string; readonly direction: "next" | "previous" }
  /** Current projection of exactly the rows displayed by `pageToken`. */
  | { readonly kind: "poll"; readonly pageToken: string };

export interface DashboardHistoryRange {
  readonly period: DashboardHistoryPeriod;
  /** Inclusive lower bound of `started_at`, UTC with milliseconds. */
  readonly cutoff: string;
  /** Inclusive upper bound of `started_at`: server UTC now at the fresh query. */
  readonly anchor: string;
}

export interface DashboardHistoryRepositoryChoice {
  readonly repositoryId: string;
  readonly repositoryLabel?: string;
  readonly count: number;
}
export interface DashboardHistoryEnvironmentChoice {
  /** Absent for attempts without a recorded environment (filter value `unknown`). */
  readonly environmentId?: string;
  readonly environmentLabel?: string;
  readonly count: number;
}
export interface DashboardHistoryStateChoice {
  readonly state: DashboardHistoryState;
  readonly count: number;
}
/** Every value present in the fixed time window, independent of the other filters. */
export interface DashboardHistoryChoices {
  readonly repositories: readonly DashboardHistoryRepositoryChoice[];
  readonly environments: readonly DashboardHistoryEnvironmentChoice[];
  readonly states: readonly DashboardHistoryStateChoice[];
  /** A dimension had more than `DASHBOARD_HISTORY_MAX_CHOICES` values. */
  readonly truncated: boolean;
}

export interface DashboardHistoryPage {
  readonly kind: "page";
  /** Opaque handle for navigate and poll requests on this page. */
  readonly pageToken: string;
  readonly query: DashboardHistoryQuery;
  readonly range: DashboardHistoryRange;
  /** Matches in the fixed window, counted once by the fresh query. */
  readonly total: number;
  /** Zero-based rank of `rows[0]`; display `offset + 1`–`offset + rows.length` of `total`. */
  readonly offset: number;
  readonly rows: readonly DashboardReviewExecution[];
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
  readonly choices: DashboardHistoryChoices;
  readonly observedAt: string;
}

export type DashboardHistoryPollRow =
  /** Still matches the page's filters; Stop is offered only from `current` rows that are `cancellable`. */
  | { readonly status: "current"; readonly execution: DashboardReviewExecution }
  /** No longer matches the page's filters (for example its state changed); display read-only. */
  | { readonly status: "outside_query"; readonly execution: DashboardReviewExecution }
  /** The attempt no longer exists. */
  | { readonly status: "missing"; readonly jobId: string; readonly attempt: number };

export interface DashboardHistoryPoll {
  readonly kind: "poll";
  readonly pageToken: string;
  /** Exactly the displayed rows, in displayed order. */
  readonly rows: readonly DashboardHistoryPollRow[];
  /** Attempts inserted after the fresh query match its filters; offer a fresh query. */
  readonly newResults: boolean;
  readonly observedAt: string;
}

export type DashboardHistoryErrorCode =
  /** Malformed, mixed-mode, out-of-range or out-of-bounds request: HTTP 400. */
  | "invalid_request"
  /** Unknown, evicted or idle-expired page token (including after a restart): HTTP 409. */
  | "page_expired"
  /** The fixed window's membership changed since the fresh query: HTTP 409; start a fresh query. */
  | "results_changed";

export class DashboardHistoryError extends Error {
  constructor(
    readonly code: DashboardHistoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DashboardHistoryError";
  }
}

export interface DashboardExecutionKey {
  readonly jobId: string;
  readonly attempt: number;
}

/** Display-only `owner/name` from the repository row, preserving casing; undefined when either part is invalid. */
export function dashboardRepositoryLabel(owner: string, name: string): string | undefined {
  return isGitHubRepositoryOwner(owner) && isGitHubRepositoryName(name) ? `${owner}/${name}` : undefined;
}

function invalid(message: string): never {
  throw new DashboardHistoryError("invalid_request", message);
}

const environmentIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const pageTokenPattern = /^[A-Za-z0-9_-]{24}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown, name: string, maximum: number): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximum || value.some((item) => typeof item !== "string"))
    return invalid(`${name} must be at most ${maximum} strings`);
  return value as readonly string[];
}

/** Validates and normalizes a typed history query; omitted fields take their defaults. */
export function dashboardHistoryQuery(input: unknown): DashboardHistoryQuery {
  if (!isRecord(input)) return invalid("history query must be an object");
  const known = ["period", "pageSize", "order", "repositoryIds", "states", "environmentIds", "unknownEnvironment"];
  if (Object.keys(input).some((key) => !known.includes(key))) invalid("history query has unknown fields");
  const period = input.period ?? DEFAULT_DASHBOARD_HISTORY_QUERY.period;
  if (!(DASHBOARD_HISTORY_PERIODS as readonly unknown[]).includes(period)) invalid("invalid history period");
  const pageSize = input.pageSize ?? DEFAULT_DASHBOARD_HISTORY_QUERY.pageSize;
  if (!(DASHBOARD_HISTORY_PAGE_SIZES as readonly unknown[]).includes(pageSize)) invalid("invalid history page size");
  const order = input.order ?? DEFAULT_DASHBOARD_HISTORY_QUERY.order;
  if (!(DASHBOARD_HISTORY_ORDERS as readonly unknown[]).includes(order)) invalid("invalid history order");
  const unknownEnvironment = input.unknownEnvironment ?? false;
  if (typeof unknownEnvironment !== "boolean") invalid("invalid unknown environment flag");
  const repositoryIds = stringList(input.repositoryIds, "repository filter", DASHBOARD_HISTORY_MAX_REPOSITORIES);
  if (repositoryIds.some((id) => !isValidRepositoryId(id))) invalid("invalid repository filter");
  const environmentIds = stringList(input.environmentIds, "environment filter", DASHBOARD_HISTORY_MAX_ENVIRONMENTS);
  if (environmentIds.some((id) => id === DASHBOARD_HISTORY_UNKNOWN_ENVIRONMENT || !environmentIdPattern.test(id)))
    invalid("invalid environment filter");
  const filterBytes = [...repositoryIds, ...environmentIds].reduce((sum, id) => sum + Buffer.byteLength(id), 0);
  if (filterBytes > DASHBOARD_HISTORY_MAX_FILTER_BYTES) invalid("history filters are too large");
  const states = stringList(input.states, "state filter", DASHBOARD_HISTORY_STATES.length * 4);
  if (states.some((state) => !(DASHBOARD_HISTORY_STATES as readonly string[]).includes(state)))
    invalid("invalid state filter");
  return {
    period: period as DashboardHistoryPeriod,
    pageSize: pageSize as DashboardHistoryPageSize,
    order: order as DashboardHistoryOrder,
    repositoryIds: [...new Set(repositoryIds)].sort(),
    states: DASHBOARD_HISTORY_STATES.filter((state) => states.includes(state)),
    environmentIds: [...new Set(environmentIds)].sort(),
    unknownEnvironment: unknownEnvironment as boolean,
  };
}

const FRESH_PARAMETERS = [
  "period",
  "pageSize",
  "order",
  "repositoryId",
  "state",
  "environmentId",
  "unknownEnvironment",
];
const SCALAR_PARAMETERS = [
  "period",
  "pageSize",
  "order",
  "state",
  "environmentId",
  "unknownEnvironment",
  "pageToken",
  "direction",
];

/**
 * Parses the dashboard GET parameters. Exactly one mode:
 * - poll: `pageToken` alone;
 * - navigate: `pageToken` and `direction=next|previous` alone;
 * - fresh: optional `period`, `pageSize`, `order`, repeated `repositoryId`, one
 *   `state`, and either one `environmentId` or `unknownEnvironment=true`.
 * Unknown, repeated scalar or mixed-mode parameters are invalid.
 */
export function parseDashboardHistoryParams(params: URLSearchParams): DashboardHistoryRequest {
  const keys = [...new Set(params.keys())];
  for (const key of SCALAR_PARAMETERS) if (params.getAll(key).length > 1) invalid(`repeated history parameter ${key}`);
  if (params.has("pageToken") || params.has("direction")) {
    if (!params.has("pageToken")) invalid("navigation requires a page token");
    const token = pageToken(params.get("pageToken"));
    if (!params.has("direction")) {
      if (keys.length !== 1) invalid("poll requests take only a page token");
      return { kind: "poll", pageToken: token };
    }
    if (keys.length !== 2) invalid("navigation takes only a page token and a direction");
    const direction = params.get("direction");
    if (direction !== "next" && direction !== "previous") return invalid("invalid navigation direction");
    return { kind: "navigate", pageToken: token, direction };
  }
  if (keys.some((key) => !FRESH_PARAMETERS.includes(key))) invalid("unknown history parameter");
  const pageSize = params.get("pageSize");
  if (pageSize !== null && !/^[1-9][0-9]{0,2}$/.test(pageSize)) invalid("invalid history page size");
  const unknownEnvironment = params.get("unknownEnvironment");
  if (unknownEnvironment !== null && unknownEnvironment !== "true") invalid("invalid unknown environment flag");
  const environmentId = params.get("environmentId");
  if (environmentId !== null && unknownEnvironment !== null)
    invalid("choose either one environment or the unknown environment");
  const state = params.get("state");
  return {
    kind: "fresh",
    query: dashboardHistoryQuery({
      ...(params.has("period") ? { period: params.get("period") } : {}),
      ...(pageSize === null ? {} : { pageSize: Number(pageSize) }),
      ...(params.has("order") ? { order: params.get("order") } : {}),
      repositoryIds: params.getAll("repositoryId"),
      states: state === null ? [] : [state],
      environmentIds: environmentId === null ? [] : [environmentId],
      unknownEnvironment: unknownEnvironment !== null,
    }),
  };
}

function pageToken(value: unknown): string {
  return typeof value === "string" && pageTokenPattern.test(value) ? value : invalid("invalid page token");
}

/**
 * Inclusive lower bound for a period ending at `anchor`. Hours and days are elapsed
 * UTC time; a month or year moves the UTC calendar date back, clamping the day to
 * the target month's last day and keeping the time of day.
 */
export function dashboardHistoryCutoff(period: DashboardHistoryPeriod, anchor: Date): Date {
  const hour = 3_600_000;
  if (period === "1h") return new Date(anchor.getTime() - hour);
  if (period === "1d") return new Date(anchor.getTime() - 24 * hour);
  if (period === "7d") return new Date(anchor.getTime() - 7 * 24 * hour);
  const months = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() - (period === "1mo" ? 1 : 12);
  const year = Math.floor(months / 12);
  const month = months - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cutoff = new Date(0);
  cutoff.setUTCFullYear(year, month, Math.min(anchor.getUTCDate(), lastDay));
  cutoff.setUTCHours(anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds(), anchor.getUTCMilliseconds());
  return cutoff;
}

interface PageKey extends DashboardExecutionKey {
  /** `started_at` normalized to `YYYY-MM-DDTHH:MM:SS.SSSZ`, the window's sort key. */
  readonly startedKey: string;
}

interface PageHandle {
  readonly query: DashboardHistoryQuery;
  readonly range: DashboardHistoryRange;
  readonly highWater: number;
  readonly fingerprint: string;
  readonly total: number;
  readonly offset: number;
  readonly keys: readonly PageKey[];
  readonly pending: readonly number[];
  lastUsedAt: number;
}

interface WindowGroupRow {
  repository_id: string;
  owner: string;
  name: string;
  environment_id: string | null;
  environment_label: string | null;
  state: DashboardHistoryState;
  count: number;
}

/**
 * Every run in the fixed window with its public state and normalized start. The
 * start is normalized so stored timestamps with and without milliseconds or with
 * offsets order and compare correctly; an unparseable start is NULL and therefore
 * outside every window. Runs inserted after the fresh query (rowid above the
 * high-water mark) are excluded.
 */
const windowSql = (rowidPredicate: string): string => `SELECT runs.rowid AS run_rowid, runs.job_id, runs.attempt,
    runs.environment_id, jobs.repository_id, repositories.owner, repositories.name,
    CASE WHEN ${publicCheckoutPolicyBlockedRunSql("runs")} THEN 'BLOCKED' ELSE runs.state END AS public_state,
    strftime('%Y-%m-%dT%H:%M:%fZ', runs.started_at) AS started_key
  FROM review_runs AS runs
  JOIN review_jobs AS jobs ON jobs.id = runs.job_id
  JOIN repositories ON repositories.id = jobs.repository_id
  WHERE ${rowidPredicate}`;

/** Query filters over the window alias `w`, applied before ordering and limits. */
function filterSql(query: DashboardHistoryQuery): { readonly sql: string; readonly params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (query.repositoryIds.length > 0) {
    clauses.push("w.repository_id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(query.repositoryIds));
  }
  if (query.states.length > 0) {
    clauses.push("w.public_state IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(query.states));
  }
  if (query.environmentIds.length > 0 || query.unknownEnvironment) {
    const environment: string[] = [];
    if (query.environmentIds.length > 0) {
      environment.push("w.environment_id IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify(query.environmentIds));
    }
    if (query.unknownEnvironment) environment.push("w.environment_id IS NULL");
    clauses.push(`(${environment.join(" OR ")})`);
  }
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(""), params };
}

function matchesQuery(
  query: DashboardHistoryQuery,
  repositoryId: string,
  environmentId: string | null | undefined,
  state: DashboardHistoryState,
): boolean {
  return (
    (query.repositoryIds.length === 0 || query.repositoryIds.includes(repositoryId)) &&
    (query.states.length === 0 || query.states.includes(state)) &&
    ((query.environmentIds.length === 0 && !query.unknownEnvironment) ||
      (environmentId == null ? query.unknownEnvironment : query.environmentIds.includes(environmentId)))
  );
}

function capped<T>(values: readonly T[], visible: (value: T) => boolean): readonly T[] {
  if (values.length <= DASHBOARD_HISTORY_MAX_CHOICES) return values;
  return [...values.filter(visible), ...values.filter((value) => !visible(value))].slice(
    0,
    DASHBOARD_HISTORY_MAX_CHOICES,
  );
}

// Monitor attempts that may enter a terminal-state query without a new insert.
const MAX_PENDING_PROBES = 1024;

export class DashboardExecutionHistory {
  private readonly pages = new Map<string, PageHandle>();

  /**
   * @param project the public execution projection of exact keys, in key order,
   * omitting keys without a run; called inside this reader's read snapshot.
   */
  constructor(
    private readonly sqlite: Database,
    private readonly project: (keys: readonly DashboardExecutionKey[]) => readonly DashboardReviewExecution[],
  ) {}

  read(request: DashboardHistoryRequest): DashboardHistoryPage | DashboardHistoryPoll {
    if (!isRecord(request)) return invalid("history request must be an object");
    const read = (): DashboardHistoryPage | DashboardHistoryPoll => {
      if (request.kind === "fresh") return this.fresh(dashboardHistoryQuery(request.query));
      if (request.kind === "navigate") {
        if (request.direction !== "next" && request.direction !== "previous")
          return invalid("invalid navigation direction");
        return this.navigate(this.handle(pageToken(request.pageToken)), request.direction);
      }
      if (request.kind === "poll") {
        const token = pageToken(request.pageToken);
        return this.poll(token, this.handle(token));
      }
      return invalid("unknown history request kind");
    };
    // One read snapshot per request, without taking the WAL writer lock.
    return this.sqlite.inTransaction ? read() : this.sqlite.transaction(read).deferred();
  }

  private fresh(query: DashboardHistoryQuery): DashboardHistoryPage {
    const anchorTime = new Date();
    const range: DashboardHistoryRange = {
      period: query.period,
      cutoff: dashboardHistoryCutoff(query.period, anchorTime).toISOString(),
      anchor: anchorTime.toISOString(),
    };
    const highWater =
      this.sqlite
        .query<{ high_water: number }, []>("SELECT coalesce(max(rowid), 0) AS high_water FROM review_runs")
        .get()?.high_water ?? 0;
    const groups = this.windowGroups(range, highWater);
    const { total, fingerprint } = this.membership(query, range, highWater);
    const keys = this.keys(query, range, highWater, undefined);
    return this.page(
      {
        query,
        range,
        highWater,
        fingerprint,
        total,
        offset: 0,
        keys,
        pending: this.pendingAttempts(query, range, highWater),
        lastUsedAt: Date.now(),
      },
      groups,
    );
  }

  private navigate(handle: PageHandle, direction: "next" | "previous"): DashboardHistoryPage {
    const boundary = direction === "next" ? handle.keys.at(-1) : handle.keys[0];
    if (
      boundary === undefined ||
      (direction === "next" ? handle.offset + handle.keys.length >= handle.total : handle.offset === 0)
    )
      return invalid(`no ${direction} history page`);
    const groups = this.windowGroups(handle.range, handle.highWater);
    const { fingerprint } = this.membership(handle.query, handle.range, handle.highWater);
    if (fingerprint !== handle.fingerprint)
      throw new DashboardHistoryError("results_changed", "history results changed; start a fresh query");
    const keys = this.keys(handle.query, handle.range, handle.highWater, { boundary, direction });
    const offset = direction === "next" ? handle.offset + handle.keys.length : handle.offset - keys.length;
    if (keys.length === 0 || offset < 0)
      throw new DashboardHistoryError("results_changed", "history results changed; start a fresh query");
    return this.page({ ...handle, offset, keys, lastUsedAt: Date.now() }, groups);
  }

  private pendingAttempts(
    query: DashboardHistoryQuery,
    range: DashboardHistoryRange,
    highWater: number,
  ): readonly number[] {
    if (!query.states.length || query.states.every((state) => state === "RUNNING")) return [];
    const filters = filterSql({ ...query, states: [] });
    // A review POST can still settle after lease recovery or cancellation. Track
    // its exact attempt, even if a successor has already reused the job ID.
    const pending = `runs.rowid <= ? AND (runs.state = 'RUNNING' OR (
      runs.state IN ('FAILED','CANCELLED') AND EXISTS (
        SELECT 1 FROM action_reservations a JOIN review_publication_intents p ON p.id=a.publication_intent_id
        WHERE a.owner_job_id=runs.job_id AND a.owner_job_epoch=runs.evidence_epoch AND a.owner_claim_token=runs.id
        AND p.channel='review' AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING'))))`;
    return this.sqlite
      .query<{ run_rowid: number }, (string | number)[]>(`SELECT w.run_rowid FROM (${windowSql(pending)}) w
      WHERE w.started_key BETWEEN ? AND ?${filters.sql}
        AND w.public_state NOT IN (SELECT value FROM json_each(?)) LIMIT ?`)
      .all(
        highWater,
        range.cutoff,
        range.anchor,
        ...filters.params,
        JSON.stringify(query.states),
        MAX_PENDING_PROBES + 1,
      )
      .map((row) => row.run_rowid);
  }

  private poll(token: string, handle: PageHandle): DashboardHistoryPoll {
    const executions = new Map(
      this.project(handle.keys).map((execution) => [JSON.stringify([execution.jobId, execution.attempt]), execution]),
    );
    const rows = handle.keys.map((key): DashboardHistoryPollRow => {
      const execution = executions.get(JSON.stringify([key.jobId, key.attempt]));
      if (execution === undefined) return { status: "missing", jobId: key.jobId, attempt: key.attempt };
      return matchesQuery(handle.query, execution.repositoryId, execution.environmentId, execution.state)
        ? { status: "current", execution }
        : { status: "outside_query", execution };
    });
    const filters = filterSql(handle.query);
    // Probe by primary key only. If the active set exceeded the bound, signal
    // that a fresh read is needed rather than silently reporting no change.
    const entered =
      handle.pending.length > MAX_PENDING_PROBES ||
      (handle.pending.length > 0 &&
        this.sqlite
          .query<{ found: number }, string[]>(`SELECT EXISTS (
        SELECT 1 FROM (${windowSql("runs.rowid IN (SELECT value FROM json_each(?))")}) w
        WHERE 1=1${filters.sql}) AS found`)
          .get(JSON.stringify(handle.pending), ...filters.params)?.found === 1);
    const newResults =
      entered ||
      this.sqlite
        .query<{ found: number }, (string | number)[]>(`SELECT EXISTS (
          SELECT 1 FROM (${windowSql("runs.rowid > ?")}) AS w
          WHERE w.started_key >= ?${filters.sql}) AS found`)
        .get(handle.highWater, handle.range.cutoff, ...filters.params)?.found === 1;
    return { kind: "poll", pageToken: token, rows, newResults, observedAt: new Date().toISOString() };
  }

  /** One aggregate scan of the fixed window, grouped by every filter dimension. */
  private windowGroups(range: DashboardHistoryRange, highWater: number): readonly WindowGroupRow[] {
    return this.sqlite
      .query<WindowGroupRow, [number, string, string]>(`SELECT w.repository_id, min(w.owner) AS owner,
          min(w.name) AS name, w.environment_id, min(environments.label) AS environment_label,
          w.public_state AS state, count(*) AS count
        FROM (${windowSql("runs.rowid <= ?")}) AS w
        LEFT JOIN compute_environments AS environments ON environments.id = w.environment_id
        WHERE w.started_key >= ? AND w.started_key <= ?
        GROUP BY w.repository_id, w.environment_id, w.public_state`)
      .all(highWater, range.cutoff, range.anchor);
  }

  /** Hash exact ordering keys in canonical rowid order. Stream bounded blocks
   * only on fresh reads and navigation, never on a displayed-page poll. */
  private membership(query: DashboardHistoryQuery, range: DashboardHistoryRange, highWater: number) {
    const filters = filterSql(query);
    const digest = createHash("sha256");
    let total = 0;
    const blocks = this.sqlite.query<{ items: string; size: number }, (string | number)[]>(`SELECT count(*) AS size,
      json_group_array(json_array(w.run_rowid,w.started_key,w.job_id,w.attempt) ORDER BY w.run_rowid) AS items
      FROM (${windowSql("runs.rowid <= ?")}) AS w
      WHERE w.started_key BETWEEN ? AND ?${filters.sql}
      GROUP BY (w.run_rowid >> 9) ORDER BY (w.run_rowid >> 9)`);
    for (const block of blocks.iterate(highWater, range.cutoff, range.anchor, ...filters.params)) {
      digest.update(block.items);
      total += block.size;
    }
    return { total, fingerprint: digest.digest("hex") };
  }

  private choices(
    groups: readonly WindowGroupRow[],
    rows: readonly DashboardReviewExecution[],
  ): DashboardHistoryChoices {
    const visibleRepositories = new Set(rows.map((row) => row.repositoryId));
    const visibleEnvironments = new Set(rows.map((row) => row.environmentId));
    const repositories = new Map<string, { repositoryLabel?: string; count: number }>();
    const environments = new Map<string | null, { environmentLabel?: string; count: number }>();
    const states = new Map<DashboardHistoryState, number>();
    for (const group of groups) {
      const repository = repositories.get(group.repository_id);
      if (repository === undefined) {
        const repositoryLabel = dashboardRepositoryLabel(group.owner, group.name);
        repositories.set(group.repository_id, {
          ...(repositoryLabel === undefined ? {} : { repositoryLabel }),
          count: group.count,
        });
      } else repository.count += group.count;
      const environment = environments.get(group.environment_id);
      if (environment === undefined)
        environments.set(group.environment_id, {
          ...(group.environment_label === null ? {} : { environmentLabel: group.environment_label }),
          count: group.count,
        });
      else environment.count += group.count;
      states.set(group.state, (states.get(group.state) ?? 0) + group.count);
    }
    const repositoryChoices = [...repositories]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([repositoryId, choice]) => ({ repositoryId, ...choice }));
    const environmentChoices = [...environments]
      .sort(([a], [b]) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1))
      .map(([environmentId, choice]) => (environmentId === null ? choice : { environmentId, ...choice }));
    return {
      repositories: capped(repositoryChoices, (choice) => visibleRepositories.has(choice.repositoryId)),
      environments: capped(environmentChoices, (choice) =>
        visibleEnvironments.has("environmentId" in choice ? choice.environmentId : undefined),
      ),
      states: DASHBOARD_HISTORY_STATES.filter((state) => states.has(state)).map((state) => ({
        state,
        count: states.get(state)!,
      })),
      truncated:
        repositoryChoices.length > DASHBOARD_HISTORY_MAX_CHOICES ||
        environmentChoices.length > DASHBOARD_HISTORY_MAX_CHOICES,
    };
  }

  /**
   * One page of keys in global order: start (newest or oldest first), then job ID
   * and attempt ascending. Navigation compares against the boundary row's whole
   * key, and a previous page reads backwards and restores display order.
   */
  private keys(
    query: DashboardHistoryQuery,
    range: DashboardHistoryRange,
    highWater: number,
    from: { readonly boundary: PageKey; readonly direction: "next" | "previous" } | undefined,
  ): readonly PageKey[] {
    const filters = filterSql(query);
    const forward = from?.direction !== "previous";
    const newest = query.order === "newest";
    const startOrder = newest === forward ? "DESC" : "ASC";
    const tieOrder = forward ? "ASC" : "DESC";
    const startBeyond = newest === forward ? "<" : ">";
    const tieBeyond = forward ? ">" : "<";
    const keyset =
      from === undefined
        ? ""
        : ` AND (w.started_key ${startBeyond} ? OR (w.started_key = ? AND (w.job_id ${tieBeyond} ?
            OR (w.job_id = ? AND w.attempt ${tieBeyond} ?))))`;
    const keysetParams =
      from === undefined
        ? []
        : [
            from.boundary.startedKey,
            from.boundary.startedKey,
            from.boundary.jobId,
            from.boundary.jobId,
            from.boundary.attempt,
          ];
    const rows = this.sqlite
      .query<{ job_id: string; attempt: number; started_key: string }, (string | number)[]>(`SELECT w.job_id,
          w.attempt, w.started_key
        FROM (${windowSql("runs.rowid <= ?")}) AS w
        WHERE w.started_key >= ? AND w.started_key <= ?${filters.sql}${keyset}
        ORDER BY w.started_key ${startOrder}, w.job_id ${tieOrder}, w.attempt ${tieOrder}
        LIMIT ?`)
      .all(highWater, range.cutoff, range.anchor, ...filters.params, ...keysetParams, query.pageSize);
    const keys = rows.map((row) => ({ jobId: row.job_id, attempt: row.attempt, startedKey: row.started_key }));
    return forward ? keys : keys.reverse();
  }

  private page(handle: PageHandle, groups: readonly WindowGroupRow[]): DashboardHistoryPage {
    const rows = this.project(handle.keys);
    if (rows.length !== handle.keys.length)
      throw new DashboardHistoryError("results_changed", "history results changed; start a fresh query");
    const token = this.store(handle);
    return {
      kind: "page",
      pageToken: token,
      query: handle.query,
      range: handle.range,
      total: handle.total,
      offset: handle.offset,
      rows,
      hasPrevious: handle.offset > 0,
      hasNext: handle.offset + rows.length < handle.total,
      choices: this.choices(groups, rows),
      observedAt: new Date().toISOString(),
    };
  }

  private store(handle: PageHandle): string {
    this.evictExpired();
    while (this.pages.size >= DASHBOARD_HISTORY_MAX_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest === undefined) break;
      this.pages.delete(oldest);
    }
    const token = randomBytes(18).toString("base64url");
    this.pages.set(token, handle);
    return token;
  }

  private handle(token: string): PageHandle {
    this.evictExpired();
    const handle = this.pages.get(token);
    if (handle === undefined)
      throw new DashboardHistoryError("page_expired", "history page expired; start a fresh query");
    // Map order is least recently used first.
    this.pages.delete(token);
    handle.lastUsedAt = Date.now();
    this.pages.set(token, handle);
    return handle;
  }

  private evictExpired(): void {
    const expiredBefore = Date.now() - DASHBOARD_HISTORY_PAGE_IDLE_MS;
    for (const [token, handle] of this.pages) if (handle.lastUsedAt <= expiredBefore) this.pages.delete(token);
  }
}
