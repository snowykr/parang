import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const DIGEST = /^[0-9a-f]{64}$/;
const COMPONENT = /^[A-Za-z0-9._-]{1,128}$/;
export const REVIEW_ARTIFACT_MAX_BYTES = 2_097_152;
export const REVIEW_ARTIFACT_TREE_QUOTA_BYTES = 16 * 1024 * 1024;
export const REVIEW_ARTIFACT_GLOBAL_QUOTA_BYTES = 8 * 1024 * 1024 * 1024;

export class ArtifactConflictError extends Error {
  constructor(path: string) {
    super(`immutable review artifact conflicts with existing bytes: ${path}`);
    this.name = "ArtifactConflictError";
  }
}
export class ArtifactQuotaError extends Error {
  constructor() {
    super("review artifact quota exceeded");
    this.name = "ArtifactQuotaError";
  }
}
export class ArtifactPathError extends Error {
  constructor(path: string) {
    super(`unsafe review artifact path: ${path}`);
    this.name = "ArtifactPathError";
  }
}

export interface ReviewArtifactStoreOptions {
  readonly root: string;
  readonly maxBytes?: number;
}
export interface ReviewArtifactReceipt {
  readonly digest: string;
  readonly path: string;
  readonly bytes: number;
  readonly created: boolean;
}

function digestBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function assertComponent(value: string, label: string): void {
  if (!COMPONENT.test(value) || value === "." || value === "..") throw new ArtifactPathError(`${label}/${value}`);
}
function assertDigest(value: string): void {
  if (!DIGEST.test(value)) throw new TypeError("artifact digest must be a lowercase SHA-256 digest");
}
function ensureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ArtifactPathError(path);
  chmodSync(path, 0o700);
}
function ensureNoSymlinkPath(root: string, target: string): void {
  const absoluteRoot = resolve(root);
  const absoluteTarget = resolve(target);
  const rel = relative(absoluteRoot, absoluteTarget);
  if (rel.startsWith("..") || rel.includes("..")) throw new ArtifactPathError(target);
  let current = absoluteRoot;
  for (const part of rel.split("/")) {
    if (!part) continue;
    current = join(current, part);
    if (!existsSync(current)) continue;
    const info = lstatSync(current);
    if (info.isSymbolicLink()) throw new ArtifactPathError(target);
  }
}

/** Private immutable content-addressed bytes, independent of SDK state roots. */
export class ContentAddressedArtifactStore {
  readonly root: string;
  readonly maxBytes: number;

  constructor(options: ReviewArtifactStoreOptions | string) {
    this.root = resolve(typeof options === "string" ? options : options.root);
    this.maxBytes =
      typeof options === "string"
        ? REVIEW_ARTIFACT_GLOBAL_QUOTA_BYTES
        : (options.maxBytes ?? REVIEW_ARTIFACT_GLOBAL_QUOTA_BYTES);
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1)
      throw new TypeError("artifact quota must be positive");
    ensureDirectory(this.root);
    this.scrub();
  }

  /** Canonical path is always kind/key/digest.json; no caller-controlled suffix. */
  path(kind: string, key: string, digest: string): string {
    assertComponent(kind, "kind");
    assertComponent(key, "key");
    assertDigest(digest);
    const path = join(this.root, kind, key, `${digest}.json`);
    ensureNoSymlinkPath(this.root, path);
    return path;
  }

  /** Layout used by independent sessions: repository/tree/{lanes,wrapup}/... . */
  scopedPath(repositoryDigest: string, treeId: string, group: "lanes" | "wrapup", key: string, digest: string): string {
    assertComponent(repositoryDigest, "repository digest");
    assertComponent(treeId, "tree id");
    assertComponent(group, "artifact group");
    assertComponent(key, "artifact key");
    assertDigest(digest);
    const path = join(this.root, repositoryDigest, treeId, group, key, `${digest}.json`);
    ensureNoSymlinkPath(this.root, path);
    return path;
  }

  put(kind: string, key: string, bytes: Uint8Array | string, expectedDigest?: string): ReviewArtifactReceipt {
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    if (data.byteLength < 1 || data.byteLength > REVIEW_ARTIFACT_MAX_BYTES)
      throw new RangeError("review artifact exceeds size limit");
    const digest = digestBytes(data);
    if (expectedDigest !== undefined) {
      assertDigest(expectedDigest);
      if (digest !== expectedDigest) throw new ArtifactConflictError(`${kind}/${key}/${expectedDigest}`);
    }
    return this.putAt(this.path(kind, key, digest), data, digest);
  }

  putScoped(
    repositoryDigest: string,
    treeId: string,
    group: "lanes" | "wrapup",
    key: string,
    bytes: Uint8Array | string,
    expectedDigest?: string,
  ): ReviewArtifactReceipt {
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
    if (data.byteLength < 1 || data.byteLength > REVIEW_ARTIFACT_MAX_BYTES)
      throw new RangeError("review artifact exceeds size limit");
    const digest = digestBytes(data);
    if (expectedDigest !== undefined) {
      assertDigest(expectedDigest);
      if (digest !== expectedDigest)
        throw new ArtifactConflictError(`${repositoryDigest}/${treeId}/${group}/${key}/${expectedDigest}`);
    }
    const destination = this.scopedPath(repositoryDigest, treeId, group, key, digest);
    if (
      !existsSync(destination) &&
      this.treeBytes(repositoryDigest, treeId) + data.byteLength > REVIEW_ARTIFACT_TREE_QUOTA_BYTES
    )
      throw new ArtifactQuotaError();
    return this.putAt(destination, data, digest);
  }

  private putAt(destination: string, data: Buffer, digest: string): ReviewArtifactReceipt {
    ensureDirectory(dirname(destination));
    if (existsSync(destination)) {
      const info = lstatSync(destination);
      if (info.isSymbolicLink() || !info.isFile()) throw new ArtifactConflictError(destination);
      const existing = readFileSync(destination);
      if (existing.byteLength !== data.byteLength || digestBytes(existing) !== digest || !existing.equals(data))
        throw new ArtifactConflictError(destination);
      return { digest, path: destination, bytes: data.byteLength, created: false };
    }
    if (this.totalBytes() + data.byteLength > this.maxBytes) throw new ArtifactQuotaError();
    const temporary = join(dirname(destination), `.${digest}.${randomUUID()}.tmp`);
    ensureNoSymlinkPath(this.root, temporary);
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o400);
      writeSync(descriptor, data, 0, data.byteLength, 0);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporary, destination);
      chmodSync(destination, 0o400);
      const directory = openSync(dirname(destination), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
      return { digest, path: destination, bytes: data.byteLength, created: true };
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      try {
        unlinkSync(temporary);
      } catch {
        /* best effort cleanup; scrub quarantines leftovers */
      }
      if (existsSync(destination)) {
        const existing = readFileSync(destination);
        if (existing.byteLength === data.byteLength && digestBytes(existing) === digest && existing.equals(data))
          return { digest, path: destination, bytes: data.byteLength, created: false };
      }
      throw error;
    }
  }

  read(kind: string, key: string, digest: string): Uint8Array {
    const path = this.path(kind, key, digest);
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new ArtifactPathError(path);
    const bytes = readFileSync(path);
    if (bytes.byteLength > REVIEW_ARTIFACT_MAX_BYTES || digestBytes(bytes) !== digest)
      throw new ArtifactConflictError(path);
    return new Uint8Array(bytes);
  }

  readScoped(
    repositoryDigest: string,
    treeId: string,
    group: "lanes" | "wrapup",
    key: string,
    digest: string,
  ): Uint8Array {
    const path = this.scopedPath(repositoryDigest, treeId, group, key, digest);
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new ArtifactPathError(path);
    const bytes = readFileSync(path);
    if (bytes.byteLength > REVIEW_ARTIFACT_MAX_BYTES || digestBytes(bytes) !== digest)
      throw new ArtifactConflictError(path);
    return new Uint8Array(bytes);
  }

  treeBytes(repositoryDigest: string, treeId: string): number {
    assertComponent(repositoryDigest, "repository digest");
    assertComponent(treeId, "tree id");
    const root = join(this.root, repositoryDigest, treeId);
    if (!existsSync(root)) return 0;
    ensureNoSymlinkPath(this.root, root);
    let total = 0;
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new ArtifactPathError(path);
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) total += statSync(path).size;
      }
    };
    visit(root);
    return total;
  }

  totalBytes(): number {
    let total = 0;
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) total += statSync(path).size;
      }
    };
    visit(this.root);
    return total;
  }

  /** Reject symlinks and quarantine stale temporary files before new work. */
  scrub(): void {
    const quarantine = join(this.root, ".quarantine");
    ensureDirectory(quarantine);
    const visit = (directory: string, isRoot = false): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          renameSync(path, join(quarantine, `${Date.now()}-${randomUUID()}`));
          continue;
        }
        if (entry.isDirectory()) {
          if (entry.name === ".quarantine" && isRoot) continue;
          visit(path);
          continue;
        }
        if (!entry.isFile()) continue;
        if (entry.name.startsWith(".") && entry.name.endsWith(".tmp")) {
          renameSync(path, join(quarantine, `${Date.now()}-${randomUUID()}`));
          continue;
        }
        if (entry.name.endsWith(".json")) {
          const digest = entry.name.slice(0, -5);
          if (!DIGEST.test(digest)) renameSync(path, join(quarantine, `${Date.now()}-${randomUUID()}`));
        }
      }
    };
    visit(this.root, true);
  }
}

/** Short application-facing name for the private review artifact store. */
export class ReviewArtifactStore extends ContentAddressedArtifactStore {}
