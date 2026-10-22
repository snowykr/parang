import { chmod, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_BYTES = 65_536;
const ACK = "retained\n";
export type TerminalHandoffRejection = "byte_budget" | "utf8";

/** One private, bounded in-memory result handoff; host credentials are never supplied to the producer. */
export async function startReviewTerminalHandoff(
  retain: (text: string) => void,
  reject: (reason: TerminalHandoffRejection, observedBytes: number) => void,
) {
  const parent = await realpath(tmpdir());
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
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    if (admitted || closing) {
      socket.destroy();
      return;
    }
    admitted = true;
    sockets.add(socket);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let rejected = false;
    socket.on("error", () => {
      failure ??= new Error("Review terminal handoff connection failed");
    });
    socket.once("close", () => sockets.delete(socket));
    socket.on("data", (chunk: Buffer) => {
      if (closing || rejected) return;
      bytes += chunk.length;
      if (bytes > MAX_BYTES) {
        rejected = true;
        failure = new Error("Review terminal analysis exceeds its byte budget");
        try {
          reject("byte_budget", bytes);
        } catch {
          failure = new Error("Review terminal rejection persistence failed");
        }
        socket.destroy();
      } else chunks.push(chunk);
    });
    socket.once("end", () => {
      if (closing || rejected) {
        socket.destroy();
        return;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes));
      } catch {
        failure = new Error("Review terminal analysis is not UTF-8");
        try {
          reject("utf8", bytes);
        } catch {
          failure = new Error("Review terminal rejection persistence failed");
        }
        socket.destroy();
        return;
      }
      try {
        // Synchronous host validation/redaction/fsync completes before the ack.
        retain(text);
        retained = true;
        socket.end(ACK);
      } catch {
        failure = new Error("Review terminal analysis persistence failed");
        socket.destroy();
      }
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
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    assertRetained(): void {
      if (failure) throw failure;
      if (!retained) throw new Error("Review terminal evidence was not acknowledged");
    },
    async close(): Promise<void> {
      closing = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, rejectClose) =>
        server.close((error) => (error ? rejectClose(error) : resolve())),
      );
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** The producer cannot enter disposal until its host has durably retained the result. */
export async function sendReviewTerminalAnalysis(path: string, text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    let ack = "";
    const fail = (): void => {
      socket.destroy();
      reject(new Error("Review terminal evidence was not acknowledged"));
    };
    socket.once("error", fail);
    socket.once("connect", () => socket.end(text));
    socket.on("data", (chunk: Buffer) => {
      ack += chunk.toString("utf8");
      if (ack.length > ACK.length) fail();
    });
    socket.once("end", () => {
      if (ack === ACK) resolve();
      else fail();
    });
    socket.once("close", () => {
      if (ack !== ACK) fail();
    });
  });
}
