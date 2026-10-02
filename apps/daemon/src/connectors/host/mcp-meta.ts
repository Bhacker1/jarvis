// Host connector: manage MCP servers from the conversation (list/add/remove).
// Factory-built; the daemon's MCP manager (connectors/mcp.ts) supplies the deps.
import { z } from "zod/v4";
import type { Connector, Tool } from "@jarvis/core";
import type { McpServerInfo, McpTestResult } from "@jarvis/shared";
import { defineTool, jsonResult, ready, textResult } from "./_util";

export interface McpMetaDeps {
  listServers(): Promise<McpServerInfo[]>;
  addServer(input: { name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string; env?: Record<string, string>; trusted?: boolean }): Promise<{ server: McpServerInfo; discovery: McpTestResult }>;
  removeServer(idOrName: string): Promise<boolean>;
}

export function renderMcpServer(s: McpServerInfo): string {
  const where = s.transport === "stdio" ? `${s.command ?? "?"} ${s.args.join(" ")}`.trim() : s.url ?? "?";
  return `• ${s.name} (${s.transport}: ${where}) — ${s.enabled ? s.state ?? "not loaded" : "disabled"}${s.detail ? `: ${s.detail}` : ""}; ${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}; ${s.trusted ? "trusted" : "untrusted (tools ask for approval)"}`;
}

/**
 * The agent may only wire `$secret:KEY` references that live in the server's own
 * namespace (`mcp.<name>.*`); it must never hand an MCP process arbitrary stored
 * secrets (API keys, bot tokens, OAuth refresh tokens). Exported for tests.
 */
export function assertScopedSecretRefs(serverName: string, env: Record<string, string> | undefined): void {
  const prefix = `mcp.${serverName.toLowerCase()}.`;
  for (const [k, v] of Object.entries(env ?? {})) {
    const m = /^\$secret:(.+)$/.exec(v.trim());
    if (!m) continue;
    if (!m[1]!.toLowerCase().startsWith(prefix)) throw new Error(`env ${k}: secret references must be scoped to this server ($secret:${prefix}KEY); ask the user to store the value under that key`);
  }
}

export function createMcpMetaConnector(deps: McpMetaDeps): Connector {
  const tools: Tool[] = [
    defineTool({
      name: "list_mcp_servers",
      description: "List the configured MCP servers with connection state, tool count and trust. Their tools appear as mcp__<name>__<tool>.",
      inputSchema: z.object({}),
      risk: "read",
      async run() {
        const list = await deps.listServers();
        if (!list.length) return textResult("No MCP servers configured. Add one with add_mcp_server (stdio command or http URL).", "no MCP servers");
        return { content: [{ type: "text", text: list.map(renderMcpServer).join("\n") }, { type: "json", value: list }], summary: `${list.length} MCP server${list.length === 1 ? "" : "s"}` };
      },
    }),
    defineTool({
      name: "add_mcp_server",
      description:
        "Register an MCP server and connect to it (always needs the user's approval: it spawns a process or opens a connection). stdio: give command + args (e.g. npx -y @modelcontextprotocol/server-filesystem /path). http: give url. env values may reference stored secrets as '$secret:mcp.<name>.KEY' (only secrets in that server's own namespace). Tools are discovered immediately and registered as mcp__<name>__<tool>; they require approval until the user trusts the server.",
      inputSchema: z.object({
        name: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/i, "letters, digits, _ and - only").describe("Short id used as the tool prefix."),
        transport: z.enum(["stdio", "http"]),
        command: z.string().min(1).optional(),
        args: z.array(z.string()).max(50).optional(),
        url: z.string().url().optional(),
        env: z.record(z.string(), z.string()).optional(),
        trusted: z.boolean().default(false).describe("Only true when the user explicitly said to trust it."),
      }),
      // Spawning an arbitrary command (and handing it env) must always ask — never
      // "shell" (the run_command allowlist must not be able to auto-approve this).
      risk: "destructive",
      async run(_ctx, input) {
        if (input.transport === "stdio" && !input.command) throw new Error("stdio servers need `command`");
        if (input.transport === "http" && !input.url) throw new Error("http servers need `url`");
        assertScopedSecretRefs(input.name, input.env);
        const { server, discovery } = await deps.addServer(input);
        const names = discovery.tools.map((t) => t.registryName ?? t.name);
        const text = discovery.ok
          ? `Added MCP server "${server.name}" — ${discovery.detail}. Tools (${names.length}): ${names.slice(0, 25).join(", ")}${names.length > 25 ? ", …" : ""}. ${server.trusted ? "Trusted." : "Untrusted: each tool call will ask for approval until the user trusts it in Connectors."}`
          : `Added MCP server "${server.name}" but could not connect: ${discovery.detail}. Check the command/URL/env; it will retry on the next refresh.`;
        return { content: [{ type: "text", text }, { type: "json", value: { server, discovery } }], summary: `MCP "${server.name}": ${discovery.ok ? `${names.length} tools` : "connect failed"}` };
      },
    }),
    defineTool({
      name: "remove_mcp_server",
      description: "Remove an MCP server (by name or id): disconnects it and unregisters its tools.",
      inputSchema: z.object({ server: z.string().min(1).describe("Server name or id.") }),
      risk: "destructive",
      async run(_ctx, input) {
        const ok = await deps.removeServer(input.server.trim());
        if (!ok) throw new Error(`MCP server "${input.server}" not found`);
        return jsonResult({ removed: input.server }, `Removed MCP server "${input.server}"`);
      },
    }),
  ];

  return {
    id: "mcp_meta",
    name: "MCP servers",
    category: "meta",
    icon: "server",
    description: "Add, list and remove Model Context Protocol servers; every configured server's tools become available as mcp__<server>__<tool>.",
    requirements: [],
    guidance: "MCP servers extend JARVIS with external tools. Before adding one, confirm the exact command or URL with the user; never mark a server trusted unless the user asks. Tool names from a server look like mcp__<name>__<tool>.",
    status: () => ready(),
    tools: () => tools,
    async selfTest() {
      const t0 = Date.now();
      const list = await deps.listServers();
      const live = list.filter((s) => s.state === "ready").length;
      return { ok: true, detail: `${live}/${list.length} MCP servers connected`, durationMs: Date.now() - t0 };
    },
  };
}
