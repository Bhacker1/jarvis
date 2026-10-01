// Tiny stdio MCP server used by the connector tests (run with `bun`).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

const server = new McpServer({ name: "echo-fixture", version: "1.2.3" });

server.registerTool(
  "echo",
  { description: "Echoes the text back.", inputSchema: { text: z.string().describe("Text to echo"), upper: z.boolean().optional().describe("Uppercase it") } },
  async ({ text, upper }) => ({ content: [{ type: "text", text: upper ? text.toUpperCase() : text }] }),
);

server.registerTool("weird.name/With Spaces", { description: "Returns an image and structured data." }, async () => ({
  content: [
    { type: "text", text: "pixel" },
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
  ],
  structuredContent: { ok: true, n: 1 },
}));

server.registerTool("fail", { description: "Always errors." }, async () => ({ content: [{ type: "text", text: "boom" }], isError: true }));

const transport = new StdioServerTransport();
await server.connect(transport);
