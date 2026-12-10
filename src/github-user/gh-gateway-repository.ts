import type { GitHubUserIdentity, GitHubWebhook, RepositoryPreflight } from "./gh-gateway.js";
import { array, boolean, number, object, parseJson, slurpedPaginatedArray, string } from "./gh-gateway-json.js";
import { classifyGhError, GhRateLimitedError } from "./rate-limit.js";
import { type CommandResult, repositorySlug } from "./types.js";

export type ObserveGhRequestFailure = (error: unknown, dispatched: boolean) => void;
type Run = (
  args: readonly string[],
  stdin?: string | Uint8Array,
  observeFailure?: ObserveGhRequestFailure,
) => Promise<CommandResult>;

export class GhApiError extends Error {
  constructor(
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly stdout = "",
  ) {
    super(`gh failed (${exitCode === null ? "unknown" : exitCode}): ${stderr}`);
  }
}

/** A GitHub read refused as missing, which GitHub also answers for a resource the account cannot see. */
/** GitHub answered HTTP 404, as gh reports it ("(HTTP 404)" or "HTTP 404:"); a 404 elsewhere, such as a pull request number, is not one. */
export function isGhNotFound(error: unknown): boolean {
  return error instanceof GhApiError && (error.exitCode === 404 || /\bHTTP 404\b/.test(error.stderr));
}

/** `gh pr view` reports a missing pull request or repository as a GraphQL resolution error rather than a 404. */
export function isGhPullRequestNotFound(error: unknown): boolean {
  return (
    isGhNotFound(error) ||
    (error instanceof GhApiError && /Could not resolve to a (PullRequest|Repository)\b/.test(error.stderr))
  );
}

export async function preflightRepository(
  run: Run,
  verifyUser: (expectedLogin?: string) => Promise<GitHubUserIdentity>,
  repository: Readonly<{ owner: string; name: string; defaultBranch: string }>,
  expectedLogin?: string,
): Promise<RepositoryPreflight> {
  const slug = repositorySlug({ owner: repository.owner, repo: repository.name });
  const identity = await verifyUser(expectedLogin);
  const settings = object(parseJson((await run(["api", `repos/${slug}`, "--method", "GET"])).stdout));
  if (string(settings.default_branch, "default_branch") !== repository.defaultBranch)
    throw new Error("Configured default branch does not match GitHub repository");
  const permission = object(
    parseJson(
      (await run(["api", `repos/${slug}/collaborators/${identity.login}/permission`, "--method", "GET"])).stdout,
    ),
  );
  if (string(permission.permission, "permission") !== "admin")
    throw new Error("GitHub USER credential must have admin repository authority");
  let protection: Record<string, unknown> | undefined;
  try {
    protection = object(
      parseJson(
        (
          await run([
            "api",
            `repos/${slug}/branches/${encodeURIComponent(repository.defaultBranch)}/protection`,
            "--method",
            "GET",
          ])
        ).stdout,
      ),
    );
  } catch (error) {
    if (!isGhNotFound(error)) throw error;
  }
  const rules = slurpedPaginatedArray(
    (
      await run([
        "api",
        `repos/${slug}/rules/branches/${encodeURIComponent(repository.defaultBranch)}?per_page=100`,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
      ])
    ).stdout,
    "GitHub branch rules returned an unexpected slurped JSON shape",
  );
  const requiredChecks = new Set<string>();
  const addClassicChecks = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const contexts = (value as Record<string, unknown>).contexts;
    if (!Array.isArray(contexts) || contexts.some((context) => typeof context !== "string")) return false;
    for (const context of contexts) requiredChecks.add(context);
    return true;
  };
  if (
    protection !== undefined &&
    protection.required_status_checks !== null &&
    !addClassicChecks(protection.required_status_checks)
  )
    throw new Error("Branch protection required status checks have an invalid shape");
  for (const entry of rules) {
    const rule = object(entry);
    if (rule.type !== "required_status_checks") continue;
    const configured = object(rule.parameters).required_status_checks;
    if (
      !Array.isArray(configured) ||
      configured.some(
        (check) =>
          check === null ||
          typeof check !== "object" ||
          Array.isArray(check) ||
          typeof (check as Record<string, unknown>).context !== "string",
      )
    )
      throw new Error("Branch rule required status checks have an invalid shape");
    for (const check of configured) requiredChecks.add((check as Record<string, unknown>).context as string);
  }
  if (requiredChecks.size === 0)
    throw new Error("Branch protection or branch rules must declare required CI status checks");
  return { login: identity.login, defaultBranch: repository.defaultBranch, requiredChecks: [...requiredChecks] };
}

export function parseWebhook(value: unknown): GitHubWebhook {
  const webhook = object(value);
  return {
    id: number(webhook.id, "id"),
    active: boolean(webhook.active, "active"),
    url: string(object(webhook.config).url, "config.url"),
    events: array(webhook.events, "gh JSON field events must be an array").map((event) => string(event, "events")),
  };
}

export const webhookEvents = ["pull_request", "pull_request_review", "check_run", "check_suite"] as const;

export function hasExactWebhookEvents(events: readonly string[]): boolean {
  return events.length === webhookEvents.length && webhookEvents.every((event) => events.includes(event));
}

export function webhookHttpStatus(error: unknown): string | undefined {
  return error instanceof GhApiError ? /\bHTTP (401|403|404)\b/.exec(error.stderr)?.[1] : undefined;
}

export class GhWebhookRequestError extends Error {
  constructor(operation: "list" | "create" | "update", error: unknown) {
    const status = webhookHttpStatus(error);
    super(
      status === undefined
        ? `gh failed to ${operation} pull request webhook`
        : `GitHub refused to ${operation} pull request webhook (HTTP ${status}; check repository admin access)`,
    );
  }
}

async function runWebhook(
  run: Run,
  operation: "list" | "create" | "update",
  args: readonly string[],
  body?: string,
  observeFailure?: ObserveGhRequestFailure,
): Promise<CommandResult> {
  try {
    const result = await run(args, body, observeFailure);
    if (result.exitCode !== 0) throw new GhApiError(result.exitCode, result.stderr, result.stdout);
    return result;
  } catch (error) {
    const limited = classifyGhError(error);
    if (limited !== undefined) throw new GhRateLimitedError(limited.kind, limited.retryAtMs);
    // GitHub or gh can echo request data. Surface only a known status, never the raw response.
    throw new GhWebhookRequestError(operation, error);
  }
}

export interface WebhookMutationGuards {
  reserveMutation(targetHookId: number | null): { retain(hookId: number): void; reject(): void };
  assertCanPatchTracked(): void;
}

function parseWebhookMutationResponse(stdout: string): { status: number; body: string } | undefined {
  const boundary = /\r?\n\r?\n/.exec(stdout.slice(0, 16_384));
  if (boundary === null) return undefined;
  const headers = stdout.slice(0, boundary.index);
  const status = /^HTTP\/\d(?:\.\d)? (\d{3})(?: [^\r\n]*)?\r?\n/.exec(headers)?.[1];
  if (status === undefined || !/^x-github-request-id: [a-z0-9:]+\r?$/im.test(headers)) return undefined;
  return { status: Number(status), body: stdout.slice(boundary.index + boundary[0].length) };
}

function webhookMutationWasRejected(error: unknown): boolean {
  if (!(error instanceof GhApiError)) return false;
  const response = parseWebhookMutationResponse(error.stdout);
  if (response === undefined || ![400, 401, 403, 404, 422].includes(response.status)) return false;
  try {
    return typeof object(parseJson(response.body)).message === "string";
  } catch {
    return false;
  }
}

export async function createPullRequestWebhook(
  run: Run,
  repository: Readonly<{ owner: string; name: string; webhookId?: number }>,
  url: string,
  secret: string,
  guards?: WebhookMutationGuards,
  hostname?: string,
): Promise<GitHubWebhook> {
  const tracked = repository.webhookId === undefined ? undefined : { id: repository.webhookId, secretApplied: false };
  return (await reconcilePullRequestWebhook(run, repository, url, secret, tracked, guards, hostname)).hook;
}

async function listRepositoryWebhooks(
  run: Run,
  endpoint: string,
  hostnameArgs: readonly string[] = [],
): Promise<readonly Record<string, unknown>[]> {
  const result = await runWebhook(run, "list", [
    "api",
    `${endpoint}?per_page=100`,
    "--method",
    "GET",
    "--paginate",
    "--slurp",
    ...hostnameArgs,
  ]);
  const message = "gh hooks JSON must contain at least one slurped page";
  const pages = array(parseJson(result.stdout), message);
  if (pages.length === 0) throw new Error(message);
  return pages.flatMap((page) =>
    array(page, message).map((value) => {
      const hook = object(value);
      if (number(hook.id, "id") < 1) throw new Error("GitHub webhook ID must be positive");
      return hook;
    }),
  );
}

export async function removePullRequestWebhooks(
  run: Run,
  repository: Readonly<{ owner: string; name: string }>,
  hookId: number,
  hostname?: string,
): Promise<void> {
  if (!Number.isSafeInteger(hookId) || hookId < 1)
    throw new TypeError("GitHub webhook ID must be a positive safe integer");
  const endpoint = `repos/${repositorySlug({ owner: repository.owner, repo: repository.name })}/hooks`;
  const hostnameArgs = hostname === undefined ? [] : ["--hostname", hostname];
  try {
    await run(["api", `${endpoint}/${hookId}`, "--method", "DELETE", ...hostnameArgs]);
  } catch (error) {
    // A 404 can mask revoked access. Only a successful authorized list can confirm absence.
    if (
      !isGhNotFound(error) ||
      (await listRepositoryWebhooks(run, endpoint, hostnameArgs)).some((hook) => hook.id === hookId)
    )
      throw error;
  }
}

export async function reconcilePullRequestWebhook(
  run: Run,
  repository: Readonly<{ owner: string; name: string }>,
  url: string,
  secret: string,
  previous?: Readonly<{ id: number; secretApplied: boolean }>,
  guards?: WebhookMutationGuards,
  hostname?: string,
): Promise<{ readonly hook: GitHubWebhook; readonly applied: boolean }> {
  const endpoint = `repos/${repositorySlug({ owner: repository.owner, repo: repository.name })}/hooks`;
  const hostnameArgs = hostname === undefined ? [] : ["--hostname", hostname];
  const hooks = await listRepositoryWebhooks(run, endpoint, hostnameArgs);
  const tracked = previous === undefined ? undefined : hooks.find((hook) => hook.id === previous.id);
  const matching = hooks.filter((hook) => object(hook.config).url === url);
  if (matching.length > 1 || (tracked !== undefined && matching[0] !== undefined && matching[0] !== tracked))
    throw new Error("Multiple matching pull request webhooks require manual reconciliation");
  const existing = tracked ?? matching[0];
  if (existing !== undefined) {
    if (!Array.isArray(existing.events) || !existing.events.every((event) => typeof event === "string"))
      throw new TypeError("GitHub webhook events must be an array of strings");
    // Only a successful local application establishes the secret. The list never does.
    if (
      tracked !== undefined &&
      previous?.secretApplied === true &&
      tracked.active === true &&
      object(tracked.config).url === url &&
      object(tracked.config).content_type === "json" &&
      hasExactWebhookEvents(existing.events)
    )
      return { hook: parseWebhook(tracked), applied: false };
  }
  const body = JSON.stringify({
    name: "web",
    active: true,
    events: webhookEvents,
    config: { url, secret, content_type: "json" },
  });
  const existingId = existing === undefined ? undefined : number(existing.id, "id");
  if (existingId !== undefined && (!Number.isSafeInteger(existingId) || existingId < 1))
    throw new TypeError("GitHub webhook ID must be a positive safe integer");
  if (tracked !== undefined) guards?.assertCanPatchTracked();
  // A URL match does not confer custody unless the exact adoption receipt is validated.
  const attempt = tracked === undefined ? guards?.reserveMutation(existingId ?? null) : undefined;
  const creating = existingId === undefined;
  const includeReceipt = creating || attempt !== undefined;
  const args = [
    "api",
    creating ? endpoint : `${endpoint}/${existingId}`,
    "--method",
    creating ? "POST" : "PATCH",
    "--input",
    "-",
    ...(includeReceipt ? ["--include"] : []),
    ...hostnameArgs,
  ];
  const result = await runWebhook(
    run,
    creating ? "create" : "update",
    args,
    body,
    attempt === undefined
      ? undefined
      : (error, dispatched) => {
          if (!dispatched || webhookMutationWasRejected(error)) attempt.reject();
        },
  );
  const response = includeReceipt ? parseWebhookMutationResponse(result.stdout) : undefined;
  if (creating && response?.status !== 201) throw new Error("GitHub webhook create receipt lacks HTTP 201");
  if (!creating && includeReceipt && response?.status !== 200)
    throw new Error("GitHub webhook adoption receipt lacks HTTP 200");
  const receipt = object(parseJson(response?.body ?? result.stdout));
  if (existingId === undefined) {
    const id = number(receipt.id, "id");
    if (id < 1 || id === previous?.id || hooks.some((hook) => hook.id === id))
      throw new Error("GitHub webhook create receipt contradicts the observed hook identities");
    attempt?.retain(id);
  }
  const hook = parseWebhook(receipt);
  if (
    (existingId !== undefined && hook.id !== existingId) ||
    !hook.active ||
    hook.url !== url ||
    object(receipt.config).content_type !== "json" ||
    !hasExactWebhookEvents(hook.events)
  )
    throw new Error("GitHub webhook mutation did not return the requested configuration");
  if (existingId !== undefined) attempt?.retain(hook.id);
  return { hook, applied: true };
}
