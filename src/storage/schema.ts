export const SCHEMA_VERSION = 11;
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
  verdict TEXT CHECK (verdict IN ('OWNER_CONFIRMATION_REQUIRED', 'REQUEST_CHANGES', 'MERGE_READY')),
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
INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, started_at, finished_at, error, heartbeat_at, lease_expires_at)
  SELECT id, repository_id, pull_request_number, head_sha, '', 'legacy', state, requested_at, started_at, finished_at, error, heartbeat_at, lease_expires_at
  FROM review_jobs_v4;
ALTER TABLE review_runs RENAME TO review_runs_v4;
CREATE TABLE review_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES review_jobs(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  state TEXT NOT NULL CHECK (state IN ('RUNNING', 'COMPLETED', 'FAILED')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  verdict TEXT CHECK (verdict IN ('OWNER_CONFIRMATION_REQUIRED', 'REQUEST_CHANGES', 'MERGE_READY')),
  detail_json TEXT,
  error TEXT,
  UNIQUE(job_id, attempt)
);
INSERT INTO review_runs (id, job_id, attempt, state, started_at, finished_at, verdict, detail_json, error)
  SELECT id, job_id, attempt, state, started_at, finished_at, verdict, detail_json, error FROM review_runs_v4;
DROP TABLE review_runs_v4;
DROP TABLE review_jobs_v4;
CREATE INDEX review_jobs_claimable ON review_jobs(state, requested_at);
`,
  },
  {
    version: 6,
    sql: `
ALTER TABLE repositories ADD COLUMN merge_mode TEXT NOT NULL DEFAULT 'auto' CHECK (merge_mode IN ('auto', 'review_only'));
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
];
