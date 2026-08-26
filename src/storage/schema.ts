export const SCHEMA_VERSION = 44;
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
];
