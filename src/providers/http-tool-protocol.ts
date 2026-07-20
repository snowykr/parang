import type { ProviderRequest } from "./types.js";

export function toolDeclaration(request: ProviderRequest): object | undefined {
  if (request.tool === undefined) return undefined;
  return {
    type: "function",
    name: request.tool.name,
    description: "Read sealed review evidence. Match args to op exactly: list uses cursor and limit; read uses entryId, offset, and length; search uses query and maxResults.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["tool", "callIndex", "op", "args"],
      properties: {
        tool: { const: request.tool.name },
        callIndex: { type: "integer", minimum: 0 },
        op: { enum: ["list", "read", "search"] },
        args: {
          type: "object",
          additionalProperties: false,
          properties: {
            cursor: { type: ["string", "null"], description: "list only; null for the first page" },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "list only" },
            entryId: { type: "string", description: "read only" },
            offset: { type: "integer", minimum: 0, description: "read only" },
            length: { type: "integer", minimum: 1, maximum: 8192, description: "read only" },
            query: { type: "string", maxLength: 512, description: "search only" },
            maxResults: { type: "integer", minimum: 1, maximum: 20, description: "search only" },
          },
        },
      },
    },
  };
}
