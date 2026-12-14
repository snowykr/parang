import { expect, test } from "bun:test";

type Job = {
  if?: string;
  needs?: string | string[];
  concurrency?: { group: string; "cancel-in-progress": boolean };
  permissions: Record<string, string>;
  steps?: { uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }[];
};
type Workflow = {
  on: Record<string, any>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  env: Record<string, string>;
  jobs: Record<string, Job>;
};

const read = async (name: string) =>
  Bun.YAML.parse(await Bun.file(new URL(`../.github/workflows/${name}`, import.meta.url)).text()) as Workflow;
const release = await read("release.yml");
const issues = await read("release-issues.yml");
const version = `\${{ github.event_name == 'push' && github.ref_name || format('v{0}', inputs.version) }}`;

test("only a version tag or a dispatch for one version publishes, serialized per version and never cancelled", async () => {
  expect(release.on).toEqual({
    push: { tags: ["v*.*.*"] },
    workflow_dispatch: {
      inputs: {
        version: expect.objectContaining({ required: true, type: "string" }),
        dry_run: expect.objectContaining({ type: "boolean", default: true }),
      },
    },
  });
  expect(release.concurrency["cancel-in-progress"]).toBe(false);
  // Both triggers of one version share the group.
  expect(release.concurrency.group).toBe(`release-${version}`);
  expect(release.env.RELEASE).toBe(version);
  // A dispatch runs main's scripts, not those of any branch it is started from.
  expect(release.jobs.verify!.if).toBe("github.event_name == 'push' || github.ref == 'refs/heads/main'");
  // Tags still start no CI run.
  expect(Object.keys((await read("ci.yml")).on.push)).toEqual(["branches"]);
});

test("verification has no write access and publication waits for it", () => {
  expect(release.permissions).toEqual({});
  const { verify, publish } = release.jobs;
  expect(Object.values(verify!.permissions).every((access) => access === "read")).toBe(true);
  expect(publish!.needs).toBe("verify");
  expect(publish!.if).toBe("github.event_name == 'push' || !inputs.dry_run");
  expect(Object.entries(publish!.permissions).filter(([, access]) => access !== "read")).toEqual([
    ["contents", "write"],
  ]);
  // Two versions at once could both decide that they are the latest.
  expect(publish!.concurrency).toEqual({ group: "release-publication", "cancel-in-progress": false });
  const command = 'bun scripts/release.ts publish-release "$' + '{RELEASE#v}"';
  expect(verify!.steps!.at(-1)!.run).toBe(`${command} --dry-run`);
  expect(publish!.steps!.at(-1)!.run).toBe(command);
});

test("jobs run only checked-in code with pinned actions, and no expression reaches a shell", () => {
  for (const job of [...Object.values(release.jobs), ...Object.values(issues.jobs)])
    for (const step of job.steps ?? []) {
      if (step.uses !== undefined) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      if (step.uses?.startsWith("actions/checkout@")) {
        // Only the job that pushes the sync branch keeps the token for git.
        expect(step.with).toEqual({
          "fetch-depth": 0,
          "persist-credentials": job === release.jobs.backmerge,
        });
      }
      expect(step.run ?? "").not.toContain(`\${{`);
    }
});

test("issues follow a push to main, a publication or a dispatch, one run at a time, and write nothing else", () => {
  expect(Object.keys(issues.on).sort()).toEqual(["push", "workflow_call", "workflow_dispatch"]);
  expect(issues.on.push).toEqual({ branches: ["main"] });
  expect(issues.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
  expect(issues.permissions).toEqual({});
  const { reconcile } = issues.jobs;
  expect(reconcile!.permissions).toEqual({ contents: "read", issues: "write", "pull-requests": "read" });
  expect(reconcile).toMatchObject({ concurrency: { group: "release-issues", "cancel-in-progress": false } });
  expect(reconcile!.if).toBe("github.event_name == 'push' || github.ref == 'refs/heads/main'");

  // The release calls it directly, after the publication and with no more access than it needs.
  expect(release.jobs.issues).toMatchObject({
    needs: "publish",
    uses: "./.github/workflows/release-issues.yml",
    with: { version, dry_run: false },
    permissions: reconcile!.permissions,
  });
});

test("the sync branch is prepared after the publication and never applied to develop", () => {
  const { backmerge } = release.jobs;
  expect(backmerge!.needs).toBe("publish");
  expect(Object.entries(backmerge!.permissions).filter(([, access]) => access !== "read")).toEqual([
    ["contents", "write"],
  ]);
  expect(backmerge!.steps!.at(-1)!.run).toBe('bun scripts/release.ts backmerge "$' + '{RELEASE#v}"');
  for (const workflow of [release, issues])
    for (const job of Object.values(workflow.jobs))
      for (const step of job.steps ?? []) expect(step.run ?? "").not.toContain("--apply");
});
