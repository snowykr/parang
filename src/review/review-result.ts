import { z } from "zod/v4";
import { canonicalJsonSha256, type JsonValue } from "../contracts/canonical.js";
import type { NativeAttemptReceipt, NativeLineageReceipt } from "../runtime/review-native-lineage.js";

const MAX_RECORDS = 8_192;
const text = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, "Must not be blank");
const identity = text.max(256);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const integer = z.number().int().safe().positive();
const ids = z.array(identity).max(MAX_RECORDS);
const scopes = z.array(text.max(1_024)).min(1).max(MAX_RECORDS);
const repositoryPath = text.refine(
  (value) =>
    !value.startsWith("/") &&
    !value.includes("\0") &&
    !value.split("/").some((part) => part === ".." || part === "." || part === ""),
  "Expected an exact repository-relative path",
);

export const qualityLocationSchema = z
  .strictObject({
    sha,
    path: repositoryPath,
    lineStart: integer,
    lineEnd: integer,
  })
  .refine((value) => value.lineEnd >= value.lineStart, "Line range is reversed");

/** Host projection of the immutable corpus. Commit IDs must not include arbitrary blob/tree IDs. */
export const qualitySnapshotSchema = z.strictObject({
  version: z.literal(1),
  runId: identity,
  repositoryId: text.max(1_024),
  prNumber: integer,
  headSha: sha,
  baseSha: sha,
  mergeBaseSha: sha,
  corpusDigest: digest,
  allowedCommitIds: z.array(sha).min(1),
  scope: scopes,
});

/** Only the trusted ReviewAnalysisRecord callback may supply these fields. */
export const qualitySourceSchema = z.strictObject({
  agentId: identity,
  sessionId: identity,
  toolCallId: identity,
  sequence: integer,
  taskDepth: z.number().int().safe().min(0).max(256),
});

export const qualityEvidenceSourceSchema = z.discriminatedUnion("kind", [
  qualityLocationSchema.safeExtend({ kind: z.literal("code") }),
  z.strictObject({ kind: z.literal("history"), sha, path: repositoryPath.optional() }),
  z.strictObject({ kind: z.literal("ci"), sha }),
]);

export const qualityCandidatePayloadSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("candidate"),
  localKey: identity,
  location: qualityLocationSchema,
  title: text,
  failureCondition: text,
  impact: text,
  evidenceIds: ids.min(1),
  counterevidenceIds: ids,
});
export const qualityEvidencePayloadSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("evidence"),
  localKey: identity,
  source: qualityEvidenceSourceSchema,
  observation: text,
});
export const qualityStagePayloadSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("stage"),
  stage: z.enum(["initial", "omission"]),
  scope: scopes,
  evidenceIds: ids.min(1),
});
export const qualityVerificationPayloadSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("verification"),
  candidateId: identity,
  candidateDigest: digest,
  reconsidersDispositionId: identity.optional(),
  outcome: z.enum(["agrees", "refutes", "unresolved"]),
  evidenceIds: ids.min(1),
  counterevidenceIds: ids,
  rationale: text,
});
export const qualityDispositionPayloadSchema = z
  .strictObject({
    version: z.literal(1),
    kind: z.literal("disposition"),
    candidateId: identity,
    state: z.enum(["accepted", "refuted", "unresolved", "duplicate_of"]),
    duplicateOf: identity.optional(),
    supersedesDispositionId: identity.optional(),
    evidenceIds: ids,
    counterevidenceIds: ids,
    verificationIds: ids,
    rationale: text,
  })
  .refine(
    (value) => (value.state === "duplicate_of") === (value.duplicateOf !== undefined),
    "Only duplicate_of requires a duplicateOf candidate ID",
  );

/** Model-authored semantic claims, not native completion or truth certificates. */
export const qualityEventPayloadSchema = z.discriminatedUnion("kind", [
  qualityCandidatePayloadSchema,
  qualityEvidencePayloadSchema,
  qualityStagePayloadSchema,
  qualityVerificationPayloadSchema,
  qualityDispositionPayloadSchema,
]);
export const qualityRecordSchema = z.strictObject({
  version: z.literal(1),
  id: identity,
  source: qualitySourceSchema,
  payload: qualityEventPayloadSchema,
});
const qualityAxisSchema = z.enum(["A1", "A2", "A3", "A4", "A5"]);
const qualityAxisCoverageSchema = z.strictObject({ summary: text });
export const qualityFindingSchema = z.strictObject({
  id: identity,
  axis: qualityAxisSchema,
  sourceCandidateIds: ids.min(1),
  location: qualityLocationSchema,
  title: text,
  failureCondition: text,
  impact: text,
  correction: text,
  evidenceIds: ids.min(1),
  counterevidenceIds: ids,
  verificationIds: ids.min(1),
  severity: z.enum(["P0", "P1", "P2", "P3"]),
  severityRationale: text,
  blocking: z.boolean(),
  blockingRationale: text,
});
export const qualityFinalSchema = z.strictObject({
  version: z.literal(1),
  runId: identity,
  repositoryId: text.max(1_024),
  prNumber: integer,
  headSha: sha,
  baseSha: sha,
  mergeBaseSha: sha,
  corpusDigest: digest,
  verdict: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
  summary: text,
  verificationSummary: text,
  nonBlockingObservations: z.array(text).max(MAX_RECORDS),
  initialStageIds: ids.min(1),
  omissionStageIds: ids.min(1),
  axisCoverage: z.strictObject({
    A1: qualityAxisCoverageSchema,
    A2: qualityAxisCoverageSchema,
    A3: qualityAxisCoverageSchema,
    A4: qualityAxisCoverageSchema,
    A5: qualityAxisCoverageSchema,
  }),
  findings: z.array(qualityFindingSchema).max(MAX_RECORDS),
  limitations: z.array(z.strictObject({ candidateIds: ids, reason: text })).max(MAX_RECORDS),
});

export type QualitySnapshot = z.infer<typeof qualitySnapshotSchema>;
export type QualitySource = z.infer<typeof qualitySourceSchema>;
export type QualityLocation = z.infer<typeof qualityLocationSchema>;
export type QualityEventPayload = z.infer<typeof qualityEventPayloadSchema>;
export type QualityCandidatePayload = z.infer<typeof qualityCandidatePayloadSchema>;
export type QualityEvidencePayload = z.infer<typeof qualityEvidencePayloadSchema>;
export type QualityStagePayload = z.infer<typeof qualityStagePayloadSchema>;
export type QualityVerificationPayload = z.infer<typeof qualityVerificationPayloadSchema>;
export type QualityDispositionPayload = z.infer<typeof qualityDispositionPayloadSchema>;
export type QualityRecord = z.infer<typeof qualityRecordSchema>;
export type QualityFinal = z.infer<typeof qualityFinalSchema>;
export type QualityFinding = z.infer<typeof qualityFindingSchema>;
export type QualityRecordOf<K extends QualityEventPayload["kind"]> = Omit<QualityRecord, "payload"> & {
  payload: Extract<QualityEventPayload, { kind: K }>;
};
export type QualityReadonly<T> = T extends object ? { readonly [K in keyof T]: QualityReadonly<T[K]> } : T;

export interface QualityValidationError {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}
/** Graph receipt only; not full execution completion, truth certification, sealing or publication authority. */
export interface ValidatedQualityReview {
  readonly snapshot: QualityReadonly<QualitySnapshot>;
  readonly records: readonly QualityReadonly<QualityRecord>[];
  readonly final: QualityReadonly<QualityFinal>;
  readonly finalSource: QualityReadonly<QualitySource>;
  readonly nativeLineage: NativeLineageReceipt;
  readonly candidates: readonly {
    readonly candidateId: string;
    readonly candidateDigest: string;
    readonly dispositionId: string;
    readonly state: QualityDispositionPayload["state"];
    readonly canonicalCandidateId: string;
    readonly findingId: string | null;
  }[];
}
export type QualityValidationResult =
  | { readonly ok: true; readonly value: ValidatedQualityReview }
  | { readonly ok: false; readonly errors: readonly QualityValidationError[] };
export type QualityNativeLineageValidationResult =
  | { readonly ok: true; readonly value: NativeLineageReceipt }
  | { readonly ok: false; readonly errors: readonly QualityValidationError[] };

/** Stable identity of one host-observed native event; payload content is checked separately. */
export function qualityRecordId(
  runId: string,
  source: QualityReadonly<QualitySource>,
  payload: QualityReadonly<QualityEventPayload>,
): string {
  const localKey = payload.kind === "candidate" || payload.kind === "evidence" ? payload.localKey : null;
  return `quality-${payload.kind}-${canonicalJsonSha256({ version: 1, runId, source, kind: payload.kind, localKey })}`;
}

/** Binds verification to the complete immutable candidate record, including source and evidence references. */
export function qualityCandidateDigest(record: QualityReadonly<QualityRecord>): string {
  if (record.payload.kind !== "candidate") throw new TypeError("Expected a candidate record");
  return canonicalJsonSha256(record as JsonValue);
}

// This parser checks the native receipt's shape. Its authenticity is exclusively the host's responsibility;
// it is deliberately not part of any model payload schema and imports no executable SDK/native module.
const nativeLineageSchema = z.strictObject({
  rootAgentId: identity,
  rootSessionId: identity,
  attempts: z
    .array(
      z.strictObject({
        subagentId: identity,
        agentId: identity,
        sessionId: identity,
        ownerId: identity,
        ownerSessionId: identity,
        toolCallId: identity,
        jobId: identity,
        generation: identity,
        contractSha256: digest,
        replayOfFailedSubagentId: identity.optional(),
        explicitSchema: z.boolean(),
        verificationAssignments: z
          .array(z.strictObject({ candidateId: identity, candidateDigest: digest }))
          .max(MAX_RECORDS)
          .optional(),
        status: z.enum(["failed", "completed"]),
        allocationOnlyFailure: z.literal(true).optional(),
        failures: z
          .array(
            z.strictObject({
              source: z.enum(["yield", "agent_failed", "model_terminal", "job"]),
              resourceRunId: identity.nullable(),
              code: z.string().max(256),
              terminalCategory: z
                .enum([
                  "setup_failure",
                  "local_buffer_overflow",
                  "local_snapshot_failure",
                  "local_error",
                  "delivery_failure",
                ])
                .optional(),
              message: z.string().max(1_024),
            }),
          )
          .max(64),
        resourceRunIds: z.array(identity),
        evidenceSequences: z.array(integer).max(MAX_RECORDS),
        dispatchOrder: integer,
        cleanupOrder: integer,
        jobPromiseResolved: z.literal(true),
        registryRemoved: z.literal(true),
        disposeResolved: z.literal(true),
        settlement: z.literal("settled"),
      }),
    )
    .max(256),
  replacements: z.array(z.strictObject({ failedSubagentId: identity, replacementSubagentId: identity })).max(256),
});

function freeze<T>(value: T): QualityReadonly<T> {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as QualityReadonly<T>;
}

function checkNativeLineage(lineage: NativeLineageReceipt, add: (code: string, path: string, message: string) => void) {
  const attempts = new Map<string, NativeAttemptReceipt>();
  const sessions = new Set([lineage.rootSessionId]);
  const jobs = new Set<string>();
  const nativeSequences = new Set<number>();
  for (const [index, attempt] of lineage.attempts.entries()) {
    const path = `nativeLineage.attempts.${index}`;
    if (
      attempt.agentId !== attempt.subagentId ||
      attempt.agentId === lineage.rootAgentId ||
      attempts.has(attempt.agentId) ||
      sessions.has(attempt.sessionId)
    ) {
      add(
        "native_identity",
        path,
        "Native agent and session identities must be distinct and bound to the allocated task",
      );
    }
    const job = `${attempt.jobId}\0${attempt.generation}`;
    if (jobs.has(job)) add("native_identity", path, "Native job generation is reused");
    jobs.add(job);
    attempts.set(attempt.agentId, attempt);
    sessions.add(attempt.sessionId);
    if (
      attempt.cleanupOrder <= attempt.dispatchOrder ||
      (attempt.status === "failed") !== attempt.failures.length > 0
    ) {
      add("native_incomplete", path, "Native terminal status, failure records and cleanup order disagree");
    }
    if (
      attempt.allocationOnlyFailure === true
        ? attempt.status !== "failed" || attempt.resourceRunIds.length !== 0 || attempt.evidenceSequences.length !== 0
        : attempt.resourceRunIds.length === 0
    ) {
      add(
        "native_incomplete",
        `${path}.resourceRunIds`,
        "Only a failed allocation-only attempt may omit resource runs and evidence",
      );
    }
    if (new Set(attempt.resourceRunIds).size !== attempt.resourceRunIds.length) {
      add("duplicate_reference", `${path}.resourceRunIds`, "References must be unique");
    }
    for (const sequence of attempt.evidenceSequences) {
      if (nativeSequences.has(sequence))
        add("native_sequence", `${path}.evidenceSequences`, "A callback sequence belongs to multiple native records");
      nativeSequences.add(sequence);
    }
  }
  const depths = new Map<string, number>([[lineage.rootAgentId, 0]]);
  for (const [index, attempt] of lineage.attempts.entries()) {
    let current: NativeAttemptReceipt | undefined = attempt;
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current.agentId)) {
        add("native_owner", `nativeLineage.attempts.${index}`, "Native owner graph is cyclic");
        break;
      }
      seen.add(current.agentId);
      if (current.ownerId === lineage.rootAgentId) {
        if (current.ownerSessionId !== lineage.rootSessionId)
          add("native_owner", `nativeLineage.attempts.${index}`, "Root owner session mismatch");
        depths.set(attempt.agentId, seen.size);
        break;
      }
      const parent = attempts.get(current.ownerId);
      if (!parent || parent.sessionId !== current.ownerSessionId || parent.dispatchOrder >= current.dispatchOrder) {
        add(
          "native_owner",
          `nativeLineage.attempts.${index}`,
          "Native owner is missing, mismatched or dispatched after its child",
        );
        break;
      }
      current = parent;
    }
  }
  const replayParent = new Map<string, NativeAttemptReceipt>();
  for (const [index, attempt] of lineage.attempts.entries()) {
    if (attempt.replayOfFailedSubagentId === undefined) continue;
    const parent = attempts.get(attempt.replayOfFailedSubagentId);
    if (
      !parent ||
      parent.status !== "failed" ||
      !parent.explicitSchema ||
      parent.ownerId !== attempt.ownerId ||
      parent.ownerSessionId !== attempt.ownerSessionId ||
      parent.contractSha256 !== attempt.contractSha256 ||
      parent.cleanupOrder >= attempt.dispatchOrder
    ) {
      add(
        "native_replay",
        `nativeLineage.attempts.${index}.replayOfFailedSubagentId`,
        "Replay provenance must name a cleaned failed same-contract parent with the same owner",
      );
    } else replayParent.set(attempt.agentId, parent);
  }
  const descendsFrom = (candidate: NativeAttemptReceipt, ancestor: NativeAttemptReceipt): boolean => {
    const seen = new Set<string>();
    let current: NativeAttemptReceipt | undefined = candidate;
    while (current) {
      if (seen.has(current.agentId)) return false;
      seen.add(current.agentId);
      current = replayParent.get(current.agentId);
      if (current === ancestor) return true;
    }
    return false;
  };
  const replayChildren = new Set<string>();
  for (const parent of replayParent.values()) replayChildren.add(parent.agentId);
  const replaced = new Set<string>();
  for (const [index, edge] of lineage.replacements.entries()) {
    const failed = attempts.get(edge.failedSubagentId);
    const replacement = attempts.get(edge.replacementSubagentId);
    if (
      !failed ||
      !replacement ||
      failed.status !== "failed" ||
      replacement.status !== "completed" ||
      !failed.explicitSchema ||
      !replacement.explicitSchema ||
      failed.ownerId !== replacement.ownerId ||
      failed.ownerSessionId !== replacement.ownerSessionId ||
      failed.contractSha256 !== replacement.contractSha256 ||
      replacement.evidenceSequences.length === 0 ||
      !descendsFrom(replacement, failed) ||
      replayChildren.has(replacement.agentId) ||
      replaced.has(failed.agentId) ||
      replacement.replayOfFailedSubagentId === undefined
    ) {
      add(
        "native_replacement",
        `nativeLineage.replacements.${index}`,
        "Replacement must be an evidenced terminal exact replay descendant of its cleaned failed ancestor",
      );
    } else {
      replaced.add(failed.agentId);
    }
  }
  for (const attempt of attempts.values()) {
    if (attempt.status === "failed" && !replaced.has(attempt.agentId))
      add("native_incomplete", "nativeLineage.attempts", "A failed task lacks a settled replacement");
  }
  return { attempts, depths, nativeSequences };
}

/**
 * Checks a host-supplied native receipt without requiring quality stages or a fabricated final result.
 * Shares ownership, generation, settlement and replacement checks with validateQualityReview.
 * Success is an immutable structural copy, not proof of host authenticity, raw callback completeness,
 * required review work, sealing or publication authority. Those bindings remain the caller's responsibility.
 */
export function validateQualityNativeLineage(nativeLineage: unknown): QualityNativeLineageValidationResult {
  try {
    const parsed = nativeLineageSchema.safeParse(nativeLineage);
    if (!parsed.success) {
      return {
        ok: false,
        errors: parsed.error.issues.map((issue) => ({
          code: "schema_invalid",
          path: ["nativeLineage", ...issue.path.map(String)].join("."),
          message: issue.message,
        })),
      };
    }
    canonicalJsonSha256(parsed.data as JsonValue);
    const errors: QualityValidationError[] = [];
    checkNativeLineage(parsed.data, (code, path, message) => {
      errors.push({ code, path, message });
    });
    return errors.length ? { ok: false, errors } : { ok: true, value: freeze(parsed.data) };
  } catch (error) {
    return {
      ok: false,
      errors: [
        {
          code: "invalid_input",
          path: "nativeLineage",
          message: error instanceof Error ? error.message : "Invalid native lineage",
        },
      ],
    };
  }
}

/**
 * Validates procedural provenance and lossless graph consistency, never semantic truth or publication authority.
 * Pass host-injected records/finalSource and completion.nativeLineage, not model-supplied lookalikes.
 * The store must retain all raw callbacks and pass every valid typed record, including failed-attempt candidates.
 * Invalid raw callbacks/repair accounting, immutable corpus authenticity, deadlines and delivery capacity live outside here.
 * Required verification assignments need host-observed candidate/digest-to-native-dispatch bindings before sealing;
 * a native contract digest alone cannot establish those bindings or excuse incomplete verification as a limitation.
 * Qualifying independent verification must match that attempt's captured verificationAssignments and native session.
 * Every completed attempt's assigned target requires a non-originator report, including refuted and unresolved targets.
 * Host sealing must also check tree/path/blob and line existence in the frozen corpus and identify stored exact-head CI
 * observations. This validator checks declared commit membership and syntax, not location existence or observation truth.
 * Disposition revisions are append-only semantic changes, not format repair. The store preserves prior validation failures,
 * original expiry/deadline and repair budget, and requires native revision progress. Reconsideration references establish
 * linkage only; the reviewer must explain its substantive counterargument in rationale without host truth inference.
 */
export function validateQualityReview(
  snapshot: unknown,
  records: unknown,
  final: unknown,
  nativeLineage: NativeLineageReceipt,
  finalSource: unknown,
): QualityValidationResult {
  try {
    return validate(snapshot, records, final, nativeLineage, finalSource);
  } catch (error) {
    return {
      ok: false,
      errors: [{ code: "invalid_input", path: "$", message: error instanceof Error ? error.message : "Invalid input" }],
    };
  }
}

function validate(
  snapshotInput: unknown,
  recordsInput: unknown,
  finalInput: unknown,
  lineageInput: NativeLineageReceipt,
  finalSourceInput: unknown,
): QualityValidationResult {
  const errors: QualityValidationError[] = [];
  const add = (code: string, path: string, message: string) => {
    errors.push({ code, path, message });
  };
  function parse<T>(schema: z.ZodType<T>, input: unknown, path: string): T | undefined {
    const result = schema.safeParse(input);
    if (result.success) return result.data;
    for (const issue of result.error.issues)
      add("schema_invalid", [path, ...issue.path.map(String)].join("."), issue.message);
    return undefined;
  }
  const snapshot = parse(qualitySnapshotSchema, snapshotInput, "snapshot");
  const records = parse(z.array(qualityRecordSchema).max(MAX_RECORDS), recordsInput, "records");
  const final = parse(qualityFinalSchema, finalInput, "final");
  const lineage = parse(nativeLineageSchema, lineageInput, "nativeLineage");
  const finalSource = parse(qualitySourceSchema, finalSourceInput, "finalSource");
  if (!snapshot || !records || !final || !lineage || !finalSource) return { ok: false, errors };
  const rootAgentId = lineage.rootAgentId;
  // Reject values that cannot be persisted canonically, including lone UTF-16 surrogates.
  canonicalJsonSha256({ snapshot, records, final, finalSource, lineage } as JsonValue);

  function unique(values: readonly (string | number)[], path: string): void {
    if (new Set(values).size !== values.length) add("duplicate_reference", path, "References must be unique");
  }
  unique(snapshot.allowedCommitIds, "snapshot.allowedCommitIds");
  unique(snapshot.scope, "snapshot.scope");
  const allowed = new Set(snapshot.allowedCommitIds);
  for (const field of ["headSha", "baseSha", "mergeBaseSha"] as const) {
    if (!allowed.has(snapshot[field]))
      add("snapshot_commit_missing", `snapshot.${field}`, "Snapshot roots must be allowed commits");
  }
  for (const field of [
    "runId",
    "repositoryId",
    "prNumber",
    "headSha",
    "baseSha",
    "mergeBaseSha",
    "corpusDigest",
  ] as const) {
    if (final[field] !== snapshot[field])
      add("snapshot_mismatch", `final.${field}`, "Final must identify the exact host snapshot");
  }

  const { attempts, depths, nativeSequences } = checkNativeLineage(lineage, add);
  for (const [index, attempt] of lineage.attempts.entries()) {
    const path = `nativeLineage.attempts.${index}`;
    for (const sequence of attempt.evidenceSequences) {
      if (sequence >= finalSource.sequence)
        add(
          "final_order",
          `${path}.evidenceSequences`,
          "Final must follow every observed native callback, including raw repair records",
        );
    }
  }
  if (
    finalSource.agentId !== rootAgentId ||
    finalSource.sessionId !== lineage.rootSessionId ||
    finalSource.taskDepth !== 0
  ) {
    add("final_source", "finalSource", "Only the native root may submit the final result");
  }

  const byId = new Map<string, QualityRecord>();
  const paths = new Map<string, string>();
  const candidates = new Map<string, QualityRecordOf<"candidate">>();
  const dispositions = new Map<string, QualityRecordOf<"disposition">>();
  const dispositionHistory = new Map<string, QualityRecordOf<"disposition">[]>();
  const sequences = new Set<number>();
  const calls = new Set<string>();
  const localKeys = new Map<string, string>();
  function authoritative(record: QualityRecord): boolean {
    return record.source.agentId === rootAgentId || attempts.get(record.source.agentId)?.status === "completed";
  }
  for (const [index, record] of records.entries()) {
    const path = `records.${index}`;
    const { source, payload } = record;
    if (byId.has(record.id))
      add("record_id_reused", `${path}.id`, "Record IDs must be unique; do not overwrite immutable events");
    byId.set(record.id, record);
    paths.set(record.id, path);
    if (record.id !== qualityRecordId(snapshot.runId, source, payload))
      add("record_id_mismatch", `${path}.id`, "Record ID is not bound to this run and native event");
    if (sequences.has(source.sequence))
      add("record_sequence_reused", `${path}.source.sequence`, "Each native callback produces one typed event");
    sequences.add(source.sequence);
    const call = `${source.sessionId}\0${source.toolCallId}`;
    if (calls.has(call))
      add("record_call_reused", `${path}.source.toolCallId`, "A native call cannot identify multiple events");
    calls.add(call);
    if (source.sequence >= finalSource.sequence)
      add("final_order", `${path}.source.sequence`, "Final must follow every retained record");
    if (source.agentId === lineage.rootAgentId) {
      if (
        source.sessionId !== lineage.rootSessionId ||
        source.taskDepth !== 0 ||
        payload.kind !== "disposition" ||
        nativeSequences.has(source.sequence)
      ) {
        add("native_source", `${path}.source`, "Root may synthesize dispositions, not impersonate a review worker");
      }
    } else {
      const attempt = attempts.get(source.agentId);
      if (
        !attempt ||
        attempt.sessionId !== source.sessionId ||
        depths.get(source.agentId) !== source.taskDepth ||
        !attempt.evidenceSequences.includes(source.sequence)
      ) {
        add(
          "native_source",
          `${path}.source`,
          "Record source must match an observed native attempt and callback sequence",
        );
      }
    }
    if (payload.kind === "candidate" || payload.kind === "evidence") {
      const key = JSON.stringify([source.agentId, source.sessionId, payload.kind, payload.localKey]);
      const bytes = canonicalJsonSha256(payload as JsonValue);
      const previous = localKeys.get(key);
      if (previous !== undefined)
        add(
          previous === bytes ? "local_key_reused" : "local_key_conflict",
          `${path}.payload.localKey`,
          "Local keys cannot be reused or rewritten in a session",
        );
      localKeys.set(key, bytes);
    }
    if (payload.kind === "candidate") candidates.set(record.id, record as QualityRecordOf<"candidate">);
  }
  if (calls.has(`${finalSource.sessionId}\0${finalSource.toolCallId}`) || nativeSequences.has(finalSource.sequence)) {
    add("final_source", "finalSource", "Final callback must be distinct from every native evidence callback");
  }

  const completedVerificationTargets = new Set<string>();
  for (const record of records) {
    if (record.payload.kind !== "verification") continue;
    const { source, payload } = record;
    const attempt = attempts.get(source.agentId);
    const candidate = candidates.get(payload.candidateId);
    if (
      attempt?.status === "completed" &&
      attempt.sessionId === source.sessionId &&
      depths.get(source.agentId) === source.taskDepth &&
      attempt.evidenceSequences.includes(source.sequence) &&
      candidate &&
      candidate.source.sequence < source.sequence &&
      candidate.source.agentId !== source.agentId &&
      candidate.source.sessionId !== source.sessionId &&
      payload.candidateDigest === qualityCandidateDigest(candidate)
    ) {
      completedVerificationTargets.add(
        JSON.stringify([source.agentId, source.sessionId, payload.candidateId, payload.candidateDigest]),
      );
    }
  }
  for (const [attemptIndex, attempt] of lineage.attempts.entries()) {
    // Failed task obligations belong to their validated same-contract completed replacement.
    if (attempt.status !== "completed") continue;
    for (const [assignmentIndex, assignment] of (attempt.verificationAssignments ?? []).entries()) {
      const path = `nativeLineage.attempts.${attemptIndex}.verificationAssignments.${assignmentIndex}`;
      const candidate = candidates.get(assignment.candidateId);
      if (!candidate || assignment.candidateDigest !== qualityCandidateDigest(candidate)) {
        add(
          "assignment_binding_invalid",
          path,
          "Native verification assignment must identify an existing exact-version candidate",
        );
        continue;
      }
      const key = JSON.stringify([
        attempt.agentId,
        attempt.sessionId,
        assignment.candidateId,
        assignment.candidateDigest,
      ]);
      if (!completedVerificationTargets.has(key)) {
        add(
          "required_verification_missing",
          path,
          "Assigned verification requires a completed non-originator report from that native attempt, regardless of final disposition",
        );
      }
    }
  }

  function reference<K extends QualityEventPayload["kind"]>(
    id: string,
    kind: K,
    path: string,
    before?: number,
  ): QualityRecordOf<K> | undefined {
    const record = byId.get(id);
    if (!record || record.payload.kind !== kind) {
      add("reference_missing", path, `Expected an existing ${kind} record: ${id}`);
      return undefined;
    }
    if (before !== undefined && record.source.sequence >= before)
      add("reference_order", path, "Reference must identify an earlier immutable record");
    return record as QualityRecordOf<K>;
  }
  function evidenceRefs(values: readonly string[], path: string, before?: number): QualityRecordOf<"evidence">[] {
    unique(values, path);
    return values.flatMap((id, index) => {
      const record = reference(id, "evidence", `${path}.${index}`, before);
      return record ? [record] : [];
    });
  }
  function retain(required: readonly string[], present: readonly string[], path: string): void {
    const set = new Set(present);
    if (required.some((id) => !set.has(id)))
      add("evidence_loss", path, "Referenced evidence or counterevidence cannot be silently removed");
  }
  function matchingSha(
    candidate: QualityRecordOf<"candidate">,
    evidence: readonly QualityRecordOf<"evidence">[],
    path: string,
  ): void {
    if (!evidence.some((record) => record.payload.source.sha === candidate.payload.location.sha))
      add("candidate_sha_evidence", path, "Evidence must include the candidate's exact source commit");
  }
  // Sequence, not caller array order, defines append-only disposition history. Never mutate retained records.
  for (const record of [...records].sort((left, right) => left.source.sequence - right.source.sequence)) {
    if (record.payload.kind !== "disposition") continue;
    const { payload } = record;
    const path = `${paths.get(record.id)}.payload`;
    const previousId = payload.supersedesDispositionId;
    let predecessor: QualityRecordOf<"disposition"> | undefined;
    if (previousId !== undefined) {
      predecessor = reference(previousId, "disposition", `${path}.supersedesDispositionId`, record.source.sequence);
      if (!predecessor) continue;
      if (predecessor.payload.candidateId !== payload.candidateId) {
        add(
          "disposition_candidate",
          `${path}.supersedesDispositionId`,
          "Disposition revision must preserve its candidate ID",
        );
        continue;
      }
      // Strictly increasing sequence also excludes self-links and cycles.
      if (predecessor.source.sequence >= record.source.sequence) continue;
    }
    if (!authoritative(record)) continue;
    const current = dispositions.get(payload.candidateId);
    if (
      previousId === undefined
        ? current !== undefined
        : current?.id !== previousId || !predecessor || !authoritative(predecessor)
    ) {
      add(
        "disposition_conflict",
        `${path}.supersedesDispositionId`,
        "Revision must explicitly supersede the latest authoritative disposition without a fork or stale predecessor",
      );
      continue;
    }
    if (predecessor?.payload.state === "accepted" && payload.state === "refuted") {
      const previousEvidence = new Set(
        (dispositionHistory.get(payload.candidateId) ?? []).flatMap((version) => [
          ...version.payload.evidenceIds,
          ...version.payload.counterevidenceIds,
        ]),
      );
      if (!payload.counterevidenceIds.some((id) => !previousEvidence.has(id))) {
        add(
          "revision_counterevidence",
          `${path}.counterevidenceIds`,
          "Reversing an accepted disposition requires new concrete counterevidence",
        );
      }
    }
    const disposition = record as QualityRecordOf<"disposition">;
    dispositions.set(payload.candidateId, disposition);
    const history = dispositionHistory.get(payload.candidateId) ?? [];
    history.push(disposition);
    dispositionHistory.set(payload.candidateId, history);
  }
  for (const record of records) {
    const path = `${paths.get(record.id)}.payload`;
    const { payload } = record;
    if (payload.kind === "evidence") {
      if (!allowed.has(payload.source.sha))
        add("evidence_sha", `${path}.source.sha`, "Evidence commit is outside the immutable snapshot");
      if (payload.source.kind === "ci" && payload.source.sha !== snapshot.headSha)
        add("ci_sha", `${path}.source.sha`, "CI evidence must describe the exact reviewed head");
      continue;
    }
    const evidence = evidenceRefs(payload.evidenceIds, `${path}.evidenceIds`, record.source.sequence);
    if (payload.kind === "stage") {
      unique(payload.scope, `${path}.scope`);
      if (payload.scope.some((scope) => !snapshot.scope.includes(scope)))
        add("stage_scope", `${path}.scope`, "Stage scope must refer to the host snapshot scope");
      continue;
    }
    evidenceRefs(payload.counterevidenceIds, `${path}.counterevidenceIds`, record.source.sequence);
    if (payload.kind === "candidate") {
      if (!allowed.has(payload.location.sha))
        add("candidate_sha", `${path}.location.sha`, "Candidate location is outside the immutable snapshot");
      matchingSha(record as QualityRecordOf<"candidate">, evidence, `${path}.evidenceIds`);
      continue;
    }
    const candidate = reference(payload.candidateId, "candidate", `${path}.candidateId`, record.source.sequence);
    if (payload.kind === "verification") {
      if (payload.reconsidersDispositionId !== undefined) {
        const prior = reference(
          payload.reconsidersDispositionId,
          "disposition",
          `${path}.reconsidersDispositionId`,
          record.source.sequence,
        );
        if (prior && prior.payload.candidateId !== payload.candidateId) {
          add(
            "verification_disposition",
            `${path}.reconsidersDispositionId`,
            "Reconsidered disposition belongs to another candidate",
          );
        }
        if (prior && !authoritative(prior))
          add(
            "verification_disposition",
            `${path}.reconsidersDispositionId`,
            "Reconsideration must reference an authoritative disposition",
          );
        if (prior) {
          const history = dispositionHistory.get(payload.candidateId) ?? [];
          const latest = history.filter((version) => version.source.sequence < record.source.sequence).at(-1);
          if (latest?.id !== prior.id)
            add(
              "verification_disposition",
              `${path}.reconsidersDispositionId`,
              "Reconsideration must address the latest preceding disposition",
            );
          for (const version of history) {
            if (version.source.sequence > prior.source.sequence) continue;
            retain(version.payload.evidenceIds, payload.evidenceIds, `${path}.evidenceIds`);
            retain(version.payload.counterevidenceIds, payload.counterevidenceIds, `${path}.counterevidenceIds`);
          }
        }
      }
      if (candidate) {
        if (payload.candidateDigest !== qualityCandidateDigest(candidate))
          add(
            "candidate_digest",
            `${path}.candidateDigest`,
            "Verification must bind the exact immutable candidate version",
          );
        matchingSha(candidate, evidence, `${path}.evidenceIds`);
        retain(candidate.payload.evidenceIds, payload.evidenceIds, `${path}.evidenceIds`);
        retain(candidate.payload.counterevidenceIds, payload.counterevidenceIds, `${path}.counterevidenceIds`);
      }
      if (payload.outcome === "refutes" && !payload.counterevidenceIds.length)
        add(
          "refutation_counterevidence",
          `${path}.counterevidenceIds`,
          "Refutation requires concrete counterevidence, not missing evidence",
        );
      continue;
    }
    unique(payload.verificationIds, `${path}.verificationIds`);
    for (const [index, id] of payload.verificationIds.entries()) {
      const verification = reference(id, "verification", `${path}.verificationIds.${index}`, record.source.sequence);
      if (!verification) continue;
      if (verification.payload.candidateId !== payload.candidateId)
        add(
          "verification_candidate",
          `${path}.verificationIds.${index}`,
          "Disposition verification belongs to another candidate",
        );
      if (authoritative(record) && !authoritative(verification))
        add("verification_incomplete", `${path}.verificationIds.${index}`, "Failed-attempt verification is audit-only");
      retain(verification.payload.evidenceIds, payload.evidenceIds, `${path}.evidenceIds`);
      retain(verification.payload.counterevidenceIds, payload.counterevidenceIds, `${path}.counterevidenceIds`);
    }
    if (candidate) {
      retain(candidate.payload.evidenceIds, payload.evidenceIds, `${path}.evidenceIds`);
      retain(candidate.payload.counterevidenceIds, payload.counterevidenceIds, `${path}.counterevidenceIds`);
    }
    if (payload.state === "refuted" && !payload.counterevidenceIds.length)
      add(
        "refutation_counterevidence",
        `${path}.counterevidenceIds`,
        "Refuted disposition requires a concrete counterevidence reference",
      );
    if (payload.state === "duplicate_of") {
      reference(payload.duplicateOf!, "candidate", `${path}.duplicateOf`, record.source.sequence);
      if (payload.duplicateOf === payload.candidateId)
        add("duplicate_self", `${path}.duplicateOf`, "Candidate cannot duplicate itself");
    }
  }

  const initial = new Set<string>();
  const initialScopes = new Set<string>();
  const omissionScopes = new Set<string>();
  const latestInitialByScope = new Map<string, number>();
  for (const record of records) {
    if (record.payload.kind !== "stage" || record.payload.stage !== "initial") continue;
    initial.add(record.source.sessionId);
    // Unreferenced initial updates still invalidate older sweeps of the same scope.
    for (const scope of record.payload.scope) {
      latestInitialByScope.set(scope, Math.max(latestInitialByScope.get(scope) ?? 0, record.source.sequence));
    }
  }
  for (const stage of ["initial", "omission"] as const) {
    const field = stage === "initial" ? "initialStageIds" : "omissionStageIds";
    unique(final[field], `final.${field}`);
    for (const [index, id] of final[field].entries()) {
      const path = `final.${field}.${index}`;
      const record = reference(id, "stage", path);
      if (!record) continue;
      if (record.payload.stage !== stage) add("stage_kind", path, "Final stage reference has the wrong stage kind");
      if (!authoritative(record) || record.source.agentId === lineage.rootAgentId)
        add("stage_incomplete", path, "Required stage must come from a completed native worker");
      if (stage === "initial") {
        initial.add(record.source.sessionId);
        for (const scope of record.payload.scope) initialScopes.add(scope);
      } else {
        if (initial.has(record.source.sessionId))
          add("omission_identity", path, "Omission sweep must use a distinct native task session");
        for (const scope of record.payload.scope) {
          const latestInitial = latestInitialByScope.get(scope);
          if (latestInitial === undefined || record.source.sequence <= latestInitial) {
            add(
              "omission_order",
              path,
              `Omission sweep must follow the latest initial investigation for scope: ${scope}`,
            );
          }
          omissionScopes.add(scope);
        }
      }
    }
  }
  for (const scope of snapshot.scope) {
    if (!initialScopes.has(scope))
      add("initial_coverage", "final.initialStageIds", `Initial investigation is missing scope: ${scope}`);
    if (!omissionScopes.has(scope))
      add("omission_coverage", "final.omissionStageIds", `Omission sweep is missing scope: ${scope}`);
  }

  const stageEvidence = { initial: new Set<string>(), omission: new Set<string>() };
  for (const stage of ["initial", "omission"] as const) {
    for (const id of final[stage === "initial" ? "initialStageIds" : "omissionStageIds"]) {
      const record = byId.get(id);
      if (
        record?.payload.kind !== "stage" ||
        record.payload.stage !== stage ||
        !authoritative(record) ||
        record.source.agentId === rootAgentId
      )
        continue;
      for (const evidenceId of record.payload.evidenceIds) {
        const evidence = byId.get(evidenceId);
        if (
          evidence?.payload.kind === "evidence" &&
          evidence.source.agentId === record.source.agentId &&
          evidence.source.sessionId === record.source.sessionId
        )
          stageEvidence[stage].add(evidenceId);
      }
    }
  }
  for (const stage of ["initial", "omission"] as const) {
    if (stageEvidence[stage].size === 0)
      add(
        "stage_evidence_missing",
        `final.${stage === "initial" ? "initialStageIds" : "omissionStageIds"}`,
        `Shared provenance requires evidence authored by a referenced ${stage} stage worker and included in that stage`,
      );
  }

  const canonical = new Map<string, string>();
  for (const id of candidates.keys()) {
    const visited = new Set<string>();
    let current = id;
    for (;;) {
      if (visited.has(current)) {
        add("duplicate_cycle", `${paths.get(id)}.payload`, "Duplicate graph must be acyclic");
        break;
      }
      visited.add(current);
      const disposition = dispositions.get(current);
      if (!disposition) {
        add(
          "disposition_missing",
          `${paths.get(current) ?? "records"}`,
          "Every retained candidate needs an authoritative disposition",
        );
        break;
      }
      if (disposition.payload.state !== "duplicate_of") {
        canonical.set(id, current);
        break;
      }
      current = disposition.payload.duplicateOf!;
      if (!candidates.has(current)) break;
    }
  }
  const groups = new Map<string, string[]>();
  for (const [id, target] of canonical) {
    const group = groups.get(target) ?? [];
    group.push(id);
    groups.set(target, group);
  }
  for (const record of records) {
    if (record.payload.kind !== "verification" || !authoritative(record)) continue;
    const disposition = dispositions.get(record.payload.candidateId);
    const history = dispositionHistory.get(record.payload.candidateId) ?? [];
    if (disposition && !history.some((version) => version.payload.verificationIds.includes(record.id))) {
      add(
        "verification_loss",
        `${paths.get(disposition.id)}.payload.verificationIds`,
        "Completed verification claims, including disagreement, must remain linked in the disposition history",
      );
    }
  }
  function independent(verification: QualityRecordOf<"verification">, group: readonly string[]): boolean {
    const attempt = attempts.get(verification.source.agentId);
    const assigned = attempt?.verificationAssignments?.some(
      (assignment) =>
        assignment.candidateId === verification.payload.candidateId &&
        assignment.candidateDigest === verification.payload.candidateDigest,
    );
    return (
      assigned === true &&
      attempt?.status === "completed" &&
      attempt.sessionId === verification.source.sessionId &&
      verification.source.agentId !== rootAgentId &&
      group.every((id) => {
        const origin = candidates.get(id)!.source;
        return origin.agentId !== verification.source.agentId && origin.sessionId !== verification.source.sessionId;
      })
    );
  }
  for (const [id, candidate] of candidates) {
    const disposition = dispositions.get(id);
    if (disposition?.payload.state !== "accepted") continue;
    const group = groups.get(id) ?? [id];
    const predecessor = disposition.payload.supersedesDispositionId;
    const after = predecessor === undefined ? 0 : byId.get(predecessor)!.source.sequence;
    const agreement = disposition.payload.verificationIds.some((verificationId) => {
      const record = byId.get(verificationId);
      return (
        record?.payload.kind === "verification" &&
        record.payload.candidateId === id &&
        record.payload.candidateDigest === qualityCandidateDigest(candidate) &&
        record.payload.outcome === "agrees" &&
        (predecessor === undefined || record.payload.reconsidersDispositionId === predecessor) &&
        record.source.sequence > after &&
        independent(record as QualityRecordOf<"verification">, group)
      );
    });
    if (!agreement)
      add(
        "accepted_verification_missing",
        `${paths.get(disposition.id)}.payload.verificationIds`,
        "Accepted candidate needs completed exact-version independent agreement after its predecessor disposition",
      );
  }

  const findingIds = new Set<string>();
  const findingForCandidate = new Map<string, string>();
  for (const [index, finding] of final.findings.entries()) {
    const path = `final.findings.${index}`;
    if (findingIds.has(finding.id)) add("finding_id_reused", `${path}.id`, "Finding IDs must be unique");
    findingIds.add(finding.id);
    unique(finding.sourceCandidateIds, `${path}.sourceCandidateIds`);
    unique(finding.verificationIds, `${path}.verificationIds`);
    evidenceRefs(finding.evidenceIds, `${path}.evidenceIds`);
    evidenceRefs(finding.counterevidenceIds, `${path}.counterevidenceIds`);
    if (!allowed.has(finding.location.sha))
      add("finding_sha", `${path}.location.sha`, "Finding location must use the exact allowed commit");
    const targets = new Set<string>();
    for (const [sourceIndex, id] of finding.sourceCandidateIds.entries()) {
      reference(id, "candidate", `${path}.sourceCandidateIds.${sourceIndex}`);
      const target = canonical.get(id);
      if (target) targets.add(target);
      if (findingForCandidate.has(id))
        add(
          "finding_candidate_reused",
          `${path}.sourceCandidateIds.${sourceIndex}`,
          "Candidate may appear in only one final finding",
        );
      findingForCandidate.set(id, finding.id);
    }
    const target = targets.size === 1 ? [...targets][0] : undefined;
    const candidate = target ? candidates.get(target) : undefined;
    const disposition = target ? dispositions.get(target) : undefined;
    if (!target || !candidate || disposition?.payload.state !== "accepted") {
      add(
        "finding_disposition",
        `${path}.sourceCandidateIds`,
        "Finding must resolve to exactly one accepted canonical candidate",
      );
      continue;
    }
    const group = groups.get(target)!;
    if (
      group.length !== finding.sourceCandidateIds.length ||
      group.some((id) => !finding.sourceCandidateIds.includes(id))
    ) {
      add(
        "finding_sources",
        `${path}.sourceCandidateIds`,
        "Finding must retain every original candidate in its duplicate chain",
      );
    }
    for (const field of ["location", "title", "failureCondition", "impact"] as const) {
      if (canonicalJsonSha256(finding[field]) !== canonicalJsonSha256(candidate.payload[field]))
        add(
          "finding_rewrite",
          `${path}.${field}`,
          "Final cannot rewrite the verified canonical candidate; record and verify a new candidate instead",
        );
    }
    for (const id of group) {
      const origin = candidates.get(id)!;
      const decision = dispositions.get(id)!;
      const history = dispositionHistory.get(id)!;
      retain(
        [...origin.payload.evidenceIds, ...history.flatMap((version) => version.payload.evidenceIds)],
        finding.evidenceIds,
        `${path}.evidenceIds`,
      );
      retain(
        [...origin.payload.counterevidenceIds, ...history.flatMap((version) => version.payload.counterevidenceIds)],
        finding.counterevidenceIds,
        `${path}.counterevidenceIds`,
      );
      retain(decision.payload.verificationIds, finding.verificationIds, `${path}.verificationIds`);
    }
    const predecessor = disposition.payload.supersedesDispositionId;
    const after = predecessor === undefined ? 0 : byId.get(predecessor)!.source.sequence;
    let agreed = false;
    for (const [verificationIndex, id] of finding.verificationIds.entries()) {
      const verification = reference(id, "verification", `${path}.verificationIds.${verificationIndex}`);
      if (!verification) continue;
      if (!group.includes(verification.payload.candidateId))
        add(
          "verification_candidate",
          `${path}.verificationIds.${verificationIndex}`,
          "Finding verification belongs to another duplicate group",
        );
      if (!authoritative(verification))
        add(
          "verification_incomplete",
          `${path}.verificationIds.${verificationIndex}`,
          "Failed-attempt verification is audit-only",
        );
      retain(verification.payload.evidenceIds, finding.evidenceIds, `${path}.evidenceIds`);
      retain(verification.payload.counterevidenceIds, finding.counterevidenceIds, `${path}.counterevidenceIds`);
      if (
        verification.payload.candidateId === target &&
        verification.payload.outcome === "agrees" &&
        (predecessor === undefined || verification.payload.reconsidersDispositionId === predecessor) &&
        verification.source.sequence > after &&
        independent(verification, group)
      )
        agreed = true;
    }
    if (!agreed)
      add(
        "finding_verification_missing",
        `${path}.verificationIds`,
        "Finding needs agreement from a verifier outside all merged originators",
      );
  }
  for (const [id, disposition] of dispositions) {
    if (disposition.payload.state === "accepted" && !findingForCandidate.has(id))
      add("accepted_finding_missing", "final.findings", `Accepted candidate is missing from the final result: ${id}`);
  }

  const limited = new Set<string>();
  for (const [index, limitation] of final.limitations.entries()) {
    unique(limitation.candidateIds, `final.limitations.${index}.candidateIds`);
    for (const [candidateIndex, id] of limitation.candidateIds.entries()) {
      const path = `final.limitations.${index}.candidateIds.${candidateIndex}`;
      reference(id, "candidate", path);
      const target = canonical.get(id);
      if (!target || dispositions.get(target)?.payload.state !== "unresolved")
        add(
          "limitation_disposition",
          path,
          "Candidate limitations must refer to semantic unresolved candidates, not execution failures",
        );
      limited.add(id);
    }
  }
  for (const [id, target] of canonical) {
    if (dispositions.get(target)?.payload.state === "unresolved" && !limited.has(id))
      add(
        "unresolved_limitation_missing",
        "final.limitations",
        `Unresolved candidate must remain visible as a limitation: ${id}`,
      );
  }
  if ((final.verdict === "CHANGES_REQUESTED") !== final.findings.some((finding) => finding.blocking)) {
    add(
      "verdict_mismatch",
      "final.verdict",
      "APPROVED requires no verified blocking finding; severity does not determine blocking",
    );
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: freeze({
      snapshot,
      records,
      final,
      finalSource,
      nativeLineage: lineage,
      candidates: [...candidates].map(([id, record]) => ({
        candidateId: id,
        candidateDigest: qualityCandidateDigest(record),
        dispositionId: dispositions.get(id)!.id,
        state: dispositions.get(id)!.payload.state,
        canonicalCandidateId: canonical.get(id)!,
        findingId: findingForCandidate.get(id) ?? null,
      })),
    }),
  };
}
