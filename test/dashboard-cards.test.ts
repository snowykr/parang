import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { dashboardStyles } from "../src/http/dashboard-styles.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type DashboardCard,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationMarkerV2,
  type ReviewCompletion,
  WAITING_MERGEABILITY_MAX_AGE_MS,
} from "../src/storage/repository-types.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { createDashboardApp, type DashboardApp } from "./fixtures/dashboard-app.js";
import { createDashboardPreview, emptyDashboardStatus } from "./fixtures/dashboard-ui.js";
import { recordCurrentCiSnapshot } from "./fixtures/repositories.js";

const head = (digit: string): string => digit.repeat(40);
const baseSha = head("b");
const repositoryPolicy = {
  id: "cards-repo",
  provider: "github" as const,
  externalId: "acme/cards",
  owner: "acme",
  name: "cards",
  defaultBranch: "main",
  githubHost: "github.com",
  requirePassedCi: true,
};
const reviewConfigId = policyReviewConfigId(repositoryPolicy, "github.com");
const repository = { ...repositoryPolicy, reviewConfigId, policyDigest: gjcReviewPolicyDigest() };
const identity = {
  baseSha,
  reviewConfigId,
  policyDigest: repository.policyDigest,
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};
const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};
function freshCiPolicy(config = reviewConfigId, digest = repository.policyDigest) {
  return {
    reviewConfigId: config,
    policyDigest: digest,
    get displayCiObservedAt() {
      return new Date().toISOString();
    },
    ...passingCiProof,
  };
}
const passingCiPolicy = freshCiPolicy();

function fixture(requirePassedCi = true): { database: ParangDatabase; repositories: Repositories } {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  repositories.upsertRepository({ ...repository, requirePassedCi });
  return { database, repositories };
}
function cards(repositories: Repositories): readonly DashboardCard[] {
  return repositories.dashboardStatus().cards ?? [];
}
function dismissalEpoch(database: ParangDatabase, number: number, submittedAt: string): string {
  const request = database.sqlite
    .query<{ request_epoch: string | null; observed_at: string }, [string, number]>(
      "SELECT request_epoch, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
    )
    .get(repository.id, number);
  return request?.request_epoch ?? request?.observed_at ?? submittedAt;
}
function overviewCard(document: Document, pullRequestUrl: string): Element {
  const card = document.querySelector(`#board a.pr-link[href="${pullRequestUrl}"]`)?.closest(".card");
  if (!card) throw new Error(`Missing Overview card for ${pullRequestUrl}`);
  return card;
}
function occupiedLocalLanes(repositories: Repositories): number {
  const local = repositories.computeEnvironments.get("local");
  if (local === null) throw new Error("Expected local compute environment");
  return local.running + local.reserved + local.unresolved;
}
/** The operator stop still recorded for the job, whatever a retry would do now. */
function activeStopOf(repositories: Repositories, jobId: string): unknown {
  return (repositories as unknown as { activeOperatorStopForJob(id: string): unknown }).activeOperatorStopForJob(jobId);
}
/** The operator stop that a retry of the job would release, if there is one. */
function stopTokenOf(repositories: Repositories, jobId: string): string | undefined {
  const disposition = repositories.operatorRetryDisposition(jobId);
  return disposition.outcome === "retryable" ? disposition.stopToken : undefined;
}
// A deferral a current build writes: the review session went stale and is retried later.
function completion(code: string): ReviewCompletion {
  return { kind: "runtime_failure", code, retry: "defer", phase: "admission", detail: { phase: "admission", code } };
}
test("Overview counts cards independently of worker activity and preserves drain notices", async () => {
  const app = await createDashboardApp();
  const active = app.document.querySelector<HTMLElement>("#metric-active")!;
  const drain = app.document.querySelector<HTMLElement>("#disabled-environment-drain")!;
  const base = emptyDashboardStatus.reviewActivity;
  const draw = (activity: typeof base) => app.client.drawCards({ ...emptyDashboardStatus, reviewActivity: activity });

  draw(base);
  expect(active.textContent).toBe("0");
  expect(drain.hidden).toBeTrue();

  draw({ ...base, runningOnEnabled: 3 });
  expect(active.textContent).toBe("0");
  expect(drain.hidden).toBeTrue();

  draw({
    ...base,
    runningOnEnabled: 2,
    runningOnDisabled: [{ environmentId: "worker-1", label: "Worker one", count: 1 }],
  });
  expect(active.textContent).toBe("0");
  expect(drain.hidden).toBeFalse();
  expect(drain.textContent).toContain(
    "Worker one disabled · No new reviews will be assigned. 1 existing review is still running.",
  );

  draw({ ...base, starting: 1, unresolved: 2, finishing: 3, publicationRecovery: 4, unplaced: 5 });
  expect(active.textContent).toBe("0");
  expect(drain.hidden).toBeTrue();

  draw({ ...base, runningOnEnabled: -1 });
  expect(active.textContent).toBe("0");
  expect(drain.hidden).toBeFalse();
  expect(drain.textContent).toContain("Current drain status is unknown.");

  draw(base);
  expect(drain.hidden).toBeTrue();
});

test("Overview tiles follow the full filtered board snapshot through controls and refreshes", async () => {
  const app = await createDashboardApp();
  const fixture = (lane: DashboardCard["lane"]) => {
    const item = app.preview.state.cards.find((card) => card.lane === lane);
    if (!item) throw new Error(`Missing ${lane} fixture`);
    return item;
  };
  const running = fixture("In progress");
  const queued = fixture("Queued");
  const completed = fixture("Completed");
  const inactive = fixture("Inactive");
  const make = (item: DashboardCard, number: number, repositoryId: string) => ({
    ...item,
    repositoryId,
    repositoryLabel: repositoryId,
    pullRequestNumber: number,
    pullRequestUrl: `https://github.com/test/${repositoryId}/pull/${number}`,
  });
  const board = [
    ...Array.from({ length: 6 }, (_, i) => make(running, i + 1, i < 4 ? "alpha" : "beta")),
    // A starting claim is already an In progress card, but is not counted as a running worker.
    make(running, 7, "alpha"),
    {
      ...make(queued, 8, "alpha"),
      gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
    },
    {
      ...make(queued, 9, "beta"),
      gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
      ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    },
    make(completed, 10, "alpha"),
    make(completed, 11, "beta"),
    make(inactive, 12, "beta"),
  ];
  let status: unknown = {
    ...emptyDashboardStatus,
    cards: board,
    queueDepth: 0,
    reviewActivity: { ...emptyDashboardStatus.reviewActivity, runningOnEnabled: 6, starting: 1 },
  };
  app.hooks.push((path) =>
    path === "/dashboard/api/status"
      ? Promise.resolve(new Response(JSON.stringify(status), { headers: { "content-type": "application/json" } }))
      : undefined,
  );
  const check = (expected: string[]) => {
    const ids = ["active", "queued", "completed", "inactive"];
    const tiles = [...app.document.querySelectorAll(".metrics > .metric")];
    expect(tiles.map((tile) => tile.children.length)).toEqual([2, 2, 2, 2]);
    expect(app.document.querySelectorAll(".metrics .metric-note")).toHaveLength(0);
    expect(ids.map((id) => app.document.querySelector(`#metric-${id}`)?.textContent)).toEqual(expected);
    expect(
      [...app.document.querySelectorAll("#board .lane")].map(
        (lane) =>
          lane.querySelector(".lane-count .match")?.textContent ?? lane.querySelector(".lane-count")?.textContent,
      ),
    ).toEqual(expected);
  };
  await app.client.refresh(true);
  check(["7", "2", "2", "1"]);
  expect(app.document.querySelectorAll("#board .lane:first-child .card")).toHaveLength(5);
  expect(app.document.querySelectorAll("#board .lane")[1]?.textContent).toContain("CI in progress");
  expect(app.document.querySelectorAll("#board .lane")[1]?.textContent).toContain("CI failed");
  await app.click("#board .lane:first-child .lane-more");
  check(["7", "2", "2", "1"]);
  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.applyFilter();
  check(["7", "2", "2", "1"]);
  await app.openBoardFilter();
  await app.toggleFilterRepository("alpha", true);
  await app.applyFilter();
  check(["5", "1", "1", "0"]);
  status = { ...emptyDashboardStatus, cards: board.slice(1), queueDepth: 0, reviewActivity: null };
  await app.client.refresh();
  check(["4", "1", "1", "0"]);
  expect(app.document.querySelector("#disabled-environment-drain")?.textContent).toContain(
    "Current drain status is unknown.",
  );
  const saved = status;
  status = {
    ...emptyDashboardStatus,
    cards: [{ ...make(queued, 13, "alpha"), kind: "QUEUED", gate: undefined }, make(inactive, 14, "beta")],
  };
  const firstLoad = await createDashboardApp(undefined, undefined, undefined, (path) =>
    path === "/dashboard/api/status" ? Promise.resolve(Response.json(status)) : undefined,
  );
  expect(firstLoad.document.querySelectorAll("#board .lane")).toHaveLength(0);
  expect([...firstLoad.document.querySelectorAll(".metrics .metric-value")].map((node) => node.textContent)).toEqual([
    "—",
    "—",
    "—",
    "—",
  ]);
  expect(firstLoad.document.querySelector("#message")?.textContent).not.toBe("");
  await app.client.refresh(true);
  check(["4", "1", "1", "0"]);
  expect(app.document.querySelector("#message")?.textContent).toContain("Displayed reviews may be out of date.");
  status = null;
  await app.client.refresh(true);
  check(["4", "1", "1", "0"]);
  expect(app.document.querySelector("#message")?.textContent).toContain("Displayed reviews may be out of date.");
  expect(app.document.querySelector("#disabled-environment-drain")?.textContent).toContain(
    "Could not refresh worker activity. Current drain status is unknown.",
  );
  status = saved;
  await app.openBoardFilter();
  await app.toggleFilterRepository("alpha", false);
  await app.toggleFilterRepository("beta", true);
  await app.applyFilter();
  check(["2", "1", "1", "1"]);
  await app.openBoardFilter();
  await app.selectAllRepositories();
  await app.applyFilter();
  check(["6", "2", "2", "1"]);
  status = { ...emptyDashboardStatus, cards: [make(inactive, 9, "beta"), ...board.slice(0, 8)], queueDepth: 0 };
  await app.client.refresh(true);
  check(["7", "1", "0", "1"]);
  status = { ...emptyDashboardStatus, cards: [], queueDepth: 0 };
  await app.client.refresh(true);
  check(["0", "0", "0", "0"]);
});

test("confirmed checkout-policy notices keep a same-PR receipt under a disclosure", async () => {
  const app = await createDashboardApp();
  const item = app.preview.state.cards.find((card) => card.kind === "INACTIVE" && card.tag === "BLOCKED");
  if (!item) throw new Error("Missing checkout-policy block fixture");
  const url = `${item.pullRequestUrl}#pullrequestreview-42`;
  const draw = (state: string, reviewUrl: string) =>
    app.client.drawCards({ ...emptyDashboardStatus, cards: [{ ...item, checkoutPolicyNotice: { state, reviewUrl } }] });
  draw("CONFIRMED", url);
  const receipt = app.document.querySelector("details.checkout-policy-notice a");
  expect(receipt?.getAttribute("href")).toBe(url);
  const disclosure = receipt?.closest("details");
  expect(disclosure?.hasAttribute("open")).toBeFalse();
  disclosure?.setAttribute("open", "");
  draw("CONFIRMED", url);
  expect(app.document.querySelector("details.checkout-policy-notice[open] a")?.getAttribute("href")).toBe(url);
  for (const [state, invalid] of [
    ["PENDING", url],
    ["CONFIRMED", "https://github.com/acme/other/pull/1#pullrequestreview-42"],
    ["CONFIRMED", `${item.pullRequestUrl}#pullrequestreview-0`],
  ]) {
    draw(state!, invalid!);
    expect(app.document.querySelector(".checkout-policy-notice a")).toBeNull();
  }
});

test("Overview renders the observed author for each lane through filtering and refresh", async () => {
  const app = await createDashboardApp();
  const lanes = ["Queued", "In progress", "Completed", "Inactive"] as const;
  const logins = ["a", "@@a-very-long-author-handle-for-wrapping", "<img src=x onerror=alert(1)>", "octocat"];
  const selected = lanes.map((lane, index) => {
    const card = app.preview.state.cards.find((item) => item.lane === lane);
    if (!card) throw new Error(`Missing ${lane} fixture`);
    return {
      ...card,
      authorLogin: logins[index]!,
      repositoryId: "author-test",
      repositoryLabel: "owner/a-very-long-repository-name-for-wrapping",
      ...(card.kind === "RUNNING" ? { environmentLabel: "worker-with-a-long-placement-label" } : {}),
    };
  });
  const { authorLogin: _knownAuthor, ...withoutAuthor } = selected[0]!;
  const missing = [undefined, "", "  ", "@@"].map((authorLogin, index) => ({
    ...withoutAuthor,
    pullRequestNumber: 996 + index,
    pullRequestUrl: `https://github.com/owner/repo/pull/${996 + index}`,
    ...(authorLogin === undefined ? {} : { authorLogin }),
  }));
  app.preview.state.cards.splice(0, app.preview.state.cards.length, ...selected, ...missing);
  app.requests.length = 0;
  await app.client.refresh(true);
  expect(app.requests).toEqual(["GET /dashboard/api/status"]);
  const check = () => {
    for (const [index, item] of selected.entries()) {
      const lane = [...app.document.querySelectorAll(".lane")].find(
        (node) => node.querySelector("h3")?.textContent === item.lane,
      );
      const card = [...(lane?.querySelectorAll(".card") ?? [])].find(
        (node) => node.querySelector(".pr-link")?.getAttribute("href") === item.pullRequestUrl,
      );
      expect(card?.querySelector(".author")?.textContent).toBe("@" + logins[index]!.replace(/^@+/, ""));
      expect(card?.querySelector(".author")?.children.length).toBe(0);
      const link = card?.querySelector("a.pr-link");
      const identity = `${item.repositoryLabel} #${item.pullRequestNumber}`;
      expect(link?.textContent).toBe(identity);
      expect(link?.children.length).toBe(0);
      expect(link?.getAttribute("href")).toBe(item.pullRequestUrl);
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link?.getAttribute("aria-label")).toBe(`Open pull request ${identity} in a new tab`);
      const summary = card?.querySelector(".overview-card-summary");
      expect(summary?.children[0]?.className).toBe("card-identity");
      expect(summary?.children[1]?.className).toBe("card-state");
      expect(summary?.querySelector(".card-identity .author")?.textContent).toBe(
        "@" + logins[index]!.replace(/^@+/, ""),
      );
      if (item.kind === "RUNNING") {
        expect(summary?.querySelector(".card-environment")?.textContent).toBe("worker-with-a-long-placement-label");
        expect(
          card?.querySelector('.overview-card-head > .card-top-actions [aria-label^="Stop review"]'),
        ).not.toBeNull();
      }
    }
    for (const item of missing) {
      const noAuthor = [...app.document.querySelectorAll(".card")].find(
        (node) => node.querySelector(".pr-link")?.getAttribute("href") === item.pullRequestUrl,
      );
      expect(noAuthor).toBeDefined();
      expect(noAuthor?.querySelector(".author")).toBeNull();
      expect(noAuthor?.querySelector(".card-identity")?.children.length).toBe(1);
      expect(noAuthor?.querySelector("a.pr-link")?.children.length).toBe(0);
    }
  };
  check();
  await app.openBoardFilter();
  expect(app.filterRepositoryRows()).toEqual([
    { id: "author-test", label: "owner/a-very-long-repository-name-for-wrapping", checked: false },
  ]);
  await app.toggleFilterRepository("author-test", true);
  // Checking the only observed repository is an explicit full selection, which is All.
  expect(app.filterRepositoryRows()[0]?.checked).toBeFalse();
  await app.applyFilter();
  check();
  app.requests.length = 0;
  await app.client.refresh(true);
  expect(app.requests).toEqual(["GET /dashboard/api/status"]);
  check();
});

test("Overview header keeps one icon-only filter trigger beside Manage workers at every width", async () => {
  const mobileRules = dashboardStyles.split("@media (max-width:767px){")[1]!.split("@media")[0]!;
  expect(mobileRules).toContain(".section-actions{margin-left:auto}");
  expect(dashboardStyles).not.toContain(".board-controls");
  expect(dashboardStyles).not.toContain("#board-repository-filter");
  const coarseRules = dashboardStyles.split("@media (pointer:coarse){")[1]!.split("@media")[0]!;
  expect(coarseRules).toContain(
    ".icon-btn,.icon-button,.icon-btn.compact,.card-top-actions .icon-button{width:44px;height:44px;min-width:44px;min-height:44px}",
  );
  expect(coarseRules).toContain(".filter-option{min-height:44px;align-items:center}");
  const forcedRules = dashboardStyles.split("@media (forced-colors:active){")[1]!.split("@media")[0]!;
  expect(forcedRules).toContain(".filter-trigger[data-active=true]{border:2px solid Highlight;color:Highlight}");
  expect(dashboardStyles).toContain(":focus-visible{outline:2px solid var(--focus);outline-offset:2px}");
  expect(dashboardStyles).toContain(
    ".filter-trigger[data-active=true]{color:var(--accent);border-color:var(--accent)}",
  );

  const app = await createDashboardApp();
  await app.client.refresh(true);
  for (const removed of [
    "#board-show",
    "#board-sort",
    "#board-sort-trigger",
    "#board-repository-filter",
    ".board-controls",
  ])
    expect(app.document.querySelector(removed)).toBeNull();
  const actions = app.document.querySelector(".section-head #board-actions")!;
  expect([...actions.children].map((child) => child.id)).toEqual(["board-filter-trigger", "manage-workers"]);
  const trigger = actions.querySelector<HTMLButtonElement>("#board-filter-trigger")!;
  expect(trigger.classList.contains("icon-btn")).toBeTrue();
  expect(trigger.classList.contains("compact")).toBeFalse();
  expect(trigger.getAttribute("aria-label")).toBe("Filter pull requests");
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.textContent).toBe("");
  expect(trigger.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(trigger.dataset.active).toBe("false");
  expect(trigger.hasAttribute("aria-describedby")).toBeFalse();
  expect(app.document.querySelector(".section-head h2")?.textContent).toBe("Pull requests");
  expect(app.document.querySelector(".section-head #environment-summary")).not.toBeNull();
});

test("mobile Overview filter dialog keeps long repository names distinguishable", async () => {
  expect(dashboardStyles).toContain(".filter-option span{min-width:0;overflow-wrap:anywhere}");
  expect(dashboardStyles).toContain(".filter-dialog{width:min(480px,calc(100vw - 32px));overflow:hidden}");
  expect(dashboardStyles).toContain(
    ".filter-dialog-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}",
  );
  expect(dashboardStyles).toContain(".filter-dialog .dialog-actions{flex:none;");
  const app = await createDashboardApp();
  const card = app.preview.state.cards[0]!;
  const prefix = "owner/" + "unbroken-common-prefix".repeat(4);
  const labels = [prefix + "-alpha", prefix + "-beta"];
  app.preview.state.cards.splice(
    0,
    app.preview.state.cards.length,
    ...labels.map((repositoryLabel, index) => ({ ...card, repositoryId: `long-${index}`, repositoryLabel })),
  );
  await app.client.refresh(true);
  await app.openBoardFilter();
  expect(app.filterRepositoryRows()).toEqual([
    { id: "long-0", label: labels[0]!, checked: false },
    { id: "long-1", label: labels[1]!, checked: false },
  ]);
  await app.toggleFilterRepository("long-0", true);
  await app.applyFilter();
  const links = [...app.document.querySelectorAll("#board .card a.pr-link")];
  expect(links.length).toBeGreaterThan(0);
  expect(links.every((link) => link.textContent?.startsWith(labels[0]! + " #"))).toBeTrue();
  await app.openBoardFilter();
  expect(app.filterRepositoryRows().map((row) => row.checked)).toEqual([true, false]);
  await app.cancelFilter();
});

const filterStatus = (cards: readonly DashboardCard[]) => ({ ...emptyDashboardStatus, cards, queueDepth: 0 });
function filterCardFactory(templates: readonly DashboardCard[]) {
  const pick = (kind: string, lane: string) => {
    const template = templates.find((card) => card.kind === kind && card.lane === lane);
    if (!template) throw new Error(`Missing ${kind} ${lane} fixture`);
    return template;
  };
  const kinds = {
    running: pick("RUNNING", "In progress"),
    queued: pick("QUEUED", "Queued"),
    completed: pick("COMPLETED", "Completed"),
  };
  return (kind: keyof typeof kinds, repositoryId: string, repositoryLabel: string, number: number) => {
    const template = kinds[kind];
    return {
      ...template,
      repositoryId,
      repositoryLabel,
      pullRequestNumber: number,
      pullRequestUrl: `https://github.com/${repositoryId}/pull/${number}`,
      ...("jobId" in template ? { jobId: `job-${repositoryId}-${number}` } : {}),
    } as DashboardCard;
  };
}
function filterBoardView(app: Awaited<ReturnType<typeof createDashboardApp>>) {
  const trigger = app.document.querySelector<HTMLButtonElement>("#board-filter-trigger")!;
  return {
    trigger,
    dialog: app.document.querySelector<HTMLDialogElement>("#board-filter-dialog")!,
    /** Repository IDs of the rendered cards, from each PR link. */
    visible: () =>
      [
        ...new Set(
          [...app.document.querySelectorAll("#board .card a.pr-link")].map(
            (link) => new URL(link.getAttribute("href")!).pathname.split("/")[1]!,
          ),
        ),
      ].sort(),
    /** Lane counts (matching count when restricted) and the summary tiles; #308 requires them to agree. */
    counts: () => {
      const lanes = [...app.document.querySelectorAll("#board .lane")].map(
        (lane) =>
          lane.querySelector(".lane-count .match")?.textContent ?? lane.querySelector(".lane-count")?.textContent,
      );
      const tiles = ["active", "queued", "completed", "inactive"].map(
        (id) => app.document.querySelector(`#metric-${id}`)?.textContent,
      );
      expect(tiles).toEqual(lanes);
      return lanes;
    },
    active: () => {
      const described = trigger.getAttribute("aria-describedby");
      const note = described ? app.document.getElementById(described) : null;
      return { data: trigger.dataset.active, note: note?.textContent ?? null, hidden: note?.className ?? null };
    },
  };
}

test("Overview filter dialog applies a repository union, discards drafts and normalizes full selections", async () => {
  const app = await createDashboardApp();
  const make = filterCardFactory(app.preview.state.cards);
  const all = [
    make("running", "alpha", "acme/alpha", 1),
    make("queued", "alpha", "acme/alpha", 2),
    make("completed", "beta", "acme/beta", 3),
    make("running", "gamma", "acme/gamma", 4),
    make("completed", "gamma", "acme/gamma", 5),
    make("queued", "dup-1", "acme/shared", 6),
    make("completed", "dup-2", "acme/shared", 7),
  ];
  let polls = 0;
  app.hooks.push((path) => {
    if (path !== "/dashboard/api/status") return undefined;
    polls++;
    return Promise.resolve(Response.json(filterStatus(all)));
  });
  await app.client.refresh(true);
  const view = filterBoardView(app);
  const everyone = ["alpha", "beta", "dup-1", "dup-2", "gamma"];
  expect(view.visible()).toEqual(everyone);
  expect(view.counts()).toEqual(["2", "2", "3", "0"]);

  await app.openBoardFilter();
  expect(view.dialog.hasAttribute("open")).toBeTrue();
  const title = app.document.getElementById(view.dialog.getAttribute("aria-labelledby")!);
  expect(title?.textContent).toBe("Filter pull requests");
  expect(app.document.activeElement?.id).toBe("board-sort-toggle");
  expect(view.dialog.querySelector("legend")?.textContent).toBe("Repositories");
  const allRow = view.dialog.querySelector<HTMLInputElement>(".filter-field > .filter-option input")!;
  expect(allRow.closest("label")?.textContent).toBe("All repositories");
  expect(allRow.type).toBe("checkbox");
  expect(allRow.checked).toBeTrue();
  expect(
    [...view.dialog.querySelectorAll<HTMLInputElement>(".filter-repository-list input")].every(
      (input) => input.type === "checkbox" && input.closest("label") !== null,
    ),
  ).toBeTrue();
  // Duplicate names stay distinguishable by repository ID; unique names do not.
  expect(app.filterRepositoryRows()).toEqual([
    { id: "alpha", label: "acme/alpha", checked: false },
    { id: "beta", label: "acme/beta", checked: false },
    { id: "gamma", label: "acme/gamma", checked: false },
    { id: "dup-1", label: "acme/shared (dup-1)", checked: false },
    { id: "dup-2", label: "acme/shared (dup-2)", checked: false },
  ]);

  // A + B but not C: the union spans every lane, and nothing changes before Apply.
  await app.toggleFilterRepository("alpha", true);
  await app.toggleFilterRepository("beta", true);
  expect(allRow.checked).toBeFalse();
  expect(view.visible()).toEqual(everyone);
  expect(view.active().data).toBe("false");
  const pollsBeforeApply = polls;
  await app.applyFilter();
  expect(polls).toBe(pollsBeforeApply);
  expect(view.dialog.hasAttribute("open")).toBeFalse();
  expect(app.document.activeElement).toBe(view.trigger);
  expect(view.visible()).toEqual(["alpha", "beta"]);
  expect(view.counts()).toEqual(["1", "1", "1", "0"]);
  expect([...app.document.querySelectorAll("#board .lane .empty")].map((node) => node.textContent)).toEqual([
    "No matching reviews",
  ]);
  expect(view.active()).toEqual({ data: "true", note: "Filters applied", hidden: "sr-only" });
  expect(view.trigger.textContent).toBe("");

  // A hash transition can select another tab even while the modal is open.
  await app.openBoardFilter();
  await app.toggleFilterRepository("gamma", true);
  await app.click('[data-tab="repositories"]');
  expect(view.dialog.hasAttribute("open")).toBeFalse();
  expect(app.document.activeElement?.getAttribute("data-tab")).toBe("repositories");
  await app.click('[data-tab="overview"]');
  expect(view.visible()).toEqual(["alpha", "beta"]);

  // Cancel discards a deselection; reopening shows the applied selection again.
  await app.openBoardFilter();
  expect(
    app
      .filterRepositoryRows()
      .filter((row) => row.checked)
      .map((row) => row.id),
  ).toEqual(["alpha", "beta"]);
  await app.toggleFilterRepository("beta", false);
  await app.cancelFilter();
  expect(app.document.activeElement).toBe(view.trigger);
  expect(view.visible()).toEqual(["alpha", "beta"]);

  // Escape discards an addition the same way.
  await app.openBoardFilter();
  expect(
    app
      .filterRepositoryRows()
      .filter((row) => row.checked)
      .map((row) => row.id),
  ).toEqual(["alpha", "beta"]);
  await app.toggleFilterRepository("gamma", true);
  await app.escapeFilter();
  expect(view.dialog.hasAttribute("open")).toBeFalse();
  expect(app.document.activeElement).toBe(view.trigger);
  expect(view.visible()).toEqual(["alpha", "beta"]);

  // Explicitly checking every observed repository is All, on user action.
  await app.openBoardFilter();
  for (const id of ["gamma", "dup-1", "dup-2"]) await app.toggleFilterRepository(id, true);
  const reopenedAll = view.dialog.querySelector<HTMLInputElement>(".filter-field > .filter-option input")!;
  expect(reopenedAll.checked).toBeTrue();
  expect(app.filterRepositoryRows().every((row) => !row.checked)).toBeTrue();
  await app.applyFilter();
  expect(view.visible()).toEqual(everyone);
  expect(view.active()).toEqual({ data: "false", note: null, hidden: null });

  // Deselecting the last repository also returns the draft to All.
  await app.openBoardFilter();
  await app.toggleFilterRepository("dup-1", true);
  await app.toggleFilterRepository("dup-1", false);
  expect(view.dialog.querySelector<HTMLInputElement>(".filter-field > .filter-option input")!.checked).toBeTrue();
  // A duplicate label selects only its own repository ID.
  await app.toggleFilterRepository("dup-2", true);
  await app.applyFilter();
  expect(view.visible()).toEqual(["dup-2"]);
  expect(view.counts()).toEqual(["0", "0", "1", "0"]);

  // The one-step All reset inside the dialog clears any restriction.
  await app.openBoardFilter();
  await app.toggleFilterRepository("alpha", true);
  await app.selectAllRepositories();
  expect(app.filterRepositoryRows().every((row) => !row.checked)).toBeTrue();
  await app.applyFilter();
  expect(view.visible()).toEqual(everyone);
  expect(view.counts()).toEqual(["2", "2", "3", "0"]);
  expect(view.active().data).toBe("false");
});

test("Overview filter polling keeps retained IDs, drafts and focus without widening the view", async () => {
  const app = await createDashboardApp();
  const make = filterCardFactory(app.preview.state.cards);
  const base = [
    make("running", "alpha", "acme/alpha", 1),
    make("completed", "beta", "acme/beta", 2),
    make("queued", "dup-1", "acme/shared", 3),
    make("completed", "dup-2", "acme/shared", 4),
  ];
  let status: unknown = filterStatus(base);
  let polls = 0;
  app.hooks.push((path) => {
    if (path !== "/dashboard/api/status") return undefined;
    polls++;
    return Promise.resolve(Response.json(status));
  });
  await app.client.refresh(true);
  const view = filterBoardView(app);

  // New repositories appear automatically while All is applied.
  status = filterStatus([...base, make("queued", "omega", "acme/omega", 5)]);
  await app.client.refresh();
  expect(view.visible()).toEqual(["alpha", "beta", "dup-1", "dup-2", "omega"]);

  await app.openBoardFilter();
  await app.toggleFilterRepository("dup-2", true);
  await app.applyFilter();
  expect(view.visible()).toEqual(["dup-2"]);

  // The selected repository loses its last card and another repository appears: no silent widening.
  status = filterStatus([
    ...base.filter((card) => card.repositoryId !== "dup-2"),
    make("completed", "zeta", "acme/zeta", 6),
  ]);
  await app.client.refresh();
  expect(view.visible()).toEqual([]);
  expect(view.counts()).toEqual(["0", "0", "0", "0"]);
  expect([...app.document.querySelectorAll("#board .lane .empty")].map((node) => node.textContent)).toEqual(
    Array(4).fill("No matching reviews"),
  );
  expect(view.active().data).toBe("true");

  // The retained ID keeps its row, its check and its last known (still duplicate) name.
  await app.openBoardFilter();
  expect(app.filterRepositoryRows()).toEqual([
    { id: "alpha", label: "acme/alpha", checked: false },
    { id: "beta", label: "acme/beta", checked: false },
    { id: "dup-1", label: "acme/shared (dup-1)", checked: false },
    { id: "dup-2", label: "acme/shared (dup-2)", checked: true },
    { id: "zeta", label: "acme/zeta", checked: false },
  ]);

  // A background poll while the dialog is open neither resets the draft nor moves focus.
  await app.toggleFilterRepository("zeta", true);
  const focused = app.document.activeElement;
  const board = app.document.querySelector("#board")!.innerHTML;
  const pollsWhileOpen = polls;
  status = filterStatus([...base, make("completed", "zeta", "acme/zeta", 6), make("running", "zeta", "acme/zeta", 7)]);
  await app.client.refresh();
  expect(app.client.state.refreshPending).toBeTrue();
  expect(polls).toBe(pollsWhileOpen);
  expect(view.dialog.hasAttribute("open")).toBeTrue();
  expect(app.document.activeElement).toBe(focused);
  expect(app.document.querySelector("#board")!.innerHTML).toBe(board);
  expect(
    app
      .filterRepositoryRows()
      .filter((row) => row.checked)
      .map((row) => row.id),
  ).toEqual(["dup-2", "zeta"]);

  // Cancel discards the draft and runs the deferred poll against the applied selection.
  await app.cancelFilter();
  expect(polls).toBe(pollsWhileOpen + 1);
  expect(app.client.state.refreshPending).toBeFalse();
  expect(app.document.activeElement).toBe(view.trigger);
  expect(view.visible()).toEqual(["dup-2"]);
  expect(view.active().data).toBe("true");

  // A restriction that matches every remaining repository after a poll shrinks stays a restriction.
  await app.openBoardFilter();
  await app.toggleFilterRepository("dup-2", false);
  await app.toggleFilterRepository("alpha", true);
  await app.applyFilter();
  status = filterStatus([make("running", "alpha", "acme/alpha", 1)]);
  await app.client.refresh();
  expect(view.visible()).toEqual(["alpha"]);
  expect(view.active().data).toBe("true");
  expect(app.document.querySelector("#board .lane-count .match")).not.toBeNull();
  status = filterStatus([make("running", "alpha", "acme/alpha", 1), make("queued", "new", "acme/new", 8)]);
  await app.client.refresh();
  expect(view.visible()).toEqual(["alpha"]);
  await app.openBoardFilter();
  expect(app.filterRepositoryRows()).toEqual([
    { id: "alpha", label: "acme/alpha", checked: true },
    { id: "new", label: "acme/new", checked: false },
  ]);
  await app.cancelFilter();
});

test("Overview filter sort is a draft toggle and never marks the trigger active", async () => {
  const app = await createDashboardApp();
  await app.client.refresh(true);
  const view = filterBoardView(app);
  const toggle = () => app.document.querySelector<HTMLButtonElement>("#board-sort-toggle")!;
  const describe = () => ({
    text: toggle().textContent,
    pressed: toggle().getAttribute("aria-pressed"),
    label: toggle().getAttribute("aria-label"),
    title: toggle().title,
  });
  const newest = {
    text: "Newest first",
    pressed: "false",
    label: "Newest first; sort PR cards oldest first",
    title: "Newest changes first. Switch to oldest changes first.",
  };
  const oldest = {
    text: "Oldest first",
    pressed: "true",
    label: "Oldest first; sort PR cards newest first",
    title: "Oldest changes first. Switch to newest changes first.",
  };
  await app.openBoardFilter();
  expect(toggle().closest('[role="group"]')?.getAttribute("aria-labelledby")).toBe("board-sort-label");
  expect(toggle().querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(describe()).toEqual(newest);
  await app.click("#board-sort-toggle");
  expect(describe()).toEqual(oldest);
  await app.click("#board-sort-toggle");
  expect(describe()).toEqual(newest);
  await app.click("#board-sort-toggle");
  await app.cancelFilter();
  expect(app.client.state.cardSortDirection).toBe("desc");

  await app.openBoardFilter();
  expect(describe()).toEqual(newest);
  const before = app.document.querySelector("#board")!.textContent;
  await app.click("#board-sort-toggle");
  await app.applyFilter();
  expect(app.client.state.cardSortDirection).toBe("asc");
  expect(app.document.querySelector("#board")!.textContent).not.toBe(before);
  expect(view.active()).toEqual({ data: "false", note: null, hidden: null });
  await app.openBoardFilter();
  expect(describe()).toEqual(oldest);
  await app.cancelFilter();
});

test("Overview filter keeps expanded lanes through sorting and polling but resets them for a new repository set", async () => {
  const app = await createDashboardApp();
  const make = filterCardFactory(app.preview.state.cards);
  const cards = [
    ...Array.from({ length: 7 }, (_, index) => make("running", "alpha", "acme/alpha", index + 1)),
    ...Array.from({ length: 6 }, (_, index) => make("completed", "beta", "acme/beta", index + 20)),
    make("running", "beta", "acme/beta", 30),
  ];
  const status = filterStatus(cards);
  app.hooks.push((path) => (path === "/dashboard/api/status" ? Promise.resolve(Response.json(status)) : undefined));
  await app.client.refresh(true);
  const view = filterBoardView(app);
  const more = () =>
    [...app.document.querySelectorAll<HTMLButtonElement>("#board .lane-more")].map((button) => ({
      label: button.getAttribute("aria-label"),
      expanded: button.getAttribute("aria-expanded"),
    }));
  const cardCount = () => app.document.querySelectorAll("#board .card").length;
  expect(more()).toEqual([
    { label: "Show 3 more in In progress", expanded: "false" },
    { label: "Show 1 more in Completed", expanded: "false" },
  ]);
  await app.click("#board .lane:first-child .lane-more");
  expect(cardCount()).toBe(8 + 5);

  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.applyFilter();
  expect(more()[0]).toEqual({ label: "Show fewer in In progress", expanded: "true" });
  await app.client.refresh();
  expect(more()[0]?.expanded).toBe("true");
  // Re-applying the same repository set is not a change.
  await app.openBoardFilter();
  await app.applyFilter();
  expect(more()[0]?.expanded).toBe("true");

  await app.openBoardFilter();
  await app.toggleFilterRepository("alpha", true);
  await app.applyFilter();
  expect(more()).toEqual([{ label: "Show 2 more in In progress", expanded: "false" }]);
  expect(view.counts()).toEqual(["7", "0", "0", "0"]);
  expect(cardCount()).toBe(5);
  const hrefs = [...app.document.querySelectorAll("#board .card a.pr-link")].map((link) => link.getAttribute("href"));
  expect(new Set(hrefs).size).toBe(hrefs.length);
});

test("dashboard preview mutations do not leak to another fixture", () => {
  const first = createDashboardPreview();
  const second = createDashboardPreview();
  Object.assign(first.state.environments[1]!, { revision: 99 });
  Object.assign(first.state.repositories[0]!, { enabled: false });
  expect(second.state.environments[1]?.revision).not.toBe(99);
  expect(second.state.repositories[0]?.enabled).toBeTrue();
  expect(createDashboardPreview().state.environments[1]?.revision).toBe(second.state.environments[1]?.revision);
});

test("card status uses repository metadata casing and hyphens without changing durable identity", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const policy = {
    ...repository,
    id: "internal-repository-key-not-a-github-path",
    externalId: "Acme-Team/Widget-Core",
    owner: "Acme-Team",
    name: "Widget-Core",
  };
  const handler = createDashboardHandler({
    controls: {
      status: () => repositories.dashboardStatus(),
      setPriority: () => "updated",
      cancel: async () => "cancelled",
      dismissMerged: () => "dismissed",
      listComputeEnvironments: () => ({
        environments: repositories.computeEnvironments.list(),
        admissionHold: repositories.computeEnvironments.admissionHold(),
      }),
    },
  });
  const status = async () =>
    (await (await handler(new Request("http://localhost/dashboard/api/status"))).json()) as { cards: DashboardCard[] };
  try {
    repositories.upsertRepository(policy);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: policy.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      source: "poll",
    });
    repositories.recordPullRequestAuthor(policy.id, 7, "octocat");
    const original = (await status()).cards;
    expect(original).toHaveLength(1);
    expect(original[0]).toMatchObject({
      repositoryId: policy.id,
      repositoryLabel: "Acme-Team/Widget-Core",
      pullRequestUrl: "https://github.com/Acme-Team/Widget-Core/pull/7",
      authorLogin: "octocat",
      kind: "REQUESTED_AWAITING_CI",
    });

    database.sqlite
      .query("UPDATE repositories SET owner = ?, name = ? WHERE id = ?")
      .run("ACME-Team", "widget-CORE", policy.id);
    const refreshed = (await status()).cards;
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({
      ...original[0],
      repositoryLabel: "ACME-Team/widget-CORE",
      pullRequestUrl: "https://github.com/ACME-Team/widget-CORE/pull/7",
    });
    expect(repositories.listRepositories()[0]).toMatchObject({ id: policy.id, externalId: policy.externalId });

    for (const [owner, name] of [
      ["", "Widget"],
      ["Acme/Team", "Widget"],
      ["-Acme", "Widget"],
      ["Acme", ""],
      ["Acme", ".."],
      ["Acme", "Widget/Core"],
    ]) {
      database.sqlite.query("UPDATE repositories SET owner = ?, name = ? WHERE id = ?").run(owner!, name!, policy.id);
      const invalid = (await status()).cards;
      expect(invalid).toHaveLength(1);
      expect(invalid[0]).not.toHaveProperty("repositoryLabel");
      expect(invalid[0]?.repositoryId).toBe(policy.id);
    }
  } finally {
    database.close();
  }
});
test.each([
  [false, "FAILED"],
  [true, "FAILED"],
  [false, "CANCELLED"],
  [true, "CANCELLED"],
] as const)("settled CI with queued job=%s status=%s requires a confirmed matching head", async (hasJob, ciStatus) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    const requestEpoch = "2026-12-03T11:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 620,
      headSha: sha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const description = createDescriptionObservationV1({ title: "Waiting PR", body: "Exact description" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 620,
      headSha: sha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const jobIdentity = {
      ...identity,
      requestEpoch,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const job = hasJob
      ? repositories.recordCiAndEnqueue(
          repository.id,
          620,
          sha,
          "PASSED",
          undefined,
          jobIdentity,
          false,
          false,
          0,
          undefined,
          passingCiPolicy,
        )
      : null;
    if (hasJob && !job) throw new Error("Expected a queued job");
    recordCurrentCiSnapshot(repositories, repository.id, 620, sha, ciStatus, undefined, false, undefined, {
      ...repository,
      displayCiObservedAt: new Date().toISOString(),
    });
    const card = () => cards(repositories).find((item) => item.pullRequestNumber === 620)!;
    const actions = () => {
      const item = card();
      return {
        jobId: item.jobId,
        cancellable: item.cancellable,
        cancellation: item.cancellation,
        retryable: item.retryable,
        unresolvedPost: item.unresolvedPost,
      };
    };
    const render = () => {
      const status = repositories.dashboardStatus();
      app.client.drawCards({ ...status, cards: status.cards.filter((item) => item.pullRequestNumber === 620) });
      return overviewCard(app.document, "https://github.com/acme/cards/pull/620");
    };
    const actionLabels = (element: Element) =>
      ["Stop review", "Retry review", "Dismiss", "Hide"].map((label) =>
        Boolean(element.querySelector(`[aria-label^="${label}"]`)),
      );
    const confirm = (observed: string) => {
      const generation = repositories.captureDashboardHeadRead(repository.id, 620);
      expect(repositories.commitDashboardHeadRead(repository.id, 620, generation, observed)).toBe(true);
    };
    const expectUnconfirmed = () => {
      expect(card()).toMatchObject({
        kind: hasJob ? "QUEUED" : "REQUESTED_AWAITING_CI",
        lane: "Queued",
        headSha: sha,
      });
      expect(card()).not.toHaveProperty("ciObservation");
      expect(card()).not.toHaveProperty("ciStatus");
      const element = render();
      expect(element.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
      expect(element.querySelector(".badge")?.textContent).toBe("Review requested");
      if (job) expect(card()).toMatchObject({ jobId: job.id, cancellable: true });
    };
    expectUnconfirmed();
    const originalActions = actions();
    const originalLabels = actionLabels(render());
    expect(originalLabels[0]).toBe(hasJob);
    repositories.captureDashboardHeadRead(repository.id, 620);
    expectUnconfirmed();
    confirm(head("c"));
    expectUnconfirmed();
    expect(actions()).toEqual(originalActions);
    expect(actionLabels(render())).toEqual(originalLabels);
    confirm(sha.toUpperCase());
    expect(card()).toMatchObject({ kind: hasJob ? "QUEUED" : "CI_BLOCKED", lane: "Inactive", headSha: sha });
    expect(actions()).toEqual(originalActions);
    const confirmed = render();
    expect(confirmed.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
    expect(confirmed.querySelector(".badge")?.textContent).toBe("CI failed");
    expect(actionLabels(confirmed)).toEqual(originalLabels);
    if (job) expect(card()).toMatchObject({ jobId: job.id, cancellable: true });
    const expired = new Date(Date.now() - WAITING_MERGEABILITY_MAX_AGE_MS - 1).toISOString();
    database.sqlite
      .query(
        "UPDATE dashboard_current_heads SET confirmed_at = ? WHERE repository_id = ? AND pull_request_number = 620",
      )
      .run(expired, repository.id);
    expectUnconfirmed();
    expect(actions()).toEqual(originalActions);
    confirm(sha);
    database.sqlite
      .query("UPDATE ci_snapshots SET display_ci_observed_at = ? WHERE repository_id = ? AND pull_request_number = 620")
      .run(expired, repository.id);
    expectUnconfirmed();
    expect(actionLabels(render())).toEqual(originalLabels);
  } finally {
    database.close();
  }
});

test("deferred display revocation follows read start across independently accepted claims", () => {
  const { database, repositories } = fixture();
  try {
    const capture = () => repositories.captureDashboardHeadRead(repository.id, 620);
    const confirm = (generation = capture()) =>
      expect(repositories.commitDashboardHeadRead(repository.id, 620, generation, head("a"))).toBeTrue();
    const snapshot = () => repositories.captureDeferredDashboardHeadRead(repository.id, 620)!;
    const confirmed = () =>
      database.sqlite
        .query(
          "SELECT 1 FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=620 AND confirmed_at IS NOT NULL AND committed_generation=generation",
        )
        .get(repository.id) !== null;
    confirm();
    const older = snapshot();
    const newer = snapshot();
    expect(repositories.settleDeferredDashboardHeadRead(older, head("a"))).toBeTrue();
    expect(repositories.settleDeferredDashboardHeadRead(newer, head("b"))).toBeTrue();
    expect(confirmed()).toBeFalse();
    confirm();
    const stale = snapshot();
    expect(repositories.settleDeferredDashboardHeadRead(snapshot(), head("a"))).toBeTrue();
    expect(repositories.settleDeferredDashboardHeadRead(stale, head("b"))).toBeFalse();
    expect(confirmed()).toBeTrue();
    const earlierGet = capture();
    const mismatch = snapshot();
    confirm(earlierGet);
    expect(repositories.settleDeferredDashboardHeadRead(mismatch, head("b"))).toBeTrue();
    expect(confirmed()).toBeFalse();
    const beforeLaterGet = snapshot();
    confirm();
    expect(repositories.settleDeferredDashboardHeadRead(beforeLaterGet, head("b"))).toBeFalse();
    expect(confirmed()).toBeTrue();
  } finally {
    database.close();
  }
});

test("same-head CI readiness requires the policy that evaluated the observation", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    const originalPolicy = { ...repository, requiredCiChecks: ["A"], policyDigest: gjcReviewPolicyDigest() };
    const nextPolicy = { ...originalPolicy, requiredCiChecks: ["A", "B"] };
    const originalConfig = policyReviewConfigId(originalPolicy, "github.com");
    const nextConfig = policyReviewConfigId(nextPolicy, "github.com");
    repositories.upsertRepository({ ...originalPolicy, reviewConfigId: originalConfig });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 620,
      headSha: sha,
      source: "poll",
    });
    const originalIdentity = { ...identity, reviewConfigId: originalConfig, policyDigest: originalPolicy.policyDigest };
    const recordPassed = (observationIdentity: typeof originalIdentity) => {
      repositories.recordCiAndEnqueue(
        repository.id,
        620,
        sha,
        "PASSED",
        undefined,
        observationIdentity,
        false,
        false,
        0,
        undefined,
        freshCiPolicy(observationIdentity.reviewConfigId, observationIdentity.policyDigest),
      );
      confirmDashboardHead(repositories, 620, sha);
    };
    recordPassed(originalIdentity);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciStatus: "PASSED",
      ciRunning: false,
    });

    repositories.upsertRepository({ ...nextPolicy, reviewConfigId: nextConfig });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
      headSha: sha,
    });
    // An old-policy observation arriving after the update is still old-policy evidence.
    recordPassed(originalIdentity);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
    });

    recordPassed({ ...originalIdentity, reviewConfigId: nextConfig });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciStatus: "PASSED",
      ciRunning: false,
    });
  } finally {
    database.close();
  }
});
test("unknown latest CI provenance cannot reuse older authorized evidence", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 621,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      621,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy(),
    );
    confirmDashboardHead(repositories, 621, sha);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 621)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciRunning: false,
    });
    for (const status of ["PASSED", "FAILED", "PENDING"] as const) {
      repositories.recordCiSnapshot(repository.id, 621, sha, status);
      expect(cards(repositories).find((card) => card.pullRequestNumber === 621)).toMatchObject({
        kind: "REQUESTED_AWAITING_CI",
        ciRunning: false,
      });
    }
  } finally {
    database.close();
  }
});

test("controller policy changes require both observation policy identities to match", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("c");
    const oldDigest = "f".repeat(64);
    const currentDigest = "1".repeat(64);
    repositories.upsertRepository({ ...repository, policyDigest: oldDigest });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 622,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      622,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy(reviewConfigId, oldDigest),
    );
    confirmDashboardHead(repositories, 622, sha);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)?.kind).toBe(
      "REQUESTED_AWAITING_ADMISSION",
    );
    repositories.upsertRepository({ ...repository, policyDigest: currentDigest });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
    });
    repositories.recordCiSnapshot(repository.id, 622, sha, "PASSED", undefined, false, undefined, { reviewConfigId });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)?.kind).toBe("REQUESTED_AWAITING_CI");
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      622,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy(reviewConfigId, currentDigest),
    );
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciStatus: "PASSED",
      ciRunning: false,
    });
  } finally {
    database.close();
  }
});

test("a fresh policy-bound observation updates readiness and the CI change timestamp", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("e");
    const requestedAt = "2026-08-20T00:00:00.000Z";
    const firstObservedAt = "2026-08-20T00:01:00.000Z";
    const nextObservedAt = "2026-08-20T00:02:00.000Z";
    const nextConfig = "1".repeat(64);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 624,
      headSha: sha,
      requestedAt,
      source: "poll",
    });
    database.sqlite.query("UPDATE review_requests SET observed_at = ?").run(requestedAt);
    const first = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      624,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy(),
    );
    confirmDashboardHead(repositories, 624, sha);
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(firstObservedAt, first);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 624)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      updatedAt: firstObservedAt,
    });
    repositories.upsertRepository({ ...repository, reviewConfigId: nextConfig });
    const next = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      624,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy(nextConfig),
    );
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(nextObservedAt, next);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 624)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      updatedAt: nextObservedAt,
    });
  } finally {
    database.close();
  }
});

test("late old-policy CI keeps queued controls and deferral history without claiming readiness", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("d");
    const { queued, claimed } = queueAutomaticClaim(database, repositories, 623, sha);
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken!, completion("review_session_stale"), retryNotBefore),
    ).toBeTrue();
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      623,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy("1".repeat(64), gjcReviewPolicyDigest()),
    );
    confirmDashboardHead(repositories, 623, sha);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 623)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      cancellable: true,
      retryNotBefore,
      gate: { kind: "RETRYING", tag: "RETRYING", copy: "Runs again after its retry time.", retryNotBefore },
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false },
    });
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      623,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      freshCiPolicy(reviewConfigId, gjcReviewPolicyDigest()),
    );
    expect(cards(repositories).find((card) => card.pullRequestNumber === 623)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      retryNotBefore,
      gate: { kind: "RETRYING", tag: "RETRYING", copy: "Runs again after its retry time.", retryNotBefore },
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
    });
    const before = repositories.dashboardStatus();
    const beforeCard = before.cards.find((card) => card.pullRequestNumber === 623);
    expect(beforeCard).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: queued.id, retryable: true });
    expect(repositories.operatorRetryDisposition(queued.id).outcome).toBe("retryable");
    app.client.drawCards(before);
    const beforeRendered = overviewCard(app.document, "https://github.com/acme/cards/pull/623");
    expect(beforeRendered.querySelector('[aria-label^="Stop review"]')).not.toBeNull();
    expect(beforeRendered.querySelector('[aria-label^="Retry review"]')).not.toBeNull();
    expect(beforeRendered.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
    recordCurrentCiSnapshot(repositories, repository.id, 623, sha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: gjcReviewPolicyDigest(),
      displayCiObservedAt: new Date().toISOString(),
    });
    const confirmed = repositories.captureDashboardHeadRead(repository.id, 623);
    expect(repositories.commitDashboardHeadRead(repository.id, 623, confirmed, sha)).toBe(true);
    const status = repositories.dashboardStatus();
    expect(status.cards.find((card) => card.pullRequestNumber === 623)).toMatchObject({
      kind: "QUEUED",
      lane: "Inactive",
      jobId: queued.id,
      cancellable: true,
      retryable: true,
      retryNotBefore,
      gate: { kind: "RETRYING", retryNotBefore },
      ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    });
    // The retry deferral keeps its own gate; failed CI does not replace it with a wait reason.
    expect(status.cards.find((card) => card.pullRequestNumber === 623)).not.toHaveProperty("waitReason");
    app.client.drawCards(status);
    const rendered = overviewCard(app.document, "https://github.com/acme/cards/pull/623");
    expect(rendered.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
    expect(rendered.querySelector(".badge")?.textContent).toBe("CI failed");
    expect(rendered.textContent).toContain("Retry after");
    expect(rendered.querySelector('[aria-label^="Stop review"]')).not.toBeNull();
    expect(rendered.querySelector('[aria-label^="Retry review"]')).not.toBeNull();
    expect(rendered.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
    expect(repositories.operatorRetryDisposition(queued.id).outcome).toBe("retryable");
    expect(
      database.sqlite
        .query<{ completion_code: string; state: string }, [string]>(
          "SELECT completion_code, state FROM review_jobs WHERE id = ?",
        )
        .get(queued.id),
    ).toEqual({ completion_code: "review_session_stale", state: "QUEUED" });
  } finally {
    database.close();
  }
});

test("only a deferral that waits out a GitHub rate limit reads RATE LIMITED; any other re-run reads RETRYING", () => {
  const { database, repositories } = fixture();
  try {
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    const deferrals: Array<[string, Record<string, unknown>]> = [
      [
        "github_rate_limited",
        { kind: "RATE_LIMITED", tag: "RATE LIMITED", copy: "Retry deferred by the controller.", retryNotBefore },
      ],
      [
        "github_identity_unavailable",
        { kind: "RATE_LIMITED", tag: "RATE LIMITED", copy: "Retry deferred by the controller.", retryNotBefore },
      ],
      [
        "review_session_stale",
        { kind: "RETRYING", tag: "RETRYING", copy: "Runs again after its retry time.", retryNotBefore },
      ],
      [
        "review_analysis_failed",
        { kind: "RETRYING", tag: "RETRYING", copy: "Runs again after its retry time.", retryNotBefore },
      ],
      [
        "github_unavailable",
        { kind: "RETRYING", tag: "RETRYING", copy: "Runs again after its retry time.", retryNotBefore },
      ],
    ];
    for (const [index, [code, gate]] of deferrals.entries()) {
      const pullRequestNumber = 640 + index;
      const { queued, claimed } = queueAutomaticClaim(database, repositories, pullRequestNumber, head(String(index)));
      expect(repositories.deferReviewJob(queued.id, claimed.claimToken!, completion(code), retryNotBefore)).toBeTrue();
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        lane: "Queued",
        jobId: queued.id,
        gate,
        tag: gate.tag,
        copy: gate.copy,
        retryNotBefore,
      });
    }
  } finally {
    database.close();
  }
});

function queueAutomaticJob(
  database: ParangDatabase,
  repositories: Repositories,
  pullRequestNumber: number,
  sha: string,
  requirePassedCi = true,
) {
  repositories.upsertRepository({ ...repository, requirePassedCi, policyDigest: gjcReviewPolicyDigest() });
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber,
    headSha: sha,
    source: "poll",
    requestedAt: new Date().toISOString(),
  });
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    pullRequestNumber,
    sha,
    "PASSED",
    undefined,
    identity,
    false,
    false,
    0,
    undefined,
    passingCiPolicy,
  );
  database.sqlite
    .query(
      "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
    )
    .run(
      repository.id,
      pullRequestNumber,
      sha,
      baseSha,
      identity.observedDescriptionDigest,
      identity.projectionDigest,
      new Date().toISOString(),
    );
  if (!queued) throw new Error("expected an exact-head automatic job");
  return queued;
}
function queueAutomaticClaim(
  database: ParangDatabase,
  repositories: Repositories,
  pullRequestNumber: number,
  sha: string,
) {
  const queued = queueAutomaticJob(database, repositories, pullRequestNumber, sha);
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("expected an exact-head automatic claim");
  return { queued, claimed };
}

test("Overview shows only the exact current reserved placement across a Local to SSH retry", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const number = 624;
    const pullRequestUrl = `https://github.com/acme/cards/pull/${number}`;
    const rendered = () => overviewCard(app.document, pullRequestUrl);
    const { claimed } = queueAutomaticClaim(database, repositories, number, head("a"));
    if (!claimed.claimToken) throw new Error("expected Local claim");
    const store = repositories.computeEnvironments;
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === number);
    expect(store.listReservations("local")).toMatchObject([
      { claimToken: claimed.claimToken, state: "RESERVED", startedAt: null },
    ]);
    expect(card()).toMatchObject({
      kind: "RUNNING",
      jobId: claimed.id,
      environmentLabel: "Local",
      cancellation: { kind: "execution", attempt: 1 },
    });
    app.client.drawCards(repositories.dashboardStatus());
    expect(rendered().querySelector(".card-state .card-environment")?.textContent).toBe("Local");

    // A controller retry can leave the old physical slot unresolved while it owns no current claim.
    const dispatchDigest = "a".repeat(64);
    expect(
      store.transitionReservation(claimed.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: dispatchDigest }),
    ).toBeTrue();
    expect(store.transitionReservation(claimed.claimToken, "DISPATCHING", "UNRESOLVED")).toBeTrue();
    expect(
      repositories.requeueInterruptedReviewJob(claimed.id, claimed.claimToken, { code: "interrupted" }),
    ).toBeTrue();
    expect(card()).toMatchObject({ kind: "QUEUED", jobId: claimed.id });
    expect(card()).not.toHaveProperty("environmentLabel");

    const host = "private-ssh-placement.test";
    const ssh = store.add({ label: "snowin-wsl", priority: 1, connection: { host } });
    const encoded = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 1)]);
    const key = {
      publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
      fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
    };
    expect(store.recordHostKeyCandidate(ssh.id, ssh.revision, key)).toBeTrue();
    const approved = store.approveHostKey(ssh.id, ssh.revision, key.fingerprint);
    const agentId = "private-ssh-agent";
    expect(
      store.recordObservation(ssh.id, {
        configurationRevision: approved.revision,
        agentId,
        agentIncarnation: "test-ssh-incarnation",
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBeTrue();

    const replacement = repositories.claimNextReviewJob();
    if (!replacement?.claimToken) throw new Error("expected SSH replacement claim");
    expect(replacement).toMatchObject({ id: claimed.id, environmentId: ssh.id });
    expect(replacement.claimToken).not.toBe(claimed.claimToken);
    expect(store.listReservations("local")[0]).toMatchObject({ state: "UNRESOLVED" });
    expect(store.listReservations(ssh.id)).toMatchObject([
      { claimToken: replacement.claimToken, state: "RESERVED", startedAt: null },
    ]);
    const current = { kind: "RUNNING", jobId: claimed.id, cancellation: { kind: "execution", attempt: 2 } };
    expect(card()).toMatchObject({ ...current, environmentLabel: "snowin-wsl" });

    // A detached higher attempt and an offline new registry revision cannot change the exact placement ID.
    database.sqlite.query("UPDATE review_runs SET attempt = 99 WHERE id = ?").run(claimed.claimToken);
    const label = `snowin-wsl-${"x".repeat(180)}`;
    expect(store.update(ssh.id, approved.revision, { label, enabled: false }).onlineLanes).toBe(0);
    const handler = createDashboardHandler({
      controls: {
        status: () => repositories.dashboardStatus(),
        setPriority: () => "updated",
        cancel: async () => "cancelled",
        dismissMerged: () => "dismissed",
      },
    });
    const response = await handler(new Request("http://localhost/dashboard/api/status"));
    expect(response.status).toBe(200);
    const body = await response.text();
    const status = JSON.parse(body) as ReturnType<Repositories["dashboardStatus"]>;
    const publicCard = status.cards.find((candidate) => candidate.pullRequestNumber === number);
    expect(publicCard).toMatchObject({ ...current, environmentLabel: label });
    for (const field of ["environmentId", "claimToken", "configuration", "descriptorDigest", "connection", "agentId"]) {
      expect(publicCard).not.toHaveProperty(field);
    }
    for (const secret of [ssh.id, host, agentId, claimed.claimToken, replacement.claimToken, dispatchDigest]) {
      expect(body).not.toContain(secret);
    }
    app.client.drawCards(status);
    expect(rendered().querySelector(".card-state .badge")?.textContent).toBe("Preparing");
    expect(rendered().querySelector(".card-state .card-environment")?.textContent).toBe(label);

    // A released or absent current reservation must not borrow the older unresolved Local slot.
    expect(store.releaseReservation(replacement.claimToken, "not_dispatched")).toBeTrue();
    expect(card()).toMatchObject(current);
    expect(card()).not.toHaveProperty("environmentLabel");
    database.sqlite
      .query("DELETE FROM compute_environment_reservations WHERE claim_token = ?")
      .run(replacement.claimToken);
    expect(card()).toMatchObject(current);
    expect(card()).not.toHaveProperty("environmentLabel");
    app.client.drawCards(repositories.dashboardStatus());
    expect(rendered().querySelector(".card-environment")).toBeNull();
  } finally {
    database.close();
  }
});

/** #376 display-only phase of a card, read without widening the typed projection. */
function phaseOf(card: DashboardCard | undefined): unknown {
  return card === undefined ? undefined : (card as DashboardCard & { readonly phase?: unknown }).phase;
}
/** Everything the phase must not change: kind, tag, lane, actions, placement and timestamps. */
function withoutPhase(card: DashboardCard | undefined): Record<string, unknown> {
  if (card === undefined) throw new Error("Expected a dashboard card");
  const { phase: _phase, ...rest } = card as DashboardCard & { readonly phase?: unknown };
  return rest;
}
function renderedPhase(
  app: Awaited<ReturnType<typeof createDashboardApp>>,
  repositories: Repositories,
  pullRequestUrl: string,
) {
  app.client.drawCards(repositories.dashboardStatus());
  const rendered = overviewCard(app.document, pullRequestUrl);
  const badges = [...rendered.querySelectorAll(".card-state .badge")];
  return {
    lane: rendered.closest(".lane")?.querySelector("h3")?.textContent,
    badges: badges.map((badge) => badge.textContent),
    tones: badges.flatMap((badge) =>
      (badge.getAttribute("class") ?? "").split(/\s+/).filter((name) => name.startsWith("tone-")),
    ),
    environment: rendered.querySelector(".card-state .card-environment")?.textContent ?? null,
    stop: rendered.querySelector('[aria-label^="Stop review"]') !== null,
  };
}
/** Text a screen reader can reach on the card besides the phase badge itself. */
function accessibleDetail(rendered: Element): string {
  const badge = rendered.querySelector(".card-state .badge")?.textContent ?? "";
  const labelled = [rendered, ...rendered.querySelectorAll("[aria-label], [title]")].flatMap((node) => [
    node.getAttribute("aria-label") ?? "",
    node.getAttribute("title") ?? "",
  ]);
  return [(rendered.textContent ?? "").replace(badge, ""), ...labelled].join("\n");
}
/**
 * Rendered text a sighted keyboard or touch user sees on the card besides the phase
 * badges: screen-reader-only, hidden, and attribute-only (`title`, `aria-label`) text
 * does not count, whatever element carries the visible text.
 */
function visibleDetail(rendered: Element): string {
  const visuallyHidden = (element: Element): boolean => {
    if (element.hasAttribute("hidden")) return true;
    if (
      /(^|\s)(sr-only|visually-hidden|screen-reader-only|screen-reader-text)(\s|$)/.test(
        element.getAttribute("class") ?? "",
      )
    )
      return true;
    const style = (element.getAttribute("style") ?? "").replace(/\s+/g, "").toLowerCase();
    return /display:none|visibility:hidden|clip:rect\(0/.test(style);
  };
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (visuallyHidden(element)) return;
    if (element.matches(".card-state .badge")) return;
    for (const child of element.childNodes) walk(child);
  };
  walk(rendered);
  return parts.join(" ");
}
function readySsh(repositories: Repositories, label: string, laneLimit: number) {
  const store = repositories.computeEnvironments;
  const ssh = store.add({ label, priority: 1, laneLimit, connection: { host: `${label}.test` } });
  const encoded = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 2)]);
  const key = {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
  expect(store.recordHostKeyCandidate(ssh.id, ssh.revision, key)).toBeTrue();
  const approved = store.approveHostKey(ssh.id, ssh.revision, key.fingerprint);
  expect(
    store.recordObservation(ssh.id, {
      configurationRevision: approved.revision,
      agentIncarnation: `${label}-incarnation`,
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  ).toBeTrue();
  return approved;
}

test("#376 a Local card stays Preparing through claim, dispatch custody and result handoff and is Finalizing on its own result", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const number = 761;
    const pullRequestUrl = `https://github.com/acme/cards/pull/${number}`;
    const { claimed } = queueAutomaticClaim(database, repositories, number, head("a"));
    const claimToken = claimed.claimToken!;
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === number);
    const baseline = withoutPhase(card());
    expect(baseline).toMatchObject({
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      jobId: claimed.id,
      environmentLabel: "Local",
      cancellation: { kind: "execution", attempt: 1 },
    });
    expect(phaseOf(card())).toBe("Preparing");
    const preparing = renderedPhase(app, repositories, pullRequestUrl);
    expect(preparing).toMatchObject({
      lane: "In progress",
      badges: ["Preparing"],
      tones: ["tone-warn"],
      environment: "Local",
    });

    // The Local dispatch fence writes started_at before any checkout: custody, not analysis.
    expect(repositories.reserveLocalExecution(claimed.id, claimToken, "a".repeat(64))).toBeTrue();
    expect(repositories.computeEnvironments.listReservations("local")).toMatchObject([
      { claimToken, state: "RUNNING", startedAt: expect.any(String) },
    ]);
    expect(phaseOf(card())).toBe("Preparing");
    // The result producer is registered before the worktree exists.
    expect(repositories.openLocalResultHandoff(claimed.id, claimToken)).toBeTrue();
    expect(phaseOf(card())).toBe("Preparing");
    expect(withoutPhase(card())).toEqual(baseline);
    expect(renderedPhase(app, repositories, pullRequestUrl)).toEqual(preparing);

    // A skipped In progress is not invented: the exact attempt's RESULT finalizes it.
    expect(repositories.recordLocalResult(claimed.id, claimToken)).toBeTrue();
    expect(phaseOf(card())).toBe("Finalizing");
    expect(withoutPhase(card())).toEqual(baseline);
    expect(renderedPhase(app, repositories, pullRequestUrl)).toEqual({
      ...preparing,
      badges: ["Finalizing"],
      tones: ["tone-ok"],
    });

    // Releasing the lane neither proves nor revokes the recorded result.
    expect(repositories.computeEnvironments.releaseLocalReservationUnlessChecking(claimToken)).toBeTrue();
    expect(card()).toMatchObject({
      kind: "RUNNING",
      jobId: claimed.id,
      cancellation: { kind: "execution", attempt: 1 },
    });
    expect(phaseOf(card())).toBe("Finalizing");

    const handler = createDashboardHandler({
      controls: {
        status: () => repositories.dashboardStatus(),
        setPriority: () => "updated",
        cancel: async () => "cancelled",
        dismissMerged: () => "dismissed",
      },
    });
    const response = await handler(new Request("http://localhost/dashboard/api/status"));
    const status = JSON.parse(await response.text()) as ReturnType<Repositories["dashboardStatus"]>;
    expect(status.cards.find((candidate) => candidate.pullRequestNumber === number)).toMatchObject({
      kind: "RUNNING",
      phase: "Finalizing",
    });
  } finally {
    database.close();
  }
});

test("#376 an SSH card is In progress only after authenticated start, keeps it through transport loss and resets for a new attempt", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    setLocalLaneLimit(repositories, 0);
    const ssh = readySsh(repositories, "snowin-wsl", 2);
    const store = repositories.computeEnvironments;
    const number = 762;
    const pullRequestUrl = `https://github.com/acme/cards/pull/${number}`;
    const { claimed } = queueAutomaticClaim(database, repositories, number, head("a"));
    const first = claimed.claimToken!;
    expect(claimed.environmentId).toBe(ssh.id);
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === number);
    const baseline = withoutPhase(card());
    expect(baseline).toMatchObject({
      kind: "RUNNING",
      jobId: claimed.id,
      environmentLabel: "snowin-wsl",
      cancellation: { kind: "execution", attempt: 1 },
    });
    expect(phaseOf(card())).toBe("Preparing");
    const preparing = renderedPhase(app, repositories, pullRequestUrl);
    expect(preparing).toMatchObject({ badges: ["Preparing"], tones: ["tone-warn"], environment: "snowin-wsl" });

    // Descriptor dispatch is still preparation; the start ACK is execution admission.
    expect(
      store.transitionReservation(first, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
    ).toBeTrue();
    expect(phaseOf(card())).toBe("Preparing");
    expect(store.transitionReservation(first, "DISPATCHING", "RUNNING")).toBeTrue();
    expect(phaseOf(card())).toBe("In progress");
    expect(withoutPhase(card())).toEqual(baseline);
    expect(renderedPhase(app, repositories, pullRequestUrl)).toEqual({
      ...preparing,
      badges: ["In progress"],
      tones: ["tone-info"],
    });

    // EOF/reconnect proves neither a result nor lost execution for the same attempt.
    expect(store.transitionReservation(first, "RUNNING", "UNRESOLVED")).toBeTrue();
    expect(phaseOf(card())).toBe("In progress");

    expect(repositories.requeueInterruptedReviewJob(claimed.id, first, { code: "interrupted" })).toBeTrue();
    expect(card()).toMatchObject({ kind: "QUEUED", jobId: claimed.id });
    expect(card()).not.toHaveProperty("phase");

    const replacement = repositories.claimNextReviewJob();
    if (!replacement?.claimToken) throw new Error("expected a new SSH attempt");
    const second = replacement.claimToken;
    expect(replacement).toMatchObject({ id: claimed.id, environmentId: ssh.id });
    expect(second).not.toBe(first);
    expect(card()).toMatchObject({ kind: "RUNNING", cancellation: { kind: "execution", attempt: 2 } });
    // A new attempt never borrows the previous attempt's start, even when it arrives late.
    expect(phaseOf(card())).toBe("Preparing");
    expect(store.transitionReservation(first, "UNRESOLVED", "RUNNING")).toBeTrue();
    expect(phaseOf(card())).toBe("Preparing");
    expect(renderedPhase(app, repositories, pullRequestUrl)).toMatchObject({
      badges: ["Preparing"],
      tones: ["tone-warn"],
      environment: "snowin-wsl",
    });

    expect(
      store.transitionReservation(second, "RESERVED", "DISPATCHING", { descriptorDigest: "b".repeat(64) }),
    ).toBeTrue();
    expect(phaseOf(card())).toBe("Preparing");
    expect(store.transitionReservation(second, "DISPATCHING", "RUNNING")).toBeTrue();
    expect(phaseOf(card())).toBe("In progress");
    // A verified drain releases the slot, but the attempt still has no result.
    expect(store.releaseReservation(second, "drained")).toBeTrue();
    expect(card()).toMatchObject({ kind: "RUNNING", jobId: claimed.id });
    expect(phaseOf(card())).toBe("In progress");
  } finally {
    database.close();
  }
});

test("#376 a legacy Running card with no placement evidence keeps the generic blue In progress", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const number = 763;
    const { claimed } = queueAutomaticClaim(database, repositories, number, head("a"));
    if (!claimed.claimToken) throw new Error("Missing attempt identity");
    database.sqlite.query("UPDATE review_runs SET environment_id = NULL WHERE id = ?").run(claimed.claimToken);
    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === number);
    expect(card).toMatchObject({ kind: "RUNNING", jobId: claimed.id });
    expect(card).not.toHaveProperty("phase");
    expect(renderedPhase(app, repositories, `https://github.com/acme/cards/pull/${number}`)).toMatchObject({
      badges: ["In progress"],
      tones: ["tone-info"],
    });
  } finally {
    database.close();
  }
});

test.each([
  ["evidence epoch", "UPDATE review_runs SET evidence_epoch = 'different' WHERE id = ?"],
  ["request epoch", "UPDATE review_runs SET request_epoch = 'different' WHERE id = ?"],
  ["CI fingerprint", "UPDATE review_runs SET ci_fingerprint = 'different' WHERE id = ?"],
  ["legacy run without an environment", "UPDATE review_runs SET environment_id = NULL WHERE id = ?"],
  [
    "physical environment mismatch",
    "UPDATE compute_environment_reservations SET environment_id = ?1 WHERE claim_token = ?2",
  ],
  ["physical job mismatch", "UPDATE compute_environment_reservations SET job_id = ?1 WHERE claim_token = ?2"],
] as const)("a Running card omits placement for %s", (scenario, change) => {
  const { database, repositories } = fixture();
  try {
    const number = 625;
    const { claimed } = queueAutomaticClaim(database, repositories, number, head("a"));
    if (!claimed.claimToken) throw new Error("expected current claim");
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === number);
    expect(card()).toMatchObject({ kind: "RUNNING", jobId: claimed.id, environmentLabel: "Local" });
    const parameters =
      scenario === "physical environment mismatch"
        ? [repositories.computeEnvironments.add({ label: "Other", connection: { host: "other.test" } }).id]
        : scenario === "physical job mismatch"
          ? [queueAutomaticJob(database, repositories, 626, head("c")).id]
          : [];
    expect(database.sqlite.query(change).run(...parameters, claimed.claimToken).changes).toBe(1);
    expect(card()).toMatchObject({ kind: "RUNNING", jobId: claimed.id });
    expect(card()).not.toHaveProperty("environmentLabel");
  } finally {
    database.close();
  }
});

function publicationIdentity(
  pullRequestNumber: number,
  headSha: string,
  evidenceDigit: string,
  verdict: "APPROVED" | "CHANGES_REQUESTED" = "APPROVED",
): PublicationIntentV2Identity {
  return {
    channel: "ci_failure",
    repositoryId: repository.id,
    pullRequestNumber,
    headSha,
    baseSha,
    verdict,
    evidenceEpoch: evidenceDigit.repeat(64),
    reviewConfigId,
    policyDigest: gjcReviewPolicyDigest(),
    observedDescriptionDigest: identity.observedDescriptionDigest,
    projectionDigest: identity.projectionDigest,
    descriptionSnapshotKey: `description-${pullRequestNumber}-${evidenceDigit}`,
  };
}
function materialize(repositories: Repositories, publicationIdentity: PublicationIntentV2Identity, label: string) {
  const body = `${label}\n${publicationMarkerV2(publicationIdentity)}`;
  return {
    body,
    action: repositories.materializePublicationIntentV2({
      ...publicationIdentity,
      body,
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
    }),
  };
}
function setPublicationState(
  database: ParangDatabase,
  publication: ReturnType<typeof materialize>["action"],
  state: "AMBIGUOUS" | "CONFIRMED",
  target = "formal_review",
): void {
  const timestamp = new Date().toISOString();
  database.sqlite
    .query(
      "UPDATE review_publication_intents SET state = ?, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE NULL END, updated_at = ? WHERE id = ? AND identity_digest = ?",
    )
    .run(
      state === "CONFIRMED" ? "CONFIRMED" : "ACTIVE",
      state,
      timestamp,
      timestamp,
      publication.intentId,
      publication.identityDigest,
    );
  database.sqlite
    .query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ? AND publication_target IS NULL")
    .run(publication.actionId);
  database.sqlite
    .query(
      "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = ?, publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ? AND publication_target IS NULL",
    )
    .run(target, timestamp, publication.actionId);
  database.sqlite
    .query(
      "UPDATE action_reservations SET state = ?, publication_target = ?, post_fenced_at = ?, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE NULL END, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
    )
    .run(
      state,
      target,
      timestamp,
      state,
      timestamp,
      timestamp,
      publication.actionId,
      publication.intentId,
      publication.identityDigest,
    );
}
/** A native review publication of a fresh claim's exact head and epoch, bound to that claim. */
function boundReviewPublication(repositories: Repositories, pullRequestNumber: number, sha: string) {
  expect(
    repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, sha, "PASSED", undefined, identity),
  ).not.toBeNull();
  const claimed = repositories.claimNextReviewJob();
  if (claimed?.pullRequestNumber !== pullRequestNumber || !claimed.claimToken || !claimed.evidenceEpoch)
    throw new Error(`expected a current claim for #${pullRequestNumber}`);
  const reviewIdentity: PublicationIntentV2Identity = {
    channel: "review",
    repositoryId: repository.id,
    pullRequestNumber,
    headSha: sha,
    baseSha,
    verdict: "APPROVED",
    evidenceEpoch: claimed.evidenceEpoch,
    ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
    ...(claimed.ciFingerprint === undefined ? {} : { ciFingerprint: claimed.ciFingerprint }),
    reviewConfigId,
    policyDigest: repository.policyDigest,
    observedDescriptionDigest: identity.observedDescriptionDigest,
    projectionDigest: identity.projectionDigest,
    descriptionSnapshotKey: makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      observedDescriptionDigest: identity.observedDescriptionDigest,
    }),
  };
  const body = `## Verdict\n\n**APPROVED**\n\nNo blocking findings.\n\nparang @parang-reviewer\n\n${publicationMarkerV2(reviewIdentity)}`;
  const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
  const action = repositories.materializePublicationIntentV2({
    ...reviewIdentity,
    body,
    publisherUserId: "12345",
    publisherLogin: "parang-reviewer",
    publisherHost: "github.com",
    nativeAuthority: {
      jobId: claimed.id,
      jobClaimToken: claimed.claimToken,
      sourceSnapshotDigest: sha256("source snapshot"),
      acceptedSynthesisDigest: sha256("accepted synthesis"),
      bodyDigest: sha256(body),
    },
  });
  return { claimed, action };
}

test("dashboard emits one queued CI-running card for a deferred row", async () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: sha,
      source: "poll",
    });
    const job = repositories.recordCiAndEnqueue(repository.id, 7, sha, "PASSED", undefined, identity);
    expect(job).not.toBeNull();
    await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { code: "review_session_stale" },
      completion: completion("review_session_stale"),
    }));
    const projected = cards(repositories).filter(
      (card) => card.repositoryId === repository.id && card.pullRequestNumber === 7,
    );
    expect(projected).toHaveLength(1);
    expect(repositories.dashboardStatus().jobs.filter((candidate) => candidate.id === job!.id)).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "REQUESTED_AWAITING_ADMISSION", tag: "CI OBSERVED" });
  } finally {
    database.close();
  }
});

test("fresh queued CI overrides historical-free gates, while optional and manual reviews retain admission", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("c");
    const queued = queueAutomaticJob(database, repositories, 610, sha);
    recordCurrentCiSnapshot(repositories, repository.id, 610, sha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: gjcReviewPolicyDigest(),
      displayCiObservedAt: new Date().toISOString(),
    });
    const confirmed = repositories.captureDashboardHeadRead(repository.id, 610);
    expect(repositories.commitDashboardHeadRead(repository.id, 610, confirmed, sha)).toBe(true);
    // #370: settled failed required CI is the only obstacle, so it is the named CI FAILED gate.
    expect(cards(repositories).find((card) => card.pullRequestNumber === 610)).toMatchObject({
      kind: "QUEUED",
      lane: "Inactive",
      jobId: queued.id,
      gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: CI_FAILED_COPY },
      ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    });

    repositories.upsertRepository({ ...repository, requirePassedCi: false, policyDigest: gjcReviewPolicyDigest() });
    const optionalSha = head("d");
    const optionalJob = queueAutomaticJob(database, repositories, 611, optionalSha, false);
    recordCurrentCiSnapshot(repositories, repository.id, 611, optionalSha, "CANCELLED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: gjcReviewPolicyDigest(),
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 611)).toMatchObject({
      kind: "QUEUED",
      lane: "Queued",
      jobId: optionalJob.id,
      ciObservation: { status: "CANCELLED", running: false, requirePassedCi: false, policyCurrent: true },
    });

    repositories.upsertRepository({ ...repository, requirePassedCi: true, policyDigest: gjcReviewPolicyDigest() });
    const manualSha = head("e");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 612, manualSha, "PASSED");
    const manualJob = repositories.enqueueReviewForPassedHead(
      repository.id,
      612,
      manualSha,
      { ...identity, policyDigest: gjcReviewPolicyDigest() },
      snapshotId,
      true,
      0,
      "manual",
    );
    expect(manualJob).not.toBeNull();
    recordCurrentCiSnapshot(repositories, repository.id, 612, manualSha, "PENDING", undefined, true);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 612)).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "NONE" },
      ciBypass: true,
    });
    const beforeFailure = repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 612)!;
    expect(beforeFailure).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: manualJob!.id, ciBypass: true });
    const actions = (card: DashboardCard) => ({
      jobId: card.jobId,
      cancellable: card.cancellable,
      cancellation: card.cancellation,
      retryable: card.retryable,
      unresolvedPost: card.unresolvedPost,
    });
    const retryBefore = repositories.operatorRetryDisposition(manualJob!.id);
    recordCurrentCiSnapshot(repositories, repository.id, 612, manualSha, "FAILED");
    const status = repositories.dashboardStatus();
    const manualCard = status.cards.find((card) => card.pullRequestNumber === 612)!;
    expect(manualCard).toMatchObject({ kind: "QUEUED", lane: "Queued", ciBypass: true });
    expect(manualCard).not.toHaveProperty("ciObservation");
    expect(actions(manualCard)).toEqual(actions(beforeFailure));
    expect(repositories.operatorRetryDisposition(manualJob!.id)).toEqual(retryBefore);
    app.client.drawCards({ ...status, cards: [manualCard] });
    const rendered = overviewCard(app.document, "https://github.com/acme/cards/pull/612");
    expect(rendered.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
    expect(rendered.querySelector(".badge")?.textContent).toBe("Ready");
    expect(rendered.querySelector('[aria-label^="Stop review"]')).not.toBeNull();
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
        .get(manualJob!.id)?.state,
    ).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test("manual queued readiness requires current policy identity and re-admission", () => {
  for (const [index, hasFreshSnapshot] of [false, true].entries()) {
    const { database, repositories } = fixture();
    try {
      const pullRequestNumber = 614 + index;
      const sha = head(index === 0 ? "6" : "7");
      const originalDigest = "f".repeat(64);
      const currentDigest = "1".repeat(64);
      repositories.upsertRepository({ ...repository, policyDigest: originalDigest });
      setLocalLaneLimit(repositories, 0);
      const originalSnapshot = recordCurrentCiSnapshot(
        repositories,
        repository.id,
        pullRequestNumber,
        sha,
        "PASSED",
        undefined,
        false,
        undefined,
        { reviewConfigId, policyDigest: originalDigest },
      );
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        pullRequestNumber,
        sha,
        { ...identity, policyDigest: originalDigest },
        originalSnapshot,
        true,
        0,
        "manual",
      );
      if (!queued) throw new Error("expected an initially current manual queue");
      expect(
        database.sqlite
          .query<{ count: number }, [string, number]>(
            "SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
          )
          .get(repository.id, pullRequestNumber)?.count,
      ).toBe(0);
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        jobId: queued.id,
        ciBypass: true,
      });
      expect(repositories.claimNextReviewJob()).toBeNull();

      repositories.upsertRepository({ ...repository, policyDigest: currentDigest });
      setLocalLaneLimit(repositories, 1);
      let currentSnapshot: string | undefined;
      if (hasFreshSnapshot)
        currentSnapshot = recordCurrentCiSnapshot(
          repositories,
          repository.id,
          pullRequestNumber,
          sha,
          "PASSED",
          undefined,
          false,
          undefined,
          { reviewConfigId, policyDigest: currentDigest },
        );

      const expectStaleAuthority = () => {
        const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber);
        expect(card).toMatchObject({ kind: "QUEUED", jobId: queued.id, gate: { kind: "NONE" } });
        expect(card).not.toHaveProperty("ciBypass");
        expect(card).not.toHaveProperty("ciObservation");
        expect(repositories.claimNextReviewJob()).toBeNull();
      };
      expectStaleAuthority();

      currentSnapshot ??= recordCurrentCiSnapshot(
        repositories,
        repository.id,
        pullRequestNumber,
        sha,
        "PASSED",
        undefined,
        false,
        undefined,
        { reviewConfigId, policyDigest: currentDigest },
      );
      // A current-policy pass alone does not refresh the queued job's authority.
      expectStaleAuthority();

      const readmitted = repositories.enqueueReviewForPassedHead(
        repository.id,
        pullRequestNumber,
        sha,
        { ...identity, policyDigest: currentDigest },
        currentSnapshot,
        true,
        0,
        "manual",
      );
      expect(readmitted?.id).toBe(queued.id);
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        jobId: queued.id,
        ciBypass: true,
      });
      expect(repositories.claimNextReviewJob()?.id).toBe(queued.id);
    } finally {
      database.close();
    }
  }
});

test("deferred automatic publication cannot borrow a same-ID manual replacement epoch", async () => {
  const { database, repositories } = fixture();
  try {
    const pullRequestNumber = 629;
    const sha = head("9");
    const policyDigest = gjcReviewPolicyDigest();
    const policy = { ...repository, requiredCiChecks: ["Required check"], policyDigest };
    const currentReviewConfigId = policyReviewConfigId(policy, "github.com");
    repositories.upsertRepository({ ...policy, reviewConfigId: currentReviewConfigId });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      source: "poll",
    });
    const description = createDescriptionObservationV1({ title: "Automatic request", body: "Current description." });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const checks = ciRollupChecks("SUCCESS", [{ name: "Required check", state: "SUCCESS", bucket: "pass" }]);
    const authorizationFingerprint = ciAuthorizationFingerprint(policy, sha, baseSha, checks);
    const snapshotId = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      authorizationFingerprint,
      { reviewConfigId: currentReviewConfigId, policyDigest, ...passingCiProof },
    );
    const reviewIdentity = {
      baseSha,
      reviewConfigId: currentReviewConfigId,
      policyDigest,
      ciFingerprint: authorizationFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      reviewIdentity,
      snapshotId,
      false,
      0,
      "assignment",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected an exact automatic claim");
    const publication = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      reviewConfigId: currentReviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    } satisfies PublicationIntentV2Identity;
    const intent = materialize(repositories, publication, "retained automatic publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected exact automatic publication reservation");
    const publicationDeadline = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        publicationDeadline,
        "deferred while CI was running",
      ),
    ).toBeTrue();
    expect(
      repositories.deferReviewJob(
        queued.id,
        claimed.claimToken,
        completion("review_session_stale"),
        publicationDeadline,
      ),
    ).toBeTrue();
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);
    const runningSnapshot = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "PENDING",
      undefined,
      true,
      undefined,
      { reviewConfigId: currentReviewConfigId, policyDigest },
    );
    await Bun.sleep(5);
    const replacement = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      { ...reviewIdentity, requestEpoch: new Date(Date.now() + 1).toISOString() },
      runningSnapshot,
      true,
      50,
      "manual",
    );
    expect(replacement?.id).toBe(queued.id);
    expect(replacement?.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
    const replacementClaim = repositories.claimNextReviewJob();
    if (!replacement || !replacementClaim?.claimToken || !replacementClaim.evidenceEpoch)
      throw new Error("expected the replacement manual claim");
    expect(replacementClaim.id).toBe(queued.id);
    expect(replacementClaim.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
    const replacementDeadline = "2999-02-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(
        replacement.id,
        replacementClaim.claimToken,
        completion("review_session_stale"),
        replacementDeadline,
      ),
    ).toBeTrue();
    const retainedCard = () => cards(repositories).filter((card) => card.pullRequestNumber === pullRequestNumber);
    const beforeSettled = retainedCard();
    expect(beforeSettled).toHaveLength(1);
    await Bun.sleep(5);
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "FAILED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId: currentReviewConfigId,
        policyDigest,
      },
    );
    const projected = retainedCard();
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: "PUBLICATION_RETRYING",
      lane: "In progress",
      tag: "PUBLICATION RETRY",
      publicationState: "DEFERRED",
      evidenceEpoch: claimed.evidenceEpoch,
      retryNotBefore: publicationDeadline,
      cancellable: false,
    });
    for (const field of [
      "ciObservation",
      "ciBypass",
      "cancellation",
      "jobId",
      "priority",
      "retryable",
      "requestedAt",
      "gate",
    ])
      expect(projected[0]).not.toHaveProperty(field);
    expect(projected[0]?.updatedAt).toBe(beforeSettled[0]?.updatedAt);
    expect(projected[0]?.updatedAt).not.toBe(replacementClaim.requestedAt);
  } finally {
    database.close();
  }
});

test("ownerless pending automatic publications retain only fresh exact-head CI and current-policy evidence", async () => {
  const app = await createDashboardApp();
  const cases: readonly {
    readonly name: string;
    readonly status?: "PASSED" | "FAILED" | "CANCELLED" | "PENDING";
    readonly running?: boolean;
    readonly reviewConfigId?: string;
    readonly policyDigest?: string;
    readonly wrongHead?: boolean;
    readonly nearbyManual?: boolean;
    readonly lane?: "Queued" | "Inactive";
    readonly expected?: {
      readonly status: "PASSED" | "FAILED" | "CANCELLED" | "PENDING";
      readonly running: boolean;
      readonly requirePassedCi: boolean;
      readonly policyCurrent: boolean;
    };
  }[] = [
    {
      name: "running CI",
      status: "PENDING",
      running: true,
      expected: { status: "PENDING", running: true, requirePassedCi: true, policyCurrent: true },
    },
    {
      name: "required failed CI",
      status: "FAILED",
      running: false,
      lane: "Inactive",
      expected: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    },
    {
      name: "stale-policy passed CI",
      status: "PASSED",
      running: false,
      reviewConfigId: "1".repeat(64),
      policyDigest: "2".repeat(64),
      expected: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false },
    },
    { name: "missing CI" },
    {
      name: "ownerless action does not inherit a nearby manual bypass",
      status: "FAILED",
      running: false,
      nearbyManual: true,
      lane: "Inactive",
      expected: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    },
    { name: "latest CI is for another head", status: "PASSED", wrongHead: true },
    {
      name: "fresh passed CI",
      status: "PASSED",
      running: false,
      expected: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
    },
  ] as const;

  for (const [index, scenario] of cases.entries()) {
    const { database, repositories } = fixture();
    try {
      const pullRequestNumber = 614 + index;
      const sha = head(String(index + 1));
      const claimed =
        scenario.name === "missing CI"
          ? undefined
          : queueAutomaticClaim(database, repositories, pullRequestNumber, sha).claimed;
      if (claimed && (!claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint))
        throw new Error("expected exact automatic claim identity");
      const publication = {
        ...publicationIdentity(pullRequestNumber, sha, String(index + 1)),
        ...(claimed === undefined
          ? {}
          : {
              evidenceEpoch: claimed.evidenceEpoch!,
              requestEpoch: claimed.requestEpoch!,
              ciFingerprint: claimed.ciFingerprint!,
            }),
        descriptionSnapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha: sha,
          baseSha,
          observedDescriptionDigest: identity.observedDescriptionDigest,
        }),
      };
      const intent = materialize(repositories, publication, `ownerless automatic publication ${pullRequestNumber}`);
      expect(
        database.sqlite
          .query<{ owner_job_id: string | null; owner_job_epoch: string | null }, [string]>(
            "SELECT owner_job_id, owner_job_epoch FROM action_reservations WHERE id = ?",
          )
          .get(intent.action.actionId),
      ).toEqual({ owner_job_id: null, owner_job_epoch: null });

      if (claimed) repositories.cancelReviewJobById(claimed.id, "fixture_ownerless_publication");
      repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      if (scenario.name !== "missing CI") {
        if (scenario.status === undefined) throw new Error("expected a CI status");
        if (scenario.nearbyManual) {
          const manualSnapshotId = recordCurrentCiSnapshot(
            repositories,
            repository.id,
            pullRequestNumber,
            sha,
            "PASSED",
            undefined,
            false,
            undefined,
            { reviewConfigId, policyDigest: gjcReviewPolicyDigest() },
          );
          const nearbyManual = repositories.enqueueReviewForPassedHead(
            repository.id,
            pullRequestNumber,
            sha,
            { ...identity, policyDigest: gjcReviewPolicyDigest() },
            manualSnapshotId,
            true,
            0,
            "manual",
          );
          if (!nearbyManual) throw new Error("expected a nearby manual queue");
        }
        const proof =
          scenario.status === "PASSED"
            ? passingCiProof
            : scenario.status === "PENDING"
              ? {
                  ciEvaluatorVersion: 1 as const,
                  rollupState: "PENDING" as const,
                  ciPolicyResult: "SATISFIED" as const,
                  ...(scenario.running ? { ciActivity: "in_progress" as const } : {}),
                }
              : {
                  ciEvaluatorVersion: 1 as const,
                  rollupState: "FAILURE" as const,
                  ciPolicyResult: "SATISFIED" as const,
                };
        recordCurrentCiSnapshot(
          repositories,
          repository.id,
          pullRequestNumber,
          scenario.wrongHead ? head("f") : sha,
          scenario.status,
          undefined,
          scenario.running ?? false,
          undefined,
          {
            reviewConfigId: scenario.reviewConfigId ?? reviewConfigId,
            policyDigest: scenario.policyDigest ?? gjcReviewPolicyDigest(),
            displayCiObservedAt: new Date().toISOString(),
            ...proof,
          },
        );
      }

      const confirmed = repositories.captureDashboardHeadRead(repository.id, pullRequestNumber);
      expect(repositories.commitDashboardHeadRead(repository.id, pullRequestNumber, confirmed, sha)).toBe(true);
      const projected = cards(repositories).filter((candidate) => candidate.pullRequestNumber === pullRequestNumber);
      expect(projected).toHaveLength(1);
      const card = projected[0];
      expect(card).toMatchObject({
        kind: "QUEUED",
        lane: scenario.lane ?? "Queued",
        gate: { kind: "NONE" },
        publicationState: "PENDING",
        headSha: sha,
      });
      expect(card).not.toHaveProperty("ciBypass");
      if (scenario.expected) expect(card).toMatchObject({ ciObservation: scenario.expected });
      else expect(card).not.toHaveProperty("ciObservation");
      if (scenario.lane === "Inactive") {
        expect(card).not.toHaveProperty("jobId");
        // Ownerless publication authority is not a queued CI wait.
        expect(card).not.toHaveProperty("waitReason");
        expect(card).not.toHaveProperty("retryable");
        expect(card).not.toHaveProperty("unresolvedPost");
        app.client.drawCards({ ...repositories.dashboardStatus(), cards: projected });
        const rendered = overviewCard(app.document, `https://github.com/acme/cards/pull/${pullRequestNumber}`);
        expect(rendered.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
        expect(rendered.querySelector(".badge")?.textContent).toBe("CI failed");
        expect(rendered.querySelector('[aria-label^="Stop review"]')).toBeNull();
        expect(rendered.querySelector('[aria-label^="Retry review"]')).toBeNull();
        expect(rendered.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
      }
    } finally {
      database.close();
    }
  }
});

test("pending publication changes follow exact-head CI boundaries without polling churn", async () => {
  const { database, repositories } = fixture();
  try {
    const pullRequestNumber = 626;
    const sha = head("9");
    const { claimed } = queueAutomaticClaim(database, repositories, pullRequestNumber, sha);
    if (!claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint)
      throw new Error("expected exact automatic identity");
    materialize(
      repositories,
      {
        ...publicationIdentity(pullRequestNumber, sha, "9"),
        evidenceEpoch: claimed.evidenceEpoch,
        requestEpoch: claimed.requestEpoch,
        ciFingerprint: claimed.ciFingerprint,
      },
      "pending publication timestamps",
    );
    repositories.cancelReviewJobById(claimed.id, "fixture_ownerless_publication");
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);
    const confirmed = repositories.captureDashboardHeadRead(repository.id, pullRequestNumber);
    expect(repositories.commitDashboardHeadRead(repository.id, pullRequestNumber, confirmed, sha)).toBe(true);
    const initial = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    await Bun.sleep(5);
    const snapshotId = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "FAILED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        displayCiObservedAt: new Date().toISOString(),
      },
    );
    const observation = database.sqlite
      .query<{ observed_at: string }, [string]>("SELECT observed_at FROM ci_snapshots WHERE id = ?")
      .get(snapshotId);
    if (!observation) throw new Error("expected changed CI observation");
    const changed = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(changed?.updatedAt).toBe(observation.observed_at);
    expect(changed?.updatedAt).not.toBe(initial?.updatedAt);
    await Bun.sleep(5);
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "FAILED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        displayCiObservedAt: new Date().toISOString(),
      },
    );
    expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)?.updatedAt).toBe(
      changed?.updatedAt,
    );
    await Bun.sleep(5);
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      head("a"),
      "PASSED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
      },
    );
    const wrongHead = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(wrongHead).not.toHaveProperty("ciObservation");
    expect(wrongHead?.updatedAt).toBe(initial?.updatedAt);
  } finally {
    database.close();
  }
});

test("only an exact owner binding retains pending manual CI bypass apart from deferred CI wait", async () => {
  const { database, repositories } = fixture();
  try {
    repositories.upsertRepository({ ...repository, requirePassedCi: true, policyDigest: gjcReviewPolicyDigest() });
    const pullRequestNumber = 624;
    const sha = head("8");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      source: "poll",
    });
    const snapshotId = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
      },
    );
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        pullRequestNumber,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      { ...identity, policyDigest: gjcReviewPolicyDigest() },
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected an exact manual claim");
    const publication = {
      ...publicationIdentity(pullRequestNumber, sha, "8"),
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
      }),
    };
    const intent = materialize(repositories, publication, "pending manual publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected exact manual publication ownership");
    expect(
      database.sqlite
        .query<{ owner_job_id: string | null; owner_job_epoch: string | null }, [string]>(
          "SELECT owner_job_id, owner_job_epoch FROM action_reservations WHERE id = ?",
        )
        .get(intent.action.actionId),
    ).toEqual({ owner_job_id: queued.id, owner_job_epoch: claimed.evidenceEpoch });
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "PENDING",
      undefined,
      true,
      undefined,
      {
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
      },
    );
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken, completion("review_session_stale"), retryNotBefore),
    ).toBeTrue();
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);

    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber);
    expect(card).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "NONE" },
      publicationState: "PENDING",
      ciBypass: true,
    });
    expect(card).not.toHaveProperty("ciObservation");

    await Bun.sleep(5);
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      pullRequestNumber,
      sha,
      "FAILED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        displayCiObservedAt: new Date().toISOString(),
      },
    );
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber)?.updatedAt).toBe(
      card?.updatedAt,
    );

    const replacement = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      {
        ...identity,
        policyDigest: gjcReviewPolicyDigest(),
        requestEpoch: new Date(Date.now() + 1).toISOString(),
      },
      undefined,
      true,
      0,
      "manual",
    );
    expect(replacement?.id).toBe(queued.id);
    expect(replacement?.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
    const confirmed = repositories.captureDashboardHeadRead(repository.id, pullRequestNumber);
    expect(repositories.commitDashboardHeadRead(repository.id, pullRequestNumber, confirmed, sha)).toBe(true);
    const mismatched = cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber);
    expect(mismatched).toMatchObject({
      kind: "QUEUED",
      publicationState: "PENDING",
      ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    });
    expect(mismatched).not.toHaveProperty("ciBypass");
  } finally {
    database.close();
  }
});

test("owner confirmation without publication is terminal and not scheduler-retryable", async () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("f");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 4934,
      headSha: sha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 4934, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { code: "description_changed" },
    }));

    expect(cards(repositories).filter((card) => card.pullRequestNumber === 4934)).toEqual([
      expect.objectContaining({ kind: "REQUESTED_AWAITING_ADMISSION", lane: "Queued", tag: "CI OBSERVED" }),
    ]);
  } finally {
    database.close();
  }
});

test("CI discovery changes do not hide an owned Running card before cancellation", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(
      repository.id,
      8,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).not.toBeNull();
    recordCurrentCiSnapshot(repositories, repository.id, 8, sha, "PENDING", undefined, true);
    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === 8);
    expect(card).toMatchObject({ kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", jobId: claimed!.id });
    expect(occupiedLocalLanes(repositories)).toBe(1);
    expect(repositories.cancelDashboardJob(claimed!.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 8)?.kind).not.toBe("RUNNING");
    expect(occupiedLocalLanes(repositories)).toBe(0);
  } finally {
    database.close();
  }
});

test("a changed exact CI fingerprint does not hide an owned Running card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 81,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(repository.id, 81, sha, "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()).not.toBeNull();
    recordCurrentCiSnapshot(repositories, repository.id, 81, sha, "PENDING", undefined, true);
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 81)).toMatchObject({
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
    });
  } finally {
    database.close();
  }
});

test("a live default-policy claim is projected as the single active review", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("8");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 82,
      headSha: sha,
      source: "poll",
    });
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        82,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    repositories.recordCiAndEnqueue(repository.id, 82, sha, "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()).not.toBeNull();

    const status = repositories.dashboardStatus();
    expect(status.cards.filter((card) => card.pullRequestNumber === 82)).toMatchObject([
      { kind: "RUNNING", lane: "In progress" },
    ]);
    expect(occupiedLocalLanes(repositories)).toBe(1);
  } finally {
    database.close();
  }
});

test("a same-head manual rereview remains In progress over rediscovered completion and dismissal", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("9");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 90, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      90,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live manual rereview");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 90,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });
    expect(
      repositories.dismissCompletedCard(
        repository.id,
        90,
        sha,
        "2026-08-30T00:00:00.000Z",
        dismissalEpoch(database, 90, "2026-08-30T00:00:00.000Z"),
      ),
    ).toBe("dismissed");

    const status = repositories.dashboardStatus();
    expect(status.cards.filter((card) => card.pullRequestNumber === 90)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", jobId: claimed.id, headSha: sha },
    ]);
    expect(status.completedReviews.some((review) => review.pullRequestNumber === 90)).toBeFalse();
    expect(occupiedLocalLanes(repositories)).toBe(1);
  } finally {
    database.close();
  }
});

test("a same-head assignment rerequest remains In progress while refreshed identity is unavailable", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 91,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-30T00:01:00.000Z",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 91, sha, "PASSED");
    const queued = repositories.recordCiAndEnqueue(repository.id, 91, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live assignment rerequest");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 91,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-29T00:00:00.000Z",
    });

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 91)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", jobId: claimed.id, headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("a valid manual queue remains visible over an older exact-head completion", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 92, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      92,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected a queued manual rereview");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 92,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 92)).toMatchObject([
      { kind: "QUEUED", lane: "Queued", tag: "QUEUED", jobId: queued.id, headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("an old-head live claim remains visible when a newer head completion is observed", () => {
  const { database, repositories } = fixture(false);
  try {
    const oldHead = head("c");
    const newHead = head("d");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 93, oldHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      93,
      oldHead,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live old-head review");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 93,
      headSha: newHead,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 93)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: oldHead },
    ]);
  } finally {
    database.close();
  }
});

test("terminal cancellation resumes inactive projection after a live claim settles", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 94,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-30T00:00:00.000Z",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 94, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live review");
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        94,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 94)).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", tag: "STOPPED", jobId: claimed.id, headSha: sha },
    ]);
    expect(occupiedLocalLanes(repositories)).toBe(0);
  } finally {
    database.close();
  }
});

// Was: the stop held every head of the PR. Now it holds the stopped head; a new head is admitted as usual.
test("an operator stop holds the stopped head across CI, policy rows, and completion evidence; a new head is admitted", () => {
  const { database, repositories } = fixture(false);
  try {
    const stoppedHead = head("a");
    const newHead = head("c");
    const queued = repositories.recordCiAndEnqueue(repository.id, 101, stoppedHead, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    // CI rediscovery of the stopped head admits nothing.
    expect(repositories.recordCiAndEnqueue(repository.id, 101, stoppedHead, "PASSED", undefined, identity)).toBeNull();
    // A policy reseed can leave a replacement row for the stopped head in older
    // databases; claim admission closes it rather than letting it bypass the stop.
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?)",
      )
      .run("policy-reseed-101", repository.id, 101, stoppedHead, baseSha, "d".repeat(64), new Date().toISOString());
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
        .get("policy-reseed-101"),
    ).toEqual({ state: "CANCELLED" });
    // Completion evidence of the stopped head does not settle it either.
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 101,
      headSha: stoppedHead,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-09-04T00:00:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 101)).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", tag: "STOPPED", retryable: true },
    ]);
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id),
    ).toEqual({ state: "CANCELLED" });

    // A push with the review request open: the new head is admitted and claimed, and its card replaces the stop.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 101,
      headSha: newHead,
      source: "poll",
    });
    const admitted = repositories.recordCiAndEnqueue(repository.id, 101, newHead, "PASSED", undefined, identity);
    expect(admitted).toMatchObject({ headSha: newHead, state: "QUEUED" });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 101)).toMatchObject([
      { lane: "Queued", headSha: newHead },
    ]);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: admitted!.id, headSha: newHead });
    expect(activeStopOf(repositories, claimed.id)).toBeDefined();
  } finally {
    database.close();
  }
});

test("a rollout-requeued stopped job remains unclaimable until its captured stop is retried", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    const queued = repositories.recordCiAndEnqueue(repository.id, 102, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_chat").outcome).toBe("cancelled");
    database.sqlite.query("DELETE FROM audit_log WHERE event_type = 'review.operator_stopped'").run();
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'QUEUED', finished_at = NULL, error = NULL, completion_code = NULL WHERE id = ?",
      )
      .run(claimed.id);

    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?)",
      )
      .run("newer-unrelated-history", repository.id, 102, head("f"), baseSha, reviewConfigId, new Date().toISOString());
    expect(repositories.operatorRetryDisposition(claimed.id)).toMatchObject({
      outcome: "retryable",
      jobId: claimed.id,
      repositoryId: repository.id,
      pullRequestNumber: 102,
      stopToken: expect.any(String),
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 102)).toMatchObject([
      { kind: "INACTIVE", tag: "STOPPED", retryable: true },
    ]);
  } finally {
    database.close();
  }
});

test("failed explicit stop admission rolls back release and nested evidence writes", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const queued = repositories.recordCiAndEnqueue(repository.id, 103, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard");
    const stopped = stopTokenOf(repositories, claimed.id);
    if (!stopped) throw new Error("expected an operator stop");
    const snapshotsBefore = database.sqlite
      .query<{ count: number }, [string, number]>(
        "SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repository.id, 103)?.count;
    expect(
      repositories.retryOperatorReview(claimed.id, stopped, sha, () => {
        recordCurrentCiSnapshot(repositories, repository.id, 103, sha, "PASSED");
        return null;
      }),
    ).toBe("blocked_stale");
    expect(stopTokenOf(repositories, claimed.id)).toBe(stopped);
    expect(
      database.sqlite
        .query<{ count: number }, [string, number]>(
          "SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repository.id, 103)?.count,
    ).toBe(snapshotsBefore);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("a retry from another head's card of the pull request releases the stop and admits the current head", () => {
  const { database, repositories } = fixture(false);
  try {
    const stoppedHead = head("7");
    const queued = repositories.recordCiAndEnqueue(repository.id, 105, stoppedHead, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // A newer failed review of another head of the same pull request; GitHub's head is the stopped one again.
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?)",
      )
      .run("other-head-105", repository.id, 105, head("8"), baseSha, reviewConfigId, new Date().toISOString());
    recordCurrentCiSnapshot(repositories, repository.id, 105, stoppedHead, "PASSED");
    const disposition = repositories.operatorRetryDisposition("other-head-105");
    expect(disposition).toMatchObject({ outcome: "retryable" });
    expect(
      repositories.retryOperatorReview(
        "other-head-105",
        disposition.outcome === "retryable" ? disposition.stopToken : undefined,
        stoppedHead,
        () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            105,
            stoppedHead,
            // A manual request carries its own fresh request epoch.
            { ...identity, requestEpoch: new Date(Date.now() + 1_000).toISOString() },
            undefined,
            true,
            0,
            "manual",
          ),
      ),
    ).toBe("requeued");
    expect(activeStopOf(repositories, claimed.id)).toBeUndefined();
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: claimed.id, headSha: stoppedHead });
  } finally {
    database.close();
  }
});

test("retry acknowledges every older same-PR stop without consuming a later stop", () => {
  const { database, repositories } = fixture(false);
  try {
    const firstHead = head("1");
    const secondHead = head("2");
    const first = repositories.recordCiAndEnqueue(repository.id, 104, firstHead, "PASSED", undefined, identity);
    const firstClaim = repositories.claimNextReviewJob();
    if (!first || !firstClaim) throw new Error("expected the first review claim");
    expect(repositories.cancelDashboardJob(first.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    const secondId = "same-pr-second-stop";
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?)",
      )
      .run(secondId, repository.id, 104, secondHead, baseSha, reviewConfigId, new Date().toISOString());
    recordCurrentCiSnapshot(repositories, repository.id, 104, secondHead, "PASSED");
    expect(repositories.cancelDashboardJob(secondId, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // Existing deployments only retained job/run cancellation evidence.
    database.sqlite.query("DELETE FROM audit_log WHERE event_type = 'review.operator_stopped'").run();
    const latest = stopTokenOf(repositories, secondId);
    if (!latest) throw new Error("expected the latest same-PR stop");

    expect(
      repositories.retryOperatorReview(secondId, latest, secondHead, () =>
        repositories.enqueueReviewForPassedHead(repository.id, 104, secondHead, identity, undefined, true, 0, "manual"),
      ),
    ).toBe("requeued");
    expect(stopTokenOf(repositories, first.id)).toBeUndefined();
    expect(stopTokenOf(repositories, secondId)).toBeUndefined();

    const secondClaim = repositories.claimNextReviewJob();
    if (!secondClaim) throw new Error("expected the retried second review claim");
    expect(repositories.cancelDashboardJob(secondId, "cancelled_by_chat").outcome).toBe("cancelled");
    expect(repositories.operatorRetryDisposition(secondId)).toMatchObject({
      outcome: "retryable",
      jobId: secondId,
      pullRequestNumber: 104,
      stopToken: expect.any(String),
    });
    expect(stopTokenOf(repositories, secondId)).not.toBe(latest);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

for (const staleReason of ["closed", "merged"] as const) {
  test(`a live claim remains visible over a terminal ${staleReason} observation until it settles`, () => {
    const { database, repositories } = fixture(false);
    try {
      const sha = head(staleReason === "closed" ? "1" : "2");
      const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 96, sha, "PASSED");
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        96,
        sha,
        identity,
        snapshotId,
        true,
        0,
        "manual",
      );
      const claimed = repositories.claimNextReviewJob();
      if (!queued || !claimed?.claimToken) throw new Error("expected a live review");

      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 96,
        headSha: sha,
        status: "STALE",
        staleReason,
      });
      expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 96)).toMatchObject([
        { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: sha },
      ]);

      expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
      expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 96)).toEqual([]);
      expect(occupiedLocalLanes(repositories)).toBe(0);
    } finally {
      database.close();
    }
  });
}

test("a stopped card remains actionable until a merged completion is projected", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("5");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 99, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      99,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live review");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 99,
      headSha: sha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 99)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: sha },
    ]);

    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 99)).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", tag: "STOPPED", headSha: sha, retryable: true },
    ]);
  } finally {
    database.close();
  }
});

test("#329 an expired other-head assignment cannot veto hiding the current completed card", () => {
  const { database, repositories } = fixture(false);
  try {
    const number = 358;
    const first = head("3");
    const next = head("4");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: first,
      source: "poll",
      requestAuthority: "assignment",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, number, first, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken || claimed.id !== queued.id) throw new Error("expected an assignment claim");
    expect(claimed.requestAuthority).toBe("assignment");
    repositories.clearReviewRequest(repository.id, number, "review_request_removed", first);
    const submittedAt = new Date(Date.now() + 1000).toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: next,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt,
    });
    const current = () => cards(repositories).find((c) => c.pullRequestNumber === number);
    expect(current()).toMatchObject({ kind: "RUNNING", headSha: first });
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?")
      .run(claimed.id);
    const visible = current();
    if (visible?.kind !== "COMPLETED") throw new Error("expected current completed card");
    expect(visible.headSha).toBe(next);
    const hide = () =>
      repositories.dismissCompletedCard(repository.id, number, next, submittedAt, visible.dismissalEpoch);
    expect(hide()).toBe("dismissed");
    expect(current()).toBeUndefined();
    expect(hide()).toBe("already_dismissed");
  } finally {
    database.close();
  }
});

test("expired or mismatched running ownership is not projected as an active review", () => {
  const { database, repositories } = fixture(false);
  try {
    const expiredSha = head("3");
    const expiredSnapshot = recordCurrentCiSnapshot(repositories, repository.id, 97, expiredSha, "PASSED");
    const expired = repositories.enqueueReviewForPassedHead(
      repository.id,
      97,
      expiredSha,
      identity,
      expiredSnapshot,
      true,
      0,
      "manual",
    );
    const expiredClaim = repositories.claimNextReviewJob();
    if (!expired || !expiredClaim?.claimToken) throw new Error("expected an expired running review");
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(expiredClaim.id);

    const mismatchedSha = head("4");
    const mismatchedSnapshot = recordCurrentCiSnapshot(repositories, repository.id, 98, mismatchedSha, "PASSED");
    const mismatched = repositories.enqueueReviewForPassedHead(
      repository.id,
      98,
      mismatchedSha,
      identity,
      mismatchedSnapshot,
      true,
      0,
      "manual",
    );
    const mismatchedClaim = repositories.claimNextReviewJob();
    if (!mismatched || !mismatchedClaim?.claimToken) throw new Error("expected a mismatched running review");
    database.sqlite
      .query("UPDATE review_jobs SET claim_token = 'orphaned-claim-token' WHERE id = ?")
      .run(mismatchedClaim.id);

    const status = repositories.dashboardStatus();
    expect(status.cards.filter((card) => card.pullRequestNumber === 97)).toMatchObject([
      { kind: "QUEUED", lane: "Queued", jobId: expiredClaim.id },
    ]);
    expect(status.cards.filter((card) => card.pullRequestNumber === 98)).toMatchObject([
      { kind: "QUEUED", lane: "Queued", jobId: mismatchedClaim.id },
    ]);
    expect(status.cards.some((card) => card.kind === "RUNNING")).toBeFalse();
    // The next claim safely released the expired, never-dispatched reservation.
    // A projection-only ownership mismatch does not itself release capacity.
    expect(repositories.computeEnvironments.listReservations("local")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ claimToken: expiredClaim.claimToken, state: "RELEASED" }),
        expect.objectContaining({ claimToken: mismatchedClaim.claimToken, state: "RESERVED" }),
      ]),
    );
    expect(occupiedLocalLanes(repositories)).toBe(1);
  } finally {
    database.close();
  }
});

test("older live claims are retained ahead of a bounded terminal-history suffix", () => {
  const { database, repositories } = fixture(false);
  try {
    const liveHead = head("f");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 95, liveHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      95,
      liveHead,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live review");

    for (let pullRequestNumber = 100; pullRequestNumber < 1_105; pullRequestNumber += 1) {
      const historicalHead = pullRequestNumber.toString(16).padStart(40, "0");
      database.sqlite
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, completion_code) VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, 'remote_review_verified')",
        )
        .run(
          `history-${pullRequestNumber}`,
          repository.id,
          pullRequestNumber,
          historicalHead,
          baseSha,
          reviewConfigId,
          "2026-08-30T00:00:00.000Z",
          "2026-08-30T00:00:00.000Z",
        );
    }

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 95)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: liveHead },
    ]);
    expect(occupiedLocalLanes(repositories)).toBe(1);
  } finally {
    database.close();
  }
});

test("a live claim remains active when its CI epoch includes a revocation transition", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("7");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 82,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-09-02T00:00:00.000Z",
    });
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        82,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    repositories.recordCiAndEnqueue(repository.id, 82, sha, "FAILED", undefined, identity);
    expect(repositories.claimNextReviewJob()).not.toBeNull();

    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 82)).toMatchObject({
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
    });
  } finally {
    database.close();
  }
});

test("an expired undispatched reservation releases local capacity without treating a lease timeout as drain", () => {
  const { database, repositories } = fixture(false);
  try {
    setLocalLaneLimit(repositories, 1);
    const first = repositories.recordCiAndEnqueue(repository.id, 83, head("3"), "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!first || !claimed?.claimToken || claimed.id !== first.id) throw new Error("Expected an undispatched claim");
    expect(repositories.computeEnvironments.listReservations("local")).toMatchObject([
      { claimToken: claimed.claimToken, state: "RESERVED" },
    ]);
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(first!.id);

    const second = repositories.recordCiAndEnqueue(repository.id, 84, head("4"), "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()?.id).toBe(second?.id);
    expect(
      repositories.computeEnvironments
        .listReservations("local")
        .find((reservation) => reservation.claimToken === claimed.claimToken),
    ).toMatchObject({ state: "RELEASED" });
  } finally {
    database.close();
  }
});

test("a live local reservation consumes lane capacity after CI changes until completion", () => {
  const { database, repositories } = fixture(false);
  try {
    setLocalLaneLimit(repositories, 1);
    const first = repositories.recordCiAndEnqueue(repository.id, 85, head("5"), "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!first || !claimed?.claimToken || claimed.id !== first.id) throw new Error("expected first live claim");
    recordCurrentCiSnapshot(repositories, repository.id, 85, head("5"), "FAILED");
    expect(cards(repositories).find((card) => card.pullRequestNumber === 85)).toMatchObject({
      kind: "RUNNING",
      lane: "In progress",
    });

    const second = repositories.recordCiAndEnqueue(repository.id, 86, head("6"), "PASSED", undefined, identity);
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeTrue();
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeFalse();
    expect(repositories.claimNextReviewJob()?.id).toBe(second?.id);
  } finally {
    database.close();
  }
});

test("claim rejects stale or different-head CI snapshots and reopens on newer same-head completion", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    repositories.recordCiAndEnqueue(
      repository.id,
      9,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    recordCurrentCiSnapshot(repositories, repository.id, 9, head("d"), "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();

    const other = repositories.recordCiAndEnqueue(
      repository.id,
      10,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(other).not.toBeNull();
    recordCurrentCiSnapshot(repositories, repository.id, 10, sha, "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const rearmed = repositories.recordCiAndEnqueue(
      repository.id,
      10,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(rearmed?.id).toBe(other?.id);
    expect(repositories.claimNextReviewJob()?.id).toBe(other?.id);
  } finally {
    database.close();
  }
});

test("latest same-head CI reversal is the only claim authority after PASSED", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("7");
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      15,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(queued).not.toBeNull();

    recordCurrentCiSnapshot(repositories, repository.id, 15, sha, "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();

    recordCurrentCiSnapshot(repositories, repository.id, 15, sha, "FAILED", undefined, false);
    expect(repositories.claimNextReviewJob()).toBeNull();

    const completedSnapshot = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      15,
      sha,
      "PASSED",
      undefined,
      false,
      "f".repeat(64),
      passingCiPolicy,
    );
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({ id: queued!.id, state: "RUNNING", ciFingerprint: "f".repeat(64) });
    expect(
      database.sqlite
        .query<{ ci_snapshot_id: string; state: string }, [string]>(
          "SELECT ci_snapshot_id, state FROM review_jobs WHERE id = ?",
        )
        .get(queued!.id),
    ).toEqual({ ci_snapshot_id: completedSnapshot, state: "RUNNING" });
  } finally {
    database.close();
  }
});

test("a review an earlier release deferred as ci_running is claimed once CI allows, like any queued review", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("8");
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      16,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(queued).not.toBeNull();
    database.sqlite
      .query("UPDATE review_jobs SET completion_code = 'ci_running', error = 'CI is still running' WHERE id = ?")
      .run(queued!.id);
    // The head's passed CI allows it; no newer CI observation is needed.
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: queued!.id, state: "RUNNING" });
  } finally {
    database.close();
  }
});
test("a closed pull request stops its requested queued review as no longer active", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("6");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 17,
      headSha: sha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      17,
      sha,
      "PASSED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    expect(queued).not.toBeNull();
    expect(repositories.recordCiAndEnqueue(repository.id, 17, sha, "CANCELLED", undefined, identity)).toBeNull();
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued!.id),
    ).toEqual({ state: "CANCELLED", completion_code: "request_not_active" });
  } finally {
    database.close();
  }
});

test("partial live-job invariant reconciles a second evidence identity", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const first = repositories.recordCiAndEnqueue(repository.id, 11, sha, "PASSED", undefined, identity);
    const second = repositories.recordCiAndEnqueue(repository.id, 11, sha, "PASSED", undefined, {
      baseSha: head("d"),
      reviewConfigId,
    });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string, number]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repository.id, 11),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(first!.id),
    ).toEqual({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("superseded running jobs revoke their claim and run", () => {
  const { database, repositories } = fixture(false);
  try {
    const oldHead = head("a");
    const newHead = head("d");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 111,
      headSha: oldHead,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(repository.id, 111, oldHead, "PASSED", undefined, identity);
    const running = repositories.claimNextReviewJob();
    expect(running?.claimToken).toBeTruthy();
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 111,
      headSha: newHead,
      source: "poll",
    });
    expect(
      database.sqlite
        .query<{ state: string; claim_token: string | null }, [string]>(
          "SELECT state, claim_token FROM review_jobs WHERE id = ?",
        )
        .get(running!.id),
    ).toEqual({ state: "CANCELLED", claim_token: null });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>(
          "SELECT state FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(running!.id),
    ).toEqual({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("head rollover, request clear, and re-upsert preserve one current card", () => {
  const { database, repositories } = fixture();
  try {
    const oldHead = head("1");
    const currentHead = head("2");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: oldHead,
      source: "webhook",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    repositories.recordCiAndEnqueue(repository.id, 12, oldHead, "PASSED", undefined, identity);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: currentHead,
      source: "poll",
      requestedAt: "2026-08-22T00:01:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 12)).toMatchObject([
      { headSha: currentHead, kind: "REQUESTED_AWAITING_CI" },
    ]);
    repositories.clearReviewRequest(repository.id, 12, "closed", currentHead);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 12)).toHaveLength(0);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: currentHead,
      source: "poll",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 12)).toHaveLength(1);
  } finally {
    database.close();
  }
});

test("historical exact-head completion cannot consume a newer request", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("e");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 13,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    expect(cards(repositories)).toMatchObject([{ pullRequestNumber: 13, kind: "REQUESTED_AWAITING_CI" }]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 13,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T23:59:00.000Z",
    });
    expect(cards(repositories)).toMatchObject([{ pullRequestNumber: 13, kind: "REQUESTED_AWAITING_CI" }]);
  } finally {
    database.close();
  }
});

test("same-head failed CI is a typed blocked queue card, never an Inactive duplicate", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("f");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 14,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 14, sha, "FAILED", undefined, false, undefined, {
      ...repository,
      displayCiObservedAt: new Date().toISOString(),
    });
    const confirmed = repositories.captureDashboardHeadRead(repository.id, 14);
    expect(repositories.commitDashboardHeadRead(repository.id, 14, confirmed, sha)).toBe(true);
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 14);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "CI_BLOCKED", tag: "CI BLOCKED", ciStatus: "FAILED" });
  } finally {
    database.close();
  }
});

test("no active request retains live execution and local completion while hiding unrelated terminal jobs", async () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.recordCiAndEnqueue(repository.id, 22, head("2"), "PASSED", undefined, identity);
    const running = repositories.claimNextReviewJob();
    expect(running?.pullRequestNumber).toBe(22);

    repositories.recordCiAndEnqueue(repository.id, 23, head("3"), "PASSED", undefined, identity);
    const failed = repositories.claimNextReviewJob();
    expect(failed?.pullRequestNumber).toBe(23);
    repositories.failReviewJob(failed!.id, failed!.claimToken!, "worker failure");

    const cancelled = repositories.recordCiAndEnqueue(repository.id, 24, head("4"), "PASSED", undefined, identity);
    expect(cancelled).not.toBeNull();
    expect(repositories.cancelDashboardJob(cancelled!.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    repositories.recordCiAndEnqueue(repository.id, 25, head("5"), "PASSED", undefined, identity);
    const completed = repositories.claimNextReviewJob();
    expect(completed?.pullRequestNumber).toBe(25);
    repositories.completeReviewJob(completed!.id, completed!.claimToken!, "APPROVED", {
      publicationBody: "<!-- parang:no-active -->",
    });

    const queued = repositories.recordCiAndEnqueue(repository.id, 21, head("1"), "PASSED", undefined, identity);
    expect(queued).not.toBeNull();

    const noActive = cards(repositories).filter((card) => card.pullRequestNumber >= 21 && card.pullRequestNumber <= 25);
    expect(noActive).toMatchObject([
      { pullRequestNumber: 24, kind: "INACTIVE", tag: "STOPPED", retryable: true },
      { pullRequestNumber: 22, kind: "RUNNING", lane: "In progress", jobId: running!.id },
      { pullRequestNumber: 25, kind: "COMPLETED", tag: "APPROVED", completionSource: "LOCAL_PROVISIONAL" },
    ]);
    expect(noActive).toContainEqual(
      expect.objectContaining({ pullRequestNumber: 24, kind: "INACTIVE", tag: "STOPPED", retryable: true }),
    );
    expect(occupiedLocalLanes(repositories)).toBe(1);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 27,
      headSha: head("7"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:01:00.000Z",
    });
    expect(cards(repositories)).toContainEqual(
      expect.objectContaining({ pullRequestNumber: 27, kind: "COMPLETED", tag: "APPROVED" }),
    );

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 26,
      headSha: head("6"),
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:02:00.000Z",
    });
    expect(cards(repositories)).toContainEqual(
      expect.objectContaining({
        pullRequestNumber: 26,
        kind: "COMPLETED",
        lane: "Inactive",
        tag: "MERGED WITHOUT FIX",
      }),
    );

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 29,
      headSha: head("9"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:03:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 29,
      headSha: head("a"),
      status: "STALE",
      staleReason: "merged",
    });
    expect(cards(repositories)).not.toContainEqual(expect.objectContaining({ pullRequestNumber: 29 }));

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("b"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:04:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("c"),
      status: "STALE",
      staleReason: "closed",
    });
    expect(cards(repositories)).not.toContainEqual(expect.objectContaining({ pullRequestNumber: 30 }));
  } finally {
    database.close();
  }
});

test("current B publication outranks historical A across every durable auxiliary identity mismatch", () => {
  const mismatches = ["ci", "config", "policy", "description"] as const;
  for (const [index, mismatch] of mismatches.entries()) {
    // Each case retains its live claim, so keep its capacity and history isolated.
    const { database, repositories } = fixture(false);
    try {
      repositories.upsertRepository({ ...repository, requirePassedCi: false, policyDigest: gjcReviewPolicyDigest() });
      const pullRequestNumber = 28 + index;
      const sha = head(String(index + 5));
      const requestEpoch = `2026-08-29T10:0${index}:00.000Z`;
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        source: "poll",
        requestedAt: requestEpoch,
      });
      const queued = repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, sha, "PASSED", undefined, {
        ...identity,
        policyDigest: gjcReviewPolicyDigest(),
      });
      database.sqlite
        .query(`INSERT INTO review_description_snapshots
        (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`)
        .run(
          repository.id,
          pullRequestNumber,
          sha,
          baseSha,
          identity.observedDescriptionDigest,
          identity.projectionDigest,
          requestEpoch,
        );
      const claimed = repositories.claimNextReviewJob();
      if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint)
        throw new Error("expected current B job identity");
      const currentB: PublicationIntentV2Identity = {
        channel: "ci_failure",
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: claimed.evidenceEpoch,
        requestEpoch: claimed.requestEpoch,
        ciFingerprint: claimed.ciFingerprint,
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        observedDescriptionDigest: identity.observedDescriptionDigest,
        projectionDigest: identity.projectionDigest,
        descriptionSnapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha: sha,
          baseSha,
          observedDescriptionDigest: identity.observedDescriptionDigest,
        }),
      };
      const historicalObserved = mismatch === "description" ? "a".repeat(64) : currentB.observedDescriptionDigest;
      const historicalA: PublicationIntentV2Identity = {
        ...currentB,
        verdict: "CHANGES_REQUESTED",
        ...(mismatch === "ci" ? { ciFingerprint: "1".repeat(64) } : {}),
        ...(mismatch === "config" ? { reviewConfigId: "2".repeat(64) } : {}),
        ...(mismatch === "policy" ? { policyDigest: "3".repeat(64) } : {}),
        ...(mismatch === "description"
          ? {
              observedDescriptionDigest: historicalObserved,
              projectionDigest: "4".repeat(64),
              descriptionSnapshotKey: makeDescriptionSnapshotKey({
                repositoryId: repository.id,
                pullRequestNumber,
                headSha: sha,
                baseSha,
                observedDescriptionDigest: historicalObserved,
              }),
            }
          : {}),
      };
      const publicationA = materialize(repositories, historicalA, `historical A ${mismatch}`);
      setPublicationState(database, publicationA.action, "AMBIGUOUS");
      const publicationB = materialize(repositories, currentB, `current B ${mismatch}`);
      database.sqlite
        .query("UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ? WHERE id = ?")
        .run(claimed.id, claimed.evidenceEpoch, publicationB.action.actionId);
      expect(cards(repositories).filter((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject([
        { kind: "RUNNING", publicationState: "PENDING", jobId: claimed.id, headSha: sha },
      ]);
    } finally {
      database.close();
    }
  }
});

test("matching remote resolved evidence upgrades a local provisional completion in place", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const queued = repositories.recordCiAndEnqueue(repository.id, 32, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    expect(queued).not.toBeNull();
    expect(claimed?.claimToken).toBeTruthy();
    repositories.completeReviewJob(claimed!.id, claimed!.claimToken!, "APPROVED", {
      phase: "publication",
      code: "publication_confirmed",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 32)).toMatchObject([
      { kind: "COMPLETED", completionSource: "LOCAL_PROVISIONAL" },
    ]);

    // GitHub lists the review this job posted, submitted after the job was requested.
    const submittedAt = new Date(Date.now() + 60_000).toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 32,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt,
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 32)).toMatchObject([
      {
        kind: "COMPLETED",
        completionSource: "REMOTE_VERIFIED",
        submittedAt,
        reviewState: "APPROVED",
        headSha: sha,
      },
    ]);
  } finally {
    database.close();
  }
});

test("matching remote resolved evidence upgrades a locally verified completion in place", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    const publicationIdentityV2 = publicationIdentity(33, sha, "3");
    const publication = materialize(repositories, publicationIdentityV2, "verified 33");
    setPublicationState(database, publication.action, "CONFIRMED");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 33)).toMatchObject([
      { kind: "COMPLETED", completionSource: "LOCAL_VERIFIED" },
    ]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 33,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:33:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 33)).toMatchObject([
      {
        kind: "COMPLETED",
        completionSource: "REMOTE_VERIFIED",
        submittedAt: "2026-08-22T00:33:00.000Z",
        reviewState: "CHANGES_REQUESTED",
        tag: "CHANGES REQUESTED",
        headSha: sha,
      },
    ]);
  } finally {
    database.close();
  }
});

for (const reviewState of ["APPROVED", "CHANGES_REQUESTED"] as const) {
  test(`current GitHub ${reviewState} replaces an opposite verdict on a historical head`, () => {
    const { database, repositories } = fixture(false);
    try {
      const historicalHead = head("1");
      const currentHead = head("2");
      const historicalVerdict = reviewState === "APPROVED" ? "CHANGES_REQUESTED" : "APPROVED";
      const publication = materialize(
        repositories,
        publicationIdentity(40, historicalHead, "6", historicalVerdict),
        "old review",
      );
      setPublicationState(database, publication.action, "CONFIRMED");
      expect(cards(repositories)).toMatchObject([
        { kind: "COMPLETED", reviewState: historicalVerdict, headSha: historicalHead },
      ]);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 40,
        headSha: currentHead,
        status: "STALE",
        staleReason: "stale_head",
      });
      expect(cards(repositories)).toHaveLength(0);
      const submittedAt = new Date().toISOString();
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 40,
        headSha: currentHead,
        status: "RESOLVED",
        reviewState,
        submittedAt,
      });
      expect(cards(repositories)).toMatchObject([
        {
          kind: "COMPLETED",
          completionSource: "REMOTE_VERIFIED",
          reviewState,
          headSha: currentHead,
          tag: reviewState === "APPROVED" ? "APPROVED" : "CHANGES REQUESTED",
        },
      ]);
      expect(cards(repositories)).toHaveLength(1);
      recordCurrentCiSnapshot(repositories, repository.id, 40, currentHead, "PENDING", undefined, true);
      expect(cards(repositories)).toMatchObject([{ kind: "COMPLETED", headSha: currentHead, reviewState }]);
      expect(
        repositories.dismissCompletedCard(
          repository.id,
          40,
          currentHead,
          submittedAt,
          dismissalEpoch(database, 40, submittedAt),
        ),
      ).toBe("dismissed");
      expect(cards(repositories)).toHaveLength(0);
    } finally {
      database.close();
    }
  });
}

for (const scenario of [
  "absent projection",
  "older opaque identity",
  "stored opaque identity",
  "older timestamp",
  "equal timestamp",
  "newer timestamp",
] as const) {
  test(`legacy completion dismissal compares request identity for ${scenario}`, async () => {
    const { database, repositories } = fixture(false);
    try {
      const number = 351;
      const submittedAt = new Date(Date.now() + 60_000).toISOString();
      const principal = { host: "github.com", userId: "12345" };
      const autoRequests = ["1", "2", "3"]
        .map((digit) => {
          const headSha = head(digit);
          return {
            repositoryId: repository.id,
            pullRequestNumber: number,
            headSha,
            source: "poll" as const,
            requestAuthority: "auto_self" as const,
            autoSelfReviewUserId: principal.userId,
            autoSelfReviewHost: principal.host,
            requestEpoch: makeAutoSelfReviewEpoch({
              ...principal,
              repositoryId: repository.id,
              pullRequestNumber: number,
              headSha,
            }),
          };
        })
        .sort((left, right) => left.requestEpoch.localeCompare(right.requestEpoch));
      const lower = autoRequests[0]!;
      const higher = autoRequests[2]!;
      const completedHead = head("9");
      const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, number, completedHead, "PASSED");
      const manual = repositories.enqueueReviewForPassedHead(
        repository.id,
        number,
        completedHead,
        identity,
        snapshotId,
        true,
        0,
        "manual",
      );
      const claimed = repositories.claimNextReviewJob();
      if (!manual || claimed?.id !== manual.id || !claimed.claimToken)
        throw new Error("expected manual self review claim");
      repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {
        phase: "publication",
        code: "publication_confirmed",
      });
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: completedHead,
        status: "RESOLVED",
        reviewState: "COMMENTED",
        verifiedCommentReview: true,
        publisherUserId: principal.userId,
        githubHost: principal.host,
        submittedAt,
      });
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      if (scenario === "older opaque identity" || scenario === "stored opaque identity") {
        repositories.upsertReviewRequest(higher);
      }
      const completion = repositories
        .dashboardStatus()
        .completedReviews.find((review) => review.pullRequestNumber === number);
      if (!completion) throw new Error("expected verified manual completion");
      expect(completion).toMatchObject({ headSha: completedHead, reviewState: "COMMENTED", submittedAt });
      expect(
        repositories.dismissCompletedCard(
          repository.id,
          number,
          completedHead,
          submittedAt,
          dismissalEpoch(database, number, submittedAt),
        ),
      ).toBe("dismissed");
      const visible = () =>
        repositories.dashboardStatus().completedReviews.filter((review) => review.pullRequestNumber === number);
      expect(visible()).toEqual([]);
      if (scenario === "older opaque identity" || scenario === "stored opaque identity") {
        await Bun.sleep(2);
        repositories.upsertReviewRequest(higher);
        expect(visible()).toEqual([]);
      }
      if (scenario === "absent projection" || scenario === "older opaque identity") {
        expect(lower.requestEpoch < higher.requestEpoch).toBeTrue();
        repositories.upsertReviewRequest(lower);
      } else {
        const epoch =
          scenario === "stored opaque identity"
            ? "1969-12-31T23:59:59.000Z"
            : new Date(
                Date.parse(submittedAt) +
                  (scenario === "newer timestamp" ? 60_000 : scenario === "equal timestamp" ? 0 : -60_000),
              ).toISOString();
        repositories.upsertReviewRequest({
          repositoryId: repository.id,
          pullRequestNumber: number,
          headSha: head("8"),
          source: "poll",
          requestAuthority: "assignment",
          requestEpoch: epoch,
          requestedAt: epoch,
        });
      }
      expect(visible()).toEqual(scenario === "older timestamp" || scenario === "equal timestamp" ? [] : [completion]);
      // Re-observing an unchanged identity never reopens a newly dismissed completion.
      if (scenario !== "older timestamp" && scenario !== "equal timestamp") {
        expect(
          repositories.dismissCompletedCard(
            repository.id,
            number,
            completedHead,
            submittedAt,
            dismissalEpoch(database, number, submittedAt),
          ),
        ).toBe("dismissed");
        const request = repositories.listOpenReviewRequests(repository.id)[0]!;
        await Bun.sleep(2);
        repositories.upsertReviewRequest(request);
        expect(visible()).toEqual([]);
      }
    } finally {
      database.close();
    }
  });
}

test("completed-card dismissal fences same-head request epochs and preserves exact retries", () => {
  const { database, repositories } = fixture(false);
  try {
    const number = 353;
    const sha = head("7");
    const firstEpoch = "2026-08-20T00:00:00.000Z";
    const submittedAt = "2026-08-21T00:00:00.000Z";
    const nextEpoch = "2026-08-22T00:00:00.000Z";
    const request = (requestedAt: string) =>
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        source: "webhook",
        requestedAt,
      });
    request(firstEpoch);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      requestEpoch: firstEpoch,
      submittedAt,
    });
    const card = cards(repositories).find((item) => item.kind === "COMPLETED" && item.pullRequestNumber === number);
    if (!card || card.kind !== "COMPLETED") throw new Error("expected completed card");
    expect(card.dismissalEpoch).toBe(firstEpoch);
    const row = () =>
      database.sqlite
        .query<{ request_epoch: string; dismissed_at: string }, [string, number]>(
          "SELECT request_epoch, dismissed_at FROM completed_review_card_dismissals WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repository.id, number);
    expect(repositories.dismissCompletedCard(repository.id, number, sha, submittedAt, card.dismissalEpoch)).toBe(
      "dismissed",
    );
    const firstDismissal = row();
    const firstFence = repositories.completedReviewHighWater();
    expect(firstDismissal?.request_epoch).toBe(firstEpoch);
    // #329: an exact replay is acknowledged as already handled, distinct from a fresh dismissal.
    expect(repositories.dismissCompletedCard(repository.id, number, sha, submittedAt, card.dismissalEpoch)).toBe(
      "already_dismissed",
    );
    expect(repositories.dismissCompletedCard(repository.id, number, sha, "not-a-time", card.dismissalEpoch)).toBe(
      "conflict",
    );
    expect(
      repositories.dismissCompletedCard(repository.id, number, sha, "2026-08-20T12:00:00.000Z", card.dismissalEpoch),
    ).toBe("conflict");
    expect(row()).toEqual(firstDismissal);
    expect(repositories.completedReviewHighWater()).toEqual(firstFence);
    request(nextEpoch);
    expect(
      repositories.dashboardStatus().completedReviews.some((review) => review.pullRequestNumber === number),
    ).toBeTrue();
    expect(repositories.dismissCompletedCard(repository.id, number, sha, submittedAt, card.dismissalEpoch)).toBe(
      "conflict",
    );
    expect(row()).toEqual(firstDismissal);
    expect(
      repositories.dashboardStatus().completedReviews.some((review) => review.pullRequestNumber === number),
    ).toBeTrue();
    expect(repositories.dismissCompletedCard(repository.id, number, sha, submittedAt, nextEpoch)).toBe("dismissed");
    const freshDismissal = row();
    const freshFence = repositories.completedReviewHighWater();
    expect(freshFence.dismissal).toBeGreaterThan(firstFence.dismissal);
    expect(freshDismissal?.request_epoch).toBe(nextEpoch);
    expect(repositories.dismissCompletedCard(repository.id, number, sha, submittedAt, nextEpoch)).toBe(
      "already_dismissed",
    );
    expect(row()).toEqual(freshDismissal);
    expect(repositories.completedReviewHighWater()).toEqual(freshFence);
  } finally {
    database.close();
  }
});

for (const hideBeforeMerge of [false, true]) {
  test(`completed hide ${hideBeforeMerge ? "before" : "after"} a same-identity merge cannot hide merged evidence`, () => {
    const { database, repositories } = fixture(false);
    try {
      const number = 354;
      const sha = head("8");
      const requestEpoch = "2026-08-20T00:00:00.000Z";
      const submittedAt = "2026-08-21T00:00:00.000Z";
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        source: "webhook",
        requestedAt: requestEpoch,
      });
      const snapshot = {
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        reviewState: "CHANGES_REQUESTED" as const,
        requestEpoch,
        submittedAt,
      };
      repositories.recordCompletedReviewSnapshot({ ...snapshot, status: "RESOLVED" });
      const card = cards(repositories).find((item) => item.kind === "COMPLETED" && item.pullRequestNumber === number);
      if (!card || card.kind !== "COMPLETED") throw new Error("expected completed card");
      expect(card.dismissalEpoch).toBe(requestEpoch);
      const hide = () =>
        repositories.dismissCompletedCard(repository.id, number, sha, submittedAt, card.dismissalEpoch);
      if (hideBeforeMerge) {
        expect(hide()).toBe("dismissed");
        expect(hide()).toBe("already_dismissed");
        expect(cards(repositories).filter((item) => item.pullRequestNumber === number)).toEqual([]);
      }
      repositories.recordCompletedReviewSnapshot({ ...snapshot, status: "MERGED" });
      expect(hide()).toBe("conflict");
      expect(cards(repositories).filter((item) => item.pullRequestNumber === number)).toMatchObject([
        { kind: "COMPLETED", lane: "Inactive", tag: "MERGED WITHOUT FIX", headSha: sha, submittedAt },
      ]);
      expect(
        repositories.dashboardStatus().completedReviews.filter((item) => item.pullRequestNumber === number),
      ).toMatchObject([{ tag: "MERGED WITHOUT FIX", headSha: sha, submittedAt }]);
      expect(repositories.dismissMergedCompletedReview(repository.id, number, sha, submittedAt)).toBe("dismissed");
      expect(repositories.dismissMergedCompletedReview(repository.id, number, sha, submittedAt)).toBe(
        "already_dismissed",
      );
      expect(cards(repositories).filter((item) => item.pullRequestNumber === number)).toEqual([]);
      // Even after explicit merged dismissal, the historical snapshot cannot authorize a stale completed hide.
      expect(hide()).toBe("conflict");
    } finally {
      database.close();
    }
  });
}

test.each([
  false,
  true,
])("#329 a retained request cannot authorize a stale completion over a manual queue, replay=%s", (replay) => {
  const { database, repositories } = fixture(false);
  try {
    const number = 356;
    const first = head("9");
    const next = head("8");
    const epoch = "2026-08-22T00:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: first,
      source: "poll",
      requestAuthority: "assignment",
      requestedAt: epoch,
      requestEpoch: epoch,
    });
    const submittedAt = new Date().toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: first,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt,
    });
    database.sqlite.query("UPDATE repositories SET enabled=0 WHERE id=?").run(repository.id);
    const current = () => cards(repositories).find((card) => card.pullRequestNumber === number);
    expect(current()).toMatchObject({ kind: "COMPLETED", headSha: first, submittedAt, dismissalEpoch: epoch });
    const hide = () => repositories.dismissCompletedCard(repository.id, number, first, submittedAt, epoch);
    if (replay) expect(hide()).toBe("dismissed");
    database.sqlite.query("UPDATE repositories SET enabled=1 WHERE id=?").run(repository.id);
    const ci = recordCurrentCiSnapshot(repositories, repository.id, number, next, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(repository.id, number, next, identity, ci, true, 0, "manual");
    expect(job).toMatchObject({ state: "QUEUED", headSha: next });
    expect(current()).toMatchObject({ headSha: first });
    expect(current()?.jobId).toBeUndefined();
    const history = () => database.sqlite.query("SELECT * FROM completed_review_card_dismissals").all();
    const before = history();
    expect(hide()).toBe("conflict");
    expect(history()).toEqual(before);
    expect(repositories.getActiveReviewJobForHead(repository.id, number, next)?.id).toBe(job!.id);
  } finally {
    database.close();
  }
});

test.each([
  ["not_resolved", "new_request"],
  ["not_resolved", "not_resolved"],
  ["not_resolved", "stale_head"],
  ["not_resolved", "dismissed"],
  ["closed", "not_resolved"],
  ["closed", "buffered"],
])("#329 exact hidden Local replay after %s on the previous head and %s on this head", async (previousReason, staleReason) => {
  const { database, repositories } = fixture(false);
  try {
    const number = 355;
    const sha = head("8");
    // Discovery saw a previous head before this Local review was submitted.
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: head("7"),
      status: "STALE",
      staleReason: previousReason,
      observedAt: new Date(Date.now() - 2000).toISOString(),
    });
    const observeOpen = (reason: string, at: number) =>
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        status: "STALE",
        staleReason: reason,
        observedAt: new Date(at).toISOString(),
      });
    if (staleReason !== "buffered") observeOpen(staleReason, Date.now() - 1000);
    const publication = materialize(
      repositories,
      publicationIdentity(number, sha, "5", "CHANGES_REQUESTED"),
      "formal verdict",
    );
    setPublicationState(database, publication.action, "CONFIRMED");
    if (staleReason === "buffered") {
      // Discovery can persist its open result after a concurrent Local confirmation.
      await Bun.sleep(2);
      observeOpen("not_resolved", Date.now());
    }
    const current = () => cards(repositories).find((card) => card.pullRequestNumber === number);
    const local = current();
    if (local?.kind !== "COMPLETED") throw new Error("expected local completion");
    expect(local.completionSource).toBe("LOCAL_VERIFIED");
    const hide = () =>
      repositories.dismissCompletedCard(repository.id, number, sha, local.submittedAt, local.dismissalEpoch);
    expect(hide()).toBe("dismissed");
    expect(current()).toBeUndefined();
    expect(hide()).toBe("already_dismissed");
    expect(current()).toBeUndefined();
    const ci = recordCurrentCiSnapshot(repositories, repository.id, number, sha, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(repository.id, number, sha, identity, ci, true, 0, "manual");
    if (!job) throw new Error("expected same-head manual admission");
    expect(repositories.claimNextReviewJob()?.id).toBe(job.id);
    const history = () => database.sqlite.query("SELECT * FROM completed_review_card_dismissals").all();
    const before = history();
    expect(current()).toMatchObject({ kind: "RUNNING", jobId: job.id });
    expect(hide()).toBe("already_dismissed");
    const otherTime = new Date(Date.parse(local.submittedAt) + 1000).toISOString();
    expect(repositories.dismissCompletedCard(repository.id, number, sha, otherTime, otherTime)).toBe("conflict");
    const observe = (reason: string, offset: number) =>
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        status: "STALE",
        staleReason: reason,
        observedAt: new Date(Date.parse(otherTime) + offset).toISOString(),
      });
    observe("not_resolved", 0);
    expect(hide()).toBe("already_dismissed");
    expect(history()).toEqual(before);
    if (previousReason === "closed") observe("closed", 1);
    else if (staleReason === "not_resolved") {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: head("6"),
        status: "STALE",
        staleReason: "not_resolved",
        observedAt: new Date(Date.parse(otherTime) + 1).toISOString(),
      });
    } else observe("new_request", 1);
    expect(hide()).toBe("conflict");
    // A subsequent inconclusive read cannot undo a different head or a new request.
    observe("not_resolved", 2);
    expect(hide()).toBe("conflict");
    expect(history()).toEqual(before);
    expect(current()).toMatchObject({ kind: "RUNNING", jobId: job.id });
  } finally {
    database.close();
  }
});

test.each([
  false,
  true,
])("#329 hiding an older Local publication stays stale through same-head live review, prior observation=%s", async (prior) => {
  const { database, repositories } = fixture(false);
  try {
    const number = 357;
    const sha = head("8");
    if (prior)
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        status: "STALE",
        staleReason: "new_request",
        observedAt: new Date(Date.now() - 1000).toISOString(),
      });
    const current = () => cards(repositories).find((c) => c.pullRequestNumber === number);
    const publish = (digit: string) => {
      const publication = materialize(repositories, publicationIdentity(number, sha, digit), "formal verdict");
      setPublicationState(database, publication.action, "CONFIRMED");
      const card = current();
      if (card?.kind !== "COMPLETED") throw new Error("expected local completion");
      return card;
    };
    const first = publish("5");
    const hide = () =>
      repositories.dismissCompletedCard(repository.id, number, sha, first.submittedAt, first.dismissalEpoch);
    expect(hide()).toBe("dismissed");
    await Bun.sleep(2);
    const second = publish("6");
    expect(second.submittedAt).not.toBe(first.submittedAt);
    expect(hide()).toBe("conflict");
    const ci = recordCurrentCiSnapshot(repositories, repository.id, number, sha, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(repository.id, number, sha, identity, ci, true, 0, "manual");
    if (!job) throw new Error("expected manual job");
    expect(repositories.claimNextReviewJob()?.id).toBe(job.id);
    expect(current()).toMatchObject({ kind: "RUNNING", jobId: job.id });
    expect(hide()).toBe("conflict");
    expect(current()).toMatchObject({ kind: "RUNNING", jobId: job.id });
  } finally {
    database.close();
  }
});

test("a completed hide cannot mask merged evidence backed by a local formal publication", () => {
  const { database, repositories } = fixture(false);
  try {
    const number = 355;
    const sha = head("8");
    const publication = materialize(
      repositories,
      publicationIdentity(number, sha, "5", "CHANGES_REQUESTED"),
      "formal verdict",
    );
    setPublicationState(database, publication.action, "CONFIRMED");
    const current = () => cards(repositories).find((card) => card.pullRequestNumber === number);
    const local = current();
    if (local?.kind !== "COMPLETED") throw new Error("expected local completion");
    expect(local.completionSource).toBe("LOCAL_VERIFIED");
    const snapshot = {
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      reviewState: "CHANGES_REQUESTED" as const,
      submittedAt: new Date(Date.parse(local.submittedAt) - 1000).toISOString(),
    };
    repositories.recordCompletedReviewSnapshot({ ...snapshot, status: "RESOLVED" });
    const completed = current();
    if (completed?.kind !== "COMPLETED") throw new Error("expected resolved completion");
    expect(
      repositories.dismissCompletedCard(repository.id, number, sha, completed.submittedAt, completed.dismissalEpoch),
    ).toBe("dismissed");
    expect(current()).toBeUndefined();
    repositories.recordCompletedReviewSnapshot({ ...snapshot, status: "MERGED" });
    expect(repositories.dismissCompletedCard(repository.id, number, sha, local.submittedAt, local.dismissalEpoch)).toBe(
      "conflict",
    );
    expect(current()).toMatchObject({ kind: "COMPLETED", lane: "Inactive", tag: "MERGED WITHOUT FIX" });
    expect(repositories.dismissMergedCompletedReview(repository.id, number, sha, snapshot.submittedAt)).toBe(
      "dismissed",
    );
    expect(current()).toBeUndefined();
  } finally {
    database.close();
  }
});

test("a merged review outside the completed feed cannot resurrect a local hide action", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("8");
    const publication = materialize(
      repositories,
      publicationIdentity(355, sha, "5", "CHANGES_REQUESTED"),
      "formal verdict",
    );
    setPublicationState(database, publication.action, "CONFIRMED");
    const current = () => cards(repositories).find((card) => card.pullRequestNumber === 355);
    expect(current()).toMatchObject({ kind: "COMPLETED", completionSource: "LOCAL_VERIFIED" });
    const snapshot = {
      repositoryId: repository.id,
      pullRequestNumber: 355,
      headSha: sha,
      reviewState: "CHANGES_REQUESTED" as const,
      submittedAt: new Date(Date.now() - 1000).toISOString(),
    };
    repositories.recordCompletedReviewSnapshot({ ...snapshot, status: "MERGED" });
    expect(current()).toMatchObject({ lane: "Inactive", tag: "MERGED WITHOUT FIX" });
    for (let i = 0; i < 200; i++)
      repositories.recordCompletedReviewSnapshot({ ...snapshot, pullRequestNumber: 1000 + i, status: "RESOLVED" });
    const feed = repositories.dashboardStatus().completedReviews;
    expect(feed).toHaveLength(200);
    expect(feed.some((row) => row.pullRequestNumber === 355)).toBeFalse();
    expect(current()).toBeUndefined();
  } finally {
    database.close();
  }
});

test("completed-card dismissal rejects a stale same-head completion identity", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("4");
    const oldSubmittedAt = "2026-08-22T00:33:00.000Z";
    const newSubmittedAt = "2026-08-22T00:34:00.000Z";
    const recordCompletion = (submittedAt: string) =>
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 352,
        headSha: sha,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt,
      });
    recordCompletion(oldSubmittedAt);
    expect(repositories.dismissCompletedCard(repository.id, 352, sha, oldSubmittedAt, oldSubmittedAt)).toBe(
      "dismissed",
    );
    expect(repositories.dismissCompletedCard(repository.id, 352, sha, oldSubmittedAt, oldSubmittedAt)).toBe(
      "already_dismissed",
    );
    recordCompletion(newSubmittedAt);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 352)).toMatchObject([
      { kind: "COMPLETED", headSha: sha, submittedAt: newSubmittedAt },
    ]);
    expect(repositories.dismissCompletedCard(repository.id, 352, sha, oldSubmittedAt, oldSubmittedAt)).toBe("conflict");
    expect(
      database.sqlite
        .query<{ submitted_at: string }, [string, number]>(
          "SELECT submitted_at FROM completed_review_card_dismissals WHERE repository_id = ? AND pull_request_number = ? ORDER BY submitted_at",
        )
        .all(repository.id, 352),
    ).toEqual([{ submitted_at: oldSubmittedAt }]);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 352)).toMatchObject([
      { kind: "COMPLETED", headSha: sha, submittedAt: newSubmittedAt },
    ]);
    expect(repositories.dismissCompletedCard(repository.id, 352, sha, newSubmittedAt, newSubmittedAt)).toBe(
      "dismissed",
    );
    expect(cards(repositories).some((card) => card.pullRequestNumber === 352)).toBeFalse();
    expect(repositories.dismissCompletedCard(repository.id, 352, sha, newSubmittedAt, newSubmittedAt)).toBe(
      "already_dismissed",
    );
  } finally {
    database.close();
  }
});

test("completed-card dismissal targets the exact locally verified projection", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("4");
    const publication = materialize(repositories, publicationIdentity(35, sha, "5"), "dismiss verified 35");
    setPublicationState(database, publication.action, "CONFIRMED");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 35)).toMatchObject([
      { kind: "COMPLETED", completionSource: "LOCAL_VERIFIED", headSha: sha },
    ]);

    const completion = cards(repositories).find((card) => card.pullRequestNumber === 35);
    if (completion?.kind !== "COMPLETED") throw new Error("expected completed card");
    expect(
      repositories.dismissCompletedCard(repository.id, 35, sha, completion.submittedAt, completion.dismissalEpoch),
    ).toBe("dismissed");
    expect(cards(repositories).some((card) => card.pullRequestNumber === 35)).toBeFalse();
    expect(
      repositories.dismissCompletedCard(repository.id, 35, sha, completion.submittedAt, completion.dismissalEpoch),
    ).toBe("already_dismissed");
  } finally {
    database.close();
  }
});

test("pending publication preserves its card but hides CI from a superseded head", () => {
  const { database, repositories } = fixture();
  try {
    const a = head("9"),
      b = head("8"),
      number = 40;
    materialize(repositories, publicationIdentity(number, a, "4"), "pending 40");
    repositories.recordCiSnapshot(repository.id, number, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    const card = () => cards(repositories).find((item) => item.pullRequestNumber === number)!;
    const confirmed = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, confirmed, a)).toBe(true);
    expect(card()).toMatchObject({ kind: "QUEUED", lane: "Inactive", publicationState: "PENDING" });
    const read = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, read, b)).toBeTrue();
    expect(card()).toMatchObject({ kind: "QUEUED", lane: "Queued", publicationState: "PENDING", headSha: a });
    expect(card()).not.toHaveProperty("ciObservation");
  } finally {
    database.close();
  }
});

test("matching remote resolved evidence replaces an orphaned pending publication card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("9");
    materialize(repositories, publicationIdentity(40, sha, "4"), "pending 40");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 40)).toMatchObject([
      { kind: "QUEUED", publicationState: "PENDING", headSha: sha },
    ]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 40,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:40:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 40)).toMatchObject([
      {
        kind: "COMPLETED",
        completionSource: "REMOTE_VERIFIED",
        submittedAt: "2026-08-22T00:40:00.000Z",
        reviewState: "CHANGES_REQUESTED",
        headSha: sha,
      },
    ]);
  } finally {
    database.close();
  }
});

test("a live claimed job keeps its pending publication card In progress", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("c");
    const queued = repositories.recordCiAndEnqueue(repository.id, 34, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    expect(queued).not.toBeNull();
    if (!claimed?.claimToken || !claimed.evidenceEpoch) throw new Error("expected current claim");
    const pendingIdentity = {
      ...publicationIdentity(34, sha, "4"),
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ...(claimed.ciFingerprint === undefined ? {} : { ciFingerprint: claimed.ciFingerprint }),
    };
    const pending = materialize(repositories, pendingIdentity, "pending 34");
    database.sqlite
      .query("UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ? WHERE id = ?")
      .run(claimed.id, claimed.evidenceEpoch, pending.action.actionId);
    const card = () => cards(repositories).filter((candidate) => candidate.pullRequestNumber === 34);
    const current = {
      kind: "RUNNING",
      lane: "In progress",
      publicationState: "PENDING",
      jobId: claimed.id,
      headSha: sha,
    };
    expect(card()).toMatchObject([{ ...current, environmentLabel: "Local" }]);

    // Publication recovery never selects a worker, even if a legacy record still names one.
    database.sqlite.query("UPDATE review_runs SET phase = 'publication_recovery' WHERE id = ?").run(claimed.claimToken);
    const recovery = card();
    expect(recovery).toMatchObject([current]);
    expect(recovery[0]).not.toHaveProperty("environmentLabel");
  } finally {
    database.close();
  }
});

test("deferred publication projects an explicit retry gate and retry time", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    const deferredIdentity = publicationIdentity(35, sha, "5");
    const intent = materialize(repositories, deferredIdentity, "deferred 35");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId);
    if (!reservation) throw new Error("expected deferred publication reservation");
    const retryNotBefore = "2026-08-22T00:35:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        retryNotBefore,
        "rate limited",
      ),
    ).toBeTrue();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 35)).toMatchObject([
      {
        kind: "PUBLICATION_RETRYING",
        lane: "In progress",
        publicationState: "DEFERRED",
        tag: "PUBLICATION RETRY",
        copy: "Publication retry is deferred.",
        retryNotBefore,
      },
    ]);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 35)).not.toHaveProperty("environmentLabel");
  } finally {
    database.close();
  }
});

test("#376 a live publication handoff and its recovery are Finalizing on the same Running card", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const sha = head("c");
    const number = 764;
    const pullRequestUrl = `https://github.com/acme/cards/pull/${number}`;
    expect(repositories.recordCiAndEnqueue(repository.id, number, sha, "PASSED", undefined, identity)).not.toBeNull();
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch) throw new Error("expected current claim");
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === number);
    expect(phaseOf(card())).toBe("Preparing");
    // A same-head CI-failure notice is not this claim's review publication, even
    // when its owner columns name the job, its epoch or its exact claim.
    const notice = materialize(
      repositories,
      {
        ...publicationIdentity(number, sha, "4"),
        evidenceEpoch: claimed.evidenceEpoch,
        ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
        ...(claimed.ciFingerprint === undefined ? {} : { ciFingerprint: claimed.ciFingerprint }),
      },
      `notice ${number}`,
    );
    for (const ownerClaim of [null, claimed.claimToken]) {
      database.sqlite
        .query(
          "UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ? WHERE id = ?",
        )
        .run(claimed.id, claimed.evidenceEpoch, ownerClaim, notice.action.actionId);
      expect(phaseOf(card())).toBe("Preparing");
    }
    database.sqlite
      .query(
        "UPDATE action_reservations SET owner_job_id = NULL, owner_job_epoch = NULL, owner_claim_token = NULL WHERE id = ?",
      )
      .run(notice.action.actionId);

    // The exact native review publication of this claim is the handoff.
    const nativeIdentity: PublicationIntentV2Identity = {
      channel: "review",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      baseSha,
      verdict: "APPROVED",
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ...(claimed.ciFingerprint === undefined ? {} : { ciFingerprint: claimed.ciFingerprint }),
      reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: identity.observedDescriptionDigest,
      projectionDigest: identity.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
      }),
    };
    const nativeBody = `## Verdict\n\n**APPROVED**\n\nNo blocking findings.\n\nparang @parang-reviewer\n\n${publicationMarkerV2(nativeIdentity)}`;
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
    repositories.materializePublicationIntentV2({
      ...nativeIdentity,
      body: nativeBody,
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
      nativeAuthority: {
        jobId: claimed.id,
        jobClaimToken: claimed.claimToken,
        sourceSnapshotDigest: sha256("source snapshot"),
        acceptedSynthesisDigest: sha256("accepted synthesis"),
        bodyDigest: sha256(nativeBody),
      },
    });
    const current = {
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      publicationState: "PENDING",
      jobId: claimed.id,
      headSha: sha,
    };
    expect(card()).toMatchObject({ ...current, environmentLabel: "Local", phase: "Finalizing" });
    expect(renderedPhase(app, repositories, pullRequestUrl)).toMatchObject({
      lane: "In progress",
      badges: ["Finalizing"],
      tones: ["tone-ok"],
      environment: "Local",
    });
    const rendered = overviewCard(app.document, pullRequestUrl);
    expect(rendered.textContent).not.toMatch(/Approved|Completed/);

    database.sqlite.query("UPDATE review_runs SET phase = 'publication_recovery' WHERE id = ?").run(claimed.claimToken);
    expect(card()).toMatchObject({ ...current, phase: "Finalizing" });
    expect(card()).not.toHaveProperty("environmentLabel");
  } finally {
    database.close();
  }
});

test("#057edge #376 a CI-failure notice in deferred retry or ambiguous reconciliation keeps its generic publication badge, retry time and lane rules", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const retrying = 765;
    const retryingUrl = `https://github.com/acme/cards/pull/${retrying}`;
    const intent = materialize(repositories, publicationIdentity(retrying, head("d"), "5"), `deferred ${retrying}`);
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId);
    if (!reservation) throw new Error("expected deferred publication reservation");
    const retryNotBefore = "2026-08-22T00:35:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        retryNotBefore,
        "rate limited",
      ),
    ).toBeTrue();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === retrying)).toMatchObject([
      {
        kind: "PUBLICATION_RETRYING",
        lane: "In progress",
        publicationState: "DEFERRED",
        tag: "PUBLICATION RETRY",
        copy: "Publication retry is deferred.",
        retryNotBefore,
      },
    ]);
    // A CI-failure notice is not a review result or review publication.
    expect(cards(repositories).find((card) => card.pullRequestNumber === retrying)).not.toHaveProperty("phase");
    expect(renderedPhase(app, repositories, retryingUrl)).toMatchObject({
      lane: "In progress",
      badges: ["Publication retry"],
      tones: ["tone-neutral"],
    });
    expect(overviewCard(app.document, retryingUrl).textContent).toContain("Retry after");

    const reconciling = 766;
    const reconcilingUrl = `https://github.com/acme/cards/pull/${reconciling}`;
    const sha = head("9");
    const epochA = materialize(repositories, publicationIdentity(reconciling, sha, "6"), "epoch A");
    setPublicationState(database, epochA.action, "AMBIGUOUS");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === reconciling)).toMatchObject([
      {
        kind: "PUBLICATION_RECONCILING",
        lane: "In progress",
        publicationState: "AMBIGUOUS",
        tag: "PUBLICATION RECONCILIATION",
      },
    ]);
    expect(cards(repositories).find((card) => card.pullRequestNumber === reconciling)).not.toHaveProperty("phase");
    expect(renderedPhase(app, repositories, reconcilingUrl)).toMatchObject({
      lane: "In progress",
      badges: ["Publication reconciliation"],
      tones: ["tone-neutral"],
    });

    // Terminal absence leaves the lane, and a new epoch's queued publication has no live phase.
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    if (!work) throw new Error("expected reconciliation work");
    expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
      "inconclusive",
    );
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(work.actionId);
    const confirmedAbsence = repositories.claimPublicationReconciliationWork(1)[0];
    if (!confirmedAbsence) throw new Error("expected repeated reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...confirmedAbsence, observation: "NOT_OBSERVED" }),
    ).toBe("absent");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === reconciling)).toEqual([]);
    materialize(repositories, publicationIdentity(reconciling, sha, "7"), "epoch B");
    const queued = cards(repositories).filter((card) => card.pullRequestNumber === reconciling);
    expect(queued).toMatchObject([{ kind: "QUEUED", publicationState: "PENDING" }]);
    expect(queued[0]).not.toHaveProperty("phase");
  } finally {
    database.close();
  }
});

test("#057edge #376 this claim's own review publication in deferred retry or ambiguous reconciliation is Finalizing with its reason and retry time", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const retrying = 767;
    const retryingUrl = `https://github.com/acme/cards/pull/${retrying}`;
    const { claimed, action: deferred } = boundReviewPublication(repositories, retrying, head("d"));
    // A review publication is reserved only by its own live claim.
    const reservation = repositories.reservePublicationIntentV2(deferred.intentId, deferred.actionId, {
      jobId: claimed.id,
      jobEpoch: claimed.evidenceEpoch!,
      jobClaimToken: claimed.claimToken!,
    });
    if (!reservation) throw new Error("expected deferred review publication reservation");
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        deferred.intentId,
        deferred.actionId,
        reservation.claimToken,
        retryNotBefore,
        "rate limited",
      ),
    ).toBeTrue();
    expect(
      repositories.deferReviewJob(claimed.id, claimed.claimToken!, completion("review_session_stale"), retryNotBefore),
    ).toBeTrue();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === retrying)).toMatchObject([
      {
        kind: "PUBLICATION_RETRYING",
        lane: "In progress",
        publicationState: "DEFERRED",
        tag: "PUBLICATION RETRY",
        copy: "Publication retry is deferred.",
        retryNotBefore,
        phase: "Finalizing",
      },
    ]);
    expect(renderedPhase(app, repositories, retryingUrl)).toMatchObject({
      lane: "In progress",
      badges: ["Finalizing"],
      tones: ["tone-ok"],
    });
    const retryCard = overviewCard(app.document, retryingUrl);
    expect(retryCard.textContent).toContain("Retry after");
    expect(retryCard.textContent).not.toMatch(/Approved|Completed/);
    expect(accessibleDetail(retryCard)).toMatch(/publication retry/i);
    // Base showed the retry distinction as visible badge text; under Finalizing it must stay
    // visible beside the single phase badge, not only in a `title` or screen-reader-only text.
    expect(visibleDetail(retryCard)).toMatch(/publication retry/i);
    expect(retryCard.querySelectorAll(".card-state .badge")).toHaveLength(1);

    const reconciling = 768;
    const reconcilingUrl = `https://github.com/acme/cards/pull/${reconciling}`;
    const ambiguous = boundReviewPublication(repositories, reconciling, head("9"));
    setPublicationState(database, ambiguous.action, "AMBIGUOUS");
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(ambiguous.claimed.id);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === reconciling)).toMatchObject([
      {
        kind: "PUBLICATION_RECONCILING",
        lane: "In progress",
        publicationState: "AMBIGUOUS",
        tag: "PUBLICATION RECONCILIATION",
        phase: "Finalizing",
      },
    ]);
    expect(renderedPhase(app, repositories, reconcilingUrl)).toMatchObject({
      lane: "In progress",
      badges: ["Finalizing"],
      tones: ["tone-ok"],
    });
    const reconcilingCard = overviewCard(app.document, reconcilingUrl);
    expect(reconcilingCard.textContent).not.toMatch(/Approved|Completed/);
    expect(accessibleDetail(reconcilingCard)).toMatch(/reconciliation/i);
    expect(visibleDetail(reconcilingCard)).toMatch(/reconciliation/i);
    expect(visibleDetail(reconcilingCard)).not.toMatch(/publication retry/i);
    expect(reconcilingCard.querySelectorAll(".card-state .badge")).toHaveLength(1);
  } finally {
    database.close();
  }
});

test("#376 an orphaned pending publication and its remote completion never carry a live phase", () => {
  const { database, repositories } = fixture(false);
  try {
    const number = 767;
    const sha = head("9");
    materialize(repositories, publicationIdentity(number, sha, "4"), `pending ${number}`);
    const orphan = cards(repositories).filter((card) => card.pullRequestNumber === number);
    expect(orphan).toMatchObject([{ kind: "QUEUED", publicationState: "PENDING" }]);
    expect(orphan[0]).not.toHaveProperty("phase");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:40:00.000Z",
    });
    const completed = cards(repositories).filter((card) => card.pullRequestNumber === number);
    expect(completed).toMatchObject([{ kind: "COMPLETED", reviewState: "APPROVED" }]);
    expect(completed[0]).not.toHaveProperty("phase");
  } finally {
    database.close();
  }
});

test("failed current job without unresolved publication is inactive rather than synthetic reconciliation", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 36,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-22T00:36:00.000Z",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 36, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected current job claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "worker failed");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 36)).toMatchObject([
      {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
      },
    ]);
  } finally {
    database.close();
  }
});

test("terminal ABSENT does not keep stale reconciliation and a new epoch is independently queued", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("9");
    const epochA = publicationIdentity(29, sha, "6");
    const publicationA = materialize(repositories, epochA, "epoch A");
    setPublicationState(database, publicationA.action, "AMBIGUOUS");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 29)).toMatchObject([
      {
        kind: "PUBLICATION_RECONCILING",
        lane: "In progress",
        publicationState: "AMBIGUOUS",
        tag: "PUBLICATION RECONCILIATION",
        copy: "Publication requires reconciliation.",
      },
    ]);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 29)).not.toHaveProperty("environmentLabel");
    const workA = repositories.claimPublicationReconciliationWork(1)[0];
    if (!workA) throw new Error("expected epoch A reconciliation work");
    expect(repositories.applyPublicationReconciliationObservation({ ...workA, observation: "NOT_OBSERVED" })).toBe(
      "inconclusive",
    );
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(workA.actionId);
    const confirmedAbsence = repositories.claimPublicationReconciliationWork(1)[0];
    if (!confirmedAbsence) throw new Error("expected repeated epoch A reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...confirmedAbsence, observation: "NOT_OBSERVED" }),
    ).toBe("absent");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 29)).toEqual([]);

    const epochB = publicationIdentity(29, sha, "7");
    materialize(repositories, epochB, "epoch B");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 29)).toMatchObject([
      { kind: "QUEUED", publicationState: "PENDING" },
    ]);
  } finally {
    database.close();
  }
});

test("cards include the observed pull request author handle", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("f");
    repositories.recordPullRequestAuthor(repository.id, 37, "octocat");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 37,
      headSha: sha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 37, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 37)).toMatchObject([
      { authorLogin: "octocat" },
    ]);
  } finally {
    database.close();
  }
});

function failManualReview(repositories: Repositories, number: number, sha: string, code = "runtime_failure") {
  const snapshot = recordCurrentCiSnapshot(repositories, repository.id, number, sha, "PASSED");
  const job = repositories.enqueueReviewForPassedHead(
    repository.id,
    number,
    sha,
    identity,
    snapshot,
    true,
    0,
    "manual",
  );
  if (!job) throw new Error("expected manual job");
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("expected manual claim");
  repositories.failReviewJob(
    claimed.id,
    claimed.claimToken,
    "private execution diagnostic",
    {
      phase: "controller",
      code,
    },
    { kind: "runtime_failure", code, retry: "none", phase: "controller", detail: { phase: "controller", code } },
  );
  return claimed;
}

test.each([
  "runtime_failure",
  "gjc_no_review_submitted",
])("manual %s without an assignment request remains Inactive", (code) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const failed = failManualReview(repositories, 55, sha, code);
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?")
        .get(repository.id, 55),
    ).toEqual({ count: 0 });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "FAILED",
      jobId: failed.id,
      headSha: sha,
      reason: code,
    });
  } finally {
    database.close();
  }
});

test("a manual retry and subsequent completion supersede the previous failure", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([{ kind: "INACTIVE" }]);
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 55, sha, "PASSED");
    const retried = repositories.enqueueReviewForPassedHead(
      repository.id,
      55,
      sha,
      { ...identity, requestEpoch: new Date().toISOString() },
      snapshot,
      true,
      0,
      "manual",
    );
    if (!retried) throw new Error("expected manual retry");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([{ kind: "QUEUED" }]);
    const claim = repositories.claimNextReviewJob();
    if (!claim?.claimToken) throw new Error("expected retry claim");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([{ kind: "RUNNING" }]);
    repositories.completeReviewJob(claim.id, claim.claimToken, "APPROVED", { publicationBody: "manual review" });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "COMPLETED" });
  } finally {
    database.close();
  }
});

test.each([
  "COMMENTED",
  "APPROVED",
] as const)("verified %s review takes precedence over a manual failure", (reviewState) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: sha,
      status: "RESOLVED",
      reviewState,
      submittedAt: new Date().toISOString(),
      ...(reviewState === "COMMENTED" ? { verifiedCommentReview: true } : {}),
    });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "COMPLETED", reviewState, completionSource: "REMOTE_VERIFIED" });
  } finally {
    database.close();
  }
});

test.each([
  "new_head",
  "closed",
  "merged",
  "merged_with_fix",
  "dismissed",
  "new_request",
  "stale_head",
  "merged_without_fix",
] as const)("manual failure respects %s disposition", (disposition) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    if (disposition === "merged_without_fix") {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 55,
        headSha: sha,
        status: "MERGED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt: new Date().toISOString(),
      });
      expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
        { kind: "COMPLETED", tag: "MERGED WITHOUT FIX" },
      ]);
    } else {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 55,
        headSha: disposition === "new_head" || disposition === "stale_head" ? head("f") : sha,
        status: "STALE",
        staleReason: disposition === "new_head" ? "not_resolved" : disposition,
      });
      // A newer head keeps the failure and its Retry, which reviews that head; so does a dismissed review. Only a
      // closed or merged pull request, or a newer request, hides it.
      expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject(
        disposition === "new_head" || disposition === "stale_head" || disposition === "dismissed"
          ? [{ kind: "INACTIVE", headSha: sha }]
          : [],
      );
    }
  } finally {
    database.close();
  }
});

test.each([
  "PASSED",
  "FAILED",
  "PENDING",
] as const)("newer %s CI head suppresses the old manual failure before review polling catches up", (status) => {
  const { database, repositories } = fixture(false);
  try {
    const previousHead = head("d");
    const currentHead = head("e");
    const failed = failManualReview(repositories, 55, previousHead);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: previousHead,
      status: "STALE",
      staleReason: "stale_head",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
      { kind: "INACTIVE", jobId: failed.id },
    ]);
    recordCurrentCiSnapshot(repositories, repository.id, 55, currentHead, status, undefined, status === "PENDING");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: currentHead,
      status: "STALE",
      staleReason: "stale_head",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
  } finally {
    database.close();
  }
});

test("manual failure is shown whichever head completed-review polling last observed", () => {
  const { database, repositories } = fixture(false);
  try {
    const currentHead = head("e");
    const failed = failManualReview(repositories, 55, currentHead);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: head("d"),
      status: "STALE",
      staleReason: "stale_head",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
      { kind: "INACTIVE", jobId: failed.id, headSha: currentHead },
    ]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: currentHead,
      status: "STALE",
      staleReason: "stale_head",
    });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "INACTIVE", jobId: failed.id, headSha: currentHead });
  } finally {
    database.close();
  }
});

test.each([
  "APPROVED",
  "COMMENTED",
] as const)("late stale-head discovery of an older %s review retains the current-head manual failure", (reviewState) => {
  const { database, repositories } = fixture(false);
  try {
    const olderHead = head("d");
    const currentHead = head("e");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: olderHead,
      status: "RESOLVED",
      reviewState,
      submittedAt: "2000-01-01T00:00:00.000Z",
      ...(reviewState === "COMMENTED" ? { verifiedCommentReview: true } : {}),
    });
    const failed = failManualReview(repositories, 55, currentHead);
    const observedAt = new Date(Date.now() + 1_000).toISOString();
    expect(Date.parse(observedAt)).toBeGreaterThan(Date.parse(failed.requestedAt));
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: currentHead,
      status: "STALE",
      staleReason: "stale_head",
      observedAt,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?")
        .get(repository.id, 55),
    ).toEqual({ count: 0 });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "INACTIVE", tag: "FAILED", headSha: currentHead, jobId: failed.id });
    expect(repositories.dashboardStatus().completedReviews.filter((review) => review.pullRequestNumber === 55)).toEqual(
      [],
    );
  } finally {
    database.close();
  }
});

test.each([
  "new_request",
  "stale_head",
] as const)("a newer manual failure survives older %s invalidation", (staleReason) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: sha,
      status: "STALE",
      staleReason,
      observedAt: "2000-01-01T00:00:00.000Z",
    });
    const failed = failManualReview(repositories, 55, sha);
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId: failed.id });
  } finally {
    database.close();
  }
});

test("a changes-requested review whose manual re-run failed keeps its merged-without-fix card after the merge", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const submittedAt = new Date(Date.now() - 60_000).toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 57,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt,
    });
    // The operator runs the head again later; that run fails.
    const snapshot = recordCurrentCiSnapshot(repositories, repository.id, 57, sha, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(
      repository.id,
      57,
      sha,
      { ...identity, requestEpoch: new Date().toISOString() },
      snapshot,
      true,
      0,
      "manual",
    );
    if (!job) throw new Error("expected manual job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected manual claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "transient failure");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 57)).toMatchObject([
      { kind: "INACTIVE", tag: "FAILED", jobId: claimed.id },
    ]);
    // The pull request merges without a fix.
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 57,
      headSha: sha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt,
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 57)).toMatchObject([
      { kind: "COMPLETED", tag: "MERGED WITHOUT FIX" },
    ]);
  } finally {
    database.close();
  }
});

test("dismissing merged-without-fix evidence does not resurrect the old manual failure", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    const submittedAt = new Date().toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: sha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt,
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
      { tag: "MERGED WITHOUT FIX" },
    ]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 55, sha, submittedAt)).toBe("dismissed");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
  } finally {
    database.close();
  }
});

test("manual summary rejection remains an inactive retryable card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 38, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      38,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected queued manual review");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed manual review");
    repositories.failReviewJob(
      claimed.id,
      claimed.claimToken,
      "controller_summary_rejected",
      { phase: "controller", code: "controller_summary_rejected" },
      {
        kind: "retryable_lane_runtime_failure",
        code: "controller_summary_rejected",
        detail: { phase: "controller", code: "controller_summary_rejected" },
        retry: "none",
        phase: "controller",
      },
    );
    // A manual request of the head starts a new review, like every other failed one.
    expect(repositories.manualReviewRequestDisposition(repository.id, 38, sha, identity.baseSha)).toEqual({
      outcome: "admit",
    });
    const failed = cards(repositories).filter((card) => card.pullRequestNumber === 38);
    expect(failed).toMatchObject([{ kind: "INACTIVE", tag: "FAILED", reason: "controller_summary_rejected" }]);
    // The operator's Retry is offered for every failed review, whatever its code.
    expect(failed[0]).toMatchObject({ retryable: true });
  } finally {
    database.close();
  }
});

test("manual publication completion remains visible without a formal-review snapshot", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 39, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      39,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected queued manual review");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed manual review");
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {
      publicationBody: "<!-- parang:manual-comment -->",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 39)).toMatchObject([
      { kind: "COMPLETED", tag: "APPROVED", headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("not_resolved polling cannot downgrade an exact-head resolved card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:01:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: sha,
      status: "STALE",
      staleReason: "not_resolved",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 30)).toMatchObject([
      { kind: "COMPLETED", tag: "APPROVED", headSha: sha, completionSource: "REMOTE_VERIFIED" },
    ]);
  } finally {
    database.close();
  }
});

test("a genuinely newer request epoch supersedes the prior exact-head completion", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 31,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:01:00.000Z",
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 31,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-22T00:02:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 31)).toMatchObject([
      { kind: "REQUESTED_AWAITING_CI", headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("manual card change times follow enqueue, exact attempts, deferral and failure, never heartbeat or retry deadlines", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 401, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      401,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    const requestedAt = "2026-08-22T00:01:00.000Z";
    const startedAt = "2026-08-22T00:02:00.000Z";
    const deferredAt = "2026-08-22T00:03:00.000Z";
    const restartedAt = "2026-08-22T00:04:00.000Z";
    const failedAt = "2026-08-22T00:05:00.000Z";
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    database.sqlite.query("UPDATE review_jobs SET requested_at = ? WHERE id = ?").run(requestedAt, queued.id);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: requestedAt }]);

    const first = repositories.claimNextReviewJob();
    if (!first?.claimToken) throw new Error("expected first claim");
    database.sqlite.query("UPDATE review_jobs SET started_at = ? WHERE id = ?").run(startedAt, first.id);
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(startedAt, first.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "RUNNING", updatedAt: startedAt }]);
    expect(repositories.heartbeatReviewJob(first.id, first.claimToken)).toBe("renewed");
    expect(cards(repositories)).toMatchObject([{ kind: "RUNNING", updatedAt: startedAt }]);

    expect(
      repositories.deferReviewJob(first.id, first.claimToken, completion("review_session_stale"), retryNotBefore),
    ).toBeTrue();
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(deferredAt, first.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: deferredAt, retryNotBefore }]);
    expect(cards(repositories)).toMatchObject([{ updatedAt: deferredAt }]);

    database.sqlite.query("UPDATE review_jobs SET retry_not_before = NULL WHERE id = ?").run(first.id);
    recordCurrentCiSnapshot(repositories, repository.id, 401, sha, "PASSED");
    const second = repositories.claimNextReviewJob();
    if (!second?.claimToken) throw new Error("expected second claim");
    database.sqlite.query("UPDATE review_jobs SET started_at = ? WHERE id = ?").run(restartedAt, second.id);
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(restartedAt, second.claimToken);
    // A historical attempt with an implausibly late finish must not own a live card.
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(retryNotBefore, first.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "RUNNING", updatedAt: restartedAt }]);
    repositories.failReviewJob(second.id, second.claimToken, "controller_summary_rejected");
    database.sqlite.query("UPDATE review_jobs SET finished_at = ? WHERE id = ?").run(failedAt, second.id);
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(failedAt, second.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "INACTIVE", tag: "FAILED", updatedAt: failedAt }]);
  } finally {
    database.close();
  }
});

test("a legitimate live CI fingerprint refresh retains the deferred attempt change time", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const snapshot = recordCurrentCiSnapshot(
      repositories,
      repository.id,
      411,
      sha,
      "PASSED",
      undefined,
      false,
      "a".repeat(64),
    );
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      411,
      sha,
      identity,
      snapshot,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    const claim = repositories.claimNextReviewJob();
    if (!claim?.claimToken) throw new Error("expected live claim");
    const requestedAt = "2026-08-22T00:01:00.000Z",
      startedAt = "2026-08-22T00:02:00.000Z",
      deferredAt = "2026-08-22T00:03:00.000Z";
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, started_at = ? WHERE id = ?")
      .run(requestedAt, startedAt, claim.id);
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(startedAt, claim.claimToken);
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        411,
        sha,
        "PASSED",
        undefined,
        identity,
        false,
        false,
        0,
        "b".repeat(64),
      )?.id,
    ).toBe(claim.id);
    const fingerprints = database.sqlite
      .query<{ job_ci: string; run_ci: string }, [string]>(
        "SELECT jobs.ci_fingerprint AS job_ci, runs.ci_fingerprint AS run_ci FROM review_jobs jobs JOIN review_runs runs ON runs.id=jobs.claim_token WHERE jobs.id=?",
      )
      .get(claim.id)!;
    // The claimed row keeps the CI authorization it was claimed under.
    expect(fingerprints.job_ci).toBe(fingerprints.run_ci);
    expect(repositories.deferReviewJob(claim.id, claim.claimToken, completion("review_session_stale"))).toBeTrue();
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(deferredAt, claim.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: deferredAt }]);
  } finally {
    database.close();
  }
});

test("long unchanged CI histories resolve the current change boundary without quadratic rescans", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b"),
      requestedAt = "2026-08-22T00:01:00.000Z",
      changedAt = "2026-08-22T00:02:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 412,
      headSha: sha,
      source: "poll",
    });
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 412")
      .run(requestedAt);
    database.sqlite
      .query(`WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<12000)
      INSERT INTO ci_snapshots(id,repository_id,pull_request_number,head_sha,status,running,observed_at,review_config_id,policy_digest,display_ci_observed_at,ci_evaluator_version,rollup_state,ci_policy_result,ci_activity)
      SELECT 'long-ci-'||n,?,412,?,'PENDING',1,CASE WHEN n=1 THEN ? ELSE '2026-08-22T00:03:00.000Z' END,?,?,?,1,'PENDING','SATISFIED','in_progress' FROM sequence`)
      .run(repository.id, sha, changedAt, reviewConfigId, repository.policyDigest, new Date().toISOString());
    confirmDashboardHead(repositories, 412, sha);
    expect(cards(repositories)).toMatchObject([{ kind: "REQUESTED_AWAITING_CI", updatedAt: changedAt }]);
  } finally {
    database.close();
  }
}, 5000);

test("current CI moves request and queued cards between lanes without changing their jobs or actions", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const queued = queueAutomaticJob(database, repositories, 623, sha);
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 624,
      headSha: sha,
      source: "poll",
      requestAuthority: "assignment",
    });
    confirmDashboardHead(repositories, 623, sha);
    confirmDashboardHead(repositories, 624, sha);
    const record = (status: "PASSED" | "FAILED" | "PENDING", running = false, current = true) => {
      for (const number of [623, 624])
        repositories.recordCiSnapshot(repository.id, number, sha, status, undefined, running, undefined, {
          ...identity,
          ...(current ? {} : { reviewConfigId: "1".repeat(64) }),
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1,
          rollupState: status === "PASSED" ? "SUCCESS" : status === "FAILED" ? "FAILURE" : "PENDING",
          ciPolicyResult: "SATISFIED",
          ...(status === "PENDING" && running ? { ciActivity: "in_progress" as const } : {}),
        });
    };
    const check = (lane: string, queuedKind: string, requestedKind: string, badge: string) => {
      const status = repositories.dashboardStatus();
      const selected = status.cards.filter((card) => card.pullRequestNumber === 623 || card.pullRequestNumber === 624);
      expect(selected).toHaveLength(2);
      expect(selected.find((card) => card.pullRequestNumber === 623)).toMatchObject({
        kind: queuedKind,
        lane,
        jobId: queued.id,
        cancellable: true,
      });
      expect(selected.find((card) => card.pullRequestNumber === 624)).toMatchObject({ kind: requestedKind, lane });
      expect(selected.find((card) => card.pullRequestNumber === 624)).not.toHaveProperty("retryable");
      expect(selected.find((card) => card.pullRequestNumber === 624)).not.toHaveProperty("unresolvedPost");
      app.client.drawCards({ ...status, cards: selected });
      const renderedLane = [...app.document.querySelectorAll("#board .lane")].find(
        (node) => node.querySelector("h3")?.textContent === lane,
      )!;
      expect(renderedLane.querySelector(".lane-count")?.textContent).toBe("2");
      expect(renderedLane.querySelectorAll(".card")).toHaveLength(2);
      for (const number of [623, 624]) {
        const rendered = overviewCard(app.document, `https://github.com/acme/cards/pull/${number}`);
        expect(rendered.closest(".lane")?.querySelector("h3")?.textContent).toBe(lane);
        expect(rendered.querySelector(".badge")?.textContent).toBe(badge);
      }
      expect(
        overviewCard(app.document, `https://github.com/acme/cards/pull/623`).querySelector(
          '[aria-label^="Stop review"]',
        ),
      ).not.toBeNull();
      const requestCard = overviewCard(app.document, `https://github.com/acme/cards/pull/624`);
      expect(requestCard.querySelector('[aria-label^="Retry review"]')).toBeNull();
      expect(requestCard.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
      expect(
        database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)
          ?.state,
      ).toBe("QUEUED");
    };
    record("PASSED");
    check("Queued", "QUEUED", "REQUESTED_AWAITING_ADMISSION", "Ready");
    record("FAILED");
    for (const number of [623, 624]) {
      const confirmed = repositories.captureDashboardHeadRead(repository.id, number);
      expect(repositories.commitDashboardHeadRead(repository.id, number, confirmed, sha)).toBe(true);
    }
    check("Inactive", "QUEUED", "CI_BLOCKED", "CI failed");
    record("PENDING", true);
    check("Queued", "QUEUED", "REQUESTED_AWAITING_CI", "CI in progress");
    record("PASSED");
    check("Queued", "QUEUED", "REQUESTED_AWAITING_ADMISSION", "Ready");
    record("FAILED", false, false);
    check("Queued", "QUEUED", "REQUESTED_AWAITING_CI", "Review requested");
  } finally {
    database.close();
  }
});

test.each([false, true])("historical completion rows cannot establish a newer head for queued job=%s", (hasJob) => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    const job = hasJob ? queueAutomaticJob(database, repositories, 623, sha) : undefined;
    if (!hasJob)
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 623,
        headSha: sha,
        source: "poll",
        requestAuthority: "assignment",
      });
    repositories.recordCiSnapshot(repository.id, 623, sha, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    const observedAt = new Date(Date.now() - 30_000).toISOString();
    database.sqlite.query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 623").run(observedAt);
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE pull_request_number = 623").run(observedAt);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 623)).toMatchObject([{ lane: "Queued" }]);
    const currentRead = repositories.captureDashboardHeadRead(repository.id, 623);
    expect(repositories.commitDashboardHeadRead(repository.id, 623, currentRead, sha)).toBe(true);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 623)).toMatchObject([{ lane: "Inactive" }]);
    // A live completed-review scan and a delayed review webhook both write this
    // shape. The insertion timestamp does not prove which source supplied it.
    for (const snapshot of [
      { status: "STALE" as const, staleReason: "not_resolved" },
      { status: "RESOLVED" as const, reviewState: "APPROVED" as const, submittedAt: "2025-12-01T00:00:00.000Z" },
    ]) {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 623,
        headSha: head("c"),
        ...snapshot,
        observedAt: new Date().toISOString(),
      });
      expect(cards(repositories).filter((card) => card.pullRequestNumber === 623)).toMatchObject([
        { kind: hasJob ? "QUEUED" : "CI_BLOCKED", lane: "Inactive", headSha: sha },
      ]);
    }
    if (job)
      expect(
        database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
          ?.state,
      ).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test.each([false, true])("confirmed current PR reads fence historical CI for queued job=%s", async (hasJob) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const number = 623;
    const a = head("a"),
      b = head("b");
    const job = hasJob ? queueAutomaticJob(database, repositories, number, a) : undefined;
    if (!hasJob)
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: a,
        source: "poll",
        requestAuthority: "assignment",
      });
    repositories.recordCiSnapshot(repository.id, number, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    const card = () => cards(repositories).find((item) => item.pullRequestNumber === number)!;
    const readA = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, readA, a)).toBe(true);
    expect(card().lane).toBe("Inactive");
    const beforeCard = card();
    const retryBefore = job === undefined ? undefined : repositories.operatorRetryDisposition(job.id);
    const actions = (item: DashboardCard) => ({
      jobId: item.jobId,
      cancellable: item.cancellable,
      cancellation: item.cancellation,
      retryable: item.retryable,
      unresolvedPost: item.unresolvedPost,
    });
    const render = () => {
      const status = repositories.dashboardStatus();
      app.client.drawCards({ ...status, cards: status.cards.filter((item) => item.pullRequestNumber === number) });
      return overviewCard(app.document, `https://github.com/acme/cards/pull/${number}`);
    };
    const beforeRendered = render();
    expect(beforeRendered.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
    expect(beforeRendered.querySelector(".badge")?.textContent).toBe("CI failed");
    expect(Boolean(beforeRendered.querySelector('[aria-label^="Stop review"]'))).toBe(hasJob);
    const ciCursor = repositories.captureCiObservationCursor(repository.id, number);
    const displayCiObservedAt = new Date().toISOString();
    const readB = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, readB, b)).toBe(true);
    expect(card()).toMatchObject({ lane: "Queued", kind: hasJob ? "QUEUED" : "REQUESTED_AWAITING_CI" });
    expect(actions(card())).toEqual(actions(beforeCard));
    expect(job === undefined ? undefined : repositories.operatorRetryDisposition(job.id)).toEqual(retryBefore);
    expect(card()).not.toHaveProperty("ciObservation");
    expect(card()).not.toHaveProperty("ciStatus");
    const movedRendered = render();
    expect(Boolean(movedRendered.querySelector('[aria-label^="Stop review"]'))).toBe(hasJob);
    expect(movedRendered.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
    expect(movedRendered.querySelector(".badge")?.textContent).toBe("Review requested");
    for (const label of ["Stop review", "Retry review", "Dismiss", "Hide"]) {
      expect(Boolean(movedRendered.querySelector(`[aria-label^="${label}"]`))).toBe(
        Boolean(beforeRendered.querySelector(`[aria-label^="${label}"]`)),
      );
    }
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: a,
      status: "STALE",
      staleReason: "not_resolved",
    });
    expect(card()).toMatchObject({ lane: "Queued", kind: hasJob ? "QUEUED" : "REQUESTED_AWAITING_CI" });
    // The older CI read can still pass its own cursor CAS, but cannot replace a current GET.
    expect(
      repositories.recordCiSnapshotIfCurrent({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: a,
        status: "FAILED",
        running: false,
        observationPolicy: { ...identity, displayCiObservedAt },
        ciSnapshotCursor: ciCursor,
      }),
    ).toBeDefined();
    expect(card()).toMatchObject({ lane: "Queued", kind: hasJob ? "QUEUED" : "REQUESTED_AWAITING_CI" });
    if (job) expect(card()).toMatchObject({ jobId: job.id, cancellable: true });
    repositories.recordCiSnapshot(repository.id, number, a, "FAILED", undefined, false, undefined, {
      ...identity,
      reviewConfigId: "1".repeat(64),
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(card().lane).toBe("Queued");
    repositories.recordCiSnapshot(repository.id, number, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    const returnToA = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, returnToA, a)).toBe(true);
    expect(card().lane).toBe("Inactive");
    if (job)
      expect(
        database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
          ?.state,
      ).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test("current PR read generations fence overlap and intervening A to B to A authority", () => {
  const { database, repositories } = fixture();
  try {
    const number = 624,
      a = head("a"),
      b = head("b");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: a,
      source: "poll",
      requestAuthority: "assignment",
    });
    repositories.recordCiSnapshot(repository.id, number, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    const lane = () => cards(repositories).find((item) => item.pullRequestNumber === number)!.lane;
    const old = repositories.captureDashboardHeadRead(repository.id, number);
    const newer = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, newer, b)).toBe(true);
    expect(repositories.commitDashboardHeadRead(repository.id, number, old, a)).toBe(false);
    expect(repositories.commitDashboardHeadRead(repository.id, number, newer, a)).toBe(false);
    expect(lane()).toBe("Queued");
    const delayed = repositories.captureDashboardHeadRead(repository.id, number);
    repositories.recordCiSnapshot(repository.id, number, b, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    repositories.recordCiSnapshot(repository.id, number, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(repositories.commitDashboardHeadRead(repository.id, number, delayed, b)).toBe(false);
    expect(lane()).toBe("Queued");
    const delayedRequest = repositories.captureDashboardHeadRead(repository.id, number);
    for (const sha of [b, a])
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        source: "poll",
        requestAuthority: "assignment",
      });
    expect(repositories.commitDashboardHeadRead(repository.id, number, delayedRequest, b)).toBe(false);
    expect(lane()).toBe("Queued");
    const firstA = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, firstA, a)).toBe(true);
    const currentB = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, currentB, b)).toBe(true);
    expect(lane()).toBe("Queued");
    const staleB = repositories.captureDashboardHeadRead(repository.id, number);
    const currentA = repositories.captureDashboardHeadRead(repository.id, number);
    expect(repositories.commitDashboardHeadRead(repository.id, number, currentA, a)).toBe(true);
    expect(repositories.commitDashboardHeadRead(repository.id, number, staleB, b)).toBe(false);
    expect(lane()).toBe("Inactive");
  } finally {
    database.close();
  }
});

test.each([false, true])("Overview renders queued CI badges from stored running=%s", async (running) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const drawCard = () => {
      const status = repositories.dashboardStatus();
      const card = status.cards.find((candidate) => candidate.pullRequestNumber === 623);
      if (!card) throw new Error("expected projected review card");
      app.client.drawCards({ ...status, cards: [card] });
      return card;
    };
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 623,
      headSha: sha,
      source: "poll",
    });
    const description = createDescriptionObservationV1({ title: "Pending CI", body: "Current description." });
    const currentIdentity = {
      ...identity,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 623,
      headSha: sha,
      ...currentIdentity,
      projection: description.projection,
    });
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      623,
      sha,
      "PASSED",
      undefined,
      currentIdentity,
      false,
      false,
      0,
      undefined,
      passingCiPolicy,
    );
    if (!queued) throw new Error("expected queued review");
    const confirmed = repositories.captureDashboardHeadRead(repository.id, 623);
    expect(repositories.commitDashboardHeadRead(repository.id, 623, confirmed, sha)).toBe(true);
    const pullRequestUrl = drawCard().pullRequestUrl;
    const rendered = () => overviewCard(app.document, pullRequestUrl);
    expect(rendered().querySelector(".card-state .badge.tone-ok")?.textContent).toBe("Ready");
    expect(rendered().querySelector(".card-reason")).toBeNull();

    const recordPending = (approvalWaiting: boolean) =>
      repositories.recordCiSnapshot(
        repository.id,
        623,
        sha,
        "PENDING",
        undefined,
        running,
        undefined,
        {
          ...identity,
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1,
          rollupState: "PENDING",
          ciPolicyResult: "SATISFIED",
          ...(running ? { ciActivity: "in_progress" as const } : {}),
        },
        approvalWaiting,
      );
    recordPending(false);
    expect(drawCard()).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      gate: running
        ? { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." }
        : { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
      ciObservation: { status: "PENDING", running, requirePassedCi: true, policyCurrent: true },
    });
    expect(rendered().querySelector(".card-state .badge.tone-warn")?.textContent).toBe(
      running ? "CI in progress" : "CI pending",
    );
    expect(rendered().textContent).not.toContain(running ? "Waiting for CI checks to finish." : "Queued for review.");
    expect(rendered().querySelector(".card-reason")).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();

    recordPending(true);
    expect(drawCard()).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      ciObservation: { status: "PENDING", running, policyCurrent: true, ciApprovalWaiting: true },
    });
    expect(rendered().querySelector(".card-state .badge.tone-neutral")?.textContent).toBe("CI approval waiting");
    expect(rendered().querySelector(".card-reason")).toBeNull();
  } finally {
    database.close();
  }
});

test.each([false, true])("requested PENDING CI distinguishes unavailable observation from running=%s", (running) => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 624,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 624, sha, "PENDING", undefined, running, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
      ciEvaluatorVersion: 1,
      rollupState: "PENDING",
      ciPolicyResult: "SATISFIED",
      ...(running ? { ciActivity: "in_progress" as const } : {}),
    });
    confirmDashboardHead(repositories, 624, sha);
    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === 624);
    expect(card).toMatchObject(
      running
        ? {
            kind: "REQUESTED_AWAITING_CI",
            ciRunning: true,
            ciStatus: "PENDING",
            ciObservation: { status: "PENDING", running: true },
          }
        : { kind: "REQUESTED_AWAITING_CI", ciStatus: "PENDING", ciRunning: false },
    );
    expect(card).not.toHaveProperty("jobId");
  } finally {
    database.close();
  }
});

test("requested CI awaiting workflow approval is tagged CI APPROVAL WAITING until CI states take over", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 625,
      headSha: sha,
      source: "poll",
    });
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === 625);
    confirmDashboardHead(repositories, 625, sha);
    const record = (status: "PENDING" | "PASSED" | "FAILED", approvalWaiting = false, running = false) =>
      repositories.recordCiSnapshot(
        repository.id,
        625,
        sha,
        status,
        undefined,
        running,
        undefined,
        {
          ...identity,
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1,
          rollupState: status === "PASSED" ? "SUCCESS" : status === "FAILED" ? "FAILURE" : "PENDING",
          ciPolicyResult: "SATISFIED",
          ...(status === "PENDING" && running ? { ciActivity: "in_progress" as const } : {}),
        },
        approvalWaiting,
      );

    record("PENDING");
    expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", tag: "REVIEW REQUESTED" });

    record("PENDING", true);
    expect(card()).toEqual({
      repositoryId: repository.id,
      repositoryLabel: "acme/cards",
      pullRequestNumber: 625,
      pullRequestUrl: "https://github.com/acme/cards/pull/625",
      headSha: sha,
      requestEpoch: expect.any(String),
      updatedAt: expect.any(String),
      cancellable: false,
      kind: "REQUESTED_AWAITING_CI",
      lane: "Inactive",
      tag: "CI APPROVAL WAITING",
      copy: "Review requested · awaiting CI observation.",
      ciRunning: false,
      ciStatus: "PENDING",
      ciEvaluatorVersion: 1,
      rollupState: "PENDING",
      ciPolicyResult: "SATISFIED",
      ciActivity: "pending",
      ciObservation: {
        status: "PENDING",
        running: false,
        requirePassedCi: true,
        policyCurrent: true,
        ciApprovalWaiting: true,
        ciEvaluatorVersion: 1,
        rollupState: "PENDING",
        ciPolicyResult: "SATISFIED",
        ciActivity: "pending",
      },
    });
    expect(repositories.claimNextReviewJob()).toBeNull();

    // A pending check beside the held workflows keeps the approval tag even while checks run.
    record("PENDING", true, true);
    expect(card()).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Inactive",
      tag: "CI APPROVAL WAITING",
      ciRunning: true,
      ciStatus: "PENDING",
      ciObservation: { status: "PENDING", running: true, policyCurrent: true, ciApprovalWaiting: true },
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    // Once checks run without held workflows, the card follows the existing CI states.
    record("PENDING", false, true);
    expect(card()).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
      ciRunning: true,
      ciStatus: "PENDING",
    });
    expect((card() as { ciObservation?: object }).ciObservation).not.toHaveProperty("ciApprovalWaiting");
    record("PENDING");
    expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", tag: "REVIEW REQUESTED" });
    record("FAILED");
    const confirmed = repositories.captureDashboardHeadRead(repository.id, 625);
    expect(repositories.commitDashboardHeadRead(repository.id, 625, confirmed, sha)).toBe(true);
    expect(card()).toMatchObject({ kind: "CI_BLOCKED", tag: "CI BLOCKED" });
    record("PASSED");
    expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_ADMISSION", tag: "CI OBSERVED" });
  } finally {
    database.close();
  }
});

test("an admitted job's CI observation carries the approval flag without changing its gate", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("d");
    const { queued, claimed } = queueAutomaticClaim(database, repositories, 627, sha);
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken!, completion("review_session_stale"), retryNotBefore),
    ).toBeTrue();
    const record = (approvalWaiting: boolean) =>
      recordCurrentCiSnapshot(
        repositories,
        repository.id,
        627,
        sha,
        "PENDING",
        undefined,
        true,
        undefined,
        {
          reviewConfigId,
          policyDigest: gjcReviewPolicyDigest(),
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1,
          rollupState: "PENDING",
          ciPolicyResult: "SATISFIED",
          ciActivity: "in_progress",
        },
        approvalWaiting,
      );
    confirmDashboardHead(repositories, 627, sha);
    record(true);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 627)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      gate: { kind: "CI_RUNNING" },
      ciObservation: { status: "PENDING", running: true, policyCurrent: true, ciApprovalWaiting: true },
    });
    record(false);
    const plain = cards(repositories).find((card) => card.pullRequestNumber === 627);
    expect(plain).toMatchObject({ kind: "QUEUED", jobId: queued.id, gate: { kind: "CI_RUNNING" } });
    expect((plain as { ciObservation?: object }).ciObservation).not.toHaveProperty("ciApprovalWaiting");
  } finally {
    database.close();
  }
});

test("the CI APPROVAL WAITING tag flip moves the card's updated time, repeats keep it", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 626,
      headSha: sha,
      source: "poll",
    });
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 626")
      .run("2026-08-22T00:00:00.000Z");
    const card = () => cards(repositories).find((candidate) => candidate.pullRequestNumber === 626);
    confirmDashboardHead(repositories, 626, sha);
    const record = (approvalWaiting: boolean, observedAt: string) => {
      const id = repositories.recordCiSnapshot(
        repository.id,
        626,
        sha,
        "PENDING",
        undefined,
        false,
        undefined,
        {
          ...identity,
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1,
          rollupState: "PENDING",
          ciPolicyResult: "SATISFIED",
        },
        approvalWaiting,
      );
      database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(observedAt, id);
    };
    record(false, "2026-08-22T00:01:00.000Z");
    expect(card()).toMatchObject({ tag: "REVIEW REQUESTED", updatedAt: "2026-08-22T00:01:00.000Z" });
    record(true, "2026-08-22T00:02:00.000Z");
    expect(card()).toMatchObject({ tag: "CI APPROVAL WAITING", updatedAt: "2026-08-22T00:02:00.000Z" });
    record(true, "2026-08-22T00:03:00.000Z");
    expect(card()).toMatchObject({ tag: "CI APPROVAL WAITING", updatedAt: "2026-08-22T00:02:00.000Z" });
    record(false, "2026-08-22T00:04:00.000Z");
    expect(card()).toMatchObject({ tag: "REVIEW REQUESTED", updatedAt: "2026-08-22T00:04:00.000Z" });
  } finally {
    database.close();
  }
});

test("optional CI does not project a CI-running gate from legacy failed running checks", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 413,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 413, sha, "FAILED", undefined, true);
    confirmDashboardHead(repositories, 413, sha);

    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === 413);
    expect(card).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
    expect(card).not.toHaveProperty("gate");
  } finally {
    database.close();
  }
});

test("required CI running keeps the CI-running gate with confirmed current v1 activity proof", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const queued = queueAutomaticJob(database, repositories, 417, sha);
    repositories.recordCiSnapshot(repository.id, 417, sha, "PENDING", undefined, true, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
      ciEvaluatorVersion: 1,
      rollupState: "PENDING",
      ciPolicyResult: "SATISFIED",
      ciActivity: "in_progress",
    });
    confirmDashboardHead(repositories, 417, sha);
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 417)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      gate: { kind: "CI_RUNNING" },
      ciObservation: {
        status: "PENDING",
        running: true,
        requirePassedCi: true,
        policyCurrent: true,
        ciEvaluatorVersion: 1,
        rollupState: "PENDING",
        ciPolicyResult: "SATISFIED",
        ciActivity: "in_progress",
      },
    });
  } finally {
    database.close();
  }
});

test.each(["PASSED", "FAILED"] as const)("non-running optional %s CI is observed for admission", (status) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 416,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 416, sha, status, undefined, false, undefined, {
      ...repository,
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(cards(repositories)).toMatchObject([
      { kind: "REQUESTED_AWAITING_ADMISSION", ciStatus: status, ciRunning: false },
    ]);
  } finally {
    database.close();
  }
});

test("wrong-head running CI and stale request CI status do not override the current request", () => {
  const { database, repositories } = fixture(false);
  try {
    const currentHead = head("c");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 414,
      headSha: currentHead,
      source: "poll",
    });
    recordCurrentCiSnapshot(repositories, repository.id, 414, currentHead, "PASSED");
    recordCurrentCiSnapshot(repositories, repository.id, 414, head("d"), "FAILED", undefined, true);

    const [card] = cards(repositories);
    expect(card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      headSha: currentHead,
      ciRunning: false,
    });
    expect(card && "ciStatus" in card).toBeFalse();
  } finally {
    database.close();
  }
});

test("an unobserved current head is explicitly not shown as running CI", () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 415,
      headSha: head("e"),
      source: "poll",
    });

    expect(cards(repositories)).toMatchObject([{ kind: "REQUESTED_AWAITING_CI", ciRunning: false }]);
  } finally {
    database.close();
  }
});

test("request and displayed CI changes have stable first-observed times across unchanged polling", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const request = {
      requestAuthority: "assignment" as const,
      repositoryId: repository.id,
      pullRequestNumber: 402,
      headSha: sha,
      source: "poll" as const,
    };
    repositories.upsertReviewRequest(request);
    const start = Date.now() - 60_000;
    const requestedAt = new Date(start).toISOString();
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 402")
      .run(requestedAt);
    expect(cards(repositories)).toMatchObject([{ kind: "REQUESTED_AWAITING_CI", updatedAt: requestedAt }]);
    repositories.upsertReviewRequest(request);
    expect(cards(repositories)).toMatchObject([{ updatedAt: requestedAt }]);

    const confirmed = repositories.captureDashboardHeadRead(repository.id, 402);
    expect(repositories.commitDashboardHeadRead(repository.id, 402, confirmed, sha)).toBe(true);
    const observations = [
      { status: "PENDING", running: false, kind: "REQUESTED_AWAITING_CI" },
      { status: "FAILED", running: false, kind: "CI_BLOCKED" },
      { status: "FAILED", running: true, kind: "REQUESTED_AWAITING_ADMISSION" },
      { status: "PASSED", running: false, kind: "REQUESTED_AWAITING_ADMISSION" },
      { status: "FAILED", running: false, kind: "CI_BLOCKED" },
    ] as const;
    for (const [index, observation] of observations.entries()) {
      const changedAt = new Date(start + (index + 1) * 10_000).toISOString();
      const proof =
        observation.status === "PASSED"
          ? passingCiProof
          : observation.status === "FAILED"
            ? observation.running
              ? {
                  ciEvaluatorVersion: 1 as const,
                  rollupState: "PENDING" as const,
                  ciPolicyResult: "SATISFIED" as const,
                  ciActivity: "in_progress" as const,
                }
              : {
                  ciEvaluatorVersion: 1 as const,
                  rollupState: "FAILURE" as const,
                  ciPolicyResult: "SATISFIED" as const,
                }
            : {
                ciEvaluatorVersion: 1 as const,
                rollupState: "PENDING" as const,
                ciPolicyResult: "SATISFIED" as const,
              };
      const snapshot = recordCurrentCiSnapshot(
        repositories,
        repository.id,
        402,
        sha,
        observation.status,
        undefined,
        observation.running,
        undefined,
        {
          reviewConfigId,
          policyDigest: repository.policyDigest,
          displayCiObservedAt: new Date().toISOString(),
          ...proof,
        },
      );
      database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(changedAt, snapshot);
      expect(cards(repositories)).toMatchObject([{ kind: observation.kind, updatedAt: changedAt }]);
      recordCurrentCiSnapshot(
        repositories,
        repository.id,
        402,
        sha,
        observation.status,
        "https://example.com/check",
        observation.running,
        "f".repeat(64),
        {
          reviewConfigId,
          policyDigest: repository.policyDigest,
          displayCiObservedAt: new Date().toISOString(),
          ...proof,
        },
      );
      repositories.upsertReviewRequest(request);
      expect(cards(repositories)).toMatchObject([{ kind: observation.kind, updatedAt: changedAt }]);
    }
  } finally {
    database.close();
  }
});

test("timestamps do not borrow from another head or a previous request's run", () => {
  const { database, repositories } = fixture(false);
  try {
    const oldSnapshot = recordCurrentCiSnapshot(repositories, repository.id, 403, head("c"), "PASSED");
    const old = repositories.enqueueReviewForPassedHead(
      repository.id,
      403,
      head("c"),
      identity,
      oldSnapshot,
      true,
      0,
      "manual",
    );
    if (!old) throw new Error("expected old manual job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected old claim");
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 403,
      headSha: head("d"),
      source: "poll",
    });
    const requestedAt = "2026-08-22T00:01:00.000Z";
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 403")
      .run(requestedAt);
    expect(cards(repositories)).toMatchObject([
      { kind: "REQUESTED_AWAITING_CI", headSha: head("d"), updatedAt: requestedAt },
    ]);

    const retrySnapshot = recordCurrentCiSnapshot(repositories, repository.id, 404, head("e"), "PASSED");
    const retry = repositories.enqueueReviewForPassedHead(
      repository.id,
      404,
      head("e"),
      identity,
      retrySnapshot,
      true,
      0,
      "manual",
    );
    if (!retry) throw new Error("expected manual retry job");
    const run = repositories.claimNextReviewJob();
    if (!run?.claimToken || run.id !== retry.id) throw new Error("expected manual retry claim");
    repositories.deferReviewJob(run.id, run.claimToken, completion("review_session_stale"), "2999-01-01T00:00:00.000Z");
    database.sqlite
      .query("UPDATE review_runs SET started_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-08-22T00:00:00.000Z", "2999-01-01T00:00:00.000Z", run.claimToken);
    database.sqlite.query("UPDATE review_jobs SET requested_at = ? WHERE id = ?").run(requestedAt, run.id);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 404)).toMatchObject({
      kind: "QUEUED",
      updatedAt: requestedAt,
    });
    database.sqlite
      .query("UPDATE review_runs SET started_at = ?, evidence_epoch = ? WHERE id = ?")
      .run(requestedAt, "unrelated-epoch", run.claimToken);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 404)).toMatchObject({
      updatedAt: requestedAt,
    });
  } finally {
    database.close();
  }
});

test("operator stopped card uses the captured stop even when the job row is rewritten", () => {
  const { database, repositories } = fixture(false);
  try {
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 405, head("f"), "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      405,
      head("f"),
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    expect(repositories.cancelDashboardJob(queued.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    const stoppedAt = "2026-08-22T00:02:00.000Z";
    database.sqlite
      .query("UPDATE audit_log SET created_at = ? WHERE event_type = 'review.operator_stopped'")
      .run(stoppedAt);
    database.sqlite.query("UPDATE review_jobs SET finished_at = ? WHERE id = ?").run(stoppedAt, queued.id);
    expect(cards(repositories)).toMatchObject([{ kind: "INACTIVE", tag: "STOPPED", updatedAt: stoppedAt }]);
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'QUEUED', finished_at = NULL, requested_at = ?, completion_code = NULL WHERE id = ?",
      )
      .run("2026-08-22T00:03:00.000Z", queued.id);
    expect(cards(repositories)).toMatchObject([{ kind: "INACTIVE", tag: "STOPPED", updatedAt: stoppedAt }]);
  } finally {
    database.close();
  }
});

test("local completion uses finish time and remote submission ignores repeated observations", () => {
  const { database, repositories } = fixture(false);
  try {
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, 406, head("a"), "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      406,
      head("a"),
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected manual claim");
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    const completedAt = "2026-08-22T00:03:00.000Z";
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, started_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-08-22T00:01:00.000Z", "2026-08-22T00:02:00.000Z", completedAt, queued.id);
    database.sqlite
      .query("UPDATE review_runs SET started_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-08-22T00:02:00.000Z", completedAt, claimed.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "COMPLETED", updatedAt: completedAt }]);

    const remote = {
      repositoryId: repository.id,
      pullRequestNumber: 411,
      headSha: head("a"),
      status: "RESOLVED" as const,
      reviewState: "CHANGES_REQUESTED" as const,
      submittedAt: "2026-08-22T02:04:00+02:00",
    };
    const remoteCard = () => cards(repositories).find((card) => card.pullRequestNumber === 411);
    repositories.recordCompletedReviewSnapshot(remote);
    expect(remoteCard()).toMatchObject({ kind: "COMPLETED", updatedAt: "2026-08-22T00:04:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ ...remote, observedAt: "2026-08-22T00:06:00.000Z" });
    expect(remoteCard()).toMatchObject({ updatedAt: "2026-08-22T00:04:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ ...remote, status: "MERGED", observedAt: "2026-08-22T00:07:00.000Z" });
    expect(remoteCard()).toMatchObject({ tag: "MERGED WITHOUT FIX", updatedAt: "2026-08-22T00:07:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ ...remote, status: "MERGED", observedAt: "2026-08-22T00:08:00.000Z" });
    expect(remoteCard()).toMatchObject({ updatedAt: "2026-08-22T00:07:00.000Z" });
  } finally {
    database.close();
  }
});

test("publication cards use intent transitions, post fences and confirmation, not reconciliation leases", () => {
  const { database, repositories } = fixture(false);
  try {
    const publication = publicationIdentity(407, head("b"), "7");
    const action = materialize(repositories, publication, "timestamp publication").action;
    const pendingAt = database.sqlite
      .query<{ updated_at: string }, [string]>("SELECT updated_at FROM review_publication_intents WHERE id = ?")
      .get(action.intentId)!.updated_at;
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: pendingAt }]);
    materialize(repositories, publication, "timestamp publication");
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: pendingAt }]);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId);
    if (!reservation) throw new Error("expected publication reservation");
    expect(
      repositories.deferPublicationReservationV2(
        action.intentId,
        action.actionId,
        reservation.claimToken,
        "2999-01-01T00:00:00.000Z",
        "rate limited",
      ),
    ).toBeTrue();
    const deferredAt = database.sqlite
      .query<{ updated_at: string }, [string]>("SELECT updated_at FROM review_publication_intents WHERE id = ?")
      .get(action.intentId)!.updated_at;
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RETRYING", updatedAt: deferredAt }]);
    materialize(repositories, publication, "timestamp publication");
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RETRYING", updatedAt: deferredAt }]);
    setPublicationState(database, action, "AMBIGUOUS");
    const fencedAt = database.sqlite
      .query<{ post_fenced_at: string }, [string]>("SELECT post_fenced_at FROM action_reservations WHERE id = ?")
      .get(action.actionId)!.post_fenced_at;
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RECONCILING", updatedAt: fencedAt }]);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'RECONCILING', updated_at = ?, reconciliation_lease_expires_at = ? WHERE id = ?",
      )
      .run("2999-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z", action.actionId);
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RECONCILING", updatedAt: fencedAt }]);
    setPublicationState(database, action, "CONFIRMED");
    const confirmedAt = database.sqlite
      .query<{ confirmed_at: string }, [string]>("SELECT confirmed_at FROM action_reservations WHERE id = ?")
      .get(action.actionId)!.confirmed_at;
    expect(cards(repositories)).toMatchObject([{ kind: "COMPLETED", updatedAt: confirmedAt }]);
  } finally {
    database.close();
  }
});

test("missing or invalid RFC 3339 event evidence stays absent and valid dates normalize without reordering cards", () => {
  const { database, repositories } = fixture(false);
  try {
    for (const number of [408, 409]) {
      const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, number, head("c"), "PASSED");
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        number,
        head("c"),
        identity,
        snapshotId,
        true,
        0,
        "manual",
      );
      if (!queued) throw new Error("expected manual queue");
      database.sqlite
        .query("UPDATE review_jobs SET requested_at = ? WHERE id = ?")
        .run(number === 408 ? "2026-02-30T00:00:00Z" : "2026-08-22T02:00:00+02:00", queued.id);
    }
    expect(cards(repositories).map((card) => card.pullRequestNumber)).toEqual([409, 408]);
    expect(cards(repositories)[0]).toMatchObject({ updatedAt: "2026-08-22T00:00:00.000Z" });
    expect(cards(repositories)[1]).not.toHaveProperty("updatedAt");
    database.sqlite.query("UPDATE review_jobs SET requested_at = '' WHERE pull_request_number = 409").run();
    expect(cards(repositories).every((card) => card.updatedAt === undefined)).toBeTrue();
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 410,
      headSha: head("d"),
      source: "poll",
    });
    database.sqlite
      .query(
        "UPDATE review_requests SET observed_at = '', requested_at = '2026-08-22T00:00:00' WHERE pull_request_number = 410",
      )
      .run();
    expect(cards(repositories).find((card) => card.pullRequestNumber === 410)).not.toHaveProperty("updatedAt");
  } finally {
    database.close();
  }
});

test("dashboard renderer consumes the typed card projection", async () => {
  const preview = createDashboardPreview();
  const html = await (
    await preview.handler(new Request("http://localhost/dashboard", { headers: { authorization: preview.auth } }))
  ).text();
  expect(html).toContain("drawCards");
  expect(html).toContain("renderTypedCard");
  expect(html).toContain("card-top-actions");
  expect(html).toContain("Open pull request ");
  expect(html).toContain("/dashboard/api/cancel-queued");
  expect(html).toContain("/dashboard/api/retry");
  expect(html).toContain("/dashboard/api/dismiss");
  expect(html).toContain("unresolvedPost: true");
  expect(html).toContain("confirmDialog");
  const rendererStart = html.indexOf("function renderTypedCard");
  const rendererEnd = html.indexOf("function drawCards", rendererStart);
  if (rendererStart < 0 || rendererEnd < 0) throw new Error("typed card renderer is missing");
  const renderer = html.slice(rendererStart, rendererEnd);
  expect(renderer.indexOf("addAction('stop'")).toBeLessThan(renderer.indexOf("addAction('retry'"));
  expect(renderer.indexOf("addAction('retry'")).toBeLessThan(renderer.indexOf("addAction('dismiss'"));
  expect(renderer.indexOf("addAction('dismiss'")).toBeLessThan(renderer.indexOf("addAction(hide.path"));
  expect(renderer).toContain("'hide-completed' : 'hide-stopped'");
  expect(renderer).not.toMatch(/textContent='(?:Stop|Retry|Restart|Dismiss)'/);
  expect(html).not.toContain("priorityLabels");
  expect(html).not.toContain("jobsFrom(status)");
  expect(html).not.toContain("statusName(");
  expect(html).not.toContain("const baseCard=card");
  expect(html).not.toContain("const renderCard=card");
});

const CI_FAILED_COPY = "CI failed.";
const REMOVED_CI_FAILED_WAIT = "Waiting for required CI to pass; the review starts when it does.";
function confirmDashboardHead(repositories: Repositories, number: number, sha: string): void {
  const read = repositories.captureDashboardHeadRead(repository.id, number);
  expect(repositories.commitDashboardHeadRead(repository.id, number, read, sha)).toBe(true);
}
function drawOnly(app: Awaited<ReturnType<typeof createDashboardApp>>, repositories: Repositories, number: number) {
  const status = repositories.dashboardStatus();
  const selected = status.cards.filter((card) => card.pullRequestNumber === number);
  expect(selected).toHaveLength(1);
  app.client.drawCards({ ...status, cards: selected });
  const rendered = overviewCard(app.document, selected[0]!.pullRequestUrl);
  const laneOf = (name: string) =>
    [...app.document.querySelectorAll("#board .lane")].find((node) => node.querySelector("h3")?.textContent === name);
  return {
    card: selected[0]!,
    rendered,
    lane: rendered.closest(".lane")?.querySelector("h3")?.textContent,
    count: (name: string) => laneOf(name)?.querySelector(".lane-count")?.textContent,
    badge: rendered.querySelector(".card-state .badge"),
    reasons: [...rendered.querySelectorAll(".card-reason, .reason-box")].map((node) => node.textContent),
  };
}

test("#370 a queued job held by settled failed required CI shows the CI failed badge without extra copy", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    const number = 700;
    const queued = queueAutomaticJob(database, repositories, number, sha);
    const record = (status: "PASSED" | "FAILED", running = false, current = true) =>
      repositories.recordCiSnapshot(repository.id, number, sha, status, undefined, running, undefined, {
        ...identity,
        ...(current ? {} : { reviewConfigId: "1".repeat(64) }),
        displayCiObservedAt: new Date().toISOString(),
        ciEvaluatorVersion: 1 as const,
        rollupState: status === "PASSED" ? ("SUCCESS" as const) : running ? ("PENDING" as const) : ("FAILURE" as const),
        ciPolicyResult: "SATISFIED" as const,
        ...(status === "FAILED" && running ? { ciActivity: "in_progress" as const } : {}),
      });
    const expectCiFailed = () => {
      const view = drawOnly(app, repositories, number);
      expect(view.card).toMatchObject({
        kind: "QUEUED",
        lane: "Inactive",
        jobId: queued.id,
        cancellable: true,
        gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: CI_FAILED_COPY },
        tag: "CI FAILED",
        copy: CI_FAILED_COPY,
        ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
      });
      expect(view.card).not.toHaveProperty("retryNotBefore");
      expect(view.card).not.toHaveProperty("waitReason");
      expect(view.lane).toBe("Inactive");
      expect(view.count("Inactive")).toBe("1");
      expect(view.badge?.textContent).toBe("CI failed");
      expect(view.badge?.classList.contains("tone-danger")).toBeTrue();
      // The badge is the reason: no extra reason line and never the generic queue copy.
      expect(view.reasons).toEqual([]);
      expect(view.rendered.textContent).not.toContain(REMOVED_CI_FAILED_WAIT);
      expect(view.rendered.textContent).not.toContain("Queued for review.");
      expect(view.rendered.querySelector('[aria-label^="Stop review"]')).not.toBeNull();
      expect(view.rendered.querySelector('[aria-label^="Retry review"]')).toBeNull();
      expect(view.rendered.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
    };
    const expectQueued = (gate: "NONE" | "CI_RUNNING", badge: string) => {
      const view = drawOnly(app, repositories, number);
      expect(view.card).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: queued.id, gate: { kind: gate } });
      expect(view.lane).toBe("Queued");
      expect(view.badge?.textContent).toBe(badge);
      expect(view.reasons).toEqual([]);
      expect(view.rendered.textContent).not.toContain(REMOVED_CI_FAILED_WAIT);
    };

    record("FAILED");
    // Without a confirmed current head the failure is not authoritative and manufactures no gate.
    expect(drawOnly(app, repositories, number).card).toMatchObject({ lane: "Queued", gate: { kind: "NONE" } });
    confirmDashboardHead(repositories, number, sha);
    expectCiFailed();
    // Failed checks that are still running stay in the ordinary CI-running gate.
    record("FAILED", true);
    expectQueued("CI_RUNNING", "CI in progress");
    record("FAILED");
    expectCiFailed();
    // An observation evaluated under another policy is not evidence of a current failure.
    record("FAILED", false, false);
    expect(drawOnly(app, repositories, number).card).toMatchObject({ lane: "Queued", gate: { kind: "NONE" } });
    expect(drawOnly(app, repositories, number).reasons).toEqual([]);
    record("PASSED");
    expectQueued("NONE", "Ready");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)
        ?.state,
    ).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test("#370 failed CI is not a wait reason when CI is optional or the head moved", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const a = head("a"),
      b = head("b");
    const optional = queueAutomaticJob(database, repositories, 701, a, false);
    repositories.recordCiSnapshot(repository.id, 701, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    confirmDashboardHead(repositories, 701, a);
    const view = drawOnly(app, repositories, 701);
    expect(view.card).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: optional.id, gate: { kind: "NONE" } });
    expect(view.reasons).toEqual([]);

    const required = queueAutomaticJob(database, repositories, 702, a);
    repositories.recordCiSnapshot(repository.id, 702, a, "FAILED", undefined, false, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    confirmDashboardHead(repositories, 702, a);
    expect(drawOnly(app, repositories, 702).card).toMatchObject({ jobId: required.id, gate: { kind: "CI_FAILED" } });
    // A force-push confirmed by a newer read clears the gate; a late read of the old head cannot restore it.
    const late = repositories.captureDashboardHeadRead(repository.id, 702);
    confirmDashboardHead(repositories, 702, b);
    expect(repositories.commitDashboardHeadRead(repository.id, 702, late, a)).toBe(false);
    const moved = drawOnly(app, repositories, 702);
    expect(moved.card).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: required.id, gate: { kind: "NONE" } });
    expect(moved.reasons).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  false,
  true,
])("#324 a queued job held for CI approval moves to Inactive with only the neutral badge, running=%s", async (running) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("c");
    const number = 703;
    const queued = queueAutomaticJob(database, repositories, number, sha);
    const record = (
      status: "PENDING" | "PASSED" | "FAILED",
      checksRunning: boolean,
      approvalWaiting: boolean,
      current = true,
    ) =>
      repositories.recordCiSnapshot(
        repository.id,
        number,
        sha,
        status,
        undefined,
        checksRunning,
        undefined,
        {
          ...identity,
          ...(current ? {} : { reviewConfigId: "1".repeat(64) }),
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1 as const,
          rollupState:
            status === "PASSED"
              ? ("SUCCESS" as const)
              : status === "FAILED"
                ? ("FAILURE" as const)
                : ("PENDING" as const),
          ciPolicyResult: "SATISFIED" as const,
          ...(status === "PENDING" && checksRunning ? { ciActivity: "in_progress" as const } : {}),
        },
        approvalWaiting,
      );
    const expectHeld = () => {
      const view = drawOnly(app, repositories, number);
      expect(view.card).toMatchObject({
        kind: "QUEUED",
        lane: "Inactive",
        jobId: queued.id,
        cancellable: true,
        gate: { kind: running ? "CI_RUNNING" : "NONE" },
        ciObservation: { status: "PENDING", running, policyCurrent: true, ciApprovalWaiting: true },
      });
      expect(view.lane).toBe("Inactive");
      expect(view.count("Inactive")).toBe("1");
      expect(view.count("Queued")).toBe("0");
      expect(view.badge?.textContent).toBe("CI approval waiting");
      expect(view.badge?.classList.contains("tone-neutral")).toBeTrue();
      expect(view.rendered.querySelectorAll(".card-state .badge")).toHaveLength(1);
      // The badge is the reason: no extra copy, banner, Retry or dismissal.
      expect(view.reasons).toEqual([]);
      expect(view.rendered.textContent).not.toContain("Waiting for CI checks to finish.");
      expect(view.rendered.textContent).not.toContain(REMOVED_CI_FAILED_WAIT);
      expect(view.rendered.querySelector('[aria-label^="Stop review"]')).not.toBeNull();
      expect(view.rendered.querySelector('[aria-label^="Retry review"]')).toBeNull();
      expect(view.rendered.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
    };
    const expectQueued = (badge: string) => {
      const view = drawOnly(app, repositories, number);
      expect(view.card).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: queued.id });
      expect(view.lane).toBe("Queued");
      expect(view.badge?.textContent).toBe(badge);
      expect(view.reasons).toEqual([]);
    };

    record("PASSED", false, false);
    confirmDashboardHead(repositories, number, sha);
    expectQueued("Ready");
    record("PENDING", running, true);
    expectHeld();
    // An unchanged repeated observation keeps the card's updated time.
    const heldAt = drawOnly(app, repositories, number).card.updatedAt;
    await Bun.sleep(5);
    record("PENDING", running, true);
    expectHeld();
    expect(drawOnly(app, repositories, number).card.updatedAt).toBe(heldAt);
    // Ordinary CI in progress stays Queued while CI is required.
    record("PENDING", true, false);
    expectQueued("CI in progress");
    expect(drawOnly(app, repositories, number).card).toMatchObject({ gate: { kind: "CI_RUNNING" } });
    record("PENDING", running, true);
    expectHeld();
    // A hold observed under another policy is not current evidence.
    record("PENDING", running, true, false);
    expect(drawOnly(app, repositories, number).card).toMatchObject({ lane: "Queued", jobId: queued.id });
    expect(drawOnly(app, repositories, number).badge?.textContent).not.toBe("CI approval waiting");
    record("PENDING", running, true);
    expectHeld();
    // Approval followed by a settled failure becomes the CI FAILED gate.
    record("FAILED", false, false);
    expect(drawOnly(app, repositories, number).card).toMatchObject({
      lane: "Inactive",
      gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: CI_FAILED_COPY },
    });
    expect(drawOnly(app, repositories, number).badge?.textContent).toBe("CI failed");
    record("PASSED", false, false);
    expectQueued("Ready");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)
        ?.state,
    ).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test("#324 a requested review held for CI approval moves to Inactive and back as evidence changes", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const a = head("d"),
      b = head("e");
    const number = 704;
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: a,
      source: "poll",
    });
    const record = (sha: string, running: boolean, approvalWaiting: boolean) =>
      repositories.recordCiSnapshot(
        repository.id,
        number,
        sha,
        "PENDING",
        undefined,
        running,
        undefined,
        {
          ...identity,
          displayCiObservedAt: new Date().toISOString(),
          ciEvaluatorVersion: 1 as const,
          rollupState: "PENDING" as const,
          ciPolicyResult: "SATISFIED" as const,
          ...(running ? { ciActivity: "in_progress" as const } : {}),
        },
        approvalWaiting,
      );
    const expectHeld = () => {
      const view = drawOnly(app, repositories, number);
      expect(view.card).toMatchObject({ lane: "Inactive", headSha: a });
      expect(view.card).not.toHaveProperty("jobId");
      expect(view.lane).toBe("Inactive");
      expect(view.count("Inactive")).toBe("1");
      expect(view.count("Queued")).toBe("0");
      expect(view.badge?.textContent).toBe("CI approval waiting");
      expect(view.badge?.classList.contains("tone-neutral")).toBeTrue();
      expect(view.reasons).toEqual([]);
      expect(view.rendered.querySelector('[aria-label^="Retry review"]')).toBeNull();
      expect(view.rendered.querySelector('[aria-label^="Dismiss"], [aria-label^="Hide"]')).toBeNull();
      return view.card;
    };

    record(a, false, true);
    // Unconfirmed head evidence cannot manufacture an approval hold or its tag.
    expect(drawOnly(app, repositories, number).card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
    });
    expect(drawOnly(app, repositories, number).card).not.toHaveProperty("ciObservation");
    confirmDashboardHead(repositories, number, a);
    expect(expectHeld()).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      tag: "CI APPROVAL WAITING",
      copy: "Review requested · awaiting CI observation.",
    });
    // Approval beats ordinary running checks.
    record(a, true, true);
    expect(expectHeld()).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      tag: "CI APPROVAL WAITING",
      ciRunning: true,
      ciStatus: "PENDING",
      ciObservation: { status: "PENDING", running: true, policyCurrent: true, ciApprovalWaiting: true },
    });
    record(a, true, false);
    const running = drawOnly(app, repositories, number);
    expect(running.card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
      ciRunning: true,
      ciStatus: "PENDING",
    });
    expect(running.badge?.textContent).toBe("CI in progress");
    record(a, false, false);
    expect(drawOnly(app, repositories, number).card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
    });
    record(a, false, true);
    expectHeld();
    // A force-push confirmed by a newer read releases the hold; the late old-head read cannot restore it.
    const late = repositories.captureDashboardHeadRead(repository.id, number);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: b,
      source: "poll",
    });
    confirmDashboardHead(repositories, number, b);
    expect(repositories.commitDashboardHeadRead(repository.id, number, late, a)).toBe(false);
    const moved = drawOnly(app, repositories, number);
    expect(moved.card).toMatchObject({ lane: "Queued", headSha: b });
    expect(moved.badge?.textContent).not.toBe("CI approval waiting");
    expect(moved.reasons).toEqual([]);
  } finally {
    database.close();
  }
});

test("#324 CI Off never turns an approval hold into an Inactive blocker", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const sha = head("f");
    const queued = queueAutomaticJob(database, repositories, 705, sha, false);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 706,
      headSha: sha,
      source: "poll",
    });
    for (const number of [705, 706]) {
      repositories.recordCiSnapshot(
        repository.id,
        number,
        sha,
        "PENDING",
        undefined,
        false,
        undefined,
        { ...identity, displayCiObservedAt: new Date().toISOString() },
        true,
      );
      confirmDashboardHead(repositories, number, sha);
    }
    expect(drawOnly(app, repositories, 705).card).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId: queued.id });
    expect(drawOnly(app, repositories, 706).card).toMatchObject({ lane: "Queued" });
  } finally {
    database.close();
  }
});

const optionalCiBlockedBadges = ["CI in progress", "CI approval waiting", "CI failed"];
function expectNoOptionalCiBlocker(
  view: ReturnType<typeof drawOnly>,
  expected: { readonly lane: "Queued"; readonly kind?: DashboardCard["kind"]; readonly jobId?: string },
): void {
  expect(view.lane).toBe(expected.lane);
  if (expected.kind !== undefined) expect(view.card.kind).toBe(expected.kind);
  if (expected.jobId !== undefined) expect(view.card).toMatchObject({ jobId: expected.jobId });
  expect(view.card.kind).not.toBe("CI_BLOCKED");
  expect(view.card.kind).not.toBe("RUNNING");
  expect(view.card).not.toMatchObject({ gate: { kind: "CI_RUNNING" } });
  expect(view.card).not.toMatchObject({ gate: { kind: "CI_FAILED" } });
  expect(view.card).not.toMatchObject({ tag: "CI RUNNING" });
  expect(view.card).not.toMatchObject({ tag: "CI APPROVAL WAITING" });
  expect(view.card).not.toMatchObject({ tag: "CI BLOCKED" });
  expect(view.card).not.toMatchObject({ tag: "CI FAILED" });
  expect(optionalCiBlockedBadges).not.toContain(view.badge?.textContent);
  expect(view.reasons).toEqual([]);
  expect(view.rendered.textContent).not.toContain("Waiting for CI checks to finish.");
  expect(view.rendered.textContent).not.toContain(REMOVED_CI_FAILED_WAIT);
}

test("#314 CI Off queued jobs with running, failed+running or missing CI stay Queued without a CI blocker", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    for (const [number, status, running] of [
      [710, "PENDING", true],
      [711, "FAILED", true],
      [712, "PENDING", false],
    ] as const) {
      const sha = head(String(number % 10));
      const queued = queueAutomaticJob(database, repositories, number, sha, false);
      recordCurrentCiSnapshot(repositories, repository.id, number, sha, status, undefined, running, undefined, {
        ...identity,
        displayCiObservedAt: new Date().toISOString(),
      });
      confirmDashboardHead(repositories, number, sha);
      expectNoOptionalCiBlocker(drawOnly(app, repositories, number), {
        lane: "Queued",
        kind: "QUEUED",
        jobId: queued.id,
      });
    }

    const missingSha = head("9");
    const missing = queueAutomaticJob(database, repositories, 713, missingSha, false);
    database.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = NULL WHERE id = ?").run(missing.id);
    database.sqlite
      .query("DELETE FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?")
      .run(repository.id, 713);
    confirmDashboardHead(repositories, 713, missingSha);
    expectNoOptionalCiBlocker(drawOnly(app, repositories, 713), {
      lane: "Queued",
      kind: "QUEUED",
      jobId: missing.id,
    });
  } finally {
    database.close();
  }
});

test("#314 CI Off request-only cards never project CI running, approval or failure", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const scenarios = [
      { number: 714, status: "PENDING", running: true, approvalWaiting: false },
      { number: 715, status: "FAILED", running: true, approvalWaiting: false },
      { number: 716, status: "PENDING", running: false, approvalWaiting: true },
      { number: 717, status: "PENDING", running: true, approvalWaiting: true },
      { number: 718, status: "FAILED", running: false, approvalWaiting: false },
      { number: 719, status: undefined, running: false, approvalWaiting: false },
    ] as const;
    for (const scenario of scenarios) {
      const sha = head(String(scenario.number % 10));
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: scenario.number,
        headSha: sha,
        source: "poll",
      });
      if (scenario.status !== undefined) {
        recordCurrentCiSnapshot(
          repositories,
          repository.id,
          scenario.number,
          sha,
          scenario.status,
          undefined,
          scenario.running,
          undefined,
          { ...identity, displayCiObservedAt: new Date().toISOString() },
          scenario.approvalWaiting,
        );
      }
      confirmDashboardHead(repositories, scenario.number, sha);
      expectNoOptionalCiBlocker(drawOnly(app, repositories, scenario.number), { lane: "Queued" });
    }
  } finally {
    database.close();
  }
});

test("#314 unconfirmed Off request-only card with v1 in_progress stays Queued and Review requested without a CI tag", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const number = 740;
    const sha = head("c");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      number,
      sha,
      "PENDING",
      undefined,
      true,
      undefined,
      {
        ...identity,
        displayCiObservedAt: new Date().toISOString(),
        ciEvaluatorVersion: 1,
        rollupState: "PENDING",
        ciPolicyResult: "SATISFIED",
        ciActivity: "in_progress",
      },
      false,
    );
    const view = drawOnly(app, repositories, number);
    expect(view.card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      headSha: sha,
      tag: "REVIEW REQUESTED",
      ciRunning: false,
    });
    expect(`${view.lane} · ${view.badge?.textContent}`).toBe("Queued · Review requested");
    expect(view.badge?.classList.contains("tone-neutral")).toBeTrue();
    expect(view.card).not.toHaveProperty("ciActivity");
    expect(view.rendered.textContent).not.toContain("CI in progress");
    expectNoOptionalCiBlocker(view, { lane: "Queued", kind: "REQUESTED_AWAITING_CI" });
  } finally {
    database.close();
  }
});

test("#314 unconfirmed Off request-only card with approvalWaiting stays Queued and Review requested without a CI tag", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const number = 741;
    const sha = head("d");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      source: "poll",
    });
    recordCurrentCiSnapshot(
      repositories,
      repository.id,
      number,
      sha,
      "PENDING",
      undefined,
      false,
      undefined,
      {
        ...identity,
        displayCiObservedAt: new Date().toISOString(),
        ciEvaluatorVersion: 1,
        rollupState: "PENDING",
        ciPolicyResult: "SATISFIED",
      },
      true,
    );
    const view = drawOnly(app, repositories, number);
    expect(view.card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      headSha: sha,
      tag: "REVIEW REQUESTED",
      ciRunning: false,
    });
    expect(`${view.lane} · ${view.badge?.textContent}`).toBe("Queued · Review requested");
    expect(view.badge?.classList.contains("tone-neutral")).toBeTrue();
    expect(view.card).not.toHaveProperty("ciActivity");
    expect(view.rendered.textContent).not.toContain("CI approval waiting");
    expectNoOptionalCiBlocker(view, { lane: "Queued", kind: "REQUESTED_AWAITING_CI" });
  } finally {
    database.close();
  }
});

test("#314 CI Off moves a running-CI queued job to In progress only on a real claim", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture(false);
  try {
    const number = 720;
    const sha = head("a");
    const queued = queueAutomaticJob(database, repositories, number, sha, false);
    recordCurrentCiSnapshot(repositories, repository.id, number, sha, "FAILED", undefined, true, undefined, {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
    });
    confirmDashboardHead(repositories, number, sha);
    expectNoOptionalCiBlocker(drawOnly(app, repositories, number), {
      lane: "Queued",
      kind: "QUEUED",
      jobId: queued.id,
    });
    expect(drawOnly(app, repositories, number).badge?.textContent).not.toBe("In progress");

    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({ id: queued.id, state: "RUNNING", requestAuthority: "assignment" });
    if (!claimed?.claimToken) throw new Error("expected a real claim of the optional CI job");
    expect(drawOnly(app, repositories, number).badge?.textContent).toBe("Preparing");
    expect(repositories.reserveLocalExecution(claimed.id, claimed.claimToken, "a".repeat(64))).toBeTrue();
    expect(repositories.openLocalResultHandoff(claimed.id, claimed.claimToken)).toBeTrue();
    expect(
      repositories.recordLocalExecutionAdmission(claimed.id, claimed.claimToken, new Date().toISOString()),
    ).toBeTrue();
    const running = drawOnly(app, repositories, number);
    expect(running.card).toMatchObject({ kind: "RUNNING", lane: "In progress", jobId: queued.id });
    expect(running.lane).toBe("In progress");
    expect(running.badge?.textContent).toBe("In progress");
  } finally {
    database.close();
  }
});

type CiActivity = "queued" | "pending" | "in_progress";
function recordCiEvaluation(
  repositories: Repositories,
  number: number,
  sha: string,
  fields: {
    status: "PENDING" | "FAILED";
    running: boolean;
    rollupState: "FAILURE" | "PENDING";
    ciActivity?: CiActivity;
  },
): string {
  return repositories.recordCiSnapshot(
    repository.id,
    number,
    sha,
    fields.status,
    undefined,
    fields.running,
    undefined,
    {
      ...identity,
      displayCiObservedAt: new Date().toISOString(),
      rollupState: fields.rollupState,
      ciPolicyResult: "SATISFIED",
      ciEvaluatorVersion: 1,
      ...(fields.ciActivity === undefined ? {} : { ciActivity: fields.ciActivity }),
    },
  );
}

test("#402 failure rollup outranks unfinished activity on requested and queued cards", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    const requestedNumber = 710;
    const queuedNumber = 711;
    const recordFailure = (number: number) =>
      recordCiEvaluation(repositories, number, sha, {
        status: "FAILED",
        running: true,
        rollupState: "FAILURE",
      });

    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: requestedNumber,
      headSha: sha,
      source: "poll",
    });
    recordFailure(requestedNumber);
    confirmDashboardHead(repositories, requestedNumber, sha);
    const requested = drawOnly(app, repositories, requestedNumber);
    expect(requested.card).toMatchObject({
      kind: "CI_BLOCKED",
      lane: "Inactive",
      ciStatus: "FAILED",
      headSha: sha,
    });
    expect(requested.lane).toBe("Inactive");
    expect(requested.count("Inactive")).toBe("1");
    expect(requested.count("Queued")).toBe("0");
    expect(requested.badge?.textContent).toBe("CI failed");
    expect(requested.badge?.classList.contains("tone-danger")).toBeTrue();

    const queued = queueAutomaticJob(database, repositories, queuedNumber, sha);
    recordFailure(queuedNumber);
    confirmDashboardHead(repositories, queuedNumber, sha);
    const queuedView = drawOnly(app, repositories, queuedNumber);
    expect(queuedView.card).toMatchObject({
      kind: "QUEUED",
      lane: "Inactive",
      jobId: queued.id,
      headSha: sha,
    });
    expect(queuedView.lane).toBe("Inactive");
    expect(queuedView.count("Inactive")).toBe("1");
    expect(queuedView.count("Queued")).toBe("0");
    expect(queuedView.badge?.textContent).toBe("CI failed");
    expect(queuedView.badge?.classList.contains("tone-danger")).toBeTrue();
  } finally {
    database.close();
  }
});

test.each([
  ["queued", "CI queued", 720],
  ["pending", "CI pending", 721],
  ["in_progress", "CI in progress", 722],
] as const)("#403 pending rollup with %s activity renders %s on requested and queued cards", async (activity, badgeText, requestedNumber) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const queuedNumber = requestedNumber + 10;
    const recordPending = (number: number) =>
      recordCiEvaluation(repositories, number, sha, {
        status: "PENDING",
        running: true,
        rollupState: "PENDING",
        ciActivity: activity,
      });

    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: requestedNumber,
      headSha: sha,
      source: "poll",
    });
    recordPending(requestedNumber);
    confirmDashboardHead(repositories, requestedNumber, sha);
    const requested = drawOnly(app, repositories, requestedNumber);
    expect(requested.card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      ciStatus: "PENDING",
      headSha: sha,
    });
    expect(requested.lane).toBe("Queued");
    expect(requested.count("Queued")).toBe("1");
    expect(requested.count("Inactive")).toBe("0");
    expect(requested.badge?.textContent).toBe(badgeText);
    expect(requested.reasons).toEqual([]);

    const queued = queueAutomaticJob(database, repositories, queuedNumber, sha);
    recordPending(queuedNumber);
    confirmDashboardHead(repositories, queuedNumber, sha);
    const queuedView = drawOnly(app, repositories, queuedNumber);
    expect(queuedView.card).toMatchObject({
      kind: "QUEUED",
      lane: "Queued",
      jobId: queued.id,
      headSha: sha,
    });
    expect(queuedView.lane).toBe("Queued");
    expect(queuedView.count("Queued")).toBe("1");
    expect(queuedView.count("Inactive")).toBe("0");
    expect(queuedView.badge?.textContent).toBe(badgeText);
    expect(queuedView.reasons).toEqual([]);
  } finally {
    database.close();
  }
});

type NonAuthoritativeCiScenario = {
  readonly label: string;
  readonly status: "PENDING" | "PASSED";
  readonly running: boolean;
  readonly versioned: boolean;
  readonly fresh: boolean;
  readonly policyCurrent: boolean;
};
const nonAuthoritativeCiScenarios: readonly NonAuthoritativeCiScenario[] = [
  { label: "legacy running", status: "PENDING", running: true, versioned: false, fresh: true, policyCurrent: true },
  { label: "legacy PASSED", status: "PASSED", running: false, versioned: false, fresh: true, policyCurrent: true },
  {
    label: "stale legacy running",
    status: "PENDING",
    running: true,
    versioned: false,
    fresh: false,
    policyCurrent: true,
  },
  {
    label: "stale legacy PASSED",
    status: "PASSED",
    running: false,
    versioned: false,
    fresh: false,
    policyCurrent: true,
  },
  {
    label: "stale versioned running",
    status: "PENDING",
    running: true,
    versioned: true,
    fresh: false,
    policyCurrent: true,
  },
  {
    label: "stale versioned PASSED",
    status: "PASSED",
    running: false,
    versioned: true,
    fresh: false,
    policyCurrent: true,
  },
  {
    label: "mismatched legacy running",
    status: "PENDING",
    running: true,
    versioned: false,
    fresh: true,
    policyCurrent: false,
  },
  {
    label: "mismatched legacy PASSED",
    status: "PASSED",
    running: false,
    versioned: false,
    fresh: true,
    policyCurrent: false,
  },
  {
    label: "mismatched versioned running",
    status: "PENDING",
    running: true,
    versioned: true,
    fresh: true,
    policyCurrent: false,
  },
  {
    label: "mismatched versioned PASSED",
    status: "PASSED",
    running: false,
    versioned: true,
    fresh: true,
    policyCurrent: false,
  },
];
function recordNonAuthoritativeCi(
  repositories: Repositories,
  number: number,
  sha: string,
  scenario: NonAuthoritativeCiScenario,
): void {
  const observedAt = scenario.fresh
    ? new Date().toISOString()
    : new Date(Date.now() - WAITING_MERGEABILITY_MAX_AGE_MS - 1000).toISOString();
  repositories.recordCiSnapshot(repository.id, number, sha, scenario.status, undefined, scenario.running, undefined, {
    ...identity,
    ...(scenario.policyCurrent ? {} : { reviewConfigId: "1".repeat(64), policyDigest: "2".repeat(64) }),
    displayCiObservedAt: observedAt,
    ...(scenario.versioned
      ? {
          ciEvaluatorVersion: 1 as const,
          rollupState: scenario.status === "PASSED" ? ("SUCCESS" as const) : ("PENDING" as const),
          ciPolicyResult: "SATISFIED" as const,
          ...(scenario.running ? { ciActivity: "in_progress" as const } : {}),
        }
      : {}),
  });
}

// #403/#523: only current versioned rollup evidence may imply progress or readiness.
test.each(
  nonAuthoritativeCiScenarios.map((scenario) => [scenario.label, scenario] as const),
)("exact regression: strict waiting and queued cards never infer progress or readiness from %s CI", async (_label, scenario) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const requestNumber = 730;
    const queuedNumber = 731;
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: requestNumber,
      headSha: sha,
      source: "poll",
    });
    recordNonAuthoritativeCi(repositories, requestNumber, sha, scenario);
    confirmDashboardHead(repositories, requestNumber, sha);
    const requestedView = drawOnly(app, repositories, requestNumber);
    expect(requestedView.card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
      ciRunning: false,
    });
    expect(requestedView.card).not.toHaveProperty("ciObservation");
    expect(requestedView.card).not.toHaveProperty("ciStatus");
    expect(requestedView.card).not.toHaveProperty("ciActivity");
    expect(requestedView.lane).toBe("Queued");
    expect(requestedView.badge?.textContent).toBe("Review requested");
    expect(requestedView.badge?.classList.contains("tone-neutral")).toBeTrue();
    expect(requestedView.reasons).toEqual([]);

    const queued = queueAutomaticJob(database, repositories, queuedNumber, sha);
    recordNonAuthoritativeCi(repositories, queuedNumber, sha, scenario);
    confirmDashboardHead(repositories, queuedNumber, sha);
    const queuedView = drawOnly(app, repositories, queuedNumber);
    expect(queuedView.card).toMatchObject({
      kind: "QUEUED",
      lane: "Queued",
      jobId: queued.id,
      gate: { kind: "NONE" },
    });
    expect(queuedView.card).not.toHaveProperty("ciBypass");
    expect((queuedView.card as { ciRunning?: boolean }).ciRunning).not.toBe(true);
    expect((queuedView.card as { ciActivity?: unknown }).ciActivity).toBeUndefined();
    expect(
      (queuedView.card as { ciObservation?: { ciActivity?: unknown; running?: boolean } }).ciObservation?.ciActivity,
    ).toBeUndefined();
    expect(queuedView.lane).toBe("Queued");
    expect(queuedView.badge?.textContent).toBe("Review requested");
    expect(queuedView.badge?.classList.contains("tone-neutral")).toBeTrue();
    expect(queuedView.reasons).toEqual([]);
  } finally {
    database.close();
  }
});

function queueManualJob(repositories: Repositories, number: number, sha: string) {
  const snapshotId = recordCurrentCiSnapshot(
    repositories,
    repository.id,
    number,
    sha,
    "PASSED",
    undefined,
    false,
    undefined,
    { ...identity, displayCiObservedAt: new Date().toISOString(), ...passingCiProof },
  );
  const queued = repositories.enqueueReviewForPassedHead(
    repository.id,
    number,
    sha,
    identity,
    snapshotId,
    true,
    0,
    "manual",
  );
  if (!queued) throw new Error("expected a manual queued review");
  return queued;
}

test("exact regression: current manual bypass keeps readiness independent of legacy running and PASSED CI", async () => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("c");
    const number = 732;
    const queued = queueManualJob(repositories, number, sha);
    for (const scenario of nonAuthoritativeCiScenarios.filter(
      (candidate) => candidate.label === "legacy running" || candidate.label === "legacy PASSED",
    )) {
      recordNonAuthoritativeCi(repositories, number, sha, scenario);
      confirmDashboardHead(repositories, number, sha);
      const view = drawOnly(app, repositories, number);
      expect(view.card).toMatchObject({
        kind: "QUEUED",
        lane: "Queued",
        jobId: queued.id,
        gate: { kind: "NONE" },
        ciBypass: true,
      });
      expect(view.card).not.toHaveProperty("ciObservation");
      expect(view.card).not.toHaveProperty("ciRunning");
      expect(view.card).not.toHaveProperty("ciActivity");
      expect(view.lane).toBe("Queued");
      expect(view.badge?.textContent).toBe("Ready");
      expect(view.badge?.classList.contains("tone-ok")).toBeTrue();
      expect(view.reasons).toEqual([]);
    }
  } finally {
    database.close();
  }
});

test.each([
  ["running", "PENDING", true],
  ["PASSED", "PASSED", false],
] as const)("exact regression: stale manual bypass never infers progress or readiness from legacy %s CI", async (_label, status, running) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("d");
    const number = 733;
    const queued = queueManualJob(repositories, number, sha);
    const updatedDigest = "3".repeat(64);
    repositories.upsertRepository({ ...repository, policyDigest: updatedDigest });
    repositories.recordCiSnapshot(repository.id, number, sha, status, undefined, running, undefined, {
      ...identity,
      policyDigest: updatedDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    confirmDashboardHead(repositories, number, sha);
    const view = drawOnly(app, repositories, number);
    expect(view.card).toMatchObject({
      kind: "QUEUED",
      lane: "Queued",
      jobId: queued.id,
      gate: { kind: "NONE" },
    });
    expect(view.card).not.toHaveProperty("ciBypass");
    expect(view.card).not.toHaveProperty("ciObservation");
    expect(view.card).not.toHaveProperty("ciActivity");
    expect(view.lane).toBe("Queued");
    expect(view.badge?.textContent).toBe("Review requested");
    expect(view.badge?.classList.contains("tone-neutral")).toBeTrue();
    expect(view.reasons).toEqual([]);
  } finally {
    database.close();
  }
});

test.each([
  "strict request",
  "queued",
] as const)("final boundary: legacy fresh CI approval stays Review requested without Inactive authority on %s cards", async (path) => {
  const app = await createDashboardApp();
  const { database, repositories } = fixture();
  try {
    const sha = head("e");
    const number = 734;
    if (path === "strict request") {
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha: sha,
        source: "poll",
      });
    } else {
      queueAutomaticJob(database, repositories, number, sha);
    }
    repositories.recordCiSnapshot(
      repository.id,
      number,
      sha,
      "PENDING",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: repository.policyDigest,
        displayCiObservedAt: new Date().toISOString(),
      },
      true,
    );
    confirmDashboardHead(repositories, number, sha);
    const view = drawOnly(app, repositories, number);
    expect(view.card).toMatchObject(
      path === "strict request"
        ? {
            kind: "REQUESTED_AWAITING_CI",
            lane: "Queued",
            tag: "REVIEW REQUESTED",
            headSha: sha,
            ciRunning: false,
          }
        : {
            kind: "QUEUED",
            lane: "Queued",
            tag: "QUEUED",
            headSha: sha,
            gate: { kind: "NONE" },
          },
    );
    expect(view.card).not.toHaveProperty("ciObservation");
    expect(view.card).not.toHaveProperty("ciEvaluatorVersion");
    expect(view.card).not.toHaveProperty("rollupState");
    expect(view.card).not.toHaveProperty("ciPolicyResult");
    expect(view.lane).toBe("Queued");
    expect(view.count("Queued")).toBe("1");
    expect(view.count("Inactive")).toBe("0");
    expect(view.badge?.textContent).toBe("Review requested");
    expect(view.badge?.classList.contains("tone-neutral")).toBeTrue();
    expect(view.rendered.textContent).not.toContain("CI approval waiting");
    expect(view.reasons).toEqual([]);
  } finally {
    database.close();
  }
});

// #377: status badges read in sentence case at the display boundary; CI/SSH stay acronyms and
// the canonical uppercase tags stay on the wire.
function sentenceCaseCard(number: number, fields: Record<string, unknown>): DashboardCard {
  return {
    repositoryId: "repo-acme-api",
    repositoryLabel: "acme/api",
    pullRequestNumber: number,
    pullRequestUrl: `https://github.com/acme/api/pull/${number}`,
    headSha: head(String(number % 10)),
    authorLogin: "octocat",
    updatedAt: new Date(Date.now() - number * 1000).toISOString(),
    cancellable: false,
    ...fields,
  } as unknown as DashboardCard;
}
const approvalCopy = "Review requested · awaiting CI observation.";
const sentenceCaseBadges: ReadonlyArray<readonly [string, DashboardCard, string, string]> = [
  [
    "conflict",
    sentenceCaseCard(3771, {
      kind: "CONFLICTING",
      lane: "Inactive",
      tag: "CONFLICTING",
      copy: "Pull request has merge conflicts.",
      baseSha,
      mergeabilityObservedAt: new Date().toISOString(),
    }),
    "Conflicting",
    "danger",
  ],
  [
    "request-derived CI approval",
    sentenceCaseCard(3772, {
      kind: "REQUESTED_AWAITING_CI",
      lane: "Inactive",
      tag: "CI APPROVAL WAITING",
      copy: approvalCopy,
      ciEvaluatorVersion: 1,
      rollupState: "PENDING",
      ciPolicyResult: "SATISFIED",
      ciActivity: "pending",
      ciRunning: false,
      ciStatus: "PENDING",
    }),
    "CI approval waiting",
    "neutral",
  ],
  [
    "queued current CI approval",
    sentenceCaseCard(3773, {
      kind: "QUEUED",
      lane: "Inactive",
      jobId: "job-377-approval",
      gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
      ciObservation: {
        status: "PENDING",
        running: false,
        requirePassedCi: true,
        policyCurrent: true,
        ciApprovalWaiting: true,
        ciEvaluatorVersion: 1,
        rollupState: "PENDING",
        ciPolicyResult: "SATISFIED",
        ciActivity: "pending",
      },
      tag: "QUEUED",
      copy: "Queued for review.",
    }),
    "CI approval waiting",
    "neutral",
  ],
  ...(
    [
      ["STOPPED", "Stopped", "Operator stopped this review."],
      ["BLOCKED", "Blocked", "Checkout policy blocked this review."],
      ["FAILED", "Failed", "Review runtime exited with code 1."],
      ["CANCELLED", "Cancelled", "Required CI was cancelled."],
    ] as const
  ).map(
    ([tag, label, reason], index) =>
      [
        `inactive ${tag}`,
        sentenceCaseCard(3774 + index, { kind: "INACTIVE", lane: "Inactive", tag, copy: reason, reason }),
        label,
        "neutral",
      ] as const,
  ),
  [
    "publication retry",
    sentenceCaseCard(3778, {
      kind: "PUBLICATION_RETRYING",
      lane: "In progress",
      tag: "PUBLICATION RETRY",
      copy: "Publication retry is deferred.",
    }),
    "Publication retry",
    "neutral",
  ],
  [
    "publication reconciliation",
    sentenceCaseCard(3779, {
      kind: "PUBLICATION_RECONCILING",
      lane: "In progress",
      tag: "PUBLICATION RECONCILIATION",
      copy: "Publication requires reconciliation.",
    }),
    "Publication reconciliation",
    "neutral",
  ],
  [
    "owner confirmation",
    sentenceCaseCard(3780, {
      kind: "OWNER_CONFIRMATION",
      lane: "Inactive",
      tag: "OWNER CONFIRMATION REQUIRED",
      copy: "Owner confirmation required; no formal verdict was published.",
      reasonCode: "owner_confirmation",
      treeId: head("e"),
      findingCount: 2,
      createdAt: new Date().toISOString(),
      retryable: false,
    }),
    "Owner confirmation required",
    "neutral",
  ],
  [
    "unknown kind",
    sentenceCaseCard(3781, { kind: "FUTURE_STATE", lane: "Inactive", tag: "FUTURE STATE", copy: "Future." }),
    "Unknown state",
    "neutral",
  ],
  [
    "unknown completed tag",
    sentenceCaseCard(3782, {
      kind: "COMPLETED",
      lane: "Completed",
      tag: "DISMISSED",
      copy: "Review completed.",
      reviewState: "DISMISSED",
      submittedAt: new Date().toISOString(),
      dismissalEpoch: "epoch-377",
    }),
    "Unknown state",
    "neutral",
  ],
  // Already sentence case or acronym-led: preserved exactly.
  [
    "CI blocked",
    sentenceCaseCard(3783, {
      kind: "CI_BLOCKED",
      lane: "Inactive",
      tag: "CI BLOCKED",
      copy: "CI checks are not authorized for review.",
      ciStatus: "FAILED",
    }),
    "CI failed",
    "danger",
  ],
  [
    "requested CI running",
    sentenceCaseCard(3784, {
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
      copy: approvalCopy,
      ciEvaluatorVersion: 1,
      rollupState: "PENDING",
      ciPolicyResult: "SATISFIED",
      ciRunning: true,
      ciStatus: "PENDING",
      ciActivity: "in_progress",
    }),
    "CI in progress",
    "warn",
  ],
  [
    "requested without CI",
    sentenceCaseCard(3785, {
      kind: "REQUESTED_AWAITING_CI",
      lane: "Queued",
      tag: "REVIEW REQUESTED",
      copy: approvalCopy,
      ciRunning: false,
    }),
    "Review requested",
    "neutral",
  ],
  [
    "admission ready",
    sentenceCaseCard(3786, {
      kind: "REQUESTED_AWAITING_ADMISSION",
      lane: "Queued",
      tag: "CI OBSERVED",
      copy: "CI observed · awaiting admission.",
      ciEvaluatorVersion: 1,
      rollupState: "SUCCESS",
      ciPolicyResult: "SATISFIED",
      ciRunning: false,
      ciStatus: "PASSED",
    }),
    "Ready",
    "ok",
  ],
  [
    "running",
    sentenceCaseCard(3787, {
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      copy: "Review is running.",
      claimEpoch: "epoch-377-running",
      environmentLabel: "SSH lab · OCI",
    }),
    "In progress",
    "info",
  ],
  ...(
    [
      ["CHANGES REQUESTED", "Changes requested", "danger"],
      ["APPROVED", "Approved", "ok"],
      ["COMMENTED", "Commented", "neutral"],
      ["MERGED WITHOUT FIX", "Merged without a fix", "merged"],
    ] as const
  ).map(
    ([tag, label, tone], index) =>
      [
        `completed ${tag}`,
        sentenceCaseCard(3788 + index, {
          kind: "COMPLETED",
          lane: "Completed",
          tag,
          copy: tag === "MERGED WITHOUT FIX" ? "Merged without a fix." : "Review completed.",
          reviewState:
            tag === "CHANGES REQUESTED"
              ? "CHANGES_REQUESTED"
              : tag === "MERGED WITHOUT FIX"
                ? "CHANGES_REQUESTED"
                : tag,
          submittedAt: new Date().toISOString(),
          dismissalEpoch: `epoch-377-${index}`,
        }),
        label,
        tone,
      ] as const,
  ),
  [
    "unversioned queued running",
    sentenceCaseCard(3795, {
      kind: "QUEUED",
      lane: "Queued",
      gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
      tag: "CI RUNNING",
      copy: "Waiting for CI checks to finish.",
      ciObservation: { status: "PENDING", running: true, requirePassedCi: true, policyCurrent: true },
    }),
    "Review requested",
    "neutral",
  ],
  [
    "unversioned requested admission",
    sentenceCaseCard(3796, {
      kind: "REQUESTED_AWAITING_ADMISSION",
      lane: "Queued",
      tag: "CI OBSERVED",
      copy: "CI observed · awaiting admission.",
      ciRunning: false,
      ciStatus: "PASSED",
    }),
    "Review requested",
    "neutral",
  ],
];

test.each([
  "initial render",
  "passive refresh",
] as const)("#377 Overview status badges use sentence case, keep CI acronyms and tones on %s", async (path) => {
  const preview = createDashboardPreview();
  const rows = sentenceCaseBadges.map(([, card]) => card);
  if (path === "initial render") preview.state.cards.splice(0, preview.state.cards.length, ...rows);
  const app = await createDashboardApp(undefined, preview);
  if (path === "passive refresh") {
    preview.state.cards.splice(0, preview.state.cards.length, ...rows);
    await app.client.refresh();
    await app.settle();
  }
  while (app.document.querySelector('#board .lane-more[aria-expanded="false"]'))
    await app.click('#board .lane-more[aria-expanded="false"]');
  const rendered = sentenceCaseBadges.map(([name, card]) => {
    const node = overviewCard(app.document, card.pullRequestUrl);
    const badge = node.querySelector(".card-state .badge");
    return {
      name,
      text: badge?.textContent,
      accessibleName: badge?.getAttribute("aria-label") ?? badge?.textContent,
      tone: badge?.className,
      rawTagShown: node.textContent?.includes(card.tag) ? card.tag : null,
    };
  });
  expect(rendered).toEqual(
    sentenceCaseBadges.map(([name, , label, tone]) => ({
      name,
      text: label,
      accessibleName: label,
      tone: `badge tone-${tone}`,
      rawTagShown: null,
    })),
  );
  // Display only: the status contract keeps the canonical uppercase tags.
  const status = (await (
    await app.preview.handler(
      new Request("http://localhost/dashboard/api/status", { headers: { authorization: app.preview.auth } }),
    )
  ).json()) as { cards: DashboardCard[] };
  const tags = (cards: readonly DashboardCard[]) => cards.map((card) => `${card.pullRequestNumber}:${card.tag}`).sort();
  expect(tags(status.cards)).toEqual(tags(rows));
  // The running placement label keeps its own casing.
  expect(
    overviewCard(
      app.document,
      sentenceCaseBadges.find(([name]) => name === "running")![1].pullRequestUrl,
    ).querySelector(".card-environment")?.textContent,
  ).toBe("SSH lab · OCI");
});

test("#377 reason rows de-duplicate both the machine tag and the sentence-case badge label", async () => {
  const preview = createDashboardPreview();
  const inactive = (number: number, tag: string, reason: string) =>
    sentenceCaseCard(number, { kind: "INACTIVE", lane: "Inactive", tag, copy: reason, reason });
  const cards = [
    inactive(3801, "STOPPED", "STOPPED"),
    inactive(3802, "STOPPED", "Stopped."),
    inactive(3803, "BLOCKED", "Blocked"),
    inactive(3804, "CANCELLED", "Cancelled."),
    inactive(3805, "FAILED", "Review runtime exited with code 1."),
    sentenceCaseCard(3806, {
      kind: "CONFLICTING",
      lane: "Inactive",
      tag: "CONFLICTING",
      copy: "Pull request has merge conflicts.",
      baseSha,
      mergeabilityObservedAt: new Date().toISOString(),
    }),
  ];
  preview.state.cards.splice(0, preview.state.cards.length, ...cards);
  const app = await createDashboardApp(undefined, preview);
  await app.click("#board .lane-more");
  const view = cards.map((card) => {
    const node = overviewCard(app.document, card.pullRequestUrl);
    return {
      number: card.pullRequestNumber,
      badge: node.querySelector(".card-state .badge")?.textContent,
      reasons: [...node.querySelectorAll(".card-reason, .reason-box")].map((row) => row.textContent),
    };
  });
  expect(view).toEqual([
    { number: 3801, badge: "Stopped", reasons: [] },
    { number: 3802, badge: "Stopped", reasons: [] },
    { number: 3803, badge: "Blocked", reasons: [] },
    { number: 3804, badge: "Cancelled", reasons: [] },
    { number: 3805, badge: "Failed", reasons: ["Review runtime exited with code 1."] },
    { number: 3806, badge: "Conflicting", reasons: [] },
  ]);
});

test("#377 Overview, Reviews and Settings badges show no all-caps words except real acronyms", async () => {
  const app = await createDashboardApp();
  const acronyms = new Set(["CI", "SSH", "WSL", "OCI"]);
  const shouting = (root: ParentNode) =>
    [...root.querySelectorAll(".badge")]
      .map((node) => node.textContent ?? "")
      .filter((text) => (text.match(/\b[A-Z]{2,}\b/g) ?? []).some((word) => !acronyms.has(word)));
  expect(app.document.querySelectorAll("#board .badge").length).toBeGreaterThan(0);
  expect(shouting(app.document.querySelector("#board")!)).toEqual([]);
  const reviews = app.client.renderExecutionTable(app.preview.state.sessions);
  expect(reviews.querySelectorAll(".badge").length).toBeGreaterThan(0);
  expect(shouting(reviews)).toEqual([]);
  await app.client.refreshEnvironments(true);
  const settings = app.document.querySelector("#review-compute-environments")!;
  expect(settings.querySelectorAll(".badge").length).toBeGreaterThan(0);
  expect(shouting(settings)).toEqual([]);
  // The SSH worker kind stays an acronym in Settings.
  expect(settings.textContent).toContain(" · SSH");
  expect(settings.textContent).not.toMatch(/ · Ssh\b/);
});

// #379 Overview Retry/Stop acknowledge on the exact card before either delayed response.
const failedRepository = "snowykr/kadai-calendar-with-an-unusually-long-repository-name";
const retryLabel = `Retry review for ${failedRepository} #74`;
function boardCardFor(app: DashboardApp, repository: string, number: number): HTMLElement | null {
  return (
    app.document
      .querySelector(`#board .card a.pr-link[href="https://github.com/${repository}/pull/${number}"]`)
      ?.closest<HTMLElement>(".card") ?? null
  );
}
function requireBoardCard(app: DashboardApp, repository: string, number: number): HTMLElement {
  const card = boardCardFor(app, repository, number);
  if (!card) throw new Error(`Missing Overview card for ${repository} #${number}`);
  return card;
}
/** The in-card pending layer: busy state, centered label and decorative spinner. */
function cardFeedback(card: Element): { busy: boolean; text: string | null; spinner: boolean } {
  return {
    busy: card.getAttribute("aria-busy") === "true",
    text: card.querySelector(".card-pending")?.textContent?.trim() ?? null,
    spinner: card.querySelector('.card-pending .card-pending-spinner[aria-hidden="true"]') !== null,
  };
}
const idleFeedback = { busy: false, text: null, spinner: false };
function postCount(app: DashboardApp, path: string): number {
  return app.requests.filter((request) => request === `POST ${path}`).length;
}
function cardSlot(card: Element): { lane: string | null | undefined; index: number } {
  return {
    lane: card.closest(".lane")?.querySelector("h3")?.textContent,
    index: [...card.parentElement!.children].indexOf(card),
  };
}
function retryButton(app: DashboardApp): HTMLButtonElement | null {
  return (
    boardCardFor(app, failedRepository, 74)?.querySelector<HTMLButtonElement>(`[aria-label="${retryLabel}"]`) ?? null
  );
}
function stopTrigger(app: DashboardApp, repository: string, number: number): HTMLButtonElement | null {
  return (
    boardCardFor(app, repository, number)?.querySelector<HTMLButtonElement>(
      `[aria-label="Stop review for ${repository} #${number}"]`,
    ) ?? null
  );
}
function actionStatus(app: DashboardApp): Element {
  const status = app.document.querySelector("#board-action-status");
  if (!status) throw new Error("Missing #board-action-status");
  return status;
}
const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

test("#379 Retry shows Retrying… on the exact card before delayed POST and status, and sends one POST", async () => {
  const app = await createDashboardApp();
  const post = app.hold("/dashboard/api/retry");
  const status = app.hold("/dashboard/api/status");
  const before = requireBoardCard(app, failedRepository, 74);
  const slot = cardSlot(before);
  const button = retryButton(app)!;
  button.focus();
  const started = performance.now();
  // Repeated pointer/keyboard activation in the same task must lock synchronously.
  button.click();
  button.click();
  await nextFrame();
  const firstFeedbackMs = performance.now() - started;
  const pending = requireBoardCard(app, failedRepository, 74);
  expect(cardFeedback(pending)).toEqual({ busy: true, text: "Retrying…", spinner: true });
  expect(firstFeedbackMs).toBeLessThan(100);
  expect(post.pending).toBe(1);
  retryButton(app)?.click();
  await app.settle();
  expect(postCount(app, "/dashboard/api/retry")).toBe(1);
  expect(post.bodies).toEqual([{ jobId: "job-failed-long-74" }]);
  // The layer is inside the original card: same lane, slot, identity and workflow badge.
  expect(cardSlot(pending)).toEqual(slot);
  expect(pending.querySelector("a.pr-link")?.textContent).toBe(`${failedRepository} #74`);
  expect(pending.querySelector(".card-state .badge")?.textContent).toBe("Failed");
  expect(pending.textContent).not.toMatch(/Queued|Ready|In progress/);
  // One announcement with PR identity, outside the busy subtree.
  const announcement = actionStatus(app);
  expect(announcement.getAttribute("role")).toBe("status");
  expect(announcement.closest("#board")).toBeNull();
  expect(announcement.closest('[aria-busy="true"]')).toBeNull();
  expect(announcement.textContent).toContain(`Retrying review for ${failedRepository} #74`);
  // Other cards stay usable.
  expect(cardFeedback(requireBoardCard(app, "acme/api", 128))).toEqual(idleFeedback);
  stopTrigger(app, "acme/api", 128)!.click();
  await app.settle();
  expect(app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open).toBeTrue();
  await app.click("#stop-close");

  // 202 requeued is not execution: an authoritative read starts at once and the layer stays until it renders.
  await post.release(Response.json({ status: "requeued", jobId: "job-failed-long-74" }, { status: 202 }));
  expect(status.pending).toBeGreaterThanOrEqual(1);
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");
  while (status.pending) await status.release();
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
  expect(app.document.querySelector('#board [aria-busy="true"]')).toBeNull();
  expect(postCount(app, "/dashboard/api/retry")).toBe(1);

  // Fast success adds no wait: the next activation settles with the first fresh read.
  post.stop();
  status.stop();
  retryButton(app)!.click();
  await app.settle();
  expect(postCount(app, "/dashboard/api/retry")).toBe(2);
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
});

test("#379 unresolved-POST Retry keeps its warning and shows Retrying… only after confirmation", async () => {
  const app = await createDashboardApp();
  const index = app.preview.state.cards.findIndex((card) => card.pullRequestNumber === 74);
  const original = app.preview.state.cards[index]!;
  app.preview.state.cards.splice(index, 1, { ...original, retryable: false, unresolvedPost: true } as DashboardCard);
  await app.client.refresh(true);
  const post = app.hold("/dashboard/api/retry");
  const dialogSelector = 'dialog[aria-labelledby="confirm-dialog-title"]';
  for (const close of ["cancel", "escape"] as const) {
    retryButton(app)!.click();
    await app.settle();
    expect(app.document.querySelector(`${dialogSelector}[open]`)?.textContent).toContain("may post a second review");
    expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
    if (close === "cancel") await app.click(`${dialogSelector}[open] .dialog-actions button:first-child`);
    else {
      app.document
        .querySelector(`${dialogSelector}[open]`)!
        .dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
      await app.settle();
    }
    expect(postCount(app, "/dashboard/api/retry")).toBe(0);
    expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
  }
  retryButton(app)!.click();
  await app.settle();
  const confirm = app.document.querySelector<HTMLButtonElement>(`${dialogSelector}[open] .btn-danger`)!;
  confirm.click();
  confirm.click();
  await nextFrame();
  expect(app.document.querySelector(`${dialogSelector}[open]`)).toBeNull();
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual({
    busy: true,
    text: "Retrying…",
    spinner: true,
  });
  retryButton(app)?.click();
  await app.settle();
  expect(app.document.querySelector(`${dialogSelector}[open]`)).toBeNull();
  expect(post.bodies).toEqual([{ jobId: "job-failed-long-74", unresolvedPost: true, headSha: original.headSha }]);
});

test("#379 Stop closes the confirmation at once and shows Stopping… for running and queued targets", async () => {
  for (const [repository, number, path, body] of [
    ["acme/api", 128, "/dashboard/api/cancel", { jobId: "job-running-api-128", attempt: 1 }],
    ["acme/api", 131, "/dashboard/api/cancel-queued", { jobId: "job-queued-api-131", afterAttempt: 0 }],
  ] as const) {
    const app = await createDashboardApp();
    const post = app.hold(path);
    const status = app.hold("/dashboard/api/status");
    const slot = cardSlot(requireBoardCard(app, repository, number));
    // Cancel and Escape perform zero POSTs and change nothing.
    stopTrigger(app, repository, number)!.click();
    await app.settle();
    await app.click("#stop-close");
    stopTrigger(app, repository, number)!.click();
    await app.settle();
    app.document.querySelector("#stop-dialog")!.dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
    await app.settle();
    expect(post.bodies).toEqual([]);
    expect(cardFeedback(requireBoardCard(app, repository, number))).toEqual(idleFeedback);

    stopTrigger(app, repository, number)!.click();
    await app.settle();
    const started = performance.now();
    app.document.querySelector<HTMLButtonElement>("#stop-confirm")!.click();
    await nextFrame();
    expect(performance.now() - started).toBeLessThan(100);
    expect(app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open).toBeFalse();
    const pending = requireBoardCard(app, repository, number);
    expect(cardFeedback(pending)).toEqual({ busy: true, text: "Stopping…", spinner: true });
    expect(cardSlot(pending)).toEqual(slot);
    expect(pending.querySelector(".card-state .badge")?.textContent).not.toMatch(/stopped|cancelled/i);
    expect(actionStatus(app).textContent).toContain(`Stopping review for ${repository} #${number}`);
    // The pending target cannot be stopped twice.
    app.document.querySelector<HTMLButtonElement>("#stop-confirm")!.click();
    stopTrigger(app, repository, number)?.click();
    await app.settle();
    expect(app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open).toBeFalse();
    expect(post.bodies).toHaveLength(1);
    expect(post.bodies[0]).toMatchObject(body);
    if (path === "/dashboard/api/cancel-queued") expect(post.bodies[0]).toHaveProperty("queuedAt");

    await post.release();
    expect(status.pending).toBeGreaterThanOrEqual(1);
    expect(cardFeedback(requireBoardCard(app, repository, number)).text).toBe("Stopping…");
    while (status.pending) await status.release();
    expect(boardCardFor(app, repository, number)).toBeNull();
    expect(app.document.querySelector('#board [aria-busy="true"]')).toBeNull();
  }
});

test("#379 explicit 409, 404 and denied rejections restore only the target, report, refresh and allow a new action", async () => {
  for (const code of [409, 404, 403]) {
    const app = await createDashboardApp();
    const post = app.hold("/dashboard/api/retry");
    const stopPost = app.hold("/dashboard/api/cancel");
    stopTrigger(app, "acme/api", 128)!.click();
    await app.settle();
    await app.click("#stop-confirm");
    const button = retryButton(app)!;
    button.focus();
    button.click();
    await app.settle();
    const readsBefore = app.requests.filter((request) => request === "GET /dashboard/api/status").length;
    await post.release(Response.json({ error: `retry rejected ${code}` }, { status: code }));
    expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
    expect(app.document.querySelector("#message")?.textContent).toContain(`retry rejected ${code}`);
    expect(app.requests.filter((request) => request === "GET /dashboard/api/status").length).toBeGreaterThan(
      readsBefore,
    );
    // The unrelated pending Stop keeps its own layer.
    expect(cardFeedback(requireBoardCard(app, "acme/api", 128)).text).toBe("Stopping…");
    expect(app.document.activeElement).toBe(retryButton(app));
    retryButton(app)!.click();
    await app.settle();
    expect(post.bodies).toHaveLength(2);
    expect(stopPost.bodies).toHaveLength(1);
  }
});

test("#379 a lost Retry response reconciles with a fresh read before another Retry is possible", async () => {
  const app = await createDashboardApp();
  const post = app.hold("/dashboard/api/retry");
  const status = app.hold("/dashboard/api/status");
  retryButton(app)!.click();
  await app.settle();
  await post.drop();
  expect(status.pending).toBeGreaterThanOrEqual(1);
  retryButton(app)?.click();
  await app.settle();
  expect(post.bodies).toHaveLength(1);
  while (status.pending) await status.release();
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
  retryButton(app)!.click();
  await app.settle();
  expect(post.bodies).toHaveLength(2);
});

test("#379 a failed refresh after an acknowledged Retry stays stale and guarded until a real read succeeds", async () => {
  const app = await createDashboardApp();
  const post = app.hold("/dashboard/api/retry");
  const status = app.hold("/dashboard/api/status");
  retryButton(app)!.click();
  await app.settle();
  await post.release(Response.json({ status: "requeued", jobId: "job-failed-long-74" }, { status: 202 }));
  await status.release(Response.json({ error: "Status storage is busy." }, { status: 503 }));
  const card = requireBoardCard(app, failedRepository, 74);
  // No indefinite animation or permanent busy state, but the existing stale treatment.
  expect(cardFeedback(card).spinner).toBeFalse();
  expect(cardFeedback(card).busy).toBeFalse();
  expect(app.document.querySelector("#message")?.textContent).toContain("Displayed reviews may be out of date.");
  // The acknowledged write is not undone and cannot be resubmitted from the stale board.
  retryButton(app)?.click();
  await app.settle();
  expect(post.bodies).toHaveLength(1);
  // A failed read is not a confirmed snapshot; only a later successful read releases the guard.
  const failedAgain = app.client.refresh(true);
  await status.release(Response.json({ error: "Status storage is busy." }, { status: 503 }));
  await failedAgain;
  retryButton(app)?.click();
  await app.settle();
  expect(post.bodies).toHaveLength(1);
  status.stop();
  await app.client.refresh();
  await app.settle();
  retryButton(app)!.click();
  await app.settle();
  expect(post.bodies).toHaveLength(2);
});

test("#379 a status read started before Retry settled cannot release the pending card", async () => {
  const app = await createDashboardApp();
  const status = app.hold("/dashboard/api/status");
  const post = app.hold("/dashboard/api/retry");
  const poll = app.client.refresh(true);
  await app.settle();
  expect(status.pending).toBe(1);
  retryButton(app)!.click();
  await app.settle();
  await post.release(Response.json({ status: "requeued", jobId: "job-failed-long-74" }, { status: 202 }));
  // Answer the read that started before settlement first.
  await status.release();
  await poll;
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");
  // Coalesced or not, a read started after settlement must follow.
  expect(status.pending).toBeGreaterThanOrEqual(1);
  while (status.pending) await status.release();
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
});

test("#379 concurrent targets survive filters, and a force-push or new attempt never inherits a layer", async () => {
  const app = await createDashboardApp();
  const retryPost = app.hold("/dashboard/api/retry");
  const stopPost = app.hold("/dashboard/api/cancel");
  retryButton(app)!.click();
  await app.settle();
  stopTrigger(app, "acme/api", 128)!.click();
  await app.settle();
  await app.click("#stop-confirm");
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");
  expect(cardFeedback(requireBoardCard(app, "acme/api", 128)).text).toBe("Stopping…");
  expect(cardFeedback(requireBoardCard(app, "acme/cli", 76))).toEqual(idleFeedback);

  // Filter changes re-render from the same registry.
  await app.openBoardFilter();
  await app.toggleFilterRepository("acme/cli", true);
  await app.applyFilter();
  expect(boardCardFor(app, failedRepository, 74)).toBeNull();
  expect(app.document.querySelector('#board [aria-busy="true"]')).toBeNull();
  await app.openBoardFilter();
  await app.selectAllRepositories();
  await app.applyFilter();
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");
  expect(cardFeedback(requireBoardCard(app, "acme/api", 128)).text).toBe("Stopping…");

  // A newer head/job for #74 and a newer attempt for #128 are different targets.
  const previewCards = app.preview.state.cards;
  const failedIndex = previewCards.findIndex((card) => card.pullRequestNumber === 74);
  previewCards.splice(failedIndex, 1, {
    ...previewCards[failedIndex]!,
    headSha: head("9"),
    jobId: "job-failed-long-74-force-push",
  } as DashboardCard);
  const runningIndex = previewCards.findIndex((card) => card.jobId === "job-running-api-128");
  previewCards.splice(runningIndex, 1, {
    ...previewCards[runningIndex]!,
    cancellation: { kind: "execution", attempt: 2 },
  } as DashboardCard);
  await app.client.refresh(true);
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
  expect(cardFeedback(requireBoardCard(app, "acme/api", 128))).toEqual(idleFeedback);
  retryButton(app)!.click();
  await app.settle();
  expect(retryPost.bodies).toEqual([{ jobId: "job-failed-long-74" }, { jobId: "job-failed-long-74-force-push" }]);
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");

  // Rejecting the old attempt's Stop neither restores nor clears anything on the new attempt.
  await stopPost.release(Response.json({ error: "attempt changed" }, { status: 409 }));
  expect(app.document.querySelector("#message")?.textContent).toContain("attempt changed");
  expect(cardFeedback(requireBoardCard(app, "acme/api", 128))).toEqual(idleFeedback);
  // Settling the old Retry leaves the newer Retry pending.
  await retryPost.release(Response.json({ error: "job superseded" }, { status: 409 }));
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");
  stopTrigger(app, "acme/api", 128)!.click();
  await app.settle();
  await app.click("#stop-confirm");
  expect(stopPost.bodies).toEqual([
    { jobId: "job-running-api-128", attempt: 1 },
    { jobId: "job-running-api-128", attempt: 2 },
  ]);
});

/**
 * A real manual review of one exact head that fails `failures` times. Each operator Retry is admitted
 * the way the dashboard admits it (a fresh manual request epoch) and reuses the same job row. Returns
 * the storage projection after every failure with the job's latest run attempt.
 */
function realFailedRetryCards(failures: number): Array<{ card: DashboardCard; maxAttempt: number | null }> {
  const { database, repositories } = fixture(false);
  try {
    const number = 379;
    const sha = head("c");
    const snapshotId = recordCurrentCiSnapshot(repositories, repository.id, number, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      number,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected a queued manual review");
    const projected: Array<{ card: DashboardCard; maxAttempt: number | null }> = [];
    for (let failure = 1; failure <= failures; failure++) {
      if (failure > 1) {
        expect(repositories.operatorRetryDisposition(queued.id).outcome).toBe("retryable");
        expect(
          repositories.retryOperatorReview(queued.id, stopTokenOf(repositories, queued.id), sha, () =>
            repositories.enqueueReviewForPassedHead(
              repository.id,
              number,
              sha,
              { ...identity, requestEpoch: new Date(Date.now() + failure * 1_000).toISOString() },
              undefined,
              true,
              0,
              "manual",
            ),
          ),
        ).toBe("requeued");
      }
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error(`expected claim ${failure} of the failed review`);
      expect(claimed.id).toBe(queued.id);
      repositories.failReviewJob(claimed.id, claimed.claimToken, "controller_summary_rejected");
      const selected = cards(repositories).filter((card) => card.pullRequestNumber === number);
      expect(selected).toHaveLength(1);
      const maxAttempt =
        database.sqlite
          .query<{ attempt: number | null }, [string]>(
            "SELECT MAX(attempt) AS attempt FROM review_runs WHERE job_id = ?",
          )
          .get(queued.id)?.attempt ?? null;
      projected.push({ card: selected[0]!, maxAttempt });
    }
    return projected;
  } finally {
    database.close();
  }
}

test("#379 a real failed retryable job card exposes retryAttempt from the job's latest attempt", () => {
  const [first, second] = realFailedRetryCards(2);
  expect(first!.card).toMatchObject({
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "FAILED",
    headSha: head("c"),
    retryable: true,
    retryAttempt: 1,
  });
  expect(first!.maxAttempt).toBe(1);
  expect(first!.card).toMatchObject({ evidenceEpoch: expect.any(String) });
  // The retried attempt failed again on the same job row, head, tag and (absent) stop token.
  expect(second!.card).toMatchObject({
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "FAILED",
    jobId: first!.card.jobId,
    headSha: first!.card.headSha,
    retryable: true,
    retryAttempt: 2,
  });
  expect(second!.maxAttempt).toBe(2);
  expect(first!.card).not.toHaveProperty("stopToken");
  expect(second!.card).not.toHaveProperty("stopToken");
});

test.each([
  ["retryAttempt", "requeued", false],
  ["retryAttempt", "rejected", false],
  ["evidenceEpoch", "requeued", false],
  ["evidenceEpoch", "rejected", false],
  ["retryAttempt", "rejected", true],
  ["evidenceEpoch", "requeued", true],
] as const)("#379 a held Retry never locks a newer failed attempt of the same job and head (%s changes, late %s, unresolvedPost=%s)", async (changed, late, unresolved) => {
  const projected = realFailedRetryCards(1)[0]!.card;
  if (projected.kind !== "INACTIVE" || projected.tag !== "FAILED" || !projected.jobId)
    throw new Error("expected failed job");
  expect(projected.retryAttempt).toBe(1);
  // Storage projects an unresolved review POST instead of, never beside, an ordinary Retry.
  const { retryable: _retryable, ...withoutRetryable } = projected;
  const failed = unresolved ? { ...withoutRetryable, unresolvedPost: true } : projected;
  const jobId = projected.jobId;
  const expectedBody = unresolved ? { jobId, unresolvedPost: true, headSha: failed.headSha } : { jobId };
  const app = await createDashboardApp();
  const replace = async (card: DashboardCard) => {
    const cardsNow = app.preview.state.cards;
    // The storage card takes the fixture's failed #74 slot, then replaces itself.
    const index = cardsNow.findIndex(
      (candidate) => candidate.jobId === "job-failed-long-74" || candidate.pullRequestUrl === failed.pullRequestUrl,
    );
    expect(index).toBeGreaterThanOrEqual(0);
    cardsNow.splice(index, 1, card);
    await app.client.refresh(true);
  };
  const storageCard = () => {
    const card = app.document
      .querySelector(`#board .card a.pr-link[href="${failed.pullRequestUrl}"]`)
      ?.closest<HTMLElement>(".card");
    if (!card) throw new Error(`Missing Overview card for ${failed.pullRequestUrl}`);
    return card;
  };
  const retry = () => storageCard().querySelector<HTMLButtonElement>('[aria-label^="Retry review for "]');
  const activateRetry = async () => {
    retry()!.click();
    await app.settle();
    if (!unresolved) return;
    const confirm = app.document.querySelector<HTMLButtonElement>(
      'dialog[aria-labelledby="confirm-dialog-title"][open] .btn-danger',
    );
    if (!confirm) throw new Error("Missing unresolved-POST Retry confirmation");
    confirm.click();
    await app.settle();
  };
  await replace(failed);
  const post = app.hold("/dashboard/api/retry");
  await activateRetry();
  expect(cardFeedback(storageCard())).toEqual({ busy: true, text: "Retrying…", spinner: true });
  expect(post.bodies).toEqual([expectedBody]);

  // The held Retry was admitted; the next attempt then failed on the same job, head, tag and stop token.
  const newer =
    changed === "retryAttempt" ? { ...failed, retryAttempt: 2 } : { ...failed, evidenceEpoch: "f".repeat(64) };
  await replace(newer);
  // The newer failure inherits none of the old Retry's feedback and accepts its own Retry.
  expect(cardFeedback(storageCard())).toEqual(idleFeedback);
  expect(storageCard().querySelector(".card-pending")).toBeNull();
  expect(retry()!.getAttribute("aria-disabled")).toBeNull();
  await activateRetry();
  expect(post.bodies).toEqual([expectedBody, expectedBody]);
  expect(cardFeedback(storageCard())).toEqual({ busy: true, text: "Retrying…", spinner: true });

  // The old attempt's late answer neither clears nor settles the newer pending Retry.
  await post.release(
    late === "requeued"
      ? Response.json({ status: "requeued", jobId }, { status: 202 })
      : Response.json({ error: "job superseded" }, { status: 409 }),
  );
  expect(post.pending).toBe(1);
  expect(cardFeedback(storageCard())).toEqual({ busy: true, text: "Retrying…", spinner: true });
  retry()?.click();
  await app.settle();
  expect(app.document.querySelector('dialog[aria-labelledby="confirm-dialog-title"][open]')).toBeNull();
  expect(post.bodies).toHaveLength(2);
});

test("#379 Reviews table Stop keeps its own path without a card layer", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=reviews]");
  const stop = app.document.querySelector<HTMLButtonElement>('#sessions button[aria-label^="Stop review "]');
  if (!stop) throw new Error("Missing Reviews Stop");
  const post = app.hold("/dashboard/api/cancel");
  stop.click();
  await app.settle();
  await app.click("#stop-confirm");
  expect(post.bodies).toHaveLength(1);
  expect(app.document.querySelector("#sessions .card-pending, #sessions [aria-busy='true']")).toBeNull();
  expect(app.document.querySelector("#board .card-pending")).toBeNull();
  const sessionReads = app.requests.filter((request) => request.startsWith("GET /dashboard/api/sessions")).length;
  await post.release(Response.json({ error: "attempt finished" }, { status: 409 }));
  expect(app.document.querySelector("#review-message")?.textContent).toContain("attempt finished");
  expect(app.requests.filter((request) => request.startsWith("GET /dashboard/api/sessions")).length).toBeGreaterThan(
    sessionReads,
  );
});

/** Declarations of every rule whose selector list contains `selector`, whitespace removed; comments are not selectors. */
function cssDeclarations(selector: string, css = dashboardStyles): string {
  const found: string[] = [];
  for (const match of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (match[1]!.split(",").some((part) => part.trim() === selector)) found.push(match[2]!);
  }
  return found.join(";").replace(/\s+/g, "");
}
function reducedMotionCss(): string {
  const blocks: string[] = [];
  const opener = "@media (prefers-reduced-motion:reduce){";
  for (let start = dashboardStyles.indexOf(opener); start >= 0; start = dashboardStyles.indexOf(opener, start + 1)) {
    let depth = 1;
    let end = start + opener.length;
    while (depth > 0 && end < dashboardStyles.length) {
      if (dashboardStyles[end] === "{") depth++;
      else if (dashboardStyles[end] === "}") depth--;
      end++;
    }
    blocks.push(dashboardStyles.slice(start + opener.length, end - 1));
  }
  return blocks.join("\n");
}

test("#379 the pending layer is an inset, theme-aware card overlay with a 20px spinner and 16px/600 label", () => {
  expect(cssDeclarations(".card")).toContain("position:relative");
  const layer = cssDeclarations(".card-pending");
  expect(layer).toContain("position:absolute");
  expect(layer).toContain("inset:0");
  expect(layer).toContain("border-radius:inherit");
  // Pending feedback must not intercept navigation to the underlying PR.
  expect(layer).toContain("pointer-events:none");
  expect(layer).not.toContain("backdrop-filter");
  expect(layer).not.toMatch(/(^|;)opacity:/);
  const group = cssDeclarations(".card-pending-status");
  expect(group).toContain("gap:8px");
  const spinner = cssDeclarations(".card-pending-spinner");
  expect(spinner).toContain("width:20px");
  expect(spinner).toContain("height:20px");
  expect(spinner).toMatch(/border(-width)?:2\.5px/);
  const label = cssDeclarations(".card-pending-label");
  expect(label).toContain("font-size:16px");
  expect(label).toContain("font-weight:600");
  expect(cssDeclarations(".card-pending-spinner", reducedMotionCss())).toContain("animation:none");
});

test("#379 the pending layer DOM keeps the label and spinner grouped and the spinner decorative", async () => {
  const app = await createDashboardApp();
  app.hold("/dashboard/api/retry");
  retryButton(app)!.click();
  await app.settle();
  const layer = requireBoardCard(app, failedRepository, 74).querySelector(".card-pending");
  expect(layer?.parentElement?.classList.contains("card")).toBeTrue();
  const group = layer?.querySelector(".card-pending-status");
  expect(group?.querySelector('.card-pending-spinner[aria-hidden="true"]')).not.toBeNull();
  expect(group?.querySelector(".card-pending-label")?.textContent).toBe("Retrying…");
});

// 0.5.7 post-integration regressions: one exact target stays locked from every entry point,
// and an unrelated keyboard Priority menu survives another card's settled action.
function keyEvent(app: DashboardApp, key: string): Event {
  const event = new app.window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "key", { value: key });
  return event;
}
/** Enter on a focused native button activates it; linkedom does not synthesize that click. */
function pressEnter(app: DashboardApp, button: HTMLElement): void {
  button.focus();
  if (button.dispatchEvent(keyEvent(app, "Enter"))) button.click();
}
const openConfirmDialog = 'dialog[aria-labelledby="confirm-dialog-title"][open]';

test("#057reg a pending Retry blocks a keyboard Hide on the same stopped card until it settles", async () => {
  const app = await createDashboardApp();
  const index = app.preview.state.cards.findIndex((card) => card.jobId === "job-stopped-cli-119");
  const stopped = app.preview.state.cards[index]!;
  if (stopped.kind !== "INACTIVE" || stopped.tag !== "STOPPED") throw new Error("Missing stopped review fixture");
  // Both Retry and Hide are offered; the newest update keeps the card in the visible Inactive Top 5.
  app.preview.state.cards.splice(index, 1, {
    ...stopped,
    retryable: true,
    updatedAt: new Date().toISOString(),
  } as DashboardCard);
  await app.client.refresh(true);
  const retryLabel119 = "Retry review for acme/cli #119";
  const hideLabel119 = "Hide stopped card for acme/cli #119";
  const button = (label: string) =>
    boardCardFor(app, "acme/cli", 119)?.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`) ?? null;
  expect(button(retryLabel119)).not.toBeNull();
  expect(button(hideLabel119)).not.toBeNull();
  const retryPost = app.hold("/dashboard/api/retry");
  const hidePost = app.hold("/dashboard/api/dismiss-stopped");

  pressEnter(app, button(retryLabel119)!);
  await app.settle();
  expect(retryPost.bodies).toEqual([{ jobId: "job-stopped-cli-119" }]);
  expect(cardFeedback(requireBoardCard(app, "acme/cli", 119)).text).toBe("Retrying…");

  // Tab from Retry reaches Hide next in the card header; Enter, then confirm if a dialog is offered.
  const retry = button(retryLabel119)!;
  const hide = button(hideLabel119)!;
  expect(retry.nextElementSibling).toBe(hide);
  pressEnter(app, hide);
  await app.settle();
  const confirm = app.document.querySelector<HTMLButtonElement>(`${openConfirmDialog} .btn-danger`);
  if (confirm) pressEnter(app, confirm);
  await app.settle();
  expect(postCount(app, "/dashboard/api/dismiss-stopped")).toBe(0);
  expect(hidePost.bodies).toEqual([]);
  expect(app.document.querySelector(openConfirmDialog)).toBeNull();
  expect(cardFeedback(requireBoardCard(app, "acme/cli", 119)).text).toBe("Retrying…");

  // An explicit rejection releases the card; Hide then sends exactly its own target once.
  await retryPost.release(Response.json({ error: "retry rejected" }, { status: 409 }));
  expect(cardFeedback(requireBoardCard(app, "acme/cli", 119))).toEqual(idleFeedback);
  pressEnter(app, button(hideLabel119)!);
  await app.settle();
  pressEnter(app, app.document.querySelector<HTMLButtonElement>(`${openConfirmDialog} .btn-danger`)!);
  await app.settle();
  expect(hidePost.bodies).toEqual([{ jobId: "job-stopped-cli-119", stopToken: stopped.stopToken }]);
  expect(retryPost.bodies).toHaveLength(1);
});

test("#057reg a pending Overview Stop blocks a duplicate Stop of the same attempt from Reviews", async () => {
  const app = await createDashboardApp();
  const session = app.preview.state.sessions.find((row) => row.state === "RUNNING" && row.cancellable === true);
  if (!session) throw new Error("Missing running Reviews fixture");
  // The Overview card and the Reviews row name the same job and execution attempt.
  const index = app.preview.state.cards.findIndex((card) => card.jobId === "job-running-api-128");
  app.preview.state.cards.splice(index, 1, {
    ...app.preview.state.cards[index]!,
    jobId: session.jobId,
    cancellation: { kind: "execution", attempt: session.attempt },
  } as DashboardCard);
  await app.client.refresh(true);
  const target = { jobId: session.jobId, attempt: session.attempt };
  const cancelPost = app.hold("/dashboard/api/cancel");

  stopTrigger(app, "acme/api", 128)!.click();
  await app.settle();
  await app.click("#stop-confirm");
  expect(cancelPost.bodies).toEqual([target]);
  expect(cardFeedback(requireBoardCard(app, "acme/api", 128)).text).toBe("Stopping…");

  await app.click("[data-tab=reviews]");
  const label = `${session.repositoryLabel} #${session.pullRequestNumber}`;
  const reviewsStop = app.document.querySelector<HTMLButtonElement>(
    `#sessions button[aria-label="Stop review ${label}"]`,
  );
  if (!reviewsStop) throw new Error(`Missing Reviews Stop for ${label}`);
  reviewsStop.click();
  await app.settle();
  // Confirming (when a confirmation is offered) must not send the same cancellation again.
  await app.click("#stop-confirm");
  expect(cancelPost.bodies).toEqual([target]);
  expect(postCount(app, "/dashboard/api/cancel")).toBe(1);

  await cancelPost.release();
  await app.settle();
  expect(postCount(app, "/dashboard/api/cancel")).toBe(1);
  expect(app.preview.state.writes.filter((write) => write.startsWith("cancel:"))).toEqual([
    `cancel:${session.jobId}:${session.attempt}`,
  ]);
});

test("#057reg a delayed 409 on another card keeps an open keyboard Priority menu and its focused option", async () => {
  const app = await createDashboardApp();
  const retryPost = app.hold("/dashboard/api/retry");
  const status = app.hold("/dashboard/api/status");
  retryButton(app)!.click();
  await app.settle();
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74)).text).toBe("Retrying…");

  const priorityLabel = "Priority for acme/api #131";
  const trigger = () =>
    requireBoardCard(app, "acme/api", 131).querySelector<HTMLButtonElement>(
      `.ui-select-trigger[aria-label="${priorityLabel}"]`,
    );
  trigger()!.focus();
  trigger()!.dispatchEvent(keyEvent(app, "ArrowDown"));
  await app.settle();
  const menuOpen = () => {
    const current = trigger();
    const menu = current?.closest(".ui-select")?.querySelector('[role="listbox"]');
    return {
      expanded: current?.getAttribute("aria-expanded"),
      hidden: menu ? (menu as HTMLElement).hidden : null,
      focusedOption:
        menu?.contains(app.document.activeElement) === true ? app.document.activeElement?.textContent?.trim() : null,
    };
  };
  const opened = { expanded: "true", hidden: false, focusedOption: "Normal" };
  expect(menuOpen()).toEqual(opened);

  // The other card's explicit rejection, and the read that follows it, leave the menu and focus alone.
  await retryPost.release(Response.json({ error: "retry rejected" }, { status: 409 }));
  expect(app.document.querySelector("#message")?.textContent).toContain("retry rejected");
  expect(cardFeedback(requireBoardCard(app, failedRepository, 74))).toEqual(idleFeedback);
  expect(menuOpen()).toEqual(opened);
  while (status.pending) await status.release();
  expect(menuOpen()).toEqual(opened);

  // The keyboard user can still finish the interaction: Escape returns focus to the trigger.
  app.document.activeElement!.dispatchEvent(keyEvent(app, "Escape"));
  await app.settle();
  expect(trigger()!.getAttribute("aria-expanded")).toBe("false");
  expect(app.document.activeElement).toBe(trigger());
  expect(app.preview.state.writes.filter((write) => write.startsWith("priority:"))).toEqual([]);
});
