// Anthropic API provider — spec §3. Streams `client.beta.messages.stream(...)` with prompt
// caching, server-side fallbacks, optional server tools (web_search / web_fetch) and
// strict client tools; maps every stream to provider-neutral ProviderStreamEvents.
//
// Thinking: on models with adaptive thinking (Opus 4.5+/5.x, Sonnet 4.6+, Fable) we send
// `thinking: {type: "adaptive", block_binding: {prefix_mismatch_behavior: "drop_block"}}`
// so a preserved-thinking block whose prefix changed (the daemon's sliding history
// window) is dropped by the server instead of failing the request. Depth is
// output_config.effort. Older models (Haiku 4.5) reject effort/adaptive → omitted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_FAST_MODEL, DEFAULT_MODEL, findModel } from "@jarvis/shared";
import type {
  Provider,
  ProviderStreamEvent,
  ProviderToolSpec,
  ProviderTurnRequest,
  StoredMessage,
  ToolResult,
  ToolResultContent,
} from "../types";
import { extractFirstJson, flattenText, textOnly, truncate, wrapContext } from "../util/text";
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

export { DEFAULT_MODEL, DEFAULT_FAST_MODEL };
export const DEFAULT_MAX_TOKENS = 16_000;
export const DEFAULT_FAST_MAX_TOKENS = 2_048;
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/**
 * Does this model accept `output_config.effort`, adaptive thinking and server-side
 * fallbacks? Catalog models answer from MODEL_CATALOG; for unknown ids the regex
 * fallback says true for Opus 4.5+, Opus/Sonnet 5.x, Sonnet 4.6+ and Fable, false for
 * Haiku 4.5 / Sonnet 4.5 and older (they 400 on `effort`).
 */
export function supportsEffort(model: string): boolean {
  // Catalog (@jarvis/shared models.ts) is authoritative; the regex covers unknown ids.
  const known = findModel(model);
  if (known) return known.supportsEffort;
  const m = model.toLowerCase();
  if (/fable/.test(m)) return true;
  const v = /claude-(opus|sonnet)-(\d+)(?:[-.](\d+))?/.exec(m);
  if (!v) return false;
  const family = v[1]!;
  const major = Number(v[2]);
  const minor = Number(v[3] ?? 0);
  if (major >= 5) return true;
  if (major === 4) return family === "opus" ? minor >= 5 : minor >= 6;
  return false;
}
/** Does the server-side refusal fallback (`fallbacks`) exist for this model? Never for Haiku. */
export function supportsFallbacks(model: string): boolean {
  const known = findModel(model);
  if (known) return known.supportsFallbacks;
  return supportsEffort(model) && !/haiku/i.test(model);
}
/**
 * Room added to a utility completion's `max_tokens` on models that think by default:
 * thinking counts toward the cap, so a cap sized for a two-line answer can be spent
 * before any text is written.
 */
export const THINKING_HEADROOM_TOKENS = 2_048;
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
      // Only a non-empty regular file counts: empty files / stray sub-directories left
      // behind by `ant` on logout must not flip provider selection to the API.
      const hasCredentialFile = fs
        .readdirSync(dir)
        .filter((f) => !f.startsWith("."))
        .some((f) => {
          try {
            const st = fs.statSync(path.join(dir, f));
            return st.isFile() && st.size > 0;
          } catch {
            return false;
          }
        });
      if (hasCredentialFile) return { available: true, source: "profile" };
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

/** The API rejects requests with more than this many strict tools (400). */
export const MAX_STRICT_TOOLS = 20;

/** Client tools (strict when eligible, capped at MAX_STRICT_TOOLS in registry order so
 *  the choice is deterministic and cache-stable) followed by any requested server tools. */
export function buildTools(tools: ProviderToolSpec[], serverTools: ProviderTurnRequest["serverTools"] = []): BetaToolUnion[] {
  let strictLeft = MAX_STRICT_TOOLS;
  const out: BetaToolUnion[] = tools.map((t) => {
    const input_schema = { ...t.inputSchema, type: "object" } as Anthropic.Beta.BetaTool.InputSchema;
    const tool: Anthropic.Beta.BetaTool = { name: t.name, description: t.description, input_schema };
    if (t.strict && strictLeft > 0) {
      tool.strict = true;
      strictLeft--;
    }
    return tool;
  });
  for (const s of serverTools) {
    if (s === "web_search") out.push({ type: "web_search_20260209", name: "web_search", max_uses: SERVER_TOOL_MAX_USES });
    else if (s === "web_fetch") out.push({ type: "web_fetch_20260209", name: "web_fetch", max_uses: SERVER_TOOL_MAX_USES });
  }
  return out;
}

const CONTEXT_BLOCK_RE = /^\s*<context>[\s\S]*?<\/context>\s*$/;

/** True for a user message made only of tool_result blocks (never a valid first message). */
function isToolResultOnly(m: StoredMessage): boolean {
  if (m.role !== "user" || !Array.isArray(m.content)) return false;
  const blocks = m.content as { type?: string }[];
  return blocks.length > 0 && blocks.every((b) => b.type === "tool_result");
}

/**
 * Convert stored history to API messages.
 *  - The window must start at a user message that is not tool_result-only: the
 *    host's `LIMIT n` can cut inside a tool round, which the API rejects.
 *  - The volatile `<context>` text block is kept only on the LAST user message;
 *    earlier copies carry stale times/approval codes and would also make the
 *    prefix unique per turn. Stripping is deterministic, so the prefix is stable.
 *  - Thinking blocks are replayed unchanged (never stripped client-side — the
 *    server drops what it cannot bind; see `thinking.block_binding`).
 *  - The last content block of the last message gets a cache breakpoint so the
 *    append-only history is cached across turns.
 */
export function prepareMessages(messages: StoredMessage[], _model: string): BetaMessageParam[] {
  const out: BetaMessageParam[] = [];
  let started = false;
  for (const m of messages) {
    if (!started) {
      if (m.role !== "user" || isToolResultOnly(m)) continue;
      started = true;
    }
    let content = m.content as string | BetaContentBlockParam[];
    if (content == null) continue;
    if (typeof content === "string") {
      if (!content.trim()) continue;
      out.push({ role: m.role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;
    if (content.length === 0) continue;
    out.push({ role: m.role, content: [...content] });
  }

  // Strip <context> blocks from every user message except the one that opened the current
  // turn. During a tool loop the newest `user` message is a tool_result carrier: counting
  // that as "the last user message" took the context away from the model mid-turn and
  // rewrote the turn's own prefix between rounds (a cache miss, and dropped thinking).
  let lastUser = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    const c = out[i]!.content;
    const toolResultsOnly = Array.isArray(c) && c.length > 0 && c.every((b) => b.type === "tool_result");
    if (out[i]!.role === "user" && !toolResultsOnly) { lastUser = i; break; }
  }
  for (let i = 0; i < out.length; i++) {
    const msg = out[i]!;
    if (i === lastUser || msg.role !== "user" || !Array.isArray(msg.content)) continue;
    const kept = msg.content.filter((b) => !(b.type === "text" && CONTEXT_BLOCK_RE.test(b.text)));
    msg.content = kept.length ? kept : [{ type: "text", text: "(empty message)" }];
  }

  // Cache breakpoint on the final block of the final message (history prefix is append-only).
  const last = out[out.length - 1];
  if (last && Array.isArray(last.content) && last.content.length) {
    const blocks = last.content as BetaContentBlockParam[];
    const tail = blocks[blocks.length - 1]!;
    if (tail.type !== "thinking" && tail.type !== "redacted_thinking") {
      blocks[blocks.length - 1] = { ...tail, cache_control: { type: "ephemeral" } } as BetaContentBlockParam;
    }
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
  if (ctx) blocks.push({ type: "text", text: wrapContext(ctx) });
  for (const img of extra?.images ?? []) {
    const media = normaliseImageMedia(img.mediaType);
    if (!media) continue;
    blocks.push({ type: "image", source: { type: "base64", media_type: media, data: img.dataBase64 } });
  }
  const body = text.trim() ? text : blocks.length ? "(see attached)" : "(empty message)";
  blocks.push({ type: "text", text: body });
  return blocks;
}

export function normaliseImageMedia(m: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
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
    };
    if (supportsEffort(model)) {
      params.output_config = { effort: req.effort ?? this.effort };
      params.thinking = { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } };
      params.betas = [THINKING_BINDING_BETA];
      // A declined request is retried server-side on the model Anthropic recommends —
      // except on Haiku, which has no server-side fallback.
      if (supportsFallbacks(model)) {
        params.betas.push(FALLBACK_BETA);
        params.fallbacks = "default";
      }
    }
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
    effort?: ProviderTurnRequest["effort"];
    signal?: AbortSignal;
  }): Promise<{ text: string; json?: unknown }> {
    const model = opts.model || this.fastModel;
    const thinks = supportsEffort(model);
    const base: BetaCreateParams = {
      model,
      max_tokens: (opts.maxTokens ?? DEFAULT_FAST_MAX_TOKENS) + (thinks ? THINKING_HEADROOM_TOKENS : 0),
      messages: [{ role: "user", content: opts.prompt }],
    };
    // Summaries, extraction and acks need speed, not deliberation.
    if (thinks) base.output_config = { effort: opts.effort ?? "low" };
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
        text = await run({ ...base, output_config: { ...base.output_config, format: { type: "json_schema", schema: opts.jsonSchema } } });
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
