// Pure fan-out: deliver one message to many channels concurrently, isolating
// failures so one dead channel never blocks the others.
import type { BroadcastResult } from "@jarvis/shared";

export type { BroadcastResult };

export interface FanOutOptions {
  /** Per-channel timeout; a slow channel is reported as failed, not awaited forever. */
  timeoutMs?: number;
}

export const DEFAULT_FANOUT_TIMEOUT_MS = 30_000;

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return p;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label}: timed out after ${ms} ms`)), ms);
    (t as unknown as { unref?: () => void }).unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Run `send(id)` for every id (deduplicated, order preserved) and report which
 * succeeded and which failed with what. Never throws.
 */
export async function fanOut(channelIds: readonly string[], send: (channelId: string) => Promise<void>, opts: FanOutOptions = {}): Promise<BroadcastResult> {
  const ids = [...new Set(channelIds.map((s) => String(s ?? "").trim()).filter(Boolean))];
  const timeout = opts.timeoutMs ?? DEFAULT_FANOUT_TIMEOUT_MS;
  const settled = await Promise.allSettled(
    ids.map((id) => {
      let p: Promise<void>;
      try {
        p = Promise.resolve(send(id));
      } catch (e) {
        p = Promise.reject(e);
      }
      return withTimeout(p, timeout, id);
    }),
  );
  const delivered: string[] = [];
  const failed: { channel: string; error: string }[] = [];
  settled.forEach((r, i) => {
    const id = ids[i]!;
    if (r.status === "fulfilled") delivered.push(id);
    else failed.push({ channel: id, error: errorMessage(r.reason) });
  });
  return { delivered, failed };
}
