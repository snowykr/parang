import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalJsonSha256, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { reconcilePublishedVerdict } from "../src/github-user/publisher.js";
import { createFrozenReviewCorpus } from "../src/review/frozen-corpus.js";
import { renderBaselineNoPostPrompt } from "../src/review/quality-evaluation.js";
import {
  buildQualityPublicationBody,
  type QualityProductionAdmission,
} from "../src/review/review-publication-authority.js";
import { qualityFinalSchema, type QualityCandidatePayload, type QualityFinal } from "../src/review/review-result.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
import { accumulateQualityReviewUsage, runQualityTestReview } from "../src/runtime/quality-test-runner.js";
import type { ReviewAnalysisModel } from "../src/runtime/review-analysis-process.js";
import type { ReviewModelInvoke } from "../src/runtime/review-model-transport.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, makeDescriptionSnapshotKey, publicationMarkerV2 } from "../src/storage/repositories.js";
import { ReviewQualityStore } from "../src/storage/review-quality-store.js";
import { publishReview } from "../src/workers/publication.js";

const scope = ["producer-and-all-consumers"];
const model: ReviewAnalysisModel = {
  provider: "quality-fixture",
  model: {
    id: "static-review",
    name: "Scripted static review",
    api: "openai-responses",
    reasoning: false,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 32_768,
  },
};
const body = [
  "# **Verdict**",
  "",
  "CHANGES_REQUESTED",
  "",
  "## **Summary**",
  "Complete static fixture review.  ",
  "## **Findings / Required Changes**",
  "[P2] Preserve the producer's numeric return: consumer calls toFixed on null.",
  "## **Axis Coverage**",
  "Correctness, failure handling, security/trust, compatibility, tests/maintenance inspected.",
  "## **CI / Verification**",
  "Frozen exact-head observation: no checks. Static reasoning only; no PR code executed.",
  "## **Limitations**",
  "Deterministic provider fixture, not a measurement of real-model review quality.",
  "",
].join("\r\n");

type Scenario =
  | "finding"
  | "clean"
  | "missing_omission"
  | "self_verification"
  | "wrong_assignment"
  | "raw_evidence"
  | "raw_outer"
  | "raw_coercion"
  | "raw_disposition"
  | "bad_location"
  | "citation_repair"
  | "baseline"
  | "cancel"
  | "model_failure"
  | "model_incomplete"
  | "callback_failure"
  | "host_close_failure"
  | "host_close_cancel"
  | "production_formal"
  | "production_comment"
  | "production_ambiguous"
  | "secret_evidence"
  | "secret_disposition"
  | "secret_final";
type Ack = { id: string; digest: string; candidateDigest?: string };
type Call = { name: string; args: Record<string, unknown> };
type Script = Generator<Call, never, ToolResultMessage>;
const call = (name: string, args: Record<string, unknown>): Call => ({ name, args });
const secretCanary = `ghp_${"SyntheticReviewCanary0123456789".repeat(2)}`;
const text = (result: ToolResultMessage) =>
  result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
function json(result: ToolResultMessage): Record<string, unknown> {
  expect(result.isError).toBeFalse();
  return JSON.parse(text(result)) as Record<string, unknown>;
}
function receipt(result: ToolResultMessage): Ack {
  const value = json(result);
  expect(value.id).toMatch(/^quality-/);
  expect(value.digest).toMatch(/^[a-f0-9]{64}$/);
  return value as Ack;
}
function git(cwd: string, args: string[]): string {
  const child = spawnSync(
    "/usr/bin/git",
    ["--no-pager", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      },
      timeout: 30_000,
      maxBuffer: 1_048_576,
    },
  );
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}
async function cleanup(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    await chmod(path, 0o700);
    for (const name of await readdir(path)) await cleanup(join(path, name));
  }
  await rm(path, { recursive: true, force: true });
}
async function fixture(clean: boolean) {
  const root = await mkdtemp(join(tmpdir(), "parang-quality-fixture-"));
  try {
    const source = join(root, "source"),
      destination = join(root, "corpora");
    await mkdir(source, { mode: 0o700 });
    await mkdir(destination, { mode: 0o700 });
    git(source, ["init", "--quiet", "--template=", "--object-format=sha1", "--initial-branch=fixture"]);
    await writeFile(join(source, "producer.ts"), "export const value = () => 1;\n");
    await writeFile(
      join(source, "consumer.ts"),
      "import { value } from './producer';\nexport const consume = () => value().toFixed(0);\n",
    );
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "ancestor"]);
    const ancestor = git(source, ["rev-parse", "HEAD"]);
    await writeFile(join(source, "notes.txt"), "base metadata\n");
    git(source, ["add", "--all"]);
    git(source, ["commit", "--quiet", "-m", "base"]);
    const base = git(source, ["rev-parse", "HEAD"]);
    await writeFile(join(source, "producer.ts"), `export const value = () => ${clean ? "2" : "null"};\n`);
    git(source, ["commit", "--quiet", "-am", "head"]);
    const head = git(source, ["rev-parse", "HEAD"]);
    const corpus = await createFrozenReviewCorpus({
      sourceRepository: source,
      destinationDirectory: destination,
      repositoryId: "fixture/quality",
      headSha: head,
      baseSha: base,
      mergeBaseSha: base,
      ci: { head, checks: [] },
    });
    return { root, source, corpus, ancestor };
  } catch (error) {
    await cleanup(root);
    throw error;
  }
}

/** Real durable owner admission for the existing local corpus; no synthetic run or native receipts. */
async function productionFixture(db: ParangDatabase, f: Awaited<ReturnType<typeof fixture>>, comment: boolean) {
  const repositories = new Repositories(db);
  const configured = {
    id: f.corpus.repositoryId,
    provider: "github" as const,
    externalId: "fixture/quality",
    owner: "fixture",
    name: "quality",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
    requiredCiChecks: [],
    commentOnSelfReview: true,
  };
  const reviewConfigId = policyReviewConfigId(configured, { github: {} });
  const policyDigest = gjcReviewPolicyDigest();
  const repository = { ...configured, reviewConfigId, policyDigest };
  repositories.upsertRepository(repository);
  const requestEpoch = new Date().toISOString();
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: f.corpus.headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  const description = createDescriptionObservationV1({
    title: "Native production fixture",
    body: "Frozen null-return regression; host-only publication.",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: f.corpus.headSha,
    baseSha: f.corpus.baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const ciFingerprint = ciAuthorizationFingerprint(repository, f.corpus.headSha, f.corpus.baseSha, []);
  // Empty frozen CI is an observation, not successful CI. This explicit manual request bypasses CI eligibility only.
  const snapshotId = repositories.recordCiSnapshot(
    repository.id,
    7,
    f.corpus.headSha,
    "PENDING",
    undefined,
    false,
    ciFingerprint,
  );
  const queued = repositories.enqueueReviewForPassedHead(
    repository.id,
    7,
    f.corpus.headSha,
    {
      baseSha: f.corpus.baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    snapshotId,
    true,
    0,
    "manual",
  );
  if (!queued) throw new Error("Expected actual queued native production job");
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("Expected actual claimed native production job/run");
  const claim = repositories.getQualityReviewClaim(job);
  const preset = "native-production-fixture";
  const selector = `${model.provider}/${model.model.id}`;
  const profiles = {
    profiles: {
      [preset]: {
        required_providers: [model.provider],
        model_mapping: {
          default: selector,
          executor: selector,
          architect: selector,
          planner: selector,
          critic: selector,
        },
      },
    },
  };
  const admission: QualityProductionAdmission = {
    jobId: job.id,
    jobClaimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    observedCiFingerprint: ciFingerprint,
    requestAuthority: "manual",
    manualRequestEpoch: job.requestEpoch ?? job.requestedAt,
    reviewConfigId,
    policyDigest,
    description: {
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: f.corpus.headSha,
        baseSha: f.corpus.baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    },
    admittedViewerLogin: "reviewer",
    publicationTarget: comment ? "comment_review" : "formal_review",
    ...(comment ? { commentReason: "self_authored" as const } : {}),
    requestedPreset: preset,
    profileDigest: canonicalJsonSha256(profiles),
    runtimeDigest: sha256Hex("deterministic native production fixture; not deployed runtime attestation"),
    promptDigest: sha256Hex(
      await readFile(new URL("../src/runtime/gjc-quality-review-prompt.txt", import.meta.url), "utf8"),
    ),
    claimStartedAt: claim.startedAt,
  };
  return { repositories, repository, job, admission, preset, profiles };
}

/** Only model outputs are scripted. Task dispatch, child sessions, tools, ACKs, SQLite and bwrap are real. */
async function scenario(kind: Scenario) {
  const f = await fixture(kind === "clean");
  const db = new ParangDatabase(join(f.root, "host.sqlite"));
  const store = new ReviewQualityStore(db);
  const production = kind.startsWith("production_");
  let productionState: Awaited<ReturnType<typeof productionFixture>> | undefined;
  const controller = new AbortController();
  const manifestBefore = await readFile(f.corpus.manifestPath);
  const configBefore = await readFile(join(f.corpus.gitDirectory, "config"));
  const acknowledged: Ack[] = [];
  const inventory: Array<{ lane: string; tools: string[] }> = [];
  const inspections: string[] = [];
  const observations = new Map<
    string,
    Array<{ request: Record<string, unknown>; digest: unknown; manifestDigest: unknown }>
  >();
  const childYields = new Map<string, Record<string, unknown>>();
  const evidence = new Map<string, Ack>();
  const stages = new Map<string, Ack>();
  let candidate: Ack | undefined, verification: Ack | undefined;
  let initialDisposition: Ack | undefined, refutedDisposition: Ack | undefined;
  let correctedCandidate: Ack | undefined,
    correctedVerification: Ack | undefined,
    citationCounterevidence: Ack | undefined;
  let runSnapshot: Record<string, unknown> | undefined;
  let rejected: Record<string, unknown> | undefined;
  let rootCalls = 0,
    calls = 0;
  let workDirectory: string | undefined;
  let callbackFailed = false;
  let corruptedArguments = false;
  if (kind === "callback_failure") {
    const append = store.appendRecord.bind(store);
    store.appendRecord = (record) => {
      const result = append(record);
      if (record.kind === "evidence") {
        callbackFailed = true;
        throw new Error("Injected durable callback failure");
      }
      return result;
    };
  }
  const proposed: QualityCandidatePayload = {
    version: 1,
    kind: "candidate",
    localKey: "numeric-contract",
    location: {
      sha: f.corpus.headSha,
      path: "producer.ts",
      lineStart: ["bad_location", "citation_repair"].includes(kind) ? 999 : 1,
      lineEnd: ["bad_location", "citation_repair"].includes(kind) ? 999 : 1,
    },
    title: "Preserve the numeric producer contract",
    failureCondition: "Calling consume invokes toFixed on the changed null return.",
    impact: "Every call to the existing consumer throws instead of returning a formatted number.",
    evidenceIds: [],
    counterevidenceIds: [],
  };
  const corrected: QualityCandidatePayload = {
    ...proposed,
    localKey: "numeric-contract-corrected",
    location: { ...proposed.location, lineStart: 1, lineEnd: 1 },
    evidenceIds: [],
  };
  function remember(result: ToolResultMessage) {
    const ack = receipt(result);
    acknowledged.push(ack);
    return ack;
  }
  function* inspect(lane: string): Generator<Call, void, ToolResultMessage> {
    function* observed(request: Record<string, unknown>): Generator<Call, Record<string, unknown>, ToolResultMessage> {
      const value = json(yield call("inspect_review_corpus", request));
      const entries = observations.get(lane) ?? [];
      entries.push({ request, digest: value.digest, manifestDigest: value.manifestDigest });
      observations.set(lane, entries);
      return value;
    }
    const metadata = yield* observed({ op: "metadata" });
    expect(metadata.manifestDigest).toBe(f.corpus.manifestDigest);
    expect(Buffer.from(metadata.data as string, "base64").toString()).toContain(f.corpus.headSha);
    inspections.push(`${lane}:metadata`);
    for (const sha of [f.corpus.baseSha, f.corpus.headSha]) {
      const tree = yield* observed({ op: "tree", sha });
      expect((tree.page as { nextOffset: number | null }).nextOffset).toBeNull();
      const entries = Buffer.from(tree.data as string, "base64")
        .toString()
        .split("\0");
      for (const path of ["producer.ts", "consumer.ts"]) {
        const entry = entries.find((entry) => entry.endsWith(`\t${path}`));
        expect(entry).toBeDefined();
        const oid = entry!.split(" ")[2]!.split("\t")[0]!;
        const blob = yield* observed({ op: "blob", sha: oid });
        const source = Buffer.from(blob.data as string, "base64").toString();
        expect(source).toContain(
          path === "consumer.ts"
            ? "value().toFixed(0)"
            : sha === f.corpus.baseSha
              ? "=> 1"
              : kind === "clean"
                ? "=> 2"
                : "=> null",
        );
        inspections.push(`${lane}:${sha}:${path}`);
      }
    }
    const diff = yield* observed({ op: "diff", baseSha: f.corpus.baseSha, headSha: f.corpus.headSha });
    expect(Buffer.from(diff.data as string, "base64").toString()).toContain("producer.ts");
    const history = yield* observed({ op: "history", sha: f.corpus.headSha });
    expect(Buffer.from(history.data as string, "base64").toString()).toContain(f.ancestor);
  }
  function* worker(lane: string): Script {
    const environment = yield call("read", { path: "/proc/self/environ:raw" });
    expect(environment.isError).toBeFalse();
    expect(text(environment)).not.toMatch(
      /(?:GH_TOKEN|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY)=/,
    );
    const configuration = yield call("read", { path: "/state/agent/models.yml:raw" });
    expect(configuration.isError).toBeFalse();
    expect(text(configuration)).not.toContain("HOST_ONLY_SECRET");
    expect(text(configuration)).not.toContain("credentials.invalid");
    yield* inspect(lane);
    if (kind === "baseline") {
      const ack = json(yield call("record_review_evidence", { payload: { observations: observations.get(lane)! } }));
      expect(ack.digest).toMatch(/^[a-f0-9]{64}$/);
      childYields.set(lane, { observed: true });
      yield call("yield", { result: { data: { observed: true } } });
      throw new Error("Baseline child continued after yield");
    }
    const observed = remember(
      yield call("record_review_evidence", {
        payload: {
          version: 1,
          kind: "evidence",
          localKey: `${lane}-source`,
          source: { kind: "code", sha: f.corpus.headSha, path: "consumer.ts", lineStart: 1, lineEnd: 2 },
          observation:
            kind === "clean"
              ? "Both versions return a number; consumer toFixed remains supported."
              : "The unchanged consumer directly calls toFixed on value(), with no null guard.",
        },
      }),
    );
    evidence.set(lane, observed);
    if (lane === "reinspection") {
      citationCounterevidence = remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "evidence",
            localKey: "invalid-location-counterevidence",
            source: { kind: "code", sha: f.corpus.headSha, path: "producer.ts", lineStart: 1, lineEnd: 1 },
            observation:
              "The complete producer blob contains exactly one line. The old candidate's line 999 claim is false; the null return is at line 1.",
          },
        }),
      );
      corrected.evidenceIds = [observed.id, citationCounterevidence.id];
      correctedCandidate = remember(yield call("record_review_evidence", { payload: corrected }));
      expect(correctedCandidate.id).not.toBe(candidate!.id);
      expect(correctedCandidate.candidateDigest).toMatch(/^[a-f0-9]{64}$/);
    }
    if (lane === "initial" || lane === "omission") {
      const stage = remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "stage",
            stage: lane,
            scope,
            evidenceIds: [observed.id],
          },
        }),
      );
      stages.set(lane, stage);
    }
    if (
      lane === "initial" &&
      kind !== "clean" &&
      kind !== "missing_omission" &&
      kind !== "cancel" &&
      kind !== "model_failure" &&
      kind !== "model_incomplete" &&
      kind !== "callback_failure"
    ) {
      proposed.evidenceIds = [observed.id];
      candidate = remember(yield call("record_review_evidence", { payload: proposed }));
      expect(candidate.candidateDigest).toMatch(/^[a-f0-9]{64}$/);
    }
    if (lane === "verification" || (kind === "self_verification" && lane === "initial")) {
      verification = remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "verification",
            candidateId: candidate!.id,
            candidateDigest: candidate!.candidateDigest,
            outcome: "agrees",
            evidenceIds: [...new Set([...proposed.evidenceIds, observed.id])],
            counterevidenceIds: [],
            rationale:
              "Independent static base/head and consumer inspection confirms an unconditional null dereference regression.",
          },
        }),
      );
    }
    if (lane === "correctedverification") {
      correctedVerification = remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "verification",
            candidateId: correctedCandidate!.id,
            candidateDigest: correctedCandidate!.candidateDigest,
            outcome: "agrees",
            evidenceIds: [...corrected.evidenceIds, observed.id],
            counterevidenceIds: [],
            rationale:
              "Fresh independent static inspection confirms the new candidate at producer.ts line 1 and its existing consumer failure.",
          },
        }),
      );
    }
    const data = {
      observed: true,
      evidenceId: observed.id,
      ...(stages.has(lane) ? { stageId: stages.get(lane)!.id } : {}),
      ...(candidate ? { candidateId: candidate.id, candidateDigest: candidate.candidateDigest } : {}),
      ...(verification ? { verificationId: verification.id } : {}),
      ...(lane === "reinspection" || lane === "correctedverification"
        ? {
            candidateId: correctedCandidate!.id,
            candidateDigest: correctedCandidate!.candidateDigest,
            ...(correctedVerification ? { verificationId: correctedVerification.id } : {}),
          }
        : {}),
    };
    childYields.set(lane, data);
    yield call("yield", { result: { data } });
    throw new Error("Native child continued after yield");
  }
  function* dispatch(lane: string): Generator<Call, void, ToolResultMessage> {
    const verifying = lane === "verification" || lane === "correctedverification";
    const target = lane === "correctedverification" ? correctedCandidate : candidate;
    const args = {
      agent: verifying ? "architect" : "executor",
      schema: JSON.stringify({
        type: "object",
        properties: {
          observed: { type: "boolean" },
          evidenceId: { type: "string" },
          stageId: { type: "string" },
          candidateId: { type: "string" },
          candidateDigest: { type: "string" },
          verificationId: { type: "string" },
        },
        required: ["observed"],
        additionalProperties: false,
      }),
      context: `${verifying ? `PARANG_REVIEW_VERIFICATION=${JSON.stringify([{ candidateId: target!.id, candidateDigest: kind === "wrong_assignment" ? "0".repeat(64) : target!.candidateDigest }])}\n` : ""}Frozen snapshot ${JSON.stringify(runSnapshot)}. ${verifying ? JSON.stringify({ candidate: target, proposed: lane === "correctedverification" ? corrected : proposed }) : ""}`,
      tasks: [
        {
          id: `Quality${lane}`,
          description: `Static ${lane} review`,
          assignment: `QUALITY_FIXTURE_LANE=${lane}\nInspect complete base/head producers and consumers, metadata, diff and history; record assigned work and yield actual host ACK IDs.`,
          inheritContext: "none",
          executionMode: "default",
        },
      ],
    };
    const dispatched = yield call("task", args);
    expect(dispatched.isError).toBeFalse();
    const allocated = /\b\d+-Quality(?:initial|omission|verification|reinspection|correctedverification)\b/.exec(
      text(dispatched),
    )?.[0];
    expect(allocated).toBeDefined();
    const settled = yield call("subagent", {
      action: "await",
      ids: [allocated!],
      timeout_ms: 180_000,
      heartbeat_ms: 0,
      verbosity: "full",
    });
    expect(settled.isError).toBeFalse();
    expect(childYields.has(lane)).toBeTrue();
    const artifact = yield call("read", { path: `agent://${allocated!}:raw` });
    expect(artifact.isError).toBeFalse();
    for (const value of Object.values(childYields.get(lane)!))
      if (typeof value === "string") expect(text(artifact)).toContain(value);
  }
  function* main(): Script {
    const environment = yield call("read", { path: "/proc/self/environ:raw" });
    expect(environment.isError).toBeFalse();
    expect(text(environment)).not.toMatch(
      /(?:GH_TOKEN|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY)=/,
    );
    const config = yield call("read", { path: "/state/agent/models.yml:raw" });
    expect(config.isError).toBeFalse();
    expect(text(config)).not.toContain("HOST_ONLY_SECRET");
    expect(text(config)).not.toContain("credentials.invalid");
    if (kind === "baseline") json(yield call("inspect_review_corpus", { op: "metadata" }));
    else yield* inspect("root");
    yield* dispatch("initial");
    if (kind === "cancel") {
      controller.abort(new Error("Operator cancelled after durable evidence"));
      yield call("read", { path: f.corpus.manifestPath });
      throw new Error("Cancelled review continued");
    }
    if (kind === "model_failure" || kind === "model_incomplete")
      throw new Error("Injected provider stream failure after evidence");
    if (kind !== "missing_omission") yield* dispatch("omission");
    if (candidate && kind !== "self_verification") yield* dispatch("verification");
    if (candidate)
      initialDisposition = remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "disposition",
            candidateId: candidate.id,
            state: "accepted",
            evidenceIds: [
              ...proposed.evidenceIds,
              ...[evidence.get("verification")?.id].filter((id): id is string => id !== undefined),
            ],
            counterevidenceIds: [],
            verificationIds: [verification!.id],
            rationale: "Retain the independently verified numeric contract regression.",
          },
        }),
      );
    const permit = json(yield call("request_review_submission", { payload: { kind: "initial" } })).permit;
    let final: QualityFinal | { body: string };
    if (kind === "baseline") final = { body };
    else {
      const snapshot = runSnapshot!;
      final = qualityFinalSchema.parse({
        version: 1,
        runId: snapshot.runId,
        repositoryId: snapshot.repositoryId,
        prNumber: snapshot.prNumber,
        headSha: snapshot.headSha,
        baseSha: snapshot.baseSha,
        mergeBaseSha: snapshot.mergeBaseSha,
        corpusDigest: snapshot.corpusDigest,
        verdict: candidate ? "CHANGES_REQUESTED" : "APPROVED",
        initialStageIds: [stages.get("initial")!.id],
        // An actual ACK of the wrong stage is not omission coverage; do not invent an ID just to fail validation.
        omissionStageIds: [stages.get("omission")?.id ?? stages.get("initial")!.id],
        findings: candidate
          ? [
              {
                id: "numeric-contract",
                sourceCandidateIds: [candidate.id],
                location: proposed.location,
                title: proposed.title,
                failureCondition: proposed.failureCondition,
                impact: proposed.impact,
                evidenceIds: [
                  ...proposed.evidenceIds,
                  ...[evidence.get("verification")?.id].filter((id): id is string => id !== undefined),
                ],
                counterevidenceIds: [],
                verificationIds: [verification!.id],
                severity: "P2",
                severityRationale: "A deterministic supported consumer path breaks.",
                blocking: true,
                blockingRationale: "Restore the supported numeric contract before merging.",
              },
            ]
          : [],
        limitations: [],
      });
    }
    rejected = json(yield call("submit_review_result", { payload: { permit, result: final } }));
    expect(rejected.status).toBe("revision_required");
    if (kind === "bad_location" || kind === "citation_repair") {
      expect(rejected.errors).toEqual([
        {
          code: "citation_invalid",
          path: `records.${candidate!.id}.payload.location`,
          message: "Evidence line range exceeds frozen source",
        },
      ]);
    }
    if (kind === "citation_repair") {
      yield* dispatch("reinspection");
      refutedDisposition = remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "disposition",
            candidateId: candidate!.id,
            state: "refuted",
            supersedesDispositionId: initialDisposition!.id,
            evidenceIds: [...proposed.evidenceIds, evidence.get("verification")!.id],
            counterevidenceIds: [citationCounterevidence!.id],
            verificationIds: [verification!.id],
            rationale:
              "Retain the rejected candidate as a false line-999 claim. New full-blob evidence disproves that location; investigate the separately recorded corrected candidate instead.",
          },
        }),
      );
      yield* dispatch("correctedverification");
      const retained = [...corrected.evidenceIds, evidence.get("correctedverification")!.id];
      remember(
        yield call("record_review_evidence", {
          payload: {
            version: 1,
            kind: "disposition",
            candidateId: correctedCandidate!.id,
            state: "accepted",
            evidenceIds: retained,
            counterevidenceIds: [],
            verificationIds: [correctedVerification!.id],
            rationale: "Accept the new immutable candidate only after fresh exact-ID/digest independent verification.",
          },
        }),
      );
      const revisedPermit = json(
        yield call("request_review_submission", { payload: { kind: "native_revision" } }),
      ).permit;
      expect((revisedPermit as { deadlineMs: number }).deadlineMs).toBe((permit as { deadlineMs: number }).deadlineMs);
      const previous = qualityFinalSchema.parse(final);
      const revised = qualityFinalSchema.parse({
        ...previous,
        findings: [
          {
            ...previous.findings[0]!,
            id: "numeric-contract-corrected",
            sourceCandidateIds: [correctedCandidate!.id],
            location: corrected.location,
            evidenceIds: retained,
            verificationIds: [correctedVerification!.id],
          },
        ],
      });
      const response = json(
        yield call("submit_review_result", { payload: { permit: revisedPermit, result: revised } }),
      );
      throw new Error(`Citation repair was not accepted: ${JSON.stringify(response)}`);
    }
    controller.abort(new Error("Fixture stops after observing the host rejection"));
    yield call("read", { path: f.corpus.manifestPath });
    throw new Error("Rejected fixture continued after cancellation");
  }
  const scripts = new Map<string, { script: Script; pending?: string }>();
  let scriptFailure: unknown;
  let unmeasuredModelFailures = 0;
  let unterminatedModelStreams = 0;
  const invoke: ReviewModelInvoke = (id, context) => {
    calls++;
    if (productionState) {
      expect(JSON.stringify(context)).not.toContain(productionState.admission.jobClaimToken);
      expect(JSON.stringify(context)).not.toContain("HOST_PUBLISHER_SECRET");
    }
    const assignment = context.messages
      .filter((message) => message.role === "user")
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n"),
      )
      .join("\n");
    const lane = context.tools?.some((tool) => tool.name === "submit_review_result")
      ? "root"
      : (/QUALITY_FIXTURE_LANE=(initial|omission|verification|reinspection|correctedverification)/.exec(
          assignment,
        )?.[1] ?? "unknown");
    expect(lane).not.toBe("unknown");
    inventory.push({ lane, tools: (context.tools ?? []).map((tool) => tool.name) });
    if (lane === "root") {
      rootCalls++;
      const snapshot = assignment.split("\n").find((line) => line.startsWith('{"version":1,"runId":'));
      if (!runSnapshot) {
        expect(snapshot).toBeDefined();
        runSnapshot = JSON.parse(snapshot!);
        expect(runSnapshot).not.toHaveProperty("allowedCommitIds");
        workDirectory = /^Runtime workspace: (.+)$/m.exec(assignment)?.[1];
        expect(workDirectory).toBeDefined();
      }
      if (kind === "baseline")
        expect(assignment).toContain(renderBaselineNoPostPrompt(undefined, { submissionProtocol: true }).text);
    }
    let state = scripts.get(lane);
    if (!state) {
      state = { script: lane === "root" ? main() : worker(lane) };
      scripts.set(lane, state);
    }
    const stream = new AssistantMessageEventStream();
    let content: AssistantMessage["content"] = [];
    let failed = false;
    let incomplete = false;
    try {
      const previous =
        state.pending === undefined
          ? undefined
          : context.messages.find((message) => message.role === "toolResult" && message.toolCallId === state!.pending);
      if (state.pending) expect(previous?.role).toBe("toolResult");
      const step = previous?.role === "toolResult" ? state.script.next(previous) : state.script.next();
      if (step.done) throw new Error("Fixture script ended without native completion");
      state.pending = `${lane}-${calls}`;
      if (kind === "secret_evidence" && step.value.name === "record_review_evidence" && lane !== "root")
        (step.value.args.payload as Record<string, unknown>).observation = `Source quoted ${secretCanary}`;
      if (kind === "secret_disposition" && step.value.name === "record_review_evidence" && lane === "root")
        (step.value.args.payload as Record<string, unknown>).rationale = `Source quoted ${secretCanary}`;
      if (kind === "secret_final" && step.value.name === "submit_review_result") {
        const payload = step.value.args.payload as { result: { limitations: unknown[] } };
        payload.result.limitations.push({ candidateIds: [], reason: `Source quoted ${secretCanary}` });
      }
      if (
        !corruptedArguments &&
        step.value.name === "record_review_evidence" &&
        ((["raw_evidence", "raw_outer", "raw_coercion"].includes(kind) && lane !== "root") ||
          (kind === "raw_disposition" && lane === "root"))
      ) {
        if (kind === "raw_outer") step.value.args.unrecognizedMeaning = "Outer arguments must survive or reject";
        else if (kind === "raw_coercion") (step.value.args.payload as Record<string, unknown>).version = "1";
        else
          (step.value.args.payload as Record<string, unknown>).unrecognizedMeaning =
            "Must not be stripped into valid evidence";
        corruptedArguments = true;
      }
      content = [{ type: "toolCall", id: state.pending, name: step.value.name, arguments: step.value.args }];
    } catch (error) {
      scriptFailure ??= error;
      if (kind === "model_failure" && lane === "root" && unmeasuredModelFailures === 0) {
        unmeasuredModelFailures++;
        // Deliver a real terminal provider error through the native route. The
        // model text is deliberately secret-shaped so the host diagnostic test
        // proves that only the bounded transport tuple survives the child root.
        failed = true;
      }
      if (kind === "model_incomplete" && lane === "root" && unterminatedModelStreams === 0) {
        unterminatedModelStreams++;
        incomplete = true;
      }
      failed = true;
    }
    const message: AssistantMessage = {
      role: "assistant",
      content,
      provider: model.provider,
      api: model.model.api,
      model: id,
      usage: {
        input: 10,
        output: 4,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 14,
        cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      },
      stopReason: failed ? "error" : "toolUse",
      timestamp: 1,
      ...(failed
        ? {
            errorMessage: `Deterministic provider fixture failed (${secretCanary})`,
            errorStatus: 502,
            transportFailure: { kind: "transport" as const, status: 502, providerCode: "provider_stream" },
          }
        : {}),
    };
    stream.push({ type: "start", partial: message });
    if (incomplete) stream.end();
    else if (failed) stream.push({ type: "error", reason: "error", error: message });
    else stream.push({ type: "done", reason: "toolUse", message });
    return stream;
  };
  try {
    if (production) productionState = await productionFixture(db, f, kind === "production_comment");
    const output = await runQualityTestReview({
      store,
      mode: kind === "baseline" ? "baseline" : "improved",
      corpus: f.corpus,
      prNumber: 7,
      scope,
      models: [
        {
          provider: model.provider,
          model: { ...model.model, apiKey: "HOST_ONLY_SECRET", baseUrl: "https://credentials.invalid" },
        } as ReviewAnalysisModel,
      ],
      defaultModel: { provider: model.provider, id: model.model.id },
      invoke,
      ...(productionState
        ? {
            productionAdmission: productionState.admission,
            preparationStartedAt: productionState.admission.claimStartedAt,
            preset: productionState.preset,
            profiles: productionState.profiles,
          }
        : {}),
      ...(kind.startsWith("host_close_")
        ? {
            closeModelHost: async () => {
              if (kind === "host_close_failure") throw new Error("Host model cleanup fixture failed");
              await new Promise<void>((resolve) =>
                queueMicrotask(() => {
                  controller.abort(new Error("Cancelled during host model cleanup"));
                  resolve();
                }),
              );
            },
          }
        : {}),
      signal: controller.signal,
    });
    if (scriptFailure && kind !== "model_failure" && kind !== "model_incomplete") throw scriptFailure;
    if (output.run.status === "FAILED")
      console.error(JSON.stringify({ scenario: kind, reason: output.run.reason, calls }));
    const { records, qualityRecords, secretOmissions } = store.getRecords(output.run.runId);
    const expectedSuccess = production || ["finding", "citation_repair", "clean", "baseline"].includes(kind);
    expect(output.run.status).toBe(
      expectedSuccess
        ? "SEALED_NO_POST"
        : [
              "cancel",
              "missing_omission",
              "self_verification",
              "wrong_assignment",
              "bad_location",
              "host_close_cancel",
            ].includes(kind)
          ? "CANCELLED"
          : "FAILED",
    );
    expect(output.run.deadlineMs - output.run.startedAt).toBe(60 * 60_000);
    expect(output.run.snapshot?.allowedCommitIds).toEqual(
      [...new Set([f.corpus.headSha, f.corpus.baseSha, f.corpus.mergeBaseSha])].sort(),
    );
    if (kind === "model_failure" || kind === "model_incomplete") {
      expect(kind === "model_failure" ? unmeasuredModelFailures : unterminatedModelStreams).toBe(1);
      if (kind === "model_failure") {
        expect(output.run.usage?.inputTokens).toBe(calls * 10);
        expect(output.run.usage?.outputTokens).toBe(calls * 4);
        expect(output.run.usage?.costUsd).toBeCloseTo(calls * 0.003);
      } else expect(output.run.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null });
    } else {
      expect(output.run.usage?.inputTokens).toBe(calls * 10);
      expect(output.run.usage?.outputTokens).toBe(calls * 4);
      expect(output.run.usage?.costUsd).toBeCloseTo(calls * 0.003);
    }
    if (["raw_evidence", "raw_outer", "raw_coercion", "secret_evidence"].includes(kind))
      expect(records).toHaveLength(0);
    else expect(records.length).toBeGreaterThan(0);
    if (kind.startsWith("secret_")) {
      expect(output.run.reason).toBe("source_secret_omitted");
      expect(output.result).toBeNull();
      expect(secretOmissions).toHaveLength(1);
      expect(secretOmissions[0]!.omissions).toContainEqual(
        expect.objectContaining({ kind: "github_token", sha256: sha256Hex(secretCanary) }),
      );
      expect(JSON.stringify({ records, qualityRecords, secretOmissions, output })).not.toContain(secretCanary);
      expect(records.some((record) => record.kind === "final")).toBeFalse();
    }
    if (["raw_evidence", "raw_outer", "raw_coercion", "raw_disposition"].includes(kind)) {
      expect(corruptedArguments).toBeTrue();
      expect(output.run.reason).toMatch(/before coercion|record tool failed validation/);
      expect(qualityRecords.some((record) => record.payload.kind === "disposition")).toBeFalse();
    }
    if (kind.startsWith("host_close_")) {
      expect(records.at(-1)?.kind).toBe("final");
      expect(output.run.reason).toContain("cleanup");
      expect(output.result).toBeNull();
      expect(store.getAttempts(output.run.runId).every((attempt) => attempt.state !== "sealed")).toBeTrue();
    }
    expect(output.run.purgeAfter! - output.run.terminalAt!).toBe(30 * 24 * 60 * 60_000);
    for (const ack of acknowledged) {
      const stored = qualityRecords.find((record) => record.id === ack.id);
      expect(stored).toBeDefined();
      expect(records.find((record) => record.sequence === stored!.source.sequence)?.sha256).toBe(ack.digest);
    }
    if (expectedSuccess) {
      expect(output.result).not.toBeNull();
      expect(output.result?.nativeCompletion.nativeLineage.attempts).toHaveLength(
        kind === "citation_repair" ? 5 : kind === "finding" || production ? 3 : 2,
      );
      for (const attempt of output.result!.nativeCompletion.nativeLineage.attempts)
        expect(attempt).toMatchObject({
          status: "completed",
          settlement: "settled",
          jobPromiseResolved: true,
          registryRemoved: true,
          disposeResolved: true,
        });
      expect(output.result!.nativeCompletion.final.kind).toBe("final");
      expect(records.filter((record) => record.kind === "control")).toHaveLength(kind === "citation_repair" ? 2 : 1);
      expect(records.at(-1)?.payload).toMatchObject({ result: output.result!.final });
      if (kind === "baseline") expect(output.result!.final).toEqual({ body });
      else {
        const final = qualityFinalSchema.parse(output.result!.final);
        expect(final.findings).toHaveLength(kind === "finding" || kind === "citation_repair" || production ? 1 : 0);
        expect(final.omissionStageIds).toEqual([stages.get("omission")!.id]);
        if (kind === "finding" || production) {
          expect(qualityRecords.filter((record) => record.payload.kind === "candidate")).toHaveLength(1);
          expect(final.findings[0]!.sourceCandidateIds).toEqual([candidate!.id]);
          const origin = qualityRecords.find((record) => record.id === candidate!.id)!;
          const verifier = qualityRecords.find((record) => record.id === verification!.id)!;
          expect(origin.source.sessionId).not.toBe(verifier.source.sessionId);
          expect(inspections).toContain(`verification:${f.corpus.headSha}:consumer.ts`);
          if (production) {
            const native = output.result!.nativeCompletion.nativeLineage.attempts.find(
              (attempt) => attempt.sessionId === verifier.source.sessionId,
            );
            expect(native?.verificationAssignments).toEqual([
              { candidateId: candidate!.id, candidateDigest: candidate!.candidateDigest! },
            ]);
          }
        }
        if (kind === "citation_repair") {
          const attempts = store.getAttempts(output.run.runId);
          expect(attempts).toHaveLength(2);
          expect(attempts[0]).toMatchObject({
            kind: "initial",
            state: "rejected",
            errors: [{ code: "citation_invalid" }],
          });
          expect(attempts[1]).toMatchObject({ kind: "native_revision", state: "sealed" });
          expect(attempts[0]!.permit.deadlineMs).toBe(attempts[1]!.permit.deadlineMs);
          expect(output.run.repairCount).toBe(0);
          expect(qualityRecords.filter((record) => record.payload.kind === "candidate")).toHaveLength(2);
          expect(qualityRecords.find((record) => record.id === candidate!.id)?.payload).toEqual(proposed);
          expect(qualityRecords.find((record) => record.id === refutedDisposition!.id)?.payload).toMatchObject({
            candidateId: candidate!.id,
            state: "refuted",
            supersedesDispositionId: initialDisposition!.id,
            counterevidenceIds: [citationCounterevidence!.id],
          });
          expect(final.findings[0]!.sourceCandidateIds).toEqual([correctedCandidate!.id]);
          expect(final.findings[0]!.location.lineStart).toBe(1);
          const origin = qualityRecords.find((record) => record.id === correctedCandidate!.id)!;
          const verifier = qualityRecords.find((record) => record.id === correctedVerification!.id)!;
          const native = output.result!.nativeCompletion.nativeLineage.attempts.find(
            (attempt) => attempt.sessionId === verifier.source.sessionId,
          )!;
          expect(origin.source.sessionId).not.toBe(verifier.source.sessionId);
          expect(native.verificationAssignments).toEqual([
            { candidateId: correctedCandidate!.id, candidateDigest: correctedCandidate!.candidateDigest! },
          ]);
          expect(origin.source.sequence).toBeGreaterThan(attempts[0]!.receipt!.sequence);
          expect(inspections).toContain(`reinspection:${f.corpus.headSha}:producer.ts`);
          expect(inspections).toContain(`correctedverification:${f.corpus.headSha}:consumer.ts`);
        }
      }
    } else {
      expect(output.result).toBeNull();
      expect(output.run.reason).toBeTruthy();
      if (kind === "missing_omission" || kind === "self_verification" || kind === "wrong_assignment")
        expect(rejected?.status).toBe("revision_required");
      if (kind === "bad_location") {
        expect(rejected?.status).toBe("revision_required");
        expect(store.getAttempts(output.run.runId)[0]?.errors).toMatchObject([{ code: "citation_invalid" }]);
      }
      if (kind === "callback_failure") expect(callbackFailed).toBeTrue();
      if (kind === "model_failure" || kind === "model_incomplete") {
        expect(scriptFailure).toBeDefined();
        expect(records.some((record) => record.kind === "evidence")).toBeTrue();
        if (kind === "model_failure") {
          expect(output.run.reason).toContain("HTTP 502");
          expect(output.run.reason).toContain("provider_stream");
          expect(output.run.reason).not.toContain(secretCanary);
          expect(output.run.reason).not.toContain("Deterministic provider fixture failed");
        }
      }
    }
    expect(rootCalls).toBeGreaterThan(0);
    expect(inventory.some((item) => item.lane !== "root")).toBeTrue();
    for (const entry of inventory) {
      expect(entry.tools).toContain("inspect_review_corpus");
      expect(entry.tools).toContain("record_review_evidence");
      expect(
        entry.tools.some((tool) => ["bash", "eval", "edit", "write", "github", "search_tool_bm25"].includes(tool)),
      ).toBeFalse();
      if (entry.lane !== "root") expect(entry.tools).not.toContain("submit_review_result");
    }
    if (productionState) {
      const { repositories, repository, job, admission } = productionState;
      const sealed = output.result!;
      const authority = store.readPublicationAuthority(output.run.runId, sealed.digest);
      if (!authority) throw new Error("Actual native production seal did not yield publication authority");
      expect(authority.owner).toEqual({ jobId: job.id, jobClaimToken: job.claimToken!, jobEpoch: job.evidenceEpoch! });
      expect(authority.identity).toMatchObject({
        repositoryId: f.corpus.repositoryId,
        headSha: f.corpus.headSha,
        baseSha: f.corpus.baseSha,
        verdict: "CHANGES_REQUESTED",
        evidenceEpoch: job.evidenceEpoch,
        ciFingerprint: admission.observedCiFingerprint,
      });
      expect(store.readProductionAdmission(output.run.runId, sealed.digest)).toEqual(admission);
      expect(output.run.startedAt).toBe(admission.claimStartedAt);
      expect(output.run.deadlineMs).toBe(admission.claimStartedAt + 60 * 60_000);
      expect(output.run.snapshot?.corpusDigest).toBe(f.corpus.manifestDigest);
      expect(output.run.repairCount).toBe(0);
      expect(store.getAttempts(output.run.runId)).toHaveLength(1);
      expect(
        db.sqlite
          .query("SELECT COUNT(*) AS count FROM review_quality_production_admissions WHERE quality_run_id = ?")
          .get(output.run.runId),
      ).toEqual({ count: 1 });
      expect(sealed.body).toBe(authority.body);
      expect(sealed.bodyDigest).toBe(authority.bodyDigest);
      expect(sealed.body).toContain(proposed.title);
      expect(sealed.sourceCandidateIds).toEqual([candidate!.id]);
      const publicationBody = buildQualityPublicationBody(authority);
      expect(publicationBody.startsWith(authority.body)).toBeTrue();
      expect(publicationBody.split(publicationMarkerV2(authority.identity))).toHaveLength(2);
      const commentMarker = `<!-- parang:gjc-comment-review:${f.corpus.headSha} -->`;
      expect(publicationBody.includes(commentMarker)).toBe(kind === "production_comment");
      if (kind === "production_comment") expect(publicationBody.split(commentMarker)).toHaveLength(2);
      const ledgerBefore = store.getRecords(output.run.runId);
      const attemptsBefore = store.getAttempts(output.run.runId);
      const runBefore = store.getRun(output.run.runId);
      const callsBeforePublication = calls;
      const rootCallsBeforePublication = rootCalls;
      const requests: string[][] = [];
      let capturedReview: { body: string; commit_id: string; state: string; user: { login: string } } | undefined;
      const endpoint = `repos/${repository.owner}/${repository.name}/pulls/7/reviews`;
      const gateway: GhGateway = {
        verifyUser: async (expected) => {
          if (expected !== undefined) expect(expected).toBe(admission.admittedViewerLogin);
          return { login: admission.admittedViewerLogin };
        },
        getPullRequest: async () => ({
          number: 7,
          headRefOid: f.corpus.headSha,
          baseRefOid: f.corpus.baseSha,
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          authorLogin: kind === "production_comment" ? "reviewer" : "contributor",
          requestedReviewers: ["reviewer"],
        }),
        getPullRequestChecks: async () => [],
        run: async (args) => {
          requests.push([...args]);
          expect(args[0]).toBe("api");
          expect(args[1]).toBe(endpoint);
          expect(args.some((value) => value.includes("/issues/") || value.includes("/comments"))).toBeFalse();
          const method = args[args.indexOf("--method") + 1];
          if (method === "POST") {
            expect(requests.filter((request) => request.includes("POST"))).toHaveLength(1);
            expect(repositories.getQualityPublicationState(output.run.runId, sealed.digest)?.state).toBe("POST_FENCED");
            expect(args).toEqual([
              "api",
              endpoint,
              "--method",
              "POST",
              "--raw-field",
              `event=${kind === "production_comment" ? "COMMENT" : "REQUEST_CHANGES"}`,
              "--raw-field",
              `body=${publicationBody}`,
              "--raw-field",
              `commit_id=${f.corpus.headSha}`,
            ]);
            capturedReview = {
              body: publicationBody,
              commit_id: f.corpus.headSha,
              state: kind === "production_comment" ? "COMMENTED" : "CHANGES_REQUESTED",
              user: { login: admission.admittedViewerLogin },
            };
            if (kind === "production_ambiguous")
              throw new Error("Host fixture lost the response after accepting the exact review POST");
            return { exitCode: 0, stdout: JSON.stringify(capturedReview), stderr: "" };
          }
          expect(method).toBe("GET");
          expect(capturedReview).toBeDefined();
          return { exitCode: 0, stdout: JSON.stringify([[capturedReview]]), stderr: "" };
        },
      };
      // Freshness/target are controlled host fixture facts here. Admission, seal, intent, reservation and fence are real.
      const dependencies = {
        repositories,
        gateway,
        isCurrent: async () => true,
        pr: { owner: repository.owner, repo: repository.name, number: 7, headSha: f.corpus.headSha },
        ...authority.identity,
        channel: "review" as const,
        body: publicationBody,
        sourceQualityRunId: authority.qualityRunId,
        sourceSealDigest: authority.sealDigest,
        sourceAuthority: authority,
        jobId: authority.owner.jobId,
        jobClaimToken: authority.owner.jobClaimToken,
        descriptionIdentity: {
          snapshotKey: authority.identity.descriptionSnapshotKey,
          observedDescriptionDigest: authority.identity.observedDescriptionDigest,
          projectionDigest: authority.identity.projectionDigest,
        },
        allowCommentTarget: authority.publicationTarget === "comment_review",
        verifyMutationTarget: async () => authority.publicationTarget,
      };
      const outcome = await publishReview(authority.identity.verdict, dependencies);
      expect(outcome.kind).toBe(kind === "production_ambiguous" ? "ambiguous" : "published");
      const publication = repositories.getQualityPublicationState(output.run.runId, sealed.digest);
      if (!publication) throw new Error("Publication did not persist its exact quality source action");
      if (kind === "production_ambiguous") {
        expect(publication.state).toBe("AMBIGUOUS");
        expect(requests).toHaveLength(1);
        expect((await publishReview(authority.identity.verdict, dependencies)).kind).toBe("duplicate");
        expect(requests).toHaveLength(1);
        const detail = { qualityRunId: output.run.runId, sealDigest: sealed.digest };
        repositories.failReviewJob(job.id, job.claimToken!, "publication_ambiguous", detail, {
          kind: "publication_reconciliation",
          code: "publication_ambiguous",
          retry: "publication",
          phase: "publication",
          detail,
          evidenceEpoch: job.evidenceEpoch!,
          requestEpoch: job.requestEpoch!,
          ciFingerprint: job.ciFingerprint!,
          policyDigest: admission.policyDigest,
        });
        expect(repositories.hasLiveReviewClaim(job.id, job.claimToken!)).toBeFalse();
        const work = repositories.claimPublicationReconciliationWork(1)[0];
        if (!work) throw new Error("Actual ambiguous action was not selected for reconciliation");
        expect(work).toMatchObject({
          actionId: publication.actionId,
          intentId: publication.intentId,
          sourceQualityRunId: output.run.runId,
          sourceSealDigest: sealed.digest,
          admittedViewerLogin: admission.admittedViewerLogin,
          publicationTarget: authority.publicationTarget,
          body: publicationBody,
          headSha: f.corpus.headSha,
        });
        await gateway.verifyUser(work.admittedViewerLogin);
        const reconciled = await reconcilePublishedVerdict(
          gateway,
          work.publicationTarget,
          work.verdict,
          { owner: repository.owner, repo: repository.name, number: work.pullRequestNumber, headSha: work.headSha },
          work.body,
        );
        expect(reconciled.kind).toBe("MATCH");
        if (reconciled.kind !== "MATCH") throw new Error("Captured exact native review did not reconcile");
        expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: reconciled.kind })).toBe(
          "confirmed",
        );
        expect(repositories.claimPublicationReconciliationWork(1)).toEqual([]);
        expect(requests.filter((request) => request.includes("GET"))).toHaveLength(1);
      } else {
        expect(publication.state).toBe("CONFIRMED");
        expect(requests.filter((request) => request.includes("GET"))).toHaveLength(0);
      }
      expect(repositories.getQualityPublicationState(output.run.runId, sealed.digest)?.state).toBe("CONFIRMED");
      expect(db.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "COMPLETED",
        completion_code: "completed_publication",
      });
      expect(db.sqlite.query("SELECT state, outcome_kind FROM review_runs WHERE id = ?").get(job.claimToken!)).toEqual({
        state: "COMPLETED",
        outcome_kind: "completed_publication",
      });
      expect(db.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get()).toEqual({ count: 1 });
      expect(db.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({ count: 1 });
      expect((await publishReview(authority.identity.verdict, dependencies)).kind).toBe("duplicate");
      expect(requests.filter((request) => request.includes("POST"))).toHaveLength(1);
      expect(calls).toBe(callsBeforePublication);
      expect(rootCalls).toBe(rootCallsBeforePublication);
      expect(store.getRecords(output.run.runId)).toEqual(ledgerBefore);
      expect(store.getAttempts(output.run.runId)).toEqual(attemptsBefore);
      expect(store.getRun(output.run.runId)).toEqual(runBefore);
      expect(store.getResult(output.run.runId)).toEqual(sealed);
      expect(store.readPublicationAuthority(output.run.runId, sealed.digest)).toEqual(authority);
      expect(db.sqlite.query("SELECT COUNT(*) AS count FROM review_quality_runs").get()).toEqual({ count: 1 });
    } else if (output.result) {
      expect(store.readPublicationAuthority(output.run.runId, output.result.digest)).toBeNull();
      expect(db.sqlite.query("SELECT COUNT(*) AS count FROM review_quality_production_admissions").get()).toEqual({
        count: 0,
      });
    }
    expect(await readFile(f.corpus.manifestPath)).toEqual(manifestBefore);
    expect(await readFile(join(f.corpus.gitDirectory, "config"))).toEqual(configBefore);
    expect((await readdir(f.corpus.corpusDirectory)).sort()).toEqual(["manifest.json", "objects.git"]);
    expect(await Bun.file(join(workDirectory!, ".gjc", "agents", "executor.md")).exists()).toBeFalse();
  } finally {
    db.close();
    await cleanup(f.root);
  }
}

test.each([
  "finding",
  "clean",
  "missing_omission",
  "self_verification",
  "wrong_assignment",
  "raw_evidence",
  "raw_outer",
  "raw_coercion",
  "raw_disposition",
  "bad_location",
  "citation_repair",
  "baseline",
  "cancel",
  "model_failure",
  "model_incomplete",
  "callback_failure",
  "host_close_failure",
  "host_close_cancel",
  "secret_evidence",
  "secret_disposition",
  "secret_final",
] as const)("quality runner actual SDK no-post path: %s", async (kind) => {
  await scenario(kind);
}, 240_000);

test.each([
  "production_formal",
  "production_comment",
  "production_ambiguous",
] as const)("quality runner actual SDK production admission and publication: %s", async (kind) => {
  await scenario(kind);
}, 240_000);

test("quality runner rejects unavailable explicit model without inference and retains failed run", async () => {
  const f = await fixture(false);
  const db = new ParangDatabase(join(f.root, "host.sqlite"));
  try {
    let calls = 0;
    const output = await runQualityTestReview({
      store: new ReviewQualityStore(db),
      mode: "improved",
      corpus: f.corpus,
      prNumber: 7,
      scope,
      models: [model],
      defaultModel: { provider: "absent", id: "absent" },
      invoke() {
        calls++;
        throw new Error("Must not invoke");
      },
    });
    expect(calls).toBe(0);
    expect(output.run.status).toBe("FAILED");
    expect(output.run.reason).toContain("Default model is outside");
    expect(output.run.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null });
    expect(output.result).toBeNull();
  } finally {
    db.close();
    await cleanup(f.root);
  }
}, 60_000);

test("quality usage stays unknown after known, missing, then known request usage", () => {
  const known = { input: 10, output: 4, cost: { total: 0.25 } };
  let usage = accumulateQualityReviewUsage(undefined, known);
  expect(usage).toEqual({ inputTokens: 10, outputTokens: 4, costUsd: 0.25 });
  usage = accumulateQualityReviewUsage(usage, undefined);
  expect(usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null });
  expect(accumulateQualityReviewUsage(usage, known)).toEqual(usage);
});

test("quality usage stays unknown when the first request has no terminal usage", () => {
  const unmeasured = accumulateQualityReviewUsage(undefined, undefined);
  expect(accumulateQualityReviewUsage(unmeasured, { input: 10, output: 4, cost: { total: 0.25 } })).toEqual({
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
  });
});

test.each([
  undefined,
  null,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
  "4",
])("quality usage keeps invalid token field unknown without discarding measured fields: %s", (invalid) => {
  const initial = accumulateQualityReviewUsage(undefined, { input: 10, output: 4, cost: { total: 0.25 } });
  const missing = accumulateQualityReviewUsage(initial, { input: invalid, output: 6, cost: { total: 0.5 } });
  expect(missing).toEqual({ inputTokens: null, outputTokens: 10, costUsd: 0.75 });
  expect(accumulateQualityReviewUsage(missing, { input: 20, output: 2, cost: { total: 0.25 } })).toEqual({
    inputTokens: null,
    outputTokens: 12,
    costUsd: 1,
  });
});

test("quality usage invalidates output and cost independently and never restores them", () => {
  const initial = accumulateQualityReviewUsage(undefined, { input: 2, output: 3, cost: { total: 0.5 } });
  const missingOutput = accumulateQualityReviewUsage(initial, { input: 5, cost: { total: 0.25 } });
  expect(missingOutput).toEqual({ inputTokens: 7, outputTokens: null, costUsd: 0.75 });
  const missingCost = accumulateQualityReviewUsage(missingOutput, { input: 1, output: 4, cost: {} });
  expect(missingCost).toEqual({ inputTokens: 8, outputTokens: null, costUsd: null });
  expect(accumulateQualityReviewUsage(missingCost, { input: 1, output: 4, cost: { total: 1 } })).toEqual({
    inputTokens: 9,
    outputTokens: null,
    costUsd: null,
  });
});

test.each([
  undefined,
  null,
  -0.01,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  "0.25",
])("quality usage invalid cost poisons cost only: %s", (invalid) => {
  const usage = accumulateQualityReviewUsage(undefined, { input: 0, output: 0, cost: { total: invalid } });
  expect(accumulateQualityReviewUsage(usage, { input: 3, output: 2, cost: { total: 0.25 } })).toEqual({
    inputTokens: 3,
    outputTokens: 2,
    costUsd: null,
  });
});

test("quality usage rejects cumulative token and cost overflow without reviving unknown fields", () => {
  const initial = accumulateQualityReviewUsage(undefined, {
    input: Number.MAX_SAFE_INTEGER,
    output: 2,
    cost: { total: Number.MAX_VALUE },
  });
  const overflow = accumulateQualityReviewUsage(initial, { input: 1, output: 3, cost: { total: Number.MAX_VALUE } });
  expect(overflow).toEqual({ inputTokens: null, outputTokens: 5, costUsd: null });
  expect(accumulateQualityReviewUsage(overflow, { input: 0, output: 1, cost: { total: 0 } })).toEqual({
    inputTokens: null,
    outputTokens: 6,
    costUsd: null,
  });
});
