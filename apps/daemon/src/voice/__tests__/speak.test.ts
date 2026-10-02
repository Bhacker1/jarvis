// speak() end to end with a fake Kokoro + fake players: per-sentence WAVs, FIFO, say fallback.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { _setKokoroForTests } from "../kokoro";
import { _setPlayersForTests, speak, stopSpeaking, synthesize } from "../index";
import { parseWavHeader } from "../wav";

function fakeTts() {
  const calls: { text: string; voice: string; speed: number }[] = [];
  const audioFor = (text: string) => ({ audio: new Float32Array(text.length * 240), sampling_rate: 24_000 }); // 10 ms per char
  return {
    calls,
    async generate(text: string, o: { voice: string; speed: number }) {
      calls.push({ text, ...o });
      return audioFor(text);
    },
    async *stream(input: string | Iterable<string>, o: { voice: string; speed: number }) {
      // Real callers pass a closed TextSplitterStream; its sync iterator yields the sentences.
      const text = typeof input === "string" ? input : Array.from(input).join(" ");
      for (const s of text.split(/(?<=[.!?])\s+/)) {
        calls.push({ text: s, ...o });
        yield { text: s, phonemes: "", audio: audioFor(s) };
      }
    },
  };
}

describe("speak()/synthesize() with a fake engine", () => {
  const played: string[] = [];
  const said: string[] = [];
  let restore: () => void;
  const tts = fakeTts();
  beforeAll(() => {
    _setKokoroForTests(tts as never);
    restore = _setPlayersForTests({
      play: async (file) => {
        played.push(file);
        await new Promise((r) => setTimeout(r, 2));
      },
      say: async (text) => {
        said.push(text);
      },
    });
  });
  afterAll(() => {
    restore();
    _setKokoroForTests(null);
  });

  test("synthesize returns a PCM16 WAV with the right duration + default voice/speed", async () => {
    const out = await synthesize("**Good evening**, sir.");
    const info = parseWavHeader(out.wav);
    expect(info.sampleRate).toBe(24_000);
    expect(info.bitsPerSample).toBe(16);
    expect(out.text).toBe("Good evening, sir.");
    expect(out.seconds).toBeCloseTo(0.18, 5);
    expect(info.seconds).toBeCloseTo(out.seconds, 5);
    const last = tts.calls.at(-1)!;
    expect(last.voice).toBe("bm_fable");
    expect(last.speed).toBe(0.95);
  });

  test("speed is clamped and unknown voices fall back to the default", async () => {
    await synthesize("Hello.", { voice: "Daniel", speed: 9 });
    expect(tts.calls.at(-1)).toMatchObject({ voice: "bm_fable", speed: 1.5 });
    await synthesize("Hello.", { voice: "bm_george", speed: 0.1 });
    expect(tts.calls.at(-1)).toMatchObject({ voice: "bm_george", speed: 0.5 });
  });

  test("speak plays one temp WAV per sentence, serialised, and cleans up", async () => {
    played.length = 0;
    const r = await speak("Systems nominal. Reactor at ninety four percent. Shall I proceed?");
    expect(r.engine).toBe("kokoro");
    expect(r.sentences).toBe(3);
    expect(r.seconds).toBeGreaterThan(0.5);
    expect(played.length).toBe(3);
    expect(new Set(played).size).toBe(3);
    const fs = await import("node:fs");
    for (const f of played) expect(fs.existsSync(f)).toBe(false);
  });

  test("two concurrent speak() calls never interleave", async () => {
    played.length = 0;
    await Promise.all([speak("First one. Still first."), speak("Second one. Still second.")]);
    expect(played.length).toBe(4);
    // Files are named with a monotonic counter: all of utterance 1 precede utterance 2.
    const nums = played.map((f) => Number(f.match(/-(\d+)\.wav$/)![1]));
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
  });

  test("stopSpeaking() aborts queued utterances", async () => {
    const slow = _setPlayersForTests({ play: (_f, signal) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))) });
    const p1 = speak("Long one.");
    const p2 = speak("Queued one.");
    await new Promise((r) => setTimeout(r, 10));
    expect(stopSpeaking()).toBeGreaterThanOrEqual(1);
    await expect(p1).rejects.toThrow(/aborted/);
    await expect(p2).rejects.toThrow(/aborted/);
    slow();
    restore = _setPlayersForTests({ play: async (f) => void played.push(f), say: async (t) => void said.push(t) });
  });

  test("empty text is a no-op", async () => {
    expect(await speak("   ")).toMatchObject({ seconds: 0, sentences: 0 });
  });
});
