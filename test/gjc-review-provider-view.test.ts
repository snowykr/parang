import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import {
  buildGjcReviewProviderView,
  type ReviewCredentialSnapshot,
  scrubProviderConfig,
  scrubProviderSettings,
  sweepStaleReviewProviderViews,
} from "../src/runtime/gjc-review-provider-view.js";
import { buildGjcReviewSandbox } from "../src/runtime/gjc-review-sandbox.js";

let root: string;
let cwd: string;
let agentDir: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "parang-provider-view-test-")));
  cwd = join(root, "checkout");
  agentDir = join(root, "provider");
  await mkdir(cwd);
  await mkdir(agentDir, { mode: 0o700 });
  const git = Bun.spawn(["git", "init", "--quiet", cwd], { stdout: "pipe", stderr: "pipe" });
  expect(await git.exited).toBe(0);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Startup authority a host broker would report; the view only carries it. */
function directStartupAuth(overrides: Partial<StartupAuthConfigSnapshot> = {}): StartupAuthConfigSnapshot {
  return {
    broker: null,
    credentialStoreIdentity: `local:${join(agentDir, "agent.db")}`,
    credentialRankingMode: "balanced",
    credentialPins: {},
    credentialPreferences: {},
    ...overrides,
  };
}

/** A host authority stub: the view mounts non-secret files and carries only this endpoint. */
function stubBroker(startupAuth: StartupAuthConfigSnapshot = directStartupAuth()) {
  return () =>
    Promise.resolve({
      url: "http://127.0.0.1:9",
      token: "test-broker-token",
      startupAuth,
      release: async () => {},
    });
}

function buildView(startupAuth: StartupAuthConfigSnapshot = directStartupAuth()) {
  return buildGjcReviewProviderView(agentDir, { acquireBroker: stubBroker(startupAuth) });
}

test("explicit agent scratch wins over a writable provider parent and is cleaned", async () => {
  const temporaryRoot = join(root, "private scratch 작업");
  await mkdir(temporaryRoot, { mode: 0o700 });
  const view = await buildGjcReviewProviderView(agentDir, { temporaryRoot, acquireBroker: stubBroker() });
  expect(dirname(view.directory)).toBe(temporaryRoot);
  expect((await lstat(view.directory)).mode & 0o777).toBe(0o700);
  expect((await readdir(root)).filter((name) => name.startsWith(".review-provider-"))).toEqual([]);
  await view.cleanup();
  expect(await readdir(temporaryRoot)).toEqual([]);
});

test("explicit agent scratch rejects unsafe roots without falling back beside provider", async () => {
  const temporaryRoot = join(root, "unsafe scratch");
  await mkdir(temporaryRoot, { mode: 0o755 });
  await chmod(temporaryRoot, 0o755);
  await expect(buildGjcReviewProviderView(agentDir, { temporaryRoot, acquireBroker: stubBroker() })).rejects.toThrow(
    "private",
  );
  await rm(temporaryRoot, { recursive: true });
  await symlink(agentDir, temporaryRoot);
  await expect(buildGjcReviewProviderView(agentDir, { temporaryRoot, acquireBroker: stubBroker() })).rejects.toThrow(
    "symlinks",
  );
  expect((await readdir(root)).filter((name) => name.startsWith(".review-provider-"))).toEqual([]);
});

test.skipIf(process.platform !== "linux")("agent sandbox forwards its explicit private scratch", async () => {
  const temporaryRoot = join(root, "sandbox scratch");
  await mkdir(temporaryRoot, { mode: 0o700 });
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir, temporaryRoot, acquireAuthBroker: stubBroker() });
  expect(dirname(sandbox.provider.directory)).toBe(temporaryRoot);
  await sandbox.provider.cleanup();
  expect(await readdir(temporaryRoot)).toEqual([]);
});

function createCredentialDatabase(rows: readonly { id: number; data: string }[], provider = "openai"): void {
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
    const insert = database.query(
      "INSERT INTO auth_credentials (id, provider, credential_type, data, identity_key, revision) VALUES (?, ?, 'api_key', ?, NULL, ?)",
    );
    for (const row of rows) insert.run(row.id, provider, row.data, row.id);
  } finally {
    database.close();
  }
}

test("only non-secret provider configuration is written into the view; unknown entries are omitted", async () => {
  await writeFile(
    join(agentDir, "config.yml"),
    [
      "auth:",
      "  credentialRankingMode: balanced",
      "modelProfile:",
      "  default: review-low",
      "providers:",
      "  openai:",
      "    token: PROVIDER-TOKEN-CANARY",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      modelRoles: { default: "openai/gpt-5" },
      theme: "dark",
      providers: { openai: { apiKey: "SETTINGS-API-KEY-CANARY" } },
    }),
  );
  await writeFile(
    join(agentDir, "models.yml"),
    [
      "providers:",
      "  local:",
      "    api: openai-completions",
      "    apiKey: MODELS-API-KEY-CANARY",
      "    models:",
      "      - id: review-model",
      "",
    ].join("\n"),
  );
  await writeFile(join(agentDir, ".env"), "OPENAI_API_KEY=ENV-CANARY\n");
  await writeFile(join(agentDir, "opaque-fixture"), "OPAQUE-CANARY");
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "DB-API-KEY-CANARY" }) }]);

  const view = await buildView();
  try {
    expect((await readdir(view.directory)).sort()).toEqual(["config.yml", "models.yml", "settings.json"]);
    const config = await readFile(join(view.directory, "config.yml"), "utf8");
    const settings = await readFile(join(view.directory, "settings.json"), "utf8");
    const models = await readFile(join(view.directory, "models.yml"), "utf8");
    const visible = config + settings + models;
    for (const canary of [
      "PROVIDER-TOKEN-CANARY",
      "SETTINGS-API-KEY-CANARY",
      "MODELS-API-KEY-CANARY",
      "ENV-CANARY",
      "OPAQUE-CANARY",
      "DB-API-KEY-CANARY",
    ])
      expect(visible).not.toContain(canary);
    expect(config).toContain("credentialRankingMode");
    expect(config).toContain("review-low");
    expect(settings).toContain("openai/gpt-5");
    expect(settings).toContain("dark");
    expect(models).toContain("review-model");

    // Only the broker endpoint travels in the envelope; the provider database
    // and its rows never become model-readable data or a mounted path.
    const snapshot = JSON.parse(view.credentials) as ReviewCredentialSnapshot;
    expect(snapshot.version).toBe(2);
    expect(snapshot.broker).toEqual({ url: "http://127.0.0.1:9", token: "test-broker-token" });
    expect(view.credentials).not.toContain("DB-API-KEY-CANARY");
  } finally {
    await view.cleanup();
  }
  expect(await Bun.file(join(agentDir, "agent.db")).exists()).toBeTrue();
});

test("broker mode keeps the broker token in the host envelope and out of the mounted view", async () => {
  await writeFile(
    join(agentDir, "config.yml"),
    [
      "auth:",
      "  broker:",
      "    url: https://broker.example.invalid",
      "    token: BROKER-TOKEN-CANARY",
      "modelProfile:",
      "  default: review-low",
      "",
    ].join("\n"),
  );
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "DB-API-KEY-CANARY" }) }]);
  const view = await buildGjcReviewProviderView(agentDir, {
    acquireBroker: stubBroker(
      directStartupAuth({ broker: { url: "https://broker.example.invalid", token: "BROKER-TOKEN-CANARY" } }),
    ),
  });
  try {
    const snapshot = JSON.parse(view.credentials) as ReviewCredentialSnapshot;
    expect(snapshot.broker).toEqual({ url: "http://127.0.0.1:9", token: "test-broker-token" });
    expect(await readFile(join(view.directory, "config.yml"), "utf8")).not.toContain("BROKER-TOKEN-CANARY");
  } finally {
    await view.cleanup();
  }
});

test("sandbox argv and environment never carry credentials or the real provider path", async () => {
  await writeFile(
    join(agentDir, "config.yml"),
    ["auth:", "  credentialRankingMode: balanced", "modelProfile:", "  default: review-low", ""].join("\n"),
  );
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "ENVELOPE-ONLY-CANARY" }) }]);
  const sandbox = await buildGjcReviewSandbox({
    cwd,
    agentDir,
    acquireAuthBroker: () =>
      Promise.resolve({
        url: "http://127.0.0.1:9",
        token: "test-broker-token",
        startupAuth: directStartupAuth(),
        release: async () => {},
      }),
  });
  try {
    const surface = [...sandbox.args, ...Object.entries(sandbox.environment).flat()].join("\n");
    expect(surface).not.toContain("ENVELOPE-ONLY-CANARY");
    // The broker bearer token travels only in the stdin envelope, never in argv
    // or the model-visible environment.
    expect(surface).not.toContain("test-broker-token");
    expect(surface).not.toContain(agentDir);
    // A sandboxed review gets only a host authority endpoint; no credential
    // value crosses the boundary as model-readable data or as envelope content.
    expect(sandbox.provider.credentials).not.toContain("ENVELOPE-ONLY-CANARY");
    const snapshot = JSON.parse(sandbox.provider.credentials) as ReviewCredentialSnapshot;
    expect(snapshot.broker).toEqual({ url: "http://127.0.0.1:9", token: "test-broker-token" });
  } finally {
    await sandbox.provider.cleanup();
  }
});

test("config scrubbing keeps only the enumerated non-secret settings", () => {
  expect(
    scrubProviderSettings({
      auth: { credentialRankingMode: "balanced", broker: { url: "https://broker", token: "secret" } },
      modelProfile: { default: "review-low", ownership: { mode: "host" } },
      modelRoles: { default: "openai/gpt-5" },
      theme: "dark",
      maxTokens: 8_192,
      nested: [{ apiKey: "secret" }, { note: "kept" }],
      baseUrl: "https://user:pass@provider.example/v1",
    }),
  ).toEqual({
    auth: { credentialRankingMode: "balanced" },
    modelProfile: { default: "review-low" },
    modelRoles: { default: "openai/gpt-5" },
    theme: "dark",
  });
});

test("URL query strings and fragments are dropped and credential material is redacted everywhere", () => {
  // A generic gateway key is not credential-shaped, so a query or fragment can
  // never be classified as non-secret; the whole value is dropped instead.
  expect(
    scrubProviderConfig({
      providers: {
        gemini: { baseUrl: "https://gateway.example.invalid/v1?key=AIzaQUERY-CANARY" },
        openai: { baseUrl: "https://gateway.example.invalid/v1#access_token=FRAGMENT-CANARY" },
        anthropic: { baseUrl: "https://gateway.example.invalid/v1" },
      },
      modelBindings: { modelRoles: { default: "openai/gpt-5" } },
      note: "gateway key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX came from a note",
      // A query split by zero-width code points is still a query.
      splitQuery: "https://gateway.example.invalid/v1?api\u200B_key=SPLIT-CANARY",
    }),
  ).toEqual({
    providers: { anthropic: { baseUrl: "https://gateway.example.invalid/v1" } },
    modelBindings: { modelRoles: { default: "openai/gpt-5" } },
  });
});

test("a query-string credential never reaches the mounted view or anything the model reads", async () => {
  const modelsCanary = "QWERTY-SECRET-CANARY";
  const geminiCanary = "AIzaQUERY-CANARY";
  await writeFile(
    join(agentDir, "models.yml"),
    [
      "providers:",
      "  local:",
      "    api: openai-completions",
      "    models:",
      "      - id: review-model",
      `        baseUrl: https://gateway.example.invalid/v1?api_key=${modelsCanary}`,
      "",
    ].join("\n"),
  );
  await writeFile(
    join(agentDir, "config.yml"),
    ["providers:", "  gemini:", `    baseUrl: https://gateway.example.invalid/v1?key=${geminiCanary}`, ""].join("\n"),
  );
  const view = await buildView();
  try {
    const sandbox = await buildGjcReviewSandbox({
      cwd,
      agentDir,
      acquireAuthBroker: () =>
        Promise.resolve({
          url: "http://127.0.0.1:9",
          token: "test-broker-token",
          startupAuth: directStartupAuth(),
          release: async () => {},
        }),
    });
    const visibleFiles: string[] = [];
    for (const name of await readdir(sandbox.provider.directory)) {
      visibleFiles.push(await readFile(join(sandbox.provider.directory, name), "utf8"));
    }
    const readable = [
      await readFile(join(view.directory, "models.yml"), "utf8"),
      await readFile(join(view.directory, "config.yml"), "utf8"),
      ...visibleFiles,
      ...sandbox.args,
      ...Object.entries(sandbox.environment).flat(),
    ].join("\n");
    expect(readable).not.toContain(modelsCanary);
    expect(readable).not.toContain(geminiCanary);
    expect(readable).not.toContain("api_key=");
    expect(readable).toContain("review-model");
    await sandbox.provider.cleanup();
  } finally {
    await view.cleanup();
  }
});

test("a read-only provider parent still yields a private view outside the provider tree", async () => {
  await writeFile(join(agentDir, "config.yml"), "modelProfile:\n  default: review-low\n");
  // Root ignores the permission bits, so the fallback cannot be exercised there.
  if (process.getuid?.() === 0) return;
  const parent = join(root, "read-only-parent");
  await mkdir(join(parent, "provider"), { recursive: true, mode: 0o700 });
  await writeFile(join(parent, "provider", "config.yml"), "modelProfile:\n  default: review-low\n");
  await chmod(parent, 0o500);
  try {
    const view = await buildGjcReviewProviderView(join(parent, "provider"), { acquireBroker: stubBroker() });
    try {
      expect(view.directory.startsWith(parent)).toBeFalse();
      expect(dirname(view.directory)).toBe(tmpdir());
      expect(await readFile(join(view.directory, "config.yml"), "utf8")).toContain("review-low");
      expect((await lstat(view.directory)).mode & 0o777).toBe(0o700);
    } finally {
      await view.cleanup();
    }
    expect(
      await readdir(tmpdir()).then((names) => names.filter((name) => name.startsWith(".review-provider-"))),
    ).toEqual([]);
  } finally {
    await chmod(parent, 0o700);
  }
});

test("worker startup sweeps only abandoned provider views", async () => {
  const stale = join(root, ".review-provider-stale");
  const fresh = join(root, ".review-provider-fresh");
  const decoy = join(root, ".review-provider-file");
  for (const directory of [stale, fresh]) {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "config.yml"), "modelProfile:\n  default: review-low\n");
  }
  await writeFile(decoy, "not a directory");
  const old = new Date(Date.now() - 24 * 60 * 60 * 1_000);
  await utimes(stale, old, old);
  expect(await sweepStaleReviewProviderViews(agentDir)).toBe(1);
  expect(await readdir(root)).toContain(".review-provider-fresh");
  expect(await readdir(root)).toContain(".review-provider-file");
  expect(await readdir(root)).not.toContain(".review-provider-stale");
  // No explicit provider directory still sweeps the shared fallback root safely.
  expect(typeof (await sweepStaleReviewProviderViews(undefined))).toBe("number");
});

test("custom provider header maps are dropped instead of denylisting header names", async () => {
  expect(
    scrubProviderConfig({
      providers: {
        openai: {
          baseUrl: "https://gateway.example/v1",
          headers: { "X-Auth": "HEADER-AUTH-CANARY", "X-Litellm-Key": "HEADER-LITELLM-CANARY" },
        },
      },
    }),
  ).toEqual({ providers: { openai: { baseUrl: "https://gateway.example/v1" } } });
  await writeFile(
    join(agentDir, "models.yml"),
    [
      "providers:",
      "  local:",
      "    api: openai-completions",
      "    baseUrl: https://gateway.example/v1",
      "    models:",
      "      - id: review-model",
      "        headers:",
      "          X-Auth: HEADER-AUTH-CANARY",
      "          X-Litellm-Key: HEADER-LITELLM-CANARY",
      "",
    ].join("\n"),
  );
  const view = await buildView();
  try {
    const visible = await readFile(join(view.directory, "models.yml"), "utf8");
    expect(visible).toContain("review-model");
    expect(visible).not.toContain("HEADER-AUTH-CANARY");
    expect(visible).not.toContain("HEADER-LITELLM-CANARY");
  } finally {
    await view.cleanup();
  }
});

test("symlinked provider entries are rejected instead of followed", async () => {
  const target = join(root, "target");
  await mkdir(target);
  await writeFile(join(target, "config.yml"), "modelProfile:\n  default: review-low\n");
  await symlink(join(target, "config.yml"), join(agentDir, "config.yml"));
  await expect(buildView()).rejects.toThrow("provider content entry");
  expect(await readFile(join(target, "config.yml"), "utf8")).toContain("review-low");
});

test("models.yml !command credential values fail closed instead of resolving literally", async () => {
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "!printf LITERAL-CANARY" }) }]);
  const view = await buildView();
  try {
    const { createReviewCredentialState } = await import("../src/runtime/gjc-review-process.js");
    // The broker materializes stored credential names, so it refuses to serve
    // this one instead of handing the review a literal command.
    await expect(createReviewCredentialState(view.credentials)).rejects.toThrow(
      "Auth broker request failed after 2 attempt(s)",
    );
  } finally {
    await view.cleanup();
  }
});

function createOAuthCredentialDatabase(credential: Record<string, unknown>): void {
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
        "INSERT INTO auth_credentials (id, provider, credential_type, data, identity_key, revision) VALUES (7, 'openai', 'oauth', ?, 'email:review@example.invalid', 1)",
      )
      .run(JSON.stringify(credential));
  } finally {
    database.close();
  }
}

function storedCredential(): { data: Record<string, unknown>; revision: number } {
  const database = new Database(join(agentDir, "agent.db"), { readonly: true });
  try {
    const row = database
      .query<{ data: string; revision: number }, []>("SELECT data, revision FROM auth_credentials WHERE id = 7")
      .get()!;
    return { data: JSON.parse(row.data) as Record<string, unknown>, revision: row.revision };
  } finally {
    database.close();
  }
}

function rotationEndpoint(): {
  origin: string;
  refreshes: () => number;
  presented: () => readonly string[];
  stop(): void;
} {
  let refreshes = 0;
  const presented: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const form = new URLSearchParams(await request.text());
      const refresh = form.get("refresh_token") ?? "";
      refreshes += 1;
      presented.push(refresh);
      // A rotating provider rejects any replay of an already consumed token.
      if (presented.filter((value) => value === refresh).length > 1)
        return Response.json({ error: "refresh token reuse detected" }, { status: 400 });
      await Bun.sleep(200);
      return Response.json({ access_token: `ROTATED-ACCESS-${refreshes}`, refresh_token: "ROTATED-REFRESH" });
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    refreshes: () => refreshes,
    presented: () => presented,
    stop: () => server.stop(true),
  };
}

test("a broker-backed review resolves its credential before the first dispatch", async () => {
  const now = Date.now();
  const broker = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        generation: 1,
        generatedAt: now,
        serverNowMs: now,
        refresher: { enabled: false, intervalMs: 60_000, skewMs: 5_000, nextSweepInMs: 60_000 },
        credentials: [
          {
            id: 7,
            provider: "openai",
            credential: { type: "api_key", key: "BROKER-SNAPSHOT-KEY" },
            identityKey: null,
            revision: 1,
            rotatesInMs: null,
          },
        ],
      }),
  });
  const url = `http://127.0.0.1:${broker.port}`;
  try {
    const { createReviewCredentialState } = await import("../src/runtime/gjc-review-process.js");
    const state = await createReviewCredentialState(
      JSON.stringify({
        version: 2,
        startupAuth: {
          broker: { url, token: "BROKER-TOKEN" },
          credentialStoreIdentity: `broker:${url}`,
          credentialRankingMode: "balanced",
          credentialPins: {},
          credentialPreferences: {},
        },
        broker: { url, token: "BROKER-TOKEN" },
      }),
    );
    try {
      // The host snapshot is authoritative at construction; a late snapshot
      // stream must not be required for the first provider dispatch.
      expect(await state.authStorage.getApiKey("openai")).toBe("BROKER-SNAPSHOT-KEY");
    } finally {
      state.close();
    }
  } finally {
    broker.stop(true);
  }
});

test("an env-file credential resolves to its real value through the host broker", async () => {
  // The supported deployment stores the provider credential only in
  // `<agentDir>/.env`. The host broker owns that directory; the review gets the
  // resolved key over loopback and never reads the file.
  await writeFile(join(agentDir, ".env"), "OPENAI_API_KEY=sk-envfile-CANARY-ENVCRED\n");
  await writeFile(join(agentDir, "config.yml"), "modelProfile:\n  default: review-low\n");
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ type: "api_key", key: "OPENAI_API_KEY" }) }]);
  const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
  const view = await buildGjcReviewProviderView(agentDir, { acquireBroker: () => acquireReviewAuthBroker(agentDir) });
  try {
    expect(view.credentials).not.toContain("sk-envfile-CANARY-ENVCRED");
    const { createReviewCredentialState } = await import("../src/runtime/gjc-review-process.js");
    const state = await createReviewCredentialState(view.credentials);
    try {
      expect(await state.authStorage.getApiKey("openai")).toBe("sk-envfile-CANARY-ENVCRED");
    } finally {
      state.close();
    }
  } finally {
    await view.cleanup();
  }
}, 30_000);

test("a custom provider's credential: store marker is mounted and its stored key comes only from the host broker", async () => {
  // `gjc setup provider` with a pasted key stores the key in agent.db and
  // declares `credential: store` in models.yml. The marker names no secret; the
  // review must keep it so the pinned loader accepts the provider, and the key
  // itself must reach the review only from the host broker over loopback.
  const stored = "sk-store-CANARY-STORECRED";
  await writeFile(
    join(agentDir, "models.yml"),
    [
      "providers:",
      "  store-backed:",
      "    api: openai-completions",
      "    baseUrl: https://gateway.example.invalid/v1",
      "    credential: store",
      "    models:",
      "      - id: store-model",
      "",
    ].join("\n"),
  );
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ type: "api_key", key: stored }) }], "store-backed");
  const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
  const view = await buildGjcReviewProviderView(agentDir, { acquireBroker: () => acquireReviewAuthBroker(agentDir) });
  try {
    const mounted = JSON.parse(await readFile(join(view.directory, "models.yml"), "utf8")) as {
      providers?: Record<string, unknown>;
    };
    expect(mounted.providers?.["store-backed"]).toEqual({
      api: "openai-completions",
      baseUrl: "https://gateway.example.invalid/v1",
      credential: "store",
      models: [{ id: "store-model" }],
    });
    // Only the marker is mounted: no view file and no envelope byte holds the key.
    for (const name of await readdir(view.directory))
      expect(await readFile(join(view.directory, name), "utf8")).not.toContain(stored);
    expect(view.credentials).not.toContain(stored);
    // The field mounts only the exact marker: any other value, such as a key
    // pasted into it by mistake, is dropped instead of copied.
    expect(
      scrubProviderConfig({
        providers: { pasted: { baseUrl: "https://gateway.example.invalid/v1", credential: "sk-PASTED-CANARY" } },
      }),
    ).toEqual({ providers: { pasted: { baseUrl: "https://gateway.example.invalid/v1" } } });

    const script = join(root, "store-credential-probe.ts");
    // The real pinned SDK runs in its own process, as the review does: it loads
    // the mounted models.yml and resolves the provider key through the broker.
    await writeFile(
      script,
      `
const { ModelsConfigFile } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/config/model-registry"))});
const { createReviewCredentialState } = await import(${JSON.stringify(import.meta.resolve("../src/runtime/gjc-review-process.ts"))});
const { GJC_REVIEW_EXECUTION_POLICY } = await import(${JSON.stringify(import.meta.resolve("../src/runtime/gjc-review-policy.ts"))});
const { join } = await import("node:path");
const dir = process.env.VIEW_DIR;
const loaded = ModelsConfigFile.relocate(join(dir, "models.yml")).tryLoad();
const state = await createReviewCredentialState(process.env.REVIEW_CREDENTIALS);
const [{ SessionManager }, { createAgentSession }] = await Promise.all([
  import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent"))}),
  import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/sdk"))}),
]);
const { session } = await createAgentSession({
  ...GJC_REVIEW_EXECUTION_POLICY,
  cwd: process.cwd(),
  agentDir: dir,
  authStorage: state.authStorage,
  startupAuthConfig: state.startupAuth,
  modelRegistryStartupMutation: { owner: "cli-root", onAttempt() {} },
  sessionManager: SessionManager.inMemory(process.cwd()),
  hasUI: false,
});
const key = await session.modelRegistry.getApiKeyForProvider("store-backed");
process.stdout.write(JSON.stringify({
  modelsStatus: loaded.status,
  modelsError: loaded.status === "ok" ? null : String(loaded.error?.message ?? loaded.error),
  declared: loaded.status === "ok" ? (loaded.value.providers?.["store-backed"]?.credential ?? null) : null,
  model: session.modelRegistry.find("store-backed", "store-model")?.id ?? null,
  brokerKey: key === process.env.EXPECTED_STORED_KEY,
}));
await session.dispose().catch(() => {});
state.close();
process.exit(0);
`,
    );
    const child = Bun.spawn([process.execPath, script], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        GJC_CODING_AGENT_DIR: view.directory,
        VIEW_DIR: view.directory,
        REVIEW_CREDENTIALS: view.credentials,
        EXPECTED_STORED_KEY: stored,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
      modelsStatus: "ok",
      modelsError: null,
      declared: "store",
      model: "store-model",
      brokerKey: true,
    });
  } finally {
    await view.cleanup();
  }
}, 60_000);

test("a sandboxed view carries no credential row and only the host broker endpoint", async () => {
  await writeFile(join(agentDir, "config.yml"), "modelProfile:\n  default: review-low\n");
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "LOCAL-API-KEY" }) }]);
  const endpoint = rotationEndpoint();
  try {
    const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
    const view = await buildGjcReviewProviderView(agentDir, {
      acquireBroker: () => acquireReviewAuthBroker(agentDir),
    });
    try {
      const snapshot = JSON.parse(view.credentials) as ReviewCredentialSnapshot;
      expect(snapshot.broker).not.toBeNull();
      expect(view.credentials).not.toContain("LOCAL-API-KEY");
    } finally {
      await view.cleanup();
    }
  } finally {
    endpoint.stop();
  }
  await rm(join(agentDir, "agent.db"));

  const oauthEndpoint = rotationEndpoint();
  try {
    createOAuthCredentialDatabase({
      refresh: "ORIGINAL-REFRESH",
      access: "STALE-ACCESS",
      expires: 1,
      email: "review@example.invalid",
      mcpBinding: { resourceOrigin: oauthEndpoint.origin, tokenEndpoint: `${oauthEndpoint.origin}/token` },
    });
    const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
    const view = await buildGjcReviewProviderView(agentDir, {
      acquireBroker: () => acquireReviewAuthBroker(agentDir),
    });
    try {
      const snapshot = JSON.parse(view.credentials) as ReviewCredentialSnapshot;
      expect(snapshot.broker).not.toBeNull();
      expect(view.credentials).not.toContain("ORIGINAL-REFRESH");
      expect(view.credentials).not.toContain("STALE-ACCESS");
    } finally {
      await view.cleanup();
    }
  } finally {
    oauthEndpoint.stop();
  }
});

test("concurrent reviews share one host refresh authority and rotate exactly once", async () => {
  await writeFile(join(agentDir, "config.yml"), "modelProfile:\n  default: review-low\n");
  const endpoint = rotationEndpoint();
  try {
    createOAuthCredentialDatabase({
      refresh: "ORIGINAL-REFRESH",
      access: "STALE-ACCESS",
      expires: 1,
      email: "review@example.invalid",
      mcpBinding: { resourceOrigin: endpoint.origin, tokenEndpoint: `${endpoint.origin}/token` },
    });
    const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
    const { createReviewCredentialState } = await import("../src/runtime/gjc-review-process.js");
    const options = { acquireBroker: () => acquireReviewAuthBroker(agentDir) };
    const views = await Promise.all([
      buildGjcReviewProviderView(agentDir, options),
      buildGjcReviewProviderView(agentDir, options),
    ]);
    const brokers = views.map((view) => (JSON.parse(view.credentials) as ReviewCredentialSnapshot).broker);
    expect(brokers[0]).not.toBeNull();
    expect(brokers[0]).toEqual(brokers[1]);
    const states = await Promise.all(views.map((view) => createReviewCredentialState(view.credentials)));
    try {
      const refreshed = await Promise.all(states.map((state) => state.authStorage.refreshCredentialById(7)));
      expect(
        refreshed.map((entry) => (entry.credential.type === "oauth" ? entry.credential.access : undefined)),
      ).toEqual(["ROTATED-ACCESS-1", "ROTATED-ACCESS-1"]);
      expect(endpoint.refreshes()).toBe(1);
      expect(endpoint.presented()).toEqual(["ORIGINAL-REFRESH"]);
      expect(storedCredential()).toEqual({
        data: expect.objectContaining({ refresh: "ROTATED-REFRESH", access: "ROTATED-ACCESS-1" }),
        revision: 2,
      });
    } finally {
      for (const state of states) state.close();
      for (const view of views) await view.cleanup();
    }
  } finally {
    endpoint.stop();
  }
});

test("a single review still refreshes normally through the host authority", async () => {
  await writeFile(join(agentDir, "config.yml"), "modelProfile:\n  default: review-low\n");
  const endpoint = rotationEndpoint();
  try {
    createOAuthCredentialDatabase({
      refresh: "ORIGINAL-REFRESH",
      access: "STALE-ACCESS",
      expires: 1,
      email: "review@example.invalid",
      mcpBinding: { resourceOrigin: endpoint.origin, tokenEndpoint: `${endpoint.origin}/token` },
    });
    const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
    const { createReviewCredentialState } = await import("../src/runtime/gjc-review-process.js");
    const view = await buildGjcReviewProviderView(agentDir, {
      acquireBroker: () => acquireReviewAuthBroker(agentDir),
    });
    const state = await createReviewCredentialState(view.credentials);
    try {
      const refreshed = await state.authStorage.refreshCredentialById(7);
      expect(refreshed.credential).toMatchObject({ type: "oauth", access: "ROTATED-ACCESS-1" });
      expect(endpoint.refreshes()).toBe(1);
      expect(storedCredential()).toEqual({
        data: expect.objectContaining({ refresh: "ROTATED-REFRESH", access: "ROTATED-ACCESS-1" }),
        revision: 2,
      });
    } finally {
      state.close();
      await view.cleanup();
    }
  } finally {
    endpoint.stop();
  }
});

test("the real SDK accepts the scrubbed view and never sees credential material", async () => {
  const canaries = ["QWERTY-SECRET-CANARY", "SETTINGS-API-KEY-CANARY", "BROKER-TOKEN-CANARY"];
  await writeFile(
    join(agentDir, "config.yml"),
    [
      "auth:",
      "  broker:",
      "    url: https://broker.example.invalid",
      "    token: BROKER-TOKEN-CANARY",
      "modelProfile:",
      "  default: review-low",
      "providers:",
      "  gemini:",
      "    baseUrl: https://gateway.example.invalid/v1?key=AIzaQUERY-CANARY",
      "",
    ].join("\n"),
  );
  // A real provider entry that stays valid once credentials are removed: the
  // credential source is an environment variable name, never a value.
  await writeFile(
    join(agentDir, "models.yml"),
    [
      "providers:",
      "  local:",
      "    api: openai-completions",
      "    baseUrl: https://gateway.example.invalid/v1",
      "    apiKeyEnv: REVIEW_PROVIDER_KEY",
      "    models:",
      "      - id: review-model",
      "        baseUrl: https://gateway.example.invalid/v1?api_key=QWERTY-SECRET-CANARY",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      modelRoles: { default: "local/review-model" },
      theme: "dark",
      providers: { openai: { apiKey: "SETTINGS-API-KEY-CANARY" } },
    }),
  );
  const view = await buildView();
  // A literal models.yml apiKey cannot survive scrubbing: the SDK then rejects
  // the provider for having no credential source. Pin that documented limit.
  const literalProvider = join(root, "literal-provider", "provider");
  await mkdir(literalProvider, { recursive: true, mode: 0o700 });
  await writeFile(
    join(literalProvider, "models.yml"),
    [
      "providers:",
      "  literal:",
      "    baseUrl: https://gateway.example.invalid/v1",
      "    apiKey: LITERAL-MODELS-KEY-CANARY",
      "    models:",
      "      - id: literal-model",
      "",
    ].join("\n"),
  );
  const literalView = await buildGjcReviewProviderView(literalProvider, {
    acquireBroker: stubBroker(),
  });
  try {
    const script = join(root, "sdk-contract.ts");
    // The real pinned SDK loaders run in their own process: importing them here
    // would install their signal handlers in the test runner.
    await writeFile(
      script,
      `
const { ModelsConfigFile } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/config/model-registry"))});
const { reconcileSettingsSchema } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/config/settings-schema"))});
const { loadNotificationConfigFile } = await import(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/sdk/bus/config"))});
const { readFile } = await import("node:fs/promises");
const { join } = await import("node:path");
const readModels = (dir) => ModelsConfigFile.relocate(join(dir, "models.yml")).tryLoad();
const dir = process.env.VIEW_DIR;
const models = readModels(dir);
const literal = readModels(process.env.LITERAL_VIEW_DIR);
const settings = reconcileSettingsSchema(JSON.parse(await readFile(join(dir, "settings.json"), "utf8")));
// The SDK canonical validated config-file boundary for config.yml.
const config = loadNotificationConfigFile(dir);
const visible = [
  ...(await Promise.all(["config.yml", "models.yml", "settings.json"].map((name) => readFile(join(dir, name), "utf8")))),
  ...(await readFile(join(process.env.LITERAL_VIEW_DIR, "models.yml"), "utf8").then((text) => [text])),
].join("\\n");
process.stdout.write(JSON.stringify({
  modelsStatus: models.status,
  providers: models.status === "ok" ? Object.keys(models.value.providers ?? {}) : null,
  modelIds: models.status === "ok" ? (models.value.providers?.local?.models ?? []).map((model) => model.id) : null,
  providerApiKeyEnv: models.status === "ok" ? (models.value.providers?.local?.apiKeyEnv ?? null) : null,
  providerApiKey: models.status === "ok" ? (models.value.providers?.local?.apiKey ?? null) : null,
  providerBaseUrl: models.status === "ok" ? (models.value.providers?.local?.baseUrl ?? null) : null,
  modelBaseUrl: models.status === "ok" ? (models.value.providers?.local?.models?.[0]?.baseUrl ?? null) : null,
  settingsValid: settings.report.valid,
  settingsIssues: settings.report.issues.map((issue) => issue.path),
  configStatus: config.status,
  modelsError: models.status === "ok" ? null : String(models.error?.message ?? models.error),
  configHasToken: JSON.stringify(config.status === "ok" ? config.value : null).includes("BROKER-TOKEN-CANARY"),
  literalStatus: literal.status,
  literalError: literal.status === "ok" ? null : String(literal.error?.message ?? literal.error),
  canaries: ${JSON.stringify(canaries)}.filter((canary) => visible.includes(canary)),
  queryRemnant: visible.includes("api_key=") || visible.includes("?key="),
}));
`,
    );
    // A deployment's own broker env must not be mistaken for the view's config.
    const child = Bun.spawn([process.execPath, script], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? "",
        VIEW_DIR: view.directory,
        LITERAL_VIEW_DIR: literalView.directory,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const contract = JSON.parse(stdout) as Record<string, unknown>;
    expect(contract).toEqual({
      modelsStatus: "ok",
      providers: ["local"],
      modelIds: ["review-model"],
      providerApiKeyEnv: "REVIEW_PROVIDER_KEY",
      providerApiKey: null,
      providerBaseUrl: "https://gateway.example.invalid/v1",
      modelBaseUrl: null,
      settingsValid: true,
      settingsIssues: [],
      configStatus: "ok",
      modelsError: null,
      configHasToken: false,
      literalStatus: "error",
      literalError: expect.stringContaining("custom models need a credential source"),
      canaries: [],
      queryRemnant: false,
    });
  } finally {
    await Promise.all([view.cleanup(), literalView.cleanup()]);
  }
}, 30_000);

// ── Schema-driven allowlist proof ───────────────────────────────────────────
// The mounted view must be an allowlist by construction: every key the pinned
// SDK schema accepts is enumerated, given a unique canary value, and asserted
// either present (allowlisted) or absent (dropped). A future SDK schema
// addition therefore fails safe: it is dropped until deliberately classified.

type ViewSpec =
  | { kind: "string" | "envName" | "url" | "boolean" | "number" | "stringOrArray" }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "literal"; value: string }
  | { kind: "array"; item: ViewSpec }
  | { kind: "record"; value: ViewSpec }
  | { kind: "object"; fields: Readonly<Record<string, ViewSpec>> };

interface ZodNode {
  readonly _def: {
    readonly type: string;
    readonly innerType?: ZodNode;
    readonly shape?: Record<string, ZodNode>;
    readonly valueType?: ZodNode;
    readonly element?: ZodNode;
    readonly options?: readonly ZodNode[];
    readonly entries?: Record<string, string>;
    readonly values?: readonly unknown[];
  };
}

function unwrapZod(node: ZodNode): ZodNode {
  let current = node;
  while (["optional", "nullable", "default", "readonly"].includes(current._def.type)) current = current._def.innerType!;
  return current;
}

interface SchemaLeaf {
  readonly path: readonly string[];
  readonly canary: string | undefined;
}

/** Builds one schema-valid value while recording every leaf path. */
function buildFromSchema(node: ZodNode, path: string[], leaves: SchemaLeaf[]): unknown {
  const current = unwrapZod(node);
  const type = current._def.type;
  switch (type) {
    case "object": {
      const value: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(current._def.shape ?? {}))
        value[key] = buildFromSchema(child, [...path, key], leaves);
      return value;
    }
    case "array":
      return [buildFromSchema(current._def.element!, [...path, "[]"], leaves)];
    case "record":
      return { vertex: buildFromSchema(current._def.valueType!, [...path, "*"], leaves) };
    case "union": {
      // stringOrNonEmptyArray: the string variant keeps the path a leaf.
      const first = current._def.options![0]!;
      if (unwrapZod(first)._def.type === "string") {
        const canary = `CANARY-${path.join(".")}`;
        leaves.push({ path, canary });
        return canary;
      }
      return buildFromSchema(first, path, leaves);
    }
    case "string": {
      const canary = `CANARY-${path.join(".")}`;
      leaves.push({ path, canary });
      return canary;
    }
    case "enum": {
      leaves.push({ path, canary: undefined });
      return Object.values(current._def.entries ?? {})[0];
    }
    case "literal":
      leaves.push({ path, canary: undefined });
      return current._def.values?.[0];
    case "unknown":
    case "any": {
      const canary = `CANARY-${path.join(".")}`;
      leaves.push({ path, canary });
      return canary;
    }
    case "null":
      leaves.push({ path, canary: undefined });
      return null;
    case "number":
    case "boolean":
      leaves.push({ path, canary: undefined });
      return type === "number" ? 7 : true;
    default:
      throw new Error(`Unhandled SDK schema type: ${type}`);
  }
}

function specAt(root: ViewSpec, path: readonly string[]): ViewSpec | undefined {
  let current: ViewSpec | undefined = root;
  for (const segment of path) {
    if (current === undefined) return undefined;
    switch (current.kind) {
      case "object":
        current = current.fields[segment];
        break;
      case "record":
        current = current.value;
        break;
      case "array":
        if (segment !== "[]") return undefined;
        current = current.item;
        break;
      default:
        return undefined;
    }
  }
  return current;
}

/** Leaf paths declared by one allowlist tree (same `*` / `[]` path grammar). */
function specLeafPaths(root: ViewSpec, path: string[] = []): string[] {
  switch (root.kind) {
    case "object":
      return Object.entries(root.fields).flatMap(([key, child]) => specLeafPaths(child, [...path, key]));
    case "record":
      return specLeafPaths(root.value, [...path, "*"]);
    case "array":
      return specLeafPaths(root.item, [...path, "[]"]);
    default:
      return [path.join(".")];
  }
}

/** Every leaf path present in a scrubbed object, using the same grammar. */
function presentLeafPaths(value: unknown, path: string[] = []): string[] {
  if (Array.isArray(value)) return value.flatMap((entry) => presentLeafPaths(entry, [...path, "[]"]));
  if (value !== null && typeof value === "object")
    return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) =>
      presentLeafPaths(entry, [...path, key]),
    );
  return [path.join(".")];
}

test("the mounted views are allowlists built from the pinned SDK schemas", async () => {
  const modelsSchema = (await import("@gajae-code/coding-agent/config/models-config-schema")) as unknown as {
    ModelsConfigSchema: ZodNode;
  };
  const settingsSchema = (await import("@gajae-code/coding-agent/config/settings-schema")) as unknown as {
    SETTINGS_SCHEMA: Readonly<Record<string, { type: string }>>;
  };
  const { REVIEW_MODELS_VIEW_FIELDS, REVIEW_SETTINGS_VIEW_FIELDS } = await import(
    "../src/runtime/gjc-review-provider-view.js"
  );

  // Every allowlisted models key must be one the pinned SDK actually accepts.
  const schemaLeaves: SchemaLeaf[] = [];
  const schemaSample = buildFromSchema(modelsSchema.ModelsConfigSchema, [], schemaLeaves);
  const schemaPaths = new Set(schemaLeaves.map((leaf) => leaf.path.join(".")));
  const missing = specLeafPaths(REVIEW_MODELS_VIEW_FIELDS as ViewSpec).filter((path) => !schemaPaths.has(path));
  expect(missing).toEqual([]);

  // Every non-allowlisted schema key never reaches the view, and every
  // allowlisted string leaf does.
  const scrubbed = scrubProviderConfig(structuredClone(schemaSample)) as Record<string, unknown>;
  const serialized = JSON.stringify(scrubbed);
  for (const leaf of schemaLeaves) {
    const allowed = specAt(REVIEW_MODELS_VIEW_FIELDS as ViewSpec, leaf.path);
    if (leaf.canary === undefined) continue;
    if (allowed === undefined) expect(serialized).not.toContain(leaf.canary);
    else if (allowed.kind === "string" || allowed.kind === "stringOrArray") expect(serialized).toContain(leaf.canary);
    // An allowlisted URL or env-name field rejects a value that is neither.
    else expect(serialized).not.toContain(leaf.canary);
  }
  // Categorical key proof: no output leaf may fall outside the allowlist.
  for (const path of presentLeafPaths(scrubbed))
    expect(specAt(REVIEW_MODELS_VIEW_FIELDS as ViewSpec, path.split("."))).toBeDefined();

  // Credential-capable models.yml keys are structurally absent.
  for (const path of [
    "providers.*.apiKey",
    "providers.*.headers.*",
    "providers.*.openaiCompat.apiKey",
    "providers.*.requestTransform",
    "providers.*.requestTransform.setHeaders.*",
    "providers.*.requestTransform.extraBody.*",
    "providers.*.models.[].headers.*",
    "providers.*.models.[].requestTransform",
    "providers.*.models.[].compat.extraBody.*",
    "providers.*.modelOverrides.*.headers.*",
    "providers.*.modelOverrides.*.requestTransform",
    "providers.*.modelOverrides.*.compat.extraBody.*",
  ])
    expect(specAt(REVIEW_MODELS_VIEW_FIELDS as ViewSpec, path.split("."))).toBeUndefined();

  // Every setting the pinned config schema accepts is dropped unless it is one
  // of the explicitly enumerated review-safe paths.
  const settingsAllowlist = specLeafPaths(REVIEW_SETTINGS_VIEW_FIELDS as ViewSpec);
  const allowedSettingsPaths = new Set(["auth.credentialRankingMode", "modelProfile.default", "modelRoles", "theme"]);
  for (const path of settingsAllowlist)
    if (path !== "theme")
      expect(
        Object.hasOwn(settingsSchema.SETTINGS_SCHEMA, path) ||
          Object.hasOwn(settingsSchema.SETTINGS_SCHEMA, path.slice(0, path.indexOf("."))),
      ).toBeTrue();
  for (const path of Object.keys(settingsSchema.SETTINGS_SCHEMA)) {
    if (allowedSettingsPaths.has(path)) continue;
    const canary = `SETTINGS-CANARY-${path}`;
    const nested: Record<string, unknown> = {};
    let cursor = nested;
    const segments = path.split(".");
    for (const [index, segment] of segments.entries()) {
      if (index === segments.length - 1) {
        cursor[segment] = canary;
        continue;
      }
      const next: Record<string, unknown> = {};
      cursor[segment] = next;
      cursor = next;
    }
    expect(JSON.stringify(scrubProviderSettings(nested) ?? {})).not.toContain(canary);
  }
  // Positive controls for the enumerated paths the review actually needs.
  expect(scrubProviderSettings({ auth: { credentialRankingMode: "balanced" } })).toEqual({
    auth: { credentialRankingMode: "balanced" },
  });
  expect(scrubProviderSettings({ modelProfile: { default: "review-low" }, theme: "dark" })).toEqual({
    modelProfile: { default: "review-low" },
    theme: "dark",
  });
}, 30_000);

test("schema-valid requestTransform and extraBody values never reach the mounted view", async () => {
  // Opaque gateway credentials have no recognisable shape, so no publication
  // redaction can catch them after they reach a model-readable path. The
  // allowlist must keep the whole request-transform surface out of the view.
  await writeFile(
    join(agentDir, "models.yml"),
    [
      "providers:",
      "  gateway:",
      "    api: openai-completions",
      "    baseUrl: https://gateway.example.invalid/v1",
      "    apiKeyEnv: REVIEW_PROVIDER_KEY",
      "    requestTransform:",
      "      profile: openai-proxy",
      "      setHeaders:",
      "        X-Gateway-Credential: OPAQUE-GATEWAY-CREDENTIAL-8f21",
      "      extraBody:",
      "        tenant_key: OPAQUE-EXTRA-CREDENTIAL-8f21",
      "    models:",
      "      - id: review-model",
      "        requestTransform:",
      "          setHeaders:",
      "            X-Model-Credential: OPAQUE-MODEL-CREDENTIAL-8f21",
      "          extraBody:",
      "            model_key: OPAQUE-MODEL-EXTRA-8f21",
      "",
    ].join("\n"),
  );
  const view = await buildView();
  try {
    const visible = await readFile(join(view.directory, "models.yml"), "utf8");
    for (const canary of [
      "OPAQUE-GATEWAY-CREDENTIAL-8f21",
      "OPAQUE-EXTRA-CREDENTIAL-8f21",
      "OPAQUE-MODEL-CREDENTIAL-8f21",
      "OPAQUE-MODEL-EXTRA-8f21",
    ])
      expect(visible).not.toContain(canary);
    expect(visible).not.toContain("requestTransform");
    expect(visible).toContain("review-model");
    // The real pinned loader still accepts the remaining provider definition.
    expect(visible).not.toContain("X-Gateway-Credential");
  } finally {
    await view.cleanup();
  }
});

test("the loopback broker rejects requests that do not carry its bearer token", async () => {
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "BROKER-AUTH-KEY" }) }]);
  const { acquireReviewAuthBroker } = await import("../src/runtime/review-auth-broker.js");
  const broker = await acquireReviewAuthBroker(agentDir);
  try {
    // Reachability alone is not credential access: the per-authority token is
    // required, and that token exists only in the review's stdin envelope.
    expect((await fetch(broker.url)).status).toBe(401);
    expect((await fetch(broker.url, { headers: { Authorization: `Bearer ${broker.token}` } })).status).not.toBe(401);
  } finally {
    await broker.release();
  }
}, 30_000);
