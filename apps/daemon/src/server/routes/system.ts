import fs from "node:fs";
import os from "node:os";
import { Hono } from "hono";
import { getCliRateLimit } from "@jarvis/core";
import type { SystemInfo } from "@jarvis/shared";
import { CLAUDE_BIN, DATA_DIR, DEFAULT_CONCURRENCY, VERSION } from "../../config";
import * as repo from "../../db/repo";
import * as mk2 from "../../db/repo-mk2";
import { MK2_VERSION, getConnectorStats, getProviderInfo } from "../../core/status";
import { queue } from "../../orchestrator";
import { getTailscaleUrl } from "../../util/tailscale";
import { availableMemBytes } from "../../util/mem";
import { warn } from "../../util/log";

const r = new Hono();

function safePendingApprovals(): number {
  try {
    return mk2.countPendingApprovals();
  } catch (e) {
    warn("countPendingApprovals failed:", (e as Error).message);
    return 0;
  }
}

r.get("/", async (c) => {
  // Mark II status getters are pluggable and never throw (see core/status.ts).
  const [provider, connectors, tailscaleUrl] = await Promise.all([
    getProviderInfo(),
    getConnectorStats(),
    getTailscaleUrl(),
  ]);
  const info: SystemInfo = {
    version: VERSION,
    claudeBin: CLAUDE_BIN,
    claudeOk: fs.existsSync(CLAUDE_BIN),
    apiKeySource: repo.getSetting<string | null>("apiKeySource", null),
    freeMemBytes: availableMemBytes(),
    totalMemBytes: os.totalmem(),
    concurrency: Number(repo.getSetting("concurrency", DEFAULT_CONCURRENCY)),
    runningJobs: queue.runningCount,
    queuedJobs: queue.queuedCount,
    tailscaleUrl,
    dataDir: DATA_DIR,
    // ---- Mark II ----
    provider,
    subscriptionUsage: provider?.id === "claude-cli" ? getCliRateLimit() : null,
    connectorsReady: connectors.ready,
    connectorsTotal: connectors.total,
    pendingApprovals: safePendingApprovals(),
    mk2Version: MK2_VERSION,
  };
  return c.json(info);
});

export default r;
