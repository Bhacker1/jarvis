// Kokoro dtype selection (q8 default, fp16 opt-in): cache detection per weight file, the
// loader's reuse / sharing / swap / failure rules and kokoroNow()'s "serve now, switch in
// the background" policy. The real kokoro-js load is replaced by a controllable fake.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KokoroTTS } from "kokoro-js";
import {
  DEFAULT_KOKORO_DTYPE,
  KOKORO_DTYPE_FILES,
  KOKORO_MODEL_ID,
  KOKORO_RETRY_COOLDOWN_MS,
  MODEL_DIR,
  _setKokoroClockForTests,
  _setKokoroForTests,
  _setKokoroLoaderForTests,
  isKokoroCached,
  kokoroNow,
  loadKokoro,
  loaderStatus,
  normalizeKokoroDtype,
  type KokoroDtype,
} from "../kokoro";

const fake = (id: string) => ({ id }) as unknown as KokoroTTS;
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Every load call is recorded and settles when the test says so. */
function controlledLoader() {
  const calls: { dtype: KokoroDtype; resolve: (t: KokoroTTS) => void; reject: (e: unknown) => void }[] = [];
  const restore = _setKokoroLoaderForTests(
    (dtype) =>
      new Promise<KokoroTTS>((resolve, reject) => {
        calls.push({ dtype, resolve, reject });
      }),
  );
  return { calls, restore };
}

/** Writes a weight file into `dir`'s Kokoro cache layout. */
function cacheWeights(dir: string, dtype: KokoroDtype): void {
  const onnx = path.join(dir, ...KOKORO_MODEL_ID.split("/"), "onnx");
  fs.mkdirSync(onnx, { recursive: true });
  fs.writeFileSync(path.join(onnx, KOKORO_DTYPE_FILES[dtype]), "weights");
}

describe("normalizeKokoroDtype", () => {
  test('"fp16" in any case/padding → fp16; everything else → q8', () => {
    expect(DEFAULT_KOKORO_DTYPE).toBe("q8");
    for (const v of ["fp16", " FP16 ", "Fp16"]) expect(normalizeKokoroDtype(v)).toBe("fp16");
    for (const v of ["q8", "Q8", "q4f16", "fp32", "", undefined, null, 16, true, {}]) expect(normalizeKokoroDtype(v)).toBe("q8");
  });
});

describe("isKokoroCached", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-kokoro-cache-"));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("per dtype: true only once that dtype's weight file is on disk", () => {
    expect(isKokoroCached(dir)).toBe(false);
    expect(isKokoroCached(dir, "fp16")).toBe(false);
    cacheWeights(dir, "q8");
    expect(isKokoroCached(dir)).toBe(true);
    expect(isKokoroCached(dir, "q8")).toBe(true);
    expect(isKokoroCached(dir, "fp16")).toBe(false);
    const fp16 = path.join(dir, ...KOKORO_MODEL_ID.split("/"), "onnx", "model_fp16.onnx");
    fs.writeFileSync(fp16, ""); // an empty (interrupted) file does not count
    expect(isKokoroCached(dir, "fp16")).toBe(false);
    cacheWeights(dir, "fp16");
    expect(isKokoroCached(dir, "fp16")).toBe(true);
    expect(isKokoroCached(path.join(dir, "nope"), "fp16")).toBe(false); // never throws
  });
});

describe("loadKokoro / kokoroNow", () => {
  let loader: ReturnType<typeof controlledLoader>;
  let clock = 1_000_000;
  const kokoroDir = path.join(MODEL_DIR, ...KOKORO_MODEL_ID.split("/"));
  beforeEach(() => {
    // MODEL_DIR is the per-process test data dir; never touch a real cache.
    if (MODEL_DIR.startsWith(path.join(os.homedir(), ".jarvis2") + path.sep)) throw new Error(`refusing to use ${MODEL_DIR}`);
    _setKokoroForTests(null);
    loader = controlledLoader();
    clock = 1_000_000;
    _setKokoroClockForTests(() => clock);
  });
  afterEach(() => {
    loader.restore();
    _setKokoroForTests(null);
    _setKokoroClockForTests(null);
    fs.rmSync(kokoroDir, { recursive: true, force: true });
  });

  test("same dtype: concurrent callers share one load; a loaded instance is reused", async () => {
    const p1 = loadKokoro("q8");
    const p2 = loadKokoro("q8");
    expect(p2).toBe(p1);
    expect(loader.calls.map((c) => c.dtype)).toEqual(["q8"]);
    expect(loaderStatus()).toMatchObject({ ready: false, loading: true, dtype: null });
    const a = fake("a");
    loader.calls[0]!.resolve(a);
    expect(await p1).toBe(a);
    expect(loaderStatus()).toMatchObject({ ready: true, loading: false, error: null, dtype: "q8" });
    expect(await loadKokoro()).toBe(a);
    expect(loader.calls).toHaveLength(1);
  });

  test("another dtype loads while the old one keeps serving, then swaps in", async () => {
    const a = fake("a");
    _setKokoroForTests(a, "q8");
    const p = loadKokoro("fp16");
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16"]);
    expect(await kokoroNow("fp16")).toBe(a); // still the q8 one
    expect(await kokoroNow("q8")).toBe(a);
    expect(loader.calls).toHaveLength(1); // no duplicate fp16 load
    const b = fake("b");
    loader.calls[0]!.resolve(b);
    expect(await p).toBe(b);
    expect(await kokoroNow("fp16")).toBe(b);
    expect(loaderStatus()).toMatchObject({ ready: true, loading: false, dtype: "fp16" });
  });

  test("a failed switch keeps the old instance and records why", async () => {
    const a = fake("a");
    _setKokoroForTests(a, "q8");
    const p = loadKokoro("fp16");
    loader.calls[0]!.reject(new Error("offline"));
    await expect(p).rejects.toThrow("offline");
    expect(await kokoroNow("q8")).toBe(a);
    expect(loaderStatus()).toMatchObject({ ready: true, loading: false, error: "offline", dtype: "q8" });
  });

  test("one load at a time: a second dtype waits for the running load", async () => {
    const p8 = loadKokoro("q8");
    const p16 = loadKokoro("fp16");
    expect(loadKokoro("fp16")).toBe(p16);
    expect(loader.calls.map((c) => c.dtype)).toEqual(["q8"]);
    loader.calls[0]!.resolve(fake("a"));
    await p8;
    await tick();
    expect(loader.calls.map((c) => c.dtype)).toEqual(["q8", "fp16"]);
    const b = fake("b");
    loader.calls[1]!.resolve(b);
    expect(await p16).toBe(b);
  });

  test("(a) something loaded: served at once; the requested dtype loads in the background, once", async () => {
    const a = fake("a");
    _setKokoroForTests(a, "q8");
    expect(await kokoroNow("fp16")).toBe(a);
    expect(await kokoroNow("fp16")).toBe(a);
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16"]);
    const b = fake("b");
    loader.calls[0]!.resolve(b);
    await tick();
    expect(await kokoroNow("fp16")).toBe(b);
    // and back: q8 requested while fp16 is loaded
    expect(await kokoroNow("q8")).toBe(b);
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16", "q8"]);
    loader.calls[1]!.resolve(a);
    await tick();
    expect(await kokoroNow("q8")).toBe(a);
  });

  test("(b) nothing loaded, fp16 not cached but q8 is: q8 now, fp16 in the background", async () => {
    cacheWeights(MODEL_DIR, "q8");
    const p = kokoroNow("fp16");
    expect(loader.calls.map((c) => c.dtype)).toEqual(["q8"]);
    const a = fake("a");
    loader.calls[0]!.resolve(a);
    expect(await p).toBe(a);
    await tick();
    expect(loader.calls.map((c) => c.dtype)).toEqual(["q8", "fp16"]);
    const b = fake("b");
    loader.calls[1]!.resolve(b);
    await tick();
    expect(await kokoroNow("fp16")).toBe(b);
  });

  test("(c) otherwise the requested dtype loads directly", async () => {
    // nothing cached: fp16 downloads itself (explicit opt-in), not q8 first
    const p = kokoroNow("fp16");
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16"]);
    loader.calls[0]!.resolve(fake("b"));
    await p;
    _setKokoroForTests(null);
    // both cached: fp16 directly
    cacheWeights(MODEL_DIR, "q8");
    cacheWeights(MODEL_DIR, "fp16");
    void kokoroNow("fp16");
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16", "fp16"]);
    loader.calls[1]!.resolve(fake("b2"));
    _setKokoroForTests(null);
    // default
    void kokoroNow();
    expect(loader.calls.at(-1)!.dtype).toBe("q8");
    loader.calls.at(-1)!.resolve(fake("a"));
  });

  test("a failed background load is not retried for the cooldown", async () => {
    const a = fake("a");
    _setKokoroForTests(a, "q8");
    expect(await kokoroNow("fp16")).toBe(a);
    loader.calls[0]!.reject(new Error("download failed"));
    await tick();
    for (let i = 0; i < 5; i++) expect(await kokoroNow("fp16")).toBe(a);
    clock += KOKORO_RETRY_COOLDOWN_MS - 1;
    expect(await kokoroNow("fp16")).toBe(a);
    expect(loader.calls).toHaveLength(1);
    clock += 1;
    expect(await kokoroNow("fp16")).toBe(a);
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16", "fp16"]);
    loader.calls[1]!.resolve(fake("b"));
    await tick();
  });

  test("nothing loaded and fp16 failed recently: q8 serves instead of retrying fp16", async () => {
    const p = kokoroNow("fp16");
    loader.calls[0]!.reject(new Error("download failed"));
    await expect(p).rejects.toThrow("download failed");
    const p2 = kokoroNow("fp16");
    expect(loader.calls.map((c) => c.dtype)).toEqual(["fp16", "q8"]);
    const a = fake("a");
    loader.calls[1]!.resolve(a);
    expect(await p2).toBe(a);
    await tick();
    expect(loader.calls).toHaveLength(2); // fp16 still cooling down
  });
});
