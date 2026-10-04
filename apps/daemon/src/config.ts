import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const VERSION = "0.1.0";
export const HOME = os.homedir();

/** Runtime data lives OUTSIDE the repo so it survives reinstalls. */
// SAFETY: under `bun test` (NODE_ENV=test) never touch the real ~/.jarvis2 — a test
// run once wiped rows from the live DB. Tests get a scratch data dir + in-memory DB
// unless they explicitly override both env vars.
const IS_TEST = process.env.NODE_ENV === "test";
export const DATA_DIR =
  process.env.JARVIS_DATA_DIR || (IS_TEST ? path.join(os.tmpdir(), `jarvis-test-${process.pid}`) : path.join(HOME, ".jarvis2"));
export const DB_PATH = process.env.JARVIS_DB_PATH || (IS_TEST ? ":memory:" : path.join(DATA_DIR, "jarvis.db"));
export const WORKTREES_DIR = path.join(DATA_DIR, "worktrees");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
export const LOG_DIR = path.join(DATA_DIR, "logs");

export const PORT = Number(process.env.JARVIS_PORT || 4321);
export const HOST = process.env.JARVIS_HOST || "127.0.0.1";

/** The user's logged-in Claude Code CLI (subscription auth is inherited). */
export const CLAUDE_BIN =
  process.env.JARVIS_CLAUDE_BIN || path.join(HOME, ".local/bin/claude");

/** Statically-exported Control Center UI (apps/control-center/out). */
export const UI_DIST =
  process.env.JARVIS_UI_DIST ||
  path.resolve(import.meta.dir, "../../control-center/out");

/** Concurrency + memory guard tuned for a 16GB Mac. */
export const DEFAULT_CONCURRENCY = Number(process.env.JARVIS_CONCURRENCY || 2);
export const MIN_FREE_BYTES = Number(
  process.env.JARVIS_MIN_FREE_BYTES || 1_500_000_000, // hold the queue below ~1.5GB free
);

export function ensureDirs() {
  for (const d of [DATA_DIR, WORKTREES_DIR, UPLOADS_DIR, LOG_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

// --- hub ⇄ Mac node (docs/CLOUD-SPEC.md "Node protocol") -------------------------
/** `JARVIS_MODE=node` turns this daemon into a thin node that lends its local
 *  connectors/channels to a hub; anything else is the full hub (default). */
export const MODE: "hub" | "node" = process.env.JARVIS_MODE === "node" ? "node" : "hub";
/** Hub WebSocket origin the node connects to, e.g. `wss://hub.tailnet.ts.net` (the `/node/ws` path is appended when missing). */
export const HUB_URL = process.env.JARVIS_HUB_URL || "";
/** Node token minted on the hub (`POST /api/nodes/tokens`); never logged. */
export const NODE_TOKEN = process.env.JARVIS_NODE_TOKEN || "";
export const NODE_NAME =
  (process.env.JARVIS_NODE_NAME || os.hostname().split(".")[0] || "mac")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 32) || "mac";
/** Node mode's loopback health endpoint (`GET /health`); `JARVIS_PORT` is honoured in node mode (the launchd plist sets it). */
export const NODE_HEALTH_PORT = Number(process.env.JARVIS_NODE_HEALTH_PORT || (MODE === "node" ? process.env.JARVIS_PORT : "") || 4322);
/** Node mode's own tiny settings/secrets store (never the hub's jarvis.db). */
export const NODE_DB_PATH = process.env.JARVIS_NODE_DB_PATH || (IS_TEST ? ":memory:" : path.join(DATA_DIR, "node.db"));
export const NODE_KEY_PATH = path.join(DATA_DIR, "node-secret.key");
