/**
 * Host-side credential authority for review sessions.
 *
 * The review worker must not import the pinned SDK itself: that module graph
 * installs process-wide crash and signal handlers on import, which would
 * override the worker's own graceful shutdown. This entry runs in a dedicated
 * host child, owns the real provider store, resolves the startup-auth snapshot,
 * and serves the SDK auth-broker protocol on loopback. Reviews receive only the
 * endpoint, a bearer token and that non-secret snapshot.
 */

import { randomBytes } from "node:crypto";
// Load first: this installs the trusted agent/home environment (including
// `<GJC_CODING_AGENT_DIR>/.env`) before anything resolves a credential name.
import "@gajae-code/utils/env";
import { join } from "node:path";
import { AuthStorage, startAuthBroker } from "@gajae-code/ai/core";
import { resolveStartupAuthConfig } from "@gajae-code/coding-agent/session/startup-auth-config";
import { resolveReviewConfigValue, reviewConfigValueResolver } from "./gjc-review-provider-view.js";
import { DUMPABLE_HARDENING_FAILURE_NOTICE, disableProcessDumpable } from "./process-hardening.js";

// This host process holds the real provider store. Other same-uid processes
// (including a model-invoked shell in the review sandbox, which shares the host
// PID namespace) must not read its /proc/<pid>/mem, root, fd or environ.
if (!disableProcessDumpable()) process.stderr.write(`${DUMPABLE_HARDENING_FAILURE_NOTICE}\n`);

const agentDir = process.env.PARANG_REVIEW_AUTH_AGENT_DIR;
if (!agentDir) throw new TypeError("Review auth broker requires its provider directory");
// Custody metadata is not model context; the worker passes it for startup only.
delete process.env.PARANG_REVIEW_AUTH_AGENT_DIR;

const startupAuth = await resolveStartupAuthConfig(agentDir);
const external = startupAuth.broker;
let close: (code: number) => void;
let endpoint: { url: string; token: string };
if (external !== null) {
  // The provider store already delegates to an external authority; serving a
  // second local one would split refresh ownership.
  endpoint = { url: external.url, token: external.token };
  close = (code: number): void => process.exit(code);
} else {
  const storage = await AuthStorage.create(join(agentDir, "agent.db"), {
    configValueResolver: reviewConfigValueResolver,
    sourceLabel: "review auth broker",
  });
  // Stored api_key rows name a credential config (often an environment variable
  // such as OPENAI_API_KEY). This host owns the provider environment, so it
  // materializes that name before serving it: the review process has only the
  // scrubbed view and must never need `<agentDir>/.env` to hold a real key.
  const exportSnapshot = storage.exportSnapshot.bind(storage);
  storage.exportSnapshot = () => {
    const snapshot = exportSnapshot();
    return {
      ...snapshot,
      credentials: snapshot.credentials.map((entry) => {
        if (entry.credential.type !== "api_key") return entry;
        const key = resolveReviewConfigValue(entry.credential.key);
        return key === entry.credential.key ? entry : { ...entry, credential: { ...entry.credential, key } };
      }),
    };
  };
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
  endpoint = { url: handle.url, token };
  let closing = false;
  close = (code: number): void => {
    if (closing) return;
    closing = true;
    void handle.close().finally(() => {
      storage.close();
      process.exit(code);
    });
  };
}
// The worker holds the write end of stdin; EOF means the worker is gone.
process.stdin.on("end", () => close(0));
process.stdin.on("close", () => close(0));
process.stdin.resume();
process.stdout.write(`${JSON.stringify({ ...endpoint, startupAuth })}\n`);
