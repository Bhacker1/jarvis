// ConnectorContext / ToolContext for node mode. Mirrors core/host.ts but is
// backed by the NodeStore (never the hub DB — importing core/host would open
// jarvis.db), forwards `emit()` to the hub over the socket, and keeps its own
// tracked timers so shutdown can stop every poller.
import type { Actor, ConnectorContext, JarvisEventInput, ToolContext, ToolResult } from "@jarvis/core";
import { DATA_DIR } from "../config";
import { err, log as info, warn } from "../util/log";
import type { NodeStore } from "./store";

export type NodeLogLevel = "debug" | "info" | "warn" | "error";
export type NodeLogger = (scope: string, level: NodeLogLevel, msg: string, extra?: Record<string, unknown>) => void;

const SECRET_KEY_RE = /(secret|token|password|passwd|apikey|api_key|authorization|cookie|private)/i;
const DEBUG = /^(1|true|yes)$/i.test(process.env.JARVIS_DEBUG ?? "");

/** Redacts secret-looking keys and truncates long strings (same rules as core/host). */
export function redactExtra(extra?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (SECRET_KEY_RE.test(k)) out[k] = "[redacted]";
    else if (typeof v === "string" && v.length > 500) out[k] = `${v.slice(0, 500)}…(${v.length} chars)`;
    else if (v instanceof Error) out[k] = v.message;
    else out[k] = v;
  }
  return out;
}

export const nodeLog: NodeLogger = (scope, level, msg, extra) => {
  const safe = redactExtra(extra);
  const parts: unknown[] = [`[node:${scope}]`, msg];
  if (safe && Object.keys(safe).length) parts.push(safe);
  switch (level) {
    case "debug":
      if (DEBUG) info(...parts);
      break;
    case "info":
      info(...parts);
      break;
    case "warn":
      warn(...parts);
      break;
    case "error":
      err(...parts);
      break;
  }
};

export interface NodeHostDeps {
  store: NodeStore;
  /** Node-side events (connector event sources, pairing notices) → forwarded to the hub. */
  emit: (event: JarvisEventInput) => void;
  /**
   * `ctx.callTool` for tools running on the node. The hub's policy/approvals do
   * not run here, so the runtime only honours read-risk local tools (see runtime.ts).
   */
  callTool: (name: string, input: unknown, ctx: ToolContext) => Promise<ToolResult>;
  log?: NodeLogger;
  dataDir?: string;
}

// ---- tracked timers --------------------------------------------------------------

const timers = new Map<ReturnType<typeof setInterval>, string>();

export function nodeSetInterval(scope: string, fn: () => void, ms: number, logger: NodeLogger = nodeLog): () => void {
  const interval = Math.max(250, Number(ms) || 0);
  const handle = setInterval(() => {
    try {
      const r = fn() as unknown;
      if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).catch((e) => logger(scope, "error", "interval callback rejected", { error: e }));
    } catch (e) {
      logger(scope, "error", "interval callback threw", { error: e });
    }
  }, interval);
  (handle as unknown as { unref?: () => void }).unref?.();
  timers.set(handle, scope);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(handle);
    timers.delete(handle);
  };
}

export function stopAllNodeTimers(): number {
  const n = timers.size;
  for (const h of timers.keys()) clearInterval(h);
  timers.clear();
  return n;
}

// ---- context factories -------------------------------------------------------------

function settingsOf(deps: NodeHostDeps, scope: string) {
  const logger = deps.log ?? nodeLog;
  return {
    getSetting<T = unknown>(key: string, fallback: T): T {
      try {
        return deps.store.getSetting<T>(key, fallback);
      } catch (e) {
        logger(scope, "warn", `getSetting(${key}) failed`, { error: e });
        return fallback;
      }
    },
    setSetting(key: string, value: unknown): void {
      deps.store.setSetting(key, value);
    },
    getSecret(key: string): string | null {
      try {
        return deps.store.getSecret(key);
      } catch {
        return null;
      }
    },
    setSecret(key: string, value: string): void {
      deps.store.setSecret(key, value);
    },
  };
}

/** Context for `connector.status()/tools()/eventSources()` and `channel.start()`. */
export function makeNodeConnectorContext(deps: NodeHostDeps, scope: string): ConnectorContext {
  const logger = deps.log ?? nodeLog;
  const s = settingsOf(deps, scope);
  return {
    dataDir: deps.dataDir ?? DATA_DIR,
    getSecret: s.getSecret,
    setSecret: s.setSecret,
    getSetting: s.getSetting,
    setSetting: s.setSetting,
    emit: (e) => {
      try {
        deps.emit({ ...e, source: e.source || scope });
      } catch (err2) {
        logger(scope, "warn", "emit failed", { error: err2 });
      }
    },
    log: (level, msg, extra) => logger(scope, level, msg, extra),
    setInterval: (fn, ms) => nodeSetInterval(scope, fn, ms, logger),
    // No speak/transcribe on a node: the hub owns voice. Channels degrade (macos-notify
    // falls back to a plain notification).
  };
}

function describeActor(actor: Actor): string {
  switch (actor.kind) {
    case "agent":
      return `agent:${actor.conversationId.slice(0, 8)}`;
    case "pulse":
      return `pulse:${actor.pulseId.slice(0, 8)}`;
    case "protocol":
      return `protocol:${actor.protocolId.slice(0, 8)}`;
    case "user":
      return `user:${actor.via}`;
    default:
      return "system";
  }
}

/** Context for `tool.run()` of a proxied call. */
export function makeNodeToolContext(deps: NodeHostDeps, actor: Actor, channel: string | undefined, signal: AbortSignal | undefined): ToolContext {
  const logger = deps.log ?? nodeLog;
  const scope = describeActor(actor);
  const s = settingsOf(deps, scope);
  const ctx: ToolContext = {
    actor,
    channel,
    dataDir: deps.dataDir ?? DATA_DIR,
    getSecret: s.getSecret,
    setSecret: s.setSecret,
    getSetting: s.getSetting,
    setSetting: s.setSetting,
    emit: (e) => {
      try {
        deps.emit({ ...e, source: e.source || scope });
      } catch (err2) {
        logger(scope, "warn", "emit failed", { error: err2 });
      }
    },
    log: (level, msg, extra) => logger(scope, level, msg, extra),
    signal,
    async callTool(name, input) {
      try {
        return await deps.callTool(name, input, ctx);
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        logger(scope, "error", `callTool(${name}) failed`, { error: message });
        return { content: [{ type: "text", text: `Tool "${name}" failed: ${message}` }], isError: true, summary: message };
      }
    },
  };
  return ctx;
}
