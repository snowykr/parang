import { verify } from "node:crypto";
import type { ChatCommand, VerifiedChatEvent } from "./types.js";

export interface DiscordIngressConfig {
  readonly publicKey: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly actorIds: readonly string[];
  readonly replayWindowSeconds?: number;
}

/** Verifies a Discord interaction signature without interpreting its payload. */
export function verifyDiscordSignature(
  rawBody: string,
  headers: Headers,
  publicKey: string,
  now = Date.now(),
  replayWindowSeconds = 300,
): boolean {
  const timestamp = headers.get("x-signature-timestamp");
  const signature = headers.get("x-signature-ed25519");
  if (
    !timestamp ||
    !signature ||
    !/^\d{10,13}$/.test(timestamp) ||
    !/^[0-9a-f]{128}$/i.test(signature) ||
    !/^[0-9a-f]{64}$/i.test(publicKey)
  )
    return false;
  const seconds = Number(timestamp.length === 13 ? timestamp.slice(0, -3) : timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(now - seconds * 1_000) > replayWindowSeconds * 1_000) return false;
  const key = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey, "hex")]);
  return verify(
    null,
    Buffer.from(timestamp + rawBody),
    { key, format: "der", type: "spki" },
    Buffer.from(signature, "hex"),
  );
}

/** Verifies Discord's Ed25519 request signature before parsing the closed command. */
export function verifyDiscordEvent(
  rawBody: string,
  headers: Headers,
  config: DiscordIngressConfig,
  now = Date.now(),
): VerifiedChatEvent | undefined {
  if (!verifyDiscordSignature(rawBody, headers, config.publicKey, now, config.replayWindowSeconds ?? 300))
    return undefined;
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  const parsed = record(body);
  if (!parsed) return undefined;
  const data = record(parsed.data);
  const member = record(parsed.member);
  const user = record(member?.user) ?? record(parsed.user);
  const actor = string(user?.id);
  const channelId = string(parsed.channel_id);
  const guildId = string(parsed.guild_id);
  const eventId = string(parsed.id);
  const applicationId = string(parsed.application_id);
  const interactionToken = string(parsed.token);
  const command = parseDiscordCommand(data);
  if (
    !actor ||
    !channelId ||
    !guildId ||
    !eventId ||
    !applicationId ||
    !interactionToken ||
    !command ||
    guildId !== config.guildId ||
    channelId !== config.channelId ||
    !config.actorIds.includes(actor)
  )
    return undefined;
  return {
    provider: "discord",
    eventId,
    actor,
    channelId,
    workspaceId: guildId,
    replyTarget: { provider: "discord", applicationId, interactionToken },
    command,
  };
}

function parseDiscordCommand(data: Record<string, unknown> | undefined): ChatCommand | undefined {
  const name = string(data?.name)?.toLowerCase();
  const options = Array.isArray(data?.options) ? data.options : [];
  const values = options.map(record);
  const value = (optionName: string): string | undefined =>
    string(values.find((item) => string(item?.name) === optionName)?.value);
  if (name === "review") {
    const url = value("url");
    return url ? { kind: "review" as const, pullRequestUrl: url } : undefined;
  }
  if (name === "status") {
    const id = value("id");
    return id === undefined ? { kind: "status" } : { kind: "status", id };
  }
  if (name === "cancel") {
    const id = value("id");
    return id ? { kind: "cancel" as const, id } : undefined;
  }
  return undefined;
}
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const string = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;
