// Local speech-to-text: Whisper (onnx-community/whisper-*.en, q8, CPU) through
// @huggingface/transformers, fed 16 kHz mono PCM decoded by ffmpeg. Mirrors the
// Kokoro loader: dynamic import, lazy singleton, weights cached under
// <DATA_DIR>/models (never node_modules), never loaded at boot.
//
//   loadWhisper(modelId?)            — lazy singleton; concurrent callers share one load
//   decodeToPcm16k(input)            — ffmpeg → Float32Array (16 kHz mono), 10-minute cap
//   transcribe(audio, opts)          — decode + recognise; "" on silence
//   sttLoaderStatus()/unloadWhisper() — status + shutdown, like kokoro.ts
import fs from "node:fs";
import path from "node:path";
import type { AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";
import { DATA_DIR } from "../config";
import { log, warn } from "../util/log";
import { MODEL_DIR, type LoaderStatus } from "./kokoro";

export const DEFAULT_STT_MODEL_ID = "onnx-community/whisper-base.en";
export const STT_SAMPLE_RATE = 16_000;
/** Longest clip we will decode (seconds). Telegram voice notes are far shorter; this bounds memory. */
export const STT_MAX_SECONDS = 600;
/** Clips longer than this are transcribed in overlapping windows (Whisper's native context is 30 s). */
const CHUNK_SECONDS = 30;
const STRIDE_SECONDS = 5;
/** Known onnx-community q8 download sizes (approximate), for status text. */
const MODEL_SIZE_MB: Record<string, number> = {
  "onnx-community/whisper-tiny.en": 40,
  "onnx-community/whisper-tiny": 40,
  "onnx-community/whisper-base.en": 80,
  "onnx-community/whisper-base": 80,
  "onnx-community/whisper-small.en": 250,
  "onnx-community/whisper-small": 250,
};

export interface SttLoaderStatus extends LoaderStatus {
  modelId: string | null;
}

export interface TranscribeOptions {
  /** MIME type of `audio` (informational; ffmpeg sniffs the container). */
  mediaType?: string;
  /** ISO 639-1 source language. Ignored for English-only (`.en`) models. */
  language?: string;
  /** Hugging Face model id; defaults to DEFAULT_STT_MODEL_ID. The host passes `voice.sttModel`. */
  modelId?: string;
}

export interface TranscribeResult {
  text: string;
  durationSec: number;
  /** Wall-clock ms for decode + recognition. */
  ms: number;
}

/** The callable part of transformers' ASR pipeline (structural so tests can inject a fake). */
export type WhisperPipeline = (audio: Float32Array, options?: Record<string, unknown>) => Promise<{ text: string } | { text: string }[]>;

// ---------------------------------------------------------------------------
// model loader (same shape as loadKokoro)
// ---------------------------------------------------------------------------

let instance: WhisperPipeline | null = null;
let instanceModelId: string | null = null;
let loading: Promise<WhisperPipeline> | null = null;
let loadingModelId: string | null = null;
let lastError: string | null = null;
let loadMs: number | null = null;

export function sttLoaderStatus(): SttLoaderStatus {
  return { ready: instance !== null, loading: loading !== null, error: lastError, loadMs, modelId: instanceModelId ?? loadingModelId };
}

export const isWhisperReady = () => instance !== null;

export function sttModelSizeMb(modelId: string): number | null {
  return MODEL_SIZE_MB[modelId] ?? null;
}

/** Resolves the shared Whisper pipeline; concurrent callers share one load. Switching model ids reloads. */
export function loadWhisper(modelId: string = DEFAULT_STT_MODEL_ID): Promise<WhisperPipeline> {
  if (instance && instanceModelId === modelId) return Promise.resolve(instance);
  if (loading && loadingModelId === modelId) return loading;
  if (instance) unloadWhisper(); // a different model was requested
  const t0 = Date.now();
  loadingModelId = modelId;
  loading = (async () => {
    fs.mkdirSync(MODEL_DIR, { recursive: true });
    const tf = await import("@huggingface/transformers");
    tf.env.cacheDir = MODEL_DIR;
    tf.env.allowLocalModels = true;
    // transformers' pipeline() overload union is too wide for tsc; narrow it to the ASR task.
    const makePipeline = tf.pipeline as unknown as (task: "automatic-speech-recognition", model: string, opts: { dtype: string; device: string }) => Promise<AutomaticSpeechRecognitionPipeline>;
    const pipe = await makePipeline("automatic-speech-recognition", modelId, { dtype: "q8", device: "cpu" });
    return pipe as unknown as WhisperPipeline;
  })();
  const mine = loading;
  return mine.then(
    (pipe) => {
      if (loading !== mine) return pipe; // superseded by unload/reload while loading
      instance = pipe;
      instanceModelId = modelId;
      lastError = null;
      loadMs = Date.now() - t0;
      loading = null;
      loadingModelId = null;
      log(`voice: Whisper ${modelId} ready in ${loadMs}ms (cache ${MODEL_DIR})`);
      return pipe;
    },
    (e) => {
      if (loading === mine) {
        loading = null;
        loadingModelId = null;
      }
      lastError = (e as Error)?.message ?? String(e);
      warn(`voice: Whisper ${modelId} failed to load (${lastError})`);
      throw e;
    },
  );
}

/** Drops the loaded model (shutdown or model switch; a later call reloads). */
export function unloadWhisper(): void {
  const old = instance as unknown as { dispose?: () => Promise<void> } | null;
  instance = null;
  instanceModelId = null;
  loading = null;
  loadingModelId = null;
  void old?.dispose?.().catch(() => {});
}

/** Test hook: inject a fake pipeline (null clears). */
export function _setWhisperForTests(pipe: WhisperPipeline | null, modelId: string = DEFAULT_STT_MODEL_ID): void {
  instance = pipe;
  instanceModelId = pipe ? modelId : null;
  loading = null;
  loadingModelId = null;
  lastError = null;
}

// ---------------------------------------------------------------------------
// ffmpeg decode
// ---------------------------------------------------------------------------

/** Minimal child-process shape so tests can stub ffmpeg without spawning anything. */
export interface DecoderChild {
  stdout: AsyncIterable<Uint8Array>;
  stderr?: AsyncIterable<Uint8Array> | null;
  exited: Promise<number>;
  kill(): void;
}
export type SpawnDecoder = (bin: string, args: string[]) => DecoderChild;

const FFMPEG_CANDIDATES = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];

/** `ffmpeg` on PATH, else the usual Homebrew/system locations. Null when absent. */
export function findFfmpeg(): string | null {
  try {
    const onPath = Bun.which("ffmpeg");
    if (onPath) return onPath;
  } catch {
    /* not on Bun */
  }
  for (const p of FFMPEG_CANDIDATES) if (fs.existsSync(p)) return p;
  return null;
}

/** ReadableStream → async iterable (Bun.spawn pipes). Shared with tts-export.ts. */
export async function* iterateStream(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

const bunSpawn: SpawnDecoder = (bin, args) => {
  const proc = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { stdout: iterateStream(proc.stdout), stderr: iterateStream(proc.stderr), exited: proc.exited, kill: () => proc.kill() };
};

let spawnDecoder: SpawnDecoder = bunSpawn;
let ffmpegResolver: () => string | null = findFfmpeg;

/** Test hook: swap the ffmpeg spawner / locator. Returns a restore function. */
export function _setDecoderForTests(p: { spawn?: SpawnDecoder; ffmpeg?: () => string | null }): () => void {
  const prev = { spawn: spawnDecoder, ffmpeg: ffmpegResolver };
  if (p.spawn) spawnDecoder = p.spawn;
  if (p.ffmpeg) ffmpegResolver = p.ffmpeg;
  return () => {
    spawnDecoder = prev.spawn;
    ffmpegResolver = prev.ffmpeg;
  };
}

const TMP_DIR = path.join(DATA_DIR, "tmp");
let tmpCounter = 0;
async function writeTmp(data: Uint8Array): Promise<string> {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const file = path.join(TMP_DIR, `stt-${process.pid}-${Date.now()}-${++tmpCounter}.bin`);
  await fs.promises.writeFile(file, data);
  return file;
}

/** Collect a child's stderr as text (capped). Shared with tts-export.ts. */
export async function drain(stream: AsyncIterable<Uint8Array> | null | undefined, max = 4000): Promise<string> {
  if (!stream) return "";
  let out = "";
  try {
    for await (const chunk of stream) {
      out += Buffer.from(chunk).toString("utf8");
      if (out.length > max) break;
    }
  } catch {
    /* ignore */
  }
  return out.trim().slice(0, max);
}

/**
 * Decode any audio ffmpeg understands (ogg/opus voice notes, mp3, m4a, wav…) to
 * 16 kHz mono float PCM. A Buffer is spilled to a temp file first: mp4/m4a
 * containers need seekable input, which a pipe is not. Rejects clips longer
 * than STT_MAX_SECONDS and explains a missing ffmpeg.
 */
export async function decodeToPcm16k(input: Uint8Array | string, opts: { maxSeconds?: number } = {}): Promise<Float32Array> {
  const bin = ffmpegResolver();
  if (!bin) throw new Error("ffmpeg not found — brew install ffmpeg");
  const maxSeconds = opts.maxSeconds ?? STT_MAX_SECONDS;
  const maxBytes = maxSeconds * STT_SAMPLE_RATE * 4;
  const tmp = typeof input === "string" ? null : await writeTmp(input);
  const file = tmp ?? (input as string);
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-i", file, "-vn", "-f", "f32le", "-acodec", "pcm_f32le", "-ac", "1", "-ar", String(STT_SAMPLE_RATE), "-"];
  const child = spawnDecoder(bin, args);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of child.stdout) {
      chunks.push(chunk);
      total += chunk.byteLength;
      if (total > maxBytes) {
        child.kill();
        throw new Error(`audio longer than ${Math.round(maxSeconds / 60)} minutes is not transcribed`);
      }
    }
    const code = await child.exited;
    if (code !== 0) {
      const stderr = await drain(child.stderr);
      // First stderr line, minus ffmpeg's "[in#0 @ 0x…]" context prefix.
      const line = stderr.split("\n")[0]!.replace(/^(\[[^\]]*\]\s*)+/, "").slice(0, 200);
      throw new Error(`ffmpeg exited ${code}${line ? `: ${line}` : ""}`);
    }
  } finally {
    if (tmp) await fs.promises.unlink(tmp).catch(() => {});
  }
  // Copy into a fresh, 4-byte-aligned buffer (chunk views may start at odd offsets).
  const samples = Math.floor(total / 4);
  const pcm = new Float32Array(samples);
  const bytes = new Uint8Array(pcm.buffer);
  let off = 0;
  for (const c of chunks) {
    const n = Math.min(c.byteLength, samples * 4 - off);
    if (n <= 0) break;
    bytes.set(n === c.byteLength ? c : c.subarray(0, n), off);
    off += n;
  }
  return pcm;
}

// ---------------------------------------------------------------------------
// transcription
// ---------------------------------------------------------------------------

/** Trim, collapse whitespace, drop Whisper's silence tokens. "" when nothing was said. */
export function normalizeTranscript(raw: string | null | undefined): string {
  let t = String(raw ?? "");
  t = t.replace(/\[(?:BLANK_AUDIO|inaudible|silence|music|noise)\]/gi, " ").replace(/\((?:blank audio|inaudible|silence|music)\)/gi, " ");
  t = t.replace(/\s+/g, " ").trim();
  // Only punctuation / symbols left → nothing intelligible.
  if (!/[\p{L}\p{N}]/u.test(t)) return "";
  return t;
}

const isEnglishOnly = (modelId: string) => /\.en$/i.test(modelId);

// One recognition at a time: the ONNX session is not re-entrant and this keeps peak memory modest.
let lock: Promise<unknown> = Promise.resolve();

/** Decode + recognise. Loads the model on first use (not at boot). */
export async function transcribe(audio: Uint8Array, opts: TranscribeOptions = {}): Promise<TranscribeResult> {
  const t0 = Date.now();
  const modelId = opts.modelId || DEFAULT_STT_MODEL_ID;
  const pcm = await decodeToPcm16k(audio);
  const durationSec = pcm.length / STT_SAMPLE_RATE;
  if (pcm.length === 0) return { text: "", durationSec: 0, ms: Date.now() - t0 };
  const pipe = await loadWhisper(modelId);
  const genOpts: Record<string, unknown> = { return_timestamps: false };
  if (durationSec > CHUNK_SECONDS) {
    genOpts.chunk_length_s = CHUNK_SECONDS;
    genOpts.stride_length_s = STRIDE_SECONDS;
  }
  if (opts.language && !isEnglishOnly(modelId)) genOpts.language = opts.language;
  const run = lock.then(() => pipe(pcm, genOpts));
  lock = run.catch(() => {});
  const out = await run;
  const text = normalizeTranscript(Array.isArray(out) ? out.map((o) => o.text).join(" ") : out.text);
  const ms = Date.now() - t0;
  log(`voice: transcribed ${durationSec.toFixed(1)}s of audio in ${ms}ms (${text.length} chars)`);
  return { text, durationSec, ms };
}
