// Claude Code CLI provider — spec §3 fallback. Uses the user's logged-in `claude` binary
// (subscription auth, no API key). Registry tools reach the model through the MCP bridge
// (`--mcp-config`), so the CLI executes them itself: `executesToolsItself = true` and the
// agent loop must treat tool_use events as informational only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Provider, ProviderStreamEvent, ProviderTurnRequest, StoredMessage, ToolResult } from "../types";
import { extractFirstJson, flattenText, truncate } from "../util/text";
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

// ---------------------------------------------------------------------------
// Subprocess abstraction (injectable for tests)
// ---------------------------------------------------------------------------
export interface CliProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}
export type SpawnFn = (cmd: string[], opts: { cwd?: string; env?: Record<string, string | undefined> }) => CliProcess;

const bunSpawn: SpawnFn = (cmd, opts) => {
  const proc = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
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
  /** Pass `--model` through when set (CLI alias such as "opus" / "sonnet"). */
  model?: string;
  timeoutMs?: number;
  spawn?: SpawnFn;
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

/** Per-turn knobs the agent host passes alongside a stream request. */
export interface CliStreamOptions {
  /** Key for the CLI session map (the conversation id). */
  conversationKey?: string;
  /** Start a new CLI session: never `--resume`, never replay history (pulse turns). */
  freshSession?: boolean;
  /** `--model` for this turn only (e.g. the pulse model). Default: the provider's model / CLI default. */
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
  | {
      kind: "result";
      subtype: string;
      isError: boolean;
      text: string;
      sessionId: string | null;
      usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    }
  | { kind: "other"; type: string };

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
  private readonly timeoutMs: number;
  private readonly spawnFn: SpawnFn;
  private readonly fileExists: (p: string) => boolean;
  private readonly sessions = new Map<string, string>();
  readonly deferTools: boolean;
  readonly isolateUserConfig: boolean;

  constructor(opts: ClaudeCliProviderOptions = {}) {
    this.claudeBin = opts.claudeBin || DEFAULT_CLAUDE_BIN;
    this.mcpConfigPath = opts.mcpConfigPath;
    this.cwd = opts.cwd;
    this.model = opts.model;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.spawnFn = opts.spawn ?? bunSpawn;
    this.fileExists = opts.fileExists ?? ((p) => fs.existsSync(p));
    this.deferTools = opts.deferTools ?? true;
    this.isolateUserConfig = opts.isolateUserConfig ?? true;
  }

  /** Env for every CLI child: isolation + native tool search, never overriding an explicit value. */
  private childEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...process.env, ...extra };
    if (this.isolateUserConfig && env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === undefined) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    if (this.deferTools && this.mcpConfigPath && env.ENABLE_TOOL_SEARCH === undefined) env.ENABLE_TOOL_SEARCH = "true";
    return env;
  }

  /** CLI session id remembered for a conversation key (enables `--resume`). */
  getSessionId(conversationKey: string): string | undefined {
    return this.sessions.get(conversationKey);
  }
  setSessionId(conversationKey: string, sessionId: string | null): void {
    if (sessionId) this.sessions.set(conversationKey, sessionId);
    else this.sessions.delete(conversationKey);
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

  /** Build the argv for one turn (exported via method for tests). */
  buildStreamArgs(prompt: string, system: string[], resumeId?: string, extra: Pick<CliStreamOptions, "model" | "autocompactTokens"> = {}): string[] {
    // With the MCP bridge, ToolSearch is the only built-in: it is what lets the CLI defer the
    // bridge's non-core tools (it refuses to defer when no search tool is available).
    const builtins = this.deferTools && this.mcpConfigPath ? TOOL_SEARCH_TOOL : "";
    const args = [
      this.claudeBin,
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "bypassPermissions",
      "--strict-mcp-config",
      "--tools",
      builtins,
      "--disallowedTools",
      DISALLOWED_TOOLS,
    ];
    if (this.isolateUserConfig) args.push("--settings", CLI_ISOLATION_SETTINGS);
    // Replace (not append to) Claude Code's coding-agent prompt so it does not compete with the persona.
    const sys = system.map((s) => s.trim()).filter(Boolean).join("\n\n");
    if (sys) args.push("--system-prompt", sys);
    if (this.mcpConfigPath) args.push("--mcp-config", this.mcpConfigPath);
    const model = extra.model || this.model;
    if (model) args.push("--model", model);
    const compactAt = clampAutocompact(extra.autocompactTokens);
    if (compactAt) args.push("--autocompact", String(compactAt));
    if (resumeId) args.push("--resume", resumeId);
    return args;
  }

  async *stream(req: ProviderTurnRequest, opts: CliStreamOptions = {}): AsyncIterable<ProviderStreamEvent> {
    if (!this.binaryAvailable()) {
      throw new ProviderError({ kind: "config", message: this.describe().detail ?? "claude binary not found" });
    }
    const key = opts.conversationKey ?? deriveConversationKey(req.messages);
    // A fresh session never resumes and never replays earlier turns (pulse turns).
    const resumeId = opts.freshSession ? undefined : this.sessions.get(key);

    // Prompt = the latest user message (with its <context> block). Without a session to
    // resume, prepend the earlier history so the CLI is not amnesiac.
    const last = req.messages[req.messages.length - 1];
    if (!last) throw new ProviderError({ kind: "api", message: "cannot start a turn with no messages" });
    let prompt = flattenText(last.content, { stripContext: false, toolUse: true, toolResults: true }) || "(empty message)";
    if (!resumeId && !opts.freshSession && req.messages.length > 1) {
      const history = renderHistory(req.messages.slice(0, -1));
      if (history) prompt = `Earlier in this conversation:\n\n${history}\n\n---\nLatest message:\n${prompt}`;
    }
    prompt = truncate(prompt, MAX_PROMPT_CHARS);

    const args = this.buildStreamArgs(prompt, req.system, resumeId, { model: opts.model, autocompactTokens: opts.autocompactTokens });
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
            if (line.sessionId) this.sessions.set(key, line.sessionId);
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
              yield { type: "text_delta", text: b.text };
            }
            for (const t of line.toolUses) yield { type: "tool_use", id: t.id, name: t.name, input: t.input };
            break;
          case "result":
            result = line;
            if (line.sessionId) this.sessions.set(key, line.sessionId);
            break;
          default:
            break;
        }
      }
      const exitCode = await proc.exited;
      const stderr = await stderrP;

      if (req.signal?.aborted) throw new ProviderError({ kind: "aborted", message: "request aborted" });

      if (!sawText && result?.text) {
        blocks.push({ type: "text", text: result.text });
        yield { type: "text_delta", text: result.text };
        sawText = true;
      }
      if (!sawText && (exitCode !== 0 || result?.isError)) {
        const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400) || result?.text || `claude exited ${exitCode}`;
        if (/resume|session/i.test(detail) && resumeId) this.sessions.delete(key); // stale session → next turn starts fresh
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
    if (ctx) blocks.push({ type: "text", text: `<context>\n${ctx}\n</context>` });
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
    signal?: AbortSignal;
  }): Promise<{ text: string; json?: unknown }> {
    if (!this.binaryAvailable()) {
      throw new ProviderError({ kind: "config", message: this.describe().detail ?? "claude binary not found" });
    }
    let prompt = opts.prompt;
    if (opts.jsonSchema) {
      prompt += `\n\nRespond with ONLY a JSON value matching this JSON Schema, no prose:\n${JSON.stringify(opts.jsonSchema)}`;
    }
    const args = [
      this.claudeBin,
      "-p",
      truncate(prompt, MAX_PROMPT_CHARS),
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
    if (opts.system?.trim()) args.push("--system-prompt", opts.system);
    const model = opts.model ?? this.model;
    if (model) args.push("--model", model);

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
