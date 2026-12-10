// synthesizeToOggOpus without a model or ffmpeg: a fake Kokoro + a stubbed ffmpeg child
// (captures stdin PCM, emits fake ogg bytes). Text capping and markdown stripping.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { _resetAckWarmForTests, ackCache, warmAcks } from "../ack";
import { _setKokoroForTests } from "../kokoro";
import { splitSentences } from "../text";
import {
  _setEncoderForTests,
  _setSynthForTests,
  capForVoiceNote,
  encodeOggOpus,
  estimateSpeechSec,
  planVoiceNotes,
  synthesizeToOggOpus,
  synthesizeVoiceNotes,
  TTS_EXPORT_MAX_CHARS,
  VOICE_CHARS_PER_SEC,
  type EncoderChild,
  type VoiceNote,
} from "../tts-export";
import type { PcmResult, SynthOptions } from "../index";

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
    // Voice notes no longer trigger warmAcks() (ensureKokoro, not preload), but other
    // callers may; run it to completion here so the fallback phrases never interleave.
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

/** One ~73-char sentence (~4.9 s at speed 1). */
const point = (n: number) => `Point ${n} covers the weather, the markets and the whole calendar for today.`;
const prose = (count: number) => Array.from({ length: count }, (_, i) => point(i + 1)).join(" ");

/** Plan invariants: ordered full coverage of the capped text, no empty chunk, at most 3 notes. */
function expectCoverage(text: string, chunks: string[]) {
  const clean = capForVoiceNote(text);
  expect(chunks.flatMap((c) => splitSentences(c))).toEqual(splitSentences(clean));
  expect(chunks.join(" ")).toBe(clean);
  expect(chunks.every((c) => c.length > 0)).toBe(true);
  expect(chunks.length).toBeLessThanOrEqual(3);
}

describe("estimateSpeechSec", () => {
  test("linear in length, inversely proportional to speed; bad speed counts as 1", () => {
    const t = "x".repeat(VOICE_CHARS_PER_SEC * 4);
    expect(estimateSpeechSec(t)).toBeCloseTo(4, 6);
    expect(estimateSpeechSec(t + t)).toBeCloseTo(8, 6);
    expect(estimateSpeechSec(t, 2)).toBeCloseTo(2, 6);
    expect(estimateSpeechSec(t, 0.5)).toBeCloseTo(8, 6);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(estimateSpeechSec(t, bad)).toBeCloseTo(4, 6);
    expect(estimateSpeechSec("")).toBe(0);
  });
});

describe("planVoiceNotes", () => {
  test("nothing speakable → no notes", () => {
    expect(planVoiceNotes("")).toEqual([]);
    expect(planVoiceNotes("** **")).toEqual([]);
  });

  test("short replies are one note", () => {
    expect(planVoiceNotes("Good evening, sir.")).toEqual(["Good evening, sir."]);
    const three = "Hello sir. The lights are on. Dinner is at seven.";
    expect(estimateSpeechSec(three)).toBeLessThan(12);
    expect(planVoiceNotes(three)).toEqual([three]);
    expect(planVoiceNotes("**Hi** there. *Done*.")).toEqual(["Hi there. Done."]);
  });

  test('"single" keeps a long reply in one note', () => {
    const long = prose(18);
    expect(planVoiceNotes(long, { chunking: "single" })).toEqual([capForVoiceNote(long)]);
  });

  test("~30 s of six sentences → lead sentence + the rest", () => {
    const text = prose(6);
    const sec = estimateSpeechSec(text);
    expect(sec).toBeGreaterThan(25);
    expect(sec).toBeLessThan(35);
    const notes = planVoiceNotes(text);
    expect(notes).toEqual([point(1), [2, 3, 4, 5, 6].map(point).join(" ")]);
    expectCoverage(text, notes);
  });

  test("a very short first sentence pulls the second into the lead", () => {
    const text = `Certainly, sir. ${prose(4)}`;
    const notes = planVoiceNotes(text);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toBe(`Certainly, sir. ${point(1)}`);
    expect(notes[1]).toBe([2, 3, 4].map(point).join(" "));
    expectCoverage(text, notes);
  });

  test("two sentences with a short first one → still two notes, second non-empty", () => {
    const text = `Certainly, sir. ${"And then it goes on and on and on, ".repeat(6)}until the end.`;
    expect(estimateSpeechSec(text)).toBeGreaterThan(12);
    expect(splitSentences(text)).toHaveLength(2);
    const notes = planVoiceNotes(text);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toBe("Certainly, sir.");
    expect(notes[1]!.length).toBeGreaterThan(0);
    expectCoverage(text, notes);
  });

  test("~90 s reply → exactly three notes, 2nd and 3rd balanced", () => {
    const text = prose(18);
    const sec = estimateSpeechSec(text);
    expect(sec).toBeGreaterThan(80);
    expect(sec).toBeLessThan(100);
    const notes = planVoiceNotes(text);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toBe(point(1));
    expect(Math.abs(notes[1]!.length - notes[2]!.length)).toBeLessThanOrEqual(point(10).length);
    expectCoverage(text, notes);
  });

  test("text over the cap is capped before planning", () => {
    const long = prose(40);
    expect(long.length).toBeGreaterThan(TTS_EXPORT_MAX_CHARS);
    const notes = planVoiceNotes(long);
    expect(notes).toHaveLength(3);
    expect(notes.join(" ")).toBe(capForVoiceNote(long));
    expect(notes.join(" ").length).toBeLessThanOrEqual(TTS_EXPORT_MAX_CHARS);
    expectCoverage(long, notes);
  });

  test("ordering/coverage invariant holds across inputs and speeds", () => {
    const inputs = [
      "Good evening, sir.",
      prose(3),
      prose(7),
      prose(12),
      prose(25),
      `Certainly, sir. Yes. ${prose(9)}`,
      `## Report\n\n**First**, the build passed. Then [the deploy](https://example.com) ran. ${prose(8)} Done!`,
      `Ok. ${"word ".repeat(150)}end.`,
    ];
    for (const text of inputs) {
      for (const speed of [0.5, 0.95, 1, 1.5, 2]) {
        expectCoverage(text, planVoiceNotes(text, { speed }));
        expectCoverage(text, planVoiceNotes(text, { speed, chunking: "single" }));
      }
    }
  });

  test("faster speed flips a borderline reply from two notes to one", () => {
    const text = prose(3); // ~14.7 s at 1.0
    expect(planVoiceNotes(text)).toHaveLength(2);
    expect(planVoiceNotes(text, { speed: 1.3 })).toEqual([text]);
    // bad speed counts as 1
    expect(planVoiceNotes(text, { speed: 0 })).toHaveLength(2);
    expect(planVoiceNotes(text, { speed: Number.NaN })).toHaveLength(2);
  });
});

/** Instrumented synthesizePcm stand-in: records calls, tracks concurrency, can fail one call. */
function fakeSynth(o: { failAt?: number; delayMs?: number } = {}) {
  const calls: { text: string; opts?: SynthOptions }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fn = async (text: string, opts?: SynthOptions): Promise<PcmResult> => {
    const i = calls.length;
    calls.push({ text, opts });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await Bun.sleep(o.delayMs ?? 2);
      if (i === o.failAt) throw new Error(`synth ${i} failed`);
      return { audio: new Float32Array(text.length * 240), sampleRate: 24_000, text };
    } finally {
      inFlight--;
    }
  };
  return { fn, calls, maxInFlight: () => maxInFlight };
}

/** Runs `fn`, then waits a moment; returns every unhandled rejection seen meanwhile. */
async function unhandledDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const h = (e: unknown) => void seen.push(e);
  process.on("unhandledRejection", h);
  try {
    await fn();
    await Bun.sleep(30);
  } finally {
    process.off("unhandledRejection", h);
  }
  return seen;
}

describe("synthesizeVoiceNotes", () => {
  let restoreEnc: () => void;
  let spawns = 0;
  beforeAll(async () => {
    _setKokoroForTests(fakeTts() as never);
    _resetAckWarmForTests();
    await warmAcks();
    restoreEnc = _setEncoderForTests({
      ffmpeg: () => "/fake/ffmpeg",
      spawn: () => {
        spawns++;
        return fakeChild().child;
      },
    });
  });
  afterAll(() => {
    restoreEnc();
    _setKokoroForTests(null);
    _resetAckWarmForTests();
  });

  /** Swap in a fake synthesizer for one test. */
  async function withSynth<T>(f: ReturnType<typeof fakeSynth>, run: () => Promise<T>): Promise<T> {
    const restore = _setSynthForTests(f.fn);
    try {
      return await run();
    } finally {
      restore();
    }
  }

  test("default path (fake Kokoro): one short note", async () => {
    spawns = 0;
    const notes: VoiceNote[] = [];
    for await (const n of synthesizeVoiceNotes("Good evening, sir.")) notes.push(n);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ text: "Good evening, sir.", index: 0, count: 1, last: true });
    expect(notes[0]!.ogg).toEqual(OGG);
    expect(notes[0]!.durationSec).toBeCloseTo(0.18, 5);
    expect(spawns).toBe(1);
  });

  test("single-note reply: exactly one synth and one encode", async () => {
    spawns = 0;
    const f = fakeSynth();
    const notes = await withSynth(f, async () => {
      const out: VoiceNote[] = [];
      for await (const n of synthesizeVoiceNotes("Hello sir. The lights are on.", { voice: "bm_george", speed: 1.1 })) out.push(n);
      return out;
    });
    expect(notes).toHaveLength(1);
    expect(f.calls).toEqual([{ text: "Hello sir. The lights are on.", opts: { voice: "bm_george", speed: 1.1 } }]);
    expect(spawns).toBe(1);
    expect(notes[0]).toMatchObject({ index: 0, count: 1, last: true, text: "Hello sir. The lights are on." });
    expect(notes[0]!.synthMs).toBeGreaterThanOrEqual(0);
    expect(notes[0]!.encodeMs).toBeGreaterThanOrEqual(0);
  });

  test("yields notes in order; the next synthesis starts before the consumer resumes; one at a time", async () => {
    spawns = 0;
    const text = prose(18);
    const plan = planVoiceNotes(text, { speed: 1 });
    expect(plan).toHaveLength(3);
    const f = fakeSynth();
    const seen: { note: VoiceNote; started: number }[] = [];
    await withSynth(f, async () => {
      for await (const note of synthesizeVoiceNotes(text, { speed: 1 })) {
        seen.push({ note, started: f.calls.length });
        await Bun.sleep(5); // "uploading"
      }
    });
    expect(seen.map((s) => [s.note.index, s.note.count, s.note.last])).toEqual([
      [0, 3, false],
      [1, 3, false],
      [2, 3, true],
    ]);
    expect(seen.map((s) => s.note.text)).toEqual(plan);
    expect(f.calls.map((c) => c.text)).toEqual(plan);
    // note 2's synthesis was already running when note 1 reached the consumer, etc.
    expect(seen.map((s) => s.started)).toEqual([2, 3, 3]);
    expect(f.maxInFlight()).toBe(1);
    expect(spawns).toBe(3);
  });

  test("the next synthesis starts only after this note's encode, before the consumer gets the note", async () => {
    const events: string[] = [];
    let synthN = 0;
    let encN = 0;
    const restoreSynth = _setSynthForTests(async (text) => {
      const i = synthN++;
      events.push(`synth(${i}) start`);
      await Bun.sleep(3);
      events.push(`synth(${i}) end`);
      return { audio: new Float32Array(text.length * 240), sampleRate: 24_000, text };
    });
    const restoreEnc = _setEncoderForTests({
      spawn: () => {
        const i = encN++;
        events.push(`encode(${i}) start`);
        const { child } = fakeChild();
        const exited = child.exited.then(async (code) => {
          await Bun.sleep(3); // a synthesis running beside the encode would show up in here
          events.push(`encode(${i}) end`);
          return code;
        });
        return { ...child, exited };
      },
    });
    let synth1StartedBeforeResume = false;
    try {
      for await (const note of synthesizeVoiceNotes(prose(6), { speed: 1 })) {
        events.push(`consumer note ${note.index}`);
        if (note.index === 0) synth1StartedBeforeResume = events.includes("synth(1) start");
        await Bun.sleep(5); // "uploading"
      }
    } finally {
      restoreEnc();
      restoreSynth();
    }
    expect(events).toEqual([
      "synth(0) start",
      "synth(0) end",
      "encode(0) start",
      "encode(0) end",
      "synth(1) start",
      "consumer note 0",
      "synth(1) end",
      "encode(1) start",
      "encode(1) end",
      "consumer note 1",
    ]);
    expect(synth1StartedBeforeResume).toBe(true);
  });

  test("rendering voice notes never warms the acknowledgement cache", async () => {
    _resetAckWarmForTests();
    for await (const n of synthesizeVoiceNotes("Good evening, sir.")) expect(n.index).toBe(0);
    await synthesizeToOggOpus("Good evening, sir.");
    await Bun.sleep(20);
    expect(ackCache.size).toBe(0);
  });

  test("synthesis failure on note 2: note 1 is yielded, then the iterator throws; nothing unhandled", async () => {
    const f = fakeSynth({ failAt: 1 });
    const got: VoiceNote[] = [];
    let error: unknown;
    const unhandled = await unhandledDuring(() =>
      withSynth(f, async () => {
        try {
          for await (const n of synthesizeVoiceNotes(prose(6), { speed: 1 })) {
            got.push(n);
            await Bun.sleep(10); // let note 2's synthesis reject while we "upload"
          }
        } catch (e) {
          error = e;
        }
      }),
    );
    expect(got.map((n) => n.index)).toEqual([0]);
    expect(String(error)).toContain("synth 1 failed");
    expect(unhandled).toEqual([]);
  });

  test("consumer break after note 1: no third synthesis, nothing rejects unhandled", async () => {
    const f = fakeSynth({ failAt: 1, delayMs: 10 });
    const unhandled = await unhandledDuring(() =>
      withSynth(f, async () => {
        for await (const n of synthesizeVoiceNotes(prose(18), { speed: 1 })) {
          expect(n.index).toBe(0);
          break;
        }
        await Bun.sleep(30); // the abandoned note-2 synthesis rejects in the background
      }),
    );
    expect(f.calls).toHaveLength(2);
    expect(unhandled).toEqual([]);
  });

  test("an aborted signal stops between notes", async () => {
    const f = fakeSynth();
    const ac = new AbortController();
    const got: VoiceNote[] = [];
    await withSynth(f, async () => {
      for await (const n of synthesizeVoiceNotes(prose(18), { speed: 1, signal: ac.signal })) {
        got.push(n);
        ac.abort();
      }
    });
    expect(got.map((n) => n.index)).toEqual([0]);
    await Bun.sleep(10);
    expect(f.calls).toHaveLength(2); // note 2 had already started; note 3 never did

    const f2 = fakeSynth();
    const pre = new AbortController();
    pre.abort();
    const none = await withSynth(f2, async () => {
      const out: VoiceNote[] = [];
      for await (const n of synthesizeVoiceNotes(prose(6), { signal: pre.signal })) out.push(n);
      return out;
    });
    expect(none).toEqual([]);
    expect(f2.calls).toHaveLength(0);
  });

  test("encode failure on a note throws at that note", async () => {
    const f = fakeSynth();
    let n = 0;
    const r = _setEncoderForTests({ spawn: () => (n++ === 1 ? fakeChild({ code: 1, stderr: "boom" }) : fakeChild()).child });
    const got: number[] = [];
    try {
      await withSynth(f, async () => {
        const it = synthesizeVoiceNotes(prose(6), { speed: 1 });
        for await (const note of it) got.push(note.index);
      });
      throw new Error("expected a throw");
    } catch (e) {
      expect(String(e)).toContain("ffmpeg exited 1: boom");
    } finally {
      r();
    }
    expect(got).toEqual([0]);
  });

  test('"nothing to say" and missing ffmpeg match synthesizeToOggOpus', async () => {
    const msg = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        return (e as Error).message;
      }
      return "no error";
    };
    const nothing = await msg(synthesizeVoiceNotes("** **").next());
    expect(nothing).toBe("nothing to say");
    expect(nothing).toBe(await msg(synthesizeToOggOpus("** **")));
    const r = _setEncoderForTests({ ffmpeg: () => null });
    try {
      const missing = await msg(synthesizeVoiceNotes("hello").next());
      expect(missing).toMatch(/ffmpeg not found/);
      expect(missing).toBe(await msg(synthesizeToOggOpus("hello")));
    } finally {
      r();
    }
  });
});
