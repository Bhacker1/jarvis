// Anthropic API provider — spec §3. Streams `client.beta.messages.stream(...)` with prompt
// caching, server-side fallbacks, optional server tools (web_search / web_fetch) and
// strict client tools; maps every stream to provider-neutral ProviderStreamEvents.
//
// Thinking: the `thinking` param is deliberately OMITTED (adaptive is the default on
// Opus 5.5 and the fast model ignores it). Depth is controlled by output_config.effort.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type {
  Provider,
  ProviderStreamEvent,
  ProviderToolSpec,
  ProviderTurnRequest,
  StoredMessage,
  ToolResult,
  ToolResultContent,
} from "../types";
import { extractFirstJson, flattenText, textOnly, truncate } from "../util/text";
import { ProviderError, asProviderError } from "./errors";

type BetaMessageParam = Anthropic.Beta.BetaMessageParam;
type BetaContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
type BetaTextBlockParam = Anthropic.Beta.BetaTextBlockParam;
type BetaToolUnion = Anthropic.Beta.BetaToolUnion;
type BetaToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;
type BetaMessage = Anthropic.Beta.BetaMessage;
type BetaStreamParams = Parameters<Anthropic["beta"]["messages"]["stream"]>[0];
type BetaStream = ReturnType<Anthropic["beta"]["messages"]["stream"]>;
type BetaCreateParams = Anthropic.Beta.MessageCreateParamsNonStreaming;

export const DEFAULT_MODEL = "claude-opus-5-5";
export const DEFAULT_FAST_MODEL = "claude-haiku-4-5";
export const DEFAULT_MAX_TOKENS = 16_000;
export const DEFAULT_FAST_MAX_TOKENS = 2_048;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const SERVER_TOOL_MAX_USES = 5;
/** Tool result text beyond this is truncated (spec: keep under ~20k chars). */
const TOOL_RESULT_MAX_CHARS = 60_000;

export interface AnthropicProviderOptions {
  /** Explicit key (e.g. the daemon's encrypted secret). Omitted → SDK default resolution. */
  apiKey?: string | null;
  /** Main agent model (settings `agent.model`). */
  model?: string;
  /** Utility model for complete() (settings `agent.fastModel`). */
  fastModel?: string;
  /** Default effort when the request does not specify one. */
  effort?: ProviderTurnRequest["effort"];
  /** Default max_tokens for stream(). */
  maxTokens?: number;
  baseURL?: string;
  /** Overrides for credential detection (tests). */
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  /** Inject a pre-built client (tests). */
  client?: Anthropic;
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------
export type CredentialSource = "apiKey" | "env:ANTHROPIC_API_KEY" | "env:ANTHROPIC_AUTH_TOKEN" | "profile";

/**
 * Mirror the SDK's resolution order closely enough to report readiness without a
 * network call: explicit key → ANTHROPIC_API_KEY → ANTHROPIC_AUTH_TOKEN → an
 * `ant auth login` profile under ~/.config/anthropic.
 */
export function detectAnthropicCredentials(opts: { apiKey?: string | null; env?: NodeJS.ProcessEnv; configDir?: string } = {}): {
  available: boolean;
  source: CredentialSource | null;
} {
  const env = opts.env ?? process.env;
  if (opts.apiKey && opts.apiKey.trim()) return { available: true, source: "apiKey" };
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim()) return { available: true, source: "env:ANTHROPIC_API_KEY" };
  if (env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_AUTH_TOKEN.trim()) return { available: true, source: "env:ANTHROPIC_AUTH_TOKEN" };
  const dir = opts.configDir ?? path.join(env.HOME || os.homedir(), ".config", "anthropic");
  try {
    if (fs.existsSync(dir)) {
      const entries = fs.readdirSync(dir).filter((f) => !f.startsWith("."));
      if (entries.length > 0) return { available: true, source: "profile" };
    }
  } catch {
    /* unreadable config dir → treat as absent */
  }
  return { available: false, source: null };
}

// ---------------------------------------------------------------------------
// Request shaping (pure, exported for tests)
// ---------------------------------------------------------------------------

/** Stable system blocks with a cache breakpoint on the last one. */
export function buildSystemBlocks(system: string[]): BetaTextBlockParam[] {
  const blocks = system.map((s) => s.trim()).filter(Boolean);
  if (blocks.length === 0) return [];
  return blocks.map((text, i) =>
    i === blocks.length - 1 ? { type: "text", text, cache_control: { type: "ephemeral" } } : { type: "text", text },
  );
}

/** Client tools (strict when eligible) followed by any requested server tools. */
export function buildTools(tools: ProviderToolSpec[], serverTools: ProviderTurnRequest["serverTools"] = []): BetaToolUnion[] {
  const out: BetaToolUnion[] = tools.map((t) => {
    const input_schema = { ...t.inputSchema, type: "object" } as Anthropic.Beta.BetaTool.InputSchema;
    const tool: Anthropic.Beta.BetaTool = { name: t.name, description: t.description, input_schema };
    if (t.strict) tool.strict = true;
    return tool;
  });
  for (const s of serverTools) {
    if (s === "web_search") out.push({ type: "web_search_20260209", name: "web_search", max_uses: SERVER_TOOL_MAX_USES });
    else if (s === "web_fetch") out.push({ type: "web_fetch_20260209", name: "web_fetch", max_uses: SERVER_TOOL_MAX_USES });
  }
  return out;
}

const THINKING_TYPES = new Set(["thinking", "redacted_thinking"]);

/**
 * Convert stored history to API messages. Preserved-thinking rule: an assistant message
 * produced by a *different* model has its thinking blocks stripped (they would be
 * rejected or silently dropped); same-model history is replayed byte-for-byte.
 * Assistant messages left empty after stripping are dropped.
 */
export function prepareMessages(messages: StoredMessage[], model: string): BetaMessageParam[] {
  const out: BetaMessageParam[] = [];
  for (const m of messages) {
    let content = m.content as string | BetaContentBlockParam[];
    if (content == null) continue;
    if (typeof content === "string") {
      if (!content.trim()) continue;
      out.push({ role: m.role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (m.role === "assistant" && m.model && m.model !== model) {
      content = content.filter((b) => !THINKING_TYPES.has((b as { type?: string }).type ?? ""));
    }
    if (content.length === 0) continue;
    out.push({ role: m.role, content });
  }
  return out;
}

/** Map one ToolResult to the API block, truncating oversized text. */
export function toolResultBlock(toolUseId: string, result: ToolResult): BetaToolResultBlockParam {
  const blocks: Array<Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam> = [];
  for (const c of result.content ?? []) blocks.push(...toolContentToBlocks(c));
  if (blocks.length === 0) blocks.push({ type: "text", text: result.isError ? "(tool failed with no output)" : "(no output)" });
  const block: BetaToolResultBlockParam = { type: "tool_result", tool_use_id: toolUseId, content: blocks };
  if (result.isError) block.is_error = true;
  return block;
}

function toolContentToBlocks(c: ToolResultContent): Array<Anthropic.Beta.BetaTextBlockParam | Anthropic.Beta.BetaImageBlockParam> {
  switch (c.type) {
    case "text":
      return c.text.trim() ? [{ type: "text", text: truncate(c.text, TOOL_RESULT_MAX_CHARS) }] : [];
    case "image":
      return [{ type: "image", source: { type: "base64", media_type: c.mediaType, data: c.dataBase64 } }];
    case "json": {
      let text: string;
      try {
        text = JSON.stringify(c.value, null, 2) ?? "null";
      } catch {
        text = String(c.value);
      }
      return [{ type: "text", text: truncate(text, TOOL_RESULT_MAX_CHARS) }];
    }
    default:
      return [];
  }
}

/** Build the user turn: optional <context> block first, then images, then the text. */
export function buildUserContent(
  text: string,
  extra?: { images?: { mediaType: string; dataBase64: string }[]; contextBlock?: string },
): BetaContentBlockParam[] {
  const blocks: BetaContentBlockParam[] = [];
  const ctx = extra?.contextBlock?.trim();
  if (ctx) blocks.push({ type: "text", text: `<context>\n${ctx}\n</context>` });
  for (const img of extra?.images ?? []) {
    const media = normaliseImageMedia(img.mediaType);
    if (!media) continue;
    blocks.push({ type: "image", source: { type: "base64", media_type: media, data: img.dataBase64 } });
  }
  const body = text.trim() ? text : blocks.length ? "(see attached)" : "(empty message)";
  blocks.push({ type: "text", text: body });
  return blocks;
}

function normaliseImageMedia(m: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const t = m.toLowerCase();
  if (t === "image/jpg") return "image/jpeg";
  if (t === "image/png" || t === "image/jpeg" || t === "image/gif" || t === "image/webp") return t;
  return null;
}

/** Map SDK errors to the typed chain: Authentication → RateLimit → APIError(status) → Connection. */
export function mapAnthropicError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e instanceof Anthropic.APIUserAbortError) return new ProviderError({ kind: "aborted", message: "request aborted", cause: e });
  if (e instanceof Anthropic.AuthenticationError) {
    return new ProviderError({
      kind: "auth",
      status: 401,
      message: "Anthropic rejected the credentials. Paste a valid API key in Settings → Provider, or run `ant auth login`.",
      cause: e,
    });
  }
  if (e instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError({ kind: "auth", status: 403, message: `Anthropic denied access: ${e.message}`, cause: e });
  }
  if (e instanceof Anthropic.RateLimitError) {
    return new ProviderError({ kind: "rate_limit", status: 429, retryable: true, message: "Anthropic rate limit reached; retry shortly.", cause: e });
  }
  if (e instanceof Anthropic.APIConnectionError) {
    const timeout = e instanceof Anthropic.APIConnectionTimeoutError;
    return new ProviderError({
      kind: "connection",
      retryable: true,
      message: timeout ? "Anthropic request timed out." : `Could not reach the Anthropic API: ${e.message}`,
      cause: e,
    });
  }
  if (e instanceof Anthropic.APIError) {
    const status = typeof e.status === "number" ? e.status : undefined;
    const retryable = status === undefined ? false : status >= 500 || status === 408 || status === 409;
    return new ProviderError({ kind: "api", status, retryable, message: `Anthropic API error${status ? ` ${status}` : ""}: ${e.message}`, cause: e });
  }
  return asProviderError(e);
}

function usageOf(msg: BetaMessage) {
  const u = msg.usage;
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------
export class AnthropicProvider implements Provider {
  readonly id = "anthropic" as const;
  readonly model: string;
  readonly fastModel: string;
  private readonly apiKey: string | null;
  private readonly effort: ProviderTurnRequest["effort"];
  private readonly maxTokens: number;
  private readonly baseURL?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly configDir?: string;
  private _client: Anthropic | null;

  constructor(opts: AnthropicProviderOptions = {}) {
    this.apiKey = opts.apiKey?.trim() || null;
    this.model = opts.model || DEFAULT_MODEL;
    this.fastModel = opts.fastModel || DEFAULT_FAST_MODEL;
    this.effort = opts.effort ?? "medium";
    this.maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.baseURL = opts.baseURL;
    this.env = opts.env ?? process.env;
    this.configDir = opts.configDir;
    this._client = opts.client ?? null;
  }

  /** Lazily built so describe() never needs credentials. */
  private get client(): Anthropic {
    if (!this._client) {
      const init: ConstructorParameters<typeof Anthropic>[0] = { maxRetries: 2 };
      if (this.apiKey) init.apiKey = this.apiKey;
      if (this.baseURL) init.baseURL = this.baseURL;
      this._client = new Anthropic(init);
    }
    return this._client;
  }

  describe() {
    const creds = detectAnthropicCredentials({ apiKey: this.apiKey, env: this.env, configDir: this.configDir });
    if (!creds.available) {
      return {
        label: "Anthropic API",
        model: this.model,
        ready: false,
        detail:
          "No Anthropic credentials. Paste an API key in Settings → Provider (stored encrypted as anthropic.apiKey), set ANTHROPIC_API_KEY, or run `ant auth login`.",
      };
    }
    const via =
      creds.source === "apiKey"
        ? "stored API key"
        : creds.source === "profile"
          ? "ant auth profile"
          : (creds.source ?? "").replace("env:", "env ");
    return { label: "Anthropic API", model: this.model, ready: true, detail: `Using ${via}; fast model ${this.fastModel}.` };
  }

  async *stream(req: ProviderTurnRequest): AsyncIterable<ProviderStreamEvent> {
    const model = req.model || this.model;
    const params: BetaStreamParams = {
      model,
      max_tokens: req.maxTokens ?? this.maxTokens,
      system: buildSystemBlocks(req.system),
      messages: prepareMessages(req.messages, model),
      output_config: { effort: req.effort ?? this.effort },
      betas: [FALLBACK_BETA],
      fallbacks: "default",
    };
    const tools = buildTools(req.tools, req.serverTools);
    if (tools.length) params.tools = tools;
    if (params.messages.length === 0) {
      throw new ProviderError({ kind: "api", message: "cannot start a turn with no messages" });
    }

    let stream: BetaStream;
    try {
      stream = this.client.beta.messages.stream(params, req.signal ? { signal: req.signal } : undefined);
    } catch (e) {
      throw mapAnthropicError(e);
    }

    let final: BetaMessage;
    try {
      for await (const ev of stream) {
        if (ev.type !== "content_block_delta") continue;
        const d = ev.delta;
        if (d.type === "text_delta" && d.text) yield { type: "text_delta", text: d.text };
        else if (d.type === "thinking_delta" && d.thinking) yield { type: "thinking_delta", text: d.thinking };
      }
      final = await stream.finalMessage();
    } catch (e) {
      throw mapAnthropicError(e);
    }

    // Tool uses come from the final (fully accumulated) message so inputs are complete JSON.
    // A refused turn never yields tool_use — the loop must not run tools after a refusal.
    if (final.stop_reason !== "refusal") {
      for (const block of final.content) {
        if (block.type === "tool_use") yield { type: "tool_use", id: block.id, name: block.name, input: block.input };
      }
    }

    const end: Extract<ProviderStreamEvent, { type: "message_end" }> = {
      type: "message_end",
      stopReason: final.stop_reason ?? "end_turn",
      content: final.content,
      usage: usageOf(final),
    };
    if (final.stop_reason === "refusal") {
      end.refusal = { category: final.stop_details?.category ?? null, explanation: final.stop_details?.explanation ?? null };
    }
    // pause_turn: the loop appends this content as the assistant turn and calls stream() again.
    yield end;
  }

  toolResultsMessage(results: { toolUseId: string; result: ToolResult }[]): StoredMessage {
    const content: BetaToolResultBlockParam[] = results.map((r) => toolResultBlock(r.toolUseId, r.result));
    return {
      role: "user",
      content,
      text: flattenText(content, { stripContext: false, maxChars: 4_000 }),
      provider: this.id,
      model: null,
      createdAt: Date.now(),
    };
  }

  userMessage(text: string, extra?: { images?: { mediaType: string; dataBase64: string }[]; contextBlock?: string }): StoredMessage {
    return {
      role: "user",
      content: buildUserContent(text, extra),
      text,
      provider: this.id,
      model: null,
      createdAt: Date.now(),
    };
  }

  async complete(opts: {
    model?: string;
    system?: string;
    prompt: string;
    jsonSchema?: Record<string, unknown>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<{ text: string; json?: unknown }> {
    const model = opts.model || this.fastModel;
    const base: BetaCreateParams = {
      model,
      max_tokens: opts.maxTokens ?? DEFAULT_FAST_MAX_TOKENS,
      messages: [{ role: "user", content: opts.prompt }],
    };
    if (opts.system?.trim()) base.system = opts.system;
    const reqOpts = opts.signal ? { signal: opts.signal } : undefined;

    const run = async (params: BetaCreateParams) => {
      const msg = await this.client.beta.messages.create(params, reqOpts);
      return textOnly(msg.content);
    };

    try {
      if (!opts.jsonSchema) {
        const text = await run(base);
        return { text };
      }
      let text: string;
      try {
        text = await run({ ...base, output_config: { format: { type: "json_schema", schema: opts.jsonSchema } } });
      } catch (e) {
        // Structured output unsupported for this model/schema → ask for JSON in the prompt.
        if (!(e instanceof Anthropic.BadRequestError)) throw e;
        const instruction = `\n\nRespond with ONLY a JSON value matching this JSON Schema, no prose:\n${JSON.stringify(opts.jsonSchema)}`;
        text = await run({ ...base, messages: [{ role: "user", content: opts.prompt + instruction }] });
      }
      return { text, json: extractFirstJson(text) };
    } catch (e) {
      throw mapAnthropicError(e);
    }
  }
}
