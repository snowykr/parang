import { Refusal } from "./errors.js";

export const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The version of a release tag vX.Y.Z; undefined for any other tag. */
export function taggedVersion(tag: string): string | undefined {
  const version = tag.slice(1);
  return tag.startsWith("v") && semverPattern.test(version) ? version : undefined;
}

export interface IncludedPullRequest {
  readonly number: number;
  readonly title: string;
  /** Its squash commit on develop. */
  readonly commit: string;
}

/** A direct commit, a revert or a commit without one clear pull request, with the reviewer's note. */
export interface ReviewedCommit {
  readonly commit: string;
  readonly subject: string;
  readonly note: string;
}

export interface ResolvedIssue {
  readonly number: number;
  readonly title: string;
  readonly kind: "fix" | "change";
  readonly pullRequests: readonly number[];
}

export interface RelatedIssue {
  readonly number: number;
  readonly reason: string;
}

/**
 * The reviewed source and scope of one release, tracked as `releases/X.Y.Z.json` in the candidate.
 * It cannot name the candidate's own commit or tree; those come from the pull request head.
 */
export interface Manifest {
  readonly schema: 1;
  readonly repository: string;
  readonly version: string;
  readonly date: string;
  /** The stable release this one follows, and the develop commit it was made from. */
  readonly previous: { readonly tag: string; readonly commit: string; readonly source: string };
  readonly mainBase: string;
  readonly source: string;
  readonly pullRequests: readonly IncludedPullRequest[];
  readonly reviewedCommits: readonly ReviewedCommit[];
  readonly issues: { readonly resolved: readonly ResolvedIssue[]; readonly related: readonly RelatedIssue[] };
  readonly compatibility: string;
}

export function manifestPath(version: string): string {
  return `releases/${version}.json`;
}

export function serializeManifest(manifest: Manifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

type Check = (value: unknown, at: string) => void;

const fail = (at: string, expected: string): never => {
  throw new Refusal(`${at} is not ${expected}`);
};
const text: Check = (value, at) => {
  if (typeof value !== "string" || value.trim() === "") fail(at, "a non-empty string");
};
const sha: Check = (value, at) => {
  if (typeof value !== "string" || !/^[0-9a-f]{40}$/.test(value)) fail(at, "a full commit SHA");
};
const number: Check = (value, at) => {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) fail(at, "an issue or pull request number");
};
const matches =
  (pattern: RegExp, expected: string): Check =>
  (value, at) => {
    if (typeof value !== "string" || !pattern.test(value)) fail(at, expected);
  };
const list =
  (item: Check): Check =>
  (value, at) => {
    if (!Array.isArray(value)) return fail(at, "a list");
    value.forEach((entry, index) => {
      item(entry, `${at}[${index}]`);
    });
  };
const optional =
  (item: Check): Check =>
  (value, at) => {
    if (value !== undefined) item(value, at);
  };
/** Exactly these fields: an unknown one is a misspelled or newer one, never ignored. */
const object =
  (fields: Record<string, Check>): Check =>
  (value, at) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return fail(at, "an object");
    for (const key of Object.keys(value)) if (!(key in fields)) throw new Refusal(`${at} has an unknown field ${key}`);
    for (const [key, check] of Object.entries(fields)) check((value as Record<string, unknown>)[key], `${at}.${key}`);
  };

const kind = matches(/^(fix|change)$/, '"fix" or "change"');

const manifestShape = object({
  schema: (value, at) => {
    if (value !== 1) fail(at, "1");
  },
  repository: matches(/^[\w.-]+\/[\w.-]+$/, "owner/name"),
  version: matches(semverPattern, "X.Y.Z"),
  date: matches(/^\d{4}-\d{2}-\d{2}$/, "a date"),
  previous: object({ tag: matches(/^v\d+\.\d+\.\d+$/, "vX.Y.Z"), commit: sha, source: sha }),
  mainBase: sha,
  source: sha,
  pullRequests: list(object({ number, title: text, commit: sha })),
  reviewedCommits: list(object({ commit: sha, subject: text, note: text })),
  issues: object({
    resolved: list(object({ number, title: text, kind, pullRequests: list(number) })),
    related: list(object({ number, reason: text })),
  }),
  compatibility: text,
});

function parseJson(content: string, name: string): unknown {
  try {
    return JSON.parse(content);
  } catch (error) {
    throw new Refusal(`${name} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function parseManifest(content: string, version: string): Manifest {
  const path = manifestPath(version);
  const value = parseJson(content, path);
  manifestShape(value, path);
  const manifest = value as Manifest;
  if (manifest.version !== version) throw new Refusal(`${path} is the manifest of ${manifest.version}`);
  return manifest;
}

/** What the operator decides before `prepare`: nothing in it is inferred from a mention. */
export interface Scope {
  readonly resolved: readonly {
    readonly number: number;
    readonly kind: "fix" | "change";
    readonly pullRequests?: readonly number[];
  }[];
  readonly related: readonly RelatedIssue[];
  readonly reviewedCommits: readonly { readonly commit: string; readonly note: string }[];
  readonly compatibility: string;
}

const scopeShape = object({
  resolved: list(object({ number, kind, pullRequests: optional(list(number)) })),
  related: list(object({ number, reason: text })),
  reviewedCommits: list(object({ commit: sha, note: text })),
  compatibility: text,
});

export function parseScope(content: string, name: string): Scope {
  const value = parseJson(content, name);
  scopeShape(value, name);
  const scope = value as Scope;
  const numbers = [...scope.resolved, ...scope.related].map((issue) => issue.number);
  const twice = numbers.find((issue, index) => numbers.indexOf(issue) !== index);
  if (twice !== undefined) throw new Refusal(`${name} lists #${twice} twice`);
  return scope;
}
