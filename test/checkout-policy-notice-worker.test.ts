import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../src/runtime/gjc-controller-worktree.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  type CheckoutPolicyNotice,
  type CheckoutPolicyNoticeClaim,
  type ReviewCompletion,
} from "../src/storage/repository-types.js";
import * as worker from "../src/workers/checkout-policy-notice.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const databases: ParangDatabase[] = [];
afterEach(() => {
  mock.restore();
  for (const database of databases.splice(0)) database.close();
});

const repositoryId = "notice-worker-repo";
const pullRequestNumber = 17;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = sha256Hex("notice-worker-config");
const policyDigest = sha256Hex("notice-worker-policy");
const publisher = { publisherUserId: "1234", publisherHost: "github.com", publisherLogin: "parang-bot" };
const endpoint = `repos/acme/widget/pulls/${pullRequestNumber}/reviews`;
const retryTime = "2999-01-01T00:00:00.000Z";

type NoticeRow = {
  state: string;
  post_fenced_at: string | null;
  confirmation_provenance: string | null;
  review_id: number | null;
  retry_count: number;
  retry_limit: number;
  claim_token: string | null;
};

// Real receipt admission, copied narrowly from the storage integration fixture:
// execution claim -> materialized controller custody -> blocked completion -> notice.
function fixture() {
  const database = new ParangDatabase(":memory:");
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
  const requestEpoch = "2026-12-01T00:00:01.000Z";
  const description = createDescriptionObservationV1({
    title: "A genuine checkout-policy block",
    body: "Bounded real evidence",
  });
  repositories.upsertReviewRequest({
    repositoryId,
    pullRequestNumber,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const identity = {
    baseSha,
    reviewConfigId,
    policyDigest,
    requestEpoch,
    ciFingerprint: sha256Hex("worker-ci"),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    ...ciProof("SUCCESS", "SATISFIED"),
  };
  expect(
    repositories.recordCiAndEnqueue(
      repositoryId,
      pullRequestNumber,
      headSha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      identity.ciFingerprint,
      identity,
      "assignment",
    ),
  ).not.toBeNull();
  markLocalReady(repositories);
  const claimed = repositories.claimNextReviewJob();
  if (
    !claimed?.claimToken ||
    !claimed.evidenceEpoch ||
    !claimed.requestEpoch ||
    !claimed.ciFingerprint ||
    !claimed.policyDigest ||
    !claimed.observedDescriptionDigest ||
    !claimed.projectionDigest
  )
    throw new Error("fixture requires a real sealed execution claim and description authority");
  const job = {
    ...claimed,
    claimToken: claimed.claimToken,
    evidenceEpoch: claimed.evidenceEpoch,
    requestEpoch: claimed.requestEpoch,
    ciFingerprint: claimed.ciFingerprint,
    policyDigest: claimed.policyDigest,
    observedDescriptionDigest: claimed.observedDescriptionDigest,
    projectionDigest: claimed.projectionDigest,
  };
  const checkoutName = controllerWorktreeName({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber,
    attemptId: job.claimToken,
  });
  const workspaceRoot = "/tmp/parang-notice-worker";
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId,
    pullRequestNumber,
    headSha,
    baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
  };
  repositories.controllerWorktrees.reserve(custody);
  expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBe(true);
  expect(repositories.controllerWorktrees.markMaterialized(custody)).toBe(true);
  const completion: ReviewCompletion = {
    kind: "blocked",
    code: "checkout_policy_blocked",
    retry: "none",
    phase: "controller",
    detail: { phase: "controller", code: "checkout_policy_blocked" },
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    policyDigest: job.policyDigest,
    checkoutPolicyBlock: {
      schemaVersion: 1,
      checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
      blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
      paths: [".gjc/evidence"],
      omittedPathCount: 0,
    },
  };
  const receipt = repositories.blockReviewJob(job.id, job.claimToken, completion, publisher);
  expect(typeof receipt).toBe("string");
  const notices = repositories.listPendingCheckoutPolicyNotices();
  expect(notices).toHaveLength(1);
  const notice = notices[0]!;
  const controller = new AbortController();
  const calls: string[] = [];
  const row = () => {
    const value = database.sqlite
      .query<NoticeRow, [string]>("SELECT * FROM review_checkout_policy_notices_v1 WHERE id = ?")
      .get(notice.id);
    if (!value) throw new Error("notice row missing");
    return value;
  };
  const domain = () =>
    Object.fromEntries(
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
  const options = (gateway: GhGateway) => ({
    repositories,
    gateway,
    notice,
    githubHost: "github.com",
    signal: controller.signal,
  });
  const delivery = (
    gateway: GhGateway,
    verifyAuthority: (claim: CheckoutPolicyNoticeClaim) => Promise<void> = async () => {},
  ) => ({
    ...options(gateway),
    verifyAuthority,
    retryAt: () => retryTime,
  });
  const ambiguous = () => {
    const claim = repositories.claimCheckoutPolicyNotice(notice.id);
    if (!claim) throw new Error("expected independent notice claim");
    expect(repositories.fenceCheckoutPolicyNotice(claim)).toBe(true);
    expect(repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous")).toBe(true);
  };
  const successorRetry = () => {
    const retryRequestEpoch = "2026-12-01T00:00:02.000Z";
    const retryIdentity = { ...identity, requestEpoch: retryRequestEpoch, ciFingerprint: sha256Hex("worker-retry-ci") };
    repositories.upsertReviewRequest({
      repositoryId,
      pullRequestNumber,
      headSha,
      source: "poll",
      requestedAt: retryRequestEpoch,
      requestEpoch: retryRequestEpoch,
      requestAuthority: "assignment",
    });
    const disposition = repositories.operatorRetryDisposition(job.id);
    if (disposition.outcome !== "retryable") throw new Error(`successor Retry refused: ${disposition.outcome}`);
    expect(
      repositories.retryOperatorReview(job.id, disposition.stopToken, headSha, () =>
        repositories.recordCiAndEnqueue(
          repositoryId,
          pullRequestNumber,
          headSha,
          "PASSED",
          undefined,
          retryIdentity,
          false,
          true,
          0,
          retryIdentity.ciFingerprint,
          retryIdentity,
          "manual",
        ),
      ),
    ).toBe("requeued");
    markLocalReady(repositories);
    const successor = repositories.claimNextReviewJob();
    if (!successor?.claimToken) throw new Error("successor Retry must produce a genuine live execution claim");
    expect(successor.claimToken).not.toBe(job.claimToken);
    expect(successor.requestEpoch).toBe(retryRequestEpoch);
    expect(successor.requestAuthority).toBe("manual");
    expect(repositories.hasLiveReviewClaim(successor.id, successor.claimToken)).toBe(true);
    return successor;
  };
  return {
    database,
    repositories,
    job,
    receipt,
    notice,
    controller,
    calls,
    row,
    domain,
    options,
    delivery,
    ambiguous,
    successorRetry,
  };
}

type Fixture = ReturnType<typeof fixture>;
function review(notice: CheckoutPolicyNotice, overrides: Record<string, unknown> = {}) {
  return {
    id: 90210,
    body: notice.body,
    user: { id: 1234, login: "renamed-parang-bot" },
    state: "COMMENTED",
    commit_id: notice.identity.headSha,
    submitted_at: "2026-12-02T12:00:00.000Z",
    ...overrides,
  };
}

function native(
  f: Fixture,
  options: {
    pages?: string[];
    postError?: Error;
    readbackError?: Error;
    readback?: string;
    onDiscovery?: (index: number) => void;
    onPost?: () => void;
  } = {},
) {
  const posts: string[] = [];
  let discoveries = 0;
  const result = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  const api: GhGateway = {
    verifyUser: async () => {
      f.calls.push("identity");
      return { id: "1234", login: "parang-bot" };
    },
    getPullRequest: async () => {
      throw new Error("worker must not rediscover or rebind the sealed PR head");
    },
    getPullRequestChecks: async () => {
      throw new Error("notice is not a normal review");
    },
    run: async (args, stdin) => {
      if (args.includes("POST")) {
        f.calls.push("POST");
        posts.push(String(stdin));
        expect(args).toEqual(["api", endpoint, "--method", "POST", "--input", "-"]);
        expect(f.row().post_fenced_at).not.toBeNull();
        options.onPost?.();
        if (options.postError) throw options.postError;
        return result(JSON.stringify(review(f.notice)));
      }
      if (args[1] === endpoint) {
        f.calls.push("history");
        expect(args).toEqual(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]);
        const index = discoveries++;
        options.onDiscovery?.(index);
        const pages = options.pages ?? ["[[]]"];
        return result(pages[Math.min(index, pages.length - 1)]!);
      }
      f.calls.push("readback");
      expect(args).toEqual(["api", `${endpoint}/90210`, "--method", "GET"]);
      if (options.readbackError) throw options.readbackError;
      return result(options.readback ?? JSON.stringify(review(f.notice)));
    },
  };
  return { api, posts, discoveries: () => discoveries };
}

function recordMutations(f: Fixture) {
  const claim = f.repositories.claimCheckoutPolicyNotice.bind(f.repositories);
  const fence = f.repositories.fenceCheckoutPolicyNotice.bind(f.repositories);
  const confirm = f.repositories.confirmCheckoutPolicyNotice.bind(f.repositories);
  spyOn(f.repositories, "claimCheckoutPolicyNotice").mockImplementation((...args) => {
    f.calls.push("claim");
    return claim(...args);
  });
  spyOn(f.repositories, "fenceCheckoutPolicyNotice").mockImplementation((...args) => {
    f.calls.push("fence");
    return fence(...args);
  });
  spyOn(f.repositories, "confirmCheckoutPolicyNotice").mockImplementation((...args) => {
    f.calls.push("confirm");
    return confirm(...args);
  });
}

test("notice delivery scans authenticated complete native history before reservation, scans again, then fences exactly once", async () => {
  const f = fixture();
  const before = f.domain();
  recordMutations(f);
  const api = native(f);
  const result = await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async (claim) => {
      f.calls.push("authority");
      expect(claim.claimKind).toBe("delivery");
      expect(Object.isFrozen(claim)).toBe(true);
      expect(Object.isFrozen(claim.identity)).toBe(true);
      expect(Object.isFrozen(claim.authority)).toBe(true);
      expect(claim.publicationTarget).toBe("pr_comment");
      expect(claim.authorizingBlockReceiptId).toBe(f.receipt);
      expect(claim.authority).toEqual({
        jobId: f.job.id,
        runId: f.job.claimToken,
        evidenceEpoch: f.job.evidenceEpoch,
        requestEpoch: f.job.requestEpoch,
        ciFingerprint: f.job.ciFingerprint,
        reviewConfigId,
        policyDigest,
        observedDescriptionDigest: f.job.observedDescriptionDigest,
        projectionDigest: f.job.projectionDigest,
        requestAuthority: "assignment",
      });
      await Promise.resolve();
    }),
  );
  expect(result).toBeUndefined();
  expect(f.calls).toEqual([
    "identity",
    "history",
    "claim",
    "identity",
    "history",
    "authority",
    "fence",
    "POST",
    "readback",
    "confirm",
  ]);
  expect(api.posts).toEqual([JSON.stringify({ event: "COMMENT", body: f.notice.body, commit_id: headSha })]);
  expect(f.row()).toMatchObject({ state: "CONFIRMED", confirmation_provenance: "local_post", review_id: 90210 });
  expect(f.domain()).toEqual(before);
});

test("restored pre-notice exact remote COMMENT recovers only after fresh claim authority without fabricating a fence", async () => {
  const f = fixture();
  const before = f.domain();
  recordMutations(f);
  const api = native(f, { pages: [JSON.stringify([[], [review(f.notice)]])] });
  let verified = 0;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async (claim) => {
      verified += 1;
      expect(claim.authority.runId).toBe(f.job.claimToken);
      f.calls.push("authority");
    }),
  );
  expect(verified).toBe(1);
  expect(api.posts).toEqual([]);
  expect(f.calls.indexOf("history")).toBeLessThan(f.calls.indexOf("claim"));
  expect(f.calls.indexOf("authority")).toBeLessThan(f.calls.indexOf("confirm"));
  expect(f.calls).not.toContain("fence");
  expect(f.row()).toMatchObject({
    state: "CONFIRMED",
    confirmation_provenance: "remote_recovered",
    post_fenced_at: null,
  });
  expect(f.domain()).toEqual(before);
});

test("an exact notice appearing in the intentional second scan is recovered with fresh authority, no POST or fence", async () => {
  const f = fixture();
  recordMutations(f);
  const api = native(f, { pages: ["[[]]", JSON.stringify([[review(f.notice)]])] });
  let verified = 0;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      verified += 1;
    }),
  );
  expect(api.discoveries()).toBe(2);
  expect(verified).toBe(1);
  expect(api.posts).toEqual([]);
  expect(f.calls).not.toContain("fence");
  expect(f.row()).toMatchObject({
    state: "CONFIRMED",
    post_fenced_at: null,
    confirmation_provenance: "remote_recovered",
  });
});

for (const recoveryScan of ["prescan", "transport rescan"] as const) {
  test(`unfenced ${recoveryScan} recovery rejects a genuine successor Retry admitted during fresh remote verification`, async () => {
    const f = fixture();
    const confirm = f.repositories.confirmCheckoutPolicyNotice.bind(f.repositories);
    recordMutations(f);
    const exactPages = JSON.stringify([[review(f.notice)]]);
    const api = native(f, { pages: recoveryScan === "prescan" ? [exactPages] : ["[[]]", exactPages] });
    const confirmations: boolean[] = [];
    spyOn(f.repositories, "confirmCheckoutPolicyNotice").mockImplementation((...args) => {
      expect(f.row()).toMatchObject({ state: "RESERVED", claim_token: args[0].claimToken, post_fenced_at: null });
      const accepted = confirm(...args);
      confirmations.push(accepted);
      return accepted;
    });
    let verified = 0;
    let successorAdmitted = false;
    let domainAfterSuccessor = f.domain();
    await worker.deliverCheckoutPolicyNotice(
      f.delivery(api.api, async (claim) => {
        verified += 1;
        expect(claim.authority.runId).toBe(f.job.claimToken);
        expect(f.row()).toMatchObject({ state: "RESERVED", claim_token: claim.claimToken, post_fenced_at: null });
        f.successorRetry();
        successorAdmitted = true;
        await Promise.resolve();
        // The hook returns successfully, like a remote check whose local authority
        // changed during its await. Confirmation itself owes the final local CAS.
        expect(f.row()).toMatchObject({ state: "RESERVED", claim_token: claim.claimToken, post_fenced_at: null });
        domainAfterSuccessor = f.domain();
      }),
    );
    expect(verified).toBe(1);
    expect(successorAdmitted).toBe(true);
    expect(confirmations).toEqual([false]);
    expect(f.row().state).not.toBe("CONFIRMED");
    expect(f.row().review_id).toBeNull();
    expect(f.row().post_fenced_at).toBeNull();
    expect(f.calls).not.toContain("fence");
    expect(api.posts).toEqual([]);
    expect(api.discoveries()).toBe(recoveryScan === "prescan" ? 1 : 2);
    expect(f.domain()).toEqual(domainAfterSuccessor);
  });
}

test("already-fenced worker recovery confirms historical exact notice after the same genuine successor Retry", async () => {
  const f = fixture();
  f.ambiguous();
  const fencedAt = f.row().post_fenced_at;
  f.successorRetry();
  const domain = f.domain();
  recordMutations(f);
  const api = native(f, { pages: [JSON.stringify([[review(f.notice)]])] });
  await worker.reconcileCheckoutPolicyNotice(f.options(api.api));
  expect(f.row()).toMatchObject({
    state: "CONFIRMED",
    confirmation_provenance: "remote_recovered",
    review_id: 90210,
    post_fenced_at: fencedAt,
  });
  expect(f.calls).not.toContain("fence");
  expect(api.posts).toEqual([]);
  expect(f.domain()).toEqual(domain);
});

test("ambiguous prescan can only consume a bounded deferral, never fresh authority, fence or POST", async () => {
  for (const conflict of ["body", "template", "duplicate", "unknown", "pages"] as const) {
    const f = fixture();
    const before = f.domain();
    const exact = review(f.notice);
    const pages = {
      body: JSON.stringify([
        [review(f.notice, { body: f.notice.body.replace("Unsupported entries:", "Changed entries:") })],
      ]),
      template: JSON.stringify([[review(f.notice, { body: `Old notice template\n${f.notice.marker}` })]]),
      duplicate: JSON.stringify([[exact], [review(f.notice, { id: 90211 })]]),
      unknown: JSON.stringify([[review(f.notice, { user: null })]]),
      pages: JSON.stringify([[exact], null]),
    }[conflict];
    recordMutations(f);
    const api = native(f, { pages: [pages] });
    let verified = 0;
    const result = await worker.deliverCheckoutPolicyNotice(
      f.delivery(api.api, async () => {
        verified += 1;
      }),
    );
    expect(result).toBeUndefined();
    expect(api.posts).toEqual([]);
    expect(verified).toBe(0);
    expect(f.calls).not.toContain("fence");
    expect(f.calls.indexOf("history")).toBeLessThan(f.calls.indexOf("claim"));
    expect(f.row()).toMatchObject({ state: "DEFERRED", retry_count: 1, post_fenced_at: null });
    expect(f.domain()).toEqual(before);
  }
});

test("inconclusive second scan also defers without fresh authority or publication", async () => {
  const f = fixture();
  const api = native(f, { pages: ["[[]]", JSON.stringify([[review(f.notice, { user: null })]])] });
  let verified = 0;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      verified += 1;
    }),
  );
  expect(verified).toBe(0);
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "DEFERRED", retry_count: 1, post_fenced_at: null });
});

test("fixed authority-revocation error stops pre-fence delivery including recovered remote notices", async () => {
  for (const recovered of [false, true]) {
    const f = fixture();
    const api = native(f, recovered ? { pages: [JSON.stringify([[review(f.notice)]])] } : {});
    await worker.deliverCheckoutPolicyNotice(
      f.delivery(api.api, async () => {
        throw new worker.CheckoutPolicyNoticeAuthorityRevokedError();
      }),
    );
    expect(api.posts).toEqual([]);
    expect(f.row()).toMatchObject({ state: "STOPPED", post_fenced_at: null });
  }
});

test("transient authority failure is bounded-deferred with sanitized code and retryAt, not permanent revocation", async () => {
  const f = fixture();
  const api = native(f);
  let retries = 0;
  await worker.deliverCheckoutPolicyNotice({
    ...f.delivery(api.api, async () => {
      throw new Error("private host/token diagnostic must not be persisted");
    }),
    retryAt: () => {
      retries += 1;
      return retryTime;
    },
  });
  expect(retries).toBe(1);
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "DEFERRED", retry_count: 1, post_fenced_at: null });
  expect(JSON.stringify(f.row())).not.toContain("private host/token");
  expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).toBeNull();
});

test("repeated transient pre-fence failures exhaust the real finite budget without guessing a returned state", async () => {
  const f = fixture();
  const api = native(f);
  const limit = f.row().retry_limit;
  for (let index = 0; index < limit; index += 1) {
    expect(
      await worker.deliverCheckoutPolicyNotice({
        ...f.delivery(api.api, async () => {
          throw new Error("temporary verifier failure");
        }),
        retryAt: () => "2026-01-01T00:00:00.000Z",
      }),
    ).toBeUndefined();
  }
  expect(f.row()).toMatchObject({ state: "STOPPED", retry_count: limit, post_fenced_at: null });
  expect(api.posts).toEqual([]);
});

test("pause at the final notice fence parks without exhausting the last retry", async () => {
  const f = fixture();
  const api = native(f);
  for (let index = 0; index < f.row().retry_limit - 1; index++) {
    await worker.deliverCheckoutPolicyNotice({
      ...f.delivery(api.api, async () => {
        throw new Error("transient");
      }),
      retryAt: () => "2026-01-01T00:00:00.000Z",
    });
  }
  const count = f.row().retry_count;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      expect(f.repositories.setRepositoryManaged(repositoryId, false, 0).kind).toBe("updated");
      expect(f.repositories.setRepositoryManaged(repositoryId, true, 1).kind).toBe("updated");
    }),
  );
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "PENDING", retry_count: count, claim_token: null, post_fenced_at: null });
  expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).not.toBeNull();
  expect(f.row().retry_count).toBe(count);
});

test("pause leaves fenced checkout notices available for reconciliation", () => {
  const f = fixture();
  const claim = f.repositories.claimCheckoutPolicyNotice(f.notice.id);
  if (!claim) throw new Error("expected claim");
  expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBeTrue();
  expect(f.repositories.setRepositoryManaged(repositoryId, false, 0).kind).toBe("updated");
  expect(f.row()).toMatchObject({ state: "POST_FENCED", claim_token: claim.claimToken });
  expect(f.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_transient")).toBeTrue();
  expect(f.repositories.claimCheckoutPolicyNoticeReconciliation(f.notice.id)).not.toBeNull();
});

test("pause parks an expired reserved notice before resume without charging reclaim", async () => {
  const f = fixture();
  const claim = f.repositories.claimCheckoutPolicyNotice(f.notice.id, 20);
  if (!claim) throw new Error("expected claim");
  await Bun.sleep(30);
  expect(f.repositories.setRepositoryManaged(repositoryId, false, 0).kind).toBe("updated");
  expect(f.repositories.setRepositoryManaged(repositoryId, true, 1).kind).toBe("updated");
  expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).not.toBeNull();
  expect(f.row().retry_count).toBe(0);
});

test("already-aborted shutdown performs no lookup, native discovery or claim and leaves legitimate work pending", async () => {
  const f = fixture();
  const before = f.row();
  const get = spyOn(f.repositories, "getRepository");
  const claim = spyOn(f.repositories, "claimCheckoutPolicyNotice");
  const api = native(f);
  f.controller.abort();
  await worker.deliverCheckoutPolicyNotice(f.delivery(api.api));
  expect(get).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
  expect(f.row()).toEqual(before);
});

test("shutdown during fresh verification prevents POST and bounded-defers rather than stopping legitimate work", async () => {
  const f = fixture();
  const api = native(f);
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      f.controller.abort();
    }),
  );
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "DEFERRED", retry_count: 1, post_fenced_at: null });
});

test("shutdown after claim but during second discovery prevents even invoking the fresh verifier", async () => {
  const f = fixture();
  const api = native(f, {
    onDiscovery: (index) => {
      if (index === 1) f.controller.abort();
    },
  });
  let verified = 0;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      verified += 1;
    }),
  );
  expect(verified).toBe(0);
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "DEFERRED", post_fenced_at: null });
});

test("configured, stored and sealed host disagreement never publishes or confirms", async () => {
  for (const changed of ["configured", "stored", "sealed"] as const) {
    const f = fixture();
    const api = native(f);
    const options = f.delivery(api.api);
    if (changed === "stored")
      f.database.sqlite
        .query("UPDATE repositories SET github_host = ? WHERE id = ?")
        .run("other.example", repositoryId);
    const modified =
      changed === "configured"
        ? { ...options, githubHost: "other.example" }
        : changed === "sealed"
          ? { ...options, notice: { ...f.notice, publisherHost: "other.example" } }
          : options;
    await worker.deliverCheckoutPolicyNotice(modified);
    expect(api.posts).toEqual([]);
    expect(f.row().post_fenced_at).toBeNull();
    expect(f.row().state).not.toBe("CONFIRMED");
  }
});

test("unsealed body or missing publisher identity cannot reserve or POST a local notice", async () => {
  for (const noticePatch of [{ body: "" }, { publisherUserId: "" }]) {
    const f = fixture();
    const before = f.row();
    const api = native(f);
    const claim = spyOn(f.repositories, "claimCheckoutPolicyNotice");
    await worker.deliverCheckoutPolicyNotice({ ...f.delivery(api.api), notice: { ...f.notice, ...noticePatch } });
    expect(claim).not.toHaveBeenCalled();
    expect(api.posts).toEqual([]);
    expect(f.row()).toEqual(before);
  }
});

test("stored host drift during fresh verifier prevents new POST and unfenced remote confirmation", async () => {
  for (const recovered of [false, true]) {
    const f = fixture();
    const api = native(f, recovered ? { pages: [JSON.stringify([[review(f.notice)]])] } : {});
    const confirm = spyOn(f.repositories, "confirmCheckoutPolicyNotice");
    await worker.deliverCheckoutPolicyNotice(
      f.delivery(api.api, async () => {
        f.database.sqlite
          .query("UPDATE repositories SET github_host = ? WHERE id = ?")
          .run("other.example", repositoryId);
      }),
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(api.posts).toEqual([]);
    expect(f.row().post_fenced_at).toBeNull();
  }
});

test("delivery claim CAS loss after prescan cannot verify, fence or POST", async () => {
  const f = fixture();
  const api = native(f);
  const claim = spyOn(f.repositories, "claimCheckoutPolicyNotice").mockReturnValue(null);
  let verified = 0;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      verified += 1;
    }),
  );
  expect(claim).toHaveBeenCalledTimes(1);
  expect(api.discoveries()).toBe(1);
  expect(verified).toBe(0);
  expect(api.posts).toEqual([]);
  expect(f.row().state).toBe("PENDING");
});

test("real final notice CAS loss on changed policy prevents POST without touching the normal domain", async () => {
  const f = fixture();
  const api = native(f);
  let before = f.domain();
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      f.database.sqlite
        .query("UPDATE repositories SET policy_digest = ? WHERE id = ?")
        .run("f".repeat(64), repositoryId);
      before = f.domain();
    }),
  );
  expect(api.posts).toEqual([]);
  expect(f.row().post_fenced_at).toBeNull();
  expect(f.domain()).toEqual(before);
});

test("lost POST response, failed readback and shutdown after fence retain ambiguity and never return to delivery retry", async () => {
  for (const failure of ["post", "readback", "abort"] as const) {
    const f = fixture();
    const before = f.domain();
    const api = native(f, {
      ...(failure === "post" || failure === "abort" ? { postError: new Error("response lost") } : {}),
      ...(failure === "readback" ? { readbackError: new Error("readback unavailable") } : {}),
      ...(failure === "abort" ? { onPost: () => f.controller.abort() } : {}),
    });
    const defer = spyOn(f.repositories, "deferCheckoutPolicyNotice");
    await worker.deliverCheckoutPolicyNotice(f.delivery(api.api));
    expect(api.posts).toHaveLength(1);
    expect(f.row()).toMatchObject({ state: "AMBIGUOUS", retry_count: 0 });
    expect(f.row().post_fenced_at).not.toBeNull();
    expect(defer).not.toHaveBeenCalled();
    expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).toBeNull();
    await worker.deliverCheckoutPolicyNotice(f.delivery(api.api));
    expect(api.posts).toHaveLength(1);
    expect(f.domain()).toEqual(before);
  }
});

test("confirmation persistence failure after POST retains POST_FENCED or ambiguity without delivery retry", async () => {
  for (const failure of ["false", "throw"] as const) {
    const f = fixture();
    const api = native(f);
    spyOn(f.repositories, "confirmCheckoutPolicyNotice").mockImplementation(() => {
      if (failure === "throw") throw new Error("store unavailable after exact readback");
      return false;
    });
    const defer = spyOn(f.repositories, "deferCheckoutPolicyNotice");
    await worker.deliverCheckoutPolicyNotice(f.delivery(api.api));
    expect(api.posts).toHaveLength(1);
    expect(["POST_FENCED", "AMBIGUOUS"]).toContain(f.row().state);
    expect(f.row().post_fenced_at).not.toBeNull();
    expect(defer).not.toHaveBeenCalled();
    expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).toBeNull();
  }
});

test("failed ambiguity persistence retains the irreversible POST fence", async () => {
  const f = fixture();
  const api = native(f, { postError: new Error("response lost") });
  spyOn(f.repositories, "markCheckoutPolicyNoticeAmbiguous").mockImplementation(() => {
    throw new Error("store unavailable");
  });
  const defer = spyOn(f.repositories, "deferCheckoutPolicyNotice");
  await worker.deliverCheckoutPolicyNotice(f.delivery(api.api));
  expect(f.row().state).toBe("POST_FENCED");
  expect(f.row().post_fenced_at).not.toBeNull();
  expect(defer).not.toHaveBeenCalled();
  expect(api.posts).toHaveLength(1);
});

test("reconciliation uses its independent claim and confirms only the old exact action after PR head and config drift", async () => {
  const f = fixture();
  f.ambiguous();
  f.database.sqlite
    .query("UPDATE repositories SET review_config_id = ? WHERE id = ?")
    .run("e".repeat(64), repositoryId);
  f.repositories.upsertReviewRequest({
    repositoryId,
    pullRequestNumber,
    headSha: "c".repeat(40),
    source: "poll",
    requestedAt: "2026-12-02T00:00:00.000Z",
    requestEpoch: "2026-12-02T00:00:00.000Z",
    requestAuthority: "assignment",
  });
  const before = f.domain();
  const claim = spyOn(f.repositories, "claimCheckoutPolicyNoticeReconciliation");
  const deliveryClaim = spyOn(f.repositories, "claimCheckoutPolicyNotice");
  const fence = spyOn(f.repositories, "fenceCheckoutPolicyNotice");
  const api = native(f, { pages: [JSON.stringify([[review(f.notice)]])] });
  expect(await worker.reconcileCheckoutPolicyNotice(f.options(api.api))).toBeUndefined();
  expect(claim).toHaveBeenCalledTimes(1);
  expect(deliveryClaim).not.toHaveBeenCalled();
  expect(fence).not.toHaveBeenCalled();
  expect(api.posts).toEqual([]);
  expect(api.discoveries()).toBe(1);
  expect(f.row()).toMatchObject({ state: "CONFIRMED", confirmation_provenance: "remote_recovered", review_id: 90210 });
  expect(f.domain()).toEqual(before);
});

test("complete native absence requires two independent reconciliation invocations and never spins or POSTs", async () => {
  const f = fixture();
  f.ambiguous();
  const before = f.domain();
  const tokens: string[] = [];
  const claim = f.repositories.claimCheckoutPolicyNoticeReconciliation.bind(f.repositories);
  spyOn(f.repositories, "claimCheckoutPolicyNoticeReconciliation").mockImplementation((...args) => {
    const value = claim(...args);
    if (value) tokens.push(value.claimToken);
    return value;
  });
  const api = native(f);
  expect(await worker.reconcileCheckoutPolicyNotice(f.options(api.api))).toBeUndefined();
  expect(f.row().state).toBe("AMBIGUOUS");
  expect(api.discoveries()).toBe(1);
  expect(tokens).toHaveLength(1);
  expect(await worker.reconcileCheckoutPolicyNotice(f.options(api.api))).toBeUndefined();
  expect(f.row().state).toBe("ABSENT");
  expect(api.discoveries()).toBe(2);
  expect(tokens).toHaveLength(2);
  expect(tokens[0]).not.toBe(tokens[1]);
  expect(api.posts).toEqual([]);
  expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).toBeNull();
  expect(f.domain()).toEqual(before);
});

test("inconclusive reconciliation is ambiguity, not absence or a retryable delivery", async () => {
  for (const conflict of ["body", "duplicate", "actor", "pages"] as const) {
    const f = fixture();
    f.ambiguous();
    const exact = review(f.notice);
    const pages = {
      body: JSON.stringify([[review(f.notice, { body: `Old template\n${f.notice.marker}` })]]),
      duplicate: JSON.stringify([[exact, review(f.notice, { id: 90211 })]]),
      actor: JSON.stringify([[review(f.notice, { user: null })]]),
      pages: "[]",
    }[conflict];
    const api = native(f, { pages: [pages] });
    const absence = spyOn(f.repositories, "observeCheckoutPolicyNoticeAbsent");
    const confirm = spyOn(f.repositories, "confirmCheckoutPolicyNotice");
    await worker.reconcileCheckoutPolicyNotice(f.options(api.api));
    expect(f.row().state).toBe("AMBIGUOUS");
    expect(absence).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(api.discoveries()).toBe(1);
    expect(api.posts).toEqual([]);
    expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).toBeNull();
  }
});

test("reconciliation claim CAS loss performs no native lookup or mutation", async () => {
  const f = fixture();
  f.ambiguous();
  const before = f.row();
  const api = native(f);
  spyOn(f.repositories, "claimCheckoutPolicyNoticeReconciliation").mockReturnValue(null);
  await worker.reconcileCheckoutPolicyNotice(f.options(api.api));
  expect(f.calls).toEqual([]);
  expect(f.row()).toEqual(before);
});

test("unverified publisher identity bounds the prescan failure and cannot authorize fresh verification or POST", async () => {
  const f = fixture();
  const api = native(f);
  api.api.verifyUser = async () => {
    f.calls.push("identity");
    return { id: "5678", login: "parang-bot" };
  };
  let verified = 0;
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      verified += 1;
    }),
  );
  expect(verified).toBe(0);
  expect(api.discoveries()).toBe(0);
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "DEFERRED", retry_count: 1, post_fenced_at: null });
});

test("transient recovered-notice verifier failure does not confirm remote evidence or fabricate a POST fence", async () => {
  const f = fixture();
  const api = native(f, { pages: [JSON.stringify([[review(f.notice)]])] });
  const confirm = spyOn(f.repositories, "confirmCheckoutPolicyNotice");
  await worker.deliverCheckoutPolicyNotice(
    f.delivery(api.api, async () => {
      throw new Error("temporary authority lookup failure");
    }),
  );
  expect(confirm).not.toHaveBeenCalled();
  expect(api.posts).toEqual([]);
  expect(f.row()).toMatchObject({ state: "DEFERRED", retry_count: 1, post_fenced_at: null });
});

test("reconciliation confirmation-store failure retains unresolved reconciliation instead of authorizing delivery", async () => {
  const f = fixture();
  f.ambiguous();
  const api = native(f, { pages: [JSON.stringify([[review(f.notice)]])] });
  spyOn(f.repositories, "confirmCheckoutPolicyNotice").mockImplementation(() => {
    throw new Error("confirmation store unavailable");
  });
  const defer = spyOn(f.repositories, "deferCheckoutPolicyNotice");
  await worker.reconcileCheckoutPolicyNotice(f.options(api.api));
  expect(["RECONCILING", "AMBIGUOUS"]).toContain(f.row().state);
  expect(f.row().post_fenced_at).not.toBeNull();
  expect(f.repositories.claimCheckoutPolicyNotice(f.notice.id)).toBeNull();
  expect(defer).not.toHaveBeenCalled();
  expect(api.posts).toEqual([]);
});

test("reconciliation host mismatch cannot confirm a matching comment from the wrong configured host", async () => {
  const f = fixture();
  f.ambiguous();
  const api = native(f, { pages: [JSON.stringify([[review(f.notice)]])] });
  const confirm = spyOn(f.repositories, "confirmCheckoutPolicyNotice");
  await worker.reconcileCheckoutPolicyNotice({ ...f.options(api.api), githubHost: "other.example" });
  expect(confirm).not.toHaveBeenCalled();
  expect(f.row().state).not.toBe("CONFIRMED");
  expect(api.posts).toEqual([]);
});

test("already-aborted reconciliation leaves unresolved work eligible and performs no lookup or claim", async () => {
  const f = fixture();
  f.ambiguous();
  const before = f.row();
  const claim = spyOn(f.repositories, "claimCheckoutPolicyNoticeReconciliation");
  const api = native(f);
  f.controller.abort();
  await worker.reconcileCheckoutPolicyNotice(f.options(api.api));
  expect(claim).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
  expect(f.row()).toEqual(before);
});
