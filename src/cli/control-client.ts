import {
  ControlError,
  controlOperations,
  controlPath,
  type ControlErrorCode,
  type ControlResponse,
  type ControlService,
} from "../control/protocol.js";

const DEFAULT_ENDPOINT = "http://127.0.0.1:8787";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

const statusesByErrorCode: Readonly<Record<ControlErrorCode, readonly number[]>> = {
  USAGE: [400, 405, 413, 415],
  NOT_FOUND: [404],
  CONFLICT: [409],
  UNAUTHORIZED: [401, 403],
  UNAVAILABLE: [503],
  FAILED: [500],
};

export interface ControlClientOptions {
  readonly endpoint?: string;
  readonly token?: string;
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export function createControlClient(options: ControlClientOptions = {}): ControlService {
  const fetcher = options.fetch ?? globalThis.fetch;

  return {
    async execute(operation, input) {
      if (!(controlOperations as readonly string[]).includes(operation)) {
        throw new ControlError("USAGE", "Unknown control operation");
      }
      if (!isRecord(input)) throw new ControlError("USAGE", "Control operation input must be an object");

      const endpoint = validateEndpoint(options.endpoint ?? process.env.PARANG_CONTROL_URL ?? DEFAULT_ENDPOINT);
      const token = options.token ?? process.env.PARANG_CONTROL_TOKEN;
      if (token === undefined || !/^[\x21-\x7e]+$/.test(token)) {
        throw new ControlError("UNAUTHORIZED", "PARANG_CONTROL_TOKEN must contain a valid bearer token");
      }

      let body: string;
      try {
        body = JSON.stringify({ operation, input });
      } catch {
        throw new ControlError("USAGE", "Control operation input is not JSON-serializable");
      }

      let response: Response;
      try {
        response = await fetcher(`${endpoint}${controlPath}`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new ControlError("UNAVAILABLE", "Control service request failed or timed out");
      }

      const responseText = await readBoundedResponse(response);
      const envelope = parseEnvelope(responseText);
      if (envelope.ok) {
        if (!response.ok) throw inconsistentResponse();
        return envelope.data;
      }

      if (!statusesByErrorCode[envelope.error.code].includes(response.status)) throw inconsistentResponse();
      throw new ControlError(envelope.error.code, redactToken(envelope.error.message, token));
    },
  };
}

function validateEndpoint(value: string): string {
  let url: URL;
  try {
    if (value.length === 0 || value !== value.trim() || !/^[a-z][a-z\d+.-]*:\/\/[^/?#\\\s]+\/?$/i.test(value)) {
      throw new Error();
    }
    url = new URL(value);
  } catch {
    throw new ControlError("USAGE", "PARANG_CONTROL_URL must be an HTTP loopback or HTTPS URL without a path");
  }

  if (
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    throw new ControlError("USAGE", "PARANG_CONTROL_URL must not contain credentials, a path, a query, or a fragment");
  }

  const isHttpLoopback =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  if (!isHttpLoopback && url.protocol !== "https:") {
    throw new ControlError("USAGE", "PARANG_CONTROL_URL must use HTTP on loopback or HTTPS");
  }

  return url.origin;
}

async function readBoundedResponse(response: Response): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_RESPONSE_BYTES) {
    try {
      await response.body?.cancel();
    } catch {}
    throw new ControlError("FAILED", "Control service response exceeds the size limit");
  }

  if (response.body === null) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        try {
          await reader.cancel();
        } catch {}
        throw new ControlError("FAILED", "Control service response exceeds the size limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {}
    if (error instanceof ControlError) throw error;
    throw new ControlError("UNAVAILABLE", "Control service response could not be read");
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ControlError("FAILED", "Control service returned an invalid response");
  }
}

function parseEnvelope(value: string): ControlResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new ControlError("FAILED", "Control service returned an invalid response");
  }

  if (!isRecord(parsed) || typeof parsed.ok !== "boolean") throw invalidEnvelope();
  if (parsed.ok) {
    if (!hasExactlyKeys(parsed, ["ok", "data"])) throw invalidEnvelope();
    return parsed as ControlResponse;
  }

  if (!hasExactlyKeys(parsed, ["ok", "error"]) || !isRecord(parsed.error)) throw invalidEnvelope();
  if (!hasExactlyKeys(parsed.error, ["code", "message"])) throw invalidEnvelope();
  if (!isControlErrorCode(parsed.error.code) || typeof parsed.error.message !== "string") throw invalidEnvelope();
  return parsed as ControlResponse;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isControlErrorCode(value: unknown): value is ControlErrorCode {
  return typeof value === "string" && Object.hasOwn(statusesByErrorCode, value);
}

function redactToken(message: string, token: string): string {
  return message.split(token).join("[REDACTED]");
}

function invalidEnvelope(): ControlError {
  return new ControlError("FAILED", "Control service returned an invalid response");
}

function inconsistentResponse(): ControlError {
  return new ControlError("FAILED", "Control service returned an inconsistent response");
}
