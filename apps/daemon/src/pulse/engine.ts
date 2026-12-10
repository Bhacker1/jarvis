// The Pulse engine (spec §7): coalesces bus events, runs a pulse turn on the
// agent with a restricted tool set, records every decision, and delivers
// notifications to the user's channels while enforcing quiet hours.
//
// Cross-module contracts (implemented concurrently by other agents; every use is
// lazy + defensive so the daemon boots even when they land later):
//   ../agent    → runAgentTurn(opts)                       (pulse turns)
//   ../channels → sendToChannel(channelId, target, msg)    (delivery)
//   ../connectors → getEventSourceStatuses()/listEventSources() (optional, feed)
import { getCliRateLimit, type Actor, type JarvisEventInput, type Tool } from "@jarvis/core";
import type { JarvisEvent, Pulse, PulseSourceStatus } from "@jarvis/shared";
import { bus } from "../core/bus";
import { emitEvent, hostLog, setEventListener, trackedSetInterval } from "../core/host";
import * as repo from "../db/repo";
import * as mk2 from "../db/repo-mk2";
import { MK2_SETTING_DEFAULTS } from "../server/routes/settings";
import { hub } from "../server/ws";
import { now as nowMs, uuid } from "../util/ids";
import { dayKey, hourBucket, quietStatus, type QuietStatus } from "./quiet";
import {
  buildGuidance,
  deriveDecision,
  deriveText,
  emptyFlags,
  hasBriefing,
  isHeartbeatOnly,
  renderEvents,
  type PulseFlags,
} from "./render";
import { Debouncer } from "./scheduler";
import { FAILURE_WAKES_SETTING, pruneFailureWakes, wakeDecision, type WakeDecision } from "./wake";
import { PULSE_ALWAYS_LOAD } from "../agent/core-tools";

const SCOPE = "pulse";
const DAY_MS = 24 * 60 * 60 * 1000;
export const PULSE_MAX_ITERATIONS = 8;
export const FOLLOWUPS_SETTING = "pulse.followups";
export const QUIET_UNTIL_SETTING = "pulse.quietUntil";

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

export interface PulseSettings {
  intervalMin: number;
  debounceSec: number;
  quietStart: string;
  quietEnd: string;
  quietUntil: number | null;
  channels: string[];
  /** Model for pulse turns: setting `pulse.model` (default: a Sonnet-class model). */
  model: string | null;
  agentModel: string;
  timezone: string;
  briefingHour: number;
}

function setting<T>(key: string, fallback: T): T {
  try {
    const v = repo.getSetting<T | null>(key, null);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

export function pulseSettings(): PulseSettings {
  const d = MK2_SETTING_DEFAULTS;
  const channels = setting<unknown>("pulse.channels", d["pulse.channels"]);
  const quietUntil = setting<unknown>(QUIET_UNTIL_SETTING, null);
  return {
    intervalMin: Math.max(1, Number(setting("pulse.intervalMin", d["pulse.intervalMin"])) || d["pulse.intervalMin"]),
    debounceSec: Math.max(0, Number(setting("pulse.debounceSec", d["pulse.debounceSec"])) || 0),
    quietStart: String(setting("pulse.quietStart", d["pulse.quietStart"])),
    quietEnd: String(setting("pulse.quietEnd", d["pulse.quietEnd"])),
    quietUntil: typeof quietUntil === "number" && Number.isFinite(quietUntil) ? quietUntil : null,
    channels: Array.isArray(channels) && channels.length ? channels.map(String) : [...d["pulse.channels"]],
    model: (setting<string | null>("pulse.model", null) || d["pulse.model"] || null) as string | null,
    agentModel: String(setting("agent.model", d["agent.model"])),
    timezone: String(setting("timezone", d.timezone)),
    briefingHour: Number(setting("briefingHour", 8)),
  };
}

// ---------------------------------------------------------------------------
// quiet hours
// ---------------------------------------------------------------------------

export function getQuietStatus(now: number = nowMs()): QuietStatus {
  const s = pulseSettings();
  return quietStatus({ quietStart: s.quietStart, quietEnd: s.quietEnd, quietUntil: s.quietUntil, timezone: s.timezone }, now);
}

/** True during the configured quiet window or an active snooze. */
export function isQuietHours(now: number | Date = nowMs()): boolean {
  return getQuietStatus(typeof now === "number" ? now : now.getTime()).quiet;
}

/** Snooze notifications for `minutes` (0 clears). Returns the new quietUntil (null when cleared). */
export function snooze(minutes: number, now: number = nowMs()): number | null {
  const m = Math.max(0, Math.floor(Number(minutes) || 0));
  const until = m > 0 ? now + m * 60_000 : null;
  repo.setSetting(QUIET_UNTIL_SETTING, until);
  hostLog(SCOPE, "info", until ? `quiet until ${new Date(until).toISOString()}` : "quiet snooze cleared");
  return until;
}

// ---------------------------------------------------------------------------
// delivery
// ---------------------------------------------------------------------------

export type Urgency = "low" | "normal" | "high";

export interface NotificationInput {
  text: string;
  urgency?: Urgency;
  /** One channel id to narrow delivery; default = settings pulse.channels. */
  channel?: string;
  /** Who produced it ("pulse", "briefing", "protocol:<id>", …). */
  source: string;
}

export interface DeliveryResult {
  /** Channels that accepted the message. */
  delivered: string[];
  /** Channels that failed (id → reason). */
  failed: Record<string, string>;
  /** True when quiet hours held the message back (feed-only). */
  suppressed: boolean;
  urgency: Urgency;
  /** calls.onHighUrgency outcome; set only when the high-urgency call hook ran. */
  call?: { placed: boolean; callId?: string; backend?: string; reason?: string };
}

type ChannelSender = (channelId: string, target: string | undefined, msg: { text: string; urgency: Urgency }) => Promise<void>;

let channelSenderOverride: ChannelSender | null = null;
/** Tests: capture deliveries instead of touching real channels. */
export function setChannelSenderForTests(fn: ChannelSender | null) {
  channelSenderOverride = fn;
}

async function loadChannelSender(): Promise<ChannelSender | null> {
  if (channelSenderOverride) return channelSenderOverride;
  try {
    const mod = (await import("../channels")) as unknown as Record<string, unknown>;
    const fn = mod.sendToChannel;
    if (typeof fn === "function") return fn as ChannelSender;
  } catch (e) {
    hostLog(SCOPE, "debug", "channels module not loadable", { error: e });
  }
  return null;
}

type HighUrgencyCaller = (input: { text: string; source?: string }) => Promise<
  { ok: true; call: { id: string; backend: string }; note?: string } | { ok: false; reason: string }
>;

let highUrgencyCallerOverride: HighUrgencyCaller | null = null;
/** Tests: capture calls.onHighUrgency calls instead of ringing anyone. */
export function setHighUrgencyCallerForTests(fn: HighUrgencyCaller | null) {
  highUrgencyCallerOverride = fn;
}

async function loadHighUrgencyCaller(): Promise<HighUrgencyCaller | null> {
  if (highUrgencyCallerOverride) return highUrgencyCallerOverride;
  try {
    const mod = (await import("../calls")) as unknown as Record<string, unknown>;
    const fn = mod.callForHighUrgency;
    if (typeof fn === "function") return fn as HighUrgencyCaller;
    hostLog(SCOPE, "debug", "calls.callForHighUrgency not available");
  } catch (e) {
    hostLog(SCOPE, "debug", "calls module not loadable", { error: e });
  }
  return null;
}

/** Fallbacks when the channels module is not wired (yet). */
async function fallbackSend(channelId: string, msg: { text: string; urgency: Urgency }): Promise<boolean> {
  switch (channelId) {
    case "web":
      hub.global("notification", { text: msg.text, urgency: msg.urgency, source: SCOPE });
      return true;
    case "push": {
      try {
        const push = (await import("../push")) as unknown as { sendPushToAll?: (p: { title: string; body: string; url?: string }) => Promise<unknown> };
        if (typeof push.sendPushToAll === "function") {
          await push.sendPushToAll({ title: "JARVIS", body: msg.text, url: "/pulse" });
          return true;
        }
      } catch (e) {
        hostLog(SCOPE, "warn", "push fallback failed", { error: e });
      }
      return false;
    }
    default:
      return false;
  }
}

/**
 * Deliver a notification to the user's channels. Quiet hours are enforced here
 * (not only in the prompt): anything below urgency "high" is downgraded to
 * feed-only while quiet. A delivered "high" notification may also ring the
 * owner (calls.onHighUrgency; see `result.call`). Never throws.
 */
export async function deliverNotification(input: NotificationInput): Promise<DeliveryResult> {
  const text = (input.text ?? "").toString().trim();
  const urgency: Urgency = input.urgency === "low" || input.urgency === "high" ? input.urgency : "normal";
  const result: DeliveryResult = { delivered: [], failed: {}, suppressed: false, urgency };
  if (!text) {
    result.failed["*"] = "empty text";
    return result;
  }
  const settings = pulseSettings();
  const channels = input.channel ? [input.channel] : settings.channels;

  if (urgency !== "high" && getQuietStatus().quiet) {
    result.suppressed = true;
    hostLog(SCOPE, "info", "quiet hours: notification held in feed", { urgency, source: input.source });
    hub.global("notification", { text, urgency, source: input.source, suppressed: true, reason: "quiet_hours" });
    return result;
  }

  const sender = await loadChannelSender();
  const msg = { text, urgency };
  await Promise.all(
    channels.map(async (channelId) => {
      try {
        if (sender) {
          await sender(channelId, undefined, msg);
          result.delivered.push(channelId);
          return;
        }
        if (await fallbackSend(channelId, msg)) {
          result.delivered.push(channelId);
        } else {
          result.failed[channelId] = "channels module not available";
        }
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        result.failed[channelId] = message;
        hostLog(SCOPE, "warn", `delivery to ${channelId} failed`, { error: message });
      }
    }),
  );
  if (result.delivered.length === 0) {
    hostLog(SCOPE, "warn", "notification reached no channel", { failed: result.failed, source: input.source });
  }
  // calls.onHighUrgency: the caller owns the policy (enabled, dedupe, quiet, limits, backend).
  // Skipped when the "call" channel already rang the owner for this text.
  if (urgency === "high" && !channels.includes("call")) {
    try {
      const caller = await loadHighUrgencyCaller();
      if (caller) {
        const r = await caller({ text, source: input.source });
        result.call = r.ok ? { placed: true, callId: r.call.id, backend: r.call.backend } : { placed: false, reason: r.reason };
      }
    } catch (e) {
      result.call = { placed: false, reason: (e as Error)?.message ?? String(e) };
      hostLog(SCOPE, "warn", "high-urgency call failed", { error: e, source: input.source });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// per-pulse decision tracking (set by the connector's tools)
// ---------------------------------------------------------------------------

const activePulses = new Map<string, PulseFlags>();

export function pulseFlags(pulseId: string): PulseFlags | null {
  return activePulses.get(pulseId) ?? null;
}

export function pulseIdOf(actor: Actor | undefined): string | null {
  return actor && actor.kind === "pulse" ? actor.pulseId : null;
}

/** Called by the `notify` tool. Records the outcome against the running pulse. */
export function recordNotify(pulseId: string | null, text: string, res: DeliveryResult) {
  if (!pulseId) return;
  const f = activePulses.get(pulseId);
  if (!f) return;
  f.notifyText = text;
  if (res.suppressed) f.suppressed = true;
  if (res.delivered.length) {
    f.notified = true;
    f.channels.push(...res.delivered);
  }
}

export function recordStayQuiet(pulseId: string | null, reason: string) {
  if (!pulseId) return;
  const f = activePulses.get(pulseId);
  if (f) f.stayQuietReason = reason;
}

export function recordAction(pulseId: string | null, toolName: string) {
  if (!pulseId) return;
  const f = activePulses.get(pulseId);
  if (f && !f.acted.includes(toolName)) f.acted.push(toolName);
}

/**
 * The agent's audit sink emits `tool_called` on the internal bus for every tool
 * run; successful allowed-write tools inside a pulse turn count as "acted".
 * Subscribed for the engine's lifetime (idempotent).
 */
let toolCalledOff: (() => void) | null = null;
function subscribeToolCalls() {
  if (toolCalledOff) return;
  toolCalledOff = bus.on("tool_called", ({ record }) => {
    const pulseId = pulseIdOf(record?.actor);
    if (!pulseId || record.isError) return;
    if ((PULSE_ALLOWED_WRITE_TOOLS as readonly string[]).includes(record.toolName)) recordAction(pulseId, record.toolName);
  });
}

export function recordFollowup(pulseId: string | null) {
  if (!pulseId) return;
  const f = activePulses.get(pulseId);
  if (f) f.followups += 1;
}

// ---------------------------------------------------------------------------
// the agent turn
// ---------------------------------------------------------------------------

/** What we pass to ../agent runAgentTurn (its author implements this shape). */
export interface PulseTurnRequest {
  conversationId: string;
  input: { text: string };
  channel: "pulse";
  actor: Actor;
  toolFilter: (tool: Tool) => boolean;
  extraGuidance: string;
  contextExtra: string;
  maxIterations: number;
  model: string;
  /** Each pulse stands alone: no earlier pulse turns, new CLI session. */
  freshSession: true;
  /** Tools whose schemas must be loaded up front (stay_quiet, notify, …). */
  alwaysLoad: readonly string[];
}

/** The subset of the agent's result we rely on (everything optional). */
export interface PulseTurnResult {
  status?: "succeeded" | "failed" | "cancelled" | "refused" | string;
  text?: string;
  error?: string;
  toolCalls?: { toolName?: string; name?: string; isError?: boolean }[];
}

export type RunTurnFn = (req: PulseTurnRequest) => Promise<PulseTurnResult | void>;

let runTurnOverride: RunTurnFn | null = null;
/** Tests: inject a fake agent turn. */
export function setRunTurnForTests(fn: RunTurnFn | null) {
  runTurnOverride = fn;
}

async function loadRunTurn(): Promise<RunTurnFn | null> {
  if (runTurnOverride) return runTurnOverride;
  try {
    const mod = (await import("../agent")) as unknown as Record<string, unknown>;
    const fn = mod.runAgentTurn;
    if (typeof fn === "function") return fn as RunTurnFn;
  } catch (e) {
    hostLog(SCOPE, "debug", "agent module not loadable", { error: e });
  }
  return null;
}

export const PULSE_ALLOWED_WRITE_TOOLS = ["create_task", "run_protocol", "remember"] as const;

export function pulseToolFilter(tool: Tool): boolean {
  return tool.risk === "read" || tool.connectorId === SCOPE || (PULSE_ALLOWED_WRITE_TOOLS as readonly string[]).includes(tool.name);
}

/** Fingerprints of events that were part of a notifying pulse in the last 24h. */
export function recentlyNotifiedFingerprints(now: number = nowMs()): string[] {
  const out = new Set<string>();
  try {
    for (const p of mk2.listPulses(200)) {
      if (p.createdAt < now - DAY_MS) break;
      if (!p.decision.startsWith("notify")) continue;
      for (const e of p.events) if (e.fingerprint) out.add(e.fingerprint);
    }
  } catch (e) {
    hostLog(SCOPE, "warn", "could not read recent pulses", { error: e });
  }
  return [...out];
}

export interface RunPulseOptions {
  /** Run even when there are no unhandled events (a heartbeat/manual trigger). */
  heartbeat?: boolean;
  reason?: string;
}

let chain: Promise<unknown> = Promise.resolve();
let lastPulseAt: number | null = null;
let turnsRun = 0;

/** Serialised: pulse turns never overlap. */
export function runPulseTurn(opts: RunPulseOptions = {}): Promise<Pulse | null> {
  const p = chain.then(() => doRunPulseTurn(opts));
  chain = p.catch(() => undefined);
  return p;
}

async function doRunPulseTurn(opts: RunPulseOptions): Promise<Pulse | null> {
  subscribeToolCalls();
  let events: JarvisEvent[];
  try {
    events = mk2.listUnhandledEvents(50);
  } catch (e) {
    hostLog(SCOPE, "error", "could not list unhandled events", { error: e });
    return null;
  }
  if (events.length === 0 && !opts.heartbeat) return null;

  const settings = pulseSettings();
  const now = nowMs();
  const pulseId = uuid();
  const flags = emptyFlags();
  activePulses.set(pulseId, flags);
  const quiet = getQuietStatus(now);
  const model = settings.model || settings.agentModel;
  const heartbeatOnly = isHeartbeatOnly(events);
  const briefing = hasBriefing(events);
  turnsRun += 1;

  const rendered = renderEvents(events, { now, timezone: settings.timezone });
  const guidance = buildGuidance({
    quiet,
    lastNotifying: safe(() => mk2.lastNotifyingPulse(), null),
    notifiedFingerprints: recentlyNotifiedFingerprints(now),
    heartbeatOnly,
    briefing,
    now,
    timezone: settings.timezone,
    channels: settings.channels,
  });
  const text =
    events.length === 0
      ? `Pulse check (${opts.reason ?? "heartbeat"}). No new events since the last pulse. Decide whether anything merits the user's attention; otherwise call stay_quiet.`
      : `Pulse check (${opts.reason ?? "events"}). ${events.length} new event${events.length === 1 ? "" : "s"} since the last pulse are listed in the context block. Review them, act silently where useful, then finish with exactly one of notify or stay_quiet.`;

  let assistantText: string | null = null;
  try {
    const run = await loadRunTurn();
    if (!run) {
      flags.errored = true;
      flags.errorMessage = "agent runtime unavailable";
      hostLog(SCOPE, "warn", "no agent runtime; pulse turn skipped", { events: events.length });
      await fallbackWithoutAgent(events, flags);
    } else {
      const res = await run({
        conversationId: mk2.getOrCreatePulseConversation().id,
        input: { text },
        channel: "pulse",
        actor: { kind: "pulse", pulseId },
        toolFilter: pulseToolFilter,
        extraGuidance: guidance,
        contextExtra: rendered,
        maxIterations: PULSE_MAX_ITERATIONS,
        model,
        freshSession: true,
        alwaysLoad: PULSE_ALWAYS_LOAD,
      });
      if (res && typeof res === "object") {
        assistantText = typeof res.text === "string" ? res.text : null;
        if (res.status && res.status !== "succeeded") {
          flags.errored = true;
          flags.errorMessage = res.error ?? `turn ${res.status}`;
        }
        if (Array.isArray(res.toolCalls)) {
          for (const c of res.toolCalls) {
            const name = c.toolName ?? c.name;
            if (name && !c.isError && (PULSE_ALLOWED_WRITE_TOOLS as readonly string[]).includes(name)) recordAction(pulseId, name);
          }
        }
        if (flags.errored && briefing && !flags.notified && !flags.suppressed) await fallbackWithoutAgent(events, flags);
      }
    }
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    flags.errored = true;
    flags.errorMessage = message;
    hostLog(SCOPE, "error", "pulse turn failed", { error: message });
    if (briefing) await fallbackWithoutAgent(events, flags).catch(() => undefined);
  } finally {
    activePulses.delete(pulseId);
  }

  const decision = deriveDecision(flags);
  const pulseText = deriveText(flags, assistantText);
  let pulse: Pulse | null = null;
  try {
    if (events.length) mk2.markEventsHandled(events.map((e) => e.id));
    pulse = mk2.insertPulse({
      events,
      decision,
      text: pulseText,
      channel: flags.channels.length ? Array.from(new Set(flags.channels)).join(",") : null,
      model,
    });
  } catch (e) {
    hostLog(SCOPE, "error", "could not persist pulse", { error: e });
  }
  lastPulseAt = nowMs();
  hostLog(SCOPE, "info", `pulse ${decision}`, { events: events.length, reason: opts.reason ?? "events", model });
  if (pulse) {
    try {
      hub.global("pulse", pulse);
    } catch {
      /* hub never throws, but be safe */
    }
    bus.emit("pulse_decided", { pulseId: pulse.id, decision, text: pulseText ?? undefined, channel: pulse.channel ?? undefined });
  }
  return pulse;
}

/**
 * When no agent can judge the events, still honour the one thing the user
 * explicitly scheduled: the daily briefing. Everything else stays in the feed.
 */
async function fallbackWithoutAgent(events: JarvisEvent[], flags: PulseFlags) {
  const due = events.filter((e) => e.type === "briefing.due");
  if (!due.length) return;
  const summary = due
    .map((e) => (typeof e.data?.summary === "string" ? e.data.summary : e.title))
    .filter(Boolean)
    .join("\n");
  if (!summary) return;
  const res = await deliverNotification({ text: summary, urgency: "normal", source: "briefing" });
  flags.notifyText = summary;
  if (res.delivered.length) {
    flags.notified = true;
    flags.channels.push(...res.delivered);
  } else if (res.suppressed) {
    flags.suppressed = true;
  }
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// heartbeat
// ---------------------------------------------------------------------------

let lastHeartbeatAt: number | null = null;
let heartbeatStop: (() => void) | null = null;
let briefingStop: (() => void) | null = null;
let briefingFiredDay = "";

/** Share of a subscription window above which background heartbeats stand down. */
export const USAGE_STAND_DOWN = 0.9;

/** Has any still-open window of the Claude subscription passed USAGE_STAND_DOWN (claude-cli only)? */
export function subscriptionNearlySpent(now: number = nowMs()): boolean {
  const limit = getCliRateLimit();
  if (!limit) return false;
  return Object.values(limit.windows).some((w) => (w.resetsAt === null || w.resetsAt > now) && w.utilization >= USAGE_STAND_DOWN);
}

export function nextHeartbeatAt(): number | null {
  if (!heartbeatStop) return null;
  const s = pulseSettings();
  const base = lastHeartbeatAt ?? startedAt ?? nowMs();
  return base + s.intervalMin * 60_000;
}

/**
 * Emit a heartbeat event and run a pulse turn now (bypassing the debounce).
 * Scheduled heartbeats dedupe per hour bucket; manual/tool triggers always run.
 */
export async function runHeartbeat(reason = "heartbeat"): Promise<{ pulseId: string } | null> {
  const now = nowMs();
  const s = pulseSettings();
  const scheduled = reason === "heartbeat" || reason === "interval";
  const fingerprint = scheduled ? `heartbeat-${hourBucket(now, s.timezone)}` : `heartbeat-${reason}-${now}`;
  // A scheduled heartbeat with nothing waiting is skipped outright in two cases: during
  // quiet hours (only "high" urgency may speak then, and events that matter wake the pulse
  // themselves), and when the Claude subscription window is nearly spent (the remaining
  // allowance is the user's, not the background loop's). Manual triggers always run.
  if (scheduled && safe(() => mk2.countUnhandledEvents(), 1) === 0) {
    const why = getQuietStatus(now).quiet ? "quiet hours" : subscriptionNearlySpent(now) ? "subscription usage above 90%" : null;
    if (why) {
      lastHeartbeatAt = now;
      hostLog(SCOPE, "debug", `scheduled heartbeat skipped: ${why}`, { reason });
      return null;
    }
  }
  lastHeartbeatAt = now;
  suppressScheduleOnce = true;
  let emitted: ReturnType<typeof emitEvent> = null;
  try {
    emitted = emitEvent(
      {
        type: "pulse.heartbeat",
        title: "Heartbeat",
        source: SCOPE,
        urgency: "low",
        fingerprint,
        data: { reason, at: now },
      },
      SCOPE,
    );
  } finally {
    suppressScheduleOnce = false;
  }
  debouncer?.cancel();
  // A scheduled heartbeat already seen this hour (deduped) with nothing else pending
  // has nothing for the model to look at: skip the turn instead of spending tokens.
  if (!emitted && safe(() => mk2.countUnhandledEvents(), 1) === 0) {
    hostLog(SCOPE, "debug", "heartbeat deduped and no unhandled events; pulse turn skipped", { reason });
    return null;
  }
  const pulse = await runPulseTurn({ heartbeat: true, reason });
  return pulse ? { pulseId: pulse.id } : null;
}

function heartbeatTick() {
  const s = pulseSettings();
  const base = lastHeartbeatAt ?? startedAt ?? 0;
  if (nowMs() - base < s.intervalMin * 60_000) return;
  runHeartbeat("heartbeat").catch((e) => hostLog(SCOPE, "error", "heartbeat failed", { error: e }));
}

/**
 * Daily briefing safety net: `modules/briefing.ts` owns the scheduler and emits
 * `briefing.due`; this tick only fires when that module did not (e.g. its
 * scheduler was never started) by checking the shared `lastBriefingDay` marker.
 */
function briefingTick() {
  try {
    const s = pulseSettings();
    const now = nowMs();
    const today = dayKey(now, s.timezone);
    const hour = Number.isFinite(s.briefingHour) ? s.briefingHour : 8;
    const localHour = Number(hourBucket(now, s.timezone).slice(-2));
    if (localHour !== hour) return;
    if (briefingFiredDay === today) return;
    const marker = String(repo.getSetting("lastBriefingDay", "") ?? "");
    if (marker === today || marker === new Date(now).toDateString()) return;
    briefingFiredDay = today;
    import("../modules/briefing")
      .then((m) => (typeof m.emitBriefingDue === "function" ? m.emitBriefingDue("pulse-scheduler") : undefined))
      .catch((e) => hostLog(SCOPE, "warn", "briefing fallback failed", { error: e }));
  } catch (e) {
    hostLog(SCOPE, "warn", "briefing tick failed", { error: e });
  }
}

// ---------------------------------------------------------------------------
// follow-ups (persisted so they survive a restart)
// ---------------------------------------------------------------------------

interface Followup {
  id: string;
  note: string;
  dueAt: number;
  createdAt: number;
  byPulse: string | null;
}

const followupTimers = new Map<string, ReturnType<typeof setTimeout>>();

function readFollowups(): Followup[] {
  const v = setting<unknown>(FOLLOWUPS_SETTING, []);
  return Array.isArray(v) ? (v.filter((f) => f && typeof f === "object" && typeof (f as Followup).dueAt === "number") as Followup[]) : [];
}

function writeFollowups(list: Followup[]) {
  try {
    repo.setSetting(FOLLOWUPS_SETTING, list);
  } catch (e) {
    hostLog(SCOPE, "warn", "could not persist followups", { error: e });
  }
}

function fireFollowup(f: Followup) {
  followupTimers.delete(f.id);
  writeFollowups(readFollowups().filter((x) => x.id !== f.id));
  emitEvent(
    {
      type: "pulse.followup",
      title: f.note.slice(0, 200),
      source: SCOPE,
      urgency: "normal",
      fingerprint: `followup-${f.id}`,
      data: { note: f.note, scheduledAt: f.createdAt, dueAt: f.dueAt, byPulse: f.byPulse },
    },
    SCOPE,
  );
}

function armFollowup(f: Followup) {
  if (followupTimers.has(f.id)) return;
  const delay = Math.max(0, f.dueAt - nowMs());
  // setTimeout caps at 2^31-1 ms; re-arm in chunks for very long delays.
  const chunk = Math.min(delay, 2_000_000_000);
  const h = setTimeout(() => {
    followupTimers.delete(f.id);
    if (delay > chunk) armFollowup(f);
    else fireFollowup(f);
  }, chunk);
  (h as unknown as { unref?: () => void }).unref?.();
  followupTimers.set(f.id, h);
}

/** Schedule a `pulse.followup` event `inMinutes` from now. Returns the record. */
export function scheduleFollowup(inMinutes: number, note: string, byPulse: string | null = null): Followup {
  const minutes = Math.min(Math.max(Number(inMinutes) || 0, 0), 7 * 24 * 60);
  const f: Followup = { id: uuid(), note: note.trim().slice(0, 1000), dueAt: nowMs() + Math.round(minutes * 60_000), createdAt: nowMs(), byPulse };
  writeFollowups([...readFollowups(), f]);
  armFollowup(f);
  recordFollowup(byPulse);
  return f;
}

export function listFollowups(): Followup[] {
  return readFollowups().sort((a, b) => a.dueAt - b.dueAt);
}

// ---------------------------------------------------------------------------
// wake policy (token diet)
// ---------------------------------------------------------------------------

function readFailureWakes(): Record<string, number> {
  const v = setting<unknown>(FAILURE_WAKES_SETTING, {});
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
}

/** Decide for one event and apply it: record a failure wake, or mark a non-waking event handled. */
export function admitEvent(event: JarvisEvent, now: number = nowMs()): WakeDecision {
  const wakes = readFailureWakes();
  const d = wakeDecision(event, { now, lastWakeAt: (k) => (typeof wakes[k] === "number" ? wakes[k]! : null) });
  if (d.wake) {
    if (d.failureKey) {
      try {
        repo.setSetting(FAILURE_WAKES_SETTING, { ...pruneFailureWakes(wakes, now), [d.failureKey]: now });
      } catch (e) {
        hostLog(SCOPE, "warn", "could not persist failure wake", { error: e });
      }
    }
    return d;
  }
  // Recorded only: it stays in the event log / Pulse feed but never reaches a pulse turn.
  try {
    mk2.markEventsHandled([event.id], now);
  } catch (e) {
    hostLog(SCOPE, "warn", "could not mark event handled", { error: e });
  }
  hostLog(SCOPE, "debug", `event recorded without waking the pulse: ${event.type}`, { reason: d.reason });
  return d;
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

let debouncer: Debouncer | null = null;
let startedAt: number | null = null;
let suppressScheduleOnce = false;
let listenerActive = false;
const sourceLastEvent = new Map<string, number>();

/** Debounce a pulse turn (called for every emitted event). Exposed for tests/routes. */
export function schedule(urgency?: string) {
  if (!debouncer) return;
  const waitMs = pulseSettings().debounceSec * 1000;
  debouncer.schedule(urgency === "high" ? Math.min(waitMs, 2000) : undefined);
}

export function isRunning(): boolean {
  return startedAt !== null;
}

export function engineStats() {
  return {
    running: isRunning(),
    startedAt,
    lastPulseAt,
    lastHeartbeatAt,
    turnsRun,
    pendingTurn: debouncer?.pending ?? false,
    pendingDueAt: debouncer?.due ?? null,
    nextHeartbeatAt: nextHeartbeatAt(),
    followups: followupTimers.size,
  };
}

export async function startPulse(): Promise<void> {
  if (startedAt !== null) return;
  startedAt = nowMs();
  debouncer = new Debouncer(() => runPulseTurn({ reason: "events" }).then(() => undefined), {
    waitMs: () => pulseSettings().debounceSec * 1000,
    maxWaitMs: () => Math.max(5_000, pulseSettings().debounceSec * 3000),
  });

  setEventListener((event) => {
    listenerActive = true;
    sourceLastEvent.set(event.source, event.at);
    bus.emit("event_emitted", { event });
    try {
      hub.global("event", event);
    } catch {
      /* ignore */
    }
    if (suppressScheduleOnce) return; // runHeartbeat runs the turn itself
    if (!admitEvent(event).wake) return; // recorded in the feed only
    schedule(event.urgency);
  });

  heartbeatStop = trackedSetInterval(SCOPE, heartbeatTick, 60_000);
  briefingStop = trackedSetInterval(SCOPE, briefingTick, 60_000);

  // Re-arm persisted follow-ups (overdue ones fire immediately).
  for (const f of readFollowups()) armFollowup(f);

  // Anything left unhandled from before the restart gets one pulse soon — unless it is
  // only noise that would not have woken a pulse on its own.
  try {
    for (const e of mk2.listUnhandledEvents(500)) admitEvent(e);
    if (mk2.countUnhandledEvents() > 0) schedule();
  } catch {
    /* ignore */
  }
  hostLog(SCOPE, "info", "pulse engine started", { intervalMin: pulseSettings().intervalMin, followups: followupTimers.size });
}

export async function stopPulse(): Promise<void> {
  if (startedAt === null) return;
  setEventListener(null);
  debouncer?.cancel();
  debouncer = null;
  heartbeatStop?.();
  heartbeatStop = null;
  briefingStop?.();
  briefingStop = null;
  for (const h of followupTimers.values()) clearTimeout(h);
  followupTimers.clear();
  startedAt = null;
  listenerActive = false;
  // Let an in-flight turn finish (bounded) so its pulse row is written.
  await Promise.race([chain.catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  hostLog(SCOPE, "info", "pulse engine stopped");
}

// ---------------------------------------------------------------------------
// sources (for the feed)
// ---------------------------------------------------------------------------

function lastEventAt(type: string): number | null {
  try {
    return mk2.listEvents({ type, limit: 1 })[0]?.at ?? null;
  } catch {
    return null;
  }
}

/** The engine's own sources plus whatever the connectors host reports (if it exposes a status getter). */
export async function getPulseSourcesAsync(): Promise<PulseSourceStatus[]> {
  const own = getPulseSources();
  try {
    const mod = (await import("../connectors")) as unknown as Record<string, unknown>;
    const fn = mod.getEventSourceStatuses ?? mod.listEventSources ?? mod.eventSourceStatuses;
    if (typeof fn === "function") {
      const res = await (fn as () => unknown)();
      if (Array.isArray(res)) {
        const seen = new Set(own.map((s) => s.id));
        for (const s of res) {
          if (s && typeof s === "object" && typeof (s as PulseSourceStatus).id === "string" && !seen.has((s as PulseSourceStatus).id)) {
            own.push(normaliseSource(s as Partial<PulseSourceStatus>));
          }
        }
      }
    }
  } catch (e) {
    hostLog(SCOPE, "debug", "connector source status unavailable", { error: e });
  }
  return own;
}

function normaliseSource(s: Partial<PulseSourceStatus>): PulseSourceStatus {
  const id = String(s.id);
  return {
    id,
    connectorId: s.connectorId ?? id.split(":")[0] ?? id,
    description: s.description ?? id,
    running: Boolean(s.running),
    lastEventAt: s.lastEventAt ?? sourceLastEvent.get(s.connectorId ?? id) ?? null,
    error: s.error ?? null,
  };
}

/** Synchronous: the engine's own sources (heartbeat, briefing, follow-ups, manual events). */
export function getPulseSources(): PulseSourceStatus[] {
  const running = isRunning();
  const s = pulseSettings();
  return [
    {
      id: "pulse:heartbeat",
      connectorId: SCOPE,
      description: `Heartbeat every ${s.intervalMin} min`,
      running: running && heartbeatStop !== null,
      lastEventAt: lastEventAt("pulse.heartbeat"),
      error: null,
    },
    {
      id: "pulse:briefing",
      connectorId: "briefing",
      description: `Daily briefing at ${String(s.briefingHour).padStart(2, "0")}:00`,
      running,
      lastEventAt: lastEventAt("briefing.due"),
      error: null,
    },
    {
      id: "pulse:followups",
      connectorId: SCOPE,
      description: followupTimers.size ? `${followupTimers.size} follow-up${followupTimers.size === 1 ? "" : "s"} scheduled` : "Follow-ups scheduled by JARVIS",
      running: running,
      lastEventAt: lastEventAt("pulse.followup"),
      error: null,
    },
    {
      id: "pulse:listener",
      connectorId: SCOPE,
      description: "Event bus listener (connector sources flow through here)",
      running: running,
      lastEventAt: listenerActive ? Math.max(0, ...sourceLastEvent.values()) || null : null,
      error: null,
    },
  ];
}

/** Manual event injection (REST `POST /api/pulse/events`). */
export function injectEvent(input: JarvisEventInput): JarvisEvent | null {
  return emitEvent({ ...input, source: input.source || "manual" }, SCOPE);
}
