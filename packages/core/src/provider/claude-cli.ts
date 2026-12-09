// Claude Code CLI provider — spec §3 fallback. Uses the user's logged-in `claude` binary
// (subscription auth, no API key). Registry tools reach the model through the MCP bridge
// (`--mcp-config`), so the CLI executes them itself: `executesToolsItself = true` and the
// agent loop must treat tool_use events as informational only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Provider, ProviderStreamEvent, ProviderTurnRequest, StoredMessage, ToolResult } from "../types";
import { extractFirstJson, flattenText, truncate, wrapContext } from "../util/text";
import { normaliseImageMedia, supportsEffort } from "./anthropic";
import { ProviderError, asProviderError } from "./errors";

export const DEFAULT_CLAUDE_BIN = path.join(os.homedir(), ".local", "bin", "claude");
export const MCP_TOOL_PREFIX = "mcp__jarvis__";
/**
 * Every Claude Code built-in is disabled (`--tools ""`) so the ONLY tools the model
 * can call are the registry tools exposed through the MCP bridge — those go through
 * JARVIS policy + audit. The explicit denylist is belt-and-braces for CLIs that
 * ignore `--tools`.
 */
export const DISALLOWED_TOOLS =
  "Bash Edit Write MultiEdit NotebookEdit Read Glob Grep LS WebFetch WebSearch Task Agent TodoWrite Skill BashOutput KillShell";
/**
 * The one built-in kept when tools are deferred: Claude Code's native tool search.
 * MCP tools without `_meta["anthropic/alwaysLoad"]` are announced by name only and
 * their schemas load on demand through it (the bridge marks the core set alwaysLoad).
 */
export const TOOL_SEARCH_TOOL = "ToolSearch";
/** Settings layered over the user's own (`--settings`): their hooks/plugins never fire inside JARVIS turns. */
export const CLI_ISOLATION_SETTINGS = JSON.stringify({ disableAllHooks: true });
/** `--autocompact` accepts 100k–1M tokens. */
export const AUTOCOMPACT_MIN = 100_000;
export const AUTOCOMPACT_MAX = 1_000_000;

/** Clamp a compaction threshold into the CLI's accepted window (undefined when unset/invalid). */
export function clampAutocompact(tokens: number | undefined | null): number | undefined {
  const n = Number(tokens);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(AUTOCOMPACT_MAX, Math.max(AUTOCOMPACT_MIN, Math.round(n)));
}
/** Idle timeout: the CLI is killed only after this long with NO stream-json output.
 *  Tool calls bridged back to the daemon can legitimately block for the whole
 *  approval window (approvals.timeoutMin), so this must be generous. */
const DEFAULT_TIMEOUT_MS = 45 * 60_000;
/** Hard ceiling on one CLI turn regardless of activity. */
const MAX_TURN_MS = 3 * 60 * 60_000;
const MAX_PROMPT_CHARS = 120_000;
const MAX_HISTORY_CHARS = 60_000;
const STDERR_CAP = 4_096;
const COMPLETE_OUTPUT_CAP = 256 * 1024;
/** Effort for utility completions (summaries, extraction, acks): they never need deep thinking. */
const COMPLETE_EFFORT: Effort = "low";
/**
 * System prompt for utility completions that pass none. Without it the CLI sends Claude
 * Code's whole coding-agent prompt (several thousand tokens) with every summary and ack.
 */
export const UTILITY_SYSTEM_PROMPT =
  "You are a text-processing function inside the JARVIS assistant. Do exactly what the message asks and reply with only the requested output: no preamble, no commentary, no questions.";

type Effort = NonNullable<ProviderTurnRequest["effort"]>;

/**
 * Flags JARVIS passes only when the installed `claude` has them (an unknown flag makes
 * the CLI exit before the turn starts). Detected once per binary from `claude --help`.
 */
export const OPTIONAL_CLI_FLAGS = ["--effort", "--include-partial-messages", "--system-prompt-snapshot", "--no-session-persistence", "--input-format"] as const;
export type OptionalCliFlag = (typeof OPTIONAL_CLI_FLAGS)[number];

/**
 * Variables a Claude Code session exports to its children. A daemon started from a
 * Claude Code terminal inherits them; passed on, the JARVIS turn would attach itself to
 * that unrelated session (its messaging socket, session id, effort). Credentials and
 * configuration (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, …) are kept.
 */
export const CLAUDE_SESSION_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

// ---------------------------------------------------------------------------
// Subprocess abstraction (injectable for tests)
// ---------------------------------------------------------------------------
export interface CliProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}
export type SpawnFn = (cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; /** Written to the child's stdin, then closed. */ stdin?: string }) => CliProcess;

const bunSpawn: SpawnFn = (cmd, opts) => {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe", stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore" });
  return {
    stdout: proc.stdout as ReadableStream<Uint8Array>,
    stderr: proc.stderr as ReadableStream<Uint8Array>,
    exited: proc.exited,
    kill: () => {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    },
  };
};

export interface ClaudeCliProviderOptions {
  /** Path to the `claude` binary. Default ~/.local/bin/claude. */
  claudeBin?: string;
  /** Path to the MCP bridge config (`apps/daemon` writes it). Omitted → no registry tools. */
  mcpConfigPath?: string;
  /** Working directory for the CLI (a sandbox dir, never a repo). */
  cwd?: string;
  /** Default `--model` for chat turns when a request names none (model id or CLI alias). */
  model?: string;
  /** Default `--model` for utility completions (summaries, extraction, acks). */
  fastModel?: string;
  /** Default `--effort` for chat turns when a request names none. */
  effort?: ProviderTurnRequest["effort"];
  timeoutMs?: number;
  spawn?: SpawnFn;
  /**
   * Optional flags the installed CLI accepts. Default: detected from `claude --help`
   * (every flag when `spawn` is injected, so tests exercise the current argv).
   */
  supportedFlags?: readonly string[];
  /** Durable home for CLI session ids, so `--resume` survives a daemon restart. */
  sessionStore?: CliSessionStore;
  /**
   * A session idle for longer than this is not resumed: the next turn starts a new one
   * seeded with the conversation's recent history. Default: never expire.
   */
  sessionMaxIdleMs?: number;
  /** Clock (tests). */
  now?: () => number;
  /** Override binary existence check (tests). */
  fileExists?: (p: string) => boolean;
  /**
   * Defer MCP tool schemas behind the CLI's native ToolSearch (default true when an
   * MCP config is set). Only tools the bridge marks alwaysLoad are sent up front.
   */
  deferTools?: boolean;
  /**
   * Keep the owner's personal Claude Code context out of JARVIS turns (default true):
   * no auto-memory MEMORY.md, no plugin/settings hooks (e.g. SessionStart output).
   * Model/effort settings are still inherited.
   */
  isolateUserConfig?: boolean;
}

/** One remembered CLI session: its id and when a turn last used it. */
export interface CliSessionRecord {
  id: string;
  at: number;
}
export interface CliSessionStore {
  load(conversationKey: string): CliSessionRecord | undefined;
  /** `null` forgets the session. */
  save(conversationKey: string, record: CliSessionRecord | null): void;
}

/** Per-turn knobs the agent host passes alongside a stream request. */
export interface CliStreamOptions {
  /** Key for the CLI session map (the conversation id). */
  conversationKey?: string;
  /** Start a new CLI session: never `--resume`, never replay history (pulse turns). */
  freshSession?: boolean;
  /** `--model` for this turn only (e.g. the pulse model). Default: the request's model, then the provider's. */
  model?: string;
  /** `--autocompact` threshold in tokens (clamped to 100k–1M). */
  autocompactTokens?: number;
}

// ---------------------------------------------------------------------------
// stream-json parsing (pure, exported for tests)
// ---------------------------------------------------------------------------
export type CliLine =
  | { kind: "init"; sessionId: string | null }
  | {
      kind: "assistant";
      text: string;
      blocks: Array<{ type: "text"; text: string }>;
      toolUses: Array<{ id: string; name: string; input: unknown }>;
      /** Usage of the API call that produced this message (input + cache = its context size). */
      usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    }
  | { kind: "user" }
  /** A new API message begins (`--include-partial-messages`). */
  | { kind: "message_start" }
  /** A streamed fragment of the reply or of the model's thinking summary. */
  | { kind: "text_delta"; text: string }
  | { kind: "thinking_delta"; text: string }
  /** Subscription usage, sent by the CLI with every turn. */
  | { kind: "rate_limit"; limit: CliRateLimit }
  | {
      kind: "result";
      subtype: string;
      isError: boolean;
      text: string;
      sessionId: string | null;
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    }
  | { kind: "other"; type: string };

/** One usage window of the Claude subscription (the 5-hour or the 7-day allowance). */
export interface CliRateLimitWindow {
  /** Share of the window already used, 0–1. */
  utilization: number;
  /** When the window resets (epoch ms), if the CLI said. */
  resetsAt: number | null;
  status: string;
}
export interface CliRateLimit {
  /** "allowed", "allowed_warning", "rejected", … as the CLI reports it. */
  status: string;
  /** The window that currently binds (e.g. "five_hour"). */
  type: string | null;
  resetsAt: number | null;
  windows: Record<string, CliRateLimitWindow>;
  observedAt: number;
}

let lastRateLimit: CliRateLimit | null = null;
/** The most recent subscription-usage report from any CLI turn in this process (null until one ran). */
export function getCliRateLimit(): CliRateLimit | null {
  return lastRateLimit;
}
/** Seed the snapshot (the host restores the last reading after a restart) or clear it. */
export function setCliRateLimit(limit: CliRateLimit | null): void {
  lastRateLimit = limit;
}

const toMs = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : null);

function parseRateLimit(info: unknown, observedAt: number): CliRateLimit | null {
  if (!info || typeof info !== "object") return null;
  const i = info as Record<string, unknown>;
  const windows: Record<string, CliRateLimitWindow> = {};
  const raw = i.unifiedWindows;
  if (raw && typeof raw === "object") {
    for (const [name, w] of Object.entries(raw as Record<string, unknown>)) {
      if (!w || typeof w !== "object") continue;
      const u = (w as Record<string, unknown>).utilization;
      if (typeof u !== "number" || !Number.isFinite(u)) continue;
      windows[name] = {
        utilization: Math.min(1, Math.max(0, u)),
        resetsAt: toMs((w as Record<string, unknown>).resetsAt),
        status: String((w as Record<string, unknown>).status ?? "unknown"),
      };
    }
  }
  return {
    status: typeof i.status === "string" ? i.status : "unknown",
    type: typeof i.rateLimitType === "string" ? i.rateLimitType : null,
    resetsAt: toMs(i.resetsAt),
    windows,
    observedAt,
  };
}

/** Strip the MCP bridge prefix so the loop sees registry tool names. */
export function stripMcpPrefix(name: string): string {
  return name.startsWith(MCP_TOOL_PREFIX) ? name.slice(MCP_TOOL_PREFIX.length) : name;
}

/** Parse one line of `--output-format stream-json --verbose`. Returns null for blank/invalid lines. */
export function parseCliLine(line: string): CliLine | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null) return null;
  const type = String(msg.type ?? "");
  switch (type) {
    case "system": {
      if (msg.subtype !== "init") return { kind: "other", type: "system" };
      return { kind: "init", sessionId: typeof msg.session_id === "string" ? msg.session_id : null };
    }
    case "assistant": {
      const message = (msg.message as Record<string, unknown> | undefined) ?? {};
      const content = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
      const blocks: Array<{ type: "text"; text: string }> = [];
      const toolUses: Array<{ id: string; name: string; input: unknown }> = [];
      for (const b of content) {
        if (b.type === "text" && typeof b.text === "string" && b.text) blocks.push({ type: "text", text: b.text });
        else if (b.type === "tool_use" && typeof b.name === "string") {
          toolUses.push({ id: typeof b.id === "string" ? b.id : `cli_${toolUses.length}`, name: stripMcpPrefix(b.name), input: b.input ?? {} });
        }
      }
      const mu = message.usage as Record<string, unknown> | undefined;
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      const usage = mu && typeof mu === "object"
        ? { inputTokens: n(mu.input_tokens), outputTokens: n(mu.output_tokens), cacheReadTokens: n(mu.cache_read_input_tokens), cacheWriteTokens: n(mu.cache_creation_input_tokens) }
        : undefined;
      return { kind: "assistant", text: blocks.map((b) => b.text).join(""), blocks, toolUses, ...(usage ? { usage } : {}) };
    }
    case "user":
      return { kind: "user" };
    case "stream_event": {
      // Output of a sub-agent is not the reply.
      if (msg.parent_tool_use_id != null) return { kind: "other", type };
      const ev = (msg.event as Record<string, unknown> | undefined) ?? {};
      if (ev.type === "message_start") return { kind: "message_start" };
      if (ev.type !== "content_block_delta") return { kind: "other", type };
      const d = (ev.delta as Record<string, unknown> | undefined) ?? {};
      if (d.type === "text_delta" && typeof d.text === "string" && d.text) return { kind: "text_delta", text: d.text };
      if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) return { kind: "thinking_delta", text: d.thinking };
      return { kind: "other", type };
    }
    case "rate_limit_event": {
      const limit = parseRateLimit(msg.rate_limit_info, Date.now());
      return limit ? { kind: "rate_limit", limit } : { kind: "other", type };
    }
    case "result": {
      const u = (msg.usage as Record<string, unknown> | undefined) ?? {};
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      return {
        kind: "result",
        subtype: typeof msg.subtype === "string" ? msg.subtype : "unknown",
        isError: msg.is_error === true || (typeof msg.subtype === "string" && msg.subtype !== "success"),
        text: typeof msg.result === "string" ? msg.result : "",
        sessionId: typeof msg.session_id === "string" ? msg.session_id : null,
        usage: {
          inputTokens: num(u.input_tokens),
          outputTokens: num(u.output_tokens),
          cacheReadTokens: num(u.cache_read_input_tokens),
          cacheWriteTokens: num(u.cache_creation_input_tokens),
        },
      };
    }
    default:
      return { kind: "other", type };
  }
}

/** Map the CLI result subtype onto the provider stop reason vocabulary. */
export function stopReasonFor(subtype: string): string {
  switch (subtype) {
    case "success":
      return "end_turn";
    case "error_max_turns":
      return "max_turns";
    case "error_during_execution":
      return "error";
    default:
      return subtype || "end_turn";
  }
}

/**
 * Deterministic key for a conversation when the loop does not pass one: the first
 * message's timestamp + a short hash of its text. Stable across turns of one thread.
 */
export function deriveConversationKey(messages: StoredMessage[]): string {
  const first = messages[0];
  if (!first) return "empty";
  const text = flattenText(first.content, { toolUse: false, toolResults: false });
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return `${first.createdAt}:${(h >>> 0).toString(36)}`;
}

/** Render prior history into a prompt preamble (used when no CLI session exists yet). */
export function renderHistory(messages: StoredMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    const t = flattenText(m.content, { toolUse: true, toolResults: true });
    if (!t) continue;
    lines.push(`${m.role === "user" ? "User" : "JARVIS"}: ${t}`);
  }
  const joined = lines.join("\n\n");
  return joined.length > MAX_HISTORY_CHARS ? "…" + joined.slice(-MAX_HISTORY_CHARS) : joined;
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        yield buf.slice(0, idx);
        buf = buf.slice(idx + 1);
      }
      if (buf.length > 8_000_000) {
        yield buf;
        buf = "";
      }
    }
    if (buf.trim()) yield buf;
  } finally {
    reader.releaseLock();
  }
}

async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (out.length < maxBytes) out += dec.decode(value, { stream: true });
    }
  } catch {
    /* stream closed */
  } finally {
    reader.releaseLock();
  }
  return out.length > maxBytes ? out.slice(0, maxBytes) : out;
}

// ---------------------------------------------------------------------------
// Optional-flag detection
// ---------------------------------------------------------------------------
const NO_FLAGS: ReadonlySet<string> = new Set();
const flagProbes = new Map<string, Promise<ReadonlySet<string>>>();

/** The OPTIONAL_CLI_FLAGS a `claude --help` text documents (pure, exported for tests). */
export function flagsInHelp(help: string): ReadonlySet<string> {
  return new Set(OPTIONAL_CLI_FLAGS.filter((f) => new RegExp(`(^|[\\s,])${f}(?=[\\s,=<\\[]|$)`, "m").test(help)));
}

/**
 * Which optional flags does this `claude` accept? Asked once per binary (about 50 ms).
 * A probe that learns nothing is not cached, so a transient failure costs one turn of
 * the older argv rather than the daemon's lifetime.
 */
export function probeCliFlags(bin: string): Promise<ReadonlySet<string>> {
  const cached = flagProbes.get(bin);
  if (cached) return cached;
  const probe = (async (): Promise<ReadonlySet<string>> => {
    try {
      const proc = Bun.spawn([bin, "--help"], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
      const timer = setTimeout(() => proc.kill(), 15_000);
      try {
        return flagsInHelp(await new Response(proc.stdout).text());
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return NO_FLAGS;
    }
  })();
  flagProbes.set(bin, probe);
  void probe.then((flags) => {
    if (!flags.size && flagProbes.get(bin) === probe) flagProbes.delete(bin);
  });
  return probe;
}

/**
 * Pass `--effort` for this model? Aliases and the CLI default resolve to current models,
 * which all take it; a full id answers from the catalog (Haiku 4.5 and older reject it).
 */
function cliAcceptsEffort(model: string | undefined): boolean {
  if (!model || !model.startsWith("claude-")) return true;
  return supportsEffort(model);
}

/** commander would read a prompt that starts with "-" as an option; a leading newline is harmless to the model. */
function argvSafe(prompt: string): string {
  return prompt.startsWith("-") ? `\n${prompt}` : prompt;
}

type Base64Image = { type: "image"; source: { type: "base64"; media_type: string; data: string } };
function isBase64Image(b: unknown): b is Base64Image {
  if (!b || typeof b !== "object" || (b as { type?: unknown }).type !== "image") return false;
  const src = (b as { source?: Record<string, unknown> }).source;
  // Only formats the API accepts: anything else (HEIC from an iPhone, say) would fail the whole turn.
  return !!src && src.type === "base64" && typeof src.media_type === "string" && normaliseImageMedia(src.media_type) !== null && typeof src.data === "string" && src.data.length > 0;
}

/** Does this message carry at least one image the CLI can be handed? */
export function hasImages(content: unknown): boolean {
  return Array.isArray(content) && content.some(isBase64Image);
}

/**
 * The user message as the content blocks `--input-format stream-json` takes on stdin:
 * images pass through untouched, everything else becomes text (the `<context>` block
 * included), preceded by the replayed history when there is no session to resume.
 */
export function stdinUserContent(content: unknown, preamble = ""): unknown[] {
  const out: unknown[] = [];
  let budget = MAX_PROMPT_CHARS;
  const pushText = (t: string) => {
    if (!t || budget <= 0) return;
    const clipped = truncate(t, budget);
    budget -= clipped.length;
    out.push({ type: "text", text: clipped });
  };
  pushText(preamble.trimEnd());
  for (const b of Array.isArray(content) ? content : [content]) {
    if (isBase64Image(b)) out.push({ type: "image", source: { ...b.source, media_type: normaliseImageMedia(b.source.media_type) } });
    else pushText(flattenText(b, { stripContext: false, toolUse: true, toolResults: true }));
  }
  if (!out.some((b) => (b as { type?: string }).type === "text")) out.push({ type: "text", text: "(empty message)" });
  return out;
}

/** The CLI could not find, load or continue the session it was asked to resume. */
const STALE_SESSION_RE = /no conversation found|session|resume/i;

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------
export class ClaudeCliProvider implements Provider {
  readonly id = "claude-cli" as const;
  /** Tools run inside the CLI via MCP — the loop must not execute tool_use events. */
  readonly executesToolsItself = true;
  readonly claudeBin: string;
  readonly mcpConfigPath?: string;
  private readonly cwd?: string;
  private readonly model?: string;
  private readonly fastModel?: string;
  private readonly effort?: Effort;
  private readonly timeoutMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly fileExists: (p: string) => boolean;
  private readonly sessions = new Map<string, CliSessionRecord>();
  private readonly sessionStore?: CliSessionStore;
  private readonly sessionMaxIdleMs?: number;
  private readonly now: () => number;
  /** Set when the flags are known up front (tests, or an explicit option); otherwise probed. */
  private readonly fixedFlags?: ReadonlySet<string>;
  readonly deferTools: boolean;
  readonly isolateUserConfig: boolean;

  constructor(opts: ClaudeCliProviderOptions = {}) {
    this.claudeBin = opts.claudeBin || DEFAULT_CLAUDE_BIN;
    this.mcpConfigPath = opts.mcpConfigPath;
    this.cwd = opts.cwd;
    this.model = opts.model || undefined;
    this.fastModel = opts.fastModel || undefined;
    this.effort = opts.effort;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.spawnFn = opts.spawn ?? bunSpawn;
    this.fileExists = opts.fileExists ?? ((p) => fs.existsSync(p));
    this.sessionStore = opts.sessionStore;
    this.sessionMaxIdleMs = opts.sessionMaxIdleMs && opts.sessionMaxIdleMs > 0 ? opts.sessionMaxIdleMs : undefined;
    this.now = opts.now ?? Date.now;
    this.fixedFlags = opts.supportedFlags ? new Set(opts.supportedFlags) : opts.spawn ? new Set(OPTIONAL_CLI_FLAGS) : undefined;
    this.deferTools = opts.deferTools ?? true;
    this.isolateUserConfig = opts.isolateUserConfig ?? true;
  }

  private flags(): ReadonlySet<string> | Promise<ReadonlySet<string>> {
    return this.fixedFlags ?? probeCliFlags(this.claudeBin);
  }

  /** Env for every CLI child: isolation + native tool search, never overriding an explicit value. */
  private childEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...process.env, ...extra };
    for (const k of CLAUDE_SESSION_ENV) delete env[k];
    if (this.isolateUserConfig && env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === undefined) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    if (this.deferTools && this.mcpConfigPath && env.ENABLE_TOOL_SEARCH === undefined) env.ENABLE_TOOL_SEARCH = "true";
    return env;
  }

  /**
   * CLI session id remembered for a conversation key (enables `--resume`). Read through
   * to the durable store, and forgotten once it has been idle past `sessionMaxIdleMs`.
   */
  getSessionId(conversationKey: string): string | undefined {
    let rec = this.sessions.get(conversationKey);
    if (!rec && this.sessionStore) {
      try {
        const stored = this.sessionStore.load(conversationKey);
        if (stored && typeof stored.id === "string" && stored.id && typeof stored.at === "number") rec = { id: stored.id, at: stored.at };
      } catch {
        /* an unreadable store only costs continuity */
      }
      if (rec) this.sessions.set(conversationKey, rec);
    }
    if (!rec) return undefined;
    if (this.sessionMaxIdleMs !== undefined && this.now() - rec.at > this.sessionMaxIdleMs) {
      this.setSessionId(conversationKey, null);
      return undefined;
    }
    return rec.id;
  }
  setSessionId(conversationKey: string, sessionId: string | null): void {
    const rec = sessionId ? { id: sessionId, at: this.now() } : null;
    if (rec) this.sessions.set(conversationKey, rec);
    else this.sessions.delete(conversationKey);
    try {
      this.sessionStore?.save(conversationKey, rec);
    } catch {
      /* the in-memory copy still serves this process */
    }
  }

  binaryAvailable(): boolean {
    return this.fileExists(this.claudeBin);
  }

  describe() {
    if (!this.binaryAvailable()) {
      return {
        label: "Claude Code CLI",
        model: this.model,
        ready: false,
        detail: `claude binary not found at ${this.claudeBin}. Install Claude Code (https://claude.com/claude-code) and run \`claude\` once to log in.`,
      };
    }
    return {
      label: "Claude Code CLI",
      model: this.model,
      ready: true,
      detail: this.mcpConfigPath
        ? "Using your Claude Code subscription login; JARVIS tools are bridged over MCP."
        : "Using your Claude Code subscription login; no MCP bridge configured, so JARVIS tools are unavailable in this mode.",
    };
  }

  /**
   * Build the argv for one turn. `prompt === null` means the user message arrives on
   * stdin as stream-json (it carries images).
   */
  buildStreamArgs(
    prompt: string | null,
    system: string[],
    resumeId?: string,
    extra: Pick<CliStreamOptions, "model" | "autocompactTokens"> & { effort?: Effort; flags?: ReadonlySet<string> } = {},
  ): string[] {
    const flags = extra.flags ?? this.fixedFlags ?? NO_FLAGS;
    // With the MCP bridge, ToolSearch is the only built-in: it is what lets the CLI defer the
    // bridge's non-core tools (it refuses to defer when no search tool is available).
    const builtins = this.deferTools && this.mcpConfigPath ? TOOL_SEARCH_TOOL : "";
    const args = [this.claudeBin, "-p"];
    if (prompt === null) args.push("--input-format", "stream-json");
    else args.push(argvSafe(prompt));
    args.push("--output-format", "stream-json", "--verbose");
    // Token-by-token text instead of one block per finished message.
    if (flags.has("--include-partial-messages")) args.push("--include-partial-messages");
    args.push("--permission-mode", "bypassPermissions", "--strict-mcp-config", "--tools", builtins, "--disallowedTools", DISALLOWED_TOOLS);
    if (this.isolateUserConfig) args.push("--settings", CLI_ISOLATION_SETTINGS);
    // Replace (not append to) Claude Code's coding-agent prompt so it does not compete with the persona.
    const sys = system.map((s) => s.trim()).filter(Boolean).join("\n\n");
    if (sys) {
      args.push("--system-prompt", sys);
      // By default the CLI records a conversation's first system prompt and replays that
      // record on every resume, ignoring the text passed here: a persona or settings
      // change would never reach an ongoing conversation. JARVIS owns the prompt.
      if (flags.has("--system-prompt-snapshot")) args.push("--system-prompt-snapshot", "off");
    }
    if (this.mcpConfigPath) args.push("--mcp-config", this.mcpConfigPath);
    const model = extra.model || this.model;
    if (model) args.push("--model", model);
    const effort = extra.effort ?? this.effort;
    if (effort && flags.has("--effort") && cliAcceptsEffort(model)) args.push("--effort", effort);
    const compactAt = clampAutocompact(extra.autocompactTokens);
    if (compactAt) args.push("--autocompact", String(compactAt));
    if (resumeId) args.push("--resume", resumeId);
    return args;
  }

  async *stream(req: ProviderTurnRequest, opts: CliStreamOptions = {}): AsyncIterable<ProviderStreamEvent> {
    if (!this.binaryAvailable()) {
      throw new ProviderError({ kind: "config", message: this.describe().detail ?? "claude binary not found" });
    }
    if (!req.messages.length) throw new ProviderError({ kind: "api", message: "cannot start a turn with no messages" });
    const key = opts.conversationKey ?? deriveConversationKey(req.messages);
    const flags = await this.flags();
    // A fresh session never resumes and never replays earlier turns (pulse turns).
    const resumeId = opts.freshSession ? undefined : this.getSessionId(key);
    const outcome = yield* this.runCli(req, opts, key, flags, resumeId);
    if (outcome === "stale_session") {
      // The session is gone (pruned by Claude Code, or it never reached this machine).
      // Nothing was said yet, so start a new one seeded with the recent history.
      this.setSessionId(key, null);
      yield* this.runCli(req, opts, key, flags, undefined);
    }
  }

  /** One CLI process for one turn. Returns "stale_session" (having yielded nothing) when `--resume` found no session. */
  private async *runCli(
    req: ProviderTurnRequest,
    opts: CliStreamOptions,
    key: string,
    flags: ReadonlySet<string>,
    resumeId: string | undefined,
  ): AsyncGenerator<ProviderStreamEvent, "done" | "stale_session"> {
    // Prompt = the latest user message (with its <context> block). Without a session to
    // resume, prepend the earlier history so the CLI is not amnesiac.
    const last = req.messages[req.messages.length - 1]!;
    const history = !resumeId && !opts.freshSession && req.messages.length > 1 ? renderHistory(req.messages.slice(0, -1)) : "";
    const preamble = history ? `Earlier in this conversation:\n\n${history}\n\n---\nLatest message:\n` : "";
    // Images cannot ride on argv: hand the whole message to the CLI as stream-json on stdin.
    const viaStdin = flags.has("--input-format") && hasImages(last.content);
    const prompt = viaStdin
      ? null
      : truncate(preamble + (flattenText(last.content, { stripContext: false, toolUse: true, toolResults: true }) || "(empty message)"), MAX_PROMPT_CHARS);
    const stdin = viaStdin ? `${JSON.stringify({ type: "user", message: { role: "user", content: stdinUserContent(last.content, preamble) } })}\n` : undefined;

    const args = this.buildStreamArgs(prompt, req.system, resumeId, {
      model: opts.model || req.model || undefined,
      effort: req.effort,
      autocompactTokens: opts.autocompactTokens,
      flags,
    });
    let proc: CliProcess;
    try {
      proc = this.spawnFn(args, {
        cwd: this.cwd,
        env: this.childEnv({
          // The MCP bridge (spawned by claude) inherits this and tags its tool calls with the
          // conversation, so approvals/tool results reach the right chat stream.
          JARVIS_CONVERSATION_ID: key,
          // Claude Code's per-call MCP tool timeout: a bridged call may block for a whole
          // approval window, so it must exceed approvals.timeoutMin (default 30 min).
          MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT ?? String(this.timeoutMs),
          MCP_TIMEOUT: process.env.MCP_TIMEOUT ?? "60000",
        }),
        ...(stdin !== undefined ? { stdin } : {}),
      });
    } catch (e) {
      throw new ProviderError({ kind: "cli", message: `failed to start claude: ${(e as Error).message}`, cause: e });
    }

    const onAbort = () => proc.kill();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    // Activity-based: every stream-json line pushes the idle deadline out again.
    let timer = setTimeout(() => proc.kill(), this.timeoutMs);
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => proc.kill(), this.timeoutMs);
    };
    const hardTimer = setTimeout(() => proc.kill(), MAX_TURN_MS);
    const stderrP = readCapped(proc.stderr, STDERR_CAP);

    const blocks: Array<{ type: "text"; text: string }> = [];
    let sawText = false;
    let sawTool = false;
    /** Text already yielded from stream deltas that no finished `assistant` block has confirmed yet. */
    let pending = "";
    /** A block (text or tool call) has finished since the last text: what follows is a new paragraph. */
    let boundary = false;
    /** Last character yielded as text ("" before any). */
    let lastChar = "";
    // Text before a tool call and text after it are separate blocks. Yielded back to back
    // they read "…your calendar.You have three meetings": start each new block on its own paragraph.
    const lead = (text: string): string => {
      const out = boundary && lastChar && lastChar !== "\n" && !text.startsWith("\n") ? `\n\n${text}` : text;
      boundary = false;
      lastChar = out.slice(-1);
      return out;
    };
    let result: Extract<CliLine, { kind: "result" }> | null = null;
    /** Context size of the turn's first API call (input + cache read + cache write). */
    let firstCallContextTokens: number | undefined;

    try {
      for await (const raw of readLines(proc.stdout)) {
        if (req.signal?.aborted) break;
        touch();
        const line = parseCliLine(raw);
        if (!line) continue;
        switch (line.kind) {
          case "init":
            // A resume that fails still echoes the id it was given: only a session that
            // actually started is worth remembering.
            if (line.sessionId) this.setSessionId(key, line.sessionId);
            break;
          case "message_start":
            // Deltas left over here belong to a message the CLI abandoned (an API retry).
            pending = "";
            break;
          case "text_delta":
            pending += line.text;
            sawText = true;
            yield { type: "text_delta", text: lead(line.text) };
            break;
          case "thinking_delta":
            yield { type: "thinking_delta", text: line.text };
            break;
          case "rate_limit":
            lastRateLimit = line.limit;
            break;
          case "assistant":
            if (firstCallContextTokens === undefined && line.usage) {
              const u = line.usage;
              const total = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
              if (total > 0) firstCallContextTokens = total;
            }
            for (const b of line.blocks) {
              blocks.push(b);
              sawText = true;
              // The finished block is the record; yield only what the deltas have not already shown.
              if (!pending) yield { type: "text_delta", text: lead(b.text) };
              else if (pending.startsWith(b.text)) pending = pending.slice(b.text.length);
              else {
                if (b.text.startsWith(pending)) {
                  const rest = b.text.slice(pending.length);
                  lastChar = rest.slice(-1) || lastChar;
                  yield { type: "text_delta", text: rest };
                }
                pending = "";
              }
              boundary = true;
            }
            for (const t of line.toolUses) {
              sawTool = true;
              boundary = true;
              yield { type: "tool_use", id: t.id, name: t.name, input: t.input };
            }
            break;
          case "result":
            result = line;
            if (line.sessionId && !line.isError) this.setSessionId(key, line.sessionId);
            break;
          default:
            break;
        }
      }
      const exitCode = await proc.exited;
      const stderr = await stderrP;

      if (req.signal?.aborted) throw new ProviderError({ kind: "aborted", message: "request aborted" });

      // Streamed text that no finished block confirmed (the CLI died mid-message) is still what the user saw.
      if (pending && !blocks.length) blocks.push({ type: "text", text: pending });
      if (!sawText && result?.text) {
        blocks.push({ type: "text", text: result.text });
        yield { type: "text_delta", text: result.text };
        sawText = true;
      }
      if (!sawText && (exitCode !== 0 || result?.isError)) {
        const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400) || result?.text || `claude exited ${exitCode}`;
        if (resumeId && !sawTool && STALE_SESSION_RE.test(detail)) return "stale_session";
        throw new ProviderError({ kind: "cli", retryable: false, message: `claude CLI failed: ${detail}` });
      }

      // Text was streamed but the CLI still failed (is_error, error_* subtype,
      // timeout kill, non-zero exit): persist the partial text, report failure.
      const failed = exitCode !== 0 || result?.isError === true;
      const subtypeReason = result ? stopReasonFor(result.subtype) : "end_turn";
      const end: Extract<ProviderStreamEvent, { type: "message_end" }> = {
        type: "message_end",
        stopReason: failed && subtypeReason === "end_turn" ? "error" : subtypeReason,
        // Only text is persisted: tool calls ran inside the CLI and have no results to replay.
        content: blocks.length ? blocks : [{ type: "text", text: "(no response)" }],
        usage: result?.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        ...(firstCallContextTokens !== undefined ? { firstCallContextTokens } : {}),
      };
      if (failed) {
        end.error =
          stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400) ||
          (result?.subtype && result.subtype !== "success" ? `claude CLI ${result.subtype}` : `claude exited ${exitCode}`);
      }
      yield end;
      return "done";
    } catch (e) {
      throw asProviderError(e, "cli");
    } finally {
      clearTimeout(timer);
      clearTimeout(hardTimer);
      req.signal?.removeEventListener("abort", onAbort);
      proc.kill();
    }
  }

  toolResultsMessage(results: { toolUseId: string; result: ToolResult }[]): StoredMessage {
    // Should not be called (executesToolsItself) — but keep history coherent if it is.
    const text = results
      .map((r) => {
        const body = flattenText(
          r.result.content.map((c) => (c.type === "json" ? { type: "text", text: JSON.stringify(c.value) } : c.type === "image" ? { type: "image" } : c)),
          { stripContext: false },
        );
        return `[${r.toolUseId}${r.result.isError ? " error" : ""}] ${body}`;
      })
      .join("\n");
    return { role: "user", content: [{ type: "text", text }], text, provider: this.id, model: null, createdAt: Date.now() };
  }

  userMessage(text: string, extra?: { images?: { mediaType: string; dataBase64: string }[]; contextBlock?: string }): StoredMessage {
    const blocks: unknown[] = [];
    const ctx = extra?.contextBlock?.trim();
    if (ctx) blocks.push({ type: "text", text: wrapContext(ctx) });
    for (const img of extra?.images ?? []) blocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.dataBase64 } });
    blocks.push({ type: "text", text: text.trim() ? text : "(empty message)" });
    return { role: "user", content: blocks, text, provider: this.id, model: null, createdAt: Date.now() };
  }

  async complete(opts: {
    model?: string;
    system?: string;
    prompt: string;
    jsonSchema?: Record<string, unknown>;
    maxTokens?: number;
    effort?: ProviderTurnRequest["effort"];
    signal?: AbortSignal;
  }): Promise<{ text: string; json?: unknown }> {
    if (!this.binaryAvailable()) {
      throw new ProviderError({ kind: "config", message: this.describe().detail ?? "claude binary not found" });
    }
    const flags = await this.flags();
    let prompt = opts.prompt;
    if (opts.jsonSchema) {
      prompt += `\n\nRespond with ONLY a JSON value matching this JSON Schema, no prose:\n${JSON.stringify(opts.jsonSchema)}`;
    }
    const args = [
      this.claudeBin,
      "-p",
      argvSafe(truncate(prompt, MAX_PROMPT_CHARS)),
      "--output-format",
      "json",
      "--permission-mode",
      "bypassPermissions",
      "--strict-mcp-config",
      // One-shot and tool-less: no built-in schemas in the request either.
      "--tools",
      "",
      "--disallowedTools",
      DISALLOWED_TOOLS,
    ];
    if (this.isolateUserConfig) args.push("--settings", CLI_ISOLATION_SETTINGS);
    args.push("--system-prompt", opts.system?.trim() ? opts.system : UTILITY_SYSTEM_PROMPT);
    // Utility calls are never resumed: keep their one-line sessions out of ~/.claude/projects.
    if (flags.has("--no-session-persistence")) args.push("--no-session-persistence");
    const model = opts.model || this.fastModel || this.model;
    if (model) args.push("--model", model);
    if (flags.has("--effort") && cliAcceptsEffort(model)) args.push("--effort", opts.effort ?? COMPLETE_EFFORT);

    let proc: CliProcess;
    try {
      proc = this.spawnFn(args, { cwd: this.cwd, env: this.childEnv() });
    } catch (e) {
      throw new ProviderError({ kind: "cli", message: `failed to start claude: ${(e as Error).message}`, cause: e });
    }
    const onAbort = () => proc.kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => proc.kill(), this.timeoutMs);
    try {
      const [out, err, code] = await Promise.all([readCapped(proc.stdout, COMPLETE_OUTPUT_CAP), readCapped(proc.stderr, STDERR_CAP), proc.exited]);
      if (opts.signal?.aborted) throw new ProviderError({ kind: "aborted", message: "request aborted" });
      let text = "";
      const parsed = extractFirstJson(out) as Record<string, unknown> | undefined;
      if (parsed && typeof parsed === "object" && typeof parsed.result === "string") text = parsed.result;
      else if (out.trim()) text = out.trim();
      if (!text && code !== 0) {
        throw new ProviderError({ kind: "cli", message: `claude CLI failed: ${err.trim().slice(0, 400) || `exit ${code}`}` });
      }
      if (parsed && typeof parsed === "object" && parsed.is_error === true && !text) {
        throw new ProviderError({ kind: "cli", message: `claude CLI returned an error result` });
      }
      return opts.jsonSchema ? { text, json: extractFirstJson(text) } : { text };
    } catch (e) {
      throw asProviderError(e, "cli");
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      proc.kill();
    }
  }
}
