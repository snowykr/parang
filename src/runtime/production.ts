import type { JsonValue } from "../contracts/canonical.js";
import type { ParangConfig, RepositoryConfig } from "../config/types.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { createHttpAdapters } from "../providers/http-adapters.js";
import type { ProviderAdapterMap, ProviderCredentials } from "../providers/types.js";
import type { ReviewJob, Repositories, Verdict } from "../storage/repositories.js";
import type { CiObservation } from "../workers/ci-gate.js";
import type { DaemonRuntime } from "../cli/main.js";
import { StructuredLogger } from "../observability/logger.js";
import { reconcileMerge } from "../workers/reconciler.js";
import { bunCommandRunner, githubHost, passed, required, storedReviewConfigId } from "./production-command.js";
import { internalProductionReviewExecutor } from "./production-executor.js";
import { publishReview } from "../workers/publication.js";
export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";
export { persistEvidence } from "./production-evidence.js";
export { internalProductionReviewExecutor } from "./production-executor.js";
export interface ProductionReviewExecutor { execute(job: ReviewJob, context: ProductionReviewContext): Promise<{ readonly verdict: Verdict; readonly detail: JsonValue }>; }
export interface ProductionReviewContext {
  readonly config: ParangConfig; readonly repositories: Repositories; readonly gateway: GhGateway;
  readonly credential: GitHubUserCredential; readonly adapters: ProviderAdapterMap; readonly credentials: ProviderCredentials;
  readonly runner: CommandRunner; readonly workspaceRoot: string; readonly evidenceRoot?: string;
}
export interface ProductionRuntimeOptions { readonly config: ParangConfig; readonly repositories: Repositories; readonly runner?: CommandRunner; readonly environment?: Readonly<Record<string, string | undefined>>; }
const providerEnvironment: Readonly<Record<keyof ProviderCredentials, string>> = { codex_oauth: "PARANG_CODEX_OAUTH_TOKEN", kimi_code_oauth: "PARANG_KIMI_CODE_OAUTH_TOKEN", opencode_go_api: "PARANG_OPENCODE_GO_API_TOKEN", openrouter_api: "PARANG_OPENROUTER_API_TOKEN" };
/** Creates the only daemon runtime permitted in production: authenticated GitHub and frozen internal review routes are mandatory. */
export async function createProductionRuntime(options: ProductionRuntimeOptions): Promise<DaemonRuntime> {
  const environment = options.environment ?? process.env;
  const host = githubHost(options.config.providers.github?.apiUrl);
  const credential: GitHubUserCredential = { kind: "github_user", token: required(environment, "PARANG_GITHUB_USER_TOKEN"), ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }), ...(host === undefined ? {} : { host }) };
  const credentials = Object.fromEntries(Object.entries(providerEnvironment).map(([provider, name]) => [provider, { value: required(environment, name) }])) as ProviderCredentials;
  const runner = options.runner ?? bunCommandRunner;
  const gateway = createGhGateway(credential, runner, environment);
  await gateway.verifyUser(credential.login);
  const context: ProductionReviewContext = { config: options.config, repositories: options.repositories, gateway, credential, adapters: createHttpAdapters(), credentials, runner, workspaceRoot: required(environment, "PARANG_WORKSPACE_ROOT"), evidenceRoot: required(environment, "PARANG_EVIDENCE_ROOT") };
  return {
    async refreshCi(repository: RepositoryConfig, pullRequestNumber: number, headSha: string): Promise<CiObservation | undefined> {
      if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
      const pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
      if (pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
      const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
      return { repositoryId: repository.id, pullRequestNumber, headSha, status: passed(checks) ? "PASSED" : checks.some((check) => check.bucket === "fail" || check.bucket === "FAIL") ? "FAILED" : "PENDING", baseSha: pr.baseRefOid, reviewConfigId: storedReviewConfigId(repository) };
    },
    async reconcileAmbiguousMerge(repository, pullRequestNumber, headSha): Promise<void> {
      await reconcileMerge({ repositories: options.repositories, repositoryId: repository.id, pr: { owner: repository.owner, repo: repository.name, number: pullRequestNumber }, observe: async (pr) => { const observed = await gateway.getPullRequest(pr); return { state: observed.state === "MERGED" ? "MERGED" : observed.state === "OPEN" ? "OPEN" : observed.state === "CLOSED" ? "CLOSED" : "UNKNOWN", headSha }; } });
    },
    async reconcileAmbiguousPublication(repository, pullRequestNumber, headSha, verdict): Promise<void> {
      const body = publicationBody(options.repositories.getCompletedReviewDetail(repository.id, pullRequestNumber, headSha));
      await publishReview(verdict, {
        repositories: options.repositories,
        repositoryId: repository.id,
        gateway,
        isCurrent: async () => {
          const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
          return observed.state === "OPEN" && observed.headRefOid.toLowerCase() === headSha.toLowerCase();
        },
        pr: { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha },
        body,
      });
    },
    executeReview: async (job) => internalProductionReviewExecutor.execute(job, context),
    diagnose: ({ component, error }) => new StructuredLogger().error("production daemon worker failed", { component, error }),
  };
}

function publicationBody(detail: JsonValue | undefined): string {
  if (detail === undefined || detail === null || Array.isArray(detail) || typeof detail !== "object") throw new Error("Completed review has no durable publication detail");
  const body = (detail as Readonly<Record<string, JsonValue>>).publicationBody;
  if (typeof body !== "string" || body.length === 0) throw new Error("Completed review has no durable publication body");
  return body;
}
