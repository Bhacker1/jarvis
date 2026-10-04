// Instant acknowledgements: fallback selection, the 700 ms model race, the WAV cache.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { ACK_FALLBACKS, applyAddress, classifyAckIntent, pickFallbackAck, sanitizeAck } from "@jarvis/shared";
import { _setKokoroForTests } from "../kokoro";
import { ACK_CACHE_MAX, AckCache, _resetAckWarmForTests, _setAckDepsForTests, ackCache, ackText, ackWav, acknowledge, warmAcks, type AckProvider } from "../ack";
import { parseWavHeader } from "../wav";

const allPhrases = Object.values(ACK_FALLBACKS).flat();

describe("fallback acknowledgements (pure)", () => {
  test("classifies requests by shape", () => {
    expect(classifyAckIntent("search for flights to Oslo")).toBe("lookup");
    expect(classifyAckIntent("What's the weather tomorrow?")).toBe("lookup");
    expect(classifyAckIntent("send mum a text")).toBe("action");
    expect(classifyAckIntent("could you open safari")).toBe("action");
    expect(classifyAckIntent("why is the sky blue")).toBe("question");
    expect(classifyAckIntent("I think that's all")).toBe("generic");
  });

  test("deterministic: same request → same phrase; address applied; ≤ 8 words", () => {
    const a = pickFallbackAck("turn off the lights", "sir");
    expect(a).toBe(pickFallbackAck("Turn off the lights ", "sir"));
    expect(a.endsWith(", sir.")).toBe(true);
    expect(allPhrases.map((p) => applyAddress(p, "sir"))).toContain(a);
    expect(pickFallbackAck("turn off the lights", "")).not.toMatch(/sir/);
    expect(pickFallbackAck("turn off the lights", "Tony")).toMatch(/, Tony\.$/);
    for (const p of allPhrases) expect(applyAddress(p, "sir").split(" ").length).toBeLessThanOrEqual(8);
  });

  test("sanitizeAck cleans model output and rejects junk", () => {
    expect(sanitizeAck('"Right away, sir."')).toBe("Right away, sir.");
    expect(sanitizeAck("**Checking now, sir**\nSecond line ignored")).toBe("Checking now, sir.");
    expect(sanitizeAck("Very good sir")).toBe("Very good sir.");
    expect(sanitizeAck("Certainly, sir. I will now begin by opening the application you asked for")).toBeNull(); // > 8 words
    expect(sanitizeAck("see https://example.com")).toBeNull();
    expect(sanitizeAck("")).toBeNull();
    expect(sanitizeAck("...")).toBeNull();
    expect(sanitizeAck(null)).toBeNull();
  });
});

function fakeProvider(opts: { delayMs?: number; text?: string; ready?: boolean; fail?: boolean; calls?: string[] }): AckProvider {
  return {
    describe: () => ({ ready: opts.ready ?? true }),
    complete: ({ prompt, signal }) =>
      new Promise((resolve, reject) => {
        opts.calls?.push(prompt);
        const t = setTimeout(() => (opts.fail ? reject(new Error("boom")) : resolve({ text: opts.text ?? "Right away, sir." })), opts.delayMs ?? 0);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        });
      }),
  };
}

describe("ackText(): model race with a fallback", () => {
  afterEach(() => _setAckDepsForTests(null));

  test("fast model line is used (sanitised)", async () => {
    const calls: string[] = [];
    _setAckDepsForTests({ provider: async () => fakeProvider({ delayMs: 5, text: ' "Checking the calendar now, sir." ', calls }), address: () => "sir", budgetMs: 700 });
    const r = await ackText("what's on my calendar today?");
    expect(r).toMatchObject({ text: "Checking the calendar now, sir.", source: "model" });
    expect(calls[0]).toContain("what's on my calendar today?");
  });

  test("slow model (> budget) → deterministic fallback, and the call is aborted", async () => {
    let aborted = false;
    const provider: AckProvider = {
      describe: () => ({ ready: true }),
      complete: ({ signal }) =>
        new Promise((_res, rej) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("aborted"));
          });
        }),
    };
    _setAckDepsForTests({ provider: async () => provider, address: () => "sir", budgetMs: 30 });
    const t0 = Date.now();
    const r = await ackText("open safari");
    expect(Date.now() - t0).toBeLessThan(400);
    expect(r.source).toBe("fallback");
    expect(r.text).toBe(pickFallbackAck("open safari", "sir"));
    expect(aborted).toBe(true);
  });

  test("absent / not-ready / failing provider → fallback", async () => {
    _setAckDepsForTests({ provider: async () => null, address: () => "sir" });
    expect((await ackText("hello")).source).toBe("fallback");
    _setAckDepsForTests({ provider: async () => fakeProvider({ ready: false }), address: () => "sir" });
    expect((await ackText("hello")).source).toBe("fallback");
    _setAckDepsForTests({ provider: async () => fakeProvider({ fail: true }), address: () => "sir" });
    expect((await ackText("hello")).source).toBe("fallback");
    _setAckDepsForTests({
      provider: async () => {
        throw new Error("no provider");
      },
    });
    expect((await ackText("hello")).source).toBe("fallback");
  });

  test("the claude-cli provider is known-slow: instant fallback, no model call", async () => {
    const calls: string[] = [];
    const slow = { ...fakeProvider({ delayMs: 5, text: "Right away, sir.", calls }), id: "claude-cli" };
    _setAckDepsForTests({ provider: async () => slow, address: () => "sir", budgetMs: 700 });
    const t0 = Date.now();
    const r = await ackText("open safari");
    expect(Date.now() - t0).toBeLessThan(50);
    expect(r.source).toBe("fallback");
    expect(calls).toEqual([]);
    // Other ids still race the model.
    _setAckDepsForTests({ provider: async () => ({ ...fakeProvider({ delayMs: 5, calls }), id: "anthropic" }), address: () => "sir" });
    expect((await ackText("open safari")).source).toBe("model");
  });

  test("model junk (too long / empty) → fallback", async () => {
    _setAckDepsForTests({ provider: async () => fakeProvider({ text: "Certainly sir, I shall begin by looking into every one of your requests immediately" }), address: () => "sir" });
    expect((await ackText("do everything")).source).toBe("fallback");
    _setAckDepsForTests({ provider: async () => fakeProvider({ text: "   " }), address: () => "sir" });
    expect((await ackText("do everything")).source).toBe("fallback");
  });

  test("persona address flows into the fallback and the prompt", async () => {
    const calls: string[] = [];
    _setAckDepsForTests({ provider: async () => fakeProvider({ delayMs: 1000, calls }), address: () => "Tony", budgetMs: 20 });
    const r = await ackText("lights off");
    expect(r.text).toMatch(/, Tony\.$/);
  });
});

describe("AckCache", () => {
  test("LRU with a cap; key is voice|speed|normalised text", () => {
    const c = new AckCache(3);
    const wav = (n: number) => new Uint8Array([n]);
    c.set("Right away, sir.", "bm_fable", 0.95, wav(1));
    c.set("One moment, sir.", "bm_fable", 0.95, wav(2));
    c.set("Checking, sir.", "bm_fable", 0.95, wav(3));
    expect(c.size).toBe(3);
    expect(c.get("  right AWAY, sir. ", "bm_fable", 0.95)).toEqual(wav(1)); // hit refreshes recency
    c.set("Very good, sir.", "bm_fable", 0.95, wav(4)); // evicts the least recent: "One moment"
    expect(c.has("One moment, sir.", "bm_fable", 0.95)).toBe(false);
    expect(c.has("Right away, sir.", "bm_fable", 0.95)).toBe(true);
    expect(c.has("Right away, sir.", "bm_george", 0.95)).toBe(false);
    expect(c.has("Right away, sir.", "bm_fable", 1.2)).toBe(false);
    expect(ACK_CACHE_MAX).toBeGreaterThanOrEqual(allPhrases.length);
  });
});

describe("ackWav()/acknowledge()/warmAcks() with a fake Kokoro", () => {
  const generated: string[] = [];
  const tts = {
    async generate(text: string) {
      generated.push(text);
      return { audio: new Float32Array(2400), sampling_rate: 24_000 }; // 100 ms
    },
    async *stream() {
      /* unused for short texts */
    },
  };
  beforeAll(() => {
    _setKokoroForTests(tts as never);
    _resetAckWarmForTests();
    _setAckDepsForTests({ provider: async () => null, address: () => "sir" });
  });
  afterAll(() => {
    _setKokoroForTests(null);
    _setAckDepsForTests(null);
    _resetAckWarmForTests();
  });

  test("second request for the same line is served from the cache", async () => {
    generated.length = 0;
    const a = await ackWav("Right away, sir.");
    expect(a.cached).toBe(false);
    expect(parseWavHeader(a.wav).sampleRate).toBe(24_000);
    expect(a.seconds).toBeCloseTo(0.1, 3);
    const b = await ackWav("right away, sir.");
    expect(b.cached).toBe(true);
    expect(b.seconds).toBeCloseTo(0.1, 3);
    expect(generated).toEqual(["Right away, sir."]);
    expect(ackCache.has("Right away, sir.", "bm_fable", 0.95)).toBe(true);
  });

  test("acknowledge() combines the line and audio", async () => {
    const r = await acknowledge("search for cheap flights");
    expect(r.source).toBe("fallback");
    expect(r.text).toBe(pickFallbackAck("search for cheap flights", "sir"));
    expect(r.wav.byteLength).toBeGreaterThan(44);
  });

  test("warmAcks() pre-synthesises every fallback phrase once", async () => {
    _resetAckWarmForTests();
    generated.length = 0;
    const n = await warmAcks();
    const expected = new Set(allPhrases.map((p) => applyAddress(p, "sir")));
    expect(n).toBe(expected.size);
    expect(new Set(generated)).toEqual(expected);
    expect(await warmAcks()).toBe(0); // same voice/speed/address → no-op
    for (const t of expected) expect(ackCache.has(t, "bm_fable", 0.95)).toBe(true);
  });
});
