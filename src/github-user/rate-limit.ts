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
      String(entry.type ?? "").toUpperCase() === "RATE_LIMITED" ||
      /rate limit|rate-limit|too many requests/i.test(String(entry.message ?? "")),
  );
  if (graphqlRate || (/graphql/i.test(message) && /rate limit|rate-limit|too many requests/i.test(message))) {
    return new GhRateLimitedError("graphql_primary", retryAfterMs(stderr) ?? retryAfterMs(message), message);
  }
  const combined = `${stderr}\n${message}`;
  if (/secondary rate limit|abuse detection|abuse-rate-limit/i.test(combined)) {
    return new GhRateLimitedError("secondary", retryAfterMs(combined), message);
  }
  if (/api rate limit exceeded|rate limit exceeded|rate-limit exceeded|too many requests/i.test(combined)) {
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
 * probes GitHub again and a still-limited host records a fresh block. An
 * explicit Retry-After is GitHub's own deadline and is never capped. */
export const MAX_RATE_LIMIT_BLOCK_MS = 60 * 60_000;

/** Provenance of a rate-limit deadline. `retry_after` is a deadline GitHub
 * stated itself and is recorded verbatim. `inferred` covers a reset epoch read
 * from `gh api rate_limit` and the locally invented fallback, and stays inside
 * MAX_RATE_LIMIT_BLOCK_MS. `inferred` is the default because it is the bounded
 * case. */
export type RateLimitDeadlineSource = "retry_after" | "inferred";

/** A classified failure's `retryAtMs` is populated only from an explicit,
 * parseable Retry-After, so its presence is the provenance signal. */
export function rateLimitDeadlineSource(failure: GhRateLimitedError): RateLimitDeadlineSource {
  return failure.retryAtMs === undefined ? "inferred" : "retry_after";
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

  /** `deadlineSource` describes `retryAtMs` and sits next to it; `nowMs` is last
   * so callers can omit the clock. Only an explicit Retry-After is trusted
   * verbatim, and this is the one place that decides that. */
  recordBlocked(
    kind: GhRateLimitedError["kind"],
    retryAtMs?: number,
    deadlineSource: RateLimitDeadlineSource = "inferred",
    nowMs = Date.now(),
  ): number {
    this.blockGeneration += 1;
    this.consecutiveFailures += 1;
    const exponential = Math.min(30_000 * 2 ** Math.max(0, this.consecutiveFailures - 1), 15 * 60_000);
    const jitter = Math.min(15 * 60_000, exponential * (0.9 + Math.random() * 0.2));
    const fallback = nowMs + Math.ceil(jitter);
    const requestedUntil = retryAtMs !== undefined && retryAtMs > nowMs ? retryAtMs : fallback;
    const boundedUntil =
      deadlineSource === "retry_after" ? requestedUntil : Math.min(requestedUntil, nowMs + MAX_RATE_LIMIT_BLOCK_MS);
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
  consecutiveFailureCount(): number {
    return this.consecutiveFailures;
  }
}
