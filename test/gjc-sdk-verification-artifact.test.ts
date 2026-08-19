import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

type VerificationArtifact = {
  readonly schemaVersion: number;
  readonly kind: string;
  readonly reviewedCommit: string;
  readonly reviewedBaseCommit: string;
  readonly sourceHash: string;
  readonly sourceHashBasis: {
    readonly algorithm: string;
    readonly command: string;
    readonly snapshotBasis: string;
    readonly baseCommit: string;
    readonly excludedPaths: readonly string[];
  };
  readonly generatedAt: string;
  readonly verificationScope: string;
  readonly verdict: string;
  readonly commands: readonly {
    readonly command: string;
    readonly result: string;
    readonly exitCode: number;
    readonly output: string;
  }[];
  readonly liveDirectSdkProbe: {
    readonly presetEquivalent: string;
    readonly transport: string;
    readonly isolation: string;
    readonly outputSchema: string;
    readonly routes: readonly {
      readonly route: string;
      readonly result: string;
      readonly evidence: string;
    }[];
    readonly result: string;
  };
  readonly reviewAxisOutcomes: Readonly<Record<string, { readonly status: string; readonly note?: string }>>;
  readonly externalCi: {
    readonly status: string;
    readonly reason: string;
  };
};

const artifactPath = "contracts/gjc-sdk-verification-v1.json";

function gitOutput(args: string[]): { readonly exitCode: number; readonly stdout: string } {
  const result = Bun.spawnSync(["git", ...args]);
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout).trim(),
  };
}

function reviewedSourceHash(baseCommit: string, reviewedCommit: string): string {
  const result = Bun.spawnSync([
    "git",
    "diff",
    "--binary",
    baseCommit,
    reviewedCommit,
    "--",
    ".",
    ":(exclude)contracts/gjc-sdk-verification-v1.json",
    ":(exclude)test/gjc-sdk-verification-artifact.test.ts",
  ]);
  expect(result.exitCode).toBe(0);
  return `sha256:${createHash("sha256").update(result.stdout).digest("hex")}`;
}

test("tracks and binds the local GJC SDK verification artifact", async () => {
  const tracked = gitOutput(["ls-files", "--error-unmatch", artifactPath]);
  expect(tracked.exitCode).toBe(0);
  expect(tracked.stdout).toBe(artifactPath);

  const artifact = await Bun.file(artifactPath).json() as VerificationArtifact;
  const reviewedCommit = gitOutput(["rev-parse", "--short", artifact.reviewedCommit]);
  expect(reviewedCommit.exitCode).toBe(0);
  expect(artifact.schemaVersion).toBe(1);
  expect(artifact.kind).toBe("gjc-sdk-local-verification-v1");
  expect(artifact.reviewedCommit).toBe(reviewedCommit.stdout);
  expect(artifact.sourceHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(artifact.sourceHash).toBe(reviewedSourceHash(artifact.reviewedBaseCommit, artifact.reviewedCommit));
  expect(artifact.sourceHashBasis.algorithm).toBe("SHA-256");
  expect(artifact.sourceHashBasis.snapshotBasis).toBe("working-tree-before-final-merge");
  expect(artifact.sourceHashBasis.baseCommit).toBe(artifact.reviewedBaseCommit);
  expect(artifact.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(Number.isNaN(Date.parse(artifact.generatedAt))).toBeFalse();
  expect(artifact.verificationScope).toBe("local");
  expect(artifact.verdict).toBe("local_verification_passed");

  expect(artifact.commands).toEqual([
    expect.objectContaining({ command: "bun test --timeout 10000", result: "passed", exitCode: 0 }),
    expect.objectContaining({ command: "bun run check:types", result: "passed", exitCode: 0 }),
    expect.objectContaining({ command: "git diff --check", result: "passed", exitCode: 0 }),
  ]);
  expect(artifact.commands.every((command) => typeof command.output === "string")).toBeTrue();

  expect(artifact.liveDirectSdkProbe).toMatchObject({
    presetEquivalent: "openai-codex/gpt-5.6-luna:xhigh",
    transport: "direct-local-gjc-sdk",
    result: "passed",
  });
  expect(artifact.liveDirectSdkProbe.routes.map(({ route }) => route)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
  expect(artifact.liveDirectSdkProbe.routes.every(({ result, evidence }) => result === "passed" && evidence.length > 0)).toBeTrue();

  expect(artifact.reviewAxisOutcomes).toMatchObject({
    A1: { status: "CLEAR" },
    A2: { status: "CLEAR" },
    A3: { status: "CLEAR" },
    A4: { status: "CLEAR" },
    A5: { status: "CLEAR" },
  });
  expect(artifact.externalCi.status).not.toBe("passed");
  expect(artifact.externalCi.reason).toContain("local verification claims");
});
