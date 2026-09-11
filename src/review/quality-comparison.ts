import { z } from "zod/v4";
import { canonicalizeJson, canonicalJsonSha256, type JsonValue } from "../contracts/canonical.js";

/** Stage 02 revision C9: observations from independent, fallible evaluation, not a truth set. */
export const QUALITY_COMPARISON_CASE_IDS = [
  "EVAL-FINAL-01",
  "EVAL-FINAL-02",
  "EVAL-FINAL-03",
  "EVAL-FINAL-04",
  "EVAL-FINAL-05",
  "EVAL-FINAL-06",
  "EVAL-FINAL-07",
  "EVAL-FINAL-08",
] as const;
export const QUALITY_COMPARISON_REQUIRED_RUNS = 20;
export const QUALITY_COMPARISON_DEADLINE_MS = 60 * 60 * 1_000;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/);
const evidenceRecordId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const text = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => value.trim().length > 0);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const amount = z.number().finite().nonnegative();
const variant = z.enum(["baseline", "improved"]);
const repeat = z.union([z.literal(1), z.literal(2)]);
const disposition = z.enum(["supported", "refuted", "unresolved"]);
const ids = z.array(id);

export const qualityComparisonUsageSchema = z.strictObject({
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cacheReadTokens: count.nullable(),
  cacheWriteTokens: count.nullable(),
  costUsd: amount.nullable(),
  durationMs: amount.nullable(),
});

export const qualityComparisonManifestEntrySchema = z.strictObject({
  id,
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  pr: count.refine((value) => value > 0),
  head: sha,
  base: sha,
  snapshotDigest: digest,
  corpusDigest: digest,
  rootManifestDigest: digest,
  objectManifestDigest: digest,
});

const runBindingSchema = z.strictObject({
  runId: id,
  prId: id,
  variant,
  repeat,
  reviewerAgentIds: ids.min(1),
  evaluatorAgentIds: ids.min(1),
});

/** Host-owned admission record, retained before outputs; never accept this from an evaluator. */
export const qualityComparisonProtocolSchema = z.strictObject({
  manifestDigest: digest,
  selectionSequence: count,
  modelPolicyDigest: digest,
  modelRequestDigest: digest,
  profileDigest: digest,
  runtimeDigest: digest,
  deadlineMs: count.refine((value) => value > 0),
  promptDigests: z.strictObject({ baseline: digest, improved: digest }),
  runBindings: z.array(runBindingSchema),
  omissionBindings: z.array(z.strictObject({ prId: id, evaluatorAgentId: id, scopeDigest: digest })),
});

/** Full-display verification and identities come from retained host artifacts, not model assertions. */
export const qualityComparisonOutputSchema = z.strictObject({
  runId: id,
  prId: id,
  variant,
  repeat,
  protocolDigest: digest,
  startedSequence: count,
  complete: z.boolean(),
  incompleteReason: text.optional(),
  fullDisplayVerified: z.boolean(),
  githubWriteCount: count,
  manualChanges: z.boolean(),
  snapshotDigest: digest,
  corpusDigest: digest,
  rootManifestDigest: digest,
  objectManifestDigest: digest,
  modelPolicyDigest: digest,
  modelRequestDigest: digest,
  profileDigest: digest,
  runtimeDigest: digest,
  promptDigest: digest,
  deadlineMs: count.refine((value) => value > 0),
  deliveryFindingIds: ids,
  intendedFindingIds: ids,
  artifactDigest: digest,
  usage: qualityComparisonUsageSchema,
});

const assessmentShape = {
  runId: id,
  artifactDigest: digest,
  bugId: id,
  disposition,
  material: z.boolean(),
  evidence: z.array(text),
  counterevidence: z.array(text),
  evaluatorAgentId: id,
  reviewerAgentIds: ids.optional(),
};

export const qualityComparisonAssessmentSchema = z.strictObject({ ...assessmentShape, findingId: id });
export const qualityComparisonDiagnosticSchema = z.strictObject({
  ...assessmentShape,
  diagnosticId: id,
  sourceId: id,
  source: z.enum(["internal_candidate", "evaluator_only"]),
  stage: z.enum(["candidate", "verification", "synthesis", "display", "never_proposed"]),
});

const evaluationReceiptShape = {
  coverageId: id,
  sealId: id,
  protocolDigest: digest,
  prId: id,
  snapshotDigest: digest,
  corpusDigest: digest,
  evaluatorAgentId: id,
  status: z.enum(["completed", "incomplete"]),
  incompleteReason: text.optional(),
  evidenceArtifact: z.strictObject({ recordId: evidenceRecordId, artifactDigest: digest }),
};
export const qualityComparisonRunEvaluationSchema = z.strictObject({
  ...evaluationReceiptShape,
  scope: z.literal("final_output"),
  runId: id,
  artifactDigest: digest,
});
export const qualityComparisonOmissionEvaluationSchema = z.strictObject({
  ...evaluationReceiptShape,
  scope: z.literal("never_proposed"),
  scopeDigest: digest,
  runArtifacts: z.array(z.strictObject({ runId: id, artifactDigest: digest })),
});
/**
 * Host-only projection of immutable evaluation records. The caller must resolve evidenceArtifact
 * in its trusted store and authenticate evaluator lineage, full artifact/scope inspection and
 * completion before issuing hostSeals. Never copy these from a model payload or seal mere flags.
 * The pure comparator checks receipt/seal joins; it does not authenticate a caller or read storage.
 */
export const qualityComparisonEvaluationCoverageSchema = z.strictObject({
  runs: z.array(qualityComparisonRunEvaluationSchema),
  omissions: z.array(qualityComparisonOmissionEvaluationSchema),
  hostSeals: z.array(z.strictObject({ sealId: id, receiptDigest: digest })),
});

export const qualityComparisonInputSchema = z.strictObject({
  version: z.literal(1),
  manifest: z.array(qualityComparisonManifestEntrySchema),
  protocol: qualityComparisonProtocolSchema,
  outputs: z.array(qualityComparisonOutputSchema),
  assessments: z.array(qualityComparisonAssessmentSchema),
  diagnostics: z.array(qualityComparisonDiagnosticSchema),
  evaluationCoverage: qualityComparisonEvaluationCoverageSchema,
  evaluatorUsage: z.array(
    z.strictObject({
      evaluationId: id,
      evaluatorAgentId: id,
      githubWriteCount: count,
      manualChanges: z.boolean(),
      usage: qualityComparisonUsageSchema,
    }),
  ),
});

export type QualityComparisonUsage = z.infer<typeof qualityComparisonUsageSchema>;
export type QualityComparisonManifestEntry = z.infer<typeof qualityComparisonManifestEntrySchema>;
export type QualityComparisonProtocol = z.infer<typeof qualityComparisonProtocolSchema>;
export type QualityComparisonOutput = z.infer<typeof qualityComparisonOutputSchema>;
export type QualityComparisonAssessment = z.infer<typeof qualityComparisonAssessmentSchema>;
export type QualityComparisonDiagnostic = z.infer<typeof qualityComparisonDiagnosticSchema>;
export type QualityComparisonRunEvaluation = z.infer<typeof qualityComparisonRunEvaluationSchema>;
export type QualityComparisonOmissionEvaluation = z.infer<typeof qualityComparisonOmissionEvaluationSchema>;
export type QualityComparisonEvaluationCoverage = z.infer<typeof qualityComparisonEvaluationCoverageSchema>;
export type QualityComparisonInput = z.infer<typeof qualityComparisonInputSchema>;
export type QualityComparisonVariant = QualityComparisonOutput["variant"];

export const qualityComparisonIssueCodeSchema = z.enum([
  "INVALID_INPUT",
  "INVALID_COHORT",
  "DUPLICATE_PR",
  "MANIFEST_DIGEST_MISMATCH",
  "INVALID_RUN_BINDINGS",
  "DUPLICATE_RUN_ID",
  "DUPLICATE_RUN_SLOT",
  "MISSING_RUN",
  "UNEXPECTED_RUN",
  "RUN_COUNT_MISMATCH",
  "RUN_BINDING_MISMATCH",
  "PROTOCOL_DIGEST_MISMATCH",
  "SELECTION_NOT_FROZEN",
  "SNAPSHOT_MISMATCH",
  "CORPUS_MISMATCH",
  "MODEL_POLICY_MISMATCH",
  "MODEL_REQUEST_MISMATCH",
  "PROFILE_MISMATCH",
  "RUNTIME_MISMATCH",
  "PROMPT_MISMATCH",
  "BUDGET_MISMATCH",
  "INCOMPLETE_RUN",
  "DISPLAY_LOSS",
  "DUPLICATE_FINDING_ID",
  "GITHUB_WRITE",
  "MANUAL_INTERVENTION",
  "MISSING_ASSESSMENT",
  "DUPLICATE_ASSESSMENT",
  "UNEXPECTED_ASSESSMENT",
  "ASSESSMENT_ARTIFACT_MISMATCH",
  "EVALUATOR_NOT_BOUND",
  "EVALUATOR_NOT_INDEPENDENT",
  "REVIEWER_BINDING_MISMATCH",
  "INSUFFICIENT_EVIDENCE",
  "CONFLICTING_BUG_ASSESSMENTS",
  "MATERIAL_OUTPUT_UNRESOLVED",
  "MATERIAL_DIAGNOSTIC_UNRESOLVED",
  "UNRESOLVED_COULD_CHANGE_GATE",
  "INVALID_DIAGNOSTIC",
  "INVALID_EVALUATOR_USAGE",
  "MISSING_EVALUATION_COVERAGE",
  "DUPLICATE_EVALUATION_COVERAGE",
  "INCOMPLETE_EVALUATION_COVERAGE",
  "EVALUATION_COVERAGE_MISMATCH",
  "EVALUATION_SEAL_MISMATCH",
  "INVALID_OMISSION_BINDINGS",
  "BASELINE_BUG_LOST",
  "BASELINE_FREQUENCY_DECREASED",
  "NO_SUPPORTED_GAIN",
  "FALSE_POSITIVES_INCREASED",
]);

const issueSchema = z.strictObject({
  code: qualityComparisonIssueCodeSchema,
  status: z.enum(["fail", "inconclusive"]),
  prId: id.nullable(),
  runId: id.nullable(),
  findingId: id.nullable(),
  bugId: id.nullable(),
  detail: z.string(),
});
const statusSchema = z.enum(["pass", "fail", "inconclusive"]);
const variantCountsSchema = z.strictObject({
  runs: count,
  completeRuns: count,
  deliveryValidRuns: count,
  deliveredFindings: count,
  supported: count,
  falsePositive: count,
  outputUnresolved: count,
  supportedOccurrences: count,
  falsePositiveOccurrences: count,
  outputUnresolvedOccurrences: count,
  unassessedFindings: count,
  duplicateBugFindings: count,
});
const runStatsSchema = z.strictObject({
  runId: id,
  prId: id,
  variant,
  repeat,
  complete: z.boolean(),
  deliveryValid: z.boolean(),
  evaluationComplete: z.boolean(),
  assessmentComplete: z.boolean(),
  intendedFindingCount: count,
  deliveredFindingCount: count,
  supportedCount: count,
  falsePositiveCount: count,
  outputUnresolvedCount: count,
  supportedBugIds: ids,
  falsePositiveBugIds: ids,
  outputUnresolvedBugIds: ids,
  unassessedFindingIds: ids,
  duplicateBugFindings: count,
  usage: qualityComparisonUsageSchema,
});
const variantStatsSchema = z.strictObject({
  runIds: ids,
  supportedBugIds: ids,
  falsePositiveBugIds: ids,
  outputUnresolvedBugIds: ids,
  counts: variantCountsSchema,
});
const diagnosticCountsSchema = z.strictObject({ supported: count, refuted: count, unresolved: count });
const perPRSchema = z.strictObject({
  prId: id,
  status: statusSchema,
  omissionEvaluationComplete: z.boolean(),
  baseline: variantStatsSchema,
  improved: variantStatsSchema,
  gainedBugIds: ids,
  lostBugIds: ids,
  frequencies: z.array(
    z.strictObject({
      bugId: id,
      baseline: count,
      improved: count,
      baselineFalsePositive: count,
      improvedFalsePositive: count,
      baselineUnresolved: count,
      improvedUnresolved: count,
    }),
  ),
  runs: z.array(runStatsSchema),
  costs: z.strictObject({ baseline: qualityComparisonUsageSchema, improved: qualityComparisonUsageSchema }),
  diagnostics: z.strictObject({
    diagnosticIds: ids,
    internalCandidate: diagnosticCountsSchema,
    evaluatorOnly: diagnosticCountsSchema,
  }),
});
const costSummarySchema = z.strictObject({ recordedRuns: count, usage: qualityComparisonUsageSchema });
export const qualityComparisonVerdictSchema = z.strictObject({
  status: statusSchema,
  reasons: z.array(issueSchema),
  caseIds: z.array(z.enum(QUALITY_COMPARISON_CASE_IDS)),
  perPR: z.array(perPRSchema),
  totals: z.strictObject({
    requiredPRs: z.literal(5),
    observedPRs: count,
    requiredRuns: z.literal(20),
    observedRuns: count,
    completeRuns: count,
    deliveryValidRuns: count,
    evaluationCompleteRuns: count,
    omissionCompletePRs: count,
    baseline: variantCountsSchema,
    improved: variantCountsSchema,
    gainedBugs: count,
    lostBugs: count,
  }),
  caveats: z.array(z.string()),
  costs: z.strictObject({
    baseline: costSummarySchema,
    improved: costSummarySchema,
    reviewer: costSummarySchema,
    evaluator: costSummarySchema,
    combined: costSummarySchema,
  }),
});
export type QualityComparisonVerdict = z.infer<typeof qualityComparisonVerdictSchema>;
export type QualityComparisonIssue = z.infer<typeof issueSchema>;
type RunStats = z.infer<typeof runStatsSchema>;
type VariantStats = z.infer<typeof variantStatsSchema>;
type Assessment = QualityComparisonAssessment | QualityComparisonDiagnostic;
type IssueContext = Partial<Pick<QualityComparisonIssue, "prId" | "runId" | "findingId" | "bugId">>;

const caveats = [
  "Independent agent assessments are fallible evidence judgments, not objective gold labels or population precision/recall.",
  "A pass applies only to this preselected five-PR, two-repeat cohort; it does not promise general accuracy or authorize rollout.",
  "Only complete, fully displayed final findings enter supported/false-positive sets; internal and evaluator-only diagnostics never add gain or retention.",
  "The caller must supply retained host-owned protocol, agent lineage, artifact, display and no-write records; hashes and asserted IDs alone do not authenticate them.",
  "Evaluation coverage requires host-authenticated sealed evidence for all twenty final outputs and five precommitted never-proposed scopes, including clean runs. Structural coverage does not prove semantic truth or exhaustive recall.",
  "Canonical bug/claim equivalence is an explicit evaluator judgment scoped to a PR, never inferred from titles or raw finding counts.",
  "Unknown usage remains null, not zero. Evaluator costs are separate; summed durations are resource time, not end-to-end wall latency.",
  "No model, corpus, renderer, source code, GitHub write, or benchmark execution is performed by this comparator.",
];

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compare);
}
function canonical(value: unknown): string {
  return canonicalizeJson(value as JsonValue);
}
function slot(run: { prId: string; variant: QualityComparisonVariant; repeat: number }): string {
  return canonical([run.prId, run.variant, run.repeat]);
}
function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return canonical(sorted(left)) === canonical(sorted(right));
}
function unique<T>(items: readonly T[], key: (item: T) => string): boolean {
  return new Set(items.map(key)).size === items.length;
}
function grouped<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name) ?? [];
    group.push(item);
    groups.set(name, group);
  }
  return groups;
}

/** Array order is not selection identity; exact PR/snapshot/corpus records are. */
export function qualityComparisonManifestDigest(manifest: readonly QualityComparisonManifestEntry[]): string {
  const entries = manifest.map((entry) => qualityComparisonManifestEntrySchema.parse(entry));
  return canonicalJsonSha256(
    entries.sort((left, right) => compare(left.id, right.id) || compare(canonical(left), canonical(right))),
  );
}
/** Variant prompts are independently pinned, never compared for cross-variant equality. */
export function qualityComparisonProtocolDigest(protocol: QualityComparisonProtocol): string {
  const parsed = qualityComparisonProtocolSchema.parse(protocol);
  return canonicalJsonSha256({
    ...parsed,
    runBindings: parsed.runBindings
      .map((binding) => ({
        ...binding,
        reviewerAgentIds: sorted(binding.reviewerAgentIds),
        evaluatorAgentIds: sorted(binding.evaluatorAgentIds),
      }))
      .sort((left, right) => compare(left.runId, right.runId) || compare(canonical(left), canonical(right))),
    omissionBindings: parsed.omissionBindings.sort((left, right) => compare(canonical(left), canonical(right))),
  });
}

/** Content binding only, not authentication; hostSeals must be read from trusted host storage. */
export function qualityComparisonEvaluationReceiptDigest(
  receipt: QualityComparisonRunEvaluation | QualityComparisonOmissionEvaluation,
): string {
  const parsed = z
    .union([qualityComparisonRunEvaluationSchema, qualityComparisonOmissionEvaluationSchema])
    .parse(receipt);
  const value =
    parsed.scope === "final_output"
      ? parsed
      : {
          ...parsed,
          runArtifacts: parsed.runArtifacts.sort((left, right) => compare(canonical(left), canonical(right))),
        };
  return canonicalJsonSha256(value as JsonValue);
}

// Do not let schema parsing invoke accessors or silently discard symbols, hidden fields, holes or prototypes.
function assertJson(value: unknown, active = new Set<object>(), depth = 0): void {
  if (depth > 64) throw new TypeError("JSON nesting exceeds 64 levels");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || active.has(value)) throw new TypeError("Expected acyclic JSON data");
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== (array ? Array.prototype : Object.prototype) && !(prototype === null && !array)) {
    throw new TypeError("Expected plain JSON data");
  }
  active.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (array && keys.length !== value.length + 1) throw new TypeError("Expected a dense JSON array");
  for (const key of keys) {
    if (array && key === "length") continue;
    if (typeof key !== "string") throw new TypeError("JSON symbols are not supported");
    if (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)) {
      throw new TypeError("Unexpected JSON array property");
    }
    const descriptor = descriptors[key];
    if (!descriptor?.enumerable || !("value" in descriptor)) throw new TypeError("Expected JSON data properties");
    assertJson(descriptor.value, active, depth + 1);
  }
  active.delete(value);
}

function unknownUsage(): QualityComparisonUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
    durationMs: null,
  };
}
function sumUsage(usages: readonly QualityComparisonUsage[], complete: boolean): QualityComparisonUsage {
  const result = unknownUsage();
  if (!complete || usages.length === 0) return result;
  for (const key of Object.keys(result) as (keyof QualityComparisonUsage)[]) {
    const values = usages.map((usage) => usage[key]);
    if (values.some((value) => value === null)) continue;
    const sum = (values as number[]).sort((left, right) => left - right).reduce((total, value) => total + value, 0);
    if (Number.isFinite(sum) && sum <= Number.MAX_SAFE_INTEGER) result[key] = sum;
  }
  return result;
}
function emptyCounts(): VariantStats["counts"] {
  return {
    runs: 0,
    completeRuns: 0,
    deliveryValidRuns: 0,
    deliveredFindings: 0,
    supported: 0,
    falsePositive: 0,
    outputUnresolved: 0,
    supportedOccurrences: 0,
    falsePositiveOccurrences: 0,
    outputUnresolvedOccurrences: 0,
    unassessedFindings: 0,
    duplicateBugFindings: 0,
  };
}
function variantStats(runs: readonly RunStats[]): VariantStats {
  const supportedBugIds = sorted(runs.flatMap((run) => run.supportedBugIds));
  const falsePositiveBugIds = sorted(runs.flatMap((run) => run.falsePositiveBugIds));
  const outputUnresolvedBugIds = sorted(runs.flatMap((run) => run.outputUnresolvedBugIds));
  return {
    runIds: sorted(runs.map((run) => run.runId)),
    supportedBugIds,
    falsePositiveBugIds,
    outputUnresolvedBugIds,
    counts: {
      runs: runs.length,
      completeRuns: runs.filter((run) => run.complete).length,
      deliveryValidRuns: runs.filter((run) => run.deliveryValid).length,
      deliveredFindings: runs.reduce((total, run) => total + run.deliveredFindingCount, 0),
      supported: supportedBugIds.length,
      falsePositive: falsePositiveBugIds.length,
      outputUnresolved: outputUnresolvedBugIds.length,
      supportedOccurrences: runs.reduce((total, run) => total + run.supportedBugIds.length, 0),
      falsePositiveOccurrences: runs.reduce((total, run) => total + run.falsePositiveBugIds.length, 0),
      outputUnresolvedOccurrences: runs.reduce((total, run) => total + run.outputUnresolvedBugIds.length, 0),
      unassessedFindings: runs.reduce((total, run) => total + run.unassessedFindingIds.length, 0),
      duplicateBugFindings: runs.reduce((total, run) => total + run.duplicateBugFindings, 0),
    },
  };
}
function verdictStatus(reasons: readonly QualityComparisonIssue[]): QualityComparisonVerdict["status"] {
  return reasons.some((reason) => reason.status === "inconclusive")
    ? "inconclusive"
    : reasons.length > 0
      ? "fail"
      : "pass";
}
function emptyVerdict(): QualityComparisonVerdict {
  const cost = () => ({ recordedRuns: 0, usage: unknownUsage() });
  return {
    status: "inconclusive",
    reasons: [],
    caseIds: [...QUALITY_COMPARISON_CASE_IDS],
    perPR: [],
    caveats: [...caveats],
    totals: {
      requiredPRs: 5,
      observedPRs: 0,
      requiredRuns: 20,
      observedRuns: 0,
      completeRuns: 0,
      deliveryValidRuns: 0,
      evaluationCompleteRuns: 0,
      omissionCompletePRs: 0,
      baseline: emptyCounts(),
      improved: emptyCounts(),
      gainedBugs: 0,
      lostBugs: 0,
    },
    costs: { baseline: cost(), improved: cost(), reviewer: cost(), evaluator: cost(), combined: cost() },
  };
}

/**
 * Pure C9 gate over host-bound no-write observations. Invalid/missing/confounded observations are
 * inconclusive (even when partial metrics also fail). Never select a best repeat or repair inputs.
 * This verifies structural bindings, not the authenticity or semantic truth of external artifacts.
 */
export function evaluateQualityComparison(input: unknown): QualityComparisonVerdict {
  const result = emptyVerdict();
  const issue = (
    code: QualityComparisonIssue["code"],
    detail: string,
    context: IssueContext = {},
    status: "fail" | "inconclusive" = "inconclusive",
  ) => {
    result.reasons.push({
      code,
      status,
      prId: context.prId ?? null,
      runId: context.runId ?? null,
      findingId: context.findingId ?? null,
      bugId: context.bugId ?? null,
      detail,
    });
  };
  let data: QualityComparisonInput;
  try {
    assertJson(input);
    canonical(input); // Unicode scalar and finite-number validation, without JSON.stringify coercions.
    const parsed = qualityComparisonInputSchema.safeParse(input);
    if (!parsed.success) {
      for (const error of parsed.error.issues) issue("INVALID_INPUT", `${error.path.join(".")}: ${error.message}`);
      result.reasons.sort((left, right) => compare(canonical(left), canonical(right)));
      return qualityComparisonVerdictSchema.parse(result);
    }
    data = parsed.data;
  } catch (error) {
    issue("INVALID_INPUT", error instanceof Error ? error.message : "Expected strict JSON input");
    return qualityComparisonVerdictSchema.parse(result);
  }

  const { manifest, protocol, outputs, assessments, diagnostics } = data;
  // Parsing owns these copies. Stable traversal also makes ambiguous/invalid record diagnostics deterministic.
  outputs.sort((left, right) => compare(canonical(left), canonical(right)));
  result.totals.observedPRs = manifest.length;
  result.totals.observedRuns = outputs.length;
  if (manifest.length !== 5) issue("INVALID_COHORT", "Exactly five preselected PRs are required");
  if (!unique(manifest, (pr) => pr.id) || !unique(manifest, (pr) => canonical([pr.repo.toLowerCase(), pr.pr]))) {
    issue("DUPLICATE_PR", "PR IDs and repository/PR identities must be unique");
  }
  if (qualityComparisonManifestDigest(manifest) !== protocol.manifestDigest)
    issue("MANIFEST_DIGEST_MISMATCH", "Selected PR records differ from the frozen manifest");
  const protocolDigest = qualityComparisonProtocolDigest(protocol);
  const prs = grouped(manifest, (pr) => pr.id);
  const bindings = grouped(protocol.runBindings, (binding) => binding.runId);
  const bindingSlots = grouped(protocol.runBindings, slot);
  const outputIds = grouped(outputs, (output) => output.runId);
  const outputSlots = grouped(outputs, slot);
  const reviewerIds = new Set(protocol.runBindings.flatMap((binding) => binding.reviewerAgentIds));
  const evaluatorIds = new Set(protocol.runBindings.flatMap((binding) => binding.evaluatorAgentIds));
  if (
    protocol.runBindings.length !== 20 ||
    [...bindings.values(), ...bindingSlots.values()].some((group) => group.length !== 1)
  ) {
    issue("INVALID_RUN_BINDINGS", "Admission must bind exactly twenty unique run IDs and PR/variant/repeat slots");
  }
  if (protocol.deadlineMs !== QUALITY_COMPARISON_DEADLINE_MS)
    issue("BUDGET_MISMATCH", "The frozen pilot budget must be sixty minutes for both variants");
  for (const binding of protocol.runBindings) {
    if (
      prs.get(binding.prId)?.length !== 1 ||
      !unique(binding.reviewerAgentIds, (value) => value) ||
      !unique(binding.evaluatorAgentIds, (value) => value)
    ) {
      issue("INVALID_RUN_BINDINGS", "Run binding has an unknown PR or duplicate agent IDs", binding);
    }
    if (binding.evaluatorAgentIds.some((agent) => reviewerIds.has(agent)))
      issue("EVALUATOR_NOT_INDEPENDENT", "An evaluator is also a reviewer in this cohort", binding);
  }
  for (const prId of sorted(manifest.map((pr) => pr.id))) {
    for (const kind of ["baseline", "improved"] as const) {
      for (const iteration of [1, 2] as const) {
        const key = slot({ prId, variant: kind, repeat: iteration });
        if (bindingSlots.get(key)?.length !== 1)
          issue("INVALID_RUN_BINDINGS", `Missing or repeated ${kind} repeat ${iteration} admission`, { prId });
        if (!outputSlots.has(key))
          issue("MISSING_RUN", `Missing ${kind} repeat ${iteration}; required denominator remains twenty`, { prId });
      }
    }
  }
  if (outputs.length !== 20)
    issue("RUN_COUNT_MISMATCH", "All twenty run outcomes, including failed runs, must be retained");

  const coverage = data.evaluationCoverage;
  const receipts = [...coverage.runs, ...coverage.omissions];
  const coverageIds = grouped(receipts, (receipt) => receipt.coverageId);
  const receiptSealIds = grouped(receipts, (receipt) => receipt.sealId);
  const hostSeals = grouped(coverage.hostSeals, (seal) => seal.sealId);
  const runCoverage = grouped(coverage.runs, (receipt) => receipt.runId);
  const omissionCoverage = grouped(coverage.omissions, (receipt) => receipt.prId);
  const omissionBindings = grouped(protocol.omissionBindings, (binding) => binding.prId);
  const evaluatedRuns = new Map<string, QualityComparisonRunEvaluation>();
  const evaluatedOmissions = new Map<string, QualityComparisonOmissionEvaluation>();
  if (protocol.omissionBindings.length !== 5 || [...omissionBindings.values()].some((group) => group.length !== 1)) {
    issue(
      "INVALID_OMISSION_BINDINGS",
      "Admission must bind exactly one never-proposed evaluation scope per selected PR",
    );
  }
  for (const binding of protocol.omissionBindings) {
    const prBindings = protocol.runBindings.filter((run) => run.prId === binding.prId);
    if (
      prs.get(binding.prId)?.length !== 1 ||
      prBindings.length !== 4 ||
      !prBindings.every((run) => run.evaluatorAgentIds.includes(binding.evaluatorAgentId))
    ) {
      issue(
        "INVALID_OMISSION_BINDINGS",
        "Never-proposed scope must bind the selected PR and an evaluator admitted for its four runs",
        binding,
      );
    }
    if (reviewerIds.has(binding.evaluatorAgentId))
      issue("EVALUATOR_NOT_INDEPENDENT", "Never-proposed evaluator is a cohort reviewer", binding);
  }
  for (const seal of coverage.hostSeals) {
    if (hostSeals.get(seal.sealId)?.length !== 1 || receiptSealIds.get(seal.sealId)?.length !== 1) {
      issue("EVALUATION_SEAL_MISMATCH", "Each host seal must bind exactly one evaluation receipt");
    }
  }
  const validateReceipt = (receipt: QualityComparisonRunEvaluation | QualityComparisonOmissionEvaluation): boolean => {
    const before = result.reasons.length;
    const context = { prId: receipt.prId, runId: receipt.scope === "final_output" ? receipt.runId : null };
    const prGroup = prs.get(receipt.prId);
    const pr = prGroup?.length === 1 ? prGroup[0] : undefined;
    if (coverageIds.get(receipt.coverageId)?.length !== 1 || receiptSealIds.get(receipt.sealId)?.length !== 1) {
      issue("DUPLICATE_EVALUATION_COVERAGE", "Coverage and seal IDs cannot be reused between runs or scopes", context);
    }
    const seals = hostSeals.get(receipt.sealId);
    if (seals?.length !== 1 || seals[0]?.receiptDigest !== qualityComparisonEvaluationReceiptDigest(receipt)) {
      issue("EVALUATION_SEAL_MISMATCH", "Receipt does not match a unique host-authenticated immutable seal", context);
    }
    if (
      !pr ||
      receipt.protocolDigest !== protocolDigest ||
      receipt.snapshotDigest !== pr.snapshotDigest ||
      receipt.corpusDigest !== pr.corpusDigest
    ) {
      issue(
        "EVALUATION_COVERAGE_MISMATCH",
        "Evaluation receipt differs from the admitted PR, protocol, snapshot or corpus",
        context,
      );
    }
    if (receipt.status !== "completed" || receipt.incompleteReason !== undefined) {
      issue(
        "INCOMPLETE_EVALUATION_COVERAGE",
        receipt.incompleteReason ?? "Required independent evaluation did not complete",
        context,
      );
    }
    if (reviewerIds.has(receipt.evaluatorAgentId))
      issue("EVALUATOR_NOT_INDEPENDENT", "Coverage evaluator is a cohort reviewer", context);
    if (receipt.scope === "final_output") {
      const runGroup = outputIds.get(receipt.runId);
      const output = runGroup?.length === 1 ? runGroup[0] : undefined;
      const bindingGroup = bindings.get(receipt.runId);
      const binding = bindingGroup?.length === 1 ? bindingGroup[0] : undefined;
      if (runCoverage.get(receipt.runId)?.length !== 1)
        issue("DUPLICATE_EVALUATION_COVERAGE", "Final-output coverage must occur exactly once per run", context);
      if (
        !output ||
        !binding ||
        output.prId !== receipt.prId ||
        binding.prId !== receipt.prId ||
        output.artifactDigest !== receipt.artifactDigest ||
        output.snapshotDigest !== receipt.snapshotDigest ||
        output.corpusDigest !== receipt.corpusDigest
      ) {
        issue(
          "EVALUATION_COVERAGE_MISMATCH",
          "Final-output evaluation does not bind the exact retained run artifact and PR",
          context,
        );
      }
      if (!binding?.evaluatorAgentIds.includes(receipt.evaluatorAgentId))
        issue("EVALUATOR_NOT_BOUND", "Coverage evaluator is not host-admitted for this run", context);
    } else {
      const scopeBindings = omissionBindings.get(receipt.prId);
      const scopeBinding = scopeBindings?.length === 1 ? scopeBindings[0] : undefined;
      if (omissionCoverage.get(receipt.prId)?.length !== 1)
        issue("DUPLICATE_EVALUATION_COVERAGE", "Never-proposed coverage must occur exactly once per PR", context);
      if (!scopeBinding || scopeBinding.scopeDigest !== receipt.scopeDigest)
        issue("EVALUATION_COVERAGE_MISMATCH", "Never-proposed scope differs from precommitted admission", context);
      if (scopeBinding?.evaluatorAgentId !== receipt.evaluatorAgentId)
        issue("EVALUATOR_NOT_BOUND", "Never-proposed evaluator differs from host admission", context);
      const prRuns = outputs.filter((output) => output.prId === receipt.prId);
      const admitted = protocol.runBindings.filter((binding) => binding.prId === receipt.prId);
      if (
        receipt.runArtifacts.length !== 4 ||
        !unique(receipt.runArtifacts, (entry) => entry.runId) ||
        prRuns.length !== 4 ||
        admitted.length !== 4 ||
        !sameIds(
          receipt.runArtifacts.map((entry) => entry.runId),
          admitted.map((entry) => entry.runId),
        ) ||
        receipt.runArtifacts.some(
          (entry) =>
            !prRuns.some((output) => output.runId === entry.runId && output.artifactDigest === entry.artifactDigest),
        )
      ) {
        issue(
          "EVALUATION_COVERAGE_MISMATCH",
          "Never-proposed scope must cover all four exact final artifacts for the PR",
          context,
        );
      }
    }
    return before === result.reasons.length;
  };
  for (const receipt of coverage.runs) {
    if (validateReceipt(receipt)) evaluatedRuns.set(receipt.runId, receipt);
  }
  for (const receipt of coverage.omissions) {
    if (validateReceipt(receipt)) evaluatedOmissions.set(receipt.prId, receipt);
  }
  for (const binding of protocol.runBindings) {
    if (!runCoverage.has(binding.runId))
      issue(
        "MISSING_EVALUATION_COVERAGE",
        "Required run lacks independent evaluation coverage, including when no findings were delivered",
        binding,
      );
  }
  for (const pr of manifest) {
    if (!omissionBindings.has(pr.id))
      issue("INVALID_OMISSION_BINDINGS", "Selected PR has no precommitted never-proposed scope", { prId: pr.id });
    if (!omissionCoverage.has(pr.id))
      issue("MISSING_EVALUATION_COVERAGE", "Selected PR lacks never-proposed evaluation coverage", { prId: pr.id });
  }
  result.totals.evaluationCompleteRuns = evaluatedRuns.size;
  result.totals.omissionCompletePRs = evaluatedOmissions.size;

  const assessmentGroups = grouped(assessments, (assessment) => canonical([assessment.runId, assessment.findingId]));
  const validAssessments = new Set<QualityComparisonAssessment>();
  const validDiagnostics = new Set<QualityComparisonDiagnostic>();
  const judgments = new Map<string, Set<string>>();
  const contextFor = (assessment: Assessment): IssueContext => ({
    runId: assessment.runId,
    prId: outputIds.get(assessment.runId)?.[0]?.prId ?? null,
    findingId: "findingId" in assessment ? assessment.findingId : null,
    bugId: assessment.bugId,
  });
  const validateAssessment = (assessment: Assessment): boolean => {
    const context = contextFor(assessment);
    const before = result.reasons.length;
    const runGroup = outputIds.get(assessment.runId);
    const output = runGroup?.length === 1 ? runGroup[0] : undefined;
    const bindingGroup = bindings.get(assessment.runId);
    const binding = bindingGroup?.length === 1 ? bindingGroup[0] : undefined;
    if (!output) issue("UNEXPECTED_ASSESSMENT", "Assessment does not bind one retained run", context);
    if (output && assessment.artifactDigest !== output.artifactDigest)
      issue("ASSESSMENT_ARTIFACT_MISMATCH", "Assessment refers to different final artifact bytes", context);
    if (!binding?.evaluatorAgentIds.includes(assessment.evaluatorAgentId))
      issue("EVALUATOR_NOT_BOUND", "Evaluator identity is not registered in host admission", context);
    if (reviewerIds.has(assessment.evaluatorAgentId))
      issue("EVALUATOR_NOT_INDEPENDENT", "Reviewer cannot independently evaluate this cohort", context);
    const evaluation =
      "source" in assessment && assessment.source === "evaluator_only"
        ? evaluatedOmissions.get(output?.prId ?? "")
        : evaluatedRuns.get(assessment.runId);
    if (!evaluation || evaluation.evaluatorAgentId !== assessment.evaluatorAgentId) {
      issue(
        "EVALUATION_COVERAGE_MISMATCH",
        "Assessment evaluator does not match completed host-sealed scope coverage",
        context,
      );
    }
    if (
      assessment.reviewerAgentIds !== undefined &&
      (!binding ||
        !unique(assessment.reviewerAgentIds, (value) => value) ||
        !sameIds(assessment.reviewerAgentIds, binding.reviewerAgentIds))
    ) {
      issue("REVIEWER_BINDING_MISMATCH", "Evaluator-provided reviewer IDs disagree with host lineage", context);
    }
    if (
      (assessment.disposition === "supported" && assessment.evidence.length === 0) ||
      (assessment.disposition === "refuted" && assessment.counterevidence.length === 0) ||
      assessment.evidence.length + assessment.counterevidence.length === 0
    ) {
      issue(
        "INSUFFICIENT_EVIDENCE",
        "Supported needs evidence, refuted needs counterevidence, and unresolved needs an explanation",
        context,
      );
    }
    if (result.reasons.length !== before) return false;
    const bugKey = canonical([context.prId, assessment.bugId]);
    const states = judgments.get(bugKey) ?? new Set<string>();
    states.add(assessment.disposition);
    judgments.set(bugKey, states);
    return true;
  };
  for (const assessment of assessments) {
    const valid = validateAssessment(assessment);
    const context = contextFor(assessment);
    const output = outputIds.get(assessment.runId)?.[0];
    const duplicate = assessmentGroups.get(canonical([assessment.runId, assessment.findingId]))?.length !== 1;
    const delivered = output?.deliveryFindingIds.includes(assessment.findingId) === true;
    if (duplicate)
      issue("DUPLICATE_ASSESSMENT", "Exactly one independent disposition is required per delivered finding", context);
    if (!delivered) issue("UNEXPECTED_ASSESSMENT", "Non-delivered findings belong only in diagnostics", context);
    if (assessment.disposition === "unresolved" && assessment.material)
      issue("MATERIAL_OUTPUT_UNRESOLVED", "Important final-output assessment is unresolved", context);
    if (valid && !duplicate && delivered) validAssessments.add(assessment);
  }
  const diagnosticIds = grouped(diagnostics, (diagnostic) => diagnostic.diagnosticId);
  for (const diagnostic of diagnostics) {
    const valid = validateAssessment(diagnostic);
    const context = contextFor(diagnostic);
    const sourceValid =
      diagnostic.source === "evaluator_only"
        ? diagnostic.stage === "never_proposed"
        : diagnostic.stage !== "never_proposed";
    const identityValid = diagnosticIds.get(diagnostic.diagnosticId)?.length === 1;
    if (!sourceValid || !identityValid)
      issue("INVALID_DIAGNOSTIC", "Diagnostic IDs must be unique and source/stage must agree", context);
    if (diagnostic.disposition === "unresolved" && diagnostic.material)
      issue("MATERIAL_DIAGNOSTIC_UNRESOLVED", "Diagnostic uncertainty can change the final-delivery gate", context);
    if (valid && sourceValid && identityValid) validDiagnostics.add(diagnostic);
  }
  for (const [key, states] of judgments) {
    if (states.has("supported") && states.has("refuted")) {
      const [prId, bugId] = JSON.parse(key) as [string, string];
      issue("CONFLICTING_BUG_ASSESSMENTS", "Canonical bug/claim has conflicting supported and refuted judgments", {
        prId,
        bugId,
      });
    }
  }

  const runStats: RunStats[] = [];
  for (const output of outputs) {
    const prGroup = prs.get(output.prId);
    const pr = prGroup?.length === 1 ? prGroup[0] : undefined;
    const bindingGroup = bindings.get(output.runId);
    const binding = bindingGroup?.length === 1 ? bindingGroup[0] : undefined;
    if (outputIds.get(output.runId)?.length !== 1)
      issue("DUPLICATE_RUN_ID", "Run IDs cannot be reused or overwritten", output);
    if (outputSlots.get(slot(output))?.length !== 1)
      issue("DUPLICATE_RUN_SLOT", "A repeat cannot be replaced by an extra/better outcome", output);
    if (!pr || !binding) issue("UNEXPECTED_RUN", "Run was not uniquely admitted for the selected cohort", output);
    if (binding && slot(output) !== slot(binding))
      issue("RUN_BINDING_MISMATCH", "Run ID changed its PR, variant or repeat", output);
    if (output.protocolDigest !== protocolDigest)
      issue("PROTOCOL_DIGEST_MISMATCH", "Run does not bind the frozen protocol", output);
    if (output.startedSequence <= protocol.selectionSequence)
      issue("SELECTION_NOT_FROZEN", "Selection must precede all outputs in host event order", output);
    if (pr && output.snapshotDigest !== pr.snapshotDigest)
      issue("SNAPSHOT_MISMATCH", "Run snapshot differs from the selected head/base identity", output);
    if (
      pr &&
      (output.corpusDigest !== pr.corpusDigest ||
        output.rootManifestDigest !== pr.rootManifestDigest ||
        output.objectManifestDigest !== pr.objectManifestDigest)
    ) {
      issue("CORPUS_MISMATCH", "Reviewer corpus, exact roots or object closure differs from admission", output);
    }
    for (const [field, code] of [
      ["modelPolicyDigest", "MODEL_POLICY_MISMATCH"],
      ["modelRequestDigest", "MODEL_REQUEST_MISMATCH"],
      ["profileDigest", "PROFILE_MISMATCH"],
      ["runtimeDigest", "RUNTIME_MISMATCH"],
      ["deadlineMs", "BUDGET_MISMATCH"],
    ] as const) {
      if (output[field] !== protocol[field]) issue(code, `Run ${field} differs from the matched protocol`, output);
    }
    if (output.promptDigest !== protocol.promptDigests[output.variant])
      issue("PROMPT_MISMATCH", "Variant prompt differs from its precommitted prompt", output);
    if (output.githubWriteCount !== 0) issue("GITHUB_WRITE", "Comparison requires zero GitHub mutations", output);
    if (output.manualChanges)
      issue("MANUAL_INTERVENTION", "Manually altered outputs/methods cannot establish this comparison", output);
    if (!output.complete || output.incompleteReason !== undefined)
      issue("INCOMPLETE_RUN", output.incompleteReason ?? "Required run did not complete", output);
    const uniqueFindings =
      unique(output.deliveryFindingIds, (value) => value) && unique(output.intendedFindingIds, (value) => value);
    if (!uniqueFindings)
      issue("DUPLICATE_FINDING_ID", "Finding IDs must be unique; duplicate bugs use distinct finding IDs", output);
    const displayValid = output.fullDisplayVerified && sameIds(output.deliveryFindingIds, output.intendedFindingIds);
    if (!displayValid) issue("DISPLAY_LOSS", "Intended and fully displayed finding sets do not correspond", output);
    const deliveryValid = output.complete && output.incompleteReason === undefined && uniqueFindings && displayValid;
    const supported = new Set<string>();
    const refuted = new Set<string>();
    const unresolved = new Set<string>();
    const unassessed: string[] = [];
    const assessedBugIds: string[] = [];
    for (const findingId of sorted(output.deliveryFindingIds)) {
      const records = assessmentGroups.get(canonical([output.runId, findingId]));
      const assessment = records?.length === 1 ? records[0] : undefined;
      if (!assessment || !validAssessments.has(assessment)) {
        unassessed.push(findingId);
        issue("MISSING_ASSESSMENT", "Delivered finding has no unique admissible independent assessment", {
          ...output,
          findingId,
        });
        continue;
      }
      if (!deliveryValid) continue;
      assessedBugIds.push(assessment.bugId);
      if (assessment.disposition === "supported") supported.add(assessment.bugId);
      else if (assessment.disposition === "refuted") refuted.add(assessment.bugId);
      else unresolved.add(assessment.bugId);
    }
    runStats.push({
      runId: output.runId,
      prId: output.prId,
      variant: output.variant,
      repeat: output.repeat,
      complete: output.complete && output.incompleteReason === undefined,
      deliveryValid,
      evaluationComplete: evaluatedRuns.has(output.runId),
      assessmentComplete: evaluatedRuns.has(output.runId) && unassessed.length === 0,
      intendedFindingCount: output.intendedFindingIds.length,
      deliveredFindingCount: output.deliveryFindingIds.length,
      supportedCount: supported.size,
      falsePositiveCount: refuted.size,
      outputUnresolvedCount: unresolved.size,
      supportedBugIds: sorted(supported),
      falsePositiveBugIds: sorted(refuted),
      outputUnresolvedBugIds: sorted(unresolved),
      unassessedFindingIds: sorted(unassessed),
      duplicateBugFindings: assessedBugIds.length - new Set(assessedBugIds).size,
      usage: output.usage,
    });
  }

  for (const prId of sorted(manifest.map((pr) => pr.id))) {
    const runs = runStats
      .filter((run) => run.prId === prId)
      .sort(
        (left, right) =>
          compare(left.variant, right.variant) ||
          left.repeat - right.repeat ||
          compare(left.runId, right.runId) ||
          compare(canonical(left), canonical(right)),
      );
    const baseline = variantStats(runs.filter((run) => run.variant === "baseline"));
    const improved = variantStats(runs.filter((run) => run.variant === "improved"));
    const gainedBugIds = improved.supportedBugIds.filter((bug) => !baseline.supportedBugIds.includes(bug));
    const lostBugIds = baseline.supportedBugIds.filter((bug) => !improved.supportedBugIds.includes(bug));
    const bugs = sorted(
      runs.flatMap((run) => [...run.supportedBugIds, ...run.falsePositiveBugIds, ...run.outputUnresolvedBugIds]),
    );
    const frequency = (
      bug: string,
      kind: QualityComparisonVariant,
      field: "supportedBugIds" | "falsePositiveBugIds" | "outputUnresolvedBugIds",
    ) => new Set(runs.filter((run) => run.variant === kind && run[field].includes(bug)).map((run) => run.repeat)).size;
    const frequencies = bugs.map((bugId) => ({
      bugId,
      baseline: frequency(bugId, "baseline", "supportedBugIds"),
      improved: frequency(bugId, "improved", "supportedBugIds"),
      baselineFalsePositive: frequency(bugId, "baseline", "falsePositiveBugIds"),
      improvedFalsePositive: frequency(bugId, "improved", "falsePositiveBugIds"),
      baselineUnresolved: frequency(bugId, "baseline", "outputUnresolvedBugIds"),
      improvedUnresolved: frequency(bugId, "improved", "outputUnresolvedBugIds"),
    }));
    for (const bugId of lostBugIds)
      issue(
        "BASELINE_BUG_LOST",
        "Baseline final supported bug is absent from improved final outputs",
        { prId, bugId },
        "fail",
      );
    for (const entry of frequencies) {
      if (entry.improved < entry.baseline)
        issue(
          "BASELINE_FREQUENCY_DECREASED",
          "Improved final delivery frequency is below baseline across both repeats",
          { prId, bugId: entry.bugId },
          "fail",
        );
    }
    const diagnosticCounts = (source: QualityComparisonDiagnostic["source"]) => {
      const selected = diagnostics.filter(
        (item) => validDiagnostics.has(item) && contextFor(item).prId === prId && item.source === source,
      );
      const size = (state: Assessment["disposition"]) =>
        new Set(selected.filter((item) => item.disposition === state).map((item) => item.bugId)).size;
      return { supported: size("supported"), refuted: size("refuted"), unresolved: size("unresolved") };
    };
    result.perPR.push({
      prId,
      status: "pass",
      baseline,
      improved,
      gainedBugIds,
      lostBugIds,
      frequencies,
      runs,
      omissionEvaluationComplete: evaluatedOmissions.has(prId),
      costs: {
        baseline: sumUsage(
          runs.filter((run) => run.variant === "baseline").map((run) => run.usage),
          baseline.counts.runs === 2 &&
            new Set(runs.filter((run) => run.variant === "baseline").map((run) => run.repeat)).size === 2,
        ),
        improved: sumUsage(
          runs.filter((run) => run.variant === "improved").map((run) => run.usage),
          improved.counts.runs === 2 &&
            new Set(runs.filter((run) => run.variant === "improved").map((run) => run.repeat)).size === 2,
        ),
      },
      diagnostics: {
        diagnosticIds: sorted(
          diagnostics.filter((item) => contextFor(item).prId === prId).map((item) => item.diagnosticId),
        ),
        internalCandidate: diagnosticCounts("internal_candidate"),
        evaluatorOnly: diagnosticCounts("evaluator_only"),
      },
    });
  }
  for (const kind of ["baseline", "improved"] as const) {
    // PR identity is part of every aggregate bug key; the same local ID on two PRs counts twice.
    const total = emptyCounts();
    for (const pr of result.perPR) {
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += pr[kind].counts[key];
    }
    result.totals[kind] = total;
  }
  result.totals.completeRuns = runStats.filter((run) => run.complete).length;
  result.totals.deliveryValidRuns = runStats.filter((run) => run.deliveryValid).length;
  result.totals.gainedBugs = result.perPR.reduce((total, pr) => total + pr.gainedBugIds.length, 0);
  result.totals.lostBugs = result.perPR.reduce((total, pr) => total + pr.lostBugIds.length, 0);
  if (result.totals.gainedBugs === 0)
    issue("NO_SUPPORTED_GAIN", "No new canonical supported bug was delivered by improved", {}, "fail");
  if (result.totals.improved.falsePositive > result.totals.baseline.falsePositive)
    issue("FALSE_POSITIVES_INCREASED", "Unique final-output false positives increased", {}, "fail");

  for (const diagnostic of diagnostics) {
    if (!validDiagnostics.has(diagnostic) || diagnostic.disposition !== "unresolved") continue;
    const context = contextFor(diagnostic);
    const pr = result.perPR.find((entry) => entry.prId === context.prId);
    if (pr?.frequencies.some((entry) => entry.bugId === diagnostic.bugId)) {
      issue(
        "UNRESOLVED_COULD_CHANGE_GATE",
        "Diagnostic uncertainty concerns a canonical bug/claim used in the final-output gate",
        context,
      );
    }
  }

  // A model's material=false cannot hide output uncertainty that could overturn a gate condition.
  // Worst case: baseline unresolved claims are supported; improved unresolved claims are false positives.
  const uncertain = assessments.filter(
    (assessment) => validAssessments.has(assessment) && assessment.disposition === "unresolved",
  );
  if (uncertain.length > 0) {
    let retained = true;
    let stable = true;
    let certainGain = 0;
    let possibleImprovedFP = 0;
    for (const pr of result.perPR) {
      const possibleBaseline = new Set([...pr.baseline.supportedBugIds, ...pr.baseline.outputUnresolvedBugIds]);
      retained &&= [...possibleBaseline].every((bug) => pr.improved.supportedBugIds.includes(bug));
      certainGain += pr.improved.supportedBugIds.filter((bug) => !possibleBaseline.has(bug)).length;
      possibleImprovedFP += new Set([...pr.improved.falsePositiveBugIds, ...pr.improved.outputUnresolvedBugIds]).size;
      for (const bug of possibleBaseline) {
        const possibleFrequency = new Set(
          pr.runs
            .filter(
              (run) =>
                run.variant === "baseline" &&
                (run.supportedBugIds.includes(bug) || run.outputUnresolvedBugIds.includes(bug)),
            )
            .map((run) => run.repeat),
        ).size;
        stable &&= possibleFrequency <= (pr.frequencies.find((entry) => entry.bugId === bug)?.improved ?? 0);
      }
    }
    if (!retained || !stable || certainGain === 0 || possibleImprovedFP > result.totals.baseline.falsePositive) {
      for (const assessment of uncertain)
        issue(
          "UNRESOLVED_COULD_CHANGE_GATE",
          "Worst-case unresolved classification does not preserve all pass conditions",
          contextFor(assessment),
        );
    }
  }

  const evaluationIds = grouped(data.evaluatorUsage, (usage) => usage.evaluationId);
  let evaluatorUsageValid = true;
  for (const usage of data.evaluatorUsage) {
    if (usage.githubWriteCount !== 0)
      issue("GITHUB_WRITE", "Independent evaluation must also perform zero GitHub mutations");
    if (usage.manualChanges)
      issue("MANUAL_INTERVENTION", "Manually altered evaluator outcomes cannot establish this comparison");
    if (
      evaluationIds.get(usage.evaluationId)?.length !== 1 ||
      !evaluatorIds.has(usage.evaluatorAgentId) ||
      reviewerIds.has(usage.evaluatorAgentId)
    ) {
      evaluatorUsageValid = false;
      issue(
        "INVALID_EVALUATOR_USAGE",
        "Evaluator usage requires unique execution IDs and host-bound independent agent identities",
      );
    }
  }
  const completeRoster =
    outputs.length === 20 &&
    protocol.runBindings.length === 20 &&
    [...outputIds.values(), ...outputSlots.values(), ...bindings.values(), ...bindingSlots.values()].every(
      (group) => group.length === 1,
    ) &&
    outputs.every((output) => {
      const binding = bindings.get(output.runId)?.[0];
      return binding !== undefined && slot(output) === slot(binding);
    });
  const costFor = (selected: QualityComparisonOutput[], expected: number) => ({
    recordedRuns: selected.length,
    usage: sumUsage(
      selected.map((output) => output.usage),
      completeRoster && selected.length === expected,
    ),
  });
  result.costs.baseline = costFor(
    outputs.filter((output) => output.variant === "baseline"),
    10,
  );
  result.costs.improved = costFor(
    outputs.filter((output) => output.variant === "improved"),
    10,
  );
  result.costs.reviewer = costFor(outputs, 20);
  const activeEvaluators = new Set(
    [...assessments, ...diagnostics, ...receipts].map((assessment) => assessment.evaluatorAgentId),
  );
  const recordedEvaluators = new Set(data.evaluatorUsage.map((usage) => usage.evaluatorAgentId));
  result.costs.evaluator = {
    recordedRuns: data.evaluatorUsage.length,
    usage: sumUsage(
      data.evaluatorUsage.map((usage) => usage.usage),
      evaluatorUsageValid && [...activeEvaluators].every((agent) => recordedEvaluators.has(agent)),
    ),
  };
  result.costs.combined = {
    recordedRuns: outputs.length + data.evaluatorUsage.length,
    usage: sumUsage([result.costs.reviewer.usage, result.costs.evaluator.usage], true),
  };
  result.reasons = [...new Map(result.reasons.map((reason) => [canonical(reason), reason])).values()].sort(
    (left, right) => compare(canonical(left), canonical(right)),
  );
  result.status = verdictStatus(result.reasons);
  for (const pr of result.perPR)
    pr.status = verdictStatus(result.reasons.filter((reason) => reason.prId === null || reason.prId === pr.prId));
  return qualityComparisonVerdictSchema.parse(result);
}
