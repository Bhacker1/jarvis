// Scripted Provider for deterministic tests of the agent loop (spec §3 mock.ts).
// Each stream() call consumes the next scripted response; the test inspects
// `requests` to assert what the loop sent (system blocks, messages, tools).
import type {
  Provider,
  ProviderId,
  ProviderStreamEvent,
  ProviderTurnRequest,
  StoredMessage,
  ToolResult,
  ToolResultContent,
} from "../types";
import { shortId } from "../util/ids";

export interface ScriptedToolUse {
  /** Defaults to a random id. */
  id?: string;
  name: string;
  input: unknown;
}

export interface ScriptedResponse {
  /** Assistant text, streamed as text_delta chunks. */
  text?: string;
  /** Streamed as thinking_delta. Also persisted as a thinking block. */
  thinking?: string;
  toolUses?: ScriptedToolUse[];
  /** Defaults to "tool_use" when toolUses is non-empty, else "end_turn". */
  stopReason?: "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause_turn" | "stop_sequence" | string;
  usage?: Partial<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }>;
  refusal?: { category?: string | null; explanation?: string | null };
  /** Throw this instead of producing a response (simulates API failure). */
  throwError?: Error;
  /** Split text into chunks of this many chars (default 24) to exercise streaming. */
  chunkSize?: number;
  /** Await this many ms between events (default 0) — useful for cancellation tests. */
  delayMs?: number;
}

export type ScriptEntry = ScriptedResponse | ((req: ProviderTurnRequest, index: number) => ScriptedResponse);

export interface MockProviderOptions {
  script?: ScriptEntry[];
  /** When the queue runs dry, keep replaying the last entry instead of throwing. */
  loopLast?: boolean;
  model?: string;
  /** Simulates a provider (claude-cli) that runs tools on its own; the loop must not execute them. */
  executesToolsItself?: boolean;
  /** Scripted answers for complete(); default returns `{text:"{}", json:{}}`. */
  completions?: { text: string; json?: unknown }[];
}

export class MockProvider implements Provider {
  readonly id: ProviderId = "mock";
  readonly executesToolsItself?: boolean;
  /** Every request the loop made, in order. */
  readonly requests: ProviderTurnRequest[] = [];
  readonly completeCalls: Parameters<Provider["complete"]>[0][] = [];
  private readonly queue: ScriptEntry[];
  private readonly loopLast: boolean;
  private readonly model: string;
  private readonly completions: { text: string; json?: unknown }[];
  private callIndex = 0;

  constructor(opts: MockProviderOptions = {}) {
    this.queue = [...(opts.script ?? [])];
    this.loopLast = opts.loopLast ?? false;
    this.model = opts.model ?? "mock-1";
    this.completions = [...(opts.completions ?? [])];
    if (opts.executesToolsItself) this.executesToolsItself = true;
  }

  /** Append more scripted responses. */
  enqueue(...entries: ScriptEntry[]): this {
    this.queue.push(...entries);
    return this;
  }

  get remaining(): number {
    return this.queue.length;
  }

  describe() {
    return { label: "Mock provider", model: this.model, ready: true, detail: `${this.queue.length} scripted response(s) queued` };
  }

  async *stream(req: ProviderTurnRequest): AsyncIterable<ProviderStreamEvent> {
    // Snapshot: the loop mutates its messages array after this call.
    this.requests.push({ ...req, system: [...req.system], messages: [...req.messages], tools: [...req.tools] });
    const index = this.callIndex++;
    const entry = this.dequeue(index);
    if (!entry) {
      throw new Error(`MockProvider: no scripted response left for request #${index + 1}`);
    }
    const scripted = typeof entry === "function" ? entry(req, index) : entry;
    const delay = scripted.delayMs ?? 0;
    const tick = async () => {
      throwIfAborted(req.signal);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      throwIfAborted(req.signal);
    };

    await tick();
    if (scripted.throwError) throw scripted.throwError;

    const content: Record<string, unknown>[] = [];

    if (scripted.thinking) {
      yield { type: "thinking_delta", text: scripted.thinking };
      content.push({ type: "thinking", thinking: scripted.thinking, signature: "mock" });
      await tick();
    }

    if (scripted.text) {
      const size = Math.max(1, scripted.chunkSize ?? 24);
      for (let i = 0; i < scripted.text.length; i += size) {
        yield { type: "text_delta", text: scripted.text.slice(i, i + size) };
        await tick();
      }
      content.push({ type: "text", text: scripted.text });
    }

    const toolUses = scripted.toolUses ?? [];
    for (const tu of toolUses) {
      const id = tu.id ?? `toolu_${shortId(12)}`;
      yield { type: "tool_use", id, name: tu.name, input: tu.input };
      content.push({ type: "tool_use", id, name: tu.name, input: tu.input });
      await tick();
    }

    const stopReason = scripted.stopReason ?? (toolUses.length ? "tool_use" : "end_turn");
    const outputTokens = scripted.usage?.outputTokens ?? Math.ceil(((scripted.text?.length ?? 0) + JSON.stringify(toolUses).length) / 4);
    yield {
      type: "message_end",
      stopReason,
      content,
      usage: {
        inputTokens: scripted.usage?.inputTokens ?? estimateInputTokens(req),
        outputTokens,
        cacheReadTokens: scripted.usage?.cacheReadTokens ?? 0,
        cacheWriteTokens: scripted.usage?.cacheWriteTokens ?? 0,
      },
      ...(scripted.refusal ? { refusal: scripted.refusal } : {}),
    };
  }

  toolResultsMessage(results: { toolUseId: string; result: ToolResult }[]): StoredMessage {
    const content = results.map(({ toolUseId, result }) => ({
      type: "tool_result",
      tool_use_id: toolUseId,
      content: result.content.map(toNativeBlock),
      ...(result.isError ? { is_error: true } : {}),
    }));
    const text = results
      .map(({ toolUseId, result }) => `[${toolUseId}${result.isError ? " error" : ""}] ${flattenContent(result.content)}`)
      .join("\n");
    return { role: "user", content, text, provider: this.id, model: this.model, createdAt: Date.now() };
  }

  userMessage(text: string, extra?: { images?: { mediaType: string; dataBase64: string }[]; contextBlock?: string }): StoredMessage {
    const content: Record<string, unknown>[] = [];
    if (extra?.contextBlock) content.push({ type: "text", text: extra.contextBlock });
    for (const img of extra?.images ?? []) {
      content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.dataBase64 } });
    }
    content.push({ type: "text", text });
    return { role: "user", content, text, provider: this.id, model: this.model, createdAt: Date.now() };
  }

  async complete(opts: Parameters<Provider["complete"]>[0]): Promise<{ text: string; json?: unknown }> {
    this.completeCalls.push(opts);
    throwIfAborted(opts.signal);
    const next = this.completions.shift();
    if (next) return next;
    return { text: "{}", json: {} };
  }

  private dequeue(index: number): ScriptEntry | undefined {
    if (this.queue.length === 0) return undefined;
    if (this.queue.length === 1 && this.loopLast) return this.queue[0];
    void index;
    return this.queue.shift();
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    throw err;
  }
}

function estimateInputTokens(req: ProviderTurnRequest): number {
  let chars = req.system.join("").length;
  for (const m of req.messages) chars += m.text?.length ?? 0;
  return Math.ceil(chars / 4);
}

function toNativeBlock(c: ToolResultContent): Record<string, unknown> {
  switch (c.type) {
    case "text":
      return { type: "text", text: c.text };
    case "image":
      return { type: "image", source: { type: "base64", media_type: c.mediaType, data: c.dataBase64 } };
    case "json":
      return { type: "text", text: safeJson(c.value) };
  }
}

function flattenContent(content: ToolResultContent[]): string {
  return content
    .map((c) => (c.type === "text" ? c.text : c.type === "json" ? safeJson(c.value) : `[image ${c.mediaType}]`))
    .join("\n");
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "null";
  } catch {
    return String(v);
  }
}
