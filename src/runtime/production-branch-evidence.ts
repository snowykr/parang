import type { JsonValue } from "../contracts/canonical.js";
import type { GhGateway, PullRequestData } from "../github-user/gh-gateway.js";
import { GhApiError } from "../github-user/gh-gateway-repository.js";

function expectedNotFound(error: unknown): boolean {
  return error instanceof GhApiError && (error.exitCode === 404 || /\b404\b|not found/i.test(error.stderr));
}

export async function observeBranchProtectionEvidence(
  gateway: GhGateway,
  owner: string,
  repository: string,
  defaultBranch: string,
  pr: PullRequestData,
): Promise<JsonValue> {
  const baseRefName = pr.baseRefName ?? defaultBranch;
  const encodedBaseRefName = encodeURIComponent(baseRefName);
  const classicPromise = gateway
    .run(["api", `repos/${owner}/${repository}/branches/${encodedBaseRefName}/protection`, "--method", "GET"])
    .then((result) => JSON.parse(result.stdout) as JsonValue)
    .catch((error: unknown) => {
      if (expectedNotFound(error)) return null;
      throw error;
    });
  const rulesetsPromise = gateway
    .run([
      "api",
      `repos/${owner}/${repository}/rules/branches/${encodedBaseRefName}?per_page=100`,
      "--method",
      "GET",
      "--paginate",
      "--slurp",
    ])
    .then((result) => JSON.parse(result.stdout) as JsonValue);
  const [classic, rulesets] = await Promise.all([classicPromise, rulesetsPromise]);
  return { baseRefName, classic, rulesets };
}
