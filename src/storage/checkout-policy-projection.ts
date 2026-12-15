/** Receipt identity follows the original physical run, never a mutable job completion code. */
export const publicCheckoutPolicyBlockedRunSql = (run: string): string => `(
  ${run}.state = 'CANCELLED' AND ${run}.outcome_kind = 'blocked'
  AND ${run}.outcome_code = 'checkout_policy_blocked' AND ${run}.phase = 'controller'
  AND ${run}.error IS NULL AND ${run}.verdict IS NULL AND ${run}.finished_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 AS block_receipt
    WHERE block_receipt.run_id = ${run}.id AND block_receipt.job_id = ${run}.job_id
      AND block_receipt.evidence_epoch = ${run}.evidence_epoch
      AND block_receipt.request_epoch IS ${run}.request_epoch
      AND block_receipt.ci_fingerprint IS ${run}.ci_fingerprint
      AND block_receipt.reason_code = 'checkout_policy_blocked')
)`;

/** A current job is blocked only by its own latest exact-identity terminal attempt. */
export const publicCheckoutPolicyBlockedJobSql = (job: string): string => `(
  ${job}.state = 'CANCELLED' AND EXISTS (
    SELECT 1 FROM review_runs AS block_run
    JOIN review_checkout_policy_blocks_v1 AS job_block ON job_block.run_id = block_run.id
    WHERE block_run.job_id = ${job}.id AND ${publicCheckoutPolicyBlockedRunSql("block_run")}
      AND job_block.repository_id = ${job}.repository_id
      AND job_block.pull_request_number = ${job}.pull_request_number
      AND lower(job_block.head_sha) = lower(${job}.head_sha)
      AND lower(job_block.base_sha) = lower(${job}.base_sha)
      AND job_block.review_config_id = ${job}.review_config_id
      AND job_block.policy_digest = ${job}.policy_digest
      AND job_block.observed_description_digest = ${job}.observed_description_digest
      AND job_block.projection_digest = ${job}.projection_digest
      AND job_block.request_authority = ${job}.request_authority
      AND block_run.evidence_epoch = ${job}.evidence_epoch
      AND block_run.request_epoch IS ${job}.request_epoch
      AND block_run.ci_fingerprint IS ${job}.ci_fingerprint
      AND NOT EXISTS (SELECT 1 FROM review_runs AS successor_run
        WHERE successor_run.job_id = ${job}.id AND successor_run.attempt > block_run.attempt)
  )
)`;
