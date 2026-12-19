import { afterEach, expect, setSystemTime, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import {
  DASHBOARD_HISTORY_PAGE_IDLE_MS,
  DashboardHistoryError,
  type DashboardHistoryPage,
  type DashboardHistoryPoll,
  type DashboardHistoryQuery,
  type DashboardHistoryRequest,
  DEFAULT_DASHBOARD_HISTORY_QUERY,
  dashboardHistoryCutoff,
  parseDashboardHistoryParams,
} from "../src/storage/dashboard-history.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { setLocalLaneLimit } from "./fixtures/compute-environment.js";

const ANCHOR = "2026-09-30T12:00:00.000Z";
const ANCHOR_MS = Date.parse(ANCHOR);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TOKEN = "A".repeat(24);
const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};

function repositoryInput(id: string, externalId: string, name: string) {
  const settings = { id, provider: "github" as const, externalId, owner: "acme", name, defaultBranch: "main" };
  return {
    ...settings,
    reviewConfigId: policyReviewConfigId(settings, "github.com"),
    policyDigest: gjcReviewPolicyDigest(),
  };
}
const repositoryA = repositoryInput("repo-a", "101", "widget");
const repositoryB = repositoryInput("repo-b", "202", "gadget");

afterEach(() => setSystemTime());

interface ClaimedJob {
  readonly id: string;
  readonly claimToken: string;
  readonly repositoryId: string;
}

/** Two live claims, one per repository, at the fixed anchor time. */
function historyFixture() {
  setSystemTime(new Date(ANCHOR));
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  setLocalLaneLimit(repositories, 4);
  const jobs = [repositoryA, repositoryB].map((repository, index): ClaimedJob => {
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7 + index,
      "a".repeat(40),
      "PASSED",
      undefined,
      {
        baseSha: "b".repeat(40),
        reviewConfigId: repository.reviewConfigId,
        policyDigest: repository.policyDigest,
        observedDescriptionDigest: "d".repeat(64),
        projectionDigest: "e".repeat(64),
      },
      false,
      false,
      0,
      undefined,
      { reviewConfigId: repository.reviewConfigId, policyDigest: repository.policyDigest, ...passingCiProof },
    );
    if (!queued) throw new Error("expected queued history execution");
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || job.id !== queued.id) throw new Error("expected claimed history execution");
    return { id: job.id, claimToken: job.claimToken, repositoryId: repository.id };
  });
  const attempts = new Map(jobs.map((job) => [job.id, 1]));
  const insert = database.sqlite.query(
    "INSERT INTO review_runs (id, job_id, attempt, state, started_at, finished_at, environment_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const addRun = (id: string, job: ClaimedJob, state: string, startedAt: string, environmentId: string | null) => {
    const attempt = attempts.get(job.id)! + 1;
    attempts.set(job.id, attempt);
    insert.run(id, job.id, attempt, state, startedAt, ANCHOR, environmentId);
    return { jobId: job.id, attempt };
  };
  return { database, repositories, jobs, addRun };
}

/** One stored instant in several equivalent textual forms. */
function startText(ms: number, variant: number): string {
  const iso = new Date(ms).toISOString();
  if (variant === 1) return iso.replace(".000Z", "Z");
  if (variant === 2) return new Date(ms + 9 * HOUR).toISOString().replace("Z", "+09:00");
  return iso;
}

/**
 * More than 1,000 attempts in the last seven days, in groups of three that share
 * one start instant across both jobs, plus window boundaries and invalid starts.
 */
function seedHistory(fixture: ReturnType<typeof historyFixture>, count = 1_150): void {
  const states = ["COMPLETED", "FAILED", "CANCELLED"];
  fixture.database.sqlite.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const group = Math.floor(index / 3);
      const ms = ANCHOR_MS - group * 25 * 60_000 - (group % 7);
      fixture.addRun(
        `history-${index}`,
        fixture.jobs[index % 2]!,
        states[index % 3]!,
        startText(ms, index % 4),
        index % 5 === 0 ? null : "local",
      );
    }
    const [jobA, jobB] = fixture.jobs as [ClaimedJob, ClaimedJob];
    fixture.addRun("edge-cutoff", jobA, "FAILED", new Date(ANCHOR_MS - 7 * DAY).toISOString(), "local");
    fixture.addRun("edge-before-cutoff", jobB, "FAILED", new Date(ANCHOR_MS - 7 * DAY - 1).toISOString(), "local");
    fixture.addRun("edge-after-anchor", jobA, "FAILED", new Date(ANCHOR_MS + 1).toISOString(), "local");
    fixture.addRun("edge-month", jobB, "COMPLETED", new Date(ANCHOR_MS - 20 * DAY).toISOString(), null);
    fixture.addRun("edge-invalid", jobA, "FAILED", "not-a-time", "local");
    fixture.addRun("edge-empty", jobB, "FAILED", "", "local");
  })();
}

interface RunFact {
  readonly jobId: string;
  readonly attempt: number;
  readonly startedAt: string;
  readonly state: string;
  readonly environmentId: string | null;
  readonly repositoryId: string;
}

function runFacts(database: ParangDatabase): readonly RunFact[] {
  return database.sqlite
    .query<
      {
        job_id: string;
        attempt: number;
        started_at: string;
        state: string;
        environment_id: string | null;
        repository_id: string;
      },
      []
    >(`SELECT runs.job_id, runs.attempt, runs.started_at, runs.state, runs.environment_id, jobs.repository_id
      FROM review_runs AS runs JOIN review_jobs AS jobs ON jobs.id = runs.job_id`)
    .all()
    .map((row) => ({
      jobId: row.job_id,
      attempt: row.attempt,
      startedAt: row.started_at,
      state: row.state,
      environmentId: row.environment_id,
      repositoryId: row.repository_id,
    }));
}

const key = (row: { readonly jobId: string; readonly attempt: number }): string => `${row.jobId}#${row.attempt}`;

/** Independent oracle: JavaScript time parsing, filtering and the renderer's sort. */
function expectedKeys(facts: readonly RunFact[], page: DashboardHistoryPage, filtered = true): readonly string[] {
  const cutoff = Date.parse(page.range.cutoff);
  const anchor = Date.parse(page.range.anchor);
  const query = page.query;
  const direction = query.order === "oldest" ? 1 : -1;
  return facts
    .filter((fact) => {
      const start = Date.parse(fact.startedAt);
      if (!Number.isFinite(start) || start < cutoff || start > anchor) return false;
      if (!filtered) return true;
      return (
        (query.repositoryIds.length === 0 || query.repositoryIds.includes(fact.repositoryId)) &&
        (query.states.length === 0 || (query.states as readonly string[]).includes(fact.state)) &&
        ((query.environmentIds.length === 0 && !query.unknownEnvironment) ||
          (fact.environmentId === null ? query.unknownEnvironment : query.environmentIds.includes(fact.environmentId)))
      );
    })
    .sort(
      (a, b) =>
        (Date.parse(a.startedAt) - Date.parse(b.startedAt)) * direction ||
        (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0) ||
        a.attempt - b.attempt,
    )
    .map(key);
}

function readPage(repositories: Repositories, request: DashboardHistoryRequest): DashboardHistoryPage {
  const result = repositories.dashboardReviewExecutionHistory(request);
  if (result.kind !== "page") throw new Error("expected a history page");
  return result;
}

function readPoll(repositories: Repositories, pageToken: string): DashboardHistoryPoll {
  const result = repositories.dashboardReviewExecutionHistory({ kind: "poll", pageToken });
  if (result.kind !== "poll") throw new Error("expected a history poll");
  return result;
}

function walkForward(repositories: Repositories, first: DashboardHistoryPage): DashboardHistoryPage[] {
  const pages = [first];
  while (pages.at(-1)!.hasNext) {
    if (pages.length > 100) throw new Error("history walk did not terminate");
    pages.push(readPage(repositories, { kind: "navigate", pageToken: pages.at(-1)!.pageToken, direction: "next" }));
  }
  return pages;
}

function historyError(read: () => unknown): string | undefined {
  try {
    read();
  } catch (error) {
    if (error instanceof DashboardHistoryError) return error.code;
    throw error;
  }
  return undefined;
}

test("history pages reach every match of the full window exactly once in both directions", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture);
    const facts = runFacts(fixture.database);
    for (const pageSize of [50, 100, 200] as const)
      for (const order of ["newest", "oldest"] as const) {
        const first = readPage(fixture.repositories, { kind: "fresh", query: { pageSize, order } });
        expect(first.range).toEqual({
          period: "7d",
          cutoff: new Date(ANCHOR_MS - 7 * DAY).toISOString(),
          anchor: ANCHOR,
        });
        const expected = expectedKeys(facts, first);
        expect(expected.length).toBeGreaterThan(1_000);
        expect(first.total).toBe(expected.length);
        const forward = walkForward(fixture.repositories, first);
        expect(forward.flatMap((page) => page.rows.map(key))).toEqual([...expected]);
        forward.forEach((page, index) => {
          expect(page.offset).toBe(index * pageSize);
          expect(page.total).toBe(expected.length);
          expect(page.hasPrevious).toBe(index > 0);
          expect(page.hasNext).toBe(index < forward.length - 1);
          if (index < forward.length - 1) expect(page.rows).toHaveLength(pageSize);
        });
        const backward = [forward.at(-1)!];
        while (backward.at(-1)!.hasPrevious)
          backward.push(
            readPage(fixture.repositories, {
              kind: "navigate",
              pageToken: backward.at(-1)!.pageToken,
              direction: "previous",
            }),
          );
        expect(backward.map((page) => page.offset)).toEqual(forward.map((page) => page.offset).reverse());
        expect(
          backward
            .reverse()
            .flatMap((page) => page.rows.map(key))
            .join(","),
        ).toBe(expected.join(","));
      }
    const keys = expectedKeys(facts, readPage(fixture.repositories, { kind: "fresh", query: {} }));
    const ids = new Set(keys.map((value) => value.split("#")[0]));
    expect(ids.size).toBe(2);
    const runKey = (id: string) => {
      const row = fixture.database.sqlite
        .query<{ job_id: string; attempt: number }, [string]>("SELECT job_id, attempt FROM review_runs WHERE id = ?")
        .get(id)!;
      return `${row.job_id}#${row.attempt}`;
    };
    expect(keys).toContain(runKey("edge-cutoff"));
    for (const excluded of ["edge-before-cutoff", "edge-after-anchor", "edge-month", "edge-invalid", "edge-empty"])
      expect(keys).not.toContain(runKey(excluded));
  } finally {
    fixture.database.close();
  }
});

test("history periods bound the start window before counting and ordering", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture);
    const facts = runFacts(fixture.database);
    for (const period of ["1h", "1d", "7d", "1mo", "1y"] as const) {
      const first = readPage(fixture.repositories, { kind: "fresh", query: { period, order: "oldest" } });
      expect(first.range.cutoff).toBe(dashboardHistoryCutoff(period, new Date(ANCHOR)).toISOString());
      const expected = expectedKeys(facts, first);
      expect(first.total).toBe(expected.length);
      expect(first.rows.map(key)).toEqual(expected.slice(0, 50));
    }
    const month = readPage(fixture.repositories, { kind: "fresh", query: { period: "1mo" } });
    const week = readPage(fixture.repositories, { kind: "fresh", query: { period: "7d" } });
    expect(month.total).toBe(week.total + 2);
  } finally {
    fixture.database.close();
  }
});

test("history filters apply before ordering and paging while choices cover the whole window", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture);
    const facts = runFacts(fixture.database);
    const queries: Partial<DashboardHistoryQuery>[] = [
      { repositoryIds: ["repo-b"] },
      { states: ["FAILED"] },
      { unknownEnvironment: true },
      { environmentIds: ["local"] },
      { environmentIds: ["local"], unknownEnvironment: true },
      { repositoryIds: ["repo-b", "repo-a"], states: ["CANCELLED", "RUNNING"], unknownEnvironment: true },
      { repositoryIds: ["repo-b"], states: ["FAILED"], environmentIds: ["local"], order: "oldest", pageSize: 100 },
    ];
    for (const query of queries) {
      const first = readPage(fixture.repositories, { kind: "fresh", query });
      const expected = expectedKeys(facts, first);
      expect(first.total).toBe(expected.length);
      expect(walkForward(fixture.repositories, first).flatMap((page) => page.rows.map(key))).toEqual([...expected]);
      for (const row of first.rows) {
        if (first.query.repositoryIds.length > 0) expect(first.query.repositoryIds).toContain(row.repositoryId);
        if (first.query.states.length > 0) expect(first.query.states).toContain(row.state);
      }
    }
    const all = readPage(fixture.repositories, { kind: "fresh", query: {} });
    const filtered = readPage(fixture.repositories, {
      kind: "fresh",
      query: { repositoryIds: ["repo-a"], states: ["FAILED"] },
    });
    expect(filtered.choices).toEqual(all.choices);
    const window = expectedKeys(facts, all, false);
    const inWindow = facts.filter((fact) => window.includes(key(fact)));
    const count = (predicate: (fact: RunFact) => boolean) => inWindow.filter(predicate).length;
    expect(all.choices).toEqual({
      repositories: [
        { repositoryId: "repo-a", repositoryLabel: "acme/widget", count: count((f) => f.repositoryId === "repo-a") },
        { repositoryId: "repo-b", repositoryLabel: "acme/gadget", count: count((f) => f.repositoryId === "repo-b") },
      ],
      environments: [
        {
          environmentId: "local",
          environmentLabel: expect.any(String),
          count: count((f) => f.environmentId === "local"),
        },
        { count: count((f) => f.environmentId === null) },
      ],
      states: (["RUNNING", "COMPLETED", "FAILED", "CANCELLED"] as const).map((state) => ({
        state,
        count: count((f) => f.state === state),
      })),
      truncated: false,
    });
    const empty = readPage(fixture.repositories, { kind: "fresh", query: { repositoryIds: ["repo-missing"] } });
    expect(empty).toMatchObject({ total: 0, offset: 0, rows: [], hasPrevious: false, hasNext: false });
    expect(empty.choices).toEqual(all.choices);
    expect(
      historyError(() =>
        fixture.repositories.dashboardReviewExecutionHistory({
          kind: "navigate",
          pageToken: empty.pageToken,
          direction: "next",
        }),
      ),
    ).toBe("invalid_request");
  } finally {
    fixture.database.close();
  }
});

test("history polls re-project exactly the displayed rows and keep live Stop authority on later pages", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture);
    const [jobA] = fixture.jobs as [ClaimedJob, ClaimedJob];
    // The live claim started three days ago: it is far beyond page one.
    fixture.database.sqlite
      .query("UPDATE review_runs SET started_at = ? WHERE id = ?")
      .run(new Date(ANCHOR_MS - 3 * DAY).toISOString(), jobA.claimToken);
    const pages = walkForward(
      fixture.repositories,
      readPage(fixture.repositories, { kind: "fresh", query: { pageSize: 50 } }),
    );
    const index = pages.findIndex((page) => page.rows.some((row) => row.jobId === jobA.id && row.attempt === 1));
    expect(index).toBeGreaterThan(1);
    const page = pages[index]!;
    expect(page.rows.find((row) => row.attempt === 1 && row.jobId === jobA.id)).toMatchObject({
      state: "RUNNING",
      cancellable: true,
    });
    const poll = readPoll(fixture.repositories, page.pageToken);
    expect(poll).toMatchObject({ kind: "poll", pageToken: page.pageToken, newResults: false });
    expect(poll.rows).toEqual(page.rows.map((execution) => ({ status: "current", execution })));
    fixture.database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", jobA.id);
    const expired = readPoll(fixture.repositories, page.pageToken);
    const claimed = expired.rows.find(
      (row) => row.status === "current" && row.execution.jobId === jobA.id && row.execution.attempt === 1,
    );
    expect(claimed).toMatchObject({ status: "current", execution: { state: "RUNNING", cancellable: false } });
    expect(expired.rows.map((row) => (row.status === "missing" ? undefined : key(row.execution)))).toEqual(
      page.rows.map(key),
    );
  } finally {
    fixture.database.close();
  }
});

test("history browsing keeps its insertion high-water mark and reports new results without moving pages", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture);
    const first = readPage(fixture.repositories, { kind: "fresh", query: {} });
    const second = readPage(fixture.repositories, { kind: "navigate", pageToken: first.pageToken, direction: "next" });
    const unrelated = readPage(fixture.repositories, { kind: "fresh", query: { repositoryIds: ["repo-b"] } });
    // Committed after the fresh query, but started inside its window.
    const late = fixture.addRun(
      "late-insert",
      fixture.jobs[0]!,
      "FAILED",
      new Date(ANCHOR_MS - HOUR).toISOString(),
      null,
    );
    expect(readPoll(fixture.repositories, second.pageToken).newResults).toBeTrue();
    // The new attempt belongs to repo-a, outside this page's filters.
    expect(readPoll(fixture.repositories, unrelated.pageToken).newResults).toBeFalse();
    const pages = walkForward(fixture.repositories, second);
    const browsed = [first, ...pages].flatMap((page) => page.rows.map(key));
    expect(browsed).not.toContain(key(late));
    expect(browsed).toHaveLength(first.total);
    expect(new Set(browsed).size).toBe(browsed.length);
    const refreshed = readPage(fixture.repositories, { kind: "fresh", query: {} });
    expect(refreshed.total).toBe(first.total + 1);
    expect(readPoll(fixture.repositories, refreshed.pageToken).newResults).toBeFalse();
  } finally {
    fixture.database.close();
  }
});

test("history polls report an existing attempt that newly matches the filters without an insert", () => {
  const fixture = historyFixture();
  try {
    const [jobA] = fixture.jobs as [ClaimedJob, ClaimedJob];
    const completed = readPage(fixture.repositories, { kind: "fresh", query: { states: ["COMPLETED"] } });
    expect(completed).toMatchObject({ total: 0, rows: [] });
    expect(readPoll(fixture.repositories, completed.pageToken).newResults).toBeFalse();
    const highWater = fixture.database.sqlite
      .query<{ high_water: number }, []>("SELECT max(rowid) AS high_water FROM review_runs")
      .get()!.high_water;
    // The live RUNNING attempt finishes in place: same row, no new rowid.
    fixture.repositories.completeReviewJob(jobA.id, jobA.claimToken, "APPROVED", {});
    expect(
      fixture.database.sqlite
        .query<{ high_water: number }, []>("SELECT max(rowid) AS high_water FROM review_runs")
        .get()!.high_water,
    ).toBe(highWater);
    const refreshed = readPage(fixture.repositories, { kind: "fresh", query: { states: ["COMPLETED"] } });
    expect(refreshed.rows.map(key)).toEqual([key({ jobId: jobA.id, attempt: 1 })]);
    expect(readPoll(fixture.repositories, completed.pageToken).newResults).toBeTrue();
  } finally {
    fixture.database.close();
  }
});

test("history choices keep every repository shown on the page usable beyond the choice cap", () => {
  setSystemTime(new Date(ANCHOR));
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  try {
    // 201 repositories; zero-padded IDs sort lexicographically, so `repo-200` is
    // the only one past the first 200 choices, and it owns the newest attempt.
    const inputs = Array.from({ length: 201 }, (_, index) => {
      const suffix = String(index).padStart(3, "0");
      return repositoryInput(`repo-${suffix}`, String(10_000 + index), `name-${suffix}`);
    });
    const insert = database.sqlite.query(
      "INSERT INTO review_runs (id, job_id, attempt, state, started_at, finished_at, environment_id) VALUES (?, ?, 1, 'COMPLETED', ?, ?, 'local')",
    );
    inputs.forEach((repository, index) => {
      repositories.upsertRepository(repository);
      const queued = repositories.recordCiAndEnqueue(
        repository.id,
        1,
        "a".repeat(40),
        "PASSED",
        undefined,
        {
          baseSha: "b".repeat(40),
          reviewConfigId: repository.reviewConfigId,
          policyDigest: repository.policyDigest,
          observedDescriptionDigest: "d".repeat(64),
          projectionDigest: "e".repeat(64),
        },
        false,
        false,
        0,
        undefined,
        { reviewConfigId: repository.reviewConfigId, policyDigest: repository.policyDigest, ...passingCiProof },
      );
      if (!queued) throw new Error("expected queued history execution");
      // Older attempts for repo-000..repo-199; the newest belongs to repo-200.
      insert.run(`choice-${index}`, queued.id, new Date(ANCHOR_MS - (201 - index) * 60_000).toISOString(), ANCHOR);
    });
    for (const query of [{}, { repositoryIds: ["repo-200"] }] satisfies Partial<DashboardHistoryQuery>[]) {
      const page = readPage(repositories, { kind: "fresh", query });
      expect(page.rows[0]?.repositoryId).toBe("repo-200");
      expect(page.choices.truncated).toBeTrue();
      const usable = page.choices.repositories.map((choice) => choice.repositoryId);
      for (const row of page.rows) expect(usable).toContain(row.repositoryId);
      for (const selected of page.query.repositoryIds) expect(usable).toContain(selected);
    }
  } finally {
    database.close();
  }
});

test("history refuses equal-sum membership swaps before a page boundary", () => {
  const fixture = historyFixture();
  try {
    const { database, repositories } = fixture;
    for (let i = 1; i <= 53; i++)
      fixture.addRun(
        "swap-" + i,
        fixture.jobs[0]!,
        i === 2 || i === 3 ? "CANCELLED" : "FAILED",
        new Date(ANCHOR_MS - i * 1000).toISOString(),
        "local",
      );
    database.sqlite.exec(
      "UPDATE review_runs SET rowid=1000+rowid; UPDATE review_runs SET rowid=CAST(substr(id,6) AS INTEGER) WHERE id LIKE 'swap-%'",
    );
    const page = readPage(repositories, { kind: "fresh", query: { states: ["FAILED"] } });
    expect(page.total).toBe(51);
    database.sqlite.exec(
      "UPDATE review_runs SET state=CASE WHEN rowid IN (1,4) THEN 'COMPLETED' ELSE 'FAILED' END WHERE rowid BETWEEN 1 AND 4",
    );
    expect(
      historyError(() => readPage(repositories, { kind: "navigate", direction: "next", pageToken: page.pageToken })),
    ).toBe("results_changed");
  } finally {
    fixture.database.close();
  }
});

test("history refuses navigation after membership changes and marks stale displayed rows", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture);
    const first = readPage(fixture.repositories, { kind: "fresh", query: { states: ["FAILED"] } });
    const second = readPage(fixture.repositories, { kind: "navigate", pageToken: first.pageToken, direction: "next" });
    const [changed, removed] = second.rows;
    if (!changed || !removed) throw new Error("expected displayed failed rows");
    fixture.database.sqlite
      .query("UPDATE review_runs SET state = 'COMPLETED' WHERE job_id = ? AND attempt = ?")
      .run(changed.jobId, changed.attempt);
    fixture.database.sqlite
      .query("DELETE FROM review_runs WHERE job_id = ? AND attempt = ?")
      .run(removed.jobId, removed.attempt);
    const poll = readPoll(fixture.repositories, second.pageToken);
    expect(poll.rows[0]).toMatchObject({ status: "outside_query", execution: { state: "COMPLETED" } });
    expect(poll.rows[1]).toEqual({ status: "missing", jobId: removed.jobId, attempt: removed.attempt });
    expect(poll.rows.slice(2).every((row) => row.status === "current")).toBeTrue();
    for (const direction of ["next", "previous"] as const)
      expect(
        historyError(() =>
          fixture.repositories.dashboardReviewExecutionHistory({
            kind: "navigate",
            pageToken: second.pageToken,
            direction,
          }),
        ),
      ).toBe("results_changed");
    // A transition between two matching states is not a membership change.
    const unfiltered = readPage(fixture.repositories, { kind: "fresh", query: {} });
    const target = unfiltered.rows.find((row) => row.state === "FAILED")!;
    fixture.database.sqlite
      .query("UPDATE review_runs SET state = 'CANCELLED' WHERE job_id = ? AND attempt = ?")
      .run(target.jobId, target.attempt);
    expect(
      readPage(fixture.repositories, { kind: "navigate", pageToken: unfiltered.pageToken, direction: "next" }).offset,
    ).toBe(50);
  } finally {
    fixture.database.close();
  }
});

test("history page handles are opaque, bounded to their direction and expire when idle", () => {
  const fixture = historyFixture();
  try {
    seedHistory(fixture, 60);
    const read = (request: DashboardHistoryRequest) => () =>
      fixture.repositories.dashboardReviewExecutionHistory(request);
    expect(historyError(read({ kind: "poll", pageToken: TOKEN }))).toBe("page_expired");
    expect(historyError(read({ kind: "navigate", pageToken: TOKEN, direction: "next" }))).toBe("page_expired");
    expect(historyError(read({ kind: "poll", pageToken: "short" }))).toBe("invalid_request");
    expect(historyError(read({ kind: "fresh", query: { pageSize: 25 as 50 } }))).toBe("invalid_request");
    expect(historyError(read({ kind: "fresh", query: { states: ["QUEUED" as "RUNNING"] } }))).toBe("invalid_request");
    const first = readPage(fixture.repositories, { kind: "fresh", query: {} });
    expect(first.pageToken).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(historyError(read({ kind: "navigate", pageToken: first.pageToken, direction: "previous" }))).toBe(
      "invalid_request",
    );
    const last = readPage(fixture.repositories, { kind: "navigate", pageToken: first.pageToken, direction: "next" });
    expect(last).toMatchObject({ offset: 50, hasNext: false, hasPrevious: true });
    expect(historyError(read({ kind: "navigate", pageToken: last.pageToken, direction: "next" }))).toBe(
      "invalid_request",
    );
    setSystemTime(new Date(ANCHOR_MS + DASHBOARD_HISTORY_PAGE_IDLE_MS - 1));
    expect(readPoll(fixture.repositories, first.pageToken).rows).toHaveLength(50);
    // Polling kept the first page alive; the unused last page expired.
    setSystemTime(new Date(ANCHOR_MS + 2 * DASHBOARD_HISTORY_PAGE_IDLE_MS - 2));
    expect(historyError(read({ kind: "poll", pageToken: last.pageToken }))).toBe("page_expired");
    expect(readPoll(fixture.repositories, first.pageToken).rows).toHaveLength(50);
    // Handles belong to one process-local store, as after a restart.
    expect(
      historyError(() =>
        new Repositories(fixture.database).dashboardReviewExecutionHistory({
          kind: "poll",
          pageToken: first.pageToken,
        }),
      ),
    ).toBe("page_expired");
  } finally {
    fixture.database.close();
  }
});

test("history cutoffs use elapsed hours and days and clamped UTC calendar months and years", () => {
  const cutoff = (period: Parameters<typeof dashboardHistoryCutoff>[0], anchor: string) =>
    dashboardHistoryCutoff(period, new Date(anchor)).toISOString();
  expect(cutoff("1h", "2026-03-29T01:30:00.123Z")).toBe("2026-03-29T00:30:00.123Z");
  expect(cutoff("1d", "2026-03-01T00:00:00.000Z")).toBe("2026-02-28T00:00:00.000Z");
  expect(cutoff("7d", "2026-01-03T05:06:07.008Z")).toBe("2025-12-27T05:06:07.008Z");
  expect(cutoff("1mo", "2024-03-31T10:20:30.456Z")).toBe("2024-02-29T10:20:30.456Z");
  expect(cutoff("1mo", "2023-03-31T10:20:30.456Z")).toBe("2023-02-28T10:20:30.456Z");
  expect(cutoff("1mo", "2026-01-15T23:59:59.999Z")).toBe("2025-12-15T23:59:59.999Z");
  expect(cutoff("1mo", "2026-05-31T00:00:00.000Z")).toBe("2026-04-30T00:00:00.000Z");
  expect(cutoff("1y", "2024-02-29T12:00:00.000Z")).toBe("2023-02-28T12:00:00.000Z");
  expect(cutoff("1y", "2028-02-29T12:00:00.000Z")).toBe("2027-02-28T12:00:00.000Z");
  expect(cutoff("1y", "2026-09-30T12:00:00.000Z")).toBe("2025-09-30T12:00:00.000Z");
});

test("history request parameters are validated, normalized and single-mode", () => {
  const parse = (query: string) => parseDashboardHistoryParams(new URLSearchParams(query));
  expect(parse("")).toEqual({ kind: "fresh", query: DEFAULT_DASHBOARD_HISTORY_QUERY });
  expect(
    parse(
      "period=1mo&pageSize=200&order=oldest&repositoryId=repo-b&repositoryId=repo-a&repositoryId=repo-b&state=FAILED&environmentId=local",
    ),
  ).toEqual({
    kind: "fresh",
    query: {
      period: "1mo",
      pageSize: 200,
      order: "oldest",
      repositoryIds: ["repo-a", "repo-b"],
      states: ["FAILED"],
      environmentIds: ["local"],
      unknownEnvironment: false,
    },
  });
  expect(parse("unknownEnvironment=true")).toEqual({
    kind: "fresh",
    query: { ...DEFAULT_DASHBOARD_HISTORY_QUERY, unknownEnvironment: true },
  });
  expect(parse(`pageToken=${TOKEN}`)).toEqual({ kind: "poll", pageToken: TOKEN });
  expect(parse(`pageToken=${TOKEN}&direction=previous`)).toEqual({
    kind: "navigate",
    pageToken: TOKEN,
    direction: "previous",
  });
  const tooMany = Array.from({ length: 101 }, (_, index) => `repositoryId=repo-${index}`).join("&");
  for (const invalid of [
    "period=1w",
    "period=",
    "pageSize=25",
    "pageSize=050",
    "pageSize=1e2",
    "size=50",
    "period=1h&period=1d",
    "pageSize=50&pageSize=50",
    "order=asc",
    "state=failed",
    "state=QUEUED",
    "state=FAILED&state=RUNNING",
    "environmentId=bad%20id",
    "environmentId=unknown",
    "environmentId=local&environmentId=other",
    "environmentId=local&unknownEnvironment=true",
    "unknownEnvironment=false",
    "unknownEnvironment=true&unknownEnvironment=true",
    "repositoryId=../x",
    "repositoryId=",
    "repository=repo-a",
    "bogus=1",
    "pageToken=short",
    `pageToken=${TOKEN}&pageToken=${TOKEN}`,
    `pageToken=${TOKEN}&period=1h`,
    "direction=next",
    `pageToken=${TOKEN}&direction=up`,
    `pageToken=${TOKEN}&direction=next&period=1h`,
    `pageToken=${TOKEN}&direction=next&direction=next`,
    tooMany,
  ])
    expect(historyError(() => parse(invalid))).toBe("invalid_request");
});
