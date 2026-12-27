import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type NativeReviewAnalysis,
  parseNativeReviewAnalysis,
  validateNativeReviewEvidence,
} from "../src/review/analysis.js";
import { rejectedEvidence } from "../src/runtime/gjc-review-steering.js";

const REVIEW_AXES = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
type ReviewAxis = (typeof REVIEW_AXES)[number];

interface EvidenceCitation {
  readonly revision: "head" | "base";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

interface AttributionAnchor {
  readonly revision: "head" | "mergeBase";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

interface AttributionFields {
  readonly trigger: string;
  readonly before: string;
  readonly after: string;
  readonly causalPath: string;
  readonly anchors: readonly AttributionAnchor[];
}

interface AttributionIndependentEvidence {
  readonly revision: "head" | "base" | "mergeBase";
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly quote: string;
}

interface AttributionIndependentAttestation {
  readonly witnessDigest: string;
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly outcome: "confirmed" | "refuted";
  readonly evidence: readonly AttributionIndependentEvidence[];
}

/** Mirrors schemaVersion 2 `finding.evidence` + `finding.attribution`. */
interface AttributionWitness {
  readonly evidence: EvidenceCitation;
  readonly attribution: AttributionFields;
}

interface AttributionContext {
  readonly cwd: string;
  readonly repositoryId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly signal: AbortSignal;
}

interface AttributionBudgetOptions {
  /** Maximum read-only Git invocations; default 32; zero permits no lookup. */
  readonly maxGitCommands?: number;
  /** Maximum bytes accepted from any Git output; default 1 MiB; 32 cannot hold a 40-byte object id. */
  readonly maxOutputBytes?: number;
  /** Maximum elapsed milliseconds for the whole classification; default 2_000. */
  readonly maxElapsedMs?: number;
}

interface AttributionInventoryView {
  readonly readFile: (revision: "head" | "base" | "mergeBase", path: string) => Promise<string | null>;
}

interface ClassifyAttributionOptions {
  readonly budget?: AttributionBudgetOptions;
  readonly inventory?: AttributionInventoryView;
}

type CreateChangeInventory = (
  context: AttributionContext,
  options?: { readonly budget?: AttributionBudgetOptions },
) => Promise<AttributionInventoryView>;

interface AttributionDecision {
  readonly kind: "introduced_or_worsened" | "pre_existing" | "attribution_unproven";
  readonly reason: string;
}

type ClassifyAttribution = (
  context: AttributionContext,
  witness: AttributionWitness,
  options?: ClassifyAttributionOptions,
) => Promise<AttributionDecision>;

type ClassifyAttributionWithIndependentConfirmation = (
  context: AttributionContext,
  witness: AttributionWitness,
  attestation: AttributionIndependentAttestation,
  options?: ClassifyAttributionOptions,
) => Promise<AttributionDecision>;

interface ValidateAttributionsOptions {
  readonly budget?: AttributionBudgetOptions;
  readonly confirmations?: readonly (AttributionIndependentAttestation | undefined)[];
}

type ValidateAttributions = (
  context: AttributionContext,
  findings: readonly AttributionWitness[],
  options?: ValidateAttributionsOptions,
) => Promise<readonly AttributionDecision[]>;

interface TerminalAttributionFinding extends AttributionWitness {
  readonly hostConfirmation?: readonly AttributionIndependentEvidence[];
}

type ValidateTerminalAttributions = (
  context: AttributionContext,
  findings: readonly TerminalAttributionFinding[],
  options?: { readonly budget?: AttributionBudgetOptions },
) => Promise<readonly AttributionDecision[]>;

type Change =
  | { readonly kind: "write"; readonly path: string; readonly content: string }
  | { readonly kind: "delete"; readonly path: string }
  | { readonly kind: "rename"; readonly from: string; readonly to: string; readonly content?: string };

interface CommitStep {
  readonly message: string;
  readonly changes: readonly Change[];
}

interface Fixture {
  readonly root: string;
  readonly cwd: string;
  readonly repositoryId: string;
  readonly mergeBaseSha: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly readRange: (revision: string, path: string, startLine: number, endLine: number) => Promise<string>;
  readonly readFile: (revision: string, path: string) => Promise<string>;
  readonly readEvidence: (selection: readonly string[]) => Promise<string>;
}

const cleanupRoots: string[] = [];
afterEach(async () => {
  for (const root of cleanupRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

const gitEnv = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  LANG: "C",
};

async function gitOutput(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: gitEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await gitOutput(cwd, ...args)).trim();
}

async function applyChanges(cwd: string, changes: readonly Change[]): Promise<void> {
  for (const change of changes) {
    if (change.kind === "write") {
      const target = join(cwd, change.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, change.content);
    } else if (change.kind === "delete") {
      await rm(join(cwd, change.path), { force: true });
    } else {
      const target = join(cwd, change.to);
      await mkdir(dirname(target), { recursive: true });
      await git(cwd, "mv", "--", change.from, change.to);
      if (change.content !== undefined) await writeFile(target, change.content);
    }
  }
}

async function commitChanges(cwd: string, message: string, changes: readonly Change[]): Promise<string> {
  await applyChanges(cwd, changes);
  await git(cwd, "add", "--all");
  await git(cwd, "commit", "--quiet", "--allow-empty", "-m", message);
  return await git(cwd, "rev-parse", "HEAD");
}

async function createFixture(options: {
  readonly base: Readonly<Record<string, string>>;
  readonly baseCommits?: readonly CommitStep[];
  readonly headCommits: readonly CommitStep[];
}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "parang-attribution-"));
  cleanupRoots.push(root);
  const cwd = join(root, "repo");
  await mkdir(cwd);
  await git(cwd, "init", "--quiet", "--initial-branch=main");
  await git(cwd, "config", "user.name", "Attribution Test");
  await git(cwd, "config", "user.email", "attribution@example.invalid");
  await git(cwd, "config", "commit.gpgSign", "false");
  await git(cwd, "config", "core.autocrlf", "false");
  await applyChanges(
    cwd,
    Object.entries(options.base).map(([path, content]) => ({ kind: "write", path, content })),
  );
  await git(cwd, "add", "--all");
  await git(cwd, "commit", "--quiet", "-m", "merge base");
  const initialMergeBase = await git(cwd, "rev-parse", "HEAD");

  let baseSha = initialMergeBase;
  if (options.baseCommits?.length) {
    await git(cwd, "checkout", "--quiet", "-b", "admitted-base", initialMergeBase);
    for (const step of options.baseCommits) baseSha = await commitChanges(cwd, step.message, step.changes);
  }

  await git(cwd, "checkout", "--quiet", "-b", "pull-request", initialMergeBase);
  let headSha = initialMergeBase;
  for (const step of options.headCommits) headSha = await commitChanges(cwd, step.message, step.changes);

  const mergeBaseSha = await git(cwd, "merge-base", baseSha, headSha);
  if (mergeBaseSha !== initialMergeBase) throw new Error("fixture branches do not share the intended merge base");

  const readFile = async (revision: string, path: string): Promise<string> =>
    await gitOutput(cwd, "show", `${revision}:${path}`);
  const readRange = async (revision: string, path: string, startLine: number, endLine: number): Promise<string> => {
    const content = await readFile(revision, path);
    return content
      .split("\n")
      .slice(startLine - 1, endLine)
      .join("\n");
  };
  const readEvidence = async (selection: readonly string[]): Promise<string> => {
    const [revision, path, startLine, endLine] = selection;
    if (revision === undefined || path === undefined) throw new Error("missing evidence selector");
    const content = await gitOutput(cwd, "show", `${revision}:${path}`);
    if (startLine === undefined || endLine === undefined) return content;
    return content
      .split("\n")
      .slice(Number(startLine) - 1, Number(endLine))
      .join("\n");
  };

  return {
    root,
    cwd,
    repositoryId: "R_kgDOAttributionFixture",
    mergeBaseSha,
    baseSha,
    headSha,
    readRange,
    readFile,
    readEvidence,
  };
}

function contextFor(
  fixture: Fixture,
  overrides: { readonly headSha?: string; readonly signal?: AbortSignal } = {},
): AttributionContext {
  return {
    cwd: fixture.cwd,
    repositoryId: fixture.repositoryId,
    headSha: overrides.headSha ?? fixture.headSha,
    baseSha: fixture.baseSha,
    mergeBaseSha: fixture.mergeBaseSha,
    signal: overrides.signal ?? new AbortController().signal,
  };
}

function evidenceOf(
  revision: "head" | "base",
  path: string,
  startLine: number,
  endLine: number,
  quote: string,
): EvidenceCitation {
  return { revision, path, startLine, endLine, quote };
}

function headEvidence(path: string, line: number, quote: string): EvidenceCitation {
  return evidenceOf("head", path, line, line, quote);
}

function anchorOf(
  revision: "head" | "mergeBase",
  path: string,
  startLine: number,
  endLine: number,
  quote: string,
): AttributionAnchor {
  return { revision, path, startLine, endLine, quote };
}

function headAnchor(path: string, line: number, quote: string): AttributionAnchor {
  return anchorOf("head", path, line, line, quote);
}

function mergeBaseAnchor(path: string, line: number, quote: string): AttributionAnchor {
  return anchorOf("mergeBase", path, line, line, quote);
}

function statement(
  trigger: string,
  before: string,
  after: string,
  causalPath: string,
  anchors: readonly AttributionAnchor[],
): AttributionFields {
  return { trigger, before, after, causalPath, anchors };
}

function candidate(evidence: EvidenceCitation, attribution: AttributionFields): AttributionWitness {
  return { evidence, attribution };
}

function reviewAnalysis(
  fixture: Fixture,
  evidence: EvidenceCitation,
  findingAxes: readonly ReviewAxis[] = ["A2"],
): NativeReviewAnalysis {
  return parseNativeReviewAnalysis(
    JSON.stringify({
      schemaVersion: 2,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      verdict: "CHANGES_REQUESTED",
      summary: "Synthetic fixture finding.",
      findings: [
        {
          severity: "P2",
          title: "Fixture failure",
          explanation: "Synthetic failure used to exercise attribution classification.",
          action: "Suppress the finding when the pull request did not cause it.",
          blocking: true,
          axes: findingAxes,
          evidence,
          attribution: {
            trigger: "Synthetic fixture trigger.",
            before: "Synthetic fixture before state.",
            after: "Synthetic fixture after state.",
            causalPath: "Synthetic fixture causal path for the citation check.",
            anchors: [
              {
                revision: evidence.revision === "head" ? "head" : "mergeBase",
                path: evidence.path,
                startLine: evidence.startLine,
                endLine: evidence.endLine,
                quote: evidence.quote,
              },
            ],
          },
        },
      ],
      verification: ["Read the pinned fixture revisions."],
      limitations: ["Synthetic repository fixture."],
      axes: Object.fromEntries(
        REVIEW_AXES.map((axis) => [
          axis,
          {
            verdict: findingAxes.includes(axis) ? "CHANGES_REQUESTED" : "APPROVED",
            coverage: `${axis}: synthetic fixture coverage.`,
          },
        ]),
      ),
    }),
    fixture.headSha,
    fixture.baseSha,
  );
}

/** The existing host quote check, exercised against real pinned Git blobs. */
async function assertExistingCitationCheckAccepts(fixture: Fixture, evidence: EvidenceCitation): Promise<void> {
  const analysis = reviewAnalysis(fixture, evidence);
  const validated = await validateNativeReviewEvidence(analysis, fixture.readRange, fixture.readFile);
  expect(validated.findings).toHaveLength(1);
  expect(await rejectedEvidence(analysis, fixture.readEvidence)).toEqual([]);
}

/**
 * Resolves the planned module inside the test so the quote-check baseline runs
 * even while `src/review/attribution.ts` is absent.
 */
async function classify(
  context: AttributionContext,
  witness: AttributionWitness,
  options?: ClassifyAttributionOptions,
): Promise<AttributionDecision> {
  const module = (await import("../src/review/attribution.js")) as unknown as {
    readonly classifyAttribution?: ClassifyAttribution;
  };
  if (typeof module.classifyAttribution !== "function") throw new Error("classifyAttribution is not exported");
  return await module.classifyAttribution(context, witness, options);
}

async function loadValidateAttributions(): Promise<ValidateAttributions> {
  const module = (await import("../src/review/attribution.js")) as unknown as {
    readonly validateAttributions?: ValidateAttributions;
  };
  if (typeof module.validateAttributions !== "function") throw new Error("validateAttributions is not exported");
  return module.validateAttributions;
}

async function loadValidateTerminalAttributions(): Promise<ValidateTerminalAttributions> {
  const module = (await import("../src/review/attribution.js")) as unknown as {
    readonly validateTerminalAttributions?: ValidateTerminalAttributions;
  };
  if (typeof module.validateTerminalAttributions !== "function")
    throw new Error("validateTerminalAttributions is not exported");
  return module.validateTerminalAttributions;
}

async function witnessDigestOf(witness: AttributionWitness): Promise<string> {
  const module = (await import("../src/review/attribution.js")) as unknown as {
    readonly attributionWitnessDigest?: (witness: AttributionWitness) => string;
  };
  if (typeof module.attributionWitnessDigest !== "function")
    throw new Error("attributionWitnessDigest is not exported");
  return module.attributionWitnessDigest(witness);
}

function citationOf(anchor: AttributionAnchor): AttributionIndependentEvidence {
  return {
    revision: anchor.revision,
    path: anchor.path,
    startLine: anchor.startLine,
    endLine: anchor.endLine,
    quote: anchor.quote,
  };
}

function headCitation(path: string, line: number, quote: string): AttributionIndependentEvidence {
  return { revision: "head", path, startLine: line, endLine: line, quote };
}

/**
 * Host-internal independent semantic outcome for tests. The witness digest and
 * concrete pinned source citation are required; callers never pass a bare boolean.
 */
async function classifyWithIndependentConfirmation(
  context: AttributionContext,
  witness: AttributionWitness,
  outcome: "confirmed" | "refuted",
  citations: readonly AttributionIndependentEvidence[],
  options?: ClassifyAttributionOptions,
): Promise<AttributionDecision> {
  const module = (await import("../src/review/attribution.js")) as unknown as {
    readonly classifyAttributionWithIndependentConfirmation?: ClassifyAttributionWithIndependentConfirmation;
    readonly attributionWitnessDigest?: (witness: AttributionWitness) => string;
  };
  if (typeof module.classifyAttributionWithIndependentConfirmation !== "function")
    throw new Error("classifyAttributionWithIndependentConfirmation is not exported");
  if (typeof module.attributionWitnessDigest !== "function")
    throw new Error("attributionWitnessDigest is not exported");
  const attestation: AttributionIndependentAttestation = {
    witnessDigest: module.attributionWitnessDigest(witness),
    repositoryId: context.repositoryId,
    headSha: context.headSha,
    baseSha: context.baseSha,
    mergeBaseSha: context.mergeBaseSha,
    outcome,
    evidence: citations,
  };
  return await module.classifyAttributionWithIndependentConfirmation(context, witness, attestation, options);
}

function expectDecision(decision: AttributionDecision, kind: AttributionDecision["kind"]): void {
  expect(decision.kind).toBe(kind);
  expect(typeof decision.reason).toBe("string");
  expect(decision.reason.trim().length).toBeGreaterThan(0);
}

/**
 * Real Git fixture regression for comment attribution boundaries: whole-line
 * head evidence and anchor for a comment-only edit must require independent
 * confirmation instead of being mechanically attributed as introduced_or_worsened.
 */
async function assertCommentAttributionBoundary(options: {
  readonly path: string;
  readonly baseLines: readonly string[];
  readonly headLines: readonly string[];
  readonly line: number;
  readonly quote: string;
  readonly before: string;
  readonly after: string;
  readonly causalPath: string;
}): Promise<void> {
  const fixture = await createFixture({
    base: { [options.path]: `${options.baseLines.join("\n")}\n` },
    headCommits: [
      {
        message: "comment attribution boundary edit",
        changes: [
          {
            kind: "write",
            path: options.path,
            content: `${options.headLines.join("\n")}\n`,
          },
        ],
      },
    ],
  });
  const evidence = headEvidence(options.path, options.line, options.quote);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor(options.path, options.line, options.quote);
  const witness = candidate(
    evidence,
    statement("A caller passes an invalid value.", options.before, options.after, options.causalPath, [anchor]),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(decision.kind).toBe("attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
}

const PREEXISTING_DEFECT = "return value!.trim();";

test("existing quote validation accepts a pre-existing defect, but attribution classifies it pre_existing", async () => {
  const fixture = await createFixture({
    base: {
      "src/preexisting.ts":
        "export function parseLabel(value: string | null): string {\n" +
        "  // The caller guard is the only protection against null.\n" +
        "  return value!.trim();\n" +
        "}\n",
      "src/unrelated.ts": "export const revision = 1;\n",
    },
    headCommits: [
      {
        message: "unrelated change",
        changes: [{ kind: "write", path: "src/unrelated.ts", content: "export const revision = 2;\n" }],
      },
    ],
  });
  const evidence = headEvidence("src/preexisting.ts", 3, PREEXISTING_DEFECT);

  // Today's citation check alone passes the accurate quote for an untouched pre-existing defect.
  await assertExistingCitationCheckAccepts(fixture, evidence);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to parseLabel.",
        "The same unguarded dereference already exists at the merge base.",
        "The pull request changes only unrelated.ts; the failure site is untouched.",
        "No changed code reaches src/preexisting.ts.",
        [],
      ),
    ),
  );
  expectDecision(decision, "pre_existing");
});

test("suppresses a pre-existing defect in a touched file even when a changed line is offered as an anchor", async () => {
  const fixture = await createFixture({
    base: {
      "src/touched.ts":
        "export function load(value: string | null): string {\n" +
        "  // Caller must reject null before load.\n" +
        "  return value!.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "comment edit",
        changes: [
          {
            kind: "write",
            path: "src/touched.ts",
            content:
              "export function load(value: string | null): string {\n" +
              "  // Caller must reject null before load; formatting only.\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/touched.ts", 3, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/touched.ts", 2, "// Caller must reject null before load; formatting only.");
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The unguarded dereference is identical at the merge base line 3.",
      "Only the adjacent comment changed; the failure site is unchanged.",
      "The comment-only edit does not alter reachability or impact of line 3.",
      [anchor],
    ),
  );
  expectDecision(await classify(contextFor(fixture), witness), "attribution_unproven");
  const decision = await classifyWithIndependentConfirmation(contextFor(fixture), witness, "refuted", [
    citationOf(anchor),
  ]);
  expectDecision(decision, "pre_existing");
});

test("does not auto-block an existing failure line changed only by a trailing comment #404-red", async () => {
  const fixture = await createFixture({
    base: {
      "src/trailing.ts":
        "export function load(value: string | null): string {\n" +
        "  // Caller must reject null before load.\n" +
        "  return value!.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "append trailing comment",
        changes: [
          {
            kind: "write",
            path: "src/trailing.ts",
            content:
              "export function load(value: string | null): string {\n" +
              "  // Caller must reject null before load.\n" +
              "  return value!.trim(); // legacy null guard still pending\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/trailing.ts", 3, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/trailing.ts", 3, "return value!.trim(); // legacy null guard still pending");
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The unguarded dereference exists at the merge base line 3.",
      "The pull request only appends a trailing comment to the existing return line.",
      "The trailing comment does not alter the failing behavior of the return expression.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expect(
    decision.kind === "pre_existing" ||
      (decision.kind === "attribution_unproven" && decision.reason === "independent_confirmation_required"),
  ).toBe(true);
});

test("requires independent confirmation when the full head evidence and anchor add only a trailing comment", async () => {
  const fixture = await createFixture({
    base: {
      "src/trailing.ts":
        "export function load(value: string | null): string {\n" +
        "  // Caller must reject null before load.\n" +
        "  return value!.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "append trailing comment",
        changes: [
          {
            kind: "write",
            path: "src/trailing.ts",
            content:
              "export function load(value: string | null): string {\n" +
              "  // Caller must reject null before load.\n" +
              "  return value!.trim(); // legacy null guard still pending\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "return value!.trim(); // legacy null guard still pending";
  const evidence = headEvidence("src/trailing.ts", 3, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/trailing.ts", 3, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The unguarded dereference exists at the merge base line 3.",
      "The pull request only appends a trailing comment to the existing return line.",
      "The trailing comment does not alter the failing behavior of the return expression.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(
    decision.kind === "pre_existing" ||
      (decision.kind === "attribution_unproven" && decision.reason === "independent_confirmation_required"),
  ).toBe(true);
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("requires independent confirmation when the head quote removes a trailing comment from the mapped base line", async () => {
  const fixture = await createFixture({
    base: {
      "src/trailing.ts":
        "export function load(value: string | null): string {\n" +
        "  // Caller must reject null before load.\n" +
        "  return value!.trim(); // legacy null guard still pending\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "drop trailing comment",
        changes: [
          {
            kind: "write",
            path: "src/trailing.ts",
            content:
              "export function load(value: string | null): string {\n" +
              "  // Caller must reject null before load.\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/trailing.ts", 3, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/trailing.ts", 3, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The unguarded dereference exists at the merge base line 3 with a trailing comment.",
      "The pull request removes the trailing comment from the existing return line.",
      "Removing the comment does not alter the failing behavior of the return expression.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(
    decision.kind === "pre_existing" ||
      (decision.kind === "attribution_unproven" && decision.reason === "independent_confirmation_required"),
  ).toBe(true);
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("requires independent confirmation when the full head quote replaces only a trailing comment", async () => {
  const fixture = await createFixture({
    base: {
      "src/trailing.ts":
        "export function load(value: string | null): string {\n" +
        "  // Caller must reject null before load.\n" +
        "  return value!.trim(); // legacy null guard still pending\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "replace trailing comment",
        changes: [
          {
            kind: "write",
            path: "src/trailing.ts",
            content:
              "export function load(value: string | null): string {\n" +
              "  // Caller must reject null before load.\n" +
              "  return value!.trim(); // legacy null guard retained\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "return value!.trim(); // legacy null guard retained";
  const evidence = headEvidence("src/trailing.ts", 3, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/trailing.ts", 3, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The unguarded dereference exists at the merge base line 3 with a trailing comment.",
      "The pull request replaces only the trailing comment on the existing return line.",
      "Replacing the comment does not alter the failing behavior of the return expression.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(
    decision.kind === "pre_existing" ||
      (decision.kind === "attribution_unproven" && decision.reason === "independent_confirmation_required"),
  ).toBe(true);
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("requires independent confirmation when a regex literal line replaces only its trailing comment", async () => {
  const fixture = await createFixture({
    base: {
      "src/regex.ts":
        "export function matches(value: string): boolean {\n" +
        "  return /'/.test(value); // legacy quote guard pending\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "replace trailing comment on regex line",
        changes: [
          {
            kind: "write",
            path: "src/regex.ts",
            content:
              "export function matches(value: string): boolean {\n" +
              "  return /'/.test(value); // legacy quote guard retained\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "return /'/.test(value); // legacy quote guard retained";
  const evidence = headEvidence("src/regex.ts", 2, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/regex.ts", 2, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes an unquoted value to matches.",
      "The regex literal test already exists at merge base line 2 with an older trailing comment.",
      "The pull request replaces only the trailing comment on the existing regex line.",
      "Replacing the comment does not alter the regex literal or the failing behavior.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(decision.kind).toBe("attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("requires independent confirmation when a template interpolation replaces only its block comment", async () => {
  const fixture = await createFixture({
    base: {
      "src/template.ts":
        "export function render(value: string): string {\n" +
        "  const message = `${value /* legacy null guard pending */}`;\n" +
        "  return message;\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "replace interpolation block comment",
        changes: [
          {
            kind: "write",
            path: "src/template.ts",
            content:
              "export function render(value: string): string {\n" +
              "  const message = `${value /* legacy null guard retained */}`;\n" +
              "  return message;\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "const message = `${value /* legacy null guard retained */}`;";
  const evidence = headEvidence("src/template.ts", 2, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/template.ts", 2, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to render.",
      "The template interpolation already exists at merge base line 2 with an older block comment.",
      "The pull request replaces only the block comment inside the template interpolation.",
      "Replacing the comment does not alter the template expression or the failing behavior.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(decision.kind).toBe("attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("requires independent confirmation when a full-line quote inside a multi-line block comment changes only comment text", async () => {
  const fixture = await createFixture({
    base: {
      "src/comment.ts":
        "export function read(value: string | null): string {\n" +
        "  /*\n" +
        "   * legacy null guard pending\n" +
        "   */\n" +
        "  return value!.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "update block comment line",
        changes: [
          {
            kind: "write",
            path: "src/comment.ts",
            content:
              "export function read(value: string | null): string {\n" +
              "  /*\n" +
              "   * legacy null guard retained\n" +
              "   */\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "   * legacy null guard retained";
  const evidence = headEvidence("src/comment.ts", 3, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/comment.ts", 3, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to read.",
      "The inner block comment line changed from pending to retained at merge base line 3.",
      "The pull request edits only a line inside the existing multi-line block comment.",
      "Changing comment text does not alter the failing return expression.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(decision.kind).toBe("attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("requires independent confirmation when a postfix non-null division replaces only its trailing comment", async () => {
  const fixture = await createFixture({
    base: {
      "src/divide.ts":
        "export function half(value: number | null): number {\n" +
        "  return value! / 2; // legacy null guard pending\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "replace trailing comment after non-null division",
        changes: [
          {
            kind: "write",
            path: "src/divide.ts",
            content:
              "export function half(value: number | null): number {\n" +
              "  return value! / 2; // legacy null guard retained\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "return value! / 2; // legacy null guard retained";
  const evidence = headEvidence("src/divide.ts", 2, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/divide.ts", 2, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to half.",
      "The non-null division exists at merge base line 2 with an older trailing comment.",
      "The pull request replaces only the trailing comment on the existing return line.",
      "Replacing the comment does not alter the non-null division or the failing behavior.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(decision.kind).toBe("attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("comment attribution boundary: standalone line comment insertion requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-line.ts",
    baseLines: ["export function load(value: string | null): string {", "  return value!.trim();", "}"],
    headLines: ["export function load(value: string | null): string {", "  // note", "  return value!.trim();", "}"],
    line: 2,
    quote: "  // note",
    before: "The merge base has no standalone line comment above the failing return.",
    after: "The pull request inserts only a standalone // note line.",
    causalPath: "The inserted comment does not change the failing return expression.",
  });
});

test("comment attribution boundary: inserted block comment line requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-block.ts",
    baseLines: [
      "export function read(value: string | null): string {",
      "  /*",
      "   * legacy null guard pending",
      "   */",
      "  return value!.trim();",
      "}",
    ],
    headLines: [
      "export function read(value: string | null): string {",
      "  /*",
      "   * legacy null guard pending",
      "   * added note",
      "   */",
      "  return value!.trim();",
      "}",
    ],
    line: 4,
    quote: "   * added note",
    before: "The merge base already has a multi-line block comment without the added line.",
    after: "The pull request inserts only a new comment line inside the existing block comment.",
    causalPath: "The inserted comment line does not alter the failing return expression.",
  });
});

test("comment attribution boundary: keyword default property trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-default.ts",
    baseLines: ["export function half(cfg: Record<string, number>): number {", "  return cfg.default / 2; // old", "}"],
    headLines: ["export function half(cfg: Record<string, number>): number {", "  return cfg.default / 2; // new", "}"],
    line: 2,
    quote: "  return cfg.default / 2; // new",
    before: "The division exists at merge base line 2 with an older trailing comment.",
    after: "The pull request replaces only the trailing comment after the cfg.default division.",
    causalPath: "Replacing the trailing comment does not alter the division or the failing behavior.",
  });
});

test("comment attribution boundary: keyword return property trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-return.ts",
    baseLines: ["export function half(cfg: Record<string, number>): number {", "  return cfg.return / 2; // old", "}"],
    headLines: ["export function half(cfg: Record<string, number>): number {", "  return cfg.return / 2; // new", "}"],
    line: 2,
    quote: "  return cfg.return / 2; // new",
    before: "The division exists at merge base line 2 with an older trailing comment.",
    after: "The pull request replaces only the trailing comment after the cfg.return division.",
    causalPath: "Replacing the trailing comment does not alter the division or the failing behavior.",
  });
});

test("comment context audit: awaited spread regex trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-await-regex.ts",
    baseLines: [
      "export async function collect(s: string): Promise<string[]> {",
      "  return [...await /\\d+/.exec(s) || []]; // old",
      "}",
    ],
    headLines: [
      "export async function collect(s: string): Promise<string[]> {",
      "  return [...await /\\d+/.exec(s) || []]; // new",
      "}",
    ],
    line: 2,
    quote: "  return [...await /\\d+/.exec(s) || []]; // new",
    before: "The awaited regex spread exists at merge base line 2 with an older trailing comment.",
    after: "The pull request replaces only the trailing comment on the existing awaited regex spread.",
    causalPath: "Replacing the trailing comment does not alter the awaited regex spread or the failing behavior.",
  });
});

test("comment context audit: keyword control property division trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-control-property.ts",
    baseLines: ["export function half(obj: { if: () => number }): number {", "  return obj.if() / 2; // old", "}"],
    headLines: ["export function half(obj: { if: () => number }): number {", "  return obj.if() / 2; // new", "}"],
    line: 2,
    quote: "  return obj.if() / 2; // new",
    before: "The division over obj.if() exists at merge base line 2 with an older trailing comment.",
    after: "The pull request replaces only the trailing comment after the obj.if() division.",
    causalPath: "Replacing the trailing comment does not alter the obj.if() division or the failing behavior.",
  });
});

test("comment context audit: decimal ASI comment trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-decimal-asi.js",
    baseLines: ["const x = 1.", "if (x) /'/.test(s) && fail(); // don't panic"],
    headLines: ["const x = 1.", "if (x) /'/.test(s) && fail(); // don't crash"],
    line: 2,
    quote: "if (x) /'/.test(s) && fail(); // don't crash",
    before: "The merge base has the same second line after the decimal ASI boundary with an older trailing comment.",
    after: "The pull request replaces only panic with crash in the trailing comment.",
    causalPath: "Replacing the trailing comment does not alter the preceding code or the failing behavior.",
  });
});

test("comment context audit: decimal trailing point member property trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-decimal-member.js",
    baseLines: ["const half = 1..if() / 2; // old"],
    headLines: ["const half = 1..if() / 2; // new"],
    line: 1,
    quote: "const half = 1..if() / 2; // new",
    before: "The division over 1..if() exists at merge base line 1 with an older trailing comment.",
    after: "The pull request replaces only the trailing comment after the numeric member division.",
    causalPath: "Replacing the trailing comment does not alter the numeric member division or the failing behavior.",
  });
});

test("comment context audit: member properties across newlines and comments trailing comment requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-member-gap.js",
    baseLines: [
      "const half = obj. // keep",
      "  /* gap */if() / 2 + other?. // keep optional",
      "  /* gap */if() / 2; // old",
    ],
    headLines: [
      "const half = obj. // keep",
      "  /* gap */if() / 2 + other?. // keep optional",
      "  /* gap */if() / 2; // new",
    ],
    line: 3,
    quote: "  /* gap */if() / 2; // new",
    before: "The member-property divisions exist at merge base line 3 with an older trailing comment.",
    after: "The pull request replaces only the trailing comment after the member-property divisions.",
    causalPath: "Replacing the trailing comment does not alter the member-property divisions or the failing behavior.",
  });
});

test("retains an introduced change after a decimal ASI boundary", async () => {
  const fixture = await createFixture({
    base: {
      "src/decimal-asi.js":
        "const x = 1.\n" + "if (x) /'/.test(s) ? legacyPath(s) : modernPath(s); // legacy decimal branch\n",
    },
    headCommits: [
      {
        message: "switch branch after decimal ASI boundary",
        changes: [
          {
            kind: "write",
            path: "src/decimal-asi.js",
            content:
              "const x = 1.\n" + "if (x) /'/.test(s) ? modernPath(s) : legacyPath(s); // modern decimal branch\n",
          },
        ],
      },
    ],
  });
  const headLine = "if (x) /'/.test(s) ? modernPath(s) : legacyPath(s); // modern decimal branch";
  const evidence = headEvidence("src/decimal-asi.js", 2, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/decimal-asi.js", 2, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller supplies a string matching the quote regex.",
      "The merge base selected legacyPath after the decimal ASI boundary.",
      "The pull request changes the selected branch from legacyPath to modernPath on line 2.",
      "The changed branch at the failure site alters behavior for matching input.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "introduced_or_worsened");
});

test("comment context audit: inserted comment and trailing comment edit hunk second code line requires independent confirmation", async () => {
  await assertCommentAttributionBoundary({
    path: "src/comment-insert-edit.ts",
    baseLines: ["export function read(x: { foo: string }): string {", "  return x.foo; // old", "}"],
    headLines: ["export function read(x: { foo: string }): string {", "  // note", "  return x.foo; // new", "}"],
    line: 3,
    quote: "  return x.foo; // new",
    before: "The x.foo return exists at merge base line 2 with an older trailing comment.",
    after: "The pull request adds a // note line and replaces the trailing comment on the second code line.",
    causalPath: "The inserted comment and trailing comment edit do not alter the x.foo return or the failing behavior.",
  });
});

test("retains an introduced change after a regex character class containing double slashes", async () => {
  const fixture = await createFixture({
    base: {
      "src/slashes.ts":
        "export function classify(value: string): string {\n" +
        "  return /[//]/.test(value) ? legacyPath(value) : value; // legacy slash branch\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "switch branch after regex character class",
        changes: [
          {
            kind: "write",
            path: "src/slashes.ts",
            content:
              "export function classify(value: string): string {\n" +
              "  return /[//]/.test(value) ? modernPath(value) : value; // modern slash branch\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "return /[//]/.test(value) ? modernPath(value) : value; // modern slash branch";
  const evidence = headEvidence("src/slashes.ts", 2, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/slashes.ts", 2, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller supplies a slash-heavy path.",
      "The merge base selected legacyPath for matching input.",
      "The pull request changes the selected branch from legacyPath to modernPath.",
      "The changed branch at the failure site alters behavior for matching input.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "introduced_or_worsened");
});

test("requires independent confirmation when a regex character class line replaces only its trailing comment", async () => {
  const fixture = await createFixture({
    base: {
      "src/slashes.ts":
        "export function matches(value: string): boolean {\n" +
        "  return /[//]/.test(value); // legacy slash guard pending\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "replace trailing comment on regex character class line",
        changes: [
          {
            kind: "write",
            path: "src/slashes.ts",
            content:
              "export function matches(value: string): boolean {\n" +
              "  return /[//]/.test(value); // legacy slash guard retained\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const headLine = "return /[//]/.test(value); // legacy slash guard retained";
  const evidence = headEvidence("src/slashes.ts", 2, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/slashes.ts", 2, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller supplies a slash-heavy value.",
      "The regex character class test already exists at merge base line 2 with an older trailing comment.",
      "The pull request replaces only the trailing comment on the existing regex line.",
      "Replacing the comment does not alter the regex character class or the failing behavior.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expect(decision.kind).toBe("attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const refuted = await classifyWithIndependentConfirmation(context, witness, "refuted", [citationOf(anchor)]);
  expectDecision(refuted, "pre_existing");
});

test("retains an introduced change on an export default regex character class line containing double slashes", async () => {
  const fixture = await createFixture({
    base: {
      "src/default.ts": "export default /[//]/.test(value) ? legacyPath(value) : value; // legacy slash branch\n",
    },
    headCommits: [
      {
        message: "switch branch after export default regex character class",
        changes: [
          {
            kind: "write",
            path: "src/default.ts",
            content: "export default /[//]/.test(value) ? modernPath(value) : value; // modern slash branch\n",
          },
        ],
      },
    ],
  });
  const headLine = "export default /[//]/.test(value) ? modernPath(value) : value; // modern slash branch";
  const evidence = headEvidence("src/default.ts", 1, headLine);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/default.ts", 1, headLine);
  const witness = candidate(
    evidence,
    statement(
      "A caller supplies a slash-heavy value.",
      "The merge base selected legacyPath for matching input.",
      "The pull request changes the selected branch from legacyPath to modernPath.",
      "The changed branch at the failure site alters behavior for matching input.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "introduced_or_worsened");
});

async function movedFunctionFixture(addCaller: boolean) {
  const path = "src/moved.js";
  const body = ["function f(x) {", "  return x.id;", "}"];
  const unchanged = Array.from({ length: 12 }, (_, i) => `export const value${i} = ${i};`);
  const added = addCaller ? [...body, "f(null);"] : body;
  const fixture = await createFixture({
    base: { [path]: [...body, ...unchanged, ""].join("\n") },
    headCommits: [
      {
        message: addCaller ? "move f and invoke it with null" : "move f only",
        changes: [{ kind: "write", path, content: [...unchanged, ...added, ""].join("\n") }],
      },
    ],
  });
  expect(fixture.mergeBaseSha).toBe(fixture.baseSha);
  const diff = await git(fixture.cwd, "diff", "-U0", fixture.mergeBaseSha, fixture.headSha, "--", path);
  expect(diff.match(/^@@ [^@]+ @@/gm)).toEqual(["@@ -1,3 +0,0 @@", `@@ -15,0 +13,${added.length} @@`]);
  expect(diff.endsWith(added.map((line) => `+${line}`).join("\n"))).toBe(true);
  const evidence = headEvidence(path, 14, "  return x.id;");
  expect(await fixture.readRange(fixture.baseSha, path, 2, 2)).toBe(evidence.quote);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = addCaller ? headAnchor(path, 16, "f(null);") : headAnchor(path, 14, evidence.quote);
  expect(await fixture.readRange(fixture.headSha, path, anchor.startLine, anchor.endLine)).toBe(anchor.quote);
  return { context: contextFor(fixture), evidence, anchor };
}

test("#272 same-hunk: moving the function alone leaves the dereference pre-existing", async () => {
  const { context, evidence, anchor } = await movedFunctionFixture(false);
  const witness = candidate(
    evidence,
    statement("f receives null", "f dereferenced x.", "f still dereferences x.", "Only f's position changed.", [
      anchor,
    ]),
  );
  expectDecision(await classify(context, witness), "pre_existing");
});

test("#272 same-hunk: a new caller outside the moved failure citation requires independent confirmation", async () => {
  const { context, evidence, anchor } = await movedFunctionFixture(true);
  const witness = candidate(
    evidence,
    statement(
      "The module loads.",
      "Nothing called f.",
      "Module initialization calls f(null).",
      "The new call passes null to the moved dereference of x.id.",
      [anchor],
    ),
  );
  const decision = await classify(context, witness);
  expectDecision(decision, "attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const confirmed = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(confirmed, "introduced_or_worsened");
});

test.each([
  4, 2,
])("#272 order-move: moving f and its call requires independent confirmation (anchor %i)", async (line) => {
  const path = "src/order.js";
  const declarations = ["const x = { id: 1 };", ...Array.from({ length: 11 }, (_, i) => `const value${i} = ${i};`)];
  const block = ["function f() {", "  return x.id;", "}", "f();"];
  const fixture = await createFixture({
    base: { [path]: [...declarations, ...block, ""].join("\n") },
    headCommits: [
      {
        message: "move f and its call ahead of x initialization",
        changes: [{ kind: "write", path, content: [...block, ...declarations, ""].join("\n") }],
      },
    ],
  });
  expect(fixture.mergeBaseSha).toBe(fixture.baseSha);
  const diff = await git(fixture.cwd, "diff", "-U0", fixture.mergeBaseSha, fixture.headSha, "--", path);
  expect(diff.match(/^@@ [^@]+ @@/gm)).toEqual(["@@ -0,0 +1,4 @@", "@@ -13,4 +16,0 @@"]);
  expect(await fixture.readRange(fixture.baseSha, path, 13, 16)).toBe(block.join("\n"));
  expect(await fixture.readRange(fixture.headSha, path, 1, 4)).toBe(block.join("\n"));
  const evidence = headEvidence(path, 2, "  return x.id;");
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor(path, line, line === 4 ? "f();" : "  return x.id;");
  const witness = candidate(
    evidence,
    statement(
      "The module loads.",
      "x was initialized before f() read x.id.",
      "The unchanged call now runs before the declaration of x.",
      "Calling f() while x is uninitialized throws a ReferenceError at return x.id.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expectDecision(decision, "attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const confirmed = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(confirmed, "introduced_or_worsened");
});

test.each([
  1, 2,
])("#272 ordering site: citation starting at line %i requires independent confirmation", async (start) => {
  const path = "src/order.js";
  const initialization = "const x = { id: 1 };";
  const declarations = [initialization, ...Array.from({ length: 11 }, (_, i) => `const value${i} = ${i};`)];
  const block = ["// read x", "export const y = x.id;"];
  const fixture = await createFixture({
    base: { [path]: [...declarations, ...block, ""].join("\n") },
    headCommits: [
      {
        message: "move the top-level read ahead of x initialization",
        changes: [{ kind: "write", path, content: [...block, ...declarations, ""].join("\n") }],
      },
    ],
  });
  expect(fixture.mergeBaseSha).toBe(fixture.baseSha);
  const diff = await git(fixture.cwd, "diff", "-U0", fixture.mergeBaseSha, fixture.headSha, "--", path);
  expect(diff.match(/^@@ [^@]+ @@/gm)).toEqual(["@@ -0,0 +1,2 @@", "@@ -13,2 +14,0 @@"]);
  const quote = block.slice(start - 1).join("\n");
  expect(await fixture.readRange(fixture.baseSha, path, 1, 1)).toBe(initialization);
  expect(await fixture.readRange(fixture.baseSha, path, 12 + start, 14)).toBe(quote);
  expect(await fixture.readRange(fixture.headSha, path, start, 2)).toBe(quote);
  expect(await fixture.readRange(fixture.headSha, path, 3, 3)).toBe(initialization);
  const evidence = evidenceOf("head", path, start, 2, quote);
  const anchor = anchorOf("head", path, start, 2, quote);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const witness = candidate(
    evidence,
    statement(
      "The module loads.",
      "x was initialized before the export read x.id.",
      "The same export now runs before the declaration of x.",
      "Reading x while it is uninitialized throws a ReferenceError during module evaluation.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expectDecision(decision, "attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const confirmed = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(confirmed, "introduced_or_worsened");
});

test("suppresses a pre-existing defect whose line was moved within a touched file", async () => {
  const fixture = await createFixture({
    base: {
      "src/moved.ts":
        "export const first = 1;\n" +
        "export const second = 2;\n" +
        "export const third = 3;\n" +
        "\n" +
        "export function read(value: string | null): string {\n" +
        "  return value!.trim();\n" +
        "}\n" +
        "\n" +
        "export const fourth = 4;\n" +
        "export const fifth = 5;\n" +
        "export const sixth = 6;\n" +
        "export const seventh = 7;\n",
    },
    headCommits: [
      {
        message: "move read below constants",
        changes: [
          {
            kind: "write",
            path: "src/moved.ts",
            content:
              "export const first = 1;\n" +
              "export const second = 2;\n" +
              "export const third = 3;\n" +
              "\n" +
              "export const fourth = 4;\n" +
              "export const fifth = 5;\n" +
              "export const sixth = 6;\n" +
              "export const seventh = 7;\n" +
              "\n" +
              "export function read(value: string | null): string {\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/moved.ts", 11, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to read.",
        "The same unguarded dereference exists at merge base line 6.",
        "The function block is moved below the constants with identical code.",
        "The relocation does not change the failing behavior.",
        [headAnchor("src/moved.ts", 11, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "pre_existing");
});

test("does not suppress a newly unguarded line moved from another function as pre_existing #404-red", async () => {
  const fixture = await createFixture({
    base: {
      "src/functions.ts":
        "export const first = 1;\n" +
        "export function safeLoad(value: string | null): string {\n" +
        '  if (value === null) return "";\n' +
        "  return value!.trim();\n" +
        "}\n" +
        "export const fourth = 4;\n" +
        "export function riskyLoad(value: string | null): string {\n" +
        "  // Caller must reject null before riskyLoad.\n" +
        "  return value.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "move unguarded dereference into riskyLoad",
        changes: [
          {
            kind: "write",
            path: "src/functions.ts",
            content:
              "export const first = 1;\n" +
              "export const fourth = 4;\n" +
              "export function riskyLoad(value: string | null): string {\n" +
              "  // Caller may now pass null.\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/functions.ts", 5, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/functions.ts", 5, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to riskyLoad.",
      "safeLoad guarded the dereference at the merge base; riskyLoad returned a guarded string.",
      "The pull request removes safeLoad and places its unguarded return line in riskyLoad without the guard.",
      "riskyLoad now dereferences nullable input because the identical text was relocated from safeLoad.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expect(decision.kind).not.toBe("pre_existing");
  if (decision.kind === "attribution_unproven") {
    expect(decision.reason).toBe("independent_confirmation_required");
  } else {
    expect(decision.kind).toBe("introduced_or_worsened");
  }
});

test("suppresses a pre-existing defect in a file renamed by the pull request", async () => {
  const fixture = await createFixture({
    base: {
      "src/legacy/handler.ts":
        "export function handle(value: string | null): string {\n" +
        "  // Caller must validate input before calling.\n" +
        "  return value!.trim();\n" +
        "}\n" +
        'export const name = "legacy";\n',
    },
    headCommits: [
      {
        message: "rename handler",
        changes: [
          {
            kind: "rename",
            from: "src/legacy/handler.ts",
            to: "src/current/handler.ts",
            content:
              "export function handle(value: string | null): string {\n" +
              "  // Caller must validate input before calling.\n" +
              "  return value!.trim();\n" +
              "}\n" +
              'export const name = "current";\n',
          },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toMatch(/^R\d*\tsrc\/legacy\/handler\.ts\tsrc\/current\/handler\.ts$/m);
  const evidence = headEvidence("src/current/handler.ts", 3, PREEXISTING_DEFECT);
  const anchor = headAnchor("src/current/handler.ts", 5, 'export const name = "current";');
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to handle.",
      "The same unguarded dereference exists in src/legacy/handler.ts at the merge base.",
      "The file is renamed and its exported name changed; the failure code is unchanged.",
      "Rename mapping verifies that the failure site predates the pull request.",
      [anchor],
    ),
  );
  expectDecision(await classify(contextFor(fixture), witness), "attribution_unproven");
  const decision = await classifyWithIndependentConfirmation(contextFor(fixture), witness, "refuted", [
    citationOf(anchor),
  ]);
  expectDecision(decision, "pre_existing");
});

test("suppresses a change already present on the admitted target base", async () => {
  const fixture = await createFixture({
    base: {
      "src/limits.ts":
        "export function load(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    baseCommits: [
      {
        message: "advance target base with same defect",
        changes: [
          {
            kind: "write",
            path: "src/limits.ts",
            content: "export function load(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
    headCommits: [
      {
        message: "pull request also carries the same body plus marker",
        changes: [
          {
            kind: "write",
            path: "src/limits.ts",
            content: "export function load(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
          { kind: "write", path: "src/feature.ts", content: "export const marker = 1;\n" },
        ],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/limits.ts", 2, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to load.",
        "The merge base handles null, but the admitted target base already has the defect.",
        "The pull request adds src/feature.ts while src/limits.ts matches the admitted base.",
        "The three-dot diff shows the hunk, but the admitted target base already contains it.",
        [headAnchor("src/limits.ts", 2, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "pre_existing");
});

test("base advancement does not hide a defect genuinely introduced by the pull request", async () => {
  const fixture = await createFixture({
    base: {
      "src/subject.ts":
        "export function read(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
      "src/unrelated.ts": "export const version = 1;\n",
    },
    baseCommits: [
      {
        message: "advance target base elsewhere",
        changes: [{ kind: "write", path: "src/unrelated.ts", content: "export const version = 2;\n" }],
      },
    ],
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/subject.ts",
            content: "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/subject.ts", 2, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to read.",
        "The merge base and the admitted base both return an empty string for null.",
        "The pull request replaces the null-safe return with an unguarded dereference.",
        "The admitted target base lacks the cited failure, so the pull request introduces it.",
        [headAnchor("src/subject.ts", 2, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "introduced_or_worsened");
});

test("retains a newly introduced defect with a matching changed anchor", async () => {
  const fixture = await createFixture({
    base: {
      "src/new.ts":
        "export function read(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/new.ts",
            content: "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/new.ts", 2, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to read.",
        "The merge base returned an empty string for null.",
        "The new return line dereferences value without a guard.",
        "The changed return line reaches the cited failure on null input.",
        [headAnchor("src/new.ts", 2, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "introduced_or_worsened");
});

test("retains an unchanged failure site made newly reachable by a changed caller", async () => {
  const fixture = await createFixture({
    base: {
      "src/lib.ts": "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
      "src/caller.ts":
        'import { read } from "./lib.js";\n' +
        "export function run(input: string): string {\n" +
        "  const normalized = input.trim();\n" +
        "  return read(normalized);\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "widen caller input",
        changes: [
          {
            kind: "write",
            path: "src/caller.ts",
            content:
              'import { read } from "./lib.js";\n' +
              "export function run(input: string | null): string {\n" +
              "  return read(input);\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/lib.ts", 2, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/caller.ts", 3, "return read(input);");
  const witness = candidate(
    evidence,
    statement(
      "run is called with null, which was previously rejected by its type.",
      "run trimmed its input before calling read, so the unguarded dereference was unreachable with null.",
      "run now accepts null and forwards it directly to read.",
      "The changed caller makes the unchanged failure site at src/lib.ts line 2 reachable.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const mechanical = await classify(context, witness);
  expectDecision(mechanical, "attribution_unproven");
  expect(mechanical.reason).toBe("independent_confirmation_required");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("retains an unchanged failure site after a guard is removed", async () => {
  const fixture = await createFixture({
    base: {
      "src/guard.ts":
        "export function itemAt(values: string[] | null, index: number): string {\n" +
        '  if (!values || index < 0 || index >= values.length) return "";\n' +
        "  return values[index]!.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "remove guard",
        changes: [
          {
            kind: "write",
            path: "src/guard.ts",
            content:
              "export function itemAt(values: string[] | null, index: number): string {\n" +
              "  return values[index]!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/guard.ts", 2, "return values[index]!.trim();");
  const anchor = mergeBaseAnchor("src/guard.ts", 2, 'if (!values || index < 0 || index >= values.length) return "";');
  const witness = candidate(
    evidence,
    statement(
      "itemAt is called with a missing or out-of-range entry.",
      "The merge-base guard returned an empty string before the dereference.",
      "The guard line is deleted, leaving the dereference directly reachable.",
      "Removing the guard makes the unchanged failure site reachable for invalid input.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const mechanical = await classify(context, witness);
  expectDecision(mechanical, "attribution_unproven");
  expect(mechanical.reason).toBe("independent_confirmation_required");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("retains a supported incremental worsening of an existing failing path", async () => {
  const fixture = await createFixture({
    base: {
      "src/limits.ts":
        "const MAX_ITEMS = 10;\n" +
        "export function flush(items: string[], write: (item: string) => void): void {\n" +
        "  for (const item of items.slice(0, MAX_ITEMS)) write(item);\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "raise bound",
        changes: [
          {
            kind: "write",
            path: "src/limits.ts",
            content:
              "const MAX_ITEMS = 10_000;\n" +
              "export function flush(items: string[], write: (item: string) => void): void {\n" +
              "  for (const item of items.slice(0, MAX_ITEMS)) write(item);\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/limits.ts", 3, "for (const item of items.slice(0, MAX_ITEMS)) write(item);");
  const anchor = headAnchor("src/limits.ts", 1, "const MAX_ITEMS = 10_000;");
  const witness = candidate(
    evidence,
    statement(
      "flush receives a list larger than the old bound.",
      "The merge base writes at most 10 items per call before the existing failure path terminates.",
      "The change raises MAX_ITEMS to 10,000, expanding the failing work per call a thousandfold.",
      "MAX_ITEMS directly controls the loop bound at the cited failure site.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const mechanical = await classify(context, witness);
  expectDecision(mechanical, "attribution_unproven");
  expect(mechanical.reason).toBe("independent_confirmation_required");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("rejects a raw quote without a causal witness and false or relocated anchors as unproven", async () => {
  const fixture = await createFixture({
    base: {
      "src/witness.ts":
        "export const guard = true;\n" +
        "export function handle(value: string | null): string {\n" +
        '  if (value === null) return "";\n' +
        "  return value.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "drop guard",
        changes: [
          {
            kind: "write",
            path: "src/witness.ts",
            content:
              "export const guard = true;\n" +
              "export function handle(value: string | null): string {\n" +
              '  if (value === null) return "";\n' +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/witness.ts", 4, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const context = contextFor(fixture);
  const valid = [headAnchor("src/witness.ts", 4, PREEXISTING_DEFECT)];

  expectDecision(
    await classify(
      context,
      candidate(
        evidence,
        statement(
          "A caller passes null to handle.",
          "The merge base used value.trim() after a null guard.",
          "The new line dereferences value with a non-null assertion.",
          "The changed line at head 4 produces the failure.",
          valid,
        ),
      ),
    ),
    "introduced_or_worsened",
  );

  // The accurate quote still passes the existing check, but without a changed-range anchor it is unproven.
  expectDecision(
    await classify(
      context,
      candidate(
        evidence,
        statement(
          "A caller passes null to handle.",
          "The merge base used value.trim().",
          "The head line dereferences null.",
          "No concrete changed anchor is offered.",
          [],
        ),
      ),
    ),
    "attribution_unproven",
  );

  // Anchor quote absent from the pinned head blob.
  const falseAnchors = [headAnchor("src/witness.ts", 4, "return oldValue.trim();")];
  expectDecision(
    await classify(
      context,
      candidate(
        evidence,
        statement("A caller passes null.", "Old behavior.", "New behavior.", "False witness.", falseAnchors),
      ),
    ),
    "attribution_unproven",
  );

  // Anchor quote exists in the head blob, but only on an unchanged line outside the changed range.
  const unchangedAnchors = [headAnchor("src/witness.ts", 1, "export const guard = true;")];
  expectDecision(
    await classify(
      context,
      candidate(
        evidence,
        statement("A caller passes null.", "Old behavior.", "New behavior.", "Relocated witness.", unchangedAnchors),
      ),
    ),
    "attribution_unproven",
  );

  // Anchor quote exists in the head blob, but not at the anchored line range.
  const wrongRangeAnchors = [headAnchor("src/witness.ts", 1, PREEXISTING_DEFECT)];
  expectDecision(
    await classify(
      context,
      candidate(
        evidence,
        statement("A caller passes null.", "Old behavior.", "New behavior.", "Wrong range.", wrongRangeAnchors),
      ),
    ),
    "attribution_unproven",
  );
});

test("classifies unverifiable rename mapping as unproven", async () => {
  const legacy =
    "// Legacy entrypoint for the internal queue.\n" +
    "export function drain(value: string | null): string {\n" +
    "  return value!.trim();\n" +
    "}\n" +
    "export const legacyVersion = 1;\n";
  const modern =
    'import { open } from "./open.js";\n' +
    'import { close } from "./close.js";\n' +
    'import { audit } from "./audit.js";\n' +
    'import { retry } from "./retry.js";\n' +
    "\n" +
    "export interface DrainOptions {\n" +
    "  readonly concurrency: number;\n" +
    "  readonly timeoutMs: number;\n" +
    "}\n" +
    "\n" +
    "export const defaults: DrainOptions = {\n" +
    "  concurrency: 4,\n" +
    "  timeoutMs: 2_000,\n" +
    "};\n" +
    "\n" +
    "export function collect(value: string | null): string {\n" +
    "  return value!.trim();\n" +
    "}\n" +
    "\n" +
    "export function schedule(items: readonly string[], options: DrainOptions = defaults): readonly string[] {\n" +
    "  return items.map((item) => collect(item)).slice(0, options.concurrency);\n" +
    "}\n" +
    "\n" +
    "export const drainVersion = 2;\n";
  const fixture = await createFixture({
    base: { "src/legacy/handler.ts": legacy },
    headCommits: [
      {
        message: "replace legacy handler with rewritten queue module",
        changes: [
          { kind: "delete", path: "src/legacy/handler.ts" },
          { kind: "write", path: "src/queue/drain.ts", content: modern },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toContain("D\tsrc/legacy/handler.ts");
  expect(nameStatus).toContain("A\tsrc/queue/drain.ts");

  const evidence = headEvidence("src/queue/drain.ts", 17, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to the queue drain helper.",
        "Legacy src/legacy/handler.ts at the merge base had the same unguarded dereference.",
        "The legacy file is deleted and src/queue/drain.ts is added with the same defect line.",
        "Whether the defect moved with a rename or was newly written depends on rename mapping.",
        [headAnchor("src/queue/drain.ts", 17, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "attribution_unproven");
});

test("classifies stale or missing pinned objects as unproven", async () => {
  const fixture = await createFixture({
    base: {
      "src/witness.ts":
        "export function handle(value: string | null): string {\n" +
        '  if (value === null) return "";\n' +
        "  return value.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/witness.ts",
            content:
              "export function handle(value: string | null): string {\n" +
              '  if (value === null) return "";\n' +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/witness.ts", 3, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to handle.",
      "The merge base used value.trim() after the null guard.",
      "The head line uses a non-null assertion.",
      "The changed line produces the failure.",
      [headAnchor("src/witness.ts", 3, PREEXISTING_DEFECT)],
    ),
  );

  expectDecision(await classify(contextFor(fixture), witness), "introduced_or_worsened");

  expectDecision(await classify(contextFor(fixture, { headSha: "0".repeat(40) }), witness), "attribution_unproven");

  const blob = await git(fixture.cwd, "rev-parse", `${fixture.headSha}:src/witness.ts`);
  await rm(join(fixture.cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
  expectDecision(await classify(contextFor(fixture), witness), "attribution_unproven");
});

test("classifies budget exhaustion and cancellation as unproven", async () => {
  const fixture = await createFixture({
    base: {
      "src/budget.ts":
        "export function read(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/budget.ts",
            content: "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/budget.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to read.",
      "The merge base returned an empty string for null.",
      "The new return line dereferences value.",
      "The changed return line produces the failure.",
      [headAnchor("src/budget.ts", 2, PREEXISTING_DEFECT)],
    ),
  );

  expectDecision(await classify(contextFor(fixture), witness), "introduced_or_worsened");

  const budgets: readonly AttributionBudgetOptions[] = [{ maxGitCommands: 0 }, { maxOutputBytes: 32 }];
  for (const budget of budgets) {
    expectDecision(await classify(contextFor(fixture), witness, { budget }), "attribution_unproven");
  }

  const controller = new AbortController();
  controller.abort(new Error("cancelled before classification"));
  expectDecision(await classify(contextFor(fixture, { signal: controller.signal }), witness), "attribution_unproven");
});

test("classifies an unrelated new constant beside an untouched pre-existing failure as unproven", async () => {
  const fixture = await createFixture({
    base: {
      "src/preexisting.ts":
        "export function parseLabel(value: string | null): string {\n" +
        "  // Caller must reject null before parseLabel.\n" +
        "  return value!.trim();\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "add unrelated constant",
        changes: [
          {
            kind: "write",
            path: "src/preexisting.ts",
            content:
              "export function parseLabel(value: string | null): string {\n" +
              "  // Caller must reject null before parseLabel.\n" +
              "  return value!.trim();\n" +
              "}\n" +
              "export const CACHE_TTL_SECONDS = 30;\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/preexisting.ts", 3, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to parseLabel.",
        "The same unguarded dereference already exists at the merge base.",
        "The pull request appends CACHE_TTL_SECONDS without editing parseLabel.",
        "The new constant is offered as the changed anchor for the untouched failure.",
        [headAnchor("src/preexisting.ts", 5, "export const CACHE_TTL_SECONDS = 30;")],
      ),
    ),
  );
  expectDecision(decision, "attribution_unproven");
});

test("rejects an unchanged anchor quote even when its range touches a changed line", async () => {
  const fixture = await createFixture({
    base: {
      "src/range.ts":
        "export const STABLE = 1;\n" +
        "export const LIMIT = 10;\n" +
        "export function read(value: string | null): string {\n" +
        '  return value ? value.trim() : "";\n' +
        "}\n",
    },
    headCommits: [
      {
        message: "raise limit and drop null guard",
        changes: [
          {
            kind: "write",
            path: "src/range.ts",
            content:
              "export const STABLE = 1;\n" +
              "export const LIMIT = 20;\n" +
              "export function read(value: string | null): string {\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/range.ts", 4, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const context = contextFor(fixture);

  // The changed line contains the same unchanged declaration prefix that exists at the merge base.
  const unchangedPrefix = await classify(
    context,
    candidate(
      evidence,
      statement(
        "A caller passes null to read.",
        "The merge base returned an empty string for null.",
        "The PR changes LIMIT and drops the null guard.",
        "The changed line at head introduces the failure.",
        [headAnchor("src/range.ts", 2, "export const LIMIT =")],
      ),
    ),
  );
  expectDecision(unchangedPrefix, "attribution_unproven");

  // The multi-line anchor range overlaps the changed LIMIT line, but the quoted line itself is unchanged.
  const overlappingRange = await classify(
    context,
    candidate(
      evidence,
      statement(
        "A caller passes null to read.",
        "The merge base returned an empty string for null.",
        "The PR changes LIMIT and drops the null guard.",
        "The changed line at head introduces the failure.",
        [anchorOf("head", "src/range.ts", 1, 2, "export const STABLE = 1;")],
      ),
    ),
  );
  expectDecision(overlappingRange, "attribution_unproven");
});

test("retains a substantive change at the failure site inside a renamed file", async () => {
  const fixture = await createFixture({
    base: {
      "src/legacy/guard.ts":
        "export function read(value: string | null): string {\n" +
        "  // Caller must reject null before read.\n" +
        '  return value ? value.trim() : "";\n' +
        "}\n" +
        'export const name = "legacy";\n',
    },
    headCommits: [
      {
        message: "rename and introduce defect",
        changes: [
          {
            kind: "rename",
            from: "src/legacy/guard.ts",
            to: "src/current/guard.ts",
            content:
              "export function read(value: string | null): string {\n" +
              "  // Caller must reject null before read.\n" +
              "  return value!.trim();\n" +
              "}\n" +
              'export const name = "legacy";\n',
          },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toMatch(/^R\d*\tsrc\/legacy\/guard\.ts\tsrc\/current\/guard\.ts$/m);
  const evidence = headEvidence("src/current/guard.ts", 3, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to read.",
        "The merge base returned an empty string for null.",
        "The renamed file replaces the null-safe return with an unguarded dereference.",
        "The changed return line inside the rename introduces the failure.",
        [headAnchor("src/current/guard.ts", 3, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "introduced_or_worsened");
});

test("classifies a removed guard already absent from the admitted target base as pre_existing", async () => {
  const guardRemovedContent =
    "export function itemAt(values: string[] | null, index: number): string {\n" +
    "  return values[index]!.trim();\n" +
    "}\n";
  const fixture = await createFixture({
    base: {
      "src/guard.ts":
        "export function itemAt(values: string[] | null, index: number): string {\n" +
        '  if (!values || index < 0 || index >= values.length) return "";\n' +
        "  return values[index]!.trim();\n" +
        "}\n",
    },
    baseCommits: [
      {
        message: "remove guard on target base",
        changes: [{ kind: "write", path: "src/guard.ts", content: guardRemovedContent }],
      },
    ],
    headCommits: [
      {
        message: "remove guard in pull request",
        changes: [{ kind: "write", path: "src/guard.ts", content: guardRemovedContent }],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/guard.ts", 2, "return values[index]!.trim();");

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "itemAt is called with a missing or out-of-range entry.",
        "The merge-base guard returned an empty string before the dereference.",
        "The pull request deletes the guard line, leaving the dereference directly reachable.",
        "The admitted target base already lacks the same guard and carries the same dereference.",
        [mergeBaseAnchor("src/guard.ts", 2, 'if (!values || index < 0 || index >= values.length) return "";')],
      ),
    ),
  );
  expectDecision(decision, "pre_existing");
});

test("retains a changed anchor when the same quote also appears unchanged elsewhere", async () => {
  const loop = "for (const item of items.slice(0, MAX_ITEMS)) write(item);";
  const fixture = await createFixture({
    base: {
      "src/repeated.ts":
        "export function flushSmall(items: string[], write: (item: string) => void): void {\n" +
        "  const MAX_ITEMS = 10;\n" +
        `  ${loop}\n` +
        "}\n" +
        "export function flushLarge(items: string[], write: (item: string) => void): void {\n" +
        "  const MAX_ITEMS = 100;\n" +
        `  ${loop}\n` +
        "}\n",
    },
    headCommits: [
      {
        message: "raise small limit",
        changes: [
          {
            kind: "write",
            path: "src/repeated.ts",
            content:
              "export function flushSmall(items: string[], write: (item: string) => void): void {\n" +
              "  const MAX_ITEMS = 100;\n" +
              `  ${loop}\n` +
              "}\n" +
              "export function flushLarge(items: string[], write: (item: string) => void): void {\n" +
              "  const MAX_ITEMS = 100;\n" +
              `  ${loop}\n` +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/repeated.ts", 3, loop);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/repeated.ts", 2, "const MAX_ITEMS = 100;");
  const witness = candidate(
    evidence,
    statement(
      "flushSmall receives more than ten items.",
      "The merge base writes at most 10 items per call before the existing failure path terminates.",
      "The PR raises the MAX_ITEMS declaration in flushSmall to 100, expanding the failing work per call.",
      "The changed MAX_ITEMS declaration directly controls the loop bound at the cited failure site.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  expectDecision(await classify(context, witness), "attribution_unproven");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("validateAttributions returns decisions in input order from one snapshot", async () => {
  const fixture = await createFixture({
    base: {
      "src/new.ts":
        "export function read(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
      "src/preexisting.ts":
        "export function parseLabel(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
    },
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/new.ts",
            content: "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const newEvidence = headEvidence("src/new.ts", 2, PREEXISTING_DEFECT);
  const oldEvidence = headEvidence("src/preexisting.ts", 2, PREEXISTING_DEFECT);
  const findings: readonly AttributionWitness[] = [
    candidate(
      newEvidence,
      statement(
        "A caller passes null to read.",
        "The merge base returned an empty string for null.",
        "The new return line dereferences value.",
        "No causal anchor is offered for the new failure.",
        [],
      ),
    ),
    candidate(
      newEvidence,
      statement(
        "A caller passes null to read.",
        "The merge base returned an empty string for null.",
        "The new return line dereferences value.",
        "The changed return line produces the failure.",
        [headAnchor("src/new.ts", 2, PREEXISTING_DEFECT)],
      ),
    ),
    candidate(
      oldEvidence,
      statement(
        "A caller passes null to parseLabel.",
        "The same unguarded dereference already exists at the merge base.",
        "The pull request does not touch src/preexisting.ts.",
        "The failure site predates the pull request.",
        [],
      ),
    ),
  ];
  const validate = await loadValidateAttributions();
  const decisions = await validate(contextFor(fixture), findings);

  expect(decisions.map((decision) => decision.kind)).toEqual([
    "attribution_unproven",
    "introduced_or_worsened",
    "pre_existing",
  ]);
  for (const decision of decisions) {
    expect(typeof decision.reason).toBe("string");
    expect(decision.reason.trim().length).toBeGreaterThan(0);
  }
});

test("keeps classifyAttribution unproven while validateAttributions throws on snapshot failures", async () => {
  const fixture = await createFixture({
    base: {
      "src/boundary.ts":
        "export function read(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/boundary.ts",
            content: "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/boundary.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to read.",
      "The merge base returned an empty string for null.",
      "The new return line dereferences value.",
      "The changed return line produces the failure.",
      [headAnchor("src/boundary.ts", 2, PREEXISTING_DEFECT)],
    ),
  );
  const validate = await loadValidateAttributions();
  expectDecision(await classify(contextFor(fixture), witness), "introduced_or_worsened");
  expect(await validate(contextFor(fixture), [witness])).toHaveLength(1);

  const budgets: readonly AttributionBudgetOptions[] = [{ maxGitCommands: 0 }, { maxOutputBytes: 32 }];
  for (const budget of budgets) {
    expectDecision(await classify(contextFor(fixture), witness, { budget }), "attribution_unproven");
    await expect(validate(contextFor(fixture), [witness], { budget })).rejects.toThrow();
  }

  const controller = new AbortController();
  controller.abort(new Error("cancelled before classification"));
  const cancelled = contextFor(fixture, { signal: controller.signal });
  expectDecision(await classify(cancelled, witness), "attribution_unproven");
  await expect(validate(cancelled, [witness])).rejects.toThrow();

  const stale = contextFor(fixture, { headSha: "0".repeat(40) });
  expectDecision(await classify(stale, witness), "attribution_unproven");
  await expect(validate(stale, [witness])).rejects.toThrow();

  const blob = await git(fixture.cwd, "rev-parse", `${fixture.headSha}:src/boundary.ts`);
  await rm(join(fixture.cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
  const missing = contextFor(fixture);
  expectDecision(await classify(missing, witness), "attribution_unproven");
  await expect(validate(missing, [witness])).rejects.toThrow();
});

test("does not promote a pre-existing failure with an unrelated modified or deleted anchor", async () => {
  const fixture = await createFixture({
    base: {
      "src/preexisting.ts":
        "export function parseLabel(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
      "src/config.ts": "export const revision = 1;\n",
      "src/obsolete.ts": "export const obsolete = true;\n",
    },
    headCommits: [
      {
        message: "change unrelated files only",
        changes: [
          { kind: "write", path: "src/config.ts", content: "export const revision = 2;\n" },
          { kind: "delete", path: "src/obsolete.ts" },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/preexisting.ts", 2, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const context = contextFor(fixture);

  const unrelatedModification = await classify(
    context,
    candidate(
      evidence,
      statement(
        "A caller passes null to parseLabel.",
        "The unguarded dereference already exists at the merge base and the admitted base.",
        "The pull request only changes the unrelated revision constant from 1 to 2.",
        "The modified constant elsewhere in the repository cannot affect parseLabel.",
        [headAnchor("src/config.ts", 1, "export const revision = 2;")],
      ),
    ),
  );
  expectDecision(unrelatedModification, "attribution_unproven");

  const unrelatedDeletion = await classify(
    context,
    candidate(
      evidence,
      statement(
        "A caller passes null to parseLabel.",
        "The unguarded dereference already exists at the merge base and the admitted base.",
        "The pull request deletes the unrelated obsolete constant file.",
        "The deleted constant elsewhere in the repository cannot affect parseLabel.",
        [mergeBaseAnchor("src/obsolete.ts", 1, "export const obsolete = true;")],
      ),
    ),
  );
  expectDecision(unrelatedDeletion, "attribution_unproven");
});

test("does not promote a pre-existing failure when an unrelated file changes a return line", async () => {
  const fixture = await createFixture({
    base: {
      "src/preexisting.ts":
        "export function parseLabel(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
      "src/config.ts": "export function revision(): number {\n  return 1;\n}\n",
    },
    headCommits: [
      {
        message: "change unrelated return value",
        changes: [
          {
            kind: "write",
            path: "src/config.ts",
            content: "export function revision(): number {\n  return 2;\n}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/preexisting.ts", 2, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to parseLabel.",
        "The same unguarded dereference already exists at the merge base and the admitted base.",
        "The pull request only changes the unrelated revision helper's return value from 1 to 2.",
        "The changed return elsewhere cannot affect parseLabel.",
        [headAnchor("src/config.ts", 2, "return 2;")],
      ),
    ),
  );
  expectDecision(decision, "attribution_unproven");
});

test("does not promote a pre-existing failure when an unrelated file changes a const declaration", async () => {
  const constDefect = "const trimmed = value!.trim();";
  const fixture = await createFixture({
    base: {
      "src/preexisting.ts":
        "export function render(value: string | null): string {\n" +
        `  ${constDefect}\n` +
        "  return trimmed;\n" +
        "}\n",
      "src/config.ts": "export const revision = 1;\n",
    },
    headCommits: [
      {
        message: "change unrelated constant",
        changes: [{ kind: "write", path: "src/config.ts", content: "export const revision = 2;\n" }],
      },
    ],
  });
  const evidence = headEvidence("src/preexisting.ts", 2, constDefect);
  await assertExistingCitationCheckAccepts(fixture, evidence);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to render.",
        "The same unguarded dereference already exists at the merge base and the admitted base.",
        "The pull request only changes the unrelated revision constant from 1 to 2.",
        "The changed constant elsewhere cannot affect render.",
        [headAnchor("src/config.ts", 1, "export const revision = 2;")],
      ),
    ),
  );
  expectDecision(decision, "attribution_unproven");
});

test("does not promote a pre-existing failure fixed only on the admitted base with an unrelated change anchor", async () => {
  const fixture = await createFixture({
    base: {
      "src/preexisting.ts":
        "export function parseLabel(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
      "src/config.ts": "export const revision = 1;\n",
    },
    baseCommits: [
      {
        message: "fix pre-existing defect on admitted base",
        changes: [
          {
            kind: "write",
            path: "src/preexisting.ts",
            content:
              "export function parseLabel(value: string | null): string {\n" +
              '  return value ? value.trim() : "";\n' +
              "}\n",
          },
        ],
      },
    ],
    headCommits: [
      {
        message: "change unrelated revision",
        changes: [{ kind: "write", path: "src/config.ts", content: "export const revision = 2;\n" }],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/preexisting.ts", 2, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to parseLabel.",
        "The merge base already contains the unguarded dereference, while the admitted target base fixed it.",
        "The pull request only changes the unrelated revision constant from 1 to 2.",
        "No changed code reaches the pre-existing failure site at src/preexisting.ts.",
        [headAnchor("src/config.ts", 1, "export const revision = 2;")],
      ),
    ),
  );
  expectDecision(decision, "attribution_unproven");
});

test("retains a pre-existing failure newly reached by an added-only caller", async () => {
  const fixture = await createFixture({
    base: {
      "src/lib.ts": "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
    },
    headCommits: [
      {
        message: "add caller",
        changes: [
          {
            kind: "write",
            path: "src/caller.ts",
            content:
              'import { read } from "./lib.js";\n' +
              "export function run(value: string | null): string {\n" +
              "  return read(value);\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/lib.ts", 2, PREEXISTING_DEFECT);
  await assertExistingCitationCheckAccepts(fixture, evidence);
  const anchor = headAnchor("src/caller.ts", 3, "return read(value);");
  const witness = candidate(
    evidence,
    statement(
      "A new caller forwards null to read.",
      "The merge base had the unguarded dereference in src/lib.ts but no caller that could pass null.",
      "The pull request adds src/caller.ts, which forwards its nullable input directly to read.",
      "The added-only caller makes the pre-existing failure site reachable for null input.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  expectDecision(await classify(context, witness), "attribution_unproven");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("suppresses a change already present on the admitted base when a base-only comment shifted its line", async () => {
  const fixture = await createFixture({
    base: {
      "src/limits.ts":
        "export function load(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    baseCommits: [
      {
        message: "add base note and the same defect",
        changes: [
          {
            kind: "write",
            path: "src/limits.ts",
            content:
              "// Base branch documentation note.\n" +
              "export function load(value: string | null): string {\n" +
              "  return value!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
    headCommits: [
      {
        message: "introduce the same defect",
        changes: [
          {
            kind: "write",
            path: "src/limits.ts",
            content: "export function load(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/limits.ts", 2, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to load.",
        "The admitted target base already contains the same unguarded dereference below a new note.",
        "The pull request repeats the same body introduced by the admitted target base.",
        "The failure is already present on the admitted base; only its line coordinate differs.",
        [headAnchor("src/limits.ts", 2, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "pre_existing");
});

test("retains a guard removal when a base-only comment shifted the merge-base guard line", async () => {
  const fixture = await createFixture({
    base: {
      "src/guard.ts":
        "export function itemAt(values: string[] | null, index: number): string {\n" +
        '  if (!values || index < 0 || index >= values.length) return "";\n' +
        "  return values[index]!.trim();\n" +
        "}\n",
    },
    baseCommits: [
      {
        message: "add base note above the guard",
        changes: [
          {
            kind: "write",
            path: "src/guard.ts",
            content:
              "// Base branch documentation note.\n" +
              "export function itemAt(values: string[] | null, index: number): string {\n" +
              '  if (!values || index < 0 || index >= values.length) return "";\n' +
              "  return values[index]!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
    headCommits: [
      {
        message: "remove guard in pull request",
        changes: [
          {
            kind: "write",
            path: "src/guard.ts",
            content:
              "export function itemAt(values: string[] | null, index: number): string {\n" +
              "  return values[index]!.trim();\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/guard.ts", 2, "return values[index]!.trim();");
  const anchor = mergeBaseAnchor("src/guard.ts", 2, 'if (!values || index < 0 || index >= values.length) return "";');
  const witness = candidate(
    evidence,
    statement(
      "itemAt is called with a missing or out-of-range entry.",
      "The merge-base guard returned an empty string before the dereference.",
      "The pull request deletes that guard even though the admitted base only added a note above it.",
      "Removing the guard makes the unchanged failure site reachable for invalid input.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  expectDecision(await classify(context, witness), "attribution_unproven");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("classifies a defect already present on an admitted base rename as pre_existing", async () => {
  const safeContent =
    "export function load(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n";
  const defectContent = "export function load(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n";
  const fixture = await createFixture({
    base: { "src/legacy/limits.ts": safeContent },
    baseCommits: [
      {
        message: "rename and introduce the same defect on admitted base",
        changes: [
          {
            kind: "rename",
            from: "src/legacy/limits.ts",
            to: "src/current/limits.ts",
            content: defectContent,
          },
        ],
      },
    ],
    headCommits: [
      {
        message: "introduce defect in pull request",
        changes: [{ kind: "write", path: "src/legacy/limits.ts", content: defectContent }],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/legacy/limits.ts", 2, PREEXISTING_DEFECT);

  const decision = await classify(
    contextFor(fixture),
    candidate(
      evidence,
      statement(
        "A caller passes null to load.",
        "The admitted target base already renamed the file to src/current/limits.ts and carries the same defect.",
        "The pull request writes the same defect body at the old path without seeing the target rename.",
        "The failure is already present on the admitted base under the renamed path.",
        [headAnchor("src/legacy/limits.ts", 2, PREEXISTING_DEFECT)],
      ),
    ),
  );
  expectDecision(decision, "pre_existing");
});

test("retains a guard removal when the admitted base renamed the guard file", async () => {
  const guarded =
    "export function itemAt(values: string[] | null, index: number): string {\n" +
    '  if (!values || index < 0 || index >= values.length) return "";\n' +
    "  return values[index]!.trim();\n" +
    "}\n";
  const unguarded =
    "export function itemAt(values: string[] | null, index: number): string {\n" +
    "  return values[index]!.trim();\n" +
    "}\n";
  const fixture = await createFixture({
    base: { "src/legacy/guard.ts": guarded },
    baseCommits: [
      {
        message: "rename guard module on admitted base",
        changes: [{ kind: "rename", from: "src/legacy/guard.ts", to: "src/current/guard.ts" }],
      },
    ],
    headCommits: [
      {
        message: "remove guard in pull request",
        changes: [{ kind: "write", path: "src/legacy/guard.ts", content: unguarded }],
      },
    ],
  });
  expect(fixture.baseSha).not.toBe(fixture.mergeBaseSha);
  const evidence = headEvidence("src/legacy/guard.ts", 2, "return values[index]!.trim();");
  const anchor = mergeBaseAnchor(
    "src/legacy/guard.ts",
    2,
    'if (!values || index < 0 || index >= values.length) return "";',
  );
  const witness = candidate(
    evidence,
    statement(
      "itemAt is called with a missing or out-of-range entry.",
      "The merge-base guard returned an empty string before the dereference in src/legacy/guard.ts.",
      "The pull request deletes that guard while the admitted target base only renamed the file.",
      "Removing the guard makes the unchanged failure site reachable for invalid input.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  expectDecision(await classify(context, witness), "attribution_unproven");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("retains an added file whose quote also appears in an unrelated deleted file", async () => {
  const fixture = await createFixture({
    base: {
      "src/removed.ts":
        "// Obsolete helper retained for legacy batch imports.\n" +
        "export const obsoleteNames = [\n" +
        '  "alpha",\n' +
        '  "beta",\n' +
        '  "gamma",\n' +
        '  "delta",\n' +
        "] as const;\n" +
        "\n" +
        "export function removed(value: string | null): string {\n" +
        "  return value!.trim();\n" +
        "}\n" +
        "\n" +
        "export const obsoleteVersion = 1;\n",
    },
    headCommits: [
      {
        message: "replace obsolete helper with a new module",
        changes: [
          { kind: "delete", path: "src/removed.ts" },
          {
            kind: "write",
            path: "src/added.ts",
            content: "export function added(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toContain("D\tsrc/removed.ts");
  expect(nameStatus).toContain("A\tsrc/added.ts");
  const evidence = headEvidence("src/added.ts", 2, PREEXISTING_DEFECT);
  const anchor = headAnchor("src/added.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to the new added helper.",
      "The new file src/added.ts does not exist at the merge base.",
      "The pull request adds src/added.ts with an unguarded dereference while deleting unrelated src/removed.ts.",
      "The added file is new; a matching quote in the unrelated deleted file does not prove a rename.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const mechanical = await classify(context, witness);
  expectDecision(mechanical, "attribution_unproven");
  expect(mechanical.reason).toBe("independent_confirmation_required");
  const decision = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(decision, "introduced_or_worsened");
});

test("requires concrete pinned independent evidence before promoting an external witness", async () => {
  const fixture = await createFixture({
    base: {
      "src/lib.ts": "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
      "src/caller.ts":
        'import { read } from "./lib.js";\n' +
        "export function run(input: string): string {\n" +
        "  return read(input);\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "widen caller input",
        changes: [
          {
            kind: "write",
            path: "src/caller.ts",
            content:
              'import { read } from "./lib.js";\n' +
              "export function run(input: string | null): string {\n" +
              "  return read(input);\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/lib.ts", 2, PREEXISTING_DEFECT);
  const callerLine = "export function run(input: string | null): string {";
  const anchor = headAnchor("src/caller.ts", 2, callerLine);
  const witness = candidate(
    evidence,
    statement(
      "run is called with null.",
      "The unguarded dereference already exists in src/lib.ts.",
      "run now forwards nullable input directly to read.",
      "The changed caller reaches the pre-existing failure site.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const mechanical = await classify(context, witness);
  expectDecision(mechanical, "attribution_unproven");
  expect(mechanical.reason).toBe("independent_confirmation_required");

  // No pinned citation or an unverifiable citation cannot promote the claim.
  expectDecision(await classifyWithIndependentConfirmation(context, witness, "confirmed", []), "attribution_unproven");
  expectDecision(
    await classifyWithIndependentConfirmation(context, witness, "confirmed", [
      headCitation("src/caller.ts", 3, "return read(other);"),
    ]),
    "attribution_unproven",
  );
  expectDecision(
    await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]),
    "introduced_or_worsened",
  );
});

test("classifies a related diff that exceeds the default byte budget as unproven", async () => {
  const largeContent = "x".repeat(1_100_000);
  const fixture = await createFixture({
    base: {
      "src/small.ts":
        "export function load(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    headCommits: [
      {
        message: "introduce defect and grow the same module",
        changes: [
          {
            kind: "write",
            path: "src/small.ts",
            content:
              "export function load(value: string | null): string {\n" +
              "  return value!.trim();\n" +
              "}\n" +
              `export const payload = "${largeContent}";\n`,
          },
        ],
      },
    ],
  });
  const validate = await loadValidateAttributions();
  expect(await validate(contextFor(fixture), [])).toEqual([]);

  const evidence = headEvidence("src/small.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The merge base returned an empty string for null.",
      "The new return line dereferences value.",
      "The changed return line produces the failure.",
      [headAnchor("src/small.ts", 2, PREEXISTING_DEFECT)],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "attribution_unproven");
  expect(decision.reason).toBe("output_budget_exceeded");
});

test("does not let an unrelated diff exceeding the default byte budget block a small candidate", async () => {
  const largeContent = "x".repeat(1_100_000) + "\n";
  const fixture = await createFixture({
    base: {
      "src/small.ts":
        "export function load(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
      "assets/data.txt": "seed\n",
    },
    headCommits: [
      {
        message: "introduce defect and grow unrelated asset",
        changes: [
          {
            kind: "write",
            path: "src/small.ts",
            content: "export function load(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
          { kind: "write", path: "assets/data.txt", content: largeContent },
        ],
      },
    ],
  });
  const validate = await loadValidateAttributions();
  expect(await validate(contextFor(fixture), [])).toEqual([]);

  const evidence = headEvidence("src/small.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to load.",
      "The merge base returned an empty string for null.",
      "The new return line dereferences value.",
      "The changed return line produces the failure.",
      [headAnchor("src/small.ts", 2, PREEXISTING_DEFECT)],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "introduced_or_worsened");
});

test("does not let an unrelated oversized deletion block a small new defect #404-red", async () => {
  const largeContent = "x".repeat(1_100_000) + "\n";
  const fixture = await createFixture({
    base: {
      "assets/data.txt": largeContent,
      "src/keep.ts": "export const keep = 1;\n",
    },
    headCommits: [
      {
        message: "add defective module and delete unrelated large asset",
        changes: [
          { kind: "delete", path: "assets/data.txt" },
          {
            kind: "write",
            path: "src/added.ts",
            content: "export function added(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toContain("D\tassets/data.txt");
  expect(nameStatus).toContain("A\tsrc/added.ts");
  const evidence = headEvidence("src/added.ts", 2, PREEXISTING_DEFECT);
  const anchor = headAnchor("src/added.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to the newly added helper.",
      "The new file src/added.ts does not exist at the merge base.",
      "The pull request adds src/added.ts with an unguarded dereference and deletes an unrelated large asset.",
      "The newly added return line introduces the failure.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "introduced_or_worsened");
});

test("streams a large deleted blob and rejects non-consecutive quote lines without a budget error", async () => {
  const fixture = await createFixture({
    base: {
      "assets/data.txt": "}\n".repeat(550_000) + "  return value!.trim();\n" + "// unrelated trailing line\n",
    },
    headCommits: [
      {
        message: "add defective module and delete unrelated brace asset",
        changes: [
          { kind: "delete", path: "assets/data.txt" },
          {
            kind: "write",
            path: "src/added.ts",
            content: "export function added(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toContain("D\tassets/data.txt");
  expect(nameStatus).toContain("A\tsrc/added.ts");
  const quote = "return value!.trim();\n}";
  const evidence = evidenceOf("head", "src/added.ts", 2, 3, quote);
  const anchor = anchorOf("head", "src/added.ts", 2, 3, quote);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to the newly added helper.",
      "The new file src/added.ts does not exist at the merge base.",
      "The pull request adds src/added.ts and deletes an unrelated brace-only asset.",
      "The added failure lines are consecutive only in the new file, not in the deleted asset.",
      [anchor],
    ),
  );
  const decision = await classify(contextFor(fixture), witness);
  expectDecision(decision, "introduced_or_worsened");
});

test("requires confirmation when a deleted file contains the exact consecutive multi-line quote", async () => {
  const fixture = await createFixture({
    base: {
      "src/removed.ts":
        "// Obsolete helper retained for legacy batch imports.\n" +
        "export const obsoleteNames = [\n" +
        '  "alpha",\n' +
        '  "beta",\n' +
        '  "gamma",\n' +
        '  "delta",\n' +
        "] as const;\n" +
        "\n" +
        "export function removed(value: string | null): string {\n" +
        "  return value!.trim();\n" +
        "}\n" +
        "\n" +
        "export const obsoleteVersion = 1;\n",
    },
    headCommits: [
      {
        message: "replace obsolete helper with a new module",
        changes: [
          { kind: "delete", path: "src/removed.ts" },
          {
            kind: "write",
            path: "src/added.ts",
            content: "export function added(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const nameStatus = await git(fixture.cwd, "diff", "--name-status", "-M", fixture.mergeBaseSha, fixture.headSha);
  expect(nameStatus).toContain("D\tsrc/removed.ts");
  expect(nameStatus).toContain("A\tsrc/added.ts");
  const quote = "return value!.trim();\n}";
  const evidence = evidenceOf("head", "src/added.ts", 2, 3, quote);
  const anchor = anchorOf("head", "src/added.ts", 2, 3, quote);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to the new added helper.",
      "The new file src/added.ts does not exist at the merge base.",
      "The pull request adds src/added.ts and deletes a file with the exact same consecutive lines.",
      "The deleted sequence may indicate a rename, so independence must be confirmed.",
      [anchor],
    ),
  );
  const context = contextFor(fixture);
  const decision = await classify(context, witness);
  expectDecision(decision, "attribution_unproven");
  expect(decision.reason).toBe("independent_confirmation_required");
  const confirmed = await classifyWithIndependentConfirmation(context, witness, "confirmed", [citationOf(anchor)]);
  expectDecision(confirmed, "introduced_or_worsened");
});

test("treats criss-cross merge-base ambiguity as unproven while preserving unique and invalid snapshot contracts", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-attribution-criss-cross-"));
  cleanupRoots.push(root);
  const cwd = join(root, "repo");
  await mkdir(cwd);
  await git(cwd, "init", "--quiet", "--initial-branch=main");
  await git(cwd, "config", "user.name", "Attribution Test");
  await git(cwd, "config", "user.email", "attribution@example.invalid");
  await git(cwd, "config", "commit.gpgSign", "false");
  await git(cwd, "config", "core.autocrlf", "false");
  await mkdir(join(cwd, "src"));
  await writeFile(join(cwd, "src", "shared.ts"), "export const shared = 0;\n");
  await git(cwd, "add", "--all");
  await git(cwd, "commit", "--quiet", "-m", "root");
  const rootSha = await git(cwd, "rev-parse", "HEAD");

  await git(cwd, "checkout", "--quiet", "-b", "base-branch");
  await writeFile(join(cwd, "src", "base-only.ts"), "export const baseOnly = 1;\n");
  await git(cwd, "add", "--all");
  await git(cwd, "commit", "--quiet", "-m", "base side");
  const baseSideSha = await git(cwd, "rev-parse", "HEAD");

  await git(cwd, "checkout", "--quiet", "-b", "head-branch", rootSha);
  await writeFile(join(cwd, "src", "head-only.ts"), "export const headOnly = 1;\n");
  await git(cwd, "add", "--all");
  await git(cwd, "commit", "--quiet", "-m", "head side");
  const headSideSha = await git(cwd, "rev-parse", "HEAD");

  await git(cwd, "checkout", "--quiet", "base-branch");
  await git(cwd, "merge", "--quiet", "--no-ff", "--no-edit", "-m", "base side merges head side", headSideSha);
  const baseSha = await git(cwd, "rev-parse", "HEAD");

  await git(cwd, "checkout", "--quiet", "head-branch");
  await git(cwd, "merge", "--quiet", "--no-ff", "--no-edit", "-m", "head side merges base side", baseSideSha);
  const headSha = await git(cwd, "rev-parse", "HEAD");

  const mergeBases = (await git(cwd, "merge-base", "--all", baseSha, headSha)).split("\n").filter(Boolean);
  expect(mergeBases).toHaveLength(2);
  const pinnedMergeBase = mergeBases[0]!;
  const module = (await import("../src/review/change-inventory.js")) as unknown as {
    readonly createChangeInventory?: (
      context: AttributionContext,
      options?: { readonly budget?: AttributionBudgetOptions },
    ) => Promise<{
      readonly mergeBaseSha: string;
      readonly changedFiles: readonly { readonly path: string }[];
    }>;
  };
  if (typeof module.createChangeInventory !== "function") throw new Error("createChangeInventory is not exported");
  const context: AttributionContext = {
    cwd,
    repositoryId: "R_kgDOCrissCrossFixture",
    headSha,
    baseSha,
    mergeBaseSha: pinnedMergeBase,
    signal: new AbortController().signal,
  };
  await expect(module.createChangeInventory(context)).rejects.toMatchObject({ code: "ambiguous_merge_base" });

  const quote = "export const headOnly = 1;";
  const witness = candidate(
    headEvidence("src/head-only.ts", 1, quote),
    statement(
      "The criss-cross history has no single merge base.",
      "The admitted commits share two merge bases.",
      "The candidate path appears changed relative to only one possible merge base.",
      "Without a unique merge base, the change inventory cannot classify the candidate.",
      [headAnchor("src/head-only.ts", 1, quote)],
    ),
  );
  const single = await classify(context, witness);
  expectDecision(single, "attribution_unproven");
  expect(single.reason).toBe("ambiguous_merge_base");

  const validate = await loadValidateAttributions();
  const decisions = await validate(context, [witness, witness]);
  expect(decisions.map((decision) => decision.kind)).toEqual(["attribution_unproven", "attribution_unproven"]);
  expect(decisions.map((decision) => decision.reason)).toEqual(["ambiguous_merge_base", "ambiguous_merge_base"]);
  expect(await validate(context, [])).toEqual([]);

  const uniqueContext: AttributionContext = { ...context, baseSha: rootSha, mergeBaseSha: rootSha };
  const uniqueInventory = await module.createChangeInventory(uniqueContext);
  expect(uniqueInventory.mergeBaseSha).toBe(rootSha);
  expect(uniqueInventory.changedFiles.map((entry) => entry.path)).toContain("src/head-only.ts");

  await expect(module.createChangeInventory({ ...context, mergeBaseSha: rootSha })).rejects.toMatchObject({
    code: "invalid_snapshot",
  });
});

test("classifies cancellation that arrives while inventory or classification is in progress", async () => {
  const fixture = await createFixture({
    base: {
      "src/cancel.ts":
        "export function read(value: string | null): string {\n" + '  return value ? value.trim() : "";\n' + "}\n",
    },
    headCommits: [
      {
        message: "introduce defect",
        changes: [
          {
            kind: "write",
            path: "src/cancel.ts",
            content: "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/cancel.ts", 2, PREEXISTING_DEFECT);
  const witness = candidate(
    evidence,
    statement(
      "A caller passes null to read.",
      "The merge base returned an empty string for null.",
      "The new return line dereferences value.",
      "The changed return line produces the failure.",
      [headAnchor("src/cancel.ts", 2, PREEXISTING_DEFECT)],
    ),
  );

  const validate = await loadValidateAttributions();
  const duringSnapshot = new AbortController();
  const snapshotPending = validate(contextFor(fixture, { signal: duringSnapshot.signal }), [witness]);
  duringSnapshot.abort(new Error("cancelled while loading the inventory"));
  let snapshotError: unknown;
  try {
    await snapshotPending;
  } catch (error) {
    snapshotError = error;
  }
  expect(snapshotError).toMatchObject({ code: "cancelled" });

  const module = (await import("../src/review/attribution.js")) as unknown as {
    readonly classifyAttribution?: ClassifyAttribution;
    readonly createChangeInventory?: CreateChangeInventory;
  };
  if (typeof module.classifyAttribution !== "function" || typeof module.createChangeInventory !== "function")
    throw new Error("attribution inventory API is not exported");

  const duringCreate = new AbortController();
  const createPending = module.classifyAttribution(contextFor(fixture, { signal: duringCreate.signal }), witness);
  duringCreate.abort(new Error("cancelled while classifying a new snapshot"));
  expectDecision(await createPending, "attribution_unproven");

  const duringClassification = new AbortController();
  const reusedContext = contextFor(fixture, { signal: duringClassification.signal });
  const inventory = await module.createChangeInventory(reusedContext);
  await Promise.all([
    inventory.readFile("head", "src/cancel.ts"),
    inventory.readFile("mergeBase", "src/cancel.ts"),
    inventory.readFile("base", "src/cancel.ts"),
  ]);
  const reusedPending = module.classifyAttribution(reusedContext, witness, { inventory });
  duringClassification.abort(new Error("cancelled during classification"));
  expectDecision(await reusedPending, "attribution_unproven");
});

async function externalWitnessFixture(extraBase: Readonly<Record<string, string>> = {}) {
  const fixture = await createFixture({
    base: {
      ...extraBase,
      "src/lib.ts": "export function read(value: string | null): string {\n" + "  return value!.trim();\n" + "}\n",
      "src/caller.ts":
        'import { read } from "./lib.js";\n' +
        "export function run(input: string): string {\n" +
        "  return read(input);\n" +
        "}\n",
    },
    headCommits: [
      {
        message: "widen caller input",
        changes: [
          {
            kind: "write",
            path: "src/caller.ts",
            content:
              'import { read } from "./lib.js";\n' +
              "export function run(input: string | null): string {\n" +
              "  return read(input);\n" +
              "}\n",
          },
        ],
      },
    ],
  });
  const evidence = headEvidence("src/lib.ts", 2, PREEXISTING_DEFECT);
  const anchor = headAnchor("src/caller.ts", 2, "export function run(input: string | null): string {");
  const witness = candidate(
    evidence,
    statement(
      "run is called with null.",
      "The unguarded dereference already exists in src/lib.ts.",
      "run now forwards nullable input directly to read.",
      "The changed caller reaches the pre-existing failure site.",
      [anchor],
    ),
  );
  const preexistingWitness = candidate(
    evidence,
    statement(
      "run is called with null.",
      "The unguarded dereference already exists in src/lib.ts.",
      "The pull request does not change src/lib.ts.",
      "The failure site predates the pull request.",
      [],
    ),
  );
  return { fixture, witness, anchor, preexistingWitness };
}

test("attributionWitnessDigest normalizes only evidence and attribution", async () => {
  const { witness } = await externalWitnessFixture();
  const expected = await witnessDigestOf(witness);
  const decorated: AttributionWitness & {
    readonly severity: string;
    readonly hostConfirmation: readonly AttributionIndependentEvidence[];
  } = {
    ...witness,
    severity: "P2",
    hostConfirmation: [citationOf(witness.attribution.anchors[0]!)],
  };
  expect(await witnessDigestOf(decorated)).toBe(expected);
  const prefixed = candidate(
    { ...witness.evidence, path: "./src/lib.ts" },
    { ...witness.attribution, anchors: [{ ...witness.attribution.anchors[0]!, path: "./src/caller.ts" }] },
  );
  expect(await witnessDigestOf(prefixed)).toBe(expected);
});

test("validateAttributions rechecks confirmations inside one inventory without bypassing source classification", async () => {
  const { fixture, witness, anchor, preexistingWitness } = await externalWitnessFixture();
  const context = contextFor(fixture);
  const digest = await witnessDigestOf(witness);
  const valid: AttributionIndependentAttestation = {
    witnessDigest: digest,
    repositoryId: context.repositoryId,
    headSha: context.headSha,
    baseSha: context.baseSha,
    mergeBaseSha: context.mergeBaseSha,
    outcome: "confirmed",
    evidence: [citationOf(anchor)],
  };
  const oldValid: AttributionIndependentAttestation = {
    ...valid,
    witnessDigest: await witnessDigestOf(preexistingWitness),
    evidence: [headCitation("src/lib.ts", 2, PREEXISTING_DEFECT)],
  };
  const validate = await loadValidateAttributions();
  const decisions = await validate(context, [witness, witness, witness, witness, witness, preexistingWitness], {
    confirmations: [
      undefined,
      valid,
      { ...valid, witnessDigest: "0".repeat(64) },
      { ...valid, repositoryId: "R_kgDOOtherFixture" },
      { ...valid, evidence: [headCitation("src/caller.ts", 3, "return read(other);")] },
      oldValid,
    ],
  });
  expect(decisions.map((decision) => decision.kind)).toEqual([
    "attribution_unproven",
    "introduced_or_worsened",
    "attribution_unproven",
    "attribution_unproven",
    "attribution_unproven",
    "pre_existing",
  ]);
  expect(decisions[0]!.reason).toBe("independent_confirmation_required");
  expect(decisions[1]!.reason).toBe("independent_causal_witness_confirmed");
  expect(decisions[2]!.reason).toBe("independent_confirmation_witness_mismatch");
  expect(decisions[3]!.reason).toBe("independent_confirmation_binding_mismatch");
  expect(decisions[4]!.reason).toBe("independent_confirmation_evidence_unverified");
  expect(decisions[5]!.reason).toBe("failure_site_present_at_mapped_site");
});

test("validateAttributions throws when a confirmation source lookup fails", async () => {
  const { fixture, witness, anchor } = await externalWitnessFixture({ "docs/note.md": "note\n" });
  const context = contextFor(fixture);
  const blob = await git(fixture.cwd, "rev-parse", `${fixture.headSha}:docs/note.md`);
  await rm(join(fixture.cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
  const valid: AttributionIndependentAttestation = {
    witnessDigest: await witnessDigestOf(witness),
    repositoryId: context.repositoryId,
    headSha: context.headSha,
    baseSha: context.baseSha,
    mergeBaseSha: context.mergeBaseSha,
    outcome: "confirmed",
    evidence: [citationOf(anchor), headCitation("docs/note.md", 1, "note")],
  };
  const validate = await loadValidateAttributions();
  await expect(validate(context, [witness], { confirmations: [valid] })).rejects.toMatchObject({
    code: "snapshot_unavailable",
  });
});

test("validateTerminalAttributions reconstructs confirmed attestations from host citations only", async () => {
  const { fixture, witness, anchor, preexistingWitness } = await externalWitnessFixture();
  const validate = await loadValidateTerminalAttributions();
  const findings: readonly TerminalAttributionFinding[] = [
    { ...witness, hostConfirmation: [citationOf(anchor)] },
    { ...witness },
    { ...witness, hostConfirmation: [headCitation("src/caller.ts", 3, "return read(other);")] },
    { ...witness, hostConfirmation: [] },
    { ...preexistingWitness, hostConfirmation: [headCitation("src/lib.ts", 2, PREEXISTING_DEFECT)] },
  ];
  const decisions = await validate(contextFor(fixture), findings);
  expect(decisions.map((decision) => decision.kind)).toEqual([
    "introduced_or_worsened",
    "attribution_unproven",
    "attribution_unproven",
    "attribution_unproven",
    "pre_existing",
  ]);
  expect(decisions[0]!.reason).toBe("independent_causal_witness_confirmed");
  expect(decisions[1]!.reason).toBe("independent_confirmation_required");
  expect(decisions[2]!.reason).toBe("independent_confirmation_evidence_unverified");
  expect(decisions[3]!.reason).toBe("independent_confirmation_invalid");
  expect(decisions[4]!.reason).toBe("failure_site_present_at_mapped_site");
});

test("validateTerminalAttributions consumes parsed v2 handoff findings with host confirmation", async () => {
  const { fixture, witness, anchor } = await externalWitnessFixture();
  const analysis = parseNativeReviewAnalysis(
    JSON.stringify({
      schemaVersion: 2,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      verdict: "CHANGES_REQUESTED",
      summary: "Synthetic fixture finding.",
      findings: [
        {
          severity: "P2",
          title: "Fixture failure",
          explanation: "Synthetic failure used to exercise handoff confirmation.",
          action: "Attach the independently verified citations.",
          blocking: true,
          axes: ["A2"],
          evidence: witness.evidence,
          attribution: witness.attribution,
          hostConfirmation: [citationOf(anchor)],
        },
      ],
      verification: ["Read the pinned fixture revisions."],
      limitations: ["Synthetic repository fixture."],
      axes: Object.fromEntries(
        REVIEW_AXES.map((axis) => [
          axis,
          {
            verdict: axis === "A2" ? "CHANGES_REQUESTED" : "APPROVED",
            coverage: `${axis}: synthetic fixture coverage.`,
          },
        ]),
      ),
    }),
    fixture.headSha,
    fixture.baseSha,
  );
  expect(analysis.findings[0]!.hostConfirmation).toEqual([citationOf(anchor)]);
  const validate = await loadValidateTerminalAttributions();
  const decisions = await validate(contextFor(fixture), analysis.findings);
  expect(decisions).toHaveLength(1);
  expectDecision(decisions[0]!, "introduced_or_worsened");
  expect(decisions[0]!.reason).toBe("independent_causal_witness_confirmed");
});
