// Local, free sentence embeddings: Xenova/all-MiniLM-L6-v2 (quantized, ~23 MB,
// 384 dims) through @huggingface/transformers, lazy-loaded on first use and
// cached under <DATA_DIR>/models like voice/kokoro.ts. Tests inject a fake
// embedder so no model is ever downloaded under `bun test`.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../config";
import { hostLog } from "../core/host";
import type { EmbedderStatus } from "./types";

export const EMBED_MODEL_ID = "Xenova/all-MiniLM-L6-v2";
export const EMBED_DIMS = 384;
export const MODEL_DIR = path.join(DATA_DIR, "models");
/** Texts per forward pass. */
export const EMBED_BATCH = 16;
/** MiniLM's context is 256 word pieces; longer input is truncated by the tokenizer anyway. */
const EMBED_INPUT_CAP = 2000;

export type EmbedFn = (texts: string[]) => Promise<Float32Array[]>;

let pipe: ((texts: string[], opts: Record<string, unknown>) => Promise<{ dims: number[]; data: Float32Array }>) | null = null;
let loading: Promise<void> | null = null;
let lastError: string | null = null;
let loadMs: number | null = null;
let dims: number | null = null;
let override: EmbedFn | null | undefined = undefined;

export function embedderStatus(): EmbedderStatus {
  return {
    model: EMBED_MODEL_ID,
    ready: override !== undefined ? override !== null : pipe !== null,
    loading: loading !== null,
    error: lastError,
    loadMs,
    dims: override !== undefined ? (override ? EMBED_DIMS : null) : dims,
    cacheDir: MODEL_DIR,
  };
}

/**
 * Tests: `fn` replaces the model; `null` means "no embedder available" (vector
 * search is skipped, FTS still works); `undefined` restores the real loader.
 */
export function setEmbedderForTests(fn: EmbedFn | null | undefined): void {
  override = fn;
}

/** Loads the model once; concurrent callers share the load. Rejects (and remembers) on failure. */
export function loadEmbedder(): Promise<void> {
  if (pipe) return Promise.resolve();
  if (loading) return loading;
  const t0 = Date.now();
  loading = (async () => {
    fs.mkdirSync(MODEL_DIR, { recursive: true });
    const tf = await import("@huggingface/transformers");
    tf.env.cacheDir = MODEL_DIR;
    tf.env.allowLocalModels = true;
    const p = await tf.pipeline("feature-extraction", EMBED_MODEL_ID, { dtype: "q8", device: "cpu" });
    pipe = p as unknown as typeof pipe;
  })().then(
    () => {
      loading = null;
      lastError = null;
      loadMs = Date.now() - t0;
      hostLog("knowledge", "info", `embedding model ready in ${loadMs}ms`, { model: EMBED_MODEL_ID, cache: MODEL_DIR });
    },
    (e) => {
      loading = null;
      pipe = null;
      lastError = (e as Error)?.message ?? String(e);
      hostLog("knowledge", "warn", "embedding model failed to load; search falls back to FTS only", { error: lastError });
      throw e;
    },
  );
  return loading;
}

export const isEmbedderReady = () => (override !== undefined ? override !== null : pipe !== null);

/** True when an embedder exists or can be loaded (tests with `null` → false). */
export function embedderAvailable(): boolean {
  if (override !== undefined) return override !== null;
  return lastError === null || pipe !== null;
}

async function realEmbed(texts: string[]): Promise<Float32Array[]> {
  await loadEmbedder();
  if (!pipe) throw new Error("embedding pipeline unavailable");
  const out = await pipe(
    texts.map((t) => (t ?? "").slice(0, EMBED_INPUT_CAP) || " "),
    { pooling: "mean", normalize: true },
  );
  const [n, d] = out.dims.length === 2 ? out.dims : [1, out.dims[out.dims.length - 1] ?? EMBED_DIMS];
  dims = d ?? EMBED_DIMS;
  const vectors: Float32Array[] = [];
  for (let i = 0; i < (n ?? texts.length); i++) vectors.push(Float32Array.from(out.data.subarray(i * dims, (i + 1) * dims)));
  return vectors;
}

/** Embed many texts in batches of EMBED_BATCH. Normalised vectors (cosine = dot). */
export async function embedTexts(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const fn: EmbedFn = override !== undefined ? (override ?? (() => Promise.reject(new Error("no embedder (test)")))) : realEmbed;
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const vecs = await fn(batch);
    if (vecs.length !== batch.length) throw new Error(`embedder returned ${vecs.length} vectors for ${batch.length} texts`);
    out.push(...vecs.map(normalise));
  }
  return out;
}

export async function embedText(text: string): Promise<Float32Array> {
  const [v] = await embedTexts([text]);
  return v!;
}

export function normalise(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  if (n === 0 || !Number.isFinite(n)) return v;
  const inv = 1 / Math.sqrt(n);
  if (Math.abs(inv - 1) < 1e-6) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! * inv;
  return out;
}

/** Cosine similarity; vectors of different length score 0. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Drops the loaded model (shutdown); a later call reloads. */
export function unloadEmbedder(): void {
  pipe = null;
  loading = null;
}
