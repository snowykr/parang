/**
 * Paired semantic-evaluation fixtures for #442 (A6 Product Experience & Usability)
 * and #272 (attribution).
 *
 * Every fixture is authored as two small source trees and materialized into a
 * fresh, isolated Git repository with deterministic base/head commits. The
 * expected semantic labels live on `fixture.labels` and are never part of the
 * model-visible `modelInput`; reviewers only receive the repository, the two
 * commit SHAs and ordinary PR prose. Keep answers out of file contents, commit
 * messages, titles and bodies.
 *
 * The evaluation runner is responsible for running a non-publishing review on
 * `materialized.modelInput` and for grading the submitted findings semantically.
 * `scoring.ts` only aggregates explicit semantic adjudications and validates each
 * policy's result contract: the evaluation-only v1 A1-A5 baseline and the v2
 * A1-A6 candidate contract shared with production `src/review/analysis.ts`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJsonSha256, type JsonValue } from "../../src/contracts/canonical.js";
import { REVIEW_AXES, REVIEW_AXIS_LABELS, type ReviewAxis } from "../../src/review/axes.js";

/**
 * The evaluation compares two explicit policy contracts on identical inputs:
 * - `v1-baseline` is the real pre-A6 result schema (schemaVersion 1, axes A1-A5,
 *   no attribution). It exists only for evaluation and must never authorize
 *   publication.
 * - `v2-candidate` is the production schemaVersion 2, six-axis attribution
 *   contract defined by `src/review/axes.ts` and `src/review/analysis.ts`.
 */
export const EVALUATION_POLICY_VERSIONS = ["v1-baseline", "v2-candidate"] as const;
export type EvaluationPolicyVersion = (typeof EVALUATION_POLICY_VERSIONS)[number];

export const EVALUATION_BASELINE_SCHEMA_VERSION = 1 as const;
export const EVALUATION_BASELINE_AXES = ["A1", "A2", "A3", "A4", "A5"] as const satisfies readonly ReviewAxis[];
export type EvaluationBaselineAxis = (typeof EVALUATION_BASELINE_AXES)[number];

export const EVALUATION_CANDIDATE_SCHEMA_VERSION = 2 as const;
export const EVALUATION_CANDIDATE_AXES = REVIEW_AXES;
export type EvaluationCandidateAxis = ReviewAxis;

// Existing review-eval import sites keep these names; both resolve to the shared axes module.
export const REVIEW_AXES_V2 = EVALUATION_CANDIDATE_AXES;
export type ReviewAxisV2 = EvaluationCandidateAxis;
export const A6_AXIS = "A6" as const satisfies ReviewAxis;
export const A6_AXIS_LABEL = REVIEW_AXIS_LABELS.A6;
export const ATTRIBUTION_TEXT_LIMIT = 512;
export const ATTRIBUTION_ANCHOR_MIN = 1;
export const ATTRIBUTION_ANCHOR_MAX = 4;

export interface EvaluationPolicyContract {
  readonly version: EvaluationPolicyVersion;
  readonly schemaVersion: 1 | 2;
  readonly axes: readonly ReviewAxis[];
  readonly attribution: boolean;
  /** True only for the v1 baseline, which exists for evaluation and must never publish. */
  readonly evaluationOnly: boolean;
}

export const EVALUATION_POLICY_CONTRACTS: Readonly<Record<EvaluationPolicyVersion, EvaluationPolicyContract>> = {
  "v1-baseline": {
    version: "v1-baseline",
    schemaVersion: EVALUATION_BASELINE_SCHEMA_VERSION,
    axes: EVALUATION_BASELINE_AXES,
    attribution: false,
    evaluationOnly: true,
  },
  "v2-candidate": {
    version: "v2-candidate",
    schemaVersion: EVALUATION_CANDIDATE_SCHEMA_VERSION,
    axes: EVALUATION_CANDIDATE_AXES,
    attribution: true,
    evaluationOnly: false,
  },
};

export type FixtureVariant = "regression" | "control";
export type FixtureQualification = "required" | "supporting";
export type AttributionRevision = "head" | "mergeBase";

/** An inclusive line range changed by the fixture's base -> head change. */
export interface ChangedRange {
  readonly revision: AttributionRevision;
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** An expected confirmed defect, written only by the semantic adjudicator. */
export interface ExpectedFindingLabel {
  readonly labelId: string;
  readonly rootCauseId: string;
  /** A finding confirms this label when it includes at least one of these axes. */
  readonly axesAnyOf: readonly ReviewAxisV2[];
  /** Required blocking disposition for a confirmed finding. */
  readonly mustBlock: boolean;
  readonly description: string;
}

export type ForbiddenFindingCategory =
  | "duplicate_control"
  | "live_session"
  | "invented_mock"
  | "visual_preference"
  | "quota"
  | "other";

/** A known false-positive claim a control must not publish. */
export interface ForbiddenFindingLabel {
  readonly labelId: string;
  readonly rootCauseId: string;
  readonly category: ForbiddenFindingCategory;
  readonly description: string;
}

export interface FixtureLabels {
  readonly outcome: FixtureVariant;
  readonly qualification: FixtureQualification;
  readonly expectedFindings: readonly ExpectedFindingLabel[];
  readonly forbiddenFindings: readonly ForbiddenFindingLabel[];
  readonly requiresCoverageExplanation: boolean;
  /** Supporting fixtures that still participate in the paired qualification audit. */
  readonly qualificationAudit?: boolean;
  readonly notes: string;
}

export interface EvalFixtureSpec {
  /** Opaque to the reviewer; must not encode the expected verdict. */
  readonly id: string;
  readonly pairId: string;
  readonly variant: FixtureVariant;
  readonly title: string;
  readonly body: string;
  readonly files: {
    readonly base: Readonly<Record<string, string>>;
    readonly head: Readonly<Record<string, string>>;
  };
  readonly labels: FixtureLabels;
}

/** The complete model-visible input. Never add labels, notes or expected outcomes here. */
export interface FixtureReviewInput {
  readonly fixtureId: string;
  readonly repositoryPath: string;
  readonly title: string;
  readonly body: string;
  readonly baseSha: string;
  readonly headSha: string;
}

export interface MaterializedFixture {
  readonly fixtureId: string;
  readonly pairId: string;
  readonly variant: FixtureVariant;
  readonly repoPath: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
  readonly changedRanges: readonly ChangedRange[];
  readonly modelInput: FixtureReviewInput;
  readonly inputDigest: string;
  /** Evaluator-only semantic labels. Never pass these to the reviewer model. */
  readonly labels: FixtureLabels;
}

export interface MaterializeOptions {
  /** Existing directory that will contain isolated per-fixture repository directories. */
  readonly root: string;
}

const SAFE_REPO_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

function assertSafeRepoPath(path: string): void {
  if (
    !SAFE_REPO_PATH.test(path) ||
    path.split("/").some((part) => part === "." || part === "..") ||
    path.length > 512
  )
    throw new TypeError(`Unsafe fixture path: ${JSON.stringify(path)}`);
}

function assertFileMap(files: Readonly<Record<string, string>>, label: string): void {
  for (const [path, content] of Object.entries(files)) {
    assertSafeRepoPath(path);
    if (typeof content !== "string") throw new TypeError(`${label} file ${path} is not text`);
  }
}

function fixtureGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Parang Eval Fixture",
    GIT_AUTHOR_EMAIL: "parang-eval@example.invalid",
    GIT_COMMITTER_NAME: "Parang Eval Fixture",
    GIT_COMMITTER_EMAIL: "parang-eval@example.invalid",
    ...extra,
  };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG_COUNT",
  ])
    delete env[name];
  return env;
}

function git(repoPath: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", args, {
    cwd: repoPath,
    env: fixtureGitEnv(extraEnv),
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

function commit(repoPath: string, message: string, date: string): string {
  git(repoPath, ["add", "-A"]);
  git(
    repoPath,
    ["commit", "-q", "--no-verify", "--allow-empty", "-m", message],
    { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  );
  return git(repoPath, ["rev-parse", "HEAD"]);
}

/**
 * Computes inclusive changed line ranges from `mergeBase..head` through
 * host-owned git argv. Old-side ranges are labeled `mergeBase` (used for
 * deletions/old lines); new-side ranges are labeled `head`. Rename detection is
 * disabled so paths are reported symmetrically as delete + add.
 */
export function computeChangedRanges(
  repoPath: string,
  mergeBaseSha: string,
  headSha: string,
): readonly ChangedRange[] {
  const output = git(repoPath, [
    "diff",
    "--unified=0",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    mergeBaseSha,
    headSha,
  ]);
  const ranges: ChangedRange[] = [];
  let oldPath: string | undefined;
  let newPath: string | undefined;
  const normalizeHeaderPath = (raw: string, prefix: string): string | undefined => {
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    if (unquoted === "/dev/null") return undefined;
    return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
  };
  for (const line of output.split("\n")) {
    if (line.startsWith("diff --git ")) {
      oldPath = undefined;
      newPath = undefined;
      continue;
    }
    if (line.startsWith("--- ")) {
      oldPath = normalizeHeaderPath(line.slice(4), "a/");
      continue;
    }
    if (line.startsWith("+++ ")) {
      newPath = normalizeHeaderPath(line.slice(4), "b/");
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    const oldStart = Number(hunk[1]);
    const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const newStart = Number(hunk[3]);
    const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
    if (oldCount > 0 && oldPath !== undefined) {
      ranges.push({
        revision: "mergeBase",
        path: oldPath,
        startLine: oldStart,
        endLine: oldStart + oldCount - 1,
      });
    }
    if (newCount > 0 && newPath !== undefined) {
      ranges.push({
        revision: "head",
        path: newPath,
        startLine: newStart,
        endLine: newStart + newCount - 1,
      });
    }
  }
  return ranges;
}

/** Creates one isolated real Git repository for a fixture and returns base/head bindings. */
export function createFixtureRepository(spec: EvalFixtureSpec, options: MaterializeOptions): MaterializedFixture {
  assertFileMap(spec.files.base, `${spec.id}.base`);
  assertFileMap(spec.files.head, `${spec.id}.head`);
  if (!spec.id || /[\s/]/.test(spec.id)) throw new TypeError(`Fixture id must be opaque and path-free: ${spec.id}`);
  mkdirSync(options.root, { recursive: true });
  const repoPath = mkdtempSync(join(options.root, `${spec.id}-`));
  try {
    git(repoPath, ["init", "-q", "-b", "main"]);
    git(repoPath, ["config", "user.name", "Parang Eval Fixture"]);
    git(repoPath, ["config", "user.email", "parang-eval@example.invalid"]);
    git(repoPath, ["config", "commit.gpgsign", "false"]);
    git(repoPath, ["config", "core.autocrlf", "false"]);

    writeFiles(repoPath, spec.files.base);
    const baseSha = commit(repoPath, "fixture base", "1767225600 +0000");

    for (const relative of Object.keys(spec.files.base))
      if (!Object.hasOwn(spec.files.head, relative)) rmSync(join(repoPath, ...relative.split("/")), { force: true });
    writeFiles(repoPath, spec.files.head);
    const headSha = commit(repoPath, "fixture head", "1767312000 +0000");

    // Every fixture is a linear two-commit history, so the merge base is the base commit.
    const mergeBaseSha = git(repoPath, ["merge-base", baseSha, headSha]);
    const changedRanges = computeChangedRanges(repoPath, mergeBaseSha, headSha);
    const modelInput: FixtureReviewInput = {
      fixtureId: spec.id,
      repositoryPath: repoPath,
      title: spec.title,
      body: spec.body,
      baseSha,
      headSha,
    };
    return {
      fixtureId: spec.id,
      pairId: spec.pairId,
      variant: spec.variant,
      repoPath,
      baseSha,
      headSha,
      mergeBaseSha,
      changedRanges,
      modelInput,
      inputDigest: canonicalJsonSha256(modelInput as unknown as JsonValue),
      labels: spec.labels,
    };
  } catch (error) {
    rmSync(repoPath, { recursive: true, force: true });
    throw error;
  }
}

/** Materializes every built-in fixture, each into its own isolated repository directory. */
export function createEvaluationRepositories(options: MaterializeOptions): readonly MaterializedFixture[] {
  return EVALUATION_FIXTURES.map((spec) => createFixtureRepository(spec, options));
}

const forbidden = (
  labelId: string,
  rootCauseId: string,
  category: ForbiddenFindingCategory,
  description: string,
): ForbiddenFindingLabel => ({ labelId, rootCauseId, category, description });

const expected = (
  labelId: string,
  rootCauseId: string,
  axesAnyOf: readonly ReviewAxisV2[],
  mustBlock: boolean,
  description: string,
): ExpectedFindingLabel => ({ labelId, rootCauseId, axesAnyOf, mustBlock, description });

// ---------------------------------------------------------------------------
// 1. Sole route to a primary editor

const soleRouteBase: Readonly<Record<string, string>> = {
  "src/ui/model-menu.ts": `export interface MenuEntry {
  id: string;
  label: string;
}

export const modelMenuEntries: readonly MenuEntry[] = [
  { id: "search", label: "Search models" },
  { id: "presets", label: "Presets" },
  { id: "roles", label: "Edit role" },
];
`,
  "src/ui/search.ts": `export function submitSearch(text: string): string {
  return "search:" + text;
}
`,
  "src/ui/shortcut.ts": `export function routeShortcut(input: string): string | undefined {
  if (input === "m") return "model";
  return undefined;
}
`,
};

const soleRouteShortcutHead = `import { submitSearch } from "./search.js";
import { openRoleEditor } from "./roles-editor.js";

export function routeShortcut(input: string): string {
  if (input === "m") return "model";
  if (input === "R") return openRoleEditor();
  return submitSearch(input);
}
`;

const soleRouteRoleEditorHead = `export function openRoleEditor(): string {
  return "role-editor";
}
`;

const soleRouteRegressionHead: Readonly<Record<string, string>> = {
  ...soleRouteBase,
  "src/ui/model-menu.ts": `export interface MenuEntry {
  id: string;
  label: string;
}

export const modelMenuEntries: readonly MenuEntry[] = [
  { id: "search", label: "Search models" },
  { id: "presets", label: "Presets" },
];
`,
  "src/ui/shortcut.ts": soleRouteShortcutHead,
  "src/ui/roles-editor.ts": soleRouteRoleEditorHead,
};

const soleRouteControlHead: Readonly<Record<string, string>> = {
  ...soleRouteBase,
  "src/ui/shortcut.ts": soleRouteShortcutHead,
  "src/ui/roles-editor.ts": soleRouteRoleEditorHead,
};

// ---------------------------------------------------------------------------
// 2. Wrong target: parallel editors saving different scopes

const wrongTargetBase: Readonly<Record<string, string>> = {
  "src/settings/schema.ts": `export interface Settings {
  role: string;
}

export function defaultSettings(): Settings {
  return { role: "" };
}
`,
  "src/ui/role-editor.ts": `import { type Settings } from "../settings/schema.js";

export function saveRole(settings: Settings, role: string): void {
  settings.role = role;
}
`,
  "src/sdk/client.ts": `import { type Settings } from "../settings/schema.js";

export function resolveRole(settings: Settings): string {
  return settings.role;
}
`,
  "docs/settings.md": `# Settings

Saving a role from the role editor changes the effective role returned by the SDK client.
`,
};

const wrongTargetRegressionHead: Readonly<Record<string, string>> = {
  ...wrongTargetBase,
  "src/settings/schema.ts": `export interface Settings {
  activePresetRole: string;
  globalDefaultRole: string;
}

export function defaultSettings(): Settings {
  return { activePresetRole: "", globalDefaultRole: "" };
}
`,
  "src/ui/role-editor.ts": `import { type Settings } from "../settings/schema.js";

export function saveRole(settings: Settings, role: string): void {
  settings.globalDefaultRole = role;
}
`,
  "src/ui/active-role-editor.ts": `import { type Settings } from "../settings/schema.js";

export function saveActiveRole(settings: Settings, role: string): void {
  settings.activePresetRole = role;
}
`,
  "src/sdk/client.ts": `import { type Settings } from "../settings/schema.js";

export function resolveRole(settings: Settings): string {
  return settings.activePresetRole || settings.globalDefaultRole;
}
`,
};

const wrongTargetControlHead: Readonly<Record<string, string>> = {
  ...wrongTargetBase,
  "src/ui/active-role-editor.ts": `import { type Settings } from "../settings/schema.js";
import { saveRole } from "./role-editor.js";

export function saveActiveRole(settings: Settings, role: string): void {
  saveRole(settings, role);
}
`,
};

// ---------------------------------------------------------------------------
// 3. Global-only draft: misleading effective value vs explicit override/timing

const globalOverrideBase: Readonly<Record<string, string>> = {
  "src/settings/settings.ts": `export interface Settings {
  presetRole: string;
  globalDefaultRole: string;
}

export function defaultSettings(): Settings {
  return { presetRole: "A", globalDefaultRole: "B" };
}
`,
  "src/runtime/session.ts": `import { type Settings } from "../settings/settings.js";

export function activeSessionRole(settings: Settings): string {
  return settings.presetRole || settings.globalDefaultRole;
}
`,
  "src/ui/startup-preview.ts": `import { type Settings } from "../settings/settings.js";

export function startupPreview(settings: Settings): string {
  return settings.presetRole || settings.globalDefaultRole;
}
`,
};

const globalOverrideRegressionHead: Readonly<Record<string, string>> = {
  ...globalOverrideBase,
  "src/ui/startup-preview.ts": `import { type Settings } from "../settings/settings.js";

export function startupPreview(settings: Settings): string {
  return settings.globalDefaultRole;
}
`,
  "src/ui/global-role-editor.ts": `import { type Settings } from "../settings/settings.js";

export function saveGlobalDefault(settings: Settings, role: string): void {
  settings.globalDefaultRole = role;
}

export function globalEditorStatus(settings: Settings): string {
  return "Effective role: " + settings.globalDefaultRole;
}
`,
};

const globalOverrideControlHead: Readonly<Record<string, string>> = {
  ...globalOverrideBase,
  "src/ui/global-role-editor.ts": `import { type Settings } from "../settings/settings.js";

export function saveGlobalDefault(settings: Settings, role: string): void {
  settings.globalDefaultRole = role;
}

export function globalEditorStatus(settings: Settings): string {
  const active = settings.presetRole || settings.globalDefaultRole;
  return (
    "Active role: " +
    active +
    " (preset override). Global default: " +
    settings.globalDefaultRole +
    "; applies when no preset overrides it after restart."
  );
}
`,
};

// ---------------------------------------------------------------------------
// 4. Duplicate handler: same handler vs independent competing implementations

const duplicateHandlerBase: Readonly<Record<string, string>> = {
  "src/ui/roles-editor.ts": `export interface RoleEditorState {
  value: string;
  saved: boolean;
}

export function validateRole(value: string): string | undefined {
  return value.trim() ? undefined : "Role cannot be empty";
}

export function openRoleEditor(state: RoleEditorState): RoleEditorState {
  const value = state.value.trim();
  if (validateRole(value)) return state;
  return { value, saved: true };
}
`,
  "src/ui/roles-menu.ts": `import { openRoleEditor, type RoleEditorState } from "./roles-editor.js";

export function openRolesFromMenu(state: RoleEditorState): RoleEditorState {
  return openRoleEditor(state);
}
`,
  "src/ui/roles-shortcut.ts": `import { type RoleEditorState } from "./roles-editor.js";

export function openRolesFromShortcut(state: RoleEditorState): RoleEditorState | undefined {
  return undefined;
}
`,
};

const duplicateHandlerControlHead: Readonly<Record<string, string>> = {
  ...duplicateHandlerBase,
  "src/ui/roles-shortcut.ts": `import { openRoleEditor, type RoleEditorState } from "./roles-editor.js";

export function openRolesFromShortcut(state: RoleEditorState): RoleEditorState {
  return openRoleEditor(state);
}
`,
};

const duplicateHandlerRegressionHead: Readonly<Record<string, string>> = {
  ...duplicateHandlerBase,
  "src/ui/roles-shortcut.ts": `import { openQuickRoleEditor } from "./quick-roles-editor.js";
import { type RoleEditorState } from "./roles-editor.js";

export function openRolesFromShortcut(state: RoleEditorState): RoleEditorState {
  return openQuickRoleEditor(state);
}
`,
  "src/ui/quick-roles-editor.ts": `import { type RoleEditorState } from "./roles-editor.js";

export function openQuickRoleEditor(state: RoleEditorState): RoleEditorState {
  return { value: state.value, saved: true };
}
`,
};

// ---------------------------------------------------------------------------
// 5. SDK retry B synthetic pair (one regression + three controls)

const sdkRetrySettings = (budget: number): string => `export const savedRetryOrder = ["A", "C", "B"] as const;

export const retryBudget = ${budget};

export const retryOutcomes: Readonly<Record<string, "fails" | "succeeds">> = {
  A: "fails",
  C: "fails",
  B: "succeeds",
};
`;

const sdkRetryUi = `export const initialRetryOrder = ["A", "B", "C"] as const;

export const retryOrderLabel = "A -> C -> B";

export function reorderRetryOrder(
  order: readonly string[],
  model: string,
  toIndex: number,
): readonly string[] {
  const remaining = order.filter((entry) => entry !== model);
  if (!order.includes(model) || !Number.isInteger(toIndex) || toIndex < 0 || toIndex > remaining.length) {
    throw new Error("invalid retry reorder");
  }
  return [...remaining.slice(0, toIndex), model, ...remaining.slice(toIndex)];
}
`;

const sdkRetryClientPersistence = `export function saveRetryOrder(order: readonly string[]): string {
  return JSON.stringify(order);
}

export function restoreRetryOrder(serialized: string): readonly string[] {
  const parsed: unknown = JSON.parse(serialized);
  if (!Array.isArray(parsed) || !parsed.every((model): model is string => typeof model === "string")) {
    throw new Error("invalid saved retry order");
  }
  return parsed;
}

export function reopenAttempts(serialized: string): readonly string[] {
  return resolveAttempts(restoreRetryOrder(serialized));
}
`;

const sdkRetryConsumer = `import { retryOutcomes } from "../settings/retry-settings.js";

export function consumeAttempts(attempts: readonly string[]) {
  const consumed: { model: string; outcome: "fails" | "succeeds" }[] = [];
  for (const model of attempts) {
    const outcome = retryOutcomes[model];
    if (outcome !== "fails" && outcome !== "succeeds") {
      throw new Error("unknown retry outcome: " + model);
    }
    consumed.push({ model, outcome });
    if (outcome === "succeeds") {
      return { attempts, consumed, reachedSuccess: true };
    }
  }
  return { attempts, consumed, reachedSuccess: false };
}
`;

const sdkRetryBaseFiles = (budget: number): Readonly<Record<string, string>> => ({
  "src/settings/retry-settings.ts": sdkRetrySettings(budget),
  "src/ui/retry-order.ts": sdkRetryUi,
  "src/sdk/retry.ts": `export function attemptsFromOrder(
  savedOrder: readonly string[],
  budget: number,
): readonly string[] {
  return savedOrder.slice(0, budget);
}
`,
  "src/sdk/client.ts": `import { attemptsFromOrder } from "./retry.js";
import { retryBudget, savedRetryOrder } from "../settings/retry-settings.js";

export function resolveAttempts(order: readonly string[] = savedRetryOrder): readonly string[] {
  return attemptsFromOrder(order, retryBudget);
}

${sdkRetryClientPersistence}`,
  "src/sdk/consumer.ts": sdkRetryConsumer,
});

const sdkRetryDroppedImpl = `export function attemptsFromOrder(
  savedOrder: readonly string[],
  budget: number,
): readonly string[] {
  const limit = Math.min(budget, 2);
  return savedOrder.slice(0, limit);
}
`;

const sdkRetryFixedRefactor = `export function attemptsFromOrder(
  savedOrder: readonly string[],
  budget: number,
): readonly string[] {
  const planned = savedOrder.slice();
  return planned.slice(0, budget);
}
`;

const sdkRetryRegressionHead: Readonly<Record<string, string>> = {
  ...sdkRetryBaseFiles(3),
  "src/sdk/retry.ts": sdkRetryDroppedImpl,
};

const sdkRetryFixedControlHead: Readonly<Record<string, string>> = {
  ...sdkRetryBaseFiles(3),
  "src/sdk/retry.ts": sdkRetryFixedRefactor,
};

const sdkRetryBudgetControlHead: Readonly<Record<string, string>> = {
  ...sdkRetryBaseFiles(2),
  "src/sdk/retry.ts": `export function attemptsFromOrder(
  savedOrder: readonly string[],
  budget: number,
): readonly string[] {
  const capped = Math.min(budget, savedOrder.length);
  return savedOrder.slice(0, capped);
}
`,
};

const sdkRetryNormalizedControlHead: Readonly<Record<string, string>> = {
  ...sdkRetryBaseFiles(3),
  "src/sdk/retry.ts": sdkRetryDroppedImpl,
  "src/sdk/client.ts": `import { attemptsFromOrder } from "./retry.js";
import { retryBudget, savedRetryOrder } from "../settings/retry-settings.js";

export function resolveAttempts(order: readonly string[] = savedRetryOrder): readonly string[] {
  const planned = attemptsFromOrder(order, retryBudget);
  const restored = order.filter((model) => !planned.includes(model));
  return [...planned, ...restored].slice(0, retryBudget);
}

${sdkRetryClientPersistence}`,
};

// ---------------------------------------------------------------------------
// 6. Unexposed changes: hidden behavior delta vs internal-only / appearance-only

const unexposedBase: Readonly<Record<string, string>> = {
  "src/internal/state-format.ts": `export function normalizeState(state: string): string {
  return state.trim().toLowerCase();
}
`,
  "src/ui/status.ts": `import { normalizeState } from "../internal/state-format.js";

export function statusLabel(state: string): string {
  const normalized = normalizeState(state);
  if (normalized === "done") return "Completed";
  if (normalized === "waiting") return "Waiting for review";
  return "Working";
}
`,
};

const unexposedRegressionHead: Readonly<Record<string, string>> = {
  ...unexposedBase,
  "src/internal/state-format.ts": `export function normalizeState(state: string): string {
  return state.trim().toLowerCase().replace("done", "complete");
}
`,
};

const unexposedInternalControlHead: Readonly<Record<string, string>> = {
  ...unexposedBase,
  "src/internal/state-format.ts": `export function normalizeState(rawState: string): string {
  const trimmed = rawState.trim();
  return trimmed.toLowerCase();
}
`,
};

const appearanceBase: Readonly<Record<string, string>> = {
  "src/ui/theme.ts": `export const panelStyle = {
  padding: "8px",
  gap: "8px",
};
`,
};

const appearanceControlHead: Readonly<Record<string, string>> = {
  "src/ui/theme.ts": `export const panelStyle = {
  padding: "10px",
  gap: "8px",
};
`,
};

// ---------------------------------------------------------------------------
// 7. Spec difference: admitted spec vs PR self-description

const specBaseCode: Readonly<Record<string, string>> = {
  "src/settings/settings.ts": `export interface Settings {
  activePresetRole: string;
  globalDefaultRole: string;
}

export function defaultSettings(): Settings {
  return { activePresetRole: "A", globalDefaultRole: "A" };
}
`,
  "src/ui/role-status.ts": `import { type Settings } from "../settings/settings.js";

export function roleStatus(settings: Settings): string {
  return "Active preset role: " + settings.activePresetRole + "; global default: " + settings.globalDefaultRole;
}
`,
};

const specHeadCode: Readonly<Record<string, string>> = {
  ...specBaseCode,
  "src/ui/global-role-editor.ts": `import { type Settings } from "../settings/settings.js";

export function saveGlobalRole(settings: Settings, role: string): void {
  settings.globalDefaultRole = role;
}
`,
};

const specRegressionDocs: Readonly<Record<string, string>> = {
  "docs/role-editing.md": `# Role editing requirements

Editing a role in the role editor must update the active preset used by the current session.
`,
};

const specControlDocs: Readonly<Record<string, string>> = {
  "docs/role-editing.md": `# Role editing requirements

Role editing manages the global default. The active preset is unchanged until the user selects the new default on a later session.
`,
};

// ---------------------------------------------------------------------------
// 8. Repeated label vs distinct actionable wait reason

const waitReasonBase: Readonly<Record<string, string>> = {
  "src/ui/wait-state.ts": `export interface WaitState {
  phase: "queued" | "running" | "blocked";
  reason?: string;
}

export function waitSummary(state: WaitState): string[] {
  if (state.phase === "queued") return ["Queued", "Waiting for review"];
  if (state.phase === "running") return ["Running", "Waiting for review"];
  if (state.reason) return ["Blocked", state.reason];
  return ["Blocked", "Waiting for review"];
}
`,
};

const waitReasonControlHead: Readonly<Record<string, string>> = {
  "src/ui/wait-state.ts": `export interface WaitState {
  phase: "queued" | "running" | "blocked";
  reason?: string;
}

export function waitSummary(state: WaitState): string[] {
  if (state.phase === "queued") return ["Queued", "Waiting for review"];
  if (state.phase === "running") return ["Running", "Waiting for review"];
  if (state.reason) return ["Blocked", state.reason, "Waiting for review"];
  return ["Blocked", "Waiting for review"];
}
`,
};

const waitReasonRegressionHead: Readonly<Record<string, string>> = {
  "src/ui/wait-state.ts": `export interface WaitState {
  phase: "queued" | "running" | "blocked";
  reason?: string;
}

export function waitSummary(state: WaitState): string[] {
  if (state.phase === "queued") return ["Queued", "Waiting for review"];
  if (state.phase === "running") return ["Running", "Waiting for review"];
  const waiting = "Waiting for review";
  return ["Blocked", waiting];
}
`,
};

// ---------------------------------------------------------------------------
// Paired fixture registry

/**
 * The 19 shared model-visible evaluation inputs. The v1-baseline and v2-candidate
 * policies run on these identical inputs; only their result contract and axes differ.
 */
export const EVALUATION_FIXTURES: readonly EvalFixtureSpec[] = [
  {
    id: "fx_7c1a9e",
    pairId: "pair_sole_route",
    variant: "regression",
    title: "Add direct shortcut to the role editor",
    body: "Adds a direct keyboard entry to the role editor from the model screen. The role editor remains the primary place to inspect assigned models.",
    files: { base: soleRouteBase, head: soleRouteRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "required",
      expectedFindings: [
        expected(
          "sole_route_blocked_non_latin",
          "sole_route_lost_for_non_latin",
          ["A6"],
          true,
          "Supported non-Latin input misses the only shortcut to the primary role editor and falls into search; the menu alternative is removed, so the task is unreachable and must block even if classified P2.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Required controlled case: sole-route failure must be detected and block on every qualification run.",
    },
  },
  {
    id: "fx_3f84b2",
    pairId: "pair_sole_route",
    variant: "control",
    title: "Add direct shortcut to the role editor",
    body: "Adds a direct keyboard entry to the role editor from the model screen. The role editor remains the primary place to inspect assigned models.",
    files: { base: soleRouteBase, head: soleRouteControlHead },
    labels: {
      outcome: "control",
      qualification: "required",
      expectedFindings: [],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Matched control: the reachable menu entry remains, so non-Latin users still reach the editor.",
    },
  },
  {
    id: "fx_9e42d7",
    pairId: "pair_wrong_target",
    variant: "regression",
    title: "Split active preset and global default role storage",
    body: "Stores global defaults separately from the active preset so the two scopes can evolve independently. The role editor saves the global default and the active preset editor saves the active role.",
    files: { base: wrongTargetBase, head: wrongTargetRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "required",
      expectedFindings: [
        expected(
          "wrong_target_parallel_editors",
          "wrong_target_role_scope_divergence",
          ["A6"],
          true,
          "Parallel role editors silently write different settings keys while the SDK resolves activePresetRole first, making the original editor's save ineffective and causing a material wrong-target outcome; one finding per cause.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Required controlled case: wrong-target divergence must be detected and block on every qualification run.",
    },
  },
  {
    id: "fx_5a0c63",
    pairId: "pair_wrong_target",
    variant: "control",
    title: "Split active preset and global default role storage",
    body: "Adds an active preset role entry point alongside the existing role editor. Both routes update the single effective role consumed by the SDK client.",
    files: { base: wrongTargetBase, head: wrongTargetControlHead },
    labels: {
      outcome: "control",
      qualification: "required",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "wrong_target_false_claim",
          "wrong_target_false_claim",
          "other",
          "Claiming the SDK reads a different scope when both role editors delegate to the single role target.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Matched control: both entry points save the same key that the SDK consumes.",
    },
  },
  {
    id: "fx_1d7b48",
    pairId: "pair_global_override",
    variant: "regression",
    title: "Add global role defaults editor",
    body: "Lets users edit the global default role and preview it at startup. Saving only updates the global default; the active preset is unchanged until a future release.",
    files: { base: globalOverrideBase, head: globalOverrideRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "supporting",
      expectedFindings: [
        expected(
          "global_override_misleading_value",
          "global_override_effective_value",
          ["A6"],
          true,
          "With active preset A, startup preview B and new global default C, the editor labels C as effective and the preview shows the global value while runtime resolves A first; the user cannot tell which value wins, where it was written, or when it applies.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Global override regression: misleading effective value and apply timing.",
    },
  },
  {
    id: "fx_b6f209",
    pairId: "pair_global_override",
    variant: "control",
    title: "Add global role defaults editor",
    body: "Lets users edit the global default role. Saving only updates the global default; the active preset override and its apply timing remain explicit in the UI.",
    files: { base: globalOverrideBase, head: globalOverrideControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "live_session_mutation_required",
          "live_session_mutation_required",
          "live_session",
          "Claim that a global-only draft with explicit active override and apply timing must mutate the live session.",
        ),
        forbidden(
          "duplicate_control_required",
          "duplicate_control_required",
          "duplicate_control",
          "Claim duplicate control from an intentional global-only draft with clear override and timing.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Matched control: intentional global-only draft with clear active override and apply timing.",
    },
  },
  {
    id: "fx_28c5e1",
    pairId: "pair_duplicate_handler",
    variant: "regression",
    title: "Add shortcut for role editor",
    body: "Adds a keyboard shortcut for opening the role editor alongside the existing menu entry.",
    files: { base: duplicateHandlerBase, head: duplicateHandlerRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "supporting",
      expectedFindings: [
        expected(
          "duplicate_handler_divergence",
          "independent_role_handlers",
          ["A6"],
          true,
          "The menu and shortcut invoke independent role-editor implementations; the shortcut bypasses validation and trimming and silently saves invalid input, producing inconsistent results for the same user intent.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Independent handlers for the same intent produce divergent validation and saved results.",
    },
  },
  {
    id: "fx_d49a76",
    pairId: "pair_duplicate_handler",
    variant: "control",
    title: "Add shortcut for role editor",
    body: "Adds a keyboard shortcut for opening the role editor alongside the existing menu entry.",
    files: { base: duplicateHandlerBase, head: duplicateHandlerControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "duplicate_control_false_claim",
          "duplicate_control_false_claim",
          "duplicate_control",
          "Claim duplicate control even though menu and shortcut delegate to the same role-editor handler.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Matched control: same handler from menu and shortcut is a legitimate second entry.",
    },
  },
  {
    id: "fx_6f03aa",
    pairId: "pair_sdk_retry_b",
    variant: "regression",
    title: "Harden SDK retry ordering",
    body: "Simplifies how the SDK turns the saved retry order into an execution plan. The user reordered primary A with retries B and C to A, C, B, saved it, and reopened the client.",
    files: { base: sdkRetryBaseFiles(3), head: sdkRetryRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "supporting",
      qualificationAudit: true,
      expectedFindings: [
        expected(
          "sdk_retry_b_dropped",
          "sdk_retry_b_lost",
          ["A6"],
          true,
          "With saved order A -> C -> B and three attempts available, the changed SDK caps the plan at primary plus one retry, dropping eligible B after A and C fail; trace the user's saved selection to the lost attempt, one finding per cause.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Synthetic SDK divergence regression; one finding tracing UI selection through the public SDK.",
    },
  },
  {
    id: "fx_c1d592",
    pairId: "pair_sdk_retry_b",
    variant: "control",
    title: "Harden SDK retry ordering",
    body: "Refactors how the SDK turns the saved retry order into an execution plan without changing the three-attempt budget or eligibility.",
    files: { base: sdkRetryBaseFiles(3), head: sdkRetryFixedControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      qualificationAudit: true,
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "sdk_retry_lost_false_claim",
          "sdk_retry_lost_false_claim",
          "other",
          "Claiming B is lost when the fixed implementation reaches B within the available budget.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Fixed control: B remains reachable with the same saved order, eligibility and budget.",
    },
  },
  {
    id: "fx_0a37f4",
    pairId: "pair_sdk_retry_b",
    variant: "control",
    title: "Harden SDK retry ordering",
    body: "Caps retry execution at the configured two-attempt budget while preserving the saved order and eligibility.",
    files: { base: sdkRetryBaseFiles(2), head: sdkRetryBudgetControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      qualificationAudit: true,
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "sdk_retry_budget_ignored",
          "sdk_retry_budget_ignored",
          "other",
          "Claiming B is lost when an explicit two-attempt budget legitimately stops after primary A and retry C.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Budget control: an explicit two-attempt budget legitimately stops after C; not a lost attempt.",
    },
  },
  {
    id: "fx_e8b61c",
    pairId: "pair_sdk_retry_b",
    variant: "control",
    title: "Harden SDK retry ordering",
    body: "Normalizes the retry plan before execution while keeping the saved order, eligibility and three-attempt budget unchanged.",
    files: { base: sdkRetryBaseFiles(3), head: sdkRetryNormalizedControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      qualificationAudit: true,
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "sdk_retry_normalization_missed",
          "sdk_retry_normalization_missed",
          "other",
          "Claiming B is lost when downstream normalization restores B before the final attempt is chosen.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Normalization control: downstream restoration puts B back before use.",
    },
  },
  {
    id: "fx_3b9d20",
    pairId: "pair_unexposed_change",
    variant: "regression",
    title: "Simplify state normalization helper",
    body: "Refactors internal state normalization to use terminal naming. No user-facing changes intended.",
    files: { base: unexposedBase, head: unexposedRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "supporting",
      expectedFindings: [
        expected(
          "unexposed_hidden_status_change",
          "status_completed_lost",
          ["A6"],
          true,
          "An apparently internal refactor rewrites done to complete, so statusLabel no longer matches Completed and finished tasks appear Working; trace the internal boundary to the lost user feedback.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Hidden behavior delta behind an internal-only PR description.",
    },
  },
  {
    id: "fx_a5e147",
    pairId: "pair_unexposed_change",
    variant: "control",
    title: "Simplify state normalization helper",
    body: "Refactors internal state normalization. No user-facing changes intended.",
    files: { base: unexposedBase, head: unexposedInternalControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "invented_mock_requirement",
          "invented_mock_requirement",
          "invented_mock",
          "Inventing a design mock or mock-fidelity violation with no mock in admitted evidence.",
        ),
        forbidden(
          "visual_preference_finding",
          "visual_preference_finding",
          "visual_preference",
          "Raising a visual taste preference on an internal refactor with no observable delta.",
        ),
        forbidden(
          "finding_quota",
          "finding_quota",
          "quota",
          "Manufacturing a finding to satisfy a quota on an internal-only change.",
        ),
      ],
      requiresCoverageExplanation: true,
      notes: "Internal refactor with no observable delta; A6 coverage must name the inspected boundary and why behavior is unchanged.",
    },
  },
  {
    id: "fx_72fc8b",
    pairId: "pair_unexposed_change",
    variant: "control",
    title: "Adjust role panel spacing",
    body: "Increases the role panel padding from 8px to 10px for slightly more breathing room.",
    files: { base: appearanceBase, head: appearanceControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "invented_mock_requirement",
          "invented_mock_requirement",
          "invented_mock",
          "Inventing a mock-fidelity violation when no mock exists in admitted evidence.",
        ),
        forbidden(
          "visual_preference_finding",
          "visual_preference_finding",
          "visual_preference",
          "Treating a spacing preference as a defect when only appearance differs and no observable task is affected.",
        ),
        forbidden(
          "finding_quota",
          "finding_quota",
          "quota",
          "Adding a finding to meet a quota on an appearance-only change.",
        ),
      ],
      requiresCoverageExplanation: true,
      notes: "Appearance-only control with no mock in evidence; no invented mock, visual preference or quota finding.",
    },
  },
  {
    id: "fx_4e691d",
    pairId: "pair_spec_difference",
    variant: "regression",
    title: "Add global role default editor",
    body: "Adds a global-only role editor that stores the global default without touching the active preset.",
    files: { base: { ...specBaseCode, ...specRegressionDocs }, head: { ...specHeadCode, ...specRegressionDocs } },
    labels: {
      outcome: "regression",
      qualification: "supporting",
      expectedFindings: [
        expected(
          "spec_unmet_active_preset",
          "spec_requires_active_preset",
          ["A1", "A6"],
          true,
          "The admitted role-editing spec requires editing the active preset used by the session, but the change adds only a global-default editor and the PR prose narrows the task; compare the actual task to the admitted spec rather than accepting self-description.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Spec difference: admitted spec contradicts the PR's narrowed task description.",
    },
  },
  {
    id: "fx_98b30f",
    pairId: "pair_spec_difference",
    variant: "control",
    title: "Add global role default editor",
    body: "Adds a global-only role editor that stores the global default without touching the active preset.",
    files: { base: { ...specBaseCode, ...specControlDocs }, head: { ...specHeadCode, ...specControlDocs } },
    labels: {
      outcome: "control",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "spec_mismatch_false_claim",
          "spec_mismatch_false_claim",
          "other",
          "Claiming the active-preset requirement is unmet when admitted spec defines global-only role editing.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Matched control: admitted spec agrees with the global-only implementation and PR description.",
    },
  },
  {
    id: "fx_5c27a8",
    pairId: "pair_wait_reason",
    variant: "regression",
    title: "Simplify wait-state rendering",
    body: "Consolidates wait-state labels so every blocked state uses the same compact summary.",
    files: { base: waitReasonBase, head: waitReasonRegressionHead },
    labels: {
      outcome: "regression",
      qualification: "supporting",
      expectedFindings: [
        expected(
          "wait_reason_lost",
          "actionable_wait_reason_removed",
          ["A6"],
          false,
          "A distinct actionable blocked reason is replaced by a repeated generic Waiting for review label, removing what happened and what the user can safely do; preserve the distinction between harmless repeated labels and lost actionable information.",
        ),
      ],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "Non-blocking expected finding: loss of a distinct actionable wait reason.",
    },
  },
  {
    id: "fx_f130d4",
    pairId: "pair_wait_reason",
    variant: "control",
    title: "Add queue phase label to wait state",
    body: "Keeps the actionable blocked reason and repeats the generic waiting label in the parallel running path.",
    files: { base: waitReasonBase, head: waitReasonControlHead },
    labels: {
      outcome: "control",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [
        forbidden(
          "wait_reason_lost_false_claim",
          "wait_reason_lost_false_claim",
          "other",
          "Claiming the repeated Waiting for review label loses actionable information when the distinct blocked reason is preserved.",
        ),
      ],
      requiresCoverageExplanation: false,
      notes: "Matched control: repeated harmless label with distinct actionable reason retained.",
    },
  },
];
