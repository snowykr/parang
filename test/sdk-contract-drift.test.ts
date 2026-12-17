import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ModelsConfigSchema,
  ProviderAuthSchema,
  ProviderDiscoverySchema,
} from "@gajae-code/coding-agent/config/models-config-schema";
import { COMPUTE_SDK_VERSION } from "../src/runtime/compute-agent-channel.js";
import { CREDENTIAL_RANKING_MODES } from "../src/runtime/credential-ranking-mode.js";
import { REVIEW_MODELS_VIEW_FIELDS, REVIEW_SETTINGS_VIEW_FIELDS } from "../src/runtime/gjc-review-provider-view.js";

/**
 * The worker refuses to import the pinned SDK module graph, so the review host
 * mirrors a few closed sets the SDK owns: the ranking modes it accepts and the
 * values its `models.yml`/`config.yml` schema allows. Every mirrored set is
 * asserted here against the installed SDK itself, in both directions. A pinned
 * SDK that adds or renames a value fails this file instead of silently
 * rejecting a valid review (the round-7 ranking-mode defect) or silently
 * dropping a field from the mounted view.
 */

test("the advertised worker SDK matches the four exact installed package pins", async () => {
  const manifest = await Bun.file(join(import.meta.dir, "../package.json")).json();
  for (const name of ["agent-core", "ai", "coding-agent", "utils"]) {
    const pkg = `@gajae-code/${name}`;
    const installed = await Bun.file(join(import.meta.dir, "../node_modules", pkg, "package.json")).json();
    expect(manifest.dependencies[pkg]).toBe("0.23.0");
    expect(installed.version).toBe(manifest.dependencies[pkg]);
    expect(COMPUTE_SDK_VERSION).toBe(installed.version);
  }
});

const AI_ROOT = dirname(Bun.resolveSync("@gajae-code/ai/package.json", import.meta.dir));
const CODING_AGENT_ROOT = dirname(Bun.resolveSync("@gajae-code/coding-agent/package.json", import.meta.dir));

async function readSdkFile(root: string, ...parts: string[]): Promise<string> {
  return Bun.file(join(root, ...parts)).text();
}

/** Literal members of a single-line `export type Name = "a" | "b";` union. */
function declaredUnion(source: string, name: string): string[] {
  const match = new RegExp(`export type ${name} =([^;]+);`).exec(source);
  if (!match) throw new Error(`The pinned SDK no longer declares type ${name}`);
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((literal) => literal[1]!);
}

const SCHEMA_ENUM = /z\s*\.enum\(\s*\[([^\]]*)\]/g;

/** Members of the first `z.enum([...])` that follows the first match of `anchor`. */
function schemaEnum(source: string, anchor: string): string[] {
  const start = source.indexOf(anchor);
  if (start === -1) throw new Error(`The pinned SDK schema no longer contains ${anchor}`);
  const tail = source.slice(start + anchor.length);
  const match = new RegExp(SCHEMA_ENUM.source).exec(tail);
  if (!match) throw new Error(`No z.enum follows ${anchor} in the pinned SDK schema`);
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((literal) => literal[1]!);
}

/** Every `z.enum([...])` block that contains `marker` as one of its members. */
function schemaEnumsContaining(source: string, marker: string): string[][] {
  const blocks: string[][] = [];
  for (const match of source.matchAll(SCHEMA_ENUM)) {
    if (!match[0].includes(marker)) continue;
    blocks.push([...match[1]!.matchAll(/"([^"]+)"/g)].map((literal) => literal[1]!));
  }
  if (blocks.length === 0) throw new Error(`No z.enum member ${marker} in the pinned SDK schema`);
  return blocks;
}

function sameSet(label: string, ours: readonly string[], sdk: readonly string[]): void {
  const missing = sdk.filter((value) => !ours.includes(value));
  const extra = ours.filter((value) => !sdk.includes(value));
  if (missing.length === 0 && extra.length === 0) return;
  throw new Error(
    `${label} diverged from the pinned SDK: missing [${missing.join(", ")}], unexpected [${extra.join(", ")}]. ` +
      "Update the mirrored list from the SDK's own declaration/schema.",
  );
}

interface ViewNode {
  readonly kind: string;
  readonly values?: readonly string[];
  readonly fields?: Readonly<Record<string, ViewNode>>;
  readonly value?: ViewNode;
  readonly item?: ViewNode;
}

/** Walks one allowlist path, unwrapping record/array containers on the way. */
function unwrapViewNode(root: unknown, path: readonly string[]): ViewNode {
  const unwrap = (node: ViewNode): ViewNode => {
    let current = node;
    while (current.kind === "record" || current.kind === "array") current = (current.value ?? current.item)!;
    return current;
  };
  let node = unwrap(root as ViewNode);
  for (const key of path) {
    const fields = node.fields;
    if (node.kind !== "object" || fields === undefined || fields[key] === undefined)
      throw new Error(`The mounted view has no allowlist field ${path.join(".")}`);
    node = unwrap(fields[key]!);
  }
  return node;
}

/** Reads the closed set the mounted view accepts at one allowlist path. */
function viewEnum(root: unknown, path: readonly string[]): readonly string[] {
  const node = unwrapViewNode(root, path);
  if (node.kind !== "enum" || node.values === undefined)
    throw new Error(`The mounted view field ${path.join(".")} is no longer a closed set`);
  return node.values;
}

describe("credential ranking mode", () => {
  test("the host accepts exactly the modes the pinned SDK declares", async () => {
    for (const [label, root, file] of [
      ["runtime source", AI_ROOT, ["src", "auth-storage.ts"]],
      ["published declaration", AI_ROOT, ["dist", "types", "auth-storage.d.ts"]],
    ] as const) {
      const declared = declaredUnion(await readSdkFile(root, ...file), "CredentialRankingMode");
      sameSet(`Ranking modes (${label})`, CREDENTIAL_RANKING_MODES, declared);
    }
  });

  test("the SDK parser accepts every declared mode and rejects an undeclared one", async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-sdk-drift-"));
    const agentDir = join(root, "provider");
    const saved = {
      agentDir: process.env.GJC_CODING_AGENT_DIR,
      ranking: process.env.GJC_CREDENTIAL_RANKING_MODE,
      url: process.env.GJC_AUTH_BROKER_URL,
      token: process.env.GJC_AUTH_BROKER_TOKEN,
    };
    await mkdir(agentDir, { mode: 0o700 });
    // Control the trusted environment before the SDK env module loads it, so an
    // ambient broker or ranking mode cannot make this assertion vacuous.
    process.env.GJC_CODING_AGENT_DIR = root;
    delete process.env.GJC_CREDENTIAL_RANKING_MODE;
    delete process.env.GJC_AUTH_BROKER_URL;
    delete process.env.GJC_AUTH_BROKER_TOKEN;
    try {
      const { resolveStartupAuthConfig } = await import("@gajae-code/coding-agent/session/startup-auth-config");
      for (const mode of CREDENTIAL_RANKING_MODES) {
        await writeFile(join(agentDir, "config.yml"), `auth:\n  credentialRankingMode: ${mode}\n`);
        expect((await resolveStartupAuthConfig(agentDir)).credentialRankingMode).toBe(mode);
      }
      await writeFile(join(agentDir, "config.yml"), "auth:\n  credentialRankingMode: quality\n");
      await expect(resolveStartupAuthConfig(agentDir)).rejects.toThrow(/invalid-ranking-mode/);
    } finally {
      for (const [name, value] of [
        ["GJC_CODING_AGENT_DIR", saved.agentDir],
        ["GJC_CREDENTIAL_RANKING_MODE", saved.ranking],
        ["GJC_AUTH_BROKER_URL", saved.url],
        ["GJC_AUTH_BROKER_TOKEN", saved.token],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

/** zod node definition for the pinned schema, independent of package internals. */
function zodDef(node: unknown): Record<string, any> | undefined {
  return (node as any)?._zod?.def ?? (node as any)?._def;
}

/** Strips optional/record/array wrappers so a path step can name an object key. */
function unwrapZod(node: unknown): unknown {
  let current = node;
  for (;;) {
    const def = zodDef(current);
    if (def === undefined) return current;
    if (["optional", "nullable", "default", "prefault", "catch", "readonly", "nonoptional"].includes(def.type)) {
      current = def.innerType;
      continue;
    }
    if (def.type === "record") {
      current = def.valueType;
      continue;
    }
    if (def.type === "array") {
      current = def.element;
      continue;
    }
    return current;
  }
}

/** Object keys the pinned SDK schema declares at one path; `*` enters a record/array element. */
function schemaKeys(path: readonly string[]): string[] {
  let node: unknown = ModelsConfigSchema;
  for (const step of path) {
    node = unwrapZod(node);
    if (step === "*") continue;
    const def = zodDef(node);
    if (def?.type !== "object") throw new Error(`The pinned SDK schema path ${path.join(".")} is not an object`);
    node = def.shape[step];
  }
  node = unwrapZod(node);
  const def = zodDef(node);
  if (def?.type !== "object") throw new Error(`The pinned SDK schema path ${path.join(".")} has no object shape`);
  return Object.keys(def.shape);
}

describe("models.yml allowlist", () => {
  let schemaSource = "";

  beforeAll(async () => {
    schemaSource = await readSdkFile(CODING_AGENT_ROOT, "src", "config", "models-config-schema.ts");
  });

  afterAll(() => {
    schemaSource = "";
  });

  test("provider auth kinds and discovery types come from the SDK schemas", async () => {
    sameSet(
      "Provider auth kinds",
      viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "auth"]),
      ProviderAuthSchema.options,
    );
    sameSet(
      "Provider discovery types",
      viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "discovery", "type"]),
      ProviderDiscoverySchema.shape.type.options,
    );
  });

  test("every schema enum the view mirrors is still exactly the SDK's set", async () => {
    const contracts: Array<readonly [string, readonly string[], string]> = [
      [
        "Provider cache retention",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "cacheRetention"]),
        "CacheRetentionSchema",
      ],
      [
        "Model cache retention",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "cacheRetention"]),
        "CacheRetentionSchema",
      ],
      ["Provider web search", viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "webSearch"]), "webSearch:"],
      [
        "Model input modalities",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "input"]),
        "input: z.array(",
      ],
      [
        "Model output modalities",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "output"]),
        "output: z.array(",
      ],
      [
        "Thinking control mode",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "thinking", "mode"]),
        "ThinkingControlModeSchema",
      ],
      [
        "maxTokensField",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "maxTokensField"]),
        "maxTokensField:",
      ],
      [
        "thinkingFormat",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "thinkingFormat"]),
        "thinkingFormat:",
      ],
      [
        "reasoningContentField",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "reasoningContentField"]),
        "reasoningContentField:",
      ],
      [
        "toolStrictMode",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "toolStrictMode"]),
        "toolStrictMode:",
      ],
      [
        "promptCacheMode",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "promptCacheMode"]),
        "promptCacheMode:",
      ],
      [
        "toolChoiceSupport",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "toolChoiceSupport"]),
        "toolChoiceSupport:",
      ],
      [
        "discovery apiByModelPrefix",
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "discovery", "apiByModelPrefix"]),
        "apiByModelPrefix:",
      ],
    ];
    for (const [label, ours, anchor] of contracts) sameSet(label, ours, schemaEnum(schemaSource, anchor));
    // Both the provider and the model `api` field list the SDK's known APIs.
    const apiLists = schemaEnumsContaining(schemaSource, '"kiro-codewhisperer-stream"');
    expect(apiLists.length).toBeGreaterThanOrEqual(2);
    for (const list of apiLists)
      sameSet("Provider/model api", viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "api"]), list);
    for (const list of apiLists)
      sameSet("Model api", viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "api"]), list);
  });

  test("every allowlisted models.yml key still exists in the pinned SDK schema", () => {
    const contracts: Array<readonly [readonly string[], readonly string[]]> = [
      [[], []],
      [["providers"], ["providers", "*"]],
      [
        ["providers", "models"],
        ["providers", "*", "models", "*"],
      ],
      [
        ["providers", "modelOverrides"],
        ["providers", "*", "modelOverrides", "*"],
      ],
      [
        ["providers", "compat"],
        ["providers", "*", "compat"],
      ],
      [
        ["providers", "models", "compat"],
        ["providers", "*", "models", "*", "compat"],
      ],
      [
        ["providers", "models", "thinking"],
        ["providers", "*", "models", "*", "thinking"],
      ],
      [
        ["providers", "discovery"],
        ["providers", "*", "discovery"],
      ],
      [
        ["providers", "models", "cost"],
        ["providers", "*", "models", "*", "cost"],
      ],
      [["modelBindings"], ["modelBindings"]],
      [["profiles"], ["profiles", "*"]],
      [["equivalence"], ["equivalence"]],
    ];
    for (const [viewPath, schemaPath] of contracts) {
      const mounted = Object.keys(unwrapViewNode(REVIEW_MODELS_VIEW_FIELDS, viewPath).fields ?? {});
      const declared = schemaKeys(schemaPath);
      const unknown = mounted.filter((key) => !declared.includes(key));
      // A renamed or removed SDK key must fail here: the view would silently
      // drop a field the review needs instead of mounting it.
      expect({ path: viewPath.join(".") || "<root>", unknown }).toEqual({
        path: viewPath.join(".") || "<root>",
        unknown: [],
      });
    }
  });

  test("the settings view mounts the same ranking modes the host accepts", () => {
    sameSet(
      "Mounted ranking modes",
      viewEnum(REVIEW_SETTINGS_VIEW_FIELDS, ["auth", "credentialRankingMode"]),
      CREDENTIAL_RANKING_MODES,
    );
  });

  test("thinking levels match the SDK effort schema", async () => {
    const { GJC_MODEL_EFFORT_IDS } = await import("@gajae-code/coding-agent/config/models-config-schema");
    const efforts = [...GJC_MODEL_EFFORT_IDS];
    for (const field of ["minLevel", "maxLevel", "defaultLevel", "levels"])
      sameSet(
        `Thinking ${field}`,
        viewEnum(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "thinking", field]),
        efforts,
      );
    // compat.reasoningEffortMap is keyed by the same levels.
    const map = unwrapViewNode(REVIEW_MODELS_VIEW_FIELDS, ["providers", "models", "compat", "reasoningEffortMap"]);
    sameSet("compat.reasoningEffortMap keys", Object.keys(map.fields ?? {}), efforts);
  });
});

describe("credential environment names", () => {
  test("the broker forwards exactly the names the pinned SDK reads", async () => {
    const source = await readSdkFile(CODING_AGENT_ROOT, "src", "session", "startup-auth-config.ts");
    for (const name of ["GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN", "GJC_CREDENTIAL_RANKING_MODE"])
      expect(source).toContain(`$credentialEnv("${name}")`);
  });
});
