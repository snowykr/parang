import { chmod, lstat, mkdtemp, realpath } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateComputeDirectory } from "./compute-wsl.js";
import { removeTreeBestEffort } from "./tree-cleanup.js";

const MAX_BYTES = 65_536;
const ACK = "retained\n";
export type TerminalHandoffRejection = "byte_budget" | "utf8" | "framing";

/** One private, bounded in-memory result handoff; host credentials are never supplied to the producer. */
export async function startReviewTerminalHandoff(
  retain: (text: string) => void,
  reject: (reason: TerminalHandoffRejection, observedBytes: number, declaredBytes: number | null) => void,
  temporaryRoot?: string,
) {
  const parent =
    temporaryRoot === undefined ? await realpath(tmpdir()) : await ensurePrivateComputeDirectory(temporaryRoot);
  const metadata = await lstat(parent);
  if (
    !metadata.isDirectory() ||
    (metadata.uid !== process.getuid?.() && metadata.uid !== 0) ||
    ((metadata.mode & 0o022) !== 0 && (metadata.mode & 0o1000) === 0)
  )
    throw new Error("Review terminal handoff requires a protected temporary parent");
  const directory = await mkdtemp(join(parent, "parang-review-result-"));
  await chmod(directory, 0o700);
  const path = join(directory, "result.sock");
  const sockets = new Set<Socket>();
  let retained = false;
  let failure: Error | undefined;
  let admitted = false;
  let closing = false;
  const server = createServer((socket) => {
    if (admitted || closing) {
      if (closing) failure ??= new Error("Review terminal handoff received a late connection");
      socket.destroy();
      return;
    }
    admitted = true;
    sockets.add(socket);
    const header = Buffer.alloc(4);
    let headerBytes = 0;
    let declaredBytes: number | null = null;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let finished = false;
    const rejectFrame = (reason: TerminalHandoffRejection): void => {
      finished = true;
      failure = new Error(
        reason === "byte_budget"
          ? "Review terminal analysis exceeds its byte budget"
          : reason === "utf8"
            ? "Review terminal analysis is not UTF-8"
            : "Review terminal handoff frame is incomplete or invalid",
      );
      try {
        reject(reason, bytes, declaredBytes);
      } catch {
        failure = new Error("Review terminal rejection persistence failed");
      }
      socket.destroy();
    };
    socket.on("error", () => {
      failure ??= new Error("Review terminal handoff connection failed");
    });
    socket.once("close", () => {
      if (!closing && !finished) rejectFrame("framing");
      sockets.delete(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      if (closing || finished) return;
      let offset = 0;
      if (headerBytes < 4) {
        const count = Math.min(4 - headerBytes, chunk.length);
        chunk.copy(header, headerBytes, 0, count);
        headerBytes += count;
        offset = count;
        if (headerBytes !== 4) return;
        declaredBytes = header.readUInt32BE(0);
        if (declaredBytes > MAX_BYTES) {
          rejectFrame("byte_budget");
          return;
        }
      }
      const payload = chunk.subarray(offset);
      bytes += payload.length;
      if (bytes > declaredBytes!) {
        rejectFrame("framing");
        return;
      }
      if (payload.length) chunks.push(payload);
      if (bytes !== declaredBytes) return;
      finished = true;
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
      } catch {
        rejectFrame("utf8");
        return;
      }
      try {
        // Synchronous host validation/redaction/fsync completes before the ack.
        retain(text);
        retained = true;
        socket.write(ACK, () => socket.end());
      } catch {
        failure = new Error("Review terminal analysis persistence failed");
        socket.destroy();
      }
    });
    socket.once("end", () => {
      if (!closing && !finished) rejectFrame("framing");
    });
  });
  server.on("error", () => {
    failure = new Error("Review terminal handoff server failed");
    for (const socket of sockets) socket.destroy();
  });
  try {
    await new Promise<void>((resolve, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(path, () => {
        server.removeListener("error", rejectListen);
        resolve();
      });
    });
    await chmod(path, 0o600);
  } catch (error) {
    server.close();
    await removeTreeBestEffort(directory);
    throw error;
  }
  return {
    path,
    directory,
    assertRetained(): void {
      if (failure) throw failure;
      if (!retained) throw new Error("Review terminal evidence was not acknowledged");
    },
    async close(): Promise<"retained" | "empty" | "unknown"> {
      closing = true;
      // An admitted but incomplete frame is not evidence of no result.
      if (sockets.size > 0 && !retained)
        failure ??= new Error("Review terminal handoff closed with an active connection");
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, rejectClose) =>
        server.close((error) => (error ? rejectClose(error) : resolve())),
      );
      // A retained analysis is already acknowledged; a damaged handoff
      // directory must not turn teardown into the review's failure.
      await removeTreeBestEffort(directory);
      return failure ? "unknown" : retained ? "retained" : admitted ? "unknown" : "empty";
    },
  };
}

/** The producer cannot enter disposal until its host has durably retained the result. */
export async function sendReviewTerminalAnalysis(path: string, text: string): Promise<void> {
  const bytes = Buffer.byteLength(text);
  if (bytes > 0xffff_ffff) throw new Error("Review terminal analysis exceeds its byte budget");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    let ack = "";
    const fail = (): void => {
      socket.destroy();
      reject(new Error("Review terminal evidence was not acknowledged"));
    };
    socket.once("error", fail);
    socket.once("connect", () => {
      socket.write(header);
      // Oversized declarations are rejected without copying their payload.
      if (bytes <= MAX_BYTES) socket.write(text);
    });
    socket.on("data", (chunk: Buffer) => {
      if (ack.length + chunk.length > ACK.length) {
        fail();
        return;
      }
      ack += chunk.toString("utf8");
      if (ack.length === ACK.length) {
        if (ack !== ACK) {
          fail();
          return;
        }
        socket.end();
        resolve();
      }
    });
    socket.once("end", () => {
      if (ack !== ACK) fail();
    });
    socket.once("close", () => {
      if (ack !== ACK) fail();
    });
  });
}
