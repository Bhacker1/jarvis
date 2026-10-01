// MCP server lifecycle for the daemon: rows in `mcp_servers` (repo-mk2) become
// `createMcpConnector` instances registered in the ConnectorRegistry (trusted
// per row) with their discovered tools in the ToolRegistry. Refreshed on CRUD.
import type { ConnectorContext, ConnectorRegistry, ToolRegistry } from "@jarvis/core";
import { createMcpConnector, listMcpTools, validateServerConfig, type McpConnector, type McpServerConfig } from "@jarvis/connectors";
import type { McpServer, McpServerInfo, McpTestResult } from "@jarvis/shared";
import * as mk2 from "../db/repo-mk2";
import { getSecretSafe, hostLog, makeConnectorContext } from "../core/host";

const SCOPE = "mcp";

export interface LoadedMcp {
  dbId: string;
  connectorId: string;
  connector: McpConnector;
  /** Snapshot of the row the connector was built from (change detection). */
  signature: string;
  lastError?: string;
}

const loaded = new Map<string, LoadedMcp>(); // dbId → loaded

/** `mcp__<name>__<tool>` needs a registry-safe server id; `mcp_<name>` a connector id. */
export function mcpConnectorId(name: string): string {
  return `mcp_${name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_")}`;
}

export function toServerConfig(row: McpServer): McpServerConfig {
  return {
    id: row.name,
    name: row.name,
    transport: row.transport,
    command: row.command ?? undefined,
    args: row.args,
    url: row.url ?? undefined,
    env: row.env,
    trusted: row.trusted,
  };
}

function signatureOf(row: McpServer): string {
  return JSON.stringify([row.name, row.transport, row.command, row.args, row.url, row.env, row.trusted, row.enabled]);
}

export function getLoaded(dbId: string): LoadedMcp | undefined {
  return loaded.get(dbId);
}

export function loadedByConnectorId(connectorId: string): LoadedMcp | undefined {
  for (const l of loaded.values()) if (l.connectorId === connectorId) return l;
  return undefined;
}

export function listLoaded(): LoadedMcp[] {
  return [...loaded.values()];
}

interface Registries {
  connectors: ConnectorRegistry;
  tools: ToolRegistry;
}

async function unload(dbId: string, regs: Registries): Promise<void> {
  const l = loaded.get(dbId);
  if (!l) return;
  loaded.delete(dbId);
  try {
    regs.connectors.deactivate(l.connectorId, regs.tools);
  } catch (e) {
    hostLog(SCOPE, "warn", `deactivate(${l.connectorId}) failed`, { error: e });
  }
  regs.connectors.unregister(l.connectorId);
  try {
    await l.connector.close();
  } catch (e) {
    hostLog(SCOPE, "debug", `close(${l.connectorId}) failed`, { error: e });
  }
}

/**
 * Build the connector for one row, discover its tools (10 s timeout inside the
 * client) and register it. Never throws: a server that cannot connect is still
 * registered (state error/needs_setup) so the UI can show why.
 */
async function load(row: McpServer, regs: Registries): Promise<LoadedMcp> {
  const connectorId = mcpConnectorId(row.name);
  const config = toServerConfig(row);
  const connector = createMcpConnector({ server: config, connectorId });
  const ctx: ConnectorContext = makeConnectorContext(connectorId);
  const entry: LoadedMcp = { dbId: row.id, connectorId, connector, signature: signatureOf(row) };
  const problems = validateServerConfig(config);
  if (problems.length) entry.lastError = problems.join("; ");
  else {
    try {
      await connector.onConfigured?.(ctx);
    } catch (e) {
      entry.lastError = (e as Error).message;
    }
  }
  // An existing connector with the same id (renamed row → same name?) is replaced.
  if (regs.connectors.has(connectorId)) {
    const other = loadedByConnectorId(connectorId);
    if (other && other.dbId !== row.id) await unload(other.dbId, regs);
    else if (!other) {
      try {
        regs.connectors.deactivate(connectorId, regs.tools);
      } catch {
        /* ignore */
      }
      regs.connectors.unregister(connectorId);
    }
  }
  regs.connectors.register(connector, { trusted: row.trusted });
  try {
    regs.connectors.activate(connectorId, ctx, regs.tools);
  } catch (e) {
    entry.lastError = `tool registration failed: ${(e as Error).message}`;
    hostLog(SCOPE, "warn", `activate(${connectorId}) failed`, { error: e });
  }
  loaded.set(row.id, entry);
  const n = regs.connectors.toolsFor(connectorId).length;
  hostLog(SCOPE, entry.lastError ? "warn" : "info", `mcp server "${row.name}" loaded: ${n} tool${n === 1 ? "" : "s"}${entry.lastError ? ` (${entry.lastError})` : ""}`);
  return entry;
}

/**
 * Reconcile the registries with `mcp_servers`: load new/changed enabled rows,
 * unload disabled/deleted ones. Returns the ids touched.
 */
export async function syncMcpServers(regs: Registries): Promise<{ loaded: string[]; unloaded: string[] }> {
  const rows = mk2.listMcpServers();
  const want = new Map(rows.filter((r) => r.enabled).map((r) => [r.id, r] as const));
  const out = { loaded: [] as string[], unloaded: [] as string[] };
  for (const dbId of [...loaded.keys()]) {
    const row = want.get(dbId);
    if (!row || signatureOf(row) !== loaded.get(dbId)!.signature) {
      await unload(dbId, regs);
      out.unloaded.push(dbId);
    }
  }
  await Promise.all(
    [...want.values()]
      .filter((row) => !loaded.has(row.id))
      .map(async (row) => {
        try {
          await load(row, regs);
          out.loaded.push(row.id);
        } catch (e) {
          hostLog(SCOPE, "error", `failed to load mcp server "${row.name}"`, { error: e });
        }
      }),
  );
  return out;
}

/** Force-rebuild one server (after PATCH / trust / explicit refresh). */
export async function reloadMcpServer(dbId: string, regs: Registries): Promise<LoadedMcp | null> {
  await unload(dbId, regs);
  const row = mk2.getMcpServer(dbId);
  if (!row || !row.enabled) return null;
  return load(row, regs);
}

export async function unloadMcpServer(dbId: string, regs: Registries): Promise<void> {
  await unload(dbId, regs);
}

export async function unloadAll(regs: Registries): Promise<void> {
  for (const dbId of [...loaded.keys()]) await unload(dbId, regs);
}

/** One-shot connect + list (used by POST / and POST /:id/test). */
export async function probeMcpServer(row: McpServer, timeoutMs = 10_000): Promise<McpTestResult> {
  const t0 = Date.now();
  const r = await listMcpTools(toServerConfig(row), { getSecret: getSecretSafe, timeoutMs });
  return {
    ok: r.ok,
    detail: r.detail,
    tools: r.tools.map((t) => ({ name: t.name, description: t.description, registryName: t.registryName })),
    ...(r.serverInfo ? { serverInfo: r.serverInfo } : {}),
    durationMs: Date.now() - t0,
  };
}

/** Row + live state for the API (env masked). */
export async function describeMcpServer(row: McpServer, regs: Registries | null, opts: { force?: boolean } = {}): Promise<McpServerInfo> {
  const masked = mk2.maskMcpServer(row);
  const l = loaded.get(row.id);
  if (!l || !regs) {
    return { ...masked, connectorId: l?.connectorId ?? null, state: row.enabled ? (l ? "error" : null) : null, detail: l?.lastError ?? (row.enabled ? "not loaded" : "disabled"), toolCount: 0 };
  }
  const ctx = makeConnectorContext(l.connectorId);
  const st = await regs.connectors.status(l.connectorId, ctx, { force: opts.force });
  const tools = regs.connectors.toolsFor(l.connectorId);
  return {
    ...masked,
    connectorId: l.connectorId,
    state: st.state,
    detail: st.detail ?? l.lastError,
    toolCount: tools.length,
    toolNames: tools.map((t) => t.name),
  };
}

/**
 * Merge a PATCH env map onto the stored one: values that look like our mask
 * (`••••xx`) keep the stored value, empty string deletes the key.
 */
export function mergeEnv(existing: Record<string, string>, patch: Record<string, string> | undefined): Record<string, string> {
  if (!patch) return existing;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === "") continue;
    if (/^••••/.test(v) && k in existing) out[k] = existing[k]!;
    else out[k] = v;
  }
  return out;
}
