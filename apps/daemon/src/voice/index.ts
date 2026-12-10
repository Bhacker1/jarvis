// JARVIS voice: free, fast, local neural TTS (Kokoro-82M) with a macOS `say`
// fallback. Exposes synthesis for /api/voice/tts and a serialised speaker used by
// ctx.speak (connectors, pulse deliveries) and /api/voice/speak.
//
//   startVoice()/stopVoice()        — boot hooks (background preloads; see bootPreloadPlan)
//   preload()                       — begin loading the model now (+ ack warm-up for local speech)
//   ensureKokoro()                  — load the model only (Telegram voice notes)
//   getVoiceStatus()                — contract for GET /api/voice/status
//   synthesize(text, opts)          — one WAV (PCM16 mono 24 kHz) + duration
//   synthesizePcm(text, opts)       — the float PCM behind it (also feeds tts-export.ts → ogg/opus)
//   synthesizeChunks(text, opts)    — async generator, one chunk per sentence
//   speak(text, opts)/stopSpeaking() — play on the Mac speakers, FIFO, never overlapping
//   subscribeSpeaking(fn)           — speaking-state changes (the ears pause while JARVIS talks)
//   playRawWav(wav)                 — immediate one-shot playback (wake chime), bypasses the queue
//   transcribe(audio, opts)         — local Whisper STT (ctx.transcribe; preloaded at boot once cached, else on first use)
//
// Linux / JARVIS_PLATFORM_OVERRIDE=linux (cloud hub): synthesis works, local playback
// is a logged no-op and the macOS `say` fallback is skipped.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../config";
import * as repo from "../db/repo";
import { log, warn } from "../util/log";
import { DEFAULT_KOKORO_DTYPE, KOKORO_SAMPLE_RATE, MODEL_DIR, type KokoroDtype, isKokoroCached, isKokoroReady, kokoroNow, loaderStatus, normalizeKokoroDtype, unloadKokoro } from "./kokoro";
import { DEFAULT_STT_MODEL_ID, type TranscribeOptions, type TranscribeResult, isWhisperCached, preloadWhisper, sttLoaderStatus, sttModelSizeMb, transcribe as transcribeAudio, unloadWhisper } from "./stt";
import { SpeechQueue } from "./queue";
import { SPEAK_MAX_CHARS, speakableText, splitSentences } from "./text";
import { concatFloat32, encodeWavPcm16 } from "./wav";
import { DEFAULT_KOKORO_VOICE, DEFAULT_SPEED, KOKORO_VOICES, type VoiceInfo, clampSpeed, isKokoroVoice } from "./voices";
import { canPlayLocally, canSay, platform } from "./platform";

export { speakableText, splitSentences, plainify, SPEAK_MAX_CHARS } from "./text";
export { encodeWavPcm16, parseWavHeader, concatFloat32 } from "./wav";
export { SpeechQueue } from "./queue";
export { KOKORO_VOICES, DEFAULT_KOKORO_VOICE, DEFAULT_SPEED, SPEED_MIN, SPEED_MAX, clampSpeed, isKokoroVoice } from "./voices";
export type { VoiceInfo } from "./voices";
export { KOKORO_MODEL_ID, MODEL_DIR, isKokoroCached, loaderStatus, DEFAULT_KOKORO_DTYPE, KOKORO_DTYPE_FILES, KOKORO_RETRY_COOLDOWN_MS, kokoroNow, normalizeKokoroDtype, type KokoroDtype } from "./kokoro";
export { DEFAULT_STT_MODEL_ID, STT_SAMPLE_RATE, STT_MAX_SECONDS, decodeToPcm16k, isWhisperCached, loadWhisper, normalizeTranscript, preloadWhisper, sttLoaderStatus, unloadWhisper } from "./stt";
export type { TranscribeOptions, TranscribeResult, SttLoaderStatus } from "./stt";
export { platform, isMac, canPlayLocally, canSay, which } from "./platform";
export { chimeWav, chimeSamples, CHIME_SAMPLE_RATE } from "./chime";
export type { ChimeOptions } from "./chime";
export { ackText, ackWav, acknowledge, warmAcks, ackCache, AckCache, ACK_MODEL_BUDGET_MS, ACK_CACHE_MAX, ACK_SLOW_PROVIDERS } from "./ack";
export type { AckText, AckAudio, AckDeps, AckProvider } from "./ack";

export type VoiceEngine = "kokoro" | "say";

export interface VoiceSettings {
  enabled: boolean;
  engine: VoiceEngine;
  /** macOS `say` voice (legacy / fallback). */
  voice: string;
  kokoroVoice: string;
  speed: number;
  /** Whisper model id for speech-to-text (`voice.sttModel`). */
  sttModel: string;
  /** Kokoro weights (`voice.kokoroDtype`): "q8" (default) or the opt-in, ~2× faster "fp16". */
  kokoroDtype: KokoroDtype;
}

export interface SynthOptions {
  voice?: string;
  speed?: number;
}

export interface SynthResult {
  wav: Uint8Array;
  seconds: number;
  sampleRate: number;
  text: string;
}

export interface SynthChunk {
  text: string;
  audio: Float32Array;
  sampleRate: number;
  seconds: number;
}

export interface VoiceStatus {
  engine: VoiceEngine;
  ready: boolean;
  loading: boolean;
  enabled: boolean;
  voice: string;
  speed: number;
  modelDir: string;
  detail?: string;
  queue: number;
  speaking: boolean;
  /** Where speak() ends up: afplay on the Mac; "none" on a hub without a sound device (synthesis still works). */
  playback: "afplay" | "none";
  platform: string;
  /** Speech-to-text (Whisper) model state; preloaded in the background at boot once cached, else loads (and downloads) on the first voice note. */
  stt: { modelId: string; ready: boolean; loading: boolean; error: string | null; loadMs: number | null; detail: string };
  /** Dtype of the loaded Kokoro weights (absent while none is loaded); setting `voice.kokoroDtype` is the configured one. */
  kokoroDtype?: KokoroDtype;
}

export class VoiceLoadingError extends Error {
  readonly loading = true;
  constructor(msg = "voice model is loading") {
    super(msg);
  }
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

function setting<T>(key: string, fallback: T): T {
  try {
    const v = repo.getSetting<T | null>(key, null);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

export function voiceSettings(): VoiceSettings {
  const engine = setting<string>("voice.engine", "kokoro");
  const kv = setting<string>("voice.kokoroVoice", DEFAULT_KOKORO_VOICE);
  return {
    enabled: Boolean(setting<boolean>("voice.enabled", false)),
    engine: engine === "say" ? "say" : "kokoro",
    voice: String(setting<string>("voice.voice", "Daniel") || "Daniel"),
    kokoroVoice: isKokoroVoice(kv) ? kv : DEFAULT_KOKORO_VOICE,
    speed: clampSpeed(setting<number>("voice.speed", DEFAULT_SPEED)),
    sttModel: String(setting<string>("voice.sttModel", DEFAULT_STT_MODEL_ID) || DEFAULT_STT_MODEL_ID),
    kokoroDtype: normalizeKokoroDtype(setting<unknown>("voice.kokoroDtype", DEFAULT_KOKORO_DTYPE)),
  };
}

function resolveOpts(opts: SynthOptions = {}): { voice: string; speed: number } {
  const s = voiceSettings();
  return {
    voice: isKokoroVoice(opts.voice) ? opts.voice : s.kokoroVoice,
    speed: clampSpeed(opts.speed ?? s.speed, s.speed),
  };
}

// ---------------------------------------------------------------------------
// status / preload
// ---------------------------------------------------------------------------

let started = false;

export function listVoices(): VoiceInfo[] {
  return [...KOKORO_VOICES];
}

export function getVoiceStatus(): VoiceStatus {
  const s = voiceSettings();
  const l = loaderStatus();
  const kokoro = s.engine === "kokoro";
  let detail: string | undefined;
  if (!kokoro) detail = `macOS say (${s.voice})`;
  else if (l.ready) {
    const loaded = l.dtype ?? DEFAULT_KOKORO_DTYPE;
    detail = `Kokoro-82M${loaded !== DEFAULT_KOKORO_DTYPE ? ` ${loaded}` : ""} ready${l.loadMs !== null ? ` (loaded in ${l.loadMs}ms)` : ""}`;
    if (loaded !== s.kokoroDtype) detail += `; ${s.kokoroDtype} ${l.loading ? "loading" : l.error ? `failed: ${l.error}` : "pending (loads with the next synthesis)"}`;
  } else if (l.loading) detail = `Kokoro-82M loading (first run downloads ~${s.kokoroDtype === "fp16" ? 163 : 90} MB)`;
  else if (l.error) detail = `Kokoro failed: ${l.error}; using macOS say (${s.voice})`;
  else detail = "Kokoro-82M not loaded yet (POST /api/voice/preload)";
  const st = sttLoaderStatus();
  const sttModel = st.modelId ?? s.sttModel;
  const sizeMb = sttModelSizeMb(sttModel);
  let sttDetail: string;
  if (st.ready) sttDetail = `${sttModel} ready${st.loadMs !== null ? ` (loaded in ${st.loadMs}ms)` : ""}`;
  else if (st.loading) sttDetail = `${sttModel} loading${sizeMb ? ` (first run downloads ~${sizeMb} MB)` : ""}`;
  else if (st.error) sttDetail = `${sttModel} failed: ${st.error}`;
  else if (isWhisperCached(sttModel)) sttDetail = `${sttModel} not loaded yet (cached; preloads at boot, else loads on the next voice note)`;
  else sttDetail = `${sttModel} not loaded yet (preloads at boot once downloaded; first voice note downloads${sizeMb ? ` ~${sizeMb} MB` : " it"})`;
  return {
    engine: kokoro ? "kokoro" : "say",
    ready: kokoro ? l.ready : true,
    loading: kokoro ? l.loading : false,
    enabled: s.enabled,
    voice: kokoro ? s.kokoroVoice : s.voice,
    speed: s.speed,
    modelDir: MODEL_DIR,
    detail,
    queue: queue.size,
    speaking: queue.busy,
    playback: canPlayLocally() ? "afplay" : "none",
    platform: platform(),
    stt: { modelId: sttModel, ready: st.ready, loading: st.loading, error: st.error, loadMs: st.loadMs, detail: sttDetail },
    ...(l.dtype ? { kokoroDtype: l.dtype } : {}),
  };
}

/**
 * Load Kokoro now (idempotent) in the configured dtype — or serve whichever dtype is
 * already loaded while that one loads in the background (kokoroNow). Resolves once an
 * instance is usable; never throws. No acknowledgement warm-up: Telegram uses this and
 * never plays those WAVs, and the warm-up (~16 s of synthesis) slows its replies ~1.8×.
 */
export async function ensureKokoro(): Promise<boolean> {
  try {
    await kokoroNow(voiceSettings().kokoroDtype);
    return true;
  } catch {
    return false;
  }
}

/**
 * Start loading Kokoro now (idempotent). Resolves when loaded; never throws. Once
 * the model is in, the acknowledgement phrases are pre-synthesised in the background
 * (idempotent per voice/speed/address) so the first "Right away, sir." is instant.
 */
export async function preload(): Promise<boolean> {
  if (!(await ensureKokoro())) return false;
  void import("./ack").then((m) => m.warmAcks()).catch(() => {});
  return true;
}

export interface BootPreloadInputs {
  /** Raw `telegram.voiceReplies` setting (default "mirror"; "off" disables voice replies). */
  telegramVoiceReplies: unknown;
  kokoroCached: boolean;
  whisperCached: boolean;
}

/**
 * Which models startVoice() warms in the background. Kokoro: always when local speech
 * is on (may download), else for Telegram voice replies only when already cached (no
 * surprise ~90 MB download for a feature that may be unused). Whisper: only when cached.
 */
export function bootPreloadPlan(s: Pick<VoiceSettings, "enabled" | "engine">, i: BootPreloadInputs): { kokoro: boolean; whisper: boolean } {
  const replies = String(i.telegramVoiceReplies ?? "mirror").trim().toLowerCase();
  const speech = s.enabled && s.engine === "kokoro";
  return { kokoro: speech || (replies !== "off" && i.kokoroCached), whisper: i.whisperCached };
}

export async function startVoice(): Promise<void> {
  started = true;
  const s = voiceSettings();
  if (s.enabled && s.engine === "kokoro") {
    // Background: boot must never wait on a 90 MB download or a model warm-up.
    void preload().then((ok) => {
      if (!ok) warn("voice: preload failed; speech falls back to `say` until the model loads");
    });
  }
  // Telegram voice notes/replies use Whisper and Kokoro whatever voice.enabled says; warm
  // cached models now so the first one after a restart is not a cold start. Never awaited.
  try {
    const plan = bootPreloadPlan(s, {
      telegramVoiceReplies: setting<unknown>("telegram.voiceReplies", "mirror"),
      // Either file lets ensureKokoro() answer without a first download (a missing opt-in dtype then loads in the background).
      kokoroCached: isKokoroCached(MODEL_DIR, s.kokoroDtype) || isKokoroCached(MODEL_DIR, DEFAULT_KOKORO_DTYPE),
      whisperCached: isWhisperCached(s.sttModel),
    });
    if (plan.kokoro && !(s.enabled && s.engine === "kokoro")) {
      // Model only: the ack warm-up would compete with the very replies this preload speeds up.
      void ensureKokoro().then((ok) => {
        if (!ok) warn("voice: Kokoro preload for Telegram voice replies failed; it loads on the first reply");
      });
    }
    if (plan.whisper) {
      void preloadWhisper(s.sttModel).then((ok) => {
        if (!ok) warn(`voice: Whisper preload failed; ${s.sttModel} loads on the first voice note`);
      });
    }
  } catch (e) {
    warn(`voice: boot preload skipped (${(e as Error)?.message ?? String(e)})`);
  }
  if (!canPlayLocally()) log(`voice: no afplay on ${platform()} — local playback is a no-op (synthesis for the UI still works)`);
  log(`voice: ${s.engine}${s.engine === "kokoro" ? ` ${s.kokoroVoice}` : ` ${s.voice}`} @${s.speed}${s.enabled ? "" : " (disabled)"}`);
}

export async function stopVoice(): Promise<void> {
  started = false;
  stopSpeaking();
  unloadKokoro();
  unloadWhisper();
}

export const isVoiceStarted = () => started;

// ---------------------------------------------------------------------------
// synthesis
// ---------------------------------------------------------------------------

function requireKokoro() {
  // Any loaded dtype serves now; a switch to the configured one happens in the background.
  const dtype = voiceSettings().kokoroDtype;
  if (isKokoroReady()) return kokoroNow(dtype);
  void kokoroNow(dtype).catch(() => {});
  throw new VoiceLoadingError(loaderStatus().error ? `voice model unavailable: ${loaderStatus().error}` : "voice model is loading");
}

/**
 * Per-sentence synthesis via tts.stream(). Throws VoiceLoadingError synchronously-ish
 * (on first iteration) while the model is not ready.
 */
export async function* synthesizeChunks(text: string, opts: SynthOptions = {}, signal?: AbortSignal): AsyncGenerator<SynthChunk, void, void> {
  const clean = speakableText(text);
  if (!clean) return;
  const tts = await requireKokoro();
  const { voice, speed } = resolveOpts(opts);
  // kokoro-js's stream(string) never close()s its internal splitter, so the iterator
  // would hang after the last sentence. Feed a closed TextSplitterStream instead.
  const { TextSplitterStream } = await import("kokoro-js");
  const splitter = new TextSplitterStream();
  splitter.push(clean);
  splitter.close();
  for await (const part of tts.stream(splitter, { voice: voice as never, speed })) {
    if (signal?.aborted) return;
    const audio = part.audio.audio as Float32Array;
    const sampleRate = part.audio.sampling_rate || KOKORO_SAMPLE_RATE;
    yield { text: part.text, audio, sampleRate, seconds: audio.length / sampleRate };
  }
}

export interface PcmResult {
  /** Mono float samples in [-1, 1]. */
  audio: Float32Array;
  sampleRate: number;
  text: string;
}

/**
 * Float PCM for the whole text — the single synthesis path shared by synthesize()
 * (WAV for the API / speakers) and the ogg/opus export for channels (tts-export.ts).
 * Throws VoiceLoadingError while the model loads.
 */
export async function synthesizePcm(text: string, opts: SynthOptions = {}): Promise<PcmResult> {
  const clean = speakableText(text);
  if (!clean) throw new Error("nothing to say");
  const tts = await requireKokoro();
  const { voice, speed } = resolveOpts(opts);
  const sentences = splitSentences(clean);
  // Short texts: a single generate() call keeps prosody continuous. Longer ones are
  // generated per sentence (Kokoro's context is ~510 phonemes) and joined.
  let audio: Float32Array;
  let sampleRate = KOKORO_SAMPLE_RATE;
  if (sentences.length <= 1 || clean.length < 200) {
    const out = await tts.generate(clean, { voice: voice as never, speed });
    audio = out.audio as Float32Array;
    sampleRate = out.sampling_rate || sampleRate;
  } else {
    const parts: Float32Array[] = [];
    for await (const c of synthesizeChunks(clean, { voice, speed })) {
      parts.push(c.audio);
      sampleRate = c.sampleRate;
    }
    audio = concatFloat32(parts);
  }
  return { audio, sampleRate, text: clean };
}

/** One PCM16 WAV for the whole text. Throws VoiceLoadingError while the model loads. */
export async function synthesize(text: string, opts: SynthOptions = {}): Promise<SynthResult> {
  const { audio, sampleRate, text: clean } = await synthesizePcm(text, opts);
  return { wav: encodeWavPcm16(audio, sampleRate), seconds: audio.length / sampleRate, sampleRate, text: clean };
}

// ---------------------------------------------------------------------------
// playback
// ---------------------------------------------------------------------------

export type PlayFn = (wavPath: string, signal: AbortSignal) => Promise<void>;
export type SayFn = (text: string, voice: string, signal: AbortSignal) => Promise<void>;

const TMP_DIR = path.join(DATA_DIR, "tmp");
const queue = new SpeechQueue();

async function runChild(argv: string[], signal: AbortSignal, timeoutMs = 180_000): Promise<void> {
  if (signal.aborted) return;
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, timeoutMs);
  try {
    const code = await proc.exited;
    if (code !== 0 && !signal.aborted) {
      const stderr = proc.stderr ? await new Response(proc.stderr).text().catch(() => "") : "";
      throw new Error(`${argv[0]} exited ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ""}`);
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

let warnedNoPlayback = false;
const afplay: PlayFn = (file, signal) => {
  if (!canPlayLocally()) {
    if (!warnedNoPlayback) {
      warnedNoPlayback = true;
      log(`voice: afplay unavailable on ${platform()}; local playback skipped`);
    }
    return Promise.resolve();
  }
  return runChild(["afplay", file], signal);
};
const macSay: SayFn = (text, voice, signal) => {
  if (!canSay()) {
    log(`voice: \`say\` unavailable on ${platform()}; skipped: "${text.slice(0, 60)}"`);
    return Promise.resolve();
  }
  return runChild(["say", "-v", voice, text], signal);
};

let playFn: PlayFn = afplay;
let sayFn: SayFn = macSay;

/** Test hook: swap the players. Returns a restore function. */
export function _setPlayersForTests(p: { play?: PlayFn; say?: SayFn }): () => void {
  const prev = { play: playFn, say: sayFn };
  if (p.play) playFn = p.play;
  if (p.say) sayFn = p.say;
  return () => {
    playFn = prev.play;
    sayFn = prev.say;
  };
}

let tmpCounter = 0;
function tmpWav(): string {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  return path.join(TMP_DIR, `speech-${process.pid}-${Date.now()}-${++tmpCounter}.wav`);
}

async function playWav(wav: Uint8Array, signal: AbortSignal): Promise<void> {
  const file = tmpWav();
  await fs.promises.writeFile(file, wav);
  try {
    await playFn(file, signal);
  } finally {
    await fs.promises.unlink(file).catch(() => {});
  }
}

// --- speaking state ---------------------------------------------------------
// Listeners learn when audio actually starts/stops on the speakers (not when it is
// merely queued). The Mac ears use this to ignore JARVIS's own voice.

export type SpeakingListener = (speaking: boolean, info: { text: string }) => void;
const speakingListeners = new Set<SpeakingListener>();
let speakingNow = false;

function notifySpeaking(v: boolean, text: string) {
  if (speakingNow === v) return;
  speakingNow = v;
  for (const l of Array.from(speakingListeners)) {
    try {
      l(v, { text });
    } catch (e) {
      warn("voice: speaking listener failed:", (e as Error).message);
    }
  }
}

/** Subscribe to speaking-state changes. Returns an unsubscribe function. */
export function subscribeSpeaking(fn: SpeakingListener): () => void {
  speakingListeners.add(fn);
  return () => {
    speakingListeners.delete(fn);
  };
}

/**
 * Play one WAV right now (wake chime, test tones) — bypasses the speech queue so
 * it never waits behind an utterance, and never interrupts one. Resolves when
 * playback ends; a no-op where afplay is unavailable. Never throws.
 */
export async function playRawWav(wav: Uint8Array, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<boolean> {
  if (!canPlayLocally()) return false;
  const controller = new AbortController();
  const onAbort = () => controller.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort("timeout"), opts.timeoutMs ?? 10_000);
  try {
    await playWav(wav, controller.signal);
    return !controller.signal.aborted;
  } catch (e) {
    warn("voice: raw playback failed:", (e as Error).message);
    return false;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

export interface SpeakResult {
  /** Seconds of audio produced (0 for the `say` path, which does not report duration). */
  seconds: number;
  engine: VoiceEngine;
  sentences: number;
}

/**
 * Speak on the Mac speakers. Utterances are queued FIFO and never overlap. With
 * Kokoro, sentence N+1 is synthesised while sentence N plays. Falls back to
 * macOS `say -v <voice.voice>` when engine==="say" or Kokoro is unavailable.
 * Resolves after playback finishes; rejects with "aborted" when stopped.
 */
export function speak(text: string, opts: SynthOptions = {}): Promise<SpeakResult> {
  const clean = speakableText(text);
  if (!clean) return Promise.resolve({ seconds: 0, engine: voiceSettings().engine, sentences: 0 });
  return queue.enqueue(async (signal) => {
    const s = voiceSettings();
    const useKokoro = s.engine === "kokoro" && (isKokoroReady() || (await preload()));
    if (!useKokoro) {
      notifySpeaking(true, clean);
      try {
        await sayFn(clean, s.voice, signal);
      } finally {
        notifySpeaking(false, clean);
      }
      return { seconds: 0, engine: "say" as const, sentences: splitSentences(clean).length };
    }
    let seconds = 0;
    let sentences = 0;
    let playing: Promise<void> = Promise.resolve();
    try {
      for await (const chunk of synthesizeChunks(clean, opts, signal)) {
        if (signal.aborted) break;
        seconds += chunk.seconds;
        sentences++;
        const wav = encodeWavPcm16(chunk.audio, chunk.sampleRate);
        await playing; // keep strictly sequential while the next sentence synthesises
        notifySpeaking(true, clean);
        playing = playWav(wav, signal);
      }
      await playing;
    } catch (e) {
      await playing.catch(() => {});
      throw e;
    } finally {
      notifySpeaking(false, clean);
    }
    if (signal.aborted) throw new Error(String(signal.reason ?? "aborted"));
    return { seconds, engine: "kokoro" as const, sentences };
  });
}

/** Abort the current utterance and drop everything queued. Returns how many were stopped. */
export function stopSpeaking(): number {
  return queue.stop("aborted");
}

export const speechQueueSize = () => queue.size;
export const isSpeaking = () => queue.busy;
/** True while audio is actually coming out of the speakers (narrower than isSpeaking, which includes queued text). */
export const isAudioPlaying = () => speakingNow;

// ---------------------------------------------------------------------------
// speech-to-text
// ---------------------------------------------------------------------------

/**
 * Transcribe a complete audio file with the configured Whisper model
 * (`voice.sttModel`, default whisper-base.en). Backs ctx.transcribe for channels.
 * The model is loaded lazily on the first call — never at boot.
 */
export function transcribe(audio: Uint8Array, opts: Omit<TranscribeOptions, "modelId"> = {}): Promise<TranscribeResult> {
  return transcribeAudio(audio, { ...opts, modelId: voiceSettings().sttModel });
}
