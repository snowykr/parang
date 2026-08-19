import type { ReviewInputV1 } from "../contracts/review-input.js";
import { BundleTool, type BundleReaderDescriptorV1 } from "../review/bundle-tool.js";
import type { Uuid } from "../contracts/schemas.js";
import type { SealedEvidenceTool } from "../review/types.js";
import type { materializeExactHeadBundle } from "./production-evidence.js";
const routeReaderId: Readonly<Record<"P1" | "P2" | "P3" | "P4" | "P5" | "Challenger1" | "Challenger2" | "Synthesizer", Uuid>> = {
  P1: "10000000-0000-5000-8000-000000000001" as Uuid, P2: "10000000-0000-5000-8000-000000000002" as Uuid,
  P3: "10000000-0000-5000-8000-000000000003" as Uuid, P4: "10000000-0000-5000-8000-000000000004" as Uuid,
  P5: "10000000-0000-5000-8000-000000000005" as Uuid, Challenger1: "10000000-0000-5000-8000-000000000006" as Uuid,
  Challenger2: "10000000-0000-5000-8000-000000000007" as Uuid, Synthesizer: "10000000-0000-5000-8000-000000000008" as Uuid,
};
export type ReviewRoute = keyof typeof routeReaderId;
export function createReviewSessions(sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, input: ReviewInputV1): Readonly<{ sessions: Map<string, SealedEvidenceTool[]>; toolForRoute: (route: ReviewRoute, sessionId?: string) => SealedEvidenceTool; toolsForRoute: (route: ReviewRoute, sessionId?: string) => readonly SealedEvidenceTool[] }> {
  const sessions = new Map<string, SealedEvidenceTool[]>();
  const key = (route: ReviewRoute, sessionId?: string): string => `${route}:${sessionId ?? route}`;
  const toolForRoute = (route: ReviewRoute, sessionId?: string): SealedEvidenceTool => {
    const descriptor: BundleReaderDescriptorV1 = { readerId: routeReaderId[route], inputDigest: input.inputDigest, rootDigest: sealed.bundle.rootDigest, allowedEntryKinds: ["blob", "diff", "manifest", "line_map", "policy", "goal", "context", "intent", "callsite_index", "ci", "protection"], allowedEntryIds: sealed.bundle.entries.map((entry) => entry.entryId), maxChunkBytes: 1_048_576, maxTotalBytes: 16_777_216, expiresAt: sealed.bundle.expiresAt };
    const reader = new BundleTool(descriptor, sealed.bundle, input, sealed.entries);
    const tool: SealedEvidenceTool = { name: "parang_bundle_read", call: (request: unknown) => reader.call(request as never), transcript: () => reader.transcript(), transcriptDigest: () => reader.transcriptDigest() };
    const routeSessions = sessions.get(key(route, sessionId)) ?? [];
    routeSessions.push(tool); sessions.set(key(route, sessionId), routeSessions);
    return tool;
  };
  return { sessions, toolForRoute, toolsForRoute: (route, sessionId) => sessions.get(key(route, sessionId)) ?? [] };
}
export function hasMeaningfulCoverage(tool: SealedEvidenceTool): boolean { return tool.transcript().calls.some((call) => call.status === "ok" && call.resultEntryIds.length > 0 && call.rawBytes > 0); }
export function hasReadEvidence(tool: SealedEvidenceTool, entryId: Uuid): boolean { return tool.transcript().calls.some((call) => call.status === "ok" && call.op === "read" && call.resultEntryIds.includes(entryId) && call.rawBytes > 0); }
