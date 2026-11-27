import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGjcReviewProviderView } from "../src/runtime/gjc-review-provider-view.js";
import { acquireReviewAuthBroker } from "../src/runtime/review-auth-broker.js";

/**
 * The pinned SDK accepts `balanced` and `earliest-reset`. Round 7 found the host
 * broker validating that snapshot field against a private copy of the list
 * (`balanced`, `quality`, `cost`), so a real configuration made every review
 * fail with "Review auth broker reported an invalid startup auth snapshot".
 * These tests drive the broker the way a worker does, once per credential
 * source, and fail if either source is rejected again.
 */
const CREDENTIAL_ENVIRONMENT = ["GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN", "GJC_CREDENTIAL_RANKING_MODE"] as const;

let root = "";
let agentDir = "";
let savedEnvironment: Record<string, string | undefined> = {};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "parang-ranking-test-")));
  agentDir = join(root, "provider");
  await mkdir(agentDir, { mode: 0o700 });
  savedEnvironment = Object.fromEntries(CREDENTIAL_ENVIRONMENT.map((name) => [name, process.env[name]]));
  // An external authority keeps the broker child out of a provider store while
  // still exercising the startup snapshot the failure lived in.
  process.env.GJC_AUTH_BROKER_URL = "https://broker.example.test";
  process.env.GJC_AUTH_BROKER_TOKEN = "host-broker-token";
  delete process.env.GJC_CREDENTIAL_RANKING_MODE;
});

afterEach(async () => {
  for (const name of CREDENTIAL_ENVIRONMENT) {
    const value = savedEnvironment[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

async function configRankingMode(mode: string): Promise<void> {
  await writeFile(join(agentDir, "config.yml"), `auth:\n  credentialRankingMode: ${mode}\n`);
}

describe("host auth broker startup snapshot", () => {
  test("accepts earliest-reset from config.yml", async () => {
    await configRankingMode("earliest-reset");
    const broker = await acquireReviewAuthBroker(agentDir);
    try {
      expect(broker.startupAuth.credentialRankingMode).toBe("earliest-reset");
      expect(broker.startupAuth.credentialStoreIdentity).toBe("broker:https://broker.example.test");
    } finally {
      await broker.release();
    }
  }, 30_000);

  test("accepts earliest-reset from GJC_CREDENTIAL_RANKING_MODE", async () => {
    process.env.GJC_CREDENTIAL_RANKING_MODE = "earliest-reset";
    const broker = await acquireReviewAuthBroker(agentDir);
    try {
      expect(broker.startupAuth.credentialRankingMode).toBe("earliest-reset");
    } finally {
      await broker.release();
    }
  }, 30_000);

  test("mounts earliest-reset into the scrubbed provider view", async () => {
    await configRankingMode("earliest-reset");
    const view = await buildGjcReviewProviderView(agentDir, { acquireBroker: () => acquireReviewAuthBroker(agentDir) });
    try {
      const mounted = JSON.parse(await readFile(join(view.directory, "config.yml"), "utf8")) as {
        auth?: { credentialRankingMode?: unknown };
      };
      expect(mounted.auth?.credentialRankingMode).toBe("earliest-reset");
    } finally {
      await view.cleanup();
    }
  }, 30_000);
});
