import type { GitHubUserIdentity, GitHubWebhook, RepositoryPreflight } from "./gh-gateway.js";
import { array, boolean, number, object, parseJson, slurpedPaginatedArray, string } from "./gh-gateway-json.js";
import { type CommandResult, type CommandRunner, repositorySlug } from "./types.js";

type Run = (args: readonly string[], stdin?: string | Uint8Array) => Promise<CommandResult>;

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

function hasPolicyWebhookEvents(events: unknown): boolean {
  if (!Array.isArray(events) || !events.every((event) => typeof event === "string")) {
    throw new TypeError("GitHub webhook events must be an array of strings");
  }
  return webhookEvents.every((event) => events.includes(event));
}

export async function createPullRequestWebhook(
  run: Run,
  runner: CommandRunner,
  env: Readonly<Record<string, string | undefined>>,
  repository: Readonly<{ owner: string; name: string }>,
  url: string,
  secret: string,
): Promise<GitHubWebhook> {
  const slug = repositorySlug({ owner: repository.owner, repo: repository.name });
  const body = JSON.stringify({
    name: "web",
    active: true,
    events: webhookEvents,
    config: { url, secret, content_type: "json" },
  });
  const hooks = slurpedPaginatedArray(
    (await run(["api", `repos/${slug}/hooks?per_page=100`, "--method", "GET", "--paginate", "--slurp"])).stdout,
    "gh hooks JSON must be a slurped array",
  ).map(object);
  const matching = hooks.filter((hook) => {
    const config = object(hook.config);
    if (config.url !== url) return false;
    hasPolicyWebhookEvents(hook.events);
    return true;
  });
  if (matching.length > 1) throw new Error("Multiple matching pull request webhooks require manual reconciliation");
  const existing = matching[0];
  const args =
    existing === undefined
      ? ["api", `repos/${slug}/hooks`, "--method", "POST", "--input", "-"]
      : ["api", `repos/${slug}/hooks/${number(existing.id, "id")}`, "--method", "PATCH", "--input", "-"];
  void runner;
  void env;
  const result = await run(args, body);
  if (result.exitCode !== 0)
    throw new Error(
      existing === undefined ? "gh failed to create pull request webhook" : "gh failed to update pull request webhook",
    );
  return parseWebhook(parseJson(result.stdout));
}
