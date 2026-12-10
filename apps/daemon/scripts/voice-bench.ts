// Local benchmark of the daemon's speech pipeline: Whisper STT, Kokoro TTS and the
// ffmpeg ogg/opus encode, measured through the daemon's own modules (../src/voice/*).
//
//   JARVIS_DATA_DIR=/tmp/jarvis-voice-bench bun run apps/daemon/scripts/voice-bench.ts [--quick] [--skip-experiments]
//
// Never point JARVIS_DATA_DIR at the live data dir: model weights are read from
// <DATA_DIR>/models and any incidental writes (temp files, settings DB) land under it.
// The script refuses to run unless DATA_DIR resolves under /tmp. Prints a table and a
// final `BENCH_JSON=<json>` line. Warm numbers are the median of 3 runs (1 with --quick).
import fs from "node:fs";
import path from "node:path";

const argv = new Set(process.argv.slice(2));
const QUICK = argv.has("--quick");
const SKIP_EXPERIMENTS = argv.has("--skip-experiments");
const RUNS = QUICK ? 1 : 3;
const SPAWN_RUNS = QUICK ? 1 : 5;
const STABLE_RUNS = QUICK ? 1 : 5;
const EXPERIMENT_BUDGET_MS = 15 * 60_000;
/** Extra Kokoro dtypes we may download into the /tmp cache (approx. bytes, checked on HF). */
const EXTRA_KOKORO_DTYPES: Record<string, { file: string; bytes: number }> = {
  fp16: { file: "model_fp16.onnx", bytes: 163_234_740 },
  q4f16: { file: "model_q4f16.onnx", bytes: 154_586_422 },
};
const DOWNLOAD_BUDGET_BYTES = 350 * 1024 * 1024;

const NOTE = "Hey Jarvis, what's a good name for a golden retriever puppy? Keep it short.";
const REPLY2 = "How about Biscuit, sir? It suits a golden retriever rather well.";
const REPLY6 =
  "Very good, sir, I have looked over your calendar for the rest of the week. " +
  "Tomorrow morning is clear until your ten o'clock call with the design team. " +
  "Thursday afternoon is rather crowded, so I have suggested moving the dentist to Friday. " +
  "The weather looks fair, though I would take an umbrella on Wednesday evening. " +
  "Your parcel from the bookshop is expected to arrive on Thursday before noon. " +
  "Shall I draft a short note to the team confirming tomorrow's agenda?";

// ---------------------------------------------------------------------------
// safety: DATA_DIR must be a scratch dir under /tmp
// ---------------------------------------------------------------------------

const underTmp = (p: string) => {
  const r = path.resolve(p);
  return r.startsWith("/tmp/") || r.startsWith("/private/tmp/");
};
function abort(msg: string): never {
  console.error(`voice-bench: ABORT — ${msg}`);
  process.exit(2);
}
if (!process.env.JARVIS_DATA_DIR || !underTmp(process.env.JARVIS_DATA_DIR)) {
  abort("set JARVIS_DATA_DIR to a scratch dir under /tmp (e.g. JARVIS_DATA_DIR=/tmp/jarvis-voice-bench)");
}
if (process.env.JARVIS_DB_PATH && !underTmp(process.env.JARVIS_DB_PATH)) abort("JARVIS_DB_PATH must be under /tmp too");

// Dynamic imports so nothing (db/repo, loggers) evaluates before the check above.
const config = await import("../src/config");
const kokoro = await import("../src/voice/kokoro");
console.log(`DATA_DIR  = ${config.DATA_DIR}`);
console.log(`DB_PATH   = ${config.DB_PATH}`);
console.log(`MODEL_DIR = ${kokoro.MODEL_DIR}`);
if (!underTmp(config.DATA_DIR) || !underTmp(kokoro.MODEL_DIR) || !underTmp(config.DB_PATH)) abort("resolved DATA_DIR/MODEL_DIR/DB_PATH is not under /tmp");
if (!kokoro.isKokoroCached()) abort(`Kokoro weights not found under ${kokoro.MODEL_DIR} (copy them in first; this script never downloads the base models)`);

const tImport = performance.now();
const voice = await import("../src/voice/index");
const stt = await import("../src/voice/stt");
const ttsExport = await import("../src/voice/tts-export");
const text = await import("../src/voice/text");
const importMs = performance.now() - tImport;
if (!stt.isWhisperCached()) abort(`Whisper weights (${stt.DEFAULT_STT_MODEL_ID}) not found under ${kokoro.MODEL_DIR}`);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface Stat {
  n: number;
  min: number;
  median: number;
  max: number;
  samples: number[];
}
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
function stat(samples: number[]): Stat {
  const s = [...samples].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return { n: s.length, min: r1(s[0]!), median: r1(median), max: r1(s[s.length - 1]!), samples: samples.map(r1) };
}
async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = performance.now();
  const value = await fn();
  return { ms: performance.now() - t0, value };
}
async function bench<T>(n: number, fn: () => Promise<T>): Promise<{ stat: Stat; last: T }> {
  const samples: number[] = [];
  let last!: T;
  for (let i = 0; i < n; i++) {
    const r = await timed(fn);
    samples.push(r.ms);
    last = r.value;
  }
  return { stat: stat(samples), last };
}
const fmtStat = (s: Stat) => (s.n > 1 ? `${s.median} ms  (min ${s.min} / max ${s.max}, n=${s.n})` : `${s.median} ms  (n=1)`);
const errMsg = (e: unknown) => ((e as Error)?.message ?? String(e)).split("\n")[0]!.slice(0, 300);

const table: Array<[string, string, string]> = [];
let section = "";
function row(label: string, value: string) {
  table.push([section, label, value]);
  console.log(`  ${label.padEnd(52)} ${value}`);
}
function heading(title: string) {
  section = title;
  console.log(`\n== ${title}`);
}
function audioStats(a: Float32Array) {
  let sum = 0;
  let peak = 0;
  let nan = 0;
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!;
    if (!Number.isFinite(v)) {
      nan++;
      continue;
    }
    sum += v * v;
    if (Math.abs(v) > peak) peak = Math.abs(v);
  }
  return { rms: r3(Math.sqrt(sum / Math.max(1, a.length))), peak: r3(peak), nonFinite: nan };
}

const J: Record<string, unknown> = {
  when: new Date().toISOString(),
  quick: QUICK,
  runs: RUNS,
  host: { bun: Bun.version, platform: process.platform, arch: process.arch },
  modelDir: kokoro.MODEL_DIR,
  importMs: r1(importMs),
};

const settings = voice.voiceSettings();
const SPEED = settings.speed;
const VOICE = settings.kokoroVoice;
console.log(`voice settings (fallbacks in a scratch DB): kokoroVoice=${VOICE} speed=${SPEED} sttModel=${settings.sttModel}`);
J.settings = { kokoroVoice: VOICE, speed: SPEED, sttModel: settings.sttModel };

// ---------------------------------------------------------------------------
// 1. Kokoro cold load + first inference
// ---------------------------------------------------------------------------

heading("1. Kokoro-82M (q8, cpu) load");
const kLoad = await timed(() => kokoro.loadKokoro());
row("cold load (loadKokoro, fresh process)", `${r1(kLoad.ms)} ms  (loader loadMs ${kokoro.loaderStatus().loadMs})`);
const kFirst = await timed(() => voice.synthesizePcm(NOTE));
row("first inference after load (synthesizePcm NOTE)", `${r1(kFirst.ms)} ms`);
const kWarm = await bench(RUNS, () => voice.synthesizePcm(NOTE));
row("warm synthesizePcm NOTE", fmtStat(kWarm.stat));
// preload() (called by synthesizeToOggOpus / synthesizeVoiceNotes) starts ack.ts's warmAcks()
// in the background: ~15 Kokoro syntheses that would contend with every later measurement.
// Run it here, awaited, so the background call is a no-op (it is once per voice config).
let ackWarmMs: number | null = null;
let ackWarmed = 0;
try {
  const ack = (await import("../src/voice/ack")) as unknown as Record<string, unknown>;
  if (typeof ack.warmAcks === "function") {
    const w = await timed(() => (ack.warmAcks as () => Promise<number>)());
    ackWarmMs = r1(w.ms);
    ackWarmed = w.value;
    row("ack warm-up (warmAcks, awaited before benchmarking)", `${ackWarmMs} ms for ${ackWarmed} phrases`);
  }
} catch (e) {
  row("ack warm-up", `not available (${errMsg(e)})`);
}
J.kokoro = { coldLoadMs: r1(kLoad.ms), loaderLoadMs: kokoro.loaderStatus().loadMs, firstInferenceMs: r1(kFirst.ms), warmNoteSynth: kWarm.stat, ackWarmMs, ackWarmed };

// ---------------------------------------------------------------------------
// 2. Input clip (Telegram-like ogg/opus voice note)
// ---------------------------------------------------------------------------

heading("2. Input clip (NOTE → Kokoro → ogg/opus)");
const notePcm = kWarm.last;
const noteOgg = await ttsExport.encodeOggOpus(notePcm.audio, notePcm.sampleRate);
const noteSec = notePcm.audio.length / notePcm.sampleRate;
row("NOTE audio", `${r1(noteSec * 1000) / 1000} s, ${noteOgg.byteLength} bytes ogg`);
J.inputClip = { audioSec: r3(noteSec), oggBytes: noteOgg.byteLength };

// ---------------------------------------------------------------------------
// 3. Whisper
// ---------------------------------------------------------------------------

heading(`3. Whisper (${stt.DEFAULT_STT_MODEL_ID}, q8, cpu)`);
const wCold = await timed(() => stt.transcribe(noteOgg));
const wLoadMs = stt.sttLoaderStatus().loadMs;
row("cold transcribe (load + decode + first recognition)", `${r1(wCold.ms)} ms  (cold=${wCold.value.cold})`);
row("  of which model load (sttLoaderStatus().loadMs)", `${wLoadMs} ms`);
row("  transcript", JSON.stringify(wCold.value.text));
const wWarm = await bench(RUNS, () => stt.transcribe(noteOgg));
row("warm transcribe (decode + recognition)", fmtStat(wWarm.stat));
const dec = await bench(RUNS, () => stt.decodeToPcm16k(noteOgg));
row("decodeToPcm16k alone (ffmpeg → 16 kHz f32)", fmtStat(dec.stat));
row("warm recognition only (transcribe − decode, medians)", `${r1(wWarm.stat.median - dec.stat.median)} ms`);
row("warm STT real-time factor", `${r3(wWarm.stat.median / (noteSec * 1000))}`);
J.whisper = {
  coldTotalMs: r1(wCold.ms),
  loadMs: wLoadMs,
  coldFlag: wCold.value.cold,
  transcript: wCold.value.text,
  warmTranscribe: wWarm.stat,
  decodeOnly: dec.stat,
  warmRecognitionOnlyMs: r1(wWarm.stat.median - dec.stat.median),
  rtf: r3(wWarm.stat.median / (noteSec * 1000)),
};

// ---------------------------------------------------------------------------
// 4. Kokoro per reply + 5. ffmpeg encode + 6. before/after time-to-first-audio
// ---------------------------------------------------------------------------

type ReplyName = "REPLY2" | "REPLY6";
const replies: Record<ReplyName, string> = { REPLY2, REPLY6 };
const replyJson: Record<string, Record<string, unknown>> = {};
const cps: { chars: number; sec: number }[] = [];
const replyPcm: Record<string, { audio: Float32Array; sampleRate: number }> = {};

for (const [name, reply] of Object.entries(replies) as [ReplyName, string][]) {
  heading(`4. Kokoro ${name} (warm)`);
  const clean = text.speakableText(reply);
  const sentences = text.splitSentences(clean);
  row("speakable chars / sentences", `${clean.length} / ${sentences.length}`);
  const firstChunk = await bench(RUNS, async () => {
    for await (const c of voice.synthesizeChunks(reply)) return c.seconds;
    return 0;
  });
  row("(a) first chunk from synthesizeChunks", fmtStat(firstChunk.stat));
  const firstSent = await bench(RUNS, () => voice.synthesizePcm(sentences[0]!));
  row("(a') synthesizePcm(first sentence)", fmtStat(firstSent.stat));
  const total = await bench(RUNS, () => voice.synthesizePcm(reply));
  const audioSec = total.last.audio.length / total.last.sampleRate;
  replyPcm[name] = { audio: total.last.audio, sampleRate: total.last.sampleRate };
  const rtf = total.stat.median / (audioSec * 1000);
  const charsPerSec = clean.length / audioSec;
  cps.push({ chars: clean.length, sec: audioSec });
  row("(b) synthesizePcm(whole reply)", fmtStat(total.stat));
  row("(c) audio seconds", `${r3(audioSec)} s  (first sentence ${r3(firstChunk.last)} s)`);
  row("(c) real-time factor (synth ms / audio ms)", `${r3(rtf)}`);
  row(`(c) chars per second of speech @ speed ${SPEED}`, `${r1(charsPerSec)}`);

  heading(`5. ffmpeg encodeOggOpus ${name}`);
  const enc = await bench(RUNS, () => ttsExport.encodeOggOpus(total.last.audio, total.last.sampleRate));
  row("encodeOggOpus", fmtStat(enc.stat));
  row("output size", `${r1(enc.last.byteLength / 1024)} KB`);

  heading(`6. ${name} time to first audio (warm)`);
  const before = await bench(RUNS, () => ttsExport.synthesizeToOggOpus(reply));
  row("BEFORE synthesizeToOggOpus(reply) — whole reply", fmtStat(before.stat));
  const after: Record<string, unknown> = {};
  const mod = ttsExport as unknown as Record<string, unknown>;
  if (typeof mod.synthesizeVoiceNotes === "function") {
    const fn = mod.synthesizeVoiceNotes as (t: string) => unknown;
    const firstMs: number[] = [];
    const lastMs: number[] = [];
    let notes = 0;
    let noteSecs: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      let first = -1;
      let count = 0;
      const secs: number[] = [];
      const res = fn(reply);
      const record = (n: unknown) => {
        if (first < 0) first = performance.now() - t0;
        count++;
        const d = (n as { durationSec?: unknown } | null)?.durationSec;
        if (typeof d === "number") secs.push(r3(d));
      };
      if (res && typeof (res as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
        for await (const n of res as AsyncIterable<unknown>) record(n);
      } else {
        const out = await res;
        for (const n of Array.isArray(out) ? out : [out]) record(n);
      }
      firstMs.push(first);
      lastMs.push(performance.now() - t0);
      notes = count;
      noteSecs = secs;
    }
    const f = stat(firstMs);
    const l = stat(lastMs);
    row("AFTER synthesizeVoiceNotes → first note", fmtStat(f));
    row("AFTER synthesizeVoiceNotes → last note", fmtStat(l));
    row("AFTER notes yielded (durations s)", `${notes}  ${noteSecs.length ? JSON.stringify(noteSecs) : ""}`);
    row("speed-up of time-to-first-audio", `${r1(before.stat.median / Math.max(1, f.median))}x`);
    Object.assign(after, { present: true, firstNote: f, lastNote: l, notes, noteSecs });
  } else {
    const firstPcm = firstSent.last;
    const encFirst = await bench(RUNS, () => ttsExport.encodeOggOpus(firstPcm.audio, firstPcm.sampleRate));
    const est = firstSent.stat.median + encFirst.stat.median;
    row("AFTER: synthesizeVoiceNotes not present yet", "");
    row("  estimate = synth(first sentence) + its encode", `${r1(est)} ms  (${firstSent.stat.median} + ${encFirst.stat.median})`);
    row("  estimated speed-up of time-to-first-audio", `${r1(before.stat.median / Math.max(1, est))}x`);
    Object.assign(after, { present: false, estimateMs: r1(est), firstSentenceSynth: firstSent.stat, firstSentenceEncode: encFirst.stat });
  }

  replyJson[name] = {
    speakableChars: clean.length,
    sentences: sentences.length,
    firstChunk: firstChunk.stat,
    firstChunkAudioSec: r3(firstChunk.last),
    firstSentenceSynth: firstSent.stat,
    totalSynth: total.stat,
    audioSec: r3(audioSec),
    rtf: r3(rtf),
    charsPerSec: r1(charsPerSec),
    encode: enc.stat,
    oggKB: r1(enc.last.byteLength / 1024),
    before: before.stat,
    after,
  };
}
J.replies = replyJson;

const CHARS_PER_SEC = cps.reduce((a, c) => a + c.chars, 0) / cps.reduce((a, c) => a + c.sec, 0);
heading("5b. ffmpeg spawn cost");
const ffmpeg = stt.findFfmpeg();
if (!ffmpeg) abort("ffmpeg not found");
const spawn = await bench(SPAWN_RUNS, async () => {
  const p = Bun.spawn([ffmpeg, "-version"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return p.exited;
});
row(`ffmpeg -version wall (${ffmpeg})`, fmtStat(spawn.stat));
J.ffmpegSpawn = spawn.stat;

heading("CALIBRATION");
row(`CHARS_PER_SEC (speakable chars / audio s, speed ${SPEED}, voice ${VOICE})`, `${r1(CHARS_PER_SEC)}`);
console.log(`\nCHARS_PER_SEC=${r1(CHARS_PER_SEC)} (speed=${SPEED}, voice=${VOICE}; REPLY2 ${replyJson.REPLY2!.charsPerSec}, REPLY6 ${replyJson.REPLY6!.charsPerSec})`);
J.CHARS_PER_SEC = r1(CHARS_PER_SEC);
J.charsPerSecSpeed = SPEED;

// ---------------------------------------------------------------------------
// 7. Optional experiments (measurements only; no daemon code is changed)
// ---------------------------------------------------------------------------

interface ComboResult {
  combo: string;
  ok: boolean;
  error?: string;
  loadMs?: number;
  firstMs?: number;
  synth?: Stat;
  rtf?: number;
  audioSec?: number;
  sane?: boolean;
  audio?: ReturnType<typeof audioStats>;
  crashes?: number;
  /** Whisper transcript of the synthesized audio, and the share of expected words it contains. */
  asr?: string;
  asrWordHit?: number;
}
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);

if (!SKIP_EXPERIMENTS) {
  const expStart = performance.now();
  const overBudget = () => performance.now() - expStart > EXPERIMENT_BUDGET_MS;
  const tf = await import("@huggingface/transformers");
  const { KokoroTTS } = await import("kokoro-js");
  tf.env.cacheDir = kokoro.MODEL_DIR;
  tf.env.allowLocalModels = true;
  const kokoroOnnxDir = path.join(kokoro.MODEL_DIR, ...kokoro.KOKORO_MODEL_ID.split("/"), "onnx");
  const whisperOnnxDir = path.join(kokoro.MODEL_DIR, ...stt.DEFAULT_STT_MODEL_ID.split("/"), "onnx");
  const listOnnx = (d: string) => {
    try {
      return fs.readdirSync(d).filter((f) => f.endsWith(".onnx"));
    } catch {
      return [];
    }
  };
  const kokoroFilesBefore = listOnnx(kokoroOnnxDir);
  heading("7. Experiments");
  row("Kokoro onnx/ in cache", kokoroFilesBefore.join(", "));
  row("Whisper onnx/ in cache", listOnnx(whisperOnnxDir).join(", "));
  const replyClean = text.speakableText(REPLY2);
  const baselineSec = replyPcm.REPLY2!.audio.length / replyPcm.REPLY2!.sampleRate;
  const results: ComboResult[] = [];
  let downloaded = 0;
  // transformers dumps every input tensor on a failed run; keep the first line only.
  const origError = console.error;
  console.error = (...a: unknown[]) => origError(String(a[0] ?? "").split("\n")[0]!.slice(0, 300));

  async function tryKokoro(combo: string, dtype: string, device: string, sessionOptions?: Record<string, unknown>): Promise<ComboResult> {
    if (overBudget()) return { combo, ok: false, error: "skipped: experiment time budget exhausted" };
    const extra = EXTRA_KOKORO_DTYPES[dtype];
    if (extra && !fs.existsSync(path.join(kokoroOnnxDir, extra.file))) {
      if (downloaded + extra.bytes > DOWNLOAD_BUDGET_BYTES) return { combo, ok: false, error: "skipped: download budget" };
      downloaded += extra.bytes; // reserve before the attempt
      console.log(`  (downloading ${extra.file} ≈${Math.round(extra.bytes / 1e6)} MB into ${kokoroOnnxDir})`);
    }
    let dispose: (() => unknown) | null = null;
    try {
      const opts: Record<string, unknown> = { dtype, device };
      if (sessionOptions) opts.session_options = sessionOptions;
      const t0 = performance.now();
      const model = await tf.StyleTextToSpeech2Model.from_pretrained(kokoro.KOKORO_MODEL_ID, opts as never);
      const tok = await tf.AutoTokenizer.from_pretrained(kokoro.KOKORO_MODEL_ID);
      const loadMs = performance.now() - t0;
      dispose = () => model.dispose();
      const tts = new KokoroTTS(model, tok);
      const gen = () => tts.generate(replyClean, { voice: VOICE as never, speed: SPEED });
      const first = await timed(gen);
      const samples: number[] = [];
      let crashes = 0;
      let last = first.value;
      if (first.ms < 30_000) {
        for (let i = 0; i < STABLE_RUNS; i++) {
          try {
            const r = await timed(gen);
            samples.push(r.ms);
            last = r.value;
          } catch (e) {
            crashes++;
            console.log(`  ${combo}: run ${i + 1} failed: ${errMsg(e)}`);
          }
        }
      } else samples.push(first.ms);
      const audio = last.audio as Float32Array;
      const audioSec = audio.length / (last.sampling_rate || 24_000);
      const a = audioStats(audio);
      // Intelligibility: round-trip the output through the daemon's Whisper and count expected words heard.
      let asr = "";
      let asrWordHit = 0;
      try {
        const ogg = await ttsExport.encodeOggOpus(audio, last.sampling_rate || 24_000);
        asr = (await stt.transcribe(ogg)).text;
        const heard = new Set(words(asr));
        const want = words(replyClean);
        asrWordHit = r3(want.filter((w) => heard.has(w)).length / want.length);
      } catch (e) {
        asr = `ERROR ${errMsg(e)}`;
      }
      const sane =
        crashes === 0 && a.nonFinite === 0 && a.rms > 0.005 && a.peak < 1.5 && Math.abs(audioSec - baselineSec) / baselineSec <= 0.15 && asrWordHit >= 0.7;
      const synth = stat(samples.length ? samples : [first.ms]);
      return { combo, ok: true, loadMs: r1(loadMs), firstMs: r1(first.ms), synth, rtf: r3(synth.median / (audioSec * 1000)), audioSec: r3(audioSec), sane, audio: a, crashes, asr, asrWordHit };
    } catch (e) {
      return { combo, ok: false, error: errMsg(e) };
    } finally {
      try {
        await dispose?.();
      } catch {
        /* ignore */
      }
    }
  }

  const combos: Array<[string, string, string, Record<string, unknown>?]> = [
    ["q8/cpu (baseline, default threads)", "q8", "cpu"],
    ["q8/cpu intraOpNumThreads=1", "q8", "cpu", { intraOpNumThreads: 1 }],
    ["q8/cpu intraOpNumThreads=2", "q8", "cpu", { intraOpNumThreads: 2 }],
    ["q8/cpu intraOpNumThreads=4", "q8", "cpu", { intraOpNumThreads: 4 }],
    ["q8/device=coreml (transformers device)", "q8", "coreml"],
    ["q8/device=webgpu (transformers device)", "q8", "webgpu"],
    ["q8/device=auto (transformers device)", "q8", "auto"],
    ["q8/cpu + EP [coreml,cpu] (session_options)", "q8", "cpu", { executionProviders: ["coreml", "cpu"] }],
    ["q8/cpu + EP [webgpu,cpu] (session_options)", "q8", "cpu", { executionProviders: ["webgpu", "cpu"] }],
    ["fp16/cpu", "fp16", "cpu"],
    ["fp16/cpu + EP [coreml,cpu]", "fp16", "cpu", { executionProviders: ["coreml", "cpu"] }],
    ["q4f16/cpu", "q4f16", "cpu"],
    ["q4f16/cpu + EP [coreml,cpu]", "q4f16", "cpu", { executionProviders: ["coreml", "cpu"] }],
  ];
  heading(`7a. Kokoro dtype/device combos — REPLY2 synth, ${STABLE_RUNS} consecutive runs each`);
  for (const [combo, dtype, device, so] of combos) {
    const r = await tryKokoro(combo, dtype, device, so);
    results.push(r);
    if (r.ok)
      row(
        combo,
        `load ${r.loadMs} ms, first ${r.firstMs} ms, synth ${fmtStat(r.synth!)}, RTF ${r.rtf}, ${r.audioSec}s (baseline ${r3(baselineSec)}s) rms ${r.audio!.rms} asr ${r.asrWordHit} "${r.asr}" sane=${r.sane}`,
      );
    else row(combo, `ERROR: ${r.error}`);
  }
  console.error = origError;
  const base = results[0]!;
  let winner: ComboResult | null = null;
  if (base.ok) {
    for (const r of results.slice(1)) {
      if (!r.ok || !r.sane || (r.crashes ?? 0) > 0 || (r.synth?.n ?? 0) < STABLE_RUNS) continue;
      if (r.synth!.median <= base.synth!.median * 0.75 && (!winner || r.synth!.median < winner.synth!.median)) winner = r;
    }
  }
  const verdict = winner
    ? `${winner.combo} is faster by a stable margin: ${winner.synth!.median} ms vs ${base.synth!.median} ms (${r1((1 - winner.synth!.median / base.synth!.median) * 100)}% less)`
    : "no combo beats q8/cpu by ≥25% on medians with sane output and 5 clean runs";
  row("VERDICT (Kokoro)", verdict);
  const addedFiles = listOnnx(kokoroOnnxDir).filter((f) => !kokoroFilesBefore.includes(f));
  const addedBytes = addedFiles.reduce((a, f) => a + fs.statSync(path.join(kokoroOnnxDir, f)).size, 0);
  row("downloaded into /tmp cache", addedFiles.length ? `${addedFiles.join(", ")} (${r1(addedBytes / 1048576)} MB)` : "nothing");

  heading("7b. Whisper other dtypes");
  const suffixToDtype: Record<string, string> = { "": "fp32", _fp16: "fp16", _quantized: "q8", _int8: "int8", _uint8: "uint8", _q4: "q4", _q4f16: "q4f16", _bnb4: "bnb4" };
  const whisperFiles = listOnnx(whisperOnnxDir);
  const whisperDtypes = Object.entries(suffixToDtype)
    .filter(([suf]) => whisperFiles.includes(`encoder_model${suf}.onnx`) && whisperFiles.includes(`decoder_model_merged${suf}.onnx`))
    .map(([, d]) => d)
    .filter((d) => d !== "q8");
  const whisperExp: Record<string, unknown>[] = [];
  if (!whisperDtypes.length) row("other Whisper dtypes in cache", "none (only q8) — skipped, no download by design");
  const notePcm16 = await stt.decodeToPcm16k(noteOgg);
  for (const dtype of whisperDtypes) {
    if (overBudget()) break;
    try {
      const makePipeline = tf.pipeline as unknown as (task: string, model: string, opts: Record<string, unknown>) => Promise<(a: Float32Array, o?: Record<string, unknown>) => Promise<{ text: string }>>;
      const l = await timed(() => makePipeline("automatic-speech-recognition", stt.DEFAULT_STT_MODEL_ID, { dtype, device: "cpu" }));
      const first = await timed(() => l.value(notePcm16, { return_timestamps: false }));
      const warm = await bench(RUNS, () => l.value(notePcm16, { return_timestamps: false }));
      row(`whisper ${dtype}/cpu`, `load ${r1(l.ms)} ms, first ${r1(first.ms)} ms, warm ${fmtStat(warm.stat)}, "${warm.last.text.trim()}"`);
      whisperExp.push({ dtype, loadMs: r1(l.ms), firstMs: r1(first.ms), warm: warm.stat, text: warm.last.text.trim() });
    } catch (e) {
      row(`whisper ${dtype}/cpu`, `ERROR: ${errMsg(e)}`);
      whisperExp.push({ dtype, error: errMsg(e) });
    }
  }

  heading("7c. ONNX session thread count");
  const threadsNote =
    "Tunable only via InferenceSession options (session_options.intraOpNumThreads / interOpNumThreads). " +
    "transformers forwards options.session_options for models and pipeline(); kokoro-js KokoroTTS.from_pretrained only forwards " +
    "{dtype, device, progress_callback}, so the daemon's loadKokoro() cannot set it without constructing " +
    "StyleTextToSpeech2Model + AutoTokenizer itself (as this script does). tf.env.backends.onnx has no numThreads for onnxruntime-node (wasm-only knob).";
  row("tunable from here?", threadsNote);

  J.experiments = {
    elapsedMs: r1(performance.now() - expStart),
    kokoroCacheBefore: kokoroFilesBefore,
    downloaded: addedFiles,
    downloadedMB: r1(addedBytes / 1048576),
    kokoro: results,
    verdict,
    whisper: whisperExp.length ? whisperExp : "no other dtype cached",
    threads: threadsNote,
  };
}

// ---------------------------------------------------------------------------
// summary table + JSON
// ---------------------------------------------------------------------------

console.log("\n================ SUMMARY ================");
let last = "";
for (const [sec, label, value] of table) {
  if (sec !== last) {
    console.log(`\n[${sec}]`);
    last = sec;
  }
  console.log(`  ${label.padEnd(52)} ${value}`);
}
console.log("");
console.log(`BENCH_JSON=${JSON.stringify(J)}`);
process.exit(0);
