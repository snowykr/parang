import { mkdir, writeFile } from "node:fs/promises";

import type { ParangConfig } from "../src/config/types.js";
import type { ProviderAdapterMap, ProviderRequest } from "../src/providers/types.js";
import type { ReviewJob } from "../src/storage/repositories.js";

export const headSha = "a".repeat(40);
export const baseSha = "b".repeat(40);
export const reviewConfigId = "d".repeat(64);
export const job: ReviewJob = {
  id: "11111111-1111-4111-8111-111111111111",
  repositoryId: "repo-1",
  pullRequestNumber: 7,
  headSha,
  baseSha,
  reviewConfigId,
  state: "RUNNING",
  requestedAt: "2026-01-01T00:00:00.000Z",
  claimToken: "22222222-2222-4222-8222-222222222222",
};
export const config: ParangConfig = {
  providers: {},
  repositories: [{ id: "repo-1", provider: "github", externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, mergeMode: "auto", reviewConfigId }],
};

function routeInput(prompt: string): { readonly runId: string; readonly inputDigest: string; readonly headSha: string; readonly baseSha: string } {
  const encoded = prompt.trimEnd().split("\n").at(-1);
  if (encoded === undefined) throw new Error("Prompt did not contain sealed route input");
  const decoded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { readonly runId: string; readonly inputDigest: string; readonly headSha: string; readonly baseSha: string };
  return { runId: decoded.runId, inputDigest: decoded.inputDigest, headSha: decoded.headSha, baseSha: decoded.baseSha };
}

function output(request: ProviderRequest): string {
  const metadata = routeInput(request.prompt);
  const payload = request.routeId === "Challenger1"
    ? { results: [], missedFindings: [] }
    : request.routeId === "Synthesizer"
      ? { summary: "No findings.", limitations: [] }
      : { perspectiveId: request.routeId, completion: "COMPLETE", findings: [], limitations: [] };
  const kind = request.routeId.startsWith("P") ? "primary" : request.routeId.toLowerCase();
  return JSON.stringify({ schemaVersion: 1, ...metadata, kind, payload });
}

function adapterMap(invoke: (request: ProviderRequest) => Promise<void>): ProviderAdapterMap {
  const adapter = (providerId: keyof ProviderAdapterMap) => ({
    providerId,
    invoke: async (request: ProviderRequest) => {
      await invoke(request);
      return { kind: "success" as const, output: output(request) };
    },
  });
  return {
    codex_oauth: adapter("codex_oauth"),
    kimi_code_oauth: adapter("kimi_code_oauth"),
    opencode_go_api: adapter("opencode_go_api"),
    openrouter_api: adapter("openrouter_api"),
  };
}

export function adapters(indexReads: string[]): ProviderAdapterMap {
  return adapterMap(async (request) => {
    if (request.routeId !== "P1" || request.tool === undefined) return;
    const listed = request.tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 20 } }) as { entries: readonly { entryId: string; kind: string }[] };
    const index = listed.entries.find((entry) => entry.kind === "callsite_index");
    if (index === undefined) throw new Error("Missing sealed callsite index");
    const read = request.tool.call({ tool: "parang_bundle_read", callIndex: 1, op: "read", args: { entryId: index.entryId, offset: 0, length: 1_024 } }) as { base64Bytes: string };
    indexReads.push(Buffer.from(read.base64Bytes, "base64").toString("utf8"));
  });
}

export function adaptersReadingSourceForEveryRoute(): ProviderAdapterMap {
  return adapterMap(async (request) => {
    if (request.tool === undefined) return;
    const listed = request.tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 20 } }) as { entries: readonly { entryId: string; kind: string }[] };
    const source = listed.entries.find((entry) => entry.kind === "blob");
    if (source === undefined) throw new Error("Missing sealed source entry");
    request.tool.call({ tool: "parang_bundle_read", callIndex: 1, op: "read", args: { entryId: source.entryId, offset: 0, length: 1_024 } });
  });
}

export function adaptersWithCompleteCoverage(): ProviderAdapterMap {
  return adapterMap(async (request) => {
    if (request.tool === undefined) return;
    const listed = request.tool.call({ tool: "parang_bundle_read", callIndex: 0, op: "list", args: { cursor: null, limit: 20 } }) as { entries: readonly { entryId: string; kind: string; size: number }[] };
    const required = listed.entries.filter((entry) => entry.kind === "blob" || entry.kind === "diff" || entry.kind === "manifest");
    const ci = listed.entries.find((entry) => entry.kind === "ci");
    if (required.length === 0 || ci === undefined) throw new Error("Missing sealed review evidence");
    let callIndex = 1;
    for (const entry of required) {
      request.tool.call({ tool: "parang_bundle_read", callIndex: callIndex++, op: "read", args: { entryId: entry.entryId, offset: 0, length: entry.size } });
    }
    if (request.routeId === "P4") request.tool.call({ tool: "parang_bundle_read", callIndex, op: "read", args: { entryId: ci.entryId, offset: 0, length: ci.size } });
  });
}

export async function populateCheckout(destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  await writeFile(`${destination}/reviewed.ts`, "export const sealed = true;\n");
}
