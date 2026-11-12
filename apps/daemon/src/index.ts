import { MODE } from "./config";
import { err, log } from "./util/log";

// Last-resort process handlers: log with stack through the daemon logger. A stray
// rejected promise must not take the whole daemon down, so unhandledRejection only
// logs. An uncaught exception leaves the process in an unknown state, so it is
// logged and the process still exits non-zero (as it did before the handler).
function describeError(e: unknown): string {
  if (e instanceof Error) return e.stack ?? `${e.name}: ${e.message}`;
  try {
    return typeof e === "string" ? e : JSON.stringify(e);
  } catch {
    return String(e);
  }
}
process.on("unhandledRejection", (reason) => {
  err("unhandledRejection:", describeError(reason));
});
process.on("uncaughtException", (e) => {
  err("uncaughtException:", describeError(e));
  process.exit(1);
});

// Two shapes of one binary (docs/CLOUD-SPEC.md):
//   hub  (default)        — the full Mark II daemon: DB, orchestrator, agent, UI, API.
//   node (JARVIS_MODE=node) — a thin Mac node that lends its local connectors/channels
//                            to a hub. It must NOT open the hub's DB, so every hub module
//                            is imported lazily inside bootHub().
if (MODE === "node") {
  await bootNode();
} else {
  await bootHub();
}

async function bootNode() {
  const { startNodeRuntime } = await import("./node");
  try {
    await startNodeRuntime(); // installs SIGTERM/SIGINT handlers itself
  } catch (e) {
    err("node boot failed:", (e as Error).message);
    process.exit(1);
  }
}

async function bootHub() {
  const [{ HOST, PORT, VERSION, ensureDirs }, { ensureSchema, sqlite }, repo, { ensureVapid }, { recoverOnBoot, queue }, { ensureBrainConfig }, { startBriefingScheduler }, { scanProjects }, { app, websocket }, { bootMk2, shutdownMk2 }] = await Promise.all([
    import("./config"),
    import("./db/client"),
    import("./db/repo"),
    import("./push"),
    import("./orchestrator"),
    import("./brain"),
    import("./modules/briefing"),
    import("./orchestrator/projects"),
    import("./server/app"),
    import("./mk2/boot"),
  ]);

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

  // Mark II: connectors, agent runtime, memory, channels, nodes, protocols, pulse.
  bootMk2().catch((e) => log("mk2 boot failed:", (e as Error).message));

  const server = Bun.serve({
    port: PORT,
    hostname: HOST,
    fetch: app.fetch,
    websocket,
    idleTimeout: 255,
  });

  log(`JARVIS daemon v${VERSION} listening on http://${HOST}:${server.port}`);
  log(`UI: http://${HOST}:${server.port}/  ·  API: /api/system  ·  WS: /ws  ·  nodes: /node/ws`);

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
}
