export type ConfigProvider = "github";

/** Both modes select the PR's GraphQL status-check rollup. The default adds
 * REST check-run diagnostics; the explicit rollup-only mode omits them. */
export type CiSource = "rest_check_runs" | "graphql_status_check_rollup";

export interface ProviderConfig {
  readonly apiUrl?: string;
}

export interface RepositoryConfig {
  readonly id: string;
  readonly provider: ConfigProvider;
  /** GitHub repository `full_name`, exactly `<owner>/<name>`. */
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly enabled: boolean;
  /** Optional webhook acceleration. Polling remains authoritative in either mode. */
  readonly useWebhook?: boolean;
  /** Explicit CI evidence source; omitted configuration resolves to REST. */
  readonly ciSource?: CiSource;
  /** Whether an exact-head review requires all current PR checks to pass. */
  readonly requirePassedCi?: boolean;
  /** Exact current check names which must each occur once and pass before review. */
  readonly requiredCiChecks?: readonly string[];
  /** Admit new automatic reviews of authored PRs (default true); OFF drains admitted work. */
  readonly autoSelfReview?: boolean;
  /** Comment on a waiting PR whose CI failed, and edit that comment as it changes (default true). */
  readonly prNotices?: boolean;

  /** Stable identifier for the complete review policy/configuration generation. */
  readonly reviewConfigId?: string;
  /** Current controller policy identity, computed by the application. */
  readonly policyDigest?: string;
  /** Durable CI admission generation; increments only on false -> true strengthening. */
  readonly ciEnforcementGeneration?: number;
  /** Durable CI policy revision; increments on each require-passed-CI transition. */
  readonly ciPolicyRevision?: number;
}

/** CI admission is fail-closed for legacy durable records and omitted policy. */
export function requiresPassedCi(repository: Readonly<{ requirePassedCi?: boolean }>): boolean {
  return repository.requirePassedCi !== false;
}

export interface GjcConfig {
  /** Resolved global SDK model profile; omission resolves to review-luna. */
  readonly preset: string;
}

/** Provider credentials remain environment-only; this is the non-secret allowlist. */
export interface ChatIngressConfig {
  readonly discord?: { readonly guildId: string; readonly channelId: string; readonly actorId: string };
  readonly slack?: { readonly workspaceId: string; readonly channelId: string; readonly actorId: string };
}

export interface ParangConfig {
  readonly providers: Readonly<Partial<Record<ConfigProvider, ProviderConfig>>>;
  /** Exactly one resolved global controller profile. */
  readonly gjc?: GjcConfig;
  readonly ingress?: ChatIngressConfig;
  /** Keys in the file that are ignored because the database owns them; logged once at daemon start. */
  readonly warnings?: readonly string[];
}
