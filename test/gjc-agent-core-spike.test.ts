import { describe, expect, test } from "bun:test";
import { Agent, type AgentTool } from "@gajae-code/agent-core";

const sealedReader: AgentTool = {
  name: "parang_bundle_read",
  label: "Parang bundle reader",
  description: "Reads only the host-sealed review bundle.",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ content: [{ type: "text", text: "{}" }] }),
};

describe("GJC agent-core spike", () => {
  test("starts with only the caller-provided sealed reader", () => {
    const agent = new Agent({ initialState: { tools: [sealedReader] } });

    expect(agent.state.tools.map((tool) => tool.name)).toEqual(["parang_bundle_read"]);
  });
});
