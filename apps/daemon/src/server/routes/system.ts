import fs from "node:fs";
import os from "node:os";
import { Hono } from "hono";
import type { SystemInfo } from "@jarvis/shared";
import { CLAUDE_BIN, DATA_DIR, DEFAULT_CONCURRENCY, VERSION } from "../../config";
import * as repo from "../../db/repo";
import { queue } from "../../orchestrator";
import { getTailscaleUrl } from "../../util/tailscale";
import { availableMemBytes } from "../../util/mem";

const r = new Hono();

r.get("/", async (c) => {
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
    tailscaleUrl: await getTailscaleUrl(),
    dataDir: DATA_DIR,
  };
  return c.json(info);
});

export default r;
