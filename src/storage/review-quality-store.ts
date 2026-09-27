import { createHash, randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { canonicalizeJson, canonicalJsonSha256, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { readBaselineNoPostBody } from "../review/quality-evaluation.js";
import { renderQualityReview } from "../review/quality-renderer.js";
import { renderQualityPublicationReview } from "../review/publication-renderer.js";
import {
  publishedQualityAuthoritySchema,
  qualityProductionAdmissionSchema,
  type PublishedQualityAuthority,
  type QualityProductionAdmission,
} from "../review/review-publication-authority.js";
import {
  qualityCandidateDigest,
  qualityEventPayloadSchema,
  qualityFinalSchema,
  qualityRecordId,
  qualitySnapshotSchema,
  qualitySourceSchema,
  type QualityRecord,
  type QualityFinal,
  type QualitySnapshot,
  type QualityValidationError,
  validateQualityNativeLineage,
  validateQualityReview,
} from "../review/review-result.js";
import {
  scanReviewSecrets,
  UnsafeReviewSecretError,
  type ReviewSecretOmission,
} from "../review/review-secret-safety.js";
import type { ReviewAnalysisCompletion, ReviewAnalysisRecord } from "../runtime/review-analysis-process.js";
import type { NativeLineageReceipt } from "../runtime/review-native-lineage.js";
import type { ParangDatabase } from "./database.js";
import { makeDescriptionSnapshotKey } from "./repository-types.js";

const recordLimit = 8 * 1_024 * 1_024;
const runLimit = 64 * 1_024 * 1_024;
const recordCountLimit = 8_192;
const hour = 60 * 60 * 1_000;
const retention = 30 * 24 * hour;
const identity = z.string().min(1).max(256);
const finalMeaningSchema = z.toJSONSchema(qualityFinalSchema, { reused: "inline", cycles: "throw" });
/** Remove unknown object keys only. Required values, ordering and semantic validation remain unchanged. */
function projectMeaning(value: unknown, schema: z.core.JSONSchema._JSONSchema): unknown {
  if (typeof schema === "boolean") return value;
  if (schema.$ref || schema.anyOf || schema.oneOf || schema.allOf)
    throw new Error("Unsupported final meaning projection schema");
  if (
    schema.type === "object" &&
    schema.properties &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  )
    return Object.fromEntries(
      Object.entries(schema.properties).flatMap(([key, property]) =>
        Object.hasOwn(value, key) ? [[key, projectMeaning((value as Record<string, unknown>)[key], property)]] : [],
      ),
    );
  if (schema.type === "array" && schema.items !== undefined && !Array.isArray(schema.items) && Array.isArray(value))
    return value.map((item) => projectMeaning(item, schema.items as z.core.JSONSchema._JSONSchema));
  return value;
}
function meaningDigest(mode: RunRow["mode"], value: unknown): string {
  if (mode === "improved") return canonicalDigest(qualityFinalSchema.parse(projectMeaning(value, finalMeaningSchema)));
  if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, "body"))
    throw new Error("Baseline meaning requires the original non-empty body");
  return canonicalDigest({ body: readBaselineNoPostBody({ body: (value as Record<string, unknown>).body }) });
}
const wireSchema = z
  .object({
    runId: z.uuid(),
    sequence: z.number().int().min(1).max(recordCountLimit),
    agentId: identity,
    sessionId: identity,
    taskDepth: z.number().int().nonnegative(),
    toolCallId: identity,
    kind: z.enum(["evidence", "final", "control"]),
    payload: z.record(z.string(), z.unknown()),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().positive().max(recordLimit),
    nativeLineage: z.custom<NativeLineageReceipt>().optional(),
  })
  .strict();
function parseWire(input: unknown): ReviewAnalysisRecord {
  const parsed = wireSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid native review record wire");
  const { nativeLineage, ...record } = parsed.data;
  return { ...record, ...(nativeLineage === undefined ? {} : { nativeLineage }) };
}
const usageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    costUsd: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export type ReviewQualityUsage = z.infer<typeof usageSchema>;
export type ReviewQualityStatus = "RUNNING" | "SEALED_NO_POST" | "FAILED" | "CANCELLED" | "INCOMPLETE";
export type ReviewQualityAttemptKind = "initial" | "format_repair" | "native_revision";
export interface ReviewQualityPermit {
  readonly runId: string;
  readonly attemptId: string;
  readonly revisionId: string;
  readonly basisSequence: number;
  readonly basisDigest: string;
  readonly snapshotDigest: string;
  readonly rootAgentId: string;
  readonly rootSessionId: string;
  readonly deadlineMs: number;
}
export interface ReviewQualityReceipt {
  readonly attemptId: string;
  readonly sequence: number;
  readonly digest: string;
  readonly state: "issued" | "provisional" | "rejected" | "invalidated" | "sealed";
}
/** A consumed permit can only replay its original final bytes and native lineage. */
export class ReviewQualityAttemptReusedError extends Error {
  constructor() {
    super("Quality attempt was already consumed with a different final");
    this.name = "ReviewQualityAttemptReusedError";
  }
}
/** Only the runner may turn this narrow, durable-audit case into a repairable rejection. */
export class ReviewQualityPermitBindingError extends Error {
  constructor() {
    super("Final permit binding mismatch");
    this.name = "ReviewQualityPermitBindingError";
  }
}
export const permitBindingErrors: readonly QualityValidationError[] = [
  {
    code: "permit_binding",
    path: "permit",
    message: "Final permit does not exactly match the issued permit.",
  },
];
export interface ReviewQualityResult {
  readonly runId: string;
  readonly attemptId: string;
  readonly sealedAt: number;
  readonly final: unknown;
  readonly nativeCompletion: ReviewAnalysisCompletion;
  readonly digest: string;
  readonly body: string;
  readonly bodyDigest: string;
  readonly displayedFindingIds: readonly string[];
  readonly sourceCandidateIds: readonly string[];
}
export interface ReviewQualitySecretOmission {
  readonly runId: string;
  readonly sequence: number;
  readonly agentId: string;
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly kind: ReviewAnalysisRecord["kind"];
  readonly payloadDigest: string;
  readonly payloadBytes: number;
  readonly omissions: readonly ReviewSecretOmission[];
  readonly omissionLimitExceeded: boolean;
  readonly retainedCount: number;
  readonly createdAt: number;
}
export interface QualityEvidenceVerificationInput {
  readonly snapshot: QualitySnapshot;
  readonly records: readonly ReviewAnalysisRecord[];
  readonly final: unknown;
  readonly nativeCompletion: ReviewAnalysisCompletion;
  readonly bindingDigest: string;
}
/** The same complete data binding is computed after asynchronous runner checks and again by the store. */
export function qualityEvidenceBindingDigest(input: Omit<QualityEvidenceVerificationInput, "bindingDigest">): string {
  if (!Array.isArray(input.records) || input.records.length > recordCountLimit)
    throw new Error("Invalid verification record count");
  const hash = createHash("sha256");
  const canonical = (value: unknown, maximum: number) =>
    canonicalizeJson(JSON.parse(json(value, maximum)) as JsonValue);
  hash.update('{"final":').update(canonical(input.final, recordLimit));
  hash.update(',"nativeCompletion":').update(canonical(input.nativeCompletion, 3 * recordLimit + 4_096));
  hash.update(',"records":[');
  for (const [index, record] of input.records.entries()) {
    if (index) hash.update(",");
    hash.update(canonical(record, 2 * recordLimit + 4_096));
  }
  hash.update('],"snapshot":').update(canonical(input.snapshot, 1_048_576)).update("}");
  return hash.digest("hex");
}
interface RunRow {
  run_id: string;
  production_admission_digest: string | null;
  mode: "baseline" | "improved";
  status: ReviewQualityStatus;
  started_at: number;
  deadline_at: number;
  terminal_at: number | null;
  purge_after: number | null;
  purged_at: number | null;
  retry_of: string | null;
  snapshot_json: string | null;
  snapshot_digest: string;
  root_agent_id: string | null;
  root_session_id: string | null;
  basis_sequence: number;
  basis_digest: string;
  record_count: number;
  record_bytes: number;
  lineage_bytes: number;
  repair_count: number;
  current_attempt_id: string | null;
  reason: string | null;
  usage_json: string | null;
  result_digest: string | null;
}
interface RecordRow {
  run_id: string;
  sequence: number;
  agent_id: string;
  session_id: string;
  tool_call_id: string;
  task_depth: number;
  kind: "evidence" | "final" | "control";
  payload_json: string;
  native_lineage_json: string | null;
  digest: string;
  bytes: number;
  quality_id: string | null;
  quality_json: string | null;
}
interface SecretOmissionRow {
  run_id: string;
  sequence: number;
  agent_id: string;
  session_id: string;
  tool_call_id: string;
  kind: ReviewAnalysisRecord["kind"];
  payload_digest: string;
  omissions_json: string;
  created_at: number;
}
interface AttemptRow {
  run_id: string;
  attempt_id: string;
  revision_id: string;
  kind: ReviewQualityAttemptKind;
  state: "issued" | "provisional" | "rejected" | "invalidated" | "sealed";
  issued_at: number;
  basis_sequence: number;
  permit_json: string;
  final_sequence: number | null;
  receipt_json: string | null;
  errors_json: string | null;
}
interface ResultRow {
  run_id: string;
  attempt_id: string;
  sealed_at: number;
  final_json: string;
  native_completion_json: string;
  digest: string;
  body: string;
  body_digest: string;
  displayed_finding_ids_json: string;
  source_candidate_ids_json: string;
}
interface ProductionAdmissionRow {
  quality_run_id: string;
  job_id: string;
  job_claim_token: string;
  evidence_epoch: string;
  snapshot_digest: string;
  admission_digest: string;
  admission_json: string | null;
  admitted_at: number;
  purged_at: number | null;
}

// Retain JSON.stringify wire bytes, not canonical event bytes. Fence traversal before serialization.
function json(value: unknown, maximum = recordLimit): string {
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 100_000 || depth > 64) throw new Error("Quality JSON structural limit exceeded");
    if (typeof item === "string") bytes += Buffer.byteLength(item);
    else if (typeof item === "number" && Number.isFinite(item)) bytes += 1;
    else if (item === null || typeof item === "boolean") bytes += 4;
    else if (typeof item === "object" && item !== null) {
      if (ancestors.has(item)) throw new Error("Quality JSON contains a cycle");
      const array = Array.isArray(item);
      if (!array && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        throw new Error("Quality JSON requires plain objects");
      const keys = Object.keys(item);
      if (keys.length > 100_000 || (array && item.length !== keys.length)) throw new Error("Invalid JSON collection");
      ancestors.add(item);
      for (const key of keys) {
        if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length))
          throw new Error("Invalid JSON array");
        bytes += Buffer.byteLength(key);
        const property = Object.getOwnPropertyDescriptor(item, key);
        if (!property || !("value" in property)) throw new Error("Quality JSON accessors are forbidden");
        visit(property.value, depth + 1);
      }
      ancestors.delete(item);
    } else throw new Error("Non-JSON quality value");
    if (bytes > maximum) throw new Error("Quality JSON byte limit exceeded");
  };
  visit(value, 0);
  const result = JSON.stringify(value);
  if (result === undefined || Buffer.byteLength(result) > maximum) throw new Error("Quality JSON byte limit exceeded");
  return result;
}
function canonicalDigest(value: unknown): string {
  return canonicalJsonSha256(JSON.parse(json(value)) as JsonValue);
}
function freezeVerificationInput(value: unknown): void {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) freezeVerificationInput(item);
    Object.freeze(value);
  }
}
function wire(row: RecordRow): ReviewAnalysisRecord {
  return {
    runId: row.run_id,
    sequence: row.sequence,
    agentId: row.agent_id,
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    taskDepth: row.task_depth,
    kind: row.kind,
    payload: JSON.parse(row.payload_json),
    sha256: row.digest,
    bytes: row.bytes,
    ...(row.native_lineage_json === null
      ? {}
      : { nativeLineage: JSON.parse(row.native_lineage_json) as NativeLineageReceipt }),
  };
}
function matches(row: RecordRow, record: ReviewAnalysisRecord): boolean {
  return (
    row.run_id === record.runId &&
    row.sequence === record.sequence &&
    row.agent_id === record.agentId &&
    row.session_id === record.sessionId &&
    row.tool_call_id === record.toolCallId &&
    row.task_depth === record.taskDepth &&
    row.kind === record.kind &&
    row.digest === record.sha256 &&
    row.bytes === record.bytes &&
    row.payload_json === json(record.payload) &&
    row.native_lineage_json === (record.nativeLineage === undefined ? null : json(record.nativeLineage))
  );
}
function acknowledgement(id: string | null, digest: string, record: QualityRecord | null) {
  return {
    id,
    digest,
    ...(record?.payload.kind === "candidate" ? { candidateDigest: qualityCandidateDigest(record) } : {}),
  };
}
function source(record: ReviewAnalysisRecord) {
  return qualitySourceSchema.parse({
    agentId: record.agentId,
    sessionId: record.sessionId,
    toolCallId: record.toolCallId,
    sequence: record.sequence,
    taskDepth: record.taskDepth,
  });
}
function envelope(payload: unknown): { permit: ReviewQualityPermit; result: unknown } {
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    Object.keys(payload).length !== 2 ||
    !("permit" in payload) ||
    !("result" in payload)
  )
    throw new Error("Final requires the host permit/result envelope");
  return payload as { permit: ReviewQualityPermit; result: unknown };
}

/** Private analysis storage; initial production purpose may derive separate authority, never publish by itself. */
export class ReviewQualityStore {
  constructor(
    readonly database: ParangDatabase,
    readonly now: () => number = Date.now,
  ) {}
  private clock(): number {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - retention - hour)
      throw new Error("Invalid host clock");
    return now;
  }
  private row(runId: string): RunRow {
    const row = this.database.sqlite
      .query<RunRow, [string]>("SELECT * FROM review_quality_runs WHERE run_id = ?")
      .get(runId);
    if (!row) throw new Error("Unknown quality run");
    return row;
  }
  private attempt(runId: string, attemptId: string): AttemptRow {
    const row = this.database.sqlite
      .query<AttemptRow, [string, string]>("SELECT * FROM review_quality_attempts WHERE run_id = ? AND attempt_id = ?")
      .get(runId, attemptId);
    if (!row) throw new Error("Unknown quality attempt");
    return row;
  }
  private records(runId: string): RecordRow[] {
    return this.database.sqlite
      .query<RecordRow, [string]>("SELECT * FROM review_quality_records WHERE run_id = ? ORDER BY sequence")
      .all(runId);
  }
  private terminal(
    runId: string,
    status: Exclude<ReviewQualityStatus, "RUNNING">,
    at: number,
    reason: string | null,
  ): void {
    this.database.sqlite
      .query(
        "UPDATE review_quality_runs SET status = ?, terminal_at = ?, purge_after = ?, reason = ? WHERE run_id = ? AND status = 'RUNNING'",
      )
      .run(status, at, at + retention, reason, runId);
    this.database.sqlite
      .query(
        "UPDATE review_quality_attempts SET state = 'invalidated' WHERE run_id = ? AND state IN ('issued', 'provisional')",
      )
      .run(runId);
  }
  private expire(at: number): void {
    this.database.transaction(() => {
      for (const run of this.database.sqlite
        .query<RunRow, [number]>("SELECT * FROM review_quality_runs WHERE status = 'RUNNING' AND deadline_at <= ?")
        .all(at))
        this.terminal(run.run_id, "INCOMPLETE", run.deadline_at, "deadline_expired");
    });
  }
  private active<T>(runId: string, operation: (run: RunRow, at: number) => T, replayTerminal = false): T {
    const at = this.clock();
    this.expire(at);
    try {
      return this.database.transaction(() => {
        const run = this.row(runId);
        if (run.purged_at !== null) throw new Error("Quality run records expired");
        if (!replayTerminal) this.running(run);
        if (run.status === "RUNNING" && this.clock() >= run.deadline_at)
          throw new Error("Quality run deadline expired");
        const result = operation(run, at);
        if (run.status === "RUNNING" && this.clock() >= run.deadline_at)
          throw new Error("Quality run deadline expired");
        return result;
      });
    } catch (error) {
      this.expire(this.clock());
      throw error;
    }
  }
  private running(run: RunRow): void {
    if (run.status !== "RUNNING") throw new Error(`Quality run is terminal: ${run.status}`);
  }
  private rooted(run: RunRow): void {
    if (!run.root_agent_id || !run.root_session_id) throw new Error("Native root is not bound");
  }
  /** Call once at exclusive host startup, not when constructing a per-request reader. */
  recover(): void {
    const at = this.clock();
    this.database.transaction(() => {
      for (const run of this.database.sqlite
        .query<RunRow, []>("SELECT * FROM review_quality_runs WHERE status = 'RUNNING'")
        .all())
        this.terminal(
          run.run_id,
          "INCOMPLETE",
          Math.min(at, run.deadline_at),
          at >= run.deadline_at ? "deadline_expired" : "host_interrupted",
        );
    });
  }
  createRun(input: {
    mode: "baseline" | "improved";
    snapshot: Omit<QualitySnapshot, "runId">;
    retryOf?: string;
    preparationStartedAt?: number;
    productionAdmission?: QualityProductionAdmission;
  }) {
    const at = this.clock();
    const admission =
      input.productionAdmission === undefined
        ? null
        : qualityProductionAdmissionSchema.parse(JSON.parse(json(input.productionAdmission, 65_536)));
    if (
      admission &&
      (input.mode !== "improved" ||
        input.retryOf !== undefined ||
        (input.preparationStartedAt !== undefined && input.preparationStartedAt !== admission.claimStartedAt))
    )
      throw new Error("Production requires a new improved run bound to the original job claim start");
    const startedAt =
      admission?.claimStartedAt ?? (input.preparationStartedAt === undefined ? at : input.preparationStartedAt);
    if (!Number.isSafeInteger(startedAt) || startedAt < 0 || startedAt > at)
      throw new Error("Preparation start must be a past or current host timestamp");
    const runId = randomUUID();
    const mode = z.enum(["baseline", "improved"]).parse(input.mode);
    json(input.snapshot, 1_048_576);
    const snapshot = qualitySnapshotSchema.parse({ ...input.snapshot, runId });
    const raw = json(snapshot, 1_048_576);
    const digest = canonicalDigest(snapshot);
    const admissionDigest = admission === null ? null : canonicalDigest({ snapshotDigest: digest, admission });
    this.expire(at);
    this.database.transaction(() => {
      if (admission) this.requireProductionClaim(snapshot, admission, at);
      if (
        input.retryOf !== undefined &&
        !["FAILED", "CANCELLED", "INCOMPLETE"].includes(this.row(input.retryOf).status)
      )
        throw new Error("Explicit retry requires a known failed, cancelled, or incomplete run");
      this.database.sqlite
        .query(`INSERT INTO review_quality_runs
        (run_id, mode, status, started_at, deadline_at, retry_of, snapshot_json, snapshot_digest, basis_digest, production_admission_digest)
        VALUES (?, ?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          runId,
          mode,
          startedAt,
          startedAt + hour,
          input.retryOf ?? null,
          raw,
          digest,
          sha256Hex("[]"),
          admissionDigest,
        );
      if (admission)
        this.database.sqlite
          .query(`INSERT INTO review_quality_production_admissions
        (quality_run_id, job_id, job_claim_token, evidence_epoch, snapshot_digest, admission_digest, admission_json, admitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            runId,
            admission.jobId,
            admission.jobClaimToken,
            admission.evidenceEpoch,
            digest,
            admissionDigest,
            json(admission, 65_536),
            at,
          );
      if (startedAt + hour <= at) this.terminal(runId, "INCOMPLETE", startedAt + hour, "deadline_expired");
    });
    return this.getRun(runId);
  }
  private requireProductionClaim(snapshot: QualitySnapshot, admission: QualityProductionAdmission, at: number): void {
    const owner = this.database.sqlite
      .query<
        {
          job_started_at: string;
          run_started_at: string;
          requested_at: string;
          request_epoch: string | null;
          lease_expires_at: string;
          repository_config: string;
          repository_policy: string | null;
        },
        [
          string,
          string,
          string,
          number,
          string,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          string,
          string,
          string,
        ]
      >(`
      SELECT job.started_at AS job_started_at, run.started_at AS run_started_at, job.lease_expires_at, job.requested_at, job.request_epoch,
        repository.review_config_id AS repository_config, repository.policy_digest AS repository_policy
      FROM review_jobs job JOIN review_runs run ON run.id = job.claim_token AND run.job_id = job.id
      JOIN repositories repository ON repository.id = job.repository_id AND repository.enabled = 1
      WHERE job.id = ? AND job.claim_token = ? AND job.repository_id = ? AND job.pull_request_number = ?
        AND job.head_sha = ? AND job.base_sha = ? AND job.review_config_id = ? AND job.policy_digest = ?
        AND job.evidence_epoch = ? AND job.request_epoch IS ? AND job.ci_fingerprint IS ?
        AND job.request_authority = ? AND job.observed_description_digest = ? AND job.projection_digest = ?
        AND job.state = 'RUNNING' AND run.state = 'RUNNING' AND run.finished_at IS NULL
        AND run.evidence_epoch = job.evidence_epoch AND run.request_epoch IS job.request_epoch
        AND run.ci_fingerprint IS job.ci_fingerprint
    `)
      .get(
        admission.jobId,
        admission.jobClaimToken,
        snapshot.repositoryId,
        snapshot.prNumber,
        snapshot.headSha,
        snapshot.baseSha,
        admission.reviewConfigId,
        admission.policyDigest,
        admission.evidenceEpoch,
        admission.requestEpoch ?? null,
        admission.ciFingerprint ?? null,
        admission.requestAuthority,
        admission.description.observedDescriptionDigest,
        admission.description.projectionDigest,
      );
    if (
      !owner ||
      (admission.requestAuthority === "manual" &&
        admission.manualRequestEpoch !== (owner.request_epoch ?? owner.requested_at)) ||
      Date.parse(owner.job_started_at) !== admission.claimStartedAt ||
      Date.parse(owner.run_started_at) !== admission.claimStartedAt ||
      !(Date.parse(owner.lease_expires_at) > at) ||
      owner.repository_config !== admission.reviewConfigId ||
      (owner.repository_policy !== null && owner.repository_policy !== admission.policyDigest)
    )
      throw new Error("Production admission does not match the current live job/run claim");
    const descriptionKey = makeDescriptionSnapshotKey({
      repositoryId: snapshot.repositoryId,
      pullRequestNumber: snapshot.prNumber,
      headSha: snapshot.headSha,
      baseSha: snapshot.baseSha,
      observedDescriptionDigest: admission.description.observedDescriptionDigest,
    });
    const description = this.database.sqlite
      .query<{ projection_digest: string }, [string, number, string, string, string]>(`
      SELECT projection_digest FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ?
        AND head_sha = ? AND base_sha = ? AND observed_description_digest = ?
    `)
      .get(
        snapshot.repositoryId,
        snapshot.prNumber,
        snapshot.headSha,
        snapshot.baseSha,
        admission.description.observedDescriptionDigest,
      );
    if (
      descriptionKey !== admission.description.descriptionSnapshotKey ||
      description?.projection_digest !== admission.description.projectionDigest
    )
      throw new Error("Production admission description binding is unavailable or mismatched");
    if (admission.requestAuthority === "assignment") {
      const request = this.database.sqlite
        .query<{ head_sha: string; request_epoch: string | null; cleared_at: string | null }, [string, number]>(
          "SELECT head_sha, request_epoch, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(snapshot.repositoryId, snapshot.prNumber);
      if (
        !admission.requestEpoch ||
        !request ||
        request.cleared_at !== null ||
        request.head_sha !== snapshot.headSha ||
        request.request_epoch !== admission.requestEpoch
      )
        throw new Error("Production reviewer assignment is no longer current");
    }
  }
  /** Called only from trusted native bootstrap identity observation, never from model arguments. */
  bindRoot(runId: string, root: { agentId: string; sessionId: string }): void {
    const agentId = identity.parse(root.agentId);
    const sessionId = identity.parse(root.sessionId);
    this.active(runId, (run) => {
      if (run.root_agent_id !== null && (run.root_agent_id !== agentId || run.root_session_id !== sessionId))
        throw new Error("Native root identity conflict");
      this.database.sqlite
        .query("UPDATE review_quality_runs SET root_agent_id = ?, root_session_id = ? WHERE run_id = ?")
        .run(agentId, sessionId, runId);
    });
  }
  appendRecord(
    input: ReviewAnalysisRecord,
    issueKind?: ReviewQualityAttemptKind,
  ): {
    id: string | null;
    digest: string;
    candidateDigest?: string;
    status: ReviewQualityStatus;
    permit?: ReviewQualityPermit;
  } {
    json(input, 2 * recordLimit + 4_096);
    const record = parseWire(input);
    const raw = json(record.payload);
    const digest = sha256Hex(raw);
    const lineageJson = record.nativeLineage === undefined ? null : json(record.nativeLineage);
    if (record.kind === "evidence" && lineageJson !== null) throw new Error("Evidence must not supply native lineage");
    if (record.sha256 !== digest || record.bytes !== Buffer.byteLength(raw))
      throw new Error("Native wire digest/byte mismatch");
    if (
      issueKind !== undefined &&
      (record.kind !== "control" ||
        record.payload === null ||
        typeof record.payload !== "object" ||
        Array.isArray(record.payload) ||
        (record.payload as { kind?: unknown }).kind !== issueKind)
    )
      throw new Error("Attempt control binding mismatch");
    const result = this.active(
      record.runId,
      (run, at) => {
        this.rooted(run);
        if (
          (record.taskDepth === 0) !==
            (record.agentId === run.root_agent_id && record.sessionId === run.root_session_id) ||
          (record.taskDepth > 0 &&
            (record.agentId === run.root_agent_id || record.sessionId === run.root_session_id)) ||
          (record.kind !== "evidence" && record.taskDepth !== 0)
        )
          throw new Error("Native record root identity mismatch");
        const existing = this.database.sqlite
          .query<RecordRow, [string, number, string, string]>(
            "SELECT * FROM review_quality_records WHERE run_id = ? AND (sequence = ? OR (session_id = ? AND tool_call_id = ?))",
          )
          .all(record.runId, record.sequence, record.sessionId, record.toolCallId);
        if (existing.length) {
          const prior = existing[0]!;
          if (existing.length !== 1 || !matches(prior, record)) throw new Error("Native record identity conflict");
          const existingAcknowledgement = {
            ...acknowledgement(
              prior.quality_id,
              prior.digest,
              prior.quality_json === null ? null : (JSON.parse(prior.quality_json) as QualityRecord),
            ),
            status: run.status,
          };
          return issueKind === undefined
            ? existingAcknowledgement
            : { ...existingAcknowledgement, permit: this.issueAttemptActive(run, at, issueKind, record.sequence) };
        }
        this.running(run);
        if (record.sequence !== run.record_count + 1) throw new Error("Native record sequence is not contiguous");
        if (
          run.record_count >= recordCountLimit ||
          run.record_bytes + record.bytes > runLimit ||
          run.lineage_bytes + (lineageJson === null ? 0 : Buffer.byteLength(lineageJson)) > runLimit
        )
          throw new Error("Quality record run limits exceeded");
        const scan = scanReviewSecrets({
          payload: record.payload,
          ...(record.nativeLineage === undefined ? {} : { nativeLineage: record.nativeLineage }),
        });
        if (scan.omissions.length) {
          try {
            this.database.transaction(() => {
              const omissionsJson = json(
                {
                  payloadBytes: record.bytes,
                  omissions: scan.omissions,
                  omissionLimitExceeded: scan.omissionLimitExceeded,
                  retainedCount: scan.omissions.length,
                },
                runLimit,
              );
              const audit = this.database.sqlite
                .query<{ count: number; bytes: number }, [string]>(
                  "SELECT count(*) AS count, COALESCE(sum(length(CAST(omissions_json AS BLOB)) + 4096), 0) AS bytes FROM review_quality_secret_omissions WHERE run_id = ?",
                )
                .get(record.runId)!;
              // Canonical source admission remains 64 MiB; audit has a separate
              // 64 MiB aggregate including a conservative 4 KiB identity/row allowance.
              if (
                run.record_count + audit.count >= recordCountLimit ||
                audit.bytes + Buffer.byteLength(omissionsJson) + 4_096 > runLimit
              )
                throw new Error("Quality omission audit run limits exceeded");
              this.database.sqlite
                .query(`INSERT INTO review_quality_secret_omissions
          (run_id, sequence, agent_id, session_id, tool_call_id, kind, payload_digest, omissions_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(
                  record.runId,
                  record.sequence,
                  record.agentId,
                  record.sessionId,
                  record.toolCallId,
                  record.kind,
                  digest,
                  omissionsJson,
                  at,
                );
            });
          } catch {
            // No success/repair escape hatch when even safe audit persistence fails.
            this.terminal(record.runId, "FAILED", at, "source_secret_omission_audit_failed");
            return null;
          }
          this.terminal(record.runId, "FAILED", at, "source_secret_omitted");
          return null;
        }
        if (
          record.kind === "control" &&
          !z
            .object({ kind: z.enum(["initial", "format_repair", "native_revision"]) })
            .strict()
            .safeParse(record.payload).success
        )
          throw new Error("Invalid native review control payload");
        const parsed = record.kind === "evidence" ? qualityEventPayloadSchema.safeParse(record.payload) : null;
        const quality: QualityRecord | null = parsed?.success
          ? {
              version: 1,
              id: qualityRecordId(run.run_id, source(record), parsed.data),
              source: source(record),
              payload: parsed.data,
            }
          : null;
        this.database.sqlite
          .query(`INSERT INTO review_quality_records
        (run_id, sequence, agent_id, session_id, tool_call_id, task_depth, kind, payload_json, native_lineage_json, digest, bytes, quality_id, quality_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            record.runId,
            record.sequence,
            record.agentId,
            record.sessionId,
            record.toolCallId,
            record.taskDepth,
            record.kind,
            raw,
            lineageJson,
            digest,
            record.bytes,
            quality?.id ?? null,
            quality ? json(quality, recordLimit + 4_096) : null,
          );
        const evidence = record.kind === "evidence";
        const basisDigest = evidence
          ? sha256Hex(
              JSON.stringify([
                run.basis_digest,
                record.sequence,
                record.agentId,
                record.sessionId,
                record.toolCallId,
                record.taskDepth,
                digest,
              ]),
            )
          : run.basis_digest;
        this.database.sqlite
          .query(`UPDATE review_quality_runs SET record_count = record_count + 1,
        record_bytes = record_bytes + ?, lineage_bytes = lineage_bytes + ?, basis_sequence = ?, basis_digest = ? WHERE run_id = ?`)
          .run(
            record.bytes,
            lineageJson === null ? 0 : Buffer.byteLength(lineageJson),
            evidence ? record.sequence : run.basis_sequence,
            basisDigest,
            record.runId,
          );
        if (evidence)
          this.database.sqlite
            .query(
              "UPDATE review_quality_attempts SET state = 'invalidated' WHERE run_id = ? AND state IN ('issued', 'provisional')",
            )
            .run(record.runId);
        const appendedAcknowledgement = {
          ...acknowledgement(quality?.id ?? null, digest, quality),
          status: run.status,
        };
        return issueKind === undefined
          ? appendedAcknowledgement
          : { ...appendedAcknowledgement, permit: this.issueAttemptActive(run, at, issueKind, record.sequence, true) };
      },
      true,
    );
    // Throw after the transaction commits: an omission is not an executed canonical receipt.
    if (result === null) throw new UnsafeReviewSecretError();
    return result;
  }
  /** A durable permit control exists only when its corresponding permit was issued. */
  appendPermitControl(input: ReviewAnalysisRecord, kind: ReviewQualityAttemptKind): ReviewQualityPermit {
    const result = this.appendRecord(input, kind);
    if (!result.permit) throw new Error("Permit control did not issue an attempt");
    return result.permit;
  }
  issueAttempt(runId: string, kind: ReviewQualityAttemptKind, controlSequence?: number): ReviewQualityPermit {
    z.enum(["initial", "format_repair", "native_revision"]).parse(kind);
    return this.active(runId, (run, at) => this.issueAttemptActive(run, at, kind, controlSequence), true);
  }
  private issueAttemptActive(
    run: RunRow,
    at: number,
    kind: ReviewQualityAttemptKind,
    controlSequence?: number,
    controlJustAppended = false,
  ): ReviewQualityPermit {
    const runId = run.run_id;
    this.rooted(run);
    if (controlSequence !== undefined) {
      const control = this.database.sqlite
        .query<RecordRow, [string, number]>("SELECT * FROM review_quality_records WHERE run_id = ? AND sequence = ?")
        .get(runId, controlSequence);
      if (
        !control ||
        control.kind !== "control" ||
        control.task_depth !== 0 ||
        control.agent_id !== run.root_agent_id ||
        control.session_id !== run.root_session_id ||
        JSON.parse(control.payload_json).kind !== kind
      )
        throw new Error("Attempt control binding mismatch");
      const issued = this.database.sqlite
        .query<AttemptRow, [string, number]>(
          "SELECT * FROM review_quality_attempts WHERE run_id = ? AND control_sequence = ?",
        )
        .get(runId, controlSequence);
      if (issued) return JSON.parse(issued.permit_json) as ReviewQualityPermit;
      if (!controlJustAppended && controlSequence !== run.record_count)
        throw new Error("Attempt control was superseded by native activity");
    }
    this.running(run);
    const prior = run.current_attempt_id ? this.attempt(runId, run.current_attempt_id) : null;
    if (kind === "initial" ? prior !== null : prior === null) throw new Error("Initial attempt is issued exactly once");
    if (kind === "format_repair") {
      if (run.repair_count >= 2 || prior!.basis_sequence !== run.basis_sequence)
        throw new Error("Format repair budget exhausted or evidence basis changed");
      if (prior!.state !== "rejected" || prior!.final_sequence === null || prior!.receipt_json === null)
        throw new Error("Format repair requires the immediately preceding rejected final receipt");
    }
    if (kind === "native_revision" && run.basis_sequence <= prior!.basis_sequence)
      throw new Error("Native revision requires actual new host evidence");
    if (
      kind === "native_revision" &&
      run.mode === "improved" &&
      !this.records(runId).some(
        (record) =>
          record.sequence > prior!.basis_sequence &&
          record.kind === "evidence" &&
          record.task_depth > 0 &&
          record.quality_json !== null,
      )
    )
      throw new Error("Improved native revision requires actual new worker evidence");

    const permit: ReviewQualityPermit = {
      runId,
      attemptId: randomUUID(),
      revisionId: kind === "format_repair" ? prior!.revision_id : randomUUID(),
      basisSequence: run.basis_sequence,
      basisDigest: run.basis_digest,
      snapshotDigest: run.snapshot_digest,
      rootAgentId: run.root_agent_id!,
      rootSessionId: run.root_session_id!,
      deadlineMs: run.deadline_at,
    };
    this.database.sqlite
      .query(
        "UPDATE review_quality_attempts SET state = 'invalidated' WHERE run_id = ? AND state IN ('issued', 'provisional')",
      )
      .run(runId);
    this.database.sqlite
      .query(`INSERT INTO review_quality_attempts
        (run_id, attempt_id, revision_id, kind, state, issued_at, basis_sequence, permit_json, control_sequence)
        VALUES (?, ?, ?, ?, 'issued', ?, ?, ?, ?)`)
      .run(
        runId,
        permit.attemptId,
        permit.revisionId,
        kind,
        at,
        run.basis_sequence,
        json(permit),
        controlSequence ?? null,
      );
    this.database.sqlite
      .query("UPDATE review_quality_runs SET current_attempt_id = ?, repair_count = repair_count + ? WHERE run_id = ?")
      .run(permit.attemptId, kind === "format_repair" ? 1 : 0, runId);
    return permit;
  }
  private conservation(run: RunRow, attempt: AttemptRow, result: unknown): QualityValidationError[] {
    if (attempt.kind === "initial") return [];
    try {
      const history = this.database.sqlite
        .query<AttemptRow, [string, string, string]>(
          `SELECT * FROM review_quality_attempts WHERE run_id = ? AND rowid <
          (SELECT rowid FROM review_quality_attempts WHERE run_id = ? AND attempt_id = ?) ORDER BY rowid`,
        )
        .all(run.run_id, run.run_id, attempt.attempt_id);
      if (
        history.some(
          (previous) =>
            previous.errors_json !== null &&
            (JSON.parse(previous.errors_json) as QualityValidationError[]).some(
              (error) => error.code === "meaning_not_conserved",
            ),
        )
      )
        throw new Error("An unrepairable semantic attempt cannot be bypassed with another permit or native revision");
      const relevant =
        run.mode === "baseline"
          ? history
          : attempt.kind === "format_repair"
            ? history.filter((previous) => previous.revision_id === attempt.revision_id)
            : history;
      const origin = relevant[0];
      if (
        !origin ||
        origin.final_sequence === null ||
        (attempt.kind === "format_repair" && origin.kind === "format_repair")
      )
        throw new Error("Submission has no original final meaning basis; unused permits cannot invent a first final");
      const records = this.records(run.run_id);
      const current = meaningDigest(run.mode, result);
      for (const previous of relevant) {
        if (previous.final_sequence === null) continue;
        const final = records.find((record) => record.sequence === previous.final_sequence);
        if (!final) throw new Error("Original final meaning basis is unavailable");
        const prior = meaningDigest(run.mode, envelope(JSON.parse(final.payload_json)).result);
        if ((attempt.kind === "format_repair" || run.mode === "baseline") && prior !== current) {
          if (
            !this.referenceRepairOnly(
              run,
              attempt,
              previous.attempt_id,
              envelope(JSON.parse(final.payload_json)).result,
              result,
            )
          )
            throw new Error("Format repair must conserve every known semantic field and array order");
        }
      }
      return [];
    } catch (error) {
      return [
        {
          code: "meaning_not_conserved",
          path: "final",
          message: error instanceof Error ? error.message : "Unrepairable final meaning",
        },
      ];
    }
  }
  /** Only host-guided replacement of wholly nonexistent stage references may alter a format repair. */
  private referenceRepairOnly(
    run: RunRow,
    attempt: AttemptRow,
    priorAttemptId: string,
    prior: unknown,
    current: unknown,
  ): boolean {
    if (run.mode !== "improved" || attempt.kind !== "format_repair") return false;
    try {
      const previous = qualityFinalSchema.parse(prior);
      const next = qualityFinalSchema.parse(current);
      const unchanged = (value: QualityFinal) => ({ ...value, initialStageIds: [], omissionStageIds: [] });
      if (canonicalDigest(unchanged(previous)) !== canonicalDigest(unchanged(next))) return false;
      const priorAttempt = this.attempt(run.run_id, priorAttemptId);
      const errors =
        priorAttempt.errors_json === null ? [] : (JSON.parse(priorAttempt.errors_json) as QualityValidationError[]);
      const guidance = this.referenceRepairGuidance(run.run_id, priorAttemptId, errors);
      if (guidance === undefined) return false;
      return (
        JSON.stringify(next.initialStageIds) === JSON.stringify(guidance.initialStageIds) &&
        JSON.stringify(next.omissionStageIds) === JSON.stringify(guidance.omissionStageIds)
      );
    } catch {
      return false;
    }
  }
  receiveAttempt(runId: string, attemptId: string, finalSequence: number): ReviewQualityReceipt {
    return this.active(
      runId,
      (run) => {
        this.rooted(run);
        const record = this.database.sqlite
          .query<RecordRow, [string, number]>("SELECT * FROM review_quality_records WHERE run_id = ? AND sequence = ?")
          .get(runId, finalSequence);
        if (!record || record.kind !== "final") throw new Error("Attempt requires a stored native final");
        const known = this.database.sqlite
          .query<AttemptRow, [string]>("SELECT * FROM review_quality_attempts WHERE attempt_id = ?")
          .get(attemptId);
        const unknownId = known === null;
        const attempt = this.attempt(runId, unknownId ? (run.current_attempt_id ?? attemptId) : attemptId);
        const payload = envelope(JSON.parse(record.payload_json));
        const permit = JSON.parse(attempt.permit_json) as ReviewQualityPermit;
        if (unknownId) {
          // Identify only the exact current permit minus its unknown ID. Never accept or rewrite it.
          if (
            payload.permit.attemptId !== attemptId ||
            canonicalDigest({ ...payload.permit, attemptId: permit.attemptId }) !== canonicalDigest(permit) ||
            attempt.state !== "issued" ||
            attempt.final_sequence !== null ||
            this.database.sqlite
              .query<{ present: number }, [string]>(
                `SELECT 1 AS present FROM review_quality_attempts AS a
                 JOIN review_quality_records AS r ON r.run_id = a.run_id AND r.sequence = a.final_sequence
                 WHERE json_extract(r.payload_json, '$.permit.attemptId') = ? LIMIT 1`,
              )
              .get(attemptId) !== null ||
            record.native_lineage_json === null ||
            this.lineage(run, JSON.parse(record.native_lineage_json) as NativeLineageReceipt).length !== 0
          )
            throw new Error("Unknown quality attempt");
          attemptId = attempt.attempt_id;
        }
        if (attempt.final_sequence !== null) {
          const prior = this.records(runId).find((item) => item.sequence === attempt.final_sequence)!;
          if (prior.payload_json !== record.payload_json || prior.native_lineage_json !== record.native_lineage_json)
            throw new ReviewQualityAttemptReusedError();
          return { ...(JSON.parse(attempt.receipt_json!) as ReviewQualityReceipt), state: attempt.state };
        }
        this.running(run);
        if (
          attempt.state !== "issued" ||
          run.current_attempt_id !== attemptId ||
          attempt.basis_sequence !== run.basis_sequence
        )
          throw new Error("Stale quality attempt or evidence basis");
        if (!unknownId && canonicalDigest(payload.permit) !== canonicalDigest(permit))
          throw new ReviewQualityPermitBindingError();
        if (
          permit.basisDigest !== run.basis_digest ||
          record.agent_id !== permit.rootAgentId ||
          record.session_id !== permit.rootSessionId ||
          record.task_depth !== 0 ||
          record.sequence <= permit.basisSequence
        )
          throw new Error("Final permit binding mismatch");
        const errors = [...(unknownId ? permitBindingErrors : []), ...this.conservation(run, attempt, payload.result)];
        const receipt: ReviewQualityReceipt = {
          attemptId,
          sequence: finalSequence,
          digest: record.digest,
          state: errors.length ? "rejected" : "provisional",
        };
        this.database.sqlite
          .query(
            "UPDATE review_quality_attempts SET state = ?, final_sequence = ?, receipt_json = ?, errors_json = ? WHERE run_id = ? AND attempt_id = ?",
          )
          .run(receipt.state, finalSequence, json(receipt), errors.length ? json(errors) : null, runId, attemptId);
        return receipt;
      },
      true,
    );
  }
  /** Persist the sole repairable permit error without accepting or normalizing the raw final. */
  rejectPermitBindingAttempt(runId: string, attemptId: string, finalSequence: number): ReviewQualityReceipt {
    return this.active(
      runId,
      (run) => {
        this.rooted(run);
        const attempt = this.attempt(runId, attemptId);
        const record = this.database.sqlite
          .query<RecordRow, [string, number]>("SELECT * FROM review_quality_records WHERE run_id = ? AND sequence = ?")
          .get(runId, finalSequence);
        if (!record || record.kind !== "final") throw new Error("Attempt requires a stored native final");
        this.running(run);
        if (
          attempt.state !== "issued" ||
          attempt.final_sequence !== null ||
          run.current_attempt_id !== attemptId ||
          attempt.basis_sequence !== run.basis_sequence
        )
          throw new Error("Stale quality attempt or evidence basis");
        const payload = envelope(JSON.parse(record.payload_json));
        const permit = JSON.parse(attempt.permit_json) as ReviewQualityPermit;
        if (
          payload.permit.attemptId !== attemptId ||
          canonicalDigest(payload.permit) === canonicalDigest(permit) ||
          permit.basisDigest !== run.basis_digest ||
          record.agent_id !== permit.rootAgentId ||
          record.session_id !== permit.rootSessionId ||
          record.task_depth !== 0 ||
          record.sequence <= permit.basisSequence
        )
          throw new Error("Final permit binding mismatch");
        const receipt: ReviewQualityReceipt = {
          attemptId,
          sequence: finalSequence,
          digest: record.digest,
          state: "rejected",
        };
        this.database.sqlite
          .query(
            "UPDATE review_quality_attempts SET state = 'rejected', final_sequence = ?, receipt_json = ?, errors_json = ? WHERE run_id = ? AND attempt_id = ?",
          )
          .run(finalSequence, json(receipt), json(permitBindingErrors), runId, attemptId);
        return receipt;
      },
      true,
    );
  }
  private lineage(run: RunRow, nativeLineage: NativeLineageReceipt): QualityValidationError[] {
    json(nativeLineage);
    const fail = (message: string): QualityValidationError[] => [
      { code: "native_binding", path: "nativeCompletion", message },
    ];
    const lineage = validateQualityNativeLineage(nativeLineage);
    if (!lineage.ok) return [...lineage.errors];
    if (nativeLineage.rootAgentId !== run.root_agent_id || nativeLineage.rootSessionId !== run.root_session_id)
      return fail("Native completion root mismatch");
    const attempts = nativeLineage.attempts;
    const records = this.records(run.run_id);
    for (const record of records) {
      if (record.task_depth === 0) continue;
      const attempt = attempts.find(
        (candidate) => candidate.agentId === record.agent_id && candidate.sessionId === record.session_id,
      );
      if (!attempt || record.kind !== "evidence" || !attempt.evidenceSequences.includes(record.sequence))
        return fail("Stored child record is missing native attempt provenance");
      let depth = 1;
      let owner = attempt;
      while (owner.ownerId !== run.root_agent_id) {
        const parent = attempts.find(
          (candidate) => candidate.agentId === owner.ownerId && candidate.sessionId === owner.ownerSessionId,
        );
        if (!parent || ++depth > attempts.length) return fail("Invalid native record ancestry");
        owner = parent;
      }
      if (depth !== record.task_depth) return fail("Stored task depth disagrees with native ancestry");
    }
    for (const attempt of attempts)
      for (const sequence of attempt.evidenceSequences) {
        const record = records[sequence - 1];
        if (
          !record ||
          record.kind !== "evidence" ||
          record.agent_id !== attempt.agentId ||
          record.session_id !== attempt.sessionId
        )
          return fail("Native evidence sequence is not present in the host ledger");
      }
    return [];
  }
  private validate(run: RunRow, final: RecordRow, nativeLineage: NativeLineageReceipt): QualityValidationError[] {
    try {
      const conservation = this.conservation(
        run,
        this.attempt(run.run_id, run.current_attempt_id!),
        envelope(JSON.parse(final.payload_json)).result,
      );
      if (conservation.length) return conservation;
      if (
        final.native_lineage_json !== null &&
        canonicalDigest(JSON.parse(final.native_lineage_json)) !== canonicalDigest(nativeLineage)
      )
        throw new Error("Native lineage differs from the stored final observation");
      const errors = this.lineage(run, nativeLineage);
      if (errors.length) return errors;
      const records = this.records(run.run_id);
      if (
        records.some(
          (record) =>
            record.kind === "evidence" &&
            record.quality_json === null &&
            !(
              run.mode === "baseline" &&
              z
                .strictObject({
                  observations: z
                    .array(
                      z.strictObject({
                        request: z.record(z.string(), z.unknown()),
                        digest: z.string().regex(/^[a-f0-9]{64}$/),
                        manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
                      }),
                    )
                    .min(1),
                })
                .safeParse(JSON.parse(record.payload_json)).success
            ),
        )
      )
        return [
          {
            code: "malformed_evidence",
            path: "records",
            message: "Unresolved malformed callback cannot be silently omitted or repaired by inference",
          },
        ];
      const payload = envelope(JSON.parse(final.payload_json));
      if (run.mode === "baseline") {
        if (!records.some((record) => record.kind === "evidence"))
          return [
            {
              code: "missing_evidence",
              path: "records",
              message: "Baseline completion requires observed evidence",
            },
          ];
        readBaselineNoPostBody(payload.result);
        return [];
      }
      const checked = validateQualityReview(
        JSON.parse(run.snapshot_json!),
        records.flatMap((record) =>
          record.quality_json === null ? [] : [JSON.parse(record.quality_json) as QualityRecord],
        ),
        payload.result,
        nativeLineage,
        source(wire(final)),
      );
      if (!checked.ok) return [...checked.errors];
      renderQualityReview(checked.value);
      if (run.production_admission_digest !== null) renderQualityPublicationReview(checked.value);
      return [];
    } catch (error) {
      return [
        {
          code: "invalid_submission",
          path: "final",
          message: error instanceof Error ? error.message : "Invalid final",
        },
      ];
    }
  }
  private provisional(run: RunRow, attemptId: string): RecordRow {
    this.rooted(run);
    const attempt = this.attempt(run.run_id, attemptId);
    if (
      run.current_attempt_id !== attemptId ||
      attempt.state !== "provisional" ||
      attempt.basis_sequence !== run.basis_sequence
    )
      throw new Error("Cannot validate a stale or non-provisional attempt");
    const final = this.records(run.run_id).find((record) => record.sequence === attempt.final_sequence);
    if (!final || final.sequence !== run.record_count) throw new Error("A later native record superseded this final");
    const permit = JSON.parse(attempt.permit_json) as ReviewQualityPermit;
    if (
      permit.basisDigest !== run.basis_digest ||
      canonicalDigest(envelope(JSON.parse(final.payload_json)).permit) !== canonicalDigest(permit)
    )
      throw new Error("Final permit basis binding mismatch");
    return final;
  }
  private reject(runId: string, attemptId: string, errors: QualityValidationError[]): void {
    this.database.sqlite
      .query(
        "UPDATE review_quality_attempts SET state = 'rejected', errors_json = ? WHERE run_id = ? AND attempt_id = ?",
      )
      .run(json(errors), runId, attemptId);
  }
  private unsafeDiagnostics(runId: string, at: number): QualityValidationError[] {
    // These are not a fresh native wire sequence. Never rewrite an existing
    // canonical record or forge an omission source to retain diagnostic text.
    this.terminal(runId, "FAILED", at, "source_secret_omitted");
    return [{ code: "source_secret_omitted", path: "$", message: "Credential-bearing review data was omitted" }];
  }
  /** Validate before the host sends an accepted ACK, leaving native work available for an explicit repair. */
  validateAttempt(
    runId: string,
    attemptId: string,
    nativeLineage: NativeLineageReceipt,
  ): { ok: true } | { ok: false; errors: QualityValidationError[] } {
    return this.active(runId, (run, at) => {
      const final = this.provisional(run, attemptId);
      json(nativeLineage);
      if (scanReviewSecrets(nativeLineage).omissions.length)
        return { ok: false as const, errors: this.unsafeDiagnostics(runId, at) };
      const errors = this.validate(run, final, nativeLineage);
      if (errors.length) {
        if (scanReviewSecrets(errors).omissions.length)
          return { ok: false as const, errors: this.unsafeDiagnostics(runId, at) };
        this.reject(runId, attemptId, errors);
        return { ok: false as const, errors };
      }
      return { ok: true as const };
    });
  }
  recordAttemptRejection(runId: string, attemptId: string, errors: readonly QualityValidationError[]): void {
    json(errors);
    const checked = z
      .array(
        z.strictObject({
          code: z.string().min(1).max(128),
          path: z.string().max(1024),
          message: z.string().min(1).max(4096),
        }),
      )
      .min(1)
      .max(8192)
      .safeParse(errors);
    if (!checked.success) throw new Error("Invalid review attempt diagnostics");
    const omitted = this.active(runId, (run, at) => {
      this.provisional(run, attemptId);
      if (scanReviewSecrets(checked.data).omissions.length) {
        this.unsafeDiagnostics(runId, at);
        return true;
      }
      this.reject(runId, attemptId, checked.data);
      return false;
    });
    if (omitted) throw new UnsafeReviewSecretError();
  }
  /**
   * The runner verifies corpus/CI/assignment evidence asynchronously, then supplies a synchronous exact-binding gate.
   * Its mandatory callback returns void or throws; no model flags, constructor fallback or asynchronous approval can seal.
   */
  seal(
    runId: string,
    attemptId: string,
    nativeCompletion: ReviewAnalysisCompletion,
    verifyEvidence: (input: QualityEvidenceVerificationInput) => void,
  ): { ok: true; value: ReviewQualityResult } | { ok: false; errors: QualityValidationError[] } {
    return this.active(runId, (run, at) => {
      const final = this.provisional(run, attemptId);
      const payload = envelope(JSON.parse(final.payload_json));
      const finalJson = json(payload.result);
      let completionJson = "";
      let errors: QualityValidationError[];
      try {
        completionJson = json(nativeCompletion, 3 * recordLimit + 4_096);
        const completion = JSON.parse(completionJson) as ReviewAnalysisCompletion;
        if (scanReviewSecrets(completion).omissions.length)
          return { ok: false as const, errors: this.unsafeDiagnostics(runId, at) };
        const sessions = new Set([
          run.root_session_id!,
          ...completion.nativeLineage.attempts.map((attempt) => attempt.sessionId),
        ]);
        if (
          completion.runId !== runId ||
          completion.recordCount !== run.record_count ||
          !matches(final, parseWire(completion.final)) ||
          !Array.isArray(completion.sessionIds) ||
          new Set(completion.sessionIds).size !== completion.sessionIds.length ||
          completion.sessionIds.length !== sessions.size ||
          completion.sessionIds.some((id) => !sessions.has(id))
        )
          throw new Error("Native completion does not match the exact stored records and session coverage");
        errors = this.validate(run, final, completion.nativeLineage);
        if (!errors.length)
          this.database.transaction(() => {
            if (typeof verifyEvidence !== "function")
              throw new Error("A synchronous evidence verifier is required to seal");
            const data = {
              snapshot: JSON.parse(run.snapshot_json!) as QualitySnapshot,
              records: this.records(runId).map(wire),
              final: JSON.parse(finalJson) as unknown,
              nativeCompletion: completion,
            };
            const bindingDigest = qualityEvidenceBindingDigest(data);
            const input: QualityEvidenceVerificationInput = { ...data, bindingDigest };
            freezeVerificationInput(input);
            const returned: unknown = verifyEvidence(input);
            if (
              returned !== null &&
              (typeof returned === "object" || typeof returned === "function") &&
              typeof (returned as { then?: unknown }).then === "function"
            ) {
              if (returned instanceof Promise) void returned.catch(() => {});
              throw new Error("Evidence verification must be synchronous; thenables are forbidden");
            }
            if (returned !== undefined) throw new Error("Evidence verifier must return void, not an approval flag");
            if (input.bindingDigest !== bindingDigest || qualityEvidenceBindingDigest(input) !== bindingDigest)
              throw new Error("Evidence verification input was mutated");
            if (json(this.row(runId)) !== json(run))
              throw new Error("Quality run changed during evidence verification");
            this.provisional(this.row(runId), attemptId);
          });
      } catch (error) {
        errors = [
          {
            code: "invalid_submission",
            path: "final",
            message: error instanceof Error ? error.message : "Invalid final",
          },
        ];
      }
      if (errors.length) {
        if (scanReviewSecrets(errors).omissions.length)
          return { ok: false as const, errors: this.unsafeDiagnostics(runId, at) };
        this.reject(runId, attemptId, errors);
        return { ok: false as const, errors };
      }
      let body: string;
      let displayedFindingIds: readonly string[] = [];
      let sourceCandidateIds: readonly string[] = [];
      if (run.mode === "baseline") body = readBaselineNoPostBody(payload.result);
      else {
        const checked = validateQualityReview(
          JSON.parse(run.snapshot_json!),
          this.getRecords(runId).qualityRecords,
          payload.result,
          (JSON.parse(completionJson) as ReviewAnalysisCompletion).nativeLineage,
          source(wire(final)),
        );
        if (!checked.ok) throw new Error("Quality graph changed before rendering");
        const rendered = renderQualityReview(checked.value);
        body = rendered.body;
        displayedFindingIds = rendered.displayedFindingIds;
        sourceCandidateIds = rendered.sourceCandidateIds;
      }
      if (scanReviewSecrets(body).omissions.length)
        return { ok: false as const, errors: this.unsafeDiagnostics(runId, at) };
      const bodyDigest = sha256Hex(body);
      const digest = sha256Hex(
        JSON.stringify([
          run.snapshot_digest,
          run.basis_digest,
          attemptId,
          finalJson,
          completionJson,
          bodyDigest,
          displayedFindingIds,
          sourceCandidateIds,
        ]),
      );
      this.database.sqlite
        .query(`INSERT INTO review_quality_results
        (run_id, attempt_id, sealed_at, final_json, native_completion_json, body, body_digest,
          displayed_finding_ids_json, source_candidate_ids_json, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          runId,
          attemptId,
          at,
          finalJson,
          completionJson,
          body,
          bodyDigest,
          JSON.stringify(displayedFindingIds),
          JSON.stringify(sourceCandidateIds),
          digest,
        );
      this.terminal(runId, "SEALED_NO_POST", at, null);
      this.database.sqlite
        .query("UPDATE review_quality_attempts SET state = 'sealed' WHERE run_id = ? AND attempt_id = ?")
        .run(runId, attemptId);
      this.database.sqlite
        .query("UPDATE review_quality_runs SET result_digest = ? WHERE run_id = ?")
        .run(digest, runId);
      return {
        ok: true as const,
        value: {
          runId,
          attemptId,
          sealedAt: at,
          final: JSON.parse(finalJson),
          nativeCompletion: JSON.parse(completionJson) as ReviewAnalysisCompletion,
          digest,
          body,
          bodyDigest,
          displayedFindingIds,
          sourceCandidateIds,
        },
      };
    });
  }
  private usage(run: RunRow, usage: ReviewQualityUsage): void {
    if (run.purged_at !== null) throw new Error("Purged quality usage is immutable");
    const prior = run.usage_json === null ? null : (JSON.parse(run.usage_json) as ReviewQualityUsage);
    for (const field of ["inputTokens", "outputTokens", "costUsd"] as const) {
      const previous = prior?.[field];
      const next = usage[field];
      if (previous !== null && previous !== undefined && next !== null && next < previous)
        throw new Error("Host cumulative usage cannot decrease");
    }
    this.database.sqlite
      .query("UPDATE review_quality_runs SET usage_json = ? WHERE run_id = ?")
      .run(json(usage), run.run_id);
  }
  /** Late host accounting may enrich a terminal run but never alter its seal or retention clock. */
  recordUsage(runId: string, usage: ReviewQualityUsage): void {
    const parsed = usageSchema.parse(usage);
    this.expire(this.clock());
    this.database.transaction(() => {
      this.usage(this.row(runId), parsed);
    });
  }
  finish(
    runId: string,
    status: "FAILED" | "CANCELLED" | "INCOMPLETE",
    reason: string,
    usage?: ReviewQualityUsage,
  ): void {
    z.enum(["FAILED", "CANCELLED", "INCOMPLETE"]).parse(status);
    z.string().min(1).max(1_024).parse(reason);
    const parsed = usage === undefined ? undefined : usageSchema.parse(usage);
    this.active(runId, (run, at) => {
      if (parsed !== undefined) this.usage(run, parsed);
      if (scanReviewSecrets(reason).omissions.length) {
        this.unsafeDiagnostics(runId, at);
        return;
      }
      this.terminal(runId, status, at, reason);
    });
  }
  getRun(runId: string) {
    this.expire(this.clock());
    const run = this.row(runId);
    return {
      runId: run.run_id,
      mode: run.mode,
      status: run.status,
      startedAt: run.started_at,
      deadlineMs: run.deadline_at,
      terminalAt: run.terminal_at,
      purgeAfter: run.purge_after,
      purgedAt: run.purged_at,
      retryOf: run.retry_of,
      snapshot: run.snapshot_json === null ? null : (JSON.parse(run.snapshot_json) as QualitySnapshot),
      snapshotDigest: run.snapshot_digest,
      root: run.root_agent_id === null ? null : { agentId: run.root_agent_id, sessionId: run.root_session_id! },
      basisSequence: run.basis_sequence,
      basisDigest: run.basis_digest,
      recordCount: run.record_count,
      recordBytes: run.record_bytes,
      repairCount: run.repair_count,
      currentAttemptId: run.current_attempt_id,
      reason: run.reason,
      usage: run.usage_json === null ? null : (JSON.parse(run.usage_json) as ReviewQualityUsage),
      resultDigest: run.result_digest,
    };
  }
  getRecords(runId: string): {
    records: ReviewAnalysisRecord[];
    qualityRecords: QualityRecord[];
    secretOmissions: ReviewQualitySecretOmission[];
  } {
    this.getRun(runId);
    const records = this.records(runId);
    return {
      records: records.map(wire),
      qualityRecords: records.flatMap((record) =>
        record.quality_json === null ? [] : [JSON.parse(record.quality_json) as QualityRecord],
      ),
      secretOmissions: this.database.sqlite
        .query<SecretOmissionRow, [string]>(
          "SELECT * FROM review_quality_secret_omissions WHERE run_id = ? ORDER BY sequence",
        )
        .all(runId)
        .map((record) => ({
          runId: record.run_id,
          sequence: record.sequence,
          agentId: record.agent_id,
          sessionId: record.session_id,
          toolCallId: record.tool_call_id,
          kind: record.kind,
          payloadDigest: record.payload_digest,
          ...(JSON.parse(record.omissions_json) as Pick<
            ReviewQualitySecretOmission,
            "payloadBytes" | "omissions" | "omissionLimitExceeded" | "retainedCount"
          >),
          createdAt: record.created_at,
        })),
    };
  }

  /** Bounded host-issued IDs for the sole stage-reference format-repair path. */
  referenceRepairGuidance(runId: string, attemptId: string, errors: readonly QualityValidationError[]) {
    const eligible =
      errors.some((error) => error.code === "reference_missing") &&
      errors.some((error) => error.code === "initial_coverage" || error.code === "omission_coverage");
    if (!eligible) return undefined;
    const run = this.getRun(runId);
    const snapshot = run.snapshot!;
    const attempt = this.attempt(runId, attemptId);
    if (attempt.final_sequence === null) return undefined;
    const final = this.records(runId).find((record) => record.sequence === attempt.final_sequence);
    if (!final) return undefined;
    const previous = qualityFinalSchema.safeParse(envelope(JSON.parse(final.payload_json)).result);
    if (!previous.success) return undefined;
    const lineage =
      final.native_lineage_json === null
        ? undefined
        : validateQualityNativeLineage(JSON.parse(final.native_lineage_json));
    if (!lineage?.ok) return undefined;
    const completed = new Set(
      lineage.value.attempts
        .filter((attempt) => attempt.status === "completed")
        .map((attempt) => JSON.stringify([attempt.agentId, attempt.sessionId])),
    );
    const stages = this.getRecords(runId).qualityRecords.filter(
      (record): record is QualityRecord & { payload: Extract<QualityRecord["payload"], { kind: "stage" }> } =>
        record.payload.kind === "stage" &&
        record.payload.scope.every((scope) => snapshot.scope.includes(scope)) &&
        record.source.taskDepth > 0 &&
        completed.has(JSON.stringify([record.source.agentId, record.source.sessionId])),
    );
    const ids = (stage: "initial" | "omission") =>
      stages
        .filter((record) => record.payload.stage === stage)
        .map((record) => record.id)
        .slice(0, 128);
    const initialStageIds = ids("initial"),
      omissionStageIds = ids("omission");
    const stageIds = new Set(stages.map((record) => record.id));
    const covers = (stage: "initial" | "omission", values: readonly string[]) => {
      const covered = new Set(
        stages
          .filter((record) => record.payload.stage === stage && values.includes(record.id))
          .flatMap((record) => record.payload.scope),
      );
      return snapshot.scope.every((scope) => covered.has(scope));
    };
    if (
      !initialStageIds.length ||
      !omissionStageIds.length ||
      !covers("initial", initialStageIds) ||
      !covers("omission", omissionStageIds) ||
      !previous.data.initialStageIds.every((id) => !stageIds.has(id)) ||
      !previous.data.omissionStageIds.every((id) => !stageIds.has(id))
    )
      return undefined;
    return { kind: "reference_repair" as const, initialStageIds, omissionStageIds };
  }
  getAttempts(runId: string) {
    this.getRun(runId);
    return this.database.sqlite
      .query<AttemptRow, [string]>("SELECT * FROM review_quality_attempts WHERE run_id = ? ORDER BY issued_at, rowid")
      .all(runId)
      .map((attempt) => ({
        permit: JSON.parse(attempt.permit_json) as ReviewQualityPermit,
        kind: attempt.kind,
        state: attempt.state,
        receipt: attempt.receipt_json === null ? null : (JSON.parse(attempt.receipt_json) as ReviewQualityReceipt),
        errors: attempt.errors_json === null ? [] : (JSON.parse(attempt.errors_json) as QualityValidationError[]),
      }));
  }
  getResult(runId: string): ReviewQualityResult | null {
    this.getRun(runId);
    const row = this.database.sqlite
      .query<ResultRow, [string]>("SELECT * FROM review_quality_results WHERE run_id = ?")
      .get(runId);
    return row
      ? {
          runId,
          attemptId: row.attempt_id,
          sealedAt: row.sealed_at,
          final: JSON.parse(row.final_json),
          nativeCompletion: JSON.parse(row.native_completion_json) as ReviewAnalysisCompletion,
          digest: row.digest,
          body: row.body,
          bodyDigest: row.body_digest,
          displayedFindingIds: JSON.parse(row.displayed_finding_ids_json) as string[],
          sourceCandidateIds: JSON.parse(row.source_candidate_ids_json) as string[],
        }
      : null;
  }
  /** Re-derive from the initial private admission, never from caller authority or current worker liveness. */
  readProductionAdmission(runId: string, expectedSealDigest: string): QualityProductionAdmission | null {
    return this.database.transaction(() => {
      if (!this.readPublicationAuthority(runId, expectedSealDigest)) return null;
      const row = this.database.sqlite
        .query<{ admission_json: string | null }, [string]>(
          "SELECT admission_json FROM review_quality_production_admissions WHERE quality_run_id = ? AND purged_at IS NULL",
        )
        .get(runId);
      return row?.admission_json ? qualityProductionAdmissionSchema.parse(JSON.parse(row.admission_json)) : null;
    });
  }
  readPublicationAuthority(runId: string, expectedSealDigest: string): PublishedQualityAuthority | null {
    if (!/^[a-f0-9]{64}$/.test(expectedSealDigest)) return null;
    return this.database.transaction(() => {
      try {
        const run = this.row(runId);
        if (
          run.mode !== "improved" ||
          run.status !== "SEALED_NO_POST" ||
          run.purged_at !== null ||
          !run.production_admission_digest ||
          run.result_digest !== expectedSealDigest ||
          !run.snapshot_json
        )
          return null;
        const admitted = this.database.sqlite
          .query<ProductionAdmissionRow, [string]>(
            "SELECT * FROM review_quality_production_admissions WHERE quality_run_id = ?",
          )
          .get(runId);
        if (!admitted?.admission_json || admitted.purged_at !== null) return null;
        const admission = qualityProductionAdmissionSchema.parse(JSON.parse(admitted.admission_json));
        const snapshot = qualitySnapshotSchema.parse(JSON.parse(run.snapshot_json));
        const admissionDigest = canonicalDigest({ snapshotDigest: run.snapshot_digest, admission });
        if (
          snapshot.runId !== runId ||
          canonicalDigest(snapshot) !== run.snapshot_digest ||
          admitted.snapshot_digest !== run.snapshot_digest ||
          admitted.admission_digest !== admissionDigest ||
          run.production_admission_digest !== admissionDigest ||
          admitted.job_id !== admission.jobId ||
          admitted.job_claim_token !== admission.jobClaimToken ||
          admitted.evidence_epoch !== admission.evidenceEpoch ||
          admission.claimStartedAt !== run.started_at ||
          run.deadline_at !== run.started_at + hour ||
          admission.description.descriptionSnapshotKey !==
            makeDescriptionSnapshotKey({
              repositoryId: snapshot.repositoryId,
              pullRequestNumber: snapshot.prNumber,
              headSha: snapshot.headSha,
              baseSha: snapshot.baseSha,
              observedDescriptionDigest: admission.description.observedDescriptionDigest,
            })
        )
          return null;
        const result = this.database.sqlite
          .query<ResultRow, [string]>("SELECT * FROM review_quality_results WHERE run_id = ?")
          .get(runId);
        if (
          !result ||
          result.digest !== expectedSealDigest ||
          result.attempt_id !== run.current_attempt_id ||
          result.sealed_at !== run.terminal_at ||
          result.sealed_at >= run.deadline_at ||
          result.sealed_at < run.started_at
        )
          return null;
        const attempt = this.attempt(runId, result.attempt_id);
        const records = this.records(runId);
        const final = records.find((record) => record.sequence === attempt.final_sequence);
        const completion = JSON.parse(result.native_completion_json) as ReviewAnalysisCompletion;
        if (
          attempt.state !== "sealed" ||
          !final ||
          final.kind !== "final" ||
          final.sequence !== run.record_count ||
          records.length !== run.record_count ||
          completion.runId !== runId ||
          completion.recordCount !== run.record_count ||
          !matches(final, parseWire(completion.final)) ||
          attempt.basis_sequence !== run.basis_sequence
        )
          return null;
        let basisDigest = sha256Hex("[]");
        let basisSequence = 0;
        let bytes = 0;
        for (const [index, record] of records.entries()) {
          if (
            record.sequence !== index + 1 ||
            record.digest !== sha256Hex(record.payload_json) ||
            record.bytes !== Buffer.byteLength(record.payload_json)
          )
            return null;
          bytes += record.bytes;
          if (record.kind !== "evidence") continue;
          const payload = qualityEventPayloadSchema.parse(JSON.parse(record.payload_json));
          const observed = source(wire(record));
          const typed = { version: 1, id: qualityRecordId(runId, observed, payload), source: observed, payload };
          if (
            record.quality_id !== typed.id ||
            !record.quality_json ||
            canonicalDigest(JSON.parse(record.quality_json)) !== canonicalDigest(typed)
          )
            return null;
          basisSequence = record.sequence;
          basisDigest = sha256Hex(
            JSON.stringify([
              basisDigest,
              record.sequence,
              record.agent_id,
              record.session_id,
              record.tool_call_id,
              record.task_depth,
              record.digest,
            ]),
          );
        }
        const permit = JSON.parse(attempt.permit_json) as ReviewQualityPermit;
        const payload = envelope(JSON.parse(final.payload_json));
        if (
          basisDigest !== run.basis_digest ||
          basisSequence !== run.basis_sequence ||
          bytes !== run.record_bytes ||
          canonicalDigest(payload.permit) !== canonicalDigest(permit) ||
          permit.runId !== runId ||
          permit.attemptId !== result.attempt_id ||
          permit.revisionId !== attempt.revision_id ||
          permit.snapshotDigest !== run.snapshot_digest ||
          permit.basisDigest !== basisDigest ||
          permit.basisSequence !== basisSequence ||
          permit.deadlineMs !== run.deadline_at ||
          permit.rootAgentId !== run.root_agent_id ||
          permit.rootSessionId !== run.root_session_id ||
          json(payload.result) !== result.final_json ||
          this.validate(run, final, completion.nativeLineage).length
        )
          return null;
        const sessions = new Set([
          run.root_session_id,
          ...completion.nativeLineage.attempts.map((item) => item.sessionId),
        ]);
        if (
          new Set(completion.sessionIds).size !== completion.sessionIds.length ||
          completion.sessionIds.length !== sessions.size ||
          completion.sessionIds.some((id) => !sessions.has(id))
        )
          return null;
        const checked = validateQualityReview(
          snapshot,
          records.filter((record) => record.quality_json !== null).map((record) => JSON.parse(record.quality_json!)),
          payload.result,
          completion.nativeLineage,
          source(wire(final)),
        );
        if (!checked.ok) return null;
        const rendered = renderQualityReview(checked.value);
        const displayed = JSON.parse(result.displayed_finding_ids_json) as string[];
        const candidates = JSON.parse(result.source_candidate_ids_json) as string[];
        if (
          rendered.body !== result.body ||
          rendered.digest !== result.body_digest ||
          sha256Hex(result.body) !== result.body_digest ||
          json(rendered.displayedFindingIds) !== json(displayed) ||
          json(rendered.sourceCandidateIds) !== json(candidates) ||
          sha256Hex(
            JSON.stringify([
              run.snapshot_digest,
              run.basis_digest,
              result.attempt_id,
              result.final_json,
              result.native_completion_json,
              result.body_digest,
              displayed,
              candidates,
            ]),
          ) !== expectedSealDigest
        )
          return null;
        const publication = renderQualityPublicationReview(checked.value);
        const authority = publishedQualityAuthoritySchema.parse({
          qualityRunId: runId,
          sealDigest: result.digest,
          snapshotDigest: run.snapshot_digest,
          admissionDigest,
          body: publication.body,
          bodyDigest: publication.digest,
          identity: {
            channel: "review",
            repositoryId: snapshot.repositoryId,
            pullRequestNumber: snapshot.prNumber,
            headSha: snapshot.headSha,
            baseSha: snapshot.baseSha,
            verdict: checked.value.final.verdict,
            evidenceEpoch: admission.evidenceEpoch,
            reviewConfigId: admission.reviewConfigId,
            policyDigest: admission.policyDigest,
            ...admission.description,
            ...(admission.requestEpoch === undefined ? {} : { requestEpoch: admission.requestEpoch }),
            ...(admission.ciFingerprint === undefined ? {} : { ciFingerprint: admission.ciFingerprint }),
          },
          owner: { jobId: admission.jobId, jobClaimToken: admission.jobClaimToken, jobEpoch: admission.evidenceEpoch },
          publicationTarget: admission.publicationTarget,
          viewerLogin: admission.admittedViewerLogin,
          ...(admission.commentReason === undefined ? {} : { commentReason: admission.commentReason }),
        });
        freezeVerificationInput(authority);
        return authority as PublishedQualityAuthority;
      } catch {
        return null;
      }
    });
  }
  purgeExpired(): number {
    const at = this.clock();
    this.expire(at);
    return this.database.transaction(() => {
      const runs = this.database.sqlite
        .query<{ run_id: string }, [number]>(
          "SELECT run_id FROM review_quality_runs WHERE status <> 'RUNNING' AND purge_after <= ? AND purged_at IS NULL",
        )
        .all(at);
      for (const { run_id: runId } of runs) {
        this.database.sqlite
          .query(`UPDATE review_quality_runs SET purged_at = ?, snapshot_json = NULL,
          root_agent_id = NULL, root_session_id = NULL, current_attempt_id = NULL, reason = NULL, usage_json = NULL WHERE run_id = ?`)
          .run(at, runId);
        this.database.sqlite
          .query(`UPDATE review_quality_production_admissions SET admission_json = NULL, purged_at = ?
          WHERE quality_run_id = ? AND purged_at IS NULL`)
          .run(at, runId);
        this.database.sqlite.query("DELETE FROM review_quality_results WHERE run_id = ?").run(runId);
        this.database.sqlite.query("DELETE FROM review_quality_attempts WHERE run_id = ?").run(runId);
        this.database.sqlite.query("DELETE FROM review_quality_records WHERE run_id = ?").run(runId);
        this.database.sqlite.query("DELETE FROM review_quality_secret_omissions WHERE run_id = ?").run(runId);
      }
      return runs.length;
    });
  }
}
