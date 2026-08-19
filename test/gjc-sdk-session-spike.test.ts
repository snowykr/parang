import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";

const sealedReader = {
  name: "parang_bundle_read",
  label: "Parang bundle reader",
  description: "Reads only the host-sealed review bundle.",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ content: [{ type: "text" as const, text: "{}" }] }),
};

describe("GJC direct SDK session spike", () => {
  test("activates LunaMaxxing with exactly the sealed reader", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "parang-gjc-sdk-"));
    try {
      const settings = await Settings.init({ cwd: "/tmp", agentDir });
      settings.override("goal.enabled", false);
      const result = await createAgentSession({
        cwd: "/tmp",
        agentDir,
        settings,
        activeModelProfile: "lunamaxxing",
        toolNames: [],
        customTools: [sealedReader],
        disableExtensionDiscovery: true,
        enableMcpAutoload: false,
        enableLsp: false,
        skills: [],
        rules: [],
        contextFiles: [],
        promptTemplates: [],
        slashCommands: [],
      });
      try {
        expect(result.session.agent.state.tools.map((tool) => tool.name)).toEqual(["parang_bundle_read"]);
      } finally {
        await result.session.dispose();
      }
    } finally {
      await rm(agentDir, { recursive: true, force: true });
    }
  });
});
