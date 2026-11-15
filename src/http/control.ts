import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  ControlError,
  type ControlErrorCode,
  type ControlService,
  controlOperations,
  controlPath,
} from "../control/protocol.js";
import { errorLocation } from "../observability/logger.js";

const defaultMaxBodyBytes = 64 * 1024;
const minimumControlTokenLength = 32;
const bearerPrefix = /^Bearer ([^\s]+)$/i;
const operationSet: ReadonlySet<string> = new Set(controlOperations);

export interface ControlHandlerOptions {
  readonly token: string;
  readonly service: ControlService;
  readonly maxBodyBytes?: number;
  readonly diagnose?: (component: "control-service", error: unknown) => void;
}

type ErrorResponse = {
  readonly ok: false;
  readonly error: { readonly code: ControlErrorCode; readonly message: string; readonly diagnosticId?: string };
};

function errorResponse(status: number, code: ControlErrorCode, message: string, diagnosticId?: string): Response {
  const body: ErrorResponse = {
    ok: false,
    error: { code, message, ...(diagnosticId === undefined ? {} : { diagnosticId }) },
  };
  return Response.json(body, { status });
}

function statusForControlError(code: ControlErrorCode): number | undefined {
  switch (code) {
    case "USAGE":
      return 400;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "UNAUTHORIZED":
      return 401;
    case "UNAVAILABLE":
      return 503;
    case "FAILED":
      return 500;
    default:
      return undefined;
  }
}

function tokenDigest(token: string): Uint8Array {
  return createHash("sha256").update(token).digest();
}

function hasValidBearerToken(authorization: string | null, expectedDigest: Uint8Array): boolean {
  const candidate = authorization?.match(bearerPrefix)?.[1] ?? "";
  return timingSafeEqual(tokenDigest(candidate), expectedDigest);
}

function isJsonContentType(value: string | null): boolean {
  return value !== null && value.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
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
      if (next.value.byteLength > maximum - length) {
        try {
          await reader.cancel();
        } catch {
          // Preserve the size-limit error even if the request stream cannot be cancelled.
        }
        throw new RangeError("Control request body exceeds configured limit");
      }
      length += next.value.byteLength;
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

function redactControlText(value: string, token: string): string {
  return value
    .split(token)
    .join("[redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 [redacted]")
    .replace(
      /\b([a-z0-9_.-]*(?:token|secret|password|api[_-]?key)[a-z0-9_.-]*)(["']?\s*[:=]\s*)(?:"(?:\\(?:[\s\S]|$)|[^"\\])*(?:"|$)|'(?:\\(?:[\s\S]|$)|[^'\\])*(?:'|$)|[^\s"'&,;}]+)/gi,
      "$1$2[redacted]",
    );
}

/** Upstream failures may embed private payload text, so a cause chain contributes only its identity and throw site. */
function causeIdentity(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < 3 && current instanceof Error; depth += 1) {
    const location = errorLocation(current);
    parts.push(location === undefined ? current.name : `${current.name} at ${location}`);
    current = current.cause;
  }
  return parts.length === 0 ? "" : ` caused by ${parts.join(" <- ")}`;
}

/** Builds the sanitized diagnostic line and the correlation id returned to the caller. */
function failureDiagnostic(
  options: ControlHandlerOptions,
  operation: string,
  error: unknown,
): { readonly message: string; readonly diagnosticId: string; readonly errorName: string | undefined } {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "Unexpected control failure";
  const redacted = redactControlText(`${operation} failed: ${message}${causeIdentity(error)}`, options.token);
  // A hash of the redacted message would confirm message content and repeat per
  // failure class, so a random per-request id is the only useful correlation key.
  const diagnosticId = randomUUID();
  return {
    message: `${redacted} [diagnostic ${diagnosticId}]`,
    diagnosticId,
    errorName: error instanceof Error ? redactControlText(error.name, options.token) : undefined,
  };
}

function diagnose(options: ControlHandlerOptions, message: string, name: string | undefined): void {
  try {
    const error = new Error(message);
    if (name !== undefined) error.name = name;
    options.diagnose?.("control-service", error);
  } catch {
    // Diagnostics must not alter the control response.
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function validateControlToken(token: string): void {
  if (token.length === 0) throw new TypeError("Control API token must not be empty");
  if (!/^[\x21-\x7e]+$/.test(token)) throw new TypeError("Control API token must be a valid bearer token");
  if (token.length < minimumControlTokenLength) {
    throw new TypeError(`Control API token must be at least ${minimumControlTokenLength} printable ASCII characters`);
  }
}

/** Creates the authenticated, machine-only control API handler. */
export function createControlHandler(options: ControlHandlerOptions): (request: Request) => Promise<Response> {
  validateControlToken(options.token);
  const maximum = options.maxBodyBytes ?? defaultMaxBodyBytes;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > defaultMaxBodyBytes) {
    throw new TypeError("Control API body limit must be between 1 and 65536 bytes");
  }
  const expectedDigest = tokenDigest(options.token);

  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== controlPath) {
      return errorResponse(404, "NOT_FOUND", "Control endpoint not found");
    }
    if (request.headers.has("origin")) {
      return errorResponse(403, "UNAUTHORIZED", "Origin requests are not allowed");
    }
    if (request.method !== "POST") {
      return errorResponse(405, "USAGE", "Method not allowed");
    }
    if (!hasValidBearerToken(request.headers.get("authorization"), expectedDigest)) {
      return errorResponse(401, "UNAUTHORIZED", "Unauthorized");
    }
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return errorResponse(415, "USAGE", "Expected application/json content type");
    }

    const declaredLength = parseContentLength(request.headers.get("content-length"));
    if (Number.isNaN(declaredLength)) {
      return errorResponse(400, "USAGE", "Invalid content length");
    }
    if (declaredLength !== null && declaredLength > maximum) {
      return errorResponse(413, "USAGE", "Control request body too large");
    }

    let body: Uint8Array;
    try {
      body = await readBoundedBody(request, maximum);
    } catch (error) {
      return error instanceof RangeError
        ? errorResponse(413, "USAGE", "Control request body too large")
        : errorResponse(400, "USAGE", "Unable to read control request body");
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return errorResponse(400, "USAGE", "Malformed JSON request body");
    }
    if (!isPlainObject(envelope)) {
      return errorResponse(400, "USAGE", "Expected a control request object");
    }
    const keys = Object.keys(envelope);
    if (keys.length !== 2 || !Object.hasOwn(envelope, "operation") || !Object.hasOwn(envelope, "input")) {
      return errorResponse(400, "USAGE", "Expected only operation and input fields");
    }
    const { operation, input } = envelope;
    if (typeof operation !== "string" || !operationSet.has(operation)) {
      return errorResponse(400, "USAGE", "Unknown control operation");
    }
    if (!isPlainObject(input)) {
      return errorResponse(400, "USAGE", "Expected input to be an object");
    }

    try {
      const data = await options.service.execute(operation as (typeof controlOperations)[number], input);
      return Response.json({ ok: true, data });
    } catch (error) {
      if (error instanceof ControlError) {
        const status = statusForControlError(error.code);
        if (status !== undefined) {
          const message = error.message.split(options.token).join("[redacted]");
          return errorResponse(status, error.code, message);
        }
      }
      const diagnostic = failureDiagnostic(options, operation, error);
      diagnose(options, diagnostic.message, diagnostic.errorName);
      return errorResponse(500, "FAILED", "Control operation failed", diagnostic.diagnosticId);
    }
  };
}
