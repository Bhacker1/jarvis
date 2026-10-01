import { HOST, PORT, VERSION, ensureDirs } from "./config";
import { ensureSchema, sqlite } from "./db/client";
import * as repo from "./db/repo";
import { ensureVapid } from "./push";
import { recoverOnBoot, queue } from "./orchestrator";
import { ensureBrainConfig } from "./brain";
import { startBriefingScheduler } from "./modules/briefing";
import { scanProjects } from "./orchestrator/projects";
import { app, websocket } from "./server/app";
import { log } from "./util/log";
import { bootMk2, shutdownMk2 } from "./mk2/boot";

// --- boot sequence -------------------------------------------------------
ensureDirs();
ensureSchema();
ensureVapid();
ensureBrainConfig();
recoverOnBoot();

// First-run project discovery (non-blocking).
if (repo.listProjects().length === 0) {
  scanProjects()
    .then((p) => log(`discovered ${p.length} git project(s) under home`))
    .catch((e) => log("project scan failed:", (e as Error).message));
}

// Resume any queued jobs left from a previous run.
queue.tick();

// Morning briefing scheduler (configurable hour) — Mark II's pulse engine may take this over.
startBriefingScheduler();

// Mark II: connectors, agent runtime, memory, channels, protocols, pulse.
bootMk2().catch((e) => log("mk2 boot failed:", (e as Error).message));

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  fetch: app.fetch,
  websocket,
  idleTimeout: 255,
});

log(`JARVIS daemon v${VERSION} listening on http://${HOST}:${server.port}`);
log(`UI: http://${HOST}:${server.port}/  ·  API: /api/system  ·  WS: /ws`);

// --- graceful shutdown ---------------------------------------------------
let shuttingDown = false;
function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${sig}, shutting down`);
  try {
    queue.abortAll(); // signal running Claude Code subprocesses to stop
    shutdownMk2().finally(() => {
      try {
        server.stop(true);
        sqlite.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
    return;
  } catch {
    /* ignore */
  }
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
