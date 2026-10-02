// MCP client connector factory (spec §10 "Meta → mcp", §2 policy).
//
//   createMcpConnector({ server }) → Connector whose tools are discovered from the
//   MCP server (stdio or HTTP) and registered as `mcp__<serverId>__<toolName>`.
//
// IMPORTANT for the host / registry / provider:
//   • `Connector.tools()` is synchronous in the core contract, but MCP discovery is
//     async. The returned connector therefore caches the discovered tools and
//     `tools(ctx)` returns the cache (empty before discovery). The host must first
//     `await connector.onConfigured(ctx)` (at boot / when the user saves the server)
//     or `await connector.status(ctx)` — both connect (10 s timeout) and populate the
//     cache. `connector.discover(ctx)` does the same and returns the tools.
//   • Each tool carries `jsonSchemaOverride`: the server's ORIGINAL JSON Schema
//     (normalised to type:object). The zod `inputSchema` is a permissive
//     `z.looseObject({})` passthrough so the registry accepts it, but the registry /
//     provider SHOULD prefer `jsonSchemaOverride` when present so the model sees the
//     real parameter definitions. (See `McpTool` below and the report.)
//   • Risk is `write` for every MCP tool (host applies `ask` until `server.trusted`).
//     Read-only servers can be flagged by the host using `annotations.readOnlyHint`.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, SelfTestResult, Tool, ToolContext, ToolResult, ToolRisk } from "@jarvis/core";
import { errorResult, errMessage } from "../_util/dev-common";
import { McpConnection, type McpServerConfig, type McpToolInfo, type SecretResolver, validateServerConfig } from "./client";
import { mapMcpResult, normalizeInputSchema } from "./content";
import { uniqueToolNames } from "./names";

export * from "./names";
export * from "./content";
export { McpConnection, McpConnectError, resolveSecretRefs, validateServerConfig, isTransportFailure } from "./client";
export type { McpServerConfig, McpToolInfo, McpConnectionStatus, McpTransportKind, SecretResolver } from "./client";

/** A Tool produced from an MCP server; `jsonSchemaOverride` is the server's own JSON Schema. */
export interface McpTool extends Tool<Record<string, unknown>> {
  /** Original MCP inputSchema (JSON Schema). Registry/provider should prefer this over `inputSchema`. */
  jsonSchemaOverride: Record<string, unknown>;
  /** Source server + tool name (for the UI / audit). */
  mcp: { serverId: string; toolName: string; annotations?: Record<string, unknown> };
}

export interface McpConnectorOptions {
  server: McpServerConfig;
  /** Optional: override the connector id (default `mcp_<serverId>`). */
  connectorId?: string;
}

export interface McpConnector extends Connector {
  readonly server: McpServerConfig;
  /** Connect (if needed) and return the freshly discovered tools (also fills the cache). */
  discover(ctx: Pick<ConnectorContext, "getSecret" | "log">): Promise<McpTool[]>;
  /** Drop the connection (process is killed for stdio servers). */
  close(): Promise<void>;
  /** The underlying connection (status, raw calls) — mainly for the UI. */
  connection(ctx?: Pick<ConnectorContext, "getSecret" | "log">): McpConnection;
}

/** Permissive zod schema: any object; the real schema travels in `jsonSchemaOverride`. */
export const MCP_PASSTHROUGH_SCHEMA = z.looseObject({});

/**
 * Risk from MCP tool annotations: an explicit `destructiveHint: true` is
 * `destructive` (ask by default even on a trusted server), `readOnlyHint: true`
 * is `read`; everything else stays `write` (ask until the server is trusted).
 */
export function riskFromAnnotations(annotations: unknown): ToolRisk {
  const a = annotations && typeof annotations === "object" ? (annotations as { destructiveHint?: unknown; readOnlyHint?: unknown }) : null;
  if (!a) return "write";
  if (a.destructiveHint === true) return "destructive";
  if (a.readOnlyHint === true) return "read";
  return "write";
}

function buildTool(conn: McpConnection, serverId: string, info: McpToolInfo, registryName: string): McpTool {
  const jsonSchema = normalizeInputSchema(info.inputSchema);
  const paramHint = describeParams(jsonSchema);
  const tool: McpTool = {
    name: registryName,
    description: `${info.description.trim() || `Tool "${info.name}"`}\n(MCP server "${serverId}", tool "${info.name}".${paramHint ? ` Parameters: ${paramHint}` : " No parameters."})`.slice(0, 4000),
    inputSchema: MCP_PASSTHROUGH_SCHEMA as unknown as z.ZodType<Record<string, unknown>>,
    risk: riskFromAnnotations(info.annotations),
    jsonSchemaOverride: jsonSchema,
    mcp: { serverId, toolName: info.name, ...(info.annotations ? { annotations: info.annotations } : {}) },
    async run(ctx: ToolContext, input: Record<string, unknown>): Promise<ToolResult> {
      const args = input && typeof input === "object" && !Array.isArray(input) ? input : {};
      try {
        const raw = await conn.callTool(info.name, args, { signal: ctx.signal });
        const mapped = mapMcpResult(raw);
        if (mapped.isError) ctx.log("warn", `mcp tool ${registryName} returned an error`, { summary: mapped.summary });
        return mapped;
      } catch (e) {
        const msg = errMessage(e);
        ctx.log("warn", `mcp tool ${registryName} failed`, { error: msg });
        return errorResult(`MCP tool "${info.name}" on server "${serverId}" failed: ${msg}`);
      }
    },
  };
  return tool;
}

/** "query (string, required), limit (integer)" — a compact hint so the model still sees params even if the provider ignores jsonSchemaOverride. */
export function describeParams(schema: Record<string, unknown>, max = 600): string {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(props)) {
    const type = typeof v?.type === "string" ? v.type : Array.isArray(v?.type) ? (v.type as string[]).join("|") : v?.enum ? "enum" : "any";
    const desc = typeof v?.description === "string" ? `: ${v.description.replace(/\s+/g, " ").slice(0, 80)}` : "";
    parts.push(`${k} (${type}${required.has(k) ? ", required" : ""})${desc}`);
  }
  const s = parts.join("; ");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function secretResolver(ctx?: Pick<ConnectorContext, "getSecret">): SecretResolver | undefined {
  return ctx ? (k) => ctx.getSecret(k) : undefined;
}

/**
 * Create a Connector for one MCP server. The connection is created lazily and
 * reused; `onConfigured`/`status`/`discover` connect, `tools` returns the cache.
 */
export function createMcpConnector(opts: McpConnectorOptions): McpConnector {
  const server = opts.server;
  const serverId = server.id;
  const connectorId = opts.connectorId ?? `mcp_${serverId.replace(/[^A-Za-z0-9_-]+/g, "_")}`;
  const configProblems = validateServerConfig(server);

  let conn: McpConnection | null = null;
  let toolCache: McpTool[] = [];
  let lastCtxLog: ConnectorContext["log"] | undefined;

  const getConn = (ctx?: Pick<ConnectorContext, "getSecret" | "log">): McpConnection => {
    if (ctx?.log) lastCtxLog = ctx.log;
    if (!conn) {
      conn = new McpConnection(server, {
        getSecret: secretResolver(ctx) ?? (() => null),
        log: (level, msg, extra) => lastCtxLog?.(level, msg, extra),
      });
    }
    return conn;
  };

  const rebuildTools = (infos: McpToolInfo[], c: McpConnection): McpTool[] => {
    const names = uniqueToolNames(serverId, infos.map((t) => t.name));
    toolCache = infos.map((info) => buildTool(c, serverId, info, names.get(info.name)!));
    return [...toolCache];
  };

  const discover = async (ctx: Pick<ConnectorContext, "getSecret" | "log">): Promise<McpTool[]> => {
    const c = getConn(ctx);
    const infos = c.isConnected && c.cachedTools() ? await c.refreshTools() : await c.tools();
    return rebuildTools(infos, c);
  };

  const where = server.transport === "stdio" ? `${server.command ?? "?"} ${(server.args ?? []).join(" ")}`.trim() : server.url ?? "?";

  const connector: McpConnector = {
    id: connectorId,
    name: server.name?.trim() || `MCP: ${serverId}`,
    category: "meta",
    icon: "plug",
    description: `Tools from the MCP server "${server.name ?? serverId}" (${server.transport}: ${where}). ${server.trusted ? "Trusted: tools run without approval." : "Untrusted: every tool call asks for approval until the server is marked trusted."}`,
    requirements: server.transport === "stdio" ? [{ key: server.command ?? "command", label: `${server.command ?? "server"} binary`, kind: "binary", help: "The MCP server executable must be on PATH." }] : [],
    guidance: `Tools named mcp__${serverId}__* come from the external MCP server "${server.name ?? serverId}". Follow each tool's own description; results come back verbatim from the server.`,
    get server() {
      return server;
    },
    async status(ctx: ConnectorContext) {
      if (configProblems.length) return { state: "error", detail: `invalid MCP server config: ${configProblems.join("; ")}` };
      const c = getConn(ctx);
      if (!c.isConnected) {
        try {
          await discover(ctx);
        } catch (e) {
          const st = c.getStatus();
          const detail = st.lastError ?? errMessage(e);
          if (server.transport === "stdio" && /not found on PATH/.test(detail)) return { state: "needs_setup", detail, missing: [server.command ?? "command"] };
          if (/missing secret/.test(detail)) return { state: "needs_setup", detail, missing: detail.match(/: (.*)$/)?.[1]?.split(", ") ?? [] };
          return { state: "error", detail };
        }
      }
      const st = c.getStatus();
      return { state: "ready", detail: `${st.detail}${server.trusted ? " (trusted)" : " (untrusted: approval required)"}` };
    },
    tools(_ctx: ConnectorContext) {
      // Sync contract: return what has been discovered so far (see header comment).
      return [...toolCache];
    },
    async onConfigured(ctx: ConnectorContext) {
      if (configProblems.length) return;
      try {
        await discover(ctx);
      } catch (e) {
        ctx.log("warn", `mcp[${serverId}] discovery failed at configure time`, { error: errMessage(e) });
      }
    },
    async selfTest(ctx: ConnectorContext): Promise<SelfTestResult> {
      const started = Date.now();
      if (configProblems.length) return { ok: false, detail: configProblems.join("; "), durationMs: 0 };
      try {
        const tools = await discover(ctx);
        return { ok: true, detail: `${getConn(ctx).getStatus().detail}; tools: ${tools.map((t) => t.mcp.toolName).slice(0, 12).join(", ")}${tools.length > 12 ? ", …" : ""}`, durationMs: Date.now() - started };
      } catch (e) {
        return { ok: false, detail: errMessage(e), durationMs: Date.now() - started };
      }
    },
    discover,
    async close() {
      if (conn) await conn.close();
    },
    connection(ctx) {
      return getConn(ctx);
    },
  };
  return connector;
}

/**
 * One-shot discovery for the UI: connect, list tools, disconnect. Resolves
 * `$secret:KEY` env/header values through `getSecret` when provided.
 */
export async function listMcpTools(server: McpServerConfig, opts: { getSecret?: SecretResolver; timeoutMs?: number } = {}): Promise<{ ok: boolean; detail: string; serverInfo?: { name?: string; version?: string }; tools: (McpToolInfo & { registryName: string })[] }> {
  const problems = validateServerConfig(server);
  if (problems.length) return { ok: false, detail: `invalid config: ${problems.join("; ")}`, tools: [] };
  const conn = new McpConnection({ ...server, connectTimeoutMs: opts.timeoutMs ?? server.connectTimeoutMs }, { getSecret: opts.getSecret });
  try {
    const infos = await conn.tools();
    const names = uniqueToolNames(server.id, infos.map((t) => t.name));
    const st = conn.getStatus();
    return { ok: true, detail: st.detail, serverInfo: st.serverInfo, tools: infos.map((t) => ({ ...t, inputSchema: normalizeInputSchema(t.inputSchema), registryName: names.get(t.name)! })) };
  } catch (e) {
    return { ok: false, detail: errMessage(e), tools: [] };
  } finally {
    await conn.close();
  }
}
