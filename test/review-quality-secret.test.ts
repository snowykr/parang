import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/contracts/canonical.js";
import type { QualitySnapshot } from "../src/review/review-result.js";
import {
  detectReviewSecrets,
  scanReviewSecrets,
  UnsafeReviewSecretError,
  type ReviewSecretKind,
} from "../src/review/review-secret-safety.js";
import type { ReviewAnalysisCompletion, ReviewAnalysisRecord } from "../src/runtime/review-analysis-process.js";
import type { NativeLineageReceipt } from "../src/runtime/review-native-lineage.js";
import { ParangDatabase } from "../src/storage/database.js";
import { ReviewQualityStore } from "../src/storage/review-quality-store.js";

// Synthetic shape-only canaries, never provider credentials or a usable key.
const github = `ghp_${"SYNTHETIC_CANARY_0123456789".repeat(2)}`;
const awsAccess = "AKIASYNTHETIC0123456";
const awsSecret = "SyntheticCanaryAwsSecret".padEnd(40, "0");
const opaque = "SyntH3tic_C4nary_NoRealCr3dential_9Xq7";
const privateKey = "-----BEGIN PRIVATE KEY-----\nSYNTHETIC_NOT_A_REAL_PRIVATE_KEY\n-----END PRIVATE KEY-----";
const root = { agentId: "main", sessionId: "session-main" };
const lineage: NativeLineageReceipt = {
  rootAgentId: root.agentId,
  rootSessionId: root.sessionId,
  attempts: [],
  replacements: [],
};
const snapshot: Omit<QualitySnapshot, "runId"> = {
  version: 1,
  repositoryId: "fixture/repository",
  prNumber: 7,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeBaseSha: "c".repeat(40),
  corpusDigest: "1".repeat(64),
  allowedCommitIds: ["a".repeat(40), "b".repeat(40), "c".repeat(40)],
  scope: ["src/producer.ts"],
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(mode: "baseline" | "improved" = "baseline", file = false) {
  let now = 1_000;
  const directory = file ? mkdtempSync(join(tmpdir(), "parang-secret-canary-")) : null;
  if (directory) cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = directory ? join(directory, "quality.sqlite") : ":memory:";
  const db = new ParangDatabase(path);
  cleanups.push(() => db.close());
  const store = new ReviewQualityStore(db, () => now);
  const run = store.createRun({ mode, snapshot });
  store.bindRoot(run.runId, root);
  return {
    db,
    store,
    run,
    path,
    setNow(value: number) {
      now = value;
    },
  };
}

function wire(
  runId: string,
  payload: unknown,
  kind: ReviewAnalysisRecord["kind"] = "evidence",
  sequence = 1,
  child = false,
): ReviewAnalysisRecord {
  const raw = JSON.stringify(payload);
  return {
    runId,
    sequence,
    ...root,
    ...(child ? { agentId: "worker", sessionId: "session-worker" } : {}),
    taskDepth: child ? 1 : 0,
    toolCallId: `call-${sequence}`,
    kind,
    payload,
    sha256: sha256Hex(raw),
    bytes: Buffer.byteLength(raw),
  };
}

function evidence(observation = "The changed producer dereferences the input.") {
  return {
    version: 1,
    kind: "evidence",
    localKey: "synthetic-code",
    source: { kind: "code", sha: snapshot.headSha, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
    observation,
  };
}

function submitted(f: ReturnType<typeof fixture>) {
  f.store.appendRecord(wire(f.run.runId, evidence()));
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const final = {
    ...wire(f.run.runId, { permit, result: { body: "APPROVED\nSynthetic safe review." } }, "final", 2),
    nativeLineage: lineage,
  };
  f.store.appendRecord(final);
  f.store.receiveAttempt(f.run.runId, permit.attemptId, final.sequence);
  const completion: ReviewAnalysisCompletion = {
    runId: f.run.runId,
    final,
    sessionIds: [root.sessionId],
    recordCount: 2,
    nativeLineage: lineage,
  };
  return { permit, completion };
}

function privateExport(f: ReturnType<typeof fixture>): string {
  return JSON.stringify({
    run: f.store.getRun(f.run.runId),
    records: f.store.getRecords(f.run.runId),
    attempts: f.store.getAttempts(f.run.runId),
    result: f.store.getResult(f.run.runId),
    raw: f.db.sqlite.query("SELECT * FROM review_quality_records").all(),
    audit: f.db.sqlite.query("SELECT * FROM review_quality_secret_omissions").all(),
  });
}

test("scanner reports exact matched bytes, not surrounding source code or assignment syntax", () => {
  const examples: Array<[string, string, ReviewSecretKind]> = [
    [privateKey, privateKey, "pem_private_key"],
    [github, github, "github_token"],
    [`github_pat_${opaque}`, `github_pat_${opaque}`, "github_token"],
    [awsAccess, awsAccess, "aws_access_key"],
    [`AWS_SECRET_ACCESS_KEY=${awsSecret}`, awsSecret, "aws_secret_key"],
    [`sk-proj-${opaque}`, `sk-proj-${opaque}`, "provider_api_key"],
    [`sk-ant-api03-${opaque}`, `sk-ant-api03-${opaque}`, "provider_api_key"],
    [
      "xoxb-1234567890-1234567890-SyntheticCanary0123456789",
      "xoxb-1234567890-1234567890-SyntheticCanary0123456789",
      "slack_token",
    ],
    [`const api_key = "${opaque}";`, opaque, "credential_literal"],
    [`password: '${opaque}'`, opaque, "credential_literal"],
  ];
  for (const [source, secret, kind] of examples) {
    const input = { excerpt: `Source context\n${source}\nMore context` };
    const omissions = detectReviewSecrets(input);
    expect(omissions).toContainEqual({
      path: "$.excerpt",
      kind,
      sha256: sha256Hex(secret),
      bytes: Buffer.byteLength(secret),
    });
    expect(omissions).toEqual(detectReviewSecrets(input));
    expect(JSON.stringify(omissions)).not.toContain(secret);
  }
  expect(detectReviewSecrets({ api_key: opaque, AWS_SECRET_ACCESS_KEY: awsSecret })).toEqual([
    { path: "$.api_key", kind: "credential_literal", sha256: sha256Hex(opaque), bytes: Buffer.byteLength(opaque) },
    {
      path: "$.AWS_SECRET_ACCESS_KEY",
      kind: "aws_secret_key",
      sha256: sha256Hex(awsSecret),
      bytes: Buffer.byteLength(awsSecret),
    },
  ]);
});

test("ordinary identifiers, generic prose, short literals and unrelated opaque IDs remain unblocked", () => {
  expect(
    detectReviewSecrets({
      code: "const token = request.token; const api_key = process.env.API_KEY; const password = 'short';",
      notes: "Verify the password policy and token expiration. A private key block must never be logged.",
      example: "api_key = 'ordinary prose containing several words'; password: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa'",
      buildId: opaque,
      identifier: "sktest_auth_token_identifier_1234",
      privateKeyLabel: "-----BEGIN PRIVATE KEY-----",
      token: "a_long_but_ordinary_identifier",
    }),
  ).toEqual([]);
});

test("JSON locators cannot carry unsafe object keys or source path values", () => {
  const value = { source: { path: `credentials/${github}.ts` }, [github]: { password: opaque } };
  const result = detectReviewSecrets(value);
  expect(result.map((item) => item.path)).toEqual(["$.source.path", "$.*", "$.*.password"]);
  expect(JSON.stringify(result)).not.toContain(github);
  expect(JSON.stringify(result)).not.toContain(opaque);
  expect(detectReviewSecrets({ nested: [{ observation: github }] })[0]?.path).toBe("$.nested[0].observation");
});

test("bounded scanning rejects cycles and accessors without evaluating or reflecting input", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic[github] = cyclic;
  expect(() => detectReviewSecrets(cyclic)).toThrow("acyclic JSON");
  let reads = 0;
  const accessor = Object.defineProperty({}, "observation", {
    enumerable: true,
    get() {
      reads++;
      return github;
    },
  });
  expect(() => detectReviewSecrets(accessor)).toThrow("accessors");
  expect(reads).toBe(0);
});

test("omission-span overflow is explicit and retained count never pretends to be the total", () => {
  const result = scanReviewSecrets(Array.from({ length: 8_193 }, () => github));
  expect(result.omissions).toHaveLength(8_192);
  expect(result.omissionLimitExceeded).toBe(true);
  expect(result.omissions[8_191]?.path).toBe("$[8191]");
  expect(scanReviewSecrets(Array.from({ length: 8_192 }, () => github)).omissionLimitExceeded).toBe(false);
});

const unsafeEvents: Array<[string, string, () => unknown]> = [
  ["evidence", "$.payload.observation", () => evidence(github)],
  [
    "candidate",
    "$.payload.impact",
    () => ({
      version: 1,
      kind: "candidate",
      localKey: "candidate",
      location: { sha: snapshot.headSha, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
      title: "Credential in a changed source",
      failureCondition: "A source includes a token",
      impact: github,
      evidenceIds: ["synthetic-evidence"],
      counterevidenceIds: [],
    }),
  ],
  [
    "verification",
    "$.payload.rationale",
    () => ({
      version: 1,
      kind: "verification",
      candidateId: "candidate",
      candidateDigest: "1".repeat(64),
      outcome: "agrees",
      evidenceIds: ["synthetic-evidence"],
      counterevidenceIds: [],
      rationale: github,
    }),
  ],
  [
    "disposition",
    "$.payload.rationale",
    () => ({
      version: 1,
      kind: "disposition",
      candidateId: "candidate",
      state: "refuted",
      evidenceIds: [],
      counterevidenceIds: [],
      verificationIds: [],
      rationale: github,
    }),
  ],
];
for (const mode of ["baseline", "improved"] as const) {
  for (const child of [false, true]) {
    for (const [kind, path, payload] of unsafeEvents) {
      test(`${mode} ${child ? "child" : "root"} unsafe ${kind} commits only a hash/locator omission and fails the whole run`, () => {
        const f = fixture(mode);
        const original = wire(f.run.runId, payload(), "evidence", 1, child);
        const before = JSON.stringify(original);
        expect(() => f.store.appendRecord(original)).toThrow(UnsafeReviewSecretError);
        expect(JSON.stringify(original)).toBe(before);
        const records = f.store.getRecords(f.run.runId);
        expect(records.records).toEqual([]);
        expect(records.qualityRecords).toEqual([]);
        expect(records.secretOmissions).toEqual([
          {
            runId: original.runId,
            sequence: 1,
            agentId: original.agentId,
            sessionId: original.sessionId,
            toolCallId: original.toolCallId,
            kind: "evidence",
            payloadDigest: original.sha256,
            payloadBytes: original.bytes,
            omissions: [{ path, kind: "github_token", sha256: sha256Hex(github), bytes: Buffer.byteLength(github) }],
            omissionLimitExceeded: false,
            retainedCount: 1,
            createdAt: 1_000,
          },
        ]);
        expect(f.store.getRun(f.run.runId)).toMatchObject({
          status: "FAILED",
          reason: "source_secret_omitted",
          recordCount: 0,
          recordBytes: 0,
          basisSequence: 0,
          resultDigest: null,
        });
        expect(f.store.getResult(f.run.runId)).toBeNull();
        expect(f.store.readPublicationAuthority(f.run.runId, "0".repeat(64))).toBeNull();
        expect(privateExport(f)).not.toContain(github);
        expect(() => f.store.issueAttempt(f.run.runId, "initial")).toThrow("terminal");
      });
    }
  }
  test(`${mode} unsafe final including malformed unknown fields cannot enter repair or final storage`, () => {
    const f = fixture(mode);
    f.store.appendRecord(wire(f.run.runId, evidence()));
    const permit = f.store.issueAttempt(f.run.runId, "initial");
    const result =
      mode === "baseline"
        ? { body: `APPROVED\n${privateKey}` }
        : { verdict: "APPROVED", findings: [], extra: privateKey };
    const record = wire(f.run.runId, { permit, result }, "final", 2);
    expect(() => f.store.appendRecord(record)).toThrow(UnsafeReviewSecretError);
    expect(f.store.getRecords(f.run.runId).records).toHaveLength(1);
    expect(f.store.getRecords(f.run.runId).secretOmissions[0]?.payloadDigest).toBe(record.sha256);
    expect(f.store.getAttempts(f.run.runId)[0]).toMatchObject({ state: "invalidated", receipt: null, errors: [] });
    expect(() => f.store.receiveAttempt(f.run.runId, permit.attemptId, 2)).toThrow("stored native final");
    expect(() => f.store.issueAttempt(f.run.runId, "format_repair")).toThrow("terminal");
    expect(privateExport(f)).not.toContain("SYNTHETIC_NOT_A_REAL_PRIVATE_KEY");
    expect(f.store.getResult(f.run.runId)).toBeNull();
  });
  test(`${mode} a final child forgery is rejected before omission or canonical persistence`, () => {
    const f = fixture(mode);
    const original = wire(f.run.runId, { result: { body: privateKey } }, "final", 1, true);
    expect(() => f.store.appendRecord(original)).toThrow("root identity mismatch");
    expect(f.store.getRecords(f.run.runId)).toEqual({ records: [], qualityRecords: [], secretOmissions: [] });
    expect(f.store.getRun(f.run.runId).status).toBe("RUNNING");
    expect(privateExport(f)).not.toContain("SYNTHETIC_NOT_A_REAL_PRIVATE_KEY");
  });
}

test.each([
  "impact",
  "correction",
  "summary",
  "verificationSummary",
  "nonBlockingObservations",
] as const)("improved final %s secrets are omitted even when the semantic envelope is well-shaped", (field) => {
  const f = fixture("improved");
  f.store.appendRecord(wire(f.run.runId, evidence()));
  const permit = f.store.issueAttempt(f.run.runId, "initial");
  const result = {
    version: 1,
    runId: f.run.runId,
    repositoryId: snapshot.repositoryId,
    prNumber: snapshot.prNumber,
    headSha: snapshot.headSha,
    baseSha: snapshot.baseSha,
    mergeBaseSha: snapshot.mergeBaseSha,
    corpusDigest: snapshot.corpusDigest,
    verdict: "CHANGES_REQUESTED",
    summary: "The changed source exposes a credential and must be corrected.",
    verificationSummary: "Static source inspection confirmed the exposed credential; PR code was not executed.",
    nonBlockingObservations: ["Additional credential scanning can be considered separately."],
    initialStageIds: ["initial"],
    omissionStageIds: ["omission"],
    axisCoverage: {
      A1: { summary: "Inspected the source confidentiality contract." },
      A2: { summary: "Inspected the reachable exposure path." },
      A3: { summary: "Confirmed credential exposure in the changed source." },
      A4: { summary: "Static verification only; no test execution claimed." },
      A5: { summary: "Inspected the source's consumers." },
    },
    limitations: [],
    findings: [
      {
        id: "finding",
        axis: "A3",
        sourceCandidateIds: ["candidate"],
        location: { sha: snapshot.headSha, path: "src/producer.ts", lineStart: 3, lineEnd: 5 },
        title: "Credential-bearing source",
        failureCondition: "A source leaks a credential",
        impact: "A credential escapes through source publication.",
        correction: "Remove the embedded credential and load it from the authorized secret source.",
        evidenceIds: ["evidence"],
        counterevidenceIds: [],
        verificationIds: ["verification"],
        severity: "P2",
        severityRationale: "A credential escapes",
        blocking: true,
        blockingRationale: "Supported flow leaks",
      },
    ],
  };
  let path: string;
  if (field === "impact" || field === "correction") {
    result.findings[0]![field] = github;
    path = `$.payload.result.findings[0].${field}`;
  } else if (field === "nonBlockingObservations") {
    result.nonBlockingObservations[0] = github;
    path = "$.payload.result.nonBlockingObservations[0]";
  } else {
    result[field] = github;
    path = `$.payload.result.${field}`;
  }
  const record = wire(f.run.runId, { permit, result }, "final", 2);
  expect(() => f.store.appendRecord(record)).toThrow(UnsafeReviewSecretError);
  expect(f.store.getRecords(f.run.runId).secretOmissions[0]?.omissions[0]?.path).toBe(path);
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(privateExport(f)).not.toContain(github);
});

test("malformed unsafe wire extra keys and control errors never reflect input into diagnostics", () => {
  const f = fixture();
  const malformed = { ...wire(f.run.runId, evidence(github)), [github]: github };
  let message = "";
  try {
    f.store.appendRecord(malformed);
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("Invalid native review record wire");
  expect(message).not.toContain(github);
  expect(f.store.getRecords(f.run.runId).secretOmissions).toEqual([]);
  const control = wire(f.run.runId, { kind: "initial", [github]: github }, "control");
  expect(() => f.store.appendRecord(control)).toThrow(UnsafeReviewSecretError);
  expect(f.store.getRun(f.run.runId).status).toBe("FAILED");
  expect(privateExport(f)).not.toContain(github);
});

test("forged wire identity, digest, source budget and sequence fail before any omission mutation", () => {
  const f = fixture();
  const original = wire(f.run.runId, evidence(github));
  const forgeries = [
    { ...original, sha256: "0".repeat(64) },
    { ...original, bytes: original.bytes + 1 },
    { ...original, agentId: "forged" },
    { ...original, sessionId: "forged" },
    { ...original, taskDepth: 1 },
    { ...original, sequence: 2 },
    { ...original, kind: "final" as const, taskDepth: 1, agentId: "child", sessionId: "child" },
  ];
  for (const record of forgeries) expect(() => f.store.appendRecord(record)).toThrow();
  f.db.sqlite.query("UPDATE review_quality_runs SET record_bytes = 67108864 WHERE run_id = ?").run(f.run.runId);
  expect(() => f.store.appendRecord(original)).toThrow("limits");
  expect(f.store.getRecords(f.run.runId)).toEqual({ records: [], qualityRecords: [], secretOmissions: [] });
  expect(f.store.getRun(f.run.runId).status).toBe("RUNNING");
  expect(privateExport(f)).not.toContain(github);
});

test("unsafe callback retries cannot overwrite an omission, consume count or revive authority", () => {
  const f = fixture();
  f.store.appendRecord(wire(f.run.runId, evidence()));
  const original = wire(f.run.runId, evidence(github), "evidence", 2);
  expect(() => f.store.appendRecord(original)).toThrow(UnsafeReviewSecretError);
  const exported = privateExport(f);
  expect(() => f.store.appendRecord(original)).toThrow("terminal");
  expect(() => f.store.appendRecord(wire(f.run.runId, evidence(privateKey), "evidence", 2))).toThrow("terminal");
  expect(privateExport(f)).toBe(exported);
  expect(() =>
    f.db.sqlite.query("UPDATE review_quality_secret_omissions SET payload_digest = ?").run("0".repeat(64)),
  ).toThrow("immutable");
  expect(() => f.db.sqlite.exec("DELETE FROM review_quality_secret_omissions")).toThrow("retention");
});

test("retention purge is clock-bound, transactional and keeps the failed run tombstone", () => {
  const f = fixture();
  expect(() => f.store.appendRecord(wire(f.run.runId, evidence(github)))).toThrow(UnsafeReviewSecretError);
  const before = f.store.getRun(f.run.runId);
  f.setNow(before.terminalAt! + 30 * 24 * 3_600_000 - 1);
  expect(f.store.purgeExpired()).toBe(0);
  expect(f.store.getRecords(f.run.runId).secretOmissions).toHaveLength(1);
  f.setNow(before.purgeAfter!);
  f.db.sqlite.exec(
    "CREATE TRIGGER fail_omission_purge BEFORE DELETE ON review_quality_secret_omissions BEGIN SELECT RAISE(ABORT, 'synthetic purge failure'); END;",
  );
  expect(() => f.store.purgeExpired()).toThrow("synthetic purge failure");
  expect(f.store.getRun(f.run.runId).purgedAt).toBeNull();
  expect(f.store.getRecords(f.run.runId).secretOmissions).toHaveLength(1);
  f.db.sqlite.exec("DROP TRIGGER fail_omission_purge");
  expect(f.store.purgeExpired()).toBe(1);
  expect(f.store.getRecords(f.run.runId)).toEqual({ records: [], qualityRecords: [], secretOmissions: [] });
  expect(f.store.getRun(f.run.runId)).toMatchObject({ status: "FAILED", reason: null, purgedAt: before.purgeAfter });
  expect(() => f.store.appendRecord(wire(f.run.runId, evidence(github)))).toThrow("expired");
});

test("hash-only audit has a separate 64MiB budget without reducing canonical source capacity", () => {
  const f = fixture();
  const original = wire(f.run.runId, evidence(github), "evidence", 8_192);
  // Inject counters, not 64MiB of fixture data, to exercise the exact admitted boundary.
  f.db.sqlite
    .query("UPDATE review_quality_runs SET record_count = 8191, record_bytes = ? WHERE run_id = ?")
    .run(64 * 1_024 * 1_024 - original.bytes, f.run.runId);
  expect(() => f.store.appendRecord(original)).toThrow(UnsafeReviewSecretError);
  expect(f.store.getRun(f.run.runId).recordCount).toBe(8_191);
  expect(f.store.getRecords(f.run.runId).secretOmissions).toHaveLength(1);
  expect(f.store.getRun(f.run.runId).status).toBe("FAILED");
});

test("overflow retains bounded explicit hash audit and never persists the omitted source", () => {
  const f = fixture();
  const original = wire(f.run.runId, { observations: Array.from({ length: 8_193 }, () => github) });
  expect(() => f.store.appendRecord(original)).toThrow(UnsafeReviewSecretError);
  const audit = f.store.getRecords(f.run.runId).secretOmissions[0]!;
  expect(audit).toMatchObject({
    payloadDigest: original.sha256,
    payloadBytes: original.bytes,
    omissionLimitExceeded: true,
    retainedCount: 8_192,
  });
  expect(audit.omissions).toHaveLength(8_192);
  expect(privateExport(f)).not.toContain(github);
});

test("unsafe source never reaches SQLite pages, not even for a rejected submission", () => {
  const f = fixture("baseline", true);
  expect(() => f.store.appendRecord(wire(f.run.runId, evidence(github)))).toThrow(UnsafeReviewSecretError);
  f.db.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(readFileSync(f.path).includes(Buffer.from(github))).toBe(false);
  expect(privateExport(f)).not.toContain(github);
});

test("audit insertion failure remains terminal and cannot fall back to raw storage or repair", () => {
  const f = fixture();
  f.db.sqlite.exec(
    "CREATE TRIGGER fail_secret_audit BEFORE INSERT ON review_quality_secret_omissions BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END;",
  );
  expect(() => f.store.appendRecord(wire(f.run.runId, evidence(github)))).toThrow(UnsafeReviewSecretError);
  expect(f.store.getRun(f.run.runId)).toMatchObject({
    status: "FAILED",
    reason: "source_secret_omission_audit_failed",
  });
  expect(f.store.getRecords(f.run.runId)).toEqual({ records: [], qualityRecords: [], secretOmissions: [] });
  expect(() => f.store.issueAttempt(f.run.runId, "initial")).toThrow("terminal");
  expect(privateExport(f)).not.toContain(github);
});

test("native lineage cannot become an alternate raw secret store", () => {
  const f = fixture();
  const original = {
    ...wire(f.run.runId, { result: { body: "APPROVED" } }, "final"),
    nativeLineage: { ...lineage, extra: github },
  };
  expect(() => f.store.appendRecord(original)).toThrow(UnsafeReviewSecretError);
  expect(f.store.getRecords(f.run.runId).secretOmissions[0]?.omissions[0]?.path).toBe("$.nativeLineage.extra");
  expect(privateExport(f)).not.toContain(github);
});

test("secret-bearing completion extras fail without replacing an existing final record", () => {
  const f = fixture();
  const { permit, completion } = submitted(f);
  const before = f.store.getRecords(f.run.runId).records;
  const result = f.store.seal(
    f.run.runId,
    permit.attemptId,
    { ...completion, extra: github } as ReviewAnalysisCompletion,
    () => {},
  );
  expect(result).toMatchObject({ ok: false, errors: [{ code: "source_secret_omitted" }] });
  expect(f.store.getRecords(f.run.runId).records).toEqual(before);
  expect(f.store.getRecords(f.run.runId).secretOmissions).toEqual([]);
  expect(f.store.getRun(f.run.runId).status).toBe("FAILED");
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(privateExport(f)).not.toContain(github);
});

test("secret-bearing verifier exception never enters rejection diagnostics or final storage", () => {
  const f = fixture();
  const { permit, completion } = submitted(f);
  const result = f.store.seal(f.run.runId, permit.attemptId, completion, () => {
    throw new Error(github);
  });
  expect(result).toMatchObject({ ok: false, errors: [{ code: "source_secret_omitted" }] });
  expect(JSON.stringify(result)).not.toContain(github);
  expect(f.store.getRun(f.run.runId).status).toBe("FAILED");
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(privateExport(f)).not.toContain(github);
});

test("secret-bearing attempt rejection is a terminal failure, not a repair instruction", () => {
  const f = fixture();
  const { permit } = submitted(f);
  expect(() =>
    f.store.recordAttemptRejection(f.run.runId, permit.attemptId, [
      { code: "fixture_rejection", path: "$.result", message: github },
    ]),
  ).toThrow(UnsafeReviewSecretError);
  expect(f.store.getRun(f.run.runId).status).toBe("FAILED");
  expect(f.store.getResult(f.run.runId)).toBeNull();
  expect(privateExport(f)).not.toContain(github);
});

test("host terminal diagnostics cannot persist source credentials", () => {
  const f = fixture();
  f.store.finish(f.run.runId, "INCOMPLETE", github);
  expect(f.store.getRun(f.run.runId)).toMatchObject({ status: "FAILED", reason: "source_secret_omitted" });
  expect(privateExport(f)).not.toContain(github);
});

test("safe records and source code remain byte-exact with an empty omission ledger", () => {
  const f = fixture();
  const original = wire(f.run.runId, evidence("const token = request.token; const password = 'short';"));
  f.store.appendRecord(original);
  expect(f.store.getRecords(f.run.runId).records).toEqual([original]);
  expect(f.store.getRecords(f.run.runId).secretOmissions).toEqual([]);
  expect(f.store.getRun(f.run.runId).status).toBe("RUNNING");
});
