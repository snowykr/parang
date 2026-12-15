import type { ReviewAgentJournal } from "../../src/runtime/review-agent-journal.js";
import {
  type ReviewAttemptDescriptor,
  reviewAttemptDescriptorDigest,
} from "../../src/runtime/review-agent-protocol.js";

/** Admit an attempt the way a resident does: a direct source starts only after its original preparation. */
export function startPreparedAttempt(
  journal: ReviewAgentJournal,
  descriptor: ReviewAttemptDescriptor,
  limit: number,
  agentId: string,
  now = Date.now(),
): ReturnType<ReviewAgentJournal["start"]> {
  journal.prepare(descriptor, limit, agentId, now);
  journal.enterPreparation(descriptor.attemptId, reviewAttemptDescriptorDigest(descriptor), agentId);
  return journal.start(descriptor, limit, now, agentId);
}
