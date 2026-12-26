/**
 * Trusted, read-only change inventory for review attribution.
 *
 * Binds every lookup to the admitted repository identity, head, base and verified
 * merge-base. Only immutable Git objects are read through host-owned argv: no
 * working-tree access, lazy fetch, external diff, textconv or hooks.
 */

export interface ReviewAttributionAnchor {
  readonly revision: "head" | "mergeBase";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

export interface ReviewAttribution {
  readonly trigger: string;
  readonly before: string;
  readonly after: string;
  readonly causalPath: string;
  readonly anchors: readonly ReviewAttributionAnchor[];
}

export interface ReviewAttributionEvidence {
  readonly revision: "head" | "base";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

/** Mirrors schemaVersion 2 `finding.evidence` + `finding.attribution`. */
export interface AttributionWitness {
  readonly evidence: ReviewAttributionEvidence;
  readonly attribution: ReviewAttribution;
}

export interface AttributionContext {
  readonly cwd: string;
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly signal: AbortSignal;
}

export interface AttributionBudgetOptions {
  /** Maximum read-only Git invocations; default 32; zero permits no lookup. */
  readonly maxGitCommands?: number;
  /** Maximum bytes accepted from any Git output; default 1 MiB. */
  readonly maxOutputBytes?: number;
  /** Maximum elapsed milliseconds for the whole inventory/classification; default 2_000. */
  readonly maxElapsedMs?: number;
}

export interface ChangeBudgetState {
  readonly maxGitCommands: number;
  readonly usedGitCommands: number;
  readonly remainingGitCommands: number;
  readonly maxOutputBytes: number;
  readonly maxElapsedMs: number;
  readonly remainingElapsedMs: number;
}

export type ChangedFileStatus = "added" | "deleted" | "modified" | "renamed" | "copied" | "type_changed";

export interface ChangedFileEntry {
  readonly status: ChangedFileStatus;
  readonly path: string;
  readonly oldPath?: string;
  readonly similarity?: number;
}

export interface ChangedLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface ChangedFileRanges {
  readonly head: readonly ChangedLineRange[];
  readonly mergeBase: readonly ChangedLineRange[];
}

export interface ChangedLineContent {
  readonly lineNumber: number;
  readonly text: string;
}

/** One zero-context diff hunk with the exact lines removed and added on each side. */
export interface ChangedHunk {
  readonly oldPath?: string;
  readonly newPath?: string;
  readonly oldStartLine: number;
  readonly oldLineCount: number;
  readonly newStartLine: number;
  readonly newLineCount: number;
  readonly removedLines: readonly ChangedLineContent[];
  readonly addedLines: readonly ChangedLineContent[];
}

export type InventoryRevision = "head" | "base" | "mergeBase";

export interface ChangeInventory {
  readonly repositoryId: string;
  readonly cwd: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly changedFiles: readonly ChangedFileEntry[];
  readonly readFile: (revision: InventoryRevision, path: string) => Promise<string | null>;
  readonly readRange: (
    revision: InventoryRevision,
    path: string,
    startLine: number,
    endLine: number,
  ) => Promise<string | null>;
  /** Whether any file deleted by the pull request contains the exact line sequence at merge base. */
  readonly deletedFileContainsSequence: (lines: readonly string[]) => Promise<boolean>;
  readonly changedRanges: (path: string) => ChangedFileRanges;
  readonly changedHunks: (path: string) => readonly ChangedHunk[];
  /**
   * Loads zero-context hunks and ranges only for candidate paths (any revision path).
   * Must resolve before changedRanges/changedHunks; results are cached.
   */
  readonly loadCandidatePaths: (paths: readonly string[]) => Promise<void>;
  /** Zero-context hunks between the admitted base and head for loaded candidate paths. */
  readonly baseToHeadHunks: (path?: string) => Promise<readonly ChangedHunk[]>;
  readonly renameFrom: (headPath: string) => string | undefined;
  readonly renameTo: (mergeBasePath: string) => string | undefined;
  readonly baseRenameFrom: (basePath: string) => string | undefined;
  readonly baseRenameTo: (mergeBasePath: string) => string | undefined;
  /** Resolves equivalent paths across PR and target-base renames; always defined. */
  readonly basePathFor: (path: string) => string;
  readonly headPathFor: (path: string) => string;
  readonly mergeBasePathFor: (path: string) => string;
  readonly statusOf: (path: string) => ChangedFileStatus | undefined;
  readonly budgetState: () => ChangeBudgetState;
}

export type ChangeInventoryErrorCode =
  | "cancelled"
  | "budget_exhausted"
  | "output_budget_exceeded"
  | "snapshot_unavailable"
  | "invalid_context"
  | "invalid_snapshot"
  | "ambiguous_merge_base";

/** A whole-snapshot failure; candidate classification maps it to `attribution_unproven`. */
export class ChangeInventoryError extends Error {
  readonly code: ChangeInventoryErrorCode;
  constructor(code: ChangeInventoryErrorCode, message: string) {
    super(message);
    this.name = "ChangeInventoryError";
    this.code = code;
  }
}

class GitCommandError extends Error {
  readonly exitCode: number;
  readonly stderr: string;
  constructor(exitCode: number, stderr: string) {
    super("Immutable Git command failed");
    this.name = "GitCommandError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

const DEFAULT_MAX_GIT_COMMANDS = 32;
const DEFAULT_MAX_OUTPUT_BYTES = 1_048_576;
const DEFAULT_MAX_ELAPSED_MS = 2_000;
const SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/** Production review budget sized for schema-wide candidate paths; defaults stay minimal for tests. */
export const REVIEW_ATTRIBUTION_BUDGET: AttributionBudgetOptions = Object.freeze({
  maxGitCommands: 2048,
  maxOutputBytes: 32 * 1024 * 1024,
  maxElapsedMs: 30_000,
});

type NormalizedBudget = Required<AttributionBudgetOptions>;

function normalizeBudget(options: AttributionBudgetOptions | undefined): NormalizedBudget {
  const maxGitCommands = options?.maxGitCommands ?? DEFAULT_MAX_GIT_COMMANDS;
  const maxOutputBytes = options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxElapsedMs = options?.maxElapsedMs ?? DEFAULT_MAX_ELAPSED_MS;
  if (!Number.isSafeInteger(maxGitCommands) || maxGitCommands < 0)
    throw new ChangeInventoryError("invalid_context", "Invalid Git command budget");
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1)
    throw new ChangeInventoryError("invalid_context", "Invalid Git output budget");
  if (!Number.isFinite(maxElapsedMs) || maxElapsedMs <= 0)
    throw new ChangeInventoryError("invalid_context", "Invalid elapsed budget");
  return { maxGitCommands, maxOutputBytes, maxElapsedMs };
}

function validateContext(context: AttributionContext): void {
  if (typeof context !== "object" || context === null)
    throw new ChangeInventoryError("invalid_context", "Missing attribution context");
  if (typeof context.cwd !== "string" || !context.cwd.trim())
    throw new ChangeInventoryError("invalid_context", "Missing attribution worktree");
  if (typeof context.repositoryId !== "string" || !context.repositoryId.trim())
    throw new ChangeInventoryError("invalid_context", "Missing repository identity");
  for (const sha of [context.headSha, context.baseSha, context.mergeBaseSha]) {
    if (typeof sha !== "string" || !SHA_PATTERN.test(sha))
      throw new ChangeInventoryError("invalid_context", "Invalid pinned commit identity");
  }
  if (context.headSha.length !== context.baseSha.length || context.headSha.length !== context.mergeBaseSha.length)
    throw new ChangeInventoryError("invalid_context", "Mixed Git object formats are forbidden");
  if (typeof context.signal !== "object" || context.signal === null || typeof context.signal.aborted !== "boolean")
    throw new ChangeInventoryError("invalid_context", "Missing attribution cancellation signal");
}

function gitEnvironment(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: "/dev/null",
    LANG: "C",
    LC_ALL: "C",
    PAGER: "cat",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
}

function decodeUtf8(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onOverflow: () => void,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        onOverflow();
        throw new ChangeInventoryError("output_budget_exceeded", "Git output exceeded byte budget");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      await reader.cancel();
    } catch {}
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

class GitSession {
  private commands = 0;
  private readonly startedAt = performance.now();

  constructor(
    private readonly cwd: string,
    private readonly signal: AbortSignal,
    private readonly options: NormalizedBudget,
  ) {}

  budgetState(): ChangeBudgetState {
    const elapsed = performance.now() - this.startedAt;
    return {
      maxGitCommands: this.options.maxGitCommands,
      usedGitCommands: this.commands,
      remainingGitCommands: Math.max(0, this.options.maxGitCommands - this.commands),
      maxOutputBytes: this.options.maxOutputBytes,
      maxElapsedMs: this.options.maxElapsedMs,
      remainingElapsedMs: Math.max(0, Math.ceil(this.options.maxElapsedMs - elapsed)),
    };
  }

  private ensureUsable(): void {
    if (this.signal.aborted) throw new ChangeInventoryError("cancelled", "Attribution lookup was cancelled");
    if (performance.now() - this.startedAt > this.options.maxElapsedMs)
      throw new ChangeInventoryError("budget_exhausted", "Attribution elapsed budget exhausted");
    if (this.commands >= this.options.maxGitCommands)
      throw new ChangeInventoryError("budget_exhausted", "Attribution Git command budget exhausted");
  }

  async run(args: readonly string[]): Promise<string> {
    this.ensureUsable();
    this.commands += 1;
    const remainingMs = this.options.maxElapsedMs - (performance.now() - this.startedAt);
    if (remainingMs <= 0) throw new ChangeInventoryError("budget_exhausted", "Attribution elapsed budget exhausted");
    const child = Bun.spawn(
      [
        "git",
        "--no-replace-objects",
        "-C",
        this.cwd,
        "-c",
        "protocol.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        ...args,
      ],
      {
        cwd: this.cwd,
        env: gitEnvironment(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let stopped = false;
    const kill = () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGKILL");
    };
    let timedOut = false;
    const onAbort = () => kill();
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, remainingMs);
    this.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const results = await Promise.allSettled([
        readStream(child.stdout, this.options.maxOutputBytes, kill),
        readStream(child.stderr, this.options.maxOutputBytes, kill),
        child.exited,
      ]);
      if (this.signal.aborted) throw new ChangeInventoryError("cancelled", "Attribution lookup was cancelled");
      if (timedOut) throw new ChangeInventoryError("budget_exhausted", "Attribution elapsed budget exhausted");
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected !== undefined) throw rejected.reason;
      const [stdoutResult, stderrResult, exitResult] = results;
      if (
        stdoutResult === undefined ||
        stdoutResult.status !== "fulfilled" ||
        stderrResult === undefined ||
        stderrResult.status !== "fulfilled" ||
        exitResult === undefined ||
        exitResult.status !== "fulfilled"
      )
        throw new ChangeInventoryError("snapshot_unavailable", "Immutable Git command did not complete");
      if (exitResult.value !== 0) throw new GitCommandError(exitResult.value, decodeUtf8(stderrResult.value));
      return decodeUtf8(stdoutResult.value);
    } catch (error) {
      kill();
      await child.exited.catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Stream a Git blob and report whether it contains the exact consecutive line
   * sequence, stopping the process as soon as a match is found. Memory is bounded
   * to the longest expected line instead of buffering the whole Git output.
   */
  async runLineSequenceMatch(args: readonly string[], expectedLines: readonly string[]): Promise<boolean> {
    if (expectedLines.length === 0) return false;
    this.ensureUsable();
    this.commands += 1;
    const remainingMs = this.options.maxElapsedMs - (performance.now() - this.startedAt);
    if (remainingMs <= 0) throw new ChangeInventoryError("budget_exhausted", "Attribution elapsed budget exhausted");
    const child = Bun.spawn(
      [
        "git",
        "--no-replace-objects",
        "-C",
        this.cwd,
        "-c",
        "protocol.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        ...args,
      ],
      {
        cwd: this.cwd,
        env: gitEnvironment(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let stopped = false;
    let matched = false;
    const kill = () => {
      if (stopped) return;
      stopped = true;
      child.kill("SIGKILL");
    };
    let timedOut = false;
    const onAbort = () => kill();
    const timer = setTimeout(() => {
      if (matched) return;
      timedOut = true;
      kill();
    }, remainingMs);
    this.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const stdoutPromise = this.streamSequenceMatch(child.stdout, expectedLines, () => {
        matched = true;
        clearTimeout(timer);
        kill();
      }).catch((error: unknown) => {
        kill();
        throw error;
      });
      const stderrPromise = readStream(child.stderr, this.options.maxOutputBytes, kill);
      const results = await Promise.allSettled([stdoutPromise, stderrPromise, child.exited]);
      if (this.signal.aborted) throw new ChangeInventoryError("cancelled", "Attribution lookup was cancelled");
      if (timedOut) throw new ChangeInventoryError("budget_exhausted", "Attribution elapsed budget exhausted");
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected !== undefined) throw rejected.reason;
      const [stdoutResult, stderrResult, exitResult] = results;
      if (
        stdoutResult === undefined ||
        stdoutResult.status !== "fulfilled" ||
        stderrResult === undefined ||
        stderrResult.status !== "fulfilled" ||
        exitResult === undefined ||
        exitResult.status !== "fulfilled"
      )
        throw new ChangeInventoryError("snapshot_unavailable", "Immutable Git command did not complete");
      if (!matched && exitResult.value !== 0)
        throw new GitCommandError(exitResult.value, decodeUtf8(stderrResult.value));
      return matched;
    } catch (error) {
      kill();
      await child.exited.catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  private async streamSequenceMatch(
    stream: ReadableStream<Uint8Array>,
    expectedLines: readonly string[],
    onMatch: () => void,
  ): Promise<boolean> {
    const length = expectedLines.length;
    const failure = new Array<number>(length).fill(0);
    for (let index = 1, matchedPrefix = 0; index < length; index += 1) {
      const line = expectedLines[index]!;
      while (matchedPrefix > 0 && line !== expectedLines[matchedPrefix]) {
        matchedPrefix = failure[matchedPrefix - 1]!;
      }
      if (line === expectedLines[matchedPrefix]) matchedPrefix += 1;
      failure[index] = matchedPrefix;
    }
    let maxLineLength = 0;
    for (const line of expectedLines) if (line.length > maxLineLength) maxLineLength = line.length;

    let buffer = "";
    let overlong = false;
    let matchedPrefix = 0;
    const feedLine = (line: string | null): boolean => {
      while (matchedPrefix > 0 && expectedLines[matchedPrefix] !== line) {
        matchedPrefix = failure[matchedPrefix - 1]!;
      }
      if (expectedLines[matchedPrefix] === line) matchedPrefix += 1;
      if (matchedPrefix === length) {
        onMatch();
        return true;
      }
      return false;
    };
    const consumeText = (text: string): boolean => {
      let cursor = 0;
      while (cursor <= text.length) {
        const newline = text.indexOf("\n", cursor);
        const end = newline === -1 ? text.length : newline;
        if (!overlong && end > cursor) {
          const pendingLength = end - cursor;
          if (pendingLength > maxLineLength - buffer.length) {
            overlong = true;
            buffer = "";
          } else {
            buffer += text.slice(cursor, end);
          }
        }
        if (newline === -1) return false;
        const line = overlong ? null : buffer;
        buffer = "";
        overlong = false;
        cursor = newline + 1;
        if (feedLine(line)) return true;
      }
      return false;
    };

    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined) continue;
        const text = decoder.decode(value, { stream: true });
        if (text.length > 0 && consumeText(text)) return true;
      }
      const tail = decoder.decode();
      if (tail.length > 0 && consumeText(tail)) return true;
      if (overlong) {
        if (feedLine(null)) return true;
      } else if (buffer.length > 0) {
        if (feedLine(buffer)) return true;
      }
      return false;
    } finally {
      try {
        await reader.cancel();
      } catch {}
      reader.releaseLock();
    }
  }
}

async function verifyPinnedCommit(session: GitSession, sha: string): Promise<string> {
  const resolved = (await session.run(["rev-parse", "--verify", "--end-of-options", `${sha}^{commit}`]))
    .trim()
    .toLowerCase();
  if (resolved !== sha.toLowerCase())
    throw new ChangeInventoryError("invalid_snapshot", "Pinned commit did not resolve exactly");
  return resolved;
}

function statusForCode(code: string): ChangedFileStatus {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "T":
      return "type_changed";
    default:
      return "modified";
  }
}

function parseNameStatus(output: string): ChangedFileEntry[] {
  const tokens = output.split("\0");
  const entries: ChangedFileEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    index += 1;
    if (token === undefined || !token) continue;
    const code = token[0];
    if (code === undefined) continue;
    if (code === "R" || code === "C") {
      const oldPath = tokens[index];
      const newPath = tokens[index + 1];
      index += 2;
      if (oldPath === undefined || newPath === undefined || !oldPath || !newPath)
        throw new ChangeInventoryError("invalid_snapshot", "Rename entry is incomplete");
      const similarity = Number(token.slice(1));
      entries.push({
        status: code === "R" ? "renamed" : "copied",
        path: newPath,
        oldPath,
        ...(Number.isFinite(similarity) ? { similarity } : {}),
      });
    } else {
      const path = tokens[index];
      index += 1;
      if (path === undefined || !path)
        throw new ChangeInventoryError("invalid_snapshot", "Changed file entry is incomplete");
      entries.push({ status: statusForCode(code), path });
    }
  }
  return entries;
}

function unquotePath(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function headerPath(raw: string): string | undefined {
  const value = raw.trim();
  if (value === "/dev/null") return undefined;
  const path = unquotePath(value);
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

interface ParsedDiffRanges {
  readonly head: Map<string, ChangedLineRange[]>;
  readonly mergeBase: Map<string, ChangedLineRange[]>;
  readonly hunks: readonly ChangedHunk[];
}

interface PendingHunk {
  readonly oldPath?: string;
  readonly newPath?: string;
  readonly oldStartLine: number;
  readonly oldLineCount: number;
  readonly newStartLine: number;
  readonly newLineCount: number;
  oldRemaining: number;
  newRemaining: number;
  oldCursor: number;
  newCursor: number;
  readonly removedLines: ChangedLineContent[];
  readonly addedLines: ChangedLineContent[];
}

function addRange(target: Map<string, ChangedLineRange[]>, path: string, range: ChangedLineRange): void {
  const existing = target.get(path);
  if (existing === undefined) target.set(path, [range]);
  else existing.push(range);
}

function parseUnifiedRanges(output: string): ParsedDiffRanges {
  const head = new Map<string, ChangedLineRange[]>();
  const mergeBase = new Map<string, ChangedLineRange[]>();
  const hunks: ChangedHunk[] = [];
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let pending: PendingHunk | undefined;
  const flush = (): void => {
    if (pending === undefined) return;
    hunks.push({
      ...(pending.oldPath === undefined ? {} : { oldPath: pending.oldPath }),
      ...(pending.newPath === undefined ? {} : { newPath: pending.newPath }),
      oldStartLine: pending.oldStartLine,
      oldLineCount: pending.oldLineCount,
      newStartLine: pending.newStartLine,
      newLineCount: pending.newLineCount,
      removedLines: pending.removedLines,
      addedLines: pending.addedLines,
    });
    pending = undefined;
  };
  for (const line of output.split("\n")) {
    if (pending !== undefined) {
      let consumed = true;
      if (line.startsWith("\\")) {
        continue;
      } else if (line.startsWith("-")) {
        pending.removedLines.push({ lineNumber: pending.oldCursor, text: line.slice(1) });
        pending.oldCursor += 1;
        pending.oldRemaining -= 1;
      } else if (line.startsWith("+")) {
        pending.addedLines.push({ lineNumber: pending.newCursor, text: line.slice(1) });
        pending.newCursor += 1;
        pending.newRemaining -= 1;
      } else if (line.startsWith(" ")) {
        pending.oldCursor += 1;
        pending.newCursor += 1;
        pending.oldRemaining -= 1;
        pending.newRemaining -= 1;
      } else {
        consumed = false;
      }
      if (consumed) {
        if (pending.oldRemaining <= 0 && pending.newRemaining <= 0) flush();
        continue;
      }
      flush();
    }
    if (line.startsWith("diff --git ")) {
      oldPath = undefined;
      newPath = undefined;
      continue;
    }
    if (line.startsWith("rename from ")) {
      oldPath = unquotePath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      newPath = unquotePath(line.slice("rename to ".length));
      continue;
    }
    if (line.startsWith("--- ")) {
      const parsed = headerPath(line.slice("--- ".length));
      if (parsed !== undefined) oldPath = parsed;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const parsed = headerPath(line.slice("+++ ".length));
      if (parsed !== undefined) newPath = parsed;
      continue;
    }
    if (!line.startsWith("@@ ")) continue;
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match === null) continue;
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    if (oldPath !== undefined && oldCount > 0)
      addRange(mergeBase, oldPath, { startLine: oldStart, endLine: oldStart + oldCount - 1 });
    if (newPath !== undefined && newCount > 0)
      addRange(head, newPath, { startLine: newStart, endLine: newStart + newCount - 1 });
    if (oldCount === 0 && newCount === 0) continue;
    pending = {
      ...(oldPath === undefined ? {} : { oldPath }),
      ...(newPath === undefined ? {} : { newPath }),
      oldStartLine: oldStart,
      oldLineCount: oldCount,
      newStartLine: newStart,
      newLineCount: newCount,
      oldRemaining: oldCount,
      newRemaining: newCount,
      oldCursor: oldStart,
      newCursor: newStart,
      removedLines: [],
      addedLines: [],
    };
    if (pending.oldRemaining <= 0 && pending.newRemaining <= 0) flush();
  }
  flush();
  return { head, mergeBase, hunks };
}

function isMissingPathError(stderr: string): boolean {
  return /path '.*' (?:does not exist in|exists on disk, but not in)/.test(stderr);
}

function literalPathspec(path: string): string {
  return `:(literal)${path}`;
}

function nameStatusArgs(left: string, right: string): string[] {
  return ["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", "--no-color", left, right];
}

function escapeExtendedRegex(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function exactLinePattern(line: string): string {
  return `^${escapeExtendedRegex(line)}$`;
}

function scopedDiffArgs(left: string, right: string, paths: readonly string[]): string[] {
  return [
    "diff",
    "--unified=0",
    "--find-renames",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    left,
    right,
    "--",
    ...paths.map(literalPathspec),
  ];
}

class ChangeInventorySnapshot implements ChangeInventory {
  readonly repositoryId: string;
  readonly cwd: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly changedFiles: readonly ChangedFileEntry[];
  private readonly session: GitSession;
  private readonly fileCache = new Map<string, string | null>();
  private readonly hunksByPath = new Map<string, ChangedHunk[]>();
  private readonly statusByPath = new Map<string, ChangedFileStatus>();
  private readonly renames = new Map<string, string>();
  private readonly reverseRenames = new Map<string, string>();
  private readonly headToBaseRenames = new Map<string, string>();
  private readonly baseToHeadRenames = new Map<string, string>();
  private readonly mergeBaseToBaseRenames = new Map<string, string>();
  private readonly baseToMergeBaseRenames = new Map<string, string>();
  private readonly headRanges = new Map<string, ChangedLineRange[]>();
  private readonly mergeBaseRanges = new Map<string, ChangedLineRange[]>();
  private readonly mergeBaseHunks: ChangedHunk[] = [];
  private readonly baseHunks: ChangedHunk[] = [];
  private readonly loadedMergeBasePaths = new Set<string>();
  private readonly loadedBasePaths = new Set<string>();
  private readonly deletedSequenceMatches = new Map<string, boolean>();

  constructor(
    session: GitSession,
    binding: {
      readonly repositoryId: string;
      readonly cwd: string;
      readonly headSha: string;
      readonly baseSha: string;
      readonly mergeBaseSha: string;
      readonly changedFiles: readonly ChangedFileEntry[];
      readonly baseChangedFiles: readonly ChangedFileEntry[];
      readonly targetBaseChangedFiles: readonly ChangedFileEntry[];
    },
  ) {
    this.session = session;
    this.repositoryId = binding.repositoryId;
    this.cwd = binding.cwd;
    this.headSha = binding.headSha;
    this.baseSha = binding.baseSha;
    this.mergeBaseSha = binding.mergeBaseSha;
    this.changedFiles = binding.changedFiles;
    for (const file of binding.changedFiles) {
      this.statusByPath.set(file.path, file.status);
      if (file.status === "renamed" && file.oldPath !== undefined) {
        this.renames.set(file.path, file.oldPath);
        this.reverseRenames.set(file.oldPath, file.path);
      }
    }
    for (const file of binding.baseChangedFiles) {
      if (file.status !== "renamed" || file.oldPath === undefined) continue;
      this.headToBaseRenames.set(file.path, file.oldPath);
      this.baseToHeadRenames.set(file.oldPath, file.path);
    }
    for (const file of binding.targetBaseChangedFiles) {
      if (file.status !== "renamed" || file.oldPath === undefined) continue;
      this.mergeBaseToBaseRenames.set(file.oldPath, file.path);
      this.baseToMergeBaseRenames.set(file.path, file.oldPath);
    }
  }

  private revisionSha(revision: InventoryRevision): string {
    if (revision === "head") return this.headSha;
    if (revision === "base") return this.baseSha;
    return this.mergeBaseSha;
  }

  async readFile(revision: InventoryRevision, path: string): Promise<string | null> {
    const sha = this.revisionSha(revision);
    const key = `${sha}:${path}`;
    if (this.fileCache.has(key)) return this.fileCache.get(key) ?? null;
    let content: string | null;
    try {
      content = await this.session.run(["cat-file", "-p", `${sha}:${path}`]);
    } catch (error) {
      if (error instanceof GitCommandError && isMissingPathError(error.stderr)) content = null;
      else throw error;
    }
    this.fileCache.set(key, content);
    return content;
  }

  async readRange(
    revision: InventoryRevision,
    path: string,
    startLine: number,
    endLine: number,
  ): Promise<string | null> {
    const file = await this.readFile(revision, path);
    if (file === null) return null;
    const lines = file.split("\n");
    if (startLine < 1 || endLine < startLine || endLine > lines.length) return null;
    return lines.slice(startLine - 1, endLine).join("\n");
  }

  private async runDeletedGrep(args: readonly string[]): Promise<string | null> {
    try {
      return await this.session.run(["-c", "color.ui=false", ...args]);
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode === 1) return null;
      if (error instanceof ChangeInventoryError) throw error;
      throw new ChangeInventoryError("snapshot_unavailable", "Pinned deleted-file lookup could not be verified");
    }
  }

  async deletedFileContainsSequence(lines: readonly string[]): Promise<boolean> {
    if (lines.length === 0) return false;
    const deletedPaths = this.changedFiles.filter((file) => file.status === "deleted").map((file) => file.path);
    if (deletedPaths.length === 0) return false;
    const cacheKey = JSON.stringify(lines);
    const cached = this.deletedSequenceMatches.get(cacheKey);
    if (cached !== undefined) return cached;
    const pathspecs = deletedPaths.map(literalPathspec);
    if (lines.length === 1) {
      const matched = await this.runDeletedGrep([
        "grep",
        "-E",
        "-q",
        "-e",
        exactLinePattern(lines[0]!),
        this.mergeBaseSha,
        "--",
        ...pathspecs,
      ]);
      const present = matched !== null;
      this.deletedSequenceMatches.set(cacheKey, present);
      return present;
    }

    const args = ["grep", "--all-match", "-l", "-z", "-F"];
    for (const line of new Set(lines)) args.push("-e", line);
    args.push(this.mergeBaseSha, "--", ...pathspecs);
    const output = await this.runDeletedGrep(args);
    let present = false;
    if (output !== null && output.length > 0) {
      const prefix = `${this.mergeBaseSha}:`;
      for (const entry of output.split("\0")) {
        if (!entry) continue;
        if (!entry.startsWith(prefix)) {
          throw new ChangeInventoryError("snapshot_unavailable", "Pinned deleted-file lookup returned invalid output");
        }
        const path = entry.slice(prefix.length);
        if (!path) {
          throw new ChangeInventoryError("snapshot_unavailable", "Pinned deleted-file lookup returned invalid output");
        }
        if (await this.deletedBlobContainsSequence(path, lines)) {
          present = true;
          break;
        }
      }
    }
    this.deletedSequenceMatches.set(cacheKey, present);
    return present;
  }

  private async deletedBlobContainsSequence(path: string, lines: readonly string[]): Promise<boolean> {
    try {
      return await this.session.runLineSequenceMatch(["cat-file", "-p", `${this.mergeBaseSha}:${path}`], lines);
    } catch (error) {
      if (error instanceof ChangeInventoryError) throw error;
      throw new ChangeInventoryError("snapshot_unavailable", "Pinned deleted-file lookup could not be verified");
    }
  }

  changedRanges(path: string): ChangedFileRanges {
    return {
      head: this.headRanges.get(path) ?? [],
      mergeBase: this.mergeBaseRanges.get(path) ?? [],
    };
  }

  changedHunks(path: string): readonly ChangedHunk[] {
    return this.hunksByPath.get(path) ?? [];
  }

  async loadCandidatePaths(paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      if (!path) continue;
      const { mergeBasePath, headPath, basePath } = this.resolvePaths(path);
      await this.loadMergeBaseDiff(mergeBasePath, headPath);
      if (!this.sameBase()) await this.loadBaseDiff(basePath, headPath);
    }
  }

  async baseToHeadHunks(path?: string): Promise<readonly ChangedHunk[]> {
    if (path === undefined) return this.sameBase() ? this.mergeBaseHunks : this.baseHunks;
    if (!path) return [];
    const { mergeBasePath, headPath, basePath } = this.resolvePaths(path);
    await this.loadMergeBaseDiff(mergeBasePath, headPath);
    if (this.sameBase()) return this.filterPairHunks(this.mergeBaseHunks, mergeBasePath, headPath);
    await this.loadBaseDiff(basePath, headPath);
    return this.filterPairHunks(this.baseHunks, basePath, headPath);
  }

  private sameBase(): boolean {
    return this.baseSha.toLowerCase() === this.mergeBaseSha.toLowerCase();
  }

  private filterPairHunks(hunks: readonly ChangedHunk[], oldPath: string, newPath: string): readonly ChangedHunk[] {
    return hunks.filter(
      (hunk) =>
        (hunk.newPath === newPath && (hunk.oldPath === oldPath || hunk.oldPath === undefined)) ||
        (hunk.oldPath === oldPath && (hunk.newPath === newPath || hunk.newPath === undefined)),
    );
  }

  private async runScopedDiff(left: string, right: string, paths: readonly string[]): Promise<string> {
    try {
      return await this.session.run(scopedDiffArgs(left, right, paths));
    } catch (error) {
      if (error instanceof ChangeInventoryError) throw error;
      throw new ChangeInventoryError("snapshot_unavailable", "Pinned candidate diff could not be verified");
    }
  }

  private async loadMergeBaseDiff(mergeBasePath: string, headPath: string): Promise<void> {
    const key = `${mergeBasePath}\0${headPath}`;
    if (this.loadedMergeBasePaths.has(key)) return;
    const paths = mergeBasePath === headPath ? [mergeBasePath] : [mergeBasePath, headPath];
    const parsed = parseUnifiedRanges(await this.runScopedDiff(this.mergeBaseSha, this.headSha, paths));
    for (const [path, ranges] of parsed.head) {
      const existing = this.headRanges.get(path);
      if (existing === undefined) this.headRanges.set(path, [...ranges]);
      else existing.push(...ranges);
    }
    for (const [path, ranges] of parsed.mergeBase) {
      const existing = this.mergeBaseRanges.get(path);
      if (existing === undefined) this.mergeBaseRanges.set(path, [...ranges]);
      else existing.push(...ranges);
    }
    for (const hunk of parsed.hunks) {
      this.mergeBaseHunks.push(hunk);
      this.indexHunk(hunk);
    }
    this.loadedMergeBasePaths.add(key);
  }

  private async loadBaseDiff(basePath: string, headPath: string): Promise<void> {
    const key = `${basePath}\0${headPath}`;
    if (this.loadedBasePaths.has(key)) return;
    const paths = basePath === headPath ? [basePath] : [basePath, headPath];
    const parsed = parseUnifiedRanges(await this.runScopedDiff(this.baseSha, this.headSha, paths));
    this.baseHunks.push(...parsed.hunks);
    this.loadedBasePaths.add(key);
  }

  private indexHunk(hunk: ChangedHunk): void {
    if (hunk.oldPath !== undefined) {
      const existing = this.hunksByPath.get(hunk.oldPath);
      if (existing === undefined) this.hunksByPath.set(hunk.oldPath, [hunk]);
      else existing.push(hunk);
    }
    if (hunk.newPath !== undefined && hunk.newPath !== hunk.oldPath) {
      const existing = this.hunksByPath.get(hunk.newPath);
      if (existing === undefined) this.hunksByPath.set(hunk.newPath, [hunk]);
      else existing.push(hunk);
    }
  }

  private resolvePaths(path: string): { mergeBasePath: string; headPath: string; basePath: string } {
    let mergeBasePath = path;
    let headPath = path;
    if (this.renames.has(path)) {
      mergeBasePath = this.renames.get(path) ?? path;
      headPath = path;
    } else if (this.reverseRenames.has(path)) {
      mergeBasePath = path;
      headPath = this.reverseRenames.get(path) ?? path;
    } else if (this.baseToMergeBaseRenames.has(path)) {
      const mapped = this.baseToMergeBaseRenames.get(path) ?? path;
      mergeBasePath = mapped;
      headPath = this.reverseRenames.get(mapped) ?? mapped;
    } else if (this.baseToHeadRenames.has(path)) {
      headPath = this.baseToHeadRenames.get(path) ?? path;
      mergeBasePath = this.renames.get(headPath) ?? path;
    } else {
      mergeBasePath = path;
      headPath = this.reverseRenames.get(path) ?? path;
    }
    const basePath =
      this.mergeBaseToBaseRenames.get(mergeBasePath) ?? this.headToBaseRenames.get(headPath) ?? mergeBasePath;
    return { mergeBasePath, headPath, basePath };
  }

  renameFrom(headPath: string): string | undefined {
    return this.renames.get(headPath);
  }

  renameTo(mergeBasePath: string): string | undefined {
    return this.reverseRenames.get(mergeBasePath);
  }

  baseRenameFrom(basePath: string): string | undefined {
    return this.baseToMergeBaseRenames.get(basePath);
  }

  baseRenameTo(mergeBasePath: string): string | undefined {
    return this.mergeBaseToBaseRenames.get(mergeBasePath);
  }

  basePathFor(path: string): string {
    return this.resolvePaths(path).basePath;
  }

  headPathFor(path: string): string {
    return this.resolvePaths(path).headPath;
  }

  mergeBasePathFor(path: string): string {
    return this.resolvePaths(path).mergeBasePath;
  }

  statusOf(path: string): ChangedFileStatus | undefined {
    return this.statusByPath.get(path);
  }

  budgetState(): ChangeBudgetState {
    return this.session.budgetState();
  }
}

export async function createChangeInventory(
  context: AttributionContext,
  options: { readonly budget?: AttributionBudgetOptions; readonly includeChanges?: boolean } = {},
): Promise<ChangeInventory> {
  validateContext(context);
  const budget = normalizeBudget(options.budget);
  const session = new GitSession(context.cwd, context.signal, budget);
  try {
    const headSha = await verifyPinnedCommit(session, context.headSha);
    const baseSha = await verifyPinnedCommit(session, context.baseSha);
    const mergeBaseSha = await verifyPinnedCommit(session, context.mergeBaseSha);
    const computedMergeBases = (await session.run(["merge-base", "--all", "--", baseSha, headSha]))
      .split("\n")
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line.length > 0);
    if (!computedMergeBases.includes(mergeBaseSha))
      throw new ChangeInventoryError("invalid_snapshot", "Pinned merge base does not match the admitted commits");
    if (computedMergeBases.length > 1 && options.includeChanges !== false)
      throw new ChangeInventoryError(
        "ambiguous_merge_base",
        "Multiple merge bases make the change inventory ambiguous",
      );
    if (options.includeChanges === false) {
      return new ChangeInventorySnapshot(session, {
        repositoryId: context.repositoryId,
        cwd: context.cwd,
        headSha,
        baseSha,
        mergeBaseSha,
        changedFiles: [],
        baseChangedFiles: [],
        targetBaseChangedFiles: [],
      });
    }
    const changedFiles = parseNameStatus(await session.run(nameStatusArgs(mergeBaseSha, headSha)));
    const sameBase = baseSha.toLowerCase() === mergeBaseSha.toLowerCase();
    const baseChangedFiles = sameBase
      ? changedFiles
      : parseNameStatus(await session.run(nameStatusArgs(baseSha, headSha)));
    const targetBaseChangedFiles = sameBase
      ? []
      : parseNameStatus(await session.run(nameStatusArgs(mergeBaseSha, baseSha)));
    return new ChangeInventorySnapshot(session, {
      repositoryId: context.repositoryId,
      cwd: context.cwd,
      headSha,
      baseSha,
      mergeBaseSha,
      changedFiles,
      baseChangedFiles,
      targetBaseChangedFiles,
    });
  } catch (error) {
    if (error instanceof ChangeInventoryError) throw error;
    throw new ChangeInventoryError("snapshot_unavailable", "Pinned source snapshot could not be verified");
  }
}
