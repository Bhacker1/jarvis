// Speech → ogg/opus file for channels (Telegram voice notes). Reuses the Kokoro
// synthesiser behind `speak` (one model, loaded on first use, no audio cache) and
// pipes its float PCM through ffmpeg (same binary lookup as the Whisper decoder):
//   ffmpeg -f f32le -ar 24000 -ac 1 -i - -c:a libopus -b:a 32k -application voip -f ogg -
// Text is reduced to plain speakable prose and capped at TTS_EXPORT_MAX_CHARS on a
// sentence boundary — the text copy of the reply carries the rest.
import { log } from "../util/log";
import { loaderStatus, preload, synthesizePcm, type SynthOptions } from "./index";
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
 */
export async function synthesizeToOggOpus(text: string, opts: SynthOptions = {}): Promise<OggOpusResult> {
  const clean = capForVoiceNote(text);
  if (!clean) throw new Error("nothing to say");
  if (!ffmpegResolver()) throw new Error("ffmpeg not found — brew install ffmpeg");
  if (!(await preload())) {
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
