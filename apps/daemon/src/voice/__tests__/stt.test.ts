// Whisper STT without a model or ffmpeg: decodeToPcm16k against a stubbed ffmpeg
// child, transcript post-processing, transcribe() with an injected pipeline, loader
// status transitions. Nothing here downloads anything.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { isKokoroCached } from "../kokoro";
import {
  DEFAULT_STT_MODEL_ID,
  STT_SAMPLE_RATE,
  _setDecoderForTests,
  _setWhisperForTests,
  _setWhisperLoaderForTests,
  decodeToPcm16k,
  isWhisperCached,
  loadWhisper,
  normalizeTranscript,
  preloadWhisper,
  sttLoaderStatus,
  transcribe,
  unloadWhisper,
  type DecoderChild,
  type WhisperPipeline,
} from "../stt";

const enc = new TextEncoder();

/** An ffmpeg stand-in that streams `samples` as little-endian float32 in odd-sized chunks. */
function fakeChild(samples: Float32Array, opts: { code?: number; stderr?: string; chunk?: number; onKill?: () => void } = {}): DecoderChild {
  const bytes = new Uint8Array(samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength));
  const size = opts.chunk ?? 7; // deliberately not a multiple of 4
  async function* out() {
    for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
  }
  async function* err() {
    if (opts.stderr) yield enc.encode(opts.stderr);
  }
  return { stdout: out(), stderr: err(), exited: Promise.resolve(opts.code ?? 0), kill: () => opts.onKill?.() };
}

function samplesFor(seconds: number): Float32Array {
  const n = Math.round(seconds * STT_SAMPLE_RATE);
  const s = new Float32Array(n);
  for (let i = 0; i < n; i++) s[i] = Math.sin(i / 10);
  return s;
}

describe("decodeToPcm16k", () => {
  let restore: () => void;
  let lastArgs: string[] = [];
  let lastBin = "";
  let next: () => DecoderChild = () => fakeChild(new Float32Array(0));
  beforeAll(() => {
    restore = _setDecoderForTests({
      ffmpeg: () => "/fake/ffmpeg",
      spawn: (bin, args) => {
        lastBin = bin;
        lastArgs = args;
        return next();
      },
    });
  });
  afterAll(() => restore());

  test("parses an f32le stream into a Float32Array of the expected length and values", async () => {
    const want = samplesFor(0.1);
    next = () => fakeChild(want);
    const got = await decodeToPcm16k(new Uint8Array([0x4f, 0x67, 0x67, 0x53]));
    expect(got.length).toBe(want.length);
    expect(got[0]).toBeCloseTo(want[0]!, 6);
    expect(got[want.length - 1]).toBeCloseTo(want[want.length - 1]!, 6);
    expect(lastBin).toBe("/fake/ffmpeg");
    expect(lastArgs.slice(-9)).toEqual(["-f", "f32le", "-acodec", "pcm_f32le", "-ac", "1", "-ar", "16000", "-"]);
    // A Buffer input is spilled to a temp file (seekable containers) which is removed afterwards.
    const inFile = lastArgs[lastArgs.indexOf("-i") + 1]!;
    expect(inFile).toMatch(/stt-\d+-\d+-\d+\.bin$/);
    expect(fs.existsSync(inFile)).toBe(false);
  });

  test("a path input is passed straight to ffmpeg; a trailing partial sample is dropped", async () => {
    const want = samplesFor(0.01);
    next = () => {
      const c = fakeChild(want);
      const extra = (async function* () {
        yield* c.stdout;
        yield new Uint8Array([1, 2]); // half a float
      })();
      return { ...c, stdout: extra };
    };
    const got = await decodeToPcm16k("/tmp/some-voice.oga");
    expect(got.length).toBe(want.length);
    expect(lastArgs[lastArgs.indexOf("-i") + 1]).toBe("/tmp/some-voice.oga");
  });

  test("missing ffmpeg is a clear, actionable error", async () => {
    const r = _setDecoderForTests({ ffmpeg: () => null });
    try {
      await expect(decodeToPcm16k(new Uint8Array([1]))).rejects.toThrow("ffmpeg not found — brew install ffmpeg");
    } finally {
      r();
      _setDecoderForTests({ ffmpeg: () => "/fake/ffmpeg" });
    }
  });

  test("non-zero exit surfaces ffmpeg's first stderr line", async () => {
    next = () => fakeChild(new Float32Array(0), { code: 1, stderr: "Invalid data found when processing input\nmore" });
    await expect(decodeToPcm16k(new Uint8Array([1]))).rejects.toThrow(/ffmpeg exited 1: Invalid data found/);
  });

  test("clips over the cap are rejected and the child is killed", async () => {
    let killed = 0;
    next = () => fakeChild(samplesFor(2), { chunk: 4096, onKill: () => killed++ });
    await expect(decodeToPcm16k(new Uint8Array([1]), { maxSeconds: 1 })).rejects.toThrow(/longer than/);
    expect(killed).toBe(1);
  });
});

describe("normalizeTranscript", () => {
  test("trims, collapses whitespace, drops silence tokens, '' when nothing is said", () => {
    expect(normalizeTranscript("  Hello,   there.\n\tHow are you? ")).toBe("Hello, there. How are you?");
    expect(normalizeTranscript("[BLANK_AUDIO]")).toBe("");
    expect(normalizeTranscript(" [BLANK_AUDIO] okay [inaudible] ")).toBe("okay");
    expect(normalizeTranscript("...")).toBe("");
    expect(normalizeTranscript("")).toBe("");
    expect(normalizeTranscript(undefined)).toBe("");
    expect(normalizeTranscript("Grüße aus Zürich 😀")).toBe("Grüße aus Zürich 😀");
  });
});

describe("transcribe() with an injected pipeline", () => {
  const calls: { samples: number; opts: Record<string, unknown> }[] = [];
  let restore: () => void;
  let clipSeconds = 3;
  beforeAll(() => {
    restore = _setDecoderForTests({ ffmpeg: () => "/fake/ffmpeg", spawn: () => fakeChild(samplesFor(clipSeconds), { chunk: 8192 }) });
  });
  afterAll(() => {
    restore();
    unloadWhisper();
  });
  afterEach(() => {
    calls.length = 0;
    unloadWhisper();
  });
  const fakePipe = (text: string) => async (pcm: Float32Array, opts?: Record<string, unknown>) => {
    calls.push({ samples: pcm.length, opts: opts ?? {} });
    return { text };
  };

  test("short clip: whitespace is normalised, duration reported, no chunking", async () => {
    clipSeconds = 3;
    _setWhisperForTests(fakePipe("  Good   evening, sir. "));
    const r = await transcribe(new Uint8Array([1, 2, 3]));
    expect(r.text).toBe("Good evening, sir.");
    expect(r.durationSec).toBeCloseTo(3, 3);
    expect(r.ms).toBeGreaterThanOrEqual(0);
    expect(r.cold).toBe(false); // the pipeline was already in place
    expect(calls).toHaveLength(1);
    expect(calls[0]!.samples).toBe(3 * STT_SAMPLE_RATE);
    expect(calls[0]!.opts).toEqual({ return_timestamps: false });
  });

  test("clips over 30 s are chunked with a 5 s stride", async () => {
    clipSeconds = 31;
    _setWhisperForTests(fakePipe("long"));
    await transcribe(new Uint8Array([1]));
    expect(calls[0]!.opts).toEqual({ return_timestamps: false, chunk_length_s: 30, stride_length_s: 5 });
  });

  test("language is forwarded only to multilingual models; array outputs are joined", async () => {
    clipSeconds = 2;
    _setWhisperForTests(fakePipe("hi"), "onnx-community/whisper-base.en");
    await transcribe(new Uint8Array([1]), { language: "de", modelId: "onnx-community/whisper-base.en" });
    expect(calls[0]!.opts.language).toBeUndefined();
    const multi = async (pcm: Float32Array, opts?: Record<string, unknown>) => {
      calls.push({ samples: pcm.length, opts: opts ?? {} });
      return [{ text: " Guten " }, { text: "Abend " }];
    };
    _setWhisperForTests(multi, "onnx-community/whisper-base");
    const r = await transcribe(new Uint8Array([1]), { language: "de", modelId: "onnx-community/whisper-base" });
    expect(calls[1]!.opts.language).toBe("de");
    expect(r.text).toBe("Guten Abend");
  });

  test("silence: empty decode never touches the model; blank tokens become ''", async () => {
    clipSeconds = 0;
    _setWhisperForTests(fakePipe("should not be called"));
    const r = await transcribe(new Uint8Array([1]));
    expect(r).toMatchObject({ text: "", durationSec: 0 });
    expect(calls).toHaveLength(0);
    clipSeconds = 1;
    _setWhisperForTests(fakePipe("[BLANK_AUDIO]"));
    expect((await transcribe(new Uint8Array([1]))).text).toBe("");
  });
});

describe("loader status transitions", () => {
  afterAll(() => unloadWhisper());
  test("unloaded → injected (ready) → unloaded; loadWhisper reuses the injected instance", async () => {
    unloadWhisper();
    expect(sttLoaderStatus()).toEqual({ ready: false, loading: false, error: null, loadMs: null, modelId: null });
    const pipe = async () => ({ text: "x" });
    _setWhisperForTests(pipe);
    expect(sttLoaderStatus()).toMatchObject({ ready: true, loading: false, error: null, modelId: DEFAULT_STT_MODEL_ID });
    // Same model id → the injected pipeline is returned without importing transformers.
    expect(await loadWhisper(DEFAULT_STT_MODEL_ID)).toBe(pipe);
    unloadWhisper();
    expect(sttLoaderStatus()).toMatchObject({ ready: false, loading: false, modelId: null });
  });
});

describe("cold starts and preloadWhisper() with a fake loader", () => {
  const calls: { samples: number; silent: boolean; opts: Record<string, unknown> }[] = [];
  let restoreDecoder: () => void;
  let restoreLoader: () => void = () => {};
  let clipSeconds = 2;
  let active = 0;
  let maxActive = 0;
  let loads = 0;
  beforeAll(() => {
    restoreDecoder = _setDecoderForTests({ ffmpeg: () => "/fake/ffmpeg", spawn: () => fakeChild(samplesFor(clipSeconds), { chunk: 8192 }) });
  });
  afterAll(() => {
    restoreDecoder();
    unloadWhisper();
  });
  afterEach(() => {
    restoreLoader();
    restoreLoader = () => {};
    calls.length = 0;
    active = maxActive = loads = 0;
    clipSeconds = 2;
    unloadWhisper();
  });
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A pipeline that records each call and how many ran at once (the ONNX session is not re-entrant). */
  const trackingPipe = (text: string, opts: { delayMs?: number; failFirst?: boolean } = {}): WhisperPipeline => {
    let n = 0;
    return async (pcm, o) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        calls.push({ samples: pcm.length, silent: pcm.every((x) => x === 0), opts: o ?? {} });
        await tick(opts.delayMs ?? 0);
        if (opts.failFirst && n++ === 0) throw new Error("onnx warm-up boom");
        return { text };
      } finally {
        active--;
      }
    };
  };
  const useLoader = (pipe: WhisperPipeline, opts: { delayMs?: number; fail?: boolean } = {}) => {
    restoreLoader = _setWhisperLoaderForTests(async () => {
      loads++;
      await tick(opts.delayMs ?? 0);
      if (opts.fail) throw new Error("no weights");
      return pipe;
    });
  };

  test("transcribe() is cold when it had to load the model, warm afterwards", async () => {
    useLoader(trackingPipe("hello"));
    const first = await transcribe(new Uint8Array([1]));
    expect(first).toMatchObject({ text: "hello", cold: true });
    const second = await transcribe(new Uint8Array([1]));
    expect(second.cold).toBe(false);
    expect(loads).toBe(1);
  });

  test("an empty decode reports cold: false and never loads", async () => {
    useLoader(trackingPipe("x"));
    clipSeconds = 0;
    expect(await transcribe(new Uint8Array([1]))).toMatchObject({ text: "", durationSec: 0, cold: false });
    expect(loads).toBe(0);
  });

  test("preloadWhisper() loads and runs exactly one warm-up on 1 s of silence; the next transcribe is warm", async () => {
    useLoader(trackingPipe("ok"));
    expect(await preloadWhisper()).toBe(true);
    expect(loads).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ samples: STT_SAMPLE_RATE, silent: true, opts: { return_timestamps: false } });
    expect(sttLoaderStatus()).toMatchObject({ ready: true, modelId: DEFAULT_STT_MODEL_ID });
    const r = await transcribe(new Uint8Array([1]));
    expect(r).toMatchObject({ text: "ok", cold: false });
    expect(calls).toHaveLength(2);
  });

  test("preloadWhisper({ warmup: false }) only loads", async () => {
    useLoader(trackingPipe("ok"));
    expect(await preloadWhisper(DEFAULT_STT_MODEL_ID, { warmup: false })).toBe(true);
    expect(loads).toBe(1);
    expect(calls).toHaveLength(0);
  });

  test("a failed load resolves false (no throw); a later transcribe still loads lazily", async () => {
    useLoader(trackingPipe("never"), { fail: true });
    expect(await preloadWhisper()).toBe(false);
    expect(sttLoaderStatus()).toMatchObject({ ready: false, loading: false, error: "no weights" });
    restoreLoader();
    useLoader(trackingPipe("later"));
    expect(await transcribe(new Uint8Array([1]))).toMatchObject({ text: "later", cold: true });
  });

  test("a failed warm-up resolves false (no throw); the loaded model still serves transcribe", async () => {
    useLoader(trackingPipe("fine", { failFirst: true }));
    expect(await preloadWhisper()).toBe(false);
    expect(await transcribe(new Uint8Array([1]))).toMatchObject({ text: "fine", cold: false });
    expect(calls).toHaveLength(2);
  });

  test("warm-up and a concurrent transcribe share one load and never run the pipeline re-entrantly", async () => {
    useLoader(trackingPipe("both", { delayMs: 20 }), { delayMs: 10 });
    const [ok, r] = await Promise.all([preloadWhisper(), transcribe(new Uint8Array([1]))]);
    expect(ok).toBe(true);
    expect(r).toMatchObject({ text: "both", cold: true }); // it waited on the preload's load
    expect(loads).toBe(1);
    expect(calls).toHaveLength(2);
    expect(maxActive).toBe(1);
  });
});

describe("model cache detection", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-stt-cache-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("isWhisperCached: missing → false, empty dir → false, populated → true", () => {
    const id = "onnx-community/whisper-tiny.en";
    expect(isWhisperCached(id, dir)).toBe(false);
    const modelDir = path.join(dir, "onnx-community", "whisper-tiny.en");
    fs.mkdirSync(modelDir, { recursive: true });
    expect(isWhisperCached(id, dir)).toBe(false);
    fs.writeFileSync(path.join(modelDir, "config.json"), "{}");
    expect(isWhisperCached(id, dir)).toBe(true);
    expect(isWhisperCached(DEFAULT_STT_MODEL_ID, dir)).toBe(false);
  });

  test("path-escaping ids are never 'cached'; a missing base dir never throws", () => {
    expect(isWhisperCached("../onnx-community", dir)).toBe(false);
    expect(isWhisperCached("onnx-community//x", dir)).toBe(false);
    expect(isWhisperCached(DEFAULT_STT_MODEL_ID, path.join(dir, "nope"))).toBe(false);
  });

  test("isKokoroCached needs the default (q8) weight file, not just the directory", () => {
    expect(isKokoroCached(dir)).toBe(false);
    const k = path.join(dir, "onnx-community", "Kokoro-82M-v1.0-ONNX");
    fs.mkdirSync(path.join(k, "onnx"), { recursive: true });
    expect(isKokoroCached(dir)).toBe(false);
    fs.writeFileSync(path.join(k, "onnx", "model_quantized.onnx"), "w");
    expect(isKokoroCached(dir)).toBe(true);
  });
});
