/**
 * Host-side credential authority for review sessions.
 *
 * The review worker must not import the pinned SDK itself: that module graph
 * installs process-wide crash and signal handlers on import, which would
 * override the worker's own graceful shutdown. This entry runs in a dedicated
 * host child, owns the real provider store, and serves the SDK auth-broker
 * protocol on loopback. Reviews receive only the endpoint and a bearer token.
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { AuthStorage, startAuthBroker } from "@gajae-code/ai/core";
import { reviewConfigValueResolver } from "./gjc-review-provider-view.js";

const agentDir = process.env.PARANG_REVIEW_AUTH_AGENT_DIR;
if (!agentDir) throw new TypeError("Review auth broker requires its provider directory");
// Custody metadata is not model context; the worker passes it for startup only.
delete process.env.PARANG_REVIEW_AUTH_AGENT_DIR;

const storage = await AuthStorage.create(join(agentDir, "agent.db"), {
  configValueResolver: reviewConfigValueResolver,
  sourceLabel: "review auth broker",
});
const token = randomBytes(32).toString("base64url");
const handle = startAuthBroker({
  storage,
  bind: "127.0.0.1:0",
  bearerTokens: [token],
  version: "parang-review",
  // Reviews refresh on demand; a background sweep would rotate credentials
  // while no review is running.
  disableRefresher: true,
});
let closing = false;
const close = (code: number): void => {
  if (closing) return;
  closing = true;
  void handle.close().finally(() => {
    storage.close();
    process.exit(code);
  });
};
// The worker holds the write end of stdin; EOF means the worker is gone.
process.stdin.on("end", () => close(0));
process.stdin.on("close", () => close(0));
process.stdin.resume();
process.stdout.write(`${JSON.stringify({ url: handle.url, token })}\n`);
