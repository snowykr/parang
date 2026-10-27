import { sha256Hex } from "../contracts/canonical.js";
import { resolveGjcPreset } from "./gjc-preset.js";
import type {
  ChatIngressConfig,
  CiSource,
  ConfigProvider,
  NotificationConfig,
  ParangConfig,
  ProviderConfig,
  RepositoryConfig,
} from "./types.js";

const PROVIDERS: ReadonlySet<string> = new Set(["github"]);
const CI_SOURCES: ReadonlySet<string> = new Set(["rest_check_runs", "graphql_status_check_rollup"]);
const SECRET_KEYS = new Set([
  "token",
  "discordWebhookUrl",
  "slackWebhookUrl",
  "telegramBotToken",
  "signingSecret",
  "publicKey",
]);

type UnknownRecord = Record<string, unknown>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function format(path: string, message: string): never {
  throw new ConfigError(`${path}: ${message}`);
}

function isConfigProvider(value: string): value is ConfigProvider {
  return PROVIDERS.has(value);
}
const stringAt = (record: UnknownRecord, key: string, path: string): string => {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) format(`${path}.${key}`, "must be a non-empty string");
  return value;
};
const optionalStringAt = (record: UnknownRecord, key: string, path: string): string | undefined => {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) format(`${path}.${key}`, "must be a non-empty string");
  return value;
};
const noUnknownKeys = (record: UnknownRecord, allowed: readonly string[], path: string): void => {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) format(`${path}.${key}`, "is not supported");
};

export function githubApiHost(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    format("github.apiUrl", "must be an absolute HTTPS origin");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    format("github.apiUrl", "must be an HTTPS origin");
  }
  return url.host === "api.github.com" ? "github.com" : url.host;
}

export function githubRepositoryId(externalId: string): string {
  return `github-${sha256Hex(externalId.toLowerCase())}`;
}

export function isValidRepositoryId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.split("/").every((segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/.test(segment))
  );
}

function parseProvider(value: unknown, path: string): ProviderConfig {
  if (!isRecord(value)) format(path, "must be an object");
  noUnknownKeys(value, ["apiUrl"], path);
  const apiUrl = optionalStringAt(value, "apiUrl", path);
  if (apiUrl !== undefined) githubApiHost(apiUrl);
  return apiUrl === undefined ? {} : { apiUrl };
}

export function parseRepository(value: unknown, index = 0): RepositoryConfig {
  const path = `repositories[${index}]`;
  if (!isRecord(value)) format(path, "must be an object");
  noUnknownKeys(
    value,
    [
      "id",
      "provider",
      "externalId",
      "owner",
      "name",
      "defaultBranch",
      "enabled",
      "useWebhook",
      "ciSource",
      "requirePassedCi",
      "requiredCiChecks",
      "commentOnSelfReview",
    ],
    path,
  );
  const provider = stringAt(value, "provider", path);
  if (!isConfigProvider(provider)) format(`${path}.provider`, "must be a supported provider");
  const enabled = value.enabled;
  if (typeof enabled !== "boolean") format(`${path}.enabled`, "must be a boolean; defaults are not applied");
  const useWebhook = value.useWebhook;
  if (useWebhook !== undefined && typeof useWebhook !== "boolean") format(`${path}.useWebhook`, "must be a boolean");
  const ciSource = value.ciSource;
  if (ciSource !== undefined && (typeof ciSource !== "string" || !CI_SOURCES.has(ciSource)))
    format(`${path}.ciSource`, "must be rest_check_runs or graphql_status_check_rollup");
  const requirePassedCi = value.requirePassedCi;
  if (requirePassedCi !== undefined && typeof requirePassedCi !== "boolean")
    format(`${path}.requirePassedCi`, "must be a boolean");
  const commentOnSelfReview = value.commentOnSelfReview;
  if (commentOnSelfReview !== undefined && typeof commentOnSelfReview !== "boolean")
    format(`${path}.commentOnSelfReview`, "must be a boolean");
  const requiredCiChecks = value.requiredCiChecks;
  if (
    requiredCiChecks !== undefined &&
    (!Array.isArray(requiredCiChecks) ||
      requiredCiChecks.some((check) => typeof check !== "string" || check.length === 0 || check.trim() !== check) ||
      new Set(requiredCiChecks).size !== requiredCiChecks.length)
  ) {
    format(`${path}.requiredCiChecks`, "must be an array of unique non-empty exact check names");
  }
  const owner = stringAt(value, "owner", path);
  const name = stringAt(value, "name", path);
  const externalId = stringAt(value, "externalId", path);
  if (externalId !== `${owner}/${name}`)
    format(`${path}.externalId`, "must equal the GitHub repository full_name owner/name");
  return {
    id: stringAt(value, "id", path),
    provider,
    externalId,
    owner,
    name,
    defaultBranch: stringAt(value, "defaultBranch", path),
    enabled,
    useWebhook: useWebhook === true,
    ciSource: (ciSource ?? "rest_check_runs") as CiSource,
    requirePassedCi: requirePassedCi !== false,
    requiredCiChecks: requiredCiChecks === undefined ? [] : (requiredCiChecks as readonly string[]),
    commentOnSelfReview: commentOnSelfReview !== false,
  };
}

function parseNotifications(value: unknown): NotificationConfig {
  if (!isRecord(value)) format("notifications", "must be an object");
  noUnknownKeys(value, ["discordWebhookUrl", "slackWebhookUrl", "telegramBotToken", "telegramChatId"], "notifications");
  const discordWebhookUrl = optionalStringAt(value, "discordWebhookUrl", "notifications");
  const slackWebhookUrl = optionalStringAt(value, "slackWebhookUrl", "notifications");
  const telegramBotToken = optionalStringAt(value, "telegramBotToken", "notifications");
  const telegramChatId = optionalStringAt(value, "telegramChatId", "notifications");
  if ((telegramBotToken === undefined) !== (telegramChatId === undefined))
    format("notifications", "telegramBotToken and telegramChatId must be supplied together");
  if (discordWebhookUrl === undefined && slackWebhookUrl === undefined && telegramBotToken === undefined)
    format("notifications", "must configure at least one notification target");
  if (telegramBotToken !== undefined && telegramChatId !== undefined) {
    return {
      ...(discordWebhookUrl === undefined ? {} : { discordWebhookUrl }),
      ...(slackWebhookUrl === undefined ? {} : { slackWebhookUrl }),
      telegramBotToken,
      telegramChatId,
    };
  }
  if (discordWebhookUrl === undefined && slackWebhookUrl === undefined)
    format("notifications", "must configure at least one notification target");
  return {
    ...(discordWebhookUrl === undefined ? {} : { discordWebhookUrl }),
    ...(slackWebhookUrl === undefined ? {} : { slackWebhookUrl }),
  };
}

function parseGjc(value: unknown): { readonly preset: string } {
  if (value === undefined) return { preset: resolveGjcPreset(undefined) };
  if (!isRecord(value)) format("gjc", "must be an object");
  noUnknownKeys(value, ["preset"], "gjc");
  try {
    return { preset: resolveGjcPreset(value.preset) };
  } catch (error) {
    format("gjc.preset", error instanceof Error ? error.message : "is invalid");
  }
}
function parseChatTarget(value: unknown, path: string, workspace: string): { readonly [key: string]: string } {
  if (!isRecord(value)) format(path, "must be an object");
  noUnknownKeys(value, [workspace, "channelId", "actorId"], path);
  return {
    [workspace]: stringAt(value, workspace, path),
    channelId: stringAt(value, "channelId", path),
    actorId: stringAt(value, "actorId", path),
  };
}
function parseIngress(value: unknown): ChatIngressConfig {
  if (!isRecord(value)) format("ingress", "must be an object");
  noUnknownKeys(value, ["discord", "slack"], "ingress");
  if (value.discord === undefined && value.slack === undefined)
    format("ingress", "must configure at least one provider");
  const discord =
    value.discord === undefined ? undefined : parseChatTarget(value.discord, "ingress.discord", "guildId");
  const slack = value.slack === undefined ? undefined : parseChatTarget(value.slack, "ingress.slack", "workspaceId");
  return {
    ...(discord === undefined
      ? {}
      : { discord: { guildId: discord.guildId!, channelId: discord.channelId!, actorId: discord.actorId! } }),
    ...(slack === undefined
      ? {}
      : { slack: { workspaceId: slack.workspaceId!, channelId: slack.channelId!, actorId: slack.actorId! } }),
  };
}

export function parseConfig(value: unknown): ParangConfig {
  if (!isRecord(value)) format("config", "must be an object");
  noUnknownKeys(
    value,
    ["providers", "repositories", "maxConcurrentReviews", "notifications", "gjc", "ingress"],
    "config",
  );
  if (!isRecord(value.providers)) format("providers", "must be an object");
  const providers: Partial<Record<ConfigProvider, ProviderConfig>> = {};
  for (const [name, provider] of Object.entries(value.providers)) {
    if (!isConfigProvider(name)) format(`providers.${name}`, "is not supported");
    providers[name] = parseProvider(provider, `providers.${name}`);
  }
  if (!Array.isArray(value.repositories)) format("repositories", "must be an array");
  const repositories = value.repositories.map(parseRepository);
  const ids = new Set<string>();
  const identities = new Set<string>();
  for (const repository of repositories) {
    if (ids.has(repository.id)) format("repositories", `contains duplicate id ${repository.id}`);
    ids.add(repository.id);
    const identity = `${repository.provider}:${repository.externalId}`;
    if (identities.has(identity)) format("repositories", `contains duplicate provider/externalId ${identity}`);
    identities.add(identity);
    if (!providers[repository.provider])
      format(`repositories.${repository.id}.provider`, "has no matching provider configuration");
  }
  const notifications = value.notifications === undefined ? undefined : parseNotifications(value.notifications);
  const maxConcurrentReviews = value.maxConcurrentReviews;
  if (
    maxConcurrentReviews !== undefined &&
    (typeof maxConcurrentReviews !== "number" ||
      !Number.isSafeInteger(maxConcurrentReviews) ||
      maxConcurrentReviews < 0)
  ) {
    format("maxConcurrentReviews", "must be a non-negative safe integer");
  }
  const validMaxConcurrentReviews = maxConcurrentReviews as number | undefined;
  const gjc = parseGjc(value.gjc);
  const ingress = value.ingress === undefined ? undefined : parseIngress(value.ingress);
  return {
    providers,
    repositories,
    ...(validMaxConcurrentReviews === undefined ? {} : { maxConcurrentReviews: validMaxConcurrentReviews }),
    gjc,
    ...(notifications === undefined ? {} : { notifications }),
    ...(ingress === undefined ? {} : { ingress }),
  };
}

/** Parses strict JSON or a deliberately small TOML subset (tables and scalar assignments). */
export function loadConfigText(text: string): ParangConfig {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new ConfigError("config is empty");
  try {
    return parseConfig(JSON.parse(trimmed));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return parseConfig(parseToml(trimmed));
}

export async function loadConfigFile(path: string): Promise<ParangConfig> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (error) {
    throw new ConfigError(`cannot read config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return loadConfigText(text);
}

function parseToml(text: string): UnknownRecord {
  const root: UnknownRecord = {};
  let current = root;
  for (const [offset, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const arrayTable = /^\[\[([A-Za-z0-9_.-]+)]]$/.exec(line);
    const table = /^\[([A-Za-z0-9_.-]+)]$/.exec(line);
    if (arrayTable) {
      const parts = arrayTable[1]!.split(".");
      const key = parts.pop()!;
      current = resolveTomlTable(root, parts, offset + 1);
      const existing = current[key];
      let entries: unknown[];
      if (existing === undefined) {
        entries = [];
        current[key] = entries;
      } else {
        if (!Array.isArray(existing)) format(`line ${offset + 1}`, "array table conflicts with a non-array");
        entries = existing;
      }
      const item: UnknownRecord = {};
      entries.push(item);
      current = item;
      continue;
    }
    if (table) {
      current = resolveTomlTable(root, table[1]!.split("."), offset + 1);
      continue;
    }
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!assignment) format(`line ${offset + 1}`, "must be a table or scalar assignment");
    const key = assignment[1]!;
    if (key in current) format(`line ${offset + 1}`, `duplicates ${key}`);
    current[key] = parseTomlScalar(assignment[2]!, offset + 1);
  }
  return root;
}

function resolveTomlTable(root: UnknownRecord, parts: readonly string[], line: number): UnknownRecord {
  let current = root;
  for (const part of parts) {
    const existing = current[part];
    if (existing === undefined) {
      const table: UnknownRecord = {};
      current[part] = table;
      current = table;
    } else {
      if (!isRecord(existing)) format(`line ${line}`, "table conflicts with a scalar or array");
      current = existing;
    }
  }
  return current;
}

function parseTomlScalar(value: string, line: number): string | boolean | number | string[] {
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^(?:0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* converted to a ConfigError below */
    }
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
    } catch {
      /* converted to a ConfigError below */
    }
  }
  format(`line ${line}`, "must be a quoted string, boolean, or string array");
}

export function redactConfig(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactConfig);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SECRET_KEYS.has(key) ? "[REDACTED]" : redactConfig(item)]),
  );
}
