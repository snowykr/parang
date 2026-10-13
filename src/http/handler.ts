import { type GitHubWebhookHeaders, type VerifiedGitHubWebhook, verifyGitHubWebhook } from "../github-user/webhooks.js";

export type WebhookDispatch = (webhook: VerifiedGitHubWebhook) => Promise<void>;

export type WebhookVerifier = (
  rawBody: Uint8Array,
  headers: GitHubWebhookHeaders,
  secret: string,
) => VerifiedGitHubWebhook;

export interface WebhookHandlerOptions {
  readonly secret: string;
  readonly dispatch: WebhookDispatch;
  readonly maxBodyBytes?: number;
  readonly verify?: WebhookVerifier;
  /** Receives unexpected verifier or dispatch failures without exposing them to clients. */
  readonly diagnose?: (component: "webhook-verifier" | "webhook-dispatch", error: unknown) => void;
}

export const defaultMaxBodyBytes = 1024 * 1024;

function failure(status: number, message: string): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  return value.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function parseContentLength(value: string | null): number | null {
  if (value === null) return null;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return Number.NaN;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : Number.NaN;
}

async function readBoundedBody(request: Request, maximum: number): Promise<Uint8Array> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maximum) throw new RangeError("Webhook body exceeds configured limit");
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function headersFrom(request: Request): GitHubWebhookHeaders {
  const event = request.headers.get("x-github-event");
  const deliveryId = request.headers.get("x-github-delivery");
  const signature = request.headers.get("x-hub-signature-256");
  return {
    ...(event === null ? {} : { "x-github-event": event }),
    ...(deliveryId === null ? {} : { "x-github-delivery": deliveryId }),
    ...(signature === null ? {} : { "x-hub-signature-256": signature }),
  };
}

function diagnose(
  options: WebhookHandlerOptions,
  component: "webhook-verifier" | "webhook-dispatch",
  error: unknown,
): void {
  try {
    options.diagnose?.(component, error);
  } catch {
    // Diagnostics must not alter the webhook response.
  }
}

/** Validates ingress metadata and raw HMAC before the injected verifier parses the payload. */
export function createWebhookHandler(options: WebhookHandlerOptions): (request: Request) => Promise<Response> {
  if (options.secret.length === 0) throw new TypeError("GitHub webhook secret must not be empty");
  const maximum = options.maxBodyBytes ?? defaultMaxBodyBytes;
  if (!Number.isSafeInteger(maximum) || maximum < 1)
    throw new TypeError("Webhook body limit must be a positive safe integer");
  const verify = options.verify ?? verifyGitHubWebhook;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return failure(405, "Method not allowed");
    if (!isJsonContentType(request.headers.get("content-type")))
      return failure(415, "Expected application/json content type");
    const declaredLength = parseContentLength(request.headers.get("content-length"));
    if (Number.isNaN(declaredLength)) return failure(400, "Invalid content length");
    if (declaredLength !== null && declaredLength > maximum) return failure(413, "Webhook body too large");

    let rawBody: Uint8Array;
    try {
      rawBody = await readBoundedBody(request, maximum);
    } catch (error) {
      return error instanceof RangeError
        ? failure(413, "Webhook body too large")
        : failure(400, "Unable to read webhook body");
    }

    let webhook: VerifiedGitHubWebhook;
    try {
      webhook = verify(rawBody, headersFrom(request), options.secret);
    } catch (error) {
      if (verify === verifyGitHubWebhook) return failure(401, "Invalid GitHub webhook");
      diagnose(options, "webhook-verifier", error);
      return failure(500, "Webhook verification failed");
    }
    try {
      await options.dispatch(webhook);
      return new Response(null, { status: 202 });
    } catch (error) {
      diagnose(options, "webhook-dispatch", error);
      return failure(500, "Webhook dispatch failed");
    }
  };
}
