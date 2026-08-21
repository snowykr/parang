import type { GjcLaneFailureCategory } from "../providers/gjc-review-broker-protocol.js";

export interface LaneTerminalMessage {
  readonly stopReason?: string;
  readonly text?: string;
}

/** Classifies the SDK terminal assistant message before schema extraction. */
export function classifyLaneTerminalMessage(message: LaneTerminalMessage): GjcLaneFailureCategory | undefined {
  if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "abort") return "assistant_error";
  if (message.stopReason === "length") return "assistant_truncated";
  if (message.text === undefined || message.text.trim().length === 0) return "no_completion_text";
  return undefined;
}
