import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import {
  DIRECT_HOST_PREPARATIONS,
  DIRECT_REPOSITORY_PREPARATIONS,
  parseReviewAgentDrainReceipt,
  parseReviewAgentMessage,
  parseReviewAgentResult,
  parseReviewAttemptDescriptor,
  REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS,
  type ReviewAgentAttemptState,
  type ReviewAgentCancelUnknownIdentity,
  type ReviewAgentDrainReceipt,
  type ReviewAgentMessage,
  type ReviewAgentResult,
  type ReviewAttemptDescriptor,
  type ReviewExecutionClock,
  reviewAttemptDescriptorDigest,
} from "./review-agent-protocol.js";
import type { ReviewSourceFailure } from "./review-source-identity.js";

export const REVIEW_AGENT_MAX_SPOOL_BYTES = 64 * 1_048_576;
export const REVIEW_AGENT_RESULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const REVIEW_AGENT_EXTENSION_MS = 1_800_000;
export const REVIEW_AGENT_EXTENSION_DECISION_WINDOW_MS = 15_000;
export const REVIEW_AGENT_EXTENSION_MAX_REJECTIONS = 8;
export const REVIEW_AGENT_EXTENSION_REJECTION_REASONS = [
  "identity_conflict",
  "not_running",
  "terminal",
  "authorization_expired",
  "clock_missing",
  "decision_window_expired",
  "extension_already_applied",
  "extension_mismatch",
  "grant_id_conflict",
  "not_applied",
] as const;
export type ReviewAgentExtensionRejectionReason = (typeof REVIEW_AGENT_EXTENSION_REJECTION_REASONS)[number];

export interface ReviewAgentExtensionGrantInput {
  readonly version: 1;
  readonly type: "extension_grant";
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: number;
}
export interface ReviewAgentExtensionAckInput {
  readonly version: 1;
  readonly type: "extension_ack";
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: number;
}
export interface ReviewAgentExtensionReceipt {
  readonly grantId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly extensionMs: number;
  readonly softDeadlineMs: number;
  readonly extensionDeadlineMs: number;
  readonly grantedAtMs: number;
}
export interface ReviewAgentExtensionRejectionRecord {
  readonly attemptId: string;
  readonly seq: number;
  readonly reason: ReviewAgentExtensionRejectionReason;
  readonly nonce: string | null;
  readonly grantId: string | null;
  readonly recordedAtMs: number;
}
interface ReviewAgentExtensionGrantRow {
  attempt_id: string;
  descriptor_digest: string;
  agent_incarnation: string;
  nonce: string;
  producer_seq: number;
  milestone_seq: number;
  grant_id: string;
  extension_ms: typeof REVIEW_AGENT_EXTENSION_MS;
  soft_deadline_ms: number;
  extension_deadline_ms: number;
  granted_at_ms: number;
}
type ParsedExtensionBinding = {
  readonly version: 1;
  readonly type: "extension_grant" | "extension_ack";
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: number;
};
function extensionBindingText(value: unknown, maximum = 128): value is string {
  return (
    typeof value === "string" && Buffer.byteLength(value) <= maximum && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}
function parseExtensionBinding(value: unknown, expected: "extension_grant" | "extension_ack"): ParsedExtensionBinding {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Invalid extension message");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Invalid extension message");
  const record = value as Record<string, unknown>;
  const keys = [
    "version",
    "type",
    "attemptId",
    "descriptorDigest",
    "agentIncarnation",
    "nonce",
    "producerSeq",
    "milestoneSeq",
    "grantId",
    "extensionMs",
  ];
  if (Object.keys(record).length !== keys.length || keys.some((key) => !Object.hasOwn(record, key)))
    throw new TypeError("Missing or unknown extension field");
  if (record.version !== 1 || record.type !== expected) throw new TypeError("Invalid extension message type");
  if (
    !extensionBindingText(record.attemptId) ||
    !extensionBindingText(record.agentIncarnation) ||
    !extensionBindingText(record.nonce) ||
    !extensionBindingText(record.grantId)
  )
    throw new TypeError("Invalid extension identity");
  if (typeof record.descriptorDigest !== "string" || !/^[a-f0-9]{64}$/.test(record.descriptorDigest))
    throw new TypeError("Invalid extension descriptor digest");
  for (const value of [record.producerSeq, record.milestoneSeq, record.extensionMs]) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER)
      throw new TypeError("Invalid extension integer");
  }
  return record as unknown as ParsedExtensionBinding;
}
const applicationId = 0x50524147; // PRAG: never open a controller database as an agent journal.
const schemaVersion = 1;

export class OperatorRequeueAbort extends Error {}
export class ExecutionAuthorizationExpired extends Error {}

export class ReviewAgentJournalError extends Error {
  constructor(
    readonly code:
      | "identity_conflict"
      | "result_conflict"
      | "capacity"
      | "not_found"
      | "state"
      | "spool_capacity"
      | "spool_expired",
    message: string,
  ) {
    super(message);
    this.name = "ReviewAgentJournalError";
  }
}
export interface ReviewAgentAttempt {
  readonly descriptor: ReviewAttemptDescriptor;
  readonly descriptorDigest: string;
  readonly state: ReviewAgentAttemptState;
  readonly result: ReviewAgentResult | null;
  readonly resultDigest: string | null;
  readonly resultAcknowledged: boolean;
  readonly supervisorSequence: number;
  readonly authorizationRemainingMs: number | null;
}
/** Only trusted host execution custody may furnish this receipt, never the peer stream. */
export type ReviewAgentDrainProof =
  | { readonly waitpidEchild: true; readonly outputEof: true }
  | { readonly notStarted: true };
type ResultMessage = Extract<ReviewAgentMessage, { type: "result" }>;
type HeartbeatMessage = Extract<ReviewAgentMessage, { type: "heartbeat" }>;
interface AttemptRow {
  attempt_id: string;
  environment_id: string;
  descriptor_json: string;
  descriptor_digest: string;
  state: ReviewAgentAttemptState;
  result_json: string | null;
  result_digest: string | null;
  result_acknowledged: number;
  result_at: number | null;
  supervisor_sequence: number;
  heartbeat_json: string | null;
  authorization_remaining_ms: number | null;
}

function privateFile(path: string): void {
  const metadata = lstatSync(path);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1 ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o077) !== 0
  )
    throw new TypeError("Agent journal must be a private, owned regular file");
}
function preparePath(path: string): string {
  if (path === ":memory:") throw new TypeError("Agent journals must be durable host-local files");
  const absolute = resolve(path);
  const parent = dirname(absolute);
  const metadata = lstatSync(parent);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o077) !== 0 ||
    realpathSync(parent) !== parent
  )
    throw new TypeError("Agent journal directory must be private, owned, and free of symlinks");
  try {
    const fd = openSync(
      absolute,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    closeSync(fd);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  privateFile(absolute);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      privateFile(`${absolute}${suffix}`);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  return absolute;
}
function timestamp(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("Invalid journal timestamp");
}
function laneLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 32) throw new TypeError("Agent lane limit must be 0–32");
}

/** Host-local recovery evidence, not the controller queue or publication authority. */
export class ReviewAgentJournal {
  private readonly sqlite: Database;

  constructor(path: string) {
    this.sqlite = new Database(preparePath(path), { create: false, readwrite: true, strict: true });
    try {
      this.sqlite.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      this.transaction(() => {
        const id = this.sqlite.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id;
        const version = this.sqlite.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
        if (id === 0 && version === 0) {
          const tables = this.sqlite
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
            .all();
          if (tables.length) throw new Error("Refusing a non-agent database as an agent journal");
          this.sqlite.exec(`
            CREATE TABLE agent_environments (
              environment_id TEXT PRIMARY KEY,
              lane_limit INTEGER NOT NULL CHECK(lane_limit BETWEEN 0 AND 32)
            ) STRICT;
            CREATE TABLE agent_attempts (
              attempt_id TEXT PRIMARY KEY,
              environment_id TEXT NOT NULL REFERENCES agent_environments(environment_id),
              descriptor_json TEXT NOT NULL,
              descriptor_digest TEXT NOT NULL,
              state TEXT NOT NULL CHECK(state IN ('preparing','running','cancelling','unresolved','drained')),
              result_json TEXT,
              result_digest TEXT,
              result_acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(result_acknowledged IN (0,1)),
              result_at INTEGER,
              supervisor_sequence INTEGER NOT NULL DEFAULT 0,
              heartbeat_json TEXT,
              authorization_remaining_ms INTEGER,
              CHECK(result_acknowledged = 0 OR (result_digest IS NOT NULL AND result_json IS NULL)),
              CHECK(result_json IS NULL OR (result_digest IS NOT NULL AND result_at IS NOT NULL))
            ) STRICT;
            CREATE INDEX agent_attempt_occupancy ON agent_attempts(environment_id, state);
            PRAGMA application_id = ${applicationId};
            PRAGMA user_version = ${schemaVersion};
          `);
        } else if (id !== applicationId || version !== schemaVersion) {
          throw new Error("Unsupported agent journal identity or schema version");
        }
      });
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_drain_receipts (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        receipt_json TEXT NOT NULL
      ) STRICT;`);
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_terminal_unknown_fences (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        receipt_json TEXT NOT NULL
      ) STRICT;`);
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_unknown_fences (
        attempt_id TEXT PRIMARY KEY,
        receipt_json TEXT NOT NULL
      ) STRICT;`);
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_operator_unknown_decisions (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_unknown_fences(attempt_id),
        receipt_json TEXT NOT NULL
      ) STRICT;`);
      // `agent_preparation_failures` in journals from before 0.5.5 describes the removed bundle transfer.
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_source_failures (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        descriptor_digest TEXT NOT NULL,
        failure TEXT NOT NULL CHECK(failure IN ('unreadable','changed','failed')),
        observed_at_ms INTEGER NOT NULL CHECK(observed_at_ms >= 0)
      ) STRICT;`);
      // Older admissions have no affirmative evidence that they never entered preparation.
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_queued_preparations (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        agent_id TEXT NOT NULL
      ) STRICT;`);
      // Rows are created only for new attempts; historical attempts remain unproven.
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_admission_decisions (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        agent_id TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('open','admitted','never_admit')),
        closed_no_result INTEGER NOT NULL DEFAULT 0 CHECK(closed_no_result IN (0,1))
      ) STRICT;`);
      // The fence remains effective even if an older resident opens this journal.
      this.sqlite.exec(`
        CREATE TRIGGER IF NOT EXISTS agent_terminal_unknown_no_result
        BEFORE UPDATE OF result_json, result_digest ON agent_attempts
        WHEN EXISTS (SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=OLD.attempt_id)
          AND (NEW.result_json IS NOT NULL OR NEW.result_digest IS NOT NULL)
        BEGIN SELECT RAISE(ABORT, 'terminal unknown result fence'); END;
        CREATE TRIGGER IF NOT EXISTS agent_terminal_unknown_no_closure
        BEFORE UPDATE OF closed_no_result ON agent_admission_decisions
        WHEN NEW.closed_no_result != 0 AND EXISTS
          (SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=OLD.attempt_id)
        BEGIN SELECT RAISE(ABORT, 'terminal unknown closure fence'); END;
        CREATE TRIGGER IF NOT EXISTS agent_terminal_unknown_immutable_update
        BEFORE UPDATE ON agent_terminal_unknown_fences
        BEGIN SELECT RAISE(ABORT, 'terminal unknown fence is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS agent_terminal_unknown_immutable_delete
        BEFORE DELETE ON agent_terminal_unknown_fences
        BEGIN SELECT RAISE(ABORT, 'terminal unknown fence is immutable'); END;
      `);
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_operator_requeue_intents (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        descriptor_digest TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_incarnation TEXT NOT NULL
      ) STRICT;`);
      // A marker distinguishes new preparations from ambiguous pre-clock journal rows.
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_execution_clock_preparations (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agent_execution_clocks (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        started_at_ms INTEGER NOT NULL CHECK(started_at_ms >= 0),
        duration_ms INTEGER NOT NULL CHECK(duration_ms BETWEEN 1 AND 86400000),
        deadline_ms INTEGER NOT NULL CHECK(deadline_ms = started_at_ms + duration_ms)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS agent_execution_clock_immutable_update
        BEFORE UPDATE ON agent_execution_clocks
        BEGIN SELECT RAISE(ABORT, 'execution clock is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS agent_execution_clock_immutable_delete
        BEFORE DELETE ON agent_execution_clocks
        BEGIN SELECT RAISE(ABORT, 'execution clock is immutable'); END;
      CREATE TABLE IF NOT EXISTS agent_execution_extension_grants (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        descriptor_digest TEXT NOT NULL,
        agent_incarnation TEXT NOT NULL,
        nonce TEXT NOT NULL,
        producer_seq INTEGER NOT NULL CHECK(typeof(producer_seq) = 'integer' AND producer_seq BETWEEN 0 AND 9007199254740991),
        milestone_seq INTEGER NOT NULL CHECK(typeof(milestone_seq) = 'integer' AND milestone_seq BETWEEN 0 AND 9007199254740991),
        grant_id TEXT NOT NULL UNIQUE,
        extension_ms INTEGER NOT NULL CHECK(extension_ms = ${REVIEW_AGENT_EXTENSION_MS}),
        soft_deadline_ms INTEGER NOT NULL CHECK(typeof(soft_deadline_ms) = 'integer' AND soft_deadline_ms >= 0),
        extension_deadline_ms INTEGER NOT NULL CHECK(typeof(extension_deadline_ms) = 'integer' AND extension_deadline_ms >= 0 AND extension_deadline_ms = soft_deadline_ms + extension_ms),
        granted_at_ms INTEGER NOT NULL CHECK(typeof(granted_at_ms) = 'integer' AND granted_at_ms >= 0)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS agent_execution_extension_grants_immutable_update
        BEFORE UPDATE ON agent_execution_extension_grants
        BEGIN SELECT RAISE(ABORT, 'extension grant is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS agent_execution_extension_grants_immutable_delete
        BEFORE DELETE ON agent_execution_extension_grants
        BEGIN SELECT RAISE(ABORT, 'extension grant is immutable'); END;
      CREATE TABLE IF NOT EXISTS agent_execution_extension_rejections (
        attempt_id TEXT NOT NULL REFERENCES agent_attempts(attempt_id),
        seq INTEGER NOT NULL CHECK(typeof(seq) = 'integer' AND seq BETWEEN 0 AND ${REVIEW_AGENT_EXTENSION_MAX_REJECTIONS - 1}),
        reason TEXT NOT NULL CHECK(reason IN (${REVIEW_AGENT_EXTENSION_REJECTION_REASONS.map((reason) => `'${reason}'`).join(",")})),
        nonce TEXT,
        grant_id TEXT,
        recorded_at_ms INTEGER NOT NULL CHECK(typeof(recorded_at_ms) = 'integer' AND recorded_at_ms >= 0),
        PRIMARY KEY(attempt_id, seq)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS agent_execution_extension_rejections_immutable_update
        BEFORE UPDATE ON agent_execution_extension_rejections
        BEGIN SELECT RAISE(ABORT, 'extension rejection is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS agent_execution_extension_rejections_immutable_delete
        BEFORE DELETE ON agent_execution_extension_rejections
        BEGIN SELECT RAISE(ABORT, 'extension rejection is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS agent_execution_extension_rejections_bound
        BEFORE INSERT ON agent_execution_extension_rejections
        WHEN (SELECT count(*) FROM agent_execution_extension_rejections WHERE attempt_id = NEW.attempt_id) >= ${REVIEW_AGENT_EXTENSION_MAX_REJECTIONS}
        BEGIN SELECT RAISE(ABORT, 'extension rejection records are bounded'); END;`);
      try {
        this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_executor_elapsed (
          attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
          descriptor_digest TEXT NOT NULL,
          entry_elapsed_ms REAL NOT NULL CHECK(entry_elapsed_ms >= 0),
          exit_elapsed_ms REAL NOT NULL CHECK(exit_elapsed_ms >= entry_elapsed_ms)
        ) STRICT;`);
      } catch {
        // The optional diagnostic table is never required for journal authority.
      }
      this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    } catch (error) {
      this.sqlite.close();
      throw error;
    }
  }

  private transaction<T>(operation: () => T): T {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.sqlite.exec("COMMIT");
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  private row(attemptId: string): AttemptRow | null {
    return this.sqlite.query<AttemptRow, [string]>("SELECT * FROM agent_attempts WHERE attempt_id = ?").get(attemptId);
  }
  private require(attemptId: string, descriptorDigest: string): AttemptRow {
    const row = this.row(attemptId);
    if (!row) throw new ReviewAgentJournalError("not_found", "Unknown agent attempt");
    if (row.descriptor_digest !== descriptorDigest)
      throw new ReviewAgentJournalError("identity_conflict", "Attempt descriptor conflicts with durable identity");
    return row;
  }
  executionClock(attemptId: string, descriptorDigest: string): ReviewExecutionClock | null {
    this.require(attemptId, descriptorDigest);
    const row = this.sqlite
      .query<{ started_at_ms: number; duration_ms: number; deadline_ms: number }, [string]>(
        "SELECT started_at_ms, duration_ms, deadline_ms FROM agent_execution_clocks WHERE attempt_id=?",
      )
      .get(attemptId);
    return row === null
      ? null
      : {
          startedAtMs: row.started_at_ms,
          durationMs: row.duration_ms,
          deadlineMs: row.deadline_ms,
        };
  }
  private extensionGrantRow(attemptId: string): ReviewAgentExtensionGrantRow | null {
    return (
      this.sqlite
        .query<ReviewAgentExtensionGrantRow, [string]>(
          "SELECT * FROM agent_execution_extension_grants WHERE attempt_id = ?",
        )
        .get(attemptId) ?? null
    );
  }
  private extensionReceipt(row: ReviewAgentExtensionGrantRow): ReviewAgentExtensionReceipt {
    return {
      grantId: row.grant_id,
      attemptId: row.attempt_id,
      descriptorDigest: row.descriptor_digest,
      agentIncarnation: row.agent_incarnation,
      nonce: row.nonce,
      producerSeq: row.producer_seq,
      milestoneSeq: row.milestone_seq,
      extensionMs: row.extension_ms,
      softDeadlineMs: row.soft_deadline_ms,
      extensionDeadlineMs: row.extension_deadline_ms,
      grantedAtMs: row.granted_at_ms,
    };
  }
  private inventoryExtensionGrant(attemptId: string): {
    readonly attemptId: string;
    readonly descriptorDigest: string;
    readonly agentIncarnation: string;
    readonly nonce: string;
    readonly producerSeq: number;
    readonly milestoneSeq: number;
    readonly grantId: string;
    readonly extensionMs: typeof REVIEW_AGENT_EXTENSION_MS;
  } | null {
    const row = this.extensionGrantRow(attemptId);
    return row
      ? {
          attemptId: row.attempt_id,
          descriptorDigest: row.descriptor_digest,
          agentIncarnation: row.agent_incarnation,
          nonce: row.nonce,
          producerSeq: row.producer_seq,
          milestoneSeq: row.milestone_seq,
          grantId: row.grant_id,
          extensionMs: row.extension_ms,
        }
      : null;
  }
  private extensionGrantRowMatches(row: ReviewAgentExtensionGrantRow, message: ParsedExtensionBinding): boolean {
    return (
      row.attempt_id === message.attemptId &&
      row.descriptor_digest === message.descriptorDigest &&
      row.agent_incarnation === message.agentIncarnation &&
      row.nonce === message.nonce &&
      row.producer_seq === message.producerSeq &&
      row.milestone_seq === message.milestoneSeq &&
      row.grant_id === message.grantId &&
      row.extension_ms === message.extensionMs
    );
  }
  private recordExtensionRejection(
    attemptId: string,
    reason: ReviewAgentExtensionRejectionReason,
    recordedAtMs: number,
    nonceValue?: string,
    grantIdValue?: string,
  ): boolean {
    if (this.row(attemptId) === null || !Number.isSafeInteger(recordedAtMs) || recordedAtMs < 0) return false;
    const count = this.sqlite
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM agent_execution_extension_rejections WHERE attempt_id = ?",
      )
      .get(attemptId)!.n;
    if (count >= REVIEW_AGENT_EXTENSION_MAX_REJECTIONS) return false;
    const seq = this.sqlite
      .query<{ next: number }, [string]>(
        "SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM agent_execution_extension_rejections WHERE attempt_id = ?",
      )
      .get(attemptId)!.next;
    const nonce = extensionBindingText(nonceValue) ? nonceValue : null;
    const grantId = extensionBindingText(grantIdValue) ? grantIdValue : null;
    this.sqlite
      .query("INSERT INTO agent_execution_extension_rejections VALUES (?,?,?,?,?,?)")
      .run(attemptId, seq, reason, nonce, grantId, recordedAtMs);
    return true;
  }
  extensionRejections(attemptId: string, descriptorDigest: string): readonly ReviewAgentExtensionRejectionRecord[] {
    this.require(attemptId, descriptorDigest);
    return this.sqlite
      .query<
        {
          attempt_id: string;
          seq: number;
          reason: ReviewAgentExtensionRejectionReason;
          nonce: string | null;
          grant_id: string | null;
          recorded_at_ms: number;
        },
        [string]
      >(
        `SELECT attempt_id, seq, reason, nonce, grant_id, recorded_at_ms
        FROM agent_execution_extension_rejections WHERE attempt_id = ? ORDER BY seq`,
      )
      .all(attemptId)
      .map((row) => ({
        attemptId: row.attempt_id,
        seq: row.seq,
        reason: row.reason,
        nonce: row.nonce,
        grantId: row.grant_id,
        recordedAtMs: row.recorded_at_ms,
      }));
  }
  /** Apply one controller-authorized extension to the exact live running attempt. */
  applyExtensionGrant(message: ReviewAgentExtensionGrantInput, now = Date.now()): ReviewAgentExtensionReceipt {
    const binding = parseExtensionBinding(message, "extension_grant");
    timestamp(now);
    const result = this.transaction<ReviewAgentExtensionReceipt | ReviewAgentJournalError>(() => {
      const attempt = this.row(binding.attemptId);
      if (!attempt) return new ReviewAgentJournalError("not_found", "Unknown agent attempt");
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(attempt.descriptor_json));
      const existing = this.extensionGrantRow(binding.attemptId);
      if (existing) {
        if (this.extensionGrantRowMatches(existing, binding)) return this.extensionReceipt(existing);
        this.recordExtensionRejection(
          binding.attemptId,
          "extension_already_applied",
          now,
          binding.nonce,
          binding.grantId,
        );
        return new ReviewAgentJournalError("identity_conflict", "Extension grant conflicts with the durable grant");
      }
      if (binding.extensionMs !== REVIEW_AGENT_EXTENSION_MS) {
        this.recordExtensionRejection(binding.attemptId, "extension_mismatch", now, binding.nonce, binding.grantId);
        return new ReviewAgentJournalError("state", "Extension grant exceeds the one-time budget");
      }
      if (
        attempt.descriptor_digest !== binding.descriptorDigest ||
        descriptor.agentIncarnation !== binding.agentIncarnation ||
        descriptor.attemptId !== binding.attemptId
      ) {
        this.recordExtensionRejection(binding.attemptId, "identity_conflict", now, binding.nonce, binding.grantId);
        return new ReviewAgentJournalError("identity_conflict", "Extension grant identity conflicts with the attempt");
      }
      const decision = this.sqlite
        .query<{ decision: string; closed_no_result: number }, [string]>(
          "SELECT decision, closed_no_result FROM agent_admission_decisions WHERE attempt_id = ?",
        )
        .get(binding.attemptId);
      const terminalFence = Boolean(
        this.sqlite.query("SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id = ?").get(binding.attemptId),
      );
      const operatorRequeue = Boolean(
        this.sqlite.query("SELECT 1 FROM agent_operator_requeue_intents WHERE attempt_id = ?").get(binding.attemptId),
      );
      if (
        attempt.state !== "running" ||
        attempt.result_digest !== null ||
        attempt.result_json !== null ||
        (decision !== null && (decision.closed_no_result === 1 || decision.decision === "never_admit")) ||
        terminalFence ||
        operatorRequeue
      ) {
        const terminal =
          attempt.state === "drained" ||
          attempt.result_digest !== null ||
          attempt.result_json !== null ||
          (decision !== null && decision.closed_no_result === 1) ||
          terminalFence;
        this.recordExtensionRejection(
          binding.attemptId,
          terminal ? "terminal" : "not_running",
          now,
          binding.nonce,
          binding.grantId,
        );
        return new ReviewAgentJournalError("state", "Extension grant requires a live running attempt");
      }
      if (attempt.authorization_remaining_ms !== null && attempt.authorization_remaining_ms <= 0) {
        this.recordExtensionRejection(binding.attemptId, "authorization_expired", now, binding.nonce, binding.grantId);
        return new ReviewAgentJournalError("state", "Extension grant authorization has expired");
      }
      const clock = this.sqlite
        .query<{ started_at_ms: number; duration_ms: number; deadline_ms: number }, [string]>(
          "SELECT started_at_ms, duration_ms, deadline_ms FROM agent_execution_clocks WHERE attempt_id = ?",
        )
        .get(binding.attemptId);
      if (!clock) {
        this.recordExtensionRejection(binding.attemptId, "clock_missing", now, binding.nonce, binding.grantId);
        return new ReviewAgentJournalError("state", "Extension grant requires an admitted execution clock");
      }
      if (now > clock.deadline_ms + REVIEW_AGENT_EXTENSION_DECISION_WINDOW_MS) {
        this.recordExtensionRejection(
          binding.attemptId,
          "decision_window_expired",
          now,
          binding.nonce,
          binding.grantId,
        );
        return new ReviewAgentJournalError("state", "Extension grant arrived after the decision hold");
      }
      const extensionDeadlineMs = clock.deadline_ms + binding.extensionMs;
      timestamp(extensionDeadlineMs);
      if (this.sqlite.query("SELECT 1 FROM agent_execution_extension_grants WHERE grant_id = ?").get(binding.grantId)) {
        this.recordExtensionRejection(binding.attemptId, "grant_id_conflict", now, binding.nonce, binding.grantId);
        return new ReviewAgentJournalError(
          "identity_conflict",
          "Extension grant ID is already bound to another attempt",
        );
      }
      this.sqlite
        .query(
          `INSERT INTO agent_execution_extension_grants
          (attempt_id,descriptor_digest,agent_incarnation,nonce,producer_seq,milestone_seq,grant_id,
           extension_ms,soft_deadline_ms,extension_deadline_ms,granted_at_ms)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          binding.attemptId,
          binding.descriptorDigest,
          binding.agentIncarnation,
          binding.nonce,
          binding.producerSeq,
          binding.milestoneSeq,
          binding.grantId,
          binding.extensionMs,
          clock.deadline_ms,
          extensionDeadlineMs,
          now,
        );
      return this.extensionReceipt(this.extensionGrantRow(binding.attemptId)!);
    });
    if (result instanceof ReviewAgentJournalError) throw result;
    return result;
  }
  /** Exact-grant idempotent ACK receipt lookup; never grants or extends again. */
  acknowledgeExtensionGrant(message: ReviewAgentExtensionAckInput): ReviewAgentExtensionReceipt {
    const binding = parseExtensionBinding(message, "extension_ack");
    const result = this.transaction<ReviewAgentExtensionReceipt | ReviewAgentJournalError>(() => {
      const attempt = this.row(binding.attemptId);
      if (!attempt) return new ReviewAgentJournalError("not_found", "Unknown agent attempt");
      const existing = this.extensionGrantRow(binding.attemptId);
      if (!existing) {
        this.recordExtensionRejection(binding.attemptId, "not_applied", Date.now(), binding.nonce, binding.grantId);
        return new ReviewAgentJournalError("state", "No durable extension grant exists to acknowledge");
      }
      if (!this.extensionGrantRowMatches(existing, binding)) {
        this.recordExtensionRejection(
          binding.attemptId,
          "identity_conflict",
          Date.now(),
          binding.nonce,
          binding.grantId,
        );
        return new ReviewAgentJournalError("identity_conflict", "Extension acknowledgement conflicts with the grant");
      }
      return this.extensionReceipt(existing);
    });
    if (result instanceof ReviewAgentJournalError) throw result;
    return result;
  }
  extensionGrant(attemptId: string, descriptorDigest: string): ReviewAgentExtensionReceipt | null {
    this.require(attemptId, descriptorDigest);
    const row = this.extensionGrantRow(attemptId);
    return row ? this.extensionReceipt(row) : null;
  }
  effectiveExecutionClock(attemptId: string, descriptorDigest: string): ReviewExecutionClock | null {
    this.require(attemptId, descriptorDigest);
    const clock = this.executionClock(attemptId, descriptorDigest);
    if (!clock) return null;
    const grant = this.extensionGrantRow(attemptId);
    if (!grant) return clock;
    return {
      startedAtMs: clock.startedAtMs,
      durationMs: clock.durationMs + grant.extension_ms,
      deadlineMs: clock.deadlineMs + grant.extension_ms,
    };
  }
  private insertExecutionClock(descriptor: ReviewAttemptDescriptor, now: number): void {
    const duration = descriptor.limits.timeoutMs;
    const deadline = now + duration;
    timestamp(deadline);
    this.sqlite
      .query("INSERT INTO agent_execution_clocks VALUES (?,?,?,?)")
      .run(descriptor.attemptId, now, duration, deadline);
  }
  private snapshot(row: AttemptRow): ReviewAgentAttempt {
    return {
      descriptor: parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json)),
      descriptorDigest: row.descriptor_digest,
      state: row.state,
      result: row.result_json === null ? null : parseReviewAgentResult(JSON.parse(row.result_json)),
      resultDigest: row.result_digest,
      resultAcknowledged: row.result_acknowledged === 1,
      supervisorSequence: row.supervisor_sequence,
      authorizationRemainingMs: row.authorization_remaining_ms,
    };
  }

  /** Elapsed monotonic diagnostics are independent of execution and drain authority. */
  recordExecutorElapsed(attemptId: string, descriptorDigest: string, entryMs: number, exitMs: number): void {
    if (!Number.isFinite(entryMs) || !Number.isFinite(exitMs) || entryMs < 0 || exitMs < entryMs) return;
    // This section is synchronous. Never wait behind an authority writer for telemetry.
    const { timeout } = this.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!;
    this.sqlite.exec("PRAGMA busy_timeout=0");
    try {
      this.sqlite
        .query(`INSERT INTO agent_executor_elapsed
      SELECT attempt_id, descriptor_digest, ?, ? FROM agent_attempts
      WHERE attempt_id=? AND descriptor_digest=?
        AND EXISTS (SELECT 1 FROM agent_execution_clocks WHERE attempt_id=agent_attempts.attempt_id)
      ON CONFLICT(attempt_id) DO NOTHING`)
        .run(entryMs, exitMs, attemptId, descriptorDigest);
    } finally {
      this.sqlite.exec(`PRAGMA busy_timeout=${timeout}`);
    }
  }

  /** The first source failure explains a later drain; it changes no authority or result state. */
  recordSourceFailure(
    attemptId: string,
    descriptorDigest: string,
    failure: ReviewSourceFailure,
    now = Date.now(),
  ): void {
    timestamp(now);
    this.transaction(() => {
      const attempt = this.require(attemptId, descriptorDigest);
      if (attempt.state !== "preparing") return;
      this.sqlite
        .query("INSERT INTO agent_source_failures VALUES (?,?,?,?) ON CONFLICT(attempt_id) DO NOTHING")
        .run(attemptId, descriptorDigest, failure, now);
    });
  }

  /** Reserve physical capacity before any source-verification subprocess can launch. */
  prepare(
    descriptor: ReviewAttemptDescriptor,
    limit: number,
    agentId: string,
    now = Date.now(),
  ): { replayed: boolean; attempt: ReviewAgentAttempt } {
    return this.admit(descriptor, limit, now, agentId);
  }
  isPreparationQueued(attemptId: string, descriptorDigest: string, agentId: string): boolean {
    this.require(attemptId, descriptorDigest);
    return (
      this.sqlite
        .query("SELECT 1 FROM agent_queued_preparations WHERE attempt_id=? AND agent_id=?")
        .get(attemptId, agentId) !== null
    );
  }
  isStoppedPreparationQueued(attemptId: string, descriptorDigest: string, agentId: string): boolean {
    const row = this.require(attemptId, descriptorDigest);
    const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
    return (
      row.state === "cancelling" &&
      this.isPreparationQueued(attemptId, descriptorDigest, agentId) &&
      this.sqlite
        .query(`SELECT 1 FROM agent_operator_requeue_intents
        WHERE attempt_id=? AND descriptor_digest=? AND agent_id=? AND agent_incarnation=?`)
        .get(attemptId, descriptorDigest, agentId, descriptor.agentIncarnation) !== null
    );
  }
  /** Close open admission only while the exact stopped queued preparation still has native no-start proof. */
  fenceStoppedQueuedAdmission(receipt: ReviewAgentDrainReceipt): boolean {
    parseReviewAgentDrainReceipt(receipt);
    return this.transaction(() => {
      const row = this.require(receipt.attemptId, receipt.descriptorDigest);
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
      if (
        receipt.evidence !== "not_started" ||
        (row.state !== "cancelling" && row.state !== "drained") ||
        row.result_digest !== null ||
        receipt.environmentId !== descriptor.environmentId ||
        receipt.agentIncarnation !== descriptor.agentIncarnation ||
        !this.sqlite
          .query("SELECT 1 FROM agent_queued_preparations WHERE attempt_id=? AND agent_id=?")
          .get(receipt.attemptId, receipt.agentId) ||
        !this.sqlite
          .query(`SELECT 1 FROM agent_operator_requeue_intents
          WHERE attempt_id=? AND descriptor_digest=? AND agent_id=? AND agent_incarnation=?`)
          .get(receipt.attemptId, receipt.descriptorDigest, receipt.agentId, receipt.agentIncarnation) ||
        this.sqlite.query("SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=?").get(receipt.attemptId) ||
        (row.state === "drained" &&
          this.sqlite
            .query<{ receipt_json: string }, [string]>(
              "SELECT receipt_json FROM agent_drain_receipts WHERE attempt_id=?",
            )
            .get(receipt.attemptId)?.receipt_json !== canonicalizeJson(receipt as unknown as JsonValue))
      )
        return false;
      return (
        this.sqlite
          .query(`UPDATE agent_admission_decisions SET decision='never_admit'
        WHERE attempt_id=? AND agent_id=? AND decision='open' AND closed_no_result=0`)
          .run(receipt.attemptId, receipt.agentId).changes === 1
      );
    });
  }
  /** Forget the queued proof durably before invoking anything that can create a native owner. */
  enterPreparation(attemptId: string, descriptorDigest: string, agentId: string): void {
    this.transaction(() => {
      if (
        this.require(attemptId, descriptorDigest).state !== "preparing" ||
        this.sqlite
          .query("DELETE FROM agent_queued_preparations WHERE attempt_id=? AND agent_id=?")
          .run(attemptId, agentId).changes !== 1
      )
        throw new ReviewAgentJournalError("state", "Missing queued preparation admission");
    });
  }
  /** Only the first preparing -> running transition may launch analysis. */
  start(
    descriptor: ReviewAttemptDescriptor,
    limit: number,
    now: number | (() => number) = Date.now,
    agentId?: string,
  ): { replayed: boolean; attempt: ReviewAgentAttempt } {
    return this.admit(descriptor, limit, now, undefined, agentId);
  }
  // The clock-preparation marker survives cancellation and restart. Only
  // admission consumes it; drain releases custody even for a never-started run.
  private requireDirectPermit(source: NonNullable<ReviewAttemptDescriptor["sourceIdentity"]>, limit: number): void {
    const usage = this.sqlite
      .query<{ total: number; same_repository: number }, [string, string]>(`SELECT count(*) total,
      count(*) FILTER(WHERE json_extract(a.descriptor_json,'$.sourceIdentity.host')=? AND
        json_extract(a.descriptor_json,'$.sourceIdentity.repositoryNodeId')=?) same_repository
      FROM agent_attempts a JOIN agent_execution_clock_preparations p USING(attempt_id)
      WHERE a.state!='drained' AND json_type(a.descriptor_json,'$.sourceIdentity')='object'`)
      .get(source.host, source.repositoryNodeId)!;
    if (!limit || usage.total >= DIRECT_HOST_PREPARATIONS || usage.same_repository >= DIRECT_REPOSITORY_PREPARATIONS)
      throw new ReviewAgentJournalError("capacity", "Direct preparation capacity exhausted");
  }
  private requireExecutionLane(environmentId: string, limit: number): void {
    // Old and ambiguous owners must keep occupying a lane. A direct permit is
    // the sole exception, including while its native preparation drains.
    const occupied = this.sqlite
      .query<{ n: number }, [string]>(`SELECT count(*) n FROM agent_attempts a
      WHERE environment_id=? AND state!='drained' AND NOT EXISTS (
        SELECT 1 FROM agent_execution_clock_preparations p WHERE p.attempt_id=a.attempt_id
        AND json_type(a.descriptor_json,'$.sourceIdentity')='object')`)
      .get(environmentId)!.n;
    if (occupied >= limit) throw new ReviewAgentJournalError("capacity", "Agent environment has no free lane");
  }
  private admit(
    descriptor: ReviewAttemptDescriptor,
    limit: number,
    now: number | (() => number),
    queuedAgentId?: string,
    startAgentId?: string,
  ): { replayed: boolean; attempt: ReviewAgentAttempt } {
    const state = queuedAgentId === undefined ? "running" : "preparing";
    const descriptorDigest = reviewAttemptDescriptorDigest(descriptor);
    laneLimit(limit);
    if (typeof now === "number") timestamp(now);
    return this.transaction(() => {
      if (this.unknownFence(descriptor.attemptId))
        throw new ReviewAgentJournalError("state", "Attempt launch admission is permanently closed");
      const existing = this.row(descriptor.attemptId);
      if (existing) {
        this.require(descriptor.attemptId, descriptorDigest);
        if (state === "running" && existing.state === "preparing") {
          const decision = this.sqlite
            .query<{ agent_id: string; decision: string }, [string]>(
              "SELECT agent_id, decision FROM agent_admission_decisions WHERE attempt_id=?",
            )
            .get(descriptor.attemptId);
          if (
            decision &&
            (decision.decision !== "open" || (startAgentId !== undefined && decision.agent_id !== startAgentId))
          )
            throw new ReviewAgentJournalError("state", "Execution admission is closed or has a different owner");
          if (descriptor.sourceIdentity) {
            if (
              !decision ||
              decision.agent_id !== startAgentId ||
              this.sqlite.query("SELECT 1 FROM agent_queued_preparations WHERE attempt_id=?").get(descriptor.attemptId)
            )
              throw new ReviewAgentJournalError("state", "Direct preparation has not entered its owner");
            this.requireExecutionLane(descriptor.environmentId, limit);
          }
          const admittedAt = typeof now === "function" ? now() : now;
          timestamp(admittedAt);
          if (decision)
            this.sqlite
              .query("UPDATE agent_admission_decisions SET decision='admitted' WHERE attempt_id=?")
              .run(descriptor.attemptId);
          if (
            this.sqlite
              .query("DELETE FROM agent_execution_clock_preparations WHERE attempt_id=?")
              .run(descriptor.attemptId).changes !== 1
          )
            throw new ReviewAgentJournalError("state", "Preparation predates execution clock ownership");
          this.insertExecutionClock(descriptor, admittedAt);
          this.sqlite.query("DELETE FROM agent_queued_preparations WHERE attempt_id=?").run(descriptor.attemptId);
          this.sqlite.query("UPDATE agent_attempts SET state='running' WHERE attempt_id=?").run(descriptor.attemptId);
          return { replayed: false, attempt: this.snapshot(this.require(descriptor.attemptId, descriptorDigest)) };
        }
        return { replayed: true, attempt: this.snapshot(existing) };
      }
      if (descriptor.sourceIdentity && state === "running")
        throw new ReviewAgentJournalError("state", "Direct start requires its original preparation");
      const admittedAt = typeof now === "function" ? now() : now;
      timestamp(admittedAt);
      // Never evict an unacknowledged payload to make room or because time elapsed.
      // Expiry blocks new starts until the controller reconciles/acknowledges it.
      const expired = this.sqlite
        .query<{ n: number }, [number]>(
          "SELECT count(*) AS n FROM agent_attempts WHERE result_json IS NOT NULL AND result_at <= ?",
        )
        .get(admittedAt - REVIEW_AGENT_RESULT_RETENTION_MS)!.n;
      if (expired)
        throw new ReviewAgentJournalError("spool_expired", "Retained results require controller reconciliation");
      const spool = this.sqlite
        .query<{ bytes: number }, []>(
          "SELECT coalesce(sum(length(CAST(result_json AS BLOB))), 0) AS bytes FROM agent_attempts",
        )
        .get()!.bytes;
      // Reserve a maximum-size result for every admitted attempt, including unresolved ones.
      const pending = this.sqlite
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM agent_attempts WHERE result_digest IS NULL AND state != 'drained'",
        )
        .get()!.n;
      if (spool + (pending + 1) * 1_048_576 > REVIEW_AGENT_MAX_SPOOL_BYTES)
        throw new ReviewAgentJournalError("spool_capacity", "Agent result spool capacity exhausted");
      this.sqlite
        .query(
          "INSERT INTO agent_environments(environment_id,lane_limit) VALUES (?,?) ON CONFLICT(environment_id) DO UPDATE SET lane_limit=excluded.lane_limit",
        )
        .run(descriptor.environmentId, limit);
      if (descriptor.sourceIdentity) this.requireDirectPermit(descriptor.sourceIdentity, limit);
      else this.requireExecutionLane(descriptor.environmentId, limit);
      this.sqlite
        .query(
          "INSERT INTO agent_attempts(attempt_id,environment_id,descriptor_json,descriptor_digest,state) VALUES (?,?,?,?,?)",
        )
        .run(
          descriptor.attemptId,
          descriptor.environmentId,
          canonicalizeJson(descriptor as unknown as JsonValue),
          descriptorDigest,
          state,
        );
      const owner = queuedAgentId ?? startAgentId;
      if (owner !== undefined)
        this.sqlite
          .query("INSERT INTO agent_admission_decisions(attempt_id,agent_id,decision) VALUES (?,?,?)")
          .run(descriptor.attemptId, owner, state === "running" ? "admitted" : "open");
      if (queuedAgentId !== undefined) {
        this.sqlite
          .query("INSERT INTO agent_queued_preparations VALUES (?,?)")
          .run(descriptor.attemptId, queuedAgentId);
        this.sqlite.query("INSERT INTO agent_execution_clock_preparations VALUES (?)").run(descriptor.attemptId);
      } else {
        this.insertExecutionClock(descriptor, admittedAt);
      }
      return { replayed: false, attempt: this.snapshot(this.require(descriptor.attemptId, descriptorDigest)) };
    });
  }

  /** Close logical admission before asking native custody to close and drain. */
  fenceAdmission(attemptId: string, descriptorDigest: string, agentId: string): boolean {
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      const decision = this.sqlite
        .query<{ agent_id: string; decision: string }, [string]>(
          "SELECT agent_id,decision FROM agent_admission_decisions WHERE attempt_id=?",
        )
        .get(attemptId);
      if (
        !decision ||
        decision.agent_id !== agentId ||
        decision.decision === "admitted" ||
        row.result_digest !== null ||
        row.state === "running"
      )
        return false;
      if (decision.decision === "open")
        this.sqlite
          .query("UPDATE agent_admission_decisions SET decision='never_admit' WHERE attempt_id=?")
          .run(attemptId);
      return true;
    });
  }

  private unknownFence(attemptId: string): ReviewAgentDrainReceipt | null {
    const row = this.sqlite
      .query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM agent_unknown_fences WHERE attempt_id=?")
      .get(attemptId);
    return row ? parseReviewAgentDrainReceipt(JSON.parse(row.receipt_json)) : null;
  }
  /** Persist a no-admission tombstone, never replacing a known journal attempt. */
  cancelUnknown(
    identity: ReviewAgentCancelUnknownIdentity,
    fenceNative: () => ReviewAgentDrainReceipt | null,
  ): ReviewAgentDrainReceipt | null {
    parseReviewAgentMessage({ version: 1, type: "cancel_unknown", ...identity });
    return this.transaction(() => {
      if (this.row(identity.attemptId)) return null;
      const existing = this.unknownFence(identity.attemptId);
      const expected = { ...identity, evidence: "not_started" as const };
      if (existing) {
        if (canonicalizeJson(existing as unknown as JsonValue) !== canonicalizeJson(expected as unknown as JsonValue))
          throw new ReviewAgentJournalError("identity_conflict", "Unknown fence conflicts with original identity");
        return existing;
      }
      const receipt = fenceNative();
      if (!receipt) return null;
      parseReviewAgentDrainReceipt(receipt);
      if (canonicalizeJson(receipt as unknown as JsonValue) !== canonicalizeJson(expected as unknown as JsonValue))
        throw new ReviewAgentJournalError("identity_conflict", "Native fence conflicts with original identity");
      this.sqlite
        .query("INSERT INTO agent_unknown_fences VALUES (?,?)")
        .run(identity.attemptId, canonicalizeJson(receipt as unknown as JsonValue));
      return receipt;
    });
  }

  /** Only a separately proven operator-native fence can create this decision. */
  operatorCancelUnknown(
    identity: ReviewAgentCancelUnknownIdentity,
    fenceNative: (requireExisting: boolean) => ReviewAgentDrainReceipt | null,
    requireOriginal = false,
  ): ReviewAgentDrainReceipt | null {
    parseReviewAgentMessage({ version: 1, type: "operator_cancel_unknown", ...identity });
    return this.transaction(() => {
      if (this.row(identity.attemptId)) return null;
      const expected = { ...identity, evidence: "not_started" as const };
      const json = canonicalizeJson(expected as unknown as JsonValue);
      const existing = this.unknownFence(identity.attemptId);
      const decision = this.sqlite
        .query<{ receipt_json: string }, [string]>(
          "SELECT receipt_json FROM agent_operator_unknown_decisions WHERE attempt_id=?",
        )
        .get(identity.attemptId);
      if (existing && canonicalizeJson(existing as unknown as JsonValue) !== json)
        throw new ReviewAgentJournalError("identity_conflict", "Unknown fence conflicts with original identity");
      if (requireOriginal && !existing) return null;
      if (decision) {
        if (decision.receipt_json !== json)
          throw new ReviewAgentJournalError("identity_conflict", "Operator fence conflicts");
        if (requireOriginal) {
          const confirmed = fenceNative(true);
          if (!confirmed || canonicalizeJson(confirmed as unknown as JsonValue) !== json) return null;
        }
        return existing;
      }
      const receipt = fenceNative(existing !== null);
      if (!receipt) return null;
      parseReviewAgentDrainReceipt(receipt);
      if (canonicalizeJson(receipt as unknown as JsonValue) !== json)
        throw new ReviewAgentJournalError("identity_conflict", "Operator native fence conflicts");
      if (!existing) this.sqlite.query("INSERT INTO agent_unknown_fences VALUES (?,?)").run(identity.attemptId, json);
      this.sqlite.query("INSERT INTO agent_operator_unknown_decisions VALUES (?,?)").run(identity.attemptId, json);
      return receipt;
    });
  }

  /** Recover only an independently verified, already-tagged native operator fence. */
  recoverOperatorUnknown(
    identity: ReviewAgentCancelUnknownIdentity,
    readNativeTag: () => ReviewAgentDrainReceipt | null,
  ): ReviewAgentDrainReceipt | null {
    parseReviewAgentMessage({ version: 1, type: "operator_cancel_unknown", ...identity });
    return this.transaction(() => {
      if (this.row(identity.attemptId)) return null;
      const expected = { ...identity, evidence: "not_started" as const };
      const json = canonicalizeJson(expected as unknown as JsonValue);
      const existing = this.unknownFence(identity.attemptId);
      if (existing && canonicalizeJson(existing as unknown as JsonValue) !== json)
        throw new ReviewAgentJournalError("identity_conflict", "Unknown fence conflicts with original identity");
      const decision = this.sqlite
        .query<{ receipt_json: string }, [string]>(
          "SELECT receipt_json FROM agent_operator_unknown_decisions WHERE attempt_id=?",
        )
        .get(identity.attemptId);
      if (decision && decision.receipt_json !== json)
        throw new ReviewAgentJournalError("identity_conflict", "Operator fence conflicts");
      const receipt = readNativeTag();
      if (!receipt) return null;
      parseReviewAgentDrainReceipt(receipt);
      if (canonicalizeJson(receipt as unknown as JsonValue) !== json)
        throw new ReviewAgentJournalError("identity_conflict", "Operator native fence conflicts");
      if (!existing) this.sqlite.query("INSERT INTO agent_unknown_fences VALUES (?,?)").run(identity.attemptId, json);
      if (!decision)
        this.sqlite.query("INSERT INTO agent_operator_unknown_decisions VALUES (?,?)").run(identity.attemptId, json);
      return receipt;
    });
  }

  get(attemptId: string): ReviewAgentAttempt | null {
    const row = this.row(attemptId);
    return row === null ? null : this.snapshot(row);
  }
  list(environmentId?: string): ReviewAgentAttempt[] {
    const rows =
      environmentId === undefined
        ? this.sqlite.query<AttemptRow, []>("SELECT * FROM agent_attempts ORDER BY attempt_id").all()
        : this.sqlite
            .query<AttemptRow, [string]>("SELECT * FROM agent_attempts WHERE environment_id = ? ORDER BY attempt_id")
            .all(environmentId);
    return rows.map((row) => this.snapshot(row));
  }
  occupied(environmentId: string): number {
    return this.sqlite
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM agent_attempts WHERE environment_id = ? AND state != 'drained'",
      )
      .get(environmentId)!.n;
  }

  hasTerminalUnknownFence(attemptId: string, descriptorDigest: string): boolean {
    this.require(attemptId, descriptorDigest);
    return Boolean(this.sqlite.query("SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=?").get(attemptId));
  }

  /** Called only after execution ownership proves that no executor can still publish. */
  fenceTerminalUnknown(attemptId: string, descriptorDigest: string, agentId: string): boolean {
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      const decision = this.sqlite
        .query<{ agent_id: string; decision: string; closed_no_result: number }, [string]>(
          "SELECT agent_id,decision,closed_no_result FROM agent_admission_decisions WHERE attempt_id=?",
        )
        .get(attemptId);
      const stored = this.sqlite
        .query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM agent_drain_receipts WHERE attempt_id=?")
        .get(attemptId);
      if (
        row.state !== "drained" ||
        row.result_digest !== null ||
        !stored ||
        !decision ||
        decision.agent_id !== agentId ||
        decision.decision !== "admitted" ||
        decision.closed_no_result !== 0
      )
        return false;
      const receipt = parseReviewAgentDrainReceipt(JSON.parse(stored.receipt_json));
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
      if (
        receipt.evidence !== "supervisor_drained" ||
        receipt.agentId !== agentId ||
        receipt.environmentId !== descriptor.environmentId ||
        receipt.agentIncarnation !== descriptor.agentIncarnation ||
        receipt.attemptId !== attemptId ||
        receipt.descriptorDigest !== descriptorDigest
      )
        return false;
      this.sqlite
        .query("INSERT INTO agent_terminal_unknown_fences VALUES (?,?) ON CONFLICT DO NOTHING")
        .run(attemptId, stored.receipt_json);
      const fence = this.sqlite
        .query<{ receipt_json: string }, [string]>(
          "SELECT receipt_json FROM agent_terminal_unknown_fences WHERE attempt_id=?",
        )
        .get(attemptId);
      if (fence?.receipt_json !== stored.receipt_json)
        throw new ReviewAgentJournalError("identity_conflict", "Terminal unknown fence conflicts with drain receipt");
      return true;
    });
  }

  /** Snapshot a bounded reconciliation page without changing physical occupancy. */
  reconcile(
    attempts: readonly { attemptId: string; descriptorDigest: string }[],
  ): Extract<ReviewAgentMessage, { type: "reconcile_ack" }> {
    parseReviewAgentMessage({ version: 1, type: "reconcile", attempts });
    return this.transaction<Extract<ReviewAgentMessage, { type: "reconcile_ack" }>>(() => ({
      version: 1,
      type: "reconcile_ack",
      attempts: attempts.map(({ attemptId, descriptorDigest }) => {
        const row = this.row(attemptId);
        if (!row) {
          const receipt = this.unknownFence(attemptId);
          if (receipt && receipt.descriptorDigest !== descriptorDigest)
            throw new ReviewAgentJournalError("identity_conflict", "Unknown fence descriptor conflicts");
          const decision = this.sqlite
            .query<{ receipt_json: string }, [string]>(
              "SELECT receipt_json FROM agent_operator_unknown_decisions WHERE attempt_id=?",
            )
            .get(attemptId);
          if (decision && (!receipt || decision.receipt_json !== canonicalizeJson(receipt as unknown as JsonValue)))
            throw new ReviewAgentJournalError("identity_conflict", "Operator decision conflicts with native fence");
          return receipt
            ? {
                attemptId,
                descriptorDigest,
                state: "drained" as const,
                resultDigest: null,
                drainReceipt: receipt,
                ...(decision
                  ? {
                      admissionReceipt: {
                        attemptId,
                        descriptorDigest,
                        environmentId: receipt.environmentId,
                        agentId: receipt.agentId,
                        agentIncarnation: receipt.agentIncarnation,
                        decision: "never_admit" as const,
                        closedNoResult: true,
                      },
                    }
                  : {}),
              }
            : { attemptId, descriptorDigest, state: "unknown" as const, resultDigest: null };
        }
        const executionClock = this.executionClock(attemptId, descriptorDigest);
        const receipt = this.sqlite
          .query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM agent_drain_receipts WHERE attempt_id=?")
          .get(attemptId);
        const decision = this.sqlite
          .query<{ agent_id: string; decision: string; closed_no_result: number }, [string]>(
            "SELECT agent_id,decision,closed_no_result FROM agent_admission_decisions WHERE attempt_id=?",
          )
          .get(attemptId);
        const source = this.sqlite
          .query<{ failure: ReviewSourceFailure }, [string]>(
            "SELECT failure FROM agent_source_failures WHERE attempt_id=?",
          )
          .get(attemptId);
        const extensionGrant = this.inventoryExtensionGrant(attemptId);
        const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
        return {
          attemptId,
          descriptorDigest,
          ...(executionClock ? { executionClock } : {}),
          ...(extensionGrant ? { extensionGrant } : {}),
          ...(source && row.state === "drained" && row.result_digest === null ? { sourceFailure: source.failure } : {}),
          ...(decision && decision.decision !== "open"
            ? {
                admissionReceipt: {
                  attemptId,
                  descriptorDigest,
                  environmentId: descriptor.environmentId,
                  agentId: decision.agent_id,
                  agentIncarnation: descriptor.agentIncarnation,
                  decision: decision.decision as "admitted" | "never_admit",
                  closedNoResult: decision.closed_no_result === 1,
                },
              }
            : {}),
          state: row.state,
          resultDigest: row.result_digest,
          ...(receipt ? { drainReceipt: parseReviewAgentDrainReceipt(JSON.parse(receipt.receipt_json)) } : {}),
        };
      }),
    }));
  }
  private changeState(
    attemptId: string,
    descriptorDigest: string,
    state: "cancelling" | "unresolved",
  ): ReviewAgentAttempt {
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      if (row.state !== "drained")
        this.sqlite.query("UPDATE agent_attempts SET state = ? WHERE attempt_id = ?").run(state, attemptId);
      return this.snapshot(this.require(attemptId, descriptorDigest));
    });
  }
  requestOperatorRequeue(attemptId: string, descriptorDigest: string, agentId: string): ReviewAgentAttempt {
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
      const decision = this.sqlite
        .query<{ agent_id: string }, [string]>("SELECT agent_id FROM agent_admission_decisions WHERE attempt_id=?")
        .get(attemptId);
      if (!decision || decision.agent_id !== agentId)
        throw new ReviewAgentJournalError("identity_conflict", "Operator stop conflicts with original owner");
      this.sqlite
        .query("INSERT INTO agent_operator_requeue_intents VALUES (?,?,?,?) ON CONFLICT DO NOTHING")
        .run(attemptId, descriptorDigest, agentId, descriptor.agentIncarnation);
      const intent = this.sqlite
        .query<{ descriptor_digest: string; agent_id: string; agent_incarnation: string }, [string]>(
          "SELECT descriptor_digest,agent_id,agent_incarnation FROM agent_operator_requeue_intents WHERE attempt_id=?",
        )
        .get(attemptId)!;
      if (
        intent.descriptor_digest !== descriptorDigest ||
        intent.agent_id !== agentId ||
        intent.agent_incarnation !== descriptor.agentIncarnation
      )
        throw new ReviewAgentJournalError("identity_conflict", "Operator stop conflicts with durable intent");
      if (row.state !== "drained")
        this.sqlite.query("UPDATE agent_attempts SET state='cancelling' WHERE attempt_id=?").run(attemptId);
      return this.snapshot(this.require(attemptId, descriptorDigest));
    });
  }
  /** Atomically close an interrupted preparation using native custody from its original owner. */
  closeRecoveredPreparation(
    attemptId: string,
    descriptorDigest: string,
    agentId: string,
    currentIncarnation: string,
    fence: (
      attempt: ReviewAgentAttempt,
      currentIncarnation: string,
      enteredPreparation: boolean,
    ) => ReviewAgentDrainReceipt | null,
  ): boolean {
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      const attempt = this.snapshot(row);
      const descriptor = attempt.descriptor;
      const decision = this.sqlite
        .query<{ agent_id: string; decision: string; closed_no_result: number }, [string]>(
          "SELECT agent_id,decision,closed_no_result FROM agent_admission_decisions WHERE attempt_id=?",
        )
        .get(attemptId);
      // A pre-admission direct snapshot cannot survive a resident incarnation.
      // Only the original durable preparation marker plus an exact native fence
      // may close it without an operator requeue request.
      const directPreparation =
        descriptor.sourceIdentity !== undefined &&
        !!this.sqlite.query("SELECT 1 FROM agent_execution_clock_preparations WHERE attempt_id=?").get(attemptId) &&
        this.executionClock(attemptId, descriptorDigest) === null;
      if (
        descriptor.agentIncarnation === currentIncarnation ||
        (!(directPreparation && row.state === "preparing") &&
          !["cancelling", "unresolved", "drained"].includes(row.state)) ||
        row.result_digest !== null ||
        row.result_json !== null ||
        !decision ||
        decision.agent_id !== agentId ||
        decision.closed_no_result !== 0 ||
        !["open", "never_admit"].includes(decision.decision) ||
        (!directPreparation &&
          !this.sqlite
            .query(`SELECT 1 FROM agent_operator_requeue_intents
          WHERE attempt_id=? AND descriptor_digest=? AND agent_id=? AND agent_incarnation=?`)
            .get(attemptId, descriptorDigest, agentId, descriptor.agentIncarnation)) ||
        this.sqlite.query("SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=?").get(attemptId)
      )
        return false;
      // A queued attempt keeps its own, stricter recovery: its native fence must match the queue marker.
      const queued = this.sqlite.query("SELECT 1 FROM agent_queued_preparations WHERE attempt_id=?").get(attemptId);
      const receipt = fence(attempt, currentIncarnation, directPreparation && queued === null);
      if (!receipt) return false;
      parseReviewAgentDrainReceipt(receipt);
      if (
        receipt.attemptId !== attemptId ||
        receipt.descriptorDigest !== descriptorDigest ||
        receipt.environmentId !== descriptor.environmentId ||
        receipt.agentId !== agentId ||
        receipt.agentIncarnation !== descriptor.agentIncarnation
      )
        return false;
      const json = canonicalizeJson(receipt as unknown as JsonValue);
      const stored = this.sqlite
        .query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM agent_drain_receipts WHERE attempt_id=?")
        .get(attemptId);
      if (stored && stored.receipt_json !== json) return false;
      this.sqlite.query("INSERT INTO agent_drain_receipts VALUES (?,?) ON CONFLICT DO NOTHING").run(attemptId, json);
      this.sqlite
        .query("UPDATE agent_admission_decisions SET decision='never_admit', closed_no_result=1 WHERE attempt_id=?")
        .run(attemptId);
      this.sqlite.query("DELETE FROM agent_queued_preparations WHERE attempt_id=?").run(attemptId);
      this.sqlite.query("UPDATE agent_attempts SET state='drained' WHERE attempt_id=?").run(attemptId);
      return true;
    });
  }
  /** Close an already drained attempt only with its durable operator intent and original receipt. */
  closeOperatorNoResult(attemptId: string, descriptorDigest: string, agentId: string): void {
    const row = this.require(attemptId, descriptorDigest);
    if (
      row.state !== "drained" ||
      row.result_digest !== null ||
      this.hasTerminalUnknownFence(attemptId, descriptorDigest)
    )
      return;
    const intent = this.sqlite
      .query<{ agent_id: string }, [string]>("SELECT agent_id FROM agent_operator_requeue_intents WHERE attempt_id=?")
      .get(attemptId);
    const stored = this.sqlite
      .query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM agent_drain_receipts WHERE attempt_id=?")
      .get(attemptId);
    if (!intent || intent.agent_id !== agentId || !stored) return;
    const decision = this.sqlite
      .query<{ agent_id: string; decision: string }, [string]>(
        "SELECT agent_id,decision FROM agent_admission_decisions WHERE attempt_id=?",
      )
      .get(attemptId);
    if (!decision || decision.agent_id !== agentId || !["admitted", "never_admit"].includes(decision.decision)) return;
    const receipt = parseReviewAgentDrainReceipt(JSON.parse(stored.receipt_json));
    if (receipt.evidence !== "not_started") return;
    this.markDrained(attemptId, descriptorDigest, { notStarted: true }, receipt, true);
  }
  cancel(attemptId: string, descriptorDigest: string): ReviewAgentAttempt {
    return this.changeState(attemptId, descriptorDigest, "cancelling");
  }
  markUnresolved(attemptId: string, descriptorDigest: string): ReviewAgentAttempt {
    return this.changeState(attemptId, descriptorDigest, "unresolved");
  }
  markDrained(
    attemptId: string,
    descriptorDigest: string,
    proof: ReviewAgentDrainProof,
    receipt?: ReviewAgentDrainReceipt,
    closeNoResult = false,
    preserveQueued = false,
  ): ReviewAgentAttempt {
    if (
      !proof ||
      ("notStarted" in proof
        ? proof.notStarted !== true || Object.keys(proof).length !== 1
        : proof.waitpidEchild !== true || proof.outputEof !== true || Object.keys(proof).length !== 2)
    )
      throw new ReviewAgentJournalError(
        "state",
        "Positive not-started or supervisor ECHILD and output EOF proof is required for drain",
      );
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      if (receipt) {
        parseReviewAgentDrainReceipt(receipt);
        const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
        if (
          receipt.attemptId !== attemptId ||
          receipt.descriptorDigest !== descriptorDigest ||
          receipt.environmentId !== descriptor.environmentId ||
          receipt.agentIncarnation !== descriptor.agentIncarnation ||
          receipt.evidence !== ("notStarted" in proof ? "not_started" : "supervisor_drained")
        )
          throw new ReviewAgentJournalError(
            "identity_conflict",
            "Drain receipt conflicts with original execution identity",
          );
        const json = canonicalizeJson(receipt as unknown as JsonValue);
        const existing = this.sqlite
          .query<{ receipt_json: string }, [string]>("SELECT receipt_json FROM agent_drain_receipts WHERE attempt_id=?")
          .get(attemptId);
        if (existing && existing.receipt_json !== json)
          throw new ReviewAgentJournalError("identity_conflict", "Drain receipt conflicts with durable proof");
        this.sqlite.query("INSERT INTO agent_drain_receipts VALUES (?,?) ON CONFLICT DO NOTHING").run(attemptId, json);
      }
      if (closeNoResult) {
        if (this.sqlite.query("SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=?").get(attemptId))
          throw new ReviewAgentJournalError("state", "Terminal unknown cannot become no-result closure");
        const decision = this.sqlite
          .query<{ agent_id: string; decision: string }, [string]>(
            "SELECT agent_id,decision FROM agent_admission_decisions WHERE attempt_id=?",
          )
          .get(attemptId);
        if (
          !receipt ||
          !decision ||
          (decision.decision !== "never_admit" && decision.decision !== "admitted") ||
          decision.agent_id !== receipt.agentId ||
          (decision.decision === "admitted" &&
            !this.sqlite
              .query(`SELECT 1 FROM agent_operator_requeue_intents
            WHERE attempt_id=? AND descriptor_digest=? AND agent_id=? AND agent_incarnation=?`)
              .get(attemptId, descriptorDigest, receipt.agentId, receipt.agentIncarnation)) ||
          row.result_digest !== null
        )
          throw new ReviewAgentJournalError(
            "state",
            "No-result closure requires exact admission ownership and matching native drain",
          );
        this.sqlite.query("UPDATE agent_admission_decisions SET closed_no_result=1 WHERE attempt_id=?").run(attemptId);
      }
      if (!preserveQueued || closeNoResult)
        this.sqlite.query("DELETE FROM agent_queued_preparations WHERE attempt_id=?").run(attemptId);
      this.sqlite.query("UPDATE agent_attempts SET state = 'drained' WHERE attempt_id = ?").run(attemptId);
      return this.snapshot(this.require(attemptId, descriptorDigest));
    });
  }

  heartbeat(message: HeartbeatMessage): ReviewAgentAttempt {
    parseReviewAgentMessage(message);
    return this.transaction(() => {
      const row = this.require(message.attemptId, message.descriptorDigest);
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
      if (message.agentIncarnation !== descriptor.agentIncarnation || row.state === "drained")
        throw new ReviewAgentJournalError("state", "Heartbeat is not from the active owning supervisor");
      const json = canonicalizeJson(message as unknown as JsonValue);
      if (
        message.supervisorSequence < row.supervisor_sequence ||
        (message.supervisorSequence === row.supervisor_sequence && json !== row.heartbeat_json)
      )
        throw new ReviewAgentJournalError("state", "Conflicting or obsolete supervisor heartbeat");
      this.sqlite
        .query(
          "UPDATE agent_attempts SET supervisor_sequence = ?, heartbeat_json = ?, authorization_remaining_ms = ? WHERE attempt_id = ?",
        )
        .run(message.supervisorSequence, json, message.authorizationRemainingMs, message.attemptId);
      return this.snapshot(this.require(message.attemptId, message.descriptorDigest));
    });
  }

  /** Retain the exact canonical candidate bytes durably before sending any result frame. */
  recordResult(message: ResultMessage, now = Date.now()): { replayed: boolean; attempt: ReviewAgentAttempt } {
    parseReviewAgentMessage(message);
    timestamp(now);
    return this.transaction(() => {
      const row = this.require(message.attemptId, message.descriptorDigest);
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
      if (descriptor.agentIncarnation !== message.agentIncarnation)
        throw new ReviewAgentJournalError("identity_conflict", "Result is not from the attempt's owning incarnation");
      if (
        message.result.analysis !== null &&
        Buffer.byteLength(message.result.analysis) > descriptor.limits.outputBytes
      )
        throw new ReviewAgentJournalError("state", "Result exceeds the attempt's admitted output budget");
      const decision = this.sqlite
        .query<{ decision: string; closed_no_result: number }, [string]>(
          "SELECT decision,closed_no_result FROM agent_admission_decisions WHERE attempt_id=?",
        )
        .get(message.attemptId);
      if (decision?.decision === "never_admit" || decision?.closed_no_result === 1)
        throw new ReviewAgentJournalError("state", "Result cannot be retained after no-result closure");
      if (this.sqlite.query("SELECT 1 FROM agent_terminal_unknown_fences WHERE attempt_id=?").get(message.attemptId))
        throw new ReviewAgentJournalError("state", "Result cannot be retained after terminal unknown fence");
      if (row.result_digest !== null) {
        if (row.result_digest !== message.resultDigest)
          throw new ReviewAgentJournalError("result_conflict", "Attempt result conflicts with durable result");
        return { replayed: true, attempt: this.snapshot(row) };
      }
      const json = canonicalizeJson(message.result as unknown as JsonValue);
      const spool = this.sqlite
        .query<{ bytes: number }, []>(
          "SELECT coalesce(sum(length(CAST(result_json AS BLOB))), 0) AS bytes FROM agent_attempts",
        )
        .get()!.bytes;
      if (spool + Buffer.byteLength(json) > REVIEW_AGENT_MAX_SPOOL_BYTES)
        throw new ReviewAgentJournalError("spool_capacity", "Agent result spool capacity exhausted");
      this.sqlite
        .query("UPDATE agent_attempts SET result_json = ?, result_digest = ?, result_at = ? WHERE attempt_id = ?")
        .run(json, message.resultDigest, now, message.attemptId);
      return { replayed: false, attempt: this.snapshot(this.require(message.attemptId, message.descriptorDigest)) };
    });
  }
  acknowledgeResult(attemptId: string, descriptorDigest: string, resultDigest: string): ReviewAgentAttempt {
    parseReviewAgentMessage({ version: 1, type: "result_ack", attemptId, descriptorDigest, resultDigest });
    return this.transaction(() => {
      const row = this.require(attemptId, descriptorDigest);
      if (row.result_digest === null || row.result_digest !== resultDigest)
        throw new ReviewAgentJournalError("result_conflict", "Acknowledgement does not match a durable result");
      this.sqlite
        .query("UPDATE agent_attempts SET result_json = NULL, result_acknowledged = 1 WHERE attempt_id = ?")
        .run(attemptId);
      return this.snapshot(this.require(attemptId, descriptorDigest));
    });
  }
  pendingResults(environmentId?: string, limit = REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS): ResultMessage[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS)
      throw new TypeError("Invalid result page limit");
    const rows =
      environmentId === undefined
        ? this.sqlite
            .query<AttemptRow, [number]>(
              "SELECT * FROM agent_attempts WHERE result_json IS NOT NULL ORDER BY result_at,attempt_id LIMIT ?",
            )
            .all(limit)
        : this.sqlite
            .query<AttemptRow, [string, number]>(
              "SELECT * FROM agent_attempts WHERE environment_id = ? AND result_json IS NOT NULL ORDER BY result_at,attempt_id LIMIT ?",
            )
            .all(environmentId, limit);
    return rows.map((row) => {
      const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
      return {
        version: 1,
        type: "result",
        attemptId: row.attempt_id,
        descriptorDigest: row.descriptor_digest,
        agentIncarnation: descriptor.agentIncarnation,
        result: parseReviewAgentResult(JSON.parse(row.result_json!)),
        resultDigest: row.result_digest!,
      };
    });
  }
  close(): void {
    this.sqlite.close();
  }
}
