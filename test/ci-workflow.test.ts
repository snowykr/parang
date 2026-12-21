import { describe, expect, test } from "bun:test";

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};

type Job = {
  name: string;
  if?: string;
  permissions?: unknown;
  "runs-on": string;
  "timeout-minutes": number | string;
  strategy?: { "fail-fast"?: boolean; matrix: { include: { name: string; runner: string; timeout: number }[] } };
  env: Record<string, string>;
  steps: Step[];
};

type Workflow = {
  name: string;
  on: Record<string, Record<string, unknown> | null>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

const workflow = Bun.YAML.parse(
  await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text(),
) as Workflow;
const { scripts } = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
  scripts: Record<string, string>;
};

describe("CI workflow contracts", () => {
  test("tests a branch commit once through its PR, fork PRs included, and pushes only on integration branches", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
    expect(workflow.on.push).toEqual({ branches: ["develop", "main"] });
    // No `edited`: a description edit would cancel the in-flight run of the same head.
    expect(workflow.on.pull_request).toEqual({ types: ["opened", "synchronize", "reopened"] });
  });

  test("isolates cancellation by event and PR or full ref", () => {
    expect(workflow.concurrency).toEqual({
      group: `\${{ github.workflow }}-\${{ github.event_name }}-\${{ github.event.pull_request.number || github.ref }}`,
      "cancel-in-progress": true,
    });
  });

  test("preserves required checks without draft skips, elevated permissions, or unpinned actions", () => {
    expect(workflow.name).toBe("CI");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow.jobs).sort()).toEqual(["check", "test"]);
    expect(workflow.jobs.check!.name).toBe("Check");
    expect(workflow.jobs.check!["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.jobs.check!.strategy).toBeUndefined();
    for (const job of Object.values(workflow.jobs)) {
      expect(job.if).toBeUndefined();
      expect(job.permissions).toBeUndefined();
      for (const step of job.steps) {
        if (step.uses !== undefined) expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
      }
    }
  });

  test("tests on x64 under the required name Test and on arm64, the production architecture", () => {
    const job = workflow.jobs.test!;
    expect(job.name).toBe(`\${{ matrix.name }}`);
    expect(job["runs-on"]).toBe(`\${{ matrix.runner }}`);
    expect(job["timeout-minutes"]).toBe(`\${{ matrix.timeout }}`);
    // With fail-fast off, a failing leg lets its sibling finish instead of leaving it CANCELLED.
    expect(job.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        include: [
          // #431: x64 needs the same 45-minute headroom as arm64 (worst observed 28m10s).
          { name: "Test", runner: "ubuntu-24.04", timeout: 45 },
          { name: "Test (arm64)", runner: "ubuntu-24.04-arm", timeout: 45 },
        ],
      },
    });
  });

  for (const id of ["check", "test"]) {
    test(`${id} validates the exact source head with the pinned runtime and safe installation`, () => {
      const job = workflow.jobs[id]!;
      const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
      const setup = job.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
      const source = `\${{ github.event.pull_request.head.sha || github.sha }}`;
      expect(job.env.CI_SOURCE_SHA).toBe(source);
      expect(checkout?.with).toEqual({ ref: source, "persist-credentials": false });
      expect(setup?.with?.["bun-version"]).toBe("1.4.2");
      // Per architecture, so the x64 and arm64 legs do not share one dependency cache.
      const cache = job.steps.find((step) => step.uses?.startsWith("actions/cache@"));
      expect(cache?.with?.key).toBe(`bun-\${{ runner.os }}-\${{ runner.arch }}-\${{ hashFiles('bun.lock') }}`);
      const runs = job.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]));
      expect(runs).toContain("bun install --frozen-lockfile --ignore-scripts");
      const verify = job.steps.find((step) => step.name === "Verify checked-out source head");
      expect(verify?.run).toContain("git rev-parse HEAD");
      expect(verify?.run).toContain('test "$head" = "$CI_SOURCE_SHA"');
      expect(verify?.run).toContain("exit 1");
    });
  }

  test("checks formatting and types and retains the complete suite and CLI smoke", () => {
    expect(scripts.check).toBe("biome check . && bun run check:types");
    expect(scripts["check:types"]).toBe("tsc --noEmit");
    expect(workflow.jobs.check!.steps.map((step) => step.run)).toContain("bun run check");
    const runs = workflow.jobs.test!.steps.map((step) => step.run);
    const suite = workflow.jobs.test!.steps.find(
      (step) => step.name === "Run complete suite in native namespace domain",
    );
    expect(suite?.run).toContain('bun="$(command -v bun)"');
    expect(suite?.run).toMatch(/"\$bun" test\s*$/);
    expect(runs).toContain("bun run cli -- config validate config/parang.example.toml");
  });

  test("authorizes namespaces in a scoped domain before dropping identity and enabling NNP", () => {
    const setup = workflow.jobs.test!.steps.find(
      (step) => step.name === "Install and verify native filesystem isolation",
    );
    const suite = workflow.jobs.test!.steps.find(
      (step) => step.name === "Run complete suite in native namespace domain",
    );
    expect(setup?.run).toContain("sudo apparmor_parser --replace <<'PROFILE'");
    expect(setup?.run).toContain("profile parang-ci-review flags=(unconfined)");
    expect(setup?.run).toContain("userns,");
    expect(setup?.run).toContain("/usr/bin/bwrap ix,");
    for (const step of [setup, suite]) {
      expect(step?.run).toContain('runner_uid="$(id -u)"');
      expect(step?.run).toContain('runner_gid="$(id -g)"');
      expect(step?.run).toContain('runner_groups="$(id -G)"');
      expect(step?.run).toContain("sudo --preserve-env aa-exec --profile parang-ci-review --");
      expect(step?.run).toContain('setpriv --reuid="$runner_uid" --regid="$runner_gid" --groups="$runner_groups"');
      expect(step?.run).toContain('--no-new-privs env HOME="$HOME" PATH="$PATH" USER="$USER" LOGNAME="$LOGNAME"');
      expect(step?.run).not.toContain("sysctl");
      expect(step?.run).not.toContain("|| true");
    }
    expect(setup?.run).toContain("bwrap --unshare-user --cap-drop ALL");
  });

  test("verifies the pinned workflow linter checksum and requires ShellCheck", () => {
    const step = workflow.jobs.check!.steps.find(
      (entry) => entry.name === "Validate workflow syntax and shell scripts",
    );
    expect(step?.env).toEqual({
      ACTIONLINT_VERSION: "1.7.12",
      ACTIONLINT_SHA256: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
    });
    expect(step?.run).toContain(`https://github.com/rhysd/actionlint/releases/download/v\${ACTIONLINT_VERSION}/`);
    expect(step?.run).toContain(`actionlint_\${ACTIONLINT_VERSION}_linux_amd64.tar.gz`);
    expect(step?.run).toContain('"$ACTIONLINT_SHA256" "$archive" | sha256sum --check');
    expect(step?.run).toContain("command -v shellcheck");
    expect(step?.run).toContain('"$shellcheck_path" --version');
    expect(step?.run).toContain('-shellcheck "$shellcheck_path" .github/workflows/*.yml');
    expect(step?.run).not.toContain("|| true");
  });
});
