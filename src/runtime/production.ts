import type { PiRuntimeContext } from "../cli/daemon/run.js";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import type { ParangConfig, RepositoryConfig } from "../config/types.js";
import { createGhGateway, type GhGateway } from "../github-user/gh-gateway.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { createHttpAdapters } from "../providers/http-adapters.js";
import { createPiCodexAdapter } from "../providers/pi-adapter.js";
import type { ProviderAdapterMap, ProviderCredentials } from "../providers/types.js";
import type { ReviewJob, Repositories, Verdict } from "../storage/repositories.js";
import type { CiObservation } from "../workers/ci-gate.js";
import type { DaemonRuntime } from "../cli/main.js";
import { StructuredLogger } from "../observability/logger.js";
import { reconcileMerge } from "../workers/reconciler.js";
import { bunCommandRunner, githubHost, passed, required, storedReviewConfigId } from "./production-command.js";
import { internalProductionReviewExecutor } from "./production-executor.js";
import { publishReview } from "../workers/publication.js";
import { renderCiFailureReview } from "../review/renderer.js";
import { dismissRequestChanges, findPublishedVerdict } from "../github-user/publisher.js";
export { bunCommandRunner, MAX_COMMAND_STDIN_BYTES } from "./production-command.js";
export { persistEvidence } from "./production-evidence.js";
export { internalProductionReviewExecutor } from "./production-executor.js";
export interface ProductionReviewExecutor { execute(job: ReviewJob, context: ProductionReviewContext): Promise<{ readonly verdict: Verdict; readonly detail: JsonValue }>; }
export interface ProductionPiContext {
  readonly approvalDigest: string;
  readonly packageDigest: string;
  readonly profileDigest: string;
  readonly profile: "pi-v1";
  readonly credential: string;
  readonly eligibleRepositoryIds: readonly string[];
  readonly createAdapter: () => import("../providers/types.js").ProviderAdapter;
}
export interface ProductionReviewContext {
  readonly config: ParangConfig; readonly repositories: Repositories; readonly gateway: GhGateway;
  readonly credential: GitHubUserCredential; readonly adapters: ProviderAdapterMap; readonly credentials: ProviderCredentials;
  readonly runner: CommandRunner; readonly workspaceRoot: string; readonly evidenceRoot?: string;
  readonly pi?: ProductionPiContext;
}
export interface ProductionRuntimeOptions {
  readonly config: ParangConfig; readonly repositories: Repositories; readonly runner?: CommandRunner;
  readonly environment?: Readonly<Record<string, string | undefined>>; readonly pi?: PiRuntimeContext;
}
const providerEnvironment: Readonly<Record<keyof ProviderCredentials, string>> = { codex_oauth: "PARANG_CODEX_OAUTH_TOKEN", kimi_code_oauth: "PARANG_KIMI_CODE_OAUTH_TOKEN", opencode_go_api: "PARANG_OPENCODE_GO_API_TOKEN", openrouter_api: "PARANG_OPENROUTER_API_TOKEN" };
export function configuredProviderCredentials(environment: Readonly<Record<string, string | undefined>>): ProviderCredentials {
  const credentials: ProviderCredentials = {};
  const accountId = environment.PARANG_CODEX_ACCOUNT_ID?.trim();
  for (const [provider, name] of Object.entries(providerEnvironment) as [keyof ProviderCredentials, string][]) {
    const value = environment[name]?.trim();
    if (value === undefined || value === "") continue;
    credentials[provider] = provider === "codex_oauth" && accountId !== undefined && accountId !== ""
      ? { value, accountId }
      : { value };
  }
  if (Object.keys(credentials).length === 0) throw new Error("At least one provider credential must be set");
  return credentials;
}

/** Creates the only daemon runtime permitted in production: authenticated GitHub and frozen internal review routes are mandatory. */
export async function createProductionRuntime(options: ProductionRuntimeOptions): Promise<DaemonRuntime> {
  const environment = options.environment ?? process.env;
  const host = githubHost(options.config.providers.github?.apiUrl);
  const credential: GitHubUserCredential = { kind: "github_user", token: required(environment, "PARANG_GITHUB_USER_TOKEN"), ...(environment.PARANG_GITHUB_USER_LOGIN === undefined ? {} : { login: environment.PARANG_GITHUB_USER_LOGIN }), ...(host === undefined ? {} : { host }) };
  const credentials = configuredProviderCredentials(environment);
  const runner = options.runner ?? bunCommandRunner;
  const gateway = createGhGateway(credential, runner, environment);
  await gateway.verifyUser(credential.login);
  const pi = options.pi === undefined ? undefined : Object.freeze({
    approvalDigest: options.pi.approvalDigest,
    packageDigest: options.pi.packageDigest,
    profileDigest: options.pi.profileDigest,
    profile: options.pi.profile,
    credential: options.pi.credential,
    eligibleRepositoryIds: Object.freeze([...options.pi.eligibleRepositoryIds]),
    createAdapter: createPiCodexAdapter,
  });
  const context: ProductionReviewContext = { config: options.config, repositories: options.repositories, gateway, credential, adapters: createHttpAdapters(), credentials, runner, workspaceRoot: required(environment, "PARANG_WORKSPACE_ROOT"), evidenceRoot: required(environment, "PARANG_EVIDENCE_ROOT"), ...(pi === undefined ? {} : { pi }) };
  const refreshCi = async (repository: RepositoryConfig, pullRequestNumber: number, headSha: string): Promise<CiObservation | undefined> => {
    if (repository.provider !== "github") throw new TypeError(`Unsupported production provider ${repository.provider}`);
    const pr = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (pr.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
    if (pr.state === "CLOSED" || pr.state === "MERGED") {
      return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
    }
    if (pr.state !== "OPEN") return undefined;
    const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    const observed = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: pullRequestNumber });
    if (observed.headRefOid.toLowerCase() !== headSha.toLowerCase()) return undefined;
    if (observed.state === "CLOSED" || observed.state === "MERGED") {
      return { repositoryId: repository.id, pullRequestNumber, headSha, status: "CANCELLED" };
    }
    if (observed.state !== "OPEN") return undefined;
    return {
      repositoryId: repository.id,
      pullRequestNumber,
      headSha,
      status: passed(checks) ? "PASSED" : checks.some((check) => check.bucket === "fail" || check.bucket === "FAIL") ? "FAILED" : "PENDING",
      baseSha: observed.baseRefOid,
      reviewConfigId: storedReviewConfigId(repository),
      failedChecks: checks.filter((check) => check.bucket === "fail" || check.bucket === "FAIL").map((check) => ({ name: check.name, state: check.state, bucket: check.bucket, ...(check.link === null ? {} : { link: check.link }) })),
    };
  };
  const publishCiFailure = async (observation: CiObservation): Promise<void> => {
    const repository = options.repositories.getEnabledRepository(observation.repositoryId);
    if (!repository || observation.baseSha === undefined) return;
    const failedChecks = observation.failedChecks ?? [];
    const body = renderCiFailureReview({
      reviewedHeadSha: observation.headSha,
      baseSha: observation.baseSha,
      failedChecks,
      evidenceDigest: sha256Hex(canonicalizeJson(failedChecks as unknown as JsonValue)),
      marker: `ci-failure:${observation.headSha}`,
    });
    await publishReview("REQUEST_CHANGES", {
      repositories: options.repositories,
      repositoryId: repository.id,
      gateway,
      isCurrent: async () => {
        const before = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        if (before.state !== "OPEN" || before.headRefOid.toLowerCase() !== observation.headSha.toLowerCase()) return false;
        const checks = await gateway.getPullRequestChecks({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        const after = await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber });
        return after.state === "OPEN" && after.headRefOid.toLowerCase() === observation.headSha.toLowerCase()
          && checks.some((check) => check.bucket === "fail" || check.bucket === "FAIL");
      },
      pr: { owner: repository.owner, repo: repository.name, number: observation.pullRequestNumber, headSha: observation.headSha },
      body,
      actionKey: "publish-ci:REQUEST_CHANGES",
    });
  };
  const clearCiFailure = async (observation: CiObservation): Promise<void> => {
    const repository = options.repositories.getEnabledRepository(observation.repositoryId);
    if (!repository) return;
    const actionKey = "publish-ci:REQUEST_CHANGES";
    const detail = options.repositories.actionReservationDetail(repository.id, observation.pullRequestNumber, observation.headSha, actionKey);
    if (options.repositories.isActionConfirmedAbsent(repository.id, observation.pullRequestNumber, observation.headSha, actionKey)) return;
    if (detail === undefined) return;
    const dismissal = await dismissRequestChanges(gateway, {
      owner: repository.owner,
      repo: repository.name,
      number: observation.pullRequestNumber,
      headSha: observation.headSha,
    }, actionBody(detail));
    if (dismissal === "not_found") throw new Error("CI failure review cannot be dismissed because its authenticated exact-head marker was not found");
    if (!options.repositories.rearmActionReservation(repository.id, observation.pullRequestNumber, observation.headSha, actionKey)) {
      throw new Error("CI failure publication reservation cannot be re-armed");
    }
  };
  return {
    refreshCi,
    publishCiFailure,
    clearCiFailure,
    async discoverOpenPullRequests(repository): Promise<readonly CiObservation[]> {
      if (repository.provider !== "github" || !gateway.listOpenPullRequests) throw new Error("Authenticated GitHub open pull request discovery is unavailable");
      const pullRequests = await gateway.listOpenPullRequests({ owner: repository.owner, repo: repository.name });
      return pullRequests.map((pr) => ({
        repositoryId: repository.id,
        pullRequestNumber: pr.number,
        headSha: pr.headSha,
        status: "PENDING" as const,
        baseSha: pr.baseSha,
        reviewConfigId: storedReviewConfigId(repository),
      }));
    },
    async reconcileAmbiguousMerge(repository, pullRequestNumber, headSha): Promise<void> {
      await reconcileMerge({ repositories: options.repositories, repositoryId: repository.id, pr: { owner: repository.owner, repo: repository.name, number: pullRequestNumber }, observe: async (pr) => { const observed = await gateway.getPullRequest(pr); return { state: observed.state === "MERGED" ? "MERGED" : observed.state === "OPEN" ? "OPEN" : observed.state === "CLOSED" ? "CLOSED" : "UNKNOWN", headSha }; } });
    },
    async reconcileAmbiguousPublication(repository, pullRequestNumber, headSha, verdict, actionKey): Promise<void> {
      if (actionKey === "publish-ci:REQUEST_CHANGES") {
        const body = actionBody(options.repositories.actionReservationDetail(repository.id, pullRequestNumber, headSha, actionKey));
        const pr = { owner: repository.owner, repo: repository.name, number: pullRequestNumber, headSha };
        const existing = await findPublishedVerdict(gateway, "REQUEST_CHANGES", pr, body);
        if (existing) {
          options.repositories.releaseAmbiguousActionReservation(repository.id, pullRequestNumber, headSha, actionKey);
          const recovered = options.repositories.reserveAction(repository.id, pullRequestNumber, headSha, actionKey, { body });
          if (!recovered) throw new Error("CI publication reservation cannot be recovered");
          options.repositories.completeActionReservation(repository.id, pullRequestNumber, headSha, actionKey, recovered.claimToken);
          return;
        }
        const observation = await refreshCi(repository, pullRequestNumber, headSha);
        if (observation?.status === "FAILED") await publishCiFailure(observation);
        else options.repositories.confirmAmbiguousActionAbsent(repository.id, pullRequestNumber, headSha, actionKey);
        return;
      }
      const actionDetail = options.repositories.actionReservationDetail(repository.id, pullRequestNumber, headSha, actionKey);
      const completedDetail = options.repositories.getCompletedReviewDetail(repository.id, pullRequestNumber, headSha);
      const body = actionDetail === undefined ? publicationBody(completedDetail) : actionBody(actionDetail);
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

function actionBody(detail: JsonValue | undefined): string {
  if (detail === undefined || detail === null || Array.isArray(detail) || typeof detail !== "object") throw new Error("Publication reservation has no durable body");
  const body = (detail as Readonly<Record<string, JsonValue>>).body;
  if (typeof body !== "string" || body.length === 0) throw new Error("Publication reservation has no durable body");
  return body;
}
function publicationBody(detail: JsonValue | undefined): string {
  if (detail === undefined || detail === null || Array.isArray(detail) || typeof detail !== "object") throw new Error("Completed review has no durable publication detail");
  const body = (detail as Readonly<Record<string, JsonValue>>).publicationBody;
  if (typeof body !== "string" || body.length === 0) throw new Error("Completed review has no durable publication body");
  return body;
}
