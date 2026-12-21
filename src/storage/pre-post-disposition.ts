import { isGitHubPublicationLogin } from "../github-user/types.js";
import type { ParangDatabase } from "./database.js";
import {
  assertPublicationPayloadV2,
  type PublicationIntentV2Identity,
  type PublicationPrePostDisposition,
  publicationDescriptionIdentityIsCurrent,
  publicationIdentityDigestV2,
} from "./repository-types.js";

const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

const prePostIntentStates: Readonly<Record<string, string>> = {
  PENDING: "PENDING",
  DEFERRED: "DEFERRED",
  RESERVED: "ACTIVE",
};

interface PrePostProofRow {
  readonly action_id: string;
  readonly action_state: string | null;
  readonly action_publication_intent_id: string | null;
  readonly action_identity_digest: string | null;
  readonly action_repository_id: string | null;
  readonly action_pull_request_number: number | null;
  readonly action_head_sha: string | null;
  readonly action_action_key: string | null;
  readonly action_claim_token: string | null;
  readonly action_publication_target: string | null;
  readonly action_publication_protocol: string | null;
  readonly action_post_fenced_at: string | null;
  readonly action_confirmed_at: string | null;
  readonly action_absent_at: string | null;
  readonly action_released_at: string | null;
  readonly action_reconciliation_token: string | null;
  readonly action_reconciliation_lease_expires_at: string | null;
  readonly action_owner_job_id: string | null;
  readonly action_owner_job_epoch: string | null;
  readonly action_owner_claim_token: string | null;
  readonly intent_id: string | null;
  readonly intent_identity_version: number | null;
  readonly intent_identity_digest: string | null;
  readonly intent_channel: string | null;
  readonly intent_repository_id: string | null;
  readonly intent_pull_request_number: number | null;
  readonly intent_head_sha: string | null;
  readonly intent_base_sha: string | null;
  readonly intent_verdict: string | null;
  readonly intent_evidence_epoch: string | null;
  readonly intent_request_epoch: string | null;
  readonly intent_ci_fingerprint: string | null;
  readonly intent_review_config_id: string | null;
  readonly intent_policy_digest: string | null;
  readonly intent_observed_description_digest: string | null;
  readonly intent_projection_digest: string | null;
  readonly intent_description_snapshot_key: string | null;
  readonly intent_action_key: string | null;
  readonly intent_marker: string | null;
  readonly intent_body: string | null;
  readonly intent_body_digest: string | null;
  readonly intent_source_tree_id: string | null;
  readonly intent_source_snapshot_digest: string | null;
  readonly intent_accepted_synthesis_digest: string | null;
  readonly intent_state: string | null;
  readonly intent_confirmed_at: string | null;
  readonly intent_absent_at: string | null;
  readonly intent_released_at: string | null;
  readonly intent_publisher_user_id: string | null;
  readonly intent_publisher_login: string | null;
  readonly intent_publisher_host: string | null;
  readonly owner_job_id: string | null;
  readonly owner_job_repository_id: string | null;
  readonly owner_job_pull_request_number: number | null;
  readonly owner_job_head_sha: string | null;
  readonly owner_job_base_sha: string | null;
  readonly owner_job_evidence_epoch: string | null;
  readonly owner_job_request_epoch: string | null;
  readonly owner_job_ci_fingerprint: string | null;
  readonly owner_job_review_config_id: string | null;
  readonly owner_job_policy_digest: string | null;
  readonly owner_job_observed_description_digest: string | null;
  readonly owner_job_projection_digest: string | null;
  readonly owner_job_state: string | null;
  readonly owner_job_completion_code: string | null;
  readonly owner_job_claim_token: string | null;
  readonly owner_lease_active: number;
  readonly owner_run_id: string | null;
  readonly owner_run_job_id: string | null;
  readonly owner_run_evidence_epoch: string | null;
  readonly owner_run_request_epoch: string | null;
  readonly owner_run_ci_fingerprint: string | null;
  readonly owner_run_state: string | null;
  readonly owner_run_outcome_kind: string | null;
  readonly owner_run_outcome_code: string | null;
  readonly repository_provider: string | null;
  readonly repository_github_host: string | null;
  readonly repository_review_config_id: string | null;
  readonly repository_policy_digest: string | null;
  readonly has_source_provenance: number;
  readonly has_independent_provenance: number;
  readonly has_legacy_publisher: number;
  readonly has_pre_post_publisher_receipt: number;
  readonly exact_pre_post_publisher_login: string | null;
  readonly has_remote_seal_conflict: number;
  readonly has_unknown_result_hold: number;
  readonly active_request_head: string | null;
  readonly live_same_head: number;
  readonly live_other_head: number;
}

function publisherProofIsCurrent(proof: PrePostProofRow): boolean {
  if (proof.repository_provider !== "github" || proof.repository_github_host === null) return false;
  if (proof.has_pre_post_publisher_receipt !== 0 && proof.exact_pre_post_publisher_login === null) return false;
  if (proof.exact_pre_post_publisher_login !== null && !isGitHubPublicationLogin(proof.exact_pre_post_publisher_login))
    return false;
  const publisherUserId = proof.intent_publisher_user_id;
  if (publisherUserId !== null && !/^[1-9][0-9]*$/.test(publisherUserId)) return false;
  const publisherLogin = proof.intent_publisher_login;
  if (publisherLogin !== null && !isGitHubPublicationLogin(publisherLogin)) return false;
  const publisherHost = proof.intent_publisher_host;
  if (publisherUserId !== null && publisherHost !== null && publisherHost === proof.repository_github_host) return true;
  return publisherLogin === null && publisherHost === null && proof.exact_pre_post_publisher_login !== null;
}

function classifyPrePostPair(proof: PrePostProofRow): PublicationPrePostDisposition | undefined {
  if (proof.action_state === null || proof.intent_state === null) return undefined;
  if (prePostIntentStates[proof.action_state] !== proof.intent_state) return undefined;
  if (
    proof.action_publication_target !== null ||
    proof.action_publication_protocol !== null ||
    proof.action_post_fenced_at !== null ||
    proof.action_confirmed_at !== null ||
    proof.action_absent_at !== null ||
    proof.action_released_at !== null ||
    proof.action_reconciliation_token !== null ||
    proof.action_reconciliation_lease_expires_at !== null ||
    proof.intent_confirmed_at !== null ||
    proof.intent_absent_at !== null ||
    proof.intent_released_at !== null
  )
    return undefined;
  if (proof.action_state === "RESERVED") {
    if (proof.action_claim_token === null) return undefined;
  } else if (proof.action_claim_token !== null) return undefined;
  if (
    proof.has_unknown_result_hold !== 0 ||
    proof.intent_identity_version !== 2 ||
    proof.intent_channel !== "review" ||
    proof.intent_source_tree_id !== null ||
    proof.has_source_provenance !== 0 ||
    proof.has_independent_provenance !== 0 ||
    proof.has_legacy_publisher !== 0 ||
    proof.intent_source_snapshot_digest === null ||
    !SHA256.test(proof.intent_source_snapshot_digest) ||
    proof.intent_accepted_synthesis_digest === null ||
    !SHA256.test(proof.intent_accepted_synthesis_digest)
  )
    return undefined;

  const repositoryId = proof.intent_repository_id;
  const pullRequestNumber = proof.intent_pull_request_number;
  const headSha = proof.intent_head_sha;
  const baseSha = proof.intent_base_sha;
  const verdict = proof.intent_verdict;
  const evidenceEpoch = proof.intent_evidence_epoch;
  const requestEpoch = proof.intent_request_epoch;
  const ciFingerprint = proof.intent_ci_fingerprint;
  const reviewConfigId = proof.intent_review_config_id;
  const policyDigest = proof.intent_policy_digest;
  const observedDescriptionDigest = proof.intent_observed_description_digest;
  const projectionDigest = proof.intent_projection_digest;
  const descriptionSnapshotKey = proof.intent_description_snapshot_key;
  const identityDigest = proof.intent_identity_digest;
  const intentActionKey = proof.intent_action_key;
  const marker = proof.intent_marker;
  const body = proof.intent_body;
  const bodyDigest = proof.intent_body_digest;
  if (
    proof.intent_id === null ||
    repositoryId === null ||
    pullRequestNumber === null ||
    headSha === null ||
    baseSha === null ||
    verdict === null ||
    evidenceEpoch === null ||
    reviewConfigId === null ||
    policyDigest === null ||
    observedDescriptionDigest === null ||
    projectionDigest === null ||
    descriptionSnapshotKey === null ||
    identityDigest === null ||
    intentActionKey === null ||
    marker === null ||
    body === null ||
    bodyDigest === null ||
    proof.action_publication_intent_id !== proof.intent_id ||
    proof.action_identity_digest !== identityDigest ||
    proof.action_action_key !== intentActionKey ||
    proof.action_repository_id !== repositoryId ||
    proof.action_pull_request_number !== pullRequestNumber ||
    proof.action_head_sha !== headSha ||
    proof.repository_provider !== "github" ||
    (proof.repository_review_config_id !== null && proof.repository_review_config_id !== reviewConfigId) ||
    (proof.repository_policy_digest !== null && proof.repository_policy_digest !== policyDigest) ||
    !publicationDescriptionIdentityIsCurrent({
      observedDescriptionDigest,
      projectionDigest,
      descriptionSnapshotKey,
      repositoryId,
      pullRequestNumber,
      headSha,
      baseSha,
    })
  )
    return undefined;
  if (verdict !== "APPROVED" && verdict !== "CHANGES_REQUESTED") return undefined;

  const identity: PublicationIntentV2Identity = {
    channel: "review",
    repositoryId,
    pullRequestNumber,
    headSha,
    baseSha,
    verdict,
    evidenceEpoch,
    ...(requestEpoch === null ? {} : { requestEpoch }),
    ...(ciFingerprint === null ? {} : { ciFingerprint }),
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest,
    projectionDigest,
    descriptionSnapshotKey,
  };
  try {
    if (publicationIdentityDigestV2(identity) !== identityDigest) return undefined;
    assertPublicationPayloadV2(identity, intentActionKey, marker, body, bodyDigest);
  } catch {
    return undefined;
  }

  if (
    proof.action_owner_job_id === null ||
    proof.action_owner_job_epoch === null ||
    proof.action_owner_claim_token === null ||
    proof.action_owner_job_epoch !== evidenceEpoch ||
    proof.owner_job_id !== proof.action_owner_job_id ||
    proof.owner_job_evidence_epoch !== proof.action_owner_job_epoch ||
    proof.owner_run_id !== proof.action_owner_claim_token ||
    proof.owner_run_job_id !== proof.action_owner_job_id ||
    proof.owner_run_evidence_epoch !== proof.action_owner_job_epoch ||
    proof.owner_run_request_epoch !== requestEpoch ||
    proof.owner_run_ci_fingerprint !== ciFingerprint ||
    proof.has_remote_seal_conflict !== 0 ||
    !publisherProofIsCurrent(proof) ||
    proof.owner_job_repository_id !== repositoryId ||
    proof.owner_job_pull_request_number !== pullRequestNumber ||
    proof.owner_job_head_sha !== headSha ||
    proof.owner_job_base_sha !== baseSha ||
    proof.owner_job_request_epoch !== requestEpoch ||
    proof.owner_job_ci_fingerprint !== ciFingerprint ||
    proof.owner_job_review_config_id !== reviewConfigId ||
    proof.owner_job_policy_digest !== policyDigest ||
    proof.owner_job_observed_description_digest !== observedDescriptionDigest ||
    proof.owner_job_projection_digest !== projectionDigest
  )
    return undefined;

  if (
    proof.owner_job_state === "RUNNING" &&
    proof.owner_job_claim_token !== null &&
    proof.owner_job_claim_token === proof.action_owner_claim_token &&
    proof.owner_run_state === "RUNNING" &&
    proof.owner_lease_active === 1
  )
    return "LIVE";

  if (
    proof.owner_job_state === "CANCELLED" &&
    proof.owner_job_completion_code === "head_changed" &&
    proof.owner_job_claim_token === null &&
    proof.owner_run_state === "CANCELLED" &&
    proof.owner_run_outcome_kind === "claim_cancelled" &&
    proof.owner_run_outcome_code === "head_changed"
  ) {
    const requestHead = proof.active_request_head;
    const requestHome =
      requestHead !== null && COMMIT.test(requestHead) && requestHead.toLowerCase() === headSha.toLowerCase();
    const requestOther =
      requestHead !== null && COMMIT.test(requestHead) && requestHead.toLowerCase() !== headSha.toLowerCase();
    const liveHome = proof.live_same_head === 1;
    const liveOther = proof.live_other_head === 1;
    if ((requestOther || liveOther) && !requestHome && !liveHome) return "SUPERSEDED_PRE_POST";
  }

  return "UNKNOWN";
}

/** Batch classification for one bounded show/list page; never one query per row. */
export function readPrePostDispositions(
  database: ParangDatabase,
  actionIds: readonly string[],
  at: string,
): ReadonlyMap<string, PublicationPrePostDisposition> {
  if (actionIds.length === 0) return new Map();
  const placeholders = actionIds.map(() => "?").join(",");
  const rows = database.sqlite
    .query<PrePostProofRow, string[]>(`
      SELECT
        actions.id AS action_id,
        actions.state AS action_state,
        actions.publication_intent_id AS action_publication_intent_id,
        actions.identity_digest AS action_identity_digest,
        actions.repository_id AS action_repository_id,
        actions.pull_request_number AS action_pull_request_number,
        actions.head_sha AS action_head_sha,
        actions.action_key AS action_action_key,
        actions.claim_token AS action_claim_token,
        actions.publication_target AS action_publication_target,
        actions.publication_protocol AS action_publication_protocol,
        actions.post_fenced_at AS action_post_fenced_at,
        actions.confirmed_at AS action_confirmed_at,
        actions.absent_at AS action_absent_at,
        actions.released_at AS action_released_at,
        actions.reconciliation_token AS action_reconciliation_token,
        actions.reconciliation_lease_expires_at AS action_reconciliation_lease_expires_at,
        actions.owner_job_id AS action_owner_job_id,
        actions.owner_job_epoch AS action_owner_job_epoch,
        actions.owner_claim_token AS action_owner_claim_token,
        intent.id AS intent_id,
        intent.identity_version AS intent_identity_version,
        intent.identity_digest AS intent_identity_digest,
        intent.channel AS intent_channel,
        intent.repository_id AS intent_repository_id,
        intent.pull_request_number AS intent_pull_request_number,
        intent.head_sha AS intent_head_sha,
        intent.base_sha AS intent_base_sha,
        intent.verdict AS intent_verdict,
        intent.evidence_epoch AS intent_evidence_epoch,
        intent.request_epoch AS intent_request_epoch,
        intent.ci_fingerprint AS intent_ci_fingerprint,
        intent.review_config_id AS intent_review_config_id,
        intent.policy_digest AS intent_policy_digest,
        intent.observed_description_digest AS intent_observed_description_digest,
        intent.projection_digest AS intent_projection_digest,
        intent.description_snapshot_key AS intent_description_snapshot_key,
        intent.action_key AS intent_action_key,
        intent.marker AS intent_marker,
        intent.body AS intent_body,
        intent.body_digest AS intent_body_digest,
        intent.source_tree_id AS intent_source_tree_id,
        intent.source_snapshot_digest AS intent_source_snapshot_digest,
        intent.accepted_synthesis_digest AS intent_accepted_synthesis_digest,
        intent.state AS intent_state,
        intent.confirmed_at AS intent_confirmed_at,
        intent.absent_at AS intent_absent_at,
        intent.released_at AS intent_released_at,
        intent.publisher_user_id AS intent_publisher_user_id,
        intent.publisher_login AS intent_publisher_login,
        intent.publisher_host AS intent_publisher_host,
        owner_job.id AS owner_job_id,
        owner_job.repository_id AS owner_job_repository_id,
        owner_job.pull_request_number AS owner_job_pull_request_number,
        owner_job.head_sha AS owner_job_head_sha,
        owner_job.base_sha AS owner_job_base_sha,
        owner_job.evidence_epoch AS owner_job_evidence_epoch,
        owner_job.request_epoch AS owner_job_request_epoch,
        owner_job.ci_fingerprint AS owner_job_ci_fingerprint,
        owner_job.review_config_id AS owner_job_review_config_id,
        owner_job.policy_digest AS owner_job_policy_digest,
        owner_job.observed_description_digest AS owner_job_observed_description_digest,
        owner_job.projection_digest AS owner_job_projection_digest,
        owner_job.state AS owner_job_state,
        owner_job.completion_code AS owner_job_completion_code,
        owner_job.claim_token AS owner_job_claim_token,
        CASE WHEN owner_job.lease_expires_at > ? THEN 1 ELSE 0 END AS owner_lease_active,
        owner_run.id AS owner_run_id,
        owner_run.job_id AS owner_run_job_id,
        owner_run.evidence_epoch AS owner_run_evidence_epoch,
        owner_run.request_epoch AS owner_run_request_epoch,
        owner_run.ci_fingerprint AS owner_run_ci_fingerprint,
        owner_run.state AS owner_run_state,
        owner_run.outcome_kind AS owner_run_outcome_kind,
        owner_run.outcome_code AS owner_run_outcome_code,
        repositories.provider AS repository_provider,
        repositories.github_host AS repository_github_host,
        repositories.review_config_id AS repository_review_config_id,
        repositories.policy_digest AS repository_policy_digest,
        EXISTS (SELECT 1 FROM review_publication_source_provenance_v1 provenance
          WHERE provenance.publication_intent_id = intent.id) AS has_source_provenance,
        EXISTS (SELECT 1 FROM review_independent_publication_provenance_v1 provenance
          WHERE provenance.publication_intent_id = intent.id) AS has_independent_provenance,
        (EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 legacy
          WHERE legacy.intent_id = intent.id OR legacy.action_id = actions.id)
          OR EXISTS (SELECT 1 FROM legacy_publication_publishers_v2 legacy
            WHERE legacy.intent_id = intent.id OR legacy.action_id = actions.id)) AS has_legacy_publisher,
        EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 receipt
          WHERE receipt.intent_id = intent.id OR receipt.action_id = actions.id) AS has_pre_post_publisher_receipt,
        (SELECT receipt.publisher_login FROM publication_pre_post_publishers_v1 receipt
          WHERE receipt.intent_id = intent.id AND receipt.action_id = actions.id
            AND receipt.repository_id = intent.repository_id
            AND receipt.identity_digest = intent.identity_digest
            AND receipt.action_key = intent.action_key
            AND receipt.body_digest = intent.body_digest AND receipt.marker = intent.marker
            AND receipt.publisher_host = repositories.github_host
            AND receipt.reason = 'runtime_pre_post_binding'
            AND receipt.evidence = 'authenticated_publisher_exact_unfenced_intent'
          LIMIT 1) AS exact_pre_post_publisher_login,
        NOT EXISTS (SELECT 1 FROM compute_environment_reservations reservation
          WHERE reservation.claim_token = actions.owner_claim_token
            AND reservation.job_id = owner_job.id
            AND reservation.environment_id = owner_run.environment_id
            AND (reservation.environment_id = 'local' OR (
              reservation.started_at IS NOT NULL AND reservation.accepted_at IS NOT NULL
              AND reservation.seal_identity_digest = intent.identity_digest))) AS has_remote_seal_conflict,
        EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 hold
          WHERE hold.repository_id = actions.repository_id
            AND hold.pull_request_number = actions.pull_request_number
            AND lower(hold.head_sha) = lower(actions.head_sha)) AS has_unknown_result_hold,
        active_request.head_sha AS active_request_head,
        EXISTS (SELECT 1 FROM review_jobs other
          WHERE other.repository_id = actions.repository_id
            AND other.pull_request_number = actions.pull_request_number
            AND other.id <> actions.owner_job_id
            AND (other.state = 'QUEUED' OR (
              other.state = 'RUNNING'
              AND other.claim_token IS NOT NULL
              AND other.lease_expires_at > ?
              AND EXISTS (SELECT 1 FROM review_runs other_run
                WHERE other_run.id = other.claim_token
                  AND other_run.job_id = other.id
                  AND other_run.state = 'RUNNING')))
            AND length(other.head_sha) IN (40,64)
            AND other.head_sha NOT GLOB '*[^0-9a-fA-F]*'
            AND lower(other.head_sha) = lower(actions.head_sha)) AS live_same_head,
        EXISTS (SELECT 1 FROM review_jobs other
          WHERE other.repository_id = actions.repository_id
            AND other.pull_request_number = actions.pull_request_number
            AND other.id <> actions.owner_job_id
            AND (other.state = 'QUEUED' OR (
              other.state = 'RUNNING'
              AND other.claim_token IS NOT NULL
              AND other.lease_expires_at > ?
              AND EXISTS (SELECT 1 FROM review_runs other_run
                WHERE other_run.id = other.claim_token
                  AND other_run.job_id = other.id
                  AND other_run.state = 'RUNNING')))
            AND length(other.head_sha) IN (40,64)
            AND other.head_sha NOT GLOB '*[^0-9a-fA-F]*'
            AND lower(other.head_sha) <> lower(actions.head_sha)) AS live_other_head
      FROM action_reservations AS actions
      LEFT JOIN review_publication_intents AS intent ON intent.id = actions.publication_intent_id
      LEFT JOIN review_jobs AS owner_job ON owner_job.id = actions.owner_job_id
      LEFT JOIN review_runs AS owner_run ON owner_run.id = actions.owner_claim_token
      LEFT JOIN repositories ON repositories.id = actions.repository_id
      LEFT JOIN review_requests AS active_request
        ON active_request.repository_id = actions.repository_id
        AND active_request.pull_request_number = actions.pull_request_number
        AND active_request.cleared_at IS NULL
      WHERE actions.id IN (${placeholders})
    `)
    .all(at, at, at, ...actionIds);
  const dispositions = new Map<string, PublicationPrePostDisposition>();
  for (const row of rows) {
    const disposition = classifyPrePostPair(row);
    if (disposition !== undefined) dispositions.set(row.action_id, disposition);
  }
  return dispositions;
}
