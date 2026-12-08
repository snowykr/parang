import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireReviewAuthBroker } from "../src/runtime/review-auth-broker.js";

/**
 * The broker child is the only process that holds the real provider store, so
 * its environment is an explicit allowlist. It must carry the networking and
 * trust configuration a proxied or private-CA host publishes (otherwise every
 * review fails at credential resolution) and never a provider credential.
 */
const NETWORK_NAMES = [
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
const CREDENTIAL_NAMES = ["GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN", "GJC_CREDENTIAL_RANKING_MODE"] as const;
const TOUCHED = [...NETWORK_NAMES, ...CREDENTIAL_NAMES, "OPENAI_API_KEY", "GITHUB_TOKEN", "PARANG_PROVIDER_CANARY"];

let agentDir = "";
let root = "";
let savedEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "parang-broker-env-test-")));
  agentDir = join(root, "provider");
  await mkdir(agentDir, { mode: 0o700 });
  savedEnvironment = Object.fromEntries(TOUCHED.map((name) => [name, process.env[name]]));
  for (const name of TOUCHED) delete process.env[name];
  process.env.HTTP_PROXY = "http://proxy.example.test:3128";
  process.env.HTTPS_PROXY = "http://proxy.example.test:3128";
  process.env.NO_PROXY = "localhost,127.0.0.1";
  process.env.SSL_CERT_FILE = "/etc/ssl/certs/private-bundle.pem";
  process.env.SSL_CERT_DIR = "/etc/ssl/certs";
  process.env.NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/private-ca.pem";
});

afterEach(async () => {
  for (const name of TOUCHED) {
    const value = savedEnvironment[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function createCredentialDatabase(data: string): void {
  const database = new Database(join(agentDir, "agent.db"));
  try {
    database.exec(`
      CREATE TABLE auth_credentials (
        id INTEGER PRIMARY KEY,
        provider TEXT NOT NULL,
        credential_type TEXT NOT NULL,
        data TEXT NOT NULL,
        disabled_cause TEXT DEFAULT NULL,
        identity_key TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      )
    `);
    database
      .query(
        "INSERT INTO auth_credentials (id, provider, credential_type, data, identity_key, revision) VALUES (1, 'openai', 'api_key', ?, NULL, 1)",
      )
      .run(data);
  } finally {
    database.close();
  }
}

describe("broker child environment", () => {
  test("agent brokers receive explicit private scratch and never reuse a differently rooted authority", async () => {
    const temporaryRoot = join(root, "private tmp 작업");
    await mkdir(temporaryRoot, { mode: 0o700 });
    const original = Bun.spawn;
    const environments: Record<string, string>[] = [];
    Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
      environments.push((args[1]?.env ?? {}) as Record<string, string>);
      return original(...args);
    }) as typeof Bun.spawn;
    let local: Awaited<ReturnType<typeof acquireReviewAuthBroker>> | undefined;
    let agent: Awaited<ReturnType<typeof acquireReviewAuthBroker>> | undefined;
    try {
      local = await acquireReviewAuthBroker(agentDir);
      agent = await acquireReviewAuthBroker(agentDir, { temporaryRoot });
      expect(environments).toHaveLength(2);
      expect(environments[0]!.TMPDIR).toBeUndefined();
      expect(environments[1]!.TMPDIR).toBe(temporaryRoot);
      expect(environments[1]!.SQLITE_TMPDIR).toBe(temporaryRoot);
      expect(agent.url).not.toBe(local.url);
      const unsafe = join(root, "unsafe");
      await mkdir(unsafe, { mode: 0o755 });
      await chmod(unsafe, 0o755);
      await expect(acquireReviewAuthBroker(agentDir, { temporaryRoot: unsafe })).rejects.toThrow("private");
      expect(environments).toHaveLength(2);
    } finally {
      Bun.spawn = original;
      await agent?.release();
      await local?.release();
    }
  });
  test("the spawn environment carries proxy and CA trust settings and no host credentials", async () => {
    process.env.OPENAI_API_KEY = "PARANG-PROVIDER-SECRET-CANARY";
    process.env.GITHUB_TOKEN = "PARANG-GITHUB-TOKEN-CANARY";
    // Capture the exact environment object handed to the broker child.
    const original = Bun.spawn;
    let spawnEnvironment: Record<string, string> | undefined;
    Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
      spawnEnvironment = (args[1]?.env ?? {}) as Record<string, string>;
      return original(...args);
    }) as typeof Bun.spawn;
    try {
      const broker = await acquireReviewAuthBroker(agentDir);
      await broker.release();
    } finally {
      Bun.spawn = original;
    }
    const environment = spawnEnvironment!;
    expect(environment).toBeDefined();
    for (const name of NETWORK_NAMES) expect(environment[name]).toBe(process.env[name]!);
    expect(environment.HTTPS_PROXY).toBe("http://proxy.example.test:3128");
    expect(environment.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/certs/private-ca.pem");
    expect(environment.PATH).toBe("/usr/bin:/bin");
    for (const name of ["OPENAI_API_KEY", "GITHUB_TOKEN", "HOME", "PWD", "SSH_AUTH_SOCK"])
      expect(environment[name]).toBeUndefined();
    expect(Object.keys(environment).sort()).toEqual(
      [
        "GJC_CODING_AGENT_DIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "NO_PROXY",
        "PARANG_REVIEW_AUTH_AGENT_DIR",
        "PATH",
        "SSL_CERT_DIR",
        "SSL_CERT_FILE",
      ].sort(),
    );
  }, 30_000);

  test("a host provider secret in the parent environment never reaches the child", async () => {
    const canaryName = "PARANG_PROVIDER_CANARY";
    process.env[canaryName] = "PARANG-PROVIDER-SECRET-CANARY";
    // The stored row names the config; the authority materializes the value
    // only from its own environment. Seeing the literal name end to end proves
    // the parent's value was not inherited.
    createCredentialDatabase(JSON.stringify({ key: canaryName }));
    const broker = await acquireReviewAuthBroker(agentDir);
    try {
      const response = await fetch(`${broker.url}/v1/snapshot`, {
        headers: { Authorization: `Bearer ${broker.token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        credentials: Array<{ provider: string; credential: { type: string; key?: string } }>;
      };
      const entry = body.credentials.find((candidate) => candidate.provider === "openai");
      expect(entry?.credential.type).toBe("api_key");
      expect(entry?.credential.key).toBe(canaryName);
      expect(JSON.stringify(body)).not.toContain("PARANG-PROVIDER-SECRET-CANARY");
    } finally {
      await broker.release();
    }
  }, 30_000);
});
