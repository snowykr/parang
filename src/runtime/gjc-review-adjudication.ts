import { isDeepStrictEqual } from "node:util";
import { isValidAllocatedTaskId } from "@gajae-code/coding-agent/task/id";
import { sha256Hex } from "../contracts/canonical.js";
import {
  type NativeReviewAnalysis,
  parseNativeReviewAnalysis,
  parseNativeReviewFindings,
  ReviewResultError,
} from "../review/analysis.js";
import type { AttributionIndependentEvidence } from "../review/attribution.js";
import { CANDIDATE_LEDGER_POLICY } from "./gjc-review-policy.js";

export const REVIEW_ADJUDICATION_ERROR = "Review candidate adjudication is incomplete or invalid";

export const REVIEW_ADJUDICATION_REASONS = ["countercheck_incomplete", "ledger_overflow"] as const;
export type ReviewAdjudicationReason = (typeof REVIEW_ADJUDICATION_REASONS)[number];

/** A fixed, non-secret rejection raised when approval lacks the required independent adjudication. */
export class ReviewAdjudicationError extends Error {
  override readonly name = "ReviewAdjudicationError";
  readonly reason: ReviewAdjudicationReason;

  constructor(reason: ReviewAdjudicationReason) {
    super(REVIEW_ADJUDICATION_ERROR);
    this.reason = reason;
  }
}

export interface ReviewAdjudicationJudgment {
  readonly requiredCounterchecks: number;
  readonly completedCounterchecks: number;
  readonly dismissed: number;
  readonly downgraded: number;
  readonly satisfied: boolean;
}

interface AdjudicationEvaluation extends ReviewAdjudicationJudgment {
  /** Candidate keys whose disposition in the analysis requires a completed independent countercheck. */
  readonly required: ReadonlySet<string>;
  /** Required candidate keys that still lack a completed independent refuted countercheck. */
  readonly missingCounterchecks: readonly string[];
  /** Overlapping candidate keys or ambiguous final matches block satisfaction regardless of counterchecks. */
  readonly conflicted: boolean;
  readonly exact: boolean;
  readonly logical: boolean;
  readonly multiKey: boolean;
  readonly detail: MultiKeyDetail | undefined;
  readonly sameTitle: boolean;
  readonly overflow: boolean;
}

/** The gate's adjudication state between coordinator turns; it never latches a rejection. */
export interface ReviewAdjudicationStatus {
  readonly satisfied: boolean;
  readonly reason: ReviewAdjudicationReason | null;
  readonly conflicted: boolean;
  readonly missingCounterchecks: readonly string[];
}

/** Fixed, non-secret failure flags for one unsuccessful adjudication or restoration. */
export interface ReviewAdjudicationReceipt {
  readonly overflow: boolean;
  readonly exact: boolean;
  readonly logical: boolean;
  readonly multiKey: boolean;
  readonly sameTitle: boolean;
  readonly missing: number;
  readonly restoration: "blocked" | "unapplied" | "check" | "baseline" | null;
}

interface MultiKeyDetail {
  readonly titleOnly: boolean;
  readonly citationOnly: boolean;
  readonly mixed: boolean;
}

export type ReviewAdjudicationDetail =
  | MultiKeyDetail
  | {
      readonly site: boolean;
      readonly axes: boolean;
      readonly disposition: boolean;
      readonly blocked: boolean;
      readonly ambiguous: boolean;
      readonly unmatched: boolean;
    };

export interface ReviewCandidateFindingMatch {
  readonly candidate: string;
  readonly findingIndex: number;
}

export interface ReviewRestorationPlan {
  readonly matches: readonly ReviewCandidateFindingMatch[];
  readonly blocked: readonly string[];
}

export interface ReviewRestorationMismatch {
  readonly candidate: string;
  readonly reason: "site" | "axes" | "disposition" | "blocked" | "ambiguous" | "unmatched";
}

export interface ReviewCandidateDisposition {
  readonly candidate: string;
  readonly axes: readonly string[];
  readonly severity?: Severity;
  readonly blocking: boolean;
}

export interface ReviewCompletedCountercheck {
  readonly candidate: string;
  readonly outcome: "refuted" | "confirmed";
}

/**
 * Candidate keys a single bounded steering turn may ask fresh independent
 * counterchecks for. Overflow and ambiguous keys stay fail-closed, and a
 * satisfied gate never steers.
 */
export function steerableCounterchecks(status: ReviewAdjudicationStatus): readonly string[] {
  if (status.satisfied || status.reason !== "countercheck_incomplete" || status.conflicted) return [];
  return status.missingCounterchecks;
}

// Mirrors the SDK placeholder-yield check (`findPlaceholderYieldPath` and its
// helpers in task/executor.ts, not exported in 0.22.2), including the JSON-string
// normalization it runs first. A test pins it against `finalizeSubprocessOutput`.
const PLACEHOLDER_YIELD_PATTERNS = [
  /^see (?:the )?message body(?:\b|[\s—:.,-])/i,
  /^(?:complete\s+\w+\s+)?returned inline(?:\b|[\s—:.,-])/i,
  /^leader persists(?:\b|[\s—:.,-])/i,
  /^caller persists(?:\b|[\s—:.,-])/i,
];
const PLACEHOLDER_YIELD_FIELDS = new Set(["artifactmarkdown", "finalmarkdown", "fullplan", "markdown", "planmarkdown"]);
function placeholderString(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 && trimmed.length <= 500 && PLACEHOLDER_YIELD_PATTERNS.some((pattern) => pattern.test(trimmed))
  );
}
function placeholderPath(value: unknown, depth: number, inspectStrings: boolean): boolean {
  if (typeof value === "string") return inspectStrings && placeholderString(value);
  if (!value || typeof value !== "object" || depth > 4) return false;
  if (Array.isArray(value)) return value.some((item) => placeholderPath(item, depth + 1, false));
  return Object.entries(value).some(([key, item]) =>
    placeholderPath(item, depth + 1, PLACEHOLDER_YIELD_FIELDS.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase())),
  );
}
/** Whether the SDK rejects this successful yield's data as a placeholder for the real payload. */
export function placeholderYield(data: unknown): boolean {
  let value: unknown = data ?? null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("["))
      try {
        value = JSON.parse(trimmed) as unknown;
      } catch {}
  }
  return placeholderPath(value, 0, true);
}

const SEVERITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
type Severity = keyof typeof SEVERITY_RANK;
export const REVIEW_ADJUDICATION_RECEIPT_LIMIT = 512;
const MAX_REQUEST_TASKS = 512;

export type ReviewAttributionCheckRegistration = string | { readonly digest: string; readonly assignment?: string };

export interface ReviewCandidateReport {
  /** 1-based index in the submitting axis critic's findings array. */
  readonly ordinal: number;
  /** Exact identifying hash including citation location and axes, required to retain a candidate. */
  readonly identity: string;
  /** Hash of the root-cause fields with citation location but without axes, used for legacy matching. */
  readonly rootIdentity: string;
  /** Exact raw text, complete witness and disposition hash without axes, used for provisional union ownership. */
  readonly ownershipRoot?: string;
  /** Parser-normalized ownership root used only to match a final frozen finding. */
  readonly normalizedOwnershipRoot?: string;
  /** Parser-normalized text and complete witness hash without axes or disposition, used for pure downgrades. */
  readonly ownershipWitness?: string;
  /** Hash of the root-cause text without citation or axes, used to resolve a unique citation correction. */
  readonly logicalRoot: string;
  /** Hash of revision, normalized path, cited range and quote binding a confirmed restoration. */
  readonly site: string;
  /** Hashes of single identifying keys, used only to detect ambiguous collisions. */
  readonly keys: readonly string[];
  readonly severity?: Severity;
  readonly blocking: boolean;
  readonly axes: readonly string[];
}

type CandidateDiffFieldName =
  | "title"
  | "explanation"
  | "action"
  | "axes"
  | "severity"
  | "blocking"
  | "evidence"
  | "attribution";

const CANDIDATE_DIFF_FIELD_ORDER: readonly CandidateDiffFieldName[] = [
  "title",
  "explanation",
  "action",
  "axes",
  "severity",
  "blocking",
  "evidence",
  "attribution",
];

/** Hashed comparable draft/candidate fields; raw text is never retained or rendered. */
interface CandidateContentFields {
  readonly title: string;
  readonly explanation: string;
  readonly action: string;
  readonly evidence: string;
  readonly attribution: string;
}

interface MutableCandidate {
  readonly candidate: string;
  readonly rootIdentity: string;
  readonly ownershipRoot: string | undefined;
  readonly normalizedOwnershipRoot: string | undefined;
  readonly ownershipWitness: string | undefined;
  readonly logicalRoot: string;
  /** Submitting axes already mapped into this provisional owner. */
  readonly sources: Set<string>;
  /** Accepted origin keys (`axis:0-based-ordinal`) merged into this provisional owner. */
  readonly originKeys: Set<string>;
  /** Same-axis duplicate or duplicate-claim root: never retained or reused as a union owner. */
  ownershipAmbiguous: boolean;
  /** Single site from the canonical countercheck assignment; confirmation restores only this site. */
  confirmationSite: string | undefined;
  readonly keys: Set<string>;
  severity?: Severity;
  blocking: boolean;
  readonly axes: Set<string>;
  candidateFields: CandidateContentFields | undefined;
}

interface MutableFinding {
  readonly identity: string | undefined;
  readonly ownershipIdentity: string | undefined;
  readonly ownershipWitness: string | undefined;
  readonly rootIdentity: string | undefined;
  readonly logicalRoot: string | undefined;
  readonly logicalIdentity: string | undefined;
  readonly site: string | undefined;
  readonly axes: ReadonlySet<string>;
  readonly keys: Set<string>;
  readonly severity?: Severity;
  readonly blocking: boolean;
  readonly fields: CandidateContentFields | undefined;
}

interface RequestTaskBase {
  readonly kind: "countercheck" | "attribution-check";
  readonly toolCallId: string;
  readonly taskId: string;
  readonly assignmentHash: string;
  readonly epoch: number;
  readonly nonce: string;
  active: boolean;
  boundChildId: string | null;
}

interface CountercheckRequestTask extends RequestTaskBase {
  readonly kind: "countercheck";
  readonly candidate: string;
  /** True only for a completed refuted countercheck; dismissal adjudication never accepts confirmed. */
  completed: boolean;
  /** Any valid completed countercheck outcome, including confirmed and unresolved. */
  outcome: CountercheckOutcome | null;
}

type CompletedAttributionCheck = {
  readonly outcome: "confirmed" | "refuted";
  readonly evidence: readonly AttributionIndependentEvidence[];
};

interface AttributionCheckResult {
  readonly outcome: AttributionCheckYieldOutcome;
  readonly evidence: readonly AttributionIndependentEvidence[];
}

interface AttributionCheckRequestTask extends RequestTaskBase {
  readonly kind: "attribution-check";
  readonly witnessDigest: string;
  /** Set only for a completed confirmed or refuted check; unresolved never enters this field. */
  result: CompletedAttributionCheck | null;
}

type AdjudicationRequestTask = CountercheckRequestTask | AttributionCheckRequestTask;

interface StagedCall {
  readonly toolCallId: string;
  readonly epoch: number;
  readonly nonce: string;
  readonly requests: AdjudicationRequestTask[];
  readonly hookStaged: boolean;
  cleaned: boolean;
}

interface LedgerPrivateState {
  readonly attributionAssignments: Map<string, string | null>;
  readonly countercheckAssignments: Map<string, string>;
  readonly calls: Map<string, StagedCall>;
  epoch: number;
}

const ledgerPrivate = new WeakMap<object, LedgerPrivateState>();
const reportSource = new WeakMap<ReviewCandidateReport, unknown>();

function privateState(ledger: ReviewAdjudicationLedger): LedgerPrivateState {
  let state = ledgerPrivate.get(ledger);
  if (state === undefined) {
    state = {
      attributionAssignments: new Map<string, string | null>(),
      countercheckAssignments: new Map<string, string>(),
      calls: new Map<string, StagedCall>(),
      epoch: 0,
    };
    ledgerPrivate.set(ledger, state);
  }
  return state;
}

function requestedTaskId(childId: string): string | null {
  if (!isValidAllocatedTaskId(childId)) return null;
  const segment = childId.slice(childId.lastIndexOf(".") + 1);
  const dash = segment.indexOf("-");
  if (dash <= 0) return null;
  return segment.slice(dash + 1);
}

function boundedJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? "{}" : text.slice(0, 16_384);
  } catch {
    return "{}";
  }
}

function countercheckAssignment(axis: string, ordinal: number, source: unknown): string | undefined {
  const item = record(source);
  if (!item) return undefined;
  const evidence = record(item.evidence);
  const attribution = record(item.attribution);
  return `countercheck ${axis}:${ordinal}\nReview axis ${axis}.\nIndependently countercheck this single admitted critic candidate with the strongest unresolved hypothesis.\nCandidate: ${boundedJson(
    {
      title: item.title,
      explanation: item.explanation,
      action: item.action,
      severity: item.severity,
      blocking: item.blocking,
      axes: item.axes,
      evidence,
      attribution,
    },
  )}`;
}

interface RequestChild {
  readonly id: string;
  request: AdjudicationRequestTask | null;
  progressStatus: string | null;
  /** The first terminal progress status is latched and duplicates never overwrite it. */
  progressTerminal: boolean;
  progressValid: boolean;
  /** Countercheck outcome for a completed countercheck progress. */
  progressOutcome: CountercheckOutcome | null;
  /** Confirmed or refuted result for a completed attribution-check progress. */
  progressAttribution: CompletedAttributionCheck | null;
  lifecycleStatus: string | null;
  /** The first terminal lifecycle status is latched and duplicates never overwrite it. */
  lifecycleTerminal: boolean;
  /** This child identity restarted, regressed or reported a second terminal and cannot bind a request. */
  reused: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Removes the SDK duplicate-launch policy from every task item (and the request)
 * so a review task call never cancels an admitted running critic or check child.
 */
export function stripTaskDuplicatePolicy(args: unknown): void {
  const request = record(args);
  if (!request) return;
  delete request.duplicate_policy;
  if (!Array.isArray(request.tasks)) return;
  for (const value of request.tasks) {
    const task = record(value);
    if (task) delete task.duplicate_policy;
  }
}

function submissionRecord(data: unknown): Record<string, unknown> | undefined {
  const direct = record(data);
  if (direct) return direct;
  if (typeof data !== "string") return undefined;
  const trimmed = data.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return record(JSON.parse(trimmed) as unknown);
  } catch {
    return undefined;
  }
}

function stripLeadingDotSlashes(path: string): string {
  while (path.startsWith("./")) path = path.slice(2);
  return path;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function hashTuple(prefix: string, values: readonly (string | number)[]): string {
  return `${prefix}:${sha256Hex(JSON.stringify(values))}`;
}

function findingKeys(value: unknown): Set<string> {
  const item = record(value);
  const keys = new Set<string>();
  if (!item) return keys;
  if (typeof item.title === "string" && item.title.trim()) keys.add(hashTuple("title", [normalizeText(item.title)]));
  const evidence = record(item.evidence);
  if (evidence) {
    const path = typeof evidence.path === "string" ? stripLeadingDotSlashes(evidence.path.trim()) : "";
    const quote = typeof evidence.quote === "string" ? evidence.quote : "";
    if (path && quote) keys.add(hashTuple("citation", [path, quote]));
  }
  return keys;
}

function candidateContentFields(value: unknown): CandidateContentFields | undefined {
  const item = record(value);
  if (!item) return undefined;
  const text = (key: "title" | "explanation" | "action"): string =>
    typeof item[key] === "string" ? (item[key] as string) : "";
  const evidence = record(item.evidence);
  const evidenceValue = evidence
    ? [
        typeof evidence.revision === "string" ? evidence.revision : "",
        typeof evidence.path === "string" ? stripLeadingDotSlashes(evidence.path) : "",
        Number.isSafeInteger(evidence.startLine) ? (evidence.startLine as number) : -1,
        Number.isSafeInteger(evidence.endLine) ? (evidence.endLine as number) : -1,
        typeof evidence.quote === "string" ? evidence.quote : "",
      ]
    : null;
  const attribution = record(item.attribution);
  const anchorValue = (entry: unknown): unknown => {
    const anchor = record(entry);
    return anchor
      ? [
          typeof anchor.revision === "string" ? anchor.revision : "",
          typeof anchor.path === "string" ? stripLeadingDotSlashes(anchor.path) : "",
          Number.isSafeInteger(anchor.startLine) ? (anchor.startLine as number) : -1,
          Number.isSafeInteger(anchor.endLine) ? (anchor.endLine as number) : -1,
          typeof anchor.quote === "string" ? anchor.quote : "",
        ]
      : null;
  };
  const attributionValue = attribution
    ? [
        typeof attribution.trigger === "string" ? attribution.trigger : "",
        typeof attribution.before === "string" ? attribution.before : "",
        typeof attribution.after === "string" ? attribution.after : "",
        typeof attribution.causalPath === "string" ? attribution.causalPath : "",
        Array.isArray(attribution.anchors) ? attribution.anchors.map(anchorValue) : null,
      ]
    : null;
  return {
    title: hashTuple("field-title", [text("title")]),
    explanation: hashTuple("field-explanation", [text("explanation")]),
    action: hashTuple("field-action", [text("action")]),
    evidence: hashTuple("field-evidence", [JSON.stringify(evidenceValue) ?? ""]),
    attribution: hashTuple("field-attribution", [JSON.stringify(attributionValue) ?? ""]),
  };
}

function candidateFieldDifferences(
  candidate: MutableCandidate,
  finding: MutableFinding,
): readonly CandidateDiffFieldName[] {
  const candidateFields = candidate.candidateFields;
  const findingFields = finding.fields;
  if (candidateFields === undefined || findingFields === undefined) return [];
  const differing = new Set<CandidateDiffFieldName>();
  if (candidateFields.title !== findingFields.title) differing.add("title");
  if (candidateFields.explanation !== findingFields.explanation) differing.add("explanation");
  if (candidateFields.action !== findingFields.action) differing.add("action");
  if (candidateFields.evidence !== findingFields.evidence) differing.add("evidence");
  if (candidateFields.attribution !== findingFields.attribution) differing.add("attribution");
  if (candidate.axes.size !== finding.axes.size || [...candidate.axes].some((axis) => !finding.axes.has(axis)))
    differing.add("axes");
  if (candidate.severity !== finding.severity) differing.add("severity");
  if (candidate.blocking !== finding.blocking) differing.add("blocking");
  return CANDIDATE_DIFF_FIELD_ORDER.filter((field) => differing.has(field));
}

function parseSeverity(value: unknown): Severity | undefined {
  return typeof value === "string" && Object.hasOwn(SEVERITY_RANK, value) ? (value as Severity) : undefined;
}

function nonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const AXIS_ID = /^A[1-6]$/;

function validFindingIdentity(value: unknown): value is Record<string, unknown> {
  const item = record(value);
  if (!item) return false;
  if (!nonEmptyText(item.title) || !nonEmptyText(item.explanation) || !nonEmptyText(item.action)) return false;
  if (parseSeverity(item.severity) === undefined) return false;
  if (typeof item.blocking !== "boolean") return false;
  if (
    !Array.isArray(item.axes) ||
    item.axes.length === 0 ||
    item.axes.some((axis) => typeof axis !== "string" || !AXIS_ID.test(axis))
  )
    return false;
  const evidence = record(item.evidence);
  return evidence !== undefined && nonEmptyText(evidence.path) && nonEmptyText(evidence.quote);
}

interface FindingIdentities {
  readonly root: string;
  readonly identity: string;
  readonly logicalRoot: string;
  readonly logicalIdentity: string;
  readonly site: string;
  readonly axes: readonly string[];
}

// Attribution matches literal quotes within the range; whitespace can select a different line.
function citationLocation(evidence: Record<string, unknown>): string {
  const startLine = Number.isSafeInteger(evidence.startLine) ? (evidence.startLine as number) : "";
  const endLine = Number.isSafeInteger(evidence.endLine) ? (evidence.endLine as number) : "";
  return hashTuple("citation-location", [
    stripLeadingDotSlashes(evidence.path as string),
    startLine,
    endLine,
    typeof evidence.quote === "string" ? evidence.quote : "",
  ]);
}

function citationSite(evidence: Record<string, unknown>): string {
  const revision = typeof evidence.revision === "string" ? evidence.revision : "";
  return hashTuple("citation-site", [revision, citationLocation(evidence)]);
}

// Exact identity includes the cited path, range and quote so identical claims at
// independent same-file sites stay separate candidates. Minimal critic
// submissions may omit the evidence range; that is encoded as absent. A
// path-, range- or quote-corrected citation still resolves to the same
// candidate through the unique logical-identity fallback below.
function findingIdentities(value: unknown): FindingIdentities | undefined {
  if (!validFindingIdentity(value)) return undefined;
  const evidence = record(value.evidence)!;
  const title = normalizeText(value.title as string);
  const explanation = normalizeText(value.explanation as string);
  const action = normalizeText(value.action as string);
  const root = hashTuple("root", [title, explanation, action, citationLocation(evidence)]);
  const logicalRoot = hashTuple("logical-root", [title, explanation, action]);
  const axes = [...new Set(value.axes as readonly string[])].sort();
  return {
    root,
    identity: hashTuple("identity", [root, axes.join(",")]),
    logicalRoot,
    logicalIdentity: hashTuple("logical-identity", [logicalRoot, axes.join(",")]),
    site: citationSite(evidence),
    axes,
  };
}

function completeWitnessHash(value: Record<string, unknown>, normalizePaths: boolean): string | undefined {
  const evidence = record(value.evidence);
  if (
    !evidence ||
    !nonEmptyText(evidence.revision) ||
    !nonEmptyText(evidence.path) ||
    !Number.isSafeInteger(evidence.startLine) ||
    !Number.isSafeInteger(evidence.endLine) ||
    !nonEmptyText(evidence.quote)
  )
    return undefined;
  const attribution = record(value.attribution);
  if (
    !attribution ||
    !nonEmptyText(attribution.trigger) ||
    !nonEmptyText(attribution.before) ||
    !nonEmptyText(attribution.after) ||
    !nonEmptyText(attribution.causalPath) ||
    !Array.isArray(attribution.anchors) ||
    attribution.anchors.length === 0
  )
    return undefined;
  const witnessPath = (path: string): string => (normalizePaths ? stripLeadingDotSlashes(path) : path);
  const anchors: string[] = [];
  for (const anchorValue of attribution.anchors as readonly unknown[]) {
    const anchor = record(anchorValue);
    if (
      !anchor ||
      !nonEmptyText(anchor.revision) ||
      !nonEmptyText(anchor.path) ||
      !Number.isSafeInteger(anchor.startLine) ||
      !Number.isSafeInteger(anchor.endLine) ||
      !nonEmptyText(anchor.quote)
    )
      return undefined;
    anchors.push(
      hashTuple("anchor", [
        anchor.revision as string,
        witnessPath(anchor.path as string),
        anchor.startLine as number,
        anchor.endLine as number,
        anchor.quote as string,
      ]),
    );
  }
  return hashTuple("complete-witness", [
    evidence.revision as string,
    witnessPath(evidence.path as string),
    evidence.startLine as number,
    evidence.endLine as number,
    evidence.quote as string,
    attribution.trigger as string,
    attribution.before as string,
    attribution.after as string,
    attribution.causalPath as string,
    ...anchors,
  ]);
}

function exactOwnershipWitness(value: unknown): string | undefined {
  const item = record(value);
  if (!item || !validFindingIdentity(item)) return undefined;
  const witness = completeWitnessHash(item, true);
  if (witness === undefined) return undefined;
  return hashTuple("ownership-witness", [
    item.title as string,
    item.explanation as string,
    item.action as string,
    witness,
  ]);
}

function exactOwnershipRoot(value: unknown, normalizePaths: boolean): string | undefined {
  const item = record(value);
  if (!item || !validFindingIdentity(item)) return undefined;
  const witness = completeWitnessHash(item, normalizePaths);
  if (witness === undefined) return undefined;
  const severity = parseSeverity(item.severity);
  if (severity === undefined || typeof item.blocking !== "boolean") return undefined;
  return hashTuple("ownership-root", [
    item.title as string,
    item.explanation as string,
    item.action as string,
    witness,
    severity,
    item.blocking ? 1 : 0,
  ]);
}

function exactOwnershipIdentity(value: unknown): string | undefined {
  const root = exactOwnershipRoot(value, true);
  if (root === undefined) return undefined;
  const item = record(value)!;
  const axes = [...new Set(item.axes as readonly string[])].sort();
  return hashTuple("ownership-identity", [root, axes.join(",")]);
}

function candidateOwnershipIdentity(candidate: MutableCandidate): string | undefined {
  if (candidate.normalizedOwnershipRoot === undefined) return undefined;
  return hashTuple("ownership-identity", [candidate.normalizedOwnershipRoot, [...candidate.axes].sort().join(",")]);
}

function candidateIdentity(candidate: MutableCandidate): string {
  return hashTuple("identity", [candidate.rootIdentity, [...candidate.axes].sort().join(",")]);
}

function candidateLogicalIdentity(candidate: MutableCandidate): string {
  return hashTuple("logical-identity", [candidate.logicalRoot, [...candidate.axes].sort().join(",")]);
}

function dispositionDowngraded(candidate: MutableCandidate, finding: MutableFinding): boolean {
  const severityDowngraded =
    candidate.severity !== undefined &&
    (finding.severity === undefined || SEVERITY_RANK[finding.severity] > SEVERITY_RANK[candidate.severity]);
  const blockingDowngraded = candidate.blocking && !finding.blocking;
  return severityDowngraded || blockingDowngraded;
}

// A pure disposition downgrade keeps the exact raw text, complete witness and
// axes while lowering severity or clearing blocking. It stays separate from the
// ownership identity so disposition mismatches never form a provisional union.
function pureDowngradeMatch(candidate: MutableCandidate, finding: MutableFinding): boolean {
  if (candidate.ownershipWitness === undefined || finding.ownershipWitness === undefined) return false;
  if (candidate.ownershipWitness !== finding.ownershipWitness) return false;
  if (!dispositionDowngraded(candidate, finding)) return false;
  if (finding.axes.size !== candidate.axes.size) return false;
  for (const axis of candidate.axes) if (!finding.axes.has(axis)) return false;
  return true;
}

// Only a strict axis superset of the same root at the confirmed canonical site
// with the identical disposition may stand in for a dismissed candidate during
// the first restoration check. Everything else stays ambiguous and fails closed.
function overmergeRestoration(candidate: MutableCandidate, finding: MutableFinding): boolean {
  if (finding.rootIdentity === undefined || finding.rootIdentity !== candidate.rootIdentity) return false;
  if (candidate.confirmationSite === undefined || finding.site !== candidate.confirmationSite) return false;
  if (finding.severity !== candidate.severity || finding.blocking !== candidate.blocking) return false;
  if (finding.axes.size <= candidate.axes.size) return false;
  for (const axis of candidate.axes) if (!finding.axes.has(axis)) return false;
  return true;
}

const COUNTERCHECK_KEYS = ["candidate", "outcome", "evidence", "residualImpact"] as const;
const COUNTERCHECK_OUTCOMES = ["refuted", "confirmed", "unresolved"] as const;
type CountercheckOutcome = (typeof COUNTERCHECK_OUTCOMES)[number];
const COUNTERCHECK_REQUEST = /^countercheck\s+(A[1-6]:[1-9][0-9]*)(?=\s|$)/;

const ATTRIBUTION_CHECK_OUTCOMES = ["confirmed", "refuted", "unresolved"] as const;
type AttributionCheckYieldOutcome = (typeof ATTRIBUTION_CHECK_OUTCOMES)[number];
const WITNESS_DIGEST = /^[a-f0-9]{64}$/i;
const ATTRIBUTION_CHECK_REQUEST = /^attribution-check\s+([a-f0-9]{64})(?=\s|$)/i;
const ATTRIBUTION_CHECK_KEYS = ["witnessDigest", "outcome", "evidence", "rationale"] as const;
const ATTRIBUTION_EVIDENCE_KEYS = ["revision", "path", "startLine", "endLine", "quote"] as const;
const ATTRIBUTION_CHECK_DATA_KEYS = ["findings", "coverage", "limitations", "attributionCheck"] as const;
const MAX_ATTRIBUTION_EVIDENCE = 4;
const MAX_ATTRIBUTION_PATH_LENGTH = 512;
const MAX_ATTRIBUTION_QUOTE_LENGTH = 2_048;
const MAX_ATTRIBUTION_RANGE_LINES = 100;
const MAX_ATTRIBUTION_RATIONALE_LENGTH = 512;

function countercheckRequestCandidate(assignment: string): string | null {
  const firstLine = assignment.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return COUNTERCHECK_REQUEST.exec(firstLine)?.[1] ?? null;
}

function normalizeWitnessDigest(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return WITNESS_DIGEST.test(normalized) ? normalized : undefined;
}

function attributionCheckRequestDigest(assignment: string): string | null {
  const firstLine = assignment.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return normalizeWitnessDigest(ATTRIBUTION_CHECK_REQUEST.exec(firstLine)?.[1]) ?? null;
}

type CandidateMatch =
  | { readonly kind: "retained"; readonly findingIndex: number }
  | { readonly kind: "dismissed"; readonly ownedCitationOnly?: true }
  | { readonly kind: "conflicted"; readonly reason: "exact" | "logical" }
  | { readonly kind: "conflicted"; readonly reason: "multiKey"; readonly collision: keyof MultiKeyDetail };

function matchCandidates(
  candidates: readonly MutableCandidate[],
  findings: readonly MutableFinding[],
  confirmed: ReadonlySet<number>,
): readonly CandidateMatch[] {
  const resolved: Array<CandidateMatch | null> = candidates.map(() => null);
  const exactFindings = new Set<number>();
  const exactOwners = new Map<number, number[]>();
  const siteBoundMatch = (candidateIndex: number, candidate: MutableCandidate, finding: MutableFinding): boolean =>
    !confirmed.has(candidateIndex) ||
    (candidate.confirmationSite !== undefined && finding.site === candidate.confirmationSite);

  // Exact ownership and legacy identity matches are settled for every
  // candidate before any pure disposition downgrade is considered, so an
  // exact original never shadows a separately preserved downgraded original.
  // Disposition-exact ownership always outranks the disposition-free legacy
  // identity, including for confirmed restorations: same-root P1 and P2
  // originals must not collide through their shared legacy identity.
  const ownershipFindings = new Set<number>();
  const ownershipCandidateIndexes = new Set<number>();
  for (const [candidateIndex, candidate] of candidates.entries()) {
    if (candidate.ownershipAmbiguous) {
      resolved[candidateIndex] = { kind: "conflicted", reason: "exact" };
      continue;
    }
    const ownership = candidateOwnershipIdentity(candidate);
    if (ownership === undefined) continue;
    const ownershipMatches: number[] = [];
    for (const [findingIndex, finding] of findings.entries()) {
      if (!siteBoundMatch(candidateIndex, candidate, finding)) continue;
      if (finding.ownershipIdentity === ownership) ownershipMatches.push(findingIndex);
    }
    if (ownershipMatches.length === 0) continue;
    ownershipCandidateIndexes.add(candidateIndex);
    for (const findingIndex of ownershipMatches) {
      ownershipFindings.add(findingIndex);
      exactFindings.add(findingIndex);
    }
    if (ownershipMatches.length > 1) {
      resolved[candidateIndex] = { kind: "conflicted", reason: "exact" };
      continue;
    }
    const findingIndex = ownershipMatches[0]!;
    const owners = exactOwners.get(findingIndex);
    if (owners) owners.push(candidateIndex);
    else exactOwners.set(findingIndex, [candidateIndex]);
  }
  for (const [candidateIndex, candidate] of candidates.entries()) {
    if (resolved[candidateIndex] !== null || ownershipCandidateIndexes.has(candidateIndex)) continue;
    const confirmedCandidate = confirmed.has(candidateIndex);
    const identity = candidateIdentity(candidate);
    const legacyMatches: number[] = [];
    for (const [findingIndex, finding] of findings.entries()) {
      if (!siteBoundMatch(candidateIndex, candidate, finding)) continue;
      if (finding.identity === undefined || finding.identity !== identity) continue;
      // Unconfirmed candidates fall back only to the identical normalized
      // claim at the same site, axes and disposition; exact ownership above
      // stays authoritative and downgrades stay in their own stage.
      if (
        !confirmedCandidate &&
        (ownershipFindings.has(findingIndex) ||
          finding.site !== candidate.confirmationSite ||
          finding.severity !== candidate.severity ||
          finding.blocking !== candidate.blocking)
      )
        continue;
      legacyMatches.push(findingIndex);
    }
    if (legacyMatches.length === 0) continue;
    for (const findingIndex of legacyMatches) exactFindings.add(findingIndex);
    if (legacyMatches.length > 1 || legacyMatches.some((findingIndex) => ownershipFindings.has(findingIndex))) {
      resolved[candidateIndex] = { kind: "conflicted", reason: "exact" };
      continue;
    }
    const findingIndex = legacyMatches[0]!;
    const owners = exactOwners.get(findingIndex);
    if (owners) owners.push(candidateIndex);
    else exactOwners.set(findingIndex, [candidateIndex]);
  }
  for (const [findingIndex, owners] of exactOwners) {
    if (owners.length > 1) {
      for (const candidateIndex of owners) resolved[candidateIndex] = { kind: "conflicted", reason: "exact" };
      continue;
    }
    resolved[owners[0]!] = { kind: "retained", findingIndex };
  }

  // Only unmatched candidates may settle through a pure disposition downgrade
  // against unclaimed findings; collisions with exact or earlier downgrade
  // claims stay conflicted and fail closed.
  const downgradeOwners = new Map<number, number>();
  const conflictOwner = (findingIndex: number): void => {
    const exact = exactOwners.get(findingIndex);
    if (exact?.length === 1) resolved[exact[0]!] = { kind: "conflicted", reason: "exact" };
    const downgradeOwner = downgradeOwners.get(findingIndex);
    if (downgradeOwner !== undefined) resolved[downgradeOwner] = { kind: "conflicted", reason: "exact" };
  };
  for (const [candidateIndex, candidate] of candidates.entries()) {
    if (resolved[candidateIndex] !== null) continue;
    const downgrade: number[] = [];
    for (const [findingIndex, finding] of findings.entries()) {
      if (!siteBoundMatch(candidateIndex, candidate, finding)) continue;
      if (pureDowngradeMatch(candidate, finding)) downgrade.push(findingIndex);
    }
    if (downgrade.length === 0) continue;
    const collides = downgrade.some((findingIndex) => exactFindings.has(findingIndex));
    for (const findingIndex of downgrade) exactFindings.add(findingIndex);
    if (downgrade.length > 1 || collides) {
      resolved[candidateIndex] = { kind: "conflicted", reason: "exact" };
      for (const findingIndex of downgrade) conflictOwner(findingIndex);
      continue;
    }
    downgradeOwners.set(downgrade[0]!, candidateIndex);
  }
  for (const [findingIndex, candidateIndex] of downgradeOwners) {
    if (resolved[candidateIndex] !== null) continue;
    resolved[candidateIndex] = { kind: "retained", findingIndex };
  }

  // Only candidates and findings without an exact match may resolve through a
  // unique logical pair; any larger group is ambiguous and fails closed.
  const candidateGroups = new Map<string, number[]>();
  for (const [candidateIndex, candidate] of candidates.entries()) {
    // A confirmed candidate is bound to its original source site and never
    // resolves through a logical citation correction to a different site.
    if (resolved[candidateIndex] !== null || confirmed.has(candidateIndex)) continue;
    const logical = candidateLogicalIdentity(candidate);
    const indexes = candidateGroups.get(logical);
    if (indexes) indexes.push(candidateIndex);
    else candidateGroups.set(logical, [candidateIndex]);
  }
  const findingGroups = new Map<string, number[]>();
  for (const [findingIndex, finding] of findings.entries()) {
    if (exactFindings.has(findingIndex) || finding.logicalIdentity === undefined) continue;
    const indexes = findingGroups.get(finding.logicalIdentity);
    if (indexes) indexes.push(findingIndex);
    else findingGroups.set(finding.logicalIdentity, [findingIndex]);
  }
  for (const [logical, candidateIndexes] of candidateGroups) {
    const findingIndexes = findingGroups.get(logical) ?? [];
    if (candidateIndexes.length === 1 && findingIndexes.length === 1) {
      resolved[candidateIndexes[0]!] = { kind: "retained", findingIndex: findingIndexes[0]! };
      continue;
    }
    if (findingIndexes.length > 0 && (candidateIndexes.length > 1 || findingIndexes.length > 1)) {
      for (const candidateIndex of candidateIndexes)
        resolved[candidateIndex] = { kind: "conflicted", reason: "logical" };
    }
  }

  for (const [candidateIndex, candidate] of candidates.entries()) {
    if (resolved[candidateIndex] !== null) continue;
    let keyMatches = 0;
    let title = false;
    let citation = false;
    let ownedCitationCollision = true;
    for (const [findingIndex, finding] of findings.entries()) {
      // Count each finding once, but observe both keys even on the same finding.
      let overlaps = false;
      for (const key of finding.keys) {
        if (!candidate.keys.has(key)) continue;
        overlaps = true;
        if (key.startsWith("title:")) title = true;
        else if (key.startsWith("citation:")) citation = true;
      }
      if (!overlaps) continue;
      keyMatches += 1;
      const exact = exactOwners.get(findingIndex);
      // exactOwners records only unambiguous exact matches whose candidate
      // matched this single finding (multiple exact findings or multiple
      // candidate owners never register a length-1 entry), so each overlapping
      // finding has a distinct owner without a duplicate-owner check.
      if (exact?.length !== 1) {
        ownedCitationCollision = false;
        continue;
      }
      const ownerIndex = exact[0]!;
      const ownerMatch = resolved[ownerIndex];
      if (
        ownerMatch?.kind !== "retained" ||
        ownerMatch.findingIndex !== findingIndex ||
        dispositionDowngraded(candidates[ownerIndex]!, finding)
      )
        ownedCitationCollision = false;
    }
    // Sharing only a title or citation does not retain a candidate; multiple
    // collisions stay ambiguous and fail closed unless every overlapping
    // finding is uniquely exact-retained by a non-downgraded owner.
    const collision = title && citation ? "mixed" : title ? "titleOnly" : "citationOnly";
    const ownedCitationOnly = keyMatches > 1 && collision === "citationOnly" && ownedCitationCollision;
    resolved[candidateIndex] =
      keyMatches > 1 && !ownedCitationOnly
        ? { kind: "conflicted", reason: "multiKey", collision }
        : ownedCitationOnly
          ? { kind: "dismissed", ownedCitationOnly: true }
          : { kind: "dismissed" };
  }
  return resolved.map((match) => match!);
}

function captureFinding(value: unknown, ordinal: number): ReviewCandidateReport | undefined {
  const identities = findingIdentities(value);
  if (identities === undefined) return undefined;
  const item = record(value)!;
  const keys = findingKeys(item);
  if (keys.size === 0) return undefined;
  const severity = parseSeverity(item.severity);
  const blocking = item.blocking === true;
  // Consequential candidates are blocking or high-priority. Lower-priority
  // candidates never require an independent countercheck to be omitted.
  if (!blocking && severity !== "P0" && severity !== "P1") return undefined;
  const axes = [...new Set(item.axes as readonly string[])].sort();
  const ownershipRoot = exactOwnershipRoot(item, false);
  const normalizedOwnershipRoot = exactOwnershipRoot(item, true);
  const ownershipWitness = exactOwnershipWitness(item);
  return {
    ordinal,
    identity: identities.identity,
    rootIdentity: identities.root,
    ...(ownershipRoot === undefined ? {} : { ownershipRoot }),
    ...(normalizedOwnershipRoot === undefined ? {} : { normalizedOwnershipRoot }),
    ...(ownershipWitness === undefined ? {} : { ownershipWitness }),
    logicalRoot: identities.logicalRoot,
    site: identities.site,
    keys: [...keys],
    ...(severity === undefined ? {} : { severity }),
    blocking,
    axes,
  };
}

interface CandidateCapture {
  readonly reports: readonly ReviewCandidateReport[];
  readonly overflow: boolean;
}

function captureCriticSubmissionResult(data: unknown): CandidateCapture {
  const body = submissionRecord(data);
  if (!body || !Array.isArray(body.findings)) return { reports: [], overflow: false };
  const reports: ReviewCandidateReport[] = [];
  let overflow = false;
  for (const [index, item] of body.findings.entries()) {
    const report = captureFinding(item, index + 1);
    if (!report) continue;
    if (reports.length >= REVIEW_ADJUDICATION_RECEIPT_LIMIT) {
      overflow = true;
      break;
    }
    reportSource.set(report, item);
    reports.push(report);
  }
  return { reports, overflow };
}

/** Extracts only hashed candidate identities and fixed disposition fields from one critic submission. */
export function captureCriticSubmission(data: unknown): readonly ReviewCandidateReport[] {
  return captureCriticSubmissionResult(data).reports;
}

const SYNTHETIC_HEAD = "0".repeat(40);
const SYNTHETIC_BASE = "1".repeat(40);
const SYNTHETIC_AXES = {
  A1: { coverage: "Checked." },
  A2: { coverage: "Checked." },
  A3: { coverage: "Checked." },
  A4: { coverage: "Checked." },
  A5: { coverage: "Checked." },
  A6: { coverage: "Checked." },
};
const PARSER_FINDING_BATCH = 30;
const MAX_PREVIEW_INPUT_BYTES = 65_536;
const REVIEW_PREVIEW_HEADER = "Review preview only; final validation required.";
const REVIEW_PREVIEW_FAILURE = "Review preview unavailable.";

/** Structured outcome of one read-only preview attempt; never derived from response text. */
export interface ReviewPreviewResult {
  readonly response: string;
  readonly rejected: boolean;
  readonly conflictReturned: boolean;
}

/** Reuses the final analysis parser's v2 structure and finding validation. */
function parserAccepts(findings: readonly unknown[], limitations: readonly unknown[]): boolean {
  const payload = {
    schemaVersion: 2,
    headSha: SYNTHETIC_HEAD,
    baseSha: SYNTHETIC_BASE,
    summary: "Critic submission validation.",
    findings,
    verification: [],
    limitations,
    axes: SYNTHETIC_AXES,
  };
  try {
    parseNativeReviewAnalysis(JSON.stringify(payload), SYNTHETIC_HEAD, SYNTHETIC_BASE);
    return true;
  } catch (error) {
    if (error instanceof ReviewResultError) return false;
    throw error;
  }
}

function parsePreviewFindings(findingsJson: string): NativeReviewAnalysis["findings"] | undefined {
  if (typeof findingsJson !== "string") return undefined;
  const bytes = Buffer.byteLength(findingsJson, "utf8");
  if (bytes < 1 || bytes > MAX_PREVIEW_INPUT_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(findingsJson) as unknown;
  } catch {
    return undefined;
  }
  try {
    return parseNativeReviewFindings(parsed, false);
  } catch (error) {
    if (error instanceof ReviewResultError) return undefined;
    throw error;
  }
}

function validCoverage(value: unknown, ...keys: readonly string[]): boolean {
  const coverage = record(value);
  if (!coverage) return false;
  const entries = Object.entries(coverage);
  return entries.length === 1 && keys.includes(entries[0]![0]) && nonEmptyText(entries[0]![1]);
}

function validAttributionSubmissionCoverage(value: unknown): boolean {
  const coverage = record(value);
  if (!coverage) return false;
  const entries = Object.entries(coverage);
  return entries.length > 0 && entries.every(([key, entry]) => key.trim().length > 0 && nonEmptyText(entry));
}

function validCriticSubmissionBody(
  body: Record<string, unknown>,
  validSubmissionCoverage: (coverage: unknown) => boolean,
): boolean {
  if (!validSubmissionCoverage(body.coverage)) return false;
  const findings = body.findings;
  if (!Array.isArray(findings)) return false;
  const limitations = body.limitations === undefined ? [] : body.limitations;
  if (!Array.isArray(limitations) || !parserAccepts([], limitations)) return false;
  for (let start = 0; start < findings.length; start += PARSER_FINDING_BATCH) {
    if (!parserAccepts(findings.slice(start, start + PARSER_FINDING_BATCH), [])) return false;
  }
  return true;
}

/** Whether a raw yield is a complete v2 critic submission with coverage for its assigned axis. */
export function validReviewSubmission(data: unknown, axis: string): boolean {
  const body = submissionRecord(data);
  return body !== undefined && validCriticSubmissionBody(body, (coverage) => validCoverage(coverage, axis));
}

function countercheckOutcome(data: unknown, candidate: string): CountercheckOutcome | null {
  const body = submissionRecord(data);
  if (!body) return null;
  const axis = candidate.split(":")[0] ?? "";
  // A countercheck names either the counterchecked candidate scope or its axis.
  if (!validCriticSubmissionBody(body, (coverage) => validCoverage(coverage, axis, candidate))) return null;
  const countercheck = record(body.countercheck);
  if (!countercheck || !exactKeys(countercheck, COUNTERCHECK_KEYS) || countercheck.candidate !== candidate) return null;
  const outcome = countercheck.outcome;
  if (typeof outcome !== "string" || !COUNTERCHECK_OUTCOMES.includes(outcome as CountercheckOutcome)) return null;
  if (typeof countercheck.evidence !== "string" || countercheck.evidence.trim().length === 0) return null;
  if (typeof countercheck.residualImpact !== "string" || countercheck.residualImpact.trim().length === 0) return null;
  return outcome as CountercheckOutcome;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value);
  return present.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function normalizedIndependentPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = stripLeadingDotSlashes(value);
  if (
    path.length === 0 ||
    path.length > MAX_ATTRIBUTION_PATH_LENGTH ||
    path.startsWith("/") ||
    path.split("/").some((part) => part === ".." || part === "." || !part) ||
    /[\r\n\\:]/.test(path)
  )
    return undefined;
  return path;
}

function validIndependentRange(
  startValue: unknown,
  endValue: unknown,
): { readonly startLine: number; readonly endLine: number } | undefined {
  if (!Number.isSafeInteger(startValue) || !Number.isSafeInteger(endValue)) return undefined;
  const startLine = startValue as number;
  const endLine = endValue as number;
  if (startLine < 1 || endLine < 1 || endLine < startLine || endLine - startLine > MAX_ATTRIBUTION_RANGE_LINES)
    return undefined;
  return { startLine, endLine };
}

function validIndependentEvidence(value: unknown): AttributionIndependentEvidence | undefined {
  const entry = record(value);
  if (!entry || !exactKeys(entry, ATTRIBUTION_EVIDENCE_KEYS)) return undefined;
  const revision = entry.revision;
  if (revision !== "head" && revision !== "base" && revision !== "mergeBase") return undefined;
  const path = normalizedIndependentPath(entry.path);
  if (path === undefined) return undefined;
  const range = validIndependentRange(entry.startLine, entry.endLine);
  if (range === undefined) return undefined;
  const quote = entry.quote;
  if (typeof quote !== "string" || !quote.trim() || quote.length > MAX_ATTRIBUTION_QUOTE_LENGTH) return undefined;
  return { revision, path, ...range, quote };
}

function attributionCheckResult(data: unknown, witnessDigest: string): AttributionCheckResult | null {
  const body = submissionRecord(data);
  if (!body) return null;
  const bodyKeys = Object.keys(body);
  if (bodyKeys.some((key) => !(ATTRIBUTION_CHECK_DATA_KEYS as readonly string[]).includes(key))) return null;
  if (!Object.hasOwn(body, "attributionCheck")) return null;
  if (Object.hasOwn(body, "findings") || Object.hasOwn(body, "coverage") || Object.hasOwn(body, "limitations")) {
    if (!validCriticSubmissionBody(body, validAttributionSubmissionCoverage)) return null;
  }
  const check = record(body.attributionCheck);
  if (!check || !exactKeys(check, ATTRIBUTION_CHECK_KEYS)) return null;
  if (normalizeWitnessDigest(check.witnessDigest) !== witnessDigest) return null;
  const outcome = check.outcome;
  if (typeof outcome !== "string" || !ATTRIBUTION_CHECK_OUTCOMES.includes(outcome as AttributionCheckYieldOutcome))
    return null;
  if (
    typeof check.rationale !== "string" ||
    !check.rationale.trim() ||
    check.rationale.length > MAX_ATTRIBUTION_RATIONALE_LENGTH
  )
    return null;
  if (!Array.isArray(check.evidence)) return null;
  if (check.evidence.length === 0 || check.evidence.length > MAX_ATTRIBUTION_EVIDENCE) return null;
  const evidence: AttributionIndependentEvidence[] = [];
  for (const entry of check.evidence) {
    const citation = validIndependentEvidence(entry);
    if (citation === undefined) return null;
    evidence.push(citation);
  }
  return { outcome: outcome as AttributionCheckYieldOutcome, evidence };
}

function lastYield(progress: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const yielded = record(progress?.extractedToolData)?.yield;
  return Array.isArray(yielded) ? record(yielded.at(-1)) : undefined;
}

/**
 * Host-owned adjudication ledger. It observes only root-SDK events and keeps
 * hashed candidate identities plus fixed counters/flags, never raw assignments,
 * messages or yields. It proves that a fresh, independent countercheck task
 * named an exact candidate and actually completed with a valid countercheck
 * outcome for that candidate; dismissal adjudication accepts only `refuted`,
 * while `confirmed` is retained for disposition restoration. For pre-registered
 * witness digests it also retains only the validated citation fields of a
 * completed independent attribution check, never its rationale or raw yield. It
 * cannot prove semantic independence or that the cited evidence truly supports
 * the outcome.
 */
export class ReviewAdjudicationLedger {
  private readonly candidates: MutableCandidate[] = [];
  private readonly requestTasks: CountercheckRequestTask[] = [];
  private readonly attributionDigests = new Set<string>();
  private readonly attributionRequestTasks: AttributionCheckRequestTask[] = [];
  private readonly children = new Map<string, RequestChild>();
  private readonly ownershipClaims = new Map<string, Map<string, number>>();
  private readonly ambiguousOwnershipRoots = new Set<string>();
  private overflow = false;

  /** Pre-registers exact witness digests, optionally with their host-canonical assignment body. */
  requireAttributionChecks(entries: readonly ReviewAttributionCheckRegistration[]): void {
    if (!Array.isArray(entries)) return;
    const state = privateState(this);
    for (const entry of entries) {
      let digestValue: unknown;
      let assignmentValue = "";
      if (typeof entry === "string") digestValue = entry;
      else {
        const item = record(entry);
        digestValue = item?.digest;
        if (typeof item?.assignment === "string") assignmentValue = item.assignment.trim();
      }
      const digest = normalizeWitnessDigest(digestValue);
      if (digest === undefined) continue;
      const canonical = assignmentValue.length > 0 ? assignmentValue : null;
      if (!this.attributionDigests.has(digest)) {
        if (this.attributionDigests.size >= MAX_REQUEST_TASKS) continue;
        this.attributionDigests.add(digest);
        state.attributionAssignments.set(digest, canonical);
        continue;
      }
      const existing = state.attributionAssignments.get(digest);
      if (canonical !== null && (existing === null || existing === undefined))
        state.attributionAssignments.set(digest, canonical);
    }
  }

  private requestCapacityFull(): boolean {
    return this.requestTasks.length + this.attributionRequestTasks.length >= MAX_REQUEST_TASKS;
  }

  private retireRequest(task: AdjudicationRequestTask): void {
    task.active = false;
    if (task.kind === "attribution-check") task.result = null;
    else {
      task.completed = false;
      task.outcome = null;
    }
  }

  private retireForTarget(kind: RequestTaskBase["kind"], target: string): void {
    for (const task of this.requestList()) {
      if (!task.active || task.kind !== kind) continue;
      if (task.kind === "attribution-check" && task.witnessDigest !== target) continue;
      if (task.kind === "countercheck" && task.candidate !== target) continue;
      // A newly approved call supersedes every earlier submission for the same target.
      this.retireRequest(task);
    }
  }

  private newCall(toolCallId: string, hookStaged: boolean): StagedCall {
    const state = privateState(this);
    state.epoch = Math.min(Number.MAX_SAFE_INTEGER, state.epoch + 1);
    const epoch = state.epoch;
    const nonce = sha256Hex(`${epoch}:${toolCallId}`);
    const previous = state.calls.get(toolCallId);
    if (previous && !previous.cleaned) for (const task of previous.requests) this.retireRequest(task);
    const call: StagedCall = { toolCallId, epoch, nonce, requests: [], hookStaged, cleaned: false };
    state.calls.set(toolCallId, call);
    return call;
  }

  private stageAttribution(call: StagedCall, taskId: string, assignment: string, digest: string): void {
    if (this.requestCapacityFull()) {
      this.overflow = true;
      return;
    }
    const task: AttributionCheckRequestTask = {
      kind: "attribution-check",
      toolCallId: call.toolCallId,
      taskId,
      assignmentHash: sha256Hex(assignment.trim()),
      epoch: call.epoch,
      nonce: call.nonce,
      active: true,
      boundChildId: null,
      witnessDigest: digest,
      result: null,
    };
    this.attributionRequestTasks.push(task);
    call.requests.push(task);
  }

  private stageCountercheck(call: StagedCall, taskId: string, assignment: string, candidate: string): void {
    if (this.requestCapacityFull()) {
      this.overflow = true;
      return;
    }
    const task: CountercheckRequestTask = {
      kind: "countercheck",
      toolCallId: call.toolCallId,
      taskId,
      assignmentHash: sha256Hex(assignment.trim()),
      epoch: call.epoch,
      nonce: call.nonce,
      active: true,
      boundChildId: null,
      candidate,
      completed: false,
      outcome: null,
    };
    this.requestTasks.push(task);
    call.requests.push(task);
  }

  /**
   * Canonicalizes one approved post-cohort check task call in place before tool
   * dispatch. It replaces the mutable model request with the immutable host
   * assignment (with a per-call binding nonce), strips shared context and prompt
   * affecting fields, and stages the request by toolCallId.
   */
  canonicalizeTaskCall(
    toolCallId: string,
    args: unknown,
  ): { readonly block: true; readonly reason: string } | undefined {
    const request = record(args);
    if (!request || !Array.isArray(request.tasks)) return undefined;
    const state = privateState(this);
    const matches: Array<{
      readonly task: Record<string, unknown>;
      readonly kind: RequestTaskBase["kind"];
      readonly target: string;
      readonly assignment: string;
    }> = [];
    for (const value of request.tasks) {
      const task = record(value);
      if (!task || typeof task.assignment !== "string") continue;
      const assignment = task.assignment.trim();
      if (assignment.length === 0) continue;
      const digest = attributionCheckRequestDigest(assignment);
      if (digest !== null && this.attributionDigests.has(digest)) {
        matches.push({
          task,
          kind: "attribution-check",
          target: digest,
          assignment: state.attributionAssignments.get(digest) ?? assignment,
        });
        continue;
      }
      const candidate = countercheckRequestCandidate(assignment);
      if (candidate && this.candidates.some((item) => item.candidate === candidate)) {
        matches.push({
          task,
          kind: "countercheck",
          target: candidate,
          assignment: state.countercheckAssignments.get(candidate) ?? assignment,
        });
      }
    }
    if (matches.length === 0) return undefined;
    if (request.agent !== "critic") {
      return { block: true, reason: "Review countercheck and attribution-check tasks require the critic agent." };
    }
    const taskIds = new Set<string>();
    for (const value of request.tasks) {
      const task = record(value);
      const id = task?.id;
      if (typeof id !== "string" || id.length === 0) {
        return { block: true, reason: "Review task call has a missing or invalid task identifier." };
      }
      if (taskIds.has(id)) {
        return { block: true, reason: "Review task call has duplicate task identifiers." };
      }
      taskIds.add(id);
    }
    const targets = new Set<string>();
    for (const match of matches) {
      const target = `${match.kind}:${match.target}`;
      if (targets.has(target)) {
        return { block: true, reason: "Review task call names the same check target more than once." };
      }
      targets.add(target);
    }
    const call = this.newCall(toolCallId, true);
    const pending: Array<{
      readonly match: (typeof matches)[number];
      readonly taskId: string;
      readonly assignment: string;
    }> = [];
    for (const match of matches) {
      const taskId = match.task.id as string;
      const assignment = `${match.assignment.trimEnd()}\nHost request binding: ${call.nonce}`;
      pending.push({ match, taskId, assignment });
    }
    delete request.context;
    delete request.schema;
    delete request.duplicate_policy;
    for (const match of matches) {
      this.retireForTarget(match.kind, match.target);
      const entry = pending.find((item) => item.match === match)!;
      match.task.assignment = entry.assignment;
      match.task.inheritContext = "none";
      delete match.task.executionMode;
      delete match.task.schema;
      delete match.task.duplicate_policy;
      if (match.kind === "attribution-check") this.stageAttribution(call, entry.taskId, entry.assignment, match.target);
      else this.stageCountercheck(call, entry.taskId, entry.assignment, match.target);
    }
    return undefined;
  }

  /** Idempotent cleanup from the trusted post-execution hook or session end event. */
  observeTaskEnd(toolCallId: string, result: unknown): void {
    const state = privateState(this);
    const call = state.calls.get(toolCallId);
    if (!call || call.cleaned) return;
    call.cleaned = true;
    const details = record(record(result)?.details);
    if (!details || details.async === undefined) {
      for (const task of call.requests) this.retireRequest(task);
      return;
    }
    const failed = new Set<string>();
    if (Array.isArray(details.results)) {
      for (const value of details.results) {
        const receipt = record(value);
        if (!receipt || typeof receipt.id !== "string") continue;
        if (receipt.status === "failed" || receipt.status === "aborted" || receipt.aborted === true)
          failed.add(receipt.id);
      }
    }
    for (const task of call.requests) if (failed.has(task.taskId)) this.retireRequest(task);
  }

  /** Records independent countercheck and attribution-check tasks requested after the six-axis cohort completed. */
  observeTaskStart(toolCallId: string, args: unknown): void {
    const state = privateState(this);
    const existingCall = state.calls.get(toolCallId);
    if (existingCall && (existingCall.hookStaged || !existingCall.cleaned)) return;
    const request = record(args);
    if (!request || request.agent !== "critic" || !Array.isArray(request.tasks)) return;
    if (request.context !== undefined || request.schema !== undefined) return;
    const matches: Array<{
      readonly taskId: string;
      readonly assignment: string;
      readonly kind: RequestTaskBase["kind"];
      readonly target: string;
    }> = [];
    const taskIds = new Set<string>();
    for (const value of request.tasks) {
      const task = record(value);
      if (!task || task.inheritContext !== "none" || task.executionMode !== undefined || task.schema !== undefined)
        continue;
      const taskId = task.id;
      if (typeof taskId !== "string" || taskId.length === 0 || taskIds.has(taskId)) return;
      taskIds.add(taskId);
      const assignment = typeof task.assignment === "string" ? task.assignment.trim() : null;
      if (assignment === null || assignment.length === 0) continue;
      const witnessDigest = attributionCheckRequestDigest(assignment);
      if (witnessDigest !== null) {
        if (!this.attributionDigests.has(witnessDigest)) continue;
        const canonical = state.attributionAssignments.get(witnessDigest) ?? null;
        if (canonical !== null && canonical !== assignment) continue;
        matches.push({ taskId, assignment, kind: "attribution-check", target: witnessDigest });
        continue;
      }
      const candidate = countercheckRequestCandidate(assignment);
      if (!candidate || !this.candidates.some((item) => item.candidate === candidate)) continue;
      matches.push({ taskId, assignment, kind: "countercheck", target: candidate });
    }
    if (matches.length === 0) return;
    const call = this.newCall(toolCallId, false);
    for (const match of matches) {
      if (match.kind === "attribution-check") this.stageAttribution(call, match.taskId, match.assignment, match.target);
      else this.stageCountercheck(call, match.taskId, match.assignment, match.target);
    }
  }

  /** Completed confirmed or refuted independent attribution check for one pre-registered witness digest. */
  attributionCheck(digest: string): CompletedAttributionCheck | undefined {
    const normalized = normalizeWitnessDigest(digest);
    if (normalized === undefined || !this.attributionDigests.has(normalized)) return undefined;
    const results: CompletedAttributionCheck[] = [];
    for (const task of this.attributionRequestTasks) {
      if (task.witnessDigest !== normalized) continue;
      const result = task.result;
      if (result !== null) results.push(result);
    }
    if (results.length === 0) return undefined;
    if (new Set(results.map((result) => result.outcome)).size !== 1) return undefined;
    const latest = results[results.length - 1]!;
    return { outcome: latest.outcome, evidence: latest.evidence.map((citation) => ({ ...citation })) };
  }

  /** Captures candidate reports without retaining the raw submission data. */
  captureSubmission(data: unknown): readonly ReviewCandidateReport[] {
    const { reports, overflow } = captureCriticSubmissionResult(data);
    if (overflow) this.overflow = true;
    return reports;
  }

  recordCandidates(axis: string, reports: readonly ReviewCandidateReport[]): void {
    const state = privateState(this);
    // Decide same-axis duplicate ownership across the whole submission before
    // any report can tentatively merge with an earlier owner.
    const batchRootCounts = new Map<string, number>();
    for (const report of reports) {
      if (report.ownershipRoot === undefined) continue;
      batchRootCounts.set(report.ownershipRoot, (batchRootCounts.get(report.ownershipRoot) ?? 0) + 1);
    }
    for (const [root, count] of batchRootCounts) if (count > 1) this.markOwnershipAmbiguous(root);
    for (const report of reports) {
      const source = reportSource.get(report);
      const assignment = source === undefined ? undefined : countercheckAssignment(axis, report.ordinal, source);
      const fields = source === undefined ? undefined : candidateContentFields(source);
      const target = this.addCandidate(axis, report, fields);
      if (target === undefined || assignment === undefined) continue;
      if (state.countercheckAssignments.has(target.candidate)) continue;
      state.countercheckAssignments.set(target.candidate, assignment);
      // Confirmation authority binds only to the report site this canonical
      // assignment actually carries, never to every merged report site.
      target.confirmationSite = report.site;
    }
  }

  private markOwnershipAmbiguous(root: string): void {
    this.ambiguousOwnershipRoots.add(root);
    for (const candidate of this.candidates) {
      if (candidate.ownershipRoot === root) candidate.ownershipAmbiguous = true;
    }
  }

  private claimOwnership(axis: string, root: string | undefined): boolean {
    if (root === undefined) return false;
    let claims = this.ownershipClaims.get(root);
    if (claims === undefined) {
      claims = new Map<string, number>();
      this.ownershipClaims.set(root, claims);
    }
    const count = (claims.get(axis) ?? 0) + 1;
    claims.set(axis, count);
    if (count > 1) this.markOwnershipAmbiguous(root);
    return this.ambiguousOwnershipRoots.has(root);
  }

  private addCandidate(
    axis: string,
    report: ReviewCandidateReport,
    fields?: CandidateContentFields,
  ): MutableCandidate | undefined {
    const candidate = `${axis}:${report.ordinal}`;
    const originKey = `${axis}:${report.ordinal - 1}`;
    const keys = new Set(report.keys);
    const ambiguous = this.claimOwnership(axis, report.ownershipRoot);
    const merge = (existing: MutableCandidate): MutableCandidate => {
      for (const key of keys) existing.keys.add(key);
      if (
        report.severity !== undefined &&
        (existing.severity === undefined || SEVERITY_RANK[report.severity] < SEVERITY_RANK[existing.severity])
      )
        existing.severity = report.severity;
      existing.blocking = existing.blocking || report.blocking;
      for (const item of report.axes) existing.axes.add(item);
      existing.sources.add(axis);
      existing.originKeys.add(originKey);
      if (ambiguous) existing.ownershipAmbiguous = true;
      if (existing.candidateFields === undefined) existing.candidateFields = fields;
      return existing;
    };
    const sameId = this.candidates.find((item) => item.candidate === candidate);
    if (sameId) return merge(sameId);
    // Only an exact raw-text, complete-witness and disposition match from a
    // distinct submitting axis may form one provisional union owner. A missing
    // witness, a same-axis duplicate, or more than one candidate claimant
    // stays isolated and fails closed.
    const ownershipMatches =
      report.ownershipRoot === undefined || ambiguous
        ? []
        : this.candidates.filter(
            (item) =>
              item.ownershipRoot === report.ownershipRoot && !item.sources.has(axis) && !item.ownershipAmbiguous,
          );
    if (ownershipMatches.length === 1) return merge(ownershipMatches[0]!);
    if (this.candidates.length >= REVIEW_ADJUDICATION_RECEIPT_LIMIT) {
      this.overflow = true;
      return undefined;
    }
    const added: MutableCandidate = {
      candidate,
      rootIdentity: report.rootIdentity,
      ownershipRoot: report.ownershipRoot,
      normalizedOwnershipRoot: report.normalizedOwnershipRoot,
      ownershipWitness: report.ownershipWitness,
      logicalRoot: report.logicalRoot,
      confirmationSite: undefined,
      sources: new Set([axis]),
      originKeys: new Set([originKey]),
      ownershipAmbiguous: ambiguous,
      keys,
      ...(report.severity === undefined ? {} : { severity: report.severity }),
      blocking: report.blocking,
      axes: new Set(report.axes),
      candidateFields: fields,
    };
    this.candidates.push(added);
    return added;
  }

  /** Observes a post-cohort child progress event; only validation fields are retained. */
  observeProgress(value: unknown): void {
    const payload = record(value);
    const progress = record(payload?.progress);
    if (!payload || !progress) return;
    const id = progress.id;
    if (typeof id !== "string" || id.length === 0) return;
    if (payload.agent !== "critic" || progress.agent !== "critic") return;
    const child = this.child(id);
    const assignment =
      typeof payload.assignment === "string"
        ? payload.assignment
        : typeof progress.assignment === "string"
          ? progress.assignment
          : undefined;
    if (assignment === undefined || assignment.trim().length === 0) return;
    const assignmentHash = sha256Hex(assignment.trim());
    if (child.request === null) {
      if (child.reused) return;
      this.bindChild(child, id, assignmentHash);
    }
    if (child.request === null || !child.request.active || child.request.assignmentHash !== assignmentHash) return;
    const status = progress.status;
    if (typeof status !== "string") return;
    const request = child.request;
    if (request === null) return;
    if (status === "pending" || status === "running") {
      // A running/pending update after any terminal observation is the same child
      // regressing or being reused: retire so the request can never be satisfied.
      if (child.progressTerminal || child.lifecycleTerminal || child.reused) {
        this.reuseChild(child);
        return;
      }
      child.progressStatus = status;
      child.progressValid = false;
      child.progressOutcome = null;
      child.progressAttribution = null;
      this.refresh(child);
      return;
    }
    if (child.progressTerminal) {
      // A repeated identical terminal is a duplicate notification; a different
      // terminal is a second terminal result that reuses the child. Neither
      // overwrites the latched result or restores a retired request.
      if (child.progressStatus !== status) this.reuseChild(child);
      return;
    }
    if (child.lifecycleTerminal || child.reused) {
      // The SDK reports progress completion before lifecycle completion; a
      // progress terminal after lifecycle termination reuses the same child.
      this.reuseChild(child);
      return;
    }
    child.progressTerminal = true;
    child.progressStatus = status;
    if (status === "completed") {
      const last = lastYield(progress);
      const successYield =
        last?.status === "success" &&
        last.data !== null &&
        last.data !== undefined &&
        (last.error === null || last.error === undefined) &&
        !placeholderYield(last.data);
      if (request?.kind === "attribution-check") {
        const result = successYield ? attributionCheckResult(last!.data, request.witnessDigest) : null;
        child.progressValid = result !== null;
        child.progressOutcome = null;
        child.progressAttribution =
          result !== null && result.outcome !== "unresolved"
            ? { outcome: result.outcome, evidence: result.evidence }
            : null;
      } else {
        const outcome =
          request?.kind === "countercheck" && successYield ? countercheckOutcome(last!.data, request.candidate) : null;
        child.progressOutcome = outcome;
        child.progressValid = outcome !== null;
        child.progressAttribution = null;
      }
    } else {
      child.progressOutcome = null;
      child.progressAttribution = null;
      child.progressValid = false;
    }
    this.refresh(child);
  }

  /** Observes a post-cohort child lifecycle event. */
  observeLifecycle(value: unknown): void {
    const payload = record(value);
    if (!payload || payload.agent !== "critic") return;
    const id = payload.id;
    if (typeof id !== "string" || id.length === 0) return;
    const status = payload.status;
    if (typeof status !== "string") return;
    const child = this.child(id);
    if (status === "started" || status === "pending" || status === "running") {
      // A new started event, including a repeated one, or a running/pending
      // regression after a terminal observation reuses the child: retire.
      if (child.progressTerminal || child.lifecycleTerminal || child.lifecycleStatus !== null || child.reused) {
        this.reuseChild(child);
        return;
      }
      child.lifecycleStatus = status;
      this.refresh(child);
      return;
    }
    if (child.lifecycleTerminal) {
      // A repeated identical terminal is a duplicate notification; a different
      // terminal is a second terminal result that reuses the child.
      if (child.lifecycleStatus !== status) this.reuseChild(child);
      return;
    }
    if (child.reused) return;
    child.lifecycleTerminal = true;
    child.lifecycleStatus = status;
    this.refresh(child);
  }

  private reuseChild(child: RequestChild): void {
    child.reused = true;
    if (child.request?.active) this.retireRequest(child.request);
  }

  private child(id: string): RequestChild {
    let child = this.children.get(id);
    if (!child) {
      child = {
        id,
        request: null,
        progressStatus: null,
        progressTerminal: false,
        progressValid: false,
        progressOutcome: null,
        progressAttribution: null,
        lifecycleStatus: null,
        lifecycleTerminal: false,
        reused: false,
      };
      this.children.set(id, child);
    }
    return child;
  }

  private requestList(): readonly AdjudicationRequestTask[] {
    return [...this.requestTasks, ...this.attributionRequestTasks];
  }

  private bindChild(child: RequestChild, childId: string, assignmentHash: string): void {
    const requested = requestedTaskId(childId);
    if (requested === null) return;
    const candidates = this.requestList().filter(
      (task) =>
        task.active &&
        task.boundChildId === null &&
        task.taskId === requested &&
        task.assignmentHash === assignmentHash,
    );
    if (candidates.length !== 1) return;
    const task = candidates[0]!;
    task.boundChildId = childId;
    child.request = task;
  }

  private refresh(child: RequestChild): void {
    const request = child.request;
    if (!request || !request.active) return;
    const completed =
      child.progressStatus === "completed" && child.progressValid && child.lifecycleStatus === "completed";
    if (request.kind === "attribution-check") {
      request.result = completed ? child.progressAttribution : null;
      return;
    }
    const outcome = completed ? child.progressOutcome : null;
    request.outcome = outcome;
    request.completed = outcome === "refuted";
  }

  private finalFindings(analysis: Pick<NativeReviewAnalysis, "findings">): readonly MutableFinding[] {
    return analysis.findings.map((value) => {
      const item = record(value);
      const identities = findingIdentities(item);
      const severity = parseSeverity(item?.severity);
      return {
        identity: identities?.identity,
        ownershipIdentity: exactOwnershipIdentity(item),
        ownershipWitness: exactOwnershipWitness(item),
        rootIdentity: identities?.root,
        logicalRoot: identities?.logicalRoot,
        logicalIdentity: identities?.logicalIdentity,
        site: identities?.site,
        axes: new Set(identities?.axes ?? []),
        keys: findingKeys(item),
        ...(severity === undefined ? {} : { severity }),
        blocking: item?.blocking === true,
        fields: candidateContentFields(item),
      };
    });
  }

  private confirmedCandidateIndexes(): ReadonlySet<number> {
    const confirmed = new Set<number>();
    for (const [index, candidate] of this.candidates.entries()) {
      if (this.completedOutcome(candidate.candidate) === "confirmed") confirmed.add(index);
    }
    return confirmed;
  }

  private resolveMatches(analysis: Pick<NativeReviewAnalysis, "findings">): {
    readonly findings: readonly MutableFinding[];
    readonly matches: readonly CandidateMatch[];
  } {
    const findings = this.finalFindings(analysis);
    return {
      findings,
      matches: matchCandidates(this.candidates, findings, this.confirmedCandidateIndexes()),
    };
  }

  private evaluate(analysis: NativeReviewAnalysis): AdjudicationEvaluation {
    let dismissed = 0;
    let downgraded = 0;
    let exact = false;
    let logical = false;
    let multiKey = false;
    const collisions = { titleOnly: false, citationOnly: false, mixed: false };
    let sameTitle = false;
    const required = new Set<string>();
    const { findings, matches } = this.resolveMatches(analysis);
    const completed = new Set(this.requestTasks.filter((task) => task.completed).map((task) => task.candidate));
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      const match = matches[candidateIndex]!;
      // Only the owned citation-collision dismissal exception must reject a
      // refuted task when another completed outcome contradicts it; existing
      // dismissal judgments keep the original per-task completed latch.
      if (match.kind !== "dismissed" || match.ownedCitationOnly !== true) continue;
      if (completed.has(candidate.candidate) && this.completedOutcome(candidate.candidate) !== "refuted")
        completed.delete(candidate.candidate);
    }
    const owners = new Map<string, number[]>();
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      for (const key of candidate.keys) {
        if (!key.startsWith("title:")) continue;
        const indexes = owners.get(key);
        if (indexes) indexes.push(candidateIndex);
        else owners.set(key, [candidateIndex]);
      }
    }
    for (const indexes of owners.values()) {
      if (indexes.length < 2) continue;
      const retained = indexes.filter((index) => matches[index]!.kind === "retained");
      if (retained.length === 0 || retained.length === indexes.length) continue;
      // Same-title distinct retained findings are separate candidates. A
      // missing one cannot borrow the retained candidate's title key, but a
      // same-title candidate whose own refuted countercheck completed no
      // longer needs to conflict.
      const unresolved = indexes.some((index) => {
        const match = matches[index]!;
        if (match.kind === "retained") return false;
        if (match.kind === "dismissed" && completed.has(this.candidates[index]!.candidate)) return false;
        return true;
      });
      if (unresolved) sameTitle = true;
    }
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      const match = matches[candidateIndex]!;
      if (match.kind === "conflicted") {
        if (match.reason === "exact") exact = true;
        else if (match.reason === "logical") logical = true;
        else if (match.reason === "multiKey") {
          multiKey = true;
          collisions[match.collision] = true;
        }
        continue;
      }
      if (match.kind === "dismissed") {
        dismissed += 1;
        required.add(candidate.candidate);
        continue;
      }
      const matched = findings[match.findingIndex]!;
      if (dispositionDowngraded(candidate, matched)) {
        downgraded += 1;
        required.add(candidate.candidate);
      }
    }
    const completedCounterchecks = [...required].filter((candidate) => completed.has(candidate)).length;
    const missingCounterchecks = [...required].filter((candidate) => !completed.has(candidate));
    const conflicted = exact || logical || multiKey || sameTitle;
    return {
      required,
      requiredCounterchecks: required.size,
      completedCounterchecks,
      dismissed,
      downgraded,
      missingCounterchecks,
      conflicted,
      exact,
      logical,
      multiKey,
      detail: multiKey ? collisions : undefined,
      sameTitle,
      overflow: this.overflow,
      satisfied: !this.overflow && !conflicted && missingCounterchecks.length === 0,
    };
  }

  private completedOutcome(candidate: string): "refuted" | "confirmed" | undefined {
    const outcomes = new Set<CountercheckOutcome>();
    for (const task of this.requestTasks)
      if (task.candidate === candidate && task.outcome !== null) outcomes.add(task.outcome);
    if (outcomes.size !== 1) return undefined;
    const [outcome] = outcomes;
    return outcome === "refuted" || outcome === "confirmed" ? outcome : undefined;
  }

  /**
   * Read-only preview of draft findings against admitted candidates. It reuses
   * the same match resolution but never adjudicates, registers or mutates state.
   */
  previewFindings(findingsJson: string): string {
    return this.previewFindingsResult(findingsJson).response;
  }

  previewFindingsResult(findingsJson: string): ReviewPreviewResult {
    const rejected: ReviewPreviewResult = {
      response: REVIEW_PREVIEW_FAILURE,
      rejected: true,
      conflictReturned: false,
    };
    if (this.overflow) return rejected;
    const draftFindings = parsePreviewFindings(findingsJson);
    if (draftFindings === undefined) return rejected;
    const { findings, matches } = this.resolveMatches({ findings: draftFindings });
    const lines: string[] = [REVIEW_PREVIEW_HEADER];
    let conflictReturned = false;
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      if (!/^A[1-6]:[1-9][0-9]*$/.test(candidate.candidate)) return rejected;
      const match = matches[candidateIndex];
      if (match === undefined) return rejected;
      if (match.kind === "retained") {
        const finding = findings[match.findingIndex];
        if (finding === undefined) return rejected;
        lines.push(
          dispositionDowngraded(candidate, finding)
            ? `${candidate.candidate} downgraded findingIndex=${match.findingIndex}`
            : `${candidate.candidate} retained findingIndex=${match.findingIndex}`,
        );
      } else if (match.kind === "conflicted") {
        conflictReturned = true;
        const reason = match.reason === "multiKey" ? match.collision : match.reason;
        if (match.reason === "multiKey" && match.collision === "mixed") {
          const positions = (prefix: "title:" | "citation:"): number[] => {
            const indexes: number[] = [];
            for (const [findingIndex, finding] of findings.entries()) {
              if ([...finding.keys].some((key) => key.startsWith(prefix) && candidate.keys.has(key)))
                indexes.push(findingIndex);
            }
            return indexes;
          };
          const titlePositions = positions("title:");
          const citationPositions = positions("citation:");
          const comparedPositions = [...new Set([...titlePositions, ...citationPositions])].sort((a, b) => a - b);
          const differences: string[] = [];
          for (const findingIndex of comparedPositions) {
            const finding = findings[findingIndex];
            if (finding === undefined) continue;
            const differing = candidateFieldDifferences(candidate, finding);
            if (differing.length > 0) differences.push(`${findingIndex}:${differing.join(",")}`);
          }
          lines.push(
            `${candidate.candidate} conflict=mixed title=[${titlePositions.join(",")}] citation=[${citationPositions.join(",")}]${differences.length > 0 ? ` diff=${differences.join(";")}` : ""}`,
          );
        } else {
          lines.push(`${candidate.candidate} conflict=${reason}`);
        }
      } else {
        lines.push(`${candidate.candidate} omitted`);
      }
    }
    const response = lines.join("\n");
    if (Buffer.byteLength(response, "utf8") > CANDIDATE_LEDGER_POLICY.maxBytes) return rejected;
    return { response, rejected: false, conflictReturned };
  }

  /** Render the entire merged ledger or nothing. Group numbers are local to this view. */
  candidateLedger(): string | undefined {
    if (this.overflow || !this.candidates.length) return undefined;
    const { header, guidance, footer, maxBytes } = CANDIDATE_LEDGER_POLICY;
    const lines: string[] = [header, guidance];
    const titles = new Map<string, number>();
    const citations = new Map<string, number>();
    for (const { candidate, axes, severity, blocking, keys } of this.candidates) {
      if (typeof candidate !== "string" || !/^A[1-6]:[1-9][0-9]*$/.test(candidate)) return undefined;
      const orderedAxes = [...axes];
      if (!orderedAxes.length || orderedAxes.some((axis) => typeof axis !== "string" || !AXIS_ID.test(axis)))
        return undefined;
      if (!parseSeverity(severity) || typeof blocking !== "boolean") return undefined;
      if (keys.size !== 2) return undefined;
      const pair = [...keys];
      const title = pair.find((key) => typeof key === "string" && /^title:[a-f0-9]{64}$/.test(key));
      const citation = pair.find((key) => typeof key === "string" && /^citation:[a-f0-9]{64}$/.test(key));
      if (!title || !citation) return undefined;
      if (!titles.has(title)) titles.set(title, titles.size + 1);
      if (!citations.has(citation)) citations.set(citation, citations.size + 1);
      lines.push(
        `${candidate} axes=${orderedAxes.sort().join(",")} severity=${severity} blocking=${blocking} title=T${titles.get(title)} citation=C${citations.get(citation)}`,
      );
    }
    lines.push(footer);
    const ledger = lines.join("\n");
    return Buffer.byteLength(ledger, "utf8") <= maxBytes ? ledger : undefined;
  }

  /** Only the merged disposition of requested consequential candidates, never report text or identity hashes. */
  candidateDispositions(requested: readonly string[]): readonly ReviewCandidateDisposition[] {
    return this.candidates
      .filter(({ candidate }) => requested.includes(candidate))
      .map(({ candidate, axes, severity, blocking }) => ({
        candidate,
        axes: [...axes].sort(),
        ...(severity === undefined ? {} : { severity }),
        blocking,
      }));
  }

  private retainedMatches(matches: readonly CandidateMatch[]): ReviewCandidateFindingMatch[] {
    const retained: ReviewCandidateFindingMatch[] = [];
    for (const [candidateIndex, match] of matches.entries()) {
      if (match.kind === "retained")
        retained.push({ candidate: this.candidates[candidateIndex]!.candidate, findingIndex: match.findingIndex });
    }
    return retained;
  }

  /** Resolved retained matches between ledger candidates and this analysis, excluding ambiguous candidates. */
  candidateMatches(analysis: NativeReviewAnalysis): readonly ReviewCandidateFindingMatch[] {
    return this.retainedMatches(this.resolveMatches(analysis).matches);
  }

  /**
   * Verified provisional-union origin mapping for surviving host findings. Only
   * an unambiguous retained provisional owner that still matches the final
   * finding by parser-normalized exact ownership exposes the accepted origin
   * keys it merged; everything else withholds the mapping and fails closed.
   */
  provisionalUnionOrigins(analysis: Pick<NativeReviewAnalysis, "findings">): readonly {
    readonly findingIndex: number;
    readonly originKeys: readonly string[];
  }[] {
    const { findings, matches } = this.resolveMatches(analysis);
    const result: { readonly findingIndex: number; readonly originKeys: readonly string[] }[] = [];
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      if (candidate.ownershipAmbiguous || candidate.originKeys.size < 2 || candidate.sources.size < 2) continue;
      const match = matches[candidateIndex]!;
      if (match.kind !== "retained") continue;
      const ownership = candidateOwnershipIdentity(candidate);
      if (ownership === undefined) continue;
      const finding = findings[match.findingIndex]!;
      if (finding.ownershipIdentity === undefined || finding.ownershipIdentity !== ownership) continue;
      result.push({ findingIndex: match.findingIndex, originKeys: [...candidate.originKeys].sort() });
    }
    return result;
  }

  /**
   * Restoration correspondence fixed before the first adjudication countercheck.
   * Retained matches stay unchanged when unambiguous. A dismissed candidate also
   * maps to one original finding only when that finding has the identical root and
   * canonical confirmation site, a strict superset of the candidate's ledger axes,
   * the same severity and blocking disposition, and no ambiguous or colliding
   * candidate. Ambiguous or ineligible same-root correspondence is reported as
   * blocked, never as an invented match: the restoration planner offers neither
   * ADD nor REPLACE for it and a confirmed restoration of that blocked candidate
   * is rejected by the process as an invalid restoration.
   */
  restorationMatches(analysis: NativeReviewAnalysis): ReviewRestorationPlan {
    const { findings, matches } = this.resolveMatches(analysis);
    const result: ReviewCandidateFindingMatch[] = [];
    const blocked: string[] = [];
    const retainedIndexes = new Map<number, number>();
    for (const match of this.retainedMatches(matches))
      retainedIndexes.set(match.findingIndex, (retainedIndexes.get(match.findingIndex) ?? 0) + 1);
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      const match = matches[candidateIndex]!;
      let sameRoot = -1;
      let ambiguous = false;
      for (const [findingIndex, finding] of findings.entries()) {
        if (finding.rootIdentity === undefined || finding.rootIdentity !== candidate.rootIdentity) continue;
        if (sameRoot !== -1) {
          ambiguous = true;
          break;
        }
        sameRoot = findingIndex;
      }
      if (match.kind === "retained") {
        const conflict =
          (sameRoot !== -1 && sameRoot !== match.findingIndex) ||
          (retainedIndexes.get(match.findingIndex) ?? 0) > 1 ||
          result.some((owner) => owner.findingIndex === match.findingIndex);
        if (ambiguous || conflict) blocked.push(candidate.candidate);
        else result.push({ candidate: candidate.candidate, findingIndex: match.findingIndex });
        continue;
      }
      if (sameRoot === -1) continue;
      if (
        match.kind !== "dismissed" ||
        ambiguous ||
        !overmergeRestoration(candidate, findings[sameRoot]!) ||
        result.some((owner) => owner.findingIndex === sameRoot)
      ) {
        blocked.push(candidate.candidate);
        continue;
      }
      result.push({ candidate: candidate.candidate, findingIndex: sameRoot });
    }
    return Object.freeze({
      matches: Object.freeze(result) as readonly ReviewCandidateFindingMatch[],
      blocked: Object.freeze(blocked) as readonly string[],
    });
  }

  /** A corrected citation can retain a claim, but cannot prove its original site pre-existing. */
  unrefutedSiteTransfers(analysis: NativeReviewAnalysis): readonly ReviewCandidateFindingMatch[] {
    const { findings, matches } = this.resolveMatches(analysis);
    const transfers: ReviewCandidateFindingMatch[] = [];
    for (const [index, match] of matches.entries()) {
      if (match.kind !== "retained") continue;
      const candidate = this.candidates[index]!;
      if (candidate.confirmationSite !== undefined && candidate.confirmationSite === findings[match.findingIndex]!.site)
        continue;
      if (this.completedOutcome(candidate.candidate) === "refuted") continue;
      transfers.push({ candidate: candidate.candidate, findingIndex: match.findingIndex });
    }
    return transfers;
  }

  private frozenObservationIndexes(
    previous: NativeReviewAnalysis,
    analysis: NativeReviewAnalysis,
    confirmedKeys: readonly string[],
    restoration: ReviewRestorationPlan,
  ): ReadonlySet<number> {
    const confirmed = new Set(confirmedKeys);
    const replaced = new Set<number>();
    for (const match of restoration.matches)
      if (confirmed.has(match.candidate) && !restoration.blocked.includes(match.candidate))
        replaced.add(match.findingIndex);
    const frozen: NativeReviewAnalysis["findings"][number][] = [];
    for (const [index, finding] of previous.findings.entries()) {
      if (replaced.has(index)) continue;
      frozen.push(finding);
    }
    const consumed = new Set<number>();
    const excluded = new Set<number>();
    for (const [index, finding] of analysis.findings.entries()) {
      const match = frozen.findIndex(
        (candidate, frozenIndex) => !consumed.has(frozenIndex) && isDeepStrictEqual(candidate, finding),
      );
      if (match === -1) continue;
      consumed.add(match);
      excluded.add(index);
    }
    return excluded;
  }

  /**
   * Why confirmed counterchecks from the original request failed to restore.
   * Normal restorations are excluded, and a frozen blocked candidate wins over
   * every other reason. Dismissed candidates match only by normalized claim
   * (never by title alone) against unretained findings: a unique
   * candidate-observation pair distinguishes a moved site from changed axes,
   * while missing observations stay unmatched and multiple candidates or
   * observations stay ambiguous.
   */
  restorationMismatches(
    analysis: NativeReviewAnalysis,
    confirmedKeys: readonly string[],
    previous: NativeReviewAnalysis,
    restoration: ReviewRestorationPlan,
  ): readonly ReviewRestorationMismatch[] {
    const { findings, matches } = this.resolveMatches(analysis);
    const blockedKeys = new Set(restoration.blocked);
    const retained = new Set<number>();
    for (const match of matches) if (match.kind === "retained") retained.add(match.findingIndex);
    const frozen = this.frozenObservationIndexes(previous, analysis, confirmedKeys, restoration);
    const observations = findings.filter((_, findingIndex) => !retained.has(findingIndex) && !frozen.has(findingIndex));
    const siteKey = (logicalRoot: string, site: string): string => `${logicalRoot}/${site}`;
    const seen = new Set<string>();
    const requested: Array<{ key: string; index: number }> = [];
    const eligible: number[] = [];
    const ownedSites = new Set<string>();
    for (const key of confirmedKeys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const index = this.candidates.findIndex((candidate) => candidate.candidate === key);
      if (index === -1 || this.completedOutcome(key) !== "confirmed") continue;
      requested.push({ key, index });
      const candidate = this.candidates[index]!;
      if (candidate.confirmationSite !== undefined)
        ownedSites.add(siteKey(candidate.logicalRoot, candidate.confirmationSite));
      if (blockedKeys.has(key)) continue;
      const match = matches[index]!;
      if ((match.kind === "conflicted" && match.reason !== "multiKey") || match.kind === "retained") continue;
      eligible.push(index);
    }
    const siteCandidates = new Map<string, number>();
    for (const index of eligible) {
      const candidate = this.candidates[index]!;
      if (candidate.confirmationSite === undefined) continue;
      const key = siteKey(candidate.logicalRoot, candidate.confirmationSite);
      siteCandidates.set(key, (siteCandidates.get(key) ?? 0) + 1);
    }
    const siteObservations = new Map<string, number>();
    for (const finding of observations) {
      if (finding.logicalRoot === undefined || finding.site === undefined) continue;
      const key = siteKey(finding.logicalRoot, finding.site);
      if (ownedSites.has(key)) siteObservations.set(key, (siteObservations.get(key) ?? 0) + 1);
    }
    const fixed = new Map<number, ReviewRestorationMismatch["reason"]>();
    const remainingCandidates = new Map<string, number>();
    for (const index of eligible) {
      const candidate = this.candidates[index]!;
      const key =
        candidate.confirmationSite === undefined
          ? undefined
          : siteKey(candidate.logicalRoot, candidate.confirmationSite);
      const count = key === undefined ? 0 : (siteObservations.get(key) ?? 0);
      if (count > 0) fixed.set(index, count === 1 && siteCandidates.get(key!) === 1 ? "axes" : "ambiguous");
      else remainingCandidates.set(candidate.logicalRoot, (remainingCandidates.get(candidate.logicalRoot) ?? 0) + 1);
    }
    const mismatches: ReviewRestorationMismatch[] = [];
    for (const { key, index } of requested) {
      if (blockedKeys.has(key)) {
        mismatches.push({ candidate: key, reason: "blocked" });
        continue;
      }
      const candidate = this.candidates[index]!;
      const match = matches[index]!;
      if (match.kind === "conflicted" && match.reason !== "multiKey") {
        mismatches.push({ candidate: key, reason: "ambiguous" });
        continue;
      }
      if (match.kind === "retained") {
        const finding = findings[match.findingIndex]!;
        if (finding.severity === candidate.severity && finding.blocking === candidate.blocking) continue;
        mismatches.push({ candidate: key, reason: "disposition" });
        continue;
      }
      const reason = fixed.get(index);
      if (reason !== undefined) {
        mismatches.push({ candidate: key, reason });
        continue;
      }
      const related = observations.filter(
        (finding) =>
          finding.logicalRoot !== undefined &&
          finding.logicalRoot === candidate.logicalRoot &&
          (finding.site === undefined || !ownedSites.has(siteKey(candidate.logicalRoot, finding.site))),
      );
      if (related.length === 0) {
        mismatches.push({ candidate: key, reason: "unmatched" });
        continue;
      }
      if (related.length > 1 || (remainingCandidates.get(candidate.logicalRoot) ?? 0) > 1) {
        mismatches.push({ candidate: key, reason: "ambiguous" });
        continue;
      }
      const finding = related[0]!;
      const sameAxes =
        finding.axes.size === candidate.axes.size && [...candidate.axes].every((axis) => finding.axes.has(axis));
      const sameSite = candidate.confirmationSite !== undefined && finding.site === candidate.confirmationSite;
      mismatches.push({
        candidate: key,
        reason: sameAxes && !sameSite ? "site" : sameSite && !sameAxes ? "axes" : "unmatched",
      });
    }
    return mismatches;
  }

  /** Findings restored to a confirmed candidate's exact disposition after that countercheck completed. */
  confirmedRestorations(analysis: NativeReviewAnalysis): readonly ReviewCandidateFindingMatch[] {
    const { findings, matches } = this.resolveMatches(analysis);
    const restorations: ReviewCandidateFindingMatch[] = [];
    for (const [candidateIndex, candidate] of this.candidates.entries()) {
      if (this.completedOutcome(candidate.candidate) !== "confirmed") continue;
      const match = matches[candidateIndex]!;
      if (match.kind !== "retained") continue;
      const finding = findings[match.findingIndex]!;
      if (finding.severity !== candidate.severity || finding.blocking !== candidate.blocking) continue;
      restorations.push({ candidate: candidate.candidate, findingIndex: match.findingIndex });
    }
    return restorations;
  }

  /** Completed refuted or confirmed counterchecks for candidates this analysis still requires. */
  completedCounterchecks(analysis: NativeReviewAnalysis): readonly ReviewCompletedCountercheck[] {
    const required = this.evaluate(analysis).required;
    const completed: ReviewCompletedCountercheck[] = [];
    for (const candidate of required) {
      const outcome = this.completedOutcome(candidate);
      if (outcome !== undefined) completed.push({ candidate, outcome });
    }
    return completed;
  }

  /**
   * Completed single confirmed counterchecks intersecting the frozen requested
   * candidate keys. Unknown keys, incomplete or conflicting outcomes, and
   * refuted results never restore.
   */
  confirmedCounterchecks(requested: readonly string[]): readonly string[] {
    const known = new Set(this.candidates.map((candidate) => candidate.candidate));
    const seen = new Set<string>();
    const confirmed: string[] = [];
    for (const candidate of requested) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (known.has(candidate) && this.completedOutcome(candidate) === "confirmed") confirmed.push(candidate);
    }
    return confirmed;
  }

  judge(analysis: NativeReviewAnalysis): ReviewAdjudicationJudgment {
    const { requiredCounterchecks, completedCounterchecks, dismissed, downgraded, satisfied } = this.evaluate(analysis);
    return { requiredCounterchecks, completedCounterchecks, dismissed, downgraded, satisfied };
  }

  status(
    analysis: NativeReviewAnalysis,
    onFailure?: (receipt: ReviewAdjudicationReceipt, detail?: ReviewAdjudicationDetail) => void,
  ): ReviewAdjudicationStatus {
    const judgment = this.evaluate(analysis);
    if (!judgment.satisfied && onFailure !== undefined)
      onFailure(
        {
          overflow: judgment.overflow,
          exact: judgment.exact,
          logical: judgment.logical,
          multiKey: judgment.multiKey,
          sameTitle: judgment.sameTitle,
          missing: Math.min(judgment.missingCounterchecks.length, REVIEW_ADJUDICATION_RECEIPT_LIMIT),
          restoration: null,
        },
        judgment.detail,
      );
    return {
      satisfied: judgment.satisfied,
      reason: judgment.satisfied ? null : judgment.overflow ? "ledger_overflow" : "countercheck_incomplete",
      conflicted: judgment.conflicted,
      missingCounterchecks: judgment.missingCounterchecks,
    };
  }

  assertAdjudicated(analysis: NativeReviewAnalysis): void {
    const judgment = this.evaluate(analysis);
    if (judgment.satisfied) return;
    throw new ReviewAdjudicationError(judgment.overflow ? "ledger_overflow" : "countercheck_incomplete");
  }
}
