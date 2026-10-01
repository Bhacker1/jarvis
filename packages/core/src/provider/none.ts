// Placeholder provider used when neither an Anthropic credential nor the `claude` binary
// is available. Every turn answers with setup instructions instead of failing.
import type { Provider, ProviderStreamEvent, ProviderTurnRequest, StoredMessage, ToolResult } from "../types";
import { ProviderError } from "./errors";

export const SETUP_INSTRUCTIONS =
  "I'm not connected to a model yet, sir. To bring me online, do one of the following:\n" +
  "1. Paste an Anthropic API key in Settings → Provider (it is stored encrypted as anthropic.apiKey), or\n" +
  "2. Set ANTHROPIC_API_KEY in the daemon's environment, or run `ant auth login`, or\n" +
  "3. Install Claude Code and sign in once with `claude` — I can then run on your subscription.";

export class NoneProvider implements Provider {
  readonly id = "none" as const;
  private readonly reason: string;

  constructor(reason = "No Anthropic credentials found and no `claude` binary installed.") {
    this.reason = reason;
  }

  describe() {
    return { label: "No provider", ready: false, detail: `${this.reason} ${SETUP_INSTRUCTIONS.replace(/\n/g, " ")}` };
  }

  async *stream(_req: ProviderTurnRequest): AsyncIterable<ProviderStreamEvent> {
    yield { type: "text_delta", text: SETUP_INSTRUCTIONS };
    yield {
      type: "message_end",
      stopReason: "end_turn",
      content: [{ type: "text", text: SETUP_INSTRUCTIONS }],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  }

  toolResultsMessage(results: { toolUseId: string; result: ToolResult }[]): StoredMessage {
    const text = results.map((r) => `[${r.toolUseId}] ${r.result.summary ?? ""}`).join("\n");
    return { role: "user", content: [{ type: "text", text }], text, provider: this.id, model: null, createdAt: Date.now() };
  }

  userMessage(text: string, extra?: { images?: { mediaType: string; dataBase64: string }[]; contextBlock?: string }): StoredMessage {
    const blocks: unknown[] = [];
    if (extra?.contextBlock?.trim()) blocks.push({ type: "text", text: `<context>\n${extra.contextBlock.trim()}\n</context>` });
    blocks.push({ type: "text", text });
    return { role: "user", content: blocks, text, provider: this.id, model: null, createdAt: Date.now() };
  }

  async complete(): Promise<{ text: string; json?: unknown }> {
    throw new ProviderError({ kind: "config", message: this.describe().detail ?? "no provider configured" });
  }
}
