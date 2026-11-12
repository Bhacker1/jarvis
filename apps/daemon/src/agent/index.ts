// Agent service (MK2-SPEC §3–§5 host side; MK2-API `/api/agent`, `/api/tools`,
// `/api/approvals`). Owns: the selected Provider, the persisted approval broker,
// THE tool executor (policy + approvals + audit), conversation turns with WS
// streaming, channel inbound handling and the MCP bridge config for the
// claude-cli provider.
import fs from "node:fs";
import path from "node:path";
import {
  runTurn,
  selectProviderWithReason,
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
import { MAIN_CONVERSATION_ID, PULSE_CONVERSATION_ID, agentChannel } from "@jarvis/shared";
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

export { PersistedApprovalBroker } from "./approvals";
export { parseChannelCommand, splitForChannel, formatMinutes } from "./commands";
export { describePolicy } from "./executor";
export type { ExecuteToolResult } from "./executor";
export { SeqCounter, replayFromMessages, toReplayEvent } from "./stream";

const SCOPE = "agent";
/** Mark I's brain already owns ~/.jarvis2/jarvis-mcp.json; Mark II uses its own file. */
export const MCP_CONFIG_PATH = path.join(DATA_DIR, "jarvis-mk2-mcp.json");
export const CLI_CWD = path.join(DATA_DIR, "brain");
const BRIDGE_PATH = path.resolve(import.meta.dir, "../mcp-bridge.ts");
const HISTORY_LIMIT = 60;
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
    const sel = selectProviderWithReason({ preferred: "claude-cli", claudeBin: CLAUDE_BIN, mcpConfigPath: fs.existsSync(MCP_CONFIG_PATH) ? MCP_CONFIG_PATH : undefined, cliCwd: CLI_CWD });
    return sel.provider.id === "claude-cli" ? sel.provider : null;
  } catch {
    return null;
  }
}

function providerOptionsFingerprint(apiKey: string | null): string {
  const s = readSettingsSafe();
  const keySig = apiKey ? `${apiKey.length}:${apiKey.slice(-4)}` : process.env.ANTHROPIC_API_KEY ? "env" : "";
  return JSON.stringify([s.provider.preferred, s.agent.model, s.agent.fastModel, s.agent.effort, keySig]);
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
      },
      persona: { address: MK2_SETTING_DEFAULTS["persona.address"] },
      voice: { enabled: MK2_SETTING_DEFAULTS["voice.enabled"] },
      timezone: MK2_SETTING_DEFAULTS.timezone,
    };
  }
}

/** Re-run provider selection from settings + secrets; publishes `provider.id` for web_search. */
export function rebuildProvider(): Provider {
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

/** The active provider; transparently rebuilt when provider settings or the key changed. */
export function getProvider(): Provider {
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
  turnId?: string;
  onEvent?: (e: TurnEvent) => void;
  signal?: AbortSignal;
}

export interface RunAgentTurnResult {
  status: "succeeded" | "failed" | "cancelled" | "refused";
  text: string;
  turnId: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
  error?: string;
}

interface RunningTurn {
  turnId: string;
  controller: AbortController;
  startedAt: number;
  /** Settles when the turn has released the conversation (never rejects). */
  finished: Promise<void>;
  release: () => void;
}

const running = new Map<string, RunningTurn>();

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

/** Wrap the claude-cli provider so its session map is keyed by conversation. */
function providerForConversation(p: Provider, conversationId: string): Provider {
  if (p.id !== "claude-cli") return p;
  const wrapped = Object.create(p) as Provider;
  Object.defineProperty(wrapped, "stream", {
    value: (req: Parameters<Provider["stream"]>[0]) =>
      (p.stream as (r: typeof req, o: { conversationKey?: string }) => ReturnType<Provider["stream"]>)(req, { conversationKey: conversationId }),
    enumerable: false,
  });
  return wrapped;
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
  running.set(conversationId, { turnId, controller, startedAt: Date.now(), finished, release });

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
    const p = providerForConversation(base, conversationId);
    const model = opts.model ?? s.agent.model;
    const inputText = opts.input?.text ?? "";

    if (opts.input?.text) publishTurnEvent(conversationId, { type: "user_message", text: opts.input.text, createdAt: Date.now() });

    const actor: Actor = opts.actor ?? { kind: "agent", conversationId, turnId };
    // Automated turns (pulse heartbeat, protocol runs) carry a synthetic prompt, not the
    // user's words: FTS-searching it would surface noise and stamp last_used_at 48x/day.
    // They get pinned memories only and never count as "use".
    const automated = actor.kind === "pulse" || actor.kind === "protocol";
    const history = mk2.toStoredMessages(mk2.listMessages(conversationId, HISTORY_LIMIT));
    const mem = await memoryContext(automated ? "" : inputText, { touch: !automated });
    const pending = getApprovalBroker().listPending();
    const extraParts: string[] = [];
    if (conversation.summary?.trim()) extraParts.push(`earlier in this conversation (summary):\n${conversation.summary.trim()}`);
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

    // Pulse/protocol inputs are untrusted event payloads (mail bodies, feed items,
    // page diffs) rendered verbatim, so they must not mint standing memories.
    const toolFilter = automated ? (t: Tool) => t.name !== "remember" && (opts.toolFilter ? opts.toolFilter(t) : true) : opts.toolFilter;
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
      effort: s.agent.effort as "low" | "medium" | "high" | "xhigh" | "max",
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
          provider: providerForConversation(cli, conversationId),
          model,
          effort: s.agent.effort as "low" | "medium" | "high" | "xhigh" | "max",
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
    if (result2.status === "failed") {
      hostLog(SCOPE, "error", `turn ${result2.turnId} failed`, { error: result2.error ?? "unknown error", conversationId, provider: usedProvider.id });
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

    void rollSummary(conversationId, base, s.agent.fastModel).catch((e) => hostLog(SCOPE, "warn", "summary roll failed", { error: e }));

    return { status: result2.status, text: result2.text, turnId: result2.turnId, usage: result2.usage, ...(result2.error ? { error: result2.error } : {}) };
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

/** Roll messages older than the newest 60 into `conversations.summary` using the fast model (spec §4). */
async function rollSummary(conversationId: string, p: Provider, fastModel: string): Promise<void> {
  const count = mk2.countMessages(conversationId);
  if (count <= SUMMARY_THRESHOLD) return;
  const key = `conversation.summaryCount.${conversationId}`;
  const last = Number(repo.getSetting<number>(key, 0)) || 0;
  if (count - last < SUMMARY_STEP) return;
  if (!p.describe().ready) return;
  const conv = mk2.getConversation(conversationId);
  const older = mk2.listMessagesBefore(conversationId, HISTORY_LIMIT, 200).filter((m) => m.text.trim());
  if (!older.length) return;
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
  }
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

/** Inbound text from any channel → command or a turn on that channel's active conversation. Returns the reply text. */
export async function handleInbound(msg: InboundMessage): Promise<string> {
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
      let target: string | null = cmd.code;
      if (!target) {
        if (pending.length === 1) target = pending[0]!.id;
        else if (pending.length === 0) {
          // A bare "yes"/"no" with nothing pending is just conversation.
          return runInboundTurn(msg, channel, msg.text);
        } else return `Several approvals are pending — which one? ${pending.map((a) => `${a.code}: ${a.effect}`).join("; ")}`;
      }
      const resolved = await resolveApproval(target, decision, via);
      if (!resolved) return `No pending approval matches "${target}". Pending: ${pending.length ? pending.map((a) => a.code).join(", ") : "none"}.`;
      return decision === "approved" ? `Approved ${resolved.code} — ${resolved.effect}. Proceeding.` : `Denied ${resolved.code} — ${resolved.effect}. I'll leave it.`;
    }
    default:
      return runInboundTurn(msg, channel, cmd.text);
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

async function runInboundTurn(msg: InboundMessage, channel: string, text: string): Promise<string> {
  if (!text.trim() && !(msg.attachments?.length)) return "";
  const conversationId = getActiveConversation(channel);
  const images = (msg.attachments ?? [])
    .filter((a) => a.dataBase64 && /^image\/(png|jpeg|gif|webp)$/.test(a.mediaType))
    .map((a) => ({ mediaType: a.mediaType, dataBase64: a.dataBase64! }));
  const label = msg.senderName ? ` from ${msg.senderName}` : "";
  const r = await enqueueInboundTurn(conversationId, () =>
    runAgentTurn({
      conversationId,
      channel,
      input: { text: text.trim() || `(attachment${label})`, images: images.length ? images : undefined },
    }),
  );
  if (!r) return BUSY_REPLY;
  if (r.status === "succeeded" || r.status === "refused") return r.text || (r.status === "refused" ? "I can't help with that." : "");
  if (r.status === "cancelled") return "That request was cancelled.";
  return r.text || `Something went wrong: ${r.error ?? "unknown error"}`;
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
