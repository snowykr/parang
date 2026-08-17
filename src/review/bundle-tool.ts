import { canonicalJsonSha256, type JsonValue } from "../contracts/canonical.js";
import { bundleManifestEntriesEqual, parseBundleV1, validateBundleEntryBytes, type BundleEntryKind, type BundleManifestEntryV1, type BundleV1 } from "../contracts/bundle.js";
import { parseReviewInputV1, type ReviewInputV1 } from "../contracts/review-input.js";
import { parseBoundedText, parseClosedObject, parseHex, parseInteger, parseString, parseTimestamp, parseUuid, requiredField, type Hex, type Timestamp, type Uuid } from "../contracts/schemas.js";

export type ToolErrorCode = "UNAUTHORIZED" | "EXPIRED" | "CORRUPT" | "BUDGET_EXCEEDED" | "INVALID_ARGUMENT";
export type BundleReaderDescriptorV1 = Readonly<{ readerId: Uuid; inputDigest: Hex; rootDigest: Hex; allowedEntryKinds: readonly BundleEntryKind[]; allowedEntryIds: readonly Uuid[]; maxChunkBytes: 1048576; maxTotalBytes: 16777216; expiresAt: Timestamp }>;
export type BundleToolRequestV1 = Readonly<{ tool: "parang_bundle_read"; callIndex: number; op: "list"; args: { cursor: string | null; limit: number } }> | Readonly<{ tool: "parang_bundle_read"; callIndex: number; op: "read"; args: { entryId: string; offset: number; length: number } }> | Readonly<{ tool: "parang_bundle_read"; callIndex: number; op: "search"; args: { query: string; maxResults: number } }>;
export type BundleEntryBytesV1 = Readonly<{ manifest: BundleManifestEntryV1; bytes: Uint8Array }>;
type EntryBytes = BundleEntryBytesV1;
type Call = Readonly<{ callIndex: number; op: BundleToolRequestV1["op"]; argsDigest: Hex; status: "ok" | "error"; resultEntryIds: readonly Uuid[]; rawBytes: number; readRange?: Readonly<{ entryId: Uuid; offset: number; length: number }> }>;
export type BundleToolTranscriptV1 = Readonly<{ readerId: Uuid; inputDigest: Hex; rootDigest: Hex; calls: readonly Call[]; coverageDigest: Hex }>;
type ErrorResult = Readonly<{ tool: "parang_bundle_read"; callIndex: number; op: BundleToolRequestV1["op"]; status: "error"; error: { code: ToolErrorCode; message: string } }>;

function uniqueIds(ids: readonly Uuid[], label: string): ReadonlySet<Uuid> {
  const unique = new Set<Uuid>();
  for (const id of ids) {
    if (unique.has(id)) throw new TypeError(`${label}: duplicate entryId`);
    unique.add(id);
  }
  return unique;
}

function sameManifest(left: BundleManifestEntryV1, right: BundleManifestEntryV1): boolean {
  return bundleManifestEntriesEqual(left, right);
}

function digestArgs(args: JsonValue): Hex {
  return canonicalJsonSha256(args) as Hex;
}
function parseDescriptor(value: unknown): BundleReaderDescriptorV1 {
  const source = parseClosedObject(value, "bundle descriptor", ["readerId", "inputDigest", "rootDigest", "allowedEntryKinds", "allowedEntryIds", "maxChunkBytes", "maxTotalBytes", "expiresAt"]);
  const allowedEntryKinds = requiredField(source, "allowedEntryKinds", "bundle descriptor");
  const allowedEntryIds = requiredField(source, "allowedEntryIds", "bundle descriptor");
  if (!Array.isArray(allowedEntryKinds) || !Array.isArray(allowedEntryIds)) throw new TypeError("bundle descriptor: allowed entries must be arrays");
  const kinds = ["blob", "diff", "manifest", "line_map", "callsite_index", "policy", "goal", "context", "intent", "ci", "protection"] as const;
  if (allowedEntryKinds.some((kind) => typeof kind !== "string" || !(kinds as readonly string[]).includes(kind))) throw new TypeError("bundle descriptor: invalid allowed entry kind");
  const maxChunkBytes = parseInteger(requiredField(source, "maxChunkBytes", "bundle descriptor"), "bundle descriptor.maxChunkBytes", 1);
  const maxTotalBytes = parseInteger(requiredField(source, "maxTotalBytes", "bundle descriptor"), "bundle descriptor.maxTotalBytes", 1);
  if (maxChunkBytes !== 1_048_576 || maxTotalBytes !== 16_777_216) throw new TypeError("bundle descriptor: invalid read budget");
  return Object.freeze({ readerId: parseUuid(requiredField(source, "readerId", "bundle descriptor")), inputDigest: parseHex(requiredField(source, "inputDigest", "bundle descriptor"), 64, 64), rootDigest: parseHex(requiredField(source, "rootDigest", "bundle descriptor"), 64, 64), allowedEntryKinds: Object.freeze(allowedEntryKinds as BundleEntryKind[]), allowedEntryIds: Object.freeze(allowedEntryIds.map(parseUuid)), maxChunkBytes: 1_048_576, maxTotalBytes: 16_777_216, expiresAt: parseTimestamp(requiredField(source, "expiresAt", "bundle descriptor")) });
}

function parseRequest(value: unknown): BundleToolRequestV1 {
  const source = parseClosedObject(value, "bundle tool request", ["tool", "callIndex", "op", "args"]);
  if (requiredField(source, "tool", "bundle tool request") !== "parang_bundle_read") throw new TypeError("bundle tool request.tool: is invalid");
  const callIndex = parseInteger(requiredField(source, "callIndex", "bundle tool request"), "bundle tool request.callIndex", 0);
  const op = parseString(requiredField(source, "op", "bundle tool request"), "bundle tool request.op");
  const args = requiredField(source, "args", "bundle tool request");
  if (op === "list") {
    const parsed = parseClosedObject(args, "bundle tool request.args", ["cursor", "limit"]);
    const cursor = requiredField(parsed, "cursor", "bundle tool request.args");
    if (cursor !== null && typeof cursor !== "string") throw new TypeError("bundle tool request.args.cursor: is invalid");
    return { tool: "parang_bundle_read", callIndex, op, args: { cursor, limit: parseInteger(requiredField(parsed, "limit", "bundle tool request.args"), "bundle tool request.args.limit", 1) } };
  }
  if (op === "read") {
    const parsed = parseClosedObject(args, "bundle tool request.args", ["entryId", "offset", "length"]);
    return { tool: "parang_bundle_read", callIndex, op, args: { entryId: parseString(requiredField(parsed, "entryId", "bundle tool request.args"), "bundle tool request.args.entryId"), offset: parseInteger(requiredField(parsed, "offset", "bundle tool request.args"), "bundle tool request.args.offset", 0), length: parseInteger(requiredField(parsed, "length", "bundle tool request.args"), "bundle tool request.args.length", 1) } };
  }
  if (op === "search") {
    const parsed = parseClosedObject(args, "bundle tool request.args", ["query", "maxResults"]);
    return { tool: "parang_bundle_read", callIndex, op, args: { query: parseBoundedText(requiredField(parsed, "query", "bundle tool request.args"), 512), maxResults: parseInteger(requiredField(parsed, "maxResults", "bundle tool request.args"), "bundle tool request.args.maxResults", 1) } };
  }
  throw new TypeError("bundle tool request.op: is invalid");
}

export class BundleTool {
  readonly #calls: Call[] = [];
  readonly #authorized: ReadonlyMap<Uuid, EntryBytes>;
  #used = 0;
  #next = 0;

  constructor(
    private readonly descriptor: BundleReaderDescriptorV1,
    bundle: BundleV1,
    input: ReviewInputV1,
    entries: ReadonlyMap<Uuid, EntryBytes>,
    private readonly now: () => Date = () => new Date(),
  ) {
    const validatedDescriptor = parseDescriptor(descriptor);
    this.descriptor = validatedDescriptor;
    const validatedBundle = parseBundleV1(bundle);
    const validatedInput = parseReviewInputV1(input);
    if (validatedDescriptor.rootDigest !== validatedBundle.rootDigest || validatedDescriptor.inputDigest !== validatedBundle.inputDigest || validatedBundle.inputDigest !== validatedInput.inputDigest) throw new TypeError("bundle descriptor: root or input does not match bundle");
    if (validatedDescriptor.expiresAt > validatedBundle.expiresAt) throw new TypeError("bundle descriptor: expiry exceeds bundle expiry");
    const allowedIds = uniqueIds(validatedDescriptor.allowedEntryIds, "bundle descriptor");
    const manifests = new Map(validatedBundle.entries.map((entry) => [entry.entryId, entry]));
    if (manifests.size !== validatedBundle.entries.length || entries.size !== manifests.size) throw new TypeError("bundle entries: missing or duplicate entry");
    for (const [id, value] of entries) {
      const manifest = manifests.get(id);
      if (!manifest || value.manifest.entryId !== id || !sameManifest(manifest, value.manifest)) throw new TypeError("bundle entries: manifest does not match bundle");
    }
    for (const id of allowedIds) {
      const value = entries.get(id);
      if (!value) throw new TypeError("bundle descriptor: authorized entry is missing");
      if (!validatedDescriptor.allowedEntryKinds.includes(value.manifest.kind)) throw new TypeError("bundle descriptor: authorized entry kind is not allowed");
    }
    this.#authorized = new Map([...entries].filter(([id, value]) => allowedIds.has(id) && validatedDescriptor.allowedEntryKinds.includes(value.manifest.kind)));
  }

  call(value: unknown): object {
    let request: BundleToolRequestV1;
    try {
      request = parseRequest(value);
    } catch {
      const invalid: Extract<BundleToolRequestV1, { op: "list" }> = { tool: "parang_bundle_read", callIndex: this.#next++, op: "list", args: { cursor: null, limit: 1 } };
      return this.#fail(invalid, "INVALID_ARGUMENT", "request does not match the bundle tool protocol");
    }
    if (request.callIndex !== this.#next) return this.#fail(request, "INVALID_ARGUMENT", "callIndex must be the next assigned index");
    this.#next++;
    if (this.now().toISOString() >= this.descriptor.expiresAt) return this.#fail(request, "EXPIRED", "reader descriptor has expired");
    if (request.op === "list") return this.#list(request);
    if (request.op === "read") return this.#read(request);
    return this.#search(request);
  }

  transcript(): BundleToolTranscriptV1 {
    const calls = Object.freeze([...this.#calls]);
    const coverage = { readerId: this.descriptor.readerId, inputDigest: this.descriptor.inputDigest, rootDigest: this.descriptor.rootDigest, calls };
    return Object.freeze({ ...coverage, coverageDigest: canonicalJsonSha256(coverage) as Hex });
  }
  transcriptDigest(): Hex {
    return this.transcript().coverageDigest;
  }

  #validatedAuthorizedEntries(): readonly EntryBytes[] {
    for (const value of this.#authorized.values()) validateBundleEntryBytes(value.manifest, value.bytes);
    return [...this.#authorized.values()].sort((left, right) => Buffer.from(left.manifest.entryId).compare(Buffer.from(right.manifest.entryId)));
  }

  #list(request: Extract<BundleToolRequestV1, { op: "list" }>): object {
    const { cursor, limit } = request.args;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256 || (cursor !== null && typeof cursor !== "string")) return this.#fail(request, "INVALID_ARGUMENT", "invalid list arguments");
    let all: readonly EntryBytes[];
    try { all = this.#validatedAuthorizedEntries(); } catch { return this.#fail(request, "CORRUPT", "entry bytes are corrupt"); }
    const start = cursor === null ? 0 : all.findIndex((value) => value.manifest.entryId === cursor) + 1;
    if (cursor !== null && start === 0) return this.#fail(request, "INVALID_ARGUMENT", "cursor is invalid");
    const page = all.slice(start, start + limit).map((value) => value.manifest);
    return this.#ok(request, page.map((entry) => entry.entryId), { tool: "parang_bundle_read", callIndex: request.callIndex, op: "list", status: "ok", entries: page, nextCursor: page.length === limit ? page[page.length - 1]!.entryId : null });
  }

  #read(request: Extract<BundleToolRequestV1, { op: "read" }>): object {
    const { entryId, offset, length } = request.args;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > this.descriptor.maxChunkBytes) return this.#fail(request, "INVALID_ARGUMENT", "invalid read arguments");
    const value = [...this.#authorized.values()].find((candidate) => candidate.manifest.entryId === entryId);
    if (!value) return this.#fail(request, "UNAUTHORIZED", "entry is not authorized");
    try { validateBundleEntryBytes(value.manifest, value.bytes); } catch { return this.#fail(request, "CORRUPT", "entry bytes are corrupt"); }
    if (offset > value.bytes.byteLength) return this.#fail(request, "INVALID_ARGUMENT", "offset exceeds entry size");
    const bytes = value.bytes.slice(offset, Math.min(offset + length, value.bytes.byteLength));
    if (this.#used + bytes.byteLength > this.descriptor.maxTotalBytes) return this.#fail(request, "BUDGET_EXCEEDED", "byte budget exceeded");
    this.#used += bytes.byteLength;
    return this.#ok(request, [value.manifest.entryId], { tool: "parang_bundle_read", callIndex: request.callIndex, op: "read", status: "ok", entryId: value.manifest.entryId, offset, base64Bytes: Buffer.from(bytes).toString("base64"), rawByteCount: bytes.byteLength, eof: offset + bytes.byteLength === value.bytes.byteLength, digest: value.manifest.digest }, bytes.byteLength);
  }

  #search(request: Extract<BundleToolRequestV1, { op: "search" }>): object {
    const { query, maxResults } = request.args;
    if (typeof query !== "string" || !query || new TextEncoder().encode(query).byteLength > 512 || !Number.isSafeInteger(maxResults) || maxResults < 1 || maxResults > 100) return this.#fail(request, "INVALID_ARGUMENT", "invalid search arguments");
    let entries: readonly EntryBytes[];
    try { entries = this.#validatedAuthorizedEntries(); } catch { return this.#fail(request, "CORRUPT", "entry bytes are corrupt"); }
    let matches: { entryId: Uuid; score: number; locations: { byteStart: number; byteEnd: number; lineStart: number; lineEnd: number }[] }[];
    try { matches = entries.map((value) => this.#searchEntry(value, query)).filter((match): match is NonNullable<typeof match> => match !== undefined).slice(0, maxResults); } catch { return this.#fail(request, "INVALID_ARGUMENT", "search requires valid UTF-8 entries"); }
    return this.#ok(request, matches.map((match) => match.entryId), { tool: "parang_bundle_read", callIndex: request.callIndex, op: "search", status: "ok", matches });
  }

  #searchEntry(value: EntryBytes, query: string): { entryId: Uuid; score: number; locations: { byteStart: number; byteEnd: number; lineStart: number; lineEnd: number }[] } | undefined {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(value.bytes);
    const locations: { byteStart: number; byteEnd: number; lineStart: number; lineEnd: number }[] = [];
    let at = text.indexOf(query);
    while (at >= 0 && locations.length < 256) {
      const before = text.slice(0, at);
      const byteStart = Buffer.byteLength(before);
      const lineStart = before.split("\n").length;
      locations.push({ byteStart, byteEnd: byteStart + Buffer.byteLength(query), lineStart, lineEnd: lineStart + query.split("\n").length - 1 });
      at = text.indexOf(query, at + query.length);
    }
    return locations.length ? { entryId: value.manifest.entryId, score: 1, locations } : undefined;
  }

  #ok(request: BundleToolRequestV1, resultEntryIds: readonly Uuid[], response: object, rawBytes = 0): object {
    const readRange = request.op === "read" && resultEntryIds[0] !== undefined
      ? { entryId: resultEntryIds[0], offset: request.args.offset, length: rawBytes }
      : undefined;
    this.#calls.push({ callIndex: request.callIndex, op: request.op, argsDigest: digestArgs(request.args), status: "ok", resultEntryIds, rawBytes, ...(readRange === undefined ? {} : { readRange }) });
    return response;
  }

  #fail(request: BundleToolRequestV1, code: ToolErrorCode, message: string, record = true): ErrorResult {
    if (record) this.#calls.push({ callIndex: request.callIndex, op: request.op, argsDigest: digestArgs(request.args), status: "error", resultEntryIds: [], rawBytes: 0 });
    return { tool: "parang_bundle_read", callIndex: request.callIndex, op: request.op, status: "error", error: { code, message } };
  }
}
