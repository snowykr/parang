import { expect, test } from "bun:test";
import { sha256Hex } from "../src/contracts/canonical.js";
import type { CommandRequest } from "../src/github-user/types.js";
import {
  GJC_REVIEW_PROMPT,
  gjcReviewPolicyBinding,
  gjcReviewPolicyDigest,
  runGjcReviewSession,
} from "../src/runtime/gjc-review-session.js";

test("keeps the revised evidence-based review prompt byte-for-byte", () => {
  expect(sha256Hex(GJC_REVIEW_PROMPT)).toBe("32115b6ab9be31e3026e179ba3494c7787f91ca5edc4a66c58e55c98260a155b");
  expect(GJC_REVIEW_PROMPT.startsWith("DO NOT MOVE SESSION\n")).toBeTrue();
  expect(GJC_REVIEW_PROMPT.endsWith("- Ensure the submitted review body follows the format above.\n")).toBeTrue();
});

test("binds the revised prompt and protocol to the admission policy identity", () => {
  expect(gjcReviewPolicyBinding()).toEqual({
    protocol: "gjc-single-turn-v1",
    promptDigest: "32115b6ab9be31e3026e179ba3494c7787f91ca5edc4a66c58e55c98260a155b",
  });
  expect(gjcReviewPolicyDigest()).toBe("06251e5338c2ed1e761c4e471d335734922ec20e105e3ce45f0f6d8be59dc17d");
});

test("runs one non-isolated GJC turn with the PR URL and exact prompt", async () => {
  let request: CommandRequest | undefined;
  const signal = new AbortController().signal;
  await runGjcReviewSession({
    runner: async (candidate) => {
      request = candidate;
      return { exitCode: 0, stdout: "done", stderr: "" };
    },
    cwd: "/reviews/acme-widget-pr7",
    agentDir: "/var/lib/parang/gjc-agent",
    preset: "review-luna",
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
    githubToken: "secret",
    githubHost: "github.com",
    environment: { PATH: "/usr/bin", PARANG_DASHBOARD_PASSWORD: "must-not-leak" },
    command: "/opt/parang/node_modules/.bin/gjc",
    signal,
  });

  expect(request).toEqual({
    command: "/opt/parang/node_modules/.bin/gjc",
    args: [
      "--print",
      "--no-session",
      "--no-title",
      "--mpreset",
      "review-luna",
      `https://github.com/acme/widget/pull/7\n${GJC_REVIEW_PROMPT}`,
    ],
    cwd: "/reviews/acme-widget-pr7",
    env: {
      PATH: "/usr/bin",
      GJC_CODING_AGENT_DIR: "/var/lib/parang/gjc-agent",
      GH_HOST: "github.com",
      GH_TOKEN: "secret",
      GITHUB_TOKEN: "secret",
    },
    timeoutMs: null,
    truncateOutput: true,
    maxStdoutBytes: 16_384,
    maxStderrBytes: 65_536,
    signal,
  });
});

test("fails the review job when the GJC turn exits unsuccessfully", async () => {
  await expect(
    runGjcReviewSession({
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "failed" }),
      cwd: "/reviews/acme-widget-pr7",
      agentDir: "/var/lib/parang/gjc-agent",
      preset: "review-luna",
      pullRequestUrl: "https://github.com/acme/widget/pull/7",
      githubToken: "secret",
      githubHost: "github.com",
      environment: {},
      command: "gjc",
    }),
  ).rejects.toThrow("GJC review session exited with code 1");
});
