import { expect, test } from "bun:test";
import {
  interpretGitHubCheckRunEvent,
  interpretGitHubCheckSuiteEvent,
  interpretGitHubPullRequestEvent,
} from "../src/cli/main.js";

const repository = {
  id: "repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  useWebhook: true,
};
const headSha = "a".repeat(40);

test("pull-request action handling filters review requests to the configured viewer", () => {
  const webhook = {
    deliveryId: "pr-1",
    event: "pull_request",
    payload: {
      action: "review_requested",
      repository: { full_name: "acme/widget" },
      requested_reviewer: { login: "reviewer" },
      pull_request: { number: 7, head: { sha: headSha } },
    },
  };
  expect(interpretGitHubPullRequestEvent([repository], webhook, undefined, "other")).toBeUndefined();
  expect(interpretGitHubPullRequestEvent([repository], webhook, undefined, "reviewer")).toMatchObject({
    repositoryId: "repo",
    pullRequestNumber: 7,
    headSha,
  });
});

test("self-authored pull-request payloads carry transport identity, never automatic admission authority", () => {
  for (const action of ["opened", "reopened", "ready_for_review", "edited", "review_request_removed"]) {
    const observation = interpretGitHubPullRequestEvent(
      [repository],
      {
        deliveryId: `self-${action}`,
        event: "pull_request",
        payload: {
          action,
          repository: { full_name: "acme/widget" },
          requested_reviewer: { login: "reviewer" },
          pull_request: {
            number: 7,
            head: { sha: headSha },
            draft: false,
            user: { id: 101, login: "reviewer" },
            requestAuthority: "auto_self",
            requestEpoch: "2026-09-01T00:00:00.000Z",
          },
        },
      },
      undefined,
      "reviewer",
    );
    expect(observation).toEqual({ repositoryId: "repo", pullRequestNumber: 7, headSha, status: "PENDING" });
  }
});

test("check events associate only by an exact head SHA", () => {
  const suite = {
    deliveryId: "suite-1",
    event: "check_suite",
    payload: { action: "completed", repository: { full_name: "acme/widget" }, check_suite: { head_sha: headSha } },
  };
  const run = {
    deliveryId: "run-1",
    event: "check_run",
    payload: {
      action: "completed",
      repository: { full_name: "acme/widget" },
      check_run: { head_sha: headSha, pull_requests: [] },
    },
  };
  expect(interpretGitHubCheckSuiteEvent([repository], suite)).toEqual({ repositoryId: "repo", headSha });
  expect(interpretGitHubCheckRunEvent([repository], run)).toEqual({ repositoryId: "repo", headSha });
  expect(
    interpretGitHubCheckSuiteEvent([repository], {
      ...suite,
      payload: { ...suite.payload, check_suite: { head_sha: "b".repeat(40) } },
    }),
  ).toMatchObject({ headSha: "b".repeat(40) });
});
