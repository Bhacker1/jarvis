// Node mode entry (docs/CLOUD-SPEC.md "Node protocol"). `JARVIS_MODE=node`
// makes index.ts call startNodeRuntime() INSTEAD of the hub boot: no schema,
// no orchestrator, no agent/memory/pulse/protocols, no UI/API — only the local
// Mac connectors + channels, a NodeStore at ~/.jarvis2/node.db, the hub socket
// and a loopback health endpoint on 127.0.0.1:4322.
//
// Local connectors lent: @jarvis/connectors systemConnectors (shell, filesystem,
// process, clipboard, screenshot, system_info, open, notify, applescript,
// shortcuts, spotlight) + appleConnectors (Messages, Mail, Notes, Reminders,
// Calendar, Contacts, Music, Safari, Finder). The daemon's host connectors
// (claude_code, apple_health) need the hub DB (orchestrator/jobs, health_metrics
// tables) and are NOT lent — they stay hub-side.
// Channels lent: imessage, macos-notify (their allowlists/owner live in node.db,
// mirrored from the hub via the `settings` message).
import type { Channel, Connector } from "@jarvis/core";
import { appleConnectors, createChannels, systemConnectors } from "@jarvis/connectors";
import { DATA_DIR, HUB_URL, NODE_DB_PATH, NODE_HEALTH_PORT, NODE_KEY_PATH, NODE_NAME, NODE_TOKEN, VERSION, ensureDirs } from "../config";
import { log, warn } from "../util/log";
import { NodeRuntime, type NodeRuntimeOptions } from "./runtime";
import { NodeStore } from "./store";

export { NodeRuntime, hubWsUrl, sanitizeResult, errorResult, defaultSocketFactory } from "./runtime";
export type { NodeRuntimeOptions, NodeRuntimeStats, NodeSocket, SocketFactory } from "./runtime";
export { NodeStore } from "./store";
export { backoffDelay, BACKOFF_BASE_MS, BACKOFF_MAX_MS } from "./backoff";
export { makeNodeConnectorContext, makeNodeToolContext, nodeLog } from "./context";

/** Channel ids a node lends (Mac-only transports). */
export const NODE_CHANNEL_IDS: ReadonlySet<string> = new Set(["imessage", "macos-notify"]);

/** Connectors a node lends: everything Mac-local from @jarvis/connectors (no hub-DB dependency). */
export function nodeConnectors(): Connector[] {
  return [...systemConnectors, ...appleConnectors];
}

export function nodeChannels(): Channel[] {
  return createChannels().filter((c) => NODE_CHANNEL_IDS.has(c.id));
}

export interface StartNodeRuntimeOptions extends Partial<Pick<NodeRuntimeOptions, "hubUrl" | "token" | "name" | "backoff" | "statusIntervalMs" | "socketFactory" | "log">> {
  /** Loopback health port; 0 disables (tests). Default JARVIS_NODE_HEALTH_PORT (4322). */
  healthPort?: number;
  /** Install SIGTERM/SIGINT handlers (default true). */
  signals?: boolean;
  store?: NodeStore;
  connectors?: Connector[];
  channels?: Channel[];
}

export interface StartedNode {
  runtime: NodeRuntime;
  store: NodeStore;
  healthPort: number | null;
  stop(): Promise<void>;
}

/** Boot a node. Resolves once the local connectors/channels are up and the first connect attempt is in flight. */
export async function startNodeRuntime(opts: StartNodeRuntimeOptions = {}): Promise<StartedNode> {
  ensureDirs();
  const hubUrl = opts.hubUrl ?? HUB_URL;
  const token = opts.token ?? NODE_TOKEN;
  const name = opts.name ?? NODE_NAME;
  if (!hubUrl) throw new Error("node mode needs JARVIS_HUB_URL (e.g. wss://hub.tailnet.ts.net)");
  if (!token) throw new Error("node mode needs JARVIS_NODE_TOKEN (mint one on the hub: Connectors → Nodes → Mint token)");

  const store = opts.store ?? new NodeStore({ dbPath: NODE_DB_PATH, keyPath: NODE_DB_PATH === ":memory:" ? null : NODE_KEY_PATH });
  const runtime = new NodeRuntime({
    hubUrl,
    token,
    name,
    version: VERSION,
    platform: process.platform,
    connectors: opts.connectors ?? nodeConnectors(),
    channels: opts.channels ?? nodeChannels(),
    store,
    backoff: opts.backoff ?? { jitter: 0.2 },
    statusIntervalMs: opts.statusIntervalMs,
    socketFactory: opts.socketFactory,
    log: opts.log,
    dataDir: DATA_DIR,
  });

  log(`JARVIS node "${name}" v${VERSION} starting (data: ${DATA_DIR}, store: ${store.path})`);
  log("node mode: hub DB, agent, memory, pulse, protocols, UI and API are NOT started here; host connectors claude_code/apple_health stay on the hub");
  await runtime.start();

  const healthPort = opts.healthPort ?? NODE_HEALTH_PORT;
  let health: ReturnType<typeof Bun.serve> | null = null;
  if (healthPort > 0) {
    try {
      health = Bun.serve({
        port: healthPort,
        hostname: "127.0.0.1",
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path !== "/" && path !== "/health") return new Response("not found", { status: 404 });
          return Response.json({
            ok: true,
            mode: "node",
            name,
            version: VERSION,
            hub: hubUrl.replace(/\/\/[^@/]*@/, "//"),
            connected: runtime.connected,
            socketOpen: runtime.socketOpen,
            reconnectAttempt: runtime.reconnectAttempt,
            tools: runtime.toolNames().length,
            channels: runtime.channelIds(),
            stats: runtime.stats,
          });
        },
      });
      log(`node health: http://127.0.0.1:${health.port}/health`);
    } catch (e) {
      warn(`node health endpoint could not bind 127.0.0.1:${healthPort}: ${(e as Error).message}`);
    }
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      health?.stop(true);
    } catch {
      /* ignore */
    }
    await runtime.stop();
    store.close();
  };

  if (opts.signals !== false) {
    const onSignal = (sig: string) => {
      log(`received ${sig}, stopping node`);
      const deadline = setTimeout(() => process.exit(1), 6_000);
      stop().finally(() => {
        clearTimeout(deadline);
        process.exit(0);
      });
    };
    process.on("SIGTERM", () => onSignal("SIGTERM"));
    process.on("SIGINT", () => onSignal("SIGINT"));
  }

  return { runtime, store, healthPort: health?.port ?? null, stop };
}
