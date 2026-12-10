// Host glue between @jarvis/core contracts and daemon state. Builds the
// ConnectorContext / ToolContext objects every connector, channel and tool
// receives, backed by settings, encrypted secrets, the events table and the
// daemon logger. The agent-service wires the event listener and the tool
// executor at boot via `setEventListener` / `setToolExecutor`.
import type {
  Actor,
  ConnectorContext,
  JarvisEventInput,
  ToolContext,
  ToolResult,
} from "@jarvis/core";
import type { JarvisEvent } from "@jarvis/shared";
import { DATA_DIR } from "../config";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import { setSecret, getSecret as readSecret } from "../secrets";
import { err, log as info, warn } from "../util/log";
import { speak as voiceSpeak, transcribe as voiceTranscribe } from "../voice";
import { OGG_OPUS_MEDIA_TYPE, synthesizeToOggOpus, synthesizeVoiceNotes } from "../voice/tts-export";

export {
  MK2_VERSION,
  getConnectorStats,
  getProviderInfo,
  setConnectorStatsGetter,
  setProviderInfoGetter,
} from "./status";

// ---------------------------------------------------------------------------
// pluggable hooks
// ---------------------------------------------------------------------------

export type EventListener = (event: JarvisEvent) => void;
export type ToolExecutor = (name: string, input: unknown, ctx: ToolContext) => Promise<ToolResult>;

let eventListener: EventListener | null = null;
let toolExecutor: ToolExecutor | null = null;

/** The pulse bus registers itself here; every `ctx.emit()` reaches it after persistence. */
export function setEventListener(fn: EventListener | null) {
  eventListener = fn;
}

/** The registry/agent-service registers the policy-applying executor here. */
export function setToolExecutor(fn: ToolExecutor | null) {
  toolExecutor = fn;
}

export const hasToolExecutor = () => toolExecutor !== null;

// ---------------------------------------------------------------------------
// logging (never logs secret-looking values)
// ---------------------------------------------------------------------------

export type LogLevel = "debug" | "info" | "warn" | "error";

const SECRET_KEY_RE = /(secret|token|password|passwd|apikey|api_key|authorization|cookie|private)/i;
const DEBUG = /^(1|true|yes)$/i.test(process.env.JARVIS_DEBUG ?? "");

/** Redacts values whose key looks sensitive; truncates long strings. */
export function redactExtra(extra?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    // A numeric `…Tokens` field is a token count (usage, context size), not a credential.
    if (SECRET_KEY_RE.test(k) && !(typeof v === "number" && /tokens$/i.test(k))) {
      out[k] = "[redacted]";
    } else if (typeof v === "string" && v.length > 500) {
      out[k] = `${v.slice(0, 500)}…(${v.length} chars)`;
    } else if (v instanceof Error) {
      out[k] = v.message;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function hostLog(scope: string, level: LogLevel, msg: string, extra?: Record<string, unknown>) {
  const safe = redactExtra(extra);
  const parts: unknown[] = [`[${scope}]`, msg];
  if (safe && Object.keys(safe).length) parts.push(safe);
  switch (level) {
    case "debug":
      if (DEBUG) info(...parts);
      break;
    case "info":
      info(...parts);
      break;
    case "warn":
      warn(...parts);
      break;
    case "error":
      err(...parts);
      break;
  }
}

// ---------------------------------------------------------------------------
// settings + secrets
// ---------------------------------------------------------------------------

function getSetting<T = unknown>(key: string, fallback: T): T {
  try {
    const v = repo.getSetting<T | null>(key, null);
    return v === null || v === undefined ? fallback : v;
  } catch (e) {
    hostLog("host", "warn", `getSetting(${key}) failed`, { error: e });
    return fallback;
  }
}

function setSetting(key: string, value: unknown) {
  repo.setSetting(key, value);
}

/** Decrypts a secret; an empty string is treated as "not set". Never throws. */
export function getSecretSafe(key: string): string | null {
  try {
    const v = readSecret(key);
    return v && v.length > 0 ? v : null;
  } catch (e) {
    hostLog("host", "warn", `secret "${key}" could not be decrypted (master key changed?)`, { error: e });
    return null;
  }
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

/**
 * Persist an event (deduped by fingerprint within 24h) and hand it to the bus
 * listener. Returns the stored event, or null when it was deduped or invalid.
 */
export function emitEvent(input: JarvisEventInput, scope = "host"): JarvisEvent | null {
  if (!input || typeof input.type !== "string" || !input.type.trim()) {
    hostLog(scope, "warn", "emit() ignored an event without a type");
    return null;
  }
  let stored: JarvisEvent;
  try {
    const res = mk2.insertEvent({
      ...input,
      title: (input.title ?? input.type).toString().slice(0, 300),
      source: input.source || scope,
    });
    if (res.deduped) {
      hostLog(scope, "debug", `event deduped: ${input.type}`, { fingerprint: res.event.fingerprint });
      return null;
    }
    stored = res.event;
  } catch (e) {
    hostLog(scope, "error", `failed to persist event ${input.type}`, { error: e });
    return null;
  }
  if (eventListener) {
    try {
      eventListener(stored);
    } catch (e) {
      hostLog(scope, "error", `event listener threw for ${stored.type}`, { error: e });
    }
  }
  return stored;
}

// ---------------------------------------------------------------------------
// tracked timers (so shutdown can stop every connector poller)
// ---------------------------------------------------------------------------

const timers = new Map<ReturnType<typeof setInterval>, string>();

/**
 * setInterval that (a) swallows + logs callback errors, (b) is unref'd so it
 * never keeps the process alive alone, (c) is tracked for `stopAllTimers()`.
 * Returns a stop function (idempotent).
 */
export function trackedSetInterval(scope: string, fn: () => void, ms: number): () => void {
  const interval = Math.max(250, Number(ms) || 0);
  const handle = setInterval(() => {
    try {
      const r = fn() as unknown;
      if (r && typeof (r as Promise<unknown>).then === "function") {
        (r as Promise<unknown>).catch((e) => hostLog(scope, "error", "interval callback rejected", { error: e }));
      }
    } catch (e) {
      hostLog(scope, "error", "interval callback threw", { error: e });
    }
  }, interval);
  (handle as unknown as { unref?: () => void }).unref?.();
  timers.set(handle, scope);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(handle);
    timers.delete(handle);
  };
}

/** Clears every tracked interval. Call from the daemon's shutdown path. */
export function stopAllTimers(): number {
  const n = timers.size;
  for (const h of timers.keys()) clearInterval(h);
  timers.clear();
  return n;
}

export const activeTimerCount = () => timers.size;

// ---------------------------------------------------------------------------
// context factories
// ---------------------------------------------------------------------------

/** ctx.speak → the voice module (Kokoro, queued; `say` fallback). */
async function hostSpeak(text: string, opts?: { voice?: string; speed?: number }): Promise<void> {
  await voiceSpeak(text, opts);
}

/** ctx.transcribe → the voice module (local Whisper; preloaded at boot once cached, else loads on first use). */
async function hostTranscribe(audio: Uint8Array, opts?: { mediaType?: string; language?: string }): Promise<{ text: string; durationSec: number; ms: number; cold: boolean }> {
  const r = await voiceTranscribe(audio, opts);
  return { text: r.text, durationSec: r.durationSec, ms: r.ms, cold: r.cold };
}

/** ctx.synthesize → the voice module (Kokoro → ffmpeg ogg/opus; nothing is played). */
async function hostSynthesize(text: string, opts?: { voice?: string; speed?: number }): Promise<{ audio: Uint8Array; mediaType: string; durationSec: number }> {
  const r = await synthesizeToOggOpus(text, opts);
  return { audio: r.ogg, mediaType: OGG_OPUS_MEDIA_TYPE, durationSec: r.durationSec };
}

/** ctx.synthesizeVoiceNotes → the voice module (1-3 ogg/opus notes, yielded in order; the next synthesizes while one uploads). */
async function* hostSynthesizeVoiceNotes(text: string, opts?: { voice?: string; speed?: number; chunking?: "auto" | "single" }): AsyncGenerator<{ audio: Uint8Array; mediaType: string; durationSec: number; index: number; last: boolean }> {
  for await (const n of synthesizeVoiceNotes(text, opts)) {
    yield { audio: n.ogg, mediaType: OGG_OPUS_MEDIA_TYPE, durationSec: n.durationSec, index: n.index, last: n.last };
  }
}

/**
 * Context handed to `connector.status()/tools()/eventSources()`. `scope` is the
 * connector id (used as log prefix and default event source).
 */
export function makeConnectorContext(scope = "connector"): ConnectorContext {
  return {
    dataDir: DATA_DIR,
    getSecret: getSecretSafe,
    setSecret: (k, v) => setSecret(k, v),
    getSetting,
    setSetting,
    emit: (e) => void emitEvent({ ...e, source: e.source || scope }, scope),
    log: (level, msg, extra) => hostLog(scope, level, msg, extra),
    setInterval: (fn, ms) => trackedSetInterval(scope, fn, ms),
    speak: hostSpeak,
    transcribe: hostTranscribe,
    synthesize: hostSynthesize,
    synthesizeVoiceNotes: hostSynthesizeVoiceNotes,
  };
}

export interface ToolContextOptions {
  /** Cooperative cancellation for long tools. */
  signal?: AbortSignal;
  /** Log prefix; defaults to a description of the actor. */
  scope?: string;
}

function describeActor(actor: Actor): string {
  switch (actor.kind) {
    case "agent":
      return `agent:${actor.conversationId.slice(0, 8)}`;
    case "pulse":
      return `pulse:${actor.pulseId.slice(0, 8)}`;
    case "protocol":
      return `protocol:${actor.protocolId.slice(0, 8)}`;
    case "user":
      return `user:${actor.via}`;
    default:
      return "system";
  }
}

/**
 * Context handed to `tool.run()`. `callTool` delegates to the registered
 * executor (policy + approvals + audit live there); before it is wired, calls
 * resolve to an error result rather than throwing.
 */
export function makeToolContext(actor: Actor, channel?: string, opts: ToolContextOptions = {}): ToolContext {
  const scope = opts.scope ?? describeActor(actor);
  const ctx: ToolContext = {
    actor,
    channel,
    dataDir: DATA_DIR,
    getSecret: getSecretSafe,
    setSecret: (k, v) => setSecret(k, v),
    getSetting,
    setSetting,
    emit: (e) => void emitEvent({ ...e, source: e.source || scope }, scope),
    log: (level, msg, extra) => hostLog(scope, level, msg, extra),
    signal: opts.signal,
    speak: hostSpeak,
    transcribe: hostTranscribe,
    synthesize: hostSynthesize,
    synthesizeVoiceNotes: hostSynthesizeVoiceNotes,
    async callTool(name, input) {
      if (!toolExecutor) {
        return {
          content: [{ type: "text", text: `Tool "${name}" cannot be called: the tool executor is not wired yet.` }],
          isError: true,
          summary: "tool executor not available",
        };
      }
      try {
        return await toolExecutor(name, input, ctx);
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        hostLog(scope, "error", `callTool(${name}) failed`, { error: message });
        return { content: [{ type: "text", text: `Tool "${name}" failed: ${message}` }], isError: true, summary: message };
      }
    },
  };
  return ctx;
}

/** Convenience for REST/UI-originated calls. */
export const userActor = (via = "web"): Actor => ({ kind: "user", via });
export const systemActor: Actor = { kind: "system" };
