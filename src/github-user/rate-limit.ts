/** A classified GitHub quota failure.  The gateway uses this error to open a
 * host-scoped circuit breaker rather than allowing every repository worker to
 * retry the same request. */
export class GhRateLimitedError extends Error {
  readonly kind: "graphql_primary" | "rest_primary" | "secondary";
  readonly retryAtMs: number | undefined;

  constructor(
    kind: "graphql_primary" | "rest_primary" | "secondary",
    retryAtMs?: number,
    message = "GitHub rate limit exceeded",
  ) {
    super(message);
    this.name = "GhRateLimitedError";
    this.kind = kind;
    this.retryAtMs = retryAtMs;
  }
}

/** Matches a `retry after` token in gh CLI stderr or error text. This is text
 * parsing of what the provider wrote, never a header read: `src/github-user`
 * runs the `gh` CLI and never speaks HTTP itself, so the value is a bounded hint
 * rather than an authority. */
function retryAfterMs(text: string): number | undefined {
  const match = text.match(/retry[- ]after\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds >= 0 ? Date.now() + Math.ceil(seconds * 1_000) : undefined;
}

function parsedGraphQlErrors(value: unknown): readonly Record<string, unknown>[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const errors = (value as Record<string, unknown>).errors;
  if (!Array.isArray(errors)) return [];
  return errors.filter(
    (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object" && !Array.isArray(entry),
  );
}

/**
 * GitHub's own rate-limit wording. Each phrase has spaces, which no repository, owner or branch
 * name has, so an error that quotes such a name (`Could not resolve to a Repository with the name
 * 'acme/express-rate-limit'`) never matches.
 */
const RATE_LIMIT_TEXT = /api rate limit exceeded|rate limit exceeded|secondary rate limit|too many requests/i;

/** Classifies only the GitHub rate/abuse-limit shapes; ordinary API failures
 * deliberately remain ordinary errors so callers retain their existing
 * fail-closed behaviour. */
export function classifyGhError(error: unknown): GhRateLimitedError | undefined {
  if (error instanceof GhRateLimitedError) return error;
  const candidate = error as {
    readonly stderr?: unknown;
    readonly stdout?: unknown;
    readonly message?: unknown;
  } | null;
  const stderr = typeof candidate?.stderr === "string" ? candidate.stderr : "";
  const stdout = typeof candidate?.stdout === "string" ? candidate.stdout : "";
  const message =
    typeof candidate?.message === "string" ? candidate.message : error instanceof Error ? error.message : String(error);
  let payload: unknown;
  if (stdout.length > 0) {
    try {
      payload = JSON.parse(stdout);
    } catch {
      /* gh may return plain stderr */
    }
  }
  const errors = parsedGraphQlErrors(payload ?? error);
  const graphqlRate = errors.some(
    (entry) =>
      String(entry.type ?? "").toUpperCase() === "RATE_LIMITED" || RATE_LIMIT_TEXT.test(String(entry.message ?? "")),
  );
  if (graphqlRate || (/graphql/i.test(message) && RATE_LIMIT_TEXT.test(message))) {
    return new GhRateLimitedError("graphql_primary", retryAfterMs(stderr) ?? retryAfterMs(message), message);
  }
  const combined = `${stderr}\n${message}`;
  if (/secondary rate limit|abuse detection/i.test(combined)) {
    return new GhRateLimitedError("secondary", retryAfterMs(combined), message);
  }
  if (RATE_LIMIT_TEXT.test(combined)) {
    return new GhRateLimitedError("rest_primary", retryAfterMs(combined), message);
  }
  return undefined;
}

export function isTransientGhError(error: unknown): boolean {
  if (classifyGhError(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /(?:timeout|timed out|network|ECONN|EAI_|ENET|socket|temporar|503|502|504|service unavailable)/i.test(message);
}

/** Safety bound for a deadline the gateway inferred locally: a mis-parsed reset
 * epoch or a locally invented fallback must not pin the host-scoped gate for
 * days. The cap keeps the gate fail-closed: once it expires the next request
 * probes GitHub again and a still-limited host records a fresh block. A
 * deadline matched from the provider's own text is bounded by
 * MAX_PROVIDER_TEXT_BLOCK_MS instead. */
export const MAX_RATE_LIMIT_BLOCK_MS = 60 * 60_000;

/** Ceiling for a deadline matched from the provider's message or stderr text:
 * twelve hours is half a day of bounded fail-closed probing, so an absurd token
 * costs at most that before the gate reopens itself without a restart, while
 * still honoring the multi-hour deadlines GitHub really reports. */
export const MAX_PROVIDER_TEXT_BLOCK_MS = 12 * 60 * 60_000;

/** Where a rate-limit deadline came from. `provider_text` is a `retry[- ]after`
 * token matched in the provider's message or in gh CLI stderr text - Parang
 * issues no HTTP request of its own in `src/github-user`, so no header is ever
 * read and an error body echoed into stderr qualifies just the same, which is
 * why this source is only as trustworthy as that text. `inferred` covers a
 * reset epoch read from `gh api rate_limit` and the locally invented fallback. */
export type RateLimitDeadlineSource = "provider_text" | "inferred";

/** Runtime marker owned by this module, so a `RateLimitDeadline` cannot be spelled
 * as an object literal anywhere else. */
const rateLimitDeadlineProvenance: unique symbol = Symbol("parang.rateLimitDeadlineProvenance");

/** A block deadline and its provenance as one indivisible value. Only
 * `rateLimitDeadline()` can produce one, so no call site can pair a trusted
 * source with an inferred epoch and silently lift the one-hour cap. */
export type RateLimitDeadline = {
  readonly untilMs: number | undefined;
  readonly source: RateLimitDeadlineSource;
  readonly [rateLimitDeadlineProvenance]: true;
};

/** The one place that derives a deadline and its provenance together: a value
 * matched from the provider's text wins, otherwise `resetEpochMs` from
 * `gh api rate_limit` (or nothing) is used and stays inside the inferred cap. */
export function rateLimitDeadline(failure: GhRateLimitedError, resetEpochMs?: number): RateLimitDeadline {
  return failure.retryAtMs === undefined
    ? { source: "inferred", untilMs: resetEpochMs, [rateLimitDeadlineProvenance]: true }
    : { source: "provider_text", untilMs: failure.retryAtMs, [rateLimitDeadlineProvenance]: true };
}

export class RateLimitGate {
  private blockedUntilValue: number | undefined;
  private blockedKind: GhRateLimitedError["kind"] = "rest_primary";
  private consecutiveFailures = 0;
  private blockGeneration = 0;

  assertOpen(nowMs = Date.now()): void {
    if (this.blockedUntilValue !== undefined && nowMs < this.blockedUntilValue) {
      throw new GhRateLimitedError(this.blockedKind, this.blockedUntilValue, "GitHub rate-limit gate is open");
    }
    if (this.blockedUntilValue !== undefined && nowMs >= this.blockedUntilValue) this.blockedUntilValue = undefined;
  }

  generation(): number {
    return this.blockGeneration;
  }

  recordSuccess(admissionGeneration: number): void {
    if (admissionGeneration !== this.blockGeneration) return;
    this.consecutiveFailures = 0;
    this.blockedUntilValue = undefined;
  }

  /** `deadline` carries its own provenance, and `nowMs` is last so callers can
   * omit the clock. A text-matched deadline is bounded by
   * MAX_PROVIDER_TEXT_BLOCK_MS and everything else by MAX_RATE_LIMIT_BLOCK_MS. */
  recordBlocked(kind: GhRateLimitedError["kind"], deadline?: RateLimitDeadline, nowMs = Date.now()): number {
    this.blockGeneration += 1;
    this.consecutiveFailures += 1;
    const exponential = Math.min(30_000 * 2 ** Math.max(0, this.consecutiveFailures - 1), 15 * 60_000);
    const jitter = Math.min(15 * 60_000, exponential * (0.9 + Math.random() * 0.2));
    const fallback = nowMs + Math.ceil(jitter);
    const requestedUntil = deadline?.untilMs !== undefined && deadline.untilMs > nowMs ? deadline.untilMs : fallback;
    const ceiling = deadline?.source === "provider_text" ? MAX_PROVIDER_TEXT_BLOCK_MS : MAX_RATE_LIMIT_BLOCK_MS;
    const boundedUntil = Math.min(requestedUntil, nowMs + ceiling);
    if (this.blockedUntilValue === undefined || boundedUntil >= this.blockedUntilValue) {
      this.blockedUntilValue = boundedUntil;
      this.blockedKind = kind;
    }
    return this.blockedUntilValue;
  }

  blockedUntil(): number | undefined {
    return this.blockedUntilValue;
  }
  isBlocked(nowMs = Date.now()): boolean {
    return this.blockedUntilValue !== undefined && nowMs < this.blockedUntilValue;
  }
}
