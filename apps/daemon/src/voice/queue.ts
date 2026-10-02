// Serialised FIFO for utterances: one job runs at a time so speech never overlaps.
// `stop()` aborts the running job (via its AbortSignal) and drops everything queued.

export type QueueJob<T> = (signal: AbortSignal) => Promise<T>;

interface Entry {
  run: QueueJob<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  controller: AbortController;
}

export class SpeechQueue {
  private pending: Entry[] = [];
  private current: Entry | null = null;
  private draining = false;

  /** Number of utterances waiting (excludes the one playing). */
  get size(): number {
    return this.pending.length;
  }

  get busy(): boolean {
    return this.current !== null || this.pending.length > 0;
  }

  /** Enqueue a job; resolves with the job's result once it has run to completion. */
  enqueue<T>(run: QueueJob<T>): Promise<T> {
    const p = new Promise<T>((resolve, reject) => {
      this.pending.push({ run: run as QueueJob<unknown>, resolve: resolve as (v: unknown) => void, reject, controller: new AbortController() });
      void this.drain();
    });
    // Fire-and-forget callers (channel deliveries) never attach a handler; a stop()
    // must not surface as an unhandled rejection. Awaiting callers still see the error.
    p.catch(() => {});
    return p;
  }

  /** Abort the running job and discard the queue. Dropped jobs reject with "aborted". */
  stop(reason = "aborted"): number {
    const dropped = this.pending.splice(0);
    for (const e of dropped) {
      e.controller.abort(reason);
      e.reject(new Error(reason));
    }
    if (this.current) this.current.controller.abort(reason);
    return dropped.length + (this.current ? 1 : 0);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.pending.length) {
        const e = this.pending.shift()!;
        this.current = e;
        try {
          const v = await e.run(e.controller.signal);
          e.resolve(v);
        } catch (err) {
          e.reject(err);
        } finally {
          this.current = null;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
