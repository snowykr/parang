import { spawn } from "node:child_process";

const MAX_RANGE_BYTES = 1_048_576;

/** Host-only transport. Git inherits the supervisor's process group, never a detached group. */
async function readEvidenceRange(args: readonly string[]): Promise<string> {
  const [revision, path, startText, endText] = args;
  const start = Number(startText);
  const end = Number(endText);
  if (
    args.length !== 4 ||
    !revision ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ||
    !path ||
    path.length > 512 ||
    /[\u0000-\u001F\u007F\\:]/.test(path) ||
    path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    !/^[1-9][0-9]*$/.test(startText ?? "") ||
    !/^[1-9][0-9]*$/.test(endText ?? "") ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end < start ||
    end - start > 100
  )
    throw new TypeError("Invalid immutable evidence range arguments");

  const child = spawn("git", ["show", `${revision}:${path}`], { stdio: ["ignore", "pipe", "ignore"] });
  let spawnError: Error | undefined;
  child.on("error", (error) => {
    spawnError = error;
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  let aborted = false;
  const abort = () => {
    aborted = true;
    child.kill("SIGKILL");
    child.stdout.destroy();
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
  const retain = (bytes: Buffer) => {
    size += bytes.byteLength;
    if (size > MAX_RANGE_BYTES) throw new RangeError("Immutable evidence selected range exceeds byte budget");
    if (bytes.byteLength) chunks.push(Buffer.from(bytes));
  };
  try {
    // Scan raw bytes: skipped lines (even enormous ones) are never accumulated.
    // Decode only the assembled selection so UTF-8 split across chunks stays intact.
    for await (const value of child.stdout) {
      const chunk = value as Buffer;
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
    reachedEof = !stoppedEarly;
    // A terminal newline does not invent an additional empty source line.
    if (!complete) complete = line === end && hasBytes;
  } finally {
    // Breaking the iterator closes its pipe. Kill and await git as well, rather
    // than leaving a blocked writer behind; the outer subreaper still owns and
    // drains all descendants on cancellation/crash before releasing custody.
    if (!reachedEof && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    code = await closed;
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGHUP", abort);
  }
  if (aborted) throw new Error("Immutable evidence read aborted");
  const expectedStop = stoppedEarly && (child.signalCode === "SIGKILL" || child.signalCode === "SIGPIPE");
  if (spawnError || (code !== 0 && !expectedStop)) throw new Error("Unable to read immutable finding evidence");
  if (!complete) throw new RangeError("Immutable evidence range is outside source");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
}

if (import.meta.main) process.stdout.write(await readEvidenceRange(process.argv.slice(2)));
