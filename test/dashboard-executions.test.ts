import { expect, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { githubRepositoryId } from "../src/config/load.js";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { DashboardReviewExecution } from "../src/storage/repository-types.js";
import { seedRepositories } from "./fixtures/repositories.js";

const execution: DashboardReviewExecution = {
  jobId: "job",
  repositoryId: "acme-widget",
  repositoryLabel: "acme/widget",
  pullRequestNumber: 7,
  pullRequestUrl: "https://github.com/acme/widget/pull/7",
  headSha: "a".repeat(40),
  attempt: 1,
  state: "RUNNING",
  startedAt: "2026-09-06T10:00:01.000Z",
  cancellable: true,
  summary: "Review execution is in progress.",
};
const controls: DashboardControl = {
  status: () => ({ cards: [], jobs: [], waitingForCi: [], queueDepth: 0, concurrency: { target: 3, active: 0 } }),
  setPriority: () => "updated",
  cancel: async () => "cancelled",
  dismissMerged: () => "dismissed",
  concurrency: () => ({ target: 3, active: 0 }),
  setConcurrency: (target) => ({ target, active: 0 }),
};
async function script(): Promise<string> {
  const page = await (await createDashboardHandler({ controls })(new Request("http://localhost/dashboard"))).text();
  return page.split("<script>")[1]!.split("</script>")[0]!;
}
class Element {
  className = "";
  textContent = "";
  innerHTML = "";
  href?: string;
  target?: string;
  rel?: string;
  title = "";
  dateTime?: string;
  onclick?: () => void;
  open = false;
  focused = false;
  readonly children: Element[] = [];
  readonly attributes = new Map<string, string>();
  readonly classList = {
    add: (name: string) => {
      this.className += ` ${name}`;
    },
    toggle: (name: string, enabled: boolean) => {
      this.attributes.set(name, String(enabled));
    },
  };
  append(...children: Element[]): void {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]): void {
    this.children.splice(0, this.children.length, ...children);
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  querySelectorAll(): Element[] {
    return this.children
      .flatMap((child) => [child, ...child.querySelectorAll()])
      .filter((node) => node.attributes.has("data-execution-focus"));
  }
  focus(): void {
    this.focused = true;
  }
  contains(node: Element | null): boolean {
    return node !== null && (this === node || this.children.some((child) => child.contains(node)));
  }
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join(" ");
  }
}
async function renderer() {
  const source = await script();
  const stops: DashboardReviewExecution[] = [];
  const render = new Function(
    "document",
    "openStop",
    `${source.slice(source.indexOf("function executionTime("), source.indexOf("const sessionRefresh="))};return renderExecutionTable;`,
  )({ createElement: () => new Element() }, (item: DashboardReviewExecution) => stops.push(item)) as (
    items: DashboardReviewExecution[],
  ) => Element;
  return { render, stops };
}

test("checkout BLOCKED execution is neither failed nor cancelled and never displays a verdict", async () => {
  const { render, stops } = await renderer();
  const table = render([
    {
      ...execution,
      state: "BLOCKED",
      cancellable: false,
      summary: "Checkout policy blocked the reviewer before analysis.",
      result: {
        reviewState: "APPROVED",
        headSha: execution.headSha,
        submittedAt: execution.startedAt,
        reviewUrl: `${execution.pullRequestUrl}#pullrequestreview-42`,
      },
    },
  ]);
  expect(table.text()).toContain("Blocked");
  for (const text of ["Unknown state", "Cancelled", "Failed", "Approved", "View submitted review", "Stop"])
    expect(table.text()).not.toContain(text);
  const chip = table.children[0]!.children[0]!.children[1]!.children[0]!;
  expect(chip.className).not.toContain("execution-failed");
  expect(stops).toEqual([]);
});

test("execution table distinguishes verified verdicts, failures and missing results", async () => {
  const { render, stops } = await renderer();
  const submitted = (reviewState: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED"): DashboardReviewExecution => ({
    ...execution,
    state: "COMPLETED",
    cancellable: false,
    finishedAt: "2026-09-06T10:03:02.000Z",
    summary: "Review submitted to GitHub.",
    result: {
      reviewState,
      headSha: "b".repeat(40),
      submittedAt: "2026-09-06T10:03:00.000Z",
      reviewUrl: `${execution.pullRequestUrl}#pullrequestreview-42`,
    },
  });
  const table = render([
    execution,
    submitted("APPROVED"),
    submitted("CHANGES_REQUESTED"),
    submitted("COMMENTED"),
    { ...execution, state: "FAILED", summary: "GJC exited with code 1.", cancellable: false },
    { ...execution, state: "CANCELLED", summary: "Stopped by operator.", cancellable: false },
    { ...execution, state: "COMPLETED", summary: "No verified review result recorded.", cancellable: false },
  ]);
  expect(table.innerHTML).toContain("Started");
  expect(table.innerHTML).toContain("Finished");
  const rows = table.children[0]!.children;
  expect(rows.map((row) => row.children[1]!.children[0]!.textContent)).toEqual([
    "In progress",
    "Approved",
    "Changes requested",
    "Comment review",
    "Failed",
    "Cancelled",
    "Completed",
  ]);
  expect(rows[0]!.children[2]!.children[0]!.dateTime).toBe(execution.startedAt);
  expect(rows[0]!.children[3]!.text()).toBe("In progress");
  expect(rows[1]!.children[3]!.children[0]!.dateTime).toBe("2026-09-06T10:03:02.000Z");
  expect(rows[1]!.text()).toContain("Reviewed head bbbbbbbb");
  expect(rows[1]!.children[1]!.children[2]!.children[0]!.href).toContain("#pullrequestreview-42");
  expect(rows[3]!.children[1]!.children[0]!.className).not.toContain("verdict-approved");
  expect(rows[4]!.children[3]!.text()).toBe("Not recorded");
  expect(rows.slice(1).every((row) => row.children[4]!.children.length === 0)).toBeTrue();
  rows[0]!.children[4]!.children[0]!.onclick!();
  expect(stops).toEqual([execution]);
});

test("execution rendering contains hostile text and rejects unsafe URLs and invalid dates", async () => {
  const { render } = await renderer();
  const table = render([
    {
      ...execution,
      repositoryLabel: "<img src=x onerror=alert(1)>",
      summary: "<script>alert(1)</script>",
      pullRequestUrl: "javascript:alert(1)",
      startedAt: "not-a-date",
      state: "FAILED",
      finishedAt: "",
      cancellable: true,
    },
  ]);
  const row = table.children[0]!.children[0]!;
  expect(row.children[0]!.children[0]!.href).toBeUndefined();
  expect(row.children[0]!.text()).toContain("<img");
  expect(row.children[1]!.children[1]!.textContent).toBe("<script>alert(1)</script>");
  expect(row.children[1]!.children[1]!.innerHTML).toBe("");
  expect(row.children[2]!.text()).toBe("Not recorded");
  expect(row.children[3]!.text()).toBe("Not recorded");
  expect(row.children[4]!.children).toHaveLength(0);
  expect(render([]).text()).toContain("Queued requests appear in Overview");
});

test("execution polling suppresses stale success and failure while preserving data on refresh errors", async () => {
  const source = await script();
  const elements = new Map<string, Element>();
  const $ = (id: string) => {
    let node = elements.get(id);
    if (!node) {
      node = new Element();
      elements.set(id, node);
    }
    return node;
  };
  const requests: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const renders: unknown[] = [];
  const state = { busy: 0 };
  const refresh = new Function(
    "$",
    "document",
    "state",
    "call",
    "renderExecutionTable",
    "say",
    `${source.slice(source.indexOf("const sessionRefresh="), source.indexOf("function pollSessions("))};return refreshSessions;`,
  )(
    $,
    { activeElement: null },
    state,
    () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
    (value: unknown) => {
      renders.push(value);
      return new Element();
    },
    (node: Element, text: string) => {
      node.textContent = text;
    },
  ) as (force?: boolean) => Promise<void>;
  const stale = refresh();
  await refresh();
  expect(requests).toHaveLength(1);
  const current = refresh(true);
  requests[1]!.resolve([execution]);
  await current;
  requests[0]!.resolve([]);
  await stale;
  expect(renders).toEqual([[execution]]);
  const staleFailure = refresh();
  const newer = refresh(true);
  requests[3]!.resolve([]);
  await newer;
  requests[2]!.reject(new Error("stale"));
  await staleFailure;
  expect($("sessions-message").text()).not.toContain("stale");
  const failed = refresh();
  requests[4]!.reject(new Error("offline"));
  await failed;
  expect(renders).toHaveLength(2);
  expect($("sessions-message").text()).toContain("out of date");
  const malformed = refresh();
  requests[5]!.resolve({ sessions: [] });
  await malformed;
  expect($("sessions-message").text()).toContain("Invalid review execution response");
  expect(renders).toHaveLength(2);
  state.busy = 1;
  await refresh();
  state.busy = 0;
  $("stop-dialog").open = true;
  await refresh();
  $("stop-dialog").open = false;
  expect(requests).toHaveLength(6);
});

test("execution polling updates focused rows and restores focus by attempt and control", async () => {
  const source = await script();
  const { render } = await renderer();
  const elements = new Map<string, Element>();
  const $ = (id: string): Element => {
    let node = elements.get(id);
    if (!node) {
      node = new Element();
      elements.set(id, node);
    }
    return node;
  };
  const document = { activeElement: null as Element | null };
  let response: DashboardReviewExecution[] = [execution];
  let calls = 0;
  const refresh = new Function(
    "$",
    "document",
    "state",
    "call",
    "renderExecutionTable",
    "say",
    `${source.slice(source.indexOf("const sessionRefresh="), source.indexOf("function pollSessions("))};return refreshSessions;`,
  )(
    $,
    document,
    { busy: 0 },
    async () => {
      calls++;
      return response;
    },
    render,
    () => {},
  ) as () => Promise<void>;
  await refresh();
  const link = $("sessions").querySelectorAll()[0]!;
  document.activeElement = link;
  await refresh();
  const replacement = $("sessions").querySelectorAll()[0]!;
  expect(calls).toBe(2);
  expect(replacement).not.toBe(link);
  expect(replacement.focused).toBeTrue();
  const stop = $("sessions")
    .querySelectorAll()
    .find((node) => node.getAttribute("data-execution-focus")?.includes('"stop"'))!;
  document.activeElement = stop;
  response = [
    {
      ...execution,
      state: "COMPLETED",
      cancellable: false,
      finishedAt: "2026-09-06T10:03:00.000Z",
      summary: "Finished without verified publication.",
    },
  ];
  await refresh();
  expect(calls).toBe(3);
  expect($("sessions").text()).toContain("Completed");
  expect($("sessions").text()).not.toContain("In progress");
  expect($("refresh-sessions").focused).toBeTrue();
  expect(
    $("sessions")
      .querySelectorAll()
      .some((node) => node.getAttribute("data-execution-focus")?.includes('"stop"')),
  ).toBeFalse();
});

test("execution interval refreshes only the visible Reviews tab", async () => {
  const source = await script();
  let active = true;
  const document = { hidden: false, querySelector: () => ({ classList: { contains: () => active } }) };
  let calls = 0;
  const poll = new Function(
    "document",
    "refreshSessions",
    `${source.slice(source.indexOf("function pollSessions("), source.indexOf("new MutationObserver("))};return pollSessions;`,
  )(document, () => {
    calls++;
  }) as () => void;
  poll();
  document.hidden = true;
  poll();
  document.hidden = false;
  active = false;
  poll();
  active = true;
  poll();
  expect(calls).toBe(2);
  expect(source).toContain("setInterval(pollSessions,5000)");
});

test("execution cancellation rejects invalid attempts before dispatch", async () => {
  let calls = 0;
  const handler = createDashboardHandler({
    controls: {
      ...controls,
      cancel: async () => {
        calls++;
        return "cancelled";
      },
    },
  });
  for (const attempt of [undefined, 0, -1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1]) {
    const response = await handler(
      new Request("http://localhost/dashboard/api/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobId: "job", attempt }),
      }),
    );
    expect(response.status).toBe(400);
  }
  expect(calls).toBe(0);
});

test("queued cancellation requires a separate complete queue identity and mutation guards", async () => {
  const seen: unknown[] = [];
  const handler = createDashboardHandler({
    auth: { username: "operator", password: "secret" },
    controls: {
      ...controls,
      cancelQueued: async (...args) => {
        seen.push(args);
        return "cancelled";
      },
    },
  });
  const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
  const payload = { jobId: "job", queuedAt: "2026-09-07T00:00:00.000Z", afterAttempt: 1 };
  const request = (body: unknown, headers: Record<string, string> = { authorization: auth }) =>
    new Request("http://localhost/dashboard/api/cancel-queued", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  expect((await handler(request(payload, {}))).status).toBe(401);
  expect((await handler(request(payload, { authorization: auth, origin: "https://attacker.example" }))).status).toBe(
    403,
  );
  for (const body of [
    { jobId: "job" },
    { jobId: "job", attempt: 1 },
    { ...payload, afterAttempt: undefined },
    { ...payload, queuedAt: "" },
    { ...payload, afterAttempt: -1 },
    { ...payload, afterAttempt: 0.5 },
    { ...payload, afterAttempt: "1" },
    { ...payload, afterAttempt: null },
    { ...payload, extra: true },
  ]) {
    expect((await handler(request(body))).status).toBe(400);
  }
  for (const path of ["cancel", "cancel-queued"]) {
    expect(
      (await handler(new Request(`http://localhost/dashboard/api/${path}`, { headers: { authorization: auth } })))
        .status,
    ).toBe(405);
  }
  expect(seen).toEqual([]);
  expect((await handler(request(payload))).status).toBe(200);
  expect(seen).toEqual([["job", payload.queuedAt, 1]]);
});

test("both dashboard surfaces retain the displayed cancellation identity and show stale errors", async () => {
  const source = await script();
  const jobs = [
    execution,
    { jobId: "job", kind: "RUNNING", cancellation: { kind: "execution", attempt: 1 } },
    {
      jobId: "job",
      kind: "QUEUED",
      cancellation: { kind: "queued", queuedAt: "2026-09-07T00:00:00Z", afterAttempt: 0 },
    },
  ];
  for (const job of jobs) {
    const state = { dialogJob: job as unknown };
    const messages: Array<{ id: string; text: string; error: boolean }> = [];
    const sent: Array<{ path: string; body: unknown }> = [];
    const overviewMessage = { id: "overview" };
    let fail = false;
    let overviewRefreshes = 0;
    let reviewRefreshes = 0;
    const confirm = new Function(
      "state",
      "$",
      "message",
      "document",
      "call",
      "jsonOptions",
      "closeStop",
      "refresh",
      "refreshSessions",
      "say",
      `${source.slice(source.indexOf("function cancellationRequest("), source.indexOf("function openStop("))};return confirmStop;`,
    )(
      state,
      (id: string) => ({ id }),
      overviewMessage,
      { querySelector: () => ({ focus() {} }) },
      async (path: string, options: { body: string }) => {
        sent.push({ path, body: JSON.parse(options.body) });
        if (fail) throw new Error("terminal");
      },
      (body: unknown) => ({ body: JSON.stringify(body) }),
      () => {
        state.dialogJob = null;
      },
      async () => {
        overviewRefreshes++;
      },
      async () => {
        reviewRefreshes++;
      },
      (node: { id: string }, text: string, error = false) => messages.push({ id: node.id, text, error }),
    ) as () => Promise<void>;
    await confirm();
    expect(sent[0]).toEqual(
      "cancellation" in job && job.cancellation.kind === "queued"
        ? {
            path: "/dashboard/api/cancel-queued",
            body: { jobId: "job", queuedAt: job.cancellation.queuedAt, afterAttempt: 0 },
          }
        : { path: "/dashboard/api/cancel", body: { jobId: "job", attempt: 1 } },
    );
    expect(messages.at(-1)?.error).toBeFalse();
    state.dialogJob = job;
    fail = true;
    await confirm();
    expect(sent[1]).toEqual(sent[0]);
    expect(messages.at(-1)).toEqual({
      id: job === execution ? "review-message" : "overview",
      text: "Unable to stop this work: terminal",
      error: true,
    });
    expect(state.dialogJob).toBeNull();
    expect(overviewRefreshes).toBe(2);
    expect(reviewRefreshes).toBe(job === execution ? 2 : 0);
    state.dialogJob = { jobId: "job", kind: "RUNNING" };
    fail = false;
    await confirm();
    expect(sent).toHaveLength(2);
    expect(messages.at(-1)?.text).toContain("Cancellation identity is missing");
  }
});

test("execution rows name the repository by owner/name, never by the internal repository id", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    // A manual any-repository review: hash id, never listed.
    const manual = {
      id: githubRepositoryId("snowykr/kadai-calendar"),
      provider: "github" as const,
      externalId: "snowykr/kadai-calendar",
      owner: "snowykr",
      name: "kadai-calendar",
      defaultBranch: "main",
      listed: false,
    };
    // A registered repository with a 0.1.0-style slug id, removed from the list afterwards.
    const registered = {
      id: "yeachan-heo-gajae-code",
      provider: "github" as const,
      externalId: "Yeachan-Heo/gajae-code",
      owner: "Yeachan-Heo",
      name: "gajae-code",
      defaultBranch: "main",
    };
    repositories.upsertRepository({
      ...manual,
      reviewConfigId: policyReviewConfigId(manual, "github.com"),
      policyDigest: gjcReviewPolicyDigest(),
      githubHost: "github.com",
    });
    seedRepositories(repositories, [{ ...registered, enabled: true }]);
    const runs: Array<[string, number, DashboardReviewExecution["state"] | undefined]> = [
      [manual.id, 95, "FAILED"],
      [registered.id, 7047, "CANCELLED"],
      [registered.id, 7048, "COMPLETED"],
      [manual.id, 96, undefined],
    ];
    runs.forEach(([repositoryId, pullRequestNumber, finalState], index) => {
      const repository = repositories.getRepository(repositoryId)!;
      const queued = repositories.recordCiAndEnqueue(
        repositoryId,
        pullRequestNumber,
        String(index + 1).repeat(40),
        "PASSED",
        undefined,
        {
          baseSha: "b".repeat(40),
          reviewConfigId: repository.reviewConfigId!,
          policyDigest: repository.policyDigest!,
          observedDescriptionDigest: "d".repeat(64),
          projectionDigest: "e".repeat(64),
        },
      );
      const job = repositories.claimNextReviewJob();
      if (!queued || job?.id !== queued.id || !job.claimToken) throw new Error("expected a claimed execution");
      database.sqlite
        .query("UPDATE review_runs SET started_at = ? WHERE id = ?")
        .run(`2026-11-28T00:0${index}:00.000Z`, job.claimToken);
      if (finalState === undefined) return;
      database.sqlite
        .query("UPDATE review_runs SET state = ?, finished_at = ? WHERE id = ?")
        .run(finalState, `2026-11-28T00:0${index}:30.000Z`, job.claimToken);
      database.sqlite.query("UPDATE review_jobs SET state = ? WHERE id = ?").run(finalState, job.id);
    });
    expect(repositories.removeRepository(registered.id)).toBeTrue();

    const handler = createDashboardHandler({
      controls: { ...controls, sessions: { list: () => repositories.dashboardReviewExecutions() } },
    });
    const sessions = (await (
      await handler(new Request("http://localhost/dashboard/api/sessions"))
    ).json()) as DashboardReviewExecution[];
    expect(sessions.map((session) => [session.state, session.repositoryLabel, session.pullRequestUrl])).toEqual([
      ["RUNNING", "snowykr/kadai-calendar", "https://github.com/snowykr/kadai-calendar/pull/96"],
      ["COMPLETED", "Yeachan-Heo/gajae-code", "https://github.com/Yeachan-Heo/gajae-code/pull/7048"],
      ["CANCELLED", "Yeachan-Heo/gajae-code", "https://github.com/Yeachan-Heo/gajae-code/pull/7047"],
      ["FAILED", "snowykr/kadai-calendar", "https://github.com/snowykr/kadai-calendar/pull/95"],
    ]);
    expect(sessions.map((session) => session.repositoryId)).toEqual([
      manual.id,
      registered.id,
      registered.id,
      manual.id,
    ]);

    const { render, stops } = await renderer();
    const rows = render(sessions).children[0]!.children;
    const links = rows.map((row) => row.children[0]!.children[0]!);
    expect(links.map((link) => link.textContent)).toEqual([
      "snowykr/kadai-calendar #96",
      "Yeachan-Heo/gajae-code #7048",
      "Yeachan-Heo/gajae-code #7047",
      "snowykr/kadai-calendar #95",
    ]);
    expect(links.map((link) => link.href)).toEqual(sessions.map((session) => session.pullRequestUrl));
    const stop = rows[0]!.children[4]!.children[0]!;
    expect(stop.getAttribute("aria-label")).toBe("Stop review snowykr/kadai-calendar #96");
    stop.onclick!();
    expect(stops.map((session) => session.repositoryLabel)).toEqual(["snowykr/kadai-calendar"]);
    const text = rows.map((row) => row.text()).join(" ");
    expect(text).not.toContain(manual.id);
    expect(text).not.toContain(registered.id);

    const { repositoryLabel: _label, ...unlabelledExecution } = execution;
    const unlabelled = render([unlabelledExecution]).children[0]!.children[0]!;
    expect(unlabelled.children[0]!.children[0]!.textContent).toBe("Repository unavailable #7");
    expect(unlabelled.text()).not.toContain(execution.repositoryId);
  } finally {
    database.close();
  }
});
