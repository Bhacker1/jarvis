// The agent loop (spec §4). Provider-agnostic; no daemon imports.
//
//   runTurn():
//     1. system blocks (stable) + <context> block (volatile, top of user turn)
//     2. provider.stream() until the model stops asking for tools
//        - tool_use blocks → policy → auto run / ask (approval) / deny
//        - all results of one round go back in ONE user message
//        - end_turn → done; pause_turn → continue; max_tokens → retry once
//          with doubled budget (cap 64k); refusal → surface, run nothing;
//          error/max_turns (CLI provider) → failed
//        - a thrown ProviderError with retryable=true is retried once per turn,
//          but only while nothing has been emitted to the user yet
//        - any terminal path that persists tool_use blocks also persists a
//          matching tool_result message so the transcript stays replayable
//     3. every tool call is audited via opts.audit
//     4. returns final text + the messages the host must persist
import type {
  Actor,
  Approval,
  PolicyDecision,
  Provider,
  ProviderStreamEvent,
  ProviderToolSpec,
  StoredMessage,
  Tool,
  ToolCallRecord,
  ToolContext,
  ToolResult,
  ToolResultContent,
  TurnContext,
  TurnEvent,
} from "../types";
import { DEFAULT_APPROVAL_TIMEOUT_MS, type ApprovalBroker } from "../approvals";
import { effectDescription, resolveDecision } from "../policy";
import { buildSystemBlocks, renderContextBlock } from "../persona";
import { ToolRegistry } from "../registry";
import { prefixedId, shortId } from "../util/ids";
import { isProviderError } from "../provider/errors";

export const DEFAULT_MAX_ITERATIONS = 40;
/** Thinking counts against max_tokens on current models, so match the provider's 16k default. */
export const DEFAULT_MAX_TOKENS = 16_000;
export const MAX_TOKENS_CAP = 64_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
/** Pause before the single retry of a retryable provider error. */
export const DEFAULT_PROVIDER_RETRY_DELAY_MS = 1_000;
/** Text content handed back to the model is clipped beyond this many chars. */
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 30_000;

export interface TurnPolicy {
  /** Per-tool overrides (settings `policy.<toolName>`). */
  overrides?: Record<string, PolicyDecision | undefined> | null;
  /** Shell allowlist regex sources (settings `shell.allow`). */
  shellAllowlist?: readonly string[] | null;
  /**
   * Trust lookup for a tool's connector. Return `false` to raise auto→ask
   * (MCP servers not yet trusted). Default: everything trusted.
   */
  isConnectorTrusted?: (connectorId: string | undefined, tool: Tool) => boolean;
  /** How long an approval waits before it expires. Default 30 min. */
  approvalTimeoutMs?: number;
}

export interface TurnInput {
  text: string;
  images?: { mediaType: string; dataBase64: string }[];
}

/** Everything a Tool needs from the host, minus what the loop fills in itself. */
export type HostToolContext = Omit<ToolContext, "actor" | "channel" | "signal" | "callTool">;

export interface RunTurnOptions {
  /** Conversation id + prior messages (oldest first). The new user message is appended by the loop. */
  conversation: { id: string; messages: readonly StoredMessage[] };
  /** The user's message; null/undefined re-prompts the model on the existing history (used by hosts after restoring). */
  input?: TurnInput | null;
  /** The registry (preferred) or a plain list of tools. */
  tools: ToolRegistry | readonly Tool[];
  policy?: TurnPolicy;
  provider: Provider;
  model: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
  /** Volatile per-turn context; rendered into the user turn. */
  context: TurnContext;
  /** Pre-built stable system blocks. If omitted, built from persona + registry guidance. */
  systemBlocks?: string[];
  /** Used only when systemBlocks is omitted. */
  persona?: { voiceEnabled?: boolean; extraGuidance?: string };
  /**
   * Restrict the system prompt's connector guidance to these connectors (used when the
   * provider defers the other connectors' tools: their guidance travels with the tool).
   * Omitted = every connector that contributes a tool.
   */
  guidanceConnectorIds?: readonly string[];
  onEvent?: (event: TurnEvent) => void;
  approvals: ApprovalBroker;
  /** Audit sink for every tool call (persist into `tool_calls`). */
  audit?: (record: ToolCallRecord) => void | Promise<void>;
  /** Host services for tools (secrets, settings, emit, log, dataDir). */
  toolContext: HostToolContext;
  actor?: Actor;
  turnId?: string;
  /** Max model rounds that execute tools. Default 40. */
  maxIterations?: number;
  /** Per-tool execution timeout. Default 5 min. */
  toolTimeoutMs?: number;
  maxToolResultChars?: number;
  serverTools?: ("web_search" | "web_fetch")[];
  signal?: AbortSignal;
  now?: () => number;
  /** Delay before retrying a retryable provider error. Default 1s (tests pass 0). */
  providerRetryDelayMs?: number;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface RunTurnResult {
  status: "succeeded" | "failed" | "cancelled" | "refused";
  turnId: string;
  /** Final assistant text: the last assistant message's text, or all text joined when the last is empty. */
  text: string;
  /** Every assistant text segment from this turn, in order. */
  textSegments: string[];
  /** New messages (user, assistant, tool results) to persist after the existing history. */
  messagesToPersist: StoredMessage[];
  usage: TurnUsage;
  /** Model rounds that executed tools. */
  iterations: number;
  toolCalls: ToolCallRecord[];
  error?: string;
  refusal?: { category?: string | null; explanation?: string | null };
  /** Context size (input + cache tokens) of the turn's first model call, when known. */
  firstCallContextTokens?: number;
}

interface ToolUseBlock {
  id: string;
  name: string;
  input: unknown;
}

/** Run one agent turn. Never throws for model/tool failures — see result.status. */
export async function runTurn(opts: RunTurnOptions): Promise<RunTurnResult> {
  const now = opts.now ?? (() => Date.now());
  const turnId = opts.turnId ?? prefixedId("turn", now());
  const actor: Actor = opts.actor ?? { kind: "agent", conversationId: opts.conversation.id, turnId };
  const registry = toRegistry(opts.tools);
  // A plain Tool[] means the host already chose exactly which tools this turn
  // gets (e.g. the pulse engine passing its hidden `stay_quiet`); `hidden` only
  // means "hidden from the main agent", so honour it just for a shared registry.
  const visibleOnly = opts.tools instanceof ToolRegistry;
  const emit = safeEmitter(opts.onEvent);
  const signal = opts.signal;
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const executesToolsItself = (opts.provider as { executesToolsItself?: boolean }).executesToolsItself === true;

  const systemBlocks =
    opts.systemBlocks ??
    buildSystemBlocks({
      address: opts.context.userAddress,
      toolGuidance: registry.guidance({ visibleOnly, ...(opts.guidanceConnectorIds ? { connectorIds: opts.guidanceConnectorIds } : {}) }),
      voiceEnabled: opts.persona?.voiceEnabled,
      extraGuidance: opts.persona?.extraGuidance,
    });
  const specs: ProviderToolSpec[] = registry.toProviderSpecs({ visibleOnly });

  const messages: StoredMessage[] = [...opts.conversation.messages];
  const messagesToPersist: StoredMessage[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const textSegments: string[] = [];
  const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  if (opts.input) {
    const userMsg = opts.provider.userMessage(opts.input.text, {
      images: opts.input.images,
      contextBlock: renderContextBlock(opts.context),
    });
    messages.push(userMsg);
    messagesToPersist.push(userMsg);
  }

  const runner = new ToolRunner({
    registry,
    policy: opts.policy ?? {},
    approvals: opts.approvals,
    actor,
    channel: opts.context.channel,
    hostCtx: opts.toolContext,
    emit,
    audit: opts.audit,
    signal,
    now,
    toolTimeoutMs: opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    maxToolResultChars: opts.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS,
    onRecord: (r) => toolCalls.push(r),
  });

  let maxTokens = opts.maxTokens ?? DEFAULT_MAX_TOKENS;
  let firstCallContextTokens: number | undefined;
  let retriedMaxTokens = false;
  let retriedProviderError = false;
  /** Set once anything user-visible (text, thinking, tool use) has been emitted this turn. */
  let emittedOutput = false;
  let iterations = 0;

  const finish = (
    status: RunTurnResult["status"],
    extra: { error?: string; refusal?: RunTurnResult["refusal"] } = {},
  ): RunTurnResult => {
    const text = finalText(textSegments);
    if ((status === "succeeded" || status === "refused") && text) emit({ type: "assistant_message", text });
    if (extra.error) emit({ type: "error", message: extra.error });
    emit({ type: "turn_end", status });
    return {
      status,
      turnId,
      text,
      textSegments,
      messagesToPersist,
      usage,
      iterations,
      toolCalls,
      ...extra,
      ...(firstCallContextTokens !== undefined ? { firstCallContextTokens } : {}),
    };
  };

  emit({ type: "turn_start", turnId });

  try {
    for (;;) {
      if (signal?.aborted) return finish("cancelled");

      // ---- one model round -------------------------------------------------
      let roundText = "";
      const toolUses: ToolUseBlock[] = [];
      let end: Extract<ProviderStreamEvent, { type: "message_end" }> | null = null;

      try {
        for await (const ev of opts.provider.stream({
          model: opts.model,
          effort: opts.effort,
          maxTokens,
          system: systemBlocks,
          messages,
          tools: specs,
          serverTools: opts.serverTools,
          signal,
        })) {
          switch (ev.type) {
            case "text_delta":
              roundText += ev.text;
              emittedOutput = true;
              emit({ type: "text_delta", text: ev.text });
              break;
            case "thinking_delta":
              emittedOutput = true;
              emit({ type: "thinking", text: ev.text });
              break;
            case "tool_use":
              toolUses.push({ id: ev.id, name: ev.name, input: ev.input });
              emittedOutput = true;
              emit({ type: "tool_use_start", toolUseId: ev.id, name: ev.name, input: ev.input });
              break;
            case "message_end":
              end = ev;
              break;
          }
        }
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) return finish("cancelled");
        // Transient failure (429 / 5xx / connection) before the user saw anything:
        // re-send the same request once. Nothing was appended, so history is unchanged.
        if (!retriedProviderError && !emittedOutput && isProviderError(err) && err.retryable) {
          retriedProviderError = true;
          await sleep(opts.providerRetryDelayMs ?? DEFAULT_PROVIDER_RETRY_DELAY_MS, signal);
          if (signal?.aborted) return finish("cancelled");
          continue;
        }
        return finish("failed", { error: `Provider error: ${errorMessage(err)}` });
      }

      if (signal?.aborted) return finish("cancelled");
      if (!end) return finish("failed", { error: "Provider stream ended without a message_end event." });

      if (firstCallContextTokens === undefined) {
        // CLI providers run several calls per stream and report the first one; for a
        // one-call-per-round provider the first round's usage IS the first call.
        const first = end.firstCallContextTokens ?? end.usage.inputTokens + end.usage.cacheReadTokens + end.usage.cacheWriteTokens;
        if (first > 0) firstCallContextTokens = first;
      }
      usage.inputTokens += end.usage.inputTokens;
      usage.outputTokens += end.usage.outputTokens;
      usage.cacheReadTokens += end.usage.cacheReadTokens;
      usage.cacheWriteTokens += end.usage.cacheWriteTokens;
      emit({ type: "usage", ...end.usage });

      // ---- max_tokens: retry once per round with a bigger budget, dropping the partial ----
      if (end.stopReason === "max_tokens") {
        if (!retriedMaxTokens && maxTokens < MAX_TOKENS_CAP) {
          retriedMaxTokens = true;
          maxTokens = Math.min(maxTokens * 2, MAX_TOKENS_CAP);
          continue; // nothing appended; the same request is re-sent with more room
        }
        appendAssistant(end.content, roundText);
        closeOrphanToolUses(toolUses, "Not executed: the response was truncated by the output limit.");
        const attempts = retriedMaxTokens ? "twice" : "once (already at the maximum budget)";
        return finish("failed", { error: `The response exceeded the output limit (${maxTokens} tokens) ${attempts}.` });
      }
      // A round that fit resets the retry; the enlarged budget is kept for later rounds.
      retriedMaxTokens = false;

      appendAssistant(end.content, roundText);

      // ---- refusal: surface, never run tools ----------------------------------
      if (end.stopReason === "refusal") {
        closeOrphanToolUses(toolUses, "Not executed: the response was refused.");
        return finish("refused", { refusal: end.refusal ?? {} });
      }

      // ---- provider-reported failure (CLI error_during_execution / max_turns) ---
      if (end.stopReason === "error" || end.stopReason === "max_turns") {
        closeOrphanToolUses(toolUses, "Not executed: the provider reported an error.");
        const why = end.error?.trim() || (end.stopReason === "max_turns" ? "the provider hit its turn limit" : "the provider reported an error");
        return finish("failed", { error: `Provider error: ${why}` });
      }

      // ---- pause_turn: the server paused a long-running turn; just continue ----
      if (end.stopReason === "pause_turn" && toolUses.length === 0) {
        if (iterations >= maxIterations) return finish("failed", { error: `Reached the maximum of ${maxIterations} tool iterations.` });
        iterations++;
        continue;
      }

      // ---- tools ---------------------------------------------------------------
      if (toolUses.length > 0 && !executesToolsItself) {
        if (iterations >= maxIterations) {
          // Keep the transcript valid: every tool_use needs a tool_result.
          const capped = toolUses.map((tu) => ({
            toolUseId: tu.id,
            result: errorResult(`Not executed: this turn reached its limit of ${maxIterations} tool iterations.`),
          }));
          appendUser(opts.provider.toolResultsMessage(capped));
          return finish("failed", { error: `Reached the maximum of ${maxIterations} tool iterations.` });
        }
        iterations++;

        const results = await Promise.all(toolUses.map((tu) => runner.execute(tu)));
        if (signal?.aborted) {
          appendUser(opts.provider.toolResultsMessage(results));
          return finish("cancelled");
        }
        appendUser(opts.provider.toolResultsMessage(results));
        continue;
      }

      // Provider ran tools itself (CLI + MCP bridge): tool_use events were
      // surfaced for the UI; nothing to execute locally. Treat as the end
      // of the turn unless it explicitly paused.
      if (end.stopReason === "pause_turn") {
        iterations++;
        continue;
      }
      return finish("succeeded");
    }
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) return finish("cancelled");
    return finish("failed", { error: `Turn failed: ${errorMessage(err)}` });
  }

  // ---- helpers bound to this turn ----------------------------------------------
  function appendAssistant(content: unknown, text: string): void {
    const msg: StoredMessage = {
      role: "assistant",
      content: content ?? (text ? [{ type: "text", text }] : []),
      text,
      model: opts.model,
      provider: opts.provider.id,
      createdAt: now(),
    };
    messages.push(msg);
    messagesToPersist.push(msg);
    if (text.trim()) textSegments.push(text);
  }

  function appendUser(msg: StoredMessage): void {
    messages.push(msg);
    messagesToPersist.push(msg);
  }

  /**
   * Keep the transcript valid on terminal paths: every persisted tool_use must be
   * followed by a tool_result, or the next turn is rejected by the API and the
   * (shared) conversation is stuck until the message ages out of the window.
   */
  function closeOrphanToolUses(toolUses: readonly ToolUseBlock[], reason: string): void {
    if (toolUses.length === 0 || executesToolsItself) return;
    appendUser(opts.provider.toolResultsMessage(toolUses.map((tu) => ({ toolUseId: tu.id, result: errorResult(reason) }))));
  }
}

// ---------------------------------------------------------------------------
// ToolRunner — policy → approval → execute → audit, for one turn
// ---------------------------------------------------------------------------

interface ToolRunnerOptions {
  registry: ToolRegistry;
  policy: TurnPolicy;
  approvals: ApprovalBroker;
  actor: Actor;
  channel: string;
  hostCtx: HostToolContext;
  emit: (e: TurnEvent) => void;
  audit?: (record: ToolCallRecord) => void | Promise<void>;
  onRecord: (record: ToolCallRecord) => void;
  signal?: AbortSignal;
  now: () => number;
  toolTimeoutMs: number;
  maxToolResultChars: number;
}

export class ToolRunner {
  constructor(private readonly o: ToolRunnerOptions) {}

  /** Execute one tool_use block end to end. Never throws. */
  async execute(tu: ToolUseBlock): Promise<{ toolUseId: string; result: ToolResult }> {
    const { o } = this;
    const startedAt = o.now();
    const tool = o.registry.get(tu.name);

    const done = async (
      result: ToolResult,
      decision: ToolCallRecord["decision"],
      approvalId?: string | null,
    ): Promise<{ toolUseId: string; result: ToolResult }> => {
      const clipped = clipResult(result, o.maxToolResultChars);
      const durationMs = Math.max(0, o.now() - startedAt);
      const summary = clipped.summary ?? summarise(clipped);
      const record: ToolCallRecord = {
        id: prefixedId("call", startedAt),
        toolName: tu.name,
        connectorId: tool?.connectorId,
        actor: o.actor,
        input: tu.input,
        outputSummary: summary,
        isError: !!clipped.isError,
        decision,
        approvalId: approvalId ?? null,
        startedAt,
        durationMs,
      };
      o.onRecord(record);
      try {
        await o.audit?.(record);
      } catch (err) {
        o.hostCtx.log("warn", "audit sink failed", { toolName: tu.name, error: errorMessage(err) });
      }
      o.emit({ type: "tool_result", toolUseId: tu.id, name: tu.name, summary, isError: !!clipped.isError, durationMs });
      return { toolUseId: tu.id, result: clipped };
    };

    if (!tool) {
      return done(errorResult(`Unknown tool "${tu.name}". It is not registered; check the tool list.`), "deny");
    }

    // Validate input before policy so a malformed call never reaches a side effect.
    const parsed = tool.inputSchema.safeParse(tu.input ?? {});
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 8)
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      return done(errorResult(`Invalid input for ${tu.name}: ${issues}`), "deny");
    }
    const input = parsed.data as unknown;

    const decision = resolveDecision({
      tool,
      overrides: o.policy.overrides,
      connectorTrusted: o.policy.isConnectorTrusted ? o.policy.isConnectorTrusted(tool.connectorId, tool) : undefined,
      shellAllowlist: o.policy.shellAllowlist,
      input,
    });

    if (decision === "deny") {
      return done(errorResult(`Tool ${tu.name} is disabled by policy. Do not retry; tell the user it is turned off.`), "deny");
    }

    let approvalId: string | null = null;
    if (decision === "ask") {
      let approval: Approval;
      try {
        approval = await o.approvals.request({
          toolName: tool.name,
          input,
          effect: effectDescription(tool, input),
          risk: tool.risk,
          actor: o.actor,
          timeoutMs: o.policy.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
        });
      } catch (err) {
        return done(errorResult(`Could not create an approval request: ${errorMessage(err)}`), "ask");
      }
      approvalId = approval.id;
      o.emit({ type: "approval_required", approval });
      const status = await o.approvals.waitFor(approval.id, o.policy.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS, o.signal);
      o.emit({ type: "approval_resolved", approvalId: approval.id, status });
      if (status !== "approved") {
        const why =
          status === "denied"
            ? "Declined by the user. Do not retry or work around it; acknowledge and offer an alternative if one exists."
            : o.signal?.aborted
              ? "The turn was cancelled before the user responded."
              : "Approval timed out before the user responded. Do not retry unprompted.";
        return done(errorResult(why), "denied", approvalId);
      }
    }

    const result = await this.run(tool, input);
    return done(result, decision === "ask" ? "approved" : decision, approvalId);
  }

  /** Execute a tool with timeout + cancellation; converts throws into error results. */
  private async run(tool: Tool, input: unknown): Promise<ToolResult> {
    const { o } = this;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    if (o.signal?.aborted) controller.abort();

    const ctx: ToolContext = {
      ...o.hostCtx,
      actor: o.actor,
      channel: o.channel,
      signal: controller.signal,
      callTool: async (name, nestedInput) => {
        // Nested calls go through the same policy/approval/audit path.
        const { result } = await this.execute({ id: `nested_${shortId(8)}`, name, input: nestedInput });
        return result;
      },
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<ToolResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(errorResult(`Tool ${tool.name} timed out after ${Math.round(o.toolTimeoutMs / 1000)} s.`));
        }, o.toolTimeoutMs);
      });
      const result = await Promise.race([Promise.resolve().then(() => tool.run(ctx, input)), timeout]);
      return normaliseResult(result, tool.name);
    } catch (err) {
      if (controller.signal.aborted && o.signal?.aborted) return errorResult(`Tool ${tool.name} was cancelled.`);
      o.hostCtx.log("warn", `tool ${tool.name} threw`, { error: errorMessage(err) });
      return errorResult(`Tool ${tool.name} failed: ${errorMessage(err)}`);
    } finally {
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
    }
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toRegistry(tools: ToolRegistry | readonly Tool[]): ToolRegistry {
  if (tools instanceof ToolRegistry) return tools;
  const r = new ToolRegistry();
  for (const t of tools) r.register(t);
  return r;
}

function safeEmitter(onEvent?: (e: TurnEvent) => void): (e: TurnEvent) => void {
  if (!onEvent) return () => {};
  return (e) => {
    try {
      onEvent(e);
    } catch {
      // A UI listener must never break the loop.
    }
  };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true, summary: message.length > 160 ? message.slice(0, 159) + "…" : message };
}

function normaliseResult(result: unknown, toolName: string): ToolResult {
  if (!result || typeof result !== "object" || !Array.isArray((result as ToolResult).content)) {
    return errorResult(`Tool ${toolName} returned an invalid result (expected { content: [...] }).`);
  }
  const r = result as ToolResult;
  const content: ToolResultContent[] = r.content.filter(
    (c) => c && typeof c === "object" && (c.type === "text" || c.type === "image" || c.type === "json"),
  );
  if (!content.length) content.push({ type: "text", text: r.isError ? "(no details)" : "OK" });
  return { content, isError: !!r.isError, ...(r.summary ? { summary: r.summary } : {}) };
}

function clipResult(result: ToolResult, maxChars: number): ToolResult {
  let budget = maxChars;
  let clipped = false;
  const content: ToolResultContent[] = [];
  for (const c of result.content) {
    if (c.type === "image") {
      content.push(c);
      continue;
    }
    let text = c.type === "text" ? c.text : safeJson(c.value);
    if (text.length > budget) {
      text = text.slice(0, Math.max(0, budget)) + `\n…[truncated: ${text.length - budget} more characters omitted]`;
      clipped = true;
    }
    budget = Math.max(0, budget - text.length);
    content.push(c.type === "text" || clipped ? { type: "text", text } : c);
    if (budget === 0 && clipped) break;
  }
  return { ...result, content };
}

function summarise(result: ToolResult): string {
  const first = result.content.find((c) => c.type === "text" || c.type === "json");
  let s: string;
  if (!first) {
    s = result.content.some((c) => c.type === "image") ? "image" : "(empty)";
  } else {
    s = first.type === "text" ? first.text : safeJson(first.value);
  }
  s = s.replace(/\s+/g, " ").trim();
  return s.length > 160 ? s.slice(0, 159) + "…" : s;
}

function finalText(segments: string[]): string {
  if (!segments.length) return "";
  const last = segments[segments.length - 1]!.trim();
  return last || segments.join("\n\n").trim();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function isAbortError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { name?: string }).name === "AbortError";
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : safeJson(err);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "null";
  } catch {
    return String(v);
  }
}
