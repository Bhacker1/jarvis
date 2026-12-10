// Mark II boot hub. index.ts calls bootMk2() after ensureSchema() and
// shutdownMk2() on exit. Each module exports start*/stop* from its index.ts.
import { log, warn } from "../util/log";
import { stopAllTimers, trackedSetInterval } from "../core/host";
import * as mk2 from "../db/repo-mk2";
import { PULSE_CONVERSATION_ID } from "@jarvis/shared";
import { startConnectors, stopConnectors, refreshStatuses } from "../connectors";
import { startAgent, stopAgent } from "../agent";
import { startMemory, stopMemory } from "../memory";
import { startKnowledge, stopKnowledge } from "../knowledge";
import { startChannels, stopChannels } from "../channels";
import { startNodes, stopNodes } from "../nodes";
import { startCalls, stopCalls } from "../calls";
import { startProtocols, stopProtocols } from "../protocols";
import { startPulse, stopPulse } from "../pulse";
import { startVoice, stopVoice } from "../voice";
import { startPresence, stopPresence } from "../presence";
import { startSchool, stopSchool } from "../school";

const ORDER: [string, () => Promise<void>, () => Promise<void>][] = [
  ["connectors", startConnectors, stopConnectors], // registry + host connectors + MCP
  ["voice", startVoice, stopVoice], // Kokoro TTS (preloads in the background; never blocks boot)
  ["presence", startPresence, stopPresence], // Mac ears: wake word + ambient listening (off by default)
  ["agent", startAgent, stopAgent], // provider, executor, approvals, conversations
  ["memory", startMemory, stopMemory],
  ["knowledge", startKnowledge, stopKnowledge], // embeddings + ingest + dreaming (needs memory)
  ["channels", startChannels, stopChannels],
  ["nodes", startNodes, stopNodes], // hub ⇄ Mac node registry (/node/ws); node connectors/channels register at runtime
  ["calls", startCalls, stopCalls], // PWA "JARVIS is calling" (needs channels + push)
  ["protocols", startProtocols, stopProtocols],
  ["school", startSchool, stopSchool], // Classroom + PowerSchool poller and reminders, plain code (needs channels)
  ["pulse", startPulse, stopPulse], // last: needs everything above
];

/** How long each module's stop() may take before shutdown moves on without it. */
export const MODULE_STOP_TIMEOUT_MS = 4_000;
const HOUSEKEEPING_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Pulse-conversation messages to retain: HISTORY_LIMIT (60) replay + the 200-row summary window. */
const PULSE_HISTORY_KEEP = 260;

/**
 * Periodic DB housekeeping. Nothing here touches unhandled events or the
 * main conversation: it drops handled events + pulse rows older than 30 days,
 * tool-call rows older than 90 days, and trims the dedicated pulse
 * conversation (every pulse turn appends user/assistant/tool messages that
 * are otherwise kept forever).
 */
export function runHousekeeping(): { events: number; pulses: number; toolCalls: number; pulseMessages: number } {
  const out = { events: 0, pulses: 0, toolCalls: 0, pulseMessages: 0 };
  const step = (name: keyof typeof out, fn: () => number) => {
    try {
      out[name] = fn();
    } catch (e) {
      warn(`mk2 housekeeping (${name}) failed:`, (e as Error).message);
    }
  };
  step("events", () => mk2.pruneEvents());
  step("pulses", () => mk2.prunePulses());
  step("toolCalls", () => mk2.pruneToolCalls());
  step("pulseMessages", () => (mk2.getConversation(PULSE_CONVERSATION_ID) ? mk2.trimConversation(PULSE_CONVERSATION_ID, PULSE_HISTORY_KEEP) : 0));
  const total = out.events + out.pulses + out.toolCalls + out.pulseMessages;
  if (total > 0) log(`mk2: housekeeping pruned ${out.events} events, ${out.pulses} pulses, ${out.toolCalls} tool calls, ${out.pulseMessages} pulse messages`);
  return out;
}

export async function bootMk2() {
  try {
    mk2.expireApprovals();
    mk2.failStaleProtocolRuns?.();
  } catch (e) {
    warn("mk2 housekeeping failed:", (e as Error).message);
  }
  runHousekeeping();
  trackedSetInterval("housekeeping", runHousekeeping, HOUSEKEEPING_INTERVAL_MS);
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

function withStopTimeout(name: string, p: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      warn(`mk2: ${name} did not stop within ${ms}ms; continuing shutdown`);
      resolve();
    }, ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Stops every module in reverse boot order. A module whose stop() hangs (an
 * MCP child ignoring close, a Telegram long-poll) is abandoned after
 * MODULE_STOP_TIMEOUT_MS so the rest of shutdown still runs; index.ts puts a
 * hard deadline around the whole thing.
 */
export async function shutdownMk2(stopTimeoutMs = MODULE_STOP_TIMEOUT_MS) {
  for (const [name, , stop] of [...ORDER].reverse()) {
    try {
      await withStopTimeout(name, Promise.resolve().then(stop), stopTimeoutMs);
    } catch (e) {
      warn(`mk2: ${name} failed to stop:`, (e as Error).message);
    }
  }
  stopAllTimers();
}
