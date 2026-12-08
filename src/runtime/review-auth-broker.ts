import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import { ensurePrivateComputeDirectory } from "./compute-wsl.js";
import { parseCredentialRankingMode } from "./credential-ranking-mode.js";
import type { ReviewBrokerEndpoint } from "./gjc-review-provider-view.js";

interface BrokerEntry {
  readonly child: ReturnType<typeof Bun.spawn>;
  readonly url: string;
  readonly token: string;
  readonly startupAuth: StartupAuthConfigSnapshot;
  references: number;
  /** Set synchronously before shutdown so a racing acquire never reuses it. */
  closing: boolean;
}

/** Worker-lifetime host authorities keyed by the resolved provider directory. */
const brokers = new Map<string, Promise<BrokerEntry>>();

const BROKER_ENTRYPOINT = fileURLToPath(new URL("./review-auth-broker-child.ts", import.meta.url));
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Credential sources the broker child resolves exactly as this process would. */
const CREDENTIAL_ENVIRONMENT = ["GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN", "GJC_CREDENTIAL_RANKING_MODE"];

/**
 * Non-secret networking and trust configuration that the pinned SDK's HTTP
 * stack honours. A host behind a forward proxy or with a private CA publishes
 * these so the credential authority can reach a token endpoint; without them
 * every review fails at the first credential resolution. Both spellings of the
 * proxy variables are forwarded because the stack (and its undici transport)
 * read both. This set never carries a provider credential, an OAuth token or
 * the broker's own bearer token, and the sandboxed review never receives it.
 */
export const BROKER_NETWORK_ENVIRONMENT = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

/** Exact environment of the broker child; total, so no host variable leaks in. */
function brokerEnvironment(agentDir: string, temporaryRoot?: string): Record<string, string> {
  // The pinned SDK resolves `<agentDir>/.env` through GJC_CODING_AGENT_DIR at
  // module load, exactly as a base GJC process does. The broker owns the real
  // provider store, so it needs that same provider-dir context; the sandboxed
  // review never receives it.
  const environment: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    GJC_CODING_AGENT_DIR: agentDir,
    PARANG_REVIEW_AUTH_AGENT_DIR: agentDir,
    ...(temporaryRoot === undefined ? {} : { TMPDIR: temporaryRoot, SQLITE_TMPDIR: temporaryRoot }),
  };
  for (const name of [...CREDENTIAL_ENVIRONMENT, ...BROKER_NETWORK_ENVIRONMENT]) {
    const value = process.env[name];
    if (value !== undefined && value !== "") environment[name] = value;
  }
  return environment;
}

/**
 * A deadline that never outlives the operation it guards. A bare `Bun.sleep`
 * race leaves its timer pending, which keeps a draining worker alive for the
 * whole timeout after the handshake already succeeded.
 */
function deadline<T>(ms: number, onTimeout: T): { promise: Promise<T>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout), Math.max(1, ms));
    (timer as { unref?: () => void }).unref?.();
  });
  return {
    promise,
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

function stringRecord(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  );
}

/** Validates the child-reported snapshot before it drives credential selection. */
function parseStartupAuth(value: unknown): StartupAuthConfigSnapshot {
  if (value === null || typeof value !== "object") throw new Error("Review auth broker reported no startup auth");
  const snapshot = value as Record<string, unknown>;
  const broker = snapshot.broker;
  if (
    (broker !== null &&
      (typeof broker !== "object" ||
        typeof (broker as { url?: unknown }).url !== "string" ||
        typeof (broker as { token?: unknown }).token !== "string")) ||
    typeof snapshot.credentialStoreIdentity !== "string" ||
    parseCredentialRankingMode(snapshot.credentialRankingMode) === undefined ||
    !stringRecord(snapshot.credentialPins) ||
    snapshot.credentialPreferences === null ||
    typeof snapshot.credentialPreferences !== "object" ||
    Array.isArray(snapshot.credentialPreferences) ||
    !Object.values(snapshot.credentialPreferences).every((entry) => Array.isArray(entry)) ||
    (snapshot.credentialPinStoreIdentity !== undefined && typeof snapshot.credentialPinStoreIdentity !== "string")
  )
    throw new Error("Review auth broker reported an invalid startup auth snapshot");
  return snapshot as unknown as StartupAuthConfigSnapshot;
}

async function start(agentDir: string, temporaryRoot?: string): Promise<BrokerEntry> {
  const child = Bun.spawn([process.execPath, BROKER_ENTRYPOINT], {
    env: brokerEnvironment(agentDir, temporaryRoot),
    // The broker reads only host provider state. A review checkout's `.env`
    // must never become a credential source through the inherited cwd.
    cwd: "/",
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
    const expiry = Date.now() + HANDSHAKE_TIMEOUT_MS;
    try {
      while (!handshake.includes("\n")) {
        const timeout = deadline(expiry - Date.now(), "timeout" as const);
        let chunk: Awaited<ReturnType<typeof stdoutReader.read>> | "timeout";
        try {
          chunk = await Promise.race([stdoutReader.read(), timeout.promise]);
        } finally {
          timeout.cancel();
        }
        if (chunk === "timeout") throw new Error("Review auth broker did not report its endpoint");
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
      startupAuth: parseStartupAuth((parsed as { startupAuth?: unknown }).startupAuth),
      references: 0,
      closing: false,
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
 *
 * The startup-auth snapshot is resolved once when the authority starts, matching
 * the authority's own lifetime: pins and ranking changes apply from the next
 * authority, not mid-flight of a review already holding this one.
 *
 * The bearer token is per authority, not per worker process: it is minted when
 * this authority starts, shared only by the reviews concurrently holding it for
 * the same provider directory, and not accepted after the last release ends the
 * child. The pinned broker API fixes its token set at start, so a token per
 * review would need a separate authority (and a separate store refresh lease)
 * per review; one shared authority is the deliberate trade.
 */
export async function acquireReviewAuthBroker(
  agentDir: string,
  options: { readonly temporaryRoot?: string } = {},
): Promise<ReviewBrokerEndpoint> {
  const providerRoot = await realpath(agentDir);
  const temporaryRoot =
    options.temporaryRoot === undefined ? undefined : await ensurePrivateComputeDirectory(options.temporaryRoot);
  const key = JSON.stringify([providerRoot, temporaryRoot ?? null]);
  let entry: BrokerEntry;
  let authority: Promise<BrokerEntry>;
  for (;;) {
    let pending = brokers.get(key);
    if (pending === undefined) {
      pending = start(providerRoot, temporaryRoot);
      brokers.set(key, pending);
      // A crashed authority must not wedge later reviews.
      pending.then(
        (started) =>
          void started.child.exited.then(() => {
            if (brokers.get(key) === pending) brokers.delete(key);
          }),
        () => {
          if (brokers.get(key) === pending) brokers.delete(key);
        },
      );
    }
    const started = await pending;
    // A concurrent last release may have drained this authority while this
    // acquisition awaited the startup promise. Re-read the map instead of
    // handing out a broker whose child is already shutting down.
    if (started.closing) continue;
    started.references += 1;
    entry = started;
    authority = pending;
    break;
  }
  const releasedEntry = entry;
  let released = false;
  return {
    url: entry.url,
    token: entry.token,
    startupAuth: entry.startupAuth,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      releasedEntry.references -= 1;
      if (releasedEntry.references > 0) return;
      // Mark closing and unpublish before the first await: a concurrent
      // acquire must observe this authority as gone, not reuse it.
      releasedEntry.closing = true;
      if (brokers.get(key) === authority) brokers.delete(key);
      try {
        const stdin = releasedEntry.child.stdin;
        if (stdin !== undefined && typeof stdin !== "number") stdin.end();
      } catch {}
      const stop = deadline(5_000, "timeout" as const);
      let exited: number | "timeout";
      try {
        exited = await Promise.race([releasedEntry.child.exited, stop.promise]);
      } finally {
        stop.cancel();
      }
      if (exited === "timeout") releasedEntry.child.kill("SIGKILL");
      await releasedEntry.child.exited;
    },
  };
}
