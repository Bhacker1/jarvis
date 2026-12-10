// Wall-clock helpers for the School module. Everything takes the IANA timezone
// from the user's settings (never hard-coded) and builds on the DST-safe helpers
// in pulse/quiet.ts.
import { dayKey, localParts, startOfLocalDay } from "../pulse/quiet";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** Epoch ms of a wall-clock moment in `tz` (month 1-12). DST gaps resolve to the later instant. */
export function zonedEpoch(year: number, month: number, day: number, hour: number, minute: number, tz?: string | null): number {
  const wanted = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let t = wanted;
  // Two passes settle the offset even when the first guess lands on the other side of a DST change.
  for (let i = 0; i < 2; i++) {
    const p = localParts(t, tz);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    t += wanted - shown;
  }
  return t;
}

/** Start of the local day `n` days after the local day containing `ms` (n may be negative). */
export function addLocalDays(ms: number, n: number, tz?: string | null): number {
  const p = localParts(startOfLocalDay(ms, tz), tz);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + n, 12));
  return zonedEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, tz);
}

/** 0 = Sunday … 6 = Saturday, in `tz`. */
export function localWeekday(ms: number, tz?: string | null): number {
  const p = localParts(ms, tz);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

/** Start of the Monday after the local week (Mon–Sun) containing `ms`. */
export function endOfLocalWeek(ms: number, tz?: string | null): number {
  const wd = localWeekday(ms, tz); // Sunday counts as the last day of the week
  return addLocalDays(ms, wd === 0 ? 1 : 8 - wd, tz);
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string | null | undefined, opts: Intl.DateTimeFormatOptions, key: string): Intl.DateTimeFormat {
  const k = `${tz || ""}|${key}`;
  let f = fmtCache.get(k);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", { ...opts, timeZone: tz || undefined });
    } catch {
      f = new Intl.DateTimeFormat("en-US", opts); // unknown zone → process zone
    }
    fmtCache.set(k, f);
  }
  return f;
}

/** "3:30 PM" */
export function fmtTime(ms: number, tz?: string | null): string {
  return fmt(tz, { hour: "numeric", minute: "2-digit" }, "time").format(new Date(ms)).replace(/ /g, " ");
}

/** "Thu, Dec 11" */
export function fmtDay(ms: number, tz?: string | null): string {
  return fmt(tz, { weekday: "short", month: "short", day: "numeric" }, "day").format(new Date(ms));
}

/**
 * Due time in the owner's local time, relative where that reads better:
 * "today 11:59 PM", "tomorrow 8:00 AM", "yesterday 11:59 PM", else "Thu, Dec 11, 11:59 PM".
 * Date-only values (PowerSchool) drop the time.
 */
export function fmtDue(ms: number, now: number, tz?: string | null, dateOnly = false): string {
  const day = dayKey(ms, tz);
  const rel = day === dayKey(now, tz) ? "today" : day === dayKey(addLocalDays(now, 1, tz), tz) ? "tomorrow" : day === dayKey(addLocalDays(now, -1, tz), tz) ? "yesterday" : null;
  if (dateOnly) return rel ?? fmtDay(ms, tz);
  return rel ? `${rel} ${fmtTime(ms, tz)}` : `${fmtDay(ms, tz)}, ${fmtTime(ms, tz)}`;
}

/** "45 min", "1 h 40 min", "3 h", "2 days" — for "due in …" / "… overdue". */
export function fmtSpan(ms: number): string {
  const mins = Math.max(0, Math.round(Math.abs(ms) / 60_000));
  if (mins < 60) return `${mins} min`;
  if (mins < 48 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m && h < 6 ? `${h} h ${m} min` : `${h} h`;
  }
  return `${Math.round(mins / 1440)} days`;
}
