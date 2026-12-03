import type { GhGateway } from "../github-user/gh-gateway.js";
import { publishCheckoutPolicyComment, reconcileCheckoutPolicyComment } from "../github-user/publisher.js";
import type { Repositories } from "../storage/repositories.js";
import {
  assertCheckoutPolicyNoticePayload,
  type CheckoutPolicyNotice,
  type CheckoutPolicyNoticeClaim,
} from "../storage/repository-types.js";

/** Only a confirmed fresh authority revocation, never a transient lookup failure. */
export class CheckoutPolicyNoticeAuthorityRevokedError extends Error {
  constructor() {
    super("Checkout policy notice authority was revoked");
    this.name = "CheckoutPolicyNoticeAuthorityRevokedError";
  }
}

export interface CheckoutPolicyNoticeOptions {
  readonly repositories: Repositories;
  readonly gateway: GhGateway;
  readonly notice: CheckoutPolicyNotice;
  /** The host fixed when constructing this authenticated gateway. */
  readonly githubHost: string;
  readonly signal: AbortSignal;
}

export interface CheckoutPolicyNoticeDeliveryOptions extends CheckoutPolicyNoticeOptions {
  /** Fresh runtime authority, including publisher pins, remote PR and execution custody. */
  readonly verifyAuthority: (claim: CheckoutPolicyNoticeClaim) => Promise<void>;
  readonly retryAt: () => string;
}

function target(options: CheckoutPolicyNoticeOptions, notice: CheckoutPolicyNotice) {
  assertCheckoutPolicyNoticePayload(notice.identity, notice.actionKey, notice.marker, notice.body, notice.bodyDigest);
  const repository = options.repositories.getRepository(notice.identity.repositoryId);
  if (
    !repository ||
    repository.provider !== "github" ||
    notice.publicationTarget !== "pr_comment" ||
    options.githubHost !== repository.githubHost ||
    options.githubHost !== notice.identity.githubHost ||
    options.githubHost !== notice.publisherHost ||
    !/^[1-9][0-9]*$/.test(notice.publisherUserId)
  )
    throw new Error("Checkout policy notice repository or publisher binding is unavailable");
  return {
    owner: repository.owner,
    repo: repository.name,
    number: notice.identity.pullRequestNumber,
    headSha: notice.identity.headSha,
  };
}

function sealClaim(claim: CheckoutPolicyNoticeClaim, notice: CheckoutPolicyNotice): CheckoutPolicyNoticeClaim {
  if (
    claim.id !== notice.id ||
    claim.actionKey !== notice.actionKey ||
    claim.marker !== notice.marker ||
    claim.body !== notice.body ||
    claim.bodyDigest !== notice.bodyDigest ||
    claim.publisherUserId !== notice.publisherUserId ||
    claim.publisherHost !== notice.publisherHost ||
    claim.authorizingBlockReceiptId !== notice.authorizingBlockReceiptId
  )
    throw new Error("Checkout policy notice claim no longer matches the supplied seal");
  return Object.freeze({
    ...claim,
    identity: Object.freeze({ ...claim.identity }),
    authority: Object.freeze({ ...claim.authority }),
  });
}

function markAmbiguous(repositories: Repositories, claim: CheckoutPolicyNoticeClaim): void {
  try {
    repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous");
  } catch {
    // The irreversible fence or reconciliation lease remains durable recovery evidence.
  }
}

function defer(options: CheckoutPolicyNoticeDeliveryOptions, claim: CheckoutPolicyNoticeClaim): void {
  try {
    options.repositories.deferCheckoutPolicyNotice(claim, "checkout_policy_notice_transient", options.retryAt());
  } catch {
    // Do not invent a schedule or state if persistence fails; the claim expires normally.
  }
}

/** One bounded delivery attempt; notice state never implies normal review completion. */
export async function deliverCheckoutPolicyNotice(options: CheckoutPolicyNoticeDeliveryOptions): Promise<void> {
  if (options.signal.aborted) return;
  let pr: ReturnType<typeof target>;
  try {
    pr = target(options, options.notice);
  } catch {
    return;
  }
  // Discovery precedes even reservation. An inconclusive read may only spend a
  // bounded deferral after claiming; it is never reusable absence evidence.
  const discovery = await reconcileCheckoutPolicyComment(
    options.gateway,
    pr,
    options.notice.body,
    options.notice.publisherUserId,
  );
  if (options.signal.aborted) return;
  let claim: CheckoutPolicyNoticeClaim;
  try {
    const reserved = options.repositories.claimCheckoutPolicyNotice(options.notice.id);
    if (!reserved) return;
    claim = reserved;
  } catch {
    return;
  }
  let fenced = false;
  let revoked = false;
  try {
    claim = sealClaim(claim, options.notice);
    pr = target(options, claim);
    if (discovery.kind === "INCONCLUSIVE" || options.signal.aborted) {
      defer(options, claim);
      return;
    }
    const verify = async () => {
      if (options.signal.aborted) throw new DOMException("Shutdown before notice publication", "AbortError");
      // Recheck local host/publisher binding after asynchronous discovery.
      target(options, claim);
      try {
        await options.verifyAuthority(claim);
      } catch (error) {
        revoked = error instanceof CheckoutPolicyNoticeAuthorityRevokedError;
        throw error;
      }
      if (options.signal.aborted) throw new DOMException("Shutdown before notice publication", "AbortError");
      target(options, claim);
    };
    if (discovery.kind === "MATCH") {
      await verify();
      if (options.signal.aborted) {
        defer(options, claim);
        return;
      }
      target(options, claim);
      if (!options.repositories.confirmCheckoutPolicyNotice(claim, discovery.publication, "remote_recovered"))
        defer(options, claim);
      return;
    }
    // The transport intentionally scans again after reservation. Its recovered
    // result is evidence only and must receive fresh authority before confirmation.
    const result = await publishCheckoutPolicyComment(
      options.gateway,
      pr,
      claim.body,
      claim.publisherUserId,
      verify,
      () => {
        if (options.signal.aborted) throw new DOMException("Shutdown before notice fence", "AbortError");
        target(options, claim);
        if (!options.repositories.fenceCheckoutPolicyNotice(claim))
          throw new Error("Checkout policy notice final CAS rejected publication");
        fenced = true;
      },
    );
    if (result.kind === "inconclusive") {
      if (fenced) markAmbiguous(options.repositories, claim);
      else if (revoked && !options.signal.aborted)
        options.repositories.stopCheckoutPolicyNotice(claim, "checkout_policy_notice_authority_revoked");
      else defer(options, claim);
      return;
    }
    if (result.kind === "recovered") await verify();
    if (options.signal.aborted) {
      if (fenced) markAmbiguous(options.repositories, claim);
      else defer(options, claim);
      return;
    }
    target(options, claim);
    const confirmed = options.repositories.confirmCheckoutPolicyNotice(
      claim,
      result.publication,
      result.kind === "published" ? "local_post" : "remote_recovered",
    );
    if (!confirmed) {
      if (fenced) markAmbiguous(options.repositories, claim);
      else defer(options, claim);
    }
  } catch {
    if (fenced) markAmbiguous(options.repositories, claim);
    else if (revoked && !options.signal.aborted) {
      try {
        options.repositories.stopCheckoutPolicyNotice(claim, "checkout_policy_notice_authority_revoked");
      } catch {
        // Preserve the claim for independent recovery if stopping cannot persist.
      }
    } else defer(options, claim);
  }
}

/** One independent exact-action read; never rebinds authority or posts a review. */
export async function reconcileCheckoutPolicyNotice(options: CheckoutPolicyNoticeOptions): Promise<void> {
  if (options.signal.aborted) return;
  try {
    target(options, options.notice);
  } catch {
    return;
  }
  let claim: CheckoutPolicyNoticeClaim;
  try {
    const reserved = options.repositories.claimCheckoutPolicyNoticeReconciliation(options.notice.id);
    if (!reserved) return;
    claim = reserved;
  } catch {
    return;
  }
  try {
    claim = sealClaim(claim, options.notice);
    const pr = target(options, claim);
    if (options.signal.aborted) {
      markAmbiguous(options.repositories, claim);
      return;
    }
    const result = await reconcileCheckoutPolicyComment(options.gateway, pr, claim.body, claim.publisherUserId);
    target(options, claim);
    if (options.signal.aborted || result.kind === "INCONCLUSIVE") {
      markAmbiguous(options.repositories, claim);
    } else if (result.kind === "MATCH") {
      if (!options.repositories.confirmCheckoutPolicyNotice(claim, result.publication, "remote_recovered"))
        markAmbiguous(options.repositories, claim);
    } else {
      // Storage requires a second, independently claimed absence observation.
      // Do not loop or guess whether this invocation exhausted that budget.
      options.repositories.observeCheckoutPolicyNoticeAbsent(claim);
    }
  } catch {
    markAmbiguous(options.repositories, claim);
  }
}
