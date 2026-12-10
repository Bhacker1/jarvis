// Speech → ogg/opus file for channels (Telegram voice notes). Reuses the Kokoro
// synthesiser behind `speak` (one model, loaded on first use, no audio cache) and
// pipes its float PCM through ffmpeg (same binary lookup as the Whisper decoder):
//   ffmpeg -f f32le -ar 24000 -ac 1 -i - -c:a libopus -b:a 32k -application voip -f ogg -
// Text is reduced to plain speakable prose and capped at TTS_EXPORT_MAX_CHARS on a
// sentence boundary — the text copy of the reply carries the rest.
import { log } from "../util/log";
import { ensureKokoro, loaderStatus, synthesizePcm, voiceSettings, type PcmResult, type SynthOptions } from "./index";
import { drain, findFfmpeg, iterateStream } from "./stt";
import { speakableText, splitSentences } from "./text";

export const TTS_EXPORT_MAX_CHARS = 1500;
export const OGG_OPUS_MEDIA_TYPE = "audio/ogg";
const OPUS_BITRATE = "32k";
/** Hard stop for a runaway encode (the longest allowed text is ~2 minutes of speech). */
const ENCODE_TIMEOUT_MS = 120_000;

export interface OggOpusResult {
  ogg: Uint8Array;
  durationSec: number;
  /** The prose that was actually spoken (plain, capped). */
  text: string;
}

/** Minimal child-process shape so tests can stub ffmpeg without spawning anything. */
export interface EncoderChild {
  stdin: { write(chunk: Uint8Array): unknown; flush?(): unknown; end(): unknown };
  stdout: AsyncIterable<Uint8Array>;
  stderr?: AsyncIterable<Uint8Array> | null;
  exited: Promise<number>;
  kill(): void;
}
export type SpawnEncoder = (bin: string, args: string[]) => EncoderChild;

const bunSpawn: SpawnEncoder = (bin, args) => {
  const proc = Bun.spawn([bin, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  return { stdin: proc.stdin, stdout: iterateStream(proc.stdout), stderr: iterateStream(proc.stderr), exited: proc.exited, kill: () => proc.kill() };
};

let spawnEncoder: SpawnEncoder = bunSpawn;
let ffmpegResolver: () => string | null = findFfmpeg;

/** Test hook: swap the ffmpeg spawner / locator. Returns a restore function. */
export function _setEncoderForTests(p: { spawn?: SpawnEncoder; ffmpeg?: () => string | null }): () => void {
  const prev = { spawn: spawnEncoder, ffmpeg: ffmpegResolver };
  if (p.spawn) spawnEncoder = p.spawn;
  if (p.ffmpeg) ffmpegResolver = p.ffmpeg;
  return () => {
    spawnEncoder = prev.spawn;
    ffmpegResolver = prev.ffmpeg;
  };
}

/**
 * Plain speakable prose (markdown stripped, URLs → "a link") cut to `max` chars at a
 * sentence boundary. Nothing is appended: the text reply already carries the rest.
 * A single over-long sentence falls back to a word boundary. "" when nothing speakable remains.
 */
export function capForVoiceNote(text: string, max = TTS_EXPORT_MAX_CHARS): string {
  const clean = speakableText(text, Number.MAX_SAFE_INTEGER);
  if (clean.length <= max) return clean;
  const kept: string[] = [];
  let len = 0;
  for (const sentence of splitSentences(clean)) {
    const add = sentence.length + (kept.length ? 1 : 0);
    if (len + add > max) break;
    kept.push(sentence);
    len += add;
  }
  if (kept.length) return kept.join(" ");
  return clean.slice(0, max).replace(/\s\S*$/, "").trim();
}

/** Encode mono float PCM to an ogg/opus file via ffmpeg (stdin → stdout, no temp files). */
export async function encodeOggOpus(audio: Float32Array, sampleRate: number): Promise<Uint8Array> {
  const bin = ffmpegResolver();
  if (!bin) throw new Error("ffmpeg not found — brew install ffmpeg");
  const args = ["-hide_banner", "-loglevel", "error", "-f", "f32le", "-ar", String(sampleRate), "-ac", "1", "-i", "-", "-c:a", "libopus", "-b:a", OPUS_BITRATE, "-application", "voip", "-f", "ogg", "-"];
  const child = spawnEncoder(bin, args);
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Read stdout while writing stdin, or a full pipe would deadlock the encoder.
  const reader = (async () => {
    for await (const c of child.stdout) {
      chunks.push(c);
      total += c.byteLength;
    }
  })();
  const timer = setTimeout(() => child.kill(), ENCODE_TIMEOUT_MS);
  try {
    const bytes = new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength); // f32le on a little-endian host
    const STEP = 64 * 1024;
    for (let o = 0; o < bytes.byteLength; o += STEP) {
      await child.stdin.write(bytes.subarray(o, Math.min(o + STEP, bytes.byteLength)));
      await child.stdin.flush?.();
    }
    await child.stdin.end();
    await reader;
    const code = await child.exited;
    if (code !== 0) {
      const stderr = await drain(child.stderr);
      const line = stderr.split("\n")[0]!.replace(/^(\[[^\]]*\]\s*)+/, "").slice(0, 200);
      throw new Error(`ffmpeg exited ${code}${line ? `: ${line}` : ""}`);
    }
  } catch (e) {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    await reader.catch(() => {});
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (total === 0) throw new Error("ffmpeg produced no audio");
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Text → ogg/opus voice note with the configured Kokoro voice/speed (overridable).
 * Loads the model on first use when `speak` has not already done so (the same
 * instance — never a second model). One pass, nothing cached. Backs ctx.synthesize.
 * ensureKokoro(), not preload(): the ack warm-up (~16 s of Kokoro work, every synthesis
 * ~1.8× slower meanwhile) is for local speech only — voice notes never play those WAVs.
 */
export async function synthesizeToOggOpus(text: string, opts: SynthOptions = {}): Promise<OggOpusResult> {
  const clean = capForVoiceNote(text);
  if (!clean) throw new Error("nothing to say");
  if (!ffmpegResolver()) throw new Error("ffmpeg not found — brew install ffmpeg");
  if (!(await ensureKokoro())) {
    const err = loaderStatus().error;
    throw new Error(`voice model unavailable${err ? `: ${err}` : ""}`);
  }
  const t0 = Date.now();
  const pcm = await synthesizePcm(clean, opts);
  const durationSec = pcm.audio.length / pcm.sampleRate;
  const ogg = await encodeOggOpus(pcm.audio, pcm.sampleRate);
  log(`voice: rendered ${durationSec.toFixed(1)}s voice note (${Math.round(ogg.byteLength / 1024)} KB, ${clean.length} chars) in ${Date.now() - t0}ms`);
  return { ogg, durationSec, text: pcm.text };
}

// ── Multi-note replies ─────────────────────────────────────────────────────────
// A long reply rendered as one note keeps the user waiting for the whole synthesis +
// encode + upload. Instead: a short lead note goes out first, the rest follows while
// it is being listened to. Synthesis and encode never run side by side (see
// synthesizeVoiceNotes): Kokoro (~0.49× real time on q8/cpu) would starve ffmpeg.

/** Setting `telegram.voiceTurn.chunking`: "auto" (short reply → one note; longer → early first note + the rest) | "single" (always one note). */
export type VoiceChunking = "auto" | "single";
/** Replies up to about this much speech go out as ONE note. */
export const VOICE_NOTE_SHORT_SEC = 12;
/** A lead sentence shorter than this takes the next sentence along (a 1-second note feels broken). */
export const VOICE_NOTE_LEAD_MIN_SEC = 3;
/** When the remainder is longer than this it is split once more (never more than VOICE_NOTE_MAX_NOTES notes). */
export const VOICE_NOTE_SPLIT_REST_SEC = 40;
export const VOICE_NOTE_MAX_NOTES = 3;
/** Kokoro speaking rate at speed 1.0, in characters of plain prose per second (measured; see apps/daemon/scripts/voice-bench.ts). */
export const VOICE_CHARS_PER_SEC = 15;

function validSpeed(speed: number | undefined): number {
  return typeof speed === "number" && Number.isFinite(speed) && speed > 0 ? speed : 1;
}

/** Rough duration of `text` when spoken at `speed`. */
export function estimateSpeechSec(text: string, speed = 1): number {
  return text.length / (VOICE_CHARS_PER_SEC * validSpeed(speed));
}

/**
 * Split a reply into the voice notes it should be sent as (1..VOICE_NOTE_MAX_NOTES), in order.
 * Never one note per sentence. [] when nothing speakable remains.
 */
export function planVoiceNotes(text: string, opts: { chunking?: VoiceChunking; speed?: number } = {}): string[] {
  const clean = capForVoiceNote(text);
  if (!clean) return [];
  const speed = validSpeed(opts.speed);
  const sentences = splitSentences(clean);
  if (opts.chunking === "single" || sentences.length <= 1 || estimateSpeechSec(clean, speed) <= VOICE_NOTE_SHORT_SEC) return [clean];
  // Lead: one sentence, two when the first is too short to stand alone — but always leave a second note.
  let leadN = 1;
  while (leadN < 2 && leadN < sentences.length - 1 && estimateSpeechSec(sentences.slice(0, leadN).join(" "), speed) < VOICE_NOTE_LEAD_MIN_SEC) leadN++;
  const lead = sentences.slice(0, leadN).join(" ");
  const rest = sentences.slice(leadN);
  const restText = rest.join(" ");
  if (rest.length < 2 || estimateSpeechSec(restText, speed) <= VOICE_NOTE_SPLIT_REST_SEC) return [lead, restText];
  // Split the remainder once, at the sentence boundary that balances the halves (by chars).
  let best = 1;
  let bestDiff = Infinity;
  for (let k = 1; k < rest.length; k++) {
    const diff = Math.abs(rest.slice(0, k).join(" ").length - rest.slice(k).join(" ").length);
    if (diff < bestDiff) {
      best = k;
      bestDiff = diff;
    }
  }
  return [lead, rest.slice(0, best).join(" "), rest.slice(best).join(" ")];
}

export interface VoiceNote extends OggOpusResult {
  /** 0-based position and total number of notes for this reply. */
  index: number;
  count: number;
  last: boolean;
  /** Wall-clock ms spent synthesizing / encoding this note. */
  synthMs: number;
  encodeMs: number;
}

let synthPcm: (text: string, opts?: SynthOptions) => Promise<PcmResult> = synthesizePcm;

/** Test hook: swap synthesizeVoiceNotes' PCM source (null restores). Returns a restore function. */
export function _setSynthForTests(fn: ((text: string, opts?: SynthOptions) => Promise<PcmResult>) | null): () => void {
  const prev = synthPcm;
  synthPcm = fn ?? synthesizePcm;
  return () => {
    synthPcm = prev;
  };
}

/**
 * Text → 1..3 ogg/opus voice notes, yielded strictly in order. Note N+1 starts synthesizing
 * only once note N is encoded, right before N is yielded, so it overlaps the consumer's
 * (network-bound) upload of N but never N's encode: ONNX Runtime's threads starve ffmpeg
 * (measured on an M2: a 4.5 s note's encode went from ~0.3 s to 2.6 s beside a synthesis,
 * delaying a 6-sentence reply's first note from ~2.3 s to 4.8 s). One synthesis at a time.
 */
export async function* synthesizeVoiceNotes(text: string, opts: SynthOptions & { chunking?: VoiceChunking; signal?: AbortSignal } = {}): AsyncGenerator<VoiceNote, void, void> {
  const { chunking, signal, ...synth } = opts;
  if (!capForVoiceNote(text)) throw new Error("nothing to say");
  if (!ffmpegResolver()) throw new Error("ffmpeg not found — brew install ffmpeg");
  if (!(await ensureKokoro())) {
    const err = loaderStatus().error;
    throw new Error(`voice model unavailable${err ? `: ${err}` : ""}`);
  }
  const chunks = planVoiceNotes(text, { chunking, speed: synth.speed ?? voiceSettings().speed });
  const count = chunks.length;
  const start = (i: number) => {
    const t0 = Date.now();
    const p = synthPcm(chunks[i]!, synth).then((pcm) => ({ pcm, ms: Date.now() - t0 }));
    // Abandoned when the consumer stops early; the in-order await below still sees the rejection.
    p.catch(() => {});
    return p;
  };
  if (signal?.aborted) return;
  let pending: ReturnType<typeof start> | null = start(0);
  for (let i = 0; i < count && pending; i++) {
    const { pcm, ms: synthMs } = await pending;
    pending = null;
    const t1 = Date.now();
    const ogg = await encodeOggOpus(pcm.audio, pcm.sampleRate);
    const encodeMs = Date.now() - t1;
    const durationSec = pcm.audio.length / pcm.sampleRate;
    log(`voice: rendered note ${i + 1}/${count} ${durationSec.toFixed(1)}s (${Math.round(ogg.byteLength / 1024)} KB, ${chunks[i]!.length} chars) synth ${synthMs}ms + encode ${encodeMs}ms`);
    // Next note's synthesis overlaps the consumer's upload of this one, never this encode.
    pending = i + 1 < count && !signal?.aborted ? start(i + 1) : null;
    yield { ogg, durationSec, text: pcm.text, index: i, count, last: i === count - 1, synthMs, encodeMs };
    if (signal?.aborted) return;
  }
}
