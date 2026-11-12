// synthesizeToOggOpus without a model or ffmpeg: a fake Kokoro + a stubbed ffmpeg child
// (captures stdin PCM, emits fake ogg bytes). Text capping and markdown stripping.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { _resetAckWarmForTests, warmAcks } from "../ack";
import { _setKokoroForTests } from "../kokoro";
import { _setEncoderForTests, capForVoiceNote, encodeOggOpus, synthesizeToOggOpus, TTS_EXPORT_MAX_CHARS, type EncoderChild } from "../tts-export";

const enc = new TextEncoder();
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 9, 8, 7, 6, 5]);

function fakeTts() {
  const calls: { text: string; voice: string; speed: number }[] = [];
  const audioFor = (text: string) => {
    const a = new Float32Array(text.length * 240); // 10 ms per char
    for (let i = 0; i < a.length; i++) a[i] = Math.sin(i / 7);
    return { audio: a, sampling_rate: 24_000 };
  };
  return {
    calls,
    async generate(text: string, o: { voice: string; speed: number }) {
      calls.push({ text, ...o });
      return audioFor(text);
    },
    async *stream(input: string | Iterable<string>, o: { voice: string; speed: number }) {
      const text = typeof input === "string" ? input : Array.from(input).join(" ");
      for (const s of text.split(/(?<=[.!?])\s+/)) {
        calls.push({ text: s, ...o });
        yield { text: s, phonemes: "", audio: audioFor(s) };
      }
    },
  };
}

/** ffmpeg stand-in: records args + everything written to stdin, streams `out` on stdout. */
function fakeChild(opts: { out?: Uint8Array; code?: number; stderr?: string } = {}) {
  const written: Uint8Array[] = [];
  let ended = false;
  let killed = false;
  let release!: () => void;
  const done = new Promise<void>((r) => (release = r));
  async function* stdout() {
    await done; // real ffmpeg emits after reading its input
    const o = opts.out ?? OGG;
    yield o.subarray(0, 3);
    yield o.subarray(3);
  }
  async function* stderr() {
    if (opts.stderr) yield enc.encode(opts.stderr);
  }
  const child: EncoderChild = {
    stdin: {
      write: (c) => void written.push(new Uint8Array(c)),
      end: () => {
        ended = true;
        release();
      },
    },
    stdout: stdout(),
    stderr: stderr(),
    exited: done.then(() => opts.code ?? 0),
    kill: () => {
      killed = true;
      release();
    },
  };
  return { child, written, isEnded: () => ended, isKilled: () => killed };
}

describe("synthesizeToOggOpus", () => {
  const tts = fakeTts();
  let restore: () => void;
  let lastBin = "";
  let lastArgs: string[] = [];
  let next: () => EncoderChild = () => fakeChild().child;
  /** Last synthesis of exactly `text` (ignores any ack warm-up phrases in `calls`). */
  const lastCallFor = (text: string) => tts.calls.filter((c) => c.text === text).at(-1);
  beforeAll(async () => {
    _setKokoroForTests(tts as never);
    // preload() fires warmAcks() in the background once Kokoro is "ready"; run it to
    // completion here so the fallback phrases never interleave with recorded calls.
    _resetAckWarmForTests();
    await warmAcks();
    tts.calls.length = 0;
    restore = _setEncoderForTests({
      ffmpeg: () => "/fake/ffmpeg",
      spawn: (bin, args) => {
        lastBin = bin;
        lastArgs = args;
        return next();
      },
    });
  });
  afterAll(() => {
    restore();
    _setKokoroForTests(null);
    _resetAckWarmForTests();
  });

  test("pipes f32le PCM through ffmpeg and returns the ogg bytes + duration", async () => {
    const fc = fakeChild();
    next = () => fc.child;
    const r = await synthesizeToOggOpus("Good evening, sir.");
    expect(r.ogg).toEqual(OGG);
    expect(r.text).toBe("Good evening, sir.");
    expect(r.durationSec).toBeCloseTo(0.18, 5); // 18 chars × 10 ms
    expect(lastBin).toBe("/fake/ffmpeg");
    expect(lastArgs).toEqual(["-hide_banner", "-loglevel", "error", "-f", "f32le", "-ar", "24000", "-ac", "1", "-i", "-", "-c:a", "libopus", "-b:a", "32k", "-application", "voip", "-f", "ogg", "-"]);
    // stdin received every sample as little-endian float32, then was closed
    const total = fc.written.reduce((n, c) => n + c.byteLength, 0);
    expect(total).toBe(18 * 240 * 4);
    const first = new DataView(fc.written[0]!.buffer, fc.written[0]!.byteOffset).getFloat32(0, true);
    expect(first).toBeCloseTo(Math.sin(0), 6);
    const second = new DataView(fc.written[0]!.buffer, fc.written[0]!.byteOffset).getFloat32(4, true);
    expect(second).toBeCloseTo(Math.sin(1 / 7), 6);
    expect(fc.isEnded()).toBe(true);
    expect(fc.isKilled()).toBe(false);
    // default voice/speed from settings
    expect(lastCallFor("Good evening, sir.")).toMatchObject({ text: "Good evening, sir.", voice: "bm_fable", speed: 0.95 });
  });

  test("markdown, links and emoji are stripped before synthesis; voice/speed overrides pass through", async () => {
    next = () => fakeChild().child;
    const r = await synthesizeToOggOpus("## Status\n\n**All systems** nominal 🚀 — see [the dashboard](https://example.com/x) or https://example.com/y.", { voice: "bm_george", speed: 1.2 });
    // (speakableText's bare-URL rule also eats punctuation glued to the URL — existing behaviour)
    expect(r.text).toBe("Status All systems nominal — see the dashboard or a link");
    expect(lastCallFor(r.text)).toMatchObject({ text: r.text, voice: "bm_george", speed: 1.2 });
  });

  test("text over the cap is cut at a sentence boundary (nothing appended)", async () => {
    next = () => fakeChild().child;
    const sentence = "This is sentence number N and it rambles on for a while to fill space. ";
    const long = Array.from({ length: 40 }, (_, i) => sentence.replace("N", String(i + 1))).join("");
    expect(long.length).toBeGreaterThan(TTS_EXPORT_MAX_CHARS);
    const r = await synthesizeToOggOpus(long);
    expect(r.text.length).toBeLessThanOrEqual(TTS_EXPORT_MAX_CHARS);
    expect(r.text.endsWith("to fill space.")).toBe(true);
    expect(r.text).not.toContain("…");
    // the whole of what was spoken is a prefix of the cleaned original
    expect(long.replace(/\s+/g, " ").startsWith(r.text)).toBe(true);
  });

  test("ffmpeg failure surfaces its first stderr line; missing ffmpeg and empty text are explained", async () => {
    next = () => fakeChild({ code: 1, stderr: "[ogg @ 0x1] Unknown encoder 'libopus'\nmore" }).child;
    await expect(synthesizeToOggOpus("hello there")).rejects.toThrow(/ffmpeg exited 1: Unknown encoder 'libopus'/);
    await expect(synthesizeToOggOpus("** **")).rejects.toThrow(/nothing to say/);
    const r2 = _setEncoderForTests({ ffmpeg: () => null });
    try {
      await expect(synthesizeToOggOpus("hello")).rejects.toThrow(/ffmpeg not found/);
    } finally {
      r2();
    }
  });

  test("encodeOggOpus rejects when ffmpeg produces no output", async () => {
    next = () => fakeChild({ out: new Uint8Array(0) }).child;
    await expect(encodeOggOpus(new Float32Array(240), 24_000)).rejects.toThrow(/no audio/);
  });
});

describe("capForVoiceNote", () => {
  test("short text is returned clean and whole", () => {
    expect(capForVoiceNote("**Hi** there. *Done*.")).toBe("Hi there. Done.");
    expect(capForVoiceNote("")).toBe("");
  });
  test("cuts at the last sentence that fits; one giant sentence falls back to a word boundary", () => {
    const s = "Alpha bravo charlie. Delta echo foxtrot. Golf hotel india.";
    expect(capForVoiceNote(s, 40)).toBe("Alpha bravo charlie. Delta echo foxtrot.");
    expect(capForVoiceNote(s, 25)).toBe("Alpha bravo charlie.");
    expect(capForVoiceNote("word ".repeat(20).trim(), 12)).toBe("word word");
  });
});
