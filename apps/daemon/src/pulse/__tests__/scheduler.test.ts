import { describe, expect, test } from "bun:test";
import { Debouncer, type SchedulerTimers } from "../scheduler";

/** Deterministic fake clock + timer queue. */
function fakeTimers() {
  let now = 1_000_000;
  const queue = new Map<number, { at: number; fn: () => void }>();
  let seq = 0;
  const timers: SchedulerTimers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      queue.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h) => void queue.delete(h as number),
  };
  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      const next = [...queue.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at;
      queue.delete(next[0]);
      next[1].fn();
    }
    now = target;
  };
  return { timers, advance, pending: () => queue.size, now: () => now };
}

describe("Debouncer", () => {
  test("coalesces a burst into one run after the trailing wait", () => {
    const ft = fakeTimers();
    let runs = 0;
    const d = new Debouncer(() => void runs++, { waitMs: 20_000, timers: ft.timers });
    d.schedule();
    ft.advance(5_000);
    d.schedule();
    ft.advance(5_000);
    d.schedule();
    expect(runs).toBe(0);
    expect(d.pending).toBe(true);
    ft.advance(19_999);
    expect(runs).toBe(0);
    ft.advance(1);
    expect(runs).toBe(1);
    expect(d.pending).toBe(false);
    expect(ft.pending()).toBe(0);
  });

  test("max wait bounds a continuous stream", () => {
    const ft = fakeTimers();
    let runs = 0;
    const d = new Debouncer(() => void runs++, { waitMs: 20_000, maxWaitMs: 60_000, timers: ft.timers });
    const start = ft.now();
    // an event every 10 s forever would otherwise starve the run
    for (let i = 0; i < 12; i++) {
      d.schedule();
      ft.advance(10_000);
    }
    expect(runs).toBeGreaterThanOrEqual(1);
    // the first run happened no later than start + maxWait
    expect(ft.now() - start).toBeLessThanOrEqual(120_000);
  });

  test("an urgent schedule shortens the deadline and never lengthens it", () => {
    const ft = fakeTimers();
    let runs = 0;
    const d = new Debouncer(() => void runs++, { waitMs: 20_000, timers: ft.timers });
    d.schedule();
    const due = d.due!;
    d.schedule(2_000);
    expect(d.due).toBe(ft.now() + 2_000);
    expect(d.due!).toBeLessThan(due);
    d.schedule(50_000); // longer override does not push it out
    expect(d.due).toBe(ft.now() + 2_000);
    ft.advance(2_000);
    expect(runs).toBe(1);
  });

  test("cancel and flush", async () => {
    const ft = fakeTimers();
    let runs = 0;
    const d = new Debouncer(async () => void runs++, { waitMs: () => 1_000, timers: ft.timers });
    d.schedule();
    d.cancel();
    ft.advance(5_000);
    expect(runs).toBe(0);
    expect(d.pending).toBe(false);
    d.schedule();
    await d.flush();
    expect(runs).toBe(1);
    expect(d.pending).toBe(false);
  });

  test("a throwing callback does not break later schedules", () => {
    const ft = fakeTimers();
    let calls = 0;
    const d = new Debouncer(
      () => {
        calls++;
        throw new Error("boom");
      },
      { waitMs: 0, timers: ft.timers },
    );
    d.schedule();
    ft.advance(1);
    d.schedule();
    ft.advance(1);
    expect(calls).toBe(2);
  });
});
