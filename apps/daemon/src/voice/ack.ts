// Instant acknowledgements ("Right away, sir.") for POST /api/voice/ack and the
// Mac ears. The fast model is asked for one short JARVIS-voice line, raced
// against a 700 ms budget; when it is slow, absent or returns junk, a
// deterministic phrase from @jarvis/shared ACK_FALLBACKS is used. Synthesised
// WAVs are cached in memory (text+voice+speed → bytes), so common acks are
// instant after the first time; the fallback phrases are pre-warmed once Kokoro
// is ready.
import { ACK_FALLBACKS, DEFAULT_FAST_MODEL, applyAddress, pickFallbackAck, sanitizeAck } from "@jarvis/shared";
import * as repo from "../db/repo";
import { log, warn } from "../util/log";
import { isKokoroReady } from "./kokoro";
import { synthesize, voiceSettings, type SynthOptions } from "./index";

/** How long the fast model gets before the fallback phrase is used. */
export const ACK_MODEL_BUDGET_MS = 700;
export const ACK_CACHE_MAX = 64;

export interface AckProvider {
  /** Provider id (`anthropic`, `claude-cli`, …) when known. */
  id?: string;
  complete(opts: { model?: string; system?: string; prompt: string; maxTokens?: number; signal?: AbortSignal }): Promise<{ text: string }>;
  describe(): { ready: boolean };
}

/**
 * Providers whose completions cannot answer within the budget by construction
 * (the `claude` CLI spawns a process per call: seconds, not milliseconds). For
 * these the fallback line is used immediately instead of waiting 700 ms for nothing.
 */
export const ACK_SLOW_PROVIDERS: ReadonlySet<string> = new Set(["claude-cli"]);

export interface AckDeps {
  provider(): Promise<AckProvider | null>;
  fastModel(): string;
  address(): string;
  now(): number;
  budgetMs: number;
}

function setting<T>(key: string, fallback: T): T {
  try {
    const v = repo.getSetting<T | null>(key, null);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

const defaultDeps: AckDeps = {
  provider: async () => {
    try {
      // Dynamic import: voice/ must not statically depend on agent/ (which imports host → voice).
      const mod = (await import("../agent")) as { getProvider(): AckProvider };
      return mod.getProvider();
    } catch {
      return null;
    }
  },
  fastModel: () => String(setting<string>("agent.fastModel", DEFAULT_FAST_MODEL)),
  address: () => String(setting<string>("persona.address", "sir") ?? ""),
  now: () => Date.now(),
  budgetMs: ACK_MODEL_BUDGET_MS,
};

let deps: AckDeps = { ...defaultDeps };

/** Test hook: override dependencies (null restores). */
export function _setAckDepsForTests(patch: Partial<AckDeps> | null): void {
  deps = patch ? { ...defaultDeps, ...patch } : { ...defaultDeps };
}

const SYSTEM = [
  "You are JARVIS, a calm, precise British butler-style AI assistant.",
  "The user just gave you a request. Reply with ONE short spoken acknowledgement that you are starting on it — at most 8 words — in JARVIS's voice.",
  "Do not answer the request, do not ask questions, no quotes, no emoji, no markdown. Examples: \"Right away, sir.\" \"Checking now, sir.\" \"One moment, sir.\" \"Very good, sir.\"",
].join(" ");

export interface AckText {
  text: string;
  source: "model" | "fallback";
  ms: number;
}

/**
 * Pick the acknowledgement line for `request`. Never throws; never slower than
 * `budgetMs` (+ a few ms): a slow/absent/failed model yields the fallback.
 */
export async function ackText(request: string, opts: { budgetMs?: number; signal?: AbortSignal } = {}): Promise<AckText> {
  const t0 = deps.now();
  const address = deps.address();
  const fallback = pickFallbackAck(request, address);
  const budget = opts.budgetMs ?? deps.budgetMs;
  let provider: AckProvider | null = null;
  try {
    provider = await deps.provider();
  } catch {
    provider = null;
  }
  if (!provider || !provider.describe().ready || budget <= 0) return { text: fallback, source: "fallback", ms: deps.now() - t0 };
  if (provider.id && ACK_SLOW_PROVIDERS.has(provider.id)) return { text: fallback, source: "fallback", ms: deps.now() - t0 };

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  const addrLine = address ? `Address the user as "${address}".` : "Do not use any form of address.";
  const modelCall = provider
    .complete({
      model: deps.fastModel(),
      system: `${SYSTEM} ${addrLine}`,
      prompt: `Request: ${request.slice(0, 400)}\nAcknowledgement:`,
      maxTokens: 30,
      signal: controller.signal,
    })
    .then((r) => sanitizeAck(r.text))
    .catch(() => null);
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), budget));
  const picked = await Promise.race([modelCall, timeout]);
  opts.signal?.removeEventListener("abort", onOuterAbort);
  if (picked === null) {
    controller.abort(); // don't leave a slow CLI completion running
    return { text: fallback, source: "fallback", ms: deps.now() - t0 };
  }
  return { text: picked, source: "model", ms: deps.now() - t0 };
}

// ---------------------------------------------------------------------------
// WAV cache
// ---------------------------------------------------------------------------

export class AckCache {
  private readonly map = new Map<string, Uint8Array>();
  constructor(private readonly max = ACK_CACHE_MAX) {}

  static key(text: string, voice: string, speed: number): string {
    return `${voice}|${speed.toFixed(2)}|${text.trim().toLowerCase()}`;
  }

  get size(): number {
    return this.map.size;
  }

  get(text: string, voice: string, speed: number): Uint8Array | undefined {
    const k = AckCache.key(text, voice, speed);
    const v = this.map.get(k);
    if (v) {
      // LRU: re-insert as most recent.
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }

  set(text: string, voice: string, speed: number, wav: Uint8Array): void {
    const k = AckCache.key(text, voice, speed);
    this.map.delete(k);
    this.map.set(k, wav);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  has(text: string, voice: string, speed: number): boolean {
    return this.map.has(AckCache.key(text, voice, speed));
  }

  clear(): void {
    this.map.clear();
  }
}

export const ackCache = new AckCache();

export interface AckAudio extends AckText {
  wav: Uint8Array;
  seconds: number;
  cached: boolean;
}

/** Resolve the Kokoro voice/speed an ack will use (settings unless overridden). */
function resolveVoice(opts: SynthOptions): { voice: string; speed: number } {
  const s = voiceSettings();
  return { voice: opts.voice ?? s.kokoroVoice, speed: opts.speed ?? s.speed };
}

/** Synthesise (or fetch from cache) the WAV for an already-chosen ack line. Throws VoiceLoadingError while Kokoro loads. */
export async function ackWav(text: string, opts: SynthOptions = {}): Promise<{ wav: Uint8Array; seconds: number; cached: boolean }> {
  const { voice, speed } = resolveVoice(opts);
  const hit = ackCache.get(text, voice, speed);
  if (hit) return { wav: hit, seconds: (hit.byteLength - 44) / 2 / 24_000, cached: true };
  const out = await synthesize(text, { voice, speed });
  ackCache.set(text, voice, speed, out.wav);
  return { wav: out.wav, seconds: out.seconds, cached: false };
}

/** Text + audio for a request. The model race and (when cached) synthesis overlap nothing slow. */
export async function acknowledge(request: string, opts: SynthOptions & { budgetMs?: number; signal?: AbortSignal } = {}): Promise<AckAudio> {
  const t = await ackText(request, { budgetMs: opts.budgetMs, signal: opts.signal });
  const a = await ackWav(t.text, { voice: opts.voice, speed: opts.speed });
  return { ...t, ...a };
}

let warmed: string | null = null;

/**
 * Pre-synthesise every fallback phrase for the current voice/speed/address so the
 * first real ack is instant. Runs once per voice configuration; skipped while the
 * model is not loaded (the first ack then loads + caches on demand). Never throws.
 */
export async function warmAcks(): Promise<number> {
  if (!isKokoroReady()) return 0;
  const { voice, speed } = resolveVoice({});
  const address = deps.address();
  const sig = `${voice}|${speed}|${address}`;
  if (warmed === sig) return 0;
  warmed = sig;
  let n = 0;
  const t0 = Date.now();
  for (const group of Object.values(ACK_FALLBACKS)) {
    for (const p of group) {
      const text = applyAddress(p, address);
      if (ackCache.has(text, voice, speed)) continue;
      try {
        await ackWav(text, { voice, speed });
        n++;
      } catch (e) {
        warn("voice: ack warm failed:", (e as Error)?.message ?? String(e));
        warmed = null;
        return n;
      }
    }
  }
  if (n) log(`voice: warmed ${n} acknowledgements in ${Date.now() - t0}ms`);
  return n;
}

/** Test hook: forget the warm marker. */
export function _resetAckWarmForTests(): void {
  warmed = null;
  ackCache.clear();
}
