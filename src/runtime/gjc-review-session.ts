import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { CommandRunner } from "../github-user/types.js";

export const GJC_REVIEW_PROMPT = readFileSync(new URL("./gjc-review-prompt.txt", import.meta.url), "utf8");
export const GJC_REVIEW_PROMPT_DIGEST = sha256Hex(GJC_REVIEW_PROMPT);
export const GJC_REVIEW_PROTOCOL = "gjc-single-turn-v1" as const;

export function gjcReviewPolicyBinding(): Readonly<{
  protocol: typeof GJC_REVIEW_PROTOCOL;
  promptDigest: string;
}> {
  return Object.freeze({ protocol: GJC_REVIEW_PROTOCOL, promptDigest: GJC_REVIEW_PROMPT_DIGEST });
}

export function gjcReviewPolicyDigest(): string {
  return sha256Hex(canonicalizeJson(gjcReviewPolicyBinding()));
}

export interface GjcReviewSessionInput {
  readonly runner: CommandRunner;
  readonly cwd: string;
  readonly agentDir: string;
  readonly preset: string;
  readonly pullRequestUrl: string;
  readonly githubToken: string;
  readonly githubHost: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly command?: string;
  readonly signal?: AbortSignal;
}

export interface GjcReviewSessionResult {
  readonly stdout: string;
  readonly stderr: string;
}

function processEnvironment(source: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return Object.fromEntries(
    ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR"]
      .map((name) => [name, source[name]] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
  );
}

export async function runGjcReviewSession(input: GjcReviewSessionInput): Promise<GjcReviewSessionResult> {
  const command = input.command ?? fileURLToPath(new URL("../../node_modules/.bin/gjc", import.meta.url));
  const result = await input.runner({
    command,
    args: [
      "--print",
      "--no-session",
      "--no-title",
      "--mpreset",
      input.preset,
      `${input.pullRequestUrl}\n${GJC_REVIEW_PROMPT}`,
    ],
    cwd: input.cwd,
    env: {
      ...processEnvironment(input.environment),
      GJC_CODING_AGENT_DIR: input.agentDir,
      GH_HOST: input.githubHost,
      GH_TOKEN: input.githubToken,
      GITHUB_TOKEN: input.githubToken,
      ...(input.githubHost === "github.com" ? {} : { GH_ENTERPRISE_TOKEN: input.githubToken }),
    },
    timeoutMs: null,
    truncateOutput: true,
    maxStdoutBytes: 16_384,
    maxStderrBytes: 65_536,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (result.exitCode !== 0) {
    const diagnostic = result.stderr
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .trim()
      .slice(-4_000);
    throw new Error(
      `GJC review session exited with code ${result.exitCode}${diagnostic.length === 0 ? "" : `: ${diagnostic}`}`,
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}
