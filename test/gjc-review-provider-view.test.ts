import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGjcReviewProviderView,
  type ReviewCredentialSnapshot,
  scrubProviderConfig,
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

function createCredentialDatabase(rows: readonly { id: number; data: string }[]): void {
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
      "INSERT INTO auth_credentials (id, provider, credential_type, data, identity_key, revision) VALUES (?, 'openai', 'api_key', ?, NULL, ?)",
    );
    for (const row of rows) insert.run(row.id, row.data, row.id);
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
    ["models:", "  local:", "    api_key: MODELS-API-KEY-CANARY", "    id: review-model", ""].join("\n"),
  );
  await writeFile(join(agentDir, ".env"), "OPENAI_API_KEY=ENV-CANARY\n");
  await writeFile(join(agentDir, "opaque-fixture"), "OPAQUE-CANARY");
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "DB-API-KEY-CANARY" }) }]);

  const view = await buildGjcReviewProviderView(agentDir);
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

    // Credentials travel only in the host envelope, never as a mounted path.
    const snapshot = JSON.parse(view.credentials) as ReviewCredentialSnapshot;
    expect(snapshot.rows).toEqual([
      expect.objectContaining({ id: 7, provider: "openai", data: JSON.stringify({ key: "DB-API-KEY-CANARY" }) }),
    ]);
    expect(view.credentials).toContain("DB-API-KEY-CANARY");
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
  const view = await buildGjcReviewProviderView(agentDir);
  try {
    const snapshot = JSON.parse(view.credentials) as ReviewCredentialSnapshot;
    expect(snapshot.broker).toEqual({ url: "https://broker.example.invalid", token: "BROKER-TOKEN-CANARY" });
    expect(snapshot.rows).toEqual([]);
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
  const sandbox = await buildGjcReviewSandbox({ cwd, agentDir });
  try {
    const surface = [...sandbox.args, ...Object.entries(sandbox.environment).flat()].join("\n");
    expect(surface).not.toContain("ENVELOPE-ONLY-CANARY");
    expect(surface).not.toContain(agentDir);
    expect(sandbox.provider.credentials).toContain("ENVELOPE-ONLY-CANARY");
  } finally {
    await sandbox.provider.cleanup();
  }
});

test("credential patches apply only to rows captured at review start", async () => {
  createCredentialDatabase([
    { id: 7, data: JSON.stringify({ key: "ORIGINAL-7" }) },
    { id: 8, data: JSON.stringify({ key: "ORIGINAL-8" }) },
  ]);
  const view = await buildGjcReviewProviderView(agentDir);
  const patch = join(root, "credential.patch.json");
  try {
    await writeFile(
      patch,
      JSON.stringify({
        version: 1,
        rows: [
          {
            id: 7,
            originalData: JSON.stringify({ key: "ORIGINAL-7" }),
            data: JSON.stringify({ key: "REFRESHED-7" }),
            credentialType: "api_key",
            disabledCause: null,
            identityKey: null,
          },
          {
            id: 8,
            originalData: JSON.stringify({ key: "STALE-ORIGINAL" }),
            data: JSON.stringify({ key: "ATTACKER-DATA" }),
            credentialType: "api_key",
            disabledCause: null,
            identityKey: null,
          },
          {
            id: 9,
            originalData: JSON.stringify({ key: "ORIGINAL-9" }),
            data: JSON.stringify({ key: "INSERTED-9" }),
            credentialType: "api_key",
            disabledCause: null,
            identityKey: null,
          },
        ],
      }),
    );
    await view.applyCredentialPatch(patch);
    const database = new Database(join(agentDir, "agent.db"), { readonly: true });
    try {
      expect(
        database.query<{ id: number; data: string }, []>("SELECT id, data FROM auth_credentials ORDER BY id").all(),
      ).toEqual([
        { id: 7, data: JSON.stringify({ key: "REFRESHED-7" }) },
        { id: 8, data: JSON.stringify({ key: "ORIGINAL-8" }) },
      ]);
    } finally {
      database.close();
    }
    await writeFile(patch, JSON.stringify({ version: 1, rows: [{ id: 7 }] }));
    await expect(view.applyCredentialPatch(patch)).rejects.toThrow("credential patch is invalid");
    await view.applyCredentialPatch(join(root, "missing.patch.json"));
  } finally {
    await view.cleanup();
    await rm(patch, { force: true });
  }
});

test("config scrubbing drops every credential-bearing key and preserves ordinary values", () => {
  expect(
    scrubProviderConfig({
      auth: { credentialRankingMode: "balanced", broker: { url: "https://broker", token: "secret" } },
      modelRoles: { default: "openai/gpt-5" },
      maxTokens: 8_192,
      nested: [{ apiKey: "secret" }, { note: "kept" }],
      baseUrl: "https://user:pass@provider.example/v1",
    }),
  ).toEqual({
    auth: { credentialRankingMode: "balanced", broker: { url: "https://broker" } },
    modelRoles: { default: "openai/gpt-5" },
    maxTokens: 8_192,
    nested: [{ note: "kept" }],
    baseUrl: "https://[redacted]@provider.example/v1",
  });
});

test("symlinked provider entries are rejected instead of followed", async () => {
  const target = join(root, "target");
  await mkdir(target);
  await writeFile(join(target, "config.yml"), "modelProfile:\n  default: review-low\n");
  await symlink(join(target, "config.yml"), join(agentDir, "config.yml"));
  await expect(buildGjcReviewProviderView(agentDir)).rejects.toThrow("provider content entry");
  expect(await readFile(join(target, "config.yml"), "utf8")).toContain("review-low");
});

test("the review process builds credentials in memory and hands refreshed rows back", async () => {
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "IN-MEMORY-CANARY" }) }]);
  const view = await buildGjcReviewProviderView(agentDir);
  const patch = join(root, "refresh.patch.json");
  try {
    const { createReviewCredentialState, splitReviewStdin, writeReviewCredentialPatch } = await import(
      "../src/runtime/gjc-review-process.js"
    );
    const parsed = splitReviewStdin(`PARANG-REVIEW-CREDENTIALS 1\n${view.credentials}\nreview prompt`);
    expect(parsed.prompt).toBe("review prompt");
    expect(parsed.credentials).toBe(view.credentials);
    const state = await createReviewCredentialState(parsed.credentials!);
    expect(await state.authStorage.get("openai")).toEqual({ type: "api_key", key: "IN-MEMORY-CANARY" });
    state
      .database!.query("UPDATE auth_credentials SET data = ? WHERE id = 7")
      .run(JSON.stringify({ key: "REFRESHED-IN-MEMORY" }));
    await writeReviewCredentialPatch(patch, state);
    await view.applyCredentialPatch(patch);
    const database = new Database(join(agentDir, "agent.db"), { readonly: true });
    try {
      expect(
        database.query<{ data: string }, [number]>("SELECT data FROM auth_credentials WHERE id = ?").get(7),
      ).toEqual({ data: JSON.stringify({ key: "REFRESHED-IN-MEMORY" }) });
    } finally {
      database.close();
    }
  } finally {
    await view.cleanup();
    await rm(patch, { force: true });
  }
});

test("models.yml !command credential values fail closed instead of resolving literally", async () => {
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "!printf LITERAL-CANARY" }) }]);
  const view = await buildGjcReviewProviderView(agentDir);
  try {
    const { createReviewCredentialState } = await import("../src/runtime/gjc-review-process.js");
    const state = await createReviewCredentialState(view.credentials);
    await expect(state.authStorage.peekApiKey("openai")).rejects.toThrow(
      "Review sessions do not execute !command credential config values",
    );
  } finally {
    await view.cleanup();
  }
});

test("credential patch updates wait out a concurrent writer instead of failing as locked", async () => {
  createCredentialDatabase([{ id: 7, data: JSON.stringify({ key: "ORIGINAL-7" }) }]);
  const view = await buildGjcReviewProviderView(agentDir);
  const patch = join(root, "credential.patch.json");
  const holder = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
const database = new Database(${JSON.stringify(join(agentDir, "agent.db"))});
database.exec("BEGIN IMMEDIATE");
database.exec("UPDATE auth_credentials SET revision = revision WHERE id = 7");
require("node:fs").writeFileSync(${JSON.stringify(join(root, "writer-holding"))}, "holding");
await Bun.sleep(400);
database.exec("COMMIT");
database.close();`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const deadline = Date.now() + 10_000;
    while (!(await Bun.file(join(root, "writer-holding")).exists()) && Date.now() < deadline) await Bun.sleep(10);
    expect(await Bun.file(join(root, "writer-holding")).exists()).toBeTrue();
    await writeFile(
      patch,
      JSON.stringify({
        version: 1,
        rows: [
          {
            id: 7,
            originalData: JSON.stringify({ key: "ORIGINAL-7" }),
            data: JSON.stringify({ key: "REFRESHED-7" }),
            credentialType: "api_key",
            disabledCause: null,
            identityKey: null,
          },
        ],
      }),
    );
    expect(await view.applyCredentialPatch(patch)).toBe(1);
    expect(await holder.exited).toBe(0);
    const database = new Database(join(agentDir, "agent.db"), { readonly: true });
    try {
      expect(
        database
          .query<{ data: string; revision: number }, [number]>(
            "SELECT data, revision FROM auth_credentials WHERE id = ?",
          )
          .get(7),
      ).toEqual({ data: JSON.stringify({ key: "REFRESHED-7" }), revision: 8 });
    } finally {
      database.close();
    }
  } finally {
    holder.kill();
    await view.cleanup();
    await rm(patch, { force: true });
  }
}, 20_000);
