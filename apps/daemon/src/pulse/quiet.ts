// Quiet-hours math for the Pulse engine (spec §7). Pure functions; the engine
// supplies settings + the clock so this file is trivially testable.

export interface QuietConfig {
  /** "HH:MM" local time (in `timezone`). Equal start/end = quiet hours disabled. */
  quietStart: string;
  quietEnd: string;
  /** Snooze: epoch ms until which everything but urgency "high" is held. */
  quietUntil?: number | null;
  /** IANA timezone used to interpret quietStart/quietEnd. Defaults to the process zone. */
  timezone?: string | null;
}

export interface QuietStatus {
  quiet: boolean;
  /** Why we are quiet (or null). */
  reason: "window" | "snooze" | null;
  /** Epoch ms when the current quiet period ends (best effort; null when not quiet). */
  until: number | null;
  /** The configured window, normalised, for prompts/UI. */
  window: { start: string; end: string; enabled: boolean };
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" → minutes since local midnight, or null when malformed. */
export function parseHHMM(s: string | null | undefined): number | null {
  if (typeof s !== "string") return null;
  const m = HHMM.exec(s.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatHHMM(minutes: number): string {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * Is `nowMin` (minutes since midnight) inside the [start, end) window?
 * Wraps midnight when start > end (23:00 → 07:30). start === end → never quiet.
 */
export function inQuietWindow(nowMin: number, startMin: number, endMin: number): boolean {
  if (startMin === endMin) return false;
  const n = ((nowMin % 1440) + 1440) % 1440;
  if (startMin < endMin) return n >= startMin && n < endMin;
  return n >= startMin || n < endMin;
}

/** Minutes until the window closes, given we are inside it. */
export function minutesUntilWindowEnd(nowMin: number, endMin: number): number {
  const n = ((nowMin % 1440) + 1440) % 1440;
  return ((endMin - n) % 1440 + 1440) % 1440 || 1440;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone?: string | null): Intl.DateTimeFormat | null {
  const key = timezone || "";
  const cached = partsCache.get(key);
  if (cached) return cached;
  try {
    const f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone || undefined,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsCache.set(key, f);
    return f;
  } catch {
    return null; // unknown timezone → caller falls back to the process zone
  }
}

/** Wall-clock parts of `ms` in `timezone` (falls back to the process zone). */
export function localParts(ms: number, timezone?: string | null): LocalParts {
  const f = formatter(timezone) ?? formatter(null);
  if (f) {
    const out: Partial<LocalParts> = {};
    for (const p of f.formatToParts(new Date(ms))) {
      const v = Number(p.value);
      switch (p.type) {
        case "year":
          out.year = v;
          break;
        case "month":
          out.month = v;
          break;
        case "day":
          out.day = v;
          break;
        case "hour":
          out.hour = v === 24 ? 0 : v; // some ICU builds print "24" at midnight
          break;
        case "minute":
          out.minute = v;
          break;
        case "second":
          out.second = v;
          break;
      }
    }
    if (out.year !== undefined && out.hour !== undefined && out.minute !== undefined) {
      return {
        year: out.year,
        month: out.month ?? 1,
        day: out.day ?? 1,
        hour: out.hour,
        minute: out.minute,
        second: out.second ?? 0,
      };
    }
  }
  const d = new Date(ms);
  return {
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    day: d.getDate(),
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
  };
}

/** Minutes since local midnight in `timezone`. */
export function localMinutes(ms: number, timezone?: string | null): number {
  const p = localParts(ms, timezone);
  return p.hour * 60 + p.minute;
}

/** Epoch ms of the most recent local midnight in `timezone` (process zone when null/unknown). DST-safe. */
export function startOfLocalDay(ms: number, timezone?: string | null): number {
  const p = localParts(ms, timezone);
  let t = ms - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - (((ms % 1000) + 1000) % 1000);
  // A DST change since midnight shifts the wall clock by up to an hour: correct once.
  const q = localParts(t, timezone);
  if (q.day !== p.day) t += (24 * 60 - (q.hour * 60 + q.minute)) * 60_000;
  else t -= (q.hour * 60 + q.minute) * 60_000;
  return t;
}

/** "YYYY-MM-DD" in `timezone`. */
export function dayKey(ms: number, timezone?: string | null): string {
  const p = localParts(ms, timezone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** "YYYY-MM-DDTHH" in `timezone` — the heartbeat dedupe bucket. */
export function hourBucket(ms: number, timezone?: string | null): string {
  const p = localParts(ms, timezone);
  return `${dayKey(ms, timezone)}T${String(p.hour).padStart(2, "0")}`;
}

/** Full quiet-hours evaluation (window + snooze). */
export function quietStatus(cfg: QuietConfig, nowMs: number = Date.now()): QuietStatus {
  const startMin = parseHHMM(cfg.quietStart);
  const endMin = parseHHMM(cfg.quietEnd);
  const enabled = startMin !== null && endMin !== null && startMin !== endMin;
  const window = {
    start: startMin !== null ? formatHHMM(startMin) : "",
    end: endMin !== null ? formatHHMM(endMin) : "",
    enabled,
  };

  const snoozeUntil = typeof cfg.quietUntil === "number" && Number.isFinite(cfg.quietUntil) ? cfg.quietUntil : null;
  let until: number | null = null;
  let reason: QuietStatus["reason"] = null;

  if (enabled) {
    const nowMin = localMinutes(nowMs, cfg.timezone);
    if (inQuietWindow(nowMin, startMin!, endMin!)) {
      reason = "window";
      const secs = localParts(nowMs, cfg.timezone).second;
      until = nowMs + minutesUntilWindowEnd(nowMin, endMin!) * 60_000 - secs * 1000;
    }
  }
  if (snoozeUntil !== null && snoozeUntil > nowMs) {
    if (until === null || snoozeUntil > until) {
      until = snoozeUntil;
      reason = reason ?? "snooze";
    }
  }
  return { quiet: until !== null, reason, until, window };
}

/** Convenience: boolean form of `quietStatus`. */
export function isQuietAt(cfg: QuietConfig, nowMs: number = Date.now()): boolean {
  return quietStatus(cfg, nowMs).quiet;
}
