import { expect, test } from "bun:test";
import type { GhGateway, PullRequestData } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { observeBranchProtectionEvidence } from "../src/runtime/production-branch-evidence.js";

const pullRequest: PullRequestData = {
  number: 1,
  headRefOid: "a".repeat(40),
  baseRefOid: "b".repeat(40),
  baseRefName: "main",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
};

test("ruleset-only repositories normalize missing classic branch protection", async () => {
  const gateway = {
    run: async (args: readonly string[]) => {
      if (args[1]?.includes("/protection")) throw new GhApiError(404, "HTTP 404: Branch not protected");
      return { exitCode: 0, stdout: "[[{\"type\":\"required_status_checks\"}]]", stderr: "" };
    },
  } as GhGateway;

  await expect(observeBranchProtectionEvidence(gateway, "acme", "widget", "main", pullRequest)).resolves.toEqual({
    baseRefName: "main",
    classic: null,
    rulesets: [[{ type: "required_status_checks" }]],
  });
});

test("unexpected classic branch protection failures remain fatal", async () => {
  const gateway = {
    run: async (args: readonly string[]) => {
      if (args[1]?.includes("/protection")) throw new GhApiError(403, "forbidden");
      return { exitCode: 0, stdout: "[[]]", stderr: "" };
    },
  } as GhGateway;

  await expect(observeBranchProtectionEvidence(gateway, "acme", "widget", "main", pullRequest)).rejects.toThrow(
    "forbidden",
  );
});
