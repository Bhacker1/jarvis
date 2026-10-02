// Protocol scheduler (MK2-SPEC §8 triggers): a 30 s tick fires cron and
// interval triggers of *active* protocols; event triggers listen on the
// internal bus (`event_emitted`). Manual triggers only run via API/tool.
// The due-logic functions are pure so they can be tested with fixed dates.
import { matches, next as cronNext, parsePath, getPath } from "@jarvis/core";
import type { JarvisEvent } from "@jarvis/core";
import type { Protocol, ProtocolTrigger } from "@jarvis/shared";
import * as mk2 from "../db/repo-mk2";
import * as repo from "../db/repo";
import { bus } from "../core/bus";
import { hostLog, trackedSetInterval } from "../core/host";
import { MAX_PROTOCOL_CHAIN_DEPTH, chainDepthOf, isRunning, startRun } from "./runner";

const SCOPE = "protocols";
export const TICK_MS = 30_000;

// ---------------------------------------------------------------------------
// pure due logic
// ---------------------------------------------------------------------------

export const minuteKey = (ms: number): number => Math.floor(ms / 60_000);

/**
 * Re-express `date` as a Date whose *local* wall-clock fields equal the
 * wall-clock in `timeZone`, so the core cron matcher (which reads local
 * getters) evaluates in the user's timezone. Falls back to `date` itself when
 * the zone is unknown/invalid.
 */
export function wallClockIn(date: Date, timeZone: string | null | undefined): Date {
  if (!timeZone) return date;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts: Record<string, number> = {};
    for (const p of fmt.formatToParts(date)) if (p.type !== "literal") parts[p.type] = Number(p.value);
    const hour = parts.hour === 24 ? 0 : parts.hour;
    return new Date(parts.year!, parts.month! - 1, parts.day!, hour!, parts.minute!, parts.second ?? 0);
  } catch {
    return date;
  }
}

/** How far back a tick looks for cron minutes no tick landed in (sleep/wake, event-loop stalls). */
export const CRON_CATCHUP_MS = 60 * 60_000;
/** Schedules that fire less often than this are "fixed-time" jobs: on the DST fall-back hour they run once, not twice. */
const FIXED_TIME_GAP_MS = 2 * 3_600_000;

/** Minute key of `ms` expressed in the user's wall clock (so the repeated DST hour collapses onto one key). */
function wallMinuteKey(ms: number, timeZone?: string | null): number {
  return minuteKey(wallClockIn(new Date(ms), timeZone).getTime());
}

/** True when `expr` fires at most every FIXED_TIME_GAP_MS (vixie-cron's "wildcard" heuristic, inverted). */
function isFixedTimeSchedule(expr: string, wallNow: Date): boolean {
  try {
    const after = cronNext(expr, wallNow);
    if (!after) return true;
    return after.getTime() - wallNow.getTime() >= FIXED_TIME_GAP_MS;
  } catch {
    return false;
  }
}

/**
 * DST spring-forward: the wall clock jumps (e.g. 01:59 → 03:00) and the minutes in
 * between never occur, so a job scheduled inside the gap would never match. In the
 * first wall-clock minute after the jump, check the skipped minutes (as vixie cron
 * does, running such jobs once after the gap). Skipped minutes are evaluated as
 * UTC-field dates so the machine's own zone cannot shift them.
 */
function matchesSkippedDstMinute(expr: string, nowMs: number, timeZone?: string | null): boolean {
  const cur = wallClockIn(new Date(minuteKey(nowMs) * 60_000), timeZone);
  const prev = wallClockIn(new Date((minuteKey(nowMs) - 1) * 60_000), timeZone);
  const sameDay = cur.getFullYear() === prev.getFullYear() && cur.getMonth() === prev.getMonth() && cur.getDate() === prev.getDate();
  if (!sameDay) return false;
  const a = prev.getHours() * 60 + prev.getMinutes();
  const b = cur.getHours() * 60 + cur.getMinutes();
  if (b - a <= 1 || b - a > 180) return false;
  for (let k = a + 1; k < b; k++) {
    const probe = new Date(Date.UTC(cur.getFullYear(), cur.getMonth(), cur.getDate(), Math.floor(k / 60), k % 60));
    if (matches(expr, probe, { utc: true })) return true;
  }
  return false;
}

/**
 * A cron trigger is due when the expression matches `now` (in `timeZone`) and
 * the protocol has not already fired in this minute (`lastRunAt`).
 *
 * With `sinceMs` (the previous tick) it is also due when a matching minute fell
 * strictly between that tick and the current minute and the protocol did not run
 * in that window — the catch-up for a 30 s tick that was asleep across the
 * matching minute. The window is capped at CRON_CATCHUP_MS so a long sleep does
 * not replay a day's worth of fires.
 */
export function isCronDue(expr: string, now: Date, lastRunAt: number | null | undefined, timeZone?: string | null, sinceMs?: number | null): boolean {
  const nowMs = now.getTime();
  if (lastRunAt != null) {
    if (minuteKey(lastRunAt) === minuteKey(nowMs)) return false;
    // DST fall-back: the same wall-clock minute recurs an hour later; a fixed-time job runs once.
    if (lastRunAt < nowMs && nowMs - lastRunAt <= FIXED_TIME_GAP_MS && wallMinuteKey(lastRunAt, timeZone) === wallMinuteKey(nowMs, timeZone) && isFixedTimeSchedule(expr, wallClockIn(now, timeZone))) {
      return false;
    }
  }
  try {
    if (matches(expr, wallClockIn(now, timeZone))) return true;
    if (matchesSkippedDstMinute(expr, nowMs, timeZone)) return true;
  } catch {
    return false;
  }
  // Catch-up over minutes no tick saw.
  if (sinceMs == null || !Number.isFinite(sinceMs) || sinceMs >= nowMs) return false;
  if (lastRunAt != null && lastRunAt >= sinceMs) return false; // already ran inside the gap (manual, event …)
  const windowStart = Math.max(sinceMs, nowMs - CRON_CATCHUP_MS);
  const currentMinute = minuteKey(nowMs) * 60_000;
  // First whole minute strictly after `windowStart`; the current minute was checked above.
  for (let m = (minuteKey(windowStart) + 1) * 60_000; m < currentMinute; m += 60_000) {
    try {
      if (matches(expr, wallClockIn(new Date(m), timeZone))) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * An interval trigger is due when `everyMs` has elapsed since the last run (or
 * it never ran). `lastRunAt` is stamped a few ms after the tick that started the
 * run, so a strict comparison would push every period that is a multiple of
 * TICK_MS one whole tick late; half a tick of slack lands it on the right tick.
 */
export function isIntervalDue(everyMs: number, nowMs: number, lastRunAt: number | null | undefined): boolean {
  if (!Number.isFinite(everyMs) || everyMs <= 0) return false;
  if (lastRunAt == null) return true;
  const slack = Math.min(TICK_MS / 2, everyMs / 2);
  return nowMs - lastRunAt >= everyMs - slack;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== "object" && typeof b !== "object") return String(a) === String(b);
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Exact match, or a trailing `.*` prefix match (`gmail.*` matches `gmail.new`), or `*`. */
export function eventTypeMatches(pattern: string, type: string): boolean {
  if (!pattern || !type) return false;
  if (pattern === "*" || pattern === type) return true;
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1); // "gmail."
    return type.startsWith(prefix) && type.length > prefix.length;
  }
  if (pattern.endsWith("*")) return type.startsWith(pattern.slice(0, -1));
  return false;
}

/**
 * Event trigger match: type pattern + optional `filter` of {path: value}
 * checked against `event.data` (dotted paths allowed, e.g. "from.email").
 * Paths starting with `event.` are checked against the whole event instead.
 */
export function matchesEventTrigger(trigger: ProtocolTrigger | unknown, event: Pick<JarvisEvent, "type" | "data"> & Partial<JarvisEvent>): boolean {
  if (!trigger || typeof trigger !== "object") return false;
  const t = trigger as { type?: string; eventType?: string; filter?: Record<string, unknown> };
  if (t.type !== "event" || typeof t.eventType !== "string") return false;
  if (!eventTypeMatches(t.eventType, event.type)) return false;
  if (!t.filter || typeof t.filter !== "object") return true;
  for (const [rawPath, expected] of Object.entries(t.filter)) {
    const onEvent = rawPath.startsWith("event.");
    const segs = parsePath(onEvent ? rawPath.slice("event.".length) : rawPath);
    if (!segs) return false;
    const actual = getPath(onEvent ? event : (event.data ?? {}), segs);
    if (!valuesEqual(actual, expected)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// decide which protocols a tick / event should fire (pure over the input list)
// ---------------------------------------------------------------------------

export interface DueDecision {
  protocol: Protocol;
  trigger: "cron" | "interval";
}

export function dueProtocols(protocols: Protocol[], now: Date, timeZone?: string | null, isBusy: (id: string) => boolean = isRunning, sinceMs?: number | null): DueDecision[] {
  const out: DueDecision[] = [];
  for (const p of protocols) {
    if (p.status !== "active") continue;
    if (isBusy(p.id)) continue;
    const t = p.trigger;
    if (t.type === "cron") {
      if (isCronDue(t.expr, now, p.lastRunAt, timeZone, sinceMs)) out.push({ protocol: p, trigger: "cron" });
    } else if (t.type === "interval") {
      if (isIntervalDue(t.everyMs, now.getTime(), p.lastRunAt)) out.push({ protocol: p, trigger: "interval" });
    }
  }
  return out;
}

export function protocolsForEvent(protocols: Protocol[], event: JarvisEvent, isBusy: (id: string) => boolean = isRunning): Protocol[] {
  const out: Protocol[] = [];
  const isProtocolEvent = event.type.startsWith("protocol.");
  const sourceProtocolId = (event.data as { protocolId?: unknown } | undefined)?.protocolId;
  // protocol.* events are the one event family protocols themselves produce, so
  // they can loop (A finishes → B runs → B finishes → A runs …). Two guards:
  // wildcard triggers never see them (only an exact `protocol.finished` /
  // `protocol.failed` subscription does), and chains stop after a few hops.
  if (isProtocolEvent && chainDepthOf(event) >= MAX_PROTOCOL_CHAIN_DEPTH) return out;
  for (const p of protocols) {
    if (p.status !== "active") continue;
    if (p.trigger.type !== "event") continue;
    // A protocol must never re-trigger itself through its own finished/failed event.
    if (isProtocolEvent && sourceProtocolId === p.id) continue;
    if (isProtocolEvent && p.trigger.eventType !== event.type) continue;
    if (isBusy(p.id)) continue;
    if (matchesEventTrigger(p.trigger, event)) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// live scheduler
// ---------------------------------------------------------------------------

let stopTick: (() => void) | null = null;
let unsubscribeBus: (() => void) | null = null;
/** protocolId → minute key of the last cron fire (guards double fires inside one minute before last_run_at lands). */
const firedMinute = new Map<string, number>();
let lastTickAt: number | null = null;
let tickCount = 0;

function timezone(): string | null {
  try {
    const tz = repo.getSetting<string | null>("timezone", null);
    return tz && typeof tz === "string" ? tz : null;
  } catch {
    return null;
  }
}

function fire(protocol: Protocol, trigger: string, event?: JarvisEvent): void {
  try {
    const { run, done } = startRun(protocol, { trigger, event });
    hostLog(SCOPE, "info", `scheduled run ${run.id} of "${protocol.name}" (${trigger})`);
    done.catch((e) => hostLog(SCOPE, "error", `run ${run.id} rejected`, { error: e }));
  } catch (e) {
    hostLog(SCOPE, "warn", `could not start "${protocol.name}" (${trigger})`, { error: e });
  }
}

/** One scheduler pass. Exported for tests/manual use; `now` defaults to the wall clock. */
export function tick(now: Date = new Date()): DueDecision[] {
  const prevTickAt = lastTickAt;
  lastTickAt = now.getTime();
  tickCount++;
  let protocols: Protocol[] = [];
  try {
    protocols = mk2.listActiveProtocols();
  } catch (e) {
    hostLog(SCOPE, "error", "listActiveProtocols failed", { error: e });
    return [];
  }
  const tz = timezone();
  const minute = minuteKey(now.getTime());
  const due = dueProtocols(protocols, now, tz, isRunning, prevTickAt).filter((d) => !(d.trigger === "cron" && firedMinute.get(d.protocol.id) === minute));
  for (const d of due) {
    if (d.trigger === "cron") firedMinute.set(d.protocol.id, minute);
    fire(d.protocol, d.trigger);
  }
  if (firedMinute.size > 500) {
    for (const [id, m] of firedMinute) if (m < minute - 2) firedMinute.delete(id);
  }
  return due;
}

function onEvent({ event }: { event: JarvisEvent }): void {
  let protocols: Protocol[] = [];
  try {
    protocols = mk2.listActiveProtocols();
  } catch (e) {
    hostLog(SCOPE, "error", "listActiveProtocols failed", { error: e });
    return;
  }
  for (const p of protocolsForEvent(protocols, event)) fire(p, `event:${event.type}`, event);
}

export function startScheduler(): void {
  if (stopTick) return;
  stopTick = trackedSetInterval(SCOPE, () => void tick(), TICK_MS);
  unsubscribeBus = bus.on("event_emitted", onEvent);
  hostLog(SCOPE, "info", `scheduler started (tick every ${TICK_MS / 1000} s)`);
}

export function stopScheduler(): void {
  stopTick?.();
  stopTick = null;
  unsubscribeBus?.();
  unsubscribeBus = null;
  firedMinute.clear();
  lastTickAt = null;
}

export function schedulerStats(): { running: boolean; lastTickAt: number | null; tickCount: number; tickMs: number } {
  return { running: stopTick !== null, lastTickAt, tickCount, tickMs: TICK_MS };
}
