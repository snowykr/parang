/**
 * Non-publishing review-policy comparison runner for #442 / #272.
 *
 * The runner materializes a deterministic execution plan over already isolated
 * Git fixtures and two separate policy checkouts (baseline and candidate). Each
 * run executes in a fresh worker process that loads that checkout's real
 * `runGjcReviewSession`, parser, citation validator and renderer. Execution
 * stops at local rendering: this module has no GitHub client, publication
 * writer or remote-review code path.
 *
 * Model settings are explicit: `agentDir`, `preset`, limits and cancellation
 * are required inputs, never inherited from production defaults. A one-run
 * pilot is available through `runReviewEvaluationPilot`. RunRecords returned
 * here have the exact shape consumed by `scoring.ts`; baseline v1 scoring is
 * owned by that module, not by this runner.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUN_UNTRUSTED_CWD_ARGS } from "../../src/runtime/bun-untrusted-cwd.js";
import type { GjcReviewFailureKind } from "../../src/runtime/gjc-review-session.js";
import { bunCommandRunner } from "../../src/runtime/production-command.js";
import { unknownEvaluationDiagnostics, type EvaluationRunDiagnostics } from "./diagnostics.js";
import type { MaterializedFixture } from "./fixtures.js";
import type { RunRecord, RunStatus } from "./scoring.js";
import {
  EVALUATION_SESSION_MARKER_NAME,
  EVALUATION_UNDRAINED_ERROR_CODE,
  EVALUATION_UNKNOWN_USAGE,
  REVIEW_EVAL_WORKER_PROTOCOL,
  isUndrainedEvaluationError,
  type EvaluationEnvironment,
  type EvaluationModelInput,
  type EvaluationPolicyMode,
  type EvaluationPolicyTarget,
  type EvaluationPreflightRequest,
  type EvaluationPreflightResponse,
  type EvaluationReviewRequest,
  type EvaluationReviewWorkerResponse,
  type EvaluationUsage,
  type EvaluationWorkerRequest,
  type EvaluationWorkerResponse,
  parseEvaluationWorkerResponse,
  redactEvaluationError,
  sanitizeEvaluationEnvironment,
} from "./worker.js";

export const REVIEW_EVAL_RESULT_SCHEMA_VERSION = 1 as const;

export class EvaluationConfigurationError extends Error {
  override readonly name: string = "EvaluationConfigurationError";
}

export class EvaluationCredentialError extends EvaluationConfigurationError {
  override readonly name = "EvaluationCredentialError";
}

class EvaluationStoppedError extends Error {
  override readonly name = "EvaluationStoppedError";

  constructor(readonly reason: "aborted" | "deadline") {
    super(reason === "aborted" ? "Evaluation was cancelled" : "Evaluation deadline was reached");
  }
}

class EvaluationWorkerTransportError extends Error {
  override readonly name = "EvaluationWorkerTransportError";

  constructor(
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
  }
}

export interface EvaluationPolicyCheckout {
  /** Policy identifier recorded in RunRecord.policySha (for example a commit SHA or explicit label). */
  readonly policySha: string;
  /** Absolute checkout of the Parang version whose review policy is evaluated. */
  readonly checkout: string;
  /** Optional expected HEAD commit for binding the checkout revision. */
  readonly expectedHeadSha?: string;
}

export interface EvaluationFixtureTarget {
  readonly fixture: MaterializedFixture;
  /** Explicit repository identity added for attribution/change inventory. */
  readonly repositoryId: string;
  /** Optional confirmation of the fixture merge base; conflicts are rejected. */
  readonly mergeBaseSha?: string;
}

export interface EvaluationLimits {
  /** Hard per-run worker timeout in milliseconds. */
  readonly runTimeoutMs: number;
  /** Optional absolute external deadline (Unix milliseconds). */
  readonly deadlineAt?: number;
  /** Maximum concurrent workers; defaults to 1. */
  readonly maxConcurrency?: number;
}

export interface EvaluationWorkerTransportContext {
  readonly evaluationRoot: string;
  readonly temporaryRoot: string;
  readonly environment: EvaluationEnvironment;
  readonly timeoutMs: number;
  readonly deadlineAt?: number;
  readonly signal?: AbortSignal;
}

export type EvaluationWorkerTransport = (
  request: EvaluationWorkerRequest,
  context: EvaluationWorkerTransportContext,
) => Promise<EvaluationWorkerResponse>;

export interface EvaluationRunOptions {
  /** Explicit private evaluation root, separate from fixture Git checkouts and policy checkouts. */
  readonly evaluationRoot: string;
  /** Explicit evaluation provider state directory; ambient PARANG_GJC_AGENT_DIR is never used. */
  readonly agentDir: string;
  /** Explicit GJC model profile for the evaluation session. */
  readonly preset: string;
  readonly baseline: EvaluationPolicyCheckout;
  readonly candidate: EvaluationPolicyCheckout;
  readonly fixtures: readonly EvaluationFixtureTarget[];
  /** Repetitions over the paired fixtures; defaults to 3. */
  readonly repeats?: number;
  readonly limits: EvaluationLimits;
  readonly environment?: EvaluationEnvironment;
  readonly requiresCredential?: boolean;
  readonly signal?: AbortSignal;
  readonly workerPath?: string;
  readonly transport?: EvaluationWorkerTransport;
  readonly now?: () => number;
}

export interface EvaluationPilotOptions {
  readonly evaluationRoot: string;
  readonly agentDir: string;
  readonly preset: string;
  readonly policy: EvaluationPolicyCheckout;
  readonly fixture: EvaluationFixtureTarget;
  readonly limits: EvaluationLimits;
  readonly environment?: EvaluationEnvironment;
  readonly requiresCredential?: boolean;
  readonly signal?: AbortSignal;
  readonly workerPath?: string;
  readonly transport?: EvaluationWorkerTransport;
  readonly now?: () => number;
}

export interface EvaluationRunResult {
  readonly policySha: string;
  /** Actual checkout HEAD revision when the policy checkout was a readable Git checkout. */
  readonly policyHeadSha?: string;
  readonly fixtureId: string;
  readonly repeat: number;
  readonly repositoryId: string;
  readonly mergeBaseSha: string;
  readonly status: RunStatus;
  readonly errorCode?: string;
  readonly failureKind?: GjcReviewFailureKind;
  readonly analysis: unknown | null;
  readonly renderedReview: string | null;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly usage: EvaluationUsage;
  readonly durationMs: number;
  /** Bounded fixed-schema execution diagnostics projection for this run. */
  readonly diagnostics?: EvaluationRunDiagnostics;
}

export interface EvaluationPolicyResult {
  readonly policySha: string;
  readonly checkout: string;
  readonly headSha?: string;
  /** Git tree digest of the actual checkout; never the runtime policy binding digest. */
  readonly policyDigest?: string;
  /** Runtime policy binding digest reported by the actual checkout worker response. */
  readonly runtimeDigest?: string;
  /** Fixed build-time review policy mode reported by a mode-capable checkout. */
  readonly policyMode?: EvaluationPolicyMode;
}

export interface EvaluationComparisonResult {
  readonly schemaVersion: typeof REVIEW_EVAL_RESULT_SCHEMA_VERSION;
  readonly pilot: false;
  readonly baseline: EvaluationPolicyResult;
  readonly candidate: EvaluationPolicyResult;
  readonly repeats: number;
  /** Scoring-compatible RunRecord entries, in deterministic plan order. */
  readonly records: readonly RunRecord[];
  readonly runs: readonly EvaluationRunResult[];
  readonly aborted: boolean;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface EvaluationPilotResult {
  readonly schemaVersion: typeof REVIEW_EVAL_RESULT_SCHEMA_VERSION;
  readonly pilot: true;
  readonly policySha: string;
  readonly policyHeadSha?: string;
  readonly policyDigest?: string;
  readonly runtimeDigest?: string;
  readonly policyMode?: EvaluationPolicyMode;
  readonly fixtureId: string;
  readonly repositoryId: string;
  readonly mergeBaseSha: string;
  readonly record: RunRecord;
  readonly run: EvaluationRunResult;
  readonly aborted: boolean;
}

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const confirmedWorkerTimeouts = new WeakSet<object>();

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name !== "CommandExecutionError" && error.name !== "DrainedReviewBudgetError") return false;
  const kind = (error as { readonly kind?: unknown }).kind;
  return kind === "timeout" || /timed out/i.test(error.message);
}

function isConfirmedWorkerTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && confirmedWorkerTimeouts.has(error);
}

function sessionSpawnMarkerState(repositoryPath: string): "absent" | "present" | "unsafe" {
  const markerPath = join(dirname(repositoryPath), EVALUATION_SESSION_MARKER_NAME);
  let metadata: Stats;
  try {
    metadata = lstatSync(markerPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as { readonly code?: unknown }).code === "ENOENT")
      return "absent";
    return "unsafe";
  }
  const uid = process.getuid?.();
  if (
    metadata.isFile() &&
    !metadata.isSymbolicLink() &&
    metadata.nlink === 1 &&
    (uid === undefined || metadata.uid === uid) &&
    (metadata.mode & 0o077) === 0
  )
    return "present";
  return "unsafe";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireExplicitText(value: unknown, label: string, maximum = 1_028): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum)
    throw new EvaluationConfigurationError(`${label} must be an explicit non-empty string`);
  return value;
}

function requireIdentifier(value: unknown, label: string): string {
  const text = requireExplicitText(value, label, 128);
  if (!SAFE_ID_PATTERN.test(text))
    throw new EvaluationConfigurationError(`${label} must be a safe opaque identifier`);
  return text;
}

function requireCommitSha(value: unknown, label: string): string {
  const text = requireExplicitText(value, label, 64);
  if (!SHA_PATTERN.test(text))
    throw new EvaluationConfigurationError(`${label} must be a full lowercase Git commit SHA`);
  return text;
}

function containsPath(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!suffix.startsWith("..") && suffix !== ".." && !isAbsolute(suffix));
}

function pathsOverlap(left: string, right: string): boolean {
  return containsPath(left, right) || containsPath(right, left);
}

async function requireRealDirectory(
  input: unknown,
  label: string,
): Promise<{ readonly path: string; readonly real: string }> {
  const path = requireExplicitText(input, label, 4_096);
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new EvaluationConfigurationError(`${label} must be an absolute normalized path`);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch {
    throw new EvaluationConfigurationError(`${label} does not exist`);
  }
  if (metadata.isSymbolicLink() || !metadata.isDirectory())
    throw new EvaluationConfigurationError(`${label} must be a real directory, not a symlink`);
  const real = await realpath(path);
  const realMetadata = await lstat(real);
  if (realMetadata.isSymbolicLink() || !realMetadata.isDirectory())
    throw new EvaluationConfigurationError(`${label} must resolve to a real directory`);
  return { path, real };
}

async function requirePrivateEvaluationRoot(input: unknown): Promise<{ readonly path: string; readonly real: string }> {
  const directory = await requireRealDirectory(input, "evaluationRoot");
  const metadata = await lstat(directory.real);
  const uid = process.getuid?.();
  if ((metadata.mode & 0o077) !== 0 || (uid !== undefined && metadata.uid !== uid))
    throw new EvaluationConfigurationError("evaluationRoot must be a private UID-owned directory");
  return directory;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG_COUNT",
  ])
    delete env[name];
  return env;
}

function gitOutput(checkout: string, args: readonly string[]): string {
  const result = spawnSync("git", args, {
    cwd: checkout,
    env: gitEnvironment(),
    encoding: "utf8",
  });
  if (result.error || result.status !== 0)
    throw new EvaluationConfigurationError("Policy checkout is not a readable Git checkout");
  return result.stdout.trim();
}

function gitHead(checkout: string): string {
  return gitOutput(checkout, ["rev-parse", "HEAD"]).toLowerCase();
}

function gitStatus(checkout: string): string {
  return gitOutput(checkout, ["status", "--porcelain=v1", "--untracked-files=all"]);
}

interface PolicyRuntimeIdentity {
  runtimeDigest?: string;
  policyMode?: EvaluationPolicyMode;
}

interface PreparedPolicy {
  readonly policySha: string;
  readonly checkout: string;
  readonly realCheckout: string;
  readonly executionCheckout: string;
  readonly headSha?: string;
  readonly policyDigest?: string;
  readonly identity: PolicyRuntimeIdentity;
  readonly cleanup?: () => void;
  readonly preserve?: () => void;
}

interface PreparedFixtureTarget {
  readonly fixtureId: string;
  readonly repositoryId: string;
  readonly mergeBaseSha: string;
  readonly modelInput: EvaluationModelInput;
  readonly tokens: readonly string[];
  readonly cleanup?: () => void;
}

interface PreparedEvaluation {
  readonly evaluationRoot: string;
  readonly temporaryRoot: string;
  readonly agentDir: string;
  readonly preset: string;
  readonly policies: readonly PreparedPolicy[];
  readonly fixtures: readonly PreparedFixtureTarget[];
  readonly environment: EvaluationEnvironment;
  readonly requiresCredential: boolean;
  readonly deadlineAt?: number;
  readonly runTimeoutMs: number;
  readonly maxConcurrency: number;
  readonly cleanup: () => void;
}

interface PrepareEvaluationInput {
  readonly evaluationRoot: string;
  readonly agentDir: string;
  readonly preset: string;
  readonly policies: readonly EvaluationPolicyCheckout[];
  readonly fixtures: readonly EvaluationFixtureTarget[];
  readonly limits: EvaluationLimits;
  readonly environment?: EvaluationEnvironment;
  readonly requiresCredential?: boolean;
}

function validateLimits(limits: EvaluationLimits | undefined): {
  readonly runTimeoutMs: number;
  readonly deadlineAt?: number;
  readonly maxConcurrency: number;
} {
  if (limits === undefined || !isRecord(limits))
    throw new EvaluationConfigurationError("Evaluation limits must be explicit");
  if (!Number.isSafeInteger(limits.runTimeoutMs) || limits.runTimeoutMs < 1)
    throw new EvaluationConfigurationError("limits.runTimeoutMs must be a positive safe integer");
  if (
    limits.deadlineAt !== undefined &&
    (typeof limits.deadlineAt !== "number" || !Number.isFinite(limits.deadlineAt))
  )
    throw new EvaluationConfigurationError("limits.deadlineAt must be a finite Unix millisecond timestamp");
  const maxConcurrency = limits.maxConcurrency ?? 1;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)
    throw new EvaluationConfigurationError("limits.maxConcurrency must be a positive safe integer");
  return {
    runTimeoutMs: limits.runTimeoutMs,
    maxConcurrency,
    ...(limits.deadlineAt === undefined ? {} : { deadlineAt: limits.deadlineAt }),
  };
}

function assertContainedDependencySymlink(
  sourceRoot: string,
  destinationRoot: string,
  sourcePath: string,
  destinationPath: string,
): void {
  if (!lstatSync(sourcePath).isSymbolicLink()) return;
  const target = readlinkSync(sourcePath);
  if (isAbsolute(target))
    throw new EvaluationConfigurationError(
      `Pinned policy checkout dependency symlink points outside the dependency tree: ${sourcePath}`,
    );
  const sourceTarget = resolve(dirname(sourcePath), target);
  const destinationTarget = resolve(dirname(destinationPath), target);
  if (!containsPath(sourceRoot, sourceTarget) || !containsPath(destinationRoot, destinationTarget))
    throw new EvaluationConfigurationError(
      `Pinned policy checkout dependency symlink points outside the dependency tree: ${sourcePath}`,
    );
}

async function createPinnedPolicyCheckout(
  source: string,
  headSha: string,
  label: string,
): Promise<{ readonly path: string; readonly cleanup: () => void }> {
  let directory: string | undefined;
  for (const parent of [dirname(source), tmpdir()]) {
    try {
      directory = mkdtempSync(join(parent, "parang-eval-policy-"));
      break;
    } catch {
      // Try the next private temp parent.
    }
  }
  if (directory === undefined)
    throw new EvaluationConfigurationError(`Unable to allocate a private pinned checkout for ${label} policy`);
  const pinnedDirectory = directory;
  const cleanup = (): void => {
    rmSync(pinnedDirectory, { recursive: true, force: true });
  };
  try {
    const cloned = spawnSync(
      "git",
      ["clone", "--no-hardlinks", "--no-checkout", "--quiet", source, pinnedDirectory],
      { cwd: dirname(pinnedDirectory), env: gitEnvironment(), encoding: "utf8" },
    );
    if (cloned.error || cloned.status !== 0)
      throw new EvaluationConfigurationError(
        `Unable to pin ${label} policy checkout at ${headSha}: ${cloned.error?.message ?? cloned.stderr.trim()}`,
      );
    gitOutput(pinnedDirectory, ["checkout", "--detach", "--quiet", headSha]);
    if (gitHead(pinnedDirectory) !== headSha)
      throw new EvaluationConfigurationError(`${label} pinned policy checkout HEAD does not match verified revision`);
    if (gitStatus(pinnedDirectory).length > 0)
      throw new EvaluationConfigurationError(`${label} pinned policy checkout worktree is dirty`);
    const dependencyDirectory = join(source, "node_modules");
    const dependencyMetadata = await lstat(dependencyDirectory).catch(() => undefined);
    if (dependencyMetadata !== undefined) {
      if (dependencyMetadata.isSymbolicLink() || !dependencyMetadata.isDirectory())
        throw new EvaluationConfigurationError(`${label} policy checkout node_modules must be a real directory`);
      // `.gitignore` excludes real `node_modules/` directories, not symlinks; copy a real ignored tree.
      const pinnedDependencies = join(pinnedDirectory, "node_modules");
      cpSync(dependencyDirectory, pinnedDependencies, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (sourcePath, destinationPath) => {
          assertContainedDependencySymlink(
            dependencyDirectory,
            pinnedDependencies,
            sourcePath,
            destinationPath,
          );
          return true;
        },
      });
      if (gitStatus(pinnedDirectory).length > 0)
        throw new EvaluationConfigurationError(`${label} pinned policy checkout worktree is dirty`);
    }
    return { path: pinnedDirectory, cleanup };
  } catch (error) {
    cleanup();
    if (error instanceof EvaluationConfigurationError) throw error;
    throw new EvaluationConfigurationError(
      `Unable to pin ${label} policy checkout at ${headSha}: ${redactEvaluationError(error)}`,
    );
  }
}

async function preparePolicy(policy: EvaluationPolicyCheckout, label: string): Promise<PreparedPolicy> {
  if (!isRecord(policy)) throw new EvaluationConfigurationError(`${label} policy checkout must be an object`);
  const policySha = requireIdentifier(policy.policySha, `${label}.policySha`);
  const checkout = await requireRealDirectory(policy.checkout, `${label}.checkout`);
  const expected =
    policy.expectedHeadSha === undefined
      ? undefined
      : requireCommitSha(policy.expectedHeadSha, `${label}.expectedHeadSha`);
  const gitMetadata = await lstat(join(checkout.real, ".git")).catch(() => undefined);
  let headSha: string | undefined;
  let policyDigest: string | undefined;
  if (gitMetadata !== undefined || expected !== undefined || SHA_PATTERN.test(policySha)) {
    headSha = gitHead(checkout.real);
    policyDigest = gitOutput(checkout.real, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    if (expected !== undefined && headSha !== expected)
      throw new EvaluationConfigurationError(`${label} checkout HEAD does not match expectedHeadSha`);
    if (SHA_PATTERN.test(policySha) && headSha !== policySha)
      throw new EvaluationConfigurationError(`${label} checkout HEAD does not match policySha`);
    if (gitStatus(checkout.real).length > 0)
      throw new EvaluationConfigurationError(
        `${label} checkout worktree is dirty; commit or remove uncommitted changes before evaluation`,
      );
  }
  const pinned = headSha === undefined ? undefined : await createPinnedPolicyCheckout(checkout.real, headSha, label);
  let preserved = false;
  return {
    policySha,
    checkout: checkout.path,
    realCheckout: checkout.real,
    executionCheckout: pinned?.path ?? checkout.path,
    ...(headSha === undefined ? {} : { headSha }),
    ...(policyDigest === undefined ? {} : { policyDigest }),
    identity: {},
    ...(pinned === undefined
      ? {}
      : {
          cleanup: () => {
            if (!preserved) pinned.cleanup();
          },
          preserve: () => {
            preserved = true;
          },
        }),
  };
}

function fixtureSensitiveTokens(fixture: MaterializedFixture): readonly string[] {
  const tokens = [fixture.variant, fixture.pairId];
  for (const label of [...fixture.labels.expectedFindings, ...fixture.labels.forbiddenFindings])
    tokens.push(label.labelId, label.rootCauseId);
  const notes = fixture.labels.notes.trim();
  if (notes.length > 0) tokens.push(notes);
  return tokens.filter((token) => token.length > 0);
}

function containsFixtureToken(value: string, tokens: readonly string[]): boolean {
  const lower = value.toLowerCase();
  return tokens.some((token) => lower.includes(token.toLowerCase()));
}

function opaqueFixtureIdentifier(
  kind: "fixtureId" | "repositoryId",
  seed: string,
  tokens: readonly string[],
): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const digest = createHash("sha256")
      .update(`${kind}\u0000${seed}\u0000${attempt}`)
      .digest("hex")
      .slice(0, 24);
    const value = `${kind === "fixtureId" ? "fx" : "repo"}_${digest}`;
    if (!containsFixtureToken(value, tokens)) return value;
  }
  throw new EvaluationConfigurationError("Unable to derive an opaque evaluation identifier");
}

function isPinnedGitRepository(source: string): boolean {
  try {
    const metadata = lstatSync(join(source, ".git"));
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch {
    return false;
  }
}

function populateFixtureCheckout(
  source: string,
  headSha: string,
  directory: string,
  pinnedGitRepository: boolean,
): void {
  if (pinnedGitRepository) {
    // Clone the committed tree so modified, untracked and ignored source
    // files can never enter a run input.
    const cloned = spawnSync(
      "git",
      ["clone", "--no-hardlinks", "--no-checkout", "--quiet", source, directory],
      { cwd: dirname(directory), env: gitEnvironment(), encoding: "utf8" },
    );
    if (cloned.error || cloned.status !== 0)
      throw new Error(
        `Unable to clone pinned fixture repository: ${cloned.error?.message ?? cloned.stderr.trim()}`,
      );
    gitOutput(directory, ["checkout", "--detach", "--quiet", headSha]);
    if (gitHead(directory) !== headSha)
      throw new Error("Pinned fixture checkout HEAD does not match the requested commit");
    if (gitStatus(directory).length > 0) throw new Error("Pinned fixture checkout worktree is dirty");
    return;
  }
  for (const entry of readdirSync(source))
    cpSync(join(source, entry), join(directory, entry), { recursive: true });
}

function createIsolatedFixtureRepository(
  source: string,
  headSha: string,
  tokens: readonly string[],
  prefix: "fixture-",
): { readonly path: string; readonly cleanup: () => void } {
  const parent = [dirname(source), tmpdir()].find((candidate) => !containsFixtureToken(candidate, tokens));
  if (parent === undefined)
    throw new EvaluationConfigurationError("Unable to isolate a fixture repository path");
  const pinnedGitRepository = isPinnedGitRepository(source);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const directory = mkdtempSync(join(parent, prefix));
    if (containsFixtureToken(directory, tokens)) {
      rmSync(directory, { recursive: true, force: true });
      continue;
    }
    try {
      populateFixtureCheckout(source, headSha, directory, pinnedGitRepository);
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw new EvaluationConfigurationError(
        `Unable to isolate fixture repository: ${redactEvaluationError(error)}`,
      );
    }
    return { path: directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  }
  throw new EvaluationConfigurationError("Unable to isolate a fixture repository path");
}

async function prepareFixtureTarget(
  target: EvaluationFixtureTarget,
  evaluationRoot: string,
  agentDir: string,
  policies: readonly PreparedPolicy[],
): Promise<PreparedFixtureTarget> {
  if (!isRecord(target) || !isRecord(target.fixture))
    throw new EvaluationConfigurationError("Evaluation fixture target must contain a materialized fixture");
  const fixture = target.fixture;
  const fixtureId = requireIdentifier(fixture.fixtureId, "fixture.fixtureId");
  const providedRepositoryId = requireIdentifier(target.repositoryId, `fixture ${fixtureId}.repositoryId`);
  if (!isRecord(fixture.modelInput))
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} has no modelInput`);
  if (!isRecord(fixture.labels))
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} is not a materialized evaluation fixture`);
  const repository = await requireRealDirectory(fixture.repoPath, `fixture ${fixtureId}.repoPath`);
  const baseSha = requireCommitSha(fixture.baseSha, `fixture ${fixtureId}.baseSha`);
  const headSha = requireCommitSha(fixture.headSha, `fixture ${fixtureId}.headSha`);
  const mergeBaseSha = requireCommitSha(fixture.mergeBaseSha, `fixture ${fixtureId}.mergeBaseSha`);
  if (fixture.modelInput.fixtureId !== fixtureId)
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} modelInput.fixtureId disagrees with fixture`);
  if (fixture.modelInput.repositoryPath !== fixture.repoPath)
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} modelInput.repositoryPath disagrees with repoPath`);
  if (fixture.modelInput.baseSha !== baseSha || fixture.modelInput.headSha !== headSha)
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} modelInput commits disagree with the fixture`);
  if (typeof fixture.modelInput.title !== "string" || typeof fixture.modelInput.body !== "string")
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} modelInput prose must be text`);
  const tokens = fixtureSensitiveTokens(fixture);
  if (containsFixtureToken(`${fixture.modelInput.title}\n${fixture.modelInput.body}`, tokens))
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} modelInput exposes evaluator-only tokens`);
  const modelFixtureId = containsFixtureToken(fixtureId, tokens)
    ? opaqueFixtureIdentifier("fixtureId", `${fixtureId}\u0000${fixture.pairId}`, tokens)
    : fixtureId;
  const repositoryId = containsFixtureToken(providedRepositoryId, tokens)
    ? opaqueFixtureIdentifier("repositoryId", modelFixtureId, tokens)
    : providedRepositoryId;
  if (target.mergeBaseSha !== undefined) {
    const explicit = requireCommitSha(target.mergeBaseSha, `fixture ${fixtureId}.mergeBaseSha`);
    if (explicit !== mergeBaseSha)
      throw new EvaluationConfigurationError(`Fixture ${fixtureId} mergeBaseSha conflicts with its materialized base`);
  }
  if (
    pathsOverlap(evaluationRoot, repository.real) ||
    pathsOverlap(agentDir, repository.real) ||
    policies.some((policy) => pathsOverlap(policy.realCheckout, repository.real))
  )
    throw new EvaluationConfigurationError(
      `Fixture ${fixtureId} Git checkout must stay separate from evaluationRoot, agentDir and policy checkouts`,
    );
  let repositoryPath = fixture.repoPath;
  let cleanup: (() => void) | undefined;
  if (containsFixtureToken(fixture.repoPath, tokens) || containsFixtureToken(repository.real, tokens)) {
    const isolated = createIsolatedFixtureRepository(repository.real, headSha, tokens, "fixture-");
    if (
      pathsOverlap(evaluationRoot, isolated.path) ||
      pathsOverlap(agentDir, isolated.path) ||
      policies.some((policy) => pathsOverlap(policy.realCheckout, isolated.path))
    ) {
      isolated.cleanup();
      throw new EvaluationConfigurationError(
        `Fixture ${fixtureId} Git checkout must stay separate from evaluationRoot, agentDir and policy checkouts`,
      );
    }
    repositoryPath = isolated.path;
    cleanup = isolated.cleanup;
  }
  const modelInput: EvaluationModelInput = {
    fixtureId: modelFixtureId,
    repositoryId,
    repositoryPath,
    title: fixture.modelInput.title,
    body: fixture.modelInput.body,
    baseSha,
    headSha,
    mergeBaseSha,
  };
  if (containsFixtureToken(JSON.stringify(modelInput), tokens)) {
    cleanup?.();
    throw new EvaluationConfigurationError(`Fixture ${fixtureId} modelInput exposes evaluator-only tokens`);
  }
  return {
    fixtureId,
    repositoryId,
    mergeBaseSha,
    modelInput,
    tokens,
    ...(cleanup === undefined ? {} : { cleanup }),
  };
}

function createRunFixture(
  fixture: PreparedFixtureTarget,
  evaluationRoot: string,
  agentDir: string,
  policies: readonly PreparedPolicy[],
): {
  readonly modelInput: EvaluationModelInput;
  readonly cleanup: () => void;
} {
  const tokens = fixture.tokens;
  const source = realpathSync(fixture.modelInput.repositoryPath);
  const protectedPaths = [
    realpathSync(evaluationRoot),
    realpathSync(agentDir),
    ...policies.map((policy) => policy.realCheckout),
  ];
  const parents = Array.from(new Set([dirname(source), realpathSync(tmpdir())])).filter(
    (candidate) => !containsFixtureToken(candidate, tokens),
  );
  if (parents.length === 0) throw new EvaluationConfigurationError("Unable to isolate a fixture repository path");
  const pinnedGitRepository = isPinnedGitRepository(source);
  let workspace: string | undefined;
  let workspaceMetadata: Stats | undefined;
  for (const parent of parents) {
    if (workspace !== undefined) break;
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const directory = mkdtempSync(join(parent, "parang-eval-run-"));
      try {
        chmodSync(directory, 0o700);
        const canonical = realpathSync(directory);
        const metadata = lstatSync(canonical);
        const uid = process.getuid?.();
        if (
          containsFixtureToken(canonical, tokens) ||
          !metadata.isDirectory() ||
          metadata.isSymbolicLink() ||
          (metadata.mode & 0o077) !== 0 ||
          (uid !== undefined && metadata.uid !== uid) ||
          protectedPaths.some((path) => pathsOverlap(canonical, path)) ||
          pathsOverlap(canonical, source)
        ) {
          rmSync(directory, { recursive: true, force: true });
          continue;
        }
        workspace = canonical;
        workspaceMetadata = metadata;
        break;
      } catch (error) {
        rmSync(directory, { recursive: true, force: true });
        throw error;
      }
    }
  }
  if (workspace === undefined || workspaceMetadata === undefined)
    throw new EvaluationConfigurationError("Unable to allocate a private evaluation workspace");
  const workspaceDirectory = workspace;
  const identity = { dev: workspaceMetadata.dev, ino: workspaceMetadata.ino };
  const cleanup = (): void => {
    let metadata: Stats;
    try {
      metadata = lstatSync(workspaceDirectory);
    } catch (error) {
      if (error instanceof Error && "code" in error && (error as { readonly code?: unknown }).code === "ENOENT")
        return;
      throw error;
    }
    if (metadata.isSymbolicLink()) {
      unlinkSync(workspaceDirectory);
      return;
    }
    const uid = process.getuid?.();
    if (
      !metadata.isDirectory() ||
      metadata.dev !== identity.dev ||
      metadata.ino !== identity.ino ||
      (uid !== undefined && metadata.uid !== uid) ||
      (metadata.mode & 0o077) !== 0 ||
      realpathSync(workspaceDirectory) !== workspaceDirectory
    )
      throw new EvaluationConfigurationError("Evaluation run workspace changed before cleanup");
    rmSync(workspaceDirectory, { recursive: true, force: true });
  };
  const checkoutName = ["checkout", "worktree", "repository"].find(
    (name) => !containsFixtureToken(join(workspaceDirectory, name), tokens),
  );
  if (checkoutName === undefined) {
    cleanup();
    throw new EvaluationConfigurationError("Unable to isolate a fixture repository path");
  }
  const checkoutPath = join(workspaceDirectory, checkoutName);
  try {
    mkdirSync(checkoutPath, { mode: 0o700 });
    populateFixtureCheckout(source, fixture.modelInput.headSha, checkoutPath, pinnedGitRepository);
  } catch (error) {
    cleanup();
    throw new EvaluationConfigurationError(
      `Unable to isolate fixture repository: ${redactEvaluationError(error)}`,
    );
  }
  return {
    modelInput: { ...fixture.modelInput, repositoryPath: checkoutPath },
    cleanup,
  };
}

async function prepareEvaluation(input: PrepareEvaluationInput): Promise<PreparedEvaluation> {
  const preset = requireExplicitText(input.preset, "preset", 256);
  const agentDir = await requireRealDirectory(input.agentDir, "agentDir");
  const evaluationRoot = await requirePrivateEvaluationRoot(input.evaluationRoot);
  const limits = validateLimits(input.limits);
  if (pathsOverlap(evaluationRoot.real, agentDir.real))
    throw new EvaluationConfigurationError("agentDir must stay separate from evaluationRoot");
  if (!Array.isArray(input.policies) || input.policies.length === 0)
    throw new EvaluationConfigurationError("At least one policy checkout is required");
  const policies: PreparedPolicy[] = [];
  const fixtureCleanups: Array<() => void> = [];
  const policyCleanups: Array<() => void> = [];
  try {
    for (const [index, policy] of input.policies.entries()) {
      const prepared = await preparePolicy(policy, index === 0 ? "baseline" : "candidate");
      if (prepared.cleanup !== undefined) policyCleanups.push(prepared.cleanup);
      policies.push(prepared);
    }
    if (policies.length > 1 && pathsOverlap(policies[0]!.realCheckout, policies[1]!.realCheckout))
      throw new EvaluationConfigurationError("Baseline and candidate checkouts must be separate directories");
    if (policies.length > 1 && policies[0]!.policySha === policies[1]!.policySha)
      throw new EvaluationConfigurationError("Baseline and candidate policySha values must be distinct");
    if (
      policies.length > 1 &&
      policies[0]!.headSha !== undefined &&
      policies[1]!.headSha !== undefined &&
      policies[0]!.headSha === policies[1]!.headSha
    )
      throw new EvaluationConfigurationError(
        "Baseline and candidate policy checkouts must resolve to distinct Git revisions",
      );
    if (
      policies.length > 1 &&
      policies[0]!.policyDigest !== undefined &&
      policies[1]!.policyDigest !== undefined &&
      policies[0]!.policyDigest === policies[1]!.policyDigest
    )
      throw new EvaluationConfigurationError(
        "Baseline and candidate policy checkouts must resolve to distinct Git trees",
      );
    for (let index = 0; index < policies.length; index += 1) {
      const policy = policies[index]!;
      if (pathsOverlap(evaluationRoot.real, policy.realCheckout) || pathsOverlap(agentDir.real, policy.realCheckout))
        throw new EvaluationConfigurationError(
          "Policy checkouts must stay separate from evaluationRoot and agentDir",
        );
    }
    const temporaryPath = join(evaluationRoot.path, "tmp");
    try {
      await mkdir(temporaryPath, { recursive: true, mode: 0o700 });
    } catch {
      throw new EvaluationConfigurationError("Unable to create the private temporaryRoot under evaluationRoot");
    }
    const temporaryMetadata = await lstat(temporaryPath).catch(() => undefined);
    if (
      temporaryMetadata === undefined ||
      temporaryMetadata.isSymbolicLink() ||
      !temporaryMetadata.isDirectory()
    )
      throw new EvaluationConfigurationError("temporaryRoot must be a real directory under evaluationRoot");
    const temporaryRoot = await realpath(temporaryPath);
    if (!containsPath(evaluationRoot.real, temporaryRoot) || temporaryRoot === evaluationRoot.real)
      throw new EvaluationConfigurationError("temporaryRoot must stay inside evaluationRoot");
    const temporaryUid = process.getuid?.();
    if ((temporaryMetadata.mode & 0o077) !== 0 || (temporaryUid !== undefined && temporaryMetadata.uid !== temporaryUid))
      throw new EvaluationConfigurationError("temporaryRoot must be a private UID-owned directory");

    if (!Array.isArray(input.fixtures) || input.fixtures.length === 0)
      throw new EvaluationConfigurationError("At least one materialized fixture is required");
    const fixtures: PreparedFixtureTarget[] = [];
    const fixtureIds = new Set<string>();
    for (const target of input.fixtures) {
      const prepared = await prepareFixtureTarget(target, evaluationRoot.real, agentDir.real, policies);
      if (fixtureIds.has(prepared.fixtureId)) {
        prepared.cleanup?.();
        throw new EvaluationConfigurationError(`Duplicate fixture id: ${prepared.fixtureId}`);
      }
      fixtureIds.add(prepared.fixtureId);
      if (prepared.cleanup !== undefined) fixtureCleanups.push(prepared.cleanup);
      fixtures.push(prepared);
    }
    return {
      evaluationRoot: evaluationRoot.path,
      temporaryRoot: temporaryPath,
      agentDir: agentDir.path,
      preset,
      policies,
      fixtures,
      environment: sanitizeEvaluationEnvironment(input.environment),
      requiresCredential: input.requiresCredential !== false,
      ...(limits.deadlineAt === undefined ? {} : { deadlineAt: limits.deadlineAt }),
      runTimeoutMs: limits.runTimeoutMs,
      maxConcurrency: limits.maxConcurrency,
      cleanup: () => {
        for (const cleanup of fixtureCleanups) cleanup();
        for (const cleanup of policyCleanups) cleanup();
      },
    };
  } catch (error) {
    for (const cleanup of policyCleanups) cleanup();
    for (const cleanup of fixtureCleanups) cleanup();
    throw error;
  }
}

function policyTarget(policy: PreparedPolicy): EvaluationPolicyTarget {
  return {
    policySha: policy.policySha,
    checkout: policy.executionCheckout,
    ...(policy.policyDigest === undefined ? {} : { policyDigest: policy.policyDigest }),
  };
}

function mergeResponsePolicyIdentity(
  identity: PolicyRuntimeIdentity,
  response: EvaluationPreflightResponse | EvaluationReviewWorkerResponse,
): boolean {
  if (
    response.runtimeDigest !== undefined &&
    identity.runtimeDigest !== undefined &&
    response.runtimeDigest !== identity.runtimeDigest
  )
    return false;
  if (
    response.policyMode !== undefined &&
    identity.policyMode !== undefined &&
    response.policyMode !== identity.policyMode
  )
    return false;
  if (response.runtimeDigest !== undefined) identity.runtimeDigest = response.runtimeDigest;
  if (response.policyMode !== undefined) identity.policyMode = response.policyMode;
  return true;
}

function policyResultOf(policy: PreparedPolicy): EvaluationPolicyResult {
  return {
    policySha: policy.policySha,
    checkout: policy.checkout,
    ...(policy.headSha === undefined ? {} : { headSha: policy.headSha }),
    ...(policy.policyDigest === undefined ? {} : { policyDigest: policy.policyDigest }),
    ...(policy.identity.runtimeDigest === undefined
      ? {}
      : { runtimeDigest: policy.identity.runtimeDigest }),
    ...(policy.identity.policyMode === undefined ? {} : { policyMode: policy.identity.policyMode }),
  };
}

function preflightRequestFor(
  prepared: PreparedEvaluation,
  policy: PreparedPolicy,
  deadlineAt: number,
): EvaluationPreflightRequest {
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "preflight",
    policy: policyTarget(policy),
    agentDir: prepared.agentDir,
    preset: prepared.preset,
    evaluationRoot: prepared.evaluationRoot,
    temporaryRoot: prepared.temporaryRoot,
    environment: prepared.environment,
    requiresCredential: prepared.requiresCredential,
    deadlineAt,
  };
}

function reviewRequestFor(
  prepared: PreparedEvaluation,
  policy: PreparedPolicy,
  modelInput: EvaluationModelInput,
  deadlineAt: number,
): EvaluationReviewRequest {
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review",
    policy: policyTarget(policy),
    agentDir: prepared.agentDir,
    preset: prepared.preset,
    evaluationRoot: prepared.evaluationRoot,
    temporaryRoot: prepared.temporaryRoot,
    environment: prepared.environment,
    requiresCredential: prepared.requiresCredential,
    credentialChecked: true,
    modelInput,
    deadlineAt,
  };
}

function effectiveTimeout(
  prepared: PreparedEvaluation,
  nowValue: number,
): number | "deadline" {
  if (prepared.deadlineAt !== undefined && nowValue >= prepared.deadlineAt) return "deadline";
  const remaining = prepared.deadlineAt === undefined ? Infinity : prepared.deadlineAt - nowValue;
  return Math.max(1, Math.min(prepared.runTimeoutMs, Math.floor(remaining)));
}

/** Per-execution deadline: the earlier of the global deadline and this run's timeout. */
function effectiveDeadlineAt(prepared: PreparedEvaluation, nowValue: number): number {
  const perRunDeadline = nowValue + prepared.runTimeoutMs;
  const deadline = prepared.deadlineAt === undefined
    ? perRunDeadline
    : Math.min(prepared.deadlineAt, perRunDeadline);
  return Math.floor(deadline);
}

/**
 * Whether the global deadline (not the per-run timeout) bounds the request deadline.
 * Decided from the request deadline computation rather than the local clock so clock skew
 * cannot misattribute a per-run expiry to the global deadline or vice versa.
 */
function globalDeadlineBoundsRun(prepared: PreparedEvaluation, nowValue: number): boolean {
  return prepared.deadlineAt !== undefined && prepared.deadlineAt <= nowValue + prepared.runTimeoutMs;
}

function transportContext(
  prepared: PreparedEvaluation,
  timeoutMs: number,
  deadlineAt: number,
  signal: AbortSignal | undefined,
): EvaluationWorkerTransportContext {
  return {
    evaluationRoot: prepared.evaluationRoot,
    temporaryRoot: prepared.temporaryRoot,
    environment: prepared.environment,
    timeoutMs,
    deadlineAt,
    ...(signal === undefined ? {} : { signal }),
  };
}

function resolveWorkerPath(workerPath: string | undefined): string {
  const path = workerPath ?? fileURLToPath(new URL("./worker.ts", import.meta.url));
  if (!isAbsolute(path) || resolve(path) !== path)
    throw new EvaluationConfigurationError("workerPath must be an absolute normalized path");
  return path;
}

function defaultTransport(workerPath: string): EvaluationWorkerTransport {
  return async (request, context) => {
    const env: EvaluationEnvironment = {
      ...context.environment,
      TMPDIR: context.temporaryRoot,
      SQLITE_TMPDIR: context.temporaryRoot,
    };
    let result: Awaited<ReturnType<typeof bunCommandRunner>>;
    try {
      result = await bunCommandRunner({
        command: process.execPath,
        args: [...BUN_UNTRUSTED_CWD_ARGS, workerPath],
        cwd: context.evaluationRoot,
        env,
        stdin: JSON.stringify(request),
        timeoutMs: context.timeoutMs,
        ...(context.deadlineAt === undefined ? {} : { deadlineMs: context.deadlineAt }),
        ...(context.signal === undefined ? {} : { signal: context.signal }),
        truncateOutput: false,
        maxStdoutBytes: 4_194_304,
        maxStderrBytes: 65_536,
      });
    } catch (error) {
      if (isTimeoutError(error) && typeof error === "object" && error !== null)
        confirmedWorkerTimeouts.add(error);
      throw error;
    }
    if (result.exitCode !== 0)
      throw new EvaluationWorkerTransportError(
        "worker_process_failed",
        `Evaluation worker exited with code ${String(result.exitCode)}`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new EvaluationWorkerTransportError("worker_output_invalid", "Evaluation worker returned invalid JSON");
    }
    try {
      return parseEvaluationWorkerResponse(parsed);
    } catch (error) {
      throw new EvaluationWorkerTransportError("worker_output_invalid", redactEvaluationError(error));
    }
  };
}

function resolveTransport(options: {
  readonly transport?: EvaluationWorkerTransport;
  readonly workerPath?: string;
}): EvaluationWorkerTransport {
  if (options.transport !== undefined) return options.transport;
  return defaultTransport(resolveWorkerPath(options.workerPath));
}

async function runPreflight(
  prepared: PreparedEvaluation,
  policies: readonly PreparedPolicy[],
  transport: EvaluationWorkerTransport,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<void> {
  const seen = new Set<string>();
  for (const policy of policies) {
    const key = JSON.stringify([policy.policySha, policy.checkout]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (signal?.aborted) throw new EvaluationStoppedError("aborted");
    const nowValue = now();
    const timeoutMs = effectiveTimeout(prepared, nowValue);
    if (timeoutMs === "deadline") throw new EvaluationStoppedError("deadline");
    const deadlineAt = effectiveDeadlineAt(prepared, nowValue);
    let response: EvaluationWorkerResponse;
    try {
      response = await transport(
        preflightRequestFor(prepared, policy, deadlineAt),
        transportContext(prepared, timeoutMs, deadlineAt, signal),
      );
    } catch (error) {
      if (
        isUndrainedEvaluationError(error) ||
        (error instanceof EvaluationWorkerTransportError &&
          error.errorCode === EVALUATION_UNDRAINED_ERROR_CODE)
      ) {
        policy.preserve?.();
      } else {
        if (signal?.aborted) throw new EvaluationStoppedError("aborted");
        if (prepared.deadlineAt !== undefined && now() >= prepared.deadlineAt)
          throw new EvaluationStoppedError("deadline");
      }
      throw new EvaluationConfigurationError(
        `Evaluation preflight failed for policy ${policy.policySha}: ${redactEvaluationError(error)}`,
      );
    }
    let parsed: EvaluationPreflightResponse;
    try {
      const checked = parseEvaluationWorkerResponse(response);
      if (checked.action !== "preflight")
        throw new EvaluationConfigurationError("Evaluation worker returned a review response to preflight");
      if (checked.policySha !== policy.policySha)
        throw new EvaluationConfigurationError("Evaluation preflight response policy identity mismatch");
      parsed = checked;
    } catch (error) {
      if (error instanceof EvaluationConfigurationError) throw error;
      throw new EvaluationConfigurationError(
        `Evaluation preflight response was invalid for policy ${policy.policySha}: ${redactEvaluationError(error)}`,
      );
    }
    if (parsed.status !== "ready") {
      const code = parsed.errorCode ?? "preflight_failed";
      if (code === EVALUATION_UNDRAINED_ERROR_CODE) policy.preserve?.();
      const message = `${code}: ${parsed.error ?? "Evaluation preflight failed"}`;
      if (code === "credential_missing" || code === "credential_check_failed")
        throw new EvaluationCredentialError(`Evaluation policy ${policy.policySha} preflight failed: ${message}`);
      throw new EvaluationConfigurationError(`Evaluation policy ${policy.policySha} preflight failed: ${message}`);
    }
    if (!mergeResponsePolicyIdentity(policy.identity, parsed))
      throw new EvaluationConfigurationError(
        `Evaluation preflight response runtime policy identity is inconsistent for policy ${policy.policySha}`,
      );
  }
}

interface PlannedRun {
  readonly policy: PreparedPolicy;
  readonly fixture: PreparedFixtureTarget;
  readonly repeat: number;
  readonly preset: string;
}

interface ObservedRunBinding {
  readonly policyHeadSha?: string;
  readonly policyDigest?: string;
  readonly runtimeDigest?: string;
  readonly policyMode?: EvaluationPolicyMode;
  readonly preset: string;
}

/** Local additive extension; scoring owns the RunRecord contract and ignores these fields. */
type EvaluationRunRecord = RunRecord & ObservedRunBinding;

interface PlannedResult {
  readonly record: RunRecord;
  readonly run: EvaluationRunResult;
}

function observedRunBinding(job: PlannedRun): ObservedRunBinding {
  return {
    ...(job.policy.headSha === undefined ? {} : { policyHeadSha: job.policy.headSha }),
    ...(job.policy.policyDigest === undefined ? {} : { policyDigest: job.policy.policyDigest }),
    ...(job.policy.identity.runtimeDigest === undefined
      ? {}
      : { runtimeDigest: job.policy.identity.runtimeDigest }),
    ...(job.policy.identity.policyMode === undefined
      ? {}
      : { policyMode: job.policy.identity.policyMode }),
    preset: job.preset,
  };
}

function terminalResult(job: PlannedRun, status: RunStatus, errorCode: string, durationMs = 0): PlannedResult {
  const base = {
    policySha: job.policy.policySha,
    fixtureId: job.fixture.fixtureId,
    repeat: job.repeat,
  };
  const diagnostics = unknownEvaluationDiagnostics();
  const record: EvaluationRunRecord = {
    ...base,
    ...observedRunBinding(job),
    status,
    result: null,
    errorCode,
    diagnostics,
  };
  return {
    record,
    run: {
      ...base,
      ...(job.policy.headSha === undefined ? {} : { policyHeadSha: job.policy.headSha }),
      repositoryId: job.fixture.repositoryId,
      mergeBaseSha: job.fixture.mergeBaseSha,
      status,
      errorCode,
      analysis: null,
      renderedReview: null,
      stdoutBytes: 0,
      stderrBytes: 0,
      usage: EVALUATION_UNKNOWN_USAGE,
      durationMs: Math.max(0, durationMs),
      diagnostics,
    },
  };
}

function stoppedResult(job: PlannedRun, reason: "aborted" | "deadline" | "undrained"): PlannedResult {
  if (reason === "undrained") return terminalResult(job, "failed", EVALUATION_UNDRAINED_ERROR_CODE);
  return terminalResult(
    job,
    reason === "aborted" ? "cancelled" : "timeout",
    reason === "aborted" ? "aborted" : "deadline_exceeded",
  );
}

function failedResult(job: PlannedRun, errorCode: string, durationMs = 0): PlannedResult {
  return terminalResult(job, "failed", errorCode, durationMs);
}

function mapReviewResponse(job: PlannedRun, response: EvaluationReviewWorkerResponse): PlannedResult {
  if (response.status === "completed" && response.renderedReview === null)
    return failedResult(job, "render_failed", response.durationMs);
  const base = {
    policySha: job.policy.policySha,
    fixtureId: job.fixture.fixtureId,
    repeat: job.repeat,
  };
  const errorCode = response.errorCode;
  const failureKind = response.failureKind;
  const analysis = response.status === "completed" ? response.analysis : null;
  const renderedReview = response.status === "completed" ? response.renderedReview : null;
  const diagnostics = response.diagnostics ?? unknownEvaluationDiagnostics();
  const record: EvaluationRunRecord = {
    ...base,
    ...observedRunBinding(job),
    status: response.status,
    result: analysis,
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(failureKind === undefined ? {} : { failureKind }),
    diagnostics,
  };
  return {
    record,
    run: {
      ...base,
      ...(job.policy.headSha === undefined ? {} : { policyHeadSha: job.policy.headSha }),
      repositoryId: job.fixture.repositoryId,
      mergeBaseSha: job.fixture.mergeBaseSha,
      status: response.status,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(failureKind === undefined ? {} : { failureKind }),
      analysis,
      renderedReview,
      stdoutBytes: response.stdoutBytes,
      stderrBytes: response.stderrBytes,
      usage: response.usage ?? EVALUATION_UNKNOWN_USAGE,
      durationMs: response.durationMs,
      diagnostics,
    },
  };
}

function classifyTransportFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  nowValue: number,
  deadlineAt: number | undefined,
): { readonly status: RunStatus; readonly errorCode: string } {
  if (
    isUndrainedEvaluationError(error) ||
    (error instanceof EvaluationWorkerTransportError && error.errorCode === EVALUATION_UNDRAINED_ERROR_CODE)
  )
    return { status: "failed", errorCode: EVALUATION_UNDRAINED_ERROR_CODE };
  if (signal?.aborted) return { status: "cancelled", errorCode: "aborted" };
  if (deadlineAt !== undefined && nowValue >= deadlineAt)
    return { status: "timeout", errorCode: "deadline_exceeded" };
  if (error instanceof EvaluationWorkerTransportError)
    return { status: "failed", errorCode: error.errorCode };
  if (error instanceof Error) {
    if (isTimeoutError(error)) return { status: "timeout", errorCode: "timeout" };
    if (error.name === "DrainedReviewAbortError") return { status: "cancelled", errorCode: "aborted" };
    if (error.name === "EvaluationRequestError")
      return { status: "failed", errorCode: "worker_output_invalid" };
  }
  return { status: "failed", errorCode: "worker_failed" };
}

async function executePlan(
  plan: readonly PlannedRun[],
  prepared: PreparedEvaluation,
  transport: EvaluationWorkerTransport,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<{ readonly results: readonly PlannedResult[]; readonly stop?: "aborted" | "deadline" | "undrained" }> {
  const results = new Array<PlannedResult | undefined>(plan.length);
  let stop: "aborted" | "deadline" | "undrained" | undefined;
  let cursor = 0;
  const cleanupErrors: unknown[] = [];
  const limit = Math.min(prepared.maxConcurrency, plan.length);
  const runOne = async (index: number): Promise<void> => {
    const job = plan[index]!;
    if (stop !== undefined) {
      results[index] = stoppedResult(job, stop);
      return;
    }
    if (signal?.aborted) {
      stop = "aborted";
      results[index] = stoppedResult(job, "aborted");
      return;
    }
    const startedAt = now();
    const timeoutMs = effectiveTimeout(prepared, startedAt);
    if (timeoutMs === "deadline") {
      stop = "deadline";
      results[index] = stoppedResult(job, "deadline");
      return;
    }
    const deadlineAt = effectiveDeadlineAt(prepared, startedAt);
    const globalDeadlineBound = globalDeadlineBoundsRun(prepared, startedAt);
    let isolated: ReturnType<typeof createRunFixture> | undefined;
    let preserveOwned = false;
    let responseConfirmed = false;
    try {
      isolated = createRunFixture(
        job.fixture,
        prepared.evaluationRoot,
        prepared.agentDir,
        prepared.policies,
      );
      const response = await transport(
        reviewRequestFor(prepared, job.policy, isolated.modelInput, deadlineAt),
        transportContext(prepared, timeoutMs, deadlineAt, signal),
      );
      const finishedAt = now();
      let parsed: EvaluationWorkerResponse;
      try {
        parsed = parseEvaluationWorkerResponse(response);
      } catch {
        results[index] = failedResult(job, "worker_output_invalid", finishedAt - startedAt);
        return;
      }
      if (parsed.action !== "review") {
        results[index] = failedResult(job, "worker_output_invalid", finishedAt - startedAt);
        return;
      }
      const responseMatches =
        parsed.policySha === job.policy.policySha &&
        parsed.fixtureId === job.fixture.modelInput.fixtureId &&
        parsed.repositoryId === job.fixture.repositoryId &&
        parsed.mergeBaseSha === job.fixture.mergeBaseSha;
      responseConfirmed = responseMatches;
      const identityMatches =
        responseMatches && mergeResponsePolicyIdentity(job.policy.identity, parsed);
      results[index] =
        responseMatches && identityMatches
          ? mapReviewResponse(job, parsed)
          : failedResult(job, "worker_response_mismatch", parsed.durationMs);
      if (parsed.errorCode === EVALUATION_UNDRAINED_ERROR_CODE) {
        preserveOwned = true;
        stop = "undrained";
      }
      if (parsed.status === "cancelled") stop = stop ?? "aborted";
      // A drained per-run deadline expiry matches run_timeout: only the remaining plan continues.
      if (parsed.errorCode === "deadline_exceeded" && (!responseMatches || globalDeadlineBound))
        stop = stop ?? "deadline";
    } catch (error) {
      const failedAt = now();
      const failure = classifyTransportFailure(error, signal, failedAt, prepared.deadlineAt);
      results[index] = terminalResult(job, failure.status, failure.errorCode, failedAt - startedAt);
      if (failure.errorCode === EVALUATION_UNDRAINED_ERROR_CODE) {
        preserveOwned = true;
        stop = "undrained";
      } else if (
        (failure.errorCode === "timeout" || failure.errorCode === "deadline_exceeded") &&
        !isConfirmedWorkerTimeout(error)
      ) {
        preserveOwned = true;
      }
      if (failure.status === "cancelled") stop = stop ?? "aborted";
      if (failure.errorCode === "deadline_exceeded") stop = stop ?? "deadline";
    } finally {
      // Draining the worker alone cannot confirm termination of a separately spawned session.
      if (
        !responseConfirmed &&
        isolated !== undefined &&
        sessionSpawnMarkerState(isolated.modelInput.repositoryPath) !== "absent"
      ) {
        results[index] = failedResult(job, EVALUATION_UNDRAINED_ERROR_CODE, results[index]?.run.durationMs);
        preserveOwned = true;
        stop = "undrained";
      }
      if (preserveOwned) {
        job.policy.preserve?.();
      } else if (isolated !== undefined) {
        try {
          isolated.cleanup();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
    }
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= plan.length) return;
      await runOne(index);
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: limit }, () => worker()));
  const workerFailures = settled.flatMap((entry) =>
    entry.status === "rejected" ? [entry.reason as unknown] : [],
  );
  for (let index = 0; index < plan.length; index += 1) {
    if (results[index] !== undefined) continue;
    const job = plan[index]!;
    const reason = stop ?? (signal?.aborted ? "aborted" : undefined);
    results[index] = reason === undefined ? failedResult(job, "worker_failed") : stoppedResult(job, reason);
  }
  if (workerFailures.length > 0) throw workerFailures[0];
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
  return {
    results: results.map((result, index) => result ?? failedResult(plan[index]!, "worker_failed")),
    ...(stop === undefined ? {} : { stop }),
  };
}

function buildPlan(
  prepared: PreparedEvaluation,
  policies: readonly PreparedPolicy[],
  repeats: number,
): readonly PlannedRun[] {
  const plan: PlannedRun[] = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1)
    for (const fixture of prepared.fixtures)
      for (const policy of policies)
        plan.push({ policy, fixture, repeat, preset: prepared.preset });
  return plan;
}

function recordsOf(results: readonly PlannedResult[]): readonly RunRecord[] {
  return results.map((result) => result.record);
}

function runsOf(results: readonly PlannedResult[]): readonly EvaluationRunResult[] {
  return results.map((result) => result.run);
}

function allStopped(plan: readonly PlannedRun[], reason: "aborted" | "deadline"): readonly PlannedResult[] {
  return plan.map((job) => stoppedResult(job, reason));
}

export async function runReviewEvaluationComparison(
  options: EvaluationRunOptions,
): Promise<EvaluationComparisonResult> {
  if (!isRecord(options)) throw new EvaluationConfigurationError("Evaluation options must be an object");
  const repeats = options.repeats ?? 3;
  if (!Number.isSafeInteger(repeats) || repeats < 1)
    throw new EvaluationConfigurationError("repeats must be a positive safe integer");
  const prepared = await prepareEvaluation({
    evaluationRoot: options.evaluationRoot,
    agentDir: options.agentDir,
    preset: options.preset,
    policies: [options.baseline, options.candidate],
    fixtures: options.fixtures,
    limits: options.limits,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.requiresCredential === undefined ? {} : { requiresCredential: options.requiresCredential }),
  });
  try {
    const now = options.now ?? (() => Date.now());
    const transport = resolveTransport(options);
    const startedMs = now();
    const baselinePolicy = prepared.policies[0]!;
    const candidatePolicy = prepared.policies[1]!;
    const plan = buildPlan(prepared, [baselinePolicy, candidatePolicy], repeats);

    let results: readonly PlannedResult[];
    let aborted: boolean;
    if (options.signal?.aborted) {
      results = allStopped(plan, "aborted");
      aborted = true;
    } else {
      const initialTimeout = effectiveTimeout(prepared, startedMs);
      if (initialTimeout === "deadline") {
        results = allStopped(plan, "deadline");
        aborted = false;
      } else {
        let stop: "aborted" | "deadline" | undefined;
        try {
          await runPreflight(prepared, [baselinePolicy, candidatePolicy], transport, options.signal, now);
        } catch (error) {
          if (error instanceof EvaluationStoppedError) stop = error.reason;
          else throw error;
        }
        if (stop !== undefined) {
          results = allStopped(plan, stop);
          aborted = stop === "aborted";
        } else {
          const executed = await executePlan(plan, prepared, transport, options.signal, now);
          results = executed.results;
          aborted = executed.stop === "aborted" || options.signal?.aborted === true;
        }
      }
    }
    const finishedMs = now();
    return {
      schemaVersion: REVIEW_EVAL_RESULT_SCHEMA_VERSION,
      pilot: false,
      baseline: policyResultOf(baselinePolicy),
      candidate: policyResultOf(candidatePolicy),
      repeats,
      records: recordsOf(results),
      runs: runsOf(results),
      aborted,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
    };
  } finally {
    prepared.cleanup();
  }
}

export async function runReviewEvaluationPilot(
  options: EvaluationPilotOptions,
): Promise<EvaluationPilotResult> {
  if (!isRecord(options)) throw new EvaluationConfigurationError("Pilot options must be an object");
  const prepared = await prepareEvaluation({
    evaluationRoot: options.evaluationRoot,
    agentDir: options.agentDir,
    preset: options.preset,
    policies: [options.policy],
    fixtures: [options.fixture],
    limits: options.limits,
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.requiresCredential === undefined ? {} : { requiresCredential: options.requiresCredential }),
  });
  try {
    const now = options.now ?? (() => Date.now());
    const transport = resolveTransport(options);
    const policy = prepared.policies[0]!;
    const fixture = prepared.fixtures[0]!;
    const job: PlannedRun = { policy, fixture, repeat: 1, preset: prepared.preset };
    let result: PlannedResult;
    let aborted = false;
    if (options.signal?.aborted) {
      result = stoppedResult(job, "aborted");
      aborted = true;
    } else {
      const timeoutMs = effectiveTimeout(prepared, now());
      if (timeoutMs === "deadline") {
        result = stoppedResult(job, "deadline");
      } else {
        let stop: "aborted" | "deadline" | undefined;
        try {
          await runPreflight(prepared, [policy], transport, options.signal, now);
        } catch (error) {
          if (error instanceof EvaluationStoppedError) stop = error.reason;
          else throw error;
        }
        if (stop !== undefined) {
          result = stoppedResult(job, stop);
          aborted = stop === "aborted";
        } else {
          const executed = await executePlan([job], prepared, transport, options.signal, now);
          result = executed.results[0]!;
          aborted = executed.stop === "aborted" || options.signal?.aborted === true;
        }
      }
    }
    return {
      schemaVersion: REVIEW_EVAL_RESULT_SCHEMA_VERSION,
      pilot: true,
      policySha: policy.policySha,
      ...(policy.headSha === undefined ? {} : { policyHeadSha: policy.headSha }),
      ...(policy.policyDigest === undefined ? {} : { policyDigest: policy.policyDigest }),
      ...(policy.identity.runtimeDigest === undefined
        ? {}
        : { runtimeDigest: policy.identity.runtimeDigest }),
      ...(policy.identity.policyMode === undefined ? {} : { policyMode: policy.identity.policyMode }),
      fixtureId: fixture.fixtureId,
      repositoryId: fixture.repositoryId,
      mergeBaseSha: fixture.mergeBaseSha,
      record: result.record,
      run: result.run,
      aborted,
    };
  } finally {
    prepared.cleanup();
  }
}
