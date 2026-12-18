export const SCHEMA_VERSION = 124;

/** `inventory`, `bundle` and `source_ack` remain readable for attempts made before 0.5.5. */
export const REMOTE_FAILURE_STAGES = [
  "unknown",
  "inventory",
  "bundle",
  "source_ack",
  "direct_prepare",
  "start_ack",
  "running",
] as const;
export const REMOTE_FAILURE_REASONS = [
  "coordinator_stop",
  "attempt_deadline",
  "reconnect_grace_expired",
  "attempt_signal_aborted",
  "remote_not_started",
  "remote_no_result",
  "heartbeat_lease_expired",
  "heartbeat_revoked",
  "descriptor_failed",
  "descriptor_fence_lost",
  "assignment_unavailable",
  "assignment_incompatible",
  "claim_lost",
  "source_unreadable",
  "source_changed",
  "source_failed",
  "source_native_drain_unresolved",
  "source_response_timeout",
  "dispatch_failed",
  "attachment_removed",
  "operator_probe",
  "attachment_liveness_timeout",
  "attachment_setup_failed",
  "journal_reconcile_failed",
  "host_key_rejected",
  "agent_incompatible",
  "custody_release_failed",
  "authorization_write_failed",
  "attachment_eof",
  "attachment_write_failed",
  "attachment_protocol_failed",
  "attachment_disconnected",
  "manager_detach",
  "other_failure",
] as const;
export const COMPUTE_ENVIRONMENT_SCHEMA_VERSION = 106;
export const REVIEW_EXECUTION_EXTENSION_MS = 1_800_000;
export const REVIEW_EXECUTION_DECISION_WINDOW_MS = 15_000;
export const REVIEW_EXECUTION_MAX_REJECTION_RECORDS = 8;
export const REVIEW_EXTENSION_REJECTION_REASONS = [
  "stale",
  "unknown",
  "no_response",
  "terminal",
  "superseded",
  "stopped",
  "lease_expired",
  "expired_decision_window",
  "identity_conflict",
  "before_soft_deadline",
  "not_live",
  "decided",
  "invalid_request",
  "authorization_expired",
] as const;
export type ReviewExtensionRejectionReason = (typeof REVIEW_EXTENSION_REJECTION_REASONS)[number];
export const REVIEW_EXTENSION_DECISION_REASONS = [
  "qualifying_progress",
  ...REVIEW_EXTENSION_REJECTION_REASONS,
] as const;
export type ReviewExtensionDecisionReason = (typeof REVIEW_EXTENSION_DECISION_REASONS)[number];

// NEW is a notice row. Attachment is permitted only while its new receipt's
// exact execution claim is still live; the receipt's deferred FK forces the
// surrounding transaction to close that run as blocked before commit.
const checkoutNoticeLiveReceiptSql = `EXISTS (
  SELECT 1 FROM review_checkout_policy_blocks_v1 b
  JOIN review_jobs j ON j.id = b.job_id
  JOIN review_runs r ON r.id = b.run_id AND r.job_id = j.id
  JOIN repositories repo ON repo.id = b.repository_id
  JOIN review_description_snapshots d ON d.repository_id = b.repository_id
    AND d.pull_request_number = b.pull_request_number AND d.head_sha = b.head_sha
    AND d.base_sha = b.base_sha AND d.observed_description_digest = b.observed_description_digest
  JOIN controller_worktree_custody_v1 c ON c.workspace_root = b.workspace_root AND c.checkout_name = b.checkout_name
  WHERE b.id = NEW.authorizing_block_receipt_id
    AND b.repository_id = NEW.repository_id AND b.pull_request_number = NEW.pull_request_number
    AND b.github_host = NEW.github_host AND b.github_host = NEW.publisher_host
    AND b.head_sha = NEW.head_sha AND b.base_sha = NEW.base_sha
    AND b.checkout_policy_digest = NEW.checkout_policy_digest AND b.reason_code = NEW.reason_code
    AND b.blocked_inputs_digest = NEW.blocked_inputs_digest
    AND j.state = 'RUNNING' AND r.state = 'RUNNING' AND j.claim_token = r.id
    AND julianday(j.lease_expires_at) > julianday('now')
    AND j.repository_id = b.repository_id AND j.pull_request_number = b.pull_request_number
    AND j.head_sha = b.head_sha AND j.base_sha = b.base_sha
    AND j.evidence_epoch = b.evidence_epoch AND r.evidence_epoch = b.evidence_epoch
    AND j.request_epoch IS b.request_epoch AND r.request_epoch IS b.request_epoch
    AND j.ci_fingerprint IS b.ci_fingerprint AND r.ci_fingerprint IS b.ci_fingerprint
    AND j.review_config_id = b.review_config_id AND j.policy_digest = b.policy_digest
    AND j.observed_description_digest = b.observed_description_digest AND j.projection_digest = b.projection_digest
    AND d.projection_digest = b.projection_digest AND j.request_authority = b.request_authority
    AND repo.provider = 'github' AND repo.github_host = b.github_host
    AND (repo.review_config_id IS NULL OR repo.review_config_id = b.review_config_id)
    AND (repo.policy_digest IS NULL OR repo.policy_digest = b.policy_digest)
    AND c.job_id = j.id AND c.claim_token = r.id AND c.repository_id = b.repository_id
    AND c.pull_request_number = b.pull_request_number AND c.head_sha = b.head_sha AND c.base_sha = b.base_sha
    AND c.evidence_epoch = b.evidence_epoch AND c.marker_digest = b.marker_digest AND c.execution_protocol = 1
    AND c.state IN ('MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','PRESERVED')
    AND b.rowid = (SELECT max(latest.rowid) FROM review_checkout_policy_blocks_v1 latest
      WHERE latest.repository_id = b.repository_id AND latest.pull_request_number = b.pull_request_number)
    AND NOT EXISTS (SELECT 1 FROM action_reservations a JOIN review_publication_intents i
      ON i.id = a.publication_intent_id WHERE i.channel = 'review' AND i.repository_id = b.repository_id
      AND i.pull_request_number = b.pull_request_number AND lower(i.head_sha) = lower(b.head_sha)
      AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))
)`;
/** Exact retained custody, shared by settlement and post-settlement notice authority.
 * Remote paths are metadata, never controller paths or local custody keys. */
export const checkoutPolicyBlockCustodySql = (block: string): string => `(
  (${block}.remote_custody_id IS NULL AND EXISTS (
    SELECT 1 FROM controller_worktree_custody_v1 c
    WHERE c.workspace_root = ${block}.workspace_root AND c.checkout_name = ${block}.checkout_name
      AND c.job_id = ${block}.job_id AND c.claim_token = ${block}.run_id AND c.repository_id = ${block}.repository_id
      AND c.pull_request_number = ${block}.pull_request_number AND c.head_sha = ${block}.head_sha AND c.base_sha = ${block}.base_sha
      AND c.evidence_epoch = ${block}.evidence_epoch AND c.marker_digest = ${block}.marker_digest AND c.execution_protocol = 1
      AND c.state IN ('MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','PRESERVED')
      AND NOT EXISTS (SELECT 1 FROM compute_environment_reservations remote
        WHERE remote.claim_token = ${block}.run_id AND remote.environment_id <> 'local')
  )) OR (${block}.remote_custody_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM remote_worktree_custody c
    JOIN compute_environment_reservations reservation ON reservation.claim_token = c.claim_token
    JOIN compute_negative_result_receipts negative ON negative.claim_token = reservation.claim_token
    WHERE c.custody_id = ${block}.remote_custody_id AND c.claim_token = ${block}.run_id AND c.attempt_id = ${block}.run_id
      AND c.checkout_name = c.attempt_id AND c.environment_id <> 'local'
      AND c.marker_digest = ${block}.marker_digest AND c.disposition_ambiguous = 0
      AND reservation.job_id = ${block}.job_id AND reservation.environment_id = c.environment_id
      AND reservation.agent_incarnation = c.agent_incarnation AND reservation.descriptor_digest = c.descriptor_digest
      AND reservation.configuration_revision = c.configuration_revision AND reservation.configuration_json = c.configuration_json
      AND reservation.started_at IS NOT NULL AND reservation.accepted_at IS NULL
      AND negative.job_id = ${block}.job_id AND negative.environment_id = c.environment_id
      AND negative.agent_id = reservation.agent_id AND negative.agent_incarnation = c.agent_incarnation
      AND negative.descriptor_digest = c.descriptor_digest
      AND json_extract(negative.outcome_json, '$.kind') = 'checkout_policy_blocked'
      AND json_extract(negative.outcome_json, '$.checkoutPolicyBlock.schemaVersion') = 1
      AND json_extract(negative.outcome_json, '$.checkoutPolicyBlock.checkoutPolicyDigest') = ${block}.checkout_policy_digest
      AND json_extract(negative.outcome_json, '$.checkoutPolicyBlock.blockedInputsDigest') = ${block}.blocked_inputs_digest
      AND json_extract(negative.outcome_json, '$.checkoutPolicyBlock.paths') = ${block}.paths_json
      AND json_extract(negative.outcome_json, '$.checkoutPolicyBlock.omittedPathCount') = ${block}.omitted_path_count
  ))
)`;

// Preserve migration 99's exact SQL while extending only the 108 authorizers.
const checkoutNoticeLiveRemoteReceiptSql = checkoutNoticeLiveReceiptSql
  .replace(
    "  JOIN controller_worktree_custody_v1 c ON c.workspace_root = b.workspace_root AND c.checkout_name = b.checkout_name\n",
    "",
  )
  .replace(
    / {4}AND c\.job_id = j\.id[\s\S]*? {4}AND c\.state IN \('MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','PRESERVED'\)/,
    `    AND ${checkoutPolicyBlockCustodySql("b")}`,
  );

// Effective identity changes invalidate the committed display cursor even if
// another writer later restores identical bytes. Reads never rotate a cursor.
const mergeabilityDisplayInvalidationSql = (
  repository: string,
  pullRequest: string,
): string => `INSERT INTO pull_request_mergeability_display_v1 (
    repository_id, pull_request_number, display_cursor
  ) VALUES (${repository}, ${pullRequest}, lower(hex(randomblob(16))))
  ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET
    display_cursor = excluded.display_cursor, authority_digest = NULL, head_sha = NULL,
    base_sha = NULL, mergeability = NULL, observed_at = NULL, committed_at = NULL, commit_order = NULL, changed_at = NULL;`;

const mergeabilityDisplayIdentityTriggersSql = [
  {
    table: "review_requests",
    columns: [
      "repository_id",
      "pull_request_number",
      "head_sha",
      "request_epoch",
      "requested_at",
      "request_authority",
      "auto_self_review_user_id",
      "auto_self_review_host",
      "cleared_at",
    ],
  },
  {
    table: "review_jobs",
    columns: [
      "repository_id",
      "pull_request_number",
      "head_sha",
      "base_sha",
      "review_config_id",
      "policy_digest",
      "request_authority",
      "request_epoch",
      "evidence_epoch",
      "observed_description_digest",
      "projection_digest",
      "state",
      "completion_code",
    ],
  },
  {
    table: "completed_review_snapshots",
    columns: [
      "repository_id",
      "pull_request_number",
      "head_sha",
      "status",
      "review_state",
      "stale_reason",
      "request_epoch",
      "verified_comment_review",
      "publisher_user_id",
      "github_host",
    ],
  },
  {
    table: "action_reservations",
    columns: [
      "repository_id",
      "pull_request_number",
      "head_sha",
      "state",
      "publication_intent_id",
      "owner_job_id",
      "owner_job_epoch",
    ],
  },
  {
    table: "review_publication_intents",
    columns: [
      "repository_id",
      "pull_request_number",
      "head_sha",
      "base_sha",
      "state",
      "evidence_epoch",
      "review_config_id",
      "policy_digest",
      "request_epoch",
    ],
  },
]
  .map(
    ({ table, columns }) => `
CREATE TRIGGER ${table}_mergeability_display_insert AFTER INSERT ON ${table}
BEGIN ${mergeabilityDisplayInvalidationSql("NEW.repository_id", "NEW.pull_request_number")} END;
CREATE TRIGGER ${table}_mergeability_display_update AFTER UPDATE ON ${table}
WHEN ${columns.map((column) => `NEW.${column} IS NOT OLD.${column}`).join(" OR ")}
BEGIN
  ${mergeabilityDisplayInvalidationSql("OLD.repository_id", "OLD.pull_request_number")}
  ${mergeabilityDisplayInvalidationSql("NEW.repository_id", "NEW.pull_request_number")}
END;
CREATE TRIGGER ${table}_mergeability_display_delete BEFORE DELETE ON ${table}
BEGIN
  UPDATE pull_request_mergeability_display_v1 SET display_cursor = lower(hex(randomblob(16))),
    authority_digest = NULL, head_sha = NULL, base_sha = NULL, mergeability = NULL,
    observed_at = NULL, committed_at = NULL, commit_order = NULL, changed_at = NULL
    WHERE repository_id = OLD.repository_id AND pull_request_number = OLD.pull_request_number;
END;
`,
  )
  .join("\n");

// What one completed-review row says, as the readers of the table compare it
// (COMPLETED_REVIEW_OBSERVATION_SQL): everything but the row's id and time.
const completedReviewObservationSql = (row: string): string =>
  `json_array(${row}.head_sha, ${row}.status, ${row}.review_state, ${row}.stale_reason, ${row}.submitted_at, ${row}.verified_comment_review, ${row}.request_epoch, ${row}.publisher_user_id, ${row}.github_host)`;
// The nearest row of the same pull request before or after the given one.
const completedReviewNeighbourSql = (row: string, side: "older" | "newer"): string =>
  `(SELECT ${side === "older" ? "MAX" : "MIN"}(${side}.rowid) FROM completed_review_snapshots AS ${side}
      WHERE ${side}.repository_id = ${row}.repository_id AND ${side}.pull_request_number = ${row}.pull_request_number
        AND ${side}.rowid ${side === "older" ? "<" : ">"} ${row}.rowid)`;

/** Idempotent SQLite schema migrations, applied in version order. */
export const migrations: readonly { readonly version: number; readonly sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS repositories (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'github'),
  external_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  default_branch TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, external_id)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider = 'github'),
  payload_hash TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  UNIQUE(provider, delivery_id)
);

CREATE TABLE IF NOT EXISTS ci_snapshots (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PASSED', 'FAILED', 'CANCELLED')),
  observed_at TEXT NOT NULL,
  source_url TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha)
);
CREATE INDEX IF NOT EXISTS ci_snapshots_current_head ON ci_snapshots(repository_id, pull_request_number, head_sha, status, observed_at DESC);

CREATE TABLE IF NOT EXISTS review_jobs (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  review_config_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  requested_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, base_sha, review_config_id)
);
CREATE INDEX IF NOT EXISTS review_jobs_claimable ON review_jobs(state, requested_at);

CREATE TABLE IF NOT EXISTS review_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  state TEXT NOT NULL CHECK (state IN ('RUNNING', 'COMPLETED', 'FAILED')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  verdict TEXT CHECK (verdict IN ('OWNER_CONFIRMATION_REQUIRED', 'CHANGES_REQUESTED', 'APPROVED')),
  detail_json TEXT,
  error TEXT,
  UNIQUE(job_id, attempt)
);

CREATE TABLE IF NOT EXISTS action_reservations (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  action_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'COMPLETED', 'RELEASED')),
  reserved_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, action_key)
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'DISPATCHING', 'SENT', 'FAILED')),
  available_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS outbox_dispatchable ON outbox(state, available_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  repository_id TEXT REFERENCES repositories(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  subject TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_repository_time ON audit_log(repository_id, created_at DESC);
`,
  },
  {
    version: 2,
    sql: `
ALTER TABLE review_jobs ADD COLUMN heartbeat_at TEXT;
ALTER TABLE review_jobs ADD COLUMN lease_expires_at TEXT;
ALTER TABLE outbox ADD COLUMN heartbeat_at TEXT;
ALTER TABLE outbox ADD COLUMN lease_expires_at TEXT;

ALTER TABLE action_reservations RENAME TO action_reservations_v1;
CREATE TABLE action_reservations (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  action_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED', 'RELEASED')),
  reserved_at TEXT NOT NULL,
  heartbeat_at TEXT,
  lease_expires_at TEXT,
  completed_at TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, action_key)
);
INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, completed_at)
  SELECT id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, completed_at
  FROM action_reservations_v1;
DROP TABLE action_reservations_v1;
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE IF NOT EXISTS outbox_deliveries (
  outbox_id TEXT NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
  transport_name TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY(outbox_id, transport_name)
);
`,
  },
  {
    version: 4,
    sql: `
ALTER TABLE webhook_deliveries ADD COLUMN state TEXT NOT NULL DEFAULT 'RECORDED' CHECK (state IN ('RECORDED', 'CLAIMED', 'PROCESSED'));
ALTER TABLE webhook_deliveries ADD COLUMN claimed_at TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN claim_expires_at TEXT;
UPDATE webhook_deliveries SET state = CASE WHEN processed_at IS NULL THEN 'RECORDED' ELSE 'PROCESSED' END;
CREATE INDEX IF NOT EXISTS webhook_deliveries_claimable ON webhook_deliveries(state, claim_expires_at);
`,
  },
  {
    version: 5,
    sql: `
ALTER TABLE review_jobs RENAME TO review_jobs_v4;
CREATE TABLE review_jobs (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  review_config_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  requested_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  heartbeat_at TEXT,
  lease_expires_at TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, base_sha, review_config_id)
);
ALTER TABLE review_runs RENAME TO review_runs_v4;
CREATE TABLE review_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  state TEXT NOT NULL CHECK (state IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  verdict TEXT CHECK (verdict IN ('OWNER_CONFIRMATION_REQUIRED', 'CHANGES_REQUESTED', 'APPROVED')),
  detail_json TEXT,
  error TEXT,
  UNIQUE(job_id, attempt)
);
DROP TABLE review_runs_v4;
DROP TABLE review_jobs_v4;
CREATE INDEX review_jobs_claimable ON review_jobs(state, requested_at);
`,
  },
  {
    version: 6,
    sql: `
ALTER TABLE repositories ADD COLUMN review_config_id TEXT;
ALTER TABLE repositories ADD COLUMN github_host TEXT;
ALTER TABLE repositories ADD COLUMN webhook_url TEXT;
`,
  },
  {
    version: 7,
    sql: `
ALTER TABLE review_runs ADD COLUMN evidence_persisted_at TEXT;
`,
  },
  {
    version: 8,
    sql: `
ALTER TABLE ci_snapshots RENAME TO ci_snapshots_v7;
CREATE TABLE ci_snapshots (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PASSED', 'FAILED', 'CANCELLED')),
  observed_at TEXT NOT NULL,
  source_url TEXT
);
INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, source_url)
  SELECT id, repository_id, pull_request_number, head_sha, status, observed_at, source_url FROM ci_snapshots_v7;
DROP TABLE ci_snapshots_v7;
CREATE INDEX ci_snapshots_current_head ON ci_snapshots(repository_id, pull_request_number, observed_at DESC, id DESC);
ALTER TABLE review_jobs ADD COLUMN ci_snapshot_id TEXT REFERENCES ci_snapshots(id);
ALTER TABLE review_jobs ADD COLUMN claim_token TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN claim_token TEXT;
ALTER TABLE outbox ADD COLUMN claim_token TEXT;
ALTER TABLE audit_log ADD COLUMN reconciliation_key TEXT;
CREATE UNIQUE INDEX audit_log_reconciliation_key ON audit_log(reconciliation_key) WHERE reconciliation_key IS NOT NULL;
`,
  },
  {
    version: 9,
    sql: `
ALTER TABLE repositories ADD COLUMN webhook_id INTEGER CHECK (webhook_id IS NULL OR webhook_id > 0);
`,
  },
  { version: 10, sql: "ALTER TABLE action_reservations ADD COLUMN claim_token TEXT;" },
  { version: 11, sql: "ALTER TABLE action_reservations ADD COLUMN detail_json TEXT;" },
  {
    version: 12,
    sql: `
CREATE TABLE review_sessions (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  preset_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  task_id TEXT UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('ADMITTED', 'SYNTHESIZING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  cancellation_reason TEXT,
  synthesis_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, base_sha, preset_id, generation)
);
CREATE INDEX review_sessions_recovery ON review_sessions(state, updated_at);

CREATE TABLE review_lane_allocations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES review_sessions(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  lane TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0 AND max_attempts <= 100),
  state TEXT NOT NULL CHECK (state IN ('ALLOCATED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  sdk_session_id TEXT,
  sdk_lane_id TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  terminal_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(session_id, generation, lane, attempt),
  UNIQUE(sdk_session_id, sdk_lane_id)
);
CREATE INDEX review_lane_allocations_recovery ON review_lane_allocations(state, lease_expires_at);
CREATE INDEX review_lane_allocations_current ON review_lane_allocations(session_id, generation, lane, attempt DESC);

CREATE TABLE review_lane_events (
  id TEXT PRIMARY KEY,
  lane_allocation_id TEXT NOT NULL REFERENCES review_lane_allocations(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX review_lane_events_lane_time ON review_lane_events(lane_allocation_id, created_at, id);

CREATE TABLE review_ingress (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT REFERENCES review_sessions(id) ON DELETE SET NULL,
  received_at TEXT NOT NULL,
  UNIQUE(source, dedupe_key)
);
CREATE INDEX review_ingress_session ON review_ingress(session_id, received_at);

INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at)
  SELECT lower(hex(randomblob(16))), repository_id, 'review.cancelled', id,
    '{"reason":"direct_executor_removed"}', CURRENT_TIMESTAMP
  FROM review_jobs WHERE state IN ('QUEUED', 'RUNNING');
UPDATE review_runs
  SET state = 'FAILED', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
      error = 'direct_executor_removed'
  WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state IN ('QUEUED', 'RUNNING'));
UPDATE review_jobs
  SET state = 'CANCELLED', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
      error = 'direct_executor_removed', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
  WHERE state IN ('QUEUED', 'RUNNING');
`,
  },
  {
    version: 13,
    sql: `
ALTER TABLE review_lane_allocations ADD COLUMN expected_sdk_session_id TEXT;
ALTER TABLE review_lane_allocations ADD COLUMN expected_sdk_lane_id TEXT;
ALTER TABLE review_lane_allocations ADD COLUMN snapshot_digest TEXT;
UPDATE review_lane_allocations SET expected_sdk_session_id = sdk_session_id, expected_sdk_lane_id = sdk_lane_id, snapshot_digest = '' WHERE expected_sdk_session_id IS NULL;
CREATE UNIQUE INDEX review_lane_allocations_expected_identity ON review_lane_allocations(expected_sdk_session_id, expected_sdk_lane_id);
`,
  },
  {
    version: 14,
    sql: `
DROP TABLE review_lane_events;
ALTER TABLE review_lane_allocations RENAME TO review_lane_allocations_v13;
CREATE TABLE review_lane_allocations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES review_sessions(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  lane TEXT NOT NULL CHECK (lane IN ('A1', 'A2', 'A3', 'A4', 'A5')),
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0 AND max_attempts <= 100),
  state TEXT NOT NULL CHECK (state IN ('ALLOCATED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  lease_token TEXT, lease_expires_at TEXT,
  terminal_json TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
  protocol_session_nonce TEXT NOT NULL, protocol_lane_nonce TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
  UNIQUE(session_id, generation, lane, attempt),
  UNIQUE(protocol_session_nonce, protocol_lane_nonce)
);
INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, lease_token, lease_expires_at, terminal_json, error, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest)
  SELECT id, session_id, generation, lane, attempt, max_attempts, state, lease_token, lease_expires_at, terminal_json, error, created_at, updated_at, finished_at,
    expected_sdk_session_id, expected_sdk_lane_id, snapshot_digest
  FROM review_lane_allocations_v13
  WHERE expected_sdk_session_id IS NOT NULL
    AND expected_sdk_lane_id IS NOT NULL
    AND snapshot_digest IS NOT NULL
    AND length(snapshot_digest) > 0;
DROP TABLE review_lane_allocations_v13;
CREATE INDEX review_lane_allocations_recovery ON review_lane_allocations(state, lease_expires_at);
CREATE INDEX review_lane_allocations_current ON review_lane_allocations(session_id, generation, lane, attempt DESC);
CREATE TABLE review_lane_events (
  id TEXT PRIMARY KEY,
  lane_allocation_id TEXT NOT NULL REFERENCES review_lane_allocations(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX review_lane_events_lane_time ON review_lane_events(lane_allocation_id, created_at, id);
`,
  },
  {
    version: 15,
    sql: `
ALTER TABLE review_runs RENAME TO review_runs_v14;
CREATE TABLE review_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  state TEXT NOT NULL CHECK (state IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  verdict TEXT CHECK (verdict IN ('OWNER_CONFIRMATION_REQUIRED', 'CHANGES_REQUESTED', 'APPROVED')),
  detail_json TEXT,
  error TEXT,
  evidence_persisted_at TEXT,
  UNIQUE(job_id, attempt)
);
INSERT INTO review_runs (id, job_id, attempt, state, started_at, finished_at, verdict, detail_json, error, evidence_persisted_at)
  SELECT id, job_id, attempt, state, started_at, finished_at, verdict,
    detail_json, error, evidence_persisted_at
  FROM review_runs_v14
  WHERE verdict IS NULL OR verdict IN ('OWNER_CONFIRMATION_REQUIRED', 'CHANGES_REQUESTED', 'APPROVED');
DROP TABLE review_runs_v14;
`,
  },
  {
    version: 16,
    sql: "ALTER TABLE review_sessions ADD COLUMN sdk_internal_session_id TEXT;",
  },
  {
    version: 17,
    sql: `
ALTER TABLE review_lane_allocations ADD COLUMN sdk_session_id TEXT;
ALTER TABLE review_lane_allocations ADD COLUMN sdk_task_id TEXT;
CREATE UNIQUE INDEX review_lane_allocations_sdk_identity ON review_lane_allocations(sdk_session_id, sdk_task_id);
`,
  },
  {
    version: 18,
    sql: "ALTER TABLE repositories ADD COLUMN require_passed_ci INTEGER NOT NULL DEFAULT 1 CHECK (require_passed_ci IN (0, 1));",
  },
  {
    version: 19,
    sql: "ALTER TABLE repositories ADD COLUMN required_ci_checks TEXT NOT NULL DEFAULT '[]';",
  },
  {
    version: 20,
    sql: "ALTER TABLE repositories ADD COLUMN comment_on_self_review INTEGER NOT NULL DEFAULT 1 CHECK (comment_on_self_review IN (0, 1));",
  },
  {
    version: 21,
    sql: `
ALTER TABLE review_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0 CHECK (priority BETWEEN -100 AND 100);
CREATE INDEX review_jobs_claimable_priority ON review_jobs(state, priority DESC, requested_at, id);
CREATE TABLE dashboard_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_concurrent_reviews INTEGER NOT NULL CHECK (max_concurrent_reviews > 0),
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 22,
    sql: `
ALTER TABLE review_sessions ADD COLUMN job_id TEXT REFERENCES review_jobs(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX review_sessions_job_id ON review_sessions(job_id) WHERE job_id IS NOT NULL;
`,
  },
  {
    version: 23,
    sql: "ALTER TABLE review_jobs ADD COLUMN publication_committed_at TEXT;",
  },
  {
    version: 24,
    sql: "ALTER TABLE action_reservations ADD COLUMN job_id TEXT REFERENCES review_jobs(id) ON DELETE SET NULL;",
  },
  {
    version: 25,
    sql: "ALTER TABLE ci_snapshots ADD COLUMN running INTEGER NOT NULL DEFAULT 0 CHECK (running IN (0, 1));",
  },
  {
    version: 26,
    sql: `
CREATE TABLE completed_review_snapshots (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESOLVED', 'STALE')),
  review_state TEXT CHECK (review_state IN ('APPROVED', 'CHANGES_REQUESTED', 'COMMENTED')),
  stale_reason TEXT,
  submitted_at TEXT,
  observed_at TEXT NOT NULL
);
CREATE INDEX completed_review_snapshots_current ON completed_review_snapshots(repository_id, pull_request_number, observed_at DESC, id DESC);
`,
  },
  {
    version: 27,
    sql: `
CREATE TABLE completed_review_snapshots_v27 (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RESOLVED', 'STALE', 'MERGED')),
  review_state TEXT CHECK (review_state IN ('APPROVED', 'CHANGES_REQUESTED', 'COMMENTED')),
  stale_reason TEXT,
  submitted_at TEXT,
  observed_at TEXT NOT NULL
);
INSERT INTO completed_review_snapshots_v27 (id, repository_id, pull_request_number, head_sha, status, review_state, stale_reason, submitted_at, observed_at)
  SELECT id, repository_id, pull_request_number, head_sha, status, review_state, stale_reason, submitted_at, observed_at
  FROM completed_review_snapshots;
DROP TABLE completed_review_snapshots;
ALTER TABLE completed_review_snapshots_v27 RENAME TO completed_review_snapshots;
CREATE INDEX completed_review_snapshots_current ON completed_review_snapshots(repository_id, pull_request_number, observed_at DESC, id DESC);
`,
  },
  {
    version: 28,
    sql: `
CREATE TABLE merged_review_dismissals (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  dismissed_at TEXT NOT NULL,
  UNIQUE (repository_id, pull_request_number)
);
`,
  },
  {
    version: 29,
    sql: `
CREATE TABLE discovery_health (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  component TEXT NOT NULL CHECK (component IN ('completed_reviews', 'open_prs', 'ci')),
  last_attempt_at TEXT NOT NULL,
  last_success_at TEXT,
  last_error_kind TEXT,
  PRIMARY KEY (repository_id, component)
);
CREATE INDEX discovery_health_component ON discovery_health(component, last_success_at);
`,
  },
  {
    version: 30,
    sql: `
CREATE TABLE github_identity_cache (
  host TEXT PRIMARY KEY,
  login TEXT NOT NULL CHECK (length(login) > 0),
  verified_at TEXT NOT NULL
);
`,
  },
  {
    version: 31,
    sql: `
CREATE TABLE review_requests (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  requested_at TEXT,
  source TEXT NOT NULL CHECK (source IN ('webhook', 'poll')),
  observed_at TEXT NOT NULL,
  cleared_at TEXT,
  cleared_reason TEXT,
  PRIMARY KEY (repository_id, pull_request_number)
);
CREATE INDEX review_requests_open ON review_requests(repository_id, cleared_at, pull_request_number);
`,
  },
  {
    version: 32,
    sql: `
ALTER TABLE review_requests ADD COLUMN request_epoch TEXT;
UPDATE review_requests SET request_epoch = COALESCE(requested_at, observed_at) WHERE request_epoch IS NULL;
CREATE INDEX review_requests_epoch ON review_requests(repository_id, pull_request_number, head_sha, request_epoch);

ALTER TABLE ci_snapshots ADD COLUMN authorization_fingerprint TEXT;

ALTER TABLE review_jobs ADD COLUMN evidence_epoch TEXT;
ALTER TABLE review_jobs ADD COLUMN request_epoch TEXT;
ALTER TABLE review_jobs ADD COLUMN ci_fingerprint TEXT;
ALTER TABLE review_jobs ADD COLUMN policy_digest TEXT;
ALTER TABLE review_jobs ADD COLUMN completion_code TEXT;
ALTER TABLE review_jobs ADD COLUMN retry_not_before TEXT;
CREATE INDEX review_jobs_evidence_epoch ON review_jobs(repository_id, pull_request_number, head_sha, evidence_epoch, state);

ALTER TABLE review_runs ADD COLUMN outcome_kind TEXT;
ALTER TABLE review_runs ADD COLUMN outcome_code TEXT;
ALTER TABLE review_runs ADD COLUMN evidence_epoch TEXT;
ALTER TABLE review_runs ADD COLUMN request_epoch TEXT;
ALTER TABLE review_runs ADD COLUMN ci_fingerprint TEXT;
ALTER TABLE review_runs ADD COLUMN phase TEXT;

ALTER TABLE action_reservations ADD COLUMN evidence_epoch TEXT;
CREATE INDEX action_reservations_reconciliation ON action_reservations(state, repository_id, pull_request_number, head_sha);

CREATE TABLE review_publication_intents (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  review_config_id TEXT NOT NULL,
  policy_digest TEXT,
  evidence_epoch TEXT NOT NULL,
  request_epoch TEXT,
  ci_fingerprint TEXT,
  action_key TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('CHANGES_REQUESTED', 'APPROVED')),
  body TEXT NOT NULL,
  job_id TEXT REFERENCES review_jobs(id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING', 'COMPLETED', 'RELEASED')),
  detail_json TEXT,
  last_error TEXT,
  retry_not_before TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, action_key, evidence_epoch)
);
CREATE INDEX review_publication_intents_reconcile ON review_publication_intents(state, retry_not_before, updated_at);
CREATE INDEX review_publication_intents_job ON review_publication_intents(job_id, evidence_epoch, state);
`,
  },
  {
    version: 33,
    sql: `
ALTER TABLE review_publication_intents ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0);
ALTER TABLE review_publication_intents ADD COLUMN retry_limit INTEGER NOT NULL DEFAULT 3 CHECK (retry_limit > 0 AND retry_limit <= 20);
CREATE INDEX review_publication_intents_retry ON review_publication_intents(state, retry_count, retry_not_before, updated_at);
`,
  },
  {
    version: 34,
    sql: `
CREATE TABLE review_publication_intents_v34 (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  review_config_id TEXT NOT NULL,
  policy_digest TEXT,
  evidence_epoch TEXT NOT NULL,
  request_epoch TEXT,
  ci_fingerprint TEXT,
  action_key TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('CHANGES_REQUESTED', 'APPROVED')),
  body TEXT NOT NULL,
  job_id TEXT REFERENCES review_jobs(id) ON DELETE SET NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING', 'COMPLETED', 'RELEASED')),
  detail_json TEXT,
  last_error TEXT,
  retry_not_before TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  retry_limit INTEGER NOT NULL DEFAULT 3 CHECK (retry_limit > 0 AND retry_limit <= 20),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(repository_id, pull_request_number, head_sha, action_key, evidence_epoch, job_id)
);
INSERT INTO review_publication_intents_v34
  SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest,
    evidence_epoch, request_epoch, ci_fingerprint, action_key, verdict, body, job_id, state, detail_json,
    last_error, retry_not_before, retry_count, retry_limit, created_at, updated_at, completed_at
  FROM review_publication_intents;
DROP TABLE review_publication_intents;
ALTER TABLE review_publication_intents_v34 RENAME TO review_publication_intents;
CREATE INDEX review_publication_intents_reconcile ON review_publication_intents(state, retry_not_before, updated_at);
CREATE INDEX review_publication_intents_job ON review_publication_intents(job_id, evidence_epoch, state);
CREATE INDEX review_publication_intents_retry ON review_publication_intents(state, retry_count, retry_not_before, updated_at);
`,
  },
  {
    version: 35,
    sql: `
ALTER TABLE repositories ADD COLUMN use_webhook INTEGER NOT NULL DEFAULT 0 CHECK (use_webhook IN (0, 1));
ALTER TABLE repositories ADD COLUMN ci_source TEXT NOT NULL DEFAULT 'rest_check_runs' CHECK (ci_source IN ('rest_check_runs', 'graphql_status_check_rollup'));
ALTER TABLE repositories ADD COLUMN webhook_state TEXT NOT NULL DEFAULT 'disabled' CHECK (webhook_state IN ('disabled', 'enabling', 'enabled', 'enable_retry', 'disabling', 'cleanup_pending'));
ALTER TABLE repositories ADD COLUMN webhook_last_error TEXT;
ALTER TABLE repositories ADD COLUMN webhook_attempts INTEGER NOT NULL DEFAULT 0 CHECK (webhook_attempts >= 0 AND webhook_attempts <= 20);
ALTER TABLE repositories ADD COLUMN webhook_next_attempt_at TEXT;
UPDATE repositories
  SET use_webhook = 0,
      ci_source = COALESCE(ci_source, 'rest_check_runs'),
      webhook_state = CASE WHEN webhook_id IS NULL THEN 'disabled' ELSE 'cleanup_pending' END
  WHERE use_webhook = 0;
CREATE INDEX IF NOT EXISTS repositories_webhook_convergence ON repositories(use_webhook, webhook_state, webhook_next_attempt_at, updated_at);
`,
  },
  {
    version: 36,
    sql: `
WITH eligible_jobs AS (
  SELECT j.id, j.repository_id, j.pull_request_number, j.head_sha, j.base_sha
  FROM review_jobs AS j
  WHERE j.state = 'FAILED'
    AND j.completion_code = 'controller_lanes_exhausted'
    AND j.publication_committed_at IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM review_publication_intents AS p
      WHERE (p.job_id = j.id OR (p.job_id IS NULL AND p.repository_id = j.repository_id AND p.pull_request_number = j.pull_request_number AND p.head_sha = j.head_sha))
        AND p.state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING', 'COMPLETED')
    )
    AND NOT EXISTS (
      SELECT 1
      FROM action_reservations AS a
      WHERE (a.job_id = j.id OR (a.job_id IS NULL AND a.repository_id = j.repository_id AND a.pull_request_number = j.pull_request_number AND a.head_sha = j.head_sha))
        AND a.state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED')
    )
), session_candidates AS (
  SELECT j.id AS job_id, s.id AS session_id, s.generation, s.updated_at,
    CASE WHEN s.job_id = j.id THEN 1 ELSE 0 END AS owned
  FROM eligible_jobs AS j
  JOIN review_sessions AS s
    ON s.job_id = j.id
    OR (s.job_id IS NULL AND s.repository_id = j.repository_id AND s.pull_request_number = j.pull_request_number AND s.head_sha = j.head_sha AND s.base_sha = j.base_sha)
), latest_lane_rows AS (
  SELECT c.job_id, c.session_id, c.generation, a.id, a.lane, a.state, a.terminal_json, a.error,
    ROW_NUMBER() OVER (PARTITION BY c.job_id, c.session_id, c.generation, a.lane ORDER BY a.attempt DESC, a.updated_at DESC, a.rowid DESC) AS lane_rank
  FROM session_candidates AS c
  JOIN review_lane_allocations AS a ON a.session_id = c.session_id AND a.generation = c.generation
), latest_lane_diagnostics AS (
  SELECT l.*,
    lower(COALESCE(json_extract(l.terminal_json, '$.rootCause'), '') || ' ' || COALESCE(json_extract(l.terminal_json, '$.evidence'), '') || ' ' || COALESCE(json_extract(l.terminal_json, '$.error'), '') || ' ' || COALESCE(l.error, '')) AS evidence_text
  FROM latest_lane_rows AS l
  WHERE l.lane_rank = 1
), complete_generations AS (
  SELECT job_id, session_id, generation
  FROM latest_lane_diagnostics
  GROUP BY job_id, session_id, generation
  HAVING COUNT(*) = 5
    AND COUNT(DISTINCT lane) = 5
    AND SUM(CASE
      WHEN state = 'FAILED'
        AND json_valid(terminal_json) = 1
        AND json_type(terminal_json, '$.category') = 'text'
        AND json_extract(terminal_json, '$.category') = 'transport_error'
        AND json_type(terminal_json, '$.rootError') = 'text'
        AND json_extract(terminal_json, '$.rootError') = 'lane context contains a non-JSON value'
        AND json_type(terminal_json, '$.retryable') = 'false'
        AND (json_type(terminal_json, '$.legacySignature') IS NULL OR json_extract(terminal_json, '$.legacySignature') = 'lane_context_undefined_field_v1')
        AND evidence_text NOT LIKE '%401%'
        AND evidence_text NOT LIKE '%403%'
        AND evidence_text NOT LIKE '%unauthoriz%'
        AND evidence_text NOT LIKE '%forbidden%'
        AND evidence_text NOT LIKE '%credential%'
        AND evidence_text NOT LIKE '%auth%'
        AND evidence_text NOT LIKE '%api key%'
        AND evidence_text NOT LIKE '%api_key%'
        AND evidence_text NOT LIKE '%apikey%'
        AND evidence_text NOT LIKE '%token expired%'
        AND evidence_text NOT LIKE '%schema%'
        AND evidence_text NOT LIKE '%protocol%'
        AND evidence_text NOT LIKE '%sandbox%'
      THEN 1 ELSE 0 END) = 5
), owned_latest AS (
  SELECT job_id, session_id, generation
  FROM (
    SELECT c.job_id, c.session_id, c.generation,
      ROW_NUMBER() OVER (PARTITION BY c.job_id ORDER BY c.generation DESC, c.updated_at DESC, c.session_id DESC) AS session_rank
    FROM session_candidates AS c
    WHERE c.owned = 1
  )
  WHERE session_rank = 1
), detached_latest_complete AS (
  SELECT c.job_id, c.session_id, c.generation
  FROM (
    SELECT g.job_id, g.session_id, g.generation,
      ROW_NUMBER() OVER (PARTITION BY g.job_id ORDER BY g.generation DESC, g.session_id DESC) AS generation_rank
    FROM complete_generations AS g
    JOIN session_candidates AS c ON c.job_id = g.job_id AND c.session_id = g.session_id AND c.generation = g.generation
    WHERE c.owned = 0
      AND NOT EXISTS (SELECT 1 FROM owned_latest AS o WHERE o.job_id = g.job_id)
  ) AS c
  WHERE generation_rank = 1
), target_generations AS (
  SELECT o.job_id, o.session_id, o.generation
  FROM owned_latest AS o
  JOIN complete_generations AS g ON g.job_id = o.job_id AND g.session_id = o.session_id AND g.generation = o.generation
  UNION ALL
  SELECT job_id, session_id, generation FROM detached_latest_complete
), target_allocations AS (
  SELECT l.id
  FROM latest_lane_diagnostics AS l
  JOIN target_generations AS g ON g.job_id = l.job_id AND g.session_id = l.session_id AND g.generation = l.generation
)
UPDATE review_lane_allocations
SET terminal_json = json_set(terminal_json, '$.legacySignature', 'lane_context_undefined_field_v1')
WHERE id IN (SELECT id FROM target_allocations);
`,
  },
  {
    version: 37,
    sql: `
-- The product identity is repository + pull request, not the five-field
-- evidence signature used to retain historical jobs. Reconcile legacy
-- duplicates before installing the live-row invariant.
CREATE TEMP TABLE dashboard_live_job_losers AS
SELECT id
FROM (
  SELECT jobs.id,
    ROW_NUMBER() OVER (
      PARTITION BY jobs.repository_id, jobs.pull_request_number
      ORDER BY CASE WHEN jobs.publication_committed_at IS NOT NULL THEN 0 ELSE 1 END,
        jobs.requested_at DESC, jobs.rowid DESC, jobs.id DESC
    ) AS live_rank
  FROM review_jobs AS jobs
  WHERE jobs.state IN ('QUEUED', 'RUNNING')
)
WHERE live_rank > 1;

UPDATE review_lane_allocations
SET state = 'CANCELLED', error = 'superseded_live_job', lease_token = NULL,
    lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP,
    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
WHERE session_id IN (
  SELECT id FROM review_sessions WHERE job_id IN (SELECT id FROM dashboard_live_job_losers)
)
AND state IN ('ALLOCATED', 'RUNNING');

UPDATE review_sessions
SET state = 'CANCELLED', cancellation_reason = 'superseded_live_job',
    updated_at = CURRENT_TIMESTAMP, finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
WHERE job_id IN (SELECT id FROM dashboard_live_job_losers)
  AND state IN ('ADMITTED', 'SYNTHESIZING');

UPDATE review_runs
SET state = 'CANCELLED', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
    error = 'superseded_live_job', outcome_kind = 'claim_cancelled',
    outcome_code = 'head_changed', phase = 'admission'
WHERE job_id IN (SELECT id FROM dashboard_live_job_losers)
  AND state = 'RUNNING';

UPDATE review_jobs
SET state = 'CANCELLED', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
    error = 'superseded_live_job', completion_code = 'head_changed',
    heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
WHERE id IN (SELECT id FROM dashboard_live_job_losers);

INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
SELECT lower(hex(randomblob(16))), jobs.repository_id, 'review.live_constraint', jobs.id,
  json_object('outcome', 'migration_superseded_live_job', 'jobId', jobs.id), CURRENT_TIMESTAMP,
  'review.live_constraint:migration:' || jobs.id
FROM review_jobs AS jobs
WHERE jobs.id IN (SELECT id FROM dashboard_live_job_losers)
ON CONFLICT DO NOTHING;

DROP TABLE dashboard_live_job_losers;
CREATE UNIQUE INDEX review_jobs_one_live_per_pull_request
  ON review_jobs(repository_id, pull_request_number)
  WHERE state IN ('QUEUED', 'RUNNING');
`,
  },
  {
    version: 38,
    sql: "ALTER TABLE review_jobs ADD COLUMN request_authority TEXT NOT NULL DEFAULT 'assignment' CHECK (request_authority IN ('assignment', 'manual'));",
  },
  {
    version: 39,
    sql: `CREATE TABLE pull_request_metadata (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  author_login TEXT NOT NULL CHECK (length(author_login) > 0),
  observed_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, pull_request_number)
);`,
  },
  {
    version: 40,
    sql: `CREATE TABLE review_description_snapshots (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL COLLATE NOCASE,
  base_sha TEXT NOT NULL COLLATE NOCASE,
  observed_description_digest TEXT NOT NULL CHECK (length(observed_description_digest) = 64 AND observed_description_digest NOT GLOB '*[^0-9A-Fa-f]*'),
  projection_digest TEXT NOT NULL CHECK (length(projection_digest) = 64 AND projection_digest NOT GLOB '*[^0-9A-Fa-f]*'),
  projection_json TEXT NOT NULL CHECK (length(CAST(projection_json AS BLOB)) <= 65536),
  observed_at TEXT NOT NULL,
  PRIMARY KEY(repository_id, pull_request_number, head_sha, base_sha, observed_description_digest)
);
CREATE INDEX review_description_snapshots_current ON review_description_snapshots(repository_id, pull_request_number, head_sha, observed_at DESC);`,
  },
  {
    version: 41,
    sql: `
ALTER TABLE review_jobs ADD COLUMN observed_description_digest TEXT
  CHECK (observed_description_digest IS NULL OR (length(observed_description_digest) = 64 AND observed_description_digest NOT GLOB '*[^0-9a-fA-F]*'));
ALTER TABLE review_jobs ADD COLUMN projection_digest TEXT
  CHECK (projection_digest IS NULL OR (length(projection_digest) = 64 AND projection_digest NOT GLOB '*[^0-9a-fA-F]*'));
`,
  },
  {
    version: 42,
    sql: `
ALTER TABLE action_reservations ADD COLUMN observed_description_digest TEXT
  CHECK (observed_description_digest IS NULL OR (length(observed_description_digest) = 64 AND observed_description_digest NOT GLOB '*[^0-9a-fA-F]*'));
ALTER TABLE action_reservations ADD COLUMN projection_digest TEXT
  CHECK (projection_digest IS NULL OR (length(projection_digest) = 64 AND projection_digest NOT GLOB '*[^0-9a-fA-F]*'));
ALTER TABLE action_reservations ADD COLUMN description_snapshot_key TEXT;

ALTER TABLE review_publication_intents ADD COLUMN observed_description_digest TEXT
  CHECK (observed_description_digest IS NULL OR (length(observed_description_digest) = 64 AND observed_description_digest NOT GLOB '*[^0-9a-fA-F]*'));
ALTER TABLE review_publication_intents ADD COLUMN projection_digest TEXT
  CHECK (projection_digest IS NULL OR (length(projection_digest) = 64 AND projection_digest NOT GLOB '*[^0-9a-fA-F]*'));
ALTER TABLE review_publication_intents ADD COLUMN description_snapshot_key TEXT;
`,
  },
  {
    version: 43,
    sql: `
-- Legacy rows written before description identity was sealed must never be
-- claimed or retried as current work.  Keep publication-boundary evidence
-- intact so marker reconciliation remains read-only and conservative.
CREATE TEMP TABLE legacy_unsealed_jobs AS
SELECT jobs.id
FROM review_jobs AS jobs
WHERE jobs.state IN ('QUEUED', 'RUNNING', 'FAILED')
  AND jobs.publication_committed_at IS NULL
  AND (
    jobs.observed_description_digest IS NULL
    OR length(jobs.observed_description_digest) <> 64
    OR jobs.observed_description_digest GLOB '*[^0-9a-fA-F]*'
    OR jobs.observed_description_digest <> lower(jobs.observed_description_digest)
    OR jobs.projection_digest IS NULL
    OR length(jobs.projection_digest) <> 64
    OR jobs.projection_digest GLOB '*[^0-9a-fA-F]*'
    OR jobs.projection_digest <> lower(jobs.projection_digest)
  );

UPDATE review_lane_allocations
SET state = 'CANCELLED', error = 'description_changed',
    lease_token = NULL, lease_expires_at = NULL,
    updated_at = CURRENT_TIMESTAMP,
    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
WHERE session_id IN (
  SELECT sessions.id FROM review_sessions AS sessions
  WHERE sessions.job_id IN (SELECT id FROM legacy_unsealed_jobs)
)
AND state IN ('ALLOCATED', 'RUNNING');

UPDATE review_sessions
SET state = 'CANCELLED', cancellation_reason = 'description_changed',
    updated_at = CURRENT_TIMESTAMP,
    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
WHERE job_id IN (SELECT id FROM legacy_unsealed_jobs)
  AND state IN ('ADMITTED', 'SYNTHESIZING');

UPDATE review_runs
SET state = 'CANCELLED', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
    error = 'description_changed', outcome_kind = 'claim_cancelled',
    outcome_code = 'description_changed', phase = 'admission'
WHERE state = 'RUNNING'
  AND job_id IN (SELECT id FROM legacy_unsealed_jobs);

UPDATE review_jobs
SET state = CASE WHEN state IN ('QUEUED', 'RUNNING') THEN 'CANCELLED' ELSE state END,
    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
    error = 'description_changed', completion_code = 'description_changed',
    heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
WHERE id IN (SELECT id FROM legacy_unsealed_jobs);

DROP TABLE legacy_unsealed_jobs;

UPDATE action_reservations
SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL,
    claim_token = NULL,
    detail_json = json_object('phase', 'recovery', 'code', 'description_changed')
WHERE state = 'RESERVED'
  AND (
    observed_description_digest IS NULL
    OR length(observed_description_digest) <> 64
    OR observed_description_digest GLOB '*[^0-9a-fA-F]*'
    OR observed_description_digest <> lower(observed_description_digest)
    OR projection_digest IS NULL
    OR length(projection_digest) <> 64
    OR projection_digest GLOB '*[^0-9a-fA-F]*'
    OR projection_digest <> lower(projection_digest)
    OR description_snapshot_key IS NULL
    OR length(description_snapshot_key) = 0
    OR description_snapshot_key NOT LIKE '%' || observed_description_digest
  );

UPDATE review_publication_intents
SET state = 'RELEASED',
    detail_json = json_object('phase', 'recovery', 'code', 'description_changed'),
    last_error = 'description_changed', retry_not_before = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE state IN ('PENDING', 'DEFERRED')
  AND (
    observed_description_digest IS NULL
    OR length(observed_description_digest) <> 64
    OR observed_description_digest GLOB '*[^0-9a-fA-F]*'
    OR observed_description_digest <> lower(observed_description_digest)
    OR projection_digest IS NULL
    OR length(projection_digest) <> 64
    OR projection_digest GLOB '*[^0-9a-fA-F]*'
    OR projection_digest <> lower(projection_digest)
    OR description_snapshot_key IS NULL
    OR length(description_snapshot_key) = 0
    OR description_snapshot_key NOT LIKE '%' || observed_description_digest
    OR EXISTS (
      SELECT 1 FROM review_jobs AS jobs
      WHERE jobs.id = review_publication_intents.job_id
        AND (
          jobs.observed_description_digest IS NULL
          OR length(jobs.observed_description_digest) <> 64
          OR jobs.observed_description_digest GLOB '*[^0-9a-fA-F]*'
          OR jobs.observed_description_digest <> lower(jobs.observed_description_digest)
          OR jobs.projection_digest IS NULL
          OR length(jobs.projection_digest) <> 64
          OR jobs.projection_digest GLOB '*[^0-9a-fA-F]*'
          OR jobs.projection_digest <> lower(jobs.projection_digest)
        )
    )
  );
`,
  },
  {
    version: 44,
    sql: `
-- Legacy AMBIGUOUS publication rows without sealed description identity are
-- retained as forensic evidence but quarantined from automatic reconciliation.
-- Do not release them: that would claim the external mutation was absent.
UPDATE action_reservations
SET heartbeat_at = NULL,
    lease_expires_at = NULL,
    claim_token = NULL,
    detail_json = json_set(
  CASE
    WHEN json_valid(detail_json) = 1 THEN
      CASE WHEN json_type(detail_json) = 'object' THEN detail_json ELSE json_object('legacy_detail_json', detail_json) END
    ELSE json_object('legacy_detail_json', detail_json)
  END,
  '$.phase', 'recovery',
  '$.code', 'legacy_publication_unprovable',
  '$.reconciliation', 'quarantined'
)
WHERE state = 'AMBIGUOUS'
  AND (
    observed_description_digest IS NULL
    OR length(observed_description_digest) <> 64
    OR observed_description_digest GLOB '*[^0-9a-fA-F]*'
    OR observed_description_digest <> lower(observed_description_digest)
    OR projection_digest IS NULL
    OR length(projection_digest) <> 64
    OR projection_digest GLOB '*[^0-9a-fA-F]*'
    OR projection_digest <> lower(projection_digest)
    OR description_snapshot_key IS NULL
    OR length(description_snapshot_key) = 0
    OR description_snapshot_key NOT LIKE '%' || observed_description_digest
  );

UPDATE review_publication_intents
SET detail_json = json_set(
  CASE
    WHEN json_valid(detail_json) = 1 THEN
      CASE WHEN json_type(detail_json) = 'object' THEN detail_json ELSE json_object('legacy_detail_json', detail_json) END
    ELSE json_object('legacy_detail_json', detail_json)
  END,
  '$.phase', 'recovery',
  '$.code', 'legacy_publication_unprovable',
  '$.reconciliation', 'quarantined'
),
    retry_not_before = NULL
WHERE state = 'AMBIGUOUS'
  AND (
    observed_description_digest IS NULL
    OR length(observed_description_digest) <> 64
    OR observed_description_digest GLOB '*[^0-9a-fA-F]*'
    OR observed_description_digest <> lower(observed_description_digest)
    OR projection_digest IS NULL
    OR length(projection_digest) <> 64
    OR projection_digest GLOB '*[^0-9a-fA-F]*'
    OR description_snapshot_key IS NULL
    OR length(description_snapshot_key) = 0
    OR description_snapshot_key NOT LIKE '%' || observed_description_digest
  );
`,
  },
  {
    version: 45,
    sql: `
-- G003 native review tree state. Legacy terminal history remains untouched;
-- nonterminal legacy controller rows are drained into a closed migration state.
UPDATE review_jobs
SET state = 'CANCELLED',
    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
    error = 'orchestration_migration',
    completion_code = 'orchestration_migration',
    retry_not_before = NULL,
    heartbeat_at = NULL,
    lease_expires_at = NULL,
    claim_token = NULL
WHERE state IN ('QUEUED','RUNNING');
UPDATE review_runs
SET state = 'CANCELLED',
    finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
    error = 'orchestration_migration',
    outcome_kind = 'operator_stopped',
    outcome_code = 'orchestration_migration',
    phase = 'operator'
WHERE state = 'RUNNING';
UPDATE review_publication_intents
SET state = 'RELEASED',
    last_error = 'orchestration_migration',
    retry_not_before = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE state IN ('PENDING','DEFERRED');
UPDATE action_reservations
SET state = 'RELEASED',
    lease_expires_at = NULL
WHERE state = 'RESERVED';
CREATE TABLE review_agent_trees_v2 (
  id TEXT PRIMARY KEY CHECK (length(CAST(id AS BLOB)) <= 256),
  authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64 AND authority_digest NOT GLOB '*[^0-9a-f]*' AND authority_digest = lower(authority_digest)),
  repository_id TEXT NOT NULL CHECK (length(CAST(repository_id AS BLOB)) <= 256) REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) IN (40,64) AND head_sha NOT GLOB '*[^0-9a-f]*' AND head_sha = lower(head_sha)),
  base_sha TEXT NOT NULL CHECK (length(base_sha) IN (40,64) AND base_sha NOT GLOB '*[^0-9a-f]*' AND base_sha = lower(base_sha)),
  preset_id TEXT NOT NULL CHECK (length(CAST(preset_id AS BLOB)) <= 256),
  review_config_id TEXT NOT NULL CHECK (length(CAST(review_config_id AS BLOB)) <= 256),
  policy_digest TEXT CHECK (policy_digest IS NULL OR (length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*' AND policy_digest = lower(policy_digest))),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  state TEXT NOT NULL CHECK (state IN ('ADMITTED','RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING','COMPLETED','FAILED','CANCELLED')),
  master_session_id TEXT,
  state_path TEXT,
  lease_token TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_expires_at TEXT,
  accepted_synthesis_digest TEXT CHECK (accepted_synthesis_digest IS NULL OR (length(accepted_synthesis_digest) = 64 AND accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*' AND accepted_synthesis_digest = lower(accepted_synthesis_digest))),
  publication_intent_id TEXT,
  failure_code TEXT CHECK (failure_code IS NULL OR length(CAST(failure_code AS BLOB)) <= 128),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (state = 'ADMITTED' OR (master_session_id IS NOT NULL AND state_path IS NOT NULL)),
  CHECK (state IN ('ADMITTED','RUNNING','SYNTHESIS_READY','SYNTHESIZING') OR lease_token IS NULL),
  CHECK (state IN ('FINALIZING','COMPLETED') OR publication_intent_id IS NULL),
  CHECK (state IN ('FINALIZING','COMPLETED') OR accepted_synthesis_digest IS NULL),
  CHECK (state NOT IN ('FINALIZING','COMPLETED') OR (publication_intent_id IS NOT NULL AND accepted_synthesis_digest IS NOT NULL)),
  CHECK (state NOT IN ('FAILED','CANCELLED') OR failure_code IS NOT NULL)
);
CREATE UNIQUE INDEX review_agent_trees_v2_authority_live ON review_agent_trees_v2(authority_digest)
  WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED');
CREATE INDEX review_agent_trees_v2_recovery ON review_agent_trees_v2(state, lease_expires_at, updated_at);

CREATE TABLE review_tree_attempt_batches_v2 (
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (length(CAST(idempotency_key AS BLOB)) <= 256),
  request_json TEXT NOT NULL CHECK (json_valid(request_json) = 1 AND length(CAST(request_json AS BLOB)) <= 4096),
  descriptors_json TEXT NOT NULL CHECK (json_valid(descriptors_json) = 1 AND length(CAST(descriptors_json AS BLOB)) <= 65536),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tree_id, idempotency_key)
);

CREATE TABLE review_lane_attempts_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')),
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts > 0 AND max_attempts <= 20),
  state TEXT NOT NULL CHECK (state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL','CHECKPOINTED','RETRYABLE','EXHAUSTED','CANCELLED')),
  child_session_id TEXT,
  task_id TEXT,
  launch_nonce TEXT NOT NULL,
  checkpoint_key TEXT NOT NULL,
  descriptor_expires_at TEXT NOT NULL,
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*' AND descriptor_digest = lower(descriptor_digest)),
  lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0),
  lease_expires_at TEXT,
  failure_class TEXT,
  artifact_digest TEXT CHECK (artifact_digest IS NULL OR (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest))),
  terminal_status TEXT CHECK (terminal_status IS NULL OR terminal_status IN ('COMPLETE','INCONCLUSIVE','FAILED','CANCELLED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (state NOT IN ('BOUND','RUNNING','TERMINAL') OR (child_session_id IS NOT NULL AND task_id IS NOT NULL)),
  CHECK (child_session_id IS NULL OR length(CAST(child_session_id AS BLOB)) <= 256),
  CHECK (task_id IS NULL OR length(CAST(task_id AS BLOB)) <= 256),
  CHECK (state IN ('ALLOCATED','BOUND','RUNNING') OR lease_expires_at IS NULL),
  CHECK (state IN ('TERMINAL','RETRYABLE','EXHAUSTED','CANCELLED') OR failure_class IS NULL)
);
CREATE UNIQUE INDEX review_lane_attempts_v2_identity ON review_lane_attempts_v2(tree_id, lane, attempt);
CREATE UNIQUE INDEX review_lane_attempts_v2_live_lane ON review_lane_attempts_v2(tree_id, lane)
  WHERE state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL');
CREATE UNIQUE INDEX review_lane_attempts_v2_nonce ON review_lane_attempts_v2(launch_nonce);
CREATE UNIQUE INDEX review_lane_attempts_v2_checkpoint ON review_lane_attempts_v2(checkpoint_key);
CREATE INDEX review_lane_attempts_v2_recovery ON review_lane_attempts_v2(state, lease_expires_at, updated_at);

CREATE TABLE review_lane_artifacts_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')),
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  status TEXT NOT NULL CHECK (status IN ('COMPLETE','INCONCLUSIVE','FAILED','CANCELLED')),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  output_digest TEXT NOT NULL CHECK (length(output_digest) = 64 AND output_digest NOT GLOB '*[^0-9a-f]*' AND output_digest = lower(output_digest)),
  findings_json TEXT NOT NULL CHECK (length(CAST(findings_json AS BLOB)) <= 65536),
  limitations_json TEXT NOT NULL CHECK (length(CAST(limitations_json AS BLOB)) <= 32768),
  coverage_proof_json TEXT NOT NULL CHECK (length(CAST(coverage_proof_json AS BLOB)) <= 32768),
  coverage_proof_digest TEXT NOT NULL CHECK (length(coverage_proof_digest) = 64 AND coverage_proof_digest NOT GLOB '*[^0-9a-f]*' AND coverage_proof_digest = lower(coverage_proof_digest)),
  irc_digest TEXT NOT NULL CHECK (length(irc_digest) = 64 AND irc_digest NOT GLOB '*[^0-9a-f]*' AND irc_digest = lower(irc_digest)),
  terminal_sdk_session_id TEXT NOT NULL CHECK (length(CAST(terminal_sdk_session_id AS BLOB)) <= 256),
  terminal_task_id TEXT NOT NULL CHECK (length(CAST(terminal_task_id AS BLOB)) <= 256),
  checkpoint_key TEXT NOT NULL,
  artifact_digest TEXT NOT NULL CHECK (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest)),
  canonical_json TEXT NOT NULL CHECK (length(CAST(canonical_json AS BLOB)) <= 1048576),
  created_at TEXT NOT NULL,
  UNIQUE(tree_id, lane, attempt)
);
CREATE UNIQUE INDEX review_lane_artifacts_v2_complete ON review_lane_artifacts_v2(tree_id, lane)
  WHERE status = 'COMPLETE';
CREATE TRIGGER review_lane_artifacts_v2_complete_immutable
BEFORE UPDATE ON review_lane_artifacts_v2
WHEN OLD.status = 'COMPLETE'
BEGIN SELECT RAISE(ABORT, 'COMPLETE lane artifact is immutable'); END;
CREATE TRIGGER review_lane_artifacts_v2_complete_no_delete
BEFORE DELETE ON review_lane_artifacts_v2
WHEN OLD.status = 'COMPLETE'
BEGIN SELECT RAISE(ABORT, 'COMPLETE lane artifact is immutable'); END;

CREATE TABLE review_tree_retry_permits_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')),
  prior_attempt_id TEXT NOT NULL REFERENCES review_lane_attempts_v2(id) ON DELETE CASCADE,
  prior_artifact_digest TEXT NOT NULL CHECK (length(prior_artifact_digest) = 64 AND prior_artifact_digest NOT GLOB '*[^0-9a-f]*' AND prior_artifact_digest = lower(prior_artifact_digest)),
  failure_class TEXT NOT NULL,
  descriptor_json TEXT NOT NULL CHECK (length(CAST(descriptor_json AS BLOB)) <= 4096),
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*' AND descriptor_digest = lower(descriptor_digest)),
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(tree_id, prior_attempt_id)
);

CREATE TABLE review_synthesis_attempts_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0 AND attempt <= 2),
  max_attempts INTEGER NOT NULL DEFAULT 2 CHECK (max_attempts = 2),
  state TEXT NOT NULL CHECK (state IN ('ALLOCATED','SUBMITTED','ACCEPTED','REJECTED','EXHAUSTED')),
  candidate_digest TEXT CHECK (candidate_digest IS NULL OR (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*' AND candidate_digest = lower(candidate_digest))),
  accepted_digest TEXT CHECK (accepted_digest IS NULL OR (length(accepted_digest) = 64 AND accepted_digest NOT GLOB '*[^0-9a-f]*' AND accepted_digest = lower(accepted_digest))),
  rejection_code TEXT CHECK (rejection_code IS NULL OR rejection_code IN ('schema_invalid','evidence_digest_mismatch','axis_verdict_mismatch','summary_binding_mismatch','stale_authority','sdk_protocol_failure')),
  candidate_json TEXT CHECK (candidate_json IS NULL OR (json_valid(candidate_json) = 1 AND length(CAST(candidate_json AS BLOB)) <= 262144)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tree_id, attempt),
  UNIQUE(tree_id, candidate_digest)
);
CREATE UNIQUE INDEX review_synthesis_attempts_v2_live ON review_synthesis_attempts_v2(tree_id)
  WHERE state IN ('ALLOCATED','SUBMITTED');

CREATE TABLE review_tree_publication_intents_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64 AND authority_digest NOT GLOB '*[^0-9a-f]*' AND authority_digest = lower(authority_digest)),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  accepted_synthesis_digest TEXT NOT NULL CHECK (length(accepted_synthesis_digest) = 64 AND accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*' AND accepted_synthesis_digest = lower(accepted_synthesis_digest)),
  evidence_epoch TEXT NOT NULL,
  request_epoch TEXT,
  ci_fingerprint TEXT,
  description_identity_json TEXT,
  action_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING','COMPLETED','RELEASED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tree_id),
  UNIQUE(action_key)
);
CREATE TRIGGER review_agent_trees_v2_publication_binding
BEFORE UPDATE OF state ON review_agent_trees_v2
WHEN NEW.state IN ('FINALIZING','COMPLETED')
  AND NOT EXISTS (
    SELECT 1 FROM review_tree_publication_intents_v2 i
    WHERE i.id = NEW.publication_intent_id
      AND i.tree_id = NEW.id
      AND i.authority_digest = NEW.authority_digest
      AND i.snapshot_digest = NEW.snapshot_digest
      AND i.accepted_synthesis_digest = NEW.accepted_synthesis_digest
      AND (NEW.state <> 'COMPLETED' OR i.state = 'COMPLETED')
  )
BEGIN
  SELECT RAISE(ABORT, 'review tree publication intent does not match tree identity');
END;

-- Preserve terminal legacy evidence, but prevent the old orchestration engine
-- from owning a row after the v2 cutover.
CREATE TABLE review_tree_migration_drain_v2 (
  id TEXT PRIMARY KEY,
  legacy_session_id TEXT NOT NULL UNIQUE,
  observed_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING','DRAINED')),
  detail_json TEXT NOT NULL
);
INSERT OR IGNORE INTO review_tree_migration_drain_v2 (id, legacy_session_id, observed_at, state, detail_json)
SELECT lower(hex(randomblob(16))), id, CURRENT_TIMESTAMP, 'DRAINED', json_object('reason', 'orchestration_migration')
FROM review_sessions
WHERE state IN ('ADMITTED','SYNTHESIZING');
UPDATE review_lane_allocations
SET state = 'CANCELLED', error = COALESCE(error, 'orchestration_migration'),
    lease_token = NULL, lease_expires_at = NULL,
    updated_at = CURRENT_TIMESTAMP, finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
WHERE state IN ('ALLOCATED','RUNNING');
UPDATE review_sessions
SET state = 'CANCELLED', cancellation_reason = COALESCE(cancellation_reason, 'orchestration_migration'),
    updated_at = CURRENT_TIMESTAMP, finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
WHERE state IN ('ADMITTED','SYNTHESIZING');
`,
  },
  {
    version: 46,
    sql: `
ALTER TABLE review_agent_trees_v2 ADD COLUMN engine_digest TEXT
  CHECK (engine_digest IS NULL OR (length(engine_digest) = 64 AND engine_digest NOT GLOB '*[^0-9a-f]*' AND engine_digest = lower(engine_digest)));
`,
  },
  {
    version: 47,
    sql: `
DROP TRIGGER review_agent_trees_v2_publication_binding;
ALTER TABLE review_tree_publication_intents_v2 RENAME TO review_tree_publication_intents_v2_old;
CREATE TABLE review_tree_publication_intents_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64 AND authority_digest NOT GLOB '*[^0-9a-f]*' AND authority_digest = lower(authority_digest)),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  accepted_synthesis_digest TEXT NOT NULL CHECK (length(accepted_synthesis_digest) = 64 AND accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*' AND accepted_synthesis_digest = lower(accepted_synthesis_digest)),
  evidence_epoch TEXT NOT NULL,
  request_epoch TEXT,
  ci_fingerprint TEXT,
  description_identity_json TEXT,
  action_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING','COMPLETED','RELEASED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tree_id)
);
INSERT INTO review_tree_publication_intents_v2
  SELECT * FROM review_tree_publication_intents_v2_old;
DROP TABLE review_tree_publication_intents_v2_old;
CREATE UNIQUE INDEX review_tree_publication_intents_v2_live_action
  ON review_tree_publication_intents_v2(action_key) WHERE state <> 'RELEASED';
CREATE TRIGGER review_agent_trees_v2_publication_binding
BEFORE UPDATE OF state ON review_agent_trees_v2
WHEN NEW.state IN ('FINALIZING','COMPLETED')
  AND NOT EXISTS (
    SELECT 1 FROM review_tree_publication_intents_v2 i
    WHERE i.id = NEW.publication_intent_id
      AND i.tree_id = NEW.id
      AND i.authority_digest = NEW.authority_digest
      AND i.snapshot_digest = NEW.snapshot_digest
      AND i.accepted_synthesis_digest = NEW.accepted_synthesis_digest
      AND (NEW.state <> 'COMPLETED' OR i.state = 'COMPLETED')
  )
BEGIN
  SELECT RAISE(ABORT, 'review tree publication intent does not match tree identity');
END;
`,
  },
  {
    version: 48,
    sql: `
CREATE TABLE completed_review_card_dismissals (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  request_epoch TEXT NOT NULL,
  dismissed_at TEXT NOT NULL,
  PRIMARY KEY (repository_id, pull_request_number, head_sha, submitted_at)
);
CREATE INDEX completed_review_card_dismissals_identity
  ON completed_review_card_dismissals(repository_id, pull_request_number, head_sha, submitted_at);
`,
  },
  {
    version: 49,
    sql: `
-- v49 deliberately does not promote any v48 row.  A job timestamp or an
-- old action completion cannot prove a remote mutation, so it is retained
-- only as forensic evidence and cannot acquire a v2 identity or target.
PRAGMA foreign_keys = ON;
ALTER TABLE repositories ADD COLUMN policy_digest TEXT
  CHECK (policy_digest IS NULL OR (length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*'));
CREATE TABLE legacy_publication_forensics_v49 (
  id TEXT PRIMARY KEY,
  legacy_action_id TEXT,
  legacy_intent_id TEXT,
  legacy_job_id TEXT,
  publication_committed_at TEXT,
  job_snapshot_json TEXT,
  action_snapshot_json TEXT,
  intent_snapshot_json TEXT,
  body_digest TEXT,
  marker_digest TEXT,
  publication_target TEXT CHECK (publication_target IS NULL OR publication_target IN ('formal_review','pr_comment')),
  classification TEXT NOT NULL CHECK (classification IN ('LEGACY_VERIFIED_CONFIRMED','LEGACY_UNVERIFIED_COMPLETED','LEGACY_READ_ONLY_RECONCILING','LEGACY_PUBLICATION_UNPROVABLE','LEGACY_PRE_FENCE_RETIRED')),
  reconciliation_token TEXT UNIQUE,
  reconciliation_lease_expires_at TEXT,
  reconciled_at TEXT,
  reconciliation_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO legacy_publication_forensics_v49
  (id, legacy_action_id, legacy_intent_id, legacy_job_id, publication_committed_at, job_snapshot_json, action_snapshot_json, intent_snapshot_json, body_digest, marker_digest, publication_target, classification, reconciliation_key, created_at)
SELECT lower(hex(randomblob(16))), a.id, i.id, COALESCE(a.job_id, i.job_id), j.publication_committed_at,
  json_object('id', j.id, 'repository_id', j.repository_id, 'pull_request_number', j.pull_request_number, 'head_sha', j.head_sha, 'base_sha', j.base_sha, 'review_config_id', j.review_config_id, 'policy_digest', j.policy_digest, 'evidence_epoch', j.evidence_epoch),
  json_object('id', a.id, 'job_id', a.job_id, 'state', a.state, 'action_key', a.action_key, 'detail', CASE WHEN json_valid(a.detail_json) THEN json(a.detail_json) ELSE a.detail_json END, 'repository_id', a.repository_id, 'pull_request_number', a.pull_request_number, 'head_sha', a.head_sha, 'evidence_epoch', a.evidence_epoch),
  json_object('id', i.id, 'job_id', i.job_id, 'state', i.state, 'action_key', i.action_key, 'detail', CASE WHEN json_valid(i.detail_json) THEN json(i.detail_json) ELSE i.detail_json END, 'repository_id', i.repository_id, 'pull_request_number', i.pull_request_number, 'head_sha', i.head_sha, 'base_sha', i.base_sha, 'review_config_id', i.review_config_id, 'policy_digest', i.policy_digest, 'evidence_epoch', i.evidence_epoch, 'request_epoch', i.request_epoch, 'ci_fingerprint', i.ci_fingerprint, 'verdict', i.verdict, 'body', i.body),
  NULL, NULL,
  CASE WHEN json_extract(a.detail_json, '$.publicationTarget') IN ('formal_review','pr_comment') THEN json_extract(a.detail_json, '$.publicationTarget')
       WHEN json_extract(a.detail_json, '$.target') IN ('formal_review','pr_comment') THEN json_extract(a.detail_json, '$.target') END,
  CASE WHEN j.publication_committed_at IS NULL AND a.state IN ('RELEASED') AND i.state IN ('PENDING','DEFERRED','RELEASED') THEN 'LEGACY_PRE_FENCE_RETIRED'
       WHEN a.state = 'COMPLETED' THEN 'LEGACY_UNVERIFIED_COMPLETED'
       ELSE 'LEGACY_PUBLICATION_UNPROVABLE' END,
  'v49-publication:' || COALESCE(a.id, 'no-action') || ':' || COALESCE(i.id, 'no-intent') || ':' || j.id,
  CURRENT_TIMESTAMP
FROM review_jobs AS j
LEFT JOIN action_reservations AS a ON a.job_id = j.id
LEFT JOIN review_publication_intents AS i ON i.job_id = j.id
WHERE j.publication_committed_at IS NOT NULL OR a.id IS NOT NULL OR i.id IS NOT NULL;
INSERT OR IGNORE INTO legacy_publication_forensics_v49
  (id, legacy_action_id, legacy_intent_id, legacy_job_id, publication_committed_at, job_snapshot_json, action_snapshot_json, intent_snapshot_json, body_digest, marker_digest, publication_target, classification, reconciliation_key, created_at)
SELECT lower(hex(randomblob(16))), a.id, NULL, a.job_id, j.publication_committed_at,
  CASE WHEN j.id IS NULL THEN NULL ELSE json_object('id', j.id, 'repository_id', j.repository_id, 'pull_request_number', j.pull_request_number, 'head_sha', j.head_sha, 'base_sha', j.base_sha, 'review_config_id', j.review_config_id, 'policy_digest', j.policy_digest, 'evidence_epoch', j.evidence_epoch) END,
  json_object('state', a.state, 'action_key', a.action_key, 'detail', CASE WHEN json_valid(a.detail_json) THEN json(a.detail_json) ELSE a.detail_json END, 'repository_id', a.repository_id, 'pull_request_number', a.pull_request_number, 'head_sha', a.head_sha, 'evidence_epoch', a.evidence_epoch), NULL,
  NULL, NULL, NULL,
  CASE WHEN a.state IN ('RESERVED','AMBIGUOUS') THEN 'LEGACY_PUBLICATION_UNPROVABLE'
       WHEN a.state = 'RELEASED' THEN 'LEGACY_PRE_FENCE_RETIRED'
       WHEN a.state = 'COMPLETED' THEN 'LEGACY_UNVERIFIED_COMPLETED'
       ELSE 'LEGACY_PUBLICATION_UNPROVABLE' END,
  'v49-publication:' || a.id || ':no-intent:' || COALESCE(a.job_id, 'no-job'), CURRENT_TIMESTAMP
FROM action_reservations AS a LEFT JOIN review_jobs AS j ON j.id = a.job_id
WHERE NOT EXISTS (SELECT 1 FROM legacy_publication_forensics_v49 AS f WHERE f.legacy_action_id = a.id);
INSERT OR IGNORE INTO legacy_publication_forensics_v49
  (id, legacy_action_id, legacy_intent_id, legacy_job_id, publication_committed_at, job_snapshot_json, action_snapshot_json, intent_snapshot_json, body_digest, marker_digest, publication_target, classification, reconciliation_key, created_at)
SELECT lower(hex(randomblob(16))), NULL, i.id, i.job_id, j.publication_committed_at,
  CASE WHEN j.id IS NULL THEN NULL ELSE json_object('id', j.id, 'repository_id', j.repository_id, 'pull_request_number', j.pull_request_number, 'head_sha', j.head_sha, 'base_sha', j.base_sha, 'review_config_id', j.review_config_id, 'policy_digest', j.policy_digest, 'evidence_epoch', j.evidence_epoch) END,
  NULL,
  json_object('state', i.state, 'action_key', i.action_key, 'detail', CASE WHEN json_valid(i.detail_json) THEN json(i.detail_json) ELSE i.detail_json END, 'repository_id', i.repository_id, 'pull_request_number', i.pull_request_number, 'head_sha', i.head_sha, 'base_sha', i.base_sha, 'review_config_id', i.review_config_id, 'policy_digest', i.policy_digest, 'evidence_epoch', i.evidence_epoch, 'request_epoch', i.request_epoch, 'ci_fingerprint', i.ci_fingerprint, 'verdict', i.verdict, 'body', i.body),
  NULL, NULL, NULL,
  CASE WHEN i.state IN ('AMBIGUOUS','RECONCILING') THEN 'LEGACY_PUBLICATION_UNPROVABLE'
       WHEN i.state IN ('PENDING','DEFERRED','RELEASED') THEN 'LEGACY_PRE_FENCE_RETIRED'
       WHEN i.state = 'COMPLETED' THEN 'LEGACY_UNVERIFIED_COMPLETED'
       ELSE 'LEGACY_PUBLICATION_UNPROVABLE' END,
  'v49-publication:no-action:' || i.id || ':' || COALESCE(i.job_id, 'no-job'), CURRENT_TIMESTAMP
FROM review_publication_intents AS i LEFT JOIN review_jobs AS j ON j.id = i.job_id
WHERE NOT EXISTS (SELECT 1 FROM legacy_publication_forensics_v49 AS f WHERE f.legacy_intent_id = i.id);

-- ALTER TABLE RENAME preserves index names.  Release all names that the v2
-- ledger owns before creating replacements; unrelated indexes/triggers stay.
DROP INDEX review_publication_intents_reconcile;
DROP INDEX review_publication_intents_job;
DROP INDEX review_publication_intents_retry;
DROP INDEX action_reservations_reconciliation;
ALTER TABLE action_reservations RENAME TO action_reservations_v48;
ALTER TABLE review_publication_intents RENAME TO review_publication_intents_v48;
CREATE TABLE review_publication_intents (
  id TEXT PRIMARY KEY,
  identity_version INTEGER NOT NULL CHECK (identity_version = 2),
  identity_digest TEXT NOT NULL UNIQUE CHECK (length(identity_digest) = 64 AND identity_digest NOT GLOB '*[^0-9a-f]*'),
  channel TEXT NOT NULL CHECK (channel IN ('review','ci_failure')),
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) IN (40,64) AND head_sha NOT GLOB '*[^0-9a-f]*'),
  base_sha TEXT NOT NULL CHECK (length(base_sha) IN (40,64) AND base_sha NOT GLOB '*[^0-9a-f]*'),
  verdict TEXT NOT NULL CHECK (verdict IN ('APPROVED','CHANGES_REQUESTED')),
  evidence_epoch TEXT NOT NULL CHECK (length(evidence_epoch) = 64 AND evidence_epoch NOT GLOB '*[^0-9a-f]*'),
  request_epoch TEXT,
  ci_fingerprint TEXT CHECK (ci_fingerprint IS NULL OR (length(ci_fingerprint) = 64 AND ci_fingerprint NOT GLOB '*[^0-9a-f]*')),
  review_config_id TEXT NOT NULL, policy_digest TEXT NOT NULL CHECK (length(policy_digest) = 64 AND policy_digest NOT GLOB '*[^0-9a-f]*'),
  observed_description_digest TEXT NOT NULL CHECK (length(observed_description_digest) = 64 AND observed_description_digest NOT GLOB '*[^0-9a-f]*'),
  projection_digest TEXT NOT NULL CHECK (length(projection_digest) = 64 AND projection_digest NOT GLOB '*[^0-9a-f]*'), description_snapshot_key TEXT NOT NULL,
  action_key TEXT NOT NULL UNIQUE, marker TEXT NOT NULL UNIQUE, body TEXT NOT NULL, body_digest TEXT NOT NULL CHECK (length(body_digest) = 64 AND body_digest NOT GLOB '*[^0-9a-f]*'),
  source_tree_id TEXT REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT, source_snapshot_digest TEXT, accepted_synthesis_digest TEXT,
  state TEXT NOT NULL CHECK (state IN ('PENDING','DEFERRED','ACTIVE','CONFIRMED','ABSENT','RELEASED')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0), retry_limit INTEGER NOT NULL DEFAULT 3 CHECK (retry_limit BETWEEN 1 AND 20), retry_not_before TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, confirmed_at TEXT, absent_at TEXT, released_at TEXT, detail_json TEXT, last_error TEXT,
  UNIQUE(id, identity_digest, action_key), CHECK (action_key = 'pub.v2:' || channel || ':' || verdict || ':' || identity_digest), CHECK (marker = '<!-- parang:pub.v2:' || identity_digest || ' -->')
);
CREATE TABLE action_reservations (
  id TEXT PRIMARY KEY, publication_intent_id TEXT NOT NULL UNIQUE, identity_digest TEXT NOT NULL UNIQUE CHECK (length(identity_digest) = 64 AND identity_digest NOT GLOB '*[^0-9a-f]*'),
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE, pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0), head_sha TEXT NOT NULL, action_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT','RELEASED')),
  publication_target TEXT CHECK (publication_target IS NULL OR publication_target IN ('formal_review','pr_comment')), claim_token TEXT, reserved_at TEXT, post_fenced_at TEXT, confirmed_at TEXT, absent_at TEXT, released_at TEXT, heartbeat_at TEXT, lease_expires_at TEXT,
  owner_job_id TEXT REFERENCES review_jobs(id) ON DELETE SET NULL, owner_job_epoch TEXT CHECK (owner_job_epoch IS NULL OR (length(owner_job_epoch) = 64 AND owner_job_epoch NOT GLOB '*[^0-9a-f]*')), owner_claim_token TEXT, reconciliation_token TEXT UNIQUE, reconciliation_lease_expires_at TEXT, detail_json TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(repository_id, pull_request_number, head_sha, action_key), FOREIGN KEY (publication_intent_id, identity_digest, action_key) REFERENCES review_publication_intents(id, identity_digest, action_key) ON DELETE RESTRICT,
  CHECK ((state IN ('PENDING','DEFERRED','RESERVED','RELEASED') AND publication_target IS NULL) OR (state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT') AND publication_target IS NOT NULL))
);
CREATE INDEX review_publication_intents_reconcile ON review_publication_intents(state, retry_not_before, updated_at);
CREATE INDEX action_reservations_reconciliation ON action_reservations(state, reconciliation_lease_expires_at, updated_at);
CREATE INDEX action_reservations_owner ON action_reservations(owner_job_id, owner_job_epoch, state);
CREATE TRIGGER review_publication_intents_v49_immutable BEFORE UPDATE ON review_publication_intents
WHEN NEW.identity_digest <> OLD.identity_digest OR NEW.channel <> OLD.channel OR NEW.repository_id <> OLD.repository_id OR NEW.pull_request_number <> OLD.pull_request_number OR NEW.head_sha <> OLD.head_sha OR NEW.base_sha <> OLD.base_sha OR NEW.verdict <> OLD.verdict OR NEW.evidence_epoch <> OLD.evidence_epoch
 OR NEW.request_epoch IS NOT OLD.request_epoch OR NEW.ci_fingerprint IS NOT OLD.ci_fingerprint OR NEW.review_config_id <> OLD.review_config_id OR NEW.policy_digest <> OLD.policy_digest
 OR NEW.observed_description_digest <> OLD.observed_description_digest OR NEW.projection_digest <> OLD.projection_digest OR NEW.description_snapshot_key <> OLD.description_snapshot_key
 OR NEW.action_key <> OLD.action_key OR NEW.marker <> OLD.marker OR NEW.body <> OLD.body OR NEW.body_digest <> OLD.body_digest OR NEW.source_tree_id IS NOT OLD.source_tree_id OR NEW.source_snapshot_digest IS NOT OLD.source_snapshot_digest OR NEW.accepted_synthesis_digest IS NOT OLD.accepted_synthesis_digest
BEGIN SELECT RAISE(ABORT, 'publication v2 identity is immutable'); END;
CREATE TRIGGER action_reservations_v49_monotonic BEFORE UPDATE ON action_reservations
WHEN NEW.publication_intent_id <> OLD.publication_intent_id OR NEW.identity_digest <> OLD.identity_digest OR NEW.repository_id <> OLD.repository_id OR NEW.pull_request_number <> OLD.pull_request_number OR NEW.head_sha <> OLD.head_sha OR NEW.action_key <> OLD.action_key
 OR (OLD.state NOT IN ('PENDING','DEFERRED') AND OLD.owner_job_id IS NOT NULL AND (NEW.owner_job_id IS NOT OLD.owner_job_id OR NEW.owner_job_epoch IS NOT OLD.owner_job_epoch OR NEW.owner_claim_token IS NOT OLD.owner_claim_token))
 OR (OLD.publication_target IS NOT NULL AND NEW.publication_target IS NOT OLD.publication_target)
 OR (OLD.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT','RELEASED') AND NEW.state IN ('PENDING','DEFERRED','RESERVED'))
 OR (OLD.state IN ('CONFIRMED','ABSENT','RELEASED') AND NEW.state <> OLD.state)
BEGIN SELECT RAISE(ABORT, 'publication action is monotonic'); END;
DROP TABLE action_reservations_v48;
DROP TABLE review_publication_intents_v48;
ALTER TABLE review_jobs DROP COLUMN publication_committed_at;
`,
  },
  {
    version: 50,
    sql: `
-- Immutable deterministic host-adjudication provenance. Existing v49 trees,
-- identities, action keys, markers, and publication rows are not rewritten.
CREATE TABLE review_engine_bindings_v1 (
  digest TEXT PRIMARY KEY CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*' AND digest = lower(digest)),
  binding_json TEXT NOT NULL CHECK (json_valid(binding_json) = 1 AND length(CAST(binding_json AS BLOB)) <= 32768),
  created_at TEXT NOT NULL
);
CREATE TRIGGER review_engine_bindings_v1_no_update BEFORE UPDATE ON review_engine_bindings_v1 BEGIN SELECT RAISE(ABORT, 'engine binding is immutable'); END;
CREATE TRIGGER review_engine_bindings_v1_no_delete BEFORE DELETE ON review_engine_bindings_v1 BEGIN SELECT RAISE(ABORT, 'engine binding is immutable'); END;

CREATE TABLE review_tree_generations_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('root','retry')),
  base_authority_digest TEXT NOT NULL CHECK (length(base_authority_digest) = 64 AND base_authority_digest NOT GLOB '*[^0-9a-f]*' AND base_authority_digest = lower(base_authority_digest)),
  retry_generation INTEGER NOT NULL CHECK (retry_generation >= 0),
  retry_nonce TEXT,
  previous_tree_id TEXT REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  root_tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  authorization_id TEXT,
  operator_request_id TEXT,
  created_at TEXT NOT NULL,
  CHECK ((kind = 'root' AND retry_generation = 0 AND retry_nonce IS NULL AND previous_tree_id IS NULL AND authorization_id IS NULL AND operator_request_id IS NULL AND tree_id = root_tree_id)
      OR (kind = 'retry' AND retry_generation >= 1 AND length(retry_nonce) = 32 AND retry_nonce NOT GLOB '*[^0-9a-f]*' AND retry_nonce = lower(retry_nonce) AND previous_tree_id IS NOT NULL AND authorization_id IS NOT NULL AND length(CAST(authorization_id AS BLOB)) BETWEEN 1 AND 256 AND operator_request_id IS NOT NULL AND length(CAST(operator_request_id AS BLOB)) BETWEEN 1 AND 256 AND tree_id <> previous_tree_id)),
  UNIQUE(root_tree_id, retry_generation)
);
CREATE UNIQUE INDEX review_tree_generations_v1_nonce ON review_tree_generations_v1(retry_nonce) WHERE retry_nonce IS NOT NULL;
CREATE UNIQUE INDEX review_tree_generations_v1_previous ON review_tree_generations_v1(previous_tree_id) WHERE previous_tree_id IS NOT NULL;
CREATE UNIQUE INDEX review_tree_generations_v1_authorization ON review_tree_generations_v1(authorization_id) WHERE authorization_id IS NOT NULL;
CREATE UNIQUE INDEX review_tree_generations_v1_operator_request ON review_tree_generations_v1(operator_request_id) WHERE operator_request_id IS NOT NULL;
CREATE TRIGGER review_tree_generations_v1_no_update BEFORE UPDATE ON review_tree_generations_v1 BEGIN SELECT RAISE(ABORT, 'review tree generation is immutable'); END;
CREATE TRIGGER review_tree_generations_v1_no_delete BEFORE DELETE ON review_tree_generations_v1 BEGIN SELECT RAISE(ABORT, 'review tree generation is immutable'); END;

CREATE TABLE review_tree_adjudication_states_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING','FINALIZING','COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')),
  engine_binding_digest TEXT NOT NULL REFERENCES review_engine_bindings_v1(digest) ON DELETE RESTRICT,
  raw_evidence_digest TEXT CHECK (raw_evidence_digest IS NULL OR (length(raw_evidence_digest) = 64 AND raw_evidence_digest NOT GLOB '*[^0-9a-f]*')),
  receipt_ledger_digest TEXT CHECK (receipt_ledger_digest IS NULL OR (length(receipt_ledger_digest) = 64 AND receipt_ledger_digest NOT GLOB '*[^0-9a-f]*')),
  validated_findings_digest TEXT CHECK (validated_findings_digest IS NULL OR (length(validated_findings_digest) = 64 AND validated_findings_digest NOT GLOB '*[^0-9a-f]*')),
  accepted_adjudication_digest TEXT CHECK (accepted_adjudication_digest IS NULL OR (length(accepted_adjudication_digest) = 64 AND accepted_adjudication_digest NOT GLOB '*[^0-9a-f]*')),
  final_evidence_digest TEXT CHECK (final_evidence_digest IS NULL OR (length(final_evidence_digest) = 64 AND final_evidence_digest NOT GLOB '*[^0-9a-f]*')),
  lease_token TEXT, lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0), lease_expires_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK (state NOT IN ('ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING','FINALIZING','COMPLETED') OR (accepted_adjudication_digest IS NOT NULL AND final_evidence_digest IS NOT NULL)),
  CHECK (state NOT IN ('OWNER_CONFIRMATION','FAILED','CANCELLED','COMPLETED') OR (lease_token IS NULL AND lease_expires_at IS NULL))
);
CREATE TRIGGER review_tree_adjudication_states_v1_monotonic BEFORE UPDATE ON review_tree_adjudication_states_v1
WHEN NEW.tree_id <> OLD.tree_id OR NEW.engine_binding_digest <> OLD.engine_binding_digest
  OR (OLD.raw_evidence_digest IS NOT NULL AND NEW.raw_evidence_digest IS NOT OLD.raw_evidence_digest)
  OR (OLD.receipt_ledger_digest IS NOT NULL AND NEW.receipt_ledger_digest IS NOT OLD.receipt_ledger_digest)
  OR (OLD.validated_findings_digest IS NOT NULL AND NEW.validated_findings_digest IS NOT OLD.validated_findings_digest)
  OR (OLD.accepted_adjudication_digest IS NOT NULL AND NEW.accepted_adjudication_digest IS NOT OLD.accepted_adjudication_digest)
  OR (OLD.final_evidence_digest IS NOT NULL AND NEW.final_evidence_digest IS NOT OLD.final_evidence_digest)
  OR NOT (NEW.state = OLD.state
    OR (OLD.state = 'RUNNING' AND NEW.state IN ('ADJUDICATION_READY','OWNER_CONFIRMATION','FAILED','CANCELLED'))
    OR (OLD.state = 'ADJUDICATION_READY' AND NEW.state IN ('ADJUDICATING','OWNER_CONFIRMATION','FAILED','CANCELLED'))
    OR (OLD.state = 'ADJUDICATING' AND NEW.state IN ('ADJUDICATION_READY','ADJUDICATED','OWNER_CONFIRMATION','FAILED','CANCELLED'))
    OR (OLD.state = 'ADJUDICATED' AND NEW.state IN ('SYNTHESIS_READY','OWNER_CONFIRMATION','FAILED','CANCELLED'))
    OR (OLD.state = 'SYNTHESIS_READY' AND NEW.state IN ('SYNTHESIZING','OWNER_CONFIRMATION','FAILED','CANCELLED'))
    OR (OLD.state = 'SYNTHESIZING' AND NEW.state IN ('SYNTHESIS_READY','FINALIZING','OWNER_CONFIRMATION','FAILED','CANCELLED'))
    OR (OLD.state = 'FINALIZING' AND NEW.state IN ('COMPLETED','FAILED')))
BEGIN SELECT RAISE(ABORT, 'review adjudication state is immutable or non-monotonic'); END;
CREATE TRIGGER review_agent_tree_engine_v1_immutable BEFORE UPDATE OF engine_digest ON review_agent_trees_v2
WHEN NEW.engine_digest IS NOT OLD.engine_digest BEGIN SELECT RAISE(ABORT, 'review engine binding is immutable'); END;

CREATE TABLE review_tree_artifact_rejections_v1 (
  id TEXT PRIMARY KEY, tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL REFERENCES review_lane_attempts_v2(id) ON DELETE RESTRICT,
  artifact_digest TEXT NOT NULL CHECK (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*'),
  rejection_code TEXT NOT NULL CHECK (rejection_code IN ('schema_invalid','source_unanchored','receipt_mismatch','finding_identity_conflict','integrity_failure')),
  diagnostic_digest TEXT NOT NULL CHECK (length(diagnostic_digest) = 64 AND diagnostic_digest NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL, UNIQUE(tree_id, attempt_id, artifact_digest)
);
CREATE TABLE review_tree_receipt_ledgers_v1 (
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')), attempt INTEGER NOT NULL CHECK (attempt > 0),
  ledger_digest TEXT NOT NULL CHECK (length(ledger_digest) = 64 AND ledger_digest NOT GLOB '*[^0-9a-f]*'),
  ledger_json TEXT NOT NULL CHECK (json_valid(ledger_json) = 1 AND length(CAST(ledger_json AS BLOB)) <= 262144),
  created_at TEXT NOT NULL, PRIMARY KEY(tree_id, lane, attempt)
);
CREATE TABLE review_tree_validations_v1 (
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')), attempt INTEGER NOT NULL CHECK (attempt > 0),
  artifact_digest TEXT NOT NULL CHECK (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*'),
  raw_evidence_digest TEXT NOT NULL CHECK (length(raw_evidence_digest) = 64 AND raw_evidence_digest NOT GLOB '*[^0-9a-f]*'),
  receipt_ledger_digest TEXT NOT NULL CHECK (length(receipt_ledger_digest) = 64 AND receipt_ledger_digest NOT GLOB '*[^0-9a-f]*'),
  validated_findings_digest TEXT NOT NULL CHECK (length(validated_findings_digest) = 64 AND validated_findings_digest NOT GLOB '*[^0-9a-f]*'),
  typed_limitations_digest TEXT NOT NULL CHECK (length(typed_limitations_digest) = 64 AND typed_limitations_digest NOT GLOB '*[^0-9a-f]*'),
  validation_json TEXT NOT NULL CHECK (json_valid(validation_json) = 1 AND length(CAST(validation_json AS BLOB)) <= 262144),
  created_at TEXT NOT NULL, PRIMARY KEY(tree_id, lane), UNIQUE(tree_id, lane, attempt)
);
CREATE TABLE review_finding_origins_v1 (
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  finding_id TEXT NOT NULL CHECK (length(finding_id) = 64 AND finding_id NOT GLOB '*[^0-9a-f]*'), raw_finding_id TEXT NOT NULL CHECK (length(raw_finding_id) = 64 AND raw_finding_id NOT GLOB '*[^0-9a-f]*'), lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')),
  raw_index INTEGER NOT NULL CHECK (raw_index >= 0), wire_finding_digest TEXT NOT NULL CHECK (length(wire_finding_digest) = 64 AND wire_finding_digest NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL, PRIMARY KEY(tree_id, raw_finding_id), UNIQUE(tree_id, lane, raw_index)
);

CREATE TABLE review_adjudication_attempts_v1 (
  id TEXT PRIMARY KEY, tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 2), state TEXT NOT NULL CHECK (state IN ('ALLOCATED','SUBMITTED','ACCEPTED','REJECTED','EXHAUSTED')),
  engine_binding_digest TEXT NOT NULL REFERENCES review_engine_bindings_v1(digest) ON DELETE RESTRICT,
  raw_evidence_digest TEXT NOT NULL CHECK (length(raw_evidence_digest) = 64 AND raw_evidence_digest NOT GLOB '*[^0-9a-f]*'),
  receipt_ledger_digest TEXT NOT NULL CHECK (length(receipt_ledger_digest) = 64 AND receipt_ledger_digest NOT GLOB '*[^0-9a-f]*'),
  validated_findings_digest TEXT NOT NULL CHECK (length(validated_findings_digest) = 64 AND validated_findings_digest NOT GLOB '*[^0-9a-f]*'),
  candidate_digest TEXT, candidate_json TEXT, accepted_adjudication_digest TEXT, rejection_code TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, submitted_at TEXT, finished_at TEXT,
  UNIQUE(tree_id, attempt),
  CHECK ((candidate_digest IS NULL AND candidate_json IS NULL) OR (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*' AND json_valid(candidate_json) = 1 AND length(CAST(candidate_json AS BLOB)) <= 262144)),
  CHECK (accepted_adjudication_digest IS NULL OR (length(accepted_adjudication_digest) = 64 AND accepted_adjudication_digest NOT GLOB '*[^0-9a-f]*')),
  CHECK (state <> 'ACCEPTED' OR accepted_adjudication_digest IS NOT NULL)
);
CREATE UNIQUE INDEX review_adjudication_attempts_v1_live ON review_adjudication_attempts_v1(tree_id) WHERE state IN ('ALLOCATED','SUBMITTED');
CREATE UNIQUE INDEX review_adjudication_attempts_v1_accepted ON review_adjudication_attempts_v1(tree_id) WHERE state = 'ACCEPTED';
CREATE TRIGGER review_adjudication_attempts_v1_monotonic BEFORE UPDATE ON review_adjudication_attempts_v1
WHEN NEW.id <> OLD.id OR NEW.tree_id <> OLD.tree_id OR NEW.attempt <> OLD.attempt OR NEW.engine_binding_digest <> OLD.engine_binding_digest
  OR NEW.raw_evidence_digest <> OLD.raw_evidence_digest OR NEW.receipt_ledger_digest <> OLD.receipt_ledger_digest OR NEW.validated_findings_digest <> OLD.validated_findings_digest
  OR (OLD.candidate_digest IS NOT NULL AND (NEW.candidate_digest IS NOT OLD.candidate_digest OR NEW.candidate_json IS NOT OLD.candidate_json))
  OR (OLD.accepted_adjudication_digest IS NOT NULL AND NEW.accepted_adjudication_digest IS NOT OLD.accepted_adjudication_digest)
  OR NOT (NEW.state = OLD.state OR (OLD.state = 'ALLOCATED' AND NEW.state IN ('SUBMITTED','REJECTED','EXHAUSTED')) OR (OLD.state = 'SUBMITTED' AND NEW.state IN ('ACCEPTED','REJECTED','EXHAUSTED')))
BEGIN SELECT RAISE(ABORT, 'adjudication attempt is immutable or non-monotonic'); END;
CREATE TABLE review_adjudication_final_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES review_adjudication_attempts_v1(id) ON DELETE RESTRICT,
  accepted_adjudication_digest TEXT NOT NULL UNIQUE CHECK (length(accepted_adjudication_digest) = 64 AND accepted_adjudication_digest NOT GLOB '*[^0-9a-f]*'),
  adjudication_json TEXT NOT NULL CHECK (json_valid(adjudication_json) = 1 AND length(CAST(adjudication_json AS BLOB)) <= 262144),
  final_evidence_digest TEXT NOT NULL UNIQUE CHECK (length(final_evidence_digest) = 64 AND final_evidence_digest NOT GLOB '*[^0-9a-f]*'),
  final_findings_json TEXT NOT NULL CHECK (json_valid(final_findings_json) = 1 AND length(CAST(final_findings_json AS BLOB)) <= 262144),
  overall_verdict TEXT NOT NULL CHECK (overall_verdict IN ('APPROVED','CHANGES_REQUESTED')),
  axis_verdicts_json TEXT NOT NULL CHECK (json_valid(axis_verdicts_json) = 1 AND length(CAST(axis_verdicts_json AS BLOB)) <= 4096), created_at TEXT NOT NULL
);
CREATE TABLE review_owner_confirmations_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  reason_code TEXT NOT NULL CHECK (reason_code IN ('raw_artifact_exhausted','semantic_disagreement','conflicting_attempts','insufficient_semantic_confidence','adjudication_exhausted','adjudication_timeout')),
  descriptor_json TEXT NOT NULL CHECK (json_valid(descriptor_json) = 1 AND length(CAST(descriptor_json AS BLOB)) <= 16384),
  finding_count INTEGER NOT NULL CHECK (finding_count >= 0), created_at TEXT NOT NULL
);

CREATE TRIGGER review_tree_validation_ready_v1 AFTER INSERT ON review_tree_validations_v1
WHEN (SELECT COUNT(*) FROM review_tree_validations_v1 WHERE tree_id = NEW.tree_id) = 5
BEGIN
  UPDATE review_tree_adjudication_states_v1 SET state = 'ADJUDICATION_READY', updated_at = CURRENT_TIMESTAMP
  WHERE tree_id = NEW.tree_id AND state = 'RUNNING';
END;
CREATE TRIGGER review_synthesis_requires_adjudication_v1 BEFORE INSERT ON review_synthesis_attempts_v2
WHEN NOT EXISTS (SELECT 1 FROM review_tree_adjudication_states_v1 s JOIN review_adjudication_final_v1 f ON f.tree_id = s.tree_id
  JOIN review_adjudication_attempts_v1 a ON a.id = f.attempt_id AND a.state = 'ACCEPTED'
  WHERE s.tree_id = NEW.tree_id AND s.state = 'SYNTHESIS_READY' AND s.accepted_adjudication_digest = f.accepted_adjudication_digest AND s.final_evidence_digest = f.final_evidence_digest)
BEGIN SELECT RAISE(ABORT, 'synthesis requires accepted current-engine adjudication'); END;

CREATE TABLE review_publication_source_provenance_v1 (
  publication_intent_id TEXT PRIMARY KEY REFERENCES review_publication_intents(id) ON DELETE RESTRICT,
  publication_identity_digest TEXT NOT NULL CHECK (length(publication_identity_digest) = 64 AND publication_identity_digest NOT GLOB '*[^0-9a-f]*'), source_tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  source_snapshot_digest TEXT NOT NULL CHECK (length(source_snapshot_digest) = 64 AND source_snapshot_digest NOT GLOB '*[^0-9a-f]*'), engine_binding_digest TEXT NOT NULL REFERENCES review_engine_bindings_v1(digest) ON DELETE RESTRICT,
  raw_evidence_digest TEXT NOT NULL CHECK (length(raw_evidence_digest) = 64 AND raw_evidence_digest NOT GLOB '*[^0-9a-f]*'), receipt_ledger_digest TEXT NOT NULL CHECK (length(receipt_ledger_digest) = 64 AND receipt_ledger_digest NOT GLOB '*[^0-9a-f]*'), validated_findings_digest TEXT NOT NULL CHECK (length(validated_findings_digest) = 64 AND validated_findings_digest NOT GLOB '*[^0-9a-f]*'),
  accepted_adjudication_digest TEXT NOT NULL CHECK (length(accepted_adjudication_digest) = 64 AND accepted_adjudication_digest NOT GLOB '*[^0-9a-f]*'), final_evidence_digest TEXT NOT NULL CHECK (length(final_evidence_digest) = 64 AND final_evidence_digest NOT GLOB '*[^0-9a-f]*'), accepted_synthesis_digest TEXT NOT NULL CHECK (length(accepted_synthesis_digest) = 64 AND accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*'),
  provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json) = 1 AND length(CAST(provenance_json AS BLOB)) <= 32768), created_at TEXT NOT NULL,
  FOREIGN KEY(source_tree_id) REFERENCES review_adjudication_final_v1(tree_id) ON DELETE RESTRICT
);
CREATE TRIGGER review_publication_source_provenance_v1_no_update BEFORE UPDATE ON review_publication_source_provenance_v1 BEGIN SELECT RAISE(ABORT, 'publication source provenance is immutable'); END;
CREATE TRIGGER review_publication_source_provenance_v1_no_delete BEFORE DELETE ON review_publication_source_provenance_v1 BEGIN SELECT RAISE(ABORT, 'publication source provenance is immutable'); END;
CREATE TRIGGER review_owner_cannot_publish_v1 BEFORE INSERT ON review_publication_source_provenance_v1
WHEN EXISTS (SELECT 1 FROM review_owner_confirmations_v1 o WHERE o.tree_id = NEW.source_tree_id)
BEGIN SELECT RAISE(ABORT, 'owner confirmation cannot publish'); END;
CREATE TRIGGER review_owner_cannot_create_tree_intent_v1 BEFORE INSERT ON review_tree_publication_intents_v2
WHEN EXISTS (SELECT 1 FROM review_owner_confirmations_v1 o WHERE o.tree_id = NEW.tree_id)
BEGIN SELECT RAISE(ABORT, 'owner confirmation cannot create publication intent'); END;
CREATE TRIGGER review_owner_cannot_create_publication_intent_v1 BEFORE INSERT ON review_publication_intents
WHEN NEW.source_tree_id IS NOT NULL AND EXISTS (SELECT 1 FROM review_owner_confirmations_v1 o WHERE o.tree_id = NEW.source_tree_id)
BEGIN SELECT RAISE(ABORT, 'owner confirmation cannot create publication intent'); END;

CREATE TABLE legacy_engine_adjudication_fences_v1 (
  forensic_id TEXT PRIMARY KEY REFERENCES legacy_publication_forensics_v49(id) ON DELETE RESTRICT,
  original_intent_state TEXT, original_action_state TEXT, original_publication_target TEXT,
  original_post_fenced_at TEXT,
  classification TEXT NOT NULL CHECK (classification IN ('LEGACY_PRE_FENCE_RETIRED','LEGACY_GET_ONLY','LEGACY_TERMINAL_CONFIRMED','LEGACY_TERMINAL_ABSENT','LEGACY_RELEASED','LEGACY_PUBLICATION_UNPROVABLE')),
  original_snapshot_json TEXT NOT NULL CHECK (json_valid(original_snapshot_json) = 1 AND length(CAST(original_snapshot_json AS BLOB)) <= 262144),
  created_at TEXT NOT NULL
);
INSERT INTO legacy_engine_adjudication_fences_v1
  (forensic_id, original_intent_state, original_action_state, original_publication_target, original_post_fenced_at, classification, original_snapshot_json, created_at)
SELECT id,
  json_extract(intent_snapshot_json, '$.state'), json_extract(action_snapshot_json, '$.state'), publication_target,
  COALESCE(json_extract(action_snapshot_json, '$.post_fenced_at'), json_extract(action_snapshot_json, '$.detail.postFencedAt')),
  CASE
    WHEN json_extract(intent_snapshot_json, '$.state') IN ('CONFIRMED','COMPLETED') AND json_extract(action_snapshot_json, '$.state') IN ('CONFIRMED','COMPLETED') THEN 'LEGACY_TERMINAL_CONFIRMED'
    WHEN json_extract(intent_snapshot_json, '$.state') = 'ABSENT' AND json_extract(action_snapshot_json, '$.state') = 'ABSENT' THEN 'LEGACY_TERMINAL_ABSENT'
    WHEN json_extract(intent_snapshot_json, '$.state') = 'RELEASED' AND (action_snapshot_json IS NULL OR json_extract(action_snapshot_json, '$.state') = 'RELEASED') THEN 'LEGACY_RELEASED'
    WHEN publication_target IS NOT NULL OR COALESCE(json_extract(action_snapshot_json, '$.post_fenced_at'), json_extract(action_snapshot_json, '$.detail.postFencedAt')) IS NOT NULL
      OR json_extract(action_snapshot_json, '$.state') IN ('POST_FENCED','AMBIGUOUS','RECONCILING') THEN 'LEGACY_GET_ONLY'
    WHEN json_extract(intent_snapshot_json, '$.state') IN ('PENDING','DEFERRED','ACTIVE')
      AND (action_snapshot_json IS NULL OR json_extract(action_snapshot_json, '$.state') IN ('PENDING','DEFERRED','RESERVED'))
      AND publication_target IS NULL THEN 'LEGACY_PRE_FENCE_RETIRED'
    ELSE 'LEGACY_PUBLICATION_UNPROVABLE'
  END,
  json_object('job', CASE WHEN json_valid(job_snapshot_json) THEN json(job_snapshot_json) ELSE job_snapshot_json END,
    'action', CASE WHEN json_valid(action_snapshot_json) THEN json(action_snapshot_json) ELSE action_snapshot_json END,
    'intent', CASE WHEN json_valid(intent_snapshot_json) THEN json(intent_snapshot_json) ELSE intent_snapshot_json END),
  CURRENT_TIMESTAMP
FROM legacy_publication_forensics_v49;
CREATE TRIGGER legacy_engine_adjudication_fences_v1_no_update BEFORE UPDATE ON legacy_engine_adjudication_fences_v1 BEGIN SELECT RAISE(ABORT, 'legacy adjudication fence is immutable'); END;
CREATE TRIGGER legacy_engine_adjudication_fences_v1_no_delete BEFORE DELETE ON legacy_engine_adjudication_fences_v1 BEGIN SELECT RAISE(ABORT, 'legacy adjudication fence is immutable'); END;

CREATE TRIGGER review_tree_receipt_ledgers_v1_no_update BEFORE UPDATE ON review_tree_receipt_ledgers_v1 BEGIN SELECT RAISE(ABORT, 'receipt ledger is immutable'); END;
CREATE TRIGGER review_tree_receipt_ledgers_v1_no_delete BEFORE DELETE ON review_tree_receipt_ledgers_v1 BEGIN SELECT RAISE(ABORT, 'receipt ledger is append-only'); END;
CREATE TRIGGER review_tree_validations_v1_no_update BEFORE UPDATE ON review_tree_validations_v1 BEGIN SELECT RAISE(ABORT, 'validation provenance is immutable'); END;
CREATE TRIGGER review_tree_validations_v1_no_delete BEFORE DELETE ON review_tree_validations_v1 BEGIN SELECT RAISE(ABORT, 'validation provenance is append-only'); END;
CREATE TRIGGER review_finding_origins_v1_no_update BEFORE UPDATE ON review_finding_origins_v1 BEGIN SELECT RAISE(ABORT, 'finding origin is immutable'); END;
CREATE TRIGGER review_finding_origins_v1_no_delete BEFORE DELETE ON review_finding_origins_v1 BEGIN SELECT RAISE(ABORT, 'finding origin is append-only'); END;
CREATE TRIGGER review_adjudication_final_v1_no_update BEFORE UPDATE ON review_adjudication_final_v1 BEGIN SELECT RAISE(ABORT, 'accepted adjudication is immutable'); END;
CREATE TRIGGER review_adjudication_final_v1_no_delete BEFORE DELETE ON review_adjudication_final_v1 BEGIN SELECT RAISE(ABORT, 'accepted adjudication is append-only'); END;
CREATE TRIGGER review_owner_confirmations_v1_no_update BEFORE UPDATE ON review_owner_confirmations_v1 BEGIN SELECT RAISE(ABORT, 'owner confirmation is terminal'); END;
CREATE TRIGGER review_owner_confirmations_v1_no_delete BEFORE DELETE ON review_owner_confirmations_v1 BEGIN SELECT RAISE(ABORT, 'owner confirmation is terminal'); END;
`,
  },
  {
    version: 51,
    sql: `
-- Native review publication is never provenance-free. CI publication remains
-- deliberately non-native and cannot carry tree or synthesis authority.
CREATE TRIGGER review_publication_intents_v51_channel_provenance BEFORE INSERT ON review_publication_intents
WHEN (NEW.channel = 'review' AND (NEW.source_tree_id IS NULL OR NEW.source_snapshot_digest IS NULL OR NEW.accepted_synthesis_digest IS NULL))
  OR (NEW.channel = 'ci_failure' AND (NEW.source_tree_id IS NOT NULL OR NEW.source_snapshot_digest IS NOT NULL OR NEW.accepted_synthesis_digest IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'publication channel provenance is invalid'); END;

-- The provenance row is inserted atomically after the intent and action rows.
-- No native action may become live until that immutable row exists.
CREATE TRIGGER action_reservations_v51_require_native_provenance BEFORE UPDATE OF state ON action_reservations
WHEN NEW.state IN ('RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
  AND EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = NEW.publication_intent_id AND i.channel = 'review')
  AND NOT EXISTS (SELECT 1 FROM review_publication_source_provenance_v1 p WHERE p.publication_intent_id = NEW.publication_intent_id AND p.publication_identity_digest = NEW.identity_digest)
BEGIN SELECT RAISE(ABORT, 'native publication requires immutable source provenance'); END;
`,
  },
  {
    version: 52,
    sql: `
-- Host-authoritative durable custody.  These records are additive: v2 child
-- artifact bytes remain sealed and historical trees remain custody-unknown.
CREATE TABLE review_tree_job_owners_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  claim_token TEXT NOT NULL, claim_epoch TEXT NOT NULL, evidence_epoch TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(job_id, claim_epoch)
);
CREATE TRIGGER review_tree_job_owners_v1_immutable BEFORE UPDATE ON review_tree_job_owners_v1 BEGIN SELECT RAISE(ABORT, 'tree owner is immutable'); END;
CREATE TRIGGER review_tree_job_owners_v1_no_delete BEFORE DELETE ON review_tree_job_owners_v1 BEGIN SELECT RAISE(ABORT, 'tree owner is immutable'); END;

CREATE TABLE review_tree_launch_materials_v1 (
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  launch_id TEXT NOT NULL, snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*'),
  material_digest TEXT NOT NULL CHECK (length(material_digest) = 64 AND material_digest NOT GLOB '*[^0-9a-f]*'),
  material_json TEXT NOT NULL CHECK (json_valid(material_json) = 1 AND length(CAST(material_json AS BLOB)) <= 1048576),
  created_at TEXT NOT NULL, PRIMARY KEY(tree_id, launch_id), UNIQUE(material_digest)
);
CREATE TRIGGER review_tree_launch_materials_v1_immutable BEFORE UPDATE ON review_tree_launch_materials_v1 BEGIN SELECT RAISE(ABORT, 'launch material is immutable'); END;
CREATE TRIGGER review_tree_launch_materials_v1_no_delete BEFORE DELETE ON review_tree_launch_materials_v1 BEGIN SELECT RAISE(ABORT, 'launch material is immutable'); END;

CREATE TABLE review_tree_worker_launch_receipts_v1 (
  tree_id TEXT NOT NULL, launch_id TEXT NOT NULL, master_session_id TEXT NOT NULL, lease_token TEXT NOT NULL, lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0), created_at TEXT NOT NULL,
  PRIMARY KEY(tree_id, launch_id), FOREIGN KEY(tree_id, launch_id) REFERENCES review_tree_launch_materials_v1(tree_id, launch_id) ON DELETE RESTRICT
);
CREATE TABLE review_tree_worker_exit_receipts_v1 (
  tree_id TEXT NOT NULL, launch_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, outcome TEXT NOT NULL CHECK (outcome IN ('completed','publication_fenced','owner_confirmation','failed','aborted')),
  exit_code INTEGER NOT NULL, detail_digest TEXT NOT NULL CHECK (length(detail_digest) = 64 AND detail_digest NOT GLOB '*[^0-9a-f]*'), created_at TEXT NOT NULL,
  PRIMARY KEY(tree_id, launch_id), FOREIGN KEY(tree_id, launch_id) REFERENCES review_tree_launch_materials_v1(tree_id, launch_id) ON DELETE RESTRICT
);
CREATE TABLE review_tree_child_terminal_outcomes_v2 (
  tree_id TEXT NOT NULL, launch_id TEXT NOT NULL, attempt_id TEXT NOT NULL REFERENCES review_lane_attempts_v2(id) ON DELETE RESTRICT, descriptor_digest TEXT NOT NULL,
  child_session_id TEXT NOT NULL, task_id TEXT NOT NULL, disposition TEXT NOT NULL CHECK (disposition IN ('accepted','malformed','completed_invalid','failed','aborted')),
  detail_digest TEXT NOT NULL CHECK (length(detail_digest) = 64 AND detail_digest NOT GLOB '*[^0-9a-f]*'), artifact_digest TEXT CHECK (artifact_digest IS NULL OR (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*')),
  created_at TEXT NOT NULL, PRIMARY KEY(tree_id, launch_id, attempt_id), FOREIGN KEY(tree_id, launch_id) REFERENCES review_tree_launch_materials_v1(tree_id, launch_id) ON DELETE RESTRICT
);
CREATE TABLE review_tree_observed_events_v2 (
  tree_id TEXT NOT NULL, launch_id TEXT NOT NULL, stream_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('evidence_read','protocol','irc','worker_launch','worker_exit')), payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*'), created_at TEXT NOT NULL,
  PRIMARY KEY(tree_id, launch_id, stream_id, sequence), FOREIGN KEY(tree_id, launch_id) REFERENCES review_tree_launch_materials_v1(tree_id, launch_id) ON DELETE RESTRICT
);
CREATE TABLE review_tree_execution_fences_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT, fence INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0), terminal_kind TEXT, updated_at TEXT NOT NULL
);
CREATE TRIGGER review_tree_execution_fences_v1_monotonic BEFORE UPDATE ON review_tree_execution_fences_v1
WHEN NEW.fence < OLD.fence OR (OLD.terminal_kind IS NOT NULL AND NEW.terminal_kind IS NOT OLD.terminal_kind)
BEGIN SELECT RAISE(ABORT, 'tree execution fence is monotonic'); END;
CREATE TABLE review_tree_repair_work_v2 (
  id TEXT PRIMARY KEY, tree_id TEXT NOT NULL, launch_id TEXT NOT NULL, reason TEXT NOT NULL CHECK (reason IN ('worker_exit_missing','lease_expired','material_missing')),
  state TEXT NOT NULL CHECK (state IN ('PENDING','CLAIMED','BOUND','TERMINAL')), claim_token TEXT, claim_epoch INTEGER NOT NULL DEFAULT 0, worker_id TEXT, lease_expires_at TEXT, master_session_id TEXT, lease_token TEXT, lease_epoch INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tree_id, launch_id), FOREIGN KEY(tree_id) REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT
);
CREATE INDEX review_tree_repair_work_v2_claimable ON review_tree_repair_work_v2(state, lease_expires_at, updated_at);
`,
  },
  {
    version: 53,
    sql: `
-- Content-addressed canonical snapshot bytes are independent of launch JSON
-- and checkout paths.  The 4MiB bound exceeds current ReviewFactSnapshotV1.
-- and checkout paths. The 64MiB bound covers the current 16MiB decoded file
-- budget plus canonical JSON/base64 overhead without making the blob unbounded.
CREATE TABLE review_tree_snapshot_blobs_v1 (
  digest TEXT PRIMARY KEY CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 67108864), created_at TEXT NOT NULL
);
CREATE TRIGGER review_tree_snapshot_blobs_v1_immutable BEFORE UPDATE ON review_tree_snapshot_blobs_v1 BEGIN SELECT RAISE(ABORT, 'snapshot bytes are immutable'); END;
CREATE TRIGGER review_tree_snapshot_blobs_v1_no_delete BEFORE DELETE ON review_tree_snapshot_blobs_v1 BEGIN SELECT RAISE(ABORT, 'snapshot bytes are immutable'); END;
ALTER TABLE review_tree_launch_materials_v1 ADD COLUMN snapshot_content_digest TEXT REFERENCES review_tree_snapshot_blobs_v1(digest);
CREATE INDEX review_tree_launch_materials_v1_snapshot_content ON review_tree_launch_materials_v1(snapshot_content_digest);
ALTER TABLE review_tree_repair_work_v2 ADD COLUMN resume_launch_id TEXT;
CREATE UNIQUE INDEX review_tree_repair_work_v2_resume_launch ON review_tree_repair_work_v2(resume_launch_id) WHERE resume_launch_id IS NOT NULL;
`,
  },
  {
    version: 54,
    sql: `
-- Pre-custody native trees have no authenticated launch bytes. They cannot be
-- resumed or converted into synthetic host evidence; terminalize them once.
INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at)
SELECT lower(hex(randomblob(16))), tree.repository_id, 'review.tree.repair.material_failed', tree.id,
  json_object('custody', 'legacy_custody_unknown', 'reason', 'pre_v52_launch_material_absent'), CURRENT_TIMESTAMP
FROM review_agent_trees_v2 tree
WHERE tree.state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')
  AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id);
INSERT INTO review_tree_execution_fences_v1 (tree_id, fence, terminal_kind, updated_at)
SELECT tree.id, 1, 'owner_confirmation', CURRENT_TIMESTAMP
FROM review_agent_trees_v2 tree
WHERE tree.state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')
  AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
ON CONFLICT(tree_id) DO UPDATE SET fence = review_tree_execution_fences_v1.fence + 1,
  terminal_kind = COALESCE(review_tree_execution_fences_v1.terminal_kind, 'owner_confirmation'), updated_at = excluded.updated_at;
UPDATE review_lane_attempts_v2 SET state = 'CANCELLED', terminal_status = 'CANCELLED', failure_class = 'legacy_custody_unknown',
  lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL','RETRYABLE')
  AND tree_id IN (SELECT tree.id FROM review_agent_trees_v2 tree WHERE tree.state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')
    AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id));
UPDATE review_tree_adjudication_states_v1 SET state = 'OWNER_CONFIRMATION', lease_token = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')
  AND tree_id IN (SELECT tree.id FROM review_agent_trees_v2 tree WHERE tree.state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')
    AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id));
UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'legacy_custody_unknown', lease_token = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')
  AND publication_intent_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = review_agent_trees_v2.id);
`,
  },
  {
    version: 55,
    sql: `
-- Snapshot blobs are immutable while a repairable tree references them. Bound
-- aggregate admission instead of deleting potentially repair-required bytes.
CREATE TRIGGER review_tree_snapshot_blobs_v1_aggregate_quota BEFORE INSERT ON review_tree_snapshot_blobs_v1
WHEN NOT EXISTS (SELECT 1 FROM review_tree_snapshot_blobs_v1 WHERE digest = NEW.digest)
  AND (SELECT COALESCE(SUM(length(bytes)), 0) FROM review_tree_snapshot_blobs_v1) + length(NEW.bytes) > 268435456
BEGIN SELECT RAISE(ABORT, 'review tree snapshot custody quota exceeded'); END;

-- Opaque pre-v55 material cannot be made executable by migration. Queue it
-- for fail-closed owner-confirmation repair; do not invent missing authority.
INSERT INTO review_tree_repair_work_v2
  (id, tree_id, launch_id, reason, state, created_at, updated_at)
SELECT 'repair:legacy-material:' || lower(hex(randomblob(16))), material.tree_id, material.launch_id,
  'material_missing', 'PENDING', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM review_tree_launch_materials_v1 material
WHERE json_extract(material.material_json, '$.schemaVersion') IS NOT 2
ON CONFLICT(tree_id, launch_id) DO NOTHING;
`,
  },
  {
    version: 56,
    sql: `
-- Each executable launch has an immutable, independently readable custody
-- receipt. Repair cannot rely on a path/session claim embedded in JSON alone.
CREATE TABLE review_tree_state_custody_receipts_v1 (
  tree_id TEXT NOT NULL, launch_id TEXT NOT NULL,
  state_path TEXT NOT NULL CHECK (length(state_path) BETWEEN 1 AND 4096),
  master_session_id TEXT NOT NULL CHECK (length(master_session_id) BETWEEN 1 AND 256),
  custody_version INTEGER NOT NULL CHECK (custody_version > 0),
  state_digest TEXT NOT NULL CHECK (length(state_digest) = 64 AND state_digest NOT GLOB '*[^0-9a-f]*'),
  receipt_digest TEXT NOT NULL CHECK (length(receipt_digest) = 64 AND receipt_digest NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL,
  PRIMARY KEY(tree_id, launch_id), UNIQUE(receipt_digest),
  FOREIGN KEY(tree_id, launch_id) REFERENCES review_tree_launch_materials_v1(tree_id, launch_id) ON DELETE RESTRICT
);
CREATE TRIGGER review_tree_state_custody_receipts_v1_no_update BEFORE UPDATE ON review_tree_state_custody_receipts_v1 BEGIN SELECT RAISE(ABORT, 'state custody receipt is immutable'); END;
CREATE TRIGGER review_tree_state_custody_receipts_v1_no_delete BEFORE DELETE ON review_tree_state_custody_receipts_v1 BEGIN SELECT RAISE(ABORT, 'state custody receipt is immutable'); END;
`,
  },
  {
    version: 57,
    sql: `
CREATE TABLE review_tree_superseded_launches_v1 (
  tree_id TEXT NOT NULL,
  launch_id TEXT NOT NULL,
  repair_work_id TEXT NOT NULL REFERENCES review_tree_repair_work_v2(id),
  superseded_at TEXT NOT NULL,
  PRIMARY KEY (tree_id, launch_id),
  FOREIGN KEY (tree_id, launch_id) REFERENCES review_tree_launch_materials_v1(tree_id, launch_id)
);
CREATE TRIGGER review_tree_superseded_launches_v1_immutable BEFORE UPDATE ON review_tree_superseded_launches_v1 BEGIN SELECT RAISE(ABORT, 'superseded repair launch is immutable'); END;
CREATE TRIGGER review_tree_superseded_launches_v1_no_delete BEFORE DELETE ON review_tree_superseded_launches_v1 BEGIN SELECT RAISE(ABORT, 'superseded repair launch is immutable'); END;
`,
  },
  {
    version: 58,
    sql: `
-- final_evidence_digest is a content digest. Independent trees with the same
-- final finding set (especially []) legitimately share it; tree identity is
-- carried by the primary key and accepted_adjudication_digest instead.
-- final_evidence_digest v2 is domain-bound to tree and engine identity in the
-- repository boundary. The existing UNIQUE constraint therefore remains a
-- useful corruption fence even when independent trees have identical findings.
SELECT 1;
`,
  },
  {
    version: 59,
    sql: `
-- v54 predated immutable admission receipts and omitted ADMITTED trees that
-- crashed before launch material registration. They have no repair authority.
INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at)
SELECT lower(hex(randomblob(16))), tree.repository_id, 'review.tree.repair.material_failed', tree.id,
  json_object('custody', 'legacy_custody_unknown', 'reason', 'admitted_launch_material_absent'), CURRENT_TIMESTAMP
FROM review_agent_trees_v2 tree
WHERE tree.state = 'ADMITTED'
  AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id);
INSERT INTO review_tree_execution_fences_v1 (tree_id, fence, terminal_kind, updated_at)
SELECT tree.id, 1, 'owner_confirmation', CURRENT_TIMESTAMP
FROM review_agent_trees_v2 tree
WHERE tree.state = 'ADMITTED'
  AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
ON CONFLICT(tree_id) DO UPDATE SET fence = review_tree_execution_fences_v1.fence + 1,
  terminal_kind = COALESCE(review_tree_execution_fences_v1.terminal_kind, 'owner_confirmation'), updated_at = excluded.updated_at;
UPDATE review_jobs SET state = 'FAILED', finished_at = CURRENT_TIMESTAMP, error = 'legacy_custody_unknown',
  completion_code = 'legacy_custody_unknown', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
WHERE state IN ('QUEUED','RUNNING') AND id IN (
  SELECT owner.job_id FROM review_tree_job_owners_v1 owner JOIN review_agent_trees_v2 tree ON tree.id = owner.tree_id
  WHERE tree.state = 'ADMITTED' AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
);
`,
  },
  {
    version: 60,
    sql: `
-- One immutable semantic tree may be published again only under a materially
-- new evidence/request epoch. Preserve every historical binding and move the
-- tree's pointer to the newest pending binding instead of rewriting history.
DROP TRIGGER review_agent_trees_v2_publication_binding;
ALTER TABLE review_tree_publication_intents_v2 RENAME TO review_tree_publication_intents_v2_old;
CREATE TABLE review_tree_publication_intents_v2 (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  authority_digest TEXT NOT NULL CHECK (length(authority_digest) = 64 AND authority_digest NOT GLOB '*[^0-9a-f]*' AND authority_digest = lower(authority_digest)),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  accepted_synthesis_digest TEXT NOT NULL CHECK (length(accepted_synthesis_digest) = 64 AND accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*' AND accepted_synthesis_digest = lower(accepted_synthesis_digest)),
  evidence_epoch TEXT NOT NULL,
  request_epoch TEXT,
  ci_fingerprint TEXT,
  description_identity_json TEXT,
  action_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PENDING','COMPLETED','RELEASED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO review_tree_publication_intents_v2 SELECT * FROM review_tree_publication_intents_v2_old;
DROP TABLE review_tree_publication_intents_v2_old;
CREATE UNIQUE INDEX review_tree_publication_intents_v2_live_action
  ON review_tree_publication_intents_v2(action_key) WHERE state <> 'RELEASED';
CREATE TRIGGER review_agent_trees_v2_publication_binding
BEFORE UPDATE OF state ON review_agent_trees_v2
WHEN NEW.state IN ('FINALIZING','COMPLETED') AND NOT EXISTS (
  SELECT 1 FROM review_tree_publication_intents_v2 i
  WHERE i.id = NEW.publication_intent_id AND i.tree_id = NEW.id
    AND i.authority_digest = NEW.authority_digest AND i.snapshot_digest = NEW.snapshot_digest
    AND i.accepted_synthesis_digest = NEW.accepted_synthesis_digest
    AND (NEW.state <> 'COMPLETED' OR i.state = 'COMPLETED')
)
BEGIN SELECT RAISE(ABORT, 'review tree publication intent does not match tree identity'); END;
CREATE TRIGGER review_owner_cannot_create_tree_intent_v1 BEFORE INSERT ON review_tree_publication_intents_v2
WHEN EXISTS (SELECT 1 FROM review_owner_confirmations_v1 o WHERE o.tree_id = NEW.tree_id)
BEGIN SELECT RAISE(ABORT, 'owner confirmation cannot create publication intent'); END;

-- A v59 controller could confirm the remote action and then fail while trying
-- to complete a reused FINALIZING tree through its historical binding. Repair
-- only exact confirmed action/source tuples; this path never performs a POST.
INSERT OR IGNORE INTO review_tree_publication_intents_v2
  (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
SELECT 'reuse:' || publication.id, tree.id, tree.authority_digest, tree.snapshot_digest, tree.accepted_synthesis_digest,
  publication.evidence_epoch, publication.request_epoch, publication.ci_fingerprint,
  json_object('observedDescriptionDigest', publication.observed_description_digest, 'projectionDigest', publication.projection_digest, 'descriptionSnapshotKey', publication.description_snapshot_key),
  publication.action_key, 'COMPLETED', actions.confirmed_at, actions.confirmed_at
FROM review_agent_trees_v2 tree
JOIN review_publication_intents publication ON publication.source_tree_id = tree.id
  AND publication.source_snapshot_digest = tree.snapshot_digest
  AND publication.accepted_synthesis_digest = tree.accepted_synthesis_digest
JOIN action_reservations actions ON actions.publication_intent_id = publication.id
  AND actions.state = 'CONFIRMED' AND actions.confirmed_at IS NOT NULL
WHERE tree.state = 'FINALIZING' AND publication.state = 'CONFIRMED' AND publication.channel = 'review'
  AND NOT EXISTS (
    SELECT 1 FROM action_reservations newer_actions
    JOIN review_publication_intents newer_publication ON newer_publication.id = newer_actions.publication_intent_id
    WHERE newer_publication.source_tree_id = tree.id AND newer_actions.state = 'CONFIRMED'
      AND newer_actions.confirmed_at > actions.confirmed_at
  );
UPDATE review_agent_trees_v2
SET publication_intent_id = (
  SELECT 'reuse:' || publication.id FROM review_publication_intents publication
  JOIN action_reservations actions ON actions.publication_intent_id = publication.id
  WHERE publication.source_tree_id = review_agent_trees_v2.id AND publication.state = 'CONFIRMED' AND actions.state = 'CONFIRMED'
  ORDER BY actions.confirmed_at DESC LIMIT 1
), updated_at = CURRENT_TIMESTAMP
WHERE state = 'FINALIZING' AND EXISTS (
  SELECT 1 FROM review_tree_publication_intents_v2 binding
  WHERE binding.id = (
    SELECT 'reuse:' || publication.id FROM review_publication_intents publication
    JOIN action_reservations actions ON actions.publication_intent_id = publication.id
    WHERE publication.source_tree_id = review_agent_trees_v2.id AND publication.state = 'CONFIRMED' AND actions.state = 'CONFIRMED'
    ORDER BY actions.confirmed_at DESC LIMIT 1
  ) AND binding.state = 'COMPLETED'
);
UPDATE review_tree_adjudication_states_v1 SET state = 'COMPLETED', updated_at = CURRENT_TIMESTAMP
WHERE state = 'FINALIZING' AND tree_id IN (
  SELECT tree.id FROM review_agent_trees_v2 tree JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id
  WHERE tree.state = 'FINALIZING' AND binding.state = 'COMPLETED'
);
UPDATE review_agent_trees_v2 SET state = 'COMPLETED', lease_token = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE state = 'FINALIZING' AND EXISTS (
  SELECT 1 FROM review_tree_publication_intents_v2 binding
  WHERE binding.id = review_agent_trees_v2.publication_intent_id AND binding.tree_id = review_agent_trees_v2.id AND binding.state = 'COMPLETED'
);
UPDATE review_jobs SET state = 'COMPLETED', error = NULL, completion_code = 'completed_publication', heartbeat_at = NULL,
  lease_expires_at = NULL, claim_token = NULL, finished_at = COALESCE((
    SELECT actions.confirmed_at FROM action_reservations actions
    JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id
    WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch = review_jobs.evidence_epoch
      AND actions.state = 'CONFIRMED' AND publication.source_tree_id IN (
        SELECT owner.tree_id FROM review_tree_job_owners_v1 owner WHERE owner.job_id = review_jobs.id AND owner.evidence_epoch = review_jobs.evidence_epoch
      ) ORDER BY actions.confirmed_at DESC LIMIT 1
  ), CURRENT_TIMESTAMP)
WHERE state IN ('FAILED','CANCELLED') AND EXISTS (
  SELECT 1 FROM action_reservations actions
  JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id
  JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id AND tree.state = 'COMPLETED'
  WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch = review_jobs.evidence_epoch AND actions.state = 'CONFIRMED'
);
UPDATE review_runs SET state = 'COMPLETED', error = NULL, outcome_kind = 'completed_publication', outcome_code = 'publication_confirmed',
  phase = 'publication', verdict = (
    SELECT publication.verdict FROM action_reservations actions
    JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id
    WHERE actions.owner_job_id = review_runs.job_id AND actions.owner_job_epoch = review_runs.evidence_epoch AND actions.state = 'CONFIRMED'
    ORDER BY actions.confirmed_at DESC LIMIT 1
  ), finished_at = COALESCE((
    SELECT actions.confirmed_at FROM action_reservations actions
    WHERE actions.owner_job_id = review_runs.job_id AND actions.owner_job_epoch = review_runs.evidence_epoch AND actions.state = 'CONFIRMED'
    ORDER BY actions.confirmed_at DESC LIMIT 1
  ), CURRENT_TIMESTAMP)
WHERE id = (SELECT latest.id FROM review_runs latest WHERE latest.job_id = review_runs.job_id ORDER BY latest.attempt DESC LIMIT 1)
  AND EXISTS (SELECT 1 FROM review_jobs jobs WHERE jobs.id = review_runs.job_id AND jobs.state = 'COMPLETED' AND jobs.completion_code = 'completed_publication');
`,
  },
  {
    version: 61,
    sql: `
-- Recover an exact confirmed action that reached GitHub after v60 but whose
-- controller exited before completing its current native binding and owner.
UPDATE review_tree_publication_intents_v2 AS binding SET state = 'COMPLETED', updated_at = CURRENT_TIMESTAMP
WHERE binding.state = 'PENDING' AND EXISTS (
  SELECT 1 FROM review_agent_trees_v2 tree
  JOIN review_publication_intents publication ON publication.source_tree_id = tree.id
    AND publication.source_snapshot_digest = tree.snapshot_digest
    AND publication.accepted_synthesis_digest = tree.accepted_synthesis_digest
  JOIN action_reservations actions ON actions.publication_intent_id = publication.id
  WHERE tree.publication_intent_id = binding.id AND tree.state = 'FINALIZING'
    AND publication.state = 'CONFIRMED' AND actions.state = 'CONFIRMED'
    AND actions.identity_digest = publication.identity_digest
    AND actions.action_key = publication.action_key
    AND binding.tree_id = tree.id
    AND binding.authority_digest = tree.authority_digest
    AND binding.snapshot_digest = tree.snapshot_digest
    AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
    AND publication.evidence_epoch = binding.evidence_epoch
    AND publication.request_epoch IS binding.request_epoch
    AND publication.ci_fingerprint IS binding.ci_fingerprint
    AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
    AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
    AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
    AND binding.action_key = publication.action_key
    AND EXISTS (
      SELECT 1 FROM review_tree_job_owners_v1 owner
      WHERE owner.tree_id = tree.id AND owner.job_id = actions.owner_job_id
        AND owner.evidence_epoch = actions.owner_job_epoch
        AND owner.claim_token = actions.owner_claim_token
    )
);
UPDATE review_tree_adjudication_states_v1 SET state = 'COMPLETED', updated_at = CURRENT_TIMESTAMP
WHERE state = 'FINALIZING' AND tree_id IN (
  SELECT tree.id FROM review_agent_trees_v2 tree JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id
  WHERE tree.state = 'FINALIZING' AND binding.state = 'COMPLETED'
);
UPDATE review_agent_trees_v2 SET state = 'COMPLETED', lease_token = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE state = 'FINALIZING' AND EXISTS (
  SELECT 1 FROM review_tree_publication_intents_v2 binding
  WHERE binding.id = review_agent_trees_v2.publication_intent_id AND binding.tree_id = review_agent_trees_v2.id AND binding.state = 'COMPLETED'
);
UPDATE review_jobs SET state = 'COMPLETED', error = NULL, completion_code = 'completed_publication', heartbeat_at = NULL,
  lease_expires_at = NULL, claim_token = NULL, finished_at = COALESCE((
    SELECT actions.confirmed_at FROM action_reservations actions
    JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id
    JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id AND tree.state = 'COMPLETED'
    JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id
    WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch = review_jobs.evidence_epoch AND actions.state = 'CONFIRMED'
      AND actions.identity_digest = publication.identity_digest AND actions.action_key = publication.action_key
      AND publication.source_snapshot_digest = tree.snapshot_digest AND publication.accepted_synthesis_digest = tree.accepted_synthesis_digest
      AND tree.publication_intent_id = binding.id AND binding.tree_id = tree.id
      AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
      AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
      AND binding.evidence_epoch = publication.evidence_epoch AND binding.request_epoch IS publication.request_epoch
      AND binding.ci_fingerprint IS publication.ci_fingerprint
      AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
      AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
      AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
      AND binding.action_key = publication.action_key
      AND EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner WHERE owner.tree_id = tree.id AND owner.job_id = review_jobs.id AND owner.evidence_epoch = review_jobs.evidence_epoch AND owner.claim_token = actions.owner_claim_token)
    ORDER BY actions.confirmed_at DESC LIMIT 1
  ), CURRENT_TIMESTAMP)
WHERE state IN ('RUNNING','FAILED','CANCELLED') AND EXISTS (
  SELECT 1 FROM action_reservations actions
  JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id
  JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id AND tree.state = 'COMPLETED'
  JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id
  WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch = review_jobs.evidence_epoch AND actions.state = 'CONFIRMED'
    AND actions.identity_digest = publication.identity_digest AND actions.action_key = publication.action_key
    AND publication.source_snapshot_digest = tree.snapshot_digest AND publication.accepted_synthesis_digest = tree.accepted_synthesis_digest
    AND binding.tree_id = tree.id AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
    AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest AND binding.state = 'COMPLETED'
    AND binding.evidence_epoch = publication.evidence_epoch AND binding.request_epoch IS publication.request_epoch
    AND binding.ci_fingerprint IS publication.ci_fingerprint
    AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
    AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
    AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
    AND binding.action_key = publication.action_key
    AND EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner WHERE owner.tree_id = tree.id AND owner.job_id = review_jobs.id AND owner.evidence_epoch = review_jobs.evidence_epoch AND owner.claim_token = actions.owner_claim_token)
);
UPDATE review_runs SET state = 'COMPLETED', error = NULL, outcome_kind = 'completed_publication', outcome_code = 'completed_publication', phase = 'publication',
  verdict = (SELECT publication.verdict FROM action_reservations actions JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id WHERE actions.owner_job_id = review_runs.job_id AND actions.owner_job_epoch = review_runs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC LIMIT 1),
  finished_at = COALESCE((SELECT actions.confirmed_at FROM action_reservations actions WHERE actions.owner_job_id = review_runs.job_id AND actions.owner_job_epoch = review_runs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC LIMIT 1), CURRENT_TIMESTAMP)
WHERE state IN ('RUNNING','FAILED','CANCELLED')
  AND EXISTS (SELECT 1 FROM review_jobs jobs WHERE jobs.id = review_runs.job_id AND jobs.evidence_epoch = review_runs.evidence_epoch AND jobs.state = 'COMPLETED' AND jobs.completion_code = 'completed_publication')
  AND EXISTS (
    SELECT 1 FROM action_reservations actions
    JOIN review_publication_intents publication ON publication.id = actions.publication_intent_id
    JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id AND tree.state = 'COMPLETED'
    JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id
    WHERE actions.owner_job_id = review_runs.job_id AND actions.owner_job_epoch = review_runs.evidence_epoch AND actions.state = 'CONFIRMED'
      AND actions.identity_digest = publication.identity_digest AND actions.action_key = publication.action_key
      AND publication.source_snapshot_digest = tree.snapshot_digest AND publication.accepted_synthesis_digest = tree.accepted_synthesis_digest
      AND binding.tree_id = tree.id AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
      AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest AND binding.state = 'COMPLETED'
      AND binding.evidence_epoch = publication.evidence_epoch AND binding.request_epoch IS publication.request_epoch
      AND binding.ci_fingerprint IS publication.ci_fingerprint
      AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
      AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
      AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
      AND binding.action_key = publication.action_key
      AND EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner WHERE owner.tree_id = tree.id AND owner.job_id = review_runs.job_id AND owner.evidence_epoch = review_runs.evidence_epoch AND owner.claim_token = actions.owner_claim_token)
  );
`,
  },
  {
    version: 62,
    sql: `
-- Runtime/storage authority hardening release marker. Version 61 performs the
-- exact confirmed-action repair; version 62 ensures already-v61 installations
-- cannot be mistaken for this hardened runtime during operational rollout.
SELECT 1;
`,
  },
  {
    version: 63,
    sql: `
UPDATE review_runs SET outcome_kind = 'completed_publication', outcome_code = 'completed_publication'
WHERE outcome_kind = 'published' AND EXISTS (
  SELECT 1 FROM review_jobs job WHERE job.id = review_runs.job_id
    AND job.state = 'COMPLETED' AND job.completion_code = 'completed_publication'
);
UPDATE review_jobs SET state = 'FAILED', error = 'legacy_publication_authority_unknown',
  completion_code = 'legacy_publication_authority_unknown'
WHERE state = 'COMPLETED' AND completion_code = 'completed_publication' AND NOT EXISTS (
  SELECT 1 FROM action_reservations action
  JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
  LEFT JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id
  LEFT JOIN review_tree_publication_intents_v2 binding ON binding.tree_id = tree.id
    AND binding.action_key = publication.action_key AND binding.evidence_epoch = publication.evidence_epoch
    AND binding.request_epoch IS publication.request_epoch AND binding.ci_fingerprint IS publication.ci_fingerprint
  WHERE action.owner_job_id = review_jobs.id AND action.owner_job_epoch = review_jobs.evidence_epoch
    AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
    AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key
    AND (publication.source_tree_id IS NULL OR (
      tree.state = 'COMPLETED' AND binding.state = 'COMPLETED' AND binding.tree_id = tree.id
      AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
      AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
      AND binding.evidence_epoch = publication.evidence_epoch AND binding.request_epoch IS publication.request_epoch
      AND binding.ci_fingerprint IS publication.ci_fingerprint AND binding.action_key = publication.action_key
      AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
      AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
      AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
    ))
    AND EXISTS (SELECT 1 FROM review_runs run WHERE run.id = action.owner_claim_token
      AND run.job_id = review_jobs.id AND run.evidence_epoch = review_jobs.evidence_epoch)
);
UPDATE review_runs SET state = 'FAILED', error = 'legacy_publication_authority_unknown',
  outcome_kind = 'publication_reconciliation', outcome_code = 'legacy_publication_authority_unknown', phase = 'reconciliation'
WHERE state = 'COMPLETED' AND EXISTS (
  SELECT 1 FROM review_jobs job WHERE job.id = review_runs.job_id
    AND job.state = 'FAILED' AND job.completion_code = 'legacy_publication_authority_unknown'
);
`,
  },
  {
    version: 64,
    sql: `
INSERT INTO review_tree_publication_intents_v2
  (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
SELECT 'repair:' || publication.id, tree.id, tree.authority_digest, tree.snapshot_digest,
  tree.accepted_synthesis_digest, publication.evidence_epoch, publication.request_epoch, publication.ci_fingerprint,
  json_object('observedDescriptionDigest', publication.observed_description_digest,
    'projectionDigest', publication.projection_digest,
    'descriptionSnapshotKey', publication.description_snapshot_key),
  publication.action_key, 'COMPLETED', COALESCE(action.confirmed_at, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP
FROM review_publication_intents publication
JOIN action_reservations action ON action.publication_intent_id = publication.id
  AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key
JOIN review_runs owner_run ON owner_run.id = action.owner_claim_token
  AND owner_run.job_id = action.owner_job_id AND owner_run.evidence_epoch = action.owner_job_epoch
JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id
  AND tree.snapshot_digest = publication.source_snapshot_digest
  AND tree.accepted_synthesis_digest = publication.accepted_synthesis_digest
WHERE publication.channel = 'review' AND publication.state = 'CONFIRMED' AND action.state = 'CONFIRMED'
  AND action.confirmed_at IS NOT NULL AND tree.state = 'COMPLETED'
  AND NOT EXISTS (SELECT 1 FROM review_tree_publication_intents_v2 binding
    WHERE binding.tree_id = tree.id AND binding.action_key = publication.action_key
      AND binding.authority_digest = tree.authority_digest
      AND binding.snapshot_digest = tree.snapshot_digest
      AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
      AND binding.evidence_epoch = publication.evidence_epoch
      AND binding.request_epoch IS publication.request_epoch
      AND binding.ci_fingerprint IS publication.ci_fingerprint
      AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
      AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
      AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key)
ON CONFLICT(id) DO NOTHING;
UPDATE review_agent_trees_v2 AS tree SET publication_intent_id = (
  SELECT binding.id FROM review_tree_publication_intents_v2 binding
  JOIN review_publication_intents publication ON publication.source_tree_id = tree.id
    AND publication.action_key = binding.action_key AND publication.evidence_epoch = binding.evidence_epoch
    AND publication.request_epoch IS binding.request_epoch AND publication.ci_fingerprint IS binding.ci_fingerprint
  JOIN action_reservations action ON action.publication_intent_id = publication.id AND action.state = 'CONFIRMED'
    AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key
  WHERE binding.tree_id = tree.id AND binding.state = 'COMPLETED' AND publication.state = 'CONFIRMED'
    AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
    AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
    AND publication.source_snapshot_digest = tree.snapshot_digest
    AND publication.accepted_synthesis_digest = tree.accepted_synthesis_digest
    AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
    AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
    AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
  ORDER BY action.confirmed_at DESC, action.id DESC LIMIT 1
), updated_at = CURRENT_TIMESTAMP
WHERE tree.state = 'COMPLETED' AND EXISTS (
  SELECT 1 FROM review_tree_publication_intents_v2 binding
  JOIN review_publication_intents publication ON publication.source_tree_id = tree.id AND publication.action_key = binding.action_key
  JOIN action_reservations action ON action.publication_intent_id = publication.id AND action.state = 'CONFIRMED'
    AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key
  WHERE binding.tree_id = tree.id AND binding.state = 'COMPLETED' AND publication.state = 'CONFIRMED'
    AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
    AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
    AND binding.evidence_epoch = publication.evidence_epoch AND binding.request_epoch IS publication.request_epoch
    AND binding.ci_fingerprint IS publication.ci_fingerprint
    AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
    AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
    AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
);
CREATE TRIGGER review_tree_publication_binding_identity_immutable_v1 BEFORE UPDATE ON review_tree_publication_intents_v2
WHEN OLD.id <> NEW.id OR OLD.tree_id <> NEW.tree_id OR OLD.authority_digest <> NEW.authority_digest
  OR OLD.snapshot_digest <> NEW.snapshot_digest OR OLD.accepted_synthesis_digest <> NEW.accepted_synthesis_digest
  OR OLD.evidence_epoch <> NEW.evidence_epoch OR OLD.request_epoch IS NOT NEW.request_epoch
  OR OLD.ci_fingerprint IS NOT NEW.ci_fingerprint OR OLD.description_identity_json IS NOT NEW.description_identity_json
  OR OLD.action_key <> NEW.action_key
BEGIN SELECT RAISE(ABORT, 'review tree publication binding identity is immutable'); END;
CREATE TRIGGER review_tree_publication_binding_state_monotonic_v1 BEFORE UPDATE ON review_tree_publication_intents_v2
WHEN OLD.state <> NEW.state AND NOT (OLD.state = 'PENDING' AND NEW.state IN ('COMPLETED','RELEASED'))
BEGIN SELECT RAISE(ABORT, 'review tree publication binding state is monotonic'); END;
CREATE TRIGGER review_tree_publication_binding_no_delete_v1 BEFORE DELETE ON review_tree_publication_intents_v2
BEGIN SELECT RAISE(ABORT, 'review tree publication bindings are append-only'); END;
`,
  },
  {
    version: 65,
    sql: `
UPDATE review_jobs AS job SET state = 'COMPLETED', error = NULL, completion_code = 'completed_publication'
WHERE job.state = 'FAILED' AND job.completion_code = 'legacy_publication_authority_unknown' AND EXISTS (
  SELECT 1 FROM action_reservations action
  JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
  LEFT JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id
  LEFT JOIN review_tree_publication_intents_v2 binding ON binding.tree_id = tree.id
    AND binding.action_key = publication.action_key AND binding.evidence_epoch = publication.evidence_epoch
    AND binding.request_epoch IS publication.request_epoch AND binding.ci_fingerprint IS publication.ci_fingerprint
  JOIN review_runs run ON run.id = action.owner_claim_token AND run.job_id = job.id AND run.evidence_epoch = job.evidence_epoch
  WHERE action.owner_job_id = job.id AND action.owner_job_epoch = job.evidence_epoch
    AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
    AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key
    AND (publication.source_tree_id IS NULL OR (
      tree.state = 'COMPLETED' AND binding.state = 'COMPLETED'
      AND binding.authority_digest = tree.authority_digest AND binding.snapshot_digest = tree.snapshot_digest
      AND binding.accepted_synthesis_digest = tree.accepted_synthesis_digest
      AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = publication.observed_description_digest
      AND json_extract(binding.description_identity_json, '$.projectionDigest') = publication.projection_digest
      AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = publication.description_snapshot_key
    ))
);
UPDATE review_runs AS run SET state = 'COMPLETED', error = NULL, outcome_kind = 'completed_publication',
  outcome_code = CASE WHEN EXISTS (
    SELECT 1 FROM action_reservations action WHERE action.owner_claim_token = run.id
      AND json_extract(action.detail_json, '$.event') = 'post-confirmed'
  ) THEN 'publication_confirmed' ELSE 'publication_reconciled' END,
  phase = 'publication'
WHERE run.state = 'FAILED' AND run.outcome_code = 'legacy_publication_authority_unknown'
  AND EXISTS (SELECT 1 FROM review_jobs job WHERE job.id = run.job_id AND job.evidence_epoch = run.evidence_epoch
    AND job.state = 'COMPLETED' AND job.completion_code = 'completed_publication');
UPDATE review_runs SET outcome_code = 'publication_confirmed'
WHERE outcome_kind = 'completed_publication' AND outcome_code = 'completed_publication';
`,
  },
  {
    version: 66,
    sql: `
UPDATE review_runs AS run SET state = 'FAILED', finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP),
  error = 'superseded_publication_continuation', outcome_kind = 'retryable_lane_runtime_failure',
  outcome_code = 'superseded_publication_continuation', phase = 'publication'
WHERE run.state = 'RUNNING' AND EXISTS (
  SELECT 1 FROM review_jobs job WHERE job.id = run.job_id AND job.state = 'COMPLETED'
    AND job.completion_code = 'completed_publication'
) AND NOT EXISTS (
  SELECT 1 FROM action_reservations action JOIN review_publication_intents publication
    ON publication.id = action.publication_intent_id
  WHERE action.owner_job_id = run.job_id AND action.owner_claim_token = run.id
    AND action.owner_job_epoch = run.evidence_epoch AND action.state = 'CONFIRMED'
    AND publication.state = 'CONFIRMED' AND action.identity_digest = publication.identity_digest
    AND action.action_key = publication.action_key
);
UPDATE review_jobs AS job SET state = 'FAILED', error = 'legacy_publication_authority_unknown',
  completion_code = 'legacy_publication_authority_unknown'
WHERE job.state = 'COMPLETED' AND job.completion_code = 'completed_publication' AND EXISTS (
  SELECT 1 FROM review_publication_intents publication
  JOIN action_reservations action ON action.publication_intent_id = publication.id
  JOIN review_tree_publication_intents_v2 binding ON binding.id = 'repair:' || publication.id
  WHERE action.owner_job_id = job.id AND publication.source_tree_id = binding.tree_id
    AND (publication.channel <> 'review' OR action.confirmed_at IS NULL
      OR action.owner_job_epoch IS NULL OR action.owner_claim_token IS NULL
      OR NOT EXISTS (SELECT 1 FROM review_runs run WHERE run.id = action.owner_claim_token
        AND run.job_id = action.owner_job_id AND run.evidence_epoch = action.owner_job_epoch))
);
`,
  },
  {
    version: 67,
    sql: `
UPDATE review_runs AS run SET
  state = (SELECT job.state FROM review_jobs job WHERE job.id = run.job_id),
  finished_at = COALESCE(finished_at, (SELECT job.finished_at FROM review_jobs job WHERE job.id = run.job_id), CURRENT_TIMESTAMP),
  error = COALESCE(error, (SELECT job.error FROM review_jobs job WHERE job.id = run.job_id), 'orphan_run_terminalized'),
  outcome_kind = COALESCE(outcome_kind, CASE (SELECT job.state FROM review_jobs job WHERE job.id = run.job_id)
    WHEN 'CANCELLED' THEN 'claim_cancelled' ELSE 'retryable_lane_runtime_failure' END),
  outcome_code = COALESCE(outcome_code, (SELECT job.completion_code FROM review_jobs job WHERE job.id = run.job_id), 'orphan_run_terminalized'),
  phase = COALESCE(phase, 'operator')
WHERE run.state = 'RUNNING' AND EXISTS (
  SELECT 1 FROM review_jobs job WHERE job.id = run.job_id
    AND job.state IN ('COMPLETED','FAILED','CANCELLED')
    AND NOT (job.state = 'RUNNING' AND job.claim_token = run.id AND job.evidence_epoch = run.evidence_epoch)
);
UPDATE review_tree_adjudication_states_v1 SET state = 'FAILED', lease_token = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE tree_id IN (
  SELECT tree.id FROM review_agent_trees_v2 tree
  WHERE tree.state NOT IN ('COMPLETED','FAILED','CANCELLED')
    AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
    AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner JOIN review_jobs job ON job.id = owner.job_id
      WHERE owner.tree_id = tree.id AND job.state IN ('QUEUED','RUNNING'))
);
UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = CURRENT_TIMESTAMP
WHERE state = 'PENDING' AND tree_id IN (
  SELECT tree.id FROM review_agent_trees_v2 tree
  WHERE tree.state NOT IN ('COMPLETED','FAILED','CANCELLED')
    AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
    AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner JOIN review_jobs job ON job.id = owner.job_id
      WHERE owner.tree_id = tree.id AND job.state IN ('QUEUED','RUNNING'))
);
UPDATE review_agent_trees_v2 AS tree SET state = 'FAILED', failure_code = 'legacy_custody_unknown',
  publication_intent_id = NULL, accepted_synthesis_digest = NULL,
  master_session_id = COALESCE(master_session_id, 'legacy-custody-unknown'),
  state_path = COALESCE(state_path, '/legacy-custody-unknown/' || id),
  lease_token = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP
WHERE tree.state NOT IN ('COMPLETED','FAILED','CANCELLED')
  AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
  AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner JOIN review_jobs job ON job.id = owner.job_id
    WHERE owner.tree_id = tree.id AND job.state IN ('QUEUED','RUNNING'));
`,
  },
  {
    version: 68,
    sql: `
CREATE TABLE review_tree_state_reclaims_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE CASCADE,
  reclaimed_at TEXT NOT NULL
);
`,
  },
  {
    version: 69,
    sql: `
DROP TRIGGER action_reservations_v49_monotonic;
CREATE TRIGGER action_reservations_v49_monotonic BEFORE UPDATE ON action_reservations
WHEN NEW.publication_intent_id <> OLD.publication_intent_id OR NEW.identity_digest <> OLD.identity_digest OR NEW.repository_id <> OLD.repository_id OR NEW.pull_request_number <> OLD.pull_request_number OR NEW.head_sha <> OLD.head_sha OR NEW.action_key <> OLD.action_key
 OR (OLD.state NOT IN ('PENDING','DEFERRED') AND OLD.owner_job_id IS NOT NULL AND (NEW.owner_job_id IS NOT OLD.owner_job_id OR NEW.owner_job_epoch IS NOT OLD.owner_job_epoch OR NEW.owner_claim_token IS NOT OLD.owner_claim_token))
 OR (OLD.publication_target IS NOT NULL AND NEW.publication_target IS NOT OLD.publication_target)
 OR (OLD.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT') AND NEW.state IN ('PENDING','DEFERRED','RESERVED'))
 OR (OLD.state IN ('CONFIRMED','ABSENT') AND NEW.state <> OLD.state)
 OR (OLD.state = 'RELEASED' AND NOT (NEW.state = 'PENDING' AND OLD.publication_target IS NULL AND OLD.post_fenced_at IS NULL AND OLD.confirmed_at IS NULL AND OLD.absent_at IS NULL AND NEW.released_at IS NULL
   AND EXISTS (SELECT 1 FROM review_publication_intents publication WHERE publication.id = OLD.publication_intent_id AND publication.source_tree_id IS NOT NULL)))
BEGIN SELECT RAISE(ABORT, 'publication action is monotonic'); END;
`,
  },
  {
    version: 70,
    sql: `
CREATE TABLE review_unfenced_publication_recoveries_v1 (
  action_id TEXT PRIMARY KEY REFERENCES action_reservations(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE CASCADE,
  attempted_at TEXT NOT NULL
);
`,
  },
  {
    version: 71,
    sql: `
CREATE TABLE review_tree_snapshot_reclaims_v1 (
  digest TEXT PRIMARY KEY CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  reclaimed_bytes INTEGER NOT NULL CHECK (reclaimed_bytes >= 0),
  reclaimed_at TEXT NOT NULL
);
DROP TRIGGER review_tree_launch_materials_v1_immutable;
CREATE TRIGGER review_tree_launch_materials_v1_immutable BEFORE UPDATE ON review_tree_launch_materials_v1
WHEN NOT (OLD.tree_id = NEW.tree_id AND OLD.launch_id = NEW.launch_id AND OLD.snapshot_digest = NEW.snapshot_digest
  AND OLD.material_digest = NEW.material_digest AND OLD.material_json = NEW.material_json AND OLD.created_at = NEW.created_at
  AND OLD.snapshot_content_digest IS NOT NULL AND NEW.snapshot_content_digest IS NULL
  AND (EXISTS (SELECT 1 FROM review_agent_trees_v2 tree JOIN review_tree_state_reclaims_v1 reclaim ON reclaim.tree_id = tree.id
      WHERE tree.id = OLD.tree_id AND tree.state IN ('COMPLETED','FAILED','CANCELLED'))
    OR EXISTS (SELECT 1 FROM review_agent_trees_v2 tree JOIN review_tree_adjudication_states_v1 adjudication ON adjudication.tree_id = tree.id
      WHERE tree.id = OLD.tree_id AND tree.state = 'FINALIZING' AND adjudication.state = 'FINALIZING'
        AND adjudication.accepted_adjudication_digest IS NOT NULL AND adjudication.final_evidence_digest IS NOT NULL)))
BEGIN SELECT RAISE(ABORT, 'launch material is immutable'); END;
DROP TRIGGER review_tree_snapshot_blobs_v1_no_delete;
CREATE TRIGGER review_tree_snapshot_blobs_v1_no_delete BEFORE DELETE ON review_tree_snapshot_blobs_v1
WHEN NOT EXISTS (SELECT 1 FROM review_tree_snapshot_reclaims_v1 reclaim WHERE reclaim.digest = OLD.digest)
  OR EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.snapshot_content_digest = OLD.digest)
BEGIN SELECT RAISE(ABORT, 'snapshot bytes are immutable'); END;
`,
  },
  {
    version: 72,
    sql: `
DROP TRIGGER review_adjudication_attempts_v1_monotonic;
DROP INDEX review_adjudication_attempts_v1_live;
DROP INDEX review_adjudication_attempts_v1_accepted;
ALTER TABLE review_adjudication_attempts_v1 RENAME TO review_adjudication_attempts_v1_old;
CREATE TABLE review_adjudication_attempts_v1 (
  id TEXT PRIMARY KEY, tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 10), state TEXT NOT NULL CHECK (state IN ('ALLOCATED','SUBMITTED','ACCEPTED','REJECTED','EXHAUSTED')),
  engine_binding_digest TEXT NOT NULL REFERENCES review_engine_bindings_v1(digest) ON DELETE RESTRICT,
  raw_evidence_digest TEXT NOT NULL CHECK (length(raw_evidence_digest) = 64 AND raw_evidence_digest NOT GLOB '*[^0-9a-f]*'),
  receipt_ledger_digest TEXT NOT NULL CHECK (length(receipt_ledger_digest) = 64 AND receipt_ledger_digest NOT GLOB '*[^0-9a-f]*'),
  validated_findings_digest TEXT NOT NULL CHECK (length(validated_findings_digest) = 64 AND validated_findings_digest NOT GLOB '*[^0-9a-f]*'),
  candidate_digest TEXT, candidate_json TEXT, accepted_adjudication_digest TEXT, rejection_code TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, submitted_at TEXT, finished_at TEXT,
  UNIQUE(tree_id, attempt),
  CHECK ((candidate_digest IS NULL AND candidate_json IS NULL) OR (length(candidate_digest) = 64 AND candidate_digest NOT GLOB '*[^0-9a-f]*' AND json_valid(candidate_json) = 1 AND length(CAST(candidate_json AS BLOB)) <= 262144)),
  CHECK (accepted_adjudication_digest IS NULL OR (length(accepted_adjudication_digest) = 64 AND accepted_adjudication_digest NOT GLOB '*[^0-9a-f]*')),
  CHECK (state <> 'ACCEPTED' OR accepted_adjudication_digest IS NOT NULL)
);
INSERT INTO review_adjudication_attempts_v1 SELECT * FROM review_adjudication_attempts_v1_old;
DROP TABLE review_adjudication_attempts_v1_old;
CREATE UNIQUE INDEX review_adjudication_attempts_v1_live ON review_adjudication_attempts_v1(tree_id) WHERE state IN ('ALLOCATED','SUBMITTED');
CREATE UNIQUE INDEX review_adjudication_attempts_v1_accepted ON review_adjudication_attempts_v1(tree_id) WHERE state = 'ACCEPTED';
CREATE TRIGGER review_adjudication_attempts_v1_monotonic BEFORE UPDATE ON review_adjudication_attempts_v1
WHEN NEW.id <> OLD.id OR NEW.tree_id <> OLD.tree_id OR NEW.attempt <> OLD.attempt OR NEW.engine_binding_digest <> OLD.engine_binding_digest
  OR NEW.raw_evidence_digest <> OLD.raw_evidence_digest OR NEW.receipt_ledger_digest <> OLD.receipt_ledger_digest OR NEW.validated_findings_digest <> OLD.validated_findings_digest
  OR (OLD.candidate_digest IS NOT NULL AND (NEW.candidate_digest IS NOT OLD.candidate_digest OR NEW.candidate_json IS NOT OLD.candidate_json))
  OR (OLD.accepted_adjudication_digest IS NOT NULL AND NEW.accepted_adjudication_digest IS NOT OLD.accepted_adjudication_digest)
  OR NOT (NEW.state = OLD.state OR (OLD.state = 'ALLOCATED' AND NEW.state IN ('SUBMITTED','REJECTED','EXHAUSTED')) OR (OLD.state = 'SUBMITTED' AND NEW.state IN ('ACCEPTED','REJECTED','EXHAUSTED')))
BEGIN SELECT RAISE(ABORT, 'adjudication attempt is immutable or non-monotonic'); END;
`,
  },
  {
    version: 73,
    sql: `
-- Independent lane and wrap-up session custody.  This migration is additive:
-- the historical v2 controller tables remain readable and their identifiers
-- are never reinterpreted as independent-session records.
CREATE TABLE IF NOT EXISTS review_independent_trees_v1 (
  tree_id TEXT PRIMARY KEY REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('ADMITTED','SNAPSHOT_READY','REVIEWING','WRAPUP_READY','PUBLICATION_READY','PUBLISHED','FAILED','CANCELLED','OWNER_CONFIRMATION')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_independent_trees_v1_live
  ON review_independent_trees_v1(state, updated_at)
  WHERE state NOT IN ('PUBLISHED','FAILED','CANCELLED','OWNER_CONFIRMATION');

CREATE TABLE IF NOT EXISTS review_session_bindings_v1 (
  session_binding_id TEXT PRIMARY KEY CHECK (length(CAST(session_binding_id AS BLOB)) BETWEEN 1 AND 256),
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL CHECK (length(CAST(repository_id AS BLOB)) BETWEEN 1 AND 256),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) IN (40,64) AND head_sha NOT GLOB '*[^0-9a-f]*' AND head_sha = lower(head_sha)),
  base_sha TEXT NOT NULL CHECK (length(base_sha) IN (40,64) AND base_sha NOT GLOB '*[^0-9a-f]*' AND base_sha = lower(base_sha)),
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  role TEXT NOT NULL CHECK (role IN ('LANE','WRAPUP')),
  lane TEXT CHECK (lane IS NULL OR lane IN ('A1','A2','A3','A4','A5')),
  phase TEXT CHECK (phase IS NULL OR phase IN ('SUMMARY','NORMALIZE')),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 20),
  attempt_id TEXT NOT NULL CHECK (length(CAST(attempt_id AS BLOB)) BETWEEN 1 AND 256),
  sdk_session_id TEXT NOT NULL CHECK (length(CAST(sdk_session_id AS BLOB)) BETWEEN 1 AND 256),
  state_path_digest TEXT NOT NULL CHECK (length(state_path_digest) = 64 AND state_path_digest NOT GLOB '*[^0-9a-f]*' AND state_path_digest = lower(state_path_digest)),
  prompt_digest TEXT NOT NULL CHECK (length(prompt_digest) = 64 AND prompt_digest NOT GLOB '*[^0-9a-f]*' AND prompt_digest = lower(prompt_digest)),
  engine_binding_digest TEXT NOT NULL CHECK (length(engine_binding_digest) = 64 AND engine_binding_digest NOT GLOB '*[^0-9a-f]*' AND engine_binding_digest = lower(engine_binding_digest)),
  input_set_digest TEXT NOT NULL CHECK (length(input_set_digest) = 64 AND input_set_digest NOT GLOB '*[^0-9a-f]*' AND input_set_digest = lower(input_set_digest)),
  lease_token_hash TEXT NOT NULL CHECK (length(lease_token_hash) = 64 AND lease_token_hash NOT GLOB '*[^0-9a-f]*' AND lease_token_hash = lower(lease_token_hash)),
  lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0),
  lease_expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ALLOCATED','BOUND','RUNNING','SUCCEEDED','FAILED','EXHAUSTED','CANCELLED')),
  artifact_digest TEXT CHECK (artifact_digest IS NULL OR (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest))),
  failure_receipt_digest TEXT CHECK (failure_receipt_digest IS NULL OR (length(failure_receipt_digest) = 64 AND failure_receipt_digest NOT GLOB '*[^0-9a-f]*' AND failure_receipt_digest = lower(failure_receipt_digest))),
  failure_class TEXT CHECK (failure_class IS NULL OR length(CAST(failure_class AS BLOB)) <= 256),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((role = 'LANE' AND lane IS NOT NULL AND phase IS NULL) OR (role = 'WRAPUP' AND lane IS NULL AND phase IS NOT NULL)),
  CHECK (state = 'SUCCEEDED' OR artifact_digest IS NULL),
  CHECK (state NOT IN ('FAILED','EXHAUSTED','CANCELLED') OR failure_receipt_digest IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_session_bindings_v1_active_role
  ON review_session_bindings_v1(tree_id, role, COALESCE(lane, ''), COALESCE(phase, ''))
  WHERE state IN ('ALLOCATED','BOUND','RUNNING');
CREATE UNIQUE INDEX IF NOT EXISTS review_session_bindings_v1_attempt
  ON review_session_bindings_v1(tree_id, role, COALESCE(lane, ''), COALESCE(phase, ''), attempt);
CREATE INDEX IF NOT EXISTS review_session_bindings_v1_recovery
  ON review_session_bindings_v1(tree_id, state, lease_expires_at, updated_at);

CREATE TABLE IF NOT EXISTS review_lane_documents_v1 (
  artifact_digest TEXT PRIMARY KEY CHECK (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest)),
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  lane TEXT NOT NULL CHECK (lane IN ('A1','A2','A3','A4','A5')),
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  attempt_id TEXT NOT NULL,
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*' AND descriptor_digest = lower(descriptor_digest)),
  repository_id TEXT NOT NULL,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  snapshot_digest TEXT NOT NULL CHECK (length(snapshot_digest) = 64 AND snapshot_digest NOT GLOB '*[^0-9a-f]*' AND snapshot_digest = lower(snapshot_digest)),
  prompt_digest TEXT NOT NULL CHECK (length(prompt_digest) = 64 AND prompt_digest NOT GLOB '*[^0-9a-f]*' AND prompt_digest = lower(prompt_digest)),
  engine_binding_digest TEXT NOT NULL CHECK (length(engine_binding_digest) = 64 AND engine_binding_digest NOT GLOB '*[^0-9a-f]*' AND engine_binding_digest = lower(engine_binding_digest)),
  input_set_digest TEXT NOT NULL CHECK (length(input_set_digest) = 64 AND input_set_digest NOT GLOB '*[^0-9a-f]*' AND input_set_digest = lower(input_set_digest)),
  receipt_ledger_digest TEXT NOT NULL CHECK (length(receipt_ledger_digest) = 64 AND receipt_ledger_digest NOT GLOB '*[^0-9a-f]*' AND receipt_ledger_digest = lower(receipt_ledger_digest)),
  canonical_json TEXT NOT NULL CHECK (json_valid(canonical_json) = 1 AND length(CAST(canonical_json AS BLOB)) <= 1048576),
  created_at TEXT NOT NULL,
  UNIQUE(tree_id, lane, attempt_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_lane_documents_v1_complete
  ON review_lane_documents_v1(tree_id, lane);
CREATE TRIGGER IF NOT EXISTS review_lane_documents_v1_immutable
  BEFORE UPDATE ON review_lane_documents_v1
BEGIN SELECT RAISE(ABORT, 'independent lane artifact is immutable'); END;
CREATE TRIGGER IF NOT EXISTS review_lane_documents_v1_no_delete
  BEFORE DELETE ON review_lane_documents_v1
BEGIN SELECT RAISE(ABORT, 'independent lane artifact is immutable'); END;

CREATE TABLE IF NOT EXISTS review_wrapup_attempts_v1 (
  id TEXT PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 256),
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  phase TEXT NOT NULL CHECK (phase IN ('SUMMARY','NORMALIZE')),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 5),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts = 5),
  session_binding_id TEXT NOT NULL REFERENCES review_session_bindings_v1(session_binding_id) ON DELETE RESTRICT,
  checkpoint_key TEXT NOT NULL CHECK (length(CAST(checkpoint_key AS BLOB)) BETWEEN 1 AND 256),
  input_set_digest TEXT NOT NULL CHECK (length(input_set_digest) = 64 AND input_set_digest NOT GLOB '*[^0-9a-f]*' AND input_set_digest = lower(input_set_digest)),
  prompt_digest TEXT NOT NULL CHECK (length(prompt_digest) = 64 AND prompt_digest NOT GLOB '*[^0-9a-f]*' AND prompt_digest = lower(prompt_digest)),
  engine_binding_digest TEXT NOT NULL CHECK (length(engine_binding_digest) = 64 AND engine_binding_digest NOT GLOB '*[^0-9a-f]*' AND engine_binding_digest = lower(engine_binding_digest)),
  lease_token_hash TEXT NOT NULL CHECK (length(lease_token_hash) = 64 AND lease_token_hash NOT GLOB '*[^0-9a-f]*' AND lease_token_hash = lower(lease_token_hash)),
  lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0),
  lease_expires_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ALLOCATED','BOUND','RUNNING','SUCCEEDED','FAILED','EXHAUSTED','CANCELLED')),
  artifact_digest TEXT CHECK (artifact_digest IS NULL OR (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest))),
  failure_receipt_digest TEXT CHECK (failure_receipt_digest IS NULL OR (length(failure_receipt_digest) = 64 AND failure_receipt_digest NOT GLOB '*[^0-9a-f]*' AND failure_receipt_digest = lower(failure_receipt_digest))),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tree_id, phase, attempt)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_wrapup_attempts_v1_live
  ON review_wrapup_attempts_v1(tree_id, phase)
  WHERE state IN ('ALLOCATED','BOUND','RUNNING');
CREATE INDEX IF NOT EXISTS review_wrapup_attempts_v1_recovery
  ON review_wrapup_attempts_v1(tree_id, phase, state, updated_at);

CREATE TABLE IF NOT EXISTS review_wrapup_artifacts_v1 (
  artifact_digest TEXT PRIMARY KEY CHECK (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest)),
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  phase TEXT NOT NULL CHECK (phase IN ('SUMMARY','NORMALIZE')),
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 5),
  attempt_id TEXT NOT NULL,
  input_set_digest TEXT NOT NULL CHECK (length(input_set_digest) = 64 AND input_set_digest NOT GLOB '*[^0-9a-f]*' AND input_set_digest = lower(input_set_digest)),
  canonical_json TEXT NOT NULL CHECK (json_valid(canonical_json) = 1 AND length(CAST(canonical_json AS BLOB)) <= 2097152),
  created_at TEXT NOT NULL,
  UNIQUE(tree_id, phase, attempt_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS review_wrapup_artifacts_v1_accepted
  ON review_wrapup_artifacts_v1(tree_id, phase);
CREATE TRIGGER IF NOT EXISTS review_wrapup_artifacts_v1_immutable
  BEFORE UPDATE ON review_wrapup_artifacts_v1
BEGIN SELECT RAISE(ABORT, 'independent wrap-up artifact is immutable'); END;
CREATE TRIGGER IF NOT EXISTS review_wrapup_artifacts_v1_no_delete
  BEFORE DELETE ON review_wrapup_artifacts_v1
BEGIN SELECT RAISE(ABORT, 'independent wrap-up artifact is immutable'); END;

CREATE TABLE IF NOT EXISTS review_failure_receipts_v1 (
  receipt_digest TEXT PRIMARY KEY CHECK (length(receipt_digest) = 64 AND receipt_digest NOT GLOB '*[^0-9a-f]*' AND receipt_digest = lower(receipt_digest)),
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  session_binding_id TEXT NOT NULL REFERENCES review_session_bindings_v1(session_binding_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('FAILED','INCONCLUSIVE','CANCELLED','EXHAUSTED')),
  failure_class TEXT NOT NULL CHECK (length(CAST(failure_class AS BLOB)) BETWEEN 1 AND 256),
  output_digest TEXT CHECK (output_digest IS NULL OR (length(output_digest) = 64 AND output_digest NOT GLOB '*[^0-9a-f]*' AND output_digest = lower(output_digest))),
  diagnostic TEXT CHECK (diagnostic IS NULL OR length(CAST(diagnostic AS BLOB)) <= 4096),
  canonical_json TEXT NOT NULL CHECK (json_valid(canonical_json) = 1 AND length(CAST(canonical_json AS BLOB)) <= 16384),
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS review_failure_receipts_v1_immutable
  BEFORE UPDATE ON review_failure_receipts_v1
BEGIN SELECT RAISE(ABORT, 'failure receipt is immutable'); END;
CREATE TRIGGER IF NOT EXISTS review_failure_receipts_v1_no_delete
  BEFORE DELETE ON review_failure_receipts_v1
BEGIN SELECT RAISE(ABORT, 'failure receipt is append-only'); END;

CREATE TABLE IF NOT EXISTS review_artifact_file_receipts_v1 (
  artifact_digest TEXT PRIMARY KEY CHECK (length(artifact_digest) = 64 AND artifact_digest NOT GLOB '*[^0-9a-f]*' AND artifact_digest = lower(artifact_digest)),
  tree_id TEXT NOT NULL REFERENCES review_agent_trees_v2(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL,
  artifact_kind TEXT NOT NULL CHECK (artifact_kind IN ('LANE','SUMMARY','NORMALIZE','FAILURE')),
  relative_path TEXT NOT NULL CHECK (length(CAST(relative_path AS BLOB)) BETWEEN 1 AND 4096),
  byte_length INTEGER NOT NULL CHECK (byte_length > 0 AND byte_length <= 2097152),
  created_at TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  UNIQUE(tree_id, relative_path)
);
CREATE TRIGGER IF NOT EXISTS review_artifact_file_receipts_v1_immutable
  BEFORE UPDATE ON review_artifact_file_receipts_v1
BEGIN SELECT RAISE(ABORT, 'artifact file receipt is immutable'); END;
CREATE TRIGGER IF NOT EXISTS review_artifact_file_receipts_v1_no_delete
  BEFORE DELETE ON review_artifact_file_receipts_v1
BEGIN SELECT RAISE(ABORT, 'artifact file receipt is append-only'); END;
`,
  },
  {
    version: 74,
    sql: `
CREATE TABLE review_independent_publication_provenance_v1 (
  publication_intent_id TEXT PRIMARY KEY REFERENCES review_publication_intents(id) ON DELETE RESTRICT,
  publication_identity_digest TEXT NOT NULL CHECK (length(publication_identity_digest) = 64 AND publication_identity_digest NOT GLOB '*[^0-9a-f]*'),
  source_tree_id TEXT NOT NULL REFERENCES review_independent_trees_v1(tree_id) ON DELETE RESTRICT,
  source_snapshot_digest TEXT NOT NULL CHECK (length(source_snapshot_digest) = 64 AND source_snapshot_digest NOT GLOB '*[^0-9a-f]*'),
  engine_binding_digest TEXT NOT NULL REFERENCES review_engine_bindings_v1(digest) ON DELETE RESTRICT,
  raw_evidence_digest TEXT NOT NULL, receipt_ledger_digest TEXT NOT NULL, validated_findings_digest TEXT NOT NULL,
  accepted_adjudication_digest TEXT NOT NULL, final_evidence_digest TEXT NOT NULL, accepted_synthesis_digest TEXT NOT NULL,
  provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json) = 1), created_at TEXT NOT NULL
);
CREATE TRIGGER review_independent_publication_provenance_v1_no_update BEFORE UPDATE ON review_independent_publication_provenance_v1 BEGIN SELECT RAISE(ABORT, 'independent publication provenance is immutable'); END;
CREATE TRIGGER review_independent_publication_provenance_v1_no_delete BEFORE DELETE ON review_independent_publication_provenance_v1 BEGIN SELECT RAISE(ABORT, 'independent publication provenance is immutable'); END;
DROP TRIGGER action_reservations_v51_require_native_provenance;
CREATE TRIGGER action_reservations_v51_require_native_provenance BEFORE UPDATE OF state ON action_reservations
WHEN NEW.state IN ('RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
  AND EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = NEW.publication_intent_id AND i.channel = 'review')
  AND NOT EXISTS (SELECT 1 FROM review_publication_source_provenance_v1 p WHERE p.publication_intent_id = NEW.publication_intent_id AND p.publication_identity_digest = NEW.identity_digest)
  AND NOT EXISTS (SELECT 1 FROM review_independent_publication_provenance_v1 p WHERE p.publication_intent_id = NEW.publication_intent_id AND p.publication_identity_digest = NEW.identity_digest)
BEGIN SELECT RAISE(ABORT, 'native publication requires immutable source provenance'); END;
`,
  },
  {
    version: 75,
    sql: `ALTER TABLE completed_review_snapshots ADD COLUMN verified_self_review INTEGER NOT NULL DEFAULT 0 CHECK (verified_self_review IN (0, 1));`,
  },
  {
    version: 76,
    sql: `ALTER TABLE completed_review_snapshots RENAME COLUMN verified_self_review TO verified_comment_review;`,
  },
  {
    version: 77,
    sql: `
CREATE TABLE dashboard_settings_v77 (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_concurrent_reviews INTEGER NOT NULL CHECK (max_concurrent_reviews >= 0),
  updated_at TEXT NOT NULL
);
INSERT INTO dashboard_settings_v77 (id, max_concurrent_reviews, updated_at)
  SELECT id, max_concurrent_reviews, updated_at FROM dashboard_settings;
DROP TABLE dashboard_settings;
ALTER TABLE dashboard_settings_v77 RENAME TO dashboard_settings;
`,
  },
  {
    version: 78,
    sql: `
CREATE TABLE controller_worktree_custody_v1 (
  workspace_root TEXT NOT NULL,
  checkout_name TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  evidence_epoch TEXT,
  state TEXT NOT NULL CHECK (state IN ('RESERVED','MATERIALIZING','MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','NEVER_MATERIALIZED','PRESERVED')),
  quarantine_name TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reclaimed_at TEXT,
  PRIMARY KEY (workspace_root, checkout_name)
);
CREATE INDEX controller_worktree_custody_v1_job ON controller_worktree_custody_v1(job_id, state);
CREATE INDEX controller_worktree_custody_v1_reaping ON controller_worktree_custody_v1(state, updated_at);
`,
  },
  {
    version: 79,
    sql: `ALTER TABLE controller_worktree_custody_v1 ADD COLUMN marker_digest TEXT NOT NULL DEFAULT ''`,
  },
  {
    version: 80,
    sql: `ALTER TABLE controller_worktree_custody_v1 ADD COLUMN claim_token TEXT NOT NULL DEFAULT ''`,
  },
  {
    version: 81,
    sql: `
CREATE TABLE controller_worktree_custody_v81 (
  workspace_root TEXT NOT NULL, checkout_name TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT, pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL, base_sha TEXT NOT NULL, evidence_epoch TEXT, state TEXT NOT NULL CHECK (state IN ('RESERVED','MATERIALIZING','MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','NEVER_MATERIALIZED','PRESERVED')),
  quarantine_name TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, reclaimed_at TEXT, marker_digest TEXT NOT NULL DEFAULT '', claim_token TEXT NOT NULL DEFAULT '', PRIMARY KEY (workspace_root, checkout_name)
);
INSERT INTO controller_worktree_custody_v81 SELECT workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, evidence_epoch, state, quarantine_name, created_at, updated_at, reclaimed_at, marker_digest, claim_token FROM controller_worktree_custody_v1;
DROP TABLE controller_worktree_custody_v1;
ALTER TABLE controller_worktree_custody_v81 RENAME TO controller_worktree_custody_v1;
CREATE INDEX controller_worktree_custody_v1_job ON controller_worktree_custody_v1(job_id, state);
CREATE INDEX controller_worktree_custody_v1_reaping ON controller_worktree_custody_v1(state, updated_at);`,
  },
  {
    version: 82,
    sql: `
CREATE TRIGGER controller_worktree_custody_v1_reclaimed_immutable
BEFORE UPDATE OF state ON controller_worktree_custody_v1
WHEN OLD.state = 'RECLAIMED' AND NEW.state <> 'RECLAIMED'
BEGIN
  SELECT RAISE(ABORT, 'reclaimed controller worktree custody is immutable');
END;`,
  },
  {
    version: 83,
    sql: `
ALTER TABLE ci_snapshots ADD COLUMN review_config_id TEXT;
ALTER TABLE ci_snapshots ADD COLUMN policy_digest TEXT;`,
  },
  {
    version: 84,
    sql: `
ALTER TABLE controller_worktree_custody_v1 ADD COLUMN execution_protocol INTEGER NOT NULL DEFAULT 0 CHECK (execution_protocol IN (0, 1));
CREATE TABLE controller_worktree_executions_v1 (
  id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  checkout_name TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'DRAINED')),
  FOREIGN KEY (workspace_root, checkout_name) REFERENCES controller_worktree_custody_v1(workspace_root, checkout_name) ON DELETE RESTRICT
);
CREATE INDEX controller_worktree_executions_v1_open ON controller_worktree_executions_v1(workspace_root, checkout_name, state);`,
  },
  {
    version: 85,
    sql: `
CREATE TABLE controller_worktree_executions_v85 (
  id TEXT PRIMARY KEY,
  workspace_root TEXT NOT NULL,
  checkout_name TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'DRAINED', 'NOT_STARTED')),
  FOREIGN KEY (workspace_root, checkout_name) REFERENCES controller_worktree_custody_v1(workspace_root, checkout_name) ON DELETE RESTRICT
);
INSERT INTO controller_worktree_executions_v85 SELECT id, workspace_root, checkout_name, claim_token, state FROM controller_worktree_executions_v1;
DROP TABLE controller_worktree_executions_v1;
ALTER TABLE controller_worktree_executions_v85 RENAME TO controller_worktree_executions_v1;
CREATE INDEX controller_worktree_executions_v1_open ON controller_worktree_executions_v1(workspace_root, checkout_name, state);`,
  },
  {
    version: 86,
    sql: `
-- Normalize only retained fences with proof of the unchanged review endpoint.
ALTER TABLE action_reservations ADD COLUMN publication_protocol TEXT
  CHECK (publication_protocol IS NULL OR publication_protocol = 'github_review_v1');
-- The persisted formal-review fence already used this unchanged endpoint.
-- Old pr_comment fences used issue comments and cannot prove this protocol.
UPDATE action_reservations SET publication_protocol = 'github_review_v1'
WHERE publication_target = 'formal_review' AND post_fenced_at IS NOT NULL;
CREATE TRIGGER action_reservations_v86_protocol_insert BEFORE INSERT ON action_reservations
WHEN NEW.publication_protocol IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'publication protocol must be sealed with a new fence'); END;
CREATE TRIGGER action_reservations_v86_protocol_update BEFORE UPDATE ON action_reservations
WHEN (OLD.publication_protocol IS NOT NULL AND NEW.publication_protocol IS NOT OLD.publication_protocol)
  OR (OLD.publication_protocol IS NULL AND NEW.publication_protocol IS NOT NULL AND NOT (
    OLD.state = 'RESERVED' AND OLD.publication_target IS NULL
    AND OLD.post_fenced_at IS NULL AND OLD.confirmed_at IS NULL AND OLD.absent_at IS NULL
    AND NEW.state = 'POST_FENCED' AND NEW.publication_target IS NOT NULL AND NEW.post_fenced_at IS NOT NULL))
  OR (OLD.publication_target IS NULL AND NEW.publication_target IS NOT NULL AND NEW.publication_protocol IS NULL)
  OR (OLD.publication_protocol IS NULL AND NEW.state IN ('CONFIRMED','ABSENT') AND NEW.state <> OLD.state)
BEGIN SELECT RAISE(ABORT, 'publication protocol is immutable and requires a new fence'); END;

-- Session-native reviews seal their source digests on the intent instead of
-- borrowing a tree. Tree-backed reviews still require their immutable ledger.
DROP TRIGGER review_publication_intents_v51_channel_provenance;
CREATE TRIGGER review_publication_intents_v86_channel_provenance BEFORE INSERT ON review_publication_intents
WHEN (NEW.channel = 'review' AND (
    NEW.source_snapshot_digest IS NULL OR length(NEW.source_snapshot_digest) <> 64 OR NEW.source_snapshot_digest GLOB '*[^0-9a-f]*'
    OR NEW.accepted_synthesis_digest IS NULL OR length(NEW.accepted_synthesis_digest) <> 64 OR NEW.accepted_synthesis_digest GLOB '*[^0-9a-f]*'))
  OR (NEW.channel = 'ci_failure' AND (NEW.source_tree_id IS NOT NULL OR NEW.source_snapshot_digest IS NOT NULL OR NEW.accepted_synthesis_digest IS NOT NULL))
BEGIN SELECT RAISE(ABORT, 'publication channel provenance is invalid'); END;

-- Intent and action are materialized in one transaction, with the owner bound
-- after action insertion. A tree-less intent must already match live authority.
CREATE TRIGGER review_publication_intents_v86_native_authority BEFORE INSERT ON review_publication_intents
WHEN NEW.channel = 'review' AND NEW.source_tree_id IS NULL AND (
  NEW.state <> 'PENDING' OR NOT EXISTS (
    SELECT 1 FROM review_jobs job JOIN repositories repo ON repo.id = job.repository_id
    JOIN review_runs run ON run.id = job.claim_token AND run.job_id = job.id AND run.evidence_epoch = job.evidence_epoch
    WHERE job.state = 'RUNNING' AND job.claim_token IS NOT NULL AND julianday(job.lease_expires_at) > julianday('now')
      AND job.repository_id = NEW.repository_id AND job.pull_request_number = NEW.pull_request_number
      AND job.head_sha = NEW.head_sha AND job.base_sha = NEW.base_sha AND job.evidence_epoch = NEW.evidence_epoch
      AND job.request_epoch IS NEW.request_epoch AND job.ci_fingerprint IS NEW.ci_fingerprint
      AND job.review_config_id = NEW.review_config_id AND job.policy_digest = NEW.policy_digest
      AND job.observed_description_digest = NEW.observed_description_digest AND job.projection_digest = NEW.projection_digest
      AND NEW.description_snapshot_key = NEW.repository_id || ':' || NEW.pull_request_number || ':' || NEW.head_sha || ':' || NEW.base_sha || ':' || NEW.observed_description_digest
      AND repo.enabled = 1 AND (repo.review_config_id IS NULL OR repo.review_config_id = NEW.review_config_id)
      AND (repo.policy_digest IS NULL OR repo.policy_digest = NEW.policy_digest)
  ))
BEGIN SELECT RAISE(ABORT, 'native publication requires exact live job authority'); END;

DROP TRIGGER action_reservations_v51_require_native_provenance;
CREATE TRIGGER action_reservations_v51_require_native_provenance BEFORE UPDATE OF state ON action_reservations
WHEN NEW.state IN ('RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
  AND EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = NEW.publication_intent_id AND i.channel = 'review' AND i.source_tree_id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM review_publication_source_provenance_v1 p WHERE p.publication_intent_id = NEW.publication_intent_id AND p.publication_identity_digest = NEW.identity_digest)
  AND NOT EXISTS (SELECT 1 FROM review_independent_publication_provenance_v1 p WHERE p.publication_intent_id = NEW.publication_intent_id AND p.publication_identity_digest = NEW.identity_digest)
BEGIN SELECT RAISE(ABORT, 'native publication requires immutable source provenance'); END;

CREATE TRIGGER action_reservations_v86_native_insert BEFORE INSERT ON action_reservations
WHEN EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = NEW.publication_intent_id AND i.channel = 'review' AND i.source_tree_id IS NULL)
  AND (NEW.state <> 'PENDING' OR NEW.owner_job_id IS NOT NULL OR NEW.owner_job_epoch IS NOT NULL OR NEW.owner_claim_token IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'native publication action must begin unreserved'); END;

-- Bind exactly once, including while pending. After a post fence, expired or
-- completed jobs may reconcile, but only the original durable run may own it.
-- Released native actions may rearm with their exact live successor claim.
DROP TRIGGER action_reservations_v49_monotonic;
CREATE TRIGGER action_reservations_v49_monotonic BEFORE UPDATE ON action_reservations
WHEN NEW.publication_intent_id <> OLD.publication_intent_id OR NEW.identity_digest <> OLD.identity_digest OR NEW.repository_id <> OLD.repository_id OR NEW.pull_request_number <> OLD.pull_request_number OR NEW.head_sha <> OLD.head_sha OR NEW.action_key <> OLD.action_key
 OR (OLD.state NOT IN ('PENDING','DEFERRED','RELEASED') AND OLD.owner_job_id IS NOT NULL AND (NEW.owner_job_id IS NOT OLD.owner_job_id OR NEW.owner_job_epoch IS NOT OLD.owner_job_epoch OR NEW.owner_claim_token IS NOT OLD.owner_claim_token))
 OR (OLD.state = 'RELEASED' AND OLD.owner_job_id IS NOT NULL AND (NEW.owner_job_id IS NOT OLD.owner_job_id OR NEW.owner_job_epoch IS NOT OLD.owner_job_epoch OR NEW.owner_claim_token IS NOT OLD.owner_claim_token)
   AND NOT EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = OLD.publication_intent_id AND i.channel = 'review' AND i.source_tree_id IS NULL))
 OR (OLD.publication_target IS NOT NULL AND NEW.publication_target IS NOT OLD.publication_target)
 OR (OLD.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT') AND NEW.state IN ('PENDING','DEFERRED','RESERVED'))
 OR (OLD.state IN ('CONFIRMED','ABSENT') AND NEW.state <> OLD.state)
 OR (OLD.state = 'RELEASED' AND NOT (NEW.state = 'PENDING' AND OLD.publication_target IS NULL AND OLD.post_fenced_at IS NULL AND OLD.confirmed_at IS NULL AND OLD.absent_at IS NULL AND NEW.released_at IS NULL
   AND EXISTS (SELECT 1 FROM review_publication_intents publication WHERE publication.id = OLD.publication_intent_id AND publication.channel = 'review')))
BEGIN SELECT RAISE(ABORT, 'publication action is monotonic'); END;

-- Only unfenced, retryable actions may move to a live successor run of the
-- same job and epoch. Fenced ownership stays immutable through reconciliation.
CREATE TRIGGER action_reservations_v86_native_owner BEFORE UPDATE ON action_reservations
WHEN EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = NEW.publication_intent_id AND i.channel = 'review' AND i.source_tree_id IS NULL)
  AND (
    (OLD.owner_job_id IS NOT NULL AND (NEW.owner_job_id IS NOT OLD.owner_job_id OR NEW.owner_job_epoch IS NOT OLD.owner_job_epoch OR NEW.owner_claim_token IS NOT OLD.owner_claim_token)
      AND NOT (
        NEW.owner_job_id IS OLD.owner_job_id AND NEW.owner_job_epoch IS OLD.owner_job_epoch
        AND OLD.owner_claim_token IS NOT NULL AND NEW.owner_claim_token IS NOT NULL
        AND OLD.state IN ('PENDING','DEFERRED','RELEASED') AND NEW.state IN ('PENDING','DEFERRED')
        AND OLD.publication_target IS NULL AND NEW.publication_target IS NULL
        AND OLD.post_fenced_at IS NULL AND NEW.post_fenced_at IS NULL
        AND OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NULL AND OLD.absent_at IS NULL AND NEW.absent_at IS NULL
        AND EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = OLD.publication_intent_id AND i.state IN ('PENDING','DEFERRED','RELEASED'))
        AND NOT EXISTS (SELECT 1 FROM review_jobs prior_job WHERE prior_job.id = OLD.owner_job_id AND prior_job.claim_token = OLD.owner_claim_token
          AND prior_job.state = 'RUNNING' AND julianday(prior_job.lease_expires_at) > julianday('now'))
      ))
    OR NOT EXISTS (
      SELECT 1 FROM review_publication_intents i
      JOIN review_jobs job ON job.id = NEW.owner_job_id
      JOIN review_runs run ON run.id = NEW.owner_claim_token AND run.job_id = job.id AND run.evidence_epoch = NEW.owner_job_epoch
      WHERE i.id = NEW.publication_intent_id AND NEW.owner_job_epoch = i.evidence_epoch
        AND job.repository_id = i.repository_id AND job.pull_request_number = i.pull_request_number
        AND job.head_sha = i.head_sha AND job.base_sha = i.base_sha
        AND (NEW.state NOT IN ('PENDING','DEFERRED','RESERVED','POST_FENCED') OR (
          -- Recovery retires the job/run before releasing its reservation.
          -- This exception only clears the same unfenced owner's action lease;
          -- binding, transfer, reservation and fencing still need live authority.
          OLD.state = 'RESERVED' AND NEW.state = 'DEFERRED'
          AND NEW.owner_job_id IS OLD.owner_job_id AND NEW.owner_job_epoch IS OLD.owner_job_epoch
          AND NEW.owner_claim_token IS OLD.owner_claim_token
          AND OLD.publication_target IS NULL AND NEW.publication_target IS NULL
          AND OLD.post_fenced_at IS NULL AND NEW.post_fenced_at IS NULL
          AND OLD.confirmed_at IS NULL AND NEW.confirmed_at IS NULL AND OLD.absent_at IS NULL AND NEW.absent_at IS NULL
          AND NEW.claim_token IS NULL AND NEW.heartbeat_at IS NULL AND NEW.lease_expires_at IS NULL
        ) OR (
          job.state = 'RUNNING' AND run.state = 'RUNNING' AND job.claim_token = NEW.owner_claim_token AND job.evidence_epoch = i.evidence_epoch
          AND julianday(job.lease_expires_at) > julianday('now')
          AND job.request_epoch IS i.request_epoch AND job.ci_fingerprint IS i.ci_fingerprint
          AND job.review_config_id = i.review_config_id AND job.policy_digest = i.policy_digest
          AND job.observed_description_digest = i.observed_description_digest AND job.projection_digest = i.projection_digest
        ))
    )
  )
BEGIN SELECT RAISE(ABORT, 'native publication requires exact durable owner'); END;
`,
  },
  {
    version: 87,
    sql: `ALTER TABLE completed_review_snapshots ADD COLUMN request_epoch TEXT;`,
  },
  {
    version: 88,
    sql: `
ALTER TABLE review_publication_intents ADD COLUMN publisher_login TEXT;
ALTER TABLE review_publication_intents ADD COLUMN publisher_host TEXT;
CREATE TRIGGER review_publication_intents_publisher_immutable_v88
BEFORE UPDATE OF publisher_login, publisher_host ON review_publication_intents
WHEN NEW.publisher_login IS NOT OLD.publisher_login OR NEW.publisher_host IS NOT OLD.publisher_host
BEGIN SELECT RAISE(ABORT, 'publication publisher identity is immutable'); END;
`,
  },
  {
    version: 89,
    sql: `
CREATE TABLE legacy_repository_host_bindings_v1 (
  request_receipt_id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(request_receipt_id AS BLOB)) BETWEEN 1 AND 256),
  repository_id TEXT NOT NULL UNIQUE REFERENCES repositories(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider = 'github'),
  external_id TEXT NOT NULL,
  from_host TEXT CHECK (from_host IS NULL),
  to_host TEXT NOT NULL CHECK (length(to_host) BETWEEN 1 AND 255),
  operator TEXT NOT NULL CHECK (length(CAST(operator AS BLOB)) BETWEEN 1 AND 256),
  reason TEXT NOT NULL CHECK (length(CAST(reason AS BLOB)) BETWEEN 1 AND 2000),
  created_at TEXT NOT NULL
);
CREATE TRIGGER legacy_repository_host_bindings_v1_no_update
BEFORE UPDATE ON legacy_repository_host_bindings_v1
BEGIN SELECT RAISE(ABORT, 'legacy repository host binding audit is append-only'); END;
CREATE TRIGGER legacy_repository_host_bindings_v1_no_delete
BEFORE DELETE ON legacy_repository_host_bindings_v1
BEGIN SELECT RAISE(ABORT, 'legacy repository host binding audit is append-only'); END;
CREATE TRIGGER legacy_repository_host_bindings_v1_no_replace BEFORE INSERT ON legacy_repository_host_bindings_v1
WHEN EXISTS (SELECT 1 FROM legacy_repository_host_bindings_v1 b
  WHERE b.request_receipt_id = NEW.request_receipt_id OR b.repository_id = NEW.repository_id)
BEGIN SELECT RAISE(ABORT, 'legacy repository host binding audit is append-only'); END;
`,
  },
  {
    version: 90,
    sql: `
CREATE TABLE legacy_publication_publishers_v1 (
  request_receipt_id TEXT PRIMARY KEY NOT NULL CHECK (length(CAST(request_receipt_id AS BLOB)) BETWEEN 1 AND 256 AND request_receipt_id NOT GLOB '*[^A-Za-z0-9._:-]*' AND substr(request_receipt_id, 1, 1) GLOB '[A-Za-z0-9]'),
  intent_id TEXT NOT NULL UNIQUE REFERENCES review_publication_intents(id) ON DELETE RESTRICT,
  action_id TEXT NOT NULL UNIQUE REFERENCES action_reservations(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  identity_digest TEXT NOT NULL CHECK (length(identity_digest) = 64 AND identity_digest NOT GLOB '*[^0-9a-f]*'),
  action_key TEXT NOT NULL,
  body_digest TEXT NOT NULL CHECK (length(body_digest) = 64 AND body_digest NOT GLOB '*[^0-9a-f]*'),
  marker TEXT NOT NULL,
  publication_target TEXT NOT NULL CHECK (publication_target IN ('formal_review','pr_comment')),
  publication_protocol TEXT NOT NULL CHECK (publication_protocol = 'github_review_v1'),
  publisher_login TEXT NOT NULL CHECK (length(publisher_login) BETWEEN 1 AND 256),
  publisher_host TEXT NOT NULL CHECK (length(publisher_host) BETWEEN 1 AND 255),
  operator TEXT NOT NULL CHECK (length(CAST(operator AS BLOB)) BETWEEN 1 AND 256),
  reason TEXT NOT NULL CHECK (length(CAST(reason AS BLOB)) BETWEEN 1 AND 2000),
  evidence_reference TEXT NOT NULL CHECK (length(CAST(evidence_reference AS BLOB)) BETWEEN 1 AND 2000),
  created_at TEXT NOT NULL
);
CREATE TRIGGER legacy_publication_publishers_v1_no_update BEFORE UPDATE ON legacy_publication_publishers_v1
BEGIN SELECT RAISE(ABORT, 'legacy publication publisher audit is append-only'); END;
CREATE TRIGGER legacy_publication_publishers_v1_no_delete BEFORE DELETE ON legacy_publication_publishers_v1
BEGIN SELECT RAISE(ABORT, 'legacy publication publisher audit is append-only'); END;
CREATE TRIGGER legacy_publication_publishers_v1_no_replace BEFORE INSERT ON legacy_publication_publishers_v1
WHEN EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 p
  WHERE p.request_receipt_id = NEW.request_receipt_id OR p.intent_id = NEW.intent_id OR p.action_id = NEW.action_id)
BEGIN SELECT RAISE(ABORT, 'legacy publication publisher audit is append-only'); END;
`,
  },
  {
    version: 91,
    sql: `
CREATE TABLE publication_pre_post_publishers_v1 (
  receipt_id TEXT PRIMARY KEY NOT NULL CHECK (length(receipt_id) BETWEEN 1 AND 256),
  intent_id TEXT NOT NULL UNIQUE REFERENCES review_publication_intents(id) ON DELETE RESTRICT,
  action_id TEXT NOT NULL UNIQUE REFERENCES action_reservations(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  identity_digest TEXT NOT NULL,
  action_key TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  publisher_login TEXT NOT NULL CHECK (length(publisher_login) BETWEEN 1 AND 256),
  publisher_host TEXT NOT NULL CHECK (length(publisher_host) BETWEEN 1 AND 255),
  reason TEXT NOT NULL CHECK (reason = 'runtime_pre_post_binding'),
  evidence TEXT NOT NULL CHECK (evidence = 'authenticated_publisher_exact_unfenced_intent'),
  created_at TEXT NOT NULL
);
CREATE TRIGGER publication_pre_post_publishers_v1_no_update BEFORE UPDATE ON publication_pre_post_publishers_v1
BEGIN SELECT RAISE(ABORT, 'pre-POST publisher receipt is append-only'); END;
CREATE TRIGGER publication_pre_post_publishers_v1_exact_unfenced BEFORE INSERT ON publication_pre_post_publishers_v1
WHEN NOT EXISTS (
  SELECT 1 FROM review_publication_intents i
  JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
    AND a.action_key = i.action_key AND a.repository_id = i.repository_id
    AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
  JOIN repositories r ON r.id = i.repository_id
  WHERE i.id = NEW.intent_id AND a.id = NEW.action_id AND i.repository_id = NEW.repository_id
    AND i.identity_version = 2 AND i.identity_digest = NEW.identity_digest
    AND i.action_key = NEW.action_key AND i.body_digest = NEW.body_digest AND i.marker = NEW.marker
    AND i.publisher_login IS NULL AND i.publisher_host IS NULL
    AND r.provider = 'github' AND r.github_host = NEW.publisher_host
    AND i.state IN ('PENDING','DEFERRED','ACTIVE') AND a.state IN ('PENDING','DEFERRED','RESERVED')
    AND a.publication_target IS NULL AND a.publication_protocol IS NULL AND a.post_fenced_at IS NULL
    AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
    AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'pre-POST publisher receipt requires exact unfenced intent'); END;
CREATE TRIGGER publication_pre_post_publishers_v1_no_delete BEFORE DELETE ON publication_pre_post_publishers_v1
BEGIN SELECT RAISE(ABORT, 'pre-POST publisher receipt is append-only'); END;
CREATE TRIGGER publication_pre_post_publishers_v1_no_replace BEFORE INSERT ON publication_pre_post_publishers_v1
WHEN EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 p
  WHERE p.receipt_id = NEW.receipt_id OR p.intent_id = NEW.intent_id OR p.action_id = NEW.action_id)
BEGIN SELECT RAISE(ABORT, 'pre-POST publisher receipt is append-only'); END;
`,
  },
  {
    version: 92,
    sql: `
DROP TRIGGER publication_pre_post_publishers_v1_exact_unfenced;
CREATE TRIGGER publication_pre_post_publishers_v1_exact_unfenced BEFORE INSERT ON publication_pre_post_publishers_v1
WHEN NOT EXISTS (
  SELECT 1 FROM review_publication_intents i
  JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
    AND a.action_key = i.action_key AND a.repository_id = i.repository_id
    AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
  JOIN repositories r ON r.id = i.repository_id
  WHERE i.id = NEW.intent_id AND a.id = NEW.action_id AND i.repository_id = NEW.repository_id
    AND i.identity_version = 2 AND i.identity_digest = NEW.identity_digest
    AND i.action_key = NEW.action_key AND i.body_digest = NEW.body_digest AND i.marker = NEW.marker
    AND i.publisher_login IS NULL AND i.publisher_host IS NULL
    AND r.provider = 'github' AND r.github_host = NEW.publisher_host
    AND ((i.state IN ('PENDING','DEFERRED','ACTIVE') AND a.state IN ('PENDING','DEFERRED','RESERVED')
        AND i.released_at IS NULL AND a.released_at IS NULL)
      OR (i.state = 'RELEASED' AND i.channel = 'review' AND a.state = 'RELEASED'
        AND i.released_at IS NOT NULL AND a.released_at IS NOT NULL))
    AND a.publication_target IS NULL AND a.publication_protocol IS NULL AND a.post_fenced_at IS NULL
    AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'pre-POST publisher receipt requires exact unfenced intent'); END;
ALTER TABLE review_publication_intents ADD COLUMN publisher_user_id TEXT
  CHECK (publisher_user_id IS NULL OR (typeof(publisher_user_id) = 'text'
    AND publisher_user_id GLOB '[1-9]*' AND publisher_user_id NOT GLOB '*[^0-9]*'));
CREATE TRIGGER review_publication_intents_publisher_insert_v92 BEFORE INSERT ON review_publication_intents
WHEN NEW.publisher_user_id IS NULL OR NEW.publisher_host IS NULL OR NOT EXISTS (
  SELECT 1 FROM repositories r WHERE r.id = NEW.repository_id AND r.provider = 'github'
    AND r.github_host = NEW.publisher_host
    AND NEW.publisher_host = lower(NEW.publisher_host) AND length(NEW.publisher_host) BETWEEN 1 AND 255
)
BEGIN SELECT RAISE(ABORT, 'publication requires canonical host-scoped publisher ID'); END;
CREATE TRIGGER review_publication_intents_publisher_no_replace_v92 BEFORE INSERT ON review_publication_intents
WHEN EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = NEW.id
  OR i.identity_digest = NEW.identity_digest OR i.action_key = NEW.action_key)
BEGIN SELECT RAISE(ABORT, 'publication publisher identity cannot be replaced'); END;
CREATE TRIGGER review_publication_intents_publisher_seal_v92
BEFORE UPDATE OF publisher_user_id ON review_publication_intents
WHEN NEW.publisher_user_id IS NOT OLD.publisher_user_id AND NOT COALESCE((
  OLD.publisher_user_id IS NULL AND NEW.publisher_user_id IS NOT NULL
  AND NEW.publisher_login IS OLD.publisher_login AND NEW.publisher_host IS OLD.publisher_host
  AND NEW.id = OLD.id AND NEW.identity_digest = OLD.identity_digest AND NEW.action_key = OLD.action_key
  AND NEW.repository_id = OLD.repository_id AND NEW.body_digest = OLD.body_digest AND NEW.body = OLD.body
  AND NEW.marker = OLD.marker AND NEW.state = OLD.state AND NEW.identity_version = 2
  AND OLD.confirmed_at IS NULL AND OLD.absent_at IS NULL
  AND NEW.confirmed_at IS NULL AND NEW.absent_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 p WHERE p.intent_id = OLD.id
    OR p.action_id IN (SELECT id FROM action_reservations WHERE publication_intent_id = OLD.id))
  AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v2 p WHERE p.intent_id = OLD.id
    OR p.action_id IN (SELECT id FROM action_reservations WHERE publication_intent_id = OLD.id))
  AND EXISTS (SELECT 1 FROM action_reservations a JOIN repositories r ON r.id = OLD.repository_id
    WHERE a.publication_intent_id = OLD.id AND a.identity_digest = OLD.identity_digest
      AND a.action_key = OLD.action_key AND a.repository_id = OLD.repository_id
      AND a.pull_request_number = OLD.pull_request_number AND a.head_sha = OLD.head_sha
      AND ((OLD.state IN ('PENDING','DEFERRED','ACTIVE') AND OLD.released_at IS NULL
          AND NEW.released_at IS NULL AND a.state IN ('PENDING','DEFERRED','RESERVED') AND a.released_at IS NULL)
        OR (OLD.state = 'RELEASED' AND OLD.channel = 'review' AND OLD.released_at IS NOT NULL AND NEW.released_at IS OLD.released_at
          AND a.state = 'RELEASED' AND a.released_at IS NOT NULL))
      AND a.publication_target IS NULL
      AND a.publication_protocol IS NULL AND a.post_fenced_at IS NULL
      AND a.confirmed_at IS NULL AND a.absent_at IS NULL
      AND r.provider = 'github' AND (r.github_host = OLD.publisher_host OR (
        OLD.publisher_login IS NULL AND OLD.publisher_host IS NULL AND EXISTS (
          SELECT 1 FROM publication_pre_post_publishers_v1 b WHERE b.intent_id = OLD.id AND b.action_id = a.id
            AND b.repository_id = OLD.repository_id AND b.identity_digest = OLD.identity_digest
            AND b.action_key = OLD.action_key AND b.body_digest = OLD.body_digest AND b.marker = OLD.marker
            AND b.publisher_host = r.github_host))))
), 0)
BEGIN SELECT RAISE(ABORT, 'publisher ID may only be sealed on an exact unfenced intent'); END;
CREATE TRIGGER action_reservations_publisher_fence_v92 BEFORE UPDATE OF state ON action_reservations
WHEN NEW.state = 'POST_FENCED' AND OLD.state <> 'POST_FENCED' AND NOT EXISTS (
  SELECT 1 FROM review_publication_intents i JOIN repositories r ON r.id = i.repository_id
  WHERE i.id = NEW.publication_intent_id AND i.identity_digest = NEW.identity_digest
    AND i.action_key = NEW.action_key AND i.repository_id = NEW.repository_id
    AND i.pull_request_number = NEW.pull_request_number AND i.head_sha = NEW.head_sha
    AND i.publisher_user_id IS NOT NULL AND r.provider = 'github'
    AND (i.publisher_host = r.github_host OR (i.publisher_login IS NULL AND i.publisher_host IS NULL AND EXISTS (
      SELECT 1 FROM publication_pre_post_publishers_v1 b WHERE b.intent_id = i.id AND b.action_id = NEW.id
        AND b.repository_id = i.repository_id AND b.identity_digest = i.identity_digest
        AND b.action_key = i.action_key AND b.body_digest = i.body_digest AND b.marker = i.marker
        AND b.publisher_host = r.github_host)))
)
BEGIN SELECT RAISE(ABORT, 'POST_FENCED requires sealed publisher ID'); END;
CREATE TRIGGER action_reservations_publisher_insert_fence_v92 BEFORE INSERT ON action_reservations
WHEN NEW.state = 'POST_FENCED' AND NOT EXISTS (
  SELECT 1 FROM review_publication_intents i JOIN repositories r ON r.id = i.repository_id
  WHERE i.id = NEW.publication_intent_id AND i.identity_digest = NEW.identity_digest
    AND i.action_key = NEW.action_key AND i.repository_id = NEW.repository_id
    AND i.pull_request_number = NEW.pull_request_number AND i.head_sha = NEW.head_sha
    AND i.publisher_user_id IS NOT NULL AND r.provider = 'github'
    AND (i.publisher_host = r.github_host OR (i.publisher_login IS NULL AND i.publisher_host IS NULL AND EXISTS (
      SELECT 1 FROM publication_pre_post_publishers_v1 b WHERE b.intent_id = i.id AND b.action_id = NEW.id
        AND b.repository_id = i.repository_id AND b.identity_digest = i.identity_digest
        AND b.action_key = i.action_key AND b.body_digest = i.body_digest AND b.marker = i.marker
        AND b.publisher_host = r.github_host)))
)
BEGIN SELECT RAISE(ABORT, 'POST_FENCED requires sealed publisher ID'); END;
CREATE TABLE legacy_publication_publishers_v2 (
  request_receipt_id TEXT PRIMARY KEY NOT NULL CHECK (length(request_receipt_id) BETWEEN 1 AND 256
    AND request_receipt_id NOT GLOB '*[^A-Za-z0-9._:-]*' AND substr(request_receipt_id, 1, 1) GLOB '[A-Za-z0-9]'),
  intent_id TEXT NOT NULL UNIQUE REFERENCES review_publication_intents(id) ON DELETE RESTRICT,
  action_id TEXT NOT NULL UNIQUE REFERENCES action_reservations(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  identity_digest TEXT NOT NULL,
  action_key TEXT NOT NULL,
  body_digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  publication_target TEXT NOT NULL CHECK (publication_target IN ('formal_review','pr_comment')),
  publication_protocol TEXT NOT NULL CHECK (publication_protocol = 'github_review_v1'),
  post_fenced_at TEXT NOT NULL,
  publisher_user_id TEXT NOT NULL CHECK (typeof(publisher_user_id) = 'text' AND publisher_user_id GLOB '[1-9]*'
    AND publisher_user_id NOT GLOB '*[^0-9]*'),
  publisher_login TEXT NOT NULL CHECK (length(publisher_login) BETWEEN 1 AND 256),
  publisher_host TEXT NOT NULL CHECK (length(publisher_host) BETWEEN 1 AND 255
    AND publisher_host = lower(publisher_host)),
  legacy_receipt_id TEXT REFERENCES legacy_publication_publishers_v1(request_receipt_id) ON DELETE RESTRICT,
  pre_post_receipt_id TEXT REFERENCES publication_pre_post_publishers_v1(receipt_id) ON DELETE RESTRICT,
  operator TEXT NOT NULL CHECK (length(CAST(operator AS BLOB)) BETWEEN 1 AND 256),
  reason TEXT NOT NULL CHECK (length(CAST(reason AS BLOB)) BETWEEN 1 AND 2000),
  evidence_reference TEXT NOT NULL CHECK (length(CAST(evidence_reference AS BLOB)) BETWEEN 1 AND 2000),
  created_at TEXT NOT NULL
);
CREATE TRIGGER legacy_publication_publishers_v2_exact_fence BEFORE INSERT ON legacy_publication_publishers_v2
WHEN NOT EXISTS (
  SELECT 1 FROM review_publication_intents i
  JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
    AND a.action_key = i.action_key AND a.repository_id = i.repository_id
    AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
  JOIN repositories r ON r.id = i.repository_id
  WHERE i.id = NEW.intent_id AND a.id = NEW.action_id AND i.repository_id = NEW.repository_id
    AND i.identity_version = 2 AND i.identity_digest = NEW.identity_digest AND i.action_key = NEW.action_key
    AND i.body_digest = NEW.body_digest AND i.marker = NEW.marker AND i.publisher_user_id IS NULL
    AND r.provider = 'github' AND r.github_host = NEW.publisher_host
    AND (i.publisher_host IS NULL OR i.publisher_host = NEW.publisher_host)
    AND (i.publisher_login IS NULL OR i.publisher_login = NEW.publisher_login)
    AND i.state = 'ACTIVE' AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
    AND a.publication_target = NEW.publication_target AND a.publication_protocol = NEW.publication_protocol
    AND a.post_fenced_at = NEW.post_fenced_at
    AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
    AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 p WHERE (p.intent_id = i.id OR p.action_id = a.id)
      AND (p.request_receipt_id IS NOT NEW.legacy_receipt_id OR p.intent_id <> i.id OR p.action_id <> a.id
        OR p.repository_id <> i.repository_id OR p.identity_digest <> i.identity_digest OR p.action_key <> i.action_key
        OR p.body_digest <> i.body_digest OR p.marker <> i.marker OR p.publication_target <> a.publication_target
        OR p.publication_protocol <> a.publication_protocol OR p.publisher_host <> NEW.publisher_host
        OR p.publisher_login <> NEW.publisher_login
        OR (i.publisher_login IS NOT NULL AND i.publisher_login <> p.publisher_login)))
    AND (NEW.legacy_receipt_id IS NULL OR EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 p
      WHERE p.request_receipt_id = NEW.legacy_receipt_id AND p.intent_id = i.id AND p.action_id = a.id))
    AND NOT EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 b WHERE (b.intent_id = i.id OR b.action_id = a.id)
      AND (b.receipt_id IS NOT NEW.pre_post_receipt_id OR b.intent_id <> i.id OR b.action_id <> a.id
        OR b.repository_id <> i.repository_id OR b.identity_digest <> i.identity_digest OR b.action_key <> i.action_key
        OR b.body_digest <> i.body_digest OR b.marker <> i.marker OR b.publisher_host <> NEW.publisher_host
        OR b.publisher_login <> NEW.publisher_login
        OR (i.publisher_login IS NOT NULL AND i.publisher_login <> b.publisher_login)))
    AND (NEW.pre_post_receipt_id IS NULL OR EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 b
      WHERE b.receipt_id = NEW.pre_post_receipt_id AND b.intent_id = i.id AND b.action_id = a.id))
    AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 p JOIN publication_pre_post_publishers_v1 b
      ON b.intent_id = p.intent_id WHERE p.intent_id = i.id AND p.publisher_login <> b.publisher_login)
)
BEGIN SELECT RAISE(ABORT, 'publisher ID attestation requires exact unresolved fence'); END;
CREATE TRIGGER legacy_publication_publishers_v2_no_update BEFORE UPDATE ON legacy_publication_publishers_v2
BEGIN SELECT RAISE(ABORT, 'publisher ID audit is append-only'); END;
CREATE TRIGGER legacy_publication_publishers_v2_no_delete BEFORE DELETE ON legacy_publication_publishers_v2
BEGIN SELECT RAISE(ABORT, 'publisher ID audit is append-only'); END;
CREATE TRIGGER legacy_publication_publishers_v2_no_replace BEFORE INSERT ON legacy_publication_publishers_v2
WHEN EXISTS (SELECT 1 FROM legacy_publication_publishers_v2 p WHERE p.request_receipt_id = NEW.request_receipt_id
  OR p.intent_id = NEW.intent_id OR p.action_id = NEW.action_id)
BEGIN SELECT RAISE(ABORT, 'publisher ID audit is append-only'); END;
`,
  },
  {
    version: 93,
    sql: `
-- A repository row now records two independent facts: listed (shown in the
-- repository list) and enabled (automatic reviews on). Existing rows stay
-- listed with their current enabled value. Review work no longer depends on
-- either, so native publication authority stops requiring enabled = 1.
ALTER TABLE repositories ADD COLUMN listed INTEGER NOT NULL DEFAULT 1 CHECK (listed IN (0, 1));
DROP TRIGGER review_publication_intents_v86_native_authority;
CREATE TRIGGER review_publication_intents_v86_native_authority BEFORE INSERT ON review_publication_intents
WHEN NEW.channel = 'review' AND NEW.source_tree_id IS NULL AND (
  NEW.state <> 'PENDING' OR NOT EXISTS (
    SELECT 1 FROM review_jobs job JOIN repositories repo ON repo.id = job.repository_id
    JOIN review_runs run ON run.id = job.claim_token AND run.job_id = job.id AND run.evidence_epoch = job.evidence_epoch
    WHERE job.state = 'RUNNING' AND job.claim_token IS NOT NULL AND julianday(job.lease_expires_at) > julianday('now')
      AND job.repository_id = NEW.repository_id AND job.pull_request_number = NEW.pull_request_number
      AND job.head_sha = NEW.head_sha AND job.base_sha = NEW.base_sha AND job.evidence_epoch = NEW.evidence_epoch
      AND job.request_epoch IS NEW.request_epoch AND job.ci_fingerprint IS NEW.ci_fingerprint
      AND job.review_config_id = NEW.review_config_id AND job.policy_digest = NEW.policy_digest
      AND job.observed_description_digest = NEW.observed_description_digest AND job.projection_digest = NEW.projection_digest
      AND NEW.description_snapshot_key = NEW.repository_id || ':' || NEW.pull_request_number || ':' || NEW.head_sha || ':' || NEW.base_sha || ':' || NEW.observed_description_digest
      AND (repo.review_config_id IS NULL OR repo.review_config_id = NEW.review_config_id)
      AND (repo.policy_digest IS NULL OR repo.policy_digest = NEW.policy_digest)
  ))
BEGIN SELECT RAISE(ABORT, 'native publication requires exact live job authority'); END;
`,
  },
  {
    version: 94,
    sql: `
-- Existing and genuinely new repositories opt in. Migration never admits jobs.
ALTER TABLE repositories ADD COLUMN auto_self_review INTEGER NOT NULL DEFAULT 1 CHECK (auto_self_review IN (0, 1));
`,
  },
  {
    version: 95,
    sql: `
-- Native SQLite column replacement preserves dependent tables, row IDs,
-- leases, publication fences, indexes and triggers without a table rebuild.
CREATE TEMP TABLE review_job_authorities AS SELECT id, request_authority FROM review_jobs;
ALTER TABLE review_jobs DROP COLUMN request_authority;
ALTER TABLE review_jobs ADD COLUMN request_authority TEXT NOT NULL DEFAULT 'assignment'
  CHECK (request_authority IN ('assignment', 'auto_self', 'manual'));
UPDATE review_jobs SET request_authority = (SELECT request_authority FROM review_job_authorities saved WHERE saved.id = review_jobs.id);
DROP TABLE review_job_authorities;
ALTER TABLE review_requests ADD COLUMN request_authority TEXT NOT NULL DEFAULT 'assignment'
  CHECK (request_authority IN ('assignment', 'auto_self'));
ALTER TABLE review_requests ADD COLUMN auto_self_review_user_id TEXT;
ALTER TABLE review_requests ADD COLUMN auto_self_review_host TEXT;
`,
  },
  {
    version: 96,
    sql: `
-- Retain verified remote completion provenance across later snapshot/head cycles.
-- Unqualified historical snapshots deliberately do not gain a guessed publisher.
ALTER TABLE completed_review_snapshots ADD COLUMN publisher_user_id TEXT
  CHECK (publisher_user_id IS NULL OR (publisher_user_id GLOB '[1-9]*' AND publisher_user_id NOT GLOB '*[^0-9]*'));
ALTER TABLE completed_review_snapshots ADD COLUMN github_host TEXT;
CREATE INDEX completed_review_snapshots_auto_coverage
  ON completed_review_snapshots(repository_id, pull_request_number, head_sha, github_host, publisher_user_id)
  WHERE verified_comment_review = 1;
`,
  },
  {
    version: 97,
    sql: "ALTER TABLE repositories DROP COLUMN comment_on_self_review;",
  },
  {
    version: 98,
    sql: `
-- A block is an expected terminal outcome, not a review publication. The
-- deferred FK requires receipt insertion and the blocked run to commit together.
CREATE UNIQUE INDEX review_runs_checkout_block_outcome ON review_runs(id, outcome_kind);
CREATE TABLE review_checkout_policy_blocks_v1 (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  github_host TEXT NOT NULL CHECK (length(github_host) > 0 AND github_host = lower(github_host)),
  head_sha TEXT NOT NULL COLLATE NOCASE,
  base_sha TEXT NOT NULL COLLATE NOCASE,
  evidence_epoch TEXT NOT NULL CHECK (length(evidence_epoch) = 64 AND evidence_epoch NOT GLOB '*[^0-9a-f]*'),
  request_epoch TEXT,
  ci_fingerprint TEXT,
  review_config_id TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  observed_description_digest TEXT NOT NULL,
  projection_digest TEXT NOT NULL,
  request_authority TEXT NOT NULL CHECK (request_authority IN ('assignment','auto_self','manual')),
  outcome_kind TEXT NOT NULL DEFAULT 'blocked' CHECK (outcome_kind = 'blocked'),
  reason_code TEXT NOT NULL CHECK (reason_code = 'checkout_policy_blocked'),
  checkout_policy_digest TEXT NOT NULL CHECK (length(checkout_policy_digest) = 64 AND checkout_policy_digest NOT GLOB '*[^0-9a-f]*'),
  blocked_inputs_digest TEXT NOT NULL CHECK (length(blocked_inputs_digest) = 64 AND blocked_inputs_digest NOT GLOB '*[^0-9a-f]*'),
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json) AND json_type(paths_json) = 'array'
    AND json_array_length(paths_json) <= 8 AND length(CAST(paths_json AS BLOB)) <= 2048),
  omitted_path_count INTEGER NOT NULL CHECK (typeof(omitted_path_count) = 'integer' AND omitted_path_count >= 0
    AND omitted_path_count + json_array_length(paths_json) BETWEEN 1 AND 9007199254740991),
  workspace_root TEXT NOT NULL,
  checkout_name TEXT NOT NULL,
  marker_digest TEXT NOT NULL CHECK (length(marker_digest) = 64 AND marker_digest NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL),
  FOREIGN KEY (run_id, outcome_kind) REFERENCES review_runs(id, outcome_kind) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_root, checkout_name) REFERENCES controller_worktree_custody_v1(workspace_root, checkout_name) ON DELETE RESTRICT,
  FOREIGN KEY (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest)
    REFERENCES review_description_snapshots(repository_id, pull_request_number, head_sha, base_sha, observed_description_digest) ON DELETE RESTRICT
);
CREATE INDEX review_checkout_policy_blocks_v1_head
  ON review_checkout_policy_blocks_v1(repository_id, pull_request_number, head_sha, created_at);
CREATE TRIGGER review_checkout_policy_blocks_v1_live_authority BEFORE INSERT ON review_checkout_policy_blocks_v1
WHEN NOT EXISTS (
  SELECT 1 FROM review_jobs j JOIN review_runs r ON r.id = NEW.run_id AND r.job_id = j.id
  JOIN repositories repo ON repo.id = j.repository_id
  JOIN controller_worktree_custody_v1 c ON c.workspace_root = NEW.workspace_root AND c.checkout_name = NEW.checkout_name
  JOIN review_description_snapshots d ON d.repository_id = j.repository_id AND d.pull_request_number = j.pull_request_number
    AND d.head_sha = j.head_sha AND d.base_sha = j.base_sha AND d.observed_description_digest = j.observed_description_digest
  WHERE j.id = NEW.job_id AND j.state = 'RUNNING' AND r.state = 'RUNNING' AND j.claim_token = r.id
    AND julianday(j.lease_expires_at) > julianday('now')
    AND j.repository_id = NEW.repository_id AND j.pull_request_number = NEW.pull_request_number
    AND repo.provider = 'github' AND repo.github_host = NEW.github_host
    AND j.head_sha = NEW.head_sha AND j.base_sha = NEW.base_sha
    AND j.evidence_epoch = NEW.evidence_epoch AND r.evidence_epoch = NEW.evidence_epoch
    AND j.request_epoch IS NEW.request_epoch AND r.request_epoch IS NEW.request_epoch
    AND j.ci_fingerprint IS NEW.ci_fingerprint AND r.ci_fingerprint IS NEW.ci_fingerprint
    AND j.review_config_id = NEW.review_config_id AND j.policy_digest = NEW.policy_digest
    AND (repo.review_config_id IS NULL OR repo.review_config_id = j.review_config_id)
    AND (repo.policy_digest IS NULL OR repo.policy_digest = j.policy_digest)
    AND j.observed_description_digest = NEW.observed_description_digest AND j.projection_digest = NEW.projection_digest
    AND d.projection_digest = NEW.projection_digest AND j.request_authority = NEW.request_authority
    AND c.job_id = j.id AND c.claim_token = r.id AND c.repository_id = j.repository_id
    AND c.pull_request_number = j.pull_request_number AND c.head_sha = j.head_sha AND c.base_sha = j.base_sha
    AND c.evidence_epoch = j.evidence_epoch AND c.marker_digest = NEW.marker_digest AND c.execution_protocol = 1
    AND c.state IN ('MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','PRESERVED')
    AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE a.owner_job_id = j.id AND a.owner_job_epoch = j.evidence_epoch
      AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))
) OR EXISTS (
  SELECT 1 FROM json_each(NEW.paths_json) p WHERE p.type <> 'text' OR substr(p.value, 1, 5) <> '.gjc/'
    OR length(p.value) <= 5 OR length(CAST(p.value AS BLOB)) > 160
    OR substr(p.value, 6) GLOB '*[^A-Za-z0-9._-]*' OR substr(p.value, 6) IN ('.','..','agents')
) OR (SELECT count(DISTINCT value) FROM json_each(NEW.paths_json)) <> json_array_length(NEW.paths_json)
BEGIN SELECT RAISE(ABORT, 'checkout block requires exact live admitted custody'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_no_update BEFORE UPDATE ON review_checkout_policy_blocks_v1
BEGIN SELECT RAISE(ABORT, 'checkout block receipt is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_no_delete BEFORE DELETE ON review_checkout_policy_blocks_v1
BEGIN SELECT RAISE(ABORT, 'checkout block receipt is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_no_replace BEFORE INSERT ON review_checkout_policy_blocks_v1
WHEN EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 b WHERE b.id = NEW.id OR b.run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'checkout block receipt is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_run_binding BEFORE UPDATE ON review_runs
WHEN EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 b WHERE b.run_id = OLD.id) AND (
  OLD.outcome_kind = 'blocked' OR NEW.id IS NOT OLD.id OR NEW.job_id IS NOT OLD.job_id
  OR NEW.evidence_epoch IS NOT OLD.evidence_epoch OR NEW.request_epoch IS NOT OLD.request_epoch
  OR NEW.ci_fingerprint IS NOT OLD.ci_fingerprint OR NEW.state <> 'CANCELLED' OR NEW.outcome_kind IS NOT 'blocked'
  OR NEW.outcome_code IS NOT 'checkout_policy_blocked' OR NEW.phase IS NOT 'controller'
  OR NEW.error IS NOT NULL OR NEW.verdict IS NOT NULL OR NEW.finished_at IS NULL
)
BEGIN SELECT RAISE(ABORT, 'checkout block run is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_custody_binding BEFORE UPDATE ON controller_worktree_custody_v1
WHEN EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 b WHERE b.workspace_root = OLD.workspace_root AND b.checkout_name = OLD.checkout_name)
  AND (NEW.workspace_root IS NOT OLD.workspace_root OR NEW.checkout_name IS NOT OLD.checkout_name
    OR NEW.job_id IS NOT OLD.job_id OR NEW.repository_id IS NOT OLD.repository_id
    OR NEW.pull_request_number IS NOT OLD.pull_request_number OR NEW.head_sha IS NOT OLD.head_sha
    OR NEW.base_sha IS NOT OLD.base_sha OR NEW.evidence_epoch IS NOT OLD.evidence_epoch
    OR NEW.marker_digest IS NOT OLD.marker_digest OR NEW.claim_token IS NOT OLD.claim_token
    OR NEW.execution_protocol IS NOT OLD.execution_protocol)
BEGIN SELECT RAISE(ABORT, 'checkout block custody identity is immutable'); END;
`,
  },
  {
    version: 99,
    sql: `
-- Separate blocked-purpose delivery; never normal review coverage and never a
-- backfill of old failures or receipts whose authenticated publisher is absent.
CREATE TABLE review_checkout_policy_notices_v1 (
  id TEXT PRIMARY KEY,
  condition_digest TEXT NOT NULL UNIQUE CHECK (length(condition_digest) = 64 AND condition_digest NOT GLOB '*[^0-9a-f]*'),
  identity_version INTEGER NOT NULL CHECK (identity_version = 1),
  purpose TEXT NOT NULL CHECK (purpose = 'checkout_policy_notice'),
  github_host TEXT NOT NULL CHECK (length(github_host) BETWEEN 1 AND 255 AND github_host = lower(github_host)),
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  pull_request_number INTEGER NOT NULL CHECK (typeof(pull_request_number) = 'integer' AND pull_request_number > 0),
  head_sha TEXT NOT NULL CHECK (length(head_sha) IN (40,64) AND head_sha NOT GLOB '*[^0-9a-f]*'),
  base_sha TEXT NOT NULL CHECK (length(base_sha) IN (40,64) AND base_sha NOT GLOB '*[^0-9a-f]*'),
  checkout_policy_digest TEXT NOT NULL CHECK (length(checkout_policy_digest) = 64 AND checkout_policy_digest NOT GLOB '*[^0-9a-f]*'),
  reason_code TEXT NOT NULL CHECK (reason_code = 'checkout_policy_blocked'),
  blocked_inputs_digest TEXT NOT NULL CHECK (length(blocked_inputs_digest) = 64 AND blocked_inputs_digest NOT GLOB '*[^0-9a-f]*'),
  action_key TEXT NOT NULL UNIQUE CHECK (action_key = 'blocked.v1:' || condition_digest),
  marker TEXT NOT NULL UNIQUE CHECK (marker = '<!-- parang:blocked.v1:' || condition_digest || ' -->'),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 4096),
  body_digest TEXT NOT NULL CHECK (length(body_digest) = 64 AND body_digest NOT GLOB '*[^0-9a-f]*'),
  template_version INTEGER NOT NULL CHECK (typeof(template_version) = 'integer' AND template_version > 0),
  publication_target TEXT NOT NULL CHECK (publication_target = 'pr_comment'),
  publisher_user_id TEXT NOT NULL CHECK (publisher_user_id GLOB '[1-9]*' AND publisher_user_id NOT GLOB '*[^0-9]*'),
  publisher_host TEXT NOT NULL CHECK (publisher_host = github_host),
  publisher_login TEXT NOT NULL CHECK (length(publisher_login) BETWEEN 1 AND 256),
  origin_block_receipt_id TEXT NOT NULL REFERENCES review_checkout_policy_blocks_v1(id) ON DELETE RESTRICT,
  authorizing_block_receipt_id TEXT NOT NULL REFERENCES review_checkout_policy_blocks_v1(id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('PENDING','RESERVED','DEFERRED','POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT','STOPPED')),
  claim_token TEXT UNIQUE,
  lease_expires_at TEXT CHECK (lease_expires_at IS NULL OR julianday(lease_expires_at) IS NOT NULL),
  post_fenced_at TEXT CHECK (post_fenced_at IS NULL OR julianday(post_fenced_at) IS NOT NULL),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (typeof(retry_count) = 'integer' AND retry_count >= 0),
  retry_limit INTEGER NOT NULL DEFAULT 3 CHECK (typeof(retry_limit) = 'integer' AND retry_limit BETWEEN 1 AND 20),
  retry_not_before TEXT CHECK (retry_not_before IS NULL OR julianday(retry_not_before) IS NOT NULL),
  first_absence_token TEXT,
  first_absence_at TEXT CHECK (first_absence_at IS NULL OR julianday(first_absence_at) IS NOT NULL),
  confirmation_provenance TEXT CHECK (confirmation_provenance IS NULL OR confirmation_provenance IN ('local_post','remote_recovered')),
  review_id INTEGER CHECK (review_id IS NULL OR (typeof(review_id) = 'integer' AND review_id BETWEEN 1 AND 9007199254740991)),
  review_head_sha TEXT,
  review_state TEXT CHECK (review_state IS NULL OR review_state = 'COMMENTED'),
  submitted_at TEXT CHECK (submitted_at IS NULL OR julianday(submitted_at) IS NOT NULL),
  confirmed_at TEXT CHECK (confirmed_at IS NULL OR julianday(confirmed_at) IS NOT NULL),
  absent_at TEXT CHECK (absent_at IS NULL OR julianday(absent_at) IS NOT NULL),
  stopped_at TEXT CHECK (stopped_at IS NULL OR julianday(stopped_at) IS NOT NULL),
  last_code TEXT CHECK (last_code IS NULL OR last_code IN ('checkout_policy_notice_transient','checkout_policy_notice_ambiguous',
    'checkout_policy_notice_stopped','checkout_policy_notice_authority_revoked','checkout_policy_notice_retry_exhausted')),
  created_at TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL),
  updated_at TEXT NOT NULL CHECK (julianday(updated_at) IS NOT NULL),
  CHECK ((state IN ('RESERVED','POST_FENCED','RECONCILING') AND claim_token IS NOT NULL AND length(claim_token) > 0 AND lease_expires_at IS NOT NULL)
    OR (state NOT IN ('RESERVED','POST_FENCED','RECONCILING') AND claim_token IS NULL AND lease_expires_at IS NULL)),
  CHECK ((first_absence_token IS NULL AND first_absence_at IS NULL) OR (first_absence_token IS NOT NULL AND first_absence_at IS NOT NULL)),
  CHECK ((state IN ('PENDING','RESERVED','DEFERRED','STOPPED') AND post_fenced_at IS NULL)
    OR (state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','ABSENT') AND post_fenced_at IS NOT NULL)
    OR (state = 'CONFIRMED' AND (post_fenced_at IS NOT NULL OR confirmation_provenance = 'remote_recovered'))),
  CHECK ((state = 'CONFIRMED' AND confirmation_provenance IS NOT NULL AND review_id IS NOT NULL
      AND review_head_sha IS NOT NULL AND review_head_sha = head_sha AND review_state IS NOT NULL
      AND review_state = 'COMMENTED' AND submitted_at IS NOT NULL AND confirmed_at IS NOT NULL)
    OR (state <> 'CONFIRMED' AND confirmation_provenance IS NULL AND review_id IS NULL AND review_head_sha IS NULL
      AND review_state IS NULL AND submitted_at IS NULL AND confirmed_at IS NULL)),
  CHECK ((state = 'ABSENT' AND absent_at IS NOT NULL AND first_absence_token IS NOT NULL) OR (state <> 'ABSENT' AND absent_at IS NULL)),
  CHECK ((state = 'STOPPED' AND stopped_at IS NOT NULL AND last_code IS NOT NULL) OR (state <> 'STOPPED' AND stopped_at IS NULL)),
  CHECK (state <> 'DEFERRED' OR (retry_not_before IS NOT NULL AND last_code IS NOT NULL AND retry_count < retry_limit))
);
CREATE INDEX review_checkout_policy_notices_v1_delivery ON review_checkout_policy_notices_v1(state, retry_not_before, lease_expires_at);
CREATE TRIGGER review_checkout_policy_notices_v1_insert BEFORE INSERT ON review_checkout_policy_notices_v1
WHEN NEW.state <> 'PENDING' OR NEW.origin_block_receipt_id <> NEW.authorizing_block_receipt_id
  OR NEW.claim_token IS NOT NULL OR NEW.post_fenced_at IS NOT NULL OR NEW.retry_count <> 0
  OR NEW.retry_limit <> 3 OR NEW.retry_not_before IS NOT NULL OR NEW.first_absence_token IS NOT NULL
  OR NEW.last_code IS NOT NULL OR NOT ${checkoutNoticeLiveReceiptSql}
  OR EXISTS (SELECT 1 FROM review_checkout_policy_notices_v1 n WHERE n.id = NEW.id OR n.condition_digest = NEW.condition_digest)
BEGIN SELECT RAISE(ABORT, 'checkout notice requires a new exact live block receipt'); END;
CREATE TRIGGER review_checkout_policy_notices_v1_immutable BEFORE UPDATE ON review_checkout_policy_notices_v1
WHEN NEW.id IS NOT OLD.id OR NEW.condition_digest IS NOT OLD.condition_digest
  OR NEW.identity_version IS NOT OLD.identity_version OR NEW.purpose IS NOT OLD.purpose
  OR NEW.github_host IS NOT OLD.github_host OR NEW.repository_id IS NOT OLD.repository_id
  OR NEW.pull_request_number IS NOT OLD.pull_request_number OR NEW.head_sha IS NOT OLD.head_sha OR NEW.base_sha IS NOT OLD.base_sha
  OR NEW.checkout_policy_digest IS NOT OLD.checkout_policy_digest OR NEW.reason_code IS NOT OLD.reason_code
  OR NEW.blocked_inputs_digest IS NOT OLD.blocked_inputs_digest OR NEW.action_key IS NOT OLD.action_key OR NEW.marker IS NOT OLD.marker
  OR NEW.body IS NOT OLD.body OR NEW.body_digest IS NOT OLD.body_digest OR NEW.template_version IS NOT OLD.template_version
  OR NEW.publication_target IS NOT OLD.publication_target OR NEW.publisher_user_id IS NOT OLD.publisher_user_id
  OR NEW.publisher_host IS NOT OLD.publisher_host OR NEW.publisher_login IS NOT OLD.publisher_login
  OR NEW.origin_block_receipt_id IS NOT OLD.origin_block_receipt_id OR NEW.created_at IS NOT OLD.created_at OR NEW.retry_limit <> OLD.retry_limit
  OR OLD.state IN ('CONFIRMED','ABSENT','STOPPED')
  OR (OLD.post_fenced_at IS NOT NULL AND NEW.post_fenced_at IS NOT OLD.post_fenced_at)
  OR (OLD.first_absence_token IS NOT NULL AND (NEW.first_absence_token IS NOT OLD.first_absence_token OR NEW.first_absence_at IS NOT OLD.first_absence_at))
  OR NEW.retry_count < OLD.retry_count OR NEW.retry_count > OLD.retry_count + 1
BEGIN SELECT RAISE(ABORT, 'checkout notice seal and terminal history are immutable'); END;
CREATE TRIGGER review_checkout_policy_notices_v1_authorizer BEFORE UPDATE OF authorizing_block_receipt_id ON review_checkout_policy_notices_v1
WHEN NEW.authorizing_block_receipt_id IS NOT OLD.authorizing_block_receipt_id AND (
  OLD.state NOT IN ('PENDING','DEFERRED','RESERVED') OR OLD.post_fenced_at IS NOT NULL OR NEW.state <> 'PENDING'
  OR NEW.claim_token IS NOT NULL OR NEW.retry_not_before IS NOT NULL OR NOT ${checkoutNoticeLiveReceiptSql})
BEGIN SELECT RAISE(ABORT, 'checkout notice reauthorization requires a new exact live block transaction'); END;
CREATE TRIGGER review_checkout_policy_notices_v1_monotonic BEFORE UPDATE ON review_checkout_policy_notices_v1
WHEN NOT (
  (NEW.authorizing_block_receipt_id IS NOT OLD.authorizing_block_receipt_id AND OLD.state IN ('PENDING','DEFERRED','RESERVED') AND NEW.state = 'PENDING')
  OR (NEW.authorizing_block_receipt_id IS OLD.authorizing_block_receipt_id AND (
    (OLD.state IN ('PENDING','DEFERRED') AND NEW.state IN ('RESERVED','STOPPED'))
    OR (OLD.state = 'RESERVED' AND NEW.state IN ('DEFERRED','POST_FENCED','CONFIRMED') AND julianday(OLD.lease_expires_at) > julianday('now'))
    OR (OLD.state = 'RESERVED' AND NEW.state = 'STOPPED')
    OR (OLD.state = 'RESERVED' AND NEW.state = 'RESERVED' AND julianday(OLD.lease_expires_at) <= julianday('now') AND NEW.claim_token <> OLD.claim_token)
    OR (OLD.state = 'POST_FENCED' AND NEW.state IN ('AMBIGUOUS','CONFIRMED') AND julianday(OLD.lease_expires_at) > julianday('now'))
    OR (OLD.state = 'POST_FENCED' AND NEW.state = 'RECONCILING' AND julianday(OLD.lease_expires_at) <= julianday('now') AND NEW.claim_token <> OLD.claim_token)
    OR (OLD.state = 'AMBIGUOUS' AND NEW.state = 'RECONCILING')
    OR (OLD.state = 'RECONCILING' AND NEW.state IN ('AMBIGUOUS','CONFIRMED','ABSENT') AND julianday(OLD.lease_expires_at) > julianday('now'))
    OR (OLD.state = 'RECONCILING' AND NEW.state = 'RECONCILING' AND julianday(OLD.lease_expires_at) <= julianday('now') AND NEW.claim_token <> OLD.claim_token)
  ))
) OR (NEW.state = 'CONFIRMED' AND (
  (OLD.state = 'RESERVED' AND NEW.confirmation_provenance <> 'remote_recovered')
  OR (OLD.state = 'RECONCILING' AND NEW.confirmation_provenance <> 'remote_recovered')))
  OR (OLD.post_fenced_at IS NULL AND NEW.post_fenced_at IS NOT NULL AND NOT (OLD.state = 'RESERVED' AND NEW.state = 'POST_FENCED'))
  OR (NEW.first_absence_token IS NOT OLD.first_absence_token AND NOT (OLD.state = 'RECONCILING' AND NEW.state = 'AMBIGUOUS'
    AND OLD.first_absence_token IS NULL AND NEW.first_absence_token = OLD.claim_token))
  OR (NEW.state = 'ABSENT' AND (OLD.first_absence_token IS NULL OR OLD.first_absence_token = OLD.claim_token))
  OR (NEW.retry_count <> OLD.retry_count AND NOT (OLD.state = 'RESERVED' AND NEW.state IN ('RESERVED','DEFERRED','STOPPED')))
  OR (NEW.state = 'DEFERRED' AND NEW.retry_count <> OLD.retry_count + 1)
  OR (NEW.state = 'RESERVED' AND (julianday(NEW.lease_expires_at) <= julianday('now') OR NEW.retry_count >= NEW.retry_limit
    OR (OLD.state = 'DEFERRED' AND julianday(OLD.retry_not_before) > julianday('now'))
    OR (OLD.state = 'RESERVED' AND NEW.retry_count <> OLD.retry_count + 1)))
  OR (NEW.state = 'POST_FENCED' AND (NEW.claim_token IS NOT OLD.claim_token OR NEW.lease_expires_at IS NOT OLD.lease_expires_at))
  OR (NEW.state = 'RECONCILING' AND (julianday(NEW.lease_expires_at) <= julianday('now')
    OR NEW.claim_token IS NEW.first_absence_token))
BEGIN SELECT RAISE(ABORT, 'checkout notice delivery is irreversible'); END;
CREATE TRIGGER review_checkout_policy_notices_v1_no_delete BEFORE DELETE ON review_checkout_policy_notices_v1
BEGIN SELECT RAISE(ABORT, 'checkout notice condition is permanently reserved'); END;
`,
  },
  {
    version: 100,
    sql: `
-- Display evidence and its tombstone have no CI, admission, or review authority.
CREATE TABLE pull_request_mergeability_display_v1 (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (typeof(pull_request_number) = 'integer' AND pull_request_number > 0),
  display_cursor TEXT NOT NULL UNIQUE CHECK (length(display_cursor) = 32 AND display_cursor NOT GLOB '*[^0-9a-f]*'),
  authority_digest TEXT CHECK (authority_digest IS NULL OR (length(authority_digest) = 64 AND authority_digest NOT GLOB '*[^0-9a-f]*')),
  head_sha TEXT CHECK (head_sha IS NULL OR (length(head_sha) IN (40,64) AND head_sha NOT GLOB '*[^0-9a-f]*')),
  base_sha TEXT CHECK (base_sha IS NULL OR (length(base_sha) IN (40,64) AND base_sha NOT GLOB '*[^0-9a-f]*')),
  mergeability TEXT CHECK (mergeability IS NULL OR mergeability = 'CONFLICTING'),
  observed_at TEXT CHECK (observed_at IS NULL OR julianday(observed_at) IS NOT NULL),
  committed_at TEXT CHECK (committed_at IS NULL OR julianday(committed_at) IS NOT NULL),
  commit_order INTEGER CHECK (commit_order IS NULL OR (typeof(commit_order) = 'integer' AND commit_order > 0)),
  changed_at TEXT CHECK (changed_at IS NULL OR julianday(changed_at) IS NOT NULL),
  PRIMARY KEY(repository_id, pull_request_number),
  CHECK ((committed_at IS NULL AND commit_order IS NULL) OR (committed_at IS NOT NULL AND commit_order IS NOT NULL)),
  CHECK (mergeability IS NULL OR (authority_digest IS NOT NULL AND head_sha IS NOT NULL AND base_sha IS NOT NULL
    AND observed_at IS NOT NULL AND committed_at IS NOT NULL AND changed_at IS NOT NULL))
);
CREATE INDEX pull_request_mergeability_display_v1_commit_order
  ON pull_request_mergeability_display_v1(commit_order);
INSERT INTO pull_request_mergeability_display_v1(repository_id, pull_request_number, display_cursor)
  SELECT repository_id, pull_request_number, lower(hex(randomblob(16))) FROM (
    SELECT repository_id, pull_request_number FROM review_requests
    UNION SELECT repository_id, pull_request_number FROM review_jobs
  );
${mergeabilityDisplayIdentityTriggersSql}
CREATE TRIGGER repositories_mergeability_display_identity AFTER UPDATE ON repositories
WHEN NEW.github_host IS NOT OLD.github_host OR NEW.provider IS NOT OLD.provider
  OR NEW.review_config_id IS NOT OLD.review_config_id OR NEW.policy_digest IS NOT OLD.policy_digest
  OR NEW.require_passed_ci IS NOT OLD.require_passed_ci
  OR NEW.required_ci_checks IS NOT OLD.required_ci_checks OR NEW.ci_source IS NOT OLD.ci_source
BEGIN
  UPDATE pull_request_mergeability_display_v1 SET display_cursor = lower(hex(randomblob(16))),
    authority_digest = NULL, head_sha = NULL, base_sha = NULL, mergeability = NULL,
    observed_at = NULL, committed_at = NULL, commit_order = NULL, changed_at = NULL WHERE repository_id = OLD.id;
END;
-- Visibility controls request-only projection, not already admitted work.
-- Preserve any live job of the PR, including a manual target on another head;
-- matching against the request's head would retract that admitted authority.
CREATE TRIGGER repositories_mergeability_display_visibility AFTER UPDATE OF enabled, listed ON repositories
WHEN NEW.enabled IS NOT OLD.enabled OR NEW.listed IS NOT OLD.listed
BEGIN
  UPDATE pull_request_mergeability_display_v1 SET display_cursor = lower(hex(randomblob(16))),
    authority_digest = NULL, head_sha = NULL, base_sha = NULL, mergeability = NULL,
    observed_at = NULL, committed_at = NULL, commit_order = NULL, changed_at = NULL
  WHERE repository_id = OLD.id
    AND EXISTS (SELECT 1 FROM review_requests request
      WHERE request.repository_id = OLD.id
        AND request.pull_request_number = pull_request_mergeability_display_v1.pull_request_number)
    AND NOT EXISTS (SELECT 1 FROM review_jobs admitted
      WHERE admitted.repository_id = OLD.id
        AND admitted.pull_request_number = pull_request_mergeability_display_v1.pull_request_number
        AND admitted.state IN ('QUEUED','RUNNING'));
END;
CREATE TRIGGER pull_request_mergeability_display_v1_identity BEFORE UPDATE ON pull_request_mergeability_display_v1
WHEN NEW.repository_id IS NOT OLD.repository_id OR NEW.pull_request_number IS NOT OLD.pull_request_number
  OR NEW.display_cursor = OLD.display_cursor
BEGIN SELECT RAISE(ABORT, 'mergeability display writes require a new committed cursor'); END;
`,
  },
  {
    version: 101,
    sql: `
-- Readers use the latest row of a pull request, any row, or the first row's
-- time of a run of identical observations: keep only each run's first and last.
WITH ordered AS (
  SELECT rowid AS row_id,
    json_array(head_sha, status, review_state, stale_reason, submitted_at, verified_comment_review, request_epoch, publisher_user_id, github_host) AS observation,
    LAG(json_array(head_sha, status, review_state, stale_reason, submitted_at, verified_comment_review, request_epoch, publisher_user_id, github_host)) OVER runs AS previous_observation,
    LEAD(json_array(head_sha, status, review_state, stale_reason, submitted_at, verified_comment_review, request_epoch, publisher_user_id, github_host)) OVER runs AS next_observation
  FROM completed_review_snapshots
  WINDOW runs AS (PARTITION BY repository_id, pull_request_number ORDER BY rowid)
)
DELETE FROM completed_review_snapshots WHERE rowid IN (
  SELECT row_id FROM ordered
  WHERE observation IS previous_observation AND observation IS next_observation
);
`,
  },
  {
    version: 102,
    // Display-only: the head's workflows await maintainer approval. CI status,
    // fingerprints and admission never read it.
    sql: "ALTER TABLE ci_snapshots ADD COLUMN ci_approval_waiting INTEGER NOT NULL DEFAULT 0 CHECK (ci_approval_waiting IN (0, 1));",
  },
  {
    version: 103,
    sql: `
-- Display-only: the failing check names an observation saw, written with its
-- snapshot. CI status, fingerprints and admission never read it.
ALTER TABLE ci_snapshots ADD COLUMN failed_checks_json TEXT
  CHECK (failed_checks_json IS NULL OR (json_valid(failed_checks_json) AND length(failed_checks_json) <= 16384));
-- Per-repository switch for PR notices; scheduling and review identity never read it.
ALTER TABLE repositories ADD COLUMN pr_notices INTEGER NOT NULL DEFAULT 1 CHECK (pr_notices IN (0, 1));
-- One editable PR comment per pull request and kind. Notices report state;
-- they never grant or revoke review authority.
CREATE TABLE pull_request_notices_v1 (
  id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (typeof(pull_request_number) = 'integer' AND pull_request_number > 0),
  -- merge_conflict is reserved for Part 2 of #216 so it needs no table rebuild.
  kind TEXT NOT NULL CHECK (kind IN ('ci_failed', 'merge_conflict')),
  state TEXT NOT NULL CHECK (state IN ('PENDING','POSTING','ACTIVE','RESOLVED','ABANDONED')),
  entries_json TEXT NOT NULL CHECK (json_valid(entries_json) AND json_type(entries_json) = 'array'),
  comment_id INTEGER CHECK (comment_id IS NULL OR (typeof(comment_id) = 'integer' AND comment_id > 0)),
  publisher_user_id TEXT CHECK (publisher_user_id IS NULL OR (publisher_user_id GLOB '[1-9]*' AND publisher_user_id NOT GLOB '*[^0-9]*')),
  applied_body_digest TEXT CHECK (applied_body_digest IS NULL OR (length(applied_body_digest) = 64 AND applied_body_digest NOT GLOB '*[^0-9a-f]*')),
  closed_reason TEXT,
  created_at TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL),
  updated_at TEXT NOT NULL CHECK (julianday(updated_at) IS NOT NULL),
  closed_at TEXT CHECK (closed_at IS NULL OR julianday(closed_at) IS NOT NULL),
  CHECK ((state = 'ACTIVE' OR state = 'RESOLVED') = (comment_id IS NOT NULL) OR state = 'ABANDONED'),
  CHECK ((state IN ('RESOLVED','ABANDONED')) = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX pull_request_notices_v1_open
  ON pull_request_notices_v1(repository_id, pull_request_number, kind)
  WHERE state IN ('PENDING','POSTING','ACTIVE');
`,
  },
  {
    version: 104,
    sql: `
-- Until when a committed display observation stays current: its read time plus
-- one polling cycle of the cadence of the daemon that committed it. A commit
-- without a known cadence leaves NULL and keeps the fixed ceiling. It means
-- something only on a committed row: invalidation leaves the value in place
-- and every commit replaces it.
ALTER TABLE pull_request_mergeability_display_v1 ADD COLUMN expires_at TEXT
  CHECK (expires_at IS NULL OR julianday(expires_at) IS NOT NULL);
-- Recording again what a neighbouring row of the pull request already says is
-- not an identity change. Completed-review discovery does that on every
-- refresh: one insert, and one delete that keeps only the first and last row
-- of a run of identical observations.
DROP TRIGGER completed_review_snapshots_mergeability_display_insert;
CREATE TRIGGER completed_review_snapshots_mergeability_display_insert AFTER INSERT ON completed_review_snapshots
WHEN NOT EXISTS (SELECT 1 FROM completed_review_snapshots AS neighbour
  WHERE neighbour.rowid = ${completedReviewNeighbourSql("NEW", "older")}
    AND ${completedReviewObservationSql("neighbour")} = ${completedReviewObservationSql("NEW")})
BEGIN ${mergeabilityDisplayInvalidationSql("NEW.repository_id", "NEW.pull_request_number")} END;
DROP TRIGGER completed_review_snapshots_mergeability_display_delete;
CREATE TRIGGER completed_review_snapshots_mergeability_display_delete BEFORE DELETE ON completed_review_snapshots
WHEN NOT EXISTS (SELECT 1 FROM completed_review_snapshots AS neighbour
  WHERE neighbour.rowid IN (${completedReviewNeighbourSql("OLD", "older")},
    ${completedReviewNeighbourSql("OLD", "newer")})
    AND ${completedReviewObservationSql("neighbour")} = ${completedReviewObservationSql("OLD")})
BEGIN
  UPDATE pull_request_mergeability_display_v1 SET display_cursor = lower(hex(randomblob(16))),
    authority_digest = NULL, head_sha = NULL, base_sha = NULL, mergeability = NULL,
    observed_at = NULL, committed_at = NULL, commit_order = NULL, changed_at = NULL
    WHERE repository_id = OLD.repository_id AND pull_request_number = OLD.pull_request_number;
END;
`,
  },
  {
    version: 105,
    // Two flags only the merge-conflict PR notice reads; the dashboard card and the polling
    // order never do. `mergeable`: the committed observation was an explicit MERGEABLE read of
    // the row's head, which the notice reports as fixed. `no_checks`: the committed observation
    // is a conflict whose read also read the head's checks and found none at all, which is
    // when the notice is posted. Every commit rewrites both; invalidation leaves them in place,
    // so they mean something only on a committed row.
    sql: `
ALTER TABLE pull_request_mergeability_display_v1 ADD COLUMN mergeable INTEGER NOT NULL DEFAULT 0 CHECK (mergeable IN (0, 1));
ALTER TABLE pull_request_mergeability_display_v1 ADD COLUMN no_checks INTEGER NOT NULL DEFAULT 0 CHECK (no_checks IN (0, 1));
`,
  },
  {
    version: 106,
    sql: `
CREATE TABLE compute_environments (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  kind TEXT NOT NULL CHECK (kind IN ('local','ssh')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  lane_limit INTEGER NOT NULL CHECK (typeof(lane_limit) = 'integer' AND lane_limit BETWEEN 0 AND 32),
  priority INTEGER NOT NULL CHECK (typeof(priority) = 'integer' AND priority BETWEEN -100 AND 100),
  revision INTEGER NOT NULL CHECK (revision > 0),
  connection_json TEXT CHECK (connection_json IS NULL OR (json_valid(connection_json) AND json_type(connection_json) = 'object')),
  pinned_host_key_json TEXT CHECK (pinned_host_key_json IS NULL OR json_valid(pinned_host_key_json)),
  removed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((kind = 'local' AND id = 'local' AND connection_json IS NULL AND pinned_host_key_json IS NULL AND removed_at IS NULL)
    OR (kind = 'ssh' AND id <> 'local' AND connection_json IS NOT NULL))
);
CREATE TRIGGER compute_environments_local_delete BEFORE DELETE ON compute_environments
WHEN OLD.kind = 'local' BEGIN SELECT RAISE(ABORT, 'the local compute environment cannot be deleted'); END;
CREATE TRIGGER compute_environments_identity BEFORE UPDATE OF id, kind ON compute_environments
WHEN NEW.id <> OLD.id OR NEW.kind <> OLD.kind BEGIN SELECT RAISE(ABORT, 'compute environment identity is immutable'); END;
CREATE TABLE compute_admission_holds (
  reason TEXT PRIMARY KEY CHECK (reason IN ('local_confirmation','operator_pause','update')),
  held INTEGER NOT NULL CHECK (held IN (0,1)),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL
);
-- Fail closed by default. Only a database known to have been empty before its
-- first migration is activated by ParangDatabase in this migration transaction.
INSERT INTO compute_environments VALUES ('local','Local','local',1,0,0,1,NULL,NULL,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
INSERT INTO compute_admission_holds VALUES ('local_confirmation',1,1,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
CREATE TABLE IF NOT EXISTS compute_update_bootstrap (saved_concurrency INTEGER);
INSERT INTO compute_admission_holds SELECT 'operator_pause',CASE
  WHEN EXISTS (SELECT 1 FROM compute_update_bootstrap) THEN
    CASE WHEN (SELECT saved_concurrency FROM compute_update_bootstrap LIMIT 1) = 0 THEN 1 ELSE 0 END
  WHEN EXISTS (SELECT 1 FROM dashboard_settings WHERE max_concurrent_reviews = 0) THEN 1 ELSE 0 END,
  1,strftime('%Y-%m-%dT%H:%M:%fZ','now');
INSERT INTO compute_admission_holds SELECT 'update',CASE WHEN EXISTS (SELECT 1 FROM compute_update_bootstrap) THEN 1 ELSE 0 END,
  1,strftime('%Y-%m-%dT%H:%M:%fZ','now');
DROP TABLE compute_update_bootstrap;
CREATE TABLE compute_environment_observations (
  environment_id TEXT PRIMARY KEY REFERENCES compute_environments(id) ON DELETE RESTRICT,
  configuration_revision INTEGER NOT NULL,
  agent_id TEXT CHECK (agent_id IS NULL OR length(agent_id) BETWEEN 1 AND 255),
  agent_incarnation TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ready','offline','blocked','reconciling')),
  ready INTEGER NOT NULL CHECK (ready IN (0,1)),
  compatible INTEGER NOT NULL CHECK (compatible IN (0,1)),
  reconciled INTEGER NOT NULL CHECK (reconciled IN (0,1)),
  heartbeat_at TEXT NOT NULL CHECK (julianday(heartbeat_at) IS NOT NULL),
  expires_at TEXT NOT NULL CHECK (julianday(expires_at) > julianday(heartbeat_at)),
  diagnostic TEXT,
  effective_execution_mode TEXT CHECK (effective_execution_mode IN ('native','wsl')),
  effective_wsl_distribution TEXT
);
CREATE TABLE compute_environment_host_key_candidates (
  environment_id TEXT PRIMARY KEY REFERENCES compute_environments(id) ON DELETE RESTRICT,
  configuration_revision INTEGER NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  observed_at TEXT NOT NULL
);
CREATE TABLE compute_environment_probe_requests (
  environment_id TEXT PRIMARY KEY REFERENCES compute_environments(id) ON DELETE RESTRICT,
  configuration_revision INTEGER NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  completed_generation INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK (kind IN ('test','retry')),
  requested_at TEXT NOT NULL
);
CREATE TABLE compute_environment_reservations (
  claim_token TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) ON DELETE RESTRICT,
  configuration_revision INTEGER NOT NULL,
  configuration_json TEXT NOT NULL CHECK (json_valid(configuration_json)),
  state TEXT NOT NULL CHECK (state IN ('RESERVED','DISPATCHING','RUNNING','RESULT_ACCEPTED','CANCELLING','UNRESOLVED','RELEASED')),
  agent_id TEXT CHECK (agent_id IS NULL OR length(agent_id) BETWEEN 1 AND 255),
  agent_incarnation TEXT,
  descriptor_digest TEXT,
  result_digest TEXT,
  seal_identity_digest TEXT,
  started_at TEXT CHECK (started_at IS NULL OR julianday(started_at) IS NOT NULL),
  accepted_at TEXT,
  attempt_heartbeat_at TEXT,
  attempt_supervisor_sequence INTEGER CHECK (attempt_supervisor_sequence IS NULL OR
    (typeof(attempt_supervisor_sequence) = 'integer' AND attempt_supervisor_sequence BETWEEN 0 AND 9007199254740991)),
  reserved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TRIGGER compute_environment_reservations_agent_identity BEFORE UPDATE OF agent_id ON compute_environment_reservations
WHEN NEW.agent_id IS NOT OLD.agent_id AND
  (OLD.agent_id IS NOT NULL OR OLD.started_at IS NOT NULL OR OLD.accepted_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'reservation agent identity is immutable after capture or execution'); END;
CREATE INDEX compute_environment_reservations_live_job ON compute_environment_reservations(job_id) WHERE state <> 'RELEASED';
CREATE INDEX compute_environment_reservations_capacity ON compute_environment_reservations(environment_id,state);
CREATE TABLE remote_worktree_custody (
  custody_id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id),
  configuration_revision INTEGER NOT NULL,
  configuration_json TEXT NOT NULL CHECK (json_valid(configuration_json)),
  workspace_root TEXT NOT NULL,
  checkout_name TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  claim_token TEXT NOT NULL,
  descriptor_digest TEXT NOT NULL,
  marker_digest TEXT NOT NULL,
  agent_incarnation TEXT,
  custody_disposition TEXT NOT NULL DEFAULT 'manual' CHECK (custody_disposition IN ('manual','normal_success','operator_hold')),
  disposition_ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (disposition_ambiguous IN (0,1)),
  result_digest TEXT,
  release_origin TEXT CHECK (release_origin IN ('operator','automatic')),
  release_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (release_dispatched IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('HELD','RELEASE_REQUESTED','RECLAIMED')),
  drain_receipt_json TEXT,
  release_request_id TEXT,
  release_result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(environment_id,attempt_id,descriptor_digest)
);
CREATE INDEX remote_worktree_custody_environment_state ON remote_worktree_custody(environment_id,state);
CREATE UNIQUE INDEX remote_worktree_custody_release ON remote_worktree_custody(release_request_id) WHERE release_request_id IS NOT NULL;
CREATE INDEX remote_worktree_custody_pending_release ON remote_worktree_custody(state,release_request_id);
ALTER TABLE review_runs ADD COLUMN environment_id TEXT REFERENCES compute_environments(id);
UPDATE review_runs SET environment_id = 'local';
`,
  },
  {
    version: 107,
    sql: `
-- A negative receipt is ACK/recovery evidence only, never success acceptance or physical drain proof.
-- Historical failures cannot supply authenticated result identity; deliberately do not backfill them.
CREATE TABLE compute_negative_result_receipts (
  claim_token TEXT PRIMARY KEY REFERENCES compute_environment_reservations(claim_token) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) ON DELETE RESTRICT CHECK (environment_id <> 'local'),
  agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 255),
  agent_incarnation TEXT NOT NULL CHECK (length(agent_incarnation) BETWEEN 1 AND 255),
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*'),
  result_digest TEXT NOT NULL CHECK (length(result_digest) = 64 AND result_digest NOT GLOB '*[^0-9a-f]*'),
  outcome_json TEXT NOT NULL CHECK (json_valid(outcome_json) AND json_type(outcome_json) = 'object'
    AND length(CAST(outcome_json AS BLOB)) <= 4096),
  received_at TEXT NOT NULL CHECK (julianday(received_at) IS NOT NULL)
);
CREATE TRIGGER compute_negative_result_receipts_immutable BEFORE UPDATE ON compute_negative_result_receipts
BEGIN SELECT RAISE(ABORT, 'negative result receipts are immutable'); END;
CREATE TRIGGER compute_negative_result_receipts_retained BEFORE DELETE ON compute_negative_result_receipts
BEGIN SELECT RAISE(ABORT, 'negative result receipts must be retained'); END;
`,
  },
  {
    version: 108,
    sql: `
-- REPLACE must not bypass the negative receipt's UPDATE/DELETE guards.
CREATE TRIGGER compute_negative_result_receipts_no_replace BEFORE INSERT ON compute_negative_result_receipts
WHEN EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token = NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'negative result receipts are immutable'); END;
-- Keep the original receipt identity, row order, deferred outcome FK and local
-- custody FK. A remote receipt instead references exactly one real remote row.
CREATE TABLE review_checkout_policy_blocks_v108 (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  github_host TEXT NOT NULL CHECK (length(github_host) > 0 AND github_host = lower(github_host)),
  head_sha TEXT NOT NULL COLLATE NOCASE,
  base_sha TEXT NOT NULL COLLATE NOCASE,
  evidence_epoch TEXT NOT NULL CHECK (length(evidence_epoch) = 64 AND evidence_epoch NOT GLOB '*[^0-9a-f]*'),
  request_epoch TEXT,
  ci_fingerprint TEXT,
  review_config_id TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  observed_description_digest TEXT NOT NULL,
  projection_digest TEXT NOT NULL,
  request_authority TEXT NOT NULL CHECK (request_authority IN ('assignment','auto_self','manual')),
  outcome_kind TEXT NOT NULL DEFAULT 'blocked' CHECK (outcome_kind = 'blocked'),
  reason_code TEXT NOT NULL CHECK (reason_code = 'checkout_policy_blocked'),
  checkout_policy_digest TEXT NOT NULL CHECK (length(checkout_policy_digest) = 64 AND checkout_policy_digest NOT GLOB '*[^0-9a-f]*'),
  blocked_inputs_digest TEXT NOT NULL CHECK (length(blocked_inputs_digest) = 64 AND blocked_inputs_digest NOT GLOB '*[^0-9a-f]*'),
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json) AND json_type(paths_json) = 'array'
    AND json_array_length(paths_json) <= 8 AND length(CAST(paths_json AS BLOB)) <= 2048),
  omitted_path_count INTEGER NOT NULL CHECK (typeof(omitted_path_count) = 'integer' AND omitted_path_count >= 0
    AND omitted_path_count + json_array_length(paths_json) BETWEEN 1 AND 9007199254740991),
  workspace_root TEXT,
  checkout_name TEXT,
  marker_digest TEXT NOT NULL CHECK (length(marker_digest) = 64 AND marker_digest NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK (julianday(created_at) IS NOT NULL),
  remote_custody_id TEXT REFERENCES remote_worktree_custody(custody_id) ON DELETE RESTRICT,
  CHECK ((remote_custody_id IS NULL AND workspace_root IS NOT NULL AND checkout_name IS NOT NULL)
    OR (remote_custody_id IS NOT NULL AND workspace_root IS NULL AND checkout_name IS NULL)),
  FOREIGN KEY (run_id, outcome_kind) REFERENCES review_runs(id, outcome_kind) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (workspace_root, checkout_name) REFERENCES controller_worktree_custody_v1(workspace_root, checkout_name) ON DELETE RESTRICT,
  FOREIGN KEY (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest)
    REFERENCES review_description_snapshots(repository_id, pull_request_number, head_sha, base_sha, observed_description_digest) ON DELETE RESTRICT
);
INSERT INTO review_checkout_policy_blocks_v108 (
  rowid,id,run_id,job_id,repository_id,pull_request_number,github_host,head_sha,base_sha,evidence_epoch,request_epoch,ci_fingerprint,
  review_config_id,policy_digest,observed_description_digest,projection_digest,request_authority,outcome_kind,reason_code,
  checkout_policy_digest,blocked_inputs_digest,paths_json,omitted_path_count,workspace_root,checkout_name,marker_digest,created_at,remote_custody_id
) SELECT b.rowid, b.*, NULL FROM review_checkout_policy_blocks_v1 b ORDER BY b.rowid;
DROP TABLE review_checkout_policy_blocks_v1;
ALTER TABLE review_checkout_policy_blocks_v108 RENAME TO review_checkout_policy_blocks_v1;
CREATE INDEX review_checkout_policy_blocks_v1_head
  ON review_checkout_policy_blocks_v1(repository_id, pull_request_number, head_sha, created_at);
CREATE TRIGGER review_checkout_policy_blocks_v1_live_authority BEFORE INSERT ON review_checkout_policy_blocks_v1
WHEN NOT EXISTS (
  SELECT 1 FROM review_jobs j JOIN review_runs r ON r.id = NEW.run_id AND r.job_id = j.id
  JOIN repositories repo ON repo.id = j.repository_id
  JOIN review_description_snapshots d ON d.repository_id = j.repository_id AND d.pull_request_number = j.pull_request_number
    AND d.head_sha = j.head_sha AND d.base_sha = j.base_sha AND d.observed_description_digest = j.observed_description_digest
  WHERE j.id = NEW.job_id AND j.state = 'RUNNING' AND r.state = 'RUNNING' AND j.claim_token = r.id
    AND julianday(j.lease_expires_at) > julianday('now')
    AND j.repository_id = NEW.repository_id AND j.pull_request_number = NEW.pull_request_number
    AND repo.provider = 'github' AND repo.github_host = NEW.github_host
    AND j.head_sha = NEW.head_sha AND j.base_sha = NEW.base_sha
    AND j.evidence_epoch = NEW.evidence_epoch AND r.evidence_epoch = NEW.evidence_epoch
    AND j.request_epoch IS NEW.request_epoch AND r.request_epoch IS NEW.request_epoch
    AND j.ci_fingerprint IS NEW.ci_fingerprint AND r.ci_fingerprint IS NEW.ci_fingerprint
    AND j.review_config_id = NEW.review_config_id AND j.policy_digest = NEW.policy_digest
    AND (repo.review_config_id IS NULL OR repo.review_config_id = j.review_config_id)
    AND (repo.policy_digest IS NULL OR repo.policy_digest = j.policy_digest)
    AND j.observed_description_digest = NEW.observed_description_digest AND j.projection_digest = NEW.projection_digest
    AND d.projection_digest = NEW.projection_digest AND j.request_authority = NEW.request_authority
    AND ${checkoutPolicyBlockCustodySql("NEW")}
    AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE a.owner_job_id = j.id AND a.owner_job_epoch = j.evidence_epoch
      AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))
) OR EXISTS (
  SELECT 1 FROM json_each(NEW.paths_json) p WHERE p.type <> 'text' OR substr(p.value, 1, 5) <> '.gjc/'
    OR length(p.value) <= 5 OR length(CAST(p.value AS BLOB)) > 160
    OR substr(p.value, 6) GLOB '*[^A-Za-z0-9._-]*' OR substr(p.value, 6) IN ('.','..','agents')
) OR (SELECT count(DISTINCT value) FROM json_each(NEW.paths_json)) <> json_array_length(NEW.paths_json)
BEGIN SELECT RAISE(ABORT, 'checkout block requires exact live admitted custody'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_no_update BEFORE UPDATE ON review_checkout_policy_blocks_v1
BEGIN SELECT RAISE(ABORT, 'checkout block receipt is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_no_delete BEFORE DELETE ON review_checkout_policy_blocks_v1
BEGIN SELECT RAISE(ABORT, 'checkout block receipt is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v1_no_replace BEFORE INSERT ON review_checkout_policy_blocks_v1
WHEN EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 b WHERE b.id = NEW.id OR b.run_id = NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'checkout block receipt is immutable'); END;
CREATE TRIGGER review_checkout_policy_blocks_v108_remote_binding BEFORE UPDATE ON remote_worktree_custody
WHEN EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 b WHERE b.remote_custody_id = OLD.custody_id)
  AND (NEW.custody_id IS NOT OLD.custody_id OR NEW.environment_id IS NOT OLD.environment_id
    OR NEW.configuration_revision IS NOT OLD.configuration_revision OR NEW.configuration_json IS NOT OLD.configuration_json
    OR NEW.workspace_root IS NOT OLD.workspace_root OR NEW.checkout_name IS NOT OLD.checkout_name
    OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.claim_token IS NOT OLD.claim_token
    OR NEW.descriptor_digest IS NOT OLD.descriptor_digest OR NEW.marker_digest IS NOT OLD.marker_digest
    OR NEW.agent_incarnation IS NOT OLD.agent_incarnation OR NEW.result_digest IS NOT OLD.result_digest
    OR NEW.custody_disposition IS NOT OLD.custody_disposition)
BEGIN SELECT RAISE(ABORT, 'checkout block remote custody identity is immutable'); END;
-- Do not change the historical notice migration: replace only the two live
-- authorizer triggers, preserving publisher, POST and delivery fencing.
DROP TRIGGER review_checkout_policy_notices_v1_insert;
DROP TRIGGER review_checkout_policy_notices_v1_authorizer;
CREATE TRIGGER review_checkout_policy_notices_v1_insert BEFORE INSERT ON review_checkout_policy_notices_v1
WHEN NEW.state <> 'PENDING' OR NEW.origin_block_receipt_id <> NEW.authorizing_block_receipt_id
  OR NEW.claim_token IS NOT NULL OR NEW.post_fenced_at IS NOT NULL OR NEW.retry_count <> 0
  OR NEW.retry_limit <> 3 OR NEW.retry_not_before IS NOT NULL OR NEW.first_absence_token IS NOT NULL
  OR NEW.last_code IS NOT NULL OR NOT ${checkoutNoticeLiveRemoteReceiptSql}
  OR EXISTS (SELECT 1 FROM review_checkout_policy_notices_v1 n WHERE n.id = NEW.id OR n.condition_digest = NEW.condition_digest)
BEGIN SELECT RAISE(ABORT, 'checkout notice requires a new exact live block receipt'); END;
CREATE TRIGGER review_checkout_policy_notices_v1_authorizer BEFORE UPDATE OF authorizing_block_receipt_id ON review_checkout_policy_notices_v1
WHEN NEW.authorizing_block_receipt_id IS NOT OLD.authorizing_block_receipt_id AND (
  OLD.state NOT IN ('PENDING','DEFERRED','RESERVED') OR OLD.post_fenced_at IS NOT NULL OR NEW.state <> 'PENDING'
  OR NEW.claim_token IS NOT NULL OR NEW.retry_not_before IS NOT NULL OR NOT ${checkoutNoticeLiveRemoteReceiptSql})
BEGIN SELECT RAISE(ABORT, 'checkout notice reauthorization requires a new exact live block transaction'); END;
`,
  },
  {
    version: 109,
    sql: `
-- Never backfill physical proof from historical RELEASED rows.
CREATE TABLE compute_reservation_drains (
  claim_token TEXT PRIMARY KEY REFERENCES compute_environment_reservations(claim_token) ON DELETE RESTRICT,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) CHECK (environment_id <> 'local'),
  agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 255),
  agent_incarnation TEXT NOT NULL CHECK (length(agent_incarnation) BETWEEN 1 AND 255),
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*'),
  evidence TEXT NOT NULL CHECK (evidence IN ('authenticated_drain','supervisor_drained','not_started')),
  recorded_at TEXT NOT NULL CHECK (julianday(recorded_at) IS NOT NULL)
);
CREATE TRIGGER compute_reservation_drains_no_replace BEFORE INSERT ON compute_reservation_drains
WHEN EXISTS (SELECT 1 FROM compute_reservation_drains d WHERE d.claim_token=NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'physical drain receipts are immutable'); END;
CREATE TRIGGER compute_reservation_drains_immutable BEFORE UPDATE ON compute_reservation_drains
BEGIN SELECT RAISE(ABORT, 'physical drain receipts are immutable'); END;
CREATE TRIGGER compute_reservation_drains_retained BEFORE DELETE ON compute_reservation_drains
BEGIN SELECT RAISE(ABORT, 'physical drain receipts must be retained'); END;
CREATE TABLE compute_orphan_result_receipts (
  claim_token TEXT PRIMARY KEY REFERENCES compute_reservation_drains(claim_token) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) CHECK (environment_id <> 'local'),
  agent_id TEXT NOT NULL CHECK (length(agent_id) BETWEEN 1 AND 255),
  agent_incarnation TEXT NOT NULL CHECK (length(agent_incarnation) BETWEEN 1 AND 255),
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*'),
  result_digest TEXT NOT NULL CHECK (length(result_digest) = 64 AND result_digest NOT GLOB '*[^0-9a-f]*'),
  received_at TEXT NOT NULL CHECK (julianday(received_at) IS NOT NULL)
);
CREATE TRIGGER compute_orphan_result_receipts_authority BEFORE INSERT ON compute_orphan_result_receipts
WHEN NOT EXISTS (
  SELECT 1 FROM compute_environment_reservations r
  JOIN compute_reservation_drains d ON d.claim_token=r.claim_token
  JOIN review_runs run ON run.id=r.claim_token AND run.job_id=r.job_id
  JOIN review_jobs j ON j.id=r.job_id
  WHERE r.claim_token=NEW.claim_token AND r.job_id=NEW.job_id AND r.environment_id=NEW.environment_id
    AND r.agent_id=NEW.agent_id AND r.agent_incarnation=NEW.agent_incarnation AND r.descriptor_digest=NEW.descriptor_digest
    AND d.environment_id=r.environment_id AND d.agent_id=r.agent_id AND d.agent_incarnation=r.agent_incarnation
    AND d.descriptor_digest=r.descriptor_digest AND d.evidence IN ('authenticated_drain','supervisor_drained')
    AND r.state='RELEASED' AND r.accepted_at IS NULL
    AND (r.started_at IS NOT NULL OR d.evidence='supervisor_drained')
    AND run.state IN ('CANCELLED','FAILED','COMPLETED') AND run.finished_at IS NOT NULL
    AND NOT (j.state='RUNNING' AND j.claim_token IS r.claim_token)
    AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=r.claim_token)
) OR EXISTS (SELECT 1 FROM compute_orphan_result_receipts o WHERE o.claim_token=NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'orphan result requires exact terminated and physically drained attempt'); END;
CREATE TRIGGER compute_orphan_result_receipts_immutable BEFORE UPDATE ON compute_orphan_result_receipts
BEGIN SELECT RAISE(ABORT, 'orphan result receipts are immutable'); END;
CREATE TRIGGER compute_orphan_result_receipts_retained BEFORE DELETE ON compute_orphan_result_receipts
BEGIN SELECT RAISE(ABORT, 'orphan result receipts must be retained'); END;
`,
  },
  {
    version: 110,
    sql: `
-- Historical REAPING grants have no recorded operator provenance.
ALTER TABLE controller_worktree_custody_v1 ADD COLUMN operator_release_quarantine_name TEXT
  CHECK (operator_release_quarantine_name IS NULL OR
    (state = 'REAPING' AND operator_release_quarantine_name IS quarantine_name));
`,
  },
  {
    version: 111,
    sql: `
CREATE TABLE webhook_mutation_attempts (
  repository_id TEXT PRIMARY KEY NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  token TEXT NOT NULL UNIQUE,
  repository_scope TEXT NOT NULL,
  destination_digest TEXT NOT NULL CHECK (length(destination_digest) = 64),
  previous_hook_id INTEGER,
  previous_hook_url TEXT,
  -- NULL is POST; an exact untracked hook ID is an adoption PATCH.
  target_hook_id INTEGER CHECK (target_hook_id IS NULL OR
    (typeof(target_hook_id) = 'integer' AND target_hook_id BETWEEN 1 AND 9007199254740991
      AND target_hook_id IS NOT previous_hook_id))
);
`,
  },
  {
    version: 112,
    sql: `
CREATE TABLE remote_prestart_admission_receipts (
  claim_token TEXT PRIMARY KEY REFERENCES compute_environment_reservations(claim_token) ON DELETE RESTRICT,
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
  recorded_at TEXT NOT NULL CHECK (julianday(recorded_at) IS NOT NULL)
);
CREATE TRIGGER remote_prestart_admission_receipts_no_replace BEFORE INSERT ON remote_prestart_admission_receipts
WHEN EXISTS (SELECT 1 FROM remote_prestart_admission_receipts receipt WHERE receipt.claim_token=NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'prestart admission receipt is immutable'); END;
CREATE TRIGGER remote_prestart_admission_receipts_no_update BEFORE UPDATE ON remote_prestart_admission_receipts
BEGIN SELECT RAISE(ABORT, 'prestart admission receipt is immutable'); END;
CREATE TRIGGER remote_prestart_admission_receipts_no_delete BEFORE DELETE ON remote_prestart_admission_receipts
BEGIN SELECT RAISE(ABORT, 'prestart admission receipt is immutable'); END;
`,
  },
  {
    version: 113,
    sql: `
CREATE TABLE remote_attempt_first_failures (
  run_id TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  stage TEXT NOT NULL CHECK (stage IN ('unknown','inventory','bundle','source_ack','start_ack','running')),
  reason TEXT NOT NULL CHECK (reason IN (
    'coordinator_stop','attempt_deadline','reconnect_grace_expired','attempt_signal_aborted',
    'remote_not_started','remote_no_result','heartbeat_lease_expired','heartbeat_revoked',
    'descriptor_failed','descriptor_fence_lost','assignment_unavailable','assignment_incompatible','claim_lost',
    'source_native_drain_unresolved','source_response_timeout','dispatch_failed','attachment_removed',
    'operator_probe','attachment_liveness_timeout','attachment_setup_failed','journal_reconcile_failed',
    'host_key_rejected','agent_incompatible','custody_release_failed','authorization_write_failed',
    'attachment_eof','attachment_write_failed','attachment_protocol_failed','attachment_disconnected',
    'manager_detach','other_failure'
  )),
  recorded_at TEXT NOT NULL CHECK (julianday(recorded_at) IS NOT NULL)
);
CREATE TRIGGER remote_attempt_first_failures_no_replace BEFORE INSERT ON remote_attempt_first_failures
WHEN EXISTS (SELECT 1 FROM remote_attempt_first_failures WHERE run_id=NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'first failure is immutable'); END;
CREATE TRIGGER remote_attempt_first_failures_no_update BEFORE UPDATE ON remote_attempt_first_failures
BEGIN SELECT RAISE(ABORT, 'first failure is immutable'); END;
CREATE TRIGGER remote_attempt_first_failures_no_delete BEFORE DELETE ON remote_attempt_first_failures
BEGIN SELECT RAISE(ABORT, 'first failure is immutable'); END;
`,
  },
  {
    version: 114,
    sql: `
ALTER TABLE repositories ADD COLUMN managed INTEGER NOT NULL DEFAULT 1 CHECK (managed IN (0, 1));
ALTER TABLE repositories ADD COLUMN management_revision INTEGER NOT NULL DEFAULT 0 CHECK (management_revision >= 0);
CREATE TABLE assignment_mutation_generations (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  generation INTEGER NOT NULL CHECK (generation > 0),
  PRIMARY KEY (repository_id, pull_request_number)
);
DROP TRIGGER review_checkout_policy_notices_v1_monotonic;
CREATE TRIGGER review_checkout_policy_notices_v1_monotonic BEFORE UPDATE ON review_checkout_policy_notices_v1
WHEN NOT (
  (NEW.authorizing_block_receipt_id IS NOT OLD.authorizing_block_receipt_id AND OLD.state IN ('PENDING','DEFERRED','RESERVED') AND NEW.state = 'PENDING')
  OR (NEW.authorizing_block_receipt_id IS OLD.authorizing_block_receipt_id AND (
    (OLD.state IN ('PENDING','DEFERRED') AND NEW.state IN ('RESERVED','STOPPED'))
    OR (OLD.state = 'RESERVED' AND NEW.state = 'PENDING' AND OLD.post_fenced_at IS NULL
      AND NEW.claim_token IS NULL AND NEW.lease_expires_at IS NULL AND NEW.retry_count = OLD.retry_count
      AND EXISTS (SELECT 1 FROM repositories WHERE id = OLD.repository_id AND managed = 0))
    OR (OLD.state = 'RESERVED' AND NEW.state IN ('DEFERRED','POST_FENCED','CONFIRMED') AND julianday(OLD.lease_expires_at) > julianday('now'))
    OR (OLD.state = 'RESERVED' AND NEW.state = 'STOPPED')
    OR (OLD.state = 'RESERVED' AND NEW.state = 'RESERVED' AND julianday(OLD.lease_expires_at) <= julianday('now') AND NEW.claim_token <> OLD.claim_token)
    OR (OLD.state = 'POST_FENCED' AND NEW.state IN ('AMBIGUOUS','CONFIRMED') AND julianday(OLD.lease_expires_at) > julianday('now'))
    OR (OLD.state = 'POST_FENCED' AND NEW.state = 'RECONCILING' AND julianday(OLD.lease_expires_at) <= julianday('now') AND NEW.claim_token <> OLD.claim_token)
    OR (OLD.state = 'AMBIGUOUS' AND NEW.state = 'RECONCILING')
    OR (OLD.state = 'RECONCILING' AND NEW.state IN ('AMBIGUOUS','CONFIRMED','ABSENT') AND julianday(OLD.lease_expires_at) > julianday('now'))
    OR (OLD.state = 'RECONCILING' AND NEW.state = 'RECONCILING' AND julianday(OLD.lease_expires_at) <= julianday('now') AND NEW.claim_token <> OLD.claim_token)
  ))
) OR (NEW.state = 'CONFIRMED' AND (
  (OLD.state = 'RESERVED' AND NEW.confirmation_provenance <> 'remote_recovered')
  OR (OLD.state = 'RECONCILING' AND NEW.confirmation_provenance <> 'remote_recovered')))
  OR (OLD.post_fenced_at IS NULL AND NEW.post_fenced_at IS NOT NULL AND NOT (OLD.state = 'RESERVED' AND NEW.state = 'POST_FENCED'))
  OR (NEW.first_absence_token IS NOT OLD.first_absence_token AND NOT (OLD.state = 'RECONCILING' AND NEW.state = 'AMBIGUOUS'
    AND OLD.first_absence_token IS NULL AND NEW.first_absence_token = OLD.claim_token))
  OR (NEW.state = 'ABSENT' AND (OLD.first_absence_token IS NULL OR OLD.first_absence_token = OLD.claim_token))
  OR (NEW.retry_count <> OLD.retry_count AND NOT (OLD.state = 'RESERVED' AND NEW.state IN ('RESERVED','DEFERRED','STOPPED')))
  OR (NEW.state = 'DEFERRED' AND NEW.retry_count <> OLD.retry_count + 1)
  OR (NEW.state = 'RESERVED' AND (julianday(NEW.lease_expires_at) <= julianday('now') OR NEW.retry_count >= NEW.retry_limit
    OR (OLD.state = 'DEFERRED' AND julianday(OLD.retry_not_before) > julianday('now'))
    OR (OLD.state = 'RESERVED' AND NEW.retry_count <> OLD.retry_count + 1)))
  OR (NEW.state = 'POST_FENCED' AND (NEW.claim_token IS NOT OLD.claim_token OR NEW.lease_expires_at IS NOT OLD.lease_expires_at))
  OR (NEW.state = 'RECONCILING' AND (julianday(NEW.lease_expires_at) <= julianday('now')
    OR NEW.claim_token IS NEW.first_absence_token))
BEGIN SELECT RAISE(ABORT, 'checkout notice delivery is irreversible'); END;
`,
  },
  {
    version: 115,
    sql: `
-- Legacy observed_at is persistence time, not evidence of when the read began.
-- Leave the display timestamp NULL until an actual CI read supplies it.
ALTER TABLE ci_snapshots ADD COLUMN display_ci_observed_at TEXT;
ALTER TABLE ci_snapshots ADD COLUMN display_ci_lifetime_ms INTEGER CHECK (display_ci_lifetime_ms > 0);
-- Display-only current-head reads. Generation fences both overlapping reads and
-- intervening CI/request mutations, including a return to an earlier head.
-- Mutations fence in-flight reads but cannot replace a confirmed current GET.
CREATE TABLE dashboard_current_heads (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  generation INTEGER NOT NULL DEFAULT 0,
  committed_generation INTEGER NOT NULL DEFAULT 0,
  captured_generation INTEGER NOT NULL DEFAULT 0,
  settled_generation INTEGER NOT NULL DEFAULT 0,
  deferred_read_order INTEGER NOT NULL DEFAULT 0,
  conflict_revocation TEXT,
  head_sha TEXT,
  confirmed_at TEXT,
  confirmation_id TEXT,
  fence_nonce TEXT,
  PRIMARY KEY (repository_id, pull_request_number)
);
CREATE TRIGGER dashboard_head_ci_insert AFTER INSERT ON ci_snapshots BEGIN
  UPDATE dashboard_current_heads SET
    committed_generation = CASE WHEN committed_generation = generation AND confirmed_at IS NOT NULL AND lower(head_sha) = lower(NEW.head_sha)
      THEN generation + 1 ELSE committed_generation END,
    generation = generation + 1
  WHERE repository_id = NEW.repository_id AND pull_request_number = NEW.pull_request_number;
END;
CREATE TRIGGER dashboard_head_ci_update AFTER UPDATE ON ci_snapshots BEGIN
  UPDATE dashboard_current_heads SET
    committed_generation = CASE WHEN committed_generation = generation AND confirmed_at IS NOT NULL
      AND OLD.repository_id = NEW.repository_id AND OLD.pull_request_number = NEW.pull_request_number
      AND lower(OLD.head_sha) = lower(NEW.head_sha) AND lower(head_sha) = lower(NEW.head_sha)
      THEN generation + 1 ELSE committed_generation END,
    generation = generation + 1
  WHERE (repository_id = OLD.repository_id AND pull_request_number = OLD.pull_request_number)
     OR (repository_id = NEW.repository_id AND pull_request_number = NEW.pull_request_number);
END;
CREATE TRIGGER dashboard_head_ci_delete AFTER DELETE ON ci_snapshots BEGIN
  UPDATE dashboard_current_heads SET generation = generation + 1
  WHERE repository_id = OLD.repository_id AND pull_request_number = OLD.pull_request_number;
END;
CREATE TRIGGER dashboard_head_request_insert AFTER INSERT ON review_requests BEGIN
  UPDATE dashboard_current_heads SET
    committed_generation = CASE WHEN committed_generation = generation AND confirmed_at IS NOT NULL AND lower(head_sha) = lower(NEW.head_sha)
      THEN generation + 1 ELSE committed_generation END,
    generation = generation + 1
  WHERE repository_id = NEW.repository_id AND pull_request_number = NEW.pull_request_number;
END;
CREATE TRIGGER dashboard_head_request_update AFTER UPDATE ON review_requests BEGIN
  UPDATE dashboard_current_heads SET
    committed_generation = CASE WHEN committed_generation = generation AND confirmed_at IS NOT NULL
      AND OLD.repository_id = NEW.repository_id AND OLD.pull_request_number = NEW.pull_request_number
      AND lower(OLD.head_sha) = lower(NEW.head_sha) AND lower(head_sha) = lower(NEW.head_sha)
      THEN generation + 1 ELSE committed_generation END,
    generation = generation + 1
  WHERE (repository_id = OLD.repository_id AND pull_request_number = OLD.pull_request_number)
     OR (repository_id = NEW.repository_id AND pull_request_number = NEW.pull_request_number);
END;
CREATE TRIGGER dashboard_head_request_delete AFTER DELETE ON review_requests BEGIN
  UPDATE dashboard_current_heads SET generation = generation + 1
  WHERE repository_id = OLD.repository_id AND pull_request_number = OLD.pull_request_number;
END;
`,
  },
  {
    version: 116,
    sql: `
CREATE TABLE environment_requeue_operations (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id),
  environment_revision INTEGER NOT NULL,
  targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
  created_at TEXT NOT NULL
);
CREATE TABLE environment_requeue_items (
  operation_id TEXT NOT NULL REFERENCES environment_requeue_operations(id),
  job_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  pull_request_number INTEGER NOT NULL CHECK (typeof(pull_request_number) = 'integer' AND pull_request_number > 0),
  claim_token TEXT,
  state TEXT NOT NULL CHECK (state IN ('checking','requeued','excluded')),
  reason TEXT,
  evidence_json TEXT CHECK (evidence_json IS NULL OR json_valid(evidence_json)),
  PRIMARY KEY (operation_id, job_id, attempt)
);
CREATE TABLE environment_requeue_remote_results (
  claim_token TEXT PRIMARY KEY REFERENCES compute_environment_reservations(claim_token),
  result_digest TEXT NOT NULL CHECK (length(result_digest)=64 AND result_digest NOT GLOB '*[^0-9a-f]*'),
  observed_at TEXT NOT NULL
);
CREATE UNIQUE INDEX environment_requeue_pending_attempt ON environment_requeue_items(claim_token)
  WHERE state = 'checking';
CREATE INDEX environment_requeue_pending_job ON environment_requeue_items(job_id) WHERE state = 'checking';
CREATE TRIGGER environment_requeue_no_unproven_queue BEFORE UPDATE OF state, claim_token ON review_jobs
WHEN NEW.state = 'QUEUED' AND EXISTS (
  SELECT 1 FROM environment_requeue_items i WHERE i.job_id=OLD.id AND i.state='checking'
)
BEGIN SELECT RAISE(ABORT, 'environment requeue attempt is awaiting termination proof'); END;
CREATE TABLE local_command_attempts_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('OPEN','CLOSED'))
);
CREATE TABLE local_command_executions_v1 (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  claim_token TEXT NOT NULL REFERENCES local_command_attempts_v1(claim_token) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('OPEN','DRAINED','NOT_STARTED'))
);
CREATE INDEX local_command_executions_v1_attempt ON local_command_executions_v1(claim_token,state);
CREATE TABLE local_result_handoffs_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  state TEXT NOT NULL CHECK (state IN ('OPEN','RESULT','CLOSED_NO_RESULT','CLOSED_UNKNOWN'))
);
-- A resident's terminal unknown disposition fences later results; physical drain alone is not that disposition.
CREATE TABLE remote_unknown_result_receipts_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES compute_environment_reservations(claim_token) ON DELETE RESTRICT,
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) CHECK (environment_id <> 'local'),
  agent_id TEXT NOT NULL,
  agent_incarnation TEXT NOT NULL,
  descriptor_digest TEXT NOT NULL
);
CREATE TRIGGER remote_unknown_result_receipts_authority BEFORE INSERT ON remote_unknown_result_receipts_v1
WHEN NOT EXISTS (SELECT 1 FROM compute_environment_reservations r
  JOIN compute_reservation_drains d ON d.claim_token=r.claim_token
  WHERE r.claim_token=NEW.claim_token AND r.environment_id=NEW.environment_id AND r.agent_id=NEW.agent_id
    AND r.agent_incarnation=NEW.agent_incarnation AND r.descriptor_digest=NEW.descriptor_digest
    AND d.environment_id=NEW.environment_id AND d.agent_id=NEW.agent_id
    AND d.agent_incarnation=NEW.agent_incarnation AND d.descriptor_digest=NEW.descriptor_digest
    AND d.evidence='supervisor_drained')
  OR EXISTS (SELECT 1 FROM remote_unknown_result_receipts_v1 WHERE claim_token=NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'unknown result receipt requires exact supervisor drain'); END;
CREATE TRIGGER remote_unknown_result_receipts_no_update BEFORE UPDATE ON remote_unknown_result_receipts_v1
BEGIN SELECT RAISE(ABORT, 'unknown result receipt is immutable'); END;
CREATE TRIGGER remote_unknown_result_receipts_no_delete BEFORE DELETE ON remote_unknown_result_receipts_v1
BEGIN SELECT RAISE(ABORT, 'unknown result receipt is durable'); END;
CREATE TABLE local_unknown_result_holds_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT,
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL
);
CREATE INDEX local_unknown_result_head ON local_unknown_result_holds_v1(repository_id,pull_request_number,head_sha);
CREATE TRIGGER local_unknown_result_no_replace BEFORE INSERT ON local_unknown_result_holds_v1
WHEN EXISTS (SELECT 1 FROM local_unknown_result_holds_v1 h WHERE h.claim_token=NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'unknown result hold is immutable'); END;
CREATE TRIGGER local_unknown_result_no_delete BEFORE DELETE ON local_unknown_result_holds_v1
BEGIN SELECT RAISE(ABORT, 'unknown result hold is durable'); END;
CREATE TRIGGER local_unknown_result_no_update BEFORE UPDATE ON local_unknown_result_holds_v1
BEGIN SELECT RAISE(ABORT, 'unknown result hold is immutable'); END;
CREATE TABLE local_unknown_result_acknowledgements_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES local_unknown_result_holds_v1(claim_token) ON DELETE RESTRICT,
  acknowledged_at TEXT NOT NULL
);
CREATE TRIGGER local_unknown_ack_no_replace BEFORE INSERT ON local_unknown_result_acknowledgements_v1
WHEN EXISTS (SELECT 1 FROM local_unknown_result_acknowledgements_v1 WHERE claim_token=NEW.claim_token)
BEGIN SELECT RAISE(ABORT, 'unknown result acknowledgement is immutable'); END;
CREATE TRIGGER local_unknown_ack_no_update BEFORE UPDATE ON local_unknown_result_acknowledgements_v1
BEGIN SELECT RAISE(ABORT, 'unknown result acknowledgement is immutable'); END;
CREATE TRIGGER local_unknown_ack_no_delete BEFORE DELETE ON local_unknown_result_acknowledgements_v1
BEGIN SELECT RAISE(ABORT, 'unknown result acknowledgement is durable'); END;
CREATE VIEW active_local_unknown_result_holds_v1 AS
SELECT h.* FROM local_unknown_result_holds_v1 h WHERE NOT EXISTS (
  SELECT 1 FROM local_unknown_result_acknowledgements_v1 a WHERE a.claim_token=h.claim_token
);
CREATE TRIGGER local_unknown_result_no_insert BEFORE INSERT ON review_jobs
WHEN NEW.state IN ('QUEUED','RUNNING') AND EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h
  WHERE h.repository_id=NEW.repository_id AND h.pull_request_number=NEW.pull_request_number AND lower(h.head_sha)=lower(NEW.head_sha))
BEGIN SELECT RAISE(ABORT, 'unknown result prevents same-head replay'); END;
CREATE TRIGGER local_unknown_result_no_requeue BEFORE UPDATE OF state, repository_id, pull_request_number, head_sha ON review_jobs
WHEN NEW.state IN ('QUEUED','RUNNING') AND EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h
  WHERE h.repository_id=NEW.repository_id AND h.pull_request_number=NEW.pull_request_number AND lower(h.head_sha)=lower(NEW.head_sha))
BEGIN SELECT RAISE(ABORT, 'unknown result prevents same-head replay'); END;
CREATE TRIGGER local_result_handoffs_no_delete BEFORE DELETE ON local_result_handoffs_v1
BEGIN SELECT RAISE(ABORT, 'local result handoff is durable'); END;
CREATE TRIGGER local_result_handoffs_transition BEFORE UPDATE ON local_result_handoffs_v1
WHEN OLD.state<>'OPEN' OR NEW.state NOT IN ('RESULT','CLOSED_NO_RESULT','CLOSED_UNKNOWN') OR NEW.claim_token<>OLD.claim_token OR NEW.job_id<>OLD.job_id OR NEW.attempt<>OLD.attempt
BEGIN SELECT RAISE(ABORT, 'invalid local result handoff transition'); END;
`,
  },
  {
    version: 117,
    sql: `ALTER TABLE compute_environment_observations ADD COLUMN coordinator_block INTEGER NOT NULL DEFAULT 0 CHECK (coordinator_block IN (0,1));`,
  },
  {
    version: 118,
    sql: `
ALTER TABLE compute_environment_observations ADD COLUMN peer_contact_at TEXT;
ALTER TABLE compute_environment_observations ADD COLUMN peer_target TEXT;
`,
  },
  {
    version: 119,
    sql: `
ALTER TABLE compute_environment_probe_requests ADD COLUMN outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded','failed'));
`,
  },
  {
    // Direct source preparation is its own failure stage.
    version: 120,
    sql: `
CREATE TABLE remote_attempt_first_failures_v120 (
  run_id TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  stage TEXT NOT NULL CHECK (stage IN ('unknown','inventory','bundle','source_ack','direct_prepare','start_ack','running')),
  reason TEXT NOT NULL CHECK (reason IN (
    'coordinator_stop','attempt_deadline','reconnect_grace_expired','attempt_signal_aborted',
    'remote_not_started','remote_no_result','heartbeat_lease_expired','heartbeat_revoked',
    'descriptor_failed','descriptor_fence_lost','assignment_unavailable','assignment_incompatible','claim_lost',
    'source_unreadable','source_changed','source_failed',
    'source_native_drain_unresolved','source_response_timeout','dispatch_failed','attachment_removed',
    'operator_probe','attachment_liveness_timeout','attachment_setup_failed','journal_reconcile_failed',
    'host_key_rejected','agent_incompatible','custody_release_failed','authorization_write_failed',
    'attachment_eof','attachment_write_failed','attachment_protocol_failed','attachment_disconnected',
    'manager_detach','other_failure'
  )),
  recorded_at TEXT NOT NULL CHECK (julianday(recorded_at) IS NOT NULL)
);
INSERT INTO remote_attempt_first_failures_v120 SELECT run_id,stage,reason,recorded_at FROM remote_attempt_first_failures;
DROP TABLE remote_attempt_first_failures;
ALTER TABLE remote_attempt_first_failures_v120 RENAME TO remote_attempt_first_failures;
CREATE TRIGGER remote_attempt_first_failures_no_replace BEFORE INSERT ON remote_attempt_first_failures
WHEN EXISTS (SELECT 1 FROM remote_attempt_first_failures WHERE run_id=NEW.run_id)
BEGIN SELECT RAISE(ABORT, 'first failure is immutable'); END;
CREATE TRIGGER remote_attempt_first_failures_no_update BEFORE UPDATE ON remote_attempt_first_failures
BEGIN SELECT RAISE(ABORT, 'first failure is immutable'); END;
CREATE TRIGGER remote_attempt_first_failures_no_delete BEFORE DELETE ON remote_attempt_first_failures
BEGIN SELECT RAISE(ABORT, 'first failure is immutable'); END;
`,
  },
  {
    // Display-only evidence that one exact Local attempt handed its sandboxed
    // checkout to the GJC runner. Local attempts already running when this
    // migrates never wrote that checkpoint: they are recorded as explicitly
    // unknown, never as admitted and never as still preparing.
    version: 121,
    sql: `
CREATE TABLE local_execution_admissions_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  admitted_at TEXT NOT NULL CHECK (julianday(admitted_at) IS NOT NULL)
);
CREATE TRIGGER local_execution_admissions_v1_no_update BEFORE UPDATE ON local_execution_admissions_v1
BEGIN SELECT RAISE(ABORT, 'local execution admission is immutable'); END;
CREATE TABLE local_execution_admission_unknown_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (attempt > 0)
);
INSERT INTO local_execution_admission_unknown_v1 (claim_token, job_id, attempt)
  SELECT id, job_id, attempt FROM review_runs WHERE state = 'RUNNING' AND environment_id = 'local';
CREATE TRIGGER local_execution_admission_unknown_v1_no_insert BEFORE INSERT ON local_execution_admission_unknown_v1
BEGIN SELECT RAISE(ABORT, 'unknown local execution admission is migration-only'); END;
CREATE TRIGGER local_execution_admission_unknown_v1_no_update BEFORE UPDATE ON local_execution_admission_unknown_v1
BEGIN SELECT RAISE(ABORT, 'unknown local execution admission is immutable'); END;
`,
  },
  {
    // Persisted evaluator proof. Legacy rows stay readable with NULL proof and
    // cannot authorize new strict work until a fresh evaluator row exists.
    version: 122,
    sql: `
ALTER TABLE ci_snapshots ADD COLUMN ci_evaluator_version INTEGER CHECK (ci_evaluator_version IS NULL OR ci_evaluator_version = 1);
ALTER TABLE ci_snapshots ADD COLUMN rollup_state TEXT CHECK (rollup_state IS NULL OR rollup_state IN ('SUCCESS','FAILURE','ERROR','PENDING','EXPECTED'));
ALTER TABLE ci_snapshots ADD COLUMN ci_policy_result TEXT CHECK (ci_policy_result IS NULL OR ci_policy_result IN ('SATISFIED','NO_EVIDENCE','MISSING','DUPLICATE','UNSATISFIED'));
ALTER TABLE ci_snapshots ADD COLUMN ci_activity TEXT CHECK (ci_activity IS NULL OR ci_activity IN ('queued','pending','in_progress'));
`,
  },
  {
    // Durable CI admission generation and revision separate a pure true -> false
    // relaxation from identity rotation, and let a coalesced wakeup promptly
    // re-evaluate waiting requests without an out-of-transaction network read.
    version: 123,
    sql: `
ALTER TABLE repositories ADD COLUMN ci_policy_revision INTEGER NOT NULL DEFAULT 0 CHECK (ci_policy_revision >= 0);
ALTER TABLE repositories ADD COLUMN ci_enforcement_generation INTEGER NOT NULL DEFAULT 0 CHECK (ci_enforcement_generation >= 0);
CREATE TABLE repository_policy_wakeups_v1 (
  repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  ci_policy_revision INTEGER NOT NULL CHECK (ci_policy_revision > 0),
  saved_at TEXT NOT NULL CHECK (julianday(saved_at) IS NOT NULL),
  after_pr INTEGER NOT NULL DEFAULT 0 CHECK (after_pr >= 0),
  high_water_pr INTEGER NOT NULL DEFAULT 0 CHECK (high_water_pr >= 0),
  next_due_at TEXT NOT NULL CHECK (julianday(next_due_at) IS NOT NULL),
  last_served_at TEXT CHECK (last_served_at IS NULL OR julianday(last_served_at) IS NOT NULL),
  CHECK (after_pr <= high_water_pr)
);
CREATE INDEX repository_policy_wakeups_v1_due
  ON repository_policy_wakeups_v1(next_due_at, last_served_at, repository_id);
CREATE TABLE repository_policy_wakeup_retries_v1 (
  repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  ci_policy_revision INTEGER NOT NULL CHECK (ci_policy_revision > 0),
  pull_request_number INTEGER NOT NULL CHECK (pull_request_number > 0),
  head_sha TEXT NOT NULL,
  request_epoch TEXT,
  next_due_at TEXT NOT NULL CHECK (julianday(next_due_at) IS NOT NULL),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
  last_error_code TEXT,
  PRIMARY KEY (repository_id, ci_policy_revision, pull_request_number)
);
CREATE INDEX repository_policy_wakeup_retries_v1_due
  ON repository_policy_wakeup_retries_v1(repository_id, ci_policy_revision, next_due_at, pull_request_number);
`,
  },
  {
    // A controller extension is a one-time decision for one exact admitted
    // execution. The soft deadline is fixed once per claim, and the grant is
    // always the original soft deadline plus 30 minutes, never response time.
    version: 124,
    sql: `
CREATE TABLE review_execution_clocks_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (typeof(attempt) = 'integer' AND attempt > 0),
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) ON DELETE RESTRICT,
  descriptor_digest TEXT NOT NULL CHECK (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*'),
  agent_incarnation TEXT NOT NULL CHECK (length(CAST(agent_incarnation AS BLOB)) BETWEEN 1 AND 256),
  started_at_ms INTEGER CHECK (started_at_ms IS NULL OR (typeof(started_at_ms) = 'integer' AND started_at_ms >= 0)),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms BETWEEN 1 AND 86400000)),
  deadline_ms INTEGER NOT NULL CHECK (typeof(deadline_ms) = 'integer' AND deadline_ms >= 0),
  CHECK ((started_at_ms IS NULL AND duration_ms IS NULL)
    OR (started_at_ms IS NOT NULL AND duration_ms IS NOT NULL AND deadline_ms = started_at_ms + duration_ms))
);
CREATE TRIGGER review_execution_clocks_v1_no_update BEFORE UPDATE ON review_execution_clocks_v1
BEGIN SELECT RAISE(ABORT, 'review execution clock is immutable'); END;
CREATE TRIGGER review_execution_clocks_v1_no_delete BEFORE DELETE ON review_execution_clocks_v1
BEGIN SELECT RAISE(ABORT, 'review execution clock is immutable'); END;

CREATE TABLE review_execution_extension_decisions_v1 (
  claim_token TEXT PRIMARY KEY REFERENCES review_runs(id) ON DELETE RESTRICT,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE RESTRICT,
  attempt INTEGER NOT NULL CHECK (typeof(attempt) = 'integer' AND attempt > 0),
  environment_id TEXT NOT NULL REFERENCES compute_environments(id) ON DELETE RESTRICT,
  descriptor_digest TEXT CHECK (descriptor_digest IS NULL OR (length(descriptor_digest) = 64 AND descriptor_digest NOT GLOB '*[^0-9a-f]*')),
  agent_incarnation TEXT CHECK (agent_incarnation IS NULL OR length(CAST(agent_incarnation AS BLOB)) BETWEEN 1 AND 256),
  outcome TEXT NOT NULL CHECK (outcome IN ('granted','rejected')),
  reason TEXT NOT NULL CHECK (reason IN (${REVIEW_EXTENSION_DECISION_REASONS.map((reason) => `'${reason}'`).join(",")})),
  nonce TEXT CHECK (nonce IS NULL OR length(CAST(nonce AS BLOB)) BETWEEN 1 AND 128),
  grant_id TEXT CHECK (grant_id IS NULL OR length(CAST(grant_id AS BLOB)) BETWEEN 1 AND 128),
  producer_seq INTEGER CHECK (producer_seq IS NULL OR (typeof(producer_seq) = 'integer' AND producer_seq BETWEEN 0 AND 9007199254740991)),
  milestone_seq INTEGER CHECK (milestone_seq IS NULL OR (typeof(milestone_seq) = 'integer' AND milestone_seq BETWEEN 0 AND 9007199254740991)),
  extension_ms INTEGER CHECK (extension_ms IS NULL OR (typeof(extension_ms) = 'integer' AND extension_ms = ${REVIEW_EXECUTION_EXTENSION_MS})),
  decided_at_ms INTEGER NOT NULL CHECK (typeof(decided_at_ms) = 'integer' AND decided_at_ms >= 0),
  base_deadline_ms INTEGER CHECK (base_deadline_ms IS NULL OR (typeof(base_deadline_ms) = 'integer' AND base_deadline_ms >= 0)),
  extended_deadline_ms INTEGER CHECK (extended_deadline_ms IS NULL OR (typeof(extended_deadline_ms) = 'integer' AND extended_deadline_ms >= 0)),
  CHECK ((outcome = 'granted'
      AND reason = 'qualifying_progress'
      AND descriptor_digest IS NOT NULL AND agent_incarnation IS NOT NULL
      AND nonce IS NOT NULL AND grant_id IS NOT NULL
      AND producer_seq IS NOT NULL AND milestone_seq IS NOT NULL
      AND extension_ms = ${REVIEW_EXECUTION_EXTENSION_MS}
      AND base_deadline_ms IS NOT NULL
      AND extended_deadline_ms = base_deadline_ms + extension_ms
      AND decided_at_ms >= base_deadline_ms
      AND decided_at_ms <= base_deadline_ms + ${REVIEW_EXECUTION_DECISION_WINDOW_MS})
    OR (outcome = 'rejected'
      AND reason <> 'qualifying_progress'
      AND grant_id IS NULL AND producer_seq IS NULL AND milestone_seq IS NULL
      AND extension_ms IS NULL AND extended_deadline_ms IS NULL))
);
CREATE UNIQUE INDEX review_execution_extension_decisions_grant_id
  ON review_execution_extension_decisions_v1(grant_id) WHERE outcome = 'granted';
CREATE TRIGGER review_execution_extension_decisions_v1_no_update BEFORE UPDATE ON review_execution_extension_decisions_v1
BEGIN SELECT RAISE(ABORT, 'review extension decision is immutable'); END;
CREATE TRIGGER review_execution_extension_decisions_v1_no_delete BEFORE DELETE ON review_execution_extension_decisions_v1
BEGIN SELECT RAISE(ABORT, 'review extension decision is immutable'); END;
`,
  },
];
/*
-- Content-addressed canonical snapshot bytes are independent of launch JSON
-- and checkout paths. The 64MiB bound covers the current 16MiB decoded file
-- Content-addressed canonical snapshot bytes are independent of launch JSON
-- and checkout paths. The 64MiB bound covers the current 16MiB decoded file
*/
