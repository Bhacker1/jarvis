import { describe, expect, test } from "bun:test";
import { SpeechQueue } from "../queue";

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      rej(new Error("aborted"));
    });
  });

describe("SpeechQueue", () => {
  test("runs jobs strictly one after another in FIFO order (fake player)", async () => {
    const q = new SpeechQueue();
    const log: string[] = [];
    let playing = 0;
    let maxConcurrent = 0;
    const play = (id: string, ms: number) => async (signal: AbortSignal) => {
      playing++;
      maxConcurrent = Math.max(maxConcurrent, playing);
      log.push(`start ${id}`);
      await sleep(ms, signal);
      log.push(`end ${id}`);
      playing--;
      return id;
    };
    const results = await Promise.all([q.enqueue(play("a", 20)), q.enqueue(play("b", 5)), q.enqueue(play("c", 1))]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(maxConcurrent).toBe(1);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(q.busy).toBe(false);
    expect(q.size).toBe(0);
  });

  test("a failing job does not block the next one", async () => {
    const q = new SpeechQueue();
    const bad = q.enqueue(async () => {
      throw new Error("boom");
    });
    const good = q.enqueue(async () => "ok");
    await expect(bad).rejects.toThrow("boom");
    expect(await good).toBe("ok");
  });

  test("stop() aborts the running job and drops the pending ones", async () => {
    const q = new SpeechQueue();
    const first = q.enqueue((signal) => sleep(5_000, signal));
    const second = q.enqueue(async () => "never");
    await sleep(5);
    expect(q.busy).toBe(true);
    expect(q.size).toBe(1);
    expect(q.stop()).toBe(2);
    await expect(first).rejects.toThrow("aborted");
    await expect(second).rejects.toThrow("aborted");
    expect(q.size).toBe(0);
    // Queue is reusable afterwards.
    expect(await q.enqueue(async () => 42)).toBe(42);
  });
});
