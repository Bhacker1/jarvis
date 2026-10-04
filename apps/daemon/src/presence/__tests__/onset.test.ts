// Pure energy detectors: OnsetDetector (speech onset, ~150 ms sustained) and
// BargeInGate (louder-than-JARVIS onset while the Mac speaks).
import { describe, expect, test } from "bun:test";
import { OnsetDetector, rmsOf } from "@jarvis/shared";
import { BargeInGate } from "../barge";

/** Feed `n` samples of level `rms` every `stepMs` starting at `t0`; return the times it fired. */
function feed(det: { push(rms: number, at: number): boolean }, rms: number | ((i: number) => number), n: number, t0: number, stepMs = 50): number[] {
  const fired: number[] = [];
  for (let i = 0; i < n; i++) {
    const at = t0 + i * stepMs;
    if (det.push(typeof rms === "function" ? rms(i) : rms, at)) fired.push(at);
  }
  return fired;
}

describe("OnsetDetector", () => {
  test("silence never fires; the floor adapts downward", () => {
    const d = new OnsetDetector({ sustainMs: 150 });
    expect(feed(d, 0.003, 40, 0)).toEqual([]);
    expect(d.noiseFloor).toBeLessThan(0.01);
    expect(d.threshold).toBe(0.02); // absolute floor dominates in a quiet room
  });

  test("speech fires exactly once after ~150 ms sustained; continuous speech is ONE onset", () => {
    const d = new OnsetDetector({ sustainMs: 150, refractoryMs: 800 });
    feed(d, 0.004, 20, 0); // settle
    const fired = feed(d, 0.2, 60, 1000, 50); // 3 s of continuous speech
    expect(fired).toEqual([1150]); // 0, 50, 100, 150 → fires at +150 ms, then stays quiet
    // A pause, then a new burst → a new onset.
    feed(d, 0.004, 4, 4000, 50);
    expect(feed(d, 0.2, 10, 4200, 50)).toEqual([4350]);
  });

  test("refractory: a pause shorter than refractoryMs does not produce a second onset", () => {
    const d = new OnsetDetector({ sustainMs: 150, refractoryMs: 800 });
    feed(d, 0.004, 20, 0);
    expect(feed(d, 0.3, 10, 1000, 50)).toEqual([1150]);
    d.push(0.004, 1500); // 350 ms after the onset: re-armed but inside the refractory window
    expect(feed(d, 0.3, 4, 1550, 50)).toEqual([]); // would fire at 1700 < 1150 + 800
    expect(feed(d, 0.3, 10, 1750, 50)).toEqual([1950]); // still loud: fires once the window has passed
  });

  test("a short click does not count", () => {
    const d = new OnsetDetector({ sustainMs: 150 });
    feed(d, 0.004, 20, 0);
    expect(d.push(0.5, 1000)).toBe(false);
    expect(d.push(0.5, 1050)).toBe(false);
    expect(d.push(0.004, 1100)).toBe(false); // back to silence before 150 ms
    expect(d.push(0.5, 1150)).toBe(false);
    expect(d.isLoud).toBe(true);
    expect(d.push(0.004, 1200)).toBe(false);
  });

  test("a few seconds of speech barely raise the floor; a steady background noise is eventually learned", () => {
    const d = new OnsetDetector({ sustainMs: 150, ratio: 3, adapt: 0.05 });
    feed(d, 0.004, 40, 0);
    const floorBefore = d.noiseFloor;
    feed(d, 0.3, 40, 5000, 100); // 4 s of speech
    expect(d.noiseFloor - floorBefore).toBeLessThan(0.02);
    expect(d.threshold).toBeLessThan(0.1); // speech at 0.3 is still clearly loud
    // A fan at 0.05 RMS: one onset when it starts, then it becomes the floor.
    const d2 = new OnsetDetector({ sustainMs: 150, ratio: 3, adapt: 0.05 });
    const fired = feed(d2, 0.05, 2400, 0, 100); // 4 minutes at 10 Hz
    expect(fired).toEqual([200]); // 100 ms steps: 0, 100, 200 → ≥ 150 ms sustained
    expect(d2.noiseFloor).toBeGreaterThan(0.045);
    expect(d2.threshold).toBeGreaterThan(0.1); // speech must now exceed 3× the fan
    expect(feed(d2, 0.3, 10, 300_000, 100)).toEqual([300_200]);
  });

  test("reset() re-arms and clears the sustain window but keeps the floor", () => {
    const d = new OnsetDetector();
    feed(d, 0.03, 40, 0);
    const f = d.noiseFloor;
    d.push(0.5, 5000);
    d.reset();
    expect(d.isLoud).toBe(false);
    expect(d.noiseFloor).toBeCloseTo(f, 2); // one loud sample creeps it only marginally
  });

  test("non-finite / out-of-range input is clamped", () => {
    const d = new OnsetDetector();
    expect(d.push(Number.NaN, 0)).toBe(false);
    expect(d.level).toBe(0);
    d.push(7, 10);
    expect(d.level).toBe(1);
  });

  test("rmsOf handles float and byte time-domain data", () => {
    expect(rmsOf([0, 0, 0])).toBe(0);
    expect(rmsOf([1, -1, 1, -1])).toBe(1);
    expect(rmsOf([128, 128, 128], true)).toBe(0);
    expect(rmsOf(new Uint8Array([0, 255, 0, 255]), true)).toBeCloseTo(0.998, 2);
    expect(rmsOf([])).toBe(0);
  });
});

describe("BargeInGate", () => {
  test("JARVIS's own voice at the mic does not trigger; the owner talking over it does", () => {
    const g = new BargeInGate(0, { graceMs: 400, sustainMs: 150 });
    // JARVIS's voice bleeds in at ~0.08 RMS.
    expect(feed(g, 0.08, 8, 0, 50)).toEqual([]); // grace: learns self level
    expect(g.selfLevel).toBeGreaterThan(0.05);
    expect(feed(g, (i) => 0.07 + 0.02 * Math.sin(i), 40, 400, 50)).toEqual([]); // continued self voice
    expect(g.hasFired).toBe(false);
    const thr = g.threshold;
    expect(thr).toBeGreaterThan(0.15);
    const fired = feed(g, 0.5, 10, 3000, 50); // owner shouts over it
    expect(fired).toEqual([3150]);
    expect(g.hasFired).toBe(true);
    expect(g.push(0.9, 4000)).toBe(false); // fires once
  });

  test("absolute floor keeps a quiet room from triggering on tiny relative changes", () => {
    const g = new BargeInGate(0, { absoluteFloor: 0.03 });
    feed(g, 0.001, 8, 0, 50);
    expect(g.threshold).toBe(0.03);
    expect(feed(g, 0.02, 20, 400, 50)).toEqual([]);
  });

  test("a brief burst below sustainMs does not fire", () => {
    const g = new BargeInGate(0, { graceMs: 100, sustainMs: 150 });
    feed(g, 0.05, 3, 0, 50);
    expect(g.push(0.6, 200)).toBe(false);
    expect(g.push(0.6, 250)).toBe(false);
    expect(g.push(0.05, 300)).toBe(false);
    expect(g.hasFired).toBe(false);
  });
});
