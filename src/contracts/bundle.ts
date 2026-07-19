import { createHash } from "node:crypto";
import { canonicalJsonSha256 } from "./canonical.js";
import { parseClosedObject, parseHex, parseInteger, parseString, parseTimestamp, parseUuid, requiredField, type Hex, type Timestamp, type Uuid } from "./schemas.js";
import type { EvidenceKind } from "./review-input.js";
import type { EvidenceV1 } from "./review-input.js";

export type BundleEntryKind = "blob" | "diff" | "manifest" | "line_map" | "callsite_index" | "policy" | "goal" | "context" | "intent" | "ci" | "protection";
export type ChangedPathManifestEntryV1 = Readonly<{ status: "A" | "D" | "M" | "R"; oldPath: string | null; newPath: string | null }>;
export type BundleManifestEntryV1 = Readonly<{ entryId: Uuid; kind: BundleEntryKind; digest: Hex; size: number }>;
export type BundleV1 = Readonly<{ schemaVersion: 1; inputDigest: Hex; rootDigest: Hex; entries: readonly BundleManifestEntryV1[]; expiresAt: Timestamp }>;
const kinds = ["blob", "diff", "manifest", "line_map", "callsite_index", "policy", "goal", "context", "intent", "ci", "protection"] as const;

type BundleEntryProjection = Readonly<{ entryId: string; kind: string; digest: string; size: number }>;

export function parseBundleManifestEntryV1(value: unknown): BundleManifestEntryV1 {
  const source = parseClosedObject(value, "bundle entry", ["entryId", "kind", "digest", "size"]);
  const kind = parseString(requiredField(source, "kind", "bundle entry"), "bundle entry.kind");
  if (!(kinds as readonly string[]).includes(kind)) throw new TypeError("bundle entry.kind: is invalid");
  const size = parseInteger(requiredField(source, "size", "bundle entry"), "bundle entry.size", 1);
  if (size > 8_388_608) throw new TypeError("bundle entry.size: must be 1..8388608");
  return Object.freeze({ entryId: parseUuid(requiredField(source, "entryId", "bundle entry")), kind: kind as BundleEntryKind, digest: parseHex(requiredField(source, "digest", "bundle entry"), 64, 64), size });
}

function bundleEntryProjection(entry: BundleManifestEntryV1): BundleEntryProjection {
  return { entryId: entry.entryId, kind: entry.kind, digest: entry.digest, size: entry.size };
}

export function bundleRootDigest(entries: readonly BundleManifestEntryV1[]): Hex {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.entryId)) throw new TypeError("bundle entries: duplicate entryId");
    ids.add(entry.entryId);
  }
  const projection: readonly BundleEntryProjection[] = [...entries].sort(compareEntry).map(bundleEntryProjection);
  return canonicalJsonSha256(projection) as Hex;
}

function compareEntry(a: BundleManifestEntryV1, b: BundleManifestEntryV1): number {
  return Buffer.from(a.entryId).compare(Buffer.from(b.entryId));
}

export function parseBundleV1(value: unknown): BundleV1 {
  const source = parseClosedObject(value, "bundle", ["schemaVersion", "inputDigest", "rootDigest", "entries", "expiresAt"]);
  if (requiredField(source, "schemaVersion", "bundle") !== 1) throw new TypeError("bundle.schemaVersion: must be 1");
  const rawEntries = requiredField(source, "entries", "bundle");
  if (!Array.isArray(rawEntries)) throw new TypeError("bundle.entries: must be an array");
  const entries = Object.freeze(rawEntries.map(parseBundleManifestEntryV1));
  const rootDigest = parseHex(requiredField(source, "rootDigest", "bundle"), 64, 64);
  if (rootDigest !== bundleRootDigest(entries)) throw new TypeError("bundle.rootDigest: does not match entries");
  return Object.freeze({ schemaVersion: 1, inputDigest: parseHex(requiredField(source, "inputDigest", "bundle"), 64, 64), rootDigest, entries, expiresAt: parseTimestamp(requiredField(source, "expiresAt", "bundle")) });
}

/** Confirms raw content against a manifest entry before it becomes readable. */
export function validateBundleEntryBytes(entry: BundleManifestEntryV1, bytes: Uint8Array): void {
  if (bytes.byteLength !== entry.size || createHash("sha256").update(bytes).digest("hex") !== entry.digest) throw new TypeError("bundle entry: corrupt bytes");
}

export function evidenceKindAllowsEntry(evidenceKind: EvidenceKind, entryKind: BundleEntryKind): boolean {
  const allowed: Record<EvidenceKind, readonly BundleEntryKind[]> = { file: ["blob"], diff: ["diff", "manifest", "line_map", "callsite_index"], ci: ["ci"], context: ["context", "goal", "intent"], policy: ["policy"], protection: ["protection"] };
  return allowed[evidenceKind].includes(entryKind);
}
export type BundleContentV1 = Readonly<{ kind: BundleEntryKind; bytes: Uint8Array }>;
/** Parses the complete pinned local changed-path manifest used by merge requirements. */
export function parseChangedPathManifestV1(value: unknown): readonly ChangedPathManifestEntryV1[] {
  if (!Array.isArray(value)) throw new TypeError("changed path manifest: must be an array");
  return value.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new TypeError("changed path manifest: invalid entry");
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).some((key) => !["status", "oldPath", "newPath"].includes(key))) throw new TypeError("changed path manifest: unknown field");
    const { status, oldPath, newPath } = entry;
    if (!["A", "D", "M", "R"].includes(status as string)
      || (oldPath !== null && (typeof oldPath !== "string" || oldPath.length === 0))
      || (newPath !== null && (typeof newPath !== "string" || newPath.length === 0))
      || (status === "A" && (oldPath !== null || typeof newPath !== "string"))
      || (status === "D" && (typeof oldPath !== "string" || newPath !== null))
      || ((status === "M" || status === "R") && (typeof oldPath !== "string" || typeof newPath !== "string"))) {
      throw new TypeError("changed path manifest: unsupported entry");
    }
    return Object.freeze({ status, oldPath, newPath } as ChangedPathManifestEntryV1);
  });
}
export type MaterializedBundleV1 = Readonly<{ bundle: BundleV1; entries: ReadonlyMap<Uuid, Readonly<{ manifest: BundleManifestEntryV1; bytes: Uint8Array }>> }>;

function entryIdFor(kind: BundleEntryKind, digest: Hex): Uuid {
  const source = createHash("sha256").update(`${kind}:${digest}`).digest("hex");
  return `${source.slice(0, 8)}-${source.slice(8, 12)}-5${source.slice(13, 16)}-${(Number.parseInt(source[16]!, 16) & 0x3 | 0x8).toString(16)}${source.slice(17, 20)}-${source.slice(20, 32)}` as Uuid;
}

/** Materializes immutable content into a deterministic, content-addressed BundleV1. */
export function createBundleV1(inputDigest: Hex, contents: readonly BundleContentV1[], expiresAt: Timestamp): MaterializedBundleV1 {
  const entries = new Map<Uuid, Readonly<{ manifest: BundleManifestEntryV1; bytes: Uint8Array }>>();
  for (const content of contents) {
    if (content.bytes.byteLength < 1 || content.bytes.byteLength > 8_388_608) throw new TypeError("bundle content: must be 1..8388608 bytes");
    const bytes = new Uint8Array(content.bytes);
    const digest = createHash("sha256").update(bytes).digest("hex") as Hex;
    const entryId = entryIdFor(content.kind, digest);
    const manifest: BundleManifestEntryV1 = Object.freeze({ entryId, kind: content.kind, digest, size: bytes.byteLength });
    const existing = entries.get(entryId);
    if (existing && (existing.manifest.kind !== manifest.kind || existing.manifest.digest !== manifest.digest)) throw new TypeError("bundle content: entry ID collision");
    entries.set(entryId, Object.freeze({ manifest, bytes }));
  }
  const manifests = [...entries.values()].map((entry) => entry.manifest);
  const bundle = Object.freeze({ schemaVersion: 1 as const, inputDigest, rootDigest: bundleRootDigest(manifests), entries: Object.freeze(manifests), expiresAt });
  return Object.freeze({ bundle, entries });
}

/** Rejects evidence that is not backed by the sealed manifest, bytes, kind, and claimed ranges. */
export function validateBundleEvidence(evidence: EvidenceV1, bundle: BundleV1, entries: ReadonlyMap<Uuid, Readonly<{ manifest: BundleManifestEntryV1; bytes: Uint8Array }>>): void {
  const authenticated = parseBundleV1(bundle);
  const manifests = new Map(authenticated.entries.map((entry) => [entry.entryId, entry]));
  if (manifests.size !== authenticated.entries.length || entries.size !== manifests.size) throw new TypeError("evidence: bundle materialization is incomplete");
  for (const [entryId, materialized] of entries) {
    const expected = manifests.get(entryId);
    if (!expected || !bundleManifestEntriesEqual(expected, materialized.manifest)) throw new TypeError("evidence: bundle materialization does not match root");
    validateBundleEntryBytes(expected, materialized.bytes);
  }
  const manifest = manifests.get(evidence.entryId);
  const materialized = entries.get(evidence.entryId);
  if (!manifest || !materialized) throw new TypeError("evidence: entry is not in bundle");
  if (evidence.digest !== manifest.digest || !evidenceKindAllowsEntry(evidence.kind, manifest.kind)) throw new TypeError("evidence: does not match bundle entry");
  if (evidence.byteEnd !== undefined && evidence.byteEnd > materialized.bytes.byteLength) throw new TypeError("evidence: byte range exceeds entry");
  if (evidence.lineEnd !== undefined) validateEvidenceLineRange(evidence, materialized.bytes);
}

export function bundleManifestEntriesEqual(left: BundleManifestEntryV1, right: BundleManifestEntryV1): boolean {
  return left.entryId === right.entryId && left.kind === right.kind && left.digest === right.digest && left.size === right.size;
}

function validateEvidenceLineRange(evidence: EvidenceV1, bytes: Uint8Array): void {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new TypeError("evidence: line ranges require valid UTF-8"); }
  const lines = text.split("\n");
  if (evidence.lineEnd! > lines.length) throw new TypeError("evidence: line range exceeds entry");
  if (evidence.byteStart !== undefined) {
    const start = Buffer.byteLength(lines.slice(0, evidence.lineStart! - 1).join("\n")) + (evidence.lineStart! > 1 ? 1 : 0);
    const end = start + Buffer.byteLength(lines.slice(evidence.lineStart! - 1, evidence.lineEnd!).join("\n"));
    if (evidence.byteStart !== start || evidence.byteEnd !== end) throw new TypeError("evidence: byte and line ranges do not identify the same span");
  }
}
