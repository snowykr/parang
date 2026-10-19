export type ConfigProvider = "github";

/** Routine CI evidence source. REST check-runs is the safe default; GraphQL is
 * an explicit per-repository exception and is never selected automatically. */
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
  /** Allow GJC to publish a commit-bound COMMENT review on its own PR (default true). */
  readonly commentOnSelfReview?: boolean;

  /** Stable identifier for the complete review policy/configuration generation. */
  readonly reviewConfigId?: string;
  /** Current controller policy identity, computed by the application (not TOML). */
  readonly policyDigest?: string;
}

/** CI admission is fail-closed for legacy durable records and omitted policy. */
export function requiresPassedCi(repository: Readonly<{ requirePassedCi?: boolean }>): boolean {
  return repository.requirePassedCi !== false;
}

export interface NotificationConfig {
  readonly discordWebhookUrl?: string;
  readonly slackWebhookUrl?: string;
  readonly telegramBotToken?: string;
  readonly telegramChatId?: string;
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
  readonly repositories: readonly RepositoryConfig[];
  /** Worker concurrency fallback; defaults to three. Zero pauses new starts. A saved dashboard target takes precedence. */
  readonly maxConcurrentReviews?: number;
  readonly notifications?: NotificationConfig;
  /** Exactly one resolved global controller profile. */
  readonly gjc?: GjcConfig;
  readonly ingress?: ChatIngressConfig;
}
