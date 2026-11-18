import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ReviewBrokerEndpoint } from "./gjc-review-provider-view.js";

interface BrokerEntry {
  readonly child: ReturnType<typeof Bun.spawn>;
  readonly url: string;
  readonly token: string;
  references: number;
}

/** Worker-lifetime host authorities keyed by the resolved provider directory. */
const brokers = new Map<string, Promise<BrokerEntry>>();

const BROKER_ENTRYPOINT = fileURLToPath(new URL("./review-auth-broker-child.ts", import.meta.url));
const HANDSHAKE_TIMEOUT_MS = 30_000;

async function start(agentDir: string): Promise<BrokerEntry> {
  const child = Bun.spawn([process.execPath, BROKER_ENTRYPOINT], {
    env: { PATH: "/usr/bin:/bin", PARANG_REVIEW_AUTH_AGENT_DIR: agentDir },
    stdin: "pipe",
    stdout: "pipe",
    // Crash diagnostics belong to the worker's own service log.
    stderr: "inherit",
  });
  // Bun only opens the child's stdin sink once the parent writes to it; the
  // parent holds it open so the child can treat EOF as worker loss.
  const sink = child.stdin;
  if (sink !== undefined && typeof sink !== "number") sink.write("ready\n");
  try {
    const stdoutReader = child.stdout.getReader();
    let handshake = "";
    const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
    try {
      while (!handshake.includes("\n")) {
        const chunk = await Promise.race([
          stdoutReader.read(),
          Bun.sleep(Math.max(1, deadline - Date.now())).then(() => {
            throw new Error("Review auth broker did not report its endpoint");
          }),
        ]);
        if (chunk.done) throw new Error("Review auth broker exited before reporting its endpoint");
        handshake += new TextDecoder().decode(chunk.value);
      }
    } finally {
      stdoutReader.releaseLock();
    }
    const line = handshake.slice(0, handshake.indexOf("\n"));
    const parsed: unknown = JSON.parse(line);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      typeof (parsed as { url?: unknown }).url !== "string" ||
      typeof (parsed as { token?: unknown }).token !== "string"
    )
      throw new Error("Review auth broker reported an invalid endpoint");
    return {
      child,
      url: (parsed as { url: string }).url,
      token: (parsed as { token: string }).token,
      references: 0,
    };
  } catch (error) {
    child.kill("SIGKILL");
    await child.exited;
    throw error;
  }
}

/**
 * One host auth authority per provider directory, shared by every concurrent
 * review child. Refresh therefore runs through the real store and its SQLite
 * OAuth refresh lease, so two reviews can never replay the same rotating token.
 * The authority closes when its last review finishes; a later review starts a
 * fresh one that reads the current persisted credentials.
 */
export async function acquireReviewAuthBroker(agentDir: string): Promise<ReviewBrokerEndpoint> {
  const key = await realpath(agentDir);
  let pending = brokers.get(key);
  if (pending === undefined) {
    pending = start(key);
    brokers.set(key, pending);
    // A crashed authority must not wedge later reviews.
    pending.then(
      (entry) =>
        void entry.child.exited.then(() => {
          if (brokers.get(key) === pending) brokers.delete(key);
        }),
      () => {
        if (brokers.get(key) === pending) brokers.delete(key);
      },
    );
  }
  const entry = await pending;
  entry.references += 1;
  let released = false;
  return {
    url: entry.url,
    token: entry.token,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      entry.references -= 1;
      if (entry.references > 0) return;
      if (brokers.get(key) === pending) brokers.delete(key);
      try {
        const stdin = entry.child.stdin;
        if (stdin !== undefined && typeof stdin !== "number") stdin.end();
      } catch {}
      const exited = await Promise.race([entry.child.exited, Bun.sleep(5_000).then(() => "timeout" as const)]);
      if (exited === "timeout") entry.child.kill("SIGKILL");
      await entry.child.exited;
    },
  };
}
