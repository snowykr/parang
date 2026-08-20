import { describe, expect, test } from "bun:test";
import { DEFAULT_GJC_PRESET, resolveGjcPreset, validateGjcPreset } from "../src/config/gjc-preset.js";
import { createGjcControllerSession } from "../src/runtime/gjc-controller-session.js";
import { GjcLaneAdmissionError, GjcLaneAdmissionRegistry, type GjcControllerSessionId, type GjcLaneAllocationId } from "../src/runtime/gjc-lane-admission.js";
import { createReviewFactSnapshotV1, GjcLaneReadBroker } from "../src/runtime/gjc-lane-broker.js";

const controllerId = "controller-1" as GjcControllerSessionId;
const allocationId = "allocation-1" as GjcLaneAllocationId;
const protocolLaneNonce = "lane-nonce-1";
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
    expect(received).toMatchObject({ cwd: "/worktree", agentDir: "/service/gjc", activeModelProfile: "alternate", enableMcpAutoload: false, taskDepth: 0, toolNames: ["host_git"] });
    expect(result.id).toBe(controllerId);
    await result.dispose();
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
    expect(broker.read(request)).toEqual({ encoding: "utf8", offset: 0, bytesRead: 3, eof: true, text: "abc" });
    expect(() => broker.read({ ...request, allocationId: "foreign" as GjcLaneAllocationId })).toThrow("foreign");
    expect(() => broker.read({ ...request, sequence: 1, path: "../../token" })).toThrow("invalid");
    expect(() => broker.read({ ...request, sequence: 0 })).toThrow("replayed");
    const limited = new GjcLaneReadBroker(allocation, snapshot, 1);
    expect(limited.read(request)).toEqual({ encoding: "utf8", offset: 0, bytesRead: 3, eof: true, text: "abc" });
    expect(() => limited.read({ ...request, sequence: 1 })).toThrow("budget");
    expect(Object.keys(broker)).not.toContain("command");
    expect(Object.keys(broker)).not.toContain("network");
    expect(Object.keys(broker)).not.toContain("environment");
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
