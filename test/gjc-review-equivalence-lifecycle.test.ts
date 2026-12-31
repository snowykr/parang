import { expect, test } from "bun:test";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { NativeReviewAnalysis, ReviewAxis } from "../src/review/analysis.js";
import type { AttributionIndependentEvidence } from "../src/review/attribution.js";
import * as equivalenceModule from "../src/runtime/gjc-review-equivalence.js";
import {
  applyEquivalenceConfirmation,
  buildEquivalenceGroups,
  collectEquivalenceOrigins,
  confirmEquivalenceProofs,
  EQUIVALENCE_MAX_EXTRA_TASKS,
  type EquivalenceAcceptedSubmission,
  type EquivalenceFreshProof,
  type EquivalenceOrigin,
  type EquivalenceSnapshot,
  freezeEquivalenceSnapshot,
  matchEquivalenceOrigins,
  selectEquivalencePlan,
} from "../src/runtime/gjc-review-equivalence.js";
import {
  REVIEW_CRITIC_EVIDENCE_ERROR,
  ReviewCriticEvidence,
  type ReviewEquivalenceBatch,
} from "../src/runtime/gjc-review-evidence.js";

type Finding = NativeReviewAnalysis["findings"][number];

const AXES = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
type Axis = (typeof AXES)[number];

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MODEL_TEXT = '{"schemaVersion":2,"findings":[]}';
const DEFAULT_QUOTE = "  return a - b;";
const SECRET = "PRIVATE_EQUIVALENCE_ASSIGNMENT_RESULT_SENTINEL";

const citation: AttributionIndependentEvidence = {
  revision: "head",
  path: "src/app.ts",
  startLine: 2,
  endLine: 2,
  quote: DEFAULT_QUOTE,
};

const scheduledResult = {
  content: [{ type: "text", text: SECRET }],
  details: { projectAgentsDir: null, results: [], async: { state: "running", jobId: "0-A1", type: "task" } },
};

function witness(quote: string): Pick<Finding, "evidence" | "attribution"> {
  return {
    evidence: { revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote },
    attribution: {
      trigger: "A caller invokes add expecting both arguments combined.",
      before: "The function returned the sum before this change.",
      after: "The function returns a subtraction after this change.",
      causalPath: "The return expression changed from addition to subtraction.",
      anchors: [{ revision: "head", path: "src/app.ts", startLine: 2, endLine: 2, quote }],
    },
  };
}

function claim(axis: ReviewAxis, label: string, overrides: Partial<Finding> = {}): Finding {
  return {
    severity: "P1",
    title: `${label} title`,
    explanation: `${label} explanation`,
    action: `${label} action`,
    blocking: true,
    axes: [axis],
    ...witness(DEFAULT_QUOTE),
    ...overrides,
  };
}

function submission(axis: ReviewAxis, ...findings: Finding[]): EquivalenceAcceptedSubmission {
  return { axis, findings };
}

function validSubmission(axis: Axis, findings: readonly Finding[] = []) {
  return { findings: [...findings], coverage: { [axis]: `${axis} scope and evidence inspected.` }, limitations: [] };
}

function setupSnapshot(
  submissions: readonly EquivalenceAcceptedSubmission[],
  options: { readonly hostFindings?: readonly Finding[]; readonly modelText?: string } = {},
) {
  const origins = collectEquivalenceOrigins(submissions);
  const surviving = options.hostFindings ?? submissions.flatMap((entry) => [...entry.findings]);
  const match = matchEquivalenceOrigins(origins, surviving);
  const grouping = buildEquivalenceGroups(match.candidates);
  const plan = selectEquivalencePlan(grouping.groups, { remainingSteeringTurns: 1 });
  const snapshot = freezeEquivalenceSnapshot({
    headSha: HEAD,
    baseSha: BASE,
    hostFindings: surviving,
    origins,
    groups: grouping.groups,
    plan,
    modelText: options.modelText ?? MODEL_TEXT,
  });
  return { origins, surviving, match, grouping, plan, snapshot };
}

function gateFixture() {
  let statuses: Array<"completed" | "failed" | "cancelled" | "running" | "paused" | "queued"> = [];
  const gate = new ReviewCriticEvidence(() => statuses);
  const event = (value: unknown) => gate.observeSession(value as AgentSessionEvent);
  const id = (axis: Axis) => `0-Session123.${AXES.indexOf(axis) + 7}-${axis}`;
  const dispatch = () =>
    event({
      type: "tool_execution_start",
      toolName: "task",
      toolCallId: "initial",
      args: {
        agent: "critic",
        tasks: AXES.map((axis) => ({ id: axis, inheritContext: "none", assignment: SECRET })),
      },
    });
  const taskEnd = (toolCallId = "initial", result: unknown = scheduledResult) =>
    event({ type: "tool_execution_end", toolName: "task", toolCallId, result, isError: false });
  const lifecycle = (status: string, actualId: string) =>
    gate.observeLifecycle({
      id: actualId,
      index: 0,
      agent: "critic",
      agentSource: "project",
      status,
      description: SECRET,
    });
  const progress = (
    axis: Axis,
    findings: readonly Finding[] = [],
    actualId = id(axis),
    status = "completed",
    yielded: unknown = [{ status: "success", data: validSubmission(axis, findings) }],
  ) =>
    gate.observeProgress({
      agent: "critic",
      assignment: SECRET,
      progress: { id: actualId, agent: "critic", status, extractedToolData: { yield: yielded } },
    });
  const candidate = () =>
    event({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reviewed." }] },
    });
  const completeCohort = (byAxis: Partial<Record<Axis, readonly Finding[]>> = {}) => {
    dispatch();
    taskEnd();
    for (const axis of AXES) {
      lifecycle("started", id(axis));
      progress(axis, byAxis[axis] ?? []);
      lifecycle("completed", id(axis));
    }
    statuses = AXES.map(() => "completed");
    candidate();
  };
  return { gate, event, id, dispatch, taskEnd, lifecycle, progress, candidate, completeCohort };
}

/** Host-owned evidence adapter methods: gate descriptors plus a separate volatile batch. */
type EquivalenceEvidenceGate = {
  requireEquivalenceBatch(snapshot: EquivalenceSnapshot): ReviewEquivalenceBatch;
  equivalenceOrigins(survivingFindings: readonly Finding[]): readonly EquivalenceOrigin[];
};

const gateBatches = new WeakMap<ReviewCriticEvidence, ReviewEquivalenceBatch>();

function requireEquivalenceBatch(gate: ReviewCriticEvidence, snapshot: EquivalenceSnapshot): ReviewEquivalenceBatch {
  const method = (gate as unknown as Partial<EquivalenceEvidenceGate>).requireEquivalenceBatch;
  if (typeof method !== "function") throw new Error("Missing ReviewCriticEvidence.requireEquivalenceBatch");
  const batch = method.call(gate, snapshot);
  if (batch === undefined) throw new Error("Missing equivalence batch instance");
  gateBatches.set(gate, batch);
  return batch;
}

function batchFor(gate: ReviewCriticEvidence): ReviewEquivalenceBatch {
  const batch = gateBatches.get(gate);
  if (batch === undefined) throw new Error("Missing active equivalence batch");
  return batch;
}

function equivalenceOrigins(
  gate: ReviewCriticEvidence,
  survivingFindings: readonly Finding[],
): readonly EquivalenceOrigin[] {
  const method = (gate as unknown as Partial<EquivalenceEvidenceGate>).equivalenceOrigins;
  if (typeof method !== "function") throw new Error("Missing ReviewCriticEvidence.equivalenceOrigins");
  return method.call(gate, survivingFindings);
}

function equivalenceProofs(gate: ReviewCriticEvidence): readonly unknown[] {
  return batchFor(gate).equivalenceProofs();
}

function canonicalizeTaskArgs(
  gate: ReviewCriticEvidence,
  toolCallId: string,
  args: unknown,
): { readonly block: true; readonly reason: string } | undefined {
  return gate.canonicalizeTaskArgs(toolCallId, args, batchFor(gate));
}

/** Proposed producer helper (see yield report for the API contract). */
type OptionalCutoffInput = {
  readonly deadlineAt: number;
  readonly now: number;
  readonly reserveMs: number;
  readonly minimumStartMs: number;
};
type OptionalCutoff = { readonly cutoffAt: number; readonly startable: boolean };

function equivalenceOptionalCutoff(input: OptionalCutoffInput): OptionalCutoff {
  const method = (
    equivalenceModule as unknown as {
      readonly equivalenceOptionalCutoff?: (input: OptionalCutoffInput) => OptionalCutoff;
    }
  ).equivalenceOptionalCutoff;
  if (typeof method !== "function") throw new Error("Missing equivalenceOptionalCutoff");
  return method(input);
}

function proofFor(
  snapshot: EquivalenceSnapshot,
  pairIndex = 0,
  overrides: Partial<EquivalenceFreshProof> = {},
): EquivalenceFreshProof {
  const pair = snapshot.pairs[pairIndex]!;
  return {
    snapshotDigest: snapshot.snapshotDigest,
    pairId: pair.pairId,
    assignment: pair.assignment,
    sameRootCause: true,
    sameImpact: true,
    sameFix: true,
    preservesClaims: true,
    evidence: [citation],
    ...overrides,
  };
}

function equivalenceData(proof: unknown) {
  return {
    findings: [],
    coverage: { equivalence: "Compared the frozen pair against pinned evidence." },
    limitations: [],
    equivalence: proof,
  };
}

function successYield(data: unknown) {
  return [{ status: "success", data, error: null }];
}

function childFor(taskId: string): string {
  return `0-Session123.30-${taskId}`;
}

function observeChildLifecycle(gate: ReviewCriticEvidence, childId: string, status: string): void {
  gate.observeLifecycle(
    {
      id: childId,
      index: 0,
      agent: "critic",
      agentSource: "project",
      status,
      description: SECRET,
    },
    batchFor(gate),
  );
}

function observeChildProgress(
  gate: ReviewCriticEvidence,
  childId: string,
  assignment: string,
  yielded: unknown,
  status = "completed",
): void {
  gate.observeProgress(
    {
      agent: "critic",
      assignment,
      progress: { id: childId, agent: "critic", status, extractedToolData: { yield: yielded } },
    },
    batchFor(gate),
  );
}

function completeAcceptedGate(
  byAxis: Partial<Record<Axis, readonly Finding[]>>,
  overrides?: { readonly modelText?: string },
) {
  const f = gateFixture();
  f.completeCohort(byAxis);
  const submissions = AXES.flatMap((axis) => {
    const findings = byAxis[axis] ?? [];
    return findings.length === 0 ? [] : [submission(axis, ...findings)];
  });
  const environment = setupSnapshot(submissions, overrides);
  return { f, environment };
}

// ---------------------------------------------------------------------------
// Existing equivalence interface: origin preservation and ledger immutability
// ---------------------------------------------------------------------------

test("a single accepted submission preserves every finding origin in order, including non-blocking P2/P3", () => {
  const blocking = claim("A2", "alpha");
  const nonBlocking = claim("A2", "beta", { severity: "P2", blocking: false });
  const minor = claim("A2", "gamma", { severity: "P3", blocking: false });
  const origins = collectEquivalenceOrigins([submission("A2", blocking, nonBlocking, minor)]);

  expect(origins.map((origin) => [origin.key, origin.axis, origin.ordinal])).toEqual([
    ["A2:0", "A2", 0],
    ["A2:1", "A2", 1],
    ["A2:2", "A2", 2],
  ]);
  expect(origins[0]!.finding).toEqual(blocking);
  expect(origins[1]!.finding.severity).toBe("P2");
  expect(origins[1]!.finding.blocking).toBe(false);
  expect(origins[2]!.finding.severity).toBe("P3");
});

test("collected origins and frozen snapshots do not share caller-mutable accepted ledgers", () => {
  const finding = claim("A1", "alpha");
  const { origins, snapshot } = setupSnapshot([submission("A1", finding)], { hostFindings: [finding] });
  const originalDigest = origins[0]!.digest;
  const originalTitle = origins[0]!.finding.title;
  const originalQuote = origins[0]!.finding.evidence.quote;
  const frozenQuote = snapshot.hostFindings[0]!.evidence.quote;

  (finding.evidence as { quote: string }).quote = "tampered";
  (finding as { title: string }).title = "tampered";

  expect(origins[0]!.finding.title).toBe(originalTitle);
  expect(origins[0]!.finding.evidence.quote).toBe(originalQuote);
  expect(origins[0]!.digest).toBe(originalDigest);
  expect(snapshot.hostFindings[0]!.evidence.quote).toBe(frozenQuote);
});

test("applyEquivalenceConfirmation leaves the frozen host findings and groups untouched", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const environment = setupSnapshot([submission("A1", a1), submission("A2", a2)]);
  const beforeSnapshot = JSON.stringify(environment.snapshot);
  const beforeGroups = JSON.stringify(environment.grouping.groups);
  const confirmation = confirmEquivalenceProofs(environment.snapshot, [proofFor(environment.snapshot)], () => true);
  expect(confirmation.confirmed).toBe(true);

  const replacement = applyEquivalenceConfirmation(environment.snapshot, environment.grouping.groups, confirmation);
  expect(replacement.replaced).toBe(true);
  expect(JSON.stringify(environment.snapshot)).toBe(beforeSnapshot);
  expect(JSON.stringify(environment.grouping.groups)).toBe(beforeGroups);
});

// ---------------------------------------------------------------------------
// Producer cutoff contract
// ---------------------------------------------------------------------------

test("equivalenceOptionalCutoff preserves the outer deadline and refuses a start without the batch window", () => {
  const comfortable = equivalenceOptionalCutoff({
    deadlineAt: 10_000,
    now: 1_000,
    reserveMs: 1_500,
    minimumStartMs: 2_000,
  });
  expect(comfortable.cutoffAt).toBe(8_500);
  expect(comfortable.startable).toBe(true);
  expect(comfortable.cutoffAt).toBeLessThanOrEqual(10_000);

  const late = equivalenceOptionalCutoff({
    deadlineAt: 10_000,
    now: 7_000,
    reserveMs: 1_500,
    minimumStartMs: 2_000,
  });
  expect(late.cutoffAt).toBe(8_500);
  expect(late.startable).toBe(false);
  expect(late.cutoffAt).toBeLessThanOrEqual(10_000);
});

// ---------------------------------------------------------------------------
// Evidence adapter: host-issued assignment only
// ---------------------------------------------------------------------------

test("optional equivalence tasks reach the critic only with the host-issued exact pair assignment", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  expect(environment.snapshot.pairs).toHaveLength(1);
  const pair = environment.snapshot.pairs[0]!;

  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    context: SECRET,
    schema: SECRET,
    tasks: [
      {
        id: "eq1",
        description: SECRET,
        inheritContext: "full",
        executionMode: "shared",
        assignment: pair.assignment,
      },
    ],
  };
  const blocked = canonicalizeTaskArgs(f.gate, "equivalence-batch", args);
  expect(blocked).toBeUndefined();

  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  expect(hostAssignment).toContain(pair.assignment);
  expect(hostAssignment).not.toContain(SECRET);
  expect(tasks[0]!.inheritContext).toBe("none");
  expect(Object.hasOwn(args, "context")).toBe(false);
  expect(Object.hasOwn(args, "schema")).toBe(false);

  const childId = childFor("eq1");
  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, hostAssignment, successYield(equivalenceData(proofFor(environment.snapshot))));
  observeChildLifecycle(f.gate, childId, "completed");

  const proofs = equivalenceProofs(f.gate);
  expect(proofs).toHaveLength(1);
  const confirmation = confirmEquivalenceProofs(environment.snapshot, proofs, () => true);
  expect(confirmation.confirmed).toBe(true);
  const replacement = applyEquivalenceConfirmation(environment.snapshot, environment.grouping.groups, confirmation);
  expect(replacement.replaced).toBe(true);
  expect(replacement.findings).toHaveLength(1);
});

test.each([
  "model-authored assignment",
  "pair assignment with a suffix",
  "pair assignment with a prefix",
  "another frozen assignment",
] as const)("an equivalence task with %s never produces a confirmable proof", (mode) => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  expect(environment.snapshot.pairs).toHaveLength(1);
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const suppliedAssignment =
    mode === "model-authored assignment"
      ? `Review these two findings. ${SECRET}`
      : mode === "pair assignment with a suffix"
        ? `${pair.assignment} extra model text`
        : mode === "pair assignment with a prefix"
          ? `prefix ${pair.assignment}`
          : "f".repeat(64);

  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: suppliedAssignment }],
  };
  const blocked = canonicalizeTaskArgs(f.gate, "model-equivalence-call", args);
  if (blocked?.block !== true) {
    const tasks = args.tasks as Array<Record<string, unknown>>;
    const assignment = tasks[0]!.assignment as string;
    const childId = childFor("eq1");
    observeChildLifecycle(f.gate, childId, "started");
    observeChildProgress(f.gate, childId, assignment, successYield(equivalenceData(proofFor(environment.snapshot))));
    observeChildLifecycle(f.gate, childId, "completed");
  }

  const confirmation = confirmEquivalenceProofs(environment.snapshot, equivalenceProofs(f.gate), () => true);
  expect(confirmation.confirmed).toBe(false);
  const replacement = applyEquivalenceConfirmation(environment.snapshot, environment.grouping.groups, confirmation);
  expect(replacement.replaced).toBe(false);
  expect(replacement.fallback).not.toBeNull();
});

// ---------------------------------------------------------------------------
// Evidence adapter: completion, valid yield and lifecycle termination
// ---------------------------------------------------------------------------

test("a fresh optional critic confirms only after a valid success yield and completed lifecycle", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  const childId = childFor("eq1");

  observeChildLifecycle(f.gate, childId, "started");
  expect(equivalenceProofs(f.gate)).toEqual([]);

  observeChildProgress(f.gate, childId, hostAssignment, successYield(equivalenceData(proofFor(environment.snapshot))));
  // Progress completion alone is not enough; the child lifecycle must end completed.
  expect(equivalenceProofs(f.gate)).toEqual([]);

  observeChildLifecycle(f.gate, childId, "completed");
  const proofs = equivalenceProofs(f.gate);
  expect(proofs).toHaveLength(1);
  expect(confirmEquivalenceProofs(environment.snapshot, proofs, () => true).confirmed).toBe(true);
});

test.each([
  "missing equivalence payload",
  "failed yield status",
  "placeholder equivalence proof",
  "false proof field",
] as const)("invalid optional critic yield (%s) keeps the frozen F_host fallback", (mode) => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  const childId = childFor("eq1");

  const yielded =
    mode === "missing equivalence payload"
      ? successYield(validSubmission("A1"))
      : mode === "failed yield status"
        ? [{ status: "error", data: null, error: "provider failed" }]
        : mode === "placeholder equivalence proof"
          ? successYield(equivalenceData(null))
          : successYield(equivalenceData(proofFor(environment.snapshot, 0, { sameFix: false })));

  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, hostAssignment, yielded);
  observeChildLifecycle(f.gate, childId, "completed");

  const confirmation = confirmEquivalenceProofs(environment.snapshot, equivalenceProofs(f.gate), () => true);
  expect(confirmation.confirmed).toBe(false);
  const replacement = applyEquivalenceConfirmation(environment.snapshot, environment.grouping.groups, confirmation);
  expect(replacement.replaced).toBe(false);
  expect(replacement.fallback).not.toBeNull();
  expect(typeof f.gate.candidateLedger()).toBe("string");
});

test.each([
  "failed",
  "aborted",
  "paused",
] as const)("an optional critic ending %s never confirms and never revokes the accepted original", (terminal) => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const ledgerBefore = f.gate.candidateLedger();
  const failuresBefore = f.gate.summary().criticFailures;
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  const childId = childFor("eq1");

  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, hostAssignment, successYield(equivalenceData(proofFor(environment.snapshot))));
  observeChildLifecycle(f.gate, childId, terminal);

  expect(confirmEquivalenceProofs(environment.snapshot, equivalenceProofs(f.gate), () => true).confirmed).toBe(false);
  expect(f.gate.candidateLedger()).toBe(ledgerBefore);
  expect(f.gate.summary().rejection).toBeNull();
  expect(f.gate.summary().criticFailures).toEqual(failuresBefore);
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

// ---------------------------------------------------------------------------
// Evidence adapter: stale, duplicate, pre-confirmation submission, ledger tampering
// ---------------------------------------------------------------------------

test("a failed child's late completion is stale and cannot confirm", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  const childId = childFor("eq1");

  observeChildLifecycle(f.gate, childId, "started");
  observeChildLifecycle(f.gate, childId, "failed");
  observeChildProgress(f.gate, childId, hostAssignment, successYield(equivalenceData(proofFor(environment.snapshot))));
  observeChildLifecycle(f.gate, childId, "completed");

  expect(confirmEquivalenceProofs(environment.snapshot, equivalenceProofs(f.gate), () => true).confirmed).toBe(false);
});

test("a child reporting a different assignment or an initial reused identity cannot confirm", () => {
  for (const mode of ["wrong assignment", "reused initial critic"] as const) {
    const a1 = claim("A1", "alpha");
    const a2 = claim("A2", "beta");
    const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
    const pair = environment.snapshot.pairs[0]!;
    requireEquivalenceBatch(f.gate, environment.snapshot);
    const args: Record<string, unknown> = {
      agent: "critic",
      tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
    };
    expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
    const tasks = args.tasks as Array<Record<string, unknown>>;
    const hostAssignment = tasks[0]!.assignment as string;
    const childId = mode === "reused initial critic" ? f.id("A1") : childFor("eq1");
    const assignment = mode === "wrong assignment" ? "e".repeat(64) : hostAssignment;

    observeChildLifecycle(f.gate, childId, "started");
    observeChildProgress(f.gate, childId, assignment, successYield(equivalenceData(proofFor(environment.snapshot))));
    observeChildLifecycle(f.gate, childId, "completed");

    expect(confirmEquivalenceProofs(environment.snapshot, equivalenceProofs(f.gate), () => true).confirmed).toBe(false);
  }
});

test("older snapshot proofs are stale against a newer frozen snapshot", () => {
  const a1 = claim("A1", "alpha");
  const olderSubmissions = [submission("A1", a1), submission("A2", claim("A2", "beta"))];
  const newerSubmissions = [submission("A1", a1), submission("A2", claim("A2", "beta revised"))];
  const older = setupSnapshot(olderSubmissions, { modelText: '{"schemaVersion":2,"findings":[0]}' });
  const newer = setupSnapshot(newerSubmissions, { modelText: '{"schemaVersion":2,"findings":[1]}' });
  expect(older.snapshot.snapshotDigest).not.toBe(newer.snapshot.snapshotDigest);
  expect(older.snapshot.pairs[0]!.assignment).not.toBe(newer.snapshot.pairs[0]!.assignment);

  const staleProof = proofFor(older.snapshot);
  const confirmation = confirmEquivalenceProofs(newer.snapshot, [staleProof], () => true);
  expect(confirmation.confirmed).toBe(false);
  const reasons = confirmation.rejections.map((entry) => entry.reason);
  expect(reasons.some((reason) => reason === "snapshot_mismatch" || reason === "unexpected")).toBe(true);
  const replacement = applyEquivalenceConfirmation(newer.snapshot, newer.grouping.groups, confirmation);
  expect(replacement.replaced).toBe(false);
  expect(replacement.fallback).toBe("not_confirmed");
});

test("duplicate task call, duplicate target or second batch is rejected or never confirms", () => {
  const findings = [claim("A1", "alpha"), claim("A2", "beta"), claim("A3", "gamma")];
  const { f, environment } = completeAcceptedGate({ A1: [findings[0]!], A2: [findings[1]!], A3: [findings[2]!] });
  expect(environment.snapshot.pairs).toHaveLength(EQUIVALENCE_MAX_EXTRA_TASKS);
  const [firstPair, secondPair] = environment.snapshot.pairs as [
    EquivalenceSnapshot["pairs"][number],
    EquivalenceSnapshot["pairs"][number],
  ];
  requireEquivalenceBatch(f.gate, environment.snapshot);

  const duplicateIds: Record<string, unknown> = {
    agent: "critic",
    tasks: [
      { id: "eq1", inheritContext: "none", assignment: firstPair.assignment },
      { id: "eq1", inheritContext: "none", assignment: secondPair.assignment },
    ],
  };
  expect(canonicalizeTaskArgs(f.gate, "duplicate-ids", duplicateIds)?.block).toBe(true);

  const duplicateTarget: Record<string, unknown> = {
    agent: "critic",
    tasks: [
      { id: "eq1", inheritContext: "none", assignment: firstPair.assignment },
      { id: "eq2", inheritContext: "none", assignment: firstPair.assignment },
    ],
  };
  expect(canonicalizeTaskArgs(f.gate, "duplicate-target", duplicateTarget)?.block).toBe(true);

  const firstBatch: Record<string, unknown> = {
    agent: "critic",
    tasks: [
      { id: "eq1", inheritContext: "none", assignment: firstPair.assignment },
      { id: "eq2", inheritContext: "none", assignment: secondPair.assignment },
    ],
  };
  expect(canonicalizeTaskArgs(f.gate, "first-batch", firstBatch)).toBeUndefined();

  const secondBatch: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq3", inheritContext: "none", assignment: firstPair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "second-batch", secondBatch)?.block).toBe(true);
});

test("a duplicate delivery of the same completed yield does not create a second proof", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  const childId = childFor("eq1");
  const yielded = successYield(equivalenceData(proofFor(environment.snapshot)));

  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, hostAssignment, yielded);
  observeChildLifecycle(f.gate, childId, "completed");
  expect(equivalenceProofs(f.gate)).toHaveLength(1);

  observeChildProgress(f.gate, childId, hostAssignment, yielded);
  observeChildLifecycle(f.gate, childId, "completed");
  const proofs = equivalenceProofs(f.gate);
  expect(proofs).toHaveLength(1);
  expect(confirmEquivalenceProofs(environment.snapshot, proofs, () => true).confirmed).toBe(true);

  const duplicated = confirmEquivalenceProofs(
    environment.snapshot,
    proofs[0] ? [proofs[0], proofs[0]] : [],
    () => true,
  );
  expect(duplicated.confirmed).toBe(false);
  expect(duplicated.rejections.map((entry) => entry.reason)).toContain("duplicate");
});

test("a child submission observed before the host admits the task call cannot confirm later", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const childId = childFor("eq1");

  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, pair.assignment, successYield(equivalenceData(proofFor(environment.snapshot))));
  observeChildLifecycle(f.gate, childId, "completed");
  expect(equivalenceProofs(f.gate)).toEqual([]);

  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "late-admission", args)).toBeUndefined();
  expect(confirmEquivalenceProofs(environment.snapshot, equivalenceProofs(f.gate), () => true).confirmed).toBe(false);
});

test("optional equivalence work never edits the original candidate ledger or acceptance", () => {
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const { f, environment } = completeAcceptedGate({ A1: [a1], A2: [a2] });
  const ledgerBefore = f.gate.candidateLedger();
  expect(typeof ledgerBefore).toBe("string");
  const summaryBefore = f.gate.summary();
  const pair = environment.snapshot.pairs[0]!;
  requireEquivalenceBatch(f.gate, environment.snapshot);
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const tasks = args.tasks as Array<Record<string, unknown>>;
  const hostAssignment = tasks[0]!.assignment as string;
  const childId = childFor("eq1");
  const injected = claim("A2", "injected", { title: "injected candidate title" });
  const tamperedData = {
    findings: [injected],
    coverage: { equivalence: "Checked." },
    limitations: [],
    equivalence: proofFor(environment.snapshot),
    countercheck: { candidate: "A1:1", outcome: "refuted", evidence: "x", residualImpact: "x" },
    attributionCheck: {},
  };

  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, hostAssignment, successYield(tamperedData));
  observeChildLifecycle(f.gate, childId, "completed");

  expect(f.gate.candidateLedger()).toBe(ledgerBefore);
  expect(f.gate.summary().rejection).toBeNull();
  expect(f.gate.summary().criticFailures).toEqual(summaryBefore.criticFailures);
  expect(f.gate.summary().controlRecovery).toEqual(summaryBefore.controlRecovery);
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

// ---------------------------------------------------------------------------
// Evidence adapter: origins from the final accepted submissions
// ---------------------------------------------------------------------------

test("equivalenceOrigins preserves every finding and ordinal of one final accepted submission", () => {
  const a2Blocking = claim("A2", "alpha");
  const a2P2 = claim("A2", "beta", { severity: "P2", blocking: false });
  const { f, environment } = completeAcceptedGate({ A2: [a2Blocking, a2P2] });
  const origins = equivalenceOrigins(f.gate, environment.surviving);
  const a2 = origins.filter((origin) => origin.axis === "A2");
  expect(a2.map((origin) => [origin.key, origin.ordinal])).toEqual([
    ["A2:0", 0],
    ["A2:1", 1],
  ]);
  expect(a2[0]!.finding.title).toBe(a2Blocking.title);
  expect(a2[1]!.finding.severity).toBe("P2");
  expect(a2[1]!.finding.blocking).toBe(false);

  const originalTitle = a2[0]!.finding.title;
  (a2[0]!.finding as { title: string }).title = "tampered";
  expect(equivalenceOrigins(f.gate, environment.surviving).find((origin) => origin.key === "A2:0")?.finding.title).toBe(
    originalTitle,
  );
});

test("equivalenceOrigins excludes a failed axis submission and keeps the replacement's findings", () => {
  const f = gateFixture();
  const replacement = claim("A1", "replacement");
  f.dispatch();
  f.taskEnd();
  for (const axis of AXES) {
    f.lifecycle("started", f.id(axis));
    if (axis === "A1") {
      f.progress("A1", [], f.id("A1"), "failed", []);
      f.lifecycle("failed", f.id("A1"));
    } else {
      f.progress(axis);
      f.lifecycle("completed", f.id(axis));
    }
  }
  f.event({
    type: "tool_execution_start",
    toolName: "task",
    toolCallId: "replace-A1",
    args: {
      agent: "critic",
      tasks: [{ id: "A1", inheritContext: "none", assignment: SECRET }],
    },
  });
  f.event({
    type: "tool_execution_end",
    toolName: "task",
    toolCallId: "replace-A1",
    result: scheduledResult,
    isError: false,
  });
  const replacementId = "0-Session123.20-A1";
  f.lifecycle("started", replacementId);
  f.progress("A1", [replacement], replacementId);
  f.lifecycle("completed", replacementId);
  f.event({
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reviewed." }] },
  });

  const origins = equivalenceOrigins(f.gate, [replacement]);
  const a1 = origins.filter((origin) => origin.axis === "A1");
  expect(a1).toHaveLength(1);
  expect(a1[0]!.key).toBe("A1:0");
  expect(a1[0]!.finding.title).toBe(replacement.title);
});

test("equivalenceOrigins reconstructs only descriptors whose exact hash matches a surviving host finding", () => {
  const alpha = claim("A2", "alpha");
  const beta = claim("A2", "beta", { severity: "P2", blocking: false });
  const { f, environment } = completeAcceptedGate({ A2: [alpha, beta] });
  const origins = equivalenceOrigins(f.gate, [environment.surviving[1]!]);
  expect(origins.map((origin) => [origin.key, origin.ordinal, origin.finding.title])).toEqual([
    ["A2:1", 1, beta.title],
  ]);
  expect(equivalenceOrigins(f.gate, [{ ...beta, title: "changed after host freeze" }])).toEqual([]);
});

test("an equivalence batch cannot be registered before the original mandatory cohort is accepted", () => {
  const f = gateFixture();
  const a1 = claim("A1", "alpha");
  const a2 = claim("A2", "beta");
  const environment = setupSnapshot([submission("A1", a1), submission("A2", a2)]);
  expect(() => requireEquivalenceBatch(f.gate, environment.snapshot)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("#76-red: a normal A2/A6 union preserves both origins so differently expressed A3 equivalence work is reachable through the gate", () => {
  const a2 = claim("A2", "alpha");
  const a6 = claim("A6", "alpha");
  const a3 = claim("A3", "gamma");
  const union: Finding = { ...a2, axes: ["A2", "A6"] };
  const surviving = [union, a3];
  const f = gateFixture();
  f.completeCohort({ A2: [a2], A6: [a6], A3: [a3] });

  const origins = equivalenceOrigins(f.gate, surviving);
  expect(origins.map((origin) => origin.key).sort()).toEqual(["A2:0", "A3:0", "A6:0"]);

  const match = matchEquivalenceOrigins(origins, surviving);
  const grouping = buildEquivalenceGroups(match.candidates);
  const plan = selectEquivalencePlan(grouping.groups, { remainingSteeringTurns: 1 });
  expect(grouping.groups).toHaveLength(1);
  expect(plan.pairs).toHaveLength(1);
  const snapshot = freezeEquivalenceSnapshot({
    headSha: HEAD,
    baseSha: BASE,
    hostFindings: surviving,
    origins,
    groups: grouping.groups,
    plan,
    modelText: MODEL_TEXT,
  });
  requireEquivalenceBatch(f.gate, snapshot);
  expect(snapshot.pairs).toHaveLength(1);

  const pair = snapshot.pairs[0]!;
  const args: Record<string, unknown> = {
    agent: "critic",
    tasks: [{ id: "eq1", inheritContext: "none", assignment: pair.assignment }],
  };
  expect(canonicalizeTaskArgs(f.gate, "equivalence-batch", args)).toBeUndefined();
  const hostAssignment = (args.tasks as Array<Record<string, unknown>>)[0]!.assignment as string;
  const childId = childFor("eq1");
  observeChildLifecycle(f.gate, childId, "started");
  observeChildProgress(f.gate, childId, hostAssignment, successYield(equivalenceData(proofFor(snapshot))));
  observeChildLifecycle(f.gate, childId, "completed");

  const confirmation = confirmEquivalenceProofs(snapshot, equivalenceProofs(f.gate), () => true);
  expect(confirmation.confirmed).toBe(true);
  const replacement = applyEquivalenceConfirmation(snapshot, grouping.groups, confirmation);
  expect(replacement.replaced).toBe(true);
  expect(replacement.findings).toHaveLength(1);
});

test("#69-red: a normalized ./ A1/A2 union and a canonical A3 original keep their per-finding origin mappings", () => {
  const base = witness(DEFAULT_QUOTE);
  const dotted = {
    evidence: { ...base.evidence, path: "./src/app.ts" },
    attribution: {
      ...base.attribution,
      anchors: base.attribution.anchors.map((anchor) => ({ ...anchor, path: "./src/app.ts" })),
    },
  };
  const a1 = claim("A1", "shared", dotted);
  const a2 = claim("A2", "shared", dotted);
  const a3 = claim("A3", "shared");
  const union: Finding = claim("A1", "shared", { axes: ["A1", "A2"] });
  const surviving = [union, a3];
  const f = gateFixture();
  f.completeCohort({ A1: [a1], A2: [a2], A3: [a3] });

  const origins = equivalenceOrigins(f.gate, surviving);
  expect(origins.map((origin) => origin.key).sort()).toEqual(["A1:0", "A2:0", "A3:0"]);

  const match = matchEquivalenceOrigins(origins, surviving);
  expect(match.excluded).toEqual([]);
  expect(match.candidates.map((candidate) => [candidate.findingIndex, candidate.originKeys])).toEqual([
    [0, ["A1:0", "A2:0"]],
    [1, ["A3:0"]],
  ]);
});

test("#a9-red: overlapping extra axes keep the union and separate original per-index mapping", () => {
  const base = witness(DEFAULT_QUOTE);
  const dotted = {
    evidence: { ...base.evidence, path: "./src/app.ts" },
    attribution: {
      ...base.attribution,
      anchors: base.attribution.anchors.map((anchor) => ({ ...anchor, path: "./src/app.ts" })),
    },
  };
  const a1 = claim("A1", "shared", { ...dotted, axes: ["A1", "A2", "A3"] });
  const a2 = claim("A2", "shared", { ...dotted, axes: ["A2"] });
  const a3 = claim("A3", "shared", { axes: ["A2", "A3"] });
  const union: Finding = claim("A1", "shared", { axes: ["A1", "A2", "A3"] });
  const surviving = [union, a3];
  const f = gateFixture();
  f.completeCohort({ A1: [a1], A2: [a2], A3: [a3] });

  const origins = equivalenceOrigins(f.gate, surviving);
  expect(origins.map((origin) => origin.key).sort()).toEqual(["A1:0", "A2:0", "A3:0"]);

  const match = matchEquivalenceOrigins(origins, surviving);
  expect(match.excluded).toEqual([]);
  expect(match.candidates.map((candidate) => [candidate.findingIndex, candidate.originKeys])).toEqual([
    [0, ["A1:0", "A2:0"]],
    [1, ["A3:0"]],
  ]);
});
