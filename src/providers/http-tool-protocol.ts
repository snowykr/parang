import type { ProviderRequest } from "./types.js";

export const MAX_PROVIDER_READ_BYTES = 262_144;

export function toolDeclaration(request: ProviderRequest): object | undefined {
  if (request.tool === undefined) return undefined;
  return {
    type: "function",
    name: request.tool.name,
    description: "Read sealed review evidence. Use op=list with cursor/limit, op=read with entryId/offset/length, or op=search with query/maxResults.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["op", "args"],
      properties: {
        op: { enum: ["list", "read", "search"] },
        args: {
          type: "object",
          additionalProperties: false,
          properties: {
            cursor: { type: ["string", "null"], description: "list only; null for the first page" },
            limit: { type: "integer", minimum: 1, maximum: 100, description: "list only" },
            entryId: { type: "string", description: "read only" },
            offset: { type: "integer", minimum: 0, description: "read only" },
            length: { type: "integer", minimum: 1, maximum: MAX_PROVIDER_READ_BYTES, description: "read only" },
            query: { type: "string", maxLength: 512, description: "search only" },
            maxResults: { type: "integer", minimum: 1, maximum: 20, description: "search only" },
          },
        },
      },
    },
  };
}
