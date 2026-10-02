// Mark II boot hub. index.ts calls bootMk2() after ensureSchema() and
// shutdownMk2() on exit. Each module exports start*/stop* from its index.ts.
import { log, warn } from "../util/log";
import { stopAllTimers } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { startConnectors, stopConnectors, refreshStatuses } from "../connectors";
import { startAgent, stopAgent } from "../agent";
import { startMemory, stopMemory } from "../memory";
import { startChannels, stopChannels } from "../channels";
import { startProtocols, stopProtocols } from "../protocols";
import { startPulse, stopPulse } from "../pulse";
import { startVoice, stopVoice } from "../voice";

const ORDER: [string, () => Promise<void>, () => Promise<void>][] = [
  ["connectors", startConnectors, stopConnectors], // registry + host connectors + MCP
  ["voice", startVoice, stopVoice], // Kokoro TTS (preloads in the background; never blocks boot)
  ["agent", startAgent, stopAgent], // provider, executor, approvals, conversations
  ["memory", startMemory, stopMemory],
  ["channels", startChannels, stopChannels],
  ["protocols", startProtocols, stopProtocols],
  ["pulse", startPulse, stopPulse], // last: needs everything above
];

export async function bootMk2() {
  try {
    mk2.expireApprovals();
    mk2.failStaleProtocolRuns?.();
  } catch (e) {
    warn("mk2 housekeeping failed:", (e as Error).message);
  }
  for (const [name, start] of ORDER) {
    try {
      await start();
      log(`mk2: ${name} started`);
    } catch (e) {
      warn(`mk2: ${name} failed to start:`, (e as Error).message);
    }
  }
  // Connector statuses were first computed before the later modules (pulse, protocols)
  // existed; recompute now so meta connectors report "ready".
  refreshStatuses({ force: true }).catch((e) => warn("mk2: status refresh failed:", (e as Error).message));
}

export async function shutdownMk2() {
  for (const [name, , stop] of [...ORDER].reverse()) {
    try {
      await stop();
    } catch (e) {
      warn(`mk2: ${name} failed to stop:`, (e as Error).message);
    }
  }
  stopAllTimers();
}
