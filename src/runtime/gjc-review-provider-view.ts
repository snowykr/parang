import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";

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
  release(): Promise<void>;
}

export interface ReviewProviderViewOptions {
  /**
   * Host-owned authority for OAuth refresh. When the host has no external
   * broker and the snapshot carries a refresher-capable credential, the child
   * proxies refresh to this one host store instead of refreshing a private
   * copy, so concurrent reviews cannot replay a rotating refresh token.
   */
  readonly acquireBroker?: () => Promise<ReviewBrokerEndpoint>;
}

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

/** Removes credential-bearing values while preserving every non-secret setting. */
export function scrubProviderConfig(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(value))
    return value.map((entry) => scrubProviderConfig(entry, depth + 1)).filter((entry) => entry !== undefined);
  if (typeof value === "string")
    return value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+(?::[^/@\s]*)?@/gi, "$1[redacted]@");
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
 * Builds a throwaway provider view that contains only non-secret configuration.
 * Credential rows and broker configuration travel to the review process over
 * stdin, so no credential-bearing path is reachable by a model filesystem tool.
 */
export async function buildGjcReviewProviderView(
  agentDir: string,
  options: ReviewProviderViewOptions = {},
): Promise<ReviewProviderView> {
  // The host path stays out of the sandbox environment: the sandbox binds this
  // directory at a neutral in-sandbox path, so a model reading its own env
  // learns nothing about the provider state layout.
  const directory = await mkdtemp(join(dirname(agentDir), ".review-provider-"));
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
    const { resolveStartupAuthConfig } = await import("@gajae-code/coding-agent/session/startup-auth-config");
    const startupAuth = await resolveStartupAuthConfig(agentDir);
    let broker = startupAuth.broker;
    let rows = broker === null ? readCredentialRows(agentDir) : [];
    // The review sandbox always supplies a host authority. A child then never
    // holds a raw credential, never performs a provider rotation, and never
    // writes credential material to a model-readable path. Concurrent reviews
    // also share the store refresh lease, so a rotating token cannot be
    // replayed. The envelope transport below is only for direct callers.
    if (broker === null && options.acquireBroker !== undefined) {
      const endpoint = await options.acquireBroker();
      releaseBroker = endpoint.release;
      broker = { url: endpoint.url, token: endpoint.token };
      rows = [];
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
