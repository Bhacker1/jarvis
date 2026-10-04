// Kokoro-free wake chime: a short sine burst generated in code (no asset, no
// model). Two quick notes with a 6 ms fade in/out so afplay never clicks.
import { encodeWavPcm16 } from "./wav";

export const CHIME_SAMPLE_RATE = 24_000;

export interface ChimeOptions {
  /** Total length in ms (default 120). */
  ms?: number;
  /** Fundamental in Hz (default 880 = A5). A second note a fifth up follows. */
  freq?: number;
  /** Peak amplitude 0..1 (default 0.35). */
  gain?: number;
  sampleRate?: number;
  /** One note instead of two (used for the "stop" / cancel cue). */
  single?: boolean;
}

/** Float32 samples of the chime (mono). */
export function chimeSamples(opts: ChimeOptions = {}): Float32Array {
  const sampleRate = opts.sampleRate ?? CHIME_SAMPLE_RATE;
  const ms = Math.max(20, Math.min(2000, opts.ms ?? 120));
  const total = Math.round((sampleRate * ms) / 1000);
  const gain = Math.max(0, Math.min(1, opts.gain ?? 0.35));
  const f1 = opts.freq ?? 880;
  const f2 = opts.single ? f1 : f1 * 1.5;
  const half = opts.single ? total : Math.floor(total / 2);
  const fade = Math.min(Math.round(sampleRate * 0.006), Math.floor(half / 2));
  const out = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const inSecond = i >= half;
    const local = inSecond ? i - half : i;
    const len = inSecond ? total - half : half;
    const f = inSecond ? f2 : f1;
    let env = 1;
    if (local < fade) env = local / fade;
    else if (local > len - fade) env = Math.max(0, (len - local) / fade);
    out[i] = Math.sin((2 * Math.PI * f * local) / sampleRate) * gain * env;
  }
  return out;
}

/** PCM16 mono WAV bytes of the chime. */
export function chimeWav(opts: ChimeOptions = {}): Uint8Array {
  return encodeWavPcm16(chimeSamples(opts), opts.sampleRate ?? CHIME_SAMPLE_RATE);
}
