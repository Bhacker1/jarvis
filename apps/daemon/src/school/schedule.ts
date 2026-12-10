// When the School poller may sync each source. Pure: the last attempt, "now"
// and the timezone in, a decision out. No model is involved anywhere in the
// sync loop (docs/SCHOOL.md → Sync loop).
//
//   Classroom    every 30 minutes
//   PowerSchool  at most once every 2 hours, and only between 06:00 and 22:00
//                local time (a manual "Sync now" bypasses both)
import { localParts } from "../pulse/quiet";
import { addLocalDays, HOUR_MS, zonedEpoch } from "./time";

export const CLASSROOM_INTERVAL_MS = 30 * 60_000;
export const POWERSCHOOL_INTERVAL_MS = 2 * HOUR_MS;
/** Local hours [start, end) in which the poller may read the portal. */
export const POWERSCHOOL_WINDOW = { startHour: 6, endHour: 22 } as const;

/** Earliest moment the poller may sync Classroom again (`now` when it never tried). */
export function nextClassroomSyncAt(lastAttemptAt: number | null, now: number): number {
  return lastAttemptAt === null ? now : Math.max(now, lastAttemptAt + CLASSROOM_INTERVAL_MS);
}

export function classroomDue(lastAttemptAt: number | null, now: number): boolean {
  return nextClassroomSyncAt(lastAttemptAt, now) <= now;
}

export function inPowerschoolWindow(ms: number, tz?: string | null): boolean {
  const h = localParts(ms, tz).hour;
  return h >= POWERSCHOOL_WINDOW.startHour && h < POWERSCHOOL_WINDOW.endHour;
}

/** Earliest moment the poller may read the portal again: 2 h after the last attempt, pushed into the 06:00–22:00 window. */
export function nextPowerschoolSyncAt(lastAttemptAt: number | null, now: number, tz?: string | null): number {
  const t = lastAttemptAt === null ? now : Math.max(now, lastAttemptAt + POWERSCHOOL_INTERVAL_MS);
  if (inPowerschoolWindow(t, tz)) return t;
  const p = localParts(t, tz);
  // Before 06:00 → today at 06:00; from 22:00 on → tomorrow at 06:00.
  if (p.hour < POWERSCHOOL_WINDOW.startHour) return zonedEpoch(p.year, p.month, p.day, POWERSCHOOL_WINDOW.startHour, 0, tz);
  const next = localParts(addLocalDays(t, 1, tz), tz);
  return zonedEpoch(next.year, next.month, next.day, POWERSCHOOL_WINDOW.startHour, 0, tz);
}

export function powerschoolDue(lastAttemptAt: number | null, now: number, tz?: string | null): boolean {
  return nextPowerschoolSyncAt(lastAttemptAt, now, tz) <= now;
}
