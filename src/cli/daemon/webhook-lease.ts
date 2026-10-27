import type { VerifiedGitHubWebhook } from "../../github-user/webhooks.js";
import type { Repositories } from "../../storage/repositories.js";

export class WebhookClaimLostError extends Error {
  constructor(deliveryId: string, options?: ErrorOptions) {
    super(`Webhook delivery ${deliveryId} claim is no longer current`, options);
    this.name = "WebhookClaimLostError";
  }
}

export async function withWebhookClaimHeartbeat(
  repositories: Repositories,
  deliveryId: string,
  claimToken: string,
  intervalMs: number,
  work: (assertClaim: () => void) => Promise<void>,
): Promise<void> {
  let lost = false;
  const assertClaim = (): void => {
    if (lost) throw new WebhookClaimLostError(deliveryId);
  };
  const heartbeat = setInterval(() => {
    try {
      repositories.heartbeatWebhookDeliveryClaim(deliveryId, claimToken);
    } catch {
      lost = true;
    }
  }, intervalMs);
  try {
    await work(assertClaim);
    assertClaim();
  } catch (error) {
    if (lost && !(error instanceof WebhookClaimLostError)) {
      throw new WebhookClaimLostError(deliveryId, { cause: error });
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}
export function webhookMatchesRepositoryHost(webhook: VerifiedGitHubWebhook, host: string | undefined): boolean {
  if (host === undefined) return false;
  if (webhook.payload === null || typeof webhook.payload !== "object" || Array.isArray(webhook.payload)) return false;
  const repository = (webhook.payload as Record<string, unknown>).repository;
  if (repository === null || typeof repository !== "object" || Array.isArray(repository)) return false;
  const htmlUrl = (repository as Record<string, unknown>).html_url;
  try {
    return typeof htmlUrl === "string" && new URL(htmlUrl).host === host;
  } catch {
    return false;
  }
}
