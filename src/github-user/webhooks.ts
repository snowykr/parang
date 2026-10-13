import { createHmac, timingSafeEqual } from "node:crypto";

export interface GitHubWebhookHeaders {
  readonly "x-github-event"?: string;
  readonly "x-github-delivery"?: string;
  readonly "x-hub-signature-256"?: string;
}

export interface VerifiedGitHubWebhook {
  readonly deliveryId: string;
  readonly event: string;
  readonly payload: unknown;
}

function equalSignature(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

/** Validates GitHub's raw-body HMAC before parsing any untrusted JSON. */
export function verifyGitHubWebhook(
  rawBody: Uint8Array,
  headers: GitHubWebhookHeaders,
  secret: string,
): VerifiedGitHubWebhook {
  if (secret.length === 0) throw new TypeError("GitHub webhook secret must not be empty");
  const signature = headers["x-hub-signature-256"];
  const deliveryId = headers["x-github-delivery"];
  const event = headers["x-github-event"];
  if (
    typeof signature !== "string" ||
    typeof deliveryId !== "string" ||
    typeof event !== "string" ||
    deliveryId.length === 0 ||
    event.length === 0
  ) {
    throw new Error("Missing required GitHub webhook headers");
  }
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  if (!equalSignature(signature, expected)) throw new Error("Invalid GitHub webhook signature");
  try {
    return {
      deliveryId,
      event,
      payload: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody)) as unknown,
    };
  } catch {
    throw new Error("GitHub webhook body is not valid UTF-8 JSON");
  }
}
