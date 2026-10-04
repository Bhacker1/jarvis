// Barge-in gate for the Mac ears. The implementation lives in @jarvis/shared so
// the PWA runs the identical detector against its Web Audio analyser; this module
// keeps the daemon-local import path.
export { BargeInGate } from "@jarvis/shared";
export type { BargeInGateOptions } from "@jarvis/shared";
