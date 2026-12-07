import { assertIsolatedReviewObjectRepository } from "./review-object-transfer.js";

const MAX_RANGE_BYTES = 1_048_576;

/**
 * Host-only transport. Git inherits the supervisor's process group, never a detached group.
 * With a start and end line it prints that inclusive range; without them, the whole file.
 */
async function readEvidenceRange(args: readonly string[]): Promise<string> {
  let gitDir: string | undefined;
  if (args[0] === "--git-dir") {
    gitDir = args[1];
    if (gitDir === undefined) throw new TypeError("Missing immutable evidence repository");
    await assertIsolatedReviewObjectRepository(gitDir);
    args = args.slice(2);
  }
  const [revision, path, startText, endText] = args;
  const whole = args.length === 2;
  const start = whole ? 1 : Number(startText);
  const end = whole ? Number.POSITIVE_INFINITY : Number(endText);
  if (
    (args.length !== 4 && !whole) ||
    !revision ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ||
    !path ||
    path.length > 512 ||
    /[\u0000-\u0008\u000A-\u001F\u007F\\:]/.test(path) ||
    path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    (!whole &&
      (!/^[1-9][0-9]*$/.test(startText ?? "") ||
        !/^[1-9][0-9]*$/.test(endText ?? "") ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end < start ||
        end - start > 100))
  )
    throw new TypeError("Invalid immutable evidence range arguments");

  const child = Bun.spawn(
    [
      "git",
      "--no-replace-objects",
      "-c",
      "protocol.allow=never",
      "-c",
      "core.hooksPath=/dev/null",
      ...(gitDir === undefined ? [] : [`--git-dir=${gitDir}`]),
      "show",
      `${revision}:${path}`,
    ],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const reader = child.stdout.getReader();
  let aborted = false;
  const abort = () => {
    aborted = true;
    child.kill("SIGKILL");
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  process.once("SIGHUP", abort);
  const chunks: Buffer[] = [];
  let size = 0;
  let line = 1;
  let hasBytes = false;
  let complete = false;
  let stoppedEarly = false;
  let reachedEof = false;
  let code: number | null = null;
  let stoppedByHost = false;
  let cleanupError: unknown;
  const retain = (bytes: Buffer) => {
    size += bytes.byteLength;
    if (size > MAX_RANGE_BYTES) throw new RangeError("Immutable evidence selected range exceeds byte budget");
    if (bytes.byteLength) chunks.push(Buffer.from(bytes));
  };
  try {
    // Scan raw bytes: skipped lines (even enormous ones) are never accumulated.
    // Decode only the assembled selection so UTF-8 split across chunks stays intact.
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(10, offset);
        const limit = newline === -1 ? chunk.length : newline;
        if (limit > offset) hasBytes = true;
        if (line >= start) retain(chunk.subarray(offset, limit));
        if (newline === -1) break;
        if (line === end) {
          complete = true;
          break;
        }
        if (line >= start) retain(chunk.subarray(newline, newline + 1));
        line += 1;
        hasBytes = false;
        offset = newline + 1;
      }
      if (complete) {
        stoppedEarly = true;
        break;
      }
    }
    // A terminal newline does not invent an additional empty source line.
    if (!complete) complete = whole || (line === end && hasBytes);
  } finally {
    // Await native exit directly, independently of Node-compatible pipe-close
    // events. The outer supervisor retains descendant custody on helper crash.
    if (!reachedEof && child.exitCode === null) {
      stoppedByHost = true;
      child.kill("SIGKILL");
    }
    try {
      await reader.cancel();
    } catch (error) {
      cleanupError = error;
    }
    reader.releaseLock();
    code = await child.exited;
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGHUP", abort);
  }
  if (aborted) throw new Error("Immutable evidence read aborted");
  if (cleanupError !== undefined) throw cleanupError;
  if (code !== 0 && !(stoppedEarly && stoppedByHost)) throw new Error("Unable to read immutable finding evidence");
  if (!complete) throw new RangeError("Immutable evidence range is outside source");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
}

if (import.meta.main) process.stdout.write(await readEvidenceRange(process.argv.slice(2)));
