import { createHmac, timingSafeEqual } from "node:crypto";
import type { ChatCommand, VerifiedChatEvent } from "./types.js";

export interface SlackIngressConfig {
  readonly signingSecret: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly actorIds: readonly string[];
  readonly replayWindowSeconds?: number;
}

/** Returns Slack's signed URL-verification challenge without treating it as a chat event. */
export function verifySlackUrlChallenge(
  rawBody: string,
  headers: Headers,
  config: SlackIngressConfig,
  now = Date.now(),
): string | undefined {
  if (!verifySlackSignature(rawBody, headers, config, now)) return undefined;
  try {
    const body = record(JSON.parse(rawBody));
    return body?.type === "url_verification" ? string(body.challenge) : undefined;
  } catch {
    return undefined;
  }
}

/** Verifies Slack's raw-body HMAC and only accepts the three closed commands. */
export function verifySlackEvent(
  rawBody: string,
  headers: Headers,
  config: SlackIngressConfig,
  now = Date.now(),
): VerifiedChatEvent | undefined {
  if (!verifySlackSignature(rawBody, headers, config, now)) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  const parsed = record(body);
  if (!parsed) return undefined;
  const event = record(parsed.event);
  const actor = string(event?.user);
  const channelId = string(event?.channel);
  const workspaceId = string(parsed.team_id);
  const eventId = string(parsed.event_id);
  const command = parseText(string(event?.text));
  if (
    !actor ||
    !channelId ||
    !workspaceId ||
    !eventId ||
    !command ||
    workspaceId !== config.workspaceId ||
    channelId !== config.channelId ||
    !config.actorIds.includes(actor)
  )
    return undefined;
  const responseUrl = string(parsed.response_url);
  const threadTs = string(event?.thread_ts) ?? string(event?.ts);
  return {
    provider: "slack",
    eventId,
    actor,
    channelId,
    workspaceId,
    replyTarget: {
      provider: "slack",
      channelId,
      ...(responseUrl === undefined ? {} : { responseUrl }),
      ...(threadTs === undefined ? {} : { threadTs }),
    },
    command,
  };
}

function verifySlackSignature(rawBody: string, headers: Headers, config: SlackIngressConfig, now: number): boolean {
  const timestamp = headers.get("x-slack-request-timestamp");
  const signature = headers.get("x-slack-signature");
  if (!timestamp || !signature || !/^\d+$/.test(timestamp) || !/^v0=[0-9a-f]{64}$/i.test(signature)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(now - seconds * 1_000) > (config.replayWindowSeconds ?? 300) * 1_000)
    return false;
  const expected = `v0=${createHmac("sha256", config.signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

function parseText(text: string | undefined): ChatCommand | undefined {
  const parts = text?.trim().split(/\s+/) ?? [];
  if (parts[0] === "review" && parts.length === 2)
    return { kind: "review" as const, pullRequestUrl: unwrapLink(parts[1]!) };
  if (parts[0] === "status" && parts.length <= 2)
    return parts[1] === undefined ? { kind: "status" } : { kind: "status", id: parts[1] };
  if (parts[0] === "cancel" && parts.length === 2) return { kind: "cancel" as const, id: parts[1]! };
  return undefined;
}
/** Slack sends a pasted URL as `<https://…>`, or `<https://…|label>` when it shows a label. */
function unwrapLink(text: string): string {
  return /^<([^|>]+)(\|[^>]*)?>$/.exec(text)?.[1] ?? text;
}
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const string = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;
