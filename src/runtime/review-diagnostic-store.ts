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
function redactAnalysis(analysis: NativeReviewAnalysis, secrets: readonly string[]): NativeReviewAnalysis {
  return {
    ...analysis,
    summary: redactText(analysis.summary, secrets),
    findings: analysis.findings.map((finding) => ({
      ...finding,
      title: redactText(finding.title, secrets),
      explanation: redactText(finding.explanation, secrets),
      action: redactText(finding.action, secrets),
      evidence: {
        ...finding.evidence,
        path: redactText(finding.evidence.path, secrets),
        quote: redactText(finding.evidence.quote, secrets),
      },
    })),
    verification: analysis.verification.map((value) => redactText(value, secrets)),
    limitations: analysis.limitations.map((value) => redactText(value, secrets)),
    axes: Object.fromEntries(
      Object.entries(analysis.axes).map(([axis, value]) => [
        axis,
        { ...value, coverage: redactText(value.coverage, secrets) },
      ]),
    ) as NativeReviewAnalysis["axes"],
  };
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
  if (
    record.schemaVersion !== 1 ||
    ![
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
    ].includes(String(record.outcome))
  )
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
        record.analysis = redactAnalysis(
          parseNativeReviewAnalysis(JSON.stringify(record.analysis), record.headSha, record.baseSha),
          environmentSecrets(process.env),
        );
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
