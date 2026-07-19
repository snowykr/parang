import { canonicalJsonSha256, type JsonValue } from "../contracts/canonical.js";

export const securityRules = ["SEC-AUTH", "SEC-SECRET", "SEC-INPUT", "SEC-NET", "SEC-FS", "SEC-CRYPTO", "SEC-SUPPLY", "SEC-PRIVACY"] as const;
export type SecurityRule = (typeof securityRules)[number];
export interface SecurityEntry { readonly id: string; readonly path: string; readonly text?: string; readonly imports?: readonly string[]; readonly calls?: readonly string[]; readonly dynamicEdges?: readonly string[]; readonly parseError?: string; }
export interface DetectorInputV1 { readonly resultId: string; readonly runId: string; readonly inputDigest: string; readonly createdAt: string; readonly changedEntryIds: readonly string[]; readonly entries: readonly SecurityEntry[]; }
export interface DetectorMatchV1 { readonly ruleId: SecurityRule; readonly entryId: string; readonly signal: string }
export interface DetectorResultV1 { readonly schemaVersion: 1; readonly resultId: string; readonly runId: string; readonly inputDigest: string; readonly version: "1"; readonly rules: readonly SecurityRule[]; readonly matches: readonly DetectorMatchV1[]; readonly traversal: Readonly<{ entryIds: readonly string[]; edges: readonly Readonly<{ from: string; to: string }>[]; depth: 2; cycleSet: readonly string[] }>; readonly unknowns: readonly string[]; readonly digest: string; readonly createdAt: string; }

const signals: Readonly<Record<SecurityRule, readonly RegExp[]>> = {
  "SEC-AUTH": [/\bauth(?:entication|orization)?\b/i, /\b(jwt|oauth|session|permission|role)\b/i], "SEC-SECRET": [/\b(api[_-]?key|secret|password|token|private[_-]?key)\b/i], "SEC-INPUT": [/\b(eval|exec|deserialize|parse|redirect|query)\b/i], "SEC-NET": [/\b(fetch|https?:\/\/|socket|request|axios)\b/i], "SEC-FS": [/\b(readFile|writeFile|unlink|path\.join|open)\b/i], "SEC-CRYPTO": [/\b(crypto|encrypt|decrypt|hash|cipher|random)\b/i], "SEC-SUPPLY": [/\b(package\.json|lockfile|dependency|npm|bun\.lock)\b/i], "SEC-PRIVACY": [/\b(email|address|phone|personal.?data|pii)\b/i],
};
function sorted(values: Iterable<string>): string[] { return [...new Set(values)].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))); }
/** Server-only security detector. */
export function detectSecurityApplicability(input: DetectorInputV1): DetectorResultV1 {
  const byId = new Map(input.entries.map((entry) => [entry.id, entry]));
  if (byId.size !== input.entries.length || input.changedEntryIds.length === 0 || new Set(input.changedEntryIds).size !== input.changedEntryIds.length || input.changedEntryIds.some((id) => !byId.has(id))) throw new TypeError("detector entries and changed entries must be unique, present, and nonempty");
  const unknowns: string[] = []; const ids = new Set<string>(); const edges: { from: string; to: string }[] = []; const cycles = new Set<string>();
  const visit = (id: string, depth: number, ancestry: ReadonlySet<string>): void => {
    const entry = byId.get(id)!;
    ids.add(id);
    if (entry.parseError) unknowns.push(`parser failure ${id}: ${entry.parseError}`);
    for (const dynamic of entry.dynamicEdges ?? []) unknowns.push(`dynamic edge ${id}: ${dynamic}`);
    if (depth === 2) return;
    for (const target of [...(entry.imports ?? []), ...(entry.calls ?? [])]) {
      if (!byId.has(target)) { unknowns.push(`unresolved edge ${id}->${target}`); continue; }
      edges.push({ from: id, to: target });
      if (ancestry.has(target)) { cycles.add(id); cycles.add(target); continue; }
      visit(target, depth + 1, new Set([...ancestry, target]));
    }
  };
  for (const id of input.changedEntryIds) visit(id, 0, new Set([id]));
  const matches: DetectorMatchV1[] = []; const ruleSet = new Set<SecurityRule>();
  for (const id of sorted(ids)) for (const rule of securityRules) {
    const entry = byId.get(id)!; const source = `${entry.path}\n${entry.text ?? ""}`;
    const hit = signals[rule].find((pattern) => pattern.test(source));
    if (hit) { ruleSet.add(rule); matches.push({ ruleId: rule, entryId: id, signal: hit.source.slice(0, 512) }); }
  }
  const provisional = { schemaVersion: 1 as const, resultId: input.resultId, runId: input.runId, inputDigest: input.inputDigest, version: "1" as const, rules: sorted(ruleSet) as SecurityRule[], matches, traversal: { entryIds: sorted(ids), edges: edges.sort((a, b) => Buffer.from(`${a.from}\0${a.to}`).compare(Buffer.from(`${b.from}\0${b.to}`))), depth: 2 as const, cycleSet: sorted(cycles) }, unknowns: sorted(unknowns), createdAt: input.createdAt };
  return Object.freeze({ ...provisional, digest: canonicalJsonSha256(provisional as unknown as JsonValue) });
}
