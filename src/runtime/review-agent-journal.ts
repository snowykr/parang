import { Database, constants as sqliteConstants } from "bun:sqlite";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import {
  DIRECT_HOST_PREPARATIONS,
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

const DIRECT_REPOSITORY_PREPARATIONS = 2;
export const REVIEW_AGENT_MAX_SPOOL_BYTES = 64 * 1_048_576;
export const REVIEW_AGENT_RESULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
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
export type ReviewAgentPreparationFailure =
  | { stage: "source_inventory"; category: "operation_failed" }
  | { stage: "source_transfer"; category: "io_failed" }
  | { stage: "source_import"; category: "operation_failed" | "cold_retry_exhausted" };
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
function preparePath(path: string, create = true): string {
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
  if (create)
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

// One service-owned database per executor, independent of optional runtime roots.
// Commit order is deliberate: local queued owner -> host permit -> native entry;
// release follows local durable admission or proven drain, never socket teardown.
function regularDescriptors(): number[] {
  return readdirSync("/proc/self/fd")
    .map(Number)
    .filter((fd) => {
      try {
        return fstatSync(fd).isFile();
      } catch (error) {
        // The directory enumeration itself leaves a closed descriptor in its listing.
        if (error instanceof Error && "code" in error && error.code === "EBADF") return false;
        throw error;
      }
    });
}

export class HostPreparationPermits {
  private readonly db: Database;
  private readonly backingFd?: number;
  constructor(
    path: string,
    private readonly root: string,
    private readonly agentId: string,
    private readonly pin?: { dev: bigint; ino: bigint },
  ) {
    const filename = preparePath(path, !pin);
    // Bun exposes no SQLite main-file fd. Isolate the synchronous open before
    // any query can open sidecars. Never guess if the descriptor is ambiguous.
    const before = pin ? new Set(regularDescriptors()) : undefined;
    this.db = new Database(filename, { create: false, readwrite: true, strict: true });
    try {
      if (before) {
        const opened = regularDescriptors().filter((fd) => !before.has(fd));
        if (opened.length !== 1) throw new Error("Ambiguous preparation database identity");
        this.backingFd = opened[0]!;
      }
      this.verifyBacking();
      this.db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      const id = this.db.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id;
      if (id === 0 && !this.db.query("SELECT 1 FROM sqlite_master").get()) {
        this.db.exec(`PRAGMA application_id=1347569232;
          CREATE TABLE host_permits(root TEXT NOT NULL,agent TEXT NOT NULL,attempt TEXT NOT NULL,digest TEXT NOT NULL,host TEXT NOT NULL,node TEXT NOT NULL,PRIMARY KEY(root,agent,attempt)) STRICT;`);
      } else if (id !== 1347569232) throw new Error("Invalid preparation permit database");
      this.db.exec("COMMIT; PRAGMA busy_timeout=0");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private verifyBacking(): void {
    if (!this.pin) return;
    if (this.backingFd === undefined) throw new Error("Missing preparation database identity");
    const actual = fstatSync(this.backingFd, { bigint: true });
    // HAS_MOVED follows symlinks and ignores the device, so check the name itself too.
    const named = lstatSync(this.db.filename, { bigint: true });
    // Ask the SQLite VFS whether its open handle still names this inode.
    const moved = new Int32Array([1, 0]); // Bun requires at least pointer-sized storage.
    if (
      actual.dev !== this.pin.dev ||
      actual.ino !== this.pin.ino ||
      !actual.isFile() ||
      named.dev !== this.pin.dev ||
      named.ino !== this.pin.ino ||
      !named.isFile() ||
      this.db.fileControl("main", sqliteConstants.SQLITE_FCNTL_HAS_MOVED, moved) !== 0 ||
      moved[0] !== 0
    )
      throw new Error("Preparation database identity changed");
  }
  acquire(attempt: ReviewAgentAttempt): boolean {
    this.verifyBacking();
    const { attemptId, sourceIdentity: source } = attempt.descriptor;
    if (!source || attempt.state !== "preparing") return false;
    try {
      return this.db
        .transaction(() => {
          const existing = this.db
            .query<{ digest: string }, [string, string, string]>(
              "SELECT digest FROM host_permits WHERE root=? AND agent=? AND attempt=?",
            )
            .get(this.root, this.agentId, attemptId);
          if (existing) return existing.digest === attempt.descriptorDigest;
          const usage = this.db
            .query<{ total: number; same: number }, [string, string]>(
              "SELECT count(*) total,count(*) FILTER(WHERE host=? AND node=?) same FROM host_permits",
            )
            .get(source.host, source.repositoryNodeId)!;
          if (usage.total >= DIRECT_HOST_PREPARATIONS || usage.same >= DIRECT_REPOSITORY_PREPARATIONS) return false;
          this.db
            .query("INSERT INTO host_permits VALUES(?,?,?,?,?,?)")
            .run(this.root, this.agentId, attemptId, attempt.descriptorDigest, source.host, source.repositoryNodeId);
          return true;
        })
        .immediate();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SQLITE_BUSY") return false;
      throw error;
    }
  }
  reconcile(journal: ReviewAgentJournal): void {
    try {
      const rows = this.db
        .query<{ attempt: string; digest: string }, [string, string]>(
          "SELECT attempt,digest FROM host_permits WHERE root=? AND agent=?",
        )
        .all(this.root, this.agentId);
      for (const row of rows) {
        const attempt = journal.get(row.attempt);
        if (!attempt?.descriptor.sourceIdentity || attempt.descriptorDigest !== row.digest) continue;
        if (attempt.state !== "drained" && !journal.executionClock(row.attempt, row.digest)) continue;
        this.db
          .query("DELETE FROM host_permits WHERE root=? AND agent=? AND attempt=? AND digest=?")
          .run(this.root, this.agentId, row.attempt, row.digest);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) throw error;
    }
  }
  close(): void {
    this.db.close();
  }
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
      this.sqlite.exec(`CREATE TABLE IF NOT EXISTS agent_preparation_failures (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        descriptor_digest TEXT NOT NULL,
        stage TEXT NOT NULL,
        category TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL CHECK(observed_at_ms >= 0),
        CHECK (
          (stage = 'source_inventory' AND category = 'operation_failed') OR
          (stage = 'source_transfer' AND category = 'io_failed') OR
          (stage = 'source_import' AND category IN ('operation_failed','cold_retry_exhausted'))
        )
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
        BEGIN SELECT RAISE(ABORT, 'execution clock is immutable'); END;`);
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

  /** Host-local diagnostic only; no authority or result state is changed. */
  recordPreparationFailure(
    attemptId: string,
    descriptorDigest: string,
    failure: ReviewAgentPreparationFailure,
    now = Date.now(),
  ): void {
    timestamp(now);
    this.transaction(() => {
      const attempt = this.require(attemptId, descriptorDigest);
      if (attempt.state !== "preparing") return;
      this.sqlite
        .query(`INSERT INTO agent_preparation_failures VALUES (?,?,?,?,?) ON CONFLICT(attempt_id) DO NOTHING`)
        .run(attemptId, descriptorDigest, failure.stage, failure.category, now);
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
        const descriptor = parseReviewAttemptDescriptor(JSON.parse(row.descriptor_json));
        return {
          attemptId,
          descriptorDigest,
          ...(executionClock ? { executionClock } : {}),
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
    fence: (attempt: ReviewAgentAttempt, currentIncarnation: string) => ReviewAgentDrainReceipt | null,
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
      const receipt = fence(attempt, currentIncarnation);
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
