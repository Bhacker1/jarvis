// Connection manager for one MCP server: lazy connect with a timeout, tool-list
// cache, reconnect-on-failure, and a status snapshot for the connector.
//
// Transports: stdio (StdioClientTransport) and HTTP (StreamableHTTPClientTransport,
// falling back to the legacy SSE transport when the server rejects streamable HTTP).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { which } from "../_util/dev-common";

export type McpTransportKind = "stdio" | "http" | "sse";

export interface McpServerConfig {
  /** Stable id, used in tool names: mcp__<id>__<tool>. */
  id: string;
  /** Human label for the UI. */
  name?: string;
  transport: McpTransportKind;
  /** stdio: executable (resolved on PATH + Homebrew dirs). */
  command?: string;
  args?: string[];
  /** http/sse: endpoint URL. */
  url?: string;
  /** Extra environment for stdio servers. A value of the form `$secret:KEY` is resolved via getSecret(KEY). */
  env?: Record<string, string>;
  /** Extra HTTP headers for http/sse servers (same `$secret:KEY` resolution). */
  headers?: Record<string, string>;
  /** Working directory for stdio servers. */
  cwd?: string;
  /** When true, the host treats the server's tools as `auto` instead of `ask`. */
  trusted?: boolean;
  /** Connect timeout in ms (default 10 000). */
  connectTimeoutMs?: number;
  /** Per-call timeout in ms (default 60 000). */
  callTimeoutMs?: number;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP tool annotations (readOnlyHint, destructiveHint, …) when the server provides them. */
  annotations?: Record<string, unknown>;
}

export interface McpConnectionStatus {
  state: "disconnected" | "connecting" | "connected" | "error";
  detail: string;
  toolCount: number;
  serverInfo?: { name?: string; version?: string };
  lastError?: string;
  connectedAt?: number;
}

export type SecretResolver = (key: string) => string | null;

const DEFAULT_CONNECT_TIMEOUT = 10_000;
const DEFAULT_CALL_TIMEOUT = 60_000;
const STDERR_TAIL = 2000;

export class McpConnectError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "McpConnectError";
  }
}

/** Resolve `$secret:KEY` placeholders in an env/header map (pure given the resolver). */
export function resolveSecretRefs(map: Record<string, string> | undefined, getSecret?: SecretResolver): { resolved: Record<string, string>; missing: string[] } {
  const resolved: Record<string, string> = {};
  const missing: string[] = [];
  for (const [k, v] of Object.entries(map ?? {})) {
    if (typeof v !== "string") continue;
    const m = /^\$secret:([A-Za-z0-9_.:-]+)$/.exec(v.trim());
    if (m) {
      const val = getSecret?.(m[1]!) ?? null;
      if (val) resolved[k] = val;
      else missing.push(m[1]!);
    } else resolved[k] = v;
  }
  return { resolved, missing };
}

/** Validate a server config; returns a list of human-readable problems (empty = ok). */
export function validateServerConfig(server: McpServerConfig): string[] {
  const problems: string[] = [];
  if (!server || typeof server !== "object") return ["server config missing"];
  if (!server.id || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(server.id)) problems.push("id must be alphanumeric (plus _ . -)");
  if (server.transport === "stdio") {
    if (!server.command) problems.push("stdio transport needs `command`");
  } else if (server.transport === "http" || server.transport === "sse") {
    if (!server.url) problems.push(`${server.transport} transport needs \`url\``);
    else {
      try {
        const u = new URL(server.url);
        if (u.protocol !== "http:" && u.protocol !== "https:") problems.push("url must be http(s)");
      } catch {
        problems.push("url is not a valid URL");
      }
    }
  } else problems.push(`unknown transport "${String((server as { transport?: unknown }).transport)}" (expected stdio | http | sse)`);
  return problems;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new McpConnectError(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export class McpConnection {
  private client: Client | null = null;
  private transport: Transport | null = null;
  private connecting: Promise<void> | null = null;
  private toolsCache: McpToolInfo[] | null = null;
  private stderrTail = "";
  private status: McpConnectionStatus = { state: "disconnected", detail: "not connected yet", toolCount: 0 };

  constructor(
    public readonly server: McpServerConfig,
    private readonly opts: { getSecret?: SecretResolver; log?: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void } = {},
  ) {}

  getStatus(): McpConnectionStatus {
    return { ...this.status };
  }

  get isConnected(): boolean {
    return this.status.state === "connected" && this.client !== null;
  }

  /** Cached tools (null until the first successful discovery). */
  cachedTools(): McpToolInfo[] | null {
    return this.toolsCache ? [...this.toolsCache] : null;
  }

  private log(level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) {
    this.opts.log?.(level, `mcp[${this.server.id}] ${msg}`, extra);
  }

  private buildTransport(): Transport {
    const s = this.server;
    if (s.transport === "stdio") {
      const cmd = s.command!;
      const bin = which(cmd);
      if (!bin) throw new McpConnectError(`command "${cmd}" not found on PATH`);
      const { resolved, missing } = resolveSecretRefs(s.env, this.opts.getSecret);
      if (missing.length) throw new McpConnectError(`missing secret(s) for env: ${missing.join(", ")}`);
      const env = { ...getDefaultEnvironment(), PATH: process.env.PATH ?? "", ...resolved };
      for (const d of ["/opt/homebrew/bin", "/usr/local/bin"]) if (!env.PATH.split(":").includes(d)) env.PATH = `${env.PATH}:${d}`;
      const t = new StdioClientTransport({ command: bin, args: s.args ?? [], env, cwd: s.cwd, stderr: "pipe" });
      const err = t.stderr;
      if (err && typeof (err as { on?: unknown }).on === "function") {
        (err as unknown as NodeJS.ReadableStream).on("data", (chunk: Buffer | string) => {
          this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL);
        });
      }
      return t;
    }
    const url = new URL(s.url!);
    const { resolved, missing } = resolveSecretRefs(s.headers, this.opts.getSecret);
    if (missing.length) throw new McpConnectError(`missing secret(s) for headers: ${missing.join(", ")}`);
    const requestInit: RequestInit = Object.keys(resolved).length ? { headers: resolved } : {};
    if (s.transport === "sse") return new SSEClientTransport(url, { requestInit });
    return new StreamableHTTPClientTransport(url, { requestInit });
  }

  /** Connect (idempotent; concurrent callers share one attempt). */
  async connect(): Promise<void> {
    if (this.isConnected) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const problems = validateServerConfig(this.server);
    if (problems.length) {
      this.status = { state: "error", detail: `invalid config: ${problems.join("; ")}`, toolCount: 0, lastError: problems.join("; ") };
      throw new McpConnectError(this.status.detail);
    }
    const timeout = this.server.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT;
    this.status = { state: "connecting", detail: "connecting…", toolCount: this.toolsCache?.length ?? 0 };
    this.stderrTail = "";
    await this.teardown();
    const attempt = async (kind: McpTransportKind): Promise<void> => {
      const transport = this.buildTransportFor(kind);
      const client = new Client({ name: "jarvis", version: "0.2.0" }, { capabilities: {} });
      transport.onclose = () => {
        if (this.transport === transport) {
          this.log("warn", "transport closed");
          this.client = null;
          this.transport = null;
          this.status = { ...this.status, state: "disconnected", detail: "connection closed by server/transport; will reconnect on next use" };
        }
      };
      transport.onerror = (e) => this.log("debug", "transport error", { error: e.message });
      try {
        await withTimeout(client.connect(transport), timeout, "connect");
      } catch (e) {
        try {
          await transport.close();
        } catch {
          /* ignore */
        }
        throw e;
      }
      this.client = client;
      this.transport = transport;
    };
    try {
      try {
        await attempt(this.server.transport);
      } catch (e) {
        // Streamable HTTP not supported by an older server → try legacy SSE once.
        if (this.server.transport === "http" && isHttpProtocolMismatch(e)) {
          this.log("info", "streamable HTTP rejected, retrying with SSE transport");
          await attempt("sse");
        } else throw e;
      }
      const info = this.client!.getServerVersion?.() as { name?: string; version?: string } | undefined;
      await this.refreshTools();
      this.status = { state: "connected", detail: `connected${info?.name ? ` to ${info.name}${info.version ? ` ${info.version}` : ""}` : ""}; ${this.toolsCache?.length ?? 0} tool(s)`, toolCount: this.toolsCache?.length ?? 0, serverInfo: info, connectedAt: Date.now() };
      this.log("info", "connected", { tools: this.toolsCache?.length ?? 0 });
    } catch (e) {
      const msg = describeConnectError(e, this.server, this.stderrTail);
      this.status = { state: "error", detail: msg, toolCount: this.toolsCache?.length ?? 0, lastError: msg };
      await this.teardown();
      this.log("warn", "connect failed", { error: msg });
      throw new McpConnectError(msg, e);
    }
  }

  private buildTransportFor(kind: McpTransportKind): Transport {
    if (kind === this.server.transport) return this.buildTransport();
    const alt = new McpConnection({ ...this.server, transport: kind }, this.opts);
    return alt.buildTransport();
  }

  /** (Re)load the tool list from the server, following pagination. */
  async refreshTools(): Promise<McpToolInfo[]> {
    if (!this.client) await this.connect();
    const client = this.client!;
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await withTimeout(client.listTools(cursor ? { cursor } : undefined), this.server.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT, "tools/list");
      for (const t of res.tools ?? []) {
        tools.push({
          name: t.name,
          description: t.description ?? (t.title ? String(t.title) : `MCP tool ${t.name}`),
          inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
          ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
        });
      }
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    this.toolsCache = tools;
    this.status = { ...this.status, toolCount: tools.length };
    return [...tools];
  }

  /** Tools, connecting lazily if needed. */
  async tools(): Promise<McpToolInfo[]> {
    if (this.toolsCache && this.isConnected) return [...this.toolsCache];
    await this.connect();
    return [...(this.toolsCache ?? [])];
  }

  /** Call a tool; reconnects once when the transport has dropped. */
  async callTool(name: string, args: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    const timeoutMs = opts.timeoutMs ?? this.server.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT;
    const run = async () => {
      await this.connect();
      return this.client!.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs, signal: opts.signal, resetTimeoutOnProgress: true });
    };
    try {
      return await run();
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      if (!isTransportFailure(e)) throw e;
      this.log("warn", "call failed with transport error; reconnecting once", { tool: name, error: (e as Error).message });
      await this.teardown();
      this.status = { ...this.status, state: "disconnected", detail: "reconnecting after transport failure" };
      return run();
    }
  }

  private async teardown(): Promise<void> {
    const c = this.client;
    const t = this.transport;
    this.client = null;
    this.transport = null;
    try {
      if (c) await c.close();
      else if (t) await t.close();
    } catch {
      /* ignore */
    }
  }

  /** Disconnect and forget the cache. */
  async close(): Promise<void> {
    await this.teardown();
    this.status = { state: "disconnected", detail: "closed", toolCount: this.toolsCache?.length ?? 0 };
  }
}

function isHttpProtocolMismatch(e: unknown): boolean {
  const msg = (e as Error)?.message ?? String(e);
  const code = (e as { code?: number })?.code;
  return code === 404 || code === 405 || /HTTP 40[45]|Method Not Allowed|Not Found/i.test(msg);
}

export function isTransportFailure(e: unknown): boolean {
  const msg = (e as Error)?.message ?? String(e);
  const code = (e as { code?: number | string })?.code;
  if (code === -32000 || code === "ECONNRESET" || code === "EPIPE" || code === "ECONNREFUSED") return true;
  return /not connected|connection closed|transport closed|ECONNRESET|EPIPE|socket hang up|fetch failed|closed before|write after end/i.test(msg);
}

function describeConnectError(e: unknown, server: McpServerConfig, stderrTail: string): string {
  const base = e instanceof Error ? e.message : String(e);
  const where = server.transport === "stdio" ? `${server.command ?? "?"} ${(server.args ?? []).join(" ")}`.trim() : server.url ?? "?";
  let msg = `could not connect to ${server.transport} server (${where}): ${base}`;
  if (/timed out/i.test(base) && server.transport === "stdio") msg += " — the process started but never answered initialize; check its stderr";
  const tail = stderrTail.trim();
  if (tail) msg += `\nstderr: ${tail.split("\n").slice(-6).join("\n").slice(-600)}`;
  return msg;
}
