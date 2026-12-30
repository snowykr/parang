import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { sha256Hex } from "../contracts/canonical.js";
import type { Verdict } from "../github-user/types.js";
import { type NativeReviewAnalysis, parseNativeReviewAnalysis, ReviewResultError } from "../review/analysis.js";
import { parseReviewExecutionDiagnostics } from "./gjc-review-diagnostics.js";

export const REVIEW_DIAGNOSTIC_MAX_BYTES = 131_072;
export const REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES = 32_768;
export const REVIEW_DIAGNOSTIC_MAX_FILES = 128;
export const REVIEW_DIAGNOSTIC_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const reviewDiagnosticsDirectoryName = ".review-diagnostics";
const directoryName = reviewDiagnosticsDirectoryName;
const evidenceName = /^[0-9a-f]{64}\.json(?:\.tmp)?$/;
const producerName = /^[0-9a-f]{64}\.producer$/;

function ownedDirectory(path: string): void {
  const metadata = lstatSync(path);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o077) !== 0 ||
    realpathSync(path) !== path
  )
    throw new Error("Review diagnostic directory is not private and owned");
}
function ensureWorkspace(path: string): void {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split("/").filter(Boolean)) {
    current = join(current, part);
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    }
    const metadata = lstatSync(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      throw new Error("Review diagnostic workspace traverses a non-directory");
  }
}
function ownedFile(path: string, maximum: number): void {
  const metadata = lstatSync(path);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.getuid?.() ||
    metadata.nlink !== 1 ||
    (metadata.mode & 0o077) !== 0 ||
    metadata.size > maximum
  )
    throw new Error("Review diagnostic file is not private and bounded");
}
function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function assertEvidencePath(path: string): void {
  if (
    resolve(path) !== path ||
    path.slice(path.lastIndexOf("/") + 1) !== "execution.json" ||
    !producerName.test(dirname(path).split("/").at(-1)!) ||
    dirname(dirname(path)).split("/").at(-1) !== directoryName
  )
    throw new TypeError("Invalid review diagnostic path");
  ownedDirectory(dirname(dirname(path)));
  ownedDirectory(dirname(path));
}

function atomicWrite(path: string, bytes: string, maximum: number): void {
  ownedFile(path, maximum);
  const temporary = `${path}.tmp`;
  const fd = openSync(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  syncDirectory(dirname(path));
}

/** Fixed-size checkpoint; no event payload or transcript is accepted by the caller. */
export function writeReviewExecutionDiagnostics(path: string, snapshot: unknown): void {
  assertEvidencePath(path);
  ownedFile(path, REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
  const bytes = JSON.stringify(snapshot);
  if (Buffer.byteLength(bytes) > REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES)
    throw new TypeError("Execution diagnostic exceeds its byte budget");
  atomicWrite(path, bytes, REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
}

/** Retention only touches exact host names, never links, checkout trees or unknown files. */
export function pruneReviewDiagnostics(workspaceRoot: string, now = Date.now(), reservedSlots = 0): void {
  const root = join(resolve(workspaceRoot), directoryName);
  try {
    lstatSync(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  ownedDirectory(root);
  const listFiles = () =>
    readdirSync(root)
      .filter((name) => evidenceName.test(name) || producerName.test(name))
      .flatMap((name) => {
        const path = join(root, name);
        try {
          if (producerName.test(name)) {
            ownedDirectory(path);
            const entries = readdirSync(path);
            if (entries.some((entry) => entry !== "execution.json" && entry !== "execution.json.tmp"))
              throw new Error("Unexpected review diagnostic producer entry");
            if (!entries.length) return [{ path, name, mtime: lstatSync(path).mtimeMs, directory: true }];
            return entries.map((entry) => {
              const child = join(path, entry);
              ownedFile(child, REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
              return {
                path: child,
                name: `${name.slice(0, 64)}.${entry}`,
                mtime: lstatSync(child).mtimeMs,
                directory: false,
              };
            });
          }
          ownedFile(path, REVIEW_DIAGNOSTIC_MAX_BYTES);
          return [{ path, name, mtime: lstatSync(path).mtimeMs, directory: false }];
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
          throw error;
        }
      })
      .sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
  let files = listFiles();
  let expired = false;
  for (const file of files) {
    if (file.name.endsWith(".execution.json") && file.mtime <= now - REVIEW_DIAGNOSTIC_MAX_AGE_MS) {
      // Retire pending content through a durable expiration receipt before the
      // age sweep can remove its host record; never erase a barrier by itself.
      finalizePendingReviewDiagnostics(root, file.name.slice(0, 64), "expired");
      expired = true;
    }
  }
  // Expiration replaced host records and removed pending checkpoints. Never
  // delete a fresh receipt using the superseded file's modification time.
  if (expired) files = listFiles();
  const names = new Set(files.map((file) => file.name));
  // Handoff persistence and SDK metadata can write concurrently. Reserve both
  // atomic-write slots without double-counting a temporary file already listed.
  const reservations = new Map(
    files
      .filter((file) => file.name.endsWith(".execution.json"))
      .map((file) => {
        const prefix = file.name.slice(0, 64);
        return [
          file.name,
          Number(!names.has(`${prefix}.json.tmp`)) + Number(!names.has(`${prefix}.execution.json.tmp`)),
        ];
      }),
  );
  let count = files.length + [...reservations.values()].reduce((sum, value) => sum + value, 0);
  const capacity = REVIEW_DIAGNOSTIC_MAX_FILES - reservedSlots;
  for (const file of files) {
    // Live checkpoints are never count-evicted; their age ceiling far exceeds a native review.
    if (
      file.mtime > now - REVIEW_DIAGNOSTIC_MAX_AGE_MS &&
      (count <= capacity ||
        file.name.endsWith(".execution.json") ||
        file.name.endsWith(".tmp") ||
        names.has(`${file.name.replace(/\.json(?:\.tmp)?$/, "")}.execution.json`))
    )
      continue;
    try {
      if (file.directory) rmdirSync(file.path);
      else unlinkSync(file.path);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    count -= 1;
    count -= reservations.get(file.name) ?? 0;
  }
  if (count > capacity) throw new Error("Review diagnostic capacity exhausted");
  syncDirectory(root);
}

function removeProducer(executionPath: string): void {
  const directory = dirname(executionPath);
  ownedDirectory(directory);
  const entries = readdirSync(directory);
  for (const name of entries) {
    if (name !== "execution.json" && name !== "execution.json.tmp")
      throw new Error("Unexpected review diagnostic producer entry");
    ownedFile(join(directory, name), REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
  }
  // Keep the recovery barrier until temporary removal is durable. A crash or
  // failed unlink/fsync must never strand a protected temporary without it.
  if (entries.includes("execution.json.tmp")) unlinkSync(`${executionPath}.tmp`);
  syncDirectory(directory);
  unlinkSync(executionPath);
  syncDirectory(directory);
  rmdirSync(directory);
  syncDirectory(dirname(directory));
}

function redactText(value: string, secrets: readonly string[]): string {
  let text = value;
  for (const secret of secrets)
    if (secret.length) text = text.split(secret).join("*".repeat(Math.min(3, secret.length)));
  return text
    .replace(/\b(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+|sk-[A-Za-z0-9_-]{16,})\b/g, "***")
    .replace(
      /\b(Bearer|Basic)\s+([^\s"'<>]+)/gi,
      (_match, scheme: string, credential: string) => `${scheme} ${"*".repeat(Math.min(3, credential.length))}`,
    )
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1***@")
    .replace(
      /(["']?(?:password|secret|api[_-]?key|(?:access[_-]?)?token|authorization)["']?\s*[=:]\s*["']?)([^\s,;"'<>]+)/gi,
      (_match, prefix: string, credential: string) => `${prefix}${"*".repeat(Math.min(3, credential.length))}`,
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "***");
}
function environmentSecrets(environment: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(environment)
    .filter(([key, value]) => /token|secret|password|key|credential/i.test(key) && value)
    .map(([, value]) => value!);
}
const STORED_REVIEW_AXES_V1 = ["A1", "A2", "A3", "A4", "A5"] as const;
type StoredReviewAxisV1 = (typeof STORED_REVIEW_AXES_V1)[number];
interface StoredReviewAnalysisV1 {
  readonly schemaVersion: 1;
  readonly headSha: string;
  readonly baseSha: string;
  readonly verdict: Verdict;
  readonly summary: string;
  readonly findings: readonly {
    readonly severity: "P0" | "P1" | "P2" | "P3";
    readonly title: string;
    readonly explanation: string;
    readonly action: string;
    readonly blocking: boolean;
    readonly axes: readonly StoredReviewAxisV1[];
    readonly evidence: {
      readonly revision: "head" | "base";
      readonly path: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly quote: string;
    };
  }[];
  readonly verification: readonly string[];
  readonly limitations: readonly string[];
  readonly axes: Readonly<Record<StoredReviewAxisV1, { readonly verdict: Verdict; readonly coverage: string }>>;
}
function storedAnalysisObject(value: unknown, keys: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError();
  const record = value as Record<string, unknown>;
  for (const key of keys) if (!Object.hasOwn(record, key)) throw new TypeError();
  return record;
}
function storedAnalysisText(value: unknown, maximum: number, cut = false): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u0008\u000B-\u001F\u007F]/.test(value))
    throw new TypeError();
  if (value.length <= maximum) return value;
  if (!cut) throw new TypeError();
  let end = maximum - 1;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end).trimEnd()}…`;
}
function storedAnalysisList(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) throw new TypeError();
  return value;
}
function storedAnalysisVerdict(value: unknown, blocked: boolean): Verdict {
  if (value !== "APPROVED" && value !== "CHANGES_REQUESTED") throw new TypeError();
  if ((value === "CHANGES_REQUESTED") !== blocked) throw new TypeError();
  return value;
}
function storedAnalysisPath(value: unknown): string {
  let path = storedAnalysisText(value, 512);
  while (path.startsWith("./")) path = path.slice(2);
  if (
    path.startsWith("/") ||
    path.split("/").some((part) => part === ".." || part === "." || !part) ||
    /[\r\n\\:]/.test(path)
  )
    throw new TypeError();
  return path;
}
function storedAnalysisRange(value: Record<string, unknown>): { startLine: number; endLine: number } {
  for (const key of ["startLine", "endLine"] as const)
    if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1) throw new TypeError();
  const startLine = value.startLine as number;
  const endLine = value.endLine as number;
  if (endLine < startLine || endLine - startLine > 100) throw new TypeError();
  return { startLine, endLine };
}
/**
 * Validates an interrupted checkpoint written before result schema v2 in its
 * original v1 shape: five axes, no attribution and the stored verdict already
 * consistent with its blocking findings. It never derives a new approval, adds
 * A6 or upgrades the checkpoint to v2.
 */
function parseStoredReviewAnalysisV1(value: unknown, headSha: string, baseSha: string): StoredReviewAnalysisV1 {
  const record = storedAnalysisObject(value);
  if (record.schemaVersion !== 1 || record.headSha !== headSha || record.baseSha !== baseSha) throw new TypeError();
  storedAnalysisObject(record, ["summary", "findings", "verification", "limitations", "axes"]);
  const findings = storedAnalysisList(record.findings, 30).map((value) => {
    const finding = storedAnalysisObject(value, [
      "severity",
      "title",
      "explanation",
      "action",
      "blocking",
      "axes",
      "evidence",
    ]);
    const severity = finding.severity;
    if (severity !== "P0" && severity !== "P1" && severity !== "P2" && severity !== "P3") throw new TypeError();
    const blocking = finding.blocking;
    if (typeof blocking !== "boolean") throw new TypeError();
    const axes = storedAnalysisList(finding.axes, Number.POSITIVE_INFINITY);
    if (!axes.length) throw new TypeError();
    for (const axis of axes)
      if (axis !== "A1" && axis !== "A2" && axis !== "A3" && axis !== "A4" && axis !== "A5") throw new TypeError();
    const evidence = storedAnalysisObject(finding.evidence, ["revision", "path", "startLine", "endLine", "quote"]);
    const revision = evidence.revision;
    if (revision !== "head" && revision !== "base") throw new TypeError();
    return {
      severity: severity as "P0" | "P1" | "P2" | "P3",
      title: storedAnalysisText(finding.title, 256),
      explanation: storedAnalysisText(finding.explanation, 2_000, true),
      action: storedAnalysisText(finding.action, 512),
      blocking,
      axes: [...new Set(axes as StoredReviewAxisV1[])],
      evidence: {
        revision: revision as "head" | "base",
        path: storedAnalysisPath(evidence.path),
        ...storedAnalysisRange(evidence),
        quote: storedAnalysisText(evidence.quote, 2_048),
      },
    };
  });
  const blocked = findings.some((finding) => finding.blocking);
  const verdict = storedAnalysisVerdict(record.verdict, blocked);
  const axesRecord = storedAnalysisObject(record.axes);
  const axes = Object.fromEntries(
    STORED_REVIEW_AXES_V1.map((axis) => {
      const entry = storedAnalysisObject(axesRecord[axis], ["verdict", "coverage"]);
      return [
        axis,
        {
          verdict: storedAnalysisVerdict(
            entry.verdict,
            findings.some((finding) => finding.blocking && finding.axes.includes(axis)),
          ),
          coverage: storedAnalysisText(entry.coverage, 1_000, true),
        },
      ];
    }),
  ) as StoredReviewAnalysisV1["axes"];
  return {
    schemaVersion: 1,
    headSha,
    baseSha,
    verdict,
    summary: storedAnalysisText(record.summary, 1_024, true),
    findings,
    verification: storedAnalysisList(record.verification, 25).map((entry) => storedAnalysisText(entry, 512, true)),
    limitations: storedAnalysisList(record.limitations, 25).map((entry) => storedAnalysisText(entry, 512, true)),
    axes,
  };
}
function redactAnalysis(
  analysis: NativeReviewAnalysis | StoredReviewAnalysisV1,
  secrets: readonly string[],
): NativeReviewAnalysis | StoredReviewAnalysisV1 {
  const common = analysis as unknown as {
    readonly summary: string;
    readonly findings: readonly {
      readonly title: string;
      readonly explanation: string;
      readonly action: string;
      readonly evidence: { readonly path: string; readonly quote: string };
      readonly hostConfirmation?: readonly unknown[];
      readonly attribution?: {
        readonly trigger: string;
        readonly before: string;
        readonly after: string;
        readonly causalPath: string;
        readonly anchors: readonly {
          readonly revision: string;
          readonly path: string;
          readonly startLine: number;
          readonly endLine: number;
          readonly quote: string;
        }[];
      };
    }[];
    readonly verification: readonly string[];
    readonly limitations: readonly string[];
    readonly axes: Readonly<Record<string, { readonly coverage: string }>>;
  };
  return {
    ...common,
    summary: redactText(common.summary, secrets),
    findings: common.findings.map((finding) => {
      // Independent host citations are handoff transport only, never stored diagnostics.
      const { hostConfirmation: _hostConfirmation, ...findingWithoutHostConfirmation } = finding;
      const redacted = {
        ...findingWithoutHostConfirmation,
        title: redactText(finding.title, secrets),
        explanation: redactText(finding.explanation, secrets),
        action: redactText(finding.action, secrets),
        evidence: {
          ...finding.evidence,
          path: redactText(finding.evidence.path, secrets),
          quote: redactText(finding.evidence.quote, secrets),
        },
      };
      // Historical v1 checkpoints have no attribution and keep their original shape.
      if (finding.attribution === undefined) return redacted;
      return {
        ...redacted,
        attribution: {
          ...finding.attribution,
          trigger: redactText(finding.attribution.trigger, secrets),
          before: redactText(finding.attribution.before, secrets),
          after: redactText(finding.attribution.after, secrets),
          causalPath: redactText(finding.attribution.causalPath, secrets),
          anchors: finding.attribution.anchors.map((anchor) => ({
            ...anchor,
            path: redactText(anchor.path, secrets),
            quote: redactText(anchor.quote, secrets),
          })),
        },
      };
    }),
    verification: common.verification.map((value) => redactText(value, secrets)),
    limitations: common.limitations.map((value) => redactText(value, secrets)),
    axes: Object.fromEntries(
      Object.entries(common.axes).map(([axis, value]) => [
        axis,
        { ...value, coverage: redactText(value.coverage, secrets) },
      ]),
    ),
  } as unknown as NativeReviewAnalysis | StoredReviewAnalysisV1;
}
function readHostRecord(path: string): Record<string, unknown> {
  ownedFile(path, REVIEW_DIAGNOSTIC_MAX_BYTES);
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      (value as Record<string, unknown>).schemaVersion !== 1
    )
      throw new TypeError();
    return value as Record<string, unknown>;
  } catch {
    throw new Error("Pending review diagnostic host checkpoint is invalid");
  }
}
const knownReviewDiagnosticOutcomes = new Set<string>([
  "running",
  "blocked",
  "completed",
  "failed",
  "timeout",
  "cancelled",
  "closed",
  "deferred",
  "interrupted",
  "expired",
]);
function hasKnownReviewDiagnosticOutcome(record: Record<string, unknown>): boolean {
  return typeof record.outcome === "string" && knownReviewDiagnosticOutcomes.has(record.outcome);
}
function captureAnalysis(
  record: Record<string, unknown>,
  stdout: string,
  headSha: string,
  baseSha: string,
  secrets: readonly string[],
): void {
  record.resultBytes = Buffer.byteLength(stdout);
  record.resultDigest = sha256Hex(stdout);
  try {
    // Current captures accept only result schema v2; recovery below still reads
    // an interrupted v1 checkpoint in its original shape.
    record.analysis = redactAnalysis(parseNativeReviewAnalysis(stdout, headSha, baseSha), secrets);
  } catch (error) {
    record.resultRejected = true;
    const code = error instanceof ReviewResultError ? error.code : undefined;
    record.resultRejection =
      code === "byte_budget"
        ? "byte_budget"
        : code === "not_json" || code === "ambiguous_json"
          ? "json"
          : code === "commit_binding" || code === "schema_version"
            ? "commit_binding"
            : code === "missing_field"
              ? "fields"
              : code === "verdict_mismatch"
                ? "verdict"
                : "schema";
    // A fixed rule code and a location built from schema names and indices, never model text.
    if (error instanceof ReviewResultError) {
      record.resultRejectionRule = error.code;
      if (error.path !== undefined) record.resultRejectionPath = error.path;
    }
  }
}

export type ReviewDiagnosticStage = "materialization" | "session" | "parse" | "citations" | "render" | "publication";
export type ReviewDiagnosticOutcome =
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "timeout"
  | "cancelled"
  | "closed"
  | "deferred";

/** Called only behind existing durable custody/drain authorization, including restart reapers. */
export function finalizeReviewDiagnosticsForCleanup(workspaceRoot: string, checkoutName: string): void {
  const root = join(resolve(workspaceRoot), directoryName);
  const name = sha256Hex(checkoutName);
  finalizePendingReviewDiagnostics(root, name, "interrupted");
}

/** Pending producer hashes under a private workspace diagnostic root. */
export function pendingReviewDiagnosticHashes(workspaceRoot: string): ReadonlySet<string> {
  const root = join(resolve(workspaceRoot), directoryName);
  try {
    lstatSync(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set();
    throw error;
  }
  ownedDirectory(root);
  return new Set(
    readdirSync(root)
      .filter((name) => producerName.test(name))
      .map((name) => name.slice(0, 64)),
  );
}

/** True only for a clean pending barrier whose host checkpoint matches this exact attempt. */
export function matchesPendingReviewDiagnostic(input: {
  workspaceRoot: string;
  checkoutName: string;
  jobId: string;
  attemptId: string;
  headSha: string;
  baseSha: string;
}): boolean {
  const root = join(resolve(input.workspaceRoot), directoryName);
  const name = sha256Hex(input.checkoutName);
  const path = join(root, `${name}.json`);
  const producerDirectory = join(root, `${name}.producer`);
  try {
    ownedDirectory(root);
    ownedDirectory(producerDirectory);
    const entries = readdirSync(producerDirectory);
    if (
      !entries.includes("execution.json") ||
      entries.some((entry) => entry !== "execution.json" && entry !== "execution.json.tmp")
    )
      return false;
    for (const entry of entries) ownedFile(join(producerDirectory, entry), REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
    ownedFile(path, REVIEW_DIAGNOSTIC_MAX_BYTES);
    const record = readHostRecord(path);
    if (!hasKnownReviewDiagnosticOutcome(record)) return false;
    if (
      record.jobDigest !== sha256Hex(input.jobId) ||
      record.attemptDigest !== sha256Hex(input.attemptId) ||
      record.headSha !== input.headSha ||
      record.baseSha !== input.baseSha
    )
      return false;
    try {
      ownedFile(`${path}.tmp`, REVIEW_DIAGNOSTIC_MAX_BYTES);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function finalizePendingReviewDiagnostics(root: string, name: string, outcome: "interrupted" | "expired"): void {
  const executionPath = join(root, `${name}.producer`, "execution.json");
  try {
    lstatSync(dirname(executionPath));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  ownedDirectory(root);
  ownedDirectory(dirname(executionPath));
  try {
    lstatSync(executionPath);
  } catch (error) {
    // Historical checkouts have no diagnostic admission; finalized current ones
    // have already removed this pending barrier after fsyncing their evidence.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  ownedFile(executionPath, REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
  const path = join(root, `${name}.json`);
  let record = readHostRecord(path);
  if (record.schemaVersion !== 1 || !hasKnownReviewDiagnosticOutcome(record))
    throw new Error("Pending review diagnostic has no recoverable host checkpoint");
  // The durable caller has excluded the prior execution owner. Discard only a
  // safely owned incomplete host write, never a link or an unknown namespace.
  try {
    ownedFile(`${path}.tmp`, REVIEW_DIAGNOSTIC_MAX_BYTES);
    unlinkSync(`${path}.tmp`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  if (outcome === "expired") {
    record = { schemaVersion: 1, outcome: "expired", expiredAt: Date.now() };
    atomicWrite(path, JSON.stringify(record), REVIEW_DIAGNOSTIC_MAX_BYTES);
  } else if (record.outcome === "running") {
    if (record.analysis !== undefined) {
      try {
        if (typeof record.headSha !== "string" || typeof record.baseSha !== "string") throw new TypeError();
        const stored = record.analysis;
        const version =
          stored !== null && typeof stored === "object" && !Array.isArray(stored)
            ? (stored as Record<string, unknown>).schemaVersion
            : undefined;
        const secrets = environmentSecrets(process.env);
        // Current captures are v2-only, but an interrupted v1 checkpoint is
        // revalidated in its original shape and keeps its version and axes.
        if (version === 1)
          record.analysis = redactAnalysis(
            parseStoredReviewAnalysisV1(stored, record.headSha, record.baseSha),
            secrets,
          );
        else if (version === 2)
          record.analysis = redactAnalysis(
            parseNativeReviewAnalysis(JSON.stringify(stored), record.headSha, record.baseSha),
            secrets,
          );
        else throw new TypeError();
      } catch {
        throw new Error("Recovered review analysis checkpoint is invalid");
      }
    }
    record.outcome = outcome;
    record.recoveredDuringCleanup = true;
    record.updatedAt = Date.now();
    const bytes = readFileSync(executionPath, "utf8");
    if (bytes.length) {
      try {
        record.execution = parseReviewExecutionDiagnostics(JSON.parse(bytes));
      } catch {
        record.executionRejected = true;
      }
    }
    const bytesToRetain = JSON.stringify(record);
    if (Buffer.byteLength(bytesToRetain) > REVIEW_DIAGNOSTIC_MAX_BYTES)
      throw new Error("Recovered review diagnostic exceeds its byte budget");
    atomicWrite(path, bytesToRetain, REVIEW_DIAGNOSTIC_MAX_BYTES);
  }
  // An interrupted record is not model success or publication/drain proof. The
  // caller already owns those independent fences; this is only evidence custody.
  removeProducer(executionPath);
}

export function createReviewDiagnosticStore(input: {
  workspaceRoot: string;
  checkoutName: string;
  jobId: string;
  attemptId: string;
  headSha: string;
  baseSha: string;
  environment: Readonly<Record<string, string | undefined>>;
}) {
  const workspace = resolve(input.workspaceRoot);
  ensureWorkspace(workspace);
  const metadata = lstatSync(workspace);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== process.getuid?.() ||
    (metadata.mode & 0o022) !== 0 ||
    realpathSync(workspace) !== workspace
  )
    throw new Error("Review diagnostic workspace must be a real owned directory");
  const root = join(workspace, directoryName);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  ownedDirectory(root);
  pruneReviewDiagnostics(workspace, Date.now(), 4);
  const identity = {
    jobDigest: sha256Hex(input.jobId),
    attemptDigest: sha256Hex(input.attemptId),
    headSha: input.headSha,
    baseSha: input.baseSha,
  };
  const name = sha256Hex(input.checkoutName);
  const path = join(root, `${name}.json`);
  const producerDirectory = join(root, `${name}.producer`);
  const executionPath = join(producerDirectory, "execution.json");
  const startedAt = Date.now();
  const secrets = environmentSecrets(input.environment);
  const record: Record<string, unknown> = {
    schemaVersion: 1,
    ...identity,
    startedAt,
    updatedAt: startedAt,
    stage: "materialization",
    outcome: "running",
  };
  const serialize = (): string => {
    const bytes = JSON.stringify(record);
    if (Buffer.byteLength(bytes) > REVIEW_DIAGNOSTIC_MAX_BYTES)
      throw new TypeError("Review diagnostic exceeds its byte budget");
    return bytes;
  };
  // A pending marker makes cleanup require a recoverable host checkpoint. Commit
  // directly through the exclusive host descriptor before installing that marker:
  // interrupted admission leaves only a count-prunable host, never a protected
  // orphan temporary. No reader consumes the host until the marker exists.
  const initialBytes = serialize();
  const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, initialBytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(root);
  const persist = (): void => {
    atomicWrite(path, serialize(), REVIEW_DIAGNOSTIC_MAX_BYTES);
  };
  mkdirSync(producerDirectory, { mode: 0o700 });
  ownedDirectory(producerDirectory);
  syncDirectory(root);
  const executionFd = openSync(
    executionPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fsyncSync(executionFd);
  } finally {
    closeSync(executionFd);
  }
  syncDirectory(producerDirectory);
  return {
    path,
    executionPath,
    stage(stage: ReviewDiagnosticStage): void {
      record.stage = stage;
      record.updatedAt = Date.now();
      persist();
    },
    captureResult(stdout: string): void {
      captureAnalysis(record, stdout, input.headSha, input.baseSha, secrets);
      persist();
    },
    rejectTerminalResult(
      reason: "byte_budget" | "utf8" | "framing",
      observedBytes: number,
      declaredBytes: number | null,
    ): void {
      record.resultRejected = true;
      record.resultRejection = reason;
      record.observedResultBytesLowerBound = observedBytes;
      record.declaredResultBytes = declaredBytes;
      persist();
    },
    finish(outcome: ReviewDiagnosticOutcome, error?: unknown): void {
      readHostRecord(path);
      ownedDirectory(producerDirectory);
      record.outcome = outcome;
      record.updatedAt = Date.now();
      record.durationMs = Math.max(0, Date.now() - startedAt);
      if (error !== undefined) {
        const message = error instanceof Error ? error.message : String(error);
        record.rejection = {
          kind: error instanceof TypeError ? "validation" : "execution",
          messageDigest: sha256Hex(message),
          messageBytes: Buffer.byteLength(message),
        };
        // Citation failures already contain only fixed predicates, ranges and digests.
        const prefix = "Finding evidence does not match the admitted immutable source: ";
        if (message.startsWith(prefix)) {
          try {
            const value = JSON.parse(message.slice(prefix.length));
            const allowed = [
              "findingIndex",
              "predicate",
              "revision",
              "startLine",
              "endLine",
              "pathDigest",
              "quoteDigest",
              "quoteBytes",
              "sourceDigest",
              "sourceBytes",
            ];
            if (
              Object.keys(value).every((key) => allowed.includes(key)) &&
              Object.values(value).every(
                (entry) => typeof entry === "number" || (typeof entry === "string" && /^[a-z0-9_]{1,64}$/.test(entry)),
              )
            )
              record.citationRejection = value;
          } catch {
            /* Never retain untrusted error prose. */
          }
        }
      }
      ownedFile(executionPath, REVIEW_EXECUTION_DIAGNOSTIC_MAX_BYTES);
      const executionBytes = readFileSync(executionPath, "utf8");
      if (executionBytes.length) {
        try {
          record.execution = parseReviewExecutionDiagnostics(JSON.parse(executionBytes));
        } catch {
          record.executionRejected = true;
        }
      }
      persist();
      removeProducer(executionPath);
    },
  };
}
