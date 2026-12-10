// Lazy singleton loader for Kokoro-82M (onnx-community/Kokoro-82M-v1.0-ONNX, q8, CPU)
// via kokoro-js. Imported dynamically so the daemon (and its tests) never pull
// onnxruntime into memory until speech is actually wanted. Model weights are cached
// under <DATA_DIR>/models (transformers' env.cacheDir) — never inside node_modules.
import fs from "node:fs";
import path from "node:path";
import type { KokoroTTS } from "kokoro-js";
import { DATA_DIR } from "../config";
import { log, warn } from "../util/log";

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
export const KOKORO_SAMPLE_RATE = 24_000;
export const MODEL_DIR = path.join(DATA_DIR, "models");

export interface LoaderStatus {
  ready: boolean;
  loading: boolean;
  error: string | null;
  /** ms taken by the last successful load. */
  loadMs: number | null;
}

let instance: KokoroTTS | null = null;
let loading: Promise<KokoroTTS> | null = null;
let lastError: string | null = null;
let loadMs: number | null = null;
let warnedFallback = false;

export function loaderStatus(): LoaderStatus {
  return { ready: instance !== null, loading: loading !== null, error: lastError, loadMs };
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

export function isKokoroCached(dir: string = MODEL_DIR): boolean {
  return isModelCached(KOKORO_MODEL_ID, dir);
}

/** Resolves the shared KokoroTTS; concurrent callers share one load. Rejects (and remembers) on failure. */
export function loadKokoro(): Promise<KokoroTTS> {
  if (instance) return Promise.resolve(instance);
  if (loading) return loading;
  const t0 = Date.now();
  loading = (async () => {
    fs.mkdirSync(MODEL_DIR, { recursive: true });
    const tf = await import("@huggingface/transformers");
    tf.env.cacheDir = MODEL_DIR;
    tf.env.allowLocalModels = true;
    const { KokoroTTS: K } = await import("kokoro-js");
    const tts = await K.from_pretrained(KOKORO_MODEL_ID, { dtype: "q8", device: "cpu" });
    return tts;
  })();
  return loading.then(
    (tts) => {
      instance = tts;
      lastError = null;
      loadMs = Date.now() - t0;
      loading = null;
      log(`voice: Kokoro-82M ready in ${loadMs}ms (cache ${MODEL_DIR})`);
      return tts;
    },
    (e) => {
      loading = null;
      lastError = (e as Error)?.message ?? String(e);
      if (!warnedFallback) {
        warnedFallback = true;
        warn(`voice: Kokoro failed to load (${lastError}); falling back to macOS \`say\``);
      }
      throw e;
    },
  );
}

/** Drops the loaded model (used at shutdown; a later call reloads). */
export function unloadKokoro(): void {
  instance = null;
  loading = null;
}

/** Test hook: inject a fake synthesiser. */
export function _setKokoroForTests(tts: KokoroTTS | null): void {
  instance = tts;
  loading = null;
  lastError = null;
}
