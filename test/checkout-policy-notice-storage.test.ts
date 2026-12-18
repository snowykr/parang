import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../src/runtime/gjc-controller-worktree.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION,
  type CheckoutPolicyBlock,
  type CheckoutPolicyNotice,
  type CheckoutPolicyNoticeClaim,
  type CheckoutPolicyNoticeIdentity,
  type CheckoutPolicyNoticePublisher,
  checkoutPolicyNoticeActionKey,
  checkoutPolicyNoticeConditionDigest,
  checkoutPolicyNoticeMarker,
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationMarkerV2,
  type ReviewCompletion,
  type ReviewIdentity,
  type ReviewJob,
  renderCheckoutPolicyNotice,
} from "../src/storage/repository-types.js";
import { RepositoryWork } from "../src/storage/repository-work.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const databases: ParangDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.sqlite.close();
});

const repositoryId = "notice-repo";
const pr = 17;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = sha256Hex("notice-storage-config");
const policyDigest = sha256Hex("notice-storage-policy");
const ciProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};
const publisher: CheckoutPolicyNoticePublisher = {
  publisherUserId: "1234",
  publisherHost: "github.com",
  publisherLogin: "parang-bot",
};
const blockProof: CheckoutPolicyBlock = {
  schemaVersion: 1,
  checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
  blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
  paths: [".gjc/evidence"],
  omittedPathCount: 0,
};

type LiveJob = ReviewJob & {
  readonly claimToken: string;
  readonly evidenceEpoch: string;
  readonly policyDigest: string;
  readonly requestEpoch: string;
  readonly ciFingerprint: string;
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
};
type NoticeRow = {
  id: string;
  state: string;
  origin_block_receipt_id: string;
  authorizing_block_receipt_id: string;
  body: string;
  body_digest: string;
  template_version: number;
  condition_digest: string;
  post_fenced_at: string | null;
  confirmation_provenance: string | null;
  review_id: number | null;
  claim_token: string | null;
  lease_expires_at: string | null;
  retry_count: number;
  retry_limit: number;
};

function fixture(authority: "assignment" | "manual" = "assignment", path = ":memory:") {
  const database = new ParangDatabase(path);
  databases.push(database);
  const repositories = new Repositories(database);
  repositories.upsertRepository({
    id: repositoryId,
    provider: "github",
    externalId: "123",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    githubHost: "github.com",
    reviewConfigId,
    policyDigest,
    requirePassedCi: true,
  });
  let sequence = 0;
  let lastJob: LiveJob | undefined;

  function admit(
    options: {
      title?: string;
      body?: string;
      requestEpoch?: string;
      ciFingerprint?: string;
      status?: "PASSED" | "FAILED";
      headSha?: string;
      baseSha?: string;
      retry?: boolean;
    } = {},
  ): LiveJob {
    sequence += 1;
    const head = options.headSha ?? headSha;
    const base = options.baseSha ?? baseSha;
    const requestEpoch = options.requestEpoch ?? `2026-12-01T00:00:${String(sequence).padStart(2, "0")}.000Z`;
    const description = createDescriptionObservationV1({
      title: options.title ?? "A genuine checkout-policy block",
      body: options.body ?? "Preserve this bounded description as real review evidence.",
    });
    repositories.upsertReviewRequest({
      repositoryId,
      pullRequestNumber: pr,
      headSha: head,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
      requestAuthority: "assignment",
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId,
      pullRequestNumber: pr,
      headSha: head,
      baseSha: base,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const identity: ReviewIdentity = {
      baseSha: base,
      reviewConfigId,
      policyDigest,
      requestEpoch,
      ciFingerprint: options.ciFingerprint ?? sha256Hex(`ci-${sequence}`),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const status = options.status ?? "PASSED";
    const observationPolicy =
      status === "PASSED" ? { reviewConfigId, policyDigest, ...ciProof } : { reviewConfigId, policyDigest };
    const enqueue = () =>
      repositories.recordCiAndEnqueue(
        repositoryId,
        pr,
        head,
        status,
        undefined,
        identity,
        false,
        options.retry === true,
        0,
        identity.ciFingerprint,
        observationPolicy,
        options.retry ? "manual" : authority,
      );
    if (options.retry) {
      if (!lastJob) throw new Error("retry fixture requires a previous real attempt");
      const disposition = repositories.operatorRetryDisposition(lastJob.id);
      if (disposition.outcome !== "retryable") throw new Error(`retry fixture refused: ${disposition.outcome}`);
      expect(repositories.retryOperatorReview(lastJob.id, disposition.stopToken, head, enqueue)).toBe("requeued");
    } else {
      expect(enqueue()).not.toBeNull();
    }
    markLocalReady(repositories);
    const job = repositories.claimNextReviewJob();
    if (
      !job?.claimToken ||
      !job.evidenceEpoch ||
      !job.policyDigest ||
      !job.requestEpoch ||
      !job.ciFingerprint ||
      !job.observedDescriptionDigest ||
      !job.projectionDigest
    )
      throw new Error("fixture must obtain a real sealed execution claim with its supplied request and CI authority");
    const live: LiveJob = {
      ...job,
      claimToken: job.claimToken,
      evidenceEpoch: job.evidenceEpoch,
      policyDigest: job.policyDigest,
      requestEpoch: job.requestEpoch,
      ciFingerprint: job.ciFingerprint,
      observedDescriptionDigest: job.observedDescriptionDigest,
      projectionDigest: job.projectionDigest,
    };
    const checkoutName = controllerWorktreeName({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: pr,
      attemptId: live.claimToken,
    });
    const workspaceRoot = "/tmp/parang-notice-storage";
    const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha: head, baseSha: base });
    const custody = {
      workspaceRoot,
      checkoutName,
      jobId: live.id,
      repositoryId,
      pullRequestNumber: pr,
      headSha: head,
      baseSha: base,
      markerDigest: marker.digest,
      claimToken: live.claimToken,
      evidenceEpoch: live.evidenceEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(custody)).toBe(true);
    expect(
      database.sqlite
        .query(`SELECT execution_protocol FROM controller_worktree_custody_v1
      WHERE workspace_root = ? AND checkout_name = ?`)
        .get(workspaceRoot, checkoutName),
    ).toEqual({ execution_protocol: 1 });
    lastJob = live;
    return live;
  }

  function completion(job: LiveJob, proof = blockProof): ReviewCompletion {
    return {
      kind: "blocked",
      code: "checkout_policy_blocked",
      retry: "none",
      phase: "controller",
      detail: { phase: "controller", code: "checkout_policy_blocked" },
      evidenceEpoch: job.evidenceEpoch,
      requestEpoch: job.requestEpoch,
      ciFingerprint: job.ciFingerprint,
      policyDigest: job.policyDigest,
      checkoutPolicyBlock: proof,
    };
  }

  function block(job: LiveJob, account: CheckoutPolicyNoticePublisher | null = publisher, proof = blockProof): string {
    const receiptId =
      account === null
        ? repositories.blockReviewJob(job.id, job.claimToken, completion(job, proof))
        : repositories.blockReviewJob(job.id, job.claimToken, completion(job, proof), account);
    expect(typeof receiptId).toBe("string");
    expect(
      database.sqlite
        .query("SELECT id FROM review_checkout_policy_blocks_v1 WHERE id = ? AND run_id = ?")
        .get(receiptId, job.claimToken),
    ).not.toBeNull();
    expect(
      database.sqlite
        .query("SELECT state, outcome_kind, error, verdict FROM review_runs WHERE id = ?")
        .get(job.claimToken),
    ).toEqual({ state: "CANCELLED", outcome_kind: "blocked", error: null, verdict: null });
    return receiptId;
  }

  function notice(): CheckoutPolicyNotice {
    const notices = repositories.listPendingCheckoutPolicyNotices();
    expect(notices).toHaveLength(1);
    return notices[0]!;
  }

  function row(id: string): NoticeRow {
    const result = database.sqlite
      .query<NoticeRow, [string]>("SELECT * FROM review_checkout_policy_notices_v1 WHERE id = ?")
      .get(id);
    if (!result) throw new Error("expected durable checkout notice");
    return result;
  }

  function claim(id: string, leaseMs?: number): CheckoutPolicyNoticeClaim {
    const result = repositories.claimCheckoutPolicyNotice(id, leaseMs);
    if (!result) throw new Error("expected independent checkout notice claim");
    return result;
  }

  function reconciliation(id: string, leaseMs?: number): CheckoutPolicyNoticeClaim {
    const result = repositories.claimCheckoutPolicyNoticeReconciliation(id, leaseMs);
    if (!result) throw new Error("expected independent checkout notice reconciliation claim");
    return result;
  }

  function domain() {
    return Object.fromEntries(
      [
        "review_jobs",
        "review_runs",
        "review_checkout_policy_blocks_v1",
        "review_requests",
        "review_publication_intents",
        "action_reservations",
        "completed_review_snapshots",
        "outbox",
        "controller_worktree_custody_v1",
        "controller_worktree_executions_v1",
      ].map((table) => [table, database.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    );
  }

  return { database, repositories, admit, completion, block, notice, row, claim, reconciliation, domain };
}

function publication(notice: Pick<CheckoutPolicyNotice, "identity" | "body">) {
  return {
    reviewId: 90210,
    reviewHeadSha: notice.identity.headSha,
    reviewState: "COMMENTED" as const,
    submittedAt: "2026-12-02T12:00:00.000Z",
    body: notice.body,
    publication: "pr_comment" as const,
  };
}

function normalReview(
  f: ReturnType<typeof fixture>,
  job: LiveJob,
  target: "formal_review" | "pr_comment" = "formal_review",
) {
  const identity: PublicationIntentV2Identity = {
    channel: "review",
    repositoryId,
    pullRequestNumber: pr,
    headSha,
    baseSha,
    verdict: "CHANGES_REQUESTED",
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest: job.observedDescriptionDigest,
    projectionDigest: job.projectionDigest,
    descriptionSnapshotKey: makeDescriptionSnapshotKey({
      repositoryId,
      pullRequestNumber: pr,
      headSha,
      baseSha,
      observedDescriptionDigest: job.observedDescriptionDigest,
    }),
  };
  const body = `Native normal review: CHANGES_REQUESTED.\n\n${publicationMarkerV2(identity)}`;
  const intent = f.repositories.materializePublicationIntentV2({
    ...identity,
    ...publisher,
    body,
    nativeAuthority: {
      jobId: job.id,
      jobClaimToken: job.claimToken,
      sourceSnapshotDigest: sha256Hex(canonicalizeJson({ headSha, baseSha, description: job.projectionDigest })),
      acceptedSynthesisDigest: sha256Hex(canonicalizeJson({ verdict: identity.verdict, findings: [] })),
      bodyDigest: sha256Hex(body),
    },
  });
  const reservation = f.repositories.reservePublicationIntentV2(intent.intentId, intent.actionId, {
    jobId: job.id,
    jobEpoch: job.evidenceEpoch,
    jobClaimToken: job.claimToken,
  });
  if (!reservation) throw new Error("normal review must obtain its genuine native reservation");
  expect(
    f.repositories.fencePublicationV2({
      ...intent,
      actionKey: publicationActionKeyV2(identity),
      bodyDigest: sha256Hex(body),
      claimToken: reservation.claimToken,
      target,
      publisherUserId: publisher.publisherUserId,
      publisherHost: publisher.publisherHost,
    }),
  ).toBe(true);
  return {
    ...intent,
    confirm(submittedAt = "2026-12-01T12:00:00.000Z") {
      expect(
        f.repositories.confirmPublicationPostV2({
          ...intent,
          publicationTarget: target,
          review: {
            reviewId: 80210,
            reviewHeadSha: headSha,
            reviewState: target === "pr_comment" ? "COMMENTED" : "CHANGES_REQUESTED",
            submittedAt,
          },
        }),
      ).toBe(true);
    },
  };
}

function normalReviewHistory(database: ParangDatabase, job: LiveJob) {
  return {
    ...Object.fromEntries(
      ["review_publication_intents", "action_reservations", "completed_review_snapshots", "outbox"].map((table) => [
        table,
        database.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      ]),
    ),
    run: database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(job.claimToken),
  };
}

function condition(): CheckoutPolicyNoticeIdentity {
  return {
    version: 1,
    purpose: "checkout_policy_notice",
    githubHost: "github.com",
    repositoryId,
    pullRequestNumber: pr,
    headSha,
    baseSha,
    checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
    reasonCode: "checkout_policy_blocked",
    blockedInputsDigest: blockProof.blockedInputsDigest,
  };
}

describe("checkout-policy notice public detail", () => {
  for (const state of [
    "PENDING",
    "RESERVED",
    "DEFERRED",
    "POST_FENCED",
    "CONFIRMED",
    "AMBIGUOUS",
    "RECONCILING",
    "ABSENT",
    "STOPPED",
  ] as const) {
    test(`${state} stays one Inactive BLOCKED card with only confirmed delivery linked`, () => {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      if (state !== "PENDING") {
        const claim = f.claim(notice.id);
        if (state === "DEFERRED") {
          expect(
            f.repositories.deferCheckoutPolicyNotice(
              claim,
              "checkout_policy_notice_transient",
              "2999-01-01T00:00:00.000Z",
            ),
          ).toBe(true);
        } else if (state === "STOPPED") {
          expect(f.repositories.stopCheckoutPolicyNotice(claim, "checkout_policy_notice_stopped")).toBe(true);
        } else if (state !== "RESERVED") {
          expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
          if (state === "CONFIRMED") {
            expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(notice), "local_post")).toBe(true);
            // A terminal notice is not rebound to the later same-condition block.
            f.block(f.admit({ retry: true }));
          } else if (state !== "POST_FENCED") {
            expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous")).toBe(
              true,
            );
            if (state === "RECONCILING") f.reconciliation(notice.id);
            if (state === "ABSENT") {
              expect(f.repositories.observeCheckoutPolicyNoticeAbsent(f.reconciliation(notice.id))).toBe(
                "inconclusive",
              );
              expect(f.repositories.observeCheckoutPolicyNoticeAbsent(f.reconciliation(notice.id))).toBe("absent");
            }
          }
        }
      }
      const before = f.domain();
      const cards = f.repositories.dashboardStatus().cards;
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        kind: "INACTIVE",
        lane: "Inactive",
        tag: "BLOCKED",
        checkoutPolicyNotice: {
          state,
          ...(state === "CONFIRMED"
            ? { reviewUrl: "https://github.com/acme/widget/pull/17#pullrequestreview-90210" }
            : {}),
        },
      });
      const detail = (cards[0] as unknown as { checkoutPolicyNotice: Record<string, unknown> }).checkoutPolicyNotice;
      expect(Object.keys(detail).sort()).toEqual(state === "CONFIRMED" ? ["reviewUrl", "state"] : ["state"]);
      expect(cards[0]).not.toHaveProperty("result");
      expect(f.domain()).toEqual(before);
    });
  }

  test("a changed block condition cannot borrow the old confirmed notice link", () => {
    const f = fixture();
    f.block(f.admit());
    const old = f.notice();
    const claim = f.claim(old.id);
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(old), "local_post")).toBe(true);
    f.block(f.admit({ retry: true }), publisher, {
      ...blockProof,
      blockedInputsDigest: sha256Hex(canonicalizeJson(["config.json"])),
      paths: [".gjc/config.json"],
    });
    const cards = f.repositories.dashboardStatus().cards;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ tag: "BLOCKED", checkoutPolicyNotice: { state: "PENDING" } });
    expect(cards[0]).not.toHaveProperty("checkoutPolicyNotice.reviewUrl");
  });

  test("an unproven publisher does not fabricate notice delivery detail", () => {
    const f = fixture();
    f.block(f.admit(), null);
    const cards = f.repositories.dashboardStatus().cards;
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ tag: "BLOCKED" });
    expect(cards[0]).not.toHaveProperty("checkoutPolicyNotice");
  });
});

describe("checkout-policy notice atomic admission", () => {
  test("seals one purpose-specific notice with a real immutable blocked receipt and no normal publication", () => {
    const f = fixture();
    const job = f.admit();
    const receiptId = f.block(job);
    const notice = f.notice();
    expect(notice).toMatchObject({
      identity: condition(),
      conditionDigest: checkoutPolicyNoticeConditionDigest(condition()),
      actionKey: checkoutPolicyNoticeActionKey(condition()),
      marker: checkoutPolicyNoticeMarker(condition()),
      body: renderCheckoutPolicyNotice(condition(), blockProof),
      templateVersion: CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION,
      publicationTarget: "pr_comment",
      state: "PENDING",
      ...publisher,
      originBlockReceiptId: receiptId,
      authorizingBlockReceiptId: receiptId,
    });
    expect(notice.bodyDigest).toBe(sha256Hex(notice.body));
    for (const table of ["action_reservations", "review_publication_intents", "completed_review_snapshots", "outbox"])
      expect(f.database.sqlite.query(`SELECT * FROM ${table}`).all()).toHaveLength(0);
    expect(f.database.sqlite.query("SELECT cleared_at FROM review_requests").get()).toEqual({ cleared_at: null });
    expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(f.database.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  test("base RepositoryWork remains independent and absent publisher never guesses a notice", () => {
    const f = fixture();
    const job = f.admit();
    const base = new RepositoryWork(f.database);
    const receiptId = base.blockReviewJob(job.id, job.claimToken, f.completion(job));
    expect(typeof receiptId).toBe("string");
    expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
    expect(f.database.sqlite.query("SELECT outcome_kind FROM review_runs WHERE id = ?").get(job.claimToken)).toEqual({
      outcome_kind: "blocked",
    });
  });

  test("invalid publisher and notice write failure roll back the receipt and blocked terminalization", () => {
    for (const mode of ["invalid_publisher", "storage_failure"] as const) {
      const f = fixture();
      const job = f.admit();
      const before = f.domain();
      if (mode === "storage_failure")
        f.database.sqlite.exec(`
        CREATE TRIGGER reject_notice_fixture BEFORE INSERT ON review_checkout_policy_notices_v1
        BEGIN SELECT RAISE(ABORT, 'fixture notice write rejection'); END;
      `);
      expect(() =>
        f.repositories.blockReviewJob(
          job.id,
          job.claimToken,
          f.completion(job),
          mode === "invalid_publisher" ? { ...publisher, publisherUserId: "01234" } : publisher,
        ),
      ).toThrow();
      expect(f.domain()).toEqual(before);
      expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
    }
  });

  test("failure to finish the blocked run rolls back its receipt and notice together", () => {
    const f = fixture();
    const job = f.admit();
    const before = f.domain();
    f.database.sqlite.exec(`CREATE TRIGGER reject_block_finish_fixture BEFORE UPDATE ON review_runs
      WHEN NEW.outcome_kind = 'blocked'
      BEGIN SELECT RAISE(ABORT, 'fixture blocked finish rejection'); END;`);
    expect(() => f.repositories.blockReviewJob(job.id, job.claimToken, f.completion(job), publisher)).toThrow();
    expect(f.domain()).toEqual(before);
    expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
    expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("migration 99 preserves 98 and does not backfill genuine historical blocks or generic failures", () => {
    expect(SCHEMA_VERSION).toBe(122);
    const migration98 = migrations.find((migration) => migration.version === 98);
    const migration99 = migrations.find((migration) => migration.version === 99);
    expect(migration98?.sql).toContain("CREATE TABLE review_checkout_policy_blocks_v1");
    if (!migration99) throw new Error("checkout notice migration 99 is required");
    const f = fixture();
    const job = f.admit();
    f.block(job, null);
    const historical = f.domain();
    // Reapply only the new table migration to a database containing a genuine
    // pre-notice receipt, rather than forging a historical blocked run.
    f.database.sqlite.exec("DROP TABLE review_checkout_policy_notices_v1");
    f.database.sqlite.exec(migration99.sql);
    expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
    expect(f.domain()).toEqual(historical);
    const generic = fixture();
    const failed = generic.admit();
    generic.repositories.failReviewJob(failed.id, failed.claimToken, "checkout_policy_blocked");
    expect(generic.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
  });

  test("notice references and deferred receipt/run identity cannot outlive or forge their real proof", () => {
    const f = fixture();
    const job = f.admit();
    f.block(job);
    const notice = f.notice();
    for (const sql of [
      "UPDATE review_checkout_policy_notices_v1 SET origin_block_receipt_id = 'missing' WHERE id = ?",
      "UPDATE review_checkout_policy_notices_v1 SET authorizing_block_receipt_id = 'missing' WHERE id = ?",
      "DELETE FROM review_checkout_policy_notices_v1 WHERE id = ?",
    ])
      expect(() => f.database.sqlite.query(sql).run(notice.id)).toThrow();
    expect(() =>
      f.database.sqlite
        .query("DELETE FROM review_checkout_policy_blocks_v1 WHERE id = ?")
        .run(notice.originBlockReceiptId),
    ).toThrow();
    expect(() =>
      f.database.sqlite
        .query("UPDATE review_runs SET outcome_kind = 'runtime_failure' WHERE id = ?")
        .run(job.claimToken),
    ).toThrow();
    expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("checkout-policy notice condition and sealed provenance", () => {
  test("real Retry plus request/CI/description/template-input churn deduplicates and advances only the authorizer", () => {
    const f = fixture();
    const first = f.admit();
    const origin = f.block(first);
    const original = f.notice();
    const second = f.admit({
      retry: true,
      title: "New description",
      ciFingerprint: sha256Hex("different-ci"),
      status: "FAILED",
    });
    const authorizer = f.block(
      second,
      { ...publisher, publisherLogin: "renamed-parang" },
      {
        ...blockProof,
        paths: [],
        omittedPathCount: 1,
      },
    );
    const retained = f.notice();
    expect(authorizer).not.toBe(origin);
    expect(retained).toEqual({ ...original, authorizingBlockReceiptId: authorizer });
    expect(retained.body).toBe(original.body);
    expect(retained.publisherLogin).toBe(publisher.publisherLogin);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toHaveLength(1);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toHaveLength(2);
    const retainedClaim = f.claim(retained.id);
    expect(retainedClaim.authority).toEqual({
      jobId: second.id,
      runId: second.claimToken,
      evidenceEpoch: second.evidenceEpoch,
      requestEpoch: second.requestEpoch,
      ciFingerprint: second.ciFingerprint,
      reviewConfigId: second.reviewConfigId,
      policyDigest: second.policyDigest,
      observedDescriptionDigest: second.observedDescriptionDigest,
      projectionDigest: second.projectionDigest,
      requestAuthority: "manual",
    });
    expect(Object.hasOwn(retained, "authority")).toBe(false);
    expect(f.repositories.fenceCheckoutPolicyNotice(retainedClaim)).toBe(true);
  });

  test("new pre-fence authorizer invalidates an old sealed claim instead of rebinding its token", () => {
    const f = fixture();
    const first = f.admit();
    f.block(first);
    const notice = f.notice();
    const old = f.claim(notice.id);
    const next = f.admit({ retry: true, title: "Fresh request proof" });
    const authorizer = f.block(next);
    expect(f.row(notice.id).authorizing_block_receipt_id).toBe(authorizer);
    expect(f.repositories.fenceCheckoutPolicyNotice(old)).toBe(false);
    expect(f.repositories.confirmCheckoutPolicyNotice(old, publication(old), "remote_recovered")).toBe(false);
  });

  test("same condition from another account or host still records BLOCKED without attaching or resealing", () => {
    for (const different of [
      { ...publisher, publisherUserId: "9876" },
      { ...publisher, publisherHost: "github.example.com" },
    ]) {
      const f = fixture();
      const first = f.admit();
      f.block(first);
      const original = f.notice();
      const originalRow = f.row(original.id);
      const next = f.admit({ retry: true });
      f.block(next, different);
      expect(f.row(original.id)).toEqual(originalRow);
      expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toHaveLength(1);
      expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toHaveLength(2);
      expect(f.repositories.claimCheckoutPolicyNotice(original.id)).toBeNull();
    }
  });

  test("direct SQL cannot attach a later genuine receipt after its live block transaction has finished", () => {
    const f = fixture();
    f.block(f.admit());
    const original = f.notice();
    const freshReceipt = f.block(f.admit({ retry: true }), null);
    const before = f.row(original.id);
    expect(() =>
      f.database.sqlite
        .query(`UPDATE review_checkout_policy_notices_v1
      SET authorizing_block_receipt_id = ? WHERE id = ?`)
        .run(freshReceipt, original.id),
    ).toThrow();
    expect(f.row(original.id)).toEqual(before);
  });

  test("a different blocked input condition gets a different notice and action key", () => {
    const f = fixture();
    f.block(f.admit());
    const original = f.notice();
    f.block(f.admit({ retry: true }), publisher, {
      ...blockProof,
      blockedInputsDigest: sha256Hex(canonicalizeJson(["settings"])),
      paths: [".gjc/settings"],
    });
    const rows = f.database.sqlite
      .query<{ condition_digest: string; action_key: string }, []>(
        "SELECT condition_digest, action_key FROM review_checkout_policy_notices_v1",
      )
      .all();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.condition_digest)).size).toBe(2);
    expect(new Set(rows.map((row) => row.action_key)).size).toBe(2);
    expect(rows.some((row) => row.action_key === original.actionKey)).toBe(true);
  });

  test("SQL cannot rewrite original seals, template version, target, publisher, origin, or condition", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const immutableChanges = [
      "id = 'different-id'",
      "body = body || 'changed'",
      `body_digest = '${"e".repeat(64)}'`,
      "template_version = template_version + 1",
      `condition_digest = '${"f".repeat(64)}'`,
      "action_key = 'blocked.v1:changed'",
      "marker = '<!-- changed -->'",
      "publication_target = 'formal_review'",
      "publisher_user_id = '9999'",
      "publisher_host = 'github.example.com'",
      "publisher_login = 'renamed'",
      "repository_id = 'different-repo'",
      "pull_request_number = 18",
      `head_sha = '${"c".repeat(40)}'`,
      `base_sha = '${"d".repeat(40)}'`,
      "reason_code = 'runtime_failure'",
      `checkout_policy_digest = '${"e".repeat(64)}'`,
      `blocked_inputs_digest = '${"f".repeat(64)}'`,
      "origin_block_receipt_id = 'missing'",
    ];
    for (const change of immutableChanges)
      expect(() =>
        f.database.sqlite.query(`UPDATE review_checkout_policy_notices_v1 SET ${change} WHERE id = ?`).run(notice.id),
      ).toThrow();
    expect(f.notice()).toEqual(notice);
    expect(() =>
      f.database.sqlite
        .query(`INSERT OR REPLACE INTO review_checkout_policy_notices_v1
      SELECT * FROM review_checkout_policy_notices_v1 WHERE id = ?`)
        .run(notice.id),
    ).toThrow();
  });
});

describe("checkout-policy notice normal-review request epoch isolation", () => {
  const firstRequest = "2026-12-01T00:00:01.000Z";
  const nextRequest = "2026-12-02T00:00:01.000Z";
  const fingerprint = sha256Hex("unchanged CI across genuine requests");

  function project(f: ReturnType<typeof fixture>, requestEpoch: string) {
    f.repositories.upsertReviewRequest({
      repositoryId,
      pullRequestNumber: pr,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
      requestAuthority: "assignment",
    });
  }

  function rediscover(f: ReturnType<typeof fixture>, job: LiveJob, requestEpoch: string) {
    return f.repositories.recordCiAndEnqueue(
      repositoryId,
      pr,
      headSha,
      "PASSED",
      undefined,
      {
        baseSha,
        reviewConfigId,
        policyDigest,
        requestEpoch,
        ciFingerprint: sha256Hex("changed CI must not bypass answered or unresolved publication"),
        observedDescriptionDigest: job.observedDescriptionDigest,
        projectionDigest: job.projectionDigest,
      },
      false,
      false,
      0,
      undefined,
      { reviewConfigId, policyDigest, ...ciProof },
    );
  }

  for (const target of ["formal_review", "pr_comment"] as const) {
    test(`persisted E1 CONFIRMED ${target} suppresses an optional notice without rolling back a custody-backed E2 block`, () => {
      const directory = mkdtempSync(join(tmpdir(), "parang-notice-request-epoch-"));
      const path = join(directory, "notice.sqlite");
      let f = fixture("assignment", path);
      function close() {
        const index = databases.indexOf(f.database);
        if (index !== -1) {
          databases.splice(index, 1);
          f.database.sqlite.close();
        }
      }
      try {
        const first = f.admit({ requestEpoch: firstRequest, ciFingerprint: fingerprint });
        const action = normalReview(f, first, target);
        action.confirm();
        expect(
          f.database.sqlite
            .query(`SELECT state, json_extract(detail_json, '$.projectedRequestEpochAtFence') AS projected
            FROM action_reservations WHERE id = ?`)
            .get(action.actionId),
        ).toEqual({ state: "CONFIRMED", projected: firstRequest });
        expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, firstRequest)).toBe(true);
        expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
        const history = normalReviewHistory(f.database, first);
        close();
        f = fixture("assignment", path);
        expect(normalReviewHistory(f.database, first)).toEqual(history);

        // No Retry, force, changed head, description, policy, or CI is needed:
        // only the genuinely newer request admits this custody-backed claim.
        const next = f.admit({ requestEpoch: nextRequest, ciFingerprint: fingerprint });
        expect(next).toMatchObject({ headSha, baseSha, requestEpoch: nextRequest, requestAuthority: "assignment" });
        expect(next.evidenceEpoch).not.toBe(first.evidenceEpoch);
        expect(next.claimToken).not.toBe(first.claimToken);
        expect(next.ciFingerprint).toBe(first.ciFingerprint);
        expect(next.observedDescriptionDigest).toBe(first.observedDescriptionDigest);
        expect(next.projectionDigest).toBe(first.projectionDigest);
        expect(f.repositories.hasLiveReviewClaim(next.id, next.claimToken)).toBe(true);
        expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
        expect(normalReviewHistory(f.database, first)).toEqual(history);

        // Normal publication makes the optional notice ineligible, not the
        // authentic receipt + physical CANCELLED/blocked transaction.
        const receiptId = f.block(next);
        expect(
          f.database.sqlite
            .query(`SELECT run_id, evidence_epoch, request_epoch, request_authority
            FROM review_checkout_policy_blocks_v1 WHERE id = ?`)
            .get(receiptId),
        ).toEqual({
          run_id: next.claimToken,
          evidence_epoch: next.evidenceEpoch,
          request_epoch: nextRequest,
          request_authority: "assignment",
        });
        expect(
          f.database.sqlite.query("SELECT state, claim_token, error FROM review_jobs WHERE id = ?").get(next.id),
        ).toEqual({ state: "CANCELLED", claim_token: null, error: null });
        expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
        expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
        expect(f.repositories.listCheckoutPolicyNoticeReconciliationCandidates()).toEqual([]);
        const blocked = f.domain();
        expect(normalReviewHistory(f.database, first)).toEqual(history);
        close();
        f = fixture("assignment", path);
        expect(f.domain()).toEqual(blocked);
        f.repositories.reconcileExpiredLeases();
        expect(f.domain()).toEqual(blocked);
        expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
        expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
        expect(f.repositories.listCheckoutPolicyNoticeReconciliationCandidates()).toEqual([]);
        expect(
          f.database.sqlite
            .query("SELECT state, outcome_kind, error, verdict FROM review_runs WHERE id = ?")
            .get(next.claimToken),
        ).toEqual({ state: "CANCELLED", outcome_kind: "blocked", error: null, verdict: null });
        expect(f.domain()).toEqual(blocked);
        expect(normalReviewHistory(f.database, first)).toEqual(history);
        expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, firstRequest)).toBe(true);
        expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
        expect(f.database.sqlite.query("SELECT request_epoch, cleared_at FROM review_requests").get()).toEqual({
          request_epoch: nextRequest,
          cleared_at: null,
        });
        expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(f.database.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  test("a pending same-condition notice retains its seal and authorizer when confirmed normal publication makes attachment ineligible", () => {
    const f = fixture("manual");
    const original = f.admit({ requestEpoch: "2026-11-30T00:00:01.000Z" });
    const originalReceiptId = f.block(original);
    const notice = f.notice();
    const pending = f.row(notice.id);
    expect(f.repositories.manualReviewRequestDisposition(repositoryId, pr, headSha, baseSha)).toEqual({
      outcome: "admit",
    });
    const first = f.admit({ requestEpoch: firstRequest, ciFingerprint: fingerprint });
    normalReview(f, first, "pr_comment").confirm();
    const history = normalReviewHistory(f.database, first);
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, firstRequest)).toBe(true);
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
    expect(f.repositories.manualReviewRequestDisposition(repositoryId, pr, headSha, baseSha)).toEqual({
      outcome: "admit",
    });
    const next = f.admit({ requestEpoch: nextRequest, ciFingerprint: fingerprint });
    expect(next.requestAuthority).toBe("manual");
    const nextReceiptId = f.block(next);
    expect(nextReceiptId).not.toBe(originalReceiptId);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toHaveLength(2);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toHaveLength(1);
    expect(f.row(notice.id)).toEqual(pending);
    expect(f.row(notice.id)).toMatchObject({
      origin_block_receipt_id: originalReceiptId,
      authorizing_block_receipt_id: originalReceiptId,
      state: "PENDING",
      post_fenced_at: null,
    });
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    expect(f.row(notice.id)).toMatchObject({
      origin_block_receipt_id: originalReceiptId,
      authorizing_block_receipt_id: originalReceiptId,
      post_fenced_at: null,
    });
    expect(normalReviewHistory(f.database, first)).toEqual(history);
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
  });

  test("CONFIRMED coverage for the same request still prevents another admission and checkout notice", () => {
    const f = fixture();
    const first = f.admit({ requestEpoch: firstRequest, ciFingerprint: fingerprint });
    normalReview(f, first).confirm();
    const history = normalReviewHistory(f.database, first);
    project(f, firstRequest);
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, firstRequest)).toBe(true);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(rediscover(f, first, firstRequest)).toBeNull();
      markLocalReady(f.repositories);
      expect(f.repositories.claimNextReviewJob()).toBeNull();
    }
    expect(normalReviewHistory(f.database, first)).toEqual(history);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
  });

  test("CONFIRMED E1 retains coverage of E2 projected at its fence even though the completion names E1", () => {
    const f = fixture();
    const first = f.admit({ requestEpoch: firstRequest, ciFingerprint: fingerprint });
    project(f, nextRequest);
    const action = normalReview(f, first, "pr_comment");
    action.confirm("2026-12-02T12:00:00.000Z");
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
    expect(
      f.database.sqlite
        .query(`SELECT state, json_extract(detail_json, '$.projectedRequestEpochAtFence') AS projected
        FROM action_reservations WHERE id = ?`)
        .get(action.actionId),
    ).toEqual({ state: "CONFIRMED", projected: nextRequest });
    const history = normalReviewHistory(f.database, first);
    // Reobserving the identical projection cannot erase its durable answer.
    project(f, nextRequest);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(rediscover(f, first, nextRequest)).toMatchObject({
        id: first.id,
        state: "COMPLETED",
        evidenceEpoch: first.evidenceEpoch,
        requestEpoch: firstRequest,
      });
      markLocalReady(f.repositories);
      expect(f.repositories.claimNextReviewJob()).toBeNull();
    }
    expect(normalReviewHistory(f.database, first)).toEqual(history);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
  });

  for (const state of ["POST_FENCED", "AMBIGUOUS", "RECONCILING"] as const) {
    test(`older-request ${state} keeps all same-head successor admission and notice POSTs protected`, () => {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      const noticeClaim = f.claim(notice.id);
      const first = f.admit({ retry: true, requestEpoch: firstRequest, ciFingerprint: fingerprint });
      const action = normalReview(f, first);
      if (state !== "POST_FENCED")
        expect(f.repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBe(
          true,
        );
      f.repositories.cancelReviewJob(first.id, first.claimToken, "publication_ambiguous");
      if (state === "RECONCILING") {
        const work = f.repositories.claimPublicationReconciliationWork(1);
        expect(work).toHaveLength(1);
        expect(work[0]).toMatchObject({ actionId: action.actionId, intentId: action.intentId });
      }
      expect(
        f.database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
      ).toEqual({ state });
      project(f, nextRequest);
      const history = normalReviewHistory(f.database, first);
      const owner = f.database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(first.id);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(rediscover(f, first, nextRequest)).toMatchObject({
          id: first.id,
          state: "CANCELLED",
          evidenceEpoch: first.evidenceEpoch,
          requestEpoch: firstRequest,
        });
        markLocalReady(f.repositories);
        expect(f.repositories.claimNextReviewJob()).toBeNull();
        expect(f.database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(first.id)).toEqual(owner);
      }
      expect(f.repositories.fenceCheckoutPolicyNotice(noticeClaim)).toBe(false);
      expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
      expect(f.row(notice.id).post_fenced_at).toBeNull();
      expect(normalReviewHistory(f.database, first)).toEqual(history);
      expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toHaveLength(1);
      expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toHaveLength(1);
    });
  }

  test("a NULL-request completed observation is not an exact E2 answer but remains broad unspecified-request coverage", () => {
    const f = fixture();
    const next = f.admit({ requestEpoch: nextRequest });
    f.repositories.recordCompletedReviewSnapshot({
      repositoryId,
      pullRequestNumber: pr,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-12-01T12:00:00.000Z",
    });
    expect(f.database.sqlite.query("SELECT request_epoch FROM completed_review_snapshots").get()).toEqual({
      request_epoch: null,
    });
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha)).toBe(true);
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
    const snapshots = f.database.sqlite.query("SELECT * FROM completed_review_snapshots").all();
    f.block(next);
    const notice = f.notice();
    expect(f.repositories.fenceCheckoutPolicyNotice(f.claim(notice.id))).toBe(true);
    expect(f.database.sqlite.query("SELECT * FROM completed_review_snapshots").all()).toEqual(snapshots);
    expect(f.repositories.hasEffectiveFormalReview(repositoryId, pr, headSha, nextRequest)).toBe(false);
  });
});

describe("checkout-policy notice independent delivery authority", () => {
  test("reserves an independent bounded lease, not a resurrected review claim; two workers cannot own it", () => {
    const f = fixture();
    const job = f.admit();
    f.block(job);
    const notice = f.notice();
    const before = f.domain();
    const claim = f.claim(notice.id);
    expect(claim).toMatchObject({ ...notice, state: "RESERVED", claimKind: "delivery" });
    expect(claim.claimToken).not.toBe(job.claimToken);
    expect(Date.parse(claim.leaseExpiresAt)).toBeGreaterThan(Date.now());
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    expect(f.repositories.hasLiveReviewClaim(job.id, job.claimToken)).toBe(false);
    expect(f.domain()).toEqual(before);
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(false);
    expect(f.row(notice.id).post_fenced_at).not.toBeNull();
    expect(f.domain()).toEqual(before);
  });

  test("unfenced expired reservation can be independently reclaimed, but its original token is revoked", async () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const expired = f.claim(notice.id, 100);
    await Bun.sleep(150);
    expect(f.repositories.fenceCheckoutPolicyNotice(expired)).toBe(false);
    const fresh = f.claim(notice.id);
    expect(fresh.claimToken).not.toBe(expired.claimToken);
    expect(
      f.repositories.deferCheckoutPolicyNotice(expired, "checkout_policy_notice_transient", new Date().toISOString()),
    ).toBe(false);
    expect(f.repositories.fenceCheckoutPolicyNotice(fresh)).toBe(true);
  });

  test("issuance whose computed deadline has already elapsed returns null without mutation or a trigger exception", () => {
    for (const kind of ["delivery", "reconciliation"] as const) {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      if (kind === "reconciliation") {
        const delivery = f.claim(notice.id);
        expect(f.repositories.fenceCheckoutPolicyNotice(delivery)).toBe(true);
        expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(delivery, "checkout_policy_notice_ambiguous")).toBe(
          true,
        );
      }
      const before = f.row(notice.id);
      const domain = f.domain();
      // leaseExpiry uses Date.now(), whereas now() and SQLite use their real
      // clocks. This deterministically reaches the new-deadline boundary in
      // the issuance UPDATE, without corrupting a retained lease or receipt.
      const expiredClock = Date.now() - 60_000;
      const clock = spyOn(Date, "now").mockReturnValue(expiredClock);
      try {
        let issued: CheckoutPolicyNoticeClaim | null | undefined;
        expect(() => {
          issued =
            kind === "delivery"
              ? f.repositories.claimCheckoutPolicyNotice(notice.id, 100)
              : f.repositories.claimCheckoutPolicyNoticeReconciliation(notice.id, 100);
        }).not.toThrow();
        expect(issued).toBeNull();
        expect(f.row(notice.id)).toEqual(before);
        expect(f.domain()).toEqual(domain);
      } finally {
        clock.mockRestore();
      }
      // A rejected issuance never consumed a token, budget, or fence. A normal
      // independent claim can still own this same eligible row afterward.
      const issued = kind === "delivery" ? f.claim(notice.id) : f.reconciliation(notice.id);
      expect(issued.claimKind).toBe(kind);
      expect(f.domain()).toEqual(domain);
    }
  });

  test("invalid candidate bounds and non-finite independent leases fail before mutation", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const before = f.row(notice.id);
    for (const bound of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => f.repositories.listPendingCheckoutPolicyNotices(bound)).toThrow();
      expect(() => f.repositories.listCheckoutPolicyNoticeReconciliationCandidates(bound)).toThrow();
      expect(() => f.repositories.claimCheckoutPolicyNotice(notice.id, bound)).toThrow();
      expect(() => f.repositories.claimCheckoutPolicyNoticeReconciliation(notice.id, bound)).toThrow();
    }
    expect(f.row(notice.id)).toEqual(before);
  });

  test("finite pre-POST retry budget ends STOPPED and cannot be reactivated by explicit Retry", () => {
    const f = fixture();
    const first = f.admit();
    f.block(first);
    const notice = f.notice();
    const limit = f.row(notice.id).retry_limit;
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(20);
    for (let index = 0; index < limit; index += 1) {
      const claim = f.claim(notice.id);
      expect(
        f.repositories.deferCheckoutPolicyNotice(claim, "checkout_policy_notice_transient", "2026-01-01T00:00:00.000Z"),
      ).toBe(true);
      expect(f.row(notice.id).state).toBe(index + 1 === limit ? "STOPPED" : "DEFERRED");
    }
    const stopped = f.row(notice.id);
    expect(stopped.post_fenced_at).toBeNull();
    f.block(f.admit({ retry: true }));
    expect(f.row(notice.id)).toEqual(stopped);
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
  });

  test("deferred retry time is honored, and invalid unbounded diagnostics are rejected without a write", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const claim = f.claim(notice.id);
    const before = f.row(notice.id);
    expect(() =>
      f.repositories.deferCheckoutPolicyNotice(
        claim,
        "raw secret-bearing transport error" as "checkout_policy_notice_transient",
        "bad-time",
      ),
    ).toThrow();
    expect(f.row(notice.id)).toEqual(before);
    expect(
      f.repositories.deferCheckoutPolicyNotice(claim, "checkout_policy_notice_transient", "2999-01-01T00:00:00.000Z"),
    ).toBe(true);
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    expect(f.repositories.listPendingCheckoutPolicyNotices()).toEqual([]);
  });

  for (const mutation of ["head", "base", "config", "policy", "description", "request", "stop", "successor"] as const) {
    test(`${mutation} authority change refuses claim and final synchronous fence without publishing a review`, () => {
      for (const alreadyClaimed of [false, true]) {
        const f = fixture();
        const job = f.admit();
        f.block(job);
        const notice = f.notice();
        const claim = alreadyClaimed ? f.claim(notice.id) : undefined;
        switch (mutation) {
          case "head":
            f.repositories.recordCiAndEnqueue(repositoryId, pr, "c".repeat(40), "PENDING", undefined, {
              baseSha,
              reviewConfigId,
              policyDigest,
            });
            break;
          case "base":
            f.database.sqlite.query("UPDATE review_jobs SET base_sha = ? WHERE id = ?").run("c".repeat(40), job.id);
            break;
          case "config":
            f.database.sqlite
              .query("UPDATE repositories SET review_config_id = ? WHERE id = ?")
              .run("e".repeat(64), repositoryId);
            break;
          case "policy":
            f.database.sqlite
              .query("UPDATE repositories SET policy_digest = ? WHERE id = ?")
              .run("e".repeat(64), repositoryId);
            break;
          case "description":
            f.database.sqlite
              .query("UPDATE review_jobs SET observed_description_digest = ?, projection_digest = ? WHERE id = ?")
              .run("e".repeat(64), "f".repeat(64), job.id);
            break;
          case "request":
            f.repositories.upsertReviewRequest({
              repositoryId,
              pullRequestNumber: pr,
              headSha,
              source: "poll",
              requestedAt: "2026-12-02T00:00:00.000Z",
              requestEpoch: "2026-12-02T00:00:00.000Z",
              requestAuthority: "assignment",
            });
            break;
          case "stop":
            f.repositories.appendAudit(repositoryId, "review.operator_stopped", job.id, {
              jobId: job.id,
              pullRequestNumber: pr,
              headSha,
              reason: "cancelled_by_dashboard",
            });
            break;
          case "successor":
            f.admit({ retry: true, title: "A newer live review owns this pull request" });
            break;
        }
        if (claim) expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(false);
        else expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
        expect(f.row(notice.id).post_fenced_at).toBeNull();
        expect(f.database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
        expect(f.database.sqlite.query("SELECT * FROM completed_review_snapshots").all()).toEqual([]);
        expect(
          f.database.sqlite.query("SELECT outcome_kind FROM review_runs WHERE id = ?").get(job.claimToken),
        ).toEqual({ outcome_kind: "blocked" });
      }
    });
  }

  test("a competing confirmed real review observation revokes notice authority, but an unverified COMMENT does not", () => {
    for (const verified of [false, true]) {
      const f = fixture();
      const job = f.admit();
      f.block(job);
      const notice = f.notice();
      const claim = f.claim(notice.id);
      f.repositories.recordCompletedReviewSnapshot({
        repositoryId,
        pullRequestNumber: pr,
        headSha,
        requestEpoch: job.requestEpoch,
        status: "RESOLVED",
        reviewState: "COMMENTED",
        verifiedCommentReview: verified,
        submittedAt: "2026-12-02T12:00:00.000Z",
        publisherUserId: publisher.publisherUserId,
        githubHost: publisher.publisherHost,
      });
      const before = f.domain();
      expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(!verified);
      expect(f.domain()).toEqual(before);
    }
  });

  test("real unresolved and confirmed normal native-review POSTs never become checkout notice authority", () => {
    for (const confirmed of [false, true]) {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      const claim = f.claim(notice.id);
      const successor = f.admit({ retry: true });
      if (!successor.observedDescriptionDigest || !successor.projectionDigest)
        throw new Error("native review fixture needs its real description snapshot");
      const identity: PublicationIntentV2Identity = {
        channel: "review",
        repositoryId,
        pullRequestNumber: pr,
        headSha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: successor.evidenceEpoch,
        requestEpoch: successor.requestEpoch,
        ciFingerprint: successor.ciFingerprint,
        reviewConfigId,
        policyDigest,
        observedDescriptionDigest: successor.observedDescriptionDigest,
        projectionDigest: successor.projectionDigest,
        descriptionSnapshotKey: makeDescriptionSnapshotKey({
          repositoryId,
          pullRequestNumber: pr,
          headSha,
          baseSha,
          observedDescriptionDigest: successor.observedDescriptionDigest,
        }),
      };
      const body = `Native normal review fixture.\n\n${publicationMarkerV2(identity)}`;
      const intent = f.repositories.materializePublicationIntentV2({
        ...identity,
        ...publisher,
        body,
        nativeAuthority: {
          jobId: successor.id,
          jobClaimToken: successor.claimToken,
          sourceSnapshotDigest: sha256Hex(
            canonicalizeJson({ headSha, baseSha, description: successor.projectionDigest }),
          ),
          acceptedSynthesisDigest: sha256Hex(canonicalizeJson({ verdict: identity.verdict, findings: [] })),
          bodyDigest: sha256Hex(body),
        },
      });
      const reservation = f.repositories.reservePublicationIntentV2(intent.intentId, intent.actionId, {
        jobId: successor.id,
        jobEpoch: successor.evidenceEpoch,
        jobClaimToken: successor.claimToken,
      });
      if (!reservation) throw new Error("normal native review fixture must obtain its own reservation");
      expect(
        f.repositories.fencePublicationV2({
          ...intent,
          actionKey: publicationActionKeyV2(identity),
          bodyDigest: sha256Hex(body),
          claimToken: reservation.claimToken,
          target: "formal_review",
          publisherUserId: publisher.publisherUserId,
          publisherHost: publisher.publisherHost,
        }),
      ).toBe(true);
      if (confirmed)
        expect(
          f.repositories.confirmPublicationPostV2({
            ...intent,
            publicationTarget: "formal_review",
            review: {
              reviewId: 80210,
              reviewHeadSha: headSha,
              reviewState: "APPROVED",
              submittedAt: "2026-12-02T12:00:00.000Z",
            },
          }),
        ).toBe(true);
      const before = f.domain();
      expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(false);
      expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
      expect(f.domain()).toEqual(before);
      expect(f.row(notice.id).post_fenced_at).toBeNull();
    }
  });

  test("a current durable closed or merged observation revokes an unfenced notice", () => {
    for (const terminal of [
      { status: "STALE", staleReason: "closed" },
      { status: "STALE", staleReason: "merged" },
      { status: "MERGED", reviewState: "CHANGES_REQUESTED", submittedAt: "2026-12-02T12:00:00.000Z" },
    ] as const) {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      const claim = f.claim(notice.id);
      f.repositories.recordCompletedReviewSnapshot({
        repositoryId,
        pullRequestNumber: pr,
        headSha,
        ...terminal,
        observedAt: new Date().toISOString(),
      });
      const before = f.domain();
      expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(false);
      expect(f.domain()).toEqual(before);
      expect(f.row(notice.id).post_fenced_at).toBeNull();
    }
  });

  test("request removal revokes automatic authority but manual notice does not invent enabled/listed requirements", () => {
    const automatic = fixture();
    automatic.block(automatic.admit());
    const automaticNotice = automatic.notice();
    const automaticClaim = automatic.claim(automaticNotice.id);
    automatic.database.sqlite.exec("UPDATE review_requests SET cleared_at = '2026-12-02T00:00:00.000Z'");
    expect(automatic.repositories.fenceCheckoutPolicyNotice(automaticClaim)).toBe(false);
    for (const authority of ["assignment", "manual"] as const) {
      const f = fixture(authority);
      f.block(f.admit());
      const notice = f.notice();
      f.database.sqlite.query("UPDATE repositories SET enabled = 0, listed = 0 WHERE id = ?").run(repositoryId);
      const claim = f.claim(notice.id);
      expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    }
  });

  describe("tampered sealed claims fail CAS even when they carry the correct independent token", () => {
    const mutations: ((claim: CheckoutPolicyNoticeClaim) => CheckoutPolicyNoticeClaim)[] = [
      (claim) => ({ ...claim, body: `${claim.body}\nchanged` }),
      (claim) => ({ ...claim, bodyDigest: "e".repeat(64) }),
      (claim) => ({ ...claim, conditionDigest: "e".repeat(64) }),
      (claim) => ({ ...claim, actionKey: "blocked.v1:changed" }),
      (claim) => ({ ...claim, marker: "<!-- changed -->" }),
      (claim) => ({ ...claim, identity: { ...claim.identity, headSha: "c".repeat(40) } }),
      (claim) => ({ ...claim, publisherUserId: "9999" }),
      (claim) => ({ ...claim, publisherHost: "github.example.com" }),
      (claim) => ({ ...claim, publisherLogin: "somebody-else" }),
      (claim) => ({ ...claim, originBlockReceiptId: "missing" }),
      (claim) => ({ ...claim, authorizingBlockReceiptId: "missing" }),
      (claim) => ({ ...claim, templateVersion: claim.templateVersion + 1 }),
      (claim) => ({ ...claim, authority: { ...claim.authority, jobId: "different-job" } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, runId: "different-run" } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, evidenceEpoch: "e".repeat(64) } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, requestEpoch: "2026-12-03T00:00:00.000Z" } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, observedDescriptionDigest: "e".repeat(64) } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, policyDigest: "e".repeat(64) } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, reviewConfigId: "e".repeat(64) } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, projectionDigest: "e".repeat(64) } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, ciFingerprint: "e".repeat(64) } }),
      (claim) => ({ ...claim, authority: { ...claim.authority, requestAuthority: "manual" } }),
    ];
    for (const [index, mutate] of mutations.entries()) {
      test(`sealed claim mutation ${index + 1}`, () => {
        const f = fixture();
        f.block(f.admit());
        const notice = f.notice();
        const real = f.claim(notice.id);
        const before = f.row(notice.id);
        const tampered = mutate(real);
        expect(f.repositories.fenceCheckoutPolicyNotice(tampered)).toBe(false);
        expect(f.repositories.confirmCheckoutPolicyNotice(tampered, publication(real), "remote_recovered")).toBe(false);
        expect(f.row(notice.id)).toEqual(before);
        expect(f.repositories.fenceCheckoutPolicyNotice(real)).toBe(true);
      });
    }
  });
});

describe("checkout-policy notice irreversible delivery and reconciliation", () => {
  test("local confirmation requires a real fence and preserves the blocked domain byte-for-byte", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const claim = f.claim(notice.id);
    const domain = f.domain();
    expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(claim), "local_post")).toBe(false);
    expect(f.row(notice.id).post_fenced_at).toBeNull();
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    const fencedAt = f.row(notice.id).post_fenced_at;
    expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(claim), "local_post")).toBe(true);
    expect(f.row(notice.id)).toMatchObject({
      state: "CONFIRMED",
      review_id: 90210,
      confirmation_provenance: "local_post",
      post_fenced_at: fencedAt,
    });
    expect(f.domain()).toEqual(domain);
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    expect(f.repositories.claimCheckoutPolicyNoticeReconciliation(notice.id)).toBeNull();
    expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(claim), "local_post")).toBe(false);
  });

  test("restored fresh genuine block can confirm exact remote proof without manufacturing a POST fence", () => {
    const original = fixture();
    original.block(original.admit());
    const originalNotice = original.notice();
    const originalClaim = original.claim(originalNotice.id);
    expect(original.repositories.fenceCheckoutPolicyNotice(originalClaim)).toBe(true);
    expect(
      original.repositories.confirmCheckoutPolicyNotice(originalClaim, publication(originalClaim), "local_post"),
    ).toBe(true);
    // The restored store has only its fresh, genuinely admitted block, not a
    // fabricated receipt copied from publication history in another database.
    const restored = fixture();
    restored.block(restored.admit());
    const restoredNotice = restored.notice();
    const claim = restored.claim(restoredNotice.id);
    const domain = restored.domain();
    expect(restoredNotice.actionKey).toBe(originalNotice.actionKey);
    expect(restoredNotice.body).toBe(originalNotice.body);
    expect(
      restored.repositories.confirmCheckoutPolicyNotice(claim, publication(originalClaim), "remote_recovered"),
    ).toBe(true);
    expect(restored.row(restoredNotice.id)).toMatchObject({
      state: "CONFIRMED",
      post_fenced_at: null,
      review_id: 90210,
      confirmation_provenance: "remote_recovered",
    });
    expect(restored.domain()).toEqual(domain);
    expect(restored.repositories.fenceCheckoutPolicyNotice(claim)).toBe(false);
  });

  for (const revocation of ["successor Retry", "operator stop"] as const) {
    test(`unfenced remote recovery rejects ${revocation} after claim without relying on notice token invalidation`, () => {
      const f = fixture();
      const job = f.admit();
      f.block(job);
      const notice = f.notice();
      const claim = f.claim(notice.id);
      if (revocation === "successor Retry") {
        const successor = f.admit({ retry: true });
        expect(successor.claimToken).not.toBe(job.claimToken);
        expect(f.repositories.hasLiveReviewClaim(successor.id, successor.claimToken)).toBe(true);
      } else {
        f.repositories.appendAudit(repositoryId, "review.operator_stopped", job.id, {
          jobId: job.id,
          pullRequestNumber: pr,
          headSha,
          reason: "cancelled_by_dashboard",
        });
      }
      // Neither genuine revocation directly stops/rebinds the notice. The old
      // token still matches, so only a final authority CAS can reject recovery.
      expect(f.row(notice.id)).toMatchObject({
        state: "RESERVED",
        claim_token: claim.claimToken,
        authorizing_block_receipt_id: claim.authorizingBlockReceiptId,
        post_fenced_at: null,
      });
      const domain = f.domain();
      expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(claim), "remote_recovered")).toBe(false);
      expect(f.row(notice.id).state).not.toBe("CONFIRMED");
      expect(f.row(notice.id).review_id).toBeNull();
      expect(f.row(notice.id).post_fenced_at).toBeNull();
      expect(f.domain()).toEqual(domain);
    });

    for (const claimKind of ["delivery", "reconciliation"] as const) {
      test(`already-fenced ${claimKind} remote recovery remains historical evidence after ${revocation}`, () => {
        const f = fixture();
        const job = f.admit();
        f.block(job);
        const notice = f.notice();
        const delivery = f.claim(notice.id);
        expect(f.repositories.fenceCheckoutPolicyNotice(delivery)).toBe(true);
        const fencedAt = f.row(notice.id).post_fenced_at;
        if (revocation === "successor Retry") {
          const successor = f.admit({ retry: true });
          expect(f.repositories.hasLiveReviewClaim(successor.id, successor.claimToken)).toBe(true);
        } else {
          f.repositories.appendAudit(repositoryId, "review.operator_stopped", job.id, {
            jobId: job.id,
            pullRequestNumber: pr,
            headSha,
            reason: "cancelled_by_dashboard",
          });
        }
        let recovery = delivery;
        if (claimKind === "reconciliation") {
          expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(delivery, "checkout_policy_notice_ambiguous")).toBe(
            true,
          );
          recovery = f.reconciliation(notice.id);
        }
        const domain = f.domain();
        expect(f.repositories.confirmCheckoutPolicyNotice(recovery, publication(notice), "remote_recovered")).toBe(
          true,
        );
        expect(f.row(notice.id)).toMatchObject({
          state: "CONFIRMED",
          confirmation_provenance: "remote_recovered",
          review_id: 90210,
          post_fenced_at: fencedAt,
        });
        expect(f.domain()).toEqual(domain);
      });
    }
  }

  test("confirmation rejects malformed or mismatched remote native review proof atomically", () => {
    const changes = [
      { reviewId: 0 },
      { reviewId: 1.5 },
      { reviewHeadSha: "c".repeat(40) },
      { reviewState: "APPROVED" },
      { submittedAt: "not-a-time" },
      { submittedAt: "2026-02-30T12:00:00.000Z" },
      { body: "not the sealed body" },
      { publication: "formal_review" },
    ];
    for (const change of changes) {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      const claim = f.claim(notice.id);
      const before = f.row(notice.id);
      expect(() =>
        f.repositories.confirmCheckoutPolicyNotice(
          claim,
          { ...publication(claim), ...change } as ReturnType<typeof publication>,
          "remote_recovered",
        ),
      ).toThrow();
      expect(f.row(notice.id)).toEqual(before);
    }
  });

  test("fenced uncertainty cannot defer, stop, rebind, or reserve a second POST", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const claim = f.claim(notice.id);
    const domain = f.domain();
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    expect(
      f.repositories.deferCheckoutPolicyNotice(claim, "checkout_policy_notice_transient", "2026-01-01T00:00:00.000Z"),
    ).toBe(false);
    expect(f.repositories.stopCheckoutPolicyNotice(claim, "checkout_policy_notice_stopped")).toBe(false);
    expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous")).toBe(true);
    expect(f.row(notice.id).state).toBe("AMBIGUOUS");
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    for (const state of ["PENDING", "DEFERRED", "RESERVED"])
      expect(() =>
        f.database.sqlite
          .query("UPDATE review_checkout_policy_notices_v1 SET state = ? WHERE id = ?")
          .run(state, notice.id),
      ).toThrow();
    expect(() =>
      f.database.sqlite
        .query("UPDATE review_checkout_policy_notices_v1 SET post_fenced_at = NULL WHERE id = ?")
        .run(notice.id),
    ).toThrow();
    expect(f.domain()).toEqual(domain);
  });

  test("post-fence fresh blocks never change original or authorizing provenance", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const claim = f.claim(notice.id);
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    const fenced = f.row(notice.id);
    f.block(f.admit({ retry: true, title: "Different current request after the fence" }));
    expect(f.row(notice.id)).toEqual(fenced);
    expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous")).toBe(true);
    const reconciliation = f.reconciliation(notice.id);
    expect(reconciliation.authorizingBlockReceiptId).toBe(notice.authorizingBlockReceiptId);
    expect(f.repositories.confirmCheckoutPolicyNotice(reconciliation, publication(notice), "remote_recovered")).toBe(
      true,
    );
  });

  test("reconciliation is exact-action-only even after PR head/request/config changes", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const claim = f.claim(notice.id);
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous")).toBe(true);
    f.database.sqlite
      .query("UPDATE repositories SET review_config_id = ? WHERE id = ?")
      .run("e".repeat(64), repositoryId);
    f.repositories.upsertReviewRequest({
      repositoryId,
      pullRequestNumber: pr,
      headSha: "c".repeat(40),
      source: "poll",
      requestedAt: "2026-12-02T00:00:00.000Z",
      requestEpoch: "2026-12-02T00:00:00.000Z",
      requestAuthority: "assignment",
    });
    const before = f.domain();
    const reconciliation = f.reconciliation(notice.id);
    expect(reconciliation.body).toBe(notice.body);
    expect(reconciliation.identity).toEqual(notice.identity);
    expect(f.repositories.confirmCheckoutPolicyNotice(reconciliation, publication(notice), "remote_recovered")).toBe(
      true,
    );
    expect(f.domain()).toEqual(before);
  });

  test("two independent reconciliation claims are required for absence; replay and blind resend stay closed", () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const delivery = f.claim(notice.id);
    expect(f.repositories.fenceCheckoutPolicyNotice(delivery)).toBe(true);
    expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(delivery, "checkout_policy_notice_ambiguous")).toBe(true);
    const domain = f.domain();
    expect(f.repositories.observeCheckoutPolicyNoticeAbsent(delivery)).toBe("conflict");
    expect(f.repositories.listCheckoutPolicyNoticeReconciliationCandidates().map((item) => item.id)).toEqual([
      notice.id,
    ]);
    const first = f.reconciliation(notice.id);
    expect(first.claimKind).toBe("reconciliation");
    expect(first.claimToken).not.toBe(delivery.claimToken);
    expect(f.repositories.claimCheckoutPolicyNoticeReconciliation(notice.id)).toBeNull();
    expect(f.repositories.observeCheckoutPolicyNoticeAbsent(first)).toBe("inconclusive");
    expect(f.row(notice.id).state).toBe("AMBIGUOUS");
    expect(f.repositories.observeCheckoutPolicyNoticeAbsent(first)).toBe("conflict");
    const second = f.reconciliation(notice.id);
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(f.repositories.observeCheckoutPolicyNoticeAbsent(first)).toBe("conflict");
    expect(f.repositories.observeCheckoutPolicyNoticeAbsent(second)).toBe("absent");
    expect(f.row(notice.id).state).toBe("ABSENT");
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    expect(f.repositories.claimCheckoutPolicyNoticeReconciliation(notice.id)).toBeNull();
    expect(f.repositories.fenceCheckoutPolicyNotice(delivery)).toBe(false);
    expect(f.domain()).toEqual(domain);
    const terminal = f.row(notice.id);
    f.block(f.admit({ retry: true }));
    expect(f.row(notice.id)).toEqual(terminal);
  });

  test("expired post-fence and reconciliation leases are recovered only into reconciliation, never delivery", async () => {
    const f = fixture();
    f.block(f.admit());
    const notice = f.notice();
    const delivery = f.claim(notice.id, 100);
    expect(f.repositories.fenceCheckoutPolicyNotice(delivery)).toBe(true);
    await Bun.sleep(150);
    expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
    const first = f.reconciliation(notice.id, 100);
    await Bun.sleep(150);
    expect(f.repositories.observeCheckoutPolicyNoticeAbsent(first)).toBe("conflict");
    const second = f.reconciliation(notice.id);
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(f.repositories.confirmCheckoutPolicyNotice(second, publication(notice), "remote_recovered")).toBe(true);
    expect(f.row(notice.id).post_fenced_at).not.toBeNull();
  });

  for (const terminal of ["CONFIRMED", "ABSENT", "STOPPED"] as const) {
    test(`${terminal} keeps the condition reserved forever, including a genuine explicit Retry`, () => {
      const f = fixture();
      f.block(f.admit());
      const notice = f.notice();
      const claim = f.claim(notice.id);
      if (terminal === "STOPPED") {
        expect(f.repositories.stopCheckoutPolicyNotice(claim, "checkout_policy_notice_stopped")).toBe(true);
      } else {
        expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
        if (terminal === "CONFIRMED") {
          expect(f.repositories.confirmCheckoutPolicyNotice(claim, publication(claim), "local_post")).toBe(true);
        } else {
          expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous")).toBe(
            true,
          );
          expect(f.repositories.observeCheckoutPolicyNoticeAbsent(f.reconciliation(notice.id))).toBe("inconclusive");
          expect(f.repositories.observeCheckoutPolicyNoticeAbsent(f.reconciliation(notice.id))).toBe("absent");
        }
      }
      const before = f.row(notice.id);
      f.block(f.admit({ retry: true, title: `Retry after ${terminal}` }));
      expect(f.row(notice.id)).toEqual(before);
      expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toHaveLength(1);
      expect(f.repositories.claimCheckoutPolicyNotice(notice.id)).toBeNull();
      expect(f.repositories.claimCheckoutPolicyNoticeReconciliation(notice.id)).toBeNull();
      expect(() =>
        f.database.sqlite
          .query("UPDATE review_checkout_policy_notices_v1 SET state = 'PENDING' WHERE id = ?")
          .run(notice.id),
      ).toThrow();
    });
  }
});
