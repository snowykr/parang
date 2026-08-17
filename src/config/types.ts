export type ConfigProvider = "github";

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
  readonly mergeMode: "auto" | "review_only";
  readonly piHarnessEnabled?: boolean;
  readonly piHarnessProfile?: "pi-v1" | null;
  /** Stable identifier for the complete review policy/configuration generation. */
  readonly reviewConfigId?: string;
}

export interface NotificationConfig {
  readonly discordWebhookUrl?: string;
  readonly telegramBotToken?: string;
  readonly telegramChatId?: string;
}

export interface ParangConfig {
  readonly providers: Readonly<Partial<Record<ConfigProvider, ProviderConfig>>>;
  readonly repositories: readonly RepositoryConfig[];
  readonly piHarnessApprovalManifest?: string;
  readonly piHarnessProfile?: "pi-v1";
  readonly notifications?: NotificationConfig;
}
