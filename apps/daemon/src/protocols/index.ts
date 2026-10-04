// Protocols module (MK2-SPEC §8): crafted solutions — build → debrief → run.
// Boot hub (mk2/boot.ts) calls startProtocols()/stopProtocols(); the
// connectors module registers `protocolsConnector`; routes/protocols.ts and the
// pulse engine use runProtocol/startRun/dryRun.
import { DATA_DIR } from "../config";
import * as mk2 from "../db/repo-mk2";
import { hostLog } from "../core/host";
import { writeScriptLib } from "./script";
import { cancelAll } from "./runner";
import { schedulerStats, startScheduler, stopScheduler } from "./scheduler";

export { protocolsConnector } from "./connector";
export {
  ProtocolBusyError,
  ProtocolNotFoundError,
  ProtocolStateError,
  activeRunFor,
  activeRuns,
  buildScope,
  cancelAll,
  cancelRun,
  dryRun,
  flattenToolResult,
  isRunning,
  resolveStepInput,
  rollbackRun,
  runProtocol,
  setAgentTurnForTests,
  setExecutorForTests,
  startRun,
  waitForRun,
} from "./runner";
export type { ExecuteToolFn, RunAgentTurnFn, StartRunOptions, StartedRun, StepOutput, RunScope } from "./runner";
export {
  TICK_MS,
  dueProtocols,
  eventTypeMatches,
  isCronDue,
  isIntervalDue,
  matchesEventTrigger,
  protocolsForEvent,
  schedulerStats,
  startScheduler,
  stopScheduler,
  tick,
  wallClockIn,
} from "./scheduler";
export { LIBRARY_DIR, getCapability, installCapability, listCapabilities, loadLibrary, parseTemplate, renderParams, renderTemplate, resolveParams } from "./library";
export { REPORT_MAX_WORDS, clampWords, composeReport, composeReportFallback, finishReport } from "./report";
export { announceDraft } from "./debrief";
export { ProtocolValidationError, describeTrigger, normalizeDefinition, normalizeTrigger, parseDefinition, parseTrigger } from "./normalize";
export {
  DEFAULT_SCRIPT_TIMEOUT_MS,
  SCRIPT_LIB_SOURCE,
  SCRIPT_OUTPUT_CAP,
  libPath,
  prepareScriptDir,
  protocolDir,
  protocolsRoot,
  removeScriptDir,
  runScript,
  scriptEnv,
  writeScriptLib,
} from "./script";

const SCOPE = "protocols";
let started = false;

export async function startProtocols(): Promise<void> {
  if (started) return;
  started = true;
  try {
    const file = writeScriptLib(DATA_DIR);
    hostLog(SCOPE, "debug", `script helper written`, { file });
  } catch (e) {
    hostLog(SCOPE, "warn", "could not write the protocol script helper", { error: e });
  }
  try {
    const stale = mk2.failStaleProtocolRuns("daemon restarted");
    if (stale) hostLog(SCOPE, "info", `marked ${stale} stale run(s) failed`);
  } catch (e) {
    hostLog(SCOPE, "warn", "failStaleProtocolRuns failed", { error: e });
  }
  startScheduler();
  const active = mk2.listActiveProtocols().length;
  hostLog(SCOPE, "info", `protocols ready — ${active} active`);
}

export async function stopProtocols(): Promise<void> {
  if (!started) return;
  started = false;
  stopScheduler();
  try {
    const n = await Promise.race([cancelAll("daemon shutting down"), new Promise<number>((r) => setTimeout(() => r(-1), 5_000))]);
    if (n > 0) hostLog(SCOPE, "info", `cancelled ${n} running protocol run(s)`);
  } catch (e) {
    hostLog(SCOPE, "warn", "cancelAll failed", { error: e });
  }
}

export function protocolsStats() {
  return { started, scheduler: schedulerStats() };
}
