import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { isGitHubPublicationLogin } from "../github-user/types.js";
import { type ComputeEnvironmentConfiguration, undispatchedRemoteReservationSql } from "./compute-environments.js";
import { ControllerWorktreeCustody } from "./controller-worktree-custody.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import {
  type ActionReservation,
  assertCheckoutPolicyNoticePayload,
  assertPublicationPayloadV2,
  type CheckoutPolicyNotice,
  type CheckoutPolicyNoticeAuthority,
  type CheckoutPolicyNoticeClaim,
  type CheckoutPolicyNoticeIdentity,
  type CheckoutPolicyNoticePublication,
  type CheckoutPolicyNoticeSafeCode,
  type CheckoutPolicyNoticeState,
  canonicalCheckoutPolicyNoticeIdentity,
  checkoutPolicyNoticeConditionDigest,
  type LegacyPublicationPublisherAttestationCandidateV2,
  type LegacyPublicationPublisherAttestationRequestV2,
  type LegacyPublicationPublisherAttestationV2,
  type LegacyRepositoryHostBindingRequestV1,
  type LegacyRepositoryHostBindingV1,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  type OutboxMessage,
  PublicationIdentityConflictError,
  type PublicationIntentV2Identity,
  type PublicationReconciliationObservation,
  type PublicationReconciliationWorkItem,
  type PublicationReviewResult,
  type PublicationTarget,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
  ReviewIngressPayloadConflictError,
  type StartupReconciliation,
} from "./repository-types.js";
import { confirmedReviewAnswersProjectedRequestSql, RepositoryWork } from "./repository-work.js";
import { checkoutPolicyBlockCustodySql } from "./schema.js";

/**
 * Projected request epoch visible to a job-owned fence: the single
 * `review_requests` row for the action's exact head, cleared or not, read in the
 * fence statement itself. Presence at the transaction orders it; wall-clock
 * times are never compared.
 */
const projectedRequestEpochAtFenceSql = `(SELECT COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at)
        FROM review_requests AS requests
        JOIN review_publication_intents AS intents ON intents.id = action_reservations.publication_intent_id
        WHERE requests.repository_id = intents.repository_id
          AND requests.pull_request_number = intents.pull_request_number
          AND intents.channel = 'review'
          AND lower(requests.head_sha) = lower(intents.head_sha))`;

/**
 * Rewrites an action detail while carrying the code-owned fence snapshot of the
 * projected request epoch forward. Any value on the supplied detail is dropped;
 * only the value already stored on the action row is retained.
 */
const actionDetailRetainingProjectedRequestEpochAtFenceSql = `json_patch(?, json_object(
          'projectedRequestEpochAtFence', CASE WHEN json_valid(detail_json) THEN
            json_extract(detail_json, '$.projectedRequestEpochAtFence') END))`;

function assertPublisherIdHost(userId: string, publisherHost: string): void {
  if (typeof userId !== "string" || !/^[1-9][0-9]*$/.test(userId) || userId.trim() !== userId)
    throw new TypeError("publisher user ID must be a canonical positive decimal string");
  try {
    const host = new URL(`https://${publisherHost}`);
    if (
      typeof publisherHost !== "string" ||
      publisherHost.length > 255 ||
      host.host !== publisherHost ||
      host.username !== "" ||
      host.password !== "" ||
      host.pathname !== "/" ||
      host.search !== "" ||
      host.hash !== "" ||
      host.hostname.endsWith(".") ||
      host.hostname === "api.github.com" ||
      (!host.hostname.startsWith("[") &&
        host.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    )
      throw new Error("invalid host");
  } catch {
    throw new TypeError("publisher requires a canonical HTTPS GitHub host");
  }
}

function verifiedPublicationReview(
  review: PublicationReviewResult | undefined,
  headSha: string,
  target: PublicationTarget,
  verdict: string,
): PublicationReviewResult {
  if (
    !review ||
    !Number.isSafeInteger(review.reviewId) ||
    review.reviewId <= 0 ||
    typeof review.reviewHeadSha !== "string" ||
    review.reviewHeadSha.toLowerCase() !== headSha.toLowerCase() ||
    review.reviewState !== (target === "pr_comment" ? "COMMENTED" : verdict) ||
    typeof review.submittedAt !== "string" ||
    !Number.isFinite(Date.parse(review.submittedAt))
  )
    throw new TypeError("Publication result does not match its sealed native review");
  return {
    reviewId: review.reviewId,
    reviewHeadSha: review.reviewHeadSha.toLowerCase(),
    reviewState: review.reviewState,
    submittedAt: review.submittedAt,
  };
}

function parseStoredJson(value: string | null): JsonValue | undefined {
  if (value === null) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      parsed === null ||
      typeof parsed === "boolean" ||
      typeof parsed === "number" ||
      typeof parsed === "string" ||
      Array.isArray(parsed) ||
      typeof parsed === "object"
    )
      return parsed as JsonValue;
  } catch {
    // A malformed historical terminal payload must not prevent bounded status
    // or retry recovery from proceeding.
  }
  return undefined;
}

type CheckoutNoticeRow = {
  id: string;
  condition_digest: string;
  identity_version: 1;
  purpose: "checkout_policy_notice";
  github_host: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  checkout_policy_digest: string;
  reason_code: "checkout_policy_blocked";
  blocked_inputs_digest: string;
  action_key: string;
  marker: string;
  body: string;
  body_digest: string;
  template_version: number;
  publication_target: "pr_comment";
  publisher_user_id: string;
  publisher_host: string;
  publisher_login: string;
  origin_block_receipt_id: string;
  authorizing_block_receipt_id: string;
  state: CheckoutPolicyNoticeState;
  claim_token: string | null;
  lease_expires_at: string | null;
  post_fenced_at: string | null;
  retry_count: number;
  retry_limit: number;
  retry_not_before: string | null;
  first_absence_token: string | null;
  first_absence_at: string | null;
  authority_job_id: string;
  authority_run_id: string;
  authority_evidence_epoch: string;
  authority_request_epoch: string | null;
  authority_ci_fingerprint: string | null;
  authority_review_config_id: string;
  authority_policy_digest: string;
  authority_observed_description_digest: string;
  authority_projection_digest: string;
  authority_request_authority: "assignment" | "auto_self" | "manual";
};

const checkoutNoticeSelectSql = `SELECT notices.*,
  receipt.job_id AS authority_job_id, receipt.run_id AS authority_run_id,
  receipt.evidence_epoch AS authority_evidence_epoch, receipt.request_epoch AS authority_request_epoch,
  receipt.ci_fingerprint AS authority_ci_fingerprint, receipt.review_config_id AS authority_review_config_id,
  receipt.policy_digest AS authority_policy_digest, receipt.observed_description_digest AS authority_observed_description_digest,
  receipt.projection_digest AS authority_projection_digest, receipt.request_authority AS authority_request_authority
  FROM review_checkout_policy_notices_v1 notices
  JOIN review_checkout_policy_blocks_v1 receipt ON receipt.id = notices.authorizing_block_receipt_id`;

function checkoutNoticeSeal(row: CheckoutNoticeRow): CheckoutPolicyNotice {
  const identity: CheckoutPolicyNoticeIdentity = {
    version: row.identity_version,
    purpose: row.purpose,
    githubHost: row.github_host,
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    checkoutPolicyDigest: row.checkout_policy_digest,
    reasonCode: row.reason_code,
    blockedInputsDigest: row.blocked_inputs_digest,
  };
  assertCheckoutPolicyNoticePayload(identity, row.action_key, row.marker, row.body, row.body_digest);
  assertPublisherIdHost(row.publisher_user_id, row.publisher_host);
  if (
    checkoutPolicyNoticeConditionDigest(identity) !== row.condition_digest ||
    row.publisher_host !== identity.githubHost ||
    !isGitHubPublicationLogin(row.publisher_login) ||
    row.publication_target !== "pr_comment" ||
    !Number.isSafeInteger(row.template_version) ||
    row.template_version < 1
  )
    throw new TypeError("invalid retained checkout policy notice seal");
  return {
    id: row.id,
    identity,
    conditionDigest: row.condition_digest,
    actionKey: row.action_key,
    marker: row.marker,
    body: row.body,
    bodyDigest: row.body_digest,
    templateVersion: row.template_version,
    publicationTarget: row.publication_target,
    publisherUserId: row.publisher_user_id,
    publisherHost: row.publisher_host,
    publisherLogin: row.publisher_login,
    originBlockReceiptId: row.origin_block_receipt_id,
    authorizingBlockReceiptId: row.authorizing_block_receipt_id,
    state: row.state,
  };
}

function checkoutNoticeAuthority(row: CheckoutNoticeRow): CheckoutPolicyNoticeAuthority {
  return {
    jobId: row.authority_job_id,
    runId: row.authority_run_id,
    evidenceEpoch: row.authority_evidence_epoch,
    ...(row.authority_request_epoch === null ? {} : { requestEpoch: row.authority_request_epoch }),
    ...(row.authority_ci_fingerprint === null ? {} : { ciFingerprint: row.authority_ci_fingerprint }),
    reviewConfigId: row.authority_review_config_id,
    policyDigest: row.authority_policy_digest,
    observedDescriptionDigest: row.authority_observed_description_digest,
    projectionDigest: row.authority_projection_digest,
    requestAuthority: row.authority_request_authority,
  };
}

function checkoutNoticeBound(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError("checkout notice bound must be a positive integer");
}

function checkoutNoticeSafeCode(code: CheckoutPolicyNoticeSafeCode): void {
  if (
    ![
      "checkout_policy_notice_transient",
      "checkout_policy_notice_ambiguous",
      "checkout_policy_notice_stopped",
      "checkout_policy_notice_authority_revoked",
      "checkout_policy_notice_retry_exhausted",
    ].includes(code)
  )
    throw new TypeError("checkout notice diagnostic must be a fixed safe code");
}

function checkoutNoticeTimestamp(value: string): void {
  // GitHub may omit fractional seconds. Accept bounded RFC3339, but reject
  // Date.parse normalization of impossible dates and non-time diagnostics.
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    throw new TypeError("checkout notice timestamp must be a valid bounded RFC3339 time");
}

export class Repositories extends RepositoryWork {
  readonly controllerWorktrees = new ControllerWorktreeCustody(this.database);

  /** Only a checking, exact local attempt with an open, unowned result may be interrupted. */
  shouldAbortLocalEnvironmentRequeue(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM environment_requeue_items i
      JOIN environment_requeue_operations o ON o.id=i.operation_id AND o.environment_id='local'
      JOIN review_jobs j ON j.id=i.job_id AND j.state='RUNNING' AND j.claim_token=i.claim_token
      JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt AND run.state='RUNNING'
      JOIN local_result_handoffs_v1 h ON h.claim_token=run.id AND h.job_id=run.job_id AND h.attempt=run.attempt AND h.state='OPEN'
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=run.job_id AND r.environment_id='local'
      WHERE i.job_id=? AND i.claim_token=? AND i.state='checking'
        AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
        AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE
          (a.owner_job_id=j.id AND a.owner_job_epoch IS j.evidence_epoch) OR
          (a.repository_id=j.repository_id AND a.pull_request_number=j.pull_request_number
            AND lower(a.head_sha)=lower(j.head_sha) AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))`)
        .get(jobId, claimToken) !== null
    );
  }

  private readCheckoutPolicyNotice(id: string): CheckoutNoticeRow | null {
    return this.database.sqlite
      .query<CheckoutNoticeRow, [string]>(`${checkoutNoticeSelectSql} WHERE notices.id = ?`)
      .get(id);
  }

  /** Local durable authority only. The caller still owes a fresh remote check
   * immediately before the final synchronous fence; SQLite cannot lock GitHub. */
  private checkoutPolicyNoticeAuthorityCurrent(row: CheckoutNoticeRow): boolean {
    if (this.activeOperatorStopForHead(row.repository_id, row.pull_request_number, row.head_sha) !== undefined)
      return false;
    const authority = this.database.sqlite
      .query<
        { request_epoch: string | null; request_authority: string },
        [string]
      >(`SELECT b.request_epoch, b.request_authority
      FROM review_checkout_policy_notices_v1 n
      JOIN review_checkout_policy_blocks_v1 b ON b.id = n.authorizing_block_receipt_id
      JOIN review_jobs j ON j.id = b.job_id
      JOIN review_runs r ON r.id = b.run_id AND r.job_id = j.id
      JOIN repositories repo ON repo.id = b.repository_id
      JOIN review_description_snapshots d ON d.repository_id = b.repository_id AND d.pull_request_number = b.pull_request_number
        AND d.head_sha = b.head_sha AND d.base_sha = b.base_sha AND d.observed_description_digest = b.observed_description_digest
      WHERE n.id = ? AND b.repository_id = n.repository_id AND b.pull_request_number = n.pull_request_number
        AND b.github_host = n.github_host AND b.github_host = n.publisher_host
        AND b.head_sha = n.head_sha AND b.base_sha = n.base_sha AND b.checkout_policy_digest = n.checkout_policy_digest
        AND b.reason_code = n.reason_code AND b.blocked_inputs_digest = n.blocked_inputs_digest
        AND repo.provider = 'github' AND repo.github_host = b.github_host
        AND (repo.review_config_id IS NULL OR repo.review_config_id = b.review_config_id)
        AND (repo.policy_digest IS NULL OR repo.policy_digest = b.policy_digest)
        AND j.repository_id = b.repository_id AND j.pull_request_number = b.pull_request_number
        AND j.head_sha = b.head_sha AND j.base_sha = b.base_sha AND j.review_config_id = b.review_config_id
        AND j.policy_digest = b.policy_digest AND j.evidence_epoch = b.evidence_epoch
        AND j.request_epoch IS b.request_epoch AND j.ci_fingerprint IS b.ci_fingerprint
        AND j.observed_description_digest = b.observed_description_digest AND j.projection_digest = b.projection_digest
        AND j.request_authority = b.request_authority AND j.state = 'CANCELLED'
        AND j.completion_code = 'checkout_policy_blocked' AND j.claim_token IS NULL
        AND r.evidence_epoch = b.evidence_epoch AND r.request_epoch IS b.request_epoch AND r.ci_fingerprint IS b.ci_fingerprint
        AND r.state = 'CANCELLED' AND r.outcome_kind = 'blocked' AND r.outcome_code = 'checkout_policy_blocked'
        AND r.error IS NULL AND r.verdict IS NULL
        AND r.attempt = (SELECT max(latest.attempt) FROM review_runs latest WHERE latest.job_id = j.id)
        AND j.rowid = (SELECT latest.rowid FROM review_jobs latest
          WHERE latest.repository_id = j.repository_id AND latest.pull_request_number = j.pull_request_number
          ORDER BY latest.requested_at DESC, latest.rowid DESC LIMIT 1)
        AND b.rowid = (SELECT max(latest.rowid) FROM review_checkout_policy_blocks_v1 latest
          WHERE latest.repository_id = b.repository_id AND latest.pull_request_number = b.pull_request_number)
        AND d.projection_digest = b.projection_digest
        AND ${checkoutPolicyBlockCustodySql("b")}
        AND NOT EXISTS (SELECT 1 FROM review_jobs live WHERE live.repository_id = b.repository_id
          AND live.pull_request_number = b.pull_request_number AND live.state IN ('QUEUED','RUNNING'))
        AND NOT EXISTS (SELECT 1 FROM completed_review_snapshots terminal
          WHERE terminal.rowid = (SELECT max(latest.rowid) FROM completed_review_snapshots latest
            WHERE latest.repository_id = b.repository_id AND latest.pull_request_number = b.pull_request_number)
            AND (terminal.status = 'MERGED' OR (terminal.status = 'STALE' AND terminal.stale_reason IN ('closed','merged','merged_with_fix')))
            AND julianday(terminal.observed_at) >= julianday(j.requested_at))
        AND NOT EXISTS (SELECT 1 FROM action_reservations a JOIN review_publication_intents i ON i.id = a.publication_intent_id
          WHERE i.channel = 'review' AND i.repository_id = b.repository_id AND i.pull_request_number = b.pull_request_number
            AND lower(i.head_sha) = lower(b.head_sha) AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))
        AND NOT EXISTS (SELECT 1 FROM review_requests other WHERE other.repository_id = b.repository_id
          AND other.pull_request_number = b.pull_request_number AND other.cleared_at IS NULL AND lower(other.head_sha) <> lower(b.head_sha))
        AND (b.request_authority = 'manual' OR EXISTS (
          SELECT 1 FROM review_requests q WHERE q.repository_id = b.repository_id AND q.pull_request_number = b.pull_request_number
            AND lower(q.head_sha) = lower(b.head_sha) AND q.request_authority = b.request_authority
            AND COALESCE(q.request_epoch, q.requested_at, q.observed_at) = b.request_epoch
            AND ((b.request_authority = 'assignment' AND q.cleared_at IS NULL)
              OR (b.request_authority = 'auto_self' AND q.auto_self_review_user_id = n.publisher_user_id
                AND q.auto_self_review_host = n.publisher_host))
        ))
        AND (repo.require_passed_ci = 0 OR (
          EXISTS (SELECT 1 FROM ci_snapshots ci WHERE ci.rowid = (
            SELECT max(latest.rowid) FROM ci_snapshots latest WHERE latest.repository_id = b.repository_id
              AND latest.pull_request_number = b.pull_request_number
              AND (repo.review_config_id IS NULL OR latest.review_config_id IS NULL OR latest.review_config_id = repo.review_config_id)
              AND (repo.policy_digest IS NULL OR latest.policy_digest IS NULL OR latest.policy_digest = repo.policy_digest))
            AND lower(ci.head_sha) = lower(b.head_sha))
          AND (b.request_authority = 'manual' OR EXISTS (
            SELECT 1 FROM ci_snapshots claimed WHERE claimed.id = j.ci_snapshot_id
              AND claimed.repository_id = b.repository_id AND claimed.pull_request_number = b.pull_request_number
              AND claimed.head_sha = b.head_sha AND claimed.review_config_id = b.review_config_id AND claimed.policy_digest = b.policy_digest))
        ))
    `)
      .get(row.id);
    if (authority === null) return false;
    if (
      authority.request_authority === "auto_self" &&
      authority.request_epoch !==
        makeAutoSelfReviewEpoch({
          host: row.publisher_host,
          userId: row.publisher_user_id,
          repositoryId: row.repository_id,
          pullRequestNumber: row.pull_request_number,
          headSha: row.head_sha,
        })
    )
      return false;
    return !this.hasEffectiveFormalReview(
      row.repository_id,
      row.pull_request_number,
      row.head_sha,
      authority.request_epoch ?? undefined,
    );
  }

  private stopRevokedCheckoutPolicyNotice(row: CheckoutNoticeRow): void {
    if (row.post_fenced_at !== null || !["PENDING", "DEFERRED", "RESERVED"].includes(row.state)) return;
    const timestamp = now();
    this.database.sqlite
      .query(`UPDATE review_checkout_policy_notices_v1 SET state = 'STOPPED',
      claim_token = NULL, lease_expires_at = NULL, retry_not_before = NULL, stopped_at = ?,
      last_code = 'checkout_policy_notice_authority_revoked', updated_at = ? WHERE id = ?`)
      .run(timestamp, timestamp, row.id);
  }

  listPendingCheckoutPolicyNotices(limit = 100): readonly CheckoutPolicyNotice[] {
    checkoutNoticeBound(limit);
    const timestamp = now();
    return this.database.sqlite
      .query<CheckoutNoticeRow, [string, string, number]>(`${checkoutNoticeSelectSql}
      WHERE notices.post_fenced_at IS NULL
        AND EXISTS (SELECT 1 FROM repositories WHERE repositories.id = notices.repository_id AND repositories.managed = 1)
        AND (
        (notices.state IN ('PENDING','DEFERRED') AND (notices.retry_not_before IS NULL OR notices.retry_not_before <= ?))
        OR (notices.state = 'RESERVED' AND notices.lease_expires_at <= ?)) ORDER BY notices.created_at, notices.id LIMIT ?`)
      .all(timestamp, timestamp, limit)
      .map(checkoutNoticeSeal);
  }

  listCheckoutPolicyNoticeReconciliationCandidates(limit = 100): readonly CheckoutPolicyNotice[] {
    checkoutNoticeBound(limit);
    return this.database.sqlite
      .query<CheckoutNoticeRow, [string, number]>(`${checkoutNoticeSelectSql}
      WHERE notices.state = 'AMBIGUOUS'
        OR (notices.state IN ('POST_FENCED','RECONCILING') AND notices.lease_expires_at <= ?)
      ORDER BY notices.updated_at, notices.id LIMIT ?`)
      .all(now(), limit)
      .map(checkoutNoticeSeal);
  }

  claimCheckoutPolicyNotice(id: string, leaseMs = DEFAULT_LEASE_MS): CheckoutPolicyNoticeClaim | null {
    checkoutNoticeBound(leaseMs);
    return this.database.transaction(() => {
      const row = this.readCheckoutPolicyNotice(id);
      const timestamp = now();
      if (
        !row ||
        row.post_fenced_at !== null ||
        !(
          (["PENDING", "DEFERRED"].includes(row.state) &&
            (row.retry_not_before === null || row.retry_not_before <= timestamp)) ||
          (row.state === "RESERVED" && row.lease_expires_at !== null && row.lease_expires_at <= timestamp)
        )
      )
        return null;
      checkoutNoticeSeal(row);
      if (this.getRepository(row.repository_id)?.managed === false) return null;
      if (!this.checkoutPolicyNoticeAuthorityCurrent(row)) {
        this.stopRevokedCheckoutPolicyNotice(row);
        return null;
      }
      const expiredReservation = row.state === "RESERVED";
      if (row.retry_count + (expiredReservation ? 1 : 0) >= row.retry_limit) {
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1 SET state = 'STOPPED',
          claim_token = NULL, lease_expires_at = NULL, retry_not_before = NULL, stopped_at = ?, retry_count = retry_limit,
          last_code = 'checkout_policy_notice_retry_exhausted', updated_at = ? WHERE id = ?`)
          .run(timestamp, timestamp, id);
        return null;
      }
      const token = randomUUID();
      const expiresAt = leaseExpiry(leaseMs);
      checkoutNoticeTimestamp(expiresAt);
      // Use the trigger's SQLite clock in this statement: a deadline that
      // elapsed after calculation is a lost claim, not an invalid transition.
      const updated = this.database.sqlite
        .query(`UPDATE review_checkout_policy_notices_v1
        SET state = 'RESERVED', claim_token = ?, lease_expires_at = ?, retry_not_before = NULL,
          retry_count = retry_count + ?, updated_at = ?
        WHERE id = ? AND state = ? AND claim_token IS ?
          AND julianday(?) > julianday('now')
          AND (state <> 'RESERVED' OR julianday(lease_expires_at) <= julianday('now'))
          AND (state <> 'DEFERRED' OR julianday(retry_not_before) <= julianday('now'))`)
        .run(token, expiresAt, expiredReservation ? 1 : 0, timestamp, id, row.state, row.claim_token, expiresAt);
      if (updated.changes !== 1) return null;
      return {
        ...checkoutNoticeSeal({ ...row, state: "RESERVED" }),
        authority: checkoutNoticeAuthority(row),
        claimToken: token,
        leaseExpiresAt: expiresAt,
        claimKind: "delivery",
      };
    });
  }

  private matchCheckoutPolicyNoticeClaim(claim: CheckoutPolicyNoticeClaim): CheckoutNoticeRow | null {
    const row = this.readCheckoutPolicyNotice(claim.id);
    if (!row) return null;
    const seal = checkoutNoticeSeal(row);
    if (
      row.claim_token !== claim.claimToken ||
      row.lease_expires_at !== claim.leaseExpiresAt ||
      row.lease_expires_at === null ||
      row.lease_expires_at <= now() ||
      !(claim.claimKind === "delivery"
        ? ["RESERVED", "POST_FENCED"].includes(row.state)
        : claim.claimKind === "reconciliation" && row.state === "RECONCILING")
    )
      return null;
    try {
      if (
        canonicalCheckoutPolicyNoticeIdentity(claim.identity) !== canonicalCheckoutPolicyNoticeIdentity(seal.identity)
      )
        return null;
    } catch {
      return null;
    }
    for (const key of [
      "id",
      "conditionDigest",
      "actionKey",
      "marker",
      "body",
      "bodyDigest",
      "templateVersion",
      "publicationTarget",
      "publisherUserId",
      "publisherHost",
      "publisherLogin",
      "originBlockReceiptId",
      "authorizingBlockReceiptId",
    ] as const)
      if (claim[key] !== seal[key]) return null;
    const authority = checkoutNoticeAuthority(row);
    for (const key of [
      "jobId",
      "runId",
      "evidenceEpoch",
      "requestEpoch",
      "ciFingerprint",
      "reviewConfigId",
      "policyDigest",
      "observedDescriptionDigest",
      "projectionDigest",
      "requestAuthority",
    ] as const)
      if (claim.authority?.[key] !== authority[key]) return null;
    return row;
  }

  fenceCheckoutPolicyNotice(claim: CheckoutPolicyNoticeClaim): boolean {
    return this.database.transaction(() => {
      const row = this.matchCheckoutPolicyNoticeClaim(claim);
      if (!row || claim.claimKind !== "delivery" || row.state !== "RESERVED" || row.post_fenced_at !== null)
        return false;
      if (this.getRepository(row.repository_id)?.managed === false) return false;
      if (!this.checkoutPolicyNoticeAuthorityCurrent(row)) {
        this.stopRevokedCheckoutPolicyNotice(row);
        return false;
      }
      const timestamp = now();
      return (
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1 SET state = 'POST_FENCED',
        post_fenced_at = ?, updated_at = ? WHERE id = ? AND state = 'RESERVED' AND claim_token = ?
        AND julianday(lease_expires_at) > julianday('now') AND authorizing_block_receipt_id = ?`)
          .run(timestamp, timestamp, row.id, claim.claimToken, claim.authorizingBlockReceiptId).changes === 1
      );
    });
  }

  confirmCheckoutPolicyNotice(
    claim: CheckoutPolicyNoticeClaim,
    publication: CheckoutPolicyNoticePublication,
    provenance: "local_post" | "remote_recovered",
  ): boolean {
    if (provenance !== "local_post" && provenance !== "remote_recovered")
      throw new TypeError("invalid checkout notice confirmation provenance");
    return this.database.transaction(() => {
      const row = this.matchCheckoutPolicyNoticeClaim(claim);
      if (!row) return false;
      if (
        !(provenance === "local_post"
          ? row.state === "POST_FENCED" && row.post_fenced_at !== null
          : row.state === "RESERVED" || row.state === "POST_FENCED" || row.state === "RECONCILING")
      )
        return false;
      if (
        publication === null ||
        typeof publication !== "object" ||
        Object.keys(publication).some(
          (key) => !["reviewId", "reviewHeadSha", "reviewState", "submittedAt", "body", "publication"].includes(key),
        ) ||
        !Number.isSafeInteger(publication.reviewId) ||
        publication.reviewId < 1 ||
        publication.reviewHeadSha !== row.head_sha ||
        publication.reviewState !== "COMMENTED" ||
        publication.publication !== "pr_comment" ||
        publication.body !== row.body
      )
        throw new TypeError("checkout notice confirmation does not match its sealed native comment");
      checkoutNoticeTimestamp(publication.submittedAt);
      if (row.post_fenced_at === null && !this.checkoutPolicyNoticeAuthorityCurrent(row)) {
        this.stopRevokedCheckoutPolicyNotice(row);
        return false;
      }
      const timestamp = now();
      // Remote recovery on an unfenced reservation records no invented fence.
      // Fenced recovery deliberately ignores changed PR authority: it can only
      // observe this immutable exact action, never grant another POST.
      return (
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1 SET state = 'CONFIRMED',
        confirmation_provenance = ?, review_id = ?, review_head_sha = ?, review_state = 'COMMENTED',
        submitted_at = ?, confirmed_at = ?, claim_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND state = ? AND claim_token = ? AND julianday(lease_expires_at) > julianday('now')`)
          .run(
            provenance,
            publication.reviewId,
            publication.reviewHeadSha,
            publication.submittedAt,
            timestamp,
            timestamp,
            row.id,
            row.state,
            claim.claimToken,
          ).changes === 1
      );
    });
  }

  deferCheckoutPolicyNotice(
    claim: CheckoutPolicyNoticeClaim,
    safeCode: CheckoutPolicyNoticeSafeCode,
    retryAt: string,
  ): boolean {
    checkoutNoticeSafeCode(safeCode);
    checkoutNoticeTimestamp(retryAt);
    return this.database.transaction(() => {
      const row = this.matchCheckoutPolicyNoticeClaim(claim);
      if (!row || claim.claimKind !== "delivery" || row.state !== "RESERVED" || row.post_fenced_at !== null)
        return false;
      const exhausted = row.retry_count + 1 >= row.retry_limit;
      const timestamp = now();
      return (
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1 SET state = ?,
        retry_count = retry_count + 1, retry_not_before = ?, stopped_at = ?, last_code = ?,
        claim_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND state = 'RESERVED' AND claim_token = ? AND julianday(lease_expires_at) > julianday('now')`)
          .run(
            exhausted ? "STOPPED" : "DEFERRED",
            exhausted ? null : retryAt,
            exhausted ? timestamp : null,
            exhausted ? "checkout_policy_notice_retry_exhausted" : safeCode,
            timestamp,
            row.id,
            claim.claimToken,
          ).changes === 1
      );
    });
  }

  markCheckoutPolicyNoticeAmbiguous(claim: CheckoutPolicyNoticeClaim, safeCode: CheckoutPolicyNoticeSafeCode): boolean {
    checkoutNoticeSafeCode(safeCode);
    return this.database.transaction(() => {
      const row = this.matchCheckoutPolicyNoticeClaim(claim);
      if (!row || row.post_fenced_at === null || !["POST_FENCED", "RECONCILING"].includes(row.state)) return false;
      const timestamp = now();
      return (
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1 SET state = 'AMBIGUOUS',
        claim_token = NULL, lease_expires_at = NULL, last_code = ?, updated_at = ?
        WHERE id = ? AND state = ? AND claim_token = ? AND julianday(lease_expires_at) > julianday('now')`)
          .run(safeCode, timestamp, row.id, row.state, claim.claimToken).changes === 1
      );
    });
  }

  claimCheckoutPolicyNoticeReconciliation(id: string, leaseMs = DEFAULT_LEASE_MS): CheckoutPolicyNoticeClaim | null {
    checkoutNoticeBound(leaseMs);
    return this.database.transaction(() => {
      const row = this.readCheckoutPolicyNotice(id);
      const timestamp = now();
      if (
        !row ||
        row.post_fenced_at === null ||
        !(
          row.state === "AMBIGUOUS" ||
          (["POST_FENCED", "RECONCILING"].includes(row.state) &&
            row.lease_expires_at !== null &&
            row.lease_expires_at <= timestamp)
        )
      )
        return null;
      checkoutNoticeSeal(row);
      const token = randomUUID();
      const expiresAt = leaseExpiry(leaseMs);
      checkoutNoticeTimestamp(expiresAt);
      // Use the trigger's SQLite clock in this statement: a deadline that
      // elapsed after calculation is a lost claim, not an invalid transition.
      const updated = this.database.sqlite
        .query(`UPDATE review_checkout_policy_notices_v1
        SET state = 'RECONCILING', claim_token = ?, lease_expires_at = ?, updated_at = ?
        WHERE id = ? AND state = ? AND claim_token IS ?
          AND julianday(?) > julianday('now')
          AND (state = 'AMBIGUOUS' OR julianday(lease_expires_at) <= julianday('now'))`)
        .run(token, expiresAt, timestamp, id, row.state, row.claim_token, expiresAt);
      if (updated.changes !== 1) return null;
      return {
        ...checkoutNoticeSeal({ ...row, state: "RECONCILING" }),
        authority: checkoutNoticeAuthority(row),
        claimToken: token,
        leaseExpiresAt: expiresAt,
        claimKind: "reconciliation",
      };
    });
  }

  /** Each invocation requires a complete, independently fresh exact-action
   * remote absence observation. A partial listing is never absence evidence. */
  observeCheckoutPolicyNoticeAbsent(claim: CheckoutPolicyNoticeClaim): "inconclusive" | "absent" | "conflict" {
    return this.database.transaction(() => {
      const row = this.matchCheckoutPolicyNoticeClaim(claim);
      if (
        !row ||
        claim.claimKind !== "reconciliation" ||
        row.state !== "RECONCILING" ||
        row.post_fenced_at === null ||
        row.first_absence_token === claim.claimToken
      )
        return "conflict";
      const timestamp = now();
      const first = row.first_absence_token === null;
      const updated = this.database.sqlite
        .query(`UPDATE review_checkout_policy_notices_v1 SET state = ?,
        first_absence_token = COALESCE(first_absence_token, ?), first_absence_at = COALESCE(first_absence_at, ?),
        absent_at = ?, claim_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE id = ? AND state = 'RECONCILING' AND claim_token = ? AND julianday(lease_expires_at) > julianday('now')`)
        .run(
          first ? "AMBIGUOUS" : "ABSENT",
          claim.claimToken,
          timestamp,
          first ? null : timestamp,
          timestamp,
          row.id,
          claim.claimToken,
        );
      return updated.changes === 1 ? (first ? "inconclusive" : "absent") : "conflict";
    });
  }

  stopCheckoutPolicyNotice(claim: CheckoutPolicyNoticeClaim, safeCode: CheckoutPolicyNoticeSafeCode): boolean {
    checkoutNoticeSafeCode(safeCode);
    return this.database.transaction(() => {
      const row = this.matchCheckoutPolicyNoticeClaim(claim);
      if (!row || claim.claimKind !== "delivery" || row.state !== "RESERVED" || row.post_fenced_at !== null)
        return false;
      const timestamp = now();
      return (
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1 SET state = 'STOPPED',
        stopped_at = ?, last_code = ?, claim_token = NULL, lease_expires_at = NULL, retry_not_before = NULL, updated_at = ?
        WHERE id = ? AND state = 'RESERVED' AND claim_token = ? AND julianday(lease_expires_at) > julianday('now')`)
          .run(timestamp, safeCode, timestamp, row.id, claim.claimToken).changes === 1
      );
    });
  }

  /** Explicit operator-attested binding of a legacy NULL host; daemon start also binds one on its own. */
  bindLegacyRepositoryHostV1(input: LegacyRepositoryHostBindingRequestV1): LegacyRepositoryHostBindingV1 {
    const boundedText = (value: unknown, limit: number): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.trim() === value &&
      Buffer.byteLength(value) <= limit &&
      !/[\u0000-\u001f\u007f]/.test(value);
    if (
      input.fromHost !== null ||
      !boundedText(input.repositoryId, 256) ||
      !boundedText(input.expectedIdentity?.id, 256) ||
      input.expectedIdentity?.provider !== "github" ||
      !boundedText(input.expectedIdentity?.externalId, 256) ||
      !boundedText(input.requestReceiptId, 256) ||
      !boundedText(input.operator, 256) ||
      !boundedText(input.reason, 2_000)
    )
      throw new TypeError(
        "Legacy host binding requires an exact NULL binding, repository identity, receipt, operator and bounded reason",
      );
    let host: URL;
    try {
      if (!boundedText(input.toHost, 255)) throw new Error("invalid host");
      host = new URL(`https://${input.toHost}`);
      if (
        host.host !== input.toHost ||
        host.username !== "" ||
        host.password !== "" ||
        host.pathname !== "/" ||
        host.search !== "" ||
        host.hash !== "" ||
        host.hostname.endsWith(".") ||
        host.hostname === "api.github.com" ||
        (!host.hostname.startsWith("[") &&
          host.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
      )
        throw new Error("invalid host");
    } catch {
      throw new TypeError(
        "Legacy host binding requires a canonical HTTPS GitHub host without a URL, path or credentials",
      );
    }
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<
          {
            id: string;
            provider: string;
            external_id: string;
            github_host: string | null;
            review_config_id: string | null;
            policy_digest: string | null;
          },
          [string]
        >(`SELECT id, provider, external_id, github_host, review_config_id,
        policy_digest FROM repositories WHERE id = ?`)
        .get(input.repositoryId);
      if (!current) throw new Error("Legacy host binding repository does not exist");
      if (
        current.id !== input.expectedIdentity.id ||
        current.provider !== input.expectedIdentity.provider ||
        current.external_id !== input.expectedIdentity.externalId
      )
        throw new Error("Legacy host binding repository identity mismatch");
      const receipt = this.database.sqlite
        .query<
          {
            request_receipt_id: string;
            repository_id: string;
            provider: "github";
            external_id: string;
            from_host: null;
            to_host: string;
            operator: string;
            reason: string;
            created_at: string;
          },
          [string]
        >("SELECT * FROM legacy_repository_host_bindings_v1 WHERE request_receipt_id = ?")
        .get(input.requestReceiptId);
      if (receipt) {
        if (
          receipt.repository_id !== input.repositoryId ||
          receipt.provider !== input.expectedIdentity.provider ||
          receipt.external_id !== input.expectedIdentity.externalId ||
          receipt.to_host !== input.toHost ||
          receipt.operator !== input.operator ||
          receipt.reason !== input.reason ||
          current.github_host !== receipt.to_host
        )
          throw new Error("Legacy host binding receipt conflicts with the request or current host");
        return {
          schemaVersion: 1,
          repositoryId: receipt.repository_id,
          expectedIdentity: { id: receipt.repository_id, provider: receipt.provider, externalId: receipt.external_id },
          fromHost: receipt.from_host,
          toHost: receipt.to_host,
          operator: receipt.operator,
          reason: receipt.reason,
          requestReceiptId: receipt.request_receipt_id,
          createdAt: receipt.created_at,
        };
      }
      if (current.github_host !== null) throw new Error("Legacy host binding repository is already bound");
      if (
        this.database.sqlite
          .query<{ id: string }, [string]>(`SELECT id FROM action_reservations
        WHERE repository_id = ? AND state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') LIMIT 1`)
          .get(input.repositoryId)
      ) {
        // Establish only the operator-attested host needed for recovery. Policy
        // reconciliation would cancel the live owner of the unresolved POST.
        const bound = this.database.sqlite
          .query<{ id: string }, [string, string]>(
            "UPDATE repositories SET github_host = ? WHERE id = ? AND github_host IS NULL RETURNING id",
          )
          .get(input.toHost, current.id);
        if (bound === null) throw new Error("Legacy host binding repository changed concurrently");
      } else {
        if (
          !this.reconcileRepositoryPolicy(
            current.id,
            current.review_config_id,
            current.policy_digest ?? undefined,
            input.toHost,
          )
        )
          throw new Error("Legacy host binding policy reconciliation failed");
        // Reconciliation queues live reviews again for the bound host, but fenced owners
        // cannot be superseded. Roll back the host and every change rather than leave
        // any old-host execution authority alive after the upgrade.
        if (
          this.database.sqlite
            .query<{ id: string }, [string]>(`SELECT jobs.id FROM review_jobs AS jobs
        WHERE jobs.repository_id = ? AND jobs.state IN ('QUEUED','RUNNING') AND EXISTS (
          SELECT 1 FROM action_reservations AS actions
          WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch
            AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
        ) LIMIT 1`)
            .get(input.repositoryId)
        )
          throw new Error("Legacy host binding cannot safely stop existing review work");
      }
      const createdAt = now();
      this.database.sqlite
        .query(`INSERT INTO legacy_repository_host_bindings_v1
        (request_receipt_id, repository_id, provider, external_id, from_host, to_host, operator, reason, created_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`)
        .run(
          input.requestReceiptId,
          current.id,
          current.provider,
          current.external_id,
          input.toHost,
          input.operator,
          input.reason,
          createdAt,
        );
      return {
        schemaVersion: 1,
        repositoryId: current.id,
        expectedIdentity: {
          id: current.id,
          provider: input.expectedIdentity.provider,
          externalId: current.external_id,
        },
        fromHost: null,
        toHost: input.toHost,
        operator: input.operator,
        reason: input.reason,
        requestReceiptId: input.requestReceiptId,
        createdAt,
      };
    });
  }

  acceptReviewIngress(source: string, dedupeKey: string, payloadHash: string, sessionId?: string): boolean {
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<{ payload_hash: string }, [string, string]>(
          "SELECT payload_hash FROM review_ingress WHERE source = ? AND dedupe_key = ?",
        )
        .get(source, dedupeKey);
      if (existing) {
        if (existing.payload_hash !== payloadHash) throw new ReviewIngressPayloadConflictError(source, dedupeKey);
        return false;
      }
      this.database.sqlite
        .query(
          "INSERT INTO review_ingress (id, source, dedupe_key, payload_hash, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(randomUUID(), source, dedupeKey, payloadHash, sessionId ?? null, now());
      return true;
    });
  }

  /**
   * Atomically deduplicates ingress before admitting its durable controller
   * work. A delivery (webhook, poll, chat event) is admitted once per key. A
   * manual key names a pull request, not a delivery: every manual request is
   * an explicit operator action, so its receipt only records the latest
   * admitted request and never refuses one; the admission decides against
   * live work.
   */
  admitReviewIngress<T>(source: string, dedupeKey: string, payloadHash: string, admit: () => T): T | undefined {
    return this.database.transaction(() => {
      if (source === "manual")
        this.database.sqlite
          .query(
            `INSERT INTO review_ingress (id, source, dedupe_key, payload_hash, session_id, received_at) VALUES (?, ?, ?, ?, NULL, ?)
             ON CONFLICT(source, dedupe_key) DO UPDATE SET payload_hash = excluded.payload_hash, session_id = NULL, received_at = excluded.received_at`,
          )
          .run(randomUUID(), source, dedupeKey, payloadHash, now());
      else if (!this.acceptReviewIngress(source, dedupeKey, payloadHash)) return undefined;
      return admit();
    });
  }

  retireSupersededNativePublicationsV2(input: {
    readonly jobId: string;
    readonly jobEpoch: string;
    readonly jobClaimToken: string;
  }): number {
    return this.database.transaction(() => {
      const timestamp = now();
      // Epoch admission invalidates the old run before this boundary. Never infer
      // supersession from age, or from a different job's otherwise similar payload.
      const superseded = this.database.sqlite
        .query<
          { intent_id: string; action_id: string },
          [string, string, string, string]
        >(`SELECT i.id AS intent_id, a.id AS action_id
        FROM review_jobs j JOIN repositories r ON r.id = j.repository_id
        JOIN review_runs current ON current.id = j.claim_token AND current.job_id = j.id
          AND current.evidence_epoch = j.evidence_epoch AND current.state = 'RUNNING'
        JOIN action_reservations a ON a.owner_job_id = j.id
        JOIN review_publication_intents i ON i.id = a.publication_intent_id
        JOIN review_runs old ON old.id = a.owner_claim_token AND old.job_id = j.id
          AND old.evidence_epoch = a.owner_job_epoch
        WHERE j.id = ? AND j.evidence_epoch = ? AND j.claim_token = ?
          AND j.state = 'RUNNING' AND j.lease_expires_at > ?
          AND (r.review_config_id IS NULL OR r.review_config_id = j.review_config_id)
          AND (r.policy_digest IS NULL OR r.policy_digest = j.policy_digest)
          AND old.state IN ('FAILED','CANCELLED','COMPLETED') AND old.id <> j.claim_token
          AND a.owner_job_epoch <> j.evidence_epoch AND a.owner_job_epoch = i.evidence_epoch
          AND i.repository_id = j.repository_id AND i.pull_request_number = j.pull_request_number
          AND i.head_sha = j.head_sha AND i.base_sha = j.base_sha
          AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number
          AND a.head_sha = i.head_sha AND a.identity_digest = i.identity_digest AND a.action_key = i.action_key
          AND i.identity_version = 2 AND i.channel = 'review' AND i.source_tree_id IS NULL
          AND length(i.source_snapshot_digest) = 64 AND i.source_snapshot_digest NOT GLOB '*[^0-9a-f]*'
          AND length(i.accepted_synthesis_digest) = 64 AND i.accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*'
          AND NOT EXISTS (SELECT 1 FROM review_publication_source_provenance_v1 p WHERE p.publication_intent_id = i.id)
          AND NOT EXISTS (SELECT 1 FROM review_independent_publication_provenance_v1 p WHERE p.publication_intent_id = i.id)
          AND i.state IN ('PENDING','DEFERRED','ACTIVE') AND a.state IN ('PENDING','DEFERRED','RESERVED')
          AND a.publication_protocol IS NULL AND a.publication_target IS NULL
          AND a.post_fenced_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL`)
        .all(input.jobId, input.jobEpoch, input.jobClaimToken, timestamp);
      for (const row of superseded) {
        const reason = "superseded_evidence_epoch";
        const action = this.database.sqlite
          .query<
            { id: string },
            string[]
          >(`UPDATE action_reservations SET state = 'RELEASED', released_at = ?, updated_at = ?,
            claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ? RETURNING id`)
          .get(timestamp, timestamp, reason, row.action_id);
        const intent = this.database.sqlite
          .query<
            { id: string },
            string[]
          >(`UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ?,
            retry_not_before = NULL, last_error = ? WHERE id = ? RETURNING id`)
          .get(timestamp, timestamp, reason, row.intent_id);
        if (action === null || intent === null) throw new Error("superseded native publication retirement conflict");
      }
      return superseded.length;
    });
  }

  readSealedNativePublicationV2(
    input: Omit<PublicationIntentV2Identity, "verdict"> & {
      readonly jobId: string;
      readonly jobClaimToken: string;
    },
  ): {
    readonly verdict: PublicationIntentV2Identity["verdict"];
    readonly body: string;
    readonly sourceSnapshotDigest: string;
    readonly acceptedSynthesisDigest: string;
  } | null {
    if (input.channel !== "review" || input.descriptionSnapshotKey !== makeDescriptionSnapshotKey(input)) return null;
    const rows = this.database.sqlite
      .query<
        {
          verdict: PublicationIntentV2Identity["verdict"];
          body: string;
          body_digest: string;
          marker: string;
          action_key: string;
          identity_digest: string;
          source_snapshot_digest: string;
          accepted_synthesis_digest: string;
        },
        (string | number | null)[]
      >(`SELECT i.verdict, i.body, i.body_digest, i.marker, i.action_key,
        i.identity_digest, i.source_snapshot_digest, i.accepted_synthesis_digest
      FROM review_jobs j JOIN repositories r ON r.id = j.repository_id
      JOIN review_publication_intents i ON i.repository_id = j.repository_id
        AND i.pull_request_number = j.pull_request_number AND i.head_sha = j.head_sha AND i.base_sha = j.base_sha
        AND i.evidence_epoch = j.evidence_epoch AND i.request_epoch IS j.request_epoch
        AND i.ci_fingerprint IS j.ci_fingerprint AND i.review_config_id = j.review_config_id
        AND i.policy_digest = j.policy_digest AND i.observed_description_digest = j.observed_description_digest
        AND i.projection_digest = j.projection_digest
      JOIN action_reservations a ON a.publication_intent_id = i.id
      WHERE j.id = ? AND j.claim_token = ? AND j.state = 'RUNNING' AND j.lease_expires_at > ?
        AND j.repository_id = ? AND j.pull_request_number = ? AND j.head_sha = ? AND j.base_sha = ?
        AND j.evidence_epoch = ? AND j.request_epoch IS ? AND j.ci_fingerprint IS ?
        AND j.review_config_id = ? AND j.policy_digest = ?
        AND j.observed_description_digest = ? AND j.projection_digest = ? AND i.description_snapshot_key = ?
        AND (r.review_config_id IS NULL OR r.review_config_id = j.review_config_id)
        AND (r.policy_digest IS NULL OR r.policy_digest = j.policy_digest)
        AND i.identity_version = 2 AND i.channel = 'review' AND i.source_tree_id IS NULL
        AND i.state IN ('PENDING','DEFERRED','RELEASED') AND a.state IN ('PENDING','DEFERRED','RELEASED')
        AND a.identity_digest = i.identity_digest AND a.action_key = i.action_key
        AND a.owner_job_id = j.id AND a.owner_job_epoch = j.evidence_epoch
        AND a.owner_claim_token IS NOT NULL AND a.publication_protocol IS NULL
        AND a.publication_target IS NULL AND a.post_fenced_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL
        AND (a.owner_claim_token = j.claim_token OR NOT EXISTS (
          SELECT 1 FROM compute_environment_reservations remote
          WHERE remote.claim_token = a.owner_claim_token AND remote.job_id = j.id AND remote.environment_id <> 'local'
            AND (remote.started_at IS NULL OR remote.accepted_at IS NULL OR remote.seal_identity_digest IS NOT i.identity_digest)
        ))
        AND (a.owner_claim_token = j.claim_token OR NOT EXISTS (
          SELECT 1 FROM review_jobs old WHERE old.id = a.owner_job_id AND old.claim_token = a.owner_claim_token
            AND old.state = 'RUNNING' AND old.lease_expires_at > ?))`)
      .all(
        input.jobId,
        input.jobClaimToken,
        now(),
        input.repositoryId,
        input.pullRequestNumber,
        input.headSha,
        input.baseSha,
        input.evidenceEpoch,
        input.requestEpoch ?? null,
        input.ciFingerprint ?? null,
        input.reviewConfigId,
        input.policyDigest,
        input.observedDescriptionDigest,
        input.projectionDigest,
        input.descriptionSnapshotKey,
        now(),
      );
    if (rows.length === 0) return null;
    if (rows.length !== 1) throw new PublicationIdentityConflictError();
    const row = rows[0]!;
    const identity = { ...input, verdict: row.verdict };
    assertPublicationPayloadV2(identity, row.action_key, row.marker, row.body, row.body_digest);
    if (
      row.identity_digest !== publicationIdentityDigestV2(identity) ||
      !/^[0-9a-f]{64}$/.test(row.source_snapshot_digest) ||
      !/^[0-9a-f]{64}$/.test(row.accepted_synthesis_digest)
    )
      throw new PublicationIdentityConflictError();
    return {
      verdict: row.verdict,
      body: row.body,
      sourceSnapshotDigest: row.source_snapshot_digest,
      acceptedSynthesisDigest: row.accepted_synthesis_digest,
    };
  }

  materializePublicationIntentV2(
    input: PublicationIntentV2Identity & {
      readonly body: string;
      readonly publisherLogin?: string;
      readonly publisherHost: string;
      readonly publisherUserId: string;
      readonly sourceSnapshotDigest?: string;
      readonly acceptedSynthesisDigest?: string;
      readonly nativeAuthority?: {
        readonly jobId: string;
        readonly jobClaimToken: string;
        readonly sourceSnapshotDigest: string;
        readonly acceptedSynthesisDigest: string;
        readonly bodyDigest: string;
      };
    },
  ): { readonly intentId: string; readonly actionId: string; readonly identityDigest: string; readonly body?: string } {
    assertPublisherIdHost(input.publisherUserId, input.publisherHost);
    if (
      input.publisherLogin !== undefined &&
      (input.publisherLogin.length === 0 ||
        input.publisherLogin.length > 256 ||
        input.publisherLogin.trim() !== input.publisherLogin)
    )
      throw new TypeError("publisher login must be a non-empty GitHub identity");
    if (
      input.publisherHost !== undefined &&
      (input.publisherHost.length === 0 ||
        input.publisherHost.length > 255 ||
        input.publisherHost.trim() !== input.publisherHost)
    )
      throw new TypeError("publisher host must be a canonical host name");
    const identityDigest = publicationIdentityDigestV2(input);
    const actionKey = publicationActionKeyV2(input);
    const marker = publicationMarkerV2(input);
    const bodyDigest = publicationBodyDigestV2(input.body);
    assertPublicationPayloadV2(input, actionKey, marker, input.body, bodyDigest);
    return this.database.transaction(() => {
      const publisherRepository = this.database.sqlite
        .query<{ provider: string; github_host: string | null }, [string]>(
          "SELECT provider, github_host FROM repositories WHERE id = ?",
        )
        .get(input.repositoryId);
      if (publisherRepository?.provider !== "github" || publisherRepository.github_host !== input.publisherHost)
        throw new PublicationIdentityConflictError();
      if (input.nativeAuthority !== undefined) {
        const authority = input.nativeAuthority;
        if (
          input.channel !== "review" ||
          !authority.jobId ||
          !authority.jobClaimToken ||
          !/^[0-9a-f]{64}$/.test(authority.sourceSnapshotDigest) ||
          !/^[0-9a-f]{64}$/.test(authority.acceptedSynthesisDigest) ||
          authority.bodyDigest !== bodyDigest ||
          (input.sourceSnapshotDigest !== undefined && input.sourceSnapshotDigest !== authority.sourceSnapshotDigest) ||
          (input.acceptedSynthesisDigest !== undefined &&
            input.acceptedSynthesisDigest !== authority.acceptedSynthesisDigest)
        )
          throw new TypeError("native publication requires complete exact source authority");
        const owner = this.database.sqlite
          .query<
            { id: string },
            [
              string,
              string,
              string,
              string,
              number,
              string,
              string,
              string,
              string | null,
              string | null,
              string,
              string,
              string,
              string,
            ]
          >(`SELECT jobs.id FROM review_jobs jobs
          JOIN repositories ON repositories.id = jobs.repository_id
          WHERE jobs.id = ? AND jobs.claim_token = ? AND jobs.state = 'RUNNING' AND jobs.lease_expires_at > ?
            AND jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ? AND jobs.base_sha = ?
            AND jobs.evidence_epoch = ? AND jobs.request_epoch IS ? AND jobs.ci_fingerprint IS ?
            AND jobs.review_config_id = ? AND jobs.policy_digest = ?
            AND jobs.observed_description_digest = ? AND jobs.projection_digest = ?
            AND (repositories.review_config_id IS NULL OR repositories.review_config_id = jobs.review_config_id)
            AND (repositories.policy_digest IS NULL OR repositories.policy_digest = jobs.policy_digest)`)
          .get(
            authority.jobId,
            authority.jobClaimToken,
            now(),
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            input.baseSha,
            input.evidenceEpoch,
            input.requestEpoch ?? null,
            input.ciFingerprint ?? null,
            input.reviewConfigId,
            input.policyDigest,
            input.observedDescriptionDigest,
            input.projectionDigest,
          );
        if (owner == null || input.descriptionSnapshotKey !== makeDescriptionSnapshotKey(input))
          throw new Error("native publication requires exact live job authority");
        input = {
          ...input,
          sourceSnapshotDigest: authority.sourceSnapshotDigest,
          acceptedSynthesisDigest: authority.acceptedSynthesisDigest,
        };
      }
      if (
        input.nativeAuthority === undefined &&
        (input.sourceSnapshotDigest !== undefined || input.acceptedSynthesisDigest !== undefined)
      ) {
        throw new TypeError("native provenance digests require nativeAuthority");
      }
      if (input.channel === "review" && input.nativeAuthority === undefined) {
        throw new TypeError("publication channel requires exact native provenance or no native provenance");
      }
      const existing = this.database.sqlite
        .query<
          {
            id: string;
            request_epoch: string | null;
            ci_fingerprint: string | null;
            review_config_id: string;
            policy_digest: string;
            observed_description_digest: string;
            projection_digest: string;
            description_snapshot_key: string;
            publisher_login: string | null;
            publisher_host: string | null;
            publisher_user_id: string | null;
            body_digest: string;
            source_tree_id: string | null;
            source_snapshot_digest: string | null;
            accepted_synthesis_digest: string | null;
          },
          [string]
        >(
          "SELECT id, request_epoch, ci_fingerprint, review_config_id, policy_digest, observed_description_digest, projection_digest, description_snapshot_key, publisher_login, publisher_host, publisher_user_id, body_digest, source_tree_id, source_snapshot_digest, accepted_synthesis_digest FROM review_publication_intents WHERE identity_digest = ?",
        )
        .get(identityDigest);
      const intentId = existing?.id ?? randomUUID();
      let sealedReleasedPublisher = false;
      if (
        existing &&
        (existing.request_epoch !== (input.requestEpoch ?? null) ||
          existing.ci_fingerprint !== (input.ciFingerprint ?? null) ||
          existing.review_config_id !== input.reviewConfigId ||
          existing.policy_digest !== input.policyDigest ||
          existing.observed_description_digest !== input.observedDescriptionDigest ||
          existing.projection_digest !== input.projectionDigest ||
          existing.description_snapshot_key !== input.descriptionSnapshotKey ||
          existing.body_digest !== bodyDigest ||
          existing.source_tree_id !== null ||
          existing.source_snapshot_digest !== (input.sourceSnapshotDigest ?? null) ||
          existing.accepted_synthesis_digest !== (input.acceptedSynthesisDigest ?? null))
      )
        throw new PublicationIdentityConflictError();
      if (
        existing &&
        (existing.publisher_user_id !== input.publisherUserId ||
          existing.publisher_login !== (input.publisherLogin ?? null) ||
          existing.publisher_host !== (input.publisherHost ?? null))
      ) {
        const canonicalPublisherLogin = input.publisherLogin?.toLowerCase();
        // This is evidence of the current authenticated publisher before the first
        // fence, never a claim about who published a historical external object.
        const row = this.database.sqlite
          .query<any, [string]>(`SELECT i.*, a.id AS action_id, a.state AS action_state,
            a.publication_target, a.publication_protocol, a.post_fenced_at,
            a.confirmed_at AS action_confirmed_at, a.absent_at AS action_absent_at,
            a.released_at AS action_released_at, a.owner_job_id, a.owner_job_epoch, a.owner_claim_token,
            r.provider, r.github_host
          FROM review_publication_intents i
          JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
            AND a.action_key = i.action_key AND a.repository_id = i.repository_id
            AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
          JOIN repositories r ON r.id = i.repository_id WHERE i.id = ?`)
          .get(intentId);
        const prior = this.database.sqlite
          .query<any, [string]>("SELECT * FROM publication_pre_post_publishers_v1 WHERE intent_id = ?")
          .get(intentId);
        const receiptFields = {
          intent_id: intentId,
          action_id: row?.action_id,
          repository_id: input.repositoryId,
          identity_digest: identityDigest,
          action_key: actionKey,
          body_digest: bodyDigest,
          marker,
          publisher_login: canonicalPublisherLogin,
          publisher_host: input.publisherHost,
          reason: "runtime_pre_post_binding",
          evidence: "authenticated_publisher_exact_unfenced_intent",
        };
        const stablePublisherId = existing.publisher_user_id !== null;
        if (
          prior &&
          Object.entries(receiptFields).some(
            ([key, value]) => !(stablePublisherId && key === "publisher_login") && prior[key] !== value,
          )
        )
          throw new PublicationIdentityConflictError();
        let canonicalHost = false;
        try {
          const host = new URL(`https://${input.publisherHost}`);
          canonicalHost =
            host.host === input.publisherHost &&
            host.username === "" &&
            host.password === "" &&
            host.pathname === "/" &&
            host.search === "" &&
            host.hash === "" &&
            !host.hostname.endsWith(".") &&
            host.hostname !== "api.github.com" &&
            (host.hostname.startsWith("[") ||
              host.hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));
        } catch {}
        const publisherIdentityMatches = stablePublisherId
          ? existing.publisher_user_id === input.publisherUserId &&
            (existing.publisher_host === input.publisherHost ||
              (existing.publisher_login === null &&
                existing.publisher_host === null &&
                prior?.publisher_host === input.publisherHost))
          : (existing.publisher_login === null && existing.publisher_host === null) ||
            (existing.publisher_login === (input.publisherLogin ?? null) &&
              existing.publisher_host === input.publisherHost);
        const ownerTransferEligible =
          input.nativeAuthority !== undefined &&
          row?.owner_job_id === input.nativeAuthority.jobId &&
          row.owner_job_epoch === input.evidenceEpoch &&
          ["PENDING", "DEFERRED", "RELEASED"].includes(row.action_state);
        const publisherSealStateEligible =
          ((row?.state === "PENDING" || row?.state === "DEFERRED" || row?.state === "ACTIVE") &&
            (row?.action_state === "PENDING" || row?.action_state === "DEFERRED" || row?.action_state === "RESERVED") &&
            row?.released_at === null &&
            row?.action_released_at === null) ||
          (row?.state === "RELEASED" &&
            row?.action_state === "RELEASED" &&
            row?.released_at !== null &&
            row?.action_released_at !== null &&
            input.nativeAuthority !== undefined);
        if (
          !row ||
          !publisherIdentityMatches ||
          (!stablePublisherId && existing.publisher_host === null && !canonicalPublisherLogin) ||
          (canonicalPublisherLogin !== undefined && !isGitHubPublicationLogin(canonicalPublisherLogin)) ||
          !canonicalHost ||
          row.provider !== "github" ||
          row.github_host !== input.publisherHost ||
          row.identity_version !== 2 ||
          row.repository_id !== input.repositoryId ||
          row.channel !== input.channel ||
          row.pull_request_number !== input.pullRequestNumber ||
          row.head_sha !== input.headSha ||
          row.base_sha !== input.baseSha ||
          row.verdict !== input.verdict ||
          row.evidence_epoch !== input.evidenceEpoch ||
          row.action_key !== actionKey ||
          row.marker !== marker ||
          row.body !== input.body ||
          row.body_digest !== bodyDigest ||
          (!stablePublisherId &&
            (!publisherSealStateEligible ||
              row.publication_target !== null ||
              row.publication_protocol !== null ||
              row.post_fenced_at !== null ||
              row.confirmed_at !== null ||
              row.absent_at !== null ||
              row.action_confirmed_at !== null ||
              row.action_absent_at !== null)) ||
          (input.nativeAuthority !== undefined &&
            (row.owner_job_id !== input.nativeAuthority.jobId ||
              row.owner_job_epoch !== input.evidenceEpoch ||
              (row.owner_claim_token !== input.nativeAuthority.jobClaimToken && !ownerTransferEligible)))
        )
          throw new PublicationIdentityConflictError();
        if (!stablePublisherId && existing.publisher_login === null && existing.publisher_host === null && !prior)
          this.database.sqlite
            .query(`INSERT INTO publication_pre_post_publishers_v1
            (receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
              marker, publisher_login, publisher_host, reason, evidence, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              randomUUID(),
              intentId,
              row.action_id,
              input.repositoryId,
              identityDigest,
              actionKey,
              bodyDigest,
              marker,
              canonicalPublisherLogin!,
              input.publisherHost,
              receiptFields.reason,
              receiptFields.evidence,
              now(),
            );
        if (!stablePublisherId) {
          this.database.sqlite
            .query(`UPDATE review_publication_intents SET publisher_user_id = ? WHERE id = ?`)
            .run(input.publisherUserId, intentId);
          sealedReleasedPublisher = row.state === "RELEASED";
        }
      }
      if (!existing)
        this.database.sqlite
          .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha, verdict, evidence_epoch, request_epoch, ci_fingerprint, review_config_id, policy_digest, observed_description_digest, projection_digest, description_snapshot_key, publisher_login, publisher_host, publisher_user_id, action_key, marker, body, body_digest, source_tree_id, source_snapshot_digest, accepted_synthesis_digest, state, created_at, updated_at)
        VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
          .run(
            intentId,
            identityDigest,
            input.channel,
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            input.baseSha,
            input.verdict,
            input.evidenceEpoch,
            input.requestEpoch ?? null,
            input.ciFingerprint ?? null,
            input.reviewConfigId,
            input.policyDigest,
            input.observedDescriptionDigest,
            input.projectionDigest,
            input.descriptionSnapshotKey,
            input.publisherLogin ?? null,
            input.publisherHost ?? null,
            input.publisherUserId,
            actionKey,
            marker,
            input.body,
            bodyDigest,
            null,
            input.sourceSnapshotDigest ?? null,
            input.acceptedSynthesisDigest ?? null,
            now(),
            now(),
          );
      const action = this.database.sqlite
        .query<
          { id: string; state: string; publication_target: string | null; post_fenced_at: string | null },
          [string]
        >(
          "SELECT id, state, publication_target, post_fenced_at FROM action_reservations WHERE publication_intent_id = ?",
        )
        .get(intentId);
      const actionId = action?.id ?? randomUUID();
      if (input.nativeAuthority !== undefined && action) {
        const owner = this.database.sqlite
          .query<
            { owner_job_id: string | null; owner_job_epoch: string | null; owner_claim_token: string | null },
            [string]
          >("SELECT owner_job_id, owner_job_epoch, owner_claim_token FROM action_reservations WHERE id = ?")
          .get(actionId);
        if (
          owner?.owner_job_id !== input.nativeAuthority.jobId ||
          owner?.owner_job_epoch !== input.evidenceEpoch ||
          owner?.owner_claim_token !== input.nativeAuthority.jobClaimToken
        ) {
          const timestamp = now();
          const transferred = this.database.sqlite
            .query<{ id: string }, (string | null)[]>(`UPDATE action_reservations SET owner_claim_token = ?,
              state = CASE WHEN state = 'RELEASED' THEN 'PENDING' ELSE state END,
              released_at = NULL, updated_at = ?
              WHERE id = ? AND owner_job_id = ? AND owner_job_epoch = ? AND owner_claim_token IS ?
                AND state IN ('PENDING','DEFERRED','RELEASED')
                AND publication_target IS NULL AND post_fenced_at IS NULL AND confirmed_at IS NULL AND absent_at IS NULL
                AND EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = publication_intent_id
                  AND i.state IN ('PENDING','DEFERRED','RELEASED'))
                AND NOT EXISTS (SELECT 1 FROM review_jobs old WHERE old.id = owner_job_id
                  AND old.claim_token = owner_claim_token AND old.state = 'RUNNING' AND old.lease_expires_at > ?) RETURNING id`)
            .get(
              input.nativeAuthority.jobClaimToken,
              timestamp,
              actionId,
              input.nativeAuthority.jobId,
              input.evidenceEpoch,
              owner?.owner_claim_token ?? null,
              timestamp,
            );
          if (transferred === null) throw new PublicationIdentityConflictError();
          if (action.state === "RELEASED") {
            const rearmed = this.database.sqlite
              .query<{ id: string }, string[]>(
                "UPDATE review_publication_intents SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED' RETURNING id",
              )
              .get(timestamp, intentId);
            if (rearmed === null) throw new PublicationIdentityConflictError();
            action.state = "PENDING";
          }
        }
      }
      if (!action)
        this.database.sqlite
          .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
          .run(
            actionId,
            intentId,
            identityDigest,
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            actionKey,
            now(),
            now(),
          );
      if (!action && input.nativeAuthority !== undefined)
        this.database.sqlite
          .query(
            `UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ? WHERE id = ?`,
          )
          .run(input.nativeAuthority.jobId, input.evidenceEpoch, input.nativeAuthority.jobClaimToken, actionId);
      if (
        action?.state === "RELEASED" &&
        action.publication_target === null &&
        action.post_fenced_at === null &&
        input.nativeAuthority !== undefined
      ) {
        const timestamp = now();
        const rearmedAction = this.database.sqlite
          .query<{ id: string }, string[]>(
            "UPDATE action_reservations SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED' AND publication_target IS NULL AND post_fenced_at IS NULL RETURNING id",
          )
          .get(timestamp, action.id);
        const rearmedIntent = this.database.sqlite
          .query<{ id: string }, string[]>(
            "UPDATE review_publication_intents SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED' RETURNING id",
          )
          .get(timestamp, intentId);
        if (rearmedAction === null || rearmedIntent === null)
          throw new Error("unfenced publication action rearm CAS failed");
      }
      if (sealedReleasedPublisher) {
        const rearmed = this.database.sqlite
          .query<{ state: string; action_state: string }, [string]>(`SELECT i.state, a.state AS action_state
            FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
            WHERE i.id = ?`)
          .get(intentId);
        if (rearmed?.state !== "PENDING" || rearmed.action_state !== "PENDING")
          throw new PublicationIdentityConflictError();
      }
      return { intentId, actionId, identityDigest };
    });
  }

  private publicationSourceProvenanceCurrentV1(intentId: string): boolean {
    const row = this.database.sqlite
      .query<{ current: number }, [string]>(`SELECT CASE
      WHEN intent.source_tree_id IS NULL AND provenance.publication_intent_id IS NULL AND (
        (intent.channel = 'ci_failure' AND intent.source_snapshot_digest IS NULL AND intent.accepted_synthesis_digest IS NULL)
        OR (intent.channel = 'review'
          AND length(intent.source_snapshot_digest) = 64 AND intent.source_snapshot_digest NOT GLOB '*[^0-9a-f]*'
          AND length(intent.accepted_synthesis_digest) = 64 AND intent.accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*')
      ) THEN 1 ELSE 0 END AS current
      FROM review_publication_intents AS intent
      LEFT JOIN review_publication_source_provenance_v1 AS provenance ON provenance.publication_intent_id = intent.id
      WHERE intent.id = ?`)
      .get(intentId);
    return row?.current === 1;
  }

  reservePublicationIntentV2(
    intentId: string,
    actionId: string,
    owner?: { readonly jobId: string; readonly jobEpoch: string; readonly jobClaimToken: string },
    leaseMs = DEFAULT_LEASE_MS,
  ): ActionReservation | null {
    return this.database.transaction(() => {
      if (!this.publicationSourceProvenanceCurrentV1(intentId)) return null;
      if (owner !== undefined && (!owner.jobId || !owner.jobEpoch || !owner.jobClaimToken)) return null;
      const source = this.database.sqlite
        .query<{ channel: string }, [string]>("SELECT channel FROM review_publication_intents WHERE id = ?")
        .get(intentId);
      if (source?.channel === "review" && owner === undefined) return null;
      const timestamp = now();
      if (source?.channel === "review" && owner !== undefined) {
        this.database.sqlite
          .query(`UPDATE action_reservations SET owner_claim_token = ?
            WHERE id = ? AND publication_intent_id = ? AND state IN ('PENDING','DEFERRED','RELEASED')
              AND publication_target IS NULL AND owner_job_id = ? AND owner_job_epoch = ?
              AND owner_claim_token IS NOT ?
              AND EXISTS (SELECT 1 FROM review_jobs job JOIN review_runs run
                ON run.id = ? AND run.job_id = job.id AND run.evidence_epoch = ?
                WHERE job.id = ? AND job.evidence_epoch = ? AND job.claim_token = ?
                  AND job.state = 'RUNNING' AND run.state = 'RUNNING' AND job.lease_expires_at > ?)`)
          .run(
            owner.jobClaimToken,
            actionId,
            intentId,
            owner.jobId,
            owner.jobEpoch,
            owner.jobClaimToken,
            owner.jobClaimToken,
            owner.jobEpoch,
            owner.jobId,
            owner.jobEpoch,
            owner.jobClaimToken,
            timestamp,
          );
      }
      const token = randomUUID();
      const updated = this.database.sqlite
        .query<
          { id: string },
          (string | null)[]
        >(`UPDATE action_reservations SET state = 'RESERVED', claim_token = ?, reserved_at = ?, heartbeat_at = ?, lease_expires_at = ?, owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ?, updated_at = ?
        WHERE id = ? AND publication_intent_id = ? AND publication_target IS NULL AND state IN ('PENDING','DEFERRED')
          AND EXISTS (SELECT 1 FROM review_publication_intents AS intents JOIN repositories ON repositories.id = intents.repository_id
            WHERE intents.id = ? AND intents.state IN ('PENDING','DEFERRED')
              AND (repositories.review_config_id IS NULL OR intents.review_config_id = repositories.review_config_id)
              AND (repositories.policy_digest IS NULL OR intents.policy_digest = repositories.policy_digest)
              AND (intents.channel <> 'review' OR (
                action_reservations.owner_job_id = ? AND action_reservations.owner_job_epoch = ?
                AND action_reservations.owner_claim_token = ?)))
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM review_jobs AS jobs JOIN review_publication_intents AS intents ON intents.id = ?
            WHERE jobs.id = ? AND jobs.evidence_epoch = ? AND jobs.claim_token = ? AND jobs.evidence_epoch = intents.evidence_epoch
              AND jobs.repository_id = intents.repository_id AND jobs.pull_request_number = intents.pull_request_number
              AND jobs.head_sha = intents.head_sha AND jobs.base_sha = intents.base_sha
              AND jobs.review_config_id = intents.review_config_id AND jobs.policy_digest = intents.policy_digest
              AND (intents.channel <> 'review' OR (
                jobs.request_epoch IS intents.request_epoch AND jobs.ci_fingerprint IS intents.ci_fingerprint
                AND jobs.observed_description_digest = intents.observed_description_digest
                AND jobs.projection_digest = intents.projection_digest))
              AND jobs.state = 'RUNNING' AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at > ?
          )) RETURNING id`)
        .get(
          token,
          timestamp,
          timestamp,
          leaseExpiry(leaseMs),
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          timestamp,
          actionId,
          intentId,
          intentId,
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          owner?.jobId ?? null,
          intentId,
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          timestamp,
        );
      if (updated === null) return null;
      this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'ACTIVE', updated_at = ? WHERE id = ? AND state IN ('PENDING','DEFERRED')",
        )
        .run(timestamp, intentId);
      return { claimToken: token };
    });
  }

  publicationActionIsActiveV2(intentId: string, actionId: string): boolean {
    const row = this.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM action_reservations WHERE id = ? AND publication_intent_id = ?",
      )
      .get(actionId, intentId);
    return (
      row !== null &&
      row !== undefined &&
      new Set(["RESERVED", "POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED"]).has(row.state)
    );
  }

  /**
   * A confirmed job-owned review also answers the request projection its own
   * POST fence observed: an admitted attempt keeps its original request epoch
   * while a same-head re-request moves the projection. A request projected
   * only after that fence is a later re-request and stays open.
   */
  private settleRequestProjectionAnsweredAtFence(actionId: string, intentId: string, timestamp: string): void {
    this.database.sqlite
      .query(`UPDATE review_requests SET cleared_at = ?, cleared_reason = 'review_submitted'
      WHERE cleared_at IS NULL AND EXISTS (
        SELECT 1 FROM action_reservations AS confirmed
        JOIN review_publication_intents AS intents ON intents.id = confirmed.publication_intent_id
        WHERE confirmed.id = ? AND intents.id = ? AND confirmed.state = 'CONFIRMED' AND intents.state = 'CONFIRMED'
          AND intents.channel = 'review'
          AND intents.repository_id = review_requests.repository_id
          AND intents.pull_request_number = review_requests.pull_request_number
          AND lower(intents.head_sha) = lower(review_requests.head_sha)
          AND CASE WHEN json_valid(confirmed.detail_json) THEN
            json_extract(confirmed.detail_json, '$.projectedRequestEpochAtFence') =
              COALESCE(review_requests.request_epoch, review_requests.requested_at, review_requests.observed_at)
          END
      )`)
      .run(timestamp, actionId, intentId);
  }

  private newerMismatchedCiSnapshotAfterCursorV1(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly ciSnapshotCursor?: string | null;
  }): boolean {
    if (input.ciSnapshotCursor === undefined) return false;
    return (
      this.database.sqlite
        .query<{ present: number }, [string, string, string | null]>(`SELECT 1 AS present
          FROM review_publication_intents AS intents
          JOIN repositories ON repositories.id = intents.repository_id
          JOIN action_reservations AS actions ON actions.publication_intent_id = intents.id AND actions.id = ?
          LEFT JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
          WHERE intents.id = ? AND intents.channel = 'review' AND repositories.require_passed_ci = 0
            AND COALESCE(jobs.request_authority, '') <> 'manual'
            AND EXISTS (
              SELECT 1 FROM ci_snapshots AS newer
              WHERE newer.repository_id = intents.repository_id AND newer.pull_request_number = intents.pull_request_number
                AND newer.rowid > COALESCE((SELECT prior.rowid FROM ci_snapshots AS prior WHERE prior.id = ?), 0)
                AND lower(newer.head_sha) <> lower(intents.head_sha)
                AND (repositories.review_config_id IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = repositories.review_config_id)
                AND (repositories.policy_digest IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = repositories.policy_digest)
            ) LIMIT 1`)
        .get(input.actionId, input.intentId, input.ciSnapshotCursor) !== null
    );
  }

  fencePublicationV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly actionKey: string;
    readonly bodyDigest: string;
    readonly claimToken: string;
    readonly target: PublicationTarget;
    readonly publisherUserId: string;
    readonly publisherHost: string;
    readonly ciSnapshotCursor?: string | null;
  }): boolean {
    assertPublisherIdHost(input.publisherUserId, input.publisherHost);
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceProvenanceCurrentV1(input.intentId)) return false;
      const automaticOwner = this.database.sqlite
        .query<
          {
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            request_epoch: string | null;
            request_authority: string;
          },
          [string, string]
        >(`SELECT jobs.repository_id, jobs.pull_request_number, jobs.head_sha, jobs.request_epoch,
          jobs.request_authority
        FROM action_reservations AS actions JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
        WHERE actions.id = ? AND actions.publication_intent_id = ?`)
        .get(input.actionId, input.intentId);
      if (automaticOwner?.request_authority === "auto_self") {
        if (
          input.target !== "pr_comment" ||
          automaticOwner.request_epoch !==
            makeAutoSelfReviewEpoch({
              host: input.publisherHost,
              userId: input.publisherUserId,
              repositoryId: automaticOwner.repository_id,
              pullRequestNumber: automaticOwner.pull_request_number,
              headSha: automaticOwner.head_sha,
            }) ||
          this.hasAutoSelfReviewCoverage(
            automaticOwner.repository_id,
            automaticOwner.pull_request_number,
            automaticOwner.head_sha,
            { host: input.publisherHost, userId: input.publisherUserId },
          )
        )
          return false;
      }
      if (this.newerMismatchedCiSnapshotAfterCursorV1(input)) return false;
      const fenceDetail = canonicalizeJson({
        event: "post-fenced",
        actionId: input.actionId,
        target: input.target,
      });
      return (
        this.database.sqlite
          .query<
            { id: string },
            string[]
          >(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = ?, publication_protocol = 'github_review_v1', post_fenced_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL,
        detail_json = json_patch(?, json_object('projectedRequestEpochAtFence',
          CASE WHEN action_reservations.owner_job_id IS NOT NULL THEN ${projectedRequestEpochAtFenceSql} END)), updated_at = ?
      WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND action_key = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ? AND lease_expires_at > ?
        AND EXISTS (
          SELECT 1 FROM review_publication_intents AS intents JOIN repositories ON repositories.id = intents.repository_id
          WHERE intents.id = ? AND intents.identity_digest = ? AND intents.action_key = ? AND intents.body_digest = ?
            AND intents.publisher_user_id = ? AND repositories.github_host = ?
            AND (intents.publisher_host = repositories.github_host OR (
              intents.publisher_login IS NULL AND intents.publisher_host IS NULL AND EXISTS (
                SELECT 1 FROM publication_pre_post_publishers_v1 b
                WHERE b.intent_id = intents.id AND b.action_id = action_reservations.id
                  AND b.repository_id = intents.repository_id AND b.identity_digest = intents.identity_digest
                  AND b.action_key = intents.action_key AND b.body_digest = intents.body_digest AND b.marker = intents.marker
                  AND b.publisher_host = repositories.github_host)))
            AND repositories.provider = 'github'
            AND intents.state = 'ACTIVE'
            AND (intents.channel <> 'review' OR NOT EXISTS (
              -- A same-head review POST that is already fenced or being
              -- reconciled owns the review channel until it settles.
              SELECT 1 FROM action_reservations AS unresolved
              JOIN review_publication_intents AS unresolved_intents
                ON unresolved_intents.id = unresolved.publication_intent_id
              WHERE unresolved.id <> action_reservations.id
                AND unresolved.repository_id = intents.repository_id
                AND unresolved.pull_request_number = intents.pull_request_number
                AND lower(unresolved.head_sha) = lower(intents.head_sha)
                AND unresolved.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
                AND unresolved_intents.channel = 'review'
            ))
            AND (repositories.review_config_id IS NULL OR intents.review_config_id = repositories.review_config_id)
            AND (repositories.policy_digest IS NULL OR intents.policy_digest = repositories.policy_digest)
            AND EXISTS (
              SELECT 1 FROM review_description_snapshots AS descriptions
              WHERE descriptions.repository_id = intents.repository_id AND descriptions.pull_request_number = intents.pull_request_number
                AND descriptions.head_sha = intents.head_sha AND descriptions.base_sha = intents.base_sha
                AND descriptions.observed_description_digest = intents.observed_description_digest
                AND descriptions.projection_digest = intents.projection_digest
                AND intents.description_snapshot_key = intents.repository_id || ':' || intents.pull_request_number || ':' || intents.head_sha || ':' || intents.base_sha || ':' || intents.observed_description_digest
            )
            AND (
              (action_reservations.owner_job_id IS NULL AND intents.channel = 'ci_failure' AND intents.ci_fingerprint IS NOT NULL
                AND intents.request_epoch IS NOT NULL
                AND repositories.review_config_id = intents.review_config_id
                AND repositories.policy_digest = intents.policy_digest
                AND repositories.require_passed_ci = 1
                AND EXISTS (
                  SELECT 1 FROM review_requests AS requests
                  WHERE requests.repository_id = intents.repository_id AND requests.pull_request_number = intents.pull_request_number
                    AND requests.head_sha = intents.head_sha AND requests.cleared_at IS NULL
                    AND COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at) = intents.request_epoch
                )
                AND EXISTS (
                  SELECT 1 FROM ci_snapshots AS ci
                  WHERE ci.repository_id = intents.repository_id AND ci.pull_request_number = intents.pull_request_number
                    AND ci.head_sha = intents.head_sha AND ci.running = 0 AND ci.status = 'FAILED'
                    AND ci.authorization_fingerprint = intents.ci_fingerprint
                    AND (repositories.review_config_id IS NULL OR ci.review_config_id IS NULL OR ci.review_config_id = repositories.review_config_id)
                    AND (repositories.policy_digest IS NULL OR ci.policy_digest IS NULL OR ci.policy_digest = repositories.policy_digest)
                    AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer
                      WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid
                        AND (repositories.review_config_id IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = repositories.review_config_id)
                        AND (repositories.policy_digest IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = repositories.policy_digest))
                ))
              OR EXISTS (
                SELECT 1 FROM review_jobs AS jobs
                WHERE jobs.id = action_reservations.owner_job_id
                  AND jobs.evidence_epoch = action_reservations.owner_job_epoch
                  AND jobs.claim_token = action_reservations.owner_claim_token
                  AND jobs.evidence_epoch = intents.evidence_epoch
                  AND jobs.repository_id = intents.repository_id AND jobs.pull_request_number = intents.pull_request_number
                  AND jobs.head_sha = intents.head_sha AND jobs.base_sha = intents.base_sha
                  AND jobs.review_config_id = intents.review_config_id AND jobs.policy_digest = intents.policy_digest
                  AND (intents.channel <> 'review' OR (
                    jobs.request_epoch IS intents.request_epoch AND jobs.ci_fingerprint IS intents.ci_fingerprint))
                  AND jobs.observed_description_digest = intents.observed_description_digest
                  AND jobs.projection_digest = intents.projection_digest
                  AND jobs.state = 'RUNNING' AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at > ?
                  AND (jobs.request_authority IN ('manual','auto_self') OR (
                    -- A predecessor can reconcile while the successor awaits
                    -- its last GitHub read. Recheck exact completion atomically.
                    intents.channel <> 'review' OR (
                      NOT EXISTS (
                        SELECT 1 FROM completed_review_snapshots AS completed
                        WHERE completed.rowid = (
                          SELECT MAX(latest.rowid) FROM completed_review_snapshots AS latest
                          WHERE latest.repository_id = intents.repository_id
                            AND latest.pull_request_number = intents.pull_request_number
                        ) AND lower(completed.head_sha) = lower(intents.head_sha)
                          AND completed.status = 'RESOLVED'
                          AND (jobs.request_epoch IS NULL OR completed.request_epoch = jobs.request_epoch)
                          AND julianday(completed.submitted_at) IS NOT NULL
                          AND (completed.review_state IN ('APPROVED','CHANGES_REQUESTED')
                            OR (completed.review_state = 'COMMENTED' AND completed.verified_comment_review = 1))
                      )
                      -- A durable confirmation of the predecessor can serve this
                      -- same-head projected request after the owner row and CI
                      -- moved on; it must still deny the automatic successor.
                      AND NOT ${confirmedReviewAnswersProjectedRequestSql}
                    )
                  ))
                  AND (jobs.request_authority = 'manual' OR (
                    -- Require the actual claim's policy-bound CI, not a later
                    -- observation that could launder an unbound legacy claim.
                    -- Status/running changes after a valid claim do not revoke
                    -- its exact-head analysis.
                    (
                      (
                        repositories.require_passed_ci = 1
                        AND EXISTS (
                        SELECT 1 FROM ci_snapshots AS claimed_ci
                        WHERE claimed_ci.id = jobs.ci_snapshot_id
                          AND claimed_ci.repository_id = jobs.repository_id
                          AND claimed_ci.pull_request_number = jobs.pull_request_number
                          AND claimed_ci.head_sha = jobs.head_sha
                          AND claimed_ci.review_config_id = repositories.review_config_id
                          AND claimed_ci.policy_digest = repositories.policy_digest
                      )
                      -- The latest compatible observation must still be of
                      -- this head, not a newer one.
                      AND EXISTS (
                        SELECT 1 FROM ci_snapshots AS ci
                        WHERE ci.repository_id = intents.repository_id AND ci.pull_request_number = intents.pull_request_number
                          AND ci.head_sha = intents.head_sha
                          AND (repositories.review_config_id IS NULL OR ci.review_config_id IS NULL OR ci.review_config_id = repositories.review_config_id)
                          AND (repositories.policy_digest IS NULL OR ci.policy_digest IS NULL OR ci.policy_digest = repositories.policy_digest)
                          AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer
                            WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid
                              AND (repositories.review_config_id IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = repositories.review_config_id)
                              AND (repositories.policy_digest IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = repositories.policy_digest))
                      )
                      )
                      OR (
                        -- CI Off needs neither the claimed snapshot identity nor
                        -- any CI row. An open exact-head request is the current
                        -- authenticated head, so a historical compatible snapshot
                        -- from an older head cannot veto its admitted review.
                        -- Without an open projection, a compatible snapshot from
                        -- a different head still fences a stale claim.
                        repositories.require_passed_ci = 0
                        AND (
                          EXISTS (
                            SELECT 1 FROM review_requests AS current_request
                            WHERE current_request.repository_id = intents.repository_id
                              AND current_request.pull_request_number = intents.pull_request_number
                              AND current_request.cleared_at IS NULL
                              AND lower(current_request.head_sha) = lower(intents.head_sha)
                          )
                          OR (
                            NOT EXISTS (
                              SELECT 1 FROM review_requests AS open_request
                              WHERE open_request.repository_id = intents.repository_id
                                AND open_request.pull_request_number = intents.pull_request_number
                                AND open_request.cleared_at IS NULL
                            )
                            AND NOT EXISTS (
                              SELECT 1 FROM ci_snapshots AS latest_compatible
                              WHERE latest_compatible.repository_id = intents.repository_id
                                AND latest_compatible.pull_request_number = intents.pull_request_number
                                AND latest_compatible.rowid = (
                                  SELECT MAX(latest.rowid) FROM ci_snapshots AS latest
                                  WHERE latest.repository_id = intents.repository_id
                                    AND latest.pull_request_number = intents.pull_request_number
                                    AND (repositories.review_config_id IS NULL OR latest.review_config_id IS NULL OR latest.review_config_id = repositories.review_config_id)
                                    AND (repositories.policy_digest IS NULL OR latest.policy_digest IS NULL OR latest.policy_digest = repositories.policy_digest)
                                )
                                AND lower(latest_compatible.head_sha) <> lower(intents.head_sha)
                            )
                          )
                        )
                      )
                    )
                    -- Job-owned exact-head publication does not depend on an
                    -- active request epoch; it must only not fence across an
                    -- independently active different head.
                    AND NOT EXISTS (
                      SELECT 1 FROM review_requests AS requests
                      WHERE requests.repository_id = intents.repository_id AND requests.pull_request_number = intents.pull_request_number
                        AND requests.cleared_at IS NULL
                        AND lower(requests.head_sha) <> lower(intents.head_sha)
                    )
                  ))
              )
            )
        ) RETURNING id`)
          .get(
            input.target,
            timestamp,
            fenceDetail,
            timestamp,
            input.actionId,
            input.intentId,
            input.identityDigest,
            input.actionKey,
            input.claimToken,
            timestamp,
            input.intentId,
            input.identityDigest,
            input.actionKey,
            input.bodyDigest,
            input.publisherUserId,
            input.publisherHost,
            timestamp,
          ) !== null
      );
    });
  }

  /**
   * Bounded read-only reason for a rejected final publication fence. It is a
   * diagnostic for the existing rejection only; it never grants authority or
   * changes the fence decision.
   */
  publicationFenceRejectionReasonV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly actionKey: string;
    readonly bodyDigest: string;
    readonly claimToken: string;
    readonly target: PublicationTarget;
    readonly publisherUserId: string;
    readonly publisherHost: string;
    readonly ciSnapshotCursor?: string | null;
  }): string {
    if (!this.publicationSourceProvenanceCurrentV1(input.intentId))
      return "publication source provenance is no longer current";
    const timestamp = now();
    const row = this.database.sqlite
      .query<
        {
          action_state: string;
          publication_target: string | null;
          claim_token: string | null;
          lease_expires_at: string | null;
          identity_digest: string;
          action_key: string;
          owner_job_id: string | null;
          owner_job_epoch: string | null;
          owner_claim_token: string | null;
          intent_state: string;
          channel: string;
          repository_id: string;
          pull_request_number: number;
          intent_head_sha: string;
          base_sha: string;
          evidence_epoch: string;
          request_epoch: string | null;
          ci_fingerprint: string | null;
          body_digest: string;
          intent_review_config_id: string;
          intent_policy_digest: string | null;
          intent_observed_description_digest: string | null;
          intent_projection_digest: string | null;
          description_snapshot_key: string;
          repository_review_config_id: string | null;
          repository_policy_digest: string | null;
          require_passed_ci: number | null;
          job_state: string | null;
          job_claim_token: string | null;
          job_lease_expires_at: string | null;
          job_evidence_epoch: string | null;
          job_request_epoch: string | null;
          job_ci_fingerprint: string | null;
          job_request_authority: string | null;
          job_repository_id: string | null;
          job_pull_request_number: number | null;
          job_head_sha: string | null;
          job_base_sha: string | null;
          job_review_config_id: string | null;
          job_policy_digest: string | null;
          job_observed_description_digest: string | null;
          job_projection_digest: string | null;
          job_ci_snapshot_id: string | null;
        },
        [string, string]
      >(`SELECT actions.state AS action_state, actions.publication_target, actions.claim_token,
          actions.lease_expires_at, actions.identity_digest, actions.action_key, actions.owner_job_id,
          actions.owner_job_epoch, actions.owner_claim_token,
          intents.state AS intent_state, intents.channel, intents.repository_id, intents.pull_request_number,
          intents.head_sha AS intent_head_sha, intents.base_sha, intents.evidence_epoch, intents.request_epoch,
          intents.ci_fingerprint, intents.body_digest, intents.review_config_id AS intent_review_config_id,
          intents.policy_digest AS intent_policy_digest,
          intents.observed_description_digest AS intent_observed_description_digest,
          intents.projection_digest AS intent_projection_digest, intents.description_snapshot_key,
          repositories.review_config_id AS repository_review_config_id,
          repositories.policy_digest AS repository_policy_digest, repositories.require_passed_ci,
          jobs.state AS job_state, jobs.claim_token AS job_claim_token,
          jobs.lease_expires_at AS job_lease_expires_at, jobs.evidence_epoch AS job_evidence_epoch,
          jobs.request_epoch AS job_request_epoch, jobs.ci_fingerprint AS job_ci_fingerprint,
          jobs.request_authority AS job_request_authority, jobs.repository_id AS job_repository_id,
          jobs.pull_request_number AS job_pull_request_number, jobs.head_sha AS job_head_sha,
          jobs.base_sha AS job_base_sha, jobs.review_config_id AS job_review_config_id,
          jobs.policy_digest AS job_policy_digest,
          jobs.observed_description_digest AS job_observed_description_digest,
          jobs.projection_digest AS job_projection_digest, jobs.ci_snapshot_id AS job_ci_snapshot_id
        FROM action_reservations AS actions
        JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
        JOIN repositories ON repositories.id = intents.repository_id
        LEFT JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
        WHERE actions.id = ? AND actions.publication_intent_id = ?`)
      .get(input.actionId, input.intentId);
    if (!row) return "publication reservation is no longer active";
    if (
      row.job_request_authority === "auto_self" &&
      row.job_repository_id !== null &&
      row.job_pull_request_number !== null &&
      row.job_head_sha !== null
    ) {
      if (input.target !== "pr_comment") return "auto-self publication target is no longer active";
      if (
        row.job_request_epoch !==
          makeAutoSelfReviewEpoch({
            host: input.publisherHost,
            userId: input.publisherUserId,
            repositoryId: row.job_repository_id,
            pullRequestNumber: row.job_pull_request_number,
            headSha: row.job_head_sha,
          }) ||
        this.hasAutoSelfReviewCoverage(row.job_repository_id, row.job_pull_request_number, row.job_head_sha, {
          host: input.publisherHost,
          userId: input.publisherUserId,
        })
      )
        return "auto-self review request is no longer active";
    }
    if (row.action_state !== "RESERVED" || row.publication_target !== null) {
      if (["POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED"].includes(row.action_state))
        return "duplicate publication is already fenced";
      return "publication reservation is no longer active";
    }
    if (row.claim_token !== input.claimToken || row.lease_expires_at === null || row.lease_expires_at <= timestamp)
      return "publication claim is no longer live";
    if (
      row.identity_digest !== input.identityDigest ||
      row.action_key !== input.actionKey ||
      row.body_digest !== input.bodyDigest
    )
      return "publication identity is no longer current";
    if (row.intent_state !== "ACTIVE") return "publication intent is no longer active";
    const observedDescriptionDigest = row.intent_observed_description_digest;
    const projectionDigest = row.intent_projection_digest;
    if (observedDescriptionDigest === null || projectionDigest === null)
      return "publication description authority changed";
    if (
      row.description_snapshot_key !==
        `${row.repository_id}:${row.pull_request_number}:${row.intent_head_sha}:${row.base_sha}:${observedDescriptionDigest}` ||
      this.database.sqlite
        .query<{ present: number }, [string, number, string, string, string, string]>(`
          SELECT 1 AS present FROM review_description_snapshots
          WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?
            AND observed_description_digest = ? AND projection_digest = ? LIMIT 1`)
        .get(
          row.repository_id,
          row.pull_request_number,
          row.intent_head_sha,
          row.base_sha,
          observedDescriptionDigest,
          projectionDigest,
        ) === null
    )
      return "publication description authority changed";
    if (
      row.channel === "review" &&
      this.database.sqlite
        .query<{ present: number }, [string, string, number, string]>(`SELECT 1 AS present
          FROM action_reservations AS unresolved
          JOIN review_publication_intents AS unresolved_intents
            ON unresolved_intents.id = unresolved.publication_intent_id
          WHERE unresolved.id <> ? AND unresolved.repository_id = ? AND unresolved.pull_request_number = ?
            AND lower(unresolved.head_sha) = lower(?) AND unresolved.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
            AND unresolved_intents.channel = 'review' LIMIT 1`)
        .get(input.actionId, row.repository_id, row.pull_request_number, row.intent_head_sha) !== null
    )
      return "duplicate same-head publication is already fenced";
    if (
      this.database.sqlite
        .query<{ present: number }, [string, number, string]>(`SELECT 1 AS present FROM review_requests
          WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL
            AND lower(head_sha) <> lower(?) LIMIT 1`)
        .get(row.repository_id, row.pull_request_number, row.intent_head_sha) !== null
    )
      return "head changed";
    if (this.newerMismatchedCiSnapshotAfterCursorV1(input)) return "head changed";
    if (row.owner_job_id === null) {
      if (row.channel !== "ci_failure") return "publication authority is no longer current";
      if (
        this.database.sqlite
          .query<{ present: number }, [string, number, string, string]>(`SELECT 1 AS present
            FROM review_requests WHERE repository_id = ? AND pull_request_number = ?
              AND head_sha = ? AND cleared_at IS NULL
              AND COALESCE(request_epoch, requested_at, observed_at) = ? LIMIT 1`)
          .get(row.repository_id, row.pull_request_number, row.intent_head_sha, row.request_epoch ?? "") === null
      )
        return "review request is no longer active";
      return "required CI evidence is no longer current";
    }
    if (
      row.job_state !== "RUNNING" ||
      row.job_claim_token === null ||
      row.job_claim_token !== row.owner_claim_token ||
      row.job_lease_expires_at === null ||
      row.job_lease_expires_at <= timestamp
    )
      return "publication claim is no longer live";
    if (row.job_evidence_epoch !== row.owner_job_epoch || row.job_evidence_epoch !== row.evidence_epoch)
      return "publication claim is no longer live (evidence epoch mismatch)";
    if (
      row.job_repository_id !== row.repository_id ||
      row.job_pull_request_number !== row.pull_request_number ||
      row.job_head_sha !== row.intent_head_sha ||
      row.job_base_sha !== row.base_sha ||
      row.job_review_config_id !== row.intent_review_config_id ||
      row.job_policy_digest !== row.intent_policy_digest ||
      row.job_observed_description_digest !== row.intent_observed_description_digest ||
      row.job_projection_digest !== row.intent_projection_digest
    )
      return "publication identity is no longer current";
    if (
      row.channel === "review" &&
      (row.job_request_epoch !== row.request_epoch || row.job_ci_fingerprint !== row.ci_fingerprint)
    )
      return "publication claim is no longer live (request evidence changed)";
    const latestCompatibleCiHead = () =>
      this.database.sqlite
        .query<
          { head_sha: string },
          [
            string,
            number,
            string | null,
            string | null,
            string | null,
            string | null,
            string | null,
            string | null,
            string | null,
            string | null,
          ]
        >(`SELECT ci.head_sha FROM ci_snapshots AS ci
          WHERE ci.repository_id = ? AND ci.pull_request_number = ?
            AND (? IS NULL OR ci.review_config_id IS NULL OR ci.review_config_id = ?)
            AND (? IS NULL OR ci.policy_digest IS NULL OR ci.policy_digest = ?)
            AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer
              WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number
                AND newer.rowid > ci.rowid
                AND (? IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = ?)
                AND (? IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = ?))
          ORDER BY ci.rowid DESC LIMIT 1`)
        .get(
          row.repository_id,
          row.pull_request_number,
          row.repository_review_config_id,
          row.repository_review_config_id,
          row.repository_policy_digest,
          row.repository_policy_digest,
          row.repository_review_config_id,
          row.repository_review_config_id,
          row.repository_policy_digest,
          row.repository_policy_digest,
        );
    if (row.job_request_authority !== "manual") {
      if (row.require_passed_ci === 1) {
        const ciSnapshotId = row.job_ci_snapshot_id;
        const claimedCi =
          ciSnapshotId !== null &&
          this.database.sqlite
            .query<{ present: number }, [string, string, number, string, string | null, string | null]>(`
              SELECT 1 AS present FROM ci_snapshots
              WHERE id = ? AND repository_id = ? AND pull_request_number = ? AND head_sha = ?
                AND review_config_id = ? AND policy_digest = ? LIMIT 1`)
            .get(
              ciSnapshotId,
              row.repository_id,
              row.pull_request_number,
              row.intent_head_sha,
              row.repository_review_config_id,
              row.repository_policy_digest,
            ) !== null;
        const latest = latestCompatibleCiHead();
        if (!claimedCi || !latest || latest.head_sha.toLowerCase() !== row.intent_head_sha.toLowerCase())
          return "required CI evidence is no longer current";
      } else if (row.require_passed_ci === 0) {
        const open = this.database.sqlite
          .query<{ head_sha: string }, [string, number]>(`SELECT head_sha FROM review_requests
            WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL LIMIT 1`)
          .get(row.repository_id, row.pull_request_number);
        const latest = latestCompatibleCiHead();
        if (
          latest &&
          latest.head_sha.toLowerCase() !== row.intent_head_sha.toLowerCase() &&
          (!open || open.head_sha.toLowerCase() !== row.intent_head_sha.toLowerCase())
        )
          return "head changed";
      }
    }
    return "publication authority is no longer current";
  }

  deferPublicationReservationV2(
    intentId: string,
    actionId: string,
    claimToken: string,
    retryNotBefore: string,
    error: string,
  ): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      const changed = this.database.sqlite
        .query<{ id: string }, string[]>(
          "UPDATE action_reservations SET state = 'DEFERRED', claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ? RETURNING id",
        )
        .get(error, timestamp, actionId, intentId, claimToken);
      if (changed === null) return false;
      this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'DEFERRED', retry_count = retry_count + 1, retry_not_before = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'ACTIVE'",
        )
        .run(retryNotBefore, error, timestamp, intentId);
      return true;
    });
  }

  releasePublicationReservationV2(intentId: string, actionId: string, claimToken: string): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      const changed = this.database.sqlite
        .query<{ id: string }, string[]>(
          "UPDATE action_reservations SET state = 'RELEASED', released_at = ?, claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ? RETURNING id",
        )
        .get(timestamp, timestamp, actionId, intentId, claimToken);
      if (changed === null) return false;
      this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ? WHERE id = ? AND state = 'ACTIVE'",
        )
        .run(timestamp, timestamp, intentId);
      return true;
    });
  }

  markPublicationPostAmbiguousV2(
    intentId: string,
    actionId: string,
    target: PublicationTarget,
    detail?: JsonValue,
  ): boolean {
    const timestamp = now();
    const replacement =
      detail === undefined
        ? null
        : canonicalizeJson(
            detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : { detail },
          );
    return (
      this.database.sqlite
        .query<{ id: string }, (string | null)[]>(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, detail_json = COALESCE(${actionDetailRetainingProjectedRequestEpochAtFenceSql}, detail_json), updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'POST_FENCED' AND publication_target = ? RETURNING id`,
        )
        .get(replacement, timestamp, actionId, intentId, target) !== null
    );
  }

  /** Completes only the exact sealed action; no job/global state is authority. */
  confirmPublicationPostV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly publicationTarget: PublicationTarget;
    readonly review: PublicationReviewResult;
  }): boolean {
    const timestamp = now();
    const confirmationDetail = canonicalizeJson({
      event: "post-confirmed",
      actionId: input.actionId,
      target: input.publicationTarget,
    });
    return this.database.transaction(() => {
      if (!this.publicationSourceProvenanceCurrentV1(input.intentId)) return false;
      const changed = this.database.sqlite
        .query<
          { id: string },
          string[]
        >(`UPDATE action_reservations SET state = 'CONFIRMED', confirmed_at = ?, updated_at = ?, detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql}
        WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND state = 'POST_FENCED' AND publication_target = ? AND publication_protocol = 'github_review_v1' RETURNING id`)
        .get(
          timestamp,
          timestamp,
          confirmationDetail,
          input.actionId,
          input.intentId,
          input.identityDigest,
          input.publicationTarget,
        );
      if (changed === null) return false;
      const intentChanged = this.database.sqlite
        .query<{ id: string }, string[]>(
          "UPDATE review_publication_intents SET state = 'CONFIRMED', confirmed_at = ?, updated_at = ? WHERE id = ? AND identity_digest = ? AND state = 'ACTIVE' RETURNING id",
        )
        .get(timestamp, timestamp, input.intentId, input.identityDigest);
      if (intentChanged === null) return false;
      const proof = this.database.sqlite
        .query<
          {
            owner_job_id: string | null;
            owner_claim_token: string | null;
            owner_job_epoch: string | null;
            verdict: "APPROVED" | "CHANGES_REQUESTED";
            head_sha: string;
            request_epoch: string | null;
            repository_id: string;
            pull_request_number: number;
            channel: string;
            publisher_user_id: string | null;
            publisher_host: string | null;
          },
          [string, string]
        >(`SELECT action.owner_job_id, action.owner_claim_token, action.owner_job_epoch, publication.verdict, publication.head_sha, publication.request_epoch, publication.repository_id, publication.pull_request_number, publication.channel, publication.publisher_user_id, publication.publisher_host
        FROM action_reservations action JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
        WHERE action.id = ? AND publication.id = ? AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
          AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key`)
        .get(input.actionId, input.intentId);
      if (proof == null) throw new Error("confirmed publication lost its exact owner proof");
      const review = verifiedPublicationReview(input.review, proof.head_sha, input.publicationTarget, proof.verdict);
      const confirmedDetail = canonicalizeJson({
        event: "post-confirmed",
        actionId: input.actionId,
        target: input.publicationTarget,
        ...review,
      });
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql} WHERE id = ?`,
        )
        .run(confirmedDetail, input.actionId);
      if (proof.owner_job_id === null || proof.owner_job_epoch === null || proof.owner_claim_token === null) {
        if (
          proof.owner_job_id !== null ||
          proof.owner_job_epoch !== null ||
          proof.owner_claim_token !== null ||
          proof.channel === "review"
        )
          throw new Error("confirmed publication has a partial owner tuple");
        return true;
      }
      const detail = canonicalizeJson({
        phase: "publication",
        code: "publication_confirmed",
        actionId: input.actionId,
        intentId: input.intentId,
        ...review,
      });
      const jobCompleted = this.database.sqlite
        .query<
          { id: string },
          (string | null)[]
        >(`UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'completed_publication', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?) RETURNING id`)
        .get(timestamp, proof.owner_job_id, proof.owner_job_epoch, proof.owner_claim_token);
      if (jobCompleted === null) throw new Error("confirmed publication did not complete its exact owner job");
      const runCompleted = this.database.sqlite
        .query(`UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, verdict = ?, detail_json = ?, error = NULL,
        outcome_kind = 'completed_publication', outcome_code = 'publication_confirmed', phase = 'publication'
        WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')`)
        .run(
          timestamp,
          proof.verdict,
          detail,
          proof.owner_claim_token,
          proof.owner_job_id,
          proof.owner_job_epoch,
        ).changes;
      if (runCompleted !== 1) throw new Error("confirmed publication did not complete its exact owner run");
      if (proof.channel === "review") {
        this.recordCompletedReviewSnapshot({
          repositoryId: proof.repository_id,
          pullRequestNumber: proof.pull_request_number,
          headSha: proof.head_sha,
          ...(proof.request_epoch === null ? {} : { requestEpoch: proof.request_epoch }),
          answeredHeadSha: proof.head_sha,
          status: "RESOLVED",
          reviewState: review.reviewState,
          verifiedCommentReview: review.reviewState === "COMMENTED",
          ...(proof.publisher_user_id === null || proof.publisher_host === null
            ? {}
            : {
                publisherUserId: proof.publisher_user_id,
                githubHost: proof.publisher_host,
              }),
          submittedAt: review.submittedAt,
        });
        this.settleRequestProjectionAnsweredAtFence(input.actionId, input.intentId, timestamp);
      }
      this.settleRecoveredLocalPublicationRequeues();
      return true;
    });
  }

  listLegacyPublicationPublisherAttestationCandidatesV2(
    limit = 100,
    afterActionId?: string,
  ): readonly LegacyPublicationPublisherAttestationCandidateV2[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new TypeError("legacy publisher inspection limit must be an integer from 1 to 200");
    return this.database.sqlite
      .query<LegacyPublicationPublisherAttestationCandidateV2, [string | null, string | null, number]>(`SELECT
      i.id AS intentId, a.id AS actionId, i.repository_id AS repositoryId,
      i.pull_request_number AS pullRequestNumber, i.head_sha AS headSha, i.verdict,
      i.identity_digest AS identityDigest, i.action_key AS actionKey, i.body_digest AS bodyDigest,
      i.marker, a.publication_target AS publicationTarget, a.publication_protocol AS publicationProtocol,
      a.post_fenced_at AS postFencedAt, r.github_host AS repositoryHost,
      COALESCE(i.publisher_login, p.publisher_login, b.publisher_login) AS publisherLogin,
      COALESCE(i.publisher_host, p.publisher_host, b.publisher_host) AS publisherHost, a.state AS actionState,
      p.request_receipt_id AS legacyReceiptId, b.receipt_id AS prePostReceiptId,
      v.request_receipt_id AS publisherAttestationReceiptId
      FROM review_publication_intents i
      JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
        AND a.action_key = i.action_key AND a.repository_id = i.repository_id
        AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
      JOIN repositories r ON r.id = i.repository_id
      LEFT JOIN legacy_publication_publishers_v1 p ON p.intent_id = i.id OR p.action_id = a.id
      LEFT JOIN publication_pre_post_publishers_v1 b ON b.intent_id = i.id OR b.action_id = a.id
      LEFT JOIN legacy_publication_publishers_v2 v ON v.intent_id = i.id AND v.action_id = a.id
      WHERE i.identity_version = 2 AND i.publisher_user_id IS NULL AND i.state = 'ACTIVE'
        AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
        AND r.provider = 'github' AND r.github_host IS NOT NULL
        AND a.post_fenced_at IS NOT NULL AND a.publication_target IN ('formal_review','pr_comment')
        AND a.publication_protocol = 'github_review_v1'
        AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND (? IS NULL OR a.id > ? COLLATE BINARY)
      ORDER BY a.id COLLATE BINARY LIMIT ?`)
      .all(afterActionId ?? null, afterActionId ?? null, limit);
  }

  /** A v2 receipt maps retained evidence to an account ID; it never changes the fence. */
  attestLegacyPublicationPublisherV2(
    input: LegacyPublicationPublisherAttestationRequestV2,
  ): LegacyPublicationPublisherAttestationV2 {
    assertPublisherIdHost(input.publisherUserId, input.publisherHost);
    const bounded = (value: unknown, limit: number): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.trim() === value &&
      Buffer.byteLength(value) <= limit &&
      !/[\u0000-\u001f\u007f]/.test(value);
    if (
      !bounded(input.intentId, 256) ||
      !bounded(input.actionId, 256) ||
      !bounded(input.actionKey, 256) ||
      !/^[0-9a-f]{64}$/.test(input.identityDigest) ||
      !/^[0-9a-f]{64}$/.test(input.bodyDigest) ||
      !bounded(input.marker, 256) ||
      !bounded(input.postFencedAt, 256) ||
      !Number.isFinite(Date.parse(input.postFencedAt)) ||
      !bounded(input.requestReceiptId, 256) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(input.requestReceiptId) ||
      !bounded(input.publisherLogin, 256) ||
      !isGitHubPublicationLogin(input.publisherLogin) ||
      !bounded(input.operator, 256) ||
      !bounded(input.reason, 2_000) ||
      !bounded(input.evidenceReference, 2_000) ||
      (input.legacyReceiptId != null && !bounded(input.legacyReceiptId, 256)) ||
      (input.prePostReceiptId != null && !bounded(input.prePostReceiptId, 256)) ||
      input.publicationProtocol !== "github_review_v1" ||
      (input.publicationTarget !== "formal_review" && input.publicationTarget !== "pr_comment")
    )
      throw new TypeError("Publisher ID attestation requires exact fence and bounded audit evidence");
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<any, [string, string]>(`SELECT i.*,
        a.state AS action_state, a.publication_target, a.publication_protocol, a.post_fenced_at,
        a.confirmed_at AS action_confirmed_at, a.absent_at AS action_absent_at, a.released_at AS action_released_at,
        r.github_host, r.provider FROM review_publication_intents i
        JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
          AND a.action_key = i.action_key AND a.repository_id = i.repository_id
          AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        JOIN repositories r ON r.id = i.repository_id WHERE i.id = ? AND a.id = ?`)
        .get(input.intentId, input.actionId);
      if (
        !row ||
        row.publisher_user_id !== null ||
        row.identity_digest !== input.identityDigest ||
        row.action_key !== input.actionKey ||
        row.body_digest !== input.bodyDigest ||
        row.marker !== input.marker ||
        row.publication_target !== input.publicationTarget ||
        row.publication_protocol !== input.publicationProtocol ||
        row.post_fenced_at !== input.postFencedAt ||
        row.github_host !== input.publisherHost ||
        row.provider !== "github" ||
        (row.publisher_host !== null && row.publisher_host !== input.publisherHost) ||
        (row.publisher_login !== null && row.publisher_login !== input.publisherLogin) ||
        row.state !== "ACTIVE" ||
        !["POST_FENCED", "AMBIGUOUS", "RECONCILING"].includes(row.action_state) ||
        row.confirmed_at !== null ||
        row.absent_at !== null ||
        row.released_at !== null ||
        row.action_confirmed_at !== null ||
        row.action_absent_at !== null ||
        row.action_released_at !== null
      )
        throw new Error("Publisher ID attestation requires an exact unresolved fenced publication");
      const identity: PublicationIntentV2Identity = {
        channel: row.channel,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        baseSha: row.base_sha,
        verdict: row.verdict,
        evidenceEpoch: row.evidence_epoch,
        reviewConfigId: row.review_config_id,
        policyDigest: row.policy_digest,
        observedDescriptionDigest: row.observed_description_digest,
        projectionDigest: row.projection_digest,
        descriptionSnapshotKey: row.description_snapshot_key,
      };
      assertPublicationPayloadV2(identity, row.action_key, row.marker, row.body, row.body_digest);
      if (publicationIdentityDigestV2(identity) !== input.identityDigest)
        throw new Error("Publisher ID attestation identity digest mismatch");
      const fields = {
        request_receipt_id: input.requestReceiptId,
        intent_id: input.intentId,
        action_id: input.actionId,
        repository_id: row.repository_id,
        identity_digest: input.identityDigest,
        action_key: input.actionKey,
        body_digest: input.bodyDigest,
        marker: input.marker,
        publication_target: input.publicationTarget,
        publication_protocol: input.publicationProtocol,
        post_fenced_at: input.postFencedAt,
        publisher_user_id: input.publisherUserId,
        publisher_host: input.publisherHost,
        publisher_login: input.publisherLogin,
        legacy_receipt_id: input.legacyReceiptId ?? null,
        pre_post_receipt_id: input.prePostReceiptId ?? null,
        operator: input.operator,
        reason: input.reason,
        evidence_reference: input.evidenceReference,
      };
      for (const [table, receiptColumn, expected] of [
        ["legacy_publication_publishers_v1", "request_receipt_id", input.legacyReceiptId ?? null],
        ["publication_pre_post_publishers_v1", "receipt_id", input.prePostReceiptId ?? null],
      ] as const) {
        const evidence = this.database.sqlite
          .query<any, [string, string]>(`SELECT * FROM ${table} WHERE intent_id = ? OR action_id = ?`)
          .all(input.intentId, input.actionId);
        if (
          evidence.length !== (expected === null ? 0 : 1) ||
          evidence.some(
            (receipt) =>
              receipt[receiptColumn] !== expected ||
              [
                "intent_id",
                "action_id",
                "repository_id",
                "identity_digest",
                "action_key",
                "body_digest",
                "marker",
                "publisher_login",
                "publisher_host",
              ].some((key) => receipt[key] !== fields[key as keyof typeof fields]) ||
              (table === "legacy_publication_publishers_v1" &&
                (receipt.publication_target !== input.publicationTarget ||
                  receipt.publication_protocol !== input.publicationProtocol)),
          )
        )
          throw new Error("Publisher ID attestation conflicts with retained v1 evidence");
      }
      const previous = this.database.sqlite
        .query<any, [string, string, string]>(
          "SELECT * FROM legacy_publication_publishers_v2 WHERE request_receipt_id = ? OR intent_id = ? OR action_id = ?",
        )
        .all(input.requestReceiptId, input.intentId, input.actionId);
      if (previous.length > 0) {
        if (previous.length !== 1 || Object.entries(fields).some(([key, value]) => previous[0][key] !== value))
          throw new Error("Publisher ID attestation conflicts with prior provenance");
        return { ...input, repositoryId: row.repository_id, createdAt: previous[0].created_at };
      }
      const createdAt = now();
      this.database.sqlite
        .query(`INSERT INTO legacy_publication_publishers_v2
        (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
          marker, publication_target, publication_protocol, post_fenced_at, publisher_user_id, publisher_host, publisher_login,
          legacy_receipt_id, pre_post_receipt_id, operator, reason, evidence_reference, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...Object.values(fields), createdAt);
      return { ...input, repositoryId: row.repository_id, createdAt };
    });
  }

  claimPublicationReconciliationWork(limit: number): readonly PublicationReconciliationWorkItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("reconciliation limit must be positive");
    const reconciliationQuiescentAt = new Date(Date.now() - 900_000).toISOString();
    return this.database.transaction(() =>
      this.database.sqlite
        .query<
          any,
          [string, string, number]
        >(`SELECT a.id AS action_id, a.publication_intent_id AS intent_id, a.identity_digest, a.publication_target, a.publication_protocol, a.owner_job_id, a.owner_job_epoch,
      i.channel, i.repository_id, i.pull_request_number, i.head_sha, i.base_sha, i.verdict, i.action_key, i.marker, i.body, i.body_digest, i.evidence_epoch, i.request_epoch, i.ci_fingerprint, i.review_config_id, i.policy_digest, i.description_snapshot_key, i.observed_description_digest, i.projection_digest,
      CASE WHEN i.publisher_login IS NULL AND i.publisher_host IS NULL THEN COALESCE(v.publisher_login, p.publisher_login, b.publisher_login) ELSE i.publisher_login END AS publisher_login,
      CASE WHEN i.publisher_login IS NULL AND i.publisher_host IS NULL THEN COALESCE(v.publisher_host, p.publisher_host, b.publisher_host) ELSE i.publisher_host END AS publisher_host,
      CASE WHEN i.publisher_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM repositories r
        WHERE r.id = i.repository_id AND r.provider = 'github' AND r.github_host = COALESCE(i.publisher_host, b.publisher_host))
        AND a.post_fenced_at IS NOT NULL AND a.publication_protocol = 'github_review_v1'
        AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        AND i.state = 'ACTIVE' AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v2 x WHERE x.intent_id = i.id OR x.action_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.intent_id <> i.id OR x.action_id <> a.id OR x.repository_id <> i.repository_id
            OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key OR x.body_digest <> i.body_digest
            OR x.marker <> i.marker OR x.publication_target <> a.publication_target OR x.publication_protocol <> a.publication_protocol
            OR x.publisher_host IS NOT COALESCE(i.publisher_host, b.publisher_host)
            OR x.publisher_login IS NOT COALESCE(i.publisher_login, b.publisher_login)))
        AND NOT EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.intent_id <> i.id OR x.action_id <> a.id OR x.repository_id <> i.repository_id
            OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key OR x.body_digest <> i.body_digest
            OR x.marker <> i.marker OR x.publisher_host IS NOT COALESCE(i.publisher_host, b.publisher_host)
            OR x.publisher_login IS NOT COALESCE(i.publisher_login, b.publisher_login)))
        THEN i.publisher_user_id ELSE v.publisher_user_id END AS publisher_user_id,
      COALESCE(v.request_receipt_id, p.request_receipt_id) AS publisher_attestation_receipt_id,
      i.source_snapshot_digest, i.accepted_synthesis_digest
      FROM action_reservations a JOIN review_publication_intents i ON i.id = a.publication_intent_id AND i.identity_digest = a.identity_digest AND i.action_key = a.action_key
      LEFT JOIN legacy_publication_publishers_v2 v ON i.publisher_user_id IS NULL
        AND v.intent_id = i.id AND v.action_id = a.id AND v.repository_id = i.repository_id
        AND v.identity_digest = i.identity_digest AND v.action_key = i.action_key
        AND v.body_digest = i.body_digest AND v.marker = i.marker
        AND v.publication_target = a.publication_target AND v.publication_protocol = a.publication_protocol
        AND v.post_fenced_at = a.post_fenced_at
        AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        AND i.state = 'ACTIVE' AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND (i.publisher_host IS NULL OR i.publisher_host = v.publisher_host)
        AND (i.publisher_login IS NULL OR i.publisher_login = v.publisher_login)
        AND EXISTS (SELECT 1 FROM repositories r WHERE r.id = i.repository_id AND r.provider = 'github' AND r.github_host = v.publisher_host)
        AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.request_receipt_id IS NOT v.legacy_receipt_id OR x.intent_id <> i.id OR x.action_id <> a.id
            OR x.repository_id <> i.repository_id OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key
            OR x.body_digest <> i.body_digest OR x.marker <> i.marker OR x.publication_target <> a.publication_target
            OR x.publication_protocol <> a.publication_protocol OR x.publisher_host <> v.publisher_host OR x.publisher_login <> v.publisher_login))
        AND (v.legacy_receipt_id IS NULL OR EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 x
          WHERE x.request_receipt_id = v.legacy_receipt_id AND x.intent_id = i.id AND x.action_id = a.id))
        AND NOT EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.receipt_id IS NOT v.pre_post_receipt_id OR x.intent_id <> i.id OR x.action_id <> a.id
            OR x.repository_id <> i.repository_id OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key
            OR x.body_digest <> i.body_digest OR x.marker <> i.marker OR x.publisher_host <> v.publisher_host OR x.publisher_login <> v.publisher_login))
        AND (v.pre_post_receipt_id IS NULL OR EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 x
          WHERE x.receipt_id = v.pre_post_receipt_id AND x.intent_id = i.id AND x.action_id = a.id))
      LEFT JOIN legacy_publication_publishers_v1 p ON i.publisher_login IS NULL AND i.publisher_host IS NULL
        AND p.intent_id = i.id AND p.action_id = a.id AND p.identity_digest = i.identity_digest
        AND p.repository_id = i.repository_id AND p.action_key = i.action_key AND p.body_digest = i.body_digest
        AND p.marker = i.marker AND p.publication_target = a.publication_target AND p.publication_protocol = a.publication_protocol
      LEFT JOIN publication_pre_post_publishers_v1 b ON i.publisher_login IS NULL AND i.publisher_host IS NULL
        AND b.intent_id = i.id AND b.action_id = a.id AND b.repository_id = i.repository_id
        AND b.identity_digest = i.identity_digest AND b.action_key = i.action_key
        AND b.body_digest = i.body_digest AND b.marker = i.marker
        AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        AND a.publication_protocol = 'github_review_v1' AND a.post_fenced_at IS NOT NULL
        AND a.publication_target IN ('formal_review','pr_comment')
        AND b.reason = 'runtime_pre_post_binding' AND b.evidence = 'authenticated_publisher_exact_unfenced_intent'
        AND EXISTS (SELECT 1 FROM repositories r WHERE r.id = b.repository_id
          AND r.provider = 'github' AND r.github_host = b.publisher_host)
      WHERE ((a.state = 'AMBIGUOUS' AND (json_extract(a.detail_json, '$.absenceObservedAt') IS NULL OR a.updated_at <= ?)) OR (a.state = 'RECONCILING' AND a.reconciliation_lease_expires_at <= ?))
        AND a.publication_target IS NOT NULL ORDER BY a.updated_at, a.id LIMIT ?`)
        .all(reconciliationQuiescentAt, now(), Math.min(limit, 500))
        .flatMap((row: any) => {
          const token = randomUUID();
          const timestamp = now();
          const claimed =
            this.database.sqlite
              .query<{ id: string }, string[]>(
                "UPDATE action_reservations SET state = 'RECONCILING', reconciliation_token = ?, reconciliation_lease_expires_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND (state = 'AMBIGUOUS' OR (state = 'RECONCILING' AND reconciliation_lease_expires_at <= ?)) RETURNING id",
              )
              .get(
                token,
                leaseExpiry(DEFAULT_LEASE_MS),
                timestamp,
                row.action_id,
                row.intent_id,
                row.identity_digest,
                row.publication_target,
                timestamp,
              ) !== null;
          if (!claimed) return [];
          return [
            {
              reconciliationToken: token,
              actionId: row.action_id,
              intentId: row.intent_id,
              actionState: "RECONCILING",
              publicationTarget: row.publication_target,
              ...(row.publication_protocol === "github_review_v1"
                ? { publicationProtocol: "github_review_v1" as const }
                : {}),
              identityDigest: row.identity_digest,
              channel: row.channel,
              repositoryId: row.repository_id,
              pullRequestNumber: row.pull_request_number,
              headSha: row.head_sha,
              baseSha: row.base_sha,
              verdict: row.verdict,
              actionKey: row.action_key,
              marker: row.marker,
              body: row.body,
              bodyDigest: row.body_digest,
              evidenceEpoch: row.evidence_epoch,
              reviewConfigId: row.review_config_id,
              policyDigest: row.policy_digest,
              descriptionSnapshotKey: row.description_snapshot_key,
              observedDescriptionDigest: row.observed_description_digest,
              projectionDigest: row.projection_digest,
              ...(row.publisher_login === null ? {} : { publisherLogin: row.publisher_login }),
              ...(row.publisher_host === null ? {} : { publisherHost: row.publisher_host }),
              ...(row.publisher_user_id === null ? {} : { publisherUserId: row.publisher_user_id }),
              ...(row.publisher_attestation_receipt_id === null
                ? {}
                : {
                    publisherAttestationReceiptId: row.publisher_attestation_receipt_id,
                  }),
              ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
              ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
              ...(row.owner_job_id === null ? {} : { ownerJobId: row.owner_job_id }),
              ...(row.owner_job_epoch === null ? {} : { ownerJobEpoch: row.owner_job_epoch }),
              ...(row.source_snapshot_digest === null ? {} : { sourceSnapshotDigest: row.source_snapshot_digest }),
              ...(row.accepted_synthesis_digest === null
                ? {}
                : { acceptedSynthesisDigest: row.accepted_synthesis_digest }),
            } as PublicationReconciliationWorkItem,
          ];
        }),
    );
  }

  applyPublicationReconciliationObservation(
    input: Pick<
      PublicationReconciliationWorkItem,
      "reconciliationToken" | "actionId" | "intentId" | "identityDigest" | "publicationTarget"
    > & { readonly observation: PublicationReconciliationObservation; readonly review?: PublicationReviewResult },
  ): "confirmed" | "absent" | "inconclusive" | "conflict" {
    return this.database.transaction(() => {
      if (input.observation !== "INCONCLUSIVE") {
        const protocol = this.database.sqlite
          .query<{ publication_protocol: string | null }, [string, string, string, string, string]>(
            "SELECT publication_protocol FROM action_reservations WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ?",
          )
          .get(
            input.actionId,
            input.intentId,
            input.identityDigest,
            input.publicationTarget,
            input.reconciliationToken,
          );
        if (protocol?.publication_protocol !== "github_review_v1") return "conflict";
      }
      if (!this.publicationSourceProvenanceCurrentV1(input.intentId)) return "conflict";
      const timestamp = now();
      if (input.observation === "NOT_OBSERVED") {
        const current = this.database.sqlite
          .query<{ detail_json: string | null }, [string, string, string]>(
            "SELECT detail_json FROM action_reservations WHERE id = ? AND publication_intent_id = ? AND reconciliation_token = ? AND state = 'RECONCILING'",
          )
          .get(input.actionId, input.intentId, input.reconciliationToken);
        if (current == null) return "conflict";
        const detail = parseStoredJson(current.detail_json);
        if (
          detail === undefined ||
          Array.isArray(detail) ||
          detail === null ||
          typeof detail !== "object" ||
          !("absenceObservedAt" in detail)
        ) {
          const absenceDetail = canonicalizeJson({
            phase: "reconciliation",
            code: "publication_absence_unconfirmed",
            absenceObservedAt: timestamp,
          });
          const deferred = this.database.sqlite
            .query<{ id: string }, string[]>(
              `UPDATE action_reservations SET state = 'AMBIGUOUS', reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql}, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ? RETURNING id`,
            )
            .get(
              absenceDetail,
              timestamp,
              input.actionId,
              input.intentId,
              input.identityDigest,
              input.publicationTarget,
              input.reconciliationToken,
            );
          return deferred !== null ? "inconclusive" : "conflict";
        }
      }
      const state =
        input.observation === "MATCH" ? "CONFIRMED" : input.observation === "NOT_OBSERVED" ? "ABSENT" : "AMBIGUOUS";
      const result = this.database.sqlite
        .query<
          { id: string },
          string[]
        >(`UPDATE action_reservations SET state = ?, reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE confirmed_at END, absent_at = CASE WHEN ? = 'ABSENT' THEN ? ELSE absent_at END, updated_at = ?
        WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ? RETURNING id`)
        .get(
          state,
          state,
          timestamp,
          state,
          timestamp,
          timestamp,
          input.actionId,
          input.intentId,
          input.identityDigest,
          input.publicationTarget,
          input.reconciliationToken,
        );
      if (result === null) return "conflict";
      if (state === "ABSENT")
        this.settlePublicationAbsentV2(
          input.actionId,
          input.intentId,
          input.identityDigest,
          input.publicationTarget,
          timestamp,
        );
      if (state === "CONFIRMED") {
        const authority = this.database.sqlite
          .query<
            {
              owner_job_id: string | null;
              owner_job_epoch: string | null;
              owner_claim_token: string | null;
              channel: string;
              head_sha: string;
              request_epoch: string | null;
              verdict: string;
              repository_id: string;
              pull_request_number: number;
              publisher_user_id: string | null;
              publisher_host: string | null;
            },
            [string, string, string, string]
          >(
            `SELECT actions.owner_job_id, actions.owner_job_epoch, actions.owner_claim_token, intents.channel, intents.head_sha, intents.request_epoch, intents.verdict, intents.repository_id, intents.pull_request_number, intents.publisher_user_id, intents.publisher_host
            FROM action_reservations AS actions
            JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
            WHERE actions.id = ? AND actions.publication_intent_id = ? AND actions.identity_digest = ? AND actions.publication_target = ?`,
          )
          .get(input.actionId, input.intentId, input.identityDigest, input.publicationTarget);
        if (!authority) throw new Error("publication reconciliation action authority disappeared");
        const review = verifiedPublicationReview(
          input.review,
          authority.head_sha,
          input.publicationTarget,
          authority.verdict,
        );
        if (review) {
          const reconciledDetail = canonicalizeJson({
            phase: "publication",
            code: "publication_reconciled",
            ...review,
          });
          this.database.sqlite
            .query(
              `UPDATE action_reservations SET detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql} WHERE id = ?`,
            )
            .run(reconciledDetail, input.actionId);
        }
        if (
          authority.channel === "review" &&
          (authority.owner_job_id === null ||
            authority.owner_job_epoch === null ||
            authority.owner_claim_token === null)
        )
          throw new Error("native publication reconciliation lacks exact owner authority");
        const intent = this.database.sqlite
          .query<{ id: string }, string[]>(
            "UPDATE review_publication_intents SET state = 'CONFIRMED', confirmed_at = ?, updated_at = ? WHERE id = ? AND identity_digest = ? AND state = 'ACTIVE' RETURNING id",
          )
          .get(timestamp, timestamp, input.intentId, input.identityDigest);
        if (intent === null) throw new Error("publication reconciliation intent conflict");
        if (authority.channel === "review" && authority.owner_job_id !== null && authority.owner_job_epoch !== null) {
          if (authority.owner_claim_token === null)
            throw new Error("native publication reconciliation owner run is absent");
          // The sealed run remains authoritative after re-admission replaces the
          // mutable job epoch. Settle that run without touching its successor.
          this.database.sqlite
            .query(
              "UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'completed_publication', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?)",
            )
            .run(timestamp, authority.owner_job_id, authority.owner_job_epoch, authority.owner_claim_token).changes;
          const run = this.database.sqlite
            .query(
              "UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, error = NULL, detail_json = ?, verdict = ?, outcome_kind = 'completed_publication', outcome_code = 'publication_reconciled', phase = 'publication' WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')",
            )
            .run(
              timestamp,
              canonicalizeJson({ phase: "publication", code: "publication_reconciled", ...review }),
              authority.verdict,
              authority.owner_claim_token,
              authority.owner_job_id,
              authority.owner_job_epoch,
            ).changes;
          if (run !== 1) throw new Error("publication reconciliation did not complete its exact owner tuple");
        }
        if (review && authority.channel === "review") {
          this.recordCompletedReviewSnapshot({
            repositoryId: authority.repository_id,
            pullRequestNumber: authority.pull_request_number,
            headSha: authority.head_sha,
            ...(authority.request_epoch === null ? {} : { requestEpoch: authority.request_epoch }),
            answeredHeadSha: authority.head_sha,
            status: "RESOLVED",
            reviewState: review.reviewState,
            verifiedCommentReview: review.reviewState === "COMMENTED",
            ...(authority.publisher_user_id === null || authority.publisher_host === null
              ? {}
              : {
                  publisherUserId: authority.publisher_user_id,
                  githubHost: authority.publisher_host,
                }),
            submittedAt: review.submittedAt,
          });
          this.settleRequestProjectionAnsweredAtFence(input.actionId, input.intentId, timestamp);
        }
        this.settleRecoveredLocalPublicationRequeues();
      }
      return input.observation === "MATCH"
        ? "confirmed"
        : input.observation === "NOT_OBSERVED"
          ? "absent"
          : "inconclusive";
    });
  }

  enqueueOutbox(topic: string, payload: JsonValue, availableAt = now()): string {
    const id = randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, ?, ?, 'PENDING', ?, ?)",
      )
      .run(id, topic, canonicalizeJson(payload), availableAt, now());
    return id;
  }
  claimNextOutboxMessage(leaseMs = DEFAULT_LEASE_MS): OutboxMessage | null {
    return this.database.transaction(() => {
      const message = this.database.sqlite
        .query<{ id: string; topic: string; payload_json: string; attempts: number }, [string]>(
          "SELECT id, topic, payload_json, attempts FROM outbox WHERE state = 'PENDING' AND available_at <= ? ORDER BY available_at, id LIMIT 1",
        )
        .get(now());
      if (!message) return null;
      const timestamp = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite
        .query(
          "UPDATE outbox SET state = 'DISPATCHING', attempts = attempts + 1, heartbeat_at = ?, lease_expires_at = ?, claim_token = ? WHERE id = ? AND state = 'PENDING'",
        )
        .run(timestamp, leaseExpiry(leaseMs), claimToken, message.id);
      if (result.changes !== 1) return null;
      return {
        id: message.id,
        topic: message.topic,
        payloadJson: message.payload_json,
        attempts: message.attempts + 1,
        claimToken,
      };
    });
  }
  heartbeatOutboxMessage(id: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(timestamp, leaseExpiry(leaseMs), id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be heartbeated`);
  }

  markOutboxSent(id: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET state = 'SENT', sent_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(timestamp, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to SENT`);
  }
  hasOutboxTransportDelivery(outboxId: string, transportName: string): boolean {
    return (
      this.database.sqlite
        .query<{ sent_at: string }, [string, string]>(
          "SELECT sent_at FROM outbox_deliveries WHERE outbox_id = ? AND transport_name = ?",
        )
        .get(outboxId, transportName) != null
    );
  }
  markOutboxTransportSent(outboxId: string, transportName: string): void {
    this.database.sqlite
      .query(
        "INSERT INTO outbox_deliveries (outbox_id, transport_name, sent_at) VALUES (?, ?, ?) ON CONFLICT(outbox_id, transport_name) DO NOTHING",
      )
      .run(outboxId, transportName, now());
  }
  failOutboxMessage(id: string, claimToken: string, error: string): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET state = 'FAILED', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(error, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to FAILED`);
  }

  retryOutboxMessage(id: string, claimToken: string, error: string, availableAt: string): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET state = 'PENDING', last_error = ?, available_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(error, availableAt, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be retried`);
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }

  /** Reclaims only expired or legacy claims while workers remain active. */
  reconcileExpiredLeases(at = now()): StartupReconciliation {
    const postFenceQuiescentAt = new Date(Date.parse(at) - 900_000).toISOString();
    return this.database.transaction(() => {
      const leaseCondition = "lease_expires_at IS NULL OR lease_expires_at <= ?";
      const leaseParameters = [at];
      const webhookLeaseCondition = "claim_expires_at IS NULL OR claim_expires_at <= ?";
      const webhookLeaseParameters = [at];
      const jobError = "Worker lease expired during recovery";
      this.database.sqlite
        .query(
          `UPDATE review_runs SET
             state = CASE (SELECT job.state FROM review_jobs job WHERE job.id = review_runs.job_id)
               WHEN 'COMPLETED' THEN 'COMPLETED' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'FAILED' END,
             finished_at = COALESCE(finished_at, (SELECT job.finished_at FROM review_jobs job WHERE job.id = review_runs.job_id), ?),
             error = COALESCE(error, (SELECT job.error FROM review_jobs job WHERE job.id = review_runs.job_id), 'orphan_run_terminalized'),
             outcome_kind = COALESCE(outcome_kind, CASE (SELECT job.state FROM review_jobs job WHERE job.id = review_runs.job_id)
               WHEN 'COMPLETED' THEN 'completed_publication' WHEN 'CANCELLED' THEN 'claim_cancelled' ELSE 'retryable_lane_runtime_failure' END),
             outcome_code = COALESCE(outcome_code, (SELECT job.completion_code FROM review_jobs job WHERE job.id = review_runs.job_id), 'orphan_run_terminalized'),
             phase = COALESCE(phase, 'reconciliation')
           WHERE state = 'RUNNING' AND EXISTS (
             SELECT 1 FROM review_jobs job WHERE job.id = review_runs.job_id AND job.state IN ('COMPLETED','FAILED','CANCELLED')
           )`,
        )
        .run(at);
      // Retire superseded expired owners before terminalizing abandoned work.
      const superseded = this.database.sqlite
        .query<{ id: string }, [string]>(`SELECT stale.id
        FROM review_jobs AS stale
        WHERE stale.state = 'RUNNING' AND NOT EXISTS (
          SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=stale.id AND pending.state='checking'
        ) AND NOT EXISTS (
          SELECT 1 FROM action_reservations AS actions WHERE actions.owner_job_id = stale.id
            AND actions.owner_job_epoch = stale.evidence_epoch
            AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
        ) AND (${leaseCondition})
          AND EXISTS (
            SELECT 1 FROM review_jobs AS newer
            WHERE newer.repository_id = stale.repository_id
              AND newer.pull_request_number = stale.pull_request_number
              AND newer.state IN ('QUEUED', 'RUNNING')
              AND newer.rowid > stale.rowid
          )`)
        .all(...(leaseParameters as [string]));
      for (const job of superseded) this.cancelLiveReviewJob(job.id, "superseded_live_job", "head_changed");
      // Not notified: the fenced POST may still turn out published. Reconciliation
      // notifies once if it settles the POST absent.
      this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = ?, completion_code = 'publication_reconciliation' WHERE state = 'RUNNING' AND EXISTS (
        SELECT 1 FROM action_reservations AS actions WHERE actions.owner_job_id = review_jobs.id
          AND actions.owner_job_epoch = review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
      ) AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=review_jobs.id AND pending.state='checking') AND (${leaseCondition})`)
        .run(at, "publication_reconciliation", ...leaseParameters);
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, outcome_kind = 'publication_reconciliation', outcome_code = 'publication_reconciliation', phase = 'reconciliation' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state = 'FAILED' AND completion_code = 'publication_reconciliation')",
        )
        .run(at, "publication_reconciliation");
      // Accepted/sealed analysis survives controller loss in the same epoch.
      // Remote pre-publication loss may fail over, but unknown physical compute
      // keeps its reservation until journal/native drain evidence proves exit.
      const recoverable = this.database.sqlite
        .query<
          {
            id: string;
            claim_token: string;
            environment_id: string | null;
            reservation_state: string | null;
            descriptor_digest: string | null;
            undispatched: number | null;
            configuration_revision: number | null;
            configuration_json: string | null;
            agent_incarnation: string | null;
          },
          [string]
        >(`SELECT j.id,j.claim_token,r.environment_id,r.state AS reservation_state,r.configuration_revision,r.configuration_json,r.agent_incarnation,
          r.descriptor_digest, (${undispatchedRemoteReservationSql("r")}) AS undispatched
        FROM review_jobs j LEFT JOIN compute_environment_reservations r ON r.claim_token=j.claim_token AND r.job_id=j.id
        WHERE j.state='RUNNING' AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=?)
          AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=j.id AND pending.state='checking')
          AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
            AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))`)
        .all(at);
      let resumedReviewJobs = 0;
      for (const job of recoverable) {
        const sealed = this.hasRecoverableSealedReview(job.id);
        if (!sealed && this.retireExcludedResult(job.id, job.claim_token, false)) {
          resumedReviewJobs += 1;
          continue;
        }
        if (!sealed && job.undispatched === 1 && this.finishRemotePreparationFailure(job.id, job.claim_token, at)) {
          resumedReviewJobs += 1;
          continue;
        }
        if (job.reservation_state === "RESERVED")
          this.computeEnvironments.releaseReservation(job.claim_token, "not_dispatched");
        else if (
          job.reservation_state &&
          job.reservation_state !== "RELEASED" &&
          job.reservation_state !== "UNRESOLVED"
        ) {
          this.database.sqlite
            .query(
              "UPDATE compute_environment_reservations SET state='UNRESOLVED',updated_at=? WHERE claim_token=? AND state<>'RELEASED'",
            )
            .run(at, job.claim_token);
        }
        const dispatchedRemote =
          job.environment_id !== null && job.environment_id !== "local" && job.descriptor_digest !== null;
        if (dispatchedRemote && !sealed) {
          const attempts = this.reviewEnvironmentFailureAttempts(job.id, job.claim_token, true);
          if (job.configuration_json && job.configuration_revision !== null && job.agent_incarnation) {
            this.computeEnvironments.withdrawObservation(
              job.environment_id!,
              JSON.parse(job.configuration_json) as ComputeEnvironmentConfiguration,
              {
                configurationRevision: job.configuration_revision,
                agentIncarnation: job.agent_incarnation,
                status: "offline",
                ready: false,
                compatible: true,
                reconciled: false,
                heartbeatAt: at,
                expiresAt: new Date(Date.parse(at) + 30_000).toISOString(),
                diagnostic: "Attempt supervisor heartbeat expired; reconcile before dispatch",
              },
              "owned-ready",
            );
          }
          if (attempts >= 3) {
            this.database.sqlite
              .query(`UPDATE review_runs SET state='FAILED',finished_at=?,error='compute_environment_fault',
              outcome_kind='retryable_lane_runtime_failure',outcome_code='compute_environment_fault',phase='reconciliation'
              WHERE id=? AND state='RUNNING'`)
              .run(at, job.claim_token);
            this.database.sqlite
              .query(`UPDATE review_jobs SET state='FAILED',finished_at=?,error='compute_environment_fault',
              completion_code='compute_environment_fault',retry_not_before=NULL,heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
              WHERE id=? AND state='RUNNING' AND claim_token=?`)
              .run(at, job.id, job.claim_token);
            this.notifyReviewFailed(job.id, "compute_environment_fault", at);
            resumedReviewJobs += 1;
            continue;
          }
        }
        if (!sealed && !dispatchedRemote) continue;
        const code = sealed ? "sealed_result_recovery" : "compute_environment_fault";
        if (sealed) {
          // An unfenced action lease cannot keep a dead review claim alive.
          // Transfer only same-epoch pre-POST custody; POST fences stay intact.
          this.database.sqlite
            .query(`UPDATE action_reservations SET state='DEFERRED',claim_token=NULL,
            heartbeat_at=NULL,lease_expires_at=NULL,updated_at=?
            WHERE owner_job_id=? AND owner_claim_token=? AND owner_job_epoch=(SELECT evidence_epoch FROM review_jobs WHERE id=?)
              AND state='RESERVED' AND publication_protocol IS NULL AND post_fenced_at IS NULL`)
            .run(at, job.id, job.claim_token, job.id);
          this.database.sqlite
            .query(`UPDATE review_publication_intents SET state='DEFERRED',updated_at=?
            WHERE state='ACTIVE' AND id IN (SELECT publication_intent_id FROM action_reservations
              WHERE owner_job_id=? AND owner_claim_token=? AND state='DEFERRED' AND post_fenced_at IS NULL)`)
            .run(at, job.id, job.claim_token);
        }
        this.database.sqlite
          .query(`UPDATE review_runs SET state='CANCELLED',finished_at=?,error=?,
          outcome_kind='retryable_lane_runtime_failure',outcome_code=?,phase='reconciliation'
          WHERE id=? AND state='RUNNING'`)
          .run(at, code, code, job.claim_token);
        this.database.sqlite
          .query(`UPDATE review_jobs SET state='QUEUED',started_at=NULL,finished_at=NULL,
          error=?,completion_code=?,retry_not_before=NULL,heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
          WHERE id=? AND state='RUNNING' AND claim_token=?`)
          .run(code, code, job.id, job.claim_token);
        resumedReviewJobs += 1;
      }
      this.releaseUndispatchedComputeReservations(at);
      this.database.sqlite
        .query(
          `UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'runtime_recovery', phase = 'controller' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state = 'RUNNING' AND (${leaseCondition}) AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=review_jobs.id AND pending.state='checking'))`,
        )
        .run(
          at,
          jobError,
          canonicalizeJson({ phase: "controller", code: "runtime_recovery", reason: jobError }),
          ...leaseParameters,
        );
      const abandoned = this.database.sqlite
        .query<{ id: string }, string[]>(
          `SELECT id FROM review_jobs WHERE state = 'RUNNING' AND (${leaseCondition}) AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=review_jobs.id AND pending.state='checking')`,
        )
        .all(...leaseParameters);
      const recoveredReviewJobs =
        this.database.sqlite
          .query<{ id: string }, string[]>(
            `UPDATE review_jobs SET state = 'FAILED', finished_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = 'runtime_recovery', completion_code = 'runtime_recovery' WHERE state = 'RUNNING' AND (${leaseCondition}) AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=review_jobs.id AND pending.state='checking') RETURNING id`,
          )
          .all(at, ...leaseParameters).length + resumedReviewJobs;
      for (const job of abandoned) this.notifyReviewFailed(job.id, "runtime_recovery", at);
      const outboxError = "Dispatcher lease expired during recovery";
      const recoveredOutboxMessages = this.database.sqlite
        .query(
          `UPDATE outbox SET state = 'PENDING', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE state = 'DISPATCHING' AND (${leaseCondition})`,
        )
        .run(outboxError, ...leaseParameters).changes;
      const recoveredWebhookDeliveries = this.database.sqlite
        .query(`UPDATE webhook_deliveries
        SET state = 'RECORDED', claimed_at = NULL, claim_expires_at = NULL, claim_token = NULL
        WHERE state = 'CLAIMED' AND (${webhookLeaseCondition})`)
        .run(...webhookLeaseParameters).changes;
      const reservationCondition = `state = 'RESERVED' AND (${leaseCondition})`;
      const deferredIntentIds = this.database.sqlite
        .query<{ publication_intent_id: string }, [string]>(
          `SELECT publication_intent_id FROM action_reservations WHERE ${reservationCondition}`,
        )
        .all(...(leaseParameters as [string]));
      const ambiguousActions = this.database.sqlite
        .query<{ id: string }, string[]>(
          `UPDATE action_reservations SET state = 'DEFERRED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, updated_at = ? WHERE ${reservationCondition} RETURNING id`,
        )
        .all(at, ...leaseParameters).length;
      for (const row of deferredIntentIds)
        this.database.sqlite
          .query(
            "UPDATE review_publication_intents SET state = 'DEFERRED', updated_at = ?, last_error = 'reservation_recovered' WHERE id = ? AND state = 'ACTIVE'",
          )
          .run(at, row.publication_intent_id);
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', updated_at = ? WHERE state = 'POST_FENCED' AND post_fenced_at <= ?`,
        )
        .run(at, postFenceQuiescentAt);
      const reconciliationCondition =
        "state = 'RECONCILING' AND (reconciliation_lease_expires_at IS NULL OR reconciliation_lease_expires_at <= ?)";
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, updated_at = ? WHERE ${reconciliationCondition}`,
        )
        .run(at, ...leaseParameters);
      return {
        recoveredReviewJobs,
        recoveredOutboxMessages,
        recoveredWebhookDeliveries,
        ambiguousActions,
      };
    });
  }
}
