import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GjcPresetError } from "../config/gjc-preset.js";
import { ConfigError, loadConfigFile } from "../config/load.js";
import {
  ControlError,
  type ControlErrorCode,
  type ControlOperation,
  type ControlService,
  parseReviewDismissal,
  reviewAttemptsDefaultLimit,
  reviewAttemptsMaximumLimit,
  reviewDismissalKinds,
} from "../control/protocol.js";
import { isGitHubPublicationLogin } from "../github-user/types.js";
import { parseGitHubPullRequestUrl, parseGitHubRepositorySlug } from "../ingress/github.js";
import { redactLogFields, StructuredLogger } from "../observability/logger.js";
import { validateConfiguredGjcPreset } from "../runtime/gjc-profiles.js";
import { parangRevision, parangVersion, shortRevision, versionLine } from "../version.js";
import { runDaemon } from "./daemon/run.js";
import type { RepositoryHostBindingCliApi } from "./repository-api.js";
import { runReviewWorker } from "./review-worker.js";
import { defaultUpdateDeps, runUpdateCommand, type UpdateDeps, type UpdateResult } from "./update/command.js";
import { migrateDatabaseCopy } from "./update/migrate-copy.js";
import { renderUpdateResult } from "./update/render.js";
import { UpdateError } from "./update/system.js";
import { listHeldWorktrees, releaseHeldWorktree, releaseHeldWorktreesInBulk } from "./worktree-release.js";

export interface CliIo {
  writeStdout(value: string): void;
  writeStderr(value: string): void;
}

export interface CliDependencies {
  readonly control?: ControlService;
  readonly createControl?: (endpoint?: string) => ControlService;
  readonly repositories?: RepositoryHostBindingCliApi;
  readonly loadConfig?: (
    path: string,
  ) => Promise<{ readonly warnings?: readonly string[]; readonly gjc?: { readonly preset: string } }>;
  readonly startDaemon?: (configPath: string) => Promise<void>;
  readonly startReviewWorker?: (configPath: string) => Promise<void>;
  readonly io?: CliIo;
  /** Where `daemon` and `review-worker` record why they stopped; the journal under systemd. */
  readonly logger?: StructuredLogger;
  /** Replaces parts of what `update` uses to reach systemd, git, gh and bun (tests). */
  readonly update?: Partial<UpdateDeps>;
  /** The shell `worktree` reads the deployment from; default `process.env`. */
  readonly shell?: Readonly<Record<string, string | undefined>>;
}

interface ParsedArguments {
  readonly positionals: readonly unknown[];
  readonly options: Readonly<Record<string, unknown>>;
}

type ValueParser = (raw: string, label: string) => unknown;
interface ValueDefinition {
  readonly name: string;
  readonly description: string;
  readonly parse: ValueParser;
  /** An optional positional may be left out; it comes after the required ones. */
  readonly optional?: true;
}
interface OptionDefinition extends ValueDefinition {
  readonly valueName: string;
  /** A flag takes no value; supplied, it is `true`. */
  readonly flag?: true;
}
interface CommandBase {
  readonly path: readonly string[];
  readonly usage: string;
  readonly summary: string;
  readonly details: readonly string[];
  readonly positionals: readonly ValueDefinition[];
  readonly options: readonly OptionDefinition[];
  /** Left out of the top-level help: an internal command another Parang version calls. */
  readonly hidden?: true;
}
interface OperationalCommand extends CommandBase {
  readonly kind: "control";
  readonly operation: ControlOperation;
  readonly validate?: (parsed: ParsedArguments) => void;
  readonly input: (parsed: ParsedArguments) => Readonly<Record<string, unknown>>;
}
interface LocalCommand extends CommandBase {
  readonly kind: "local";
  readonly run: (parsed: ParsedArguments, dependencies: CliDependencies, io: CliIo) => Promise<unknown>;
  readonly writesOutput: boolean;
  /** Text-mode rendering of the result; without it the result is printed as JSON. */
  readonly text?: (result: unknown) => string;
}
type CommandDefinition = OperationalCommand | LocalCommand;

const stringValue: ValueParser = (raw, label) => {
  if (raw.length === 0 || raw.length > 256 || raw !== raw.trim() || /[\u0000-\u001f\u007f]/.test(raw))
    throw new CliUsageError(`${label} must be non-empty text without surrounding whitespace or control characters`);
  return raw;
};
const booleanValue: ValueParser = (raw, label) => {
  if (raw !== "true" && raw !== "false") throw new CliUsageError(`${label} must be true or false`);
  return raw === "true";
};
function enumValue(values: readonly string[]): ValueParser {
  return (raw, label) => {
    if (!values.includes(raw)) throw new CliUsageError(`${label} must be one of ${values.join(", ")}`);
    return raw;
  };
}
function integerValue(min: number, max: number): ValueParser {
  return (raw, label) => {
    if (!/^(0|[1-9]\d*)$/.test(raw)) throw new CliUsageError(`${label} must be an integer from ${min} to ${max}`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new CliUsageError(`${label} must be an integer from ${min} to ${max}`);
    return value;
  };
}
const positiveIntegerValue = integerValue(1, Number.MAX_SAFE_INTEGER);
const nonnegativeIntegerValue = integerValue(0, Number.MAX_SAFE_INTEGER);
function durationValue(raw: string, label: string): number {
  const match = /^([1-9]\d*)(s|m|h)$/.exec(raw);
  if (match === null) throw new CliUsageError(`${label} must be a duration such as 90s, 30m or 2h`);
  return Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "s" | "m" | "h"];
}
function tagValue(raw: string, label: string): string {
  if (!/^v\d+\.\d+\.\d+$/.test(raw)) throw new CliUsageError(`${label} must be a release tag such as v0.2.0`);
  return raw;
}
function urlValue(raw: string, label: string): string {
  if (raw.length > 2_048 || raw !== raw.trim())
    throw new CliUsageError(`${label} must be a bounded HTTPS GitHub pull-request URL`);
  try {
    parseGitHubPullRequestUrl(raw);
  } catch {
    throw new CliUsageError(`${label} must be an HTTPS GitHub pull-request URL in /owner/repository/pull/number form`);
  }
  return raw;
}
function slugValue(raw: string, label: string): string {
  if (!parseGitHubRepositorySlug(raw)) throw new CliUsageError(`${label} must be a valid GitHub owner/repository pair`);
  return raw;
}
const pathValue: ValueParser = (raw, label) => {
  if (raw.length === 0) throw new CliUsageError(`${label} must not be empty`);
  return raw;
};
/** A small JSON file holding one object, such as a card identity copied from status --json. */
const jsonObjectFileValue: ValueParser = (raw, label) => {
  let text: string;
  try {
    text = readFileSync(pathValue(raw, label) as string, "utf8");
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    throw new CliUsageError(`${label} must name a readable JSON file`);
  }
  if (text.length > 65_536) throw new CliUsageError(`${label} must be at most 64 KiB`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CliUsageError(`${label} must contain valid JSON`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new CliUsageError(`${label} must contain one JSON object`);
  return value;
};
/** A path the update runner reads later from another directory: made absolute against this shell's directory. */
const absolutePathValue: ValueParser = (raw, label) => resolve(pathValue(raw, label) as string);
function timestampValue(raw: string, label: string): string {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      raw,
    );
  if (match === null || !Number.isFinite(Date.parse(raw)))
    throw new CliUsageError(`${label} must be an ISO 8601 timestamp with a timezone`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthDays = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (month < 1 || month > 12 || day < 1 || day > (monthDays[month - 1] ?? 0))
    throw new CliUsageError(`${label} must be a valid ISO 8601 timestamp`);
  return raw;
}
function stringArrayValue(raw: string, label: string): readonly string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliUsageError(`${label} must be a JSON string array`);
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0 || item.length > 256 || item.trim() !== item) ||
    new Set(value).size !== value.length
  )
    throw new CliUsageError(`${label} must be a JSON array of unique non-empty exact check names`);
  return value;
}
/** The dashboard's priority levels; any integer setReviewPriority accepts (-100..100) is valid too. */
const priorityLevels: Readonly<Record<string, number>> = { critical: 100, high: 50, normal: 0, low: -50 };
function priorityValue(raw: string, label: string): number {
  const level = raw.toLowerCase();
  if (Object.hasOwn(priorityLevels, level)) return priorityLevels[level] as number;
  const message = `${label} must be critical, high, normal, low or an integer from -100 to 100`;
  if (!/^-?(0|[1-9]\d*)$/.test(raw)) throw new CliUsageError(message);
  const value = Number(raw);
  if (value < -100 || value > 100) throw new CliUsageError(message);
  return value === 0 ? 0 : value;
}
/** A review job id, or a pull-request URL the daemon resolves to that pull request's queued review. */
function reviewTargetValue(raw: string, label: string): { readonly url: string } | { readonly jobId: string } {
  if (/^https?:/i.test(raw)) return { url: urlValue(raw, label) };
  return { jobId: stringValue(raw, label) as string };
}
const positional = (name: string, description: string, parse: ValueParser = stringValue): ValueDefinition => ({
  name,
  description,
  parse,
});
const option = (
  name: string,
  description: string,
  parse: ValueParser = stringValue,
  valueName = "value",
): OptionDefinition => ({ name, description, parse, valueName });
const flag = (name: string, description: string): OptionDefinition => ({
  name,
  description,
  parse: () => true,
  valueName: "",
  flag: true,
});
const noPositionals: readonly ValueDefinition[] = [];
const noOptions: readonly OptionDefinition[] = [];

const laneLimitOption = option("lanes", "Concurrent reviews (zero drains)", integerValue(0, 32), "0..32");
const environmentOptions = [
  laneLimitOption,
  option("priority", "Environment dispatch preference (higher first)", priorityValue),
  option("enabled", "Accept new reviews", booleanValue, "bool"),
  option("user", "SSH user"),
  option("port", "SSH port", integerValue(1, 65535)),
  option("mode", "Execution mode", enumValue(["auto", "native", "wsl"])),
  option("distro", "WSL distribution"),
  option("entrypoint", "Remote agent entrypoint"),
  option("runtime-path", "Remote runtime path"),
  option("workspace-root", "Remote workspace directory"),
  option("cache-root", "Remote cache directory"),
];
/** Update-only resets: each removes a saved optional connection field, as a cleared dashboard field does. */
const clearableConnectionOptions = [
  ["user", "SSH user"],
  ["port", "SSH port"],
  ["distro", "WSL distribution"],
  ["entrypoint", "remote agent entrypoint"],
  ["runtime-path", "remote runtime path"],
  ["workspace-root", "remote workspace directory"],
  ["cache-root", "remote cache directory"],
] as const;
const environmentClearOptions = clearableConnectionOptions.map(([name, description]) =>
  flag(`clear-${name}`, `Remove the saved ${description} override`),
);
const environmentTarget = [
  positional("id", "Environment id"),
  positional("revision", "Current settings revision", positiveIntegerValue),
];
function environmentPatch(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  const connection: Record<string, unknown> = {};
  for (const [option, field] of Object.entries({
    host: "host",
    user: "user",
    port: "port",
    mode: "executionMode",
    distro: "wslDistribution",
    entrypoint: "entrypoint",
    "runtime-path": "runtimePath",
    "workspace-root": "workspaceRoot",
    "cache-root": "cacheRoot",
  })) {
    if (options[option] !== undefined) connection[field] = options[option];
    else if (options[`clear-${option}`] === true) connection[field] = null;
  }
  if (Object.keys(connection).length) changes.connection = connection;
  for (const [option, field] of Object.entries({
    label: "label",
    lanes: "laneLimit",
    priority: "priority",
    enabled: "enabled",
  })) {
    if (options[option] !== undefined) changes[field] = options[option];
  }
  return changes;
}

const controlCommands: readonly OperationalCommand[] = [
  {
    kind: "control",
    path: ["review", "status"],
    usage: "review status <url> [--limit <n>] [--offset <n>] [--inspect-ci]",
    summary: "Show the last locally observed PR head, disposition and review history without requesting a review.",
    details: [
      "By default, read-only daemon data: never fetches GitHub, registers repositories or admits reviews. Remote access and current remote head are not checked by default.",
      "Distinguishes never_seen, registered_no_review, stale_head, ambiguous_head, active, queued, completed, failed, stopped and blocked.",
      "Equal-time conflicting request and CI observations have an ambiguous head and no current job; remote head is not inferred.",
      "Current job is the newest request for the observed head, independent of history pagination; completed does not guarantee publication.",
      "History defaults to 20 jobs (1..500), newest requests first; offset defaults to 0. Old-head jobs remain evidence, not current status.",
      "Publication fields describe the job's current evidence epoch; older retained publication records are not projected.",
      "--inspect-ci explicitly performs a bounded, read-only GitHub check for a queued check under a successful Actions attempt; it never retries jobs or changes review eligibility.",
      "Job publication fields include publication {id, state, target, verdict} and, for a validated native review pre-POST pair, publication.prePostDisposition: LIVE, SUPERSEDED_PRE_POST or UNKNOWN. LIVE matches the running owner job and run with an active lease; SUPERSEDED_PRE_POST requires the canceled head_changed owner and another head requested (uncleared request, or a live other-head QUEUED/RUNNING job when that request is cleared) with none on the pair's head; UNKNOWN is only for validated pairs whose liveness or supersession cannot be established (including A->B->A). An unclassifiable pair omits prePostDisposition and may keep raw top-level PENDING, which is not evidence of actionable work. A proven SUPERSEDED_PRE_POST pair omits top-level publicationState while publication.state stays raw; the label is read-only evidence, not action authority.",
    ],
    operation: "review.status",
    positionals: [positional("url", "HTTPS GitHub pull-request URL", urlValue)],
    options: [
      option("limit", "Maximum history jobs (default 20)", integerValue(1, 500), "1..500"),
      option("offset", "Skip history jobs (default 0)", nonnegativeIntegerValue, "nonnegative-int"),
      flag("inspect-ci", "Explicit read-only GitHub queued-check inspection"),
    ],
    input: ({ positionals, options }) => ({
      url: positionals[0] as string,
      ...(options.limit === undefined ? {} : { limit: options.limit as number }),
      ...(options.offset === undefined ? {} : { offset: options.offset as number }),
      ...(options["inspect-ci"] === true ? { inspectCi: true } : {}),
    }),
  },
  {
    kind: "control",
    path: ["status"],
    usage: "status",
    summary: "Show control-plane status.",
    details: [],
    operation: "status",
    positionals: noPositionals,
    options: noOptions,
    input: () => ({}),
  },
  {
    kind: "control",
    path: ["review", "request"],
    usage: "review request <url>",
    summary: "Queue a manual pull-request review.",
    details: [
      "Example: parang review request https://github.com/owner/repo/pull/123",
      "Works for any pull request the configured GitHub account can read on the configured host, whether or not the repository is listed or has automatic reviews on; an unknown repository is recorded once without being listed.",
      "Every request starts a new review, even of a head that was already reviewed, unless a review of the current head and base is queued or running.",
      "Returns {outcome, jobId, message, jobs}: accepted queued a new review (admitted, not completed), or took over a queued automatic review of the head as jobId; live means the queued or running review jobId already answers the request and nothing new was queued.",
      "Fails with CONFLICT, queuing nothing, when the pull request is closed or merged (closed), a review POST for its current head is unresolved (publication_unresolved), or it changed while being read (stale).",
      "A paused repository also returns CONFLICT (paused) without queuing a review. Resume the repository in dashboard Settings before requesting again.",
      "Inspect returned jobs with review show.",
    ],
    operation: "review.request",
    positionals: [positional("url", "HTTPS GitHub pull-request URL", urlValue)],
    options: noOptions,
    input: ({ positionals }) => ({ url: positionals[0] as string }),
  },
  {
    kind: "control",
    path: ["review", "list"],
    usage: "review list [--repo <id>] [--state <state>] [--limit <n>] [--offset <n>]",
    summary: "List review jobs, optionally filtered by repository and state.",
    details: [
      "States: QUEUED, RUNNING, COMPLETED, FAILED, CANCELLED, BLOCKED. Newest requests first; filters apply before pagination.",
      "Default limit is 200 (1..500); offset defaults to 0. review show looks up a known id regardless of page boundaries.",
      "Job publication fields include publication {id, state, target, verdict} and, for a validated native review pre-POST pair, publication.prePostDisposition: LIVE, SUPERSEDED_PRE_POST or UNKNOWN. UNKNOWN is only for validated pairs whose liveness or supersession cannot be established (including A->B->A), not for unclassifiable pairs: an unclassifiable pair omits prePostDisposition and may keep raw top-level PENDING, which is not evidence of actionable work. SUPERSEDED_PRE_POST requires another head requested (uncleared request, or a live other-head QUEUED/RUNNING job when that request is cleared) with no same-head active request or live work, and omits top-level publicationState while publication.state stays raw. The label is read-only evidence, not permission to publish, retry, recover or mutate.",
    ],
    operation: "review.list",
    positionals: noPositionals,
    options: [
      option("repo", "Filter by repository id", stringValue, "id"),
      option(
        "state",
        "Filter by review-job state",
        enumValue(["QUEUED", "RUNNING", "COMPLETED", "FAILED", "CANCELLED", "BLOCKED"]),
        "state",
      ),
      option("limit", "Maximum jobs (default 200)", integerValue(1, 500), "1..500"),
      option("offset", "Skip jobs after filtering (default 0)", nonnegativeIntegerValue, "nonnegative-int"),
    ],
    input: ({ options }) => ({
      ...(options.repo === undefined ? {} : { repositoryId: options.repo as string }),
      ...(options.state === undefined ? {} : { state: options.state as string }),
      ...(options.limit === undefined ? {} : { limit: options.limit as number }),
      ...(options.offset === undefined ? {} : { offset: options.offset as number }),
    }),
  },
  {
    kind: "control",
    path: ["review", "show"],
    usage: "review show <job-id>",
    summary: "Show a review job and its cancellation identity.",
    details: [
      "Example: parang review show <job-id>",
      "The result includes cancellation: {kind: execution, attempt} or {kind: queued, queuedAt, afterAttempt}.",
      "Use that identity with review cancel; refresh this view after a stale-identity conflict.",
      "publication.prePostDisposition (LIVE, SUPERSEDED_PRE_POST or UNKNOWN) classifies a validated native review pre-POST pair; proven SUPERSEDED_PRE_POST (another head requested via an uncleared request, or a live other-head job when that request is cleared, with none on this head) omits top-level publicationState while publication.state stays raw. UNKNOWN is only for validated pairs whose liveness or supersession cannot be established (including A->B->A); an unclassifiable pair omits prePostDisposition and may keep raw PENDING, which is not evidence of actionable work. The label is read-only evidence, not permission to publish, retry, recover or mutate.",
    ],
    operation: "review.show",
    positionals: [positional("job-id", "Review job id")],
    options: noOptions,
    input: ({ positionals }) => ({ jobId: positionals[0] as string }),
  },
  {
    kind: "control",
    path: ["review", "cancel"],
    usage:
      "review cancel <job-id> (--attempt <positive-int> | --queued-at <timestamp> --after-attempt <nonnegative-int>)",
    summary: "Cancel a review job using its current identity.",
    details: [
      "Copy cancellation identity from review show.",
      "Provide --attempt, or provide both --queued-at and --after-attempt; the forms cannot be mixed.",
      "Examples: parang review cancel <job-id> --attempt 2; parang review cancel <job-id> --queued-at 2026-10-12T14:00:00.000Z --after-attempt 0.",
      "Success returns {status: cancelled, jobId}; a stale identity or terminal job returns CONFLICT.",
    ],
    operation: "review.cancel",
    positionals: [positional("job-id", "Review job id")],
    options: [
      option("attempt", "Positive attempt number", positiveIntegerValue, "positive-int"),
      option("queued-at", "Queued-at timestamp copied from review show", timestampValue, "timestamp"),
      option(
        "after-attempt",
        "Nonnegative attempt boundary copied from review show",
        nonnegativeIntegerValue,
        "nonnegative-int",
      ),
    ],
    validate: ({ options }) => {
      const hasAttempt = options.attempt !== undefined;
      const hasQueuedAt = options["queued-at"] !== undefined;
      const hasAfterAttempt = options["after-attempt"] !== undefined;
      if (hasAttempt && !hasQueuedAt && !hasAfterAttempt) return;
      if (!hasAttempt && hasQueuedAt && hasAfterAttempt) return;
      throw new CliUsageError("review cancel requires --attempt or both --queued-at and --after-attempt");
    },
    input: ({ positionals, options }) => ({
      jobId: positionals[0] as string,
      ...(options.attempt === undefined
        ? { queuedAt: options["queued-at"] as string, afterAttempt: options["after-attempt"] as number }
        : { attempt: options.attempt as number }),
    }),
  },
  {
    kind: "control",
    path: ["review", "retry"],
    usage: "review retry <job-id> [--unresolved-post | --ack-unknown-result <attempt>]",
    summary: "Retry a review that failed, was cancelled or stopped, or is waiting out a deferral.",
    details: [
      "Queues a fresh attempt at the pull request's current head; the worker claims it at once. Returns {outcome: requeued}.",
      "Fails with CONFLICT, queuing nothing, when the review is queued or running, already published, has an unresolved review POST, or the pull request is closed.",
      "A paused repository also returns CONFLICT (paused) without queuing a retry. Resume the repository in dashboard Settings before retrying.",
      "An unresolved review POST that reconciliation cannot settle: check the pull request on GitHub first. If no Parang review was posted for this head, retry with --unresolved-post, which records the POST as not posted; if one was posted, that posts a second one.",
      "For an unknown local or remote result, check GitHub for a review first and inspect review show for the exact job and attempt. --ack-unknown-result acknowledges that attempt; retry may duplicate computation. No retry is released until physical execution has drained.",
    ],
    operation: "review.retry",
    positionals: [positional("job-id", "Review job id")],
    options: [
      flag("unresolved-post", "Confirm the unresolved review POST of the head was not posted"),
      option(
        "ack-unknown-result",
        "Acknowledge the exact attempt with an unknown result",
        positiveIntegerValue,
        "attempt",
      ),
    ],
    validate: ({ options }) => {
      if (options["unresolved-post"] === true && options["ack-unknown-result"] !== undefined)
        throw new CliUsageError("--unresolved-post and --ack-unknown-result cannot be combined");
    },
    input: ({ positionals, options }) => ({
      jobId: positionals[0] as string,
      ...(options["unresolved-post"] === true ? { unresolvedPost: true } : {}),
      ...(options["ack-unknown-result"] !== undefined ? { unknownResultAttempt: options["ack-unknown-result"] } : {}),
    }),
  },
  {
    kind: "control",
    path: ["review", "priority"],
    usage: "review priority <job-id|url> <critical|high|normal|low|integer>",
    summary: "Change the priority of a queued review.",
    details: [
      "Examples: parang review priority <job-id> high; parang review priority https://github.com/owner/repo/pull/123 -20",
      "Levels are those of the dashboard: critical 100, high 50, normal 0, low -50 (any case); an integer from -100 to 100 sets it exactly. Higher runs first.",
      "A pull-request URL names that pull request's queued review, in a listed repository or one reviewed only manually.",
      "Returns {status: updated, jobId, priority}. Fails with NOT_FOUND when the job is unknown or the pull request has no queued review, and with CONFLICT when the review is running or finished.",
    ],
    operation: "review.priority",
    positionals: [
      positional("job-id|url", "Review job id or HTTPS GitHub pull-request URL", reviewTargetValue),
      positional("priority", "critical, high, normal, low or an integer from -100 to 100", priorityValue),
    ],
    options: noOptions,
    input: ({ positionals }) => ({
      ...(positionals[0] as { readonly url: string } | { readonly jobId: string }),
      priority: positionals[1] as number,
    }),
  },
  {
    kind: "control",
    path: ["review", "attempts"],
    usage: "review attempts [--repo <id>] [--job <job-id>] [--limit <n>] [--offset <n>]",
    summary: "List every durable review attempt with its environment, newest start first.",
    details: [
      "Read-only: each row is the dashboard Reviews projection of one attempt (job, attempt, state, times, environment, outcome), without errors, tokens or private paths.",
      "No time window: reaches attempts older than the dashboard's selected period (seven days by default); review show carries the latest attempt's environment too.",
      `Default limit is ${reviewAttemptsDefaultLimit} (1..${reviewAttemptsMaximumLimit}); offset defaults to 0. Filters apply before pagination.`,
    ],
    operation: "review.attempts",
    positionals: noPositionals,
    options: [
      option("repo", "Filter by repository id", stringValue, "id"),
      option("job", "Filter by review job id", stringValue, "job-id"),
      option(
        "limit",
        `Maximum attempts (default ${reviewAttemptsDefaultLimit})`,
        integerValue(1, reviewAttemptsMaximumLimit),
        `1..${reviewAttemptsMaximumLimit}`,
      ),
      option("offset", "Skip attempts after filtering (default 0)", nonnegativeIntegerValue, "nonnegative-int"),
    ],
    input: ({ options }) => ({
      ...(options.repo === undefined ? {} : { repositoryId: options.repo as string }),
      ...(options.job === undefined ? {} : { jobId: options.job as string }),
      ...(options.limit === undefined ? {} : { limit: options.limit as number }),
      ...(options.offset === undefined ? {} : { offset: options.offset as number }),
    }),
  },
  {
    kind: "control",
    path: ["review", "dismiss"],
    usage: "review dismiss <completed|stopped|merged> --target <file> --confirm",
    summary: "Hide one dashboard card by its exact identity, as the dashboard's dismiss does.",
    details: [
      "Copy the card's identity from status --json into a JSON file holding exactly these fields:",
      "completed: {repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch}; stopped: {jobId, stopToken}; merged: {repositoryId, pullRequestNumber, headSha, submittedAt}.",
      "A merged submittedAt must be a parseable time, as the dashboard requires; it is compared exactly as given.",
      "Hiding never cancels, retries, deletes or rewrites review history. --confirm is required.",
      "Returns {status: dismissed, kind, target}, or {status: already_dismissed, kind, target} when that exact identity was already hidden. A stale identity returns CONFLICT; read status again. An unknown card returns NOT_FOUND.",
    ],
    operation: "review.dismiss",
    positionals: [positional("kind", "completed, stopped or merged", enumValue(reviewDismissalKinds))],
    options: [
      option("target", "JSON file with the card's exact identity", jsonObjectFileValue, "file"),
      flag("confirm", "Confirm hiding the card"),
    ],
    validate: ({ positionals, options }) => {
      if (options.target === undefined) throw new CliUsageError("review dismiss requires --target <file>");
      if (options.confirm !== true) throw new CliUsageError("review dismiss requires --confirm");
      try {
        parseReviewDismissal({ kind: positionals[0], target: options.target });
      } catch (error) {
        if (error instanceof ControlError) throw new CliUsageError(error.message);
        throw error;
      }
    },
    input: ({ positionals, options }) => parseReviewDismissal({ kind: positionals[0], target: options.target }),
  },
  {
    kind: "control",
    path: ["repo", "list"],
    usage: "repo list",
    summary: "List repositories.",
    details: [
      "Lists repositories in the repository list; one-off repositories reviewed only manually are not shown.",
      "Saved policy includes autoSelfReview, which controls only new automatic self-review admission.",
    ],
    operation: "repo.list",
    positionals: noPositionals,
    options: noOptions,
    input: () => ({}),
  },
  {
    kind: "control",
    path: ["repo", "show"],
    usage: "repo show <id>",
    summary: "Show one repository.",
    details: [
      "Returns saved policy and, when available, runtime reconciliation status including webhookState.",
      "autoSelfReview controls only new automatic self-review admission; admitted queued/running reviews and their retries continue when it is off.",
    ],
    operation: "repo.show",
    positionals: [positional("id", "Repository id")],
    options: noOptions,
    input: ({ positionals }) => ({ id: positionals[0] as string }),
  },
  {
    kind: "control",
    path: ["repo", "add"],
    usage: "repo add <owner/name> [--id <id>] [--default-branch <branch>]",
    summary: "Add a repository from its owner/name slug.",
    details: [
      "Example: parang repo add acme/widget --json",
      "Default id is github- followed by the SHA-256 hex digest of the canonical GitHub owner/name in lowercase.",
      "The default branch is discovered from GitHub; an explicit branch must match.",
      "Creates a listed repository with automatic reviews and auto self-review on, passed CI required, REST checks, and no webhook.",
      "A removed or manually reviewed repository is listed again with automatic reviews on, keeping its id, saved settings (including autoSelfReview OFF) and history.",
      "Returns {repository, outcome}. A listed repository with the same id or identity conflicts; it is never overwritten.",
    ],
    operation: "repo.add",
    positionals: [positional("owner/name", "Repository slug", slugValue)],
    options: [
      option("id", "Optional repository id", stringValue, "id"),
      option("default-branch", "Optional default branch", stringValue, "branch"),
    ],
    input: ({ positionals, options }) => ({
      slug: positionals[0] as string,
      ...(options.id === undefined ? {} : { id: options.id as string }),
      ...(options["default-branch"] === undefined ? {} : { defaultBranch: options["default-branch"] as string }),
    }),
  },
  {
    kind: "control",
    path: ["repo", "update"],
    usage:
      "repo update <id> [--enabled <bool>] [--auto-self-review <bool>] [--pr-notices <bool>] [--require-passed-ci <bool>] [--use-webhook <bool>] [--ci-source <source>] [--required-ci-checks <json-array>]",
    summary: "Update repository policy fields.",
    details: [
      "Example: parang repo update acme/widget --enabled true --required-ci-checks '[\"CI\"]'",
      "Returns {repository, outcome}; outcome is updated or pending. pending means policy was saved but webhook setup/cleanup has not converged.",
      "--required-ci-checks takes a JSON string array; pass [] to clear required checks. Mutations are not retried automatically.",
      "Boolean values are exactly true or false. Only supplied fields change; saved policies survive daemon restart.",
      "--enabled turns automatic reviews on or off. Off stops new automatic reviews and the webhook; queued and running reviews continue and manual reviews still work.",
      "--auto-self-review controls only NEW automatic self-review admission. Off leaves admitted queued/running reviews and their retries alone; it does not rotate review identity or affect manual/requested reviews.",
      "Auto self-review defaults ON for new and migrated repositories. The first successful discovery after upgrade can queue existing eligible authored PRs and increase queue/API load.",
      "--pr-notices controls the comments Parang posts on a waiting PR whose CI failed or that has a merge conflict, and edits when that changes. Default ON. Off stops tracking without editing existing comments; it never changes reviews.",
      "Repository policy is database-owned, not configured in TOML. Self reviews publish COMMENT inherently.",
      "Webhook enable/disable creates or deletes known GitHub hooks; a repository with automatic reviews off cannot enable hooks.",
    ],
    operation: "repo.update",
    positionals: [positional("id", "Repository id")],
    options: [
      option("enabled", "Turn automatic reviews on or off", booleanValue, "bool"),
      option("auto-self-review", "Admit new automatic self-reviews (OFF drains admitted work)", booleanValue, "bool"),
      option("pr-notices", "Comment on waiting PRs whose CI failed or that conflict", booleanValue, "bool"),
      option("require-passed-ci", "Require passing CI", booleanValue, "bool"),
      option("use-webhook", "Enable or disable webhook delivery", booleanValue, "bool"),
      option(
        "ci-source",
        "CI source",
        enumValue(["rest_check_runs", "graphql_status_check_rollup"]),
        "rest_check_runs|graphql_status_check_rollup",
      ),
      option("required-ci-checks", "JSON array of required check names ([] clears)", stringArrayValue, "json-array"),
    ],
    validate: ({ options }) => {
      if (Object.keys(options).length === 0) throw new CliUsageError("repo update requires at least one policy option");
    },
    input: ({ positionals, options }) => {
      const patch: Record<string, unknown> = {};
      if (options.enabled !== undefined) patch.enabled = options.enabled;
      if (options["auto-self-review"] !== undefined) patch.autoSelfReview = options["auto-self-review"];
      if (options["pr-notices"] !== undefined) patch.prNotices = options["pr-notices"];
      if (options["require-passed-ci"] !== undefined) patch.requirePassedCi = options["require-passed-ci"];
      if (options["use-webhook"] !== undefined) patch.useWebhook = options["use-webhook"];
      if (options["ci-source"] !== undefined) patch.ciSource = options["ci-source"];
      if (options["required-ci-checks"] !== undefined) patch.requiredCiChecks = options["required-ci-checks"];
      return { id: positionals[0] as string, patch };
    },
  },
  {
    kind: "control",
    path: ["repo", "remove"],
    usage: "repo remove <id>",
    summary: "Remove a repository from the list.",
    details: [
      "Stops automatic reviews and requests known webhook cleanup. Queued and running reviews continue, manual reviews still work, and history is kept; repo add lists it again.",
    ],
    operation: "repo.remove",
    positionals: [positional("id", "Repository id")],
    options: noOptions,
    input: ({ positionals }) => ({ id: positionals[0] as string }),
  },
  {
    kind: "control",
    path: ["env", "list"],
    usage: "env list",
    summary: "List compute environments and observed capacity without connecting to them.",
    details: [],
    operation: "env.list",
    positionals: noPositionals,
    options: noOptions,
    input: () => ({}),
  },
  {
    kind: "control",
    path: ["env", "show"],
    usage: "env show <id>",
    summary: "Show one environment and its settings revision.",
    details: [],
    operation: "env.show",
    positionals: [positional("id", "Environment id")],
    options: noOptions,
    input: ({ positionals }) => ({ id: positionals[0] }),
  },
  {
    kind: "control",
    path: ["env", "add"],
    usage: "env add <label> <host> [--lanes <n>] [--priority <n>]",
    summary: "Register an SSH review environment.",
    details: ["The execution coordinator verifies host identity and readiness before admitting work."],
    operation: "env.add",
    positionals: [positional("label", "Operator label"), positional("host", "SSH host or alias")],
    options: environmentOptions,
    input: ({ positionals, options }) =>
      environmentPatch({ lanes: 1, priority: 0, ...options, label: positionals[0], host: positionals[1] }),
  },
  {
    kind: "control",
    path: ["env", "update"],
    usage: "env update <id> <revision> [--lanes <n>] [--priority <n>]",
    summary: "Change environment settings at the specified revision.",
    details: [
      "Lowering capacity drains existing attempts.",
      "Omitted options keep their saved values. A --clear-<field> flag removes that saved SSH/WSL override in the same revision-bound patch; it cannot be combined with a value for the same field. --mode auto resets the execution mode; host cannot be cleared.",
      "Example: parang env update <id> <revision> --mode native --clear-distro",
    ],
    operation: "env.update",
    positionals: environmentTarget,
    options: [
      ...environmentOptions,
      option("label", "Operator label"),
      option("host", "SSH host or alias"),
      ...environmentClearOptions,
    ],
    validate: ({ options }) => {
      if (!Object.keys(options).length) throw new CliUsageError("env update requires at least one change");
      for (const [name] of clearableConnectionOptions) {
        if (options[name] !== undefined && options[`clear-${name}`] !== undefined)
          throw new CliUsageError(`--${name} and --clear-${name} cannot be combined`);
      }
    },
    input: ({ positionals, options }) => ({
      id: positionals[0],
      expectedRevision: positionals[1],
      patch: environmentPatch(options),
    }),
  },
  ...(["remove", "test", "retry"] as const).map(
    (verb): OperationalCommand => ({
      kind: "control",
      path: ["env", verb],
      usage: `env ${verb} <id> <revision>`,
      summary: {
        remove: "Remove an idle SSH environment.",
        test: "Request a bounded connection test.",
        retry: "Request reconnection.",
      }[verb],
      details: [],
      operation: `env.${verb}`,
      positionals: environmentTarget,
      options: noOptions,
      input: ({ positionals }) => ({ id: positionals[0], expectedRevision: positionals[1] }),
    }),
  ),
  {
    kind: "control",
    path: ["env", "approve-host-key"],
    usage: "env approve-host-key <id> <revision> <fingerprint>",
    summary: "Approve the observed SSH host key after out-of-band verification.",
    details: [],
    operation: "env.approve-host-key",
    positionals: [...environmentTarget, positional("fingerprint", "Verified SHA256 fingerprint")],
    options: noOptions,
    input: ({ positionals }) => ({ id: positionals[0], expectedRevision: positionals[1], fingerprint: positionals[2] }),
  },
  {
    kind: "control",
    path: ["env", "confirm-local"],
    usage: "env confirm-local <revision> <lanes> [--resume-admission]",
    summary: "Confirm the built-in local lane limit after upgrade.",
    details: ["Does not release an update hold. An existing operator pause is retained unless explicitly resumed."],
    operation: "env.confirm-local",
    positionals: [
      positional("revision", "Local settings revision", positiveIntegerValue),
      positional("lanes", "Local lane limit", integerValue(0, 32)),
    ],
    options: [flag("resume-admission", "Explicitly resume a previously paused installation")],
    input: ({ positionals, options }) => ({
      id: "local",
      expectedRevision: positionals[0],
      laneLimit: positionals[1],
      resumeAdmission: options["resume-admission"] === true,
    }),
  },
];

const storageOptions = {
  "bind-host": ["id", "provider", "external-id", "host", "operator", "reason", "receipt-id"],
  "recovery-list": ["cursor"],
  "attest-publication": [
    "intent-id",
    "action-id",
    "identity-digest",
    "action-key",
    "body-digest",
    "target",
    "protocol",
    "marker",
    "post-fenced-at",
    "publisher-user-id",
    "publisher-login",
    "publisher-host",
    "operator",
    "reason",
    "evidence-reference",
    "receipt-id",
    "legacy-receipt-id",
    "pre-post-receipt-id",
  ],
} as const;

const storageCommands: readonly LocalCommand[] = Object.entries(storageOptions).map(([name, names]) => ({
  kind: "local" as const,
  path: ["repo", name],
  usage: `repo ${name} ${names.map((key) => (key === "cursor" || key === "legacy-receipt-id" || key === "pre-post-receipt-id" ? `[--${key} <value>]` : `--${key} <value>`)).join(" ")}`,
  summary:
    name === "bind-host"
      ? "Bind a legacy repository host."
      : name === "recovery-list"
        ? "List legacy publication recovery candidates."
        : "Attest an exact legacy publication fence.",
  details: ["Uses local storage and configuration without GitHub access."],
  positionals: noPositionals,
  options: names.map((key) => option(key, key, (raw) => raw)),
  writesOutput: true,
  run: async ({ options }, dependencies) => runStorageCommand(name, options, dependencies.repositories ?? {}),
}));

const localCommands: readonly LocalCommand[] = [
  ...storageCommands,
  {
    kind: "local",
    path: ["worktree", "list"],
    usage: "worktree list [--environment <id>]",
    summary: "List review checkouts that wait for an operator release.",
    details: [
      "Reads the deployment database and lists local legacy checkouts plus environment-scoped retained custody; --environment selects a stable environment ID without accessing its host paths.",
      "reason preserved: a reclaim was refused (marker or path mismatch) or an interrupted materialization was kept at startup.",
      "reason materialization_failed: a failed checkout left a partial tree QUARANTINED and its review claim no longer runs.",
      "reason release_retry: an operator release was interrupted. Resolve the filesystem error, then rerun worktree release with the listed checkout name, not its quarantine name.",
      "reason no_drain_proof: the record predates execution-drain receipts, so no automatic cleanup can prove its processes exited.",
      "Environment custody rows add attemptState (the review_runs state of that exact attempt, never the job's final state; null when absent), resultAccepted (an accepted, sealed result whose digest matches the custody), holdReason, and bulkEligible. custodyDisposition is the registered policy, not the attempt outcome.",
      "holdReason, first match wins: release_requested, attempt_live, attempt_missing, publication_unresolved, disposition_conflict, operator_hold, manual, not_drained, drain_unverified, owner_unverified, release_refused, result_accepted, acceptance_unverified, result_not_accepted. Only result_not_accepted (a drained, verified attempt that ended without an accepted result) is bulkEligible.",
    ],
    positionals: noPositionals,
    options: [option("environment", "Stable compute environment ID", (raw) => raw)],
    writesOutput: true,
    run: async ({ options }, dependencies) => ({
      worktrees: await listHeldWorktrees(dependencies.shell ?? process.env, options.environment as string | undefined),
    }),
  },
  {
    kind: "local",
    path: ["worktree", "release"],
    usage: "worktree release <checkout-name-or-custody-id> [--environment <id>]",
    summary: "Remove one held review checkout after inspecting it.",
    details: [
      "Only a checkout listed by worktree list, whose review claim no longer runs and has no unresolved publication.",
      "Removes the directory only when its custody marker matches the record; otherwise it stays PRESERVED (CONFLICT).",
      "Private review diagnostics are finalized and kept. The local custody record becomes RECLAIMED; a failure leaves it releasable again.",
      "With --environment, supply the custody ID from list: this queues an idempotent requested release, never deletes controller paths. Only a verified host drain, matching marker, and fenced host acknowledgement complete the release.",
    ],
    positionals: [
      positional("checkout-name-or-custody-id", "Local checkout name, or environment custody ID from worktree list"),
    ],
    options: [option("environment", "Stable compute environment ID", (raw) => raw)],
    writesOutput: true,
    run: async ({ positionals, options }, dependencies) =>
      releaseHeldWorktree(
        dependencies.shell ?? process.env,
        positionals[0] as string,
        options.environment as string | undefined,
      ),
  },
  {
    kind: "local",
    path: ["worktree", "release-bulk"],
    usage: "worktree release-bulk --environment <id> [--confirm <digest>]",
    summary: "Preview, then confirm, release requests for every bulk-eligible environment checkout.",
    details: [
      "Run on the deployment host. Without --confirm it only reads: it returns the sorted custodyIds that worktree list marks bulkEligible (holdReason result_not_accepted) and an opaque confirmation for exactly that set.",
      "With --confirm, every previewed custody becomes an operator release request in one transaction. If any row was added, released, accepted, or changed since the preview, or the confirmation belongs to another environment or was already used, nothing changes (CONFLICT); preview again.",
      "Nothing is deleted here and drain alone is not authority: each request reaches only the owning host, which verifies its drain and marker; only a fenced host acknowledgement reclaims a checkout. Rows held for any other reason stay untouched; release them one by one with worktree release <custody-id> --environment <id> after inspection.",
    ],
    positionals: noPositionals,
    options: [
      option("environment", "Stable compute environment ID", (raw) => raw),
      option("confirm", "Confirmation returned by the preview", (raw) => raw, "digest"),
    ],
    writesOutput: true,
    run: async ({ options }, dependencies) => {
      const environmentId = options.environment as string | undefined;
      if (environmentId === undefined || environmentId === "")
        throw new CliUsageError("--environment is required: bulk release is scoped to one compute environment");
      return releaseHeldWorktreesInBulk(
        dependencies.shell ?? process.env,
        environmentId,
        options.confirm as string | undefined,
      );
    },
  },
  {
    kind: "local",
    path: ["version"],
    usage: "version",
    summary: "Print the Parang version and source revision (also --version).",
    details: [
      "Prints parang <version> (<revision>). The revision is the checkout's commit, or the REVISION file the stager writes next to a staged runtime, else unknown.",
      "With --json, returns {version, revision, commit}; revision and commit are null when unknown.",
    ],
    positionals: noPositionals,
    options: noOptions,
    writesOutput: true,
    run: async () => {
      const commit = parangRevision();
      return {
        version: parangVersion(),
        revision: commit === undefined ? null : shortRevision(commit),
        commit: commit ?? null,
      };
    },
    text: (result) => {
      const { version, commit } = result as { readonly version: string; readonly commit: string | null };
      return `${versionLine({ version, revision: commit ?? undefined })}\n`;
    },
  },
  {
    kind: "local",
    path: ["daemon"],
    usage: "daemon",
    summary: "Start the daemon using PARANG_CONFIG_PATH or /etc/parang/config.toml.",
    details: ["Set PARANG_CONFIG_PATH to select a non-default config file."],
    positionals: noPositionals,
    options: noOptions,
    writesOutput: false,
    run: async (_parsed, dependencies) => {
      await (dependencies.startDaemon ?? runDaemon)(process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml");
      return undefined;
    },
  },
  {
    kind: "local",
    path: ["review-worker"],
    usage: "review-worker",
    summary: "Start the review worker using PARANG_CONFIG_PATH or /etc/parang/config.toml.",
    details: ["Set PARANG_CONFIG_PATH to select a non-default config file."],
    positionals: noPositionals,
    options: noOptions,
    writesOutput: false,
    run: async (_parsed, dependencies) => {
      await (dependencies.startReviewWorker ?? runReviewWorker)(
        process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml",
      );
      return undefined;
    },
  },
  {
    kind: "local",
    path: ["config", "validate"],
    usage: "config validate <path>",
    summary: "Validate a configuration file without contacting the control service.",
    details: [
      "With PARANG_GJC_AGENT_DIR set, gjc.preset is also checked against the model profiles of that GJC directory.",
    ],
    positionals: [positional("path", "Configuration file path", pathValue)],
    options: noOptions,
    writesOutput: true,
    run: async ({ positionals }, dependencies) => {
      const config = await (dependencies.loadConfig ?? loadConfigFile)(positionals[0] as string);
      // The preset is checked where the review worker finds its model profiles.
      const agentDir = process.env.PARANG_GJC_AGENT_DIR;
      if (agentDir) await validateConfiguredGjcPreset(config.gjc?.preset, agentDir);
      return {
        valid: true,
        warnings: [
          ...(config.warnings ?? []),
          ...(agentDir ? [] : ["gjc.preset was not checked: PARANG_GJC_AGENT_DIR is not set"]),
        ],
      };
    },
  },
  {
    kind: "local",
    path: ["update"],
    usage:
      "update [--check | --dry-run | --status [id] | --cancel [id] | --rollback [--backup <id>]] [--now] [--to <tag>] [--activation-receipt <path>] [--yes] [--foreground]",
    summary: "Update the user-unit deployment to the latest release, or roll it back.",
    details: [
      "Reads the deployment from the environment file (default ~/.config/parang/parang.env), not from this shell.",
      "Default: after preflight, hold new admissions, drain all outstanding attempts, stop the services, back up the database, switch releases, restart and release the update hold. Saved environment limits are not rewritten. A disconnected executor is not proof of drain.",
      "Upgrading v0.4.0 or v0.4.1 on schema 105 requires a fresh cutover-aware process: bun run /absolute/new-tree/src/cli/bin.ts update --env-file /absolute/parang.env --yes. Do not start this cutover with the old launcher. --now is refused across cutover; on schema 106+ it cannot bypass outstanding attempts. After migration repair forward: neither automatic nor manual rollback may cross the cutover. --to selects a specific newer release.",
      "Every update to a 0.6.0 or later release requires --activation-receipt <path>, regardless of the target checkout's contents, including patch releases whose policy mode and runtime digest are unchanged from the running build: the approved review-activation-receipt JSON from scripts/release/activation.ts bound to the target checkout's commit, tree, policy mode and runtime digest. A 0.6.0 or later target whose checkout is missing the review policy module is refused even with a receipt. The receipt is checked before the update is reserved and revalidated immediately before the switch; a missing policy module, changed commit, tree, dirty checkout, mode or runtime digest fails without switching. A matching runtime digest alone does not authorize another build. Only the approved receipt is consumed; the private qualification report, record and approval remain required to produce it. Rollback and pre-0.6.0 releases need no activation receipt. An update to a 0.6.0 or later target installs or refreshes the launcher only on successful completion; every other ending (startup refusal before any drain, refusal immediately before the switch, failure, cancellation, rollback, rollback failure, or recovery of a dead runner) records state only and leaves the launcher untouched. Pre-0.6.0 targets and --rollback keep installing or refreshing it.",
      "--status and --cancel act on the newest unfinished update (or <id>); both finish an update whose runner died. --cancel is accepted while the update is scheduled, holding or draining and releases its admission hold; from the start of the stop it is refused.",
      "--rollback restores the backup that made the running deployment, one step back along its history (or --backup <id>), with its version and database. Queued, running and claim_cancelled reviews of heads published since the backup are cancelled as published_before_rollback, so no review is posted twice.",
      "Both update and --rollback install or refresh the parang launcher next to the stager (normally ~/.local/bin/parang; PARANG_UPDATE_LAUNCHER overrides the path). An update to a 0.6.0 or later target that ends without success (refusal, failure, cancellation, rollback, rollback failure, or recovery of a dead runner) does not install or refresh it; only successful completion does. Pre-0.6.0 targets and explicit --rollback keep installing or refreshing it on every ending. An existing file that is not Parang's launcher is left unchanged.",
      "The launcher reads PARANG_SOURCE_ROOT and PARANG_BUN_SOURCE at each run from the file selected by PARANG_ENV_FILE (default ~/.config/parang/parang.env), following the deployed version named there through updates and rollbacks. For a custom update --env-file <path>, set PARANG_ENV_FILE to the same path when running the launcher; --env-file alone does not configure it.",
      "System-unit deployments are refused; upgrade them as docs/rollout-runbook.md describes.",
    ],
    positionals: [positional("id", "Update id for --status or --cancel", stringValue)].map((definition) => ({
      ...definition,
      optional: true as const,
    })),
    options: [
      flag("check", "Show the running version and the latest release; change nothing"),
      flag("dry-run", "Run the whole preflight, including the migration of a copy; change nothing"),
      flag("now", "Do not wait for running reviews; the report says which the stop requeued and which need Retry"),
      option(
        "to",
        "Update to this release tag, newer than the running version, instead of the latest",
        tagValue,
        "tag",
      ),
      option(
        "activation-receipt",
        "Approved activation receipt JSON required for every 0.6.0+ update target",
        absolutePathValue,
        "path",
      ),
      option(
        "env-file",
        "Environment file of the units (default ~/.config/parang/parang.env)",
        absolutePathValue,
        "path",
      ),
      option("wait-timeout", "Longest wait for running reviews (default 2h)", durationValue, "duration"),
      flag("yes", "Do not ask for confirmation"),
      flag("status", "Show the newest or the given update"),
      flag("cancel", "Cancel the newest or the given update before its stop starts"),
      flag("rollback", "Return to the version and database of a backup"),
      option(
        "backup",
        "Backup id for --rollback (default: the one that made the running deployment)",
        stringValue,
        "id",
      ),
      flag("foreground", "Run the runner attached to this terminal instead of a transient unit"),
      option(
        "source-root-dir",
        "Where release source trees are kept (default ~/.local/share/parang/sources)",
        absolutePathValue,
        "path",
      ),
      option("run", "Internal: run the runner of a scheduled update", stringValue, "id"),
    ],
    writesOutput: true,
    text: (result) => renderUpdateResult(result as UpdateResult),
    run: async ({ positionals, options }, dependencies, io) => {
      const modes = ["check", "dry-run", "status", "cancel", "rollback", "run"].filter(
        (name) => options[name] !== undefined,
      );
      if (modes.length > 1) throw new CliUsageError(`update takes one of --${modes.join(", --")}`);
      if (positionals[0] !== undefined && !options.status && !options.cancel)
        throw new CliUsageError("An update id is accepted only with --status or --cancel");
      if (options.backup !== undefined && !options.rollback) throw new CliUsageError("--backup needs --rollback");
      const deps = { ...defaultUpdateDeps((line) => io.writeStderr(`${line}\n`)), ...dependencies.update };
      return runUpdateCommand(
        {
          ...(options.check ? { check: true } : {}),
          ...(options["dry-run"] ? { dryRun: true } : {}),
          ...(options.now ? { now: true } : {}),
          ...(options.yes ? { yes: true } : {}),
          ...(options.status ? { status: true } : {}),
          ...(options.cancel ? { cancel: true } : {}),
          ...(options.rollback ? { rollback: true } : {}),
          ...(options.foreground ? { foreground: true } : {}),
          ...(options.to === undefined ? {} : { to: options.to as string }),
          ...(options["activation-receipt"] === undefined
            ? {}
            : { activationReceipt: options["activation-receipt"] as string }),
          ...(options["env-file"] === undefined ? {} : { envFile: options["env-file"] as string }),
          ...(options["wait-timeout"] === undefined ? {} : { waitTimeoutMs: options["wait-timeout"] as number }),
          ...(options.backup === undefined ? {} : { backup: options.backup as string }),
          ...(options["source-root-dir"] === undefined ? {} : { sourceRootDir: options["source-root-dir"] as string }),
          ...(options.run === undefined ? {} : { run: options.run as string }),
          ...(positionals[0] === undefined ? {} : { id: positionals[0] as string }),
        },
        deps,
      );
    },
  },
  {
    kind: "local",
    path: ["db", "migrate-copy"],
    usage: "db migrate-copy <path>",
    summary: "Internal: migrate a copy of a database with this code and check it.",
    details: [
      "parang update runs this from the target source tree on a VACUUM INTO copy of the live database. Never point it at a live database: it migrates what it opens.",
    ],
    positionals: [positional("path", "Database copy", pathValue)],
    options: noOptions,
    hidden: true,
    writesOutput: true,
    run: async ({ positionals }) => migrateDatabaseCopy(positionals[0] as string),
  },
];
const commandDefinitions: readonly CommandDefinition[] = [...controlCommands, ...localCommands];

const defaultIo: CliIo = {
  writeStdout: (value) => process.stdout.write(value),
  writeStderr: (value) => process.stderr.write(value),
};
const exitCodes: Readonly<Record<ControlErrorCode, number>> = {
  USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  UNAUTHORIZED: 5,
  UNAVAILABLE: 5,
  FAILED: 1,
};
const helpFlags = new Set(["--help", "-h"]);

export async function runCli(argv: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const io = dependencies.io ?? defaultIo;
  const invocation = parseInvocation(argv);
  const { jsonOutput } = invocation;
  try {
    if (invocation.globalError !== undefined) throw invocation.globalError;
    const { args, command, explicitHelp, hasHelpFlag } = invocation;
    if (args.length === 0 || explicitHelp || hasHelpFlag) {
      io.writeStdout(renderHelp(explicitHelp ? args.slice(1) : args, explicitHelp || hasHelpFlag));
      return 0;
    }

    if (invocation.error !== undefined) throw invocation.error;
    if (command === undefined) throw new CliUsageError("Unknown command; run parang --help for usage");
    const parsed = parseValues(command, invocation.rawPositionals, invocation.rawOptions);
    if (command.kind === "local") {
      let result: unknown;
      try {
        result = await command.run(parsed, dependencies, io);
      } catch (error) {
        if (error instanceof CliUsageError) throw error;
        const message =
          command.path[0] === "daemon" || command.path[0] === "review-worker"
            ? serviceFailureMessage(error, command.path[0], dependencies.logger ?? new StructuredLogger())
            : localErrorMessage(error, command.path);
        if (error instanceof ControlError)
          return writeFailure(io, error.code, message, exitCodes[error.code], jsonOutput, error.diagnosticId);
        if (error instanceof ConfigError) return writeFailure(io, "USAGE", message, 2, jsonOutput);
        return writeFailure(io, "FAILED", message, 1, jsonOutput);
      }
      if (command.writesOutput) {
        if (command.text !== undefined && !jsonOutput) io.writeStdout(command.text(result));
        else writeSuccess(io, result, jsonOutput);
      }
      return 0;
    }

    const control = dependencies.control ?? dependencies.createControl?.(invocation.endpoint);
    if (control === undefined) throw new ControlError("UNAVAILABLE", "Control service is not configured");
    const result = await control.execute(command.operation, command.input(parsed));
    writeSuccess(io, result, jsonOutput);
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) return writeFailure(io, "USAGE", error.message, 2, jsonOutput);
    if (error instanceof ControlError)
      return writeFailure(io, error.code, error.message, exitCodes[error.code], jsonOutput, error.diagnosticId);
    if (error instanceof ConfigError) return writeFailure(io, "USAGE", error.message, 2, jsonOutput);
    return writeFailure(io, "FAILED", "Command failed", 1, jsonOutput);
  }
}

const localStorageRefusals: Readonly<Record<string, readonly string[]>> = {
  "repo bind-host": [
    "Legacy host binding requires an exact NULL binding, repository identity, receipt, operator and bounded reason",
    "Legacy host binding requires a canonical HTTPS GitHub host without a URL, path or credentials",
    "Legacy host binding repository does not exist",
    "Legacy host binding repository identity mismatch",
    "Legacy host binding receipt conflicts with the request or current host",
    "Legacy host binding repository is already bound",
    "Legacy host binding repository changed concurrently",
    "Legacy host binding policy reconciliation failed",
    "Legacy host binding cannot safely stop existing review work",
  ],
  "repo attest-publication": [
    "publisher user ID must be a canonical positive decimal string",
    "publisher requires a canonical HTTPS GitHub host",
    "Publisher ID attestation requires exact fence and bounded audit evidence",
    "Publisher ID attestation requires an exact unresolved fenced publication",
    "Publisher ID attestation identity digest mismatch",
    "Publisher ID attestation conflicts with retained v1 evidence",
    "Publisher ID attestation conflicts with prior provenance",
  ],
};

/**
 * Why a service process stopped. The error's own message is logged and printed:
 * it names the setting, file or account at fault, never a credential value, and
 * known token formats are redacted. A chained cause and the stack stay out.
 */
function serviceFailureMessage(error: unknown, service: "daemon" | "review-worker", logger: StructuredLogger): string {
  const { message } = redactLogFields({ message: error instanceof Error ? error.message : String(error) }) as {
    readonly message: string;
  };
  logger.error(`${service} failed`, { error: message });
  if (error instanceof Error && "code" in error && error.code === "EADDRINUSE")
    return "Listener address is already in use; check for another process using the configured address";
  return message;
}

function localErrorMessage(error: unknown, path: readonly string[]): string {
  // A configuration error names the setting, line or file at fault, never a value.
  if (error instanceof ConfigError || error instanceof GjcPresetError || error instanceof UpdateError)
    return error.message;
  // `update` and the `db` command it runs report the real cause of any failure: files, units and
  // commands (remote URLs without credentials).
  if ((path[0] === "update" || path[0] === "db" || path[0] === "worktree") && error instanceof Error)
    return error.message;
  if (error instanceof Error) {
    const known = localStorageRefusals[path.join(" ")]?.find((message) => message === error.message);
    if (known !== undefined) return known;
  }
  return "Local operation failed; check local configuration and service state";
}

function parseInvocation(argv: readonly string[]) {
  const args: string[] = [];
  const rawOptions = new Map<string, string>();
  const rawPositionals: string[] = [];
  let command: CommandDefinition | undefined;
  let jsonOutput = false;
  let endpoint: string | undefined;
  let endpointSeen = false;
  let hasHelpFlag = false;
  let error: CliUsageError | undefined;
  let globalError: CliUsageError | undefined;
  const fail = (message: string, global = false) => {
    if (global) globalError ??= new CliUsageError(message);
    else error ??= new CliUsageError(message);
  };
  // Continue after syntax errors to determine output mode, but never remove a
  // global from a command option's value slot and repair malformed adjacency.
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "--") {
      args.push(...argv.slice(index));
      rawPositionals.push(...argv.slice(index + 1));
      break;
    }
    if (token === "--json") {
      if (jsonOutput) fail("--json may be supplied only once", true);
      jsonOutput = true;
      continue;
    }
    if (token === "--endpoint") {
      if (endpointSeen) fail("Option --endpoint was supplied more than once", true);
      endpointSeen = true;
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        fail("Option --endpoint requires a URL", true);
      } else {
        endpoint = value;
        index += 1;
      }
      continue;
    }
    if (helpFlags.has(token)) {
      if (hasHelpFlag) fail("--help may be supplied only once", true);
      hasHelpFlag = true;
      continue;
    }
    // --version alone is the version command; after a command it is an unknown option.
    if (token === "--version" && args.length === 0) {
      args.push("version");
      command = findCommand(args);
      continue;
    }
    args.push(token);
    if (command === undefined) {
      command = findCommand(args[0] === "help" ? args.slice(1) : args);
      continue;
    }
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const definition = command.options.find((candidate) => candidate.name === name);
      if (definition === undefined) {
        fail(`Unknown option ${token}`);
        continue;
      }
      if (rawOptions.has(name)) fail(`Option --${name} was supplied more than once`);
      if (definition.flag === true) {
        rawOptions.set(name, "");
        continue;
      }
      const rawValue = argv[index + 1];
      if (rawValue === undefined || rawValue.startsWith("--")) {
        fail(`Option --${name} requires a value`);
      } else {
        rawOptions.set(name, rawValue);
        args.push(rawValue);
        index += 1;
      }
    } else if (token.startsWith("-") && !/^-\d+$/.test(token)) {
      // A negative number, such as a priority, is a value rather than an option.
      fail(`Unknown option ${token}`);
    } else {
      rawPositionals.push(token);
    }
  }
  return {
    args,
    command,
    rawOptions,
    rawPositionals,
    jsonOutput,
    endpoint,
    explicitHelp: args[0] === "help",
    hasHelpFlag,
    error,
    globalError,
  };
}

function parseValues(
  command: CommandDefinition,
  rawPositionals: readonly string[],
  rawOptions: ReadonlyMap<string, string>,
): ParsedArguments {
  const required = command.positionals.filter((definition) => definition.optional !== true).length;
  if (rawPositionals.length < required || rawPositionals.length > command.positionals.length) {
    throw new CliUsageError(
      `${command.usage}: expected ${required === command.positionals.length ? required : `${required} to ${command.positionals.length}`} positional argument(s), got ${rawPositionals.length}`,
    );
  }
  const parsedPositionals = rawPositionals.map((raw, index) =>
    command.positionals[index]!.parse(raw, `<${command.positionals[index]!.name}>`),
  );
  const parsedOptions: Record<string, unknown> = {};
  for (const definition of command.options) {
    const raw = rawOptions.get(definition.name);
    if (raw === undefined) continue;
    parsedOptions[definition.name] = definition.parse(raw, `--${definition.name}`);
  }
  const parsed = { positionals: parsedPositionals, options: parsedOptions };
  if (command.kind === "control") command.validate?.(parsed);
  return parsed;
}

function findCommand(args: readonly string[]): CommandDefinition | undefined {
  return [...commandDefinitions]
    .sort((left, right) => right.path.length - left.path.length)
    .find((command) => command.path.every((part, index) => args[index] === part));
}

function renderHelp(target: readonly string[], allowTrailing: boolean): string {
  if (target.length === 0) return renderTopLevelHelp();
  const exact = commandDefinitions
    .filter(
      (command) => command.path.length <= target.length && command.path.every((part, index) => target[index] === part),
    )
    .sort((left, right) => right.path.length - left.path.length)[0];
  if (exact !== undefined && (allowTrailing || exact.path.length === target.length)) return renderCommandHelp(exact);

  const namespace = commandDefinitions.filter(
    (command) => target.length < command.path.length && target.every((part, index) => command.path[index] === part),
  );
  if (
    namespace.length > 0 &&
    (allowTrailing || namespace.some((command) => command.path.length === target.length + 1))
  ) {
    const prefix = target.join(" ");
    const children = namespace
      .map((command) => command.path[target.length])
      .filter((value, index, values): value is string => value !== undefined && values.indexOf(value) === index);
    return `Usage: parang ${prefix} <command>\n\nCommands:\n${namespace
      .filter((command) => children.includes(command.path[target.length] ?? ""))
      .map((command) => `  ${command.usage.padEnd(92)} ${command.summary}`)
      .join("\n")}\n`;
  }
  throw new CliUsageError(`Unknown help topic: ${target.join(" ")}`);
}

function renderTopLevelHelp(): string {
  return `Usage: parang <command> [arguments]\n\nCommands:\n${commandDefinitions
    .filter((command) => command.hidden !== true)
    .map((command) => `  ${command.usage.padEnd(92)} ${command.summary}`)
    .join(
      "\n",
    )}\n\nGlobal options:\n  --json       Wrap command results in {ok:true,data} / {ok:false,error}. ok:true means the operation returned; inspect data.outcome/status for domain results such as live or pending.\n  --help, -h   Show help for a command or command group.\n  --version    Print the version and source revision.\n  --endpoint <url>  Run control operations on the remote daemon at this HTTPS URL instead of this host.\n\nOn the deployment host (the default):\n  Control operations run in this process against the deployment's own database, as the daemon runs them; no token, TLS or daemon connection.\n  PARANG_ENV_FILE      Environment file of the units (default ~/.config/parang/parang.env, when it exists); this shell's variables override it.\n  PARANG_DATABASE_PATH / PARANG_CONFIG_PATH  The database and configuration, normally from that file. The database is never created or migrated here.\n\nRemote daemon (--endpoint, or PARANG_CONTROL_URL set in this shell):\n  PARANG_CONTROL_TOKEN  Required bearer token for the daemon's /control/v1.\n  PARANG_CONTROL_URL   HTTPS base URL of the daemon. HTTP is rejected, including loopback.\n  PARANG_CONTROL_CA_FILE  Optional PEM CA file for a private daemon certificate. Server identity and hostname are always verified.\n  PARANG_TLS_CERT_FILE / PARANG_TLS_KEY_FILE  Configure both on the daemon for native HTTPS, or use an authenticated HTTPS reverse proxy.\n\nMutations are not automatically retried; inspect outcomes before repeating a command.\nExit codes: 0 success, 1 FAILED, 2 USAGE, 3 NOT_FOUND, 4 CONFLICT, 5 UNAUTHORIZED or UNAVAILABLE.\n\nRun parang help <command> for full command options and behavior.\n`;
}

function renderCommandHelp(command: CommandDefinition): string {
  const lines = [`Usage: parang ${command.usage}`, "", command.summary];
  lines.push(...command.details);
  if (command.positionals.length > 0) {
    lines.push("", "Arguments:");
    for (const definition of command.positionals)
      lines.push(
        `  ${definition.optional ? `[${definition.name}]` : `<${definition.name}>`}  ${definition.description}`,
      );
  }
  if (command.options.length > 0) {
    lines.push("", "Options:");
    for (const definition of command.options) {
      const display =
        definition.flag === true ? `--${definition.name}` : `--${definition.name} <${definition.valueName}>`;
      lines.push(`  ${display.padEnd(42)} ${definition.description}`);
    }
  }
  lines.push("", "Global options: --json, --help, --endpoint <url>");
  lines.push(
    "Use -- before literal positional arguments beginning with a dash; put all options before that separator.",
  );
  return `${lines.join("\n")}\n`;
}

function writeSuccess(io: CliIo, data: unknown, jsonOutput: boolean): void {
  const value = data === undefined ? null : data;
  io.writeStdout(jsonOutput ? `${JSON.stringify({ ok: true, data: value })}\n` : `${JSON.stringify(value, null, 2)}\n`);
}
function writeFailure(
  io: CliIo,
  code: ControlErrorCode,
  message: string,
  exitCode: number,
  jsonOutput: boolean,
  diagnosticId?: string,
): number {
  if (jsonOutput)
    io.writeStderr(
      `${JSON.stringify({ ok: false, error: { code, message, ...(diagnosticId === undefined ? {} : { diagnosticId }) } })}\n`,
    );
  else io.writeStderr(`${code}: ${message}${diagnosticId === undefined ? "" : ` [diagnostic ${diagnosticId}]`}\n`);
  return exitCode;
}
async function runStorageCommand(
  name: string,
  options: Readonly<Record<string, unknown>>,
  api: RepositoryHostBindingCliApi,
): Promise<unknown> {
  const values = options as Readonly<Record<string, string>>;
  if (name === "recovery-list") {
    let afterActionId: string | undefined;
    if (values.cursor !== undefined) {
      const cursor = values.cursor;
      if (cursor.length > 4096 || !/^v1\.[A-Za-z0-9_-]+$/.test(cursor))
        throw new CliUsageError("--cursor must be a valid recovery-list cursor");
      const encoded = cursor.slice(3);
      const bytes = Buffer.from(encoded, "base64url");
      afterActionId = bytes.toString("utf8");
      if (
        bytes.toString("base64url") !== encoded ||
        Buffer.from(afterActionId, "utf8").compare(bytes) !== 0 ||
        afterActionId.length === 0 ||
        /[\u0000-\u001f\u007f]/.test(afterActionId)
      )
        throw new CliUsageError("--cursor must be a valid recovery-list cursor");
    }
    if (!api.listLegacyPublicationPublisherAttestationCandidatesV2)
      throw new ControlError("UNAVAILABLE", "Legacy publisher inspection is not configured");
    const rows = await api.listLegacyPublicationPublisherAttestationCandidatesV2(101, afterActionId);
    const candidates = rows.slice(0, 100);
    const nextCursor =
      rows.length > 100 ? `v1.${Buffer.from(candidates[99]!.actionId, "utf8").toString("base64url")}` : null;
    return { candidates, nextCursor };
  }

  const required = storageOptions[name as "bind-host" | "attest-publication"];
  for (const key of required) {
    const value = values[key];
    const optional = key === "legacy-receipt-id" || key === "pre-post-receipt-id";
    if (value === undefined && optional) continue;
    if (value === undefined || value === "") throw new CliUsageError(`--${key} is required`);
    const limit =
      key === "reason" || key === "evidence-reference" ? 2_000 : key === "host" || key === "publisher-host" ? 255 : 256;
    if (
      value.trim() !== value ||
      value.startsWith("--") ||
      /[\u0000-\u001f\u007f]/.test(value) ||
      Buffer.byteLength(value) > limit
    )
      throw new CliUsageError(
        `--${key} must be a non-empty, bounded value without surrounding whitespace or control characters`,
      );
  }
  if (name === "bind-host") {
    if (values.provider !== "github") throw new CliUsageError("--provider must be github");
    if (!api.bindLegacyRepositoryHostV1) throw new ControlError("UNAVAILABLE", "Legacy host binding is not configured");
    const binding = await api.bindLegacyRepositoryHostV1({
      repositoryId: values.id!,
      expectedIdentity: { id: values.id!, provider: "github", externalId: values["external-id"]! },
      fromHost: null,
      toHost: values.host!,
      operator: values.operator!,
      reason: values.reason!,
      requestReceiptId: values["receipt-id"]!,
    });
    return { binding };
  }
  for (const key of ["identity-digest", "body-digest"])
    if (!/^[0-9a-f]{64}$/.test(values[key]!)) throw new CliUsageError(`--${key} must be a lowercase SHA-256 digest`);
  if (values.target !== "formal_review" && values.target !== "pr_comment")
    throw new CliUsageError("--target must be formal_review or pr_comment");
  if (values.protocol !== "github_review_v1") throw new CliUsageError("--protocol must be github_review_v1");
  if (!/^[1-9][0-9]*$/.test(values["publisher-user-id"]!))
    throw new CliUsageError("--publisher-user-id must be a canonical positive decimal account ID");
  if (!isGitHubPublicationLogin(values["publisher-login"]!))
    throw new CliUsageError("--publisher-login must be a valid GitHub login");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(values["receipt-id"]!))
    throw new CliUsageError("--receipt-id must be an audit receipt identifier");
  if (!api.attestLegacyPublicationPublisherV2)
    throw new ControlError("UNAVAILABLE", "Legacy publisher attestation is not configured");
  const attestation = await api.attestLegacyPublicationPublisherV2({
    intentId: values["intent-id"]!,
    actionId: values["action-id"]!,
    identityDigest: values["identity-digest"]!,
    actionKey: values["action-key"]!,
    bodyDigest: values["body-digest"]!,
    publicationTarget: values.target,
    publicationProtocol: values.protocol,
    marker: values.marker!,
    postFencedAt: values["post-fenced-at"]!,
    publisherUserId: values["publisher-user-id"]!,
    ...(values["legacy-receipt-id"] === undefined ? {} : { legacyReceiptId: values["legacy-receipt-id"] }),
    ...(values["pre-post-receipt-id"] === undefined ? {} : { prePostReceiptId: values["pre-post-receipt-id"] }),
    publisherLogin: values["publisher-login"]!,
    publisherHost: values["publisher-host"]!,
    operator: values.operator!,
    reason: values.reason!,
    evidenceReference: values["evidence-reference"]!,
    requestReceiptId: values["receipt-id"]!,
  });
  return { attestation };
}

class CliUsageError extends Error {}
