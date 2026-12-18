import { createIssueComment, type IssueComment, listIssueComments, updateIssueComment } from "./gh-gateway-comments.js";
import { object, parseGitHubUserJson, parseJson, string } from "./gh-gateway-json.js";
import type { PullRequestHeadObservation } from "./gh-gateway-pr.js";
import {
  type CiRefreshReadOptions,
  type CoherentPullRequestObservation,
  copyPullRequestChecksObservation,
  getCoherentPullRequestObservation,
  getPullRequest,
  getPullRequestCiRefreshObservation,
  getPullRequestCommitMessages,
  getPullRequestCommitShas,
  getPullRequestGraphQlChecks,
  getPullRequestHeads,
  getPullRequestRestChecks,
  getPullRequestReviewRequests,
  getPullRequestReviews,
  listOpenPullRequestNumbers,
  listOpenPullRequests,
  listReviewedByMePullRequests,
  NegativeCheckDiagnostics,
  type ObservePullRequestChecks,
  type PullRequestChecksObservation,
} from "./gh-gateway-pr.js";
import {
  createPullRequestWebhook,
  GhApiError,
  type ObserveGhRequestFailure,
  preflightRepository,
  removePullRequestWebhooks,
  type WebhookMutationGuards,
} from "./gh-gateway-repository.js";
import { classifyGhError, GhRateLimitedError, RateLimitGate, rateLimitDeadline } from "./rate-limit.js";
import {
  assertHeadSha,
  assertPullRequestRef,
  type CommandResult,
  type CommandRunner,
  type GitHubUserCredential,
  type PullRequestRef,
  type RepositoryRef,
  repositorySlug,
} from "./types.js";

export interface GitHubUserIdentity {
  readonly id: string;
  readonly login: string;
}
export interface PullRequestData {
  readonly number: number;
  /** Login of the GitHub account that opened the pull request. */
  readonly authorLogin: string;
  readonly requestedReviewers: readonly string[];
  readonly headRefOid: string;
  readonly baseRefOid: string;
  readonly baseRefName?: string;
  readonly title?: string;
  readonly body?: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergeable: string;
}
export interface PullRequestCheck {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link: string | null;
  readonly workflow: string | null;
  readonly running?: boolean;
  readonly needsHuman?: boolean;
}
export interface PullRequestReview {
  readonly id: number;
  readonly state: string;
  readonly commitId: string;
  /** Null for an unknown actor: GitHub lists a deleted account's review with `user: null`. Never this account. */
  readonly login: string | null;
  readonly submittedAt: string;
  readonly body?: string;
}
export interface PullRequestReviewRequest {
  readonly login: string;
  readonly requestedAt: string;
}
export interface OpenPullRequest {
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
  /** Valid author login, or undefined when unavailable; never evidence of self authorship then. */
  readonly authorLogin?: string;
  readonly requestedReviewers?: readonly string[];
  readonly draft?: boolean;
}
export interface RepositoryPreflight {
  readonly login: string;
  readonly defaultBranch: string;
  readonly requiredChecks: readonly string[];
}
export interface GitHubWebhook {
  readonly id: number;
  readonly active: boolean;
  readonly url: string;
  readonly events: readonly string[];
}
export interface GhGateway {
  verifyUser(expectedLogin?: string): Promise<GitHubUserIdentity>;
  /** Every open pull request, with assignment and author metadata when available. */
  listOpenPullRequests?(repository: RepositoryRef): Promise<readonly OpenPullRequest[]>;
  listReviewedByMePullRequests?(repository: RepositoryRef): Promise<readonly OpenPullRequest[]>;
  /** Every open pull request's number, so discovery can read the ones that closed first. */
  listOpenPullRequestNumbers?(repository: RepositoryRef): Promise<readonly number[]>;
  getPullRequest(pr: PullRequestRef): Promise<PullRequestData>;
  getPullRequestChecks(
    pr: PullRequestRef,
    expectedHeadSha?: string,
    onHeadRead?: (headSha: string) => void,
  ): Promise<PullRequestChecksObservation>;
  getCoherentPullRequestObservation?(
    pr: PullRequestRef,
    expectedHeadSha: string,
    observeChecks: ObservePullRequestChecks,
    /** Told the base of each read of the pull request as it returns, also when the observation then fails. */
    onBaseRead?: (baseSha: string) => void,
    onHeadRead?: (headSha: string) => void,
  ): Promise<CoherentPullRequestObservation>;
  /** Uses its own initial PR read as the before of the exact single-head CI refresh. */
  getPullRequestCiRefreshObservation?(
    pr: PullRequestRef,
    expectedHeadSha: string,
    options: CiRefreshReadOptions,
  ): Promise<Readonly<{ initial: PullRequestData; coherent?: CoherentPullRequestObservation }>>;
  /**
   * With `reuseNegativeDiagnostics`, a failed check run this gateway already read
   * in full without a needs-human marker, at the same ID and completion time, is
   * not read again. Routine polling only: every other read stays fresh, and
   * replaces what the gateway remembered of the runs it reads.
   */
  getPullRequestRestChecks?(
    pr: PullRequestRef,
    expectedHeadSha?: string,
    reuseNegativeDiagnostics?: boolean,
    onHeadRead?: (headSha: string) => void,
  ): Promise<PullRequestChecksObservation>;
  /** Explicit exception path; never used by routine polling. */
  getPullRequestGraphQlChecks?(
    pr: PullRequestRef,
    expectedHeadSha?: string,
    onHeadRead?: (headSha: string) => void,
  ): Promise<PullRequestChecksObservation>;
  getPullRequestHeads?(
    repository: RepositoryRef,
    numbers: readonly number[],
  ): Promise<ReadonlyMap<number, PullRequestHeadObservation>>;
  getPullRequestReviews?(pr: PullRequestRef): Promise<readonly PullRequestReview[]>;
  getPullRequestReviewRequests?(pr: PullRequestRef): Promise<readonly PullRequestReviewRequest[]>;
  getPullRequestCommitMessages?(pr: PullRequestRef): Promise<readonly string[]>;
  getPullRequestCommitShas?(pr: PullRequestRef): Promise<readonly string[]>;
  preflightRepository?(
    repository: Readonly<{ owner: string; name: string; defaultBranch: string }>,
    expectedLogin?: string,
  ): Promise<RepositoryPreflight>;
  createPullRequestWebhook?(
    repository: Readonly<{ owner: string; name: string; webhookId?: number }>,
    url: string,
    secret: string,
    guards?: WebhookMutationGuards,
    expectedHost?: string,
  ): Promise<GitHubWebhook>;
  removePullRequestWebhooks?(
    repository: Readonly<{ owner: string; name: string }>,
    hookId: number,
    expectedHost?: string,
  ): Promise<void>;
  getExactHeadObservations?(
    pr: PullRequestRef,
    headSha: string,
  ): Promise<Readonly<{ pullRequest: PullRequestData; checks: PullRequestChecksObservation }>>;
  preflightFormalReview?(pr: PullRequestRef): Promise<void>;
  /** POSTs an issue comment on the pull request; returns its id. */
  createIssueComment?(pr: PullRequestRef, body: string): Promise<number>;
  /** PATCHes an issue comment's whole body. */
  updateIssueComment?(repository: RepositoryRef, commentId: number, body: string): Promise<void>;
  listIssueComments?(pr: PullRequestRef): Promise<readonly IssueComment[]>;
  run(
    args: readonly string[],
    stdin?: string | Uint8Array,
    observeFailure?: ObserveGhRequestFailure,
  ): Promise<CommandResult>;
  readonly rateLimitGate?: RateLimitGate;
}

/** Drops CI/App-provided authentication so every invocation uses only this user token. */
export function githubUserEnvironment(
  credential: GitHubUserCredential,
  ambient: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  if (credential.kind !== "github_user" || credential.token.length === 0)
    throw new TypeError("A non-empty GitHub USER credential is required");
  const host = canonicalGitHubHost(credential.host);
  const environment: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(ambient))
    if (!key.startsWith("GH_") && !key.startsWith("GITHUB_")) environment[key] = value;
  if (host === "github.com" || host === "ghe.com") environment.GH_TOKEN = credential.token;
  else environment.GH_ENTERPRISE_TOKEN = credential.token;
  if (host !== "github.com") environment.GH_HOST = host;
  return environment;
}

export function canonicalGitHubHost(configuredHost?: string): string {
  if (configuredHost === undefined || configuredHost.length === 0) return "github.com";
  const value = configuredHost.includes("://") ? new URL(configuredHost) : new URL(`https://${configuredHost}`);
  if (
    value.protocol !== "https:" ||
    value.username.length !== 0 ||
    value.password.length !== 0 ||
    value.pathname !== "/" ||
    value.search.length !== 0 ||
    value.hash.length !== 0 ||
    value.hostname.length === 0
  )
    throw new TypeError("GitHub host must be an HTTPS hostname without credentials or a path");
  const host = value.host.toLowerCase();
  return host === "api.github.com" ? "github.com" : host;
}

export function createGhGateway(
  credential: GitHubUserCredential,
  runner: CommandRunner,
  ambient: Readonly<Record<string, string | undefined>> = process.env,
  /**
   * The host-scoped circuit breaker this gateway trips and admits against.
   * Callers that derive additional gateways for the same credential (a review
   * signal binds its own runner) pass the session gate so one 403 pauses the
   * whole credential instead of only the derived gateway.
   */
  rateLimitGate?: RateLimitGate,
): GhGateway {
  const env = githubUserEnvironment(credential, ambient);
  const gate = rateLimitGate ?? new RateLimitGate();
  const negativeCheckDiagnostics = new NegativeCheckDiagnostics();
  const recordedRateErrors = new WeakSet<GhRateLimitedError>();
  const runRaw = async (args: readonly string[], stdin?: string | Uint8Array): Promise<CommandResult> => {
    const result = await runner({ command: "gh", args: [...args], env, ...(stdin === undefined ? {} : { stdin }) });
    if (result.exitCode !== 0) throw new GhApiError(result.exitCode, result.stderr, result.stdout);
    return result;
  };
  const readResetEpoch = async (kind: GhRateLimitedError["kind"]): Promise<number | undefined> => {
    try {
      const result = await runRaw(["api", "rate_limit", "--method", "GET"]);
      const payload: unknown = JSON.parse(result.stdout);
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
      const resources = (payload as Record<string, unknown>).resources;
      if (resources === null || typeof resources !== "object" || Array.isArray(resources)) return undefined;
      const key = kind === "graphql_primary" ? "graphql" : "core";
      const resource = (resources as Record<string, unknown>)[key];
      if (resource === null || typeof resource !== "object" || Array.isArray(resource)) return undefined;
      const reset = (resource as Record<string, unknown>).reset;
      return typeof reset === "number" && Number.isFinite(reset) ? reset * 1_000 : undefined;
    } catch {
      return undefined;
    }
  };
  const tripGate = async (error: unknown): Promise<GhRateLimitedError | undefined> => {
    if (error instanceof GhRateLimitedError && recordedRateErrors.has(error)) return error;
    const classified = classifyGhError(error);
    if (!classified) return undefined;
    const resetEpochMs = classified.retryAtMs === undefined ? await readResetEpoch(classified.kind) : undefined;
    const effectiveRetryAt = gate.recordBlocked(classified.kind, rateLimitDeadline(classified, resetEpochMs));
    const result = new GhRateLimitedError(classified.kind, effectiveRetryAt, classified.message);
    recordedRateErrors.add(result);
    return result;
  };
  const run = async (
    args: readonly string[],
    stdin?: string | Uint8Array,
    observeFailure?: ObserveGhRequestFailure,
  ): Promise<CommandResult> => {
    try {
      gate.assertOpen();
    } catch (error) {
      observeFailure?.(error, false);
      if (error instanceof GhRateLimitedError) recordedRateErrors.add(error);
      throw error;
    }
    const admissionGeneration = gate.generation();
    try {
      const result = await runRaw(args, stdin);
      gate.recordSuccess(admissionGeneration);
      return result;
    } catch (error) {
      observeFailure?.(error, true);
      const blocked = await tripGate(error);
      if (blocked) throw blocked;
      throw error;
    }
  };
  const gateway: GhGateway = {
    run,
    rateLimitGate: gate,
    async verifyUser(expectedLogin?: string): Promise<GitHubUserIdentity> {
      const account = object(parseGitHubUserJson((await run(["api", "user", "--method", "GET"])).stdout));
      const login = string(account.login, "login");
      const id = string(account.id, "id");
      if (!login || !/^[1-9][0-9]*$/.test(id)) throw new Error("GitHub USER identity is incomplete");
      if (expectedLogin !== undefined && login.toLowerCase() !== expectedLogin.toLowerCase())
        throw new Error("Configured GitHub USER credential belongs to a different login");
      return { id, login };
    },
    getPullRequest: (pr) => getPullRequest(run, pr),
    async getCoherentPullRequestObservation(
      pr,
      expectedHeadSha,
      observeChecks,
      onBaseRead,
      onHeadRead,
    ): Promise<CoherentPullRequestObservation> {
      try {
        return await getCoherentPullRequestObservation(run, pr, expectedHeadSha, observeChecks, onBaseRead, onHeadRead);
      } catch (error) {
        const blocked = await tripGate(error);
        if (blocked) throw blocked;
        throw error;
      }
    },
    async getPullRequestCiRefreshObservation(pr, expectedHeadSha, options) {
      try {
        return await getPullRequestCiRefreshObservation(run, pr, expectedHeadSha, options, negativeCheckDiagnostics);
      } catch (error) {
        const blocked = await tripGate(error);
        if (blocked) throw blocked;
        throw error;
      }
    },
    async getPullRequestChecks(pr, expectedHeadSha, onHeadRead): Promise<PullRequestChecksObservation> {
      try {
        return await getPullRequestRestChecks(run, pr, expectedHeadSha, undefined, false, onHeadRead);
      } catch (error) {
        const blocked = await tripGate(error);
        if (blocked) throw blocked;
        throw error;
      }
    },
    async getPullRequestRestChecks(
      pr,
      expectedHeadSha,
      reuseNegativeDiagnostics = false,
      onHeadRead,
    ): Promise<PullRequestChecksObservation> {
      try {
        return await getPullRequestRestChecks(
          run,
          pr,
          expectedHeadSha,
          negativeCheckDiagnostics,
          reuseNegativeDiagnostics,
          onHeadRead,
        );
      } catch (error) {
        const blocked = await tripGate(error);
        if (blocked) throw blocked;
        throw error;
      }
    },
    async getPullRequestGraphQlChecks(pr, expectedHeadSha, onHeadRead): Promise<PullRequestChecksObservation> {
      try {
        return await getPullRequestGraphQlChecks(run, pr, expectedHeadSha, onHeadRead);
      } catch (error) {
        const blocked = await tripGate(error);
        if (blocked) throw blocked;
        throw error;
      }
    },
    async getPullRequestHeads(repository, numbers) {
      try {
        return await getPullRequestHeads(run, repository, numbers);
      } catch (error) {
        const blocked = await tripGate(error);
        if (blocked) throw blocked;
        throw error;
      }
    },
    getPullRequestReviews: (pr) => getPullRequestReviews(run, pr),
    getPullRequestReviewRequests: (pr) => getPullRequestReviewRequests(run, pr),
    getPullRequestCommitMessages: (pr) => getPullRequestCommitMessages(run, pr),
    getPullRequestCommitShas: (pr) => getPullRequestCommitShas(run, pr),
    async preflightFormalReview(pr): Promise<void> {
      assertPullRequestRef(pr);
      await gateway.verifyUser();
      const repository = object(
        parseJson((await run(["api", `repos/${repositorySlug(pr)}`, "--method", "GET"])).stdout),
      );
      const permissions = object(repository.permissions);
      if (permissions.admin !== true && permissions.maintain !== true && permissions.push !== true) {
        throw new Error("GitHub USER credential lacks pull-request review permission");
      }
    },
    preflightRepository: (repository, expectedLogin) =>
      preflightRepository(run, gateway.verifyUser, repository, expectedLogin),
    createPullRequestWebhook: async (repository, url, secret, guards, expectedHost) => {
      if (expectedHost !== undefined && expectedHost !== canonicalGitHubHost(credential.host))
        throw new Error("Webhook provisioning host does not match the GitHub credential");
      return createPullRequestWebhook(run, repository, url, secret, guards, expectedHost);
    },
    createIssueComment: (pr, body) => createIssueComment(run, pr, body),
    updateIssueComment: (repository, commentId, body) => updateIssueComment(run, repository, commentId, body),
    listIssueComments: (pr) => listIssueComments(run, pr),
    listOpenPullRequests: (repository) => listOpenPullRequests(run, repository),
    listReviewedByMePullRequests: (repository) => listReviewedByMePullRequests(run, repository),
    listOpenPullRequestNumbers: (repository) => listOpenPullRequestNumbers(run, repository),
    removePullRequestWebhooks: async (repository, hookId, expectedHost) => {
      if (expectedHost !== undefined && expectedHost !== canonicalGitHubHost(credential.host))
        throw new Error("Webhook cleanup host does not match the GitHub credential");
      await removePullRequestWebhooks(run, repository, hookId, expectedHost);
    },
  };
  gateway.getExactHeadObservations = async (pr, headSha) => {
    assertPullRequestRef(pr);
    assertHeadSha(headSha);
    const before = await gateway.getPullRequest(pr);
    if (before.headRefOid.toLowerCase() !== headSha.toLowerCase())
      throw new Error("Pull request head does not match the requested exact SHA");
    const checks = await gateway.getPullRequestChecks(pr);
    const after = await gateway.getPullRequest(pr);
    if (after.headRefOid.toLowerCase() !== headSha.toLowerCase())
      throw new Error("Pull request head changed while observing CI");
    return Object.freeze({ pullRequest: after, checks: copyPullRequestChecksObservation(checks) });
  };
  return gateway;
}
