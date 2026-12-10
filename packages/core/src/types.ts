// @jarvis/core — the contract every connector, channel, provider and the agent
// loop agree on. This file is the single source of truth for Mark II (see
// docs/MK2-SPEC.md §2). Do NOT redefine these shapes elsewhere; import them.
import type { z } from "zod/v4";

// ---------------------------------------------------------------------------
// Risk + policy
// ---------------------------------------------------------------------------
/** What a tool can do to the world. Drives the default approval policy. */
export type ToolRisk = "read" | "write" | "send" | "destructive" | "shell";
/** What the user has decided for a tool (or what the default implies). */
export type PolicyDecision = "auto" | "ask" | "deny";

export const DEFAULT_POLICY: Record<ToolRisk, PolicyDecision> = {
  read: "auto",
  write: "auto",
  send: "ask",
  destructive: "ask",
  shell: "ask",
};

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
export type ToolResultContent =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; dataBase64: string }
  | { type: "json"; value: unknown };

export interface ToolResult {
  /** Content blocks handed back to the model. Keep text under ~20k chars; summarise beyond. */
  content: ToolResultContent[];
  /** Mark as an error so the model knows the call failed. */
  isError?: boolean;
  /** Optional short, human-facing summary for the audit log / UI chip. */
  summary?: string;
}

/** Who/what is asking the tool to run. */
export type Actor =
  | { kind: "agent"; conversationId: string; turnId: string }
  | { kind: "pulse"; pulseId: string }
  | { kind: "protocol"; protocolId: string; runId: string }
  | { kind: "user"; via: string } // direct from the UI / REST
  | { kind: "system" };

export interface ToolContext {
  actor: Actor;
  /** Channel the result will be rendered on (affects formatting hints). */
  channel?: string;
  /** Resolve a secret (e.g. "telegram.botToken") — never log the value. */
  getSecret(key: string): string | null;
  /** Read/write a setting (JSON). */
  getSetting<T = unknown>(key: string, fallback: T): T;
  setSetting(key: string, value: unknown): void;
  /** Persist a secret (encrypted by the host). Needed by OAuth/pairing flows that obtain
   *  credentials at runtime (Spotify, Hue). Optional for test hosts. */
  setSecret?(key: string, value: string): void;
  /** Runtime data dir (~/.jarvis2). */
  dataDir: string;
  /** Emit an event onto the bus (pulse sources, notifications, progress). */
  emit(event: JarvisEventInput): void;
  /** Structured logger. */
  log(level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>): void;
  /** Call another registered tool (policy is still applied by the host). */
  callTool(name: string, input: unknown): Promise<ToolResult>;
  /** Cooperative cancellation. */
  signal?: AbortSignal;
  /** Speak aloud on the host's speakers (daemon: Kokoro local TTS, queued; falls back to macOS `say`).
   *  Resolves when playback finishes. Absent on hosts without audio. */
  speak?(text: string, opts?: { voice?: string; speed?: number }): Promise<void>;
  /** Transcribe spoken audio to text (daemon: local Whisper via ffmpeg + transformers.js; the
   *  model is preloaded in the background at boot once cached, else loads on first use). `audio`
   *  is a complete file (ogg/opus, mp3, m4a, wav…). `ms` = decode + recognition wall time; `cold`
   *  = this call had to load the model. Absent on hosts without speech-to-text — channels must
   *  degrade gracefully. */
  transcribe?(audio: Uint8Array, opts?: { mediaType?: string; language?: string }): Promise<{ text: string; durationSec: number; ms?: number; cold?: boolean }>;
  /** Render speech to a compressed audio file for sending over a channel (daemon: the same local
   *  Kokoro voice as `speak`, encoded by ffmpeg to ogg/opus). Nothing is played locally. Absent on
   *  hosts without text-to-speech — channels must fall back to text only. */
  synthesize?(text: string, opts?: { voice?: string; speed?: number }): Promise<{ audio: Uint8Array; mediaType: string; durationSec: number }>;
  /** Render speech as one or more voice notes, yielded in order as each becomes ready (daemon: a short
   *  lead note first, the rest synthesizing while it uploads; `chunking: "single"` forces one note).
   *  Absent → channels use `synthesize`. */
  synthesizeVoiceNotes?(text: string, opts?: { voice?: string; speed?: number; chunking?: "auto" | "single" }): AsyncIterable<{ audio: Uint8Array; mediaType: string; durationSec: number; index: number; last: boolean }>;
}

export interface Tool<I = any> {
  /** snake_case, globally unique. Connector tools are prefixed by convention e.g. "gmail_search". */
  name: string;
  /** Model-facing description: what it does, when to use it, what it returns. */
  description: string;
  /** zod/v4 schema; converted to JSON Schema for the API. Use .describe() on fields. */
  inputSchema: z.ZodType<I>;
  risk: ToolRisk;
  /** Owning connector id. Set by the registry when a connector is registered. */
  connectorId?: string;
  /** Hidden from the main agent (e.g. pulse-only tools). */
  hidden?: boolean;
  run(ctx: ToolContext, input: I): Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// Connectors
// ---------------------------------------------------------------------------
export type ConnectorCategory =
  | "system"
  | "apple"
  | "web"
  | "data"
  | "dev"
  | "google"
  | "comms"
  | "productivity"
  | "home"
  | "media"
  | "health"
  | "business"
  | "meta";

export interface ConnectorRequirement {
  /** Secret/setting key, e.g. "telegram.botToken". Secrets are stored encrypted. */
  key: string;
  label: string;
  kind: "secret" | "setting" | "oauth" | "permission" | "binary";
  /** Where to get it / what to do. Shown verbatim in the Connectors UI. */
  help?: string;
  optional?: boolean;
  placeholder?: string;
}

export type ConnectorState = "ready" | "needs_setup" | "unavailable" | "error";

export interface ConnectorStatus {
  state: ConnectorState;
  /** One line explaining the state (what is missing / why unavailable). */
  detail?: string;
  /** Missing requirement keys, if any. */
  missing?: string[];
}

export interface SelfTestResult {
  ok: boolean;
  detail: string;
  durationMs?: number;
}

export interface Connector {
  id: string; // kebab/snake, unique, e.g. "gmail", "home_assistant"
  name: string;
  category: ConnectorCategory;
  description: string;
  /** Lucide icon name hint for the UI (optional). */
  icon?: string;
  requirements: ConnectorRequirement[];
  status(ctx: ConnectorContext): Promise<ConnectorStatus> | ConnectorStatus;
  tools(ctx: ConnectorContext): Tool[];
  /** Proactive sources started once at boot when status is ready. */
  eventSources?(ctx: ConnectorContext): EventSource[];
  /** Cheap, side-effect-free health check. */
  selfTest?(ctx: ConnectorContext): Promise<SelfTestResult>;
  /** Called when the user saves requirements or at boot; may start clients. */
  onConfigured?(ctx: ConnectorContext): Promise<void> | void;
  /** Guidance for the model about how to use this connector well (stable text, cached). */
  guidance?: string;
}

export type ConnectorContext = Omit<ToolContext, "actor" | "channel" | "signal" | "callTool"> & {
  /** Fire-and-forget scheduler access for sources that need timers. */
  setInterval(fn: () => void, ms: number): () => void;
};

// ---------------------------------------------------------------------------
// Events (the Pulse bus)
// ---------------------------------------------------------------------------
export interface JarvisEventInput {
  /** dot.namespaced type, e.g. "calendar.upcoming", "gmail.new", "job.finished", "system.battery_low". */
  type: string;
  /** Short human title. */
  title: string;
  /** Free-form details (kept small). */
  data?: Record<string, unknown>;
  /** Source connector id. */
  source: string;
  /** Hint for the pulse engine. */
  urgency?: "low" | "normal" | "high";
  /** Dedupe key; identical fingerprints within 24h are dropped. Defaults to type+title. */
  fingerprint?: string;
}

export interface JarvisEvent extends JarvisEventInput {
  id: string;
  at: number; // epoch ms
  handledAt?: number | null;
}

export interface EventSource {
  id: string; // unique within connector, e.g. "gmail:poll"
  description: string;
  /** Start producing events; return a stop function. Must never throw on start. */
  start(emit: (e: JarvisEventInput) => void): Promise<() => void> | (() => void);
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";

export interface Approval {
  id: string;
  /** 4-char human code typed on chat channels ("approve 7K2F"). */
  code: string;
  toolName: string;
  input: unknown;
  /** One-line description of the effect, for humans. */
  effect: string;
  risk: ToolRisk;
  actor: Actor;
  status: ApprovalStatus;
  createdAt: number;
  resolvedAt?: number | null;
  resolvedVia?: string | null;
  expiresAt: number;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------
export interface ToolCallRecord {
  id: string;
  toolName: string;
  connectorId?: string;
  actor: Actor;
  input: unknown;
  outputSummary: string;
  isError: boolean;
  decision: PolicyDecision | "approved" | "denied";
  approvalId?: string | null;
  startedAt: number;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------
export interface InboundMessage {
  channel: string; // channel id
  senderId: string; // channel-native id (chat id, user id, phone, email)
  senderName?: string;
  text: string;
  attachments?: { name: string; mediaType: string; dataBase64?: string; url?: string }[];
  /** Channel-native thread/conversation key if any. */
  threadKey?: string;
  /** False when the message came through a shared room (Discord guild channel, Telegram
   *  group) whose individual author is NOT allowlisted: the agent must ignore
   *  approve/deny commands from it. Undefined/true = a paired individual. */
  canApprove?: boolean;
  raw?: unknown;
}

export interface OutboundMessage {
  text: string;
  /** Optional image attachments. */
  images?: { mediaType: string; dataBase64: string }[];
  urgency?: "low" | "normal" | "high";
  /** For replies: the inbound this answers. */
  replyTo?: InboundMessage;
  /** Also deliver the text as spoken audio where the channel supports it (Telegram voice note).
   *  The text is always sent; the audio is best-effort. Set by the host for replies to voice notes. */
  voice?: boolean;
  /** More of this reply follows (a spoken acknowledgement ahead of the real answer): channels keep any in-progress indicator up. */
  interim?: boolean;
  /** Host-side observer of voice-note delivery (latency instrumentation): called best-effort when a note
   *  is ready ("synthesized") and when the channel's API accepted it ("uploaded"). Never serialised. */
  onVoiceProgress?: (e: { stage: "synthesized" | "uploaded"; index: number; last: boolean; at: number }) => void;
}

export interface ChannelCapabilities {
  markdown: "none" | "light" | "full";
  maxLength: number;
  images: boolean;
  /** Can the channel receive messages (vs. notify-only)? */
  inbound: boolean;
}

export interface Channel {
  id: string; // "web" | "telegram" | "discord" | "slack" | "imessage" | "email" | "sms" | "macos-notify" | "push"
  name: string;
  capabilities: ChannelCapabilities;
  /** Secrets/settings needed; same shape as connectors so the UI can reuse the drawer. */
  requirements: ConnectorRequirement[];
  status(ctx: ConnectorContext): Promise<ConnectorStatus> | ConnectorStatus;
  /** The host's onInbound may return a promise that settles (never rejects) once the message has been fully handled — reply sent, or nothing to send; channels may observe it. */
  start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): Promise<void> | void;
  stop(): Promise<void> | void;
  /** Send to a specific target (allowlisted sender id / chat id); target undefined = the owner's default. */
  send(target: string | undefined, msg: OutboundMessage): Promise<void>;
  /** Pairing support: list allowlisted targets. */
  allowlist?(): string[];
}

// ---------------------------------------------------------------------------
// Provider + agent loop
// ---------------------------------------------------------------------------
export type ProviderId = "anthropic" | "claude-cli" | "mock" | "none";

/** Provider-neutral message record persisted per conversation. `content` is the
 *  provider's native block array (Anthropic content blocks) so replay is exact. */
export interface StoredMessage {
  role: "user" | "assistant";
  content: unknown; // Anthropic BetaContentBlockParam[] | string
  text: string; // flattened text for search/UI
  model?: string | null;
  provider?: ProviderId | null;
  createdAt: number;
}

export type TurnEvent =
  | { type: "turn_start"; turnId: string }
  | { type: "text_delta"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_use_start"; toolUseId: string; name: string; input: unknown }
  | { type: "approval_required"; approval: Approval }
  | { type: "approval_resolved"; approvalId: string; status: ApprovalStatus }
  | { type: "tool_result"; toolUseId: string; name: string; summary: string; isError: boolean; durationMs: number }
  | { type: "protocol_debrief"; protocolId: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }
  | { type: "assistant_message"; text: string } // final text of the turn
  | { type: "error"; message: string }
  | { type: "turn_end"; status: "succeeded" | "failed" | "cancelled" | "refused" };

export interface ProviderToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema
  strict?: boolean;
}

export interface ProviderTurnRequest {
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
  /** Stable system blocks; the provider caches the prefix. */
  system: string[];
  /** Full history including the new user message (native blocks). */
  messages: StoredMessage[];
  tools: ProviderToolSpec[];
  /** Server tools the provider may add natively (e.g. web_search). */
  serverTools?: ("web_search" | "web_fetch")[];
  signal?: AbortSignal;
}

export type ProviderStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "message_end";
      stopReason: "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause_turn" | "stop_sequence" | string;
      /** Native assistant content blocks to persist/replay. */
      content: unknown;
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
      refusal?: { category?: string | null; explanation?: string | null };
      /** Set with stopReason "error"/"max_turns": why the provider could not finish the turn. */
      error?: string;
      /**
       * Context size (input + cache read + cache write tokens) of the FIRST model call of
       * this stream. Providers that run several calls internally (claude-cli) report it so
       * hosts can log the fixed per-turn context.
       */
      firstCallContextTokens?: number;
    };

export interface Provider {
  id: ProviderId;
  /** Human label + readiness. */
  describe(): { label: string; model?: string; ready: boolean; detail?: string };
  /** One model request. The agent loop calls this repeatedly until no tool_use. */
  stream(req: ProviderTurnRequest): AsyncIterable<ProviderStreamEvent>;
  /** Build the native tool_result user message for the given results. */
  toolResultsMessage(results: { toolUseId: string; result: ToolResult }[]): StoredMessage;
  /** Build a native user message. */
  userMessage(text: string, extra?: { images?: { mediaType: string; dataBase64: string }[]; contextBlock?: string }): StoredMessage;
  /** Cheap utility completion (structured JSON) on the fast model. */
  complete(opts: {
    model?: string;
    system?: string;
    prompt: string;
    jsonSchema?: Record<string, unknown>;
    maxTokens?: number;
    /** Thinking effort where the model has one. Default: low (these are summaries, extraction, acks). */
    effort?: ProviderTurnRequest["effort"];
    signal?: AbortSignal;
  }): Promise<{ text: string; json?: unknown }>;
  /** True when the provider runs tools itself (e.g. the `claude` CLI executing registry
   *  tools through the MCP bridge). The agent loop must then treat `tool_use` stream events
   *  as informational only — never execute them again or send tool_result messages. */
  executesToolsItself?: boolean;
}

// ---------------------------------------------------------------------------
// Context assembled per turn (volatile; NOT cached)
// ---------------------------------------------------------------------------
export interface TurnContext {
  nowIso: string;
  timezone: string;
  channel: string;
  channelCapabilities: ChannelCapabilities;
  userAddress: string; // "sir" | first name | ""
  profileSummary: string; // ≤ 1200 chars
  memories: { subject: string; content: string }[];
  activeProtocols: { id: string; name: string; trigger: string }[];
  pendingApprovals: { code: string; effect: string }[];
  extra?: string; // anything else (e.g. pulse events rendered)
}
