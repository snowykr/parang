import { describe, expect, test } from "bun:test";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_GJC_PRESET, resolveGjcPreset, validateGjcPreset } from "../src/config/gjc-preset.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createGjcControllerSession } from "../src/runtime/gjc-controller-session.js";
import { GjcLaneAdmissionError, GjcLaneAdmissionRegistry, type GjcControllerSessionId, type GjcLaneAllocationId } from "../src/runtime/gjc-lane-admission.js";
import {
  createReviewFactSnapshotV1,
  GjcLaneReadBroker,
  MAX_REVIEW_FACT_DIFF_BYTES_V1,
} from "../src/runtime/gjc-lane-broker.js";
import { laneEvidenceOperations } from "../src/runtime/gjc-lane-prompt.js";
import { sha256Hex } from "../src/contracts/canonical.js";
import { parseControllerLaneResultV1 } from "../contracts/review-controller-v1/schemas.js";

const controllerId = "controller-1" as GjcControllerSessionId;
const allocationId = "allocation-1" as GjcLaneAllocationId;
const protocolLaneNonce = "lane-nonce-1";

test("only A1 advertises the intent projection fact operation", () => {
  expect(laneEvidenceOperations("A1")).toContain("intent_projection");
  for (const lane of ["A2", "A3", "A4", "A5"] as const)
    expect(laneEvidenceOperations(lane)).not.toContain("intent_projection");
});
const protocolSessionNonce = "session-nonce-1";

function admitted() {
  const registry = new GjcLaneAdmissionRegistry();
  const allocation = registry.admit({ id: allocationId, controllerSessionId: controllerId, generation: "g1", lane: "A1", attempt: 1, retryPermitted: false, admittedAt: new Date(0) });
  return { registry, allocation };
}

describe("GJC controller/lane blocking boundary spike", () => {
  test("defaults only omitted preset and rejects invalid or unknown preset", () => {
    expect(resolveGjcPreset(undefined)).toBe(DEFAULT_GJC_PRESET);
    expect(resolveGjcPreset("alternate")).toBe("alternate");
    expect(() => resolveGjcPreset(" \t ")).toThrow("non-empty");
    expect(() => validateGjcPreset("unknown", (name) => name === DEFAULT_GJC_PRESET)).toThrow("unavailable");
    expect(validateGjcPreset("alternate", (name) => name === "alternate")).toBe("alternate");
  });

  test("creates one closed SDK controller configuration with the effective profile", async () => {
    let received: Record<string, unknown> | undefined;
    const result = await createGjcControllerSession(
      { cwd: "/worktree", agentDir: "/service/gjc", preset: "alternate", systemPrompt: ["trusted"], toolNames: ["host_git"], customTools: [] },
      async (options) => {
        received = options as Record<string, unknown>;
        return { session: { sessionId: "controller-1", dispose: async () => undefined } } as never;
      },
    );
    expect(received).toMatchObject({ cwd: "/worktree", agentDir: "/service/gjc", activeModelProfile: "alternate", modelPattern: "cliproxy/gpt-5.6-terra", enableMcpAutoload: false, taskDepth: 0, toolNames: ["host_git"] });
    expect(result.id).toBe(controllerId);
    await result.dispose();
  });

  test("real SDK forced-tool drives preserve evidence context across the summary boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-controller-sdk-"));
    const authStorage = await AuthStorage.create(join(root, "auth.db"));
    const modelRegistry = new ModelRegistry(authStorage);
    const mock = createMockModel({ responses: [
      { content: [{ type: "toolCall", id: "evidence-call", name: "parang_change_evidence", arguments: {} }] },
      { content: ["Evidence received."] },
      { content: [{ type: "toolCall", id: "summary-call", name: "parang_change_summary_submit", arguments: { receiptId: "attempt-1", changeSummary: "Adds receipt-bound semantic summaries." } }] },
      { content: ["Summary submitted."] },
    ] });
    Object.defineProperty(mock, "api", { value: "anthropic-messages" });
    Object.defineProperty(mock, "compat", { value: { toolChoiceSupport: "named" } });
    authStorage.setRuntimeApiKey(mock.provider, "test-key");
    let evidenceRead = false;
    let accepted = "";
    const tools = [
      { name: "parang_change_evidence", label: "parang_change_evidence", description: "read", parameters: z.object({}).strict(), execute: async () => { evidenceRead = true; return { content: [{ type: "text" as const, text: JSON.stringify({ receiptId: "attempt-1" }) }] }; } },
      { name: "parang_change_summary_submit", label: "parang_change_summary_submit", description: "submit", parameters: z.object({ receiptId: z.string(), changeSummary: z.string() }).strict(), execute: async (_id: string, input: { receiptId: string; changeSummary: string }) => { if (!evidenceRead || input.receiptId !== "attempt-1") throw new Error("stale receipt"); accepted = input.changeSummary; return { content: [{ type: "text" as const, text: "accepted" }] }; } },
    ];
    let controller: Awaited<ReturnType<typeof createGjcControllerSession>> | undefined;
    try {
      controller = await createGjcControllerSession(
        { cwd: root, agentDir: root, preset: "mock", systemPrompt: ["trusted"], toolNames: tools.map((tool) => tool.name), customTools: tools },
        async (factoryOptions) => {
          if (factoryOptions === undefined) throw new Error("expected controller SDK options");
          const { activeModelProfile: _profile, ...options } = factoryOptions;
          const result = await createAgentSession({
            ...options,
            model: mock.model,
            authStorage,
            modelRegistry,
            settings: Settings.isolated({ "async.enabled": false, "bash.autoBackground.enabled": false }),
            disableExtensionDiscovery: true,
            extensions: [], skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [],
            workspaceTree: { rootPath: root, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
            enableMCP: false, enableLsp: false, skipPythonPreflight: true,
          });
          result.session.agent.streamFn = mock.stream;
          return result;
        },
      );
      await controller.drive("read evidence", "parang_change_evidence");
      await controller.drive("submit summary", "parang_change_summary_submit");
      expect(evidenceRead).toBeTrue();
      expect(accepted).toBe("Adds receipt-bound semantic summaries.");
      expect(mock.calls.map((call) => call.options?.toolChoice)).toEqual([
        { type: "tool", name: "parang_change_evidence" }, "none",
        { type: "tool", name: "parang_change_summary_submit" }, "none",
      ]);
    } finally {
      await controller?.dispose();
      await authStorage.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("requires admission before bind and rejects duplicate, foreign, stale, and unpermitted retries", () => {
    const { registry } = admitted();
    expect(() => registry.bind("unknown" as GjcLaneAllocationId, protocolLaneNonce, protocolSessionNonce)).toThrow(GjcLaneAdmissionError);
    registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    expect(() => registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce)).toThrow("exactly one");
    expect(() => registry.acceptEvent({ allocationId, protocolLaneNonce: "foreign", protocolSessionNonce, generation: "g1" })).toThrow("does not belong");
    expect(() => registry.acceptEvent({ allocationId, protocolLaneNonce, protocolSessionNonce, generation: "old" })).toThrow("not current");
    expect(() => registry.admit({ id: "retry" as GjcLaneAllocationId, controllerSessionId: controllerId, generation: "g1", lane: "A1", attempt: 2, retryPermitted: false, admittedAt: new Date(1) })).toThrow("retry permit");
  });

  test("lane broker binds reads to allocation and has no command/path/network/environment surface", () => {
    const { registry } = admitted();
    const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new Uint8Array(), files: new Map([["head", new TextEncoder().encode("abc")]]), ciSummary: {}, prMetadata: {} });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    const request = { allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "read_file" as const, path: "head", offset: 0, length: 3 };
    expect(broker.read(request)).toEqual({ available: true, path: "head", encoding: "utf8", offset: 0, bytesRead: 3, eof: true, text: "abc" });
    expect(() => broker.read({ ...request, allocationId: "foreign" as GjcLaneAllocationId })).toThrow("foreign");
    expect(() => broker.read({ ...request, sequence: 1, path: "../../token" })).toThrow("invalid");
    expect(() => broker.read({ ...request, sequence: 0 })).toThrow("replayed");
    const limited = new GjcLaneReadBroker(allocation, snapshot, 1);
    expect(limited.read(request)).toEqual({ available: true, path: "head", encoding: "utf8", offset: 0, bytesRead: 3, eof: true, text: "abc" });
    expect(() => limited.read({ ...request, sequence: 1 })).toThrow("budget");
    const unavailable = new GjcLaneReadBroker(allocation, snapshot);
    expect(unavailable.read({ ...request, path: "unchanged.ts" })).toEqual({ available: false, reason: "not_in_exact_head_snapshot", path: "unchanged.ts", encoding: "utf8", offset: 0, bytesRead: 0, eof: true, text: "" });
    expect(Object.keys(broker)).not.toContain("command");
    expect(Object.keys(broker)).not.toContain("network");
    expect(Object.keys(broker)).not.toContain("environment");
  });

  test("lane broker exposes PR intent only to the bound A1 allocation", () => {
    const intentProjection = createDescriptionObservationV1({ title: "Add cache", body: "Adds cache invalidation after writes." }).projection;
    const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new Uint8Array(), files: new Map(), ciSummary: {}, prMetadata: { state: "OPEN" }, intentProjection });
    const { registry } = admitted();
    const a1 = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const a1Broker = new GjcLaneReadBroker(a1, snapshot);
    expect(a1Broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "intent_projection" })).toEqual(intentProjection);
    expect(a1Broker.coverageProof().intentProjectionRead).toBeTrue();

    const a2Id = "allocation-2" as GjcLaneAllocationId;
    registry.admit({ id: a2Id, controllerSessionId: controllerId, generation: "g1", lane: "A2", attempt: 1, retryPermitted: false, admittedAt: new Date(0) });
    const a2 = registry.bind(a2Id, "lane-nonce-2", "session-nonce-2");
    const a2Broker = new GjcLaneReadBroker(a2, snapshot);
    expect(() => a2Broker.read({ allocationId: a2Id, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "intent_projection" })).toThrow("restricted to A1");
    expect(a2Broker.read({ allocationId: a2Id, generation: "g1", snapshotDigest: snapshot.digest, sequence: 1, operation: "pr_metadata" })).toEqual({ state: "OPEN" });
  });

  test("lane broker emits immutable content-free receipts for A1 intent and implementation reads", () => {
    const intentProjection = createDescriptionObservationV1({ title: "Add cache", body: "Adds cache invalidation after writes." }).projection;
    const { registry } = admitted();
    const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new Uint8Array(), files: new Map([["src/cache.ts", new TextEncoder().encode("const cache = true;")]]), ciSummary: {}, prMetadata: {}, intentProjection });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "intent_projection" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 1, operation: "read_file", path: "src/cache.ts", offset: 0, length: 64 });
    const proof = broker.coverageProof();
    expect(proof.receipts).toMatchObject([
      { sequence: 0, operation: "intent_projection", offset: 0, bytesRead: expect.any(Number), eof: true, snapshotDigest: snapshot.digest },
      { sequence: 1, operation: "read_file", path: "src/cache.ts", offset: 0, bytesRead: 19, eof: true, snapshotDigest: snapshot.digest },
    ]);
    expect(JSON.stringify(proof.receipts)).not.toContain("Add cache");
    expect(JSON.stringify(proof.receipts)).not.toContain("cache = true");
    expect(Object.isFrozen(proof.receipts)).toBeTrue();
  });

  test("lane broker bounds receipt count without retaining response content", () => {
    const { registry } = admitted();
    const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new Uint8Array(), files: new Map(), ciSummary: {}, prMetadata: {} });
    const broker = new GjcLaneReadBroker(allocation, snapshot, 300);
    for (let sequence = 0; sequence < 256; sequence += 1) {
      broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence, operation: "read_file", path: "not-present", offset: 0, length: 1 });
    }
    expect(broker.coverageProof().receipts).toHaveLength(256);
    expect(() => broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 256, operation: "read_file", path: "not-present", offset: 0, length: 1 })).toThrow("receipt budget");
  });

  test("A1 claim provenance is closed and receipt-shaped while generic findings remain compatible", () => {
    const output = "A1 review";
    const valid = {
      schemaVersion: 1,
      allocationId,
      generation: "g1",
      lane: "A1",
      status: "COMPLETE",
      snapshotDigest: "a".repeat(64),
      output,
      outputDigest: sha256Hex(output),
      findings: [{
        priority: "P1",
        text: "Claim mismatch || src/cache.ts:1 || Align implementation with the stated intent.",
        provenance: {
          kind: "claim_implementation_mismatch",
          lane: "A1",
          intent: { field: "title", projectionDigest: "b".repeat(64), startByte: 0, endByte: 9, receiptSequence: 0 },
          implementation: { path: "src/cache.ts", startByte: 0, endByte: 19, receiptSequence: 1 },
        },
      }],
      limitations: [],
      coverage: "bounded",
    };
    expect(parseControllerLaneResultV1(valid).findings[0]?.provenance).toMatchObject({ lane: "A1", intent: { receiptSequence: 0 }, implementation: { receiptSequence: 1 } });
    expect(parseControllerLaneResultV1({ ...valid, findings: [{ priority: "P3", text: "Legacy finding" }] }).findings[0]).toEqual({ priority: "P3", text: "Legacy finding" });
    expect(() => parseControllerLaneResultV1({ ...valid, findings: [{ ...valid.findings[0], provenance: { ...valid.findings[0]!.provenance, lane: "A2" } }] })).toThrow();
    expect(() => parseControllerLaneResultV1({ ...valid, lane: "A2", findings: [{ priority: "P1", text: "foreign", provenance: valid.findings[0]!.provenance }] })).toThrow();
    expect(() => parseControllerLaneResultV1({ ...valid, findings: [{ ...valid.findings[0], provenance: { ...valid.findings[0]!.provenance, implementation: { ...valid.findings[0]!.provenance.implementation, snippet: "raw" } } }] })).toThrow();
  });

  test("host coverage proof rejects no core reads and diff gaps", () => {
    const create = () => {
      const { registry } = admitted();
      const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
      const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new TextEncoder().encode("abcdef"), files: new Map(), ciSummary: {}, prMetadata: {} });
      return { allocation, broker: new GjcLaneReadBroker(allocation, snapshot), snapshot };
    };
    const absent = create();
    expect(absent.broker.coverageProof()).toMatchObject({ manifestRead: false, prMetadataRead: false, ciSummaryRead: false, diffRanges: [], complete: false });

    const gap = create();
    gap.broker.read({ allocationId, generation: "g1", snapshotDigest: gap.snapshot.digest, sequence: 0, operation: "manifest" });
    gap.broker.read({ allocationId, generation: "g1", snapshotDigest: gap.snapshot.digest, sequence: 1, operation: "pr_metadata" });
    gap.broker.read({ allocationId, generation: "g1", snapshotDigest: gap.snapshot.digest, sequence: 2, operation: "ci_summary" });
    gap.broker.read({ allocationId, generation: "g1", snapshotDigest: gap.snapshot.digest, sequence: 3, operation: "read_diff", offset: 0, length: 2 });
    gap.broker.read({ allocationId, generation: "g1", snapshotDigest: gap.snapshot.digest, sequence: 4, operation: "read_diff", offset: 3, length: 3 });
    expect(gap.broker.coverageProof()).toMatchObject({ diffRanges: [{ offset: 0, bytesRead: 2, eof: false }, { offset: 3, bytesRead: 3, eof: true }], complete: false });
  });

  test("host coverage proof accepts overlapping contiguous diff reads only through exact EOF", () => {
    const { registry } = admitted();
    const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new TextEncoder().encode("abcdef"), files: new Map(), ciSummary: {}, prMetadata: {} });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "manifest" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 1, operation: "pr_metadata" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 2, operation: "ci_summary" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 3, operation: "read_diff", offset: 0, length: 4 });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 4, operation: "read_diff", offset: 3, length: 3 });
    const proof = broker.coverageProof();
    expect(proof.complete).toBeTrue();
    expect(proof.diffRanges).toEqual([{ offset: 0, bytesRead: 4, eof: false }, { offset: 3, bytesRead: 3, eof: true }]);
    expect(Object.isFrozen(proof)).toBeTrue();
    expect(Object.isFrozen(proof.diffRanges)).toBeTrue();
  });

  test("native fact broker admits large diffs and proves coverage across bounded reads", () => {
    const { registry } = admitted();
    const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const diff = new Uint8Array(304_339);
    diff.fill("+".charCodeAt(0));
    const snapshot = createReviewFactSnapshotV1({
      repository: { owner: "o", name: "r" },
      pullRequestNumber: 1,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      generation: "g1",
      manifest: [],
      diff,
      files: new Map(),
      ciSummary: {},
      prMetadata: {},
    });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "manifest" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 1, operation: "pr_metadata" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 2, operation: "ci_summary" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 3, operation: "read_diff", offset: 0, length: 200_000 });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 4, operation: "read_diff", offset: 200_000, length: 200_000 });

    expect(snapshot.diff.byteLength).toBeLessThan(MAX_REVIEW_FACT_DIFF_BYTES_V1);
    expect(broker.coverageProof()).toMatchObject({
      diffByteLength: 304_339,
      complete: true,
    });
  });

  test("host coverage proof requires an explicit EOF read for an empty diff", () => {
    const { registry } = admitted();
    const allocation = registry.bind(allocationId, protocolLaneNonce, protocolSessionNonce);
    const snapshot = createReviewFactSnapshotV1({ repository: { owner: "o", name: "r" }, pullRequestNumber: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), generation: "g1", manifest: [], diff: new Uint8Array(), files: new Map(), ciSummary: {}, prMetadata: {} });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 0, operation: "manifest" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 1, operation: "pr_metadata" });
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 2, operation: "ci_summary" });
    expect(broker.coverageProof().complete).toBeFalse();
    broker.read({ allocationId, generation: "g1", snapshotDigest: snapshot.digest, sequence: 3, operation: "read_diff", offset: 0, length: 1 });
    expect(broker.coverageProof()).toMatchObject({ diffRanges: [{ offset: 0, bytesRead: 0, eof: true }], complete: true });
  });
});
