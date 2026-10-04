// In-code wake chime (no Kokoro, no asset) + platform override behaviour.
import { afterEach, describe, expect, test } from "bun:test";
import { CHIME_SAMPLE_RATE, chimeSamples, chimeWav } from "../chime";
import { canPlayLocally, canSay, isMac, platform, which } from "../platform";
import { parseWavHeader } from "../wav";

describe("chime", () => {
  test("120 ms two-note sine, faded, within gain", () => {
    const s = chimeSamples();
    expect(s.length).toBe(Math.round(CHIME_SAMPLE_RATE * 0.12));
    let peak = 0;
    for (const v of s) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThanOrEqual(0.35 + 1e-6);
    expect(peak).toBeGreaterThan(0.3);
    // Fades: first and last samples are ~0 (no click).
    expect(Math.abs(s[0]!)).toBeLessThan(1e-6);
    expect(Math.abs(s[s.length - 1]!)).toBeLessThan(0.05);
    // Second half is a higher note: more zero crossings.
    const half = Math.floor(s.length / 2);
    const zc = (a: Float32Array) => {
      let n = 0;
      for (let i = 1; i < a.length; i++) if ((a[i - 1]! < 0) !== (a[i]! < 0)) n++;
      return n;
    };
    expect(zc(s.slice(half))).toBeGreaterThan(zc(s.slice(0, half)) * 1.3);
  });

  test("single-note option, length clamp, and WAV header", () => {
    const one = chimeSamples({ single: true, ms: 90, freq: 660 });
    expect(one.length).toBe(Math.round(CHIME_SAMPLE_RATE * 0.09));
    expect(chimeSamples({ ms: 1 }).length).toBe(Math.round(CHIME_SAMPLE_RATE * 0.02));
    const wav = chimeWav();
    const h = parseWavHeader(wav);
    expect(h.sampleRate).toBe(CHIME_SAMPLE_RATE);
    expect(h.bitsPerSample).toBe(16);
    expect(h.seconds).toBeCloseTo(0.12, 3);
  });
});

describe("platform override", () => {
  const prev = process.env.JARVIS_PLATFORM_OVERRIDE;
  afterEach(() => {
    if (prev === undefined) delete process.env.JARVIS_PLATFORM_OVERRIDE;
    else process.env.JARVIS_PLATFORM_OVERRIDE = prev;
  });

  test("JARVIS_PLATFORM_OVERRIDE=linux hides afplay / say / swiftc", () => {
    process.env.JARVIS_PLATFORM_OVERRIDE = "linux";
    expect(platform()).toBe("linux");
    expect(isMac()).toBe(false);
    expect(canPlayLocally()).toBe(false);
    expect(canSay()).toBe(false);
    expect(which("swiftc")).toBeNull();
    expect(which("ls")).not.toBeNull(); // generic tools still resolve
  });

  test("garbage override is ignored", () => {
    process.env.JARVIS_PLATFORM_OVERRIDE = "amiga";
    expect(platform()).toBe(process.platform);
  });
});
