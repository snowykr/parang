import { Database } from "bun:sqlite";
import { type Dirent, lstatSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import { redactCredentialMaterial } from "../review/renderer.js";

/**
 * Non-secret provider configuration copied into a review sandbox. Everything
 * else in the provider directory is credential-bearing or unknown state and is
 * deliberately absent from the sandbox view.
 */
const VISIBLE_FILES = ["config.yml", "models.yml", "settings.json"] as const;
const PRIVATE_DIRECTORIES = ["resident-cache", "blobs", "sidecar-cache", "sessions"] as const;
const PRIVATE_FILE = /^gjc-(?:error|crash)(?:\.log|-events\.jsonl|-index\.json)(?:[.-].*)?$/;
const MAX_VISIBLE_BYTES = 1_048_576;
const MAX_CREDENTIAL_BYTES = 393_216;
const MAX_DEPTH = 32;
const PROVIDER_VIEW_PREFIX = ".review-provider-";
/** Only an abandoned view is swept; a live review keeps its mount for its whole run. */
const STALE_PROVIDER_VIEW_MS = 6 * 60 * 60 * 1_000;

/** Matches one absolute URL token inside a provider configuration string. */
const URL_TOKEN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i;

/** Whole provider-config maps whose values cannot be classified as non-secret. */
const HIDDEN_CONFIG_MAPS = new Set(["headers", "header"]);

/**
 * Fixed-prefix, code-only notice channel. The host reads only this sentinel so
 * child stderr prose never becomes host-visible evidence.
 */
export const REVIEW_PROCESS_NOTICE_PREFIX = "PARANG-REVIEW-NOTICE ";
export const REVIEW_CREDENTIAL_RETENTION_FAILED = "credential-retention-failed" as const;

export interface ReviewCredentialRow {
  readonly id: number;
  readonly provider: string;
  readonly credentialType: "api_key" | "oauth" | string;
  readonly data: string;
  readonly disabledCause: string | null;
  readonly identityKey: string | null;
  readonly revision: number;
}

export interface ReviewCredentialSnapshot {
  readonly version: 1;
  readonly startupAuth: StartupAuthConfigSnapshot;
  readonly broker: { readonly url: string; readonly token: string } | null;
  readonly rows: readonly ReviewCredentialRow[];
}

export interface ReviewCredentialPatchRow {
  readonly id: number;
  readonly originalData: string;
  readonly data: string;
  readonly credentialType: string;
  readonly disabledCause: string | null;
  readonly identityKey: string | null;
}

export interface ReviewProviderView {
  /** Scrubbed directory; the only provider path mounted into the sandbox. */
  readonly directory: string;
  /** JSON envelope delivered to the review process over stdin. */
  readonly credentials: string;
  /** Applies credential refreshes performed against the in-memory store; returns rows applied. */
  applyCredentialPatch(path: string): Promise<number>;
  cleanup(): Promise<void>;
}

export interface ReviewBrokerEndpoint {
  readonly url: string;
  readonly token: string;
  /**
   * Startup authority the host resolved against the real provider store. It is
   * reported by the broker process so the worker never imports the SDK module
   * graph, which installs process-wide signal handlers that would replace the
   * worker's own graceful shutdown.
   */
  readonly startupAuth: StartupAuthConfigSnapshot;
  release(): Promise<void>;
}

export type ReviewProviderViewOptions =
  | {
      /**
       * Host-owned authority for OAuth refresh. Refresh runs against this one
       * host store instead of a private copy, so concurrent reviews cannot
       * replay a rotating refresh token.
       */
      readonly acquireBroker: () => Promise<ReviewBrokerEndpoint>;
      readonly startupAuth?: never;
    }
  | {
      readonly acquireBroker?: never;
      /**
       * Direct-call authority for hosts that already resolved it. The view
       * builder never resolves startup auth in-process.
       */
      readonly startupAuth: StartupAuthConfigSnapshot;
    };

/**
 * models.yml credential values may name an environment variable or a literal.
 * Shell-command values must fail closed on both sides of the review boundary:
 * the pinned SDK default resolver would otherwise hand `!command` to the
 * provider as a literal API key.
 */
export async function reviewConfigValueResolver(config: string): Promise<string | undefined> {
  if (config.startsWith("!")) throw new Error("Review sessions do not execute !command credential config values");
  return process.env[config] || config;
}

export const REVIEW_CREDENTIAL_HEADER = "PARANG-REVIEW-CREDENTIALS 1\n";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizedKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

const SECRET_KEYS = new Set([
  "accesstoken",
  "apikey",
  "authorization",
  "bearer",
  "clientsecret",
  "cookie",
  "creds",
  "credentials",
  "idtoken",
  "password",
  "passwd",
  "privatekey",
  "refreshtoken",
  "secret",
  "sessionkey",
  "token",
]);

function isSecretKey(key: string): boolean {
  const normalized = normalizedKey(key);
  return (
    SECRET_KEYS.has(normalized) ||
    normalized.endsWith("token") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("password") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("privatekey")
  );
}

/**
 * Scrubs one provider configuration string. A URL query or fragment cannot be
 * classified as non-secret: no generic gateway key is credential-shaped, so a
 * value carrying one is dropped (fail closed) instead of copied into a view a
 * model filesystem tool can read. Recognized credential material is redacted
 * everywhere else in the string.
 */
function scrubConfigString(value: string): string | undefined {
  // Credential redaction also removes zero-width and soft-hyphen code points, so
  // a query split by them is still recognized as a query.
  const redacted = redactCredentialMaterial(value);
  for (const [token] of redacted.matchAll(URL_TOKEN)) {
    if (token.includes("?") || token.includes("#")) return undefined;
  }
  return redacted.replace(URL_TOKEN, (token) => token.replace(URL_USERINFO, "$1[redacted]@"));
}

/** Removes credential-bearing values while preserving every non-secret setting. */
export function scrubProviderConfig(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(value))
    return value.map((entry) => scrubProviderConfig(entry, depth + 1)).filter((entry) => entry !== undefined);
  if (typeof value === "string") return scrubConfigString(value);
  if (!isRecord(value)) return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    // No custom HTTP header value is provably non-secret, and providers use
    // header names this code cannot classify. Fail closed by dropping the whole
    // map rather than trying to denylist individual header names.
    if (HIDDEN_CONFIG_MAPS.has(normalizedKey(key))) continue;
    if (isSecretKey(key)) continue;
    const scrubbed = scrubProviderConfig(entry, depth + 1);
    if (scrubbed !== undefined) result[key] = scrubbed;
  }
  return depth > 0 && Object.keys(result).length === 0 ? undefined : result;
}

async function readVisibleFile(path: string): Promise<unknown | undefined> {
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > MAX_VISIBLE_BYTES)
    throw new Error("Unsafe review sandbox provider content entry");
  const text = await readFile(path, "utf8");
  return path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
}

/** Reads only the credential rows; the provider database itself is never mounted. */
function readCredentialRows(agentDir: string): ReviewCredentialRow[] {
  const path = join(agentDir, "agent.db");
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !metadata.isFile())
      throw new Error("Unsafe review sandbox provider content entry");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  let database: Database | undefined;
  try {
    database = new Database(path, { readonly: true });
    const rows = database
      .query<
        {
          id: number;
          provider: string;
          credential_type: string;
          data: string;
          disabled_cause: string | null;
          identity_key: string | null;
          revision: number;
        },
        []
      >(
        "SELECT id, provider, credential_type, data, disabled_cause, identity_key, revision FROM auth_credentials ORDER BY id ASC",
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      credentialType: row.credential_type,
      data: row.data,
      disabledCause: row.disabled_cause,
      identityKey: row.identity_key,
      revision: row.revision,
    }));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  } finally {
    database?.close();
  }
}

function encodeSnapshot(snapshot: ReviewCredentialSnapshot): string {
  const encoded = JSON.stringify(snapshot);
  if (Buffer.byteLength(encoded) > MAX_CREDENTIAL_BYTES)
    throw new Error("Review provider credential snapshot exceeds its byte budget");
  return encoded;
}

function decodePatch(text: string): ReviewCredentialPatchRow[] {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.rows) || parsed.rows.length > 1024)
    throw new Error("Review credential patch is invalid");
  return parsed.rows.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "number" ||
      !Number.isSafeInteger(entry.id) ||
      entry.id <= 0 ||
      typeof entry.originalData !== "string" ||
      typeof entry.data !== "string" ||
      typeof entry.credentialType !== "string" ||
      (entry.disabledCause !== null && typeof entry.disabledCause !== "string") ||
      (entry.identityKey !== null && typeof entry.identityKey !== "string")
    )
      throw new Error("Review credential patch is invalid");
    return {
      id: entry.id,
      originalData: entry.originalData,
      data: entry.data,
      credentialType: entry.credentialType,
      disabledCause: entry.disabledCause,
      identityKey: entry.identityKey,
    };
  });
}

/**
 * Creates the private host directory that becomes the review's provider mount.
 * The provider parent is preferred, but a read-only parent (EACCES/EROFS) falls
 * back to the private system temporary directory. The fallback reveals no
 * provider state layout and is still mode 0700 and bind-mounted alone, so it
 * never exposes a model-readable credential path.
 */
async function createProviderViewDirectory(agentDir: string): Promise<string> {
  try {
    return await mkdtemp(join(dirname(agentDir), PROVIDER_VIEW_PREFIX));
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code !== "EACCES" && code !== "EROFS" && code !== "EPERM") throw error;
    return await mkdtemp(join(tmpdir(), PROVIDER_VIEW_PREFIX));
  }
}

/**
 * Removes provider views abandoned by a crashed review. Best effort by design:
 * an unreadable or live entry is left alone, and startup never fails here.
 */
export async function sweepStaleReviewProviderViews(
  agentDir: string | undefined,
  now: number = Date.now(),
): Promise<number> {
  const roots = new Set<string>([tmpdir()]);
  if (agentDir !== undefined) roots.add(dirname(agentDir));
  let removed = 0;
  for (const root of roots) {
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(PROVIDER_VIEW_PREFIX) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const path = join(root, entry.name);
      try {
        const metadata = await lstat(path);
        if (now - metadata.mtimeMs < STALE_PROVIDER_VIEW_MS) continue;
        await rm(path, { recursive: true, force: true });
        removed += 1;
      } catch {
        // A view that cannot be inspected or removed is not worth failing startup.
      }
    }
  }
  return removed;
}

/**
 * Builds a throwaway provider view that contains only non-secret configuration.
 * Broker configuration and the startup snapshot travel to the review process
 * over stdin, so no credential-bearing path is reachable by a model filesystem
 * tool and this module never loads the SDK in the worker process.
 */
export async function buildGjcReviewProviderView(
  agentDir: string,
  options: ReviewProviderViewOptions,
): Promise<ReviewProviderView> {
  // The view path only names this attempt's private directory; the real provider
  // path is never bound into the sandbox, so a model reading its own environment
  // learns the provider layout but reaches none of it.
  const directory = await createProviderViewDirectory(agentDir);
  let releaseBroker: (() => Promise<void>) | undefined;
  try {
    await chmod(directory, 0o700);
    const entries = await readdir(agentDir, { withFileTypes: true });
    for (const entry of entries) {
      const visible = (VISIBLE_FILES as readonly string[]).includes(entry.name);
      const privateDirectory = (PRIVATE_DIRECTORIES as readonly string[]).includes(entry.name);
      const privateFile = PRIVATE_FILE.test(entry.name);
      // Existing overlay checks stay: a linked or wrong-typed private entry is
      // rejected instead of being followed or silently replaced.
      if (privateDirectory || privateFile) {
        if (entry.isSymbolicLink() || (privateDirectory ? !entry.isDirectory() : !entry.isFile()))
          throw new Error("Unsafe review sandbox provider content entry");
      }
      if (!visible) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) throw new Error("Unsafe review sandbox provider content entry");
      const parsed = await readVisibleFile(join(agentDir, entry.name));
      if (parsed === undefined) continue;
      await writeFile(join(directory, entry.name), JSON.stringify(scrubProviderConfig(parsed), null, 2), {
        mode: 0o600,
      });
    }
    // A host authority always serves a sandboxed review. The child then never
    // holds a raw credential, never performs a provider rotation, and never
    // writes credential material to a model-readable path. Concurrent reviews
    // also share the store refresh lease, so a rotating token cannot be
    // replayed. The row-envelope transport below is only for direct callers
    // that already resolved the startup authority themselves.
    let startupAuth: StartupAuthConfigSnapshot;
    let broker: StartupAuthConfigSnapshot["broker"];
    let rows: readonly ReviewCredentialRow[];
    if (options.acquireBroker !== undefined) {
      const endpoint = await options.acquireBroker();
      releaseBroker = endpoint.release;
      startupAuth = endpoint.startupAuth;
      broker = { url: endpoint.url, token: endpoint.token };
      rows = [];
    } else {
      startupAuth = options.startupAuth;
      broker = startupAuth.broker;
      rows = broker === null ? readCredentialRows(agentDir) : [];
    }
    const credentials = encodeSnapshot({ version: 1, startupAuth, broker, rows });
    return {
      directory,
      credentials,
      async applyCredentialPatch(path: string): Promise<number> {
        let text: string;
        try {
          text = await readFile(path, "utf8");
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
          throw error;
        }
        const patch = decodePatch(text);
        const captured = new Map(rows.map((row) => [row.id, row]));
        const database = new Database(join(agentDir, "agent.db"));
        try {
          // Another worker legitimately holds the write lock while it refreshes
          // or rotates credentials. Bun's zero default busy timeout fails in
          // about a millisecond with `database is locked`, so wait it out.
          database.exec("PRAGMA busy_timeout = 5000");
          const update = database.query(
            "UPDATE auth_credentials SET data = ?, credential_type = ?, disabled_cause = ?, identity_key = ?, revision = revision + 1, updated_at = strftime('%s','now') WHERE id = ? AND data = ?",
          );
          const apply = database.transaction((entries: readonly ReviewCredentialPatchRow[]) => {
            let applied = 0;
            for (const entry of entries) {
              const original = captured.get(entry.id);
              if (original === undefined || original.data !== entry.originalData) continue;
              applied += update.run(
                entry.data,
                entry.credentialType,
                entry.disabledCause,
                entry.identityKey,
                entry.id,
                entry.originalData,
              ).changes;
            }
            return applied;
          });
          return apply(patch);
        } finally {
          database.close();
        }
      },
      async cleanup(): Promise<void> {
        try {
          await rm(directory, { recursive: true, force: true });
        } finally {
          const release = releaseBroker;
          releaseBroker = undefined;
          await release?.();
        }
      },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    const release = releaseBroker;
    releaseBroker = undefined;
    await release?.().catch(() => {});
    throw error;
  }
}
