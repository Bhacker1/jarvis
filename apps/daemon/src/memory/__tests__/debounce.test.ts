import { describe, expect, test } from "bun:test";
import { KeyedDebouncer } from "../debounce";

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("KeyedDebouncer", () => {
  test("batches pushes under one key and fires once after the quiet period", async () => {
    const flushes: [string, number[]][] = [];
    const d = new KeyedDebouncer<number>({ delayMs: 30, onFlush: (k, items) => void flushes.push([k, items]) });
    d.push("a", 1);
    await tick(10);
    d.push("a", 2);
    await tick(10);
    d.push("a", 3);
    expect(flushes.length).toBe(0);
    expect(d.pendingCount("a")).toBe(3);
    await tick(50);
    expect(flushes).toEqual([["a", [1, 2, 3]]]);
    expect(d.pendingKeys()).toEqual([]);
  });

  test("keys are independent", async () => {
    const flushes: string[] = [];
    const d = new KeyedDebouncer<number>({ delayMs: 20, onFlush: (k) => void flushes.push(k) });
    d.push("a", 1);
    d.push("b", 1);
    await tick(40);
    expect(flushes.sort()).toEqual(["a", "b"]);
  });

  test("maxItems keeps the newest items", async () => {
    let got: number[] = [];
    const d = new KeyedDebouncer<number>({ delayMs: 10, maxItems: 2, onFlush: (_k, items) => void (got = items) });
    d.push("a", 1);
    d.push("a", 2);
    d.push("a", 3);
    await d.flush("a");
    expect(got).toEqual([2, 3]);
  });

  test("flush runs immediately and cancel drops", async () => {
    const flushes: number[][] = [];
    const d = new KeyedDebouncer<number>({ delayMs: 10_000, onFlush: (_k, items) => void flushes.push(items) });
    d.push("a", 1);
    await d.flush();
    expect(flushes).toEqual([[1]]);
    d.push("b", 2);
    d.cancel("b");
    await d.flush();
    expect(flushes).toEqual([[1]]);
  });

  test("handler errors go to onError and do not break later flushes", async () => {
    const errors: unknown[] = [];
    let n = 0;
    const d = new KeyedDebouncer<number>({
      delayMs: 5,
      onFlush: async () => {
        n++;
        if (n === 1) throw new Error("boom");
      },
      onError: (_k, e) => void errors.push(e),
    });
    d.push("a", 1);
    await d.flush();
    d.push("a", 2);
    await d.flush();
    expect(errors.length).toBe(1);
    expect(n).toBe(2);
  });

  test("stop() refuses new pushes and waits for in-flight work", async () => {
    let done = false;
    const d = new KeyedDebouncer<number>({
      delayMs: 1,
      onFlush: async () => {
        await tick(20);
        done = true;
      },
    });
    d.push("a", 1);
    const flushing = d.flush("a");
    await d.stop();
    await flushing;
    expect(done).toBe(true);
    d.push("a", 2);
    expect(d.pendingKeys()).toEqual([]);
  });
});
