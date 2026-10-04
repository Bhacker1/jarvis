// Connector module (MK2-SPEC §1 registry boot, §10 host connectors, §11
// `/api/connectors`). Owns the ToolRegistry + ConnectorRegistry for the whole
// daemon: package connectors (@jarvis/connectors), host connectors (./host),
// sibling-module connectors (memory, pulse, protocols — loaded defensively)
// and MCP servers (./mcp). Publishes ready/total to /api/system, runs every
// ready connector's event sources, and broadcasts `connector_status` changes.
import type { Connector, ConnectorContext, ConnectorStatus, EventSource, PolicyDecision, SelfTestResult, Tool } from "@jarvis/core";
import { ConnectorRegistry, DuplicateConnectorError, ToolRegistry, isPolicyDecision } from "@jarvis/core";
import path from "node:path";
import { SPOTIFY_REDIRECT_URI, allConnectors, closeBrowser, customConnectors } from "@jarvis/connectors";
import type { ConnectorCategorySummary, ConnectorInfoFull, McpServerInfo, McpTestResult, OAuthConnectorStatus } from "@jarvis/shared";
import { bus } from "../core/bus";
import { getSecretSafe, hostLog, makeConnectorContext, setConnectorStatsGetter, trackedSetInterval } from "../core/host";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import { googleStatus, redirectUri as googleRedirectUri } from "../integrations/google";
import { setSecret } from "../secrets";
import { MK2_SETTING_DEFAULTS } from "../server/routes/settings";
import { hub } from "../server/ws";
import { createConnectorsMetaConnector, createMcpMetaConnector, staticHostConnectors } from "./host";
import { createBuilderConnector } from "./host/builder";
import { buildConnectorInfo, categorySummaries, requirementConfigured, scrubDetail, type EventSourceRow, type InfoDeps } from "./info";
import * as mcp from "./mcp";

export { CATEGORY_LABELS, CATEGORY_ORDER, HOST_CONNECTOR_IDS } from "./info";
export { mcpConnectorId } from "./mcp";

const SCOPE = "connectors";
const STATUS_REFRESH_MS = 10 * 60_000;
const STATUS_TIMEOUT_MS = 15_000;
const SELFTEST_TIMEOUT_MS = 30_000;
const TRUST_SETTING_PREFIX = "connectors.trusted.";

// ---------------------------------------------------------------------------
// errors (routes map these to status codes)
// ---------------------------------------------------------------------------

export class ConnectorNotFoundError extends Error {
  readonly status = 404 as const;
  constructor(public readonly connectorId: string) {
    super(`connector "${connectorId}" not found`);
    this.name = "ConnectorNotFoundError";
  }
}

export class ConnectorSetupError extends Error {
  readonly status = 400 as const;
  constructor(message: string, public readonly issues: string[] = []) {
    super(message);
    this.name = "ConnectorSetupError";
  }
}

export class NotStartedError extends Error {
  readonly status = 503 as const;
  constructor() {
    super("connector registry not started");
    this.name = "NotStartedError";
  }
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

let toolRegistry: ToolRegistry | null = null;
let connectorRegistry: ConnectorRegistry | null = null;
let started = false;
let stopStatusTimer: (() => void) | null = null;
let eventSourcesOn = false;
let bootStatusPass: Promise<void> | null = null;

/** Last known status per connector (drives stats, change broadcasts, source reconciliation). */
const lastStates = new Map<string, ConnectorStatus>();

interface RunningSource {
  connectorId: string;
  id: string;
  description: string;
  stop: (() => void) | null;
  running: boolean;
}
const sources = new Map<string, RunningSource>(); // `${connectorId}:${sourceId}`
const sourceKey = (connectorId: string, id: string) => `${connectorId}:${id}`;

export interface StartConnectorsOptions {
  /** Default: every @jarvis/connectors connector. Tests pass a short list. */
  packageConnectors?: Connector[];
  /** Register memory/pulse/protocols connectors from their modules (default true). */
  siblingModules?: boolean;
  /** Load MCP servers from the database (default true). */
  mcp?: boolean;
  /** Periodic status refresh interval; 0 disables (default 10 min). */
  statusRefreshMs?: number;
  /** Start event sources automatically once the first status pass completes (default true). */
  autoStartEventSources?: boolean;
}

function regs() {
  if (!toolRegistry || !connectorRegistry) throw new NotStartedError();
  return { tools: toolRegistry, connectors: connectorRegistry };
}

const ctxFor = (connectorId: string): ConnectorContext => makeConnectorContext(connectorId);

function withTimeout<T>(p: Promise<T> | T, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)} s`)), ms);
    Promise.resolve(p).then(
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

// ---------------------------------------------------------------------------
// info deps (settings/secrets access that never returns secret values)
// ---------------------------------------------------------------------------

function getSettingSafe<T>(key: string, fallback: T): T {
  try {
    const v = repo.getSetting<T | null>(key, null);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

const infoDeps: InfoDeps = {
  getSecret: getSecretSafe,
  getSetting: getSettingSafe,
  getPolicyOverride(toolName: string): PolicyDecision | undefined {
    const v = getSettingSafe<unknown>(`policy.${toolName}`, null);
    return isPolicyDecision(v) ? v : undefined;
  },
  getShellAllowlist(): readonly string[] {
    const v = getSettingSafe<unknown>("shell.allow", null);
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : MK2_SETTING_DEFAULTS["shell.allow"];
  },
  isOauthConfigured(connectorId, key) {
    if (connectorId === "google" || key === "google_refresh_token") {
      try {
        return googleStatus().connected;
      } catch {
        return false;
      }
    }
    return undefined;
  },
};

// ---------------------------------------------------------------------------
// public accessors
// ---------------------------------------------------------------------------

export function getToolRegistry(): ToolRegistry {
  if (!toolRegistry) throw new NotStartedError();
  return toolRegistry;
}

export function getConnectorRegistry(): ConnectorRegistry {
  if (!connectorRegistry) throw new NotStartedError();
  return connectorRegistry;
}

export const isStarted = () => started;

/** `{ready, total}` from the last status pass (no I/O). */
export function connectorStats(): { ready: number; total: number } {
  if (!connectorRegistry) return { ready: 0, total: 0 };
  const total = connectorRegistry.size;
  let ready = 0;
  for (const st of lastStates.values()) if (st.state === "ready") ready++;
  return { ready, total };
}

// ---------------------------------------------------------------------------
// registration
// ---------------------------------------------------------------------------

function trustSetting(id: string): boolean | undefined {
  const v = getSettingSafe<unknown>(`${TRUST_SETTING_PREFIX}${id}`, null);
  return typeof v === "boolean" ? v : undefined;
}

function registerSafely(connector: Connector, origin: string): boolean {
  const { connectors } = regs();
  try {
    connectors.register(connector, { trusted: trustSetting(connector.id) });
    return true;
  } catch (e) {
    if (e instanceof DuplicateConnectorError) hostLog(SCOPE, "warn", `duplicate connector id "${connector.id}" from ${origin} ignored`);
    else hostLog(SCOPE, "error", `could not register connector from ${origin}`, { id: connector?.id, error: e });
    return false;
  }
}

/** memory / pulse / protocols export their connector from their module index; load defensively. */
async function registerSiblingConnectors(): Promise<void> {
  const siblings: [string, () => Promise<unknown>, string][] = [
    ["memory", () => import("../memory"), "memoryConnector"],
    ["knowledge", () => import("../knowledge"), "knowledgeConnector"],
    ["pulse", () => import("../pulse"), "pulseConnector"],
    ["protocols", () => import("../protocols"), "protocolsConnector"],
    ["calls", () => import("../calls"), "callsConnector"],
  ];
  for (const [name, load, exportName] of siblings) {
    try {
      const mod = (await load()) as Record<string, unknown>;
      const conn = mod[exportName];
      if (conn && typeof conn === "object" && typeof (conn as Connector).id === "string" && typeof (conn as Connector).tools === "function") {
        registerSafely(conn as Connector, `${name} module`);
      } else {
        hostLog(SCOPE, "warn", `${name} module does not export ${exportName} yet; its tools are not registered`);
      }
    } catch (e) {
      hostLog(SCOPE, "warn", `${name} module failed to load; continuing without it`, { error: e });
    }
  }
}

function activateOne(id: string): Tool[] {
  const { connectors, tools } = regs();
  try {
    return connectors.activate(id, ctxFor(id), tools);
  } catch (e) {
    hostLog(SCOPE, "error", `tools() of "${id}" could not be registered`, { error: e });
    return [];
  }
}

function activateEveryone(): void {
  const { connectors } = regs();
  let n = 0;
  for (const c of connectors.list()) n += activateOne(c.id).length;
  hostLog(SCOPE, "info", `${connectors.size} connectors registered, ${n} tools (${regs().tools.list({ visibleOnly: true }).length} visible)`);
}

// ---------------------------------------------------------------------------
// status tracking + broadcasts
// ---------------------------------------------------------------------------

function broadcastStatus(connectorId: string, st: ConnectorStatus, extra: Record<string, unknown> = {}) {
  const detail = scrubDetail(st.detail);
  bus.emit("connector_status", { connectorId, state: st.state, ...(detail ? { detail } : {}) });
  try {
    hub.global("connector_status", { connectorId, state: st.state, detail, missing: st.missing, ...extra });
  } catch (e) {
    hostLog(SCOPE, "debug", "hub.global(connector_status) failed", { error: e });
  }
}

/** Record a fresh status; broadcast when the state changed; reconcile sources. */
function applyStatus(connectorId: string, st: ConnectorStatus): void {
  const prev = lastStates.get(connectorId);
  lastStates.set(connectorId, st);
  if (!prev || prev.state !== st.state) {
    if (prev) hostLog(SCOPE, "info", `connector ${connectorId}: ${prev.state} → ${st.state}${st.detail ? ` (${scrubDetail(st.detail)})` : ""}`);
    broadcastStatus(connectorId, st);
    if (eventSourcesOn) void reconcileSourcesFor(connectorId, st.state);
  }
}

async function statusOf(connectorId: string, opts: { force?: boolean } = {}): Promise<ConnectorStatus> {
  const { connectors } = regs();
  let st: ConnectorStatus;
  try {
    st = await withTimeout(connectors.status(connectorId, ctxFor(connectorId), opts), STATUS_TIMEOUT_MS, `status(${connectorId})`);
  } catch (e) {
    st = { state: "error", detail: (e as Error).message };
  }
  applyStatus(connectorId, st);
  return st;
}

/** Status of every connector (concurrently, each with its own timeout). */
export async function refreshStatuses(opts: { force?: boolean } = {}): Promise<Map<string, ConnectorStatus>> {
  const { connectors } = regs();
  const ids = connectors.list().map((c) => c.id);
  await Promise.all(ids.map((id) => statusOf(id, opts)));
  for (const id of [...lastStates.keys()]) if (!connectors.has(id)) lastStates.delete(id);
  return new Map(lastStates);
}

// ---------------------------------------------------------------------------
// event sources
// ---------------------------------------------------------------------------

async function startSourcesFor(connectorId: string): Promise<void> {
  const { connectors } = regs();
  const c = connectors.get(connectorId);
  if (!c?.eventSources) return;
  const ctx = ctxFor(connectorId);
  let list: EventSource[];
  try {
    list = c.eventSources(ctx) ?? [];
  } catch (e) {
    hostLog(SCOPE, "warn", `eventSources() of "${connectorId}" threw`, { error: e });
    return;
  }
  for (const src of list) {
    const key = sourceKey(connectorId, src.id);
    if (sources.has(key)) continue; // running, or a start is already in flight
    const entry: RunningSource = { connectorId, id: src.id, description: src.description, stop: null, running: false };
    sources.set(key, entry);
    try {
      const stop = await withTimeout(Promise.resolve(src.start((e) => ctx.emit(e))), 10_000, `start(${key})`);
      const stopFn = typeof stop === "function" ? stop : null;
      if (sources.get(key) !== entry) {
        // Stopped (or replaced) while starting: do not leak the poller.
        try {
          stopFn?.();
        } catch {
          /* ignore */
        }
        continue;
      }
      entry.stop = stopFn;
      entry.running = true;
      hostLog(SCOPE, "debug", `event source started: ${key}`);
    } catch (e) {
      if (sources.get(key) === entry) sources.delete(key);
      hostLog(SCOPE, "warn", `event source ${key} failed to start`, { error: e });
    }
  }
}

function stopSourcesFor(connectorId: string): void {
  for (const [key, s] of sources) {
    if (s.connectorId !== connectorId) continue;
    try {
      s.stop?.();
    } catch (e) {
      hostLog(SCOPE, "debug", `stop(${key}) threw`, { error: e });
    }
    sources.delete(key);
  }
}

async function reconcileSourcesFor(connectorId: string, state: ConnectorStatus["state"]): Promise<void> {
  if (!eventSourcesOn) return;
  if (state === "ready") await startSourcesFor(connectorId);
  else stopSourcesFor(connectorId);
}

/** Start `eventSources()` of every connector whose last status is `ready`. Idempotent. */
export async function startEventSources(): Promise<{ started: number }> {
  regs();
  eventSourcesOn = true;
  if (lastStates.size === 0) await refreshStatuses();
  for (const [id, st] of lastStates) if (st.state === "ready") await startSourcesFor(id);
  const started = [...sources.values()].filter((s) => s.running).length;
  hostLog(SCOPE, "info", `${started} event source${started === 1 ? "" : "s"} running`);
  return { started };
}

export async function stopEventSources(): Promise<void> {
  eventSourcesOn = false;
  for (const id of new Set([...sources.values()].map((s) => s.connectorId))) stopSourcesFor(id);
}

function eventSourceRows(connectorId: string): EventSourceRow[] {
  const { connectors } = regs();
  const c = connectors.get(connectorId);
  const rows = new Map<string, EventSourceRow>();
  for (const s of sources.values()) if (s.connectorId === connectorId) rows.set(s.id, { id: s.id, description: s.description, running: s.running });
  // Declared-but-not-running sources (connector not ready) still show up, as not running.
  if (c?.eventSources && !rows.size) {
    try {
      for (const s of c.eventSources(ctxFor(connectorId)) ?? []) if (!rows.has(s.id)) rows.set(s.id, { id: s.id, description: s.description, running: false });
    } catch {
      /* ignore */
    }
  }
  return [...rows.values()];
}

// ---------------------------------------------------------------------------
// boot / shutdown
// ---------------------------------------------------------------------------

export async function startConnectors(opts: StartConnectorsOptions = {}): Promise<void> {
  if (started) return;
  toolRegistry = new ToolRegistry();
  connectorRegistry = new ConnectorRegistry({
    statusTtlMs: 30_000,
    onError: (id, err) => hostLog(SCOPE, "warn", `connector "${id}" threw`, { error: err }),
  });
  started = true;

  for (const c of opts.packageConnectors ?? allConnectors) registerSafely(c, "@jarvis/connectors");
  for (const c of staticHostConnectors) registerSafely(c, "host");
  registerSafely(createConnectorsMetaConnector({ listConnectorInfo, getConnectorInfo, testConnector }), "host");
  registerSafely(createMcpMetaConnector({ listServers: listMcpServerInfos, addServer: addMcpServer, removeServer: removeMcpServerByRef }), "host");
  registerSafely(createBuilderConnector({ reload: reloadCustomConnectors }), "host");
  customIds = new Set((opts.packageConnectors ? [] : customConnectors).map((c) => c.id));
  if (opts.siblingModules !== false) await registerSiblingConnectors();

  activateEveryone();

  if (opts.mcp !== false) {
    try {
      const r = await mcp.syncMcpServers(regs());
      if (r.loaded.length) hostLog(SCOPE, "info", `${r.loaded.length} MCP server${r.loaded.length === 1 ? "" : "s"} loaded`);
    } catch (e) {
      hostLog(SCOPE, "error", "MCP sync failed", { error: e });
    }
  }

  setConnectorStatsGetter(() => connectorStats());

  // First status pass in the background so boot is not held up by slow probes;
  // event sources start once it completes (idempotent with pulse calling it too).
  bootStatusPass = refreshStatuses()
    .then(async () => {
      if (opts.autoStartEventSources !== false && started) await startEventSources();
    })
    .catch((e) => hostLog(SCOPE, "warn", "initial status pass failed", { error: e }))
    .finally(() => {
      bootStatusPass = null;
    });

  const every = opts.statusRefreshMs ?? STATUS_REFRESH_MS;
  if (every > 0) stopStatusTimer = trackedSetInterval(SCOPE, () => void refreshStatuses({ force: true }), every);
}

export async function stopConnectors(): Promise<void> {
  if (!started) return;
  stopStatusTimer?.();
  stopStatusTimer = null;
  await stopEventSources();
  setConnectorStatsGetter(null);
  // 16 GB Mac: never leave the shared headless Chrome behind (a Bun.spawn child
  // survives process.exit, and a reused orphan is never killed on later boots).
  try {
    await withTimeout(closeBrowser(), 3_000, "closeBrowser");
  } catch (e) {
    hostLog(SCOPE, "debug", "browser close failed", { error: e });
  }
  if (toolRegistry && connectorRegistry) {
    try {
      await mcp.unloadAll({ tools: toolRegistry, connectors: connectorRegistry });
    } catch (e) {
      hostLog(SCOPE, "debug", "MCP unload failed", { error: e });
    }
    connectorRegistry.clear();
    toolRegistry.clear();
  }
  lastStates.clear();
  toolRegistry = null;
  connectorRegistry = null;
  started = false;
}

/** Tests: wait for the background boot status pass. */
export async function awaitBootStatusPass(): Promise<void> {
  if (bootStatusPass) await bootStatusPass;
}

// ---------------------------------------------------------------------------
// ConnectorInfo
// ---------------------------------------------------------------------------

function requireConnector(id: string): Connector {
  const c = regs().connectors.get(id);
  if (!c) throw new ConnectorNotFoundError(id);
  return c;
}

async function infoFor(c: Connector, opts: { force?: boolean } = {}): Promise<ConnectorInfoFull> {
  const { connectors, tools } = regs();
  const st = await statusOf(c.id, opts);
  return buildConnectorInfo(infoDeps, {
    connector: c,
    status: st,
    tools: connectors.toolsFor(c.id),
    trusted: connectors.isTrusted(c.id) !== false,
    eventSources: eventSourceRows(c.id),
    registry: tools,
  });
}

export async function listConnectorInfo(): Promise<ConnectorInfoFull[]> {
  const { connectors } = regs();
  return Promise.all(connectors.list().map((c) => infoFor(c)));
}

export async function getConnectorInfo(id: string): Promise<ConnectorInfoFull | null> {
  const c = regs().connectors.get(id);
  return c ? infoFor(c) : null;
}

export async function listCategories(): Promise<ConnectorCategorySummary[]> {
  return categorySummaries(await listConnectorInfo());
}

/** Re-status + re-register tools (MCP servers reconnect and re-discover). */
export async function refreshConnector(id: string): Promise<ConnectorInfoFull> {
  const c = requireConnector(id);
  const { connectors, tools } = regs();
  const loadedMcp = mcp.loadedByConnectorId(id);
  if (loadedMcp) {
    await mcp.reloadMcpServer(loadedMcp.dbId, { tools, connectors });
  } else {
    connectors.invalidateStatus(id);
    try {
      await withTimeout(Promise.resolve(c.onConfigured?.(ctxFor(id))), STATUS_TIMEOUT_MS, `onConfigured(${id})`);
    } catch (e) {
      hostLog(SCOPE, "warn", `onConfigured(${id}) failed`, { error: e });
    }
    activateOne(id);
  }
  const fresh = requireConnector(id);
  const st = await statusOf(id, { force: true });
  if (eventSourcesOn) {
    stopSourcesFor(id);
    await reconcileSourcesFor(id, st.state);
  }
  return infoFor(fresh); // status is fresh in the registry cache
}

/**
 * Store requirement values: secrets → setSecret (encrypted), everything else →
 * settings. '' (or null) clears — secrets are stored as '' because the secrets
 * module has no delete and readers treat '' as absent.
 */
/**
 * Undeclared `<id>.*` keys are classified by name: anything that looks like a
 * credential is stored through setSecret (encrypted) rather than plaintext settings.
 * `secretOrSetting()` reads both, so connectors see the value either way.
 */
export const SECRET_LIKE_KEY = /(token|secret|passw(or)?d|api[_-]?key|credential|auth|private)/i;

export async function setupConnector(id: string, values: Record<string, string | number | boolean | null>): Promise<ConnectorInfoFull> {
  const c = requireConnector(id);
  const byKey = new Map(c.requirements.map((r) => [r.key, r] as const));
  const issues: string[] = [];
  const writes: (() => void)[] = [];
  for (const [key, raw] of Object.entries(values)) {
    const req = byKey.get(key);
    if (!req && !key.startsWith(`${id}.`)) {
      issues.push(`"${key}" is not a requirement of ${id}`);
      continue;
    }
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(key)) {
      issues.push(`"${key}" is not a valid key`);
      continue;
    }
    const clear = raw === null || (typeof raw === "string" && raw.trim() === "");
    const kind = req?.kind ?? (SECRET_LIKE_KEY.test(key.slice(id.length + 1)) ? "secret" : "setting");
    if (kind === "secret" || kind === "oauth") {
      const str = clear ? "" : String(raw).trim();
      writes.push(() => setSecret(key, str));
      if (kind === "oauth" && clear) writes.push(() => repo.setSetting(key, null));
    } else {
      const v = clear ? null : typeof raw === "string" ? raw.trim() : raw;
      writes.push(() => repo.setSetting(key, v));
    }
  }
  if (issues.length) throw new ConnectorSetupError("invalid setup values", issues);
  if (!writes.length) throw new ConnectorSetupError("no values given");
  for (const w of writes) w();
  hostLog(SCOPE, "info", `setup saved for ${id}`, { keys: Object.keys(values) });
  return refreshConnector(id);
}

export async function testConnector(id: string): Promise<SelfTestResult> {
  const c = requireConnector(id);
  const t0 = Date.now();
  try {
    if (c.selfTest) {
      const r = await withTimeout(c.selfTest(ctxFor(id)), SELFTEST_TIMEOUT_MS, `selfTest(${id})`);
      return { ok: !!r?.ok, detail: scrubDetail(String(r?.detail ?? (r?.ok ? "ok" : "failed"))) ?? "", durationMs: r?.durationMs ?? Date.now() - t0 };
    }
    const st = await statusOf(id, { force: true });
    return { ok: st.state === "ready", detail: scrubDetail(st.detail) ?? (st.state === "ready" ? "ready (no dedicated self-test)" : st.state), durationMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, detail: scrubDetail((e as Error).message) ?? "failed", durationMs: Date.now() - t0 };
  }
}

export async function setConnectorTrusted(id: string, trusted: boolean): Promise<ConnectorInfoFull> {
  requireConnector(id);
  const { connectors, tools } = regs();
  const loadedMcp = mcp.loadedByConnectorId(id);
  if (loadedMcp) {
    mk2.setMcpServerTrusted(loadedMcp.dbId, trusted);
    await mcp.reloadMcpServer(loadedMcp.dbId, { tools, connectors });
  } else {
    repo.setSetting(`${TRUST_SETTING_PREFIX}${id}`, trusted);
    connectors.setTrusted(id, trusted);
  }
  const info = await infoFor(requireConnector(id));
  broadcastStatus(id, info.status, { trusted });
  return info;
}

// ---------------------------------------------------------------------------
// MCP servers (used by routes/mcp.ts and the mcp_meta connector)
// ---------------------------------------------------------------------------

function resolveMcpRow(idOrName: string) {
  return mk2.getMcpServer(idOrName) ?? mk2.getMcpServerByName(idOrName);
}

function discoveryFor(l: mcp.LoadedMcp | null, st: ConnectorStatus | null): McpTestResult {
  if (!l) return { ok: false, detail: "server not loaded", tools: [] };
  const tools = regs().connectors.toolsFor(l.connectorId) as (Tool & { mcp?: { toolName: string } })[];
  const ok = st ? st.state === "ready" : !l.lastError;
  return {
    ok,
    detail: scrubDetail(st?.detail ?? l.lastError ?? (ok ? "connected" : "not connected")) ?? "",
    tools: tools.map((t) => ({ name: t.mcp?.toolName ?? t.name, description: t.description.split("\n")[0] ?? "", registryName: t.name })),
  };
}

export async function listMcpServerInfos(): Promise<McpServerInfo[]> {
  const r = regs();
  return Promise.all(mk2.listMcpServers().map((row) => mcp.describeMcpServer(row, r)));
}

export async function getMcpServerInfo(id: string): Promise<McpServerInfo | null> {
  const row = mk2.getMcpServer(id);
  return row ? mcp.describeMcpServer(row, regs()) : null;
}

export async function addMcpServer(input: {
  name: string;
  transport: "stdio" | "http";
  command?: string | null;
  args?: string[];
  url?: string | null;
  env?: Record<string, string>;
  trusted?: boolean;
  enabled?: boolean;
}): Promise<{ server: McpServerInfo; discovery: McpTestResult }> {
  const r = regs();
  const row = mk2.createMcpServer({ name: input.name, transport: input.transport, command: input.command ?? null, args: input.args ?? [], url: input.url ?? null, env: input.env ?? {}, trusted: !!input.trusted, enabled: input.enabled ?? true });
  await mcp.syncMcpServers(r);
  const l = mcp.getLoaded(row.id) ?? null;
  const st = l ? await statusOf(l.connectorId, { force: true }) : null;
  const server = await mcp.describeMcpServer(row, r);
  return { server, discovery: discoveryFor(l, st) };
}

export async function updateMcpServer(id: string, patch: { command?: string | null; args?: string[]; url?: string | null; env?: Record<string, string>; trusted?: boolean; enabled?: boolean }): Promise<McpServerInfo | null> {
  const r = regs();
  const row = mk2.getMcpServer(id);
  if (!row) return null;
  const merged = { ...patch, ...(patch.env !== undefined ? { env: mcp.mergeEnv(row.env, patch.env) } : {}) };
  const updated = mk2.updateMcpServer(id, merged);
  if (!updated) return null;
  if (updated.enabled) await mcp.reloadMcpServer(id, r);
  else await mcp.unloadMcpServer(id, r);
  const l = mcp.getLoaded(id);
  if (l) await statusOf(l.connectorId, { force: true });
  return mcp.describeMcpServer(updated, r);
}

export async function removeMcpServer(id: string): Promise<boolean> {
  const r = regs();
  const row = mk2.getMcpServer(id);
  if (!row) return false;
  const l = mcp.getLoaded(id);
  await mcp.unloadMcpServer(id, r);
  if (l) lastStates.delete(l.connectorId);
  return mk2.deleteMcpServer(id);
}

async function removeMcpServerByRef(idOrName: string): Promise<boolean> {
  const row = resolveMcpRow(idOrName);
  return row ? removeMcpServer(row.id) : false;
}

export async function testMcpServer(id: string): Promise<McpTestResult | null> {
  const row = mk2.getMcpServer(id);
  if (!row) return null;
  return mcp.probeMcpServer(row);
}

export async function setMcpServerTrusted(id: string, trusted: boolean): Promise<McpServerInfo | null> {
  const r = regs();
  const row = mk2.setMcpServerTrusted(id, trusted);
  if (!row) return null;
  if (row.enabled) await mcp.reloadMcpServer(id, r);
  const l = mcp.getLoaded(id);
  if (l) {
    const st = await statusOf(l.connectorId, { force: true });
    broadcastStatus(l.connectorId, st, { trusted });
  }
  return mcp.describeMcpServer(row, r);
}

// ---------------------------------------------------------------------------
// OAuth-capable connectors (GET /oauth/status)
// ---------------------------------------------------------------------------

export async function listOauthStatus(): Promise<OAuthConnectorStatus[]> {
  const { connectors } = regs();
  const out: OAuthConnectorStatus[] = [];
  for (const c of connectors.list()) {
    const oauthReq = c.requirements.find((r) => r.kind === "oauth");
    if (!oauthReq) continue;
    const st = await statusOf(c.id);
    const connected = requirementConfigured(infoDeps, c.id, oauthReq, st);
    const row: OAuthConnectorStatus = { id: c.id, name: c.name, connected, state: st.state, ...(st.detail ? { detail: scrubDetail(st.detail) } : {}) };
    if (c.id === "google") {
      row.startHint = "/oauth/google/start";
      row.callbackUrl = googleRedirectUri();
    } else if (c.id === "spotify") {
      row.startHint = "spotify_auth_url";
      row.callbackUrl = SPOTIFY_REDIRECT_URI;
    } else if (oauthReq.help) row.startHint = oauthReq.help;
    out.push(row);
  }
  return out;
}

/** After an OAuth callback stored a credential: re-status + broadcast. */
export async function noteOauthCompleted(connectorId: string): Promise<ConnectorStatus | null> {
  if (!connectorRegistry?.has(connectorId)) return null;
  connectorRegistry.invalidateStatus(connectorId);
  const st = await statusOf(connectorId, { force: true });
  broadcastStatus(connectorId, st, { oauth: "completed" });
  if (eventSourcesOn) await reconcileSourcesFor(connectorId, st.state);
  return st;
}

// ---------------------------------------------------------------------------
// runtime connectors (hub ⇄ Mac node proxies — nodes/registry.ts)
// ---------------------------------------------------------------------------
// A node's connectors come and go after boot. These helpers register/activate
// them into the live registries exactly like boot-time connectors (status
// broadcasts, event-source reconciliation, policy by risk) so the agent, the
// approvals flow and `/api/connectors` need no special cases.

/**
 * Register a connector after boot and activate its tools. An existing connector
 * with the same id is replaced (its tools unregistered first). Resolves to the
 * fresh status (broadcast when it changed).
 */
export async function registerRuntimeConnector(connector: Connector, opts: { trusted?: boolean } = {}): Promise<ConnectorStatus> {
  const { connectors } = regs();
  if (connectors.has(connector.id)) await unregisterRuntimeConnector(connector.id, { quiet: true });
  connectors.register(connector, { trusted: opts.trusted ?? trustSetting(connector.id) ?? true });
  const tools = activateOne(connector.id);
  hostLog(SCOPE, "info", `runtime connector ${connector.id} registered (${tools.length} tool${tools.length === 1 ? "" : "s"})`);
  const st = await statusOf(connector.id, { force: true });
  if (eventSourcesOn) await reconcileSourcesFor(connector.id, st.state);
  return st;
}

/** Remove a runtime connector and its tools. Returns false when it was not registered. */
export async function unregisterRuntimeConnector(id: string, opts: { quiet?: boolean } = {}): Promise<boolean> {
  if (!toolRegistry || !connectorRegistry || !connectorRegistry.has(id)) return false;
  stopSourcesFor(id);
  connectorRegistry.deactivate(id, toolRegistry);
  connectorRegistry.unregister(id);
  const had = lastStates.delete(id);
  if (had && !opts.quiet) broadcastStatus(id, { state: "unavailable", detail: "removed" }, { removed: true });
  return true;
}

/**
 * Keep the connector row but drop its tools and re-status it — a node went
 * offline, so its proxy connector now reports `unavailable — <node> offline`.
 */
export async function suspendRuntimeConnector(id: string): Promise<ConnectorStatus | null> {
  if (!toolRegistry || !connectorRegistry || !connectorRegistry.has(id)) return null;
  stopSourcesFor(id);
  connectorRegistry.deactivate(id, toolRegistry);
  connectorRegistry.invalidateStatus(id);
  return statusOf(id, { force: true });
}

/** Re-status one connector right now (broadcasts when the state moved). */
export async function refreshRuntimeConnectorStatus(id: string): Promise<ConnectorStatus | null> {
  if (!connectorRegistry?.has(id)) return null;
  connectorRegistry.invalidateStatus(id);
  return statusOf(id, { force: true });
}

/** Is a tool name taken on the hub (local, MCP or another node's)? False before boot. */
export function hasTool(name: string): boolean {
  return toolRegistry?.has(name) ?? false;
}

// ---------------------------------------------------------------------------
// owner-built ("custom") connectors: hot reload (roadmap 6d)
// ---------------------------------------------------------------------------

/** Ids of the custom connectors currently registered (seeded from the static import at boot). */
let customIds = new Set<string>();
let reloadSeq = 0;
export const CUSTOM_CONNECTORS_MODULE = path.resolve(import.meta.dir, "../../../../packages/connectors/src/custom/index.ts");

function isConnectorLike(c: unknown): c is Connector {
  const x = c as Partial<Connector> | null;
  return !!x && typeof x.id === "string" && typeof x.name === "string" && typeof x.tools === "function" && typeof x.status === "function";
}

/**
 * Re-import packages/connectors/src/custom/index.ts (cache-busting query so bun
 * re-evaluates it and its ./<name> modules), unregister the previous custom
 * connectors and register the new set; statuses are refreshed on registration.
 */
export async function reloadCustomConnectors(opts: { modulePath?: string } = {}): Promise<{ registered: string[]; removed: string[]; tools: number }> {
  regs(); // throws NotStartedError before boot
  const file = opts.modulePath ?? CUSTOM_CONNECTORS_MODULE;
  // Date.now() alone can repeat within one millisecond (two reloads back to back) and hand back the cached module.
  const mod = (await import(`${file}?reload=${Date.now()}-${++reloadSeq}`)) as { customConnectors?: unknown; default?: unknown };
  const raw = Array.isArray(mod.customConnectors) ? mod.customConnectors : Array.isArray(mod.default) ? mod.default : null;
  if (!raw) throw new Error(`${file} does not export customConnectors[]`);
  const next = raw.filter(isConnectorLike);
  const removed: string[] = [];
  for (const id of customIds) {
    if (await unregisterRuntimeConnector(id, { quiet: true })) removed.push(id);
  }
  customIds = new Set();
  const registered: string[] = [];
  const toolsBefore = regs().tools.list().length;
  for (const c of next) {
    try {
      await registerRuntimeConnector(c);
      customIds.add(c.id);
      registered.push(c.id);
    } catch (e) {
      hostLog(SCOPE, "error", `custom connector ${c.id} failed to register`, { error: e });
    }
  }
  const tools = Math.max(0, regs().tools.list().length - toolsBefore);
  hostLog(SCOPE, "info", `custom connectors reloaded: ${registered.length} registered, ${removed.length} removed`);
  try {
    hub.global("connectors_reloaded", { registered, removed });
  } catch {
    /* ignore */
  }
  return { registered, removed, tools };
}

export function customConnectorIds(): string[] {
  return [...customIds];
}
