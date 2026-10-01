// Map-backed ConnectorContext for channel tests (no DB, no secrets module).
import type { ConnectorContext, JarvisEventInput } from "@jarvis/core";

export interface FakeCtx extends ConnectorContext {
  settings: Map<string, unknown>;
  secrets: Map<string, string>;
  events: JarvisEventInput[];
  logs: { level: string; msg: string; extra?: Record<string, unknown> }[];
  timers: { fn: () => void; ms: number; stopped: boolean }[];
  /** Fire every live interval once. */
  tick(): void;
}

export function fakeCtx(init: { settings?: Record<string, unknown>; secrets?: Record<string, string> } = {}): FakeCtx {
  const settings = new Map<string, unknown>(Object.entries(init.settings ?? {}));
  const secrets = new Map<string, string>(Object.entries(init.secrets ?? {}));
  const events: JarvisEventInput[] = [];
  const logs: FakeCtx["logs"] = [];
  const timers: FakeCtx["timers"] = [];
  const ctx: FakeCtx = {
    settings,
    secrets,
    events,
    logs,
    timers,
    dataDir: "/tmp/jarvis-fake",
    getSecret: (k) => secrets.get(k) ?? null,
    setSecret: (k, v) => void secrets.set(k, v),
    getSetting: <T,>(k: string, fallback: T): T => (settings.has(k) && settings.get(k) !== null ? (settings.get(k) as T) : fallback),
    setSetting: (k, v) => void settings.set(k, v),
    emit: (e) => void events.push(e),
    log: (level, msg, extra) => void logs.push({ level, msg, extra }),
    setInterval: (fn, ms) => {
      const t = { fn, ms, stopped: false };
      timers.push(t);
      return () => void (t.stopped = true);
    },
    tick() {
      for (const t of timers) if (!t.stopped) t.fn();
    },
  };
  return ctx;
}
