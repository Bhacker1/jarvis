// ensureKokoro() vs preload(): both load the model; only preload() kicks off the
// acknowledgement warm-up (local speech), so the Telegram path never pays for it.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { _resetAckWarmForTests, ackCache } from "../ack";
import { _setKokoroForTests, _setKokoroLoaderForTests } from "../kokoro";
import { ensureKokoro, preload } from "../index";

function fakeTts() {
  const calls: string[] = [];
  const audioFor = (text: string) => ({ audio: new Float32Array(text.length * 240), sampling_rate: 24_000 });
  return {
    calls,
    async generate(text: string) {
      calls.push(text);
      return audioFor(text);
    },
    async *stream(input: string | Iterable<string>) {
      const text = typeof input === "string" ? input : Array.from(input).join(" ");
      for (const s of text.split(/(?<=[.!?])\s+/)) {
        calls.push(s);
        yield { text: s, phonemes: "", audio: audioFor(s) };
      }
    },
  };
}

/** Waits until the background ack warm-up has stopped adding entries. */
async function settledAckCache(): Promise<number> {
  let last = -1;
  for (let i = 0; i < 200 && ackCache.size !== last; i++) {
    last = ackCache.size;
    await Bun.sleep(10);
  }
  return ackCache.size;
}

describe("ensureKokoro / preload", () => {
  beforeEach(() => _resetAckWarmForTests());
  afterAll(() => {
    _setKokoroForTests(null);
    _resetAckWarmForTests();
  });

  test("ensureKokoro() resolves true without warming acks; preload() still warms them", async () => {
    const tts = fakeTts();
    _setKokoroForTests(tts as never);
    expect(await ensureKokoro()).toBe(true);
    await Bun.sleep(30);
    expect(ackCache.size).toBe(0);
    expect(tts.calls).toEqual([]);
    expect(await preload()).toBe(true);
    expect(await settledAckCache()).toBeGreaterThan(0);
    expect(tts.calls.length).toBeGreaterThan(0);
  });

  test("never throws: false when the model cannot load, and nothing is warmed", async () => {
    _setKokoroForTests(null);
    const restore = _setKokoroLoaderForTests(async () => {
      throw new Error("no weights");
    });
    try {
      expect(await ensureKokoro()).toBe(false);
      expect(await preload()).toBe(false);
      await Bun.sleep(20);
      expect(ackCache.size).toBe(0);
    } finally {
      restore();
    }
  });
});
