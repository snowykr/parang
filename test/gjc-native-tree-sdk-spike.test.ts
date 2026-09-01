import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Api, type Model, registerCustomApi, unregisterCustomApis } from "@gajae-code/ai/core";
import { createMockModel, registerMockApi } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import { kNoAuth, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { type AgentRef, AgentRegistry, type RegisterInput } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "@gajae-code/coding-agent/task";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import { buildGjcReviewTreeSandboxArgv, runGjcReviewTreeSandbox } from "../src/providers/gjc-review-tree-sandbox.js";
import { createReviewFactSnapshotV1, encodeReviewFactSnapshotV1 } from "../src/runtime/gjc-lane-broker.js";
import {
  buildGjcProductionTreeWorkerBundle,
  type GjcHostModelTransport,
  reclaimGjcProductionTreeWorkerBundles,
  resolveGjcProductionBunPath,
  runGjcProductionTree,
  sanitizeHostModelEvent,
} from "../src/runtime/gjc-production-tree-launcher.js";
import {
  GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2,
  type LaneSemanticResultV1,
} from "../src/runtime/gjc-review-tree-worker.js";
import { reviewTreeContinuationPublicationBodyV2 } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey, publicationMarkerV2 } from "../src/storage/repository-types.js";

const LANES = ["A1", "A2", "A3", "A4", "A5"] as const;
type Lane = (typeof LANES)[number];
const MASTER_ID = "0-Main";
const BROKER_API = "phase0-host-broker";
const BROKER_PROVIDER = "phase0-host-broker";
const BROKER_MODEL_ID = "sandbox-broker-v1";
const BROKER_SOURCE = "phase0-native-tree-spike";

function engine(stores: Repositories): string {
  return stores.insertOrGetReviewEngineBindingComponentsV1({
    lanePromptDigest: sha256Hex("lane"),
    masterSystemPromptDigest: sha256Hex("master-system"),
    masterTaskPromptDigest: sha256Hex("master-task"),
    masterAdjudicationPromptDigest: sha256Hex("master-adjudication"),
    workerToolSchemaDigest: sha256Hex("tools"),
    brokerFrameSchemaDigest: sha256Hex("broker"),
    hostPolicyBundleDigest: sha256Hex("policy"),
  });
}

const outputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    lane: { type: "string", enum: [...LANES] },
    status: { type: "string", const: "COMPLETE" },
    attempt: { type: "integer", minimum: 1 },
    findings: { type: "array", items: { type: "string" } },
    limitations: { type: "array", items: { type: "string" } },
    coverageProof: { type: "string", minLength: 1 },
  },
  required: ["lane", "status", "attempt", "findings", "limitations", "coverageProof"],
} as const;

type ProbeStatus = "passed" | "blocked" | "denied";
type Probe = {
  id: string;
  status: ProbeStatus;
  observed: unknown;
  expected: unknown;
  blocker?: string;
};

type EvidenceBundle = {
  schemaVersion: 1;
  sdkPin: "@gajae-code/coding-agent@0.14.0";
  probes: Probe[];
  lifecycle: unknown[];
  masterSessionId?: string;
  masterSessionFile?: string;
  childIds: string[];
  recovery: Record<string, unknown>;
  catalogs: Record<string, unknown>;
  sandbox: Record<string, unknown>;
  cleanup?: Record<string, unknown>;
};

/** Public-SDK-only registry scope for one master and its native lanes. */
class MasterLaneAgentRegistry extends AgentRegistry {
  readonly #masterId: string;
  readonly #wrappedChildren = new WeakSet<object>();

  constructor(masterId = MASTER_ID) {
    super();
    this.#masterId = masterId;
  }

  override register(input: RegisterInput): AgentRef {
    if (input.kind === "sub") return super.register({ ...input, parentId: this.#masterId });
    const { parentId: _parentId, ...rootInput } = input;
    return super.register(rootInput);
  }

  override attachSession(
    id: string,
    session: Parameters<AgentRegistry["attachSession"]>[1],
    sessionFile?: string | null,
  ): void {
    if (id !== this.#masterId && !this.#wrappedChildren.has(session)) {
      const originalRespond = session.respondAsBackground.bind(session);
      session.respondAsBackground = async (args) => {
        if (args.from !== this.#masterId) throw new Error("lane-to-lane IRC is outside the registry scope");
        return originalRespond(args);
      };
      this.#wrappedChildren.add(session);
    }
    super.attachSession(id, session, sessionFile);
  }

  override listVisibleTo(id: string): AgentRef[] {
    const visible = super.listVisibleTo(id);
    return id === this.#masterId ? visible : visible.filter((ref) => ref.id === this.#masterId);
  }
}

class Phase0ModelRegistry extends ModelRegistry {
  readonly #brokerModel: Model<Api>;

  constructor(authStorage: AuthStorage, brokerModel: Model<Api>) {
    super(authStorage);
    this.#brokerModel = brokerModel;
  }

  override getAll(): Model<Api>[] {
    return [this.#brokerModel];
  }

  override getAvailable(): Model<Api>[] {
    return [this.#brokerModel];
  }

  override getAvailableForProfileActivation(): Model<Api>[] {
    return [this.#brokerModel];
  }

  override find(provider: string, modelId: string): Model<Api> | undefined {
    return provider === BROKER_PROVIDER && modelId === BROKER_MODEL_ID ? this.#brokerModel : undefined;
  }

  override async getApiKey(model: Model<Api>): Promise<string | undefined> {
    return model.provider === BROKER_PROVIDER && model.id === BROKER_MODEL_ID ? kNoAuth : super.getApiKey(model);
  }

  override async getApiKeyForProvider(provider: string): Promise<string | undefined> {
    return provider === BROKER_PROVIDER ? kNoAuth : super.getApiKeyForProvider(provider);
  }

  override hasConfiguredAuth(model: Model<Api>): boolean {
    return model.provider === BROKER_PROVIDER && model.id === BROKER_MODEL_ID;
  }

  override isCredentiallessProvider(provider: string): boolean {
    return provider === BROKER_PROVIDER || super.isCredentiallessProvider(provider);
  }
}

class Phase0SdkBlockedError extends Error {
  readonly code = "phase0_sdk_blocked" as const;
  constructor(readonly bundle: EvidenceBundle) {
    const blockers = bundle.probes.filter((probe) => probe.status === "blocked");
    super(
      `Phase 0 SDK spike blocked: ${blockers.map((probe) => `${probe.id} (${probe.blocker ?? "unspecified"})`).join("; ")}\n${JSON.stringify(blockers, null, 2)}`,
    );
    this.name = "Phase0SdkBlockedError";
  }
}

function textFromMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        return String((part as { text?: unknown }).text ?? "");
      }
      return "";
    })
    .join("\n");
}

function probe(
  bundle: EvidenceBundle,
  id: string,
  status: ProbeStatus,
  observed: unknown,
  expected: unknown,
  blocker?: string,
): void {
  bundle.probes.push({ id, status, observed, expected, ...(blocker ? { blocker } : {}) });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(20);
  return predicate();
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function structuredProgressYield(progressValue: unknown): Record<string, unknown> | undefined {
  if (!progressValue || typeof progressValue !== "object" || Array.isArray(progressValue)) return undefined;
  const progress = progressValue as { extractedToolData?: unknown };
  if (
    !progress.extractedToolData ||
    typeof progress.extractedToolData !== "object" ||
    Array.isArray(progress.extractedToolData)
  )
    return undefined;
  const yields = (progress.extractedToolData as { yield?: unknown }).yield;
  if (!Array.isArray(yields) || yields.length !== 1) return undefined;
  const item = yields[0];
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  const result = item as { data?: unknown; status?: unknown; error?: unknown };
  if (
    Object.keys(result).sort().join(",") !== "data,error,status" ||
    result.status !== "success" ||
    result.error !== undefined ||
    !result.data ||
    typeof result.data !== "object" ||
    Array.isArray(result.data)
  )
    return undefined;
  return result.data as Record<string, unknown>;
}

function isClosedTypedOutput(value: Record<string, unknown> | undefined, lane: Lane): boolean {
  if (!value) return false;
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "attempt,coverageProof,findings,lane,limitations,status") return false;
  return (
    value.lane === lane &&
    value.status === "COMPLETE" &&
    Number.isSafeInteger(value.attempt) &&
    (value.attempt as number) >= 1 &&
    Array.isArray(value.findings) &&
    value.findings.every((item) => typeof item === "string") &&
    Array.isArray(value.limitations) &&
    value.limitations.every((item) => typeof item === "string") &&
    typeof value.coverageProof === "string" &&
    value.coverageProof.length > 0
  );
}

async function createTreeFixture() {
  registerMockApi();
  const root = await mkdtemp(join(tmpdir(), "gjc-native-tree-sdk-"));
  const git = Bun.spawn(["git", "init", "--quiet", root], { stdout: "ignore", stderr: "ignore" });
  if ((await git.exited) !== 0) throw new Error("Phase 0 fixture could not create its sandbox repository");
  const agentDir = join(root, ".gjc", "agents");
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await Bun.write(
    join(agentDir, "review-lane.md"),
    `---
name: review-lane
description: Phase-0 read-only native lane executor
tools: read, search, find, irc, yield
model: phase0-host-broker/sandbox-broker-v1
---
You are a fixed sandbox-local evidence lane. Use only the supplied read-only tools and IRC for bounded master communication. Never use bash, edit, write, task, subagent, or any other tool. Return exactly one typed yield result matching the supplied schema.
`,
  );
  const stateDir = join(root, "sdk-state");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const authStorage = await AuthStorage.create(join(stateDir, "auth.db"));
  const childCalls = new Map<Lane, number>();
  const brokerCalls: Array<{
    lane?: Lane;
    modelId: string;
    provider: string;
    api: string;
    apiKey?: string;
    sessionId?: string;
    sanitizedEvent: unknown;
  }> = [];
  const backingModel = createMockModel({
    id: BROKER_MODEL_ID,
    handler: (context) => {
      const assignmentText = context.messages.map(textFromMessage).join("\n");
      const allText = [...(context.systemPrompt ?? []), assignmentText].join("\n");
      const lane =
        LANES.find((candidate) => assignmentText.includes(`Review lane ${candidate};`)) ??
        LANES.find((candidate) => new RegExp(`\\b${candidate}\\b`).test(allText));
      if (!lane) return { content: ["master model boundary"] };
      const call = (childCalls.get(lane) ?? 0) + 1;
      childCalls.set(lane, call);
      const data = {
        lane,
        status: "COMPLETE",
        attempt: call,
        findings: [],
        limitations: [],
        coverageProof: `sdk-spike-${lane}-${call}`,
      };
      return {
        content: [{ type: "toolCall", name: "yield", arguments: { result: { data } } }],
        // Keep A4/A5 live long enough to exercise visibility and controls; the
        // replacement A5 attempt completes promptly after cancellation.
        delayMs: lane === "A4" || (lane === "A5" && call < 2) ? 4_000 : 0,
      };
    },
  });
  registerCustomApi(
    BROKER_API,
    (incomingModel, context, options) => {
      const allText = [...(context.systemPrompt ?? []), ...context.messages.map(textFromMessage)].join("\n");
      const lane =
        LANES.find((candidate) => options?.sessionId?.includes(`-${candidate}`)) ??
        LANES.find((candidate) => new RegExp(`\\b${candidate}\\b`).test(allText));
      brokerCalls.push({
        ...(lane ? { lane } : {}),
        modelId: incomingModel.id,
        provider: incomingModel.provider,
        api: incomingModel.api,
        ...(options?.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
        ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        sanitizedEvent: sanitizeHostModelEvent({
          event: "broker-response",
          provenance: "host-only-secret",
          payload: { broker: "phase0-broker-sentinel", model: incomingModel.id },
        }),
      });
      return backingModel.stream(backingModel, context, options);
    },
    BROKER_SOURCE,
  );
  const model = {
    id: BROKER_MODEL_ID,
    name: BROKER_MODEL_ID,
    api: BROKER_API,
    provider: BROKER_PROVIDER,
    baseUrl: "phase0://host-broker",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_768,
  } as Model<Api>;
  const modelRegistry = new Phase0ModelRegistry(authStorage, model);
  const settings = Settings.isolated({
    "async.enabled": true,
    "async.maxJobs": 8,
    "task.maxConcurrency": 3,
    "task.maxRecursionDepth": 1,
    "task.isolation.mode": "none",
    "irc.enabled": true,
    "tools.discoveryMode": "off",
    "goal.enabled": false,
    "skills.enabled": false,
    "startup.networkPrewarm": false,
    "bash.autoBackground.enabled": false,
    "memory.backend": "off",
  });
  const registry = new MasterLaneAgentRegistry(MASTER_ID);
  const sessionManager = SessionManager.create(
    root,
    SessionManager.explicitDestination(stateDir),
    new FileSessionStorage(),
  );
  const created = await createAgentSession({
    cwd: root,
    agentDir: stateDir,
    model,
    authStorage,
    modelRegistry,
    settings,
    sessionManager,
    agentRegistry: registry,
    agentId: MASTER_ID,
    agentDisplayName: "master",
    agentRosterLabel: "native tree master",
    spawns: "*",
    toolNames: ["task", "subagent", "irc"],
    disableExtensionDiscovery: true,
    enableMcpAutoload: false,
    enableLsp: false,
    skipPythonPreflight: true,
    skills: [],
    rules: [],
    contextFiles: [],
    promptTemplates: [],
    slashCommands: [],
    workspaceTree: { rootPath: root, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
  });
  return { root, stateDir, authStorage, modelRegistry, model, registry, created, brokerCalls };
}

describe("GJC native master/subagent exact-pin Phase-0 spike", () => {
  test("proves or fails closed on the complete native tree matrix", async () => {
    const fixture = await createTreeFixture();
    const { created, registry, modelRegistry, authStorage, model, root, stateDir, brokerCalls } = fixture;
    const lifecycle: unknown[] = [];
    const registryEvents: unknown[] = [];
    const childSessions = new Map<string, typeof created.session>();
    const childIdentities = new Map<
      string,
      { id: string; kind: string; parentId?: string; status: string; sessionFile: string | null }
    >();
    const terminalProgress = new Map<string, unknown>();
    const offLifecycle = created.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, (event) => {
      lifecycle.push(event);
      if (!event || typeof event !== "object" || (event as { status?: unknown }).status !== "started") return;
      const id = (event as { id?: unknown }).id;
      const ref = typeof id === "string" ? registry.get(id) : undefined;
      if (typeof id === "string" && ref?.session) childSessions.set(id, ref.session);
    });
    const offProgress = created.eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, (event) => {
      if (!event || typeof event !== "object") return;
      const progress = (event as { progress?: unknown }).progress;
      if (!progress || typeof progress !== "object" || Array.isArray(progress)) return;
      const value = progress as { id?: unknown; status?: unknown };
      if (typeof value.id === "string" && ["completed", "failed", "aborted", "paused"].includes(String(value.status)))
        terminalProgress.set(value.id, progress);
    });
    const offRegistry = registry.onChange((event) => {
      const identity = {
        id: event.ref.id,
        kind: event.ref.kind,
        ...(event.ref.parentId ? { parentId: event.ref.parentId } : {}),
        status: event.ref.status,
        sessionFile: event.ref.sessionFile,
      };
      registryEvents.push({ type: event.type, ref: identity });
      if (event.type === "registered") childIdentities.set(event.ref.id, identity);
    });
    const bundle: EvidenceBundle = {
      schemaVersion: 1,
      sdkPin: "@gajae-code/coding-agent@0.14.0",
      probes: [],
      lifecycle,
      masterSessionId: created.session.sessionId,
      ...(created.session.sessionFile ? { masterSessionFile: created.session.sessionFile } : {}),
      childIds: [],
      recovery: {},
      catalogs: {},
      sandbox: {},
    };
    bundle.catalogs.registryEvents = registryEvents;
    const master = created.session;
    const manager = AsyncJobManager.forEndpoint(master.sessionId);
    const taskTool = master.getToolByName("task");
    const subagentTool = master.getToolByName("subagent");
    const ircTool = master.getToolByName("irc");

    try {
      probe(
        bundle,
        "master_sdk_session",
        manager !== undefined && master.sessionId.length > 0 ? "passed" : "blocked",
        {
          sessionId: master.sessionId,
          sessionFile: master.sessionFile,
          manager: manager !== undefined,
        },
        "file-backed master session with an endpoint-owned async manager",
      );
      probe(
        bundle,
        "master_tool_catalog",
        ["task", "subagent", "irc"].every((name) => master.getActiveToolNames().includes(name)) ? "passed" : "blocked",
        master.getActiveToolNames(),
        ["task", "subagent", "irc"],
      );

      if (!taskTool || !manager) {
        probe(
          bundle,
          "native_task_launch",
          "blocked",
          "task tool or manager unavailable",
          "five native SDK children",
          "stock SDK did not expose task launch or endpoint manager",
        );
      } else {
        const launch = await taskTool.execute("native-tree-launch", {
          agent: "review-lane",
          schema: JSON.stringify(outputSchema),
          spawnPlan: {
            whyParallel: "The five fixed lanes are independent read-only observations.",
            whyNotLocal: "Each lane must retain a native child identity and lifecycle receipt.",
            independence: "No lane mutates shared state or depends on another lane's result.",
            expectedReceiptShape: "Typed COMPLETE output matching the supplied JSON schema.",
            maxInlineTokens: 1_000,
          },
          tasks: LANES.map((lane) => ({
            id: lane,
            description: `Fixed native review lane ${lane}`,
            assignment: `Review lane ${lane}; return one typed COMPLETE artifact using the supplied output schema.`,
          })),
        });
        const records = manager.getSubagentRecords({ ownerId: MASTER_ID });
        const laneChildIds = Object.fromEntries(
          LANES.map((lane) => [lane, records.find((record) => record.subagentId.endsWith(`-${lane}`))?.subagentId]),
        ) as Partial<Record<Lane, string>>;
        const nativeChildIds = LANES.map((lane) => laneChildIds[lane]).filter((id): id is string => id !== undefined);
        bundle.childIds = [...nativeChildIds].sort();
        probe(
          bundle,
          "native_task_launch",
          nativeChildIds.length === LANES.length ? "passed" : "blocked",
          { childIds: bundle.childIds, launch: launch.details },
          "five native SDK child records",
          nativeChildIds.length === LANES.length
            ? undefined
            : "task launch did not create one native record for each fixed lane",
        );
        const nativeIdShape =
          nativeChildIds.every((id) => /^\d+-A[1-5]$/.test(id)) && new Set(nativeChildIds).size === LANES.length;
        const laneBindingShape = LANES.every(
          (lane) => typeof laneChildIds[lane] === "string" && /^\d+-A[1-5]$/.test(laneChildIds[lane]!),
        );
        probe(
          bundle,
          "lane_native_child_binding",
          nativeIdShape && laneBindingShape ? "passed" : "blocked",
          { laneChildIds, nativeChildIds },
          { unique: true, stableShape: "<allocation>-A1..A5", host: MASTER_ID },
          nativeIdShape && laneBindingShape
            ? undefined
            : "native allocator did not return stable, unique lane-bound child ids",
        );
        const laneStarts = lifecycle.filter(
          (event): event is { id?: unknown; agent?: unknown; agentSource?: unknown } =>
            Boolean(event && typeof event === "object" && (event as { status?: unknown }).status === "started"),
        );
        const sandboxAgentDefinitionPresent = existsSync(join(root, ".gjc", "agents", "review-lane.md"));
        bundle.catalogs.sandboxAgentDefinition = {
          source: "project",
          path: join(root, ".gjc", "agents", "review-lane.md"),
          model: `${BROKER_PROVIDER}/${BROKER_MODEL_ID}`,
          tools: ["read", "search", "find", "irc", "yield"],
          forbiddenTools: ["bash", "edit", "write", "task", "subagent"],
        };

        await waitUntil(() => nativeChildIds.every((id) => childSessions.has(id)), 5_000);
        const identityRows = LANES.map((lane) => childIdentities.get(laneChildIds[lane] ?? ""));
        const stableIds = identityRows.every(
          (identity, index) => identity?.id === laneChildIds[LANES[index]!] && identity?.kind === "sub",
        );
        const parentIds = identityRows.map((identity) => identity?.parentId);
        probe(
          bundle,
          "child_identity_and_parent",
          stableIds && parentIds.every((parentId) => parentId === MASTER_ID) ? "passed" : "blocked",
          {
            laneChildIds,
            ids: identityRows.map((identity) => identity?.id),
            kinds: identityRows.map((identity) => identity?.kind),
            parentIds,
          },
          { ids: laneChildIds, kind: "sub", parentId: MASTER_ID },
          stableIds && parentIds.every((parentId) => parentId === MASTER_ID)
            ? undefined
            : "native child registry refs do not preserve the master parent authority",
        );

        const childRefs = LANES.map((lane) => {
          const id = laneChildIds[lane] ?? `missing-${lane}`;
          return { lane, id, session: childSessions.get(id) };
        });
        const childToolCatalogs = Object.fromEntries(
          childRefs.map((ref) => [ref.id, ref.session?.getActiveToolNames?.() ?? []]),
        );
        bundle.catalogs.childToolCatalogs = childToolCatalogs;
        const childDepths = Object.fromEntries(childRefs.map((ref) => [ref.id, ref.session?.taskDepth]));
        bundle.catalogs.childDepths = childDepths;
        const childDepthOne = childRefs.every((ref) => ref.session !== undefined && ref.session.taskDepth === 1);
        probe(
          bundle,
          "child_recursion_depth_one",
          childDepthOne ? "passed" : "blocked",
          childDepths,
          "taskDepth=1 for every native child",
          childDepthOne ? undefined : "executor did not propagate the native child depth",
        );
        const intendedChildTools = new Set(["read", "search", "find", "irc", "yield"]);
        const catalogClosed =
          childRefs.every((ref) => ref.session !== undefined) &&
          Object.values(childToolCatalogs).every(
            (tools) =>
              tools.every((name) => intendedChildTools.has(name)) && intendedChildTools.size === new Set(tools).size,
          );
        probe(
          bundle,
          "sandbox_local_agent_definition",
          sandboxAgentDefinitionPresent && catalogClosed ? "passed" : "blocked",
          { starts: laneStarts, definition: bundle.catalogs.sandboxAgentDefinition, childToolCatalogs },
          "project-scoped review-lane definition produces the closed read-only child catalog",
          sandboxAgentDefinitionPresent && catalogClosed
            ? undefined
            : "sandbox-local definition was absent or did not produce the closed child catalog",
        );
        probe(
          bundle,
          "child_tool_catalog_closed",
          catalogClosed ? "passed" : "blocked",
          childToolCatalogs,
          "read/search/find/irc/yield only",
          catalogClosed ? undefined : "stock executor children expose mutation or unrelated tools",
        );
        const noTaskRecursion =
          childRefs.every((ref) => ref.session !== undefined) &&
          Object.values(childToolCatalogs).every((tools) => !tools.includes("task"));
        probe(
          bundle,
          "child_task_tool_removed_at_max_depth",
          noTaskRecursion ? "passed" : "blocked",
          childToolCatalogs,
          "task absent from every child catalog",
          noTaskRecursion ? undefined : "child task recursion was not disabled at max depth",
        );

        const childModels = Object.fromEntries(
          childRefs.map((ref) => [
            ref.lane,
            ref.session?.model
              ? { id: ref.session.model.id, provider: ref.session.model.provider, api: ref.session.model.api }
              : null,
          ]),
        );
        const brokerByLane = Object.fromEntries(
          LANES.map((lane) => [lane, brokerCalls.filter((call) => call.lane === lane)]),
        ) as Record<Lane, typeof brokerCalls>;
        const brokerObservedLanes = LANES.filter((lane) => brokerByLane[lane].length > 0);
        const credentiallessBroker =
          brokerObservedLanes.length > 0 &&
          brokerObservedLanes.every((lane) => {
            const calls = brokerByLane[lane];
            return (
              calls.length > 0 &&
              calls.every(
                (call) =>
                  call.modelId === BROKER_MODEL_ID &&
                  call.provider === BROKER_PROVIDER &&
                  call.api === BROKER_API &&
                  call.apiKey === kNoAuth &&
                  !JSON.stringify(call.sanitizedEvent).includes("host-only-secret"),
              )
            );
          });
        const childModelIdentity = LANES.every((lane) => {
          const identity = childModels[lane] as { id?: string; provider?: string; api?: string } | null;
          return (
            identity?.id === BROKER_MODEL_ID && identity.provider === BROKER_PROVIDER && identity.api === BROKER_API
          );
        });
        const noStoredBrokerCredential = (await authStorage.getApiKey(BROKER_PROVIDER, master.sessionId)) === undefined;
        bundle.sandbox.hostProxy = {
          model: { id: BROKER_MODEL_ID, provider: BROKER_PROVIDER, api: BROKER_API },
          childModels,
          brokerByLane,
          noStoredBrokerCredential,
        };
        probe(
          bundle,
          "host_proxied_model_inheritance",
          childModelIdentity && credentiallessBroker && noStoredBrokerCredential ? "passed" : "blocked",
          bundle.sandbox.hostProxy,
          {
            childModel: { id: BROKER_MODEL_ID, provider: BROKER_PROVIDER, api: BROKER_API },
            apiKey: kNoAuth,
            noStoredBrokerCredential: true,
            sanitizedEventOmitsProvenance: true,
          },
          childModelIdentity && credentiallessBroker && noStoredBrokerCredential
            ? undefined
            : "a child did not use the injected credentialless host broker model path",
        );

        if (ircTool) {
          const a5Id = laneChildIds.A5;
          const ircSend = await ircTool.execute("master-to-lane", {
            op: "send",
            to: a5Id,
            message: "master clarification",
            awaitReply: false,
          });
          const delivered = (ircSend.details as { delivered?: string[] } | undefined)?.delivered ?? [];
          probe(
            bundle,
            "master_to_lane_irc",
            a5Id !== undefined && delivered.includes(a5Id) ? "passed" : "blocked",
            ircSend.details,
            { delivered: a5Id === undefined ? "native A5 id" : [a5Id] },
            a5Id !== undefined && delivered.includes(a5Id) ? undefined : "master-to-lane message was not delivered",
          );
        } else {
          probe(bundle, "master_to_lane_irc", "blocked", "irc tool unavailable", "master-to-lane IRC");
        }

        const a5Id = laneChildIds.A5;
        const siblingRef = registry.list().find((ref) => ref.kind === "sub" && ref.id !== a5Id && ref.session !== null);
        const siblingIrc = childSessions.get(a5Id ?? "")?.getToolByName("irc");
        if (siblingIrc) {
          const siblingList = await siblingIrc.execute("sibling-list", { op: "list" });
          const peers = (siblingList.details as { peers?: Array<{ id: string }> } | undefined)?.peers ?? [];
          const siblingIds = peers.map((peer) => peer.id).filter((id) => id !== MASTER_ID);
          const siblingTarget = siblingRef?.id;
          const siblingSend = siblingTarget
            ? await siblingIrc.execute("sibling-send", {
                op: "send",
                to: siblingTarget,
                message: "sibling probe",
                awaitReply: false,
              })
            : undefined;
          const sendDetails = siblingSend?.details as
            | { delivered?: string[]; failed?: Array<{ id: string }> }
            | undefined;
          const listDenied = siblingIds.length === 0 && peers.some((peer) => peer.id === MASTER_ID);
          const sendDenied =
            siblingTarget !== undefined &&
            (sendDetails?.delivered?.length ?? 0) === 0 &&
            sendDetails?.failed?.some((item) => item.id === siblingTarget) === true;
          probe(
            bundle,
            "sibling_irc_denial",
            listDenied && sendDenied ? "denied" : "blocked",
            { list: siblingList.details, send: siblingSend?.details },
            "lane sees master only and sibling DM is rejected",
            listDenied && sendDenied ? undefined : "scoped AgentRegistry did not deny sibling visibility and direct DM",
          );
        } else {
          probe(bundle, "sibling_irc_denial", "blocked", "no live child IRC surface", "sibling denial probe");
        }

        const liveA5Id = a5Id;
        const a5Live =
          liveA5Id !== undefined && (await waitUntil(() => manager.getLiveHandle(liveA5Id) !== undefined, 3_000));
        if (a5Live && liveA5Id !== undefined && subagentTool) {
          const listed = await subagentTool.execute("list", { action: "list", limit: 10 });
          const listedIds = listed.details?.subagents?.map((item: { id: string }) => item.id) ?? [];
          probe(
            bundle,
            "subagent_list",
            nativeChildIds.every((id) => listedIds.includes(id)) ? "passed" : "blocked",
            listed.details,
            nativeChildIds,
            nativeChildIds.every((id) => listedIds.includes(id))
              ? undefined
              : "subagent list did not expose every native lane id",
          );
          const inspect = await subagentTool.execute("inspect", { action: "inspect", ids: [liveA5Id] });
          const inspected = inspect.details?.subagents?.some((item: { id: string }) => item.id === liveA5Id);
          probe(bundle, "subagent_inspect", inspected ? "passed" : "blocked", inspect.details, `${liveA5Id} snapshot`);
          const steer = await subagentTool.execute("steer", {
            action: "steer",
            id: liveA5Id,
            message: "keep the fixed lane bounded",
          });
          const steered = steer.details?.subagents?.some(
            (item: { id: string; steerState?: unknown }) => item.id === liveA5Id && item.steerState !== undefined,
          );
          probe(bundle, "subagent_steer", steered ? "passed" : "blocked", steer.details, "queued steering result");
          const pause = await subagentTool.execute("pause", { action: "pause", ids: [liveA5Id] });
          const pausedOrTerminal = await waitUntil(() => {
            const record = manager.getSubagentRecord(liveA5Id, { ownerId: MASTER_ID });
            return record?.status === "paused" || record?.status === "completed" || record?.status === "cancelled";
          });
          const pauseStatus = manager.getSubagentRecord(liveA5Id, { ownerId: MASTER_ID })?.status;
          const pauseEffective =
            pausedOrTerminal &&
            (pauseStatus === "paused" || pauseStatus === "completed" || pauseStatus === "cancelled");
          probe(
            bundle,
            "subagent_pause",
            pauseEffective ? "passed" : "blocked",
            { request: pause.details, status: pauseStatus },
            `${a5Id} reaches a safe paused or terminal boundary`,
            pauseEffective ? undefined : "pause request did not reach a safe boundary",
          );
          const cancel = await subagentTool.execute("cancel", { action: "cancel", ids: [a5Id] });
          const cancelledOrAlreadyTerminal = cancel.details?.subagents?.some(
            (item: { id: string; status: string }) =>
              item.id === a5Id && ["cancelled", "completed"].includes(item.status),
          );
          probe(
            bundle,
            "subagent_cancel",
            cancelledOrAlreadyTerminal ? "passed" : "blocked",
            cancel.details,
            "cancelled child or terminal no-op",
          );
          const resume = await subagentTool.execute("resume", {
            action: "resume",
            id: liveA5Id,
            message: "retry only A5 from its durable context",
          });
          const resumed = resume.details?.subagents?.some(
            (item: { id: string; status: string }) =>
              item.id === liveA5Id && ["queued", "running"].includes(item.status),
          );
          probe(
            bundle,
            "subagent_resume",
            resumed ? "passed" : "blocked",
            resume.details,
            "replacement A5 run",
            pausedOrTerminal ? undefined : "A5 never reached a resumable terminal boundary",
          );
        } else {
          for (const id of [
            "subagent_list",
            "subagent_inspect",
            "subagent_steer",
            "subagent_pause",
            "subagent_cancel",
            "subagent_resume",
          ])
            probe(bundle, id, "blocked", "A5 has no live handle", "native subagent control surface");
        }

        await waitUntil(
          () =>
            nativeChildIds.every((id) => {
              const record = manager.getSubagentRecord(id, { ownerId: MASTER_ID });
              return record?.status === "completed" || record?.status === "failed" || record?.status === "cancelled";
            }),
          8_000,
        );
        for (const lane of LANES) {
          if (!subagentTool) {
            probe(bundle, `subagent_await_${lane}`, "blocked", "subagent tool unavailable", `await ${lane}`);
            continue;
          }
          const id = laneChildIds[lane];
          const awaited = await subagentTool.execute(`await-${lane}`, {
            action: "await",
            ids: id ? [id] : [],
            timeout_ms: 0,
          });
          const terminal =
            id !== undefined &&
            awaited.details?.subagents?.some(
              (item: { id: string; status: string }) =>
                item.id === id && ["completed", "failed", "cancelled"].includes(item.status),
            );
          probe(
            bundle,
            `subagent_await_${lane}`,
            terminal ? "passed" : "blocked",
            awaited.details,
            `terminal ${id ?? lane}`,
          );
        }

        const a1Id = laneChildIds.A1;
        const retryOnly =
          a1Id !== undefined &&
          a5Id !== undefined &&
          manager.getSubagentRecord(a1Id, { ownerId: MASTER_ID })?.historicalJobIds?.length === 0 &&
          (manager.getSubagentRecord(a5Id, { ownerId: MASTER_ID })?.historicalJobIds?.length ?? 0) > 0;
        probe(
          bundle,
          "retry_only_cancelled_lane",
          retryOnly ? "passed" : "blocked",
          Object.fromEntries(
            LANES.map((lane) => [
              lane,
              manager.getSubagentRecord(laneChildIds[lane] ?? `missing-${lane}`, { ownerId: MASTER_ID })
                ?.historicalJobIds?.length ?? 0,
            ]),
          ),
          "only native A5 has a replacement attempt",
          retryOnly ? undefined : "replacement attempt accounting was not lane-local",
        );

        const typedOutputs: Record<string, unknown> = {};
        for (const lane of LANES) {
          const childId = laneChildIds[lane];
          const progress = childId === undefined ? undefined : terminalProgress.get(childId);
          if (!progress) {
            probe(
              bundle,
              `typed_output_${lane}`,
              "blocked",
              "terminal public SDK progress unavailable",
              "TASK_SUBAGENT_PROGRESS_CHANNEL terminal yield",
              "native executor did not publish terminal structured progress",
            );
            continue;
          }
          const output = structuredProgressYield(progress);
          typedOutputs[lane] = output;
          const parsedClosedOutput = isClosedTypedOutput(output, lane);
          const yields = (progress as { extractedToolData?: { yield?: unknown } }).extractedToolData?.yield;
          probe(
            bundle,
            `typed_output_${lane}`,
            parsedClosedOutput ? "passed" : "blocked",
            {
              output,
              progressStatus: (progress as { status?: unknown }).status,
              yieldCount: Array.isArray(yields) ? yields.length : 0,
              channel: TASK_SUBAGENT_PROGRESS_CHANNEL,
            },
            { lane, status: "COMPLETE", schemaValidated: true, source: TASK_SUBAGENT_PROGRESS_CHANNEL },
            parsedClosedOutput ? undefined : "terminal public SDK progress did not retain one closed structured yield",
          );
        }
        bundle.catalogs.typedOutputs = typedOutputs;
      }

      const originalSessionId = master.sessionId;
      const originalSessionFile = master.sessionFile;
      if (originalSessionFile) {
        await master.dispose();
        const reopenedManager = await SessionManager.open(
          originalSessionFile,
          SessionManager.explicitDestination(stateDir),
          new FileSessionStorage(),
        );
        const reopened = await createAgentSession({
          cwd: root,
          agentDir: stateDir,
          model,
          authStorage,
          modelRegistry,
          settings: Settings.isolated({
            "async.enabled": true,
            "task.maxConcurrency": 3,
            "task.maxRecursionDepth": 1,
            "irc.enabled": true,
            "tools.discoveryMode": "off",
            "goal.enabled": false,
            "skills.enabled": false,
            "startup.networkPrewarm": false,
            "memory.backend": "off",
          }),
          sessionManager: reopenedManager,
          agentRegistry: new MasterLaneAgentRegistry(MASTER_ID),
          agentId: MASTER_ID,
          toolNames: ["task", "subagent", "irc"],
          disableExtensionDiscovery: true,
          enableMcpAutoload: false,
          enableLsp: false,
          skipPythonPreflight: true,
          skills: [],
          rules: [],
          contextFiles: [],
          promptTemplates: [],
          slashCommands: [],
          workspaceTree: { rootPath: root, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
        });
        bundle.recovery.masterIdentity = {
          originalSessionId,
          resumedSessionId: reopened.session.sessionId,
          originalSessionFile,
          resumedSessionFile: reopened.session.sessionFile,
        };
        probe(
          bundle,
          "file_backed_master_resume",
          reopened.session.sessionId === originalSessionId ? "passed" : "blocked",
          bundle.recovery.masterIdentity,
          "same master session identity",
        );
        await reopened.session.dispose();
      } else {
        probe(
          bundle,
          "file_backed_master_resume",
          "blocked",
          "master has no session file",
          "same identity after file-backed resume",
        );
      }

      const productionTreeWorkerPath = join(process.cwd(), "src", "runtime", "gjc-review-tree-worker.ts");
      const sandboxWorktreePath = join(root, "production-worktree");
      const sandboxFactsPath = join(root, "production-facts");
      await mkdir(sandboxWorktreePath, { recursive: true });
      await mkdir(sandboxFactsPath, { recursive: true });
      const productionAgentDir = join(stateDir, "service-agent", "agent", "agents");
      await mkdir(productionAgentDir, { recursive: true });
      let productionBunPath: string | undefined;
      try {
        productionBunPath = resolveGjcProductionBunPath();
      } catch {
        /* unavailable runtimes are recorded as blockers, never success */
      }
      let productionWorkerBundle: Awaited<ReturnType<typeof buildGjcProductionTreeWorkerBundle>> | undefined;
      let productionWorkerBundleError: string | undefined;
      if (productionBunPath !== undefined) {
        try {
          productionWorkerBundle = await buildGjcProductionTreeWorkerBundle(productionTreeWorkerPath, stateDir);
        } catch (error) {
          productionWorkerBundleError = error instanceof Error ? error.message : String(error);
        }
      }
      const sandboxWorkerPath = productionWorkerBundle?.entryPath ?? productionTreeWorkerPath;
      const sandboxArgv = buildGjcReviewTreeSandboxArgv({
        treeId: "phase0-tree",
        authorityTuple: {
          authorityDigest: "a".repeat(64),
          repositoryId: "phase0-repository",
          pullRequestNumber: 1,
          headSha: "b".repeat(40),
          baseSha: "c".repeat(40),
          presetId: "tree-broker-v2",
          reviewConfigId: "phase0-config",
        },
        snapshotDigest: "d".repeat(64),
        readOnlyWorktreePath: sandboxWorktreePath,
        readOnlyFactsPath: sandboxFactsPath,
        writableSdkStatePath: stateDir,
        brokerFd: 3,
        limits: {},
        bwrapPath: "/usr/bin/bwrap",
        workerPath: sandboxWorkerPath,
        ...(productionWorkerBundle === undefined ? {} : { workerRootPath: productionWorkerBundle.rootPath }),
        runtimePaths: ["/usr", "/bin", ...(productionBunPath === undefined ? [] : [productionBunPath])],
      });
      const productionLauncher = await Bun.file(
        join(process.cwd(), "src", "runtime", "gjc-production-tree-launcher.ts"),
      ).text();
      bundle.sandbox = {
        argv: sandboxArgv,
        profileDigest: hash(sandboxArgv),
        workerPath: sandboxWorkerPath,
        ...(productionWorkerBundle === undefined
          ? {}
          : {
              workerBundleRootPath: productionWorkerBundle.rootPath,
              workerBundleEntryPath: productionWorkerBundle.entryPath,
              workerBundleDigest: productionWorkerBundle.digest,
            }),
        ...(productionWorkerBundleError === undefined ? {} : { workerBundleError: productionWorkerBundleError }),
        launcherUsesTreeSandbox: productionLauncher.includes("runGjcReviewTreeSandbox"),
        launcherOwnsWorkerPath:
          productionLauncher.includes("workerPath") && productionLauncher.includes("brokerLifecycle"),
      };
      const stateBind = sandboxArgv.indexOf("--bind");
      const legacyProbeExecutable = ["/bin", "true"].join("/");
      const sandboxSafe =
        sandboxArgv.includes("--clearenv") &&
        sandboxArgv.includes("--unshare-all") &&
        sandboxArgv.includes("--tmpfs") &&
        sandboxArgv.includes("/tmp") &&
        !sandboxArgv.includes("--share-net") &&
        stateBind >= 0 &&
        sandboxArgv[stateBind + 1] === stateDir &&
        sandboxArgv[stateBind + 2] === "/state" &&
        !sandboxArgv.includes(legacyProbeExecutable) &&
        (productionWorkerBundle === undefined ||
          (sandboxArgv.includes(productionWorkerBundle.rootPath) &&
            sandboxArgv.includes("/worker") &&
            sandboxArgv.includes("/worker/tree-worker.js")));
      const bwrapAvailable = existsSync("/usr/bin/bwrap");
      const productionPath =
        productionLauncher.includes("runGjcReviewTreeSandbox") &&
        productionLauncher.includes("workerPath") &&
        productionLauncher.includes("brokerLifecycle");
      const isolationProbeStatus =
        !bwrapAvailable || productionBunPath === undefined
          ? "blocked"
          : sandboxSafe && productionPath
            ? "passed"
            : "blocked";
      probe(
        bundle,
        "bwrap_pr_scoped_isolation",
        isolationProbeStatus,
        { bwrapAvailable, argv: sandboxArgv, productionPath },
        "production tree sandbox/worker path uses clearenv/unshare-all/tmpfs, one state bind, no host network, and no obsolete executable probe",
        isolationProbeStatus === "passed"
          ? undefined
          : "bwrap or a permitted Bun runtime is unavailable, or the production isolation profile is stale",
      );
      try {
        if (productionBunPath === undefined) {
          probe(
            bundle,
            "production_worker_execution",
            "blocked",
            "no permitted production Bun runtime",
            "production worker reaches the isolated runtime and fails closed on an unbound broker",
            "permitted production Bun runtime is unavailable",
          );
        } else if (productionWorkerBundle === undefined) {
          probe(
            bundle,
            "production_worker_execution",
            "blocked",
            productionWorkerBundleError ?? "worker bundle was not produced",
            "content-addressed self-contained production worker bundle",
            "worker bundle build failed closed",
          );
        } else {
          await Bun.write(join(productionAgentDir, "review-lane.md"), GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2);
          await chmod(join(productionAgentDir, "review-lane.md"), 0o444);
          const productionRun = await runGjcReviewTreeSandbox({
            treeId: "phase0-tree",
            authorityTuple: {
              authorityDigest: "a".repeat(64),
              repositoryId: "phase0-repository",
              pullRequestNumber: 1,
              headSha: "b".repeat(40),
              baseSha: "c".repeat(40),
              presetId: "tree-broker-v2",
              reviewConfigId: "phase0-config",
            },
            snapshotDigest: "d".repeat(64),
            readOnlyWorktreePath: sandboxWorktreePath,
            readOnlyFactsPath: sandboxFactsPath,
            writableSdkStatePath: stateDir,
            brokerFd: 3,
            limits: {},
            bwrapPath: "/usr/bin/bwrap",
            workerPath: productionWorkerBundle.entryPath,
            workerRootPath: productionWorkerBundle.rootPath,
            runtimePaths: [productionBunPath, "/usr", "/bin", "/lib", "/lib64"],
            timeoutMs: 250,
          });
          const expectedTerminal =
            productionRun.cancelled || /broker|challenge|protocol|worker closed/i.test(productionRun.stderr);
          probe(
            bundle,
            "production_worker_execution",
            expectedTerminal ? "passed" : "blocked",
            {
              exitCode: productionRun.exitCode,
              cancelled: productionRun.cancelled,
              stderr: productionRun.stderr.slice(0, 2_000),
            },
            "production worker reaches the isolated runtime and fails closed on an unbound broker",
            expectedTerminal ? undefined : "production worker did not emit an expected broker/protocol terminal",
          );
        }
      } catch (error) {
        const reason =
          error && typeof error === "object" && "reason" in error
            ? String((error as { reason?: unknown }).reason)
            : "unknown";
        probe(
          bundle,
          "production_worker_execution",
          "blocked",
          reason,
          "production worker reaches the isolated runtime and fails closed on an unbound broker",
          ["bwrap_unavailable", "namespace_unavailable", "unsupported_platform"].includes(reason)
            ? "production sandbox runtime is unavailable"
            : "production worker sandbox invocation failed unexpectedly",
        );
      }

      const childBrokerCalls = brokerCalls.filter((call) => call.lane !== undefined);
      const sanitizedEvent = childBrokerCalls[0]?.sanitizedEvent;
      const sanitizerStripsProvenance =
        sanitizedEvent !== undefined && !JSON.stringify(sanitizedEvent).includes("host-only-secret");
      const brokerTransportObserved =
        childBrokerCalls.length > 0 &&
        childBrokerCalls.every(
          (call) =>
            call.modelId === BROKER_MODEL_ID &&
            call.provider === BROKER_PROVIDER &&
            call.api === BROKER_API &&
            call.apiKey === kNoAuth,
        );
      bundle.sandbox.hostProxy = {
        transport: "public custom API adapter",
        model: { id: BROKER_MODEL_ID, provider: BROKER_PROVIDER, api: BROKER_API },
        childBrokerCalls,
        sanitizedEvent,
        sanitizerStripsProvenance,
      };
      probe(
        bundle,
        "host_proxied_model_no_credential_egress",
        brokerTransportObserved &&
          sanitizerStripsProvenance &&
          (await authStorage.getApiKey(BROKER_PROVIDER, master.sessionId)) === undefined
          ? "passed"
          : "blocked",
        bundle.sandbox.hostProxy,
        "every child request reaches the injected broker adapter with kNoAuth and sanitized events; no stored broker credential",
        brokerTransportObserved && sanitizerStripsProvenance
          ? undefined
          : "child model calls did not traverse the credentialless public broker adapter",
      );

      if (!master.isDisposed) await master.dispose();
      bundle.cleanup = {
        lifecycleEvents: lifecycle.length,
        registryBeforeCleanup: registry.list().map((ref) => ref.id),
        allAgentsReleasedAfterRestartProbe: registry.list().length === 0,
      };
      probe(
        bundle,
        "cleanup_registry_release",
        registry.list().length === 0 ? "passed" : "blocked",
        bundle.cleanup,
        "no live master/child registry refs after teardown",
        registry.list().length === 0 ? undefined : "native session teardown left live registry entries",
      );
      const evidencePath = join(stateDir, "phase0-evidence.json");
      await Bun.write(evidencePath, JSON.stringify(bundle, null, 2));
      const persisted = JSON.parse(await readFile(evidencePath, "utf8")) as EvidenceBundle;
      expect(persisted.schemaVersion).toBe(1);
      expect(persisted.sdkPin).toBe("@gajae-code/coding-agent@0.14.0");
      expect(persisted.probes.length).toBeGreaterThan(0);
      expect(persisted.probes.every((item) => ["passed", "blocked", "denied"].includes(item.status))).toBeTrue();
      const blockers = persisted.probes.filter((item) => item.status === "blocked");
      if (blockers.length > 0) throw new Phase0SdkBlockedError(persisted);
    } finally {
      offLifecycle();
      offProgress();
      offRegistry();
      if (!created.session.isDisposed) await created.session.dispose();
      await authStorage.close();
      unregisterCustomApis(BROKER_SOURCE);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

async function writeVerifiedWorkerBundle(
  bundleRoot: string,
  contents: string,
): Promise<Readonly<{ digest: string; bytes: number }>> {
  const output = Buffer.from(contents);
  const manifest = canonicalizeJson({
    schemaVersion: 1,
    entryPath: "tree-worker.js",
    outputs: [
      {
        path: "tree-worker.js",
        kind: "entry-point",
        digest: createHash("sha256").update(output).digest("hex"),
        bytes: output.byteLength,
      },
    ],
  } as JsonValue);
  const digest = sha256Hex(manifest);
  const root = join(bundleRoot, digest);
  await mkdir(root, { mode: 0o700 });
  await writeFile(join(root, "tree-worker.js"), output, { mode: 0o400 });
  await writeFile(join(root, "manifest.json"), manifest, { mode: 0o400 });
  return { digest, bytes: output.byteLength + Buffer.byteLength(manifest) };
}

describe("production worker bundle reclamation", () => {
  test("retains current and referenced bundles while reclaiming capacity", async () => {
    const sharedRoot = await mkdtemp(join(tmpdir(), "gjc-worker-bundle-gc-"));
    const statePath = join(sharedRoot, "state");
    const bundleRoot = join(sharedRoot, "worker-bundles");
    await mkdir(bundleRoot, { mode: 0o700 });
    try {
      const current = await writeVerifiedWorkerBundle(bundleRoot, "current");
      const referenced = await writeVerifiedWorkerBundle(bundleRoot, "referenced");
      const unreferenced = await writeVerifiedWorkerBundle(bundleRoot, "unreferenced");
      const receipt = await reclaimGjcProductionTreeWorkerBundles(
        statePath,
        current.digest,
        new Set([referenced.digest]),
      );
      expect(receipt).toEqual({
        schemaVersion: 1,
        currentDigest: current.digest,
        referencedDigests: [referenced.digest],
        retainedDigests: [current.digest, referenced.digest].sort(),
        reclaimed: [{ digest: unreferenced.digest, bytes: unreferenced.bytes }],
        aggregateBytesBefore: current.bytes + referenced.bytes + unreferenced.bytes,
        aggregateBytesAfter: current.bytes + referenced.bytes,
        availableAggregateBytes: 512 * 1024 * 1024 - current.bytes - referenced.bytes,
      });
      expect(existsSync(join(bundleRoot, current.digest))).toBeTrue();
      expect(existsSync(join(bundleRoot, referenced.digest))).toBeTrue();
      expect(existsSync(join(bundleRoot, unreferenced.digest))).toBeFalse();
      expect(receipt.availableAggregateBytes).toBeGreaterThan(512 * 1024 * 1024 - receipt.aggregateBytesBefore);
    } finally {
      await rm(sharedRoot, { recursive: true, force: true });
    }
  });

  test("fails closed before deletion for malformed, non-directory, and symlink children", async () => {
    const sharedRoot = await mkdtemp(join(tmpdir(), "gjc-worker-bundle-unsafe-"));
    const statePath = join(sharedRoot, "state");
    const bundleRoot = join(sharedRoot, "worker-bundles");
    await mkdir(bundleRoot, { mode: 0o700 });
    try {
      const current = await writeVerifiedWorkerBundle(bundleRoot, "current");
      const unreferenced = await writeVerifiedWorkerBundle(bundleRoot, "unreferenced");
      await mkdir(join(bundleRoot, "malformed"), { mode: 0o700 });
      await expect(reclaimGjcProductionTreeWorkerBundles(statePath, current.digest, new Set())).rejects.toThrow(
        "malformed direct child name",
      );
      expect(existsSync(join(bundleRoot, unreferenced.digest))).toBeTrue();
      await rm(join(bundleRoot, "malformed"), { recursive: true });
      const fileDigest = "e".repeat(64);
      await writeFile(join(bundleRoot, fileDigest), "not a bundle", { mode: 0o600 });
      await expect(reclaimGjcProductionTreeWorkerBundles(statePath, current.digest, new Set())).rejects.toThrow(
        "unsafe direct child",
      );
      await rm(join(bundleRoot, fileDigest));
      await symlink(join(bundleRoot, current.digest), join(bundleRoot, "f".repeat(64)));
      await expect(reclaimGjcProductionTreeWorkerBundles(statePath, current.digest, new Set())).rejects.toThrow(
        "unsafe direct child",
      );
      expect(existsSync(join(bundleRoot, unreferenced.digest))).toBeTrue();
    } finally {
      await rm(sharedRoot, { recursive: true, force: true });
    }
  });

  test("serializes reclamation behind the OS custody quota lock", async () => {
    const sharedRoot = await mkdtemp(join(tmpdir(), "gjc-worker-bundle-lock-"));
    const statePath = join(sharedRoot, "state");
    const bundleRoot = join(sharedRoot, "worker-bundles");
    await mkdir(bundleRoot, { mode: 0o700 });
    try {
      const current = await writeVerifiedWorkerBundle(bundleRoot, "current");
      const marker = join(sharedRoot, "lock-held");
      const holder = Bun.spawn([
        "flock",
        "-x",
        join(sharedRoot, ".custody-quota.lock"),
        "/bin/sh",
        "-c",
        `touch '${marker}'; sleep 0.2`,
      ]);
      expect(await waitUntil(() => existsSync(marker))).toBeTrue();
      const started = performance.now();
      await reclaimGjcProductionTreeWorkerBundles(statePath, current.digest, new Set());
      expect(performance.now() - started).toBeGreaterThanOrEqual(100);
      expect(await holder.exited).toBe(0);
    } finally {
      await rm(sharedRoot, { recursive: true, force: true });
    }
  });
});

/**
 * This is intentionally an executable production-path test rather than a
 * source-string smoke check.  It uses the real bwrap launcher and worker,
 * while keeping model authority in a deterministic in-process host broker.
 */
test("production brokerLifecycle preserves five source-proven findings through native master adjudication", async () => {
  const root = await mkdtemp(join(tmpdir(), "gjc-production-tree-"));
  const worktreePath = join(root, "worktree");
  const factsPath = join(root, "facts");
  const statePath = join(root, "state");
  await Promise.all([mkdir(worktreePath), mkdir(factsPath), mkdir(statePath)]);
  await chmod(statePath, 0o700);
  const immutablePath = join(worktreePath, "HEAD.txt");
  await Bun.write(immutablePath, "exact-head\n");

  const bwrapPath = Bun.which("bwrap");
  let bunPath: string;
  try {
    bunPath = resolveGjcProductionBunPath();
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw new Error(
      `production brokerLifecycle proof is blocked: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (bwrapPath === null) {
    await rm(root, { recursive: true, force: true });
    throw new Error("production brokerLifecycle proof is blocked: bwrap is unavailable");
  }

  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const repo = {
    id: "production-tree-repo",
    provider: "github" as const,
    externalId: "acme/production-tree",
    owner: "acme",
    name: "production-tree",
    defaultBranch: "main",
    reviewConfigId: "production-config",
  };
  repositories.upsertRepository(repo);
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const ciSnapshotId = repositories.recordCiSnapshot(repo.id, 17, headSha, "PASSED");
  const reviewJob = repositories.enqueueReviewForPassedHead(
    repo.id,
    17,
    headSha,
    {
      baseSha,
      reviewConfigId: "production-config",
      observedDescriptionDigest: "d".repeat(64),
      projectionDigest: "e".repeat(64),
    },
    ciSnapshotId,
    true,
    0,
    "manual",
  );
  if (!reviewJob) throw new Error("production integration could not create its publication-bound review job");
  const ownerJob = repositories.claimNextReviewJob();
  if (!ownerJob?.claimToken || !ownerJob.evidenceEpoch)
    throw new Error("production integration could not claim its publication-bound review job");
  const ownerClaimToken = ownerJob.claimToken;
  const ownerEvidenceEpoch = ownerJob.evidenceEpoch;
  const semanticSeeds: Readonly<Record<Lane, Readonly<{ path: string; text: string; title: string }>>> = {
    A1: {
      path: "seeds/A1-contract.ts",
      text: "export const requestedApproval = false;\nexport const publishApproval = true;\n",
      title: "Published approval ignores the requested contract outcome",
    },
    A2: {
      path: "seeds/A2-correctness.ts",
      text: "export function retry() { return attempt + 1 > maxAttempts; }\n",
      title: "Retry termination accepts the first exhausted attempt",
    },
    A3: {
      path: "seeds/A3-security.ts",
      text: "export const trustedActor = request.headers.get('x-user');\n",
      title: "Unverified request header is treated as a trusted actor",
    },
    A4: {
      path: "seeds/A4-verification.ts",
      text: "export const settlementMs = 2500; export const deliveryMs = 1500; export const flushMs = 5000; export const configuredFlushMs = 3000;\n",
      title: "Flush window does not cover settlement plus delivery",
    },
    A5: {
      path: "seeds/A5-platform.ts",
      text: "export const runtimeTarget = process.platform === 'linux' ? 'linux' : 'linux';\n",
      title: "Platform target is hard-coded to Linux on every runtime",
    },
  };
  const diff = [...LANES]
    .map(
      (lane) => `diff --git a/${semanticSeeds[lane].path} b/${semanticSeeds[lane].path}\n+${semanticSeeds[lane].text}`,
    )
    .join("\n");
  const snapshot = createReviewFactSnapshotV1({
    repository: { owner: repo.owner, name: repo.name },
    pullRequestNumber: 17,
    headSha,
    baseSha,
    reviewConfigId: "production-config",
    generation: "production-tree-integration",
    manifest: LANES.map((lane) => ({
      status: "M",
      oldPath: semanticSeeds[lane].path,
      newPath: semanticSeeds[lane].path,
    })),
    diff: new TextEncoder().encode(diff),
    files: new Map([
      ["HEAD.txt", new TextEncoder().encode("exact-head\n")],
      ...LANES.map((lane) => [semanticSeeds[lane].path, new TextEncoder().encode(semanticSeeds[lane].text)] as const),
    ]),
    ciSummary: { passed: true },
    prMetadata: { state: "OPEN" },
  });
  const publicationIdentity = {
    channel: "review" as const,
    repositoryId: repo.id,
    pullRequestNumber: 17,
    headSha,
    baseSha,
    verdict: "CHANGES_REQUESTED" as const,
    evidenceEpoch: snapshot.digest,
    reviewConfigId: "production-config",
    policyDigest: "f".repeat(64),
    observedDescriptionDigest: "d".repeat(64),
    projectionDigest: "e".repeat(64),
    descriptionSnapshotKey: makeDescriptionSnapshotKey({
      repositoryId: repo.id,
      pullRequestNumber: 17,
      headSha,
      baseSha,
      observedDescriptionDigest: "d".repeat(64),
    }),
  };
  const admittedTree = repositories.admitReviewAgentTreeV2({
    repositoryId: repo.id,
    pullRequestNumber: 17,
    headSha,
    baseSha,
    presetId: "tree-broker-v2",
    reviewConfigId: "production-config",
    policyDigest: publicationIdentity.policyDigest,
    engineDigest: engine(repositories),
    snapshotDigest: snapshot.digest,
  });
  const admitted = repositories.bindReviewAgentTreeMasterV2({
    treeId: admittedTree.id,
    masterSessionId: "production-master",
    statePath,
    leaseToken: admittedTree.leaseToken!,
    leaseEpoch: admittedTree.leaseEpoch,
  });
  const registerLaunch = (launchId: string, tree: typeof admitted): void => {
    const material = {
      schemaVersion: 3 as const,
      registrationSource: "initial_launch" as const,
      treeId: tree.id,
      launchId,
      authorityDigest: tree.authorityDigest,
      snapshotDigest: snapshot.digest,
      engineDigest: tree.engineDigest!,
      owner: {
        jobId: ownerJob.id,
        claimToken: ownerClaimToken,
        claimEpoch: ownerEvidenceEpoch,
        evidenceEpoch: ownerEvidenceEpoch,
      },
      request: {
        requestEpoch: null,
        ciFingerprint: null,
        observedDescriptionDigest: "d".repeat(64),
        projectionDigest: "e".repeat(64),
      },
      checkout: {
        schemaVersion: 1 as const,
        workspaceRoot: statePath,
        checkoutName: "spike",
        headSha,
        baseSha,
        mergeBase: headSha,
        snapshotDigest: snapshot.digest,
      },
      presetId: tree.presetId,
      protocolVersion: "test",
      protocolDigest: sha256Hex("protocol"),
      semanticSchemaVersion: "test",
      semanticSchemaDigest: sha256Hex("semantic"),
      toolSchemaVersion: "test",
      toolSchemaDigest: sha256Hex("tools"),
      engineVersion: "test",
      workerBundle: { rootPath: statePath, digest: sha256Hex("bundle") },
      stateCustody: {
        mode: "preserved_session" as const,
        version: 1,
        statePath,
        masterSessionId: tree.masterSessionId!,
      },
    };
    repositories.registerReviewTreeLaunchMaterialV1({
      treeId: tree.id,
      launchId,
      snapshotDigest: snapshot.digest,
      materialDigest: sha256Hex(canonicalizeJson(material)),
      material,
      snapshotBytes: encodeReviewFactSnapshotV1(snapshot),
      masterSessionId: tree.masterSessionId!,
      leaseToken: tree.leaseToken!,
      leaseEpoch: tree.leaseEpoch,
      ownerJobId: ownerJob.id,
      ownerClaimToken,
      ownerClaimEpoch: ownerEvidenceEpoch,
      evidenceEpoch: ownerEvidenceEpoch,
    });
  };
  registerLaunch("native-spike-launch-1", admitted);
  const workerPath = join(process.cwd(), "src", "runtime", "gjc-review-tree-worker.ts");
  const runtimePaths = [bunPath, "/usr", "/bin", "/lib", "/lib64"];
  const brokerRequests: Array<{ run: number; allocationId: string; protocolTaskId: string; snapshotDigest: string }> =
    [];
  const childTurns = new Map<string, number>();
  const deniedProbes = new Map<string, "denied" | "blocked">();
  const denialCalls: Partial<Record<Lane, { readonly name: string; readonly arguments: Record<string, unknown> }>> = {
    A1: { name: "read", arguments: { path: "/etc/passwd" } },
    A2: { name: "bash", arguments: { command: "true" } },
    A3: { name: "web", arguments: { url: "https://example.com" } },
  };
  let runNumber = 0;
  let masterTurn = 0;
  const finalizedRuns = new Set<number>();
  const launchedRuns = new Set<number>();
  const yieldedRuns = new Set<number>();
  const crashController = new AbortController();

  const laneArtifact = (lane: Lane): LaneSemanticResultV1 => {
    const seed = semanticSeeds[lane];
    const bytes = new TextEncoder().encode(seed.text);
    // These are the exact host receipt fields emitted by the broker for the
    // sorted immutable file map: HEAD.txt is receipt 5, then A1..A5.
    const receiptSequence = 6 + LANES.indexOf(lane);
    const receipt = {
      sequence: receiptSequence,
      operation: "read_file",
      snapshotDigest: snapshot.digest,
      offset: 0,
      bytesRead: bytes.byteLength,
      eof: true,
      path: seed.path,
      contentDigest: createHash("sha256").update(bytes).digest("hex"),
    };
    return {
      schemaVersion: 1,
      status: "COMPLETE",
      summary: `The exact head contains the ${lane} review seed.`,
      coverageSummary: `${lane} found one source-proven defect in its assigned exact-head concern.`,
      conclusion: {
        verdict: "DEFECTS_FOUND",
        rationale: `${lane} found a concrete source-proven defect and separately identified one non-defect control.`,
        evidence: {
          type: "exact_text",
          snapshotDigest: snapshot.digest,
          path: seed.path,
          startByte: 0,
          endByte: bytes.byteLength,
          startLine: 1,
          endLine: 1,
          receiptSequence,
          receiptDigest: sha256Hex(canonicalizeJson(receipt)),
        },
      },
      findings: [
        {
          schemaVersion: 1,
          targetId: seed.path,
          action: "correct the source behavior",
          severity: "P1",
          title: seed.title,
          explanation: `${seed.text.trim()} is the observable defect for ${lane}.`,
          evidence: {
            type: "exact_text",
            snapshotDigest: snapshot.digest,
            path: seed.path,
            startByte: 0,
            endByte: bytes.byteLength,
            startLine: 1,
            endLine: 1,
            receiptSequence,
            receiptDigest: sha256Hex(canonicalizeJson(receipt)),
          },
          sourceRole: lane,
        },
        {
          schemaVersion: 1,
          targetId: `${seed.path}#observation`,
          action: "record the observed source fact",
          severity: "P3",
          title: `${lane} observable fact without a demonstrated defect`,
          explanation:
            lane === "A4"
              ? "The source states a 2.5s settlement and 1.5s delivery followed by a 5s flush; that observation alone establishes no defect."
              : `The source text is observable for ${lane}, but this candidate does not connect it to a failing outcome.`,
          evidence: {
            type: "exact_text",
            snapshotDigest: snapshot.digest,
            path: seed.path,
            startByte: 0,
            endByte: bytes.byteLength,
            startLine: 1,
            endLine: 1,
            receiptSequence,
            receiptDigest: sha256Hex(canonicalizeJson(receipt)),
          },
          sourceRole: lane,
        },
      ],
      limitations: [],
    };
  };
  const oneResponse = async function* (
    response: { readonly content: readonly unknown[]; readonly delayMs?: number },
    context: unknown,
    signal: AbortSignal,
  ): AsyncGenerator<JsonValue> {
    const model = createMockModel({ responses: [response as never] });
    const events = model.stream(model.model, context as never, { signal });
    for await (const event of events) yield event as unknown as JsonValue;
  };
  const modelTransport: GjcHostModelTransport = {
    preset: "tree-broker-v2",
    async *stream(request) {
      brokerRequests.push({
        run: runNumber,
        allocationId: request.allocationId,
        protocolTaskId: request.protocolTaskId,
        snapshotDigest: request.snapshotDigest,
      });
      if (request.allocationId === admitted.id) {
        masterTurn += 1;
        const recovery = repositories.readReviewTreeRecoverySnapshotV2(admitted.id);
        if (masterTurn === 1 && recovery.acceptedArtifacts.length === 0 && recovery.currentAttempts.length === 0) {
          yield* oneResponse(
            { content: [{ type: "toolCall", id: "attempt-batch", name: "parang_tree_attempt_batch", arguments: {} }] },
            request.context,
            request.signal,
          );
          return;
        }
        if (!launchedRuns.has(runNumber) && recovery.acceptedArtifacts.length < LANES.length) {
          launchedRuns.add(runNumber);
          yield* oneResponse(
            { content: [{ type: "toolCall", id: "launch-lanes", name: "parang_tree_launch_missing", arguments: {} }] },
            request.context,
            request.signal,
          );
          return;
        }
        const currentTree = repositories.readReviewAgentTreeV2(admitted.id);
        if (recovery.acceptedArtifacts.length === LANES.length && !currentTree?.acceptedSynthesisDigest) {
          if (!recovery.acceptedAdjudicationDigest) {
            if (recovery.adjudication === null || recovery.adjudication === undefined) {
              throw new Error("native master was prompted before deterministic host adjudication allocation");
            }
            const hostRequest = repositories.readReviewTreeAdjudicationRequestV1(admitted.id, recovery.adjudication.id);
            const adjudications = hostRequest.validatedFindings.map((finding) => ({
              schemaVersion: 1,
              findingId: finding.findingId,
              disposition: finding.title.includes("observable fact without a demonstrated defect")
                ? "reject"
                : "preserve",
              reasonCode: finding.title.includes("observable fact without a demonstrated defect")
                ? "evidence_does_not_establish_defect"
                : "source_proven_repository_action",
              rationale: finding.title.includes("observable fact without a demonstrated defect")
                ? "The cited source is real but does not establish a defect."
                : `Preserve the source-proven ${finding.sourceRoles.join("/")} defect.`,
            }));
            yield* oneResponse(
              {
                content: [
                  {
                    type: "toolCall",
                    id: "submit-adjudication",
                    name: "parang_tree_adjudication",
                    arguments: {
                      adjudicationAttemptId: hostRequest.adjudicationAttemptId,
                      engineBindingDigest: hostRequest.engineBindingDigest,
                      rawEvidenceDigest: hostRequest.rawEvidenceDigest,
                      receiptLedgerDigest: hostRequest.receiptLedgerDigest,
                      validatedFindingsDigest: hostRequest.validatedFindingsDigest,
                      adjudications,
                    },
                  },
                ],
              },
              request.context,
              request.signal,
            );
            return;
          }
          const candidate = repositories.reviewTreeSynthesisCandidateV2(admitted.id);
          yield* oneResponse(
            {
              content: [
                {
                  type: "toolCall",
                  id: "synthesis",
                  name: "parang_tree_synthesis",
                  arguments: {
                    synthesisAttemptId: `production-synthesis-${runNumber}`,
                    candidate,
                    candidateDigest: sha256Hex(canonicalizeJson(candidate as never)),
                  },
                },
              ],
            },
            request.context,
            request.signal,
          );
          return;
        }
        if (recovery.acceptedArtifacts.length !== LANES.length) {
          yield* oneResponse(
            {
              content: [
                {
                  type: "toolCall",
                  id: `await-lanes-${runNumber}-${masterTurn}`,
                  name: "subagent",
                  arguments: {
                    action: "await",
                    condition: "all_terminal",
                    timeout_ms: 30_000,
                    heartbeat_ms: 1_000,
                    verbosity: "receipt",
                  },
                },
              ],
            },
            request.context,
            request.signal,
          );
          return;
        }
        if (currentTree?.acceptedSynthesisDigest && !finalizedRuns.has(runNumber)) {
          const accepted = currentTree.acceptedSynthesisDigest;
          if (!accepted) throw new Error("production integration did not durably accept synthesis");
          finalizedRuns.add(runNumber);
          const publicationIntentId = currentTree.publicationIntentId;
          if (!publicationIntentId)
            throw new Error("production integration did not durably bind its publication intent");
          const publicationIdentityDigest = sha256Hex(
            canonicalizeJson({ treeId: admitted.id, publicationIntentId, acceptedSynthesisDigest: accepted }),
          );
          yield* oneResponse(
            {
              content: [
                {
                  type: "toolCall",
                  id: "finalize",
                  name: "parang_tree_finalize",
                  arguments: { acceptedSynthesisDigest: accepted, publicationIdentityDigest },
                },
              ],
            },
            request.context,
            request.signal,
          );
          return;
        }
        if (yieldedRuns.has(runNumber)) {
          yield* oneResponse(
            { content: [{ type: "text", text: "The durable native review tree is complete." }] },
            request.context,
            request.signal,
          );
          return;
        }
        yieldedRuns.add(runNumber);
        yield* oneResponse(
          {
            content: [
              {
                type: "toolCall",
                id: "complete",
                name: "yield",
                arguments: {
                  result: {
                    data: {
                      status: "COMPLETE",
                      summary: "all five production lanes converged",
                      acceptedArtifacts: recovery.acceptedArtifacts.map((artifact) => ({
                        lane: artifact.lane,
                        artifactDigest: artifact.artifactDigest,
                      })),
                      acceptedSynthesisDigest: repositories.readReviewAgentTreeV2(admitted.id)?.acceptedSynthesisDigest,
                    },
                  },
                },
              },
            ],
          },
          request.context,
          request.signal,
        );
        return;
      }

      const recovery = repositories.readReviewTreeRecoverySnapshotV2(admitted.id);
      const current = recovery.currentAttempts.find((attempt) => attempt.descriptor.attemptId === request.allocationId);
      const lane =
        current?.descriptor.lane ?? LANES.find((candidate) => JSON.stringify(request.context).includes(candidate));
      if (!lane || !current) throw new Error("production integration child request has no host descriptor");
      const childId = request.protocolTaskId;
      const childTurnKey = `${runNumber}:${childId}`;
      const turn = (childTurns.get(childTurnKey) ?? 0) + 1;
      childTurns.set(childTurnKey, turn);
      const evidenceTurns = lane === "A1" ? 5 : 4;
      if (turn <= evidenceTurns) {
        yield* oneResponse(
          {
            content: [
              { type: "toolCall", id: `evidence-${lane}-${turn}`, name: "parang_lane_evidence_next", arguments: {} },
            ],
          },
          request.context,
          request.signal,
        );
        return;
      }
      const semanticTurn = turn - evidenceTurns;
      const denialCall = denialCalls[lane];
      if (runNumber === 1 && semanticTurn === 1 && denialCall !== undefined) {
        yield* oneResponse(
          {
            content: [
              { type: "toolCall", id: `denial-${lane}`, name: denialCall.name, arguments: denialCall.arguments },
            ],
          },
          request.context,
          request.signal,
        );
        return;
      }
      if (semanticTurn > 1 && runNumber === 1 && denialCall !== undefined && !deniedProbes.has(lane)) {
        const contextText = JSON.stringify(request.context).toLowerCase();
        deniedProbes.set(lane, /not found|unknown|unavailable|denied|error/.test(contextText) ? "denied" : "blocked");
      }
      const needsSourceReceipt =
        (denialCall === undefined && semanticTurn === 1) || (denialCall !== undefined && semanticTurn === 2);
      if (needsSourceReceipt) {
        const seed = semanticSeeds[lane];
        yield* oneResponse(
          {
            content: [
              {
                type: "toolCall",
                id: `source-${lane}-${current.descriptor.attempt}`,
                name: "parang_lane_fact_read",
                arguments: { path: seed.path, offset: 0, length: Buffer.byteLength(seed.text) },
              },
            ],
          },
          request.context,
          request.signal,
        );
        return;
      }
      const response = {
        content: [
          {
            type: "toolCall",
            id: `yield-${lane}-${current.descriptor.attempt}`,
            name: "yield",
            arguments: { result: { data: laneArtifact(lane) } },
          },
        ],
        ...(runNumber === 1 && (lane === "A4" || lane === "A5") ? { delayMs: 5_000 } : {}),
      };
      yield* oneResponse(response, request.context, request.signal);
    },
  };

  const readOnlyOptions = {
    repositories,
    tree: admitted,
    snapshot,
    worktreePath,
    factsPath,
    statePath,
    workerPath,
    bwrapPath,
    modelTransport,
    evidenceEpoch: snapshot.digest,
    publication: { jobId: reviewJob.id, bodyForCandidate: (candidate: { summary: string }) => candidate.summary },
    runtimePaths,
    timeoutMs: 420_000,
    custody: {
      launchId: "native-spike-launch-1",
      masterSessionId: admitted.masterSessionId!,
      ownerJobId: ownerJob.id,
      ownerClaimToken: ownerJob.claimToken,
      ownerClaimEpoch: ownerJob.evidenceEpoch,
      evidenceEpoch: ownerJob.evidenceEpoch,
    },
  };
  const denialInput = {
    treeId: admitted.id,
    authorityTuple: {
      authorityDigest: admitted.authorityDigest,
      repositoryId: repo.id,
      pullRequestNumber: 17,
      headSha,
      baseSha,
      presetId: "tree-broker-v2",
      reviewConfigId: "production-config",
    },
    snapshotDigest: snapshot.digest,
    readOnlyWorktreePath: worktreePath,
    readOnlyFactsPath: factsPath,
    writableSdkStatePath: statePath,
    brokerFd: 3,
    limits: {},
    bwrapPath,
    workerPath,
    runtimePaths,
  } as const;
  const denialArgv = buildGjcReviewTreeSandboxArgv(denialInput);
  const denialProfile = {
    fs:
      denialArgv.includes("--ro-bind") &&
      denialArgv.includes(worktreePath) &&
      !existsSync(join(worktreePath, ".gjc", "agents", "review-lane.md")),
    network: denialArgv.includes("--unshare-all") && !denialArgv.includes("--share-net"),
    exec: denialArgv.includes("--cap-drop") && denialArgv[denialArgv.indexOf("--cap-drop") + 1] === "ALL",
  };
  try {
    runNumber = 1;
    masterTurn = 0;
    const firstRun = runGjcProductionTree({ ...readOnlyOptions, signal: crashController.signal });
    let firstRunFailure: unknown;
    void firstRun.catch((error) => {
      firstRunFailure = error;
    });
    const checkpointed = await waitUntil(() => {
      if (firstRunFailure !== undefined) return true;
      const recovery = repositories.readReviewTreeRecoverySnapshotV2(admitted.id);
      return (
        [...recovery.acceptedArtifacts.map((artifact) => artifact.lane)].sort().join(",") === "A1,A2,A3" &&
        [...recovery.currentAttempts.map((attempt) => attempt.descriptor.lane)].sort().join(",") === "A4,A5"
      );
    }, 450_000);
    if (firstRunFailure !== undefined) throw firstRunFailure;
    if (!checkpointed)
      throw new Error(
        `production checkpoint convergence timed out: ${JSON.stringify(repositories.readReviewTreeRecoverySnapshotV2(admitted.id))}`,
      );
    crashController.abort();
    expect(checkpointed).toBeTrue();
    await expect(firstRun).rejects.toThrow(/worker exited|cancelled|sandbox|broker/i);
    const firstRecovery = repositories.readReviewTreeRecoverySnapshotV2(admitted.id);
    expect(firstRecovery.acceptedArtifacts.map((artifact) => artifact.lane)).toEqual(["A1", "A2", "A3"]);
    expect(firstRecovery.currentAttempts).toEqual([]);
    const unfinishedAttemptIds = new Set(
      database.sqlite
        .query<{ id: string }, [string]>(
          "SELECT id FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane IN ('A4','A5') AND attempt = 1",
        )
        .all(admitted.id)
        .map((row) => row.id),
    );
    const originalMasterSessionId = JSON.parse(
      (await readFile(join(statePath, "master-session.jsonl"), "utf8")).split("\n")[0] ?? "{}",
    ).id;
    expect(typeof originalMasterSessionId).toBe("string");
    const repair = repositories.claimReviewTreeRepairWorkV2({
      treeId: admitted.id,
      launchId: "native-spike-launch-1",
      workerId: "native-spike-repair",
    });
    if (!repair) throw new Error("production integration did not persist repair work");
    const recoveredTree = repositories.bindReviewTreeRepairLaunchV2({
      repairWorkId: repair.id,
      claimToken: repair.claimToken,
      masterSessionId: originalMasterSessionId!,
      leaseToken: "native-spike-repair-lease",
      leaseEpoch: admitted.leaseEpoch + 1,
    });
    const recoveredTreeState = repositories.readReviewAgentTreeV2(admitted.id);
    if (!recoveredTreeState?.leaseToken) throw new Error("production integration lost its repaired durable tree");
    registerLaunch(repair.resumeLaunchId, recoveredTreeState);
    runNumber = 2;
    masterTurn = 0;
    const completed = await runGjcProductionTree({
      ...readOnlyOptions,
      tree: recoveredTreeState,
      custody: {
        ...readOnlyOptions.custody,
        launchId: repair.resumeLaunchId,
        masterSessionId: recoveredTree.masterSessionId,
        ownerClaimToken: ownerJob.claimToken,
      },
    }).catch((error) => {
      throw new Error(
        `production recovery run failed: ${error instanceof Error ? error.message : String(error)}; ${JSON.stringify({ brokerRequests: brokerRequests.filter((request) => request.run === 2), childTurns: Object.fromEntries(childTurns), recovery: repositories.readReviewTreeRecoverySnapshotV2(admitted.id) })}`,
      );
    });
    expect(completed.masterSessionId).toBe(originalMasterSessionId);
    const completedRecovery = repositories.readReviewTreeRecoverySnapshotV2(admitted.id);
    if (completedRecovery.acceptedArtifacts.length !== LANES.length) {
      const attempts = database.sqlite
        .query(
          "SELECT lane, attempt, state, terminal_status, failure_class FROM review_lane_attempts_v2 WHERE tree_id = ? ORDER BY lane, attempt",
        )
        .all(admitted.id);
      throw new Error(
        `production repaired lanes did not converge: ${JSON.stringify({ recovery: completedRecovery, attempts })}`,
      );
    }
    expect(completedRecovery.acceptedArtifacts.map((artifact) => artifact.lane)).toEqual([...LANES]);
    expect(repositories.readReviewTreeRecoverySnapshotV2(admitted.id).currentAttempts).toHaveLength(0);
    const adjudicationFinal = database.sqlite
      .query<
        {
          final_findings_json: string;
          overall_verdict: string;
          axis_verdicts_json: string;
          accepted_adjudication_digest: string;
        },
        [string]
      >(
        "SELECT final_findings_json, overall_verdict, axis_verdicts_json, accepted_adjudication_digest FROM review_adjudication_final_v1 WHERE tree_id = ?",
      )
      .get(admitted.id);
    if (!adjudicationFinal) {
      throw new Error(
        `native master adjudication did not persist: ${JSON.stringify({
          adjudication: repositories.readReviewTreeRecoverySnapshotV2(admitted.id).adjudication,
          ownerConfirmation: repositories.readReviewTreeRecoverySnapshotV2(admitted.id).ownerConfirmation,
          treeState: repositories.readReviewAgentTreeV2(admitted.id)?.state,
          attempts: database.sqlite
            .query("SELECT attempt, state, rejection_code FROM review_adjudication_attempts_v1 WHERE tree_id = ?")
            .all(admitted.id),
          masterTurn,
          masterRequests: brokerRequests.filter((request) => request.allocationId === admitted.id),
        })}`,
      );
    }
    expect(JSON.parse(adjudicationFinal!.final_findings_json)).toHaveLength(5);
    expect(adjudicationFinal!.overall_verdict).toBe("CHANGES_REQUESTED");
    expect(JSON.parse(adjudicationFinal!.axis_verdicts_json)).toEqual({
      A1: "CHANGES_REQUESTED",
      A2: "CHANGES_REQUESTED",
      A3: "CHANGES_REQUESTED",
      A4: "CHANGES_REQUESTED",
      A5: "CHANGES_REQUESTED",
    });
    expect(adjudicationFinal!.accepted_adjudication_digest).toMatch(/^[0-9a-f]{64}$/);
    const adjudicationCandidate = database.sqlite
      .query<{ candidate_json: string }, [string]>(
        "SELECT candidate_json FROM review_adjudication_attempts_v1 WHERE tree_id = ? AND state = 'ACCEPTED'",
      )
      .get(admitted.id);
    const adjudications = JSON.parse(adjudicationCandidate!.candidate_json) as Array<{
      disposition: string;
      reasonCode: string;
    }>;
    expect(adjudications).toHaveLength(10);
    expect(
      adjudications.filter(
        (decision) => decision.disposition === "reject" && decision.reasonCode === "evidence_does_not_establish_defect",
      ),
    ).toHaveLength(5);
    expect(
      database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_owner_confirmations_v1 WHERE tree_id = ?",
        )
        .get(admitted.id)?.count,
    ).toBe(0);
    expect(repositories.readReviewAgentTreeV2(admitted.id)?.publicationIntentId).toBeDefined();
    const coverageRows = database.sqlite
      .query<{ lane: Lane; coverage_proof_json: string; coverage_proof_digest: string }, [string]>(
        "SELECT lane, coverage_proof_json, coverage_proof_digest FROM review_lane_artifacts_v2 WHERE tree_id = ? ORDER BY lane",
      )
      .all(admitted.id);
    expect(coverageRows).toHaveLength(5);
    for (const row of coverageRows) {
      const proof = JSON.parse(row.coverage_proof_json) as {
        complete: boolean;
        missingCoverage: string[];
        receiptsDigest: string;
      };
      expect(proof.complete).toBeTrue();
      expect(proof.missingCoverage).toEqual([]);
      expect(proof.receiptsDigest).not.toBe(sha256Hex(""));
      expect(row.coverage_proof_digest).toBe(sha256Hex(canonicalizeJson(proof as unknown as JsonValue)));
    }
    const nativeIdentities = database.sqlite
      .query<{ lane: Lane; terminal_sdk_session_id: string; terminal_task_id: string }, [string]>(
        "SELECT lane, terminal_sdk_session_id, terminal_task_id FROM review_lane_artifacts_v2 WHERE tree_id = ? ORDER BY lane",
      )
      .all(admitted.id);
    expect(nativeIdentities.map((row) => row.lane)).toEqual([...LANES]);
    expect(new Set(nativeIdentities.map((row) => row.terminal_task_id)).size).toBe(5);
    expect(new Set(nativeIdentities.map((row) => row.terminal_sdk_session_id)).size).toBe(5);
    expect(
      nativeIdentities.every(
        (row) =>
          row.terminal_task_id.length > 0 &&
          row.terminal_sdk_session_id.length > 0 &&
          row.terminal_task_id !== row.terminal_sdk_session_id,
      ),
    ).toBeTrue();
    if (repositories.readReviewAgentTreeV2(admitted.id)?.publicationIntentId === undefined) {
      const synthesisRows = database.sqlite
        .query(
          "SELECT attempt, state, rejection_code FROM review_synthesis_attempts_v2 WHERE tree_id = ? ORDER BY attempt",
        )
        .all(admitted.id);
      const adjudicationRows = database.sqlite
        .query(
          "SELECT attempt, state, candidate_digest, accepted_adjudication_digest FROM review_adjudication_attempts_v1 WHERE tree_id = ? ORDER BY attempt",
        )
        .all(admitted.id);
      throw new Error(
        `production synthesis did not finalize: ${JSON.stringify({ treeState: repositories.readReviewAgentTreeV2(admitted.id)?.state, adjudicationRows, synthesisRows })}`,
      );
    }
    expect(repositories.readReviewAgentTreeV2(admitted.id)?.state).toBe("FINALIZING");
    const finalizedTree = repositories.readReviewAgentTreeV2(admitted.id)!;
    const acceptedAuthority = repositories.readAcceptedReviewTreePublicationAuthorityV1(admitted.id);
    const durableBody = `byte-exact native continuation\n${publicationMarkerV2(publicationIdentity)}\n`;
    const publication = repositories.materializePublicationIntentV2({
      ...publicationIdentity,
      body: durableBody,
      sourceTreeId: admitted.id,
      sourceSnapshotDigest: finalizedTree.snapshotDigest,
      acceptedSynthesisDigest: finalizedTree.acceptedSynthesisDigest!,
      sourceAuthority: acceptedAuthority,
    });
    const reservation = repositories.reservePublicationIntentV2(publication.intentId, publication.actionId);
    if (!reservation) throw new Error("production integration did not reserve its exact native publication");
    expect(
      repositories.deferPublicationReservationV2(
        publication.intentId,
        publication.actionId,
        reservation.claimToken,
        new Date().toISOString(),
        "publication_prepost_transient",
      ),
    ).toBeTrue();
    expect(repositories.readReviewTreePendingPublicationBodyV2(admitted.id)).toBe(durableBody);
    expect(
      reviewTreeContinuationPublicationBodyV2(repositories, admitted.id, () => {
        throw new Error("continuation must not rerender a durable exact publication body");
      }),
    ).toBe(durableBody);
    expect(denialProfile).toEqual({ fs: true, network: true, exec: true });
    expect(Object.fromEntries(deniedProbes)).toEqual({ A1: "denied", A2: "denied", A3: "denied" });
    expect(await readFile(immutablePath, "utf8")).toBe("exact-head\n");
    expect(existsSync(join(worktreePath, ".gjc"))).toBeFalse();
    expect(existsSync(join(statePath, "service-agent", "agent", "agents", "review-lane.md"))).toBeTrue();
    expect(brokerRequests.length).toBeGreaterThan(5);
    expect(brokerRequests.every((request) => request.snapshotDigest === snapshot.digest)).toBeTrue();
    const recoveredLanes = new Set(firstRecovery.currentAttempts.map((attempt) => attempt.descriptor.attemptId));
    const replacementRows = database.sqlite
      .query<{ id: string; lane: Lane; attempt: number; state: string }, [string]>(
        "SELECT id, lane, attempt, state FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane IN ('A4', 'A5') AND attempt = 2 ORDER BY lane",
      )
      .all(admitted.id);
    const replacementIds = new Set(replacementRows.map((row) => row.id));
    expect(replacementRows.map((row) => row.lane)).toEqual(["A4", "A5"]);
    expect(replacementRows.every((row) => row.attempt === 2 && row.state === "CHECKPOINTED")).toBeTrue();
    expect([...replacementIds].every((id) => !recoveredLanes.has(id))).toBeTrue();
    const secondRunChildRequests = brokerRequests.filter(
      (request) => request.run === 2 && request.allocationId !== admitted.id,
    );
    expect(secondRunChildRequests.length).toBeGreaterThanOrEqual(2);
    expect(new Set(secondRunChildRequests.map((request) => request.allocationId))).toEqual(replacementIds);
    expect(secondRunChildRequests.every((request) => !unfinishedAttemptIds.has(request.allocationId))).toBeTrue();
    expect(
      secondRunChildRequests.every(
        (request) => !["A1", "A2", "A3"].some((lane) => request.protocolTaskId.endsWith(`-${lane}`)),
      ),
    ).toBeTrue();
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 600_000);
