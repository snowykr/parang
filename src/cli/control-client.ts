import { readFileSync } from "node:fs";
import type { Client, Dispatcher } from "undici/index.js";
import {
  ControlError,
  type ControlErrorCode,
  type ControlResponse,
  type ControlService,
  controlOperations,
  controlPath,
} from "../control/protocol.js";

const DEFAULT_ENDPOINT = "https://localhost:8787";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
type TransportResponse = Pick<Response, "headers" | "ok" | "status"> & {
  readonly body: Response["body"] | Dispatcher.ResponseData["body"];
};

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
  readonly ca?: string;
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export function createControlClient(options: ControlClientOptions = {}): ControlService {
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

      let client: Client | undefined;
      try {
        let response: TransportResponse;
        try {
          const url = new URL(`${endpoint}${controlPath}`);
          const init = {
            method: "POST",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body,
            redirect: "error" as const,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          };
          if (options.fetch !== undefined) {
            response = await options.fetch(url, init);
          } else {
            const caPath = process.env.PARANG_CONTROL_CA_FILE;
            const ca = options.ca ?? (caPath === undefined ? undefined : readFileSync(caPath, "utf8"));
            // Explicit npm entry avoids Bun's built-in, fetch-backed undici shim.
            const { Client: UndiciClient } = await import("undici/index.js");
            client = new UndiciClient(url.origin, {
              pipelining: 0,
              connect: { rejectUnauthorized: true, ...(ca === undefined ? {} : { ca }) },
            });
            response = await requestControl(client, init);
          }
        } catch (error) {
          throw new ControlError(
            "UNAVAILABLE",
            `Control service request failed or timed out: ${redactToken(transportCause(error), token)}`,
          );
        }

        const responseText = await readBoundedResponse(response);
        const envelope = parseEnvelope(responseText);
        if (envelope.ok) {
          if (!response.ok) throw inconsistentResponse();
          return envelope.data;
        }

        if (!statusesByErrorCode[envelope.error.code].includes(response.status)) throw inconsistentResponse();
        throw new ControlError(
          envelope.error.code,
          redactToken(envelope.error.message, token),
          envelope.error.diagnosticId,
        );
      } finally {
        await client?.destroy();
      }
    },
  };
}

async function requestControl(
  client: Client,
  init: { headers: Record<string, string>; body: string; signal: AbortSignal },
): Promise<TransportResponse> {
  const incoming = await client.request({
    path: controlPath,
    method: "POST",
    headers: init.headers,
    body: init.body,
    signal: init.signal,
    idempotent: false,
  });
  const status = incoming.statusCode;
  if (status >= 300 && status < 400) throw new Error("Control service redirect rejected");
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.append(name, value);
    }
  }
  return { body: incoming.body, status, ok: status >= 200 && status < 300, headers };
}

function validateEndpoint(value: string): string {
  let url: URL;
  try {
    if (value.length === 0 || value !== value.trim() || !/^[a-z][a-z\d+.-]*:\/\/[^/?#\\\s]+\/?$/i.test(value)) {
      throw new Error();
    }
    url = new URL(value);
  } catch {
    throw new ControlError("USAGE", "PARANG_CONTROL_URL must be an HTTPS URL without a path");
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

  if (url.protocol !== "https:") {
    throw new ControlError("USAGE", "PARANG_CONTROL_URL must use authenticated HTTPS, including on loopback");
  }

  return url.origin;
}

async function readBoundedResponse(response: TransportResponse): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_RESPONSE_BYTES) {
    try {
      if (response.body !== null && "dump" in response.body) {
        await response.body.dump({ limit: MAX_RESPONSE_BYTES });
      } else {
        await response.body?.cancel();
      }
    } catch {}
    throw new ControlError("FAILED", "Control service response exceeds the size limit");
  }

  if (response.body === null) return "";

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const value of response.body) {
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new ControlError("FAILED", "Control service response exceeds the size limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ControlError) throw error;
    throw new ControlError("UNAVAILABLE", "Control service response could not be read");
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
  const { code, message, diagnosticId } = parsed.error;
  // diagnosticId is optional and additive: the daemon adds it to failures it can correlate with a log line.
  const errorKeys = diagnosticId === undefined ? ["code", "message"] : ["code", "message", "diagnosticId"];
  if (!hasExactlyKeys(parsed.error, errorKeys)) throw invalidEnvelope();
  if (!isControlErrorCode(code) || typeof message !== "string") throw invalidEnvelope();
  if (diagnosticId !== undefined && typeof diagnosticId !== "string") throw invalidEnvelope();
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

/** What the connection reported: its message and the system or TLS error code (ECONNREFUSED, ENOTFOUND, DEPTH_ZERO_SELF_SIGNED_CERT…). */
function transportCause(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const failure = error as { readonly code?: unknown; readonly cause?: { readonly code?: unknown } } | null;
  const code = failure?.cause?.code ?? failure?.code;
  return typeof code === "string" && !message.includes(code) ? `${message} (${code})` : message;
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
