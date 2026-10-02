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
// Budget: every mk2 module stop is bounded (mk2/boot.ts), the whole shutdown
// is bounded here, and the desktop shell SIGKILLs us a little later still
// (apps/desktop/electron/main.js). A second signal exits immediately.
const SHUTDOWN_DEADLINE_MS = 8_000;
let shuttingDown = false;
function closeAndExit(code: number) {
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
  try {
    sqlite.close();
  } catch {
    /* ignore */
  }
  process.exit(code);
}
function shutdown(sig: string) {
  if (shuttingDown) {
    log(`received ${sig} again, exiting immediately`);
    closeAndExit(1);
    return;
  }
  shuttingDown = true;
  log(`received ${sig}, shutting down`);
  const deadline = setTimeout(() => {
    log(`shutdown exceeded ${SHUTDOWN_DEADLINE_MS}ms, forcing exit`);
    closeAndExit(1);
  }, SHUTDOWN_DEADLINE_MS);
  try {
    queue.abortAll(); // signal running Claude Code subprocesses to stop
    shutdownMk2().finally(() => {
      clearTimeout(deadline);
      closeAndExit(0);
    });
    return;
  } catch {
    /* ignore */
  }
  clearTimeout(deadline);
  closeAndExit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
