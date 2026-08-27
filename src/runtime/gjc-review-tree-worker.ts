import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, read, readSync, writeSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import type { Api, Model } from "@gajae-code/ai/core";
import { z } from "zod";
import { createAgentSession, Settings } from "@gajae-code/coding-agent/sdk";
import { AgentRegistry, type AgentRef, type RegisterInput } from "@gajae-code/coding-agent/registry/agent-registry";
import { kNoAuth, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL, type SubagentProgressPayload } from "@gajae-code/coding-agent/task";
import { discoverAgents } from "@gajae-code/coding-agent/task/discovery";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import type { ToolDefinition } from "@gajae-code/coding-agent/extensibility/extensions/types";
import { setProjectDir } from "@gajae-code/utils/dirs";
import {
  GjcReviewTreeProtocolV2,
  ReviewTreeProtocolSequencerV2,
  parseReviewTreeFrameV2,
  type ReviewTreeFrameV2,
  type ReviewTreeLaneV2,
  type ReviewTreeModelEventFrameV2,
  type ReviewTreeModelEndFrameV2,
  type TreeProtocolLimitsV2,
} from "../providers/gjc-review-tree-protocol.js";
import { installGjcReviewSeccompFilter } from "../providers/gjc-review-seccomp.js";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { REVIEW_TREE_LANES_V2, type AttemptDescriptorV2, type LaneArtifactV2, type ReviewTreeSynthesisCandidateV2, type TreeRecoverySnapshotV2 } from "../storage/repository-types.js";
import { GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2, GJC_REVIEW_MASTER_SYNTHESIS_PROMPT_V2, GJC_REVIEW_MASTER_TASK_PROMPT_V2, gjcReviewMasterLanePrompt } from "./gjc-review-master-prompt.js";

export interface GjcReviewTreeWorkerOptions {
  readonly treeId: string;
  readonly snapshotDigest: string;
  readonly authorityDigest: string;
  readonly brokerFd?: number;
  readonly connectionId?: string;
  readonly connectionEpoch?: number;
  readonly worktreePath?: string;
  readonly factsPath?: string;
  readonly sdkStatePath?: string;
  readonly masterSessionFile?: string;
  readonly agentId?: string;
  readonly agentRegistry?: AgentRegistry;
  readonly preset?: string;
  readonly task?: string;
  readonly limits?: Partial<TreeProtocolLimitsV2>;
  readonly installSeccomp?: boolean;
}

export interface GjcReviewTreeWorkerResult {
  readonly treeId: string;
  readonly masterSessionId: string;
  readonly masterSessionFile: string;
  readonly masterTaskId?: string;
  readonly statePath: string;
}

const DEFAULT_TASK = "Coordinate the exact-head review tree. Launch one native child for each of A1, A2, A3, A4, and A5, await each independently, retry only host-permitted failed or inconclusive attempts, checkpoint every terminal artifact, and submit synthesis only after all five accepted COMPLETE artifacts are present.";
const fdRetryWait = new Int32Array(new SharedArrayBuffer(4));
export const GJC_REVIEW_TREE_LANE_AGENT_NAME_V2 = "review-lane";
export const GJC_REVIEW_TREE_SDK_PIN_V2 = "@gajae-code/coding-agent@0.14.0";
/** Dedicated writable SDK-state scope used for service-owned agent discovery. */
export const GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2 = "service-agent";

/** Closed schemas are passed to the SDK rather than relying on prompt-only output rules. */
export const GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2 = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    schemaVersion: { type: "integer", const: 2 },
    treeId: { type: "string", minLength: 1 },
    lane: { type: "string", enum: [...REVIEW_TREE_LANES_V2] },
    status: { type: "string", enum: ["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"] },
    attempt: { type: "integer", minimum: 1 },
    failureClass: { type: "string" },
    snapshotDigest: { type: "string", minLength: 64, maxLength: 64 },
    outputDigest: { type: "string", minLength: 1 },
    summary: { type: "string", minLength: 1, maxLength: 4_000 },
    coverageSummary: { type: "string", minLength: 1, maxLength: 180 },
    findings: { type: "array", maxItems: 25, items: { type: "object", additionalProperties: false, properties: { priority: { type: "string", enum: ["P0", "P1", "P2", "P3"] }, text: { type: "string", minLength: 1, maxLength: 4_000 } }, required: ["priority", "text"] } },
    limitations: { type: "array", items: { type: "string" } },
    coverageProof: { type: "object", additionalProperties: false, properties: { complete: { type: "boolean" }, missingCoverage: { type: "array", items: { type: "string" } }, receiptsDigest: { type: "string" } }, required: ["complete", "missingCoverage"] },
    coverageProofDigest: { type: "string", minLength: 1 },
    ircDigest: { type: "string", minLength: 1 },
    terminalSdkSessionId: { type: "string", minLength: 1 },
    terminalTaskId: { type: "string", minLength: 1 },
  },
  required: ["schemaVersion", "treeId", "lane", "status", "attempt", "snapshotDigest", "outputDigest", "summary", "coverageSummary", "findings", "limitations", "coverageProof", "coverageProofDigest", "ircDigest", "terminalSdkSessionId", "terminalTaskId"],
});

export const GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2 = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["COMPLETE", "INCONCLUSIVE", "FAILED"] },
    summary: { type: "string", minLength: 1 },
    acceptedArtifacts: { type: "array", maxItems: 5, items: { type: "object", additionalProperties: false, properties: { lane: { type: "string", enum: [...REVIEW_TREE_LANES_V2] }, artifactDigest: { type: "string", minLength: 64, maxLength: 64 } }, required: ["lane", "artifactDigest"] } },
    synthesisAttemptId: { type: "string" },
    acceptedSynthesisDigest: { type: "string" },
  },
  required: ["status", "summary"],
});

export const GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2: ReviewTreeSynthesisCandidateV2 = {
  summary: "Host-compose this synthesis from the five canonical COMPLETE artifacts.",
  findings: [],
  limitations: [],
  coverage: { A1: "host", A2: "host", A3: "host", A4: "host", A5: "host" },
  axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
  evidenceDigest: "0".repeat(64),
};

const laneArtifactSchemaV2 = z.object({
  schemaVersion: z.literal(2),
  treeId: z.string().min(1),
  lane: z.enum(["A1", "A2", "A3", "A4", "A5"]),
  attempt: z.number().int().min(1),
  status: z.enum(["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"]),
  failureClass: z.string().min(1).max(128).optional(),
  snapshotDigest: z.string().length(64),
  outputDigest: z.string().length(64),
  summary: z.string().min(1).max(4_000),
  coverageSummary: z.string().min(1).max(180),
  findings: z.array(z.object({ priority: z.enum(["P0", "P1", "P2", "P3"]), text: z.string().min(1).max(4_000) }).strict()).max(25),
  limitations: z.array(z.string().max(1_000)).max(25),
  coverageProof: z.object({ complete: z.boolean(), missingCoverage: z.array(z.string().max(1_000)).max(25), receiptsDigest: z.string().length(64).optional() }).strict(),
  coverageProofDigest: z.string().length(64),
  ircDigest: z.string().length(64),
  terminalSdkSessionId: z.string().min(1),
  terminalTaskId: z.string().min(1),
}).strict();

export type GjcReviewTreeNativeYieldRecordV2 = Readonly<{
  lane: ReviewTreeLaneV2;
  attemptId: string;
  descriptorDigest: string;
  childSessionId: string;
  taskId: string;
  artifactDigest: string;
  artifact: LaneArtifactV2;
  checkpointed: boolean;
}>;

function recordObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("native child progress is not an object");
  return value as Record<string, unknown>;
}

function nativeChildLane(childId: string): ReviewTreeLaneV2 {
  const match = /(?:^|-)(A[1-5])$/.exec(childId);
  if (!match) throw new Error(`native review child id ${childId} is not lane-bound`);
  return match[1] as ReviewTreeLaneV2;
}

/** Validate one terminal public-SDK progress snapshot without reading text or artifacts. */
export function validateGjcReviewTreeNativeProgressYieldV2(progressValue: unknown, descriptor: AttemptDescriptorV2, expectedChildId?: string): LaneArtifactV2 {
  const progress = recordObject(progressValue);
  if (progress.status !== "completed") throw new Error("native child terminal progress is not completed");
  if (progress.agent !== GJC_REVIEW_TREE_LANE_AGENT_NAME_V2 || !["project", "user"].includes(String(progress.agentSource))) throw new Error("native child progress is not the service-owned review-lane agent");
  const childId = typeof progress.id === "string" ? progress.id : "";
  if (childId.length === 0 || (expectedChildId !== undefined && childId !== expectedChildId)) throw new Error("native child progress identity is missing or overridden");
  const lane = nativeChildLane(childId);
  if (lane !== descriptor.lane) throw new Error(`native child progress lane ${lane} does not match host lane ${descriptor.lane}`);
  const extracted = recordObject(progress.extractedToolData);
  const yields = extracted.yield;
  if (!Array.isArray(yields) || yields.length !== 1) throw new Error("native child must have exactly one extracted yield");
  const yieldValue = recordObject(yields[0]);
  if (Object.keys(yieldValue).sort().join(",") !== "data,error,status" || yieldValue.status !== "success" || yieldValue.error !== undefined || !Object.hasOwn(yieldValue, "data")) throw new Error("native child yield is not exactly one successful structured {data,status,error} result");
  const artifactInput = { ...recordObject(yieldValue.data) };
  if (artifactInput.failureClass === "") delete artifactInput.failureClass;
  for (const key of ["outputDigest", "coverageProofDigest", "ircDigest"] as const) {
    const value = artifactInput[key];
    if (typeof value === "string" && !/^[0-9a-f]{64}$/.test(value)) artifactInput[key] = sha256Hex(value);
  }
  const coverageProof = artifactInput.coverageProof;
  if (coverageProof !== null && typeof coverageProof === "object" && !Array.isArray(coverageProof)) {
    const normalizedCoverage = { ...(coverageProof as Record<string, unknown>) };
    if (typeof normalizedCoverage.receiptsDigest === "string" && !/^[0-9a-f]{64}$/.test(normalizedCoverage.receiptsDigest)) normalizedCoverage.receiptsDigest = sha256Hex(normalizedCoverage.receiptsDigest);
    artifactInput.coverageProof = normalizedCoverage;
  }
  const artifact = laneArtifactSchemaV2.parse(artifactInput) as LaneArtifactV2;
  if (artifact.treeId !== descriptor.treeAuthorityId || artifact.lane !== descriptor.lane || artifact.attempt !== descriptor.attempt || artifact.snapshotDigest !== descriptor.snapshotDigest) throw new Error("native child artifact identity does not match its host AttemptDescriptorV2");
  if (artifact.terminalSdkSessionId !== childId || artifact.terminalTaskId !== childId) throw new Error("native child artifact terminal session/task identity is foreign");
  return artifact;
}

export function assertGjcReviewTreeCompleteCustodyV2(records: readonly GjcReviewTreeNativeYieldRecordV2[], recoveredAcceptedLanes: readonly ReviewTreeLaneV2[] = []): void {
  const recovered = new Set(recoveredAcceptedLanes);
  for (const lane of REVIEW_TREE_LANES_V2) {
    const laneRecords = records.filter(candidate => candidate.lane === lane && candidate.artifact.lane === lane && candidate.artifact.status === "COMPLETE");
    if (laneRecords.length > 1) throw new Error(`native lane ${lane} has duplicate COMPLETE outputs`);
    const record = laneRecords[0];
    if (record !== undefined) {
      if (!record.checkpointed) throw new Error(`native lane ${lane} reached COMPLETE before artifact acknowledgement`);
      continue;
    }
    if (!recovered.has(lane)) throw new Error(`native lane ${lane} has no checkpointed COMPLETE artifact`);
  }
}

/**
 * Service-owned agent definition. The production launcher installs these exact
 * bytes below the writable SDK state root before the SDK is started; the worker
 * verifies the file and rejects mutable or conflicting definitions.
 */
export const GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2 = `---
name: review-lane
description: Service-owned exact-head read-only review lane
tools: yield
model: parang/tree-broker-v2
output: ${JSON.stringify(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2)}
---
You are a service-owned exact-head review lane. Review only the immutable exact-head evidence embedded in the assignment, then call yield exactly once. Never use irc, bash, edit, write, read, search, find, task, subagent, web, or any other tool. Return exactly one typed result matching the supplied closed output schema; set terminalSdkSessionId and terminalTaskId to your native child id shown in the SDK identity context.
`;

class CredentiallessTreeModelRegistry extends ModelRegistry {
  constructor(authStorage: AuthStorage, modelsPath: string, private readonly brokerModel: Model<Api>) {
    super(authStorage, modelsPath);
  }
  override getAll(): Model<Api>[] { return [this.brokerModel]; }
  override getAvailable(): Model<Api>[] { return [this.brokerModel]; }
  override getAvailableForProfileActivation(): Model<Api>[] { return [this.brokerModel]; }
  override find(provider: string, modelId: string): Model<Api> | undefined { return provider === this.brokerModel.provider && modelId === this.brokerModel.id ? this.brokerModel : undefined; }
  override async getApiKey(model: Model<Api>): Promise<string | undefined> { return model.provider === this.brokerModel.provider && model.id === this.brokerModel.id ? kNoAuth : super.getApiKey(model); }
  override async getApiKeyForProvider(provider: string): Promise<string | undefined> { return provider === this.brokerModel.provider ? kNoAuth : super.getApiKeyForProvider(provider); }
  override hasConfiguredAuth(model: Model<Api>): boolean { return model.provider === this.brokerModel.provider && model.id === this.brokerModel.id; }
  override isCredentiallessProvider(provider: string): boolean { return provider === this.brokerModel.provider || super.isCredentiallessProvider(provider); }
}

function retryIo<T>(operation: () => T): T {
  for (;;) {
    try { return operation(); } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EAGAIN") throw error;
      Atomics.wait(fdRetryWait, 0, 0, 1);
    }
  }
}
function readFrame(fd: number, maxBytes: number): Uint8Array {
  const header = Buffer.alloc(4);
  for (let offset = 0; offset < 4;) {
    const count = retryIo(() => readSync(fd, header, offset, 4 - offset, null));
    if (count <= 0) throw new Error("review tree host closed the broker before a frame header");
    offset += count;
  }
  const size = header.readUInt32BE(0);
  if (size > maxBytes - 4) throw new Error("review tree host sent an oversized frame");
  const frame = Buffer.alloc(size + 4); header.copy(frame);
  for (let offset = 4; offset < frame.length;) {
    const count = retryIo(() => readSync(fd, frame, offset, frame.length - offset, null));
    if (count <= 0) throw new Error("review tree host closed the broker during a frame");
    offset += count;
  }
  return frame;
}
function writeFrame(fd: number, frame: Uint8Array): void {
  for (let offset = 0; offset < frame.byteLength;) {
    const count = retryIo(() => writeSync(fd, frame, offset, frame.byteLength - offset, null));
    if (count <= 0) throw new Error("review tree host closed the broker while writing");
    offset += count;
  }
}
const readAsync = promisify(read);
async function readFrameAsync(fd: number, maxBytes: number): Promise<Uint8Array> {
  const header = Buffer.alloc(4);
  for (let offset = 0; offset < header.length;) {
    try {
      const result = await readAsync(fd, header, offset, header.length - offset, null);
      if (result.bytesRead <= 0) throw new Error("review tree host closed the broker");
      offset += result.bytesRead;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") { await Bun.sleep(1); continue; }
      throw error;
    }
  }
  const size = header.readUInt32BE(0);
  if (size > maxBytes - 4) throw new Error("review tree host sent an oversized frame");
  const frame = Buffer.alloc(size + 4);
  header.copy(frame);
  for (let offset = 4; offset < frame.length;) {
    try {
      const result = await readAsync(fd, frame, offset, frame.length - offset, null);
      if (result.bytesRead <= 0) throw new Error("review tree host closed during frame");
      offset += result.bytesRead;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") { await Bun.sleep(1); continue; }
      throw error;
    }
  }
  return frame;
}
function asJson(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("tree worker input must be an object");
  return value as Record<string, unknown>;
}
function workerOptionsFromArgv(argv: readonly string[]): GjcReviewTreeWorkerOptions {
  const [treeId, snapshotDigest, authorityDigest, fdText] = argv;
  if (!treeId || !snapshotDigest || !authorityDigest) throw new Error("tree worker requires tree, snapshot and authority identities");
  const brokerFd = fdText === undefined ? 3 : Number(fdText);
  if (!Number.isSafeInteger(brokerFd) || brokerFd !== 3) throw new Error("tree worker requires fd 3");
  return { treeId, snapshotDigest, authorityDigest, brokerFd, worktreePath: "/workspace", factsPath: "/facts", sdkStatePath: "/state", preset: "tree-broker-v2" };
}

async function verifyReviewLaneAgentDefinition(sdkStatePath: string): Promise<void> {
  for (const directory of [resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2), resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2, "agent"), resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2, "agent", "agents")]) {
    let directoryStats: ReturnType<typeof lstatSync>;
    try {
      directoryStats = lstatSync(directory);
    } catch {
      throw new Error("service-owned review-lane agent root is missing");
    }
    if (directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) {
      throw new Error("service-owned review-lane agent root is not an immutable directory");
    }
  }
  const path = resolve(sdkStatePath, GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2, "agent", "agents", "review-lane.md");
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch {
    throw new Error("service-owned review-lane definition is missing");
  }
  if (stats.isSymbolicLink() || !stats.isFile() || (stats.mode & 0o222) !== 0) {
    throw new Error("service-owned review-lane definition is not immutable");
  }
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch {
    throw new Error("service-owned review-lane definition cannot be read");
  }
  if (content !== GJC_REVIEW_TREE_LANE_AGENT_DEFINITION_V2) {
    throw new Error("service-owned review-lane definition conflicts with the fixed catalog");
  }
}

/**
 * The SDK's public task discovery resolves user agents from HOME/config-dir and
 * project agents from cwd.  Keep cwd pinned to the immutable worktree while
 * routing the user discovery scope to the dedicated writable state catalog.
 */
function configureServiceAgentDiscovery(sdkStatePath: string): () => void {
  const priorHome = process.env.HOME;
  const priorConfigDir = process.env.GJC_CONFIG_DIR;
  process.env.HOME = sdkStatePath;
  process.env.GJC_CONFIG_DIR = GJC_REVIEW_TREE_SERVICE_AGENT_CONFIG_DIR_V2;
  return () => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
    else process.env.GJC_CONFIG_DIR = priorConfigDir;
  };
}

function boundedContext(value: unknown): import("../contracts/canonical.js").JsonValue {
  const clone = JSON.parse(JSON.stringify(value, (_key, child) => child === undefined ? null : child)) as unknown;
  const walk = (node: unknown): import("../contracts/canonical.js").JsonValue => {
    if (node === null || typeof node === "string" || typeof node === "boolean") return node;
    if (typeof node === "number" && Number.isFinite(node)) return node;
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const result: Record<string, import("../contracts/canonical.js").JsonValue> = {};
      for (const [key, child] of Object.entries(node)) {
        if (["credential", "credentials", "token", "password", "secret", "authorization", "apiKey", "leaseToken", "statePath", "worktreePath", "factsPath", "databasePath"].includes(key)) throw new Error("tree worker context contains host authority");
        result[key] = walk(child);
      }
      return result;
    }
    throw new Error("tree worker context is not JSON");
  };
  return walk(clone);
}

function recoveryPromptContext(snapshot: TreeRecoverySnapshotV2 | undefined): string {
  if (snapshot === undefined) return "{}";
  const redacted = JSON.parse(JSON.stringify(snapshot, (key, value) => ["leaseToken", "statePath", "worktreePath", "factsPath", "databasePath"].includes(key) ? undefined : value)) as unknown;
  return canonicalizeJson(boundedContext(redacted));
}

async function loadCoverageAuthorities(): Promise<Readonly<Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>>> {
  const value = recordObject(JSON.parse(await readFile("/facts/coverage-authority.json", "utf8")) as unknown);
  const output = {} as Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>;
  for (const lane of REVIEW_TREE_LANES_V2) {
    const proof = recordObject(value[lane]);
    if (proof.complete !== true || !Array.isArray(proof.missingCoverage) || proof.missingCoverage.length !== 0 || typeof proof.receiptsDigest !== "string" || !/^[0-9a-f]{64}$/.test(proof.receiptsDigest)) throw new Error(`staged coverage authority for ${lane} is invalid`);
    output[lane] = Object.freeze({ complete: true, missingCoverage: Object.freeze([]), receiptsDigest: proof.receiptsDigest });
  }
  return Object.freeze(output);
}

/** Registry scope for one tree: the master can address children, but children
 * cannot discover or message siblings or agents from another tree. */
class TreeAgentRegistry extends AgentRegistry {
  readonly #masterId: string;
  readonly #wrappedChildren = new WeakSet<object>();
  #childSessionHook: ((id: string, session: Parameters<AgentRegistry["attachSession"]>[1]) => void) | undefined;

  constructor(masterId: string) {
    super();
    this.#masterId = masterId;
  }

  setChildSessionHook(hook: (id: string, session: Parameters<AgentRegistry["attachSession"]>[1]) => void): void {
    this.#childSessionHook = hook;
  }

  override register(input: RegisterInput): AgentRef {
    if (input.kind === "sub") {
      if (input.id === this.#masterId) { const { parentId: _parentId, ...master } = input; return super.register(master); }
      if (!/(?:^|-)(A[1-5])$/.test(input.id)) throw new Error(`tree registry rejects non-lane child identity ${input.id}:${input.displayName}`);
      return super.register({ ...input, parentId: this.#masterId });
    }
    const { parentId: _parentId, ...root } = input;
    return super.register(root);
  }

  override attachSession(id: string, session: Parameters<AgentRegistry["attachSession"]>[1], sessionFile?: string | null): void {
    if (id !== this.#masterId && !this.#wrappedChildren.has(session)) {
      const original = session.respondAsBackground.bind(session);
      session.respondAsBackground = async args => {
        if (args.from !== this.#masterId) throw new Error("lane-to-lane IRC is outside the tree registry scope");
        return original(args);
      };
      this.#wrappedChildren.add(session);
    }
    super.attachSession(id, session, sessionFile);
    if (id !== this.#masterId) this.#childSessionHook?.(id, session);
  }

  override listVisibleTo(id: string): AgentRef[] {
    const visible = super.listVisibleTo(id);
    return id === this.#masterId ? visible : visible.filter(ref => ref.id === this.#masterId);
  }
}

class TreeWorkerBridge {
  private readonly sequencer: ReviewTreeProtocolSequencerV2;
  private readonly pending = new Map<string, { readonly types: readonly string[]; readonly resolve: (frame: ReviewTreeFrameV2) => void; readonly reject: (error: Error) => void; readonly matcher?: (frame: ReviewTreeFrameV2) => boolean; readonly stream?: AssistantMessageEventStream }>();
  private readerStarted = false;
  private closed = false;
  private readonly outbound = new Map<string, number>();
  readonly snapshotDigest: string;
  private readonly descriptors = new Map<ReviewTreeLaneV2, AttemptDescriptorV2>();
  private readonly laneStates = new Map<ReviewTreeLaneV2, { readonly attemptId: string; state: string; artifactDigest?: string }>();
  private readonly retryPermits = new Map<string, { readonly permitId: string; readonly lane: ReviewTreeLaneV2; readonly priorAttemptId: string; readonly priorArtifactDigest: string }>();
  private readonly nativeYieldRecords = new Map<string, GjcReviewTreeNativeYieldRecordV2>();
  private readonly nativeYieldFailures = new Map<string, string>();
  private readonly nativeChildRoutes = new Map<string, { readonly lane: ReviewTreeLaneV2; readonly attemptId: string; readonly descriptorDigest: string; readonly taskId: string }>();
  private readonly recoveredAcceptedLanes = new Set<ReviewTreeLaneV2>();
  private readonly pendingHeartbeatCounters = new Map<number, number>();
  private launchMissingHandler?: () => Promise<unknown>;
  private recoverySnapshot?: TreeRecoverySnapshotV2;
  private synthesisAttemptCount = 0;
  private readonly authorityDigest: string;
  private readonly coverageAuthorities: Readonly<Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>>;
  constructor(private readonly fd: number, options: { readonly treeId: string; readonly authorityDigest: string; readonly snapshotDigest: string; readonly connectionId: string; readonly connectionEpoch: number; readonly limits: Partial<TreeProtocolLimitsV2>; readonly masterSessionId: string; readonly coverageAuthorities: Readonly<Record<ReviewTreeLaneV2, LaneArtifactV2["coverageProof"]>> }) {
    this.authorityDigest = options.authorityDigest;
    this.snapshotDigest = options.snapshotDigest;
    this.coverageAuthorities = options.coverageAuthorities;
    this.sequencer = new ReviewTreeProtocolSequencerV2({ treeAuthorityId: options.treeId, connectionId: options.connectionId, connectionEpoch: options.connectionEpoch, limits: options.limits, sdkMasterSessionId: options.masterSessionId });
    this.outbound.set("control", 2);
  }
  frameHeader(streamId: "master" | "control" | ReviewTreeLaneV2): { readonly version: 2; readonly treeAuthorityId: string; readonly connectionId: string; readonly connectionEpoch: number; readonly streamId: typeof streamId; readonly sequence: number; readonly sdkMasterSessionId: string } {
    const sequence = this.outbound.get(streamId) ?? 0;
    return { version: 2, treeAuthorityId: this.sequencer.options.treeAuthorityId, connectionId: this.sequencer.options.connectionId, connectionEpoch: this.sequencer.options.connectionEpoch, streamId, sequence, sdkMasterSessionId: this.sequencer.masterSessionId! };
  }
  sendFrame(frame: Record<string, unknown>): void {
    const streamId = String(frame.streamId);
    const next = this.outbound.get(streamId) ?? 0;
    const complete = { ...frame, sequence: typeof frame.sequence === "number" ? frame.sequence : next } as ReviewTreeFrameV2;
    const encoded = this.sequencer.send(complete);
    try { writeFrame(this.fd, encoded); }
    finally { this.sequencer.release(streamId, encoded.byteLength); }
    this.outbound.set(streamId, (complete.sequence ?? next) + 1);
  }
  startReader(): void {
    if (this.readerStarted) return;
    this.readerStarted = true;
    void this.readLoop();
  }
  acceptFrame(frame: Uint8Array): ReviewTreeFrameV2 {
    const accepted = this.sequencer.accept(frame);
    this.sequencer.release(accepted.streamId, frame.byteLength);
    return accepted;
  }
  registerDescriptor(descriptor: AttemptDescriptorV2): void {
    if (descriptor.treeAuthorityId !== this.sequencer.options.treeAuthorityId || descriptor.snapshotDigest !== this.snapshotDigest || !REVIEW_TREE_LANES_V2.includes(descriptor.lane)) throw new Error(`tree descriptor for ${descriptor.lane} is foreign to this exact tree`);
    const prior = this.descriptors.get(descriptor.lane);
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(descriptor)) {
      const permit = this.retryPermits.get(descriptor.attemptId);
      const laneState = this.laneStates.get(descriptor.lane);
      if (!permit || permit.lane !== descriptor.lane || permit.priorAttemptId !== prior.attemptId || laneState?.state !== "RETRYABLE") throw new Error(`tree descriptor for ${descriptor.lane} changed without a valid retry permit`);
      if (descriptor.attempt !== prior.attempt + 1 || permit.priorArtifactDigest !== laneState.artifactDigest) throw new Error(`tree retry descriptor for ${descriptor.lane} does not bind its retryable prior state`);
      this.laneStates.set(descriptor.lane, { attemptId: descriptor.attemptId, state: "ALLOCATED" });
    }
    this.descriptors.set(descriptor.lane, descriptor);
    if (!this.laneStates.has(descriptor.lane)) this.laneStates.set(descriptor.lane, { attemptId: descriptor.attemptId, state: "ALLOCATED" });
  }
  registerChildRoute(lane: ReviewTreeLaneV2, childSessionId: string, taskId: string): void {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor) throw new Error(`tree child ${lane} started before its host descriptor was granted`);
    const route = { lane, attemptId: descriptor.attemptId, childSessionId, taskId, descriptorDigest: descriptor.descriptorDigest };
    const priorRoute = [...this.nativeChildRoutes.values()].find(candidate => candidate.lane === lane);
    if (priorRoute !== undefined && priorRoute.attemptId !== descriptor.attemptId) this.sequencer.replaceStreamRoute(route);
    else this.sequencer.registerStreamRoute(route);
    for (const [priorChildId, candidate] of this.nativeChildRoutes) if (candidate.lane === lane && priorChildId !== childSessionId) this.nativeChildRoutes.delete(priorChildId);
    this.nativeChildRoutes.set(childSessionId, { lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, taskId });
  }
  descriptorFor(lane: ReviewTreeLaneV2): AttemptDescriptorV2 | undefined { return this.descriptors.get(lane); }
  missingLanes(): ReviewTreeLaneV2[] { return REVIEW_TREE_LANES_V2.filter(lane => !this.recoveredAcceptedLanes.has(lane) && this.descriptors.has(lane)); }
  setLaunchMissingHandler(handler: () => Promise<unknown>): void { this.launchMissingHandler = handler; }
  async launchMissing(): Promise<unknown> {
    if (this.launchMissingHandler === undefined) throw new Error("native child launcher is not initialized");
    return await this.launchMissingHandler();
  }
  async waitForCompleteCheckpoints(lanes: readonly ReviewTreeLaneV2[]): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const failure = this.nativeYieldFailure();
      if (failure !== undefined) throw new Error(`native tree typed output custody failed: ${failure}`);
      const records = [...this.nativeYieldRecords.values()];
      if (lanes.every(lane => records.some(record => record.lane === lane && record.artifact.status === "COMPLETE" && record.checkpointed))) return;
      await new Promise<void>(resolve => setTimeout(resolve, 20));
    }
    throw new Error("native child artifacts did not reach checkpointed COMPLETE state");
  }
  async requestHostComposedSynthesis(): Promise<{ readonly acceptedSynthesisDigest: string; readonly publicationIntentId: string }> {
    const synthesisAttemptId = randomUUID();
    const candidateDigest = sha256Hex(canonicalizeJson(GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2 as unknown as JsonValue));
    const response = await this.request({ ...this.frameHeader("master"), type: "synthesis_request", synthesisAttemptId, candidate: GJC_REVIEW_TREE_HOST_SYNTHESIS_REQUEST_V2, candidateDigest }, synthesisAttemptId, ["synthesis_ack", "synthesis_reject"], frame => (frame.type === "synthesis_ack" || frame.type === "synthesis_reject") && frame.synthesisAttemptId === synthesisAttemptId);
    if (response.type !== "synthesis_ack") throw new Error(`host-composed synthesis was rejected: ${response.type === "synthesis_reject" ? response.rejectCode : "unexpected_response"}`);
    const finalization = await this.request({ ...this.frameHeader("master"), type: "finalization_request", acceptedSynthesisDigest: response.acceptedSynthesisDigest, publicationIdentityDigest: "0".repeat(64) }, randomUUID(), "finalization_ack", frame => frame.type === "finalization_ack" && frame.acceptedSynthesisDigest === response.acceptedSynthesisDigest);
    if (finalization.type !== "finalization_ack" || finalization.state !== "FINALIZING" && finalization.state !== "COMPLETED") throw new Error("host finalization did not bind the accepted synthesis");
    return { acceptedSynthesisDigest: response.acceptedSynthesisDigest, publicationIntentId: response.publicationIntentId };
  }
  async readLaneEvidenceBundle(lane: ReviewTreeLaneV2): Promise<JsonValue> {
    const descriptor = this.descriptors.get(lane);
    const route = [...this.nativeChildRoutes.entries()].find(([, candidate]) => candidate.lane === lane && candidate.attemptId === descriptor?.attemptId);
    if (descriptor === undefined || route === undefined) throw new Error(`native lane ${lane} has no bound evidence route`);
    const [childSessionId, childRoute] = route;
    const readEvidence = async (operation: "manifest" | "read_diff" | "read_file" | "ci_summary" | "pr_metadata" | "intent_projection", path?: string, offset?: number, length?: number): Promise<ReviewTreeFrameV2> => {
      const requestId = randomUUID();
      return await this.request({ ...this.frameHeader(lane), type: "evidence_read", lane, attemptId: descriptor.attemptId, childSessionId, taskId: childRoute.taskId, descriptorDigest: descriptor.descriptorDigest, requestId, operation, ...(path === undefined ? {} : { path }), ...(offset === undefined ? {} : { offset }), ...(length === undefined ? {} : { length }) }, requestId, "evidence_result", frame => frame.type === "evidence_result" && frame.requestId === requestId);
    };
    const manifestFrame = await readEvidence("manifest");
    if (manifestFrame.type !== "evidence_result") throw new Error("lane manifest evidence response is invalid");
    const manifest = manifestFrame.value;
    const metadataFrame = await readEvidence("pr_metadata");
    const ciFrame = await readEvidence("ci_summary");
    const intentFrame = lane === "A1" ? await readEvidence("intent_projection") : undefined;
    const excerpts: string[] = [];
    let retainedBytes = 0;
    const retain = (label: string, value: JsonValue): void => {
      if (retainedBytes >= 80_000) return;
      const text = typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as Record<string, unknown>).text === "string" ? String((value as Record<string, unknown>).text) : canonicalizeJson(value);
      const bounded = text.slice(0, Math.max(0, 80_000 - retainedBytes));
      excerpts.push(`${label}\n${bounded}`);
      retainedBytes += bounded.length;
    };
    for (let offset = 0;; offset += 1_000_000) {
      const frame = await readEvidence("read_diff", undefined, offset, 1_000_000);
      if (frame.type !== "evidence_result") throw new Error("lane diff evidence response is invalid");
      retain(`diff@${offset}`, frame.value);
      if (frame.eof) break;
    }
    const paths = Array.isArray(manifest) ? manifest.flatMap(change => {
      if (change === null || typeof change !== "object" || Array.isArray(change)) return [];
      const path = (change as Record<string, unknown>).newPath;
      return typeof path === "string" ? [path] : [];
    }) : [];
    for (const path of paths) {
      for (let offset = 0;; offset += 1_000_000) {
        const frame = await readEvidence("read_file", path, offset, 1_000_000);
        if (frame.type !== "evidence_result") throw new Error("lane file evidence response is invalid");
        retain(`${path}@${offset}`, frame.value);
        if (frame.eof) break;
      }
    }
    return {
      lane,
      descriptor: descriptor as unknown as JsonValue,
      manifest,
      prMetadata: metadataFrame.type === "evidence_result" ? metadataFrame.value : null,
      ciSummary: ciFrame.type === "evidence_result" ? ciFrame.value : null,
      ...(intentFrame?.type === "evidence_result" ? { intentProjection: intentFrame.value } : {}),
      traversedFiles: paths.length,
      excerpts,
    };
  }
  captureNativeProgress(payloadValue: unknown): void {
    try {
      const payload = recordObject(payloadValue) as unknown as Partial<SubagentProgressPayload>;
      const progress = recordObject(payload.progress);
      if (progress.agent !== GJC_REVIEW_TREE_LANE_AGENT_NAME_V2) return;
      const childId = typeof progress.id === "string" ? progress.id : "";
      if (!childId || !["completed", "failed", "aborted"].includes(String(progress.status))) return;
      const key = childId || "missing-child-id";
      if (this.nativeYieldRecords.has(key) || this.nativeYieldFailures.has(key)) {
        this.nativeYieldFailures.set(key, "native child emitted duplicate terminal progress");
        return;
      }
      const lane = nativeChildLane(childId);
      const descriptor = this.descriptors.get(lane);
      if (!descriptor) throw new Error(`native child ${childId} has no host AttemptDescriptorV2`);
      const route = this.nativeChildRoutes.get(childId);
      if (!route || route.lane !== lane || route.attemptId !== descriptor.attemptId || route.descriptorDigest !== descriptor.descriptorDigest || route.taskId !== childId) throw new Error(`native child ${childId} is not bound to the current host AttemptDescriptorV2`);
      const proposedArtifact = validateGjcReviewTreeNativeProgressYieldV2(progress, descriptor, childId);
      const coverageProof = this.coverageAuthorities[lane];
      const artifact: LaneArtifactV2 = { ...proposedArtifact, coverageProof, coverageProofDigest: sha256Hex(canonicalizeJson(coverageProof as unknown as JsonValue)) };
      const artifactDigest = sha256Hex(canonicalizeJson(artifact as unknown as JsonValue));
      if ([...this.nativeYieldRecords.values()].some(record => record.lane === lane && record.attemptId === descriptor.attemptId)) throw new Error(`native lane ${lane} emitted duplicate output for attempt ${descriptor.attempt}`);
      this.nativeYieldRecords.set(key, { lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: childId, taskId: childId, artifactDigest, artifact, checkpointed: false });
      this.noteLifecycle({ lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "terminal", status: artifact.status, artifactDigest });
      this.sendFrame({ ...this.frameHeader("master"), type: "child_lifecycle", lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "terminal", childSessionId: childId, taskId: childId, status: artifact.status, artifactDigest });
      void this.request<ReviewTreeFrameV2>({ ...this.frameHeader("master"), type: "artifact_checkpoint", lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, checkpointKey: descriptor.checkpointKey, artifactDigest, artifact: boundedContext(artifact) }, randomUUID(), ["artifact_ack", "artifact_reject"], frame => (frame.type === "artifact_ack" || frame.type === "artifact_reject") && frame.lane === lane && frame.attemptId === descriptor.attemptId && frame.artifactDigest === artifactDigest).then((response) => {
        if (response.type !== "artifact_ack") throw new Error(`native child ${childId} artifact was rejected by host authority`);
        this.noteArtifact(lane, descriptor.attemptId, descriptor.descriptorDigest, artifactDigest, artifact.status);
        this.nativeYieldRecords.set(key, { lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: childId, taskId: childId, artifactDigest, artifact, checkpointed: true });
      }).catch((error) => this.nativeYieldFailures.set(key, error instanceof Error ? error.message : String(error)));
    } catch (error) {
      this.nativeYieldFailures.set("malformed-progress", error instanceof Error ? error.message : String(error));
    }
  }
  nativeYieldFailure(): string | undefined { return [...this.nativeYieldFailures.values()][0]; }
  assertNativeArtifactCheckpoint(lane: ReviewTreeLaneV2, attemptId: string, descriptorDigest: string, checkpointKey: string, artifact: LaneArtifactV2, artifactDigest: string): void {
    const failure = this.nativeYieldFailure();
    if (failure) throw new Error(`tree artifact checkpoint blocked by native typed output custody failure: ${failure}`);
    const descriptor = this.descriptors.get(lane);
    if (!descriptor || descriptor.attemptId !== attemptId || descriptor.descriptorDigest !== descriptorDigest || descriptor.checkpointKey !== checkpointKey) throw new Error(`tree artifact for ${lane} does not match its host AttemptDescriptorV2 checkpoint`);
    const record = [...this.nativeYieldRecords.values()].find(candidate => candidate.lane === lane && candidate.attemptId === attemptId);
    if (!record) throw new Error(`tree artifact for ${lane} has no validated public SDK progress yield`);
    if (record.artifactDigest !== artifactDigest || canonicalizeJson(record.artifact as unknown as JsonValue) !== canonicalizeJson(artifact as unknown as JsonValue)) throw new Error(`tree artifact for ${lane} overrides its validated public SDK progress yield`);
  }
  private markNativeArtifactCheckpointed(lane: ReviewTreeLaneV2, attemptId: string, artifactDigest: string): void {
    for (const [childId, record] of this.nativeYieldRecords) {
      if (record.lane === lane && record.attemptId === attemptId && record.artifactDigest === artifactDigest) this.nativeYieldRecords.set(childId, { ...record, checkpointed: true });
    }
  }
  assertNativeCompletion(): void {
    const failure = this.nativeYieldFailure();
    if (failure) throw new Error(`native tree typed output custody failed: ${failure}`);
    assertGjcReviewTreeCompleteCustodyV2([...this.nativeYieldRecords.values()], [...this.recoveredAcceptedLanes]);
  }
  acceptRecovery(snapshot: TreeRecoverySnapshotV2): void {
    if (snapshot.schemaVersion !== 2 || snapshot.tree.id !== this.sequencer.options.treeAuthorityId || snapshot.tree.authorityDigest !== this.authorityDigest || snapshot.tree.snapshotDigest !== this.snapshotDigest) throw new Error("tree recovery snapshot is foreign");
    const remainingKeys = Object.keys(snapshot.remainingAttempts).sort().join(",");
    if (remainingKeys !== [...REVIEW_TREE_LANES_V2].sort().join(",") || REVIEW_TREE_LANES_V2.some((lane) => !Number.isSafeInteger(snapshot.remainingAttempts[lane]) || snapshot.remainingAttempts[lane] < 0)) throw new Error("tree recovery attempt budgets are not the closed A1-A5 map");
    if (snapshot.synthesis !== null && (!Number.isSafeInteger(snapshot.synthesis.attempt) || snapshot.synthesis.attempt < 1 || snapshot.synthesis.attempt > 2)) throw new Error("tree recovery synthesis budget is invalid");
    if (snapshot.publication !== null && (snapshot.publication.intentId.length === 0 || snapshot.publication.actionKey.length === 0 || snapshot.publication.evidenceEpoch.length === 0 || snapshot.publication.state.length === 0)) throw new Error("tree recovery publication state is invalid");
    this.descriptors.clear();
    this.laneStates.clear();
    this.retryPermits.clear();
    this.nativeYieldRecords.clear();
    this.nativeYieldFailures.clear();
    this.nativeChildRoutes.clear();
    this.recoveredAcceptedLanes.clear();
    this.recoverySnapshot = snapshot;
    this.synthesisAttemptCount = snapshot.synthesis?.attempt ?? 0;
    const acceptedLanes = new Set<ReviewTreeLaneV2>();
    for (const artifact of snapshot.acceptedArtifacts) {
      if (!REVIEW_TREE_LANES_V2.includes(artifact.lane)) throw new Error("tree recovery contains a foreign accepted artifact lane");
      if (acceptedLanes.has(artifact.lane) || !/^[a-f0-9]{64}$/i.test(artifact.artifactDigest) || artifact.checkpointKey.length === 0 || artifact.childSessionId.length === 0 || artifact.taskId.length === 0) throw new Error("tree recovery contains an invalid or duplicate accepted artifact");
      acceptedLanes.add(artifact.lane);
      this.recoveredAcceptedLanes.add(artifact.lane);
      this.laneStates.set(artifact.lane, { attemptId: artifact.attemptId, state: "CHECKPOINTED", artifactDigest: artifact.artifactDigest });
    }
    const currentLanes = new Set<ReviewTreeLaneV2>();
    for (const attempt of snapshot.currentAttempts) {
      const lane = attempt.descriptor.lane;
      if (!REVIEW_TREE_LANES_V2.includes(lane)) throw new Error("tree recovery contains a foreign current attempt lane");
      if (acceptedLanes.has(lane) || currentLanes.has(lane)) throw new Error("tree recovery contains conflicting lane state");
      currentLanes.add(lane);
      this.descriptors.set(lane, attempt.descriptor);
      this.laneStates.set(lane, { attemptId: attempt.descriptor.attemptId, state: attempt.state, ...(attempt.artifactDigest === undefined ? {} : { artifactDigest: attempt.artifactDigest }) });
    }
  }
  get recovery(): TreeRecoverySnapshotV2 | undefined { return this.recoverySnapshot; }
  noteLifecycle(input: { readonly lane: ReviewTreeLaneV2; readonly attemptId: string; readonly descriptorDigest: string; readonly event: string; readonly status?: string; readonly artifactDigest?: string }): void {
    const descriptor = this.descriptors.get(input.lane);
    if (!descriptor || descriptor.attemptId !== input.attemptId || descriptor.descriptorDigest !== input.descriptorDigest) throw new Error(`tree lifecycle for ${input.lane} does not match its host descriptor`);
    const prior = this.laneStates.get(input.lane);
    if (input.event === "allocated") {
      if (prior?.attemptId !== input.attemptId || (prior.state !== "ALLOCATED" && prior.state !== "RETRYABLE")) throw new Error(`tree lane ${input.lane} was allocated from an invalid state`);
      return;
    }
    if (prior?.attemptId !== input.attemptId) throw new Error(`tree lifecycle for ${input.lane} has no current attempt`);
    if (input.event === "bound") {
      if (prior.state !== "ALLOCATED") throw new Error(`tree lane ${input.lane} was bound from an invalid state`);
      this.laneStates.set(input.lane, { attemptId: input.attemptId, state: "BOUND" });
    } else if (input.event === "running") {
      if (prior.state !== "BOUND" && prior.state !== "RUNNING") throw new Error(`tree lane ${input.lane} was started from an invalid state`);
      this.laneStates.set(input.lane, { attemptId: input.attemptId, state: "RUNNING" });
    } else if (input.event === "terminal") {
      if (prior.state !== "RUNNING" && !(prior.state === "TERMINAL" && prior.artifactDigest === input.artifactDigest)) throw new Error(`tree lane ${input.lane} was terminalized from an invalid state`);
      this.laneStates.set(input.lane, { attemptId: input.attemptId, state: "TERMINAL", ...(input.artifactDigest === undefined ? {} : { artifactDigest: input.artifactDigest }) });
    }
  }
  noteArtifact(lane: ReviewTreeLaneV2, attemptId: string, descriptorDigest: string, artifactDigest: string, status: LaneArtifactV2["status"]): void {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor || descriptor.attemptId !== attemptId || descriptor.descriptorDigest !== descriptorDigest) throw new Error(`tree artifact for ${lane} does not match its host descriptor`);
    const prior = this.laneStates.get(lane);
    if (prior && prior.attemptId === attemptId && prior.artifactDigest === artifactDigest && (prior.state === "CHECKPOINTED" || prior.state === "RETRYABLE")) return;
    if (!prior || prior.attemptId !== attemptId || prior.state !== "TERMINAL" || (prior.artifactDigest !== undefined && prior.artifactDigest !== artifactDigest)) throw new Error(`tree artifact for ${lane} does not match terminal state`);
    this.laneStates.set(lane, { attemptId, state: status === "COMPLETE" ? "CHECKPOINTED" : status === "CANCELLED" ? "CANCELLED" : "RETRYABLE", artifactDigest });
    this.markNativeArtifactCheckpointed(lane, attemptId, artifactDigest);
  }
  noteArtifactReject(lane: ReviewTreeLaneV2, attemptId: string, descriptorDigest: string, artifactDigest: string, status: LaneArtifactV2["status"]): void {
    const descriptor = this.descriptors.get(lane);
    if (!descriptor || descriptor.attemptId !== attemptId || descriptor.descriptorDigest !== descriptorDigest) throw new Error(`tree artifact rejection for ${lane} does not match its host descriptor`);
    const prior = this.laneStates.get(lane);
    if (prior && prior.attemptId === attemptId && prior.artifactDigest === artifactDigest && (((status === "INCONCLUSIVE" || status === "FAILED") && prior.state === "RETRYABLE") || (status === "COMPLETE" && prior.state === "TERMINAL"))) return;
    if (!prior || prior.attemptId !== attemptId || prior.state !== "TERMINAL" || (prior.artifactDigest !== undefined && prior.artifactDigest !== artifactDigest)) throw new Error(`tree artifact rejection for ${lane} does not match terminal state`);
    this.laneStates.set(lane, { attemptId, state: status === "INCONCLUSIVE" || status === "FAILED" ? "RETRYABLE" : "TERMINAL", artifactDigest });
  }
  registerRetryPermit(input: { readonly permitId: string; readonly lane: ReviewTreeLaneV2; readonly priorAttemptId: string; readonly priorArtifactDigest: string; readonly descriptor: AttemptDescriptorV2 }): void {
    const prior = this.descriptors.get(input.lane);
    const laneState = this.laneStates.get(input.lane);
    if (!prior || prior.attemptId !== input.priorAttemptId || !laneState || laneState.attemptId !== input.priorAttemptId || laneState.state !== "RETRYABLE" || laneState.artifactDigest !== input.priorArtifactDigest) throw new Error(`tree retry permit for ${input.lane} does not bind its retryable prior state`);
    if (input.descriptor.lane !== input.lane || input.descriptor.attempt !== prior.attempt + 1 || input.descriptor.snapshotDigest !== this.snapshotDigest) throw new Error(`tree retry descriptor for ${input.lane} is not the next exact-head attempt`);
    this.retryPermits.set(input.descriptor.attemptId, { permitId: input.permitId, lane: input.lane, priorAttemptId: input.priorAttemptId, priorArtifactDigest: input.priorArtifactDigest });
    this.registerDescriptor(input.descriptor);
  }
  assertRetryPermit(attemptId: string): string | undefined { return this.retryPermits.get(attemptId)?.permitId; }
  reserveSynthesisAttempt(): boolean {
    if (this.synthesisAttemptCount >= 2) return false;
    this.synthesisAttemptCount += 1;
    return true;
  }
  private async readLoop(): Promise<void> {
    try {
      for (;;) {
        const encoded = await readFrameAsync(this.fd, this.sequencer.limits.maxFrameBytes);
        const frame = this.sequencer.accept(encoded);
        this.sequencer.release(frame.streamId, encoded.byteLength);
        const requestId = "requestId" in frame && typeof frame.requestId === "string" ? frame.requestId : undefined;
        if (frame.type === "heartbeat") {
          this.sendFrame({ ...this.frameHeader("master"), type: "heartbeat_ack", leaseEpoch: frame.leaseEpoch, counter: frame.counter });
          continue;
        }
        if (frame.type === "heartbeat_ack") {
          if (frame.leaseEpoch !== this.recoverySnapshot?.tree.leaseEpoch || !this.pendingHeartbeatCounters.delete(frame.counter)) throw new Error("tree host sent a foreign heartbeat acknowledgement");
          continue;
        }
        if (frame.type === "recovery_snapshot") {
          this.acceptRecovery(frame.snapshot);
          this.sendFrame({ ...this.frameHeader("master"), type: "recovery_ack", priorConnectionEpoch: frame.priorConnectionEpoch, lastDurableSequences: frame.snapshot.lastDurableSequences });
          continue;
        }
        if (requestId !== undefined) {
          const pending = this.pending.get(requestId);
          if (pending === undefined) throw new Error(`tree host sent a foreign request ${requestId}`);
          if (frame.type === "model_event" && pending.stream !== undefined) { pending.stream.push((frame as ReviewTreeModelEventFrameV2).event as never); continue; }
          if (frame.type === "model_end" && pending.stream !== undefined) {
            const end = frame as ReviewTreeModelEndFrameV2;
            if (end.reason === "error") pending.stream.fail(new Error("host model request failed")); else pending.stream.end();
            this.pending.delete(requestId); continue;
          }
          if (!pending.types.includes(frame.type)) throw new Error(`tree host response ${frame.type} does not match request ${requestId}`);
          this.pending.delete(requestId); pending.resolve(frame);
        } else {
          const pendingEntry = [...this.pending.entries()].find(([, pending]) => pending.stream === undefined && pending.types.includes(frame.type) && (pending.matcher === undefined || pending.matcher(frame)));
          if (pendingEntry === undefined) throw new Error(`tree host sent an unsolicited ${frame.type} frame`);
          const [pendingId, pending] = pendingEntry;
          this.pending.delete(pendingId);
          pending.resolve(frame);
        }
      }
    } catch (error) {
      this.closed = true;
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const pending of this.pending.values()) { pending.reject(failure); pending.stream?.fail(failure); }
      this.pending.clear();
    }
  }
  request<T extends ReviewTreeFrameV2>(frame: Record<string, unknown>, requestId: string, expectedType: string | readonly string[], matcher?: (frame: ReviewTreeFrameV2) => boolean): Promise<T> {
    if (this.closed) return Promise.reject(new Error("tree broker is closed"));
    const types = typeof expectedType === "string" ? [expectedType] : [...expectedType];
    const result = new Promise<ReviewTreeFrameV2>((resolve, reject) => this.pending.set(requestId, { types, resolve, reject, ...(matcher === undefined ? {} : { matcher }) }));
    this.sendFrame(frame);
    return result.then((response) => {
      if (!types.includes(response.type)) throw new Error(`tree broker expected ${types.join(" or ")}, received ${response.type}`);
      return response as T;
    });
  }
  openModel(request: Record<string, unknown> & { readonly type: "model_request"; readonly requestId: string }): AssistantMessageEventStream {
    const stream = new AssistantMessageEventStream(() => {
      this.sendFrame({ ...this.frameHeader("master"), type: "model_cancel", requestId: request.requestId, cause: "steering" });
    });
    this.pending.set(request.requestId, { types: ["model_event"], resolve: () => undefined, reject: (error) => stream.fail(error), stream });
    this.sendFrame(request);
    return stream;
  }
  sendHeartbeat(leaseEpoch: number, counter: number): void {
    const oldest = [...this.pendingHeartbeatCounters.values()].sort((left, right) => left - right)[0];
    if (oldest !== undefined && Date.now() - oldest >= this.sequencer.limits.heartbeatTimeoutMs) throw new Error("tree host heartbeat acknowledgement timed out");
    this.pendingHeartbeatCounters.set(counter, Date.now());
    this.sendFrame({ ...this.frameHeader("master"), type: "heartbeat", leaseEpoch, counter });
  }
  notify(frame: Record<string, unknown>): void { this.sendFrame(frame); }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { closeSync(this.fd); } catch { /* fd may already be closed by host cancellation */ }
    const failure = new Error("tree broker closed after master completion");
    for (const pending of this.pending.values()) { pending.reject(failure); pending.stream?.fail(failure); }
    this.pending.clear();
  }
}

function toolResult(value: unknown): { readonly content: readonly [{ readonly type: "text"; readonly text: string }] } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

async function stagedLaneEvidenceBundle(lane: ReviewTreeLaneV2): Promise<string> {
  const manifest = JSON.parse(await readFile("/facts/manifest.json", "utf8")) as JsonValue;
  const metadata = JSON.parse(await readFile("/facts/pr-metadata.json", "utf8")) as JsonValue;
  const ci = JSON.parse(await readFile("/facts/ci-summary.json", "utf8")) as JsonValue;
  const diff = await readFile("/facts/diff.patch", "utf8");
  const paths = Array.isArray(manifest) ? manifest.flatMap(change => {
    if (change === null || typeof change !== "object" || Array.isArray(change)) return [];
    const path = (change as Record<string, unknown>).newPath;
    return typeof path === "string" ? [path] : [];
  }) : [];
  const excerpts: Array<{ readonly path: string; readonly text: string }> = [];
  let remaining = 70_000;
  for (const path of paths) {
    if (remaining <= 0) break;
    const target = resolve("/facts/files", path);
    if (relative("/facts/files", target).startsWith("..")) throw new Error("staged review fact path escaped its root");
    const text = await readFile(target, "utf8");
    const bounded = text.slice(0, Math.min(4_000, remaining));
    excerpts.push({ path, text: bounded });
    remaining -= bounded.length;
  }
  let intent: JsonValue | undefined;
  if (lane === "A1") {
    try { intent = JSON.parse(await readFile("/facts/intent-projection.json", "utf8")) as JsonValue; } catch { /* optional */ }
  }
  return canonicalizeJson({ lane, manifest, prMetadata: metadata, ciSummary: ci, ...(intent === undefined ? {} : { intentProjection: intent }), diffExcerpt: diff.slice(0, 80_000), changedFileExcerpts: excerpts, traversal: { diffBytes: Buffer.byteLength(diff), changedFiles: paths.length, stagedAllChangedFiles: true } } as unknown as JsonValue);
}

function createTreeTools(bridge: TreeWorkerBridge): ToolDefinition[] {
  const lane = z.enum(["A1", "A2", "A3", "A4", "A5"]);
  const noArgs = z.object({}).strict();
  const masterOutput = z.object({
    status: z.enum(["COMPLETE", "INCONCLUSIVE", "FAILED"]),
    summary: z.string().min(1),
    acceptedArtifacts: z.array(z.object({ lane, artifactDigest: z.string().length(64) }).strict()).optional(),
    synthesisAttemptId: z.string().min(1).optional(),
    acceptedSynthesisDigest: z.string().length(64).optional(),
  }).strict();
  const laneArtifact = laneArtifactSchemaV2;
  const laneMap = z.object({ A1: z.string(), A2: z.string(), A3: z.string(), A4: z.string(), A5: z.string() }).strict();
  const verdictMap = z.object({ A1: z.enum(["APPROVED", "CHANGES_REQUESTED"]), A2: z.enum(["APPROVED", "CHANGES_REQUESTED"]), A3: z.enum(["APPROVED", "CHANGES_REQUESTED"]), A4: z.enum(["APPROVED", "CHANGES_REQUESTED"]), A5: z.enum(["APPROVED", "CHANGES_REQUESTED"]) }).strict();
  const synthesisCandidate = z.object({ summary: z.string().min(1).max(16_000), findings: z.array(z.unknown()).max(25), limitations: z.array(z.string().max(1_000)).max(25), coverage: laneMap, axisVerdicts: verdictMap, evidenceDigest: z.string().length(64) }).strict();
  const strictYieldParameters = z.object({ result: z.union([z.object({ data: masterOutput }).strict(), z.object({ error: z.string().min(1) }).strict()]) }).strict();
  const strictYield: ToolDefinition = {
    name: "yield",
    label: "Submit Result",
    description: "Finish with exactly one closed-schema typed master result; malformed output is rejected without an override.",
    parameters: strictYieldParameters,
    async execute(_id: string, params: unknown) {
      const input = strictYieldParameters.parse(params);
      if ("error" in input.result) return { content: [{ type: "text", text: "Task aborted." }], details: { data: undefined, status: "aborted", error: input.result.error } };
      const data = masterOutput.parse(input.result.data);
      if (data.status === "COMPLETE") bridge.assertNativeCompletion();
      return { content: [{ type: "text", text: "Result submitted." }], details: { data, status: "success" } };
    },
  } as unknown as ToolDefinition;
  return [
    strictYield,
    ...REVIEW_TREE_LANES_V2.map(laneName => ({ name: `parang_lane_${laneName}_evidence`, label: `Read complete ${laneName} evidence`, description: `Perform the complete host-authorized exact-head evidence traversal for ${laneName} and return bounded review excerpts. Takes no arguments.`, parameters: noArgs, async execute() { return toolResult(await bridge.readLaneEvidenceBundle(laneName)); } })),
    { name: "parang_tree_attempt_batch", label: "Allocate review tree attempts", description: "Request the host-minted initial A1-A5 AttemptDescriptorV2 batch.", parameters: noArgs, async execute(_id: string, _params: unknown) { const requestId = randomUUID(); const response = await bridge.request({ ...bridge.frameHeader("master"), type: "attempt_batch_request", lanes: ["A1", "A2", "A3", "A4", "A5"], snapshotDigest: bridge.snapshotDigest }, requestId, "attempt_batch_grant"); if (response.type === "attempt_batch_grant") for (const descriptor of response.descriptors) bridge.registerDescriptor(descriptor); return toolResult(response); } },
    { name: "parang_tree_launch_missing", label: "Launch missing native review lanes", description: "Launch all descriptor-backed missing lanes through the fixed review-lane TaskTool contract. Takes no arguments.", parameters: noArgs, async execute() { return toolResult(await bridge.launchMissing()); } },
    { name: "parang_tree_evidence_read", label: "Read exact-head evidence", description: "Read one host-served immutable exact-head evidence range.", parameters: z.object({ lane, attemptId: z.string().min(1), childSessionId: z.string().min(1), taskId: z.string().min(1), descriptorDigest: z.string().length(64), operation: z.enum(["manifest", "read_diff", "read_file", "ci_summary", "pr_metadata", "intent_projection"]), path: z.string().max(4096).optional(), offset: z.number().int().min(0).optional(), length: z.number().int().min(1).max(1_000_000).optional() }).strict(), async execute(_id: string, params: unknown) { const input = asJson(params); const requestId = randomUUID(); return toolResult(await bridge.request({ ...bridge.frameHeader(input.lane as ReviewTreeLaneV2), type: "evidence_read", requestId, lane: input.lane as ReviewTreeLaneV2, attemptId: String(input.attemptId), childSessionId: String(input.childSessionId), taskId: String(input.taskId), descriptorDigest: String(input.descriptorDigest), operation: input.operation as never, ...(input.path === undefined ? {} : { path: String(input.path) }), ...(input.offset === undefined ? {} : { offset: Number(input.offset) }), ...(input.length === undefined ? {} : { length: Number(input.length) }) }, requestId, "evidence_result")); } },
    { name: "parang_tree_child_lifecycle", label: "Record child lifecycle", description: "Record an SDK child allocation, bind, running or terminal event with host authority.", parameters: z.object({ lane, attemptId: z.string().min(1), descriptorDigest: z.string().length(64), event: z.enum(["allocated", "bound", "running", "terminal"]), launchNonce: z.string().optional(), childSessionId: z.string().optional(), taskId: z.string().optional(), status: z.enum(["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"]).optional(), artifactDigest: z.string().length(64).optional(), failureClass: z.string().min(1).max(128).optional() }).strict(), async execute(_id: string, params: unknown) { const input = asJson(params); bridge.noteLifecycle({ lane: input.lane as ReviewTreeLaneV2, attemptId: String(input.attemptId), descriptorDigest: String(input.descriptorDigest), event: String(input.event), ...(input.status === undefined ? {} : { status: String(input.status) }), ...(input.artifactDigest === undefined ? {} : { artifactDigest: String(input.artifactDigest) }) }); bridge.notify({ ...bridge.frameHeader("master"), type: "child_lifecycle", lane: input.lane as ReviewTreeLaneV2, attemptId: String(input.attemptId), descriptorDigest: String(input.descriptorDigest), event: input.event as never, ...(input.launchNonce === undefined ? {} : { launchNonce: String(input.launchNonce) }), ...(input.childSessionId === undefined ? {} : { childSessionId: String(input.childSessionId) }), ...(input.taskId === undefined ? {} : { taskId: String(input.taskId) }), ...(input.status === undefined ? {} : { status: input.status as never }), ...(input.artifactDigest === undefined ? {} : { artifactDigest: String(input.artifactDigest) }), ...(input.failureClass === undefined ? {} : { failureClass: String(input.failureClass) }) }); return toolResult({ accepted: true }); } },
    { name: "parang_tree_artifact_checkpoint", label: "Checkpoint lane artifact", description: "Submit the canonical terminal lane artifact with the host-minted checkpoint key and descriptor digest. A typed artifact_reject is a normal response and does not close the broker.", parameters: z.object({ lane, attemptId: z.string().min(1), descriptorDigest: z.string().length(64), checkpointKey: z.string().min(1), artifactDigest: z.string().length(64), artifact: laneArtifact }).strict(), async execute(_id: string, params: unknown) { const input = asJson(params); const artifact = laneArtifact.parse(input.artifact) as LaneArtifactV2; const descriptor = bridge.descriptorFor(input.lane as ReviewTreeLaneV2); const canonicalArtifactDigest = sha256Hex(canonicalizeJson(artifact as unknown as JsonValue)); if (!descriptor || artifact.lane !== input.lane || String(input.attemptId) !== descriptor.attemptId || artifact.attempt !== descriptor.attempt || artifact.snapshotDigest !== bridge.snapshotDigest || String(input.descriptorDigest) !== descriptor.descriptorDigest || String(input.artifactDigest).toLowerCase() !== canonicalArtifactDigest) throw new Error("tree artifact is not bound to its exact descriptor"); bridge.assertNativeArtifactCheckpoint(input.lane as ReviewTreeLaneV2, String(input.attemptId), String(input.descriptorDigest), String(input.checkpointKey), artifact, canonicalArtifactDigest); const response = await bridge.request({ ...bridge.frameHeader("master"), type: "artifact_checkpoint", lane: input.lane as ReviewTreeLaneV2, attemptId: String(input.attemptId), descriptorDigest: String(input.descriptorDigest), checkpointKey: String(input.checkpointKey), artifactDigest: canonicalArtifactDigest, artifact: boundedContext(artifact) }, randomUUID(), ["artifact_ack", "artifact_reject"], frame => frame.type === "artifact_ack" || frame.type === "artifact_reject" ? frame.lane === input.lane && frame.attemptId === String(input.attemptId) && frame.checkpointKey === String(input.checkpointKey) && frame.artifactDigest === canonicalArtifactDigest : false); if (response.type === "artifact_ack") bridge.noteArtifact(input.lane as ReviewTreeLaneV2, String(input.attemptId), String(input.descriptorDigest), canonicalArtifactDigest, artifact.status); else bridge.noteArtifactReject(input.lane as ReviewTreeLaneV2, String(input.attemptId), String(input.descriptorDigest), canonicalArtifactDigest, artifact.status); return toolResult(response); } },
    { name: "parang_tree_retry", label: "Request lane retry", description: "Ask the host for a bounded lane-local retry permit. A typed retry_reject is a normal response and does not close the broker.", parameters: z.object({ lane, priorAttemptId: z.string().min(1), priorArtifactDigest: z.string().length(64), failureClass: z.string().min(1).max(128) }).strict(), async execute(_id: string, params: unknown) { const input = asJson(params); const requestId = randomUUID(); const response = await bridge.request({ ...bridge.frameHeader("master"), type: "retry_request", lane: input.lane as ReviewTreeLaneV2, priorAttemptId: String(input.priorAttemptId), priorArtifactDigest: String(input.priorArtifactDigest), failureClass: String(input.failureClass) }, requestId, ["retry_permit", "retry_reject"], frame => frame.type === "retry_permit" || frame.type === "retry_reject" ? frame.lane === input.lane && frame.priorAttemptId === String(input.priorAttemptId) : false); if (response.type === "retry_permit") bridge.registerRetryPermit({ permitId: response.permitId, lane: response.lane, priorAttemptId: response.priorAttemptId, priorArtifactDigest: response.priorArtifactDigest, descriptor: response.descriptor }); return toolResult(response); } },
    { name: "parang_tree_synthesis", label: "Submit synthesis candidate", description: "Submit a bounded host-validated synthesis candidate after all five artifacts. A typed synthesis_reject is retryable up to the host's bounded synthesis budget and does not close the broker.", parameters: z.object({ synthesisAttemptId: z.string().min(1), candidate: synthesisCandidate, candidateDigest: z.string().length(64) }).strict(), async execute(_id: string, params: unknown) { const input = asJson(params); const candidate = synthesisCandidate.parse(input.candidate); const candidateDigest = sha256Hex(canonicalizeJson(candidate as unknown as JsonValue)); if (candidateDigest !== String(input.candidateDigest).toLowerCase()) throw new Error("tree synthesis candidate digest does not match canonical bytes"); if (!bridge.reserveSynthesisAttempt()) return toolResult({ type: "synthesis_reject", synthesisAttemptId: String(input.synthesisAttemptId), candidateDigest, rejectCode: "exhausted" }); const requestId = randomUUID(); return toolResult(await bridge.request({ ...bridge.frameHeader("master"), type: "synthesis_request", synthesisAttemptId: String(input.synthesisAttemptId), candidate: boundedContext(candidate), candidateDigest }, requestId, ["synthesis_ack", "synthesis_reject"], frame => frame.type === "synthesis_ack" || frame.type === "synthesis_reject" ? frame.synthesisAttemptId === String(input.synthesisAttemptId) && frame.candidateDigest === candidateDigest : false)); } },
    { name: "parang_tree_finalize", label: "Request host finalization", description: "Request reconciliation of the already sealed host publication intent; this never performs a remote mutation in the sandbox.", parameters: z.object({ acceptedSynthesisDigest: z.string().length(64), publicationIdentityDigest: z.string().length(64) }).strict(), async execute(_id: string, params: unknown) { const input = asJson(params); const requestId = randomUUID(); return toolResult(await bridge.request({ ...bridge.frameHeader("master"), type: "finalization_request", acceptedSynthesisDigest: String(input.acceptedSynthesisDigest), publicationIdentityDigest: String(input.publicationIdentityDigest) }, requestId, "finalization_ack")); } },
  ] as unknown as ToolDefinition[];
}

const credentiallessBrokerModel: Model<Api> = { id: "tree-broker-v2", name: "tree-broker-v2", provider: "parang", api: "openai-completions", baseUrl: "http://127.0.0.1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 8_192 };

/** Hosts the durable master SDK session inside one already-created sandbox. */
export async function runGjcReviewTreeWorker(options: GjcReviewTreeWorkerOptions): Promise<GjcReviewTreeWorkerResult> {
  const fd = options.brokerFd ?? 3;
  if (fd !== 3) throw new Error("tree worker requires fd 3");
  const worktreePath = options.worktreePath ?? "/workspace";
  const statePath = options.sdkStatePath ?? "/state";
  const preset = options.preset ?? "tree-broker-v2";
  if (preset !== "tree-broker-v2") throw new Error("tree worker requires the exact tree-broker-v2 model preset");
  const masterSessionFile = options.masterSessionFile ?? resolve(statePath, "master-session.jsonl");
  if (!isAbsolute(masterSessionFile) || relative(resolve(statePath), resolve(masterSessionFile)).startsWith("..")) throw new Error("tree master session file must remain under the isolated SDK state root");
  setProjectDir(worktreePath);
  await mkdir(statePath, { recursive: true, mode: 0o700 });
  const challenge = parseReviewTreeFrameV2(readFrame(fd, 1_048_576));
  if (challenge.type !== "challenge" || challenge.treeAuthorityId !== options.treeId || challenge.snapshotDigest !== options.snapshotDigest || challenge.authorityDigest !== options.authorityDigest) throw new Error("tree worker challenge authority mismatch");
  const connectionId = options.connectionId ?? challenge.connectionId;
  const connectionEpoch = options.connectionEpoch ?? challenge.connectionEpoch;
  if (challenge.connectionId !== connectionId || challenge.connectionEpoch !== connectionEpoch) throw new Error("tree worker challenge connection authority mismatch");
  const protocol = new GjcReviewTreeProtocolV2({ treeAuthorityId: options.treeId, connectionId, connectionEpoch, ...(options.limits === undefined ? {} : { limits: options.limits }) });
  const challengeResponse = protocol.encode(GjcReviewTreeProtocolV2.challengeResponse(challenge));
  try { writeFrame(fd, challengeResponse); }
  finally { protocol.sequencer.release("control", challengeResponse.byteLength); }
  await verifyReviewLaneAgentDefinition(statePath);
  const sessionManager = await SessionManager.open(masterSessionFile, SessionManager.explicitDestination(statePath), new FileSessionStorage());
  const masterSessionId = sessionManager.getSessionId();
  const coverageAuthorities = await loadCoverageAuthorities();
  const bridge = new TreeWorkerBridge(fd, { treeId: options.treeId, authorityDigest: options.authorityDigest, snapshotDigest: options.snapshotDigest, connectionId, connectionEpoch, limits: options.limits ?? {}, masterSessionId, coverageAuthorities });
  const agentId = options.agentId ?? "0-Main";
  const registry = options.agentRegistry ?? new TreeAgentRegistry(agentId);
  const authStorage = await AuthStorage.create(join(statePath, "auth.db"));
  const modelRegistry = new CredentiallessTreeModelRegistry(authStorage, join(statePath, "models.json"), credentiallessBrokerModel);
  const restoreServiceAgentDiscovery = configureServiceAgentDiscovery(statePath);
  const discoveredAgents = await discoverAgents(worktreePath);
  const reviewLaneAgent = discoveredAgents.agents.find(agent => agent.name === GJC_REVIEW_TREE_LANE_AGENT_NAME_V2);
  if (reviewLaneAgent?.source !== "user") {
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw new Error("service-owned review-lane agent is not discoverable from the isolated SDK state catalog");
  }
  const settings = Settings.isolated({
    "async.enabled": true,
    "async.maxJobs": 8,
    "task.maxConcurrency": 5,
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
  let sdk: Awaited<ReturnType<typeof createAgentSession>>;
  try {
    sdk = await createAgentSession({ cwd: worktreePath, agentDir: statePath, sessionManager, model: credentiallessBrokerModel, authStorage, modelRegistry, settings, activeModelProfile: preset, modelPattern: preset, systemPrompt: [GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2, GJC_REVIEW_MASTER_SYNTHESIS_PROMPT_V2], toolNames: ["task", "subagent", "irc", ...REVIEW_TREE_LANES_V2.map(lane => `parang_lane_${lane}_evidence`), "parang_tree_attempt_batch", "parang_tree_launch_missing", "parang_tree_evidence_read", "parang_tree_child_lifecycle", "parang_tree_artifact_checkpoint", "parang_tree_retry", "parang_tree_synthesis", "parang_tree_finalize"], customTools: createTreeTools(bridge), agentRegistry: registry, taskDepth: 0, currentAgentType: "review-master", agentId, spawns: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, disableExtensionDiscovery: true, extensions: [], skills: [], rules: [], promptTemplates: [], slashCommands: [], contextFiles: [], workspaceTree: { rootPath: worktreePath, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] }, enableMCP: false, enableMcpAutoload: false, enableLsp: false, skipPythonPreflight: true, requireYieldTool: true, outputSchema: GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2 });
  } catch (error) {
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw error;
  }
  const sdkMasterSessionId = sdk.session.sessionId;
  if (sdkMasterSessionId !== masterSessionId) {
    await sdk.session.dispose();
    authStorage.close();
    restoreServiceAgentDiscovery();
    throw new Error("SDK changed the durable master identity during startup");
  }
  try {
    bridge.sendFrame({ ...bridge.frameHeader("control"), type: "session_ready", sdkMasterSessionId });
    const readyAck = bridge.acceptFrame(readFrame(fd, protocol.limits.maxFrameBytes));
    const expectedLimitsDigest = sha256Hex(canonicalizeJson(protocol.limits as unknown as JsonValue));
    if (readyAck.type !== "session_ready_ack" || readyAck.sdkMasterSessionId !== masterSessionId || readyAck.authorityDigest !== options.authorityDigest || readyAck.snapshotDigest !== options.snapshotDigest || readyAck.limitsDigest !== expectedLimitsDigest) throw new Error("tree worker session bind was not acknowledged by the exact host authority");
    const recoveryFrame = bridge.acceptFrame(readFrame(fd, protocol.limits.maxFrameBytes));
    if (recoveryFrame.type !== "recovery_snapshot") throw new Error("tree worker did not receive its recovery snapshot");
    bridge.acceptRecovery(recoveryFrame.snapshot);
    bridge.sendFrame({ ...bridge.frameHeader("master"), type: "recovery_ack", priorConnectionEpoch: recoveryFrame.priorConnectionEpoch, lastDurableSequences: recoveryFrame.snapshot.lastDurableSequences });
  } catch (error) {
    try {
      await sdk.session.dispose();
    } finally {
      authStorage.close();
      restoreServiceAgentDiscovery();
    }
    throw error;
  }
  bridge.startReader();
  let heartbeatCounter = 0;
  const heartbeatTimer = setInterval(() => {
    const leaseEpoch = bridge.recovery?.tree.leaseEpoch;
    if (leaseEpoch === undefined) return;
    try {
      bridge.sendHeartbeat(leaseEpoch, heartbeatCounter++);
    } catch {
      bridge.close();
    }
  }, protocol.limits.heartbeatIntervalMs);
  sdk.session.agent.streamFn = (_model, context, streamOptions) => bridge.openModel({ ...bridge.frameHeader("master"), type: "model_request", requestId: randomUUID(), role: "master", context: boundedContext(context), maxTokens: Math.min(streamOptions?.maxTokens ?? 8_192, 8_192) });
  const childStreamUnsubscribers: Array<() => void> = [];
  const attachedChildren = new Set<string>();
  const attachChildStream = (childId: string, attachedSession?: Parameters<AgentRegistry["attachSession"]>[1]): void => {
    if (attachedChildren.has(childId)) return;
    const ref = registry.get(childId);
    const session = attachedSession ?? ref?.session;
    if (!session) return;
    const laneMatch = /(?:^|-)(A[1-5])$/.exec(childId);
    if (!laneMatch) return;
    const lane = laneMatch[1] as ReviewTreeLaneV2;
    const descriptor = bridge.descriptorFor(lane);
    if (!descriptor) return;
    bridge.registerChildRoute(lane, childId, childId);
    attachedChildren.add(childId);
    bridge.noteLifecycle({ lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "allocated" });
    bridge.sendFrame({ ...bridge.frameHeader("master"), type: "child_lifecycle", lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "allocated", launchNonce: descriptor.launchNonce });
    bridge.noteLifecycle({ lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "bound" });
    bridge.sendFrame({ ...bridge.frameHeader("master"), type: "child_lifecycle", lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "bound", childSessionId: childId, taskId: childId });
    bridge.noteLifecycle({ lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "running" });
    bridge.sendFrame({ ...bridge.frameHeader("master"), type: "child_lifecycle", lane, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, event: "running", childSessionId: childId, taskId: childId });
    session.agent.streamFn = (_model, context, streamOptions) => bridge.openModel({ ...bridge.frameHeader(lane), type: "model_request", requestId: randomUUID(), role: lane, lane, attemptId: descriptor.attemptId, childSessionId: childId, taskId: childId, descriptorDigest: descriptor.descriptorDigest, context: boundedContext(context), maxTokens: Math.min(streamOptions?.maxTokens ?? 8_192, 8_192) });
  };
  if (registry instanceof TreeAgentRegistry) registry.setChildSessionHook(attachChildStream);
  bridge.setLaunchMissingHandler(async () => {
    const lanes = bridge.missingLanes();
    if (lanes.length === 0) return { launched: [], synthesis: await bridge.requestHostComposedSynthesis() };
    const evidenceByLane = new Map(await Promise.all(lanes.map(async lane => [lane, await stagedLaneEvidenceBundle(lane)] as const)));
    const taskTool = sdk.session.getToolByName("task");
    if (taskTool === undefined) throw new Error("native TaskTool is unavailable");
    const launched = await taskTool.execute("review-tree-launch", {
      agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2,
      schema: JSON.stringify(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2),
      tasks: lanes.map(lane => {
        const descriptor = bridge.descriptorFor(lane)!;
        return { id: lane, description: `Review lane ${lane}`, assignment: `${gjcReviewMasterLanePrompt(lane, descriptor)} Exact descriptor authority: ${canonicalizeJson(descriptor as unknown as JsonValue)}. The host traversed the full diff and every changed file before creating this bounded immutable evidence bundle: ${evidenceByLane.get(lane)}. Do not call any evidence or filesystem tool. Yield one COMPLETE artifact. Set summary to a concise factual summary of what this PR changes, based on the actual exact-head diff—not a review-process statement or verdict boilerplate. Set coverageSummary to one conclusion-first sentence, no more than 180 characters: state only this lane's result and, if needed, its single most important unresolved risk. Do not list files, evidence, tests, or review steps. Set coverageProof.complete true, no missingCoverage, and SHA-256 digests derived from your output. Use your native child id for both terminalSdkSessionId and terminalTaskId.` };
      }),
      ...(lanes.length > 4 ? { spawnPlan: { whyParallel: "The five exact-head lanes are independent.", whyNotLocal: "Each lane requires a native child identity.", independence: "Lanes share no mutable state.", expectedReceiptShape: "One LaneArtifactV2 per lane.", maxInlineTokens: 1_000 } } : {}),
    });
    const subagentTool = sdk.session.getToolByName("subagent");
    if (subagentTool === undefined) throw new Error("native SubagentTool is unavailable");
    const terminal = await subagentTool.execute("review-tree-await", { action: "await", condition: "all_terminal", timeout_ms: 1_800_000, heartbeat_ms: 1_000, verbosity: "receipt" });
    try {
      await bridge.waitForCompleteCheckpoints(lanes);
    } catch (error) {
      throw new Error(`native tree typed output custody failed after task terminal receipt ${canonicalizeJson(terminal as unknown as JsonValue)}`, { cause: error });
    }
    const synthesis = await bridge.requestHostComposedSynthesis();
    return { launched, terminal, synthesis };
  });
  childStreamUnsubscribers.push(sdk.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, (event) => {
    if (!event || typeof event !== "object" || typeof (event as { id?: unknown }).id !== "string") return;
    const id = (event as { id: string }).id;
    if ((event as { status?: unknown }).status === "started") {
      attachChildStream(id);
      setTimeout(() => attachChildStream(id), 0);
    }
  }));
  childStreamUnsubscribers.push(sdk.eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, event => bridge.captureNativeProgress(event)));
  try {
    if (options.installSeccomp !== false) installGjcReviewSeccompFilter();
    const recovery = bridge.recovery;
    if (recovery !== undefined && recovery.acceptedArtifacts.length === REVIEW_TREE_LANES_V2.length && REVIEW_TREE_LANES_V2.every((lane, index) => recovery.acceptedArtifacts[index]?.lane === lane) && (recovery.tree.state === "SYNTHESIS_READY" || recovery.tree.state === "SYNTHESIZING")) {
      await bridge.requestHostComposedSynthesis();
      return { treeId: options.treeId, masterSessionId, masterSessionFile, statePath };
    }
    if (recovery !== undefined && (recovery.acceptedArtifacts.length > 0 || recovery.currentAttempts.length > 0)) {
      await bridge.launchMissing();
      return { treeId: options.treeId, masterSessionId, masterSessionFile, statePath };
    }
    const recoveryContext = recoveryPromptContext(bridge.recovery);
    const task = options.task ?? `${GJC_REVIEW_MASTER_TASK_PROMPT_V2} ${DEFAULT_TASK} Host recovery snapshot (authoritative TreeRecoverySnapshotV2; reconstruct current attempts, immutable COMPLETE artifacts, remaining budgets, synthesis, and publication state before taking action): ${recoveryContext}`;
    await sdk.session.prompt(task);
    return { treeId: options.treeId, masterSessionId, masterSessionFile, statePath };
  } finally {
    clearInterval(heartbeatTimer);
    for (const unsubscribe of childStreamUnsubscribers) unsubscribe();
    bridge.close();
    try {
      await sdk.session.dispose();
    } finally {
      authStorage.close();
    }
  }
}

if (import.meta.main) {
  try {
    await runGjcReviewTreeWorker(workerOptionsFromArgv(process.argv.slice(2)));
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

