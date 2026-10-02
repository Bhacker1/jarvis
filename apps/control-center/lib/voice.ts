"use client";

// Speech in/out for the JARVIS page.
//
// Output is engine-aware (settings `voice.engine`):
//   - "kokoro": local neural TTS on the daemon. Text is split into sentence
//     groups (first sentence alone for low latency, then ~2 per request), each
//     POSTed to /api/voice/tts and played sequentially through ONE
//     HTMLAudioElement. On 503 / network failure the remaining text falls back
//     to browser speechSynthesis.
//   - anything else: browser speechSynthesis, preferring a British English voice
//     ("Daniel" on macOS/iOS is the canonical JARVIS-adjacent voice).

import { useEffect, useState } from "react";
import { api, VoiceUnavailableError, type VoiceSettings } from "@/lib/api";
import { groupSentences, speakableText } from "@/lib/speech-text";

export { speakableText, splitSentences, groupSentences } from "@/lib/speech-text";

export function speechInputSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    ("webkitSpeechRecognition" in window || "SpeechRecognition" in window)
  );
}

export function speechOutputSupported(): boolean {
  return typeof window !== "undefined" && (!!window.speechSynthesis || typeof Audio !== "undefined");
}

/** Browser-native synthesis only (used as the Kokoro fallback). */
function synthSupported(): boolean {
  return typeof window !== "undefined" && !!window.speechSynthesis;
}

// ---------------------------------------------------------------------------
// speechSynthesis voices

let voicesCache: SpeechSynthesisVoice[] | null = null;

/** All voices, cached; the browser may populate the list asynchronously. */
export function listVoices(): SpeechSynthesisVoice[] {
  if (!synthSupported()) return [];
  const v = window.speechSynthesis.getVoices();
  if (v.length) voicesCache = v;
  return voicesCache ?? v;
}

if (typeof window !== "undefined" && window.speechSynthesis) {
  try {
    window.speechSynthesis.onvoiceschanged = () => {
      voicesCache = window.speechSynthesis.getVoices();
    };
  } catch {
    /* ignore */
  }
}

/** Pick a voice: exact name match → en-GB preferring "Daniel" → any en-GB → default. */
export function pickVoice(preferredName?: string | null): SpeechSynthesisVoice | null {
  const voices = listVoices();
  if (!voices.length) return null;
  if (preferredName) {
    const exact = voices.find((v) => v.name.toLowerCase() === preferredName.toLowerCase());
    if (exact) return exact;
    const partial = voices.find((v) => v.name.toLowerCase().includes(preferredName.toLowerCase()));
    if (partial) return partial;
  }
  const gb = voices.filter((v) => /^en[-_]GB/i.test(v.lang));
  const daniel = gb.find((v) => /daniel/i.test(v.name));
  if (daniel) return daniel;
  const gbPremium = gb.find((v) => /premium|enhanced|natural|siri/i.test(v.name));
  if (gbPremium) return gbPremium;
  if (gb.length) return gb[0];
  return voices.find((v) => v.default) ?? voices[0] ?? null;
}

// ---------------------------------------------------------------------------
// Settings cache (60 s)

const SETTINGS_TTL_MS = 60_000;
const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: true,
  engine: "kokoro",
  voice: "Daniel",
  kokoroVoice: "bm_fable",
  speed: 0.95,
};

let settingsCache: { at: number; value: VoiceSettings } | null = null;
let settingsInflight: Promise<VoiceSettings> | null = null;

/** Voice settings from the daemon, cached for 60 s. Falls back to defaults offline. */
export async function getVoiceSettings(force = false): Promise<VoiceSettings> {
  const now = Date.now();
  if (!force && settingsCache && now - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
  if (settingsInflight) return settingsInflight;
  settingsInflight = api
    .mk2Settings()
    .then((s) => {
      const v = (s?.voice ?? {}) as Partial<VoiceSettings>;
      const value: VoiceSettings = {
        enabled: v.enabled ?? DEFAULT_VOICE_SETTINGS.enabled,
        engine: v.engine === "say" ? "say" : "kokoro",
        voice: v.voice ?? DEFAULT_VOICE_SETTINGS.voice,
        kokoroVoice: v.kokoroVoice ?? DEFAULT_VOICE_SETTINGS.kokoroVoice,
        speed: typeof v.speed === "number" ? v.speed : DEFAULT_VOICE_SETTINGS.speed,
      };
      settingsCache = { at: Date.now(), value };
      return value;
    })
    .catch(() => settingsCache?.value ?? DEFAULT_VOICE_SETTINGS)
    .finally(() => {
      settingsInflight = null;
    });
  return settingsInflight;
}

/** Drop the cached settings (call after the settings page saves). */
export function invalidateVoiceSettings(): void {
  settingsCache = null;
}

// ---------------------------------------------------------------------------
// Speaking state + subscribers

type Listener = (speaking: boolean) => void;
const listeners = new Set<Listener>();
let speakingFlag = false;

function setSpeaking(v: boolean) {
  if (speakingFlag === v) return;
  speakingFlag = v;
  for (const l of Array.from(listeners)) {
    try {
      l(v);
    } catch {
      /* ignore */
    }
  }
}

/** True while Kokoro audio or speechSynthesis is producing sound. */
export function isSpeaking(): boolean {
  return speakingFlag || (synthSupported() && window.speechSynthesis.speaking);
}

/** Subscribe to speaking-state changes. Returns an unsubscribe function. */
export function subscribeSpeaking(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** React hook: true while JARVIS is speaking (for a pulse/indicator). */
export function useSpeaking(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    setOn(isSpeaking());
    const unsub = subscribeSpeaking(setOn);
    // speechSynthesis has no reliable global event; poll lightly while mounted.
    const t = setInterval(() => {
      if (!speakingFlag) setOn(isSpeaking());
    }, 500);
    return () => {
      unsub();
      clearInterval(t);
    };
  }, []);
  return on;
}

// ---------------------------------------------------------------------------
// Playback queue (single HTMLAudioElement, object URLs revoked after play)

let audioEl: HTMLAudioElement | null = null;
let generation = 0; // bumped by stopSpeaking(); stale runs bail out
let currentUrl: string | null = null;

function getAudio(): HTMLAudioElement {
  if (!audioEl) {
    audioEl = new Audio();
    audioEl.preload = "auto";
  }
  return audioEl;
}

function revokeCurrent() {
  if (currentUrl) {
    try {
      URL.revokeObjectURL(currentUrl);
    } catch {
      /* ignore */
    }
    currentUrl = null;
  }
}

/** Play one WAV blob to completion. Resolves on end/error; rejects only if aborted by a newer generation. */
function playBlob(blob: Blob, gen: number): Promise<void> {
  return new Promise((resolve) => {
    if (gen !== generation) return resolve();
    const el = getAudio();
    revokeCurrent();
    const url = URL.createObjectURL(blob);
    currentUrl = url;
    const done = () => {
      el.onended = null;
      el.onerror = null;
      if (currentUrl === url) revokeCurrent();
      resolve();
    };
    el.onended = done;
    el.onerror = done;
    el.src = url;
    el.play().catch(() => done()); // autoplay blocked, etc.
  });
}

// ---------------------------------------------------------------------------
// speechSynthesis path

function speakWithSynth(text: string, opts: { voice?: string | null; rate?: number }, gen: number): Promise<void> {
  return new Promise((resolve) => {
    if (!synthSupported() || !text || gen !== generation) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = opts.rate ?? 1.02;
    u.pitch = 0.95;
    const v = pickVoice(opts.voice);
    if (v) {
      u.voice = v;
      u.lang = v.lang;
    } else {
      u.lang = "en-GB";
    }
    u.onend = () => resolve();
    u.onerror = () => resolve();
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
  });
}

// ---------------------------------------------------------------------------
// Public API

export interface SpeakOptions {
  /** Kokoro voice id (e.g. "bm_fable") when engine is kokoro; macOS/browser voice name otherwise. */
  voice?: string | null;
  /** Kokoro speed 0.5–1.5 (also mapped onto speechSynthesis rate on fallback). */
  speed?: number | null;
  /** Legacy alias for speechSynthesis rate. */
  rate?: number;
  /** Force an engine regardless of settings. */
  engine?: "kokoro" | "synth";
}

/**
 * Speak `text`. Cancels anything currently playing. Resolves when playback
 * finishes (or is stopped). Never throws.
 */
export async function speak(text: string, opts: SpeakOptions = {}): Promise<void> {
  await speakCore(text, opts);
}

/**
 * Speak `text` and resolve only once playback has ended. Resolves `true` when
 * the whole text was played, `false` when it was cut short by `stopSpeaking()`
 * / a newer `speak()` or there was nothing to say. Never throws. Used by the
 * call sheet, which must not open the mic while JARVIS is still talking.
 */
export async function speakAndWait(text: string, opts: SpeakOptions = {}): Promise<boolean> {
  const gen = await speakCore(text, opts);
  return gen !== null && gen === generation;
}

/** Shared body of speak()/speakAndWait(); returns the generation this run used (null = nothing spoken). */
async function speakCore(text: string, opts: SpeakOptions): Promise<number | null> {
  if (typeof window === "undefined") return null;
  const clean = speakableText(text);
  if (!clean) return null;

  stopSpeaking();
  const gen = ++generation;
  setSpeaking(true);
  try {
    const settings = await getVoiceSettings();
    if (gen !== generation) return gen;
    const useKokoro = opts.engine === "kokoro" || (opts.engine !== "synth" && settings.engine === "kokoro");
    const speed = typeof opts.speed === "number" ? opts.speed : settings.speed;

    if (!useKokoro) {
      const rate = opts.rate ?? (typeof opts.speed === "number" ? opts.speed : 1.02);
      await speakWithSynth(clean, { voice: opts.voice ?? settings.voice, rate }, gen);
      return gen;
    }

    const voice = opts.voice ?? settings.kokoroVoice;
    const groups = groupSentences(clean);
    let fetchFailedAt = -1;
    // Prefetch the next group while the current one plays.
    let next: Promise<Blob | null> = fetchGroup(groups[0], voice, speed, gen);
    for (let i = 0; i < groups.length; i++) {
      if (gen !== generation) return gen;
      const blob = await next;
      if (gen !== generation) return gen;
      if (!blob) {
        fetchFailedAt = i;
        break;
      }
      if (i + 1 < groups.length) next = fetchGroup(groups[i + 1], voice, speed, gen);
      await playBlob(blob, gen);
    }
    if (fetchFailedAt >= 0 && gen === generation) {
      // Kokoro unavailable → finish the remaining text with the browser voice.
      const rest = groups.slice(fetchFailedAt).join(" ");
      await speakWithSynth(rest, { voice: settings.voice, rate: speed }, gen);
    }
  } finally {
    if (gen === generation) setSpeaking(false);
  }
  return gen;
}

async function fetchGroup(text: string, voice: string, speed: number, gen: number): Promise<Blob | null> {
  if (gen !== generation) return null;
  try {
    return await api.voiceTts(text, { voice, speed });
  } catch (e) {
    if (e instanceof VoiceUnavailableError) return null; // 503: model loading
    // Network / 4xx / 5xx → fall back too; a silent assistant is worse.
    return null;
  }
}

/** Cancel the queue, the current audio element and any speechSynthesis utterance. */
export function stopSpeaking(): void {
  generation++;
  if (audioEl) {
    try {
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.pause();
      audioEl.removeAttribute("src");
      audioEl.load();
    } catch {
      /* ignore */
    }
  }
  revokeCurrent();
  if (synthSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }
  setSpeaking(false);
}

/** Resolve the kokoro model early (e.g. when the speaker toggle turns on). */
export function warmVoice(): void {
  api.voiceStatus()
    .then((s) => {
      if (s.engine === "kokoro" && !s.ready && !s.loading) api.voicePreload().catch(() => {});
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Speech input

export type Recognizer = { start: () => void; stop: () => void; abort?: () => void };

export function createRecognizer(
  onResult: (text: string, final: boolean) => void,
  onEnd: () => void,
  opts: { lang?: string; continuous?: boolean } = {},
): Recognizer | null {
  if (typeof window === "undefined") return null;
  const SR = (window as any).webkitSpeechRecognition || (window as any).SpeechRecognition;
  if (!SR) return null;
  const r = new SR();
  r.lang = opts.lang ?? "en-GB";
  r.interimResults = true;
  r.continuous = opts.continuous ?? false;
  r.onresult = (e: any) => {
    let t = "";
    for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
    onResult(t, e.results[e.results.length - 1].isFinal);
  };
  r.onend = onEnd;
  r.onerror = onEnd;
  return r as Recognizer;
}

// ---------------------------------------------------------------------------
// One-utterance listening (call sheet)

export interface ListenHandle {
  /** Stop capturing; the final result (if any) still arrives via onResult. */
  stop: () => void;
  /** Abort immediately; no further callbacks except onEnd. */
  abort: () => void;
}

export interface StartListeningOptions {
  /** Interim + final transcripts; `final` is true exactly once per utterance. */
  onResult: (text: string, final: boolean) => void;
  /** Always called once, after the final result or on failure. `error` is the
   *  SpeechRecognition error code ("not-allowed", "no-speech", "network", …). */
  onEnd: (error?: string) => void;
  lang?: string;
  /** Hard stop after this many ms of no final result (default 15 s). */
  timeoutMs?: number;
}

/** Permission-style failures: fall back to typed input instead of retrying. */
export function isFatalListenError(code?: string): boolean {
  return code === "not-allowed" || code === "service-not-allowed" || code === "audio-capture" || code === "language-not-supported";
}

/**
 * Capture ONE utterance with the browser's SpeechRecognition. Returns null when
 * speech input is unsupported (callers then show a text field). Guarantees
 * `onEnd` fires exactly once.
 */
export function startListening(opts: StartListeningOptions): ListenHandle | null {
  let ended = false;
  let gotFinal = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rec: Recognizer | null = null;

  const finish = (error?: string) => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    try {
      opts.onEnd(error);
    } catch {
      /* ignore */
    }
  };

  rec = createRecognizer(
    (text, final) => {
      if (ended) return;
      if (final) {
        if (gotFinal) return;
        gotFinal = true;
      }
      opts.onResult(text, final);
      if (final) {
        try {
          rec?.stop();
        } catch {
          /* ignore */
        }
      }
    },
    () => finish(),
    { lang: opts.lang, continuous: false },
  );
  if (!rec) return null;

  // createRecognizer routes onerror → onEnd; capture the code first so callers
  // can tell "no speech" from "mic denied".
  (rec as unknown as { onerror: (e: { error?: string }) => void }).onerror = (e) => finish(e?.error ?? "error");

  try {
    rec.start();
  } catch (e) {
    finish((e as Error)?.message || "start-failed");
    return null;
  }
  timer = setTimeout(() => {
    try {
      rec?.stop();
    } catch {
      /* ignore */
    }
    // onend will normally follow; make sure we never hang.
    setTimeout(() => finish(), 1500);
  }, opts.timeoutMs ?? 15_000);

  return {
    stop: () => {
      try {
        rec?.stop();
      } catch {
        /* ignore */
      }
    },
    abort: () => {
      try {
        if (rec?.abort) rec.abort();
        else rec?.stop();
      } catch {
        /* ignore */
      }
      finish("aborted");
    },
  };
}
