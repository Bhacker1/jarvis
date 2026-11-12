#!/usr/bin/env bun
// JARVIS MCP bridge (MK2-SPEC §3 claude-cli fallback).
//
// A stdio MCP server named "jarvis" that the user's `claude` CLI loads via
// `--mcp-config`. It lists every non-hidden registry tool (fetched from the
// daemon's GET /api/tools) with its JSON Schema and proxies each call to
// POST /api/tools/call, authenticated with the per-boot internal token. Policy
// and approvals are applied inside that endpoint (the call blocks until the
// approval resolves or expires).
//
// Run: `bun run apps/daemon/src/mcp-bridge.ts` with env JARVIS_PORT and
// JARVIS_INTERNAL_TOKEN (the daemon writes both into jarvis-mk2-mcp.json).
//
// Deferred loading (token diet): the daemon marks each row `alwaysLoad` (the
// `agent.coreTools` setting). Those carry `_meta["anthropic/alwaysLoad"]`, so the
// claude CLI puts their schemas in the first request; every other tool is
// deferred behind the CLI's native ToolSearch and only its name is listed until
// the model searches for it. A deferred tool's description carries its
// connector's guidance (`guidance`), which therefore reaches the model exactly
// when that tool is loaded instead of sitting in every system prompt.
//
// NEVER write to stdout except JSON-RPC: stdout is the MCP transport. All
// diagnostics go to stderr.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PORT = Number(process.env.JARVIS_PORT || 4321);
const HOST = process.env.JARVIS_HOST || "127.0.0.1";
const BASE = `http://${HOST}:${PORT}`;
const TOKEN = process.env.JARVIS_INTERNAL_TOKEN || process.env.JARVIS_TOKEN || "";
/** Approvals may wait up to approvals.timeoutMin (≤ 24 h); give the HTTP call generous room. */
const CALL_TIMEOUT_MS = Number(process.env.JARVIS_BRIDGE_CALL_TIMEOUT_MS || 36 * 60 * 1000);
const LIST_TTL_MS = 15_000;

const log = (...a: unknown[]) => console.error("[jarvis-mcp]", ...a);

interface ToolRow {
  name: string;
  description: string;
  risk?: string;
  hidden?: boolean;
  inputSchema?: Record<string, unknown>;
  /** Load up front (core tool) instead of deferring behind ToolSearch. */
  alwaysLoad?: boolean;
  /** Extra words ToolSearch matches on (connector name / id). */
  searchHint?: string;
  /** Connector guidance, attached to deferred tools only. */
  guidance?: string;
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[]; [k: string]: unknown };
  _meta?: Record<string, unknown>;
}

/** Claude Code's per-tool MCP metadata keys (native deferred loading). */
export const META_ALWAYS_LOAD = "anthropic/alwaysLoad";
export const META_SEARCH_HINT = "anthropic/searchHint";
const MAX_DESCRIPTION_CHARS = 6000;

type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** Set by the CLI provider on the claude process (inherited by this bridge). */
const CONVERSATION_ID = process.env.JARVIS_CONVERSATION_ID || "";

function headers(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (TOKEN) h["X-Jarvis-Internal"] = TOKEN;
  if (CONVERSATION_ID) h["X-Jarvis-Conversation"] = CONVERSATION_ID;
  return h;
}

function normaliseSchema(schema: unknown): McpToolSpec["inputSchema"] {
  if (schema && typeof schema === "object" && (schema as { type?: unknown }).type === "object") {
    const s = { ...(schema as Record<string, unknown>) } as McpToolSpec["inputSchema"];
    delete (s as Record<string, unknown>).$schema;
    if (!s.properties || typeof s.properties !== "object") s.properties = {};
    return s;
  }
  return { type: "object", properties: {} };
}

let cache: { at: number; tools: McpToolSpec[] } | null = null;

async function fetchTools(): Promise<McpToolSpec[]> {
  if (cache && Date.now() - cache.at < LIST_TTL_MS) return cache.tools;
  // `bridge=1`: rows scoped to the turn running on this conversation, with alwaysLoad/guidance.
  const res = await fetch(`${BASE}/api/tools?bridge=1`, { headers: headers(), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`GET /api/tools → ${res.status}`);
  const body = (await res.json()) as { tools?: ToolRow[] };
  const rows = Array.isArray(body.tools) ? body.tools : [];
  const tools = toMcpTools(rows);
  cache = { at: Date.now(), tools };
  return tools;
}

/** Daemon tool rows → MCP tool specs (pure; exported for tests). */
export function toMcpTools(rows: readonly ToolRow[]): McpToolSpec[] {
  return rows
    .filter((t) => t && typeof t.name === "string" && !t.hidden)
    .map((t) => {
      const risk = t.risk && t.risk !== "read" ? ` [risk: ${t.risk}]` : "";
      const guidance = !t.alwaysLoad && typeof t.guidance === "string" && t.guidance.trim() ? `\n\nConnector guidance: ${t.guidance.trim()}` : "";
      const spec: McpToolSpec = {
        name: t.name,
        description: ((t.description || t.name) + risk + guidance).slice(0, MAX_DESCRIPTION_CHARS),
        inputSchema: normaliseSchema(t.inputSchema),
      };
      const meta: Record<string, unknown> = {};
      if (t.alwaysLoad) meta[META_ALWAYS_LOAD] = true;
      if (typeof t.searchHint === "string" && t.searchHint.trim()) meta[META_SEARCH_HINT] = t.searchHint.trim().slice(0, 200);
      if (Object.keys(meta).length) spec._meta = meta;
      return spec;
    });
}

function toMcpContent(content: unknown): McpContent[] {
  const out: McpContent[] = [];
  if (!Array.isArray(content)) return [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content ?? null) }];
  for (const c of content as { type?: string; text?: string; value?: unknown; mediaType?: string; dataBase64?: string }[]) {
    if (!c || typeof c !== "object") continue;
    if (c.type === "text") out.push({ type: "text", text: String(c.text ?? "") });
    else if (c.type === "json") out.push({ type: "text", text: safeJson(c.value) });
    else if (c.type === "image" && c.dataBase64) out.push({ type: "image", data: c.dataBase64, mimeType: c.mediaType || "image/png" });
  }
  if (!out.length) out.push({ type: "text", text: "OK" });
  return out;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? "null";
  } catch {
    return String(v);
  }
}

async function callTool(name: string, args: unknown): Promise<{ content: McpContent[]; isError?: boolean }> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/api/tools/call`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ name, input: args ?? {}, channel: "web" }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (e) {
    return { content: [{ type: "text", text: `JARVIS daemon unreachable at ${BASE}: ${(e as Error).message}` }], isError: true };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const msg = (body as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
    return { content: [{ type: "text", text: `Tool "${name}" failed: ${msg}` }], isError: true };
  }
  const r = (body ?? {}) as { content?: unknown; isError?: boolean };
  return { content: toMcpContent(r.content), isError: !!r.isError };
}

async function main() {
  const server = new Server({ name: "jarvis", version: "2.0.0" }, { capabilities: { tools: { listChanged: false } } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return { tools: await fetchTools() };
    } catch (e) {
      log("tools/list failed:", (e as Error).message);
      return { tools: cache?.tools ?? [] };
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};
    const r = await callTool(name, args);
    return { content: r.content, isError: r.isError };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Warm the tool list so the first tools/list is instant; failure is non-fatal.
  fetchTools().then((t) => log(`ready: ${t.length} tools via ${BASE}`)).catch((e) => log("initial tool fetch failed:", (e as Error).message));

  const shutdown = () => {
    server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The client closing stdin means "we're done"; give in-flight replies a moment to flush.
  process.stdin.on("end", () => setTimeout(shutdown, 1500));
}

if (import.meta.main) {
  main().catch((e) => {
    log("fatal:", (e as Error)?.stack ?? String(e));
    process.exit(1);
  });
}
