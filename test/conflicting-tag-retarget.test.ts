// A read that ends without saying anything about the conflict keeps a current CONFLICTING tag only
// against the base it saw (#231). These run the daemon and the production runtime over the real
// GitHub gateway; only the `gh` command runner is a fixture. Each case starts from a request card,
// which has no review job to pin the base, holding a conflict found against B1.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { createProductionPassedReviewDispatcher } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { MAX_PR_BODY_BYTES } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const B1 = "b".repeat(40);
const B2 = "c".repeat(40);
const START = "2026-12-06T05:46:30.000Z";
const passAt = (n: number) => Date.parse(START) + n * 120_000;
afterEach(() => setSystemTime());

interface Remote {
  head: string;
  base: string;
  /** What the listing still reports as the base, while it lags `base`. */
  listedBase?: string;
  mergeable: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  body?: string;
}
type Answer = "fail" | undefined;
const conflicting = (digit: string): Remote => ({ head: digit.repeat(40), base: B1, mergeable: "CONFLICTING" });

/**
 * `coherentRead` says who makes the two reads of the pull request around its checks: the
 * gateway's coherent read, or the runtime itself for a gateway that does not offer one.
 */
async function world(
  pulls: Record<number, Remote>,
  coherentRead: "gateway" | "runtime",
  options: { readonly displayPass?: boolean } = {},
) {
  setSystemTime(new Date(START));
  const settings = {
    id: "repo-1",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    listed: true,
    autoSelfReview: false,
    githubHost: "github.com",
    policyDigest: gjcReviewPolicyDigest(),
    requirePassedCi: true,
  };
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const reviewConfigId = policyReviewConfigId(settings, "github.com");
  repositories.upsertRepository({ ...settings, reviewConfigId });
  // Once the display pass starts, every read fails, so the row after a pass is what its CI reads decided.
  const state = { frozen: false, freezeAtDisplayPass: false };
  const hooks: {
    prView?: (number: number, pull: Remote) => Answer | Promise<Answer>;
    checks?: (number: number, pull: Remote) => Answer;
  } = {};
  const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const bad = { exitCode: 1, stdout: "", stderr: "gh: HTTP 502: Bad Gateway (fixture)" };
  const runner: CommandRunner = async ({ command, args }) => {
    if (command !== "gh") throw new Error(`unexpected command ${command}`);
    const path = args[1] ?? "";
    if (args[0] === "api" && path === "user") return ok({ id: 101, login: "reviewer" });
    if (args[0] === "api" && path.startsWith("repos/acme/widget/pulls?state=open"))
      return ok(
        Object.entries(pulls).map(([number, pull]) => ({
          number: Number(number),
          user: { login: "contributor" },
          head: { sha: pull.head },
          base: { sha: pull.listedBase ?? pull.base },
          requested_reviewers: [{ login: "reviewer" }],
          draft: false,
          updated_at: "2026-12-01T00:00:00Z",
        })),
      );
    if (args[0] === "pr" && path === "view") {
      const number = Number(args[2]);
      const pull = pulls[number]!;
      if ((state.frozen ? "fail" : await hooks.prView?.(number, pull)) === "fail") return bad;
      return ok({
        number,
        author: { login: "contributor" },
        reviewRequests: [{ __typename: "User", login: "reviewer" }],
        headRefOid: pull.head,
        baseRefOid: pull.base,
        baseRefName: "main",
        title: `PR ${number}`,
        body: pull.body ?? "Body",
        state: "OPEN",
        isDraft: false,
        mergeable: pull.mergeable,
      });
    }
    if (args[0] === "pr" && path === "list") return ok([]);
    if (args[0] === "api" && path === "graphql") {
      const number = Number(args.find((arg) => arg.startsWith("number="))?.slice("number=".length));
      const pull = pulls[number];
      if (pull === undefined) return { exitCode: 1, stdout: "", stderr: "unexpected graphql" };
      if ((state.frozen ? "fail" : hooks.checks?.(number, pull)) === "fail") return bad;
      return ok({
        data: {
          repository: {
            pullRequest: {
              headRefOid: pull.head,
              baseRefOid: pull.base,
              commits: {
                // No check at all on the head.
                nodes: [
                  {
                    commit: {
                      id: `commit-${number}`,
                      oid: pull.head,
                      checkSuites: { nodes: [] },
                      statusCheckRollup: null,
                    },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (args[0] === "api" && /^repos\/acme\/widget\/pulls\/\d+\/reviews/.test(path)) return ok([[]]);
    if (args[0] === "api" && /^repos\/acme\/widget\/issues\/\d+\/timeline/.test(path))
      return ok([
        [
          {
            event: "review_requested",
            actor: { login: "maintainer" },
            requested_reviewer: { login: "reviewer" },
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
      ]);
    if (args[0] === "api" && /^repos\/acme\/widget\/issues\/\d+\/comments$/.test(path) && args[3] === "POST")
      return ok({ id: 3_000_000_001 });
    if (args[0] === "api" && /^repos\/acme\/widget\/issues\/comments\/\d+$/.test(path) && args[3] === "PATCH")
      return ok({});
    if (args[0] === "api" && /^repos\/acme\/widget\/issues\/\d+\/comments\?/.test(path)) return ok([[]]);
    return { exitCode: 1, stdout: "", stderr: `unexpected gh command: ${args.join(" ").slice(0, 120)}` };
  };
  const gateway = createGhGateway({ kind: "github_user", token: "token" }, runner);
  const { getCoherentPullRequestObservation: _coherent, ...ownReads } = gateway;
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    runner,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway: coherentRead === "gateway" ? gateway : ownReads },
  });
  const { refreshWaitingMergeability, ...rest } = runtime;
  const lifecycle = startDaemonLifecycle(
    repositories,
    {
      ...rest,
      ...(options.displayPass === false || refreshWaitingMergeability === undefined
        ? {}
        : {
            refreshWaitingMergeability: (...args: Parameters<typeof refreshWaitingMergeability>) => {
              if (state.freezeAtDisplayPass) state.frozen = true;
              return refreshWaitingMergeability(...args);
            },
          }),
      reconciliationIntervalMs: 120_000,
      diagnose: () => {},
    },
    createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
  );
  await lifecycle.startupReady;
  return {
    state,
    hooks,
    /** `mergeability/base` of the display row, the base cut to two characters. */
    row: (number: number) => {
      const row = database.sqlite
        .query<{ mergeability: string | null; base_sha: string | null }, [number]>(
          "SELECT mergeability, base_sha FROM pull_request_mergeability_display_v1 WHERE pull_request_number = ?",
        )
        .get(number);
      return row ? `${row.mergeability ?? "null"}/${(row.base_sha ?? "null").slice(0, 2)}` : "none";
    },
    queueManualReview: (number: number) =>
      repositories.recordCiAndEnqueue(
        settings.id,
        number,
        pulls[number]!.head,
        "PENDING",
        undefined,
        {
          baseSha: B1,
          reviewConfigId,
          policyDigest: settings.policyDigest,
          observedDescriptionDigest: "d".repeat(64),
          projectionDigest: "e".repeat(64),
        },
        false,
        false,
        0,
        undefined,
        undefined,
        "manual",
      ),
    pass: async (n: number) => {
      setSystemTime(new Date(passAt(n)));
      await lifecycle.refresh();
    },
    close: async () => {
      await lifecycle();
      database.close();
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** Startup and `light` unchanged passes; every pull request then holds a conflict found against B1. */
async function setup(
  pulls: Record<number, Remote>,
  coherentRead: "gateway" | "runtime",
  light = 0,
  options: { readonly displayPass?: boolean } = {},
) {
  const w = await world(pulls, coherentRead, options);
  for (let n = 1; n <= light; n++) await w.pass(n);
  for (const number of Object.keys(pulls)) expect(w.row(Number(number))).toBe("CONFLICTING/bb");
  w.state.freezeAtDisplayPass = true;
  return w;
}
/**
 * The read around the checks is: a PR read, the checks (a GraphQL read and a confirming PR read),
 * then a PR read. `onChecks` answers the first checks read of `number`; `views` answers the PR reads
 * of `number` after it, 0 being the confirming read and 1 the second read around the checks.
 */
function atChecks(w: World, number: number, onChecks: (pull: Remote) => Answer, views: (index: number) => Answer) {
  let seen = false;
  let after = 0;
  w.hooks.checks = (n, pull) => {
    if (n !== number || seen) return undefined;
    seen = true;
    return onChecks(pull);
  };
  w.hooks.prView = (n) => (seen && n === number ? views(after++) : undefined);
}
/** The pull request moves to B2. The listing can still report B1, so the pass reads it in a batch. */
const retarget = (pull: Remote, listingLags = true) => {
  pull.base = B2;
  if (listingLags) pull.listedBase = B1;
};
const overLimit = "x".repeat(MAX_PR_BODY_BYTES + 1);

const batchFailures: readonly (readonly [string, (w: World, pull: Remote) => void])[] = [
  [
    "its checks read fails",
    (w) =>
      atChecks(
        w,
        7,
        () => "fail",
        () => undefined,
      ),
  ],
  [
    "the read of the pull request after its checks fails",
    (w) =>
      atChecks(
        w,
        7,
        () => undefined,
        (index) => (index === 1 ? "fail" : undefined),
      ),
  ],
  [
    "its body changes between the reads around its checks",
    (w) =>
      atChecks(
        w,
        7,
        (pull) => {
          pull.body = "Edited while the checks were read";
          return undefined;
        },
        () => undefined,
      ),
  ],
  [
    "its body is edited past the observation limit between the reads around its checks",
    (w) =>
      atChecks(
        w,
        7,
        (pull) => {
          pull.body = overLimit;
          return undefined;
        },
        () => undefined,
      ),
  ],
  [
    "its body is already past the observation limit",
    (w) => {
      // The pass lists the pull request with one read of it before the batch reads it.
      let reads = 0;
      w.hooks.prView = (n, pull) => {
        if (n === 7 && ++reads === 2) pull.body = overLimit;
        return undefined;
      };
    },
  ],
];

for (const coherentRead of ["gateway", "runtime"] as const) {
  const by = coherentRead === "gateway" ? "the gateway's coherent read" : "the runtime's own reads";
  for (const [failure, arrange] of batchFailures)
    for (const retargeted of [false, true])
      test(`a batch read through ${by} that read the pull request against ${retargeted ? "a new base" : "the same base"}, and then ${failure}, ${retargeted ? "removes" : "keeps"} the conflict found before`, async () => {
        const pulls = { 7: conflicting("a") };
        const w = await setup(pulls, coherentRead);
        try {
          if (retargeted) retarget(pulls[7]);
          arrange(w, pulls[7]);
          await w.pass(1);
          expect(w.row(7)).toBe(retargeted ? "null/nu" : "CONFLICTING/bb");
        } finally {
          await w.close();
        }
      });

  test(`a batch read through ${by} whose pull request is retargeted between the reads around its checks removes the conflict found before`, async () => {
    const pulls = { 7: conflicting("a") };
    const w = await setup(pulls, coherentRead);
    try {
      atChecks(
        w,
        7,
        (pull) => {
          retarget(pull);
          return undefined;
        },
        () => undefined,
      );
      await w.pass(1);
      expect(w.row(7)).toBe("null/nu");
    } finally {
      await w.close();
    }
  });

  test(`a batch through ${by} that a later entry's failed checks read aborts removes the conflict of an entry it read against a new base, and keeps the others`, async () => {
    const pulls = { 7: conflicting("a"), 8: conflicting("8"), 9: conflicting("9") };
    const w = await setup(pulls, coherentRead);
    try {
      retarget(pulls[7]);
      atChecks(
        w,
        9,
        () => "fail",
        () => undefined,
      );
      await w.pass(1);
      expect([w.row(7), w.row(8), w.row(9)]).toEqual(["null/nu", "CONFLICTING/bb", "CONFLICTING/bb"]);
    } finally {
      await w.close();
    }
  });

  for (const retargeted of [false, true])
    test(`a single CI read through ${by} whose second read of the pull request sees ${retargeted ? "a new base" : "the same base"} as its first, and whose checks read then fails, ${retargeted ? "removes" : "keeps"} the conflict found before`, async () => {
      const pulls = { 7: conflicting("a") };
      // Three unchanged passes, so the fourth lists and reads every request one by one.
      const w = await setup(pulls, coherentRead, 3);
      try {
        // 7's reads in that pass: the listing's, the CI read's own, then the first one around the checks.
        let reads = 0;
        w.hooks.prView = (n, pull) => {
          if (retargeted && n === 7 && ++reads === 3) retarget(pull);
          return undefined;
        };
        // Every read of 7's checks fails from then on, so no read in the pass finds the conflict again.
        let failed = 0;
        w.hooks.checks = (n, pull) => {
          if (n !== 7 || (retargeted && pull.base !== B2)) return undefined;
          failed++;
          return "fail";
        };
        await w.pass(4);
        expect(failed).toBeGreaterThan(0);
        expect(w.row(7)).toBe(retargeted ? "null/nu" : "CONFLICTING/bb");
      } finally {
        await w.close();
      }
    });

  for (const retargeted of [false, true])
    test(`a group with a manual review read through ${by}, whose manual read fails while a request card's read against ${retargeted ? "a new base" : "the same base"} has not ended, ${retargeted ? "removes" : "keeps"} that card's conflict`, async () => {
      const pulls = { 7: conflicting("a"), 8: conflicting("8") };
      const w = await setup(pulls, coherentRead, 0, { displayPass: false });
      try {
        w.queueManualReview(8);
        if (retargeted) retarget(pulls[7]);
        // 7's checks read waits until 8's CI read has failed, so the group fails before 7's read ends.
        const eightFailed = Promise.withResolvers<void>();
        let eight = 0;
        w.hooks.prView = (n) => {
          if (n !== 8 || ++eight < 2) return undefined;
          eightFailed.resolve();
          return "fail";
        };
        const original = w.hooks.checks;
        let held = false;
        w.hooks.checks = (n, pull) => {
          if (n === 7 && !held) {
            held = true;
            return undefined;
          }
          return original?.(n, pull);
        };
        const wait = w.hooks.prView;
        w.hooks.prView = async (n, pull) => {
          if (n === 7 && held) await eightFailed.promise;
          return wait(n, pull);
        };
        await w.pass(1);
        expect(eight).toBeGreaterThanOrEqual(2);
        expect(w.row(7)).toBe(retargeted ? "null/nu" : "CONFLICTING/bb");
      } finally {
        await w.close();
      }
    });
}
