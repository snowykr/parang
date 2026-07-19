export const GJC_COMMIT = "7dc297145f333a00b7e913ce7c8cd5dedeb3fd34" as const;
export const OMO_COMMIT = "d3c72a87370f203615ba6700c6df4ad838bf296b" as const;

export type SourcePolicyDisposition = "ADOPT" | "ADAPT" | "REJECT" | "LOADER_ONLY";

export interface SourceLockV1 {
  readonly id: string;
  readonly project: "GJC" | "OMO";
  readonly commit: string;
  readonly path: string;
  readonly rawSha256: string;
  readonly disposition: SourcePolicyDisposition;
  readonly policy: string;
}

const githubRawUrl = (repository: string, commit: string, path: string): string =>
  `https://raw.githubusercontent.com/${repository}/${commit}/${path}`;

export const SOURCE_LOCKS_V1: readonly SourceLockV1[] = Object.freeze([
  { id: "gjc-system-prompt", project: "GJC", commit: GJC_COMMIT, path: "packages/coding-agent/src/prompts/system/system-prompt.md", rawSha256: "bda54c8f4abafd09e6f0006cdf90309d0143dbc358f362139894d55066b0e876", disposition: "ADOPT", policy: "correctness, specification, evidence, and fail-closed claims before style" },
  { id: "gjc-architect", project: "GJC", commit: GJC_COMMIT, path: "packages/coding-agent/src/prompts/agents/architect.md", rawSha256: "a084bde13cad2ddd1a0778fd0f2cca3f8334c56f8ad9578dc004d269eee14599", disposition: "ADOPT", policy: "P2 boundaries, ownership, dataflow, failure, and root cause" },
  { id: "gjc-review", project: "GJC", commit: GJC_COMMIT, path: "packages/coding-agent/src/tools/review.ts", rawSha256: "3a26ccdf6de8a45ff09468fc97da8af9790f6c4f80d4d6074e842c2dc29c6657", disposition: "ADOPT", policy: "strict finding fields only" },
  { id: "gjc-types", project: "GJC", commit: GJC_COMMIT, path: "packages/coding-agent/src/harness-control-plane/types.ts", rawSha256: "b7c7585060862992f7e5aa6cc042081c71f540cf2e5384ebbfab07d15219fe4a", disposition: "ADOPT", policy: "closed typed terminal contracts" },
  { id: "gjc-finalize", project: "GJC", commit: GJC_COMMIT, path: "packages/coding-agent/src/harness-control-plane/finalize.ts", rawSha256: "201b77e8e9d68c7152629d0b4fe328d5059bf26f412510a2042c84815b929df3", disposition: "ADOPT", policy: "fail-closed finalization; no headless exact-head proof" },
  { id: "gjc-extragoal", project: "GJC", commit: GJC_COMMIT, path: "docs/extragoal-skill-template.md", rawSha256: "fc435a07a27e7759c596c1b60d27c299e6b82c2d831f3d2c849b5a7401fd4487", disposition: "ADOPT", policy: "objective, evidence, acceptance, and risk framing" },
  { id: "omo-review-work", project: "OMO", commit: OMO_COMMIT, path: "packages/shared-skills/skills/review-work/SKILL.md", rawSha256: "bd02445f639ffdfd48b6061e9aba27c3ba3252ef453aa1fee910e8c197e44395", disposition: "ADOPT", policy: "five independent perspectives and all-required completion" },
  { id: "omo-work-with-pr", project: "OMO", commit: OMO_COMMIT, path: ".agents/skills/work-with-pr/SKILL.md", rawSha256: "6fb39a30a808cc049b6533ec357dbd25e4ff47eacc8275804775858affa745e8", disposition: "ADAPT", policy: "CI ordering and read-only context only" },
  { id: "omo-pre-publish", project: "OMO", commit: OMO_COMMIT, path: ".agents/skills/pre-publish-review/SKILL.md", rawSha256: "a4a46f747a6819e9d83809cd47450372887314aebf3aa2a24662091e3211695d", disposition: "REJECT", policy: "no supplementary-security or MAIN reinterpretation" },
  { id: "omo-triage", project: "OMO", commit: OMO_COMMIT, path: ".agents/skills/github-triage/SKILL.md", rawSha256: "ebdf623f6da692d7987293d20a36fd3fb7fc5e71cebd04ffc3640ad7686d67bd", disposition: "ADOPT", policy: "immutable citation and no-evidence-no-claim" },
  { id: "omo-loader", project: "OMO", commit: OMO_COMMIT, path: "packages/skills-loader-core/src/features/builtin-skills/skills/review-work.ts", rawSha256: "1c74ec754e0685bfbbb437c8499d08eb4b250c041fdcfc6753131b48444e8412", disposition: "LOADER_ONLY", policy: "no imported authority, role, or merge policy" },
]);

export const SOURCE_LOCK_URLS_V1: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(SOURCE_LOCKS_V1.map((lock) => [lock.id, githubRawUrl(lock.project === "GJC" ? "Yeachan-Heo/gajae-code" : "code-yeongyu/oh-my-openagent", lock.commit, lock.path)])),
);
