// Keyed trailing debouncer: items pushed under the same key within `delayMs`
// of each other are batched and handed to `onFlush` once the key goes quiet.
// Timers are unref'd so they never keep the process alive on their own.

export interface KeyedDebouncerOptions<T> {
  delayMs: number;
  onFlush: (key: string, items: T[]) => void | Promise<void>;
  /** Cap on buffered items per key; oldest are dropped first. Default 20. */
  maxItems?: number;
  onError?: (key: string, error: unknown) => void;
}

interface Pending<T> {
  items: T[];
  timer: ReturnType<typeof setTimeout>;
}

export class KeyedDebouncer<T> {
  private readonly pending = new Map<string, Pending<T>>();
  private readonly inflight = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly opts: KeyedDebouncerOptions<T>) {}

  /** Buffer `item` under `key` and (re)start that key's quiet-period timer. */
  push(key: string, item: T): void {
    if (this.stopped) return;
    const max = Math.max(1, this.opts.maxItems ?? 20);
    const existing = this.pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      while (existing.items.length > max) existing.items.shift();
      existing.timer = this.arm(key);
      return;
    }
    this.pending.set(key, { items: [item], timer: this.arm(key) });
  }

  private arm(key: string): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => void this.fire(key), Math.max(0, this.opts.delayMs));
    (t as unknown as { unref?: () => void }).unref?.();
    return t;
  }

  private fire(key: string): Promise<void> {
    const p = this.pending.get(key);
    if (!p) return Promise.resolve();
    this.pending.delete(key);
    clearTimeout(p.timer);
    const run = (async () => {
      try {
        await this.opts.onFlush(key, p.items);
      } catch (e) {
        this.opts.onError?.(key, e);
      }
    })();
    this.inflight.add(run);
    void run.finally(() => this.inflight.delete(run));
    return run;
  }

  /** Flush one key (or every key) immediately. Resolves when the flush handlers settle. */
  async flush(key?: string): Promise<void> {
    const keys = key !== undefined ? [key] : [...this.pending.keys()];
    await Promise.all(keys.map((k) => this.fire(k)));
  }

  /** Drop buffered items without flushing. */
  cancel(key?: string): void {
    const keys = key !== undefined ? [key] : [...this.pending.keys()];
    for (const k of keys) {
      const p = this.pending.get(k);
      if (!p) continue;
      clearTimeout(p.timer);
      this.pending.delete(k);
    }
  }

  pendingKeys(): string[] {
    return [...this.pending.keys()];
  }

  pendingCount(key: string): number {
    return this.pending.get(key)?.items.length ?? 0;
  }

  /** Stop accepting pushes, drop timers, wait for in-flight flushes. */
  async stop(opts: { flush?: boolean } = {}): Promise<void> {
    if (opts.flush) await this.flush();
    this.stopped = true;
    this.cancel();
    await Promise.all([...this.inflight]);
  }
}
