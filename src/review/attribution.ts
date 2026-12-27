import { canonicalJsonSha256, type JsonValue } from "../contracts/canonical.js";
import {
  type AttributionBudgetOptions,
  type AttributionContext,
  type AttributionWitness,
  type ChangedHunk,
  type ChangedLineContent,
  type ChangedLineRange,
  type ChangeInventory,
  ChangeInventoryError,
  createChangeInventory,
  type ReviewAttributionAnchor,
  type ReviewAttributionEvidence,
} from "./change-inventory.js";
import { provesFunctionMove } from "./relocation.js";

export type {
  AttributionBudgetOptions,
  AttributionContext,
  AttributionWitness,
  ChangeBudgetState,
  ChangedFileEntry,
  ChangedFileRanges,
  ChangedFileStatus,
  ChangedHunk,
  ChangedLineContent,
  ChangedLineRange,
  ChangeInventory,
  ChangeInventoryErrorCode,
  InventoryRevision,
  ReviewAttribution,
  ReviewAttributionAnchor,
  ReviewAttributionEvidence,
} from "./change-inventory.js";
export { ChangeInventoryError, createChangeInventory, REVIEW_ATTRIBUTION_BUDGET } from "./change-inventory.js";

export type AttributionDecisionKind = "introduced_or_worsened" | "pre_existing" | "attribution_unproven";

export interface AttributionDecision {
  readonly kind: AttributionDecisionKind;
  readonly reason: string;
}

export interface ClassifyAttributionOptions {
  readonly budget?: AttributionBudgetOptions;
  /** Reuse one trusted snapshot across findings in the same review. */
  readonly inventory?: ChangeInventory;
}

/** Concrete pinned source lines an independent reviewer resolved to support a semantic outcome. */
export interface AttributionIndependentEvidence {
  readonly revision: "head" | "base" | "mergeBase";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

/**
 * Host-internal independent semantic countercheck bound to one exact witness
 * and one pinned snapshot. It is never accepted from review result JSON.
 */
export interface AttributionIndependentAttestation {
  readonly witnessDigest: string;
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly outcome: "confirmed" | "refuted";
  readonly evidence: readonly AttributionIndependentEvidence[];
}

/** A v2 finding witness with citations the trusted wrapper attached after SDK validation. */
export interface TerminalAttributionFinding extends AttributionWitness {
  readonly hostConfirmation?: readonly AttributionIndependentEvidence[];
}

const MAX_DESCRIPTION_LENGTH = 512;
const MAX_QUOTE_LENGTH = 2_048;
const MAX_ANCHORS = 4;
const MAX_RANGE_LINES = 100;
const COMMIT_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/i;

function decision(kind: AttributionDecisionKind, reason: string): AttributionDecision {
  return { kind, reason };
}

function unproven(reason: string): AttributionDecision {
  return decision("attribution_unproven", reason);
}

function reasonFromError(error: unknown, fallback: string): string {
  if (error instanceof ChangeInventoryError) return error.code;
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRepositoryPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let normalized = value;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (
    normalized.length === 0 ||
    normalized.length > 512 ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === ".." || part === "." || !part) ||
    /[\r\n\\:]/.test(normalized)
  )
    return undefined;
  return normalized;
}

function normalizeLineRange(
  startValue: unknown,
  endValue: unknown,
): { startLine: number; endLine: number } | undefined {
  if (
    !Number.isSafeInteger(startValue) ||
    !Number.isSafeInteger(endValue) ||
    (startValue as number) < 1 ||
    (endValue as number) < 1
  )
    return undefined;
  const startLine = startValue as number;
  const endLine = endValue as number;
  if (endLine < startLine || endLine - startLine > MAX_RANGE_LINES) return undefined;
  return { startLine, endLine };
}

function normalizeQuote(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_QUOTE_LENGTH) return undefined;
  return value;
}

function normalizeDescription(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_DESCRIPTION_LENGTH) return undefined;
  return value;
}

function normalizeEvidence(value: unknown): ReviewAttributionEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const revision = value.revision;
  if (revision !== "head" && revision !== "base") return undefined;
  const path = normalizeRepositoryPath(value.path);
  if (path === undefined) return undefined;
  const range = normalizeLineRange(value.startLine, value.endLine);
  if (range === undefined) return undefined;
  const quote = normalizeQuote(value.quote);
  if (quote === undefined) return undefined;
  return { revision, path, ...range, quote };
}

function normalizeAnchor(value: unknown): ReviewAttributionAnchor | undefined {
  if (!isRecord(value)) return undefined;
  const revision = value.revision;
  if (revision !== "head" && revision !== "mergeBase") return undefined;
  const path = normalizeRepositoryPath(value.path);
  if (path === undefined) return undefined;
  const range = normalizeLineRange(value.startLine, value.endLine);
  if (range === undefined) return undefined;
  const quote = normalizeQuote(value.quote);
  if (quote === undefined) return undefined;
  return { revision, path, ...range, quote };
}

function normalizeIndependentEvidence(value: unknown): AttributionIndependentEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const revision = value.revision;
  if (revision !== "head" && revision !== "base" && revision !== "mergeBase") return undefined;
  const path = normalizeRepositoryPath(value.path);
  if (path === undefined) return undefined;
  const range = normalizeLineRange(value.startLine, value.endLine);
  if (range === undefined) return undefined;
  const quote = normalizeQuote(value.quote);
  if (quote === undefined) return undefined;
  return { revision, path, ...range, quote };
}

function normalizeIndependentAttestation(value: unknown): AttributionIndependentAttestation | undefined {
  if (!isRecord(value)) return undefined;
  const witnessDigest = value.witnessDigest;
  if (typeof witnessDigest !== "string" || !DIGEST_PATTERN.test(witnessDigest)) return undefined;
  const repositoryId = value.repositoryId;
  if (typeof repositoryId !== "string" || !repositoryId.trim()) return undefined;
  const headSha = value.headSha;
  const baseSha = value.baseSha;
  const mergeBaseSha = value.mergeBaseSha;
  if (
    typeof headSha !== "string" ||
    typeof baseSha !== "string" ||
    typeof mergeBaseSha !== "string" ||
    !COMMIT_SHA_PATTERN.test(headSha) ||
    !COMMIT_SHA_PATTERN.test(baseSha) ||
    !COMMIT_SHA_PATTERN.test(mergeBaseSha)
  )
    return undefined;
  const outcome = value.outcome;
  if (outcome !== "confirmed" && outcome !== "refuted") return undefined;
  if (!Array.isArray(value.evidence) || value.evidence.length === 0 || value.evidence.length > MAX_ANCHORS)
    return undefined;
  const evidence: AttributionIndependentEvidence[] = [];
  for (const entry of value.evidence) {
    const citation = normalizeIndependentEvidence(entry);
    if (citation === undefined) return undefined;
    evidence.push(citation);
  }
  return {
    witnessDigest: witnessDigest.toLowerCase(),
    repositoryId,
    headSha,
    baseSha,
    mergeBaseSha,
    outcome,
    evidence,
  };
}

type WitnessValidation =
  | { readonly ok: true; readonly witness: AttributionWitness }
  | { readonly ok: false; readonly reason: string };

function validateWitness(value: unknown): WitnessValidation {
  if (!isRecord(value)) return { ok: false, reason: "invalid_witness" };
  const evidence = normalizeEvidence(value.evidence);
  if (evidence === undefined) return { ok: false, reason: "invalid_evidence_citation" };
  const attributionValue = value.attribution;
  if (!isRecord(attributionValue)) return { ok: false, reason: "invalid_attribution" };
  const attribution = attributionValue;
  const trigger = normalizeDescription(attribution.trigger);
  const before = normalizeDescription(attribution.before);
  const after = normalizeDescription(attribution.after);
  const causalPath = normalizeDescription(attribution.causalPath);
  if (trigger === undefined || before === undefined || after === undefined || causalPath === undefined)
    return { ok: false, reason: "invalid_attribution_statement" };
  if (!Array.isArray(attribution.anchors) || attribution.anchors.length > MAX_ANCHORS)
    return { ok: false, reason: "invalid_attribution_anchors" };
  const anchors: ReviewAttributionAnchor[] = [];
  for (const anchorValue of attribution.anchors) {
    const anchor = normalizeAnchor(anchorValue);
    if (anchor === undefined) return { ok: false, reason: "invalid_attribution_anchor" };
    anchors.push(anchor);
  }
  return {
    ok: true,
    witness: { evidence, attribution: { trigger, before, after, causalPath, anchors } },
  };
}

/** Canonical digest binding an independent attestation to one validated witness. */
export function attributionWitnessDigest(witness: AttributionWitness): string {
  const validation = validateWitness(witness);
  if (!validation.ok) throw new TypeError("Attribution witness is invalid");
  return canonicalJsonSha256(validation.witness as unknown as JsonValue);
}

function sliceRange(file: string, startLine: number, endLine: number): string | null {
  const lines = file.split("\n");
  if (startLine < 1 || endLine < startLine || endLine > lines.length) return null;
  return lines.slice(startLine - 1, endLine).join("\n");
}

function coversLineRange(
  ranges: readonly ChangedLineRange[],
  span: { readonly startLine: number; readonly endLine: number },
): boolean {
  return ranges.some((range) => span.startLine >= range.startLine && span.endLine <= range.endLine);
}

function quoteLineSpan(
  source: string,
  quote: string,
  startLine: number,
): { readonly startLine: number; readonly endLine: number } | null {
  const offset = source.indexOf(quote);
  if (offset === -1) return null;
  const newlinesBefore = source.slice(0, offset).split("\n").length - 1;
  const start = startLine + newlinesBefore;
  return { startLine: start, endLine: start + quote.split("\n").length - 1 };
}

function spansOverlap(
  left: { readonly startLine: number; readonly endLine: number },
  right: { readonly startLine: number; readonly endLine: number },
): boolean {
  return left.startLine <= right.endLine && right.startLine <= left.endLine;
}

/**
 * Anchors cite the complete selected line(s), independent of surrounding
 * indentation; a partial prefix or substring never matches.
 */
function normalizeLineQuote(value: string): string {
  return value
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
}

function sameLineQuote(source: string, quote: string): boolean {
  return normalizeLineQuote(source) === normalizeLineQuote(quote);
}

function candidatePathsForWitness(witness: AttributionWitness): string[] {
  const paths = new Set<string>([witness.evidence.path]);
  for (const anchor of witness.attribution.anchors) paths.add(anchor.path);
  return [...paths];
}

function mergeBaseHeadHunks(
  inventory: ChangeInventory,
  headPath: string,
  mergeBasePath: string,
): readonly ChangedHunk[] {
  return inventory
    .changedHunks(headPath)
    .filter((hunk) => hunk.newPath === headPath && (hunk.oldPath === undefined || hunk.oldPath === mergeBasePath));
}

function mergeBaseOldHunks(inventory: ChangeInventory, mergeBasePath: string): readonly ChangedHunk[] {
  return inventory.changedHunks(mergeBasePath).filter((hunk) => hunk.oldPath === mergeBasePath);
}

function baseHeadHunksForHead(
  baseHunks: readonly ChangedHunk[],
  headPath: string,
  basePath: string,
): readonly ChangedHunk[] {
  return baseHunks.filter(
    (hunk) => hunk.newPath === headPath && (hunk.oldPath === undefined || hunk.oldPath === basePath),
  );
}

function baseHeadHunksOldSide(baseHunks: readonly ChangedHunk[], basePath: string): readonly ChangedHunk[] {
  return baseHunks.filter((hunk) => hunk.oldPath === basePath);
}

function mapNewLineToOld(hunks: readonly ChangedHunk[], line: number): number | undefined {
  if (line < 1) return undefined;
  const relevant = [...hunks].sort((left, right) => left.newStartLine - right.newStartLine);
  let delta = 0;
  for (const hunk of relevant) {
    if (hunk.newLineCount > 0) {
      const newEnd = hunk.newStartLine + hunk.newLineCount - 1;
      if (line >= hunk.newStartLine && line <= newEnd) {
        const offset = line - hunk.newStartLine;
        if (offset < hunk.oldLineCount) return hunk.oldStartLine + offset;
        return undefined;
      }
      if (line > newEnd) {
        delta += hunk.oldLineCount - hunk.newLineCount;
        continue;
      }
      break;
    }
    if (line > hunk.newStartLine) delta += hunk.oldLineCount - hunk.newLineCount;
    else break;
  }
  const mapped = line + delta;
  return mapped >= 1 ? mapped : undefined;
}

function mapNewSpanToOld(
  hunks: readonly ChangedHunk[],
  span: { readonly startLine: number; readonly endLine: number },
): { readonly startLine: number; readonly endLine: number } | undefined {
  const mapped: number[] = [];
  for (let line = span.startLine; line <= span.endLine; line += 1) {
    const target = mapNewLineToOld(hunks, line);
    if (target === undefined) return undefined;
    mapped.push(target);
  }
  const first = mapped[0];
  const last = mapped[mapped.length - 1];
  if (first === undefined || last === undefined) return undefined;
  for (let index = 1; index < mapped.length; index += 1) {
    if (mapped[index] !== mapped[index - 1]! + 1) return undefined;
  }
  return { startLine: first, endLine: last };
}

function hunkLinesForSpan(
  lines: readonly ChangedLineContent[],
  span: { readonly startLine: number; readonly endLine: number },
): string | undefined {
  const count = span.endLine - span.startLine + 1;
  if (count <= 0) return undefined;
  const selected = new Map<number, string>();
  for (const line of lines) {
    if (line.lineNumber >= span.startLine && line.lineNumber <= span.endLine) selected.set(line.lineNumber, line.text);
  }
  if (selected.size !== count) return undefined;
  const texts: string[] = [];
  for (let line = span.startLine; line <= span.endLine; line += 1) {
    const text = selected.get(line);
    if (text === undefined) return undefined;
    texts.push(text);
  }
  return texts.join("\n");
}

function removedLinesContainSequence(
  hunks: readonly ChangedHunk[],
  expectedLines: readonly string[],
  normalize = false,
): boolean {
  if (expectedLines.length === 0) return false;
  for (const hunk of hunks) {
    const removed = hunk.removedLines.map((line) => (normalize ? line.text.trim() : line.text));
    for (let start = 0; start + expectedLines.length <= removed.length; start += 1) {
      let matches = true;
      for (let offset = 0; offset < expectedLines.length; offset += 1) {
        if (removed[start + offset] !== expectedLines[offset]) {
          matches = false;
          break;
        }
      }
      if (matches) return true;
    }
  }
  return false;
}

function sequenceStartIndices(lines: readonly ChangedLineContent[], expected: readonly string[]): number[] {
  if (expected.length === 0) return [];
  const indices: number[] = [];
  for (let start = 0; start + expected.length <= lines.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < expected.length; offset += 1) {
      if (lines[start + offset]?.text !== expected[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) indices.push(start);
  }
  return indices;
}

function sequenceIndexAtSpan(
  lines: readonly ChangedLineContent[],
  span: { readonly startLine: number; readonly endLine: number },
  expected: readonly string[],
): number | undefined {
  for (let start = 0; start + expected.length <= lines.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < expected.length; offset += 1) {
      const line = lines[start + offset];
      if (line === undefined || line.lineNumber !== span.startLine + offset || line.text !== expected[offset]) {
        matches = false;
        break;
      }
    }
    if (matches && span.endLine === span.startLine + expected.length - 1) return start;
  }
  return undefined;
}

function hasRelocationContext(
  removed: readonly ChangedLineContent[],
  removedStart: number,
  added: readonly ChangedLineContent[],
  addedStart: number,
  length: number,
): boolean {
  const left = removedStart > 0 && addedStart > 0;
  const right = removedStart + length < removed.length && addedStart + length < added.length;
  if (left && removed[removedStart - 1]?.text !== added[addedStart - 1]?.text) return false;
  if (right && removed[removedStart + length]?.text !== added[addedStart + length]?.text) return false;
  return left || right;
}

/**
 * Source comparison strips comments only to detect comment-only edits. Any
 * construct the lexer cannot classify confidently is marked uncertain so the
 * caller requires independent confirmation instead of auto-attributing a change.
 */
type RegexPosition = "allowed" | "disallowed" | "uncertain";

interface StrippedComments {
  readonly lines: readonly string[];
  readonly uncertainLines: readonly boolean[];
}

const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

const CONTROL_HEADER_KEYWORDS = new Set(["catch", "for", "if", "switch", "while", "with"]);

function scanNumericLiteral(source: string, start: number): number {
  let index = start;
  const consume = (pattern: RegExp): void => {
    while (index < source.length && pattern.test(source[index]!)) index += 1;
  };
  const consumeExponent = (): void => {
    if (source[index] !== "e" && source[index] !== "E") return;
    const marker = index + 1;
    const signed = source[marker] === "+" || source[marker] === "-" ? marker + 1 : marker;
    if (source[signed] === undefined || !/[0-9]/.test(source[signed]!)) return;
    index = signed + 1;
    consume(/[0-9_]/);
  };
  if (source[index] === ".") {
    index += 1;
    consume(/[0-9_]/);
    consumeExponent();
    return index;
  }
  if (source[index] === "0" && source[index + 1] !== undefined) {
    const radix = source[index + 1]!.toLowerCase();
    if (radix === "x" || radix === "b" || radix === "o") {
      index += 2;
      consume(radix === "x" ? /[0-9a-fA-F_]/ : radix === "b" ? /[01_]/ : /[0-7_]/);
      if (source[index] === "n") index += 1;
      return index;
    }
  }
  consume(/[0-9_]/);
  if (source[index] === ".") {
    index += 1;
    consume(/[0-9_]/);
  }
  consumeExponent();
  if (source[index] === "n") index += 1;
  return index;
}

function stripComments(source: string): StrippedComments {
  const parts: string[] = [];
  const uncertainLines: boolean[] = [];
  let line = 0;
  const ensureLine = (target: number): void => {
    while (uncertainLines.length <= target) uncertainLines.push(false);
  };
  const append = (text: string): void => {
    parts.push(text);
    for (const character of text) {
      if (character === "\n") {
        line += 1;
        ensureLine(line);
      }
    }
  };
  const markUncertain = (target = line): void => {
    ensureLine(target);
    uncertainLines[target] = true;
  };
  const markRangeUncertain = (start: number, end: number): void => {
    for (let target = start; target <= end; target += 1) markUncertain(target);
  };

  let index = 0;
  let mode: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  let regexPosition: RegexPosition = "allowed";
  let lastKeyword: string | undefined;
  // True after a `.` or `?.` member-access token; persisted across whitespace,
  // newlines, and comments until the next token.
  let memberAccessPending = false;
  let blockStartLine = 0;
  let blockUncertain = false;
  let stringStartLine = 0;
  const interpolationStack: number[] = [];
  const templateStartLines: number[] = [];
  const parenStack: boolean[] = [];

  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];

    if (mode === "line") {
      if (char === "\n") {
        append("\n");
        mode = "code";
        regexPosition = "allowed";
        lastKeyword = undefined;
      }
      index += 1;
      continue;
    }

    if (mode === "block") {
      if (char === "*" && next === "/") {
        mode = "code";
        blockUncertain = false;
        index += 2;
        continue;
      }
      if (char === "/" && next === "*") {
        blockUncertain = true;
        markUncertain();
        index += 2;
        continue;
      }
      if (char === "\n") {
        append("\n");
        if (blockUncertain) markUncertain();
      }
      index += 1;
      continue;
    }

    if (mode === "single" || mode === "double") {
      if (char === "\\" && next !== undefined) {
        append(char + next);
        index += 2;
        continue;
      }
      if ((mode === "single" && char === "'") || (mode === "double" && char === '"')) {
        append(char);
        mode = "code";
        regexPosition = "disallowed";
        lastKeyword = undefined;
        index += 1;
        continue;
      }
      if (char === "\n") {
        markUncertain();
        append("\n");
        mode = "code";
        regexPosition = "allowed";
        lastKeyword = undefined;
        index += 1;
        continue;
      }
      append(char);
      index += 1;
      continue;
    }

    if (mode === "template") {
      if (char === "\\" && next !== undefined) {
        append(char + next);
        index += 2;
        continue;
      }
      if (char === "`") {
        append(char);
        templateStartLines.pop();
        mode = "code";
        regexPosition = "disallowed";
        memberAccessPending = false;
        lastKeyword = undefined;
        index += 1;
        continue;
      }
      if (char === "$" && next === "{") {
        append("${");
        interpolationStack.push(0);
        mode = "code";
        regexPosition = "allowed";
        memberAccessPending = false;
        lastKeyword = undefined;
        index += 2;
        continue;
      }
      append(char);
      index += 1;
      continue;
    }

    if (char === "\n") {
      append("\n");
      regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char.trim().length === 0) {
      append(char);
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      mode = "line";
      index += 2;
      continue;
    }
    if (char === "/" && next === "*") {
      blockStartLine = line;
      blockUncertain = false;
      mode = "block";
      index += 2;
      continue;
    }
    if (char === "*" && next === "/") {
      markUncertain();
      append("*/");
      regexPosition = "allowed";
      memberAccessPending = false;
      lastKeyword = undefined;
      index += 2;
      continue;
    }
    if (char === "'") {
      append(char);
      stringStartLine = line;
      memberAccessPending = false;
      mode = "single";
      index += 1;
      continue;
    }
    if (char === '"') {
      append(char);
      stringStartLine = line;
      memberAccessPending = false;
      mode = "double";
      index += 1;
      continue;
    }
    if (char === "`") {
      append(char);
      templateStartLines.push(line);
      memberAccessPending = false;
      mode = "template";
      index += 1;
      continue;
    }
    if (char === "/") {
      memberAccessPending = false;
      if (regexPosition === "uncertain") {
        markUncertain();
        append(char);
        index += 1;
        regexPosition = "allowed";
        lastKeyword = undefined;
        continue;
      }
      if (regexPosition === "disallowed") {
        append(char);
        index += 1;
        regexPosition = "allowed";
        lastKeyword = undefined;
        continue;
      }
      const startLine = line;
      append(char);
      index += 1;
      let inCharacterClass = false;
      let closed = false;
      while (index < source.length) {
        const regexChar = source[index]!;
        if (regexChar === "\n") break;
        const escaped = source[index + 1];
        if (regexChar === "\\" && escaped !== undefined && escaped !== "\n") {
          append(regexChar + escaped);
          index += 2;
          continue;
        }
        append(regexChar);
        index += 1;
        if (regexChar === "[" && !inCharacterClass) inCharacterClass = true;
        else if (regexChar === "]" && inCharacterClass) inCharacterClass = false;
        else if (regexChar === "/" && !inCharacterClass) {
          closed = true;
          break;
        }
      }
      if (!closed) markUncertain(startLine);
      else {
        while (index < source.length && /[A-Za-z]/.test(source[index]!)) {
          append(source[index]!);
          index += 1;
        }
      }
      regexPosition = "disallowed";
      lastKeyword = undefined;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end += 1;
      const word = source.slice(index, end);
      const propertyName = memberAccessPending;
      memberAccessPending = false;
      append(word);
      index = end;
      // Member names after `.` / `?.` are identifiers, not control headers.
      lastKeyword = propertyName ? undefined : word;
      regexPosition = !propertyName && REGEX_PREFIX_KEYWORDS.has(word) ? "allowed" : "disallowed";
      continue;
    }
    if (/[0-9]/.test(char)) {
      const end = scanNumericLiteral(source, index);
      append(source.slice(index, end));
      index = end;
      memberAccessPending = false;
      lastKeyword = undefined;
      regexPosition = "disallowed";
      continue;
    }
    if (char === "(") {
      const control = lastKeyword !== undefined && CONTROL_HEADER_KEYWORDS.has(lastKeyword);
      append(char);
      memberAccessPending = false;
      parenStack.push(control);
      regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char === ")") {
      append(char);
      memberAccessPending = false;
      const control = parenStack.pop();
      if (control === undefined) markUncertain();
      regexPosition = control === true ? "allowed" : control === false ? "disallowed" : "uncertain";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char === "[") {
      append(char);
      memberAccessPending = false;
      regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char === "]") {
      append(char);
      memberAccessPending = false;
      regexPosition = "disallowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char === "{") {
      append(char);
      memberAccessPending = false;
      if (interpolationStack.length > 0) {
        interpolationStack[interpolationStack.length - 1] = interpolationStack[interpolationStack.length - 1]! + 1;
      }
      regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char === "}") {
      append(char);
      memberAccessPending = false;
      if (interpolationStack.length > 0) {
        const depth = interpolationStack[interpolationStack.length - 1]!;
        if (depth === 0) {
          interpolationStack.pop();
          mode = "template";
        } else {
          interpolationStack[interpolationStack.length - 1] = depth - 1;
          regexPosition = "uncertain";
        }
      } else {
        regexPosition = "uncertain";
      }
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (char === ".") {
      if (next === "." && source[index + 2] === ".") {
        append("...");
        index += 3;
        // Spread is an expression prefix, not member access: the next word is a
        // normal keyword and a slash can begin a regex literal.
        memberAccessPending = false;
        regexPosition = "allowed";
      } else if (next !== undefined && /[0-9]/.test(next)) {
        const end = scanNumericLiteral(source, index);
        append(source.slice(index, end));
        index = end;
        memberAccessPending = false;
        regexPosition = "disallowed";
      } else {
        append(char);
        index += 1;
        // A single dot is member access: the next identifier name, even across
        // whitespace, newlines, or comments, is a property rather than a keyword.
        memberAccessPending = true;
        regexPosition = "disallowed";
      }
      lastKeyword = undefined;
      continue;
    }
    if (char === "?" && next === "." && !/[0-9]/.test(source[index + 2] ?? "")) {
      append("?.");
      index += 2;
      // `?.` is member access unless a decimal digit follows; in that case it is
      // a conditional `?` followed by a numeric literal.
      memberAccessPending = true;
      regexPosition = "disallowed";
      lastKeyword = undefined;
      continue;
    }
    if (char === ";" || char === "," || char === ":" || char === "?") {
      append(char);
      memberAccessPending = false;
      regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if ((char === "+" || char === "-") && next === char) {
      append(char + next);
      memberAccessPending = false;
      regexPosition = "disallowed";
      lastKeyword = undefined;
      index += 2;
      continue;
    }
    if (char === "!") {
      append(char);
      memberAccessPending = false;
      if (next !== "=" && regexPosition === "disallowed") regexPosition = "disallowed";
      else if (regexPosition === "uncertain") regexPosition = "uncertain";
      else regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    if (
      char === "~" ||
      char === "%" ||
      char === "^" ||
      char === "&" ||
      char === "|" ||
      char === "*" ||
      char === "=" ||
      char === "<" ||
      char === ">" ||
      char === "+" ||
      char === "-"
    ) {
      append(char);
      memberAccessPending = false;
      regexPosition = "allowed";
      lastKeyword = undefined;
      index += 1;
      continue;
    }
    append(char);
    memberAccessPending = false;
    regexPosition = "disallowed";
    lastKeyword = undefined;
    index += 1;
  }

  if (mode === "block") markRangeUncertain(blockStartLine, line);
  if (mode === "single" || mode === "double") markRangeUncertain(stringStartLine, line);
  if (mode === "template" || interpolationStack.length > 0 || templateStartLines.length > 0) {
    for (const start of templateStartLines) markRangeUncertain(start, line);
    if (templateStartLines.length === 0) markUncertain(line);
  }
  ensureLine(line);
  return { lines: parts.join("").split("\n"), uncertainLines };
}

interface StrippedSourceSlice {
  readonly rawLines: readonly string[];
  readonly lines: readonly string[];
  readonly uncertainLines: readonly boolean[];
}

type StrippedCommentsCache = Map<string, StrippedComments>;

function cachedStripComments(source: string, cache: StrippedCommentsCache): StrippedComments {
  const cached = cache.get(source);
  if (cached !== undefined) return cached;
  const stripped = stripComments(source);
  cache.set(source, stripped);
  return stripped;
}

/**
 * Strips comments across the complete pinned file before slicing the cited span
 * so multi-line modes (block comments, templates, regexes, strings) propagate
 * across quote boundaries.
 */
function strippedSourceSlice(
  file: string,
  span: { readonly startLine: number; readonly endLine: number },
  cache: StrippedCommentsCache,
): StrippedSourceSlice | null {
  const raw = sliceRange(file, span.startLine, span.endLine);
  if (raw === null) return null;
  const stripped = cachedStripComments(file, cache);
  return {
    rawLines: raw.split("\n"),
    lines: stripped.lines.slice(span.startLine - 1, span.endLine),
    uncertainLines: stripped.uncertainLines.slice(span.startLine - 1, span.endLine),
  };
}

function normalizeStrippedCodeLine(line: string | undefined): string {
  return (line ?? "").replace(/[ \t]+/g, " ").trim();
}

function meaningfulStrippedCodeLines(lines: readonly (string | undefined)[]): string[] {
  const meaningful: string[] = [];
  for (const line of lines) {
    const normalized = normalizeStrippedCodeLine(line);
    if (normalized.length > 0) meaningful.push(normalized);
  }
  return meaningful;
}

/**
 * Checks whether meaningful head code is a contiguous sequence of whole-file
 * stripped removed lines in the same hunk. Both sides are stripped in full-file
 * context so relocated code with a trailing-comment edit is not mechanically
 * attributed as newly introduced.
 */
function strippedCodeMatchesSameHunkRemovedLines(
  headLines: readonly (string | undefined)[],
  removedLines: readonly ChangedLineContent[],
  removedStripped: StrippedComments,
): boolean {
  if (removedLines.length === 0) return false;
  const headCode = meaningfulStrippedCodeLines(headLines);
  if (headCode.length === 0) return false;
  const removedCode = meaningfulStrippedCodeLines(
    removedLines.map((line) => removedStripped.lines[line.lineNumber - 1]),
  );
  if (headCode.length > removedCode.length) return false;
  // Newline sentinels make exact whole-line sequence containment linear.
  return `\n${removedCode.join("\n")}\n`.includes(`\n${headCode.join("\n")}\n`);
}

function sourceOverlapsHeadQuote(source: StrippedSourceSlice, head: StrippedSourceSlice, quote: string): boolean {
  const sourceLines = source.rawLines;
  const expected = head.rawLines;
  const quoted = quote.split("\n");
  const count = Math.max(sourceLines.length, expected.length, quoted.length);
  for (let index = 0; index < count; index += 1) {
    const rawOldLine = sourceLines[index] ?? "";
    const rawHeadLine = expected[index] ?? "";
    const oldCodeLine = (source.lines[index] ?? "").replace(/[ \t]+/g, " ").trim();
    const headCodeLine = (head.lines[index] ?? "").replace(/[ \t]+/g, " ").trim();
    if (rawHeadLine.trim().length > 0 && headCodeLine.length === 0 && rawOldLine !== rawHeadLine) return true;
    if (rawOldLine.trim().length === 0) continue;
    if (rawOldLine === rawHeadLine) continue;
    const oldLine = normalizeLineQuote(rawOldLine);
    const headLine = normalizeLineQuote(rawHeadLine);
    const quoteLine = normalizeLineQuote(quoted[index] ?? "");
    if (headLine && (headLine.includes(oldLine) || oldLine.includes(headLine))) return true;
    if (quoteLine && (quoteLine.includes(oldLine) || oldLine.includes(quoteLine))) return true;
    if (oldCodeLine === headCodeLine) return true;
    if ((source.uncertainLines[index] ?? false) || (head.uncertainLines[index] ?? false)) return true;
  }
  return false;
}

function headEvidenceRequiresConfirmation(head: StrippedSourceSlice): boolean {
  return head.rawLines.some((rawLine, index) => {
    if (rawLine.trim().length === 0) return false;
    if (head.uncertainLines[index] === true) return true;
    return (head.lines[index] ?? "").trim().length === 0;
  });
}

function sameHunk(left: ChangedHunk, right: ChangedHunk): boolean {
  return (
    left === right ||
    (left.oldPath === right.oldPath &&
      left.newPath === right.newPath &&
      left.oldStartLine === right.oldStartLine &&
      left.oldLineCount === right.oldLineCount &&
      left.newStartLine === right.newStartLine &&
      left.newLineCount === right.newLineCount)
  );
}

async function sliceEquals(
  inventory: ChangeInventory,
  revision: "head" | "base" | "mergeBase",
  path: string,
  span: { readonly startLine: number; readonly endLine: number },
  expected: string,
): Promise<boolean> {
  const file = await inventory.readFile(revision, path);
  if (file === null) return false;
  const slice = sliceRange(file, span.startLine, span.endLine);
  return slice !== null && slice === expected;
}

interface EvidenceSite {
  readonly headPath: string;
  readonly mergeBasePath: string;
  readonly basePath: string;
  readonly headCode: StrippedComments | undefined;
  readonly evidenceHeadHunk: ChangedHunk | undefined;
  readonly headSiteSpan: { readonly startLine: number; readonly endLine: number } | undefined;
  readonly mergeBaseSiteSpan: { readonly startLine: number; readonly endLine: number } | undefined;
  readonly preExisting: boolean;
  readonly baseDivergent: boolean;
  readonly relocationAmbiguous: boolean;
  readonly partialTargetQuote: boolean;
}

async function resolveEvidenceSite(
  inventory: ChangeInventory,
  context: AttributionContext,
  evidence: ReviewAttributionEvidence,
  evidenceFile: string,
): Promise<EvidenceSite | AttributionDecision> {
  const quoteSource = sliceRange(evidenceFile, evidence.startLine, evidence.endLine);
  if (quoteSource === null) return unproven("evidence_quote_mismatch");
  // The caller validates evidenceSource before calling; locate the quote inside the cited range.
  const withinRange = quoteLineSpan(quoteSource, evidence.quote, evidence.startLine);
  if (withinRange === null) return unproven("evidence_quote_mismatch");
  const expectedLines = sliceRange(evidenceFile, withinRange.startLine, withinRange.endLine);
  if (expectedLines === null) return unproven("evidence_quote_mismatch");

  if (evidence.revision === "base") {
    return {
      headPath: inventory.headPathFor(evidence.path),
      mergeBasePath: inventory.mergeBasePathFor(evidence.path),
      basePath: evidence.path,
      headCode: undefined,
      evidenceHeadHunk: undefined,
      headSiteSpan: undefined,
      mergeBaseSiteSpan: undefined,
      preExisting: true,
      baseDivergent: false,
      relocationAmbiguous: false,
      partialTargetQuote: false,
    };
  }

  const headPath = evidence.path;
  const mergeBasePath = inventory.mergeBasePathFor(headPath);
  const basePath = inventory.basePathFor(headPath);
  const stripCache: StrippedCommentsCache = new Map();
  const headStripped = strippedSourceSlice(evidenceFile, withinRange, stripCache);
  if (headStripped === null) return unproven("evidence_quote_mismatch");
  const mergeBaseHunks = mergeBaseHeadHunks(inventory, headPath, mergeBasePath);
  const mergeBaseMapped = mapNewSpanToOld(mergeBaseHunks, withinRange);
  const mergeBaseSitePresent =
    mergeBaseMapped !== undefined &&
    (await sliceEquals(inventory, "mergeBase", mergeBasePath, mergeBaseMapped, expectedLines));
  const mergeBaseSiteSpan = mergeBaseSitePresent ? mergeBaseMapped : undefined;
  const expectedLineSequence = expectedLines.split("\n");
  const evidenceHeadHunk = mergeBaseHunks.find(
    (hunk) => hunkLinesForSpan(hunk.addedLines, withinRange) === expectedLines,
  );
  const removedOccurrences: { readonly hunk: ChangedHunk; readonly startIndex: number }[] = [];
  for (const hunk of mergeBaseHunks) {
    for (const startIndex of sequenceStartIndices(hunk.removedLines, expectedLineSequence))
      removedOccurrences.push({ hunk, startIndex });
  }
  const addedOccurrenceIndex =
    evidenceHeadHunk === undefined
      ? undefined
      : sequenceIndexAtSpan(evidenceHeadHunk.addedLines, withinRange, expectedLineSequence);
  const relocationCandidate =
    !mergeBaseSitePresent &&
    evidenceHeadHunk !== undefined &&
    addedOccurrenceIndex !== undefined &&
    removedOccurrences.some(({ hunk, startIndex }) =>
      hasRelocationContext(
        hunk.removedLines,
        startIndex,
        evidenceHeadHunk.addedLines,
        addedOccurrenceIndex,
        expectedLineSequence.length,
      ),
    );
  const sameBase = context.baseSha.toLowerCase() === context.mergeBaseSha.toLowerCase();
  const checkMove = relocationCandidate && sameBase && headPath === mergeBasePath && headPath === basePath;
  const occurrence = checkMove && removedOccurrences.length === 1 ? removedOccurrences[0] : undefined;
  const originalLine = occurrence?.hunk.removedLines[occurrence.startIndex]?.lineNumber;

  const baseHunks = await inventory.baseToHeadHunks();
  const baseHunksForHead = baseHeadHunksForHead(baseHunks, headPath, basePath);
  const baseMapped = mapNewSpanToOld(baseHunksForHead, withinRange);
  const admittedBaseSitePresent =
    baseMapped !== undefined && (await sliceEquals(inventory, "base", basePath, baseMapped, expectedLines));

  // Even when the cited head line equals the quote, the mapped merge-base/base line
  // may be contained in it or extend it (for example a trailing comment edit). Any
  // such overlap requires independent confirmation instead of a mechanical decision.
  const sameHunkRemovedLines = evidenceHeadHunk?.removedLines ?? [];
  const mergeBaseFile =
    mergeBaseMapped === undefined && sameHunkRemovedLines.length === 0 && originalLine === undefined
      ? null
      : await inventory.readFile("mergeBase", mergeBasePath);
  const baseFile = baseMapped === undefined ? null : await inventory.readFile("base", basePath);
  const mergeBaseQuoteSlice =
    mergeBaseMapped === undefined || mergeBaseFile === null
      ? null
      : strippedSourceSlice(mergeBaseFile, mergeBaseMapped, stripCache);
  const baseQuoteSlice =
    baseMapped === undefined || baseFile === null ? null : strippedSourceSlice(baseFile, baseMapped, stripCache);
  const sameHunkRemovedCodeMatch =
    sameHunkRemovedLines.length > 0 &&
    mergeBaseFile !== null &&
    strippedCodeMatchesSameHunkRemovedLines(
      headStripped.lines,
      sameHunkRemovedLines,
      cachedStripComments(mergeBaseFile, stripCache),
    );
  const partialTargetQuote =
    headEvidenceRequiresConfirmation(headStripped) ||
    sameHunkRemovedCodeMatch ||
    (mergeBaseQuoteSlice !== null && sourceOverlapsHeadQuote(mergeBaseQuoteSlice, headStripped, evidence.quote)) ||
    (baseQuoteSlice !== null && sourceOverlapsHeadQuote(baseQuoteSlice, headStripped, evidence.quote));

  const movedUnchanged =
    originalLine !== undefined &&
    mergeBaseFile !== null &&
    !context.signal.aborted &&
    inventory.budgetState().remainingElapsedMs > 0 &&
    provesFunctionMove(headPath, mergeBaseFile, originalLine, evidenceFile, withinRange) &&
    inventory.budgetState().remainingElapsedMs > 0;
  const relocationAmbiguous = !mergeBaseSitePresent && removedOccurrences.length > 0 && !movedUnchanged;
  let preExisting: boolean;
  let baseDivergent = false;
  if (sameBase) {
    preExisting = mergeBaseSitePresent || admittedBaseSitePresent || movedUnchanged;
  } else if (admittedBaseSitePresent) {
    preExisting = true;
  } else if (mergeBaseSitePresent || relocationCandidate) {
    baseDivergent = true;
    preExisting = false;
  } else {
    // The PR changed the failing line relative to the merge base; if the admitted
    // target base changed the same site to different content, a merge could differ.
    const mergeBaseOld =
      mergeBaseMapped === undefined || mergeBaseFile === null
        ? null
        : sliceRange(mergeBaseFile, mergeBaseMapped.startLine, mergeBaseMapped.endLine);
    const baseOld =
      baseMapped === undefined || baseFile === null
        ? null
        : sliceRange(baseFile, baseMapped.startLine, baseMapped.endLine);
    const baseChangedSite = baseHunksForHead.some(
      (hunk) => hunkLinesForSpan(hunk.addedLines, withinRange) === expectedLines,
    );
    if (
      evidenceHeadHunk !== undefined &&
      baseChangedSite &&
      mergeBaseOld !== null &&
      baseOld !== null &&
      mergeBaseOld !== baseOld
    ) {
      baseDivergent = true;
    }
    preExisting = false;
  }

  return {
    headPath,
    mergeBasePath,
    basePath,
    headCode: cachedStripComments(evidenceFile, stripCache),
    evidenceHeadHunk,
    headSiteSpan: withinRange,
    mergeBaseSiteSpan,
    preExisting,
    baseDivergent,
    relocationAmbiguous,
    partialTargetQuote,
  };
}

type AnchorRelation = "non_substantive" | "site" | "external";

async function classifyAnchor(
  anchor: ReviewAttributionAnchor,
  span: { readonly startLine: number; readonly endLine: number },
  inventory: ChangeInventory,
  evidenceSite: EvidenceSite,
): Promise<AnchorRelation> {
  if (anchor.revision === "head") {
    const headPath = anchor.path;
    const mergeBasePath = inventory.mergeBasePathFor(headPath);
    const hunks = mergeBaseHeadHunks(inventory, headPath, mergeBasePath);
    const covering = hunks.find((hunk) => {
      const lines = hunkLinesForSpan(hunk.addedLines, span);
      return lines !== undefined && sameLineQuote(lines, anchor.quote);
    });
    if (covering === undefined) return "non_substantive";
    const site = evidenceSite.headSiteSpan;
    if (
      headPath !== evidenceSite.headPath ||
      site === undefined ||
      evidenceSite.evidenceHeadHunk === undefined ||
      !sameHunk(covering, evidenceSite.evidenceHeadHunk)
    )
      return "external";
    if (!evidenceSite.preExisting) return spansOverlap(span, site) ? "site" : "external";
    // Even a call moved with the quote can run in a different order.
    // Require code outside the quote that also differs from the admitted base.
    if (span.startLine >= site.startLine && span.endLine <= site.endLine) return "site";
    const baseHunks = baseHeadHunksForHead(await inventory.baseToHeadHunks(), headPath, evidenceSite.basePath);
    const addedOutsideSite = baseHunks.some((hunk) =>
      hunk.addedLines.some(
        ({ lineNumber }) =>
          lineNumber >= span.startLine &&
          lineNumber <= span.endLine &&
          (lineNumber < site.startLine || lineNumber > site.endLine) &&
          (evidenceSite.headCode?.uncertainLines[lineNumber - 1] === true ||
            normalizeStrippedCodeLine(evidenceSite.headCode?.lines[lineNumber - 1]).length > 0),
      ),
    );
    return addedOutsideSite ? "external" : "site";
  }

  const mergeBasePath = anchor.path;
  const hunks = mergeBaseOldHunks(inventory, mergeBasePath);
  const covering = hunks.find((hunk) => {
    const lines = hunkLinesForSpan(hunk.removedLines, span);
    return lines !== undefined && sameLineQuote(lines, anchor.quote);
  });
  if (covering === undefined) return "non_substantive";
  const basePath = inventory.basePathFor(mergeBasePath);
  const baseHunks = baseHeadHunksOldSide(await inventory.baseToHeadHunks(), basePath);
  const removedRelativeToBase = removedLinesContainSequence(
    baseHunks,
    normalizeLineQuote(anchor.quote).split("\n"),
    true,
  );
  if (!removedRelativeToBase) return "non_substantive";
  const atSite =
    mergeBasePath === evidenceSite.mergeBasePath &&
    evidenceSite.mergeBaseSiteSpan !== undefined &&
    spansOverlap(span, evidenceSite.mergeBaseSiteSpan);
  return atSite ? "site" : "external";
}

function inventoryMatchesContext(context: AttributionContext, inventory: ChangeInventory): boolean {
  if (
    typeof context.cwd !== "string" ||
    typeof context.repositoryId !== "string" ||
    typeof context.headSha !== "string" ||
    typeof context.baseSha !== "string" ||
    typeof context.mergeBaseSha !== "string"
  )
    return false;
  return (
    inventory.cwd === context.cwd &&
    inventory.repositoryId === context.repositoryId &&
    inventory.headSha.toLowerCase() === context.headSha.toLowerCase() &&
    inventory.baseSha.toLowerCase() === context.baseSha.toLowerCase() &&
    inventory.mergeBaseSha.toLowerCase() === context.mergeBaseSha.toLowerCase()
  );
}

interface ConfirmationRequirement {
  readonly kind: "external_witness" | "rename_independence";
  readonly preExisting: boolean;
}

type MechanicalAttribution =
  | { readonly kind: "decided"; readonly decision: AttributionDecision }
  | { readonly kind: "needs_confirmation"; readonly requirement: ConfirmationRequirement };

function decided(decisionValue: AttributionDecision): MechanicalAttribution {
  return { kind: "decided", decision: decisionValue };
}

async function classifyMechanical(
  context: AttributionContext,
  witness: AttributionWitness,
  inventory: ChangeInventory,
): Promise<MechanicalAttribution> {
  const evidence = witness.evidence;
  if (context.signal.aborted) return decided(unproven("cancelled"));

  await inventory.loadCandidatePaths(candidatePathsForWitness(witness));
  if (context.signal.aborted) return decided(unproven("cancelled"));

  // Existing citation rule: the accurate quote must exist at the pinned revision and range.
  const evidenceFile = await inventory.readFile(evidence.revision, evidence.path);
  if (context.signal.aborted) return decided(unproven("cancelled"));
  if (evidenceFile === null) return decided(unproven("evidence_source_unavailable"));
  const evidenceSource = sliceRange(evidenceFile, evidence.startLine, evidence.endLine);
  if (evidenceSource === null || !evidenceSource.includes(evidence.quote))
    return decided(unproven("evidence_quote_mismatch"));
  const evidenceHeadSpan = quoteLineSpan(evidenceSource, evidence.quote, evidence.startLine);
  if (evidenceHeadSpan === null) return decided(unproven("evidence_quote_mismatch"));
  const expectedLines = sliceRange(evidenceFile, evidenceHeadSpan.startLine, evidenceHeadSpan.endLine);
  if (expectedLines === null) return decided(unproven("evidence_quote_mismatch"));

  const site = await resolveEvidenceSite(inventory, context, evidence, evidenceFile);
  if ("kind" in site) return decided(site);
  if (context.signal.aborted) return decided(unproven("cancelled"));

  // Every offered anchor must match its pinned blob at the exact changed quote location.
  let siteAnchors = 0;
  let externalAnchors = 0;
  for (const anchor of witness.attribution.anchors) {
    if (context.signal.aborted) return decided(unproven("cancelled"));
    const revision = anchor.revision === "head" ? "head" : "mergeBase";
    const anchorFile = await inventory.readFile(revision, anchor.path);
    if (context.signal.aborted) return decided(unproven("cancelled"));
    if (anchorFile === null) return decided(unproven("anchor_source_unavailable"));
    const anchorSource = sliceRange(anchorFile, anchor.startLine, anchor.endLine);
    // Anchors must quote the complete selected lines: no prefix/substring guesses.
    if (anchorSource === null || !sameLineQuote(anchorSource, anchor.quote))
      return decided(unproven("anchor_quote_mismatch"));
    const span = { startLine: anchor.startLine, endLine: anchor.endLine };
    const changed = inventory.changedRanges(anchor.path);
    const sideRanges = anchor.revision === "head" ? changed.head : changed.mergeBase;
    if (!coversLineRange(sideRanges, span)) return decided(unproven("anchor_not_in_changed_range"));
    const relation = await classifyAnchor(anchor, span, inventory, site);
    if (context.signal.aborted) return decided(unproven("cancelled"));
    if (relation === "site") siteAnchors += 1;
    else if (relation === "external") externalAnchors += 1;
  }

  if (site.baseDivergent) return decided(unproven("base_divergence_unverified"));

  if (site.preExisting) {
    if (externalAnchors > 0)
      return {
        kind: "needs_confirmation",
        requirement: { kind: "external_witness", preExisting: true },
      };
    return decided(decision("pre_existing", "failure_site_present_at_mapped_site"));
  }

  if (witness.attribution.anchors.length === 0) return decided(unproven("missing_causal_anchor"));

  if (site.relocationAmbiguous || site.partialTargetQuote)
    return {
      kind: "needs_confirmation",
      requirement: { kind: "external_witness", preExisting: true },
    };

  if (evidence.revision === "head" && inventory.statusOf(site.headPath) === "added") {
    const deletedMatch = await inventory.deletedFileContainsSequence(expectedLines.split("\n"));
    if (context.signal.aborted) return decided(unproven("cancelled"));
    if (deletedMatch)
      return {
        kind: "needs_confirmation",
        requirement: { kind: "rename_independence", preExisting: false },
      };
  }

  if (siteAnchors > 0) return decided(decision("introduced_or_worsened", "failure_site_introduced"));
  if (externalAnchors > 0)
    return {
      kind: "needs_confirmation",
      requirement: { kind: "external_witness", preExisting: false },
    };
  return decided(unproven("anchor_not_substantive"));
}

function applyIndependentOutcome(
  requirement: ConfirmationRequirement,
  outcome: "confirmed" | "refuted",
): AttributionDecision {
  if (outcome === "confirmed") {
    return requirement.kind === "rename_independence"
      ? decision("introduced_or_worsened", "independent_rename_independence_confirmed")
      : decision("introduced_or_worsened", "independent_causal_witness_confirmed");
  }
  if (requirement.preExisting || requirement.kind === "rename_independence")
    return decision("pre_existing", "independent_confirmation_refuted");
  return unproven("independent_causal_witness_refuted");
}

async function classifyWithInventory(
  context: AttributionContext,
  witness: AttributionWitness,
  inventory: ChangeInventory,
  independentOutcome?: "confirmed" | "refuted",
): Promise<AttributionDecision> {
  const mechanical = await classifyMechanical(context, witness, inventory);
  if (mechanical.kind === "decided") return mechanical.decision;
  if (independentOutcome === undefined) return unproven("independent_confirmation_required");
  return applyIndependentOutcome(mechanical.requirement, independentOutcome);
}

function attestationBindingMatches(
  context: AttributionContext,
  attestation: AttributionIndependentAttestation,
): boolean {
  if (
    typeof context.repositoryId !== "string" ||
    typeof context.headSha !== "string" ||
    typeof context.baseSha !== "string" ||
    typeof context.mergeBaseSha !== "string"
  )
    return false;
  return (
    attestation.repositoryId === context.repositoryId &&
    attestation.headSha.toLowerCase() === context.headSha.toLowerCase() &&
    attestation.baseSha.toLowerCase() === context.baseSha.toLowerCase() &&
    attestation.mergeBaseSha.toLowerCase() === context.mergeBaseSha.toLowerCase()
  );
}

async function attestationEvidenceVerified(
  inventory: ChangeInventory,
  witness: AttributionWitness,
  attestation: AttributionIndependentAttestation,
): Promise<boolean> {
  const directPaths = new Set<string>([witness.evidence.path]);
  for (const anchor of witness.attribution.anchors) directPaths.add(anchor.path);
  const logicalPaths = new Set<string>();
  for (const path of directPaths) logicalPaths.add(inventory.basePathFor(path));
  let relevant = false;
  for (const citation of attestation.evidence) {
    const file = await inventory.readFile(citation.revision, citation.path);
    if (file === null) return false;
    const source = sliceRange(file, citation.startLine, citation.endLine);
    if (source === null || !sameLineQuote(source, citation.quote)) return false;
    if (directPaths.has(citation.path) || logicalPaths.has(inventory.basePathFor(citation.path))) relevant = true;
  }
  return relevant;
}

export async function classifyAttribution(
  context: AttributionContext,
  witness: AttributionWitness,
  options: ClassifyAttributionOptions = {},
): Promise<AttributionDecision> {
  try {
    if (context !== null && typeof context === "object" && context.signal?.aborted) return unproven("cancelled");
    const validation = validateWitness(witness);
    if (!validation.ok) return unproven(validation.reason);
    let inventory = options.inventory;
    if (inventory !== undefined) {
      if (!inventoryMatchesContext(context, inventory)) return unproven("inventory_binding_mismatch");
    } else {
      inventory = await createChangeInventory(context, options.budget === undefined ? {} : { budget: options.budget });
    }
    if (inventory === undefined) return unproven("attribution_snapshot_unavailable");
    if (!inventoryMatchesContext(context, inventory)) return unproven("inventory_binding_mismatch");
    return await classifyWithInventory(context, validation.witness, inventory);
  } catch (error) {
    return unproven(reasonFromError(error, "attribution_snapshot_unavailable"));
  }
}

/**
 * Apply a host-owned independent semantic countercheck to one witness. Callers
 * supply concrete pinned source evidence and a witness digest; a boolean flag
 * from review output is never accepted.
 */
export async function classifyAttributionWithIndependentConfirmation(
  context: AttributionContext,
  witness: AttributionWitness,
  attestation: AttributionIndependentAttestation,
  options: ClassifyAttributionOptions = {},
): Promise<AttributionDecision> {
  try {
    if (context !== null && typeof context === "object" && context.signal?.aborted) return unproven("cancelled");
    const validation = validateWitness(witness);
    if (!validation.ok) return unproven(validation.reason);
    const normalized = normalizeIndependentAttestation(attestation);
    if (normalized === undefined) return unproven("independent_confirmation_invalid");
    if (!attestationBindingMatches(context, normalized)) return unproven("independent_confirmation_binding_mismatch");
    if (normalized.witnessDigest !== attributionWitnessDigest(validation.witness))
      return unproven("independent_confirmation_witness_mismatch");
    let inventory = options.inventory;
    if (inventory !== undefined) {
      if (!inventoryMatchesContext(context, inventory)) return unproven("inventory_binding_mismatch");
    } else {
      inventory = await createChangeInventory(context, options.budget === undefined ? {} : { budget: options.budget });
    }
    if (inventory === undefined) return unproven("attribution_snapshot_unavailable");
    if (!inventoryMatchesContext(context, inventory)) return unproven("inventory_binding_mismatch");
    if (!(await attestationEvidenceVerified(inventory, validation.witness, normalized)))
      return unproven("independent_confirmation_evidence_unverified");
    if (context.signal.aborted) return unproven("cancelled");
    return await classifyWithInventory(context, validation.witness, inventory, normalized.outcome);
  } catch (error) {
    return unproven(reasonFromError(error, "attribution_snapshot_unavailable"));
  }
}

export async function validateAttributions(
  context: AttributionContext,
  findings: readonly AttributionWitness[],
  options: {
    readonly budget?: AttributionBudgetOptions;
    readonly confirmations?: readonly (AttributionIndependentAttestation | undefined)[];
  } = {},
): Promise<readonly AttributionDecision[]> {
  if (findings.length === 0) {
    await createChangeInventory(
      context,
      options.budget === undefined ? { includeChanges: false } : { budget: options.budget, includeChanges: false },
    );
    return [];
  }
  let inventory: ChangeInventory;
  try {
    inventory = await createChangeInventory(context, options.budget === undefined ? {} : { budget: options.budget });
  } catch (error) {
    if (error instanceof ChangeInventoryError && error.code === "ambiguous_merge_base")
      return findings.map(() => unproven("ambiguous_merge_base"));
    throw error;
  }
  const validated = findings.map((finding) => {
    const validation = validateWitness(finding);
    return validation.ok
      ? { ok: true as const, witness: validation.witness }
      : { ok: false as const, reason: validation.reason };
  });
  const candidatePaths = new Set<string>();
  for (const entry of validated) {
    if (!entry.ok) continue;
    for (const path of candidatePathsForWitness(entry.witness)) candidatePaths.add(path);
  }
  if (candidatePaths.size > 0) {
    try {
      await inventory.loadCandidatePaths([...candidatePaths]);
    } catch (error) {
      if (error instanceof ChangeInventoryError) throw error;
      throw new ChangeInventoryError("snapshot_unavailable", "Pinned source snapshot could not be verified");
    }
  }
  const decisions: AttributionDecision[] = [];
  for (const [index, entry] of validated.entries()) {
    if (!entry.ok) {
      decisions.push(unproven(entry.reason));
      continue;
    }
    if (!inventoryMatchesContext(context, inventory)) {
      decisions.push(unproven("inventory_binding_mismatch"));
      continue;
    }
    const confirmation = options.confirmations?.[index];
    try {
      if (confirmation === undefined) {
        decisions.push(await classifyWithInventory(context, entry.witness, inventory));
        continue;
      }
      const attestation = normalizeIndependentAttestation(confirmation);
      if (attestation === undefined) {
        decisions.push(unproven("independent_confirmation_invalid"));
        continue;
      }
      if (!attestationBindingMatches(context, attestation)) {
        decisions.push(unproven("independent_confirmation_binding_mismatch"));
        continue;
      }
      if (attestation.witnessDigest !== attributionWitnessDigest(entry.witness)) {
        decisions.push(unproven("independent_confirmation_witness_mismatch"));
        continue;
      }
      if (!(await attestationEvidenceVerified(inventory, entry.witness, attestation))) {
        decisions.push(unproven("independent_confirmation_evidence_unverified"));
        continue;
      }
      if (context.signal?.aborted) {
        decisions.push(unproven("cancelled"));
        continue;
      }
      decisions.push(await classifyWithInventory(context, entry.witness, inventory, attestation.outcome));
    } catch (error) {
      if (error instanceof ChangeInventoryError) throw error;
      throw new ChangeInventoryError("snapshot_unavailable", "Pinned source snapshot could not be verified");
    }
  }
  return decisions;
}

/**
 * Validate a final v2 handoff where the trusted wrapper attached pinned
 * independent citations as `hostConfirmation`. Each confirmed attestation is
 * reconstructed with the admitted context and reclassified through the same
 * batched inventory and mechanical source checks; a boolean wire flag never
 * substitutes for a source decision.
 */
export async function validateTerminalAttributions(
  context: AttributionContext,
  findings: readonly TerminalAttributionFinding[],
  options: { readonly budget?: AttributionBudgetOptions } = {},
): Promise<readonly AttributionDecision[]> {
  if (typeof context !== "object" || context === null) return await validateAttributions(context, findings, options);
  const confirmations = findings.map((finding) => {
    if (!isRecord(finding)) return undefined;
    if (!Object.hasOwn(finding, "hostConfirmation") || finding.hostConfirmation === undefined) return undefined;
    const validation = validateWitness(finding);
    if (!validation.ok) return undefined;
    return {
      witnessDigest: attributionWitnessDigest(validation.witness),
      repositoryId: context.repositoryId,
      headSha: context.headSha,
      baseSha: context.baseSha,
      mergeBaseSha: context.mergeBaseSha,
      outcome: "confirmed" as const,
      evidence: finding.hostConfirmation as readonly AttributionIndependentEvidence[],
    };
  });
  return await validateAttributions(context, findings, {
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    confirmations,
  });
}
