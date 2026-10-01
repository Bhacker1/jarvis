// Minimal in-memory ToolContext / ConnectorContext for tests (no daemon).
import type { ConnectorContext, JarvisEventInput, ToolContext, ToolResult } from "@jarvis/core";

export function makeTestCtx(opts: { dataDir?: string; settings?: Record<string, unknown>; secrets?: Record<string, string> } = {}) {
  const settings = new Map<string, unknown>(Object.entries(opts.settings ?? {}));
  const events: JarvisEventInput[] = [];
  const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  const timers: ReturnType<typeof setInterval>[] = [];
  const base = {
    getSecret: (k: string) => opts.secrets?.[k] ?? null,
    getSetting: <T,>(k: string, fallback: T): T => (settings.has(k) ? (settings.get(k) as T) : fallback),
    setSetting: (k: string, v: unknown) => void settings.set(k, v),
    dataDir: opts.dataDir ?? "",
    emit: (e: JarvisEventInput) => void events.push(e),
    log: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void logs.push({ level, msg, extra }),
  };
  const connectorCtx: ConnectorContext = {
    ...base,
    setInterval(fn, ms) {
      const t = setInterval(fn, ms);
      timers.push(t);
      return () => clearInterval(t);
    },
  };
  const toolCtx: ToolContext = {
    ...base,
    actor: { kind: "user", via: "test" },
    callTool: async (): Promise<ToolResult> => ({ content: [{ type: "text", text: "not available in tests" }], isError: true }),
  };
  return { connectorCtx, toolCtx, events, logs, settings, stopAll: () => timers.forEach(clearInterval) };
}

export function resultText(r: ToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : c.type === "json" ? JSON.stringify(c.value) : "[image]")).join("\n");
}
