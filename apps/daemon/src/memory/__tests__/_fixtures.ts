// Shared test scaffolding: in-memory SQLite (JARVIS_DB_PATH must be set before
// db/client.ts loads, hence the dynamic imports) and a scripted fake Provider.
import type { Provider, ProviderStreamEvent, ProviderTurnRequest, StoredMessage, ToolResult } from "@jarvis/core";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-memory-${process.pid}`;

export const client = await import("../../db/client");
export const mk2 = await import("../../db/repo-mk2");
export const repo = await import("../../db/repo");

client.ensureSchema();

/** Wipe memories + the module's settings so each test starts clean. */
export function resetDb() {
  client.sqlite.exec("DELETE FROM memories");
  try {
    client.sqlite.exec("DELETE FROM memories_fts");
  } catch {
    /* no FTS */
  }
  client.sqlite.exec("DELETE FROM settings WHERE key LIKE 'memory.%' OR key LIKE 'profile.%' OR key LIKE 'agent.%' OR key = 'timezone'");
}

export interface FakeProviderOptions {
  ready?: boolean;
  id?: Provider["id"];
  /** Queue of complete() answers; the last one repeats when exhausted. */
  completions?: { text: string; json?: unknown }[];
  /** Throw this from complete(). */
  completeError?: Error;
}

export class FakeProvider implements Provider {
  readonly id: Provider["id"];
  readonly calls: Parameters<Provider["complete"]>[0][] = [];
  private readonly ready: boolean;
  private readonly completions: { text: string; json?: unknown }[];
  private readonly completeError?: Error;

  constructor(opts: FakeProviderOptions = {}) {
    this.id = opts.id ?? "mock";
    this.ready = opts.ready ?? true;
    this.completions = [...(opts.completions ?? [{ text: '{"facts":[]}', json: { facts: [] } }])];
    this.completeError = opts.completeError;
  }

  describe() {
    return { label: "Fake", model: "fake-1", ready: this.ready, detail: this.ready ? "ok" : "not configured" };
  }

  async *stream(_req: ProviderTurnRequest): AsyncIterable<ProviderStreamEvent> {
    yield { type: "message_end", stopReason: "end_turn", content: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  }

  toolResultsMessage(results: { toolUseId: string; result: ToolResult }[]): StoredMessage {
    return { role: "user", content: results, text: "", createdAt: Date.now() };
  }

  userMessage(text: string): StoredMessage {
    return { role: "user", content: text, text, createdAt: Date.now() };
  }

  async complete(opts: Parameters<Provider["complete"]>[0]): Promise<{ text: string; json?: unknown }> {
    this.calls.push(opts);
    if (this.completeError) throw this.completeError;
    const next = this.completions.length > 1 ? this.completions.shift()! : this.completions[0]!;
    return next;
  }
}

export const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
