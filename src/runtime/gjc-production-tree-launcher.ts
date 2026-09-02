import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, read, readFileSync, realpathSync, write, writeSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import {
  GJC_REVIEW_TREE_BROKER_FD_V2,
  GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2,
  GjcReviewTreeProtocolV2,
  parseReviewTreeFrameV2,
  type ReviewTreeFrameV2,
  type ReviewTreeModelCancelFrameV2,
  type ReviewTreeModelRequestFrameV2,
  type TreeProtocolLimitsV2,
} from "../providers/gjc-review-tree-protocol.js";
import type { Repositories } from "../storage/repositories.js";
import {
  type AttemptDescriptorV2,
  type FindingAdjudicationV1,
  type HostLaneArtifactV3,
  MAX_REVIEW_TREE_CANDIDATE_BYTES_V2,
  MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2,
  MAX_REVIEW_TREE_FINDINGS_V2,
  MAX_REVIEW_TREE_LIMITATIONS_V2,
  MAX_REVIEW_TREE_TEXT_BYTES_V2,
  type PublicationDescriptionIdentityInput,
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  REVIEW_TREE_LANES_V2,
  type ReviewAgentTreeV2,
  type ReviewTreeAdjudicationRequestV1,
  type ReviewTreeLaneV2,
  type ReviewTreeSynthesisCandidateV2,
  type SourceEvidenceV1,
  type TreeRecoverySnapshotV2,
} from "../storage/repository-types.js";
import { acceptFindingAdjudicationsV1, reviewFinalEvidenceDigestV2 } from "../storage/repository-work.js";
import type { ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";
import {
  GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2,
  GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2,
  type LaneSemanticResultV1,
} from "./gjc-review-tree-worker.js";

export const GJC_PRODUCTION_TREE_LAUNCHER_IMPLEMENTATION_DIGEST_V1 = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);

const PERMITTED_BUN_ROOTS = ["/usr/", "/bin/", "/lib/", "/lib64/", "/opt/", "/run/user/"] as const;
const WORKER_BUNDLE_DIRECTORY = "worker-bundles";
const WORKER_BUNDLE_FILENAME = "tree-worker.js";
const MAX_WORKER_BUNDLE_BYTES = 128 * 1024 * 1024;
const MAX_WORKER_BUNDLE_AGGREGATE_BYTES = 512 * 1024 * 1024;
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
  let holder:
    | { stdin: { end(): void }; exited: Promise<number>; kill(): void }
    | undefined;
  try {
    const active = spawn("flock", ["-x", "-w", "2", lockPath, "/bin/sh", "-c", "printf ready; cat >/dev/null"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (active.stdin === null || active.stdout === null)
      throw new Error("native custody quota lock did not expose its process streams");
    const activeExited = new Promise<number>((resolve, reject) => {
      active.once("error", reject);
      active.once("close", (code, signal) =>
        resolve(code ?? (signal === "SIGTERM" ? 143 : signal === "SIGKILL" ? 137 : -1)),
      );
    });
    holder = {
      stdin: active.stdin,
      exited: activeExited,
      kill: () => active.kill(),
    };
    const ready = await new Promise<string>((resolve, reject) => {
      active.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString()));
      active.stdout!.once("error", reject);
      active.once("close", () => resolve(""));
    });
    if (ready !== "ready") {
      active.stdin.end();
      await activeExited;
      throw new Error("native custody quota lock is unavailable");
    }
    return async () => {
      try {
        active.stdin.end();
        await activeExited;
      } finally {
        releaseLocal();
      }
    };
  } catch (error) {
    if (holder !== undefined) {
      try {
        holder.stdin.end();
        holder.kill();
        await holder.exited;
      } catch {
        /* best-effort teardown before releasing the local queue */
      }
    }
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

async function releaseSharedSdkStateCapacity(statePath: string): Promise<void> {
  const root = resolve(statePath);
  const sharedRoot = dirname(root);
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedRoot);
  try {
    await rm(join(sharedRoot, CUSTODY_RESERVATION_DIRECTORY, sha256Hex(root)), { force: true });
  } finally {
    await releaseQuotaLock();
  }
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

/** Hashes the complete private SDK state tree without following symlinks. */
export async function digestPrivateGjcSdkState(statePath: string, expectedMasterSessionId: string): Promise<string> {
  const root = resolve(statePath);
  const uid = process.getuid?.();
  const entries: Array<Readonly<{ path: string; kind: "file" | "directory"; digest?: string }>> = [];
  let totalBytes = 0;
  const visit = async (path: string, relativePath: string): Promise<void> => {
    const stats = await lstat(path);
    if (
      stats.isSymbolicLink() ||
      (uid !== undefined && stats.uid !== uid) ||
      (relativePath.length === 0 && (stats.mode & 0o077) !== 0)
    )
      throw new Error("SDK state is not private");
    if (entries.length >= 10_000) throw new Error("SDK state contains too many entries");
    if (entries.length > 0 && entries.length % 64 === 0)
      await new Promise<void>((resolve) => setImmediate(resolve));
    if (stats.isDirectory()) {
      entries.push({ path: relativePath, kind: "directory" });
      const names = await readdir(path);
      for (const name of names.sort()) {
        if (relativePath.length === 0 && name === WORKER_BUNDLE_DIRECTORY) continue;
        await visit(join(path, name), relativePath.length === 0 ? name : `${relativePath}/${name}`);
      }
      return;
    }
    if (!stats.isFile()) throw new Error("SDK state contains a non-regular file");
    totalBytes += stats.size;
    if (totalBytes > 67_108_864) throw new Error("SDK state exceeds the custody byte bound");
    entries.push({
      path: relativePath,
      kind: "file",
      digest: createHash("sha256")
        .update(await readFile(path))
        .digest("hex"),
    });
  };
  await visit(root, "");
  const session = await readFile(join(root, "master-session.jsonl"), "utf8");
  const firstLine = session.split("\n", 1)[0];
  const record =
    firstLine === undefined
      ? undefined
      : (JSON.parse(firstLine) as { id?: unknown; type?: unknown; version?: unknown });
  if (record?.type !== "session" || record.version !== 5 || record.id !== expectedMasterSessionId)
    throw new Error("SDK master session is incompatible");
  return sha256Hex(canonicalizeJson({ schemaVersion: 1, entries } as unknown as JsonValue));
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
    const aggregateBytes = await boundedDirectoryBytes(bundleRoot, MAX_WORKER_BUNDLE_AGGREGATE_BYTES);
    const sharedBytes = await projectedSharedCustodyBytes(sharedCustodyRoot);
    const addedBytes = totalBytes + Buffer.byteLength(manifestText, "utf8");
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

/**
 * Install the only agent definition that the isolated SDK may discover.
 *
 * The exact-head worktree is a read-only mount.  Agent discovery therefore
 * lives below the dedicated writable SDK state root instead of creating (or
 * validating) a project `.gjc` directory in the source tree.
 */
async function provisionReviewLaneAgentDefinition(sdkStatePath: string): Promise<void> {
  const serviceAgentRoot = resolve(sdkStatePath, "service-agent");
  const sdkAgentRoot = resolve(serviceAgentRoot, "agent");
  const agentsDir = resolve(sdkAgentRoot, "agents");
  const definitionPath = resolve(agentsDir, "review-lane.md");
  for (const directory of [serviceAgentRoot, sdkAgentRoot, agentsDir]) {
    try {
      const stats = await lstat(directory);
      const uid = process.getuid?.();
      if (
        stats.isSymbolicLink() ||
        !stats.isDirectory() ||
        (uid !== undefined && stats.uid !== uid) ||
        (stats.mode & 0o077) !== 0
      )
        throw new Error("review-lane service agent root is not a private directory");
    } catch (error) {
      if (!(error instanceof Error) || !((error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }
  }
  try {
    const stats = await lstat(definitionPath);
    const uid = process.getuid?.();
    if (stats.isSymbolicLink() || !stats.isFile() || (uid !== undefined && stats.uid !== uid))
      throw new Error("review-lane agent definition is not a private regular file");
    const existing = await readFile(definitionPath, "utf8");
    if (existing !== GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2) {
      const replacement = resolve(agentsDir, `.review-lane-${randomUUID()}.tmp`);
      await writeFile(replacement, GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2, {
        encoding: "utf8",
        mode: 0o400,
        flag: "wx",
      });
      await rename(replacement, definitionPath);
    }
  } catch (error) {
    if (!(error instanceof Error) || !((error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
    try {
      await writeFile(definitionPath, GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2, {
        encoding: "utf8",
        mode: 0o444,
        flag: "wx",
      });
    } catch (writeError) {
      if (!(writeError instanceof Error) || !((writeError as NodeJS.ErrnoException).code === "EEXIST"))
        throw writeError;
      const existing = await readFile(definitionPath, "utf8");
      if (existing !== GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2)
        throw new Error("review-lane agent definition conflicts with the service-owned catalog");
    }
  }
  await chmod(definitionPath, 0o444);
}

/** Establishes the complete private initial SDK state before custody admission. */
export async function prepareGjcProductionTreeSdkState(statePath: string, masterSessionId: string): Promise<void> {
  const root = resolve(statePath);
  const sharedCustodyRoot = dirname(root);
  const existed = existsSync(root);
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedCustodyRoot);
  let reservationCreated = false;
  try {
    reservationCreated = await reserveSharedSdkStateCapacity(sharedCustodyRoot, root);
    createGjcReviewTreeStateRoot(root);
    const masterSessionFile = resolve(root, "master-session.jsonl");
    if (!existsSync(masterSessionFile)) {
      await writeFile(
        masterSessionFile,
        `${JSON.stringify({ type: "session", version: 5, id: masterSessionId, timestamp: new Date().toISOString(), cwd: "/workspace" })}\n`,
        { encoding: "utf8", mode: 0o600, flag: "wx" },
      );
    }
    await provisionReviewLaneAgentDefinition(root);
    await digestPrivateGjcSdkState(root, masterSessionId);
    await projectedSharedCustodyBytes(sharedCustodyRoot);
  } catch (error) {
    if (!existed) await rm(root, { recursive: true, force: true });
    if (reservationCreated)
      await rm(join(sharedCustodyRoot, CUSTODY_RESERVATION_DIRECTORY, sha256Hex(root)), { force: true });
    throw error;
  } finally {
    await releaseQuotaLock();
  }
}

async function verifySharedGjcCustodyBound(statePath: string): Promise<void> {
  const sharedCustodyRoot = dirname(resolve(statePath));
  const releaseQuotaLock = await acquireCustodyQuotaLock(sharedCustodyRoot);
  try {
    await projectedSharedCustodyBytes(sharedCustodyRoot);
  } finally {
    await releaseQuotaLock();
  }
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
  GjcReviewTreeSandboxLifecycleError,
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

const readAsync = promisify(read);
const writeAsync = promisify(write);
const BROKER_FD_BACKOFF_MS = 100;

const waitForBrokerFd = (): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, BROKER_FD_BACKOFF_MS));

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
  /** Immutable owner/launch fence registered by production before spawn. */
  readonly custody?: Readonly<{
    readonly launchId: string;
    readonly masterSessionId: string;
    readonly ownerJobId: string;
    readonly ownerClaimToken: string;
    readonly ownerClaimEpoch: string;
    readonly evidenceEpoch: string;
    /** Present only for repair: forbids initialization and seals state at spawn. */
    readonly expectedStateDigest?: string;
  }>;
}

export interface GjcProductionTreeLauncherResult {
  readonly tree: ReviewAgentTreeV2;
  readonly recovery: TreeRecoverySnapshotV2;
  readonly masterSessionId?: string;
  readonly masterSessionFile: string;
  readonly candidate?: ReviewTreeSynthesisCandidateV2;
  readonly acceptedSynthesisDigest?: string;
  readonly publicationIntentId?: string;
  readonly exitCode: number;
  readonly reconciliation?: ReturnType<Repositories["reconcileReviewTreeWorkerExitV2"]>;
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

function streamBrokerEndpoint(fd: number): StreamBrokerEndpoint {
  const worker = new Worker(new URL("./broker-fd-worker.ts", import.meta.url).href);
  const buffered: Uint8Array[] = [];
  const waiting: Array<{
    resolve(value: IteratorResult<Uint8Array>): void;
    reject(error: Error): void;
  }> = [];
  let closed = false;
  const finish = (error?: Error): void => {
    if (closed) return;
    closed = true;
    for (const waiter of waiting.splice(0))
      if (error === undefined) waiter.resolve({ done: true, value: undefined });
      else waiter.reject(error);
  };
  worker.onmessage = (event: MessageEvent<{ type: "data" | "end" | "error"; value?: Uint8Array; message?: string }>) => {
    if (event.data.type === "data" && event.data.value !== undefined) {
      const waiter = waiting.shift();
      if (waiter === undefined) buffered.push(event.data.value);
      else waiter.resolve({ done: false, value: event.data.value });
    } else {
      finish(event.data.type === "error" ? new Error(event.data.message ?? "tree broker read failed") : undefined);
    }
  };
  worker.onerror = (event) => finish(event.error ?? new Error(event.message));
  worker.postMessage(fd);
  const iterator: AsyncIterator<Uint8Array> = {
    next: () => {
      const value = buffered.shift();
      if (value !== undefined) return Promise.resolve({ done: false, value });
      if (closed) return Promise.resolve({ done: true, value: undefined });
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
  };
  return {
    write: (chunk, callback) => {
      try {
        for (let offset = 0; offset < chunk.byteLength; )
          offset += writeSync(fd, chunk, offset, chunk.byteLength - offset);
        callback();
      } catch (error) {
        callback(error instanceof Error ? error : new Error(String(error)));
      }
      return true;
    },
    [Symbol.asyncIterator]: () => iterator,
    close: () => {
      finish();
      void worker.terminate();
      try {
        closeSync(fd);
      } catch {}
    },
  };
}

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
        const result = await withAbort(
          readAsync(fd, header, offset, header.length - offset, null),
          signal,
          "tree broker read aborted",
        );
        if (result.bytesRead === 0) {
          if (offset === 0) return undefined;
          throw new Error("tree broker closed during frame header");
        }
        offset += result.bytesRead;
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
        const result = await withAbort(
          readAsync(fd, frame, offset, frame.length - offset, null),
          signal,
          "tree broker read aborted",
        );
        if (result.bytesRead <= 0) throw new Error("tree broker closed during frame");
        offset += result.bytesRead;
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
    const aborted = (): void =>
      reject(signal.reason instanceof Error ? signal.reason : new Error(message));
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
      const result = await withAbort(
        writeAsync(fd, frame, offset, frame.byteLength - offset, null),
        signal,
        "tree broker write aborted",
      );
      if (result.bytesWritten <= 0) throw new Error("tree broker closed while writing");
      offset += result.bytesWritten;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
        await waitForBrokerFd();
        continue;
      }
      throw error;
    }
  }
}

class SynthesisCandidateError extends Error {}

function boundedCandidate(value: unknown): ReviewTreeSynthesisCandidateV2 {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new SynthesisCandidateError("native synthesis candidate must be an object");
  const candidate = value as Record<string, unknown>;
  if (
    Object.keys(candidate).sort().join(",") !==
    "acceptedAdjudicationDigest,axisVerdicts,coverage,engineBindingDigest,evidenceDigest,finalEvidenceDigest,findings,limitations,summary"
  )
    throw new SynthesisCandidateError("native synthesis candidate is malformed");
  if (
    typeof candidate.summary !== "string" ||
    candidate.summary.length === 0 ||
    Buffer.byteLength(candidate.summary, "utf8") > MAX_REVIEW_TREE_TEXT_BYTES_V2 ||
    !Array.isArray(candidate.findings) ||
    candidate.findings.length > MAX_REVIEW_TREE_FINDINGS_V2 ||
    !Array.isArray(candidate.limitations) ||
    candidate.limitations.length > MAX_REVIEW_TREE_LIMITATIONS_V2 ||
    typeof candidate.coverage !== "object" ||
    candidate.coverage === null ||
    Array.isArray(candidate.coverage) ||
    typeof candidate.axisVerdicts !== "object" ||
    candidate.axisVerdicts === null ||
    Array.isArray(candidate.axisVerdicts) ||
    [
      candidate.evidenceDigest,
      candidate.acceptedAdjudicationDigest,
      candidate.finalEvidenceDigest,
      candidate.engineBindingDigest,
    ].some((digest) => typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
  )
    throw new SynthesisCandidateError("native synthesis candidate is malformed");
  if (
    Buffer.byteLength(canonicalizeJson(candidate as unknown as JsonValue), "utf8") >
      MAX_REVIEW_TREE_CANDIDATE_BYTES_V2 ||
    Buffer.byteLength(canonicalizeJson(candidate.findings as unknown as JsonValue[]), "utf8") >
      MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2 * 4
  )
    throw new SynthesisCandidateError("native synthesis candidate is too large");
  const coverage = candidate.coverage as Record<string, unknown>;
  const axisVerdicts = candidate.axisVerdicts as Record<string, unknown>;
  if (
    Object.keys(coverage).sort().join(",") !== REVIEW_TREE_LANES_V2.join(",") ||
    Object.keys(axisVerdicts).sort().join(",") !== REVIEW_TREE_LANES_V2.join(",")
  )
    throw new SynthesisCandidateError("native synthesis candidate lane maps are malformed");
  for (const lane of REVIEW_TREE_LANES_V2) {
    if (
      typeof coverage[lane] !== "string" ||
      coverage[lane].length === 0 ||
      Buffer.byteLength(coverage[lane], "utf8") > 2_000 ||
      (axisVerdicts[lane] !== "APPROVED" && axisVerdicts[lane] !== "CHANGES_REQUESTED")
    )
      throw new SynthesisCandidateError("native synthesis candidate lane maps are malformed");
  }
  for (const limitation of candidate.limitations)
    if (typeof limitation !== "string" || limitation.length === 0 || Buffer.byteLength(limitation, "utf8") > 1_000)
      throw new SynthesisCandidateError("native synthesis candidate limitations are malformed");
  return candidate as unknown as ReviewTreeSynthesisCandidateV2;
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

function snapshotValue(
  snapshot: ReviewFactSnapshotV1,
  lane: ReviewTreeLaneV2,
  operation: string,
  path: string | undefined,
  offset: number | undefined,
  length: number | undefined,
): JsonValue {
  if (operation === "manifest") return snapshot.manifest;
  if (operation === "ci_summary") return snapshot.ciSummary;
  if (operation === "pr_metadata") return snapshot.prMetadata;
  if (operation === "intent_projection") {
    if (lane !== "A1" || snapshot.intentProjection === undefined)
      throw new Error("intent projection is restricted to A1");
    return snapshot.intentProjection as unknown as JsonValue;
  }
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset! < 0 ||
    length! < 1 ||
    length! > 1_000_000
  )
    throw new Error("native evidence read requires a bounded range");
  const bytes = operation === "read_diff" ? snapshot.diff : snapshot.files.get(path ?? "");
  if (bytes === undefined)
    return { available: false, path: path ?? "", encoding: "utf8", offset: offset!, bytesRead: 0, eof: true, text: "" };
  const chunk = boundedUtf8EvidenceChunkV1(bytes, offset!, length!);
  return {
    available: true,
    ...(path === undefined ? {} : { path }),
    encoding: "utf8",
    offset: offset!,
    ...chunk,
  };
}

type NativeLaneEvidenceCoverageV1 = {
  manifestRead: boolean;
  metadataRead: boolean;
  ciRead: boolean;
  intentRead: boolean;
  nextDiffOffset: number;
  diffComplete: boolean;
  fileReads: Array<{ path: string; offset: number; end: number }>;
};

function newNativeLaneEvidenceCoverageV1(): NativeLaneEvidenceCoverageV1 {
  return {
    manifestRead: false,
    metadataRead: false,
    ciRead: false,
    intentRead: false,
    nextDiffOffset: 0,
    diffComplete: false,
    fileReads: [],
  };
}

function observeNativeLaneEvidenceReadV1(
  state: NativeLaneEvidenceCoverageV1,
  operation: string,
  value: JsonValue,
): void {
  if (operation === "manifest") state.manifestRead = true;
  else if (operation === "pr_metadata") state.metadataRead = true;
  else if (operation === "ci_summary") state.ciRead = true;
  else if (operation === "intent_projection") state.intentRead = true;
  else if (operation === "read_diff" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const result = value as Record<string, JsonValue>;
    if (
      result.available === true &&
      result.offset === state.nextDiffOffset &&
      typeof result.bytesRead === "number" &&
      Number.isSafeInteger(result.bytesRead) &&
      result.bytesRead >= 0
    ) {
      state.nextDiffOffset += result.bytesRead;
      if (result.eof === true) state.diffComplete = true;
    }
  } else if (operation === "read_file" && value !== null && typeof value === "object" && !Array.isArray(value)) {
    const result = value as Record<string, JsonValue>;
    if (
      result.available === true &&
      typeof result.path === "string" &&
      typeof result.offset === "number" &&
      Number.isSafeInteger(result.offset) &&
      result.offset >= 0 &&
      typeof result.bytesRead === "number" &&
      Number.isSafeInteger(result.bytesRead) &&
      result.bytesRead > 0
    )
      state.fileReads.push({
        path: result.path,
        offset: result.offset,
        end: result.offset + result.bytesRead,
      });
  }
}

export function exactTextEvidenceObservedInFileReadsV1(
  fileReads: readonly { readonly path: string; readonly offset: number; readonly end: number }[],
  evidence: Readonly<{ readonly path: string; readonly startByte: number; readonly endByte: number }>,
): boolean {
  return fileReads.some(
    (read) =>
      read.path === evidence.path &&
      read.offset <= evidence.startByte &&
      read.end >= evidence.endByte &&
      evidence.endByte > evidence.startByte,
  );
}

function nativeLaneFindingFileReadsObservedV1(
  state: NativeLaneEvidenceCoverageV1 | undefined,
  semantic: LaneSemanticResultV1,
): boolean {
  const exactTextEvidence = (
    evidence: SourceEvidenceV1,
  ): readonly Extract<SourceEvidenceV1, { type: "exact_text" }>[] => {
    if (evidence.type === "exact_text") return [evidence];
    if (evidence.type === "repository_plus_policy") return exactTextEvidence(evidence.repository);
    if (evidence.type === "intent_plus_implementation" && evidence.implementation.type !== "host_policy")
      return exactTextEvidence(evidence.implementation);
    return [];
  };
  return [...semantic.findings.map((finding) => finding.evidence), semantic.conclusion.evidence]
    .flatMap(exactTextEvidence)
    .every((evidence) => {
      if (evidence.type !== "exact_text") return true;
      return state !== undefined && exactTextEvidenceObservedInFileReadsV1(state.fileReads, evidence);
    });
}

function nativeLaneEvidenceCoverageCompleteV1(
  state: NativeLaneEvidenceCoverageV1 | undefined,
  lane: ReviewTreeLaneV2,
  snapshot: ReviewFactSnapshotV1,
): boolean {
  return (
    state?.manifestRead === true &&
    state.metadataRead &&
    state.ciRead &&
    state.diffComplete &&
    state.nextDiffOffset === snapshot.diff.byteLength &&
    (lane !== "A1" || snapshot.intentProjection === undefined || state.intentRead)
  );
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

function childIdentity(frame: ReviewTreeFrameV2): {
  readonly treeId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly childSessionId: string;
  readonly taskId: string;
} {
  if (frame.type !== "child_lifecycle") throw new Error("native tree frame is not child-scoped");
  if (frame.event === "allocated") throw new Error("allocated lifecycle has no child identity");
  if (frame.childSessionId === undefined || frame.taskId === undefined)
    throw new Error("native child lifecycle identity is incomplete");
  return {
    treeId: frame.treeAuthorityId,
    attemptId: frame.attemptId,
    descriptorDigest: frame.descriptorDigest,
    childSessionId: frame.childSessionId,
    taskId: frame.taskId,
  };
}

function adjudicationsJson(adjudications: readonly FindingAdjudicationV1[]): JsonValue {
  return adjudications.map((adjudication) => ({
    schemaVersion: adjudication.schemaVersion,
    findingId: adjudication.findingId,
    disposition: adjudication.disposition,
    ...(adjudication.finalSeverity === undefined ? {} : { finalSeverity: adjudication.finalSeverity }),
    reasonCode: adjudication.reasonCode,
    rationale: adjudication.rationale,
  }));
}

export function projectHostAdjudicationRequestV1(request: ReviewTreeAdjudicationRequestV1): JsonValue {
  return {
    laneConclusions: request.laneConclusions,
    validatedFindings: request.validatedFindings,
    limitations: request.limitations,
    excerpts: request.excerpts,
  } as unknown as JsonValue;
}

/**
 * Launches one PR-scoped native master tree. All allocation, recovery,
 * checkpoint, synthesis and publication-intent authority remains in the host
 * repository; the sandbox only exchanges authenticated v2 frames.
 */
export async function runGjcProductionTree(
  input: GjcProductionTreeLauncherInput,
): Promise<GjcProductionTreeLauncherResult> {
  if (input.tree.schemaVersion !== 2 || input.snapshot.digest !== input.tree.snapshotDigest)
    throw new Error("native tree launcher exact-head identity mismatch");
  if (!input.tree.leaseToken) throw new Error("native tree launcher requires a live tree lease");
  const statePath = resolve(input.tree.statePath ?? input.statePath);
  const masterSessionFile = resolve(statePath, "master-session.jsonl");
  let leaseToken = input.tree.leaseToken;
  let leaseEpoch = input.tree.leaseEpoch;
  const launchLease = input.repositories.renewReviewAgentTreeLeaseV2(input.tree.id, leaseToken, leaseEpoch, 300_000);
  if (!launchLease.leaseToken) throw new Error("native tree launcher initial lease renewal failed");
  leaseToken = launchLease.leaseToken;
  leaseEpoch = launchLease.leaseEpoch;
  if (input.tree.masterSessionId !== undefined) {
    if (input.custody?.expectedStateDigest === undefined)
      await prepareGjcProductionTreeSdkState(statePath, input.tree.masterSessionId);
    else {
      await ensureSharedSdkStateCapacity(statePath);
      if ((await digestPrivateGjcSdkState(statePath, input.tree.masterSessionId)) !== input.custody.expectedStateDigest)
        throw new Error("repair SDK state changed after custody preflight");
    }
  }
  const productionBunPath = resolveGjcProductionBunPath();
  const workerBundle = input.workerBundle ?? (await buildGjcProductionTreeWorkerBundle(input.workerPath, statePath));
  await verifyGjcProductionTreeWorkerBundle(workerBundle);
  const renewedTree = input.repositories.renewReviewAgentTreeLeaseV2(input.tree.id, leaseToken, leaseEpoch, 300_000);
  if (!renewedTree.leaseToken) throw new Error("native tree launcher lease renewal failed");
  leaseToken = renewedTree.leaseToken;
  leaseEpoch = renewedTree.leaseEpoch;
  await stageReviewTreeFacts(input.factsPath, input.snapshot);
  const connectionId = randomUUID();
  const connectionEpoch = input.tree.leaseEpoch;
  let brokerFd: BrokerEndpoint | undefined;
  let protocol: GjcReviewTreeProtocolV2 | undefined;
  let masterSessionId: string | undefined;
  let candidate: ReviewTreeSynthesisCandidateV2 | undefined;
  let acceptedSynthesisDigest: string | undefined;
  let publicationIntentId: string | undefined;
  const descriptors = new Map<ReviewTreeLaneV2, AttemptDescriptorV2>();
  const terminalObservations = new Map<string, Extract<ReviewTreeFrameV2, { readonly type: "terminal_observation" }>>();
  const permitByAttempt = new Map<string, string>();
  const evidenceCoverageByAttempt = new Map<string, NativeLaneEvidenceCoverageV1>();
  const modelAborters = new Map<string, AbortController>();
  const modelTasks = new Set<Promise<void>>();
  const modelEventSequences = new Map<string, number>();
  const outboundSequences = new Map<string, number>();
  let sendQueue: Promise<void> = Promise.resolve();
  let requestCounter = 0;
  let totalModelRequests = 0;
  let totalModelEvents = 0;
  let totalModelBytes = 0;
  let workerPid: number | undefined;
  let reconciliation: ReturnType<Repositories["reconcileReviewTreeWorkerExitV2"]> | undefined;
  let reconciled = false;
  const observed = (
    streamId: string,
    sequence: number,
    kind: "protocol" | "irc" | "worker_launch" | "worker_exit",
    payload: unknown,
  ): void => {
    if (input.custody === undefined) return;
    input.repositories.appendReviewTreeObservedEventV2({
      treeId: input.tree.id,
      launchId: input.custody.launchId,
      streamId,
      sequence,
      kind,
      payloadDigest: sha256Hex(canonicalizeJson(payload as JsonValue)),
    });
  };
  const reconcileExit = async (
    exitCode: number,
    detail: unknown,
    forceOwnerConfirmation = false,
  ): Promise<void> => {
    if (reconciled || input.custody === undefined) return;
    reconciled = true;
    // The sandbox process has terminated before its promise resolves or throws.
    // Seal the exact resulting private state before durable exit reconciliation.
    await verifySharedGjcCustodyBound(statePath);
    const stateDigest = await digestPrivateGjcSdkState(statePath, input.custody.masterSessionId);
    const receiptDigest = sha256Hex(
      canonicalizeJson({
        schemaVersion: 1,
        treeId: input.tree.id,
        launchId: input.custody.launchId,
        statePath,
        masterSessionId: input.custody.masterSessionId,
        custodyVersion: 1,
        stateDigest,
      }),
    );
    input.repositories.recordReviewTreeStateCustodyReceiptV1({
      treeId: input.tree.id,
      launchId: input.custody.launchId,
      statePath,
      masterSessionId: input.custody.masterSessionId,
      custodyVersion: 1,
      stateDigest,
      receiptDigest,
    });
    const tree = input.repositories.readReviewAgentTreeV2(input.tree.id);
    const recovery = input.repositories.readReviewTreeRecoverySnapshotV2(input.tree.id);
    const interruptedFinalAdjudication =
      recovery.adjudication?.state === "ALLOCATED" &&
      recovery.adjudication.attempt >= REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1;
    const outcome =
      tree?.state === "COMPLETED"
        ? "completed"
        : tree?.state === "FINALIZING"
          ? "publication_fenced"
          : forceOwnerConfirmation ||
              (recovery.ownerConfirmation !== null && recovery.ownerConfirmation !== undefined) ||
              interruptedFinalAdjudication
            ? "owner_confirmation"
            : tree?.state === "CANCELLED"
              ? "owner_confirmation"
              : exitCode === 0
                ? "failed"
                : input.signal?.aborted === true
                  ? "aborted"
                  : "failed";
    reconciliation = input.repositories.reconcileReviewTreeWorkerExitV2({
      treeId: input.tree.id,
      launchId: input.custody.launchId,
      masterSessionId: input.custody.masterSessionId,
      ownerJobId: input.custody.ownerJobId,
      ownerClaimToken: input.custody.ownerClaimToken,
      ownerClaimEpoch: input.custody.ownerClaimEpoch,
      evidenceEpoch: input.custody.evidenceEpoch,
      leaseToken,
      leaseEpoch,
      outcome,
      exitCode,
      detailDigest: sha256Hex(canonicalizeJson(detail as JsonValue)),
      idempotencyKey: `worker-exit:${input.tree.id}:${input.custody.launchId}`,
    });
    if (["terminal_completed", "owner_confirmation", "failed"].includes(reconciliation.kind))
      await reclaimTerminalGjcSdkState(statePath);
    else if (reconciliation.kind !== "continuation_assigned" && reconciliation.kind !== "stale_exit")
      await releaseSharedSdkStateCapacity(statePath);
  };

  const hostFrame = (frame: Record<string, unknown>): Uint8Array => {
    if (!protocol) throw new Error("native tree protocol is not initialized");
    const streamId = String(frame.streamId);
    const type = String(frame.type);
    const fixed =
      type === "challenge" ||
      type === "challenge_response" ||
      type === "session_ready" ||
      type === "session_ready_ack" ||
      type === "recovery_snapshot";
    const sequence = fixed ? Number(frame.sequence) : (outboundSequences.get(streamId) ?? 0);
    const encoded = protocol.encode({ ...frame, sequence } as ReviewTreeFrameV2);
    if (!fixed) outboundSequences.set(streamId, sequence + 1);
    else outboundSequences.set(streamId, Math.max(outboundSequences.get(streamId) ?? 0, sequence + 1));
    return encoded;
  };
  const send = async (frame: Record<string, unknown>): Promise<void> => {
    const operation = sendQueue.then(async () => {
      if (brokerFd === undefined) throw new Error("native tree broker is closed");
      const streamId = String(frame.streamId);
      const encoded = hostFrame(frame);
      try {
        await frameWrite(brokerFd, encoded, input.signal);
      } finally {
        protocol?.sequencer.release(streamId, encoded.byteLength);
      }
    });
    sendQueue = operation.catch(() => {});
    return await operation;
  };
  const recover = (): TreeRecoverySnapshotV2 => input.repositories.readReviewTreeRecoverySnapshotV2(input.tree.id);

  const brokerLifecycle = async (child: GjcReviewTreeSandboxProcess): Promise<void> => {
    workerPid = child.pid;
    input.onWorkerStarted?.(child.pid);
    observed("control", 0, "worker_launch", { pid: child.pid, connectionId, connectionEpoch });
    const brokerValue = child.stdio[GJC_REVIEW_TREE_BROKER_FD_V2] as unknown;
    brokerFd =
      typeof brokerValue === "number"
        ? Number.isSafeInteger(brokerValue) && brokerValue >= GJC_REVIEW_TREE_BROKER_FD_V2
          ? streamBrokerEndpoint(brokerValue)
          : undefined
        : brokerValue !== null &&
            typeof brokerValue === "object" &&
            "write" in brokerValue &&
            Symbol.asyncIterator in brokerValue
          ? (brokerValue as StreamBrokerEndpoint)
          : undefined;
    if (
      brokerFd === undefined
    )
      throw new Error("native tree sandbox did not expose the parent broker endpoint for child FD-3");
    const endpoint = brokerFd;
    try {
    protocol = new GjcReviewTreeProtocolV2({
      treeAuthorityId: input.tree.id,
      connectionId,
      connectionEpoch,
      ...(input.limits === undefined ? {} : { limits: input.limits }),
    });
    const challenge = GjcReviewTreeProtocolV2.challenge({
      treeAuthorityId: input.tree.id,
      connectionId,
      connectionEpoch,
      authorityDigest: input.tree.authorityDigest,
      snapshotDigest: input.tree.snapshotDigest,
      ...(input.limits === undefined ? {} : { limits: input.limits }),
    });
    const encodedChallenge = protocol.encode(challenge);
    try {
      await frameWrite(brokerFd, encodedChallenge, input.signal);
    } finally {
      protocol.sequencer.release("control", encodedChallenge.byteLength);
    }
    const responseBytes = await frameRead(brokerFd, protocol.limits.maxFrameBytes, input.signal);
    if (!responseBytes) throw new Error("native tree worker closed before challenge response");
    const response = protocol.decode(responseBytes);
    protocol.sequencer.release(response.streamId, responseBytes.byteLength);
    if (response.type !== "challenge_response")
      throw new Error("native tree worker returned an invalid challenge response");
    GjcReviewTreeProtocolV2.verifyChallengeResponse(challenge, response);
    const readyBytes = await frameRead(brokerFd, protocol.limits.maxFrameBytes, input.signal);
    if (!readyBytes) throw new Error("native tree worker closed before session binding");
    const ready = protocol.decode(readyBytes);
    protocol.sequencer.release(ready.streamId, readyBytes.byteLength);
    if (ready.type !== "session_ready") throw new Error("native tree worker did not bind a master session");
    masterSessionId = ready.sdkMasterSessionId;
    const bound =
      input.tree.masterSessionId === undefined
        ? input.repositories.bindReviewAgentTreeMasterV2({
            treeId: input.tree.id,
            masterSessionId,
            statePath,
            leaseToken,
            leaseEpoch,
          })
        : input.tree.masterSessionId === masterSessionId
          ? input.tree
          : input.repositories.recoverExpiredReviewAgentTreeMasterV2({
              treeId: input.tree.id,
              masterSessionId,
              statePath,
              leaseToken,
              leaseEpoch,
            });
    if (!bound.leaseToken) throw new Error("native tree master recovery did not return a lease token");
    leaseToken = bound.leaseToken;
    leaseEpoch = bound.leaseEpoch;
    await send({
      version: 2,
      type: "session_ready_ack",
      treeAuthorityId: input.tree.id,
      connectionId,
      connectionEpoch,
      streamId: "control",
      sequence: 3,
      sdkMasterSessionId: masterSessionId,
      authorityDigest: bound.authorityDigest,
      snapshotDigest: bound.snapshotDigest,
      limitsDigest: sha256Hex(canonicalizeJson(protocol.limits as unknown as JsonValue)),
    });
    const recovery = recover();
    // Seed the host-side descriptor fence before a resumed master relaunches
    // recovered lanes. A durable SDK task may replay without another batch
    // request; only descriptors in this authoritative snapshot are admitted.
    for (const attempt of recovery.currentAttempts) descriptors.set(attempt.descriptor.lane, attempt.descriptor);
    const sandboxRecovery = JSON.parse(
      JSON.stringify(recovery, (key, value) => (key === "leaseToken" || key === "statePath" ? undefined : value)),
    ) as TreeRecoverySnapshotV2;
    await send({
      version: 2,
      type: "recovery_snapshot",
      treeAuthorityId: input.tree.id,
      connectionId,
      connectionEpoch,
      streamId: "control",
      sequence: 4,
      sdkMasterSessionId: masterSessionId,
      priorConnectionEpoch: input.tree.leaseEpoch,
      snapshot: sandboxRecovery,
    });

    for (;;) {
      const bytes = await frameRead(brokerFd, protocol.limits.maxFrameBytes, input.signal);
      if (!bytes) return;
      const incoming = parseReviewTreeFrameV2(bytes);
      if (
        (incoming.type === "model_request" && incoming.role !== "master") ||
        (incoming.type === "child_lifecycle" && incoming.event !== "allocated")
      ) {
        if (
          incoming.lane === undefined ||
          incoming.attemptId === undefined ||
          incoming.childSessionId === undefined ||
          incoming.taskId === undefined ||
          incoming.descriptorDigest === undefined
        )
          throw new Error("native child frame is missing its route identity");
        const descriptor = descriptors.get(incoming.lane);
        if (
          !descriptor ||
          descriptor.attemptId !== incoming.attemptId ||
          descriptor.descriptorDigest !== incoming.descriptorDigest
        )
          throw new Error("native child frame does not match its host descriptor");
        const route = {
          lane: incoming.lane,
          attemptId: incoming.attemptId,
          childSessionId: incoming.childSessionId,
          taskId: incoming.taskId,
          descriptorDigest: incoming.descriptorDigest,
        };
        try {
          protocol.registerStreamRoute(route);
        } catch (error) {
          if (descriptor.attempt <= 1) throw error;
          protocol.replaceStreamRoute(route);
        }
      }
      const frame = protocol.decode(bytes);
      protocol.sequencer.release(frame.streamId, bytes.byteLength);
      observed(frame.streamId, frame.sequence, "protocol", frame);
      if (frame.type === "heartbeat") {
        const heartbeatTree = input.repositories.readReviewAgentTreeV2(input.tree.id);
        if (heartbeatTree === undefined) throw new Error("native tree disappeared during heartbeat");
        if (
          heartbeatTree.state === "ADMITTED" ||
          heartbeatTree.state === "RUNNING" ||
          heartbeatTree.state === "SYNTHESIS_READY" ||
          heartbeatTree.state === "SYNTHESIZING"
        ) {
          input.repositories.renewReviewAgentTreeLeaseV2(input.tree.id, leaseToken, leaseEpoch);
        } else if (heartbeatTree.state !== "FINALIZING" && heartbeatTree.state !== "COMPLETED") {
          throw new Error("native tree heartbeat reached a terminal failed authority");
        }
        await send({
          version: 2,
          type: "heartbeat_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: frame.streamId,
          sequence: frame.sequence,
          sdkMasterSessionId: masterSessionId,
          leaseEpoch,
          counter: frame.counter,
        });
        continue;
      }
      if (frame.type === "recovery_snapshot") {
        await send({
          version: 2,
          type: "recovery_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "control",
          sequence: 5,
          sdkMasterSessionId: masterSessionId,
          priorConnectionEpoch: frame.priorConnectionEpoch,
          lastDurableSequences: recover().lastDurableSequences,
        });
        continue;
      }
      if (frame.type === "model_request") {
        const request = frame as ReviewTreeModelRequestFrameV2;
        if (modelAborters.has(request.requestId))
          throw new Error("native model request replayed an active request identity");
        if (
          modelAborters.size >= protocol.limits.maxConcurrentModelRequests ||
          totalModelRequests >= protocol.limits.maxModelRequestsPerTree
        ) {
          await send({
            version: 2,
            type: "model_end",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: request.streamId,
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            requestId: request.requestId,
            reason: "error",
          });
          continue;
        }
        const aborter = new AbortController();
        modelAborters.set(request.requestId, aborter);
        totalModelRequests += 1;
        const numericRequestId = requestCounter++;
        const modelTask = (async () => {
          try {
            let requestEvents = 0;
            let requestBytes = 0;
            for await (const event of input.modelTransport.stream({
              allocationId: request.attemptId ?? input.tree.id,
              generation: input.tree.id,
              snapshotDigest: input.tree.snapshotDigest,
              protocolSessionId: connectionId,
              protocolTaskId: request.taskId ?? masterSessionId!,
              requestId: numericRequestId,
              context: request.context,
              maxTokens: request.maxTokens,
              signal: AbortSignal.any([
                input.signal ?? new AbortController().signal,
                aborter.signal,
                AbortSignal.timeout(protocol.limits.modelRequestTimeoutMs),
              ]),
            })) {
              const sanitized = sanitizeHostModelEvent(event);
              const eventBytes = Buffer.byteLength(canonicalizeJson(sanitized as JsonValue));
              requestEvents += 1;
              requestBytes += eventBytes;
              totalModelEvents += 1;
              totalModelBytes += eventBytes;
              if (
                requestEvents > protocol.limits.maxModelEventsPerRequest ||
                requestBytes > protocol.limits.maxModelBytesPerRequest ||
                totalModelEvents > protocol.limits.maxModelEventsPerTree ||
                totalModelBytes > protocol.limits.maxModelBytesPerTree
              ) {
                aborter.abort();
                throw new Error("native model event budget exceeded");
              }
              const eventSequence = modelEventSequences.get(request.requestId) ?? 0;
              modelEventSequences.set(request.requestId, eventSequence + 1);
              await send({
                version: 2,
                type: "model_event",
                treeAuthorityId: input.tree.id,
                connectionId,
                connectionEpoch,
                streamId: request.streamId,
                sequence: 0,
                sdkMasterSessionId: masterSessionId,
                requestId: request.requestId,
                event: sanitized,
                eventSequence,
              });
              // Broker transports may replay buffered events with immediately
              // resolved promises. Yield a timer turn so custody heartbeats and
              // the repair lifetime watchdog cannot be starved by that burst.
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
            await send({
              version: 2,
              type: "model_end",
              treeAuthorityId: input.tree.id,
              connectionId,
              connectionEpoch,
              streamId: request.streamId,
              sequence: 0,
              sdkMasterSessionId: masterSessionId,
              requestId: request.requestId,
              reason: "stop",
            });
          } catch {
            try {
              await send({
                version: 2,
                type: "model_end",
                treeAuthorityId: input.tree.id,
                connectionId,
                connectionEpoch,
                streamId: request.streamId,
                sequence: 0,
                sdkMasterSessionId: masterSessionId,
                requestId: request.requestId,
                reason: "error",
              });
            } catch {
              /* child teardown owns the terminal error */
            }
          } finally {
            modelAborters.delete(request.requestId);
            modelEventSequences.delete(request.requestId);
          }
        })();
        modelTasks.add(modelTask);
        void modelTask.then(
          () => modelTasks.delete(modelTask),
          () => modelTasks.delete(modelTask),
        );
        continue;
      }
      if (frame.type === "model_cancel") {
        const cancel = frame as ReviewTreeModelCancelFrameV2;
        modelAborters.get(cancel.requestId)?.abort();
        await send({
          version: 2,
          type: "model_cancelled",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: cancel.streamId,
          sequence: cancel.sequence,
          sdkMasterSessionId: masterSessionId,
          requestId: cancel.requestId,
          cause: cancel.cause,
        });
        continue;
      }
      if (frame.type === "attempt_batch_request") {
        if (frame.snapshotDigest !== input.tree.snapshotDigest)
          throw new Error("native tree attempt batch has a stale snapshot");
        const granted = input.repositories.allocateReviewTreeAttemptBatchV2({
          treeId: input.tree.id,
          lanes: REVIEW_TREE_LANES_V2,
          snapshotDigest: input.tree.snapshotDigest,
          leaseToken,
          leaseEpoch,
          idempotencyKey: `batch:${input.tree.id}:${leaseEpoch}`,
        });
        for (const descriptor of granted) descriptors.set(descriptor.lane, descriptor);
        await send({
          version: 2,
          type: "attempt_batch_grant",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          descriptors: granted,
        });
        continue;
      }
      if (frame.type === "evidence_read") {
        const descriptor = descriptors.get(frame.lane);
        if (
          !descriptor ||
          descriptor.attemptId !== frame.attemptId ||
          descriptor.descriptorDigest !== frame.descriptorDigest
        )
          throw new Error("native evidence read does not match its host descriptor");
        const value = snapshotValue(
          input.snapshot,
          frame.lane,
          frame.operation,
          frame.path,
          frame.offset,
          frame.length,
        );
        const coverage = evidenceCoverageByAttempt.get(frame.attemptId) ?? newNativeLaneEvidenceCoverageV1();
        evidenceCoverageByAttempt.set(frame.attemptId, coverage);
        observeNativeLaneEvidenceReadV1(coverage, frame.operation, value);
        const ranged =
          value !== null && typeof value === "object" && !Array.isArray(value)
            ? (value as Record<string, JsonValue>)
            : undefined;
        await send({
          version: 2,
          type: "evidence_result",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: frame.streamId,
          sequence: frame.sequence,
          sdkMasterSessionId: masterSessionId,
          lane: frame.lane,
          attemptId: frame.attemptId,
          childSessionId: frame.childSessionId,
          taskId: frame.taskId,
          descriptorDigest: frame.descriptorDigest,
          requestId: frame.requestId,
          operation: frame.operation,
          resultDigest: sha256Hex(canonicalizeJson(value)),
          value,
          offset: typeof ranged?.offset === "number" ? ranged.offset : (frame.offset ?? 0),
          bytesRead:
            typeof ranged?.bytesRead === "number" ? ranged.bytesRead : Buffer.byteLength(canonicalizeJson(value)),
          eof: ranged?.eof === true,
          ...(frame.path === undefined ? {} : { path: frame.path }),
        });
        continue;
      }
      if (frame.type === "child_lifecycle") {
        if (frame.event === "allocated") {
          const descriptor = descriptors.get(frame.lane);
          if (
            !descriptor ||
            descriptor.attemptId !== frame.attemptId ||
            descriptor.descriptorDigest !== frame.descriptorDigest ||
            descriptor.launchNonce !== frame.launchNonce
          )
            throw new Error("native allocated lifecycle is foreign");
        } else {
          const identity = childIdentity(frame);
          const permitId = permitByAttempt.get(identity.attemptId);
          if (frame.event === "bound")
            input.repositories.bindReviewTreeAttemptV2({
              treeId: input.tree.id,
              attemptId: identity.attemptId,
              descriptorDigest: identity.descriptorDigest,
              launchNonce: descriptors.get(frame.lane)?.launchNonce ?? "",
              childSessionId: identity.childSessionId,
              taskId: identity.taskId,
              leaseToken,
              leaseEpoch,
              ...(permitId === undefined ? {} : { permitId }),
            });
          else {
            if (frame.event === "terminal" && frame.status === undefined)
              throw new Error("native terminal lifecycle is missing status");
            input.repositories.transitionReviewTreeAttemptV2({
              treeId: input.tree.id,
              attemptId: identity.attemptId,
              descriptorDigest: identity.descriptorDigest,
              childSessionId: identity.childSessionId,
              taskId: identity.taskId,
              leaseToken,
              leaseEpoch,
              ...(frame.event === "terminal"
                ? {
                    status: frame.status!,
                    ...(frame.failureClass === undefined ? {} : { failureClass: frame.failureClass }),
                  }
                : {}),
            });
          }
        }
        continue;
      }
      if (frame.type === "terminal_observation") {
        const descriptor = descriptors.get(frame.lane);
        if (
          !descriptor ||
          descriptor.attemptId !== frame.attemptId ||
          descriptor.descriptorDigest !== frame.descriptorDigest
        )
          throw new Error("native terminal observation does not match its host descriptor");
        if (frame.terminalClass === "valid" && (frame.semantic === undefined || frame.semanticDigest === undefined))
          throw new Error("valid native terminal observation lacks semantic output");
        if (frame.terminalClass !== "valid" && (frame.semantic !== undefined || frame.semanticDigest !== undefined))
          throw new Error("invalid native terminal observation carries semantic output");
        const disposition = frame.terminalClass === "valid" ? "accepted" : frame.terminalClass;
        const status =
          frame.terminalClass === "valid"
            ? frame.semantic!.status
            : frame.terminalClass === "aborted"
              ? "CANCELLED"
              : frame.terminalClass === "failed"
                ? "FAILED"
                : "INCONCLUSIVE";
        const failureClass =
          frame.terminalClass === "valid"
            ? frame.semantic!.failureClass
            : frame.terminalClass === "aborted"
              ? "aborted"
              : frame.terminalClass;
        input.repositories.transitionReviewTreeAttemptV2({
          treeId: input.tree.id,
          attemptId: frame.attemptId,
          descriptorDigest: frame.descriptorDigest,
          childSessionId: frame.childSessionId,
          taskId: frame.taskId,
          leaseToken,
          leaseEpoch,
          status,
          ...(failureClass === undefined ? {} : { failureClass }),
        });
        const hostArtifact: HostLaneArtifactV3 = {
          schemaVersion: 3,
          treeId: input.tree.id,
          lane: frame.lane,
          attempt: descriptor.attempt,
          descriptorDigest: frame.descriptorDigest,
          disposition,
          detailDigest: frame.detailDigest,
        };
        input.repositories.recordReviewTreeChildTerminalOutcomeV2({
          treeId: hostArtifact.treeId,
          launchId: input.custody?.launchId ?? `unfenced:${connectionId}`,
          attemptId: frame.attemptId,
          descriptorDigest: hostArtifact.descriptorDigest,
          childSessionId: frame.childSessionId,
          taskId: frame.taskId,
          disposition: hostArtifact.disposition,
          detailDigest: hostArtifact.detailDigest,
        });
        terminalObservations.set(frame.attemptId, frame);
        await send({
          version: 2,
          type: "terminal_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          lane: frame.lane,
          attemptId: frame.attemptId,
          descriptorDigest: frame.descriptorDigest,
          childSessionId: frame.childSessionId,
          taskId: frame.taskId,
          terminalClass: frame.terminalClass,
          detailDigest: frame.detailDigest,
        });
        continue;
      }
      if (frame.type === "artifact_checkpoint") {
        const descriptor = descriptors.get(frame.lane);
        const terminal = terminalObservations.get(frame.attemptId);
        if (
          !descriptor ||
          descriptor.attemptId !== frame.attemptId ||
          descriptor.descriptorDigest !== frame.descriptorDigest ||
          terminal === undefined ||
          terminal.terminalClass !== "valid" ||
          terminal.semantic === undefined ||
          terminal.semanticDigest === undefined ||
          terminal.semanticDigest !== frame.semanticDigest
        )
          throw new Error("native semantic checkpoint is not bound to a valid terminal observation");
        if (
          !nativeLaneEvidenceCoverageCompleteV1(
            evidenceCoverageByAttempt.get(frame.attemptId),
            frame.lane,
            input.snapshot,
          )
        )
          throw new Error("native semantic checkpoint lacks observed full-diff evidence coverage");
        if (!nativeLaneFindingFileReadsObservedV1(evidenceCoverageByAttempt.get(frame.attemptId), frame.semantic))
          throw new Error(
            "native semantic checkpoint cites file evidence that was not observed on its exact child route",
          );
        const expectedCoverage = stagedCoverageAuthority(input.snapshot, frame.lane);
        const receiptLedger = hostReceiptLedger(input.snapshot, frame.lane);
        input.repositories.recordReviewTreeReceiptLedgerV1({
          treeId: input.tree.id,
          lane: frame.lane,
          attempt: descriptor.attempt,
          ledger: receiptLedger,
          ledgerDigest: expectedCoverage.receiptsDigest,
        });
        const ircDigest = sha256Hex(
          canonicalizeJson(
            input.repositories
              .readReviewTreeObservedEventsV2(input.tree.id, input.custody?.launchId ?? `unfenced:${connectionId}`)
              .filter((event) => event.kind === "irc") as unknown as JsonValue,
          ),
        );
        const artifact = {
          ...frame.semantic,
          schemaVersion: 2 as const,
          treeId: input.tree.id,
          lane: frame.lane,
          attempt: descriptor.attempt,
          snapshotDigest: input.tree.snapshotDigest,
          outputDigest: frame.semanticDigest,
          coverageProof: expectedCoverage,
          coverageProofDigest: sha256Hex(canonicalizeJson(expectedCoverage as unknown as JsonValue)),
          ircDigest,
          terminalSdkSessionId: terminal.childSessionId,
          terminalTaskId: terminal.taskId,
        };
        const artifactDigest = sha256Hex(canonicalizeJson(artifact as unknown as JsonValue));
        input.repositories.checkpointReviewTreeArtifactV2({
          treeId: input.tree.id,
          attemptId: frame.attemptId,
          descriptorDigest: frame.descriptorDigest,
          checkpointKey: frame.checkpointKey,
          artifactDigest,
          artifact,
          leaseToken,
          leaseEpoch,
        });
        const checkpointRecovery = input.repositories.readReviewTreeRecoverySnapshotV2(input.tree.id);
        const aggregateDigests =
          checkpointRecovery.rawEvidenceDigest !== undefined &&
          checkpointRecovery.receiptLedgerDigest !== undefined &&
          checkpointRecovery.validatedFindingsDigest !== undefined
            ? {
                rawEvidenceDigest: checkpointRecovery.rawEvidenceDigest,
                receiptLedgerDigest: checkpointRecovery.receiptLedgerDigest,
                validatedFindingsDigest: checkpointRecovery.validatedFindingsDigest,
              }
            : {};
        await send({
          version: 2,
          type: "artifact_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          lane: frame.lane,
          attemptId: frame.attemptId,
          checkpointKey: frame.checkpointKey,
          artifactDigest,
          ...aggregateDigests,
        });
        continue;
      }
      if (frame.type === "retry_request") {
        const permit = input.repositories.issueReviewTreeRetryPermitV2({
          treeId: input.tree.id,
          lane: frame.lane,
          priorAttemptId: frame.priorAttemptId,
          priorArtifactDigest: frame.priorArtifactDigest,
          failureClass: frame.failureClass,
          leaseToken,
          leaseEpoch,
          permitId: `retry:${input.tree.id}:${frame.lane}:${frame.priorAttemptId}:${frame.priorArtifactDigest}`,
        });
        if (!permit) {
          await send({
            version: 2,
            type: "retry_reject",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            lane: frame.lane,
            priorAttemptId: frame.priorAttemptId,
            rejectCode: "exhausted",
          });
        } else {
          descriptors.set(permit.descriptor.lane, permit.descriptor);
          permitByAttempt.set(permit.descriptor.attemptId, permit.permitId);
          await send({
            version: 2,
            type: "retry_permit",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            lane: permit.lane,
            permitId: permit.permitId,
            priorAttemptId: permit.priorAttemptId,
            priorArtifactDigest: permit.priorArtifactDigest,
            descriptor: permit.descriptor,
            failureClass: permit.failureClass,
          });
        }
        continue;
      }
      if (frame.type === "adjudication_allocate") {
        const authority = recover();
        if (
          !authority.engineBindingDigest ||
          !authority.rawEvidenceDigest ||
          !authority.receiptLedgerDigest ||
          !authority.validatedFindingsDigest
        )
          throw new Error("native adjudication allocation lacks complete host authority");
        const attempt = input.repositories.allocateReviewTreeAdjudicationV1({
          treeId: input.tree.id,
          leaseToken,
          leaseEpoch,
          engineBindingDigest: authority.engineBindingDigest,
          rawEvidenceDigest: authority.rawEvidenceDigest,
          receiptLedgerDigest: authority.receiptLedgerDigest,
          validatedFindingsDigest: authority.validatedFindingsDigest,
        });
        const request = input.repositories.readReviewTreeAdjudicationRequestV1(input.tree.id, attempt.id);
        await send({
          version: 2,
          type: "adjudication_request",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          adjudicationAttemptId: attempt.id,
          attempt: attempt.attempt,
          engineBindingDigest: attempt.engineBindingDigest,
          rawEvidenceDigest: attempt.rawEvidenceDigest,
          receiptLedgerDigest: attempt.receiptLedgerDigest,
          validatedFindingsDigest: attempt.validatedFindingsDigest,
          request: projectHostAdjudicationRequestV1(request),
        });
        continue;
      }
      if (frame.type === "adjudication_submit") {
        const currentAdjudication = recover();
        if (
          currentAdjudication.acceptedAdjudicationDigest !== undefined &&
          currentAdjudication.finalEvidenceDigest !== undefined &&
          currentAdjudication.adjudication?.id === frame.adjudicationAttemptId &&
          currentAdjudication.adjudication.candidateDigest !== undefined
        ) {
          await send({
            version: 2,
            type: "adjudication_ack",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            adjudicationAttemptId: frame.adjudicationAttemptId,
            candidateDigest: currentAdjudication.adjudication.candidateDigest,
            acceptedAdjudicationDigest: currentAdjudication.acceptedAdjudicationDigest,
            finalEvidenceDigest: currentAdjudication.finalEvidenceDigest,
          });
          continue;
        }
        const request = input.repositories.readReviewTreeAdjudicationRequestV1(
          input.tree.id,
          frame.adjudicationAttemptId,
        );
        let adjudications: readonly FindingAdjudicationV1[];
        let candidateJson: JsonValue;
        let candidateDigest: string;
        let accepted: ReturnType<typeof acceptFindingAdjudicationsV1>;
        try {
          if (!Array.isArray(frame.candidate)) throw new TypeError("adjudication candidate must be an array");
          adjudications = frame.candidate as readonly FindingAdjudicationV1[];
          candidateJson = adjudicationsJson(adjudications);
          candidateDigest = sha256Hex(canonicalizeJson(candidateJson));
          if (candidateDigest !== frame.candidateDigest) throw new TypeError("adjudication candidate digest mismatch");
          accepted = acceptFindingAdjudicationsV1(request.validatedFindings, adjudications);
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          const rejected = input.repositories.rejectReviewTreeAdjudicationV1({
            treeId: input.tree.id,
            leaseToken,
            leaseEpoch,
            adjudicationAttemptId: frame.adjudicationAttemptId,
            engineBindingDigest: frame.engineBindingDigest,
            rawEvidenceDigest: frame.rawEvidenceDigest,
            receiptLedgerDigest: frame.receiptLedgerDigest,
            validatedFindingsDigest: frame.validatedFindingsDigest,
            rejectionCode: "schema_invalid",
          });
          await send({
            version: 2,
            type: "adjudication_reject",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            adjudicationAttemptId: frame.adjudicationAttemptId,
            candidateDigest: frame.candidateDigest,
            rejectCode: rejected.state === "OWNER_CONFIRMATION" ? "exhausted" : "schema_invalid",
          });
          continue;
        }
        const acceptedAdjudicationDigest = sha256Hex(
          canonicalizeJson({
            schemaVersion: 1,
            treeId: input.tree.id,
            engineBindingDigest: frame.engineBindingDigest,
            rawEvidenceDigest: frame.rawEvidenceDigest,
            receiptLedgerDigest: frame.receiptLedgerDigest,
            validatedFindingsDigest: frame.validatedFindingsDigest,
            candidateDigest,
            adjudications: candidateJson,
          }),
        );
        if (accepted.ownerConfirmation) {
          input.repositories.requireReviewTreeOwnerConfirmationV1({
            treeId: input.tree.id,
            leaseToken,
            leaseEpoch,
            adjudicationAttemptId: frame.adjudicationAttemptId,
            engineBindingDigest: frame.engineBindingDigest,
            rawEvidenceDigest: frame.rawEvidenceDigest,
            receiptLedgerDigest: frame.receiptLedgerDigest,
            validatedFindingsDigest: frame.validatedFindingsDigest,
            adjudications,
            candidateDigest,
          });
          await send({
            version: 2,
            type: "owner_confirmation",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            reasonCode: "semantic_disagreement",
          });
          continue;
        }
        const finalEvidenceDigest = reviewFinalEvidenceDigestV2(
          input.tree.id,
          frame.engineBindingDigest,
          accepted.finalFindings,
        );
        input.repositories.acceptReviewTreeAdjudicationV1({
          treeId: input.tree.id,
          leaseToken,
          leaseEpoch,
          adjudicationAttemptId: frame.adjudicationAttemptId,
          engineBindingDigest: frame.engineBindingDigest,
          rawEvidenceDigest: frame.rawEvidenceDigest,
          receiptLedgerDigest: frame.receiptLedgerDigest,
          validatedFindingsDigest: frame.validatedFindingsDigest,
          adjudications,
          candidateDigest,
          finalFindings: accepted.finalFindings,
          finalEvidenceDigest,
          acceptedAdjudicationDigest,
        });
        await send({
          version: 2,
          type: "adjudication_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          adjudicationAttemptId: frame.adjudicationAttemptId,
          candidateDigest,
          acceptedAdjudicationDigest,
          finalEvidenceDigest,
        });
        continue;
      }
      if (frame.type === "synthesis_request") {
        const adjudication = recover();
        if (
          (adjudication.ownerConfirmation !== undefined && adjudication.ownerConfirmation !== null) ||
          adjudication.acceptedAdjudicationDigest === undefined ||
          adjudication.finalEvidenceDigest === undefined ||
          adjudication.engineBindingDigest === undefined ||
          input.tree.engineDigest === undefined ||
          adjudication.engineBindingDigest !== input.tree.engineDigest
        ) {
          await send({
            version: 2,
            type: "synthesis_reject",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            synthesisAttemptId: frame.synthesisAttemptId,
            candidateDigest: frame.candidateDigest,
            rejectCode: "stale_authority",
          });
          continue;
        }
        let suppliedCandidate: ReviewTreeSynthesisCandidateV2;
        try {
          suppliedCandidate = boundedCandidate(frame.candidate);
        } catch (error) {
          if (!(error instanceof SynthesisCandidateError)) throw error;
          await send({
            version: 2,
            type: "synthesis_reject",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            synthesisAttemptId: frame.synthesisAttemptId,
            candidateDigest: frame.candidateDigest,
            rejectCode: "schema_invalid",
          });
          continue;
        }
        const suppliedCandidateDigest = sha256Hex(canonicalizeJson(suppliedCandidate as unknown as JsonValue));
        const hostCompositionRequest: ReviewTreeSynthesisCandidateV2 = {
          ...GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2,
          evidenceDigest: adjudication.finalEvidenceDigest,
          acceptedAdjudicationDigest: adjudication.acceptedAdjudicationDigest,
          finalEvidenceDigest: adjudication.finalEvidenceDigest,
          engineBindingDigest: adjudication.engineBindingDigest,
        };
        const hostCompositionRequested =
          canonicalizeJson(suppliedCandidate as unknown as JsonValue) ===
            canonicalizeJson(hostCompositionRequest as unknown as JsonValue) &&
          suppliedCandidateDigest === frame.candidateDigest;
        if (!hostCompositionRequested) {
          await send({
            version: 2,
            type: "synthesis_reject",
            treeAuthorityId: input.tree.id,
            connectionId,
            connectionEpoch,
            streamId: "master",
            sequence: 0,
            sdkMasterSessionId: masterSessionId,
            synthesisAttemptId: frame.synthesisAttemptId,
            candidateDigest: frame.candidateDigest,
            rejectCode: "schema_invalid",
          });
          continue;
        }
        const recoveredSynthesis = recover().synthesis;
        const synthesis =
          recoveredSynthesis?.state === "SUBMITTED"
            ? { id: recoveredSynthesis.id }
            : input.repositories.allocateReviewTreeSynthesisV2(input.tree.id, leaseToken, leaseEpoch);
        const hostCandidate = input.repositories.reviewTreeSynthesisCandidateV2(input.tree.id);
        const hostCandidateCanonical = canonicalizeJson(hostCandidate as unknown as JsonValue);
        const hostCandidateDigest = sha256Hex(hostCandidateCanonical);
        const submitted = input.repositories.submitReviewTreeSynthesisV2({
          treeId: input.tree.id,
          synthesisAttemptId: synthesis.id,
          candidate: hostCandidate,
          candidateDigest: hostCandidateDigest,
          leaseToken,
          leaseEpoch,
        });
        candidate = hostCandidate;
        const accepted = input.repositories.acceptReviewTreeSynthesisV2({
          treeId: input.tree.id,
          synthesisAttemptId: submitted.id,
          candidate,
          candidateDigest: hostCandidateDigest,
          acceptedSynthesisDigest: hostCandidateDigest,
          evidenceEpoch: input.evidenceEpoch,
          ...(input.requestEpoch === undefined ? {} : { requestEpoch: input.requestEpoch }),
          ...(input.ciFingerprint === undefined ? {} : { ciFingerprint: input.ciFingerprint }),
          ...(input.descriptionIdentity === undefined
            ? {}
            : { descriptionIdentity: input.descriptionIdentity as unknown as JsonValue }),
          actionKey: `tree-seal:v2:${input.tree.id}:${hostCandidateDigest}`,
          leaseToken,
          leaseEpoch,
        });
        acceptedSynthesisDigest = accepted.acceptedSynthesisDigest;
        publicationIntentId = accepted.publicationIntentId;
        await send({
          version: 2,
          type: "synthesis_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          synthesisAttemptId: frame.synthesisAttemptId,
          candidateDigest: hostCandidateDigest,
          acceptedSynthesisDigest: acceptedSynthesisDigest!,
          publicationIntentId: publicationIntentId!,
        });
        continue;
      }
      if (frame.type === "finalization_request") {
        const current = input.repositories.readReviewAgentTreeV2(input.tree.id);
        if (!current || current.acceptedSynthesisDigest !== frame.acceptedSynthesisDigest)
          throw new Error("native finalization request is foreign");
        if (
          current.publicationIntentId === undefined ||
          frame.publicationIdentityDigest !==
            sha256Hex(
              canonicalizeJson({
                treeId: input.tree.id,
                publicationIntentId: current.publicationIntentId,
                acceptedSynthesisDigest: current.acceptedSynthesisDigest,
              }),
            )
        )
          throw new Error("native finalization provenance is foreign");
        await send({
          version: 2,
          type: "finalization_ack",
          treeAuthorityId: input.tree.id,
          connectionId,
          connectionEpoch,
          streamId: "master",
          sequence: 0,
          sdkMasterSessionId: masterSessionId,
          acceptedSynthesisDigest: frame.acceptedSynthesisDigest,
          publicationIdentityDigest: frame.publicationIdentityDigest,
          state:
            current.state === "COMPLETED" ? "COMPLETED" : current.state === "FINALIZING" ? "FINALIZING" : "CANCELLED",
        });
      }
    }
    } finally {
      if (typeof endpoint !== "number") endpoint.close?.();
      brokerFd = undefined;
    }
  };

  let result: Awaited<ReturnType<typeof runGjcReviewTreeSandbox>>;
  try {
    // Fact staging is writable host work; verify again at the execution fence.
    await verifyGjcProductionTreeWorkerBundle(workerBundle);
    if (
      input.custody?.expectedStateDigest !== undefined &&
      (await digestPrivateGjcSdkState(statePath, input.custody.masterSessionId)) !== input.custody.expectedStateDigest
    )
      throw new Error("repair SDK state changed at the execution fence");
    result = await runGjcReviewTreeSandbox({
      treeId: input.tree.id,
      authorityTuple: {
        authorityDigest: input.tree.authorityDigest,
        repositoryId: input.tree.repositoryId,
        pullRequestNumber: input.tree.pullRequestNumber,
        headSha: input.tree.headSha,
        baseSha: input.tree.baseSha,
        presetId: input.tree.presetId,
        reviewConfigId: input.tree.reviewConfigId,
        ...(input.tree.policyDigest === undefined ? {} : { policyDigest: input.tree.policyDigest }),
      },
      snapshotDigest: input.tree.snapshotDigest,
      readOnlyWorktreePath: input.worktreePath,
      readOnlyFactsPath: input.factsPath,
      writableSdkStatePath: statePath,
      brokerFd: 3,
      limits: input.limits ?? {},
      workerPath: workerBundle.entryPath,
      workerRootPath: workerBundle.rootPath,
      bwrapPath: input.bwrapPath,
      runtimePaths: [productionBunPath, "/usr", "/bin", "/lib", "/lib64"],
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      timeoutMs: Math.min(
        input.timeoutMs ?? input.limits?.treeLifetimeMs ?? GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2.treeLifetimeMs,
        input.limits?.treeLifetimeMs ?? GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2.treeLifetimeMs,
      ),
      ...(input.spawn === undefined ? {} : { spawn: input.spawn }),
      brokerLifecycle: async (child) => {
        try {
          await brokerLifecycle(child);
        } finally {
          for (const aborter of modelAborters.values()) aborter.abort();
          await Promise.allSettled([...modelTasks]);
        }
      },
    });
    const postWorker = recover();
    if (
      postWorker.acceptedArtifacts.length === REVIEW_TREE_LANES_V2.length &&
      postWorker.acceptedAdjudicationDigest === undefined &&
      postWorker.engineBindingDigest !== undefined &&
      postWorker.rawEvidenceDigest !== undefined &&
      postWorker.receiptLedgerDigest !== undefined &&
      postWorker.validatedFindingsDigest !== undefined
    ) {
      const adjudication = input.repositories.allocateReviewTreeAdjudicationV1({
        treeId: input.tree.id,
        leaseToken,
        leaseEpoch,
        engineBindingDigest: postWorker.engineBindingDigest,
        rawEvidenceDigest: postWorker.rawEvidenceDigest,
        receiptLedgerDigest: postWorker.receiptLedgerDigest,
        validatedFindingsDigest: postWorker.validatedFindingsDigest,
      });
      const request = input.repositories.readReviewTreeAdjudicationRequestV1(input.tree.id, adjudication.id);
      if (request.validatedFindings.length === 0) {
        const adjudications: readonly FindingAdjudicationV1[] = [];
        const candidateJson = adjudicationsJson(adjudications);
        const candidateDigest = sha256Hex(canonicalizeJson(candidateJson));
        const accepted = acceptFindingAdjudicationsV1(request.validatedFindings, adjudications);
        const acceptedAdjudicationDigest = sha256Hex(
          canonicalizeJson({
            schemaVersion: 1,
            treeId: input.tree.id,
            engineBindingDigest: adjudication.engineBindingDigest,
            rawEvidenceDigest: adjudication.rawEvidenceDigest,
            receiptLedgerDigest: adjudication.receiptLedgerDigest,
            validatedFindingsDigest: adjudication.validatedFindingsDigest,
            candidateDigest,
            adjudications: candidateJson,
          }),
        );
        const finalEvidenceDigest = reviewFinalEvidenceDigestV2(
          input.tree.id,
          adjudication.engineBindingDigest,
          accepted.finalFindings,
        );
        input.repositories.acceptReviewTreeAdjudicationV1({
          treeId: input.tree.id,
          leaseToken,
          leaseEpoch,
          adjudicationAttemptId: adjudication.id,
          engineBindingDigest: adjudication.engineBindingDigest,
          rawEvidenceDigest: adjudication.rawEvidenceDigest,
          receiptLedgerDigest: adjudication.receiptLedgerDigest,
          validatedFindingsDigest: adjudication.validatedFindingsDigest,
          adjudications,
          candidateDigest,
          finalFindings: accepted.finalFindings,
          finalEvidenceDigest,
          acceptedAdjudicationDigest,
        });
      }
    }
    const acceptedAuthority = recover();
    if (
      acceptedAuthority.acceptedAdjudicationDigest !== undefined &&
      acceptedAuthority.finalEvidenceDigest !== undefined &&
      (acceptedAuthority.tree.state === "SYNTHESIS_READY" || acceptedAuthority.tree.state === "SYNTHESIZING")
    ) {
      const synthesis =
        acceptedAuthority.synthesis?.state === "SUBMITTED"
          ? { id: acceptedAuthority.synthesis.id }
          : input.repositories.allocateReviewTreeSynthesisV2(input.tree.id, leaseToken, leaseEpoch);
      const hostCandidate = input.repositories.reviewTreeSynthesisCandidateV2(input.tree.id);
      const hostCandidateDigest = sha256Hex(canonicalizeJson(hostCandidate as unknown as JsonValue));
      input.repositories.submitReviewTreeSynthesisV2({
        treeId: input.tree.id,
        synthesisAttemptId: synthesis.id,
        candidate: hostCandidate,
        candidateDigest: hostCandidateDigest,
        leaseToken,
        leaseEpoch,
      });
      const sealed = input.repositories.acceptReviewTreeSynthesisV2({
        treeId: input.tree.id,
        synthesisAttemptId: synthesis.id,
        candidate: hostCandidate,
        candidateDigest: hostCandidateDigest,
        acceptedSynthesisDigest: hostCandidateDigest,
        evidenceEpoch: input.evidenceEpoch,
        ...(input.requestEpoch === undefined ? {} : { requestEpoch: input.requestEpoch }),
        ...(input.ciFingerprint === undefined ? {} : { ciFingerprint: input.ciFingerprint }),
        ...(input.descriptionIdentity === undefined
          ? {}
          : { descriptionIdentity: input.descriptionIdentity as unknown as JsonValue }),
        actionKey: `tree-seal:v2:${input.tree.id}:${hostCandidateDigest}`,
        leaseToken,
        leaseEpoch,
      });
      candidate = hostCandidate;
      acceptedSynthesisDigest = sealed.acceptedSynthesisDigest;
      publicationIntentId = sealed.publicationIntentId;
    }
    await reconcileExit(result.exitCode, {
      exitCode: result.exitCode,
      cancelled: result.cancelled,
      observedExit: result.observedExit,
    });
  } catch (error) {
    const exitCode = error instanceof GjcReviewTreeSandboxLifecycleError ? error.exitCode : -1;
    const lifecycleMessage =
      error instanceof GjcReviewTreeSandboxLifecycleError
        ? error.lifecycleError instanceof Error
          ? error.lifecycleError.message
          : String(error.lifecycleError)
        : undefined;
    await reconcileExit(
      exitCode,
      { error: error instanceof Error ? error.message : String(error) },
      lifecycleMessage === "native adjudication allocation lacks complete host authority",
    );
    if (reconciliation?.kind === "owner_confirmation") {
      const finalTree = input.repositories.readReviewAgentTreeV2(input.tree.id) ?? input.tree;
      return {
        tree: finalTree,
        recovery: input.repositories.readReviewTreeRecoverySnapshotV2(input.tree.id),
        ...(masterSessionId === undefined ? {} : { masterSessionId }),
        masterSessionFile,
        ...(reconciliation === undefined ? {} : { reconciliation }),
        exitCode,
      };
    }
    throw error;
  } finally {
    observed("control", 1, "worker_exit", {
      ...(workerPid === undefined ? {} : { pid: workerPid }),
      reconciled: reconciliation?.kind ?? "unfenced",
    });
    if (workerPid !== undefined) input.onWorkerExited?.(workerPid);
  }
  if (result.exitCode !== 0 && reconciliation?.kind !== "owner_confirmation")
    throw new Error(`native review tree worker exited with code ${result.exitCode}: ${result.stderr}`);
  if (
    input.custody !== undefined &&
    (reconciliation === undefined ||
      !["terminal_completed", "publication_fenced", "continuation_assigned", "owner_confirmation"].includes(
        reconciliation.kind,
      ))
  )
    throw new Error(
      `native review tree worker exited without a durable terminal reconciliation: ${reconciliation?.kind ?? "missing"}`,
    );
  const finalTree = input.repositories.readReviewAgentTreeV2(input.tree.id) ?? input.tree;
  return {
    tree: finalTree,
    recovery: input.repositories.readReviewTreeRecoverySnapshotV2(input.tree.id),
    ...(masterSessionId === undefined ? {} : { masterSessionId }),
    masterSessionFile,
    ...(candidate === undefined ? {} : { candidate }),
    ...(acceptedSynthesisDigest === undefined ? {} : { acceptedSynthesisDigest }),
    ...(publicationIntentId === undefined ? {} : { publicationIntentId }),
    ...(reconciliation === undefined ? {} : { reconciliation }),
    exitCode: result.exitCode,
  };
}

export const createGjcProductionTreeLauncher = runGjcProductionTree;
export const launchGjcProductionTree = runGjcProductionTree;
