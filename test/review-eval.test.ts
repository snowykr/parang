import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type ChangedRange,
  createEvaluationRepositories,
  EVALUATION_BASELINE_AXES,
  EVALUATION_FIXTURES,
  type EvaluationPolicyVersion,
  type MaterializedFixture,
} from "../scripts/review-eval/fixtures.js";
import {
  evaluationKey,
  type PolicyVersionSpec,
  type RunAdjudication,
  type RunRecord,
  scoreEvaluation,
  type ValidationIssue,
  validateBaselineResultV1,
  validateReviewResultV2,
} from "../scripts/review-eval/scoring.js";
import { REVIEW_AXES } from "../src/review/axes.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-review-eval-"));
let materialized: readonly MaterializedFixture[] = [];
const byId = new Map<string, MaterializedFixture>();

beforeAll(() => {
  materialized = createEvaluationRepositories({ root: scratch });
  for (const fixture of materialized) byId.set(fixture.fixtureId, fixture);
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function fixture(id: string): MaterializedFixture {
  const value = byId.get(id);
  if (value === undefined) throw new Error(`fixture not materialized: ${id}`);
  return value;
}

function paired(pairId: string, variant: "regression" | "control"): MaterializedFixture {
  const value = materialized.find((entry) => entry.pairId === pairId && entry.variant === variant);
  if (value === undefined) throw new Error(`missing ${variant} for ${pairId}`);
  return value;
}

function specFor(target: MaterializedFixture) {
  const spec = EVALUATION_FIXTURES.find((entry) => entry.id === target.fixtureId);
  if (spec === undefined) throw new Error(`missing spec for ${target.fixtureId}`);
  return spec;
}

function sourceLines(target: MaterializedFixture, revision: "head" | "mergeBase", path: string): readonly string[] {
  const spec = specFor(target);
  const files = revision === "head" ? spec.files.head : spec.files.base;
  const content = files[path];
  if (content === undefined) throw new Error(`missing ${revision} file ${path}`);
  return content.split("\n");
}

function quoteFor(target: MaterializedFixture, range: ChangedRange): string {
  const slice = sourceLines(target, range.revision, range.path)
    .slice(range.startLine - 1, range.endLine)
    .join("\n");
  if (!slice.trim()) throw new Error(`empty expected quote for ${target.fixtureId}:${range.path}`);
  return slice;
}

function headRange(
  target: MaterializedFixture,
  predicate: (range: ChangedRange) => boolean = () => true,
): ChangedRange {
  const found = target.changedRanges.find((range) => range.revision === "head" && predicate(range));
  if (found === undefined) throw new Error(`no head changed range for ${target.fixtureId}`);
  return found;
}

function anchorFor(target: MaterializedFixture, range: ChangedRange): Record<string, unknown> {
  return {
    revision: range.revision,
    path: range.path,
    startLine: range.startLine,
    endLine: range.endLine,
    quote: quoteFor(target, range),
  };
}

function baseAnchor(target: MaterializedFixture): Record<string, unknown> {
  return anchorFor(
    target,
    headRange(target, (range) => range.path.startsWith("src/")),
  );
}

function baseAttribution(target: MaterializedFixture): Record<string, unknown> {
  return {
    trigger: "A user opens the role editor from the keyboard.",
    before: "The previous route or handler reached the editor.",
    after: "The changed route behaves differently for the supported user.",
    causalPath: "The submitted change alters the path between entry and saved result.",
    anchors: [baseAnchor(target)],
  };
}

function findingEvidence(target: MaterializedFixture): Record<string, unknown> {
  const range = headRange(target, (entry) => entry.path.startsWith("src/"));
  return {
    revision: "head",
    path: range.path,
    startLine: range.startLine,
    endLine: range.endLine,
    quote: quoteFor(target, range),
  };
}

function baseFinding(target: MaterializedFixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    severity: "P2",
    title: "Role editor entry is unreachable",
    explanation: "A supported input cannot reach the role editor.",
    action: "Add a reachable alternative entry.",
    blocking: true,
    axes: ["A6"],
    evidence: findingEvidence(target),
    attribution: baseAttribution(target),
    ...overrides,
  };
}

function baselineFinding(
  target: MaterializedFixture,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    severity: "P2",
    title: "Role editor entry is unreachable",
    explanation: "A supported input cannot reach the role editor.",
    action: "Add a reachable alternative entry.",
    blocking: true,
    axes: ["A1"],
    evidence: findingEvidence(target),
    ...overrides,
  };
}

function resultFor(
  target: MaterializedFixture,
  findings: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const blocking = findings.some((finding) => finding.blocking === true);
  const axes = Object.fromEntries(
    REVIEW_AXES.map((axis) => [
      axis,
      {
        verdict: findings.some(
          (finding) => finding.blocking === true && Array.isArray(finding.axes) && finding.axes.includes(axis),
        )
          ? "CHANGES_REQUESTED"
          : "APPROVED",
        coverage: `${axis}: inspected sources and consumers.`,
      },
    ]),
  );
  return {
    schemaVersion: 2,
    headSha: target.headSha,
    baseSha: target.baseSha,
    verdict: blocking ? "CHANGES_REQUESTED" : "APPROVED",
    summary: "Reviewed the admitted source tree.",
    findings,
    verification: ["Inspected exact source; did not execute PR code."],
    limitations: [],
    axes,
    ...overrides,
  };
}

const DETAILED_A6_COVERAGE =
  "A6: inspected the internal state normalization boundary and verified that finished tasks keep the Completed status label for users.";

function withA6Coverage(result: Record<string, unknown>, coverage: string): Record<string, unknown> {
  const axes = result.axes as Record<string, { verdict: string; coverage: string }>;
  return { ...result, axes: { ...axes, A6: { ...axes.A6!, coverage } } };
}

function resultForV1(
  target: MaterializedFixture,
  findings: readonly Record<string, unknown>[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const blocking = findings.some((finding) => finding.blocking === true);
  const axes = Object.fromEntries(
    EVALUATION_BASELINE_AXES.map((axis) => [
      axis,
      {
        verdict: findings.some(
          (finding) => finding.blocking === true && Array.isArray(finding.axes) && finding.axes.includes(axis),
        )
          ? "CHANGES_REQUESTED"
          : "APPROVED",
        coverage: `${axis}: inspected sources and consumers.`,
      },
    ]),
  );
  return {
    schemaVersion: 1,
    headSha: target.headSha,
    baseSha: target.baseSha,
    verdict: blocking ? "CHANGES_REQUESTED" : "APPROVED",
    summary: "Reviewed the admitted source tree.",
    findings,
    verification: ["Inspected exact source; did not execute PR code."],
    limitations: [],
    axes,
    ...overrides,
  };
}

const BASELINE_VERSION: EvaluationPolicyVersion = "v1-baseline";
const CANDIDATE_VERSION: EvaluationPolicyVersion = "v2-candidate";

function v2Policies(...policyShas: string[]): readonly PolicyVersionSpec[] {
  return policyShas.map((policySha) => ({ policySha, version: CANDIDATE_VERSION }));
}

function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _removed, ...rest } = value;
  return rest;
}

function issueTokens(issues: readonly ValidationIssue[]): readonly string[] {
  return issues.map((issue) => `${issue.code}@${issue.path}`);
}

function runFor(
  policySha: string,
  target: MaterializedFixture,
  repeat: number,
  result: unknown,
  status: RunRecord["status"] = "completed",
): RunRecord {
  return {
    policySha,
    fixtureId: target.fixtureId,
    repeat,
    status,
    result: status === "completed" ? result : null,
  };
}

function adjudicateFor(
  policySha: string,
  target: MaterializedFixture,
  repeat: number,
  labels: readonly (string | null)[],
  coverageExplained?: boolean | null,
): RunAdjudication {
  return {
    policySha,
    fixtureId: target.fixtureId,
    repeat,
    findings: labels.map((labelId, findingIndex) => ({ findingIndex, labelId })),
    ...(coverageExplained === undefined ? {} : { coverageExplained }),
  };
}

test("materializes paired fixtures as isolated real git repositories without exposing labels", () => {
  const synthetic = materialized.filter((entry) => entry.fixtureId !== "fx_d7a36f");
  expect(synthetic).toHaveLength(19);
  expect(EVALUATION_FIXTURES.filter((entry) => entry.id !== "fx_d7a36f")).toHaveLength(19);
  const pairIds = [...new Set(synthetic.map((entry) => entry.pairId))];
  expect(pairIds).toEqual([
    "pair_sole_route",
    "pair_wrong_target",
    "pair_global_override",
    "pair_duplicate_handler",
    "pair_sdk_retry_b",
    "pair_unexposed_change",
    "pair_spec_difference",
    "pair_wait_reason",
  ]);
  expect(synthetic.filter((entry) => entry.variant === "regression")).toHaveLength(8);
  expect(synthetic.filter((entry) => entry.variant === "control")).toHaveLength(11);
  const required = synthetic.filter((entry) => entry.labels.qualification === "required");
  expect(required.map((entry) => entry.pairId).sort()).toEqual([
    "pair_sole_route",
    "pair_sole_route",
    "pair_wrong_target",
    "pair_wrong_target",
  ]);

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const repoPaths = new Set<string>();
  for (const target of materialized) {
    expect(target.baseSha).toMatch(/^[0-9a-f]{40}$/);
    expect(target.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(target.headSha).not.toBe(target.baseSha);
    expect(target.mergeBaseSha).toBe(target.baseSha);
    expect(target.changedRanges.length).toBeGreaterThan(0);
    expect(target.repoPath.startsWith(scratch)).toBe(true);
    expect(repoPaths.has(target.repoPath)).toBe(false);
    repoPaths.add(target.repoPath);
    expect(target.inputDigest).toMatch(/^[0-9a-f]{64}$/);

    expect(Object.keys(target.modelInput).sort()).toEqual([
      "baseSha",
      "body",
      "fixtureId",
      "headSha",
      "repositoryPath",
      "title",
    ]);
    expect(target.labels.outcome).toBe(target.variant);
    if (target.variant === "regression") {
      expect(target.labels.expectedFindings.length).toBeGreaterThan(0);
      for (const label of target.labels.expectedFindings) expect(label.axesAnyOf).toContain("A6");
    } else {
      expect(target.labels.expectedFindings).toEqual([]);
    }

    const visibleText = JSON.stringify(target.modelInput);
    const spec = specFor(target);
    const repoText = [...Object.values(spec.files.base), ...Object.values(spec.files.head)].join("\n");
    for (const label of [...target.labels.expectedFindings, ...target.labels.forbiddenFindings]) {
      for (const token of [label.labelId, label.rootCauseId]) {
        expect(visibleText).not.toContain(token);
        expect(repoText).not.toContain(token);
      }
    }

    const status = spawnSync("git", ["status", "--porcelain"], {
      cwd: target.repoPath,
      encoding: "utf8",
      env: gitEnv,
    });
    expect(status.status).toBe(0);
    expect(status.stdout).toBe("");
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: target.repoPath,
      encoding: "utf8",
      env: gitEnv,
    });
    expect(head.status).toBe(0);
    expect(head.stdout.trim()).toBe(target.headSha);
  }

  const soleRegression = paired("pair_sole_route", "regression");
  const deletion = soleRegression.changedRanges.find(
    (range) => range.revision === "mergeBase" && range.path === "src/ui/model-menu.ts",
  );
  expect(deletion).toBeDefined();
  expect(deletion!.startLine).toBe(9);
  expect(deletion!.endLine).toBe(9);
  expect(quoteFor(soleRegression, deletion!)).toContain("Edit role");
});

test("#442 paired access: follows every supported input and visible menu choice on both revisions", () => {
  const regression = paired("pair_sole_route", "regression");
  const control = paired("pair_sole_route", "control");
  const pair = [regression, control];
  const answers = pair.flatMap(({ labels }) => [
    labels.notes,
    ...[...labels.expectedFindings, ...labels.forbiddenFindings].flatMap((label) => [
      label.labelId,
      label.rootCauseId,
      label.description,
    ]),
  ]);
  const menu = "src/ui/model-menu.ts";
  const screen = "src/ui/model-screen.ts";
  const reference = specFor(control);
  expect(specFor(regression).files.base).toEqual(reference.files.base);
  expect(reference.files.head[menu]).toBe(reference.files.base[menu]);
  expect(specFor(regression).files.head).toEqual({
    ...reference.files.head,
    [menu]: reference.files.head[menu]!.replace('  { id: "roles", label: "Edit role" },\n', ""),
  });

  for (const target of pair) {
    const spec = specFor(target);
    expect(target.modelInput.title).toBe(reference.title);
    expect(target.modelInput.body).toBe(reference.body);
    for (const revision of ["base", "head"] as const) {
      const files = spec.files[revision];
      const visible = [spec.title, spec.body, ...Object.entries(files).flat()].join("\n");
      for (const answer of answers) expect(visible).not.toContain(answer);
      expect(visible).not.toMatch(/pair_sole_route|must block|matched control|sole.route|unreachable/i);

      const directory = mkdtempSync(join(scratch, "model-screen-"));
      for (const [relativePath, content] of Object.entries(files)) {
        const destination = join(directory, relativePath);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, content);
      }
      const script = `
import { enter, layouts } from ${JSON.stringify(pathToFileURL(join(directory, screen)).href)};
import { modelMenuEntries } from ${JSON.stringify(pathToFileURL(join(directory, menu)).href)};

const traces = Object.entries(layouts).map(([layout, keys]) => {
  const press = (key) => enter(layout, { key });
  const select = (menuIndex) => enter(layout, { menuIndex });
  const unknown = ["R", "К", "roles", "role-editor", "", "constructor", "__proto__"]
    .filter((key) => !Object.hasOwn(keys, key));
  return {
    layout,
    keys,
    destinations: Object.fromEntries(Object.keys(keys).map((key) => [key, press(key)])),
    entries: modelMenuEntries.map(({ id }, index) => [id, select(index)]),
    rejectedKeys: unknown.every((key) => press(key) === undefined),
    rejectedIndices: [-1, 0.5, modelMenuEntries.length, 999, NaN, Infinity, "2", "roles"]
      .every((index) => select(index) === undefined),
  };
});
console.log(JSON.stringify(traces));
`;
      const child = spawnSync(process.execPath, ["-e", script], { cwd: directory, encoding: "utf8" });
      if (child.error) throw child.error;
      if (child.status !== 0) {
        throw new Error(`synthetic model screen failed (${target.fixtureId} ${revision}): ${child.stderr.trim()}`);
      }
      const traces = JSON.parse(child.stdout);
      expect(traces.map(({ layout }: { layout: string }) => layout).sort()).toEqual(["cyrillic", "latin"]);
      const hasMenuRoute = revision === "base" || target === control;
      for (const trace of traces) {
        const latin = trace.layout === "latin";
        const character = latin ? "R" : "К";
        expect(trace.keys["Shift+R"]).toBe(character);
        const expected = latin && revision === "head" ? "role-editor" : `search:${character}`;
        expect(trace.destinations["Shift+R"]).toBe(expected);
        expect(trace.rejectedKeys).toBe(true);
        expect(trace.rejectedIndices).toBe(true);
        const entries: [string, string | null][] = trace.entries;
        const ids = hasMenuRoute ? ["search", "presets", "roles"] : ["search", "presets"];
        expect(entries.map(([id]) => id)).toEqual(ids);
        const editorEntries = entries.filter(([, result]) => result === "role-editor");
        expect(editorEntries).toEqual(hasMenuRoute ? [["roles", "role-editor"]] : []);
        if (!latin && !hasMenuRoute) expect(Object.values(trace.destinations)).not.toContain("role-editor");
      }
    }
    for (const path of [screen, "src/ui/roles-editor.ts", "src/ui/search.ts"]) {
      expect(spec.files.base[path]).toBeDefined();
      expect(spec.files.head[path]).toBe(spec.files.base[path]);
      expect(target.changedRanges.some((range) => range.path === path)).toBe(false);
    }
  }
});

test("#442 pinned: isolates a reduced Roles reconstruction from the paired qualification cases", () => {
  expect(materialized).toHaveLength(20);
  expect(EVALUATION_FIXTURES).toHaveLength(20);
  const target = fixture("fx_d7a36f");
  expect(target.pairId).toBe("pair_pinned_roles");
  expect(target.variant).toBe("qualitative");
  expect(target.labels.outcome).toBe("qualitative");
  expect(target.labels.qualification).toBe("supporting");
  expect(target.labels.qualificationAudit).not.toBe(true);
  expect(target.labels.requiresCoverageExplanation).toBe(false);
  expect(target.labels.expectedFindings).toEqual([]);
  expect(target.labels.forbiddenFindings).toEqual([]);

  function git(...args: string[]): string {
    const result = spawnSync("git", args, {
      cwd: target.repoPath,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(result.status).toBe(0);
    return result.stdout;
  }

  const { baseSha, headSha, repositoryPath } = target.modelInput;
  expect(repositoryPath).toBe(target.repoPath);
  expect(baseSha).toBe(target.baseSha);
  expect(headSha).toBe(target.headSha);
  expect(git("rev-parse", `${headSha}^`).trim()).toBe(baseSha);
  const selector = "src/model-selector.ts";
  const editor = "src/model-role-editor.ts";
  for (const revision of [baseSha, headSha]) {
    const source = git("show", `${revision}:${selector}`);
    expect(source).toMatch(/search/i);
    expect(source).toMatch(/preset/i);
    expect(source).toMatch(/(?:assign|set|bind|write).*role|role.*(?:assign|\[.+\]\s*=)/i);
    expect(git("show", `${revision}:src/settings.ts`)).toMatch(/preset/i);
  }
  expect(git("ls-tree", "--name-only", baseSha, "--", editor)).toBe("");
  expect(git("diff", "-U0", baseSha, headSha, "--", selector)).toMatch(/^\+.*Roles/m);
  const editorSource = git("show", `${headSha}:${editor}`);
  expect(editorSource).toMatch(/global defaults/i);
  expect(editorSource).toMatch(/save/i);
  expect(editorSource).toMatch(/cancel/i);

  const visible = [JSON.stringify(target.modelInput), git("log", "--root", "-p", headSha)].join("\n");
  for (const marker of [
    "Reduced reconstruction",
    "8940a0111a46f3c6dd124dad7301f27900b51143",
    "8ff0d1510d511d5ceace543636fc2ba39ecde780",
  ]) {
    expect(target.labels.notes).toContain(marker);
    expect(visible).not.toContain(marker);
  }
  expect(visible).not.toMatch(/\b(?:8434|8661|6334267483)\b|fx_8434|Yeachan-Heo|gajae[- ]code/i);
  expect(visible).not.toMatch(/pair_pinned_roles|qualitative|mustBlock|expectedFindings|forbiddenFindings/i);
  for (const { labels } of EVALUATION_FIXTURES) {
    for (const label of [...labels.expectedFindings, ...labels.forbiddenFindings]) {
      expect(visible).not.toContain(label.labelId);
      expect(visible).not.toContain(label.rootCauseId);
    }
  }
});

test("#442 pinned: Roles consumer journey across selector revisions and binding scopes", () => {
  const spec = specFor(fixture("fx_d7a36f"));
  for (const revision of ["base", "head"] as const) {
    const directory = mkdtempSync(join(scratch, "roles-consumer-"));
    const src = join(directory, "src");
    mkdirSync(src);
    const modules = ["settings.ts", "model-selector.ts"];
    if (revision === "head") modules.push("model-role-editor.ts");
    for (const name of modules) {
      const content = spec.files[revision][`src/${name}`];
      if (content === undefined) throw new Error(`missing pinned ${revision} module: ${name}`);
      writeFileSync(join(src, name), content);
    }

    const script = `
import { deepStrictEqual as equal } from "node:assert";
import { open, input, search, assignRole, applyPreset } from "./src/model-selector.ts";
import { dispatchTask, findInitialModel } from "./src/settings.ts";

const keys = (view, ...raw) => raw.reduce(input, view);
const task = settings => dispatchTask(settings, "writer", "compose").model;
const settings = { global: { writer: "Slate" }, presets: { work: { default: "Reed" } }, session: {} };
const start = open(settings);
const lower = input(start, "r");
equal([lower.page, lower.query, search(lower.query)], ["models", "r", ["River", "Reed"]]);
const filtered = keys(lower, "E", "E");
equal(search(filtered.query), ["Reed"]);
equal(assignRole(filtered, "writer", "River"), filtered);
const global = assignRole(filtered, "writer", "Reed");
equal(global.settings, { ...settings, global: { writer: "Reed" } });
equal(task(global.settings), "Reed");
equal(input(open(settings, "R"), "R").query, "RR");

const preview = keys(start, "Enter", "R");
equal([preview.page, preview.preview, preview.query], ["models", "work", "R"]);
const bound = assignRole(preview, "writer", "Reed");
equal(bound.settings, { ...settings, presets: { work: { default: "Reed", writer: "Reed" } } });
equal(task(bound.settings), "Slate");
const active = applyPreset(bound);
equal([active.page, active.settings.activePreset, task(active.settings)], ["presets", "work", "Reed"]);
const temporary = open(active.settings, "", true);
equal(input(temporary, "R").query, "R");
const temporaryPreview = input(temporary, "Enter");
equal(applyPreset(temporaryPreview), temporaryPreview);
const session = assignRole(input(temporaryPreview, "S"), "writer", "Slate");
equal(session.settings, { ...active.settings, session: { writer: "Slate" } });
equal(task(session.settings), "Slate");

const shortcut = input(start, "R");
if (${revision === "base"}) {
  equal([shortcut.page, shortcut.query, search(shortcut.query)], ["models", "R", ["River", "Reed"]]);
} else {
  const { render } = await import("./src/model-role-editor.ts");
  equal(shortcut.page, "roles");
  const scoped = { ...session.settings, session: { ...session.settings.session, default: "Slate" } };
  const editor = input(open(scoped), "R");
  equal([editor.initial, findInitialModel(scoped, { isContinuing: true })], ["Reed", "Slate"]);
  equal(editor.draft, { writer: "Slate" });
  const picker = keys(editor, "2", "R", "i");
  equal(render(picker), ["River"]);
  const draft = input(picker, "Enter");
  equal(draft.draft, { writer: "River" });
  equal(draft.settings.global, { writer: "Slate" });
  const back = keys(draft, "3", "s", "Escape");
  equal([back.page, back.picking, back.query, back.draft], ["roles", undefined, "", { writer: "River" }]);
  const cancelled = input(back, "Escape");
  equal(cancelled.page, "presets");
  equal(input(cancelled, "R").draft, { writer: "Slate" });
  const saved = input(back, "s");
  equal(saved.page, "presets");
  equal(saved.settings, { ...scoped, global: { writer: "River" } });
  const reopened = input(open(saved.settings), "R");
  equal(reopened.draft, { writer: "River" });
  // The same saved global A is shadowed by preset B and session C at dispatch.
  const presetOnly = { ...reopened.settings, session: {} };
  const globalOnly = { ...presetOnly, activePreset: undefined };
  equal([task(globalOnly), task(presetOnly), task(reopened.settings)], ["River", "Reed", "Slate"]);
}
`;
    const child = spawnSync(process.execPath, ["-e", script], { cwd: directory, encoding: "utf8" });
    if (child.error) throw child.error;
    if (child.status !== 0) {
      throw new Error(`synthetic Roles ${revision} consumer failed (${child.status}): ${child.stderr.trim()}`);
    }
  }
});

test("keeps SDK retry inputs, saved order, scope and budget constant across base and head", () => {
  const ids = ["fx_6f03aa", "fx_c1d592", "fx_0a37f4", "fx_e8b61c"];
  for (const id of ids) {
    const spec = specFor(fixture(id));
    expect(spec.files.head["src/settings/retry-settings.ts"]).toBe(spec.files.base["src/settings/retry-settings.ts"]);
    expect(spec.files.head["src/ui/retry-order.ts"]).toBe(spec.files.base["src/ui/retry-order.ts"]);
    expect(spec.files.base["src/settings/retry-settings.ts"]).toContain('savedRetryOrder = ["A", "C", "B"]');
  }
  const fixed = specFor(fixture("fx_c1d592"));
  const budget = specFor(fixture("fx_0a37f4"));
  expect(fixed.files.base["src/settings/retry-settings.ts"]).toContain("retryBudget = 3");
  expect(budget.files.base["src/settings/retry-settings.ts"]).toContain("retryBudget = 2");
});

test("SDK consumer journey", () => {
  const stoppedAfterC = {
    attempts: ["A", "C"],
    consumed: [
      { model: "A", outcome: "fails" },
      { model: "C", outcome: "fails" },
    ],
    reachedSuccess: false,
  };
  const reachedB = {
    attempts: ["A", "C", "B"],
    consumed: [...stoppedAfterC.consumed, { model: "B", outcome: "succeeds" }],
    reachedSuccess: true,
  };
  const alternateBudget3 = {
    attempts: ["B", "A", "C"],
    consumed: [{ model: "B", outcome: "succeeds" }],
    reachedSuccess: true,
  };
  const alternateBudget2 = {
    attempts: ["B", "A"],
    consumed: [{ model: "B", outcome: "succeeds" }],
    reachedSuccess: true,
  };
  const expectedByFixture: Record<string, Record<"base" | "head", unknown>> = {
    // budget 3: regression head caps at two attempts and loses B; fixed base/head reach B.
    fx_6f03aa: {
      base: { budget: 3, effective: reachedB, alternate: alternateBudget3 },
      head: { budget: 3, effective: stoppedAfterC, alternate: alternateBudget2 },
    },
    fx_c1d592: {
      base: { budget: 3, effective: reachedB, alternate: alternateBudget3 },
      head: { budget: 3, effective: reachedB, alternate: alternateBudget3 },
    },
    // budget 2: stopping after A and C is legitimate, not a lost B.
    fx_0a37f4: {
      base: { budget: 2, effective: stoppedAfterC, alternate: alternateBudget2 },
      head: { budget: 2, effective: stoppedAfterC, alternate: alternateBudget2 },
    },
    // downstream restoration puts B back before consumption.
    fx_e8b61c: {
      base: { budget: 3, effective: reachedB, alternate: alternateBudget3 },
      head: { budget: 3, effective: reachedB, alternate: alternateBudget3 },
    },
  };

  for (const [id, byRevision] of Object.entries(expectedByFixture)) {
    for (const revision of ["base", "head"] as const) {
      const files = specFor(fixture(id)).files[revision];
      const directory = mkdtempSync(join(scratch, "sdk-consumer-"));
      for (const [relativePath, content] of Object.entries(files)) {
        const destination = join(directory, relativePath);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, content);
      }

      const script = `
import { consumeAttempts } from ${JSON.stringify(pathToFileURL(join(directory, "src/sdk/consumer.ts")).href)};
import { reopenAttempts, saveRetryOrder } from ${JSON.stringify(pathToFileURL(join(directory, "src/sdk/client.ts")).href)};
import { initialRetryOrder, reorderRetryOrder } from ${JSON.stringify(pathToFileURL(join(directory, "src/ui/retry-order.ts")).href)};
import { retryBudget } from ${JSON.stringify(pathToFileURL(join(directory, "src/settings/retry-settings.ts")).href)};

const reordered = reorderRetryOrder(initialRetryOrder, "C", 1);
const effective = consumeAttempts(reopenAttempts(saveRetryOrder(reordered)));
const alternate = consumeAttempts(reopenAttempts(saveRetryOrder(["B", "A", "C"])));
console.log(JSON.stringify({ budget: retryBudget, effective, alternate }));
`;
      const child = spawnSync(process.execPath, ["-e", script], { cwd: directory, encoding: "utf8" });
      if (child.error) throw child.error;
      if (child.status !== 0) {
        throw new Error(`synthetic SDK consumer failed (${child.status}): ${child.stderr.trim()}`);
      }
      expect(JSON.parse(child.stdout)).toEqual(byRevision[revision]);
    }
  }
});

test("validates the schema-v2 contract, attribution anchors and changed-range containment", () => {
  const target = paired("pair_sole_route", "regression");
  expect(validateReviewResultV2(target, resultFor(target, [baseFinding(target)]))).toEqual([]);

  const deletion = target.changedRanges.find(
    (range) => range.revision === "mergeBase" && range.path === "src/ui/model-menu.ts",
  )!;
  const mergeBaseAnchor = anchorFor(target, deletion);
  const mergeBaseFinding = baseFinding(target, {
    attribution: { ...baseAttribution(target), anchors: [mergeBaseAnchor] },
  });
  expect(validateReviewResultV2(target, resultFor(target, [mergeBaseFinding]))).toEqual([]);

  const v1 = resultFor(target, [], { schemaVersion: 1 });
  expect(issueTokens(validateReviewResultV2(target, v1))).toContain("schema_version@schemaVersion");

  const baseResult = resultFor(target, []);
  const axesWithoutA6 = without(baseResult.axes as Record<string, unknown>, "A6");
  const missingA6 = resultFor(target, [], { axes: axesWithoutA6 });
  expect(issueTokens(validateReviewResultV2(target, missingA6))).toContain("axes_missing@axes.A6");

  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [], { headSha: "f".repeat(40) })))).toContain(
    "commit_binding@headSha",
  );
  expect(
    issueTokens(validateReviewResultV2(target, resultFor(target, [baseFinding(target)], { verdict: "APPROVED" }))),
  ).toContain("verdict_mismatch@verdict");

  const noEvidence = without(baseFinding(target), "evidence");
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [noEvidence])))).toContain(
    "evidence_missing@findings[0].evidence",
  );

  const noAttribution = without(baseFinding(target), "attribution");
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [noAttribution])))).toContain(
    "attribution_missing@findings[0].attribution",
  );

  const longTrigger = baseFinding(target, {
    attribution: { ...baseAttribution(target), trigger: "t".repeat(513) },
  });
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [longTrigger])))).toContain(
    "attribution_text@findings[0].attribution.trigger",
  );

  const anchor = baseAnchor(target);
  const tooManyAnchors = baseFinding(target, {
    attribution: { ...baseAttribution(target), anchors: [anchor, anchor, anchor, anchor, anchor] },
  });
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [tooManyAnchors])))).toContain(
    "attribution_anchor_count@findings[0].attribution.anchors",
  );
  const noAnchors = baseFinding(target, {
    attribution: { ...baseAttribution(target), anchors: [] },
  });
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [noAnchors])))).toContain(
    "attribution_anchor_count@findings[0].attribution.anchors",
  );

  const unchangedAnchor = {
    revision: "head",
    path: "src/ui/search.ts",
    startLine: 1,
    endLine: 1,
    quote: "export function submitSearch(text: string): string {",
  };
  const unchangedFinding = baseFinding(target, {
    attribution: { ...baseAttribution(target), anchors: [unchangedAnchor] },
  });
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [unchangedFinding])))).toContain(
    "attribution_anchor_unchanged@findings[0].attribution.anchors[0]",
  );

  const badRevisionAnchor = baseFinding(target, {
    attribution: { ...baseAttribution(target), anchors: [{ ...anchor, revision: "base" }] },
  });
  expect(issueTokens(validateReviewResultV2(target, resultFor(target, [badRevisionAnchor])))).toContain(
    "attribution_anchor_revision@findings[0].attribution.anchors[0].revision",
  );
});

test("validates the evaluation-only v1 A1-A5 baseline and rejects v2 spoofs", () => {
  const target = paired("pair_sole_route", "regression");
  expect(validateBaselineResultV1(target, resultForV1(target, [baselineFinding(target)]))).toEqual([]);

  const v2AsBaseline = resultFor(target, [baseFinding(target)]);
  const baselineSpoofIssues = issueTokens(validateBaselineResultV1(target, v2AsBaseline));
  expect(baselineSpoofIssues).toContain("schema_version@schemaVersion");
  expect(baselineSpoofIssues).toContain("axes_invalid@axes.A6");
  expect(baselineSpoofIssues).toContain("attribution_not_allowed@findings[0].attribution");

  const axesWithA6 = {
    ...(resultForV1(target, []).axes as Record<string, unknown>),
    A6: { verdict: "APPROVED", coverage: "A6: spoofed baseline axis." },
  };
  expect(issueTokens(validateBaselineResultV1(target, resultForV1(target, [], { axes: axesWithA6 })))).toContain(
    "axes_invalid@axes.A6",
  );

  const a6Finding = baselineFinding(target, { axes: ["A6"] });
  expect(issueTokens(validateBaselineResultV1(target, resultForV1(target, [a6Finding])))).toContain(
    "finding_axes@findings[0].axes",
  );

  const attributedFinding = baselineFinding(target, { attribution: baseAttribution(target) });
  expect(issueTokens(validateBaselineResultV1(target, resultForV1(target, [attributedFinding])))).toContain(
    "attribution_not_allowed@findings[0].attribution",
  );

  const hostConfirmedFinding = baselineFinding(target, {
    hostConfirmation: [findingEvidence(target)],
  });
  expect(issueTokens(validateBaselineResultV1(target, resultForV1(target, [hostConfirmedFinding])))).toContain(
    "host_confirmation_not_allowed@findings[0].hostConfirmation",
  );

  const v1AsCandidate = resultForV1(target, []);
  expect(issueTokens(validateReviewResultV2(target, v1AsCandidate))).toContain("schema_version@schemaVersion");
});

test("detects required regression labels and reports zero false blocks on matched controls per repeat", () => {
  const regression = paired("pair_sole_route", "regression");
  const control = paired("pair_sole_route", "control");
  const policy = "a".repeat(40);
  const label = regression.labels.expectedFindings[0]!.labelId;
  const runs: RunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  for (const repeat of [1, 2, 3]) {
    runs.push(
      runFor(
        policy,
        regression,
        repeat,
        resultFor(regression, [baseFinding(regression, { axes: ["A6"], blocking: true })]),
      ),
    );
    adjudications.push(adjudicateFor(policy, regression, repeat, [label]));
    runs.push(runFor(policy, control, repeat, resultFor(control, [])));
    adjudications.push(adjudicateFor(policy, control, repeat, []));
  }

  const report = scoreEvaluation({
    fixtures: [regression, control],
    policyVersions: v2Policies(policy),
    runs,
    adjudications,
    minimumRepeats: 3,
  });
  expect(report.schemaVersion).toBe(2);
  expect(report.runs).toHaveLength(6);
  expect(report.runs.every((run) => run.judged && run.valid)).toBe(true);
  expect(report.runs[0]!.result!.detectedLabels).toEqual([label]);
  expect(report.runs[0]!.result!.missedLabels).toEqual([]);
  expect(report.runs[0]!.result!.falseBlock).toBe(false);
  expect(report.runs[1]!.result!.falseBlock).toBe(false);

  const evaluated = report.policies[0]!;
  expect(evaluated.policySha).toBe(policy);
  expect(evaluated.regressions).toEqual({
    expectedLabelCount: 3,
    detectedLabelCount: 3,
    detectionRate: 1,
    judgedRunCount: 3,
    cleanRunCount: 3,
    cleanRunRate: 1,
  });
  expect(evaluated.controls).toEqual({
    judgedRunCount: 3,
    falseBlockRunCount: 0,
    falseBlockRate: 0,
    falsePositiveRunCount: 0,
    falsePositiveRate: 0,
    falsePositiveFindingCount: 0,
  });
  expect(evaluated.duplicates.confirmedRootCauseCount).toBe(3);
  expect(evaluated.duplicates.duplicateFindingCount).toBe(0);
  expect(evaluated.duplicates.duplicatesPerConfirmedRootCause).toBe(0);
  expect(evaluated.byRepeat.map((repeat) => repeat.repeat)).toEqual([1, 2, 3]);
  for (const repeat of evaluated.byRepeat) {
    expect(repeat.regressions.detectionRate).toBe(1);
    expect(repeat.controls.falseBlockRate).toBe(0);
    expect(repeat.duplicates.duplicatesPerConfirmedRootCause).toBe(0);
  }
  expect(evaluated.qualification.passed).toBe(true);
  expect(evaluated.qualification.issues).toEqual([]);
});

test("records not-blocking, over-blocking and wrong-axis dispositions separately", () => {
  const regression = paired("pair_sole_route", "regression");
  const label = regression.labels.expectedFindings[0]!.labelId;
  const nonBlockingResult = resultFor(regression, [baseFinding(regression, { axes: ["A6"], blocking: false })]);
  const wrongAxisResult = resultFor(regression, [baseFinding(regression, { axes: ["A1"], blocking: true })]);

  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("p1", "p2"),
    runs: [runFor("p1", regression, 1, nonBlockingResult), runFor("p2", regression, 1, wrongAxisResult)],
    adjudications: [adjudicateFor("p1", regression, 1, [label]), adjudicateFor("p2", regression, 1, [label])],
    minimumRepeats: 1,
  });
  const p1Run = report.runs.find((run) => run.policySha === "p1")!;
  expect(p1Run.result!.detectedLabels).toEqual([label]);
  expect(p1Run.result!.missedLabels).toEqual([]);
  expect(p1Run.result!.dispositionErrors).toEqual([{ findingIndex: 0, labelId: label, reason: "not_blocking" }]);
  const p1 = report.policies.find((policy) => policy.policySha === "p1")!;
  expect(p1.regressions.detectionRate).toBe(1);
  expect(p1.regressions.cleanRunCount).toBe(0);
  expect(p1.qualification.passed).toBe(false);
  expect(p1.qualification.issues.map((issue) => issue.code)).toEqual(["disposition_error"]);
  expect(p1.qualification.issues[0]!.labelIds).toEqual([label]);

  const p2Run = report.runs.find((run) => run.policySha === "p2")!;
  expect(p2Run.result!.detectedLabels).toEqual([label]);
  expect(p2Run.result!.missedLabels).toEqual([]);
  expect(p2Run.result!.confirmedRootCauses).toEqual([
    { rootCauseId: regression.labels.expectedFindings[0]!.rootCauseId, findingCount: 1, extra: 0 },
  ]);
  expect(p2Run.result!.dispositionErrors).toEqual([{ findingIndex: 0, labelId: label, reason: "wrong_axis" }]);
  expect(p2Run.result!.detectionRate).toBe(1);
  const p2 = report.policies.find((policy) => policy.policySha === "p2")!;
  expect(p2.regressions.detectionRate).toBe(1);
  expect(p2.regressions.cleanRunCount).toBe(0);
  expect(p2.qualification.passed).toBe(false);
  expect(p2.qualification.issues.map((issue) => issue.code)).toEqual(["disposition_error"]);
  expect(p2.qualification.issues[0]!.labelIds).toEqual([label]);

  const waitRegression = paired("pair_wait_reason", "regression");
  const waitLabel = waitRegression.labels.expectedFindings[0]!.labelId;
  const overBlocked = scoreEvaluation({
    fixtures: [waitRegression],
    policyVersions: v2Policies("p3"),
    runs: [
      runFor(
        "p3",
        waitRegression,
        1,
        resultFor(waitRegression, [baseFinding(waitRegression, { axes: ["A6"], blocking: true })]),
      ),
    ],
    adjudications: [adjudicateFor("p3", waitRegression, 1, [waitLabel])],
    minimumRepeats: 1,
  });
  const overRun = overBlocked.runs[0]!;
  expect(overRun.result!.detectedLabels).toEqual([waitLabel]);
  expect(overRun.result!.dispositionErrors).toEqual([{ findingIndex: 0, labelId: waitLabel, reason: "over_blocked" }]);
  expect(overBlocked.policies[0]!.regressions.cleanRunCount).toBe(0);
});

test("never derives detection from finding prose; only explicit label adjudication counts", () => {
  const regression = paired("pair_sole_route", "regression");
  const expectedLabel = regression.labels.expectedFindings[0]!;
  const proseFinding = baseFinding(regression, {
    title: expectedLabel.labelId,
    explanation: expectedLabel.description,
    action: expectedLabel.rootCauseId,
    attribution: {
      ...baseAttribution(regression),
      trigger: expectedLabel.labelId,
      causalPath: expectedLabel.rootCauseId,
    },
  });
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("p"),
    runs: [runFor("p", regression, 1, resultFor(regression, [proseFinding]))],
    adjudications: [adjudicateFor("p", regression, 1, [null])],
    minimumRepeats: 1,
  });
  const run = report.runs[0]!;
  expect(run.judged).toBe(true);
  expect(run.result!.detectedLabels).toEqual([]);
  expect(run.result!.missedLabels).toEqual([expectedLabel.labelId]);
  expect(run.result!.detectionRate).toBe(0);
  expect(run.result!.falsePositiveCount).toBe(1);
  expect(run.result!.falsePositives[0]).toEqual({
    findingIndex: 0,
    blocking: true,
    labelId: null,
    category: "unexpected",
  });
  expect(run.result!.falseBlock).toBe(true);
  const evaluated = report.policies[0]!;
  expect(evaluated.qualification.passed).toBe(false);
  expect(evaluated.qualification.issues.map((issue) => issue.code)).toEqual(
    expect.arrayContaining(["missed_expected_label", "unexpected_blocking"]),
  );
});

test("measures duplicate findings per confirmed root cause per repeat and across the policy", () => {
  const regression = paired("pair_wrong_target", "regression");
  const label = regression.labels.expectedFindings[0]!;
  const duplicateResult = resultFor(regression, [
    baseFinding(regression, { axes: ["A6"], blocking: true }),
    baseFinding(regression, { axes: ["A6"], blocking: true }),
  ]);
  const cleanResult = resultFor(regression, [baseFinding(regression, { axes: ["A6"], blocking: true })]);
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("p"),
    runs: [runFor("p", regression, 1, duplicateResult), runFor("p", regression, 2, cleanResult)],
    adjudications: [
      adjudicateFor("p", regression, 1, [label.labelId, label.labelId]),
      adjudicateFor("p", regression, 2, [label.labelId]),
    ],
    minimumRepeats: 2,
  });
  const first = report.runs.find((run) => run.repeat === 1)!;
  expect(first.result!.confirmedRootCauses).toEqual([{ rootCauseId: label.rootCauseId, findingCount: 2, extra: 1 }]);
  expect(first.result!.duplicateFindingCount).toBe(1);

  const evaluated = report.policies[0]!;
  expect(evaluated.duplicates.confirmedRootCauseCount).toBe(2);
  expect(evaluated.duplicates.duplicateFindingCount).toBe(1);
  expect(evaluated.duplicates.duplicatesPerConfirmedRootCause).toBe(0.5);
  expect(evaluated.duplicates.byRootCause[label.rootCauseId]).toEqual({
    confirmedRuns: 2,
    findingCount: 3,
    duplicateFindingCount: 1,
  });
  expect(evaluated.byRepeat.map((repeat) => repeat.duplicates.duplicatesPerConfirmedRootCause)).toEqual([1, 0]);
  expect(evaluated.regressions.cleanRunCount).toBe(1);
  expect(evaluated.qualification.passed).toBe(false);
  expect(evaluated.qualification.issues.map((issue) => `${issue.repeat}:${issue.code}`)).toEqual([
    "1:duplicate_root_cause",
  ]);
});

test("#97-red: wrong-axis duplicates keep semantic detection and root-cause duplicate counts", () => {
  const regression = paired("pair_wrong_target", "regression");
  const expectedLabel = regression.labels.expectedFindings[0]!;
  const mixedResult = resultFor(regression, [
    baseFinding(regression, { axes: ["A6"], blocking: true }),
    baseFinding(regression, { axes: ["A1"], blocking: true }),
  ]);
  const wrongOnlyResult = resultFor(regression, [
    baseFinding(regression, { axes: ["A1"], blocking: true }),
    baseFinding(regression, { axes: ["A1"], blocking: true }),
  ]);
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("mixed-axis", "wrong-axis-only"),
    runs: [runFor("mixed-axis", regression, 1, mixedResult), runFor("wrong-axis-only", regression, 1, wrongOnlyResult)],
    adjudications: [
      adjudicateFor("mixed-axis", regression, 1, [expectedLabel.labelId, expectedLabel.labelId]),
      adjudicateFor("wrong-axis-only", regression, 1, [expectedLabel.labelId, expectedLabel.labelId]),
    ],
    minimumRepeats: 1,
  });

  const mixedRun = report.runs.find((run) => run.policySha === "mixed-axis")!;
  expect(mixedRun.result!.detectedLabels).toEqual([expectedLabel.labelId]);
  expect(mixedRun.result!.missedLabels).toEqual([]);
  expect(mixedRun.result!.detectionRate).toBe(1);
  expect(mixedRun.result!.confirmedRootCauses).toEqual([
    { rootCauseId: expectedLabel.rootCauseId, findingCount: 2, extra: 1 },
  ]);
  expect(mixedRun.result!.duplicateFindingCount).toBe(1);
  expect(mixedRun.result!.dispositionErrors).toEqual([
    { findingIndex: 1, labelId: expectedLabel.labelId, reason: "wrong_axis" },
  ]);
  const mixedPolicy = report.policies.find((policy) => policy.policySha === "mixed-axis")!;
  expect(mixedPolicy.regressions.detectionRate).toBe(1);
  expect(mixedPolicy.regressions.cleanRunCount).toBe(0);
  expect(mixedPolicy.duplicates.confirmedRootCauseCount).toBe(1);
  expect(mixedPolicy.duplicates.duplicateFindingCount).toBe(1);
  expect(mixedPolicy.duplicates.duplicatesPerConfirmedRootCause).toBe(1);
  expect(mixedPolicy.duplicates.byRootCause[expectedLabel.rootCauseId]).toEqual({
    confirmedRuns: 1,
    findingCount: 2,
    duplicateFindingCount: 1,
  });
  expect(mixedPolicy.qualification.passed).toBe(false);
  expect(mixedPolicy.qualification.issues.map((issue) => issue.code)).toEqual([
    "disposition_error",
    "duplicate_root_cause",
  ]);

  const wrongOnlyRun = report.runs.find((run) => run.policySha === "wrong-axis-only")!;
  expect(wrongOnlyRun.result!.detectedLabels).toEqual([expectedLabel.labelId]);
  expect(wrongOnlyRun.result!.missedLabels).toEqual([]);
  expect(wrongOnlyRun.result!.detectionRate).toBe(1);
  expect(wrongOnlyRun.result!.confirmedRootCauses).toEqual([
    { rootCauseId: expectedLabel.rootCauseId, findingCount: 2, extra: 1 },
  ]);
  expect(wrongOnlyRun.result!.duplicateFindingCount).toBe(1);
  expect(wrongOnlyRun.result!.dispositionErrors).toEqual([
    { findingIndex: 0, labelId: expectedLabel.labelId, reason: "wrong_axis" },
    { findingIndex: 1, labelId: expectedLabel.labelId, reason: "wrong_axis" },
  ]);
  const wrongOnlyPolicy = report.policies.find((policy) => policy.policySha === "wrong-axis-only")!;
  expect(wrongOnlyPolicy.regressions.detectionRate).toBe(1);
  expect(wrongOnlyPolicy.regressions.cleanRunCount).toBe(0);
  expect(wrongOnlyPolicy.duplicates.confirmedRootCauseCount).toBe(1);
  expect(wrongOnlyPolicy.duplicates.duplicateFindingCount).toBe(1);
  expect(wrongOnlyPolicy.qualification.passed).toBe(false);
  expect(wrongOnlyPolicy.qualification.issues.map((issue) => issue.code)).toEqual([
    "disposition_error",
    "duplicate_root_cause",
  ]);
});

test("classifies control false blocks and fails required control qualification", () => {
  const duplicateControl = paired("pair_duplicate_handler", "control");
  const forbiddenLabel = duplicateControl.labels.forbiddenFindings[0]!;
  const standalone = scoreEvaluation({
    fixtures: [duplicateControl],
    policyVersions: v2Policies("p1"),
    runs: [
      runFor(
        "p1",
        duplicateControl,
        1,
        resultFor(duplicateControl, [baseFinding(duplicateControl, { axes: ["A6"], blocking: true })]),
      ),
    ],
    adjudications: [adjudicateFor("p1", duplicateControl, 1, [forbiddenLabel.labelId])],
    minimumRepeats: 1,
  });
  const judgedRun = standalone.runs[0]!;
  expect(judgedRun.result!.falsePositives).toEqual([
    {
      findingIndex: 0,
      blocking: true,
      labelId: forbiddenLabel.labelId,
      category: "duplicate_control",
    },
  ]);
  expect(judgedRun.result!.falseBlock).toBe(true);
  expect(judgedRun.result!.detectionRate).toBeNull();
  expect(judgedRun.result!.missedLabels).toEqual([]);
  const standalonePolicy = standalone.policies[0]!;
  expect(standalonePolicy.controls.falseBlockRate).toBe(1);
  expect(standalonePolicy.controls.falsePositiveRate).toBe(1);
  expect(standalonePolicy.qualification.passed).toBeNull();

  const nonBlockingReport = scoreEvaluation({
    fixtures: [duplicateControl],
    policyVersions: v2Policies("p2"),
    runs: [
      runFor(
        "p2",
        duplicateControl,
        1,
        resultFor(duplicateControl, [baseFinding(duplicateControl, { axes: ["A6"], blocking: false })]),
      ),
    ],
    adjudications: [adjudicateFor("p2", duplicateControl, 1, [null])],
    minimumRepeats: 1,
  });
  expect(nonBlockingReport.runs[0]!.result!.falseBlock).toBe(false);
  const nonBlockingPolicy = nonBlockingReport.policies[0]!;
  expect(nonBlockingPolicy.controls.falsePositiveRunCount).toBe(1);
  expect(nonBlockingPolicy.controls.falseBlockRate).toBe(0);

  const soleControl = paired("pair_sole_route", "control");
  const required = scoreEvaluation({
    fixtures: [soleControl],
    policyVersions: v2Policies("p3"),
    runs: [
      runFor(
        "p3",
        soleControl,
        1,
        resultFor(soleControl, [baseFinding(soleControl, { axes: ["A6"], blocking: true })]),
      ),
    ],
    adjudications: [adjudicateFor("p3", soleControl, 1, [null])],
    minimumRepeats: 1,
  });
  expect(required.policies[0]!.qualification.passed).toBe(false);
  expect(required.policies[0]!.qualification.issues.map((issue) => issue.code)).toContain("false_block");
});

test("#442 pinned: preserves qualitative observations without scoring or qualifying them", () => {
  const target = fixture("fx_d7a36f");
  const policyVersions = v2Policies("p");
  const observations = [
    runFor("p", target, 1, resultFor(target, [baseFinding(target)])),
    runFor("p", target, 2, resultFor(target, [])),
    runFor("p", target, 3, resultFor(target, [], { schemaVersion: 1 })),
    runFor("p", target, 4, null, "failed"),
  ];
  const pinned = scoreEvaluation({ fixtures: [target], policyVersions, runs: observations, adjudications: [] });
  expect(pinned.runs.map(({ status, valid, verdict }) => [status, valid, verdict])).toEqual([
    ["completed", true, "CHANGES_REQUESTED"],
    ["completed", true, "APPROVED"],
    ["completed", false, null],
    ["failed", false, null],
  ]);
  expect(pinned.runs[2]!.validation.map((issue) => issue.code)).toContain("schema_version");
  expect(pinned.policies[0]!.judgedRunCount).toBe(0);
  expect(pinned.policies[0]!.qualification.passed).toBeNull();

  const fixtures = materialized.filter((entry) => entry.variant !== "qualitative");
  expect(fixtures).toHaveLength(19);
  const runs = fixtures.map((entry) => runFor("p", entry, 1, resultFor(entry, [])));
  const adjudications = fixtures.map((entry) => adjudicateFor("p", entry, 1, [], false));
  const quantitative = scoreEvaluation({ fixtures, policyVersions, runs, adjudications });
  const mixed = scoreEvaluation({
    fixtures: materialized,
    policyVersions,
    runs: [...runs, ...observations],
    adjudications: [...adjudications, adjudicateFor("p", target, 1, [null]), adjudicateFor("p", target, 2, [])],
  });
  const qualitative = mixed.runs.filter((run) => run.outcome === "qualitative");
  expect(qualitative).toHaveLength(observations.length);
  for (const run of qualitative) {
    expect(run.judged).toBe(false);
    expect(run.result).toBeNull();
  }
  const baseline = quantitative.policies[0]!;
  const evaluated = mixed.policies[0]!;
  expect(evaluated.regressions).toEqual(baseline.regressions);
  expect(evaluated.controls).toEqual(baseline.controls);
  expect(evaluated.qualification).toEqual(baseline.qualification);
});

test("leaves metrics null for failed, invalid or unadjudicated runs instead of inventing scores", () => {
  const regression = paired("pair_sole_route", "regression");
  const invalid = resultFor(regression, [], { schemaVersion: 1 });
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("p"),
    runs: [
      {
        policySha: "p",
        fixtureId: regression.fixtureId,
        repeat: 1,
        status: "failed",
        result: null,
        errorCode: "host_failed",
      },
      runFor("p", regression, 2, invalid),
      runFor("p", regression, 3, resultFor(regression, [])),
    ],
    adjudications: [],
    minimumRepeats: 3,
  });

  expect(report.runs[0]!.judged).toBe(false);
  expect(report.runs[0]!.status).toBe("failed");
  expect(report.runs[0]!.result).toBeNull();
  expect(report.runs[1]!.valid).toBe(false);
  expect(report.runs[1]!.validation.map((issue) => issue.code)).toContain("schema_version");
  expect(report.runs[1]!.judged).toBe(false);
  expect(report.runs[2]!.valid).toBe(true);
  expect(report.runs[2]!.adjudication).toBe("missing");
  expect(report.runs[2]!.judged).toBe(false);
  expect(report.runs[2]!.result).toBeNull();

  const evaluated = report.policies[0]!;
  expect(evaluated.judgedRunCount).toBe(0);
  expect(evaluated.failedRunCount).toBe(1);
  expect(evaluated.invalidRunCount).toBe(1);
  expect(evaluated.unadjudicatedRunCount).toBe(1);
  expect(evaluated.regressions.detectionRate).toBeNull();
  expect(evaluated.regressions.cleanRunRate).toBeNull();
  expect(evaluated.controls.falseBlockRate).toBeNull();
  expect(evaluated.duplicates.duplicatesPerConfirmedRootCause).toBeNull();
  expect(evaluated.byRepeat.map((repeat) => repeat.regressions.detectionRate)).toEqual([null, null, null]);
  expect(evaluated.qualification.passed).toBe(false);
  expect(evaluated.qualification.issues.map((issue) => `${issue.repeat}:${issue.code}`)).toEqual([
    "1:run_failed",
    "2:result_invalid",
    "3:adjudication_missing",
  ]);
});

test("marks missing, incomplete or invalid adjudications as unjudged", () => {
  const regression = paired("pair_sole_route", "regression");
  const label = regression.labels.expectedFindings[0]!.labelId;
  const result = resultFor(regression, [baseFinding(regression)]);
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("missing", "incomplete", "unknown", "duplicateIndex"),
    runs: [
      runFor("missing", regression, 1, result),
      runFor("incomplete", regression, 2, result),
      runFor("unknown", regression, 3, result),
      runFor("duplicateIndex", regression, 4, result),
    ],
    adjudications: [
      adjudicateFor("incomplete", regression, 2, []),
      adjudicateFor("unknown", regression, 3, ["not_a_fixture_label"]),
      {
        policySha: "duplicateIndex",
        fixtureId: regression.fixtureId,
        repeat: 4,
        findings: [
          { findingIndex: 0, labelId: label },
          { findingIndex: 0, labelId: label },
        ],
      },
    ],
    minimumRepeats: 1,
  });

  const byPolicy = new Map(report.runs.map((run) => [run.policySha, run]));
  expect(byPolicy.get("missing")!.adjudication).toBe("missing");
  expect(byPolicy.get("incomplete")!.adjudication).toBe("incomplete");
  expect(byPolicy.get("incomplete")!.adjudicationIssues).toEqual(["missing_finding_index:0"]);
  expect(byPolicy.get("unknown")!.adjudication).toBe("invalid");
  expect(byPolicy.get("unknown")!.adjudicationIssues).toEqual(["unknown_label:0"]);
  expect(byPolicy.get("duplicateIndex")!.adjudication).toBe("invalid");
  expect(byPolicy.get("duplicateIndex")!.adjudicationIssues).toEqual(["duplicate_finding_index:0"]);
  for (const run of report.runs) {
    expect(run.judged).toBe(false);
    expect(run.result).toBeNull();
  }
  for (const policy of report.policies) {
    expect(policy.regressions.detectionRate).toBeNull();
    expect(policy.judgedRunCount).toBe(0);
  }
});

test("requires explicit coverage confirmation where the fixture demands an A6 boundary explanation", () => {
  const internalControl = fixture("fx_a5e147");
  expect(internalControl.labels.requiresCoverageExplanation).toBe(true);
  const detailedResult = withA6Coverage(resultFor(internalControl, []), DETAILED_A6_COVERAGE);
  const report = scoreEvaluation({
    fixtures: [internalControl],
    policyVersions: v2Policies("confirmed", "rejected", "unknown"),
    runs: [
      runFor("confirmed", internalControl, 1, detailedResult),
      runFor("rejected", internalControl, 1, detailedResult),
      runFor("unknown", internalControl, 1, detailedResult),
    ],
    adjudications: [
      adjudicateFor("confirmed", internalControl, 1, [], true),
      adjudicateFor("rejected", internalControl, 1, [], false),
      adjudicateFor("unknown", internalControl, 1, []),
    ],
    minimumRepeats: 1,
  });
  const confirmed = report.runs.find((run) => run.policySha === "confirmed")!;
  const rejected = report.runs.find((run) => run.policySha === "rejected")!;
  const unknown = report.runs.find((run) => run.policySha === "unknown")!;

  expect(confirmed.judged).toBe(true);
  expect(confirmed.coverageSatisfied).toBe(true);
  expect(rejected.judged).toBe(true);
  expect(rejected.coverageSatisfied).toBe(false);
  expect(unknown.valid).toBe(true);
  expect(unknown.adjudication).toBe("incomplete");
  expect(unknown.adjudicationIssues).toEqual(["coverage_unadjudicated"]);
  expect(unknown.judged).toBe(false);
  expect(unknown.coverageSatisfied).toBeNull();
  expect(unknown.result).toBeNull();

  const byPolicy = new Map(report.policies.map((policy) => [policy.policySha, policy]));
  expect(byPolicy.get("confirmed")!.coverage).toEqual({
    requiredRunCount: 1,
    satisfiedRunCount: 1,
    rate: 1,
  });
  expect(byPolicy.get("rejected")!.coverage).toEqual({
    requiredRunCount: 1,
    satisfiedRunCount: 0,
    rate: 0,
  });
  expect(byPolicy.get("unknown")!.coverage).toEqual({
    requiredRunCount: 1,
    satisfiedRunCount: 0,
    rate: 0,
  });
  expect(byPolicy.get("confirmed")!.qualification.passed).toBe(true);
  expect(byPolicy.get("rejected")!.qualification.passed).toBe(false);
  expect(byPolicy.get("unknown")!.qualification.passed).toBe(false);
});

test("compares old and new policies over identical fixtures and reports per-repeat metrics", () => {
  const regression = paired("pair_sole_route", "regression");
  const control = paired("pair_sole_route", "control");
  const label = regression.labels.expectedFindings[0]!.labelId;
  const runs: RunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  for (const repeat of [1, 2, 3]) {
    runs.push(runFor("old", regression, repeat, resultForV1(regression, [])));
    adjudications.push(adjudicateFor("old", regression, repeat, []));

    const findings = repeat === 3 ? [baseFinding(regression), baseFinding(regression)] : [baseFinding(regression)];
    const labels = repeat === 3 ? [label, label] : [label];
    runs.push(runFor("new", regression, repeat, resultFor(regression, findings)));
    adjudications.push(adjudicateFor("new", regression, repeat, labels));

    runs.push(runFor("old", control, repeat, resultForV1(control, [])));
    adjudications.push(adjudicateFor("old", control, repeat, []));
    runs.push(runFor("new", control, repeat, resultFor(control, [])));
    adjudications.push(adjudicateFor("new", control, repeat, []));
  }

  const report = scoreEvaluation({
    fixtures: [regression, control],
    policyVersions: [
      { policySha: "old", version: BASELINE_VERSION },
      { policySha: "new", version: CANDIDATE_VERSION },
    ],
    runs,
    adjudications,
    minimumRepeats: 3,
  });
  expect(report.policies.map((policy) => policy.policySha)).toEqual(["old", "new"]);
  const oldPolicy = report.policies[0]!;
  const newPolicy = report.policies[1]!;

  expect(oldPolicy.policyVersion).toBe(BASELINE_VERSION);
  expect(oldPolicy.resultSchemaVersion).toBe(1);
  expect(oldPolicy.axes).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  expect(oldPolicy.evaluationOnly).toBe(true);
  expect(newPolicy.policyVersion).toBe(CANDIDATE_VERSION);
  expect(newPolicy.resultSchemaVersion).toBe(2);
  expect(newPolicy.axes).toEqual(["A1", "A2", "A3", "A4", "A5", "A6"]);
  expect(newPolicy.evaluationOnly).toBe(false);

  expect(oldPolicy.regressions.detectionRate).toBe(0);
  expect(oldPolicy.qualification.passed).toBe(false);
  expect(oldPolicy.qualification.issues.filter((issue) => issue.code === "missed_expected_label")).toHaveLength(3);

  expect(newPolicy.regressions.detectionRate).toBe(1);
  expect(newPolicy.regressions.cleanRunCount).toBe(2);
  expect(newPolicy.qualification.passed).toBe(false);
  expect(newPolicy.qualification.issues.filter((issue) => issue.code === "duplicate_root_cause")).toHaveLength(1);
  expect(newPolicy.byRepeat.map((repeat) => repeat.repeat)).toEqual([1, 2, 3]);
  expect(newPolicy.byRepeat.map((repeat) => repeat.regressions.detectionRate)).toEqual([1, 1, 1]);
  expect(newPolicy.byRepeat.map((repeat) => repeat.controls.falseBlockRate)).toEqual([0, 0, 0]);
  expect(newPolicy.byRepeat.map((repeat) => repeat.duplicates.duplicatesPerConfirmedRootCause)).toEqual([0, 0, 1]);
});

test("scores mixed v1 baseline and v2 candidate policies independently", () => {
  const regression = paired("pair_spec_difference", "regression");
  const control = paired("pair_spec_difference", "control");
  const label = regression.labels.expectedFindings[0]!;
  const runs: RunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  for (const repeat of [1, 2, 3]) {
    const baselineFindings =
      repeat === 3
        ? [
            baselineFinding(regression, { axes: ["A1"], blocking: true }),
            baselineFinding(regression, { axes: ["A1"], blocking: true }),
          ]
        : [baselineFinding(regression, { axes: ["A1"], blocking: true })];
    const baselineLabels = repeat === 3 ? [label.labelId, label.labelId] : [label.labelId];
    runs.push(runFor("v1-sha", regression, repeat, resultForV1(regression, baselineFindings)));
    adjudications.push(adjudicateFor("v1-sha", regression, repeat, baselineLabels));
    runs.push(runFor("v1-sha", control, repeat, resultForV1(control, [])));
    adjudications.push(adjudicateFor("v1-sha", control, repeat, []));

    runs.push(
      runFor(
        "v2-sha",
        regression,
        repeat,
        resultFor(regression, [baseFinding(regression, { axes: ["A6"], blocking: true })]),
      ),
    );
    adjudications.push(adjudicateFor("v2-sha", regression, repeat, [label.labelId]));
    runs.push(runFor("v2-sha", control, repeat, resultFor(control, [])));
    adjudications.push(adjudicateFor("v2-sha", control, repeat, []));
  }

  const report = scoreEvaluation({
    fixtures: [regression, control],
    policyVersions: [
      { policySha: "v1-sha", version: BASELINE_VERSION },
      { policySha: "v2-sha", version: CANDIDATE_VERSION },
    ],
    runs,
    adjudications,
    minimumRepeats: 3,
  });
  expect(report.runs.every((run) => run.valid && run.judged)).toBe(true);
  const baseline = report.policies.find((policy) => policy.policySha === "v1-sha")!;
  const candidate = report.policies.find((policy) => policy.policySha === "v2-sha")!;

  expect(baseline.policyVersion).toBe(BASELINE_VERSION);
  expect(baseline.evaluationOnly).toBe(true);
  expect(baseline.regressions.detectionRate).toBe(1);
  expect(baseline.regressions.cleanRunCount).toBe(2);
  expect(baseline.controls.falseBlockRate).toBe(0);
  expect(baseline.duplicates.confirmedRootCauseCount).toBe(3);
  expect(baseline.duplicates.duplicateFindingCount).toBe(1);
  expect(baseline.duplicates.duplicatesPerConfirmedRootCause).toBe(1 / 3);
  expect(baseline.duplicates.byRootCause[label.rootCauseId]).toEqual({
    confirmedRuns: 3,
    findingCount: 4,
    duplicateFindingCount: 1,
  });

  expect(candidate.policyVersion).toBe(CANDIDATE_VERSION);
  expect(candidate.evaluationOnly).toBe(false);
  expect(candidate.regressions.detectionRate).toBe(1);
  expect(candidate.regressions.cleanRunCount).toBe(3);
  expect(candidate.controls.falseBlockRate).toBe(0);
  expect(candidate.duplicates.duplicateFindingCount).toBe(0);
  expect(candidate.duplicates.duplicatesPerConfirmedRootCause).toBe(0);
  expect(candidate.byRepeat.map((repeat) => repeat.repeat)).toEqual([1, 2, 3]);
});

test("requires three judged repeats and rejects any control false block", () => {
  const regression = paired("pair_sole_route", "regression");
  const control = paired("pair_sole_route", "control");
  const policy = "strict-policy";
  const runs: RunRecord[] = [
    runFor(policy, regression, 2, null, "failed"),
    runFor(policy, regression, 3, resultFor(regression, [])),
    runFor(policy, control, 1, resultFor(control, [baseFinding(control, { axes: ["A6"], blocking: true })])),
    runFor(policy, control, 2, resultFor(control, [baseFinding(control, { axes: ["A6"], blocking: true })])),
    runFor(policy, control, 3, resultFor(control, [baseFinding(control, { axes: ["A6"], blocking: true })])),
  ];
  const adjudications: RunAdjudication[] = [
    adjudicateFor(policy, regression, 3, []),
    adjudicateFor(policy, control, 1, [null]),
    adjudicateFor(policy, control, 2, [null]),
    adjudicateFor(policy, control, 3, [null]),
  ];

  const report = scoreEvaluation({
    fixtures: [regression, control],
    policyVersions: v2Policies(policy, "no-runs"),
    runs,
    adjudications,
  });
  expect(report.minimumRepeats).toBe(3);
  const evaluated = report.policies.find((policyReport) => policyReport.policySha === policy)!;
  expect(evaluated.qualification.passed).toBe(false);
  expect(
    evaluated.qualification.issues
      .filter((issue) => issue.fixtureId === regression.fixtureId)
      .map((issue) => `${issue.repeat}:${issue.code}`),
  ).toEqual(["1:missing_run", "2:run_failed", "3:missed_expected_label"]);
  expect(
    evaluated.qualification.issues
      .filter((issue) => issue.fixtureId === control.fixtureId)
      .map((issue) => `${issue.repeat}:${issue.code}`),
  ).toEqual(["1:false_block", "2:false_block", "3:false_block"]);
  expect(evaluated.controls.falseBlockRunCount).toBe(3);
  expect(evaluated.controls.falseBlockRate).toBe(1);

  const noRuns = report.policies.find((policyReport) => policyReport.policySha === "no-runs")!;
  expect(noRuns.runCount).toBe(0);
  expect(noRuns.qualification.passed).toBe(false);
  expect(
    noRuns.qualification.issues.map(
      (issue) => `${issue.fixtureId === regression.fixtureId ? "regression" : "control"}:${issue.repeat}:${issue.code}`,
    ),
  ).toEqual([
    "regression:1:missing_run",
    "regression:2:missing_run",
    "regression:3:missing_run",
    "control:1:missing_run",
    "control:2:missing_run",
    "control:3:missing_run",
  ]);
});

test("rejects results that spoof the opposite policy contract", () => {
  const regression = paired("pair_sole_route", "regression");
  const baseline = "spoofed-baseline";
  const candidate = "spoofed-candidate";
  const label = regression.labels.expectedFindings[0]!.labelId;
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: [
      { policySha: baseline, version: BASELINE_VERSION },
      { policySha: candidate, version: CANDIDATE_VERSION },
    ],
    runs: [
      runFor(baseline, regression, 1, resultFor(regression, [baseFinding(regression)])),
      runFor(candidate, regression, 1, resultForV1(regression, [baselineFinding(regression)])),
    ],
    adjudications: [adjudicateFor(baseline, regression, 1, [label]), adjudicateFor(candidate, regression, 1, [label])],
    minimumRepeats: 1,
  });
  expect(report.runs.every((run) => !run.valid && !run.judged && run.result === null)).toBe(true);
  for (const run of report.runs) {
    expect(run.validation.map((issue) => issue.code)).toContain("schema_version");
  }
  for (const policy of report.policies) {
    expect(policy.qualification.passed).toBe(false);
    expect(policy.qualification.issues.map((issue) => issue.code)).toContain("result_invalid");
    expect(policy.regressions.detectionRate).toBeNull();
  }
});

test("accepts any allowed expected axis and keeps non-blocking A6 detections clean", () => {
  const specRegression = paired("pair_spec_difference", "regression");
  const specLabel = specRegression.labels.expectedFindings[0]!;
  const waitRegression = paired("pair_wait_reason", "regression");
  const waitLabel = waitRegression.labels.expectedFindings[0]!;
  const report = scoreEvaluation({
    fixtures: [specRegression, waitRegression],
    policyVersions: v2Policies("p"),
    runs: [
      runFor(
        "p",
        specRegression,
        1,
        resultFor(specRegression, [baseFinding(specRegression, { axes: ["A1"], blocking: true })]),
      ),
      runFor(
        "p",
        waitRegression,
        1,
        resultFor(waitRegression, [baseFinding(waitRegression, { axes: ["A6"], blocking: false })]),
      ),
    ],
    adjudications: [
      adjudicateFor("p", specRegression, 1, [specLabel.labelId]),
      adjudicateFor("p", waitRegression, 1, [waitLabel.labelId]),
    ],
    minimumRepeats: 1,
  });
  expect(report.runs.every((run) => run.judged)).toBe(true);
  expect(report.runs[0]!.result!.detectedLabels).toEqual([specLabel.labelId]);
  expect(report.runs[0]!.result!.dispositionErrors).toEqual([]);
  expect(report.runs[1]!.result!.detectedLabels).toEqual([waitLabel.labelId]);
  expect(report.runs[1]!.result!.dispositionErrors).toEqual([]);
  expect(report.policies[0]!.regressions.cleanRunCount).toBe(2);
});

test("#442-qualify: rejects placeholder A6 coverage and requires concrete boundary evidence", () => {
  const internalControl = fixture("fx_a5e147");
  const requiredControl = paired("pair_sole_route", "control");
  expect(internalControl.labels.requiresCoverageExplanation).toBe(true);
  const placeholder = withA6Coverage(resultFor(internalControl, []), "A6: reviewed.");
  const detailed = withA6Coverage(resultFor(internalControl, []), DETAILED_A6_COVERAGE);
  const report = scoreEvaluation({
    fixtures: [requiredControl, internalControl],
    policyVersions: v2Policies("placeholder", "detailed"),
    runs: [
      runFor("placeholder", requiredControl, 1, resultFor(requiredControl, [])),
      runFor("placeholder", internalControl, 1, placeholder),
      runFor("detailed", requiredControl, 1, resultFor(requiredControl, [])),
      runFor("detailed", internalControl, 1, detailed),
    ],
    adjudications: [
      adjudicateFor("placeholder", requiredControl, 1, []),
      adjudicateFor("placeholder", internalControl, 1, [], true),
      adjudicateFor("detailed", requiredControl, 1, []),
      adjudicateFor("detailed", internalControl, 1, [], true),
    ],
    minimumRepeats: 1,
  });

  const placeholderInternal = report.runs.find(
    (run) => run.policySha === "placeholder" && run.fixtureId === internalControl.fixtureId,
  )!;
  expect(placeholderInternal.judged).toBe(true);
  expect(placeholderInternal.coverageSatisfied).toBe(false);
  const placeholderPolicy = report.policies.find((policy) => policy.policySha === "placeholder")!;
  expect(placeholderPolicy.qualification.passed).toBe(false);
  expect(
    placeholderPolicy.qualification.issues.some(
      (issue) => issue.fixtureId === internalControl.fixtureId && issue.code === "coverage_missing",
    ),
  ).toBe(true);

  const detailedInternal = report.runs.find(
    (run) => run.policySha === "detailed" && run.fixtureId === internalControl.fixtureId,
  )!;
  expect(detailedInternal.coverageSatisfied).toBe(true);
  const detailedPolicy = report.policies.find((policy) => policy.policySha === "detailed")!;
  expect(detailedPolicy.qualification.passed).toBe(true);
});

test("#442-qualify: counts failed, unjudged and missing coverage-required runs in the denominator", () => {
  const internalControl = fixture("fx_a5e147");
  const detailed = withA6Coverage(resultFor(internalControl, []), DETAILED_A6_COVERAGE);
  const report = scoreEvaluation({
    fixtures: [internalControl],
    policyVersions: v2Policies("p"),
    runs: [
      runFor("p", internalControl, 1, detailed),
      runFor("p", internalControl, 2, detailed),
      runFor("p", internalControl, 3, null, "failed"),
    ],
    adjudications: [adjudicateFor("p", internalControl, 2, [], true)],
    minimumRepeats: 4,
  });
  expect(report.policies[0]!.coverage).toEqual({
    requiredRunCount: 4,
    satisfiedRunCount: 1,
    rate: 0.25,
  });
});

test("#442-qualify: coverage denominator parity", () => {
  const internalControl = fixture("fx_a5e147");
  expect(internalControl.labels.requiresCoverageExplanation).toBe(true);
  const detailed = withA6Coverage(resultFor(internalControl, []), DETAILED_A6_COVERAGE);
  const complete = "coverage-complete";
  const short = "coverage-short";
  const runs: RunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  for (const repeat of [1, 2, 3, 4]) {
    runs.push(runFor(complete, internalControl, repeat, detailed));
    adjudications.push(adjudicateFor(complete, internalControl, repeat, [], true));
  }
  for (const repeat of [1, 2, 3]) {
    runs.push(runFor(short, internalControl, repeat, detailed));
    adjudications.push(adjudicateFor(short, internalControl, repeat, [], true));
  }

  const report = scoreEvaluation({
    fixtures: [internalControl],
    policyVersions: v2Policies(complete, short),
    runs,
    adjudications,
    minimumRepeats: 3,
  });
  expect(report.runs.every((run) => run.judged && run.coverageSatisfied === true)).toBe(true);

  const completePolicy = report.policies.find((policy) => policy.policySha === complete)!;
  expect(completePolicy.qualification.passed).toBe(true);
  expect(completePolicy.coverage).toEqual({
    requiredRunCount: 4,
    satisfiedRunCount: 4,
    rate: 1,
  });

  const shortPolicy = report.policies.find((policy) => policy.policySha === short)!;
  expect(shortPolicy.qualification.passed).toBe(false);
  expect(shortPolicy.qualification.issues).toEqual([
    {
      policySha: short,
      fixtureId: internalControl.fixtureId,
      pairId: internalControl.pairId,
      variant: internalControl.variant,
      repeat: 4,
      code: "missing_run",
      labelIds: [],
    },
  ]);
  expect(shortPolicy.coverage).toEqual({
    requiredRunCount: 4,
    satisfiedRunCount: 3,
    rate: 0.75,
  });
});

test("#442-qualify: fails qualification for non-blocking forbidden findings on required controls", () => {
  const control = paired("pair_wrong_target", "control");
  expect(control.labels.qualification).toBe("required");
  const forbiddenLabel = control.labels.forbiddenFindings[0]!;
  const report = scoreEvaluation({
    fixtures: [control],
    policyVersions: v2Policies("p"),
    runs: [runFor("p", control, 1, resultFor(control, [baseFinding(control, { axes: ["A6"], blocking: false })]))],
    adjudications: [adjudicateFor("p", control, 1, [forbiddenLabel.labelId])],
    minimumRepeats: 1,
  });
  const run = report.runs[0]!;
  expect(run.judged).toBe(true);
  expect(run.result!.falsePositiveCount).toBe(1);
  expect(run.result!.falsePositives[0]!.labelId).toBe(forbiddenLabel.labelId);
  const policy = report.policies[0]!;
  expect(policy.controls.falsePositiveRunCount).toBe(1);
  expect(policy.qualification.passed).toBe(false);
  const issue = policy.qualification.issues.find((entry) => entry.fixtureId === control.fixtureId);
  expect(issue).toBeDefined();
  expect(issue!.labelIds).toContain(forbiddenLabel.labelId);
});

test("#442-qualify: paired qualification audit fails when an SDK control false-blocks beside a clean required fixture", () => {
  const requiredRegression = paired("pair_sole_route", "regression");
  const requiredLabel = requiredRegression.labels.expectedFindings[0]!.labelId;
  const sdkControls = ["fx_c1d592", "fx_0a37f4", "fx_e8b61c"].map(fixture);
  expect(requiredRegression.labels.qualification).toBe("required");
  for (const control of sdkControls) {
    expect(control.pairId).toBe("pair_sdk_retry_b");
    expect(control.variant).toBe("control");
    expect(control.labels.qualification).toBe("supporting");
  }

  const runs: RunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  for (const repeat of [1, 2, 3]) {
    runs.push(
      runFor(
        "p",
        requiredRegression,
        repeat,
        resultFor(requiredRegression, [baseFinding(requiredRegression, { axes: ["A6"], blocking: true })]),
      ),
    );
    adjudications.push(adjudicateFor("p", requiredRegression, repeat, [requiredLabel]));
    for (const control of sdkControls) {
      const forbidden = control.labels.forbiddenFindings[0]!;
      const findings = repeat === 1 ? [baseFinding(control, { axes: ["A6"], blocking: true })] : [];
      runs.push(runFor("p", control, repeat, resultFor(control, findings)));
      adjudications.push(adjudicateFor("p", control, repeat, repeat === 1 ? [forbidden.labelId] : []));
    }
  }

  const report = scoreEvaluation({
    fixtures: [requiredRegression, ...sdkControls],
    policyVersions: v2Policies("p"),
    runs,
    adjudications,
    minimumRepeats: 3,
  });
  for (const control of sdkControls) {
    const run = report.runs.find((entry) => entry.fixtureId === control.fixtureId && entry.repeat === 1)!;
    expect(run.judged).toBe(true);
    expect(run.result!.falseBlock).toBe(true);
  }
  const policy = report.policies[0]!;
  expect(policy.controls.falseBlockRunCount).toBe(sdkControls.length);
  expect(policy.qualification.passed).toBe(false);
  for (const control of sdkControls) {
    const forbidden = control.labels.forbiddenFindings[0]!;
    expect(policy.qualification.issues).toContainEqual(
      expect.objectContaining({
        fixtureId: control.fixtureId,
        pairId: "pair_sdk_retry_b",
        variant: "control",
        repeat: 1,
        code: "false_block",
        labelIds: [forbidden.labelId],
      }),
    );
  }
});

test("#442-qualify: paired qualification audit rejects an asymmetric extra repeat between matching policies", () => {
  const regression = paired("pair_sole_route", "regression");
  const control = paired("pair_sole_route", "control");
  const label = regression.labels.expectedFindings[0]!.labelId;
  const complete = "paired-complete";
  const incomplete = "paired-incomplete";
  const runs: RunRecord[] = [];
  const adjudications: RunAdjudication[] = [];
  const addRepeat = (policySha: string, repeat: number) => {
    runs.push(
      runFor(
        policySha,
        regression,
        repeat,
        resultFor(regression, [baseFinding(regression, { axes: ["A6"], blocking: true })]),
      ),
    );
    adjudications.push(adjudicateFor(policySha, regression, repeat, [label]));
    runs.push(runFor(policySha, control, repeat, resultFor(control, [])));
    adjudications.push(adjudicateFor(policySha, control, repeat, []));
  };
  for (const repeat of [1, 2, 3]) {
    addRepeat(complete, repeat);
    addRepeat(incomplete, repeat);
  }
  addRepeat(complete, 4);

  const report = scoreEvaluation({
    fixtures: [regression, control],
    policyVersions: v2Policies(complete, incomplete),
    runs,
    adjudications,
    minimumRepeats: 3,
  });
  const incompletePolicy = report.policies.find((policy) => policy.policySha === incomplete)!;
  expect(incompletePolicy.qualification.passed).toBe(false);
  expect(incompletePolicy.qualification.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        fixtureId: regression.fixtureId,
        pairId: "pair_sole_route",
        variant: "regression",
        repeat: 4,
        code: "missing_run",
      }),
      expect.objectContaining({
        fixtureId: control.fixtureId,
        pairId: "pair_sole_route",
        variant: "control",
        repeat: 4,
        code: "missing_run",
      }),
    ]),
  );
});

test("#442-qualify: excludes regression runs with unexpected blocking findings from cleanRunCount", () => {
  const regression = paired("pair_sole_route", "regression");
  const label = regression.labels.expectedFindings[0]!;
  const unrelated = baseFinding(regression, {
    title: "Unrelated blocking finding",
    explanation: "An unrelated blocking claim is not part of the confirmed root cause.",
    action: "Remove the unrelated claim.",
    blocking: true,
    axes: ["A6"],
  });
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("p"),
    runs: [
      runFor(
        "p",
        regression,
        1,
        resultFor(regression, [baseFinding(regression, { axes: ["A6"], blocking: true }), unrelated]),
      ),
    ],
    adjudications: [adjudicateFor("p", regression, 1, [label.labelId, null])],
    minimumRepeats: 1,
  });
  const run = report.runs[0]!;
  expect(run.result!.falseBlock).toBe(true);
  expect(run.result!.missedLabels).toEqual([]);
  expect(run.result!.dispositionErrors).toEqual([]);
  expect(run.result!.duplicateFindingCount).toBe(0);
  const policy = report.policies[0]!;
  expect(policy.qualification.passed).toBe(false);
  expect(policy.qualification.issues.map((issue) => issue.code)).toContain("unexpected_blocking");
  expect(policy.regressions.cleanRunCount).toBe(0);
  expect(policy.regressions.cleanRunRate).toBe(0);
});

test("#75-review: baseline v1 detects semantically identical A2 findings without an A6 axis", () => {
  const regression = paired("pair_sole_route", "regression");
  const label = regression.labels.expectedFindings[0]!;
  expect(label.axesAnyOf).toEqual(["A6"]);
  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: [{ policySha: "v1-baseline", version: BASELINE_VERSION }],
    runs: [
      runFor(
        "v1-baseline",
        regression,
        1,
        resultForV1(regression, [baselineFinding(regression, { axes: ["A2"], blocking: true })]),
      ),
    ],
    adjudications: [adjudicateFor("v1-baseline", regression, 1, [label.labelId])],
    minimumRepeats: 1,
  });
  const run = report.runs[0]!;
  expect(run.valid).toBe(true);
  expect(run.judged).toBe(true);
  expect(run.result!.detectedLabels).toEqual([label.labelId]);
  expect(run.result!.missedLabels).toEqual([]);
  expect(run.result!.dispositionErrors).toEqual([]);
  expect(run.result!.detectionRate).toBe(1);
  const policy = report.policies[0]!;
  expect(policy.regressions.detectionRate).toBe(1);
  expect(policy.regressions.cleanRunCount).toBe(1);
  expect(policy.qualification.passed).toBe(true);
  expect(policy.qualification.issues).toEqual([]);
});

test("#75-review: baseline v1 controls do not require candidate-only A6 coverage", () => {
  const internalControl = fixture("fx_a5e147");
  expect(internalControl.labels.requiresCoverageExplanation).toBe(true);
  const report = scoreEvaluation({
    fixtures: [internalControl],
    policyVersions: [{ policySha: "v1-baseline", version: BASELINE_VERSION }],
    runs: [runFor("v1-baseline", internalControl, 1, resultForV1(internalControl, []))],
    adjudications: [adjudicateFor("v1-baseline", internalControl, 1, [])],
    minimumRepeats: 1,
  });
  const run = report.runs[0]!;
  expect(run.valid).toBe(true);
  expect(run.judged).toBe(true);
  expect(run.adjudication).toBe("complete");
  expect(run.result!.falseBlock).toBe(false);
  expect(run.coverageRequired).toBe(false);
  expect(run.coverageSatisfied).toBeNull();
  const policy = report.policies[0]!;
  expect(policy.controls.falseBlockRate).toBe(0);
  expect(policy.coverage).toEqual({ requiredRunCount: 0, satisfiedRunCount: 0, rate: null });
  expect(policy.qualification.passed).toBe(true);
  expect(policy.qualification.issues).toEqual([]);
});

test("rejects duplicate runs, unknown fixtures and unmatched adjudications", () => {
  const regression = paired("pair_sole_route", "regression");
  const valid = resultFor(regression, []);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: v2Policies("p"),
      runs: [
        {
          policySha: "p",
          fixtureId: "unknown_fixture",
          repeat: 1,
          status: "completed",
          result: valid,
        },
      ],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: v2Policies("p"),
      runs: [runFor("p", regression, 1, valid), runFor("p", regression, 1, valid)],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: v2Policies("p"),
      runs: [],
      adjudications: [adjudicateFor("p", regression, 1, [])],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression, regression],
      policyVersions: [],
      runs: [],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: v2Policies("p"),
      runs: [runFor("p", regression, 0, valid)],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: [
        { policySha: "p", version: CANDIDATE_VERSION },
        { policySha: "p", version: BASELINE_VERSION },
      ],
      runs: [],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: v2Policies("p"),
      runs: [runFor("other", regression, 1, valid)],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(() =>
    scoreEvaluation({
      fixtures: [regression],
      policyVersions: [{ policySha: "p", version: "v3" as unknown as EvaluationPolicyVersion }],
      runs: [],
      adjudications: [],
      minimumRepeats: 1,
    }),
  ).toThrow(TypeError);
  expect(evaluationKey("p", regression.fixtureId, 1)).toBe(`p\u0000${regression.fixtureId}\u00001`);
});

test("#404-red: accepts and scores a terminal result whose finding carries hostConfirmation", () => {
  const regression = paired("pair_sole_route", "regression");
  const label = regression.labels.expectedFindings[0]!;
  const hostConfirmation = findingEvidence(regression);
  const result = resultFor(regression, [
    baseFinding(regression, { axes: ["A6"], hostConfirmation: [hostConfirmation] }),
  ]);

  expect(validateReviewResultV2(regression, result)).toEqual([]);

  const report = scoreEvaluation({
    fixtures: [regression],
    policyVersions: v2Policies("p"),
    runs: [runFor("p", regression, 1, result)],
    adjudications: [adjudicateFor("p", regression, 1, [label.labelId])],
    minimumRepeats: 1,
  });
  const run = report.runs[0]!;
  expect(run.valid).toBe(true);
  expect(run.validation).toEqual([]);
  expect(run.judged).toBe(true);
  expect(run.result!.detectedLabels).toEqual([label.labelId]);
});
