// Debounce/coalesce scheduler for pulse turns. Trailing debounce with a max
// wait so a continuous stream of events cannot starve the turn forever.
// Timers are injectable for deterministic tests.

export interface SchedulerTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

const realTimers: SchedulerTimers = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    (h as unknown as { unref?: () => void }).unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface DebouncerOptions {
  /** Trailing wait after the latest schedule() call. */
  waitMs: number | (() => number);
  /** Never wait longer than this from the FIRST schedule() of a burst. Default 3× wait. */
  maxWaitMs?: number | (() => number);
  timers?: SchedulerTimers;
}

export class Debouncer {
  private handle: unknown = null;
  private firstAt: number | null = null;
  private dueAt: number | null = null;
  private readonly timers: SchedulerTimers;

  constructor(
    private readonly fn: () => void | Promise<void>,
    private readonly opts: DebouncerOptions,
  ) {
    this.timers = opts.timers ?? realTimers;
  }

  private wait(): number {
    const w = typeof this.opts.waitMs === "function" ? this.opts.waitMs() : this.opts.waitMs;
    return Math.max(0, Number(w) || 0);
  }

  private maxWait(): number {
    const m = typeof this.opts.maxWaitMs === "function" ? this.opts.maxWaitMs() : this.opts.maxWaitMs;
    return m === undefined ? this.wait() * 3 : Math.max(0, Number(m) || 0);
  }

  /** True while a run is scheduled. */
  get pending(): boolean {
    return this.handle !== null;
  }

  /** Epoch ms of the scheduled run, or null. */
  get due(): number | null {
    return this.dueAt;
  }

  /**
   * Schedule a run. `overrideWaitMs` shortens the wait for this call (e.g.
   * urgent events); it never lengthens an earlier, sooner deadline.
   */
  schedule(overrideWaitMs?: number): void {
    const now = this.timers.now();
    const wait = overrideWaitMs === undefined ? this.wait() : Math.max(0, overrideWaitMs);
    if (this.firstAt === null) this.firstAt = now;
    const cap = this.firstAt + this.maxWait();
    let due = Math.min(now + wait, Math.max(cap, now));
    if (this.dueAt !== null && this.handle !== null) {
      // Keep whichever deadline is sooner unless we are extending a trailing debounce
      // that is still under the cap.
      if (overrideWaitMs !== undefined) due = Math.min(due, this.dueAt);
      else if (this.dueAt < due && this.dueAt <= cap && this.dueAt > now) {
        // Trailing semantics: push the deadline out to now+wait (bounded by cap).
        due = Math.min(now + wait, cap);
      }
      this.timers.clearTimeout(this.handle);
    }
    this.dueAt = due;
    this.handle = this.timers.setTimeout(() => this.fire(), Math.max(0, due - now));
  }

  /** Cancel a pending run (no-op when none). */
  cancel(): void {
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
    this.dueAt = null;
    this.firstAt = null;
  }

  /** Run now, cancelling any pending timer. */
  flush(): void | Promise<void> {
    this.cancel();
    return this.fn();
  }

  private fire() {
    this.handle = null;
    this.dueAt = null;
    this.firstAt = null;
    try {
      const r = this.fn();
      if (r && typeof (r as Promise<void>).catch === "function") (r as Promise<void>).catch(() => {});
    } catch {
      /* the engine logs its own failures */
    }
  }
}
