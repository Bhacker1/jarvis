// Pulse — proactive engine (spec §7). mk2/boot.ts calls startPulse/stopPulse;
// the connectors host registers `pulseConnector`; routes/pulse.ts and the
// briefing module use the engine helpers.
export {
  startPulse,
  stopPulse,
  runHeartbeat,
  runPulseTurn,
  deliverNotification,
  isQuietHours,
  getQuietStatus,
  snooze,
  getPulseSources,
  getPulseSourcesAsync,
  schedule,
  scheduleFollowup,
  listFollowups,
  injectEvent,
  engineStats,
  isRunning,
  nextHeartbeatAt,
  pulseSettings,
  pulseToolFilter,
  recentlyNotifiedFingerprints,
  setRunTurnForTests,
  setChannelSenderForTests,
  PULSE_ALLOWED_WRITE_TOOLS,
  PULSE_MAX_ITERATIONS,
  QUIET_UNTIL_SETTING,
} from "./engine";
export type { DeliveryResult, NotificationInput, PulseSettings, PulseTurnRequest, PulseTurnResult, RunTurnFn, Urgency } from "./engine";
export { pulseConnector } from "./connector";
export { quietStatus, isQuietAt, inQuietWindow, parseHHMM, formatHHMM, hourBucket, dayKey, localMinutes } from "./quiet";
export type { QuietConfig, QuietStatus } from "./quiet";
export { renderEvents, deriveDecision, deriveText, buildGuidance, emptyFlags } from "./render";
export type { PulseFlags } from "./render";
export { Debouncer } from "./scheduler";
export type { SchedulerTimers } from "./scheduler";
