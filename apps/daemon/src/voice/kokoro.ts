// Lazy singleton loader for Kokoro-82M (onnx-community/Kokoro-82M-v1.0-ONNX, CPU; q8 by
// default, fp16 opt-in via `voice.kokoroDtype`) via kokoro-js. Imported dynamically so the
// daemon (and its tests) never pull onnxruntime into memory until speech is actually wanted.
// Model weights are cached under <DATA_DIR>/models (transformers' env.cacheDir) — never
// inside node_modules.
import fs from "node:fs";
import path from "node:path";
import type { KokoroTTS } from "kokoro-js";
import { DATA_DIR } from "../config";
import { log, warn } from "../util/log";

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_SAMPLE_RATE = 24_000;
export const MODEL_DIR = path.join(DATA_DIR, "models");

/** Kokoro weight variants. fp16 synthesizes ~2× faster on an M2 CPU (RTF 0.25 vs 0.49; one-time 163 MB download). */
export type KokoroDtype = "q8" | "fp16";
export const DEFAULT_KOKORO_DTYPE: KokoroDtype = "q8";
/** Weight file per dtype under `<cache>/<model id>/onnx/`. */
export const KOKORO_DTYPE_FILES: Record<KokoroDtype, string> = { q8: "model_quantized.onnx", fp16: "model_fp16.onnx" };
/** A failed background load of a dtype is not retried before this long. */
export const KOKORO_RETRY_COOLDOWN_MS = 10 * 60_000;

/** "fp16" (any case, trimmed) → "fp16"; anything else → "q8". */
export function normalizeKokoroDtype(v: unknown): KokoroDtype {
  return typeof v === "string" && v.trim().toLowerCase() === "fp16" ? "fp16" : "q8";
}

export interface LoaderStatus {
  ready: boolean;
  loading: boolean;
  error: string | null;
  /** ms taken by the last successful load. */
  loadMs: number | null;
  /** Kokoro only: dtype of the loaded weights (null while nothing is loaded). */
  dtype?: KokoroDtype | null;
}

let instance: KokoroTTS | null = null;
let instanceDtype: KokoroDtype | null = null;
let loading: Promise<KokoroTTS> | null = null;
let loadingDtype: KokoroDtype | null = null;
/** Loads of another dtype waiting for the running one to settle (one load at a time). */
const queued = new Map<KokoroDtype, Promise<KokoroTTS>>();
const failedAt = new Map<KokoroDtype, number>();
/** Bumped by unload/test resets so a load that settles afterwards is discarded. */
let generation = 0;
let lastError: string | null = null;
let loadMs: number | null = null;
let warnedFallback = false;
let now: () => number = Date.now;

const realLoader = async (dtype: KokoroDtype): Promise<KokoroTTS> => {
  fs.mkdirSync(MODEL_DIR, { recursive: true });
  const tf = await import("@huggingface/transformers");
  tf.env.cacheDir = MODEL_DIR;
  tf.env.allowLocalModels = true;
  const { KokoroTTS: K } = await import("kokoro-js");
  return K.from_pretrained(KOKORO_MODEL_ID, { dtype, device: "cpu" });
};
let loader: (dtype: KokoroDtype) => Promise<KokoroTTS> = realLoader;

export function loaderStatus(): LoaderStatus {
  return { ready: instance !== null, loading: loading !== null, error: lastError, loadMs, dtype: instanceDtype };
}

export const isKokoroReady = () => instance !== null;

/**
 * True when transformers' cache already holds `modelId` (`<dir>/<org>/<name>/` exists and is
 * non-empty). Boot preloads only cached models, so a restart never starts a surprise download.
 * Sync; never throws.
 */
export function isModelCached(modelId: string, dir: string = MODEL_DIR): boolean {
  const parts = modelId.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  try {
    return fs.readdirSync(path.join(dir, ...parts)).length > 0;
  } catch {
    return false;
  }
}

/** True when the weight file for `dtype` is on disk (`<dir>/<model id>/onnx/<file>`). Sync; never throws. */
export function isKokoroCached(dir: string = MODEL_DIR, dtype: KokoroDtype = DEFAULT_KOKORO_DTYPE): boolean {
  try {
    const st = fs.statSync(path.join(dir, ...KOKORO_MODEL_ID.split("/"), "onnx", KOKORO_DTYPE_FILES[dtype]));
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function coolingDown(dtype: KokoroDtype): boolean {
  const t = failedAt.get(dtype);
  return t !== undefined && now() - t < KOKORO_RETRY_COOLDOWN_MS;
}

function startLoad(dtype: KokoroDtype): Promise<KokoroTTS> {
  const gen = generation;
  const t0 = Date.now();
  loadingDtype = dtype;
  loading = loader(dtype).then(
    (tts) => {
      if (gen !== generation) return tts; // unloaded meanwhile: never installed
      const replaced = instanceDtype;
      // Swap: the previous instance served until now; dropping it lets it be collected
      // (a synthesis already running on it keeps its own reference until it finishes).
      instance = tts;
      instanceDtype = dtype;
      lastError = null;
      loadMs = Date.now() - t0;
      loading = null;
      loadingDtype = null;
      failedAt.delete(dtype);
      log(`voice: Kokoro-82M ${dtype} ready in ${loadMs}ms${replaced && replaced !== dtype ? ` (replaces ${replaced})` : ""} (cache ${MODEL_DIR})`);
      return tts;
    },
    (e) => {
      if (gen === generation) {
        loading = null;
        loadingDtype = null;
        lastError = (e as Error)?.message ?? String(e);
        failedAt.set(dtype, now());
        if (instance) warn(`voice: Kokoro ${dtype} failed to load (${lastError}); keeping ${instanceDtype}`);
        else if (!warnedFallback) {
          warnedFallback = true;
          warn(`voice: Kokoro failed to load (${lastError}); falling back to macOS \`say\``);
        }
      }
      throw e;
    },
  );
  return loading;
}

/**
 * Resolves the shared KokoroTTS for `dtype`; concurrent callers share one load. A different
 * dtype than the loaded one loads alongside and replaces it on success (the old one keeps
 * serving until then, and stays on failure). Rejects (and remembers) on failure.
 */
export function loadKokoro(dtype: KokoroDtype = DEFAULT_KOKORO_DTYPE): Promise<KokoroTTS> {
  if (instance && instanceDtype === dtype) return Promise.resolve(instance);
  if (loading && loadingDtype === dtype) return loading;
  if (!loading) return startLoad(dtype);
  // Another dtype is loading: one ONNX session load at a time.
  const waiting = queued.get(dtype);
  if (waiting) return waiting;
  const gen = generation;
  const p = loading
    .catch(() => {})
    .then(() => {
      if (gen !== generation) throw new Error("voice: Kokoro unloaded");
      queued.delete(dtype);
      return loadKokoro(dtype);
    });
  queued.set(dtype, p);
  return p;
}

function loadInBackground(dtype: KokoroDtype): void {
  if (coolingDown(dtype) || (loading && loadingDtype === dtype) || queued.has(dtype)) return;
  void loadKokoro(dtype).catch(() => {});
}

/**
 * An instance to synthesize with right now. Whatever dtype is loaded serves at once (the
 * requested one, if different, loads in the background and swaps in). With nothing loaded,
 * q8 loads first when the requested dtype is not cached yet (or failed recently) but q8 is,
 * so the first reply never waits on a 163 MB download. A failed background load is not
 * retried for KOKORO_RETRY_COOLDOWN_MS.
 */
export function kokoroNow(dtype: KokoroDtype = DEFAULT_KOKORO_DTYPE): Promise<KokoroTTS> {
  if (instance) {
    if (instanceDtype !== dtype) loadInBackground(dtype);
    return Promise.resolve(instance);
  }
  if (dtype !== DEFAULT_KOKORO_DTYPE && (coolingDown(dtype) || (!isKokoroCached(MODEL_DIR, dtype) && isKokoroCached(MODEL_DIR, DEFAULT_KOKORO_DTYPE)))) {
    const q8 = loadKokoro(DEFAULT_KOKORO_DTYPE);
    loadInBackground(dtype);
    return q8;
  }
  return loadKokoro(dtype);
}

function resetState(): void {
  generation++;
  loading = null;
  loadingDtype = null;
  queued.clear();
  failedAt.clear();
}

/** Drops the loaded model (used at shutdown; a later call reloads). */
export function unloadKokoro(): void {
  instance = null;
  instanceDtype = null;
  resetState();
}

/** Test hook: inject a fake synthesiser (as if `dtype` were loaded). */
export function _setKokoroForTests(tts: KokoroTTS | null, dtype: KokoroDtype = DEFAULT_KOKORO_DTYPE): void {
  instance = tts;
  instanceDtype = tts ? dtype : null;
  resetState();
  lastError = null;
}

/** Test hook: replace the real kokoro-js load (so loads/swaps run without a model). Returns a restore function. */
export function _setKokoroLoaderForTests(factory: (dtype: KokoroDtype) => Promise<KokoroTTS>): () => void {
  const prev = loader;
  loader = factory;
  return () => {
    loader = prev;
  };
}

/** Test hook: replace the clock behind the retry cooldown (null restores Date.now). */
export function _setKokoroClockForTests(clock: (() => number) | null): void {
  now = clock ?? Date.now;
}
