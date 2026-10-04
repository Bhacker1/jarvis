// Presence module — wake word + ambient listening on the Mac, barge-in, test.
// Boot hooks: startPresence()/stopPresence() (mk2/boot.ts, after 'voice').
export {
  startPresence,
  stopPresence,
  startEars,
  stopEars,
  isEarsRunning,
  getPresenceStatus,
  readPresenceSettings,
  applyPresenceSettings,
  runPresenceTest,
  ensureHelperCompiled,
  helperStatus,
  presenceInstructions,
  presenceState,
  HELPER_SOURCE,
  HELPER_PLIST,
  HELPER_BIN,
  HELPER_BIN_DIR,
  LEVEL_MS,
  TEST_LINE,
  TEST_WINDOW_MS,
} from "./ears";
export type { EarsDeps, HelperChild } from "./ears";
export { parseHelperLine, LineSplitter, helperCommand } from "./helper-protocol";
export type { HelperEvent } from "./helper-protocol";
export { BargeInGate } from "./barge";
export type { BargeInGateOptions } from "./barge";
