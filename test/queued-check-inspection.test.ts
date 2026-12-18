import { expect, test } from "bun:test";
import { inspectQueuedCheck } from "../src/github-user/queued-check-inspection.js";

const head = "a".repeat(40),
  base = "b".repeat(40);
const request = {
  repository: { id: "widget", host: "github.com", owner: "acme", name: "widget" },
  pullRequestNumber: 7,
  headSha: head,
  baseSha: base,
  observedAt: "2026-01-01T00:00:00Z",
};
const root = "repos/acme/widget";
const link = "https://github.com/acme/widget/actions/runs/23";
function fixture() {
  const completed = { status: "completed", conclusion: "success" };
  const queued = { status: "queued", conclusion: null };
  const app = { id: 99, slug: "github-actions" };
  const run = {
    id: 23,
    head_sha: head,
    check_suite_id: 19,
    run_attempt: 2,
    repository: { full_name: "acme/widget" },
    ...completed,
  };
  const check = (id: number, job: number) => ({
    id,
    name: "test (linux)",
    head_sha: head,
    check_suite: { id: 19 },
    app,
    details_url: `${link}/job/${job}`,
    ...(id === 11 ? queued : completed),
  });
  const job = (id: number, checkId: number) => ({
    id,
    head_sha: head,
    run_id: 23,
    run_attempt: 2,
    check_run_url: `https://api.github.com/${root}/check-runs/${checkId}`,
    ...(id === 31 ? queued : completed),
  });
  const records: Record<string, unknown> = {
    "check-runs/11": check(11, 31),
    "check-runs/12": check(12, 32),
    "check-suites/19": { id: 19, head_sha: head, app, ...completed },
    "actions/runs/23": run,
    "actions/runs/23/attempts/2": { ...run },
    "actions/jobs/31": job(31, 11),
    "actions/jobs/32": job(32, 12),
  };
  const contexts = [11, 12].map((id) => ({
    databaseId: id,
    check: { name: "test (linux)", state: id === 11 ? "QUEUED" : "SUCCESS", link: `${link}/job/${id + 20}` },
  }));
  const observation = { head, base, rollupState: "PENDING", ciApprovalWaiting: false, contexts };
  const calls: string[] = [];
  const inspect = () =>
    inspectQueuedCheck(
      request,
      async () => observation,
      async (path) => {
        calls.push(path);
        expect(path.startsWith(`${root}/`)).toBeTrue();
        return records[path.slice(root.length + 1)];
      },
    );
  return { calls, inspect, records, observation, run };
}
test("#396 queued check is not a job ID and a green parent cannot make it pass", async () => {
  const f = fixture();
  f.observation.contexts.reverse();
  expect(await f.inspect()).toMatchObject({
    status: "confirmed",
    reason: "queued_check_in_successful_actions_attempt",
    check: { name: "test (linux)", link: `${link}/job/31` },
    workflowRunLink: link,
  });
  expect(f.calls.filter((p) => p.endsWith("actions/runs/23"))).toHaveLength(2);
});
test.each([
  "check-suites/19",
  "actions/runs/23/attempts/2",
  "actions/jobs/31",
  "actions/jobs/32",
  "check-runs/11",
  "check-runs/12",
])("#396 missing or failed correlation at %s is unknown", async (key) => {
  const f = fixture();
  delete f.records[key];
  expect((await f.inspect()).status).toBe("unknown");
});
test("#396 reject ambiguous links, stale attempts, failures and approval waits", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => {
      f.observation.rollupState = "FAILURE";
    },
    (f: ReturnType<typeof fixture>) => {
      f.observation.ciApprovalWaiting = true;
    },
    (f: ReturnType<typeof fixture>) => {
      f.observation.contexts[0]!.check.link = "https://example.org/anything";
    },
    (f: ReturnType<typeof fixture>) => {
      f.run.run_attempt = 3;
    },
    (f: ReturnType<typeof fixture>) => {
      Object.assign(f.records["actions/jobs/31"] as object, {
        check_run_url: `https://api.github.com/${root}/check-runs/12`,
      });
    },
  ]) {
    const f = fixture();
    mutate(f);
    expect((await f.inspect()).status).toBe("unknown");
  }
});
