// Minimal PCM16 mono WAV encoder/decoder. transformers.js's RawAudio.toWav() writes
// 32-bit float WAV, which afplay and browsers accept but doubles the payload; we
// want compact, universally supported 16-bit PCM for /api/voice/tts.

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** Bytes of PCM data (data chunk size). */
  dataBytes: number;
  /** Total declared RIFF size + 8. */
  fileBytes: number;
  seconds: number;
}

/** Encode Float32 samples in [-1, 1] as a 16-bit PCM mono WAV file. */
export function encodeWavPcm16(samples: Float32Array, sampleRate: number): Uint8Array {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + n * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true); // PCM fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, "data");
  v.setUint32(40, n * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++, o += 2) {
    let x = samples[i]!;
    if (x !== x) x = 0; // NaN guard
    x = x < -1 ? -1 : x > 1 ? 1 : x;
    v.setInt16(o, x < 0 ? Math.round(x * 0x8000) : Math.round(x * 0x7fff), true);
  }
  return new Uint8Array(buf);
}

/** Concatenate several Float32 buffers (used to join per-sentence chunks). */
export function concatFloat32(chunks: Float32Array[]): Float32Array {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Parse a WAV header (RIFF/WAVE, fmt + data chunks). Throws on malformed input. */
export function parseWavHeader(bytes: Uint8Array): WavInfo {
  if (bytes.length < 44) throw new Error("wav: too short");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("wav: not a RIFF/WAVE file");
  const fileBytes = v.getUint32(4, true) + 8;
  let o = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataBytes = -1;
  while (o + 8 <= bytes.length) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === "fmt ") {
      channels = v.getUint16(o + 10, true);
      sampleRate = v.getUint32(o + 12, true);
      bitsPerSample = v.getUint16(o + 22, true);
    } else if (id === "data") {
      dataBytes = size;
      break;
    }
    o += 8 + size + (size & 1);
  }
  if (dataBytes < 0) throw new Error("wav: no data chunk");
  if (!sampleRate || !channels || !bitsPerSample) throw new Error("wav: no fmt chunk");
  const seconds = dataBytes / (sampleRate * channels * (bitsPerSample / 8));
  return { sampleRate, channels, bitsPerSample, dataBytes, fileBytes, seconds };
}
