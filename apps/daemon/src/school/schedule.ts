// When the School poller may sync each source. Pure: the last attempt, "now"
// and the timezone in, a decision out. No model is involved anywhere in the
// sync loop (docs/SCHOOL.md → Sync loop).
//
//   Classroom    every 30 minutes (API mode)
//   PowerSchool  at most once every 2 hours, and only between 06:00 and 22:00
//                local time (a manual "Sync now" bypasses both)
//   Classroom    like PowerSchool in browser mode, backing off to 4 h and 8 h
//                while it keeps failing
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

/** Earliest moment the poller may read the portal again: 2 h (or `intervalMs`) after the last attempt, pushed into the 06:00–22:00 window. */
export function nextPowerschoolSyncAt(lastAttemptAt: number | null, now: number, tz?: string | null, intervalMs = POWERSCHOOL_INTERVAL_MS): number {
  const t = lastAttemptAt === null ? now : Math.max(now, lastAttemptAt + intervalMs);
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

/** Longest wait between Classroom browser-mode attempts while they keep failing. */
export const CLASSROOM_WEB_MAX_BACKOFF_MS = 8 * HOUR_MS;

export interface WebSyncHistory {
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  /** The last attempt failed. */
  failing: boolean;
}

/**
 * Classroom in browser mode: every 2 h; while failing, wait as long again as it
 * has been failing (2 h → 4 h → 8 h at most; 4 h when it never worked), so a
 * broken page or a blocked browser is not hammered.
 */
export function classroomWebInterval(h: WebSyncHistory): number {
  if (!h.failing || h.lastAttemptAt === null) return POWERSCHOOL_INTERVAL_MS;
  const failingFor = h.lastSuccessAt === null ? 2 * POWERSCHOOL_INTERVAL_MS : h.lastAttemptAt - h.lastSuccessAt;
  return Math.min(CLASSROOM_WEB_MAX_BACKOFF_MS, Math.max(POWERSCHOOL_INTERVAL_MS, failingFor));
}

/** Earliest moment the poller may read Classroom's To-do pages again (06:00–22:00 local only). */
export function nextClassroomWebSyncAt(h: WebSyncHistory, now: number, tz?: string | null): number {
  return nextPowerschoolSyncAt(h.lastAttemptAt, now, tz, classroomWebInterval(h));
}

export function classroomWebDue(h: WebSyncHistory, now: number, tz?: string | null): boolean {
  return nextClassroomWebSyncAt(h, now, tz) <= now;
}
