// Sliding-window send counters computed from imessage_log (no separate state:
// the log is the source of truth, so restarts cannot reset a limit).
//
// Counted: outbound rows whose status is pending / sent / delivered (a queued
// auto-send already "spends" budget; drafts, denials, cancels and failures do not).
import { handleKey } from "@jarvis/connectors";
import type { IMessageRateCounters } from "./policy";
import { logTimes, type IMessageLogStatus } from "./store";

export const RATE_WINDOW_MS = 60 * 60 * 1000;
export const COUNTED_STATUSES: IMessageLogStatus[] = ["pending", "sending", "sent", "delivered", "unconfirmed"];

/** How many timestamps fall in (now - windowMs, now]. Pure. */
export function countInWindow(times: readonly number[], now: number, windowMs: number = RATE_WINDOW_MS): number {
  let n = 0;
  for (const t of times) if (t > now - windowMs && t <= now) n++;
  return n;
}

/** When the oldest counted send leaves the window, i.e. when one more send fits (null if it already fits). */
export function nextSlotAt(times: readonly number[], limit: number, now: number, windowMs: number = RATE_WINDOW_MS): number | null {
  const inWin = times.filter((t) => t > now - windowMs && t <= now).sort((a, b) => a - b);
  if (inWin.length < limit) return null;
  return inWin[inWin.length - limit]! + windowMs;
}

/** Counters for decide(): per-contact and global outbound in the last hour, and the last send to this contact. */
export function rateCounters(handle: string, now: number = Date.now(), windowMs: number = RATE_WINDOW_MS, opts: { excludeId?: string } = {}): IMessageRateCounters {
  const since = now - windowMs - 1;
  const key = handleKey(handle);
  const global = logTimes({ direction: "out", statuses: COUNTED_STATUSES, since, excludeId: opts.excludeId });
  const mine = key ? logTimes({ direction: "out", statuses: COUNTED_STATUSES, handle: key, excludeId: opts.excludeId }) : [];
  const past = mine.filter((t) => t <= now);
  return {
    contactLastHour: countInWindow(mine, now, windowMs),
    globalLastHour: countInWindow(global, now, windowMs),
    lastToContactAt: past.length ? past[past.length - 1]! : null,
  };
}
