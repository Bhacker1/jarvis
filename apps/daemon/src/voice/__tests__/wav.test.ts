import { describe, expect, test } from "bun:test";
import { concatFloat32, encodeWavPcm16, parseWavHeader } from "../wav";

describe("encodeWavPcm16", () => {
  test("writes a correct 16-bit mono 24 kHz RIFF header", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2, Number.NaN]);
    const wav = encodeWavPcm16(samples, 24_000);
    expect(wav.byteLength).toBe(44 + samples.length * 2);
    const ascii = (o: number) => String.fromCharCode(...wav.slice(o, o + 4));
    expect(ascii(0)).toBe("RIFF");
    expect(ascii(8)).toBe("WAVE");
    expect(ascii(12)).toBe("fmt ");
    expect(ascii(36)).toBe("data");
    const v = new DataView(wav.buffer);
    expect(v.getUint32(4, true)).toBe(36 + samples.length * 2); // RIFF size = file - 8
    expect(v.getUint32(16, true)).toBe(16); // fmt chunk size
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(24_000);
    expect(v.getUint32(28, true)).toBe(48_000); // byte rate
    expect(v.getUint16(32, true)).toBe(2); // block align
    expect(v.getUint16(34, true)).toBe(16); // bits
    expect(v.getUint32(40, true)).toBe(samples.length * 2);
  });

  test("scales, clips and NaN-guards samples", () => {
    const wav = encodeWavPcm16(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2, Number.NaN]), 24_000);
    const v = new DataView(wav.buffer, 44);
    const pcm = Array.from({ length: 8 }, (_, i) => v.getInt16(i * 2, true));
    expect(pcm).toEqual([0, 16384, -16384, 32767, -32768, 32767, -32768, 0]);
  });

  test("parseWavHeader round-trips duration", () => {
    const n = 24_000 * 1.5;
    const info = parseWavHeader(encodeWavPcm16(new Float32Array(n), 24_000));
    expect(info).toEqual({ sampleRate: 24_000, channels: 1, bitsPerSample: 16, dataBytes: n * 2, fileBytes: 44 + n * 2, seconds: 1.5 });
  });

  test("parseWavHeader rejects garbage", () => {
    expect(() => parseWavHeader(new Uint8Array(10))).toThrow(/too short/);
    expect(() => parseWavHeader(new Uint8Array(64))).toThrow(/RIFF/);
  });

  test("concatFloat32 joins chunks in order", () => {
    const out = concatFloat32([new Float32Array([1, 2]), new Float32Array([]), new Float32Array([3])]);
    expect(Array.from(out)).toEqual([1, 2, 3]);
  });
});
