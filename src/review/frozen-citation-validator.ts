import { createHash } from "node:crypto";
import type { FrozenReviewInspection, FrozenReviewInspectionResult } from "./frozen-corpus.js";
import type { QualityLocation, QualityReadonly, QualityValidationError } from "./review-result.js";

export type FrozenInspector = (request: FrozenReviewInspection) => Promise<FrozenReviewInspectionResult>;

export class CitationInvalidError extends Error {
  readonly errors: readonly QualityValidationError[];
  constructor(path: string, message: string) {
    super(message);
    this.name = "CitationInvalidError";
    this.errors = [{ code: "citation_invalid", path, message }];
  }
}

/** Run-local cache using only trusted, fully verified frozen inspection bytes. */
export function createFrozenCitationValidator(inspect: FrozenInspector, signal: AbortSignal, manifestDigest?: string) {
  let pinnedManifest = manifestDigest;
  const bindManifest = (digest: string) => {
    if (!/^[a-f0-9]{64}$/.test(digest) || (pinnedManifest !== undefined && digest !== pinnedManifest))
      throw new Error("Frozen inspection page binding mismatch");
    pinnedManifest = digest;
  };
  const inspectPages = async (request: FrozenReviewInspection, consume: (bytes: Buffer) => void) => {
    let offset = 0;
    let digest: string | undefined;
    let total: number | undefined;
    const hash = createHash("sha256");
    for (;;) {
      signal.throwIfAborted();
      const page = await inspect({ ...request, offset, limit: 65_536 });
      signal.throwIfAborted();
      const bytes = Buffer.from(page.data, "base64");
      bindManifest(page.manifestDigest);
      digest ??= page.digest;
      total ??= page.page.totalBytes;
      if (
        page.manifestDigest !== pinnedManifest ||
        page.digest !== digest ||
        page.page.totalBytes !== total ||
        page.page.offset !== offset ||
        bytes.length !== page.page.returnedBytes ||
        offset + bytes.length > total ||
        total > (request.op === "blob" ? 512 : request.op === "history" ? 64 : 8) * 1_024 * 1_024
      )
        throw new Error("Frozen inspection page binding mismatch");
      hash.update(bytes);
      consume(bytes);
      offset += bytes.length;
      if (page.page.nextOffset === null) {
        if (offset !== total || hash.digest("hex") !== digest) throw new Error("Incomplete frozen inspection bytes");
        return;
      }
      if (!bytes.length || page.page.nextOffset !== offset)
        throw new Error("Frozen inspection pagination did not advance");
    }
  };
  const bytes = async (request: FrozenReviewInspection) => {
    const chunks: Buffer[] = [];
    await inspectPages(request, (chunk) => chunks.push(chunk));
    return Buffer.concat(chunks);
  };
  let lastTree: { sha: string; entries: Map<string, { mode: string; type: string; sha: string }> } | undefined;
  const lines = new Map<string, number>();
  const tree = async (sha: string) => {
    if (lastTree?.sha === sha) return lastTree.entries;
    const value = new Map<string, { mode: string; type: string; sha: string }>();
    const data = await bytes({ op: "tree", sha, recursive: true });
    for (const entry of new TextDecoder("utf-8", { fatal: true }).decode(data).split("\0").filter(Boolean)) {
      const match = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(entry);
      if (!match || value.has(match[4]!)) throw new Error("Invalid frozen source tree");
      value.set(match[4]!, { mode: match[1]!, type: match[2]!, sha: match[3]! });
    }
    lastTree = { sha, entries: value };
    return value;
  };
  const location = async (reference: QualityReadonly<QualityLocation>, path: string) => {
    const entry = (await tree(reference.sha)).get(reference.path);
    if (!entry || entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))
      throw new CitationInvalidError(path, "Evidence location is not a regular frozen source blob");
    let count = lines.get(entry.sha);
    if (count === undefined) {
      let newlines = 0,
        size = 0,
        last = -1;
      let invalid: string | undefined;
      const decoder = new TextDecoder("utf-8", { fatal: true });
      await inspectPages({ op: "blob", sha: entry.sha }, (chunk) => {
        try {
          decoder.decode(chunk, { stream: true });
        } catch {
          invalid = "Code evidence cannot cite a non-UTF-8 blob";
        }
        if (chunk.includes(0)) invalid = "Code evidence cannot cite a binary blob";
        for (const byte of chunk) if (byte === 10) newlines++;
        size += chunk.length;
        if (chunk.length) last = chunk[chunk.length - 1]!;
      });
      try {
        decoder.decode();
      } catch {
        invalid = "Code evidence cannot cite a non-UTF-8 blob";
      }
      if (invalid) throw new CitationInvalidError(path, invalid);
      count = newlines + Number(size > 0 && last !== 10);
      lines.set(entry.sha, count);
    }
    if (reference.lineStart < 1 || reference.lineEnd > count)
      throw new CitationInvalidError(path, "Evidence line range exceeds frozen source");
  };
  return { tree, location, bytes, bindManifest };
}
