// Reconnect backoff for the node runtime: 1 s, 2 s, 4 s … capped at 60 s, with
// optional jitter so a fleet of nodes does not stampede a restarted hub.

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** 0..1 → adds up to that fraction of the delay (default 0 = deterministic). */
  jitter?: number;
  random?: () => number;
}

/** Delay before reconnect attempt `attempt` (0-based: the first retry waits `baseMs`). */
export function backoffDelay(attempt: number, opts: BackoffOptions = {}): number {
  const base = Math.max(1, opts.baseMs ?? BACKOFF_BASE_MS);
  const max = Math.max(base, opts.maxMs ?? BACKOFF_MAX_MS);
  const n = Math.max(0, Math.min(30, Math.floor(attempt)));
  const raw = Math.min(max, base * 2 ** n);
  const jitter = Math.max(0, Math.min(1, opts.jitter ?? 0));
  if (!jitter) return raw;
  const r = (opts.random ?? Math.random)();
  return Math.min(max, Math.round(raw * (1 + jitter * r)));
}
