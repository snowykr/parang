import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readSync, realpathSync, writeSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { StructuredLogger } from "../observability/logger.js";
import {
  GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2,
  REVIEW_SESSION_BROKER_FD,
  REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
  REVIEW_SESSION_MAX_FRAME_BYTES,
  type ReviewSessionChallengeFrame,
  type ReviewSessionEvidenceReadFrame,
  type ReviewSessionFrame,
  type ReviewSessionModelRequestFrame,
  ReviewSessionProtocol,
  type ReviewSessionRole,
  type TreeProtocolLimitsV2,
  type WrapUpPhase,
} from "../providers/gjc-review-tree-protocol.js";
import type { Repositories } from "../storage/repositories.js";
import {
  decodeLaneReviewDocument,
  decodeNormalizedReviewDocument,
  decodePullRequestSummaryDocument,
  encodeLaneReviewDocument,
  encodeNormalizedReviewDocument,
  encodePullRequestSummaryDocument,
  REVIEW_TREE_LANES_V2 as INDEPENDENT_LANES,
  type ReviewTreeLaneV2 as IndependentLane,
  type LaneReviewDocument,
  laneReviewDocumentDigest,
  type NormalizedReviewDocument,
  normalizedReviewDocumentDigest,
  type PublicationDescriptionIdentityInput,
  type PullRequestSummaryDocument,
  pullRequestSummaryDocumentDigest,
  REVIEW_TREE_LANES_V2,
  type ReviewAgentTreeV2,
  type ReviewSessionBinding,
  type ReviewTreeLaneV2,
  type TreeRecoverySnapshotV2,
} from "../storage/repository-types.js";
import { deriveFinalVerdictV1, hostRawFindingIdV1, reviewFinalEvidenceDigestV2 } from "../storage/repository-work.js";
import { ContentAddressedArtifactStore } from "../storage/review-artifacts.js";
import { encodeReviewFactSnapshotV1, type ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";
import { LANE_REVIEW_PROMPT_DIGEST } from "./gjc-lane-prompt.js";
import { WRAP_UP_PROMPT_DIGEST } from "./gjc-review-master-prompt.js";
import type { ReviewSessionWorkerInput } from "./gjc-review-tree-worker.js";
import { acquireNativeFileLock } from "./native-child-process.js";

export const GJC_PRODUCTION_TREE_LAUNCHER_IMPLEMENTATION_DIGEST_V1 = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);

const TERMINAL_NATIVE_CUSTODY_FAILURES = new Set(["native adjudication allocation lacks complete host authority"]);

export function nativeLifecycleFailureRequiresOwnerConfirmation(message: string | undefined): boolean {
  return message !== undefined && TERMINAL_NATIVE_CUSTODY_FAILURES.has(message);
}

const PERMITTED_BUN_ROOTS = ["/usr/", "/bin/", "/lib/", "/lib64/", "/opt/", "/run/user/"] as const;
const WORKER_BUNDLE_DIRECTORY = "worker-bundles";
const WORKER_BUNDLE_FILENAME = "tree-worker.js";
const MAX_WORKER_BUNDLE_BYTES = 128 * 1024 * 1024;
const MAX_WORKER_BUNDLE_AGGREGATE_BYTES = 512 * 1024 * 1024;
const WORKER_BUNDLE_STALE_AGE_MS = 1_800_000;
const MAX_SDK_STATE_BYTES = 64 * 1024 * 1024;
const MAX_SHARED_NATIVE_CUSTODY_BYTES = 1024 * 1024 * 1024;
const CUSTODY_RESERVATION_DIRECTORY = ".custody-reservations";
const MAX_WORKER_BUNDLE_DIRECTORIES = 1_024;
let custodyQuotaTail: Promise<void> = Promise.resolve();

async function acquireCustodyQuotaLock(sharedRoot: string): Promise<() => Promise<void>> {
  const prior = custodyQuotaTail;
  let releaseLocal!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  custodyQuotaTail = prior.then(() => current);
  await prior;
  const lockPath = join(sharedRoot, ".custody-quota.lock");
  try {
    const releaseFile = await acquireNativeFileLock(lockPath, 2_000);
    return async () => {
      try {
        releaseFile();
      } finally {
        releaseLocal();
      }
    };
  } catch (error) {
    releaseLocal();
    throw error;
  }
}

async function boundedDirectoryBytes(root: string, ceiling: number): Promise<number> {
  let total = 0;
  let entries = 0;
  const visit = async (path: string): Promise<void> => {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) throw new Error("worker bundle custody contains a symlink");
    entries += 1;
    if (entries > 50_000) throw new Error("worker bundle custody contains too many entries");
    if (entries % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (stats.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
      return;
    }
    if (!stats.isFile()) throw new Error("worker bundle custody contains a non-regular file");
    total += stats.size;
    if (total > ceiling) throw new Error("worker bundle aggregate custody exceeds its bound");
  };
  await visit(root);
  return total;
}

async function projectedSharedCustodyBytes(sharedRoot: string): Promise<number> {
  let total = await boundedDirectoryBytes(sharedRoot, MAX_SHARED_NATIVE_CUSTODY_BYTES);
  const reservationsRoot = join(sharedRoot, CUSTODY_RESERVATION_DIRECTORY);
  let reservations: readonly string[];
  try {
    reservations = await readdir(reservationsRoot);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return total;
    throw error;
  }
  for (const reservationId of reservations) {
    if (!/^[0-9a-f]{64}$/.test(reservationId)) throw new Error("shared custody reservation identity is invalid");
    const reservationPath = join(reservationsRoot, reservationId);
    const reservation = await lstat(reservationPath);
    if (reservation.isSymbolicLink() || !reservation.isFile()) throw new Error("shared custody reservation is unsafe");
    const value = JSON.parse(await readFile(reservationPath, "utf8")) as { stateDirectory?: unknown; bytes?: unknown };
    if (
      typeof value.stateDirectory !== "string" ||
      !/^[A-Za-z0-9._-]{1,200}$/.test(value.stateDirectory) ||
      value.bytes !== MAX_SDK_STATE_BYTES
    )
      throw new Error("shared custody reservation payload is invalid");
    if (reservation.mtimeMs < Date.now() - WORKER_BUNDLE_STALE_AGE_MS) {
      await rm(join(sharedRoot, value.stateDirectory), { recursive: true, force: true });
      await rm(reservationPath, { force: true });
      continue;
    }
    let stateBytes = 0;
    try {
      stateBytes = await boundedDirectoryBytes(join(sharedRoot, value.stateDirectory), MAX_SDK_STATE_BYTES);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    total += Math.max(0, MAX_SDK_STATE_BYTES - stateBytes);
    if (total > MAX_SHARED_NATIVE_CUSTODY_BYTES)
      throw new Error("shared native custody reservation quota is exhausted");
  }
  return total;
}

async function reserveSharedSdkStateCapacity(sharedRoot: string, statePath: string): Promise<boolean> {
  const stateDirectory = basename(resolve(statePath));
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(stateDirectory) || dirname(resolve(statePath)) !== sharedRoot)
    throw new Error("SDK state reservation path is invalid");
  const reservationsRoot = join(sharedRoot, CUSTODY_RESERVATION_DIRECTORY);
  await mkdir(reservationsRoot, { recursive: true, mode: 0o700 });
  const reservationPath = join(reservationsRoot, sha256Hex(resolve(statePath)));
  const reservationBody = canonicalizeJson({ stateDirectory, bytes: MAX_SDK_STATE_BYTES } as unknown as JsonValue);
  let created = false;
  try {
    await writeFile(reservationPath, reservationBody, { encoding: "utf8", mode: 0o600, flag: "wx" });
    created = true;
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    if ((await readFile(reservationPath, "utf8")) !== reservationBody)
      throw new Error("SDK state reservation conflicts with its bound");
  }
  try {
    await projectedSharedCustodyBytes(sharedRoot);
  } catch (error) {
    if (created) await rm(reservationPath, { force: true });
    throw error;
  }
  return created;
}

export async function reclaimTerminalGjcSdkState(statePath: string): Promise<void> {
  const root = resolve(statePath);
  const sharedRoot = dirname(root);
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(basename(root)) || dirname(root) !== sharedRoot)
    throw new Error("terminal SDK state path is invalid");
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedRoot);
  try {
    await rm(root, { recursive: true, force: true });
    await rm(join(sharedRoot, CUSTODY_RESERVATION_DIRECTORY, sha256Hex(root)), { force: true });
  } finally {
    await releaseQuotaLock();
  }
}

async function ensureSharedSdkStateCapacity(statePath: string): Promise<void> {
  const root = resolve(statePath);
  const sharedRoot = dirname(root);
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedRoot);
  try {
    await reserveSharedSdkStateCapacity(sharedRoot, root);
  } finally {
    await releaseQuotaLock();
  }
}

export interface GjcProductionTreeWorkerBundle {
  readonly digest: string;
  readonly rootPath: string;
  readonly entryPath: string;
  readonly manifestPath: string;
  readonly outputs: readonly GjcProductionTreeWorkerBundleOutput[];
  readonly bytes: number;
}

export interface GjcProductionTreeWorkerBundleOutput {
  readonly path: string;
  readonly kind: Bun.BuildArtifact["kind"];
  readonly digest: string;
  readonly bytes: number;
}

export interface GjcProductionTreeWorkerBundleReclamationReceipt {
  readonly schemaVersion: 1;
  readonly currentDigest: string;
  readonly referencedDigests: readonly string[];
  readonly retainedDigests: readonly string[];
  readonly reclaimed: readonly Readonly<{ digest: string; bytes: number }>[];
  readonly aggregateBytesBefore: number;
  readonly aggregateBytesAfter: number;
  readonly availableAggregateBytes: number;
}

/** Revalidates the immutable bundle immediately before it is mounted. */
export async function verifyGjcProductionTreeWorkerBundle(bundle: GjcProductionTreeWorkerBundle): Promise<void> {
  if (!(await verifyExistingBundle(bundle.rootPath, bundle.digest)))
    throw new Error("native worker bundle is unavailable");
  if (
    bundle.entryPath !== join(bundle.rootPath, WORKER_BUNDLE_FILENAME) ||
    bundle.manifestPath !== join(bundle.rootPath, "manifest.json")
  ) {
    throw new Error("native worker bundle paths are inconsistent");
  }
}

/** Resolve a real Bun executable that can be mounted into the isolated root. */
export function resolveGjcProductionBunPath(): string {
  const candidates = [
    process.env.PARANG_GJC_BUN_PATH,
    "/usr/bin/bun",
    "/usr/local/bin/bun",
    "/bin/bun",
    `/run/user/${process.getuid?.() ?? 1000}/parang-runtime/current/bin/bun`,
    process.execPath,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const resolved = realpathSync(candidate);
      const stats = lstatSync(resolved);
      if (!stats.isFile() || (stats.mode & 0o111) === 0) continue;
      if (PERMITTED_BUN_ROOTS.some((root) => resolved.startsWith(root)) && !resolved.includes("/home/"))
        return resolved;
    } catch {
      // Candidate is not a usable executable; continue to the next fixed path.
    }
  }
  throw new Error("no permitted production Bun runtime is available outside user-home paths");
}

function buildDiagnostics(logs: readonly unknown[]): string {
  try {
    const serialized = JSON.stringify(logs, (_key, value) => {
      if (typeof value === "bigint") return String(value);
      if (value instanceof Error) return value.message;
      return value;
    });
    return (serialized ?? "").slice(0, 8_000);
  } catch {
    return logs
      .map((item) => String(item))
      .join("; ")
      .slice(0, 8_000);
  }
}

async function privateDirectory(path: string, label: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stats = await lstat(path);
  const uid = process.getuid?.();
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    (uid !== undefined && stats.uid !== uid) ||
    (stats.mode & 0o077) !== 0
  ) {
    throw new Error(`${label} must be a private owner-only directory`);
  }
}

function bundleRelativePath(root: string, outputPath: string): string {
  const value = relative(root, outputPath).replaceAll("\\", "/");
  if (value.length === 0 || value === "." || value.startsWith("../") || value === ".." || value.startsWith("/")) {
    throw new Error(`native worker bundle output escapes its build root: ${outputPath}`);
  }
  return value;
}

function outputBuildRoot(paths: readonly string[]): string {
  let root = dirname(paths[0]!);
  for (const outputPath of paths.slice(1)) {
    while (relative(root, outputPath).startsWith("..")) {
      const parent = dirname(root);
      if (parent === root) throw new Error("native worker bundle outputs do not share a safe build root");
      root = parent;
    }
  }
  return root;
}

async function verifyExistingBundle(rootPath: string, digest: string): Promise<boolean> {
  try {
    const rootStats = await lstat(rootPath);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory() || (rootStats.mode & 0o077) !== 0)
      throw new Error("content-addressed worker bundle root is not a private directory");
    const manifestPath = join(rootPath, "manifest.json");
    const manifestStats = await lstat(manifestPath);
    if (manifestStats.isSymbolicLink() || !manifestStats.isFile() || (manifestStats.mode & 0o077) !== 0)
      throw new Error("content-addressed worker bundle manifest is invalid");
    const manifestText = await readFile(manifestPath, "utf8");
    if (sha256Hex(manifestText) !== digest) throw new Error("content-addressed worker bundle manifest digest mismatch");
    const manifest = JSON.parse(manifestText) as { schemaVersion?: unknown; entryPath?: unknown; outputs?: unknown };
    if (canonicalizeJson(manifest as unknown as JsonValue) !== manifestText)
      throw new Error("content-addressed worker bundle manifest is not canonical");
    if (
      manifest.schemaVersion !== 1 ||
      manifest.entryPath !== WORKER_BUNDLE_FILENAME ||
      !Array.isArray(manifest.outputs) ||
      manifest.outputs.length === 0
    )
      throw new Error("content-addressed worker bundle manifest is malformed");
    const seenOutputs = new Set<string>();
    let entryCount = 0;
    for (const item of manifest.outputs) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw new Error("content-addressed worker bundle manifest output is malformed");
      const output = item as Record<string, unknown>;
      if (
        typeof output.path !== "string" ||
        output.path === "manifest.json" ||
        seenOutputs.has(output.path) ||
        typeof output.digest !== "string" ||
        !/^[0-9a-f]{64}$/.test(output.digest) ||
        !Number.isSafeInteger(output.bytes) ||
        (output.bytes as number) < 0
      )
        throw new Error("content-addressed worker bundle manifest output is malformed");
      if (output.path === WORKER_BUNDLE_FILENAME) {
        if (output.kind !== "entry-point") throw new Error("content-addressed worker bundle entry kind is invalid");
        entryCount += 1;
      }
      seenOutputs.add(output.path);
      const outputPath = join(rootPath, output.path);
      if (bundleRelativePath(rootPath, outputPath) !== output.path)
        throw new Error("content-addressed worker bundle manifest path escapes its root");
      let currentPath = rootPath;
      const segments = output.path.split("/");
      for (const [index, segment] of segments.entries()) {
        currentPath = join(currentPath, segment);
        const stats = await lstat(currentPath);
        if (
          stats.isSymbolicLink() ||
          (index < segments.length - 1 && (!stats.isDirectory() || (stats.mode & 0o077) !== 0))
        )
          throw new Error("content-addressed worker bundle output path is invalid");
        if (
          index === segments.length - 1 &&
          (!stats.isFile() || stats.size !== output.bytes || (stats.mode & 0o077) !== 0)
        )
          throw new Error("content-addressed worker bundle output is invalid");
      }
      const bytes = await readFile(outputPath);
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== output.digest) throw new Error("content-addressed worker bundle output digest mismatch");
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (entryCount !== 1) throw new Error("content-addressed worker bundle manifest has no unique entry point");
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** Reclaims verified immutable bundles that have no live custody reference. */
export async function reclaimGjcProductionTreeWorkerBundles(
  sdkStatePath: string,
  currentDigest: string,
  referencedDigests: ReadonlySet<string>,
): Promise<GjcProductionTreeWorkerBundleReclamationReceipt> {
  if (
    typeof sdkStatePath !== "string" ||
    sdkStatePath.length === 0 ||
    sdkStatePath.includes("\0") ||
    !sdkStatePath.startsWith("/")
  )
    throw new Error("native worker bundle reclamation state path must be absolute");
  if (!/^[0-9a-f]{64}$/.test(currentDigest)) throw new Error("current native worker bundle digest is invalid");
  if (!(referencedDigests instanceof Set) || referencedDigests.size > MAX_WORKER_BUNDLE_DIRECTORIES)
    throw new Error("referenced native worker bundle digests are invalid");
  const references = [...referencedDigests];
  if (references.some((digest) => typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)))
    throw new Error("referenced native worker bundle digest is invalid");
  references.sort();
  const preserved = new Set([currentDigest, ...references]);
  const sharedCustodyRoot = dirname(resolve(sdkStatePath));
  const bundleRoot = join(sharedCustodyRoot, WORKER_BUNDLE_DIRECTORY);
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedCustodyRoot);
  try {
    const bundleRootStats = await lstat(bundleRoot);
    if (bundleRootStats.isSymbolicLink() || !bundleRootStats.isDirectory() || (bundleRootStats.mode & 0o077) !== 0)
      throw new Error("shared native worker bundle directory is unsafe");
    const names = (await readdir(bundleRoot)).sort();
    if (names.length > MAX_WORKER_BUNDLE_DIRECTORIES)
      throw new Error("worker bundle custody contains too many direct children");
    const inspected: Array<{ digest: string; bytes: number }> = [];
    for (const digest of names) {
      if (!/^[0-9a-f]{64}$/.test(digest))
        throw new Error("worker bundle custody contains a malformed direct child name");
      const bundlePath = join(bundleRoot, digest);
      const stats = await lstat(bundlePath);
      if (stats.isSymbolicLink() || !stats.isDirectory())
        throw new Error("worker bundle custody contains an unsafe direct child");
      if (!(await verifyExistingBundle(bundlePath, digest)))
        throw new Error("worker bundle custody contains an unavailable direct child");
      inspected.push({ digest, bytes: await boundedDirectoryBytes(bundlePath, MAX_WORKER_BUNDLE_AGGREGATE_BYTES) });
    }
    if (!names.includes(currentDigest)) throw new Error("current native worker bundle is unavailable");
    for (const digest of references)
      if (!names.includes(digest)) throw new Error("referenced native worker bundle is unavailable");
    const aggregateBytesBefore = inspected.reduce((total, bundle) => total + bundle.bytes, 0);
    const reclaimed = inspected.filter((bundle) => !preserved.has(bundle.digest));
    for (const bundle of reclaimed) {
      const bundlePath = join(bundleRoot, bundle.digest);
      if (!(await verifyExistingBundle(bundlePath, bundle.digest)))
        throw new Error("worker bundle changed during reclamation");
      await rm(bundlePath, { recursive: true });
    }
    const aggregateBytesAfter = aggregateBytesBefore - reclaimed.reduce((total, bundle) => total + bundle.bytes, 0);
    return Object.freeze({
      schemaVersion: 1 as const,
      currentDigest,
      referencedDigests: Object.freeze(references),
      retainedDigests: Object.freeze(
        inspected.filter((bundle) => preserved.has(bundle.digest)).map((bundle) => bundle.digest),
      ),
      reclaimed: Object.freeze(reclaimed.map((bundle) => Object.freeze({ ...bundle }))),
      aggregateBytesBefore,
      aggregateBytesAfter,
      availableAggregateBytes: MAX_WORKER_BUNDLE_AGGREGATE_BYTES - aggregateBytesAfter,
    });
  } finally {
    await releaseQuotaLock();
  }
}

/**
 * Bundle the worker and all installed package dependencies before entering
 * bwrap. Every Bun.build output (entry, chunks, and assets) is staged beneath
 * one private directory addressed by a canonical manifest digest; nothing is
 * written into the exact-head worktree.
 */
export async function buildGjcProductionTreeWorkerBundle(
  workerPath: string,
  sdkStatePath: string,
): Promise<GjcProductionTreeWorkerBundle> {
  if (
    typeof workerPath !== "string" ||
    workerPath.length === 0 ||
    workerPath.includes("\0") ||
    !workerPath.startsWith("/")
  )
    throw new Error("native worker bundle source must be an absolute path");
  if (
    typeof sdkStatePath !== "string" ||
    sdkStatePath.length === 0 ||
    sdkStatePath.includes("\0") ||
    !sdkStatePath.startsWith("/")
  )
    throw new Error("native worker bundle state path must be an absolute path");
  const source = resolve(workerPath);
  const stateRoot = resolve(sdkStatePath);
  const sharedCustodyRoot = dirname(stateRoot);
  const sourceStats = await lstat(source).catch((error) => {
    throw new Error(`native worker bundle source is unavailable: ${String(error)}`);
  });
  if (sourceStats.isSymbolicLink() || !sourceStats.isFile())
    throw new Error("native worker bundle source must be a regular file");
  await privateDirectory(sharedCustodyRoot, "shared native custody root");
  // Bundle bytes are immutable and runtime-addressed, not tree-state bytes.
  // Keep one service-wide content-addressed store so concurrent trees reuse
  // the same authenticated runtime instead of copying ~100 MiB per tree.
  const bundleRoot = join(sharedCustodyRoot, WORKER_BUNDLE_DIRECTORY);
  await privateDirectory(bundleRoot, "shared native worker bundle directory");

  let build: Bun.BuildOutput;
  try {
    build = await Bun.build({
      entrypoints: [source],
      target: "bun",
      format: "esm",
      splitting: false,
      packages: "bundle",
      external: [],
      plugins: [
        {
          name: "disable-unreachable-legacy-plugin-loader",
          setup(builder) {
            builder.onLoad({ filter: /legacy-pi-compat\.ts$/ }, () => ({
              loader: "ts",
              contents: `export function installLegacyPiSpecifierShim(): void {}\nexport async function loadLegacyPiModule(): Promise<never> { throw new Error("legacy plugin loading is disabled in the review-tree sandbox"); }`,
            }));
          },
        },
        {
          name: "disable-unreachable-document-converter",
          setup(builder) {
            builder.onLoad({ filter: /node_modules\/markit-ai\// }, () => ({
              loader: "js",
              contents: `export class Markit { async convertFile() { throw new Error("document conversion is disabled in the review-tree sandbox"); } async convert() { throw new Error("document conversion is disabled in the review-tree sandbox"); } }`,
            }));
          },
        },
      ],
      // The SDK contains an opaque user-eval import.  Eval is not in the
      // worker's closed tool catalog, so preserve that unreachable hook while
      // requiring every static package dependency to be bundled.
      allowUnresolved: [""],
      throw: false,
      env: "disable",
      sourcemap: "none",
      minify: false,
      naming: {
        entry: WORKER_BUNDLE_FILENAME,
        chunk: "chunks/[name]-[hash].[ext]",
        asset: "assets/[name]-[hash].[ext]",
      },
    });
  } catch (error) {
    throw new Error(
      `native worker bundle build failed closed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!build.success || build.outputs.length === 0) {
    throw new Error(
      `native worker bundle build failed closed: ${buildDiagnostics(build.logs)} outputs=${JSON.stringify(build.outputs.map((item) => ({ kind: item.kind, path: item.path, size: item.size })))}`,
    );
  }
  const entryOutputs = build.outputs.filter((item) => item.kind === "entry-point");
  if (entryOutputs.length !== 1)
    throw new Error(`native worker bundle build failed closed: expected one entry point, got ${entryOutputs.length}`);
  const buildRoot = outputBuildRoot(build.outputs.map((item) => item.path));
  const stagedOutputs: Array<GjcProductionTreeWorkerBundleOutput & { readonly data: Uint8Array }> = [];
  let totalBytes = 0;
  for (const output of build.outputs) {
    let data: Uint8Array;
    try {
      data = new Uint8Array(await output.arrayBuffer());
    } catch (error) {
      throw new Error(
        `native worker bundle build failed closed while reading output: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    totalBytes += data.byteLength;
    if (totalBytes > MAX_WORKER_BUNDLE_BYTES)
      throw new Error(`native worker bundle outputs exceed ${MAX_WORKER_BUNDLE_BYTES} bytes`);
    stagedOutputs.push({
      path: bundleRelativePath(buildRoot, output.path),
      kind: output.kind,
      digest: createHash("sha256").update(data).digest("hex"),
      bytes: data.byteLength,
      data,
    });
  }
  const nativeRoot = resolve(process.cwd(), "node_modules", "@gajae-code", "natives-linux-x64", "native");
  for (const filename of ["pi_natives.linux-x64-modern.node", "pi_natives.linux-x64-baseline.node"]) {
    const nativePath = join(nativeRoot, filename);
    const data = new Uint8Array(
      await readFile(nativePath).catch((error) => {
        throw new Error(`native worker bundle is missing ${filename}: ${String(error)}`);
      }),
    );
    totalBytes += data.byteLength;
    if (totalBytes > MAX_WORKER_BUNDLE_BYTES)
      throw new Error(`native worker bundle outputs exceed ${MAX_WORKER_BUNDLE_BYTES} bytes`);
    stagedOutputs.push({
      path: `native/${filename}`,
      kind: "asset",
      digest: createHash("sha256").update(data).digest("hex"),
      bytes: data.byteLength,
      data,
    });
  }
  const entryPath = bundleRelativePath(buildRoot, entryOutputs[0]!.path);
  if (entryPath !== WORKER_BUNDLE_FILENAME)
    throw new Error(`native worker bundle entry must be ${WORKER_BUNDLE_FILENAME}, got ${entryPath}`);
  if (stagedOutputs.find((output) => output.path === entryPath)?.bytes === 0)
    throw new Error("native worker bundle entry is empty");
  const manifestOutputs = stagedOutputs
    .map(({ path, kind, digest, bytes }) => ({ path, kind, digest, bytes }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const manifestText = canonicalizeJson({
    schemaVersion: 1,
    entryPath,
    outputs: manifestOutputs,
  } as unknown as JsonValue);
  const digest = sha256Hex(manifestText);
  const bundleDirectory = join(bundleRoot, digest);
  const entryBundlePath = join(bundleDirectory, entryPath);
  const manifestPath = join(bundleDirectory, "manifest.json");
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedCustodyRoot);
  try {
    if (await verifyExistingBundle(bundleDirectory, digest)) {
      await boundedDirectoryBytes(bundleRoot, MAX_WORKER_BUNDLE_AGGREGATE_BYTES);
      await projectedSharedCustodyBytes(sharedCustodyRoot);
      return Object.freeze({
        digest,
        rootPath: bundleDirectory,
        entryPath: entryBundlePath,
        manifestPath,
        outputs: manifestOutputs,
        bytes: totalBytes,
      });
    }
    const addedBytes = totalBytes + Buffer.byteLength(manifestText, "utf8");
    let aggregateBytes = await boundedDirectoryBytes(bundleRoot, MAX_WORKER_BUNDLE_AGGREGATE_BYTES);
    let sharedBytes = await projectedSharedCustodyBytes(sharedCustodyRoot);
    if (
      aggregateBytes + addedBytes > MAX_WORKER_BUNDLE_AGGREGATE_BYTES ||
      sharedBytes + addedBytes > MAX_SHARED_NATIVE_CUSTODY_BYTES
    ) {
      const staleBefore = Date.now() - WORKER_BUNDLE_STALE_AGE_MS;
      const candidates = (await readdir(bundleRoot)).sort();
      for (const candidate of candidates) {
        if (candidate === digest || !/^[0-9a-f]{64}$/.test(candidate)) continue;
        const candidatePath = join(bundleRoot, candidate);
        const stats = await lstat(candidatePath);
        if (stats.isSymbolicLink() || !stats.isDirectory() || stats.mtimeMs >= staleBefore) continue;
        if (!(await verifyExistingBundle(candidatePath, candidate)))
          throw new Error("worker bundle changed during quota reclamation");
        await rm(candidatePath, { recursive: true });
        aggregateBytes = await boundedDirectoryBytes(bundleRoot, MAX_WORKER_BUNDLE_AGGREGATE_BYTES);
        sharedBytes = await projectedSharedCustodyBytes(sharedCustodyRoot);
        if (
          aggregateBytes + addedBytes <= MAX_WORKER_BUNDLE_AGGREGATE_BYTES &&
          sharedBytes + addedBytes <= MAX_SHARED_NATIVE_CUSTODY_BYTES
        )
          break;
      }
    }
    if (
      aggregateBytes + addedBytes > MAX_WORKER_BUNDLE_AGGREGATE_BYTES ||
      sharedBytes + addedBytes > MAX_SHARED_NATIVE_CUSTODY_BYTES
    )
      throw new Error("worker bundle aggregate custody quota is exhausted");
    const stagingDirectory = await mkdtemp(join(bundleRoot, ".staging-"));
    try {
      await chmod(stagingDirectory, 0o700);
      for (const output of stagedOutputs) {
        const stagingPath = join(stagingDirectory, output.path);
        await mkdir(dirname(stagingPath), { recursive: true, mode: 0o700 });
        await writeFile(stagingPath, output.data, { flag: "wx", mode: 0o400 });
        await chmod(stagingPath, 0o400);
      }
      await writeFile(join(stagingDirectory, "manifest.json"), manifestText, { flag: "wx", mode: 0o400 });
      try {
        await rename(stagingDirectory, bundleDirectory);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
        if (!(await verifyExistingBundle(bundleDirectory, digest)))
          throw new Error("content-addressed worker bundle staging raced with an incomplete bundle");
      }
    } finally {
      await rm(stagingDirectory, { recursive: true, force: true });
    }
  } finally {
    await releaseQuotaLock();
  }
  if (!(await verifyExistingBundle(bundleDirectory, digest)))
    throw new Error("content-addressed worker bundle was not durably staged");
  return Object.freeze({
    digest,
    rootPath: bundleDirectory,
    entryPath: entryBundlePath,
    manifestPath,
    outputs: manifestOutputs,
    bytes: totalBytes,
  });
}

export function sanitizeHostModelEvent(value: unknown, path = "event"): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return value.replace(/[\u0000-\u001F\u007F]/g, " ").slice(0, 64_000);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${path} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value))
    return value.map((item, index) => (item === undefined ? null : sanitizeHostModelEvent(item, `${path}[${index}]`)));
  if (typeof value !== "object") throw new TypeError(`${path} is not JSON data`);
  const output: Record<string, JsonValue> = {};
  const source = value as Record<string, unknown>;
  const modelMessage =
    typeof source.role === "string" && (typeof source.provider === "string" || typeof source.model === "string");
  for (const [key, child] of Object.entries(source)) {
    const safeKey = key.replace(/[\u0000-\u001F\u007F]/g, " ").slice(0, 256);
    if (safeKey === "provenance" || safeKey === "providerPayload" || child === undefined) continue;
    if (Object.hasOwn(output, safeKey))
      throw new TypeError(`${path} contains colliding object keys after text sanitization`);
    output[safeKey] =
      modelMessage && safeKey === "provider"
        ? "parang"
        : modelMessage && safeKey === "model"
          ? "tree-broker-v2"
          : modelMessage && safeKey === "api"
            ? "openai-completions"
            : sanitizeHostModelEvent(child, `${path}.${safeKey}`);
  }
  return output;
}

import {
  createGjcReviewTreeStateRoot,
  type GjcReviewTreeSandboxProcess,
  type GjcReviewTreeSandboxSpawner,
  runGjcReviewTreeSandbox,
} from "../providers/gjc-review-tree-sandbox.js";

/** Host-only model authority for native review trees. */
export interface GjcHostModelTransport {
  readonly preset: string;
  stream(
    request: Readonly<{
      allocationId: string;
      generation: string;
      snapshotDigest: string;
      protocolSessionId: string;
      protocolTaskId: string;
      requestId: number;
      context: JsonValue;
      maxTokens: number;
      signal: AbortSignal;
    }>,
  ): AsyncIterable<JsonValue>;
}

const BROKER_FD_BACKOFF_MS = 100;

const waitForBrokerFd = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, BROKER_FD_BACKOFF_MS));

export interface GjcProductionTreeLauncherInput {
  readonly repositories: Repositories;
  readonly tree: ReviewAgentTreeV2;
  readonly snapshot: ReviewFactSnapshotV1;
  readonly worktreePath: string;
  readonly factsPath: string;
  readonly statePath: string;
  readonly workerPath: string;
  /** Bundle authenticated by the admission or repair custody record. */
  readonly workerBundle?: GjcProductionTreeWorkerBundle;
  readonly bwrapPath: string;
  readonly modelTransport: GjcHostModelTransport;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly descriptionIdentity?: PublicationDescriptionIdentityInput;
  readonly limits?: Partial<TreeProtocolLimitsV2>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly spawn?: GjcReviewTreeSandboxSpawner;
  readonly onWorkerStarted?: (pid: number) => void;
  readonly onWorkerExited?: (pid: number) => void;
}

export interface GjcProductionTreeLauncherResult {
  readonly tree: ReviewAgentTreeV2;
  readonly recovery: TreeRecoverySnapshotV2;
  readonly independentSessions: readonly IndependentSessionOutcome[];
  readonly normalizedDocument?: NormalizedReviewDocument;
  readonly finalFindings?: readonly import("../storage/repository-types.js").FinalFindingV1[];
  readonly verdict?: "APPROVED" | "CHANGES_REQUESTED";
  readonly acceptedSynthesisDigest?: string;
  readonly exitCode: number;
}

interface StreamBrokerEndpoint {
  write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>;
  close?(): void;
}
type BrokerEndpoint = number | StreamBrokerEndpoint;
const streamBrokerStates = new WeakMap<
  StreamBrokerEndpoint,
  { readonly iterator: AsyncIterator<Uint8Array>; buffered: Uint8Array }
>();

async function streamBrokerRead(
  broker: StreamBrokerEndpoint,
  size: number,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  let state = streamBrokerStates.get(broker);
  if (state === undefined) {
    state = { iterator: broker[Symbol.asyncIterator](), buffered: new Uint8Array() };
    streamBrokerStates.set(broker, state);
  }
  while (state.buffered.byteLength < size) {
    let result: IteratorResult<Uint8Array>;
    try {
      result = await withAbort(state.iterator.next(), signal, "tree broker read aborted");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ECONNRESET") {
        if (state.buffered.byteLength === 0) return undefined;
        throw new Error("tree broker closed during frame");
      }
      throw error;
    }
    if (result.done) {
      if (state.buffered.byteLength === 0) return undefined;
      throw new Error("tree broker closed during frame");
    }
    const combined = new Uint8Array(state.buffered.byteLength + result.value.byteLength);
    combined.set(state.buffered);
    combined.set(result.value, state.buffered.byteLength);
    state.buffered = combined;
  }
  const value = state.buffered.slice(0, size);
  state.buffered = state.buffered.slice(size);
  return value;
}

function frameRead(fd: BrokerEndpoint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  const operation = async (): Promise<Uint8Array | undefined> => {
    if (typeof fd !== "number") {
      const header = await streamBrokerRead(fd, 4, signal);
      if (header === undefined) return undefined;
      const size = Buffer.from(header).readUInt32BE(0);
      if (size > maxBytes - 4) throw new Error("tree broker sent an oversized frame");
      const payload = await streamBrokerRead(fd, size, signal);
      if (payload === undefined) throw new Error("tree broker closed during frame");
      const frame = new Uint8Array(size + 4);
      frame.set(header);
      frame.set(payload, 4);
      return frame;
    }
    const header = Buffer.alloc(4);
    let offset = 0;
    while (offset < header.length) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("tree broker aborted");
      try {
        const bytesRead = readSync(fd, header, offset, header.length - offset, null);
        if (bytesRead === 0) {
          if (offset === 0) return undefined;
          throw new Error("tree broker closed during frame header");
        }
        offset += bytesRead;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
          await waitForBrokerFd();
          continue;
        }
        throw error;
      }
    }
    const size = header.readUInt32BE(0);
    if (size > maxBytes - 4) throw new Error("tree broker sent an oversized frame");
    const frame = Buffer.alloc(size + 4);
    header.copy(frame);
    offset = 4;
    while (offset < frame.length) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("tree broker aborted");
      try {
        const bytesRead = readSync(fd, frame, offset, frame.length - offset, null);
        if (bytesRead <= 0) throw new Error("tree broker closed during frame");
        offset += bytesRead;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
          await waitForBrokerFd();
          continue;
        }
        throw error;
      }
    }
    return frame;
  };
  return operation();
}

function withAbort<T>(operation: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (signal === undefined) return operation;
  if (signal.aborted) {
    void operation.then(
      () => undefined,
      () => undefined,
    );
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(message));
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error(message));
    signal.addEventListener("abort", aborted, { once: true });
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

async function frameWrite(fd: BrokerEndpoint, frame: Uint8Array, signal?: AbortSignal): Promise<void> {
  if (typeof fd !== "number") {
    await withAbort(
      new Promise<void>((resolve, reject) => {
        fd.write(frame, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
      signal,
      "tree broker write aborted",
    );
    return;
  }
  for (let offset = 0; offset < frame.byteLength; ) {
    try {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("tree broker aborted");
      const bytesWritten = writeSync(fd, frame, offset, frame.byteLength - offset);
      if (bytesWritten <= 0) throw new Error("tree broker closed while writing");
      offset += bytesWritten;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
        await waitForBrokerFd();
        continue;
      }
      throw error;
    }
  }
}

export function boundedUtf8EvidenceChunkV1(
  bytes: Uint8Array,
  offset: number,
  length: number,
): Readonly<{ bytesRead: number; eof: boolean; text: string }> {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    offset > bytes.byteLength ||
    length < 1
  )
    throw new Error("native evidence chunk requires a valid byte range");
  if (offset === bytes.byteLength) return { bytesRead: 0, eof: true, text: "" };
  const requestedEnd = Math.min(bytes.byteLength, offset + length);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let end = requestedEnd; end > offset && requestedEnd - end <= 3; end -= 1) {
    try {
      return {
        bytesRead: end - offset,
        eof: end >= bytes.byteLength,
        text: decoder.decode(bytes.subarray(offset, end)),
      };
    } catch {
      // A valid UTF-8 scalar may straddle the requested byte boundary by at most three bytes.
    }
  }
  throw new Error("native evidence bytes are not valid boundary-aligned UTF-8");
}

async function stageReviewTreeFacts(root: string, snapshot: ReviewFactSnapshotV1): Promise<void> {
  await rm(root, { recursive: true, force: true });
  await mkdir(join(root, "files"), { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(join(root, "manifest.json"), canonicalizeJson(snapshot.manifest), { mode: 0o600 }),
    writeFile(join(root, "diff.patch"), snapshot.diff, { mode: 0o600 }),
    writeFile(join(root, "ci-summary.json"), canonicalizeJson(snapshot.ciSummary), { mode: 0o600 }),
    writeFile(join(root, "pr-metadata.json"), canonicalizeJson(snapshot.prMetadata), { mode: 0o600 }),
    ...(snapshot.intentProjection === undefined
      ? []
      : [
          writeFile(
            join(root, "intent-projection.json"),
            canonicalizeJson(snapshot.intentProjection as unknown as JsonValue),
            { mode: 0o600 },
          ),
        ]),
    writeFile(
      join(root, "coverage-authority.json"),
      canonicalizeJson(
        Object.fromEntries(
          REVIEW_TREE_LANES_V2.map((lane) => [lane, stagedCoverageAuthority(snapshot, lane)]),
        ) as unknown as JsonValue,
      ),
      { mode: 0o600 },
    ),
    writeFile(
      join(root, "receipt-ledgers.json"),
      canonicalizeJson(
        Object.fromEntries(
          REVIEW_TREE_LANES_V2.map((lane) => [lane, hostReceiptLedger(snapshot, lane)]),
        ) as unknown as JsonValue,
      ),
      { mode: 0o600 },
    ),
  ]);
  for (const [path, bytes] of snapshot.files) {
    const target = resolve(root, "files", path);
    if (relative(resolve(root, "files"), target).startsWith(".."))
      throw new Error("review fact path escaped the staged root");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { mode: 0o600 });
  }
}

function stagedCoverageAuthority(
  snapshot: ReviewFactSnapshotV1,
  lane: ReviewTreeLaneV2,
): Readonly<{ complete: true; missingCoverage: readonly []; receiptsDigest: string }> {
  return Object.freeze({
    complete: true,
    missingCoverage: [] as const,
    receiptsDigest: sha256Hex(canonicalizeJson(hostReceiptLedger(snapshot, lane))),
  });
}

/** Immutable, host-issued receipt references used by closed source evidence. */
function hostReceiptLedger(snapshot: ReviewFactSnapshotV1, lane: ReviewTreeLaneV2): JsonValue {
  const receipts: Array<Record<string, JsonValue>> = [];
  const append = (operation: string, bytes: Uint8Array, path?: string) => {
    const receipt = {
      sequence: receipts.length + 1,
      operation,
      snapshotDigest: snapshot.digest,
      offset: 0,
      bytesRead: bytes.byteLength,
      eof: true,
      ...(path === undefined ? {} : { path }),
      contentDigest: createHash("sha256").update(bytes).digest("hex"),
    } as Record<string, JsonValue>;
    receipts.push({ ...receipt, receiptDigest: sha256Hex(canonicalizeJson(receipt)) });
  };
  append("manifest", new TextEncoder().encode(canonicalizeJson(snapshot.manifest)));
  append("pr_metadata", new TextEncoder().encode(canonicalizeJson(snapshot.prMetadata)));
  append("ci_summary", new TextEncoder().encode(canonicalizeJson(snapshot.ciSummary)));
  append("read_diff", snapshot.diff);
  for (const [path, bytes] of [...snapshot.files.entries()].sort(([left], [right]) => left.localeCompare(right)))
    append("read_file", bytes, path);
  if (lane === "A1" && snapshot.intentProjection !== undefined)
    append(
      "intent_projection",
      new TextEncoder().encode(canonicalizeJson(snapshot.intentProjection as unknown as JsonValue)),
    );
  return Object.freeze({ schemaVersion: 1, receipts: Object.freeze(receipts) }) as unknown as JsonValue;
}

function wrapUpReceiptLedger(snapshot: ReviewFactSnapshotV1, phase: WrapUpPhase, repositories: Repositories, treeId: string): JsonValue {
  if (phase === "SUMMARY") {
    const laneLedger = hostReceiptLedger(snapshot, "A2") as { readonly receipts: readonly JsonValue[] };
    return { schemaVersion: 1, receipts: laneLedger.receipts.slice(0, 4) } as unknown as JsonValue;
  }
  return {
    schemaVersion: 1,
    laneArtifactDigests: Object.fromEntries(
      INDEPENDENT_LANES.map((lane) => {
        const document = repositories.getAcceptedLaneReviewDocument(treeId, lane);
        if (document === undefined) throw new Error(`accepted lane document ${lane} is unavailable`);
        return [lane, laneReviewDocumentDigest(document)];
      }),
    ),
    summaryArtifactDigest: (() => {
      const document = repositories.getAcceptedWrapUpDocument(treeId, "SUMMARY");
      if (document === undefined || document.phase !== "SUMMARY") throw new Error("accepted summary document is unavailable");
      return pullRequestSummaryDocumentDigest(document);
    })(),
  } as unknown as JsonValue;
}

type IndependentDocument = LaneReviewDocument | PullRequestSummaryDocument | NormalizedReviewDocument;
type IndependentSessionOutcome = Readonly<{
  readonly treeId: string;
  readonly sessionBindingId: string;
  readonly attemptId: string;
  readonly role: ReviewSessionRole;
  readonly lane?: IndependentLane;
  readonly phase?: WrapUpPhase;
  readonly sdkSessionId: string;
  readonly sdkSessionPath: string;
  readonly artifactDigest?: string;
  readonly document?: IndependentDocument;
  readonly exitCode: number;
  readonly cancelled: boolean;
  readonly failureClass?: string;
}>;

function independentDigest(value: JsonValue): string {
  return sha256Hex(canonicalizeJson(value));
}

function independentHeader(
  protocol: ReviewSessionProtocol,
  type: string,
  sdkSessionId?: string,
): Record<string, unknown> {
  return { ...protocol.frameHeader(type, sdkSessionId), type };
}

async function independentEvidence(
  repositories: Repositories,
  treeId: string,
  snapshot: ReviewFactSnapshotV1,
  frame: ReviewSessionEvidenceReadFrame,
  lane: IndependentLane | undefined,
  documentIndex: { value: number },
): Promise<Readonly<{ value: JsonValue; offset: number; bytesRead: number; eof: boolean; path?: string }>> {
  const metadata = (value: JsonValue) => ({
    value,
    offset: 0,
    bytesRead: Buffer.byteLength(canonicalizeJson(value), "utf8"),
    eof: true,
  });
  if (frame.operation === "manifest") return metadata(snapshot.manifest);
  if (frame.operation === "ci_summary") return metadata(snapshot.ciSummary);
  if (frame.operation === "pr_metadata") return metadata(snapshot.prMetadata);
  if (frame.operation === "intent_projection") {
    if (lane !== "A1" || snapshot.intentProjection === undefined)
      throw new Error("intent projection is restricted to lane A1");
    return metadata(snapshot.intentProjection as unknown as JsonValue);
  }
  if (frame.operation === "lane_documents") {
    const index = documentIndex.value++;
    if (index < INDEPENDENT_LANES.length) {
      const selected = repositories.getAcceptedLaneReviewDocument(treeId, INDEPENDENT_LANES[index]!);
      if (selected === undefined) throw new Error(`accepted lane document ${INDEPENDENT_LANES[index]} is unavailable`);
      const value = {
        kind: "LANE",
        lane: INDEPENDENT_LANES[index],
        document: selected,
        artifactDigest: laneReviewDocumentDigest(selected),
      } as unknown as JsonValue;
      return { value, offset: index, bytesRead: Buffer.byteLength(canonicalizeJson(value), "utf8"), eof: false };
    }
    if (index === INDEPENDENT_LANES.length) {
      const selected = repositories.getAcceptedWrapUpDocument(treeId, "SUMMARY");
      if (selected === undefined || selected.phase !== "SUMMARY")
        throw new Error("accepted summary document is unavailable");
      const value = {
        kind: "SUMMARY",
        document: selected,
        artifactDigest: pullRequestSummaryDocumentDigest(selected),
      } as unknown as JsonValue;
      return { value, offset: index, bytesRead: Buffer.byteLength(canonicalizeJson(value), "utf8"), eof: true };
    }
    return { value: { kind: "COMPLETE" }, offset: index, bytesRead: 0, eof: true };
  }
  if (frame.operation === "summary_document") {
    const selected = repositories.getAcceptedWrapUpDocument(treeId, "SUMMARY");
    if (selected === undefined || selected.phase !== "SUMMARY")
      throw new Error("accepted summary document is unavailable");
    return metadata({
      document: selected,
      artifactDigest: pullRequestSummaryDocumentDigest(selected),
    } as unknown as JsonValue);
  }
  const source =
    frame.operation === "read_diff"
      ? snapshot.diff
      : (() => {
          if (frame.path === undefined) throw new Error("file evidence path is missing");
          const bytes = snapshot.files.get(frame.path);
          if (bytes === undefined) throw new Error(`file evidence path is unavailable: ${frame.path}`);
          return bytes;
        })();
  const offset = frame.offset ?? 0;
  const requested = Math.min(
    frame.length ?? REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
    frame.operation === "read_file"
      ? REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES - 8_192
      : REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
  );
  if (offset >= source.byteLength)
    return {
      value: frame.operation === "read_file" ? ({ content: "", eof: true } as unknown as JsonValue) : "",
      offset: source.byteLength,
      bytesRead: 0,
      eof: true,
      ...(frame.path === undefined ? {} : { path: frame.path }),
    };
  const chunk = boundedUtf8EvidenceChunkV1(source, offset, requested);
  if (frame.operation === "read_file") {
    const path = frame.path!;
    const files = [...snapshot.files.entries()].sort(([left], [right]) => left.localeCompare(right));
    const fileIndex = files.findIndex(([candidate]) => candidate === path);
    if (fileIndex < 0) throw new Error(`file evidence path is unavailable: ${path}`);
    const ledger = hostReceiptLedger(snapshot, lane ?? "A2") as {
      readonly receipts: readonly { readonly receiptDigest: string }[];
    };
    if (chunk.bytesRead === 0)
      return {
        value: { content: "", eof: true } as unknown as JsonValue,
        offset,
        bytesRead: 0,
        eof: true,
        path,
      };
    const startLine = new TextDecoder().decode(source.subarray(0, offset)).split("\n").length;
    const endLine = startLine + Math.max(0, chunk.text.split("\n").length - 1);
    return {
      value: {
        content: chunk.text,
        sourceEvidence: {
          type: "exact_text",
          snapshotDigest: snapshot.digest,
          path,
          startByte: offset,
          endByte: offset + chunk.bytesRead,
          startLine,
          endLine,
          receiptSequence: fileIndex + 5,
          receiptDigest: ledger.receipts[fileIndex + 4]!.receiptDigest,
        },
      } as unknown as JsonValue,
      offset,
      bytesRead: chunk.bytesRead,
      eof: chunk.eof,
      path,
    };
  }
  return {
    value: chunk.text,
    offset,
    bytesRead: chunk.bytesRead,
    eof: chunk.eof,
    ...(frame.path === undefined ? {} : { path: frame.path }),
  };
}

async function runIndependentProductionTree(
  input: GjcProductionTreeLauncherInput,
): Promise<GjcProductionTreeLauncherResult> {
  if (input.tree.schemaVersion !== 2 || input.snapshot.digest !== input.tree.snapshotDigest)
    throw new Error("independent review tree exact-head identity mismatch");
  encodeReviewFactSnapshotV1(input.snapshot);
  if (!input.tree.leaseToken) throw new Error("independent review tree requires a live tree lease");
  const treeLeaseToken = input.tree.leaseToken;
  const treeLeaseEpoch = input.tree.leaseEpoch;
  const stateRoot = resolve(input.statePath);
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await ensureSharedSdkStateCapacity(stateRoot);
  await mkdir(resolve(input.factsPath), { recursive: true, mode: 0o700 });
  await stageReviewTreeFacts(input.factsPath, input.snapshot);
  const engineBindingDigest = input.tree.engineDigest;
  if (engineBindingDigest === undefined) throw new Error("independent review tree has no engine binding");
  const authorityDigest = input.tree.authorityDigest;
  const artifactStore = new ContentAddressedArtifactStore(
    process.env.PARANG_REVIEW_ARTIFACT_ROOT ?? join(dirname(stateRoot), "artifacts"),
  );
  const repositoryDigest = sha256Hex(input.tree.repositoryId);
  const launchSignal = input.signal;
  let requestSequence = 0;
  const independentState = input.repositories.getIndependentReviewTreeState(input.tree.id);
  if (independentState === "ADMITTED")
    input.repositories.transitionIndependentReviewTree({
      treeId: input.tree.id,
      treeLeaseToken,
      treeLeaseEpoch,
      from: "ADMITTED",
      to: "SNAPSHOT_READY",
    });
  const snapshotState = input.repositories.getIndependentReviewTreeState(input.tree.id);
  if (snapshotState === "SNAPSHOT_READY")
    input.repositories.transitionIndependentReviewTree({
      treeId: input.tree.id,
      treeLeaseToken,
      treeLeaseEpoch,
      from: "SNAPSHOT_READY",
      to: "REVIEWING",
    });

  const persistArtifact = (binding: ReviewSessionBinding, document: IndependentDocument): string => {
    const canonical =
      "phase" in document
        ? document.phase === "SUMMARY"
          ? encodePullRequestSummaryDocument(document)
          : encodeNormalizedReviewDocument(document)
        : encodeLaneReviewDocument(document);
    const digest =
      "phase" in document
        ? document.phase === "SUMMARY"
          ? pullRequestSummaryDocumentDigest(document)
          : normalizedReviewDocumentDigest(document)
        : laneReviewDocumentDigest(document);
    const group = binding.role === "LANE" ? "lanes" : "wrapup";
    const key = binding.role === "LANE" ? `${binding.lane}-${binding.attempt}` : `${binding.phase}-${binding.attempt}`;
    const receipt = artifactStore.putScoped(repositoryDigest, input.tree.id, group, key, canonical, digest);
    input.repositories.registerReviewArtifactFileReceipt({
      artifactDigest: digest,
      treeId: input.tree.id,
      repositoryId: input.tree.repositoryId,
      artifactKind: binding.role === "LANE" ? "LANE" : binding.phase!,
      relativePath: receipt.path.startsWith(artifactStore.root)
        ? receipt.path.slice(artifactStore.root.length + 1)
        : key,
      byteLength: receipt.bytes,
      createdAt: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    });
    return digest;
  };

  const runSessionAttempt = async (binding: ReviewSessionBinding): Promise<IndependentSessionOutcome> => {
    if (!binding.leaseToken) throw new Error("independent binding did not return a lease token");
    const sessionRoot = resolve(stateRoot, "sessions", `${binding.sessionBindingId}-${binding.attempt}`);
    createGjcReviewTreeStateRoot(sessionRoot);
    const sdkSessionPath = resolve(sessionRoot, "session.jsonl");
    if (!existsSync(sdkSessionPath)) {
      await writeFile(
        sdkSessionPath,
        `${JSON.stringify({
          type: "session",
          version: 5,
          id: binding.sdkSessionId,
          timestamp: new Date().toISOString(),
          cwd: "/state/workspace",
        })}\n`,
        { encoding: "utf8", mode: 0o600, flag: "wx" },
      );
    }
    const role = binding.role;
    const lane = binding.lane;
    const phase = binding.phase;
    const promptDigest = role === "LANE" ? LANE_REVIEW_PROMPT_DIGEST : WRAP_UP_PROMPT_DIGEST;
    const descriptorDigest = independentDigest({
      schemaVersion: 1,
      treeId: input.tree.id,
      sessionBindingId: binding.sessionBindingId,
      attemptId: binding.attemptId,
      role,
      ...(lane === undefined ? { phase: phase! } : { lane }),
      snapshotDigest: input.snapshot.digest,
      authorityDigest,
    });
    const receiptLedger =
      role === "LANE"
        ? hostReceiptLedger(input.snapshot, lane!)
        : wrapUpReceiptLedger(input.snapshot, phase!, input.repositories, input.tree.id);
    const receiptLedgerDigest = independentDigest(receiptLedger);
    if (role === "LANE")
      input.repositories.recordReviewTreeReceiptLedgerV1({
        treeId: input.tree.id,
        lane: lane!,
        attempt: binding.attempt,
        ledger: receiptLedger,
        ledgerDigest: receiptLedgerDigest,
      });
    const normalizationAuthority = (() => {
      if (phase !== "NORMALIZE") return undefined;
      const laneDocuments = Object.fromEntries(
        INDEPENDENT_LANES.map((selectedLane) => {
          const document = input.repositories.getAcceptedLaneReviewDocument(input.tree.id, selectedLane);
          if (document === undefined) throw new Error(`accepted lane document ${selectedLane} is unavailable`);
          return [selectedLane, document];
        }),
      ) as Record<IndependentLane, LaneReviewDocument>;
      const summaryDocument = input.repositories.getAcceptedWrapUpDocument(input.tree.id, "SUMMARY");
      if (summaryDocument === undefined || summaryDocument.phase !== "SUMMARY")
        throw new Error("accepted summary document is unavailable");
      const laneArtifactDigests = Object.fromEntries(
        INDEPENDENT_LANES.map((selectedLane) => [selectedLane, laneReviewDocumentDigest(laneDocuments[selectedLane])]),
      ) as Record<IndependentLane, string>;
      const summaryArtifactDigest = pullRequestSummaryDocumentDigest(summaryDocument);
      const rawFindings = INDEPENDENT_LANES.flatMap((selectedLane) =>
        laneDocuments[selectedLane].findings.map((finding, index) => ({
          lane: selectedLane,
          rawFindingId: hostRawFindingIdV1(
            input.tree.id,
            input.snapshot.digest,
            selectedLane,
            index,
            finding,
          ),
          finding,
        })),
      );
      const normalizedFindings = rawFindings.map(({ lane: sourceRole, rawFindingId, finding }) => ({
        schemaVersion: 1 as const,
        findingId: independentDigest({ treeId: input.tree.id, rawFindingId } as unknown as JsonValue),
        originRawFindingIds: [rawFindingId],
        targetId: finding.targetId,
        action: finding.action,
        severity: finding.severity,
        title: finding.title,
        explanation: finding.explanation,
        evidence: finding.evidence,
        evidenceDigest: independentDigest(finding.evidence as unknown as JsonValue),
        sourceRoles: [sourceRole],
        adjudicationReasonCode: "host_evidence_preserved",
      }));
      const dispositions = rawFindings.map(({ rawFindingId }) => ({
        rawFindingId,
        disposition: "preserve" as const,
        reason: "Host preserved the evidence-bound lane finding.",
      }));
      const limitations = INDEPENDENT_LANES.flatMap((selectedLane) => laneDocuments[selectedLane].limitations);
      return {
        summaryArtifactDigest,
        laneArtifactDigests,
        dispositions,
        limitations,
        normalizedFindings,
        rawEvidenceDigest: independentDigest(rawFindings as unknown as JsonValue),
        laneSetDigest: independentDigest(laneArtifactDigests as unknown as JsonValue),
        summaryDigest: summaryArtifactDigest,
        finalEvidenceDigest: reviewFinalEvidenceDigestV2(input.tree.id, engineBindingDigest, normalizedFindings),
      };
    })();
    const connectionId = randomUUID();
    const connectionEpoch = binding.leaseEpoch;
    const sessionInput: ReviewSessionWorkerInput = {
      treeId: input.tree.id,
      sessionBindingId: binding.sessionBindingId,
      role,
      ...(lane === undefined ? { phase: phase! } : { lane }),
      repositoryId: input.tree.repositoryId,
      pullRequestNumber: input.tree.pullRequestNumber,
      headSha: input.tree.headSha,
      baseSha: input.tree.baseSha,
      snapshotDigest: input.snapshot.digest,
      authorityDigest,
      attemptId: binding.attemptId,
      descriptorDigest,
      promptDigest,
      engineBindingDigest,
      inputSetDigest: binding.inputSetDigest,
      receiptLedgerDigest,
      ...(normalizationAuthority === undefined ? {} : { normalizationAuthority }),
      leaseEpoch: binding.leaseEpoch,
      sdkSessionPath: "/state/session.jsonl",
      sdkSessionId: binding.sdkSessionId,
      brokerFd: REVIEW_SESSION_BROKER_FD,
      connectionId,
      connectionEpoch,
      worktreePath: "/state/workspace",
    };
    let acceptedDocument: IndependentDocument | undefined;
    let acceptedArtifactDigest: string | undefined;
    let childPid: number | undefined;
    let sdkSessionIdObserved = binding.sdkSessionId;
    const documentIndex = { value: 0 };
    const brokerLifecycle = async (child: GjcReviewTreeSandboxProcess): Promise<void> => {
      childPid = child.pid;
      input.onWorkerStarted?.(child.pid);
      const endpoint = child.stdio[REVIEW_SESSION_BROKER_FD] as BrokerEndpoint | undefined;
      if (endpoint === undefined) throw new Error("independent session has no authenticated fd-3 endpoint");
      const protocol = new ReviewSessionProtocol({
        treeId: input.tree.id,
        sessionBindingId: binding.sessionBindingId,
        attemptId: binding.attemptId,
        descriptorDigest,
        role,
        ...(lane === undefined ? { phase: phase! } : { lane }),
        connectionId,
        connectionEpoch,
      });
      const challenge = {
        ...independentHeader(protocol, "challenge"),
        sequence: 0,
        snapshotDigest: input.snapshot.digest,
        authorityDigest,
        nonce: sha256Hex(randomUUID()),
      } as unknown as ReviewSessionChallengeFrame;
      await frameWrite(endpoint, protocol.encode(challenge), launchSignal);
      const responseBytes = await frameRead(endpoint, REVIEW_SESSION_MAX_FRAME_BYTES, launchSignal);
      if (responseBytes === undefined) throw new Error("independent session closed during challenge");
      const response = protocol.accept(responseBytes);
      if (response.type !== "challenge_response") throw new Error("independent session challenge response is invalid");
      if (response.nonce !== challenge.nonce) throw new Error("independent session challenge nonce is invalid");
      const readyBytes = await frameRead(endpoint, REVIEW_SESSION_MAX_FRAME_BYTES, launchSignal);
      if (readyBytes === undefined) throw new Error("independent session closed before SDK binding");
      const ready = protocol.accept(readyBytes);
      if (ready.type !== "session_ready") throw new Error("independent session did not bind its SDK identity");
      sdkSessionIdObserved = ready.sdkSessionId;
      const authenticated = new ReviewSessionProtocol({
        treeId: input.tree.id,
        sessionBindingId: binding.sessionBindingId,
        attemptId: binding.attemptId,
        descriptorDigest,
        role,
        ...(lane === undefined ? { phase: phase! } : { lane }),
        connectionId,
        connectionEpoch,
        sdkSessionId: ready.sdkSessionId,
      });
      await frameWrite(
        endpoint,
        authenticated.encode({
          ...independentHeader(authenticated, "session_ready_ack", ready.sdkSessionId),
          sequence: 3,
          sdkSessionId: ready.sdkSessionId,
          snapshotDigest: input.snapshot.digest,
          authorityDigest,
          limitsDigest: independentDigest(authenticated.limits as unknown as JsonValue),
        } as unknown as ReviewSessionFrame),
        launchSignal,
      );
      for (;;) {
        const bytes = await frameRead(endpoint, authenticated.limits.maxFrameBytes, launchSignal);
        if (bytes === undefined) {
          if (acceptedDocument !== undefined) return;
          throw new Error("independent session closed without a document");
        }
        const frame = authenticated.accept(bytes);
        authenticated.release(bytes.byteLength);
        if (frame.type === "heartbeat") {
          const renewal = input.repositories.renewIndependentReviewLease({
            treeId: input.tree.id,
            treeLeaseToken,
            treeLeaseEpoch,
          });
          if (renewal.outcome !== "renewed") throw new Error(`independent review lease ${renewal.outcome}`);
          await frameWrite(
            endpoint,
            authenticated.encode({
              ...independentHeader(authenticated, "heartbeat_ack", ready.sdkSessionId),
              leaseEpoch: frame.leaseEpoch,
              counter: frame.counter,
            } as unknown as ReviewSessionFrame),
            launchSignal,
          );
          continue;
        }
        if (frame.type === "heartbeat_ack") continue;
        if (frame.type === "session_cancel") throw new Error(`independent session cancelled: ${frame.cause}`);
        if (frame.type === "model_request") {
          const model = frame as ReviewSessionModelRequestFrame;
          const modelRequestId = ++requestSequence;
          let eventSequence = 0;
          let reason: "stop" | "length" | "tool_use" | "error" | "cancelled" = "stop";
          try {
            for await (const event of input.modelTransport.stream({
              allocationId: binding.sessionBindingId,
              generation: input.tree.id,
              snapshotDigest: input.snapshot.digest,
              protocolSessionId: ready.sdkSessionId,
              protocolTaskId: binding.attemptId,
              requestId: modelRequestId,
              context: model.context,
              maxTokens: model.maxTokens,
              signal: launchSignal ?? new AbortController().signal,
            })) {
              const safeEvent = sanitizeHostModelEvent(event);
              await frameWrite(
                endpoint,
                authenticated.encode({
                  ...independentHeader(authenticated, "model_event", ready.sdkSessionId),
                  requestId: model.requestId,
                  event: safeEvent,
                  eventSequence: eventSequence++,
                } as unknown as ReviewSessionFrame),
                launchSignal,
              );
              if (
                safeEvent !== null &&
                typeof safeEvent === "object" &&
                !Array.isArray(safeEvent) &&
                (safeEvent as Record<string, unknown>).type === "error"
              ) {
                reason = "error";
                break;
              }
            }
          } catch (error) {
            new StructuredLogger().error("independent model transport failed", {
              component: "independent_model_transport",
              error,
              treeId: input.tree.id,
              sessionBindingId: binding.sessionBindingId,
            });
            reason = "error";
          }
          await frameWrite(
            endpoint,
            authenticated.encode({
              ...independentHeader(authenticated, "model_end", ready.sdkSessionId),
              requestId: model.requestId,
              reason,
            } as unknown as ReviewSessionFrame),
            launchSignal,
          );
          continue;
        }
        if (frame.type === "evidence_read") {
          const evidence = await independentEvidence(
            input.repositories,
            input.tree.id,
            input.snapshot,
            frame as ReviewSessionEvidenceReadFrame,
            lane,
            documentIndex,
          );
          await frameWrite(
            endpoint,
            authenticated.encode({
              ...independentHeader(authenticated, "evidence_result", ready.sdkSessionId),
              requestId: frame.requestId,
              operation: frame.operation,
              resultDigest: independentDigest(evidence.value),
              value: evidence.value,
              offset: evidence.offset,
              bytesRead: evidence.bytesRead,
              eof: evidence.eof,
              ...(evidence.path === undefined ? {} : { path: evidence.path }),
            } as unknown as ReviewSessionFrame),
            launchSignal,
          );
          continue;
        }
        if (frame.type === "document_submit") {
          const submitted = frame.document;
          const canonical = canonicalizeJson(submitted);
          const document =
            role === "LANE"
              ? decodeLaneReviewDocument(canonical)
              : phase === "SUMMARY"
                ? decodePullRequestSummaryDocument(canonical)
                : decodeNormalizedReviewDocument(canonical);
          const artifactDigest = persistArtifact(binding, document as IndependentDocument);
          if (role === "LANE") {
            input.repositories.checkpointLaneReviewDocument({
              treeId: input.tree.id,
              sessionBindingId: binding.sessionBindingId,
              treeLeaseToken,
              treeLeaseEpoch,
              leaseToken: binding.leaseToken,
              leaseEpoch: binding.leaseEpoch,
              document: document as LaneReviewDocument,
              artifactDigest,
            });
          } else {
            input.repositories.checkpointWrapUpArtifact({
              treeId: input.tree.id,
              sessionBindingId: binding.sessionBindingId,
              treeLeaseToken,
              treeLeaseEpoch,
              leaseToken: binding.leaseToken,
              leaseEpoch: binding.leaseEpoch,
              phase: phase!,
              document: document as PullRequestSummaryDocument | NormalizedReviewDocument,
              artifactDigest,
            });
          }
          acceptedDocument = document as IndependentDocument;
          acceptedArtifactDigest = artifactDigest;
          await frameWrite(
            endpoint,
            authenticated.encode({
              ...independentHeader(authenticated, "document_ack", ready.sdkSessionId),
              requestId: frame.requestId,
              documentDigest: frame.documentDigest,
              artifactDigest: acceptedArtifactDigest,
            } as unknown as ReviewSessionFrame),
            launchSignal,
          );
          continue;
        }
        throw new Error(`unexpected independent session frame ${frame.type}`);
      }
    };
    try {
      if (input.workerBundle !== undefined) await verifyGjcProductionTreeWorkerBundle(input.workerBundle);
      const workerRootPath = input.workerBundle?.rootPath;
      const result = await runGjcReviewTreeSandbox(
        {
          treeId: input.tree.id,
          authorityTuple: {
            authorityDigest,
            repositoryId: input.tree.repositoryId,
            pullRequestNumber: input.tree.pullRequestNumber,
            headSha: input.tree.headSha,
            baseSha: input.tree.baseSha,
            presetId: input.tree.presetId,
            reviewConfigId: input.tree.reviewConfigId,
            ...(input.tree.policyDigest === undefined ? {} : { policyDigest: input.tree.policyDigest }),
          },
          snapshotDigest: input.snapshot.digest,
          readOnlyWorktreePath: input.worktreePath,
          readOnlyFactsPath: input.factsPath,
          writableSdkStatePath: sessionRoot,
          brokerFd: REVIEW_SESSION_BROKER_FD,
          limits: input.limits ?? GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2,
          ...(input.bwrapPath === undefined ? {} : { bwrapPath: input.bwrapPath }),
          workerPath: input.workerBundle?.entryPath ?? input.workerPath,
          ...(workerRootPath === undefined ? {} : { workerRootPath }),
          runtimePaths: [resolveGjcProductionBunPath(), "/usr", "/bin", "/lib", "/lib64"],
          workerArgs: [JSON.stringify(sessionInput)],
          ...(input.spawn === undefined ? {} : { spawn: input.spawn }),
          brokerLifecycle,
          ...(launchSignal === undefined ? {} : { signal: launchSignal }),
          timeoutMs: input.timeoutMs ?? GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2.treeLifetimeMs,
        },
        input.spawn,
      );
      return {
        treeId: input.tree.id,
        sessionBindingId: binding.sessionBindingId,
        attemptId: binding.attemptId,
        role,
        ...(lane === undefined ? { phase: phase! } : { lane }),
        sdkSessionId: sdkSessionIdObserved,
        sdkSessionPath,
        ...(acceptedArtifactDigest === undefined ? {} : { artifactDigest: acceptedArtifactDigest }),
        ...(acceptedDocument === undefined ? {} : { document: acceptedDocument }),
        exitCode: result.exitCode,
        cancelled: result.cancelled,
      };
    } finally {
      if (childPid !== undefined) input.onWorkerExited?.(childPid);
    }
  };

  const runSession = async (
    request: Parameters<Repositories["allocateReviewSessionBinding"]>[0],
  ): Promise<IndependentSessionOutcome> => {
    let binding = input.repositories.allocateReviewSessionBinding(request);
    for (;;) {
      if (binding.state === "FAILED") {
        const replacement = input.repositories.retryReviewSessionBinding({
          treeId: input.tree.id,
          sessionBindingId: binding.sessionBindingId,
          treeLeaseToken,
          treeLeaseEpoch,
          leaseToken: binding.leaseToken,
          leaseEpoch: binding.leaseEpoch,
        });
        if (replacement === undefined)
          return {
            treeId: input.tree.id,
            sessionBindingId: binding.sessionBindingId,
            attemptId: binding.attemptId,
            role: binding.role,
            ...(binding.lane === undefined ? { phase: binding.phase! } : { lane: binding.lane }),
            sdkSessionId: binding.sdkSessionId,
            sdkSessionPath: resolve(stateRoot, "sessions", `${binding.sessionBindingId}-${binding.attempt}`),
            exitCode: 1,
            cancelled: false,
            ...(binding.failureClass === undefined ? {} : { failureClass: binding.failureClass }),
          };
        binding = replacement;
        continue;
      }
      if (binding.state === "SUCCEEDED" && binding.artifactDigest !== undefined) {
        const document =
          binding.role === "LANE"
            ? input.repositories.getAcceptedLaneReviewDocument(input.tree.id, binding.lane!)
            : input.repositories.getAcceptedWrapUpDocument(input.tree.id, binding.phase!);
        if (document === undefined) throw new Error("successful review session binding has no accepted document");
        return {
          treeId: input.tree.id,
          sessionBindingId: binding.sessionBindingId,
          attemptId: binding.attemptId,
          role: binding.role,
          ...(binding.lane === undefined ? { phase: binding.phase! } : { lane: binding.lane }),
          sdkSessionId: binding.sdkSessionId,
          sdkSessionPath: resolve(stateRoot, "sessions", `${binding.sessionBindingId}-${binding.attempt}`),
          artifactDigest: binding.artifactDigest,
          document,
          exitCode: 0,
          cancelled: false,
        };
      }
      try {
        binding = input.repositories.startReviewSessionBinding({
          treeId: input.tree.id,
          sessionBindingId: binding.sessionBindingId,
          treeLeaseToken,
          treeLeaseEpoch,
          leaseToken: binding.leaseToken,
          leaseEpoch: binding.leaseEpoch,
        });
      } catch (error) {
        const raced = input.repositories.getReviewSessionBinding(binding.sessionBindingId);
        if (raced?.state !== "SUCCEEDED" || raced.artifactDigest === undefined) throw error;
        binding = raced;
        continue;
      }
      input.repositories.appendAudit(
        input.tree.repositoryId,
        "review.independent.session_started",
        binding.sessionBindingId,
        {
          treeId: input.tree.id,
          role: binding.role,
          ...(binding.lane === undefined ? { phase: binding.phase! } : { lane: binding.lane }),
          attempt: binding.attempt,
        },
      );
      try {
        const outcome = await runSessionAttempt(binding);
        input.repositories.appendAudit(
          input.tree.repositoryId,
          "review.independent.session_finished",
          binding.sessionBindingId,
          {
            treeId: input.tree.id,
            role: binding.role,
            status: outcome.exitCode === 0 && !outcome.cancelled ? "SUCCEEDED" : "FAILED",
            ...(outcome.artifactDigest === undefined ? {} : { artifactDigest: outcome.artifactDigest }),
          },
        );
        return outcome;
      } catch (error) {
        const checkpointed = input.repositories.getReviewSessionBinding(binding.sessionBindingId);
        if (checkpointed?.state === "SUCCEEDED" && checkpointed.artifactDigest !== undefined) {
          const document =
            checkpointed.role === "LANE"
              ? input.repositories.getAcceptedLaneReviewDocument(input.tree.id, checkpointed.lane!)
              : input.repositories.getAcceptedWrapUpDocument(input.tree.id, checkpointed.phase!);
          if (document !== undefined)
            return {
              treeId: input.tree.id,
              sessionBindingId: checkpointed.sessionBindingId,
              attemptId: checkpointed.attemptId,
              role: checkpointed.role,
              ...(checkpointed.lane === undefined ? { phase: checkpointed.phase! } : { lane: checkpointed.lane }),
              sdkSessionId: checkpointed.sdkSessionId,
              sdkSessionPath: resolve(
                stateRoot,
                "sessions",
                `${checkpointed.sessionBindingId}-${checkpointed.attempt}`,
              ),
              artifactDigest: checkpointed.artifactDigest,
              document,
              exitCode: 0,
              cancelled: false,
            };
        }
        const failureMessage = error instanceof Error ? error.message : "independent_session_failed";
        let failed: ReviewSessionBinding;
        try {
          failed = input.repositories.failReviewSessionBinding({
            treeId: input.tree.id,
            sessionBindingId: binding.sessionBindingId,
            treeLeaseToken,
            treeLeaseEpoch,
            leaseToken: binding.leaseToken,
            leaseEpoch: binding.leaseEpoch,
            status: "FAILED",
            failureClass: failureMessage.slice(0, 256),
          });
        } catch (failureError) {
          const raced = input.repositories.getReviewSessionBinding(binding.sessionBindingId);
          if (raced?.state !== "SUCCEEDED" || raced.artifactDigest === undefined) throw failureError;
          const document =
            raced.role === "LANE"
              ? input.repositories.getAcceptedLaneReviewDocument(input.tree.id, raced.lane!)
              : input.repositories.getAcceptedWrapUpDocument(input.tree.id, raced.phase!);
          if (document === undefined) throw failureError;
          return {
            treeId: input.tree.id,
            sessionBindingId: raced.sessionBindingId,
            attemptId: raced.attemptId,
            role: raced.role,
            ...(raced.lane === undefined ? { phase: raced.phase! } : { lane: raced.lane }),
            sdkSessionId: raced.sdkSessionId,
            sdkSessionPath: resolve(stateRoot, "sessions", `${raced.sessionBindingId}-${raced.attempt}`),
            artifactDigest: raced.artifactDigest,
            document,
            exitCode: 0,
            cancelled: false,
          };
        }
        const retryable = /(?:process_lost|timed? out|timeout|ECONNRESET|connection reset|lease_expired|ended without one accepted review document|worker arguments are invalid|not valid JSON|review document proposal|normalized finding|normalization must|must be a SHA-256 digest|source evidence|receipt digest must|fact path|path (?:is )?unavailable)/i.test(
          failureMessage,
        );
        const replacement =
          failed.state === "FAILED" && retryable
            ? input.repositories.retryReviewSessionBinding({
                treeId: input.tree.id,
                sessionBindingId: failed.sessionBindingId,
                treeLeaseToken,
                treeLeaseEpoch,
                leaseToken: binding.leaseToken,
                leaseEpoch: binding.leaseEpoch,
              })
            : undefined;
        if (replacement === undefined)
          return {
            treeId: input.tree.id,
            sessionBindingId: failed.sessionBindingId,
            attemptId: failed.attemptId,
            role: failed.role,
            ...(failed.lane === undefined ? { phase: failed.phase! } : { lane: failed.lane }),
            sdkSessionId: failed.sdkSessionId,
            sdkSessionPath: resolve(stateRoot, "sessions", `${failed.sessionBindingId}-${failed.attempt}`),
            exitCode: 1,
            cancelled: false,
            ...(failed.failureClass === undefined ? {} : { failureClass: failed.failureClass }),
          };
        binding = replacement;
      }
    }
  };

  const baseRequest = {
    treeId: input.tree.id,
    treeLeaseToken,
    treeLeaseEpoch,
    repositoryId: input.tree.repositoryId,
    pullRequestNumber: input.tree.pullRequestNumber,
    headSha: input.tree.headSha,
    baseSha: input.tree.baseSha,
    snapshotDigest: input.snapshot.digest,
    engineBindingDigest,
    ...(input.timeoutMs === undefined ? {} : { leaseMs: input.timeoutMs }),
  } as const;
  const laneRequests = INDEPENDENT_LANES.map((lane) => ({
    ...baseRequest,
    role: "LANE" as const,
    lane,
    statePathDigest: independentDigest({ treeId: input.tree.id, role: "LANE", lane }),
    promptDigest: LANE_REVIEW_PROMPT_DIGEST,
    inputSetDigest: independentDigest({ treeId: input.tree.id, snapshotDigest: input.snapshot.digest, lane }),
  }));
  const summaryRequest = {
    ...baseRequest,
    role: "WRAPUP" as const,
    phase: "SUMMARY" as const,
    statePathDigest: independentDigest({ treeId: input.tree.id, role: "WRAPUP", phase: "SUMMARY" }),
    promptDigest: WRAP_UP_PROMPT_DIGEST,
    inputSetDigest: independentDigest({
      treeId: input.tree.id,
      snapshotDigest: input.snapshot.digest,
      phase: "SUMMARY",
    }),
  };
  const sessions = await Promise.all([
    ...laneRequests.map((request) => runSession(request)),
    runSession(summaryRequest),
  ]);
  const lanes = sessions.filter(
    (session): session is IndependentSessionOutcome & { readonly role: "LANE"; readonly lane: IndependentLane } =>
      session.role === "LANE" && session.lane !== undefined,
  );
  const summary = sessions.find((session) => session.role === "WRAPUP" && session.phase === "SUMMARY");
  if (
    lanes.length !== INDEPENDENT_LANES.length ||
    lanes.some((lane) => lane.document === undefined) ||
    summary?.document === undefined
  ) {
    throw new Error("independent review tree lacks five accepted lanes and a summary");
  }
  const normalizeInputSet = independentDigest({
    summaryArtifactDigest: summary.artifactDigest!,
    laneArtifactDigests: Object.fromEntries(
      lanes.map((lane) => [lane.lane, lane.artifactDigest]),
    ) as unknown as JsonValue,
  });
  const normalizeRequest = {
    ...baseRequest,
    role: "WRAPUP" as const,
    phase: "NORMALIZE" as const,
    statePathDigest: independentDigest({ treeId: input.tree.id, role: "WRAPUP", phase: "NORMALIZE" }),
    promptDigest: WRAP_UP_PROMPT_DIGEST,
    inputSetDigest: normalizeInputSet,
  };
  const normalized = await runSession(normalizeRequest);
  if (
    normalized.document === undefined ||
    !("phase" in normalized.document) ||
    normalized.document.phase !== "NORMALIZE" ||
    normalized.artifactDigest === undefined
  )
    throw new Error("independent normalization did not produce a document");
  const normalizedDocument = normalized.document as NormalizedReviewDocument;
  const finalEvidenceDigest = reviewFinalEvidenceDigestV2(
    input.tree.id,
    engineBindingDigest,
    normalizedDocument.normalizedFindings,
  );
  if (finalEvidenceDigest !== normalizedDocument.finalEvidenceDigest)
    throw new Error("host final evidence digest does not match normalized document");
  const verdict = deriveFinalVerdictV1(normalizedDocument.normalizedFindings);
  const recovery = {
    schemaVersion: 2,
    tree: input.tree,
    acceptedArtifacts: [],
    currentAttempts: [],
    remainingAttempts: { A1: 0, A2: 0, A3: 0, A4: 0, A5: 0 },
    synthesis: null,
    publication: null,
    lastDurableSequences: [],
    engineBindingDigest,
    finalEvidenceDigest,
  } as unknown as TreeRecoverySnapshotV2;
  return {
    tree: input.repositories.readReviewAgentTreeV2(input.tree.id) ?? input.tree,
    recovery,
    independentSessions: Object.freeze([...sessions, normalized]),
    normalizedDocument,
    finalFindings: normalizedDocument.normalizedFindings,
    verdict: verdict.overall,
    acceptedSynthesisDigest: normalized.artifactDigest,
    exitCode: 0,
  };
}

/** Launches independently bound lane and wrap-up sessions for one exact-head tree. */
export async function runGjcProductionTree(
  input: GjcProductionTreeLauncherInput,
): Promise<GjcProductionTreeLauncherResult> {
  return runIndependentProductionTree(input);
}

export const createGjcProductionTreeLauncher = runGjcProductionTree;
export const launchGjcProductionTree = runGjcProductionTree;
