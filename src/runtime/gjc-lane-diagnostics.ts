import type { GjcLaneFailureCategory } from "../providers/gjc-review-broker-protocol.js";

/** Mirrors JSON serialization while rejecting values JSON cannot represent. */
export function sanitizeLaneContextValue(value: unknown): unknown {
  if (typeof value === "string" || typeof value === "boolean" || value === null) return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("lane context contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map((child) => child === undefined ? null : sanitizeLaneContextValue(child));
  if (typeof value !== "object") throw new Error("lane context contains a non-JSON value");
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === undefined) continue;
    result[key] = sanitizeLaneContextValue(child);
  }
  return result;
}

/** Removes the executable host tool array before building broker-safe model context. */
export function prepareLaneModelContext(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("lane context must be an object");
  const { tools: _executableTools, ...context } = value as Record<string, unknown>;
  return sanitizeLaneContextValue(context) as Record<string, unknown>;
}

export interface LaneTerminalMessage {
  readonly stopReason?: string;
  readonly text?: string;
  readonly errorMessage?: string;
  readonly errorKind?: string;
  readonly errorStatus?: number;
  readonly transportFailure?: unknown;
  readonly cause?: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function assistantMessage(value: unknown): Record<string, unknown> | undefined {
  const source = record(value);
  if (!source) return undefined;
  const nested = source.message ?? source.error ?? source.partial;
  return record(nested) ?? source;
}

function messageText(value: unknown): string | undefined {
  const source = record(value);
  const content = source?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((part): part is Record<string, unknown> => {
      const candidate = record(part);
      return candidate !== undefined && candidate.type === "text" && typeof candidate.text === "string";
    })
    .map((part) => part.text as string)
    .join("");
  return text;
}

/**
 * Reads both pi-ai terminal events (`event.error`/`event.message`) and the
 * final AssistantMessage retained in agent-core state.  The latter is the
 * authority for error metadata when a transport omits it from the stream.
 */
export function readLaneTerminalMessage(value: unknown): LaneTerminalMessage {
  const source = record(value);
  const message = assistantMessage(value);
  const stopReason = typeof message?.stopReason === "string"
    ? message.stopReason
    : typeof source?.reason === "string"
      ? source.reason
      : undefined;
  const errorMessage = typeof message?.errorMessage === "string"
    ? message.errorMessage
    : typeof source?.errorMessage === "string"
      ? source.errorMessage
      : typeof source?.error === "string"
        ? source.error
      : undefined;
  const errorKind = typeof message?.errorKind === "string"
    ? message.errorKind
    : typeof source?.errorKind === "string"
      ? source.errorKind
      : undefined;
  const errorStatus = typeof message?.errorStatus === "number" && Number.isSafeInteger(message.errorStatus)
    ? message.errorStatus
    : typeof source?.errorStatus === "number" && Number.isSafeInteger(source.errorStatus)
      ? source.errorStatus
      : undefined;
  const transportFailure = message?.transportFailure ?? source?.transportFailure;
  const cause = message?.cause ?? source?.cause;
  const text = messageText(message);
  return Object.freeze({
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(text === undefined ? {} : { text }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
    ...(errorKind === undefined ? {} : { errorKind }),
    ...(errorStatus === undefined ? {} : { errorStatus }),
    ...(transportFailure === undefined ? {} : { transportFailure }),
    ...(cause === undefined ? {} : { cause }),
  });
}

export interface LaneRetryClassificationInput {
  readonly errorMessage?: string;
  readonly errorKind?: string;
  readonly errorStatus?: number;
  readonly rootCause?: string;
  readonly transportFailure?: unknown;
}

/**
 * Applies a fail-closed retry policy to typed provider/network evidence.  A
 * generic transport label is not sufficient on its own: protocol, auth, and
 * malformed-request failures must remain terminal.
 */
export function isRetryableLaneFailure(input: LaneRetryClassificationInput): boolean {
  const status = input.errorStatus;
  const transport = record(input.transportFailure);
  const transportStatus = typeof transport?.status === "number" && Number.isSafeInteger(transport.status) ? transport.status : undefined;
  const effectiveStatus = status ?? transportStatus;
  if (effectiveStatus !== undefined && (effectiveStatus === 408 || effectiveStatus === 425 || effectiveStatus === 429 || (effectiveStatus >= 500 && effectiveStatus <= 599))) return true;
  if (effectiveStatus !== undefined && effectiveStatus >= 400 && effectiveStatus <= 499) return false;

  const values: string[] = [];
  for (const value of [input.errorMessage, input.errorKind, input.rootCause]) {
    if (typeof value === "string" && value.length > 0) values.push(value);
  }
  if (transport) {
    for (const key of ["kind", "providerCode", "anthropicErrorType", "openaiErrorCode", "status"]) {
      const value = transport[key];
      if (typeof value === "string" || typeof value === "number") values.push(String(value));
    }
  }
  const text = values.join(" ").toLowerCase();
  if (/(?:invalid[_ -]?api[_ -]?key|authentication[_ -]?error|permission[_ -]?denied|forbidden|invalid[_ -]?request|bad[_ -]?request|content[_ -]?(?:policy|filter)|invalid_prompt)/i.test(text)) return false;
  if (/(?:\b(?:timeout|timed out|etimedout|stream_first_event_timeout)\b|connection\s+(?:reset|refused|closed|timed out)|\bconnection[_ -]?(?:error|reset|refused)\b|\b(?:econnreset|econnrefused|ehostunreach|enetunreach|enotfound|eai_again)\b|\bnetwork\s+(?:error|failure|unreachable)\b|\b(?:fetch failed|socket|dns|tls|ssl)\b|\b(?:worker\s+)?disconnected\b|\bworker\s+exit(?:ed)?\b|\b(?:try again|temporar(?:y|ily)|service unavailable|upstream overloaded|overloaded)\b|\b(?:too many requests|rate[- ]?limit(?:ed)?|rate_limit)\b|\b(?:408|425|429|5\d\d)\b)/i.test(text)) return true;
  return /(?:^|[\s_:.-])(?:timeout|network|rate_limit|rate_limit_error|rate_limit_exceeded|too_many_requests|overloaded|server_error|service_unavailable)(?:$|[\s_:.-])/i.test(text);
}

/** Classifies the SDK terminal assistant message before schema extraction. */
export function classifyLaneTerminalMessage(message: LaneTerminalMessage): GjcLaneFailureCategory | undefined {
  if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "abort") return "assistant_error";
  if (message.errorMessage !== undefined && message.errorMessage.trim().length > 0) return "assistant_error";
  if (message.stopReason === "length") return "assistant_truncated";
  if (message.text === undefined || message.text.trim().length === 0) return "no_completion_text";
  return undefined;
}
