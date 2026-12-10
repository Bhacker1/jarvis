// Agent service (MK2-SPEC §3–§5 host side; MK2-API `/api/agent`, `/api/tools`,
// `/api/approvals`). Owns: the selected Provider, the persisted approval broker,
// THE tool executor (policy + approvals + audit), conversation turns with WS
// streaming, channel inbound handling and the MCP bridge config for the
// claude-cli provider.
import fs from "node:fs";
import path from "node:path";
import {
  clampAutocompact,
  getCliRateLimit,
  runTurn,
  setCliRateLimit,
  selectProviderWithReason,
  trimOldToolResults,
  type CliRateLimit,
  type CliSessionRecord,
  type CliSessionStore,
  type CliStreamOptions,
  type Actor,
  type Approval,
  type ApprovalResolution,
  type ChannelCapabilities,
  type InboundMessage,
  type PolicyDecision,
  type Provider,
  type ProviderId,
  type StoredMessage,
  type Tool,
  type ToolRegistry,
  type TurnContext,
  type TurnEvent,
  prefixedId,
} from "@jarvis/core";
import type { ProviderInfo } from "@jarvis/shared";
import { MAIN_CONVERSATION_ID, PULSE_CONVERSATION_ID, agentChannel, pickFallbackAck } from "@jarvis/shared";
import { CLAUDE_BIN, DATA_DIR, PORT } from "../config";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import { bus } from "../core/bus";
import {
  getSecretSafe,
  hostLog,
  makeToolContext,
  setProviderInfoGetter,
  setToolExecutor,
} from "../core/host";
import { getInternalToken } from "../core/internal-token";
import { hub } from "../server/ws";
import { MK2_SETTING_DEFAULTS, readSettings } from "../server/routes/settings";
// Other Wave 2 modules are being built concurrently; access them by name, defensively.
import * as connectorsMod from "../connectors";
import * as channelsMod from "../channels";
import * as memoryMod from "../memory";
import { PersistedApprovalBroker } from "./approvals";
import { createExecutor, describePolicy, gatedOverride, type ExecuteToolFn, type ExecuteToolResult } from "./executor";
import { formatMinutes, parseChannelCommand } from "./commands";
import { agentPendingApprovals } from "./approval-context";
import { SeqCounter, PERSISTED_EVENT_TYPES, toJobEvent } from "./stream";
import { isLoadEverything, normaliseCoreTools } from "./core-tools";
import {
  VOICE_FAST_BUDGET_MS,
  VOICE_REPLY_CONTEXT,
  clearVoiceCarry,
  recordVoiceCarry,
  renderVoiceCarry,
  runFastVoicePass,
  spokenWords,
  voiceCarryKey,
  voiceTurnEffort,
  voiceTurnModel,
  type FastVoiceOutcome,
  type VoiceCarryStore,
} from "./voice-turn";
import type { VoiceTurnTrace } from "../voice/latency";

export { PersistedApprovalBroker } from "./approvals";
export { parseChannelCommand, splitForChannel, formatMinutes } from "./commands";
export { describePolicy } from "./executor";
export type { ExecuteToolResult } from "./executor";
export { SeqCounter, replayFromMessages, toReplayEvent } from "./stream";
export { DEFAULT_CORE_TOOLS, PULSE_ALWAYS_LOAD } from "./core-tools";

const SCOPE = "agent";
/** Mark I's brain already owns ~/.jarvis2/jarvis-mcp.json; Mark II uses its own file. */
export const MCP_CONFIG_PATH = path.join(DATA_DIR, "jarvis-mk2-mcp.json");
export const CLI_CWD = path.join(DATA_DIR, "brain");
const BRIDGE_PATH = path.resolve(import.meta.dir, "../mcp-bridge.ts");
const HISTORY_LIMIT = 60;
/**
 * claude-cli: how long a conversation's CLI session stays resumable. Within this window
 * a turn continues the session (full tool history, warm prompt cache). Past it the next
 * turn starts a new session seeded with the rolling summary and the recent messages —
 * a few thousand tokens instead of re-reading a cold session of up to
 * `agent.compactAtTokens`.
 */
export const CLI_SESSION_MAX_IDLE_MS = 6 * 60 * 60_000;

function cliSessionKey(conversationId: string) {
  return `conversation.cliSession.${conversationId}`;
}

/** CLI session ids live in the settings table, so `--resume` survives restarts and provider rebuilds. */
const cliSessionStore: CliSessionStore = {
  load(conversationId) {
    const v = repo.getSetting<CliSessionRecord | null>(cliSessionKey(conversationId), null);
    return v && typeof v === "object" && typeof v.id === "string" && typeof v.at === "number" ? v : undefined;
  },
  save(conversationId, record) {
    if (record) repo.setSetting(cliSessionKey(conversationId), record);
    else repo.deleteSetting(cliSessionKey(conversationId));
  },
};

/** Fast voice exchanges the claude-cli session has not seen yet (voice-turn.ts), in the settings table. */
const carryStore: VoiceCarryStore = {
  get: (key) => repo.getSetting<unknown>(key, null),
  set: (key, value) => repo.setSetting(key, value),
  delete: (key) => repo.deleteSetting(key),
};

/**
 * Drop everything the agent keeps per conversation outside the messages table: the CLI
 * session (a cleared conversation must not be resumed with its old memory intact), the
 * compaction cutoff and the summary counter (which otherwise blocks new summaries until
 * the message count passes its old value).
 */
export function forgetConversationState(conversationId: string): void {
  try {
    const p = provider as (Provider & { setSessionId?: (key: string, id: string | null) => void }) | null;
    if (p?.id === "claude-cli" && typeof p.setSessionId === "function") p.setSessionId(conversationId, null);
    // Rows are removed, not zeroed: every reader falls back to the same defaults, and a
    // deleted conversation should leave nothing behind.
    repo.deleteSetting(cliSessionKey(conversationId));
    repo.deleteSetting(historyFromKey(conversationId));
    repo.deleteSetting(`conversation.summaryCount.${conversationId}`);
    repo.deleteSetting(voiceCarryKey(conversationId));
  } catch (e) {
    hostLog(SCOPE, "warn", "could not reset conversation state", { error: e, conversationId });
  }
}
const SUMMARY_THRESHOLD = 80;
const SUMMARY_STEP = 20;
const DEFAULT_CAPABILITIES: ChannelCapabilities = { markdown: "light", maxLength: 20_000, images: true, inbound: true };

// ---------------------------------------------------------------------------
// settings helpers
// ---------------------------------------------------------------------------

type Mk2Key = keyof typeof MK2_SETTING_DEFAULTS;

function setting<K extends Mk2Key>(key: K): (typeof MK2_SETTING_DEFAULTS)[K] {
  const def = MK2_SETTING_DEFAULTS[key];
  try {
    const v = repo.getSetting<unknown>(key, undefined);
    if (v === undefined || v === null) return def;
    if (def !== null && typeof v !== typeof def) return def;
    if (Array.isArray(def) && !Array.isArray(v)) return def;
    return v as (typeof MK2_SETTING_DEFAULTS)[K];
  } catch {
    return def;
  }
}

function approvalTimeoutMs(): number {
  const min = Number(setting("approvals.timeoutMin"));
  return (Number.isFinite(min) && min > 0 ? min : 30) * 60_000;
}

function policyOverride(toolName: string): PolicyDecision | undefined {
  try {
    const v = repo.getSetting<unknown>(`policy.${toolName}`, null);
    return v === "auto" || v === "ask" || v === "deny" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Setting `agent.coreTools`, normalised (["*"] = load every schema up front). */
export function coreToolNames(): string[] {
  return normaliseCoreTools(setting("agent.coreTools"));
}

/** Whether the claude-cli provider should defer non-core tools behind ToolSearch. */
export function cliDeferTools(): boolean {
  return !isLoadEverything(coreToolNames());
}

/** Setting `agent.compactAtTokens` (positive integer; default 120k). */
export function compactAtTokens(): number {
  const n = Number(setting("agent.compactAtTokens"));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : MK2_SETTING_DEFAULTS["agent.compactAtTokens"];
}

/** policyOverride as the executor / turn loop apply it (self-gated tools ask inside the tool). */
function runtimePolicyOverride(toolName: string): PolicyDecision | undefined {
  return gatedOverride(toolName, policyOverride(toolName));
}

// ---------------------------------------------------------------------------
// cross-module lookups (defensive: the other modules may land later)
// ---------------------------------------------------------------------------

type AnyModule = Record<string, unknown>;

export function getToolRegistry(): ToolRegistry | null {
  const fn = (connectorsMod as AnyModule).getToolRegistry;
  if (typeof fn !== "function") return null;
  try {
    return (fn as () => ToolRegistry | null | undefined)() ?? null;
  } catch (e) {
    hostLog(SCOPE, "warn", "getToolRegistry() threw", { error: e });
    return null;
  }
}

function isConnectorTrusted(connectorId: string | undefined, _tool: Tool): boolean {
  if (!connectorId) return true;
  const fn = (connectorsMod as AnyModule).getConnectorRegistry;
  if (typeof fn !== "function") return true;
  try {
    const reg = (fn as () => { isTrusted?: (id: string) => boolean } | null | undefined)();
    if (!reg || typeof reg.isTrusted !== "function") return true;
    return reg.isTrusted(connectorId) !== false;
  } catch {
    return true;
  }
}

function channelCapabilities(channel: string): ChannelCapabilities {
  const fn = (channelsMod as AnyModule).getChannelCapabilities;
  if (typeof fn === "function") {
    try {
      const caps = (fn as (c: string) => Partial<ChannelCapabilities> | null | undefined)(channel);
      if (caps && typeof caps === "object") return { ...DEFAULT_CAPABILITIES, ...caps };
    } catch (e) {
      hostLog(SCOPE, "debug", "getChannelCapabilities() threw", { error: e });
    }
  }
  switch (channel) {
    case "telegram":
    case "discord":
    case "imessage":
    case "sms":
    case "whatsapp":
      return { markdown: "none", maxLength: channel === "sms" ? 1500 : 4000, images: channel !== "sms", inbound: true };
    case "slack":
      return { markdown: "light", maxLength: 4000, images: true, inbound: true };
    case "macos-notify":
    case "push":
      return { markdown: "none", maxLength: 200, images: false, inbound: false };
    case "email":
      return { markdown: "light", maxLength: 50_000, images: true, inbound: true };
    default:
      return DEFAULT_CAPABILITIES;
  }
}

async function memoryContext(inputText: string, opts: { touch?: boolean } = {}): Promise<{ profileSummary: string; memories: { subject: string; content: string }[] }> {
  const empty = { profileSummary: "", memories: [] as { subject: string; content: string }[] };
  const fn = (memoryMod as AnyModule).buildMemoryContext;
  if (typeof fn !== "function") return empty;
  try {
    const r = await (fn as (t: string, o: { touch?: boolean }) => unknown)(inputText, opts);
    if (!r || typeof r !== "object") return empty;
    const o = r as { profileSummary?: unknown; memories?: unknown };
    return {
      profileSummary: typeof o.profileSummary === "string" ? o.profileSummary : "",
      memories: Array.isArray(o.memories)
        ? (o.memories as { subject?: unknown; content?: unknown }[])
            .filter((m) => m && typeof m.content === "string")
            .map((m) => ({ subject: typeof m.subject === "string" ? m.subject : "", content: String(m.content) }))
        : [],
    };
  } catch (e) {
    hostLog(SCOPE, "warn", "buildMemoryContext() failed", { error: e });
    return empty;
  }
}

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

let provider: Provider | null = null;
let selectionReason = "not started";
let providerFingerprint = "";
/** Set when the Anthropic key is out of credits / rejected: stay on the Claude Code
 *  subscription until the key or provider preference changes (fingerprint reset). */
let billingFallback = false;

/** Does this provider failure mean the API key cannot be used right now? */
export function isBillingOrAuthFailure(error: string | undefined): boolean {
  if (!error) return false;
  return /credit balance|usage credits|out of credits|insufficient[_ ]credits|billing|payment|quota exceeded|\b40[13]\b|\b402\b|invalid x-api-key|authentication_error|permission_error/i.test(error);
}

function subscriptionProvider(): Provider | null {
  try {
    const s = readSettingsSafe();
    const sel = selectProviderWithReason({
      preferred: "claude-cli",
      claudeBin: CLAUDE_BIN,
      model: s.agent.model,
      fastModel: s.agent.fastModel,
      effort: s.agent.effort as "low" | "medium" | "high" | "xhigh" | "max",
      mcpConfigPath: fs.existsSync(MCP_CONFIG_PATH) ? MCP_CONFIG_PATH : undefined,
      cliCwd: CLI_CWD,
      cliDeferTools: cliDeferTools(),
      cliSessionStore,
      cliSessionMaxIdleMs: CLI_SESSION_MAX_IDLE_MS,
    });
    return sel.provider.id === "claude-cli" ? sel.provider : null;
  } catch {
    return null;
  }
}

function providerOptionsFingerprint(apiKey: string | null): string {
  const s = readSettingsSafe();
  const keySig = apiKey ? `${apiKey.length}:${apiKey.slice(-4)}` : process.env.ANTHROPIC_API_KEY ? "env" : "";
  return JSON.stringify([s.provider.preferred, s.agent.model, s.agent.fastModel, s.agent.effort, keySig, cliDeferTools()]);
}

function readSettingsSafe() {
  try {
    return readSettings();
  } catch {
    return {
      provider: { preferred: MK2_SETTING_DEFAULTS["provider.preferred"] as string },
      agent: {
        model: MK2_SETTING_DEFAULTS["agent.model"],
        fastModel: MK2_SETTING_DEFAULTS["agent.fastModel"],
        effort: MK2_SETTING_DEFAULTS["agent.effort"],
        maxIterations: MK2_SETTING_DEFAULTS["agent.maxIterations"],
        coreTools: [...MK2_SETTING_DEFAULTS["agent.coreTools"]],
        compactAtTokens: MK2_SETTING_DEFAULTS["agent.compactAtTokens"],
      },
      persona: { address: MK2_SETTING_DEFAULTS["persona.address"] },
      voice: { enabled: MK2_SETTING_DEFAULTS["voice.enabled"] },
      timezone: MK2_SETTING_DEFAULTS.timezone,
    };
  }
}

const USAGE_SETTING = "subscription.usage";
let usageSavedAt = 0;

/** After a restart, show the last known subscription usage until a turn reports a newer one. */
function restoreSubscriptionUsage(): void {
  if (getCliRateLimit()) return;
  try {
    const v = repo.getSetting<CliRateLimit | null>(USAGE_SETTING, null);
    if (v && typeof v === "object" && typeof v.observedAt === "number" && v.windows && typeof v.windows === "object") {
      setCliRateLimit(v);
      usageSavedAt = v.observedAt;
    }
  } catch {
    /* the meter simply starts empty */
  }
}

/** Keep the newest usage reading across restarts (one small settings write per turn). */
function saveSubscriptionUsage(): void {
  const v = getCliRateLimit();
  if (!v || v.observedAt === usageSavedAt) return;
  try {
    repo.setSetting(USAGE_SETTING, v);
    usageSavedAt = v.observedAt;
  } catch {
    /* non-fatal */
  }
}

/** Re-run provider selection from settings + secrets; publishes `provider.id` for web_search. */
export function rebuildProvider(): Provider {
  restoreSubscriptionUsage();
  const apiKey = getSecretSafe("anthropic.apiKey");
  const s = readSettingsSafe();
  const nextFp = providerOptionsFingerprint(apiKey);
  if (nextFp !== providerFingerprint) billingFallback = false; // new key / preference → try the API again
  const preferred = billingFallback ? ("claude-cli" as const) : (s.provider.preferred as ProviderId | "auto");
  try {
    const sel = selectProviderWithReason({
      apiKey,
      claudeBin: CLAUDE_BIN,
      preferred,
      model: s.agent.model,
      fastModel: s.agent.fastModel,
      effort: s.agent.effort as "low" | "medium" | "high" | "xhigh" | "max",
      mcpConfigPath: fs.existsSync(MCP_CONFIG_PATH) ? MCP_CONFIG_PATH : undefined,
      cliCwd: CLI_CWD,
      cliDeferTools: cliDeferTools(),
      cliSessionStore,
      cliSessionMaxIdleMs: CLI_SESSION_MAX_IDLE_MS,
    });
    provider = sel.provider;
    selectionReason = billingFallback ? `API key out of credits/rejected — using the Claude Code subscription (${sel.reason})` : sel.reason;
  } catch (e) {
    hostLog(SCOPE, "error", "provider selection failed", { error: e });
    selectionReason = `provider selection failed: ${(e as Error).message}`;
    provider = provider ?? selectProviderWithReason({ preferred: "auto", fileExists: () => false }).provider;
  }
  providerFingerprint = providerOptionsFingerprint(apiKey);
  try {
    repo.setSetting("provider.id", provider.id);
  } catch (e) {
    hostLog(SCOPE, "warn", "could not publish provider.id", { error: e });
  }
  hostLog(SCOPE, "info", `provider: ${provider.id} — ${selectionReason}`);
  return provider;
}

let pinnedForTests = false;
/** Tests: pin a provider (e.g. a ClaudeCliProvider with a fake spawn); null restores normal selection. */
export function setProviderForTests(p: Provider | null): void {
  provider = p;
  pinnedForTests = !!p;
  providerFingerprint = "";
  selectionReason = p ? "pinned for tests" : "not started";
}

/** The active provider; transparently rebuilt when provider settings or the key changed. */
export function getProvider(): Provider {
  if (pinnedForTests && provider) return provider;
  if (!provider) return rebuildProvider();
  try {
    const fp = providerOptionsFingerprint(getSecretSafe("anthropic.apiKey"));
    if (fp !== providerFingerprint) return rebuildProvider();
  } catch {
    /* keep the current provider */
  }
  return provider;
}

export function getProviderInfo(): ProviderInfo {
  const p = getProvider();
  const d = p.describe();
  return {
    id: p.id,
    label: d.label,
    ...(d.model ? { model: d.model } : {}),
    ready: d.ready,
    ...(d.detail ? { detail: d.detail } : {}),
    reason: selectionReason,
  };
}

/** Write the MCP bridge config the claude-cli provider loads (`--mcp-config`). */
export function writeMcpBridgeConfig(): string {
  fs.mkdirSync(CLI_CWD, { recursive: true });
  const cfg = {
    mcpServers: {
      jarvis: {
        command: process.execPath,
        args: ["run", BRIDGE_PATH],
        env: { JARVIS_PORT: String(PORT), JARVIS_INTERNAL_TOKEN: getInternalToken() },
      },
    },
  };
  // 0600: the file carries the per-boot internal token.
  fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(MCP_CONFIG_PATH, 0o600);
  } catch {
    /* best effort */
  }
  return MCP_CONFIG_PATH;
}

// ---------------------------------------------------------------------------
// approvals
// ---------------------------------------------------------------------------

let broker: PersistedApprovalBroker | null = null;

function broadcastApproval(approval: Approval) {
  try {
    hub.global("approval", { approval });
  } catch (e) {
    hostLog(SCOPE, "warn", "approval broadcast failed", { error: e });
  }
  bus.emit("approval_changed", { approval });
  // Mirror onto the originating conversation's stream so chat UIs update inline.
  if (approval.actor.kind === "agent" && approval.status !== "pending") {
    publishTurnEvent(approval.actor.conversationId, { type: "approval_resolved", approvalId: approval.id, status: approval.status });
  }
}

export function getApprovalBroker(): PersistedApprovalBroker {
  if (!broker) {
    broker = new PersistedApprovalBroker({
      defaultTimeoutMs: approvalTimeoutMs,
      onChange: (a) => broadcastApproval(a),
    });
    broker.restore();
  }
  return broker;
}

export async function resolveApproval(idOrCode: string, decision: ApprovalResolution, via = "web"): Promise<Approval | null> {
  return getApprovalBroker().resolve(idOrCode, decision, via);
}

// ---------------------------------------------------------------------------
// tool executor
// ---------------------------------------------------------------------------

let executor: ExecuteToolFn | null = null;

function getExecutor(): ExecuteToolFn {
  if (!executor) {
    executor = createExecutor({
      registry: getToolRegistry,
      approvals: getApprovalBroker(),
      getOverride: runtimePolicyOverride,
      getShellAllowlist: () => setting("shell.allow"),
      isConnectorTrusted,
      approvalTimeoutMs,
      makeContext: (actor, channel, signal) => makeToolContext(actor, channel, { signal }),
      audit: (record) => {
        try {
          mk2.insertToolCall(record);
        } catch (e) {
          hostLog(SCOPE, "warn", "tool_calls insert failed", { error: e, toolName: record.toolName });
        }
        bus.emit("tool_called", { record });
      },
      onEvent: (e, actor) => {
        if (actor.kind === "agent") publishTurnEvent(actor.conversationId, e);
      },
    });
  }
  return executor;
}

/** Policy → approval → run → audit. Never throws; errors come back as `isError` results. */
export async function executeTool(
  name: string,
  input: unknown,
  actor: Actor,
  channel?: string,
  opts: { signal?: AbortSignal } = {},
): Promise<ExecuteToolResult> {
  try {
    return await getExecutor()(name, input, actor, channel, opts);
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    hostLog(SCOPE, "error", `executeTool(${name}) threw`, { error: message });
    return { content: [{ type: "text", text: `Tool "${name}" failed: ${message}` }], isError: true, summary: message };
  }
}

/** Tool rows for `GET /api/tools`. */
export function listToolRows(): {
  name: string;
  description: string;
  risk: Tool["risk"];
  connectorId: string | null;
  policy: PolicyDecision;
  effectivePolicy: PolicyDecision;
  override: PolicyDecision | null;
  hidden: boolean;
  inputSchema: Record<string, unknown>;
}[] {
  const registry = getToolRegistry();
  if (!registry) return [];
  return registry.list().map((t) => toolRow(registry, t));
}

export function toolRow(registry: ToolRegistry, t: Tool) {
  const pol = describePolicy(t, { getOverride: policyOverride, getShellAllowlist: () => setting("shell.allow"), isConnectorTrusted });
  return {
    name: t.name,
    description: t.description,
    risk: t.risk,
    connectorId: t.connectorId ?? null,
    policy: pol.policy,
    effectivePolicy: pol.effectivePolicy,
    override: pol.override,
    hidden: !!t.hidden,
    inputSchema: registry.jsonSchemaFor(t.name) ?? { type: "object", properties: {} },
  };
}

/** A tool row as the MCP bridge serves it to the claude CLI (deferred loading metadata). */
export interface BridgeToolRow extends ReturnType<typeof toolRow> {
  /** Schema goes in the first request (core tool or turn-specific must-have). */
  alwaysLoad: boolean;
  /** Extra words for ToolSearch (connector name + id). */
  searchHint?: string;
  /** The connector's guidance; the bridge appends it to deferred tools only. */
  guidance?: string;
}

/**
 * Tool rows for the MCP bridge. When a turn is running on `conversationId` with a tool
 * filter (pulse turns), only the tools that turn may use are listed, hidden ones it
 * explicitly allows included (stay_quiet); otherwise every visible tool. `alwaysLoad`
 * marks the core set (setting `agent.coreTools`) plus the turn's own must-haves.
 */
export function listBridgeToolRows(conversationId?: string | null): BridgeToolRow[] {
  const registry = getToolRegistry();
  if (!registry) return [];
  const scope = conversationId ? turnScope(conversationId) : null;
  const core = coreToolNames();
  const everything = isLoadEverything(core);
  const always = new Set<string>([...core, ...(scope?.alwaysLoad ?? [])]);
  const tools = scope?.toolFilter ? registry.list({ filter: scope.toolFilter }) : registry.list({ visibleOnly: true });
  return tools.map((t) => {
    const row = toolRow(registry, t);
    const alwaysLoad = everything || always.has(t.name);
    const cid = t.connectorId ?? "";
    const name = cid ? registry.connectorName(cid) : undefined;
    const guidance = !alwaysLoad && cid ? registry.connectorGuidance(cid) : undefined;
    return {
      ...row,
      hidden: false, // listed for this turn: the bridge must expose it
      alwaysLoad,
      ...(cid ? { searchHint: name && name !== cid ? `${name} ${cid}` : cid } : {}),
      ...(guidance ? { guidance } : {}),
    };
  });
}

/** Connectors whose guidance belongs in the system prompt when tools are deferred. */
function alwaysLoadedConnectorIds(registry: ToolRegistry, extra: readonly string[] = []): string[] {
  const names = new Set<string>([...coreToolNames(), ...extra]);
  const ids = new Set<string>();
  for (const t of registry.list()) if (t.connectorId && names.has(t.name)) ids.add(t.connectorId);
  return [...ids];
}

// ---------------------------------------------------------------------------
// WS streaming
// ---------------------------------------------------------------------------

const seq = new SeqCounter((key) => repo.maxSeq(key));

/** Emit one turn event on `agent:<id>`; persists user/assistant messages for replay. */
export function publishTurnEvent(conversationId: string, event: TurnEvent | { type: "user_message"; text: string; createdAt?: number }, at = Date.now()) {
  const key = agentChannel(conversationId);
  const payload =
    (event.type === "assistant_message" || event.type === "user_message") && !("createdAt" in event)
      ? { ...event, createdAt: at }
      : event;
  const ev = toJobEvent(conversationId, seq.next(key), payload as TurnEvent, at);
  if (PERSISTED_EVENT_TYPES.has(ev.type)) {
    try {
      repo.insertJobEvent(ev);
    } catch (e) {
      hostLog(SCOPE, "warn", "could not persist stream event", { error: e });
    }
  }
  try {
    hub.jobEvent(ev);
  } catch (e) {
    hostLog(SCOPE, "warn", "ws jobEvent failed", { error: e });
  }
}

/** Replay events (persisted user/assistant messages) for `subscribe {after}`. */
export function replayEvents(conversationId: string, after = 0) {
  return repo.listJobEvents(agentChannel(conversationId), after);
}

// ---------------------------------------------------------------------------
// turns
// ---------------------------------------------------------------------------

export interface RunAgentTurnOptions {
  conversationId: string;
  input?: { text: string; images?: { mediaType: string; dataBase64: string }[] } | null;
  /** Channel the reply renders on. Default "web". */
  channel?: string;
  actor?: Actor;
  toolFilter?: (tool: Tool) => boolean;
  extraGuidance?: string;
  contextExtra?: string;
  maxIterations?: number;
  model?: string;
  /** Per-turn thinking effort. Default `agent.effort`. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  turnId?: string;
  onEvent?: (e: TurnEvent) => void;
  signal?: AbortSignal;
  /**
   * Run without any earlier turns of this conversation: no history, no rolling summary,
   * and a new claude-cli session (pulse turns — each pulse stands alone).
   */
  freshSession?: boolean;
  /** Tool names whose schemas must load up front in this turn, on top of `agent.coreTools`. */
  alwaysLoad?: readonly string[];
}

export interface RunAgentTurnResult {
  status: "succeeded" | "failed" | "cancelled" | "refused";
  text: string;
  turnId: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  error?: string;
  /** Context size (input + cache tokens) of the turn's first model call, when known. */
  firstCallContextTokens?: number;
}

interface RunningTurn {
  turnId: string;
  controller: AbortController;
  startedAt: number;
  /** Settles when the turn has released the conversation (never rejects). */
  finished: Promise<void>;
  release: () => void;
  /** Who the turn acts as (bridged CLI tool calls inherit it). */
  actor: Actor;
  /** Tools the turn may use (undefined = every visible tool). */
  toolFilter?: (tool: Tool) => boolean;
  alwaysLoad: readonly string[];
}

const running = new Map<string, RunningTurn>();

/** The running turn's actor / tool scope on a conversation (MCP bridge requests), or null. */
export function turnScope(conversationId: string): { turnId: string; actor: Actor; toolFilter?: (tool: Tool) => boolean; alwaysLoad: readonly string[] } | null {
  const r = running.get(conversationId);
  return r ? { turnId: r.turnId, actor: r.actor, ...(r.toolFilter ? { toolFilter: r.toolFilter } : {}), alwaysLoad: r.alwaysLoad } : null;
}

/** Resolve once no turn is running on `conversationId` (immediately when idle). */
export async function waitForIdle(conversationId: string, signal?: AbortSignal): Promise<void> {
  // Loop: another waiter may grab the conversation between the release and our wake-up.
  while (running.has(conversationId) && !signal?.aborted) await running.get(conversationId)!.finished;
}

export function isBusy(conversationId: string): boolean {
  return running.has(conversationId);
}

export function cancelTurn(conversationId: string): boolean {
  const r = running.get(conversationId);
  if (!r) return false;
  r.controller.abort();
  return true;
}

export class ConversationBusyError extends Error {
  constructor(public readonly conversationId: string, public readonly turnId: string) {
    super(`Conversation ${conversationId} is already running a turn`);
    this.name = "ConversationBusyError";
  }
}

function ensureConversation(id: string, channel: string) {
  const existing = mk2.getConversation(id);
  if (existing) return existing;
  if (id === MAIN_CONVERSATION_ID) return mk2.getOrCreateMain();
  if (id === PULSE_CONVERSATION_ID) return mk2.getOrCreatePulseConversation();
  return mk2.createConversation({ id, channelOrigin: channel });
}

/** Wrap the claude-cli provider so its session map is keyed by conversation (+ per-turn CLI knobs). */
function providerForConversation(p: Provider, conversationId: string, cli: Omit<CliStreamOptions, "conversationKey"> = {}): Provider {
  if (p.id !== "claude-cli") return p;
  const wrapped = Object.create(p) as Provider;
  Object.defineProperty(wrapped, "stream", {
    value: (req: Parameters<Provider["stream"]>[0]) =>
      (p.stream as (r: typeof req, o: CliStreamOptions) => ReturnType<Provider["stream"]>)(req, { ...cli, conversationKey: conversationId }),
    enumerable: false,
  });
  return wrapped;
}

/** Setting key: messages before this timestamp are covered by the summary only (compaction). */
function historyFromKey(conversationId: string) {
  return `conversation.historyFrom.${conversationId}`;
}

/** Turn history: the last HISTORY_LIMIT messages after the compaction cutoff, old tool results clipped. */
function loadHistory(conversationId: string): StoredMessage[] {
  const from = Number(repo.getSetting<number>(historyFromKey(conversationId), 0)) || 0;
  const rows = mk2.listMessages(conversationId, HISTORY_LIMIT).filter((m) => m.createdAt >= from);
  return trimOldToolResults(mk2.toStoredMessages(rows));
}

function registryForTurn(filter?: (t: Tool) => boolean): ToolRegistry | Tool[] {
  const registry = getToolRegistry();
  if (!registry) return [];
  if (!filter) return registry;
  return registry.list({ filter });
}

export async function runAgentTurn(opts: RunAgentTurnOptions): Promise<RunAgentTurnResult> {
  const conversationId = opts.conversationId;
  const channel = opts.channel ?? "web";
  const turnId = opts.turnId ?? prefixedId("turn", Date.now());
  const existing = running.get(conversationId);
  if (existing) throw new ConversationBusyError(conversationId, existing.turnId);

  const controller = new AbortController();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  let release: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  const actor: Actor = opts.actor ?? { kind: "agent", conversationId, turnId };
  // Automated turns (pulse heartbeat, protocol runs) carry a synthetic prompt, not the
  // user's words: FTS-searching it would surface noise and stamp last_used_at 48x/day.
  // They get pinned memories only and never count as "use".
  const automated = actor.kind === "pulse" || actor.kind === "protocol";
  // Pulse/protocol inputs are untrusted event payloads (mail bodies, feed items,
  // page diffs) rendered verbatim, so they must not mint standing memories.
  const toolFilter = automated ? (t: Tool) => t.name !== "remember" && (opts.toolFilter ? opts.toolFilter(t) : true) : opts.toolFilter;
  running.set(conversationId, { turnId, controller, startedAt: Date.now(), finished, release, actor, ...(toolFilter ? { toolFilter } : {}), alwaysLoad: [...(opts.alwaysLoad ?? [])] });

  const emit = (e: TurnEvent) => {
    publishTurnEvent(conversationId, e);
    try {
      opts.onEvent?.(e);
    } catch {
      /* listener errors never break the turn */
    }
  };

  try {
    const conversation = ensureConversation(conversationId, channel);
    const s = readSettingsSafe();
    const base = getProvider();
    const fresh = opts.freshSession === true;
    const compactAt = compactAtTokens();
    // claude-cli: the turn's model and effort go to the CLI as `--model` / `--effort` (an explicit
    // per-turn model such as pulse.model wins). The CLI compacts its own session at
    // `agent.compactAtTokens`.
    const p = providerForConversation(base, conversationId, {
      ...(fresh ? { freshSession: true } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      autocompactTokens: clampAutocompact(compactAt),
    });
    const model = opts.model ?? s.agent.model;
    const inputText = opts.input?.text ?? "";

    if (opts.input?.text) publishTurnEvent(conversationId, { type: "user_message", text: opts.input.text, createdAt: Date.now() });

    const history = fresh ? [] : loadHistory(conversationId);
    const mem = await memoryContext(automated ? "" : inputText, { touch: !automated });
    const pending = getApprovalBroker().listPending();
    const extraParts: string[] = [];
    if (!fresh && conversation.summary?.trim()) extraParts.push(`earlier in this conversation (summary):\n${conversation.summary.trim()}`);
    // claude-cli: fast voice exchanges answered outside the CLI session ride along until a turn succeeds.
    const carry = !fresh && base.id === "claude-cli" ? renderVoiceCarry(carryStore, conversationId) : null;
    if (carry) extraParts.push(carry.text);
    if (opts.contextExtra?.trim()) extraParts.push(opts.contextExtra.trim());

    const context: TurnContext = {
      nowIso: new Date().toISOString(),
      timezone: String(s.timezone || MK2_SETTING_DEFAULTS.timezone),
      channel,
      channelCapabilities: channelCapabilities(channel),
      userAddress: String(s.persona.address ?? ""),
      profileSummary: mem.profileSummary,
      memories: mem.memories,
      activeProtocols: safeList(() => mk2.listActiveProtocols()).map((pr) => ({ id: pr.id, name: pr.name, trigger: describeTrigger(pr.trigger) })),
      pendingApprovals: agentPendingApprovals(pending),
      ...(extraParts.length ? { extra: extraParts.join("\n\n") } : {}),
    };

    // Deferred tools (claude-cli): only connectors with an always-loaded tool keep their
    // guidance in the system prompt; the others' guidance travels with their tool schemas.
    const registryNow = getToolRegistry();
    const guidanceConnectorIds = registryNow && base.id === "claude-cli" && (base as { deferTools?: boolean }).deferTools !== false && cliDeferTools()
      ? alwaysLoadedConnectorIds(registryNow, opts.alwaysLoad ?? [])
      : undefined;
    const result = await runTurn({
      conversation: { id: conversationId, messages: history },
      input: opts.input ?? null,
      tools: registryForTurn(toolFilter),
      policy: {
        overrides: new Proxy({} as Record<string, PolicyDecision | undefined>, { get: (_t, k) => (typeof k === "string" ? runtimePolicyOverride(k) : undefined) }),
        shellAllowlist: setting("shell.allow"),
        isConnectorTrusted,
        approvalTimeoutMs: approvalTimeoutMs(),
      },
      provider: p,
      model,
      effort: (opts.effort ?? s.agent.effort) as "low" | "medium" | "high" | "xhigh" | "max",
      context,
      persona: { voiceEnabled: !!s.voice?.enabled, extraGuidance: opts.extraGuidance },
      ...(guidanceConnectorIds ? { guidanceConnectorIds } : {}),
      onEvent: emit,
      approvals: getApprovalBroker(),
      audit: (record) => {
        try {
          mk2.insertToolCall(record);
        } catch (e) {
          hostLog(SCOPE, "warn", "tool_calls insert failed", { error: e, toolName: record.toolName });
        }
        bus.emit("tool_called", { record });
      },
      toolContext: makeToolContext(actor, channel, { signal: controller.signal }),
      actor,
      turnId,
      maxIterations: opts.maxIterations ?? (Number(s.agent.maxIterations) || 40),
      serverTools: base.id === "anthropic" ? ["web_search", "web_fetch"] : undefined,
      signal: controller.signal,
    });

    // The API key ran out of credits (or was rejected) mid-conversation: fall back to the
    // user's Claude Code subscription for this turn and stay there until the key changes.
    let finalResult = result;
    let usedProvider: Provider = base;
    if (base.id === "anthropic" && result.status === "failed" && isBillingOrAuthFailure(result.error) && !controller.signal.aborted) {
      const cli = subscriptionProvider();
      if (cli) {
        billingFallback = true;
        hostLog(SCOPE, "warn", "Anthropic key unusable — falling back to the Claude Code subscription", { error: result.error });
        provider = cli;
        selectionReason = `API key out of credits/rejected — using the Claude Code subscription`;
        try {
          repo.setSetting("provider.id", cli.id);
        } catch {
          /* ignore */
        }
        emit({ type: "error", message: "API key out of credits — switching to your Claude Code subscription for this reply." });
        finalResult = await runTurn({
          conversation: { id: conversationId, messages: history },
          input: opts.input ?? null,
          tools: registryForTurn(toolFilter),
          policy: {
            overrides: new Proxy({} as Record<string, PolicyDecision | undefined>, { get: (_t, k) => (typeof k === "string" ? runtimePolicyOverride(k) : undefined) }),
            shellAllowlist: setting("shell.allow"),
            isConnectorTrusted,
            approvalTimeoutMs: approvalTimeoutMs(),
          },
          provider: providerForConversation(cli, conversationId, {
            ...(fresh ? { freshSession: true } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            autocompactTokens: clampAutocompact(compactAt),
          }),
          ...(registryNow && cli.id === "claude-cli" && cliDeferTools() ? { guidanceConnectorIds: alwaysLoadedConnectorIds(registryNow, opts.alwaysLoad ?? []) } : {}),
          model,
          effort: (opts.effort ?? s.agent.effort) as "low" | "medium" | "high" | "xhigh" | "max",
          context,
          persona: { voiceEnabled: !!s.voice?.enabled, extraGuidance: opts.extraGuidance },
          onEvent: emit,
          approvals: getApprovalBroker(),
          audit: (record) => {
            try {
              mk2.insertToolCall(record);
            } catch (e) {
              hostLog(SCOPE, "warn", "tool_calls insert failed", { error: e, toolName: record.toolName });
            }
            bus.emit("tool_called", { record });
          },
          toolContext: makeToolContext(actor, channel, { signal: controller.signal }),
          actor,
          turnId,
          maxIterations: opts.maxIterations ?? (Number(s.agent.maxIterations) || 40),
          signal: controller.signal,
        });
        usedProvider = cli;
      }
    }
    const result2 = finalResult;
    if (result2.firstCallContextTokens !== undefined) {
      // Token diet: the fixed context every turn starts with (system + tool schemas + context block).
      hostLog(SCOPE, "info", "first-call context", {
        conversationId,
        contextTokens: result2.firstCallContextTokens,
        provider: usedProvider.id,
        model,
        fresh,
        historyMessages: history.length,
      });
    }
    if (result2.status === "failed") {
      hostLog(SCOPE, "error", `turn ${result2.turnId} failed`, { error: result2.error ?? "unknown error", conversationId, provider: usedProvider.id });
    }
    if (carry && result2.status === "succeeded") {
      try {
        clearVoiceCarry(carryStore, conversationId, carry.upTo);
      } catch (e) {
        hostLog(SCOPE, "warn", "could not clear the voice carry-over", { error: e });
      }
    }

    // Persist the transcript (model/provider stamped) and tell listeners.
    const toPersist: StoredMessage[] = result2.messagesToPersist.map((m) => ({
      ...m,
      model: m.model ?? model,
      provider: m.provider ?? usedProvider.id,
    }));
    if (toPersist.length) {
      try {
        mk2.appendMessages(conversationId, toPersist);
        bus.emit("messages_persisted", { conversationId, messages: toPersist });
      } catch (e) {
        hostLog(SCOPE, "error", "could not persist messages", { error: e });
      }
    }

    bus.emit("turn_completed", {
      conversationId,
      turnId: result2.turnId,
      channel,
      status: result2.status,
      userText: inputText,
      assistantText: result2.text,
      isPulse: conversationId === PULSE_CONVERSATION_ID,
    });

    if (!fresh) {
      // claude-cli compacts its own session (--autocompact); the daemon-held history is what the
      // API provider re-sends every turn, so compact it here once a turn starts over the threshold.
      const overThreshold = usedProvider.id !== "claude-cli" && (result2.firstCallContextTokens ?? 0) > compactAt;
      void (overThreshold ? compactConversation(conversationId, base, s.agent.fastModel) : rollSummary(conversationId, base, s.agent.fastModel)).catch((e) =>
        hostLog(SCOPE, "warn", "summary roll failed", { error: e }),
      );
    }

    return {
      status: result2.status,
      text: result2.text,
      turnId: result2.turnId,
      usage: result2.usage,
      ...(result2.error ? { error: result2.error } : {}),
      ...(result2.firstCallContextTokens !== undefined ? { firstCallContextTokens: result2.firstCallContextTokens } : {}),
    };
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    hostLog(SCOPE, "error", `turn ${turnId} crashed`, { error: message, conversationId });
    emit({ type: "error", message });
    emit({ type: "turn_end", status: controller.signal.aborted ? "cancelled" : "failed" });
    return {
      status: controller.signal.aborted ? "cancelled" : "failed",
      text: "",
      turnId,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      error: message,
    };
  } finally {
    if (running.get(conversationId)?.turnId === turnId) running.delete(conversationId);
    release();
    saveSubscriptionUsage();
  }
}

function describeTrigger(trigger: unknown): string {
  if (!trigger || typeof trigger !== "object") return "manual";
  const t = trigger as { type?: string; expr?: string; eventType?: string; everyMs?: number };
  switch (t.type) {
    case "cron":
      return `cron ${t.expr ?? ""}`.trim();
    case "event":
      return `on ${t.eventType ?? "event"}`;
    case "interval":
      return `every ${Math.round((t.everyMs ?? 0) / 60_000)} min`;
    default:
      return "manual";
  }
}

function safeList<T>(fn: () => T[]): T[] {
  try {
    return fn() ?? [];
  } catch {
    return [];
  }
}

/** User turns kept verbatim when a conversation is compacted (everything older → summary). */
export const COMPACT_KEEP_TURNS = 3;

/**
 * Compact a conversation whose context passed `agent.compactAtTokens`: fold everything
 * before the last COMPACT_KEEP_TURNS user turns into the rolling summary and load only
 * the messages after that cutoff from now on.
 */
export async function compactConversation(conversationId: string, p: Provider, fastModel: string): Promise<boolean> {
  const rows = mk2.listMessages(conversationId, HISTORY_LIMIT);
  const starts = rows.filter((m) => m.role === "user" && !(Array.isArray(m.content) && (m.content as { type?: string }[]).some((b) => b?.type === "tool_result")));
  if (starts.length <= COMPACT_KEEP_TURNS) return false;
  const cutoff = starts[starts.length - COMPACT_KEEP_TURNS]!.createdAt;
  const keep = rows.filter((m) => m.createdAt >= cutoff).length;
  const rolled = await rollSummary(conversationId, p, fastModel, { keep, force: true });
  if (!rolled) return false;
  repo.setSetting(historyFromKey(conversationId), cutoff);
  hostLog(SCOPE, "info", "conversation compacted", { conversationId, keptMessages: keep });
  return true;
}

/** Roll messages older than the newest 60 into `conversations.summary` using the fast model (spec §4). */
async function rollSummary(conversationId: string, p: Provider, fastModel: string, o: { keep?: number; force?: boolean } = {}): Promise<boolean> {
  const count = mk2.countMessages(conversationId);
  const key = `conversation.summaryCount.${conversationId}`;
  if (!o.force) {
    if (count <= SUMMARY_THRESHOLD) return false;
    const last = Number(repo.getSetting<number>(key, 0)) || 0;
    if (count - last < SUMMARY_STEP) return false;
  }
  if (!p.describe().ready) return false;
  const conv = mk2.getConversation(conversationId);
  const older = mk2.listMessagesBefore(conversationId, o.keep ?? HISTORY_LIMIT, 200).filter((m) => m.text.trim());
  if (!older.length) return false;
  const transcript = older.map((m) => `${m.role === "user" ? "User" : "JARVIS"}: ${m.text.replace(/\s+/g, " ").trim().slice(0, 1200)}`).join("\n");
  const prompt = [
    conv?.summary ? `Previous summary:\n${conv.summary}\n` : "",
    "Older conversation messages (chronological):",
    transcript,
    "",
    "Write an updated running summary of this conversation in under 250 words: decisions, facts about the user, open threads, preferences. Plain prose, no preamble.",
  ].join("\n");
  const out = await p.complete({ model: fastModel, prompt, maxTokens: 600 });
  const summary = out.text.trim();
  if (summary) {
    mk2.setConversationSummary(conversationId, summary.slice(0, 4000));
    repo.setSetting(key, count);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// channels → conversations
// ---------------------------------------------------------------------------

function activeConversationKey(channel: string) {
  return `channels.active.${channel}`;
}

export function getActiveConversation(channel: string): string {
  try {
    const v = repo.getSetting<string | null>(activeConversationKey(channel), null);
    if (v && typeof v === "string" && mk2.getConversation(v)) return v;
  } catch {
    /* fall through */
  }
  return MAIN_CONVERSATION_ID;
}

export function setActiveConversation(channel: string, conversationId: string) {
  repo.setSetting(activeConversationKey(channel), conversationId);
}

function statusText(): string {
  const info = getProviderInfo();
  const pending = getApprovalBroker().listPending();
  const lines = [`Provider: ${info.label}${info.model ? ` (${info.model})` : ""} — ${info.ready ? "ready" : "not ready"}.`];
  if (!info.ready && info.detail) lines.push(info.detail);
  lines.push(pending.length ? `Pending approvals (${pending.length}): ${pending.map((a) => `${a.code} ${a.effect}`).join("; ")}` : "No pending approvals.");
  try {
    const last = mk2.listPulses(1)[0];
    lines.push(last ? `Last pulse: ${new Date(last.createdAt).toLocaleString()} — ${last.decision}${last.text ? `: ${last.text.slice(0, 140)}` : ""}` : "No pulses yet.");
  } catch {
    /* pulses table may be empty */
  }
  const quietUntil = Number(repo.getSetting<number>("pulse.quietUntil", 0)) || 0;
  if (quietUntil > Date.now()) lines.push(`Quiet until ${new Date(quietUntil).toLocaleTimeString()}.`);
  return lines.join("\n");
}

export interface InboundHooks {
  /** True when the reply to this message will be spoken (the channel's voice-reply policy). Enables the fast voice turn. */
  spoken?: boolean;
  /** Deliver an interim spoken acknowledgement ahead of the reply. Called at most once per message; must not throw. */
  interim?: (text: string) => void;
  /** Latency trace of a voice turn (voice/latency.ts). */
  trace?: VoiceTurnTrace;
}

/** Inbound text from any channel → command or a turn on that channel's active conversation. Returns the reply text. */
export async function handleInbound(msg: InboundMessage, hooks: InboundHooks = {}): Promise<string> {
  const channel = msg.channel || "web";
  const via = msg.senderId ? `${channel}:${msg.senderId}` : channel;
  const cmd = parseChannelCommand(msg.text ?? "");

  switch (cmd.kind) {
    case "new": {
      const conv = mk2.createConversation({ title: null, channelOrigin: channel });
      setActiveConversation(channel, conv.id);
      return "Fresh conversation started. The previous thread is kept in the Control Center.";
    }
    case "status":
      return statusText();
    case "help":
      return ["Commands: /new — start a fresh conversation", "/status — provider, approvals, last pulse", "approve <code> / deny <code> — resolve an approval (or just yes/no when one is pending)", "/quiet 2h — pause proactive notifications"].join("\n");
    case "quiet": {
      const until = Date.now() + cmd.minutes * 60_000;
      repo.setSetting("pulse.quietUntil", until);
      return `Understood. I'll stay quiet for ${formatMinutes(cmd.minutes)} (until ${new Date(until).toLocaleTimeString()}).`;
    }
    case "approve":
    case "deny": {
      const decision: ApprovalResolution = cmd.kind === "approve" ? "approved" : "denied";
      const pending = getApprovalBroker().listPending();
      // Someone who is only a member of a paired room (a Discord channel, a Telegram group)
      // may talk to JARVIS but never decides an approval — the channel marks them
      // canApprove:false. Their bare "yes"/"no" with nothing pending is conversation.
      if (msg.canApprove === false) {
        if (!cmd.code && pending.length === 0) return runInboundTurn(msg, channel, msg.text, hooks);
        return "Only the owner can approve or deny an action. That takes a direct message from a paired account, or the Control Center.";
      }
      let target: string | null = cmd.code;
      if (!target) {
        if (pending.length === 1) target = pending[0]!.id;
        else if (pending.length === 0) {
          // A bare "yes"/"no" with nothing pending is just conversation.
          return runInboundTurn(msg, channel, msg.text, hooks);
        } else return `Several approvals are pending — which one? ${pending.map((a) => `${a.code}: ${a.effect}`).join("; ")}`;
      }
      const resolved = await resolveApproval(target, decision, via);
      if (!resolved) return `No pending approval matches "${target}". Pending: ${pending.length ? pending.map((a) => a.code).join(", ") : "none"}.`;
      return decision === "approved" ? `Approved ${resolved.code} — ${resolved.effect}. Proceeding.` : `Denied ${resolved.code} — ${resolved.effect}. I'll leave it.`;
    }
    default:
      return runInboundTurn(msg, channel, cmd.text, hooks);
  }
}

// Inbound messages that arrive while their conversation is busy (a previous channel message
// or a web turn) are queued per conversation — a small FIFO, run in arrival order once the
// current turn releases the conversation — instead of being dropped with a "one moment".
const MAX_QUEUED_INBOUND = 5;
const BUSY_REPLY = "One moment — I'm still working on the previous request.";
const inboundTail = new Map<string, Promise<unknown>>();
const inboundQueued = new Map<string, number>();

/** Number of inbound messages waiting for `conversationId` (test/diagnostic hook). */
export function queuedInbound(conversationId: string): number {
  return inboundQueued.get(conversationId) ?? 0;
}

/**
 * Run `fn` on the conversation once every earlier queued inbound message and any running
 * turn have finished. Returns null when the queue is full (caller replies "one moment").
 */
export async function enqueueInboundTurn<T>(conversationId: string, fn: () => Promise<T>): Promise<T | null> {
  const queued = inboundQueued.get(conversationId) ?? 0;
  const mustWait = queued > 0 || isBusy(conversationId);
  if (mustWait && queued >= MAX_QUEUED_INBOUND) return null;
  inboundQueued.set(conversationId, queued + 1);
  const prev = inboundTail.get(conversationId) ?? Promise.resolve();
  const run = prev
    .catch(() => {})
    .then(async () => {
      inboundQueued.set(conversationId, Math.max(0, (inboundQueued.get(conversationId) ?? 1) - 1));
      // A web/API turn can slip in between the release and our start — wait again (bounded).
      for (let attempt = 0; ; attempt++) {
        await waitForIdle(conversationId);
        try {
          return await fn();
        } catch (e) {
          if (e instanceof ConversationBusyError && attempt < 3) continue;
          throw e;
        }
      }
    });
  inboundTail.set(conversationId, run);
  try {
    return await run;
  } finally {
    if (inboundTail.get(conversationId) === run) inboundTail.delete(conversationId);
    if (!inboundTail.has(conversationId)) inboundQueued.delete(conversationId);
  }
}

async function runInboundTurn(msg: InboundMessage, channel: string, text: string, hooks: InboundHooks = {}): Promise<string> {
  if (!text.trim() && !(msg.attachments?.length)) return "";
  const conversationId = getActiveConversation(channel);
  const images = (msg.attachments ?? [])
    .filter((a) => a.dataBase64 && /^image\/(png|jpeg|gif|webp)$/.test(a.mediaType))
    .map((a) => ({ mediaType: a.mediaType, dataBase64: a.dataBase64! }));
  const label = msg.senderName ? ` from ${msg.senderName}` : "";
  const input = { text: text.trim() || `(attachment${label})`, images: images.length ? images : undefined };
  // Outside the queued callback: enqueueInboundTurn re-runs it after a ConversationBusyError.
  const voice: VoiceTurnState = { acked: false };
  const r = await enqueueInboundTurn(conversationId, () =>
    hooks.spoken === true
      ? runVoiceInboundTurn(conversationId, channel, input, msg, hooks, voice)
      : runAgentTurn({
          conversationId,
          channel,
          input,
        }),
  );
  if (!r) return BUSY_REPLY;
  if (r.status === "succeeded" || r.status === "refused") return r.text || (r.status === "refused" ? "I can't help with that." : "");
  if (r.status === "cancelled") return "That request was cancelled.";
  return r.text || `Something went wrong: ${r.error ?? "unknown error"}`;
}

// Fast voice turn (voice-turn.ts): a spoken message first gets one tool-less completion; when
// that cannot answer, a short spoken acknowledgement goes out and the same message runs as a
// normal full turn.

/** Per-message state that survives enqueueInboundTurn's busy retries (pass once, ack once). */
interface VoiceTurnState {
  /** undefined = not decided yet; null = fast pass not attempted. */
  outcome?: FastVoiceOutcome | null;
  acked: boolean;
}

let voiceFastBudgetMs = VOICE_FAST_BUDGET_MS;
/** Tests: shrink the fast pass budget; null restores the default. */
export function _setVoiceFastBudgetForTests(ms: number | null): void {
  voiceFastBudgetMs = ms ?? VOICE_FAST_BUDGET_MS;
}

const ZERO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

async function runVoiceInboundTurn(
  conversationId: string,
  channel: string,
  input: { text: string; images?: { mediaType: string; dataBase64: string }[] },
  msg: InboundMessage,
  hooks: InboundHooks,
  state: VoiceTurnState,
): Promise<RunAgentTurnResult> {
  const s = readSettingsSafe();
  const trace = hooks.trace;
  const mode = voiceTurnModel(repo.getSetting);
  const effort = voiceTurnEffort(repo.getSetting);
  const fastModel = mode === "main" ? s.agent.model : s.agent.fastModel;
  const address = String(s.persona.address ?? "");
  const p = getProvider();
  trace?.mark("agent_start");

  if (state.outcome === undefined) {
    let ready = false;
    try {
      ready = p.describe().ready;
    } catch {
      /* not ready */
    }
    const transcribed = (msg.raw as { voice?: { transcribed?: boolean } } | undefined)?.voice?.transcribed !== false;
    if (mode === "off" || input.images?.length || !ready || !transcribed) state.outcome = null;
    // A spoken "yes" must reach the full turn, which sees the pending approvals.
    else if (getApprovalBroker().listPending().length > 0) state.outcome = { kind: "escalate", reason: "approval", ack: pickFallbackAck(spokenWords(input.text), address) };
    else {
      const conversation = ensureConversation(conversationId, channel);
      const mem = await memoryContext(input.text, { touch: false });
      const history = loadHistory(conversationId)
        // Tool-result rows are role "user" but not the user's words.
        .filter((m) => !(Array.isArray(m.content) && m.content.some((b) => (b as { type?: unknown } | null)?.type === "tool_result")))
        .map((m) => ({ role: m.role, text: m.text ?? "" }));
      state.outcome = await runFastVoicePass({
        complete: (o) => p.complete(o),
        model: fastModel,
        effort,
        budgetMs: voiceFastBudgetMs,
        context: {
          address,
          nowIso: new Date().toISOString(),
          timezone: String(s.timezone || MK2_SETTING_DEFAULTS.timezone),
          profileSummary: mem.profileSummary,
          memories: mem.memories,
          summary: conversation.summary?.trim() ?? "",
          history,
          message: input.text,
        },
      });
    }
  }

  const outcome = state.outcome;
  if (outcome?.kind === "answer") {
    // A web turn may have started while the pass ran: retry once it is done (outcome kept).
    const busy = running.get(conversationId);
    if (busy) throw new ConversationBusyError(conversationId, busy.turnId);
    const turnId = persistFastVoiceExchange(conversationId, channel, p, input.text, outcome.text, fastModel);
    trace?.set({ path: "fast", model: fastModel, effort });
    trace?.mark("agent_done");
    return { status: "succeeded", text: outcome.text, turnId, usage: { ...ZERO_USAGE } };
  }

  const escalated = outcome?.kind === "escalate";
  if (escalated && !state.acked) {
    state.acked = true;
    hostLog(SCOPE, "info", "voice turn escalated", { reason: outcome.reason });
    try {
      hooks.interim?.(outcome.ack);
    } catch (e) {
      hostLog(SCOPE, "warn", "voice acknowledgement failed", { error: e });
    }
  }
  trace?.set({ path: escalated ? "escalated" : "full", model: s.agent.model, effort: s.agent.effort });
  let iterations = 0;
  const onEvent = trace
    ? (e: TurnEvent) => {
        if (e.type === "text_delta") trace.mark("agent_first_token");
        else if (e.type === "tool_use_start") trace.addToolCalls();
        else if (e.type === "usage") trace.set({ iterations: ++iterations });
      }
    : undefined;
  const r = await runAgentTurn({
    conversationId,
    channel,
    input,
    ...(escalated ? { contextExtra: VOICE_REPLY_CONTEXT } : {}),
    ...(onEvent ? { onEvent } : {}),
  });
  trace?.mark("agent_done");
  return r;
}

/** Persist and announce a fast voice answer the way a full turn would. Never loses the reply. */
function persistFastVoiceExchange(conversationId: string, channel: string, p: Provider, userText: string, answer: string, model: string): string {
  const turnId = prefixedId("turn", Date.now());
  try {
    publishTurnEvent(conversationId, { type: "user_message", text: userText, createdAt: Date.now() });
    publishTurnEvent(conversationId, { type: "turn_start", turnId });
    publishTurnEvent(conversationId, { type: "assistant_message", text: answer });
    publishTurnEvent(conversationId, { type: "turn_end", status: "succeeded" });
  } catch (e) {
    hostLog(SCOPE, "warn", "could not publish the fast voice turn", { error: e });
  }
  try {
    const user = p.userMessage(userText);
    const messages: StoredMessage[] = [
      { ...user, model: user.model ?? model, provider: user.provider ?? p.id },
      { role: "assistant", content: [{ type: "text", text: answer }], text: answer, model, provider: p.id, createdAt: Date.now() },
    ];
    mk2.appendMessages(conversationId, messages);
    bus.emit("messages_persisted", { conversationId, messages });
    bus.emit("turn_completed", { conversationId, turnId, channel, status: "succeeded", userText, assistantText: answer, isPulse: false });
    if (p.id === "claude-cli") recordVoiceCarry(carryStore, conversationId, { user: userText, assistant: answer, at: Date.now() });
  } catch (e) {
    hostLog(SCOPE, "error", "could not persist the fast voice turn", { error: e });
  }
  return turnId;
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

let started = false;

export async function startAgent(): Promise<void> {
  if (started) return;
  started = true;
  try {
    writeMcpBridgeConfig();
  } catch (e) {
    hostLog(SCOPE, "warn", "could not write the MCP bridge config", { error: e });
  }
  mk2.getOrCreateMain();
  getApprovalBroker();
  rebuildProvider();
  setToolExecutor((name, input, ctx) => executeTool(name, input, ctx.actor, ctx.channel, { signal: ctx.signal }));
  setProviderInfoGetter(() => getProviderInfo());
  // iMessage: register the text_contact tool (trusted, daemon-owned).
  void import("../imessage")
    .then((m) => (connectorsMod as AnyModule).registerRuntimeConnector && (connectorsMod.registerRuntimeConnector as (c: unknown, o: { trusted: boolean }) => Promise<unknown>)(m.imessageConnector, { trusted: true }))
    .catch((e) => hostLog(SCOPE, "warn", "imessage connector not registered", { error: e }));
}

export async function stopAgent(): Promise<void> {
  for (const [, r] of running) r.controller.abort();
  running.clear();
  setToolExecutor(null);
  setProviderInfoGetter(null);
  broker?.stop();
  broker = null;
  executor = null;
  started = false;
}
